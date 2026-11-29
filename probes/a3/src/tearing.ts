import type { Browser, Page } from 'playwright'
import type { Arrived } from './cadence.ts'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { delay, epochNow, microsecondsSince } from './clock.ts'
import { epochOfTick, readCode, ticksBetween, TICK_COUNT, TICK_MS } from './codes.ts'
import { decodeJpeg } from './jpeg.ts'
import type { Site } from './pages.ts'
import { CLOCK_BLOCKS, VIEWPORT } from './pages.ts'
import { collect, FULL_SIZE } from './screencast.ts'
import { spread } from './stats.ts'
import { newPage } from './stream.ts'

/** A picture older than this, of a page that repaints every frame, is stale. */
const STALE_MS = 500

type Taken = Arrived & { requestedEpochMs?: number }

/**
 * Reads every picture of the clock page. The page paints the same tick into nine blocks in one frame, so a picture
 * whose blocks disagree mixes two paints (torn), one with a block that is neither black nor white is unreadable, and
 * one whose tick is behind the picture before it, or far behind its arrival, is stale. The tick wraps every 40.96 s, so
 * an age is read as the one nearest its arrival: a picture 27 s old reads as 14 s in the future.
 */
function judge(frames: readonly Taken[], keep: (name: string, bytes: Buffer) => string | undefined): Record<string, unknown> {
  let unreadable = 0
  let torn = 0
  let backwards = 0
  let stale = 0
  let future = 0
  let repeated = 0
  let previous: number | undefined
  const ages: number[] = []
  const spans: number[] = []
  const bad: Record<string, unknown>[] = []
  const note = (kind: string, index: number, frame: Taken, centre: number | undefined): void => {
    const file = keep(`${kind}-${index}`, frame.bytes)
    if (bad.length >= 24) return
    const drawn = centre === undefined ? undefined : epochOfTick(centre, frame.arrivalEpochMs)
    bad.push({
      kind,
      index,
      ...(file === undefined ? {} : { file }),
      ...(drawn === undefined ? {} : { ageMs: Math.round(frame.arrivalEpochMs - drawn), ageIfWrappedMs: Math.round(frame.arrivalEpochMs - drawn + (drawn > frame.arrivalEpochMs ? TICK_COUNT * TICK_MS : 0)) }),
      arrivalMinusStampMs: Math.round(frame.arrivalEpochMs - frame.timestamp),
      ...(frame.requestedEpochMs === undefined ? {} : { tookMs: Math.round(frame.arrivalEpochMs - frame.requestedEpochMs) }),
      gapBeforeMs: index === 0 ? undefined : Math.round(frame.arrivalEpochMs - (frames[index - 1]?.arrivalEpochMs ?? frame.arrivalEpochMs)),
    })
  }
  frames.forEach((frame, index) => {
    const image = decodeJpeg(frame.bytes)
    const readings = CLOCK_BLOCKS.map((area) => readCode(image, area))
    const ticks = readings.flatMap((reading) => reading.ok ? [reading.tick] : [])
    if (ticks.length !== readings.length) {
      unreadable += 1
      note('unreadable', index, frame, ticks[0])
      return
    }
    const centre = ticks[4] ?? 0
    const span = Math.max(...ticks.map((tick) => Math.abs(ticksBetween(centre, tick))))
    spans.push(span)
    if (span > 0) {
      torn += 1
      note('torn', index, frame, centre)
    }
    const age = frame.arrivalEpochMs - epochOfTick(centre, frame.arrivalEpochMs)
    ages.push(age)
    if (age > STALE_MS) {
      stale += 1
      note('stale', index, frame, centre)
    }
    // More than a second in the future is a picture from more than 39 s before, read across the wrap.
    if (age < -1000) {
      future += 1
      note('wrapped', index, frame, centre)
    }
    if (previous !== undefined) {
      const step = ticksBetween(previous, centre)
      if (step < 0) {
        backwards += 1
        note('backwards', index, frame, centre)
      }
      if (step === 0) repeated += 1
    }
    previous = centre
  })
  return { unreadable, torn, backwards, staleOverMs: STALE_MS, stale, wrapped: future, bad: torn + backwards + stale + future + unreadable, repeatedPicture: repeated, tornSpanTicks: spread(spans.filter((span) => span > 0)), tickMs: TICK_MS, ageMs: spread(ages), badFrames: bad }
}

/** `page.screenshot()` back to back, as a screenshot loop would ask for pictures. */
async function screenshots(page: Page, target: number, maxMs: number): Promise<{ frames: Taken[]; seconds: number }> {
  const clock = microsecondsSince(performance.now())
  const frames: Taken[] = []
  const started = epochNow()
  while (frames.length < target && epochNow() - started < maxMs) {
    const requestedEpochMs = epochNow()
    const bytes = await page.screenshot({ type: 'jpeg', quality: 90 })
    frames.push({ arrivalUs: clock(), arrivalEpochMs: epochNow(), timestamp: requestedEpochMs, requestedEpochMs, bytes, viewportWidth: VIEWPORT.width, viewportHeight: VIEWPORT.height })
  }
  return { frames, seconds: (epochNow() - started) / 1000 }
}

/** Whole frames from Playwright's stream, and from a loop of its screenshots for contrast. */
export async function measureTearing(browser: Browser, site: Site, options: { outFolder: string; target: number; maxMs: number; loopTarget: number; loopMaxMs: number }): Promise<Record<string, unknown>> {
  const clock = microsecondsSince(performance.now())
  let samples = 0
  const keep = (name: string, bytes: Buffer): string | undefined => {
    if (samples >= 10) return undefined
    samples += 1
    const file = `${name}.jpg`
    writeFileSync(join(options.outFolder, file), bytes)
    return file
  }
  const { context, page } = await newPage(browser)
  try {
    await page.goto(site.url('/clock'))
    await delay(500)
    const got = await collect(page, { clock, size: FULL_SIZE, durationMs: options.maxMs, enough: (frames) => frames.length >= options.target })
    const seconds = (got.stopCallEpochMs - got.startResolvedEpochMs) / 1000
    const stream = { frames: got.frames.length, seconds: Math.round(seconds * 10) / 10, framesPerSecond: Math.round((got.frames.length / Math.max(0.001, seconds)) * 10) / 10, ...judge(got.frames, (name, bytes) => keep(`stream-${name}`, bytes)) }
    const loop = await screenshots(page, options.loopTarget, options.loopMaxMs)
    const took = spread(loop.frames.map((frame) => frame.arrivalEpochMs - (frame.requestedEpochMs ?? frame.arrivalEpochMs)))
    const screenshotLoop = { frames: loop.frames.length, seconds: Math.round(loop.seconds * 10) / 10, framesPerSecond: Math.round((loop.frames.length / Math.max(0.001, loop.seconds)) * 10) / 10, tookMs: took, ...judge(loop.frames, (name, bytes) => keep(`loop-${name}`, bytes)) }
    return { stream, screenshotLoop }
  } finally {
    await context.close()
  }
}
