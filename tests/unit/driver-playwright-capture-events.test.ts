import type { RuntimeIdentity } from '../../src/driver/contract.ts'
import type { UnwaitedDialog } from '../../src/driver/dialogs.ts'
import type { Dialog } from '../../src/driver/playwright/library.ts'
import type { PageSession } from '../../src/driver/playwright/session.ts'
import type { CapturedFrame, SourceGap, StartCapture } from '../../src/media/capture.ts'
import type { FrameCounts } from '../../src/media/protocol.ts'
import type { PageCommand } from '../../src/protocol/commands.ts'
import type { RoutePattern } from '../../src/protocol/routes.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { commandCapabilities, notSupported } from '../../src/driver/capabilities.ts'
import { playwrightCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { frameRoute, pageFrameSource, paintFloorMs, PlaywrightStreamSource, restartHoldMs } from '../../src/driver/playwright/capture-frames.ts'
import { comparedAs } from '../../src/driver/playwright/capture.ts'
import { playwrightGlobSource, playwrightPatternProblem, playwrightRouteMatches, resolveGlobBase } from '../../src/driver/playwright/network-patterns.ts'
import { answerUnseen, PageDialogs } from '../../src/driver/playwright/page-events-dialogs.ts'
import { filesTaken } from '../../src/driver/playwright/page-events-files.ts'
import { blockedWindow, blockedWindowNote, sendsGesture, WindowAllowance, windowAddress, windowAllowanceMs } from '../../src/driver/playwright/page-events-windows.ts'
import { digestSource, stateOf, textDigests } from '../../src/driver/playwright/pictures-fields.ts'
import { paintMasks } from '../../src/driver/playwright/pictures-mask.ts'
import { mediaGreetingProblem, playwrightRecorderProfile } from '../../src/media/build-identity.ts'
import { microsecondsSince } from '../../src/media/capture.ts'
import { imageSize, looksLike, recordingArguments } from '../../src/media/playwright-ffmpeg.ts'
import { matroskaCluster, matroskaHeader } from '../../src/media/playwright-matroska.ts'
import { sessionRecorder } from '../../src/media/playwright-media.ts'
import { evidenceOf } from '../../src/media/playwright-recording.ts'
import { Timeline } from '../../src/media/playwright-timeline.ts'
import { readPng, writePng } from '../../src/shared/png.ts'
import { fakeCapabilities } from '../support/fake-browser.ts'

describe('in-process media recording and frame routing', () => {
  const noLimit = Number.MAX_SAFE_INTEGER

  describe('the timeline places frames on the ticks of a constant-rate video', () => {
    test('each frame holds until the next one', () => {
      const timeline = new Timeline(10, 10_000_000)
      assert.deepEqual(timeline.place(1_000_000), { placement: { kind: 'first' }, shortenedUs: 0 })
      assert.deepEqual(timeline.place(1_100_000), { placement: { kind: 'advances', repeat: 1 }, shortenedUs: 0 })
      assert.deepEqual(timeline.place(1_400_000), { placement: { kind: 'advances', repeat: 3 }, shortenedUs: 0 })
      assert.deepEqual(timeline.finish(undefined, noLimit), { ticks: 1, clipped: false })
      assert.equal(timeline.originUs, 1_000_000)
    })

    test('a frame on the same tick replaces the one on screen', () => {
      const timeline = new Timeline(10, 10_000_000)
      timeline.place(0)
      assert.deepEqual(timeline.place(40_000).placement, { kind: 'supersedes' })
      assert.deepEqual(timeline.place(60_000).placement, { kind: 'advances', repeat: 1 })
      assert.deepEqual(timeline.place(140_000).placement, { kind: 'supersedes' })
    })

    test('the last frame stays until the end timestamp', () => {
      const timeline = new Timeline(30, 10_000_000)
      timeline.place(0)
      timeline.place(2_000_000)
      assert.deepEqual(timeline.finish(3_000_000, noLimit), { ticks: 30, clipped: false })
      assert.deepEqual(timeline.finish(1_000_000, noLimit), { ticks: 1, clipped: false })
      assert.equal(timeline.durationUs(90), 3_000_000)
    })

    test('a long pause is shortened to the longest gap, and later frames keep their spacing', () => {
      const timeline = new Timeline(10, 1_000_000)
      timeline.place(0)
      assert.deepEqual(timeline.place(5_000_000), { placement: { kind: 'advances', repeat: 10 }, shortenedUs: 4_000_000 })
      assert.deepEqual(timeline.place(5_300_000), { placement: { kind: 'advances', repeat: 3 }, shortenedUs: 0 })
    })

    test('a frame on another clock holds the last frame for the longest gap only', () => {
      const timeline = new Timeline(30, 10_000_000)
      timeline.place(0)
      const placed = timeline.place(1_759_000_000_000_000)
      assert.deepEqual(placed.placement, { kind: 'advances', repeat: 300 })
      assert.equal(placed.shortenedUs, 1_759_000_000_000_000 - 10_000_000)
    })

    test('the end is clipped to the limit and to the gap after the last frame', () => {
      const timeline = new Timeline(10, 1_000_000)
      timeline.place(0)
      assert.deepEqual(timeline.finish(60_000_000, noLimit), { ticks: 10, clipped: true })
      assert.deepEqual(timeline.finish(60_000_000, 500_000), { ticks: 5, clipped: true })
      assert.deepEqual(timeline.finish(800_000, noLimit), { ticks: 8, clipped: false })
    })

    test('ninety frames a thirtieth apart make ninety ticks', () => {
      const timeline = new Timeline(30, 10_000_000)
      let ticks = 0
      for (let index = 0; index < 90; index++) {
        const { placement } = timeline.place(5_000_000 + Math.floor((index * 1_000_000) / 30))
        assert.notEqual(placement.kind, 'supersedes', `frame ${index} was superseded`)
        if (placement.kind === 'advances') ticks += placement.repeat
      }
      ticks += timeline.finish(undefined, noLimit).ticks
      assert.equal(ticks, 90)
    })

    test('no frame placed fills no tick', () => {
      assert.deepEqual(new Timeline(10, 1_000_000).finish(5_000_000, noLimit), { ticks: 0, clipped: false })
    })
  })

  describe("the Matroska stream Playwright's ffmpeg reads", () => {
    test('starts with the EBML head, names a matroska document and one MJPEG track, and leaves its segment open', () => {
      const header = matroskaHeader()
      assert.equal(header.subarray(0, 4).toString('hex'), '1a45dfa3')
      assert.ok(header.includes(Buffer.from('matroska')))
      assert.ok(header.includes(Buffer.from('V_MJPEG')))
      assert.ok(header.includes(Buffer.from('1853806701ffffffffffffff', 'hex')), 'the segment has an unknown size, so frames can follow as they come')
    })

    test("puts each frame in a cluster at its tick's time, as one key frame of track 1", () => {
      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
      const cluster = matroskaCluster(300, jpeg.length)
      assert.equal(cluster.subarray(0, 4).toString('hex'), '1f43b675')
      assert.ok(cluster.includes(Buffer.from('e782012c', 'hex')))
      assert.ok(cluster.subarray(-6).equals(Buffer.from('a38881000080', 'hex')))
      const size = cluster[4]
      assert.equal(size, 0x80 | (cluster.length - 5 + jpeg.length), "the cluster's size counts the frame that follows it")
    })
  })

  describe("the encoder's arguments", () => {
    test('read a Matroska stream on standard input and write VP9 in WebM at 600 kbit/s, fitted and centred, never over a file', () => {
      const args = recordingArguments({ width: 320, height: 240, fps: 10, output: '/run/recording-1.webm.partial' })
      const after = (flag: string): string | undefined => args[args.indexOf(flag) + 1]
      assert.equal(after('-f'), 'matroska')
      assert.equal(after('-i'), 'pipe:0')
      assert.equal(after('-r'), '10')
      assert.equal(after('-c:v'), 'libvpx-vp9')
      assert.equal(after('-b:v'), '600k')
      assert.equal(after('-vf'), 'scale=320:240:force_original_aspect_ratio=decrease,pad=320:240:(ow-iw)/2:(oh-ih)/2:black')
      assert.equal(after('-loglevel'), 'error')
      assert.deepEqual(args.slice(-4), ['-f', 'webm', '-n', '/run/recording-1.webm.partial'])
    })
  })

  describe('image sizes, read from the image itself', () => {
    test("a PNG's from its header, and a JPEG's from its first start of frame", () => {
      const png = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.from([0, 0, 5, 0, 0, 0, 2, 208])])
      assert.deepEqual(imageSize('png', png), { width: 1280, height: 720 })
      const jpeg = Buffer.from('ffd8ffe000040000ffc0000b0800b40140030122', 'hex')
      assert.deepEqual(imageSize('jpeg', jpeg), { width: 320, height: 180 })
      assert.equal(looksLike('jpeg', jpeg), true)
      assert.equal(looksLike('jpeg', png), false)
      assert.equal(imageSize('jpeg', png), undefined)
    })
  })

  describe("a recording's evidence", () => {
    const none: FrameCounts = { received: 3, shown: 2, superseded: 1, dropped: 0, outOfOrder: 0, outOfRange: 0, undecodable: 0, duplicate: 0, unprocessed: 0, resized: 0 }
    const facts = { status: 'ok' as const, frames: none, captureGapsReported: 0, gapsShortened: 0, endClipped: false, frameMapOmitted: 0, encoderLines: 0 }

    test('is complete when every frame that came is in the video, superseded frames included', () => {
      assert.deepEqual(evidenceOf(facts), { status: 'complete', reasons: [] })
    })

    test("is partial with each loss named, and unavailable with the ending's status when no video was written", () => {
      assert.deepEqual(evidenceOf({ ...facts, frames: { ...none, undecodable: 1 }, captureGapsReported: 2, encoderLines: 1 }), { status: 'partial', reasons: ['frames_undecodable', 'capture_gaps', 'encoder_reported_errors'] })
      assert.deepEqual(evidenceOf({ ...facts, status: 'encoder_failed', encoderLines: 4 }), { status: 'unavailable', reasons: ['encoder_failed'] })
    })
  })

  describe("where each engine's frames come from", () => {
    test('the stream on Chromium everywhere and on WebKit on Linux and Windows, a loop of screenshots on Firefox and on WebKit on macOS', () => {
      for (const platform of ['linux', 'win32', 'darwin'] as const) assert.equal(frameRoute('chromium', platform), 'screencast')
      for (const platform of ['linux', 'win32', 'darwin'] as const) assert.equal(frameRoute('firefox', platform), 'screenshot-loop')
      assert.equal(frameRoute('webkit', 'linux'), 'screencast')
      assert.equal(frameRoute('webkit', 'win32'), 'screencast')
      assert.equal(frameRoute('webkit', 'darwin'), 'screenshot-loop')
    })
  })

  describe("the run's check of its media process's greeting", () => {
    test("passes the recorder in Retest's own process, which has no retest-media build to check", () => {
      const hello = { type: 'hello' as const, protocol: 2, version: 'ffmpeg-1013', build: { target: `${process.platform}-${process.arch}`, profile: playwrightRecorderProfile }, ffmpeg: '/ffmpeg', encoder: { state: 'probing' as const } }
      assert.equal(mediaGreetingProblem('/ffmpeg', hello, 'x86_64-unknown-linux-gnu'), undefined)
    })

    test('still refuses a retest-media of another build', () => {
      const hello = { type: 'hello' as const, protocol: 2, version: '0.0.0', build: { target: 'x86_64-unknown-linux-gnu', profile: 'debug' }, ffmpeg: '/ffmpeg', encoder: { state: 'probing' as const } }
      assert.match(mediaGreetingProblem('/media', hello, 'x86_64-unknown-linux-gnu') ?? '', /expected/)
    })
  })

  describe('which recorder a session records with', () => {
    const chrome: RuntimeIdentity = { kind: 'web', engine: 'chromium', product: 'Chrome', version: '143.0.0.0', executablePath: '/chrome', processIds: [1] }
    const electron: RuntimeIdentity = { kind: 'web', engine: 'chromium', product: 'Electron', version: '39.2.0', executablePath: '/electron', processIds: [2] }
    const iphone: RuntimeIdentity = { kind: 'ios-simulator', bundleId: 'dev.retest.tasks', appPath: '/apps/Tasks.app', device: 'iPhone 16', runtime: 'iOS 18.0', processIds: [3] }
    const mac: RuntimeIdentity = { kind: 'macos', bundleId: 'dev.retest.tasks', appPath: '/Applications/Tasks.app', processIds: [4] }
    const android: RuntimeIdentity = { kind: 'android', bundleId: 'dev.retest.tasks', appPath: '/apps/tasks.apk', device: 'Pixel_9', processIds: [5] }

    test("a web page and an Electron window record in Retest's own process, whatever else the run records", () => {
      assert.equal(sessionRecorder(chrome), 'playwright')
      assert.equal(sessionRecorder(electron), 'playwright')
    })

    test("a phone's or a Mac app's screen records in retest-media, whose frames come as PNG", () => {
      assert.equal(sessionRecorder(iphone), 'retest-media')
      assert.equal(sessionRecorder(mac), 'retest-media')
      assert.equal(sessionRecorder(android), 'retest-media')
    })
  })
})

// Lane D7: how the Playwright driver takes the picture a screenshot check compares (C-060, C-061), what a picture's
// options need of a driver, and how a read of a watched field is told to the policy (C-063, C-064).
describe('compared pictures, masks and watched-field digests', () => {
  test("a compared picture is taken as Playwright's toHaveScreenshot takes it unless the check says otherwise", () => {
    assert.deepEqual(comparedAs({}), { animations: 'disabled', caret: 'hide', scale: 'css' })
    assert.deepEqual(comparedAs({ animations: 'allow', caret: 'initial', scale: 'device' }), { animations: 'allow', caret: 'initial', scale: 'device' })
  })

  test("masks are painted over the picture at their boxes, widened to whole pixels, at the picture's own scale", () => {
    const white = writePng({ width: 8, height: 4, data: new Uint8Array(8 * 4 * 4).fill(255) })
    const painted = readPng(paintMasks(white, [{ left: 0.5, top: 0, right: 1.2, bottom: 1 }], { left: 0, top: 0, right: 4, bottom: 2 }, '#00f'))
    const at = (x: number, y: number): number[] => [...painted.data.subarray((y * 8 + x) * 4, (y * 8 + x) * 4 + 4)]
    assert.deepEqual(at(1, 0), [0, 0, 255, 255])
    assert.deepEqual(at(2, 1), [0, 0, 255, 255], 'the box widened to the whole pixel its edge falls in')
    assert.deepEqual(at(3, 0), [255, 255, 255, 255])
    assert.deepEqual(at(1, 2), [255, 255, 255, 255])
    const element = readPng(paintMasks(white, [{ left: 12, top: 10, right: 30, bottom: 30 }], { left: 10, top: 10, right: 14, bottom: 12 }, '#ff00ff'))
    assert.deepEqual([...element.data.subarray((0 * 8 + 4) * 4, (0 * 8 + 4) * 4 + 4)], [255, 0, 255, 255])
    assert.deepEqual([...element.data.subarray((3 * 8 + 7) * 4, (3 * 8 + 7) * 4 + 4)], [255, 0, 255, 255])
    assert.deepEqual([...element.data.subarray(0, 4)], [255, 255, 255, 255])
    assert.equal(paintMasks(white, [], { left: 0, top: 0, right: 4, bottom: 2 }, '#ff00ff'), white, 'nothing to paint leaves the picture as it was')
  })

  test("a picture's options need what only the Playwright driver declares, and options that ask for what every picture is need nothing", () => {
    const button = { by: 'testId', value: 'save' } as const
    const cases: readonly [PageCommand, readonly string[]][] = [
      [{ kind: 'observeScreenshot', name: 'home', animations: 'allow', caret: 'initial', scale: 'device' }, []],
      [{ kind: 'observeScreenshot', name: 'home', mask: [button] }, ['maskedPicture']],
      [{ kind: 'observeScreenshot', name: 'home', mask: [] }, []],
      [{ kind: 'observeScreenshot', name: 'home', animations: 'disabled' }, ['stillPicture']],
      [{ kind: 'observeScreenshot', name: 'home', caret: 'hide' }, ['stillPicture']],
      [{ kind: 'observeScreenshot', name: 'home', scale: 'css' }, ['cssScalePicture']],
      [{ kind: 'observeScreenshot', name: 'save', locator: button, mask: [{ by: 'testId', value: 'ad', frame: [{ by: 'css', selector: 'iframe' }] }] }, ['elementPicture', 'maskedPicture', 'frames']],
    ]
    for (const [command, needed] of cases) assert.deepEqual(commandCapabilities(command), needed, JSON.stringify(command))
    for (const engine of ['chromium', 'firefox', 'webkit'] as const) {
      const declared = playwrightCapabilities(engine, 'linux').capabilities
      for (const capability of ['maskedPicture', 'stillPicture', 'cssScalePicture', 'secretFieldMask'] as const) assert.ok(declared.has(capability), `${engine} ${capability}`)
    }
    const lacking = fakeCapabilities({})
    assert.equal(lacking.capabilities.has('maskedPicture'), false)
    assert.equal(notSupported(lacking, { capability: 'cssScalePicture' }).message, "Not supported: cssScalePicture\nThe fake browser cannot take a picture at CSS scale.\nLeave out scale, or set scale: 'device'.")
  })

  test('a read of a watched field tells the policy whether it masks, shows, holds nothing or left its document', () => {
    const field = { known: true as const, kind: 'input' as const, inputType: 'password', connected: true, empty: false, changes: 0, transition: false }
    assert.equal(stateOf(field), 'masks')
    assert.equal(stateOf({ ...field, inputType: 'PASSWORD' }), 'masks')
    assert.equal(stateOf({ ...field, inputType: 'text' }), 'shows')
    assert.equal(stateOf({ ...field, kind: 'textarea', inputType: null }), 'shows')
    assert.equal(stateOf({ ...field, kind: 'editable', inputType: null }), 'shows')
    assert.equal(stateOf({ ...field, connected: false }), 'gone')
    assert.equal(stateOf({ ...field, connected: false, empty: true }), 'empty')
    assert.equal(stateOf({ known: false }), 'ended')
    assert.equal(stateOf(field, { reveals: true }), 'shows')
  })

  test("a look's digest in the browser is SHA-256 of the text's UTF-8, as Node.js computes it, at every length a block can end at", () => {
    const texts = ['', 'abc', 'pk-live-7Rq2x91vTpL4w8zN', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(63), 'x'.repeat(64), 'x'.repeat(65), 'y'.repeat(1000), 'pässwörd ✓ 🔑', 'half \ud800 a pair']
    const computed: unknown = JSON.parse(runInNewContext(`${digestSource}\nJSON.stringify(texts.map(digestOf))`, { TextEncoder, texts }))
    assert.deepEqual(computed, texts.map((text) => createHash('sha256').update(text, 'utf8').digest('hex')))
  })

  test('a secret is compared by the digest of its text, and of the text without spaces and dashes when that keeps four characters', () => {
    assert.equal(textDigests('pkLive7Rq2').length, 1)
    assert.equal(textDigests('4242 4242-4242 4242').length, 2)
    assert.deepEqual(textDigests('4242 4242-4242 4242')[1], textDigests('4242424242424242')[0], 'a card number a page formats is still found')
    assert.equal(textDigests('a - b').length, 1, 'three characters left are too few to compare')
    assert.notEqual(textDigests('apiKey')[0], createHash('sha256').update('apiKey', 'utf8').digest('hex'), 'every digest is salted')
  })
})

// Lane B3 of the Playwright driver, without a browser: R8's window rule, dialogs, and file inputs.
describe('Playwright page events (windows, dialogs, files)', () => {
  function handClock(): { readonly now: () => number; advance(ms: number): void } {
    let at = 1000
    return { now: () => at, advance: (ms) => (at += ms) }
  }

  describe("R8's window part: a window is kept only on the back of a click, a tap or a key press Retest sent", () => {
    test('a window with no input of Retest behind it is blocked', () => {
      const windows = new WindowAllowance(handClock().now)
      assert.equal(windows.opened().verdict, 'blocked')
    })

    test('a window a click opens while the click still runs is kept, and a second window from the same click is blocked', () => {
      const windows = new WindowAllowance(handClock().now)
      windows.began(() => true)
      assert.equal(windows.opened().verdict, 'kept')
      assert.equal(windows.opened().verdict, 'blocked')
    })

    test('a window that opens before the click was handed over is blocked: no input of Retest was behind it yet', () => {
      let sent = false
      const windows = new WindowAllowance(handClock().now)
      windows.began(() => sent)
      assert.equal(windows.opened().verdict, 'blocked')
      sent = true
      assert.equal(windows.opened().verdict, 'kept')
    })

    test(`a window up to ${windowAllowanceMs} ms after its click ended is kept, and one later is blocked`, () => {
      const clock = handClock()
      const windows = new WindowAllowance(clock.now)
      windows.began(() => true)(true)
      clock.advance(windowAllowanceMs)
      assert.equal(windows.opened().verdict, 'kept')
      windows.began(() => true)(true)
      clock.advance(windowAllowanceMs + 1)
      assert.equal(windows.opened().verdict, 'blocked')
    })

    test('a window seven seconds after a click is blocked, as one 300 ms after it is kept', () => {
      const clock = handClock()
      const windows = new WindowAllowance(clock.now)
      windows.began(() => true)(true)
      clock.advance(300)
      assert.equal(windows.opened().verdict, 'kept')
      windows.began(() => true)(true)
      clock.advance(7000)
      assert.equal(windows.opened().verdict, 'blocked')
    })

    test('a click whose input never went lets no window through', () => {
      const windows = new WindowAllowance(handClock().now)
      windows.began(() => false)(false)
      assert.equal(windows.opened().verdict, 'blocked')
    })

    test('each input lets one window through: two clicks, two windows, and the third is blocked', () => {
      const clock = handClock()
      const windows = new WindowAllowance(clock.now)
      windows.began(() => true)(true)
      clock.advance(100)
      windows.began(() => true)(true)
      clock.advance(100)
      assert.deepEqual([windows.opened().verdict, windows.opened().verdict, windows.opened().verdict], ['kept', 'kept', 'blocked'])
    })

    test('a kept window names when the command whose input let it through began, so a wait takes only a window of its own', () => {
      const clock = handClock()
      const windows = new WindowAllowance(clock.now)
      const before = clock.now()
      windows.began(() => true)(true)
      clock.advance(50)
      const armedAt = windows.now()
      clock.advance(10)
      windows.began(() => true)
      assert.deepEqual([windows.opened(), windows.opened()], [{ verdict: 'kept', gestureAt: before }, { verdict: 'kept', gestureAt: armedAt + 10 }])
    })

    test('while a wait is armed, a window takes the click that came after the wait began, and an earlier click that opened none stays unused', () => {
      const clock = handClock()
      const windows = new WindowAllowance(clock.now)
      const before = clock.now()
      windows.began(() => true)(true)
      clock.advance(50)
      const armedAt = windows.now()
      clock.advance(10)
      windows.began(() => true)(true)
      assert.deepEqual(windows.opened(armedAt), { verdict: 'kept', gestureAt: armedAt + 10 })
      assert.deepEqual(windows.opened(armedAt), { verdict: 'kept', gestureAt: before }, 'the earlier click still lets one window through, as no wait of its own')
      assert.equal(windows.opened(armedAt).verdict, 'blocked')
    })

    test('a click, a tap, a key press, a tick, a drag and a select by keys are gestures; typing, a hover, a scroll, files and looks are not', () => {
      for (const kind of ['click', 'tap', 'press', 'check', 'uncheck', 'dragTo', 'select'] as const) assert.equal(sendsGesture(kind), true, kind)
      for (const kind of ['fill', 'hover', 'scroll', 'setInputFiles', 'setChooserFiles', 'goto', 'reload', 'observe', 'observePage', 'close'] as const) assert.equal(sendsGesture(kind), false, kind)
    })

    test('a blocked window is recorded by its origin and path, never its query, and a wait for it fails by name', () => {
      assert.equal(blockedWindowNote('http://127.0.0.1:4173/opened-unasked?token=secret#part'), "the page opened http://127.0.0.1:4173/opened-unasked without a click, a tap or a key press behind it; Retest closed it, as a person's browser blocks such a window")
      assert.equal(windowAddress('about:blank'), 'a window')
      assert.deepEqual(blockedWindow(), {
        class: 'not_actionable',
        message: "The page opened a window without a click, a tap or a key press behind it. A person's browser blocks such a window, so Retest closed it, and no page opened.",
      })
    })
  })

  function dialogOf(type: string, message: string, defaultValue = ''): { readonly dialog: Dialog; readonly answers: string[] } {
    const answers: string[] = []
    const dialog: Dialog = {
      type: () => type,
      message: () => message,
      defaultValue: () => defaultValue,
      page: () => null,
      accept: (promptText) => {
        answers.push(promptText === undefined ? 'accepted' : `accepted with ${promptText}`)
        return Promise.resolve()
      },
      dismiss: () => {
        answers.push('dismissed')
        return Promise.resolve()
      },
    }
    return { dialog, answers }
  }

  function failOnListenerError(error: unknown): void {
    throw error
  }

  describe('the dialogs of a page, as Playwright hands them over (R8)', () => {
    test('a dialog the test armed for is handed over and holds the page until the test answers it', async () => {
      const dialogs = new PageDialogs(failOnListenerError)
      const arming = dialogs.arm(1000)
      assert.ok(arming.ok)
      const { dialog, answers } = dialogOf('confirm', 'Delete this task?')
      dialogs.opened(dialog)
      const wait = await arming.opened
      assert.deepEqual(wait, { ok: true, dialog: { id: 'dialog-1', type: 'confirm', message: 'Delete this task?', defaultValue: '' } })
      assert.equal(dialogs.held?.type, 'confirm')
      assert.deepEqual(answers, [], 'nothing answers it before the test does')
      assert.deepEqual(await dialogs.answer('dialog-1', { accept: true }, 1000), { ok: true })
      assert.deepEqual(answers, ['accepted'])
      assert.equal(dialogs.held, undefined)
      assert.deepEqual(await dialogs.answer('dialog-1', { accept: true }, 1000), { ok: false, failure: { class: 'not_actionable', message: 'The dialog is no longer open, so Retest answered nothing.' } })
    })

    test('a prompt accepted with no text submits its default, as a person pressing OK does, and text for a confirm is refused', async () => {
      const dialogs = new PageDialogs(failOnListenerError)
      const prompt = dialogOf('prompt', 'New name?', 'Release checklist')
      const first = dialogs.arm(1000)
      assert.ok(first.ok)
      dialogs.opened(prompt.dialog)
      await first.opened
      assert.deepEqual(await dialogs.answer('dialog-1', { accept: true }, 1000), { ok: true })
      assert.deepEqual(prompt.answers, ['accepted with Release checklist'])
      const confirm = dialogOf('confirm', 'Sure?')
      const second = dialogs.arm(1000)
      assert.ok(second.ok)
      dialogs.opened(confirm.dialog)
      await second.opened
      assert.deepEqual(await dialogs.answer('dialog-2', { accept: true, promptText: 'yes' }, 1000), { ok: false, failure: { class: 'usage', message: 'accept() takes text only for a prompt dialog, and this is a confirm dialog.' } })
      assert.deepEqual(confirm.answers, [], 'a refused answer sends nothing, and the dialog stays open')
    })

    test('a dialog nobody waited for is dismissed at once, told, and named by the command that ran meanwhile', async () => {
      const dialogs = new PageDialogs(failOnListenerError)
      const heard: UnwaitedDialog[] = []
      dialogs.onUnwaited((dialog) => heard.push(dialog))
      const ended = dialogs.commandStarted()
      const { dialog, answers } = dialogOf('alert', 'Card declined')
      dialogs.opened(dialog)
      assert.deepEqual(answers, ['dismissed'])
      assert.equal(dialogs.held, undefined, 'a dialog Retest answered holds nothing')
      assert.deepEqual(ended(), { unwaited: { type: 'alert', message: 'Card declined', answered: 'dismissed', during: true }, kept: false })
      const between = dialogOf('confirm', 'Later?')
      dialogs.opened(between.dialog)
      assert.deepEqual(heard.map((each) => each.during), [true, false])
    })

    test('a beforeunload nobody waited for is accepted, so the navigation the test asked for happens', () => {
      const dialogs = new PageDialogs(failOnListenerError)
      const { dialog, answers } = dialogOf('beforeunload', '')
      dialogs.opened(dialog)
      assert.deepEqual(answers, ['accepted'])
    })

    test('a beforeunload the test dismissed keeps the page, and the command it stopped is told so', async () => {
      const dialogs = new PageDialogs(failOnListenerError)
      const ended = dialogs.commandStarted()
      const arming = dialogs.arm(1000)
      assert.ok(arming.ok)
      dialogs.opened(dialogOf('beforeunload', '').dialog)
      const wait = await arming.opened
      assert.ok(wait.ok)
      assert.deepEqual(await dialogs.answer(wait.dialog.id, { accept: false }, 1000), { ok: true })
      assert.deepEqual(ended(), { unwaited: undefined, kept: true })
    })

    test('a wait that sees no dialog fails when its time runs out, and one at a time', async () => {
      const dialogs = new PageDialogs(failOnListenerError)
      const arming = dialogs.arm(50)
      assert.ok(arming.ok)
      assert.deepEqual(dialogs.arm(50), { ok: false, failure: { class: 'usage', message: 'page.dialog() is already waiting for a dialog on this page. Await it before the next one.' } })
      assert.deepEqual(await arming.opened, { ok: false, failure: { class: 'timeout', message: 'No dialog opened within 50 ms.' } })
    })

    test('a page that went fails a wait with why, and is armed no more', async () => {
      const dialogs = new PageDialogs(failOnListenerError)
      const arming = dialogs.arm(1000)
      assert.ok(arming.ok)
      dialogs.lost('the page crashed')
      assert.deepEqual(await arming.opened, { ok: false, failure: { class: 'session_lost', message: 'The page went away before a dialog was answered: the page crashed.' } })
      assert.deepEqual(dialogs.arm(1000), { ok: false, failure: { class: 'session_lost', message: 'The page went away before a dialog was answered: the page crashed.' } })
    })

    test('an answer the browser never confirms is an unknown outcome, never a pass', async () => {
      const dialogs = new PageDialogs(failOnListenerError)
      const arming = dialogs.arm(1000)
      assert.ok(arming.ok)
      const stuck: Dialog = { ...dialogOf('alert', 'Hold').dialog, accept: () => new Promise<void>(() => undefined) }
      dialogs.opened(stuck)
      await arming.opened
      const answered = await dialogs.answer('dialog-1', { accept: true }, 30)
      assert.deepEqual(answered, { ok: false, failure: { class: 'outcome_unknown', message: 'Retest asked the browser to answer the alert dialog, and it did not say it had within 30 ms.' } })
    })

    test("a popup's dialog met before its page is set up is answered as any dialog nobody waited for, and told as a popup's", async () => {
      const { dialog, answers } = dialogOf('confirm', 'From the popup')
      assert.deepEqual(answerUnseen(dialog), { type: 'confirm', message: 'From the popup', answered: 'dismissed', during: false, popup: true })
      await delay(0)
      assert.deepEqual(answers, ['dismissed'])
    })
  })

  describe('what a file input took, as its answer names it', () => {
    const command = { kind: 'setChooserFiles' as const, chooser: 'chooser-1', files: [], paths: ['/tmp/report.pdf'], mimeTypes: [null] }

    test('the files its change carried, and what it kept once the page had read it', () => {
      const file = { name: 'report.pdf', size: 24, type: 'application/pdf' }
      assert.deepEqual(filesTaken(command, [file], []), { ok: true, kind: 'setChooserFiles', files: [file], kept: [] })
      assert.deepEqual(filesTaken(command, [file], [file]), { ok: true, kind: 'setChooserFiles', files: [file] })
      assert.deepEqual(filesTaken(command, null, [{ name: 'notes', size: 3, type: '' }]), { ok: true, kind: 'setChooserFiles', files: [{ name: 'notes', size: 3 }] })
    })

    test('a type the test named that the browser did not give fails, after the input took the file', () => {
      const typed = { ...command, mimeTypes: ['image/png'] }
      assert.deepEqual(filesTaken(typed, [{ name: 'report.pdf', size: 24, type: 'application/pdf' }], []), {
        ok: false,
        failure: { class: 'usage', message: 'The browser gave report.pdf the type application/pdf, not image/png: it types a file by the end of its name. Name the file so its type comes out as asked.', details: { inputSent: true } },
      })
    })
  })
})

// Which addresses a route's pattern matches on the Playwright driver (C-041), held to Playwright's own `urlMatches`.
describe("a route's pattern on the Playwright driver matches as Playwright's own urlMatches does", () => {
  type UrlMatches = (baseUrl: string | undefined, url: string, match: string | RegExp | URLPattern) => boolean

  function playwrightUrlMatches(): UrlMatches {
    const required: unknown = createRequire(import.meta.url)('playwright-core/lib/coreBundle')
    const helpers = typeof required === 'object' && required !== null && 'iso' in required ? required.iso : undefined
    const found = typeof helpers === 'object' && helpers !== null && 'urlMatches' in helpers ? helpers.urlMatches : undefined
    if (typeof found !== 'function') throw new Error("Playwright's bundle has no urlMatches among its isomorphic helpers")
    return (baseUrl, url, match) => {
      const matched: unknown = Reflect.apply(found, undefined, [baseUrl, url, match])
      assert.equal(typeof matched, 'boolean')
      return matched === true
    }
  }

  const urlMatches = playwrightUrlMatches()

  const globCases: readonly (readonly [string | undefined, string, string])[] = [
    [undefined, 'https://localhost:8080/foo.js', '**/*.js'],
    [undefined, 'https://localhost:8080/foo.js', '**/*.css'],
    [undefined, 'https://localhost:8080/foo.js', '*.js'],
    [undefined, 'https://localhost:8080/foo.js', 'https://**/*.js'],
    [undefined, 'http://localhost:8080/simple/path.js', 'http://localhost:8080/simple/path.js'],
    [undefined, 'https://localhost:8080/a.js', '**/{a,b}.js'],
    [undefined, 'https://localhost:8080/c.js', '**/{a,b}.js'],
    [undefined, 'https://localhost:8080/c.jpeg', '**/*.{png,jpg,jpeg}'],
    [undefined, 'https://localhost:8080/c.css', '**/*.{png,jpg,jpeg}'],
    [undefined, 'http://localhost:3000/signin-oidc/foo', 'http://localhost:3000/signin-oidc*'],
    [undefined, 'http://localhost:3000/signin-oidcnice', 'http://localhost:3000/signin-oidc*'],
    [undefined, 'http://playwright.dev/', 'http://playwright.dev'],
    [undefined, 'http://playwright.dev/?a=b', 'http://playwright.dev?a=b'],
    [undefined, 'http://playwright.dev/', 'h*://playwright.dev'],
    [undefined, 'http://api.playwright.dev/?x=y', 'http://*.playwright.dev?x=y'],
    [undefined, 'http://playwright.dev/foo/bar', '**/foo/**'],
    [undefined, 'http://localhost:8080/Simple/path.js', 'http://localhost:8080/?imple/path.js'],
    [undefined, 'http://playwright.dev/foo', 'http://playwright.dev/f??'],
    [undefined, 'http://playwright.dev/f??', 'http://playwright.dev/f??'],
    [undefined, 'http://playwright.dev/?x=y', 'http://playwright.dev\\?x=y'],
    [undefined, 'https://playwright.dev/foo', 'https://playwright.dev/**/foo'],
    [undefined, 'https://playwright.dev/a/b/foo', 'https://playwright.dev/**/foo'],
    [undefined, 'https://playwright.dev/x/api/tasks', '**/api/tasks'],
    [undefined, 'https://playwright.dev/api/tasks', '**/api/tasks'],
    [undefined, 'https://playwright.dev/api/tasks', ''],
    ['http://playwright.dev', 'http://playwright.dev/?x=y', '?x=y'],
    ['http://playwright.dev/foo/', 'http://playwright.dev/foo/bar?x=y', './bar?x=y'],
    ['http://playwright.dev/foo', 'http://playwright.dev/foo?bar', '\\\\?bar'],
    ['http://first.host/', 'http://second.host/foo', '**/foo'],
    ['http://playwright.dev/', 'http://localhost/', '*//localhost/'],
    ['http://127.0.0.1:4173/', 'http://127.0.0.1:4173/api/tasks', '/api/tasks'],
    ['http://127.0.0.1:4173/', 'http://127.0.0.1:4173/api/tasks/7', '/api/tasks/*'],
    ['http://127.0.0.1:4173/app/', 'http://127.0.0.1:4173/app/api/tasks', 'api/tasks'],
    ['http://127.0.0.1:4173/', 'http://127.0.0.1:4173/api/tasks?done=1', '/api/tasks'],
    ['http://127.0.0.1:4173/', 'http://127.0.0.1:4173/API/tasks', '/api/tasks'],
    ['http://Example.COM/', 'http://example.com/api', 'HTTP://Example.COM/api'],
    ['http://127.0.0.1:4173/', 'about:blank', 'about:blank'],
    ['http://127.0.0.1:4173/', 'data:text/html,hi', 'data:text/html,hi'],
    ['http://127.0.0.1:4173/', 'http://127.0.0.1:4173/terms', '{/terms,/privacy}'],
  ]

  test('a glob, read against the base address when it starts with neither * nor a scheme', () => {
    const differences = globCases.flatMap(([baseUrl, url, glob]) => {
      const expected = urlMatches(baseUrl, url, glob)
      const actual = playwrightRouteMatches(glob, url, baseUrl)
      return expected === actual ? [] : [`${JSON.stringify(glob)} against ${url} from ${String(baseUrl)}: Playwright ${expected}, Retest ${actual}`]
    })
    assert.deepEqual(differences, [])
  })

  test('the cases above hold the rules a test author reads in the guide', () => {
    assert.equal(playwrightRouteMatches('/api/tasks', 'http://127.0.0.1:4173/api/tasks', 'http://127.0.0.1:4173/'), true)
    assert.equal(playwrightRouteMatches('/api/tasks', 'http://127.0.0.1:4173/api/tasks/7', 'http://127.0.0.1:4173/'), false)
    assert.equal(playwrightRouteMatches('**/api/{tasks,users}', 'http://127.0.0.1:4173/api/users', undefined), true)
    assert.equal(playwrightRouteMatches('**/*.js', 'http://127.0.0.1:4173/app.js?v=2', undefined), false, 'a glob covers the query too')
    assert.equal(resolveGlobBase('http://127.0.0.1:4173/app/', '/api/*'), 'http://127.0.0.1:4173/api/*')
  })

  test('a regular expression is searched for in the address with its own flags', () => {
    const cases: readonly (readonly [string, RegExp])[] = [
      ['http://127.0.0.1:4173/api/tasks/7', /\/tasks\/\d+$/],
      ['http://127.0.0.1:4173/API/tasks', /\/api\//],
      ['http://127.0.0.1:4173/API/tasks', /\/api\//i],
      ['http://127.0.0.1:4173/api/tasks', /^\/api/],
    ]
    for (const [url, expression] of cases) {
      const pattern: RoutePattern = { pattern: expression.source, flags: expression.flags }
      assert.equal(playwrightRouteMatches(pattern, url, undefined), urlMatches(undefined, url, expression), `${String(expression)} against ${url}`)
    }
  })

  test('a URL pattern matches by its parts, as the URLPattern it was made from does', () => {
    const cases: readonly (readonly [string, URLPattern])[] = [
      ['http://127.0.0.1:4173/api/tasks/7', new URLPattern({ pathname: '/api/tasks/:id' })],
      ['http://127.0.0.1:4173/api/tasks', new URLPattern({ pathname: '/api/tasks/:id' })],
      ['https://example.com/books/7?x=1', new URLPattern('https://example.com/books/:id')],
      ['https://example.com/Books/7', new URLPattern('https://example.com/books/:id')],
      ['http://example.com/books/7', new URLPattern({ hostname: 'example.com', pathname: '/books/*' })],
    ]
    for (const [url, made] of cases) {
      const parts = { protocol: made.protocol, username: made.username, password: made.password, hostname: made.hostname, port: made.port, pathname: made.pathname, search: made.search, hash: made.hash }
      assert.equal(playwrightRouteMatches({ urlPattern: parts }, url, undefined), urlMatches(undefined, url, made), `${made.pathname} against ${url}`)
    }
  })

  test('a glob Playwright cannot read is refused where Playwright throws, and nothing else is', () => {
    for (const glob of ['{a{b}}', '**/a}', '**/{a,b', '**/{a,b}', 'a,b', '\\{']) {
      let playwrightThrew = false
      try {
        urlMatches(undefined, 'http://example.com/a', glob)
      } catch {
        playwrightThrew = true
      }
      assert.equal(playwrightPatternProblem(glob) !== undefined, playwrightThrew, glob)
    }
    assert.deepEqual(playwrightGlobSource('{a{b}}'), { ok: false, problem: `"{a{b}}" holds a '{' inside another, which a glob cannot read.` })
    assert.deepEqual(playwrightGlobSource('**/a}'), { ok: false, problem: `"**/a}" holds a '}' with no '{' before it.` })
    assert.deepEqual(playwrightGlobSource('**/{a,b'), { ok: false, problem: `"**/{a,b" holds a '{' with no '}' after it.` })
    assert.match(playwrightPatternProblem({ urlPattern: { protocol: '(', username: '*', password: '*', hostname: '*', port: '*', pathname: '*', search: '*', hash: '*' } }) ?? '', /^The URL pattern's parts are not ones URLPattern takes: /)
  })
})

// The floor under Playwright's frame stream (lane E, 2 December 2026).
describe('Playwright stream floor and screenshot loop fallback', () => {
  type Listener = (value: unknown) => void

  const pictureBytes = Buffer.from([0x70, 0x69, 0x63])
  const streamBytes = Buffer.from([0x73, 0x74, 0x72])

  type FakePage = {
    readonly session: PageSession
    paint(paintedAt?: number): void
    inFlight(): () => void
    navigate(): void
    readonly pictures: () => number
    holdPictures(): () => void
    failPictures(): void
  }

  function fakePage(): FakePage {
    const listeners = new Map<string, Set<Listener>>()
    let onFrame: ((frame: { data: Buffer; timestamp: number }) => void) | undefined
    let asked = 0
    let hold: Promise<void> | undefined
    let failing = false
    const emit = (event: string, value: unknown): void => {
      for (const listener of listeners.get(event) ?? []) listener(value)
    }
    const page = {
      viewportSize: () => ({ width: 1280, height: 720 }),
      on: (event: string, listener: Listener): void => {
        const set = listeners.get(event) ?? new Set<Listener>()
        set.add(listener)
        listeners.set(event, set)
      },
      off: (event: string, listener: Listener): void => void listeners.get(event)?.delete(listener),
      screencast: {
        start: async (options: { onFrame: (frame: { data: Buffer; timestamp: number }) => void }) => {
          onFrame = options.onFrame
          setTimeout(() => onFrame?.({ data: streamBytes, timestamp: Date.now() }), 5)
        },
        stop: async () => {
          onFrame = undefined
        },
      },
      screenshot: async () => {
        asked += 1
        if (hold !== undefined) await hold
        if (failing) throw new Error('Timeout 5000ms exceeded.')
        return pictureBytes
      },
    }
    const session = { engine: 'chromium', page, lost: () => undefined } as unknown as PageSession
    return {
      session,
      paint: (paintedAt = Date.now()) => onFrame?.({ data: streamBytes, timestamp: paintedAt }),
      inFlight: () => {
        const sending = onFrame
        const paintedAt = Date.now()
        return () => sending?.({ data: streamBytes, timestamp: paintedAt })
      },
      navigate: () => emit('framenavigated', { parentFrame: () => null }),
      pictures: () => asked,
      failPictures: () => {
        failing = true
      },
      holdPictures: () => {
        const { promise, resolve } = Promise.withResolvers<void>()
        hold = promise
        return () => {
          hold = undefined
          resolve()
        }
      },
    }
  }

  type Started = { readonly source: PlaywrightStreamSource; readonly frames: CapturedFrame[]; readonly gaps: SourceGap[]; readonly clock: () => number; withhold(held: boolean): void }

  async function started(page: FakePage): Promise<Started> {
    const identity = { testId: 'floor', attemptId: 'floor1', app: 'web', sessionId: 'floor1:web' }
    const source = new PlaywrightStreamSource(page.session, identity, { holdMs: 0, refused: undefined })
    const frames: CapturedFrame[] = []
    const gaps: SourceGap[] = []
    const clock = microsecondsSince(performance.now())
    let withheld = false
    const watchers = new Set<(held: boolean) => void>()
    const capture: StartCapture = {
      fps: 10,
      clock,
      deliver: (frame) => void frames.push(frame),
      ended: () => undefined,
      timeoutMs: 5000,
      gap: (gap) => void gaps.push(gap),
      withheld: () => withheld,
      onWithholdingChange: (listener) => {
        watchers.add(listener)
        return () => void watchers.delete(listener)
      },
    }
    const answer = await source.start(capture)
    assert.ok(answer.ok, JSON.stringify(answer))
    await delay(150)
    frames.splice(0)
    return {
      source,
      frames,
      gaps,
      clock,
      withhold: (held) => {
        withheld = held
        for (const watcher of watchers) watcher(held)
      },
    }
  }

  const pictured = (frames: readonly CapturedFrame[]): CapturedFrame[] => frames.filter((frame) => frame.bytes[0] === pictureBytes[0])

  describe('the floor under the frame stream', () => {
    test("a new document the stream sends no frame of is pictured within the floor's time and handed on as a frame", async () => {
      const page = fakePage()
      const { source, frames } = await started(page)
      page.navigate()
      await delay(paintFloorMs + 300)
      const [picture] = pictured(frames)
      assert.ok(picture !== undefined, `a picture of the new document was handed on: ${frames.length} frames`)
      assert.equal(picture.format, 'jpeg')
      assert.ok((picture.earliestUs ?? 0) <= picture.timestampUs, "the picture's read window runs from its request to its answer")
      const stats = await source.stop(1000)
      assert.equal(stats.pictures, 1)
    })

    test('a frame Chrome painted after the change answers it, and nothing is pictured', async () => {
      const page = fakePage()
      const { source, frames } = await started(page)
      page.navigate()
      await delay(20)
      page.paint()
      await delay(paintFloorMs + 300)
      assert.equal(page.pictures(), 0)
      assert.equal(frames.length, 1)
      assert.equal((await source.stop(1000)).pictures, undefined)
    })

    test('a frame Chrome painted before the change does not answer it', async () => {
      const page = fakePage()
      const { source, frames } = await started(page)
      const before = Date.now() - 5
      page.navigate()
      page.paint(before)
      await delay(paintFloorMs + 300)
      assert.equal(pictured(frames).length, 1)
      await source.stop(1000)
    })

    test('nothing is pictured while frames are withheld; once the stream starts again the floor waits from then', async () => {
      const page = fakePage()
      const { source, frames, withhold } = await started(page)
      withhold(true)
      page.navigate()
      await delay(paintFloorMs + 300)
      assert.equal(page.pictures(), 0, 'no picture is asked for inside a stretch')
      withhold(false)
      await delay(restartHoldMs + paintFloorMs + 300)
      assert.equal(page.pictures(), 0, 'the frame the restart brought answered the change')
      assert.ok(frames.length > 0)
      await source.stop(1000)
    })

    test('a picture a stretch began during is dropped and never handed on', async () => {
      const page = fakePage()
      const { source, frames, withhold } = await started(page)
      const release = page.holdPictures()
      page.navigate()
      await delay(paintFloorMs + 100)
      assert.equal(page.pictures(), 1, 'the picture was asked for')
      withhold(true)
      release()
      await delay(100)
      assert.equal(pictured(frames).length, 0, 'no picture taken across the start of a stretch is handed on')
      withhold(false)
      const stats = await source.stop(1000)
      assert.equal(stats.pictures, undefined)
      assert.ok(stats.dropped >= 1)
    })

    test('a stretch that begins and ends while a picture is taken drops it, though frames flow again when it comes', async () => {
      const page = fakePage()
      const { source, frames, withhold } = await started(page)
      const release = page.holdPictures()
      page.navigate()
      await delay(paintFloorMs + 100)
      withhold(true)
      withhold(false)
      await delay(restartHoldMs + 200)
      release()
      await delay(100)
      assert.equal(pictured(frames).length, 0)
      await source.stop(1000)
    })

    test('a picture that fails is not asked for again until the page changes again, and is named', async () => {
      const page = fakePage()
      const { source } = await started(page)
      page.failPictures()
      page.navigate()
      await delay(paintFloorMs * 3)
      assert.equal(page.pictures(), 1)
      page.navigate()
      await delay(paintFloorMs + 200)
      assert.equal(page.pictures(), 2)
      const stats = await source.stop(1000)
      assert.match(stats.problems.join(' '), /A picture of the page, taken because its stream sent no frame after it changed, failed/)
    })

    test('a stopped source asks for nothing more', async () => {
      const page = fakePage()
      const { source } = await started(page)
      page.navigate()
      await source.stop(1000)
      await delay(paintFloorMs + 200)
      assert.equal(page.pictures(), 0)
    })
  })

  describe('the gap a frame withheld at a stretch leaves', () => {
    test("a frame waiting for its turn when a stretch begins leaves a gap from when it came, not from the stream's start", async () => {
      const page = fakePage()
      const { source, frames, gaps, clock, withhold } = await started(page)
      page.paint()
      const [handed] = frames
      assert.ok(handed !== undefined, 'a frame due at once is handed on')
      await delay(10)
      const beforeWaiting = clock()
      page.paint()
      assert.equal(frames.length, 1, 'the second frame waits for its turn')
      withhold(true)
      assert.equal(gaps.length, 1, JSON.stringify(gaps))
      const [gap] = gaps
      assert.equal(gap?.reason, 'pixels_withheld')
      assert.ok((gap?.fromUs ?? 0) >= beforeWaiting, `the gap starts when the dropped frame came: ${JSON.stringify({ gap, beforeWaiting })}`)
      assert.ok((gap?.fromUs ?? 0) > handed.timestampUs, 'the gap does not reach back over the frame handed on')
      assert.ok((handed.earliestUs ?? 0) < handed.timestampUs, "the frames' read windows still run from the stream's start")
      withhold(false)
      const stats = await source.stop(1000)
      assert.equal(frames.length, 1, 'the dropped frame is never handed on')
      assert.ok(stats.dropped >= 1)
      for (const each of gaps) assert.ok(each.fromUs > handed.timestampUs, `no gap reaches back over the frame handed on: ${JSON.stringify(gaps)}`)
    })

    test("a frame that comes after its stream stopped for a stretch is dropped inside the stretch's own gap", async () => {
      const page = fakePage()
      const { source, frames, gaps, withhold } = await started(page)
      page.paint()
      const [handed] = frames
      assert.ok(handed !== undefined)
      await delay(150)
      const late = page.inFlight()
      withhold(true)
      late()
      assert.equal(gaps.length, 0, `the stretch reports its gap when it closes: ${JSON.stringify(gaps)}`)
      const stats = await source.stop(1000)
      assert.equal(frames.length, 1, 'the late frame is never handed on')
      assert.ok(stats.dropped >= 1)
      assert.equal(gaps.length, 1, JSON.stringify(gaps))
      assert.equal(gaps[0]?.reason, 'pixels_withheld')
      assert.ok((gaps[0]?.fromUs ?? 0) > handed.timestampUs, `the stretch's gap starts after the frame handed on: ${JSON.stringify(gaps)}`)
    })
  })

  describe('the loop of screenshots Firefox and WebKit on macOS record with', () => {
    test('a screenshot slower than its limit is one failed capture, and the loop asks again rather than ending', async () => {
      const listeners = new Map<string, Set<Listener>>()
      const timeouts: number[] = []
      const page = {
        on: (event: string, listener: Listener): void => {
          const set = listeners.get(event) ?? new Set<Listener>()
          set.add(listener)
          listeners.set(event, set)
        },
        off: (event: string, listener: Listener): void => void listeners.get(event)?.delete(listener),
        screenshot: async (options: { timeout: number }): Promise<Buffer> => {
          timeouts.push(options.timeout)
          if (timeouts.length !== 2) return pictureBytes
          await delay(options.timeout)
          throw new Error(`Timeout ${options.timeout}ms exceeded.`)
        },
      }
      const session = { engine: 'firefox', page, lost: () => undefined } as unknown as PageSession
      const identity = { testId: 'loop', attemptId: 'loop1', app: 'web', sessionId: 'loop1:web' }
      const source = pageFrameSource(session, identity, identity)
      const frames: CapturedFrame[] = []
      let ended: string | undefined
      const answer = await source.start({ fps: 10, clock: microsecondsSince(performance.now()), deliver: (frame) => void frames.push(frame), ended: (reason) => void (ended = reason), timeoutMs: 15_000 })
      assert.ok(answer.ok, JSON.stringify(answer))
      await delay(5300)
      const stats = await source.stop(1000)
      assert.equal(ended, undefined, 'the loop did not end')
      assert.ok(timeouts.length >= 3 && frames.length >= 2, `a capture after the slow one was handed on: ${timeouts.length} asked, ${frames.length} handed on`)
      assert.ok(timeouts.every((timeout) => timeout < 5000), `Playwright gives each screenshot up before the loop's own limit: ${timeouts.join(', ')}`)
      assert.ok(stats.problems.some((problem) => /could not be pictured/.test(problem)), JSON.stringify(stats.problems))
    })
  })
})
