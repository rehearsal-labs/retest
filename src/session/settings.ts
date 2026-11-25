import type { Failure } from '../protocol/failures.ts'
import { describeValue } from '../protocol/schema.ts'
import { maxTimeout } from '../protocol/timeouts.ts'
import { refusal } from './wire.ts'

// How long a session opened through the holder lives: thirty minutes with no call, two hours whatever happens. Both are
// settings, read from the environment of the call that starts the holder. They are the holder's own agent host
// timeouts; the library's defaults for other callers stay as they are.

/** `idleMs`: how long a session, and the holder, wait for a call. `holdMs`: how long a session may stay open. */
export type HolderSettings = { readonly idleMs: number; readonly holdMs: number }

export const defaultHolderSettings: HolderSettings = Object.freeze({ idleMs: 30 * 60_000, holdMs: 2 * 60 * 60_000 })

/** The variable that sets how long a session waits for a call, in milliseconds. */
export const idleVariable = 'RETEST_SESSION_IDLE_MS'

/** The variable that sets how long a session may stay open, in milliseconds. */
export const holdVariable = 'RETEST_SESSION_HOLD_MS'

export type ReadSettings = { readonly ok: true; readonly settings: HolderSettings } | { readonly ok: false; readonly failure: Failure }

/**
 * The holder's settings from an environment: each variable that is set, or its default. A value that is not a whole
 * number of milliseconds from 1 is refused by name.
 *
 * @example readHolderSettings({ RETEST_SESSION_IDLE_MS: '600000' }) // { ok: true, settings: { idleMs: 600000, holdMs: 7200000 } }
 */
export function readHolderSettings(env: Readonly<Record<string, string | undefined>>): ReadSettings {
  const problems: string[] = []
  const read = (name: string, fallback: number): number => {
    const text = env[name]
    if (text === undefined || text === '') return fallback
    const value = /^[1-9]\d*$/.test(text) ? Number(text) : Number.NaN
    if (Number.isSafeInteger(value) && value <= maxTimeout) return value
    problems.push(`${name} must be a whole number of milliseconds from 1 to ${maxTimeout}, and it is ${describeValue(text)}.`)
    return fallback
  }
  const settings = { idleMs: read(idleVariable, defaultHolderSettings.idleMs), holdMs: read(holdVariable, defaultHolderSettings.holdMs) }
  if (problems.length === 0) return { ok: true, settings }
  return { ok: false, failure: refusal('usage', problems.join(' '), 'holder-settings') }
}
