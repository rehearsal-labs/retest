import type { ConsoleCapture, ConsoleRecord, DiagnosticLine, DiagnosticRecord, DiagnosticsSummary, NetworkCapture, RuntimeErrorRecord } from '../protocol/diagnostics.ts'
import type { RetestEvent } from '../protocol/events.ts'
import type { Failure, TruncatedText } from '../protocol/failures.ts'
import type { LocatorRecipe, LocatorStep, TextMatch } from '../protocol/locator.ts'
import type { RunResult, TestResult } from '../protocol/result.ts'
import type { Schema } from '../protocol/schema.ts'
import type { EventOfType, TestEvent } from './run-record.ts'
import { mapRecordText, readArtifact } from '../diagnostics/artifact.ts'
import { evaluationWarnings } from '../evaluation/report.ts'
import { describeLocator } from '../protocol/locator.ts'
import { isRuleId, ruleInMessage, ruleTitle } from '../protocol/rules.ts'
import { testWarning } from '../protocol/warnings.ts'
import { s } from '../protocol/schema.ts'
import { printable, quoteRecorded, titleWithin } from './format.ts'
import { recordEvents } from './run-record.ts'

/*
 * The short trace: what a coding agent reads after a test fails, on one screen whatever the test did.
 *
 *   FAIL pays for a cart                     tests/checkout.retest.ts:42   0:07
 *     3 earlier steps left out
 *     step 4   fill in the payment           passed
 *     step 5   close the cookie banner       passed
 *     step 6   pay                           passed
 *     step 7   see the paid order            failed after 5.0s
 *              expect testId "notice" toHaveText
 *              expected: /^Order #\d+ is paid\.$/
 *              saw: "Card declined"
 *     console  1 error   Payment failed: POST /orders answered 500: Something went
 *                        wrong. (checkout.js:57)
 *     network  POST /orders 500
 *     rule     none
 *     screen   kept open as session s1       next: look s1
 *
 * `shortTrace` reads it from a finished run's result and events, and the diagnostics files its run folder holds; it
 * never asks a page anything. `traceLines` words it. The data travels between the session holder and a door as it is,
 * and both doors print the same words for it.
 *
 * Where each part comes from:
 * - The first line: the first test that did not pass, its file and the line of the call that failed (the test's own
 *   line when no call did), and how long it ran.
 * - The steps: the test's own `test.step`s by name, and every action or check outside a step, in order. The last few
 *   up to the one that failed are shown, with a count of those left out.
 * - Under the failed step: the call that failed, as written short, then what the check expected and saw, as the
 *   matcher recorded them; or the failure's own words.
 * - `console`: the errors the page's own code wrote and the errors it never handled, the first by its text and place.
 * - `network`: each request that got an HTTP error or failed on its way, by method, path and status. Addresses are as
 *   the diagnostics file keeps them: no query, no token, every secret's value replaced.
 * - `rule`: the id of the rule that refused the step, from the failure's `details.rule`, or none.
 * - `warning`: a warning a test carries in its result, today an advisory AI check that did not pass. R2's warning (a
 *   test that proved nothing) is printed on this line too once step 2 writes it where these come from; it goes after
 *   `rule` and before `screen`. A test with R2's warning passes, so `retest run --keep` prints the run's report for it,
 *   with the warning; `traceSubject` is the one place to change if such a test should get the trace instead.
 * - `screen`: where the kept screen is and the call that looks at it, named as a call so it reads the same from the
 *   command line and over MCP, or why no screen was kept.
 */

/** The longest line the trace prints, in characters: under the 80 columns of a terminal. */
export const traceWidth = 79

/** The most lines the trace prints, so it fits on a terminal of 24 lines. */
export const traceHeight = 22

/** How a step of the trace ended: an action that was done, a check or a step that passed, one that failed, or one that never finished. */
export type TraceOutcome = 'done' | 'passed' | 'failed' | 'unfinished'

/** One step of the test as the trace lists it: a `test.step` by its name, or an action or a check outside any step. */
export type TraceStep = { label: string; outcome: TraceOutcome; durationMs: number }

/**
 * What failed: the call that failed, as written short, when the test made one; what a check expected and what it saw,
 * as the matcher recorded them, when it recorded both; and otherwise the failure's own words.
 */
export type TraceFailure = { call?: string; expected?: string; saw?: string; problem?: string }

/** The first console error: its text, and where the page says it came from, as a file name and a line. */
export type TraceConsoleError = { text: string; place?: string }

/** The page's console errors, or why none were captured. `partial` says what a capture that lost some missed. */
export type TraceConsole =
  | { state: 'captured'; errors: number; first?: TraceConsoleError; partial?: string }
  | { state: 'not-captured'; reason: string }

/** A request that failed: its method and path, and the HTTP status it got or how it failed. `route` marks an answer the test made up. */
export type TraceRequest = { method: string; path: string; status?: number; failed?: string; route?: true }

/** The requests that failed, the first of them, and how many in all; or why none were captured. */
export type TraceNetwork =
  | { state: 'captured'; failed: TraceRequest[]; count: number; partial?: string }
  | { state: 'not-captured'; reason: string }

/**
 * The short trace of one test that did not pass. `failedStep` is the index of the step that failed in `steps`, or null
 * when none did, as when the test failed before its first step or after its last. `otherTests` counts the run's other
 * tests that did not pass.
 */
export type ShortTrace = {
  /** How the test ended: it failed, ended in an error or could not be decided, or it passed with a warning (`warned`). */
  status: 'failed' | 'error' | 'inconclusive' | 'warned'
  title: string
  file: string
  line: number
  durationMs: number
  steps: TraceStep[]
  failedStep: number | null
  failure: TraceFailure
  console: TraceConsole
  network: TraceNetwork
  rule: string | null
  warnings: string[]
  otherTests: number
}

/** Where the test's screen is: kept open as a session of the session holder, or not kept, and why. */
export type TraceScreen = { kind: 'kept'; session: string } | { kind: 'not-kept'; reason: string }

const traceStepSchema: Schema<TraceStep> = s.object({ label: s.string(), outcome: s.enum(['done', 'passed', 'failed', 'unfinished']), durationMs: s.number({ min: 0 }) })
const traceFailureSchema: Schema<TraceFailure> = s.object({ call: s.optional(s.string()), expected: s.optional(s.string()), saw: s.optional(s.string()), problem: s.optional(s.string()) })
const traceConsoleSchema: Schema<TraceConsole> = s.discriminatedUnion('state', [
  s.object({ state: s.literal('captured'), errors: s.number({ integer: true, min: 0 }), first: s.optional(s.object({ text: s.string(), place: s.optional(s.string()) })), partial: s.optional(s.string()) }),
  s.object({ state: s.literal('not-captured'), reason: s.string() }),
])
const traceRequestSchema: Schema<TraceRequest> = s.object({ method: s.string(), path: s.string(), status: s.optional(s.number({ integer: true, min: 0 })), failed: s.optional(s.string()), route: s.optional(s.literal(true)) })
const traceNetworkSchema: Schema<TraceNetwork> = s.discriminatedUnion('state', [
  s.object({ state: s.literal('captured'), failed: s.array(traceRequestSchema), count: s.number({ integer: true, min: 0 }), partial: s.optional(s.string()) }),
  s.object({ state: s.literal('not-captured'), reason: s.string() }),
])

/** The short trace as it travels between the session holder and a door. */
export const shortTraceSchema: Schema<ShortTrace> = s.object({
  status: s.enum(['failed', 'error', 'inconclusive', 'warned']),
  title: s.string(),
  file: s.string(),
  line: s.number({ integer: true, min: 1 }),
  durationMs: s.number({ min: 0 }),
  steps: s.array(traceStepSchema),
  failedStep: s.nullable(s.number({ integer: true, min: 0 })),
  failure: traceFailureSchema,
  console: traceConsoleSchema,
  network: traceNetworkSchema,
  rule: s.nullable(s.string()),
  warnings: s.array(s.string()),
  otherTests: s.number({ integer: true, min: 0 }),
})

export const traceScreenSchema: Schema<TraceScreen> = s.discriminatedUnion('kind', [
  s.object({ kind: s.literal('kept'), session: s.string() }),
  s.object({ kind: s.literal('not-kept'), reason: s.string() }),
])

/** A finished run as the trace reads it: its result and its events, and the run folder its diagnostics files are in. */
export type TracedRun = { readonly result: RunResult; readonly events: readonly RetestEvent[]; readonly runFolder: string }

// How many failed requests the trace keeps; the run folder keeps them all.
const keptRequests = 10

/**
 * The short trace of a finished run: of its first test that did not pass; when every test passed, of its first test
 * that passed with a warning, so such a test never reads as a clean pass; or undefined when every test passed cleanly.
 *
 * @example shortTrace({ result, events, runFolder })?.failure.saw // '"Card declined"'
 */
export function shortTrace(run: TracedRun): ShortTrace | undefined {
  const tests = run.result.files.flatMap((file) => file.tests)
  const failed = tests.find(traceSubject)
  const warned = failed === undefined ? tests.find((test) => testWarning(test) !== undefined) : undefined
  const test = failed ?? warned
  if (test === undefined) return undefined
  const warning = testWarning(test)
  const status = test.status === 'failed' || test.status === 'error' || test.status === 'inconclusive' ? test.status : warning === undefined ? undefined : 'warned'
  if (status === undefined) return undefined
  const events = attemptEvents(run.events, test)
  const call = failingCall(events, test.failure)
  const { listed: steps, tops } = stepsOf(events)
  const location = call?.location ?? test.failure?.location ?? test.location
  const rule = status === 'warned' ? (warning === undefined ? undefined : printable(warning.rule)) : (ruleOf(test.failure) ?? ruleOf(call?.failure))
  const diagnostics = readDiagnostics(run.runFolder, test.diagnostics ?? [])
  return {
    status,
    title: printable(titleWithin(test.name, test.describePath)),
    file: location.file,
    line: location.line,
    durationMs: test.durationMs,
    steps: steps.map(({ step }) => step),
    failedStep: failedStepOf(steps, tops, call),
    failure: status === 'warned' ? {} : failureOf(call, test.failure),
    console: consoleOf(diagnostics),
    network: networkOf(diagnostics),
    rule: rule ?? null,
    warnings: [...(status === 'warned' && warning !== undefined ? [warningSentence(warning)] : []), ...evaluationWarnings(test)].map(printable),
    otherTests: tests.filter((other) => other !== test && traceSubject(other)).length,
  }
}

// A test's warning as one sentence the trace's warning line can hold: its rule, why, and what to do, read from its own
// words ("Warning: R2 must-check", the reason, the advice).
function warningSentence(warning: { readonly message: string }): string {
  const [head = '', ...rest] = warning.message.split('\n')
  const rule = head.replace(/^Warning:\s*/, '')
  return rest.length === 0 ? rule : `${rule}: ${rest.join(' ')}`
}

/** Whether a test is one the trace is about: one that failed, ended in an error, or could not be decided. */
export function traceSubject(test: TestResult): boolean {
  return test.status === 'failed' || test.status === 'error' || test.status === 'inconclusive'
}

/**
 * The trace as the lines a terminal shows, each shorter than `traceWidth`, at most `traceHeight` of them.
 *
 * @example traceLines(trace, { kind: 'kept', session: 's1' }).at(-1) // '  screen   kept open as session s1       next: look s1'
 */
export function traceLines(trace: ShortTrace, screen: TraceScreen): string[] {
  return [
    ...headLines(trace),
    ...stepLines(trace),
    ...consoleLines(trace.console),
    ...networkLines(trace.network),
    labelled('rule', trace.rule === null ? 'none' : isRuleId(trace.rule) ? ruleTitle(trace.rule) : trace.rule),
    ...warningLines(trace.warnings),
    ...(trace.otherTests === 0 ? [] : [labelled('others', `${trace.otherTests} more ${trace.otherTests === 1 ? 'test' : 'tests'} did not pass`)]),
    ...screenLines(screen),
  ]
}

/**
 * The console and network lines of the short trace for one test, read from its diagnostics in the run folder at
 * `directory`, worded and cut as `traceLines` prints them. Each text that came from the page passes through `redact`
 * before it is cut into lines, so a value split by the cut is still found whole.
 *
 * @example traceDiagnosticsLines(runFolder, test.diagnostics ?? [], redact)[0] // '  console  1 error   Payment failed: …'
 */
export function traceDiagnosticsLines(directory: string, summaries: readonly DiagnosticsSummary[], redact: (text: string) => string): string[] {
  const read = readDiagnostics(directory, summaries)
  const diagnostics = { ...read, records: read.records.map((record) => mapRecordText(record, redact)) }
  return [...consoleLines(consoleOf(diagnostics)), ...networkLines(networkOf(diagnostics))]
}

// The trace's layout: two spaces, a label of nine, then the content; a step's label column is thirty wide.
const indent = '  '
const labelWidth = 9
const content = indent.length + labelWidth
const under = ' '.repeat(content)
const stepColumn = 30
const shownSteps = 4

function headLines(trace: ShortTrace): string[] {
  const word = trace.status === 'failed' ? 'FAIL' : trace.status === 'error' ? 'ERROR' : trace.status === 'warned' ? 'WARNING' : 'INCONCLUSIVE'
  const head = `${word} ${trace.title}`
  const where = `${trace.file}:${trace.line}`
  const right = `${where}   ${clock(trace.durationMs)}`
  const line = columns(head, right, 41, traceWidth)
  if (line !== undefined) return [line]
  return [cut(head, traceWidth), `${indent}at ${cutStart(where, traceWidth - indent.length - 3 - 3 - clock(trace.durationMs).length)}   ${clock(trace.durationMs)}`]
}

function stepLines(trace: ShortTrace): string[] {
  const { steps, failedStep } = trace
  const end = failedStep === null ? steps.length : failedStep + 1
  const start = Math.max(0, end - shownSteps)
  const lines: string[] = []
  if (start > 0) lines.push(`${indent}${start} earlier ${start === 1 ? 'step' : 'steps'} left out`)
  for (let index = start; index < end; index += 1) {
    const step = steps[index]
    if (step !== undefined) lines.push(stepLine(index + 1, step))
  }
  const failedLabel = failedStep === null ? undefined : steps[failedStep]?.label
  const details = failureDetails(trace.failure, failedLabel)
  if (failedStep === null) {
    const [first, ...rest] = details
    if (first !== undefined) lines.push(labelled('failure', first.trimStart()), ...rest)
  } else {
    lines.push(...details)
  }
  const later = steps.slice(end)
  if (later.length > 0) {
    const failed = later.filter((step) => step.outcome === 'failed').length
    const noun = later.length === 1 ? 'later step' : 'later steps'
    lines.push(`${indent}${later.length} ${noun} left out${failed === 0 ? '' : `, ${failed} failed`}`)
  }
  return lines
}

function stepLine(number: number, step: TraceStep): string {
  const label = `${indent}step ${number}`.padEnd(content)
  const outcome = step.outcome === 'failed' ? `failed after ${seconds(step.durationMs)}` : step.outcome === 'unfinished' ? 'did not finish' : step.outcome
  const room = traceWidth - content
  return `${label}${columns(step.label, outcome, stepColumn, room) ?? `${cut(step.label, room - outcome.length - 2)}  ${outcome}`}`
}

// Under the failed step: the call, when the step's own label does not already say it, then the values or the words. At
// most four lines.
function failureDetails(failure: TraceFailure, stepLabel: string | undefined): string[] {
  const room = traceWidth - content
  const lines: string[] = []
  if (failure.call !== undefined && failure.call !== stepLabel) lines.push(cut(failure.call, room))
  if (failure.expected !== undefined) lines.push(cut(`expected: ${failure.expected}`, room))
  if (failure.saw !== undefined) lines.push(...wrap(`saw: ${failure.saw}`, room, room, 4 - lines.length))
  if (failure.problem !== undefined) lines.push(...wrap(failure.problem, room, room, Math.max(1, 4 - lines.length)))
  return lines.slice(0, 4).map((line) => `${under}${line}`)
}

function consoleLines(capture: TraceConsole): string[] {
  if (capture.state === 'not-captured') return labelledWrap('console', `not captured: ${capture.reason}`, 2)
  const partial = capture.partial === undefined ? '' : `, capture partial: ${capture.partial}`
  if (capture.errors === 0 || capture.first === undefined) return labelledWrap('console', `${capture.errors === 0 ? 'none' : plural(capture.errors, 'error')}${partial}`, 2)
  const count = `${plural(capture.errors, 'error')}   `
  const { text, place } = capture.first
  const room = traceWidth - content - count.length
  const end = place === undefined ? '' : ` (${cutStart(place, Math.floor(room / 2))})`
  const [head = '', ...more] = wrapKeepingEnd(text, end, room, room, 2)
  return [labelled('console', `${count}${head}`), ...more.map((line) => `${under}${' '.repeat(count.length)}${line}`)]
}

function networkLines(network: TraceNetwork): string[] {
  if (network.state === 'not-captured') return labelledWrap('network', `not captured: ${network.reason}`, 2)
  const partial = network.partial === undefined ? '' : `, capture partial: ${network.partial}`
  if (network.count === 0) return labelledWrap('network', `no failed requests${partial}`, 2)
  const shown = network.failed.slice(0, network.count > 3 ? 2 : 3).map(describeRequest)
  const lines = shown.map((request, index) => (index === 0 ? labelled('network', request) : `${under}${cut(request, traceWidth - content)}`))
  const left = network.count - shown.length
  if (left > 0) lines.push(`${under}and ${left} more`)
  return lines
}

function describeRequest(request: TraceRequest): string {
  const ending = request.status === undefined ? `failed: ${request.failed ?? 'no answer'}` : String(request.status)
  return `${request.method} ${request.path} ${ending}${request.route === true ? ', made up by the test' : ''}`
}

function warningLines(warnings: readonly string[]): string[] {
  const [first] = warnings
  if (first === undefined) return []
  const more = warnings.length - 1
  return labelledWrap('warning', more === 0 ? first : `${first} And ${more} more.`, 3)
}

function screenLines(screen: TraceScreen): string[] {
  if (screen.kind === 'not-kept') return labelledWrap('screen', `not kept: ${screen.reason}`, 2)
  const kept = `kept open as session ${screen.session}`
  return [labelled('screen', columns(kept, `next: look ${screen.session}`, stepColumn, traceWidth - content) ?? kept)]
}

// A line with its label, its content cut to the line.
function labelled(label: string, text: string): string {
  return cut(`${indent}${label.padEnd(labelWidth)}${text}`, traceWidth)
}

// A labelled line whose content goes on under its label, at most `lines` lines in all.
function labelledWrap(label: string, text: string, lines: number): string[] {
  const room = traceWidth - content
  return wrap(text, room, room, lines).map((line, index) => (index === 0 ? `${indent}${label.padEnd(labelWidth)}${line}` : `${under}${line}`))
}

/** `left`, then `right` from column `at`, within `width`; `left` cut to make room. Undefined when `left` would be cut too short to read. */
function columns(left: string, right: string, at: number, width: number): string | undefined {
  const gap = Math.max(2, at - length(left))
  if (length(left) + gap + length(right) <= width) return `${left}${' '.repeat(gap)}${right}`
  const room = width - 2 - length(right)
  return room < 12 ? undefined : `${cut(left, room)}  ${right}`
}

// Text cut to `width` characters, its end replaced by an ellipsis.
function cut(text: string, width: number): string {
  const characters = [...text]
  if (characters.length <= width) return text
  return `${characters.slice(0, Math.max(0, width - 1)).join('')}…`
}

// Text cut to `width` characters from its start, as a long path keeps its file's name.
function cutStart(text: string, width: number): string {
  const characters = [...text]
  if (characters.length <= width) return text
  return `…${characters.slice(characters.length - Math.max(0, width - 1)).join('')}`
}

// Text in lines of at most `first` characters, then `rest`, broken at spaces where it can be, at most `most` lines, the
// last cut with an ellipsis when there is more.
function wrap(text: string, first: number, rest: number, most: number): string[] {
  const lines: string[] = []
  let left = [...text.replace(/\s+/g, ' ').trim()]
  while (left.length > 0 && lines.length < most) {
    const width = lines.length === 0 ? first : rest
    if (left.length <= width) {
      lines.push(left.join(''))
      left = []
      break
    }
    const space = left.slice(0, width + 1).lastIndexOf(' ')
    const take = Math.max(1, space > width / 3 ? space : width)
    lines.push(left.slice(0, take).join('').trimEnd())
    left = left.slice(take)
    while (left[0] === ' ') left = left.slice(1)
  }
  const last = lines.length - 1
  if (left.length > 0 && last >= 0) lines[last] = `${[...(lines[last] ?? '')].slice(0, Math.max(0, (last === 0 ? first : rest) - 1)).join('')}…`
  return lines
}

// Like `wrap`, keeping `end` whole at the end of the last line, as a console error keeps its place.
function wrapKeepingEnd(text: string, end: string, first: number, rest: number, most: number): string[] {
  const whole = wrap(`${text}${end}`, first, rest, Number.MAX_SAFE_INTEGER)
  if (whole.length <= most) return whole
  const lines = whole.slice(0, most)
  const last = most - 1
  const width = last === 0 ? first : rest
  const tail = `…${end}`
  if (length(tail) > width) return wrap(`${text}${end}`, first, rest, most)
  lines[last] = `${[...(lines[last] ?? '')].slice(0, Math.max(0, width - length(tail))).join('').trimEnd()}${tail}`
  return lines
}

function length(text: string): number {
  return [...text].length
}

// A duration as minutes and seconds, as a clock shows it: 0:07, 12:30, 1:02:03.
function clock(milliseconds: number): string {
  const total = Math.round(milliseconds / 1000)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secondsLeft = String(total % 60).padStart(2, '0')
  return hours === 0 ? `${minutes}:${secondsLeft}` : `${hours}:${String(minutes).padStart(2, '0')}:${secondsLeft}`
}

function seconds(milliseconds: number): string {
  return `${(milliseconds / 1000).toFixed(1)}s`
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

// Reading a run.

type Call = EventOfType<'action.completed'> | EventOfType<'action.failed'> | EventOfType<'assertion.passed'> | EventOfType<'assertion.failed'>
type FailedCall = EventOfType<'action.failed'> | EventOfType<'assertion.failed'>

// A step of the trace and what it stands for: a `test.step` by its id, or one call outside any step.
type ListedStep = { readonly step: TraceStep; readonly stepId?: string; readonly call?: Call }

// The events of the test's own attempt, in the order they happened.
function attemptEvents(events: readonly RetestEvent[], test: TestResult): TestEvent[] {
  const record = recordEvents(events).test(test.testId, test.variantKey)
  return (record?.events ?? []).filter((event) => !('attemptId' in event) || event.attemptId === test.attemptId)
}

function isCall(event: TestEvent): event is Call {
  return event.type === 'action.completed' || event.type === 'action.failed' || event.type === 'assertion.passed' || event.type === 'assertion.failed'
}

function isFailedCall(event: TestEvent): event is FailedCall {
  return event.type === 'action.failed' || event.type === 'assertion.failed'
}

// The call whose failure is the test's, as a report finds it, or the test's last failed call when the test has none.
function failingCall(events: readonly TestEvent[], failure: Failure | undefined): FailedCall | undefined {
  const calls = events.filter(isFailedCall)
  if (failure === undefined) return calls.at(-1)
  return calls.findLast((call) => call.failure.class === failure.class && call.failure.message === failure.message) ?? calls.at(-1)
}

// The test's steps in order: each `test.step` at the top, hooks among them, and each action and check outside a step;
// and for each step, the step at the top it is inside.
function stepsOf(events: readonly TestEvent[]): { listed: ListedStep[]; tops: ReadonlyMap<string, string> } {
  const finished = new Map<string, EventOfType<'step.finished'>>()
  const parents = new Map<string, string>()
  for (const event of events) {
    if (event.type === 'step.finished') finished.set(event.stepId, event)
    if (event.type === 'step.started' && event.parentStepId !== undefined) parents.set(event.stepId, event.parentStepId)
  }
  const listed: ListedStep[] = []
  for (const event of events) {
    if (event.type === 'step.started' && event.parentStepId === undefined) {
      const end = finished.get(event.stepId)
      const outcome: TraceOutcome = end === undefined ? 'unfinished' : end.status === 'passed' ? 'passed' : 'failed'
      listed.push({ step: { label: printable(event.name), outcome, durationMs: end?.durationMs ?? 0 }, stepId: event.stepId })
    } else if (isCall(event) && event.stepId === undefined) {
      const outcome: TraceOutcome = event.type === 'action.completed' ? 'done' : event.type === 'assertion.passed' ? 'passed' : 'failed'
      listed.push({ step: { label: callLabel(event), outcome, durationMs: event.durationMs }, call: event })
    }
  }
  const tops = new Map<string, string>()
  for (const stepId of [...finished.keys(), ...parents.keys()]) tops.set(stepId, topStep(stepId, parents))
  return { listed, tops }
}

// The step at the top a step is inside: itself when it has no parent. A loop in the parents ends where it starts again.
function topStep(stepId: string, parents: ReadonlyMap<string, string>): string {
  const seen = new Set<string>()
  let current = stepId
  for (let parent = parents.get(current); parent !== undefined && !seen.has(parent); parent = parents.get(current)) {
    seen.add(current)
    current = parent
  }
  return current
}

// The step the failing call was made in, at the top: the step it is inside, or the call itself. Without one, the first
// step that failed.
function failedStepOf(steps: readonly ListedStep[], tops: ReadonlyMap<string, string>, call: FailedCall | undefined): number | null {
  if (call !== undefined) {
    const top = call.stepId === undefined ? undefined : (tops.get(call.stepId) ?? call.stepId)
    const at = steps.findIndex((listed) => listed.call === call || (top !== undefined && listed.stepId === top))
    if (at !== -1) return at
  }
  const failed = steps.findIndex((listed) => listed.step.outcome === 'failed')
  return failed === -1 ? null : failed
}

function failureOf(call: FailedCall | undefined, failure: Failure | undefined): TraceFailure {
  const shown = call?.failure ?? failure
  // A refusal in a rule's form names its rule on its first line, which the trace's rule line says already: what
  // happened is its second.
  const said = shown === undefined ? undefined : shown.message.split('\n')[ruleInMessage(shown.message) === undefined ? 0 : 1]
  const problem = shown === undefined ? undefined : `${shown.class}: ${printable(said ?? '')}`
  if (call === undefined) return problem === undefined ? {} : { problem }
  const label = callLabel(call)
  if (call.type === 'assertion.failed' && call.expected !== null && call.actual !== null) return { call: label, expected: expectedShown(call.expected, call.comparison), saw: quoteRecorded(call.actual) }
  return problem === undefined ? { call: label } : { call: label, problem }
}

// What a check expected: a regular expression as the test wrote it, /^Order #\d+ is paid\.$/, since quoting it as text
// doubles each of its backslashes; any other value quoted.
function expectedShown(expected: TruncatedText, comparison: string | undefined): string {
  return comparison?.startsWith('a RegExp') === true && !expected.truncated ? printable(expected.text) : quoteRecorded(expected)
}

function ruleOf(failure: Failure | undefined): string | undefined {
  const rule = failure?.details?.['rule']
  return typeof rule === 'string' && rule !== '' ? printable(rule) : undefined
}

// A call as the trace writes it, short: the command or `expect`, the element it went to, and the matcher.
function callLabel(call: Call): string {
  const target = call.locator === undefined ? undefined : shortLocator(call.locator)
  if (call.type === 'assertion.passed' || call.type === 'assertion.failed') return ['expect', target, call.matcher].filter((part) => part !== undefined).join(' ')
  switch (call.command) {
    case 'goto':
      return `goto ${call.pageUrl === undefined ? 'a page' : pathOf(call.pageUrl)}`
    case 'fill':
      return `fill ${target ?? 'the page'}${call.secret === undefined ? '' : ` with secret ${printable(call.secret)}`}`
    case 'press':
      return `press ${call.key === undefined ? 'a key' : printable(call.key)}${target === undefined ? '' : ` in ${target}`}`
    default:
      return target === undefined ? call.command : `${call.command} ${target}`
  }
}

/**
 * A locator as the trace writes it, short: the element it finds, by its role and name, its label, its text, its test
 * id, its placeholder or its selector.
 *
 * @example shortLocator({ by: 'role', role: 'button', name: 'Pay now' }) // 'button "Pay now"'
 */
export function shortLocator(recipe: LocatorRecipe): string {
  const { within: _within, dialect: _dialect, frame: _frame, ...step } = recipe
  const finder = shortFinder(step)
  return finder === undefined ? describeLocator(recipe) : `${finder}${pickWords(step.pick)}`
}

// A finder's step, short; a step that narrows the one before (a pick, a filter, and, or) says nothing alone, so the
// recipe is then written whole.
function shortFinder(step: LocatorStep): string | undefined {
  switch (step.by) {
    case 'role':
      return step.name === undefined ? step.role : `${step.role} ${textWords(step.name)}`
    case 'testId':
      return `testId ${textWords(step.value)}`
    case 'label':
      return `label ${textWords(step.text)}`
    case 'text':
      return `text ${textWords(step.text)}`
    case 'placeholder':
      return `placeholder ${textWords(step.text)}`
    case 'altText':
      return `altText ${textWords(step.text)}`
    case 'title':
      return `title ${textWords(step.text)}`
    case 'css':
      return `css ${textWords(step.selector)}`
    case 'xpath':
      return `xpath ${textWords(step.selector)}`
    case 'pick':
    case 'filter':
    case 'and':
    case 'or':
      return undefined
  }
}

function textWords(text: TextMatch): string {
  return typeof text === 'string' ? printable(JSON.stringify(text)) : printable(`/${text.pattern}/${text.flags}`)
}

function pickWords(pick: LocatorStep['pick']): string {
  if (pick === undefined) return ''
  return typeof pick === 'number' ? `.nth(${pick})` : `.${pick}()`
}

// An address's path, with what diagnostics already took out of its query and fragment.
function pathOf(url: string): string {
  const path = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '')
  return printable(path === '' ? '/' : path)
}

// Diagnostics.

type ReadSessions = { readonly summaries: readonly DiagnosticsSummary[]; readonly records: readonly DiagnosticRecord[]; readonly problem?: string }

function readDiagnostics(runFolder: string, summaries: readonly DiagnosticsSummary[]): ReadSessions {
  const records: DiagnosticRecord[] = []
  let problem: string | undefined
  for (const summary of summaries) {
    if (summary.path === undefined) continue
    const reading = readArtifact(runFolder, summary.path)
    if (!reading.ok) {
      problem ??= reading.problem
      continue
    }
    records.push(...reading.lines.filter(isRecord))
  }
  return { summaries, records, ...(problem === undefined ? {} : { problem }) }
}

function isRecord(line: DiagnosticLine): line is DiagnosticRecord {
  return line.type !== 'capture.started' && line.type !== 'capture.finished'
}

function consoleOf(read: ReadSessions): TraceConsole {
  const captured = read.summaries.filter((summary) => summary.console.state === 'complete' || summary.console.state === 'partial')
  if (captured.length === 0) return { state: 'not-captured', reason: notCapturedReason(read.summaries.map((summary) => summary.console)) }
  if (read.problem !== undefined) return { state: 'not-captured', reason: `the run folder's diagnostics could not be read: ${printable(read.problem)}` }
  const errors = read.records.filter(isPageError).sort((first, second) => first.time.localeCompare(second.time))
  const partial = captured.map((summary) => summary.console).find((capture) => capture.state === 'partial')
  const [first] = errors
  return {
    state: 'captured',
    errors: errors.length,
    ...(first === undefined ? {} : { first: consoleError(first) }),
    ...(partial?.state === 'partial' ? { partial: printable(partial.reason) } : {}),
  }
}

// An error the page's own code wrote, or one it threw and never handled. The browser's own entries, such as a resource
// that failed to load, are the failed requests below.
function isPageError(record: DiagnosticRecord): record is ConsoleRecord | RuntimeErrorRecord {
  if (record.type === 'runtime_error') return true
  return record.type === 'console' && record.level === 'error' && (record.origin === 'page' || record.origin === 'worker')
}

function consoleError(record: ConsoleRecord | RuntimeErrorRecord): TraceConsoleError {
  const text: TruncatedText = record.type === 'console' ? record.text : record.message
  const frame = record.type === 'runtime_error' ? record.stack[0] : undefined
  const url = record.url ?? frame?.url
  const line = record.line ?? frame?.line
  const name = url === undefined ? undefined : fileName(url)
  return { text: printable(text.text.split('\n')[0] ?? ''), ...(name === undefined ? {} : { place: line === undefined ? name : `${name}:${line}` }) }
}

function fileName(url: string): string | undefined {
  const path = url.replace(/[?#].*$/, '')
  const name = path.slice(path.lastIndexOf('/') + 1)
  return name === '' ? undefined : printable(name)
}

function networkOf(read: ReadSessions): TraceNetwork {
  const captured = read.summaries.filter((summary) => summary.network.state === 'complete' || summary.network.state === 'partial')
  if (captured.length === 0) return { state: 'not-captured', reason: notCapturedReason(read.summaries.map((summary) => summary.network)) }
  if (read.problem !== undefined) return { state: 'not-captured', reason: `the run folder's diagnostics could not be read: ${printable(read.problem)}` }
  const failed: TraceRequest[] = []
  const requests = new Map<string, { method: string; url: string }>()
  for (const record of read.records) {
    if (record.type === 'network.request') requests.set(requestKey(record), { method: record.method, url: record.url })
    if (record.type !== 'network.response' && record.type !== 'network.failed') continue
    const request = requests.get(requestKey(record))
    if (request === undefined) continue
    const route = record.mocked === true ? { route: true as const } : {}
    if (record.type === 'network.response' && record.status >= 400) failed.push({ method: printable(request.method), path: pathOf(request.url), status: record.status, ...route })
    if (record.type === 'network.failed' && record.canceled !== true) failed.push({ method: printable(request.method), path: pathOf(request.url), failed: printable(record.blocked ?? record.reason), ...route })
  }
  const partial = captured.map((summary) => summary.network).find((capture) => capture.state === 'partial')
  return { state: 'captured', failed: failed.slice(0, keptRequests), count: failed.length, ...(partial?.state === 'partial' ? { partial: printable(partial.reason) } : {}) }
}

// A hop of a request, by its session and its id, which is unique only within its session.
function requestKey(record: { readonly sessionId: string; readonly requestId: string }): string {
  return `${record.sessionId} ${record.requestId}`
}

function notCapturedReason(captures: readonly (ConsoleCapture | NetworkCapture)[]): string {
  for (const capture of captures) if (capture.state === 'unavailable') return printable(capture.reason)
  if (captures.some((capture) => capture.state === 'disabled')) return 'the run turned capture off'
  return 'the test ended before its page opened'
}
