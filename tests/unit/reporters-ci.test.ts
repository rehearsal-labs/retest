import type { EventBody, RetestEvent } from '../../src/protocol/events.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { RunResult } from '../../src/protocol/result.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { gitHubStepSummary, gitHubWorkspace, isGitHubActions } from '../../src/cli/continuous-integration.ts'
import { truncateText } from '../../src/protocol/failures.ts'
import { rawAccessStamp } from '../../src/protocol/raw-access.ts'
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

  test('marks a rule warning as a failure only when the run is strict, and notes non-strict warnings and raw access', () => {
    const root = projectFolder()
    const nonStrict = warnedRun(root, false)
    const plainXml = renderJunitXml(nonStrict.result, { record: recordEvents(nonStrict.events), runFolder: 'run', strict: false })
    assert.match(plainXml, /<testsuites tests="2" failures="0" errors="0" skipped="0"/)
    assert.doesNotMatch(plainXml, /<failure/)
    assert.match(plainXml, /<system-out>Warning: R2 must-check\nThere are no checks in this test\./)
    validateXml(plainXml)

    const strictRun = warnedRun(root, true)
    const strictXml = renderJunitXml(strictRun.result, { record: recordEvents(strictRun.events), runFolder: 'run', strict: true })
    assert.match(strictXml, /<testsuites tests="2" failures="1" errors="0" skipped="0"/)
    assert.match(strictXml, /<failure message="Warning: R2 must-check There are no checks in this test\./)
    assert.match(strictXml, /type="R2">Warning: R2 must-check\nThere are no checks in this test\./)
    assert.match(strictXml, /Report: run<\/failure>/)
    assert.doesNotMatch(strictXml, /<testsuite name="retest"/)
    validateXml(strictXml)

    // An advisory AI check's warning never turns into a failure, even in a strict run, and is noted in system-out.
    const advisoryResult = structuredClone(resultOf(passingRun(root)))
    const first = advisoryResult.files[0]?.tests[0]
    assert.ok(first !== undefined)
    first.evaluations = [{ checkId: 'eval-1', source: 'test', mode: 'advisory', verdict: 'fail', criteria: [{ id: 'c1', requirement: 'looks good', verdict: 'fail' }], criteriaSha256: '0'.repeat(64), evidence: [], durationMs: 5, warning: 'The advisory AI check eval-1 failed.' }]
    const advisoryXml = renderJunitXml(advisoryResult, { record: recordEvents(passingRun(root)), runFolder: 'run', strict: true })
    assert.match(advisoryXml, /<testsuites tests="2" failures="0" errors="0" skipped="0"/)
    assert.doesNotMatch(advisoryXml, /<failure/)
    assert.match(advisoryXml, /<system-out>The advisory AI check eval-1 failed\.<\/system-out>/)
    validateXml(advisoryXml)

    // A raw-access pass carries its note in system-out too.
    const rawResult = structuredClone(resultOf(passingRun(root)))
    const rawTest = rawResult.files[0]?.tests[0]
    assert.ok(rawTest !== undefined)
    rawTest.rawAccess = rawAccessStamp()
    const rawXml = renderJunitXml(rawResult, { record: recordEvents(passingRun(root)), runFolder: 'run' })
    assert.match(rawXml, /<system-out>raw Playwright access used: /)
    validateXml(rawXml)
  })

  test('records errors, not_run tests, cleanup failures, collection failures and XML-escaped text validly', () => {
    const root = projectFolder()
    for (const events of [lostBrowserRun(root), cleanupFailureRun(root), collectionFailureRun(root)]) {
      const xml = renderJunitXml(resultOf(events), { record: recordEvents(events), runFolder: 'run' })
      assert.match(xml, /<error /)
      validateXml(xml)
    }

    const odd = failingRun(root, { expected: 'A & B <tag>', actual: 'bad\u001b[31m\uffff\'quote"' })
    const oddResult = structuredClone(resultOf(odd))
    const oddTest = oddResult.files[0]?.tests[0]
    assert.ok(oddTest !== undefined)
    oddTest.location = { file: 'tests/a\u0002b.retest.ts', line: 7, column: 3 }
    const oddXml = renderJunitXml(oddResult, { record: recordEvents(odd), runFolder: 'run/a\u0001b/<id>&"1"' })
    assert.match(oddXml, /&amp;/)
    assert.match(oddXml, /&lt;tag&gt;/)
    assert.match(oddXml, /\\u001b/)
    assert.ok(!oddXml.includes('\u0001') && !oddXml.includes('\u0002'), oddXml)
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
  test('detects GITHUB_ACTIONS, GITHUB_STEP_SUMMARY and GITHUB_WORKSPACE from environment', () => {
    assert.equal(isGitHubActions({ GITHUB_ACTIONS: 'true' }), true)
    assert.equal(isGitHubActions({ GITHUB_ACTIONS: '1' }), true)
    for (const off of [{}, { GITHUB_ACTIONS: '' }, { GITHUB_ACTIONS: '0' }, { GITHUB_ACTIONS: 'false' }]) {
      assert.equal(isGitHubActions(off), false)
    }
    assert.equal(gitHubStepSummary({ GITHUB_STEP_SUMMARY: '/tmp/summary.md' }), '/tmp/summary.md')
    assert.equal(gitHubStepSummary({ GITHUB_STEP_SUMMARY: '  ' }), undefined)
    assert.equal(gitHubStepSummary({}), undefined)
    assert.equal(gitHubWorkspace({ GITHUB_WORKSPACE: '/repo' }), '/repo')
    assert.equal(gitHubWorkspace({ GITHUB_WORKSPACE: '  ' }), undefined)
    assert.equal(gitHubWorkspace({}), undefined)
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
        '| Tests | Time | Exit |',
        '| --- | --- | --- |',
        '| 1 failed · 1 passed | 6.1s | 1 |',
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
    assert.match(strictSummary, /\| 1 passed · 1 passed with a warning \| [^\n]+ \| 2 \|/)
    assert.match(strictSummary, /`examples\/task\.retest\.ts:3` saves a task/)

    // Non-strict warned, raw-access and collection-failure runs match the terminal's counts.
    const nonStrict = warnedRun(root, false)
    const nonStrictSummary = formatGitHubSummary(nonStrict.result, { record: recordEvents(nonStrict.events), runFolder: 'run' })
    assert.match(nonStrictSummary, /\| 1 passed · 1 passed with a warning \| [^\n]+ \| 0 \|/)

    const rawResult = structuredClone(resultOf(passing))
    const rawFirst = rawResult.files[0]?.tests[0]
    assert.ok(rawFirst !== undefined)
    rawFirst.rawAccess = rawAccessStamp()
    assert.match(formatGitHubSummary(rawResult, { record: recordEvents(passing), runFolder: 'run' }), /\| 1 passed · 1 passed with raw access \| [^\n]+ \| 0 \|/)

    const broken = collectionFailureRun(root)
    const brokenSummary = formatGitHubSummary(resultOf(broken), { record: recordEvents(broken), runFolder: 'run' })
    assert.match(brokenSummary, /\| Tests \| Files \| Time \| Exit \|/)
    assert.match(brokenSummary, /\| none \| 1 file could not be collected \| [^\n]+ \| 2 · incomplete \|/)
  })

  test('reports a run failure alongside test failures and marks signal-stopped runs in all three outputs', () => {
    const root = projectFolder()
    const failedEvents = failingRun(root)
    const withRunFailure: RunResult = { ...resultOf(failedEvents), failure: { class: 'reporting_failed', message: 'Retest could not write events.jsonl.' } }
    const record = recordEvents(failedEvents)

    const annotations = formatGitHubAnnotations(withRunFailure, { record, runFolder: 'run' })
    assert.match(annotations, /::error file=examples\/task\.retest\.ts,line=7::saves a task: /)
    assert.match(annotations, /\n::error::Retest could not write events\.jsonl\.\n$/)
    const summary = formatGitHubSummary(withRunFailure, { record, runFolder: 'run' })
    assert.match(summary, /\| Run \| Retest could not write events\.jsonl\. \|/)
    const xml = renderJunitXml(withRunFailure, { record, runFolder: 'run' })
    assert.match(xml, /<testsuites tests="3" failures="1" errors="1" skipped="0"/)
    assert.match(xml, /<testsuite name="retest"/)
    validateXml(xml)

    // A run stopped by SIGTERM or SIGINT after its last test passed must never read as passed.
    const passedEvents = passingRun(root)
    const passedRecord = recordEvents(passedEvents)
    for (const [exitCode, expectedMessage] of [[143, 'The run was stopped by SIGTERM.'], [130, 'The run was interrupted.']] as const) {
      const stopped: RunResult = { ...resultOf(passedEvents), status: 'interrupted', exitCode, complete: false }
      assert.equal(formatGitHubAnnotations(stopped, { record: passedRecord, runFolder: 'run' }), `::error::${expectedMessage}\n`)
      const stoppedSummary = formatGitHubSummary(stopped, { record: passedRecord, runFolder: 'run' })
      assert.match(stoppedSummary, new RegExp(`\\| 2 passed \\| [^\\n]+ \\| ${exitCode} · interrupted, incomplete \\|`))
      assert.match(stoppedSummary, new RegExp(`\\| Run \\| ${expectedMessage.replaceAll('.', '\\.')} \\|`))
      const stoppedXml = renderJunitXml(stopped, { record: passedRecord, runFolder: 'run' })
      assert.match(stoppedXml, /<testsuites tests="3" failures="0" errors="1" skipped="0"/)
      assert.match(stoppedXml, new RegExp(`<error message="${expectedMessage.replaceAll('.', '\\.')}" type="interrupted">`))
      validateXml(stoppedXml)
    }
  })

  test('resolves annotation paths against GITHUB_WORKSPACE and escapes markdown in the step summary', () => {
    const failed = failingRun('/repo/web')
    const failedResult = resultOf(failed)
    const failedRecord = recordEvents(failed)
    assert.match(
      formatGitHubAnnotations(failedResult, { record: failedRecord, runFolder: 'run', workspace: '/repo' }),
      /^::error file=web\/examples\/task\.retest\.ts,line=7::saves a task: /,
    )
    assert.match(
      formatGitHubAnnotations(failedResult, { record: failedRecord, runFolder: 'run', workspace: '/other' }),
      /^::error file=examples\/task\.retest\.ts,line=7::saves a task: /,
    )

    // Markdown syntax in test names and failure text is escaped; code spans keep literal entities.
    const mdResult = structuredClone(failedResult)
    const mdTest = mdResult.files[0]?.tests[0]
    assert.ok(mdTest !== undefined && mdTest.failure !== undefined)
    mdTest.name = 'shows [help](https://example.com) and *totals* _now_ ~old~ `x`'
    mdTest.failure = { class: 'check_failed', message: 'Received ![x](https://example.com/p.png) and *bold* | tail', location: { file: 'tests/a&b<c>.retest.ts', line: 7, column: 3 } }
    const mdSummary = formatGitHubSummary(mdResult, { record: recordEvents([]), runFolder: 'run' })
    assert.ok(mdSummary.includes('| `tests/a&b<c>.retest.ts:7` shows \\[help\\](https://example.com) and \\*totals\\* \\_now\\_ \\~old\\~ \\`x\\` | Received \\!\\[x\\](https://example.com/p.png) and \\*bold\\* \\| tail |'), mdSummary)

    // Paths containing backticks or pipes still stay inside a valid code span.
    mdTest.failure = { class: 'check_failed', message: 'Broken', location: { file: 'tests/a`b|c.retest.ts', line: 7, column: 3 } }
    const backtickSummary = formatGitHubSummary(mdResult, { record: recordEvents([]), runFolder: 'run' })
    assert.ok(backtickSummary.includes('| ``tests/a`b\\|c.retest.ts:7`` '), backtickSummary)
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

    const help = fakeCli({ cwd: root })
    assert.equal(await help.cli(['help', 'run']), 0)
    assert.ok(help.stdout.text.includes('When GITHUB_ACTIONS is set, Retest prints a GitHub error annotation for each failed check. When GITHUB_STEP_SUMMARY is set, Retest adds a summary table to that file.'), help.stdout.text)
  })
})
