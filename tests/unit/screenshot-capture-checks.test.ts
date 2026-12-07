import type { TestContext } from 'node:test'
import type { OwnedPage } from '../../src/driver/contract.ts'
import type { TakenPicture } from '../../src/driver/screenshot.ts'
import type { CapturedFrame, GrabbedImage, ScreenshotLoopOptions, SourceGap, StartCapture } from '../../src/media/capture.ts'
import type { RecordIdentity } from '../../src/protocol/identity.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { PictureSize, ScreenshotCheckRecord, ScreenshotLook } from '../../src/protocol/screenshot.ts'
import type { PictureCommand } from '../../src/runner/screenshot-baselines.ts'
import type { PagesContext } from '../../src/runner/test-pages.ts'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { readScreenshotCall } from '../../src/assertions/screenshot.ts'
import { ScreenshotLoopSource } from '../../src/media/capture.ts'
import { allowedPixels, baselineFile, maskRgb, screenshotCheck, screenshotCheckProblem, screenshotNameProblem, screenshotRequestProblem } from '../../src/protocol/screenshot.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { AttemptScreenshots, ScreenshotBaselines } from '../../src/runner/screenshot-baselines.ts'
import { readPng, writePng } from '../../src/shared/png.ts'
import { RunStore } from '../../src/store/run-store.ts'
import { controlledClock } from '../support/controlled-clock.ts'
import { FakeBrowser, FakePage } from '../support/fake-browser.ts'

describe('screenshot checks and baselines', () => {
  const page: ScreenshotCheckRecord = { matcher: 'toHaveScreenshot', name: 'page' }
  const baseline = 'tests/__screenshots__/a.retest.ts/page-chromium-darwin-arm64.png'
  const size = { width: 400, height: 300, scale: 1 }

  function compared(differentPixels: number | undefined, expected: PictureSize = size): ScreenshotLook {
    return { baseline, picture: size, settled: true, comparison: { kind: 'compared', expected, ...(differentPixels === undefined ? {} : { differentPixels }) } }
  }

  test('a screenshot\'s name is one lowercase file name, and its baseline sits beside its test file', () => {
    for (const name of ['dashboard', 'chart-empty', 'step_2', 'v1.2']) assert.equal(screenshotNameProblem(name), undefined, name)
    for (const name of ['Dashboard', 'a/b', '../up', '.hidden', '', 'two words', 'x'.repeat(101)]) assert.ok(screenshotNameProblem(name) !== undefined, name)
    assert.equal(baselineFile({ testFile: 'tests/tasks.retest.ts', name: 'dashboard', engine: 'chromium', platform: 'darwin-arm64' }), 'tests/__screenshots__/tasks.retest.ts/dashboard-chromium-darwin-arm64.png')
    assert.equal(baselineFile({ testFile: 'top.retest.ts', name: 'a', engine: 'webkit', platform: 'linux-x64' }), '__screenshots__/top.retest.ts/a-webkit-linux-x64.png')
    assert.equal(screenshotCheckProblem({ ...page, threshold: 1.5 }), 'The threshold option of toHaveScreenshot() is a colour distance from 0 to 1, received 1.5.')
    assert.equal(screenshotCheckProblem({ ...page, maxDiffPixelRatio: 2 }), 'The maxDiffPixelRatio option of toHaveScreenshot() is a part of the pixels from 0 to 1, received 2.')
    assert.equal(screenshotRequestProblem({ name: '../../../tmp/x' }), "toHaveScreenshot() received the name '../../../tmp/x'. A screenshot's name is lowercase letters, digits, dots, dashes and underscores, starting with a letter or a digit, such as 'dashboard' or 'chart-empty'.")
    assert.equal(screenshotRequestProblem({ name: 'page', threshold: 5 }), 'The threshold option of toHaveScreenshot() is a colour distance from 0 to 1, received 5.')
    assert.equal(screenshotRequestProblem({ name: 'page', threshold: 0.3 }), undefined)
  })

  test('a limit the test did not give does not count, and with both the smaller holds, as Playwright reads them', () => {
    assert.equal(allowedPixels(page, 1000), 0)
    assert.equal(allowedPixels({ ...page, maxDiffPixels: 50 }, 1000), 50)
    assert.equal(allowedPixels({ ...page, maxDiffPixelRatio: 0.01 }, 1000), 10)
    assert.equal(allowedPixels({ ...page, maxDiffPixels: 50, maxDiffPixelRatio: 0.01 }, 1000), 10)
    assert.equal(allowedPixels({ ...page, maxDiffPixels: 5, maxDiffPixelRatio: 0.01 }, 1000), 5)
  })

  test('a look passes once its picture settled and stands within the limits against its baseline', () => {
    const check = screenshotCheck(page)
    assert.equal(check.passes(compared(0)), true)
    assert.equal(check.passes(compared(1)), false)
    assert.equal(screenshotCheck({ ...page, maxDiffPixels: 1 }).passes(compared(1)), true)
    assert.equal(check.passes({ ...compared(0), settled: false }), false, 'a picture that has not settled never passes')
    assert.equal(check.passes({ baseline, picture: size, settled: true, comparison: { kind: 'missing' } }), false, 'no baseline never passes')
    assert.equal(check.passes({ baseline, picture: size, settled: true, comparison: { kind: 'update' } }), true, 'a run that updates baselines passes a settled picture')
    assert.equal(check.passes(compared(undefined, { width: 400, height: 299, scale: 1 })), false, 'another size never passes')
    assert.equal(check.passes({ baseline, target: { count: 0 }, settled: false }), false)
    assert.equal(check.passes(compared(0, { width: 400, height: 300 })), false, 'a baseline that records no scale never passes a picture that has one')
  })

  test('a check looks again after a settled picture that fails, and stops only when nothing later can change it', () => {
    const check = screenshotCheck(page)
    assert.equal(check.done(compared(0)), true, 'a pass')
    assert.equal(check.done(compared(5)), false, 'a settled picture that differs may still change')
    assert.equal(check.done({ ...compared(0), settled: false }), false)
    assert.equal(check.done({ baseline, picture: size, settled: true, comparison: { kind: 'missing' } }), true, 'no baseline')
    assert.equal(check.done({ baseline, picture: size, settled: true, comparison: { kind: 'unreadable', problem: 'The baseline at x is not a picture Retest reads.' } }), true, 'a baseline that cannot be read')
    assert.equal(check.done({ baseline, settled: false, unreadable: 'The browser\'s picture of web is not a PNG Retest reads.' }), true, 'a picture that cannot be read')
  })

  test('a look that does not pass says why, in a sentence', () => {
    const check = screenshotCheck(page)
    const swatch = { by: 'testId', value: 'swatch' } as const
    const reasons: [ScreenshotLook, string][] = [
      [compared(352), '352 pixels differ from the baseline "page", a ratio of 0.0029 of its 120000 pixels. At most 0 may differ.'],
      [compared(1), '1 pixel differs from the baseline "page", a ratio of under 0.0001 of its 120000 pixels. At most 0 may differ.'],
      [compared(undefined, { width: 400, height: 280, scale: 1 }), 'The picture is 400 by 300 pixels, and the baseline "page" is 400 by 280 pixels.'],
      [compared(undefined, { width: 400, height: 300, scale: 2 }), 'The picture was taken at a device scale factor of 1, and the baseline "page" at 2.'],
      [{ baseline, picture: size, settled: true, comparison: { kind: 'missing' } }, `No baseline named "page" exists at ${baseline}. Run with --update-screenshots to save this picture as the baseline.`],
      [compared(undefined, { width: 400, height: 300 }), 'The baseline "page" records no device scale factor, and the picture was taken at 1. Rewrite it with --update-screenshots.'],
      [{ ...compared(0), settled: false }, 'The page never settled. No two pictures in a row were the same, so Retest compared none with the baseline "page". An animation that never stops cannot be compared.'],
    ]
    for (const [look, message] of reasons) assert.deepEqual(check.unmet(look, undefined), { class: 'check_failed', message })
    const damaged = 'The baseline at tests/__screenshots__/a.retest.ts/page-chromium-darwin-arm64.png is not a picture Retest reads: The PNG\'s IDAT chunk fails its checksum, so the file is damaged.'
    assert.deepEqual(check.unmet({ baseline, picture: size, settled: true, comparison: { kind: 'unreadable', problem: damaged } }, undefined), { class: 'setup_failed', message: damaged })
    assert.deepEqual(check.measured({ baseline, picture: size, settled: true, comparison: { kind: 'unreadable', problem: damaged } }).baselineState, 'unreadable')
    assert.deepEqual(check.unmet({ baseline, settled: false, unreadable: 'The browser\'s picture of web is not a PNG Retest reads.' }, undefined), { class: 'setup_failed', message: 'The browser\'s picture of web is not a PNG Retest reads.' })
    assert.deepEqual(check.unmet({ baseline, target: { count: 0 }, settled: false }, swatch), { class: 'not_found', message: "getByTestId('swatch') matched no element." })
    assert.deepEqual(check.unmet({ baseline, target: { count: 3 }, settled: false }, swatch), { class: 'ambiguous', message: "getByTestId('swatch') matched 3 elements, and toHaveScreenshot needs exactly one." })
    assert.equal(check.unmet({ baseline, target: { count: 1, refused: 'outside' }, settled: false }, swatch).message, "getByTestId('swatch') runs past the viewport, so Retest took no picture of it. Scroll it into view first.")
    assert.deepEqual(check.measured(compared(352)), { name: 'page', baseline, threshold: 0.2, settled: true, picture: size, baselineState: 'compared', expected: size, differentPixels: 352, allowedPixels: 0 })
  })

  // A mask reader that takes a recipe as the locator it stands for, and refuses anything else.
  const readMask = (value: unknown): LocatorRecipe | string => (typeof value === 'object' && value !== null && 'by' in value ? { by: 'testId', value: 'clock' } : 'not a locator')

  // The sentence of a refused call.
  const refusal = (call: ReturnType<typeof readScreenshotCall>): string => ('kind' in call ? call.message : 'no refusal')

  test('what a test passes toHaveScreenshot is read, a .png left off, and anything else refused with a sentence', () => {
    assert.deepEqual(readScreenshotCall('chart.png', { maxDiffPixels: 50, timeout: 2000 }, readMask), { record: { matcher: 'toHaveScreenshot', name: 'chart', maxDiffPixels: 50 }, timeoutMs: 2000 })
    assert.deepEqual(readScreenshotCall('chart', undefined, readMask), { record: { matcher: 'toHaveScreenshot', name: 'chart' } })
    assert.match(refusal(readScreenshotCall(3, undefined, readMask)), /^toHaveScreenshot\(\) takes the name of its baseline, such as 'dashboard', received 3\.$/)
    assert.match(refusal(readScreenshotCall('Chart', undefined, readMask)), /^toHaveScreenshot\(\) received the name 'Chart'\. A screenshot's name is lowercase letters/)
    assert.match(refusal(readScreenshotCall('chart', { maxDiff: 5 }, readMask)), /Its options are threshold, maxDiffPixels, maxDiffPixelRatio, timeout, mask, maskColor, animations, caret and scale\.$/)
    assert.match(refusal(readScreenshotCall('chart', { threshold: 2 }, readMask)), /^The threshold option of toHaveScreenshot\(\) is a colour distance from 0 to 1, received 2\.$/)
    assert.match(refusal(readScreenshotCall('chart', { maxDiffPixels: 1.5 }, readMask)), /^The maxDiffPixels option of toHaveScreenshot\(\) is a whole number of pixels from 0, received 1\.5\.$/)
    assert.match(refusal(readScreenshotCall('chart', { timeout: 0 }, readMask)), /^The timeout option of toHaveScreenshot\(\) must be a whole number of milliseconds from 1 to/)
  })

  // Lane D7, C-060 and C-061: how the picture is taken.
  test("toHaveScreenshot takes mask, maskColor, animations, caret and scale, and refuses Playwright's rarer options by name", () => {
    const locator = { by: 'testId', value: 'clock' } as const
    assert.deepEqual(readScreenshotCall('chart', { mask: [locator], maskColor: '#0A0', animations: 'allow', caret: 'initial', scale: 'device' }, readMask), {
      record: { matcher: 'toHaveScreenshot', name: 'chart', mask: [locator], maskColor: '#0A0', animations: 'allow', caret: 'initial', scale: 'device' },
    })
    assert.equal(refusal(readScreenshotCall('chart', { mask: locator }, readMask)), "The mask option of toHaveScreenshot() is a list of locators, such as [page.getByTestId('clock')], received { by: 'testId', value: 'clock' }.")
    assert.equal(refusal(readScreenshotCall('chart', { mask: ['clock'] }, readMask)), 'not a locator')
    assert.equal(refusal(readScreenshotCall('chart', { mask: Array.from({ length: 33 }, () => locator) }, readMask)), 'The mask option of toHaveScreenshot() takes at most 32 locators, received 33.')
    assert.equal(refusal(readScreenshotCall('chart', { maskColor: 'red' }, readMask)), "The maskColor option of toHaveScreenshot() is a colour as '#rrggbb' or '#rgb', such as '#ff00ff', received 'red'.")
    assert.equal(refusal(readScreenshotCall('chart', { animations: 'paused' }, readMask)), "The animations option of toHaveScreenshot() is 'disabled' or 'allow', received 'paused'.")
    assert.equal(refusal(readScreenshotCall('chart', { caret: true }, readMask)), "The caret option of toHaveScreenshot() is 'hide' or 'initial', received true.")
    assert.equal(refusal(readScreenshotCall('chart', { scale: 2 }, readMask)), "The scale option of toHaveScreenshot() is 'css' or 'device', received 2.")
    for (const [option, has] of [['fullPage', 'page.screenshot({ fullPage })'], ['clip', 'page.screenshot({ clip })'], ['omitBackground', 'page.screenshot({ omitBackground })'], ['stylePath', 'page.screenshot({ style })'], ['signal', 'page.screenshot({ signal })']] as const) {
      const call = readScreenshotCall('chart', { [option]: true }, readMask)
      assert.deepEqual(call, { kind: 'leftOut', option, message: `toHaveScreenshot({ ${option} }) is not in Retest. Raw Playwright access has ${has}: give the test { raw: true } and call page.raw().` })
    }
    assert.equal(screenshotRequestProblem({ name: 'chart', maskColor: '#12345' }), "The maskColor option of toHaveScreenshot() is a colour as '#rrggbb' or '#rgb', such as '#ff00ff', received \"#12345\".")
    assert.deepEqual(maskRgb('#0a0'), [0, 170, 0])
    assert.deepEqual(maskRgb('#FF00ff'), [255, 0, 255])
  })

  test('a look records that Retest scrolled the element into view, and an element larger than the viewport fails by name', () => {
    const check = screenshotCheck({ matcher: 'toHaveScreenshot', name: 'swatch' })
    const swatch = { by: 'testId', value: 'swatch' } as const
    const swatchBaseline = 'tests/__screenshots__/a.retest.ts/swatch-chromium-linux-x64.png'
    assert.equal(check.unmet({ baseline: swatchBaseline, target: { count: 1, refused: 'larger' }, settled: false }, swatch).message, "getByTestId('swatch') is larger than the viewport, so no picture of it fits there and Retest took none. Compare a smaller part of it, or give the target a larger viewport.")
    const measured = check.measured({ baseline: swatchBaseline, picture: { width: 10, height: 10, scale: 1 }, scrolled: true, settled: false })
    assert.equal(measured.scrolled, true)
  })

  test('a run writes each baseline once, with its scale, and refuses a second, different picture for it', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'retest-baselines-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const baselines = new ScreenshotBaselines({ rootDir: root, update: true, platform: 'darwin-arm64' })
    const path = baselines.path('tests/a.retest.ts', 'page', 'chromium')
    assert.equal(path, 'tests/__screenshots__/a.retest.ts/page-chromium-darwin-arm64.png')
    assert.deepEqual(baselines.read(path), { ok: false, missing: true })
    const red = { width: 2, height: 1, data: Uint8Array.of(255, 0, 0, 255, 255, 0, 0, 255) }
    assert.deepEqual(baselines.write(path, red, 2), { ok: true, replaced: false, again: false })
    const written = readPng(readFileSync(join(root, path)))
    assert.deepEqual([written.width, written.height, written.text['retest:scale']], [2, 1, '2'])
    const read = baselines.read(path)
    assert.ok(read.ok && read.scale === 2)
    assert.deepEqual(baselines.write(path, red, 2), { ok: true, replaced: true, again: true }, 'the same picture again writes nothing more')
    const blue = { width: 2, height: 1, data: Uint8Array.of(0, 0, 255, 255, 0, 0, 255, 255) }
    const conflict = baselines.write(path, blue, 2)
    assert.ok(!conflict.ok && conflict.failure.class === 'usage' && /Two checks in this run took different pictures for the baseline at tests\/__screenshots__\/a\.retest\.ts\/page-chromium-darwin-arm64\.png/.test(conflict.failure.message))
    assert.equal(baselines.written, 1)
    writeFileSync(join(root, 'tests/__screenshots__/a.retest.ts/broken-chromium-darwin-arm64.png'), 'not a picture')
    const broken = baselines.read('tests/__screenshots__/a.retest.ts/broken-chromium-darwin-arm64.png')
    assert.ok(!broken.ok && !broken.missing && /is not a picture Retest reads: The file is not a PNG/.test(broken.problem))
  })

  test('two checks of one name keep their own pictures until each is judged, settle only 100 ms apart, and an unreadable picture ends the check', async (t) => {
    const folder = mkdtempSync(join(tmpdir(), 'retest-pictures-'))
    t.after(() => rmSync(folder, { recursive: true, force: true }))
    const store = RunStore.create(join(folder, 'run'))
    t.after(() => store.close())
    const context: PagesContext = {
      store,
      timeouts: defaultTimeouts,
      stopped: new Promise<void>(() => undefined),
      interruption: () => undefined,
      connected: () => true,
      release: () => undefined,
      named: true,
      emit: () => undefined,
      redact: (text) => text,
      testId: 'tests/a.retest.ts > a',
      attemptId: 'attempt1',
    }
    const browser = new FakeBrowser({}, { executablePath: '/fake/chromium', logFile: join(folder, 'browser.log'), headless: true })
    const red = { width: 2, height: 1, data: Uint8Array.of(255, 0, 0, 255, 255, 0, 0, 255) }
    class PicturePage extends FakePage {
      override async screenshot(): Promise<Uint8Array> {
        return writePng(red)
      }
    }
    const pages: Record<string, OwnedPage> = { web: new PicturePage(browser, {}), broken: new FakePage(browser, {}) }
    const screenshots = new AttemptScreenshots({
      baselines: new ScreenshotBaselines({ rootDir: folder, update: false, platform: 'test' }),
      context,
      app: (app) => {
        const found = pages[app]
        return found === undefined ? undefined : { page: found, engine: 'chromium', source: 'chromium' }
      },
      testFile: 'tests/a.retest.ts',
    })
    const look = async (app: string, observationId: string, previous?: string): Promise<ScreenshotLook> => {
      const command: PictureCommand = { kind: 'observeScreenshot', name: 'page', check: true, ...(previous === undefined ? {} : { previous }) }
      const taken = await screenshots.take(app, command, 1000, new AbortController().signal)
      assert.ok(taken.ok, JSON.stringify(taken))
      screenshots.keep({ observationId, app, command, look: taken.look, picture: taken.picture })
      return taken.look
    }
    await look('web', 'o1')
    await look('web', 'o2')
    assert.equal((await look('web', 'o3', 'o2')).settled, false, 'two pictures closer than 100 ms do not settle')
    await delay(110)
    const [checkA, checkB] = [await look('web', 'o4', 'o1'), await look('web', 'o5', 'o3')]
    assert.deepEqual([checkA.settled, checkA.comparison, checkB.settled], [true, { kind: 'missing' }, true])
    assert.equal((await look('web', 'o6', 'o1')).settled, false, 'a look already followed is followed once')
    // The deadline cuts the last wait short, so the last look can come a few milliseconds after a settled one; it stays
    // settled, since the pictures have been the same for longer than settling needs.
    await delay(20)
    const last = await look('web', 'o8', 'o5')
    assert.deepEqual([last.settled, last.steady], [true, undefined], 'a picture taken 20 ms after a settled one of the same pixels is settled')
    // Check A's settled picture is still held after check B's looks: judged, it leaves its picture as the candidate.
    const judgedA = screenshots.settle({ passed: false, check: { matcher: 'toHaveScreenshot', name: 'page' }, observationId: 'o4' })
    assert.deepEqual(judgedA.attachments?.map((attachment) => attachment.name), ['actual'])
    assert.deepEqual(readPng(readFileSync(join(store.directory, judgedA.attachments?.[0]?.path ?? ''))).data, red.data)
    const unreadable = await look('broken', 'o7')
    assert.match(unreadable.unreadable ?? '', /^The browser's picture of broken is not a PNG Retest reads: The file is not a PNG/)
    assert.equal(screenshotCheck({ matcher: 'toHaveScreenshot', name: 'page' }).done(unreadable), true)
  })

  test('a picture of another size or scale than its baseline fails on the first picture, without waiting for a second', async (t) => {
    const folder = mkdtempSync(join(tmpdir(), 'retest-pictures-'))
    t.after(() => rmSync(folder, { recursive: true, force: true }))
    const store = RunStore.create(join(folder, 'run'))
    t.after(() => store.close())
    const context: PagesContext = {
      store,
      timeouts: defaultTimeouts,
      stopped: new Promise<void>(() => undefined),
      interruption: () => undefined,
      connected: () => true,
      release: () => undefined,
      named: true,
      emit: () => undefined,
      redact: (text) => text,
      testId: 'tests/a.retest.ts > a',
      attemptId: 'attempt1',
    }
    const baselines = new ScreenshotBaselines({ rootDir: folder, update: false, platform: 'test' })
    const path = baselines.path('tests/a.retest.ts', 'page', 'chromium')
    mkdirSync(join(folder, path, '..'), { recursive: true })
    writeFileSync(join(folder, path), writePng({ width: 3, height: 1, data: new Uint8Array(12).fill(255) }, { text: { 'retest:scale': '1' } }))
    const browser = new FakeBrowser({}, { executablePath: '/fake/chromium', logFile: join(folder, 'browser.log'), headless: true })
    // A page that takes its pictures as Chromium's does, at a scale it tells.
    class ScaledPage extends FakePage {
      width = 3
      scale = 1
      async takePicture(): Promise<TakenPicture> {
        return { ok: true, png: writePng({ width: this.width, height: 1, data: new Uint8Array(this.width * 4).fill(255) }), scale: this.scale }
      }
    }
    const narrow = new ScaledPage(browser, {})
    narrow.width = 2
    const sharp = new ScaledPage(browser, {})
    sharp.scale = 2
    const pages: Record<string, OwnedPage> = { narrow, sharp }
    const screenshots = new AttemptScreenshots({
      baselines,
      context,
      app: (app) => {
        const found = pages[app]
        return found === undefined ? undefined : { page: found, engine: 'chromium', source: 'chromium' }
      },
      testFile: 'tests/a.retest.ts',
    })
    const check = screenshotCheck({ matcher: 'toHaveScreenshot', name: 'page' })
    const first = async (app: string): Promise<ScreenshotLook> => {
      const taken = await screenshots.take(app, { kind: 'observeScreenshot', name: 'page', check: true }, 1000, new AbortController().signal)
      assert.ok(taken.ok, JSON.stringify(taken))
      return taken.look
    }
    const sized = await first('narrow')
    assert.deepEqual([sized.first, sized.settled, check.done(sized)], [true, false, true], 'a page of another size is told on its first picture')
    assert.deepEqual(check.unmet(sized, undefined), { class: 'check_failed', message: 'The picture is 2 by 1 pixels, and the baseline "page" is 3 by 1 pixels.' })
    const scaled = await first('sharp')
    assert.deepEqual([scaled.first, scaled.settled, check.done(scaled)], [true, false, true], 'a picture at another scale is told on its first picture')
    assert.deepEqual(check.unmet(scaled, undefined), { class: 'check_failed', message: 'The picture was taken at a device scale factor of 2, and the baseline "page" at 1.' })
    const element: ScreenshotLook = { ...sized, target: { count: 1 } }
    assert.equal(check.done(element), false, 'an element whose box can still change is looked at again')
  })

  test('a check that never settled says why: one picture only, the same for too short a time, or no two alike', () => {
    const check = screenshotCheck(page)
    const swatch = { by: 'testId', value: 'swatch' } as const
    assert.equal(check.unmet({ baseline, picture: size, settled: false, first: true }, undefined).message, 'Only one picture of the page was taken in the time allowed, so Retest could not tell whether it had settled, and compared none with the baseline "page".')
    assert.equal(check.unmet({ baseline, picture: size, settled: false, first: true }, swatch).message, "Only one picture of getByTestId('swatch') was taken in the time allowed, so Retest could not tell whether it had settled, and compared none with the baseline \"page\".")
    assert.equal(check.unmet({ baseline, picture: size, settled: false, steady: { forMs: 850, neededMs: 1000 } }, undefined).message, 'The page had stayed the same for 850 ms when the time ran out, and a picture settles after 1000 ms, so Retest compared none with the baseline "page".')
    assert.match(check.unmet({ baseline, picture: size, settled: false }, undefined).message, /^The page never settled\. No two pictures in a row were the same/)
  })
})

describe('screenshot loop capture', () => {
  const identity: RecordIdentity = { testId: 'tests/phone.retest.ts > saves', attemptId: 'k3v9q0x2mb', app: 'phone', sessionId: 'k3v9q0x2mb:phone' }
  const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)
  const image: GrabbedImage = { ok: true, format: 'jpeg', bytes: jpeg }

  /** A target whose captures the test answers one by one, and whose loss it can announce. */
  class FakeTarget {
    unavailable: string | undefined
    readonly asked: { timeoutMs: number; signal: AbortSignal }[] = []
    readonly #pending: ((image: GrabbedImage) => void)[] = []
    #lost: ((reason: string) => void) | undefined
    listening = 0

    options(overrides: Partial<ScreenshotLoopOptions> = {}): ScreenshotLoopOptions {
      return {
        name: 'simulator-display',
        identity,
        unavailable: () => this.unavailable,
        grab: (timeoutMs, signal) => {
          this.asked.push({ timeoutMs, signal })
          return new Promise<GrabbedImage>((resolve) => this.#pending.push(resolve))
        },
        onLost: (listener) => {
          this.#lost = listener
          this.listening += 1
          return () => {
            this.listening -= 1
            this.#lost = undefined
          }
        },
        grabTimeoutMs: 3000,
        ...overrides,
      }
    }

    get waiting(): number {
      return this.#pending.length
    }

    answer(next: GrabbedImage = image): void {
      const resolve = this.#pending.shift()
      assert.ok(resolve, 'a capture was out to answer')
      resolve(next)
    }

    lose(reason: string): void {
      this.#lost?.(reason)
    }
  }

  type Run = { start: StartCapture; frames: CapturedFrame[]; gaps: SourceGap[]; ended: string[]; clock: { now: number }; withheld: { now: boolean } }

  function run(fps = 10): Run {
    const frames: CapturedFrame[] = []
    const gaps: SourceGap[] = []
    const ended: string[] = []
    const clock = { now: 0 }
    const withheld = { now: false }
    const start: StartCapture = { fps, clock: () => clock.now, deliver: (frame) => frames.push(frame), ended: (reason) => ended.push(reason), timeoutMs: 1000, gap: (gap) => gaps.push(gap), withheld: () => withheld.now }
    return { start, frames, gaps, ended, clock, withheld }
  }

  // Lets the loop's promises settle.
  async function settle(): Promise<void> {
    for (let turn = 0; turn < 20; turn++) await Promise.resolve()
  }

  // Moves the run's clock and the mocked timers on together.
  async function advance(t: TestContext, capture: Run, milliseconds: number): Promise<void> {
    capture.clock.now += milliseconds * 1000
    t.mock.timers.tick(milliseconds)
    await settle()
  }

  // Timers and timeout decisions share the same explicitly advanced monotonic clock.
  function captureTimers(t: TestContext, capture: Run): void {
    t.mock.method(performance, 'now', () => capture.clock.now / 1000)
    t.mock.timers.enable({ apis: ['setTimeout'] })
  }

  // Starts a loop whose first capture comes back at once with an image.
  async function started(t: TestContext, target: FakeTarget, capture: Run): Promise<ScreenshotLoopSource> {
    captureTimers(t, capture)
    const source = new ScreenshotLoopSource(target.options())
    const starting = source.start(capture.start)
    await settle()
    target.answer()
    assert.deepEqual(await starting, { ok: true, mode: 'screenshot-loop' })
    return source
  }

  describe('a screenshot loop is never an empty capture that looks like a working one', () => {
    test('it says it is a screenshot loop, or why it cannot capture, and sends nothing to say so', () => {
      const target = new FakeTarget()
      const source = new ScreenshotLoopSource(target.options())
      assert.deepEqual(source.availability(), { available: true, mode: 'screenshot-loop' })
      target.unavailable = 'The simulator is shut down.'
      assert.deepEqual(source.availability(), { available: false, reason: 'The simulator is shut down.' })
      assert.equal(target.asked.length, 0)
    })

    test('start answers only once the first capture came back with an image, which is the first frame, bytes untouched', async (t) => {
      const target = new FakeTarget()
      const capture = run()
      captureTimers(t, capture)
      const source = new ScreenshotLoopSource(target.options())
      let answered = false
      const starting = source.start(capture.start).then((answer) => ((answered = true), answer))
      await settle()
      assert.equal(answered, false, 'start waits for the first capture')
      assert.equal(target.asked[0]?.timeoutMs, 1000, 'the first capture has the start’s time at most')
      capture.clock.now = 140_000
      target.answer()
      assert.deepEqual(await starting, { ok: true, mode: 'screenshot-loop' })
      assert.equal(capture.frames.length, 1)
      assert.equal(capture.frames[0]?.bytes, jpeg, 'the image is handed over as the target encoded it, the same bytes')
      assert.deepEqual([capture.frames[0]?.timestampUs, capture.frames[0]?.format, capture.frames[0]?.identity], [140_000, 'jpeg', identity])
      await source.stop(100)
    })

    test('a first capture that fails starts nothing, reports no stretch, and says why', async (t) => {
      const target = new FakeTarget()
      const capture = run()
      captureTimers(t, capture)
      const source = new ScreenshotLoopSource(target.options())
      const starting = source.start(capture.start)
      await settle()
      target.answer({ ok: false, problem: 'simctl exited with code 164' })
      assert.deepEqual(await starting, { ok: false, reason: 'The first simulator-display capture failed: simctl exited with code 164' })
      assert.deepEqual(capture.gaps, [])
      assert.equal(target.listening, 0, 'nothing is left listening to the target')
      await advance(t, capture, 500)
      assert.equal(target.asked.length, 1, 'no capture is asked for after a failed start')
      const stats = await source.stop(100)
      assert.deepEqual([stats.delivered, stats.dropped, stats.problems], [0, 1, ['simctl exited with code 164']])
    })

    test('a start refuses a cadence of 0, an unavailable target, and a second start', async (t) => {
      const target = new FakeTarget()
      assert.deepEqual(await new ScreenshotLoopSource(target.options()).start({ ...run(0).start }), { ok: false, reason: 'A capture needs a cadence above 0 frames a second, not 0.' })
      target.unavailable = 'The session is disposed.'
      assert.deepEqual(await new ScreenshotLoopSource(target.options()).start(run().start), { ok: false, reason: 'The session is disposed.' })
      target.unavailable = undefined
      const source = await started(t, target, run())
      assert.deepEqual(await source.start(run().start), { ok: false, reason: 'This capture has started before; a source captures once.' })
      await source.stop(100)
    })
  })

  describe('a screenshot loop asks for one capture at a time, at most the cadence asked for', () => {
    test('a capture that comes back within its tick is followed by one on the next tick', async (t) => {
      const target = new FakeTarget()
      const capture = run(10)
      const source = await started(t, target, capture)
      // Each capture takes 20 ms, so the next tick is 80 ms after it came back.
      let untilTick = 100
      for (let tick = 1; tick <= 5; tick++) {
        await advance(t, capture, untilTick - 1)
        assert.equal(target.waiting, 0, 'nothing is asked for before the tick')
        await advance(t, capture, 1)
        assert.equal(target.waiting, 1, `tick ${tick} asks for a capture`)
        await advance(t, capture, 20)
        target.answer()
        await settle()
        untilTick = 80
      }
      const stats = await source.stop(100)
      assert.deepEqual([stats.delivered, stats.skippedTicks, stats.dropped], [6, 0, 0])
      assert.deepEqual(capture.frames.map((frame) => frame.timestampUs), [0, 120_000, 220_000, 320_000, 420_000, 520_000])
    })

    test('a slow capture is followed at once by the next, and the ticks that passed while it was out are skipped', async (t) => {
      const target = new FakeTarget()
      const capture = run(10)
      const source = await started(t, target, capture)
      await advance(t, capture, 100)
      assert.equal(target.waiting, 1)
      await advance(t, capture, 350)
      assert.equal(target.waiting, 1, 'no second capture is asked for while one is out')
      target.answer()
      await settle()
      await advance(t, capture, 0)
      assert.equal(target.waiting, 1, 'the next capture is asked for as soon as the slow one came back')
      target.answer()
      await settle()
      const stats = await source.stop(100)
      assert.equal(stats.skippedTicks, 2, 'ticks at 200 and 300 ms passed wholly while the capture was out; 400 ms was served late')
      assert.equal(stats.delivered, 3)
    })

    test('while frames are withheld no capture is asked for, and the ticks are counted apart', async (t) => {
      const target = new FakeTarget()
      const capture = run(10)
      const source = await started(t, target, capture)
      capture.withheld.now = true
      await advance(t, capture, 100)
      await advance(t, capture, 100)
      assert.equal(target.waiting, 0)
      capture.withheld.now = false
      await advance(t, capture, 100)
      assert.equal(target.waiting, 1)
      target.answer()
      await settle()
      const stats = await source.stop(100)
      assert.deepEqual([stats.withheldTicks, stats.skippedTicks, stats.delivered], [2, 0, 2])
    })
  })

  describe('a screenshot loop counts what failed, and ends when its target goes', () => {
    test('failed captures are dropped and named, and a run of them is one capture_failed stretch reported when a capture comes back', async (t) => {
      const target = new FakeTarget()
      const capture = run(10)
      const source = await started(t, target, capture)
      await advance(t, capture, 100)
      await advance(t, capture, 30)
      target.answer({ ok: false, problem: 'WebDriverAgent did not answer the screenshot' })
      await settle()
      await advance(t, capture, 70)
      await advance(t, capture, 40)
      target.answer({ ok: true, format: 'png', bytes: new Uint8Array(0) })
      await settle()
      assert.deepEqual(capture.gaps, [], 'the stretch is reported once it is over')
      await advance(t, capture, 60)
      await advance(t, capture, 10)
      target.answer()
      await settle()
      assert.deepEqual(capture.gaps, [{ fromUs: 100_000, toUs: 240_000, reason: 'capture_failed' }])
      const stats = await source.stop(100)
      assert.deepEqual([stats.delivered, stats.dropped], [2, 2])
      assert.deepEqual(stats.problems, ['WebDriverAgent did not answer the screenshot', 'The simulator-display capture came back with no image in it.'])
    })

    test('a stretch of failed captures still open when capture stops is reported, ending at the last failure', async (t) => {
      const target = new FakeTarget()
      const capture = run(10)
      const source = await started(t, target, capture)
      await advance(t, capture, 100)
      await advance(t, capture, 25)
      target.answer({ ok: false, problem: 'timed out' })
      await settle()
      await source.stop(100)
      assert.deepEqual(capture.gaps, [{ fromUs: 100_000, toUs: 125_000, reason: 'capture_failed' }])
    })

    test('a grab that throws is one failed capture, not the end of the loop', async (t) => {
      const capture = run(10)
      captureTimers(t, capture)
      let calls = 0
      const source = new ScreenshotLoopSource({
        ...new FakeTarget().options(),
        grab: () => {
          calls += 1
          if (calls === 2) throw new Error('the pipe broke')
          return Promise.resolve(image)
        },
      })
      assert.deepEqual(await source.start(capture.start), { ok: true, mode: 'screenshot-loop' })
      await advance(t, capture, 100)
      await advance(t, capture, 100)
      const stats = await source.stop(100)
      assert.deepEqual([stats.delivered, stats.dropped, stats.problems], [2, 1, ['the pipe broke']])
    })

    test('a capture that says the target is lost ends capture with that reason, and asks for nothing more', async (t) => {
      const target = new FakeTarget()
      const capture = run(10)
      const source = await started(t, target, capture)
      await advance(t, capture, 100)
      target.answer({ ok: false, problem: 'the session was disposed', lost: true })
      await settle()
      assert.deepEqual(capture.ended, ["The simulator-display capture's target ended: the session was disposed"])
      assert.equal(target.asked[1]?.signal.aborted, true, 'whatever is out is given up')
      await advance(t, capture, 500)
      assert.equal(target.asked.length, 2)
      const stats = await source.stop(100)
      assert.equal(stats.endedEarly, "The simulator-display capture's target ended: the session was disposed")
      assert.equal(stats.dropped, 0, 'a loss is the end of capture, not a dropped frame')
    })

    test('the target telling it went away ends capture once, and nothing is left listening', async (t) => {
      const target = new FakeTarget()
      const capture = run(10)
      const source = await started(t, target, capture)
      target.lose('the simulator shut down')
      target.lose('again')
      assert.deepEqual(capture.ended, ["The simulator-display capture's target ended: the simulator shut down"])
      assert.equal(target.listening, 0)
      const stats = await source.stop(100)
      assert.equal(stats.stoppedAtUs, 0)
    })
  })

  describe('a screenshot loop stops on time', () => {
    test('stop waits for a capture still out and hands over its image when it comes back in time', async (t) => {
      const target = new FakeTarget()
      const capture = run(10)
      const source = await started(t, target, capture)
      await advance(t, capture, 100)
      const stopping = source.stop(1000)
      await settle()
      target.answer()
      const stats = await stopping
      assert.equal(stats.delivered, 2)
      await advance(t, capture, 500)
      assert.equal(target.asked.length, 2, 'nothing is asked for after the stop')
    })

    test('a capture that does not come back within the stop’s time is given up, named, and nothing it brings back is handed over', async (t) => {
      const target = new FakeTarget()
      const capture = run(10)
      const source = await started(t, target, capture)
      await advance(t, capture, 100)
      const stopping = source.stop(50)
      await settle()
      await advance(t, capture, 50)
      const stats = await stopping
      assert.equal(target.asked[1]?.signal.aborted, true)
      assert.deepEqual(stats.problems, ["A simulator-display capture was still out when the stop's 50 ms were up; it was given up, and nothing it brings back is handed over."])
      target.answer()
      await settle()
      assert.equal(capture.frames.length, 1)
      assert.equal(stats.delivered, 1)
      assert.deepEqual(await source.stop(50), stats, 'a second stop answers the same')
    })

    test('a stop before start starts nothing, and a start after it is refused', async () => {
      const target = new FakeTarget()
      const source = new ScreenshotLoopSource(target.options())
      const stats = await source.stop(100)
      assert.deepEqual([stats.mode, stats.delivered, stats.requestedFps], ['screenshot-loop', 0, 0])
      assert.deepEqual(await source.start(run().start), { ok: false, reason: 'This capture has started before; a source captures once.' })
      assert.equal(target.asked.length, 0)
    })

    test('a stop while the first capture is out ends the start, which says it was stopped', async (t) => {
      const target = new FakeTarget()
      const capture = run(10)
      captureTimers(t, capture)
      const source = new ScreenshotLoopSource(target.options())
      const starting = source.start(capture.start)
      await settle()
      const stopping = source.stop(1000)
      await settle()
      target.answer()
      assert.deepEqual(await starting, { ok: false, reason: 'The capture was stopped before it started.' })
      const stats = await stopping
      assert.equal(stats.delivered, 1, 'the image that came back before the stop answered was handed over and counted')
    })

    test('its stats name the time each capture took', async (t) => {
      const target = new FakeTarget()
      const capture = run(10)
      const source = await started(t, target, capture)
      const stats = await source.stop(100)
      assert.equal(stats.captureMs?.count, 1)
      assert.ok((stats.captureMs?.minMs ?? -1) >= 0 && (stats.captureMs?.maxMs ?? -1) >= (stats.captureMs?.minMs ?? 0))
    })
  })

  test('a screenshot grab that ignores its timeout cannot hold the start open or deliver a late image', async (t) => {
    const clock = controlledClock(t)
    const target = new FakeTarget()
    const capture = run()
    const source = new ScreenshotLoopSource(target.options())
    const starting = source.start(capture.start)
    await settle()
    await clock.advance(0, 1000)
    assert.equal(target.asked[0]?.signal.aborted, false, 'an early timer cannot expire the capture')
    await clock.advance(999)
    assert.equal(target.asked[0]?.signal.aborted, false, 'the capture remains pending before its deadline')
    await clock.advance(1)
    assert.equal((await starting).ok, false)
    assert.equal(target.asked[0]?.signal.aborted, true)
    target.answer()
    await settle()
    assert.equal(capture.frames.length, 0)
    assert.equal((await source.stop(100)).delivered, 0)
  })

  test('a reply received after the deadline is refused even when the host timer has not fired', async (t) => {
    const clock = controlledClock(t)
    const target = new FakeTarget()
    const capture = run()
    const source = new ScreenshotLoopSource(target.options())
    const starting = source.start(capture.start)
    await clock.flush()
    await clock.advance(1001, 0)
    target.answer()
    await clock.flush()
    assert.equal((await starting).ok, false)
    assert.equal(target.asked[0]?.signal.aborted, true)
    assert.equal(target.asked.length, 1, 'an unanswered capture is never retried')
    assert.equal(capture.frames.length, 0, 'late pixels are never delivered')
    assert.equal((await source.stop(100)).delivered, 0)
  })

  test('an exhausted startup budget sends no capture request', async (t) => {
    const clock = controlledClock(t)
    const target = new FakeTarget()
    const capture = run()
    const source = new ScreenshotLoopSource(target.options())
    const starting = source.start({ ...capture.start, timeoutMs: 0 })
    await clock.flush()
    assert.equal(target.asked.length, 0, 'an exhausted deadline cannot send even the first request')
    assert.equal((await starting).ok, false)
    assert.equal(capture.frames.length, 0)
    await source.stop(100)
  })

  test('a retry without its required cleanup budget keeps the confirmed failure until the original deadline', async (t) => {
    const clock = controlledClock(t)
    const target = new FakeTarget()
    const capture = run(50)
    const source = new ScreenshotLoopSource(target.options())
    let answered = false
    const starting = source.start({ ...capture.start, timeoutMs: 200 }).then((answer) => {
      answered = true
      return answer
    })
    await clock.flush()
    await clock.advance(120)
    target.answer({ ok: false, problem: 'The image command was ended.', retryAtStart: true, retryMinimumMs: 100 })
    await clock.flush()
    await clock.advance(79)
    assert.equal(answered, false, 'the remaining budget belongs to the original startup deadline')
    assert.equal(target.asked.length, 1, 'another request needs its full cleanup allocation')
    await clock.advance(1)
    assert.deepEqual(await starting, { ok: false, reason: 'The first simulator-display capture failed: The image command was ended.' })
    assert.equal(target.asked.length, 1)
    assert.equal(capture.frames.length, 0)
    assert.deepEqual((await source.stop(100)).problems, ['The image command was ended.'])
  })
})
