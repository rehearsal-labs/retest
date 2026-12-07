import type { BrowserCommand } from '../../src/driver/contract.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import type { ChildEvent, EventBody } from '../../src/protocol/events.ts'
import type { Failure, SourceLocation } from '../../src/protocol/failures.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { RunResult } from '../../src/protocol/result.ts'
import type { Reporter } from '../../src/reporters/reporter.ts'
import type { ChildOutput, RunOptions } from '../../src/runner/contract.ts'
import type { RunRecord } from '../support/run-harness.ts'
import type { ScriptedTest } from '../support/scripted-process.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { formatSessionId } from '../../src/protocol/evidence.ts'
import { truncateText } from '../../src/protocol/failures.ts'
import { childLogFile, eventsFile, resultFile } from '../../src/protocol/run-folder.ts'
import { parse } from '../../src/protocol/schema.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { createAgentReporter } from '../../src/reporters/agent.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { startAppServer } from '../../src/runner/app-server.ts'
import { bounded, whenStopped } from '../../src/runner/bounded.ts'
import { decideHostCheck } from '../../src/runner/run-host-checks.ts'
import { runFilesWith, RunFolderError } from '../../src/runner/run.ts'
import { abortGraceMs, RunningTest } from '../../src/runner/running-test.ts'
import { readRunFolder } from '../../src/store/read-run-folder.ts'
import { FakeBrowser, fakeLauncher } from '../support/fake-browser.ts'
import { tempProject } from '../support/project.ts'
import { eventsOfType, isGoneWithin, isRunning, newRunFolder, printedPids, quickTimeouts, readEvents, rootDir, runSupportFiles, supportFile, testNamed } from '../support/run-harness.ts'
import { scriptedApp, ScriptedProcess, scriptedTest } from '../support/scripted-process.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { earlyClock, fullBudget } from './early-waits-clock.ts'
import { capture } from './reporters-fixtures.ts'

// ---------------------------------------------------------------------------
// Deadlines, timeouts, browser loss, cleanup, interruption, reporters, exit
// ---------------------------------------------------------------------------

describe('deadlines', () => {
  test('a test waiting on nothing times out and answers the abort; its process still ends, and the rest of the file does not run', async () => {
    const record = await runSupportFiles(['timeouts.retest.ts', 'passing.retest.ts'])
    const timedOut = testNamed(record.result, 'waits for something that never comes')
    assert.equal(timedOut.status, 'failed')
    assert.equal(timedOut.failure?.class, 'timeout')
    assert.equal(timedOut.failure.message, 'The test ran longer than its 300 ms budget.')
    assert.equal(timedOut.failure.details?.['timeoutMs'], 300)
    const stoppedAt = timedOut.failure.details?.['durationMs']
    assert.ok(typeof stoppedAt === 'number' && stoppedAt >= 300 && stoppedAt < 1000, `body stopped at ${stoppedAt} ms`)
    assert.ok(timedOut.durationMs < 1000, `answered in ${timedOut.durationMs} ms, before the grace period ran out`)
    const skipped = testNamed(record.result, 'runs after a timed out test')
    assert.equal(skipped.status, 'not_run')
    assert.deepEqual(skipped.failure, {
      class: 'timeout',
      message:
        'Not run: "waits for something that never comes" timed out, and Retest ended the process for this file because code from that test may still be running.',
    })
    const [pid] = printedPids(record.output)
    assert.ok(pid !== undefined)
    assert.equal(isRunning(pid), false, 'the file process is gone')
    assert.equal(testNamed(record.result, 'saves a task').status, 'passed', 'the next file gets a new process')
    assert.equal(record.result.exitCode, 1)
    assert.equal(record.result.complete, false)
    assert.equal(record.result.failure, undefined, 'the tests explain the run')
  })

  test('an endless loop in a test is ended by killing its process; the rest of the file does not run', async () => {
    const started = performance.now()
    const record = await runSupportFiles(['endless-loop.retest.ts', 'passing.retest.ts'])
    const looping = testNamed(record.result, 'loops forever')
    assert.equal(looping.status, 'failed')
    assert.equal(looping.failure?.class, 'timeout')
    assert.match(looping.failure?.message ?? '', /Its process did not stop within 1000 ms of being asked, so Retest ended it\.$/)
    const skipped = testNamed(record.result, 'never gets a turn')
    assert.equal(skipped.status, 'not_run')
    assert.equal(skipped.failure?.class, 'timeout')
    assert.match(skipped.failure?.message ?? '', /^Not run: "loops forever" timed out, and Retest ended the process for this file/)
    const [pid] = printedPids(record.output)
    assert.ok(pid !== undefined)
    assert.equal(isRunning(pid), false)
    assert.equal(testNamed(record.result, 'saves a task').status, 'passed', 'the next file gets a new process')
    assert.equal(record.result.exitCode, 1)
    assert.equal(record.result.complete, false)
    assert.ok(performance.now() - started < 300 + 1000 + 3000)
    assert.ok(record.browsers[0]?.pages[0]?.disposed, 'the killed test still had its page released')
  })

  test('running out of time stops the command still in the page, gives it no more time than the test has left, and says why', async () => {
    const record = await runSupportFiles(['slow-click.retest.ts'], { fake: { hang: 'click', overrunMs: 5000 } })
    const slow = testNamed(record.result, 'clicks something that never answers')
    assert.equal(slow.failure?.class, 'timeout')
    assert.equal(record.browsers[0]?.commands.filter((command) => command.kind === 'click').length, 1, 'the click was never sent twice')
    const [click] = eventsOfType(record.events, 'action.failed')
    assert.equal(click?.failure.class, 'timeout')
    assert.equal(
      click?.failure.message,
      "The test ran longer than its 400 ms budget. It was waiting for getByTestId('save-task').click(). getByTestId('save-task').click() was stopped before it sent any input.",
    )
    const { durationMs: stoppedAt, ...details } = click?.failure.details ?? {}
    assert.deepEqual(details, { timeoutMs: 400, inputSent: false })
    assert.ok(typeof stoppedAt === 'number' && stoppedAt >= 400 && stoppedAt < 1000, `body stopped at ${stoppedAt} ms`)
    assert.ok((click?.durationMs ?? Infinity) < 1000, `the click was answered after ${click?.durationMs} ms, not at the end of its overrun`)
    const page = record.browsers[0]?.pages[0]
    assert.deepEqual(page?.stopped.map((command) => command.kind), ['click'])
    assert.equal(page?.clicks, 0)
    assert.equal(eventsOfType(record.events, 'action.completed').filter((event) => event.command === 'click').length, 0)
  })

  test('an action still running when the test ends is reported unknown once, and stopped in the page', async () => {
    const record = await runSupportFiles(['unawaited.retest.ts'], { timeouts: { cleanup: 100 } })
    const test = testNamed(record.result, 'returns while an action runs')
    assert.match(test.failure?.message ?? '', /was still running when the test returned/)
    const clicks = eventsOfType(record.events, 'action.failed').filter((event) => event.testId === test.testId)
    assert.deepEqual(
      clicks.map((event) => [event.failure.class, event.failure.message, event.failure.details?.['inputSent']]),
      [['outcome_unknown', 'The browser had not answered when the test ended, so whether the action took effect is unknown.', true]],
    )
    const stopped = record.browsers[0]?.pages.flatMap((page) => page.stopped) ?? []
    assert.deepEqual(stopped, [{ kind: 'click', locator: { by: 'testId', value: 'missing' } }])
  })

  test('an action that times out on its own leaves the process to the next test', async () => {
    const record = await runSupportFiles(['slow-click.retest.ts'], { fake: { hang: 'click' }, timeouts: { action: 100 } })
    const slow = testNamed(record.result, 'clicks something that never answers')
    assert.equal(slow.failure?.class, 'timeout')
    assert.equal(testNamed(record.result, 'runs next').status, 'passed')
    const [pid] = printedPids(record.output)
    assert.ok(pid !== undefined && !isRunning(pid))
  })
})

function lostClick(record: RunRecord): Failure {
  const [click, ...others] = eventsOfType(record.events, 'action.failed').filter((event) => event.command === 'click')
  assert.ok(click !== undefined && others.length === 0, 'the click is reported once')
  const [finished] = eventsOfType(record.events, 'test.finished')
  assert.deepEqual(finished?.failure, click.failure)
  assert.deepEqual(testNamed(record.result, 'saves a task').failure, click.failure)
  assert.deepEqual(testNamed(record.written ?? assert.fail(), 'saves a task').failure, click.failure)
  return click.failure
}

describe('the browser', () => {
  test('lost during an action that sent its input: that test has an unknown outcome, and later tests do not run', async () => {
    const record = await runSupportFiles(['passing.retest.ts', 'timeouts.retest.ts'], { fake: { disconnect: { on: 'click', stage: 'after_input' } } })
    const lost = testNamed(record.result, 'saves a task')
    assert.equal(lost.status, 'error')
    const failure = lostClick(record)
    assert.equal(failure.class, 'outcome_unknown')
    assert.equal(failure.message, "The page lost its browser after getByTestId('save-task').click() sent its input: The browser process exited.")
    assert.deepEqual([failure.location?.file, failure.location?.line], [supportFile('passing.retest.ts'), 6])
    for (const name of ['returns values from nested steps', 'waits for something that never comes']) {
      const later = testNamed(record.result, name)
      assert.equal(later.status, 'not_run', name)
      assert.equal(later.failure?.class, 'session_lost', name)
    }
    const [evidence] = eventsOfType(record.events, 'evidence.failed')
    assert.equal(evidence?.message, 'The browser was gone, so Retest took no screenshot.')
    assert.equal(record.result.exitCode, 2)
    assert.equal(record.browsers.length, 1, 'the browser is not relaunched')
    const [pid] = printedPids(record.output)
    assert.ok(pid !== undefined && !isRunning(pid))
  })

  test('lost while an action waits, before it sent any input: the page says so, and nothing is unknown', async () => {
    const record = await runSupportFiles(['passing.retest.ts'], { fake: { disconnect: { on: 'click', stage: 'before_input' } } })
    assert.equal(testNamed(record.result, 'saves a task').status, 'error')
    assert.equal(lostClick(record).class, 'session_lost')
    assert.match(lostClick(record).message, /^The page lost its browser before getByTestId\('save-task'\)\.click\(\) sent any input/)
    assert.equal(record.result.exitCode, 2)
  })

  test('lost during an action that does not answer in time: its outcome is unknown, reported once', async () => {
    const record = await runSupportFiles(['passing.retest.ts'], {
      fake: { disconnect: { on: 'click', stage: 'no_answer' } },
      timeouts: { action: 3000 },
    })
    const failure = lostClick(record)
    assert.equal(failure.class, 'outcome_unknown')
    assert.match(failure.message, /^The browser was lost during getByTestId\('save-task'\)\.click\(\), which had not answered 1000 ms later, so whether it took effect is unknown\./)
    assert.equal(failure.details?.['inputSent'], true, 'the click may have reached the page, and its failure says so')
    const [click] = eventsOfType(record.events, 'action.failed')
    assert.ok((click?.durationMs ?? 0) >= 999, `the page had its grace period, and the click was reported after ${click?.durationMs} ms`)
    assert.ok((click?.durationMs ?? Infinity) < 3000, 'the action was reported unknown before its full budget, independently of process startup and cleanup')
  })

  test('that fails to launch: tests do not run, the failure is the run failure and theirs, and the run exits 2', async () => {
    const record = await runSupportFiles(['passing.retest.ts'], { fake: { launchFails: 'No browser at /fake/chromium.' } })
    const launch = { class: 'setup_failed', message: 'No browser at /fake/chromium.' }
    assert.equal(record.result.exitCode, 2)
    assert.equal(record.result.browser, null)
    assert.deepEqual(record.result.failure, launch)
    assert.deepEqual(eventsOfType(record.events, 'run.finished')[0]?.failure, launch)
    assert.deepEqual(record.written?.failure, launch)
    for (const test of record.result.files.flatMap((file) => file.tests)) {
      assert.equal(test.status, 'not_run')
      assert.deepEqual(test.failure, launch)
    }
    assert.equal(eventsOfType(record.events, 'browser.started').length, 0)
  })

  test('opens each page within the setup budget, reports its pid, engine and executable, and closes cleanly', async () => {
    const record = await runSupportFiles(['passing.retest.ts'], { timeouts: { setup: 4321, cleanup: 1234 } })
    const [browser] = record.browsers
    assert.deepEqual(browser?.pageBudgets, [4321, 4321, 4321])
    assert.equal(browser?.closeBudget, 1234)
    assert.equal(browser?.closed, true)
    const [started] = eventsOfType(record.events, 'browser.started')
    assert.equal(started?.pid, browser?.pid)
    assert.equal(started?.executablePath, '/fake/chromium')
    assert.equal(record.result.browser?.executablePath, '/fake/chromium')
    assert.deepEqual([started?.engine, started?.build], ['chromium', undefined], 'the fake browser is no driver of Retest, so no build is claimed for it')
    assert.equal(record.result.files[0]?.failure, undefined)
    assert.deepEqual(eventsOfType(record.events, 'file.failed'), [])
    assert.deepEqual([record.result.exitCode, record.result.complete], [0, true])
    const base = { schemaVersion: 1, runId: 'run', sequence: 1, time: new Date().toISOString(), elapsedMs: 1, origin: 'parent', type: 'browser.started', product: 'Firefox', version: '133.0.3', userAgent: '', pid: 4242, executablePath: '/Applications/Firefox.app/Contents/MacOS/firefox' }
    assert.equal(parse(retestEventSchema, { ...base, engine: 'firefox', build: '20241209150345' }).ok, true)
    assert.equal(parse(retestEventSchema, { ...base, engine: 'gecko' }).ok, false)
    assert.equal(parse(retestEventSchema, { ...base, build: 20241209150345 }).ok, false)
  })

  test('a screenshot that fails is recorded beside the original failure', async () => {
    const record = await runSupportFiles(['failing.retest.ts'], { fake: { screenshotFails: true } })
    const test = testNamed(record.result, 'shows the wrong text')
    assert.equal(test.failure?.class, 'check_failed')
    assert.deepEqual(test.evidence, [])
    assert.equal(eventsOfType(record.events, 'evidence.failed')[0]?.message, 'Retest could not take a screenshot: The page could not be captured.')
  })
})

describe('cleanup', () => {
  test('a cleanup failure is kept beside the original failure', async () => {
    const record = await runSupportFiles(['failing.retest.ts'], { fake: { disposeFails: true } })
    const failed = testNamed(record.result, 'shows the wrong text')
    assert.equal(failed.status, 'failed')
    assert.equal(failed.failure?.class, 'check_failed')
    assert.deepEqual(failed.cleanupFailures, [
      { class: 'cleanup_failed', message: "Closing the test's browser context failed: The browser context would not close." },
    ])
    assert.equal(record.result.exitCode, 1)
  })

  test('a cleanup failure alone makes the test an error and the run exit 2', async () => {
    const record = await runSupportFiles(['output.retest.ts'], { fake: { disposeFails: true } })
    const test = testNamed(record.result, 'writes to stdout and stderr')
    assert.equal(test.status, 'error')
    assert.equal(test.failure, undefined)
    assert.equal(test.cleanupFailures?.length, 1)
    assert.equal(record.result.exitCode, 2)
  })
})

describe('interruption', () => {
  test('stops the running test and its process, closes the browser, and keeps what exists', async () => {
    const controller = new AbortController()
    const started = performance.now()
    const record = await runSupportFiles(['slow-click.retest.ts', 'passing.retest.ts'], {
      signal: controller.signal,
      timeouts: { action: 10_000, test: 20_000 },
      fake: {
        hang: 'click',
        onCommand: (command) => {
          if (command.kind === 'click') setTimeout(() => controller.abort(), 20)
        },
      },
    })
    assert.ok(performance.now() - started < 3000, 'the run stopped promptly')
    assert.equal(record.result.exitCode, 130)
    assert.equal(record.result.status, 'interrupted')
    assert.equal(record.result.complete, false)
    assert.deepEqual(record.written, record.result)
    const stopped = testNamed(record.result, 'clicks something that never answers')
    assert.equal(stopped.status, 'error')
    assert.equal(stopped.failure?.class, 'interrupted')
    assert.equal(testNamed(record.result, 'runs next').status, 'not_run')
    assert.equal(record.result.files[1]?.collection, 'ok', 'every file was collected before any test ran')
    assert.deepEqual(record.result.files[1]?.tests.map((test) => [test.status, test.failure?.class]), [
      ['not_run', 'interrupted'],
      ['not_run', 'interrupted'],
      ['not_run', 'interrupted'],
    ])
    const [click] = eventsOfType(record.events, 'action.failed')
    assert.deepEqual(click?.failure, {
      class: 'interrupted',
      message: "The run was interrupted. getByTestId('save-task').click() was stopped before it sent any input.",
      details: { inputSent: false },
      location: { file: supportFile('slow-click.retest.ts'), line: 6, column: 39 },
    })
    assert.equal(record.browsers[0]?.pages[0]?.stopped.length, 1)
    assert.equal(record.browsers[0]?.closed, true)
    const [pid] = printedPids(record.output)
    assert.ok(pid !== undefined && !isRunning(pid))
    assert.equal(eventsOfType(record.events, 'run.finished')[0]?.exitCode, 130)
  })

  test('a page that keeps working after it is stopped leaves the action unknown, reported once', async () => {
    const controller = new AbortController()
    const record = await runSupportFiles(['slow-click.retest.ts'], {
      signal: controller.signal,
      timeouts: { action: 10_000, test: 20_000 },
      fake: {
        hang: 'click',
        ignoresStop: true,
        onCommand: (command) => {
          if (command.kind === 'click') setTimeout(() => controller.abort(), 20)
        },
      },
    })
    const clicks = eventsOfType(record.events, 'action.failed')
    assert.deepEqual(
      clicks.map((event) => [event.failure.class, event.failure.message, event.failure.details?.['inputSent']]),
      [['outcome_unknown', 'The browser had not answered when the test ended, so whether the action took effect is unknown.', true]],
    )
    assert.equal(record.result.exitCode, 130)
  })

  test('before the run starts, nothing runs and the run exits 130', async () => {
    const controller = new AbortController()
    controller.abort()
    const record = await runSupportFiles(['passing.retest.ts'], { signal: controller.signal })
    assert.equal(record.result.exitCode, 130)
    assert.equal(record.browsers.length, 0)
    assert.equal(record.result.files[0]?.failure?.class, 'interrupted')
  })

  test('by SIGTERM takes the same path and exits 143', async () => {
    const controller = new AbortController()
    const record = await runSupportFiles(['slow-click.retest.ts', 'passing.retest.ts'], {
      signal: controller.signal,
      timeouts: { action: 10_000, test: 20_000 },
      fake: {
        hang: 'click',
        onCommand: (command) => {
          if (command.kind === 'click') setTimeout(() => controller.abort('SIGTERM'), 20)
        },
      },
    })
    assert.deepEqual([record.result.exitCode, record.result.status, record.result.complete], [143, 'interrupted', false])
    assert.deepEqual(record.written, record.result)
    assert.equal(eventsOfType(record.events, 'run.finished')[0]?.exitCode, 143)
    assert.deepEqual(testNamed(record.result, 'clicks something that never answers').failure?.message, 'The run was stopped by SIGTERM.')
    assert.equal(record.browsers[0]?.closed, true)
    const [pid] = printedPids(record.output)
    assert.ok(pid !== undefined && !isRunning(pid))
  })
})

describe('reporters', () => {
  test('a reporter that throws ends the run with exit 2; the test under way finishes and the rest do not run', async () => {
    const seen: string[] = []
    const broken: Reporter = {
      name: 'terminal',
      onEvent: (event) => {
        if (event.type === 'test.started') throw new Error('The terminal went away.')
      },
      onRunEnd: () => undefined,
    }
    const listening: Reporter = { name: 'listening', onEvent: (event) => void seen.push(event.type), onRunEnd: () => void seen.push('end') }
    const record = await runSupportFiles(['passing.retest.ts', 'failing.retest.ts'], { reporters: [broken, listening] })
    const lost = { class: 'reporting_failed', message: 'The terminal reporter failed on test.started: The terminal went away.' }
    assert.equal(record.result.exitCode, 2)
    assert.equal(record.result.status, 'error')
    assert.deepEqual(record.result.failure, lost)
    assert.equal(eventsOfType(record.events, 'run.started')[0]?.options.reporter, 'terminal,listening')
    assert.equal(testNamed(record.result, 'saves a task').status, 'passed')
    const skipped = testNamed(record.result, 'returns values from nested steps')
    assert.deepEqual(skipped.failure, lost)
    assert.ok(record.result.files[1]?.tests.every((test) => test.status === 'not_run' && test.failure?.class === 'reporting_failed'))
    assert.equal(seen.at(-1), 'end', 'the other reporter still received everything')
    assert.equal(seen.at(-2), 'run.finished')
    assert.deepEqual(record.written, record.result)
  })

  test('a result that is kept after the report is the same result, with the same times', async () => {
    let seen: RunResult | undefined
    const slow: Reporter = {
      name: 'slow',
      onEvent: () => undefined,
      onRunEnd: async (result) => {
        seen = result
        await sleep(30)
      },
    }
    const record = await runSupportFiles(['output.retest.ts'], { reporters: [slow] })
    assert.deepEqual(record.written, seen)
    assert.deepEqual(record.result, seen)
    assert.equal(eventsOfType(record.events, 'run.finished')[0]?.durationMs, record.result.durationMs)
  })

  test('a reporter that breaks at the end makes the run exit 2 and changes the stored outcome and nothing else', async () => {
    let seen: RunResult | undefined
    const broken: Reporter = {
      name: 'summary',
      onEvent: () => undefined,
      onRunEnd: async (result) => {
        seen = result
        await sleep(30)
        throw new Error('Could not print the summary.')
      },
    }
    const record = await runSupportFiles(['output.retest.ts'], { reporters: [broken], strict: false })
    const [finished] = eventsOfType(record.events, 'run.finished')
    const given = seen ?? assert.fail('the reporter was given the result')
    const written = record.written ?? assert.fail('result.json was written')
    assert.equal(record.result.exitCode, 2)
    assert.deepEqual([finished?.exitCode, given.exitCode, written.exitCode], [0, 0, 2])
    assert.deepEqual([written.status, written.complete, written.failure], [
      'error',
      false,
      { class: 'reporting_failed', message: 'The summary reporter failed on the end of the run: Could not print the summary.' },
    ])
    const facts = (result: RunResult) => [result.runId, result.startedAt, result.finishedAt, result.durationMs, result.counts, result.files]
    assert.deepEqual(facts(written), facts(given), 'the times, counts and files are the ones the reporter was given')
    assert.equal(finished?.durationMs, written.durationMs)
  })
})

function strayError(): { onOutput: (chunk: ChildOutput) => void; set: () => Promise<void> } {
  const pid = Promise.withResolvers<number>()
  let printed = ''
  return {
    onOutput: (chunk) => {
      printed += chunk.text
      const found = /pid (\d+)\n/.exec(printed)?.[1]
      if (found !== undefined) pid.resolve(Number(found))
    },
    set: async () => {
      const child = await pid.promise
      const port = /port (\d+)\n/.exec(printed)?.[1]
      if (port === undefined) process.kill(child, 'SIGUSR2')
      else connect(Number(port), '127.0.0.1').on('error', () => undefined)
      assert.ok(await isGoneWithin(child, 5000), 'the process ended')
    },
  }
}

function startedTests(record: RunRecord): string[] {
  return eventsOfType(record.events, 'test.started').map((event) => event.testId)
}

describe('a file process that fails outside its tests', () => {
  const file = (name: string): string => supportFile(name)
  const stray = 'stray-error.retest.ts'
  const endedBefore: Failure = { class: 'test_error', message: 'Not run: the process for this file ended before this test could run (exit code 1).' }
  const strayThrown = /threw an error while no test was running: Error: thrown after the test ended\n/

  test('dies between tests: the tests after it do not run or start, and the file fails with the error', async () => {
    const error = strayError()
    const record = await runSupportFiles([stray], {
      onOutput: error.onOutput,
      fake: { holdClosing: async (index) => (index === 0 ? error.set() : undefined) },
    })
    const [first, ...later] = record.result.files[0]?.tests ?? []
    assert.equal(first?.status, 'passed')
    assert.deepEqual(later.map((test) => [test.status, test.failure]), [['not_run', endedBefore], ['not_run', endedBefore]])
    assert.deepEqual(startedTests(record), [first?.testId], 'no later test started')
    assert.equal(record.browsers[0]?.pages.length, 1, 'no page was opened for them')
    assert.ok(record.output.some((chunk) => chunk.stream === 'stderr' && chunk.text.includes('thrown after the test ended')))
    assert.match(record.result.files[0]?.failure?.message ?? '', strayThrown)
    assert.equal(record.result.exitCode, 2)
  })

  test("dies while the next test's page opens: that test does not run, no screenshot is taken, and the run exits 2", async () => {
    const error = strayError()
    const record = await runSupportFiles([stray], {
      onOutput: error.onOutput,
      fake: { holdOpening: async (index) => (index === 1 ? error.set() : undefined) },
    })
    const [first, next, last] = record.result.files[0]?.tests ?? []
    assert.equal(first?.status, 'passed')
    assert.deepEqual(startedTests(record), [first?.testId, next?.testId], 'the next test had started to open its page')
    for (const test of [next, last]) {
      assert.deepEqual([test?.status, test?.failure, test?.durationMs, test?.assertionCount, test?.evidence], ['not_run', endedBefore, 0, 0, []])
    }
    assert.deepEqual(eventsOfType(record.events, 'test.finished').map((event) => event.status), ['passed', 'not_run', 'not_run'])
    assert.deepEqual(eventsOfType(record.events, 'evidence.captured'), [], 'no screenshot of the blank page')
    assert.deepEqual(eventsOfType(record.events, 'evidence.failed'), [])
    assert.equal(record.browsers[0]?.pages[1]?.disposed, true, 'the page it opened was released')
    assert.deepEqual(record.result.counts, { passed: 1, failed: 0, error: 0, notRun: 2, inconclusive: 0 })
    assert.deepEqual([record.result.exitCode, record.result.status, record.result.complete], [2, 'error', false])
    assert.match(record.result.files[0]?.failure?.message ?? '', strayThrown)
    assert.deepEqual(record.written, record.result)
  })

  test("dies while the next test's page opens, and that page will not close: the test that did not run keeps the cleanup failure", async () => {
    const error = strayError()
    const record = await runSupportFiles([stray], {
      onOutput: error.onOutput,
      fake: { disposeFails: true, holdOpening: async (index) => (index === 1 ? error.set() : undefined) },
    })
    const next = testNamed(record.result, 'waits for the next turn')
    const cleanupFailures = [{ class: 'cleanup_failed', message: "Closing the test's browser context failed: The browser context would not close." }]
    assert.deepEqual([next.status, next.failure, next.cleanupFailures], ['not_run', endedBefore, cleanupFailures])
    const finished = eventsOfType(record.events, 'test.finished').find((event) => event.testId === next.testId)
    assert.deepEqual(finished?.cleanupFailures, cleanupFailures)
    assert.equal(record.result.exitCode, 2)
  })

  test('throws after the last test: the file fails, reports and inspect show it, and inspect keeps it if killed before finishing', async () => {
    const name = 'late-error.retest.ts'
    const agent = capture()
    const human = capture()
    const humanErrors = capture()
    const reporters = [
      createAgentReporter({ stdout: agent, runFolder: 'run' }),
      createHumanReporter({ stdout: human, stderr: humanErrors, color: false, runFolder: 'run' }),
    ]
    const record = await runSupportFiles([name], { fake: { disposeDelayMs: 200 }, reporters, strict: false })
    assert.equal(testNamed(record.result, 'leaves a timer behind').status, 'passed')
    const thrown: Failure = {
      class: 'test_error',
      message: [
        `${file(name)} threw an error while no test was running: Error: thrown after the last test ended`,
        `Code from the earlier test "leaves a timer behind" may be the cause; this was thrown at ${file(name)}:5.`,
      ].join('\n'),
      location: { file: file(name), line: 5, column: 11 },
    }
    assert.deepEqual(record.result.files[0], { file: file(name), collection: 'ok', failure: thrown, tests: record.result.files[0]?.tests })
    assert.deepEqual([record.result.exitCode, record.result.status, record.result.complete], [2, 'error', false])
    assert.deepEqual(record.result.failure, thrown)
    assert.deepEqual(record.written, record.result)
    const failed = eventsOfType(record.events, 'file.failed')
    assert.deepEqual(failed.map((event) => [event.file, event.failure]), [[file(name), thrown]])
    assert.deepEqual(record.events.slice(-2).map((event) => event.type), ['file.failed', 'run.finished'])
    const [finished] = eventsOfType(record.events, 'run.finished')
    assert.deepEqual([finished?.exitCode, finished?.complete, finished?.failure], [2, false, thrown])

    assert.match(agent.text, new RegExp(`^error ${file(name).replaceAll('.', '\\.')}:5 failed outside its tests\n  test_error ${file(name).replaceAll('.', '\\.')} threw an error`, 'm'))
    assert.match(human.text, /\n {4}! leaves a timer behind .* {2}passed with a warning\n(?: {6}.*\n)+ {2}✗ tests\/support\/files\/late-error\.retest\.ts {2}failed outside its tests\n/)
    assert.match(human.text, /✗ tests\/support\/files\/late-error\.retest\.ts {2}failed outside its tests\n\n {4}Test error\n/)
    assert.match(human.text, /\n {2}Files {8}1 file failed outside its tests\n/)
    assert.deepEqual(readRunFolder(record.folder, 'run').result.files[0]?.failure, thrown)

    rmSync(join(record.folder, resultFile))
    const rebuilt = readRunFolder(record.folder, 'run').result
    assert.match(rebuilt.failure?.message ?? '', /threw an error while no test was running: Error: thrown after the last test ended/)
    assert.deepEqual(rebuilt.files[0]?.failure, thrown)

    writeFileSync(join(record.folder, eventsFile), record.lines.slice(0, -1).map((line) => `${line}\n`).join(''))
    const killed = readRunFolder(record.folder, 'run').result
    assert.deepEqual(killed.files[0]?.failure, thrown)
    assert.deepEqual(killed.failure, { class: 'interrupted', message: 'The run stopped before it finished.' })
    assert.deepEqual([killed.exitCode, killed.complete], [2, false])
  })

  test('dies after the last test: the file fails with the way its process ended', async () => {
    const name = 'late-exit.retest.ts'
    const record = await runSupportFiles([name], { fake: { disposeDelayMs: 200 }, strict: false })
    assert.equal(testNamed(record.result, 'leaves an exit behind').status, 'passed')
    const ended = { class: 'test_error', message: `The process for ${file(name)} ended with exit code 3 while no test was running.` }
    assert.deepEqual(record.result.files[0]?.failure, ended)
    assert.deepEqual([record.result.exitCode, record.result.complete, record.result.failure], [2, false, ended])
    assert.deepEqual(eventsOfType(record.events, 'run.finished')[0]?.failure, ended)
  })

  test('is too busy to close after the last test: it is ended, and the file fails', async () => {
    const name = 'busy-after-tests.retest.ts'
    const record = await runSupportFiles([name], { fake: { disposeDelayMs: 200 } })
    assert.equal(testNamed(record.result, 'leaves a loop behind').status, 'passed')
    assert.deepEqual(record.result.files[0]?.failure, {
      class: 'test_error',
      message: `The process for ${file(name)} did not close within 1000 ms of being asked to, so Retest ended it.`,
    })
    assert.equal(record.result.exitCode, 2)
    assert.ok(!record.output.some((chunk) => chunk.text.includes('had finished its work')), 'nothing says the process had finished')
  })

  const endedBadly = '(signal SIGKILL|exit code \\d+)'

  test('dies as it exits, after it said it had finished: the file has no failure, and its log says how the process ended', async () => {
    const name = 'dies-after-finishing.retest.ts'
    const record = await runSupportFiles([name], { strict: false })
    assert.equal(testNamed(record.result, 'passes before its process ends badly').status, 'passed')
    assert.equal(record.result.files[0]?.failure, undefined, JSON.stringify(record.result.files[0]?.failure))
    assert.deepEqual(eventsOfType(record.events, 'file.failed'), [])
    assert.deepEqual([record.result.exitCode, record.result.complete], [0, true])
    const note = new RegExp(`^The process ended with ${endedBadly} after it had finished its work\\. No test was running, so nothing fails\\.\n`, 'm')
    const stderr = record.output.filter((chunk) => chunk.stream === 'stderr' && chunk.file === file(name)).map((chunk) => chunk.text).join('')
    assert.match(stderr, note)
    assert.match(readFileSync(join(record.folder, childLogFile(file(name))), 'utf8'), note)
  })

  test('is held from exiting after it said it had finished: Retest ends it, the file has no failure, and its log says so', async () => {
    const name = 'held-after-finishing.retest.ts'
    const record = await runSupportFiles([name], { strict: false })
    assert.equal(testNamed(record.result, 'passes before its process is held from exiting').status, 'passed')
    assert.equal(record.result.files[0]?.failure, undefined, JSON.stringify(record.result.files[0]?.failure))
    assert.deepEqual(eventsOfType(record.events, 'file.failed'), [])
    assert.deepEqual([record.result.exitCode, record.result.complete], [0, true])
    const note = /^The process had finished its work but had not exited within 1000 ms of being asked to close, so Retest ended it\. No test was running, so nothing fails\.\n/m
    assert.match(readFileSync(join(record.folder, childLogFile(file(name))), 'utf8'), note)
    const [pid] = printedPids(record.output)
    assert.ok(pid !== undefined, 'the test file printed its process id')
    assert.equal(isRunning(pid), false, 'Retest ended the held process')
  })

  test('dies on the request to close, before it could say it had finished: the file fails with the way its process ended', async () => {
    const name = 'dies-on-close.retest.ts'
    const record = await runSupportFiles([name])
    assert.equal(testNamed(record.result, 'passes before its process ends on the request to close').status, 'passed')
    const failed = record.result.files[0]?.failure
    assert.equal(failed?.class, 'test_error')
    assert.match(failed?.message ?? '', new RegExp(`^The process for ${file(name).replaceAll('.', '\\.')} ended with ${endedBadly} while no test was running\\.$`))
    assert.deepEqual(eventsOfType(record.events, 'file.failed').map((event) => event.failure), [failed])
    assert.equal(record.result.exitCode, 2)
    assert.ok(!record.output.some((chunk) => chunk.text.includes('had finished its work')), 'nothing says the process had finished')
  })

  test('says the file has finished while a test runs: that test fails as for a message Retest could not read, and the process is ended', async () => {
    const record = await runSupportFiles(['finished-in-test.retest.ts'])
    const forged = testNamed(record.result, 'says the file has finished while it runs')
    assert.deepEqual([forged.status, forged.failure?.class, forged.failure?.message], [
      'failed',
      'test_error',
      'The process for this file sent a message Retest could not read: finished came before Retest asked the process to close.',
    ])
    assert.equal(testNamed(record.result, 'never gets a turn').status, 'not_run')
    assert.equal(record.result.exitCode, 1)
  })
})

describe('the child process', () => {
  test('an event for another test is a violation: the test fails at once and its process is ended', async () => {
    const started = performance.now()
    const record = await runSupportFiles(['foreign-event.retest.ts'])
    const test = testNamed(record.result, 'reports a step of another test')
    assert.equal(test.failure?.class, 'test_error')
    assert.equal(test.failure?.message, 'The process for this file sent step.started for an inactive test attempt.')
    assert.equal(testNamed(record.result, 'never gets a turn').status, 'not_run')
    assert.equal(eventsOfType(record.events, 'step.started').length, 0, 'the event is not recorded')
    assert.ok(performance.now() - started < 2000, 'the test did not wait for its timeout')
  })

  test("a secret fill in milestone 1's mode fails as usage, and types nothing", async () => {
    const record = await runSupportFiles(['secret-fill.retest.ts'])
    const test = testNamed(record.result, 'fills a secret without a config')
    assert.deepEqual([test.failure?.class, test.failure?.message], ['usage', 'secret("password") needs a config that declares it. This run has no secrets.'])
    assert.deepEqual(record.browsers[0]?.commands, [])
    assert.equal(eventsOfType(record.events, 'action.failed')[0]?.secret, 'password')
  })

  test('a command for an app the test does not use is a violation, and reaches no page', async () => {
    const record = await runSupportFiles(['foreign-app.retest.ts'])
    const test = testNamed(record.result, 'sends a command for an app it does not use')
    assert.deepEqual([test.failure?.class, test.failure?.message], ['test_error', 'The process for this file sent a command for the app "admin", which this test does not use.'])
    assert.deepEqual(record.browsers[0]?.commands, [])
  })

  test('an error from code an earlier test left behind fails the running test and names that test', async () => {
    const name = 'earlier-callback.retest.ts'
    const record = await runSupportFiles([name])
    assert.equal(testNamed(record.result, 'leaves a callback behind').status, 'passed')
    assert.deepEqual(testNamed(record.result, 'sets it off').failure, {
      class: 'test_error',
      message: [
        'Error: thrown by code the earlier test left behind',
        `Code from the earlier test "leaves a callback behind" may be the cause; this was thrown at ${supportFile(name)}:7.`,
      ].join('\n'),
      location: { file: supportFile(name), line: 7, column: 11 },
    })
  })
})

describe('the base URL', () => {
  test('keeps its credentials for the page, and is recorded and printed without them', async () => {
    const stdout = capture()
    const reporter = createHumanReporter({ stdout, stderr: capture(), color: false, runFolder: 'run' })
    const baseUrl = 'http://ada:secret@127.0.0.1:4173'
    const record = await runSupportFiles(['failing.retest.ts'], { baseUrl, reporters: [reporter] })
    assert.equal(record.browsers[0]?.pages[0]?.baseUrl, baseUrl)
    assert.equal(eventsOfType(record.events, 'run.started')[0]?.options.baseUrl, 'http://127.0.0.1:4173/')
    assert.match(stdout.text, /--base-url http:\/\/127\.0\.0\.1:4173\//)
    for (const text of [readFileSync(join(record.folder, eventsFile), 'utf8'), readFileSync(join(record.folder, resultFile), 'utf8'), stdout.text]) {
      assert.equal(text.includes('secret'), false)
    }
  })
})

describe('owned processes', () => {
  test('a parent that exits mid-run takes its test file process with it', async () => {
    const script = fileURLToPath(new URL('../support/exit-mid-run.ts', import.meta.url))
    const parent = spawn(process.execPath, ['--conditions=retest-source', script], { stdio: ['ignore', 'pipe', 'inherit'] })
    let printed = ''
    parent.stdout.setEncoding('utf8').on('data', (text: string) => {
      printed += text
    })
    const [code] = await once(parent, 'close')
    assert.equal(code, 3)
    const pid = Number(/child (\d+)/.exec(printed)?.[1])
    assert.ok(pid > 0, `the child reported its id: ${JSON.stringify(printed)}`)
    assert.equal(await isGoneWithin(pid, 2000), true)
  })
})

describe('the run folder', () => {
  test('an output folder that holds files is refused before anything runs', async () => {
    const folder = tempFolder('taken-')
    writeFileSync(join(folder, 'result.json'), '{}')
    const { launch, browsers } = fakeLauncher()
    const options: RunOptions = {
      files: [supportFile('passing.retest.ts')],
      rootDir,
      apps: { kind: 'browser', browserPath: '/fake/chromium' },
      timeouts: defaultTimeouts,
      outputDir: folder,
      headless: true,
      signal: new AbortController().signal,
    }
    await assert.rejects(runFilesWith(options, [], launch), RunFolderError)
    assert.equal(browsers.length, 0)
  })
})

// ---------------------------------------------------------------------------
// Bounded waits & leak-free stop listeners
// ---------------------------------------------------------------------------

describe('waiting within a budget or until the run stops', () => {
  let gcFn: unknown

  function collect(): void {
    if (gcFn === undefined) {
      setFlagsFromString('--expose-gc')
      gcFn = runInNewContext('gc')
    }
    if (typeof gcFn !== 'function') throw new Error('No collector: v8 would not expose gc.')
    gcFn()
    gcFn()
  }

  async function waitsThatEnded(stop: Promise<void>): Promise<WeakRef<object>[]> {
    const results: WeakRef<object>[] = []
    for (let index = 0; index < 50; index += 1) {
      const value = { page: `page ${index}`, held: new Array<number>(1000).fill(index) }
      results.push(new WeakRef(value))
      const ended = await bounded(Promise.resolve(value), 1000, stop)
      assert.equal(ended.status, 'done')
    }
    return results
  }

  test('a wait that ended keeps nothing alive on a stop that has not come', async () => {
    const stop = Promise.withResolvers<void>()
    const results = await waitsThatEnded(stop.promise)
    await new Promise<void>((resolve) => setImmediate(resolve))
    collect()
    const alive = results.filter((result) => result.deref() !== undefined).length
    assert.equal(alive, 0, `${alive} of 50 results stayed alive after their waits ended`)
    stop.resolve()
  })

  test('waits still running end as stopped, in the order they began, and an ended one is left alone', async () => {
    const stop = Promise.withResolvers<void>()
    const order: string[] = []
    const first = bounded(new Promise<never>(() => undefined), 60_000, stop.promise).then((ended) => order.push(`first ${ended.status}`))
    const done = bounded(Promise.resolve('value'), 60_000, stop.promise).then((ended) => order.push(`done ${ended.status}`))
    const second = bounded(new Promise<never>(() => undefined), 60_000, stop.promise).then((ended) => order.push(`second ${ended.status}`))
    await done
    stop.resolve()
    await Promise.all([first, second])
    assert.deepEqual(order, ['done done', 'first stopped', 'second stopped'])
  })

  test('a wait that begins once the stop came is told in a later microtask, not at once', async () => {
    const stop = Promise.withResolvers<void>()
    stop.resolve()
    await stop.promise
    const told: string[] = []
    whenStopped(stop.promise, () => told.push('early'))
    await Promise.resolve()
    whenStopped(stop.promise, () => told.push('late'))
    assert.deepEqual(told, ['early'])
    await Promise.resolve()
    assert.deepEqual(told, ['early', 'late'])
  })

  test('a wait that left before the stop came is not told', async () => {
    const stop = Promise.withResolvers<void>()
    const told: string[] = []
    const leave = whenStopped(stop.promise, () => told.push('left'))
    whenStopped(stop.promise, () => told.push('stayed'))
    leave()
    stop.resolve()
    await stop.promise
    await Promise.resolve()
    assert.deepEqual(told, ['stayed'])
  })
})

// ---------------------------------------------------------------------------
// Deadline clock precision under early-firing timers
// ---------------------------------------------------------------------------

describe('deadline clock precision', () => {
  for (const succeedsAtLimit of [true, false]) {
    test(`host checks send their last probe at the clock limit, success ${succeedsAtLimit}`, async (t) => {
      const clock = earlyClock(t)
      const reads: number[] = []
      const result = await clock.run(decideHostCheck({
        check: { kind: 'text', text: 'ready' },
        app: 'web',
        timeoutMs: 120,
        stopped: new Promise(() => undefined),
        interruption: () => undefined,
        redact: (text) => text,
        page: {
          connected: () => true,
          readPage: async () => {
            reads.push(clock.now())
            clock.spend()
            return { url: 'http://127.0.0.1/', navigating: false, found: [succeedsAtLimit && (reads.at(-1) ?? -1) >= 120] }
          },
        },
      }))
      assert.ok(result.kind === 'done')
      assert.equal(result.status, succeedsAtLimit ? 'passed' : 'failed')
      fullBudget(reads, clock.now())
    })
  }

  for (const succeedsAtLimit of [true, false]) {
    test(`app readiness sends its last probe at the clock limit, success ${succeedsAtLimit}`, async (t) => {
      const clock = earlyClock(t)
      const probes: number[] = []
      let failedAt: number | undefined
      const work = startAppServer({ name: 'web', start: { command: 'stand-in', ready: 'http://127.0.0.1/health', cwd: '/' }, logFile: '/dev/null' }, 120, {
        probe: async () => {
          probes.push(clock.now())
          clock.spend()
          return succeedsAtLimit && (probes.at(-1) ?? -1) >= 120 ? 'answered' : 'refused'
        },
        launch: async () => ({ pid: 4242, exit: undefined, settle: () => undefined, stop: async () => undefined, fail: async (problem) => { failedAt = clock.now(); throw new Error(problem.message) } }),
      })
      if (succeedsAtLimit) assert.equal((await clock.run(work)).status, 'started')
      else {
        await assert.rejects(clock.run(work), /did not answer/)
        assert.ok((failedAt ?? -1) >= 120)
      }
      fullBudget(probes, clock.now())
    })
  }

  for (const kind of ['command', 'evaluate'] as const) {
    test(`a ${kind} with a fractional test budget left is accepted`, async (t) => {
      const browser = new FakeBrowser({}, { executablePath: '/fake/chrome', logFile: '/dev/null', headless: true })
      const page = await browser.newPage({ baseUrl: 'http://127.0.0.1/' }, 1000)
      const clock = earlyClock(t)
      const process = new ScriptedProcess()
      const events: EventBody[] = []
      const calls: number[] = []
      const scope = { testId: 'a.retest.ts > one', attemptId: 'attempt1' }
      const running = new RunningTest({
        process,
        pages: new Map([['page', page]]),
        ...scope,
        timeouts: { ...quickTimeouts, test: 120 },
        emit: (event) => { events.push(event) },
        evaluations: {
          request: async (call) => { calls.push(clock.now()); return { checkId: 'one', mode: call.mode, verdict: 'pass', criteria: [] } },
          cancel: () => undefined,
        },
      })
      running.run()
      try {
        clock.spend(119.6)
        if (kind === 'command') {
          process.deliver({ type: 'command', ...scope, id: 1, app: 'page', command: { kind: 'observe', locator: { by: 'testId', value: 'save-task' } }, timeoutMs: 500 })
          assert.equal((await process.answer(1)).ok, true)
        } else {
          process.deliver({ type: 'evaluate', ...scope, id: 1, call: { criteria: [{ id: 'one', requirement: 'the control is visible' }], evidence: [{ kind: 'screenshot' }], mode: 'required' } })
          await nextTurn()
          assert.deepEqual(calls, [119.6])
        }
        assert.equal(process.sent.some((message) => message.type === 'abort'), false)
        assert.equal(events.some((event) => event.type === 'action.failed'), false)
      } finally {
        running.close()
      }
    })
  }

  test('an early test timer is rearmed until its deadline, and the timeout records that moment before process cleanup', async (t) => {
    const clock = earlyClock(t)
    const aborted = Promise.withResolvers<number>()
    const process = new ScriptedProcess((message) => { if (message.type === 'abort') aborted.resolve(clock.now()) })
    const running = new RunningTest({ process, pages: new Map(), testId: 'a.retest.ts > one', attemptId: 'attempt1', timeouts: { ...quickTimeouts, test: 120 }, emit: () => undefined })
    const report = running.run()
    try {
      const abortedAt = await clock.run(aborted.promise)
      assert.ok(abortedAt >= 120 && abortedAt < 122, `aborted at ${abortedAt} ms`)
      clock.spend(5000)
      await process.kill()
      const ended = await report
      assert.equal(ended.failure?.class, 'timeout')
      assert.deepEqual(ended.failure.details, { timeoutMs: 120, durationMs: Math.round(abortedAt) })
      assert.equal(ended.timedOut, true)
    } finally {
      running.close()
    }
  })
})

// ---------------------------------------------------------------------------
// End-of-body invariants (R2, R4, R6, R8)
// ---------------------------------------------------------------------------

describe('end of test body protocol invariants', () => {
  const save: LocatorRecipe = { by: 'testId', value: 'save-task' }
  const missing: LocatorRecipe = { by: 'testId', value: 'never-there' }
  const afterEnd = /^Refused: R6 runner-judges\nThe process for this file sent (.+) after it said the test had ended, so Retest did not take it\.\nLet Retest's own calls end the test, which they do when its function returns\.$/

  async function until(condition: () => boolean): Promise<void> {
    for (let turn = 0; turn < 200 && !condition(); turn++) await nextTurn()
    assert.ok(condition(), 'the condition came true')
  }

  test('an action still with the page when the process says the test passed fails it as outcome_unknown', async () => {
    const seen: BrowserCommand['kind'][] = []
    const gate = Promise.withResolvers<void>()
    const run = await scriptedTest({ fake: { onCommand: (command) => seen.push(command.kind), holdAnswer: (command) => (command.kind === 'click' ? gate.promise : Promise.resolve()) } })
    void run.command(1, { kind: 'click', locator: save })
    await until(() => seen.includes('click'))
    const report = await run.finish()
    gate.resolve()
    assert.deepEqual(report.observed?.map((failure) => failure.class), ['outcome_unknown'])
    assert.match(report.observed?.[0]?.message ?? '', /^The test's process said the test had ended while getByTestId\('save-task'\)\.click\(\) was still with the page, so whether it took effect is unknown\.$/)
    assert.equal(report.observed?.[0]?.details?.['inputSent'], true)
  })

  test('a check still looking when the process says the test passed fails it as not awaited, under R2', async () => {
    const run = await scriptedTest()
    run.process.deliver({ type: 'check', testId: run.testId, attemptId: run.attemptId, id: 1, app: scriptedApp, check: { matcher: 'toBeVisible' }, locator: missing, timeoutMs: 5000 })
    await nextTurn()
    const report = await run.finish()
    assert.deepEqual(report.observed?.map((failure) => [failure.class, failure.details?.['rule']]), [['not_awaited', 'R2']])
    assert.match(report.observed?.[0]?.message ?? '', /^Refused: R2 must-check\n.*was still running when the test's process said the test had ended\.\nAdd await before it\.$/)
  })

  test('a process that says the test failed keeps its own words for work still running, and the runner adds none of its own', async () => {
    const run = await scriptedTest()
    run.process.deliver({ type: 'check', testId: run.testId, attemptId: run.attemptId, id: 1, app: scriptedApp, check: { matcher: 'toBeVisible' }, locator: missing, timeoutMs: 5000 })
    await nextTurn()
    const own = { class: 'not_awaited', message: "expect(getByTestId('never-there')).toBeVisible() was still running when the test returned." } as const
    run.process.deliver({ type: 'test-finished', testId: run.testId, attemptId: run.attemptId, status: 'failed', failure: own, assertionCount: 0, durationMs: 0 })
    const report = await run.report
    run.running.close()
    assert.equal(report.failure?.message, own.message)
    assert.deepEqual((report.observed ?? []).filter((failure) => failure.message.includes("the test's process said the test had ended")), [])
  })

  test('a second word that the body ended changes nothing, and an honest end with nothing in flight passes as before', async () => {
    const run = await scriptedTest()
    const look = await run.command(1, { kind: 'observe', locator: save })
    assert.ok(look.ok)
    run.process.deliver({ type: 'test-finished', testId: run.testId, attemptId: run.attemptId, status: 'passed', assertionCount: 0, durationMs: 0 })
    const report = await run.finish()
    assert.equal(report.failure, undefined)
    assert.equal(report.observed, undefined, 'nothing was left in flight')
  })

  test("a picker counted as the body ends is reported though the test's time ran out meanwhile, and the test is not failed as over its budget", async () => {
    const pickers = { armFileChooser: () => ({ opened: new Promise<never>(() => {}), release: () => undefined }), unasked: () => new Promise<number>((resolve) => setTimeout(() => resolve(1), 300)) }
    const run = await scriptedTest({
      timeouts: { test: 400 },
      wrap: (page) =>
        new Proxy(page, {
          get: (target, key) => {
            if (key === 'files') return pickers
            const value: unknown = Reflect.get(target, key, target)
            return typeof value === 'function' ? value.bind(target) : value
          },
        }),
    })
    assert.ok((await run.command(1, { kind: 'observe', locator: save })).ok)
    await new Promise((resolve) => setTimeout(resolve, 250))
    const report = await run.finish()
    assert.equal(report.timedOut, false, 'the body ended in time')
    assert.equal(report.failure, undefined)
    assert.deepEqual(report.observed?.map((failure) => [failure.class, failure.details?.['rule']]), [['not_actionable', 'R8']])
  })

  test('a command the process sends after it said the test passed fails the test under R6, and the page hears nothing of it', async () => {
    const seen: BrowserCommand['kind'][] = []
    const run = await scriptedTest({ fake: { onCommand: (command) => seen.push(command.kind) } })
    assert.ok((await run.command(1, { kind: 'observe', locator: save })).ok)
    run.process.deliver({ type: 'test-finished', testId: run.testId, attemptId: run.attemptId, status: 'passed', assertionCount: 0, durationMs: 0 })
    run.process.deliver({ type: 'command', testId: run.testId, attemptId: run.attemptId, id: 2, app: scriptedApp, command: { kind: 'click', locator: save }, timeoutMs: 500 })
    const report = await run.report
    run.running.close()
    assert.deepEqual([report.failure?.class, report.failure?.details?.['rule']], ['test_error', 'R6'], report.failure?.message)
    assert.equal(afterEnd.exec(report.failure?.message ?? '')?.[1], "getByTestId('save-task').click()", report.failure?.message)
    assert.equal(run.process.killed, true, 'its process is ended')
    assert.deepEqual(seen.filter((kind) => kind !== 'observe'), [], 'no click reached the page')
    assert.deepEqual(run.events.filter(({ body }) => body.type === 'action.completed' || body.type === 'action.failed'), [], 'nothing is written of the click')
  })

  test('a value assertion the process sends after it said the test passed is not written, and fails the test under R6', async () => {
    const run = await scriptedTest()
    assert.ok((await run.command(1, { kind: 'observe', locator: save })).ok)
    run.process.deliver({ type: 'test-finished', testId: run.testId, attemptId: run.attemptId, status: 'passed', assertionCount: 1, durationMs: 0 })
    run.event({ type: 'assertion.passed', testId: run.testId, attemptId: run.attemptId, matcher: 'toBe', expected: truncateText('2'), actual: truncateText('2'), attempts: 1, durationMs: 0 })
    const report = await run.report
    run.running.close()
    assert.deepEqual([report.failure?.class, report.failure?.details?.['rule']], ['test_error', 'R6'], report.failure?.message)
    assert.equal(afterEnd.exec(report.failure?.message ?? '')?.[1], 'assertion.passed', report.failure?.message)
    assert.deepEqual(run.events.filter(({ body }) => body.type === 'assertion.passed'), [], 'no pass is written')
  })

  test('a check the process sends once the report is written still fails the test under R6, and nothing looks at the page', async () => {
    const seen: BrowserCommand['kind'][] = []
    const run = await scriptedTest({ fake: { onCommand: (command) => seen.push(command.kind) } })
    run.process.deliver({ type: 'test-finished', testId: run.testId, attemptId: run.attemptId, status: 'passed', assertionCount: 0, durationMs: 0 })
    const report = await run.report
    assert.equal(report.failure, undefined)
    run.process.deliver({ type: 'check', testId: run.testId, attemptId: run.attemptId, id: 2, app: scriptedApp, check: { matcher: 'toBeVisible' }, locator: save, timeoutMs: 500 })
    await nextTurn()
    const [late, ...more] = run.running.sentAfterReport
    assert.deepEqual([late?.class, late?.details?.['rule'], more.length], ['test_error', 'R6', 0], late?.message)
    assert.equal(afterEnd.exec(late?.message ?? '')?.[1], "expect(getByTestId('save-task')).toBeVisible()", late?.message)
    assert.equal(run.process.killed, true, 'its process is ended')
    assert.deepEqual(seen, [], 'nothing looked at the page')
    assert.deepEqual(run.process.sent.filter((message) => message.type === 'check-result'), [], 'the check was never made')
    run.running.close()
  })

  test('the report waits for the process to say back that it heard the end, and a click sent before that fails the test', async () => {
    const seen: BrowserCommand['kind'][] = []
    const run = await scriptedTest({ fake: { onCommand: (command) => seen.push(command.kind) } })
    run.process.deliver({ type: 'test-finished', testId: run.testId, attemptId: run.attemptId, status: 'passed', assertionCount: 0, durationMs: 0 })
    assert.deepEqual(run.process.sent.filter((message) => message.type === 'end-heard'), [{ type: 'end-heard', testId: run.testId, attemptId: run.attemptId }])
    run.process.deliver({ type: 'command', testId: run.testId, attemptId: run.attemptId, id: 1, app: scriptedApp, command: { kind: 'click', locator: save }, timeoutMs: 500 })
    const report = await run.report
    run.running.close()
    assert.deepEqual([report.failure?.class, report.failure?.details?.['rule']], ['test_error', 'R6'], report.failure?.message)
    assert.deepEqual(seen, [], 'no click reached the page')
  })

  test('a process that says it heard an end Retest never told it of breaks the protocol', async () => {
    const run = await scriptedTest()
    run.process.deliver({ type: 'end-heard', testId: run.testId, attemptId: run.attemptId })
    const report = await run.report
    run.running.close()
    assert.equal(report.failure?.class, 'test_error')
    assert.match(report.failure?.message ?? '', /said it heard the end of a test Retest had not told it of/)
  })
})

// ---------------------------------------------------------------------------
// Browser lost while an assertion looks at the page
// ---------------------------------------------------------------------------

const lostLookReason = 'the browser closed the pipe'

describe('a browser lost while a check looks', () => {
  const at: SourceLocation = { file: 'tests/a.retest.ts', line: 7, column: 9 }
  const savedTask: LocatorRecipe = { by: 'testId', value: 'saved-task' }

  const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
  const sentTypes = (run: ScriptedTest): string[] => run.process.sent.map((message) => message.type)

  function look(run: ScriptedTest, id: number): Promise<CommandResult> {
    run.process.deliver({ type: 'command', ...run.process.scope, id, app: scriptedApp, command: { kind: 'observe', locator: savedTask, check: true }, timeoutMs: 500, location: at })
    return run.process.answer(id)
  }

  function checkFailed(run: ScriptedTest, failure: Failure, served: CommandResult | undefined): ChildEvent {
    const named =
      served?.ok === true && served.kind === 'observe' && served.observationId !== undefined && served.sessionId !== undefined
        ? { observationId: served.observationId, sessionId: served.sessionId }
        : {}
    return {
      type: 'assertion.failed',
      testId: run.testId,
      attemptId: run.attemptId,
      session: scriptedApp,
      matcher: 'toHaveText',
      locator: savedTask,
      expected: truncateText('Release checklist'),
      actual: null,
      attempts: 2,
      timeoutMs: 5000,
      durationMs: 60,
      location: at,
      ...named,
      check: { matcher: 'toHaveText', text: 'Release checklist' },
      failure,
    }
  }

  function finished(run: ScriptedTest, failure: Failure | undefined, assertionCount: number): void {
    run.process.deliver({ type: 'test-finished', ...run.process.scope, status: 'failed', ...(failure === undefined ? {} : { failure }), assertionCount, durationMs: 70 })
  }

  function recordedFailures(run: ScriptedTest) {
    return run.events.flatMap(({ body, origin }) => (body.type === 'assertion.failed' ? [{ body, origin }] : []))
  }

  test('between two looks: the next look gets the loss, the check is recorded as failed with it at its place, and only then is the process asked to abort', async () => {
    const run = await scriptedTest({ timeouts: { test: 10_000 } })
    await run.command(1, { kind: 'goto', url: '/' })
    const served = await look(run, 2)
    assert.equal(served.ok && served.kind === 'observe' ? served.observationId : undefined, 'o1')
    run.running.browserLost(lostLookReason)
    await settled()
    assert.deepEqual(sentTypes(run), ['run', 'page-address', 'command-result', 'command-result'], 'the process is not asked to abort while its check may still report')

    const lost: Failure = { class: 'session_lost', message: `The browser was lost: ${lostLookReason}`, location: at }
    assert.deepEqual(await look(run, 3), { ok: false, failure: lost }, "the check's next look is answered with the loss, at the check's place")
    run.event(checkFailed(run, lost, served))
    await settled()

    const records = recordedFailures(run)
    assert.equal(records.length, 1)
    const [record] = records
    assert.equal(record?.origin, 'parent', 'the parent saw the loss, so the record is its own')
    assert.deepEqual(
      [record?.body.matcher, record?.body.locator, record?.body.location, record?.body.observationId, record?.body.sessionId, record?.body.failure],
      ['toHaveText', savedTask, at, 'o1', formatSessionId(run.attemptId, scriptedApp), lost],
      'the record names the check, its place and the look it rested on, with the loss as its failure',
    )
    assert.ok(run.timeline.indexOf('assertion.failed') < run.timeline.indexOf('abort'), 'the process is asked to abort once the check reported')

    finished(run, lost, 1)
    const report = await run.report
    await run.running.settle(0)
    run.running.close()
    assert.deepEqual(report.failure, lost, "the test fails with the check's loss, at its place")
    assert.ok(report.observed?.some((each) => isDeepStrictEqual(each, lost)), "the loss at the check is the parent's own observation")
  })

  test("during a look the page answers: the page's own words are the check's failure, recorded by the parent before it asks the process to abort", async () => {
    const run = await scriptedTest({ fake: { disconnect: { on: 'observe', stage: 'before_input' } }, timeouts: { test: 10_000 } })
    await run.command(1, { kind: 'goto', url: '/' })
    const answer = look(run, 2)
    await settled()
    run.running.browserLost('The browser process exited.')
    const answered = await answer
    assert.ok(!answered.ok, 'the look failed')
    assert.deepEqual([answered.failure.class, answered.failure.location], ['session_lost', at])
    assert.match(answered.failure.message, /^The page lost its browser before .+ sent any input: The browser process exited\.$/)
    await settled()
    assert.equal(sentTypes(run).includes('abort'), false, 'the process is not asked to abort while its check may still report')

    run.event(checkFailed(run, answered.failure, undefined))
    await settled()
    const [record, ...others] = recordedFailures(run)
    assert.deepEqual(others, [])
    assert.deepEqual([record?.origin, record?.body.matcher, record?.body.location, record?.body.failure], ['parent', 'toHaveText', at, answered.failure])
    assert.ok(run.timeline.indexOf('assertion.failed') < run.timeline.indexOf('abort'))

    finished(run, answered.failure, 1)
    const report = await run.report
    await run.running.settle(0)
    run.running.close()
    assert.deepEqual(report.failure, answered.failure)
  })

  test('a check that never reports: the process is asked to abort once the grace period is over, and the test still ends as a lost session', async () => {
    const run = await scriptedTest({ timeouts: { test: 10_000 } })
    await look(run, 1)
    const startedAt = performance.now()
    run.running.browserLost(lostLookReason)
    while (!sentTypes(run).includes('abort')) {
      assert.ok(performance.now() - startedAt < abortGraceMs * 3, 'the process was asked to abort')
      await sleep(10)
    }
    assert.ok(performance.now() - startedAt >= abortGraceMs - 1, 'the check had the grace period to report')
    finished(run, undefined, 0)
    const report = await run.report
    await run.running.settle(0)
    run.running.close()
    assert.deepEqual(report.failure, { class: 'session_lost', message: `The browser was lost: ${lostLookReason}`, location: at })
    assert.deepEqual(recordedFailures(run), [])
  })

  test('a loss right after a plain read, which no check sent, asks the process to abort without waiting for an assertion', async () => {
    const run = await scriptedTest({ timeouts: { test: 10_000 } })
    run.process.deliver({ type: 'command', ...run.process.scope, id: 1, app: scriptedApp, command: { kind: 'observePage' }, timeoutMs: 500, location: at })
    await run.process.answer(1)
    const startedAt = performance.now()
    run.running.browserLost(lostLookReason)
    while (!sentTypes(run).includes('abort')) await sleep(5)
    assert.ok(performance.now() - startedAt < abortGraceMs / 2, 'no check was looking, so nothing was waited for')
    finished(run, undefined, 0)
    const report = await run.report
    await run.running.settle(0)
    run.running.close()
    assert.deepEqual(report.failure, { class: 'session_lost', message: `The browser was lost: ${lostLookReason}`, location: at })
  })

  test('a loss with nothing in flight and no check between looks names the place of the last command the test sent', async () => {
    const run = await scriptedTest({ timeouts: { test: 10_000 } })
    const typedAt: SourceLocation = { file: 'tests/a.retest.ts', line: 4, column: 3 }
    run.process.deliver({ type: 'command', ...run.process.scope, id: 1, app: scriptedApp, command: { kind: 'fill', locator: { by: 'testId', value: 'task-title' }, value: 'Draft' }, timeoutMs: 500, location: typedAt })
    await run.process.answer(1)
    run.running.browserLost(lostLookReason)
    while (!sentTypes(run).includes('abort')) await sleep(5)
    finished(run, undefined, 0)
    const report = await run.report
    await run.running.settle(0)
    run.running.close()
    assert.deepEqual(report.failure, { class: 'session_lost', message: `The browser was lost: ${lostLookReason}`, location: typedAt })
  })
})

describe('a browser lost while a check looks, in a run', async () => {
  const file = 'tests/lost.retest.ts'
  const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('a browser lost while a check looks', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})

test('a test after the browser is lost does not run', async ({ page }) => {
  await page.goto('/')
})
`
  let lossScheduled = false
  const { launch, browsers } = fakeLauncher({
    onCommand: (command) => {
      if (command.kind !== 'observe' || lossScheduled) return
      lossScheduled = true
      setTimeout(() => browsers[0]?.disconnect(lostLookReason), 20)
    },
  })
  const folder = newRunFolder()
  const result = await runFilesWith(
    {
      files: [file],
      rootDir: tempProject({ [file]: tests }),
      apps: { kind: 'browser', browserPath: '/fake/chromium', baseUrl: 'http://127.0.0.1:4173' },
      timeouts: { ...quickTimeouts, assertion: 5000, test: 10_000 },
      outputDir: folder,
      headless: true,
      workers: 1,
      signal: new AbortController().signal,
    },
    [],
    launch,
  )
  const { events } = readEvents(folder)
  const [lostTest, laterTest] = result.files.flatMap((each) => each.tests)

  test("the test ends as a lost session at the check's line, and the run names the failed check", () => {
    assert.equal(result.exitCode, 2)
    assert.deepEqual([lostTest?.status, lostTest?.failure?.class, lostTest?.failure?.location?.file, lostTest?.failure?.location?.line], ['error', 'session_lost', file, 5])
    const recorded = eventsOfType(events, 'assertion.failed').filter((event) => event.attemptId === lostTest?.attemptId)
    assert.equal(recorded.length, 1, 'one check is recorded as failed')
    const [check] = recorded
    assert.ok(check !== undefined)
    assert.deepEqual([check.origin, check.matcher, check.location?.line], ['parent', 'toHaveText', 5])
    assert.deepEqual(check.failure, lostTest?.failure, 'the check and the test say the same')
    const looked = eventsOfType(events.slice(0, events.indexOf(check)), 'observation').map((event) => event.observationId)
    assert.ok(check.observationId !== undefined && looked.includes(check.observationId), 'the record rests on a look the parent served before it')
    assert.deepEqual([laterTest?.status, laterTest?.failure?.class], ['not_run', 'session_lost'])
  })
})
