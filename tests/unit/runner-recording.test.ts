import type { CaptureStart, CaptureStats, FrameSource, StartCapture } from '../../src/media/capture.ts'
import type { ChildEvent, RetestEvent } from '../../src/protocol/events.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { TestResult } from '../../src/protocol/result.ts'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { describe, test } from 'node:test'
import { expect } from '../../src/index.ts'
import { CaptureSuspension, ScreenshotLoopSource } from '../../src/media/capture.ts'
import { formatSessionId } from '../../src/protocol/evidence.ts'
import { truncateText } from '../../src/protocol/failures.ts'
import { BrowserPool } from '../../src/runner/browser-pool.ts'
import { ownStartTime } from '../../src/runner/media-leftovers.ts'
import { ServedObservations } from '../../src/runner/observations.ts'
import { PolicedSource } from '../../src/runner/policed-source.ts'
import { readArtifactFile } from '../../src/store/artifacts.ts'
import { readRunFolder } from '../../src/store/read-run-folder.ts'
import { rebuildResult } from '../../src/store/rebuild-result.ts'
import { rebuildRecordedResult } from '../support/rebuild-recorded-result.ts'
import { inProcessRun } from '../support/api/in-process-run.ts'
import { fakeLauncher } from '../support/fake-browser.ts'
import { observationOf } from '../support/observation.ts'
import { runProject, tempProject } from '../support/project.ts'
import { eventsOfType, newRunFolder, quickTimeouts, runSupportFiles, testNamed } from '../support/run-harness.ts'
import { scriptedApp, scriptedTest } from '../support/scripted-process.ts'
import { unpinnedMedia } from '../support/unpinned-host.ts'
import { endedPid } from './native-fake-tools.ts'
import { fakeMediaStarter, readingFields, recordProject } from './runner-recording-fakes.ts'

describe('recording in a run', () => {
  const tests = `import { expect, secret, test } from '@rehearsal-labs/retest'

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('saves a task', async ({ page }) => {
  await page.goto('/')
  await pause(120)
  await page.getByTestId('task-title').fill('Release checklist')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})

test('shows the wrong task', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill('Draft')
  await page.getByTestId('save-task').click()
  await pause(120)
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})

test('types a secret and fails', async ({ page }) => {
  await page.goto('/login')
  await pause(120)
  await page.getByTestId('task-title').fill(secret('password'))
  await pause(120)
  await expect(page.getByTestId('saved-task')).toHaveText('Signed in')
})
`

  const signIn = `import { expect, secret, test } from '@rehearsal-labs/retest'

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('signs in and goes on', async ({ page }) => {
  await page.goto('/login')
  await pause(150)
  await page.getByTestId('task-title').fill(secret('password'))
  await pause(150)
  await page.getByTestId('tasks-link').click()
  await pause(150)
  await expect(page.getByTestId('save-task')).toBeVisible()
})
`

  function config(block = ''): string {
    return `import { chromium, defineConfig } from '@rehearsal-labs/retest'

export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }) },
  secrets: { password: () => 'hunter2-7391-secret' },
  secretOrigins: { password: ['http://127.0.0.1:4173'] },
  ${block}
})
`
  }

  const newTypes = new Set(['recording.started', 'recording.finished', 'media.started', 'media.failed', 'media.lost', 'media.closed', 'media.leftovers', 'capture.withheld', 'capture.resumed', 'capture.masked_entry', 'artifact.removed', 'artifact.removal_failed'])

  function named(entries: readonly TestResult[], name: string): TestResult {
    const found = entries.find((each) => each.name === name)
    assert.ok(found, `a test named ${name}`)
    return found
  }

  function allTests(result: { files: { tests: TestResult[] }[] }): TestResult[] {
    return result.files.flatMap((file) => file.tests)
  }

  // What an event says, without what changes from one run to the next.
  function shape(event: RetestEvent): string {
    const { type } = event
    // A look's wait is how long the page took to change, which differs from one run to the next.
    const keys = Object.keys(event).filter((key) => !['sequence', 'time', 'elapsedMs', 'runId', 'attemptId', 'durationMs', 'pid', 'waitedMs'].includes(key)).sort()
    return `${type}:${keys.join(',')}`
  }

  describe('a run that records nothing', async () => {
    const plain = tempProject({ 'retest.config.ts': config(), 'tests/tasks.retest.ts': tests })
    const off = tempProject({ 'retest.config.ts': config('recording: { record: false },'), 'tests/tasks.retest.ts': tests })
    const media = fakeMediaStarter()
    const before = await recordProject(plain, { files: ['tests/tasks.retest.ts'], startMedia: media.start })
    const after = await recordProject(off, { files: ['tests/tasks.retest.ts'], startMedia: media.start })

    test('starts no media or recording while secret withholding policy stays active', () => {
      assert.equal(media.started.length, 0)
      for (const run of [before, after]) {
        assert.deepEqual(run.events.filter((event) => newTypes.has(event.type)).map((event) => event.type), ['capture.withheld', 'capture.resumed'])
        assert.ok(eventsOfType(run.events, 'test.finished').every((event) => event.evidenceStatus === undefined))
        assert.equal(eventsOfType(run.events, 'run.finished')[0]?.evidenceStatus, undefined)
        assert.equal(run.result.evidenceStatus, undefined)
        assert.ok(allTests(run.result).every((each) => each.recordings === undefined && each.evidenceStatus === undefined))
        for (const page of run.browsers.flatMap((browser) => browser.framed)) assert.equal(page.sources.length, 0, 'no frame source was asked for')
      }
    })

    test('runs as a run without the block does: the same events in the same order, the same outcomes and exit code', () => {
      // A failing check looks again until its time runs out, so how many looks it took differs between two runs; each run
      // of the same event in a row counts once.
      const collapsed = (events: readonly RetestEvent[]): string[] => events.map(shape).filter((each, index, all) => index === 0 || all[index - 1] !== each)
      assert.deepEqual(collapsed(after.events), collapsed(before.events))
      assert.deepEqual(allTests(after.result).map((each) => [each.name, each.status, each.failure?.class]), allTests(before.result).map((each) => [each.name, each.status, each.failure?.class]))
      assert.equal(after.result.exitCode, before.result.exitCode)
      assert.equal(before.result.exitCode, 1)
    })

    test('withholds a secret failure screenshot through the withheld stretch with recording off', () => {
      for (const run of [before, after]) {
        const secretTest = named(allTests(run.result), 'types a secret and fails')
        assert.equal(secretTest.status, 'failed')
        assert.equal(secretTest.evidence.length, 0)
        assert.equal(eventsOfType(run.events, 'evidence.captured').filter((event) => event.attemptId === secretTest.attemptId).length, 0)
        const refused = eventsOfType(run.events, 'evidence.failed').filter((event) => event.attemptId === secretTest.attemptId)
        assert.equal(refused.length, 1)
        assert.equal(refused[0]?.reason, 'failure')
        assert.equal(refused[0]?.withheld, 'secret_entry')
        const withheld = eventsOfType(run.events, 'capture.withheld').filter((event) => event.attemptId === secretTest.attemptId)
        const resumed = eventsOfType(run.events, 'capture.resumed').filter((event) => event.attemptId === secretTest.attemptId)
        assert.equal(withheld.length, 1)
        assert.equal(resumed.length, 1)
        assert.ok(withheld[0] && refused[0] && resumed[0] && withheld[0].sequence < refused[0].sequence && refused[0].sequence < resumed[0].sequence)
      }
    })
  })

  describe('a run that records', { skip: unpinnedMedia }, async () => {
    const root = tempProject({ 'retest.config.ts': config('recording: { record: true, size: { width: 800, height: 600 }, fps: 10 },'), 'tests/tasks.retest.ts': tests })
    const media = fakeMediaStarter()
    const run = await recordProject(root, { files: ['tests/tasks.retest.ts'], startMedia: media.start })
    const results = allTests(run.result)

    test('starts one media process for the run, and closes it', () => {
      assert.equal(media.started.length, 1)
      assert.equal(media.started[0]?.closes, 1)
      assert.equal(eventsOfType(run.events, 'media.started').length, 1)
      const closed = eventsOfType(run.events, 'media.closed')
      assert.equal(closed.length, 1)
      const finished = eventsOfType(run.events, 'run.finished')[0]
      assert.ok(finished !== undefined && closed[0] !== undefined && closed[0].sequence < finished.sequence, 'the media process closed before the run reported')
    })

    test('records each app session once, with the run, attempt, test, app and session identity', () => {
      const recordings = media.started[0]?.recordings ?? []
      assert.equal(recordings.length, results.length)
      for (const result of results) {
        const recording = recordings.find((each) => each.start.identity.attemptId === result.attemptId)
        assert.ok(recording !== undefined, result.name)
        assert.deepEqual(recording.start.identity, { runId: run.result.runId, attemptId: result.attemptId, testId: result.testId, app: 'web', sessionId: formatSessionId(result.attemptId, 'web') })
        assert.deepEqual({ width: recording.start.width, height: recording.start.height, fps: recording.start.fps }, { width: 800, height: 600, fps: 10 })
        assert.ok(recording.start.output.includes(`${sep}artifacts${sep}${result.attemptId}${sep}`), recording.start.output)
      }
      assert.equal(new Set(recordings.map((each) => each.start.output)).size, recordings.length, 'no two attempts share an output')
    })

    test("starts each recording before the session's first action, and finishes it before the attempt's end", () => {
      for (const result of results) {
        const own = run.events.filter((event) => 'attemptId' in event && event.attemptId === result.attemptId)
        const started = own.findIndex((event) => event.type === 'recording.started')
        const firstAction = own.findIndex((event) => event.type === 'action.completed' || event.type === 'action.failed')
        const finished = own.findIndex((event) => event.type === 'recording.finished')
        const ended = own.findIndex((event) => event.type === 'test.finished')
        assert.ok(started >= 0 && firstAction > started, `${result.name}: recording.started at ${started}, first action at ${firstAction}`)
        assert.ok(finished > firstAction && finished < ended, `${result.name}: recording.finished at ${finished}, test.finished at ${ended}`)
      }
    })

    test('keeps evidence apart from the outcome: a failed test has complete evidence and keeps its failure', () => {
      const passed = named(results, 'saves a task')
      const failed = named(results, 'shows the wrong task')
      assert.equal(passed.status, 'passed')
      assert.equal(failed.status, 'failed')
      assert.equal(failed.failure?.class, 'check_failed')
      for (const result of [passed, failed]) {
        assert.deepEqual(result.evidenceStatus, { state: 'complete' })
        assert.equal(result.recordings?.length, 1)
        assert.equal(result.recordings?.[0]?.status, 'complete')
        assert.match(result.recordings?.[0]?.path ?? '', new RegExp(`^artifacts/${result.attemptId}/web-[a-z0-9-]+/recording-1\\.mp4$`))
      }
      assert.equal(run.result.exitCode, 1)
    })

    test("a recording lays the run's events over its video from the events alone", () => {
      const passed = named(results, 'saves a task')
      const record = passed.recordings?.[0]
      assert.ok(record?.clock !== undefined)
      const own = run.events.filter((event) => 'attemptId' in event && event.attemptId === passed.attemptId)
      const actions = own.filter((event) => event.type === 'action.completed')
      assert.ok(actions.length >= 3)
      for (const action of actions) {
        const videoUs = action.elapsedMs * 1000 - record.clock.videoZeroUs
        assert.ok(videoUs >= -1000 && videoUs <= record.clock.durationUs + 1000, `${action.command} at ${videoUs} µs of ${record.clock.durationUs}`)
      }
    })

    test('the secret fill withheld the session, and the failure screenshot that would have shown it', () => {
      const secretTest = named(results, 'types a secret and fails')
      assert.equal(secretTest.status, 'failed')
      assert.equal(secretTest.evidence.length, 0)
      const withheld = eventsOfType(run.events, 'evidence.failed').find((event) => event.attemptId === secretTest.attemptId)
      assert.equal(withheld?.withheld, 'secret_entry')
      assert.equal(secretTest.evidenceStatus?.state, 'partial')
      assert.deepEqual(secretTest.evidenceStatus?.gaps?.map((gap) => gap.code).sort(), ['pixels_withheld', 'screenshot_withheld'])
      const stretch = eventsOfType(run.events, 'capture.withheld').find((event) => event.attemptId === secretTest.attemptId)
      assert.ok(stretch !== undefined)
      assert.equal(stretch.secret, 'password')
      const recording = media.started[0]?.recordings.find((each) => each.start.identity.attemptId === secretTest.attemptId)
      assert.ok(recording !== undefined)
      assert.ok(recording.frames.every((frame) => frame.timestampUs < stretch.fromUs), 'no frame from the stretch on reached the media process')
      assert.ok(recording.gaps.some((gap) => gap.reason === 'pixels_withheld' && gap.fromUs <= stretch.fromUs), JSON.stringify(recording.gaps))
    })

    test('an unfinished recorded run rebuilds with unavailable evidence on its test and run', () => {
      const start = run.events.findIndex((event) => event.type === 'recording.started')
      assert.ok(start > 0)
      const rebuilt = rebuildResult(run.events.slice(0, start + 1))
      assert.equal(allTests(rebuilt)[0]?.evidenceStatus?.state, 'unavailable')
      assert.equal(rebuilt.evidenceStatus?.state, 'unavailable')
    })

    test('a failed retention unlink does not claim that a recording was removed', () => {
      const event = eventsOfType(run.events, 'recording.finished')[0]
      assert.ok(event?.recording.path)
      const scope = { schemaVersion: event.schemaVersion, runId: event.runId, sequence: event.sequence, time: event.time, elapsedMs: event.elapsedMs, origin: event.origin, ...(event.session === undefined ? {} : { session: event.session }), testId: event.testId, attemptId: event.attemptId, sessionId: event.sessionId }
      const removed = { ...scope, type: 'artifact.removed' as const, path: event.recording.path, kind: 'recording' as const, reason: 'passed_attempt_recording' as const, moment: 'attempt_finished' as const, bytes: 5 }
      const refused = { ...scope, type: 'artifact.removal_failed' as const, path: removed.path, kind: removed.kind, moment: removed.moment, reason: removed.reason, message: 'The file was replaced before unlink.' }
      const rebuilt = rebuildResult([...run.events, removed, refused])
      assert.equal(allTests(rebuilt).find((each) => each.attemptId === event.attemptId)?.recordings?.[0]?.removed, undefined)
    })

    test('the run says its evidence, and a result rebuilt from the events equals result.json', () => {
      assert.deepEqual(run.result.evidenceStatus, { state: 'partial', attempts: { complete: 2, partial: 1, unavailable: 0, notRequested: 0 } })
      assert.deepEqual(rebuildRecordedResult(run.events), run.written)
    })
  })

  describe('a secret typed, then a page that opens another document', { skip: unpinnedMedia }, async () => {
    const root = tempProject({ 'retest.config.ts': config('recording: { record: true },'), 'tests/sign-in.retest.ts': signIn })
    const media = fakeMediaStarter()
    const run = await recordProject(root, { files: ['tests/sign-in.retest.ts'], startMedia: media.start, fake: readingFields })
    const [result] = allTests(run.result)

    test('withholds from before the first key until the field is gone with its document and a look at the page finds no field holding the secret, then starts the capture afresh and keeps its frames', () => {
      assert.equal(result?.status, 'passed', result?.failure?.message)
      const withheld = eventsOfType(run.events, 'capture.withheld')[0]
      const resumed = eventsOfType(run.events, 'capture.resumed')[0]
      assert.ok(withheld !== undefined && resumed !== undefined)
      assert.equal(resumed.endedBy, 'field_gone')

      const recording = media.started[0]?.recordings[0]
      assert.ok(recording !== undefined)
      const inside = recording.frames.filter((frame) => frame.timestampUs >= withheld.fromUs && frame.timestampUs <= resumed.untilUs)
      assert.deepEqual(inside, [], 'no frame of the stretch is in the recording')
      assert.ok(recording.frames.some((frame) => frame.timestampUs > resumed.untilUs), 'frames after the stretch are kept')
      const page = run.browsers[0]?.framed[0]
      assert.ok((page?.sources.length ?? 0) >= 2, 'the capture was started again after the stretch')
      const gap = recording.gaps.find((each) => each.reason === 'pixels_withheld')
      assert.ok(gap !== undefined && gap.fromUs <= withheld.fromUs && gap.toUs >= resumed.untilUs, JSON.stringify({ gap, withheld, resumed }))
    })

    test('the recording is partial with the withheld stretch named, and the test keeps its pass', () => {
      const record = result?.recordings?.[0]
      assert.equal(record?.status, 'partial')
      assert.deepEqual(record?.gaps.map((gap) => gap.code), ['pixels_withheld'])
      assert.ok((record?.withheld?.stretches ?? 0) >= 1)
      assert.equal(run.result.exitCode, 0)
      assert.deepEqual(rebuildRecordedResult(run.events), run.written)
    })
  })

  describe('a secret typed on a page that cannot read its fields, then another document', { skip: unpinnedMedia }, async () => {
    const root = tempProject({ 'retest.config.ts': config('recording: { record: true },'), 'tests/sign-in.retest.ts': signIn })
    const media = fakeMediaStarter()
    const run = await recordProject(root, { files: ['tests/sign-in.retest.ts'], startMedia: media.start })
    const [result] = allTests(run.result)

    test('keeps every frame withheld until the session ends, since another document is no proof the secret left the screen', () => {
      assert.equal(result?.status, 'passed', result?.failure?.message)
      const withheld = eventsOfType(run.events, 'capture.withheld')
      const resumed = eventsOfType(run.events, 'capture.resumed')
      assert.equal(withheld.length, 1)
      assert.deepEqual(resumed.map((event) => event.endedBy), ['session_ended'])
      const recording = media.started[0]?.recordings[0]
      assert.ok(recording !== undefined && withheld[0] !== undefined)
      const from = withheld[0].fromUs
      assert.deepEqual(recording.frames.filter((frame) => frame.timestampUs >= from), [], 'no frame from the first key on is in the recording')
    })
  })

  describe('a run whose media process cannot start', async () => {
    const root = tempProject({ 'retest.config.ts': config('recording: { record: true },'), 'tests/tasks.retest.ts': tests })
    const missing = await recordProject(root, { files: ['tests/tasks.retest.ts'], startMedia: fakeMediaStarter({ refuse: 'spawn ENOENT' }).start })
    const required = tempProject({ 'retest.config.ts': config('recording: { record: true, required: true },'), 'tests/tasks.retest.ts': tests })
    const strict = await recordProject(required, { files: ['tests/tasks.retest.ts'], media: { executable: '/missing/retest-media' }, startMedia: fakeMediaStarter({ refuse: 'spawn /missing/retest-media ENOENT' }).start })

    test("keeps every test's outcome and names the missing evidence on each", () => {
      for (const run of [missing, strict]) {
        const results = allTests(run.result)
        assert.deepEqual(results.map((each) => [each.name, each.status]), [['saves a task', 'passed'], ['shows the wrong task', 'failed'], ['types a secret and fails', 'failed']])
        for (const result of results) {
          assert.equal(result.evidenceStatus?.state, 'unavailable')
          assert.equal(result.recordings?.[0]?.status, 'unavailable')
        }
      }
      const [gap] = named(allTests(missing.result), 'saves a task').recordings?.[0]?.gaps ?? []
      assert.equal(gap?.code, 'media_unavailable')
      assert.match(gap?.message ?? '', /spawn ENOENT/)
      assert.equal(eventsOfType(missing.events, 'media.failed').length, 1)
    })

    test('a run that does not require evidence keeps its exit code; one that does ends with evidence_incomplete', () => {
      assert.equal(missing.result.exitCode, 1)
      assert.equal(missing.result.failure, undefined)
      assert.equal(strict.result.exitCode, 1, 'a failed test still leads')
      assert.equal(strict.result.failure?.class, 'evidence_incomplete')
      assert.equal(strict.result.complete, false)
      assert.deepEqual(rebuildRecordedResult(strict.events), strict.written)
    })
  })

  describe('a passing run that requires evidence it cannot have', async () => {
    const passing = `import { expect, test } from '@rehearsal-labs/retest'

test('saves a task', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill('Release checklist')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})
`
    const root = tempProject({ 'retest.config.ts': config('recording: { record: true, required: true },'), 'tests/tasks.retest.ts': passing })
    // The recorder finds no encoder, as a machine without Playwright's ffmpeg has none.
    const noEncoder = "Recording uses Playwright's own ffmpeg, and it is not there."
    const run = await recordProject(root, { files: ['tests/tasks.retest.ts'], discoverMedia: () => Promise.resolve(noEncoder) })

    test('passes its test and ends with exit 2 and its own named failure', () => {
      const [result] = allTests(run.result)
      assert.equal(result?.status, 'passed')
      assert.equal(result?.recordings?.[0]?.gaps[0]?.code, 'media_unavailable')
      assert.match(result?.recordings?.[0]?.gaps[0]?.message ?? '', /Recording uses Playwright's own ffmpeg, and it is not there\./)
      assert.deepEqual({ exitCode: run.result.exitCode, status: run.result.status, failure: run.result.failure?.class }, { exitCode: 2, status: 'error', failure: 'evidence_incomplete' })
    })
  })

  describe('a media process that crashes during a test', { skip: unpinnedMedia }, async () => {
    const two = `import { expect, test } from '@rehearsal-labs/retest'

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('first', async ({ page }) => {
  await page.goto('/')
  await pause(100)
  await page.getByTestId('task-title').fill('crash now')
  await pause(100)
  await expect(page.getByTestId('save-task')).toBeVisible()
})

test('second', async ({ page }) => {
  await page.goto('/')
  await pause(100)
  await expect(page.getByTestId('save-task')).toBeVisible()
})
`
    const root = tempProject({ 'retest.config.ts': config('recording: { record: true },'), 'tests/two.retest.ts': two })
    const media = fakeMediaStarter()
    const run = await recordProject(root, {
      files: ['tests/two.retest.ts'],
      startMedia: media.start,
      fake: {
        onCommand: (command) => {
          if (command.kind === 'fill' && command.value === 'crash now') media.started[0]?.crash()
        },
      },
    })
    const [first, second] = allTests(run.result)

    test('never changes an outcome: both tests pass', () => {
      assert.equal(first?.status, 'passed')
      assert.equal(second?.status, 'passed')
      assert.equal(run.result.exitCode, 0)
    })

    test('names the lost recording, and the next test records on a new process', () => {
      assert.equal(first?.recordings?.[0]?.status, 'unavailable')
      assert.equal(first?.recordings?.[0]?.gaps[0]?.code, 'media_process_lost')
      const lost = eventsOfType(run.events, 'media.lost')
      assert.equal(lost.length, 1)
      assert.deepEqual({ recordings: lost[0]?.recordings, restart: lost[0]?.restart }, { recordings: 1, restart: true })
      assert.equal(media.started.length, 2)
      assert.equal(second?.recordings?.[0]?.status, 'complete')
      assert.deepEqual(eventsOfType(run.events, 'media.started').map((event) => event.media.start), [1, 2])
      assert.equal(eventsOfType(run.events, 'media.closed').length, 2, 'both processes were confirmed closed')
      assert.deepEqual(run.result.evidenceStatus?.attempts, { complete: 1, partial: 0, unavailable: 1, notRequested: 0 })
      assert.deepEqual(rebuildRecordedResult(run.events), run.written)
    })
  })

  describe('a wedged media process', { skip: unpinnedMedia }, async () => {
    const one = `import { expect, test } from '@rehearsal-labs/retest'

test('saves a task', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('save-task')).toBeVisible()
})
`
    const root = tempProject({ 'retest.config.ts': config('recording: { record: true },'), 'tests/one.retest.ts': one })
    const media = fakeMediaStarter({ finishHangs: true, closeHangs: true })
    const startedAt = performance.now()
    const run = await recordProject(root, { files: ['tests/one.retest.ts'], startMedia: media.start })
    const tookMs = performance.now() - startedAt

    test('cannot hang the run: the recording is lost by name, the close is bounded and reported, the test keeps its pass', () => {
      const [result] = allTests(run.result)
      assert.equal(result?.status, 'passed')
      assert.equal(result?.recordings?.[0]?.status, 'unavailable')
      assert.equal(result?.recordings?.[0]?.gaps[0]?.code, 'recording_lost')
      const closed = eventsOfType(run.events, 'media.closed')[0]
      assert.equal(closed?.forced, true)
      assert.ok((closed?.problems?.length ?? 0) > 0)
      assert.equal(run.result.failure?.class, 'cleanup_failed')
      assert.equal(run.result.exitCode, 2)
      assert.ok(tookMs < 30_000, `the run ended in ${Math.round(tookMs)} ms`)
    })
  })

  describe('an interrupted run that records', { skip: unpinnedMedia }, async () => {
    const slow = `import { test } from '@rehearsal-labs/retest'

test('waits', async ({ page }) => {
  await page.goto('/')
  await new Promise((resolve) => setTimeout(resolve, 4000))
})
`
    const root = tempProject({ 'retest.config.ts': config('recording: { record: true },'), 'tests/slow.retest.ts': slow })
    const media = fakeMediaStarter()
    const controller = new AbortController()
    const run = await recordProject(root, {
      files: ['tests/slow.retest.ts'],
      startMedia: media.start,
      signal: controller.signal,
      timeouts: { test: 10_000 },
      onEvent: (event) => {
        if (event.type === 'recording.started') controller.abort('SIGINT')
      },
    })

    test('finishes its recording and closes the media process before it reports, and exits 130', () => {
      assert.equal(run.result.exitCode, 130)
      const finished = eventsOfType(run.events, 'recording.finished')
      assert.equal(finished.length, 1)
      assert.equal(finished[0]?.recording.status, 'complete')
      const closed = eventsOfType(run.events, 'media.closed')[0]
      const ended = eventsOfType(run.events, 'run.finished')[0]
      assert.ok(closed !== undefined && ended !== undefined && closed.sequence < ended.sequence)
      assert.ok((media.started[0]?.recordings[0]?.frames.length ?? 0) > 0)
      assert.deepEqual(rebuildRecordedResult(run.events), run.written)
    })
  })

  describe('leftovers of a killed run', { skip: unpinnedMedia }, async () => {
    const one = `import { expect, test } from '@rehearsal-labs/retest'

test('saves a task', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('save-task')).toBeVisible()
})
`
    const root = tempProject({ 'retest.config.ts': config('recording: { record: true },'), 'tests/one.retest.ts': one })
    const folder = newRunFolder()
    const runs = dirname(folder)
    const stamp = { schemaVersion: 1, sequence: 0, time: '2026-10-06T10:00:00.000Z', elapsedMs: 0, origin: 'parent' }
    // The killed owner's PID is absent. A live mismatched owner remains unconfirmed, a matching one runs, and a finished run is excluded.
    const earlier = (name: string, startedAt: string | undefined, finished: boolean, pid = process.pid): string => {
      const at = join(runs, name)
      mkdirSync(at, { recursive: true })
      const events = [
        { ...stamp, runId: name, type: 'run.started', retestVersion: '0.1.0', node: 'v24', platform: 'darwin-arm64', rootDir: root, files: [], options: { timeouts: { collection: 1, setup: 1, action: 1, navigation: 1, assertion: 1, test: 1, cleanup: 1 }, reporter: 'none' } },
        { ...stamp, runId: name, type: 'media.started', media: { pid: 4242, start: 1, version: '0.1.0', protocol: 2, build: { target: 't', profile: 'release' }, ffmpeg: 'ffmpeg', encoder: { state: 'ready' }, owner: { startTimeVersion: 1, pid, ...(startedAt === undefined ? {} : { startedAt }) } } },
        { ...stamp, runId: name, type: 'recording.started', testId: 't', attemptId: 'a1', session: 'web', sessionId: 'a1:web', recordingId: 'a1-1-1', number: 1, source: 'chromium', mode: 'screencast', path: 'artifacts/a1/web-1a2b/recording-1.mp4', fps: 10, width: 800, height: 600, codec: 'h264', container: 'mp4', route: 'decoded', keepFrames: false, startedUs: 1 },
      ]
      writeFileSync(join(at, 'events.jsonl'), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`)
      if (finished) writeFileSync(join(at, 'result.json'), '{}')
      return at
    }
    const killed = earlier('killed', 'Thu Jan  1 00:00:00 1970', false, await endedPid())
    const mismatched = earlier('mismatched', 'Thu Jan  1 00:00:00 1970', false)
    earlier('finished', 'Thu Jan  1 00:00:00 1970', true)
    const ownStart = await ownStartTime()
    assert.ok(ownStart !== undefined, 'this process can read its own start time')
    earlier('running', ownStart, false)
    const media = fakeMediaStarter({ leftovers: (output) => ({ type: 'leftovers', requestId: 'l', status: 'ok', output, files: [{ path: `${output}.mp4.partial`, kind: 'video_partial', byteLength: 512 }], removed: true, skipped: [] }) })
    const swept = Promise.withResolvers<void>()
    const noted = new Set<string>()
    const run = await recordProject(root, {
      files: ['tests/one.retest.ts'],
      startMedia: media.start,
      folder,
      onEvent: (event) => {
        if (event.type === 'media.leftovers') noted.add(event.previousRunId)
        if (noted.has('killed') && noted.has('mismatched')) swept.resolve()
      },
      fake: {
        holdAnswer: async (command) => {
          if (command.kind !== 'goto') return
          // The scan reads each earlier run's owner from the system's process list, which takes more than a second on a loaded
          // machine; the bound only turns a scan that never reports into a failure that says so.
          const bound = setTimeout(() => swept.reject(new Error('the required leftover observations never arrived')), 10_000)
          try { await swept.promise } finally { clearTimeout(bound) }
        },
      },
    })

    test('are removed through the media process for a run whose owner is gone, and for no other run', () => {
      const requests = media.started[0]?.leftoverRequests ?? []
      const notes = eventsOfType(run.events, 'media.leftovers')
      assert.deepEqual(requests, [{ output: join(killed, 'artifacts', 'a1', 'web-1a2b', 'recording-1'), remove: true }], `what the scan said of each earlier run: ${JSON.stringify(notes.map((note) => [note.previousRunId, note.status, note.problem]))}`)
      const unconfirmed = notes.filter((event) => event.previousRunId === 'mismatched')
      assert.equal(unconfirmed.length, 1)
      assert.equal(unconfirmed[0]?.status, 'unconfirmed')
      assert.deepEqual(unconfirmed[0]?.removed, [])
      assert.ok(unconfirmed[0]?.problem?.includes(`Remove ${join(mismatched, 'events.jsonl')} once no runner is running.`))
      const found = notes.filter((event) => event.status === 'ok')
      assert.equal(notes.length, 2)
      assert.equal(found.length, 1)
      assert.ok(run.events.every((event) => event.runId === run.result.runId), 'each envelope belongs to the current run')
      assert.deepEqual({ runId: found[0]?.previousRunId, reference: found[0]?.reference, removed: found[0]?.removed }, { runId: 'killed', reference: 'artifacts/a1/web-1a2b/recording-1', removed: [{ reference: 'artifacts/a1/web-1a2b/recording-1.mp4.partial', kind: 'video_partial', byteLength: 512 }] })
      assert.equal(allTests(run.result)[0]?.status, 'passed')
    })
  })

  test('two attempts of the same test in one run preserve both recordings', { skip: unpinnedMedia }, async () => {
    const root = tempProject({
      'retest.config.ts': `import { chromium, defineConfig } from '@rehearsal-labs/retest'; export default defineConfig({ apps: { web: { baseUrl: 'http://127.0.0.1:4173', targets: { first: chromium({ executablePath: '/fake/chrome' }), second: chromium({ executablePath: '/fake/chrome' }) } } }, recording: { record: true } })`,
      'tests/one.retest.ts': `import { expect,test } from '@rehearsal-labs/retest'; test('same test',async({page})=>{await page.goto('/');await expect(page.getByTestId('save-task')).toBeVisible()})`,
    })
    const media = fakeMediaStarter()
    const run = await recordProject(root, { files: ['tests/one.retest.ts'], startMedia: media.start })
    const results = allTests(run.result)
    assert.deepEqual(results.map((result) => result.status), ['passed', 'passed'])
    assert.equal(new Set(results.map((result) => result.testId)).size, 1)
    assert.equal(new Set(results.map((result) => result.attemptId)).size, 2)
    const recordings = results.flatMap((result) => result.recordings ?? [])
    assert.equal(recordings.length, 2)
    assert.equal(new Set(recordings.map((recording) => recording.path)).size, 2)
    for (const recording of recordings) {
      assert.ok(recording.path)
      assert.equal(readArtifactFile(run.folder, recording.path, { maxBytes: 100 }).ok, true)
      assert.equal(recording.status, 'complete')
    }
    assert.equal(media.started.length, 1)
    assert.deepEqual(rebuildRecordedResult(run.events), run.written)
  })

  test('interruption before recording starts emits no fabricated recording or media process', async () => {
    const root = tempProject({ 'retest.config.ts': config('recording: { record: true },'), 'tests/one.retest.ts': `import {test} from '@rehearsal-labs/retest'; test('one',async({page})=>{await page.goto('/')})` })
    const media = fakeMediaStarter()
    const controller = new AbortController()
    controller.abort('SIGINT')
    const run = await recordProject(root, { files: ['tests/one.retest.ts'], startMedia: media.start, signal: controller.signal })
    assert.equal(run.result.exitCode, 130)
    assert.equal(media.started.length, 0)
    assert.equal(run.events.some((event) => event.type.startsWith('recording.') || event.type.startsWith('media.')), false)
    assert.deepEqual(rebuildRecordedResult(run.events), run.written)
  })
})

describe('PolicedSource', () => {
  const identity = { testId: 't', attemptId: 'a', app: 'web', sessionId: 'a:web' }
  const stats: CaptureStats = { mode: 'screencast', requestedFps: 10, delivered: 0, superseded: 0, dropped: 0, problems: [] }
  const never = <T>(): Promise<T> => new Promise(() => undefined)
  function source(start: (capture: StartCapture) => Promise<CaptureStart>, stop: () => Promise<CaptureStats>): FrameSource {
    return { name: 'chromium', identity, availability: () => ({ available: true, mode: 'screencast' }), start, stop }
  }
  async function within<T>(work: Promise<T>): Promise<T | 'hung'> {
    let timer: NodeJS.Timeout | undefined
    try { return await Promise.race([work, new Promise<'hung'>((resolve) => { timer = setTimeout(() => resolve('hung'), 250) })]) }
    finally { clearTimeout(timer) }
  }
  const capture: StartCapture = { fps: 10, clock: () => 1000, deliver: () => undefined, ended: () => undefined, timeoutMs: 20 }

  test('a restart whose old capture never stops is bounded and remains withheld', async () => {
    const suspension = new CaptureSuspension()
    const policed = new PolicedSource({ open: () => source(async () => ({ ok: true, mode: 'screencast' }), never), suspension, clock: capture.clock, stopTimeoutMs: 20 })
    await policed.start(capture)
    policed.withhold()
    assert.equal(await within(policed.resume()), false)
    assert.equal(suspension.suspended, true)
    const stopped = await within(policed.stop(20))
    assert.notEqual(stopped, 'hung')
    assert.ok(stopped !== 'hung' && stopped.problems.length > 0)
  })

  test('stop does not wait forever for a restart whose new capture never answers', async () => {
    let opens = 0
    const policed = new PolicedSource({ open: () => source(() => (++opens === 1 ? Promise.resolve({ ok: true, mode: 'screencast' }) : never()), async () => stats), suspension: new CaptureSuspension(), clock: capture.clock, stopTimeoutMs: 20 })
    await policed.start(capture)
    policed.withhold()
    const resumed = policed.resume()
    await new Promise((resolve) => setImmediate(resolve))
    assert.notEqual(await within(policed.stop(20)), 'hung')
    assert.equal(await within(resumed), false)
  })

  test('a run cancelled while the encoder starts issues no later UI capture command', async () => {
    let starts = 0
    const controller = new AbortController()
    const policed = new PolicedSource({ open: () => source(async () => { starts += 1; return { ok: true, mode: 'screencast' } }, async () => stats), suspension: new CaptureSuspension(), clock: capture.clock, stopTimeoutMs: 20, runSignal: controller.signal })
    controller.abort('SIGINT')
    const started = await policed.start(capture)
    assert.equal(started.ok, false)
    assert.equal(starts, 0)
  })

  test('a stopped screenshot loop that returns no stats retains its actual mode and rate', async () => {
    const policed = new PolicedSource({ open: () => source(async () => ({ ok: true, mode: 'screenshot-loop' }), never), suspension: new CaptureSuspension(), clock: capture.clock, stopTimeoutMs: 20 })
    assert.equal((await policed.start(capture)).ok, true)
    const stopped = await policed.stop(20)
    assert.equal(stopped.mode, 'screenshot-loop')
    assert.equal(stopped.requestedFps, capture.fps)
    assert.ok(stopped.problems.length > 0)
  })

  test('a stop report with problems cannot authorize new capture after a secret stretch', async () => {
    let opens = 0
    const suspension = new CaptureSuspension()
    const policed = new PolicedSource({ open: () => { opens += 1; return source(async () => ({ ok: true, mode: 'screencast' }), async () => ({ ...stats, problems: ['The stop command failed; remote capture is unknown.'] })) }, suspension, clock: capture.clock, stopTimeoutMs: 20 })
    await policed.start(capture)
    policed.withhold()
    assert.equal(await policed.resume(), false)
    assert.equal(suspension.suspended, true)
    assert.equal(opens, 1)
    assert.ok((await policed.stop(20)).problems.length > 0)
  })

  // Lane G1 (driver-playwright-capture on WebKit on macOS, two secrets 100 ms apart): a second stretch begins while the
  // restart after the first is still starting its new capture, which a loop of screenshots takes a while to do. That
  // stretch stops the new capture, and its own end starts the next one, so the recording goes on after both; the capture
  // is not ended, and nothing is let through while the second stretch lasts.
  test('a stretch that begins while the restart after another is starting gets a restart of its own after it', async () => {
    let opens = 0
    const ended: string[] = []
    const suspension = new CaptureSuspension()
    const open = (): FrameSource => {
      opens += 1
      if (opens === 1) return source(async () => ({ ok: true, mode: 'screenshot-loop' }), async () => stats)
      // A loop whose first capture is still out answers its start only once it is stopped, as given up.
      let answer: (start: CaptureStart) => void = () => undefined
      const started = new Promise<CaptureStart>((resolve) => {
        answer = resolve
      })
      return source(opens === 2 ? () => started : async () => ({ ok: true, mode: 'screenshot-loop' }), async () => {
        answer({ ok: false, reason: 'The capture was stopped before it started.' })
        return stats
      })
    }
    const policed = new PolicedSource({ open, suspension, clock: capture.clock, stopTimeoutMs: 20 })
    await policed.start({ ...capture, ended: (reason) => void ended.push(reason) })
    policed.withhold()
    const first = policed.resume()
    for (let turn = 0; turn < 5 && opens < 2; turn += 1) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(opens, 2, 'the restart after the first stretch opened a new capture')
    policed.withhold()
    assert.equal(suspension.suspended, true, 'the second stretch withholds')
    const second = policed.resume()
    assert.equal(await within(first), false, 'the first restart gave way to the second stretch')
    assert.equal(await within(second), true, 'the second stretch ended with a capture running again')
    assert.equal(opens, 3)
    assert.equal(suspension.suspended, false)
    assert.deepEqual(ended, [], 'the capture was not ended')
    assert.notEqual(await within(policed.stop(20)), 'hung')
  })

  test('run abort stops every already-running screenshot loop before any new grab', async () => {
    const controller = new AbortController()
    const grabs = [0, 0]
    const sources = grabs.map((_, index) => new PolicedSource({
      open: () => new ScreenshotLoopSource({
        name: 'firefox',
        identity: { ...identity, sessionId: `session-${index}` },
        unavailable: () => undefined,
        grabTimeoutMs: 100,
        grab: async () => { grabs[index] = (grabs[index] ?? 0) + 1; return { ok: true, format: 'png', bytes: Uint8Array.of(1) } },
      }),
      suspension: new CaptureSuspension(),
      clock: () => Math.floor(performance.now() * 1000),
      stopTimeoutMs: 20,
      runSignal: controller.signal,
    }))
    try {
      for (const policed of sources) assert.equal((await policed.start({ ...capture, clock: () => Math.floor(performance.now() * 1000), fps: 50 })).ok, true)
      const atAbort = [...grabs]
      controller.abort()
      await new Promise((resolve) => setTimeout(resolve, 100))
      assert.deepEqual(grabs, atAbort, 'new captures were dispatched after cancellation')
    } finally { await Promise.all(sources.map((policed) => policed.stop(20))) }
  })

  test('a screenshot grab already out at run abort is discarded when it arrives', async () => {
    const controller = new AbortController()
    const arrived = Promise.withResolvers<{ ok: true; format: 'png'; bytes: Uint8Array }>()
    const second = Promise.withResolvers<void>()
    let grabs = 0
    let delivered = 0
    const policed = new PolicedSource({
      open: () => new ScreenshotLoopSource({
        name: 'firefox',
        identity,
        unavailable: () => undefined,
        grabTimeoutMs: 100,
        grab: async () => { if (++grabs === 1) return { ok: true, format: 'png', bytes: Uint8Array.of(1) }; second.resolve(); return arrived.promise },
      }),
      suspension: new CaptureSuspension(),
      clock: () => Math.floor(performance.now() * 1000),
      stopTimeoutMs: 20,
      runSignal: controller.signal,
    })
    try {
      assert.equal((await policed.start({ ...capture, clock: () => Math.floor(performance.now() * 1000), fps: 50, deliver: () => { delivered++ } })).ok, true)
      assert.notEqual(await within(second.promise), 'hung')
      controller.abort()
      arrived.resolve({ ok: true, format: 'png', bytes: Uint8Array.of(2) })
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.equal(delivered, 1, 'the dispatched grab was delivered after cancellation')
      assert.equal(grabs, 2, 'another grab followed cancellation')
    } finally { arrived.resolve({ ok: true, format: 'png', bytes: Uint8Array.of(2) }); await policed.stop(20) }
  })

  test('capture clock mapping, achieved cadence and latency survive a restarted source', async () => {
    let stopped = 0
    const policed = new PolicedSource({
      open: () => source(async () => ({ ok: true, mode: 'screenshot-loop' }), async () => {
        stopped++
        return { mode: 'screenshot-loop', requestedFps: 10, delivered: 2, superseded: 0, dropped: 0, problems: [], startedAtUs: stopped === 1 ? 0 : 500000, stoppedAtUs: stopped === 1 ? 400000 : 1000000, clockMapping: { timestamp: 'run-arrival', targetClock: 'not-used', imageRead: 'request-to-arrival' }, achievedFps: 5, captureMs: stopped === 1 ? { count: 2, minMs: 2, meanMs: 4, maxMs: 6 } : { count: 1, minMs: 8, meanMs: 8, maxMs: 8 } }
      }),
      suspension: new CaptureSuspension(),
      clock: capture.clock,
      stopTimeoutMs: 20,
    })
    await policed.start(capture)
    policed.withhold()
    assert.equal(await policed.resume(), true)
    const combined = await policed.stop(20)
    assert.deepEqual(combined.clockMapping, { timestamp: 'run-arrival', targetClock: 'not-used', imageRead: 'request-to-arrival' })
    assert.equal(combined.achievedFps, 4, 'cadence includes the withheld interval on the run clock')
    assert.deepEqual(combined.captureMs, { count: 3, minMs: 2, meanMs: 5.3, maxMs: 8 })
  })

  for (const arrivesBeforeReply of [false, true]) {
    test('recording readiness waits for a permitted frame and its start reply: ' + (arrivesBeforeReply ? 'frame first' : 'reply first'), async () => {
      const answered = Promise.withResolvers<CaptureStart>()
      const requested = Promise.withResolvers<StartCapture>()
      let delivered = 0
      let ready = false
      const policed = new PolicedSource({ open: () => source((current) => { requested.resolve(current); return answered.promise }, async () => stats), suspension: new CaptureSuspension(), clock: capture.clock, stopTimeoutMs: 20 })
      void policed.began.then(() => { ready = true })
      const starting = policed.start({ ...capture, deliver: () => { delivered += 1 } })
      const current = await requested.promise
      const frame = { identity, timestampUs: 1000, format: 'jpeg' as const, bytes: Uint8Array.of(1) }
      if (arrivesBeforeReply) current.deliver(frame)
      else { answered.resolve({ ok: true, mode: 'screencast' }); await starting }
      await Promise.resolve()
      assert.equal(ready, false, 'both the first frame and the start reply are required')
      if (arrivesBeforeReply) answered.resolve({ ok: true, mode: 'screencast' })
      else current.deliver(frame)
      assert.deepEqual(await within(policed.began), { ok: true, mode: 'screencast' })
      assert.equal(delivered, 1)
      await starting
      await policed.stop(20)
    })
  }
})

describe('session evidence references', () => {
  const title: LocatorRecipe = { by: 'testId', value: 'task-title' }

  function isTime(text: string | undefined): boolean {
    return text !== undefined && new Date(text).toISOString() === text
  }

  describe('a failure screenshot carries its evidence reference', async () => {
    const record = await runSupportFiles(['failing.retest.ts'])
    const failed = testNamed(record.result, 'shows the wrong text')
    const captured = eventsOfType(record.events, 'evidence.captured').find((event) => event.testId === failed.testId)

    test('its event names the path, the app, the session that took it, its attempt and when it came back', () => {
      assert.ok(captured)
      assert.equal(captured.session, 'page')
      assert.equal(captured.sessionId, formatSessionId(failed.attemptId, 'page'))
      assert.equal(captured.attemptId, failed.attemptId)
      assert.ok(isTime(captured.capturedAt), `an ISO time: ${captured.capturedAt}`)
      assert.ok(captured.capturedAt !== undefined && captured.capturedAt >= record.result.startedAt && captured.capturedAt <= record.result.finishedAt)
    })

    test('its entry in the result says the same, and names no app without a config', () => {
      assert.ok(captured)
      assert.ok(captured.capturedElapsedMs !== undefined)
      assert.deepEqual(failed.evidence, [
        {
          kind: 'screenshot',
          path: captured.path,
          sessionId: captured.sessionId,
          attemptId: failed.attemptId,
          capturedAt: captured.capturedAt,
          capturedElapsedMs: captured.capturedElapsedMs,
          source: 'chromium',
        },
      ])
    })

    test('a result rebuilt from the events alone keeps the same reference', () => {
      rmSync(join(record.folder, 'result.json'))
      const rebuilt = readRunFolder(record.folder)
      assert.equal(rebuilt.source, 'events.jsonl')
      assert.deepEqual(testNamed(rebuilt.result, 'shows the wrong text').evidence, failed.evidence)
    })
  })

  describe('in a run from a config, each app’s screenshot names its own session', async () => {
    const config = `import { chromium, defineConfig } from '@rehearsal-labs/retest'

export default defineConfig({
  apps: { owner: chromium({ baseUrl: 'http://127.0.0.1:4173' }), member: chromium({ baseUrl: 'http://127.0.0.1:4173' }) },
})
`
    const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('shares a task', { apps: ['owner', 'member'] }, async ({ owner }) => {
  await expect(owner.getByTestId('hidden-note')).toBeVisible()
})
`
    const record = await runProject(tempProject({ 'retest.config.ts': config, 'tests/shared.retest.ts': tests }), { files: ['tests/shared.retest.ts'] })
    const [result] = record.result.files.flatMap((file) => file.tests)

    test('two apps, two sessions of one attempt, and each entry names its app', () => {
      assert.ok(result)
      assert.deepEqual(
        result.evidence.map(({ app, sessionId, attemptId }) => [app, sessionId, attemptId]),
        [
          ['owner', `${result.attemptId}:owner`, result.attemptId],
          ['member', `${result.attemptId}:member`, result.attemptId],
        ],
      )
      const events = eventsOfType(record.events, 'evidence.captured')
      assert.deepEqual(
        events.map(({ session, sessionId, path, capturedAt }) => ({ app: session, sessionId, path, capturedAt })),
        result.evidence.map(({ app, sessionId, path, capturedAt }) => ({ app, sessionId, path, capturedAt })),
      )
    })
  })

  describe('a look’s reference carries the session that served it', () => {
    const visible = { matcher: 'toBeVisible' } as const

    // A passed assertion on a look, as the test process sends it.
    function assertionNaming(run: { testId: string; attemptId: string }, reference: { observationId: string; sessionId: string }): Extract<ChildEvent, { type: 'assertion.passed' }> {
      return {
        type: 'assertion.passed',
        testId: run.testId,
        attemptId: run.attemptId,
        matcher: 'toBeVisible',
        locator: title,
        check: visible,
        ...reference,
        expected: null,
        actual: truncateText('Release checklist'),
        attempts: 1,
        durationMs: 3,
      }
    }

    function assertionNamingFor(observationId: string, sessionId: string): Extract<ChildEvent, { type: 'assertion.passed' }> {
      return {
        type: 'assertion.passed',
        testId: 'tests/a.retest.ts > runs',
        attemptId: 'a2',
        matcher: 'toBeVisible',
        locator: title,
        check: visible,
        observationId,
        sessionId,
        expected: null,
        actual: truncateText('Release checklist'),
        attempts: 1,
        durationMs: 3,
      }
    }

    test('the test process receives each look with its id and its session, and the look’s event names the same session', async () => {
      const run = await scriptedTest({ attemptId: 'k3v9q0x2mb' })
      await run.command(1, { kind: 'goto', url: '/tasks' })
      const look = await run.command(2, { kind: 'observe', locator: title })
      await run.finish()
      assert.ok(look.ok && look.kind === 'observe')
      assert.deepEqual([look.observationId, look.sessionId], ['o1', 'k3v9q0x2mb:page'])
      const events = run.events.flatMap(({ body }) => (body.type === 'observation' ? [body] : []))
      assert.deepEqual(events.map((event) => [event.observationId, event.session, event.sessionId]), [['o1', scriptedApp, 'k3v9q0x2mb:page']])
    })

    test('a look an earlier attempt served is refused in a later one, though the later attempt served its own look with that id', async () => {
      const earlier = await scriptedTest({ attemptId: 'attempt1' })
      const kept = await earlier.command(1, { kind: 'observe', locator: { by: 'testId', value: 'saved-task' } })
      await earlier.finish()
      assert.ok(kept.ok && kept.kind === 'observe' && kept.observationId !== undefined && kept.sessionId !== undefined)
      const later = await scriptedTest({ attemptId: 'attempt2' })
      const own = await later.command(1, { kind: 'observe', locator: title })
      assert.ok(own.ok && own.kind === 'observe')
      assert.equal(own.observationId, kept.observationId, 'ids repeat from one attempt to the next')
      later.event(assertionNaming(later, { observationId: kept.observationId, sessionId: kept.sessionId }))
      const report = await later.report
      assert.equal(report.failure?.class, 'test_error')
      assert.match(report.failure?.message ?? '', /named o1 of the session "attempt1:page", but the session "attempt2:page" served this test's o1/)
      assert.deepEqual(later.events.filter(({ body }) => body.type === 'assertion.passed'), [], 'no assertion is written')
    })

    test('a look sent back with its own session is judged on that look', async () => {
      const run = await scriptedTest({ attemptId: 'attempt1' })
      const look = await run.command(1, { kind: 'observe', locator: title })
      assert.ok(look.ok && look.kind === 'observe' && look.observationId !== undefined && look.sessionId !== undefined)
      run.event(assertionNaming(run, { observationId: look.observationId, sessionId: look.sessionId }))
      await run.finish()
      const passed = run.events.flatMap(({ body }) => (body.type === 'assertion.passed' ? [body] : []))
      assert.deepEqual(passed.map((event) => [event.observationId, event.judgedBy]), [['o1', 'parent']])
    })

    test('a session without a look’s id is refused', async () => {
      const run = await scriptedTest({ attemptId: 'attempt1' })
      await run.command(1, { kind: 'observe', locator: title })
      const { observationId: _observationId, ...withoutId } = assertionNaming(run, { observationId: 'o1', sessionId: 'attempt1:page' })
      run.event({ ...withoutId, type: 'assertion.failed', failure: { class: 'check_failed', message: 'It did not show.' } })
      const report = await run.report
      assert.match(report.failure?.message ?? '', /sent the session "attempt1:page" of a look without the look's id/)
    })

    test('a look’s id without its session is refused, passed or failed, though this attempt served that look', async () => {
      for (const type of ['assertion.passed', 'assertion.failed'] as const) {
        const run = await scriptedTest({ attemptId: 'attempt1' })
        const look = await run.command(1, { kind: 'observe', locator: title })
        assert.ok(look.ok && look.kind === 'observe' && look.observationId !== undefined && look.sessionId !== undefined)
        const { sessionId: _sessionId, ...withoutSession } = assertionNaming(run, { observationId: look.observationId, sessionId: look.sessionId })
        run.event(type === 'assertion.passed' ? withoutSession : { ...withoutSession, type, failure: { class: 'check_failed', message: 'It did not show.' } })
        const report = await run.report
        assert.equal(report.failure?.class, 'test_error', type)
        assert.match(report.failure?.message ?? '', /named the look "o1" without the session that served it/)
        assert.deepEqual(run.events.filter(({ body }) => body.type === 'assertion.passed' || body.type === 'assertion.failed'), [], 'no assertion is written')
      }
    })

    test('the test process sends a look’s session back with its id, as the look came', async () => {
      const { runPage, events } = inProcessRun('tests/unit/runner-recording.test.ts', (command) => {
        if (command.kind !== 'observe') return { ok: true, kind: 'click' }
        return { ok: true, kind: 'observe', observation: observationOf([{ text: 'Release checklist', visible: true }]), observationId: 'o1', sessionId: 'k3v9q0x2mb:page' }
      })
      const verdict = await runPage(({ page }) => expect(page.getByTestId('task-title')).toBeVisible())
      assert.equal(verdict.status, 'passed')
      const sent = events().flatMap((event) => (event.type === 'assertion.passed' ? [event] : []))
      assert.deepEqual(sent.map((event) => [event.observationId, event.sessionId]), [['o1', 'k3v9q0x2mb:page']])
    })

    test('the parent keeps the session it served each look in', () => {
      const looks = new ServedObservations()
      const id = looks.serve({ app: 'web', sessionId: 'a1:web', locator: title, observation: observationOf([{ text: 'Release checklist', visible: true }]) })
      const judged = looks.judge(assertionNamingFor(id, 'a2:web'), { app: 'web' })
      assert.deepEqual(judged, { ok: false, problem: 'named o1 of the session "a2:web", but the session "a1:web" served this test\'s o1' })
    })

    test('the parent refuses a look’s id sent without its session, at a locator and at the page', () => {
      const looks = new ServedObservations()
      const atLocator = looks.serve({ app: 'web', sessionId: 'a1:web', locator: title, observation: observationOf([{ text: 'Release checklist', visible: true }]) })
      const atPage = looks.serve({ app: 'web', sessionId: 'a1:web', page: { url: 'http://127.0.0.1:4173/tasks', title: 'Tasks' } })
      const { sessionId: _locatorSession, ...locatorWithoutSession } = assertionNamingFor(atLocator, 'a1:web')
      assert.deepEqual(looks.judge(locatorWithoutSession, { app: 'web' }), { ok: false, problem: 'named the look "o1" without the session that served it' })
      const { locator: _locator, sessionId: _pageSession, ...pageWithoutSession } = assertionNamingFor(atPage, 'a1:web')
      const pageAssertion = { ...pageWithoutSession, matcher: 'toHaveURL', check: { matcher: 'toHaveURL', url: 'http://127.0.0.1:4173/tasks' } } as const
      assert.deepEqual(looks.judge(pageAssertion, { app: 'web' }), { ok: false, problem: 'named the look "o2" without the session that served it' })
      assert.equal(looks.judge({ ...pageAssertion, sessionId: 'a1:web' }, { app: 'web' }).ok, true, 'the same assertion with its session is judged')
    })
  })

  describe('the pool names what each target runs on', () => {
    test('a ready target carries its browser’s identity as a Chromium web runtime', async () => {
      const launched = fakeLauncher()
      const pool = new BrowserPool({
        launch: launched.launch,
        logFile: (app, target) => `/logs/${app}-${target}.log`,
        headless: true,
        named: true,
        timeouts: quickTimeouts,
        stopped: new Promise(() => {}),
        interruption: () => undefined,
        onStarted: () => {},
        onLost: () => {},
      })
      const stable = { name: 'stable', browser: 'chromium', headless: true, executablePath: '/fake/stable' } as const
      const ready = await pool.ensure({ name: 'web', targets: new Map([['stable', stable]]) }, stable)
      assert.ok(ready.ok)
      const { product, version, executablePath, pid } = ready.value.browser
      assert.deepEqual(ready.value.runtime, { kind: 'web', engine: 'chromium', product, version, executablePath, processIds: [pid] })
    })
  })
})
