import type { Failure } from '../../protocol/failures.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import type { Locator, Page } from './library.ts'
import type { PageSession } from './session.ts'
import { randomBytes, randomUUID } from 'node:crypto'
import { originAndPath } from '../../browser/page-url.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { describeLocator } from '../../protocol/locator.ts'
import { isPlainObject } from '../../protocol/schema.ts'
import { Call } from './call.ts'
import { connectionEnded, failureFromPlaywright, isBetweenDocuments } from './errors.ts'
import { loadPlaywright } from './library.ts'
import { locate } from './locators.ts'

// The page as a short tree of roles and names, for the door's look: what a person can act on and what announces
// itself, read once, on the Playwright driver only. The tree is Playwright's own: its accessibility snapshot of the page
// or of one part of it, in Playwright's "ai" form, which names each element a person can reach by a reference. Retest
// keeps only the roles below, in document order, and cuts the list at the caller's limit.
//
// Playwright's snapshot puts every input's value in, a password field's too, and marks none as a password field. So the
// look takes them out here, before anything leaves this file. Which field is a password field is read from the page
// where the page's own scripts cannot fake it: a finder registered with `contentScript: true` runs in Playwright's
// utility world on every engine, apart from the page's world, and is handed each listed element by Playwright's own
// reference to it. In that world an input's `type` and `value` are the browser's, whatever the page did to its own
// prototypes. A field the finder could not be handed keeps no value. The finder also reads the value of every password
// field of the document, so a value that turns up anywhere else in the tree, as another element's name, is taken out
// too. The values never leave this file. A frame's content is not read: a frame is listed by its name alone.

/** What a look reads: the whole page, or the one element `within` finds; and the most nodes it keeps. */
export type TreeRequest = { readonly within?: LocatorRecipe; readonly limit: number }

/**
 * One node of the tree: its role and its accessible name, as Playwright computes them; how deep it sits among the
 * listed nodes that hold others (a dialog, a region, a form, a navigation); the value a field holds, or the text an
 * element that announces itself shows; its states, as Playwright writes them (`checked`, `disabled`, `level=1`); and,
 * for a password field, whether it is filled, never its value. `unread` marks a field whose value Retest did not show,
 * since it could not tell whether it was a password field.
 */
export type TreeNode = {
  readonly role: string
  readonly name: string
  readonly depth: number
  readonly value?: string
  readonly states: readonly string[]
  readonly password?: 'filled' | 'empty'
  readonly unread?: true
}

/** The tree a look read: its nodes, at most the limit asked for, and how many more there were. */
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

// The shortest password value that is also taken out of the rest of the tree. A shorter one would take out ordinary
// words, and is taken out only as the whole value of a field.
const shortestHiddenValue = 4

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
      const kept = listed.slice(0, request.limit)
      const checked = await checkPasswords(session.page, kept, call)
      return { ok: true, tree: { nodes: kept.map((node, index) => shownNode(node, index, checked)), left: listed.length - kept.length } }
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

// Playwright's snapshot as Retest reads it: each node's role, name, states, reference, and its children, with a lone
// text child as `text`.
type AriaNode = {
  readonly role: string
  readonly name: string
  readonly ref: string | undefined
  readonly text: string | undefined
  readonly states: readonly string[]
  readonly children: readonly (string | AriaNode)[]
}

function readNodes(value: unknown): AriaNode[] {
  if (!isArray(value)) throw new Error("Playwright's snapshot of the page is not a list of nodes.")
  return value.flatMap((each) => {
    const node = readNode(each)
    return typeof node === 'string' ? [{ role: 'text', name: '', ref: undefined, text: node, states: [], children: [] }] : [node]
  })
}

function readNode(value: unknown): AriaNode | string {
  if (typeof value === 'string') return value
  if (!isPlainObject(value) || typeof value['role'] !== 'string') throw new Error("Playwright's snapshot of the page holds a node Retest cannot read.")
  const children = value['children']
  return {
    role: value['role'],
    name: typeof value['name'] === 'string' ? value['name'] : '',
    ref: typeof value['ref'] === 'string' ? value['ref'] : undefined,
    text: typeof value['text'] === 'string' ? value['text'] : undefined,
    states: statesOf(value),
    children: isArray(children) ? children.map(readNode) : [],
  }
}

function isArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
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

// A node the look keeps, before its value is checked: the node, how deep it sits, and the value it would show.
type Listed = { readonly node: AriaNode; readonly depth: number; readonly value: string | undefined }

// Every node of a listed role, in document order, with its depth among the listed nodes that hold others.
function listNodes(nodes: readonly AriaNode[]): Listed[] {
  const listed: Listed[] = []
  const visit = (node: AriaNode, depth: number): void => {
    const holds = holdingRoles.has(node.role)
    if (node.role === 'iframe' || holds || actingRoles.has(node.role) || announcingRoles.has(node.role)) listed.push({ node, depth, value: valueOf(node) })
    if (closedRoles.has(node.role)) return
    for (const child of node.children) if (typeof child !== 'string') visit(child, holds ? depth + 1 : depth)
  }
  for (const node of nodes) visit(node, 0)
  return listed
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

// What the utility world says of the listed nodes: which of the kept nodes it was handed are password fields and
// whether each is filled, and the value of every password field of the document that is filled.
type Checked = { readonly marks: ReadonlyMap<number, { readonly password: boolean; readonly filled: boolean }>; readonly passwords: readonly string[] }

// Asks the finder about every kept node that shows a value, by its reference, in one Playwright query.
async function checkPasswords(page: Page, kept: readonly Listed[], call: Call): Promise<Checked> {
  await call.within(registered())
  const id = randomUUID()
  const selector = (request: Record<string, unknown>): string => `${engineName}=${Buffer.from(JSON.stringify({ id, ...request })).toString('base64url')}`
  let read = page.locator(selector({ op: 'begin' }))
  kept.forEach((listed, index) => {
    if (listed.node.ref === undefined || (listed.value === undefined && !fieldRoles.has(listed.node.role))) return
    read = read.or(page.locator(`aria-ref=${listed.node.ref}`).locator(selector({ op: 'mark', slot: String(index) })))
  })
  const text = await read.locator(selector({ op: 'answer' })).textContent({ timeout: call.deadline.commandTimeoutMs })
  return readChecked(text === null ? null : JSON.parse(text))
}

function readChecked(value: unknown): Checked {
  if (!isPlainObject(value)) throw new Error("Retest's password look answered what Retest cannot read.")
  const marks = new Map<number, { password: boolean; filled: boolean }>()
  const given = value['marks']
  if (isPlainObject(given)) {
    for (const [slot, mark] of Object.entries(given)) {
      if (isPlainObject(mark) && typeof mark['password'] === 'boolean' && typeof mark['filled'] === 'boolean') marks.set(Number(slot), { password: mark['password'], filled: mark['filled'] })
    }
  }
  const listed = value['passwords']
  const passwords = isArray(listed) ? listed.filter((each) => typeof each === 'string') : []
  return { marks, passwords }
}

// A kept node as the look gets it: a password field's value never, a field the finder was not handed no value, and
// every password value taken out of the rest.
function shownNode(listed: Listed, index: number, checked: Checked): TreeNode {
  const { node, depth, value } = listed
  const base = { role: node.role, name: withoutPasswords(node.name, checked.passwords), depth, states: node.states }
  const mark = checked.marks.get(index)
  if (mark?.password === true) return { ...base, password: mark.filled ? 'filled' : 'empty' }
  if (value === undefined) return base
  if (checked.passwords.includes(value)) return { ...base, password: 'filled' }
  if (mark === undefined && fieldRoles.has(node.role)) return { ...base, unread: true }
  return { ...base, value: withoutPasswords(value, checked.passwords) }
}

function withoutPasswords(text: string, passwords: readonly string[]): string {
  let shown = text
  for (const password of passwords) if (password.length >= shortestHiddenValue) shown = shown.replaceAll(password, '•••')
  return shown
}

function unreadWhileOpening(command: string, opening: string, call: Call): Failure {
  const target = URL.parse(opening)
  const address = target === null ? opening : originAndPath(target)
  const budget = call.deadline.budgetMs
  return { class: 'timeout', message: `Could not ${command} within ${budget} ms: the page was still opening ${address}, so Retest read nothing.`, details: { check: 'navigation', url: address, waitedMs: budget } }
}

// The finder's name, made once per process, so no page can name it.
const engineName = `retest-tree-${randomBytes(8).toString('hex')}`

// The finder's source, run in Playwright's utility world. A read is keyed by an id, since Playwright may run one query
// more than once, and a repeat answers with the first answer. `mark` is handed one listed element and says whether it is
// a password field; `answer` adds the value of every filled password field of the document and its open shadow roots.
// The answer comes back as the text of an element the finder made and never put in the document.
const engineSource = String.raw`(() => {
  const reads = new Map()
  const decode = (body) => JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/')))
  const isPassword = (element) => element instanceof HTMLInputElement && element.type === 'password'
  const passwordsIn = (root, found) => {
    for (const element of root.querySelectorAll('*')) {
      if (isPassword(element) && element.value !== '') found.add(element.value)
      if (element.shadowRoot) passwordsIn(element.shadowRoot, found)
    }
    return found
  }
  const forgetOld = () => {
    while (reads.size > 16) reads.delete(reads.keys().next().value)
  }
  const run = (root, body) => {
    const request = decode(body)
    let read = reads.get(request.id)
    if (read === undefined) {
      read = { marks: {}, start: document.createElement('retest-read'), answer: null }
      reads.set(request.id, read)
      forgetOld()
    }
    if (request.op === 'begin') return [read.start]
    if (request.op === 'mark') {
      if (read.answer === null && root instanceof Element) read.marks[request.slot] = { password: isPassword(root), filled: isPassword(root) && root.value !== '' }
      return []
    }
    if (read.answer === null) {
      const holder = document.createElement('retest-answer')
      holder.textContent = JSON.stringify({ marks: read.marks, passwords: [...passwordsIn(document, new Set())] })
      read.answer = holder
    }
    return [read.answer]
  }
  return { query: (root, body) => run(root, body)[0] ?? null, queryAll: (root, body) => run(root, body) }
})()`

let registering: Promise<void> | undefined

// Registers the finder once per process. Playwright hands a finder to every context, those already open included.
function registered(): Promise<void> {
  registering ??= loadPlaywright()
    .then((library) => library.selectors.register(engineName, { content: engineSource }, { contentScript: true }))
    .catch((error: unknown) => {
      registering = undefined
      throw error
    })
  return registering
}
