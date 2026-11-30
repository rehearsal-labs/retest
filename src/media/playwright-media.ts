import type { LoadedTarget } from '../config/loaded.ts'
import type { MediaExit } from './client.ts'
import type { EncoderProbe, Ended, FrameSequence, FrameSequenceRequest, Hello, LeftoverFile, Leftovers, Released, StartRecording } from './protocol.ts'
import type { ProcessExit } from '../shared/process-exit.ts'
import { lstatSync, unlinkSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { errorMessage } from '../protocol/failures.ts'
import { playwrightRecorderProfile } from './build-identity.ts'
import { MEDIA_PROTOCOL_VERSION } from './protocol.ts'
import { findPlaywrightFfmpeg, probeFfmpeg } from './playwright-ffmpeg.ts'
import { PlaywrightRecording } from './playwright-recording.ts'

// The recorder a run uses on the Playwright driver (RETEST_DRIVER=playwright), in Retest's own process over Playwright's
// own ffmpeg (decision D37 of the round). It answers what the run asks of its media process, as `retest-media` does:
// its greeting and encoder probe, recordings, the kept frames of an interval, their release, what killed runs left, and
// its close. It starts no program of its own: each recording starts one ffmpeg, which ends with it. With the switch
// unset, a run never reaches this file and records through `retest-media` as before.

/** Where the recorder's ffmpeg is: Playwright's own, named as a media location is. */
export type PlaywrightMediaLocation = { readonly executable: string; readonly ffmpeg?: string }

// How long one look at Playwright's ffmpeg may take while the recorder starts.
const probeTimeoutMs = 10_000

/** The recorder a run records with: the one in Retest's own process over Playwright's ffmpeg, or `retest-media`. */
export type RunRecorder = 'playwright' | 'retest-media'

/**
 * Which recorder a run records with. On the Playwright driver a run records in Retest's own process, unless an app it
 * records has a native target: a phone's or a Mac app's frames are PNG, which Playwright's ffmpeg cannot decode, so such
 * a run keeps `retest-media`, which records the web frames of the Playwright driver too. On Retest's own drivers it is
 * always `retest-media`. Phase E of the round decides the recorder for native targets.
 *
 * @example runRecorder({ driver: 'playwright', targets: [{ name: 'iphone', platform: 'ios-simulator', appPath, device, runtime }] }) // 'retest-media'
 */
export function runRecorder(options: { readonly driver: 'retest' | 'playwright' | undefined; readonly targets: Iterable<LoadedTarget> }): RunRecorder {
  if (options.driver !== 'playwright') return 'retest-media'
  for (const target of options.targets) if ('platform' in target) return 'retest-media'
  return 'playwright'
}

/**
 * Finds Playwright's ffmpeg for a run that records on the Playwright driver. A media binary or ffmpeg the run was given
 * is for `retest-media` and is not used. Answers with the location, or why there is none, in words a report shows.
 *
 * @example await discoverPlaywrightMedia(undefined, process.env, 5000) // { executable: '/home/node/.cache/ms-playwright/ffmpeg-1013/ffmpeg-linux', ffmpeg: … }
 */
export function discoverPlaywrightMedia(_given: PlaywrightMediaLocation | undefined, env: Readonly<Record<string, string | undefined>>, _timeoutMs: number, _signal?: AbortSignal): Promise<PlaywrightMediaLocation | string> {
  const found = findPlaywrightFfmpeg(env)
  return Promise.resolve(found.ok ? { executable: found.path, ffmpeg: found.path } : `Recording on the Playwright driver uses Playwright's own ffmpeg, and it is not there: ${found.message}`)
}

/**
 * Starts the recorder over the ffmpeg at `location` and asks it what it can do, within `timeoutMs`.
 *
 * @example const media = await startPlaywrightMedia({ executable: ffmpeg }, 5000)
 */
export async function startPlaywrightMedia(location: PlaywrightMediaLocation, timeoutMs: number, _env?: Readonly<Record<string, string | undefined>>, signal?: AbortSignal): Promise<PlaywrightMedia> {
  if (signal?.aborted === true) throw new Error('Media startup was cancelled before it began.')
  const ffmpeg = location.ffmpeg ?? location.executable
  const started = performance.now()
  const probed = await probeFfmpeg(ffmpeg, Math.min(timeoutMs, probeTimeoutMs))
  const probeMs = Math.round(performance.now() - started)
  const encoder: EncoderProbe = probed.ok
    ? { state: 'ready', version: probed.version, codec: 'vp9', container: 'webm', encoder: 'libvpx-vp9', encodedInput: ['jpeg'], probeMs }
    : probed.missing !== undefined
      ? { state: 'unavailable', version: probed.version ?? '', missing: probed.missing, message: probed.message, probeMs }
      : { state: 'failed', message: probed.message, probeMs }
  return new PlaywrightMedia(ffmpeg, encoder)
}

/**
 * The recorder in Retest's own process. Its `pid` is Retest's own, since it runs there; `exited` settles when it is
 * closed. Each recording's encoder is a child of this process that ends with its recording, and `close` stops every one.
 */
export class PlaywrightMedia {
  readonly hello: Hello
  readonly pid: number = process.pid
  readonly exited: Promise<ProcessExit>
  readonly #ffmpeg: string
  readonly #encoder: EncoderProbe
  readonly #recordings = new Map<string, PlaywrightRecording>()
  readonly #exit = Promise.withResolvers<ProcessExit>()
  #requests = 0
  #closing: Promise<MediaExit> | undefined

  constructor(ffmpeg: string, encoder: EncoderProbe) {
    this.#ffmpeg = ffmpeg
    this.#encoder = encoder
    this.exited = this.#exit.promise
    const revision = /^ffmpeg-(\d+)$/.exec(basename(dirname(ffmpeg)))?.[1]
    this.hello = {
      type: 'hello',
      protocol: MEDIA_PROTOCOL_VERSION,
      version: revision === undefined ? 'ffmpeg' : `ffmpeg-${revision}`,
      build: { target: `${process.platform}-${process.arch}`, profile: playwrightRecorderProfile },
      ffmpeg,
      encoder,
    }
  }

  /** What the encoder can do, as the start found it. */
  ready(_timeoutMs: number): Promise<EncoderProbe> {
    return Promise.resolve(this.#encoder)
  }

  /**
   * Starts a recording at `start.output`, which gets `.webm`. Resolves with the running recording, or with the ending
   * that says why it could not begin; rejects when the recorder is closing or the output is another recording's.
   */
  async record(start: StartRecording, _timeoutMs: number): Promise<{ kind: 'started'; recording: PlaywrightRecording } | { kind: 'ended'; ended: Ended }> {
    if (this.#closing !== undefined) throw new Error('The recorder is closing, so it starts no recording.')
    const encoder = this.#encoder
    if (encoder.state !== 'ready') throw new Error(`Playwright's ffmpeg cannot record: ${'message' in encoder ? encoder.message : 'it was not asked yet'}`)
    if (this.#recordings.has(start.recordingId)) throw new Error(`recording ${start.recordingId} already started`)
    if ([...this.#recordings.values()].some((recording) => recording.output === start.output && !recording.closed)) throw new Error(`Another recording writes to ${start.output}.`)
    const recording = new PlaywrightRecording({ start, ffmpeg: this.#ffmpeg, encoderVersion: encoder.version })
    this.#recordings.set(start.recordingId, recording)
    const problem = recording.open()
    if (problem !== undefined) return { kind: 'ended', ended: await recording.ended }
    return { kind: 'started', recording }
  }

  /** The kept frames of a recording, running or ended, inside an interval, within `timeoutMs`. */
  async frames(recordingId: string, request: FrameSequenceRequest, timeoutMs: number): Promise<FrameSequence> {
    const recording = this.#recordings.get(recordingId)
    if (recording === undefined) throw new Error(`The recorder knows no recording ${recordingId}.`)
    this.#requests += 1
    const answer = await within(recording.frames(request, `q${this.#requests}`), timeoutMs)
    if (answer === undefined) throw new Error(`The recorder did not answer the frames of ${recordingId} within ${timeoutMs} ms.`)
    return answer
  }

  /** Removes an ended recording's kept frames. */
  release(recordingId: string, _timeoutMs: number): Promise<Released> {
    const recording = this.#recordings.get(recordingId)
    if (recording === undefined) return Promise.reject(new Error(`The recorder knows no recording ${recordingId}.`))
    if (!recording.closed) return Promise.reject(new Error(`Recording ${recordingId} is still running, so its kept frames stay.`))
    return Promise.resolve({ type: 'released', recordingId, reason: 'requested', removed: recording.release() })
  }

  /**
   * Lists what a lost recording of `output` left beside it, a partial or copying video and the kept frames, and removes
   * them when `remove` is true. Nothing is touched while a recording of this recorder writes there, and only regular
   * files are removed.
   */
  leftovers(output: string, options: { remove: boolean }, _timeoutMs: number): Promise<Leftovers> {
    this.#requests += 1
    const requestId = `q${this.#requests}`
    if ([...this.#recordings.values()].some((recording) => recording.output === output && !recording.closed)) {
      return Promise.resolve({ type: 'leftovers', requestId, status: 'in_use', message: `A recording of this run writes to ${output}.`, output, files: [], removed: false, skipped: [] })
    }
    const candidates: readonly [string, LeftoverFile['kind']][] = [
      [`${output}.webm.partial`, 'video_partial'],
      [`${output}.mp4.partial`, 'video_partial'],
      [`${output}.webm.copying`, 'video_partial'],
      [`${output}.mp4.copying`, 'video_partial'],
      [`${output}.frames`, 'frame_store'],
      [`${output}.png.partial`, 'thumbnail_partial'],
      [`${output}.jpg.partial`, 'thumbnail_partial'],
    ]
    const found: LeftoverFile[] = []
    const skipped: string[] = []
    for (const [path, kind] of candidates) {
      try {
        const stat = lstatSync(path)
        if (stat.isFile()) found.push({ path, kind, byteLength: stat.size })
        else skipped.push(path)
      } catch {
        // Nothing is there.
      }
    }
    let removed = false
    if (options.remove && found.length > 0) {
      try {
        for (const file of found) unlinkSync(file.path)
        removed = true
      } catch (error) {
        return Promise.resolve({ type: 'leftovers', requestId, status: 'ok', message: `Not every leftover could be removed: ${errorMessage(error)}`, output, files: found, removed: false, skipped })
      }
    }
    return Promise.resolve({ type: 'leftovers', requestId, status: 'ok', output, files: found, removed, skipped })
  }

  /**
   * Closes the recorder: every recording still running ends `stopped`, every finishing one gets the time left to end,
   * every recording's kept frames are removed, and `exited` settles. A second call waits for the first.
   */
  close(timeoutMs: number): Promise<MediaExit> {
    this.#closing ??= this.#close(timeoutMs)
    return this.#closing
  }

  async #close(timeoutMs: number): Promise<MediaExit> {
    const recordings = [...this.#recordings.values()]
    let stopped = 0
    for (const recording of recordings) {
      if (recording.closed) continue
      stopped += 1
      recording.stop('The recorder closed before the recording was finished.')
    }
    await within(Promise.all(recordings.map((recording) => recording.ended)), timeoutMs)
    for (const recording of recordings) {
      // A recording still finishing when the time is up is stopped, so no encoder outlives the run.
      recording.stop('The recorder closed before the recording was finished.')
      recording.release()
    }
    const exit: ProcessExit = { code: 0, signal: null }
    this.#exit.resolve(exit)
    return { ...exit, forced: false, bye: { type: 'bye', stopped } }
  }
}

async function within<T>(work: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([work, new Promise<undefined>((settle) => { timer = setTimeout(settle, Math.max(1, timeoutMs), undefined) })])
  } finally {
    clearTimeout(timer)
  }
}
