import type { TestContext } from 'node:test'
import type { LoadedEvaluation } from '../../src/config/read-evaluation.ts'
import type { OwnedBrowser, OwnedPage, WebSession } from '../../src/driver/contract.ts'
import type { EvaluationRequest, EvaluatorSetup } from '../../src/evaluation/contract.ts'
import type { AttemptRecordings, StepSpan } from '../../src/evaluation/frames.ts'
import type { FrameSource, MediaRecorder, SourceRecording } from '../../src/media/capture.ts'
import type { PlaywrightMedia } from '../../src/media/playwright-media.ts'
import type { FrameSequenceRequest } from '../../src/media/protocol.ts'
import type { Criterion, EvaluationRecord, EvidenceSelector } from '../../src/protocol/evaluation.ts'
import type { RecordIdentity } from '../../src/protocol/identity.ts'
import type { AppPage, PagesContext } from '../../src/runner/test-pages.ts'
import type { EngineName, TestEngine } from './engines.ts'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { serveScene } from '../../fixtures/evaluation-corpus/capture/scenes.ts'
import { webRuntimeIdentity } from '../../src/driver/contract.ts'
import { frameRoute } from '../../src/driver/playwright/capture-frames.ts'
import { AttemptEvaluations } from '../../src/evaluation/attempt.ts'
import { CallBudget, defaultEvaluationLimits } from '../../src/evaluation/budget.ts'
import { pngSize } from '../../src/evaluation/evidence.ts'
import { Judges } from '../../src/evaluation/judges.ts'
import { microsecondsSince, recordSource } from '../../src/media/capture.ts'
import { discoverPlaywrightMedia, startPlaywrightMedia } from '../../src/media/playwright-media.ts'
import { evaluationRecordSchema } from '../../src/protocol/evaluation.ts'
import { formatSessionId } from '../../src/protocol/evidence.ts'
import { parse } from '../../src/protocol/schema.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { RunStore } from '../../src/store/run-store.ts'
import { newRunFolder, quickTimeouts } from '../support/run-harness.ts'
import { closeMs, groupExists, scratchFolder as browserScratchFolder, servePages, setupMs } from './browser-harness.ts'
import { budgets, configSource, eventsOf, filesHolding, repositoryRoot, resultOf, runProject, scratchFolder, testNamed, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'

// Cross-engine AI evaluation over real browser screenshots and real recordings (Chrome, Firefox and WebKit).
// When RETEST_TEST_ENGINE is unset, runs both screenshot evaluations and frame-sequence evaluations across all
// three engines. If imported with RETEST_TEST_ENGINE set, runs frame-sequence checks for that engine only.

function engineNamed(name: EngineName): TestEngine {
  const saved = process.env['RETEST_TEST_ENGINE']
  process.env['RETEST_TEST_ENGINE'] = name
  try {
    return engineUnderTest()
  } finally {
    if (saved === undefined) delete process.env['RETEST_TEST_ENGINE']
    else process.env['RETEST_TEST_ENGINE'] = saved
  }
}

const pinnedEngine = process.env['RETEST_TEST_ENGINE']
const allEngines: readonly TestEngine[] = [engineNamed('chromium'), engineNamed('firefox'), engineNamed('webkit')]

// Part 1: AI checks over each engine's own screenshots through `retest run`.

const fakeJudge = fileURLToPath(new URL('../support/fake-evaluator.ts', import.meta.url))
const viewport = { width: 800, height: 600 }

function taskPage(broken: boolean): string {
  const banner = broken ? '<div data-testid="banner" style="position: fixed; top: 0; left: 0; width: 800px; height: 300px; background: #ff00ff; color: #000">Saving failed</div>' : ''
  return `<!doctype html><html><head><title>Task</title><link rel="icon" href="data:,"></head><body style="margin: 0; font: 16px sans-serif; background: #fff">
<main style="padding: 340px 24px 0"><h1 data-testid="saved-task">Release checklist</h1><p data-testid="status">Saved</p></main>${banner}</body></html>`
}

function pixelJudge(): string {
  const decoder = pathToFileURL(join(repositoryRoot, 'src/native/png.ts')).href
  return `import { appendFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { decodePng } from ${JSON.stringify(decoder)}

export default function makePixelJudge(setup) {
  const log = String(setup.options.log)
  return {
    identity: { provider: 'fake', model: 'pixel-colour', version: 'pixel-judge/1' },
    async evaluate(request) {
      const images = request.evidence.filter((item) => item.kind === 'image')
      const verdicts = images.map((image) => {
        const png = decodePng(image.data)
        let marked = 0
        for (let index = 0; index + 2 < png.pixels.length; index += png.channels) {
          if (png.channels >= 3 && png.pixels[index] > 200 && png.pixels[index + 1] < 60 && png.pixels[index + 2] > 200) marked += 1
        }
        const share = marked / (png.width * png.height)
        appendFileSync(log, JSON.stringify({ id: image.id, app: image.app, sha256: createHash('sha256').update(image.data).digest('hex'), width: png.width, height: png.height, share }) + '\\n')
        return share > 0.05 ? 'fail' : 'pass'
      })
      const verdict = images.length === 0 ? 'inconclusive' : verdicts.includes('fail') ? 'fail' : 'pass'
      return {
        criteria: request.criteria.map(({ id }) => ({ id, verdict, citations: verdict === 'inconclusive' ? [] : images.map((image) => image.id) })),
        justification: verdict === 'fail' ? 'The defect colour covers part of the page.' : 'The defect colour is not on the page.',
      }
    },
  }
}
`
}

const judgedTests = `import { expect, test } from '@rehearsal-labs/retest'

async function open(page, path) {
  await page.goto(path)
  await expect(page.getByTestId('status')).toHaveText('Saved')
}

test('the page without the defect', async ({ page }) => {
  await open(page, '/fixed')
  await test.evaluate({ judge: 'pixels', requirement: { 'no-banner': 'No error banner covers the page.' }, evidence: { capture: 'screenshot' } })
})

test('the page with the defect', async ({ page }) => {
  await open(page, '/broken')
  await test.evaluate({ judge: 'pixels', requirement: { 'no-banner': 'No error banner covers the page.' }, evidence: { capture: 'screenshot' } })
})

test('scripted pass', async ({ page }) => {
  await open(page, '/fixed')
  await test.evaluate({ judge: 'fake', requirement: { pass: 'The page shows the saved task.' }, evidence: { capture: 'screenshot' } })
})

test('scripted fail', async ({ page }) => {
  await open(page, '/fixed')
  await test.evaluate({ judge: 'fake', requirement: { fail: 'The page shows the saved task.' }, evidence: { app: 'web', capture: 'screenshot' } })
})

test('scripted inconclusive', async ({ page }) => {
  await open(page, '/fixed')
  await test.evaluate({ judge: 'fake', requirement: { inconclusive: 'The page shows the saved task.' }, evidence: { capture: 'screenshot' } })
})

test('a judge that takes no images', async ({ page }) => {
  await open(page, '/fixed')
  await test.evaluate({ judge: 'words', requirement: { pass: 'The page shows the saved task.' }, evidence: { capture: 'screenshot' } })
})
`

const contract = [
  ['the page without the defect', 'passed', undefined, 'pass'],
  ['the page with the defect', 'failed', 'evaluation_failed', 'fail'],
  ['scripted pass', 'passed', undefined, 'pass'],
  ['scripted fail', 'failed', 'evaluation_failed', 'fail'],
  ['scripted inconclusive', 'inconclusive', 'evaluation_inconclusive', 'inconclusive'],
  ['a judge that takes no images', 'error', 'evaluation_error', 'error'],
] as const

function at(value: unknown, path: readonly (string | number)[]): unknown {
  let current: unknown = value
  for (const step of path) {
    if (typeof current !== 'object' || current === null) return undefined
    current = Reflect.get(current, step)
  }
  return current
}

function jsonLines(file: string): unknown[] {
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((line) => line !== '').map((line): unknown => JSON.parse(line)) : []
}

async function judged(t: TestContext, engine: TestEngine): Promise<void> {
  const site = await servePages(t, { '/fixed': taskPage(false), '/broken': taskPage(true) })
  const logs = await scratchFolder(t, 'retest-judge-')
  const fakeLog = join(logs, 'fake.jsonl')
  const pixelLog = join(logs, 'pixels.jsonl')
  const target = engine.target(`baseUrl: ${JSON.stringify(site.url)}, viewport: ${JSON.stringify(viewport)}`)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: { web: ${target} },
  evaluation: {
    judges: {
      fake: { adapter: ${JSON.stringify(fakeJudge)}, options: { log: ${JSON.stringify(fakeLog)} }, accepts: ['text', 'images'] },
      pixels: { adapter: './judges/pixels.ts', options: { log: ${JSON.stringify(pixelLog)} }, accepts: ['images'] },
      words: { adapter: ${JSON.stringify(fakeJudge)}, options: { log: ${JSON.stringify(fakeLog)}, tag: 'words' }, accepts: ['text'] },
    },
    timeoutMs: 20000,
  },
}`),
    'judges/pixels.ts': pixelJudge(),
    'tests/judged.retest.ts': judgedTests,
  })
  const finished = await runProject(t, root, { env: engine.environment, timeouts: budgets({ assertion: 10_000 }) })
  assert.equal(finished.exit.code, 1, `${finished.stdout}\n${finished.stderr}`)

  const outcomes = contract.map(([name]) => {
    const result = testNamed(finished, name)
    return [name, result.status, result.failure?.class, result.evaluations?.[0]?.verdict]
  })
  assert.deepEqual(outcomes, contract.map((row) => [...row]))
  assert.deepEqual(resultOf(finished).counts, { passed: 2, failed: 2, error: 1, notRun: 0, inconclusive: 1 })
  assert.equal(eventsOf(finished.events, 'evaluation.finished').length, contract.length)

  const shots = contract.slice(0, 5).map(([name]) => {
    const result = testNamed(finished, name)
    const [evaluation] = result.evaluations ?? []
    assert.equal(evaluation?.judge, name.startsWith('scripted') ? 'fake' : 'pixels', name)
    assert.equal(evaluation?.evidence.length, 1, `${name} has one piece of evidence`)
    const [shot] = evaluation?.evidence ?? []
    assert.ok(shot !== undefined && shot.kind === 'screenshot' && shot.path !== undefined, name)
    assert.deepEqual([shot.app, shot.sessionId, shot.attemptId, shot.testId], ['web', formatSessionId(result.attemptId, 'web'), result.attemptId, result.testId], `${name}: the screenshot's identity`)
    const bytes = readFileSync(join(finished.output, shot.path))
    assert.equal(createHash('sha256').update(bytes).digest('hex'), shot.sha256, `${name}: the file is what the record names`)
    assert.equal(bytes.byteLength, shot.bytes)
    assert.deepEqual(pngSize(bytes), { width: shot.width, height: shot.height }, `${name}: the record's size is the PNG's own`)
    assert.deepEqual({ width: shot.width, height: shot.height }, viewport, `${name}: a capture of the viewport at a pixel ratio of 1`)
    assert.ok(shot.capturedElapsedMs !== undefined && shot.capturedElapsedMs >= 0, `${name}: the capture is placed on the run's clock`)
    assert.equal(shot.source, engine.name, `${name}: the record names the engine that took the capture`)
    return { name, sha256: shot.sha256, bytes: shot.bytes, width: shot.width, height: shot.height }
  })

  const pixelCalls = jsonLines(pixelLog)
  assert.equal(pixelCalls.length, 2, 'the pixel judge was asked twice')
  const fixedShot = shots[0]
  const brokenShot = shots[1]
  assert.deepEqual(pixelCalls.map((call) => [at(call, ['sha256']), at(call, ['app']), at(call, ['width']), at(call, ['height'])]), [fixedShot, brokenShot].map((shot) => [shot?.sha256, 'web', viewport.width, viewport.height]))
  const [fixedShare, brokenShare] = pixelCalls.map((call) => Number(at(call, ['share'])))
  assert.ok(fixedShare !== undefined && fixedShare < 0.001, `no defect colour on the fixed page: ${fixedShare}`)
  assert.ok(brokenShare !== undefined && brokenShare > 0.3, `the banner covers about half the broken page: ${brokenShare}`)
  const fakeCalls = jsonLines(fakeLog).flatMap((entry) => at(entry, ['call']) ?? [])
  assert.equal(fakeCalls.length, 3, 'the fake judge was asked for the three scripted checks and never for the text judge')
  for (const [index, call] of fakeCalls.entries()) {
    const shot = shots[index + 2]
    assert.deepEqual(['kind', 'app', 'width', 'height', 'bytes'].map((field) => at(call, ['evidence', 0, field])), ['image', 'web', shot?.width, shot?.height, shot?.bytes], `the fake judge received ${shot?.name}'s capture`)
    assert.equal(at(call, ['tag']), undefined, 'only the judge that takes images was called')
  }

  const refused = testNamed(finished, 'a judge that takes no images').evaluations?.[0]
  assert.match(refused?.reason ?? '', /The judge "words" does not accept images: its accepts lists text\./)
  assert.deepEqual(refused?.evidence, [])
  t.diagnostic(`${engine.label} screenshots: ${JSON.stringify({ source: testNamed(finished, 'scripted pass').evaluations?.[0]?.evidence[0]?.source ?? null, shares: [fixedShare, brokenShare] })}`)
}

if (pinnedEngine === undefined) {
  for (const engine of allEngines) {
    test(`${engine.label}: AI checks over the engine's own screenshots keep the same result contract, judge a controlled visible defect from real pixels, and send images only to a judge that takes them`, async (t) => {
      await judged(t, engine)
    })
  }

  // The driver reads the field before and after the keys: a plain field, or a password field the page switches to text,
  // marks the session, and a password field marks nothing.
  test('a secret typed into a plain field, or a password field that turns into text on focus or a key, marks the session on every engine, and one typed into a password field marks nothing', async (t) => {
    const site = await servePages(t, {
      '/plain': '<!doctype html><title>Plain</title><input data-testid="entry"><p data-testid="ready">Ready</p>',
      '/password': '<!doctype html><title>Password</title><input type="password" data-testid="entry"><p data-testid="ready">Ready</p>',
      '/focus': '<!doctype html><title>Focus</title><input type="password" data-testid="entry" onfocus="this.type=\'text\'"><p data-testid="ready">Ready</p>',
      '/key': '<!doctype html><title>Key</title><input type="password" data-testid="entry" oninput="this.type=\'text\'"><p data-testid="ready">Ready</p>',
    })
    for (const engine of allEngines) {
      const log = join(await scratchFolder(t, 'retest-mark-'), 'judge.jsonl')
      const root = await writeProject(t, {
        'retest.config.ts': configSource(`{
  apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(site.url)}`)} },
  secrets: { password: env('RETEST_MARK_PASSWORD') },
  recording: { record: true },
  evaluation: { judges: { fake: { adapter: ${JSON.stringify(fakeJudge)}, options: { log: ${JSON.stringify(log)} }, accepts: ['images'] } } },
}`),
        'tests/mark.retest.ts': `import { expect, secret, test } from '@rehearsal-labs/retest'
for (const field of ['plain', 'password', 'focus', 'key']) {
  test(field, async ({ page }) => {
    await page.goto('/' + field)
    await page.getByTestId('entry').fill(secret('password'))
    await test.evaluate({ judge: 'fake', requirement: { pass: 'The page is ready.' }, evidence: { capture: 'screenshot' } })
    await expect(page.getByTestId('ready')).toHaveText('Gone', { timeout: 500 })
  })
}
`,
      })
      const value = randomUUID()
      const run = await runProject(t, root, { env: { ...engine.environment, RETEST_MARK_PASSWORD: value }, timeouts: budgets({ test: 30_000 }) })
      const [plain, password] = [testNamed(run, 'plain'), testNamed(run, 'password')]
      assert.equal(plain.evaluations?.[0]?.verdict, 'error', engine.name)
      assert.match(plain.evaluations?.[0]?.failure?.message ?? '', /because a secret it typed may show there/, engine.name)
      const refused = eventsOf(run.events, 'evidence.failed').filter((event) => event.attemptId === plain.attemptId)
      assert.deepEqual(refused.map((event) => event.withheld), ['secret_entry'], `${engine.name}: the failure picture is not kept`)
      const [video] = plain.recordings ?? []
      assert.ok(video?.status === 'complete' && (video.media?.shown ?? 0) > 0, `${engine.name}: the video keeps its frames`)
      assert.deepEqual([password.evaluations?.[0]?.verdict, password.failure?.class, password.evidence.length], ['pass', 'check_failed', 1], engine.name)
      assert.deepEqual(['focus', 'key'].map((name) => testNamed(run, name).evaluations?.[0]?.verdict), ['error', 'error'], `${engine.name}: a field switched to text keeps the mark`)
      assert.equal(readFileSync(log, 'utf8').split('\n').filter((line) => line.includes('"call"')).length, 1, `${engine.name}: the judge got the password page's picture alone`)
      assert.deepEqual(filesHolding(run.output, value), [], engine.name)
    }
  })
}

// Part 2: Frame-sequence checks over a real recording on Playwright's ffmpeg.

const titleField = { by: 'testId', value: 'task-title' } as const
const saveButton = { by: 'testId', value: 'save-task' } as const
const shown: Criterion = { id: 'shown', requirement: 'A notification says the task "Release checklist" was saved.' }
const frameLimits = { ...defaultEvaluationLimits, maxFrames: 64 }

type FrameHarness = { evaluations: AttemptEvaluations; calls: EvaluationRequest[]; store: RunStore }

function frameHarness(t: TestContext, identity: RecordIdentity, page: AppPage, recordings: AttemptRecordings, clockMs: () => number): FrameHarness {
  const store = RunStore.create(newRunFolder())
  t.after(() => store.close())
  store.setClock(clockMs)
  const calls: EvaluationRequest[] = []
  const factory = (setup: EvaluatorSetup): unknown => ({
    identity: { provider: 'scripted', model: `frames-${setup.judge}`, version: 'scripted/1' },
    async evaluate(request: EvaluationRequest) {
      calls.push(request)
      const cited = request.frames?.[0]?.frames.at(-1)?.id ?? request.evidence[0]?.id ?? 'e1'
      return { criteria: request.criteria.map(({ id }) => ({ id, verdict: 'pass', citations: [cited] })), justification: 'Scripted pass over whatever it was sent.' }
    },
  })
  const evaluation: LoadedEvaluation = { judges: new Map([['visual', { name: 'visual', adapter: { kind: 'factory', factory }, credentials: new Map(), options: {}, accepts: ['text', 'images', 'frames'] }]]), defaultJudge: 'visual', timeoutMs: 10_000, limits: frameLimits }
  const redactor = new Redactor()
  const judges = new Judges({ evaluation, redactor, env: {} })
  t.after(() => judges.close(defaultTimeouts.cleanup))
  const context: PagesContext = {
    store,
    timeouts: quickTimeouts,
    stopped: new Promise(() => undefined),
    interruption: () => undefined,
    connected: () => true,
    release: () => undefined,
    named: true,
    emit: () => undefined,
    redact: (text) => redactor.redact(text),
    testId: identity.testId,
    attemptId: identity.attemptId,
  }
  const evaluations = new AttemptEvaluations({ context, pages: [page], evaluation, judges, budget: new CallBudget(frameLimits), hostChecks: [], runSignal: new AbortController().signal, recordings })
  return { evaluations, calls, store }
}

async function checkFrames(evaluations: AttemptEvaluations, evidence: EvidenceSelector[], criteria: Criterion[] = [shown]): Promise<EvaluationRecord> {
  await evaluations.request({ criteria, evidence, mode: 'required' }, { remainingMs: 20_000 })
  const record = evaluations.records.at(-1)
  assert.ok(record !== undefined)
  assert.ok(parse(evaluationRecordSchema, record).ok, 'the record is valid against the published schema')
  return record
}

function hasFrameSource(page: OwnedPage): page is WebSession & { frameSource(identity: RecordIdentity): FrameSource } {
  return 'frameSource' in page && typeof page.frameSource === 'function'
}

async function act(page: OwnedPage, kind: 'fill' | 'click', value?: string): Promise<void> {
  const result = kind === 'fill' ? await page.execute({ kind: 'fill', locator: titleField, value: value ?? '' }, defaultTimeouts.action) : await page.execute({ kind: 'click', locator: saveButton }, defaultTimeouts.action)
  assert.ok(result.ok, JSON.stringify(result))
}

function assertFramesSaved(record: EvaluationRecord, request: EvaluationRequest | undefined, store: RunStore): void {
  const [evidence] = record.evidence
  const sequence = request?.frames?.[0]
  assert.ok(evidence !== undefined && sequence !== undefined)
  assert.equal(evidence.frames?.length, sequence.frames.length)
  for (const [index, frame] of (evidence.frames ?? []).entries()) {
    const saved = readFileSync(join(store.directory, frame.path))
    assert.equal(createHash('sha256').update(saved).digest('hex'), frame.sha256)
    assert.deepEqual(new Uint8Array(saved), sequence.frames[index]?.data, `frame ${index + 1} is saved as the judge received it`)
    assert.ok(frame.fate === 'shown' || frame.fate === 'superseded', `frame ${index + 1} was placed: ${frame.fate}`)
  }
}

const frameEngines: readonly TestEngine[] = pinnedEngine === undefined ? allEngines : [engineUnderTest()]

for (const engine of frameEngines) {
  test(`checks over frames of a real ${engine.name} recording`, async (t) => {
    const attemptId = `frames-${engine.name}`
    const recordingId = `frames-${engine.name}`
    const identity: RecordIdentity = { testId: 'tests/integration/evaluation-frames-engines.test.ts > frames', attemptId, app: 'web', sessionId: formatSessionId(attemptId, 'web') }
    const held: { started?: true; media?: PlaywrightMedia } = {}
    const stop = new AbortController()
    let recording: Promise<SourceRecording> | undefined
    // Hooks run in registration order. Finalize and release before closing media or browser.
    t.after(async () => {
      stop.abort()
      try {
        await recording
      } finally {
        try {
          if (held.started === true) await held.media?.release(recordingId, defaultTimeouts.cleanup)
        } finally {
          await held.media?.close(10_000)
        }
      }
    })
    const folder = await browserScratchFolder(t)
    const location = await discoverPlaywrightMedia(process.env)
    assert.ok(typeof location !== 'string', typeof location === 'string' ? location : '')
    const media = await startPlaywrightMedia(location, defaultTimeouts.setup)
    held.media = media
    const scene = await serveScene('toast')
    t.after(() => scene.close())
    const browser: OwnedBrowser = await engine.launch({ logFile: join(folder, 'browser.log'), headless: true }, setupMs)
    t.after(async () => {
      await browser.close(closeMs)
      assert.equal(groupExists(browser.pid), false, `process group ${browser.pid} should be gone`)
    })
    const page = await browser.newPage({ baseUrl: scene.url, emulation: { viewport: { width: 640, height: 400 }, deviceScaleFactor: 1, touch: false, isMobile: false } }, setupMs)
    t.after(() => page.dispose(defaultTimeouts.cleanup))
    assert.ok(page.identify !== undefined, 'the page is named for its session')
    const session = { sessionId: identity.sessionId, owner: { runId: 'run-frames', testId: identity.testId, attemptId: identity.attemptId, app: 'web' }, runtime: webRuntimeIdentity(browser, engine.name) }
    page.identify(session)
    assert.ok((await page.execute({ kind: 'goto', url: '/' }, defaultTimeouts.navigation)).ok)

    const zero = performance.now()
    const clockUs = microsecondsSince(zero)
    const clockMs = (): number => Math.round(performance.now() - zero)

    const recorder: MediaRecorder = {
      record: async (start, timeoutMs) => {
        const started = await media.record(start, timeoutMs)
        if (started.kind === 'started') held.started = true
        return started
      },
    }
    const delivered: { timestampUs: number; earliestUs: number | undefined; atUs: number }[] = []
    const source = hasFrameSource(page) ? page.frameSource(identity) : assert.fail('the page gives frames of its own')
    const traced: FrameSource = {
      name: source.name,
      identity: source.identity,
      availability: () => source.availability(),
      stop: (timeoutMs) => source.stop(timeoutMs),
      start: (options) => source.start({
        ...options,
        deliver: (frame) => {
          delivered.push({ timestampUs: frame.timestampUs, earliestUs: frame.earliestUs, atUs: clockUs() })
          options.deliver(frame)
        },
      }),
    }
    recording = recordSource(traced, recorder, {
      recordingId,
      runId: 'run-frames',
      output: join(folder, recordingId),
      width: 640,
      height: 400,
      fps: 10,
      deadlineMs: 20_000,
      limits: { keepFrames: true },
      clock: clockUs,
      startTimeoutMs: defaultTimeouts.setup,
      stopTimeoutMs: defaultTimeouts.cleanup,
      finishTimeoutMs: 30_000,
      signal: stop.signal,
    })
    for (let waited = 0; held.started === undefined && waited < defaultTimeouts.setup / 100; waited++) await delay(100)
    assert.ok(held.started === true, 'the recording started')
    const recorded = { frames: (request: FrameSequenceRequest, timeoutMs: number) => media.frames(recordingId, request, timeoutMs) }
    const framesSettledSince = async (fromUs: number): Promise<void> => {
      const until = performance.now() + defaultTimeouts.action
      const newestAt = (): number => delivered.at(-1)?.atUs ?? -1
      while (newestAt() < fromUs || clockUs() - newestAt() < 300_000) {
        assert.ok(performance.now() < until, `the page's frames did not settle within ${defaultTimeouts.action} ms: ${JSON.stringify(delivered.slice(-3))}`)
        await delay(20)
      }
    }

    await act(page, 'fill', 'Release checklist')
    await delay(400)
    const spans: Record<string, StepSpan> = {}
    const saveFrom = clockUs()
    await act(page, 'click')
    await delay(2000)
    spans['save'] = { fromUs: saveFrom, toUs: clockUs() }
    await act(page, 'fill', 'Typed after save, so its frames are placed')
    assert.ok((await page.execute({ kind: 'press', locator: titleField, key: 'Tab' }, defaultTimeouts.action)).ok, 'focus leaves the blinking title field')
    await delay(600)

    const recordings: AttemptRecordings = {
      recording: (app) => (app === 'web' ? { state: 'recording', store: recorded, source: engine.name } : undefined),
      step: (name) => spans[name],
    }
    const appPage: AppPage = { app: 'web', page, browser, touch: false, session }

    await t.test("a step of the running recording: its frames are the process's own, saved as sent, and a pass counts only with nothing missing", async (sub) => {
      const { evaluations, calls, store } = frameHarness(sub, identity, appPage, recordings, clockMs)
      const record = await checkFrames(evaluations, [{ kind: 'recording', app: 'web', step: 'save' }])
      const [evidence] = record.evidence
      assert.ok(evidence !== undefined && evidence.kind === 'frames')
      assert.deepEqual([evidence.fromUs, evidence.toUs, evidence.source, evidence.step], [spans['save']?.fromUs, spans['save']?.toUs, engine.name, 'save'])
      assert.ok((evidence.frames?.length ?? 0) > 0, 'the step kept frames')
      assertFramesSaved(record, calls[0], store)
      const sequence = calls[0]?.frames?.[0]
      assert.ok(sequence !== undefined && sequence.frames.every((frame) => frame.atMs >= 0 && frame.atMs <= sequence.durationMs))
      assert.equal(record.verdict === 'pass', evidence.status === 'complete', `a pass counts exactly when nothing is missing: ${evidence.reason ?? 'complete'}`)
      assert.equal(evidence.status, 'complete', `nothing should be missing from a step that is over: ${evidence.reason ?? ''}`)
      const direct = await recorded.frames({ fromUs: evidence.fromUs ?? 0, toUs: evidence.toUs ?? 0, maxFrames: 64, maxWidth: 4096, maxHeight: 4096 }, 10_000)
      sub.diagnostic(JSON.stringify({ interval: [evidence.fromUs, evidence.toUs], checkedAtUs: clockUs(), stepFrames: direct.frames.map((frame) => ({ frameId: frame.frameId, captureUs: frame.captureUs, fate: frame.fate })) }))
      assert.deepEqual((evidence.frames ?? []).map((frame) => [frame.frameId, frame.captureUs]), direct.frames.filter((frame) => frame.fate === 'shown' || frame.fate === 'superseded').map((frame) => [frame.frameId, frame.captureUs]), 'the frames sent are the ones the process holds, in order')
    })

    await t.test('the latest frame of a running recording is pending, so it is named and never sent', async (sub) => {
      const { evaluations, calls } = frameHarness(sub, identity, appPage, recordings, clockMs)
      if (frameRoute(engine.name) === 'screencast') {
        await act(page, 'fill', 'Typed just before the newest frame')
        const tabbedFrom = clockUs()
        assert.ok((await page.execute({ kind: 'press', locator: titleField, key: 'Tab' }, defaultTimeouts.action)).ok, 'focus leaves the blinking title field')
        await framesSettledSince(tabbedFrom)
      }
      const record = await checkFrames(evaluations, [{ kind: 'recording', app: 'web', lastMs: 1500 }])
      const [evidence] = record.evidence
      assert.ok(evidence !== undefined)
      assert.equal((evidence.toUs ?? 0) - (evidence.fromUs ?? 0), 1_500_000)
      const direct = await recorded.frames({ fromUs: evidence.fromUs ?? 0, toUs: evidence.toUs ?? 0, maxFrames: 64, maxWidth: 4096, maxHeight: 4096 }, 10_000)
      const pending = direct.frames.filter((frame) => frame.fate === 'pending').map((frame) => frame.frameId)
      sub.diagnostic(JSON.stringify({ interval: [evidence.fromUs, evidence.toUs], checkedAtUs: clockUs(), directFrames: direct.frames.map((frame) => ({ frameId: frame.frameId, captureUs: frame.captureUs, fate: frame.fate })), inInterval: direct.inInterval, available: direct.available, storedThroughUs: direct.storedThroughUs, sourceFrames: delivered }))
      assert.ok(pending.length > 0, `the running recording holds a pending frame: ${JSON.stringify(direct.frames.map((frame) => frame.fate))}`)
      assert.deepEqual((evidence.framesNotSent ?? []).filter((frame) => frame.fate === 'pending').map((frame) => frame.frameId), pending)
      const sentIds = new Set((evidence.frames ?? []).map((frame) => frame.frameId))
      for (const id of pending) assert.ok(!sentIds.has(id), `the pending frame ${id} was not sent`)
      assert.notEqual(record.verdict, 'pass')
      if (calls.length > 0) assert.deepEqual([record.criteria[0]?.rule, record.criteria[0]?.judgeVerdict], ['frames_incomplete', 'pass'])
    })

    await t.test("a judge's absence pass over frames is inconclusive, however complete they are", async (sub) => {
      const { evaluations, calls } = frameHarness(sub, identity, appPage, recordings, clockMs)
      const record = await checkFrames(evaluations, [{ kind: 'recording', app: 'web', step: 'save' }], [{ id: 'calm', requirement: 'No error banner appears during the save.', absence: true }])
      assert.deepEqual([record.verdict, calls.length, record.criteria[0]?.rule, record.criteria[0]?.judgeVerdict], ['inconclusive', 1, 'absence_over_frames', 'pass'])
    })

    stop.abort()
    const ended = await recording
    t.diagnostic(JSON.stringify({ recordingFrames: ended.frames, recordingGaps: ended.gaps, captureGaps: ended.ended?.captureGaps, sourceFrames: delivered }))
    assert.equal(ended.status, 'ended', JSON.stringify({ status: ended.status, reason: ended.reason, problems: ended.problems }))

    await t.test('after the recording ended, the same step is judged on frames that are all placed, and a pass counts', async (sub) => {
      const { evaluations, calls, store } = frameHarness(sub, identity, appPage, recordings, clockMs)
      const record = await checkFrames(evaluations, [{ kind: 'recording', app: 'web', step: 'save' }])
      const [evidence] = record.evidence
      assert.ok(evidence !== undefined)
      assert.deepEqual(evidence.framesNotSent, undefined, 'no frame of a step long over is left unplaced')
      assertFramesSaved(record, calls[0], store)
      assert.deepEqual([evidence.status, record.verdict], ['complete', 'pass'], evidence.reason ?? '')
      for (const kind of ['state', 'seen', 'never'] as const) {
        const criterion: Criterion = { id: 'claim', kind, requirement: kind === 'never' ? 'No error banner appears during the save.' : kind === 'seen' ? 'The saved task appears during the save.' : 'The last frame shows the saved task.' }
        const typed = await checkFrames(evaluations, [{ kind: 'recording', app: 'web', step: 'save' }], [criterion])
        assert.deepEqual([typed.evidence[0]?.status, typed.verdict, typed.criteria[0]?.kind], ['complete', 'pass', kind], typed.reason ?? '')
        assert.deepEqual(calls.at(-1)?.criteria, [criterion])
        assertFramesSaved(typed, calls.at(-1), store)
      }
    })
  })
}
