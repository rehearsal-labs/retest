import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { CaptureSuspension, ScreenshotLoopSource, microsecondsSince } from '../../src/media/capture.ts'
import type { CapturedFrame, SourceGap, StartCapture } from '../../src/media/capture.ts'
import { systemTools } from '../../src/native/processes.ts'
import { nativeFrameSource, sessionFrameSource, simulatorDisplayFrameSource } from '../../src/native/capture.ts'
import type { NativeCaptureSession, NativeTargetProblem } from '../../src/native/capture.ts'
import type { SessionIdentity } from '../../src/driver/contract.ts'
import { PolicedSource } from '../../src/runner/policed-source.ts'
import { PixelCapturePolicy, defaultAppPixelRules } from '../../src/media/policy.ts'

// Pixel withholding on the frame sources Retest keeps beside the Playwright driver's own, whose stream
// driver-playwright-capture proves in a real browser: the native sources, a Mac window crop under the display policy
// every session shares, the loop of screenshots and the policed source.

const identity = { testId: 'withhold', attemptId: 'a1', app: 'web', sessionId: 'a1:web' }
const png = Uint8Array.of(137, 80, 78, 71)
function run(suspension: CaptureSuspension, frames: CapturedFrame[] = [], gaps: SourceGap[] = []): StartCapture & { onWithholdingChange: (listener: (held: boolean) => void) => () => void } {
  return { fps: 100, clock: microsecondsSince(performance.now()), timeoutMs: 100,
    deliver: frame => frames.push(frame), ended: () => undefined, gap: gap => gaps.push(gap),
    withheld: () => suspension.suspended, onWithholdingChange: listener => suspension.listen(listener) }
}
const turn = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

function nativeSession(platform: 'ios-simulator' | 'macos', asked: () => void): NativeCaptureSession {
  const runtime: SessionIdentity['runtime'] = platform === 'ios-simulator'
    ? { kind: platform, bundleId: 'fixture', appPath: '/fixture.app', device: 'phone', runtime: '26', processIds: [] }
    : { kind: platform, bundleId: 'fixture', appPath: '/fixture.app', processIds: [] }
  return { identity: { sessionId: identity.sessionId, owner: { runId: 'r', ...identity }, runtime }, ended: false, cancelled: false, appStatus: { generation: 1, expectedRunning: true },
    capture: async () => { asked(); return { ok: true, capture: { png, source: 'window-crop', width: 1, height: 1, capturedAt: '', reference: { sessionId: identity.sessionId, instance: 'i', generation: 1, observationId: 'o' } } } } }
}
for (const platform of ['ios-simulator', 'macos'] as const) {
  test(`${platform} rechecks withholding between its target check and pixel request`, async () => {
    let requests = 0
    const checked = Promise.withResolvers<NativeTargetProblem | undefined>()
    const suspension = new CaptureSuspension()
    const source = nativeFrameSource(nativeSession(platform, () => requests++), identity,
      async () => { requests++; return { status: 'answered', value: png, durationMs: 0 } }, () => checked.promise)
    const starting = source.start(run(suspension))
    suspension.suspend()
    checked.resolve(undefined)
    try { await starting; assert.equal(requests, 0, 'the target check returning cannot authorize pixels after withholding opened') }
    finally { await source.stop(100) }
  })
}

test('a Mac window crop asks the shared display policy before pixels when another session is withheld', async () => {
  let requests = 0
  const session = nativeSession('macos', () => requests++)
  const policy = new PixelCapturePolicy({ rules: () => defaultAppPixelRules, clock: microsecondsSince(performance.now()) })
  const source = new PolicedSource({ open: () => nativeFrameSource(session, identity, async () => { throw new Error('Mac must use crop') }, async () => undefined),
    judge: policy, suspension: new CaptureSuspension(), clock: microsecondsSince(performance.now()), stopTimeoutMs: 100 })
  const suspension = new CaptureSuspension()
  try {
    assert.equal((await source.start(run(suspension))).ok, true)
    policy.beginSecretEntry({ identity: { ...identity, app: 'other', sessionId: 'a1:other' }, secret: 'named', field: 'f', fact: { kind: 'unread', reason: 'no field read' } })
    const before = requests
    await delay(65)
    assert.equal(requests, before, 'a crop on the shared display must ask for no images while any session is withheld')
  } finally { await source.stop(100) }
})

for (const route of ['screenshot-loop', 'executor-screen', 'window-crop', 'simulator-display'] as const) {
  test(`${route} asks for no images on withheld ticks`, async () => {
    let requests = 0
    const session = nativeSession('ios-simulator', () => requests++)
    const source = route === 'executor-screen' || route === 'window-crop' ? sessionFrameSource(session, identity, route)
      : route === 'simulator-display' ? simulatorDisplayFrameSource({ session, udid: 'stand-in', format: 'png', tools: { ...systemTools, get xcrun() { requests++; return '/never-called' } } }, identity)
      : new ScreenshotLoopSource({ name: 'chromium', identity, unavailable: () => undefined, grabTimeoutMs: 100, grab: async () => { requests++; return { ok: true, format: 'png', bytes: png } } })
    const suspension = new CaptureSuspension(); suspension.suspend()
    try { assert.equal((await source.start(run(suspension))).ok, true); await delay(45); assert.equal(requests, 0) }
    finally {
      const stats = await source.stop(100)
      assert.equal(stats.captureMs, undefined, 'withheld ticks attempt no grabs')
      assert.deepEqual(stats.problems, [])
    }
  })
}

test('an in-flight screenshot arriving after a closed withheld stretch is discarded and named withheld', async () => {
  const answer = Promise.withResolvers<{ ok: true; format: 'png'; bytes: Uint8Array }>()
  const source = new ScreenshotLoopSource({ name: 'firefox', identity, unavailable: () => undefined, grabTimeoutMs: 100, grab: () => answer.promise })
  const suspension = new CaptureSuspension()
  const frames: CapturedFrame[] = []
  const gaps: SourceGap[] = []
  const starting = source.start(run(suspension, frames, gaps))
  suspension.suspend(); suspension.resume(); answer.resolve({ ok: true, format: 'png', bytes: png })
  try { await starting; assert.deepEqual(frames, []); assert.ok(gaps.some(gap => gap.reason === 'pixels_withheld')) }
  finally { await source.stop(100) }
})

test('withholding does not hide an in-flight target-loss failure', async () => {
  const answer = Promise.withResolvers<{ ok: false; problem: string; lost: true }>()
  const source = new ScreenshotLoopSource({ name: 'firefox', identity, unavailable: () => undefined, grabTimeoutMs: 100, grab: () => answer.promise })
  const suspension = new CaptureSuspension()
  const reasons: string[] = []
  const starting = source.start({ ...run(suspension), ended: reason => reasons.push(reason) })
  suspension.suspend(); answer.resolve({ ok: false, problem: 'target connection lost', lost: true })
  try { assert.equal((await starting).ok, false); assert.match(reasons.join(' '), /target connection lost/) }
  finally { assert.match((await source.stop(100)).endedEarly ?? '', /target connection lost/) }
})

test('PolicedSource sends the source stop as withholding opens, before resume is requested', async () => {
  let stops = 0
  const source = new PolicedSource({ open: () => ({ name: 'chromium', identity, availability: () => ({ available: true, mode: 'screencast' }),
    start: async () => ({ ok: true, mode: 'screencast' }), stop: async () => { stops++; return { mode: 'screencast', requestedFps: 10, delivered: 0, dropped: 0, superseded: 0, problems: [] } } }),
    suspension: new CaptureSuspension(), clock: () => 0, stopTimeoutMs: 100 })
  await source.start(run(new CaptureSuspension()))
  source.withhold()
  try { assert.equal(stops, 1, 'stop dispatch cannot wait until resume') }
  finally { await source.stop(100) }
})

test('a refused withheld-gap callback is retained without delivering the in-flight pixels', async () => {
  const answer = Promise.withResolvers<{ ok: true; format: 'png'; bytes: Uint8Array }>()
  const source = new ScreenshotLoopSource({ name: 'firefox', identity, unavailable: () => undefined, grabTimeoutMs: 100, grab: () => answer.promise })
  const suspension = new CaptureSuspension()
  const frames: CapturedFrame[] = []
  const starting = source.start({ ...run(suspension, frames), gap: () => { throw new Error('gap receiver unavailable') } })
  suspension.suspend(); answer.resolve({ ok: true, format: 'png', bytes: png })
  assert.equal((await starting).ok, true)
  const stats = await source.stop(100)
  assert.deepEqual(frames, [])
  assert.match(stats.problems.join(' '), /gap receiver unavailable/)
})

test('an in-flight Mac crop rejected by another session’s closed stretch records a withheld gap', async () => {
  const session = nativeSession('macos', () => undefined)
  const image = Promise.withResolvers<Awaited<ReturnType<NativeCaptureSession['capture']>>>()
  const original = session.capture.bind(session)
  session.capture = () => image.promise
  const clock = microsecondsSince(performance.now())
  const policy = new PixelCapturePolicy({ rules: () => defaultAppPixelRules, clock })
  const source = new PolicedSource({ open: () => nativeFrameSource(session, identity, async () => { throw new Error('must crop') }, async () => undefined),
    judge: policy, suspension: new CaptureSuspension(), clock, stopTimeoutMs: 100 })
  const frames: CapturedFrame[] = []
  const gaps: SourceGap[] = []
  const starting = source.start({ ...run(new CaptureSuspension(), frames, gaps), clock })
  await turn()
  const entry = policy.beginSecretEntry({ identity: { ...identity, app: 'other', sessionId: 'a1:other' }, secret: 'named', field: 'f', fact: { kind: 'unread', reason: 'no field read' } })
  policy.endSecretEntry(entry, { fact: { kind: 'unread', reason: 'no field read' }, input: 'not_sent' })
  image.resolve(await original(100, {}))
  try {
    assert.equal((await starting).ok, true)
    assert.deepEqual(frames, [], 'the overlapping crop is never handed to retention')
    assert.ok(gaps.some(gap => gap.reason === 'pixels_withheld'), 'the rejected capture cannot leave an unexplained missing interval')
  } finally { await source.stop(100) }
})

