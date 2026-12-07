import type { Failure, SourceLocation } from '../protocol/failures.ts'
import type { FileResult, RunResult, TestResult } from '../protocol/result.ts'
import type { Reporter } from './reporter.ts'
import type { Writer } from './style.ts'
import type { RunTargets } from './targets.ts'
import { randomUUID } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { formatLine } from '../protocol/location.ts'
import { junitFile } from '../store/artifacts.ts'
import { describeFileProblem, fileProblemOf, runFailureToShow, testCard, type CardOptions } from './failure-card.ts'
import { messageLines, printable, singleLine, statusLabel, titleWithin } from './format.ts'
import { RunRecord } from './run-record.ts'
import { runTargets, variantLabel } from './targets.ts'

export type JunitReporterOptions = { terminal: Reporter; stdout: Writer; runFolder: string; directory: string; strict?: boolean }
export type JunitRenderOptions = { record: RunRecord; runFolder: string; strict?: boolean; redactText?: (text: string) => string }

type CaseEntry = { kind: 'passed' | 'failure' | 'error' | 'skipped'; durationMs: number; xml: string }
type SuiteEntry = { name: string; cases: CaseEntry[] }
type BuildContext = { cardOptions: CardOptions; targets: RunTargets; reportFolder: string; strict: boolean; redact: (text: string) => string }

/** Prints the terminal report and writes `junit.xml` into the run folder when the run ends. */
export function createJunitReporter(options: JunitReporterOptions): Reporter {
  const record = new RunRecord()
  return {
    name: 'junit',
    async onEvent(event) {
      record.add(event)
      await options.terminal.onEvent(event)
      if (event.type === 'test.finished') record.release(event)
    },
    async onRunEnd(result, context) {
      await options.terminal.onRunEnd(result, context)
      if (context?.redactEvent !== undefined) record.redactKept(context.redactEvent)
      const xml = renderJunitXml(result, { record, runFolder: options.runFolder, ...(options.strict === undefined ? {} : { strict: options.strict }), ...(context === undefined ? {} : { redactText: context.redactText }) })
      writeJunit(options.directory, xml)
      options.stdout.write(`  Report  ${join(options.runFolder, junitFile)}\n\n`)
    },
  }
}

/** Renders one JUnit XML document: one `testsuite` per file and one `testcase` per test and target. */
export function renderJunitXml(result: RunResult, options: JunitRenderOptions): string {
  const targets = runTargets(options.record, result)
  const redact = options.redactText ?? ((text: string) => text)
  const strict = options.strict === true
  const context: BuildContext = { cardOptions: { record: options.record, runFolder: options.runFolder, targets }, targets, reportFolder: redact(options.runFolder), strict, redact }
  const suites = result.files.map((file) => buildSuite(file, context))
  const strictFailed = strict && result.files.some((file) => file.tests.some((test) => test.status === 'passed' && test.warning !== undefined))
  const runFailure = runFailureToShow(result)
  if (runFailure !== undefined && !(strictFailed && runFailure.class === 'no_assertions')) {
    suites.push({ name: 'retest', cases: [failureCase('error', 'retest', 'run', result.durationMs, runFailure.class, runFailure.message, runFailure.location, context)] })
  }
  const totals = countCases(suites.flatMap((suite) => suite.cases))
  const body = suites.map(renderSuite).join('\n')
  const open = `<testsuites tests="${totals.tests}" failures="${totals.failures}" errors="${totals.errors}" skipped="${totals.skipped}" time="${seconds(result.durationMs)}">`
  return `<?xml version="1.0" encoding="UTF-8"?>\n${open}\n${body === '' ? '' : `${body}\n`}</testsuites>\n`
}

function buildSuite(file: FileResult, context: BuildContext): SuiteEntry {
  const problem = fileProblemOf(file)
  const fileCase = (kind: 'collection' | 'process'): CaseEntry[] =>
    problem === kind && file.failure !== undefined ? [failureCase('error', file.file, describeFileProblem(kind), 0, file.failure.class, file.failure.message, file.failure.location, context)] : []
  return { name: file.file, cases: [...fileCase('collection'), ...file.tests.map((test) => buildTestCase(test, context)), ...fileCase('process')] }
}

function buildTestCase(test: TestResult, context: BuildContext): CaseEntry {
  const label = variantLabel(test.variant, context.targets)
  const name = `${titleWithin(test.name, test.describePath)}${label === undefined ? '' : ` [${label}]`}`
  if (test.status === 'skipped') {
    return { kind: 'skipped', durationMs: test.durationMs, xml: `    <testcase classname="${xmlAttr(test.file)}" name="${xmlAttr(name)}" time="${seconds(test.durationMs)}">\n      <skipped/>\n    </testcase>` }
  }
  if (test.status === 'passed') {
    if (context.strict && test.warning !== undefined) {
      return failureCase('failure', test.file, name, test.durationMs, test.warning.rule, test.warning.message, test.warning.location ?? test.location, context)
    }
    return { kind: 'passed', durationMs: test.durationMs, xml: `    <testcase classname="${xmlAttr(test.file)}" name="${xmlAttr(name)}" time="${seconds(test.durationMs)}"/>` }
  }
  const card = testCard(test, context.cardOptions)
  const kind: 'failure' | 'error' = test.status === 'failed' ? 'failure' : 'error'
  const message = joinFailures(card.failure, card.cleanupFailures, test.status)
  return failureCase(kind, test.file, name, test.durationMs, card.failure?.class ?? test.status, message, card.location ?? test.location, context)
}

function joinFailures(primary: Failure | undefined, cleanup: readonly Failure[], status: TestResult['status']): string {
  return [primary?.message ?? statusLabel(status), ...cleanup.map((item) => item.message)].join('\n')
}

function failureCase(kind: 'failure' | 'error', classname: string, name: string, durationMs: number, type: string, raw: string, location: SourceLocation | undefined, context: BuildContext): CaseEntry {
  const message = context.redact(raw)
  const lines = [...messageLines(message), ...(location === undefined ? [] : [`Location: ${formatLine(location)}`]), `Report: ${context.reportFolder}`]
  const xml = `    <testcase classname="${xmlAttr(classname)}" name="${xmlAttr(name)}" time="${seconds(durationMs)}">\n      <${kind} message="${xmlAttr(singleLine(message))}" type="${xmlAttr(type)}">${xmlText(lines.join('\n'))}</${kind}>\n    </testcase>`
  return { kind, durationMs, xml }
}

function renderSuite(suite: SuiteEntry): string {
  const counts = countCases(suite.cases)
  const durationMs = suite.cases.reduce((sum, entry) => sum + entry.durationMs, 0)
  const open = `  <testsuite name="${xmlAttr(suite.name)}" tests="${counts.tests}" failures="${counts.failures}" errors="${counts.errors}" skipped="${counts.skipped}" time="${seconds(durationMs)}">`
  return `${open}\n${suite.cases.length === 0 ? '' : `${suite.cases.map((entry) => entry.xml).join('\n')}\n`}  </testsuite>`
}

function countCases(cases: readonly CaseEntry[]): { tests: number; failures: number; errors: number; skipped: number } {
  const count = (kind: CaseEntry['kind']): number => cases.filter((entry) => entry.kind === kind).length
  return { tests: cases.length, failures: count('failure'), errors: count('error'), skipped: count('skipped') }
}

function writeJunit(directory: string, xml: string): void {
  const target = join(directory, junitFile)
  const temporary = join(directory, `${junitFile}.${randomUUID()}.partial`)
  writeFileSync(temporary, xml, { flag: 'wx' })
  try {
    renameSync(temporary, target)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

const seconds = (milliseconds: number): string => (milliseconds / 1000).toFixed(3)
const xmlText = (text: string): string => text.toWellFormed().replaceAll('\ufffe', '\\ufffe').replaceAll('\uffff', '\\uffff').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const xmlAttr = (text: string): string => xmlText(printable(text)).replaceAll('"', '&quot;').replaceAll("'", '&apos;')
