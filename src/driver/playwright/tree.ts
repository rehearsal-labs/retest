import type { Failure } from '../../protocol/failures.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import type { Locator, Page } from './library.ts'
import type { PageSession } from './session.ts'
import { randomBytes } from 'node:crypto'
import { originAndPath } from '../../shared/page-url.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { defaultTestIdAttribute, describeLocator, testIdAttributeProblem } from '../../protocol/locator.ts'
import { isArray, isPlainObject, s, type Infer } from '../../protocol/schema.ts'
import { actionEngineName, actionPart, readInPlaywrightWorld } from './actions-world.ts'
import { Call } from './call.ts'
import { connectionEnded, failureFromPlaywright, isBetweenDocuments } from './errors.ts'
import { ownPartIn } from './joined-selector.ts'
import { locate } from './locators.ts'

// The page as a short tree of roles and names, for the door's look: what a person can act on and what announces
// itself, read once, on the Playwright driver only. The tree is Playwright's own: its accessibility snapshot of the page
// or of one part of it, in Playwright's "ai" form, which names each element a person can reach by a reference. Retest
// keeps the roles below and the lines of text and rows in document order, up to the caller's limits, then reads each
// line's element in one call: its text as getByText reads it, whether it shows, and its test ids. A frame is listed alone.

/** What a look reads: the whole page, or the one element `within` finds; the most nodes and texts it keeps; and the test id attribute. */
export type TreeRequest = { readonly within?: LocatorRecipe; readonly limit: number; readonly texts: number; readonly testIdAttribute?: string }

/**
 * One node of the tree: its role and its accessible name, as Playwright computes them; how deep it sits among the
 * listed nodes that hold others (a dialog, a region, a form, a navigation, a text, a row); the value a field holds, or
 * the text an element that announces itself shows; and its states, as Playwright writes them (`checked`, `level=1`).
 * A `text` node's name is its element's whole text and a `row` node's the row's name, as `getByText` and `getByRole`
 * match them; its one state is its element's test id, such as `testId=total`.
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
 * @example await readTree(session, { limit: 60, texts: 40 }, 10_000) // { ok: true, tree: { nodes: [{ role: 'button', name: 'Pay now', depth: 0, states: [] }], left: 0 } }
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
      const json: unknown = scope.locator === undefined ? await session.page.ariaSnapshotJSON({ mode: 'ai', boxes: true, ...call.limits }) : await scope.locator.ariaSnapshotJSON({ mode: 'ai', boxes: true, ...call.limits })
      return { ok: true, tree: await keptTree(session.page, listNodes(readNodes(json)), request, call) }
    } catch (error) {
      // A document that commits while the tree is read takes Playwright's references with it; the read starts again.
      if (!isBetweenDocuments(error) || call.deadline.reached) throw error
      await call.pause(retryPauseMs)
    }
  }
}

/** A control the page shows, as `retest score` counts it: its role, accessible name, own test id, the start of its tag, and the landmark or heading it is under. */
export type Control = { readonly role: string; readonly name: string; readonly testId: string | null; readonly tag: string; readonly place?: string }

const landmarkRoles: ReadonlySet<string> = new Set(['banner', 'complementary', 'contentinfo', 'form', 'main', 'navigation', 'region', 'search'])

/**
 * Each element the page shows with one of `roles`, from the snapshot a look reads, but not a frame's, nor one a container
 * with hidden overflow cuts off whole, nor one that takes no pointer, which Playwright gives no reference to read it by.
 * Sends no input, and reads again when a document commits during the read.
 */
export async function readControls(session: PageSession, roles: ReadonlySet<string>, timeoutMs: number, signal?: AbortSignal): Promise<Control[]> {
  const call = new Call({ timeoutMs, signal })
  for (;;) {
    try {
      if (session.navigation.opening() === undefined || call.deadline.reached) return await controlsOf(session.page, roles, call)
    } catch (error) {
      if (!isBetweenDocuments(error) || call.deadline.reached) throw error
    }
    await call.pause(retryPauseMs)
  }
}

async function controlsOf(page: Page, roles: ReadonlySet<string>, call: Call): Promise<Control[]> {
  const found: { node: AriaNode; place: string | undefined }[] = []
  let place: string | undefined
  const visit = (node: AriaNode): void => {
    const outside = place
    if ((node.role === 'heading' && node.name !== '') || landmarkRoles.has(node.role)) place = `${node.role === 'heading' ? 'under' : 'inside'} ${node.role}${node.name === '' ? '' : ` ${JSON.stringify(node.name)}`}`
    if (roles.has(node.role) && node.seen && node.ref !== undefined) found.push({ node, place })
    if (node.role !== 'iframe') for (const child of node.children) if (typeof child !== 'string') visit(child)
    if (landmarkRoles.has(node.role)) place = outside
  }
  readNodes(await page.ariaSnapshotJSON({ mode: 'ai', boxes: true, ...call.limits })).forEach(visit)
  const reads = await readLines(page, found.map(({ node }) => ({ node, depth: 0, value: undefined })), defaultTestIdAttribute, call, true)
  if (found.length > 0 && reads.length === 0) throw new Error("Retest could not read the page's controls.")
  return found.flatMap(({ node, place: under }, index) => {
    const read = reads[index]
    return read?.shown === true ? [{ role: node.role, name: node.name, testId: read.id, tag: read.tag ?? '', ...(under === undefined ? {} : { place: under }) }] : []
  })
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
  readonly seen: boolean
  readonly text: string | undefined
  readonly states: readonly string[]
  readonly children: readonly (string | AriaNode)[]
}

function readNodes(value: unknown): AriaNode[] {
  if (!isArray(value)) throw new Error("Playwright's snapshot of the page is not a list of nodes.")
  return value.flatMap((each) => {
    const node = readNode(each)
    return typeof node === 'string' ? [{ role: 'text', name: '', seen: true, text: node, states: [], children: [] }] : [node]
  })
}

function readNode(value: unknown): AriaNode | string {
  if (typeof value === 'string') return value
  if (!isPlainObject(value) || typeof value['role'] !== 'string') throw new Error("Playwright's snapshot of the page holds a node Retest cannot read.")
  const children = value['children']
  const box = value['box']
  return {
    role: value['role'],
    name: typeof value['name'] === 'string' ? value['name'] : '',
    ...(typeof value['ref'] === 'string' ? { ref: value['ref'] } : {}),
    // Playwright gives no reference to an element with no box, nor to one that takes no pointer; the box tells them apart.
    seen: !isPlainObject(box) || (box['width'] !== 0 && box['height'] !== 0),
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

// A node the look lists, before it is read: the node, how deep it sits, the value it shows, and which line it is.
type Listed = { readonly node: AriaNode; readonly depth: number; readonly value: string | undefined; readonly line?: 'text' | 'row' }

// The roles whose text is part of the line of text around them, as the words of a sentence are.
const partRoles: ReadonlySet<string> = new Set(['generic', 'strong', 'emphasis', 'code', 'time', 'mark', 'subscript', 'superscript', 'deletion', 'insertion'])

// Every node of a listed role, in document order, with its depth among the listed nodes that hold others; and each other
// node with text of its own or a summary's name, and each table row, as a line with what it holds under it. The text a
// node shows as its name or value, as a button does, is not read again, nor a part of a line's text or a row's cell.
function listNodes(nodes: readonly AriaNode[]): Listed[] {
  const listed: Listed[] = []
  const visit = (node: AriaNode, depth: number, quiet: boolean): void => {
    const holds = holdingRoles.has(node.role)
    const lists = node.role === 'iframe' || holds || actingRoles.has(node.role) || announcingRoles.has(node.role)
    if (lists) listed.push({ node, depth, value: valueOf(node) })
    const silent = quiet || (lists && !holds)
    const line = silent ? undefined : node.role === 'row' ? 'row' : node.text !== undefined || node.children.some((child) => typeof child === 'string') || (node.role === 'generic' && node.name !== '' && node.children.length === 0) ? 'text' : undefined
    if (line !== undefined) listed.push({ node, depth: holds ? depth + 1 : depth, value: undefined, line })
    if (closedRoles.has(node.role)) return
    const inner = holds || line !== undefined ? depth + 1 : depth
    for (const child of node.children) if (typeof child !== 'string') visit(child, inner, silent || line === 'row' || (line === 'text' && !holds && partRoles.has(child.role)))
  }
  for (const node of nodes) visit(node, 0, false)
  return listed
}

// The nodes a look keeps: the first `limit` elements, and the first `texts` lines in document order, each test id inside
// a line's element a line of its own. A line a person cannot see, and one an element kept shows unless a test id is on it,
// takes none of the limit, so up to three times as many are read; a line of text or a row the limit leaves out is counted.
async function keptTree(page: Page, listed: readonly Listed[], request: TreeRequest, call: Call): Promise<PageTree> {
  const elements = listed.filter(({ line }) => line === undefined)
  const printed = new Set(elements.slice(0, request.limit).flatMap(({ node, value }) => [node.name, value]))
  const lines = listed.filter(({ line }) => line !== undefined)
  const reading = 3 * request.texts
  const reads = await readLines(page, lines.slice(0, reading), request.testIdAttribute ?? defaultTestIdAttribute, call)
  const nodes: TreeNode[] = []
  // The depths of the nodes left out around the node now, whose nodes move up one level each.
  const out: number[] = []
  let [element, place, kept, left] = [0, 0, 0, 0]
  for (const { node, depth: listedDepth, value, line } of listed) {
    while ((out.at(-1) ?? -1) >= listedDepth) out.pop()
    const depth = listedDepth - out.length
    if (line === undefined) {
      if (element++ < request.limit) nodes.push({ role: node.role, name: node.name, depth, states: node.states, ...(value === undefined ? {} : { value }) })
      else out.push(listedDepth)
      continue
    }
    const read = place < reading ? (reads[place++] ?? null) : undefined
    const text = read === undefined ? undefined : nonEmpty(line === 'row' ? node.name || textOf(node) : (read?.text ?? textOf(node)))
    const id = read?.id ?? null
    const ids = read?.ids ?? []
    if (text === undefined || !(read?.shown ?? node.seen) || (id === null && ids.length === 0 && printed.has(text))) {
      out.push(listedDepth)
      continue
    }
    const shown = [{ role: line, name: text, depth, states: id === null ? [] : [`testId=${id}`] }, ...ids.map((each) => ({ role: 'text', name: each.text, depth: depth + 1, states: [`testId=${each.id}`] }))].slice(0, request.texts - kept)
    if (shown.length === 0) out.push(listedDepth)
    left += shown.length === 0 ? 1 : 0
    nodes.push(...shown)
    kept += shown.length
  }
  return { nodes, left: Math.max(0, elements.length - request.limit) + Math.max(0, lines.length - reading) + left }
}

const linesSchema = s.array(s.nullable(s.object({ text: s.string(), shown: s.boolean(), id: s.nullable(s.string()), ids: s.array(s.object({ id: s.string(), text: s.string() })), tag: s.optional(s.string()) })))

// Each line's element as the page holds it now, found by its reference (`getByRef`), all in one call in Playwright's
// world; an attribute that is no plain name reads no test id. Any failure but a new document reads nothing. A score's
// `controls` also read each one's tag, and do not count one a container cuts off whole as shown.
async function readLines(page: Page, lines: readonly Listed[], attribute: string, call: Call, controls = false): Promise<Infer<typeof linesSchema>> {
  const query = randomBytes(8).toString('hex')
  const notes = lines.flatMap(({ node }, index) => (node.ref === undefined ? [] : [ownPartIn(page.getByRef(node.ref), actionEngineName, actionPart({ note: 'line', query, index }))]))
  if (notes.length === 0) return []
  try {
    return await readInPlaywrightWorld({ page }, { read: 'lines', query, count: lines.length, attribute: testIdAttributeProblem(attribute) === undefined ? attribute : null, ...(controls ? { controls: true as const } : {}) }, linesSchema, call.deadline.commandTimeoutMs, notes)
  } catch (error) {
    if (isBetweenDocuments(error)) throw error
    return []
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

// All the text inside a node, as a person reads it: its own text, each child's name, or its text for a field, whose
// name is its label. A frame gives nothing and a list its chosen options.
function textOf(node: AriaNode): string {
  if (node.role === 'iframe') return ''
  if (node.role === 'combobox' || node.role === 'listbox') return node.text ?? chosen(node) ?? ''
  if (node.text !== undefined) return node.text
  return node.children
    .map((child) => (typeof child === 'string' ? child : (!fieldRoles.has(child.role) && child.name) || textOf(child)))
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
