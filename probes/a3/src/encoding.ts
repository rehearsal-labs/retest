import type { Browser } from 'playwright'
import type { Arrived } from './cadence.ts'
import type { CodecPlan } from './codecs.ts'
import type { Capabilities, DecodedVideo, Encoded, TimedFrame } from './ffmpeg.ts'
import { copyFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Cadence, placeOnTicks } from './cadence.ts'
import { delay, microsecondsSince } from './clock.ts'
import { codecPlans } from './codecs.ts'
import { readCode, ticksBetween } from './codes.ts'
import { checkingFfmpeg, decodeVideo, encode, run } from './ffmpeg.ts'
import { decodeJpeg, isJpeg, isPng, jpegSize } from './jpeg.ts'
import type { Site } from './pages.ts'
import { MOVING_CODE } from './pages.ts'
import { arrived, FULL_SIZE, startScreencast } from './screencast.ts'
import { spread, tally } from './stats.ts'
import { newPage } from './stream.ts'

const FPS = 10
const LIMIT_BYTES = 20 * 1024 * 1024

type Capture = { all: Arrived[]; handed: Arrived[]; superseded: number; startedUs: number; endUs: number; screenshot?: Buffer }

/** A screencast of a page for `seconds`, put through Retest's cadence at 10 frames a second as it arrives. */
async function capture(browser: Browser, url: string, seconds: number): Promise<Capture> {
  const { context, page } = await newPage(browser)
  try {
    await page.goto(url)
    await delay(1000)
    const clock = microsecondsSince(performance.now())
    const all: Arrived[] = []
    const handed: Arrived[] = []
    const cadence = new Cadence(FPS, clock, (frame) => handed.push(frame))
    const startedUs = clock()
    await startScreencast(page, (frame) => {
      const got = arrived(frame, clock)
      all.push(got)
      cadence.offer(got)
    }, FULL_SIZE)
    await delay(seconds * 1000)
    await page.screencast.stop()
    cadence.flush()
    const endUs = clock()
    const screenshot = await page.screenshot()
    return { all, handed, superseded: cadence.superseded, startedUs, endUs, screenshot }
  } finally {
    await context.close()
  }
}

/** The handed-over frames placed on the ticks of a 10 fps video, one input frame per tick. */
function placed(frames: readonly Arrived[], endUs: number): { ticks: number[]; input: TimedFrame[] } {
  const ticks = placeOnTicks(frames.map((frame) => frame.arrivalUs), FPS, endUs)
  const input = ticks.flatMap((index, tick) => {
    const frame = frames[index]
    return frame === undefined ? [] : [{ timestampMs: tick * (1000 / FPS), bytes: frame.bytes }]
  })
  return { ticks, input }
}

/** The handed-over frames at their own arrival times, as Playwright's recorder hands its ffmpeg frames, with the last again at the end. */
function atArrival(frames: readonly Arrived[], endUs: number): TimedFrame[] {
  const zero = frames[0]?.arrivalUs ?? 0
  const input = frames.map((frame) => ({ timestampMs: (frame.arrivalUs - zero) / 1000, bytes: frame.bytes }))
  const last = frames.at(-1)
  if (last !== undefined) input.push({ timestampMs: (endUs - zero) / 1000, bytes: last.bytes })
  return input
}

function sizeFacts(encoded: Encoded, seconds: number): Record<string, unknown> {
  const mibPerMinute = encoded.bytes / 1024 / 1024 / (seconds / 60)
  return {
    ok: encoded.ok,
    bytes: encoded.bytes,
    mibPerMinute: Math.round(mibPerMinute * 100) / 100,
    minutesUnder20MiB: mibPerMinute > 0 ? Math.round((LIMIT_BYTES / 1024 / 1024 / mibPerMinute) * 10) / 10 : undefined,
    firstBytes: encoded.firstBytes,
    container: encoded.firstBytes.startsWith('1a45dfa3') ? 'webm (EBML)' : encoded.firstBytes.slice(8, 16) === '66747970' ? 'mp4 (ftyp)' : 'unknown',
    cpuSeconds: encoded.userSeconds === undefined ? undefined : Math.round(((encoded.userSeconds ?? 0) + (encoded.systemSeconds ?? 0)) * 100) / 100,
    userSeconds: encoded.userSeconds,
    systemSeconds: encoded.systemSeconds,
    wallMs: encoded.wallMs,
    maxRssKiB: encoded.maxRssKiB,
    inputFrames: encoded.inputFrames,
    ...(encoded.problem === undefined ? {} : { problem: encoded.problem }),
  }
}

/** The tick a frame of the moving page shows, read from its code block. */
function tickIn(image: Parameters<typeof readCode>[0]): number | undefined {
  const reading = readCode(image, MOVING_CODE)
  return reading.ok ? reading.tick : undefined
}

/**
 * Whether each video frame shows the frame Retest's placement put on its tick: the time base carries the stamps when
 * the picture at video time t is the frame whose stamp, from video zero, rounds to t.
 */
function checkPlacement(video: DecodedVideo, ticks: readonly number[], sourceTicks: readonly (number | undefined)[]): Record<string, unknown> {
  let matched = 0
  let mismatched = 0
  let unreadable = 0
  const offBy: string[] = []
  video.frames.forEach((frame, index) => {
    const pts = video.ptsMs[index] ?? index * (1000 / FPS)
    const tick = Math.round(pts / (1000 / FPS))
    const shown = tickIn(frame)
    const expected = sourceTicks[ticks[Math.min(tick, ticks.length - 1)] ?? 0]
    if (shown === undefined || expected === undefined) {
      unreadable += 1
      return
    }
    if (shown === expected) matched += 1
    else {
      mismatched += 1
      offBy.push(String(ticksBetween(expected, shown) * 10))
    }
  })
  const lastPts = video.ptsMs.at(-1)
  return {
    videoFrames: video.frames.length,
    ticksPlaced: ticks.length,
    codec: video.codec,
    firstPtsMs: video.ptsMs[0],
    lastPtsMs: lastPts,
    ptsStepsMs: tally(video.ptsMs.slice(1).map((pts, index) => String(pts - (video.ptsMs[index] ?? pts)))),
    matched,
    mismatched,
    unreadable,
    mismatchByDrawnMs: tally(offBy),
    ...(video.problem === undefined ? {} : { problem: video.problem }),
  }
}

/**
 * For a video encoded from arrival times: which handed-over frame each video frame shows, found by its tick, against the
 * frame the nearest-tick placement would show there.
 */
function checkArrival(video: DecodedVideo, frames: readonly Arrived[], sourceTicks: readonly (number | undefined)[], endUs: number): Record<string, unknown> {
  const ticks = placeOnTicks(frames.map((frame) => frame.arrivalUs), FPS, endUs)
  const zero = frames[0]?.arrivalUs ?? 0
  let asPlaced = 0
  let other = 0
  let unreadable = 0
  const lagMs: number[] = []
  video.frames.forEach((frame, index) => {
    const pts = video.ptsMs[index] ?? 0
    const shown = tickIn(frame)
    if (shown === undefined) {
      unreadable += 1
      return
    }
    let best: number | undefined
    frames.forEach((candidate, candidateIndex) => {
      if (sourceTicks[candidateIndex] !== shown) return
      const distance = Math.abs((candidate.arrivalUs - zero) / 1000 - pts)
      const bestFrame = best === undefined ? undefined : frames[best]
      if (bestFrame === undefined || distance < Math.abs((bestFrame.arrivalUs - zero) / 1000 - pts)) best = candidateIndex
    })
    if (best === undefined) {
      unreadable += 1
      return
    }
    lagMs.push(pts - ((frames[best]?.arrivalUs ?? zero) - zero) / 1000)
    const model = ticks[Math.min(Math.round(pts / (1000 / FPS)), ticks.length - 1)]
    if (model === best) asPlaced += 1
    else other += 1
  })
  return {
    videoFrames: video.frames.length,
    codec: video.codec,
    ptsStepsMs: tally(video.ptsMs.slice(1).map((pts, index) => String(pts - (video.ptsMs[index] ?? pts)))),
    asPlacementWouldShow: asPlaced,
    otherFrame: other,
    unreadable,
    videoTimeMinusStampMs: spread(lagMs),
    ...(video.problem === undefined ? {} : { problem: video.problem }),
  }
}

/**
 * Whether Playwright's ffmpeg can make the small pictures Retest keeps: a frame fitted for an AI check, and a thumbnail
 * of a recording or of a screenshot. Its build has no JPEG encoder, so each is tried as a JPEG and as a PNG file.
 */
async function fitting(capabilities: Capabilities, jpegFrame: Buffer | undefined, png: Buffer | undefined, video: string | undefined, workFolder: string): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {}
  const scale = 'scale=320:180:force_original_aspect_ratio=decrease'
  const quiet = ['-hide_banner', '-loglevel', 'error']
  const tries: { name: string; input?: Buffer | undefined; args: string[]; file?: string }[] = [
    { name: 'frame to fitted jpeg on a pipe', input: jpegFrame, args: [...quiet, '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0', '-vf', scale, '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'] },
    { name: 'frame to fitted png file', input: jpegFrame, file: join(workFolder, 'fit-frame.png'), args: [...quiet, '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0', '-vf', scale, '-frames:v', '1', '-c:v', 'png', '-f', 'image2', '-n', join(workFolder, 'fit-frame.png')] },
    { name: 'screenshot png to fitted png file', input: png, file: join(workFolder, 'fit-screenshot.png'), args: [...quiet, '-f', 'image2pipe', '-c:v', 'png', '-i', 'pipe:0', '-vf', scale, '-frames:v', '1', '-c:v', 'png', '-f', 'image2', '-n', join(workFolder, 'fit-screenshot.png')] },
    ...(video === undefined ? [] : [{ name: 'recording to png thumbnail file', file: join(workFolder, 'thumbnail.png'), args: [...quiet, '-i', video, '-vf', scale, '-frames:v', '1', '-c:v', 'png', '-f', 'image2', '-n', join(workFolder, 'thumbnail.png')] }]),
  ]
  for (const attempt of tries) {
    const ran = await run(capabilities.path, attempt.args, attempt.input)
    const written = attempt.file === undefined ? ran.stdout : existsSync(attempt.file) ? readFileSync(attempt.file) : Buffer.alloc(0)
    const size = isPng(written) ? pngSize(written) : jpegSize(written)
    results[attempt.name] = {
      ok: ran.code === 0 && (isJpeg(written) || isPng(written)),
      format: isPng(written) ? 'png' : isJpeg(written) ? 'jpeg' : 'none',
      bytes: written.length,
      ...(size === undefined ? {} : { size: `${size.width}x${size.height}` }),
      ...(ran.code === 0 ? {} : { problem: ran.stderr.split(/\r?\n/).filter((line) => line.trim() !== '').slice(0, 3).join(' | ') }),
    }
  }
  return results
}

function pngSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (!isPng(bytes) || bytes.length < 24) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return { width: view.getUint32(16), height: view.getUint32(20) }
}

/**
 * Encoding with Playwright's ffmpeg: 60 seconds of a moving page and of a still page at 1280 by 720, through Retest's
 * cadence, placed on 10 fps ticks and encoded with each codec the build has, plus one encode from arrival times.
 */
export async function measureEncoding(browser: Browser, site: Site, options: { capabilities: Capabilities; workFolder: string; outFolder: string; engine: string; seconds: number }): Promise<Record<string, unknown>> {
  const plans: CodecPlan[] = codecPlans(options.capabilities, FULL_SIZE, FPS)
  const results: Record<string, unknown> = { plans: plans.map((plan) => ({ name: plan.name, codec: plan.codec, container: plan.container, inBuild: plan.inBuild, why: plan.why, args: plan.args.join(' ') })) }
  let movingVideo: string | undefined
  for (const name of ['moving', 'still'] as const) {
    const got = await capture(browser, site.url(`/${name}`), options.seconds)
    const seconds = (got.endUs - (got.handed[0]?.arrivalUs ?? got.startedUs)) / 1_000_000
    const { ticks, input } = placed(got.handed, got.endUs)
    const pageResult: Record<string, unknown> = {
      streamFrames: got.all.length,
      handedOver: got.handed.length,
      superseded: got.superseded,
      ticksPlaced: ticks.length,
      videoZeroUs: got.handed[0]?.arrivalUs,
      captureStartedUs: got.startedUs,
      captureSeconds: Math.round(seconds * 10) / 10,
      handedGapsMs: spread(got.handed.slice(1).map((frame, index) => (frame.arrivalUs - (got.handed[index]?.arrivalUs ?? frame.arrivalUs)) / 1000)),
    }
    const sourceTicks = name === 'moving' ? got.handed.map((frame) => tickIn(decodeJpeg(frame.bytes))) : []
    if (name === 'moving') pageResult['sourceFramesWithAReadableTick'] = sourceTicks.filter((tick) => tick !== undefined).length
    for (const plan of plans) {
      if (!plan.inBuild && name === 'still') continue
      const output = join(options.workFolder, `${name}-${plan.name}-placed.${plan.extension}`)
      const encoded = await encode({ ffmpeg: plan.encoder === 'checking' ? checkingFfmpeg() : options.capabilities.path, frames: input, codecArgs: plan.args, output })
      const entry: Record<string, unknown> = { inBuild: plan.inBuild, ...sizeFacts(encoded, seconds) }
      if (encoded.ok && name === 'moving') entry['timeBase'] = checkPlacement(await decodeVideo({ file: output, width: 320, height: 180 }), ticks, sourceTicks)
      if (encoded.ok && name === 'moving' && plan.encoder === 'playwright' && results['sample'] === undefined) {
        const sample = join(options.workFolder, `sample-${options.engine}.${plan.extension}`)
        const made = await encode({ ffmpeg: options.capabilities.path, frames: input.slice(0, 10 * FPS), codecArgs: plan.args, output: sample })
        if (made.ok) {
          copyFileSync(sample, join(options.outFolder, `sample-${options.engine}.${plan.extension}`))
          results['sample'] = `sample-${options.engine}.${plan.extension}`
        }
      }
      pageResult[`${plan.name}-placed`] = entry
      if (name === 'moving' && plan.name === 'vp9' && encoded.ok) movingVideo = output
    }
    const vp9 = plans.find((plan) => plan.codec === 'vp9' && plan.inBuild) ?? plans.find((plan) => plan.inBuild)
    if (vp9 !== undefined && name === 'moving') {
      const output = join(options.workFolder, `${name}-${vp9.codec}-arrival.${vp9.extension}`)
      const encoded = await encode({ ffmpeg: options.capabilities.path, frames: atArrival(got.handed, got.endUs), codecArgs: vp9.args, output })
      const entry: Record<string, unknown> = sizeFacts(encoded, seconds)
      if (encoded.ok) entry['timeBase'] = checkArrival(await decodeVideo({ file: output, width: 320, height: 180 }), got.handed, sourceTicks, got.endUs)
      pageResult[`${vp9.codec}-arrival`] = entry
    }
    if (name === 'moving') results['fitting'] = await fitting(options.capabilities, got.handed[0]?.bytes, got.screenshot, movingVideo, options.workFolder)
    results[name] = pageResult
  }
  return results
}
