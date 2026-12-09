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
import { diffShown } from './diff.ts'
import {
  callLocator,
  callName,
  callNotes,
  cardText,
  caughtNote,
  describeAttempts,
  describeFileProblem,
  describeWait,
  failureCards,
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
  plural,
  quoteRecorded,
  runNotes,
  splitCounts,
  titleWithin,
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

/**
 * `plain` is set by `retest run` for a run that keeps no screen. With it, the report ends with the command that keeps the
 * first failed test's screen.
 */
export type AgentReporterOptions = { stdout: Writer; runFolder: string; plain?: PlainRun }

/** A run `retest run` started without `--keep`: true for `--strict`, false for `--no-strict`, absent for neither. */
type PlainRun = { readonly strict?: boolean | undefined }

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
      options.stdout.write(renderAgentReport(result, record, options.runFolder, unguarded, options.plain))
    },
  }
}

function renderAgentReport(result: RunResult, record: RunRecord, runFolder: string, unguarded: readonly ActionEvent[], plain: PlainRun | undefined): string {
  const targets = runTargets(record, result)
  const cards = failureCards(result, { record, runFolder, targets })
  const narrowed = result.narrowed === undefined ? [] : [`warning: ${describeNarrowed(result.narrowed)}`]
  const baselines = result.baselinesWritten === undefined ? [] : [`baselines: ${describeBaselinesWritten(result.baselinesWritten, record.started?.options)}`]
  // A strict run's failure for its warned tests comes after the failed tests' cards.
  const [before, after] = runFailureToShow(result)?.details?.['warned'] === undefined ? [runFailureLines(result), []] : [[], runFailureLines(result)]
  const lines = [firstLine(result, targets), ...warnedLine(result), ...rawPassedLine(result), ...narrowed, ...notEnforcedLines(result), ...baselines, ...before, ...diagnosticsLines(result, runFolder), ...evidenceLines(result)]
  for (const card of cards) lines.push(...cardLines(card))
  lines.push(...after)
  for (const test of result.files.flatMap((file) => file.tests)) if (test.status === 'passed') lines.push(...warningLines(test))
  for (const test of result.files.flatMap((file) => file.tests)) lines.push(...rawAccessLines(test))
  for (const test of result.files.flatMap((file) => file.tests)) lines.push(...unguardedLines(test, unguarded))
  for (const test of testsNotRun(result)) lines.push(...notRunLines(test, notRunReason(result, test), targets))
  const first = cards.find((card) => card.test !== undefined)?.test
  lines.push(`next: ${formatInspectCommand({ runFolder, testId: first?.testId, targets: first?.targets, repeat: first?.repeat, json: true })}`)
  if (plain !== undefined) lines.push(...keepLines(result, record, targets, plain))
  return `${lines.join('\n')}\n`
}

// The command that runs the first failed test again and keeps its screen, and what it does, when `--keep` can keep it.
function keepLines(result: RunResult, record: RunRecord, targets: RunTargets, plain: PlainRun): string[] {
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
  const { tests, setups } = splitCounts(result)
  const across = acrossTargets(targetSummaries(result, targets).length)
  const empty = result.shard !== undefined && result.exitCode === 0 ? `share ${result.shard.current}/${result.shard.total} has no tests to run` : 'no tests ran'
  const counted = tests.total === 0 ? empty : `${countParts(tests.counts, tests.apart).join(', ')} (${tests.total})${across}`
  const setupNote = setups.total === 0 ? '' : `, setups: ${countParts(setups.counts, setups.apart).join(', ')},`
  const notes = runNotes(result).map((note) => `, ${note}`)
  return `retest: ${counted}${setupNote} in ${formatDuration(result.durationMs)}, exit ${result.exitCode}${notes.join('')}`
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
  // A strict run's failure for its warned tests says its first line, without its class: the warning lines name each test.
  const said = failure.details?.['warned'] === undefined ? failureText(failure) : messageLines(failure.message).slice(0, 1)
  return [...said, ...details].map((line, index) => (index === 0 ? `run failed: ${line}` : `  ${line}`))
}

function cardLines(card: FailureCard): string[] {
  let status = 'error'
  if (card.test?.status === 'failed') status = 'fail'
  if (card.test?.status === 'inconclusive' || card.test?.status === 'unsteady') status = card.test.status
  const attempts = describeAttempts(card.test)
  const where = card.location === undefined ? card.file : formatLine(card.location)
  const subject = card.test === undefined ? describeFileProblem(card.fileProblem) : titleWithin(card.test.name, card.test.describePath)
  return [
    `${status} ${where} ${subject}${card.test?.repeat === undefined ? '' : ` (repeat ${card.test.repeat})`}${bracketed(card.variant)}`,
    ...(card.hostCheck === undefined ? failureLines(card) : hostCheckLines(card.hostCheck)),
    ...(attempts === undefined ? [] : [`  attempts ${attempts}`]),
    ...unshownDetails(card).map(([key, value]) => `  ${key} ${formatDetail(value)}`),
    ...card.alsoFailedChecks.flatMap(hostCheckLines),
    ...card.notRunChecks.map(({ check, app }) => `  not run host check ${describeHostCheck(check, app)}`),
    ...card.evaluations.map(({ label, value }) => `  ${label.toLowerCase()} ${value}`),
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
  const { message, hint } = cardText(card)
  const lines = [`  ${failureClass} ${callName(call)}${locator}${notes.join('')}`]
  if (message !== undefined) lines.push(...indent(messageLines(message)))
  const waited = `waited ${describeWait(call, milliseconds)}`
  const values = recordedValues(call)
  // An ARIA tree's difference is a line diff, as the card shows it, never cut before its first different line.
  const diff = values !== undefined && call.type === 'assertion.failed' && call.matcher === 'toMatchAriaSnapshot' ? diffShown(values.expected.text, values.actual.text, 40) : undefined
  if (diff !== undefined && values !== undefined) {
    const marks = { same: ' ', expected: '-', received: '+' }
    lines.push('  - expected + received', ...(diff.before > 0 ? [`  … ${plural(diff.before, 'line')} before`] : []), ...diff.lines.map((line) => `  ${marks[line.kind]} ${line.text}`), ...(diff.after > 0 ? [`  … ${plural(diff.after, 'more line')}`] : []))
    const sides = [['expected', values.expected], ['received', values.actual]] as const
    lines.push(...sides.filter(([, value]) => value.truncated).map(([side, value]) => `  ${side} shows ${value.text.length} of ${value.length} characters`))
  }
  lines.push(values === undefined || diff !== undefined ? `  ${waited}` : `  expected ${quoteRecorded(values.expected, values.written)} received ${quoteRecorded(values.actual, values.written)} ${waited}`)
  if (hint !== undefined) lines.push(`  hint ${hint}`)
  if (values !== undefined && call.type === 'assertion.failed' && call.comparison !== undefined) lines.push(`  compared ${call.comparison}`)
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

// How many tests passed with raw access and no warning, said once near the top beside the warned ones.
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

// Each action of the test's last attempt that went unguarded, whatever the test's status, so an
// agent never reads a pass whose input R7's guard on input did not hold as a plain one.
function unguardedLines(test: TestResult, unguarded: readonly ActionEvent[]): string[] {
  const actions = unguarded.filter((action) => action.testId === test.testId && action.attemptId === test.attemptId)
  if (actions.length === 0) return []
  return [`unguarded ${formatLine(test.location)} ${titleWithin(test.name, test.describePath)}`, ...actions.map((action) => `  ${describeActionCall(action)} ${unguardedNote(action)}${action.location === undefined ? '' : `  ${formatLine(action.location)}`}`)]
}

// Every test that used raw Playwright access, whatever its status, and what it lost. One that passed with no
// warning says it passed with raw access.
function rawAccessLines(test: TestResult): string[] {
  if (test.rawAccess === undefined) return []
  const title = passedWithRawAccess(test) ? rawPassWords : rawAccessTitle
  return [`raw ${formatLine(test.location)} ${titleWithin(test.name, test.describePath)}`, `  ${title}: ${describeRawAccess(test.rawAccess)}`]
}

// A failure as `class message`, one line per line of its message.
function failureText(failure: Failure): string[] {
  return messageLines([`${failure.class} ${failure.message}`, caughtNote(failure)].filter((line) => line !== undefined).join('\n'))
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
