import type { EventBody, RetestEvent } from '../../src/protocol/events.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { RunResult } from '../../src/protocol/result.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { gitHubStepSummary, isGitHubActions } from '../../src/cli/continuous-integration.ts'
import { truncateText } from '../../src/protocol/failures.ts'
import { testId } from '../../src/protocol/run-folder.ts'
import { mustCheckWarning } from '../../src/protocol/warnings.ts'
import { createGitHubReporter, formatGitHubAnnotations, formatGitHubSummary } from '../../src/reporters/github.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { createJunitReporter, renderJunitXml } from '../../src/reporters/junit.ts'
import { recordEvents } from '../../src/reporters/run-record.ts'
import { fakeCli, playing } from './cli-fixtures.ts'
import {
  browserPath,
  capture,
  cleanupFailureRun,
  collectionFailureRun,
  failingRun,
  file,
  lostBrowserRun,
  passingRun,
  plain,
  projectFolder,
  resultOf,
  savesTask,
  stamp,
  temporaryFolder,
} from './reporters-fixtures.ts'
import { variantProject, variantRun } from './reporters-variant-fixtures.ts'

const here = dirname(fileURLToPath(import.meta.url))
const expectedJunitPath = join(here, 'fixtures', 'junit-expected.xml')

function validateXml(xml: string): void {
  execFileSync('xmllint', ['--noout', '-'], { input: xml, encoding: 'utf8' })
}

function mixedEvents(rootDir: string): { events: RetestEvent[]; result: RunResult } {
  const base = failingRun(rootDir)
  const finished = base.at(-1)
  assert.ok(finished?.type === 'run.finished')
  const archived = testId(file, 'archives a task')
  const body = base.slice(0, -1).map((event) => {
    if (event.type !== 'collection.completed') return event
    return {
      ...event,
      tests: [...event.tests, { testId: archived, name: 'archives a task', location: { file, line: 15, column: 1 }, skip: true as const }],
    }
  })
  const bodies: EventBody[] = [
    ...body,
    { type: 'test.finished', testId: archived, attemptId: 'attempt-3', session: 'page', status: 'skipped', durationMs: 0, assertionCount: 0 },
    {
      type: 'run.finished',
      status: 'failed',
      exitCode: 1,
      complete: true,
      counts: { passed: 1, failed: 1, error: 0, notRun: 0, inconclusive: 0, skipped: 1 },
      durationMs: 6504,
    },
  ]
  const events = stamp(bodies)
  return { events, result: resultOf(events) }
}

function warnedRun(rootDir: string, strict: boolean): { events: RetestEvent[]; result: RunResult } {
  const warning = mustCheckWarning('no_checks', { file, line: 3, column: 1 })
  const events = passingRun(rootDir).map((event): RetestEvent => {
    if (event.type === 'test.finished' && event.testId === savesTask) return { ...event, assertionCount: 0, warning }
    if (event.type === 'run.finished' && strict) {
      return {
        ...event,
        status: 'error',
        exitCode: 2,
        failure: { class: 'no_assertions', message: '1 test passed with a warning, and this run is strict. Retest does not accept these tests as proof.', details: { rule: 'R2', warned: 1 } },
      }
    }
    return event
  })
  return { events, result: resultOf(events) }
}

describe('JUnit XML report', () => {
  test('matches the expected XML for a run with a passed, a failed and a skipped test, and passes xmllint', () => {
    const { events, result } = mixedEvents(projectFolder())
    const xml = renderJunitXml(result, { record: recordEvents(events), runFolder: '.retest/runs/2026-09-30T09-15-00.000Z' })
    const expected = readFileSync(expectedJunitPath, 'utf8')
    assert.equal(xml, expected)
    validateXml(xml)
  })

  test('writes one testcase per test and target, and passes xmllint', () => {
    const events = variantRun(variantProject())
    const xml = renderJunitXml(resultOf(events), { record: recordEvents(events), runFolder: '.retest/runs/variants' })
    assert.match(xml, /<testsuite name="tests\/tasks\.retest\.ts" tests="4" failures="1" errors="0" skipped="0"/)
    assert.match(xml, /name="tasks › saves a task \[web=chromium\]"/)
    assert.match(xml, /name="tasks › saves a task \[web=pixel \(emulated\)\]"/)
    assert.match(xml, /Report: \.retest\/runs\/variants<\/failure>/)
    validateXml(xml)
  })

  test('marks a rule warning as a failure only when the run is strict', () => {
    const root = projectFolder()
    const nonStrict = warnedRun(root, false)
    const plainXml = renderJunitXml(nonStrict.result, { record: recordEvents(nonStrict.events), runFolder: 'run', strict: false })
    assert.match(plainXml, /<testsuites tests="2" failures="0" errors="0" skipped="0"/)
    assert.doesNotMatch(plainXml, /<failure/)
    validateXml(plainXml)

    const strictRun = warnedRun(root, true)
    const strictXml = renderJunitXml(strictRun.result, { record: recordEvents(strictRun.events), runFolder: 'run', strict: true })
    assert.match(strictXml, /<testsuites tests="2" failures="1" errors="0" skipped="0"/)
    assert.match(strictXml, /<failure message="Warning: R2 must-check There are no checks in this test\./)
    assert.match(strictXml, /type="R2">Warning: R2 must-check\nThere are no checks in this test\./)
    assert.match(strictXml, /Report: run<\/failure>/)
    validateXml(strictXml)

    // An advisory AI check's warning never turns into a failure, even in a strict run.
    const advisoryResult = structuredClone(resultOf(passingRun(root)))
    const first = advisoryResult.files[0]?.tests[0]
    assert.ok(first !== undefined)
    first.evaluations = [{ checkId: 'eval-1', source: 'test', mode: 'advisory', verdict: 'fail', criteria: [{ id: 'c1', requirement: 'looks good', verdict: 'fail' }], criteriaSha256: '0'.repeat(64), evidence: [], durationMs: 5, warning: 'The advisory AI check eval-1 failed.' }]
    const advisoryXml = renderJunitXml(advisoryResult, { record: recordEvents(passingRun(root)), runFolder: 'run', strict: true })
    assert.match(advisoryXml, /<testsuites tests="2" failures="0" errors="0" skipped="0"/)
    assert.doesNotMatch(advisoryXml, /<failure/)
    validateXml(advisoryXml)
  })

  test('records errors, not_run tests, cleanup failures, collection failures and XML-escaped text validly', () => {
    const root = projectFolder()
    for (const events of [lostBrowserRun(root), cleanupFailureRun(root), collectionFailureRun(root)]) {
      const xml = renderJunitXml(resultOf(events), { record: recordEvents(events), runFolder: 'run' })
      assert.match(xml, /<error /)
      validateXml(xml)
    }

    const odd = failingRun(root, { expected: 'A & B <tag>', actual: 'bad\u001b[31m\uffff\'quote"' })
    const oddXml = renderJunitXml(resultOf(odd), { record: recordEvents(odd), runFolder: 'run/<id>&"1"' })
    assert.match(oddXml, /&amp;/)
    assert.match(oddXml, /&lt;tag&gt;/)
    assert.match(oddXml, /\\u001b/)
    validateXml(oddXml)
  })

  test('redacts secrets learned late before writing junit.xml', async () => {
    const root = projectFolder()
    const folder = temporaryFolder()
    const secretValue = 'cobalt-meadow-9182'
    const events = failingRun(root, { expected: 'public', actual: `leaked ${secretValue}` })
    const stdout = capture()
    const human = createHumanReporter({ stdout, stderr: capture(), color: false, runFolder: 'out' })
    const reporter = createJunitReporter({ terminal: human, stdout, runFolder: 'out', directory: folder })
    for (const event of events) await reporter.onEvent(event)
    const redactText = (text: string): string => text.replaceAll(secretValue, '{{token}}')
    const redactEvent = (event: RetestEvent): RetestEvent => JSON.parse(redactText(JSON.stringify(event))) as RetestEvent
    await reporter.onRunEnd(resultOf(events), { redactText, redactEvent })
    const xml = readFileSync(join(folder, 'junit.xml'), 'utf8')
    assert.ok(!xml.includes(secretValue), xml)
    assert.ok(xml.includes('{{token}}'), xml)
    validateXml(xml)
  })
})

describe('GitHub Actions annotations and summary', () => {
  test('detects GITHUB_ACTIONS and GITHUB_STEP_SUMMARY from environment', () => {
    assert.equal(isGitHubActions({ GITHUB_ACTIONS: 'true' }), true)
    assert.equal(isGitHubActions({ GITHUB_ACTIONS: '1' }), true)
    for (const off of [{}, { GITHUB_ACTIONS: '' }, { GITHUB_ACTIONS: '0' }, { GITHUB_ACTIONS: 'false' }]) {
      assert.equal(isGitHubActions(off), false)
    }
    assert.equal(gitHubStepSummary({ GITHUB_STEP_SUMMARY: '/tmp/summary.md' }), '/tmp/summary.md')
    assert.equal(gitHubStepSummary({ GITHUB_STEP_SUMMARY: '  ' }), undefined)
    assert.equal(gitHubStepSummary({}), undefined)
  })

  test('emits one workflow error per failed check, including multiple soft assertions', () => {
    const root = projectFolder()
    const firstFailure: Failure = { class: 'check_failed', message: 'First check: 50%, failed\nsecond line', location: { file, line: 5, column: 3 } }
    const secondFailure: Failure = { class: 'check_failed', message: 'Second check <div class="a"> | broken', location: { file, line: 7, column: 3 } }
    const base = failingRun(root)
    const softEvent: EventBody = {
      type: 'assertion.failed',
      testId: savesTask,
      attemptId: 'attempt-1',
      session: 'page',
      matcher: 'toHaveText',
      expected: truncateText('a'),
      actual: truncateText('b'),
      attempts: 1,
      durationMs: 10,
      location: { file, line: 5, column: 3 },
      soft: true,
      failure: firstFailure,
    }
    const patched = base.flatMap((event): EventBody[] => {
      if (event.type === 'assertion.failed') return [softEvent, { ...event, location: { file, line: 7, column: 3 }, failure: secondFailure }]
      if (event.type === 'test.finished' && event.testId === savesTask) return [{ ...event, failure: secondFailure }]
      return [event]
    })
    const events = stamp(patched)
    const result = resultOf(events)
    const record = recordEvents(events)
    const annotations = formatGitHubAnnotations(result, { record, runFolder: 'run' })
    assert.equal(
      annotations,
      [
        '::error file=examples/task.retest.ts,line=5::saves a task: First check: 50%25, failed second line',
        '::error file=examples/task.retest.ts,line=7::saves a task: Second check <div class="a"> | broken',
      ].join('\n') + '\n',
    )

    const summary = formatGitHubSummary(result, { record, runFolder: 'run' })
    assert.equal(
      summary,
      [
        '### Retest',
        '',
        '| Passed | Failed | Errors | Skipped | Not run | Time |',
        '| --- | --- | --- | --- | --- | --- |',
        '| 1 | 1 | 0 | 0 | 0 | 6.1s |',
        '',
        '| Test | Message |',
        '| --- | --- |',
        '| `examples/task.retest.ts:7` saves a task | Second check &lt;div class="a"&gt; \\| broken |',
        '',
      ].join('\n'),
    )
  })

  test('handles strict warnings, passing runs, appends to summary file, and redacts secrets', async () => {
    const root = projectFolder()
    const summaryPath = join(temporaryFolder(), 'summary.md')
    writeFileSync(summaryPath, 'Prior step summary\n')

    const passing = passingRun(root)
    assert.equal(formatGitHubAnnotations(resultOf(passing), { record: recordEvents(passing), runFolder: 'run' }), '')

    const secretValue = 'amber-sparrow-4410'
    const events = failingRun(root, { expected: 'clean', actual: `secret ${secretValue}` })
    const stdout = capture()
    const reporter = createGitHubReporter({ stdout, annotate: true, summaryFile: summaryPath, runFolder: 'run' })
    for (const event of events) await reporter.onEvent(event)
    const redactText = (text: string): string => text.replaceAll(secretValue, '{{secret}}')
    const redactEvent = (event: RetestEvent): RetestEvent => JSON.parse(redactText(JSON.stringify(event))) as RetestEvent
    await reporter.onRunEnd(resultOf(events), { redactText, redactEvent })

    assert.ok(!stdout.text.includes(secretValue), stdout.text)
    assert.match(stdout.text, /::error file=examples\/task\.retest\.ts,line=7::saves a task: Expected the text "clean", received "secret \{\{secret\}\}"\./)
    const written = readFileSync(summaryPath, 'utf8')
    assert.ok(written.startsWith('Prior step summary\n\n### Retest\n'), written)
    assert.ok(!written.includes(secretValue), written)
    assert.ok(written.includes('{{secret}}'), written)

    const strict = warnedRun(root, true)
    assert.match(formatGitHubAnnotations(strict.result, { record: recordEvents(strict.events), runFolder: 'run', strict: true }), /::error file=examples\/task\.retest\.ts,line=3::saves a task: Warning: R2 must-check/)
    const strictSummary = formatGitHubSummary(strict.result, { record: recordEvents(strict.events), runFolder: 'run', strict: true })
    assert.match(strictSummary, /\| 1 \| 1 \| 0 \| 0 \| 0 \|/)
    assert.match(strictSummary, /`examples\/task\.retest\.ts:3` saves a task/)
  })
})

describe('CLI wiring for JUnit and GitHub Actions', () => {
  test('retest run --reporter junit writes junit.xml, prints human output and notes where the file is', async () => {
    const root = projectFolder()
    mkdirSync(join(root, 'junit-out'), { recursive: true })
    const events = failingRun(root)
    const fake = fakeCli({ cwd: root, runFiles: playing(events) })
    const code = await fake.cli(['run', file, '--browser', browserPath, '--output', 'junit-out', '--reporter', 'junit'])
    assert.equal(code, 1, fake.stderr.text)
    const printed = plain(fake.stdout.text)
    assert.match(printed, /✗ saves a task {2}5\.6s/)
    assert.ok(printed.endsWith(`Exit    1\n\n  Report  ${join('junit-out', 'junit.xml')}\n\n`), printed)
    const xml = readFileSync(join(root, 'junit-out', 'junit.xml'), 'utf8')
    assert.match(xml, /<testcase classname="examples\/task\.retest\.ts" name="saves a task"/)
    validateXml(xml)
  })

  test('GITHUB_ACTIONS prints annotations on non-jsonl reporters and keeps jsonl stdout valid JSON lines', async () => {
    const root = projectFolder()
    const summaryPath = join(temporaryFolder(), 'step-summary.md')
    const events = failingRun(root)

    const humanRun = fakeCli({ cwd: root, env: { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summaryPath }, runFiles: playing(events) })
    assert.equal(await humanRun.cli(['run', file, '--browser', browserPath]), 1)
    assert.match(humanRun.stdout.text, /::error file=examples\/task\.retest\.ts,line=7::saves a task: /)
    assert.match(readFileSync(summaryPath, 'utf8'), /\| `examples\/task\.retest\.ts:7` saves a task \|/)

    const jsonlSummary = join(temporaryFolder(), 'jsonl-summary.md')
    const jsonlRun = fakeCli({ cwd: root, env: { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: jsonlSummary }, runFiles: playing(events) })
    assert.equal(await jsonlRun.cli(['run', file, '--browser', browserPath, '--reporter', 'jsonl']), 1)
    for (const line of jsonlRun.stdout.text.trim().split('\n')) assert.doesNotThrow(() => JSON.parse(line), line)
    assert.ok(!jsonlRun.stdout.text.includes('::error'), jsonlRun.stdout.text)
    assert.match(readFileSync(jsonlSummary, 'utf8'), /### Retest/)
  })
})
