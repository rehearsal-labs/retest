// Places timestamped frames on a constant-rate video, as media/src/timeline.rs does for the Rust recorder, for the
// recorder that runs in Retest's own process over Playwright's ffmpeg (decision D37 of the round). Frames arrive
// whenever the page could be read, never on a fixed beat, while a video shows one frame per tick. Each frame stays on
// screen from its own moment until the next frame's, so the video keeps the timing of the capture. Time zero is the
// first frame's timestamp; a frame's moment is its timestamp rounded to the nearest tick. A pause longer than the
// maximum gap is shortened to it, so one long wait, or a frame stamped on another clock, cannot make the video hold one
// frame for hours; every shortening is reported, so video time still maps back to the run's clock. Placing stays here
// and never in ffmpeg: probe A3 measured that ffmpeg placing frames by their arrival puts 40 to 60 percent of video
// frames one tick off.

/**
 * Where a new frame goes. `first` starts the video. `supersedes`: it falls on the same tick as the frame on screen and
 * replaces it. `advances`: the frame on screen fills `repeat` ticks, then the new frame takes over.
 */
export type Placement = { readonly kind: 'first' } | { readonly kind: 'supersedes' } | { readonly kind: 'advances'; readonly repeat: number }

/** Where a frame went, and by how many microseconds the pause before it was shortened, zero when it was not. */
export type Placed = { readonly placement: Placement; readonly shortenedUs: number }

/** How many ticks the last frame fills, and whether its end was moved back to the limit or the longest gap. */
export type Finished = { readonly ticks: number; readonly clipped: boolean }

/**
 * Frames placed on the ticks of a video at `fps` frames a second, with pauses longer than `maxGapUs` shortened.
 *
 * @example const timeline = new Timeline(10, 10_000_000); timeline.place(1_000_000); timeline.place(1_400_000).placement // { kind: 'advances', repeat: 4 }
 */
export class Timeline {
  readonly #fps: number
  readonly #maxGapUs: number
  #originUs: number | undefined
  #lastUs = 0
  // Capture time taken out of the video by shortened gaps so far.
  #shortenedUs = 0
  // The tick of the frame on screen, which is not yet written.
  #heldTick = 0

  constructor(fps: number, maxGapUs: number) {
    this.#fps = Math.max(1, Math.floor(fps))
    this.#maxGapUs = Math.max(0, maxGapUs)
  }

  /** The first frame's timestamp, video time zero, once a frame was placed. */
  get originUs(): number | undefined {
    return this.#originUs
  }

  /** The tick the frame on screen holds from. */
  get heldTick(): number {
    return this.#heldTick
  }

  /** Places a frame. Timestamps must not go backwards; the caller refuses one that does. */
  place(timestampUs: number): Placed {
    if (this.#originUs === undefined) {
      this.#originUs = timestampUs
      this.#lastUs = timestampUs
      this.#heldTick = 0
      return { placement: { kind: 'first' }, shortenedUs: 0 }
    }
    const shortenedUs = Math.max(0, Math.max(0, timestampUs - this.#lastUs) - this.#maxGapUs)
    this.#shortenedUs += shortenedUs
    this.#lastUs = timestampUs
    const tick = this.#tick(timestampUs)
    if (tick <= this.#heldTick) return { placement: { kind: 'supersedes' }, shortenedUs }
    const repeat = tick - this.#heldTick
    this.#heldTick = tick
    return { placement: { kind: 'advances', repeat }, shortenedUs }
  }

  /**
   * How many ticks the last frame fills: until `endTimestampUs` when it is later, and at least one, with the end moved
   * back to `limitUs` or the longest gap after the last frame, whichever is earlier. No ticks when no frame was placed.
   */
  finish(endTimestampUs: number | undefined, limitUs: number): Finished {
    if (this.#originUs === undefined) return { ticks: 0, clipped: false }
    if (endTimestampUs === undefined) return { ticks: 1, clipped: false }
    const latest = Math.min(limitUs, this.#lastUs + this.#maxGapUs)
    const clipped = endTimestampUs > latest
    const endTick = this.#tick(Math.min(endTimestampUs, latest))
    return { ticks: Math.max(1, endTick - this.#heldTick), clipped }
  }

  /** The length of `frames` ticks in whole microseconds. */
  durationUs(frames: number): number {
    return Math.floor((frames * 1_000_000) / this.#fps)
  }

  /** The most ticks a recording of `durationUs` can fill: every tick it covers, and the last frame's own. */
  ticksWithin(durationUs: number): number {
    return Math.floor((durationUs * this.#fps) / 1_000_000) + 1
  }

  /** The video time, in whole microseconds, at which tick `tick` starts. */
  tickStartUs(tick: number): number {
    return this.durationUs(tick)
  }

  #tick(timestampUs: number): number {
    const origin = this.#originUs ?? timestampUs
    const elapsed = Math.max(0, Math.max(0, timestampUs - origin) - this.#shortenedUs)
    return Math.floor((elapsed * this.#fps + 500_000) / 1_000_000)
  }
}
