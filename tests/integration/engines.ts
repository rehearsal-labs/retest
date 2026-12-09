import type { LaunchOptions, OwnedBrowser } from '../../src/driver/contract.ts'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { endGroup } from '../../src/driver/playwright/runtime.ts'
import { browserPath } from '../support/test-browser.ts'

// One place that says which web engine an integration test drives, so a suite written against Chromium runs unchanged
// on another engine: a file such as `firefox-browser-actions.test.ts` sets RETEST_TEST_ENGINE and imports the suites,
// whose harness launches, configures and names the browser through `engineUnderTest()`. Assertions never branch on the
// engine. Every engine runs on the Playwright driver: Chromium at the test browser's path, Firefox and WebKit as
// Playwright's own builds, on every system.

/** The web engines the integration tests can drive. */
export type EngineName = 'chromium' | 'firefox' | 'webkit'

/**
 * How a test launches an engine's browser: where its log goes, whether it shows, and how its output is redacted when a
 * test asks. The engine knows its executable.
 */
export type EngineLaunch = Pick<LaunchOptions, 'logFile' | 'headless' | 'redact' | 'redactStream'>

/**
 * One engine as the integration tests use it. `launch` starts its browser for a test that drives the driver directly.
 * `target` is a config target on the engine as TypeScript source, with `settings` (source too, such as
 * `baseUrl: 'http://127.0.0.1:4173'`) inside it; `build` picks the second distinct build a test asks for, where the
 * machine has one, and the same build otherwise. `secondBuild` is `distinct` only for an engine whose second target is
 * another build; a test that asks for two builds on any other engine runs one build twice, and must say so.
 * `environment` is what a `retest` process needs to start this engine on this machine, beside its config.
 */
export type TestEngine = {
  readonly name: EngineName
  readonly label: string
  launch(options: EngineLaunch, timeoutMs: number): Promise<OwnedBrowser>
  /** Ends a browser the test launched at once, as a crash would: its process group, which Playwright starts as a group of its own. */
  crash(browser: OwnedBrowser): void | Promise<void>
  target(settings?: string, build?: 'first' | 'second'): string
  readonly secondBuild?: 'distinct'
  readonly environment: Readonly<Record<string, string>>
}

const defaultSecondChromium = join(
  homedir(),
  'Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
)

// Chromium at the test browser's path, as a run finds it, and Firefox and WebKit as Playwright's own builds, so their
// targets name no program.
function engine(name: EngineName, label: string): TestEngine {
  const second = name === 'chromium' ? { secondBuild: 'distinct' as const } : {}
  return {
    name,
    label,
    launch: (options, timeoutMs) => {
      const program = name === 'chromium' ? { executablePath: browserPath() } : {}
      const redact = options.redact === undefined ? {} : { redact: options.redact }
      return launchPlaywright({ engine: name, ...program, headless: options.headless, logFile: options.logFile, ...redact }, timeoutMs)
    },
    crash: (browser) => endGroup(browser.pid),
    target: (settings, build) => (name === 'chromium' ? chromiumTarget(settings, build) : `{ browser: '${name}', ${settings ?? ''} }`),
    ...second,
    environment: {},
  }
}

function chromiumTarget(settings: string | undefined, build: 'first' | 'second' | undefined): string {
  if (build !== 'second') return `chrome({ ${settings ?? ''} })`
  const second = process.env['RETEST_TEST_SECOND_BROWSER'] || defaultSecondChromium
  if (!existsSync(second)) throw new Error(`No second browser to test with: set RETEST_TEST_SECOND_BROWSER, or unpack Chrome for Testing at ${defaultSecondChromium}`)
  return `chromium({ executablePath: ${JSON.stringify(second)}, ${settings ?? ''} })`
}

const engines: Readonly<Record<EngineName, TestEngine>> = {
  chromium: engine('chromium', 'Chrome'),
  firefox: engine('firefox', 'Firefox'),
  webkit: engine('webkit', 'WebKit'),
}

/**
 * The engine the integration tests drive: RETEST_TEST_ENGINE, or Chromium when it is unset.
 *
 * @example engineUnderTest().name // 'chromium'
 */
export function engineUnderTest(): TestEngine {
  const named = process.env['RETEST_TEST_ENGINE'] ?? 'chromium'
  const found = Object.entries(engines).find(([name]) => name === named)?.[1]
  if (found === undefined) throw new Error(`RETEST_TEST_ENGINE names ${JSON.stringify(named)}, and the integration tests have no such engine: ${Object.keys(engines).join(', ')}.`)
  return found
}

/**
 * The engine of that name, whatever RETEST_TEST_ENGINE says.
 *
 * @example engineNamed('webkit').label // 'WebKit'
 */
export function engineNamed(name: EngineName): TestEngine {
  return engines[name]
}

/**
 * Ends the browser of the engine under test at once, as a crash would.
 *
 * @example await crashBrowser(browser)
 */
export async function crashBrowser(browser: OwnedBrowser): Promise<void> {
  await engineUnderTest().crash(browser)
}
