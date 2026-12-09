import type { LaunchOptions, OwnedBrowser, WebEngine, WebRuntime, WebRuntimeIdentity } from '../driver/contract.ts'
import { webRuntimeIdentity } from '../driver/contract.ts'
import { isPlainObject } from '../protocol/schema.ts'

// Where agent sessions run: targets the host names, each on one web engine, launched by the Playwright driver. A
// session asks for a target and its engine by name, and an engine is never run in another's place: a target on another
// engine, an engine with no launcher, or a browser that reports another engine than its target's is refused by name.

/**
 * A browser an agent host may start sessions in: its engine, the executable that starts it or, for Chrome and Edge, the
 * Chromium channel by Playwright's name, which Playwright finds where it installs, as a run's Chrome and Edge targets
 * start; and whether it shows a window, which it does not by default.
 *
 * @example const target: AgentTarget = { engine: 'chromium', executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' }
 * @example const target: AgentTarget = { engine: 'chromium', channel: 'chrome' }
 */
export type AgentTarget =
  | { readonly engine: WebEngine; readonly executablePath: string; readonly headless?: boolean }
  | { readonly engine: 'chromium'; readonly channel: string; readonly headless?: boolean }

/** The Chromium channels a target may name, by Playwright's names. */
export const agentChannels: readonly string[] = ['chrome', 'chrome-beta', 'chrome-dev', 'chrome-canary', 'msedge', 'msedge-beta', 'msedge-dev', 'msedge-canary']

/** Starts a browser of one engine within `timeoutMs`, throwing a `LaunchError` that names the problem when it cannot. */
export type AgentLauncher = (options: LaunchOptions, timeoutMs: number) => Promise<OwnedBrowser>

/** A launcher for each engine a host starts; an engine left out has the driver's own. */
export type AgentLaunchers = Readonly<Partial<Record<WebEngine, AgentLauncher>>>

/** Each engine's launcher: the Playwright driver, starting the program the target names. */
export const driverLaunchers: Readonly<Record<WebEngine, AgentLauncher>> = {
  chromium: (options, timeoutMs) => launchOn('chromium', options, timeoutMs),
  firefox: (options, timeoutMs) => launchOn('firefox', options, timeoutMs),
  webkit: (options, timeoutMs) => launchOn('webkit', options, timeoutMs),
}

/**
 * The launcher of a Chromium channel: Playwright starts the Chrome or Edge it installs under that name, as a run's pool
 * starts a Chrome or Edge target (browser-pool.ts).
 *
 * @example await channelLauncher('chrome')(options, 60_000)
 */
export function channelLauncher(channel: string): AgentLauncher {
  return async (options, timeoutMs) => {
    const { launchPlaywright } = await import('../driver/playwright/index.ts')
    const hidden = options.hiddenVariables === undefined ? {} : { hiddenVariables: options.hiddenVariables }
    const redact = options.redact === undefined ? {} : { redact: options.redact }
    return launchPlaywright({ engine: 'chromium', channel, headless: options.headless, logFile: options.logFile, ...hidden, ...redact }, timeoutMs)
  }
}

async function launchOn(engine: WebEngine, options: LaunchOptions, timeoutMs: number): Promise<OwnedBrowser> {
  const { launchPlaywright, playwrightExecutable } = await import('../driver/playwright/index.ts')
  const hidden = options.hiddenVariables === undefined ? {} : { hiddenVariables: options.hiddenVariables }
  const redact = options.redact === undefined ? {} : { redact: options.redact }
  // Playwright's own build starts as a run's does, with no program named, so a headless Chromium is the headless shell.
  const named = options.executablePath === (await playwrightExecutable(engine)) ? {} : { executablePath: options.executablePath }
  return launchPlaywright({ engine, ...named, headless: options.headless, logFile: options.logFile, ...hidden, ...redact }, timeoutMs)
}

/**
 * The engine a browser says it runs, when it says: a web runtime states its engine in its identity; a browser that
 * states none is taken as its launcher's.
 *
 * @example statedEngine(firefoxBrowser) // 'firefox'
 */
export function statedEngine(browser: OwnedBrowser): WebEngine | undefined {
  return isWebRuntime(browser) ? browser.identity.engine : undefined
}

/**
 * The identity of the browser a session runs on: the one a web runtime reports, or one read from what the browser
 * reported at launch under the engine its launcher drives.
 *
 * @example runtimeIdentity(browser, 'chromium').engine // 'chromium'
 */
export function runtimeIdentity(browser: OwnedBrowser, engine: WebEngine): WebRuntimeIdentity {
  return isWebRuntime(browser) ? browser.identity : webRuntimeIdentity(browser, engine)
}

/** Whether a browser is a web runtime, which states its identity. */
function isWebRuntime(browser: OwnedBrowser): browser is WebRuntime {
  return 'identity' in browser && isPlainObject(browser.identity) && browser.identity['kind'] === 'web'
}
