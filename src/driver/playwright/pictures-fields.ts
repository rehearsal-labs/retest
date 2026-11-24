import type { FieldFact, FieldRead, FieldWatchAnswer, SecretFieldWatch } from '../../media/policy.ts'
import type { Call } from './call.ts'
import type { Frame, Locator } from './library.ts'
import type { PageSession } from './session.ts'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { parse, s } from '../../protocol/schema.ts'
import { DeadlineReached } from './call.ts'
import { ownPart, ownPartIn } from './joined-selector.ts'
import { loadPlaywright } from './library.ts'

// Lane D7 (C-063, C-064): the field a secret is typed into, read for the pixel policy. Just before the first key the
// driver reads what the field is and starts watching it; after the last key, and again every `readEveryMs` while the
// policy asks, it reads whether the field still masks what it holds, shows it, is empty, or left its document. Each read
// is one query in Playwright's utility world, apart from the page's own world, so a page that redefines `type`, `value`
// or `isConnected` changes nothing Retest reads (probe A1). A field masks only as an input of type `password`, which
// Chromium, Firefox and WebKit draw as dots whatever style the page gives it; a text field styled to look masked
// (`-webkit-text-security`, a font of dots) can drop that style at any moment without a trace, so it counts as showing
// its text. Between two reads the finder counts every change of the field's `type` and every time the field is put back
// into its document, which a read cannot see after the fact; the policy then withholds the whole time since the read
// before. The policy keeps each capture only once a read sent after it has answered (src/media/policy.ts).

/** How often, in milliseconds, a watched field is read. */
export const readEveryMs = 40

/** How long, in milliseconds, one read of a watched field may take before it counts as unread. */
const readTimeoutMs = 1000

// The finder's name, made once per process, so no page can name it.
const engineName = `retest-field-${randomBytes(8).toString('hex')}`

/** The name of the fields' selector engine in this process. */
export const fieldEngineName: string = engineName

// The finder's source. Its state lives in its closure, one per document and world: each watched field by its token, the
// changes counted since it was found. `watch` is chained after the field's locator, `read` is asked of the document.
const engineSource = String.raw`(() => {
  const fields = new Map()
  const typeOf = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'type').get
  const inputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').get
  const areaValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').get
  const connected = Object.getOwnPropertyDescriptor(Node.prototype, 'isConnected').get
  const editable = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'isContentEditable').get
  const text = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent').get
  const contains = Node.prototype.contains
  const rootOf = Node.prototype.getRootNode
  const decode = (body) => JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/')))
  const kindOf = (element) => {
    if (element instanceof HTMLInputElement) return 'input'
    if (element instanceof HTMLTextAreaElement) return 'textarea'
    if (element instanceof HTMLElement && editable.call(element)) return 'editable'
    return 'other'
  }
  // Whether a node put into a document holds the field, across the shadow roots between them.
  const holds = (node, element) => {
    for (let current = element; current; ) {
      if (node === current || contains.call(node, current)) return true
      const root = rootOf.call(current)
      current = root instanceof ShadowRoot ? root.host : null
    }
    return false
  }
  const watch = (element) => {
    const state = { element, changes: 0 }
    new MutationObserver(() => { state.changes += 1 }).observe(element, { attributes: true, attributeFilter: ['type'] })
    const back = new MutationObserver((records) => {
      for (const record of records) for (const node of record.addedNodes) if (holds(node, element)) state.changes += 1
    })
    back.observe(element.ownerDocument, { childList: true, subtree: true })
    for (let root = rootOf.call(element); root instanceof ShadowRoot; root = rootOf.call(root.host)) back.observe(root, { childList: true, subtree: true })
    return state
  }
  const read = (state) => {
    const { element } = state
    const kind = kindOf(element)
    const value = kind === 'input' ? inputValue.call(element) : kind === 'textarea' ? areaValue.call(element) : text.call(element)
    return {
      known: true,
      kind,
      inputType: kind === 'input' ? typeOf.call(element) : null,
      connected: connected.call(element),
      empty: value === '',
      changes: state.changes,
    }
  }
  // Plain elements: a name of Retest's own could be defined by the page as a custom element, whose constructor runs.
  const answer = (value) => {
    const holder = document.createElement('div')
    holder.textContent = JSON.stringify(value)
    return holder
  }
  const run = (root, body) => {
    const request = decode(body)
    if (request.op === 'watch') {
      if (!(root instanceof Element)) return []
      let state = fields.get(request.token)
      if (state === undefined) {
        state = watch(root)
        fields.set(request.token, state)
      }
      return [answer(read(state))]
    }
    const state = fields.get(request.token)
    if (state === undefined) return [answer({ known: false })]
    if (request.op === 'forget') {
      fields.delete(request.token)
      return [answer({ known: false })]
    }
    return [answer(read(state))]
  }
  return { query: (root, body) => run(root, body)[0] ?? null, queryAll: (root, body) => run(root, body) }
})()`

let registering: Promise<void> | undefined

/** Registers the field's finder before any browser starts, so every document of every page has it. */
export function registerFieldFinder(): Promise<void> {
  registering ??= loadPlaywright()
    .then((library) => library.selectors.register(engineName, { content: engineSource }, { contentScript: true }))
    .catch((error: unknown) => {
      registering = undefined
      throw error
    })
  return registering
}

const readSchema = s.union([
  s.object({
    known: s.literal(true),
    kind: s.enum(['input', 'textarea', 'editable', 'other']),
    inputType: s.nullable(s.string()),
    connected: s.boolean(),
    empty: s.boolean(),
    changes: s.number({ integer: true, min: 0 }),
  }),
  s.object({ known: s.literal(false) }),
])

/** What one read of a field answered: the field in its document, or `known: false` when its document no longer has it. */
type FieldAnswer = { known: true; kind: 'input' | 'textarea' | 'editable' | 'other'; inputType: string | null; connected: boolean; empty: boolean; changes: number }
type ReadAnswer = FieldAnswer | { known: false }

/**
 * One part of the fields' selector: `request` as JSON in base64url, which holds no character Playwright's splitter reads.
 *
 * @example fieldPart({ op: 'read', token: 't1' }) // 'retest-field-3f9c…=eyJvcCI6…'
 */
export function fieldPart(request: Record<string, unknown>): string {
  return ownPart(engineName, Buffer.from(JSON.stringify(request)).toString('base64url'))
}

function readAnswer(text: string | null): ReadAnswer {
  const answer = parse(readSchema, text === null ? null : JSON.parse(text))
  if (!answer.ok) throw new Error(`Retest's read of a field answered what Retest cannot read: ${answer.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}`)
  return answer.value
}

/**
 * What a read of a field says to the policy: it holds nothing, left its document, masks what it holds (an input of type
 * `password`), or shows it.
 *
 * @example stateOf({ known: true, kind: 'input', inputType: 'password', connected: true, empty: false, changes: 0 }) // 'masks'
 */
export function stateOf(answer: ReadAnswer, browser: { readonly reveals: boolean } = { reveals: false }): FieldRead['state'] {
  if (!answer.known) return 'ended'
  if (answer.empty) return 'empty'
  if (!answer.connected) return 'gone'
  return masks(answer) && !browser.reveals ? 'masks' : 'shows'
}

// Review finding 10: Edge draws its own button in a password field that shows what was typed, without changing the
// field's type, so on Edge's channels a password field counts as one that shows its text.
function revealsPasswords(session: PageSession): boolean {
  return session.channel?.startsWith('msedge') === true
}

function masks(answer: FieldAnswer): boolean {
  return answer.kind === 'input' && answer.inputType?.toLowerCase() === 'password'
}

function factOf(session: PageSession, answer: FieldAnswer): FieldFact {
  const { engine } = session
  if (answer.kind === 'input') return { kind: 'web', engine, element: 'input', inputType: answer.inputType ?? 'text', ...(revealsPasswords(session) ? { reveals: true as const } : {}) }
  return { kind: 'web', engine, element: answer.kind }
}

type Watched = { readonly frame: Frame; readonly token: string; readonly watch: SecretFieldWatch; changes: number }

type Watcher = { readonly fields: Watched[]; reading?: Promise<void> | undefined }

// The watch the runner gave for a page's next secret fill, and the fields each page watches.
const next = new WeakMap<PageSession, SecretFieldWatch>()
const watchers = new WeakMap<PageSession, Watcher>()

/** Keeps the runner's watch for the page's next secret fill, which reads its field with it (`foundField`). */
export function watchNextFill(session: PageSession, watch: SecretFieldWatch): void {
  next.set(session, watch)
}

/**
 * Just before a secret fill's first key: reads the field the guard armed, in the frame `frame` finds, starts counting its changes,
 * tells the runner's watch what it is, and from the last key on reads it again and again (`readFields`). Does nothing
 * when the runner gave no watch for this fill. A field that cannot be read is told as one, which the policy withholds;
 * only a time that ran out or a stop is thrown, before any key.
 */
export async function foundField(session: PageSession, field: { readonly locator: Locator; readonly frame: () => Promise<Frame | undefined> }, call: Call): Promise<FoundField | undefined> {
  const watch = next.get(session)
  if (watch === undefined) return undefined
  next.delete(session)
  const token = randomUUID()
  const readUs = watch.clock()
  const watching = ownPartIn(field.locator, engineName, fieldPart({ op: 'watch', token }))
  try {
    const frame = await field.frame()
    if (frame === undefined) throw new Error('the field left its document before Retest read it')
    const text = await call.within(watching.textContent({ timeout: call.deadline.commandTimeoutMs }))
    const answer = readAnswer(text)
    if (!answer.known) throw new Error('the field could not be found again')
    watch.found(factOf(session, answer), readUs)
    return { frame, token, watch, changes: answer.changes }
  } catch (error) {
    if (error instanceof DeadlineReached || call.signal?.aborted === true) throw error
    watch.found({ kind: 'unread', reason: error instanceof Error ? error.message : String(error) }, readUs)
    return undefined
  }
}

/** A field `foundField` read and watches, for `readFields` once the keys are in. */
export type FoundField = { readonly frame: Frame; readonly token: string; readonly watch: SecretFieldWatch; readonly changes: number }

/** From the last key on, reads the field again and again, until the policy says nothing of it can show the secret. */
export function readFields(session: PageSession, found: FoundField): void {
  const watcher = watchers.get(session) ?? { fields: [] }
  watchers.set(session, watcher)
  watcher.fields.push({ ...found })
  watcher.reading ??= readLoop(session, watcher).finally(() => {
    watcher.reading = undefined
  })
}

// Reads every watched field of the page, each in its own frame, every `readEveryMs`, the first at once, until none is
// watched. A page that closed ends each field's watch.
async function readLoop(session: PageSession, watcher: Watcher): Promise<void> {
  while (watcher.fields.length > 0) {
    for (const field of [...watcher.fields]) {
      if ((await readOnce(session, field)) === 'done') watcher.fields.splice(watcher.fields.indexOf(field), 1)
    }
    if (watcher.fields.length > 0) await sleep(readEveryMs)
  }
}

// One read of a watched field, told to the runner's watch with when it was sent and when it answered. A field whose watch
// is done is forgotten in its document.
async function readOnce(session: PageSession, field: Watched): Promise<FieldWatchAnswer> {
  const { watch, frame, token } = field
  const sentUs = watch.clock()
  const tell = (state: FieldRead['state'], changed: boolean): FieldWatchAnswer => watch.read({ state, changed, sentUs, answeredUs: watch.clock() })
  if (session.page.isClosed() || frame.isDetached()) return tell('ended', false)
  let answer: ReadAnswer
  const reading = ownPartIn(frame, engineName, fieldPart({ op: 'read', token }))
  try {
    answer = readAnswer(await reading.textContent({ timeout: readTimeoutMs }))
  } catch {
    // A frame that went while it was read takes the field with it; any other failure is a read that did not answer.
    return tell(session.page.isClosed() || frame.isDetached() ? 'ended' : 'unread', false)
  }
  const changed = answer.known && answer.changes > field.changes
  if (answer.known) field.changes = answer.changes
  const told = tell(stateOf(answer, { reveals: revealsPasswords(session) }), changed)
  if (told === 'done' && answer.known) void ownPartIn(frame, engineName, fieldPart({ op: 'forget', token })).textContent({ timeout: readTimeoutMs }).catch(() => undefined)
  return told
}
