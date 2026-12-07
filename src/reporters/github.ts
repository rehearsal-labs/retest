import type { SourceLocation } from '../protocol/failures.ts'
import type { RunResult } from '../protocol/result.ts'
import type { Reporter } from './reporter.ts'
import type { Writer } from './style.ts'
import { appendFileSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { formatLine } from '../protocol/location.ts'
import { countRawPassed } from '../protocol/raw-access.ts'
import { countWarned } from '../protocol/warnings.ts'
import { relativePosixPath } from '../shared/posix-path.ts'
import { failureCards, fileProblemCounts, runProblem, type CardTest, type CiReportOptions, type FailureCard } from './failure-card.ts'
import { formatDuration, printable, runNotes, singleLine, statusLabel, testLabel, testsRows } from './format.ts'
import { RunRecord, type EventOfType } from './run-record.ts'
import { runTargets, variantLabel } from './targets.ts'

export type GitHubReporterOptions = { stdout: Writer; annotate: boolean; summaryFile?: string | undefined; workspace?: string | undefined; runFolder: string; strict?: boolean | undefined }
type TestCard = FailureCard & { test: CardTest }
type ProblemItem = { summary: string; location: SourceLocation | undefined; message: string; label?: string; card?: TestCard }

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
      const format: CiReportOptions = { record, runFolder: options.runFolder, strict: options.strict, redactText: context?.redactText }
      if (options.annotate) {
        const annotations = formatGitHubAnnotations(result, { ...format, workspace: options.workspace })
        if (annotations !== '') options.stdout.write(annotations)
      }
      if (options.summaryFile !== undefined) appendFileSync(options.summaryFile, `\n${formatGitHubSummary(result, format)}`, 'utf8')
    },
  }
}

/** Formats one GitHub Actions `::error` workflow command for each failed check, with its file and line. */
export function formatGitHubAnnotations(result: RunResult, options: CiReportOptions & { workspace?: string | undefined }): string {
  const redact = options.redactText ?? ((text: string) => text)
  const rootDir = canonical(options.record.started?.rootDir)
  const workspace = canonical(options.workspace)
  const annotate = (command: 'error' | 'warning') => (location: SourceLocation | undefined, message: string): string =>
    `::${command}${location === undefined ? '' : ` file=${escapeProperty(annotationFile(location.file, rootDir, workspace))},line=${location.line}`}::${escapeData(message)}`
  const emit = annotate('error')
  const lines = problemItems(result, options).flatMap((item) => {
    // An unsteady test does not fail the run, so its first failure is a warning.
    if (item.card !== undefined) return testAnnotations(item.card, item.label ?? '', item.message, options.record, redact, annotate(item.card.test.status === 'unsteady' ? 'warning' : 'error'))
    return [emit(item.location, item.label === undefined ? item.message : `${item.label}: ${item.message}`)]
  })
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`
}

/** Formats a short markdown summary table of counts, followed by one row per test or file that did not pass. */
export function formatGitHubSummary(result: RunResult, options: CiReportOptions): string {
  const tests = result.files.flatMap((file) => file.tests)
  const counted = testsRows(result.counts, { warned: countWarned(tests), raw: countRawPassed(tests) }, '')
  const files = fileProblemCounts(result)
  const notes = runNotes(result)
  const exit = `${result.exitCode}${notes.length === 0 ? '' : ` · ${notes.join(', ')}`}`
  const headers = [...counted.map(([label]) => label), ...(files.length === 0 ? [] : ['Files']), 'Time', 'Exit']
  const values = [...counted.map(([, value]) => value), ...(files.length === 0 ? [] : [files.join(' · ')]), formatDuration(result.durationMs), exit]
  const rows = problemItems(result, options).map((item): [string, string] => [item.summary, markdownCell(item.message)])
  const tables = [markdownTable(headers, [values]), ...(rows.length === 0 ? [] : [markdownTable(['Test', 'Message'], rows)])]
  return `### Retest\n\n${tables.join('\n\n')}\n`
}

function problemItems(result: RunResult, options: CiReportOptions): ProblemItem[] {
  const targets = runTargets(options.record, result)
  const redact = options.redactText ?? ((text: string) => text)
  const strict = options.strict === true
  const items: ProblemItem[] = failureCards(result, { record: options.record, runFolder: options.runFolder, targets }).flatMap((card): ProblemItem[] => {
    if (card.test !== undefined) {
      const label = testLabel(card.test, card.variant)
      const where = markdownCode(card.location === undefined ? card.file : formatLine(card.location))
      return [{ summary: `${where} ${markdownCell(label)}`, location: card.location, message: redact(card.failure?.message ?? statusLabel(card.test.status)), label, card }]
    }
    return card.failure === undefined ? [] : [{ summary: markdownCode(card.file), location: card.location ?? { file: card.file, line: 1, column: 1 }, message: redact(card.failure.message) }]
  })
  for (const test of strict ? result.files.flatMap((file) => file.tests) : []) {
    if (test.status !== 'passed' || test.warning === undefined) continue
    const label = testLabel(test, variantLabel(test.variant, targets))
    const location = test.warning.location ?? test.location
    items.push({ summary: `${markdownCode(formatLine(location))} ${markdownCell(label)}`, location, message: redact(test.warning.message), label })
  }
  const problem = runProblem(result, strict)
  if (problem !== undefined) items.push({ summary: 'Run', location: problem.location, message: redact(problem.message) })
  return items
}

function testAnnotations(card: TestCard, label: string, fallback: string, record: RunRecord, redact: (text: string) => string, emit: (location: SourceLocation | undefined, message: string) => string): string[] {
  const testRecord = record.test(card.test.testId, card.test.variantKey, card.test.repeat)
  const checks = (testRecord?.events ?? []).filter((event): event is EventOfType<'assertion.failed'> => event.type === 'assertion.failed' && event.attemptId === card.test.attemptId)
  const lines = checks.map((event) => emit(event.location ?? event.failure.location ?? testRecord?.location ?? card.location, `${label}: ${redact(event.failure.message)}`))
  const covered = card.failure !== undefined && checks.some((event) => event.failure.class === card.failure?.class && event.failure.message === card.failure?.message)
  if (lines.length === 0 || (card.failure !== undefined && !covered)) lines.push(emit(card.location, `${label}: ${fallback}`))
  return lines
}

function annotationFile(file: string, rootDir: string | undefined, workspace: string | undefined): string {
  if (rootDir === undefined || workspace === undefined) return file
  const joined = relativePosixPath(workspace, resolve(rootDir, file))
  return joined === '' || joined === '..' || joined.startsWith('../') || isAbsolute(joined) ? file : joined
}

function canonical(path: string | undefined): string | undefined {
  if (path === undefined) return undefined
  try { return realpathSync(path) } catch { return resolve(path) }
}

function markdownCode(text: string): string {
  const escaped = singleLine(text).replaceAll('|', '\\|')
  const ticks = '`'.repeat(Math.max(0, ...[...escaped.matchAll(/`+/g)].map(([run]) => run.length)) + 1)
  const pad = /^[` ]|[` ]$/.test(escaped) ? ' ' : ''
  return `${ticks}${pad}${escaped}${pad}${ticks}`
}

const escapeProperty = (text: string): string => printable(text).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A').replaceAll(':', '%3A').replaceAll(',', '%2C')
const escapeData = (text: string): string => singleLine(text).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
const markdownTable = (headers: readonly string[], rows: readonly (readonly string[])[]): string => [headers, headers.map(() => '---'), ...rows].map((row) => `| ${row.join(' | ')} |`).join('\n')
const markdownCell = (text: string): string => singleLine(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/[\\`*_~[\]!|]/g, '\\$&')
