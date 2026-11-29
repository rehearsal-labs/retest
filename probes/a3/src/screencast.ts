import type { Page } from 'playwright'
import type { Arrived } from './cadence.ts'
import { delay, epochNow } from './clock.ts'
import { VIEWPORT } from './pages.ts'

/** What Playwright's `onFrame` hands over. */
export type PlaywrightFrame = { data: Buffer; timestamp: number; viewportWidth: number; viewportHeight: number }

export const FULL_SIZE = { width: VIEWPORT.width, height: VIEWPORT.height } as const

export type Size = { readonly width: number; readonly height: number }

/** Turns Playwright's frame into the probe's, stamped now on the run's clock. */
export function arrived(frame: PlaywrightFrame, clock: () => number): Arrived {
  return { arrivalUs: clock(), arrivalEpochMs: epochNow(), timestamp: frame.timestamp, bytes: frame.data, viewportWidth: frame.viewportWidth, viewportHeight: frame.viewportHeight }
}

/** Starts the page's screencast with `onFrame`, at `size` when given. */
export async function startScreencast(page: Page, onFrame: (frame: PlaywrightFrame) => unknown, size: Size | undefined): Promise<void> {
  await page.screencast.start(size === undefined ? { onFrame } : { onFrame, size: { width: size.width, height: size.height } })
}

export type Collected = {
  frames: Arrived[]
  startCallEpochMs: number
  startResolvedEpochMs: number
  stopCallEpochMs: number
  stopResolvedEpochMs: number
  /** Calls of the frame callback after `stop()` was called. */
  callsAfterStop: number
}

/** Collects every frame of a screencast that runs for `durationMs`, or until `enough` says so. */
export async function collect(page: Page, options: { clock: () => number; size?: Size; durationMs: number; enough?: (frames: readonly Arrived[]) => boolean }): Promise<Collected> {
  const frames: Arrived[] = []
  let stopping = false
  let callsAfterStop = 0
  const startCallEpochMs = epochNow()
  await startScreencast(page, (frame) => {
    if (stopping) callsAfterStop += 1
    frames.push(arrived(frame, options.clock))
  }, options.size)
  const startResolvedEpochMs = epochNow()
  const endAt = epochNow() + options.durationMs
  while (epochNow() < endAt) {
    await delay(Math.min(250, Math.max(1, endAt - epochNow())))
    if (options.enough?.(frames) === true) break
  }
  stopping = true
  const stopCallEpochMs = epochNow()
  await page.screencast.stop()
  const stopResolvedEpochMs = epochNow()
  await delay(300)
  return { frames, startCallEpochMs, startResolvedEpochMs, stopCallEpochMs, stopResolvedEpochMs, callsAfterStop }
}
