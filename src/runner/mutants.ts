import type { OwnedPage, RequestResult, WriteRequest } from '../driver/contract.ts'
import type { CommandResult, PageCommand } from '../protocol/commands.ts'
import type { SourceLocation } from '../protocol/failures.ts'
import type { Variant } from '../protocol/variant.ts'
import { describeCommand } from '../protocol/commands.ts'
import { failure } from '../protocol/failures.ts'
import { formatLine } from '../protocol/location.ts'
import { variantKey } from '../protocol/variant.ts'

/**
 * What verify learned of an attempt's body: its last write request no route of the test answered, and its last input
 * step with a page check after it, by its position from 1 and its line; the longest wait of an assertion or inbox read
 * that passed; and, for a mutant, whether it acted and where the attempt failed first when that was not after it acted
 * in the body. `sentOnly` when a `toHaveSent` of the body that names no status passed, as it does before the server
 * answers. `redact` hides every secret the run knows when it is called, so a subject is redacted after the run.
 */
export type AttemptFacts = {
  readonly write?: { readonly app: string; readonly request: WriteRequest; readonly occurrence: number }
  readonly input?: { readonly position: number; readonly line: string; readonly step: string }
  readonly longestWaitMs: number
  readonly acted: boolean
  readonly failedFirst?: 'in a hook' | 'before the mutant acted'
  readonly sentOnly?: true
  readonly redact: (text: string) => string
}

/** The one thing a mutant attempt breaks, its redacted `subject`, and the wait its checks get. */
export type Mutant = ({ readonly name: 'network-fail'; readonly app: string; readonly request: WriteRequest; readonly occurrence?: number } | { readonly name: 'skip-action'; readonly position: number; readonly line: string }) & { readonly subject: string; readonly waitMs: number }

/**
 * How a run takes part in verify: it keeps each attempt's facts by `mutationKey`, and runs each test's mutant. A score's
 * first run also watches each attempt's pages (`Watch`).
 */
export type Mutation = { readonly facts: Map<string, AttemptFacts>; readonly mutants?: ReadonlyMap<string, Mutant>; readonly watch?: Watch }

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
 * A mutant's check wait: the smaller of the configured wait and three times the longest wait an assertion or an inbox
 * read needed in the first run, and never under one second, so an honest slow test is not killed by time alone.
 *
 * @example mutantWaitMs(5000, 120) // 1000
 */
export function mutantWaitMs(configuredMs: number, longestWaitMs: number): number {
  return Math.max(1000, Math.min(configuredMs, 3 * longestWaitMs))
}

// Input steps by command kind: click with dblclick and tap, fill with typing key by key and clear, press, check,
// uncheck, select, dragTo and a phone's swipe. A scroll and a read send the app no input.
const inputKinds: ReadonlySet<string> = new Set(['click', 'tap', 'fill', 'clear', 'press', 'check', 'uncheck', 'select', 'dragTo', 'swipe'])

/**
 * One attempt's part in verify. The running test tells it each input step of the body, each assertion and inbox read
 * that passed, each failure, and whether its body runs now; a mutant attempt skips its step, or fails its request, here.
 */
export class AttemptMutation {
  readonly mutant: Mutant | undefined
  readonly #steps: { readonly line: string; readonly step: string }[] = []
  readonly #writes: { readonly app: string; readonly request: WriteRequest; readonly routed: () => boolean; readonly status: (() => number | undefined) | undefined }[] = []
  #checkedSteps = 0
  #checkedWrites = 0
  #longestWaitMs = 0
  #acted = false
  #sentOnly = false
  #failedFirst: AttemptFacts['failedFirst'] | 'in the body' | undefined
  #inBody: () => boolean = () => false

  constructor(mutant?: Mutant) {
    this.mutant = mutant
  }

  /**
   * The test's pages, and how to know that its body runs, not a hook: only then is a request kept, in the first run, or
   * failed. Returns the functions that stop listening.
   */
  follow(pages: ReadonlyMap<string, Pick<OwnedPage, 'onWriteRequest'>>, inBody: () => boolean): (() => void)[] {
    this.#inBody = inBody
    if (this.mutant !== undefined) return []
    const kept = (app: string) => (request: WriteRequest, routed: () => boolean, status?: () => number | undefined): void => {
      if (inBody()) this.#writes.push({ app, request, routed, status })
    }
    return [...pages].flatMap(([app, page]) => page.onWriteRequest?.(kept(app)) ?? [])
  }

  /** Has the page of `app` fail the request of a network-fail mutant made on it, while the body runs. */
  failOn(app: string, page: Pick<OwnedPage, 'failRequests'>, timeoutMs: number): Promise<RequestResult> | undefined {
    const { mutant } = this
    if (mutant?.name !== 'network-fail' || mutant.app !== app) return undefined
    const target = mutant.occurrence === undefined ? mutant.request : { ...mutant.request, occurrence: mutant.occurrence }
    const fails = (seen?: number): boolean => {
      if (!this.#inBody()) return false
      if (seen === undefined || target.occurrence === undefined || seen === target.occurrence) this.#acted = true
      return true
    }
    return page.failRequests?.(target, fails, timeoutMs) ?? Promise.resolve({ ok: false, failure: failure('setup_failed', 'This page cannot answer a request itself, so verify could not fail its write requests.') })
  }

  /** An input step of the body arrived: the answer it gets in place of being sent when this attempt skips it. */
  skipped(command: PageCommand, location: SourceLocation | undefined): CommandResult | undefined {
    // A key held down or let up alone is half a press, not an input step.
    if (!inputKinds.has(command.kind) || (command.kind === 'press' && command.stroke !== undefined)) return undefined
    const line = location === undefined ? '' : formatLine(location)
    this.#steps.push({ line, step: describeCommand(command) })
    const { mutant } = this
    // A step at the first run's place on another line is another step, as when an earlier step came or went.
    if (mutant?.name !== 'skip-action' || mutant.position !== this.#steps.length || mutant.line !== line) return undefined
    this.#acted = true
    return nothingChanged(command)
  }

  /**
   * An assertion or an inbox read passed after `durationMs`; `afterStep` when it is a check of the page the body made,
   * and `sentOnly` when it is a `toHaveSent` of the body that names no status.
   */
  passed(durationMs: number, afterStep: boolean, sentOnly = false): void {
    this.#longestWaitMs = Math.max(this.#longestWaitMs, durationMs)
    if (afterStep) {
      this.#checkedSteps = this.#steps.length
      this.#checkedWrites = this.#writes.length
    }
    this.#sentOnly ||= sentOnly
  }

  /** A check or a step failed, `inHook` or in the body. Only a first failure after the mutant acted, in the body, is its doing. */
  failed(inHook: boolean): void {
    this.#failedFirst ??= inHook ? 'in a hook' : this.#acted ? 'in the body' : 'before the mutant acted'
  }

  facts(redact: (text: string) => string): AttemptFacts {
    const checked = this.#writes.slice(0, this.#checkedWrites)
    const index = checked.findLastIndex((each) => !each.routed() && (each.status?.() ?? 0) < 400)
    const write = index === -1 ? undefined : checked[index]
    const occurrence = write === undefined ? 0 : checked.slice(0, index + 1).filter((each) => each.app === write.app && !each.routed() && sameWrite(each.request, write.request)).length
    const input = this.#steps[this.#checkedSteps - 1]
    const failedFirst = this.#failedFirst === 'in the body' ? undefined : this.#failedFirst
    return {
      ...(write === undefined ? {} : { write: { app: write.app, request: write.request, occurrence } }),
      ...(input === undefined ? {} : { input: { position: this.#checkedSteps, ...input } }),
      longestWaitMs: this.#longestWaitMs,
      acted: this.#acted,
      ...(failedFirst === undefined ? {} : { failedFirst }),
      ...(this.#sentOnly ? { sentOnly: true } : {}),
      redact,
    }
  }
}

function sameWrite(one: WriteRequest, other: WriteRequest): boolean {
  return one.method === other.method && one.origin === other.origin && one.path === other.path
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
    case 'swipe':
      return { ok: true, kind: command.kind }
    default:
      return undefined
  }
}
