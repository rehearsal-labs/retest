import type { Browser, CDPSession, Page } from 'playwright'
import type { Arrived } from './cadence.ts'
import type { Capabilities, TimedFrame } from './ffmpeg.ts'
import { join } from 'node:path'
import { delay, epochNow, microsecondsSince } from './clock.ts'
import { codecPlans } from './codecs.ts'
import { epochOfTick, meanColour, readCode } from './codes.ts'
import { decodeVideo, encode } from './ffmpeg.ts'
import { decodeJpeg } from './jpeg.ts'
import type { Site } from './pages.ts'
import { SECRET_CENTRE, SECRET_CODE, VIEWPORT } from './pages.ts'
import type { PlaywrightFrame } from './screencast.ts'
import { arrived, FULL_SIZE, startScreencast } from './screencast.ts'
import { newPage } from './stream.ts'

type Colour = 'red' | 'green' | 'blue' | 'other'

function colourOf(bytes: Buffer): Colour {
  const [red, green, blue] = meanColour(decodeJpeg(bytes), SECRET_CENTRE)
  if (red > green + blue + 80) return 'red'
  if (green > red + blue + 80) return 'green'
  if (blue > red + green + 80) return 'blue'
  return 'other'
}

/**
 * How a trial captures and withholds.
 * - `stop-long`: Playwright's stream stops, eleven keys are typed, the stretch lasts 200 ms more, the stream starts again
 *   as soon as the field is empty.
 * - `stop-short`: as `stop-long` with one key, so the stop and the start are as close as a stretch allows.
 * - `settle-screenshot`: as `stop-long`, and a screenshot is taken and thrown away before the stream starts again.
 * - `settle-100`, `settle-300`: as `stop-long`, waiting 100 or 300 ms before the stream starts again.
 * - `loop-screenshots`: no stream; `page.screenshot()` asked at most ten times a second, none asked while withheld, and a
 *   picture whose request-to-arrival window touches the stretch is withheld, as Retest's screenshot loops do.
 * - `cdp-stop-long`: Chromium only, Retest's way today: Chrome's own screencast on a session of its own, every frame
 *   acknowledged, the stop confirmed by Chrome before the start.
 * - `flag-only`: the stream keeps running and the callback drops what comes while the stretch lasts.
 * - `stop-with-tracing`: as `stop-long`, with Playwright's tracing taking screenshots, a second client of the stream.
 */
export type Variant = 'stop-long' | 'stop-short' | 'settle-screenshot' | 'settle-100' | 'settle-300' | 'loop-screenshots' | 'cdp-stop-long' | 'flag-only' | 'stop-with-tracing'

type Phase = 'before' | 'withheld' | 'after'

type Got = Arrived & { trial: number; phase: Phase; afterIndex: number; resumeEpochMs: number; requestedEpochMs?: number }

type Trial = { trial: number; sawBlue: boolean; sawGreen: boolean; stopResolvedMs?: number; startResolvedMs?: number; firstFrameAfterResumeMs?: number }

type Source = { start(): Promise<void>; stop(): Promise<void>; close(): Promise<void> }

async function waitForColour(frames: readonly Got[], from: number, phase: Phase, colour: Colour, timeoutMs: number): Promise<boolean> {
  const end = epochNow() + timeoutMs
  let checked = from
  while (epochNow() < end) {
    for (; checked < frames.length; checked++) {
      const frame = frames[checked]
      if (frame !== undefined && frame.phase === phase && colourOf(frame.bytes) === colour) return true
    }
    await delay(40)
  }
  return false
}

const settleOf: Partial<Record<Variant, 'screenshot' | number>> = { 'settle-screenshot': 'screenshot', 'settle-100': 100, 'settle-300': 300 }

async function runVariant(page: Page, site: Site, variant: Variant, trials: number): Promise<{ frames: Got[]; trials: Trial[] }> {
  const clock = microsecondsSince(performance.now())
  const frames: Got[] = []
  const done: Trial[] = []
  let withheld = false
  let trial = 0
  let openEpochMs: number | undefined
  let resumeEpochMs = Number.POSITIVE_INFINITY
  let afterResume = false
  let afterIndex = 0
  const push = (got: Arrived, requestedEpochMs?: number): void => {
    let phase: Phase
    if (requestedEpochMs === undefined) phase = withheld ? 'withheld' : afterResume ? 'after' : 'before'
    else if (requestedEpochMs >= resumeEpochMs) phase = 'after'
    else phase = openEpochMs !== undefined && got.arrivalEpochMs >= openEpochMs ? 'withheld' : 'before'
    frames.push({ ...got, trial, phase, afterIndex: phase === 'after' ? afterIndex++ : -1, resumeEpochMs, ...(requestedEpochMs === undefined ? {} : { requestedEpochMs }) })
  }
  const onFrame = (frame: PlaywrightFrame): void => push(arrived(frame, clock))
  const source = await sourceFor(page, variant, clock, push, onFrame)
  const stops = variant !== 'flag-only'
  if (!stops) await source.start()
  try {
    for (trial = 1; trial <= trials; trial++) {
      afterResume = false
      afterIndex = 0
      openEpochMs = undefined
      resumeEpochMs = Number.POSITIVE_INFINITY
      await page.goto(site.url('/secret'))
      const mark = frames.length
      if (stops) await source.start()
      const sawBlue = await waitForColour(frames, mark, 'before', 'blue', 5000)
      withheld = true
      openEpochMs = epochNow()
      const record: Trial = { trial, sawBlue, sawGreen: false }
      if (stops) {
        const stopCall = epochNow()
        await source.stop()
        record.stopResolvedMs = Math.round(epochNow() - stopCall)
      }
      const entry = page.locator('#entry')
      if (variant === 'stop-short') await entry.press('x')
      else {
        await entry.pressSequentially('CANARY-93f1', { delay: 15 })
        await delay(200)
      }
      await page.keyboard.press('Escape')
      const settle = settleOf[variant]
      if (settle === 'screenshot') await page.screenshot({ type: 'jpeg', quality: 90 })
      else if (settle !== undefined) await delay(settle)
      const resumeMark = frames.length
      resumeEpochMs = epochNow()
      afterResume = true
      withheld = false
      if (stops) {
        await source.start()
        record.startResolvedMs = Math.round(epochNow() - resumeEpochMs)
      }
      record.sawGreen = await waitForColour(frames, resumeMark, 'after', 'green', 4000)
      const first = frames.slice(resumeMark).find((frame) => frame.phase === 'after')
      if (first !== undefined) record.firstFrameAfterResumeMs = Math.round(first.arrivalEpochMs - resumeEpochMs)
      await delay(150)
      if (stops) await source.stop()
      done.push(record)
    }
  } finally {
    if (!stops) await source.stop()
    await source.close()
  }
  return { frames, trials: done }
}

async function sourceFor(page: Page, variant: Variant, clock: () => number, push: (got: Arrived, requestedEpochMs?: number) => void, onFrame: (frame: PlaywrightFrame) => void): Promise<Source> {
  if (variant === 'cdp-stop-long') return cdpSource(await page.context().newCDPSession(page), onFrame)
  if (variant === 'loop-screenshots') return loopSource(page, clock, push)
  return {
    start: () => startScreencast(page, onFrame, FULL_SIZE),
    stop: () => page.screencast.stop(),
    close: async () => undefined,
  }
}

/** Chrome's screencast on a session of the probe's own, as Retest's Chromium driver runs it today. */
function cdpSource(session: CDPSession, onFrame: (frame: PlaywrightFrame) => void): Source {
  session.on('Page.screencastFrame', (event) => {
    session.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined)
    onFrame({ data: Buffer.from(event.data, 'base64'), timestamp: (event.metadata.timestamp ?? 0) * 1000, viewportWidth: event.metadata.deviceWidth, viewportHeight: event.metadata.deviceHeight })
  })
  return {
    start: async () => { await session.send('Page.startScreencast', { format: 'jpeg', quality: 90, maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height }) },
    stop: async () => { await session.send('Page.stopScreencast') },
    close: () => session.detach(),
  }
}

/** `page.screenshot()` at most ten times a second, never asked while stopped. */
function loopSource(page: Page, clock: () => number, push: (got: Arrived, requestedEpochMs?: number) => void): Source {
  let running = false
  let closed = false
  const loop = (async () => {
    while (!closed) {
      if (!running) {
        await delay(10)
        continue
      }
      const requestedEpochMs = epochNow()
      try {
        const bytes = await page.screenshot({ type: 'jpeg', quality: 90 })
        push({ arrivalUs: clock(), arrivalEpochMs: epochNow(), timestamp: requestedEpochMs, bytes, viewportWidth: VIEWPORT.width, viewportHeight: VIEWPORT.height }, requestedEpochMs)
      } catch { /* a page between documents answers no screenshot */ }
      await delay(Math.max(0, 100 - (epochNow() - requestedEpochMs)))
    }
  })()
  return {
    start: async () => { running = true },
    stop: async () => { running = false },
    close: async () => {
      closed = true
      await loop
    },
  }
}

/** Every kept frame on its own tick of a 10 fps video, so none is superseded and each can be looked at in the video. */
function everyFrame(frames: readonly Arrived[]): TimedFrame[] {
  return frames.map((frame, index) => ({ timestampMs: index * 100, bytes: frame.bytes }))
}

async function videoColours(options: { capabilities: Capabilities; frames: readonly Arrived[]; output: string }): Promise<Record<string, unknown>> {
  const plan = codecPlans(options.capabilities, FULL_SIZE, 10).find((candidate) => candidate.inBuild)
  if (plan === undefined) return { problem: 'no codec in the build' }
  const encoded = await encode({ ffmpeg: options.capabilities.path, frames: everyFrame(options.frames), codecArgs: plan.args, output: `${options.output}.${plan.extension}` })
  if (!encoded.ok) return { codec: plan.codec, encoded }
  const video = await decodeVideo({ file: encoded.output, width: 64, height: 36 })
  const colours = { red: 0, green: 0, blue: 0, other: 0 }
  for (const frame of video.frames) {
    const [red, green, blue] = meanColour(frame, SECRET_CENTRE)
    if (red > green + blue + 80) colours.red += 1
    else if (green > red + blue + 80) colours.green += 1
    else if (blue > red + green + 80) colours.blue += 1
    else colours.other += 1
  }
  return { codec: plan.codec, inputFrames: options.frames.length, videoFrames: video.frames.length, colours, bytes: encoded.bytes, ...(video.problem === undefined ? {} : { problem: video.problem }) }
}

function drawnAge(frame: Arrived): number | undefined {
  const reading = readCode(decodeJpeg(frame.bytes), SECRET_CODE)
  return reading.ok ? Math.round(frame.arrivalEpochMs - epochOfTick(reading.tick, frame.arrivalEpochMs)) : undefined
}

const defaultVariants: { variant: Variant; trials: number }[] = [
  { variant: 'stop-long', trials: 20 },
  { variant: 'stop-short', trials: 25 },
  { variant: 'settle-screenshot', trials: 25 },
  { variant: 'settle-100', trials: 25 },
  { variant: 'settle-300', trials: 20 },
  { variant: 'loop-screenshots', trials: 20 },
  { variant: 'cdp-stop-long', trials: 20 },
]

/**
 * The pause around a secret, by the canary-colour method of tests/integration/recording-pixels.test.ts: blue before the
 * secret, red while it is typed, green once the field is empty. No red frame may be kept after the stretch, or be in the
 * video.
 */
export async function measureSecretPause(browser: Browser, site: Site, options: { capabilities: Capabilities; workFolder: string; engine: string; variants?: readonly Variant[] }): Promise<Record<string, unknown>> {
  const chosen = defaultVariants.filter(({ variant }) => (options.variants === undefined || options.variants.includes(variant)) && (variant !== 'cdp-stop-long' || options.engine === 'chromium'))
  const results: Record<string, unknown> = {}
  for (const { variant, trials } of chosen) {
    const { context, page } = await newPage(browser)
    try {
      if (variant === 'stop-with-tracing') await context.tracing.start({ screenshots: true, snapshots: false })
      const ran = await runVariant(page, site, variant, trials)
      if (variant === 'stop-with-tracing') await context.tracing.stop()
      const after = ran.frames.filter((frame) => frame.phase === 'after')
      const redAfter = after.filter((frame) => colourOf(frame.bytes) === 'red')
      const withheldFrames = ran.frames.filter((frame) => frame.phase === 'withheld')
      const kept = ran.frames.filter((frame) => frame.phase !== 'withheld')
      results[variant] = {
        trials: ran.trials.length,
        trialsThatSawBlue: ran.trials.filter((each) => each.sawBlue).length,
        trialsThatSawGreen: ran.trials.filter((each) => each.sawGreen).length,
        keptFrames: kept.length,
        keptAfterResume: after.length,
        redKeptAfterResume: redAfter.length,
        trialsWithRedAfterResume: new Set(redAfter.map((frame) => frame.trial)).size,
        redByPlaceAfterResume: Object.fromEntries([...new Set(redAfter.map((frame) => frame.afterIndex))].sort((left, right) => left - right).map((index) => [String(index), redAfter.filter((frame) => frame.afterIndex === index).length])),
        withheldFrames: withheldFrames.length,
        redWithheld: withheldFrames.filter((frame) => colourOf(frame.bytes) === 'red').length,
        redAfterResume: redAfter.slice(0, 12).map((frame) => ({
          trial: frame.trial,
          placeAfterResume: frame.afterIndex,
          arrivedAfterResumeMs: Math.round(frame.arrivalEpochMs - frame.resumeEpochMs),
          stampAfterResumeMs: Math.round(frame.timestamp - frame.resumeEpochMs),
          drawnAgeMs: drawnAge(frame),
        })),
        stopResolvedMs: ran.trials.flatMap((each) => each.stopResolvedMs ?? []),
        startResolvedMs: ran.trials.flatMap((each) => each.startResolvedMs ?? []),
        firstFrameAfterResumeMs: ran.trials.flatMap((each) => each.firstFrameAfterResumeMs ?? []),
        video: await videoColours({ capabilities: options.capabilities, frames: kept, output: join(options.workFolder, `secret-${variant}`) }),
      }
    } catch (error) {
      results[variant] = { error: error instanceof Error ? error.stack ?? error.message : String(error) }
    } finally {
      await context.close()
    }
  }
  return results
}
