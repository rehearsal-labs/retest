import type { InputDispatch } from '../contract.ts'
import type { GuardRecord } from './guard.ts'
import type { InputAction } from './input-state.ts'
import { setTimeout as sleep } from 'node:timers/promises'
import { Deadline, monotonicClock } from '../../protocol/deadline.ts'
import { inputAfterFailure } from './input-state.ts'

/** Thrown when a call's time ran out in Retest's own wait, before or around a Playwright call that takes no time limit. */
export class DeadlineReached extends Error {
  override readonly name = 'DeadlineReached'
}

/**
 * Which Playwright action's call log tells how far input got when a hand-over fails: the action itself, or a function
 * asked at the failure, for a hand-over of several calls whose reading depends on how far they got.
 */
export type InputReadingOf = InputAction | (() => InputAction | undefined)

/** What every Playwright call that takes them is given: the time left, never zero, and the signal that stops it. */
export type CallLimits = { readonly timeout: number; readonly signal?: AbortSignal }

/**
 * One command as the driver runs it: its deadline, the signal that stops it, the token a navigation it starts carries
 * back, and how far its input got. Every Playwright call inside it takes its time from here: what is left of the
 * command's budget, at least one millisecond, since Playwright reads a time limit of zero as no limit at all.
 */
export class Call {
  readonly deadline: Deadline
  readonly signal: AbortSignal | undefined
  readonly commandToken: number | undefined
  readonly startedAt: number
  #input: InputDispatch = 'not_sent'
  #guard: GuardRecord | undefined
  #focusSent = false

  constructor(options: { readonly timeoutMs: number; readonly signal?: AbortSignal | undefined; readonly commandToken?: number | undefined }) {
    this.startedAt = monotonicClock()
    this.signal = options.signal
    this.commandToken = options.commandToken
    this.deadline = new Deadline(options.timeoutMs, { signal: options.signal, startedAt: this.startedAt })
  }

  /** How far the command's input has got so far. */
  get input(): InputDispatch {
    return this.#input
  }

  /**
   * What the guard on input did for the command's input, over every input it sent through the guard: the events it
   * stopped, where the first would have gone, and whether it was in place in every document the input went to (D28).
   * Undefined for a command that sent no input through the guard.
   */
  get guard(): GuardRecord | undefined {
    return this.#guard
  }

  /** Adds what the guard did for one input of the command to `guard`. */
  noteGuard(record: GuardRecord): void {
    const before = this.#guard
    const erased = before?.erased === true || record.erased === true ? { erased: true as const } : {}
    this.#guard = before === undefined ? record : { stoppedEvents: before.stoppedEvents + record.stoppedEvents, landedOn: before.landedOn ?? record.landedOn, inPlace: before.inPlace && record.inPlace, ...erased }
  }

  /**
   * True once Retest focused the element for the command's input, which the page hears though no input was sent yet
   * (review finding 7).
   */
  get focusSent(): boolean {
    return this.#focusSent
  }

  /** Notes that Retest focused the element for the command's input. */
  noteFocus(): void {
    this.#focusSent = true
  }

  /** True once input may have reached the page: from the moment an action was handed to Playwright. */
  get inputSent(): boolean {
    return this.#input !== 'not_sent'
  }

  /** The limits for the next Playwright call: the time left, at least one millisecond, and the command's signal. */
  get limits(): CallLimits {
    const timeout = this.deadline.commandTimeoutMs
    return this.signal === undefined ? { timeout } : { timeout, signal: this.signal }
  }

  /**
   * Hands an action to Playwright, whose own wait for the element runs inside the time left. From the hand-over the
   * input counts as unknown until Playwright answers that it is done; a failure after it is read by `inputAfterFailure`
   * from the call log of `action`, the Playwright action `act` calls, and stays unknown without one. Nothing is handed
   * over once the time is up or the signal has fired.
   */
  async handOver<T>(act: (limits: CallLimits) => Promise<T>, action?: InputReadingOf): Promise<T> {
    this.signal?.throwIfAborted()
    if (this.deadline.reached) throw new DeadlineReached('The time ran out before Retest handed the action over.')
    this.#input = 'unknown'
    try {
      const value = await act(this.limits)
      this.#input = 'sent'
      return value
    } catch (error) {
      this.#input = inputAfterFailure(error, typeof action === 'function' ? action() : action)
      throw error
    }
  }

  /**
   * Bounds a Playwright call that takes no time limit of its own, such as a read in the page, by the time left and
   * the signal. The call itself goes on when the bound ends, and anything it rejects with afterwards is dropped.
   */
  within<T>(work: Promise<T>): Promise<T> {
    work.catch(() => undefined)
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => finish(() => reject(new DeadlineReached('The time ran out while Retest waited for the browser.'))), this.deadline.waitToEndMs)
      const abort = (): void => finish(() => reject(this.signal?.reason))
      const finish = (settle: () => void): void => {
        clearTimeout(timer)
        this.signal?.removeEventListener('abort', abort)
        settle()
      }
      if (this.signal?.aborted === true) return abort()
      this.signal?.addEventListener('abort', abort, { once: true })
      work.then((value) => finish(() => resolve(value)), (error: unknown) => finish(() => reject(error)))
    })
  }

  /** Waits a pause before the next look, never past the deadline, and wakes when the signal fires. */
  async pause(pauseMs: number): Promise<void> {
    const wait = Math.min(pauseMs, this.deadline.waitToEndMs)
    if (wait <= 0) return
    try {
      await sleep(wait, undefined, this.signal === undefined ? {} : { signal: this.signal })
    } catch {
      // The signal fired: the caller reads it next.
    }
  }

  /**
   * Waits out what is left of the budget, so a command that failed as out of time never answers before its time is up.
   * Playwright's timer can fire a fraction of a millisecond early.
   */
  async outlast(): Promise<void> {
    while (!this.deadline.reached && this.signal?.aborted !== true) await this.pause(this.deadline.waitToEndMs)
  }
}
