import type { CdpSession } from './cdp/session.ts'
import type { ArgumentsIn, WorldArgument } from './isolated-world.ts'
import type { Failure } from '../protocol/failures.ts'
import type { TreeNode, TreeNodePart, TreeObservation } from '../protocol/page-tree.ts'
import type { Schema } from '../protocol/schema.ts'
import { setTimeout as sleep } from 'node:timers/promises'
import { Deadline } from '../protocol/deadline.ts'
import { errorMessage, truncateText } from '../protocol/failures.ts'
import { treeNodeLimit, treeTextLimit } from '../protocol/page-tree.ts'
import { parse, s } from '../protocol/schema.ts'
import { ariaSpelling, resolveNodes } from './accessibility.ts'
import { CdpClosedError, CdpDisconnectedError, CdpInvalidResponseError, CdpProtocolError, CdpTimeoutError } from './cdp/errors.ts'
import { request, sendOptions } from './cdp-results.ts'
import { IsolatedWorld, isGoneContext, worldName } from './isolated-world.ts'
import { fieldKindsFunction, frameOwnersFunction } from './page-scripts.ts'

// A look at the whole page. Chrome's accessibility tree is the source, the one role locators read, so a node's role and
// name are what `getByRole` finds it by. Each document is read on its own: the page's, then the document of each frame
// its own elements hold, found by those elements, through the session of the process that runs it, each frame once.
// Retest makes its world in a document before it reads the document's tree, and every later call goes into that world,
// so a document that went during the read fails the read instead of answering for another. That world says which fields
// are password fields, reading their type alone, before any value is kept, and gives the token it drew for its keys,
// which names the document: an element of the look is found again only in the document of that token. `shapeTree` is
// the one place Chrome's nodes become the look's.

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
 * One document as a look at the whole page read it: Chrome's nodes of it, its root first; `document`, the token Retest's
 * world in it drew for its keys; what each field among the nodes is, by its DOM node id, where a field's value is kept
 * only when it is `other`; and the document of each frame its elements hold, or why it could not be read, by the frame
 * element's DOM node id.
 */
export type DocumentNodes = {
  readonly nodes: readonly ChromeNode[]
  readonly document: string
  readonly fields: ReadonlyMap<number, FieldKind>
  readonly frames: ReadonlyMap<number, DocumentNodes | FrameUnread>
}

/**
 * Where Chromium's page finds an element of a look at the whole page again, as the look's `elements` write it for that
 * page alone: Chrome's id for its DOM node; the ids of the frame elements it is inside, outermost first, each in the
 * document around that frame; and the token of each document on its way, the page's first and the element's own last.
 * An id names a node of one renderer only, and a token one document, so the element is found again only in the very
 * documents the look read.
 */
export type TreeNodeHandle = { node: number; frames: number[]; documents: string[] }

/**
 * What a look at the whole page reads a page through: the page's own session and main frame, and the session of a frame
 * of another process once Retest has set that frame up, the reason when it could not, or undefined for a frame the
 * browser runs in the process of the document around it.
 */
export type TreeSource = {
  readonly session: CdpSession
  mainFrameId(): string
  frameTarget(frameId: string, deadline: Deadline): Promise<{ readonly session: CdpSession } | { readonly unreachable: string } | undefined>
}

// How long a look waits for a frame of another process the browser is still setting up before it says so on the
// frame's node and reads the rest of the page.
const frameReachMs = 2000
const retryPauseMs = 10

// Chrome's roles for the element of a frame, which never shows what Chrome may hold inside it: a frame's document comes
// from its own read.
const frameRoles: ReadonlySet<string> = new Set(['Iframe', 'IframePresentational'])
// The roles of a field that takes typed text, as a password field has, whatever value Chrome shows for it.
const fieldRoles: ReadonlySet<string> = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton'])
// Nodes that stand for no element of their own: text, the boxes it is laid out in, a list item's marker and a document.
const notElements: ReadonlySet<string> = new Set(['StaticText', 'InlineTextBox', 'ListMarker', 'RootWebArea'])
// The elements whose documents Retest reaches, as a locator's frame path does.
const readFrameTags: ReadonlySet<string> = new Set(['iframe', 'frame'])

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
const worldSchema = s.object({ executionContextId: s.number({ integer: true }) })
const fieldKindsSchema = s.object({ document: s.string(), kinds: s.array(s.enum(['password', 'other', 'gone'])) })
const listAnswerSchema = s.object({ result: s.object({ objectId: s.optional(s.string()) }), exceptionDetails: s.optional(s.object({ text: s.string() })) })
const propertiesSchema = s.object({ result: s.array(s.object({ name: s.string(), value: s.optional(s.object({ objectId: s.optional(s.string()) })) })) })
const ownerSchema = s.object({ node: s.object({ backendNodeId: s.number({ integer: true }), localName: s.string(), frameId: s.optional(s.string()) }) })
const treeNodeHandleSchema: Schema<TreeNodeHandle> = s.object({ node: s.number({ integer: true }), frames: s.array(s.number({ integer: true })), documents: s.array(s.string()) })

let ownerLooks = 0

/**
 * The refusal of a look at the whole page by a driver that has none yet, naming the driver. Nothing is read or sent.
 *
 * @example wholePageUnread('Firefox').message // 'The Firefox driver cannot look at a whole page yet, so Retest read nothing.'
 */
export function wholePageUnread(driver: string): Failure {
  return { class: 'unsupported', message: `The ${driver} driver cannot look at a whole page yet, so Retest read nothing.`, details: { inputSent: false } }
}

/**
 * Where to find an element again, written as one of a look's `elements`.
 *
 * @example writeTreeNodeHandle({ node: 14, frames: [9], documents: ['a1', 'b2'] }) // '{"node":14,"frames":[9],"documents":["a1","b2"]}'
 */
export function writeTreeNodeHandle(handle: TreeNodeHandle): string {
  return JSON.stringify(handle)
}

/**
 * Where to find an element again, read from one of a look's `elements`, or undefined when it is not one Chromium's page
 * wrote.
 *
 * @example readTreeNodeHandle('{"node":14,"frames":[],"documents":["a1"]}')?.node // 14
 */
export function readTreeNodeHandle(text: string): TreeNodeHandle | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  const read = parse(treeNodeHandleSchema, value)
  return read.ok && read.value.documents.length === read.value.frames.length + 1 ? read.value : undefined
}

/**
 * Reads the whole page once: Chrome's accessibility tree of the page's own document and of each frame inside it, which
 * fields among them are password fields, and the look they make. A frame that cannot be read says so on its own node,
 * and the rest of the page is read; a page whose own document went during the read is read again in the next. Sends no
 * input.
 */
export async function readPageTree(source: TreeSource, deadline: Deadline): Promise<TreeObservation> {
  for (;;) {
    try {
      return shapeTree(await readDocument({ session: source.session, frameId: source.mainFrameId(), main: true }, source, deadline))
    } catch (error) {
      if (!isGoneContext(error) || deadline.expired) throw error
      await sleep(Math.min(retryPauseMs, deadline.remainingMs), undefined, { signal: deadline.signal })
    }
  }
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

type Place = {
  readonly document: DocumentNodes
  readonly byId: ReadonlyMap<string, ChromeNode>
  // Nodes whose names Chrome may have made from what a password field inside them holds.
  readonly withheld: ReadonlySet<string>
  readonly frames: readonly number[]
  readonly documents: readonly string[]
  readonly seen: Set<string>
}
type Visit = { readonly id: string; readonly place: Place; readonly depth: number }
type States = Pick<TreeNode, 'disabled' | 'required' | 'invalid' | 'focused' | 'checked' | 'pressed' | 'selected' | 'expanded' | 'level'>

/**
 * The look one read of a page makes, from the page's document and the frames' documents inside it, in the page's order:
 * a node Chrome marks ignored is left out and its children take its place, one level up; the boxes Chrome lays text out
 * in are left out; runs of text side by side are one node, joined exactly as Chrome gives them; the document of a frame
 * follows its frame element's node, one level deeper, and nothing Chrome holds inside that node is read. A field gets
 * its value only when its document said it is not a password field. A password field is marked, with no value and
 * nothing inside it, and so is a field no longer in its document, without the mark; every node around a password field
 * but the document's root has its name withheld, since Chrome makes a name from what a field inside holds. What Chrome
 * shows inside a field of plain text is its value, so it is left out. Each element is numbered, with where the page
 * finds it again. The walk reads each of Chrome's nodes once and stops after `treeNodeLimit` nodes listed or runs of
 * text joined, saying so; a text takes no more runs once it is past `treeTextLimit`, and a name or value past it is cut
 * and says so.
 *
 * @example shapeTree({ nodes, document: 'a1', fields: new Map(), frames: new Map() }).nodes[0]?.role // 'RootWebArea'
 */
export function shapeTree(document: DocumentNodes): TreeObservation {
  const root = document.nodes[0]
  if (root === undefined) throw new CdpInvalidResponseError({ method: 'Accessibility.getFullAXTree', sessionId: undefined }, 'the tree has no root')
  const nodes: TreeNode[] = []
  const elements: string[] = []
  const stack: Visit[] = [{ id: root.nodeId, place: placeOf(document, [], []), depth: 0 }]
  let read = 0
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
    if (read >= treeNodeLimit) {
      truncated = true
      break
    }
    read += 1
    const last = nodes.at(-1)
    if (role === 'StaticText' && last !== undefined && last.role === 'StaticText' && last.depth === depth) {
      if (last.name.length <= treeTextLimit) last.name += name
      continue
    }
    const withheld = place.withheld.has(visit.id)
    const shaped: TreeNode = { depth, role: ariaSpelling(role), name: withheld ? '' : name, ...statesOf(node.properties ?? []), ...(withheld ? { hidden: ['name' as const] } : {}) }
    nodes.push(shaped)
    if (role === 'StaticText') continue
    const id = node.backendDOMNodeId
    const field = id === undefined ? undefined : place.document.fields.get(id)
    if (field === 'password') shaped.password = true
    const value = field === 'other' ? valueOf(node.value) : undefined
    if (value !== undefined) shaped.value = value
    if (id !== undefined && !notElements.has(role)) {
      shaped.element = elements.length
      elements.push(writeTreeNodeHandle({ node: id, frames: [...place.frames], documents: [...place.documents] }))
    }
    const framed = id === undefined ? undefined : place.document.frames.get(id)
    if (framed !== undefined || frameRoles.has(role)) {
      const frame = framed ?? { unread: 'Retest did not read the document of this frame.' }
      if ('unread' in frame) shaped.unread = frame.unread
      else if (id !== undefined) pushRoot(stack, frame, place, id, depth + 1)
      continue
    }
    if (field === 'password' || field === 'gone' || editsPlainText(node)) continue
    pushChildren(stack, node, place, depth + 1)
  }
  return { nodes: nodes.map(cutToLimit), nodesTruncated: truncated, elements }
}

function placeOf(document: DocumentNodes, frames: readonly number[], around: readonly string[]): Place {
  const byId = new Map(document.nodes.map((node): [string, ChromeNode] => [node.nodeId, node]))
  return { document, byId, withheld: withheldNames(document), frames, documents: [...around, document.document], seen: new Set() }
}

// Every node around a password field, up to the document's root, whose title is no field's: Chrome makes the name of a
// label, or of any node it names from what it holds, from what a field inside holds, and Retest never keeps that.
function withheldNames({ nodes, fields }: DocumentNodes): Set<string> {
  const parents = new Map<string, string>()
  for (const node of nodes) for (const child of node.childIds ?? []) parents.set(child, node.nodeId)
  const withheld = new Set<string>()
  for (const node of nodes) {
    if (node.backendDOMNodeId === undefined || fields.get(node.backendDOMNodeId) !== 'password') continue
    for (let id = parents.get(node.nodeId); id !== undefined && !withheld.has(id); id = parents.get(id)) withheld.add(id)
  }
  const root = nodes[0]
  if (root !== undefined) withheld.delete(root.nodeId)
  return withheld
}

// Children are pushed last first, so the first is taken next and the look keeps the page's order.
function pushChildren(stack: Visit[], node: ChromeNode, place: Place, depth: number): void {
  const children = node.childIds ?? []
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const id = children[index]
    if (id !== undefined) stack.push({ id, place, depth })
  }
}

// A frame's document, under the node of the frame element `owner` in the document `around` holds.
function pushRoot(stack: Visit[], document: DocumentNodes, around: Place, owner: number, depth: number): void {
  const root = document.nodes[0]
  if (root !== undefined) stack.push({ id: root.nodeId, place: placeOf(document, [...around.frames, owner], around.documents), depth })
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

type DocumentSource = { readonly session: CdpSession; readonly frameId: string; readonly main: boolean }

// One document: Retest's world in it first, then its tree, then, in that world, what its fields are, the token it drew,
// and the elements that hold its frames, each frame read in turn.
async function readDocument({ session, frameId, main }: DocumentSource, source: TreeSource, deadline: Deadline): Promise<DocumentNodes> {
  const { executionContextId: context } = await request(session, 'Page.createIsolatedWorld', { frameId, worldName }, worldSchema, sendOptions(deadline))
  const { nodes } = await request(session, 'Accessibility.getFullAXTree', main ? {} : { frameId }, fullTreeSchema, sendOptions(deadline))
  const { document, fields } = await readFields(new IsolatedWorld(session, () => frameId), context, fieldCandidates(nodes), deadline)
  // An element Chrome marks ignored, as one under aria-hidden, shows nothing of the frame it holds.
  const shown = new Set(nodes.flatMap((node) => (node.ignored || node.backendDOMNodeId === undefined ? [] : [node.backendDOMNodeId])))
  const frames = new Map<number, DocumentNodes | FrameUnread>()
  for (const owner of await frameOwners(session, context, deadline)) {
    if (!shown.has(owner.element)) continue
    const unread = { unread: `Retest reads the documents of iframe and frame elements only, and this frame's element is ${owner.tag}.` }
    frames.set(owner.element, readFrameTags.has(owner.tag) ? await readFrame(session, owner.frame, source, deadline) : unread)
  }
  return { nodes, document, fields, frames }
}

// What each field is, asked in Retest's world in the field's document, which reads its type and nothing it holds, with
// the token that world drew for its keys.
async function readFields(world: IsolatedWorld, context: number, ids: readonly number[], deadline: Deadline): Promise<{ document: string; fields: Map<number, FieldKind> }> {
  const fields: ArgumentsIn = async (scope, within) => (await resolveNodes(scope, ids, within)).map((objectId): WorldArgument => (objectId === undefined ? { value: null } : { objectId }))
  const { document, kinds } = await world.callIn(context, fieldKindsFunction, fields, fieldKindsSchema, deadline)
  if (kinds.length !== ids.length) throw new CdpInvalidResponseError({ method: 'Runtime.callFunctionOn', sessionId: undefined }, `it said what ${kinds.length} of ${ids.length} fields are`)
  return { document, fields: new Map(ids.map((id, index): [number, FieldKind] => [id, kinds[index] ?? 'gone'])) }
}

type FrameOwner = { readonly element: number; readonly frame: string; readonly tag: string }

// The elements of a document that hold a frame, found in the document by what they are, whatever role Chrome gives them:
// each iframe, frame, object and embed element the browser names a frame for, by its DOM node id.
async function frameOwners(session: CdpSession, context: number, deadline: Deadline): Promise<FrameOwner[]> {
  ownerLooks += 1
  const objectGroup = `retest-frame-owners-${ownerLooks}`
  try {
    const call = { functionDeclaration: frameOwnersFunction, executionContextId: context, returnByValue: false, objectGroup }
    const { result, exceptionDetails } = await request(session, 'Runtime.callFunctionOn', call, listAnswerSchema, sendOptions(deadline))
    if (exceptionDetails !== undefined) throw new Error(`Retest's page script failed: ${exceptionDetails.text}`)
    if (result.objectId === undefined) throw new CdpInvalidResponseError({ method: 'Runtime.callFunctionOn', sessionId: session.id }, 'it gave no list of frame elements')
    const { result: properties } = await request(session, 'Runtime.getProperties', { objectId: result.objectId, ownProperties: true }, propertiesSchema, sendOptions(deadline))
    const objectIds = properties.flatMap((property) => {
      const objectId = property.value?.objectId
      return /^\d+$/.test(property.name) && objectId !== undefined ? [objectId] : []
    })
    const described = await Promise.all(objectIds.map((objectId) => request(session, 'DOM.describeNode', { objectId }, ownerSchema, sendOptions(deadline))))
    return described.flatMap(({ node }) => (node.frameId === undefined ? [] : [{ element: node.backendNodeId, frame: node.frameId, tag: node.localName }]))
  } finally {
    session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined)
  }
}

// A frame's own document: through its own target's session for a frame of another process, which Retest sets up first,
// or else through the session of the document around it. A frame that cannot be read says why on its own node.
async function readFrame(around: CdpSession, frameId: string, source: TreeSource, deadline: Deadline): Promise<DocumentNodes | FrameUnread> {
  if (deadline.expired) return { unread: 'The time for this look ran out before Retest read this frame.' }
  const reach = (): Deadline => new Deadline(Math.min(frameReachMs, deadline.remainingMs), { signal: deadline.signal })
  try {
    const target = await source.frameTarget(frameId, reach())
    if (target !== undefined) return 'unreachable' in target ? unreachable(target.unreachable) : await readDocument({ session: target.session, frameId, main: false }, source, deadline)
    const first = await readDocument({ session: around, frameId, main: false }, source, deadline).then(
      (document) => ({ document }),
      (error: unknown) => ({ error }),
    )
    if ('document' in first) return first.document
    if (!(first.error instanceof CdpProtocolError)) throw first.error
    const refused = first.error
    // The browser may tell of a frame of another process only once a read of the document around it is under way, and
    // refuses that read; with no such frame, the frame went, or the read failed of its own accord.
    const late = await source.frameTarget(frameId, reach())
    if (late === undefined) return { unread: isGoneContext(refused) ? 'The frame went away, or opened another document, while Retest read it.' : `Retest could not read this frame: ${errorMessage(refused)}` }
    return 'unreachable' in late ? unreachable(late.unreachable) : await readDocument({ session: late.session, frameId, main: false }, source, deadline)
  } catch (error) {
    if (!unreadable(error, source.session)) throw error
    return { unread: `Retest could not read this frame: ${errorMessage(error)}` }
  }
}

function unreachable(reason: string): FrameUnread {
  return { unread: `Retest could not set this frame up to read it: ${reason}.` }
}

// What a frame that went, or that never answered, throws: its own node says so. The end of a frame's own target is the
// end of its document. Anything else, such as the page's own session ending or a look that was stopped, ends the look.
function unreadable(error: unknown, page: CdpSession): boolean {
  if (error instanceof CdpProtocolError || error instanceof CdpTimeoutError || error instanceof CdpInvalidResponseError) return true
  return (error instanceof CdpDisconnectedError || error instanceof CdpClosedError) && error.sessionId !== page.id
}
