import type { TestContext } from 'node:test'
import type { OwnedPage, SessionIdentity, WebEngine, WebRuntime, WebSession } from '../../src/browser/contract.ts'
import type { TakenPicture } from '../../src/browser/screenshot.ts'
import type { AttemptRecording } from '../../src/evaluation/frames.ts'
import type { CapturedFrame } from '../../src/media/capture.ts'
import type { EventBody } from '../../src/protocol/events.ts'
import type { LayoutLook } from '../../src/protocol/layout.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { webRuntimeIdentity } from '../../src/browser/contract.ts'
import { launchBrowser } from '../../src/browser/launch.ts'
import { defaultRecordingSettings } from '../../src/config/read-recording.ts'
import { frameRoute, restartHoldMs } from '../../src/driver/playwright/capture-frames.ts'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { microsecondsSince } from '../../src/media/capture.ts'
import { discoverPlaywrightMedia, startPlaywrightMedia } from '../../src/media/playwright-media.ts'
import { defaultAppPixelRules, PixelCapturePolicy } from '../../src/media/policy.ts'
import { Deadline } from '../../src/protocol/deadline.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { AttemptRecorder, RunMedia } from '../../src/runner/run-media.ts'
import { readPng } from '../../src/shared/png.ts'
import { ArtifactSequences } from '../../src/store/artifacts.ts'
import { closeMs, scratchFolder, servePages, setupMs } from './browser-harness.ts'
import { browserPath } from '../support/test-browser.ts'
import { drivenByPlaywright } from './engines.ts'

// Lane B5 on the Playwright driver, on Chromium, Firefox and WebKit: pictures of the viewport and of one element, the
// layout measure read where the page's own scripts cannot fake it, frames by each engine's route, a recording made in
// Retest's own process with Playwright's ffmpeg, and the pause around a secret, proven with canary colours as
// recording-pixels.test.ts proves it: the page is blue, red while its field holds text, green once the field is empty.
// No kept frame and no frame of the video may be red. The cases run only with RETEST_DRIVER=playwright.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? false : 'lane B5 tests the Playwright driver, and RETEST_DRIVER is not playwright'

const bar = [43, 93, 138]
const swatch = [217, 79, 48]
const stablePage = `<!doctype html><html><body style="margin:0;background:#fff">
<div style="position:absolute;left:0;top:0;width:100%;height:40px;background:rgb(43,93,138)"></div>
<div data-testid="swatch" style="position:absolute;left:24px;top:64px;width:120px;height:80px;background:rgb(217,79,48)"></div>
<div data-testid="never" style="display:none;position:absolute;left:0;top:200px;width:50px;height:50px"></div>
<p data-testid="cut" style="position:absolute;left:300px;top:64px;width:60px;overflow:hidden;white-space:nowrap;margin:0;font:16px monospace">a sentence much wider than its box</p>
<div class="many" style="position:absolute;left:0;top:300px;width:10px;height:10px"></div><div class="many" style="position:absolute;left:20px;top:300px;width:10px;height:10px"></div>
</body></html>`

// The same page, with scripts that make every read of the page's own world lie, before anything else runs.
const hostilePage = stablePage.replace('<body', `<head><script>
  Element.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 })
  window.getComputedStyle = () => ({ display: 'none', visibility: 'hidden', opacity: '0', getPropertyValue: () => 'none' })
  Document.prototype.querySelectorAll = () => []
  Element.prototype.querySelectorAll = () => []
</script></head><body`)

async function launchOn(t: TestContext, engine: WebEngine): Promise<WebRuntime> {
  const folder = await scratchFolder(t)
  const program = engine === 'chromium' ? { executablePath: browserPath() } : {}
  const browser = await launchPlaywright({ engine, ...program, headless: true, logFile: join(folder, 'browser.log') }, setupMs)
  t.after(() => browser.close(closeMs))
  return browser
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
  test(`${engine}: the viewport is pictured whole at the page's scale, and one element clipped to its box`, { skip, timeout: 120_000 }, async (t) => {
    const site = await servePages(t, { '/': stablePage })
    const page = await openOn(t, await launchOn(t, engine), site.url)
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

  test(`${engine}: the layout measure reads the page where its own scripts cannot change what it reads`, { skip, timeout: 120_000 }, async (t) => {
    const site = await servePages(t, { '/': stablePage, '/hostile': hostilePage })
    const page = await openOn(t, await launchOn(t, engine), site.url)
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

  test(`${engine}: frames come by the engine's route, stamped in order, and none after the stop`, { skip, timeout: 120_000 }, async (t) => {
    const site = await servePages(t, { '/': `<body style="margin:0"><div id="moving" style="width:100px;height:100px;background:rgb(0,128,0)"></div><script>let x = 0; setInterval(() => { x = (x + 7) % 400; document.getElementById('moving').style.marginLeft = x + 'px' }, 16)</script>` })
    const browser = await launchOn(t, engine)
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

  test(`${engine}: a recording in Retest's own process is VP9 in WebM, and keeps its frames for AI checks`, { skip, timeout: 120_000 }, async (t) => {
    const site = await servePages(t, { '/': `<body style="margin:0;background:rgb(0,0,255)"><script>setTimeout(() => { document.body.style.background = 'rgb(0,255,0)' }, 700)</script>` })
    const { recorder, media, page, clock, runFolder } = await recordingOn(t, engine, site.url, undefined)
    const openedUs = clock()
    await goto(page, '/')
    assert.ok(await keptColour(recorder.recording('web'), openedUs, clock, isGreen), 'the recording kept a frame of the page after it changed')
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
      assert.ok(pixels.some(isBlue) && pixels.some(isGreen))
    }
    assert.equal(await media.close(), undefined)
  })

  test(`${engine}: no frame from inside a secret's stretch is kept or encoded, and frames start again after the field is empty`, { skip, timeout: 180_000 }, async (t) => {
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
    const { recorder, media, page, clock, runFolder, identity, judge } = await recordingOn(t, engine, site.url, policy)
    held = recorder
    assert.ok(judge !== undefined)
    const openedUs = clock()
    await goto(page, '/')
    assert.ok(await keptColour(recorder.recording('web'), openedUs, clock, isBlue), 'the recording kept a frame of the page before the secret')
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
      assert.ok(pixels.some(isBlue) && pixels.some(isGreen))
    }
    t.diagnostic(`${engine} ${recording.mode}: ${trials + late} stretches, ${kept.length} kept frames, none red; the stream waits ${restartHoldMs} ms after a stretch`)
    assert.equal(await media.close(), undefined)
  })
}

test('chromium: pictures and the layout measure are what the old Chromium driver takes, pixel for pixel and number for number', { skip, timeout: 120_000 }, async (t) => {
  const site = await servePages(t, { '/': stablePage })
  const playwright = await openOn(t, await launchOn(t, 'chromium'), site.url)
  const folder = await scratchFolder(t)
  const old = await launchBrowser({ executablePath: browserPath(), logFile: join(folder, 'old.log'), headless: true })
  t.after(() => old.close(closeMs))
  const own = await old.newPage({ baseUrl: site.url }, setupMs)
  t.after(() => own.dispose(closeMs))
  for (const page of [playwright, own]) await goto(page, '/')
  // Pictures: the same size and scale as today's, so stored baselines still compare; differing pixels are counted.
  for (const request of [{}, { locator: { by: 'testId' as const, value: 'swatch' } }]) {
    assert.ok(playwright.takePicture !== undefined && own.takePicture !== undefined)
    const [taken, today] = [pictured(await playwright.takePicture(request, defaultTimeouts.action)), pictured(await own.takePicture(request, defaultTimeouts.action))]
    const [image, before] = [readPng(taken.png), readPng(today.png)]
    if (image.width !== before.width || image.height !== before.height) {
      t.diagnostic(`the viewports differ: Playwright's picture is ${image.width} by ${image.height}, the old driver's ${before.width} by ${before.height}`)
      continue
    }
    assert.deepEqual([taken.scale, taken.clip], [today.scale, today.clip], `the same scale and clip for ${JSON.stringify(request)}`)
    let differing = 0
    for (let at = 0; at < image.data.length; at += 4) if (image.data[at] !== before.data[at] || image.data[at + 1] !== before.data[at + 1] || image.data[at + 2] !== before.data[at + 2]) differing += 1
    t.diagnostic(`picture ${JSON.stringify(request)}: ${image.width} by ${image.height} at scale ${taken.scale}, ${differing} pixels differ from the old Chromium driver's`)
    assert.equal(differing, 0, 'the same pixels as the old Chromium driver takes')
  }
  for (const command of [{ locator: { by: 'testId' as const, value: 'swatch' } }, { locator: { by: 'testId' as const, value: 'cut' }, words: true as const }, { locator: { by: 'testId' as const, value: 'never' } }]) {
    const [measured, today] = [await layoutOf(playwright, command), await layoutOf(own, command)]
    assert.deepEqual(measured.targets, today.targets, `the same targets for ${JSON.stringify(command)}`)
    assert.equal(measured.hidesSideways, today.hidesSideways)
    if (measured.viewport.width === today.viewport.width) assert.deepEqual(measured, today)
    else t.diagnostic(`the viewports differ: Playwright ${JSON.stringify(measured.viewport)}, the old driver ${JSON.stringify(today.viewport)}`)
  }
})

type Recording = { recorder: AttemptRecorder; media: RunMedia; page: WebSession; clock: () => number; runFolder: string; identity: { testId: string; attemptId: string; app: string; sessionId: string }; judge: PixelCapturePolicy | undefined }

async function recordingOn(t: TestContext, engine: WebEngine, url: string, policy: ((clock: () => number) => PixelCapturePolicy) | undefined): Promise<Recording> {
  const browser = await launchOn(t, engine)
  const page = await openOn(t, browser, url)
  const identity = { testId: `capture-${engine}`, attemptId: `capture${engine}1`, app: 'web', sessionId: `capture${engine}1:web` }
  const session = { sessionId: identity.sessionId, owner: { runId: 'capture-run', ...identity }, runtime: webRuntimeIdentity(browser, engine) }
  name(page, session)
  const runFolder = await scratchFolder(t)
  const clock = microsecondsSince(performance.now())
  const judge = policy?.(clock)
  const events: EventBody[] = []
  const media = new RunMedia({
    location: (signal) => discoverPlaywrightMedia(undefined, process.env, setupMs, signal),
    start: startPlaywrightMedia,
    emit: (event) => void events.push(event),
    timeouts: { start: setupMs, close: closeMs, leftovers: closeMs },
    runFolder,
  })
  const recorder = new AttemptRecorder({
    media, runId: 'capture-run', runFolder, ...identity,
    settings: { ...defaultRecordingSettings, record: true, fps: 10, size: { width: 320, height: 240 } },
    records: () => true, withheldFrom: () => undefined, judge, clock, sequences: new ArtifactSequences(),
    timeouts: { start: setupMs, stop: closeMs, deadline: closeMs, finish: closeMs + 5000, release: closeMs },
    keepFrames: true, emit: (event) => void events.push(event),
  })
  t.after(async () => {
    await recorder.finish()
    await media.close()
  })
  await recorder.start([{ app: 'web', page, browser, touch: false, session }])
  const started = events.find((event) => event.type === 'recording.started')
  assert.ok(started !== undefined, `the recording began: ${JSON.stringify(events)}`)
  return { recorder, media, page, clock, runFolder, identity, judge }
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

// Whether the kept frames come to hold one from `fromUs` on that `shows` a colour, within a navigation's budget.
async function keptColour(recording: AttemptRecording | undefined, fromUs: number, clock: () => number, shows: (colour: Colour) => boolean): Promise<boolean> {
  const deadline = new Deadline(defaultTimeouts.navigation)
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
