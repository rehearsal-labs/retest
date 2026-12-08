import type { InputGuardFacts } from '../contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import type { PageFacts } from '../../protocol/page-facts.ts'
import type { Schema } from '../../protocol/schema.ts'
import type { Call } from './call.ts'
import type { BridgeNames } from './guard-source.ts'
import type { BrowserContext, Frame, Locator, Page } from './library.ts'
import type { PageSession } from './session.ts'
import { randomBytes, randomUUID } from 'node:crypto'
import { pageFactsOf } from './document-facts.ts'
import { originRefusal } from './origin-refusal.ts'
import { describeLocator, frameLocator } from '../../protocol/locator.ts'
import { parse, s } from '../../protocol/schema.ts'
import { secretPlaceholder } from '../../protocol/secret.ts'
import { coveredAdvice, focusMovedRefusal, reachAdviceFor } from '../../protocol/real-input.ts'
import { ruleRefusal } from '../../protocol/rules.ts'
import { lastFailedCheck, notReady } from './actions-failures.ts'
import { isTimeout } from './errors.ts'
import { frameScope } from './finders.ts'
import { frameNavigationsOf } from './finders-look.ts'
import { guardFinderSource, guardInitSource, guardStraysPassSource } from './guard-source.ts'
import { callLog } from './input-state.ts'
import { ownPart, ownPartIn } from './joined-selector.ts'
import { loadPlaywright } from './library.ts'
import { buildSteps } from './locators.ts'

// THE ENTRY FOR EVERY LANE THAT SENDS INPUT (R7). Call this in place of handing the input to Playwright yourself, once
// the look before the action found exactly one match:
//
//   const sent = await guardedInput(session, call, { recipe, locator, action: 'click' }, () =>
//     call.handOver(() => session.navigation.delivering(call.commandToken, () => locator.click(call.limits))))
//   if (!sent.ok) return sent                      // the command's failure, as it is
//   record sent.guard.stopped, sent.guard.landedOn and sent.guard.inPlace on the step
//
// `action` is what the input is: 'click' (a press of the mouse, also for check, dblclick and a click at a point),
// 'tap', 'hover', 'fill' (text in place of the field's), 'type' (text at the caret, as a character no key types goes) or
// 'press' (a key; `locator` undefined for the page's keyboard). It arms the guard for
// the element the locator finds now, in one task of the element's own document, then runs `send`, then reads what the
// guard saw. Armed, the guard stops a press, a release, a click, a move, a touch, a key or text that would land on
// another element before any listener of the page hears it.
//
// - `{ ok: true, value, guard, page }`: the input reached the element. `guard.stoppedEvents` counts the input events
//   the guard stopped on the way, and `guard.landedOn` names where the first would have gone. `guard.inPlace` is false
//   when no guard answered in the element's document, so nothing judged the input and it went unguarded; the step's
//   record says so (DECISIONS.md D28). `guard.erased` is true when the page had erased the guard, as `document.open()`
//   does, and it listened again before it judged this input. `page` is the document as it stood when the guard armed.
// - `{ ok: false, failure }`: return the failure as the command's. A press that another element took is tried again
//   inside the call while time is left, since the page heard nothing of it; Playwright's own check never sees a press
//   the guard stopped first, and reads that as done. A key or text another element would have taken fails at once.
//
// A Playwright error that `send` throws is thrown on, after the guard is let go of; the caller maps it as before.

/** What the input is, as the guard judges it. */
export type GuardedAction = 'click' | 'tap' | 'hover' | 'fill' | 'type' | 'press' | 'drag'

/** The element an action's input goes to, as the look found it, and what the input is. */
export type GuardTarget = {
  /** The recipe as the test wrote it: it names the element in failures, and says which frame it is in. */
  readonly recipe: LocatorRecipe | undefined
  /** The locator `locate` built from the recipe; undefined for a key on the page's keyboard, which goes to its document. */
  readonly locator: Locator | undefined
  readonly action: GuardedAction
  /**
   * For a key to a select: a token the guard reports the select's options under, at its own input and change events,
   * through the page's console (`choiceReportPrefix`), so they are known even when the change sends the page on.
   */
  readonly reportChoice?: string
  /** For a drag: the element it drops on, whose release, or HTML drop, must land on it. */
  readonly dropTarget?: Locator
  /**
   * For a pointer action that holds modifiers: the names of the keys it presses and releases around its press,
   * which the guard lets through to whatever holds the focus.
   */
  readonly heldKeys?: readonly string[]
  /** For a key let up alone, as `keyboard.up()` lets it: the guard judges the key by its keyup. */
  readonly keyEvent?: 'keyup'
  /**
   * For text typed key by key: how many characters go, one input each. A document bound to origins is held
   * until the field has heard that many, not only the first.
   */
  readonly texts?: number
  /**
   * For the release that lets a drag go once its time ran out: every release and every drop is stopped, wherever it
   * lands, so the page hears no drop.
   */
  readonly cancelDrop?: true
}

/** What the guard did on the way, for the step's record. */
export type GuardRecord = {
  /** Input events the guard stopped before any listener of the page heard them. */
  readonly stoppedEvents: number
  /** Where the first stopped event would have gone, such as `<div id="cover">`; undefined when none was stopped. */
  readonly landedOn: string | undefined
  /** False when no guard answered in the element's document, so nothing judged the input and it went unguarded. */
  readonly inPlace: boolean
  /**
   * The page erased the guard's listeners, as `document.open()` does, and the guard listened again before it judged this
   * input. A listener the page added before the guard listened again hears input before the guard can stop it.
   */
  readonly erased?: true
  /** For a drag: whether the page began an HTML drag, which the guard hears before any listener of the page. */
  readonly dragStarted?: boolean
}

/**
 * How a filled field stood at its input events, as the guard read it at each before any listener of the page: `changed`
 * from what it held when the fill was armed, so the browser put the text in; `unchanged`, so it took none of it, as a
 * field of maxlength 0 does on Firefox and WebKit, which still tell of an input; `unknown` where its content cannot be
 * read; `none` when it heard no input event.
 */
export type FieldInput = 'changed' | 'unchanged' | 'unknown' | 'none'

/**
 * For a fill the guard saw arrive: how its field stood at its input events (`FieldInput`). Undefined where the guard said
 * nothing of it (no guard answered, or a document that replaced its own) and where the fill sent the page to another
 * document. The read after the fill decides what this leaves open (actions-text-held.ts).
 */
export type HeardInput = { readonly fieldInput?: FieldInput }

const recordsOfResults = new WeakMap<CommandResult, GuardRecord>()

/**
 * What the guard on input did for the command whose result this is, on the Playwright driver: the events it stopped,
 * where the first would have gone, `inPlace`, false when no guard answered in a document the input went to, so nothing
 * judged the input there (D28), and `erased`, true when the page had erased the guard, as `document.open()` does, and it
 * listened again before it judged. Undefined for a command that sent no input through the guard. The runner reads it
 * with the result `dispatch` answers, in the same process.
 *
 * @example guardRecordOf((await page.dispatch(command, 5000)).result)?.erased // true after document.open(), with inPlace true
 */
export function guardRecordOf(result: CommandResult): GuardRecord | undefined {
  return recordsOfResults.get(result)
}

/**
 * What the guard did for a command, in the shape the runner reads from a page (`InputGuardFacts`, `inputGuardOf` in
 * `src/driver/contract.ts`): the events it stopped, whether a guard answered and judged the input in every document it
 * went to, and whether the page had erased the guard first. Undefined for a command that sent no input through the guard.
 */
export function inputGuardFactsOf(result: CommandResult): InputGuardFacts | undefined {
  const record = recordsOfResults.get(result)
  return record === undefined ? undefined : { stoppedEvents: record.stoppedEvents, inPlace: record.inPlace, ...(record.erased === true ? { erased: true } : {}) }
}

/** Keeps what the guard did for a command with the result it answers, for `guardRecordOf`, and gives the result back. */
export function keepGuardRecord(result: CommandResult, record: GuardRecord | undefined): CommandResult {
  if (record !== undefined) recordsOfResults.set(result, record)
  return result
}

/** What `guardedInput` answers. */
export type Guarded<T> = ({ readonly ok: true; readonly value: T; readonly guard: GuardRecord; readonly page: PageFacts | undefined } & HeardInput) | { readonly ok: false; readonly failure: Failure }

/** How a fill of a secret arms the guard on top of what any input does. */
export type SecretArming = {
  /** Focus the field and select what it holds inside the arming, since the text then goes in with no call that focuses. */
  readonly focus: boolean
  /** The origins the text is bound to: the arming refuses any other, and holds the document until the text is in. */
  readonly origins: readonly string[] | undefined
  /**
   * The secret's name. A secret is refused where no guard is in place, rather than typed unguarded, and failures name
   * it by its placeholder.
   */
  readonly secret: string | undefined
  /** The text holds a line break, which a one-line field refuses. */
  readonly multiline: boolean
  /** Words a refusal of the arming; secrets.ts words those of a secret fill. */
  readonly refusal: (refused: RefusedArming, arming: Arming) => Failure
}

/** A guarded input as one arming sees it. */
export type Arming = GuardTarget & SecretArming

/** An arming the guard refused, before anything was sent. */
export type RefusedArming = Exclude<ArmAnswer, { status: 'armed' } | { status: 'ready' }>

// Made once per process, as the bridge's event names are, so no test's string can name the guard's finder.
const engineName = `retestguard${randomBytes(8).toString('hex')}`

/** The name of the guard's selector engine in this process. */
export const guardEngineName: string = engineName

// The bridge's two event names, made once per process and written into both halves. No page script can learn them:
// they are in no global, no element and no event a page listener can ask for by name.
const names: BridgeNames = { request: `retest-${randomBytes(12).toString('hex')}`, reply: `retest-${randomBytes(12).toString('hex')}`, report: `retest-${randomBytes(12).toString('hex')}` }

/**
 * What a guard armed with the report `token` (`GuardTarget.reportChoice`) writes to the page's console before the
 * options a select holds at each of its own input and change events: `<prefix><input|change>:<labels as JSON>`.
 *
 * @example message.text().startsWith(choiceReportPrefix(token))
 */
export function choiceReportPrefix(token: string): string {
  return `${names.report}${token}:`
}

/** Whether a console message is one of the guard's own reports, which belong in no record of the page's console. */
export function isGuardReport(text: string): boolean {
  return text.startsWith(names.report)
}

// A verdict is read even when the action used up the command's time, since without it nobody can say where the input
// went. It has a second of its own at least.
const verdictGraceMs = 1000

// How long a press the guard stopped waits before it is sent again, as Playwright waits between its own tries.
const againPauses = [20, 100, 100, 500] as const

let registering: Promise<void> | undefined
const installed = new WeakMap<BrowserContext, Promise<void>>()

/**
 * Puts the guard into every document and frame the context opens from now on, before their own scripts run. Called
 * once per context, before its page opens its first address; a second call waits for the first. In the context of a
 * browser launched for a raw test (`shareable`), the guard is as strict as anywhere until `letStraysPass` says
 * the browser is shared with the test's process.
 *
 * @example await installGuard(context)
 */
export function installGuard(context: BrowserContext, shareable = false): Promise<void> {
  const known = installed.get(context)
  if (known !== undefined) return known
  const installing = install(context, shareable)
  installed.set(context, installing)
  return installing
}

async function install(context: BrowserContext, shareable: boolean): Promise<void> {
  await registerGuardEngine()
  await context.addInitScript({ content: guardInitSource(names, shareable) })
}

/**
 * How many documents of a context let typing nothing armed go on after `letStraysPass`, and the address of each that did
 * not answer so, as its origin and path.
 */
export type StraysPassing = { readonly passing: number; readonly unanswered: readonly string[] }

/**
 * From now on, in every document of `context` and every one it opens later, a key or text no arming of
 * Retest's is behind goes on, since it is a raw test's own typing through Playwright. Only a guard installed
 * `shareable` takes it; any other answers as to a command it does not know and keeps stopping such typing. Called when
 * the browser is shared with the test's process, before the test can reach it. Says how many documents open now took it.
 *
 * @example await letStraysPass(context, 2000) // { passing: 1, unanswered: [] }
 */
export async function letStraysPass(context: BrowserContext, timeoutMs: number): Promise<StraysPassing> {
  await installed.get(context)
  // Documents made from now on run this after the guard's own script, before the page's scripts.
  await context.addInitScript({ content: guardStraysPassSource(names) })
  const frames = context.pages().flatMap((page) => page.frames())
  const answers = await Promise.all(frames.map(async (frame) => ({ frame, passing: await passStrays(frame, timeoutMs) })))
  const unanswered = answers.filter((answer) => !answer.passing).map((answer) => documentAddress(answer.frame.url()))
  return { passing: answers.length - unanswered.length, unanswered }
}

// A document's address as a log names it: its origin and path, never its query or fragment.
function documentAddress(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.origin === 'null' ? `${parsed.protocol}${parsed.pathname}` : `${parsed.origin}${parsed.pathname}`
  } catch {
    return 'a document with no address'
  }
}

const passingSchema = s.object({ status: s.literal('passing') })

// Whether the guard of the frame's document took `strays-pass`. A document with no guard, or one that answers anything
// else, did not.
async function passStrays(frame: Frame, timeoutMs: number): Promise<boolean> {
  const asked = guardRead(frame, { op: 'strays-pass' })
  try {
    const text = await asked.textContent({ timeout: Math.max(1, Math.ceil(timeoutMs)) })
    return parse(passingSchema, answerOf(text)).ok
  } catch {
    return false
  }
}

/**
 * Registers the guard's finder with Playwright, once. Playwright gives a context only the engines registered before it
 * was made, so the launch registers it before any browser starts: a context made while the first page's install was
 * still registering it would never have it, and every armed input there would fail.
 */
export function registerGuardEngine(): Promise<void> {
  registering ??= register()
  return registering
}

async function register(): Promise<void> {
  try {
    const { selectors } = await loadPlaywright()
    await selectors.register(engineName, { content: guardFinderSource(names) }, { contentScript: true })
  } catch (error) {
    registering = undefined
    throw error
  }
}

/**
 * Arms the guard for `target`, runs `send`, and reads what the guard saw; see the top of this file.
 *
 * @example const sent = await guardedInput(session, call, { recipe, locator, action: 'press' }, () => call.handOver(() => locator.press('Enter', call.limits)))
 */
/**
 * What a send that goes in parts, as text typed key by key, asks of the guard before each part after the first:
 * `ready` while the element's document is the one armed, the page has set off for no other document and, for an
 * element, the element keeps the keyboard focus; otherwise why not, as the last check before input answers it.
 */
export type Between = { readonly next: () => Promise<ArmAnswer> }

export function guardedInput<T>(session: PageSession, call: Call, target: GuardTarget, send: (between: Between) => Promise<T>): Promise<Guarded<T>> {
  return runGuarded(session, call, { ...target, focus: false, origins: undefined, secret: undefined, multiline: false, refusal: armingFailure }, send)
}

/** `guardedInput` with the arming a secret fill asks for. Only secrets.ts calls it. */
export function runGuarded<T>(session: PageSession, call: Call, arming: Arming, send: (between: Between) => Promise<T>): Promise<Guarded<T>> {
  return new GuardedRun(session, call, arming).run(send)
}

/** Typing a document stopped while nothing there was armed for it. */
export type Stray = { event: string; by: string; origin: string }

/** A document's stray typing since Retest last asked, and how many events of it there were. */
export type Strays = { stray: Stray | null; strayCount: number }

/** The first event another element would have taken, and that element. */
export type Taken = { event: string; by: string }

/** What one arming answered. Its shape is the schema's below, exactly. */
export type ArmAnswer =
  | {
      status: 'armed'
      documentId: string
      /** This arming's own id, which the verdict and a disarm name, so neither reaches another command's arming. */
      arming: string
      origin: string
      facts: { href: string; title: string }
      erased: number
      held: boolean
    }
  | { status: 'absent' }
  | { status: 'ambiguous' }
  | { status: 'failed' }
  | { status: 'refused'; origin: string }
  | { status: 'leaving'; origin: string }
  | { status: 'not-a-field'; field: string }
  | { status: 'one-line'; field: string }
  | { status: 'read-only'; field: string }
  | { status: 'unfocused'; focus: string }
  | { status: 'ready' }

/** What the guard saw of one arming, or of the document that replaced it. */
export type Verdict =
  | {
      status: 'seen'
      documentId: string
      keyReached: boolean
      textReached: boolean
      /** Input events the armed element heard: an edit the browser made to it, which text it took brings. */
      inputs: number
      /** For a fill: how its field stood at its input events, read before any listener of the page (`FieldInput`). */
      inputChange: FieldInput
      pressesReached: number
      pressesStopped: number
      moveReached: boolean
      dragStarted: boolean
      dropMissed: boolean
      movesStopped: number
      stopped: number
      intercepted: Taken | null
      partial: Taken | null
      leaving: string | null
      /**
       * The address of a navigation to another document the page began while armed, or else of a form submission it
       * planned then, whose navigation the browser begins in a later task; either one no listener prevented.
       */
      navigated: string | null
      erased: number
      focus: string
      strays: Strays
    }
  | { status: 'replaced'; documentId: string; strays: Strays }
  | { status: 'none'; documentId: string; strays: Strays }
  | { status: 'stray'; documentId: string; strays: Strays }
  | { status: 'disarmed' }
  | { status: 'absent' }
  | { status: 'ambiguous' }
  | { status: 'failed' }

const count = (): ReturnType<typeof s.number> => s.number({ integer: true, min: 0 })
const strayShape = s.object({ event: s.string(), by: s.string(), origin: s.string() })
const straysShape = s.object({ stray: s.nullable(strayShape), strayCount: count() })
const takenShape = s.nullable(s.object({ event: s.string(), by: s.string() }))

const armAnswerSchema: Schema<ArmAnswer> = s.discriminatedUnion('status', [
  s.object({
    status: s.literal('armed'),
    documentId: s.string(),
    arming: s.string(),
    origin: s.string(),
    facts: s.object({ href: s.string(), title: s.string() }),
    erased: count(),
    held: s.boolean(),
  }),
  s.object({ status: s.literal('absent') }),
  s.object({ status: s.literal('ambiguous') }),
  s.object({ status: s.literal('failed') }),
  s.object({ status: s.literal('refused'), origin: s.string() }),
  s.object({ status: s.literal('leaving'), origin: s.string() }),
  s.object({ status: s.literal('not-a-field'), field: s.string() }),
  s.object({ status: s.literal('one-line'), field: s.string() }),
  s.object({ status: s.literal('read-only'), field: s.string() }),
  s.object({ status: s.literal('unfocused'), focus: s.string() }),
  s.object({ status: s.literal('ready') }),
])

const verdictSchema: Schema<Verdict> = s.discriminatedUnion('status', [
  s.object({
    status: s.literal('seen'),
    documentId: s.string(),
    keyReached: s.boolean(),
    textReached: s.boolean(),
    inputs: count(),
    inputChange: s.enum(['changed', 'unchanged', 'unknown', 'none']),
    pressesReached: count(),
    pressesStopped: count(),
    moveReached: s.boolean(),
    dragStarted: s.boolean(),
    dropMissed: s.boolean(),
    movesStopped: count(),
    stopped: count(),
    intercepted: takenShape,
    partial: takenShape,
    leaving: s.nullable(s.string()),
    navigated: s.nullable(s.string()),
    erased: count(),
    focus: s.string(),
    strays: straysShape,
  }),
  s.object({ status: s.literal('replaced'), documentId: s.string(), strays: straysShape }),
  s.object({ status: s.literal('none'), documentId: s.string(), strays: straysShape }),
  s.object({ status: s.literal('stray'), documentId: s.string(), strays: straysShape }),
  s.object({ status: s.literal('disarmed') }),
  s.object({ status: s.literal('absent') }),
  s.object({ status: s.literal('ambiguous') }),
  s.object({ status: s.literal('failed') }),
])

type Scope = { locator(selector: string): Locator }

/** How the guard judged one try of an action: it reached the element, a press may go again, or the action fails. */
export type Judged =
  | { readonly kind: 'reached' }
  | { readonly kind: 'again'; readonly landedOn: string; readonly event: string }
  | { readonly kind: 'failed'; readonly failure: Failure }

class GuardedRun {
  readonly #session: PageSession
  readonly #call: Call
  readonly #arming: Arming
  // The id of the arming in hand, which the verdict and a disarm name.
  #armingId: string | undefined

  constructor(session: PageSession, call: Call, arming: Arming) {
    this.#session = session
    this.#call = call
    this.#arming = arming
  }

  async run<T>(send: (between: Between) => Promise<T>): Promise<Guarded<T>> {
    const arming = this.#arming
    let stoppedEvents = 0
    let landedOn: string | undefined
    // The last press the guard stopped whole: a later try that Playwright's own wait gives up on still names it.
    let taken: Extract<Judged, { kind: 'again' }> | undefined
    for (let attempt = 0; ; attempt += 1) {
      const armed = await this.#arm()
      if (armed.status === 'absent' && arming.secret === undefined && arming.origins === undefined) {
        // No guard answered in the element's document, so nothing can be judged there: the input goes unguarded, and
        // the record says so.
        return { ok: true, value: await send({ next: async () => ({ status: 'ready' }) }), guard: { stoppedEvents, landedOn, inPlace: false }, page: undefined }
      }
      if (armed.status === 'ready') throw new Error("Retest's guard answered an arming as a check")
      if (armed.status !== 'armed') return { ok: false, failure: arming.refusal(armed, arming) }
      this.#armingId = armed.arming
      // A drag's target is named to the same guard once the drag is armed. A target the guard cannot be told of, as one
      // in another document, would leave the drop unjudged, so the drag goes no further.
      if (arming.action === 'drag' && arming.dropTarget !== undefined && !(await this.#aim(arming.dropTarget))) {
        this.#letGo()
        return { ok: false, failure: { class: 'unsupported', message: `Could not drag ${arming.recipe === undefined ? 'the page' : describeLocator(arming.recipe)}: the guard on input could not be told of the drop target in the source's document, so it could not judge the drop. Retest did not drag.`, details: { check: 'aim', inputSent: false } } }
      }
      // Input that goes with no call that focuses is checked once more just before it goes.
      const ready = arming.focus ? await this.#ready(armed.documentId) : undefined
      if (ready !== undefined && ready.status !== 'ready') {
        if (ready.status === 'armed') throw new Error("Retest's guard answered a check as an arming")
        return { ok: false, failure: arming.refusal(ready, arming) }
      }
      // A key or text for the page's keyboard goes wherever a person left the focus, a field in a frame among them, so
      // every frame of the page is armed for it too and lets it through, instead of stopping it as typing nothing armed.
      // So are the modifiers a pointer action on an element of the page holds, which Playwright presses where the focus
      // is.
      const pageKeys = (arming.action === 'press' || arming.action === 'type') && arming.locator === undefined
      const heldOnPage = (arming.heldKeys ?? []).length > 0 && (arming.recipe?.frame ?? []).length === 0
      const frames = pageKeys || heldOnPage ? await this.#armFrames() : []
      const around = await this.#armAroundFrame()
      // A request the page sends from here to a moment after the verdict may be the input's (R2).
      const sent = this.#session.inputs.sending(arming.action, (arming.recipe?.frame ?? []).length > 0, armed.facts.href, this.#call.commandToken)
      let value: T
      try {
        value = await send({ next: () => this.#readyForMore(armed.documentId) })
      } catch (error) {
        sent()
        this.#letGo()
        letFramesGo(frames)
        // The page's arming around a framed target is ended by its own id, so it never ends a later command's.
        if (around !== undefined) ask(this.#session.page, { op: 'disarm', arming: around.arming }, verdictGraceMs).catch(() => undefined)
        // A try that Playwright's own wait gave up on, having sent nothing, after the guard stopped a press another
        // element took: that element is still on top, and the failure names it as the guard saw it.
        if (taken !== undefined && arming.action !== 'drag' && isTimeout(error) && !this.#call.inputSent && lastFailedCheck(callLog(error)) === 'hit-target') {
          return { ok: false, failure: coverStayed(arming, taken, stoppedEvents, this.#call.deadline.budgetMs) }
        }
        throw error
      }
      if (!pageKeys) letFramesGo(frames)
      // The window in which a navigation request is the command's lasts until the guard has said what reached the page:
      // Playwright can tell of the request after its call returned, and the guard's word of a page that has already
      // moved on (`replaced`) holds no address to credit it by (browser-navigation and conformance F9.3 on macOS).
      const inPage = await this.#session.navigation.delivering(this.#call.commandToken, () => this.#verdict(armed.documentId))
      sent()
      const seen = pageKeys ? await heardInFrames(inPage, frames, this.#graceMs()) : inPage
      const outside = around === undefined ? undefined : await ask(this.#session.page, { op: 'verdict', documentId: around.documentId, arming: around.arming }, this.#graceMs())
      const strays = needsStrays(seen, arming.action) ? await this.#straysElsewhere() : undefined
      const judged = takenAroundFrame(judge(seen, arming, strays), seen, outside, arming.action)
      for (const verdict of [seen, outside]) {
        if (verdict?.status !== 'seen') continue
        stoppedEvents += verdict.stopped
        if (verdict.intercepted !== null) landedOn ??= verdict.intercepted.by
      }
      // The guard armed and judged this input. A page that erased it, before the arming or as the input went, had it
      // listen again first, which the record says apart from input no guard judged at all.
      const erased = armed.erased > 0 || (seen.status === 'seen' && seen.erased > 0) ? { erased: true as const } : {}
      const dragged = seen.status === 'seen' && arming.action === 'drag' ? { dragStarted: seen.dragStarted } : {}
      // A fill that sent the page to another document is judged by the guard alone: its field went with the document.
      const filled = seen.status === 'seen' && arming.action === 'fill' && seen.navigated === null ? { fieldInput: seen.inputChange } : {}
      if (judged.kind === 'reached') {
        if (seen.status === 'seen' && seen.navigated !== null) this.#tellNavigation(seen.navigated, armed.facts.href)
        return { ok: true, value, guard: { stoppedEvents, landedOn, inPlace: true, ...erased, ...dragged }, page: pageFactsOf(armed.facts), ...filled }
      }
      if (judged.kind === 'failed') return { ok: false, failure: judged.failure }
      taken = judged
      if (this.#call.deadline.reached) return { ok: false, failure: pressTaken(arming, judged, stoppedEvents) }
      await this.#call.pause(againPauses[Math.min(attempt, againPauses.length - 1)] ?? 500)
      if (this.#call.deadline.reached) return { ok: false, failure: pressTaken(arming, judged, stoppedEvents) }
    }
  }

  // One query of the element's own document checks the element is the one the locator finds now, checks the origin and
  // the focus where asked, and arms the guard for it, in one task.
  async #arm(): Promise<ArmAnswer> {
    const { locator, recipe, action, focus, origins, secret, multiline, reportChoice, cancelDrop, heldKeys, keyEvent, texts } = this.#arming
    const command = { op: 'arm', action, whole: locator === undefined, focus, origins: origins ?? null, secret: secret !== undefined, multiline, report: reportChoice ?? null, cancel: cancelDrop === true, held: heldKeys ?? null, keyEvent: keyEvent ?? 'keydown', texts: texts ?? 1 }
    const scope: Scope = locator ?? this.#documentScope(recipe)
    const call = this.#call
    const asked = guardRead(scope, command)
    try {
      return readArmAnswer(await call.within(asked.textContent({ timeout: call.deadline.commandTimeoutMs })))
    } catch (error) {
      if (!isStrictViolation(error)) throw error
      // Two matches answered no arming id: the finder has told each document to disarm, within its own query.
      this.#armingId = undefined
      return { status: 'ambiguous' }
    }
  }

  async #ready(documentId: string): Promise<ArmAnswer> {
    const asked = guardRead(this.#documentScope(this.#arming.recipe), { op: 'ready', documentId })
    try {
      return readArmAnswer(await asked.textContent({ timeout: this.#beforeInputMs() }))
    } catch {
      return { status: 'absent' }
    }
  }

  // Before each part of text typed key by key after the first: the same check, which also stops at a document the page
  // has set off to leave, and for the page's keyboard asks nothing of the focus, which the keys follow.
  async #readyForMore(documentId: string): Promise<ArmAnswer> {
    const asked = guardRead(this.#documentScope(this.#arming.recipe), { op: 'ready', documentId, between: true })
    try {
      return readArmAnswer(await asked.textContent({ timeout: this.#beforeInputMs() }))
    } catch {
      return { status: 'absent' }
    }
  }

  async #verdict(documentId: string): Promise<Verdict> {
    return ask(this.#documentScope(this.#arming.recipe), { op: 'verdict', documentId, ...this.#named() }, this.#graceMs())
  }

  // Typing that reached no element of the armed document went to another document of the page, such as a frame the
  // focus moved into. Each of them stopped it, and says so.
  async #straysElsewhere(): Promise<Stray | undefined> {
    const named = this.#arming.recipe?.frame
    const armedFrame = named === undefined || named.length === 0 ? this.#session.page.mainFrame() : undefined
    const frames = this.#session.page.frames().filter((frame) => frame !== armedFrame)
    const budget = this.#graceMs()
    const answers = await Promise.all(frames.map((frame) => strayIn(frame, budget)))
    return answers.find((stray) => stray !== undefined)
  }

  // Names a drag's target to the guard armed for its source, and says whether that guard took it: only the guard of the
  // target's own document answers, and it took it only when it is the one armed for the drag.
  async #aim(target: Locator): Promise<boolean> {
    const asked = guardRead(target, { op: 'aim' })
    try {
      return readArmAnswer(await this.#call.within(asked.textContent({ timeout: this.#beforeInputMs() }))).status === 'ready'
    } catch {
      return false
    }
  }

  // Arms every frame of the page but the main one for a key of the page's keyboard, and gives those that armed, with the
  // id of each one's arming.
  async #armFrames(): Promise<readonly ArmedFrame[]> {
    const main = this.#session.page.mainFrame()
    const frames = this.#session.page.frames().filter((frame) => frame !== main)
    const command = { op: 'arm', action: 'press', whole: true, focus: false, origins: null, secret: false, multiline: false, keyEvent: this.#arming.keyEvent ?? 'keydown' }
    const budget = this.#beforeInputMs()
    const armed = await Promise.all(frames.map(async (frame) => {
      const asked = guardRead(frame, command)
      try {
        const answer = readArmAnswer(await asked.textContent({ timeout: Math.max(1, Math.ceil(budget)) }))
        return answer.status === 'armed' ? { frame, documentId: answer.documentId, arming: answer.arming } : undefined
      } catch {
        return undefined
      }
    }))
    return armed.filter((frame) => frame !== undefined)
  }

  // A navigation to another document the page began as the input arrived, as the guard heard it in the document,
  // before Playwright tells of its request: the main frame's is this command's, whenever its request comes, and a
  // frame's holds every look into that document until it is told, so no look reads the document on its way out (R6).
  #tellNavigation(url: string, documentHref: string): void {
    if ((this.#arming.recipe?.frame ?? []).length > 0) frameNavigationsOf(this.#session).begun(documentHref, url)
    else this.#session.navigation.begunBy(this.#call.commandToken, url)
  }

  // A press or a move into a frame lands in the page first: a cover the page puts over the frame takes it there, where
  // the frame's own guard never hears it. So the frame's element is armed in the page for the same action, and the
  // page's guard stops a press that lands on anything else there (R7). It lets the modifiers the action holds through, as
  // the frame's arming does. Gives the page document's id and the arming's own, or undefined.
  async #armAroundFrame(): Promise<ArmedAround | undefined> {
    const { recipe, action, heldKeys } = this.#arming
    const [outer] = recipe?.frame ?? []
    if (recipe === undefined || outer === undefined || (action !== 'click' && action !== 'tap' && action !== 'hover')) return undefined
    const element = buildSteps<Locator>(this.#session.page, frameLocator(outer, recipe)).locator
    const command = { op: 'arm', action, whole: false, frame: true, focus: false, origins: null, secret: false, multiline: false, report: null, held: heldKeys ?? null }
    const asked = guardRead(element, command)
    try {
      const answer = readArmAnswer(await this.#call.within(asked.textContent({ timeout: this.#call.deadline.commandTimeoutMs })))
      return answer.status === 'armed' ? { documentId: answer.documentId, arming: answer.arming } : undefined
    } catch {
      return undefined
    }
  }

  // An arming the action never used is ended in the background, with a budget of its own, so the document keeps no
  // guard armed for input that never comes. A document that went took its arming with it.
  // Without an arming id in hand there is nothing of this command's to end: an arming two matches answered was ended by
  // the finder itself, and a disarm that names no arming would end whatever is armed, another command's among them.
  #letGo(): void {
    if (this.#armingId === undefined) return
    ask(this.#documentScope(this.#arming.recipe), { op: 'disarm', arming: this.#armingId }, verdictGraceMs).catch(() => undefined)
  }

  // The arming a verdict or a disarm names, when one is in hand.
  #named(): { readonly arming?: string } {
    return this.#armingId === undefined ? {} : { arming: this.#armingId }
  }

  #documentScope(recipe: LocatorRecipe | undefined): Scope {
    if (recipe === undefined) return this.#session.page
    const framed = frameScope<Locator>(this.#session.page, recipe)
    return framed.ok ? framed.scope : this.#session.page
  }

  // A read once input may have gone has a second of grace past the command's time, since without it nobody can say where
  // the input went. A wait before any input has only what is left of the command's time.
  #graceMs(): number {
    return Math.max(this.#call.deadline.remainingMs, verdictGraceMs)
  }

  #beforeInputMs(): number {
    return Math.max(1, Math.ceil(this.#call.deadline.remainingMs))
  }
}

/**
 * The part that sends one command to the guard of the document a query reaches: the command as JSON in base64url, which
 * holds no character Playwright's splitter reads.
 *
 * @example guardPart({ op: 'aim' }) // 'retestguard3f9c…=eyJpZCI6…'
 */
export function guardPart(command: Record<string, unknown>): string {
  return ownPart(engineName, Buffer.from(JSON.stringify({ id: randomUUID(), command })).toString('base64url'))
}

// The guard's read of `command` in `scope`, held to what Retest joined. Each caller builds it before the `try` that reads
// it, so a selector Playwright would read otherwise fails as Retest's own fault and is never taken for an absent guard.
function guardRead(scope: Scope, command: Record<string, unknown>): Locator {
  return ownPartIn(scope, engineName, guardPart(command))
}

async function ask(scope: Scope, command: Record<string, unknown>, timeoutMs: number): Promise<Verdict> {
  const asked = guardRead(scope, command)
  try {
    return readVerdict(await asked.textContent({ timeout: Math.max(1, Math.ceil(timeoutMs)) }))
  } catch (error) {
    if (isStrictViolation(error)) return { status: 'ambiguous' }
    return { status: 'absent' }
  }
}

// A frame armed for a key of the page's keyboard: its document's id and the arming's own.
type ArmedFrame = { readonly frame: Frame; readonly documentId: string; readonly arming: string }

// The page's arming around a framed target: its document's id and the arming's own.
type ArmedAround = { readonly documentId: string; readonly arming: string }

// The frames armed for a key of the page's keyboard are let go of in the background, once it went, each naming its own
// arming.
function letFramesGo(frames: readonly ArmedFrame[]): void {
  for (const { frame, arming } of frames) ask(frame, { op: 'disarm', arming }, verdictGraceMs).catch(() => undefined)
}

// A key or text for the page's keyboard that the page's own document did not hear went where the focus was: into a
// frame, of another site or inside another frame. The guard armed in each frame says whether the key or the text
// arrived there, and answering lets it go. A frame whose document was replaced, with nothing stopped in the new one,
// let its document go for the key, as `judge` reads the armed document.
async function heardInFrames(seen: Verdict, frames: readonly ArmedFrame[], timeoutMs: number): Promise<Verdict> {
  if (seen.status !== 'seen' || seen.keyReached || seen.textReached) {
    letFramesGo(frames)
    return seen
  }
  const answers = await Promise.all(frames.map(({ frame, documentId, arming }) => ask(frame, { op: 'verdict', documentId, arming }, timeoutMs)))
  const heard = answers.some((answer) => (answer.status === 'seen' && (answer.keyReached || answer.textReached)) || (answer.status === 'replaced' && answer.strays.stray === null))
  return heard ? { ...seen, keyReached: true } : seen
}

const unloadsSchema = s.object({ status: s.literal('unloads'), count: count() })
const absentSchema = s.object({ status: s.literal('absent') })

/** What the page answered of its `beforeunload` events: the count its guard keeps, or that no guard answered. */
export type UnloadCount = { readonly kind: 'counted'; readonly count: number } | { readonly kind: 'absent' }

/**
 * How many `beforeunload` events the window of the page's main document has dispatched since Retest first asked, or
 * `absent` when no guard answered there; undefined when the page gave no answer within `timeoutMs`, as while a handler
 * runs. The finder and the guard answer on the page's main thread, in a task of their own, so an answer comes after the
 * whole of a dispatch already begun: the page's handlers, and the dialog one of them asked for. The first read starts
 * the count. A close on WebKit reads it (page-events-popups.ts).
 *
 * @example await readUnloads(page, 1000) // { kind: 'counted', count: 0 }
 */
export async function readUnloads(page: Page, timeoutMs: number): Promise<UnloadCount | undefined> {
  const asked = guardRead(page, { op: 'unloads' })
  try {
    const answer = answerOf(await asked.textContent({ timeout: Math.max(1, Math.ceil(timeoutMs)) }))
    const counted = parse(unloadsSchema, answer)
    if (counted.ok) return { kind: 'counted', count: counted.value.count }
    return parse(absentSchema, answer).ok ? { kind: 'absent' } : undefined
  } catch {
    return undefined
  }
}

async function strayIn(frame: Frame, timeoutMs: number): Promise<Stray | undefined> {
  const answer = await ask(frame, { op: 'stray' }, timeoutMs)
  return answer.status === 'stray' ? (answer.strays.stray ?? undefined) : undefined
}

function readArmAnswer(text: string | null): ArmAnswer {
  const read = parse(armAnswerSchema, answerOf(text))
  if (!read.ok) throw new Error(`Retest's guard answered an arming Retest cannot read: ${read.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}`)
  return read.value
}

function readVerdict(text: string | null): Verdict {
  const read = parse(verdictSchema, answerOf(text))
  if (!read.ok) throw new Error(`Retest's guard answered a verdict Retest cannot read: ${read.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}`)
  return read.value
}

function answerOf(text: string | null): unknown {
  if (text === null) throw new Error("Retest's guard answered with no text")
  return JSON.parse(text)
}

function isStrictViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /strict mode violation/.test(message.split('\n')[0] ?? '')
}

/** Whether typing or a key that reached nothing in the armed document may have been stopped by another of the page's. */
export function needsStrays(seen: Verdict, action: GuardedAction): boolean {
  if (action !== 'fill' && action !== 'type' && action !== 'press') return false
  if (seen.status !== 'seen') return false
  const reached = action === 'press' ? seen.keyReached : seen.textReached || seen.keyReached
  return !reached && seen.intercepted === null && seen.leaving === null
}

/** What `judge` needs of an arming. */
export type Judging = Pick<Arming, 'recipe' | 'action' | 'focus' | 'origins' | 'secret' | 'multiline'>

/**
 * How one try of an action came out, from what the guard of the element's document saw, and for typing that reached
 * nothing there, what another document of the page stopped. A pure function of the answers, so it is tested alone.
 *
 * - A document that replaced the armed one and stopped no typing means the armed one let its document go, which it does
 *   only once nothing it stopped is left to report: the input reached the element.
 * - A press that started on another element was stopped whole, so the page heard none of it: it may go again.
 * - A press that started on the element and ended on another went half, so it fails.
 *
 * @example judge(seen, { recipe, action: 'click', focus: false, origins: undefined, secret: undefined, multiline: false }, undefined).kind // 'reached'
 */
export function judge(seen: Verdict, arming: Judging, strayElsewhere: Stray | undefined): Judged {
  const target = arming.recipe === undefined ? 'the page' : describeLocator(arming.recipe)
  switch (seen.status) {
    case 'replaced':
    case 'none': {
      const stray = seen.strays.stray
      if (stray !== null) return { kind: 'failed', failure: typingStopped(arming, target, stray.origin) }
      return seen.status === 'replaced' ? { kind: 'reached' } : { kind: 'failed', failure: unknownOutcome(arming, target, 'its guard was ended before Retest read it') }
    }
    case 'stray':
    case 'disarmed':
    case 'absent':
    case 'ambiguous':
    case 'failed':
      return { kind: 'failed', failure: unknownOutcome(arming, target, 'Retest could not read what reached the page') }
    case 'seen':
      break
  }
  switch (arming.action) {
    case 'fill':
    case 'type':
      return judgeText(seen, arming, target, strayElsewhere)
    case 'press':
      return judgeKey(seen, arming, strayElsewhere)
    case 'hover': {
      if (seen.leaving !== null) return { kind: 'failed', failure: navigationHeld(arming, target, seen.leaving) }
      if (seen.moveReached) return { kind: 'reached' }
      if (seen.movesStopped > 0 && seen.intercepted !== null) return { kind: 'again', landedOn: seen.intercepted.by, event: seen.intercepted.event }
      return { kind: 'failed', failure: unknownOutcome(arming, target, 'the mouse never reached the element') }
    }
    case 'click':
    case 'tap':
    case 'drag': {
      if (seen.leaving !== null) return { kind: 'failed', failure: navigationHeld(arming, target, seen.leaving) }
      if (seen.partial !== null) return { kind: 'failed', failure: releaseTaken(arming, target, seen.partial, seen.stopped) }
      // A press the guard stopped counts before one that reached: one gesture of several presses, as a double click, that
      // another element took a part of did not reach the element whole.
      if (seen.pressesReached > 0 && seen.pressesStopped > 0 && seen.intercepted !== null) return { kind: 'failed', failure: laterPressTaken(arming, target, seen.intercepted, seen.stopped) }
      // A drag whose press went and whose drop, or release, never reached its target dropped nothing there.
      if (arming.action === 'drag' && seen.pressesReached > 0 && seen.dropMissed) {
        return { kind: 'failed', failure: { class: 'not_actionable', message: `Could not drag ${target}: no drop reached the target.`, details: { check: 'drop', missed: true, inputSent: true } } }
      }
      if (seen.pressesReached > 0) return { kind: 'reached' }
      if (seen.pressesStopped > 0 && seen.intercepted !== null) return { kind: 'again', landedOn: seen.intercepted.by, event: seen.intercepted.event }
      return { kind: 'failed', failure: unknownOutcome(arming, target, `the ${arming.action === 'tap' ? 'touch' : 'press'} never reached the element's document`) }
    }
  }
}

/**
 * A try whose frame heard nothing of it, and whose press or move the page's own guard stopped on an element the page
 * put over the frame, or on the frame element before the browser passed input into the frame, may go again, as a press
 * another element of the frame's own document took may.
 *
 * @example takenAroundFrame({ kind: 'failed', failure }, seenInFrame, seenInPage, 'click').kind // 'again'
 */
export function takenAroundFrame(judged: Judged, seen: Verdict, outside: Verdict | undefined, action: GuardedAction): Judged {
  if (judged.kind !== 'failed' || outside?.status !== 'seen' || outside.intercepted === null) return judged
  // A hover is judged by its move, a click or a tap by its press: the mouse can reach the frame and bring up the cover
  // that then takes the press.
  const hover = action === 'hover'
  if (hover ? outside.movesStopped === 0 : outside.pressesStopped === 0) return judged
  if (seen.status === 'seen' && (hover ? seen.moveReached || seen.movesStopped > 0 : seen.pressesReached > 0 || seen.pressesStopped > 0 || seen.partial !== null)) return judged
  return { kind: 'again', landedOn: outside.intercepted.by, event: outside.intercepted.event }
}

// Text and keys the guard stopped because the keyboard focus moved to another element, or into a frame, before they
// arrived are R7's: Retest itself stopped the input (D151).
function judgeText(seen: Extract<Verdict, { status: 'seen' }>, arming: Judging, target: string, strayElsewhere: Stray | undefined): Judged {
  if (seen.intercepted !== null) {
    const happened = `Could not fill ${target}: the keyboard focus moved to another element, ${seen.intercepted.by}, before Retest typed. Retest stopped the typing before the page received it.`
    return { kind: 'failed', failure: focusMovedRefusal(happened, { check: 'focused', focus: seen.intercepted.by, event: seen.intercepted.event }, 'field') }
  }
  if (seen.leaving !== null) return { kind: 'failed', failure: originRefusal({ origin: seen.leaving, leaving: true }, intentOf(arming), recipeOf(arming)) }
  if (seen.textReached || seen.keyReached) return { kind: 'reached' }
  if (strayElsewhere !== undefined) {
    const happened = `Could not fill ${target} with ${textOf(arming)}: the keyboard focus moved into a frame of ${originName(strayElsewhere.origin)} before the text arrived. Retest stopped the typing before that frame received it, and typed nothing.`
    return { kind: 'failed', failure: focusMovedRefusal(happened, { check: 'focused', frame: originDetail(strayElsewhere.origin), event: strayElsewhere.event }, 'field') }
  }
  // Text no listener of the element's document heard, and no other document stopped, reached nothing the guard can
  // name: no element had the focus, or a document with no guard took it. Neither is done (R4).
  return {
    kind: 'failed',
    failure: {
      class: 'outcome_unknown',
      message: `Retest typed into ${target}, but the text never reached the element's document, and the keyboard focus is on ${seen.focus}. Retest cannot tell what received the text.`,
      details: { focus: seen.focus },
    },
  }
}

function judgeKey(seen: Extract<Verdict, { status: 'seen' }>, arming: Judging, strayElsewhere: Stray | undefined): Judged {
  const pressed = arming.recipe === undefined ? 'the key' : `the key on ${describeLocator(arming.recipe)}`
  if (seen.intercepted !== null) {
    const happened = `Could not press ${pressed}: the keyboard focus moved to another element, ${seen.intercepted.by}, before the key arrived. Retest stopped the key before the page received it.`
    return { kind: 'failed', failure: focusMovedRefusal(happened, { check: 'focused', focus: seen.intercepted.by, event: seen.intercepted.event }, 'element') }
  }
  if (seen.keyReached) return { kind: 'reached' }
  if (strayElsewhere !== undefined) {
    const happened = `Could not press ${pressed}: the keyboard focus was in a frame of ${originName(strayElsewhere.origin)} when the key arrived. Retest stopped the key before that frame received it.`
    return { kind: 'failed', failure: focusMovedRefusal(happened, { check: 'focused', frame: originDetail(strayElsewhere.origin), event: strayElsewhere.event }, 'element') }
  }
  const destination = arming.recipe === undefined ? "the page's document" : "the element's document"
  return {
    kind: 'failed',
    failure: {
      class: 'outcome_unknown',
      message: `Retest pressed ${pressed}, but the key never reached ${destination}, and the keyboard focus is on ${seen.focus}. Retest cannot tell what received the key.`,
      details: { focus: seen.focus },
    },
  }
}

// How a fill names what it types: a secret by its placeholder, anything else as the text.
function textOf(arming: Pick<Arming, 'secret'>): string {
  return arming.secret === undefined ? 'the text' : secretPlaceholder(arming.secret)
}

function intentOf(arming: Judging): { action: 'fill'; multiline: boolean; secret?: string; allowedOrigins?: readonly string[] } {
  return { action: 'fill', multiline: arming.multiline, ...(arming.secret === undefined ? {} : { secret: arming.secret }), ...(arming.origins === undefined ? {} : { allowedOrigins: arming.origins }) }
}

function recipeOf(arming: Pick<Arming, 'recipe'>): LocatorRecipe {
  if (arming.recipe === undefined) throw new Error('Retest judged a fill without the element it fills')
  return arming.recipe
}

// An opaque origin, such as `about:blank`'s, arrives as `'null'`.
// A pointer action during which the page set off for another document while the guard held input it had stopped: the
// guard cancelled that navigation, so the page stayed, which the action says. The guard
// stopped the input another element took, so R7 names it (D151).
function navigationHeld(arming: Pick<Arming, 'action'>, target: string, origin: string): Failure {
  const happened = `Could not ${arming.action} ${target}: while Retest held back input another element took, the page set off for ${originName(origin)}, and Retest cancelled that navigation, so the page stayed where it was.`
  return ruleRefusal('R7', { class: 'not_actionable', happened, todo: coveredAdvice, details: { check: 'navigation', cancelled: originDetail(origin) } })
}

// A gesture of several presses whose first reached the element and a later one another element took. The guard
// stopped that press, so R7 names it (D151).
function laterPressTaken(arming: Pick<Arming, 'action'>, target: string, taken: { readonly event: string; readonly by: string }, stoppedEvents: number): Failure {
  const noun = arming.action === 'tap' ? 'touch' : 'press'
  const happened = `Could not ${arming.action} ${target}: it took a ${noun}, but another element, ${taken.by}, took a later one. Retest stopped that ${noun} before the page received it.`
  return ruleRefusal('R7', { class: 'not_actionable', happened, todo: coveredAdvice, details: { check: 'hit-target', interceptedBy: taken.by, event: taken.event, stoppedEvents } })
}

function originName(origin: string): string {
  return origin === 'null' ? 'a page with no web origin' : origin
}

function originDetail(origin: string): string | null {
  return origin === 'null' ? null : origin
}

function typingStopped(arming: Judging, target: string, origin: string): Failure {
  const doing = arming.action === 'press' ? `press ${arming.recipe === undefined ? 'the key' : `the key on ${target}`}` : `fill ${target} with ${textOf(arming)}`
  const what = arming.action === 'press' ? 'key' : 'text'
  const happened = `Could not ${doing}: the page moved to ${originName(origin)} before the ${what} arrived. Retest stopped the typing before that document received it, and typed nothing.`
  const details = { origin: originDetail(origin), moved: true }
  // R1: a secret, or text bound to origins, never reaches another document, in the rule's form. A key, or plain
  // text the page moved away from, is not R1's.
  if (arming.action === 'press' || (arming.secret === undefined && arming.origins === undefined)) return { class: 'not_actionable', message: happened, details }
  return ruleRefusal('R1', { class: 'not_actionable', happened, todo: 'Wait for the page to finish opening the next address, then fill the field there.', details })
}

function releaseTaken(arming: Pick<Arming, 'action'>, target: string, taken: { readonly event: string; readonly by: string }, stoppedEvents: number): Failure {
  const noun = arming.action === 'tap' ? 'touch' : 'press'
  // After a tap the browser makes mouse events and a click of its own, which a cover the touch brought up takes.
  const tapsClick = arming.action === 'tap' && /^(mouse|click$|dblclick$)/.test(taken.event)
  const reason = tapsClick
    ? `it took the touch, but the click that follows a tap went to another element, ${taken.by}. Retest stopped the click before the page received it.`
    : taken.event === 'click' || taken.event === 'dblclick'
      ? `it took the ${noun} and the release, but the click went to another element, ${taken.by}. Retest stopped the click before the page received it.`
      : `it took the ${noun}, but another element, ${taken.by}, took the release. Retest stopped the release and the click before the page received them.`
  // The guard stopped the release or the click another element took, so R7 names it (D151).
  return ruleRefusal('R7', { class: 'not_actionable', happened: `Could not ${arming.action} ${target}: ${reason}`, todo: coveredAdvice, details: { check: 'hit-target', interceptedBy: taken.by, event: taken.event, stoppedEvents } })
}

/**
 * The failure for an action whose every press the guard stopped, as another element took each before the page heard
 * it, until the time ran out. Nothing of it reached the page.
 *
 * @example pressTaken({ recipe, action: 'click' }, { kind: 'again', landedOn: '<div id="cover">', event: 'pointerdown' }, 3).class // 'not_actionable'
 */
export function pressTaken(arming: Pick<Arming, 'recipe' | 'action'>, again: Extract<Judged, { kind: 'again' }>, stoppedEvents: number): Failure {
  const target = arming.recipe === undefined ? 'the page' : describeLocator(arming.recipe)
  const input = arming.action === 'hover' ? 'the mouse' : arming.action === 'tap' ? 'each touch' : 'each press'
  const verb = arming.action === 'hover' ? 'moved the mouse there' : arming.action === 'tap' ? 'touched it' : 'pressed'
  // R7: a cover that stays, at which Retest's own guard stopped the input (D151).
  return ruleRefusal('R7', {
    class: 'not_actionable',
    happened: `Could not ${arming.action} ${target}: another element, ${again.landedOn}, was on top of it each time Retest ${verb}. Retest stopped ${input} before the page received it.`,
    todo: coveredAdvice,
    details: { check: 'hit-target', interceptedBy: again.landedOn, event: again.event, stoppedEvents },
  })
}

/**
 * The failure for an action whose press the guard stopped on another element, after which Playwright's own wait found
 * that element still over it until the time ran out: worded as Playwright's wait failed, with the press the guard
 * stopped in its details. Nothing of it reached the page. A cover that stays at which the guard stopped a press is R7's
 * (D151), where Playwright's wait finding a cover with no press stopped is not.
 *
 * @example coverStayed({ recipe, action: 'click' }, { kind: 'again', landedOn: '<div id="cover">', event: 'pointerdown' }, 3, 10000).details // { check: 'hit-target', covering: '<div id="cover">', waitedMs: 10000, rule: 'R7', interceptedBy: '<div id="cover">', event: 'pointerdown', stoppedEvents: 3 }
 */
export function coverStayed(arming: Pick<Arming, 'recipe' | 'action'>, taken: Extract<Judged, { kind: 'again' }>, stoppedEvents: number, waitedMs: number): Failure {
  const target = arming.recipe === undefined ? 'the page' : describeLocator(arming.recipe)
  const failure = notReady(`${arming.action} ${target}`, 'hit-target', taken.landedOn, waitedMs, { stopped: true })
  return { ...failure, details: { ...failure.details, interceptedBy: taken.landedOn, event: taken.event, stoppedEvents } }
}

// The guard's own unknown outcome names why under `why`, never `reason`: a page that answers it was lost, in the
// words every web driver shares (`connectionEnded`), is the one whose details hold `reason` and `lost`, and the run
// waits for its browser's word of the loss only then.
function unknownOutcome(arming: Pick<Arming, 'action'>, target: string, why: string): Failure {
  const verb = arming.action === 'press' ? 'press a key on' : arming.action
  return {
    class: 'outcome_unknown',
    message: `Retest began to ${verb} ${target}, but ${why}, so Retest cannot tell whether it took effect.`,
    details: { why },
  }
}

/**
 * The failure for an arming the guard refused, before anything was sent, for any input but a secret fill, whose
 * refusals secrets.ts words.
 *
 * @example armingFailure({ status: 'ambiguous' }, arming).details?.['stale'] // true
 */
export function armingFailure(refused: RefusedArming, arming: Arming): Failure {
  const target = arming.recipe === undefined ? 'the page' : describeLocator(arming.recipe)
  const verb = arming.action === 'press' ? 'press a key on' : arming.action
  switch (refused.status) {
    case 'ambiguous':
      // The runner's look found one element; several as the guard arms is the page changing since, which the
      // runner looks at again and words.
      return { class: 'not_actionable', message: `${target} matched more than one element as Retest armed its guard on input, not the one element the look before it found, so Retest sent nothing.`, details: { stale: true, inputSent: false } }
    case 'unfocused':
      return ruleRefusal('R7', { class: 'not_actionable', happened: `Could not ${verb} ${target}: the keyboard focus went to ${refused.focus} when Retest focused it, and Retest sent nothing.`, todo: reachAdviceFor('focused'), details: { check: 'focused', focus: refused.focus, inputSent: false } })
    case 'refused':
      return originRefusal({ origin: refused.origin, leaving: false }, intentOf(arming), recipeOf(arming))
    case 'leaving':
      return originRefusal({ origin: refused.origin, leaving: true }, intentOf(arming), recipeOf(arming))
    default:
      return { class: 'not_actionable', message: `Could not ${verb} ${target}: it was removed from the page, or Retest's guard on input could not reach it, before Retest sent input. Retest sent nothing.`, details: { inputSent: false } }
  }
}
