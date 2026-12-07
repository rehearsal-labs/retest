/** The version of the recorder's messages, which its greeting names and the `media.started` event records. */
export const MEDIA_PROTOCOL_VERSION = 2

export const MAX_FRAME_BYTES: number = 64 * 1024 * 1024

/** The longest frame, action, observation or request id, in characters. */
export const MAX_FRAME_ID_CHARACTERS = 128

export type FrameFormat = 'png' | 'jpeg'

/**
 * Whose recording it is: the run, the attempt and the test that held the session, the app, and the session's id as
 * `formatSessionId` writes it. Ids are Retest's own bounded strings without control characters; no secret and no app
 * text belongs in one.
 */
export type RecordingIdentity = { runId: string; attemptId: string; testId: string; app: string; sessionId: string }

/**
 * Begins a recording. `output` is the file path without its extension: the process adds `.mp4` or `.webm` for
 * the container it chose and names the file in its replies; a file already there, or a running recording
 * writing there, refuses the start. `deadlineMs` bounds finishing, from the finish message until the container
 * is written. The queue holds `queueFrames` frames and `queueBytes` bytes at most, 60 frames and 64 MiB unless
 * given; a full queue lets its oldest frame go. A pause between frames longer than `maxGapMs` (10 s) is
 * shortened to it in the video; frames more than `maxDurationMs` (30 min) after the first are refused. An
 * encoder that takes longer than `stallMs` (10 s) to accept a frame is stopped.
 *
 * `keepFrames` (on unless `false`) keeps the frames the encoder takes, as they arrived, in a file beside the
 * output (`Started.framesPath`), so a frame sequence can be asked of the recording while it runs and after it
 * ends, until it is released; `frameStoreBytes` bounds that file (512 MiB unless given). `encodedFormat` hands
 * frames of that format at the recording's size to the encoder as they are, undecoded; frames of another format
 * or size are decoded, fitted and encoded in that format first. A frame handed over as it is is still decoded once
 * and its pixels let go, so one that cannot be decoded is counted `undecodable` and never sent. Every number is a
 * whole number.
 */
export type StartRecording = {
  recordingId: string
  identity: RecordingIdentity
  width: number
  height: number
  fps: number
  output: string
  deadlineMs: number
  queueFrames?: number
  queueBytes?: number
  maxGapMs?: number
  maxDurationMs?: number
  stallMs?: number
  keepFrames?: boolean
  frameStoreBytes?: number
  encodedFormat?: FrameFormat
}

/**
 * Says capture could not deliver frames from `fromUs` to `toUs`, on the recording's clock, and why. `reason` is a
 * code of lower-case letters, digits and underscores, at most 64 characters, never free text.
 */
export type CaptureGap = { fromUs: number; toUs: number; reason: string }

/**
 * Asks for the frames a recording kept whose capture times lie from `fromUs` to `toUs`, at most `maxFrames`, each
 * fitted within `maxWidth` by `maxHeight` in `format` (JPEG unless given, at `quality` 80), all together at most
 * `maxBytes` (16 MiB unless given). With more frames than `maxFrames`, the interval is cut into `maxFrames` equal
 * parts and the frame nearest each part's middle is taken. Stretches without a kept frame longer than `minGapUs`
 * (two frame intervals of the recording unless given) are listed.
 */
export type FrameSequenceRequest = {
  fromUs: number
  toUs: number
  maxFrames: number
  maxWidth: number
  maxHeight: number
  maxBytes?: number
  format?: FrameFormat
  quality?: number
  minGapUs?: number
}

/** How the binary was built: its source revision when the build knew it, the target triple and the profile. */
export type BuildIdentity = { revision?: string; dirty?: boolean; target: string; profile: string }

/**
 * What the encoder can do. `probing`: the process is still asking it. `ready`: recordings will use `codec` in
 * `container` through `encoder`, and `encodedInput` names the image formats it reads undecoded. `unavailable`: it
 * runs but lacks a complete route, named in `missing`. `failed`: it could not be asked, did not answer as ffmpeg,
 * or was not safe to use.
 */
export type EncoderProbe =
  | { state: 'probing' }
  | { state: 'ready'; version: string; codec: 'h264' | 'vp8' | 'vp9'; container: 'mp4' | 'webm'; encoder: 'libx264' | 'libvpx' | 'libvpx-vp9'; encodedInput: FrameFormat[]; probeMs: number }
  | { state: 'unavailable'; version: string; missing: string; message: string; probeMs: number }
  | { state: 'failed'; message: string; exit?: EncoderExit; probeMs: number }

/**
 * The process's first message, sent as soon as it runs. Its encoder probe runs in the background, so `encoder` is
 * usually `probing`; a `ready` request is answered when the probe ends, and a start waits for it.
 */
export type Hello = { type: 'hello'; protocol: number; version: string; build: BuildIdentity; ffmpeg: string; encoder: EncoderProbe }

/**
 * A recording began. The video is claimed at `path` only when the recording ends `ok`. Interrupted finalization
 * names the possible partial and any uncertain publication in its message. On a filesystem without hard links the
 * finished video is copied to `path` with `.copying` added and renamed into place, so a process killed during the
 * copy leaves that file, never a partial video at `path`. If exclusive rename is unavailable, publication uses
 * link-then-unlink; a filesystem supporting neither operation is refused with the partial named. `encoderPid` is the encoder's process id.
 * `route` is `encoded` when frames of `encodedFormat` reach the encoder undecoded, `decoded` when every frame is
 * decoded to raw pixels first. `framesPath` is where the kept frames are, when they are kept.
 */
export type Started = {
  type: 'started'
  recordingId: string
  identity: RecordingIdentity
  codec: 'h264' | 'vp8' | 'vp9'
  container: 'mp4' | 'webm'
  encoder: string
  encoderVersion: string
  encoderPid: number
  path: string
  route: 'decoded' | 'encoded'
  encodedFormat?: FrameFormat
  framesPath?: string
  frameStoreBytes?: number
  width: number
  height: number
  fps: number
  queueFrames: number
  queueBytes: number
  maxGapMs: number
  maxDurationMs: number
  stallMs: number
}

/**
 * How a recording ended. Only `ok` leaves a video. `no_frames`: no frame could be shown. `encoder_unavailable`:
 * ffmpeg has neither libx264 nor libvpx. `encoder_failed`: the encoder could not start, did not answer as ffmpeg
 * or exited without writing the video, or stalled. `deadline_exceeded`: finishing outlasted the deadline and the
 * encoder was stopped. `stopped`: the process shut down before the recording was finished. `output_failed`: the
 * encoder succeeded but its file could not be put at the path; it is kept at `partialPath`.
 */
export type EndStatus = 'ok' | 'no_frames' | 'encoder_unavailable' | 'encoder_failed' | 'deadline_exceeded' | 'stopped' | 'output_failed'

/**
 * What happened to a recording's frames. `received` is the sum of every other count except `resized`. `shown`
 * frames were written to the encoder and are in the video when the recording ends `ok`. `outOfRange` frames were
 * captured more than `maxDurationMs` after the first, or fall past the last video frame that duration allows.
 * `duplicate` frames reused a frame id the recording had already seen.
 */
export type FrameCounts = {
  received: number
  shown: number
  superseded: number
  dropped: number
  outOfOrder: number
  outOfRange: number
  undecodable: number
  duplicate: number
  unprocessed: number
  resized: number
}

/** How the encoder process ended, the last lines it printed, and how many lines it printed in all. */
export type EncoderExit = { exitCode: number | null; signal: number | null; stderr: string[]; lines: number }

/** A pause longer than the recording's maximum gap, shortened in the video by `shortenedByUs`. */
export type Gap = { captureUs: number; shortenedByUs: number }

/** The deepest the recording's queue was, and how many frames arrived to a full queue and let an older one go. */
export type QueueStats = { peakFrames: number; peakBytes: number; saturated: number }

/** What a recording's frame became, as `FrameCounts` counts it. */
export type FrameFate = 'shown' | 'superseded' | 'dropped' | 'out_of_order' | 'out_of_range' | 'undecodable' | 'duplicate' | 'unprocessed'

/**
 * Where one frame went. A `shown` frame is in the video from `videoUs` for `outputFrames` frames, when the recording
 * ended `ok`; any other frame is in no video.
 */
export type FrameMapEntry = { frameId: string; captureUs: number; fate: FrameFate; videoUs?: number; outputFrames?: number }

/**
 * Why a recording's evidence is not complete: a count that lost frames, a capture gap, a shortened pause or end, a
 * frame map that could not list every frame, an encoder that printed errors while it wrote the video, or, for an
 * unavailable recording, how it ended.
 */
export type EvidenceReason =
  | 'frames_dropped'
  | 'frames_undecodable'
  | 'frames_out_of_order'
  | 'frames_out_of_range'
  | 'frames_duplicate'
  | 'frames_unprocessed'
  | 'capture_gaps'
  | 'gaps_shortened'
  | 'end_clipped'
  | 'frame_map_truncated'
  | 'encoder_reported_errors'
  | Exclude<EndStatus, 'ok'>

/**
 * The recording's evidence, apart from what the test observed. `complete`: a video holds every frame that reached
 * the process. `partial`: a video exists and `reasons` names what it lacks. `unavailable`: there is no video, and
 * `reasons` names why. Superseded frames are not a loss: the frame rate shows one frame per tick.
 */
export type RecordingEvidence = { status: 'complete' | 'partial' | 'unavailable'; reasons: EvidenceReason[] }

/**
 * The one message every recording ends with. Video time zero is the capture time `firstTimestampUs`; a frame
 * captured at `t` appears at `t - firstTimestampUs`, less every `shortenedByUs` of the gaps up to it, rounded to
 * the nearest frame. `gaps` lists the first 64 shortened gaps and `gapsShortened` counts them all.
 * `framesBeforeFirst` counts frames received before the first that are not in the video. `frameMap` says where
 * every frame went, by its id, in the order frames arrived, at most 200 000 of them and 64 MiB of JSON;
 * `frameMapOmitted` counts the rest. `captureGaps` lists the first 64 capture gaps the client reported;
 * `captureGapsReported` counts them all. `placedBy` says how the finished file was put at `path`: a hard link, or a copy where the filesystem has none.
 */
export type Ended = {
  type: 'ended'
  recordingId: string
  identity: RecordingIdentity
  status: EndStatus
  message: string
  path?: string
  partialPath?: string
  placedBy?: 'link' | 'copy'
  frames: FrameCounts
  firstTimestampUs?: number
  framesBeforeFirst: number
  gaps: Gap[]
  gapsShortened: number
  endClipped: boolean
  outputFrames: number
  durationUs: number
  bytesReceived: number
  bytesToEncoder: number
  queue: QueueStats
  captureGaps: CaptureGap[]
  captureGapsReported: number
  evidence: RecordingEvidence
  frameMapEntries: number
  frameMapOmitted: number
  frameMap: FrameMapEntry[]
  encoder?: EncoderExit
  finalizeMs?: number
}

/**
 * A frame of a frame sequence, as kept, fitted to the request; `bytes` are its image in `format`. `fate` is `pending`
 * while a running recording has not yet placed the frame: it is on screen until the next frame says for how long.
 * It is `unprocessed` when the recording ended before the frame was written to the encoder, as when the encoder
 * failed or the process shut down: the frame was captured and kept, and is in no video.
 */
export type SequenceFrame = {
  frameId: string
  actionId?: string
  observationId?: string
  captureUs: number
  fate: 'shown' | 'superseded' | 'pending' | 'unprocessed'
  sourceWidth: number
  sourceHeight: number
  width: number
  height: number
  format: FrameFormat
  byteLength: number
  bytes: Uint8Array
}

/**
 * A stretch of the interval with no kept frame, at least the request's `minGapUs` long, or the whole interval when
 * nothing in it was kept. `lost` counts frames that reached the process inside it but are not kept, by what became
 * of them: `queued` ones never reached the encoder thread, still waiting in a running recording or left waiting
 * when it ended; `notStored` ones were taken but not kept, the kept frames being full or failed. `captureGaps` are
 * the reasons the client gave for capture gaps that overlap it. A stretch with nothing lost and no capture gap
 * means no listed frame reached the process: it never means nothing appeared on the screen. Frames lost between
 * kept frames closer together than `minGapUs` are in no stretch; `inInterval` less `available` counts every frame
 * of the interval that is not kept. A recording lists at most 200 000 frames; later ones are in no count here, and
 * the sequence's `message` says from when.
 */
export type FrameStretch = {
  fromUs: number
  toUs: number
  lost: { dropped: number; undecodable: number; outOfOrder: number; outOfRange: number; duplicate: number; queued: number; notStored: number }
  captureGaps: string[]
}

/**
 * Why a frame sequence came back without frames. `not_kept`: the recording kept no frames. `released`: its kept
 * frames were removed. `busy`: the process had as many images to make as it queues. `stopped`: the process shut
 * down first. `store_failed`: the kept frames could not be read.
 */
export type FrameSequenceStatus = 'ok' | 'not_kept' | 'released' | 'busy' | 'stopped' | 'store_failed'

/**
 * A frame sequence's outcome. `inInterval` counts every listed frame that reached the process with a capture time in
 * the interval, whatever became of it; `available` how many of them are kept. `message`, on an `ok` sequence, says
 * why it may lack frames the interval held: kept frames that could not be read back, kept frames that stopped being
 * stored, or frames past the most a recording lists. `omitted` counts kept frames left out
 * by the frame cap, the byte cap, or because they could not be decoded. Returned frames are never made up, and a
 * frame left out by the caps is no sign of what the screen showed.
 */
export type FrameSequence = {
  type: 'frames'
  requestId: string
  recordingId: string
  status: FrameSequenceStatus
  message?: string
  recording: 'running' | 'ended'
  fromUs: number
  toUs: number
  storedThroughUs?: number
  inInterval: number
  available: number
  frames: SequenceFrame[]
  omitted: { byCount: number; byBytes: number; undecodable: number }
  stretches: FrameStretch[]
  stretchesFound: number
  /** Omitted gap details across the recording, when their bounds may overlap this interval. */
  captureGapsOmitted?: number
}

/**
 * A recording's kept frames were removed: at the client's request, or as `limit` because more ended recordings
 * kept frames than the process allows, oldest first. A shutdown removes them all without this message; its `bye`
 * says so.
 */
export type Released = { type: 'released'; recordingId: string; reason: 'requested' | 'limit'; removed: string[] }

/** A file a lost recording or thumbnail left beside its output: a `.partial`, a `.copying` or kept frames. */
export type LeftoverFile = { path: string; kind: 'video_partial' | 'frame_store' | 'thumbnail_partial'; byteLength: number }

/**
 * What was found beside an output, and whether it was removed. `in_use`: a recording or thumbnail of this process
 * uses that output, so nothing was touched. `skipped` names paths that are not regular files, left alone.
 */
export type Leftovers = {
  type: 'leftovers'
  requestId: string
  status: 'ok' | 'in_use' | 'invalid'
  message?: string
  output: string
  files: LeftoverFile[]
  removed: boolean
  skipped: string[]
}

/** What the recorder's close says: how many recordings it stopped. */
export type Bye = { type: 'bye'; stopped: number; repliesDropped?: number }
