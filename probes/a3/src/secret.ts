import type { Browser, Page } from 'playwright'
import type { Arrived } from './cadence.ts'
import type { Capabilities, TimedFrame } from './ffmpeg.ts'
import { join } from 'node:path'
import { delay, epochNow, microsecondsSince } from './clock.ts'
import { codecPlans } from './codecs.ts'
import { epochOfTick, meanColour, readCode } from './codes.ts'
import { decodeVideo, encode } from './ffmpeg.ts'
import { decodeJpeg } from './jpeg.ts'
import type { Site } from './pages.ts'
import { SECRET_CENTRE, SECRET_CODE } from './pages.ts'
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
 * How a trial withholds. `stop-long`: the stream is stopped, eleven keys are typed and the stretch lasts 200 ms more.
 * `stop-short`: the stream is stopped and one key is typed, so the stop and the start are as close as a stretch allows.
 * `flag-only`: the stream keeps running and the callback drops what comes while the stretch lasts, for contrast.
 * `stop-with-tracing`: as `stop-long`, with Playwright's tracing taking screenshots, a second client of the same stream.
 */
type Variant = 'stop-long' | 'stop-short' | 'flag-only' | 'stop-with-tracing'

type Kept = Arrived & { trial: number; resumeEpochMs: number; clearedEpochMs: number; afterResume: boolean }

type Trial = { trial: number; sawBlue: boolean; sawGreen: boolean; stopResolvedMs?: number; startResolvedMs?: number; firstFrameAfterResumeMs?: number }

async function waitForColour(frames: readonly Arrived[], from: number, colour: Colour, timeoutMs: number): Promise<boolean> {
  const end = epochNow() + timeoutMs
  let checked = from
  while (epochNow() < end) {
    for (; checked < frames.length; checked++) {
      const frame = frames[checked]
      if (frame !== undefined && colourOf(frame.bytes) === colour) return true
    }
    await delay(40)
  }
  return false
}

async function runVariant(page: Page, site: Site, variant: Variant, trials: number): Promise<{ kept: Kept[]; discarded: Arrived[]; trials: Trial[] }> {
  const clock = microsecondsSince(performance.now())
  const kept: Kept[] = []
  const discarded: Arrived[] = []
  const all: Arrived[] = []
  const done: Trial[] = []
  let withheld = false
  let trial = 0
  let resumeEpochMs = 0
  let clearedEpochMs = 0
  let afterResume = false
  const onFrame = (frame: { data: Buffer; timestamp: number; viewportWidth: number; viewportHeight: number }): void => {
    const got = arrived(frame, clock)
    all.push(got)
    if (withheld) discarded.push(got)
    else kept.push({ ...got, trial, resumeEpochMs, clearedEpochMs, afterResume })
  }
  const stops = variant !== 'flag-only'
  if (!stops) await startScreencast(page, onFrame, FULL_SIZE)
  for (trial = 1; trial <= trials; trial++) {
    afterResume = false
    await page.goto(site.url('/secret'))
    const mark = all.length
    if (stops) await startScreencast(page, onFrame, FULL_SIZE)
    const sawBlue = await waitForColour(all, mark, 'blue', 5000)
    withheld = true
    const record: Trial = { trial, sawBlue, sawGreen: false }
    if (stops) {
      const stopCall = epochNow()
      await page.screencast.stop()
      record.stopResolvedMs = Math.round(epochNow() - stopCall)
    }
    const entry = page.locator('#entry')
    if (variant === 'stop-short') await entry.press('x')
    else {
      await entry.pressSequentially('CANARY-93f1', { delay: 15 })
      await delay(200)
    }
    await page.keyboard.press('Escape')
    clearedEpochMs = epochNow()
    const resumeMark = all.length
    resumeEpochMs = epochNow()
    afterResume = true
    withheld = false
    if (stops) {
      await startScreencast(page, onFrame, FULL_SIZE)
      record.startResolvedMs = Math.round(epochNow() - resumeEpochMs)
    }
    record.sawGreen = await waitForColour(all, resumeMark, 'green', 4000)
    const first = all[resumeMark]
    if (first !== undefined) record.firstFrameAfterResumeMs = Math.round(first.arrivalEpochMs - resumeEpochMs)
    await delay(150)
    if (stops) await page.screencast.stop()
    done.push(record)
  }
  if (!stops) await page.screencast.stop()
  return { kept, discarded, trials: done }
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

/**
 * The pause around a secret, by the canary-colour method of tests/integration/recording-pixels.test.ts: blue before the
 * secret, red while it is typed, green once the field is empty. No red frame may be kept or encoded.
 */
export async function measureSecretPause(browser: Browser, site: Site, options: { capabilities: Capabilities; workFolder: string }): Promise<Record<string, unknown>> {
  const variants: { variant: Variant; trials: number }[] = [
    { variant: 'stop-long', trials: 15 },
    { variant: 'stop-short', trials: 25 },
    { variant: 'flag-only', trials: 10 },
    { variant: 'stop-with-tracing', trials: 8 },
  ]
  const results: Record<string, unknown> = {}
  for (const { variant, trials } of variants) {
    const { context, page } = await newPage(browser)
    try {
      if (variant === 'stop-with-tracing') await context.tracing.start({ screenshots: true, snapshots: false })
      const ran = await runVariant(page, site, variant, trials)
      if (variant === 'stop-with-tracing') await context.tracing.stop()
      const after = ran.kept.filter((frame) => frame.afterResume)
      const redAfter = after.filter((frame) => colourOf(frame.bytes) === 'red')
      const redDiscarded = ran.discarded.filter((frame) => colourOf(frame.bytes) === 'red').length
      const stampBeforeResume = (frame: Kept): boolean => frame.timestamp < frame.resumeEpochMs
      results[variant] = {
        trials: ran.trials.length,
        trialsThatSawBlue: ran.trials.filter((each) => each.sawBlue).length,
        trialsThatSawGreen: ran.trials.filter((each) => each.sawGreen).length,
        keptFrames: ran.kept.length,
        keptAfterResume: after.length,
        redKeptAfterResume: redAfter.length,
        discardedWhileWithheld: ran.discarded.length,
        redDiscardedWhileWithheld: redDiscarded,
        redAfterResume: redAfter.slice(0, 12).map((frame) => ({
          trial: frame.trial,
          arrivedAfterResumeMs: Math.round(frame.arrivalEpochMs - frame.resumeEpochMs),
          stampBeforeResumeMs: Math.round(frame.resumeEpochMs - frame.timestamp),
          drawnAgeMs: drawnAge(frame),
        })),
        stampGuard: {
          redItWouldDrop: redAfter.filter(stampBeforeResume).length,
          otherItWouldDrop: after.filter((frame) => stampBeforeResume(frame) && colourOf(frame.bytes) !== 'red').length,
        },
        stopResolvedMs: ran.trials.flatMap((each) => each.stopResolvedMs ?? []),
        startResolvedMs: ran.trials.flatMap((each) => each.startResolvedMs ?? []),
        firstFrameAfterResumeMs: ran.trials.flatMap((each) => each.firstFrameAfterResumeMs ?? []),
        video: await videoColours({ capabilities: options.capabilities, frames: ran.kept, output: join(options.workFolder, `secret-${variant}`) }),
      }
    } catch (error) {
      results[variant] = { error: error instanceof Error ? error.stack ?? error.message : String(error) }
    } finally {
      await context.close()
    }
  }
  return results
}
