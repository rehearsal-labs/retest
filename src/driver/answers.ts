import type { InputDispatch } from '../browser/contract.ts'
import type { CommandResult, PageCommand } from '../protocol/commands.ts'
import type { Failure, FailureClass } from '../protocol/failures.ts'
import type { DriverIdentity } from './capabilities.ts'
import { isNavigationKind } from '../protocol/commands.ts'
import { withAlso } from '../protocol/failures.ts'
import { driverInSentence } from './capabilities.ts'

// What a driver may answer to an action (SURFACE.md part 5, "What a driver may answer"): a closed list. Drivers answer
// in Retest's failure classes, as they always have; this file reads each answer as one of the list, by its class and
// what its details say, and says how far its input got. An answer outside the list is a fault of the driver: the
// runner ends the test as Retest's own failure, never as the app's.

/** The answers part 5 lists. */
export const driverAnswers = ['done', 'stale', 'not_actionable', 'page_opened', 'navigation_failed', 'may_have_arrived', 'lost', 'timeout', 'cancelled', 'unsupported'] as const

/**
 * Answers about the look before an action and the request as written, which a driver that still looks for its element
 * itself gives: no match, several matches, and a request it cannot read, such as a CSS selector the page refuses or an
 * address that resolves to none. Retest's own drivers and the phone and Mac drivers still give them. On a driver that
 * leaves the look to the runner (lane C2, `runnerLooks`), the runner decides no match and several matches, and the
 * driver answers `stale` when the page changed after the runner's look; a `not_found` or `ambiguous` about the element
 * is then a fault. What stays is about a request against what the element holds, which only the driver reads: an option
 * of a select that matches none or several (`details.choice`), and `usage`, as several files for an input that takes one.
 */
export const lookAnswers = ['not_found', 'ambiguous', 'usage'] as const

/** One answer of the closed list. */
export type AnswerKind = (typeof driverAnswers)[number] | (typeof lookAnswers)[number]

/** A driver's answer to one action, read as one of the closed list, and how far its input got. */
export type ActionAnswer = { readonly answer: AnswerKind; readonly input: InputDispatch }

/** An answer outside the closed list, and the class it came in. */
export type DriverFault = { readonly answer: 'fault'; readonly answered: FailureClass | 'another_command' }

/** What the runner knows as an answer arrives: whether it stopped the command itself, and how far the driver said input got. */
export type AnswerContext = {
  readonly stopped: boolean
  readonly input?: InputDispatch | undefined
  /** The runner looked before the action and held its locator to one match itself (lane C2). */
  readonly lookedFirst?: boolean
}

/**
 * Reads a driver's answer to an action as one of the closed list, or as a fault when it is none of them. A command the
 * runner stopped answers `cancelled`, whatever class its stop gave it. Every answer says how far the input got: what the
 * driver said, in its answer's details or beside it, or, when it said nothing, what the answer itself implies.
 *
 * @example answerOf(click, { ok: false, failure: { class: 'outcome_unknown', message: '…' } }, { stopped: false }) // { answer: 'may_have_arrived', input: 'unknown' }
 */
export function answerOf(command: PageCommand, result: CommandResult, context: AnswerContext): ActionAnswer | DriverFault {
  if (result.ok) {
    if (!sameKind(command, result)) return { answer: 'fault', answered: 'another_command' }
    return { answer: 'done', input: context.input ?? 'sent' }
  }
  const { failure } = result
  const answer = context.stopped ? 'cancelled' : failedAnswer(command, failure, context.lookedFirst === true)
  if (answer === undefined) return { answer: 'fault', answered: failure.class }
  return { answer, input: context.input ?? inputSaid(failure) ?? impliedInput[answer] }
}

/**
 * The failure for an answer outside the list: the test ends as Retest's own, `outcome_unknown`, since an answer the
 * contract does not know says nothing Retest can trust about the input. The driver's own failure follows in `also`.
 *
 * @example driverFault("click getByTestId('save')", { class: 'check_failed', message: '…' }, playwrightOnChromium).class // 'outcome_unknown'
 */
export function driverFault(command: string, answered: CommandResult, driver: DriverIdentity): Failure {
  const said = answered.ok ? `that it did ${answered.kind}` : `with ${answered.failure.class}`
  const fault: Failure = {
    class: 'outcome_unknown',
    message: `Retest cannot tell what happened to ${command}: ${driverInSentence(driver)} answered ${said}, which is not an answer a driver may give. This is a fault of Retest, not of the app.`,
    details: { driver: driver.driver, drives: driver.drives, answered: answered.ok ? answered.kind : answered.failure.class, driverFault: true },
  }
  return answered.ok ? fault : withAlso(fault, [answered.failure])
}

/**
 * How far a failure says its input got: `details.inputSent` as a web driver writes it, true when input may have gone,
 * or as a native driver writes it, `not_sent`, `sent` or `unknown`. Undefined when it says nothing.
 *
 * @example inputSaid({ class: 'timeout', message: '…', details: { inputSent: false } }) // 'not_sent'
 */
export function inputSaid(failure: Failure): InputDispatch | undefined {
  const said = failure.details?.['inputSent']
  if (said === false || said === 'not_sent') return 'not_sent'
  if (said === 'sent') return 'sent'
  // A web driver's `true` says the input may have reached the page, which is not proof that it did.
  if (said === true || said === 'unknown') return 'unknown'
  return undefined
}

// What an answer that says nothing of its input implies: an answer before the hand-over sent nothing, and one after it
// may have sent anything.
const impliedInput: Readonly<Record<AnswerKind, InputDispatch>> = {
  done: 'sent',
  stale: 'not_sent',
  not_actionable: 'not_sent',
  page_opened: 'unknown',
  navigation_failed: 'sent',
  may_have_arrived: 'unknown',
  lost: 'not_sent',
  timeout: 'unknown',
  cancelled: 'unknown',
  unsupported: 'not_sent',
  not_found: 'not_sent',
  ambiguous: 'not_sent',
  usage: 'not_sent',
}

// The answer a failure is, or undefined for a class no driver may answer an action with.
function failedAnswer(command: PageCommand, failure: Failure, lookedFirst: boolean): AnswerKind | undefined {
  const details = failure.details
  const opened = details?.['dialog'] !== undefined || details?.['picker'] !== undefined
  switch (failure.class) {
    case 'session_lost':
      return 'lost'
    case 'outcome_unknown':
      return 'may_have_arrived'
    case 'timeout':
      return 'timeout'
    case 'interrupted':
      return 'cancelled'
    case 'unsupported':
      return opened ? 'page_opened' : 'unsupported'
    case 'not_actionable':
      if (opened) return 'page_opened'
      if (details?.['refused'] === 'moved' || details?.['stale'] === true) return 'stale'
      return isNavigationKind(command.kind) ? 'navigation_failed' : 'not_actionable'
    case 'setup_failed':
      // A navigation through a proxy that failed is the setup's problem, and the address did not load.
      return isNavigationKind(command.kind) ? 'navigation_failed' : undefined
    case 'not_found':
    case 'ambiguous':
      // After the runner's own look, the element is the runner's to judge; only a select's option stays the driver's.
      return lookedFirst && details?.['choice'] === undefined ? undefined : failure.class
    case 'usage':
      return failure.class
    default:
      return undefined
  }
}

// A command's answer names the command it answers. On a page that emulates a touch screen a click is a tap (R7), and
// answers as one.
function sameKind(command: PageCommand, result: Extract<CommandResult, { ok: true }>): boolean {
  return result.kind === command.kind || (command.kind === 'click' && result.kind === 'tap')
}
