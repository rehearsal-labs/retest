import type { WebEngine, WebRuntime } from '../browser/contract.ts'

// How the runner and the agent host start a browser on the Playwright driver, the one driver of every web target.
// Nothing in this file loads Playwright.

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
