import type { TestContext } from 'node:test'
import type { FinishedRun, StartedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { browserLogFile } from '../../src/protocol/run-folder.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { abortGraceMs } from '../../src/runner/running-test.ts'
import { openApp, processesUsing, waitForGroupEnd } from './browser-harness.ts'
import {
  budgets,
  childLog,
  completeLines,
  eventsOf,
  exampleFile,
  finishRun,
  inspectJson,
  isRunning,
  onlyEvent,
  onlyTest,
  parseLine,
  printedPids,
  profilesIn,
  readFinishedRun,
  repositoryRoot,
  resultOf,
  retestEntriesIn,
  runRetest,
  scenario,
  startRun,
  statesLeftIn,
  testNamed,
} from './cli-harness.ts'
import { killBrowserFromOutside } from './outside-kill.ts'

// From the timed-out test's start to the run's end: opening its page, its budget, the second its stopped process has
// to answer, the failure screenshot, then closing the page and the browser. Starting the browser comes before the test
// starts and is not counted: on a busy machine that alone can take seconds.
const timeoutBoundMs = 10_000
const collectionBoundMs = 8000
const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

async function runTimeout(t: TestContext, name: string): Promise<FinishedRun> {
  const app = await openApp(t)
  const file = scenario(name)
  const run = await runRetest(t, { files: [file], baseUrl: app.url })
  const [pid] = printedPids(childLog(run, file))
  assert.ok(pid !== undefined, 'the test file printed its process id')
  assert.equal(isRunning(pid), false, 'the process of the timed out file was ended')
  const started = run.events.find((event) => event.type === 'test.started')
  const finished = run.events.find((event) => event.type === 'run.finished')
  assert.ok(started !== undefined && finished !== undefined, 'the run told of its test starting and of its end')
  const tookMs = finished.elapsedMs - started.elapsedMs
  const since = run.events.filter((event) => event.elapsedMs >= started.elapsedMs).map((event) => `${Math.round(event.elapsedMs - started.elapsedMs)} ${event.type}`)
  t.diagnostic(`From the test's start: ${since.join(', ')}`)
  assert.ok(tookMs < timeoutBoundMs, `took ${tookMs} ms from the test's start to the run's end: ${since.join(', ')}`)
  return run
}

function assertTimedOut(run: FinishedRun, name: string, later: string): void {
  assert.equal(run.exit.code, 1)
  const timedOut = testNamed(run, name)
  assert.deepEqual([timedOut.status, timedOut.failure?.class], ['failed', 'timeout'])
  assert.match(timedOut.failure?.message ?? '', /longer than its 500 ms budget/)
  const skipped = testNamed(run, later)
  assert.deepEqual([skipped.status, skipped.failure?.class], ['not_run', 'timeout'])
  assert.ok(skipped.failure?.message.includes(`"${name}" timed out`), skipped.failure?.message)
  const result = resultOf(run)
  assert.deepEqual([result.status, result.complete, result.counts.notRun], ['failed', false, 1])
}

async function killBrowserWhen(started: StartedRun, ready: () => Promise<unknown>): Promise<FinishedRun> {
  const browser = await started.retest.waitForEvent('browser.started')
  await ready()
  killBrowserFromOutside(started.retest.pid, browser.pid)
  return finishRun(started)
}

function startBrowserLost(t: TestContext, baseUrl: string): Promise<StartedRun> {
  const timeouts = budgets({ action: 20_000, assertion: 20_000, test: 30_000 })
  return startRun(t, { files: [scenario('browser-lost')], baseUrl, timeouts })
}

async function startMidTest(t: TestContext): Promise<StartedRun & { browserPid: number }> {
  const app = await openApp(t, { mode: 'delayed', delayMs: 60_000 })
  const timeouts = budgets({ assertion: 30_000, test: 40_000 })
  const started = await startRun(t, { files: [exampleFile], baseUrl: app.url, timeouts })
  const browser = await started.retest.waitForEvent('browser.started')
  await started.retest.waitForEvent('action.completed', (event) => event.command === 'click')
  return { ...started, browserPid: browser.pid }
}

test('timeout: a test stuck in an endless loop is ended with its process, and the rest of its file does not run', async (t) => {
  const run = await runTimeout(t, 'loop-timeout')
  assertTimedOut(run, 'loops forever', 'runs after the loop')
})

test('timeout: a test out of time while its page opens a document the app holds waits a second for its screenshot, and keeps it or says why not', async (t) => {
  const run = await runTimeout(t, 'held-navigation-timeout')
  assert.equal(run.exit.code, 1)
  const timedOut = testNamed(run, 'opens a document the app holds')
  assert.deepEqual([timedOut.status, timedOut.failure?.class], ['failed', 'timeout'])
  assert.match(timedOut.failure?.message ?? '', /longer than its 2000 ms budget/)
  const captured = eventsOf(run.events, 'evidence.captured').filter((event) => event.attemptId === timedOut.attemptId)
  const gaps = eventsOf(run.events, 'evidence.failed').filter((event) => event.attemptId === timedOut.attemptId)
  const pictured = [...captured, ...gaps]
  assert.equal(pictured.length, 1, 'the screenshot was taken or its absence said, once')
  assert.deepEqual(gaps.map((gap) => gap.message), [], 'the Playwright driver keeps the picture')
  if (captured.length === 1) assert.equal(timedOut.evidence.length, 1, 'the picture the page gave is kept')
  else assert.deepEqual([gaps[0]?.message, timedOut.evidence], [`The page was still opening another document when the test ran out of time, and gave no picture within ${abortGraceMs} ms.`, []])
  t.diagnostic(captured.length === 1 ? 'The page gave its picture.' : 'The page gave no picture within the second.')
  const stoppedAt = onlyEvent(run.events, 'action.failed').elapsedMs
  const answeredAt = pictured[0]?.elapsedMs ?? Number.POSITIVE_INFINITY
  assert.ok(answeredAt - stoppedAt < defaultTimeouts.cleanup, `the screenshot was settled ${answeredAt - stoppedAt} ms after the test ran out of time, within less than the cleanup budget`)
})

test('browser disconnect: losing the browser while an assertion looks is a lost session, not a failed check', async (t) => {
  const app = await openApp(t, { mode: 'delayed', delayMs: 60_000 })
  const started = await startBrowserLost(t, app.url)
  const run = await killBrowserWhen(started, () =>
    started.retest.waitForEvent('action.completed', (event) => event.command === 'click'),
  )

  assert.equal(run.exit.code, 2)
  const lost = testNamed(run, 'saves a task')
  assert.deepEqual([lost.status, lost.failure?.class], ['error', 'session_lost'])
  const later = testNamed(run, 'runs after the browser is lost')
  assert.deepEqual([later.status, later.failure?.class], ['not_run', 'session_lost'])
  assert.match(onlyEvent(run.events, 'evidence.failed').message, /browser was gone/)
  const result = resultOf(run)
  assert.deepEqual([result.status, result.complete, result.counts.passed], ['error', false, 0])
  assert.equal(app.submissions(), 1)
})

test('browser disconnect: losing the browser while a click waits for its element says the page was lost, never that the outcome is unknown', async (t) => {
  const app = await openApp(t)
  const timeouts = budgets({ action: 20_000, test: 30_000 })
  const started = await startRun(t, { files: [scenario('lost-while-waiting')], baseUrl: app.url, timeouts })
  const run = await killBrowserWhen(started, () => started.retest.waitForEvent('step.started'))

  assert.equal(run.exit.code, 2)
  const lost = onlyTest(run).failure
  assert.equal(lost?.class, 'session_lost')
  assert.deepEqual(onlyEvent(run.events, 'action.failed').failure, lost, 'the click and the test say the same')
  assert.deepEqual(onlyEvent(run.events, 'test.finished').failure, lost)
})

test('cleanup failure: the original check failure stays beside the failure to close the test context', async (t) => {
  const app = await openApp(t, { mode: 'broken' })
  // Chrome cannot confirm closing a context within 1 ms, so this budget makes cleanup fail in the real browser.
  const run = await runRetest(t, { files: [exampleFile], baseUrl: app.url, timeouts: budgets({ cleanup: 1 }) })

  assert.equal(run.exit.code, 1)
  const failed = onlyTest(run)
  assert.deepEqual([failed.status, failed.failure?.class], ['failed', 'check_failed'])
  assert.deepEqual(failed.cleanupFailures?.map((cleanup) => cleanup.class), ['cleanup_failed'])
  assert.match(failed.cleanupFailures?.[0]?.message ?? '', /browser context/)
  assert.deepEqual(onlyEvent(run.events, 'test.finished').cleanupFailures, failed.cleanupFailures)
  assert.match(onlyEvent(run.events, 'evidence.failed').message, /screenshot/)
})

test('file and test isolation: each test gets clean storage in a new tab, and each file a new process', async (t) => {
  const app = await openApp(t)
  const files = [scenario('isolation'), scenario('isolation-next-file')]
  const run = await runRetest(t, { files, baseUrl: app.url })

  assert.equal(run.exit.code, 0)
  assert.deepEqual(resultOf(run).counts, { passed: 3, failed: 0, error: 0, notRun: 0, inconclusive: 0 })
  assert.equal(app.submissions(), 1)
})

test('passing save: one action sequence, the exact text, a passing result and exit 0', async (t) => {
  const app = await openApp(t)
  const run = await runRetest(t, { files: [exampleFile], baseUrl: app.url })

  assert.equal(run.exit.code, 0)
  const result = resultOf(run)
  assert.deepEqual([result.status, result.exitCode, result.complete], ['passed', 0, true])
  assert.deepEqual(result.counts, { passed: 1, failed: 0, error: 0, notRun: 0, inconclusive: 0 })
  const browser = onlyEvent(run.events, 'browser.started')
  assert.deepEqual(result.browser, { product: browser.product, version: browser.version, executablePath: browser.executablePath })
  const actions = eventsOf(run.events, 'action.completed').map((event) => [event.command, event.locator?.by === 'testId' ? event.locator.value : null])
  assert.deepEqual(actions, [
    ['goto', null],
    ['fill', 'task-title'],
    ['click', 'save-task'],
  ])
  const fill = eventsOf(run.events, 'action.completed').find((event) => event.command === 'fill')
  assert.equal(fill?.valueLength, 'Release checklist'.length)
  for (const action of eventsOf(run.events, 'action.completed')) {
    assert.equal(JSON.stringify(action).includes('Release checklist'), false, 'actions record no typed value')
  }
  const check = onlyEvent(run.events, 'assertion.passed')
  assert.equal(check.matcher, 'toHaveText')
  assert.deepEqual([check.expected?.text, check.actual?.text], ['Release checklist', 'Release checklist'])
  assert.deepEqual([onlyTest(run).status, onlyTest(run).assertionCount], ['passed', 1])
  assert.equal(app.submissions(), 1)
})

test('broken application: the same test fails its check on the wrong text, with a screenshot, single submission and exit 1', async (t) => {
  const app = await openApp(t, { mode: 'broken' })
  const run = await runRetest(t, { files: [exampleFile], baseUrl: app.url, timeouts: budgets({ assertion: 1000 }) })

  assert.equal(run.exit.code, 1)
  const result = resultOf(run)
  assert.deepEqual([result.status, result.exitCode, result.complete], ['failed', 1, true])
  const failed = onlyTest(run)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.failure?.class, 'check_failed')
  assert.match(failed.failure?.message ?? '', /"Release checklis"/)
  assert.equal(eventsOf(run.events, 'action.completed').filter((event) => event.command === 'click').length, 1)
  const check = onlyEvent(run.events, 'assertion.failed')
  assert.deepEqual([check.expected?.text, check.actual?.text], ['Release checklist', 'Release checklis'])
  assert.equal(check.location?.line, 7)
  assert.ok(check.attempts > 1, `looked ${check.attempts} times`)

  const [screenshot] = failed.evidence
  assert.ok(screenshot !== undefined, 'the failure has a screenshot')
  assert.equal(onlyEvent(run.events, 'evidence.captured').path, screenshot.path)
  assert.deepEqual([...readFileSync(join(run.output, screenshot.path)).subarray(0, 8)], pngSignature)
  assert.equal(app.submissions(), 1)
})

test('zero assertions: a test that only acts passes with a warning, which fails the run unless --no-strict lets it pass', async (t) => {
  const app = await openApp(t)
  const run = await runRetest(t, { files: [scenario('zero-assertions')], baseUrl: app.url, args: ['--no-strict'] })

  assert.equal(run.exit.code, 0, 'a run that is not strict, with warnings and no failure, stays green')
  const acted = onlyTest(run)
  assert.deepEqual([acted.status, acted.assertionCount, acted.failure], ['passed', 0, undefined])
  assert.deepEqual(acted.warning, {
    rule: 'R2',
    reason: 'no_checks',
    message: 'Warning: R2 must-check\nThere are no checks in this test.\nAdd an expect() on the page for what the person should see at the end.',
    location: acted.location,
  })
  const finished = onlyEvent(run.events, 'test.finished')
  assert.deepEqual([finished.failure, finished.warning], [undefined, acted.warning], 'the event carries the warning the result does')
  assert.deepEqual(resultOf(run).counts, { passed: 1, failed: 0, error: 0, notRun: 0, inconclusive: 0 })
  assert.equal(resultOf(run).failure, undefined)
  assert.equal(eventsOf(run.events, 'action.completed').length, 3, 'every action still ran')
  assert.equal(app.submissions(), 1)

  const strict = await runRetest(t, { files: [scenario('zero-assertions')], baseUrl: app.url })
  assert.equal(strict.exit.code, 2)
  const result = resultOf(strict)
  assert.deepEqual([result.status, result.complete, onlyTest(strict).status], ['error', true, 'passed'])
  assert.deepEqual([result.failure?.class, result.failure?.details], ['no_assertions', { rule: 'R2', warned: 1 }])
  const { file, line } = onlyTest(strict).location
  assert.equal(result.failure?.message, `1 test passed with a warning, and this run is strict. Retest does not accept these tests as proof.\n${file}:${line} saves without checking the result: R2 must-check`)
})

test('unawaited work: an assertion still looking when the test returns fails the test', async (t) => {
  const app = await openApp(t, { mode: 'delayed', delayMs: 1500 })
  const run = await runRetest(t, { files: [scenario('unawaited-assertion')], baseUrl: app.url })

  assert.equal(run.exit.code, 1)
  const returned = onlyTest(run)
  assert.equal(returned.status, 'failed')
  assert.equal(returned.failure?.class, 'not_awaited')
  assert.match(returned.failure?.message ?? '', /still running when the test returned/)
  assert.equal(returned.failure?.location?.line, 7)
})

test('unawaited work: a failed assertion nothing awaited still fails the test', async (t) => {
  const app = await openApp(t)
  const run = await runRetest(t, { files: [scenario('unawaited-failure')], baseUrl: app.url, timeouts: budgets({ assertion: 300 }) })

  assert.equal(run.exit.code, 1)
  const swallowed = onlyTest(run)
  assert.equal(swallowed.status, 'failed')
  assert.equal(swallowed.failure?.class, 'not_found')
  const missing = onlyEvent(run.events, 'assertion.failed').locator
  assert.equal(missing?.by === 'testId' ? missing.value : undefined, 'missing-task')
  assert.ok(eventsOf(run.events, 'assertion.passed').length === 1, 'the later value check still ran and passed')
})

for (const [name, file, message] of [
  ['a test declared after the file loaded', 'late-test', /test\(\) registers tests while retest loads a test file/],
  ['a check that fails outside the running test', 'outside-check', /expect\(\) can only run inside a test/],
] as const) {
  test(`unawaited work: ${name} cannot leave a passing run`, async (t) => {
    const run = await runRetest(t, { files: [scenario(file)] })

    assert.notEqual(run.exit.code, 0, 'the run passed')
    assert.match(JSON.stringify(resultOf(run)), message)
  })
}

test('reporter integrity: test output and page logs never reach the JSONL stream, and the run folder keeps them', async (t) => {
  const app = await openApp(t, { mode: 'noisy' })
  const file = scenario('output')
  const run = await runRetest(t, { files: [file], baseUrl: app.url })

  assert.equal(run.exit.code, 0)
  assert.ok(run.stdout.endsWith('\n'), 'stdout ends with a whole line')
  const printed = completeLines(run.stdout).map((line, index) => parseLine(retestEventSchema, line, `stdout line ${index + 1}`))
  assert.deepEqual(printed, run.events, 'stdout carries exactly the events in events.jsonl')
  assert.equal(printed.at(-1)?.type, 'run.finished')
  for (const text of ['printed while the file loads', 'a line the test printed', 'from the task app']) {
    assert.equal(run.stdout.includes(text), false, `stdout does not carry "${text}"`)
  }
  const log = childLog(run, file)
  for (const text of [
    'printed while the file loads',
    'a line the test printed on stdout',
    'a line the test printed on stderr',
    '"type":"test.finished","status":"passed"',
  ]) {
    assert.ok(log.includes(text), `the file log keeps "${text}"`)
  }
  assert.ok(existsSync(join(run.output, browserLogFile)), 'the browser log is in the run folder')
})

test('reporter integrity: a JSONL reader that goes away makes the run unsuccessful, and the stored result says so', async (t) => {
  const app = await openApp(t)
  const started = await startRun(t, { files: [exampleFile], baseUrl: app.url })
  await started.retest.waitForEvent('run.started')
  started.retest.closeStdout()
  const run = await finishRun(started)

  assert.equal(run.exit.code, 2)
  const result = resultOf(run)
  assert.deepEqual([result.status, result.exitCode], ['error', 2], 'result.json records the exit code the command returned')
  assert.match(run.stderr, /stdout|output/i, 'stderr says why the command failed')
})

test('reporter integrity: a reader that closes stderr leaves the report on stdout and its exit code alone', async (t) => {
  const app = await openApp(t)
  const started = await startRun(t, { files: [scenario('output')], baseUrl: app.url, reporter: 'human' })
  started.retest.closeStderr()
  const run = await finishRun(started)

  assert.equal(run.exit.code, 0)
  const result = resultOf(run)
  assert.deepEqual([result.status, result.exitCode], ['passed', 0])
  assert.match(run.stdout, /\n {2}Exit {4}0\n/, 'stdout carries the whole report')
})

test('report interruption: a run killed mid-test is inspected as incomplete, and the next run removes its left-behind profile', async (t) => {
  const started = await startMidTest(t)
  started.retest.signal('SIGKILL')
  const killed = await readFinishedRun(started)
  await waitForGroupEnd(started.retest.pid, 5000)
  await waitForGroupEnd(started.browserPid, 10_000)
  assert.equal(profilesIn(started.retest.tmp).length, 1, 'the killed run left its profile')

  assert.deepEqual(killed.exit, { code: null, signal: 'SIGKILL' })
  assert.equal(killed.result, undefined, 'a killed run leaves no result.json')
  assert.deepEqual(eventsOf(killed.events, 'run.finished'), [])
  const inspected = await inspectJson(t, killed.output)
  assert.equal(inspected.exit.code, 0)
  assert.deepEqual([inspected.result.complete, inspected.result.status, inspected.result.exitCode], [false, 'error', 2])
  assert.equal(inspected.result.counts.passed, 0)
  assert.equal(inspected.result.files[0]?.tests[0]?.status, 'error')
  assert.deepEqual(inspected.result.failure, { class: 'interrupted', message: 'The run stopped before it finished.' })
  assert.match(inspected.stderr, /result\.json is missing/)

  const app = await openApp(t)
  const nextStarted = await startRun(t, { files: [exampleFile], baseUrl: app.url, tmp: started.retest.tmp })
  const next = await readFinishedRun(nextStarted)
  await waitForGroupEnd(nextStarted.retest.pid, 5000)
  for (const browser of eventsOf(next.events, 'browser.started')) await waitForGroupEnd(browser.pid, 5000)
  assert.equal(next.exit.code, 0)
  assert.deepEqual(retestEntriesIn(started.retest.tmp), [], 'the next run removed the killed run\'s folder and leaves no Retest folder')
  assert.deepEqual(await processesUsing(started.retest.tmp), [], 'no process of either run uses the retained temporary folder')
  assert.deepEqual(statesLeftIn(next.output), [], 'the next run leaves no saved sign-in state')
})

test('empty selection: a missing file stops before any run starts, exits 2 and names the file', async (t) => {
  const run = await runRetest(t, { files: [scenario('does-not-exist')] })

  assert.equal(run.exit.code, 2)
  assert.match(run.stderr, /tests\/fixtures\/tests\/does-not-exist\.retest\.ts does not exist\./)
  assert.equal(run.stdout, '')
  assert.equal(existsSync(run.output), false, 'no run folder was made')
})

test('empty selection: a file with no tests exits 2, opens no browser and says why', async (t) => {
  const run = await runRetest(t, { files: [scenario('no-tests')] })

  assert.equal(run.exit.code, 2)
  const result = resultOf(run)
  assert.deepEqual([result.status, result.complete, result.counts.passed], ['error', false, 0])
  assert.match(onlyEvent(run.events, 'collection.failed').failure.message, /no-tests\.retest\.ts has no tests\./)
  assert.equal(result.failure?.class, 'collection_failed')
  assert.match(result.failure?.message ?? '', /no-tests\.retest\.ts/)
  assert.deepEqual(eventsOf(run.events, 'browser.started'), [])
})

test('collection error: a failed import ends the file unsuccessfully within a bound and exits 2', async (t) => {
  const run = await runRetest(t, { files: [scenario('import-error')] })

  assert.equal(run.exit.code, 2)
  const failed = onlyEvent(run.events, 'collection.failed')
  assert.equal(failed.failure.class, 'collection_failed')
  assert.match(failed.failure.message, /missing-helper\.ts/)
  assert.deepEqual(eventsOf(run.events, 'test.started'), [])
  assert.equal(resultOf(run).files[0]?.collection, 'failed')
  assert.ok(run.durationMs < collectionBoundMs, `took ${run.durationMs} ms`)
})

test('collection hang: an endless loop at the top of a file is stopped by the collection budget and exits 2', async (t) => {
  const file = scenario('top-level-loop')
  const run = await runRetest(t, { files: [file], timeouts: budgets({ collection: 1000 }) })

  assert.equal(run.exit.code, 2)
  const failed = onlyEvent(run.events, 'collection.failed')
  assert.equal(failed.failure.class, 'collection_failed')
  assert.match(failed.failure.message, /took longer than 1000 ms/)
  assert.ok(run.durationMs < collectionBoundMs, `took ${run.durationMs} ms`)
  const [pid] = printedPids(childLog(run, file))
  assert.ok(pid !== undefined, 'the looping file printed its process id')
  assert.equal(isRunning(pid), false, 'the looping process was ended')
})

test('missing browser: an executable that is not there is a setup failure, never a pass, and exits 2', async (t) => {
  const app = await openApp(t)
  const run = await runRetest(t, { files: [exampleFile], baseUrl: app.url, browser: '/nonexistent/chromium' })

  assert.equal(run.exit.code, 2)
  const result = resultOf(run)
  assert.deepEqual([result.status, result.browser, result.counts.passed], ['error', null, 0])
  assert.deepEqual(eventsOf(run.events, 'browser.started'), [])
  const skipped = onlyTest(run)
  assert.equal(skipped.status, 'not_run')
  assert.equal(skipped.failure?.class, 'setup_failed')
  assert.ok(skipped.failure?.message.includes(`No browser at ${resolve(repositoryRoot, '/nonexistent/chromium')}.`), skipped.failure?.message)
  assert.equal(app.submissions(), 0)
})

test('missing browser: an executable that is not a browser is a setup failure that names it', async (t) => {
  const app = await openApp(t)
  const run = await runRetest(t, { files: [exampleFile], baseUrl: app.url, browser: process.execPath })

  assert.equal(run.exit.code, 2)
  const skipped = onlyTest(run)
  assert.deepEqual([skipped.status, skipped.failure?.class], ['not_run', 'setup_failed'])
  assert.ok(skipped.failure?.message.includes(`${process.execPath} exited`), skipped.failure?.message)
})
