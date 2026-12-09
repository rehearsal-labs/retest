import type { OwnedPage, WriteRequest } from '../driver/contract.ts'
import type { CommandResult, PageCommand } from '../protocol/commands.ts'
import type { Variant } from '../protocol/variant.ts'
import { describeCommand } from '../protocol/commands.ts'
import { variantKey } from '../protocol/variant.ts'

/**
 * What verify learned of an attempt: its body's last write request, its last input step with a page check after it,
 * each with its redacted `subject`, and its longest check.
 */
export type AttemptFacts = { readonly write?: { readonly request: WriteRequest; readonly subject: string }; readonly input?: { readonly position: number; readonly subject: string }; readonly longestCheckMs: number }

/**
 * The one thing a mutant attempt breaks, its redacted `subject`, and the wait its checks get. A skipped step is found by
 * its position among the body's input steps, from 1.
 */
export type Mutant = ({ readonly name: 'network-fail'; readonly request: WriteRequest } | { readonly name: 'skip-action'; readonly position: number }) & { readonly subject: string; readonly checkWaitMs: number }

/**
 * How a run takes part in verify, by `mutationKey`: it records each attempt's facts, or runs each test's mutant. A
 * score's first run also watches each attempt's pages (`Watch`).
 */
export type Mutation = { readonly facts: Map<string, AttemptFacts>; readonly watch?: Watch } | { readonly mutants: ReadonlyMap<string, Mutant> }

/**
 * Told an attempt's pages before its body runs, with the run's redaction, it answers what to do once the body ended:
 * told the attempt's key and whether the body passed, while the pages are still open as the body left them.
 */
export type Watch = (pages: readonly OwnedPage[], redact: (text: string) => string) => Promise<(key: string, passed: boolean) => Promise<void>>

/** The key of a test's run on its targets, as its result names it. */
export function mutationKey(testId: string, variant: Readonly<Variant> | undefined): string {
  return `${testId}\n${variant === undefined ? '' : variantKey(variant)}`
}

/**
 * A mutant's check wait: the smaller of the configured wait and three times the longest wait a check needed in the
 * baseline, and never under one second, so an honest slow test is not killed by time alone.
 *
 * @example mutantWaitMs(5000, 120) // 1000
 */
export function mutantWaitMs(configuredMs: number, longestCheckMs: number): number {
  return Math.max(1000, Math.min(configuredMs, 3 * longestCheckMs))
}

// Input steps by command kind: click with dblclick and tap, fill with typing key by key and clear, press, check,
// uncheck, select and dragTo.
const inputKinds: ReadonlySet<string> = new Set(['click', 'tap', 'fill', 'clear', 'press', 'check', 'uncheck', 'select', 'dragTo'])

/**
 * One attempt's part in verify. The parent tells it each input step and passed page check of the test's body, in the
 * order they came, and each write request the body's pages sent; a mutant attempt also learns here which step it skips.
 */
export class AttemptMutation {
  readonly #mutant: Mutant | undefined
  readonly #steps: string[] = []
  #checkedSteps = 0
  #longestCheckMs = 0
  #write: WriteRequest | undefined

  constructor(mutant?: Mutant) {
    this.#mutant = mutant
  }

  /** A command of the body arrived: the answer it gets in place of being sent when this attempt skips it. */
  skipped(command: PageCommand): CommandResult | undefined {
    if (!inputKinds.has(command.kind)) return undefined
    this.#steps.push(describeCommand(command))
    return this.#mutant?.name === 'skip-action' && this.#mutant.position === this.#steps.length ? nothingChanged(command) : undefined
  }

  /** A check of the page passed after `durationMs`; `body` when the test's body made it, not a hook. */
  checked(durationMs: number, body: boolean): void {
    this.#longestCheckMs = Math.max(this.#longestCheckMs, durationMs)
    if (body) this.#checkedSteps = this.#steps.length
  }

  /** A write request a page of the test's body sent. */
  wrote(request: WriteRequest): void {
    this.#write = request
  }

  /** The facts, each subject passed through `redact`. */
  facts(redact: (text: string) => string): AttemptFacts {
    const step = this.#steps[this.#checkedSteps - 1]
    const write = this.#write
    return {
      ...(write === undefined ? {} : { write: { request: write, subject: redact(`${write.method} ${write.path}`) } }),
      ...(step === undefined ? {} : { input: { position: this.#checkedSteps, subject: redact(step) } }),
      longestCheckMs: this.#longestCheckMs,
    }
  }
}

// What a skipped step answers: what its kind's answer says when nothing changed.
function nothingChanged(command: PageCommand): CommandResult | undefined {
  switch (command.kind) {
    case 'check':
    case 'uncheck':
      return { ok: true, kind: command.kind, changed: false }
    case 'select':
      return { ok: true, kind: 'select', changed: false }
    case 'dragTo':
      return { ok: true, kind: 'dragTo', through: 'mouse' }
    case 'click':
    case 'tap':
    case 'fill':
    case 'clear':
    case 'press':
      return { ok: true, kind: command.kind }
    default:
      return undefined
  }
}
