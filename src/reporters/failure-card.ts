import type { DiagnosticsLine } from '../diagnostics/report.ts'
import type { EvaluationLine } from '../evaluation/report.ts'
import type { TestStatus } from '../protocol/events.ts'
import type { Failure, FailureDetail, SourceLocation, TruncatedText } from '../protocol/failures.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import type { FileResult, RunResult, TestResult } from '../protocol/result.ts'
import type { Variant } from '../protocol/variant.ts'
import type { FailedHostCheck, NotRunHostCheck } from './host-checks.ts'
import { isCarded, type EventOfType, type RunRecord, type TestEvent } from './run-record.ts'
import type { RunTargets } from './targets.ts'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { diagnosticsCardLines } from '../diagnostics/report.ts'
import { evaluationCardLines } from '../evaluation/report.ts'
import { holdsOneLabelNote } from '../protocol/locator-checks.ts'
import { ruleInMessage, ruleTitle } from '../protocol/rules.ts'
import { countRuleWarned } from '../protocol/warnings.ts'
import { interruptionOf } from '../runner/outcome.ts'
import { describeNotFoundNear, secretHint, wholeTextHint } from '../shared/near-match.ts'
import { actionNotes, describeWrittenAction } from './actions.ts'
import { canRerun, formatRerunCommand } from './commands.ts'
import { describeLooksCount, plural, testTitle } from './format.ts'
import { failedHostChecks, notRunHostChecks } from './host-checks.ts'
import { namingTargets, variantLabel } from './targets.ts'

/** The action or assertion event that shows how a test failed. */
export type FailingCall = EventOfType<'action.failed'> | EventOfType<'assertion.failed'>

/** What went wrong with a file itself: it could not be collected, or its process failed outside its tests. */
export type FileProblem = 'collection' | 'process'

/** A test a card is about. `targets` are the ones a command must name to pick out its variant. */
export type CardTest = {
  testId: string
  attemptId: string
  variantKey?: string
  name: string
  describePath?: string[]
  status: TestStatus
  durationMs: number
  targets?: Variant
  repeat?: number
  /** How many attempts ran, when the test was retried. */
  attempts?: number
  /** The file's process ended, so the retries the test had left did not run. */
  retriesStopped?: true
}

type CardSubject = { test: CardTest; fileProblem?: never } | { test?: never; fileProblem: FileProblem }

/** Everything a report says about one test, or about one file that failed on its own. */
export type FailureCard = CardSubject & {
  title: string
  file: string
  /** The test's variant as reports name it, such as `web=pixel (emulated)`. */
  variant?: string
  /** The test's failure, or its first cleanup failure when that is all it has. */
  failure?: Failure
  call?: FailingCall
  /** The host check the failure names, when no action or assertion does. */
  hostCheck?: FailedHostCheck
  /** The test's other failed host checks, in the order they ran. */
  alsoFailedChecks: FailedHostCheck[]
  /** Host checks that never ran, because the body failed or the test stopped before them. */
  notRunChecks: NotRunHostCheck[]
  /** Where the code frame points: the failing call, else the failure, else the test. */
  location?: SourceLocation
  /** Paths inside the run folder, joined to the run folder as it was given. */
  screenshots: string[]
  /**
   * The files the failing assertion left, each by what it is, such as a screenshot comparison's expected and actual
   * pictures and their difference, joined to the run folder as it was given. Absent when it left none.
   */
  attachments?: { name: string; path: string }[]
  evidenceProblems: string[]
  /** Cleanup failures besides `failure`. */
  cleanupFailures: Failure[]
  /** What the test's AI checks found: each that did not pass in full, then one line for each of the rest. */
  evaluations: EvaluationLine[]
  /** Each session's console and network capture, in counts, with its artifact. */
  diagnostics?: DiagnosticsLine[]
  rerun?: string
}

export type CardOptions = { record: RunRecord; runFolder: string; targets: RunTargets }

/** Options shared by CI report formatters (`junit.ts` and `github.ts`). */
export type CiReportOptions = { record: RunRecord; runFolder: string; strict?: boolean | undefined; redactText?: ((text: string) => string) | undefined }

const fileProblems: Record<FileProblem, string> = {
  collection: 'could not be collected',
  process: 'failed outside its tests',
}

/** @example describeFileProblem('process') // 'failed outside its tests' */
export function describeFileProblem(problem: FileProblem): string {
  return fileProblems[problem]
}

/**
 * One card for each file that could not be collected, each test that failed, ended in an error, could not be decided
 * or passed only on a retry, and each file whose process failed outside its tests, in run order.
 *
 * @example failureCards(result, { record, runFolder: '.retest/runs/latest' })
 */
export function failureCards(result: RunResult, options: CardOptions): FailureCard[] {
  const cards: FailureCard[] = []
  for (const file of result.files) {
    const problem = fileProblemOf(file)
    if (problem === 'collection') cards.push(fileCard(file, problem, options))
    for (const test of file.tests) {
      if (isCarded(test.status)) cards.push(testCard(test, options))
    }
    if (problem === 'process') cards.push(fileCard(file, problem, options))
  }
  return cards
}

/**
 * How many attempts a retried test had, and whether its last one passed.
 *
 * @example describeAttempts({ ...test, status: 'unsteady', attempts: 2 }) // '2, the last one passed'
 */
export function describeAttempts(test: CardTest | undefined): string | undefined {
  if (test?.retriesStopped === true) return `${test.attempts ?? 1}. The process for this file ended, so ${test.attempts === undefined ? 'no retry' : 'no further retry'} ran`
  if (test?.attempts === undefined) return undefined
  return test.status === 'unsteady' ? `${test.attempts}, the last one passed` : String(test.attempts)
}

/** What went wrong with a file itself, if anything. */
export function fileProblemOf(file: FileResult): FileProblem | undefined {
  if (file.collection === 'failed') return 'collection'
  return file.failure === undefined ? undefined : 'process'
}

/** How many files could not be collected or failed outside their tests, in the terminal's words. */
export function fileProblemCounts(result: RunResult): string[] {
  return (['collection', 'process'] as const).flatMap((problem) => {
    const count = result.files.filter((file) => fileProblemOf(file) === problem).length
    return count === 0 ? [] : [`${plural(count, 'file')} ${describeFileProblem(problem)}`]
  })
}

/** Tests that did not run, in run order. */
export function testsNotRun(result: RunResult): TestResult[] {
  return result.files.flatMap((file) => file.tests.filter((test) => test.status === 'not_run'))
}

/**
 * The run's own failure, unless a file's own card already shows it. A report prints it once, and leaves
 * it off the tests it kept from running. A stopped run always gets it, since it says why the run stopped, even when
 * the file the run stopped in carries the same failure.
 *
 * @example runFailureToShow(result)?.message // 'No browser at /opt/chromium.'
 */
export function runFailureToShow(result: RunResult): Failure | undefined {
  const { failure } = result
  if (failure === undefined || result.status === 'interrupted') return failure
  return result.files.some((file) => isDeepStrictEqual(file.failure, failure)) ? undefined : failure
}

/** The run's own failure for CI outputs, skipping a strict `no_assertions` duplicate and naming signal stops. */
export function runProblem(result: RunResult, strict: boolean): Failure | undefined {
  const failure = runFailureToShow(result)
  if (failure !== undefined) {
    return strict && failure.class === 'no_assertions' && countRuleWarned(result.files.flatMap((file) => file.tests)) > 0 ? undefined : failure
  }
  return result.status === 'interrupted' ? interruptionOf(result.exitCode === 143 ? 'SIGTERM' : 'SIGINT') : undefined
}

/** Why a test did not run, unless that is the run's own failure, which the report prints once. */
export function notRunReason(result: RunResult, test: TestResult): Failure | undefined {
  return isDeepStrictEqual(test.failure, result.failure) ? undefined : test.failure
}

/**
 * The failure's details that the failing call's own fields do not already show with the same value:
 * the values compared, the comparison, the looks taken and the limit. For a host check, the looks, the limit,
 * and the other checks that failed, which the card shows each on its own.
 *
 * @example unshownDetails(card) // [['check', 'hit-target'], ['covering', 'div.overlay']]
 */
export function unshownDetails(card: FailureCard): [string, FailureDetail][] {
  const details = card.failure?.details ?? {}
  const shown = card.hostCheck === undefined ? shownByCall(card.call) : shownByHostChecks(card.hostCheck, card.alsoFailedChecks, details)
  const labels = card.failure?.class === 'setup_failed' ? reservationLabels : {}
  return Object.entries(details)
    .filter(([key, value]) => !isDeepStrictEqual(shown.get(key), value) && (key !== 'rule' || caughtNote(card.failure) === undefined))
    .map(([key, value]) => [labels[key] ?? key, value])
}

// A setup failure from a reservation names what the attempt waited for, the tests of its own run or owner that held it,
// how much others held, whose tests are never named, and what the attempt had already taken and gave back, each under a
// label a reader takes in at once.
const reservationLabels: Readonly<Record<string, string>> = {
  waitedFor: 'Waited for',
  heldBy: 'Held by',
  heldElsewhere: 'Other runs held',
  heldByOthers: 'Others held',
  held: 'Gave back',
}

function shownByHostChecks(
  lead: FailedHostCheck,
  others: readonly FailedHostCheck[],
  details: Readonly<Record<string, FailureDetail>>,
): ReadonlyMap<string, FailureDetail> {
  const shown = new Map<string, FailureDetail>()
  // The block's Expected and Page lines come from the same check the runner wrote these two from.
  const { expected, received } = details
  if (expected !== undefined) shown.set('expected', expected)
  if (received !== undefined) shown.set('received', received)
  if (lead.looked !== undefined) shown.set('attempts', lead.looked.attempts).set('timeoutMs', lead.looked.timeoutMs)
  if (others.length > 0) shown.set('also', others.map(({ failure }) => `${failure.class}: ${failure.message}`).join('\n'))
  return shown
}

function shownByCall(call: FailingCall | undefined): ReadonlyMap<string, FailureDetail> {
  const shown = new Map<string, FailureDetail>()
  const nearKeys = call?.failure.class === 'not_found' ? ['near', 'longerText'] : []
  for (const key of nearKeys) {
    const detail = call?.failure.details?.[key]
    if (detail !== undefined) shown.set(key, detail)
  }
  if (call?.type !== 'assertion.failed') return shown
  shown.set('attempts', call.attempts).set('received', call.actual)
  if (call.expected !== null) shown.set('expected', call.expected)
  if (call.comparison !== undefined) shown.set('comparison', call.comparison)
  if (call.timeoutMs !== undefined) shown.set('timeoutMs', call.timeoutMs)
  return shown
}

/**
 * The card for one test, whatever its status.
 *
 * @example testCard(test, { record, runFolder })
 */
export function testCard(test: TestResult, options: CardOptions): FailureCard {
  const record = options.record.test(test.testId, test.variantKey, test.repeat)
  // A retried test's card is its first attempt's, as its result is.
  const events = (record?.events ?? []).filter((event) => !('attemptId' in event) || event.attemptId === test.attemptId)
  const call = findFailingCall(events, test.failure)
  const failedChecks = failedHostChecks(events, test)
  const hostCheck = call === undefined ? failedChecks.find((check) => sameFailure(check.failure, test.failure)) : undefined
  const run = rerunnable(options.record)
  // A test whose only failures came in cleanup leads with the first of them.
  const [failure, ...cleanupFailures] = [
    ...(test.failure === undefined ? [] : [test.failure]),
    ...(test.cleanupFailures ?? []),
  ]
  const targets = namingTargets(test.variant, options.targets)
  const variant = variantLabel(test.variant, options.targets)
  const { testId, attemptId, variantKey, name, describePath, status, durationMs, attempts } = test
  return {
    title: testTitle(test.file, name, describePath),
    file: test.file,
    test: {
      testId,
      attemptId,
      ...(variantKey === undefined ? {} : { variantKey }),
      name,
      ...(describePath === undefined ? {} : { describePath }),
      status,
      durationMs,
      ...(targets === undefined ? {} : { targets }),
      ...(test.repeat === undefined ? {} : { repeat: test.repeat }),
      ...(attempts === undefined ? {} : { attempts }),
      ...(record?.finished?.retriesStopped === true ? { retriesStopped: true } : {}),
    },
    ...(variant === undefined ? {} : { variant }),
    ...(failure === undefined ? {} : { failure }),
    ...(call === undefined ? {} : { call }),
    ...(hostCheck === undefined ? {} : { hostCheck }),
    alsoFailedChecks: failedChecks.filter((check) => check !== hostCheck),
    notRunChecks: notRunHostChecks(test),
    location: call?.location ?? failure?.location ?? test.location,
    screenshots: evidencePaths(events, test).map((path) => join(options.runFolder, path)),
    ...(call?.type === 'assertion.failed' && call.attachments !== undefined ? { attachments: call.attachments.map(({ name, path }) => ({ name, path: join(options.runFolder, path) })) } : {}),
    evidenceProblems: events.flatMap((event) => (event.type === 'evidence.failed' ? [event.message] : [])),
    cleanupFailures,
    evaluations: evaluationCardLines(test.evaluations ?? [], options.runFolder),
    diagnostics: diagnosticsCardLines(test.diagnostics ?? [], options.runFolder),
    ...(run === undefined ? {} : { rerun: formatRerunCommand(run, { file: test.file, line: test.location.line, row: record?.row, targets }) }),
  }
}

function fileCard(file: FileResult, problem: FileProblem, options: CardOptions): FailureCard {
  const run = rerunnable(options.record)
  const location = file.failure?.location
  return {
    title: file.file,
    file: file.file,
    fileProblem: problem,
    ...(file.failure === undefined ? {} : { failure: file.failure }),
    ...(location === undefined ? {} : { location }),
    alsoFailedChecks: [],
    notRunChecks: [],
    screenshots: [],
    evidenceProblems: [],
    cleanupFailures: [],
    evaluations: [],
    ...(run === undefined ? {} : { rerun: formatRerunCommand(run, { file: file.file }) }),
  }
}

// The start of a run the command line can run again, which a card's rerun command repeats; otherwise the card
// points to inspect alone.
function rerunnable(record: RunRecord): EventOfType<'run.started'> | undefined {
  const run = record.started
  return run !== undefined && canRerun(run) ? run : undefined
}

// The evidence events say what was captured; a folder without events still has the result's list.
function evidencePaths(events: TestEvent[], test: TestResult): string[] {
  const captured = events.flatMap((event) => (event.type === 'evidence.captured' ? [event.path] : []))
  return captured.length > 0 || events.length > 0 ? captured : test.evidence.map((evidence) => evidence.path)
}

// The test's own failure is authoritative; the event carrying the same failure adds the locator, the
// values and the wait. Without a failure on the test, its last failed call stands in.
function findFailingCall(events: TestEvent[], failure: Failure | undefined): FailingCall | undefined {
  const calls = events.filter(isFailingCall)
  if (failure === undefined) return calls.at(-1)
  return calls.findLast((call) => sameFailure(call.failure, failure))
}

function sameFailure(found: Failure, failure: Failure | undefined): boolean {
  return found.class === failure?.class && found.message === failure.message
}

function isFailingCall(event: TestEvent): event is FailingCall {
  return event.type === 'action.failed' || event.type === 'assertion.failed'
}

export type RecordedValues = { expected: TruncatedText; actual: TruncatedText; written: boolean }

/**
 * Both values of a failed assertion. A value check, the one assertion with no locator and no session, wrote its values as code, as
 * `'Receipt\n'` or `3`, so reports print them as written (`written`); text a look read is quoted.
 */
export function recordedValues(call: FailingCall | undefined): RecordedValues | undefined {
  if (call?.type !== 'assertion.failed' || call.expected === null || call.actual === null) return undefined
  return { expected: call.expected, actual: call.actual, written: call.locator === undefined && call.sessionId === undefined }
}

/**
 * Whether the failure's message only repeats the recorded values, as the message of a check that failed on
 * them does. Any other failure, such as a timeout that stopped the check, says something the values do not, and so
 * does a screenshot comparison's, which names the baseline's file, the ratio of pixels and how many may differ, a
 * request check's, which lists the closest requests sent, and an Android text check's whose text may be the view's
 * content description.
 */
function messageRepeatsValues(card: FailureCard): boolean {
  if (card.call?.type === 'assertion.failed' && ['toHaveScreenshot', 'toHaveSent', 'not.toHaveSent'].includes(card.call.matcher)) return false
  if (card.failure !== undefined && holdsOneLabelNote(card.failure.message)) return false
  return card.failure?.class === 'check_failed' && recordedValues(card.call) !== undefined
}

/**
 * The line a failure the test caught carries, when `details.rule` names R5 and its message does not (R5).
 *
 * @example caughtNote({ class: 'check_failed', message: 'Expected "$53".', details: { rule: 'R5' } }) // 'R5 failure-is-final: the test caught this failure. A caught failure still fails the test.'
 */
export function caughtNote(failure: Failure | undefined): string | undefined {
  if (failure?.details?.['rule'] !== 'R5' || ruleInMessage(failure.message) !== undefined) return undefined
  return `${ruleTitle('R5')}: the test caught this failure. A caught failure still fails the test.`
}

/** The message and optional fact about the compared texts a card prints beside a failing call. A caught failure's note ends the message. */
export function cardText(card: FailureCard): { readonly message?: string; readonly hint?: string } {
  const { failure, call } = card
  const near = failure?.class === 'not_found' ? describeNotFoundNear(call?.locator, failure.details) : undefined
  const values = recordedValues(call)
  const checked = failure?.class === 'check_failed' && call?.type === 'assertion.failed' && values !== undefined
  const hint = checked ? (secretHint(call.matcher, values.expected, values.actual) ?? (call.matcher === 'toHaveText' ? wholeTextHint(values.expected.text, values.actual.text, call.comparison) : undefined)) : undefined
  const message = [near ?? (failure === undefined || messageRepeatsValues(card) ? undefined : failure.message), caughtNote(failure)].filter((line) => line !== undefined).join('\n')
  return { ...(message === '' ? {} : { message }), ...(hint === undefined ? {} : { hint }) }
}

/**
 * The matcher or command that failed. A press, a select, a check, an uncheck and a scroll are written as the test
 * wrote them.
 */
export function callName(call: FailingCall): string {
  return call.type === 'assertion.failed' ? call.matcher : (describeWrittenAction(call) ?? call.command)
}

/** The locator the failing call used, unless its name already says it. */
export function callLocator(call: FailingCall): LocatorRecipe | undefined {
  return call.type === 'action.failed' && describeWrittenAction(call) !== undefined ? undefined : call.locator
}

/**
 * What the failing call's name leaves out: for an action, how its input reached the page when that was not the usual.
 *
 * @example callNotes(call) // ['clicked its label']
 */
export function callNotes(call: FailingCall): string[] {
  return call.type === 'action.failed' ? actionNotes(call) : []
}

// An action's limit is shown only when the call set its own timeout, since otherwise it is the run's budget. The call
// is named as the one that set it only when its value is the one the parent applied; a budget or the test's time left
// can have been shorter.
function callLimit(call: Extract<FailingCall, { type: 'action.failed' }>, duration: (milliseconds: number) => string): string {
  const { timeoutMs, callTimeoutMs } = call
  if (timeoutMs === undefined || callTimeoutMs === undefined) return ''
  if (timeoutMs === callTimeoutMs) return `, limit ${duration(timeoutMs)} set by the call`
  return `, limit ${duration(timeoutMs)}, shorter than the ${duration(callTimeoutMs)} the call asked for`
}

/**
 * How long the failing call waited and for what, with durations written by `duration`.
 *
 * @example describeWait(call, formatDuration) // '5s for toHaveText, looked 14 times, limit 5s'
 */
export function describeWait(call: FailingCall, duration: (milliseconds: number) => string): string {
  if (call.type === 'action.failed') return `${duration(call.durationMs)} for ${call.command}${callLimit(call, duration)}`
  const limit = call.timeoutMs === undefined ? '' : `, limit ${duration(call.timeoutMs)}`
  return `${duration(call.durationMs)} for ${call.matcher}, ${describeLooksCount(call.attempts, call.unanswered)}${limit}`
}
