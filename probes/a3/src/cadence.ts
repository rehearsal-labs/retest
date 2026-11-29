// Retest's cadence and placement, written again over Playwright's frames: what a recorder without the media process
// would do in Retest's own process. The cadence is `ChromiumFrameSource.#offer` in src/browser/capture.ts; the placement
// is media/src/timeline.rs.

/** A frame as the probe keeps it: when it reached the probe on the run's clock, Playwright's own stamp, its bytes. */
export type Arrived = {
  readonly arrivalUs: number
  readonly arrivalEpochMs: number
  readonly timestamp: number
  readonly bytes: Buffer
  readonly viewportWidth: number
  readonly viewportHeight: number
}

/**
 * Hands over at most one frame each `1/fps` of a second. A frame that comes sooner waits for its turn, and a newer frame
 * that comes before then takes its place and the older is counted as superseded. A frame keeps its own arrival stamp.
 */
export class Cadence {
  readonly #intervalUs: number
  readonly #clock: () => number
  readonly #deliver: (frame: Arrived) => void
  #handedOverUs: number | undefined
  #waiting: Arrived | undefined
  #timer: NodeJS.Timeout | undefined
  superseded = 0

  constructor(fps: number, clock: () => number, deliver: (frame: Arrived) => void) {
    this.#intervalUs = Math.round(1_000_000 / fps)
    this.#clock = clock
    this.#deliver = deliver
  }

  offer(frame: Arrived): void {
    const due = this.#handedOverUs === undefined ? frame.arrivalUs : this.#handedOverUs + this.#intervalUs
    if (frame.arrivalUs >= due) {
      this.#clearTimer()
      if (this.#waiting !== undefined) this.superseded += 1
      this.#waiting = undefined
      this.#handOver(frame, frame.arrivalUs)
      return
    }
    if (this.#waiting !== undefined) this.superseded += 1
    this.#waiting = frame
    if (this.#timer !== undefined) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      this.flush()
    }, Math.max(1, Math.ceil((due - frame.arrivalUs) / 1000)))
  }

  /** Hands over the frame waiting for its turn, if there is one. */
  flush(): void {
    this.#clearTimer()
    const waiting = this.#waiting
    this.#waiting = undefined
    if (waiting !== undefined) this.#handOver(waiting, Math.max(waiting.arrivalUs, this.#clock()))
  }

  #handOver(frame: Arrived, atUs: number): void {
    this.#handedOverUs = atUs
    this.#deliver(frame)
  }

  #clearTimer(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
  }
}

/**
 * Which handed-over frame each tick of a constant-rate video shows. Video time zero is the first frame's stamp; a frame
 * falls on its stamp rounded to the nearest tick; a later frame on the same tick replaces the one there; each frame
 * holds until the next one's tick; the last holds until `endUs`, for one tick at least.
 */
export function placeOnTicks(stampsUs: readonly number[], fps: number, endUs: number): number[] {
  const [zero] = stampsUs
  if (zero === undefined) return []
  const tickOf = (us: number): number => Math.round(((us - zero) * fps) / 1_000_000)
  const shown: number[] = []
  stampsUs.forEach((stamp, index) => {
    const tick = tickOf(stamp)
    const last = shown.length - 1
    if (last >= 0 && tick <= last) {
      shown[last] = index
      return
    }
    const holding = shown[last] ?? index
    while (shown.length < tick) shown.push(holding)
    shown.push(index)
  })
  const final = shown.at(-1) ?? 0
  const until = Math.max(shown.length, tickOf(endUs))
  while (shown.length < until) shown.push(final)
  return shown
}
