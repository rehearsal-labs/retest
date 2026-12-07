import type { TestContext } from 'node:test'
import type { DiagnosticCollection } from '../../src/diagnostics/observations.ts'
import type { NewPageOptions, SessionIdentity } from '../../src/driver/contract.ts'
import type { SourceRecording } from '../../src/media/capture.ts'
import type { Ended, Hello, Started } from '../../src/media/protocol.ts'
import type { EventBody, RetestEvent } from '../../src/protocol/events.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { RecordingRecord } from '../../src/protocol/recording.ts'
import type { Evidence, FileResult, RunResult, TestResult } from '../../src/protocol/result.ts'
import type { Reporter } from '../../src/reporters/reporter.ts'
import type { LaunchBrowser } from '../../src/runner/browser-pool.ts'
import type { PagesContext } from '../../src/runner/test-pages.ts'
import type { FakePage } from '../support/fake-browser.ts'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { mediaTarget, mediaVersion } from '../../src/cli/install/media-pins.ts'
import { mediaFolder } from '../../src/cli/install/media-record.ts'
import { configFileName, loadConfig } from '../../src/config/load.ts'
import { formatSessionId } from '../../src/protocol/evidence.ts'
import { captureSourceNameSchema } from '../../src/protocol/identity.ts'
import { recordingRecordSchema } from '../../src/protocol/recording.ts'
import { parse } from '../../src/protocol/schema.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { EventLog } from '../../src/runner/event-log.ts'
import { attemptEvidence, endedRecording, evidenceFailure, runEvidence, unstartedRecording } from '../../src/runner/evidence-status.ts'
import { outputPath } from '../../src/runner/media-leftovers.ts'
import { runOutcome } from '../../src/runner/outcome.ts'
import { discoverMediaLocation, RunMedia } from '../../src/runner/run-media.ts'
import { runFilesWith } from '../../src/runner/run.ts'
import { resolveSecrets } from '../../src/runner/secrets.ts'
import { SessionBudget } from '../../src/runner/sessions.ts'
import { captureFailure, screenshotSource } from '../../src/runner/test-pages.ts'
import { RunStore } from '../../src/store/run-store.ts'
import { FakeBrowser } from '../support/fake-browser.ts'
import { runProject, tempProject } from '../support/project.ts'
import { newRunFolder, quickTimeouts, readEvents } from '../support/run-harness.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { unpinnedMedia } from '../support/unpinned-host.ts'
import { endedPid } from './native-fake-tools.ts'
import { FakeFrameSource, fakeMediaStarter, FramedPage, recordProject } from './runner-recording-fakes.ts'

// ---------------------------------------------------------------------------
// Media identity, leftovers symlink safety, and RunMedia lifecycle
// ---------------------------------------------------------------------------

describe('media identity and leftovers', () => {
  for (const [name, fields, message] of [
    ['version', { version: '99.99.99' }, /99\.99\.99.*expected 0\.1\.0/],
    ['target', { build: { target: 'another-host', profile: 'release' } }, /another-host.*expected/],
    ['profile', { build: { target: mediaTarget() ?? 'aarch64-apple-darwin', profile: 'debug' } }, /debug.*expected.*release/],
  ] as const) {
    test(`the live runner refuses the wrong media ${name} by name before encoder readiness`, { skip: name === 'version' ? false : unpinnedMedia }, async () => {
      const fake = fakeMediaStarter()
      const events: EventBody[] = []
      let readyCalls = 0
      const media = new RunMedia({
        location: { executable: '/fake/retest-media' },
        start: async (location, budget) => {
          const process = await fake.start(location, budget)
          const hello: Hello = { ...process.hello, ...fields }
          Object.defineProperty(process, 'hello', { value: hello })
          const ready = process.ready.bind(process)
          process.ready = (timeout) => { readyCalls++; return ready(timeout) }
          return process
        },
        emit: (event) => void events.push(event),
        timeouts: { start: 100, close: 100, leftovers: 100 },
        runFolder: newRunFolder(),
      })
      try {
        const acquired = await media.acquire()
        assert.ok(!acquired.ok)
        assert.equal(acquired.code, 'media_unavailable')
        assert.match(acquired.message, message)
        assert.ok(acquired.message.includes('/fake/retest-media'))
        assert.equal(readyCalls, 0)
        assert.equal(events.some((event) => event.type === 'media.started'), false)
        assert.equal(fake.started[0]?.closes, 1)
        assert.ok(!(await media.acquire()).ok)
        assert.equal(fake.started.length, 1)
      } finally {
        assert.equal(await media.close(), undefined)
      }
    })
  }

  test('the live runner accepts the pinned host release greeting with one start', { skip: unpinnedMedia }, async () => {
    const fake = fakeMediaStarter()
    const media = new RunMedia({
      location: { executable: '/fake/retest-media' },
      start: async (location, budget) => {
        const process = await fake.start(location, budget)
        Object.defineProperty(process, 'hello', { value: { ...process.hello, version: mediaVersion, build: { target: mediaTarget(), profile: 'release' } } })
        return process
      },
      emit: () => undefined,
      timeouts: { start: 5000, close: 100, leftovers: 100 },
      runFolder: newRunFolder(),
    })
    try {
      for (const acquired of [await media.acquire(), await media.acquire()]) assert.ok(acquired.ok, acquired.ok ? '' : `${acquired.code}: ${acquired.message}`)
      assert.equal(fake.started.length, 1)
    } finally {
      assert.equal(await media.close(), undefined)
    }
  })

  test('a killed run output cannot follow a symbolic link into another folder', () => {
    const run = tempFolder('old-run-')
    const other = tempFolder('other-run-')
    mkdirSync(join(run, 'artifacts'))
    symlinkSync(other, join(run, 'artifacts', 'a1'))
    assert.equal(outputPath(run, 'artifacts/a1/web/recording-1'), undefined)
  })
})

describe('media worker lifecycle', () => {
  function runner(options: Parameters<typeof fakeMediaStarter>[0] = {}, closeFails = false) {
    const fake = fakeMediaStarter(options)
    const events: EventBody[] = []
    const media = new RunMedia({
      location: { executable: '/fake/media' },
      start: async (location, timeoutMs) => {
        const process = await fake.start(location, timeoutMs)
        if (closeFails) process.close = () => Promise.reject(new Error('ownership could not confirm the encoder gone'))
        return process
      },
      emit: (event) => void events.push(event),
      timeouts: { start: 1000, close: 30, leftovers: 30 },
      runFolder: newRunFolder(),
    })
    return { media, fake, events }
  }

  test('an encoder refusal remains a refusal for every later recording', { skip: unpinnedMedia }, async () => {
    const { media, fake } = runner({ encoder: { state: 'failed', message: 'encoder unavailable', probeMs: 0 } })
    assert.equal((await media.acquire()).ok, false)
    assert.equal((await media.acquire()).ok, false)
    assert.equal(fake.started.length, 1)
    assert.equal(await media.close(), undefined)
  })

  test('a failed close after an encoder refusal survives into run cleanup', { skip: unpinnedMedia }, async () => {
    const { media } = runner({ encoder: { state: 'failed', message: 'encoder unavailable', probeMs: 0 } }, true)
    await media.acquire()
    assert.equal((await media.close())?.class, 'cleanup_failed')
  })

  test('a finished recording whose file is missing remains unavailable', { skip: unpinnedMedia }, async () => {
    const root = tempProject({ 'retest.config.ts': `import { chromium, defineConfig } from '@rehearsal-labs/retest'; export default defineConfig({apps:{web:chromium({baseUrl:'http://127.0.0.1:4173',executablePath:'/fake/chrome'})},recording:{record:true}})`, 'tests/one.retest.ts': `import { expect,test } from '@rehearsal-labs/retest'; test('one', async({page})=>{await page.goto('/');await expect(page.getByTestId('save-task')).toBeVisible()})` })
    const fake = fakeMediaStarter()
    const run = await recordProject(root, {
      files: ['tests/one.retest.ts'],
      startMedia: async (location, timeoutMs) => {
        const process = await fake.start(location, timeoutMs)
        const record = process.record.bind(process)
        process.record = async (start, budget) => {
          const begun = await record(start, budget)
          assert.equal(begun.kind, 'started')
          assert.ok(begun.kind === 'started')
          const finish = begun.recording.finish.bind(begun.recording)
          begun.recording.finish = async (timeout, end) => { const ended = await finish(timeout, end); rmSync(begun.recording.started.path, { force: true }); return ended }
          return begun
        }
        return process
      },
    })
    const result = run.result.files[0]?.tests[0]
    assert.equal(result?.status, 'passed')
    assert.equal(result?.recordings?.[0]?.status, 'unavailable')
    assert.equal(result?.recordings?.[0]?.gaps[0]?.code, 'output_failed')
  })

  test('an encoder probe that never answers cannot hold startup or shutdown', { skip: unpinnedMedia }, async () => {
    const fake = fakeMediaStarter()
    const media = new RunMedia({ location: { executable: '/fake/media' }, start: async (location, timeoutMs) => { const process = await fake.start(location, timeoutMs); process.ready = () => new Promise(() => undefined); return process }, emit: () => undefined, timeouts: { start: 20, close: 20, leftovers: 20 }, runFolder: newRunFolder() })
    const timer = Promise.withResolvers<'hung'>()
    const handle = setTimeout(() => timer.resolve('hung'), 1000)
    try {
      const acquired = await Promise.race([media.acquire(), timer.promise])
      assert.notEqual(acquired, 'hung')
      assert.ok(typeof acquired !== 'string' && !acquired.ok)
      assert.equal(await media.close(), undefined)
      assert.equal(fake.started[0]?.closes, 1)
    } finally { clearTimeout(handle) }
  })

  test('a source factory failure leaves the test verdict intact and names missing capture', { skip: unpinnedMedia }, async (t) => {
    t.mock.method(FramedPage.prototype, 'frameSource', () => { throw new Error('target capture refused') })
    const root = tempProject({ 'retest.config.ts': `import { chromium, defineConfig } from '@rehearsal-labs/retest'; export default defineConfig({apps:{web:chromium({baseUrl:'http://127.0.0.1:4173',executablePath:'/fake/chrome'})},recording:{record:true}})`, 'tests/one.retest.ts': `import { expect,test } from '@rehearsal-labs/retest'; test('one', async({page})=>{await page.goto('/');await expect(page.getByTestId('save-task')).toBeVisible()})` })
    const media = fakeMediaStarter()
    const run = await recordProject(root, { files: ['tests/one.retest.ts'], startMedia: media.start })
    assert.equal(run.result.files[0]?.tests[0]?.status, 'passed')
    assert.equal(run.result.files[0]?.tests[0]?.recordings?.[0]?.gaps[0]?.code, 'capture_unavailable')
    assert.equal(media.started[0]?.closes, 1)
  })

  test('a media worker is restarted once and a second loss refuses later recordings', { skip: unpinnedMedia }, async () => {
    const { media, fake, events } = runner()
    const first = await media.acquire()
    assert.ok(first.ok)
    fake.started[0]?.crash()
    await Promise.resolve()
    const second = await media.acquire()
    assert.ok(second.ok)
    assert.notEqual(first.process.pid, second.process.pid)
    fake.started[1]?.crash()
    await Promise.resolve()
    const third = await media.acquire()
    assert.ok(!third.ok)
    assert.equal(third.code, 'media_process_lost')
    assert.equal(fake.started.length, 2)
    assert.deepEqual(events.flatMap((event) => event.type === 'media.lost' ? [event.restart] : []), [true, false])
    assert.equal(await media.close(), undefined)
    assert.deepEqual(fake.started.map((process) => process.closes), [1, 1])
  })

  test('a synchronous encoder probe failure refuses recording and still closes its worker', { skip: unpinnedMedia }, async () => {
    const fake = fakeMediaStarter()
    const media = new RunMedia({ location: { executable: '/fake/media' }, start: async (location, timeoutMs) => { const process = await fake.start(location, timeoutMs); process.ready = () => { throw new Error('probe failed synchronously') }; return process }, emit: () => undefined, timeouts: { start: 20, close: 20, leftovers: 20 }, runFolder: newRunFolder() })
    const acquired = await media.acquire()
    assert.ok(!acquired.ok)
    assert.equal(acquired.code, 'encoder_unavailable')
    assert.equal(await media.close(), undefined)
    assert.equal(fake.started[0]?.closes, 1)
  })

  test('a synchronous close failure remains a recorded cleanup failure', { skip: unpinnedMedia }, async () => {
    const { media, fake, events } = runner()
    const acquired = await media.acquire()
    assert.ok(acquired.ok, JSON.stringify(acquired))
    const process = fake.started[0]
    assert.ok(process)
    process.close = () => { throw new Error('owned worker could not close') }
    assert.equal((await media.close())?.class, 'cleanup_failed')
    assert.ok(events.some((event) => event.type === 'media.closed' && event.forced && event.problems?.length === 1))
  })

  test('a leftover request that never answers cannot hold media shutdown', { skip: unpinnedMedia }, async () => {
    const root = tempProject({ 'retest.config.ts': `import { chromium, defineConfig } from '@rehearsal-labs/retest'; export default defineConfig({apps:{web:chromium({baseUrl:'http://127.0.0.1:4173',executablePath:'/fake/chrome'})},recording:{record:true}})`, 'tests/one.retest.ts': `import { expect,test } from '@rehearsal-labs/retest'; test('one', async({page})=>{await page.goto('/');await expect(page.getByTestId('save-task')).toBeVisible()})` })
    const previous = await recordProject(root, { files: ['tests/one.retest.ts'], startMedia: fakeMediaStarter().start })
    const current = newRunFolder()
    const old = join(dirname(current), 'old')
    renameSync(previous.folder, old)
    rmSync(join(old, 'result.json'))
    const goneOwner = await endedPid()
    writeFileSync(join(old, 'events.jsonl'), previous.events.map((event) => JSON.stringify(event.type === 'media.started' ? { ...event, media: { ...event.media, owner: { startTimeVersion: 1, pid: goneOwner, startedAt: 'Thu Jan 1 00:00:00 1970' } } } : event)).join('\n') + '\n')
    const requested = Promise.withResolvers<void>()
    const fake = fakeMediaStarter()
    const media = new RunMedia({
      location: { executable: '/fake/media' },
      start: async (location, budget) => {
        const process = await fake.start(location, budget)
        process.leftovers = () => { requested.resolve(); return new Promise(() => undefined) }
        return process
      },
      emit: () => undefined,
      timeouts: { start: 1000, close: 20, leftovers: 20 },
      runFolder: current,
    })
    await media.acquire()
    const timer = setTimeout(() => requested.reject(new Error('the owned leftover request never started')), 1000)
    try { await requested.promise } finally { clearTimeout(timer) }
    const finished = Promise.withResolvers<'hung'>()
    const bound = setTimeout(() => finished.resolve('hung'), 1500)
    try { assert.equal(await Promise.race([media.close(), finished.promise]), undefined) }
    finally { clearTimeout(bound) }
    assert.equal(fake.started[0]?.closes, 1)
  })

  test('recording start retains the actual capture mode when availability changes after start', { skip: unpinnedMedia }, async (t) => {
    t.mock.method(FramedPage.prototype, 'frameSource', (identity: Parameters<typeof FramedPage.prototype.frameSource>[0]) => {
      const source = new FakeFrameSource(identity, 20)
      let reads = 0
      source.availability = () => ++reads === 1 ? { available: true, mode: 'screenshot-loop' } : { available: false, reason: 'availability changed' }
      const start = source.start.bind(source)
      source.start = async (capture) => { await start(capture); return { ok: true, mode: 'screenshot-loop' } }
      const stop = source.stop.bind(source)
      source.stop = async () => ({ ...await stop(), mode: 'screenshot-loop' })
      return source
    })
    const root = tempProject({ 'retest.config.ts': `import { chromium, defineConfig } from '@rehearsal-labs/retest'; export default defineConfig({apps:{web:chromium({baseUrl:'http://127.0.0.1:4173',executablePath:'/fake/chrome'})},recording:{record:true}})`, 'tests/one.retest.ts': `import { expect,test } from '@rehearsal-labs/retest'; test('one', async({page})=>{await page.goto('/');await expect(page.getByTestId('save-task')).toBeVisible()})` })
    const run = await recordProject(root, { files: ['tests/one.retest.ts'], startMedia: fakeMediaStarter().start })
    const began = run.events.find((event) => event.type === 'recording.started')
    assert.ok(began?.type === 'recording.started')
    assert.equal(began.mode, 'screenshot-loop')
    assert.equal(run.result.files[0]?.tests[0]?.recordings?.[0]?.mode, 'screenshot-loop')
  })

  test('cancellation while media readiness is pending starts no recording or UI capture afterwards', { skip: unpinnedMedia }, async () => {
    const root = tempProject({ 'retest.config.ts': `import { chromium, defineConfig } from '@rehearsal-labs/retest'; export default defineConfig({apps:{web:chromium({baseUrl:'http://127.0.0.1:4173',executablePath:'/fake/chrome'})},recording:{record:true}})`, 'tests/one.retest.ts': `import {test} from '@rehearsal-labs/retest'; test('one',async({page})=>{await page.goto('/')})` })
    const fake = fakeMediaStarter()
    const controller = new AbortController()
    const run = await recordProject(root, {
      files: ['tests/one.retest.ts'],
      signal: controller.signal,
      startMedia: async (location, budget) => {
        const process = await fake.start(location, budget)
        const ready = process.ready.bind(process)
        process.ready = async () => { controller.abort('SIGINT'); return ready(budget) }
        return process
      },
    })
    assert.equal(run.result.exitCode, 130)
    assert.equal(fake.started[0]?.recordings.length, 0)
    assert.equal(run.browsers.flatMap((browser) => browser.framed.flatMap((page) => page.sources)).length, 0)
    assert.equal(fake.started[0]?.closes, 1)
    assert.equal(run.result.files[0]?.tests[0]?.evidenceStatus?.state, 'unavailable')
  })

  test('a discovery refusal is a named setup failure, starts no media and preserves the test outcome', { skip: unpinnedMedia }, async (t) => {
    const root = tempProject({ 'retest.config.ts': `import { chromium, defineConfig } from '@rehearsal-labs/retest'; export default defineConfig({apps:{web:chromium({baseUrl:'http://127.0.0.1:4173',executablePath:'/fake/chrome'})},recording:{record:true}})`, 'tests/one.retest.ts': `import { expect,test } from '@rehearsal-labs/retest'; test('one', async({page})=>{await page.goto('/');await expect(page.getByTestId('save-task')).toBeVisible()})` })
    const home = await mkdtemp(join(tmpdir(), 'retest-run-damaged-cache-'))
    t.after(() => rm(home, { recursive: true, force: true }))
    const env = { HOME: home, LOCALAPPDATA: home, PATH: '' }
    const folder = mediaFolder(env, mediaTarget() ?? assert.fail('host target')) ?? assert.fail('cache folder')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'build.json'), '{')
    const fake = fakeMediaStarter()
    let discoveries = 0
    const run = await recordProject(root, { files: ['tests/one.retest.ts'], startMedia: fake.start, discoverMedia: async (_given, _env, timeoutMs) => { discoveries++; return discoverMediaLocation(undefined, env, timeoutMs) } })
    assert.equal(discoveries, 1)
    assert.equal(fake.started.length, 0)
    assert.equal(run.result.files[0]?.tests[0]?.status, 'passed')
    assert.equal(run.result.files[0]?.tests[0]?.recordings?.[0]?.status, 'unavailable')
    assert.equal(run.result.files[0]?.tests[0]?.recordings?.[0]?.gaps[0]?.code, 'media_unavailable')
    assert.match(run.result.files[0]?.tests[0]?.recordings?.[0]?.gaps[0]?.message ?? '', /not JSON/)
    assert.ok((run.result.files[0]?.tests[0]?.recordings?.[0]?.gaps[0]?.message ?? '').includes(folder))
    assert.ok(run.events.some((event) => event.type === 'media.failed' && event.code === 'media_unavailable'))
  })

  test('recording off never calls media discovery', async () => {
    const root = tempProject({ 'retest.config.ts': `import { chromium, defineConfig } from '@rehearsal-labs/retest'; export default defineConfig({apps:{web:chromium({baseUrl:'http://127.0.0.1:4173',executablePath:'/fake/chrome'})}})`, 'tests/one.retest.ts': `import { expect,test } from '@rehearsal-labs/retest'; test('one', async({page})=>{await page.goto('/');await expect(page.getByTestId('save-task')).toBeVisible()})` })
    let discoveries = 0
    const run = await recordProject(root, { files: ['tests/one.retest.ts'], discoverMedia: async () => { discoveries++; return 'must not be called' } })
    assert.equal(discoveries, 0)
    assert.equal(run.result.files[0]?.tests[0]?.status, 'passed')
  })

  test('a never-settling discovery is abandoned with unavailable evidence and close proceeds', async () => {
    const events: EventBody[] = []
    const media = new RunMedia({ location: () => new Promise(() => undefined), start: fakeMediaStarter().start, emit: (event) => void events.push(event), timeouts: { start: 10, close: 10, leftovers: 10 }, runFolder: newRunFolder() })
    const timer = Promise.withResolvers<'hung'>()
    const handle = setTimeout(() => timer.resolve('hung'), 100)
    try {
      const acquired = await Promise.race([media.acquire(), timer.promise])
      assert.ok(acquired !== 'hung' && !acquired.ok)
      assert.match(acquired.message, /discovery.*(deadline|budget)/i)
      assert.equal(await Promise.race([media.close(), timer.promise]), undefined)
      assert.ok(events.some((event) => event.type === 'media.failed' && /discovery/i.test(event.message)))
    } finally { clearTimeout(handle) }
  })

  test('a never-settling starter cannot hold startup or shutdown', async () => {
    const media = new RunMedia({ location: { executable: '/fake/media' }, start: () => new Promise(() => undefined), emit: () => undefined, timeouts: { start: 10, close: 10, leftovers: 10 }, runFolder: newRunFolder() })
    const timer = Promise.withResolvers<'hung'>()
    const handle = setTimeout(() => timer.resolve('hung'), 100)
    try {
      const acquisition = media.acquire()
      await Promise.resolve()
      const closed = media.close()
      assert.ok(await Promise.race([acquisition, timer.promise]) !== 'hung', 'startup ignored cancellation and its budget')
      assert.notEqual(await Promise.race([closed, timer.promise]), 'hung', 'close awaited the starter without a bound')
    } finally { clearTimeout(handle) }
  })

  test('discovery and starter share the setup budget rather than restarting it', async () => {
    const fake = fakeMediaStarter()
    let passedBudget = 0
    const media = new RunMedia({ location: async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return { executable: '/fake/media' } }, start: async (location, budget) => { passedBudget = budget; return fake.start(location, budget) }, emit: () => undefined, timeouts: { start: 80, close: 20, leftovers: 20 }, runFolder: newRunFolder() })
    try {
      await media.acquire()
      assert.ok(passedBudget > 0 && passedBudget < 80, `starter received a fresh budget of ${passedBudget}`)
    } finally { await media.close() }
  })

  test('a run abort interrupts an uncooperative starter and a late process is closed', async () => {
    const fake = fakeMediaStarter()
    const started = Promise.withResolvers<Awaited<ReturnType<typeof fake.start>>>()
    const signal = new AbortController()
    const media = new RunMedia({ location: { executable: '/fake/media' }, start: () => started.promise, signal: signal.signal, emit: () => undefined, timeouts: { start: 1000, close: 20, leftovers: 20 }, runFolder: newRunFolder() })
    const acquisition = media.acquire()
    await Promise.resolve()
    signal.abort()
    const bound = Promise.withResolvers<'hung'>()
    const handle = setTimeout(() => bound.resolve('hung'), 100)
    try {
      assert.notEqual(await Promise.race([acquisition, bound.promise]), 'hung')
    } finally {
      started.resolve(await fake.start({ executable: '/fake/media' }, 20))
      await media.close()
      clearTimeout(handle)
    }
    assert.equal(fake.started[0]?.closes, 1)
  })

  test('a stuck media close reports uncertainty within the cleanup budget', { skip: unpinnedMedia }, async () => {
    const fake = fakeMediaStarter({ closeHangs: true })
    const media = new RunMedia({ location: { executable: '/fake/media' }, start: fake.start, emit: () => undefined, timeouts: { start: 1000, close: 10, leftovers: 10 }, runFolder: newRunFolder() })
    assert.equal((await media.acquire()).ok, true)
    const bound = Promise.withResolvers<'hung'>()
    const handle = setTimeout(() => bound.resolve('hung'), 100)
    try {
      const closed = await Promise.race([media.close(), bound.promise])
      assert.ok(closed !== 'hung' && closed?.class === 'cleanup_failed')
      assert.match(closed.message, /cleanup budget|unknown/i)
    } finally { clearTimeout(handle) }
  })

  test('run cancellation also interrupts a media close already waiting', { skip: unpinnedMedia }, async () => {
    const fake = fakeMediaStarter()
    const signal = new AbortController()
    const closing = Promise.withResolvers<void>()
    const media = new RunMedia({
      location: { executable: '/fake/media' },
      start: async (location, budget) => {
        const process = await fake.start(location, budget)
        process.close = () => { closing.resolve(); return new Promise(() => undefined) }
        return process
      },
      signal: signal.signal,
      emit: () => undefined,
      timeouts: { start: 1000, close: 1000, leftovers: 10 },
      runFolder: newRunFolder(),
    })
    assert.equal((await media.acquire()).ok, true)
    const close = media.close()
    await closing.promise
    signal.abort()
    const bound = Promise.withResolvers<'hung'>()
    const handle = setTimeout(() => bound.resolve('hung'), 100)
    try {
      const closed = await Promise.race([close, bound.promise])
      assert.ok(closed !== 'hung' && closed?.class === 'cleanup_failed')
      assert.match(closed.message, /cancelled|unknown/i)
    } finally { clearTimeout(handle) }
  })
})

// ---------------------------------------------------------------------------
// Evidence status aggregation, recording gaps, and capture provenance
// ---------------------------------------------------------------------------

describe('evidence status and recording records', () => {
  const identity = { testId: 'a.retest.ts > saves', attemptId: 'k3v9q0x2mb', app: 'web', sessionId: 'k3v9q0x2mb:web' }
  const place = { identity, sequence: 1, recordingId: 'k3v9q0x2mb-1-1' }
  const recordingIdentity = { runId: 'run-1', ...identity }

  const started: Started = {
    type: 'started', recordingId: place.recordingId, identity: recordingIdentity, codec: 'h264', container: 'mp4', encoder: 'libx264', encoderVersion: '9.0.2',
    encoderPid: 4242, path: '/runs/r/artifacts/k3v9q0x2mb/web-1/recording-1.mp4', route: 'decoded', width: 1280, height: 720, fps: 10,
    queueFrames: 60, queueBytes: 67108864, maxGapMs: 1800000, maxDurationMs: 1800000, stallMs: 10000,
  }

  function ended(overrides: Partial<Ended> = {}): Ended {
    return {
      type: 'ended', recordingId: place.recordingId, identity: recordingIdentity, status: 'ok', message: 'Wrote the video.', path: started.path,
      frames: { received: 30, shown: 26, superseded: 4, dropped: 0, outOfOrder: 0, outOfRange: 0, undecodable: 0, duplicate: 0, unprocessed: 0, resized: 30 },
      firstTimestampUs: 80_239, framesBeforeFirst: 0, gaps: [], gapsShortened: 0, endClipped: false, outputFrames: 30, durationUs: 3_000_000, bytesReceived: 1000,
      bytesToEncoder: 1000, queue: { peakFrames: 2, peakBytes: 2000, saturated: 0 }, captureGaps: [], captureGapsReported: 0, evidence: { status: 'complete', reasons: [] },
      frameMapEntries: 30, frameMapOmitted: 0, frameMap: [], ...overrides,
    }
  }

  function report(overrides: Partial<SourceRecording> = {}): SourceRecording {
    return {
      source: 'chromium', identity, status: 'ended', stoppedBy: 'signal', started, ended: ended(),
      capture: { mode: 'screencast', requestedFps: 10, delivered: 51, superseded: 21, dropped: 0, problems: [] },
      frames: { delivered: 30, sent: 30, dropped: 0, notSent: 0, withheld: 0, refused: { identity: 0, timestamp: 0, clock: 0, outOfOrder: 0, outOfRange: 0, tooLarge: 0, empty: 0 } },
      gaps: { reported: 0, sent: 0, notSent: 0, refused: 0, withheldStretches: 0, withheldUs: 0 }, problems: [], ...overrides,
    }
  }

  function withoutEnding(value: SourceRecording): SourceRecording { const { ended: _ended, ...rest } = value; return rest }
  function withoutStart(value: SourceRecording): SourceRecording { const { started: _started, ...rest } = withoutEnding(value); return rest }
  function withoutCapture(value: SourceRecording): SourceRecording { const { capture: _capture, ...rest } = value; return rest }
  function withoutPath(value: Ended): Ended { const { path: _path, ...rest } = value; return rest }

  const facts = { path: 'artifacts/k3v9q0x2mb/web-1/recording-1.mp4', withheldBeforeSending: 0, mediaLost: false }

  function valid(record: RecordingRecord): RecordingRecord {
    const parsed = parse(recordingRecordSchema, record)
    assert.ok(parsed.ok, parsed.ok ? '' : JSON.stringify(parsed.issues))
    return record
  }

  describe('a recording as it ended', () => {
    test('a whole video is complete, with its identity, its video, its frames and the clock that lays events over it', () => {
      const record = valid(endedRecording(place, report(), facts))
      assert.equal(record.status, 'complete')
      assert.deepEqual(record.gaps, [])
      assert.deepEqual({ testId: record.testId, attemptId: record.attemptId, app: record.app, sessionId: record.sessionId, sequence: record.sequence }, { ...identity, sequence: 1 })
      assert.equal(record.path, facts.path)
      assert.deepEqual(record.video, { codec: 'h264', container: 'mp4', width: 1280, height: 720, fps: 10, outputFrames: 30, durationUs: 3_000_000 })
      assert.deepEqual(record.clock, { capture: 'run_us', videoZeroUs: 80_239, durationUs: 3_000_000, shortened: [], shortenedCount: 0 })
      assert.equal(record.stoppedBy, 'attempt_ended')
      assert.equal(record.mode, 'screencast')
    })

    test('superseded frames are no loss, and frames the policy withheld make the video partial, never dropped', () => {
      const withheld = report({ frames: { ...report().frames, delivered: 40, withheld: 10 }, gaps: { reported: 1, sent: 1, notSent: 0, refused: 0, withheldStretches: 1, withheldUs: 900_000 }, ended: ended({ evidence: { status: 'partial', reasons: ['capture_gaps'] }, captureGapsReported: 1 }) })
      const record = valid(endedRecording(place, withheld, { ...facts, withheldBeforeSending: 3 }))
      assert.equal(record.status, 'partial')
      assert.deepEqual(record.gaps.map((gap) => gap.code), ['pixels_withheld'])
      assert.deepEqual(record.frames, { delivered: 43, sent: 30, dropped: 0, notSent: 0, withheld: 13, refused: 0 })
      assert.deepEqual(record.withheld, { stretches: 1, durationUs: 900_000 })
      assert.equal(record.media?.dropped, 0)
    })

    test('a capture that ended before the attempt did leaves a partial video that says why', () => {
      const lost = report({ stoppedBy: 'source', capture: { ...report().capture!, endedEarly: "The page's session ended: the target detached." } })
      const record = valid(endedRecording(place, lost, facts))
      assert.equal(record.status, 'partial')
      assert.deepEqual(record.gaps.map((gap) => gap.code), ['capture_ended_early'])
      assert.match(record.gaps[0]?.message ?? '', /target detached/)
    })

    test("the media process's own reasons and frames lost on the way are each named", () => {
      const lossy = report({ frames: { ...report().frames, dropped: 2, notSent: 1, refused: { ...report().frames.refused, clock: 1 } }, ended: ended({ evidence: { status: 'partial', reasons: ['frames_dropped', 'gaps_shortened'] }, gapsShortened: 1 }) })
      const record = valid(endedRecording(place, lossy, facts))
      assert.equal(record.status, 'partial')
      assert.deepEqual(record.gaps.map((gap) => gap.code), ['frames_dropped', 'gaps_shortened', 'frames_not_sent', 'frames_refused'])
    })

    test('a recording lost with its media process is unavailable, names the loss and a kept partial file, and claims no video', () => {
      const lost = withoutEnding(report({ status: 'lost', reason: 'the media process ended with signal SIGKILL' }))
      const record = valid(endedRecording(place, lost, { ...facts, path: undefined, partialPath: 'artifacts/k3v9q0x2mb/web-1/recording-1.mp4.partial', mediaLost: true }))
      assert.equal(record.status, 'unavailable')
      assert.equal(record.path, undefined)
      assert.equal(record.partialPath, 'artifacts/k3v9q0x2mb/web-1/recording-1.mp4.partial')
      assert.deepEqual(record.gaps.map((gap) => gap.code), ['media_process_lost'])
      assert.match(record.gaps[0]?.message ?? '', /whether it plays was not checked/)
    })

    test('a recording whose ending never came, with the process still there, is lost by its own name', () => {
      const record = valid(endedRecording(place, withoutEnding(report({ status: 'lost', reason: 'no ending within 15000 ms' })), { ...facts, path: undefined }))
      assert.deepEqual(record.gaps.map((gap) => gap.code), ['recording_lost'])
    })

    test("an ending without a video takes the media process's reasons", () => {
      const record = valid(endedRecording(place, report({ ended: withoutPath(ended({ status: 'deadline_exceeded', evidence: { status: 'unavailable', reasons: ['deadline_exceeded'] } })) }), { ...facts, path: undefined }))
      assert.equal(record.status, 'unavailable')
      assert.deepEqual(record.gaps.map((gap) => gap.code), ['deadline_exceeded'])
    })

    test('a source that could not capture, and a target with no frame source, are unavailable by name', () => {
      assert.deepEqual(valid(endedRecording(place, withoutStart(report({ status: 'unavailable', reason: 'The page is gone.' })), facts)).gaps.map((gap) => gap.code), ['capture_unavailable'])
      const none = valid(unstartedRecording(place, 'no_frame_source', 'Retest has no frame source for WebKit pages yet, so this session was not recorded.'))
      assert.equal(none.status, 'unavailable')
      assert.deepEqual(none.gaps, [{ code: 'no_frame_source', message: 'Retest has no frame source for WebKit pages yet, so this session was not recorded.', app: 'web', sessionId: identity.sessionId }])
    })
  })

  describe("an attempt's evidence and the run's", () => {
    const complete = endedRecording(place, report(), facts)
    const partial = endedRecording(place, report({ stoppedBy: 'source' }), facts)
    const missing = unstartedRecording(place, 'media_unavailable', 'No media binary is named.')

    test('an attempt is complete, partial, unavailable or not requested from its recordings', () => {
      assert.deepEqual(attemptEvidence([complete], []), { state: 'complete' })
      assert.equal(attemptEvidence([complete, missing], []).state, 'partial')
      assert.equal(attemptEvidence([missing], []).state, 'unavailable')
      assert.deepEqual(attemptEvidence([], [{ code: 'screenshot_failed', message: 'gone' }]), { state: 'not_requested' })
      assert.deepEqual(attemptEvidence([complete], [{ code: 'screenshot_withheld', message: 'withheld' }]).gaps?.map((gap) => gap.code), ['screenshot_withheld'])
    })

    const testWith = (state: 'complete' | 'partial' | 'unavailable' | 'not_requested', status: TestResult['status'] = 'passed'): TestResult => ({
      testId: 't', name: 't', file: 'a.retest.ts', location: { file: 'a.retest.ts', line: 1, column: 1 }, attemptId: 'a', status, durationMs: 1, assertionCount: 1, evidence: [], evidenceStatus: { state },
    })

    test('the run counts its attempts and is only complete when every attempt that asked got all of it', () => {
      assert.deepEqual(runEvidence([testWith('complete'), testWith('not_requested')], [], false), { state: 'complete', attempts: { complete: 1, partial: 0, unavailable: 0, notRequested: 1 } })
      assert.equal(runEvidence([testWith('complete'), testWith('partial')], [], false).state, 'partial')
      assert.equal(runEvidence([testWith('unavailable')], [], true).state, 'unavailable')
      assert.equal(runEvidence([testWith('not_requested')], [], false).state, 'not_requested')
      assert.equal(partial.status, 'partial')
    })

    test('required evidence that is missing fails the run with its own class, and never a test', () => {
      assert.equal(evidenceFailure(runEvidence([testWith('complete')], [], true)), undefined)
      assert.equal(evidenceFailure(runEvidence([testWith('partial')], [], false)), undefined)
      const lacking = evidenceFailure(runEvidence([testWith('complete'), testWith('unavailable')], [], true))
      assert.equal(lacking?.class, 'evidence_incomplete')
      assert.match(lacking?.message ?? '', /1 attempt lacks some of it \(0 partial, 1 unavailable\)/)
    })

    test('the run ends with exit 2 and its own failure while every test keeps its outcome; a failed test still exits 1', () => {
      const lacking = evidenceFailure(runEvidence([testWith('unavailable')], [], true))
      assert.ok(lacking !== undefined)
      const files = (status: TestResult['status']): FileResult[] => [{ file: 'a.retest.ts', collection: 'ok', tests: [testWith('unavailable', status)] }]
      const passedRun = runOutcome({ stoppedBy: undefined, runFailures: [], outputFailures: [], evidenceFailure: lacking, files: files('passed') })
      assert.deepEqual({ status: passedRun.status, exitCode: passedRun.exitCode, complete: passedRun.complete, failure: passedRun.failure?.class, passed: passedRun.counts.passed }, { status: 'error', exitCode: 2, complete: false, failure: 'evidence_incomplete', passed: 1 })
      const failedRun = runOutcome({ stoppedBy: undefined, runFailures: [], outputFailures: [], evidenceFailure: lacking, files: files('failed') })
      assert.deepEqual({ exitCode: failedRun.exitCode, failed: failedRun.counts.failed }, { exitCode: 1, failed: 1 })
      const plain = runOutcome({ stoppedBy: undefined, runFailures: [], outputFailures: [], files: files('passed') })
      assert.deepEqual({ exitCode: plain.exitCode, complete: plain.complete, failure: plain.failure }, { exitCode: 0, complete: true, failure: undefined })
    })
  })

  describe('capture losses that the encoder cannot see', () => {
    test('a dropped source frame makes a usable video partial', () => {
      const record = endedRecording(place, report({ capture: { ...report().capture!, dropped: 1, problems: ['screenshot failed'] } }), facts)
      assert.equal(record.status, 'partial')
      assert.ok(record.gaps.some((gap) => gap.code === 'capture_incomplete'))
    })

    test('a capture whose stop timed out cannot claim complete evidence', () => {
      const record = endedRecording(place, withoutCapture(report({ problems: ['The capture did not stop within its budget.'] })), facts)
      assert.equal(record.status, 'partial')
      assert.ok(record.gaps.some((gap) => gap.code === 'capture_incomplete'))
    })

    test('a refused capture gap cannot disappear from evidence status', () => {
      const record = endedRecording(place, report({ gaps: { ...report().gaps, reported: 1, refused: 1 } }), facts)
      assert.equal(record.status, 'partial')
    })
  })

  test('an encoder capture gap remains partial even when the source did not count it', () => {
    const record = endedRecording(place, report({ ended: ended({ captureGapsReported: 1, evidence: { status: 'partial', reasons: ['capture_gaps'] } }) }), facts)
    assert.equal(record.status, 'partial')
    assert.ok(record.gaps.some((gap) => gap.code === 'capture_gaps'))
  })

  test('a media ending that says incomplete cannot become complete through missing reasons', () => {
    const record = endedRecording(place, report({ ended: ended({ evidence: { status: 'partial', reasons: [] } }) }), facts)
    assert.equal(record.status, 'partial')
    assert.ok(record.gaps.length > 0)
  })

  for (const status of ['partial', 'unavailable'] as const) {
    test(`a reasonless recording stays ${status} when attempt evidence is aggregated`, () => {
      const record = valid({ ...unstartedRecording(place, 'media_unavailable', 'missing'), status, gaps: [] })
      const evidence = attemptEvidence([record], [])
      assert.equal(evidence.state, status)
      assert.deepEqual(evidence.gaps?.map((gap) => gap.code), ['capture_incomplete'])
      assert.deepEqual([evidence.gaps?.[0]?.app, evidence.gaps?.[0]?.sessionId], [identity.app, identity.sessionId])
      assert.match(evidence.gaps?.[0]?.message ?? '', /without a specific reason/)
    })
  }

  test('recording records preserve arrival clock provenance, achieved cadence and screenshot latency', () => {
    const capture = { mode: 'screenshot-loop' as const, requestedFps: 10, delivered: 30, superseded: 0, dropped: 0, problems: [], achievedFps: 8.5, clockMapping: { timestamp: 'run-arrival' as const, targetClock: 'not-used' as const, imageRead: 'request-to-arrival' as const }, captureMs: { count: 30, minMs: 1, meanMs: 3, maxMs: 9 } }
    const record = valid(endedRecording(place, report({ capture }), facts))
    assert.deepEqual(record.capture, { clockMapping: capture.clockMapping, achievedFps: 8.5, captureMs: capture.captureMs })
    assert.equal(record.clock?.timestamp, 'host-arrival')
    const unavailable = valid(endedRecording(place, withoutEnding(report({ status: 'lost', capture })), { ...facts, path: undefined }))
    assert.deepEqual(unavailable.capture, record.capture, 'loss of video must retain observed source provenance')
    assert.equal(parse(recordingRecordSchema, { ...record, capture: { clockMapping: { ...capture.clockMapping, timestamp: 'target-paint' } } }).ok, false)
  })
})

// ---------------------------------------------------------------------------
// EventLog ordering, durability, and reporter isolation
// ---------------------------------------------------------------------------

describe('EventLog', () => {
  const started: EventBody = { type: 'browser.started', product: 'Chrome', version: '140', userAgent: 'Chrome/140', pid: 4242, executablePath: '/opt/chromium/chrome' }

  const newStore = (): RunStore => RunStore.create(tempFolder('events-'))

  function newLog(reporters: Reporter[], store = newStore()): { log: EventLog; store: RunStore; failures: Failure[] } {
    const failures: Failure[] = []
    let elapsed = 0
    const log = new EventLog({ runId: 'run-1', store, reporters, elapsedMs: () => elapsed++, onFailure: (problem) => failures.push(problem) })
    return { log, store, failures }
  }

  function recorder(seen: string[], name: string, delayMs = 0): Reporter {
    return {
      name,
      async onEvent(event: RetestEvent) {
        await sleep(delayMs)
        seen.push(`${name}:${event.sequence}`)
      },
      onRunEnd() {
        seen.push(`${name}:end`)
      },
    }
  }

  test('stamps events in order and writes each before reporters see it', async () => {
    const store = newStore()
    const linesOnDisk: number[] = []
    const reporter: Reporter = {
      name: 'counting',
      onEvent: () => {
        linesOnDisk.push(readFileSync(join(store.directory, 'events.jsonl'), 'utf8').split('\n').length - 1)
      },
      onRunEnd: () => undefined,
    }
    const { log } = newLog([reporter], store)
    const first = log.emit(started)
    const second = log.emit(started)
    await log.flush()
    assert.deepEqual([first.schemaVersion, first.runId, first.sequence, first.elapsedMs], [1, 'run-1', 0, 0])
    assert.deepEqual([second.sequence, second.elapsedMs], [1, 1])
    assert.match(first.time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    assert.ok((linesOnDisk[0] ?? 0) >= 1, 'the first event was on disk before the reporter ran')
    assert.equal(linesOnDisk.length, 2)
    store.close()
  })

  test('awaits each reporter in order for each event, even when one is slow', async () => {
    const seen: string[] = []
    const { log, store } = newLog([recorder(seen, 'slow', 20), recorder(seen, 'fast')])
    log.emit(started)
    log.emit(started)
    await log.flush()
    assert.deepEqual(seen, ['slow:0', 'fast:0', 'slow:1', 'fast:1'])
    store.close()
  })

  test('a reporter that throws is dropped, the others go on, and the run is told once, by its name', async () => {
    const seen: string[] = []
    let calls = 0
    const broken: Reporter = {
      name: 'terminal',
      onEvent: () => {
        calls++
        throw new Error('stdout closed')
      },
      onRunEnd: () => undefined,
    }
    const { log, store, failures } = newLog([broken, recorder(seen, 'kept')])
    log.emit(started)
    log.emit(started)
    await log.flush()
    assert.equal(calls, 1)
    assert.deepEqual(seen, ['kept:0', 'kept:1'])
    assert.deepEqual(failures, [{ class: 'reporting_failed', message: 'The terminal reporter failed on browser.started: stdout closed' }])
    assert.deepEqual(log.failures, failures)
    store.close()
  })

  test('a failure at the end of the run is recorded too', async () => {
    const { log, store, failures } = newLog([
      {
        name: 'summary',
        onEvent: () => undefined,
        onRunEnd: async () => {
          throw new Error('disk full')
        },
      },
    ])
    const result: RunResult = {
      schemaVersion: 1,
      runId: 'run-1',
      retestVersion: '0.0.0',
      startedAt: '',
      finishedAt: '',
      complete: true,
      status: 'passed',
      exitCode: 0,
      durationMs: 0,
      browser: null,
      counts: { passed: 0, failed: 0, error: 0, notRun: 0, inconclusive: 0 },
      files: [],
    }
    await log.end(result)
    assert.equal(failures[0]?.message, 'The summary reporter failed on the end of the run: disk full')
    store.close()
  })

  test('an events file that cannot be written is a reporting failure, and reporters still hear of events', async () => {
    const seen: string[] = []
    const { log, store, failures } = newLog([recorder(seen, 'kept')])
    store.close()
    log.emit(started)
    log.emit(started)
    await log.flush()
    assert.equal(failures.length, 1)
    assert.match(failures[0]?.message ?? '', /^Retest could not write events\.jsonl: /)
    assert.deepEqual(seen, ['kept:0', 'kept:1'])
  })

  test('keeps every different failure in order, each once', async () => {
    const broken = (name: string): Reporter => ({
      name,
      onEvent: () => {
        throw new Error('gone')
      },
      onRunEnd: () => undefined,
    })
    const { log, store, failures } = newLog([broken('first'), broken('second')])
    log.emit(started)
    await log.flush()
    log.reportFailure({ class: 'reporting_failed', message: 'Retest could not keep the output of a.retest.ts: gone' })
    log.reportFailure({ class: 'reporting_failed', message: 'Retest could not keep the output of a.retest.ts: gone' })
    assert.deepEqual(
      log.failures.map((failure) => failure.message),
      [
        'The first reporter failed on browser.started: gone',
        'The second reporter failed on browser.started: gone',
        'Retest could not keep the output of a.retest.ts: gone',
      ],
    )
    assert.deepEqual(failures, log.failures)
    store.close()
  })

  test('emitPersisted returns append success, then false for a failed store and every later event', async () => {
    const { log, store, failures } = newLog([])
    assert.equal(log.emitPersisted(started), true)
    store.close()
    assert.equal(log.emitPersisted(started), false)
    assert.equal(log.emitPersisted(started), false)
    await log.flush()
    assert.equal(failures.length, 1)
    assert.equal(failures[0]?.class, 'reporting_failed')
  })
})

// ---------------------------------------------------------------------------
// Failure screenshots & diagnostics interruption
// ---------------------------------------------------------------------------

describe('the failure screenshot', () => {
  const testId = 'tests/orders.retest.ts > opens the order'
  const attemptId = 'k3v9q0x2mb'
  const cleanupMs = defaultTimeouts.cleanup

  type Capturing = { evidence: Promise<Evidence[]>; settled: () => boolean; messages: () => string[]; captured: () => number }
  type Case = { opening: boolean; hangs: boolean }

  async function settle(): Promise<void> {
    for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve))
  }

  async function capturing(t: TestContext, { opening, hangs }: Case): Promise<Capturing> {
    const store = RunStore.create(newRunFolder())
    t.after(() => store.close())
    const browser = new FakeBrowser({ screenshotHangs: hangs }, { executablePath: '/fake/chromium', logFile: '/dev/null', headless: true })
    const page = await browser.newPage({}, defaultTimeouts.setup)
    page.navigating = opening
    const emitted: EventBody[] = []
    const context: PagesContext = {
      store,
      timeouts: { ...defaultTimeouts },
      stopped: new Promise(() => {}),
      interruption: () => undefined,
      connected: () => true,
      release: () => {},
      named: false,
      emit: (body) => {
        emitted.push(body)
      },
      redact: (text) => text,
      testId,
      attemptId,
    }
    const runtime = { kind: 'web', engine: 'chromium', product: browser.product, version: browser.version, executablePath: browser.executablePath, processIds: [browser.pid] } as const
    const session: SessionIdentity = { sessionId: `${attemptId}:page`, owner: { runId: 'run', testId, attemptId, app: 'page' }, runtime }
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let settled = false
    const evidence = captureFailure(context, [{ app: 'page', page, browser, touch: false, session }]).finally(() => {
      settled = true
    })
    await settle()
    const messages = (): string[] => emitted.flatMap((body) => (body.type === 'evidence.failed' ? [body.message] : []))
    const captured = (): number => emitted.filter((body) => body.type === 'evidence.captured').length
    return { evidence, settled: () => settled, messages, captured }
  }

  async function waitsTheBudget(t: TestContext, capture: Capturing): Promise<void> {
    assert.equal(capture.settled(), false, 'the capture waits for its picture')
    t.mock.timers.tick(cleanupMs - 1)
    await settle()
    assert.equal(capture.settled(), false, 'it is still waiting a millisecond before the cleanup budget is over')
    t.mock.timers.tick(1)
    await settle()
    assert.equal(capture.settled(), true)
    assert.deepEqual(await capture.evidence, [])
    assert.deepEqual(capture.messages(), [`Taking a screenshot took longer than ${cleanupMs} ms.`])
  }

  test('a page whose picture never comes is waited for within the cleanup budget, then says why it has none', async (t) => {
    await waitsTheBudget(t, await capturing(t, { opening: false, hangs: true }))
  })

  test('a page still opening another document is waited for no longer than the cleanup budget', async (t) => {
    await waitsTheBudget(t, await capturing(t, { opening: true, hangs: true }))
  })

  test('a page still opening another document keeps the picture it gives', async (t) => {
    const capture = await capturing(t, { opening: true, hangs: false })
    assert.equal(capture.settled(), true, 'the picture came before the clock moved')
    assert.equal((await capture.evidence).length, 1)
    assert.deepEqual([capture.captured(), capture.messages()], [1, []])
  })

  test("each web engine's page names its own protocol's capture, and a native session names its own source", () => {
    const web = (engine: 'chromium' | 'firefox' | 'webkit') => ({ kind: 'web' as const, engine, product: engine, version: '1', executablePath: `/fake/${engine}`, processIds: [] })
    assert.deepEqual((['chromium', 'firefox', 'webkit'] as const).map((engine) => screenshotSource(web(engine))), ['chromium', 'firefox', 'webkit'])
    for (const name of ['firefox', 'webkit']) assert.equal(parse(captureSourceNameSchema, name).ok, true)
  })
})

describe('diagnostics interruption', () => {
  for (const capture of [true, false]) {
    test(`interrupted opening names every prepared web session, capture ${capture}`, async () => {
      const root = tempProject({
        'retest.config.ts': `import { chromium, defineConfig } from '@rehearsal-labs/retest'; export default defineConfig({ apps: { web: chromium({baseUrl:'http://127.0.0.1:4173',executablePath:'/fake/chrome'}), admin: chromium({baseUrl:'http://127.0.0.1:4173',executablePath:'/fake/chrome'}) }, diagnostics: { capture: ${capture}, requireComplete: ${capture} } })`,
        'tests/one.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'; test('one', { apps: ['web', 'admin'] }, () => expect(1).toBe(1))`,
      })
      const controller = new AbortController()
      const reason = { class: 'interrupted', message: 'stopped while opening' } as const
      let openings = 0
      const run = await runProject(root, { files: ['tests/one.retest.ts'], signal: controller.signal, fake: { holdOpening: async () => { openings++; controller.abort(reason) } } })
      const stopped = run.result.files[0]?.tests[0] ?? assert.fail('one interrupted test')
      assert.equal(openings, 1, 'no second page is opened after cancellation')
      assert.equal(run.result.exitCode, 130)
      assert.equal(stopped.status, 'error')
      assert.deepEqual(stopped.failure, reason)
      const state = capture ? { state: 'unavailable', reason: 'the run was interrupted before capture started' } : { state: 'disabled' }
      const summaries = ['web', 'admin'].map((app) => ({ app, sessionId: formatSessionId(stopped.attemptId, app), console: state, network: state }))
      assert.deepEqual(stopped.diagnostics, summaries)
      assert.deepEqual(run.events.filter((event) => event.type === 'diagnostics.started'), [])
      const finished = run.events.filter((event) => event.type === 'diagnostics.finished')
      assert.deepEqual(finished.map((event) => event.diagnostics), summaries)
      assert.ok(finished.every((event) => event.testId === stopped.testId && event.attemptId === stopped.attemptId && event.session === event.diagnostics.app && event.sessionId === event.diagnostics.sessionId))
      assert.ok(run.browsers.every((browser) => !browser.connected))
      assert.deepEqual(run.written, run.result)
    })
  }

  test('a run stopped while its pages start their diagnostics closes its pages before giving their sessions back', async () => {
    const config = `import { chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({ apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173' }) } })
`
    const root = tempProject({ [configFileName]: config, 'tests/a.retest.ts': `import { test } from '@rehearsal-labs/retest'\n\ntest('never starts', async () => {})\n` })
    const loaded = await loadConfig(join(root, configFileName))
    assert.ok(loaded.ok)
    const secrets = resolveSecrets(loaded.config, {})
    assert.ok(secrets.ok)
    const starting = Promise.withResolvers<void>()
    const pages: FakePage[] = []
    class SlowCapture extends FakeBrowser {
      override async newPage(options: NewPageOptions, timeoutMs: number): Promise<FakePage> {
        const page = await super.newPage(options, timeoutMs)
        pages.push(page)
        return Object.assign(page, {
          collectDiagnostics: (): Promise<DiagnosticCollection> => {
            starting.resolve()
            return new Promise<DiagnosticCollection>(() => undefined)
          },
        })
      }
    }
    const launch: LaunchBrowser = async (launchOptions) => new SlowCapture({}, launchOptions)
    const stop = new AbortController()
    void starting.promise.then(() => stop.abort('SIGINT'))
    const openAtRelease: boolean[] = []
    const watcher = { name: 'watcher', onEvent: (event: RetestEvent) => { if (event.type === 'session.released') openAtRelease.push(...pages.map((page) => !page.disposed)) }, onRunEnd: () => undefined }
    const folder = newRunFolder()
    const budget = new SessionBudget({ perOwner: 1, host: 1 })
    const result = await runFilesWith({ files: ['tests/a.retest.ts'], rootDir: root, apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets }, timeouts: { ...quickTimeouts, setup: 5000 }, outputDir: folder, headless: true, workers: 1, signal: stop.signal, lastRunFile: false, sessions: { owner: 'agent-1', budget, waitMs: 2000 } }, [watcher], launch)
    assert.equal(result.exitCode, 130)
    assert.equal(pages.length, 1)
    assert.deepEqual(openAtRelease, [false], 'the context was closed before its session went back')
    const released = readEvents(folder).events.filter((event) => event.type === 'session.released')
    assert.deepEqual(released.map((event) => event.type === 'session.released' ? event.after : undefined), ['contexts_closed'])
    assert.deepEqual(budget.snapshot(), { host: 0, owners: new Map(), waiting: 0 })
  })
})
