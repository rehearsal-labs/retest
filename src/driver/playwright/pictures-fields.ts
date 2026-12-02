import type { FieldFact, FieldRead, FieldWatchAnswer, SecretFieldWatch } from '../../media/policy.ts'
import type { Call } from './call.ts'
import type { Frame, Locator } from './library.ts'
import type { PageSession } from './session.ts'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { parse, s } from '../../protocol/schema.ts'
import { originOf } from '../../protocol/url.ts'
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
//
// A number field that holds text it cannot read as a number has an empty `value` while it draws the text, so a field
// reads empty only when its value is empty and the browser holds no input it could not convert (`validity.badInput`).
//
// From just before a page's first watched fill until its session ends, the driver also looks at the whole page every
// `readEveryMs`: a browser puts a text field's value back after a reload or a move through history, into a document no
// read follows. A look asks each document of the page on an origin a secret of the page may be typed on whether any
// field that shows its text holds such a secret, and answers with the secret's name or none, and asks the page's top
// document whether it has painted since it came up: an engine can keep the document before it on screen until then,
// as WebKit's stream does on Windows, so a field whose document went stays withheld until then. The look is told salted
// SHA-256 digests of each secret, never its text, and digests each field's text in Playwright's utility world, where the
// page's scripts cannot reach: no field's text, digest or length leaves the page. The salt is made once per process and
// written only into the finder's source, so no selector a look sends, and no failure of one, carries it.

/** How often, in milliseconds, a watched field is read and a watched page looked at. */
export const readEveryMs = 40

/** How long, in milliseconds, one read of a watched field may take before it counts as unread. */
const readTimeoutMs = 1000

// The finder's name, made once per process, so no page can name it.
const engineName = `retest-field-${randomBytes(8).toString('hex')}`

/** The name of the fields' selector engine in this process. */
export const fieldEngineName: string = engineName

// The salt of every digest a look compares.
const salt = randomBytes(16).toString('hex')

/** How often, in milliseconds, a look walks the whole document again, for a shadow root no observer heard of. */
export const wholeWalkEveryMs = 2000

/**
 * How long, in milliseconds, every look walks the whole document after a field that held a typed secret was emptied,
 * taken out or changed: a page that moves a secret, as into a field of a shadow root it attaches to an element already
 * in place, which no observer hears, moves it then.
 */
export const wholeWalkAfterChangeMs = 2000

/**
 * SHA-256 of a text's UTF-8 bytes, as lowercase hex, written as JavaScript source for the finder, which runs it in the
 * browser: `digestOf(text)`. Its constants are written out, so every engine computes the same digest Node.js does.
 */
export const digestSource: string = String.raw`const digestOf = (() => {
  const encoder = new TextEncoder()
  const rounds = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ])
  const start = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
  const turn = (word, by) => (word >>> by) | (word << (32 - by))
  return (text) => {
    const bytes = encoder.encode(text)
    const length = Math.ceil((bytes.length + 9) / 64) * 64
    const padded = new Uint8Array(length)
    padded.set(bytes)
    padded[bytes.length] = 0x80
    const view = new DataView(padded.buffer)
    view.setUint32(length - 8, Math.floor(bytes.length / 0x20000000))
    view.setUint32(length - 4, (bytes.length * 8) >>> 0)
    const state = start.slice()
    const words = new Uint32Array(64)
    for (let block = 0; block < length; block += 64) {
      for (let at = 0; at < 16; at++) words[at] = view.getUint32(block + at * 4)
      for (let at = 16; at < 64; at++) {
        const low = words[at - 15]
        const high = words[at - 2]
        words[at] = words[at - 16] + (turn(low, 7) ^ turn(low, 18) ^ (low >>> 3)) + words[at - 7] + (turn(high, 17) ^ turn(high, 19) ^ (high >>> 10))
      }
      let [a, b, c, d, e, f, g, h] = state
      for (let at = 0; at < 64; at++) {
        const first = (h + (turn(e, 6) ^ turn(e, 11) ^ turn(e, 25)) + ((e & f) ^ (~e & g)) + rounds[at] + words[at]) >>> 0
        const second = ((turn(a, 2) ^ turn(a, 13) ^ turn(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0
        h = g
        g = f
        f = e
        e = (d + first) >>> 0
        d = c
        c = b
        b = a
        a = (first + second) >>> 0
      }
      const worked = [a, b, c, d, e, f, g, h]
      for (let at = 0; at < 8; at++) state[at] = (state[at] + worked[at]) >>> 0
    }
    return state.map((word) => word.toString(16).padStart(8, '0')).join('')
  }
})()`

// The finder's source. Its state lives in its closure, one per document and world: each watched field by its token, the
// changes counted since it was found. `watch` is chained after the field's locator; `read` and `look` are asked of the
// document.
const engineSource = String.raw`(() => {
  const fields = new Map()
  const typeOf = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'type').get
  const inputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').get
  const validity = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'validity').get
  const badInput = Object.getOwnPropertyDescriptor(ValidityState.prototype, 'badInput').get
  const areaValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').get
  const connected = Object.getOwnPropertyDescriptor(Node.prototype, 'isConnected').get
  const editable = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'isContentEditable').get
  const text = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent').get
  const parentOf = Object.getOwnPropertyDescriptor(Node.prototype, 'parentElement').get
  const shadowOf = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot').get
  const hasAttribute = Element.prototype.hasAttribute
  const paints = Performance.prototype.getEntriesByType
  const frameRequest = window.requestAnimationFrame.bind(window)
  const now = Performance.prototype.now
  const documentAll = Document.prototype.querySelectorAll
  const fragmentAll = DocumentFragment.prototype.querySelectorAll
  const elementAll = Element.prototype.querySelectorAll
  const matchesOf = Element.prototype.matches
  const rootElement = Object.getOwnPropertyDescriptor(Document.prototype, 'documentElement').get
  const activeTransition = Object.getOwnPropertyDescriptor(Document.prototype, 'activeViewTransition')?.get
  const contains = Node.prototype.contains
  const rootOf = Node.prototype.getRootNode
  const decode = (body) => JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/')))
  ` + digestSource + String.raw`
  const salt = '` + salt + String.raw`'
  const wholeWalkEveryMs = ` + String(wholeWalkEveryMs) + String.raw`
  const wholeWalkAfterChangeMs = ` + String(wholeWalkAfterChangeMs) + String.raw`

  const kindOf = (element) => {
    if (element instanceof HTMLInputElement) return 'input'
    if (element instanceof HTMLTextAreaElement) return 'textarea'
    if (element instanceof HTMLElement && editable.call(element)) return 'editable'
    return 'other'
  }
  // Text the field draws that its value does not hold, as a number field's text that is no number.
  const unreadable = (element) => badInput.call(validity.call(element)) === true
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
  // Whether a view transition runs in the document. Until it ends it can draw a picture of the page from before it,
  // over the page or over the next document, so a field the page emptied or left can still be on screen.
  const transitioning = () => {
    if (activeTransition !== undefined && activeTransition.call(document) != null) return true
    const root = rootElement.call(document)
    if (root === null) return false
    try {
      return matchesOf.call(root, ':active-view-transition')
    } catch {
      return false
    }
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
      empty: value === '' && !(kind === 'input' && unreadable(element)),
      changes: state.changes,
      transition: transitioning(),
    }
  }
  // The fields a look reads, found by one walk of the document and of every open shadow root in it, then kept up to date
  // by observing them: a node put into one is walked when the next look comes, and an element given contenteditable is
  // added. A shadow root a page attaches to an element already in place makes no change an observer hears, so the whole
  // walk is made again every few seconds.
  const tracked = new Set()
  const observed = new WeakSet()
  const added = []
  let walkedAt = undefined
  // Until when every look walks the whole document, after a field that held a typed secret was emptied, taken out or
  // changed; and the fields the last look found holding one.
  let wholeUntil = 0
  let holding = new Set()
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'attributes') added.push(record.target)
      else for (const node of record.addedNodes) added.push(node)
    }
  })
  const isField = (element) => element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || hasAttribute.call(element, 'contenteditable')
  const observe = (root) => {
    if (observed.has(root)) return
    observed.add(root)
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['contenteditable'] })
  }
  const enter = (element) => {
    if (isField(element)) tracked.add(element)
    const shadow = shadowOf.call(element)
    if (!shadow) return
    observe(shadow)
    walk(shadow)
  }
  const walk = (node) => {
    const all = node instanceof Document ? documentAll : node instanceof DocumentFragment ? fragmentAll : node instanceof Element ? elementAll : undefined
    if (all === undefined) return
    if (node instanceof Element) enter(node)
    for (const element of all.call(node, '*')) enter(element)
  }
  const refresh = (whole) => {
    if (whole || walkedAt === undefined || now.call(performance) < wholeUntil || now.call(performance) - walkedAt > wholeWalkEveryMs) {
      tracked.clear()
      added.length = 0
      observe(document)
      walk(document)
      walkedAt = now.call(performance)
      return
    }
    for (const node of added.splice(0)) walk(node)
  }
  // The text a field shows, true for text it shows and cannot give, or undefined for a field that shows none: a password
  // field unless the browser shows its text, a hidden input, and an element inside one a person types into.
  const shownBy = (element, reveals) => {
    const kind = kindOf(element)
    if (kind === 'textarea') return areaValue.call(element)
    if (kind === 'editable') {
      const parent = parentOf.call(element)
      return parent instanceof HTMLElement && editable.call(parent) ? undefined : text.call(element)
    }
    if (kind !== 'input') return undefined
    const type = String(typeOf.call(element)).toLowerCase()
    if (type === 'hidden' || (type === 'password' && !reveals)) return undefined
    const value = inputValue.call(element)
    return value === '' && unreadable(element) ? true : value
  }
  // The digests of a field's text, kept while the text stays the same: of the text, and of it without spaces and dashes.
  const digested = new WeakMap()
  const digestsOf = (element, shown) => {
    const last = digested.get(element)
    if (last !== undefined && last.shown === shown) return last.digests
    const plain = shown.replace(/[\s-]/g, '')
    const digests = shown.length < 4 ? [] : [digestOf(salt + '\u0000' + shown), ...(plain !== shown && plain.length >= 4 ? [digestOf(salt + '\u0000' + plain)] : [])]
    digested.set(element, { shown, digests })
    return digests
  }
  // The name of a secret a field of the document shows, or null. A field the driver reads on its own is left to that read.
  // Every field is read and digested whether or not one before it matched, so how long a look takes says nothing of a
  // match.
  const look = (request) => {
    if (request.digests.length === 0 && request.latest === null) return null
    refresh(request.whole)
    const secrets = new Map(request.digests.map((entry) => [entry.digest, entry.secret]))
    const skipped = new Set(request.skip.map((token) => fields.get(token)?.element))
    let found = null
    const held = new Set()
    for (const element of tracked) {
      // A field taken out is walked again when the page puts it back.
      if (!connected.call(element)) {
        tracked.delete(element)
        continue
      }
      if (skipped.has(element)) continue
      const shown = shownBy(element, request.reveals)
      if (shown === undefined) continue
      if (shown === true) {
        found ??= request.latest
        held.add(element)
        continue
      }
      for (const digest of digestsOf(element, shown)) {
        if (!secrets.has(digest)) continue
        found ??= secrets.get(digest)
        held.add(element)
      }
    }
    for (const element of holding) if (!held.has(element)) wholeUntil = now.call(performance) + wholeWalkAfterChangeMs
    holding = held
    return found
  }

  // Whether the document has painted: the browser counted a paint of it, or it has rendered, which an animation frame
  // asked for at the first look coming says. A document whose rendering is held, as by a stylesheet it waits for, gets
  // no animation frame, and an engine can show the document before it meanwhile.
  let rendered = false
  let asked = false
  const painted = () => {
    if (!asked) {
      asked = true
      frameRequest(() => { rendered = true })
    }
    // A view transition can still show the document before this one, however this one has painted.
    const moving = transitioning()
    return { painted: !moving && paints.call(performance, 'paint').length > 0, rendered: !moving && rendered }

  }
  // Plain elements: a name of Retest's own could be defined by the page as a custom element, whose constructor runs.
  const answer = (value) => {
    const holder = document.createElement('div')
    holder.textContent = JSON.stringify(value)
    return holder
  }
  const run = (root, body) => {
    const request = decode(body)
    if (request.op === 'look') return [answer({ holds: look(request), ...painted() })]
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
    transition: s.boolean(),
  }),
  s.object({ known: s.literal(false) }),
])

const lookSchema = s.object({ holds: s.nullable(s.string()), painted: s.boolean(), rendered: s.boolean() })

/** What one read of a field answered: the field in its document, or `known: false` when its document no longer has it. */
type FieldAnswer = { known: true; kind: 'input' | 'textarea' | 'editable' | 'other'; inputType: string | null; connected: boolean; empty: boolean; changes: number; transition: boolean }
type ReadAnswer = FieldAnswer | { known: false }

/**
 * One part of the fields' selector: `request` as JSON in base64url, which holds no character Playwright's splitter reads.
 *
 * @example fieldPart({ op: 'read', token: 't1' }) // 'retest-field-3f9c…=eyJvcCI6…'
 */
export function fieldPart(request: Record<string, unknown>): string {
  return ownPart(engineName, Buffer.from(JSON.stringify(request)).toString('base64url'))
}

/**
 * The digests a look compares a field's text with, for a secret's text: of the text, and of it without spaces and
 * dashes when that differs and keeps four characters, each salted with this process's salt.
 *
 * @example textDigests('4242 4242 4242 4242').length // 2
 */
export function textDigests(text: string): string[] {
  const plain = text.replace(/[\s-]/g, '')
  return [digestOf(text), ...(plain !== text && plain.length >= 4 ? [digestOf(plain)] : [])]
}

function digestOf(text: string): string {
  return createHash('sha256').update(`${salt}\u0000${text}`, 'utf8').digest('hex')
}

function readAnswer(text: string | null): ReadAnswer {
  const answer = parse(readSchema, text === null ? null : JSON.parse(text))
  if (!answer.ok) throw new Error(`Retest's read of a field answered what Retest cannot read: ${answer.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}`)
  return answer.value
}

function lookAnswer(text: string | null): { readonly holds: string | null; readonly painted: boolean; readonly rendered: boolean } {

  const answer = parse(lookSchema, text === null ? null : JSON.parse(text))
  if (!answer.ok) throw new Error(`Retest's look at a page answered what Retest cannot read: ${answer.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}`)
  return answer.value
}

/**
 * What a read of a field says to the policy: it holds nothing, left its document, masks what it holds (an input of type
 * `password`), or shows it.
 *
 * @example stateOf({ known: true, kind: 'input', inputType: 'password', connected: true, empty: false, changes: 0, transition: false }) // 'masks'
 */
export function stateOf(answer: ReadAnswer, browser: { readonly reveals: boolean } = { reveals: false }): FieldRead['state'] {
  if (!answer.known) return 'ended'
  if (answer.empty) return 'empty'
  if (!answer.connected) return 'gone'
  return masks(answer) && !browser.reveals ? 'masks' : 'shows'
}

// Edge draws its own button in a password field that shows what was typed, without changing the field's type, so on
// Edge's channels a password field counts as one that shows its text.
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

// One secret typed in the page: the digests a look compares a field's text with, and the origins it may be typed on, the
// only documents that are given them.
type Typed = { readonly digests: readonly string[]; readonly origins: Set<string> }

// What a page's looks compare: each secret typed in the page by name, in the order typed, the frames whose document went
// while a watched field was in them, which a look waits to see painted, and the watch the latest fill gave. `ended` once
// the policy said the page's watch is over.
type Looks = { readonly secrets: Map<string, Typed>; readonly unpainted: Set<Frame>; watch: SecretFieldWatch; ended: boolean; wholeUntil: number }

// A page's watched fields, the tokens of fields found and not yet read, which a look leaves to their own reads, and
// its looks.
type Watcher = { readonly fields: Watched[]; readonly found: Set<string>; looks?: Looks | undefined; reading?: Promise<void> | undefined }

// The watch the runner gave for a page's next secret fill, and what each page watches.
const next = new WeakMap<PageSession, SecretFieldWatch>()
const watchers = new WeakMap<PageSession, Watcher>()

function watcherOf(session: PageSession): Watcher {
  const watcher = watchers.get(session) ?? { fields: [], found: new Set<string>() }
  watchers.set(session, watcher)
  return watcher
}

/**
 * Keeps the runner's watch for the page's next secret fill, which reads its field with it (`foundField`), and looks at
 * the page with it whenever the watch says the page is to be looked at, until the policy says the page's watch is over.
 */
export function watchNextFill(session: PageSession, watch: SecretFieldWatch): void {
  next.set(session, watch)
  const watcher = watcherOf(session)
  if (watcher.looks === undefined) watcher.looks = { secrets: new Map(), unpainted: new Set(), watch, ended: false, wholeUntil: 0 }
  else Object.assign(watcher.looks, { watch, ended: false })
  keepReading(session, watcher)
}

/** What a secret fill types, for the page's looks: the text, the secret's name, and the origins it may be typed on. */
export type TypedSecret = { readonly text: string; readonly secret: string; readonly origins: readonly string[] | undefined }

/**
 * Just before a secret fill's first key: tells the page's looks what is typed, reads the field the guard armed, in the
 * frame `frame` finds, starts counting its changes, tells the runner's watch what it is, and from the last key on reads it
 * again and again (`readFields`). Does nothing when the runner gave no watch for this fill. A field that cannot be read is
 * told as one, which the policy withholds; only a time that ran out or a stop is thrown, before any key.
 */
export async function foundField(session: PageSession, field: { readonly locator: Locator; readonly frame: () => Promise<Frame | undefined> }, typed: TypedSecret, call: Call): Promise<FoundField | undefined> {
  const watch = next.get(session)
  if (watch === undefined) return undefined
  next.delete(session)
  const watcher = watcherOf(session)
  const looks = watcher.looks
  // A secret typed again keeps its place as the latest, for a field whose text no look can read.
  const known = looks?.secrets.get(typed.secret)
  const origins = new Set([...(known?.origins ?? []), ...(typed.origins ?? [])])
  if (looks !== undefined) {
    looks.secrets.delete(typed.secret)
    looks.secrets.set(typed.secret, { digests: [...new Set([...(known?.digests ?? []), ...textDigests(typed.text)])], origins })
  }
  const token = randomUUID()
  const readUs = watch.clock()
  const watching = ownPartIn(field.locator, engineName, fieldPart({ op: 'watch', token }))
  try {
    const frame = await field.frame()
    if (frame === undefined) throw new Error('the field left its document before Retest read it')
    const origin = originOf(frame.url())
    if (origin !== undefined) origins.add(origin)
    // The field's own reads decide it; the page's looks leave it to them from now on.
    watcher.found.add(token)
    const text = await call.within(watching.textContent({ timeout: call.deadline.commandTimeoutMs }))
    const answer = readAnswer(text)
    if (!answer.known) throw new Error('the field could not be found again')
    watch.found(factOf(session, answer), readUs)
    return { frame, token, watch, changes: answer.changes }
  } catch (error) {
    watcher.found.delete(token)
    if (error instanceof DeadlineReached || call.signal?.aborted === true) throw error
    watch.found({ kind: 'unread', reason: error instanceof Error ? error.message : String(error) }, readUs)
    return undefined
  } finally {
    keepReading(session, watcher)
  }
}

/** A field `foundField` read and watches, for `readFields` once the keys are in. */
export type FoundField = { readonly frame: Frame; readonly token: string; readonly watch: SecretFieldWatch; readonly changes: number }

/** From the last key on, reads the field again and again, until the policy says nothing of it can show the secret. */
export function readFields(session: PageSession, found: FoundField): void {
  const watcher = watcherOf(session)
  watcher.fields.push({ ...found })
  keepReading(session, watcher)
}

function keepReading(session: PageSession, watcher: Watcher): void {
  watcher.reading ??= readLoop(session, watcher).finally(() => {
    watcher.reading = undefined
  })
}

function looking(watcher: Watcher): Looks | undefined {
  const { looks } = watcher
  return looks !== undefined && !looks.ended && looks.watch.looking() ? looks : undefined
}

// Reads every watched field of the page, each in its own frame, and looks at the page while the watch asks, every
// `readEveryMs`, the first at once, until no field is watched or about to be and the page is not to be looked at. A page
// that closed ends each field's watch.
async function readLoop(session: PageSession, watcher: Watcher): Promise<void> {
  const busy = (): boolean => watcher.fields.length > 0 || watcher.found.size > 0 || looking(watcher) !== undefined
  while (busy()) {
    for (const field of [...watcher.fields]) {
      if ((await readOnce(session, watcher, field)) !== 'done') continue
      watcher.fields.splice(watcher.fields.indexOf(field), 1)
      watcher.found.delete(field.token)
    }
    const looks = looking(watcher)
    if (looks !== undefined && (await lookOnce(session, watcher, looks)) === 'done') looks.ended = true
    if (busy()) await sleep(readEveryMs)
  }
}

// One read of a watched field, told to the runner's watch with when it was sent and when it answered. A field whose watch
// is done is forgotten in its document. A frame whose document went with the field is one the page's looks wait to see
// painted, as they wait for the top document.
async function readOnce(session: PageSession, watcher: Watcher, field: Watched): Promise<FieldWatchAnswer> {
  const { watch, frame, token } = field
  const sentUs = watch.clock()
  const tell = (state: FieldRead['state'], changed: boolean): FieldWatchAnswer => {
    if (state === 'ended' && frame !== session.page.mainFrame() && !frame.isDetached()) watcher.looks?.unpainted.add(frame)
    return watch.read({ state, changed, sentUs, answeredUs: watch.clock() })
  }
  if (session.page.isClosed() || frame.isDetached()) return tell('ended', false)
  let answer: ReadAnswer
  const reading = ownPartIn(frame, engineName, fieldPart({ op: 'read', token }))
  try {
    answer = readAnswer(await reading.textContent({ timeout: readTimeoutMs }))
  } catch {
    // A frame that went while it was read takes the field with it; any other failure is a read that did not answer.
    return tell(session.page.isClosed() || frame.isDetached() ? 'ended' : 'unread', false)
  }
  const state = stateOf(answer, { reveals: revealsPasswords(session) })
  // While a view transition runs, the field's document can still show a picture of it from before, so a field that no
  // longer shows the secret is no proof yet: the read confirms nothing, and a change is told at the read after it.
  if (answer.known && answer.transition && state !== 'shows') return tell('unread', false)
  const changed = answer.known && answer.changes > field.changes
  if (answer.known) field.changes = answer.changes
  // A page that moves a secret out of a field moves it now: the looks walk the whole page for a while.
  if (changed || state === 'empty' || state === 'gone') {
    const looks = watcher.looks
    if (looks !== undefined) looks.wholeUntil = performance.now() + wholeWalkAfterChangeMs
  }
  const told = tell(state, changed)
  if (told === 'done' && answer.known) void ownPartIn(frame, engineName, fieldPart({ op: 'forget', token })).textContent({ timeout: readTimeoutMs }).catch(() => undefined)
  return told
}

// One look at the page, told to the runner's watch with when it was sent and when it answered: at every document of the
// page on an origin a secret of the page may be typed on, each given the digests of those secrets alone, for the first
// secret a field shows; and at the top document, and at each frame whose watched field's document went, whatever their
// origin, for whether each has painted. A look that did not answer says so.
async function lookOnce(session: PageSession, watcher: Watcher, looks: Looks): Promise<FieldWatchAnswer> {
  const { watch } = looks
  if (session.page.isClosed()) return 'done'
  const sentUs = watch.clock()
  const top = session.page.mainFrame()
  for (const frame of looks.unpainted) if (frame.isDetached()) looks.unpainted.delete(frame)
  const typedOn = (frame: Frame): [string, Typed][] => [...looks.secrets].filter(([, typed]) => typed.origins.has(originOf(frame.url()) ?? ''))
  const frames = [...new Set([top, ...looks.unpainted, ...session.page.frames().filter((frame) => !frame.isDetached() && typedOn(frame).length > 0)])]
  const reveals = revealsPasswords(session)
  let unread = false
  let painted = true
  let rendered = true
  let holds: string | undefined
  for (const frame of frames) {
    const secrets = typedOn(frame)
    const digests = secrets.flatMap(([secret, typed]) => typed.digests.map((digest) => ({ digest, secret })))
    const request = fieldPart({ op: 'look', digests, latest: secrets.at(-1)?.[0] ?? null, skip: [...watcher.found], reveals, whole: performance.now() < looks.wholeUntil })

    let answer: { readonly holds: string | null; readonly painted: boolean; readonly rendered: boolean }
    try {
      answer = lookAnswer(await ownPartIn(frame, engineName, request).textContent({ timeout: readTimeoutMs }))
    } catch {
      // A frame that went while it was looked at takes its fields with it; any other failure is a look that did not answer.
      if (frame === top || (!frame.isDetached() && !session.page.isClosed())) unread = true
      continue
    }
    if (frame === top || looks.unpainted.has(frame)) {
      painted &&= answer.painted
      rendered &&= answer.painted || answer.rendered
    }
    if (answer.painted) looks.unpainted.delete(frame)
    holds ??= answer.holds ?? undefined
  }
  const answeredUs = watch.clock()
  if (holds !== undefined) return watch.look({ state: 'holds', secret: holds, sentUs, answeredUs })
  return watch.look(unread ? { state: 'unread', sentUs, answeredUs } : { state: 'clear', painted, rendered, sentUs, answeredUs })

}
