import type { ProcessExit } from '../shared/process-exit.ts'
import type { Bye, FrameFormat } from './protocol.ts'
import { encoderVariables, hostVariable } from './host.ts'

export type {
  CaptureGap,
  Ended,
  FrameFormat,
  FrameMapEntry,
  RecordingIdentity,
  Started,
  StartRecording,
} from './protocol.ts'
export { MAX_FRAME_BYTES, MAX_FRAME_ID_CHARACTERS } from './protocol.ts'

/** Paths needed by the media encoder, with a fixed locale and no application or judge credentials. */
export function mediaEnvironment(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const result: Record<string, string> = { LC_ALL: 'C' }
  for (const name of encoderVariables) {
    const value = hostVariable(env, name)
    if (value !== undefined) result[name] = value
  }
  return result
}

/** How the recorder closed, as the `media.closed` event reports it. */
export type MediaExit = ProcessExit & { forced: boolean; bye: Bye | undefined }

/**
 * What became of a frame handed to a recording. `sent`: the recording took it. `closed`: the recording is finishing or
 * over. `dropped` and `not_sent`: the recorder could not take it. The recording's own counts say what became of it next.
 */
export type FrameOutcome = 'sent' | 'dropped' | 'closed' | 'not_sent'

/**
 * A frame as the capture produced it. `frameId` names it within its recording, at most `MAX_FRAME_ID_CHARACTERS`
 * without control characters, and so may `actionId` or `observationId`, the action or look it belongs to.
 * `timestampUs` is a whole number of microseconds. `bytes` is written as it is, must not change until it is sent,
 * and holds at most `MAX_FRAME_BYTES`.
 */
export type Frame = { frameId: string; actionId?: string; observationId?: string; timestampUs: number; format: FrameFormat; bytes: Uint8Array }
