import type { Engine } from '../../fixtures/conformance/config.ts'
import { browserPath } from '../support/test-browser.ts'

// Which engines this machine runs the conformance cases on: Chrome from RETEST_TEST_BROWSER or Google Chrome where
// macOS installs it, and Firefox and WebKit as Playwright's own builds, on every system. A missing browser fails the
// gate, unless RETEST_CONFORMANCE_OPT_OUT names its engine; such an engine is reported as not verified, by name, and
// never counted as passing.

export { engines, type Engine } from '../../fixtures/conformance/config.ts'

/** How each engine is named in reports. */
export const engineNames: Readonly<Record<Engine, string>> = { chrome: 'Chrome', firefox: 'Firefox', webkit: 'WebKit' }

/** The name the run gives each engine's target, as its failures write it: a target on its own is named after its browser. */
export const targetNames: Readonly<Record<Engine, string>> = { chrome: 'chromium', firefox: 'firefox', webkit: 'webkit' }

/** The variable that opts engines out of a run by name, such as `firefox,webkit`. */
export const optOutVariable = 'RETEST_CONFORMANCE_OPT_OUT'

/**
 * An engine the machine has, with the executable the configs are given, what each run's environment needs to start
 * it, and anything about how it was started that a reader of the results must know; or the reason it is not
 * available, which is `excused` when a variable opted it out by name, and otherwise fails the gate.
 */
export type EngineSetup =
  | { readonly available: true; readonly executable?: string; readonly environment: Readonly<Record<string, string>>; readonly notes: readonly string[] }
  | { readonly available: false; readonly reason: string; readonly excused: boolean }

/**
 * The engines RETEST_CONFORMANCE_OPT_OUT names, or the failure that says which name it does not take.
 *
 * @example optedOut({ RETEST_CONFORMANCE_OPT_OUT: 'webkit' }) // { ok: true, engines: ['webkit'] }
 */
export function optedOut(env: NodeJS.ProcessEnv = process.env): { ok: true; engines: readonly Engine[] } | { ok: false; message: string } {
  const named = (env[optOutVariable] ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '')
  // Chrome is the engine every other is compared with, so it is never opted out.
  const known = named.flatMap((name): Engine[] => (name === 'firefox' || name === 'webkit' ? [name] : []))
  const unknown = named.filter((name) => !known.some((engine) => engine === name))
  if (unknown.length > 0) return { ok: false, message: `${optOutVariable} names ${unknown.join(', ')}: it takes firefox or webkit, and Chrome always runs.` }
  return { ok: true, engines: known }
}

/** Whether the machine can run the cases on `engine`, before any run tries. */
export function engineSetup(engine: Engine): EngineSetup {
  const optOut = optedOut()
  if (!optOut.ok) return { available: false, reason: optOut.message, excused: false }
  if (optOut.engines.includes(engine)) return { available: false, reason: `Not verified: ${optOutVariable} opts ${engineNames[engine]} out of this run.`, excused: true }
  if (engine === 'chrome') {
    try {
      return { available: true, executable: browserPath(), environment: {}, notes: [] }
    } catch (error) {
      return { available: false, reason: error instanceof Error ? error.message : String(error), excused: false }
    }
  }
  // Playwright's own Firefox and WebKit builds, on every system, which the driver finds itself.
  return { available: true, environment: {}, notes: [`The Playwright driver ran Playwright's own ${engineNames[engine]} build.`] }
}
