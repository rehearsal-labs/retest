import type { WebEngine, WebRuntime } from '../../browser/contract.ts'
import type { PlaywrightLaunch } from '../choice.ts'
import { loadPlaywright } from './library.ts'
import { pageOpener } from './page.ts'
import { startBrowser } from './runtime.ts'

// The Playwright driver as the runner, the agent host and the tests start it. Nothing else of the folder is imported
// from outside it, except the Electron lane's refusal, which the browser pool asks for an Electron target.

export { PlaywrightBrowser } from './runtime.ts'
export { electronRefusal } from './electron.ts'

/**
 * Starts a browser of `options.engine` on the Playwright driver within `timeoutMs`, whose every page opens in a browser
 * context of its own. Throws a `LaunchError` that names the problem.
 *
 * @example const browser = await launchPlaywright({ engine: 'firefox', headless: true, logFile: 'logs/browser.log' }, 30_000)
 */
export function launchPlaywright(options: PlaywrightLaunch, timeoutMs: number): Promise<WebRuntime> {
  return startBrowser(options, timeoutMs, pageOpener)
}

/**
 * Where Playwright's own build of an engine is on this machine, installed or not, as Playwright starts it when no
 * program is named.
 *
 * @example await playwrightExecutable('webkit') // '/home/ada/.cache/ms-playwright/webkit-2388/pw_run.sh'
 */
export async function playwrightExecutable(engine: WebEngine): Promise<string> {
  return (await loadPlaywright())[engine].executablePath()
}
