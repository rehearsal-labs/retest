import type { Failure } from '../protocol/failures.ts'
import type { RunResult, TestResult } from '../protocol/result.ts'
import type { Reporter } from './reporter.ts'
import type { Writer } from './style.ts'
import { diagnosticsLocation, diagnosticsTotals } from '../diagnostics/report.ts'
import { formatLine } from '../protocol/location.ts'
import { describeLocator } from '../protocol/locator.ts'
import { countRawPassed, describeRawAccess, passedWithRawAccess, rawAccessTitle, rawPassedSentence, rawPassWords } from '../protocol/raw-access.ts'
import { countRuleWarned, countWarned, proofNote, warningLines as testWarningLines } from '../protocol/warnings.ts'
import { describeActionCall, unguardedNote, type ActionEvent } from './actions.ts'
import { formatInspectCommand, formatKeepCommand } from './commands.ts'
import {
  callLocator,
  callName,
  callNotes,
  describeFileProblem,
  describeWait,
  failureCards,
  messageRepeatsValues,
  notRunReason,
  recordedValues,
  runFailureToShow,
  testsNotRun,
  unshownDetails,
  type FailureCard,
} from './failure-card.ts'
import {
  countParts,
  describeBaselinesWritten,
  describeNarrowed,
  formatDetail,
  formatDuration,
  messageLines,
  quoteRecorded,
  runNotes,
  titleWithin,
  totalTests,
} from './format.ts'
import {
  describeHostCheck,
  describeHostCheckWait,
  hostCheckExpectation,
  hostCheckHeading,
  hostCheckMessageRepeats,
  hostCheckPage,
  type FailedHostCheck,
} from './host-checks.ts'
import { keepOffer, keepWords } from './keep-offer.ts'
import { RunRecord } from './run-record.ts'
import { acrossTargets, describeNotEnforced, runTargets, targetSummaries, unenforcedTargets, variantLabel, type RunTargets } from './targets.ts'
import { traceDiagnosticsLines } from './trace.ts'

/**
 * `plain` is set by `retest run` for a run that keeps no screen. With it, each failed test's block also gives the console
 * and network lines of the short trace, and the report ends with the command that keeps the first failed test's screen.
 */
export type AgentReporterOptions = { stdout: Writer; runFolder: string; plain?: PlainRun }

/** A run `retest run` started without `--keep`: its run folder as this process reads it, and whether `--strict` was given. */
export type PlainRun = { readonly directory: string; readonly strict: boolean }

/**
 * The short report for a coding agent, printed once the run ends: counts, one block per failure, and a
 * `next:` line with the command that shows more. In a plain run whose first failed test `--keep` can keep, a last
 * `next:` line gives the command that keeps its screen.
 *
 * @example runFiles(options, [createAgentReporter({ stdout, runFolder })])
 */
export function createAgentReporter(options: AgentReporterOptions): Reporter {
  const record = new RunRecord()
  // Each action that went unguarded, kept as it comes, since a passed test's events are let go when it finishes.
  const unguarded: ActionEvent[] = []
  return {
    name: 'agent',
    onEvent(event) {
      record.add(event)
      if ((event.type === 'action.completed' || event.type === 'action.failed') && event.unguarded === true) unguarded.push(event)
      // Only a test this report makes a card for is read again.
      if (event.type === 'test.finished') record.release(event)
    },
    onRunEnd(result, context) {
      const redact = context?.redactEvent
      if (redact !== undefined) {
        record.redactKept(redact)
        for (const [index, action] of unguarded.entries()) {
          const redacted = redact(action)
          if (redacted.type === 'action.completed' || redacted.type === 'action.failed') unguarded[index] = redacted
        }
      }
      const plain = options.plain === undefined ? undefined : { ...options.plain, redactText: context?.redactText ?? ((text: string) => text) }
      options.stdout.write(renderAgentReport(result, record, options.runFolder, unguarded, plain))
    },
  }
}

type ShownPlainRun = PlainRun & { readonly redactText: (text: string) => string }

function renderAgentReport(result: RunResult, record: RunRecord, runFolder: string, unguarded: readonly ActionEvent[], plain: ShownPlainRun | undefined): string {
  const targets = runTargets(record, result)
  const cards = failureCards(result, { record, runFolder, targets })
  const tests = result.files.flatMap((file) => file.tests)
  const narrowed = result.narrowed === undefined ? [] : [`warning: ${describeNarrowed(result.narrowed)}`]
  const baselines = result.baselinesWritten === undefined ? [] : [`baselines: ${describeBaselinesWritten(result.baselinesWritten)}`]
  const lines = [firstLine(result, targets), ...warnedLine(result), ...rawPassedLine(result), ...narrowed, ...notEnforcedLines(result), ...baselines, ...runFailureLines(result), ...diagnosticsLines(result, runFolder), ...evidenceLines(result)]
  for (const card of cards) lines.push(...cardLines(card, plain === undefined ? [] : traceDiagnostics(card, tests, targets, plain)))
  for (const test of result.files.flatMap((file) => file.tests)) if (test.status === 'passed') lines.push(...warningLines(test))
  for (const test of result.files.flatMap((file) => file.tests)) lines.push(...rawAccessLines(test))
  for (const test of result.files.flatMap((file) => file.tests)) lines.push(...unguardedLines(test, unguarded))
  for (const test of testsNotRun(result)) lines.push(...notRunLines(test, notRunReason(result, test), targets))
  const first = cards.find((card) => card.test !== undefined)?.test
  lines.push(`next: ${formatInspectCommand({ runFolder, testId: first?.testId, targets: first?.targets, json: true })}`)
  if (plain !== undefined) lines.push(...keepLines(result, record, targets, plain))
  return `${lines.join('\n')}\n`
}

// The console and network lines of the short trace, for the block of a test whose body reached its pages.
function traceDiagnostics(card: FailureCard, tests: readonly TestResult[], targets: RunTargets, plain: ShownPlainRun): string[] {
  const test = tests.find((each) => each.testId === card.test?.testId && variantLabel(each.variant, targets) === card.variant)
  const summaries = test?.diagnostics ?? []
  return summaries.length === 0 ? [] : traceDiagnosticsLines(plain.directory, summaries, plain.redactText)
}

// The command that runs the first failed test again and keeps its screen, and what it does, when `--keep` can keep it.
function keepLines(result: RunResult, record: RunRecord, targets: RunTargets, plain: ShownPlainRun): string[] {
  const offer = keepOffer(result, record, targets)
  if (offer === undefined) return []
  const command = formatKeepCommand({ ...offer, config: record.started?.options.config, strict: plain.strict })
  return [`next: ${command}`, `      ${keepWords(offer.failed)}`]
}

// One line for each part of R7 and R8 a target's driver does not enforce, each target's parts once.
function notEnforcedLines(result: RunResult): string[] {
  return unenforcedTargets(result).flatMap(({ target, parts }) => parts.map((part) => `not enforced ${target} ${describeNotEnforced(part)}`))
}

function evidenceLines(result: RunResult): string[] {
  if (result.evidenceStatus === undefined) return []
  const lines = [`evidence: ${result.evidenceStatus.state}${result.evidenceStatus.required ? ', required' : ''}`]
  for (const test of result.files.flatMap(file => file.tests)) {
    const status = test.evidenceStatus
    if (status === undefined || status.state === 'complete' || status.state === 'not_requested') continue
    lines.push(`evidence ${status.state} ${formatLine(test.location)} ${titleWithin(test.name, test.describePath)}`)
    lines.push(...(status.gaps ?? []).flatMap(gap => messageLines(`${gap.code}: ${gap.message}`).map(line => `  ${line}`)))
  }
  return lines
}

function firstLine(result: RunResult, targets: RunTargets): string {
  const total = totalTests(result.counts)
  const across = acrossTargets(targetSummaries(result, targets).length)
  const tests = result.files.flatMap((file) => file.tests)
  const counted = total === 0 ? 'no tests ran' : `${countParts(result.counts, { warned: countWarned(tests), raw: countRawPassed(tests) }).join(', ')} (${total})${across}`
  const notes = runNotes(result).map((note) => `, ${note}`)
  return `retest: ${counted} in ${formatDuration(result.durationMs)}, exit ${result.exitCode}${notes.join('')}`
}

// The run's diagnostics in counts, and where their artifacts are, when there is anything to tell. Never their contents.
function diagnosticsLines(result: RunResult, runFolder: string): string[] {
  const totals = diagnosticsTotals(result.files.flatMap((file) => file.tests))
  return totals === undefined ? [] : [`diagnostics: ${totals.join(', ')}; ${diagnosticsLocation(runFolder)}`]
}

function runFailureLines(result: RunResult): string[] {
  const failure = runFailureToShow(result)
  if (failure === undefined) return []
  const details = Object.entries(failure.details ?? {}).map(([key, value]) => `${key} ${formatDetail(value)}`)
  const lines = [...failureText(failure), ...details]
  return lines.map((line, index) => (index === 0 ? `run failed: ${line}` : `  ${line}`))
}

function cardLines(card: FailureCard, traced: readonly string[]): string[] {
  const status = card.test?.status === 'failed' ? 'fail' : card.test?.status === 'inconclusive' ? 'inconclusive' : 'error'
  const where = card.location === undefined ? card.file : formatLine(card.location)
  const subject = card.test === undefined ? describeFileProblem(card.fileProblem) : titleWithin(card.test.name, card.test.describePath)
  return [
    `${status} ${where} ${subject}${bracketed(card.variant)}`,
    ...(card.hostCheck === undefined ? failureLines(card) : hostCheckLines(card.hostCheck)),
    ...unshownDetails(card).map(([key, value]) => `  ${key} ${formatDetail(value)}`),
    ...card.alsoFailedChecks.flatMap(hostCheckLines),
    ...card.notRunChecks.map(({ check, app }) => `  not run host check ${describeHostCheck(check, app)}`),
    ...card.evaluations.map(({ label, value }) => `  ${label.toLowerCase()} ${value}`),
    ...traced,
    ...card.screenshots.map((path) => `  screenshot ${path}`),
    ...card.evidenceProblems.map((problem) => `  screenshot not saved: ${problem}`),
    ...(card.attachments ?? []).map(({ name, path }) => `  ${name} ${path}`),
    ...(card.diagnostics ?? []).map(({ label, value }) => `  ${label.toLowerCase()} ${value}`),
    ...card.cleanupFailures.flatMap((cleanup) => indent(failureText(cleanup))),
  ]
}

function failureLines(card: FailureCard): string[] {
  const { failure, call, test } = card
  const failureClass = failure?.class ?? test?.status ?? 'collection_failed'
  if (call === undefined) return indent(failure === undefined ? [failureClass] : failureText(failure))
  const recipe = callLocator(call)
  const locator = recipe === undefined ? '' : ` ${describeLocator(recipe)}`
  const notes = callNotes(call).map((note) => `, ${note}`)
  const lines = [`  ${failureClass} ${callName(call)}${locator}${notes.join('')}`]
  if (failure !== undefined && !messageRepeatsValues(card)) lines.push(...indent(messageLines(failure.message)))
  const waited = `waited ${describeWait(call, milliseconds)}`
  const values = recordedValues(call)
  lines.push(values === undefined ? `  ${waited}` : `  expected ${quoteRecorded(values.expected)} received ${quoteRecorded(values.actual)} ${waited}`)
  if (call.type === 'assertion.failed' && call.comparison !== undefined) lines.push(`  compared ${call.comparison}`)
  return lines
}

// One line for what the check asked and what the page showed, then its message when it says more, then its looks.
function hostCheckLines(check: FailedHostCheck): string[] {
  const { failure, looked } = check
  const page = looked === undefined ? '' : `, page ${hostCheckPage(check.check, looked.actual)}`
  const lines = [`  ${failure.class} ${hostCheckHeading(check.check, check.app)} expected ${hostCheckExpectation(check.check)}${page}`]
  if (!hostCheckMessageRepeats(check)) lines.push(...indent(messageLines(failure.message)))
  if (looked !== undefined) lines.push(`  waited ${describeHostCheckWait(looked, milliseconds)}`)
  return lines
}

// How many tests passed with a warning, said once near the top, before each is listed with its warnings, and which of them
// Retest does not accept as proof.
function warnedLine(result: RunResult): string[] {
  const tests = result.files.flatMap((file) => file.tests)
  const warned = countWarned(tests)
  if (warned === 0) return []
  const note = proofNote({ ruleWarned: countRuleWarned(tests), warned })
  return [`warning: ${warned === 1 ? '1 test passed with a warning.' : `${warned} tests passed with a warning.`}${note === undefined ? '' : ` ${note}`}`]
}

// Lane D9 (D151): how many tests passed with raw access and no warning, said once near the top beside the warned ones.
// It is no rule's warning, and says nothing of proof.
function rawPassedLine(result: RunResult): string[] {
  const raw = countRawPassed(result.files.flatMap((file) => file.tests))
  return raw === 0 ? [] : [`raw: ${rawPassedSentence(raw)}`]
}

// A passing test's warnings, in one place under the test: its rule's warning, line by line, then its advisory AI checks
// that did not pass.
function warningLines(test: TestResult): string[] {
  const warnings = testWarningLines(test)
  if (warnings.length === 0) return []
  return [`warn ${formatLine(test.location)} ${titleWithin(test.name, test.describePath)}`, ...warnings.map((warning) => `  ${warning}`)]
}

function notRunLines(test: TestResult, reason: Failure | undefined, targets: RunTargets): string[] {
  const heading = `not run ${formatLine(test.location)} ${titleWithin(test.name, test.describePath)}${bracketed(variantLabel(test.variant, targets))}`
  return reason === undefined ? [heading] : [heading, ...indent(failureText(reason))]
}

// Review finding 11: each action of the test's last attempt that went unguarded, whatever the test's status (D28), so an
// agent never reads a pass whose input R7's guard on input did not hold as a plain one.
function unguardedLines(test: TestResult, unguarded: readonly ActionEvent[]): string[] {
  const actions = unguarded.filter((action) => action.testId === test.testId && action.attemptId === test.attemptId)
  if (actions.length === 0) return []
  return [`unguarded ${formatLine(test.location)} ${titleWithin(test.name, test.describePath)}`, ...actions.map((action) => `  ${describeActionCall(action)} ${unguardedNote}${action.location === undefined ? '' : `  ${formatLine(action.location)}`}`)]
}

// Lane D9: every test that used raw Playwright access, whatever its status, and what it lost. One that passed with no
// warning says it passed with raw access.
function rawAccessLines(test: TestResult): string[] {
  if (test.rawAccess === undefined) return []
  const title = passedWithRawAccess(test) ? rawPassWords : rawAccessTitle
  return [`raw ${formatLine(test.location)} ${titleWithin(test.name, test.describePath)}`, `  ${title}: ${describeRawAccess(test.rawAccess)}`]
}

// A failure as `class message`, one line per line of its message.
function failureText(failure: Failure): string[] {
  return messageLines(`${failure.class} ${failure.message}`)
}

function bracketed(label: string | undefined): string {
  return label === undefined ? '' : ` [${label}]`
}

function indent(lines: readonly string[]): string[] {
  return lines.map((line) => `  ${line}`)
}

function milliseconds(value: number): string {
  return `${Math.round(value)}ms`
}
