import type { CdpSession } from './cdp/session.ts'
import type { PageWorld, WorldArgument, WorldScope } from './isolated-world.ts'
import type { Failure } from '../protocol/failures.ts'
import type { TreeNode, TreeNodeHandle, TreeNodePart, TreeObservation } from '../protocol/page-tree.ts'
import type { Schema } from '../protocol/schema.ts'
import { Deadline } from '../protocol/deadline.ts'
import { errorMessage, truncateText } from '../protocol/failures.ts'
import { treeNodeLimit, treeTextLimit } from '../protocol/page-tree.ts'
import { s } from '../protocol/schema.ts'
import { ariaSpelling, resolveNodes } from './accessibility.ts'
import { CdpInvalidResponseError, CdpProtocolError, CdpTimeoutError } from './cdp/errors.ts'
import { request, sendOptions } from './cdp-results.ts'
import { IsolatedWorld } from './isolated-world.ts'
import { fieldKindsFunction } from './page-scripts.ts'

// A look at the whole page. Chrome's accessibility tree is the source, the one role locators read, so a node's role and
// name are what `getByRole` finds it by. Each document is read on its own: the page's, then each frame's, through the
// session of the process that runs it. Before any value is kept, Retest's world in each document says which fields are
// password fields, reading their type alone; such a field's value, and what Chrome shows inside it, never reach the
// answer. `shapeTree` is the one place Chrome's nodes become the look's: it drops what Chrome marks ignored, puts its
// children in its place, keeps text as a reader sees it, puts each frame's document under the frame's own node, and
// stops at `treeNodeLimit`.

/** A value of Chrome's accessibility tree as Retest reads it: its type, and the value itself when it is a plain one. */
export type ChromeValue = { type: string; value?: string | number | boolean }

/** A property of a node of Chrome's accessibility tree, such as `disabled` or `level`. */
export type ChromeProperty = { name: string; value: ChromeValue }

/** A node of Chrome's accessibility tree, as `Accessibility.getFullAXTree` gives it, in the parts Retest reads. */
export type ChromeNode = {
  nodeId: string
  ignored: boolean
  role?: ChromeValue
  name?: ChromeValue
  value?: ChromeValue
  properties?: ChromeProperty[]
  childIds?: string[]
  backendDOMNodeId?: number
}

/** What a field Retest asked about is: a password field, another field, or one no longer in its document. */
export type FieldKind = 'password' | 'other' | 'gone'

/** Why a frame's document could not be read, in Retest's words. */
export type FrameUnread = { readonly unread: string }

/**
 * One document as a look at the whole page read it: Chrome's nodes of it, its root first; what each field among them
 * is, by its DOM node id, where a field's value is kept only when it is `other`; and the document of each frame among
 * them, or why it could not be read, by the frame element's DOM node id.
 */
export type DocumentNodes = {
  readonly nodes: readonly ChromeNode[]
  readonly fields: ReadonlyMap<number, FieldKind>
  readonly frames: ReadonlyMap<number, DocumentNodes | FrameUnread>
}

/**
 * What a look at the whole page reads a page through: the page's own session, Retest's world in the page's own
 * document, and the session of a frame of another process once Retest has set that frame up, the browser's reason when
 * it could not, or undefined when the frame was not set up within the time given.
 */
export type TreeSource = {
  readonly session: CdpSession
  readonly world: PageWorld
  frameSession(frameId: string, deadline: Deadline): Promise<{ readonly session: CdpSession } | { readonly unreachable: string } | undefined>
}

// How long a look waits for a frame of another process to be set up, the first time it reads one, before it says it
// could not reach that frame and reads the rest of the page.
const frameReachMs = 2000

// Chrome's roles for the element of a frame, whose document is read on its own.
const frameRoles: ReadonlySet<string> = new Set(['Iframe', 'IframePresentational'])
// The roles of a field that takes typed text, as a password field has, whatever value Chrome shows for it.
const fieldRoles: ReadonlySet<string> = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton'])
// Nodes that stand for no element of their own: text, the boxes it is laid out in, a list item's marker and a document.
const notElements: ReadonlySet<string> = new Set(['StaticText', 'InlineTextBox', 'ListMarker', 'RootWebArea'])

const chromeValueSchema: Schema<ChromeValue> = s.object({ type: s.string(), value: s.optional(s.union([s.string(), s.number(), s.boolean()])) })
const chromeNodeSchema: Schema<ChromeNode> = s.object({
  nodeId: s.string(),
  ignored: s.boolean(),
  role: s.optional(chromeValueSchema),
  name: s.optional(chromeValueSchema),
  value: s.optional(chromeValueSchema),
  properties: s.optional(s.array(s.object({ name: s.string(), value: chromeValueSchema }))),
  childIds: s.optional(s.array(s.string())),
  backendDOMNodeId: s.optional(s.number({ integer: true })),
})
const fullTreeSchema = s.object({ nodes: s.array(chromeNodeSchema) })
const describedSchema = s.object({ node: s.object({ frameId: s.optional(s.string()) }) })
const fieldKindsSchema = s.array(s.enum(['password', 'other', 'gone']))

/**
 * The refusal of a look at the whole page by a driver that has none yet, naming the driver. Nothing is read or sent.
 *
 * @example wholePageUnread('Firefox').message // 'The Firefox driver cannot look at a whole page yet, so Retest read nothing.'
 */
export function wholePageUnread(driver: string): Failure {
  return { class: 'unsupported', message: `The ${driver} driver cannot look at a whole page yet, so Retest read nothing.`, details: { inputSent: false } }
}

/**
 * Reads the whole page once: Chrome's accessibility tree of the page's own document and of each frame inside it, which
 * fields among them are password fields, and the look they make. A frame that cannot be read says so on its own node,
 * and the rest of the page is read. Sends no input.
 */
export async function readPageTree(source: TreeSource, deadline: Deadline): Promise<TreeObservation> {
  return shapeTree(await readDocument({ session: source.session, world: source.world }, source, deadline))
}

/**
 * The nodes of one document that may hold a value: every field, and every other node Chrome gives a value. Retest asks
 * the document what each of them is before it keeps any value.
 *
 * @example fieldCandidates([{ nodeId: '4', ignored: false, role: { type: 'role', value: 'textbox' }, backendDOMNodeId: 12 }]) // [12]
 */
export function fieldCandidates(nodes: readonly ChromeNode[]): number[] {
  return nodes.flatMap((node) => (!node.ignored && node.backendDOMNodeId !== undefined && (fieldRoles.has(roleOf(node)) || node.value?.value !== undefined) ? [node.backendDOMNodeId] : []))
}

/**
 * The DOM node ids of the frames of one document whose own documents the look reads.
 *
 * @example frameElements([{ nodeId: '7', ignored: false, role: { type: 'internalRole', value: 'Iframe' }, backendDOMNodeId: 20 }]) // [20]
 */
export function frameElements(nodes: readonly ChromeNode[]): number[] {
  return nodes.flatMap((node) => (!node.ignored && node.backendDOMNodeId !== undefined && frameRoles.has(roleOf(node)) ? [node.backendDOMNodeId] : []))
}

type Place = { readonly document: DocumentNodes; readonly byId: ReadonlyMap<string, ChromeNode>; readonly frames: readonly number[]; readonly seen: Set<string> }
type Visit = { readonly id: string; readonly place: Place; readonly depth: number }
type States = Pick<TreeNode, 'disabled' | 'required' | 'invalid' | 'focused' | 'checked' | 'pressed' | 'selected' | 'expanded' | 'level'>

/**
 * The look one read of a page makes, from the page's document and the frames' documents inside it, in the page's order:
 * a node Chrome marks ignored is left out and its children take its place, one level up; the boxes Chrome lays text out
 * in are left out; runs of text side by side are one node, joined with a space where neither run has one at the joint;
 * a frame's document follows its frame's node, one level deeper. A field gets its value only when its document said it
 * is not a password field; a password field is marked, with no value and nothing inside it, and so is a field no longer
 * in its document, without the mark. What Chrome shows inside a field of plain text is its value, so it is left out.
 * Each element is numbered, with where the page finds it again. After `treeNodeLimit` nodes the look stops and says so,
 * and a name or value past `treeTextLimit` is cut and says so.
 *
 * @example shapeTree({ nodes, fields: new Map(), frames: new Map() }).nodes[0]?.role // 'RootWebArea'
 */
export function shapeTree(document: DocumentNodes): TreeObservation {
  const root = document.nodes[0]
  if (root === undefined) throw new CdpInvalidResponseError({ method: 'Accessibility.getFullAXTree', sessionId: undefined }, 'the tree has no root')
  const nodes: TreeNode[] = []
  const elements: TreeNodeHandle[] = []
  const stack: Visit[] = [{ id: root.nodeId, place: placeOf(document, []), depth: 0 }]
  let truncated = false
  for (let visit = stack.pop(); visit !== undefined; visit = stack.pop()) {
    const { place, depth } = visit
    const node = place.byId.get(visit.id)
    if (node === undefined || place.seen.has(visit.id)) continue
    place.seen.add(visit.id)
    if (node.ignored) {
      pushChildren(stack, node, place, depth)
      continue
    }
    const role = roleOf(node)
    const name = textOf(node.name)
    if (role === 'InlineTextBox' || (role === 'StaticText' && name === '')) continue
    const last = nodes.at(-1)
    if (role === 'StaticText' && last !== undefined && last.role === 'StaticText' && last.depth === depth) {
      last.name = joined(last.name, name)
      continue
    }
    if (nodes.length >= treeNodeLimit) {
      truncated = true
      break
    }
    const shaped: TreeNode = { depth, role: ariaSpelling(role), name, ...statesOf(node.properties ?? []) }
    nodes.push(shaped)
    if (role === 'StaticText') continue
    const id = node.backendDOMNodeId
    const field = id === undefined ? undefined : place.document.fields.get(id)
    if (field === 'password') shaped.password = true
    const value = field === 'other' ? valueOf(node.value) : undefined
    if (value !== undefined) shaped.value = value
    if (id !== undefined && !notElements.has(role)) {
      shaped.element = elements.length
      elements.push({ node: id, frames: [...place.frames] })
    }
    if (id !== undefined && frameRoles.has(role)) {
      const framed = place.document.frames.get(id) ?? { unread: 'Retest did not read the document of this frame.' }
      if ('unread' in framed) shaped.unread = framed.unread
      else pushRoot(stack, framed, [...place.frames, id], depth + 1)
      continue
    }
    if (field === 'password' || field === 'gone' || editsPlainText(node)) continue
    pushChildren(stack, node, place, depth + 1)
  }
  return { nodes: nodes.map(cutToLimit), nodesTruncated: truncated, elements }
}

function placeOf(document: DocumentNodes, frames: readonly number[]): Place {
  return { document, byId: new Map(document.nodes.map((node): [string, ChromeNode] => [node.nodeId, node])), frames, seen: new Set() }
}

// Children are pushed last first, so the first is taken next and the look keeps the page's order.
function pushChildren(stack: Visit[], node: ChromeNode, place: Place, depth: number): void {
  const children = node.childIds ?? []
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const id = children[index]
    if (id !== undefined) stack.push({ id, place, depth })
  }
}

function pushRoot(stack: Visit[], document: DocumentNodes, frames: readonly number[], depth: number): void {
  const root = document.nodes[0]
  if (root !== undefined) stack.push({ id: root.nodeId, place: placeOf(document, frames), depth })
}

function roleOf(node: ChromeNode): string {
  const role = node.role?.value
  return typeof role === 'string' ? role : ''
}

function textOf(value: ChromeValue | undefined): string {
  const text = value?.value
  return typeof text === 'string' ? text : ''
}

// A field's value, a select's choice or a range's number, as text; none when Chrome gives an empty one.
function valueOf(value: ChromeValue | undefined): string | undefined {
  const read = value?.value
  if (typeof read === 'number') return String(read)
  return typeof read === 'string' && read !== '' ? read : undefined
}

function editsPlainText(node: ChromeNode): boolean {
  return (node.properties ?? []).some((property) => property.name === 'editable' && property.value.value === 'plaintext')
}

// Two runs of text a reader reads one after the other, with the space between them a reader sees.
function joined(first: string, second: string): string {
  return /\s$/.test(first) || /^\s/.test(second) ? `${first}${second}` : `${first} ${second}`
}

function statesOf(properties: readonly ChromeProperty[]): States {
  const states: States = {}
  for (const { name, value } of properties) {
    const read = value.value
    switch (name) {
      case 'disabled':
        if (flagOf(read) === true) states.disabled = true
        break
      case 'required':
        if (flagOf(read) === true) states.required = true
        break
      case 'focused':
        if (flagOf(read) === true) states.focused = true
        break
      case 'invalid':
        if (read !== undefined && flagOf(read) !== false) states.invalid = true
        break
      case 'checked': {
        const checked = tristateOf(read)
        if (checked !== undefined) states.checked = checked
        break
      }
      case 'pressed': {
        const pressed = tristateOf(read)
        if (pressed !== undefined) states.pressed = pressed
        break
      }
      case 'selected': {
        const selected = flagOf(read)
        if (selected !== undefined) states.selected = selected
        break
      }
      case 'expanded': {
        const expanded = flagOf(read)
        if (expanded !== undefined) states.expanded = expanded
        break
      }
      case 'level':
        if (typeof read === 'number' && Number.isSafeInteger(read) && read >= 1) states.level = read
        break
      default:
        break
    }
  }
  return states
}

// Chrome gives a boolean state as a boolean, and a tristate's true and false as words.
function flagOf(read: string | number | boolean | undefined): boolean | undefined {
  if (read === true || read === 'true') return true
  if (read === false || read === 'false') return false
  return undefined
}

function tristateOf(read: string | number | boolean | undefined): boolean | 'mixed' | undefined {
  return read === 'mixed' ? 'mixed' : flagOf(read)
}

function cutToLimit(node: TreeNode): TreeNode {
  const name = truncateText(node.name, treeTextLimit)
  const value = node.value === undefined ? undefined : truncateText(node.value, treeTextLimit)
  const cut: TreeNodePart[] = [...(name.truncated ? (['name'] as const) : []), ...(value?.truncated === true ? (['value'] as const) : [])]
  if (cut.length === 0) return node
  return { ...node, name: name.text, ...(value === undefined ? {} : { value: value.text }), cut }
}

type DocumentSource = { readonly session: CdpSession; readonly world: PageWorld; readonly frameId?: string }

// One document's nodes, its fields and its frames, each frame read in turn.
async function readDocument(document: DocumentSource, source: TreeSource, deadline: Deadline): Promise<DocumentNodes> {
  const params = document.frameId === undefined ? {} : { frameId: document.frameId }
  const { nodes } = await request(document.session, 'Accessibility.getFullAXTree', params, fullTreeSchema, sendOptions(deadline))
  const fields = await readFields(document.world, fieldCandidates(nodes), deadline)
  const frames = new Map<number, DocumentNodes | FrameUnread>()
  for (const element of frameElements(nodes)) frames.set(element, await readFrame(document.session, element, source, deadline))
  return { nodes, fields, frames }
}

// What each field is, asked in Retest's world in the field's document, which reads its type and nothing it holds.
async function readFields(world: PageWorld, ids: readonly number[], deadline: Deadline): Promise<Map<number, FieldKind>> {
  if (ids.length === 0) return new Map()
  const fields = async (scope: WorldScope, within: Deadline): Promise<WorldArgument[]> =>
    (await resolveNodes(scope, ids, within)).map((objectId): WorldArgument => (objectId === undefined ? { value: null } : { objectId }))
  const kinds = await world.call(fieldKindsFunction, fields, fieldKindsSchema, deadline)
  if (kinds.length !== ids.length) throw new CdpInvalidResponseError({ method: 'Runtime.callFunctionOn', sessionId: undefined }, `it said what ${kinds.length} of ${ids.length} fields are`)
  return new Map(ids.map((id, index): [number, FieldKind] => [id, kinds[index] ?? 'gone']))
}

// A frame's own document, through the session of the document around it when the same process runs both, as Chrome
// says by reading it, or else through the frame's own once Retest has set it up. A frame that cannot be read says why.
async function readFrame(around: CdpSession, element: number, source: TreeSource, deadline: Deadline): Promise<DocumentNodes | FrameUnread> {
  if (deadline.expired) return { unread: 'The time for this look ran out before Retest read this frame.' }
  try {
    const { node } = await request(around, 'DOM.describeNode', { backendNodeId: element }, describedSchema, sendOptions(deadline))
    const frameId = node.frameId
    if (frameId === undefined) return { unread: 'Retest found no document in this frame.' }
    try {
      return await readDocument({ session: around, world: new IsolatedWorld(around, () => frameId), frameId }, source, deadline)
    } catch (error) {
      // The session of the document around a frame of another process does not reach the frame's document.
      if (!(error instanceof CdpProtocolError)) throw error
    }
    const reached = await source.frameSession(frameId, new Deadline(Math.min(frameReachMs, deadline.remainingMs), { signal: deadline.signal }))
    if (reached === undefined) return { unread: `Retest could not reach the document of this frame within ${frameReachMs} ms.` }
    if ('unreachable' in reached) return { unread: `Retest could not set this frame up to read it: ${reached.unreachable}.` }
    return await readDocument({ session: reached.session, world: new IsolatedWorld(reached.session, () => frameId), frameId }, source, deadline)
  } catch (error) {
    if (!unreadable(error)) throw error
    return { unread: `Retest could not read this frame: ${errorMessage(error)}` }
  }
}

// What a frame that went, or that never answered, throws: its own node says so. Anything else, such as a lost browser
// or a look that was stopped, ends the look.
function unreadable(error: unknown): boolean {
  return error instanceof CdpProtocolError || error instanceof CdpTimeoutError || error instanceof CdpInvalidResponseError
}
