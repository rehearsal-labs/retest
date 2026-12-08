import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Frame, FrameOutcome } from './client.ts'
import type { CaptureGap, Ended, EncoderExit, EndStatus, EvidenceReason, FrameCounts, FrameFate, FrameFormat, FrameMapEntry, FrameSequence, FrameSequenceRequest, FrameStretch, Gap, QueueStats, SequenceFrame, Started, StartRecording } from './protocol.ts'
import { spawn } from 'node:child_process'
import { closeSync, constants as files, copyFileSync, existsSync, linkSync, openSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { constants as system } from 'node:os'
import { errorMessage } from '../protocol/failures.ts'
import { mediaEnvironment } from './client.ts'
import { matroskaCluster, matroskaHeader } from './playwright-matroska.ts'
import { fitJpeg, imageSize, recordingArguments } from './playwright-ffmpeg.ts'
import { Timeline } from './playwright-timeline.ts'

// One recording of the recorder in Retest's own process (decision D37): frames come in from a source as it captured
// them, are placed on the ticks of a constant-rate video by `Timeline`, and go to Playwright's ffmpeg one frame per
// tick in a Matroska stream, which encodes VP9 in WebM at `<output>.webm.partial` and is linked to `<output>.webm` once
// it is whole. Each frame taken from the queue is kept as it came in `<output>.frames`, so an AI check can ask for the
// frames of an interval while the recording runs and after it ends. It answers with
// one `Ended` per recording, with every frame's fate, the gaps, the evidence and the encoder's exit.

/** Defaults a start names none of (`StartRecording`). */
const defaults = { queueFrames: 60, queueBytes: 64 * 1024 * 1024, maxGapMs: 10_000, maxDurationMs: 30 * 60 * 1000, stallMs: 10_000, frameStoreBytes: 512 * 1024 * 1024 }
// The most frames an ending lists by id, the gaps it lists and the capture gaps it lists.
const frameMapLimit = 200_000
const listedGaps = 64
// The most stretches a frame sequence lists.
const listedStretches = 64
// How much of the encoder's error stream an ending keeps, and how many of its last lines.
const stderrTailBytes = 8 * 1024
const stderrLines = 20
// How long a fitted frame may take.
const fitTimeoutMs = 10_000

/** What a recording is opened with: the start as the run asks for it, and Playwright's ffmpeg. */
export type RecordingOptions = { readonly start: StartRecording; readonly ffmpeg: string; readonly encoderVersion: string }

type Kept = { readonly offset: number; readonly length: number; readonly width: number; readonly height: number }

// One frame as the recording knows it, from its arrival to its fate.
type Entry = {
  readonly frameId: string
  readonly actionId?: string
  readonly observationId?: string
  readonly captureUs: number
  readonly format: FrameFormat
  readonly byteLength: number
  fate: FrameFate | 'queued' | 'held'
  videoUs?: number
  outputFrames?: number
  kept?: Kept
  notStored?: true
}

type Queued = { readonly entry: Entry; readonly bytes: Uint8Array }

/**
 * A recording on Playwright's ffmpeg, as `recordSource` drives one: `frame`, `captureGap`, `finish`, and its one
 * `ended`. Its frames can be asked for while it runs and after it ends, until `release`.
 */
export class PlaywrightRecording {
  readonly started: Started
  readonly #start: StartRecording
  readonly #limits: typeof defaults
  readonly #ffmpeg: string
  readonly #partial: string
  readonly #timeline: Timeline
  readonly #entries: Entry[] = []
  readonly #ids = new Set<string>()
  readonly #queue: Queued[] = []
  readonly #gaps: Gap[] = []
  readonly #captureGaps: CaptureGap[] = []
  readonly #counts: FrameCounts = { received: 0, shown: 0, superseded: 0, dropped: 0, outOfOrder: 0, outOfRange: 0, undecodable: 0, duplicate: 0, unprocessed: 0, resized: 0 }
  readonly #queueStats = { peakFrames: 0, peakBytes: 0, saturated: 0 }
  readonly #ended = Promise.withResolvers<Ended>()
  #child: ChildProcessWithoutNullStreams | undefined
  #exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined
  #exit: { code: number | null; signal: NodeJS.Signals | null } | undefined
  #stderr = ''
  #stderrLineCount = 0
  #queuedBytes = 0
  #bytesReceived = 0
  #bytesToEncoder = 0
  #outputFrames = 0
  #gapsShortened = 0
  #captureGapsReported = 0
  #firstUs: number | undefined
  #lastUs: number | undefined
  #held: Queued | undefined
  #pumping: Promise<void> | undefined
  #failure: { status: EndStatus; message: string } | undefined
  #finishing = false
  #over = false
  #storeFd: number | undefined
  #storeBytes = 0
  // The capture time of the newest frame kept so far, the whole recording's.
  #storedThroughUs: number | undefined
  #storeProblem: string | undefined
  #released = false
  #finishedAt: number | undefined
  #endClipped = false

  constructor(options: RecordingOptions) {
    const { start, ffmpeg } = options
    this.#start = start
    this.#ffmpeg = ffmpeg
    this.#limits = {
      queueFrames: start.queueFrames ?? defaults.queueFrames,
      queueBytes: start.queueBytes ?? defaults.queueBytes,
      maxGapMs: start.maxGapMs ?? defaults.maxGapMs,
      maxDurationMs: start.maxDurationMs ?? defaults.maxDurationMs,
      stallMs: start.stallMs ?? defaults.stallMs,
      frameStoreBytes: start.frameStoreBytes ?? defaults.frameStoreBytes,
    }
    this.#timeline = new Timeline(start.fps, this.#limits.maxGapMs * 1000)
    const path = `${start.output}.webm`
    this.#partial = `${path}.partial`
    const keepFrames = start.keepFrames !== false
    this.started = {
      type: 'started',
      recordingId: start.recordingId,
      identity: { ...start.identity },
      codec: 'vp9',
      container: 'webm',
      encoder: 'libvpx-vp9',
      encoderVersion: options.encoderVersion,
      encoderPid: 0,
      path,
      route: 'encoded',
      encodedFormat: 'jpeg',
      ...(keepFrames ? { framesPath: `${start.output}.frames`, frameStoreBytes: this.#limits.frameStoreBytes } : {}),
      width: start.width,
      height: start.height,
      fps: start.fps,
      queueFrames: this.#limits.queueFrames,
      queueBytes: this.#limits.queueBytes,
      maxGapMs: this.#limits.maxGapMs,
      maxDurationMs: this.#limits.maxDurationMs,
      stallMs: this.#limits.stallMs,
    }
  }

  /** The recording's one ending. It can come before `finish`, when the encoder fails. */
  get ended(): Promise<Ended> {
    return this.#ended.promise
  }

  get id(): string {
    return this.started.recordingId
  }

  /** The output the recording writes to, without its extension. */
  get output(): string {
    return this.#start.output
  }

  /** Whether the recording is finishing or over, so it takes no more frames. */
  get closed(): boolean {
    return this.#finishing || this.#over
  }

  get released(): boolean {
    return this.#released
  }

  /**
   * Starts the encoder and the kept frames' file. Returns the reason it could not start, or undefined once it runs; a
   * recording that could not start has ended already, with that reason.
   */
  open(): string | undefined {
    if (existsSync(this.started.path) || existsSync(this.#partial)) return this.#endAtStart('output_failed', `A file is already at ${this.started.path} or its partial file, so Retest did not record over it.`)
    if (this.started.framesPath !== undefined) {
      try {
        this.#storeFd = openSync(this.started.framesPath, 'wx')
      } catch (error) {
        return this.#endAtStart('output_failed', `Retest could not make the file that keeps the recording's frames: ${errorMessage(error)}`)
      }
    }
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(this.#ffmpeg, recordingArguments({ width: this.#start.width, height: this.#start.height, fps: this.#start.fps, output: this.#partial }), { env: mediaEnvironment(process.env), stdio: 'pipe', windowsHide: true })
    } catch (error) {
      return this.#endAtStart('encoder_failed', `Playwright's ffmpeg could not be started: ${errorMessage(error)}`)
    }
    this.#child = child
    this.started.encoderPid = child.pid ?? 0
    child.stdout.resume()
    child.stderr.on('data', (chunk: Buffer) => this.#heard(chunk.toString('utf8')))
    child.stdin.on('error', () => undefined)
    this.#exited = new Promise((settle) => {
      child.on('error', (error) => {
        this.#fail('encoder_failed', `Playwright's ffmpeg could not be started: ${error.message}`)
        settle({ code: null, signal: null })
      })
      child.on('close', (code, signal) => settle({ code, signal }))
    })
    void this.#exited.then((exit) => {
      this.#exit = exit
      // An encoder that ends before the recording is finished has failed; what is queued is never encoded.
      if (!this.#finishing) this.#fail('encoder_failed', `Playwright's ffmpeg ended with ${exit.signal === null ? `exit code ${exit.code ?? 'unknown'}` : `signal ${exit.signal}`} before the recording was finished${this.#stderrNote()}.`)
    })
    child.stdin.write(matroskaHeader())
    return undefined
  }

  /**
   * Takes one frame. A frame that reuses an id, comes before the one before it, is not a JPEG, or falls past the
   * longest the recording may be, is counted and skipped; a full queue lets its oldest frame go. Says `closed` once the
   * recording is finishing or over.
   */
  frame(frame: Frame): FrameOutcome {
    if (!Number.isSafeInteger(frame.timestampUs) || frame.timestampUs < 0) throw new RangeError(`timestampUs must be a whole number of microseconds from 0; it is ${frame.timestampUs}`)
    if (this.closed) return 'closed'
    const entry: Entry = {
      frameId: frame.frameId,
      ...(frame.actionId === undefined ? {} : { actionId: frame.actionId }),
      ...(frame.observationId === undefined ? {} : { observationId: frame.observationId }),
      captureUs: frame.timestampUs,
      format: frame.format,
      byteLength: frame.bytes.byteLength,
      fate: 'queued',
    }
    this.#counts.received += 1
    this.#bytesReceived += frame.bytes.byteLength
    if (this.#entries.length < frameMapLimit) this.#entries.push(entry)
    if (this.#ids.has(frame.frameId)) return this.#skip(entry, 'duplicate')
    this.#ids.add(frame.frameId)
    if (this.#lastUs !== undefined && frame.timestampUs < this.#lastUs) return this.#skip(entry, 'out_of_order')
    // Playwright's ffmpeg decodes JPEG and no PNG, so a frame of another format cannot be encoded.
    if (frame.format !== 'jpeg' || imageSize('jpeg', frame.bytes) === undefined) return this.#skip(entry, 'undecodable')
    if (this.#firstUs !== undefined && frame.timestampUs - this.#firstUs > this.#limits.maxDurationMs * 1000) return this.#skip(entry, 'out_of_range')
    this.#firstUs ??= frame.timestampUs
    this.#lastUs = frame.timestampUs
    this.#queue.push({ entry, bytes: frame.bytes })
    this.#queuedBytes += frame.bytes.byteLength
    while (this.#queue.length > this.#limits.queueFrames || this.#queuedBytes > this.#limits.queueBytes) {
      const oldest = this.#queue.shift()
      if (oldest === undefined) break
      this.#queuedBytes -= oldest.bytes.byteLength
      this.#queueStats.saturated += 1
      this.#settle(oldest.entry, 'dropped')
    }
    this.#queueStats.peakFrames = Math.max(this.#queueStats.peakFrames, this.#queue.length)
    this.#queueStats.peakBytes = Math.max(this.#queueStats.peakBytes, this.#queuedBytes)
    this.#pump()
    return 'sent'
  }

  /** Notes a stretch in which capture handed over no frame, and why; false once the recording is finishing or over. */
  captureGap(gap: CaptureGap): boolean {
    if (this.closed) return false
    this.#captureGapsReported += 1
    if (this.#captureGaps.length < listedGaps) this.#captureGaps.push({ ...gap })
    return true
  }

  /**
   * Finishes the recording: the queue is encoded, the last frame holds until `endTimestampUs`, the encoder writes the
   * container within the start's `deadlineMs`, and the video is put at its path. Waits up to `timeoutMs` for the ending.
   */
  finish(timeoutMs: number, endTimestampUs?: number): Promise<Ended> {
    if (!this.closed) {
      this.#finishing = true
      this.#finishedAt = performance.now()
      void this.#finalize(endTimestampUs)
    }
    return settleWithin(this.#ended.promise, timeoutMs).then((ended) => {
      if (ended === undefined) throw new Error(`recording ${this.id} did not end within ${timeoutMs} ms of its finish`)
      return ended
    })
  }

  /** Ends a recording that is still running, as the recorder closes: queued frames are never encoded. */
  stop(reason: string): boolean {
    if (this.#over || this.#failure !== undefined) return false
    this.#fail('stopped', reason)
    return true
  }

  /** Whether the encoder has ended, waiting up to `timeoutMs`; true when none was started. */
  async encoderGone(timeoutMs: number): Promise<boolean> { return this.#exited === undefined || (await settleWithin(this.#exited, timeoutMs)) !== undefined }

  /** Removes the kept frames. Returns the paths it removed. */
  release(): string[] {
    if (this.#released) return []
    this.#released = true
    this.#closeStore()
    const path = this.started.framesPath
    if (path === undefined) return []
    try {
      unlinkSync(path)
      return [path]
    } catch {
      return []
    }
  }

  /** The kept frames whose capture times lie in an interval, as `FrameSequenceRequest` describes. */
  async frames(request: FrameSequenceRequest, requestId: string): Promise<FrameSequence> {
    const base = { type: 'frames' as const, requestId, recordingId: this.id, recording: this.#over ? 'ended' as const : 'running' as const, fromUs: request.fromUs, toUs: request.toUs }
    const empty = { inInterval: 0, available: 0, frames: [], omitted: { byCount: 0, byBytes: 0, undecodable: 0 }, stretches: [], stretchesFound: 0 }
    if (this.started.framesPath === undefined) return { ...base, ...empty, status: 'not_kept', message: 'This recording keeps no frames.' }
    if (this.#released) return { ...base, ...empty, status: 'released', message: "This recording's kept frames were removed." }
    const inside = this.#entries.filter((entry) => entry.captureUs >= request.fromUs && entry.captureUs <= request.toUs)
    const kept = inside.filter((entry) => entry.kept !== undefined)
    const chosen = choose(kept, request)
    const maxBytes = request.maxBytes ?? 16 * 1024 * 1024
    const frames: SequenceFrame[] = []
    let bytes = 0
    let byBytes = 0
    let undecodable = 0
    let problem: string | undefined
    for (const entry of chosen) {
      const read = await this.#readKept(entry, request)
      if (!read.ok) {
        undecodable += 1
        problem ??= read.problem
        continue
      }
      if (bytes + read.frame.byteLength > maxBytes) {
        byBytes += 1
        continue
      }
      bytes += read.frame.byteLength
      frames.push(read.frame)
    }
    const minGapUs = request.minGapUs ?? Math.round((2 * 1_000_000) / this.#start.fps)
    const stretches = this.#stretches(request, inside, kept, minGapUs)
    const notes = [problem, this.#storeProblem].filter((note): note is string => note !== undefined)
    return {
      ...base,
      status: 'ok',
      ...(notes.length === 0 ? {} : { message: notes.join(' ') }),
      // How far the recording's kept frames reach, beyond the interval too: a step that ended between two paints is
      // complete once a later frame is kept.
      ...(this.#over || this.#storedThroughUs === undefined ? {} : { storedThroughUs: this.#storedThroughUs }),
      inInterval: inside.length,
      available: kept.length,
      frames,
      omitted: { byCount: kept.length - chosen.length, byBytes, undecodable },
      stretches: stretches.slice(0, listedStretches),
      stretchesFound: stretches.length,
    }
  }

  // Takes frames from the queue one at a time, places each on the timeline and writes what it moves to the encoder.
  #pump(): void {
    if (this.#pumping !== undefined) return
    this.#pumping = (async () => {
      while (this.#queue.length > 0 && this.#failure === undefined && !this.#over) {
        const next = this.#queue.shift()
        if (next === undefined) break
        this.#queuedBytes -= next.bytes.byteLength
        await this.#place(next)
      }
    })().finally(() => {
      this.#pumping = undefined
      if (this.#queue.length > 0 && this.#failure === undefined && !this.#over) this.#pump()
    })
  }

  async #place(next: Queued): Promise<void> {
    this.#store(next)
    const size = imageSize('jpeg', next.bytes)
    if (size !== undefined && (size.width !== this.#start.width || size.height !== this.#start.height)) this.#counts.resized += 1
    const { placement, shortenedUs } = this.#timeline.place(next.entry.captureUs)
    if (shortenedUs > 0) {
      this.#gapsShortened += 1
      if (this.#gaps.length < listedGaps) this.#gaps.push({ captureUs: next.entry.captureUs, shortenedByUs: shortenedUs })
    }
    const held = this.#held
    if (placement.kind === 'supersedes' && held !== undefined) this.#settle(held.entry, 'superseded')
    if (placement.kind === 'advances' && held !== undefined) await this.#show(held, this.#timeline.heldTick - placement.repeat, placement.repeat)
    next.entry.fate = 'held'
    this.#held = next
  }

  // Writes the frame on screen for `repeat` ticks from `fromTick`, and marks it shown there.
  async #show(held: Queued, fromTick: number, repeat: number): Promise<void> {
    const fps = this.#start.fps
    for (let tick = fromTick; tick < fromTick + repeat; tick++) {
      const written = await this.#write([matroskaCluster((tick * 1000) / fps, held.bytes.byteLength), held.bytes])
      if (!written) return
      this.#outputFrames += 1
    }
    held.entry.videoUs = this.#timeline.tickStartUs(fromTick)
    held.entry.outputFrames = repeat
    this.#settle(held.entry, 'shown')
  }

  // Writes to the encoder and waits for its pipe to take it, at most the start's `stallMs`; an encoder that takes
  // longer has stalled and is stopped.
  async #write(chunks: readonly Uint8Array[]): Promise<boolean> {
    const child = this.#child
    if (child === undefined || this.#failure !== undefined || child.stdin.destroyed) return false
    let drained = true
    for (const chunk of chunks) {
      drained = child.stdin.write(chunk)
      this.#bytesToEncoder += chunk.byteLength
    }
    if (drained) return true
    const taken = await new Promise<boolean>((settle) => {
      const timer = setTimeout(() => settle(false), this.#limits.stallMs)
      const done = (): void => {
        clearTimeout(timer)
        child.stdin.off('drain', done)
        child.stdin.off('close', done)
        settle(!child.stdin.destroyed)
      }
      child.stdin.once('drain', done)
      child.stdin.once('close', done)
    })
    if (!taken && this.#failure === undefined) this.#fail('encoder_failed', `Playwright's ffmpeg took no frame for ${this.#limits.stallMs} ms, so Retest stopped it.`)
    return taken
  }

  async #finalize(endTimestampUs: number | undefined): Promise<void> {
    const deadline = setTimeout(() => this.#fail('deadline_exceeded', `Playwright's ffmpeg did not finish the video within ${this.#start.deadlineMs} ms, so Retest stopped it.`), Math.max(1, this.#start.deadlineMs))
    try {
      while (this.#pumping !== undefined) await this.#pumping
      if (this.#failure !== undefined) return
      const held = this.#held
      if (held !== undefined) {
        const limitUs = (this.#timeline.originUs ?? 0) + this.#limits.maxDurationMs * 1000
        const { ticks, clipped } = this.#timeline.finish(endTimestampUs, limitUs)
        this.#endClipped = clipped
        await this.#show(held, this.#timeline.heldTick, ticks)
        this.#held = undefined
      }
      if (this.#failure !== undefined) return
      this.#child?.stdin.end()
      const exit = await this.#exited
      if (this.#failure !== undefined || exit === undefined) return
      clearTimeout(deadline)
      this.#placeVideo(exit)
    } catch (error) {
      this.#fail('encoder_failed', `The recording could not be finished: ${errorMessage(error)}`)
    } finally {
      clearTimeout(deadline)
    }
  }

  // Puts the finished file at the recording's path, never over a file that appeared there since the start: then the
  // video stays at its partial file, named in the ending.
  #placeVideo(exit: { code: number | null; signal: NodeJS.Signals | null }): void {
    if (this.#outputFrames === 0 || !existsSync(this.#partial) || statSync(this.#partial).size === 0) rmSync(this.#partial, { force: true })
    if (this.#outputFrames === 0) return this.#end('no_frames', 'No frame could be shown, so the recording has no video.')
    if (exit.code !== 0 || !existsSync(this.#partial) || statSync(this.#partial).size === 0) return this.#end('encoder_failed', `Playwright's ffmpeg ended with ${exit.signal === null ? `exit code ${exit.code ?? 'unknown'}` : `signal ${exit.signal}`} and wrote no video${this.#stderrNote()}.`)
    const path = this.started.path
    try {
      linkSync(this.#partial, path)
      unlinkSync(this.#partial)
      return this.#end('ok', 'The recording ended with a video.', { path, placedBy: 'link' })
    } catch (error) {
      if (existsSync(path)) return this.#end('output_failed', `A file appeared at ${path} while the recording ran, so the video stays at ${this.#partial}.`, { partialPath: this.#partial })
      if (!(error instanceof Error && 'code' in error)) return this.#end('output_failed', `The video could not be put at ${path}: ${errorMessage(error)}`, { partialPath: this.#partial })
    }
    const copying = `${path}.copying`
    try {
      copyFileSync(this.#partial, copying, files.COPYFILE_EXCL)
      if (existsSync(path)) return this.#end('output_failed', `A file appeared at ${path} while the recording ran, so the video stays at ${this.#partial}.`, { partialPath: this.#partial })
      renameSync(copying, path)
      unlinkSync(this.#partial)
      return this.#end('ok', 'The recording ended with a video.', { path, placedBy: 'copy' })
    } catch (error) {
      return this.#end('output_failed', `The video could not be put at ${path}: ${errorMessage(error)}`, { partialPath: this.#partial })
    }
  }

  #endAtStart(status: EndStatus, message: string): string {
    this.#closeStore()
    this.#end(status, message)
    return message
  }

  // The recording fails: the encoder is stopped, what is queued or on screen is never encoded, and it ends.
  #fail(status: EndStatus, message: string): void {
    if (this.#over || this.#failure !== undefined) return
    this.#failure = { status, message }
    this.#child?.kill('SIGKILL')
    const ending = async (): Promise<void> => {
      if (this.#exited !== undefined) await settleWithin(this.#exited, 2000)
      const partial = existsSync(this.#partial) ? { partialPath: this.#partial } : {}
      this.#end(status, message, partial)
    }
    void ending()
  }

  #end(status: EndStatus, message: string, placed: { path?: string; partialPath?: string; placedBy?: 'link' | 'copy' } = {}): void {
    if (this.#over) return
    this.#over = true
    for (const queued of this.#queue.splice(0)) this.#settle(queued.entry, 'unprocessed')
    if (this.#held !== undefined) this.#settle(this.#held.entry, 'unprocessed')
    this.#held = undefined
    this.#queuedBytes = 0
    this.#closeStore()
    this.#ended.resolve(this.#ending(status, message, placed))
  }

  #ending(status: EndStatus, message: string, placed: { path?: string; partialPath?: string; placedBy?: 'link' | 'copy' }): Ended {
    const frameMap: FrameMapEntry[] = this.#entries.map((entry) => ({
      frameId: entry.frameId,
      captureUs: entry.captureUs,
      fate: entry.fate === 'queued' || entry.fate === 'held' ? 'unprocessed' : entry.fate,
      ...(entry.fate === 'shown' && entry.videoUs !== undefined && status === 'ok' ? { videoUs: entry.videoUs, outputFrames: entry.outputFrames ?? 0 } : {}),
    }))
    const omitted = this.#counts.received - this.#entries.length
    const outputFrames = status === 'ok' ? this.#outputFrames : 0
    const encoderRan = this.#child !== undefined
    const lines = this.#stderr.split(/\r?\n/).filter((line) => line.trim() !== '')
    const encoder: EncoderExit | undefined = encoderRan ? { exitCode: this.#exit?.code ?? null, signal: signalNumber(this.#exit?.signal ?? null), stderr: lines.slice(-stderrLines), lines: this.#stderrLineCount } : undefined
    const evidence = evidenceOf({ status, frames: this.#counts, captureGapsReported: this.#captureGapsReported, gapsShortened: this.#gapsShortened, endClipped: this.#endClipped, frameMapOmitted: omitted, encoderLines: this.#stderrLineCount })
    const firstUs = this.#timeline.originUs
    return {
      type: 'ended',
      recordingId: this.id,
      identity: { ...this.started.identity },
      status,
      message,
      ...placed,
      frames: { ...this.#counts },
      ...(firstUs === undefined ? {} : { firstTimestampUs: firstUs }),
      framesBeforeFirst: 0,
      gaps: this.#gaps.map((gap) => ({ ...gap })),
      gapsShortened: this.#gapsShortened,
      endClipped: this.#endClipped,
      outputFrames,
      durationUs: this.#timeline.durationUs(outputFrames),
      bytesReceived: this.#bytesReceived,
      bytesToEncoder: this.#bytesToEncoder,
      queue: { ...this.#queueStats } satisfies QueueStats,
      captureGaps: this.#captureGaps.map((gap) => ({ ...gap })),
      captureGapsReported: this.#captureGapsReported,
      evidence,
      frameMapEntries: frameMap.length,
      frameMapOmitted: omitted,
      frameMap,
      ...(encoder === undefined ? {} : { encoder }),
      ...(this.#finishedAt === undefined ? {} : { finalizeMs: Math.round(performance.now() - this.#finishedAt) }),
    }
  }

  #skip(entry: Entry, fate: 'duplicate' | 'out_of_order' | 'undecodable' | 'out_of_range'): FrameOutcome {
    this.#settle(entry, fate)
    return 'sent'
  }

  #settle(entry: Entry, fate: FrameFate): void {
    entry.fate = fate
    if (fate === 'shown') this.#counts.shown += 1
    else if (fate === 'superseded') this.#counts.superseded += 1
    else if (fate === 'dropped') this.#counts.dropped += 1
    else if (fate === 'out_of_order') this.#counts.outOfOrder += 1
    else if (fate === 'out_of_range') this.#counts.outOfRange += 1
    else if (fate === 'undecodable') this.#counts.undecodable += 1
    else if (fate === 'duplicate') this.#counts.duplicate += 1
    else this.#counts.unprocessed += 1
  }

  // Keeps a frame taken from the queue, as it came, while the kept frames' file has room.
  #store(next: Queued): void {
    const fd = this.#storeFd
    if (fd === undefined) {
      if (this.started.framesPath !== undefined) next.entry.notStored = true
      return
    }
    if (this.#storeBytes + next.bytes.byteLength > this.#limits.frameStoreBytes) {
      next.entry.notStored = true
      this.#storeProblem ??= `The kept frames reached their ${this.#limits.frameStoreBytes} bytes, so later frames were not kept.`
      return
    }
    const size = imageSize('jpeg', next.bytes)
    try {
      writeSync(fd, next.bytes, 0, next.bytes.byteLength, this.#storeBytes)
      next.entry.kept = { offset: this.#storeBytes, length: next.bytes.byteLength, width: size?.width ?? 0, height: size?.height ?? 0 }
      this.#storeBytes += next.bytes.byteLength
      this.#storedThroughUs = next.entry.captureUs
    } catch (error) {
      next.entry.notStored = true
      this.#storeProblem ??= `Keeping a frame failed, so later frames were not kept: ${errorMessage(error)}`
      this.#closeStore()
    }
  }

  #closeStore(): void {
    const fd = this.#storeFd
    this.#storeFd = undefined
    if (fd === undefined) return
    try {
      closeSync(fd)
    } catch {
      // The file is read again by path; a descriptor that would not close is let go.
    }
  }

  async #readKept(entry: Entry, request: FrameSequenceRequest): Promise<{ ok: true; frame: SequenceFrame } | { ok: false; problem: string }> {
    const kept = entry.kept
    const path = this.started.framesPath
    if (kept === undefined || path === undefined) return { ok: false, problem: 'The frame was not kept.' }
    let bytes: Buffer
    try {
      const fd = openSync(path, 'r')
      try {
        bytes = Buffer.alloc(kept.length)
        readSync(fd, bytes, 0, kept.length, kept.offset)
      } finally {
        closeSync(fd)
      }
    } catch (error) {
      return { ok: false, problem: `A kept frame could not be read back: ${errorMessage(error)}` }
    }
    const fate: SequenceFrame['fate'] = entry.fate === 'shown' ? 'shown' : entry.fate === 'superseded' ? 'superseded' : this.#over ? 'unprocessed' : 'pending'
    const head = {
      frameId: entry.frameId,
      ...(entry.actionId === undefined ? {} : { actionId: entry.actionId }),
      ...(entry.observationId === undefined ? {} : { observationId: entry.observationId }),
      captureUs: entry.captureUs,
      fate,
      sourceWidth: kept.width,
      sourceHeight: kept.height,
    }
    // A frame that fits is handed over as it was kept; Playwright's ffmpeg writes no JPEG, so a fitted one is a PNG.
    if (kept.width <= request.maxWidth && kept.height <= request.maxHeight) return { ok: true, frame: { ...head, width: kept.width, height: kept.height, format: 'jpeg', byteLength: bytes.byteLength, bytes } }
    const fitted = await fitJpeg(this.#ffmpeg, bytes, request, fitTimeoutMs)
    if (!fitted.ok) return { ok: false, problem: fitted.problem }
    return { ok: true, frame: { ...head, width: fitted.width, height: fitted.height, format: 'png', byteLength: fitted.bytes.byteLength, bytes: fitted.bytes } }
  }

  // Stretches of the interval with no kept frame, at least `minGapUs` long, or the whole interval when none was kept.
  #stretches(request: FrameSequenceRequest, inside: readonly Entry[], kept: readonly Entry[], minGapUs: number): FrameStretch[] {
    const bounds = [request.fromUs, ...kept.map((entry) => entry.captureUs), request.toUs]
    const found: FrameStretch[] = []
    for (let index = 0; index + 1 < bounds.length; index++) {
      const fromUs = bounds[index] ?? request.fromUs
      const toUs = bounds[index + 1] ?? request.toUs
      if (kept.length > 0 && toUs - fromUs < minGapUs) continue
      const lost = { dropped: 0, undecodable: 0, outOfOrder: 0, outOfRange: 0, duplicate: 0, queued: 0, notStored: 0 }
      for (const entry of inside) {
        if (entry.captureUs <= fromUs || entry.captureUs >= toUs || entry.kept !== undefined) continue
        if (entry.fate === 'dropped') lost.dropped += 1
        else if (entry.fate === 'undecodable') lost.undecodable += 1
        else if (entry.fate === 'out_of_order') lost.outOfOrder += 1
        else if (entry.fate === 'out_of_range') lost.outOfRange += 1
        else if (entry.fate === 'duplicate') lost.duplicate += 1
        else if (entry.fate === 'queued' || entry.fate === 'unprocessed') lost.queued += 1
        else if (entry.notStored === true) lost.notStored += 1
      }
      const reasons = [...new Set(this.#captureGaps.filter((gap) => gap.toUs >= fromUs && gap.fromUs <= toUs).map((gap) => gap.reason))]
      found.push({ fromUs, toUs, lost, captureGaps: reasons })
    }
    return found
  }

  #heard(text: string): void {
    this.#stderr = (this.#stderr + text).slice(-stderrTailBytes)
    this.#stderrLineCount += text.split(/\r?\n/).filter((line) => line.trim() !== '').length
  }

  #stderrNote(): string {
    const lines = this.#stderr.trim().split(/\r?\n/).filter((line) => line !== '').slice(-3)
    return lines.length === 0 ? '' : `; its last output: ${lines.join(' | ')}`
  }
}

/**
 * The frames a sequence hands over: every kept frame when they are no more than `maxFrames`, and otherwise the interval
 * cut into `maxFrames` equal parts with the frame nearest each part's middle, each once.
 *
 * @example choose(kept, { fromUs: 0, toUs: 1_000_000, maxFrames: 2, maxWidth: 64, maxHeight: 48 })
 */
function choose<T extends { readonly captureUs: number }>(kept: readonly T[], request: FrameSequenceRequest): T[] {
  if (kept.length <= request.maxFrames) return [...kept]
  const span = Math.max(1, request.toUs - request.fromUs)
  const picked = new Set<T>()
  for (let part = 0; part < request.maxFrames; part++) {
    const middle = request.fromUs + ((part + 0.5) * span) / request.maxFrames
    let best: T | undefined
    for (const entry of kept) if (best === undefined || Math.abs(entry.captureUs - middle) < Math.abs(best.captureUs - middle)) best = entry
    if (best !== undefined) picked.add(best)
  }
  return kept.filter((entry) => picked.has(entry))
}

/** The facts a recording's evidence is judged from. */
export type EvidenceFacts = { readonly status: EndStatus; readonly frames: FrameCounts; readonly captureGapsReported: number; readonly gapsShortened: number; readonly endClipped: boolean; readonly frameMapOmitted: number; readonly encoderLines: number }

/**
 * What a recording's video lacks. Superseded frames are no loss: the frame rate shows one frame per tick. Lines the
 * encoder printed while writing a video it then finished are named too, since at its log level ffmpeg prints only
 * errors.
 *
 * @example evidenceOf({ status: 'ok', frames, captureGapsReported: 0, gapsShortened: 0, endClipped: false, frameMapOmitted: 0, encoderLines: 0 }).status // 'complete'
 */
export function evidenceOf(facts: EvidenceFacts): { status: 'complete' | 'partial' | 'unavailable'; reasons: EvidenceReason[] } {
  const { frames } = facts
  const losses: readonly [boolean, EvidenceReason][] = [
    [frames.dropped > 0, 'frames_dropped'],
    [frames.undecodable > 0, 'frames_undecodable'],
    [frames.outOfOrder > 0, 'frames_out_of_order'],
    [frames.outOfRange > 0, 'frames_out_of_range'],
    [frames.duplicate > 0, 'frames_duplicate'],
    [frames.unprocessed > 0, 'frames_unprocessed'],
    [facts.captureGapsReported > 0, 'capture_gaps'],
    [facts.gapsShortened > 0, 'gaps_shortened'],
    [facts.endClipped, 'end_clipped'],
    [facts.frameMapOmitted > 0, 'frame_map_truncated'],
    [facts.status === 'ok' && facts.encoderLines > 0, 'encoder_reported_errors'],
  ]
  const reasons: EvidenceReason[] = facts.status === 'ok' ? [] : [facts.status]
  for (const [lost, reason] of losses) if (lost) reasons.push(reason)
  const status = facts.status !== 'ok' ? 'unavailable' : reasons.length === 0 ? 'complete' : 'partial'
  return { status, reasons }
}

function signalNumber(signal: NodeJS.Signals | null): number | null {
  if (signal === null) return null
  const value: unknown = Object.entries(system.signals).find(([name]) => name === signal)?.[1]
  return typeof value === 'number' ? value : null
}

async function settleWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([promise, new Promise<undefined>((settle) => { timer = setTimeout(settle, Math.max(1, timeoutMs), undefined) })])
  } finally {
    clearTimeout(timer)
  }
}
