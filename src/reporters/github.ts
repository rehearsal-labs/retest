import type { SourceLocation } from '../protocol/failures.ts'
import type { RunResult, TestResult } from '../protocol/result.ts'
import type { Reporter } from './reporter.ts'
import type { Writer } from './style.ts'
import type { RunTargets } from './targets.ts'
import { appendFileSync, existsSync, statSync } from 'node:fs'
import { formatLine } from '../protocol/location.ts'
import { fileProblemOf, runFailureToShow, testCard, type CardOptions } from './failure-card.ts'
import { formatDuration, printable, singleLine, statusLabel, titleWithin } from './format.ts'
import { RunRecord, type EventOfType } from './run-record.ts'
import { runTargets, variantLabel } from './targets.ts'

export type GitHubReporterOptions = { stdout: Writer; annotate: boolean; summaryFile?: string; runFolder: string; strict?: boolean }
export type GitHubFormatOptions = { record: RunRecord; runFolder: string; strict?: boolean; redactText?: (text: string) => string }

/** Emits GitHub Actions error annotations and appends a markdown step summary when the run ends. */
export function createGitHubReporter(options: GitHubReporterOptions): Reporter {
  const record = new RunRecord()
  return {
    name: 'github',
    onEvent(event) {
      record.add(event)
      if (event.type === 'test.finished') record.release(event)
    },
    onRunEnd(result, context) {
      if (context?.redactEvent !== undefined) record.redactKept(context.redactEvent)
      const formatOptions: GitHubFormatOptions = { record, runFolder: options.runFolder, ...(options.strict === undefined ? {} : { strict: options.strict }), ...(context === undefined ? {} : { redactText: context.redactText }) }
      if (options.annotate) {
        const annotations = formatGitHubAnnotations(result, formatOptions)
        if (annotations !== '') options.stdout.write(annotations)
      }
      if (options.summaryFile !== undefined) {
        const prefix = existsSync(options.summaryFile) && statSync(options.summaryFile).size > 0 ? '\n' : ''
        appendFileSync(options.summaryFile, `${prefix}${formatGitHubSummary(result, formatOptions)}`, 'utf8')
      }
    },
  }
}

/** Formats one GitHub Actions `::error` workflow command for each failed check, with its file and line. */
export function formatGitHubAnnotations(result: RunResult, options: GitHubFormatOptions): string {
  const targets = runTargets(options.record, result)
  const redact = options.redactText ?? ((text: string) => text)
  const cardOptions: CardOptions = { record: options.record, runFolder: options.runFolder, targets }
  const strict = options.strict === true
  const lines: string[] = []
  for (const file of result.files) {
    const problem = fileProblemOf(file)
    const fileError = (kind: 'collection' | 'process'): void => {
      if (problem === kind && file.failure !== undefined) lines.push(workflowError(file.failure.location ?? { file: file.file, line: 1, column: 1 }, redact(file.failure.message)))
    }
    fileError('collection')
    for (const test of file.tests) {
      if (test.status === 'failed' || test.status === 'error' || test.status === 'inconclusive') lines.push(...testAnnotations(test, cardOptions, targets, redact))
      else if (strict && test.status === 'passed' && test.warning !== undefined) lines.push(workflowError(test.warning.location ?? test.location, `${testLabel(test, targets)}: ${redact(test.warning.message)}`))
    }
    fileError('process')
  }
  const runFailure = runFailureToShow(result)
  if (lines.length === 0 && runFailure !== undefined) lines.push(workflowError(runFailure.location, redact(runFailure.message)))
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`
}

/** Formats a short markdown summary table of counts, followed by one row per failed test. */
export function formatGitHubSummary(result: RunResult, options: GitHubFormatOptions): string {
  const targets = runTargets(options.record, result)
  const redact = options.redactText ?? ((text: string) => text)
  const cardOptions: CardOptions = { record: options.record, runFolder: options.runFolder, targets }
  const strict = options.strict === true
  const strictWarned = strict ? result.files.flatMap((file) => file.tests).filter((test) => test.status === 'passed' && test.warning !== undefined).length : 0
  const inconclusive = result.counts.inconclusive > 0
  const headers = ['Passed', 'Failed', 'Errors', ...(inconclusive ? ['Inconclusive'] : []), 'Skipped', 'Not run', 'Time']
  const counts = [String(result.counts.passed - strictWarned), String(result.counts.failed + strictWarned), String(result.counts.error), ...(inconclusive ? [String(result.counts.inconclusive)] : []), String(result.counts.skipped ?? 0), String(result.counts.notRun), formatDuration(result.durationMs)]
  const sections = ['### Retest', markdownTable(headers, [counts])]
  const failures = failedRows(result, cardOptions, targets, strict, strictWarned, redact)
  if (failures.length > 0) sections.push(markdownTable(['Test', 'Message'], failures))
  return `${sections.join('\n\n')}\n`
}

function testAnnotations(test: TestResult, cardOptions: CardOptions, targets: RunTargets, redact: (text: string) => string): string[] {
  const label = testLabel(test, targets)
  const card = testCard(test, cardOptions)
  const events = cardOptions.record.test(test.testId, test.variantKey)?.events ?? []
  const failedChecks = events.filter((event): event is EventOfType<'assertion.failed'> => event.type === 'assertion.failed' && event.attemptId === test.attemptId)
  const lines = failedChecks.map((event) => workflowError(event.location ?? event.failure.location ?? test.location, `${label}: ${redact(event.failure.message)}`))
  const covered = card.failure !== undefined && failedChecks.some((event) => event.failure.class === card.failure?.class && event.failure.message === card.failure?.message)
  if (lines.length === 0 || (card.failure !== undefined && !covered)) lines.push(workflowError(card.location ?? test.location, `${label}: ${redact(card.failure?.message ?? statusLabel(test.status))}`))
  return lines
}

function failedRows(result: RunResult, cardOptions: CardOptions, targets: RunTargets, strict: boolean, strictWarned: number, redact: (text: string) => string): [string, string][] {
  const rows: [string, string][] = []
  for (const file of result.files) {
    const problem = fileProblemOf(file)
    const fileRow = (kind: 'collection' | 'process'): void => {
      if (problem === kind && file.failure !== undefined) rows.push([`\`${markdownCell(file.file)}\``, markdownCell(redact(file.failure.message))])
    }
    fileRow('collection')
    for (const test of file.tests) {
      if (test.status === 'failed' || test.status === 'error' || test.status === 'inconclusive') {
        const card = testCard(test, cardOptions)
        rows.push([`\`${markdownCell(formatLine(card.location ?? test.location))}\` ${markdownCell(testLabel(test, targets))}`, markdownCell(redact(card.failure?.message ?? statusLabel(test.status)))])
      } else if (strict && test.status === 'passed' && test.warning !== undefined) {
        rows.push([`\`${markdownCell(formatLine(test.warning.location ?? test.location))}\` ${markdownCell(testLabel(test, targets))}`, markdownCell(redact(test.warning.message))])
      }
    }
    fileRow('process')
  }
  const runFailure = runFailureToShow(result)
  if (runFailure !== undefined && !(strictWarned > 0 && runFailure.class === 'no_assertions')) rows.push(['Run', markdownCell(redact(runFailure.message))])
  return rows
}

function testLabel(test: TestResult, targets: RunTargets): string {
  const label = variantLabel(test.variant, targets)
  return `${titleWithin(test.name, test.describePath)}${label === undefined ? '' : ` [${label}]`}`
}

function workflowError(location: SourceLocation | undefined, message: string): string {
  const properties = location === undefined ? '' : ` file=${escapeProperty(location.file)},line=${location.line}`
  return `::error${properties}::${escapeData(message)}`
}

const escapeProperty = (text: string): string => printable(text).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A').replaceAll(':', '%3A').replaceAll(',', '%2C')
const escapeData = (text: string): string => singleLine(text).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
const markdownTable = (headers: readonly string[], rows: readonly (readonly string[])[]): string => [headers, headers.map(() => '---'), ...rows].map((row) => `| ${row.join(' | ')} |`).join('\n')
const markdownCell = (text: string): string => singleLine(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('|', '\\|')
