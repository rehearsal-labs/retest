import type { Counts, LeasePart, RetestEvent, RunStatus, TestStatus } from '../protocol/events.ts'
import type { CleanupRecord, PreparationRecord } from '../protocol/execution.ts'
import type { Narrowed, RunResult } from '../protocol/result.ts'
import type { Variant } from '../protocol/variant.ts'
import { truncateText, type Failure, type FailureClass, type FailureDetail, type TruncatedText } from '../protocol/failures.ts'
import { formatLine } from '../protocol/location.ts'
import { countRawPassed, rawPassWords } from '../protocol/raw-access.ts'
import { countWarned } from '../protocol/warnings.ts'
import { countTests } from '../runner/outcome.ts'
import { describeLeaseParts } from '../runner/resources.ts'
import { listWords } from '../shared/list-words.ts'

/** How many characters of a recorded value a terminal report shows. `inspect --json` keeps them all. */
const shownValueLength = 300

const failureLabels: Record<FailureClass, string> = {
  check_failed: 'Check failed',
  host_check_failed: 'Host check failed',
  not_found: 'Not found',
  ambiguous: 'Ambiguous',
  not_actionable: 'Not actionable',
  timeout: 'Timed out',
  session_lost: 'Browser lost',
  outcome_unknown: 'Outcome unknown',
  setup_failed: 'Setup failed',
  cleanup_failed: 'Cleanup failed',
  collection_failed: 'Collection failed',
  test_error: 'Test error',
  no_assertions: 'No assertions',
  not_awaited: 'Not awaited',
  concurrent_commands: 'Two commands at once',
  unsupported: 'Unsupported',
  usage: 'Usage error',
  interrupted: 'Interrupted',
  reporting_failed: 'Reporting failed',
  evaluation_failed: 'AI check failed',
  evaluation_inconclusive: 'AI check undecided',
  evaluation_error: 'AI check error',
  evidence_incomplete: 'Evidence incomplete',
}

/**
 * A failure's label, by its class. Two failures have their own: an app server that is gone, which keeps a browser's
 * class, and a strict run's failure for its warned tests, which keeps the class of a test with no check.
 */
export function failureLabel(failure: FailureClass | Pick<Failure, 'class' | 'details'>): string {
  if (typeof failure === 'string') return failureLabels[failure]
  if (failure.class === 'session_lost' && failure.details?.['server'] !== undefined) return 'Server lost'
  return failure.class === 'no_assertions' && failure.details?.['warned'] !== undefined ? 'Warning in a strict run' : failureLabels[failure.class]
}

const statusLabels: Record<TestStatus, string> = {
  passed: 'Passed',
  failed: 'Failed',
  error: 'Error',
  not_run: 'Not run',
  inconclusive: 'Inconclusive',
  skipped: 'Skipped',
  unsteady: 'Unsteady',
}

/** @example statusLabel('not_run') // 'Not run' */
export function statusLabel(status: TestStatus): string {
  return statusLabels[status]
}

/**
 * A duration as a person reads it.
 *
 * @example formatDuration(812) // '812 ms'
 * @example formatDuration(5600) // '5.6s'
 */
export function formatDuration(milliseconds: number): string {
  const rounded = Math.round(milliseconds)
  if (rounded < 1000) return `${rounded} ms`
  if (rounded < 60_000) return `${trimZero((rounded / 1000).toFixed(1))}s`
  const minutes = Math.floor(rounded / 60_000)
  const seconds = Math.round((rounded % 60_000) / 1000)
  return `${minutes}m ${seconds}s`
}

function trimZero(text: string): string {
  return text.endsWith('.0') ? text.slice(0, -2) : text
}

/** @example plural(2, 'test') // '2 tests' */
export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

/** Tests and setups counted apart, as `retest list` and a run's file lines say them. @example testsAndSetups([{ setup: true }, {}]) // '1 test and 1 setup' */
export function testsAndSetups(tests: readonly { readonly setup?: boolean }[]): string {
  const setups = tests.filter((test) => test.setup === true).length
  if (setups === 0) return plural(tests.length, 'test')
  return setups === tests.length ? plural(setups, 'setup') : `${plural(tests.length - setups, 'test')} and ${plural(setups, 'setup')}`
}

/** How many looks a check sent, and how many got no answer when any did. */
export const describeLooksCount = (attempts: number, unanswered = 0): string => `looked ${plural(attempts, 'time')}${unanswered > 0 ? `, ${unanswered} gave no answer` : ''}`

/** How many of the passed tests are counted apart: those with a warning, and those with raw access and no warning. */
export type PassedApart = { readonly warned?: number; readonly raw?: number }

/**
 * The non-zero counts, worst first. Of the passed tests, those with a warning and those with raw access are counted apart
 * from the clean passes.
 *
 * @example countParts({ passed: 2, failed: 1, error: 0, notRun: 0, inconclusive: 0 }) // ['1 failed', '2 passed']
 * @example countParts({ passed: 5, failed: 0, error: 0, notRun: 0, inconclusive: 0 }, { warned: 1, raw: 1 }) // ['3 passed', '1 passed with a warning', '1 passed with raw access']
 */
export function countParts(counts: Counts, apart: PassedApart = {}): string[] {
  const warned = apart.warned ?? 0
  const raw = apart.raw ?? 0
  const parts: [number, string][] = [
    [counts.failed, 'failed'],
    [counts.error, counts.error === 1 ? 'error' : 'errors'],
    [counts.inconclusive, 'inconclusive'],
    [counts.unsteady ?? 0, 'unsteady'],
    [counts.passed - warned - raw, 'passed'],
    [warned, 'passed with a warning'],
    [raw, rawPassWords],
    [counts.notRun, 'not run'],
    [counts.skipped ?? 0, 'skipped'],
  ]
  return parts.filter(([count]) => count > 0).map(([count, label]) => `${count} ${label}`)
}

/** @example describeStart({ retry: 1 }) // 'started retry 1' */
export function describeStart(event: { retry?: number | undefined }): string {
  return event.retry === undefined ? 'started' : `started retry ${event.retry}`
}

type CountGroup = { readonly counts: Counts; readonly apart: PassedApart; readonly total: number }

/** The run's tests and its setups, counted apart. `result.counts` counts them together. */
export function splitCounts(result: Pick<RunResult, 'files'>): { readonly tests: CountGroup; readonly setups: CountGroup } {
  const group = (setup: boolean): CountGroup => {
    const files = result.files.map((file) => ({ ...file, tests: file.tests.filter((test) => (test.setup === true) === setup) }))
    const tests = files.flatMap((file) => file.tests)
    const counts = countTests(files)
    return { counts, apart: { warned: countWarned(tests), raw: countRawPassed(tests) }, total: totalTests(counts) }
  }
  return { tests: group(false), setups: group(true) }
}

/**
 * The summary's Tests row, the Unsteady row apart from it when a test passed only on a retry, and the Setups row when
 * the run has setups, whether they ran or not, as the terminal, the HTML report and the GitHub summary give them.
 * `across` follows the tests' counts, such as ' across 2 targets'.
 *
 * @example testsRows(result, '') // [['Tests', '5 passed'], ['Setups', '1 passed']]
 */
export function testsRows(result: Pick<RunResult, 'files'>, across: string): [string, string][] {
  const { tests, setups } = splitCounts(result)
  const unsteady = tests.counts.unsteady ?? 0
  const counted = countParts({ ...tests.counts, unsteady: 0 }, tests.apart).join(' · ') || (unsteady > 0 ? '0 passed' : 'none')
  const rows: [string, string][] = [['Tests', `${counted}${across}`]]
  if (unsteady > 0) rows.push(['Unsteady', `${plural(unsteady, 'test')} did not pass at first, then passed on a retry`])
  if (setups.total > 0) rows.push(['Setups', countParts(setups.counts, setups.apart).join(' · ')])
  return rows
}

/** What a reader must know about how the run ended besides its exit code: that it checked less than its files hold. */
export function runNotes(result: { status: RunStatus; complete: boolean; narrowed?: Narrowed | undefined }): string[] {
  return [
    ...(result.status === 'interrupted' ? ['interrupted'] : []),
    ...(result.complete ? [] : ['incomplete']),
    ...(result.narrowed === undefined ? [] : ['narrowed by test.only']),
  ]
}

/** The flags of a run that let it write baselines, as `run.started` records them. */
export type BaselineFlags = { readonly updateScreenshots?: true; readonly updateSnapshots?: true }

/**
 * How many screenshot and ARIA baselines a run wrote, and the flag that wrote them, as reports say it, so a run that
 * wrote them never reads as an ordinary pass: its checks compared nothing with what they wrote.
 *
 * @example describeBaselinesWritten(2, { updateSnapshots: true }) // '2 written by --update-snapshots'
 */
export function describeBaselinesWritten(count: number, flags: BaselineFlags = {}): string {
  const named = [...(flags.updateScreenshots === true ? ['--update-screenshots'] : []), ...(flags.updateSnapshots === true ? ['--update-snapshots'] : [])]
  return `${count} written by ${named.length === 0 ? '--update-screenshots or --update-snapshots' : named.join(' and ')}`
}

/**
 * How many checks passed on a locator that matched no element in their test, as reports say it: such a pass cannot tell
 * an element the page never showed from a locator that finds nothing, as a misspelt one does.
 *
 * @example describeNeverMatched(1) // '1 check passed with a locator that matched nothing in its test'
 */
export function describeNeverMatched(count: number): string {
  return count === 1 ? '1 check passed with a locator that matched nothing in its test' : `${count} checks passed with a locator that matched nothing in their test`
}

export function totalTests(counts: Counts): number {
  return counts.passed + counts.failed + counts.error + counts.notRun + counts.inconclusive + (counts.skipped ?? 0) + (counts.unsteady ?? 0)
}

/**
 * How `test.only` narrowed a run, as the warning a report prints.
 *
 * @example describeNarrowed({ only: [{ file: 'a.retest.ts', line: 12, column: 1 }], kept: 2, collected: 14 }) // 'test.only at a.retest.ts:12 keeps 2 of 14 tests, so the run checks less than the suite.'
 */
export function describeNarrowed(narrowed: Narrowed): string {
  const places = listWords(narrowed.only.map((location) => formatLine(location)), 'and')
  return `test.only at ${places} keeps ${narrowed.kept} of ${plural(narrowed.collected, 'test')}, so the run checks less than the suite.`
}

/**
 * The locks an attempt took, and how long it waited for them.
 *
 * @example describeLocks({ locks: ['inbox'], waitedMs: 2100 }) // 'holds lock inbox, after waiting 2.1s'
 */
export function describeLocks(event: { locks: readonly string[]; waitedMs: number }): string {
  const held = `holds ${event.locks.length === 1 ? 'lock' : 'locks'} ${listWords(event.locks, 'and')}`
  return event.waitedMs === 0 ? held : `${held}, after waiting ${formatDuration(event.waitedMs)}`
}

/**
 * A test's read of an inbox: the message it was given, by its subject as the test read it, or that it was given none,
 * and how many looks it took.
 *
 * @example describeInboxRead({ inbox: 'owner', subject: 'Your code is {{code}}', looks: 3 }) // 'inbox owner gave "Your code is {{code}}" after 3 looks'
 */
export function describeInboxRead(event: { inbox: string; subject?: string | undefined; looks: number }): string {
  const given = event.subject === undefined ? 'gave no message' : `gave ${JSON.stringify(event.subject)}`
  return `inbox ${event.inbox} ${given}${event.looks === 0 ? '' : ` after ${plural(event.looks, 'look')}`}`
}

/**
 * A download a page made: the name the browser suggested, where it began when not in the app's page, and its size once
 * saved, that Retest removed it for holding a secret, how much of it arrived when the browser stopped it, or that it was
 * still on its way when its test ended.
 *
 * @example describeDownload({ suggestedFilename: 'tasks.csv', state: 'completed', size: 35 }) // 'download tasks.csv, 35 bytes'
 */
export function describeDownload(event: {
  suggestedFilename: string
  startedIn?: 'popup' | 'other' | undefined
  state: 'completed' | 'withheld' | 'canceled' | 'unfinished'
  size?: number | undefined
  receivedBytes?: number | undefined
  totalBytes?: number | undefined
}): string {
  const started = event.startedIn === undefined ? '' : event.startedIn === 'popup' ? ' from a page it opened' : ' from another page'
  const name = `download ${printable(event.suggestedFilename)}${started}`
  // A browser that says nothing of the bytes that arrived, as Firefox does, leaves the count out.
  const received = event.receivedBytes
  const arrived = received === undefined ? undefined : event.totalBytes === undefined || event.totalBytes === 0 ? plural(received, 'byte') : `${received} of ${plural(event.totalBytes, 'byte')}`
  switch (event.state) {
    case 'completed':
      return `${name}, ${plural(event.size ?? 0, 'byte')}`
    case 'withheld':
      return `${name} not kept: it held a secret`
    case 'canceled':
      return arrived === undefined ? `${name} stopped` : `${name} stopped after ${arrived}`
    case 'unfinished':
      return arrived === undefined ? `${name} unfinished when the test ended` : `${name} unfinished when the test ended, ${arrived}`
  }
}

/**
 * The desktop, devices and data folders an attempt took, and how long it waited for them.
 *
 * @example describeResources({ resources: [{ kind: 'desktop', name: 'macos', apps: ['mac'] }], waitedMs: 0, variant: { mac: 'macos' } }) // 'holds the desktop of mac=macos'
 */
export function describeResources(event: { resources: readonly LeasePart[]; waitedMs: number; variant?: Variant | undefined }): string {
  const held = `holds ${describeLeaseParts(event.resources, event.variant)}`
  return event.waitedMs === 0 ? held : `${held}, after waiting ${formatDuration(event.waitedMs)}`
}

/**
 * Who held what an attempt waited for: the tests of its own run, and how many parts another run held.
 *
 * @example describeHolders({ heldBy: ['tests/a.retest.ts > first'] }) // 'held by tests/a.retest.ts > first'
 */
export function describeHolders(event: { heldBy?: readonly string[] | undefined; heldElsewhere?: number | undefined }): string | undefined {
  const named = event.heldBy === undefined || event.heldBy.length === 0 ? [] : [listWords(event.heldBy, 'and')]
  const elsewhere = event.heldElsewhere === undefined ? [] : ['another run in this process']
  return named.length + elsewhere.length === 0 ? undefined : `held by ${[...named, ...elsewhere].join(' and ')}`
}

/**
 * A lease the runner ended, because a part of it did not come free in time.
 *
 * @example describeLeaseExpired({ held: [{ kind: 'desktop', name: 'macos', apps: ['mac'] }] }) // 'lease expired: the desktop of mac did not come free within the cleanup budget'
 */
export function describeLeaseExpired(event: { held: readonly LeasePart[]; variant?: Variant | undefined }): string {
  return `lease expired: ${describeLeaseParts(event.held, event.variant)} did not come free within the cleanup budget`
}

/**
 * The sessions an attempt reserved for its owner, and how long it waited for them.
 *
 * @example describeSessions({ owner: 'agent-1', sessions: 2, waitedMs: 1500 }) // 'holds 2 sessions of agent-1, after waiting 1.5s'
 */
export function describeSessions(event: { owner: string; sessions: number; waitedMs: number }): string {
  const held = `holds ${plural(event.sessions, 'session')} of ${event.owner}`
  return event.waitedMs === 0 ? held : `${held}, after waiting ${formatDuration(event.waitedMs)}`
}

/**
 * The sessions an attempt gave back, and when.
 *
 * @example describeSessionsReleased({ owner: 'agent-1', sessions: 2, after: 'browser_closed' }) // 'gave back 2 sessions of agent-1 once their browser closed, since their contexts could not be closed'
 */
export function describeSessionsReleased(event: { owner: string; sessions: number; after: 'contexts_closed' | 'browser_closed' | 'run_ended' }): string {
  const given = `gave back ${plural(event.sessions, 'session')} of ${event.owner}`
  if (event.after === 'run_ended') return `${given} as the run ended, since neither their contexts nor their app could be confirmed closed`
  return event.after === 'contexts_closed' ? `${given} once their contexts closed` : `${given} once their browser closed, since their contexts could not be closed`
}

/**
 * A host's preparation of an attempt, as one line.
 *
 * @example describePreparation({ key: 'a.retest.ts', outcome: 'prepared', recipe: 'tasks@3', apps: ['web'], backendData: 'prepared', durationMs: 120 }) // 'prepared by the host for a.retest.ts: tasks@3'
 */
export function describePreparation(record: PreparationRecord): string {
  const subject = `by the host for ${record.key}`
  switch (record.outcome) {
    case 'prepared':
      return `prepared ${subject}: ${record.recipe ?? 'nothing to prepare'}${record.seed === undefined ? '' : `, seed ${record.seed}`}`
    case 'not_run':
      return `preparation ${subject} not run`
    default:
      return `preparation ${subject} ${record.outcome === 'uncertain' ? 'could not be confirmed' : record.outcome}${record.reason === undefined ? '' : `: ${record.reason}`}`
  }
}

/**
 * A host's cleanup of an attempt, as one line.
 *
 * @example describeCleanup({ key: 'a.retest.ts', outcome: 'done', durationMs: 40 }) // 'cleaned up by the host for a.retest.ts'
 */
export function describeCleanup(record: CleanupRecord): string {
  if (record.outcome === 'done') return `cleaned up by the host for ${record.key}`
  return `cleanup by the host for ${record.key} ${record.outcome === 'timed_out' ? 'did not finish' : 'failed'}${record.reason === undefined ? '' : `: ${record.reason}`}`
}

/** A line of a recorded value as a terminal prints it in a diff, cut as `quoteRecorded` cuts a value. */
export function shownLine(text: string): string {
  const shown = truncateText(text, shownValueLength)
  return shown.truncated ? `${shown.text}…` : text
}

/**
 * A recorded value in quotes, with escapes, cut for a terminal, or as it was written when `written` says a value check
 * wrote it as code already. The note gives the recorded length when any part of it is missing.
 *
 * @example quoteRecorded({ text: 'Saving…', truncated: false, length: 7 }) // '"Saving…"'
 */
export function quoteRecorded(value: TruncatedText, written = false): string {
  const shown = truncateText(value.text, shownValueLength)
  const quoted = printable(written ? shown.text : JSON.stringify(shown.text))
  if (!shown.truncated && !value.truncated) return quoted
  return `${quoted}… (${shown.text.length} of ${value.length} characters)`
}

// JSON escapes the first 32 control characters; DEL and the C1 range, such as U+009B, can still start a terminal escape.
const controlCharacters = /[\u0000-\u001f\u007f-\u009f]/g

/**
 * Text a page or a test file wrote, with every control character written as its escape, so it cannot move the
 * cursor or change colours in a terminal.
 *
 * @example printable('Saved\u001b[2J') // 'Saved\\u001b[2J'
 */
export function printable(text: string): string {
  return text.replace(controlCharacters, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/**
 * A page as reports name it: its address, after its title when it has one. A title is the page's own text, so it is
 * quoted and escaped, and it never stands in for the address.
 *
 * @example describePage('http://127.0.0.1:4173/cart', 'Your cart') // '"Your cart" at http://127.0.0.1:4173/cart'
 */
export function describePage(url: string, title?: string): string {
  const address = printable(url)
  return title === undefined || title === '' ? address : `${quoteRecorded(truncateText(title))} at ${address}`
}

/**
 * A failure message as the lines a report prints. A message may quote page text, so each line is printable.
 *
 * @example messageLines('Expected "Saved".\nLooked 3 times.') // ['Expected "Saved".', 'Looked 3 times.']
 */
export function messageLines(message: string): string[] {
  return message.split('\n').map(printable)
}

/** A message flattened onto one printable line. */
export function singleLine(message: string): string {
  return messageLines(message).map((line) => line.trim()).filter((line) => line !== '').join(' ')
}

/** A failure detail as text. Text is quoted, so page text cannot pass for Retest's own words. */
export function formatDetail(value: FailureDetail): string {
  if (typeof value === 'string') return quoteRecorded(truncateText(value))
  if (value === null || typeof value !== 'object') return String(value)
  return quoteRecorded(value)
}

/**
 * A test's name inside its `test.describe` blocks, outermost first.
 *
 * @example titleWithin('archives a task', ['archive']) // 'archive › archives a task'
 */
export function titleWithin(name: string, describePath: readonly string[] = []): string {
  return [...describePath, name].join(' › ')
}

/** A test as a heading. Commands use the ASCII `>` of the test id instead. */
export function testTitle(file: string, name: string, describePath?: readonly string[]): string {
  return `${file} › ${titleWithin(name, describePath)}`
}

/** A test's name inside its `test.describe` blocks, with its repeat and its variant when present. */
export function testLabel(test: { readonly name: string; readonly describePath?: readonly string[] | undefined; readonly repeat?: number | undefined }, variant?: string): string {
  const repeat = test.repeat === undefined ? '' : ` (repeat ${test.repeat})`
  return `${titleWithin(test.name, test.describePath)}${repeat}${variant === undefined ? '' : ` [${variant}]`}`
}

type AppEvent = Extract<RetestEvent, { type: 'app.started' | 'app.reused' | 'app.failed' }>
type StateEvent = Extract<RetestEvent, { type: 'state.saved' | 'state.restored' }>

/**
 * What happened to an app's server, in one line.
 *
 * @example describeAppEvent(started) // 'started, http://localhost:3000 answered after 2.1s'
 */
export function describeAppEvent(event: AppEvent): string {
  switch (event.type) {
    case 'app.started':
      return describeStarted(event.ready, event.durationMs)
    case 'app.reused':
      return describeRunning(event.ready)
    case 'app.failed':
      return event.failure.message.split('\n')[0] ?? ''
  }
}

/** @example describeStarted('http://localhost:3000', 2100) // 'started, http://localhost:3000 answered after 2.1s' */
export function describeStarted(ready: string, durationMs: number): string {
  return `started, ${ready} answered after ${formatDuration(durationMs)}`
}

/** @example describeRunning('http://localhost:3000') // 'already running, http://localhost:3000 answered' */
export function describeRunning(ready: string): string {
  return `already running, ${ready} answered`
}

/**
 * A sign-in state saved or restored, by name and never by contents.
 *
 * @example describeStateEvent(saved) // 'saved state signed-in for web'
 */
export function describeStateEvent(event: StateEvent): string {
  return `${event.type === 'state.saved' ? 'saved' : 'restored'} state ${event.state} for ${event.app}`
}

/**
 * A setup the run took from a file it was not given, and the files it ran for.
 *
 * @example describeBorrowedSetup('signed-in', 'tests/sign-in.retest.ts', ['tests/archive.retest.ts']) // 'ran setup signed-in from tests/sign-in.retest.ts for tests/archive.retest.ts'
 */
export function describeBorrowedSetup(name: string, file: string, dependents: readonly string[]): string {
  return `ran setup ${name} from ${file} for ${listWords(dependents, 'and')}`
}
