import type { Failure } from '../../protocol/failures.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import type { Locator, Page } from './library.ts'
import type { PageSession } from './session.ts'
import { originAndPath } from '../../shared/page-url.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { defaultTestIdAttribute, describeLocator } from '../../protocol/locator.ts'
import { isArray, isPlainObject, s } from '../../protocol/schema.ts'
import { readInPlaywrightWorld } from './actions-world.ts'
import { Call } from './call.ts'
import { connectionEnded, failureFromPlaywright, isBetweenDocuments, isTimeout } from './errors.ts'
import { locate } from './locators.ts'

// The page as a short tree of roles and names, for the door's look: what a person can act on and what announces
// itself, read once, on the Playwright driver only. The tree is Playwright's own: its accessibility snapshot of the page
// or of one part of it, in Playwright's "ai" form, which names each element a person can reach by a reference. Retest
// keeps only the roles below, and the text no node of them shows, in document order, each cut at the caller's limit.
// A frame's content is not read: a frame is listed alone.

/** What a look reads: the whole page, or the one element `within` finds; the most nodes and texts it keeps; and the test id attribute. */
export type TreeRequest = { readonly within?: LocatorRecipe; readonly limit: number; readonly texts: number; readonly testIdAttribute?: string }

/**
 * One node of the tree: its role and its accessible name, as Playwright computes them; how deep it sits among the
 * listed nodes that hold others (a dialog, a region, a form, a navigation); the value a field holds, or the text an
 * element that announces itself shows; and its states, as Playwright writes them (`checked`, `disabled`, `level=1`).
 * A `text` node's name is the text, and a `row` node's its cells' text; its states are its test ids: `testId=total`,
 * or `testId=total "$12"` for an element inside it that shows part of the text.
 */
export type TreeNode = {
  readonly role: string
  readonly name: string
  readonly depth: number
  readonly value?: string
  readonly states: readonly string[]
}

/** The tree a look read: its nodes and texts, at most the limits asked for, and how many more there were. */
export type PageTree = { readonly nodes: readonly TreeNode[]; readonly left: number }

export type TreeReading = { readonly ok: true; readonly tree: PageTree } | { readonly ok: false; readonly failure: Failure }

// What a person can act on, and what announces itself.
const actingRoles: ReadonlySet<string> = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem'])
const announcingRoles: ReadonlySet<string> = new Set(['heading', 'alert', 'alertdialog', 'status', 'log', 'dialog'])
// The parts of a page that hold others, which a look can be narrowed to; a region and a form only when named, as
// Playwright gives them no role otherwise.
const holdingRoles: ReadonlySet<string> = new Set(['dialog', 'alertdialog', 'region', 'form', 'navigation'])
// Fields whose value a person typed or chose. Their own text is the value.
const fieldRoles: ReadonlySet<string> = new Set(['textbox', 'searchbox', 'combobox', 'listbox', 'slider', 'spinbutton'])
// What a listed node's children are not read for: a field's options and a frame's document.
const closedRoles: ReadonlySet<string> = new Set(['combobox', 'listbox', 'iframe'])

/** How long a read waits between two tries while the page is between two documents. */
const retryPauseMs = 20

/**
 * Reads the page's tree, or the tree of the one element `request.within` finds, within `timeoutMs`. Sends no input.
 * Never throws: a page that is gone, a locator that finds nothing or several elements, and a time that runs out are each
 * the reading's failure.
 *
 * @example await readTree(session, { limit: 60 }, 10_000) // { ok: true, tree: { nodes: [{ role: 'button', name: 'Pay now', depth: 0, states: [] }], left: 0 } }
 */
export async function readTree(session: PageSession, request: TreeRequest, timeoutMs: number, signal?: AbortSignal): Promise<TreeReading> {
  const described = request.within === undefined ? "read the page's tree" : `read the tree of ${describeLocator(request.within)}`
  let call: Call
  try {
    call = new Call({ timeoutMs, signal })
  } catch (error) {
    return { ok: false, failure: { class: 'usage', message: `Could not ${described}: ${errorMessage(error)}` } }
  }
  const lost = session.lost()
  if (lost !== undefined) return { ok: false, failure: connectionEnded(described, false, lost) }
  try {
    return await readWithin(session, request, described, call)
  } catch (error) {
    return { ok: false, failure: failureFromPlaywright(error, { command: described, timeoutMs, inputSent: false, lost: session.lost(), signal }) }
  }
}

async function readWithin(session: PageSession, request: TreeRequest, described: string, call: Call): Promise<TreeReading> {
  for (;;) {
    const opening = session.navigation.opening()
    if (opening !== undefined) {
      if (call.deadline.reached) return { ok: false, failure: unreadWhileOpening(described, opening, call) }
      await call.pause(retryPauseMs)
      continue
    }
    try {
      const scope = await scopeOf(session.page, request.within, call)
      if (!scope.ok) return scope
      const json: unknown = scope.locator === undefined ? await session.page.ariaSnapshotJSON({ mode: 'ai', ...call.limits }) : await scope.locator.ariaSnapshotJSON({ mode: 'ai', ...call.limits })
      const listed = listNodes(readNodes(json))
      // A text a listed node already shows, as its name or its value, is not listed again.
      const shown = new Set(listed.flatMap(({ node, value, text }) => (text === undefined ? [node.name, value] : [])))
      const elements = listed.filter(({ text }) => text === undefined)
      const texts = listed.filter(({ text }) => text !== undefined && !shown.has(text))
      const kept = new Set([...elements.slice(0, request.limit), ...texts.slice(0, request.texts)])
      const attribute = request.testIdAttribute ?? defaultTestIdAttribute
      const nodes = await Promise.all(listed.filter((each) => kept.has(each)).map(async ({ node, depth, value, text }) => {
        if (text === undefined) return { role: node.role, name: node.name, depth, states: node.states, ...(value === undefined ? {} : { value }) }
        const ids = node.ref === undefined ? [] : await testIds(session.page.locator(`aria-ref=${node.ref}`), text, attribute, Math.min(testIdsWithinMs, call.deadline.commandTimeoutMs))
        return { role: node.role === 'row' ? 'row' : 'text', name: text, depth, states: ids }
      }))
      return { ok: true, tree: { nodes, left: elements.length + texts.length - nodes.length } }
    } catch (error) {
      // A document that commits while the tree is read takes Playwright's references with it; the read starts again.
      if (!isBetweenDocuments(error) || call.deadline.reached) throw error
      await call.pause(retryPauseMs)
    }
  }
}

// The one element a look is narrowed to, or the page itself; a locator that finds none or several is refused by name.
async function scopeOf(page: Page, within: LocatorRecipe | undefined, call: Call): Promise<{ readonly ok: true; readonly locator?: Locator } | { readonly ok: false; readonly failure: Failure }> {
  if (within === undefined) return { ok: true }
  const located = locate(page, within)
  if (!located.ok) return located
  const count = await call.within(located.locator.count())
  if (count === 1) return { ok: true, locator: located.locator }
  const named = describeLocator(within)
  if (count === 0) return { ok: false, failure: { class: 'not_found', message: `Nothing on the page matches ${named}, so there is no part of it to read.`, details: { count } } }
  return { ok: false, failure: { class: 'ambiguous', message: `${count} elements match ${named}. Name one part of the page.`, details: { count } } }
}

// Playwright's snapshot as Retest reads it: each node's role, name, states and children, a lone text child as `text`.
type AriaNode = {
  readonly role: string
  readonly name: string
  readonly ref?: string
  readonly text: string | undefined
  readonly states: readonly string[]
  readonly children: readonly (string | AriaNode)[]
}

function readNodes(value: unknown): AriaNode[] {
  if (!isArray(value)) throw new Error("Playwright's snapshot of the page is not a list of nodes.")
  return value.flatMap((each) => {
    const node = readNode(each)
    return typeof node === 'string' ? [{ role: 'text', name: '', text: node, states: [], children: [] }] : [node]
  })
}

function readNode(value: unknown): AriaNode | string {
  if (typeof value === 'string') return value
  if (!isPlainObject(value) || typeof value['role'] !== 'string') throw new Error("Playwright's snapshot of the page holds a node Retest cannot read.")
  const children = value['children']
  return {
    role: value['role'],
    name: typeof value['name'] === 'string' ? value['name'] : '',
    ...(typeof value['ref'] === 'string' ? { ref: value['ref'] } : {}),
    text: typeof value['text'] === 'string' ? value['text'] : undefined,
    states: statesOf(value),
    children: isArray(children) ? children.map(readNode) : [],
  }
}

// The states Playwright gives a node, written as its own snapshots write them.
function statesOf(node: Readonly<Record<string, unknown>>): string[] {
  const states: string[] = []
  const checked = node['checked']
  if (checked === true) states.push('checked')
  if (checked === 'mixed') states.push('checked=mixed')
  if (node['disabled'] === true) states.push('disabled')
  if (node['expanded'] === true) states.push('expanded')
  const level = node['level']
  if (typeof level === 'number') states.push(`level=${level}`)
  const pressed = node['pressed']
  if (pressed === true) states.push('pressed')
  if (pressed === 'mixed') states.push('pressed=mixed')
  if (node['selected'] === true) states.push('selected')
  return states
}

// A node the look keeps, before its value is checked: the node, how deep it sits, and the value or the text it shows.
type Listed = { readonly node: AriaNode; readonly depth: number; readonly value: string | undefined; readonly text?: string }

// Every node of a listed role, in document order, with its depth among the listed nodes that hold others; and as a text
// line, the text each other node shows of its own, and a table row's cells as one line. The text inside a node that
// shows it as its name or value, as a button or a heading does, is not read; a part that holds others shows only its
// name, so its text is.
function listNodes(nodes: readonly AriaNode[]): Listed[] {
  const listed: Listed[] = []
  const visit = (node: AriaNode, depth: number, quiet: boolean): void => {
    const holds = holdingRoles.has(node.role)
    const lists = node.role === 'iframe' || holds || actingRoles.has(node.role) || announcingRoles.has(node.role)
    if (lists) listed.push({ node, depth, value: valueOf(node) })
    const silent = quiet || (lists && !holds)
    const text = silent ? undefined : nonEmpty(node.text ?? ownText(node) ?? (node.role === 'row' ? textOf(node) : ''))
    if (text !== undefined) listed.push({ node, depth: holds ? depth + 1 : depth, value: undefined, text })
    if (closedRoles.has(node.role)) return
    for (const child of node.children) if (typeof child !== 'string') visit(child, holds ? depth + 1 : depth, silent || node.role === 'row')
  }
  for (const node of nodes) visit(node, 0, false)
  return listed
}

const testIdsSchema = s.array(s.object({ id: s.string(), text: s.nullable(s.string()) }))
// How long the read of a text's test ids waits for its element, which the snapshot found a moment before.
const testIdsWithinMs = 250

// The test ids of a text line's element, found by the snapshot's reference, and of each element inside it that shows
// part of its text, read in Playwright's utility world. An element gone since the snapshot has none to give.
async function testIds(element: Locator, text: string, attribute: string, timeoutMs: number): Promise<string[]> {
  try {
    const found = await readInPlaywrightWorld({ locator: element }, { read: 'test-ids', attribute }, testIdsSchema, timeoutMs)
    return found.flatMap(({ id, text: shows }) => (shows === null || shows === text ? [`testId=${id}`] : shows !== '' && text.includes(shows) ? [`testId=${id} ${JSON.stringify(shows)}`] : []))
  } catch (error) {
    if (isTimeout(error)) return []
    throw error
  }
}

// What a node shows beside its name: a field's value, the chosen option of a list, or, for a node with no name, the
// text it shows. A part that holds others shows only its name, since what it holds is listed under it.
function valueOf(node: AriaNode): string | undefined {
  if (node.role === 'iframe' || holdingRoles.has(node.role)) return undefined
  if (node.role === 'combobox' || node.role === 'listbox') return node.text ?? chosen(node)
  if (fieldRoles.has(node.role)) return node.text ?? ownText(node)
  return node.name === '' ? nonEmpty(textOf(node)) : undefined
}

// The names of a list's chosen options.
function chosen(node: AriaNode): string | undefined {
  const names: string[] = []
  const visit = (each: AriaNode): void => {
    if (each.role === 'option' && each.states.includes('selected')) names.push(each.name)
    for (const child of each.children) if (typeof child !== 'string') visit(child)
  }
  visit(node)
  return names.length === 0 ? undefined : names.join(', ')
}

function ownText(node: AriaNode): string | undefined {
  const strings = node.children.filter((child) => typeof child === 'string')
  return strings.length === 0 ? undefined : strings.join(' ')
}

// All the text inside a node, as a person reads it: its own text, and each child's text, or the child's name when it
// has no text of its own.
function textOf(node: AriaNode): string {
  if (node.text !== undefined) return node.text
  return node.children
    .map((child) => (typeof child === 'string' ? child : textOf(child) || child.name))
    .filter((part) => part !== '')
    .join(' ')
}

function nonEmpty(text: string): string | undefined {
  const trimmed = text.replace(/\s+/g, ' ').trim()
  return trimmed === '' ? undefined : trimmed
}

function unreadWhileOpening(command: string, opening: string, call: Call): Failure {
  const target = URL.parse(opening)
  const address = target === null ? opening : originAndPath(target)
  const budget = call.deadline.budgetMs
  return { class: 'timeout', message: `Could not ${command} within ${budget} ms: the page was still opening ${address}, so Retest read nothing.`, details: { check: 'navigation', url: address, waitedMs: budget } }
}
