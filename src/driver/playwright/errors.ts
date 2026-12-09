import type { InputDispatch } from '../contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import { originAndPath } from '../../shared/page-url.ts'
import { failureSchema } from '../../protocol/failures.ts'
import { parse } from '../../protocol/schema.ts'
import { DeadlineReached } from './call.ts'
import { pinGoneText } from './pin-gone.ts'

// How a Playwright error becomes a Retest failure. Playwright's own message never goes into a failure whole: its call
// log can name a full address with its query, and a later line can quote page text. Only `playwrightErrorText`, the
// first line with every address cut to its origin and path, may be quoted. Playwright tells its errors apart by class
// only for a timeout; a closed page and an aborted call are read from the error's name and message, in the wording of
// the release package.json pins, and the unit tests hold that wording.

/** A command as failures name it, such as "click getByTestId('save')", its budget, and whether input may have gone. */
export type Attempt = { readonly command: string; readonly timeoutMs: number; readonly inputSent: boolean }

/**
 * What is known as the error arrives: why the page is gone, when the driver saw it go, and the signal that stops the
 * command.
 */
type ErrorContext = Attempt & { readonly lost?: string | undefined; readonly signal?: AbortSignal | undefined }

// The words Playwright 1.65.1 uses when the page, its context or its browser has gone before or during a call.
const closedWords = /Target page, context or browser has been closed|Target closed|Target crashed|Page crashed|page crashed|Browser has been closed|browser has disconnected|Browser closed|Connection closed|has been disconnected/

// The words Playwright 1.65.1 uses when the document a call ran in went while it ran, and Chromium's when it has no
// document to picture yet, as between a failed navigation and its error page.
const betweenDocumentsWords = /Execution context was destroyed|Frame was detached|Cannot find context with specified id|because of a navigation|Inspected target navigated or closed|Unable to capture screenshot/

// The call Playwright names at the start of its message, such as "page.goto: " or "locator.click: ".
const callPrefix = /^[A-Za-z]+(?:\.[A-Za-z]+)+: /

const addressPattern = /\b(?:https?|wss?|file):\/\/[^\s"'<>)]+/g

/**
 * The part of a Playwright error that may go into a failure: its first line, without the call's name or a leading
 * `Error: `, and with every address cut to its origin and path, since a query can carry what a page was given.
 *
 * @example playwrightErrorText(new Error('page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:5/?token=1\nCall log:\n...')) // 'net::ERR_CONNECTION_REFUSED at http://127.0.0.1:5/'
 */
export function playwrightErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const first = (message.split('\n')[0] ?? '').replace(callPrefix, '').replace(/^Error: /, '')
  return first.replace(addressPattern, (address) => {
    const url = URL.parse(address)
    return url === null ? address : originAndPath(url)
  }).trim()
}

/**
 * A navigation error's own words, as the browser gave them: Chromium's `net::ERR_…`, Firefox's `NS_ERROR_…`, or WebKit's
 * sentence, without the address Playwright adds after them.
 *
 * @example navigationErrorText(new Error('page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:5/')) // 'net::ERR_CONNECTION_REFUSED'
 */
export function navigationErrorText(error: unknown): string {
  return playwrightErrorText(error).replace(/ at \S+$/, '')
}

// What each engine says when nothing accepts the connection (docs/compatibility): Chromium and Firefox name it, and
// WebKit says it could not connect, in other words on macOS, Windows and Linux.
const refusedWords = /^net::ERR_CONNECTION_REFUSED$|^NS_ERROR_CONNECTION_REFUSED$|^Could not connect to (?:the )?server\.?$|^Could not connect to .+: Connection refused$/

/**
 * Whether a navigation error's own words (`navigationErrorText`) say that nothing accepted the connection, on any engine.
 *
 * @example connectionRefused('Could not connect to the server.') // true
 */
export function connectionRefused(errorText: string): boolean {
  return refusedWords.test(errorText)
}

/**
 * A refusal the driver decides where it does not know the words of the command it stops, such as a look that finds a
 * frame's element is no frame: thrown through the command, and worded by `failureFromPlaywright` with the command's
 * own words and whether its input went.
 */
export class Refusal extends Error {
  override readonly name = 'Refusal'
  readonly failureFor: (attempt: Attempt) => Failure

  constructor(reason: string, failureFor: (attempt: Attempt) => Failure) {
    super(reason)
    this.failureFor = failureFor
  }
}

/** Whether Playwright, or Retest's own bound around a call, gave up because the time ran out. */
export function isTimeout(error: unknown): boolean {
  return error instanceof DeadlineReached || (error instanceof Error && error.name === 'TimeoutError')
}

/**
 * Whether a call failed because the document it ran in went while it ran, as a navigation takes it: a read that can
 * be tried again in the document that replaced it.
 */
export function isBetweenDocuments(error: unknown): boolean {
  if (error instanceof DeadlineReached) return false
  const message = error instanceof Error ? error.message : String(error)
  return betweenDocumentsWords.test(message.split('\n')[0] ?? '')
}

// What each engine says when an element handle's element left with its document: Chrome cannot find the element's
// context, Firefox the object, and WebKit cannot adopt the element into the document the page holds now.
const elementGoneWords = /Cannot find context with specified id|Cannot find object with id|Unable to adopt element handle from a different document|Execution context was destroyed|Frame was detached/

/**
 * Whether a call on an element handle failed because the element left with its document, on any engine.
 *
 * @example isElementGone(new Error('elementHandle.$: Unable to adopt element handle from a different document')) // true
 */
export function isElementGone(error: unknown): boolean {
  return elementGoneWords.test(error instanceof Error ? error.message : String(error))
}

/** Whether a Playwright call stopped because its signal fired. */
export function isAborted(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

/**
 * Why the page is gone, when the error says that the page, its context or its browser closed or crashed, or undefined
 * for any other error.
 *
 * @example closedReason(new Error('locator.click: Target page, context or browser has been closed')) // 'the page, its context or its browser was closed'
 */
export function closedReason(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : String(error)
  const first = message.split('\n')[0] ?? ''
  if (!closedWords.test(first)) return undefined
  return /crash/i.test(first) ? 'the page crashed' : 'the page, its context or its browser was closed'
}

/**
 * The failure for a command whose page went away: nothing happened if its input was never sent, and nobody can tell
 * otherwise (R4). `details.lost` marks the page's own word that it is gone, which the run waits on its browser's word for.
 *
 * @example connectionEnded("click getByTestId('save')", true, 'the page crashed').class // 'outcome_unknown'
 */
export function connectionEnded(command: string, inputSent: boolean, reason: string): Failure {
  if (inputSent) {
    return { class: 'outcome_unknown', message: `Retest lost the page after it began to ${command}, so it cannot tell whether that took effect: ${reason}.`, details: { reason, lost: true } }
  }
  return { class: 'session_lost', message: `Retest lost the page before it could ${command}: ${reason}.`, details: { reason, lost: true } }
}

/**
 * The failure for a command its caller stopped. `reason` is the `Failure` that says why, and gives the class; any other
 * reason reads as the command's time running out. Input already sent is not taken back.
 *
 * @example commandStopped("click getByTestId('save')", false, { class: 'timeout', message: 'The test ran longer than its 400 ms budget.' }).details?.inputSent // false
 */
export function commandStopped(command: string, inputSent: boolean, reason: unknown): Failure {
  const parsed = parse(failureSchema, reason)
  const cause: Failure = parsed.ok ? parsed.value : { class: 'timeout', message: `The time to ${command} ran out.` }
  const input = inputSent
    ? `Retest had already begun to ${command}. Input it sent is not taken back, so it may have taken effect.`
    : `Retest stopped before it could ${command}, and sent nothing.`
  return { class: cause.class, message: `${cause.message} ${input}`, details: { ...cause.details, inputSent } }
}

/**
 * The failure for a command whose time ran out: one that may have sent input says so.
 *
 * @example timedOut({ command: "click getByTestId('save')", timeoutMs: 500, inputSent: false }).message // "The page did not answer within 500 ms while Retest tried to click getByTestId('save'). Run npx retest doctor to check this browser."
 */
export function timedOut({ command, timeoutMs, inputSent }: Attempt): Failure {
  if (inputSent) {
    return {
      class: 'timeout',
      message: `Retest began to ${command}, but the page did not confirm it within ${timeoutMs} ms. It may or may not have taken effect.`,
      details: { inputSent: true },
    }
  }
  return { class: 'timeout', message: `The page did not answer within ${timeoutMs} ms while Retest tried to ${command}. Run npx retest doctor to check this browser.`, details: { inputSent: false } }
}

/**
 * The failure for a pinned command whose element the page removed while a call waited for it (`pinPart`). Before any
 * input it is `stale`: the element changed since the runner's look, which looks again and acts on what it finds. After
 * input began, whether that took effect is unknown (R4).
 *
 * @example pinGone("click getByTestId('save')", false).details // { stale: true, inputSent: false }
 */
function pinGone(command: string, inputSent: boolean): Failure {
  if (inputSent) return { class: 'outcome_unknown', message: `Retest began to ${command}, then the page removed its element, so it cannot tell whether that took effect.`, details: { inputSent: true } }
  return { class: 'not_actionable', message: `Could not ${command}: the page removed the element the look before it found as Retest came to act, so Retest sent nothing.`, details: { stale: true, inputSent: false } }
}

/**
 * The failure for anything a Playwright call threw while Retest ran a command, in this order: the command was stopped,
 * the page is gone, the time ran out, or the browser answered with an error. An error after the input was handed over
 * leaves the outcome unknown (R4); one before it says what the browser said, and that nothing was sent. Never throws.
 */
export function failureFromPlaywright(error: unknown, context: ErrorContext): Failure {
  const { command, inputSent } = context
  if (context.signal?.aborted === true || isAborted(error)) return commandStopped(command, inputSent, context.signal?.reason)
  if (error instanceof Refusal) return error.failureFor(context)
  const gone = context.lost ?? closedReason(error)
  if (gone !== undefined) return connectionEnded(command, inputSent, gone)
  if (error instanceof Error && error.message.includes(pinGoneText)) return pinGone(command, inputSent)
  if (isTimeout(error)) return timedOut(context)
  const said = playwrightErrorText(error)
  if (inputSent) {
    return {
      class: 'outcome_unknown',
      message: `Retest began to ${command}, then the browser answered with an error, so it cannot tell whether that took effect: ${said}`,
      details: { inputSent: true },
    }
  }
  return { class: 'not_actionable', message: `Could not ${command}: ${said}`, details: { inputSent: false } }
}

/**
 * The answer for an action its caller stopped, with how far its input got, `details.inputSent`, which every answer for
 * a cut action carries (the closed list in driver/answers.ts), taken from the call when the failure's own words left it
 * out. Any other answer is as it is: a refusal before input or at a point says what it says. Conformance X1 on WebKit
 * on macOS recorded a click the run stopped after its press with none, so the field is made certain where every answer
 * leaves the page.
 *
 * @example withInputSaid('click', { ok: false, failure: { class: 'interrupted', message: '…' } }, { input: 'unknown', stopped: true }).failure.details // { inputSent: true }
 */
export function withInputSaid(kind: string, result: CommandResult, call: { readonly input: InputDispatch; readonly stopped: boolean }): CommandResult {
  if (result.ok || !call.stopped || kind.startsWith('observe') || typeof result.failure.details?.['inputSent'] === 'boolean') return result
  return { ok: false, failure: { ...result.failure, details: { ...result.failure.details, inputSent: call.input !== 'not_sent' } } }
}
