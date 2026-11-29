import type { Browser, BrowserContext, Page } from 'playwright'
import type { Arrived } from './cadence.ts'
import type { Spread } from './stats.ts'
import { delay, epochNow, microsecondsSince } from './clock.ts'
import { epochOfTick, readCode } from './codes.ts'
import { decodeJpeg, isJpeg, jpegSampling, jpegSize } from './jpeg.ts'
import type { Site } from './pages.ts'
import { CLOCK_CENTRE, VIEWPORT } from './pages.ts'
import { arrived, collect, FULL_SIZE, startScreencast } from './screencast.ts'
import { median, spread, tally } from './stats.ts'

export async function newPage(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: VIEWPORT.width, height: VIEWPORT.height }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  return { context, page }
}

/** What a picture of the clock page says of when it was drawn, against when it arrived and Playwright's stamp. */
export type Timing = { ageMs: number; arrivalMinusStampMs: number; stampMinusDrawnMs: number }

export function timingOf(frame: Arrived): Timing | undefined {
  const reading = readCode(decodeJpeg(frame.bytes), CLOCK_CENTRE)
  if (!reading.ok) return undefined
  const drawnMs = epochOfTick(reading.tick, frame.arrivalEpochMs)
  return { ageMs: frame.arrivalEpochMs - drawnMs, arrivalMinusStampMs: frame.arrivalEpochMs - frame.timestamp, stampMinusDrawnMs: frame.timestamp - drawnMs }
}

function timings(frames: readonly Arrived[]): { readable: number; ageMs: Spread | undefined; arrivalMinusStampMs: Spread | undefined; stampMinusDrawnMs: Spread | undefined } {
  const read = frames.flatMap((frame) => timingOf(frame) ?? [])
  return { readable: read.length, ageMs: spread(read.map((timing) => timing.ageMs)), arrivalMinusStampMs: spread(read.map((timing) => timing.arrivalMinusStampMs)), stampMinusDrawnMs: spread(read.map((timing) => timing.stampMinusDrawnMs)) }
}

function gaps(frames: readonly Arrived[]): Spread | undefined {
  return spread(frames.slice(1).map((frame, index) => (frame.arrivalUs - (frames[index]?.arrivalUs ?? frame.arrivalUs)) / 1000))
}

function rate(frames: readonly Arrived[], fromEpochMs: number, toEpochMs: number): number {
  return Math.round((frames.length / Math.max(0.001, (toEpochMs - fromEpochMs) / 1000)) * 10) / 10
}

function describeFrames(frames: readonly Arrived[]): Record<string, unknown> {
  return {
    count: frames.length,
    allJpeg: frames.every((frame) => isJpeg(frame.bytes)),
    pixelSizes: tally(frames.map((frame) => { const size = jpegSize(frame.bytes); return size === undefined ? 'unknown' : `${size.width}x${size.height}` })),
    viewportSizes: tally(frames.map((frame) => `${frame.viewportWidth}x${frame.viewportHeight}`)),
    sampling: tally(frames.map((frame) => jpegSampling(frame.bytes) ?? 'unknown')),
    bytes: spread(frames.map((frame) => frame.bytes.length)),
  }
}

/** Format and size, rate on a moving and a still page, the lag of each frame, start and stop, restarts, navigation. */
export async function measureStream(browser: Browser, site: Site): Promise<Record<string, unknown>> {
  const clock = microsecondsSince(performance.now())
  const { context, page } = await newPage(browser)
  try {
    await page.goto(site.url('/clock'))
    await delay(500)
    const sizes: Record<string, unknown>[] = []
    for (const size of [undefined, FULL_SIZE, { width: 640, height: 360 }, { width: 1920, height: 1080 }]) {
      const got = await collect(page, { clock, ...(size === undefined ? {} : { size }), durationMs: 1500 })
      sizes.push({ asked: size === undefined ? 'default' : `${size.width}x${size.height}`, ...describeFrames(got.frames) })
    }

    const moving = await collect(page, { clock, size: FULL_SIZE, durationMs: 10_000 })
    const movingRead = timings(moving.frames)
    const firstMovingMs = moving.frames[0] === undefined ? undefined : moving.frames[0].arrivalEpochMs - moving.startCallEpochMs

    await page.goto(site.url('/still'))
    await delay(1000)
    const still = await collect(page, { clock, size: FULL_SIZE, durationMs: 10_000 })
    const firstStillMs = still.frames[0] === undefined ? undefined : still.frames[0].arrivalEpochMs - still.startCallEpochMs
    const stillAfterFirst = still.frames.filter((frame) => frame.arrivalEpochMs > still.startCallEpochMs + 1000).length

    await page.goto(site.url('/moving'))
    await delay(500)
    const app = await collect(page, { clock, size: FULL_SIZE, durationMs: 10_000 })

    await page.goto(site.url('/clock'))
    await delay(500)
    const restarts: Record<string, unknown>[] = []
    for (let cycle = 0; cycle < 6; cycle++) {
      const got = await collect(page, { clock, size: FULL_SIZE, durationMs: 2000 })
      const read = got.frames.flatMap((frame) => timingOf(frame) ?? [])
      restarts.push({
        cycle,
        frames: got.frames.length,
        firstFrameMs: got.frames[0] === undefined ? undefined : Math.round(got.frames[0].arrivalEpochMs - got.startCallEpochMs),
        startResolvedMs: Math.round(got.startResolvedEpochMs - got.startCallEpochMs),
        stopResolvedMs: Math.round(got.stopResolvedEpochMs - got.stopCallEpochMs),
        callsAfterStop: got.callsAfterStop,
        medianArrivalMinusStampMs: median(read.map((timing) => timing.arrivalMinusStampMs)),
        medianAgeMs: median(read.map((timing) => timing.ageMs)),
        firstFrameAgeMs: read[0]?.ageMs,
      })
      await delay(300)
    }
    const offsets = restarts.flatMap((cycle) => typeof cycle['medianArrivalMinusStampMs'] === 'number' ? [cycle['medianArrivalMinusStampMs']] : [])

    // Frames keep coming when the page opens another document, and when it comes back.
    const across: Arrived[] = []
    await startScreencast(page, (frame) => across.push(arrived(frame, clock)), FULL_SIZE)
    await delay(1000)
    const beforeGo = across.length
    await page.goto(site.url('/moving'))
    const wentAt = epochNow()
    await delay(1500)
    const afterFirst = across.filter((frame) => frame.arrivalEpochMs > wentAt).length
    await page.goto(site.url('/clock'))
    const backAt = epochNow()
    await delay(1500)
    const afterSecond = across.filter((frame) => frame.arrivalEpochMs > backAt).length
    await page.screencast.stop()

    return {
      sizes,
      moving: {
        page: 'clock, repainted every frame',
        ...describeFrames(moving.frames),
        framesPerSecond: rate(moving.frames, moving.startResolvedEpochMs, moving.stopCallEpochMs),
        firstFrameMs: firstMovingMs === undefined ? undefined : Math.round(firstMovingMs),
        startResolvedMs: Math.round(moving.startResolvedEpochMs - moving.startCallEpochMs),
        stopResolvedMs: Math.round(moving.stopResolvedEpochMs - moving.stopCallEpochMs),
        callsAfterStop: moving.callsAfterStop,
        gapsMs: gaps(moving.frames),
        timing: movingRead,
        timestampsGoBack: moving.frames.slice(1).filter((frame, index) => frame.timestamp < (moving.frames[index]?.timestamp ?? 0)).length,
      },
      app: { page: 'moving, text scrolling', count: app.frames.length, framesPerSecond: rate(app.frames, app.startResolvedEpochMs, app.stopCallEpochMs), gapsMs: gaps(app.frames) },
      still: {
        page: 'still, nothing moves',
        count: still.frames.length,
        firstFrameMs: firstStillMs === undefined ? undefined : Math.round(firstStillMs),
        framesAfterTheFirstSecond: stillAfterFirst,
        framesPerSecond: rate(still.frames, still.startResolvedEpochMs, still.stopCallEpochMs),
      },
      restarts,
      restartOffsetDriftMs: offsets.length === 0 ? undefined : Math.round((Math.max(...offsets) - Math.min(...offsets)) * 10) / 10,
      acrossDocuments: { beforeNavigation: beforeGo, afterFirstNavigation: afterFirst, afterSecondNavigation: afterSecond },
    }
  } finally {
    await context.close()
  }
}

/** What a slow frame callback, and a busy process, do to the stream. */
export async function measureSlowReceiver(browser: Browser, site: Site): Promise<Record<string, unknown>> {
  const clock = microsecondsSince(performance.now())
  const { context, page } = await newPage(browser)
  try {
    await page.goto(site.url('/clock'))
    await delay(500)

    // A callback that takes 250 ms before it returns: Playwright acknowledges a frame only when its callback has settled.
    const slow: Arrived[] = []
    let pending = 0
    let mostPending = 0
    const slowStart = epochNow()
    await startScreencast(page, async (frame) => {
      slow.push(arrived(frame, clock))
      pending += 1
      mostPending = Math.max(mostPending, pending)
      await delay(250)
      pending -= 1
    }, FULL_SIZE)
    await delay(8000)
    const slowEnd = epochNow()
    await page.screencast.stop()
    await delay(500)

    // A callback that returns at once, in a process that is busy for 400 ms of every second.
    const busy: Arrived[] = []
    const busyStart = epochNow()
    await startScreencast(page, (frame) => busy.push(arrived(frame, clock)), FULL_SIZE)
    const blocks: number[] = []
    for (let second = 0; second < 8; second++) {
      await delay(600)
      const until = performance.now() + 400
      blocks.push(epochNow())
      while (performance.now() < until) { /* the process is busy */ }
    }
    const busyEnd = epochNow()
    await page.screencast.stop()
    const burst = blocks.map((blockedAt) => busy.filter((frame) => frame.arrivalEpochMs >= blockedAt + 400 && frame.arrivalEpochMs < blockedAt + 405).length)

    return {
      slowCallback: { callbackMs: 250, count: slow.length, framesPerSecond: rate(slow, slowStart, slowEnd), mostCallbacksAtOnce: mostPending, timing: timings(slow) },
      busyProcess: { busyMsOfEachSecond: 400, count: busy.length, framesPerSecond: rate(busy, busyStart, busyEnd), framesInTheFirst5MsAfterEachBusySpell: burst, timing: timings(busy) },
    }
  } finally {
    await context.close()
  }
}
