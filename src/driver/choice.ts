import type { WebEngine, WebRuntime } from '../browser/contract.ts'

// Which driver runs a run's web targets. Until the old drivers are deleted, one switch chooses: unset, every web target
// runs on Retest's own driver for its engine, as before the Playwright driver existed; RETEST_DRIVER=playwright moves
// every web target onto the Playwright driver. Nothing in this file loads Playwright.

/** The drivers web targets can run on: Retest's own, one for each engine, or Playwright's, for all three engines. */
export type WebDriverName = 'retest' | 'playwright'

/** The driver `RETEST_DRIVER` chose, or why its value names none. */
export type WebDriverChoice = { readonly ok: true; readonly driver: WebDriverName } | { readonly ok: false; readonly message: string }

/**
 * Reads the switch. Unset or empty, Retest's own drivers run the web targets; `playwright` moves them onto the Playwright
 * driver; any other value names no driver and is refused by name, so a typo never runs the old drivers in silence.
 *
 * @example webDriverChoice({ RETEST_DRIVER: 'playwright' }) // { ok: true, driver: 'playwright' }
 */
export function webDriverChoice(environment: Readonly<Record<string, string | undefined>> = process.env): WebDriverChoice {
  const value = environment['RETEST_DRIVER']
  if (value === undefined || value === '') return { ok: true, driver: 'retest' }
  if (value === 'playwright') return { ok: true, driver: 'playwright' }
  return {
    ok: false,
    message: `RETEST_DRIVER is ${JSON.stringify(value)}, and the only driver it can name is playwright. Set RETEST_DRIVER=playwright, or leave it unset to run Retest's own drivers.`,
  }
}

/**
 * How a browser starts on the Playwright driver: its engine; the program to start, a channel of Chrome or Edge, or
 * Playwright's own build of the engine when there is neither; whether it shows a window; where Retest's own lines about
 * it go; the environment variables its process must not see; and how a line is redacted before it is written.
 */
export type PlaywrightLaunch = {
  readonly engine: WebEngine
  readonly executablePath?: string
  /** Lane D5: a Chromium channel by Playwright's name, such as `chrome-beta` or `msedge`, which Playwright finds where it installs. */
  readonly channel?: string
  readonly headless: boolean
  readonly logFile: string
  readonly hiddenVariables?: readonly string[]
  readonly redact?: (text: string) => string
  /** Lane D9: the browser is launched for one raw test alone, and can share itself with that test's process. */
  readonly shareable?: true
}

/** Starts a browser on the Playwright driver within `timeoutMs`, throwing a `LaunchError` that names the problem. */
export type LaunchPlaywright = (options: PlaywrightLaunch, timeoutMs: number) => Promise<WebRuntime>
