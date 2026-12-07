import type { TestContext } from 'node:test'
import type { OwnedPage, SessionIdentity, WebEngine, WebRuntime, WebSession } from '../../src/driver/contract.ts'
import type { TakenPicture } from '../../src/driver/screenshot.ts'
import type { AttemptRecording } from '../../src/evaluation/frames.ts'
import type { CapturedFrame } from '../../src/media/capture.ts'
import type { StartRecording } from '../../src/media/protocol.ts'
import type { EventBody } from '../../src/protocol/events.ts'
import type { RecordingRecord } from '../../src/protocol/recording.ts'
import type { LayoutLook } from '../../src/protocol/layout.ts'
import type { CaptureProbe, EncoderStall } from './capture-probe.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep, win32 } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { webRuntimeIdentity } from '../../src/driver/contract.ts'
import { defaultRecordingSettings } from '../../src/config/read-recording.ts'
import { frameRoute, paintFloorMs, restartHoldMs } from '../../src/driver/playwright/capture-frames.ts'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { CaptureSuspension, microsecondsSince } from '../../src/media/capture.ts'
import { discoverPlaywrightMedia, startPlaywrightMedia } from '../../src/media/playwright-media.ts'
import { defaultAppPixelRules, PixelCapturePolicy } from '../../src/media/policy.ts'
import { Deadline } from '../../src/protocol/deadline.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { AttemptRecorder, RunMedia } from '../../src/runner/run-media.ts'
import { heldLaunches, launchesHeldByJob } from '../../src/shared/process-system.ts'
import { readPng } from '../../src/shared/png.ts'
import { rebuildResult } from '../../src/store/rebuild-result.ts'
import { ArtifactSequences } from '../../src/store/artifacts.ts'
import { closeMs, scratchFolder, servePages, setupMs } from './browser-harness.ts'
import { browserPath } from '../support/test-browser.ts'
import { resumeProcess, suspendProcess } from '../support/windows-suspend.ts'
import { killedExit, readFinishedRun, waitFor } from './cli-harness.ts'
import { recordingRun, recordingSkip } from './recording-harness.ts'
import { describeProbe, describeStall, framesBetween, probeFrames } from './capture-probe.ts'

// Lane B5 on the Playwright driver, on Chromium, Firefox and WebKit: pictures of the viewport and of one element, the
// layout measure read where the page's own scripts cannot fake it, frames by each engine's route, a recording made in
// Retest's own process with Playwright's ffmpeg, and the pause around a secret, proven with canary colours: the page is
// blue, red while its field holds text, green once the field is empty. No kept frame and no frame of the video may be
// red.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']

const bar = [43, 93, 138]
const swatch = [217, 79, 48]
const stablePage = `<!doctype html><html><body style="margin:0;background:#fff">
<div style="position:absolute;left:0;top:0;width:100%;height:40px;background:rgb(43,93,138)"></div>
<div data-testid="swatch" style="position:absolute;left:24px;top:64px;width:120px;height:80px;background:rgb(217,79,48)"></div>
<div data-testid="never" style="display:none;position:absolute;left:0;top:200px;width:50px;height:50px"></div>
<p data-testid="cut" style="position:absolute;left:300px;top:64px;width:60px;overflow:hidden;white-space:nowrap;margin:0;font:16px monospace">a sentence much wider than its box</p>
<p data-testid="cut-menlo" style="position:absolute;left:300px;top:100px;width:60px;overflow:hidden;white-space:nowrap;margin:0;font:16px Menlo">a sentence much wider than its box</p>
<p data-testid="cut-courier" style="position:absolute;left:300px;top:136px;width:60px;overflow:hidden;white-space:nowrap;margin:0;font:16px Courier">a sentence much wider than its box</p>
<div class="many" style="position:absolute;left:0;top:300px;width:10px;height:10px"></div><div class="many" style="position:absolute;left:20px;top:300px;width:10px;height:10px"></div>
</body></html>`

// The same page, with scripts that make every read of the page's own world lie, before anything else runs.
const hostilePage = stablePage.replace('<body', `<head><script>
  Element.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 })
  window.getComputedStyle = () => ({ display: 'none', visibility: 'hidden', opacity: '0', getPropertyValue: () => 'none' })
  Document.prototype.querySelectorAll = () => []
  Element.prototype.querySelectorAll = () => []
</script></head><body`)

const sharedRuntimes = new Map<WebEngine, Promise<{ readonly browser: WebRuntime; readonly folder: string }>>()

after(async () => {
  for (const opening of sharedRuntimes.values()) {
    const runtime = await opening
    await runtime.browser.close(closeMs)
    await rm(runtime.folder, { recursive: true, force: true, maxRetries: 3 })
  }
})

function launchOn(engine: WebEngine): Promise<WebRuntime> {
  let opening = sharedRuntimes.get(engine)
  if (opening === undefined) {
    opening = (async () => {
      const folder = await mkdtemp(join(tmpdir(), `retest-capture-${engine}-`))
      const program = engine === 'chromium' ? { executablePath: browserPath() } : {}
      const browser = await launchPlaywright({ engine, ...program, headless: true, logFile: join(folder, 'browser.log') }, setupMs)
      return { browser, folder }
    })()
    sharedRuntimes.set(engine, opening)
  }
  return opening.then((runtime) => runtime.browser)
}

async function openOn(t: TestContext, browser: WebRuntime, baseUrl: string): Promise<WebSession> {
  const page = await browser.newPage({ baseUrl }, setupMs)
  t.after(() => page.dispose(closeMs))
  return page
}

function name(page: WebSession, session: SessionIdentity): void {
  assert.ok(page.identify !== undefined, 'a page of the Playwright driver can be named')
  page.identify(session)
}

function okResult(result: { ok: boolean }): void {
  assert.ok(result.ok, JSON.stringify(result))
}

async function goto(page: OwnedPage, url: string): Promise<void> {
  okResult(await page.execute({ kind: 'goto', url }, defaultTimeouts.navigation))
}

function pixel(png: Uint8Array, x: number, y: number): number[] {
  const image = readPng(png)
  const at = (y * image.width + x) * 4
  return [...image.data.subarray(at, at + 3)]
}

function pictured(taken: TakenPicture): Extract<TakenPicture, { png: Uint8Array }> {
  assert.ok(taken.ok && 'png' in taken, JSON.stringify(taken))
  return taken
}

async function layoutOf(page: OwnedPage, command: { locator?: { by: 'testId'; value: string }; words?: true }): Promise<LayoutLook> {
  const result = await page.execute({ kind: 'observeLayout', ...command }, defaultTimeouts.action)
  assert.ok(result.ok && result.kind === 'observeLayout', JSON.stringify(result))
  return result.observation
}

for (const engine of engines) {
  test(`${engine}: the viewport is pictured whole at the page's scale, and one element clipped to its box`, { timeout: 120_000 }, async (t) => {
    const site = await servePages(t, { '/': stablePage })
    const page = await openOn(t, await launchOn(engine), site.url)
    await goto(page, '/')
    assert.ok(page.takePicture !== undefined)
    const whole = pictured(await page.takePicture({}, defaultTimeouts.action))
    const image = readPng(whole.png)
    assert.deepEqual([image.width, image.height, whole.scale, whole.clip], [1280, 720, 1, undefined])
    assert.deepEqual(pixel(whole.png, 10, 10), bar)
    assert.deepEqual(pixel(whole.png, 50, 100), swatch)
    const element = pictured(await page.takePicture({ locator: { by: 'testId', value: 'swatch' } }, defaultTimeouts.action))
    const clipped = readPng(element.png)
    assert.deepEqual([clipped.width, clipped.height, element.scale], [120, 80, 1])
    assert.deepEqual(element.clip, { left: 24, top: 64, right: 144, bottom: 144 })
    for (let at = 0; at < clipped.data.length; at += 4) assert.deepEqual([...clipped.data.subarray(at, at + 3)], swatch, 'every pixel is the swatch')
    const missing = await page.takePicture({ locator: { by: 'testId', value: 'nowhere' } }, defaultTimeouts.action)
    assert.ok(missing.ok && 'target' in missing && missing.target.count === 0, JSON.stringify(missing))
    const hidden = await page.takePicture({ locator: { by: 'testId', value: 'never' } }, defaultTimeouts.action)
    assert.ok(hidden.ok && 'target' in hidden, JSON.stringify(hidden))
    assert.deepEqual(hidden.target, { count: 1, refused: 'hidden' })
    const several = await page.takePicture({ locator: { by: 'css', selector: '.many' } }, defaultTimeouts.action)
    assert.ok(several.ok && 'target' in several && several.target.count === 2 && several.target.refused === undefined, JSON.stringify(several))
  })

  if (engine === 'chromium') {
    test(`${engine}: the layout measure reads the page where its own scripts cannot change what it reads`, { timeout: 120_000 }, async (t) => {
      const site = await servePages(t, { '/': stablePage, '/hostile': hostilePage })
      const page = await openOn(t, await launchOn(engine), site.url)
      await goto(page, '/')
      const plain = await layoutOf(page, { locator: { by: 'testId', value: 'swatch' } })
      const element = plain.targets[0]?.element
      assert.deepEqual([plain.targets[0]?.count, element?.shown, element?.box], [1, true, { left: 24, top: 64, right: 144, bottom: 144 }])
      const words = await layoutOf(page, { locator: { by: 'testId', value: 'cut' }, words: true })
      const cut = words.targets[0]?.element?.cut
      assert.ok(typeof cut === 'number' && cut > 0, `the clipped sentence's words are cut: ${JSON.stringify(words.targets[0])}`)
      await goto(page, '/hostile')
      const hostile = await layoutOf(page, { locator: { by: 'testId', value: 'swatch' } })
      assert.deepEqual(hostile.targets, plain.targets, 'a page that replaces getBoundingClientRect, getComputedStyle and querySelectorAll changes nothing Retest measures')
      t.diagnostic(`${engine} layout: ${JSON.stringify({ plain, words: words.targets[0] })}`)
    })

    // Lane B10, finding 12 of the second review: the measure makes the elements it reads and answers with, and a name of
    // its own could be one the page defined as a custom element, whose constructor the page wrote.
    test(`${engine}: the layout measure makes no element the page can define, so none of the page's code runs as it reads`, { timeout: 120_000 }, async (t) => {
      const site = await servePages(t, { '/': `<!doctype html><p data-testid="box" style="width:50px">Box</p><p data-testid="seen">none</p><script>
for (const name of ['retest-answer', 'retest-read']) customElements.define(name, class extends HTMLElement { constructor() { super(); document.querySelector('[data-testid=seen]').textContent = 'made ' + name } })
</script>` })
      const browser = await launchOn(engine)
      const page = await openOn(t, browser, site.url)
      await goto(page, '/')
      const look = await layoutOf(page, { locator: { by: 'testId', value: 'box' } })
      assert.equal(look.targets[0]?.count, 1)
      const seen = await page.execute({ kind: 'observe', locator: { by: 'testId', value: 'seen' } }, defaultTimeouts.action)
      assert.ok(seen.ok && seen.kind === 'observe', JSON.stringify(seen))
      t.diagnostic(`${engine}: after a layout look the page's own element reads ${JSON.stringify(seen.observation.text)}`)
      assert.equal(seen.observation.text, 'none', "no constructor of the page's ran as the measure read")
    })

    // Lane B10, finding 7 of the second review: a layout look waits for the page's next change, as every look of the
    // driver does, and answers with the change count its next wait reads.
    test(`${engine}: a layout look answers with the page's change count, and the next one waits only until the page changes`, { timeout: 120_000 }, async (t) => {
      const site = await servePages(t, { '/': `<body style="margin:0"><div data-testid="box" style="position:absolute;left:10px;top:10px;width:50px;height:50px;background:rgb(0,0,255)"></div><script>setTimeout(() => { document.querySelector('[data-testid=box]').style.left = '200px' }, 1500)</script>` })
      const browser = await launchOn(engine)
      const page = await openOn(t, browser, site.url)
      await goto(page, '/')
      const box = { by: 'testId' as const, value: 'box' }
      const first = await page.execute({ kind: 'observeLayout', locator: box }, defaultTimeouts.action)
      assert.ok(first.ok && first.kind === 'observeLayout', JSON.stringify(first))
      assert.equal(first.observation.targets[0]?.element?.box.left, 10)
      assert.ok(first.changes !== undefined, 'the layout look answers with the page\'s change count')
      const waited = await page.execute({ kind: 'observeLayout', locator: box, after: { changes: first.changes, waitMs: 6000 } }, defaultTimeouts.action)
      assert.ok(waited.ok && waited.kind === 'observeLayout', JSON.stringify(waited))
      assert.equal(waited.observation.targets[0]?.element?.box.left, 200, 'the look waited for the box to move, and measured it moved')
      assert.ok((waited.waitedMs ?? 0) < 3000, `the look waited ${waited.waitedMs} ms of its 6000 for a change that came 1500 ms after the page opened`)
      assert.ok(waited.changes !== undefined && waited.changes > first.changes, `the count moved on: ${first.changes} then ${waited.changes}`)
      t.diagnostic(`${engine}: the layout look waited ${waited.waitedMs} ms for the page's change; counts ${first.changes} then ${waited.changes}`)
    })
  }

  test(`${engine}: frames come by the engine's route, stamped in order, and none after the stop`, { timeout: 120_000 }, async (t) => {
    const site = await servePages(t, { '/': `<body style="margin:0"><div id="moving" style="width:100px;height:100px;background:rgb(0,128,0)"></div><script>let x = 0; setInterval(() => { x = (x + 7) % 400; document.getElementById('moving').style.marginLeft = x + 'px' }, 16)</script>` })
    const browser = await launchOn(engine)
    const page = await openOn(t, browser, site.url)
    const identity = { testId: 'frames', attemptId: 'frames1', app: 'web', sessionId: 'frames1:web' }
    name(page, { sessionId: identity.sessionId, owner: { runId: 'frames-run', ...identity }, runtime: webRuntimeIdentity(browser, engine) })
    await goto(page, '/')
    assert.ok(page.frameSource !== undefined)
    const source = page.frameSource(identity)
    assert.deepEqual(source.availability(), { available: true, mode: frameRoute(engine) })
    const clock = microsecondsSince(performance.now())
    const frames: CapturedFrame[] = []
    let stopped = false
    let afterStop = 0
    const started = await source.start({ fps: 10, clock, deliver: (frame) => { if (stopped) afterStop += 1; frames.push(frame) }, ended: () => undefined, timeoutMs: setupMs })
    assert.deepEqual(started, { ok: true, mode: frameRoute(engine) })
    await delay(1500) // the moving page paints for a second and a half, which the source captures at 10 frames a second
    // A frame waiting for its turn is handed over before the stop answers; nothing comes after it.
    const stats = await source.stop(closeMs)
    stopped = true
    await delay(300) // a frame already on its way when the stream stopped would arrive in this time
    assert.equal(afterStop, 0, 'nothing is handed over after the stop')
    assert.ok(frames.length >= 5, `at least 5 frames in 1.5 s at 10 a second, not ${frames.length}`)
    assert.ok(frames.every((frame, index) => index === 0 || frame.timestampUs >= (frames[index - 1]?.timestampUs ?? 0)), 'stamps never go back')
    assert.ok(frames.every((frame) => frame.format === 'jpeg' && frame.bytes[0] === 0xff && frame.bytes[1] === 0xd8), 'every frame is a JPEG as the browser encoded it')
    assert.equal(stats.mode, frameRoute(engine))
    t.diagnostic(`${engine} ${stats.mode}: ${frames.length} frames handed over, ${stats.superseded} superseded, ${stats.dropped} dropped`)
  })

  // Lane E, 2 December 2026: Chrome sends a frame only when the page paints, and can send none of a new document's first
  // paint, so a page that paints once and stays still was missing from a recording, white or the page before it. Every
  // still page a test goes to is kept within the floor's time and a second, as Chrome's frame or as a picture of it.
  test(`${engine}: every still page a test goes to is in the recording, from about:blank, on the same site and on another`, { timeout: 180_000 }, async (t) => {
    const site = await servePages(t, { '/blue': '<body style="margin:0;background:rgb(0,0,255)">', '/green': '<body style="margin:0;background:rgb(0,255,0)">' })
    const other = site.url.replace('127.0.0.1', 'localhost')
    const { recorder, media, page, clock, probe } = await recordingOn(t, engine, site.url, undefined)
    const visits = [['/blue', isBlue], ['/green', isGreen], [`${other}/blue`, isBlue], [`${other}/green`, isGreen], ['/blue', isBlue], ['/green', isGreen]] as const
    const missing: string[] = []
    // On the stream a page is kept within the floor's time and its picture's; on the loop within a screenshot's round
    // trip, which a loaded Mac stretched to seconds on WebKit, so the loop's case waits up to three screenshots' limits.
    const dwellMs = frameRoute(engine) === 'screencast' ? paintFloorMs + 2000 : 15_000
    for (const [url, shows] of visits) {
      const fromUs = clock()
      await goto(page, url)
      if (!(await keptColour(recorder.recording('web'), fromUs, clock, shows, dwellMs))) missing.push(url)
    }
    const [recording] = await recorder.finish()
    t.diagnostic(`${engine}: ${visits.length - missing.length} of ${visits.length} still pages kept; ${describeProbe(engine, probe, 0, recording)}`)
    assert.deepEqual(missing, [], 'every still page is in the recording')
    assert.equal(await media.close(), undefined)
  })

  test(`${engine}: a recording in Retest's own process is VP9 in WebM, and keeps its frames for AI checks`, { timeout: 120_000 }, async (t) => {
    // The page turns green when the case asks, once a blue frame is kept: a loop of screenshots sees a state only if it
    // lasts one screenshot's round trip, which a loaded Mac stretched past the 700 ms this page once stayed blue.
    const site = await servePages(t, { '/': `<body style="margin:0;background:rgb(0,0,255)"><button data-testid="go" style="position:absolute;left:0;top:0;width:8px;height:8px;border:0;background:rgb(0,0,255)" onclick="document.body.style.background = 'rgb(0,255,0)'"></button>` })
    const { recorder, media, page, clock, runFolder, probe } = await recordingOn(t, engine, site.url, undefined)
    const openedUs = clock()
    await goto(page, '/')
    const keptBlue = await keptColour(recorder.recording('web'), openedUs, clock, isBlue)
    if (!keptBlue) t.diagnostic(`${engine}: no blue frame kept; the page was opened at ${openedUs} us; kept: ${JSON.stringify(await keptTimeline(recorder.recording('web'), 0, clock()))}; ${describeProbe(engine, probe, openedUs)}`)
    assert.ok(keptBlue, 'the recording kept a frame of the page as it opened')
    const changedUs = clock()
    okResult(await page.execute({ kind: 'click', locator: { by: 'testId', value: 'go' } }, defaultTimeouts.action))
    const keptGreen = await keptColour(recorder.recording('web'), changedUs, clock, isGreen)
    // What the store held and the probe saw, for a failure on a loaded machine where the first frames came late (macOS).
    if (!keptGreen) t.diagnostic(`${engine}: no green frame kept; the page was opened at ${openedUs} us; kept: ${JSON.stringify(await keptTimeline(recorder.recording('web'), 0, clock()))}; ${describeProbe(engine, probe, openedUs)}`)
    assert.ok(keptGreen, 'the recording kept a frame of the page after it changed')
    const [recording] = await recorder.finish()
    assert.ok(recording !== undefined)
    assert.equal(recording.status, 'complete', JSON.stringify(recording.gaps))
    const path = recording.path
    assert.ok(path !== undefined && path.endsWith('.webm'), path)
    assert.deepEqual([recording.video?.codec, recording.video?.container], ['vp9', 'webm'])
    assert.equal(recording.mode, frameRoute(engine))
    const video = readFileSync(join(runFolder, path))
    assert.equal(video.subarray(0, 4).toString('hex'), '1a45dfa3', 'a WebM file, as Rehearsal tells it by its first bytes')
    assert.ok(video.byteLength > 0 && video.byteLength <= 20 * 1024 * 1024)
    const pixels = decodedVideo(join(runFolder, path))
    if (pixels === undefined) t.diagnostic('no ffmpeg of the machine to decode the video with; its frames were checked through the kept frames')
    else {
      assert.equal(pixels.length, recording.video?.outputFrames, 'the video holds one frame per tick Retest placed')
      if (!(pixels.some(isBlue) && pixels.some(isGreen))) t.diagnostic(`${engine}: the video's frames ${JSON.stringify(pixels)}; ${describeProbe(engine, probe, openedUs, recording)}`)
      assert.ok(pixels.some(isBlue) && pixels.some(isGreen))
    }
    t.diagnostic(`${engine}: the floor took ${probe.pictures} pictures`)
    assert.equal(await media.close(), undefined)
  })

  test(`${engine}: no frame from inside a secret's stretch is kept or encoded, and frames start again after the field is empty`, { timeout: 180_000 }, async (t) => {
    const site = await servePages(t, {
      '/': `<body style="margin:0;background:rgb(0,0,255)"><input data-testid="entry" style="position:absolute;left:10px;top:10px" oninput="document.body.style.background = this.value === '' ? 'rgb(0,255,0)' : 'rgb(255,0,0)'">`,
      // The page goes green 150 ms after its field is empty, a lag shorter than the stream's hold after a stretch.
      '/late': `<body style="margin:0;background:rgb(0,0,255)"><input data-testid="entry" style="position:absolute;left:10px;top:10px" oninput="if (this.value === '') setTimeout(() => { document.body.style.background = 'rgb(0,255,0)' }, 150); else document.body.style.background = 'rgb(255,0,0)'">`,
    })
    const restarts: Promise<unknown>[] = []
    let held: AttemptRecorder | undefined
    const policy = (clock: () => number): PixelCapturePolicy => new PixelCapturePolicy({ clock, rules: () => defaultAppPixelRules, record: (record) => {
      if (record.type === 'capture.withheld') held?.withhold(record.sessionId, record.fromUs)
      if (record.type === 'capture.resumed') restarts.push(held?.resume(record.sessionId) ?? Promise.resolve())
    } })
    const { recorder, media, page, clock, runFolder, identity, judge, probe } = await recordingOn(t, engine, site.url, policy)
    held = recorder
    assert.ok(judge !== undefined)
    const openedUs = clock()
    await goto(page, '/')
    const keptBlue = await keptColour(recorder.recording('web'), openedUs, clock, isBlue)
    if (!keptBlue) t.diagnostic(`${engine}: no blue frame kept; the page was opened at ${openedUs} us; kept: ${JSON.stringify(await keptTimeline(recorder.recording('web'), 0, clock()))}; ${describeProbe(engine, probe, openedUs)}`)
    assert.ok(keptBlue, 'the recording kept a frame of the page before the secret')
    const fact = { kind: 'unread' as const, reason: 'The test reads no field fact.' }
    const trial = async (label: string): Promise<void> => {
      const entry = judge.beginSecretEntry({ identity, secret: 'synthetic', field: 'entry', fact })
      okResult(await page.execute({ kind: 'fill', locator: { by: 'testId', value: 'entry' }, value: randomUUID() }, defaultTimeouts.action))
      judge.endSecretEntry(entry, { fact, input: 'sent' })
      okResult(await page.execute({ kind: 'fill', locator: { by: 'testId', value: 'entry' }, value: '' }, defaultTimeouts.action))
      const emptiedUs = clock()
      judge.fieldChanged(identity, 'entry', 'empty')
      await Promise.all(restarts.splice(0))
      assert.ok(await keptColour(recorder.recording('web'), emptiedUs, clock, isGreen), `${label}: the recording kept a frame once the field was empty`)
    }
    const trials = 20
    for (let index = 0; index < trials; index++) await trial(`trial ${index + 1}`)
    // On the stream a page whose own paint lags behind its field is held back too, for as long as the hold lasts.
    const late = frameRoute(engine) === 'screencast' ? 5 : 0
    if (late > 0) await goto(page, '/late')
    for (let index = 0; index < late; index++) await trial(`late trial ${index + 1}`)
    const stretches = judge.stretches()
    assert.equal(stretches.length, trials + late)
    const kept = await allKept(recorder.recording('web'), clock)
    const red = kept.filter(isRed)
    assert.deepEqual(red.length, 0, `no kept frame shows the secret's red page: ${red.length} of ${kept.length} did`)
    const [recording] = await recorder.finish()
    assert.ok(recording?.path)
    assert.ok(recording.gaps.some((gap) => gap.code === 'pixels_withheld'))
    const pixels = decodedVideo(join(runFolder, recording.path))
    if (pixels === undefined) t.diagnostic('no ffmpeg of the machine to decode the video with; every encoded frame is a kept frame, and none of those was red')
    else {
      assert.equal(pixels.some(isRed), false, 'no decoded video frame shows the red page')
      if (!(pixels.some(isBlue) && pixels.some(isGreen))) t.diagnostic(`${engine}: the video's frames ${JSON.stringify(pixels)}; ${describeProbe(engine, probe, openedUs, recording)}`)
      assert.ok(pixels.some(isBlue) && pixels.some(isGreen))
    }
    t.diagnostic(`${engine} ${recording.mode}: ${trials + late} stretches, ${kept.length} kept frames, none red; the stream waits ${restartHoldMs} ms after a stretch; the floor took ${probe.pictures} pictures`)
    assert.equal(await media.close(), undefined)
  })

  // Lane E, 2 December 2026, R1: the floor under the stream takes a picture when a page changes and Chrome sends nothing,
  // and it must never take one inside a secret's stretch. This page changes its address as text is typed, which arms the
  // floor inside the stretch; the field stays full, the page red, for twice the floor's time. No kept or encoded frame
  // may be red.
  test(`${engine}: a page that changes inside a secret's stretch is never pictured by the floor while the stretch lasts`, { timeout: 120_000 }, async (t) => {
    const site = await servePages(t, {
      '/': `<body style="margin:0;background:rgb(0,0,255)"><input data-testid="entry" style="position:absolute;left:10px;top:10px" oninput="if (this.value === '') { document.body.style.background = 'rgb(0,255,0)' } else { document.body.style.background = 'rgb(255,0,0)'; history.pushState(null, '', '?typed=' + this.value.length) }">`,
    })
    const restarts: Promise<unknown>[] = []
    let held: AttemptRecorder | undefined
    const policy = (clock: () => number): PixelCapturePolicy => new PixelCapturePolicy({ clock, rules: () => defaultAppPixelRules, record: (record) => {
      if (record.type === 'capture.withheld') held?.withhold(record.sessionId, record.fromUs)
      if (record.type === 'capture.resumed') restarts.push(held?.resume(record.sessionId) ?? Promise.resolve())
    } })
    const { recorder, media, page, clock, runFolder, identity, judge, probe } = await recordingOn(t, engine, site.url, policy)
    held = recorder
    assert.ok(judge !== undefined)
    const fact = { kind: 'unread' as const, reason: 'The test reads no field fact.' }
    const rounds = 4
    for (let index = 0; index < rounds; index++) {
      await goto(page, '/')
      const entry = judge.beginSecretEntry({ identity, secret: 'synthetic', field: 'entry', fact })
      okResult(await page.execute({ kind: 'fill', locator: { by: 'testId', value: 'entry' }, value: randomUUID() }, defaultTimeouts.action))
      judge.endSecretEntry(entry, { fact, input: 'sent' })
      await delay(paintFloorMs * 2) // the floor's time passes with the field full and the page red
      okResult(await page.execute({ kind: 'fill', locator: { by: 'testId', value: 'entry' }, value: '' }, defaultTimeouts.action))
      const emptiedUs = clock()
      judge.fieldChanged(identity, 'entry', 'empty')
      await Promise.all(restarts.splice(0))
      assert.ok(await keptColour(recorder.recording('web'), emptiedUs, clock, isGreen), `round ${index + 1}: the recording kept a frame once the field was empty`)
    }
    const kept = await allKept(recorder.recording('web'), clock)
    assert.deepEqual(kept.filter(isRed).length, 0, `no kept frame shows the secret's red page, of ${kept.length}`)
    const [recording] = await recorder.finish()
    assert.ok(recording?.path, JSON.stringify(recording))
    const pixels = decodedVideo(join(runFolder, recording.path))
    if (pixels !== undefined) assert.equal(pixels.some(isRed), false, 'no decoded video frame shows the red page')
    t.diagnostic(`${engine}: ${rounds} stretches past the floor's time, ${kept.length} kept frames, none red; ${describeProbe(engine, probe, 0, recording)}`)
    assert.equal(await media.close(), undefined)
  })

  // Lane B10, finding 3 of the second review: two secrets typed 100 ms apart, the second inside the hold that follows the
  // first. On the stream the page paints late, so a stream that started again 300 ms after the first stretch, and not
  // after the second, would keep a red frame; on the loop every picture is asked for after the stretch it follows.
  test(`${engine}: two secrets typed 100 ms apart keep no frame of either stretch, and the recording goes on after the second`, { timeout: 180_000 }, async (t) => {
    const site = await servePages(t, {
      '/': `<body style="margin:0;background:rgb(0,0,255)"><input data-testid="entry" style="position:absolute;left:10px;top:10px" oninput="document.body.style.background = this.value === '' ? 'rgb(0,255,0)' : 'rgb(255,0,0)'">`,
      '/late': `<body style="margin:0;background:rgb(0,0,255)"><input data-testid="entry" style="position:absolute;left:10px;top:10px" oninput="if (this.value === '') setTimeout(() => { document.body.style.background = 'rgb(0,255,0)' }, 150); else document.body.style.background = 'rgb(255,0,0)'">`,
    })
    const restarts: Promise<unknown>[] = []
    // What the policy said and when, on the recording's clock, for a pair whose recording does not go on.
    const told: string[] = []
    let held: AttemptRecorder | undefined
    const policy = (clock: () => number): PixelCapturePolicy => new PixelCapturePolicy({ clock, rules: () => defaultAppPixelRules, record: (record) => {
      told.push(`${record.type} at ${clock()}`)
      if (record.type === 'capture.withheld') held?.withhold(record.sessionId, record.fromUs)
      if (record.type === 'capture.resumed') restarts.push(held?.resume(record.sessionId) ?? Promise.resolve())
    } })
    const { recorder, media, page, clock, runFolder, identity, judge, probe } = await recordingOn(t, engine, site.url, policy)
    held = recorder
    assert.ok(judge !== undefined)
    const openedUs = clock()
    await goto(page, frameRoute(engine) === 'screencast' ? '/late' : '/')
    const keptBlue = await keptColour(recorder.recording('web'), openedUs, clock, isBlue)
    if (!keptBlue) t.diagnostic(`${engine}: no blue frame kept; the page was opened at ${openedUs} us; ${describeProbe(engine, probe, openedUs)}`)
    assert.ok(keptBlue, 'the recording kept a frame of the page before the secrets')
    const fact = { kind: 'unread' as const, reason: 'The test reads no field fact.' }
    const stretch = async (): Promise<number> => {
      const entry = judge.beginSecretEntry({ identity, secret: 'synthetic', field: 'entry', fact })
      okResult(await page.execute({ kind: 'fill', locator: { by: 'testId', value: 'entry' }, value: randomUUID() }, defaultTimeouts.action))
      judge.endSecretEntry(entry, { fact, input: 'sent' })
      okResult(await page.execute({ kind: 'fill', locator: { by: 'testId', value: 'entry' }, value: '' }, defaultTimeouts.action))
      judge.fieldChanged(identity, 'entry', 'empty')
      return clock()
    }
    const pairs = 5
    // A pair stages the race only when its second stretch ends inside the hold after the first. Only a stream holds
    // itself after a stretch; the loop of screenshots WebKit records with on macOS has no hold, so there every pair counts.
    // On a loaded machine two fills can take longer than the hold (a Mac running 16 copies of this file: 335 to 530 ms),
    // and such a pair stages nothing, though it too may keep no red frame. So pairs are typed until five ended inside
    // the hold, twenty at most.
    let inside = 0
    let typed = 0
    const outside: number[] = []
    for (; typed < pairs * 4 && inside < pairs; typed++) {
      const index = typed
      const firstEndedUs = await stretch()
      await delay(100) // the second secret is typed 100 ms after the first stretch ends, inside the hold that follows it
      const secondEndedUs = await stretch()
      if (frameRoute(engine) !== 'screencast' || secondEndedUs - firstEndedUs < restartHoldMs * 1000) inside += 1
      else outside.push(Math.round((secondEndedUs - firstEndedUs) / 1000))
      await Promise.all(restarts.splice(0))
      const goesOn = await keptColour(recorder.recording('web'), secondEndedUs, clock, isGreen)
      // Lane G1: every frame kept from the first stretch's end on, with its time, colour and fate, and what the policy
      // said, when a pair's recording does not go on, so a frame of either stretch can be told from one after it.
      if (!goesOn) t.diagnostic(`pair ${index + 1}: first ended ${firstEndedUs}, second ended ${secondEndedUs}, now ${clock()}; policy ${told.join(', ')}; kept ${JSON.stringify(await keptTimeline(recorder.recording('web'), firstEndedUs, clock()))}`)
      assert.ok(goesOn, `pair ${index + 1}: the recording kept a frame once the field was empty again`)
    }
    assert.equal(inside, pairs, `${pairs} pairs whose second stretch ended inside the hold, of ${typed} typed; the others ended ${outside.join(', ')} ms after their first`)
    assert.equal(judge.stretches().length, typed * 2)
    const kept = await allKept(recorder.recording('web'), clock)
    assert.deepEqual(kept.filter(isRed).length, 0, `no kept frame shows the secret's red page, of ${kept.length}`)
    const [recording] = await recorder.finish()
    assert.ok(recording?.path, JSON.stringify(recording))
    assert.notEqual(recording.stoppedBy, 'source', `the capture went on through every pair: ${JSON.stringify(recording.gaps)}`)
    const pixels = decodedVideo(join(runFolder, recording.path))
    if (pixels === undefined) t.diagnostic('no ffmpeg of the machine to decode the video with; every encoded frame is a kept frame, and none of those was red')
    else assert.equal(pixels.some(isRed), false, 'no decoded video frame shows the red page')
    t.diagnostic(`${engine} ${recording.mode}: ${typed} pairs of stretches 100 ms apart, ${inside} ending inside the hold, ${kept.length} kept frames, none red; the floor took ${probe.pictures} pictures`)
    assert.equal(await media.close(), undefined)
  })

  // The same rule where the stream holds itself, as an agent session's live frames do: a stretch that begins and ends
  // inside the hold after another moves the stream's start to 300 ms after its own end.
  test(`${engine}: a held stream starts again ${restartHoldMs} ms after the last of two stretches 100 ms apart, not the first`, { skip: (frameRoute(engine) === 'screencast' ? false : 'this engine records here with a loop of screenshots, which asks for no picture during a stretch and has no hold'), timeout: 120_000 }, async (t) => {
    const site = await servePages(t, { '/': `<body style="margin:0"><div id="moving" style="width:100px;height:100px;background:rgb(0,128,0)"></div><script>let x = 0; setInterval(() => { x = (x + 7) % 400; document.getElementById('moving').style.marginLeft = x + 'px' }, 16)</script>` })
    const browser = await launchOn(engine)
    const page = await openOn(t, browser, site.url)
    const identity = { testId: 'hold', attemptId: 'hold1', app: 'web', sessionId: 'hold1:web' }
    name(page, { sessionId: identity.sessionId, owner: { runId: 'hold-run', ...identity }, runtime: webRuntimeIdentity(browser, engine) })
    await goto(page, '/')
    assert.ok(page.frameSource !== undefined)
    const source = page.frameSource(identity)
    const clock = microsecondsSince(performance.now())
    const suspension = new CaptureSuspension()
    const arrivals: number[] = []
    const started = await source.start({
      fps: 10, clock, timeoutMs: setupMs, deliver: (frame) => void arrivals.push(frame.timestampUs), ended: () => undefined,
      withheld: () => suspension.suspended, onWithholdingChange: (listener) => suspension.listen((suspended) => listener(suspended)),
    })
    assert.deepEqual(started, { ok: true, mode: 'screencast' })
    await delay(500) // the moving page paints for half a second before the first stretch
    suspension.suspend()
    await delay(50) // the first stretch lasts 50 ms
    suspension.resume()
    const firstEndedUs = clock()
    await delay(100) // the second stretch begins 100 ms after the first ends, inside the hold that follows it
    suspension.suspend()
    await delay(50) // the second stretch lasts 50 ms
    suspension.resume()
    const secondEndedUs = clock()
    await delay(1000) // the stream starts again and the page paints on for a second
    await source.stop(closeMs)
    const after = arrivals.filter((us) => us > firstEndedUs)
    assert.ok(after.length > 0, 'frames came again after the stretches')
    const [first = 0] = after
    assert.ok(first >= secondEndedUs + restartHoldMs * 1000, `the first frame came ${Math.round((first - secondEndedUs) / 1000)} ms after the second stretch ended, not ${restartHoldMs}`)
    t.diagnostic(`${engine}: the first frame came ${Math.round((first - secondEndedUs) / 1000)} ms after the second stretch ended, ${Math.round((first - firstEndedUs) / 1000)} ms after the first`)
  })
}

// The recorder's own failures: each ends the recording with the record a reader already knows, leaves no ffmpeg behind,
// and keeps no partial file as a video.
const flickering = '<body style="margin:0"><script>let n = 0; setInterval(() => { document.body.style.background = (n++ % 2) ? "#0000ff" : "#00ff00" }, 20)</script>'
// A page of fresh noise every 50 ms, so each frame is a large JPEG and a stalled encoder's pipe fills at once.
const noisy = '<body style="margin:0"><canvas id="noise" width="1280" height="720"></canvas><script>const drawn = document.getElementById("noise").getContext("2d"); setInterval(() => { const image = drawn.createImageData(1280, 720); const pixels = new Uint32Array(image.data.buffer); for (let at = 0; at < pixels.length; at++) pixels[at] = (Math.random() * 0xffffff) | 0xff000000; drawn.putImageData(image, 0, 0) }, 50)</script>'

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// A stopped process takes nothing from its pipe: SIGSTOP on macOS and Linux, every thread suspended on Windows.
function stall(pid: number): void {
  if (process.platform === 'win32') suspendProcess(pid)
  else process.kill(pid, 'SIGSTOP')
}

function resume(pid: number): void {
  if (process.platform === 'win32') resumeProcess(pid)
  else process.kill(pid, 'SIGCONT')
}

// Every finished or partial video and kept frames' file under a folder, as paths relative to it with `/`.
function recordingFiles(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((path) => /\.(webm|mp4)(\.partial|\.copying)?$|\.frames$/.test(path)).map((path) => path.split(sep).join('/')).sort()
}

function noWholeVideo(runFolder: string, recording: RecordingRecord): void {
  assert.equal(recording.path, undefined, 'a recording whose encoder failed names no video')
  assert.ok(recordingFiles(runFolder).every((path) => !/\.(webm|mp4)$/.test(path)), `no file is kept as a whole video: ${recordingFiles(runFolder).join(', ')}`)
  if (recording.partialPath !== undefined) assert.match(recording.partialPath, /\.webm\.partial$/)
}

test('chromium: an encoder killed mid-run ends its recording unavailable, names the failure and keeps no partial file as a video', { timeout: 120_000 }, async (t) => {
  const site = await servePages(t, { '/': flickering })
  const { recorder, media, page, clock, runFolder, encoders } = await recordingOn(t, 'chromium', site.url, undefined)
  const openedUs = clock()
  await goto(page, '/')
  assert.ok(await keptColour(recorder.recording('web'), openedUs, clock, (colour) => isBlue(colour) || isGreen(colour)), 'the recording kept frames before the kill')
  const [encoder] = encoders
  assert.ok(encoder !== undefined && encoder > 0 && alive(encoder), 'the recording has its own encoder')
  process.kill(encoder, 'SIGKILL')
  await waitFor('the killed encoder gone', () => !alive(encoder))
  const [recording] = await recorder.finish()
  assert.ok(recording !== undefined)
  assert.equal(recording.status, 'unavailable')
  assert.ok(recording.gaps.some((gap) => gap.code === 'encoder_failed'), JSON.stringify(recording.gaps))
  noWholeVideo(runFolder, recording)
  assert.equal(await media.close(), undefined)
  assert.ok(encoders.every((pid) => !alive(pid)), 'no encoder is left')
})

test('chromium: an encoder that stops taking frames is stopped after the start\'s stall time, and its recording names it', { timeout: 120_000 }, async (t) => {
  const site = await servePages(t, { '/': flickering })
  const { recorder, media, page, clock, runFolder, encoders } = await recordingOn(t, 'chromium', site.url, undefined, { limits: { stallMs: 2000 } })
  const openedUs = clock()
  await goto(page, '/')
  assert.ok(await keptColour(recorder.recording('web'), openedUs, clock, (colour) => isBlue(colour) || isGreen(colour)), 'the recording kept frames before the stall')
  const [encoder] = encoders
  assert.ok(encoder !== undefined && alive(encoder))
  stall(encoder)
  try {
    await waitFor('the stalled encoder stopped by the recording', () => !alive(encoder), 15_000)
  } finally {
    if (alive(encoder)) resume(encoder)
  }
  const [recording] = await recorder.finish()
  assert.ok(recording !== undefined)
  assert.equal(recording.status, 'unavailable')
  const failed = recording.gaps.find((gap) => gap.code === 'encoder_failed')
  assert.match(failed?.message ?? '', /took no frame for 2000 ms/, JSON.stringify(recording.gaps))
  noWholeVideo(runFolder, recording)
  assert.equal(await media.close(), undefined)
  assert.ok(encoders.every((pid) => !alive(pid)), 'no encoder is left')
})

// How many frames the page hands on while the encoder is stalled. A queue of two kept four of them in every Linux run,
// the two queued among them, and let the rest go, so sixteen leave two to spare over the ten the case asks for.
const stallFrames = 16

test('chromium: a queue that backs up while the encoder is stalled drops its oldest frames, names them, and the video still plays', { timeout: 120_000 }, async (t) => {
  const site = await servePages(t, { '/': noisy })
  // The recorder's own stall time is longer than the case's longest stall, so it never stops the encoder here.
  const { recorder, media, page, clock, runFolder, encoders, probe } = await recordingOn(t, 'chromium', site.url, undefined, { limits: { queueFrames: 2, stallMs: 60_000 } })
  const openedUs = clock()
  await goto(page, '/')
  assert.ok(await keptColour(recorder.recording('web'), openedUs, clock, () => true), 'the recording kept frames before the stall')
  const [encoder] = encoders
  assert.ok(encoder !== undefined && alive(encoder))
  const startedAt = new Date()
  const fromUs = clock()
  stall(encoder)
  try {
    // The stall lasts until the page has handed on its frames, not a fixed time: a Mac running 16 copies of this file at
    // once paints this page slower than the recording's 10 frames a second, and a fixed 2.5 s then saw too few of them.
    await waitFor(`${stallFrames} frames handed on while the encoder is stalled`, () => framesBetween(probe, fromUs, clock()) >= stallFrames, 45_000)
  } finally {
    resume(encoder)
  }
  const stalled: EncoderStall = { fromUs, toUs: clock(), startedAt }
  const [recording] = await recorder.finish()
  assert.ok(recording?.path !== undefined, JSON.stringify(recording))
  t.diagnostic(describeStall(probe, stalled, recording))
  assert.equal(recording.status, 'partial')
  assert.ok((recording.media?.dropped ?? 0) >= 10, `a queue of two drops at least ten of the ${framesBetween(probe, stalled.fromUs, stalled.toUs)} frames handed on in the stall: ${recording.media?.dropped}`)
  assert.ok(recording.gaps.some((gap) => gap.code === 'frames_dropped'))
  const pixels = decodedVideo(join(runFolder, recording.path))
  if (pixels !== undefined) assert.equal(pixels.length, recording.video?.outputFrames)
  assert.equal(await media.close(), undefined)
  assert.ok(encoders.every((pid) => !alive(pid)), 'no encoder is left')
})

test('chromium: a run interrupted mid-recording finishes the video it has, says the attempt ended it, and leaves no encoder', { timeout: 120_000 }, async (t) => {
  const site = await servePages(t, { '/': flickering })
  const interruption = new AbortController()
  const { recorder, media, page, clock, runFolder, encoders } = await recordingOn(t, 'chromium', site.url, undefined, { runSignal: interruption.signal })
  const openedUs = clock()
  await goto(page, '/')
  assert.ok(await keptColour(recorder.recording('web'), openedUs, clock, (colour) => isBlue(colour) || isGreen(colour)), 'the recording kept frames before the interruption')
  interruption.abort()
  const [recording] = await recorder.finish()
  assert.ok(recording?.path !== undefined, JSON.stringify(recording))
  assert.equal(recording.stoppedBy, 'attempt_ended')
  assert.deepEqual([recording.video?.codec, readFileSync(join(runFolder, recording.path)).subarray(0, 4).toString('hex')], ['vp9', '1a45dfa3'])
  assert.ok(recordingFiles(runFolder).every((path) => !path.endsWith('.partial')), 'nothing partial is left')
  assert.equal(await media.close(), undefined)
  assert.ok(encoders.every((pid) => !alive(pid)), 'no encoder is left')
})

const waitingTest = `import { test } from '@rehearsal-labs/retest'; test('waits', async ({ page }) => { await page.goto('/'); await new Promise((resolve) => setTimeout(resolve, 10000)) })` // a test that waits, to be killed

// Every process whose parent is `parent`, by pid and program, from ps on macOS and Linux; for a failure's diagnostic.
function childrenOf(parent: number): string[] {
  if (launchesHeldByJob) return []
  return execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8', timeout: 5000 }).split('\n').flatMap((row) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(row)
    return match?.[1] !== undefined && Number(match[2]) === parent ? [`${match[1]} ${match[3]?.trim() ?? ''}`] : []
  })
}

// The encoders of the process that records, Playwright's ffmpeg by its program's name: from ps on macOS and Linux, and
// on Windows from the job recordingRun holds the run in.
function encodersOf(parent: number): number[] {
  const named = (image: string): boolean => /^ffmpeg-(linux|mac|win64\.exe)$/i.test(image)
  if (launchesHeldByJob) {
    const supervisor = heldLaunches()?.supervisor
    assert.ok(supervisor !== undefined, 'the harness reads the run\'s processes through retest-supervisor')
    return supervisor.members(supervisor.runnerJob).filter((entry) => entry.parentPid === parent && named(win32.basename(entry.image ?? ''))).map((entry) => entry.pid)
  }
  return execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8', timeout: 5000 }).split('\n').flatMap((row) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(row)
    const command = match?.[3]?.trim().split('/').at(-1) ?? ''
    return match?.[1] !== undefined && Number(match[2]) === parent && named(command) ? [Number(match[1])] : []
  })
}

test('chromium: a run killed outright mid-recording leaves no encoder, and the next run removes its partial video and kept frames', { skip: recordingSkip, timeout: 120_000 }, async (t) => {
  const started = await recordingRun(t, waitingTest) // the test waits ten seconds, long enough to be killed while it records
  const media = await started.retest.waitForEvent('media.started')
  const browser = await started.retest.waitForEvent('browser.started')
  await started.retest.waitForEvent('recording.started')
  await started.retest.waitForEvent('action.completed', (event) => event.command === 'goto')
  const gone = performance.now()
  // Killed once the recording has written its partial video: a fixed second was too short on a loaded machine, where the
  // first frames came later and the run was killed before the encoder had a file (lane B9).
  await waitFor('the recording wrote its partial video', () => recordingFiles(started.output).some((path) => path.endsWith('.webm.partial')), 15_000)
  const encoders = encodersOf(media.media.pid)
  if (encoders.length !== 1) t.diagnostic(`the partial video came ${Math.round(performance.now() - gone)} ms after the goto; the processes whose parent is ${media.media.pid}: ${JSON.stringify(childrenOf(media.media.pid))}`)
  assert.equal(encoders.length, 1, 'the recording has one encoder, a child of the process that records')
  started.retest.killOutright()
  const killed = await readFinishedRun(started)
  assert.deepEqual([killed.exit, killed.result], [killedExit, undefined])
  await waitFor('the encoder ended once the run that fed it was gone', () => encoders.every((pid) => !alive(pid)), 15_000)
  const left = recordingFiles(started.output)
  t.diagnostic(`left on disk after the kill: ${left.join(', ') || 'nothing'}; the browser ${alive(browser.pid) ? 'still runs' : 'is gone'}`)
  assert.ok(left.some((path) => path.endsWith('.webm.partial')), 'the killed run left its video as a partial file, never as a whole one')
  assert.ok(left.every((path) => !/\.(webm|mp4)$/.test(path)), 'no file is kept as a whole video')
  const rebuilt = rebuildResult(killed.events)
  assert.equal(rebuilt.files.flatMap((file) => file.tests)[0]?.recordings?.[0]?.gaps[0]?.code, 'run_stopped')
  const events: EventBody[] = []
  const next = new RunMedia({
    location: (signal) => discoverPlaywrightMedia(undefined, process.env, setupMs, signal),
    start: startPlaywrightMedia,
    emit: (event) => void events.push(event),
    timeouts: { start: setupMs, close: closeMs, leftovers: closeMs },
    runFolder: join(dirname(started.output), 'current'),
  })
  t.after(() => next.close())
  assert.equal((await next.acquire()).ok, true)
  await waitFor('the killed run\'s leftovers removed by the next run', () => events.some((event) => event.type === 'media.leftovers' && event.removed.length > 0), 15_000)
  assert.deepEqual(recordingFiles(started.output), [], 'the next run removed the killed run\'s partial video and kept frames')
  assert.equal(await next.close(), undefined)
})

type Recording = { recorder: AttemptRecorder; media: RunMedia; page: WebSession; clock: () => number; runFolder: string; identity: { testId: string; attemptId: string; app: string; sessionId: string }; judge: PixelCapturePolicy | undefined; encoders: number[]; probe: CaptureProbe }

/** What a recording of a test may be given beyond the run's own: limits of the recorder's start, and the run's signal. */
type RecordingOptions = { readonly limits?: Pick<StartRecording, 'queueFrames' | 'stallMs'>; readonly runSignal?: AbortSignal }

async function recordingOn(t: TestContext, engine: WebEngine, url: string, policy: ((clock: () => number) => PixelCapturePolicy) | undefined, options: RecordingOptions = {}): Promise<Recording> {
  const browser = await launchOn(engine)
  const page = await openOn(t, browser, url)
  const identity = { testId: `capture-${engine}`, attemptId: `capture${engine}1`, app: 'web', sessionId: `capture${engine}1:web` }
  const session = { sessionId: identity.sessionId, owner: { runId: 'capture-run', ...identity }, runtime: webRuntimeIdentity(browser, engine) }
  name(page, session)
  const runFolder = await scratchFolder(t)
  const clock = microsecondsSince(performance.now())
  const probe = probeFrames(page, clock)
  t.after(() => probe.loop.disable())
  const judge = policy?.(clock)
  const events: EventBody[] = []
  // Each recording's encoder, Playwright's ffmpeg as a child of this process, by its process id.
  const encoders: number[] = []
  const media = new RunMedia({
    location: (signal) => discoverPlaywrightMedia(undefined, process.env, setupMs, signal),
    start: async (location, timeoutMs, env, signal) => {
      const started = await startPlaywrightMedia(location, timeoutMs, env, signal)
      const record = started.record.bind(started)
      started.record = async (start, budget) => {
        const begun = await record({ ...start, ...options.limits }, budget)
        if (begun.kind === 'started') encoders.push(begun.recording.started.encoderPid)
        return begun
      }
      return started
    },
    emit: (event) => void events.push(event),
    timeouts: { start: setupMs, close: closeMs, leftovers: closeMs },
    runFolder,
  })
  const recorder = new AttemptRecorder({
    media: () => media, runId: 'capture-run', runFolder, ...identity,
    settings: { ...defaultRecordingSettings, record: true, fps: 10, size: { width: 320, height: 240 } },
    records: () => true, withheldFrom: () => undefined, judge, clock, sequences: new ArtifactSequences(),
    timeouts: { start: setupMs, stop: closeMs, deadline: closeMs, finish: closeMs + 5000, release: closeMs },
    keepFrames: true, emit: (event) => void events.push(event),
    ...(options.runSignal === undefined ? {} : { runSignal: options.runSignal }),
  })
  t.after(async () => {
    await recorder.finish()
    await media.close()
  })
  await recorder.start([{ app: 'web', page, browser, touch: false, session }])
  const started = events.find((event) => event.type === 'recording.started')
  assert.ok(started !== undefined, `the recording began: ${JSON.stringify(events)}`)
  return { recorder, media, page, clock, runFolder, identity, judge, encoders, probe }
}

type Colour = readonly number[]
const isBlue = ([red = 0, green = 0, blue = 0]: Colour): boolean => blue > red + green + 80
const isRed = ([red = 0, green = 0, blue = 0]: Colour): boolean => red > green + blue + 80
const isGreen = ([red = 0, green = 0, blue = 0]: Colour): boolean => green > red + blue + 80

// The mean colour of a picture, as RGB.
function meanColour(png: Uint8Array): Colour {
  const image = readPng(png)
  const sums = [0, 0, 0]
  const pixels = image.width * image.height
  for (let at = 0; at < image.data.length; at += 4) for (let channel = 0; channel < 3; channel++) sums[channel] = (sums[channel] ?? 0) + (image.data[at + channel] ?? 0)
  return sums.map((sum) => Math.round(sum / pixels))
}

// Kept frames are fitted to 8 by 6 pixels, which Playwright's ffmpeg writes as PNG.
async function keptColours(recording: AttemptRecording | undefined, fromUs: number, toUs: number): Promise<Colour[]> {
  assert.ok(recording?.state === 'recording', 'the recording keeps its frames')
  const sequence = await recording.store.frames({ fromUs, toUs, maxFrames: 64, maxWidth: 8, maxHeight: 6 }, closeMs)
  assert.equal(sequence.status, 'ok', sequence.message)
  return sequence.frames.map((frame) => {
    assert.equal(frame.format, 'png', 'a fitted frame is a PNG, since Playwright\'s ffmpeg writes no JPEG')
    return meanColour(frame.bytes)
  })
}

// Each kept frame from `fromUs` to `toUs`: when it was captured, its mean colour and its fate.
async function keptTimeline(recording: AttemptRecording | undefined, fromUs: number, toUs: number): Promise<{ readonly captureUs: number; readonly colour: Colour; readonly fate: string }[]> {
  assert.ok(recording?.state === 'recording', 'the recording keeps its frames')
  const sequence = await recording.store.frames({ fromUs, toUs, maxFrames: 64, maxWidth: 8, maxHeight: 6 }, closeMs)
  assert.equal(sequence.status, 'ok', sequence.message)
  return sequence.frames.map((frame) => ({ captureUs: frame.captureUs, colour: meanColour(frame.bytes), fate: frame.fate }))
}

// Whether the kept frames come to hold one from `fromUs` on that `shows` a colour, within a navigation's budget.
async function keptColour(recording: AttemptRecording | undefined, fromUs: number, clock: () => number, shows: (colour: Colour) => boolean, budgetMs: number = defaultTimeouts.navigation): Promise<boolean> {
  const deadline = new Deadline(budgetMs)
  while (!deadline.expired) {
    if ((await keptColours(recording, fromUs, clock())).some(shows)) return true
    await delay(50) // the store is read again for a frame the browser has yet to send
  }
  return false
}

// Every kept frame of the recording so far, read two seconds at a time, at most 20 frames at 10 a second, so no
// sequence leaves one out.
async function allKept(recording: AttemptRecording | undefined, clock: () => number): Promise<Colour[]> {
  const colours: Colour[] = []
  const endUs = clock()
  for (let fromUs = 0; fromUs <= endUs; fromUs += 2_000_000) colours.push(...(await keptColours(recording, fromUs, Math.min(endUs, fromUs + 2_000_000 - 1))))
  return colours
}

// Each frame of a video as one mean pixel, decoded by an ffmpeg of the machine, which Playwright's cannot do; or
// undefined on a machine that has none.
function decodedVideo(path: string): Colour[] | undefined {
  const ffmpeg = process.env['RETEST_TEST_FFMPEG'] ?? ['/usr/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((candidate) => existsSync(candidate))
  if (ffmpeg === undefined || !existsSync(ffmpeg)) return undefined
  const rgb = execFileSync(ffmpeg, ['-v', 'error', '-xerror', '-i', path, '-vf', 'scale=1:1:flags=area', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })
  return Array.from({ length: rgb.length / 3 }, (_, index) => [...rgb.subarray(index * 3, index * 3 + 3)])
}
