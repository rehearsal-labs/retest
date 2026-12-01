import type { RuntimeIdentity } from '../../src/driver/contract.ts'
import type { FrameCounts } from '../../src/media/protocol.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { frameRoute } from '../../src/driver/playwright/capture-frames.ts'
import { mediaGreetingProblem, playwrightRecorderProfile } from '../../src/media/build-identity.ts'
import { imageSize, looksLike, recordingArguments } from '../../src/media/playwright-ffmpeg.ts'
import { matroskaCluster, matroskaHeader } from '../../src/media/playwright-matroska.ts'
import { sessionRecorder } from '../../src/media/playwright-media.ts'
import { evidenceOf } from '../../src/media/playwright-recording.ts'
import { Timeline } from '../../src/media/playwright-timeline.ts'

// The recorder of the Playwright driver in Retest's own process, its parts that need no browser and no ffmpeg: where
// frames go on the video's ticks (the Rust recorder's timeline, the same cases), the Matroska stream that carries them
// to Playwright's ffmpeg, the encoder's arguments, image sizes, the evidence rules, and which engine records how.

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

describe('the Matroska stream Playwright\'s ffmpeg reads', () => {
  test('starts with the EBML head, names a matroska document and one MJPEG track, and leaves its segment open', () => {
    const header = matroskaHeader()
    assert.equal(header.subarray(0, 4).toString('hex'), '1a45dfa3')
    assert.ok(header.includes(Buffer.from('matroska')))
    assert.ok(header.includes(Buffer.from('V_MJPEG')))
    assert.ok(header.includes(Buffer.from('1853806701ffffffffffffff', 'hex')), 'the segment has an unknown size, so frames can follow as they come')
  })

  test('puts each frame in a cluster at its tick\'s time, as one key frame of track 1', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
    const cluster = matroskaCluster(300, jpeg.length)
    assert.equal(cluster.subarray(0, 4).toString('hex'), '1f43b675')
    // The cluster's time: element E7 of two bytes, 300 ms.
    assert.ok(cluster.includes(Buffer.from('e782012c', 'hex')))
    // The simple block: A3, its size with the frame's four bytes, track 1, relative time 0, the key frame flag.
    assert.ok(cluster.subarray(-6).equals(Buffer.from('a38881000080', 'hex')))
    const size = cluster[4]
    assert.equal(size, 0x80 | (cluster.length - 5 + jpeg.length), 'the cluster\'s size counts the frame that follows it')
  })
})

describe('the encoder\'s arguments', () => {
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
  test('a PNG\'s from its header, and a JPEG\'s from its first start of frame', () => {
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.from([0, 0, 5, 0, 0, 0, 2, 208])])
    assert.deepEqual(imageSize('png', png), { width: 1280, height: 720 })
    // SOI, an APP0 segment of 4 bytes, then a baseline start of frame: precision 8, height 180, width 320.
    const jpeg = Buffer.from('ffd8ffe000040000ffc0000b0800b40140030122', 'hex')
    assert.deepEqual(imageSize('jpeg', jpeg), { width: 320, height: 180 })
    assert.equal(looksLike('jpeg', jpeg), true)
    assert.equal(looksLike('jpeg', png), false)
    assert.equal(imageSize('jpeg', png), undefined)
  })
})

describe('a recording\'s evidence', () => {
  const none: FrameCounts = { received: 3, shown: 2, superseded: 1, dropped: 0, outOfOrder: 0, outOfRange: 0, undecodable: 0, duplicate: 0, unprocessed: 0, resized: 0 }
  const facts = { status: 'ok' as const, frames: none, captureGapsReported: 0, gapsShortened: 0, endClipped: false, frameMapOmitted: 0, encoderLines: 0 }

  test('is complete when every frame that came is in the video, superseded frames included', () => {
    assert.deepEqual(evidenceOf(facts), { status: 'complete', reasons: [] })
  })

  test('is partial with each loss named, and unavailable with the ending\'s status when no video was written', () => {
    assert.deepEqual(evidenceOf({ ...facts, frames: { ...none, undecodable: 1 }, captureGapsReported: 2, encoderLines: 1 }), { status: 'partial', reasons: ['frames_undecodable', 'capture_gaps', 'encoder_reported_errors'] })
    assert.deepEqual(evidenceOf({ ...facts, status: 'encoder_failed', encoderLines: 4 }), { status: 'unavailable', reasons: ['encoder_failed'] })
  })
})

describe('where each engine\'s frames come from', () => {
  test('the stream on Chromium everywhere and on WebKit on Linux and Windows, a loop of screenshots on Firefox and on WebKit on macOS', () => {
    for (const platform of ['linux', 'win32', 'darwin'] as const) assert.equal(frameRoute('chromium', platform), 'screencast')
    for (const platform of ['linux', 'win32', 'darwin'] as const) assert.equal(frameRoute('firefox', platform), 'screenshot-loop')
    assert.equal(frameRoute('webkit', 'linux'), 'screencast')
    assert.equal(frameRoute('webkit', 'win32'), 'screencast')
    assert.equal(frameRoute('webkit', 'darwin'), 'screenshot-loop')
  })
})

describe('the run\'s check of its media process\'s greeting', () => {
  test('passes the recorder in Retest\'s own process, which has no retest-media build to check', () => {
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
