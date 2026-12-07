import type { CaptureSourceName, RecordIdentity } from '../protocol/identity.ts'
import { formatSessionId } from '../protocol/evidence.ts'
import { s, type Schema } from '../protocol/schema.ts'

// The pixel capture policy. Text redaction hides a secret's value in every text Retest writes, but never in pixels: a
// screenshot or a frame shows whatever the screen showed. So whether pixels of an app may be taken, and when they must
// be withheld around a secret, is decided here, from the config's rules and from what the driver could observe of the
// field a secret is typed into. A withheld capture is withheld by policy, never dropped and never read as a moment in
// which nothing happened.

/** Whether an app's pixels may be taken at all. */
export type PixelPermission = 'allowed' | 'never'

/**
 * What the config allows for one app. `screenshots` covers every single capture: the screenshot taken when a test
 * fails, each step's picture, the screenshots an AI check sends its judge, and a screenshot comparison's pictures.
 * `recordings` covers frames: saved video and live frames. Both are allowed unless the config says `never`; allowing
 * recordings does not turn recording on, which a run does only when asked. An agent session, whose host reads no
 * config, has the default rules.
 */
export type AppPixelRules = { readonly screenshots: PixelPermission; readonly recordings: PixelPermission }

/** The rules of an app the config says nothing about. */
export const defaultAppPixelRules: AppPixelRules = Object.freeze({ screenshots: 'allowed', recordings: 'allowed' })

/** The rules as a config writes them; a key left out is allowed. */
export type AppPixelRulesInput = { screenshots?: PixelPermission; recordings?: PixelPermission }

const permission = s.enum(['allowed', 'never'])

/** The schema of an app's rules in a config, for the config's validation. */
export const appPixelRulesSchema: Schema<AppPixelRulesInput> = s.object({ screenshots: s.optional(permission), recordings: s.optional(permission) })

/**
 * An app's rules with every key filled in.
 *
 * @example appPixelRules({ recordings: 'never' }) // { screenshots: 'allowed', recordings: 'never' }
 */
export function appPixelRules(input: AppPixelRulesInput | undefined): AppPixelRules {
  return Object.freeze({ screenshots: input?.screenshots ?? 'allowed', recordings: input?.recordings ?? 'allowed' })
}

/**
 * A single capture: when a test failed, for an AI check's judge, an agent session's frame, a screenshot comparison, or
 * a step's picture in a run that records.
 */
export type ScreenshotUse = 'failure' | 'evaluation' | 'agent' | 'comparison' | 'step'

/** A frame of a capture that runs: for a saved recording, or sent live to a viewer. */
export type FrameUse = 'recording' | 'live'

export type PixelUse = ScreenshotUse | FrameUse

const screenshotUses: ReadonlySet<PixelUse> = new Set<PixelUse>(['failure', 'evaluation', 'agent', 'comparison', 'step'])

// Masking -----------------------------------------------------------------------------------------------------------

export type WebEngine = 'chromium' | 'firefox' | 'webkit'

/**
 * What the driver read of the field a secret's keys go to, in the same call that checks the field before the first
 * key, and again once the last key is in. A web field is the element itself: for an `<input>`, `inputType` is its
 * `type` property, which reads `text` for a type the browser does not know; `editable` is an element edited through
 * `contenteditable`. A native field is the element's type as the platform's accessibility tree gives it, such as
 * `TextField` or `SecureTextField`. `unread` is a field the driver could not read, with why.
 */
export type FieldFact =
  | { readonly kind: 'web'; readonly engine: WebEngine; readonly element: 'input'; readonly inputType: string; readonly reveals?: true }
  | { readonly kind: 'web'; readonly engine: WebEngine; readonly element: 'textarea' | 'editable' | 'other' }
  | { readonly kind: 'native'; readonly platform: 'ios' | 'macos'; readonly elementType: string }
  | { readonly kind: 'unread'; readonly reason: string }

/**
 * Whether a field masks what is typed into it. `masks: true` only where the platform itself draws every character as
 * a dot as it is typed. Otherwise the field `shows` its `text`, may show `typed_characters` for a moment, or it is
 * `unknown` whether it shows them, which is treated as showing them.
 */
export type FieldMasking = { readonly masks: true; readonly reason: string } | { readonly masks: false; readonly shows: 'text' | 'typed_characters' | 'unknown'; readonly reason: string }

/**
 * Decides from what the driver read whether a field masks a secret typed into it. Only two kinds of field do: a web
 * `<input>` whose `type` is `password` in Chromium, Firefox or WebKit on the desktop, and a macOS `SecureTextField`.
 * An iOS secure field can show the character just typed, and the keyboard the key pressed, so it is treated as
 * showing its text. A style that hides text, such as `-webkit-text-security`, does not count: a script can take it
 * away and not every engine draws it. Anything the driver could not read is treated as showing its text.
 *
 * @example fieldMasking({ kind: 'web', engine: 'firefox', element: 'input', inputType: 'password' }).masks // true
 */
export function fieldMasking(fact: FieldFact): FieldMasking {
  if (fact.kind === 'unread') return { masks: false, shows: 'unknown', reason: `Retest could not read the field: ${fact.reason}` }
  if (fact.kind === 'native') {
    if (fact.elementType !== 'SecureTextField') return { masks: false, shows: 'text', reason: `The field is a ${fact.elementType}, which shows its text.` }
    if (fact.platform === 'macos') return { masks: true, reason: 'The field is a macOS secure text field, which draws every character as a dot.' }
    return { masks: false, shows: 'typed_characters', reason: 'The field is an iOS secure text field, which can show the character just typed, as the keyboard shows the key pressed.' }
  }
  if (fact.element !== 'input') return { masks: false, shows: 'text', reason: `The field is ${fact.element === 'editable' ? 'an editable element' : `a ${fact.element}`}, which shows its text.` }
  // Edge draws its own button in a password field that shows what was typed, its type unchanged.
  if (fact.inputType.toLowerCase() === 'password' && fact.reveals === true) return { masks: false, shows: 'text', reason: 'The field is a password input in a browser whose own button shows its text, as Edge does.' }
  if (fact.inputType.toLowerCase() === 'password') return { masks: true, reason: `The field is a password input, which ${engineName(fact.engine)} draws as dots.` }
  return { masks: false, shows: 'text', reason: `The field is an input of type ${JSON.stringify(fact.inputType)}, which shows its text.` }
}

function engineName(engine: WebEngine): string {
  return engine === 'chromium' ? 'Chromium' : engine === 'firefox' ? 'Firefox' : 'WebKit'
}

// The policy --------------------------------------------------------------------------------------------------------

/** Why a capture was not taken: the app's rules forbid it, or a secret may be on screen. */
export type WithheldReason = 'app_rules' | 'secret_entry'

/**
 * May a capture be taken or kept. A withheld one says why in words a report can show; it never quotes a value. One that
 * is `pending` was taken after the last read of a field a secret is in, which the next read of it decides: a caller
 * that waits asks `settle`, and one that does not withholds it, as every withheld capture is withheld.
 */
export type PixelDecision = { readonly capture: true } | { readonly capture: false; readonly withheld: WithheldReason; readonly message: string; readonly pending?: true }

/**
 * Whether a decision refuses a capture about to be asked for: a pending one does not, since the capture is taken and the
 * read of the field after it decides whether it is kept.
 *
 * @example refusedNow({ capture: false, withheld: 'secret_entry', message, pending: true }) // false
 */
export function refusedNow(decision: PixelDecision): decision is Extract<PixelDecision, { capture: false }> {
  return !decision.capture && decision.pending !== true
}

/**
 * When a capture could have been taken, on the run's clock in whole microseconds: from `earliestUs` to `arrivedUs`,
 * when it reached Retest. `earliestUs` is the moment it was asked for: a screenshot's request, a screenshot loop's
 * tick. A screencast frame is not asked for, so its `earliestUs` is the moment the screencast last started.
 */
export type CaptureSpan = { readonly earliestUs: number; readonly arrivedUs: number }

/**
 * One capture to decide on. `identity` is the session it shows, `source` what takes it. Without `span`, the decision
 * is for a capture about to be asked for now.
 */
export type PixelRequest = { readonly identity: RecordIdentity; readonly use: PixelUse; readonly source: CaptureSourceName; readonly span?: CaptureSpan }

/**
 * How a withheld stretch ended. `nothing_typed`: the fill sent no key. `field_gone`: the field left the page or the
 * screen, or stopped being shown, or a look at the page found no field that holds a secret typed there. `field_empty`:
 * the field read back empty. `field_masked`: the field reads back masked. Native secure entry keeps pixels under the
 * driver's owned-tree type and masked read-back rule; other native fields resume only on guarded clearance.
 * `new_document`: the page opened another document, in a record of a Retest that ended a stretch there.
 * `session_ended`: the page closed or the app ended.
 */
export type StretchEnd = 'nothing_typed' | 'field_gone' | 'field_empty' | 'field_masked' | 'new_document' | 'session_ended'

/**
 * Why the field was taken to show the secret: it shows its `text`, it may show `typed_characters`, it is `unknown`
 * whether it does, or it masked the secret when the first key went and no longer did once the last was in
 * (`unmasked_while_typed`).
 */
export type StretchCause = 'text' | 'typed_characters' | 'unknown' | 'unmasked_while_typed'

/**
 * A stretch in which captures of one session were withheld by policy around a secret, on the run's clock in whole
 * microseconds: from `fromUs`, just before the first key, until `untilUs`, when the field was seen to stop showing the
 * secret or the page left. `untilUs` and `endedBy` are absent while it lasts, and stay absent for a session that never
 * ended it. `exposedFromUs` is set for `unmasked_while_typed`: captures between it and `fromUs` were taken while the
 * field may have shown the secret. `secret` is the secret's name, never its value. `withheld` counts what this stretch
 * withheld; a frame that arrives after `untilUs` but could have been taken before it is withheld and counted too.
 */
export type WithheldStretch = {
  readonly testId: string
  readonly attemptId: string
  readonly app: string
  readonly sessionId: string
  readonly secret: string
  readonly field: string
  readonly cause: StretchCause
  readonly fromUs: number
  readonly untilUs?: number
  readonly endedBy?: StretchEnd
  readonly exposedFromUs?: number
  readonly withheld: { readonly screenshots: number; readonly frames: number }
}

type Scope = { readonly testId: string; readonly attemptId: string; readonly session: string; readonly sessionId: string }

/**
 * What the policy asks the runner to record, as it happens: proposed as the events `capture.withheld` (a stretch
 * began), `capture.resumed` (it ended) and `capture.masked_entry` (a secret is typed into a field that masks it, and
 * capture goes on). `session` names the app, as on every event about an app; `secret` is the secret's name.
 */
export type PixelPolicyRecord =
  | (Scope & { readonly type: 'capture.withheld'; readonly secret: string; readonly cause: StretchCause; readonly fromUs: number; readonly exposedFromUs?: number })
  | (Scope & { readonly type: 'capture.resumed'; readonly secret: string; readonly endedBy: StretchEnd; readonly fromUs: number; readonly untilUs: number })
  | (Scope & { readonly type: 'capture.masked_entry'; readonly secret: string; readonly atUs: number })

/**
 * What the policy is built with. `rules` gives each app's rules, by the app's name. `clock` is the run's clock in whole
 * microseconds, the clock frames are stamped with. `record` takes each record as it happens.
 */
export type PixelPolicyOptions = {
  readonly rules: (app: string) => AppPixelRules
  readonly clock: () => number
  readonly record?: (record: PixelPolicyRecord) => void
}

/**
 * A secret's fill, from just before its first key. `field` is the driver's own key for the element the keys go to,
 * stable while that element lives, the same key `fieldChanged` names it by.
 */
export type SecretEntryStart = { readonly identity: RecordIdentity; readonly secret: string; readonly field: string; readonly fact: FieldFact }

/** How a secret's fill ended: the field as the driver read it after the last key, and how far the keys got. */
export type SecretEntryEnd = { readonly fact: FieldFact; readonly input: 'not_sent' | 'sent' | 'unknown' }

/** A secret's fill under way, as `beginSecretEntry` returns it, for `endSecretEntry`. */
export type SecretEntry = { readonly id: number; readonly masked: boolean; readonly masking: FieldMasking }

/**
 * What the driver read of the field a secret went into, after the last key and on each later read (C-063, C-064). The
 * field `masks` what it holds, `shows` it, holds nothing (`empty`), is out of its document but may come back (`gone`), or
 * its document is gone (`ended`), so this element can show nothing again; `unread` is a read that did not answer. A
 * field the browser puts back into another document is for the page's looks to find (`PageLook`), and a field whose
 * document is gone stays withheld until a look sees the next document painted, since an engine can keep the old
 * document's pixels on screen until then.
 * `changed` is true when, since the read before, the field's `type` was set or the field was put back into its
 * document, which a read cannot see after the fact. `sentUs` is when the read was sent and `answeredUs` when its answer
 * came, on the run's clock: what the read saw holds from `sentUs` back to the read before, and the field may have
 * shown what it held until `answeredUs`.
 */
export type FieldRead = {
  readonly state: 'masks' | 'shows' | 'empty' | 'gone' | 'ended' | 'unread'
  readonly changed: boolean
  readonly sentUs: number
  readonly answeredUs: number
}

/** Whether the driver reads the field again: `watch` while a secret may still be in it, `done` once nothing of it can show it. */
export type FieldWatchAnswer = 'watch' | 'done'

/**
 * A look at the documents of a page a secret was typed in, for a field that shows its text and holds a secret typed
 * there: a field `holds` the secret named, none does (`clear`), or the look did not answer (`unread`). A browser puts a
 * text field's value back after a reload or a move through history, so another document can hold what was typed into
 * this one. A clear look says whether the page's top document, and each frame whose watched field's document went, has
 * `painted` since it came up, as the browser counts a paint, and whether each has `rendered` at all, which a document
 * whose rendering is held, as by a stylesheet it waits for, has not: until then an engine can still show the document
 * before it. `sentUs` and `answeredUs` are as a field read's: what the look found held from `sentUs` back to the look
 * before, and a field may have shown what it held until `answeredUs`.
 */
export type PageLook =
  | { readonly state: 'clear'; readonly painted: boolean; readonly rendered: boolean; readonly sentUs: number; readonly answeredUs: number }
  | { readonly state: 'unread'; readonly sentUs: number; readonly answeredUs: number }
  | { readonly state: 'holds'; readonly secret: string; readonly sentUs: number; readonly answeredUs: number }

/**
 * The driver's side of a watched fill (C-063, C-064): the run's clock, the field as read just before the first key,
 * and each read after the last. `found` must be called before any key goes, and `read` again and again while it
 * answers `watch`. The policy decides on every capture of the session from these reads alone.
 */
export type SecretFieldWatch = {
  /** The run's clock, in whole microseconds: a read's `sentUs` and `answeredUs`, and `found`'s `readUs`. */
  clock(): number
  /** The field the keys go to, as read at `readUs`, just before the first key. */
  found(fact: FieldFact, readUs: number): void
  /** A read of the field after the last key, or a later one. */
  read(read: FieldRead): FieldWatchAnswer
  /**
   * Whether the page is to be looked at now: from the moment a secret went, or may have gone, into a field that shows
   * its text, or a field that masked one left its document while the page stayed, until the session ends.
   */
  looking(): boolean
  /** A look at the page, again and again while `looking` says so and it answers `watch`. */
  look(look: PageLook): FieldWatchAnswer
}

type Stretch = {
  readonly scope: Scope
  readonly secret: string
  readonly field: string
  readonly cause: StretchCause
  readonly fromUs: number
  readonly exposedFromUs?: number
  untilUs?: number
  endedBy?: StretchEnd
  // Set once the field's document is gone, or the page opened another document for a stretch whose field no read
  // follows: the first look at the page sent after it that finds no field holding a secret, in a document that has
  // painted, ends the stretch.
  lookEndsAfterUs?: number
  readonly withheld: { screenshots: number; frames: number }
}

type Entry = { readonly start: SecretEntryStart; readonly scope: Scope; readonly masked: boolean; readonly beganUs: number; readonly stretch?: Stretch; ended: boolean }

// A watched fill (C-063, C-064). Captures of its session taken after `confirmedUs` wait for the next read of the field,
// unless `stretch` withholds them. `found` is the field as read before the first key, once the driver read it.
type Watch = {
  readonly scope: Scope
  readonly secret: string
  readonly field: string
  confirmedUs: number
  found?: FieldFact
  stretch?: Stretch | undefined
  ended: boolean
}

// The watch over a whole page a secret was typed in, from the first watched fill until the session ends. Once `armed`,
// the driver looks at the page, and captures of the session taken after `confirmedUs` wait for the next look, unless
// `stretch` withholds them. It is armed once a secret can be on the page outside its field's own reads: a fill's field
// was found showing its text or unread, a read saw it show its text or change, keys went with no field read, or a field
// that masked the secret left its document while the page stayed, as a "show password" control that swaps in a text
// field does. A secret typed only into fields that masked it, which stayed in place until their documents went, never
// arms it: a browser puts no password field's value back. `typed` stays false until a fill's keys went, or may have: a
// watch no key went under ends with its fill. `secret` names the latest secret typed, for a capture's message.
type PageWatch = {
  readonly scope: Scope
  secret: string
  confirmedUs: number
  stretch?: Stretch | undefined
  armed: boolean
  typed: boolean
  ended: boolean
}

// The field a page's own stretch names: no one element, but any field of the page that holds a secret typed there.
const pageField = 'page'

/** How long, in milliseconds, `settle` waits at most for the next read of a field when no shorter time is given. */
export const settleWaitMs = 2000

/**
 * How long, in milliseconds, a field whose document went stays withheld while the page's next document has rendered but
 * not painted, as an app that crashed to a white page has. After it, a look that finds no field showing a secret ends the
 * stretch. A document that has not rendered at all keeps it withheld, since an engine can show the one before meanwhile:
 * WebKit's stream on Windows showed the old page for up to 2.9 s while a stylesheet held the next one's rendering, and it
 * was gone before that document's first animation frame. A white page rendered within 90 ms and the old page was gone
 * by the first frame asked for, 110 ms after the commit, so the limit holds a margin of about nine times that.
 */
export const unpaintedLimitMs = 1000



/**
 * The pixel capture policy of one run, for every session in it. Ask `decide` before a capture is taken and again once
 * it is back, with its span; tell it when a secret's fill begins and ends, when a field that showed a secret changes,
 * and when a page leaves.
 *
 * While a secret is typed into a field that shows its text, every capture of that session is withheld, from just
 * before the first key until the field is seen to stop showing it, or the session ends. A capture is withheld when the
 * time it could have been taken overlaps that stretch, so a frame that was taken before the field stopped showing the
 * secret and arrives after is withheld too. A field that masks every character stays captured. Once a secret can be
 * on the page outside its field's own reads, every capture of the session also waits for a look at the page taken after
 * it, and is kept only when that look found no field showing a secret typed there: a browser puts a text field's value
 * back after a reload or a move through history, so another document is no proof that the secret left the screen. A Mac
 * app's window capture (`window-crop`) is withheld while any session of the run is withheld, a rule kept from when that
 * capture was cut from the Mac's shared display.
 */
export class PixelCapturePolicy {
  readonly #options: PixelPolicyOptions
  readonly #stretches: Stretch[] = []
  readonly #entries = new Map<number, Entry>()
  readonly #watches = new Map<number, Watch>()
  readonly #pages = new Map<string, PageWatch>()
  readonly #waiting = new Set<() => void>()
  #nextEntry = 1

  constructor(options: PixelPolicyOptions) {
    this.#options = options
  }

  /**
   * Whether a capture may be taken, or kept once it is back. The app's rules come first; then any withheld stretch of
   * the session, or of any session for `window-crop`, that overlaps the time the capture could have been taken.
   *
   * @example policy.decide({ identity, use: 'failure', source: 'chromium' })
   */
  decide(request: PixelRequest): PixelDecision {
    const scope = scopeOf(request.identity)
    const rules = this.#options.rules(scope.session)
    const screenshot = screenshotUses.has(request.use)
    const allowed = screenshot ? rules.screenshots : rules.recordings
    if (allowed === 'never') {
      return { capture: false, withheld: 'app_rules', message: `The config does not allow ${screenshot ? 'screenshots' : 'recordings'} of ${scope.session}, so Retest took none.` }
    }
    const { earliestUs, arrivedUs } = this.#spanOf(request)
    const shared = request.source === 'window-crop'
    const overlapping = this.#overlapping(scope, shared, earliestUs, arrivedUs)
    const [first] = overlapping
    if (first === undefined) {
      const unread = this.#unconfirmed(scope, shared, arrivedUs)
      return unread === undefined ? { capture: true } : { capture: false, withheld: 'secret_entry', message: pendingMessage(unread, scope), pending: true }
    }
    for (const stretch of overlapping) {
      if (screenshot) stretch.withheld.screenshots += 1
      else stretch.withheld.frames += 1
    }
    // A field that shows the secret now says more than a document that has not painted yet.
    const named = overlapping.find((stretch) => stretch.lookEndsAfterUs === undefined) ?? first
    return { capture: false, withheld: 'secret_entry', message: withheldMessage(named, scope) }

  }

  /**
   * `decide`, and for a capture that is pending, the same once the field has been read again or `timeoutMs` has passed,
   * whichever comes first; a capture still pending then is withheld, as every pending one is.
   *
   * @example const decision = await policy.settle({ identity, use: 'comparison', source, span }, 2000)
   */
  async settle(request: PixelRequest, timeoutMs: number = settleWaitMs): Promise<PixelDecision> {
    const decision = this.decide(request)
    if (decision.capture || decision.pending !== true) return decision
    const scope = scopeOf(request.identity)
    const { earliestUs, arrivedUs } = this.#spanOf(request)
    const shared = request.source === 'window-crop'
    const { promise, resolve } = Promise.withResolvers<void>()
    // Decided once nothing waits for a read or a look, or once a stretch withholds the capture whatever comes.
    const check = (): void => {
      if (this.#unconfirmed(scope, shared, arrivedUs) === undefined || this.#overlapping(scope, shared, earliestUs, arrivedUs).length > 0) resolve()
    }
    this.#waiting.add(check)
    const timer = setTimeout(resolve, Math.max(0, timeoutMs))
    try {
      check()
      await promise
    } finally {
      clearTimeout(timer)
      this.#waiting.delete(check)
    }
    return this.decide(request)
  }

  /**
   * Call just before a secret's fill is handed to a driver that watches its field (C-063, C-064). From now on every
   * capture of the session waits for the driver's reads of the field: `found`, just before the first key, says whether
   * it masks, and each `read` after the last key says what it shows. A field that does not mask is withheld from when it
   * was found, as `beginSecretEntry` withholds it, until a read sees it empty, gone or masking; a field that masks is
   * kept, read after read, and withheld from the read before the one that sees it show its text or change.
   *
   * @example const entry = policy.watchSecretEntry({ identity, secret: 'password', field: 'fill-1' })
   */
  watchSecretEntry(start: { readonly identity: RecordIdentity; readonly secret: string; readonly field: string }): SecretEntry {
    const scope = scopeOf(start.identity)
    const id = this.#nextEntry++
    const nowUs = this.#options.clock()
    this.#watches.set(id, { scope, secret: start.secret, field: start.field, confirmedUs: nowUs, ended: false })
    const page = this.#pages.get(scope.sessionId)
    if (page === undefined) this.#pages.set(scope.sessionId, { scope, secret: start.secret, confirmedUs: nowUs, armed: false, typed: false, ended: false })
    else page.secret = start.secret
    return Object.freeze({ id, masked: false, masking: fieldMasking({ kind: 'unread', reason: 'the driver has not read the field yet' }) })
  }

  /** Call with the field a watched fill's keys go to, as the driver read it at `readUs`, before the first key. */
  fieldFound(entry: SecretEntry, fact: FieldFact, readUs: number): void {
    const watch = this.#watches.get(entry.id)
    if (watch === undefined || watch.ended || watch.found !== undefined) return
    watch.found = fact
    const masking = fieldMasking(fact)
    // Nothing was typed before the read, so what was taken until then shows no secret.
    watch.confirmedUs = Math.max(watch.confirmedUs, readUs)
    if (masking.masks) this.#record({ ...watch.scope, type: 'capture.masked_entry', secret: watch.secret, atUs: readUs })
    else {
      watch.stretch = this.#open({ scope: watch.scope, secret: watch.secret, field: watch.field, cause: masking.shows, fromUs: readUs })
      this.#arm(watch.scope, readUs)
    }
    this.#wake()
  }

  /**
   * Call with each read of a watched fill's field after its last key. Answers `done` once nothing of the field can show
   * the secret again: it is empty, its document is gone, or the page left; otherwise `watch`, to be read again.
   */
  fieldRead(entry: SecretEntry, read: FieldRead): FieldWatchAnswer {
    const watch = this.#watches.get(entry.id)
    if (watch === undefined || watch.ended) return 'done'
    if (read.state === 'unread') return 'watch'
    const shows = read.state === 'shows'
    // A field that showed its text, or changed in a way no read can see after the fact, is withheld from the read before.
    // From the read before, the secret can be in another field of the page: shown, or in a field that took a masked
    // one's place.
    if (shows || read.changed || read.state === 'gone') this.#arm(watch.scope, watch.confirmedUs)
    if ((shows || read.changed) && watch.stretch === undefined) {
      watch.stretch = this.#open({ scope: watch.scope, secret: watch.secret, field: watch.field, cause: shows ? 'text' : 'unknown', fromUs: watch.confirmedUs })
    }
    if (shows) return this.#woken('watch')
    if (watch.stretch !== undefined && read.state === 'ended') {
      // The document went, and its pixels may stay on screen until the next one paints, which a look sees.
      watch.stretch.lookEndsAfterUs ??= read.answeredUs
      watch.stretch = undefined
    } else if (watch.stretch !== undefined) {
      // The field may have shown the secret until its answer came.
      this.#close(watch.stretch, read.state === 'masks' ? 'field_masked' : read.state === 'empty' ? 'field_empty' : 'field_gone', read.answeredUs)
      watch.stretch = undefined
      watch.confirmedUs = Math.max(watch.confirmedUs, read.answeredUs)
    } else watch.confirmedUs = Math.max(watch.confirmedUs, read.sentUs)
    if (read.state === 'empty' || read.state === 'ended') {
      watch.ended = true
      return this.#woken('done')
    }
    return this.#woken('watch')
  }

  /**
   * Call just before the first key of a secret's fill, with the field as the driver read it then. A field that does
   * not mask every character begins a withheld stretch for its session at this moment.
   *
   * @example const entry = policy.beginSecretEntry({ identity, secret: 'password', field: 'node-41', fact })
   */
  beginSecretEntry(start: SecretEntryStart): SecretEntry {
    const scope = scopeOf(start.identity)
    const masking = fieldMasking(start.fact)
    const beganUs = this.#options.clock()
    const id = this.#nextEntry++
    if (masking.masks) {
      this.#entries.set(id, { start, scope, masked: true, beganUs, ended: false })
      this.#record({ ...scope, type: 'capture.masked_entry', secret: start.secret, atUs: beganUs })
      return Object.freeze({ id, masked: true, masking })
    }
    const stretch = this.#open({ scope, secret: start.secret, field: start.field, cause: masking.shows, fromUs: beganUs })
    this.#entries.set(id, { start, scope, masked: false, beganUs, stretch, ended: false })
    return Object.freeze({ id, masked: false, masking })
  }

  /**
   * Call once a secret's fill is over, with the field as the driver read it after the last key and how far the keys
   * got. A fill that sent no key ends its stretch. A masked field that no longer masks begins a stretch now, marked
   * with the moment the first key went, since captures in between may show the secret.
   */
  endSecretEntry(entry: SecretEntry, end: SecretEntryEnd): void {
    const watch = this.#watches.get(entry.id)
    if (watch !== undefined) return this.#endWatched(watch, end)
    const held = this.#entries.get(entry.id)
    if (held === undefined || held.ended) return
    held.ended = true
    if (!held.masked) {
      if (end.input === 'not_sent' && held.stretch !== undefined) this.#close(held.stretch, 'nothing_typed')
      return
    }
    if (end.input === 'not_sent' || fieldMasking(end.fact).masks) return
    this.#open({ scope: held.scope, secret: held.start.secret, field: held.start.field, cause: 'unmasked_while_typed', fromUs: this.#options.clock(), exposedFromUs: held.beganUs })
  }

  /**
   * Call when the driver sees that a field a secret was typed into no longer shows it: it is `gone` from the page or
   * the screen, or hidden; it reads back `empty`; or it is now `masked`. Ends that field's stretches in the session.
   */
  fieldChanged(identity: RecordIdentity, field: string, change: 'gone' | 'empty' | 'masked'): void {
    const { sessionId } = scopeOf(identity)
    const endedBy: StretchEnd = change === 'gone' ? 'field_gone' : change === 'empty' ? 'field_empty' : 'field_masked'
    for (const stretch of this.#stretches) if (stretch.untilUs === undefined && stretch.scope.sessionId === sessionId && stretch.field === field) this.#close(stretch, endedBy)
  }

  /** Whether the driver is to look at the session's page now (`SecretFieldWatch.looking`). */
  looksWanted(identity: RecordIdentity): boolean {
    const page = this.#pages.get(scopeOf(identity).sessionId)
    return page !== undefined && page.armed && !page.ended
  }

  /**
   * Call with each look at the page of a watched fill, from just before its first key until the session ends. Answers
   * `done` once the session's page watch has ended, `watch` while it lasts. A look that finds a field holding a secret
   * withholds from the look before until a look finds none. Such a look, sent after a field's document went or the page
   * opened another document, also ends each stretch whose field no read follows, once the page's next document has
   * painted, or has rendered and `unpaintedLimitMs` has passed since: until then an engine can keep the old document on
   * screen.
   */
  pageLooked(identity: RecordIdentity, look: PageLook): FieldWatchAnswer {
    const scope = scopeOf(identity)
    const page = this.#pages.get(scope.sessionId)
    if (page === undefined || page.ended) return 'done'
    if (look.state === 'unread') return 'watch'
    if (look.state === 'holds') {
      page.stretch ??= this.#open({ scope: page.scope, secret: look.secret, field: pageField, cause: 'text', fromUs: page.confirmedUs })
      return this.#woken('watch')
    }
    const ends = (stretch: Stretch): boolean => look.painted || (look.rendered && stretch.lookEndsAfterUs !== undefined && look.sentUs >= stretch.lookEndsAfterUs + unpaintedLimitMs * 1000)

    if (page.stretch !== undefined) {
      // The document whose field held the secret may still be on screen until the one after it paints.
      if (!ends(page.stretch)) return 'watch'
      // A field may have shown the secret until the look's answer came.
      this.#close(page.stretch, 'field_gone', look.answeredUs)
      page.stretch = undefined
      page.confirmedUs = Math.max(page.confirmedUs, look.answeredUs)
    } else page.confirmedUs = Math.max(page.confirmedUs, look.sentUs)
    for (const stretch of this.#stretches) {
      if (stretch.untilUs !== undefined || stretch.scope.sessionId !== scope.sessionId || stretch.lookEndsAfterUs === undefined || look.sentUs < stretch.lookEndsAfterUs || !ends(stretch)) continue
      this.#close(stretch, 'field_gone', look.answeredUs)
      for (const watch of this.#watches.values()) {
        if (watch.stretch !== stretch) continue
        watch.stretch = undefined
        watch.ended = true
      }
      page.armed = true
    }
    return this.#woken('watch')
  }

  /**
   * Call when the page opens another document. Ends nothing by itself: a field that showed a secret has its own reads,
   * which see its document gone, and the browser may put what it held back into the new one, which the page's looks
   * find. A stretch whose field no read follows, and the page's own stretch, end at the first look at the page sent after
   * this that finds no field holding a secret, once the next document has painted, or has rendered and
   * `unpaintedLimitMs` has passed; on a page no look follows, such a stretch lasts until the session ends.
   */
  newDocument(identity: RecordIdentity): void {
    const { sessionId } = scopeOf(identity)
    const nowUs = this.#options.clock()
    const read = new Set<Stretch>()
    for (const watch of this.#watches.values()) {
      if (!watch.ended && watch.stretch !== undefined && watch.found !== undefined && watch.found.kind !== 'unread') read.add(watch.stretch)
    }
    for (const stretch of this.#stretches) {
      if (stretch.untilUs !== undefined || stretch.scope.sessionId !== sessionId || read.has(stretch)) continue
      stretch.lookEndsAfterUs ??= nowUs
    }
  }

  /**
   * The decision on a capture about to be asked for, once every stretch that withholds it is one a look can end: a field
   * whose document went, waiting for the next document to paint, or to render and `unpaintedLimitMs` to pass. Waits for
   * those to end, at most `timeoutMs`, then decides as `decide` does. A stretch whose field still shows the secret
   * refuses at once.

   *
   * @example const decision = await policy.awaitClear({ identity, use: 'failure', source }, 3000)
   */
  async awaitClear(request: PixelRequest, timeoutMs: number): Promise<PixelDecision> {
    const scope = scopeOf(request.identity)
    const shared = request.source === 'window-crop'
    const open = (): Stretch[] => this.#stretches.filter((stretch) => stretch.untilUs === undefined && (shared || stretch.scope.sessionId === scope.sessionId))
    if (open().length === 0 || open().some((stretch) => stretch.lookEndsAfterUs === undefined)) return this.decide(request)
    const { promise, resolve } = Promise.withResolvers<void>()
    const check = (): void => {
      const left = open()
      if (left.length === 0 || left.some((stretch) => stretch.lookEndsAfterUs === undefined)) resolve()
    }
    this.#waiting.add(check)
    const timer = setTimeout(resolve, Math.max(0, timeoutMs))
    try {
      await promise
    } finally {
      clearTimeout(timer)
      this.#waiting.delete(check)
    }
    return this.decide(request)
  }

  /** Call when the session ends: its page closed, or its app ended. Ends every stretch and every watch of the session. */
  pageLeft(identity: RecordIdentity, cause: 'session_ended'): void {
    const { sessionId } = scopeOf(identity)
    for (const stretch of this.#stretches) if (stretch.untilUs === undefined && stretch.scope.sessionId === sessionId) this.#close(stretch, cause)
    for (const watch of this.#watches.values()) {
      if (watch.scope.sessionId !== sessionId || watch.ended) continue
      watch.ended = true
      watch.stretch = undefined
    }
    const page = this.#pages.get(sessionId)
    if (page !== undefined) {
      page.ended = true
      page.stretch = undefined
    }
    this.#wake()
  }

  // A watched fill whose keys never went ends its watch, and its stretch with `nothing_typed`; the page's watch ends with
  // it when no key went under it before. One whose keys went, or may have, while the driver never said which field took
  // them, is withheld from the watch's start until a look at the page after another document finds no field holding a
  // secret, as a fill the driver cannot read the field of is.
  #endWatched(watch: Watch, end: SecretEntryEnd): void {
    if (watch.ended) return
    const page = this.#pages.get(watch.scope.sessionId)
    if (end.input === 'not_sent') {
      if (watch.stretch !== undefined) this.#close(watch.stretch, 'nothing_typed')
      watch.stretch = undefined
      watch.ended = true
      if (page !== undefined && !page.typed && !page.ended) this.#pages.delete(watch.scope.sessionId)
    } else {
      if (page !== undefined) page.typed = true
      if (watch.found === undefined && watch.stretch === undefined) {
        this.#open({ scope: watch.scope, secret: watch.secret, field: watch.field, cause: 'unknown', fromUs: watch.confirmedUs })
        watch.ended = true
        this.#arm(watch.scope, watch.confirmedUs)
      }
    }
    this.#wake()
  }

  // A secret can be on the page outside its field's own reads from `fromUs` on: the driver looks at the page from now
  // on, and every capture of the session taken after that moment waits for a look after it too. What was taken before
  // it the field's own reads already decided.
  #arm(scope: Scope, fromUs: number): void {
    const page = this.#pages.get(scope.sessionId)
    if (page === undefined || page.armed) return
    page.armed = true
    page.confirmedUs = Math.max(page.confirmedUs, fromUs)
  }


  // What has not looked at the session, or at any session for a Mac window capture, since `arrivedUs` and has no stretch
  // of its own that already decides: a fill's watch that has not read its field, or a page's watch that has not looked
  // at the page. Undefined when there is none.
  #unconfirmed(scope: Scope, shared: boolean, arrivedUs: number): Watch | PageWatch | undefined {
    for (const watch of [...this.#watches.values(), ...this.#pages.values()]) {
      if (watch.ended || watch.stretch !== undefined || ('armed' in watch && !watch.armed)) continue
      if (!shared && watch.scope.sessionId !== scope.sessionId) continue
      if (watch.confirmedUs < arrivedUs) return watch
    }
    return undefined
  }

  // When a capture could have been taken: from when it was asked for, or now, until it arrived, or now.
  #spanOf(request: PixelRequest): { earliestUs: number; arrivedUs: number } {
    const now = this.#options.clock()
    const arrivedUs = request.span?.arrivedUs ?? now
    return { earliestUs: Math.min(request.span?.earliestUs ?? now, arrivedUs), arrivedUs }
  }

  // The stretches of the session, or of any session for a Mac window capture, that overlap the time a capture could
  // have been taken.
  #overlapping(scope: Scope, shared: boolean, earliestUs: number, arrivedUs: number): Stretch[] {
    return this.#stretches.filter((stretch) => (shared || stretch.scope.sessionId === scope.sessionId) && stretch.fromUs <= arrivedUs && (stretch.untilUs === undefined || stretch.untilUs > earliestUs))
  }

  #woken(answer: FieldWatchAnswer): FieldWatchAnswer {

    this.#wake()
    return answer
  }

  #wake(): void {
    for (const check of [...this.#waiting]) check()
  }

  /** Every withheld stretch so far, oldest first, as it stands now. */
  stretches(): readonly WithheldStretch[] {
    return Object.freeze(this.#stretches.map((stretch) => snapshot(stretch)))
  }

  #open(fields: { scope: Scope; secret: string; field: string; cause: StretchCause; fromUs: number; exposedFromUs?: number }): Stretch {
    const stretch: Stretch = { ...fields, withheld: { screenshots: 0, frames: 0 } }
    this.#stretches.push(stretch)
    const exposed = fields.exposedFromUs === undefined ? {} : { exposedFromUs: fields.exposedFromUs }
    this.#record({ ...fields.scope, type: 'capture.withheld', secret: fields.secret, cause: fields.cause, fromUs: fields.fromUs, ...exposed })
    return stretch
  }

  #close(stretch: Stretch, endedBy: StretchEnd, atUs?: number): void {
    if (stretch.untilUs !== undefined) return
    // A stretch never ends before it began, whatever the clock read.
    stretch.untilUs = Math.max(stretch.fromUs, atUs ?? this.#options.clock())
    stretch.endedBy = endedBy
    this.#record({ ...stretch.scope, type: 'capture.resumed', secret: stretch.secret, endedBy, fromUs: stretch.fromUs, untilUs: stretch.untilUs })
    this.#wake()
  }


  #record(record: PixelPolicyRecord): void {
    this.#options.record?.(Object.freeze(record))
  }
}

function scopeOf(identity: RecordIdentity): Scope {
  const { testId, attemptId, app, sessionId } = identity
  if (sessionId !== formatSessionId(attemptId, app)) {
    throw new RangeError(`The identity names session ${JSON.stringify(sessionId)}, which is not ${JSON.stringify(formatSessionId(attemptId, app))}, the session of attempt ${JSON.stringify(attemptId)} and app ${JSON.stringify(app)}.`)
  }
  return { testId, attemptId, session: app, sessionId }
}

function withheldMessage(stretch: Stretch, scope: Scope): string {
  const secret = JSON.stringify(stretch.secret)
  if (stretch.scope.sessionId !== scope.sessionId) {
    return `Retest withheld this capture of ${scope.session} by policy: the secret ${secret} was on screen in ${stretch.scope.sessionId}, and a Mac window capture waits while any session of the run has a secret on screen.`
  }
  if (stretch.lookEndsAfterUs !== undefined) return `Retest withheld this capture of ${scope.session} by policy: the page left the document where a field ${stretch.cause === 'unknown' ? 'may have shown' : 'showed'} the secret ${secret}, and the next document had not painted yet, so the browser may still have shown the one before.`

  if (stretch.field === pageField) return `Retest withheld this capture of ${scope.session} by policy: a field of the page that shows its text holds the secret ${secret}, as when the browser puts back what a field held, and no look had seen it gone.`

  const why = stretch.cause === 'unmasked_while_typed' ? 'a field that stopped masking it' : stretch.cause === 'typed_characters' ? 'a field that can show the characters typed' : stretch.cause === 'unknown' ? 'a field Retest could not read' : 'a field that shows its text'
  return `Retest withheld this capture of ${scope.session} by policy: the secret ${secret} was typed into ${why}, and the field had not been seen to stop showing it.`
}

function pendingMessage(watch: Watch | PageWatch, scope: Scope): string {
  const where = watch.scope.sessionId === scope.sessionId ? '' : ` in ${watch.scope.sessionId}`
  if (!('field' in watch)) return `Retest withheld this capture of ${scope.session} by policy: the secret ${JSON.stringify(watch.secret)} was typed into the page${where}, and Retest had not looked at the page again since the capture was taken.`
  return `Retest withheld this capture of ${scope.session} by policy: the secret ${JSON.stringify(watch.secret)} is in a field${where} that Retest had not read again since the capture was taken.`
}

function snapshot(stretch: Stretch): WithheldStretch {
  const { scope, secret, field, cause, fromUs, untilUs, endedBy, exposedFromUs, withheld } = stretch
  return Object.freeze({
    testId: scope.testId,
    attemptId: scope.attemptId,
    app: scope.session,
    sessionId: scope.sessionId,
    secret,
    field,
    cause,
    fromUs,
    ...(untilUs === undefined ? {} : { untilUs }),
    ...(endedBy === undefined ? {} : { endedBy }),
    ...(exposedFromUs === undefined ? {} : { exposedFromUs }),
    withheld: Object.freeze({ ...withheld }),
  })
}
