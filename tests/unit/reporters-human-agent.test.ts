import type { EventBody, RetestEvent } from '../../src/protocol/events.ts'
import type { NotEnforced } from '../../src/protocol/execution.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { HostCheckRecord } from '../../src/protocol/host-check.ts'
import type { NativeInfo, RunResult, TestResult } from '../../src/protocol/result.ts'
import type { Reporter } from '../../src/reporters/reporter.ts'
import type { EventOfType } from '../../src/reporters/run-record.ts'
import type { ShortTrace, TraceRequest, TraceScreen, TraceStep } from '../../src/reporters/trace.ts'
import type { RunOptions } from '../../src/runner/contract.ts'
import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { configFileName, loadConfig } from '../../src/config/load.ts'
import { hostCheckRecord } from '../../src/protocol/host-check.ts'
import { truncateText } from '../../src/protocol/failures.ts'
import { textComparison } from '../../src/protocol/text.ts'
import { mustCheckWarning } from '../../src/protocol/warnings.ts'
import { describeNotFoundNear, nearRequestFor, notFoundNearDetails } from '../../src/shared/near-match.ts'
import { rawAccessStamp } from '../../src/protocol/raw-access.ts'
import { parse } from '../../src/protocol/schema.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { createAgentReporter } from '../../src/reporters/agent.ts'
import { formatKeepCommand, shellQuote } from '../../src/reporters/commands.ts'
import { formatDuration } from '../../src/reporters/format.ts'
import { formatGitHubSummary } from '../../src/reporters/github.ts'
import {
  countHostChecks,
  describeHostCheck,
  describeHostCheckWait,
  failedHostChecks,
  hostCheckExpectation,
  hostCheckHeading,
  hostCheckPage,
  notRunHostChecks,
} from '../../src/reporters/host-checks.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { keepOffer, keepWords } from '../../src/reporters/keep-offer.ts'
import { recordEvents } from '../../src/reporters/run-record.ts'
import { describeNotEnforced, runTargets, unenforcedTargets } from '../../src/reporters/targets.ts'
import { shortLocator, shortTrace, shortTraceSchema, traceLines, traceWidth } from '../../src/reporters/trace.ts'
import { runFilesWith } from '../../src/runner/run.ts'
import { resolveSecrets } from '../../src/runner/secrets.ts'
import { readRunFolder } from '../../src/store/read-run-folder.ts'
import { rebuildResult } from '../../src/store/rebuild-result.ts'
import { fakeLauncher } from '../support/fake-browser.ts'
import { newRunFolder, quickTimeouts } from '../support/run-harness.ts'
import {
  actionFailureRun,
  capture,
  cleanupFailureRun,
  collectionFailureRun,
  comparison,
  failingRun,
  file,
  lateErrorRun,
  launchFailureRun,
  lostBrowserRun,
  passingRun,
  plain,
  projectFolder,
  resultOf,
  runStarted,
  showsCount,
  stamp,
  temporaryFolder,
  timedOutRun,
} from './reporters-fixtures.ts'
import {
  bodyFailureRun,
  cartUrl,
  checkoutProject,
  hostCheckFailureRun,
  hostCheckResult,
  hostChecksPassRun,
  noError,
  offThanks,
  onThanks,
  orderPlaced,
  placesOrder,
} from './reporters-host-check-fixtures.ts'
import { execution, recordedRun, recordingRecord, reportOf, writeFolder } from './reporters-html-fixtures.ts'
import {
  runStarted as variantRunStarted,
  serverFailureRun,
  variantProject,
  variantResult,
  variantRun,
} from './reporters-variant-fixtures.ts'
import { keptRunAnswer, lineOf, runConfig, runFile, runProject } from './session-run-fixtures.ts'

const runFolder = '.retest/runs/2026-09-30T09-15-00.000Z'

// The failing run, strict, where the other test passed with a warning.
function failedAndWarnedRun(root: string): RetestEvent[] {
  const warning = mustCheckWarning('no_checks', { file, line: 10, column: 1 })
  const message = `1 test passed with a warning, and this run is strict. Retest does not accept these tests as proof.\n${file}:10 shows the count: R2 must-check`
  return failingRun(root).map((event): RetestEvent => {
    if (event.type === 'test.finished' && event.testId === showsCount) return { ...event, assertionCount: 0, warning }
    if (event.type === 'run.finished') return { ...event, failure: { class: 'no_assertions', message, details: { rule: 'R2', warned: 1 } } }
    return event
  })
}

// The failing run, where the test caught its failed check and went on, so the failure names R5.
function caughtRun(root: string): RetestEvent[] {
  return failingRun(root).map((event) => (event.type === 'test.finished' && event.failure !== undefined ? { ...event, failure: { ...event.failure, details: { ...event.failure.details, rule: 'R5' } } } : event))
}

describe('human reporter', () => {
  const root = projectFolder()

  function render(events: RetestEvent[], options: { color?: boolean; result?: RunResult } = {}) {
    const stdout = capture()
    const stderr = capture()
    const reporter = createHumanReporter({ stdout, stderr, color: options.color ?? false, runFolder })
    for (const event of events) reporter.onEvent(event)
    reporter.onRunEnd(options.result ?? resultOf(events))
    return { stdout: stdout.text, stderr: stderr.text }
  }

  test('a JSONL reconstruction keeps every interrupted recording gap, its code in the result and its reason in the terminal', () => {
    const complete = recordedRun(root)
    const stopped = complete.slice(0, complete.findIndex((event) => event.type === 'recording.finished'))
    const result = rebuildResult(stopped)
    const recording = result.files.flatMap((entry) => entry.tests).flatMap((entry) => entry.recordings ?? [])[0]
    assert.ok(recording)
    assert.equal(recording.gaps[0]?.code, 'run_stopped')
    const { stdout } = render(stopped, { result })
    for (const gap of recording.gaps) {
      assert.ok(!stdout.includes(gap.code), 'the result keeps the code, and the terminal says the reason in words')
      assert.ok(stdout.includes(gap.message), 'terminal preserves the exact gap reason')
    }
    assert.ok(stdout.includes('unavailable'))
    assert.equal(result.complete, false)
    assert.equal(stdout.includes('undefined'), false)
  })

  test('finished evidence and rebuilt results show each reason once, including run gaps', () => {
    const gaps = [
      { code: 'capture_gaps', message: 'Capture missed the first state.', app: 'web', sessionId: 'attempt:web' },
      { code: 'frames_dropped', message: 'Two frames were dropped.', app: 'web', sessionId: 'attempt:web' },
    ] as const
    const events = recordedRun(root, recordingRecord({ status: 'partial', gaps: [...gaps] }))
      .map((event): RetestEvent => (event.type === 'test.finished' ? { ...event, evidenceStatus: { state: 'partial', gaps: [...gaps] } } : event))
    const result = resultOf(events)
    result.evidenceStatus = { state: 'partial', attempts: { complete: 0, partial: 1, unavailable: 0, notRequested: 0 }, gaps: [{ code: 'media_unavailable', message: 'The run could not finish its media worker.' }] }
    const { stdout } = render(events, { result })
    for (const gap of [...gaps, ...(result.evidenceStatus.gaps ?? [])]) {
      assert.equal(stdout.split(gap.message).length - 1, 1)
      assert.ok(!stdout.includes(`${gap.code}:`), 'the terminal gives the reason in words, without its code')
    }
    assert.match(stdout, /\n {2}Evidence +1 partial\n/, 'a state every attempt shares is said once')
  })

  test('a passing run lists each test and a summary, with no card', () => {
    const { stdout, stderr } = render(passingRun(root))
    assert.equal(stderr, '')
    assert.equal(
      stdout,
      [
        '',
        '  retest 0.0.0  Chrome 140.0.7339.80',
        '',
        '  examples/task.retest.ts  2 tests',
        '    ✓ saves a task  812 ms',
        '    ✓ shows the count  904 ms',
        '',
        '  Tests   2 passed',
        '  Checks  2 passed',
        '  Time    1.9s',
        `  Output  ${runFolder}`,
        '  Exit    0',
        '',
        '',
      ].join('\n'),
    )
  })

  test("the header counts a target's browsers whichever of them starts first", () => {
    const spread = (numberedFirst: boolean): RetestEvent[] =>
      passingRun(root).flatMap((event): RetestEvent[] => {
        if (event.type !== 'browser.started') return [event]
        const counted = { ...event, instances: 2 }
        const numbered = { ...event, instance: 2, pid: event.pid + 1 }
        return numberedFirst ? [numbered, counted] : [counted, numbered]
      })
    for (const numberedFirst of [false, true]) {
      const lines = render(spread(numberedFirst)).stdout.split('\n').filter((line) => line.includes('Chrome'))
      assert.deepEqual(lines, ['  retest 0.0.0  Chrome 140.0.7339.80 · 2 browsers'], numberedFirst ? 'the second browser started first' : 'the first browser started first')
    }
  })

  test('prints each test as its event arrives', () => {
    const stdout = capture()
    const reporter = createHumanReporter({ stdout, stderr: capture(), color: false, runFolder })
    const events = passingRun(root)
    const firstFinished = events.findIndex((event) => event.type === 'test.finished')
    for (const event of events.slice(0, firstFinished + 1)) reporter.onEvent(event)
    assert.match(stdout.text, /✓ saves a task {2}812 ms\n$/)
    assert.doesNotMatch(stdout.text, /shows the count/)
  })

  // The failure's details repeat the values, the comparison, the looks and the limit, so none of them is printed again.
  test('a failed check prints one card with everything needed to act on it, each fact once', () => {
    const { stdout } = render(failingRun(root))
    const card = stdout.slice(stdout.indexOf('  ✗ examples/task.retest.ts › saves a task'), stdout.indexOf('  Tests'))
    assert.equal(
      card,
      [
        '  ✗ examples/task.retest.ts › saves a task  5.6s',
        '',
        '    Check failed     toHaveText',
        "    Locator          getByTestId('saved-task')",
        '    Page             http://127.0.0.1:4173/',
        '    - Expected       "Release checklist"',
        '    + Received       "Saving…"',
        '    Compared         whole text, ends trimmed, each run of spaces or line breaks read as one space',
        '    Waited           5s for toHaveText, looked 14 times, limit 5s',
        '',
        '    examples/task.retest.ts:7:3',
        "      5 │   await page.getByTestId('task-title').fill('Release checklist')",
        "      6 │   await page.getByTestId('save-task').click()",
        "    › 7 │   await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')",
        '      8 │ })',
        '',
        `    Screenshot       ${join(runFolder, 'artifacts/saves-a-task-failure.png')}`,
        '    Rerun            npx retest run examples/task.retest.ts:3 --browser "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --base-url http://127.0.0.1:4173',
        `    Inspect          npx retest inspect ${runFolder} --test "examples/task.retest.ts > saves a task"`,
        '',
        '',
      ].join('\n'),
    )
    assert.match(stdout, /\n {2}Tests {3}1 failed · 1 passed\n {2}Checks {2}1 failed · 1 passed\n {2}Time {4}6\.1s\n/)
    assert.match(stdout, /\n {2}Exit {4}1\n\n$/)
  })

  test('a failed check the test caught keeps its whole card, and says under it that it still fails the test', () => {
    const [caught, failed] = [render(caughtRun(root)).stdout, render(failingRun(root)).stdout]
    const note = '    R5 failure-is-final: the test caught this failure. A caught failure still fails the test.\n'
    assert.equal(caught, failed.replace('    Check failed     toHaveText\n', `    Check failed     toHaveText\n${note}`))
  })

  test('a strict run with a failed test and a warned one prints the failure first, then the warning, once', () => {
    const { stdout } = render(failedAndWarnedRun(root))
    const runFailed = [
      '  Run failed',
      '    Warning in a strict run',
      '    1 test passed with a warning, and this run is strict. Retest does not accept these tests as proof.',
      '',
      '  Warnings  1 test passed with a warning. Retest does not accept these tests as proof.',
      '    ! examples/task.retest.ts › shows the count  examples/task.retest.ts:10',
      '      Warning: R2 must-check',
    ].join('\n')
    assert.ok(stdout.indexOf('  ✗ examples/task.retest.ts › saves a task') < stdout.indexOf(runFailed), stdout)
    assert.doesNotMatch(stdout, /No assertions/)
    assert.match(stdout, /\n {2}Exit {4}1\n\n$/)
  })

  test('says so when the source file is gone', () => {
    const elsewhere = temporaryFolder()
    const { stdout } = render(failingRun(elsewhere))
    assert.match(stdout, /\n {4}examples\/task\.retest\.ts:7:3 {2}\(the file is gone\)\n/)
    assert.match(stdout, /Rerun {12}npx retest run examples\/task\.retest\.ts/)
  })

  test('says so when the source file no longer reaches the failing line', () => {
    const shortened = projectFolder()
    writeFileSync(join(shortened, file), "test('saves a task', async () => {})\n")
    const { stdout } = render(failingRun(shortened))
    assert.match(
      stdout,
      /examples\/task\.retest\.ts:7:3 {2}\(line 7 is past the end of the file, which may have changed since the run\)/,
    )
  })

  test('an action failure names the call, its checks and the missing screenshot', () => {
    const { stdout } = render(actionFailureRun(root))
    assert.match(stdout, /\n {4}Not actionable {3}click\n/)
    assert.match(stdout, /\n {4}getByTestId\('save-task'\) is covered by another element at its centre\.\n/)
    assert.match(stdout, /\n {4}Waited {11}10s for click\n/)
    assert.match(stdout, /\n {4}check {12}"hit test"\n {4}coveredBy {8}"div\.overlay"\n/)
    assert.match(stdout, /\n {4}› 6 │ {3}await page\.getByTestId\('save-task'\)\.click\(\)\n/)
    assert.match(stdout, /\n {4}Screenshot {7}not saved: The page closed first\.\n/)
    assert.doesNotMatch(stdout, /Expected|Received|Compared/)
  })

  test('lists tests that did not run, with the reason, and marks the run incomplete', () => {
    const { stdout } = render(lostBrowserRun(root))
    assert.match(stdout, /\n {4}✗ saves a task {2}90 ms\n {4}- shows the count {2}not run\n/, 'an errored test has its card\'s mark in the list')
    assert.match(stdout, /\n {4}Outcome unknown {2}click\n {4}The browser closed after the click was sent\.\n/)
    assert.match(
      stdout,
      /\n {2}Not run\n {4}examples\/task\.retest\.ts › shows the count {2}The browser was lost before this test started\.\n/,
    )
    assert.match(stdout, /\n {2}Tests {3}1 error · 1 not run\n/)
    assert.match(stdout, /\n {2}Exit {4}2 · incomplete\n/)
    assert.doesNotMatch(stdout, /✗ examples\/task\.retest\.ts › shows the count/)
  })

  test('keeps the original failure beside a cleanup failure', () => {
    const { stdout } = render(cleanupFailureRun(root))
    const first = stdout.slice(
      stdout.indexOf('✗ examples/task.retest.ts › saves a task'),
      stdout.indexOf('✗ examples/task.retest.ts › shows the count'),
    )
    assert.match(first, /Check failed {5}toHaveText/)
    assert.match(first, /- Expected {7}"Release checklist"/)
    assert.match(first, /Cleanup failed {3}The browser context did not close within 10000 ms\./)
    const second = stdout.slice(stdout.indexOf('✗ examples/task.retest.ts › shows the count'))
    assert.match(
      second,
      /^✗ examples\/task\.retest\.ts › shows the count {2}904 ms\n\n {4}Cleanup failed\n {4}The browser context did not close within 10000 ms\.\n/,
    )
    assert.match(stdout, /\n {2}Exit {4}1 · incomplete\n/)
  })

  test('a timeout keeps its message beside the values, and a detail with a value the card does not show', () => {
    const { stdout } = render(timedOutRun(root))
    assert.match(stdout, /\n {4}Timed out {8}toHaveText\n {4}The test ran longer than its 3000 ms budget\.\n/)
    assert.match(stdout, /\n {4}Waited {11}3s for toHaveText, looked 9 times, limit 3s\n {4}timeoutMs {8}3000\n/)
    assert.doesNotMatch(stdout, /attempts|comparison {3}/)
  })

  test('a run failure is printed once, and not beside each test it kept from running', () => {
    const { stdout } = render(launchFailureRun(root))
    assert.match(
      stdout,
      /\n {2}Not run\n {4}examples\/task\.retest\.ts › saves a task\n {4}examples\/task\.retest\.ts › shows the count\n\n {2}Run failed\n {4}Setup failed\n {4}No browser at \/opt\/chromium\. Pass the path to a Chromium or Chrome executable\.\n\n {2}Tests {3}2 not run\n/,
    )
    assert.equal(stdout.split('No browser at').length, 2)
  })

  test('a run failure that a collection card already shows is not printed again', () => {
    const { stdout } = render(collectionFailureRun(root))
    assert.equal(stdout.split("Cannot find module './missing.ts'").length, 2)
    assert.doesNotMatch(stdout, /Run failed/)
  })

  test('shows long values cut, with the recorded length', () => {
    const long = 'x'.repeat(10_000)
    const { stdout } = render(failingRun(root, { expected: 'Release checklist', actual: long }))
    const received = stdout.split('\n').find((line) => line.includes('+ Received')) ?? ''
    assert.ok(received.includes(`"${'x'.repeat(300)}"… (300 of 10000 characters)`), received.slice(0, 80))
    assert.ok(received.length < 400)
  })

  test('diffs values line by line when either has several lines', () => {
    const { stdout } = render(
      failingRun(root, { expected: 'Tasks\nRelease checklist\nDone', actual: 'Tasks\nSaving…\nDone' }),
    )
    assert.match(
      stdout,
      /\n {4}- Expected\n {4}\+ Received\n\n {6}Tasks\n {4}- Release checklist\n {4}\+ Saving…\n {6}Done\n/,
    )
    const long = render(failingRun(root, { expected: `Tasks\n${'x'.repeat(400)}`, actual: 'Tasks\nSaving…' })).stdout
    assert.match(long, new RegExp(`\\n {4}- ${'x'.repeat(300)}…\\n {4}\\+ Saving…\\n`), 'each line of a diff is cut at 300 characters')
  })

  test('a file that could not be collected gets a card with its reason', () => {
    const { stdout } = render(collectionFailureRun(root))
    assert.match(
      stdout,
      /\n {2}✗ examples\/task\.retest\.ts {2}could not be collected\n\n {4}Collection failed\n {4}Cannot find module/,
    )
    assert.match(stdout, /\n {4}› 1 │ import \{ test, expect \}/)
    assert.match(stdout, new RegExp(`\\n {4}Inspect {10}npx retest inspect ${runFolder.replaceAll('.', '\\.')}\\n`))
    assert.match(stdout, /\n {2}Tests {3}none\n {2}Files {3}1 file could not be collected\n/)
    assert.match(stdout, /\n {2}Exit {4}2 · incomplete\n/)
  })

  test('a file whose process failed outside its tests is marked after its tests, gets a card of its own, and the run failure is not repeated', () => {
    const { stdout } = render(lateErrorRun(root))
    assert.match(stdout, /\n {4}✓ shows the count {2}904 ms\n {2}✗ examples\/task\.retest\.ts {2}failed outside its tests\n\n/)
    assert.match(
      stdout,
      /\n {2}✗ examples\/task\.retest\.ts {2}failed outside its tests\n\n {4}Test error\n {4}examples\/task\.retest\.ts threw an error while no test was running: Error: late\n/,
    )
    assert.match(stdout, /\n {4}› 4 │ {3}await page\.goto\('\/'\)\n/)
    assert.doesNotMatch(stdout, /Run failed/)
    assert.match(stdout, /\n {2}Files {3}1 file failed outside its tests\n/)
    assert.match(stdout, /\n {2}Exit {4}2 · incomplete\n/)
  })

  test('an interrupted run says so', () => {
    const events = passingRun(root)
    const result: RunResult = { ...resultOf(events), status: 'interrupted', exitCode: 130, complete: false }
    assert.match(render(events, { result }).stdout, /\n {2}Exit {4}130 · interrupted, incomplete\n/)
  })

  test('the rerun command repeats changed timeouts', () => {
    const events = failingRun(root)
    events[0] =
      stamp([runStarted(root, { timeouts: { ...defaultTimeouts, action: 500, test: 3000 } })])[0] ?? assert.fail()
    // On Windows the comma is quoted, which PowerShell would otherwise read as an array.
    const stdout = render(events).stdout
    assert.ok(stdout.includes(`--base-url http://127.0.0.1:4173 --timeouts ${shellQuote('action=500,test=3000')}\n`), stdout)
  })

  test('colours only when asked, with the same words', () => {
    const coloured = render(failingRun(root), { color: true }).stdout
    const uncoloured = render(failingRun(root)).stdout
    assert.ok(coloured.includes('\u001b[31m'))
    assert.ok(!uncoloured.includes('\u001b['))
    assert.equal(plain(coloured), uncoloured)
  })

  test('echoes test output line by line, and what never ended at the run end', () => {
    const stdout = capture()
    const stderr = capture()
    const reporter = createHumanReporter({ stdout, stderr, color: false, runFolder })
    reporter.onOutput({ file, stream: 'stdout', text: 'one\r\ntw' })
    reporter.onOutput({ file, stream: 'stderr', text: 'warn\n' })
    assert.equal(stdout.text, '  examples/task.retest.ts | one\n')
    reporter.onOutput({ file, stream: 'stdout', text: 'o\nthree' })
    assert.equal(stdout.text, '  examples/task.retest.ts | one\n  examples/task.retest.ts | two\n')
    assert.equal(stderr.text, '  examples/task.retest.ts | warn\n')
    const events = passingRun(root)
    for (const event of events) reporter.onEvent(event)
    reporter.onRunEnd(resultOf(events))
    assert.match(stdout.text, /✓ shows the count {2}904 ms\n {2}examples\/task\.retest\.ts \| three\n\n {2}Tests/)
  })
})

describe('agent reporter', () => {
  const root = projectFolder()

  function render(events: RetestEvent[], result: RunResult = resultOf(events)): string {
    const stdout = capture(true)
    const reporter = createAgentReporter({ stdout, runFolder })
    for (const event of events) reporter.onEvent(event)
    assert.equal(stdout.text, '', 'the agent report waits for the end of the run')
    reporter.onRunEnd(result)
    return stdout.text
  }

  test('a failed check: counts first, one block with each fact once, then the next command', () => {
    assert.equal(
      render(failingRun(root)),
      [
        'retest: 1 failed, 1 passed (2) in 6.1s, exit 1',
        'fail examples/task.retest.ts:7 saves a task',
        "  check_failed toHaveText getByTestId('saved-task')",
        '  expected "Release checklist" received "Saving…" waited 5003ms for toHaveText, looked 14 times, limit 5000ms',
        `  compared ${comparison}`,
        `  screenshot ${join(runFolder, 'artifacts/saves-a-task-failure.png')}`,
        `next: npx retest inspect ${runFolder} --test "examples/task.retest.ts > saves a task" --json`,
        '',
      ].join('\n'),
    )
  })

  test('an action that went unguarded is said under its test, though the test passed', () => {
    const events = passingRun(root).map((event) => (event.type === 'action.completed' && event.command === 'click' ? { ...event, unguarded: true as const } : event))
    const lines = render(events).split('\n')
    assert.equal(lines[0], 'retest: 2 passed (2) in 1.9s, exit 0')
    assert.match(lines[1] ?? '', /^unguarded examples\/task\.retest\.ts:\d+ saves a task$/)
    assert.match(lines[2] ?? '', /^ {2}click getByTestId\('save-task'\) went unguarded: Retest's guard on input was not in place in the page {2}examples\/task\.retest\.ts:\d+$/)
    assert.match(lines[3] ?? '', /^next: /)
  })

  test('a failed check the test caught keeps its whole block, and says under it that it still fails the test', () => {
    const note = '  R5 failure-is-final: the test caught this failure. A caught failure still fails the test.\n'
    assert.equal(render(caughtRun(root)), render(failingRun(root)).replace("  check_failed toHaveText getByTestId('saved-task')\n", `$&${note}`))
  })

  test('a strict run with a failed test and a warned one gives the failure first, then the warning, once', () => {
    assert.equal(
      render(failedAndWarnedRun(root)),
      [
        'retest: 1 failed, 1 passed with a warning (2) in 6.1s, exit 1',
        'warning: 1 test passed with a warning. Retest does not accept these tests as proof.',
        'fail examples/task.retest.ts:7 saves a task',
        "  check_failed toHaveText getByTestId('saved-task')",
        '  expected "Release checklist" received "Saving…" waited 5003ms for toHaveText, looked 14 times, limit 5000ms',
        `  compared ${comparison}`,
        `  screenshot ${join(runFolder, 'artifacts/saves-a-task-failure.png')}`,
        'run failed: 1 test passed with a warning, and this run is strict. Retest does not accept these tests as proof.',
        '  rule "R2"',
        '  warned 1',
        'warn examples/task.retest.ts:10 shows the count',
        '  Warning: R2 must-check',
        '  No check ran in this test.',
        '  Add an expect() on the page for what the person should see at the end.',
        `next: npx retest inspect ${runFolder} --test "examples/task.retest.ts > saves a task" --json`,
        '',
      ].join('\n'),
    )
  })

  test('a passing run is two lines', () => {
    assert.equal(
      render(passingRun(root)),
      `retest: 2 passed (2) in 1.9s, exit 0\nnext: npx retest inspect ${runFolder} --json\n`,
    )
  })

  test('an action failure keeps its message, details and the missing screenshot', () => {
    const lines = render(actionFailureRun(root)).split('\n')
    assert.deepEqual(lines.slice(1, 8), [
      'fail examples/task.retest.ts:6 saves a task',
      "  not_actionable click getByTestId('save-task')",
      "  getByTestId('save-task') is covered by another element at its centre.",
      '  waited 10002ms for click',
      '  check "hit test"',
      '  coveredBy "div.overlay"',
      '  screenshot not saved: The page closed first.',
    ])
  })

  test('errors and tests that did not run are listed, and the run is marked incomplete', () => {
    assert.equal(
      render(lostBrowserRun(root)),
      [
        'retest: 1 error, 1 not run (2) in 400 ms, exit 2, incomplete',
        'error examples/task.retest.ts:6 saves a task',
        "  outcome_unknown click getByTestId('save-task')",
        '  The browser closed after the click was sent.',
        '  waited 40ms for click',
        'not run examples/task.retest.ts:10 shows the count',
        '  session_lost The browser was lost before this test started.',
        `next: npx retest inspect ${runFolder} --test "examples/task.retest.ts > saves a task" --json`,
        '',
      ].join('\n'),
    )
  })

  test('cleanup failures follow the original failure', () => {
    const report = render(cleanupFailureRun(root))
    assert.match(
      report,
      /fail examples\/task\.retest\.ts:7 saves a task\n {2}check_failed toHaveText .*\n {2}expected .*\n {2}compared .*\n {2}screenshot .*\n {2}cleanup_failed The browser context did not close within 10000 ms\.\n/,
    )
    assert.match(
      report,
      /error examples\/task\.retest\.ts:10 shows the count\n {2}cleanup_failed The browser context did not close within 10000 ms\.\nnext: /,
    )
  })

  test('a collection failure points to the whole run, and is not repeated as the run failure', () => {
    assert.equal(
      render(collectionFailureRun(root)),
      [
        'retest: no tests ran in 150 ms, exit 2, incomplete',
        'error examples/task.retest.ts:1 could not be collected',
        "  collection_failed Cannot find module './missing.ts' imported from examples/task.retest.ts",
        `next: npx retest inspect ${runFolder} --json`,
        '',
      ].join('\n'),
    )
  })

  test('a file whose process failed outside its tests follows its tests, and is not repeated as the run failure', () => {
    assert.equal(
      render(lateErrorRun(root)),
      [
        'retest: 2 passed (2) in 1.9s, exit 2, incomplete',
        'error examples/task.retest.ts:4 failed outside its tests',
        '  test_error examples/task.retest.ts threw an error while no test was running: Error: late',
        `next: npx retest inspect ${runFolder} --json`,
        '',
      ].join('\n'),
    )
  })

  test('a run failure comes right after the counts, once, and not beside each test it kept from running', () => {
    assert.equal(
      render(launchFailureRun(root)),
      [
        'retest: 2 not run (2) in 30 ms, exit 2, incomplete',
        'run failed: setup_failed No browser at /opt/chromium. Pass the path to a Chromium or Chrome executable.',
        'not run examples/task.retest.ts:3 saves a task',
        'not run examples/task.retest.ts:10 shows the count',
        `next: npx retest inspect ${runFolder} --json`,
        '',
      ].join('\n'),
    )
  })

  test('a timeout keeps its message beside the values, and a detail with a value the call does not show', () => {
    const report = render(timedOutRun(root))
    assert.match(report, /\n {2}timeout toHaveText getByTestId\('saved-task'\)\n {2}The test ran longer than its 3000 ms budget\.\n/)
    assert.match(
      report,
      /\n {2}expected "Release checklist" received "Saving…" waited 2990ms for toHaveText, looked 9 times, limit 2990ms\n {2}compared .*\n {2}timeoutMs 3000\n/,
    )
    assert.doesNotMatch(report, /attempts|comparison/)
  })

  test('status words are lowercase', () => {
    for (const events of [failingRun(root), lostBrowserRun(root), collectionFailureRun(root), launchFailureRun(root)]) {
      assert.doesNotMatch(render(events), /\b(FAIL|ERROR|NOT_RUN)\b/)
    }
  })

  test('keeps multi-line values on one line and cuts long ones with their length', () => {
    const report = render(failingRun(root, { expected: 'a\nb', actual: 'y'.repeat(5000) }))
    assert.match(report, /\n {2}expected "a\\nb" received "y{300}"… \(300 of 5000 characters\) waited /)
  })

  test('never prints colour codes, even to a terminal', () => {
    assert.ok(!render(failingRun(root)).includes('\u001b['))
  })

  test('the agent report names missing evidence separately from a passing test', () => {
    const events = passingRun(root)
    const result = resultOf(events)
    const first = result.files[0]?.tests[0]
    assert.ok(first)
    const gap = { code: 'media_process_lost' as const, message: 'The media process ended.' }
    first.evidenceStatus = { state: 'unavailable', gaps: [gap] }
    result.evidenceStatus = { state: 'unavailable', attempts: { complete: 0, partial: 0, unavailable: 1, notRequested: 1 }, gaps: [gap] }
    const output = render(events, result)
    assert.match(output, /evidence: unavailable/)
    assert.match(output, /evidence unavailable .*saves a task/)
    assert.match(output, /media_process_lost: The media process ended\./)
    assert.match(output, /2 passed/)
    assert.equal(result.exitCode, 0)
  })
})

describe('variants and targets in human and agent reports', () => {
  const root = variantProject()

  function human(events: RetestEvent[], color = false): string {
    const stdout = capture()
    const reporter = createHumanReporter({ stdout, stderr: capture(), color, runFolder })
    for (const event of events) reporter.onEvent(event)
    reporter.onRunEnd(variantResult(events))
    return stdout.text
  }

  function agent(events: RetestEvent[]): string {
    const stdout = capture()
    const reporter = createAgentReporter({ stdout, runFolder })
    for (const event of events) reporter.onEvent(event)
    reporter.onRunEnd(variantResult(events))
    return stdout.text
  }

  // The same run with the app narrowed to one of its targets.
  function onlyTarget(events: RetestEvent[], target: 'chromium' | 'pixel'): RetestEvent[] {
    const other = target === 'pixel' ? 'chromium' : 'pixel'
    return events.flatMap((event): RetestEvent[] => {
      if ('variantKey' in event && event.variantKey === `web=${other}`) return []
      if (event.type === 'browser.started' && event.target?.name === other) return []
      if (event.type !== 'collection.completed') return [event]
      return [{ ...event, tests: event.tests.map((collected) => ({ ...collected, variants: [{ web: target }] })) }]
    })
  }

  test("with a target spread over several browsers, the target's first line says how many, and its further browsers print nothing", () => {
    const events = variantRun(root).flatMap((event): RetestEvent[] => {
      if (event.type !== 'browser.started' || event.target?.name !== 'chromium') return [event]
      return [{ ...event, instances: 2 }, { ...event, instance: 2, pid: event.pid + 1 }]
    })
    const lines = human(events).split('\n').filter((line) => line.includes('started web=chromium'))
    assert.deepEqual(lines, ['  started web=chromium  Chrome 154.0.7195.41 · 2 browsers'])
  })

  test('human reporter labels each test with its variant, marks the emulated one, and shows servers, browsers and states quietly', () => {
    const stdout = human(variantRun(root))
    assert.equal(
      stdout.slice(0, stdout.indexOf('\n  ✗ tests/tasks.retest.ts')),
      [
        '',
        '  retest 0.0.0',
        '  web  started, http://127.0.0.1:4173 answered after 2.1s',
        '',
        '  tests/tasks.retest.ts  1 test and 1 setup',
        '  started web=chromium  Chrome 154.0.7195.41',
        '    ✓ signs in (setup)  web=chromium  300 ms',
        '      saved state signed-in for web',
        '    ✓ tasks › saves a task  web=chromium  800 ms',
        '      restored state signed-in for web',
        '  started web=pixel  Chrome 154.0.7195.41 as Pixel 9 · emulated',
        '    ✓ signs in (setup)  web=pixel (emulated)  300 ms',
        '      saved state signed-in for web',
        '    ✗ tasks › saves a task  web=pixel (emulated)  5.6s',
        '      restored state signed-in for web',
        '',
      ].join('\n'),
    )
  })

  test('the failure card names the variant, and its rerun and inspect lines pick it out', () => {
    const stdout = human(variantRun(root))
    assert.match(stdout, /\n {2}✗ tests\/tasks\.retest\.ts › tasks › saves a task {2}web=pixel \(emulated\) {2}5\.6s\n/)
    assert.match(stdout, /\n {4}Rerun {12}npx retest run tests\/tasks\.retest\.ts:8 --target web=pixel\n/)
    assert.match(
      stdout,
      /\n {4}Inspect {10}npx retest inspect \S+ --test "tests\/tasks\.retest\.ts > tasks > saves a task" --target web=pixel\n/,
    )
  })

  test('prints a line for each target when there are several, counting setups apart as the summary does', () => {
    // Each setup checks the page too; the Checks row counts the tests' checks only.
    const checked = { matcher: 'toHaveURL', expected: truncateText('/'), actual: truncateText('/'), attempts: 1, durationMs: 4, judgedBy: 'parent' } as const
    const stdout = human(variantRun(root).flatMap((event): RetestEvent[] => (event.type === 'state.saved' ? [{ ...event, type: 'assertion.passed', ...checked }, event] : [event])))
    assert.equal(
      stdout.slice(stdout.indexOf('\n  web=chromium  Chrome 154.0.7195.41  ')),
      [
        '',
        '  web=chromium  Chrome 154.0.7195.41                        ✓ 1 passed  1.1s',
        '  web=pixel     Chrome 154.0.7195.41 as Pixel 9 · emulated  ✗ 1 failed  5.9s',
        '',
        '  Tests   1 failed · 1 passed across 2 targets',
        '  Setups  2 passed',
        '  Checks  1 failed · 1 passed',
        '  Time    7.2s',
        `  Output  ${runFolder}`,
        '  Exit    1',
        '',
        '',
      ].join('\n'),
    )
  })

  test('one target prints no target lines and no --target to rerun, but still marks emulation', () => {
    const stdout = human(onlyTarget(variantRun(root), 'pixel'))
    assert.doesNotMatch(stdout, /across|--target/)
    assert.match(stdout, /Rerun {12}npx retest run tests\/tasks\.retest\.ts:8\n/)
    assert.match(stdout, /\n {4}✗ tasks › saves a task {2}web=pixel \(emulated\) {2}5\.6s\n/)
  })

  test('one target that is not emulated needs no label on its tests', () => {
    const stdout = human(onlyTarget(variantRun(root), 'chromium'))
    assert.match(stdout, /\n {2}started web=chromium {2}Chrome 154\.0\.7195\.41\n {4}✓ signs in \(setup\) {2}300 ms\n/)
    assert.match(stdout, /\n {4}✓ tasks › saves a task {2}800 ms\n/)
    assert.doesNotMatch(agent(onlyTarget(variantRun(root), 'chromium')), /\[|across/)
  })

  test('a server that never answers is one line, and the run failure says why no test ran', () => {
    const stdout = human(serverFailureRun(root))
    assert.match(
      stdout,
      /\n {2}✗ web {2}The server for web did not answer at http:\/\/127\.0\.0\.1:4173 within 60000 ms\. Its output is in logs\/app-web\.log\.\n/,
    )
    assert.match(stdout, /\n {2}Not run\n {4}tests\/tasks\.retest\.ts › signs in {2}web=chromium\n/)
    assert.match(stdout, /\n {2}Run failed\n {4}Setup failed\n {4}The server for web did not answer/)
    assert.equal(stdout.split('did not answer').length, 3, 'once as it happened and once as the run failure')
    assert.match(stdout, /\n {2}web=chromium {2}! 1 not run {2}0 ms\n/)
  })

  test('colours the variant, with the same words', () => {
    const coloured = human(variantRun(root), true)
    assert.ok(coloured.includes('\u001b[36mweb=pixel (emulated)\u001b[39m'))
    assert.equal(plain(coloured), human(variantRun(root)))
  })

  test('agent reporter carries the variant on each block, counts across targets, and picks the variant in next', () => {
    assert.equal(
      agent(variantRun(root)),
      [
        'retest: 1 failed, 1 passed (2) across 2 targets, setups: 2 passed, in 7.2s, exit 1',
        'fail tests/tasks.retest.ts:10 tasks › saves a task [web=pixel (emulated)]',
        "  check_failed toHaveText getByTestId('saved-task')",
        '  expected "Release checklist" received "Saving…" waited 5003ms for toHaveText, looked 14 times, limit 5000ms',
        `  screenshot ${join(runFolder, 'artifacts/tasks-saves-a-task-web-failure.png')}`,
        `next: npx retest inspect ${runFolder} --test "tests/tasks.retest.ts > tasks > saves a task" --target web=pixel --json`,
        '',
      ].join('\n'),
    )
  })

  test('counts tests and setups apart in the human summary, the agent first line and the GitHub summary, and omits setups when the run has none', () => {
    const withSetup = structuredClone(resultOf(passingRun(root)))
    const template = withSetup.files[0]?.tests[0]
    assert.ok(template !== undefined)
    const fiveAndSetup: RunResult = {
      ...withSetup,
      counts: { passed: 6, failed: 0, error: 0, notRun: 0, inconclusive: 0 },
      files: [{
        file: template.file,
        collection: 'ok',
        tests: [
          { ...template, testId: `${template.file} > signed-in`, name: 'signed-in', setup: true },
          ...Array.from({ length: 5 }, (_, index) => ({ ...template, testId: `${template.file} > t${index + 1}`, name: `t${index + 1}` })),
        ],
      }],
    }
    const humanOut = capture()
    createHumanReporter({ stdout: humanOut, stderr: capture(), color: false, runFolder }).onRunEnd(fiveAndSetup)
    assert.match(humanOut.text, /\n {2}Tests {3}5 passed\n {2}Setups {2}1 passed\n/)
    const agentOut = capture()
    createAgentReporter({ stdout: agentOut, runFolder }).onRunEnd(fiveAndSetup)
    assert.equal(agentOut.text.split('\n')[0], 'retest: 5 passed (5), setups: 1 passed, in 1.9s, exit 0')
    assert.match(formatGitHubSummary(fiveAndSetup, { record: recordEvents([]), runFolder }), /\| Tests \| Setups \| Time \| Exit \|\n\| --- \| --- \| --- \| --- \|\n\| 5 passed \| 1 passed \|/)
    assert.equal(fiveAndSetup.counts.passed, 6, 'result.counts itself is unchanged')

    const noSetupHuman = human(passingRun(root))
    assert.doesNotMatch(noSetupHuman, /\bSetups\b/)
    assert.doesNotMatch(agent(passingRun(root)), /\bsetups:/)

    const unsteadyAndSetup: RunResult = {
      ...withSetup,
      status: 'unsteady',
      counts: { passed: 1, failed: 0, error: 0, notRun: 0, inconclusive: 0, unsteady: 1 },
      files: [{
        file: template.file,
        collection: 'ok',
        tests: [
          { ...template, testId: `${template.file} > signed-in`, name: 'signed-in', setup: true },
          { ...template, testId: `${template.file} > flaky`, name: 'flaky', status: 'unsteady', attempts: 2 },
        ],
      }],
    }
    const unsteadyHuman = capture()
    createHumanReporter({ stdout: unsteadyHuman, stderr: capture(), color: false, runFolder }).onRunEnd(unsteadyAndSetup)
    assert.match(unsteadyHuman.text, /\n {2}Tests {5}0 passed\n {2}Unsteady {2}1 test did not pass at first, then passed on a retry\n {2}Setups {4}1 passed\n/)
    const unsteadyAgent = capture()
    createAgentReporter({ stdout: unsteadyAgent, runFolder }).onRunEnd(unsteadyAndSetup)
    assert.equal(unsteadyAgent.text.split('\n')[0], 'retest: 1 unsteady (1), setups: 1 passed, in 1.9s, exit 0')
  })

  test('agent reporter lists tests kept from running with their variant, and prints the run failure once', () => {
    assert.equal(
      agent(serverFailureRun(root)),
      [
        'retest: 2 not run (2) across 2 targets, setups: 2 not run, in 1m 0s, exit 2, incomplete',
        'run failed: setup_failed The server for web did not answer at http://127.0.0.1:4173 within 60000 ms. Its output is in logs/app-web.log.',
        'not run tests/tasks.retest.ts:3 signs in [web=chromium]',
        'not run tests/tasks.retest.ts:3 signs in [web=pixel]',
        'not run tests/tasks.retest.ts:8 tasks › saves a task [web=chromium]',
        'not run tests/tasks.retest.ts:8 tasks › saves a task [web=pixel]',
        `next: npx retest inspect ${runFolder} --json`,
        '',
      ].join('\n'),
    )
  })

  test('rerun lines repeat a config at another path and the base URLs the command line gave', () => {
    const events = variantRun(variantProject('e2e/retest.config.ts'), { config: 'e2e/retest.config.ts', baseUrls: { web: 'https://preview.example.com' } })
    assert.match(
      human(events),
      /Rerun {12}npx retest run tests\/tasks\.retest\.ts:8 --config e2e\/retest\.config\.ts --base-url web=https:\/\/preview\.example\.com --target web=pixel\n/,
    )
  })

  // A program may build its config in memory and name it with a path that has no file. No command runs that again.
  test('a config with no file behind it gets no rerun command, and the card and the next line point to inspect', () => {
    const events = variantRun(root, { config: 'in-memory.config.ts' })
    const report = human(events)
    assert.doesNotMatch(report, /Rerun|retest run/)
    assert.match(report, /\n {4}Inspect {10}npx retest inspect \S+ --test "tests\/tasks\.retest\.ts > tasks > saves a task" --target web=pixel\n/)
    assert.doesNotMatch(agent(events), /retest run/)
    assert.match(agent(events), /\nnext: npx retest inspect \S+ --test "tests\/tasks\.retest\.ts > tasks > saves a task" --target web=pixel --json\n$/)
  })

  test('a selection that keeps nothing reads as the run failure, in both reports', () => {
    const failure = { class: 'usage', message: 'No test matches --tag "smoke" and --target web=pixel.' } as const
    const events = stamp([
      { ...variantRunStarted(root), files: [] },
      { type: 'run.finished', status: 'error', exitCode: 2, complete: false, counts: { passed: 0, failed: 0, error: 0, notRun: 0, inconclusive: 0 }, durationMs: 40, failure },
    ])
    assert.equal(
      human(events),
      [
        '',
        '  retest 0.0.0',
        '',
        '  Run failed',
        '    Usage error',
        '    No test matches --tag "smoke" and --target web=pixel.',
        '',
        '  Tests   none',
        '  Time    40 ms',
        `  Output  ${runFolder}`,
        '  Exit    2 · incomplete',
        '',
        '',
      ].join('\n'),
    )
    assert.equal(
      agent(events),
      [
        'retest: no tests ran in 40 ms, exit 2, incomplete',
        'run failed: usage No test matches --tag "smoke" and --target web=pixel.',
        `next: npx retest inspect ${runFolder} --json`,
        '',
      ].join('\n'),
    )
  })
})

describe('keep offer', () => {
  type Ran = { readonly result: RunResult; readonly events: RetestEvent[]; readonly lines: string[]; readonly root: string }

  type RunShape = {
    readonly files?: Readonly<Record<string, string>>
    readonly config?: string
    readonly testFiles?: readonly string[]
    readonly grep?: string
    readonly strict?: boolean
    readonly plain?: boolean
  }

  const twoTargets = `import { app, chromium, defineConfig } from 'retest'
export default defineConfig({
  apps: { web: app({ baseUrl: 'http://127.0.0.1:4173', targets: { stable: chromium({ executablePath: '/fake/stable' }), beta: chromium({ executablePath: '/fake/beta' }) } }) },
  timeouts: { action: 500, navigation: 1000, assertion: 300, test: 8000, cleanup: 1000 },
})
`

  const rowsFile = 'tests/rows.retest.ts'

  const rowsTests = `import { expect, test } from 'retest'

test.for([{ title: 'Draft' }, { title: 'Final' }])('saves $title', async ({ page }, row) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill(row.title)
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})
`

  const failedLine = lineOf("test('saves a draft'")

  // A run of the project on the fake browser, printed by the agent report as `retest run` prints it.
  async function ran(shape: RunShape = {}): Promise<Ran> {
    const project = runProject(shape.files)
    const loaded = await loadConfig(join(project.root, shape.config ?? configFileName))
    assert.ok(loaded.ok, loaded.ok ? '' : loaded.failure.message)
    const secrets = resolveSecrets(loaded.config, {})
    assert.ok(secrets.ok)
    const folder = newRunFolder()
    const { launch } = fakeLauncher()
    const events: RetestEvent[] = []
    const collector: Reporter = { name: 'collector', onEvent: (event) => void events.push(event), onRunEnd: () => undefined }
    const stdout = capture()
    const plainOption = shape.plain === false ? {} : { plain: { strict: shape.strict } }
    const agent = createAgentReporter({ stdout, runFolder: folder, ...plainOption })
    const options: RunOptions = {
      files: [...(shape.testFiles ?? [runFile])],
      rootDir: project.root,
      apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets },
      timeouts: { ...quickTimeouts, test: 8000 },
      outputDir: folder,
      headless: true,
      workers: 1,
      lastRunFile: false,
      signal: new AbortController().signal,
      ...(shape.grep === undefined ? {} : { selection: { grep: shape.grep } }),
      ...(shape.strict === true ? { strict: true } : {}),
    }
    const result = await runFilesWith(options, [agent, collector], launch)
    return { result, events, lines: stdout.text.trimEnd().split('\n'), root: project.root }
  }

  function offerOf(result: RunResult, events: readonly RetestEvent[]): ReturnType<typeof keepOffer> {
    const record = recordEvents(events)
    return keepOffer(result, record, runTargets(record, result))
  }

  function withTests(result: RunResult, change: (entry: TestResult) => TestResult): RunResult {
    return { ...result, files: result.files.map((entry) => ({ ...entry, tests: entry.tests.map(change) })) }
  }

  function withStarted(events: readonly RetestEvent[], change: (options: EventOfType<'run.started'>['options']) => EventOfType<'run.started'>['options']): RetestEvent[] {
    return events.map((event) => (event.type === 'run.started' ? { ...event, options: change(event.options) } : event))
  }

  function withApps(events: readonly RetestEvent[], apps: string[]): RetestEvent[] {
    return events.map((event) => (event.type === 'collection.completed' ? { ...event, tests: event.tests.map((each) => ({ ...each, apps })) } : event))
  }

  // The failure moved to a page the record does not name, as a popup the test's page opened.
  function failedOnPopup(events: readonly RetestEvent[]): RetestEvent[] {
    return events.map((event) => (event.type === 'assertion.failed' ? { ...event, session: 'web-popup' } : event))
  }

  test('a failed run without --keep ends with the command that keeps its screen, after the inspect line', async () => {
    const { lines } = await ran({ grep: 'saves a draft' })
    assert.match(lines.at(-3) ?? '', /^next: npx retest inspect /, lines.join('\n'))
    assert.deepEqual(lines.slice(-2), [`next: npx retest run ${runFile}:${failedLine} --keep`, '      keeps the failing screen open, to look at and try a line on'])
  })

  test('with several failed tests it names the first and says how many failed', async () => {
    const { lines } = await ran()
    assert.deepEqual(lines.slice(-2), [`next: npx retest run ${runFile}:${failedLine} --keep`, '      keeps the first of 2 failing screens open, to look at and try a line on'])
  })

  test('the command repeats --strict and a config other than the default one', async () => {
    const { lines } = await ran({ grep: 'saves a draft', strict: true, files: { 'shop.config.ts': runConfig }, config: 'shop.config.ts' })
    assert.equal(lines.at(-2), `next: npx retest run ${runFile}:${failedLine} --keep --config shop.config.ts --strict`)
  })

  test('a test.for row on one of two targets is named by its row and its target', async () => {
    const { lines, result } = await ran({ files: { [configFileName]: twoTargets, [rowsFile]: rowsTests }, testFiles: [rowsFile] })
    const first = result.files.flatMap((entry) => entry.tests).find((each) => each.status === 'failed')
    assert.deepEqual(first?.variant, { web: 'stable' }, 'the first failed test ran on stable')
    assert.deepEqual(lines.slice(-2), [`next: npx retest run "${rowsFile}:3#1" --keep --target web=stable`, '      keeps the first of 4 failing screens open, to look at and try a line on'])
  })

  test('a run that passed, and a report not told the run kept no screen, print what they printed before', async () => {
    const passed = await ran({ grep: 'shows the save button' })
    assert.match(passed.lines.at(-1) ?? '', /^next: npx retest inspect /, passed.lines.join('\n'))
    assert.equal(passed.lines.some((line) => line.includes('--keep')), false)
    const kept = await ran({ grep: 'saves a draft', plain: false })
    assert.match(kept.lines.at(-1) ?? '', /^next: npx retest inspect /, kept.lines.join('\n'))
    assert.equal(kept.lines.some((line) => line.includes('--keep')), false)
  })

  test('the first test that did not pass, by its file and line, with how many did not pass', async () => {
    const { result, events } = await ran()
    assert.deepEqual(offerOf(result, events), { file: runFile, line: failedLine, failed: 2 })
  })

  test('no screen of a phone, of an Electron app, or of an app no browser ran', async () => {
    const { result, events } = await ran({ grep: 'saves a draft' })
    const record = recordEvents(events)
    const targets = runTargets(record, result)
    const [entry] = [...targets.browsers]
    assert.ok(entry !== undefined)
    const [key, browser] = entry
    assert.ok(keepOffer(result, record, targets) !== undefined, 'a browser of its own keeps its screen')
    const phone: NativeInfo = {
      app: 'web',
      target: browser.target?.name ?? 'default',
      product: 'TaskPhone',
      sessionId: 'web-session',
      identity: {
        platform: 'ios-simulator',
        app: { bundleId: 'dev.retest.fixtures.taskphone', version: '1.0', build: '1', path: '/work/build/TaskPhone.app', sha256: 'a'.repeat(64) },
        os: { name: 'iOS', version: '26.5', build: '23F77' },
        device: { name: 'Retest iPhone 17', type: 'iPhone 17', udid: '6F1C2D3E-0000-4000-8000-000000000001' },
        executor: { name: 'WebDriverAgent', version: '16.13.6', commit: 'c'.repeat(40), commitVerified: false, productsSha256: 'd'.repeat(64), origin: 'adopted' },
        xcode: { version: '26.5', build: '17F42' },
      },
    }
    assert.equal(keepOffer(result, record, { ...targets, natives: new Map([[key, phone]]) }), undefined, 'a phone')
    const electron = { ...browser, target: { name: phone.target, electron: { version: '39.2.0', chromium: '142.0.7444.59' } } }
    assert.equal(keepOffer(result, record, { ...targets, browsers: new Map([[key, electron]]) }), undefined, 'an Electron app')
    assert.equal(keepOffer(result, record, { ...targets, browsers: new Map() }), undefined, 'an app no browser ran')
  })

  test('no screen of a test that asked for raw Playwright access, or whose body never reached its page', async () => {
    const { result, events } = await ran({ grep: 'saves a draft' })
    assert.equal(offerOf(withTests(result, (each) => ({ ...each, rawAccess: rawAccessStamp() })), events), undefined, 'raw access')
    const noCalls = events.filter((event) => !event.type.startsWith('action.') && !event.type.startsWith('assertion.'))
    assert.equal(offerOf(result, noCalls), undefined, 'no call reached a page')
  })

  test('the screen of the app the test failed on; a failure on a popup needs every app to be a browser', async () => {
    const { result, events } = await ran({ grep: 'saves a draft' })
    const twoApps = withApps(events, ['web', 'admin'])
    assert.ok(offerOf(result, twoApps) !== undefined, 'it failed on web, a browser')
    assert.ok(offerOf(result, failedOnPopup(events)) !== undefined, "a popup of web, the test's one app")
    assert.equal(offerOf(result, failedOnPopup(twoApps)), undefined, 'a popup of web or admin, and admin ran in no browser')
  })

  test('only a run the command line can repeat with --keep: from a config file, with no base URL, budget or Playwright file it gave', async () => {
    const { result, events, root } = await ran({ grep: 'saves a draft' })
    assert.ok(offerOf(result, events) !== undefined)
    assert.equal(offerOf(result, withStarted(events, (options) => ({ ...options, baseUrls: { web: 'http://127.0.0.1:4174' } }))), undefined, 'a base URL')
    assert.equal(offerOf(result, withStarted(events, (options) => ({ ...options, commandLineTimeouts: { action: 900 } }))), undefined, 'a budget')
    assert.equal(offerOf(result, withStarted(events, (options) => ({ ...options, playwright: true }))), undefined, 'Playwright test files')
    const withoutConfig = withStarted(events, (options) => {
      const { config, ...others } = options
      assert.equal(config, configFileName)
      return others
    })
    assert.equal(offerOf(result, withoutConfig), undefined, 'a run with --browser and no config')
    rmSync(join(root, configFileName))
    assert.equal(offerOf(result, events), undefined, 'a config file that is gone')
  })

  test('the targets named are those of an app with more than one, or every app when the collection is not known', async () => {
    const { result, events } = await ran({ grep: 'saves a draft' })
    const [entry] = result.files.flatMap((selected) => selected.tests)
    assert.ok(entry?.variant !== undefined)
    assert.equal(offerOf(result, events)?.targets, undefined, 'web has one target')
    const unknown = events.filter((event) => event.type !== 'collection.completed')
    assert.deepEqual(offerOf(result, unknown)?.targets, entry.variant)
  })

  test('formatKeepCommand names the test with its row, the config when it is not the default, the targets, and --strict or --no-strict', () => {
    assert.equal(formatKeepCommand({ file: 'tests/checkout.retest.ts', line: 3 }, 'linux'), 'npx retest run tests/checkout.retest.ts:3 --keep')
    assert.equal(formatKeepCommand({ file: 'tests/checkout.retest.ts', line: 3, row: 2 }, 'linux'), 'npx retest run "tests/checkout.retest.ts:3#2" --keep')
    assert.equal(formatKeepCommand({ file: 'tests/checkout.retest.ts', line: 3, config: 'retest.config.ts' }, 'linux'), 'npx retest run tests/checkout.retest.ts:3 --keep')
    assert.equal(formatKeepCommand({ file: 'tests/checkout.retest.ts', line: 3, strict: false }, 'linux'), 'npx retest run tests/checkout.retest.ts:3 --keep --no-strict')
    assert.equal(
      formatKeepCommand({ file: 'tests/my shop/checkout.retest.ts', line: 3, config: 'configs/shop.config.ts', targets: { web: 'beta', admin: 'stable' }, strict: true }, 'linux'),
      'npx retest run "tests/my shop/checkout.retest.ts:3" --keep --config configs/shop.config.ts --target admin=stable --target web=beta --strict',
    )
  })

  test('formatKeepCommand keeps forward slashes on Windows and keepWords counts screens', () => {
    assert.equal(formatKeepCommand({ file: 'tests\\checkout.retest.ts', line: 3, config: 'configs\\shop.config.ts' }, 'win32'), 'npx retest run tests/checkout.retest.ts:3 --keep --config configs/shop.config.ts')
    assert.equal(keepWords(1), 'keeps the failing screen open, to look at and try a line on')
    assert.equal(keepWords(3), 'keeps the first of 3 failing screens open, to look at and try a line on')
  })
})

describe('the short trace', () => {
  const kept: TraceScreen = { kind: 'kept', session: 's1' }

  function lamp(): ShortTrace {
    const { trace } = keptRunAnswer
    assert.ok(trace !== null)
    return trace
  }

  function fitsOneScreen(lines: readonly string[]): void {
    assert.ok(lines.length <= 22, `${lines.length} lines, more than 22:\n${lines.join('\n')}`)
    for (const line of lines) assert.ok([...line].length <= traceWidth, `a line of ${[...line].length} characters:\n${line}`)
  }

  // A run of one test of the project on the fake browser, read back from its run folder as `retest inspect` reads it.
  async function ranFolder(name: string): Promise<{ trace: ShortTrace | undefined; folder: string }> {
    const project = runProject()
    const loaded = await loadConfig(join(project.root, configFileName))
    assert.ok(loaded.ok, loaded.ok ? '' : loaded.failure.message)
    const secrets = resolveSecrets(loaded.config, {})
    assert.ok(secrets.ok)
    const folder = newRunFolder()
    const { launch } = fakeLauncher()
    const options: RunOptions = {
      files: [runFile],
      rootDir: project.root,
      apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets },
      timeouts: { ...quickTimeouts, test: 8000 },
      outputDir: folder,
      headless: true,
      workers: 1,
      lastRunFile: false,
      signal: new AbortController().signal,
      selection: { grep: name },
    }
    await runFilesWith(options, [], launch)
    const read = readRunFolder(folder)
    return { trace: shortTrace({ result: read.result, events: read.events, runFolder: folder }), folder }
  }

  test('reads in this order: the failing line, the steps, what the check saw, the console, the network, the rule and the screen', () => {
    assert.deepEqual(traceLines(lamp(), kept), [
      'Failed pays for a cart                   tests/checkout.retest.ts:42   0:07',
      '  step 1   open the shop                 passed',
      '  step 2   pay                           passed',
      '  step 3   see the paid order            failed after 5.0s',
      '           expect testId "notice" toHaveText',
      '           expected: "/^Order #\\\\d+ is paid\\\\.$/"',
      '           saw: "Card declined"',
      '  console  1 error   Payment failed: POST /orders answered 500: Something went',
      '                     wrong. (checkout.js:57)',
      '  network  POST /orders 500',
      '  rule     none',
      '  screen   kept open as session s1       next: look s1',
    ])
  })

  test('names the rule a refusal carries in its details, and says why a screen was not kept', () => {
    const refused: ShortTrace = { ...lamp(), rule: 'R7 real-input', failure: { call: 'click button "Pay now"', problem: 'not_actionable: "Pay now" is covered by "Cookie banner".' } }
    const lines = traceLines(refused, { kind: 'not-kept', reason: 'The browser of shop was gone when the test ended, so no page was kept.' })
    assert.ok(lines.includes('  rule     R7 real-input'), lines.join('\n'))
    assert.ok(lines.includes('           not_actionable: "Pay now" is covered by "Cookie banner".'), lines.join('\n'))
    assert.deepEqual(lines.slice(-2), ['  screen   not kept: The browser of shop was gone when the test ended, so no', '           page was kept.'])
  })

  test('says what was not captured, rather than that nothing went wrong', () => {
    const blind: ShortTrace = { ...lamp(), console: { state: 'not-captured', reason: 'Firefox gives no console to Retest' }, network: { state: 'captured', failed: [], count: 0 } }
    const lines = traceLines(blind, kept)
    assert.ok(lines.includes('  console  not captured: Firefox gives no console to Retest'), lines.join('\n'))
    assert.ok(lines.includes('  network  no failed requests'), lines.join('\n'))
  })

  test('fits on one screen whatever the test did: forty long steps, long values, many errors and requests, warnings and other tests', () => {
    const long = 'a step whose name runs on and on, past any column a terminal has, and further still'
    const crowded: ShortTrace = {
      status: 'error',
      title: `a test with a title far longer than a terminal line ${'and longer '.repeat(8)}`,
      file: `tests/${'very/deep/'.repeat(8)}checkout.retest.ts`,
      line: 4242,
      durationMs: 3_725_000,
      steps: Array.from({ length: 40 }, (_, index): TraceStep => ({ label: `${long} ${index + 1}`, outcome: index === 39 ? 'failed' : 'passed', durationMs: 1234 })),
      failedStep: 39,
      failure: { call: `expect text ${'"Order"'.repeat(20)} toHaveText`, expected: `"${'x'.repeat(300)}"`, saw: `"${'y '.repeat(300)}"`, problem: 'timeout: the test ran longer than its budget '.repeat(10) },
      console: { state: 'captured', errors: 312, first: { text: 'TypeError: '.repeat(40), place: `${'bundle-'.repeat(12)}.js:88` }, partial: 'a long reason the capture lost some messages '.repeat(5) },
      network: { state: 'captured', failed: Array.from({ length: 10 }, (_, index): TraceRequest => ({ method: 'POST', path: `/${'segment/'.repeat(20)}${index}`, status: 500 })), count: 37 },
      rule: 'R8 nothing-unasked',
      warnings: ['An advisory AI check did not pass: the page should look like a receipt and it does not, by a long way.', 'A second warning', 'A third'],
      otherTests: 12,
    }
    fitsOneScreen(traceLines(crowded, { kind: 'not-kept', reason: 'A reason that goes on far past the end of the line, and on, and on, and on, and on, and on, and on, again and again.' }))
    const lines = traceLines(crowded, kept)
    fitsOneScreen(lines)
    assert.ok(lines.includes('  36 earlier steps left out'), lines.join('\n'))
    assert.ok(lines.some((line) => line.startsWith('  step 40  ') && line.endsWith('failed after 1.2s')), lines.join('\n'))
    assert.ok(lines.some((line) => line.startsWith('           and 35 more')), lines.join('\n'))
    assert.ok(lines.includes('  rule     R8 nothing-unasked'), lines.join('\n'))
    assert.ok(lines.some((line) => line.startsWith('  console  312 errors   ') || line.includes('(bundle-')), lines.join('\n'))
  })

  test('travels as data the wire reads with its schema', () => {
    assert.deepEqual(parse(shortTraceSchema, JSON.parse(JSON.stringify(lamp()))), { ok: true, value: lamp() })
  })

  test('writes a locator short: its role and name, its test id, label, text, placeholder or selector', () => {
    assert.equal(shortLocator({ by: 'role', role: 'button', name: 'Pay now' }), 'button "Pay now"')
    assert.equal(shortLocator({ by: 'testId', value: 'notice', within: [{ by: 'css', selector: 'main' }] }), 'testId "notice"')
    assert.equal(shortLocator({ by: 'text', text: { pattern: '^Order #', flags: 'i' }, pick: 'first' }), 'text /^Order #/i.first()')
    assert.equal(shortLocator({ by: 'label', text: 'Card number' }), 'label "Card number"')
    assert.equal(shortLocator({ by: 'altText', text: 'Company logo' }), 'altText "Company logo"')
    assert.equal(shortLocator({ by: 'xpath', selector: '//main' }), 'xpath "//main"')
  })

  test('writes a locator whose last step narrows the one before whole, since that step says nothing alone', () => {
    assert.equal(shortLocator({ by: 'filter', hasText: 'Milk', within: [{ by: 'role', role: 'listitem' }] }), "getByRole('listitem').filter({ hasText: 'Milk' })")
  })

  test("of a run names the failing check's line, each step by its name, and what the check expected and saw", async () => {
    const { trace } = await ranFolder('saves a draft')
    assert.ok(trace !== undefined, 'the test failed, so it has a trace')
    assert.deepEqual([trace.status, trace.title, trace.file, trace.line], ['failed', 'saves a draft', runFile, lineOf("getByTestId('saved-task')).toHaveText('Release checklist')")])
    assert.deepEqual(trace.steps.map((step) => [step.label, step.outcome]), [['open the tasks', 'passed'], ['write a title', 'passed'], ['save it', 'passed'], ['see it saved', 'failed']])
    assert.equal(trace.failedStep, 3)
    assert.deepEqual(trace.failure, { call: 'expect testId "saved-task" toHaveText', expected: '"Release checklist"', saw: '"Draft"' })
    assert.equal(trace.rule, null)
    fitsOneScreen(traceLines(trace, kept))
  })

  test('of a test that fails after forty steps fits on one screen, and names the fortieth', async () => {
    const { trace } = await ranFolder('looks forty times')
    assert.ok(trace !== undefined, 'the test failed, so it has a trace')
    assert.equal(trace.steps.length, 41, 'the goto outside a step, then forty steps')
    assert.equal(trace.failedStep, 40)
    const lines = traceLines(trace, kept)
    fitsOneScreen(lines)
    assert.match(lines[0] ?? '', new RegExp(`^Failed looks forty times +${runFile.replaceAll('.', '\\.')}:${lineOf("'Never saved")} +0:0\\d$`))
    assert.ok(lines.includes('  37 earlier steps left out'), lines.join('\n'))
    assert.ok(lines.some((line) => line.startsWith('  step 41  see a task that was never saved')), lines.join('\n'))
  })

  test('is undefined for a run whose tests all passed cleanly', async () => {
    const { trace } = await ranFolder('shows the save button')
    assert.equal(trace, undefined)
  })

  test('names a test that passed with a warning as Warning, with the rule and what to do, never as a clean pass', async () => {
    const { trace } = await ranFolder('opens the page and checks nothing')
    assert.ok(trace !== undefined, 'a test that proved nothing has a trace')
    assert.deepEqual([trace.status, trace.rule, trace.failedStep, trace.failure], ['warned', 'R2', null, {}])
    const lines = traceLines(trace, { kind: 'not-kept', reason: 'Every test passed, so no page was kept.' })
    fitsOneScreen(lines)
    assert.match(lines[0] ?? '', new RegExp(`^Warning opens the page and checks nothing +${runFile.replaceAll('.', '\\.')}:${lineOf("test('opens the page and checks nothing'")} +0:0\\d$`))
    assert.ok(lines.includes('  rule     R2 must-check'), lines.join('\n'))
    const warning = lines.slice(lines.findIndex((line) => line.startsWith('  warning')))
    assert.match(warning.join(' ').replace(/\s+/g, ' '), /warning R2 must-check: No check ran in this test\. Add an expect\(\) on the page for what the person should see at the end\./)
  })
})

describe('a target whose driver does not enforce every part of R7 and R8', () => {
  const root = variantProject()
  const windowPart: NotEnforced = { rule: 'R8', part: 'window', capability: 'popupBlocker' }
  const keyPart: NotEnforced = { rule: 'R7', part: 'key', capability: 'keyGuard' }

  // The run of the variant fixtures, each attempt with its execution record: the sessions on web=pixel name the parts
  // given, on each of its two tests, and those on web=chromium name none.
  function runWith(onPixel: readonly NotEnforced[]): { events: RetestEvent[]; result: RunResult } {
    const events = variantRun(root)
    const result = variantResult(events)
    const withExecution = (entry: TestResult): TestResult => {
      const parts = entry.variant?.['web'] === 'pixel' && onPixel.length > 0 ? { notEnforced: [...onPixel] } : {}
      const session = { app: 'web', sessionId: `${entry.attemptId}:web`, engine: 'chromium', product: 'Chrome', version: '154.0.7195.41', ...parts }
      return { ...entry, execution: { ...execution, sessions: [session] } }
    }
    return { events, result: { ...result, files: result.files.map((entry) => ({ ...entry, tests: entry.tests.map(withExecution) })) } }
  }

  function human(run: { events: RetestEvent[]; result: RunResult }): string {
    const stdout = capture()
    const reporter = createHumanReporter({ stdout, stderr: capture(), color: false, runFolder })
    for (const event of run.events) reporter.onEvent(event)
    reporter.onRunEnd(run.result)
    return stdout.text
  }

  function agent(run: { events: RetestEvent[]; result: RunResult }): string {
    const stdout = capture()
    const reporter = createAgentReporter({ stdout, runFolder })
    for (const event of run.events) reporter.onEvent(event)
    reporter.onRunEnd(run.result)
    return stdout.text
  }

  test('each part is said in plain words, the rule first', () => {
    assert.equal(describeNotEnforced({ rule: 'R8', part: 'dialog', capability: 'alerts' }), 'R8 nothing-unasked: Retest does not fail an action on an alert nobody waited for.')
    assert.equal(describeNotEnforced({ rule: 'R8', part: 'dialog', capability: 'dialogs' }), 'R8 nothing-unasked: Retest does not fail an action on a dialog nobody waited for.')
    assert.equal(describeNotEnforced({ rule: 'R8', part: 'file-picker', capability: 'filePicker' }), 'R8 nothing-unasked: Retest does not fail an action on a file picker nobody waited for.')
    assert.equal(describeNotEnforced(windowPart), 'R8 nothing-unasked: Retest does not block a window the page opens with no click.')
    assert.equal(describeNotEnforced(keyPart), 'R7 real-input: Retest does not stop a key that would land on another element.')
  })

  test('is named once, with each part once, however many of its tests ran', () => {
    assert.deepEqual(unenforcedTargets(runWith([windowPart, keyPart]).result), [{ target: 'web=pixel', parts: [windowPart, keyPart] }])
    assert.deepEqual(unenforcedTargets(runWith([]).result), [])
  })

  test('the human report names it once, above the warnings and the summary', () => {
    const shown = human(runWith([windowPart, keyPart]))
    const block = [
      '  ! Not enforced on web=pixel',
      '        R8 nothing-unasked: Retest does not block a window the page opens with no click.',
      '        R7 real-input: Retest does not stop a key that would land on another element.',
    ].join('\n')
    assert.equal(shown.split('Not enforced').length, 2, shown)
    assert.ok(shown.includes(`\n${block}\n`), shown)
    assert.ok(shown.indexOf(block) < shown.indexOf('\n  Tests '), shown)
  })

  test('the agent report names each part on a line of its own, near the top', () => {
    const lines = agent(runWith([windowPart, keyPart])).split('\n')
    const named = lines.filter((line) => line.startsWith('not enforced '))
    assert.deepEqual(named, [
      'not enforced web=pixel R8 nothing-unasked: Retest does not block a window the page opens with no click.',
      'not enforced web=pixel R7 real-input: Retest does not stop a key that would land on another element.',
    ])
    assert.ok(lines.indexOf(named[0] ?? '') < lines.findIndex((line) => line.startsWith('next: ')))
  })

  test('the HTML report names it once, at the top', async () => {
    const run = runWith([windowPart, keyPart])
    const html = await reportOf(writeFolder(temporaryFolder(), 'not-enforced', run))
    assert.equal(html.split('Not enforced on web=pixel').length, 2)
    assert.ok(html.includes('<div class="notice notice-error words"><p>Not enforced on web=pixel</p><p class="small">R8 nothing-unasked: Retest does not block a window the page opens with no click.</p><p class="small">R7 real-input: Retest does not stop a key that would land on another element.</p></div>'), html)
    assert.ok(html.indexOf('Not enforced on web=pixel') < html.indexOf('<table'))
  })

  test('a run whose drivers enforce every part shows nothing new', async () => {
    const run = runWith([])
    const plainRun = { events: run.events, result: variantResult(run.events) }
    assert.equal(human(run), human(plainRun))
    assert.equal(agent(run), agent(plainRun))
    const html = await reportOf(writeFolder(temporaryFolder(), 'enforced', run))
    assert.equal(html.includes('Not enforced'), false)
  })
})

describe('host checks in human and agent reports', () => {
  const root = checkoutProject()
  const inspect = `npx retest inspect ${runFolder} --test "tests/checkout.retest.ts > places an order"`
  // The screenshot is named joined to the run folder the report was given, as this platform writes it.
  const screenshot = join(runFolder, 'artifacts/checkout-places-an-order-web-failure.png')

  function human(events: RetestEvent[], options: { color?: boolean; result?: RunResult } = {}): string {
    const stdout = capture()
    const reporter = createHumanReporter({ stdout, stderr: capture(), color: options.color ?? false, runFolder })
    for (const event of events) reporter.onEvent(event)
    reporter.onRunEnd(options.result ?? hostCheckResult(events))
    return stdout.text
  }

  function agent(events: RetestEvent[], result: RunResult = hostCheckResult(events)): string {
    const stdout = capture()
    const reporter = createAgentReporter({ stdout, runFolder })
    for (const event of events) reporter.onEvent(event)
    reporter.onRunEnd(result)
    return stdout.text
  }

  function card(report: string): string {
    return report.slice(report.indexOf('  ✗ tests/checkout.retest.ts › places an order'), report.indexOf('  Tests'))
  }

  // The checks the runner writes, with the test's failure replaced, as a folder read without its events has them.
  function withFailure(events: RetestEvent[], change: (event: Extract<RetestEvent, { type: 'test.finished' }>) => RetestEvent): RetestEvent[] {
    return events.map((event) => (event.type === 'test.finished' ? change(event) : event))
  }

  test('passing checks are quiet: one summary row, aligned with the others', () => {
    const report = human(hostChecksPassRun(root))
    assert.match(report, /\n {4}✓ places an order {2}900 ms\n\n/)
    assert.doesNotMatch(report, /host check|Host check failed|Not run/)
    assert.match(
      report,
      new RegExp(`\\n {2}Tests {8}1 passed\\n {2}Checks {7}1 passed\\n {2}Host checks {2}3 passed\\n {2}Time {9}1\\.2s\\n {2}Output {7}${runFolder}\\n {2}Exit {9}0\\n\\n$`),
    )
  })

  test('each failed check is a block of its own: which check, on which app, what it expected and what the page showed', () => {
    assert.equal(
      card(human(hostCheckFailureRun(root))),
      [
        '  ✗ tests/checkout.retest.ts › places an order  11s',
        '',
        '    Host check failed  address on web',
        '    Expected         http://127.0.0.1:4173/thanks',
        '    Page             http://127.0.0.1:4173/cart',
        '    Waited           5s, looked 14 times, limit 5s',
        '',
        '    Host check failed  text named "order confirmed" on web',
        '    Expected         "Order placed"',
        '    Page             http://127.0.0.1:4173/cart, text not found',
        '    Waited           5s, looked 14 times, limit 5s',
        '',
        '    tests/checkout.retest.ts:3:1',
        "      1 │ import { expect, test } from 'retest'",
        '      2 │',
        "    › 3 │ test('places an order', async ({ page }) => {",
        "      4 │   await page.goto('/cart')",
        '',
        `    Screenshot       ${screenshot}`,
        `    Inspect          ${inspect}`,
        '',
        '',
      ].join('\n'),
    )
  })

  // The command line gives no host checks, so no command it could print runs a host's test again as it ran.
  test('a run with host checks prints no rerun command, and its card points to inspect', () => {
    const report = human(hostCheckFailureRun(root))
    assert.doesNotMatch(report, /Rerun|retest run/)
    assert.ok(report.includes(`\n    Inspect          ${inspect}\n`), report)
  })

  test('the summary counts the checks, worst first', () => {
    assert.match(human(hostCheckFailureRun(root)), /\n {2}Tests {8}1 failed\n {2}Checks {7}1 passed\n {2}Host checks {2}2 failed · 1 passed\n/)
  })

  test('a body that failed lists every check as not run, after its own failure', () => {
    const shown = card(human(bodyFailureRun(root)))
    assert.match(
      shown,
      /\n {4}Waited {11}5s for toHaveText, looked 3 times, limit 5s\n\n {4}Not run {10}host check address on web: http:\/\/127\.0\.0\.1:4173\/thanks\n {4}Not run {10}host check text named "order confirmed" on web: "Order placed"\n {4}Not run {10}host check text on web: no "Error", any case\n\n {4}tests\/checkout\.retest\.ts:7:3\n/,
    )
    assert.doesNotMatch(shown, /Host check failed/)
    assert.match(human(bodyFailureRun(root)), /\n {2}Host checks {2}3 not run\n/)
  })

  test('a result read without its events still shows the failed checks, with their messages', () => {
    const events = hostCheckFailureRun(root)
    const shown = card(human(events.filter((event) => !('testId' in event)), { result: hostCheckResult(events) }))
    assert.match(
      shown,
      /^ {2}✗ [^\n]+\n\n {4}Host check failed {2}address on web\n {4}The page was at http:\/\/127\.0\.0\.1:4173\/cart, not http:\/\/127\.0\.0\.1:4173\/thanks\.\n {4}Expected {9}http:\/\/127\.0\.0\.1:4173\/thanks\n\n {4}Host check failed {2}text named "order confirmed" on web\n {4}The page did not show "Order placed"\.\n {4}Expected {9}"Order placed"\n\n/,
    )
    assert.doesNotMatch(shown, /Page {13}|Waited/)
  })

  test('also is left out when the blocks show it, and kept when it says more', () => {
    const events = hostCheckFailureRun(root)
    assert.doesNotMatch(human(events), /\n {4}also /)
    const cleanup = 'cleanup_failed: The browser context did not close within 10000 ms.'
    const more = withFailure(events, (event) => {
      const also = `${String(event.failure?.details?.['also'])}\n${cleanup}`
      return { ...event, failure: { ...offThanks, details: { also } } }
    })
    assert.match(human(more), /\n {4}Waited {11}5s, looked 14 times, limit 5s\n {4}also {13}"host_check_failed: The page did not show \\"Order placed\\"\.\\ncleanup_failed: The browser context did not close within 10000 ms\."\n\n {4}Host check failed {2}text/)
  })

  test('the details the runner writes for a failed check are not printed again under its block', () => {
    const events = withFailure(hostCheckFailureRun(root), (event) => {
      const details = { ...event.failure?.details, expected: 'http://127.0.0.1:4173/thanks', received: cartUrl, attempts: 14, timeoutMs: 5000 }
      return { ...event, failure: { ...offThanks, details } }
    })
    const shown = card(human(events))
    assert.doesNotMatch(shown, /\n {4}(expected|received|attempts|timeoutMs) /)
    assert.match(shown, /\n {4}Page {13}http:\/\/127\.0\.0\.1:4173\/cart\n/)
  })

  test('a check that could not read the page keeps its message, since the page it saw says nothing of why', () => {
    const lost: Failure = { class: 'session_lost', message: 'The browser closed while the check read the page.' }
    const events = hostCheckFailureRun(root).map((event): RetestEvent => {
      if (event.type === 'host_check.failed' && event.check.kind === 'address') return { ...event, failure: lost }
      return event.type === 'test.finished' ? { ...event, status: 'error', failure: lost } : event
    })
    assert.match(
      card(human(events)),
      /\n {4}Browser lost {5}address on web\n {4}The browser closed while the check read the page\.\n {4}Expected {9}http:\/\/127\.0\.0\.1:4173\/thanks\n {4}Page {13}http:\/\/127\.0\.0\.1:4173\/cart\n/,
    )
  })

  test('colours only when asked, with the same words', () => {
    const coloured = human(hostCheckFailureRun(root), { color: true })
    assert.ok(coloured.includes('\u001b[31m\u001b[1mHost check failed\u001b[22m\u001b[39m  address on web\n'), coloured)
    assert.equal(plain(coloured), human(hostCheckFailureRun(root)))
  })

  test('agent report prints one line per failed check, with what it expected and what the page showed; passing checks add nothing', () => {
    assert.equal(
      agent(hostCheckFailureRun(root)),
      [
        'retest: 1 failed (1) in 11.3s, exit 1',
        'fail tests/checkout.retest.ts:3 places an order',
        `  host_check_failed address on web expected http://127.0.0.1:4173/thanks, page ${cartUrl}`,
        '  waited 5003ms, looked 14 times, limit 5000ms',
        `  host_check_failed text named "order confirmed" on web expected "Order placed", page ${cartUrl}, text not found`,
        '  waited 5003ms, looked 14 times, limit 5000ms',
        `  screenshot ${screenshot}`,
        `next: npx retest inspect ${runFolder} --test "${placesOrder}" --json`,
        '',
      ].join('\n'),
    )
    assert.equal(agent(hostChecksPassRun(root)), `retest: 1 passed (1) in 1.2s, exit 0\nnext: npx retest inspect ${runFolder} --json\n`)
  })

  test('agent report lists each check a failed body kept from running', () => {
    const lines = agent(bodyFailureRun(root)).split('\n')
    assert.deepEqual(lines.slice(5, 9), [
      '  not run host check address on web: http://127.0.0.1:4173/thanks',
      '  not run host check text named "order confirmed" on web: "Order placed"',
      '  not run host check text on web: no "Error", any case',
      `  screenshot ${screenshot}`,
    ])
  })

  test('the proxy line names the server and bypass rules, and never shows credentials', () => {
    assert.match(
      human(hostChecksPassRun(root)),
      /\n {2}started web=chrome {2}Chrome 154\.0\.7195\.41 · proxy http:\/\/127\.0\.0\.1:8080 · bypass <-loopback>, \*\.internal\n/,
    )
    const events = hostChecksPassRun(root).map((event) =>
      event.type === 'browser.started' && event.target !== undefined
        ? { ...event, target: { ...event.target, proxy: { server: 'http://ada:hunter22@127.0.0.1:8080' } } }
        : event,
    )
    const report = human(events)
    assert.match(report, /· proxy http:\/\/127\.0\.0\.1:8080\/\n/)
    assert.doesNotMatch(report, /ada|hunter22/)
  })
})

describe('host check formatting and counting', () => {
  const origin = 'https://app.example'
  const events = hostCheckFailureRun(checkoutProject())
  const result = hostCheckResult(events)
  const placed = result.files[0]?.tests[0] ?? assert.fail('the run has its test')
  const recorded = recordEvents(events).test(placesOrder, placed.variantKey)?.events ?? []

  test('its heading is its kind, the name the caller gave it, and its app when there is one to name', () => {
    assert.equal(hostCheckHeading(onThanks), 'address')
    assert.equal(hostCheckHeading(orderPlaced, 'web'), 'text named "order confirmed" on web')
    assert.equal(hostCheckHeading({ kind: 'text', name: 'a\u001b[31m\u009b', text: 'x' }), 'text named "a\\u001b[31m\\u009b"')
  })

  test('what it asks of the page', () => {
    const address = (path?: string | RegExp): string => hostCheckExpectation(hostCheckRecord({ kind: 'address', origin, ...(path === undefined ? {} : { path }) }))
    assert.equal(address('/done'), 'https://app.example/done')
    assert.equal(address(), 'https://app.example, any path')
    assert.equal(address(/^\/orders\/\d+$/i), 'https://app.example, path matching /^\\/orders\\/\\d+$/i')
    assert.equal(hostCheckExpectation({ kind: 'text', text: 'Order placed' }), '"Order placed"')
    assert.equal(hostCheckExpectation({ kind: 'text', text: 'order placed', ignoreCase: true }), '"order placed", any case')
    assert.equal(hostCheckExpectation(noError), 'no "Error", any case')
    assert.equal(hostCheckExpectation({ kind: 'text', text: 'Error', absent: true }), 'no "Error"')
  })

  test('on one line, with its app when there is one to name', () => {
    assert.equal(describeHostCheck(onThanks, 'web'), 'address on web: http://127.0.0.1:4173/thanks')
    assert.equal(describeHostCheck(orderPlaced), 'text named "order confirmed": "Order placed"')
  })

  test('what the page showed it', () => {
    assert.equal(hostCheckPage(onThanks, { url: 'http://127.0.0.1:4173/cart' }), 'http://127.0.0.1:4173/cart')
    assert.equal(hostCheckPage(onThanks, {}), '(no web address)')
    assert.equal(hostCheckPage(orderPlaced, { url: 'http://127.0.0.1:4173/cart', found: false }), 'http://127.0.0.1:4173/cart, text not found')
    assert.equal(hostCheckPage(noError, { url: 'http://127.0.0.1:4173/cart', found: true }), 'http://127.0.0.1:4173/cart, text found')
    assert.equal(hostCheckPage(orderPlaced, { url: 'http://127.0.0.1:4173/feed', body: false }), 'http://127.0.0.1:4173/feed, no body to read')
    assert.equal(hostCheckPage(orderPlaced, { url: 'http://127.0.0.1:4173/\u009b' }), 'http://127.0.0.1:4173/\\u009b')
  })

  test('how long it looked', () => {
    assert.equal(describeHostCheckWait({ actual: {}, attempts: 1, timeoutMs: 5000, durationMs: 12 }, formatDuration), '12 ms, looked 1 time, limit 5s')
  })

  test('the failed ones come from their events, with what they saw', () => {
    const [first, second, ...rest] = failedHostChecks(recorded, placed)
    assert.deepEqual(first, { check: onThanks, app: 'web', failure: offThanks, looked: { actual: { url: 'http://127.0.0.1:4173/cart' }, attempts: 14, timeoutMs: 5000, durationMs: 5003 } })
    assert.equal(second?.check, orderPlaced)
    assert.deepEqual(rest, [])
  })

  test('without events they come from the result, and say nothing of what they saw', () => {
    assert.deepEqual(
      failedHostChecks([], placed).map((check) => [check.check.kind, check.app, check.looked]),
      [
        ['address', 'web', undefined],
        ['text', 'web', undefined],
      ],
    )
  })

  test('a run with no config names no app', () => {
    const { variant, variantKey, ...plainPlaced } = placed
    assert.ok(variant !== undefined && variantKey !== undefined)
    const unnamed: TestResult = { ...plainPlaced, hostChecks: [{ check: orderPlaced, app: 'page', status: 'not_run' }] }
    assert.deepEqual(notRunHostChecks(unnamed), [{ check: orderPlaced }])
    assert.equal(failedHostChecks(recorded, unnamed)[0]?.app, undefined)
  })

  test('only the ones that did not run are listed as not run', () => {
    const checks: HostCheckRecord[] = [onThanks, orderPlaced]
    const listed: TestResult = { ...placed, hostChecks: [{ check: onThanks, app: 'web', status: 'passed' }, ...checks.map((check) => ({ check, app: 'admin', status: 'not_run' as const }))] }
    assert.deepEqual(notRunHostChecks(listed), [
      { check: onThanks, app: 'admin' },
      { check: orderPlaced, app: 'admin' },
    ])
  })

  test('counted across tests, worst first, and nothing when no test had any', () => {
    assert.deepEqual(countHostChecks([placed, { ...placed, hostChecks: [{ check: onThanks, app: 'web', status: 'not_run' }] }]), ['2 failed', '1 passed', '1 not run'])
    const { hostChecks, ...without } = placed
    assert.ok(hostChecks !== undefined)
    assert.deepEqual(countHostChecks([without]), [])
  })
})

describe('failure card improvements: no Scope paragraph, near matches and R9 whole text', () => {
  const root = projectFolder()
  const runFolder = '.retest/runs/card-cases'
  const at = (line: number, column = 3) => ({ file, line, column })
  const scope = { testId: `${file} > saves a task`, attemptId: 'attempt-1', session: 'web' }
  const pageUrl = 'http://127.0.0.1:4173/shop'
  const pageTitle = 'Lamp shop'

  function renderBoth(events: RetestEvent[]): { human: string; agent: string; trace: string } {
    const result = resultOf(events)
    const humanOut = capture()
    const agentOut = capture()
    const human = createHumanReporter({ stdout: humanOut, stderr: capture(), color: false, runFolder })
    const agent = createAgentReporter({ stdout: agentOut, runFolder })
    for (const event of events) {
      human.onEvent(event)
      agent.onEvent(event)
    }
    human.onRunEnd(result)
    agent.onRunEnd(result)
    const built = shortTrace({ result, events, runFolder })
    const trace = built === undefined ? '' : traceLines(built, { kind: 'kept', session: 's1' }).join('\n')
    return { human: humanOut.text, agent: agentOut.text, trace }
  }

  function cardEvents(assertion: Extract<EventBody, { type: 'assertion.failed' }>, diagnostics?: Extract<EventBody, { type: 'diagnostics.finished' }>): RetestEvent[] {
    return stamp([
      runStarted(root),
      { type: 'test.started', ...scope, name: 'saves a task', file, location: at(3, 1) },
      assertion,
      ...(diagnostics === undefined ? [] : [diagnostics]),
      { type: 'test.finished', ...scope, status: 'failed', durationMs: 5100, assertionCount: 1, failure: assertion.failure },
      { type: 'run.finished', status: 'failed', exitCode: 1, complete: true, counts: { passed: 0, failed: 1, error: 0, inconclusive: 0, skipped: 0, notRun: 0 }, durationMs: 5200 },
    ])
  }

  test('case 1: a failed check with diagnostics omits the Scope paragraph in human and agent reports', () => {
    const failure: Failure = { class: 'check_failed', message: "getByTestId('total') has text \"$12\", expected \"$53\".", location: at(7) }
    const assertion: Extract<EventBody, { type: 'assertion.failed' }> = {
      type: 'assertion.failed',
      ...scope,
      matcher: 'toHaveText',
      locator: { by: 'testId', value: 'total' },
      pageUrl,
      pageTitle,
      expected: truncateText('$53'),
      actual: truncateText('$12'),
      comparison: textComparison,
      attempts: 13,
      timeoutMs: 5000,
      durationMs: 5002,
      location: at(7),
      failure,
    }
    const diagnostics: Extract<EventBody, { type: 'diagnostics.finished' }> = {
      type: 'diagnostics.finished',
      ...scope,
      sessionId: 'attempt-1:web',
      diagnostics: {
        app: 'web',
        sessionId: 'attempt-1:web',
        path: 'diagnostics/web.jsonl',
        scope: {
          engine: 'chromium',
          source: 'page_target',
          console: { covered: ['top_level_document'], notCovered: [] },
          network: { covered: ['top_level_document'], notCovered: [] },
          reason: "Playwright names each request by the frame that made it, so a dedicated worker's request is recorded as its page's.",
        },
        console: { state: 'complete', entries: 0, errors: 0, warnings: 0, runtimeErrors: 0, handledLater: 0, dropped: 0, truncated: 0, bytes: 0 },
        network: { state: 'complete', requests: 4, httpErrors: 0, transportFailures: 0, canceled: 0, pending: 0, outOfScope: 0, dropped: 0, truncated: 0, bytes: 200 },
      },
    }
    const { human, agent } = renderBoth(cardEvents(assertion, diagnostics))
    // The diagnostics file is named joined to the run folder the report was given, as this platform writes it.
    const diagnosticsFile = join(runFolder, 'diagnostics/web.jsonl')
    assert.ok(human.includes(`\n    Diagnostics      web: console empty · network 4 requests · ${diagnosticsFile}\n`), human)
    assert.doesNotMatch(human, /Scope|Playwright names each request/)
    assert.ok(agent.includes(`\n  diagnostics web: console empty · network 4 requests · ${diagnosticsFile}\n`), agent)
    assert.doesNotMatch(agent, /\n {2}scope |Playwright names each request/)
  })

  test('case 2: a locator that found nothing suggests a near match from the look and omits null received/Compared', () => {
    const emptyLook = { count: 0, visible: null, text: null, value: null, checked: null, enabled: null, items: [], itemsTruncated: false, near: ['count', 'total'] }
    assert.deepEqual(notFoundNearDetails({ by: 'testId', value: 'totl' }, emptyLook), { near: 'total' })
    assert.deepEqual(notFoundNearDetails({ by: 'testId', value: 'cuont' }, emptyLook), { near: 'count' })
    assert.deepEqual(notFoundNearDetails({ by: 'testId', value: 'missing' }, emptyLook), {})

    const failure: Failure = {
      class: 'not_found',
      message: "getByTestId('totl') matched no element. Looked 13 times in 5000 ms.",
      location: at(7),
      details: { expected: truncateText('$53'), received: null, attempts: 13, timeoutMs: 5000, comparison: textComparison, near: 'total' },
    }
    const assertion: Extract<EventBody, { type: 'assertion.failed' }> = {
      type: 'assertion.failed',
      ...scope,
      matcher: 'toHaveText',
      locator: { by: 'testId', value: 'totl' },
      pageUrl,
      pageTitle,
      expected: truncateText('$53'),
      actual: null,
      comparison: textComparison,
      attempts: 13,
      timeoutMs: 5000,
      durationMs: 5002,
      location: at(7),
      failure,
    }
    const { human, agent, trace } = renderBoth(cardEvents(assertion))
    const card = human.slice(human.indexOf('    Not found'), human.indexOf(`\n\n    ${file}:7:3`))
    assert.equal(
      card,
      [
        '    Not found        toHaveText',
        '    No element has the test id "totl". Did you mean "total"?',
        "    Locator          getByTestId('totl')",
        '    Page             "Lamp shop" at http://127.0.0.1:4173/shop',
        '    Waited           5s for toHaveText, looked 13 times, limit 5s',
      ].join('\n'),
    )
    assert.doesNotMatch(human, /Compared|received\s+null/)
    assert.match(agent, /\n {2}not_found toHaveText getByTestId\('totl'\)\n {2}No element has the test id "totl"\. Did you mean "total"\?\n {2}waited 5002ms for toHaveText, looked 13 times, limit 5000ms\n/)
    assert.doesNotMatch(agent, /compared|received null/)
    assert.match(trace, /not_found: No element has the test id "totl"\. Did you mean "total"\?/)
  })

  test('case 3: a text check or text finder that failed because a longer text holds the words states the fact without advising to weaken the check', () => {
    const textFailure: Failure = {
      class: 'check_failed',
      message: `getByTestId('status') has text "Signed in as sam. Help", expected "Signed in as sam.". Compared ${textComparison}.`,
      location: at(7),
      details: { expected: truncateText('Signed in as sam.'), received: truncateText('Signed in as sam. Help'), attempts: 13, timeoutMs: 5000, comparison: textComparison },
    }
    const checkAssertion: Extract<EventBody, { type: 'assertion.failed' }> = {
      type: 'assertion.failed',
      ...scope,
      matcher: 'toHaveText',
      locator: { by: 'testId', value: 'status' },
      pageUrl,
      pageTitle,
      expected: truncateText('Signed in as sam.'),
      actual: truncateText('Signed in as sam. Help'),
      comparison: textComparison,
      attempts: 13,
      timeoutMs: 5000,
      durationMs: 5002,
      location: at(7),
      failure: textFailure,
    }
    const checked = renderBoth(cardEvents(checkAssertion))
    const checkCard = checked.human.slice(checked.human.indexOf('    Check failed'), checked.human.indexOf(`\n\n    ${file}:7:3`))
    assert.equal(
      checkCard,
      [
        '    Check failed     toHaveText',
        "    Locator          getByTestId('status')",
        '    Page             "Lamp shop" at http://127.0.0.1:4173/shop',
        '    - Expected       "Signed in as sam."',
        '    + Received       "Signed in as sam. Help"',
        '    Hint             The received text holds the expected text inside a longer text.',
        `    Compared         ${textComparison}`,
        '    Waited           5s for toHaveText, looked 13 times, limit 5s',
      ].join('\n'),
    )
    assert.match(checked.agent, /\n {2}hint The received text holds the expected text inside a longer text\.\n/)
    assert.doesNotMatch(checked.human + checked.agent + checked.trace, /toContainText|exact:\s*false|RegExp|these words/)
    assert.match(checked.trace, /hint: The received text holds the expected text/)

    const secretValue = { ...checkAssertion, matcher: 'toHaveValue', locator: { by: 'label', text: 'Password' }, expected: truncateText('{{password}}'), actual: truncateText('{{password}}') } as const
    const secretHint = `The field holds the secret "password", which a test reads as {{password}}. Check for '{{password}}'.`
    const secret = renderBoth(cardEvents(secretValue))
    assert.ok(secret.human.includes(`    Hint             ${secretHint}`), 'a check that compared a secret value says what to check for')
    assert.ok(secret.agent.includes(`  hint ${secretHint}`) && secret.trace.includes('hint: The field holds the secret "password"'))
    assert.doesNotMatch(renderBoth(cardEvents({ ...secretValue, matcher: 'not.toHaveValue' })).human, /Hint/)
    const said = 'has value "{{password}}", expected "{{password}}".'
    const repeated: Failure = { class: 'check_failed', message: said, details: { expected: { text: '{{password}}', truncated: false, length: 11 }, also: `check_failed: ${said}` } }
    assert.doesNotMatch(renderBoth(cardEvents({ ...secretValue, failure: repeated })).human, /\n {4}(expected|also) /, 'the card says the values and the failure once')

    const emptyLook = { count: 0, visible: null, text: null, value: null, checked: null, enabled: null, items: [], itemsTruncated: false, near: ['Signed in as sam. Help', 'Lamp shop'] }
    assert.deepEqual(notFoundNearDetails({ by: 'text', text: 'Signed in as sam.' }, emptyLook), { foundText: 'Signed in as sam. Help' })
    const finderFailure: Failure = {
      class: 'not_found',
      message: "getByText('Signed in as sam.') matched no element. Looked 13 times in 5000 ms.",
      location: at(7),
      details: { expected: truncateText('visible'), received: null, attempts: 13, timeoutMs: 5000, foundText: 'Signed in as sam. Help' },
    }
    const finderAssertion: Extract<EventBody, { type: 'assertion.failed' }> = {
      type: 'assertion.failed',
      ...scope,
      matcher: 'toBeVisible',
      locator: { by: 'text', text: 'Signed in as sam.' },
      pageUrl,
      pageTitle,
      expected: truncateText('visible'),
      actual: null,
      attempts: 13,
      timeoutMs: 5000,
      durationMs: 5002,
      location: at(7),
      failure: finderFailure,
    }
    const finder = renderBoth(cardEvents(finderAssertion))
    const finderCard = finder.human.slice(finder.human.indexOf('    Not found'), finder.human.indexOf(`\n\n    ${file}:7:3`))
    assert.equal(
      finderCard,
      [
        '    Not found        toBeVisible',
        '    No element has the text "Signed in as sam.". Found "Signed in as sam. Help". Your text is a part of it.',
        "    Locator          getByText('Signed in as sam.')",
        '    Page             "Lamp shop" at http://127.0.0.1:4173/shop',
        '    Waited           5s for toBeVisible, looked 13 times, limit 5s',
      ].join('\n'),
    )
    assert.match(finder.agent, /\n {2}No element has the text "Signed in as sam\."\. Found "Signed in as sam\. Help"\. Your text is a part of it\.\n/)
    assert.doesNotMatch(finder.human + finder.agent + finder.trace, /Hint|hint|exact:\s*false|ignoreCase|RegExp/)
    assert.match(finder.trace, /No element has the text "Signed in as sam\."/)
    const caseOnly = notFoundNearDetails({ by: 'text', text: 'Sign in' }, { ...emptyLook, near: ['sign in'] })
    assert.equal(describeNotFoundNear({ by: 'text', text: 'Sign in' }, caseOnly), 'No element has the text "Sign in". Found "sign in". It differs only in case.')
    const anyCase = notFoundNearDetails({ by: 'text', text: 'sign in', ignoreCase: true }, { ...emptyLook, near: ['Sign in to Acme'] })
    assert.equal(describeNotFoundNear({ by: 'text', text: 'sign in', ignoreCase: true }, anyCase), 'No element has the text "sign in". Found "Sign in to Acme". Your text is a part of it.')
  })

  test('review high points: no weakening hint for Not saved, no Did you mean for text, scoped and placeholder candidates dropped', () => {
    const empty = (near: string[]) => ({ count: 0, visible: null, text: null, value: null, checked: null, enabled: null, items: [], itemsTruncated: false, near })

    // 1. "Not saved" against getByText('Saved') states only the fact, with no instruction to weaken.
    const notSavedDetails = notFoundNearDetails({ by: 'text', text: 'Saved' }, empty(['Not saved']))
    assert.deepEqual(notSavedDetails, { foundText: 'Not saved' })
    const notSavedAssertion: Extract<EventBody, { type: 'assertion.failed' }> = {
      type: 'assertion.failed',
      ...scope,
      matcher: 'toBeVisible',
      locator: { by: 'text', text: 'Saved' },
      pageUrl,
      pageTitle,
      expected: truncateText('visible'),
      actual: null,
      attempts: 6,
      timeoutMs: 1000,
      durationMs: 1002,
      location: at(7),
      failure: { class: 'not_found', message: "getByText('Saved') matched no element. Looked 6 times in 1000 ms.", location: at(7), details: { ...notSavedDetails } },
    }
    const notSaved = renderBoth(cardEvents(notSavedAssertion))
    assert.match(notSaved.human, /No element has the text "Saved"\. Found "Not saved"\. Your text is a part of it, in another case\./)
    assert.doesNotMatch(notSaved.human + notSaved.agent + notSaved.trace, /exact:\s*false|ignoreCase|toContainText|RegExp|Hint|hint/)

    // 2. "Payment accepted" against a page with "Payment rejected" prints no "Did you mean".
    assert.deepEqual(notFoundNearDetails({ by: 'text', text: 'Payment accepted' }, empty(['Payment rejected', 'Order failed'])), {})
    assert.equal(nearRequestFor({ by: 'role', role: 'heading', name: 'Payment accepted' }), undefined)
    assert.equal(nearRequestFor({ by: 'label', text: 'Email' }), undefined)
    assert.equal(nearRequestFor({ by: 'placeholder', text: 'Search' }), undefined)
    const paymentAssertion: Extract<EventBody, { type: 'assertion.failed' }> = {
      type: 'assertion.failed',
      ...scope,
      matcher: 'toBeVisible',
      locator: { by: 'text', text: 'Payment accepted' },
      pageUrl,
      pageTitle,
      expected: truncateText('visible'),
      actual: null,
      attempts: 6,
      timeoutMs: 1000,
      durationMs: 1002,
      location: at(7),
      failure: { class: 'not_found', message: "getByText('Payment accepted') matched no element. Looked 6 times in 1000 ms.", location: at(7), details: { near: 'Payment rejected' } },
    }
    const payment = renderBoth(cardEvents(paymentAssertion))
    assert.match(payment.human, /getByText\('Payment accepted'\) matched no element\./)
    assert.doesNotMatch(payment.human + payment.agent + payment.trace, /Did you mean/)

    // 3. A scoped locator (and picks, frames, equal candidates, secret placeholders) keeps the original message.
    const scopedLocator = { by: 'text' as const, text: 'Total', within: [{ by: 'testId' as const, value: 'cart' }] }
    assert.equal(nearRequestFor(scopedLocator), undefined)
    assert.equal(nearRequestFor({ by: 'testId', value: 'totl', pick: 'first' }), undefined)
    assert.deepEqual(notFoundNearDetails({ by: 'testId', value: 'total' }, empty(['total'])), {})
    assert.deepEqual(notFoundNearDetails({ by: 'testId', value: 'late' }, empty(['{{late}}'])), {})
    const scopedAssertion: Extract<EventBody, { type: 'assertion.failed' }> = {
      type: 'assertion.failed',
      ...scope,
      matcher: 'toBeVisible',
      locator: scopedLocator,
      pageUrl,
      pageTitle,
      expected: truncateText('visible'),
      actual: null,
      attempts: 14,
      unanswered: 1,
      timeoutMs: 5000,
      durationMs: 5002,
      location: at(7),
      failure: { class: 'not_found', message: "getByTestId('cart').getByText('Total') matched no element. Looked 14 times in 5000 ms.", location: at(7), details: { foundText: 'Total due' } },
    }
    const scoped = renderBoth(cardEvents(scopedAssertion))
    assert.match(scoped.human, /getByTestId\('cart'\)\.getByText\('Total'\) matched no element\./)
    assert.doesNotMatch(scoped.human, /Total due/)
    assert.match(scoped.human, /Waited {11}5s for toBeVisible, looked 14 times, 1 gave no answer, limit 5s/)
    assert.match(scoped.agent, /waited 5002ms for toBeVisible, looked 14 times, 1 gave no answer, limit 5000ms/)
  })
})
