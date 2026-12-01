import type { WebEngine, WebRuntime } from '../../browser/contract.ts'
import type { PlaywrightLaunch } from '../choice.ts'
import { registerMeasureEngine } from './capture-measure.ts'
import { registerGuardEngine } from './guard.ts'
import { loadPlaywright } from './library.ts'
import { pageOpener } from './page.ts'
import { registerFilesFinder } from './page-events-files.ts'
import { registerFieldFinder } from './pictures-fields.ts'
import { registerMaskFinder } from './pictures-mask.ts'
import { startBrowser } from './runtime.ts'

// The Playwright driver as the runner, the agent host and the tests start it. Nothing else of the folder is imported
// from outside it, except the Electron lane's launcher, which the browser pool starts an Electron target with.

export { PlaywrightBrowser } from './runtime.ts'
export { launchElectron } from './electron.ts'
// Lane D5: Playwright's devices by name, which the browser pool reads for a target that names one.
export { nearestDevice, playwrightDevice } from './browsers-context.ts'

/**
 * Starts a browser of `options.engine` on the Playwright driver within `timeoutMs`, whose every page opens in a browser
 * context of its own. Throws a `LaunchError` that names the problem.
 *
 * @example const browser = await launchPlaywright({ engine: 'firefox', headless: true, logFile: 'logs/browser.log' }, 30_000)
 */
export async function launchPlaywright(options: PlaywrightLaunch, timeoutMs: number): Promise<WebRuntime> {
  // Lane B3: Retest's finder of a file input's files is in every document of every page, so it is registered first.
  await registerFilesFinder()
  // Lane B5's layout measure, lane B6's guard on input and lane D7's read of the field a secret is typed into, for the
  // same reason.
  await registerMeasureEngine()
  await registerGuardEngine()
  await registerFieldFinder()
  await registerMaskFinder()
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
