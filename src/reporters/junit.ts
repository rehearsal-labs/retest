import type { SourceLocation } from '../protocol/failures.ts'
import type { FileResult, RunResult, TestResult } from '../protocol/result.ts'
import type { Reporter } from './reporter.ts'
import type { Writer } from './style.ts'
import { join } from 'node:path'
import { formatLine } from '../protocol/location.ts'
import { describeRawAccess, rawAccessTitle } from '../protocol/raw-access.ts'
import { warningLines } from '../protocol/warnings.ts'
import { junitFile } from '../store/artifacts.ts'
import { describeFileProblem, fileProblemOf, runProblem, testCard, type CardOptions, type CiReportOptions } from './failure-card.ts'
import { messageLines, printable, singleLine, statusLabel, testLabel } from './format.ts'
import { writeReport } from './html/write-report.ts'
import { RunRecord } from './run-record.ts'
import { runTargets, variantLabel } from './targets.ts'

export type JunitReporterOptions = { terminal: Reporter; stdout: Writer; runFolder: string; directory: string; strict?: boolean | undefined }
type CaseEntry = { kind: 'passed' | 'failure' | 'error' | 'skipped'; durationMs: number; xml: string }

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
      const xml = renderJunitXml(result, { record, runFolder: options.runFolder, strict: options.strict, redactText: context?.redactText })
      writeReport(options.directory, xml, junitFile)
      options.stdout.write(`  Report  ${join(options.runFolder, junitFile)}\n\n`)
    },
  }
}

/** Renders one JUnit XML document: one `testsuite` per file and one `testcase` per test and target. */
export function renderJunitXml(result: RunResult, options: CiReportOptions): string {
  const targets = runTargets(options.record, result)
  const redact = options.redactText ?? ((text: string) => text)
  const strict = options.strict === true
  const cardOptions: CardOptions = { record: options.record, runFolder: options.runFolder, targets }
  const reportFolder = redact(options.runFolder)

  const failureXml = (tag: 'failure' | 'error' | 'flakyFailure', type: string, message: string, location?: SourceLocation): string => {
    const shown = redact(message)
    const lines = [...messageLines(shown), ...(location === undefined ? [] : [`Location: ${formatLine(location)}`]), `Report: ${reportFolder}`]
    return `<${tag} message="${xmlAttr(singleLine(shown))}" type="${xmlAttr(type)}">${xmlText(lines.join('\n'))}</${tag}>`
  }
  type FailedCase = { kind: 'failure' | 'error'; classname: string; name: string; durationMs: number; type: string; message: string; location: SourceLocation | undefined }
  const failureCase = ({ kind, classname, name, durationMs, type, message, location }: FailedCase): CaseEntry => {
    return { kind, durationMs, xml: testCaseXml(classname, name, durationMs, failureXml(kind, type, message, location)) }
  }

  const testCase = (test: TestResult): CaseEntry => {
    const name = testLabel(test, variantLabel(test.variant, targets))
    if (test.status === 'skipped') return { kind: 'skipped', durationMs: test.durationMs, xml: testCaseXml(test.file, name, test.durationMs, '<skipped/>') }
    if (test.status === 'passed') {
      if (strict && test.warning !== undefined) return failureCase({ kind: 'failure', classname: test.file, name, durationMs: test.durationMs, type: test.warning.rule, message: test.warning.message, location: test.warning.location ?? test.location })
      const raw = test.rawAccess === undefined ? [] : [`${rawAccessTitle}: ${describeRawAccess(test.rawAccess)}`]
      const notes = [...warningLines(test), ...raw].flatMap((line) => messageLines(redact(line)))
      return { kind: 'passed', durationMs: test.durationMs, xml: testCaseXml(test.file, name, test.durationMs, notes.length === 0 ? undefined : `<system-out>${xmlText(notes.join('\n'))}</system-out>`) }
    }
    const card = testCard(test, cardOptions)
    const message = [card.failure?.message ?? statusLabel(test.status), ...card.cleanupFailures.map((item) => item.message)].join('\n')
    const type = card.failure?.class ?? test.status
    // An unsteady test is no failure of the run, and keeps its first attempt's failure beside it.
    if (test.status === 'unsteady') return { kind: 'passed', durationMs: test.durationMs, xml: testCaseXml(test.file, name, test.durationMs, failureXml('flakyFailure', type, message, card.location ?? test.location)) }
    return failureCase({ kind: test.status === 'failed' ? 'failure' : 'error', classname: test.file, name, durationMs: test.durationMs, type, message, location: card.location ?? test.location })
  }

  const fileCases = (file: FileResult): CaseEntry[] => {
    const problem = fileProblemOf(file)
    const edge = (kind: 'collection' | 'process'): CaseEntry[] =>
      problem === kind && file.failure !== undefined ? [failureCase({ kind: 'error', classname: file.file, name: describeFileProblem(kind), durationMs: 0, type: file.failure.class, message: file.failure.message, location: file.failure.location })] : []
    return [...edge('collection'), ...file.tests.map(testCase), ...edge('process')]
  }

  const suites = result.files.map((file) => ({ name: file.file, cases: fileCases(file) }))
  const problem = runProblem(result, strict)
  if (problem !== undefined) suites.push({ name: 'retest', cases: [failureCase({ kind: 'error', classname: 'retest', name: 'run', durationMs: result.durationMs, type: problem.class, message: problem.message, location: problem.location })] })
  const all = suites.flatMap((suite) => suite.cases)
  const body = suites.map(({ name, cases }) => {
    const durationMs = cases.reduce((sum, entry) => sum + entry.durationMs, 0)
    return `  <testsuite name="${xmlAttr(name)}" ${caseAttrs(cases, durationMs)}>\n${cases.length === 0 ? '' : `${cases.map((entry) => entry.xml).join('\n')}\n`}  </testsuite>`
  }).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites ${caseAttrs(all, result.durationMs)}>\n${body === '' ? '' : `${body}\n`}</testsuites>\n`
}

function testCaseXml(classname: string, name: string, durationMs: number, body?: string): string {
  const open = `    <testcase classname="${xmlAttr(classname)}" name="${xmlAttr(name)}" time="${seconds(durationMs)}"`
  return body === undefined ? `${open}/>` : `${open}>\n      ${body}\n    </testcase>`
}

function caseAttrs(cases: readonly CaseEntry[], durationMs: number): string {
  const count = (kind: CaseEntry['kind']): number => cases.filter((entry) => entry.kind === kind).length
  return `tests="${cases.length}" failures="${count('failure')}" errors="${count('error')}" skipped="${count('skipped')}" time="${seconds(durationMs)}"`
}

const seconds = (milliseconds: number): string => (milliseconds / 1000).toFixed(3)
// XML 1.0 forbids C0 controls other than TAB, LF and CR, and U+FFFE/U+FFFF; `toWellFormed` handles lone surrogates.
const forbiddenXml = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g
const xmlText = (text: string): string => text.toWellFormed().replace(forbiddenXml, '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const xmlAttr = (text: string): string => xmlText(printable(text)).replaceAll('"', '&quot;').replaceAll("'", '&apos;')
