import type { CaptureStats, FrameSource } from '../../src/media/capture.ts'
import type { RecordingRecord } from '../../src/protocol/recording.ts'
import { availableParallelism, loadavg } from 'node:os'
import { monitorEventLoopDelay } from 'node:perf_hooks'

// A probe of a recording's frames for the capture cases (the capture question of lane E, 2 December): the frames the
// page's frame source handed on and when, its own counts once stopped, and how long this process's event loop was held
// meanwhile, which is how late Playwright's client could acknowledge a screencast frame. It changes nothing the source
// or the recorder do. A red case asks it to describe what it saw, and the queue case counts the frames of its stall.

/** What a probe saw of one page's frame source. */
export type CaptureProbe = {
  /** When each frame was handed on, on the recording's clock, in microseconds. */
  readonly handed: number[]
  /** When the source was started, on the same clock. */
  startedUs?: number
  /** The source's own counts, once it was stopped: the latest source's, since a stretch's end opens a new one. */
  stats?: CaptureStats
  /** The pictures the stream's floor took, over every source of the page. */
  pictures: number
  readonly loop: ReturnType<typeof monitorEventLoopDelay>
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
  const probe: CaptureProbe = { handed: [], loop, pictures: 0 }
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
      probe.pictures += stats.pictures ?? 0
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
    floorPictures: probe.pictures,
    handedMs: probe.handed.slice(0, 20).map(ms),
    stats: probe.stats === undefined ? 'not stopped yet' : { mode: probe.stats.mode, delivered: probe.stats.delivered, superseded: probe.stats.superseded, dropped: probe.stats.dropped, pictures: probe.stats.pictures ?? 0, problems: probe.stats.problems },
    loop: loopMs,
    record: record === undefined ? undefined : { status: record.status, frames: record.frames, media: record.media, video: record.video, gaps: record.gaps.map((gap) => `${gap.code}: ${gap.message}`).slice(0, 6), captureGaps: record.captureGaps },
  }
  return `${engine} probe: ${JSON.stringify(seen)}`
}

/**
 * How many frames the source handed on from `fromUs` to `toUs`, on the recording's clock.
 *
 * @example framesBetween(probe, stalledUs, clock()) // 14
 */
export function framesBetween(probe: CaptureProbe, fromUs: number, toUs: number): number {
  return probe.handed.filter((at) => at >= fromUs && at <= toUs).length
}

/** A stall of the encoder as the queue case made it: from and to on the recording's clock, and when by the wall clock. */
export type EncoderStall = { readonly fromUs: number; readonly toUs: number; readonly startedAt: Date }

/** How long the queue case stalled its encoder until 2 December 2026, a fixed time; kept to say what it would have seen. */
export const fixedStallMs = 2500

/**
 * One line of what a stall of the encoder saw: when it began and the machine's load then, the frames handed on in it
 * and in its first `fixedStallMs`, the source's counts of Chrome's frames, the recorder's counts, and the event loop's
 * longest hold.
 *
 * @example t.diagnostic(describeStall(probe, stall, recording))
 */
export function describeStall(probe: CaptureProbe, stall: EncoderStall, record: RecordingRecord): string {
  const [load = 0] = loadavg()
  const stats = probe.stats
  const seen = {
    startedAt: stall.startedAt.toISOString(),
    load: `${load.toFixed(1)} on ${availableParallelism()} cores`,
    stallMs: Math.round((stall.toUs - stall.fromUs) / 1000),
    handedInStall: framesBetween(probe, stall.fromUs, stall.toUs),
    handedInFirst: framesBetween(probe, stall.fromUs, Math.min(stall.toUs, stall.fromUs + fixedStallMs * 1000)),
    source: stats === undefined ? 'not stopped yet' : { delivered: stats.delivered, superseded: stats.superseded, dropped: stats.dropped, spanMs: stats.startedAtUs === undefined || stats.stoppedAtUs === undefined ? undefined : Math.round((stats.stoppedAtUs - stats.startedAtUs) / 1000) },
    recorder: record.media === undefined ? undefined : { received: record.media.received, shown: record.media.shown, superseded: record.media.superseded, dropped: record.media.dropped },
    loopMaxMs: Math.round(probe.loop.max / 1e6),
  }
  return `queue stall: ${JSON.stringify(seen)}`
}
