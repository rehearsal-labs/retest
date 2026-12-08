import type { HostEvaluation } from '../../src/protocol/evaluation.ts'
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { RunResult, TestResult } from '../../src/protocol/result.ts'
import type { RunRecord } from '../support/run-harness.ts'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { monotonicClock } from '../../src/protocol/deadline.ts'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { runResultSchema } from '../../src/protocol/result.ts'
import { eventsFile, resultFile, testId } from '../../src/protocol/run-folder.ts'
import { parse } from '../../src/protocol/schema.ts'
import { readEvents, readRunFolder, RunFolderReadError } from '../../src/store/read-run-folder.ts'
import { rebuildResult } from '../../src/store/rebuild-result.ts'
import { rebuildRecordedResult } from '../support/rebuild-recorded-result.ts'
import { RunStore } from '../../src/store/run-store.ts'
import { runProject, tempProject } from '../support/project.ts'
import { eventsOfType, runSupportFiles, supportFile, testNamed } from '../support/run-harness.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { writeRunFolder } from './cli-fixtures.ts'
import { failingRun, file, lateError, lateErrorRun, launchFailureRun, passingRun, resultOf, savesTask, showsCount, stamp } from './reporters-fixtures.ts'
import { hostCheckFailureRun, hostChecksPassRun, noError, notPlaced, offThanks, onThanks, orderPlaced } from './reporters-host-check-fixtures.ts'
import { variantProject, variantRun } from './reporters-variant-fixtures.ts'

describe('reading run folders and rebuilding results', () => {
  // The recorded runs name their root directory; no file of it is read.
  const root = '/work/tasks'
  const checkout = '/work/checkout'
  const workspace = tempFolder('store-read-run-folder-')

  function lines(events: RetestEvent[]): string {
    return events.map((event) => `${JSON.stringify(event)}\n`).join('')
  }

  function readError(action: () => unknown): RunFolderReadError {
    try {
      action()
    } catch (error) {
      assert.ok(error instanceof RunFolderReadError, String(error))
      return error
    }
    assert.fail('expected a RunFolderReadError')
  }

  function readErrorMessage(action: () => unknown): string {
    return readError(action).message
  }

  // Everything up to the moment the first test's check was still polling: a run killed mid-test.
  function killedMidTest(): RetestEvent[] {
    const events = failingRun(root)
    return events.slice(
      0,
      events.findIndex((event) => event.type === 'assertion.failed'),
    )
  }

  describe('readEvents', () => {
    test('reads every line of a whole file', () => {
      const events = passingRun(root)
      assert.deepEqual(readEvents(lines(events)), { ok: true, events })
      assert.deepEqual(readEvents(''), { ok: true, events: [] })
    })

    test('leaves out a last line cut off while it was written, and says which', () => {
      const events = passingRun(root)
      const text = `${lines(events.slice(0, 5))}${JSON.stringify(events[5]).slice(0, 40)}`
      assert.deepEqual(readEvents(text), { ok: true, events: events.slice(0, 5), tornLine: 6 })
    })

    test('accepts a whole last line without its line break', () => {
      const events = passingRun(root)
      assert.deepEqual(readEvents(lines(events).slice(0, -1)), { ok: true, events })
    })

    test('refuses a bad line anywhere but the end', () => {
      const events = passingRun(root)
      const text = `${lines(events.slice(0, 2))}{"cut\n${lines(events.slice(2))}`
      assert.deepEqual(readEvents(text), { ok: false, problem: 'line 3 is not valid JSON' })
      assert.deepEqual(readEvents(`${lines(events.slice(0, 1))}\n`), { ok: false, problem: 'line 2 is not valid JSON' })
    })

    test('refuses a line that is JSON but not a version 1 event, even the last', () => {
      const events = passingRun(root)
      const reading = readEvents(`${lines(events.slice(0, 2))}${JSON.stringify({ ...events[2], schemaVersion: 2 })}`)
      assert.equal(reading.ok, false)
      assert.match(
        reading.ok ? '' : reading.problem,
        /^line 3 is not a version 1 event: \$\.schemaVersion expected 1, received 2/,
      )
    })

    test('refuses events from two runs or out of order', () => {
      const events = passingRun(root)
      const other = stamp([{ type: 'navigation', testId: savesTask, attemptId: 'a', url: 'http://x/' }], 'run-2')
      const mixed = readEvents(lines([...events.slice(0, 2), ...other]))
      assert.deepEqual(mixed, { ok: false, problem: 'line 3 belongs to run run-2, not run-1' })
      const swapped = [events[0], events[2], events[1]].flatMap((event) => (event === undefined ? [] : [event]))
      assert.deepEqual(readEvents(lines(swapped)), {
        ok: false,
        problem: 'line 3 has sequence 1, which does not follow 2',
      })
    })
  })

  describe('rebuildResult', () => {
    test('a run killed mid-test is incomplete: the started test is an error, the next did not run', () => {
      const result = rebuildResult(killedMidTest())
      assert.ok(parse(runResultSchema, result).ok)
      assert.equal(result.complete, false)
      assert.equal(result.status, 'error')
      assert.equal(result.exitCode, 2)
      assert.deepEqual(result.counts, { passed: 0, failed: 0, error: 1, notRun: 1, inconclusive: 0 })
      const [saves, count] = result.files[0]?.tests ?? []
      assert.equal(saves?.testId, savesTask)
      assert.equal(saves?.status, 'error')
      assert.equal(saves?.attemptId, 'attempt-1')
      assert.deepEqual(saves?.failure, { class: 'interrupted', message: 'The run stopped before this test finished.' })
      assert.equal(count?.testId, showsCount)
      assert.equal(count?.status, 'not_run')
      assert.deepEqual(count?.failure, { class: 'interrupted', message: 'The run stopped before this test started.' })
      assert.deepEqual(result.browser, {
        product: 'Chrome',
        version: '140.0.7339.80',
        executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      })
      assert.deepEqual(result.failure, { class: 'interrupted', message: 'The run stopped before it finished.' })
    })

    test('a run that finished without result.json fails for that, keeping the failure it finished with', () => {
      assert.deepEqual(rebuildResult(passingRun(root)).failure, {
        class: 'reporting_failed',
        message: 'The run finished without writing result.json.',
      })
      assert.deepEqual(rebuildResult(launchFailureRun(root)).failure, {
        class: 'setup_failed',
        message: 'No browser at /opt/chromium. Pass the path to a Chromium or Chrome executable.',
        details: { also: 'reporting_failed: The run finished without writing result.json.' },
      })
    })

    test('never reports a completed pass, even when every test passed and the run finished', () => {
      const events = passingRun(root)
      const result = rebuildResult(events)
      assert.deepEqual([result.complete, result.status, result.exitCode], [false, 'error', 2])
      assert.deepEqual(result.counts, { passed: 2, failed: 0, error: 0, notRun: 0, inconclusive: 0 })
      assert.equal(result.startedAt, events[0]?.time)
      assert.equal(result.finishedAt, events.at(-1)?.time)
    })

    test('keeps finished tests as they finished, with their evidence', () => {
      const events = failingRun(root)
      const saves = rebuildResult(events.slice(0, -1)).files[0]?.tests[0]
      assert.equal(saves?.status, 'failed')
      assert.equal(saves?.failure?.class, 'check_failed')
      assert.deepEqual(saves?.evidence, [{ kind: 'screenshot', path: 'artifacts/saves-a-task-failure.png' }])
      assert.equal(saves?.assertionCount, 1)
    })

    test('a run cut off during a retry keeps the first attempt as it finished, and counts the retry', () => {
      const events = failingRun(root)
      const ended = events.findIndex((event) => event.type === 'test.finished')
      const started = events.find((event) => event.type === 'test.started')
      assert.ok(started?.type === 'test.started')
      const retry: RetestEvent[] = [
        { ...started, attemptId: 'attempt-2', retry: 1 },
        ...stamp([{ type: 'evidence.captured', testId: started.testId, attemptId: 'attempt-2', session: 'page', kind: 'screenshot', path: 'artifacts/retry.png', reason: 'failure' }]),
      ]
      const cut = [...events.slice(0, ended + 1), ...retry].map((event, sequence) => ({ ...event, sequence }))
      const saves = rebuildResult(cut).files[0]?.tests[0]
      assert.deepEqual(saves?.evidence, [{ kind: 'screenshot', path: 'artifacts/saves-a-task-failure.png' }])
      assert.deepEqual([saves?.attemptId, saves?.status, saves?.failure?.class, saves?.attempts], ['attempt-1', 'failed', 'check_failed', 2])
    })

    test('a file whose process failed keeps that failure, even when the run stopped before it finished', () => {
      const events = lateErrorRun(root)
      assert.deepEqual(rebuildResult(events).files[0]?.failure, lateError)
      const stopped = rebuildResult(events.slice(0, -1))
      assert.deepEqual(stopped.files[0]?.failure, lateError)
      assert.deepEqual(stopped.failure, { class: 'interrupted', message: 'The run stopped before it finished.' })
      assert.equal(rebuildResult(passingRun(root).slice(0, -1)).files[0]?.failure, undefined)
    })

    test('a file never collected is recorded as stopped before collection', () => {
      const [started] = passingRun(root)
      assert.ok(started !== undefined)
      const result = rebuildResult([started])
      assert.deepEqual(result.files, [
        {
          file,
          collection: 'failed',
          failure: { class: 'interrupted', message: 'The run stopped before this file was collected.' },
          tests: [],
        },
      ])
      assert.equal(result.browser, null)
    })

    test("lists the host checks a test's events recorded, in the order they ran", () => {
      assert.deepEqual(rebuildResult(hostCheckFailureRun(checkout)).files[0]?.tests[0]?.hostChecks, [
        { check: onThanks, app: 'web', status: 'failed', failure: offThanks },
        { check: orderPlaced, app: 'web', status: 'failed', failure: notPlaced },
        { check: noError, app: 'web', status: 'passed' },
      ])
      assert.equal(rebuildResult(passingRun(root)).files[0]?.tests[0]?.hostChecks, undefined)
    })

    test('a run cut off during the host checks never passes: a check with no ending is not listed', () => {
      const events = hostChecksPassRun(checkout)
      const cut = events.slice(0, events.findIndex((event) => event.type === 'host_check.passed') + 1)
      const result = rebuildResult(cut)
      assert.ok(parse(runResultSchema, result).ok)
      assert.deepEqual([result.complete, result.status, result.exitCode], [false, 'error', 2])
      const [placed] = result.files[0]?.tests ?? []
      assert.equal(placed?.status, 'error')
      assert.deepEqual(placed?.failure, { class: 'interrupted', message: 'The run stopped before this test finished.' })
      assert.deepEqual(placed?.hostChecks, [{ check: onThanks, app: 'web', status: 'passed' }])
    })

    test('needs the run.started event', () => {
      const events = passingRun(root).slice(1)
      assert.match(
        readErrorMessage(() => rebuildResult(events)),
        /events\.jsonl has no run\.started event/,
      )
    })

    test('lists each target once, though its tests ran in several browsers', () => {
      const events = variantRun(variantProject()).flatMap((event): RetestEvent[] => {
        if (event.type !== 'browser.started' || event.target?.name !== 'chromium') return [event]
        return [{ ...event, instances: 2 }, { ...event, instance: 2, pid: event.pid + 1 }]
      })
      const rebuilt = rebuildResult(events.slice(0, -1))
      assert.deepEqual(rebuilt.browsers?.map((browser) => [browser.app, browser.target?.name]), [
        ['web', 'chromium'],
        ['web', 'pixel'],
      ])
    })
  })

  describe('readRunFolder', () => {
    test('a finished run reads from result.json, with its events', () => {
      const events = failingRun(root)
      const folder = writeRunFolder(workspace, 'finished', { events, result: resultOf(events) })
      assert.deepEqual(readRunFolder(folder, 'finished'), {
        source: 'result.json',
        result: resultOf(events),
        events,
        warnings: [],
      })
    })

    // A host reads the folder it chose, and names it no other way.
    test('messages name the folder as given, unless the caller shows it otherwise', () => {
      const missing = join(workspace, 'not-there')
      assert.equal(readErrorMessage(() => readRunFolder(missing)), `No run folder at ${missing}.`)
      assert.equal(readErrorMessage(() => readRunFolder(missing, 'runs/not-there')), 'No run folder at runs/not-there.')
      const error = readError(() => readRunFolder(missing))
      assert.equal(error.name, 'RunFolderReadError')
      assert.ok(error instanceof Error)
    })

    test('a file that is there but cannot be read makes the folder unreadable, and keeps the cause', () => {
      const folder = join(workspace, 'result-is-a-folder')
      mkdirSync(join(folder, resultFile), { recursive: true })
      writeFileSync(join(folder, eventsFile), lines(passingRun(root)))
      const error = readError(() => readRunFolder(folder))
      assert.ok(error.message.startsWith(`${join(folder, resultFile)} could not be read: `), error.message)
      assert.ok(error.cause instanceof Error)
    })

    test('a run without result.json is rebuilt from its events and says so', () => {
      const events = killedMidTest()
      const folder = writeRunFolder(workspace, 'killed', { events, tail: '{"schemaVersion":1,"ty' })
      const read = readRunFolder(folder, 'killed')
      assert.equal(read.source, 'events.jsonl')
      assert.equal(read.result.complete, false)
      assert.deepEqual(read.warnings, [
        `result.json is missing, so the run did not finish. This result is rebuilt from ${events.length} events and marked incomplete.`,
        `events.jsonl ends in a line cut off while it was written (line ${events.length + 1}); it was left out.`,
      ])
    })

    test('a result without usable events still reads, with a warning', () => {
      const events = failingRun(root)
      const result = resultOf(events)
      const missing = readRunFolder(writeRunFolder(workspace, 'no-events', { result }), 'no-events')
      assert.deepEqual(missing.warnings, ['events.jsonl is missing, so steps and check details are not shown.'])
      const broken = readRunFolder(
        writeRunFolder(workspace, 'broken-events', { result, events: [], tail: 'x\ny' }),
        'broken-events',
      )
      assert.deepEqual(broken.events, [])
      assert.match(broken.warnings[0] ?? '', /^events\.jsonl cannot be read \(line 1 is not valid JSON\)/)
      const otherRun = passingRun(root).map((event) => ({ ...event, runId: 'run-9' }))
      const foreign = readRunFolder(writeRunFolder(workspace, 'foreign', { result, events: otherRun }), 'foreign')
      assert.deepEqual(foreign.events, [])
      assert.match(foreign.warnings[0] ?? '', /belongs to run run-9, not run-1/)
    })

    test('refuses what is not a readable run folder', () => {
      assert.equal(
        readErrorMessage(() => readRunFolder(join(workspace, 'nowhere'), 'nowhere')),
        'No run folder at nowhere.',
      )
      writeFileSync(join(workspace, 'plain-file'), '')
      assert.equal(
        readErrorMessage(() => readRunFolder(join(workspace, 'plain-file'), 'plain-file')),
        'plain-file is a file, not a run folder.',
      )
      mkdirSync(join(workspace, 'empty'))
      assert.match(
        readErrorMessage(() => readRunFolder(join(workspace, 'empty'), 'empty')),
        /has neither result\.json nor events\.jsonl/,
      )
      const noEvents = writeRunFolder(workspace, 'nothing', { events: [] })
      assert.match(
        readErrorMessage(() => readRunFolder(noEvents, 'nothing')),
        /has no result\.json and no events: the run stopped before it recorded anything\./,
      )
      const tornOnly = writeRunFolder(workspace, 'torn-only', { tail: '{"schem' })
      assert.match(
        readErrorMessage(() => readRunFolder(tornOnly, 'torn-only')),
        /no events/,
      )
      const badEvents = writeRunFolder(workspace, 'bad-events', { events: passingRun(root), tail: '' })
      writeFileSync(join(badEvents, 'events.jsonl'), 'nonsense\n')
      assert.equal(
        readErrorMessage(() => readRunFolder(badEvents, 'bad-events')),
        'events.jsonl cannot be read: line 1 is not valid JSON.',
      )
    })

    test('refuses a result.json that is not JSON or not a version 1 result', () => {
      const notJson = writeRunFolder(workspace, 'not-json', { result: '{"schemaVersion":' })
      assert.equal(
        readErrorMessage(() => readRunFolder(notJson, 'not-json')),
        'result.json is not valid JSON.',
      )
      const events = passingRun(root)
      const wrong = writeRunFolder(workspace, 'wrong', {
        result: JSON.stringify({ ...resultOf(events), exitCode: 7, extra: true }),
      })
      assert.match(
        readErrorMessage(() => readRunFolder(wrong, 'wrong')),
        /^result\.json does not match the version 1 result: \$\.exitCode expected 0 or 1 or 2 or 130 or 143, received 7; \$\.extra unknown key\.$/,
      )
    })
  })
})

// Every host check and host AI check a result lists as not run is in the events too, so the result rebuilt from the
// events equals result.json field for field: after a body that failed, for a skipped test, and for a test that never ran.
describe('a result rebuilt from the events lists the checks that never ran', () => {
  const fakeJudge = fileURLToPath(new URL('../support/fake-evaluator.ts', import.meta.url))
  const keyVariable = 'RETEST_UNIT_NOT_RUN_JUDGE_KEY'

  before(() => {
    process.env[keyVariable] = 'sk-unit-not-run-4b1e'
  })
  after(() => {
    delete process.env[keyVariable]
  })

  const config = `import { chromium, defineConfig, env } from '@rehearsal-labs/retest'
export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }) },
  evaluation: {
    judges: { fake: { adapter: ${JSON.stringify(fakeJudge)}, credentials: { apiKey: env('${keyVariable}') }, options: { tag: 'not-run' }, accepts: ['text'] } },
    defaultJudge: 'fake',
  },
})
`
  const testFile = 'tests/a.retest.ts'
  const source = `import { expect, test } from '@rehearsal-labs/retest'
test.only('runs', async () => {
  expect(1).toBe(1)
})
test('left out', async () => {
  expect(1).toBe(1)
})
test.skip('skipped by the test', async () => {
  expect(1).toBe(1)
})
`
  const check: HostEvaluation = { id: 'banner-saved', criteria: { pass: 'The banner says the task was saved.' }, evidence: { text: 'Saved' } }

  function equalRebuild(record: RunRecord): void {
    assert.ok(record.written !== undefined, 'result.json was written')
    assert.deepEqual(rebuildRecordedResult(record.events), record.written)
  }

  test('a body that failed leaves its host check not run, as result.json lists it', async () => {
    const failsItself = testId(supportFile('host-checks.retest.ts'), 'fails itself')
    const record = await runSupportFiles(['host-checks.retest.ts'], { hostChecks: { [failsItself]: [{ kind: 'text', text: 'Save' }] } })
    assert.deepEqual(record.written?.files[0]?.tests.find((each) => each.name === 'fails itself')?.hostChecks?.map((each) => each.status), ['not_run'])
    const finished = eventsOfType(record.events, 'test.finished').find((event) => event.testId === failsItself)
    assert.deepEqual(finished?.hostChecksNotRun?.map((each) => [each.app, each.check.kind]), [['page', 'text']])
    equalRebuild(record)
  })

  test('a skipped test lists its host check and host AI check as not run, in the events as in result.json', async () => {
    const skipped = testId(testFile, 'skipped by the test')
    const record = await runProject(tempProject({ 'retest.config.ts': config, [testFile]: source.replace('test.only', 'test') }), {
      files: [testFile],
      hostChecks: { [skipped]: [{ kind: 'text', text: 'Saved', app: 'web' }] },
      hostEvaluations: { [skipped]: [check] },
    })
    const result = testNamed(record.result, 'skipped by the test')
    assert.deepEqual([result.status, result.hostChecks?.map((each) => each.status), result.evaluations?.map((each) => each.verdict)], ['skipped', ['not_run'], ['not_run']])
    assert.deepEqual(eventsOfType(record.events, 'evaluation.finished').map((event) => [event.testId, event.evaluation.checkId, event.evaluation.verdict]), [[skipped, 'banner-saved', 'not_run']])
    equalRebuild(record)
  })

  test('a test that never ran lists its host check and host AI check as not run, in the events as in result.json', async () => {
    const leftOut = testId(testFile, 'left out')
    const record = await runProject(tempProject({ 'retest.config.ts': config, [testFile]: source }), {
      files: [testFile],
      forbidOnly: 'CI is set.',
      hostChecks: { [leftOut]: [{ kind: 'text', text: 'Saved', app: 'web' }] },
      hostEvaluations: { [leftOut]: [check] },
    })
    const result = testNamed(record.result, 'left out')
    assert.deepEqual([result.status, result.hostChecks?.map((each) => each.status), result.evaluations?.map((each) => each.verdict)], ['not_run', ['not_run'], ['not_run']])
    equalRebuild(record)
  })

  test('the new field is validated on read: a not-run entry without its app is refused', () => {
    const event = { schemaVersion: 1, runId: 'run', sequence: 1, time: new Date().toISOString(), elapsedMs: 1, origin: 'parent', type: 'test.finished', testId: 't', attemptId: 'a', status: 'skipped', durationMs: 0, assertionCount: 0, hostChecksNotRun: [{ check: { kind: 'text', text: 'Saved' } }] }
    assert.equal(parse(retestEventSchema, event).ok, false)
    assert.equal(parse(retestEventSchema, { ...event, hostChecksNotRun: [{ check: { kind: 'text', text: 'Saved' }, app: 'web' }] }).ok, true)
  })
})

// A result rebuilt from the events of a finished run equals result.json test for test, now that screenshots, actions,
// navigations, assertions and AI check evidence carry the record identity. Every field is compared, not a chosen few.
describe('run clock and full rebuild identity', () => {
  function tests(result: RunResult): TestResult[] {
    return result.files.flatMap((each) => each.tests)
  }

  // Where each event of an attempt sits on the run's clock, to place a screenshot between them.
  function attemptSpan(events: readonly RetestEvent[], attemptId: string): { from: number; to: number } {
    const own = events.filter((event) => 'attemptId' in event && event.attemptId === attemptId)
    const from = own.find((event) => event.type === 'test.started')?.elapsedMs
    const to = own.find((event) => event.type === 'test.finished')?.elapsedMs
    assert.ok(from !== undefined && to !== undefined, `attempt ${attemptId} started and finished`)
    return { from, to }
  }

  describe('the run store keeps the run’s clock, as its events count it', () => {
    // An event stamped on a clock that started at `startedAt`, as the event log stamps one.
    function stampedAt(startedAt: number): RetestEvent {
      const elapsedMs = Math.round(monotonicClock() - startedAt)
      return { schemaVersion: 1, runId: 'run-1', sequence: 0, time: new Date().toISOString(), elapsedMs, origin: 'parent', type: 'run.narrowed', only: [], kept: 0, collected: 0 }
    }

    function busy(milliseconds: number): void {
      const end = monotonicClock() + milliseconds
      while (monotonicClock() < end) {
        // Holds the thread, as a slow write between stamping an event and writing it would.
      }
    }

    test('it knows no time before the first event, then agrees with the events to about a millisecond and never goes back', () => {
      const store = RunStore.create(join(tempFolder('run-clock-'), 'run'))
      const startedAt = monotonicClock() - 5000
      assert.equal(store.elapsedMs(), undefined)
      const before = monotonicClock()
      store.appendEvent(stampedAt(startedAt))
      const read = store.elapsedMs()
      const counted = Math.round(monotonicClock() - startedAt)
      // Rounding gives a millisecond; whatever this thread waited between the stamp and the reading adds to it.
      const slack = 1 + Math.ceil(monotonicClock() - before)
      assert.ok(read !== undefined && Math.abs(read - counted) <= slack, `${read} against ${counted}, within ${slack}`)
      busy(5)
      const later = store.elapsedMs()
      assert.ok(later !== undefined && later >= read)
      store.close()
    })

    test('an event written late does not set the clock behind; the next prompt one corrects it', () => {
      const store = RunStore.create(join(tempFolder('run-clock-'), 'run'))
      const startedAt = monotonicClock() - 1000
      const late = stampedAt(startedAt)
      busy(30)
      store.appendEvent(late)
      const lagging = store.elapsedMs()
      const before = monotonicClock()
      store.appendEvent(stampedAt(startedAt))
      const read = store.elapsedMs()
      const counted = Math.round(monotonicClock() - startedAt)
      const slack = 1 + Math.ceil(monotonicClock() - before)
      assert.ok(lagging !== undefined && counted - lagging >= 25, `the late event alone places the clock behind: ${lagging} against ${counted}`)
      assert.ok(read !== undefined && Math.abs(read - counted) <= slack, `${read} against ${counted}, within ${slack}`)
      store.close()
    })
  })

  describe('a failure screenshot’s identity survives the rebuild', async () => {
    const record = await runSupportFiles(['failing.retest.ts'])
    const failed = tests(record.result).find((result) => result.name === 'shows the wrong text')

    test('result.json names what took it and when on the run’s clock, between its attempt’s start and end', () => {
      assert.ok(failed)
      const [screenshot] = failed.evidence
      assert.ok(screenshot)
      assert.equal(screenshot.source, 'chromium')
      assert.equal(screenshot.sessionId, `${failed.attemptId}:page`)
      const span = attemptSpan(record.events, failed.attemptId)
      assert.ok(screenshot.capturedElapsedMs !== undefined && screenshot.capturedElapsedMs >= span.from && screenshot.capturedElapsedMs <= span.to, `${screenshot.capturedElapsedMs} lies within ${span.from} to ${span.to}`)
      const [captured] = eventsOfType(record.events, 'evidence.captured')
      assert.ok(captured && captured.capturedElapsedMs !== undefined)
      assert.ok(captured.capturedElapsedMs <= captured.elapsedMs, 'it was captured before its event was written')
    })

    test('the rebuilt result equals result.json for every test, every field', () => {
      assert.deepEqual(rebuildResult(record.events).files, record.result.files)
      assert.deepEqual(record.written?.files, record.result.files)
    })

    test('the actions, navigations and assertions of the attempt name its session', () => {
      assert.ok(failed)
      const sessionId = `${failed.attemptId}:page`
      const own = record.events.filter((event) => 'attemptId' in event && event.attemptId === failed.attemptId)
      for (const event of own) {
        if (event.type === 'action.completed' || event.type === 'action.failed' || event.type === 'navigation' || event.type === 'evidence.captured') assert.equal(event.sessionId, sessionId, event.type)
        if ((event.type === 'assertion.passed' || event.type === 'assertion.failed') && event.locator !== undefined) assert.equal(event.sessionId, sessionId, event.type)
      }
      assert.ok(own.some((event) => event.type === 'assertion.failed' && event.sessionId === sessionId))
    })
  })

  describe('in a run from a config, each app’s screenshot and its looks rebuild to result.json', async () => {
    const config = `import { chromium, defineConfig } from '@rehearsal-labs/retest'

export default defineConfig({
  apps: { owner: chromium({ baseUrl: 'http://127.0.0.1:4173' }), member: chromium({ baseUrl: 'http://127.0.0.1:4173' }) },
})
`
    const shared = `import { expect, test } from '@rehearsal-labs/retest'

test('shares a task', { apps: ['owner', 'member'] }, async ({ owner, member }) => {
  await member.goto('/')
  await expect(member.getByTestId('save-task')).toBeVisible()
  await expect(owner.getByTestId('hidden-note')).toBeVisible()
})
`
    const record = await runProject(tempProject({ 'retest.config.ts': config, 'tests/shared.retest.ts': shared }), { files: ['tests/shared.retest.ts'] })

    test('each screenshot names its app, session, source and run-clock time, and the rebuild equals result.json', () => {
      const [result] = tests(record.result)
      assert.ok(result)
      assert.deepEqual(
        result.evidence.map(({ app, sessionId, source }) => [app, sessionId, source]),
        [
          ['owner', `${result.attemptId}:owner`, 'chromium'],
          ['member', `${result.attemptId}:member`, 'chromium'],
        ],
      )
      assert.ok(result.evidence.every((each) => typeof each.capturedElapsedMs === 'number'))
      assert.deepEqual(rebuildResult(record.events).files, record.result.files)
    })

    test('a passed look names the session that served it, and a failed one the session of its app', () => {
      const passed = eventsOfType(record.events, 'assertion.passed')
      const failed = eventsOfType(record.events, 'assertion.failed')
      const served = new Set(eventsOfType(record.events, 'observation').map((event) => `${event.observationId} ${event.sessionId}`))
      assert.deepEqual(passed.map((event) => [event.session, event.sessionId]), [['member', `${passed[0]?.attemptId}:member`]])
      for (const event of passed) assert.ok(served.has(`${event.observationId} ${event.sessionId}`), 'the look it names was served in that session')
      assert.deepEqual(failed.map((event) => [event.session, event.sessionId]), [['owner', `${failed[0]?.attemptId}:owner`]])
    })
  })
})
