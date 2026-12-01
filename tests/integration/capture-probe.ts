import type { IntervalHistogram } from 'node:perf_hooks'
import type { CaptureStats, FrameSource } from '../../src/media/capture.ts'
import type { RecordingRecord } from '../../src/protocol/recording.ts'
import { monitorEventLoopDelay } from 'node:perf_hooks'

// A probe of a recording's frames for the capture cases' red runs (the capture question of lane E, 2 December): the
// frames the page's frame source handed on and when, its own counts once stopped, and how long this process's event
// loop was held meanwhile, which is how late Playwright's client could acknowledge a screencast frame. It changes
// nothing the source or the recorder do, and writes only when a case asks it to describe what it saw.

/** What a probe saw of one page's frame source. */
export type CaptureProbe = {
  /** When each frame was handed on, on the recording's clock, in microseconds. */
  readonly handed: number[]
  /** When the source was started, on the same clock. */
  startedUs?: number
  /** The source's own counts, once it was stopped. */
  stats?: CaptureStats
  readonly loop: IntervalHistogram
}

/**
 * Has every frame source the page gives from now on traced: the page keeps its own method, and the probe wraps what it
 * returns. A page with no frame source is left as it is.
 *
 * @example const probe = probeFrames(page, clock)
 */
export function probeFrames(page: object, clock: () => number): CaptureProbe {
  const loop = monitorEventLoopDelay({ resolution: 10 })
  loop.enable()
  const probe: CaptureProbe = { handed: [], loop }
  const own: unknown = Reflect.get(page, 'frameSource')
  if (typeof own !== 'function') return probe
  const traced = (source: FrameSource): FrameSource => ({
    name: source.name,
    identity: source.identity,
    availability: () => source.availability(),
    start: (capture) => {
      probe.startedUs = clock()
      return source.start({ ...capture, deliver: (frame) => {
        probe.handed.push(clock())
        capture.deliver(frame)
      } })
    },
    stop: async (timeoutMs) => {
      const stats = await source.stop(timeoutMs)
      probe.stats = stats
      return stats
    },
  })
  Object.defineProperty(page, 'frameSource', { configurable: true, value: (...args: unknown[]): FrameSource => traced(Reflect.apply(own, page, args)) })
  return probe
}

/**
 * One line of what the probe saw, and of the recording's record when one is given: the frames handed on and when, the
 * source's counts, the recorder's, and the event loop's longest hold.
 *
 * @example t.diagnostic(describeProbe('chromium', probe, openedUs, record))
 */
export function describeProbe(engine: string, probe: CaptureProbe, openedUs: number, record?: RecordingRecord): string {
  const ms = (us: number): number => Math.round(us / 1000)
  const loopMs = { maxMs: Math.round(probe.loop.max / 1e6), p99Ms: Math.round(probe.loop.percentile(99) / 1e6), meanMs: Math.round(probe.loop.mean / 1e6) }
  const seen = {
    startedMs: probe.startedUs === undefined ? undefined : ms(probe.startedUs),
    openedMs: ms(openedUs),
    handed: probe.handed.length,
    handedMs: probe.handed.slice(0, 20).map(ms),
    stats: probe.stats === undefined ? 'not stopped yet' : { mode: probe.stats.mode, delivered: probe.stats.delivered, superseded: probe.stats.superseded, dropped: probe.stats.dropped, problems: probe.stats.problems },
    loop: loopMs,
    record: record === undefined ? undefined : { status: record.status, frames: record.frames, media: record.media, video: record.video, gaps: record.gaps.map((gap) => `${gap.code}: ${gap.message}`).slice(0, 6), captureGaps: record.captureGaps },
  }
  return `${engine} probe: ${JSON.stringify(seen)}`
}
