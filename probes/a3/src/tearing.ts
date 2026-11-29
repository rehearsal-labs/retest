import type { Browser } from 'playwright'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { delay, microsecondsSince } from './clock.ts'
import { epochOfTick, readCode, ticksBetween, TICK_MS } from './codes.ts'
import { decodeJpeg } from './jpeg.ts'
import type { Site } from './pages.ts'
import { CLOCK_BLOCKS } from './pages.ts'
import { collect, FULL_SIZE } from './screencast.ts'
import { spread } from './stats.ts'
import { newPage } from './stream.ts'

/** A picture older than this, of a page that repaints every frame, is stale. */
const STALE_MS = 500

/**
 * Whole frames: the clock page paints the same tick into nine blocks in one frame, so a picture whose blocks disagree
 * mixes two paints (torn), and one whose tick is behind the frame before it, or far behind its arrival, is stale.
 */
export async function measureTearing(browser: Browser, site: Site, options: { outFolder: string; target: number; maxMs: number }): Promise<Record<string, unknown>> {
  const clock = microsecondsSince(performance.now())
  const { context, page } = await newPage(browser)
  try {
    await page.goto(site.url('/clock'))
    await delay(500)
    const got = await collect(page, { clock, size: FULL_SIZE, durationMs: options.maxMs, enough: (frames) => frames.length >= options.target })
    let unreadable = 0
    let torn = 0
    let backwards = 0
    let stale = 0
    let repeated = 0
    let previous: number | undefined
    const ages: number[] = []
    const spans: number[] = []
    const samples: string[] = []
    const keep = (name: string, bytes: Buffer): void => {
      if (samples.length >= 8) return
      const file = `${name}.jpg`
      writeFileSync(join(options.outFolder, file), bytes)
      samples.push(file)
    }
    got.frames.forEach((frame, index) => {
      const image = decodeJpeg(frame.bytes)
      const readings = CLOCK_BLOCKS.map((area) => readCode(image, area))
      const ticks = readings.flatMap((reading) => reading.ok ? [reading.tick] : [])
      if (ticks.length !== readings.length) {
        unreadable += 1
        keep(`unreadable-${index}`, frame.bytes)
        return
      }
      const centre = ticks[4] ?? 0
      const span = Math.max(...ticks.map((tick) => Math.abs(ticksBetween(centre, tick))))
      spans.push(span)
      if (span > 0) {
        torn += 1
        keep(`torn-${index}`, frame.bytes)
      }
      const age = frame.arrivalEpochMs - epochOfTick(centre, frame.arrivalEpochMs)
      ages.push(age)
      if (age > STALE_MS) {
        stale += 1
        keep(`stale-${index}`, frame.bytes)
      }
      if (previous !== undefined) {
        const step = ticksBetween(previous, centre)
        if (step < 0) {
          backwards += 1
          keep(`backwards-${index}`, frame.bytes)
        }
        if (step === 0) repeated += 1
      }
      previous = centre
    })
    const seconds = (got.stopCallEpochMs - got.startResolvedEpochMs) / 1000
    return {
      frames: got.frames.length,
      seconds: Math.round(seconds * 10) / 10,
      framesPerSecond: Math.round((got.frames.length / Math.max(0.001, seconds)) * 10) / 10,
      unreadable,
      torn,
      backwards,
      staleOverMs: STALE_MS,
      stale,
      bad: torn + backwards + stale,
      repeatedPicture: repeated,
      tornSpanTicks: spread(spans.filter((span) => span > 0)),
      tickMs: TICK_MS,
      ageMs: spread(ages),
      samples,
    }
  } finally {
    await context.close()
  }
}
