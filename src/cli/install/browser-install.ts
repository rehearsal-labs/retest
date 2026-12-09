import type { Style } from '../../reporters/style.ts'
import type { Environment } from '../terminal.ts'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { playwrightVersion, quietPlaywright } from '../../driver/playwright/library.ts'
import { errorMessage } from '../../protocol/failures.ts'

// The browsers a run drives are Playwright's, so `retest install` installs them with the installer of the Playwright
// release Retest drives, as its own command: Playwright's own builds of Chromium, Firefox and WebKit, and Google Chrome
// and Microsoft Edge, which Playwright's installer installs where each installs itself. Playwright's output is kept to
// say why an install failed; Retest prints its own short lines.

/** The browsers `retest install` installs through Playwright's installer, by the names that installer takes. */
export const installedBrowsers = ['chromium', 'firefox', 'webkit', 'chrome', 'msedge'] as const

/** A browser `retest install` installs through Playwright's installer. */
export type InstalledBrowser = (typeof installedBrowsers)[number]

/** How a browser's install ended: installed, or not, with Playwright's own reason, or stopped by the person. */
export type BrowserInstall = { readonly ok: true } | { readonly ok: false; readonly message: string; readonly stopped: boolean }

/** What a browser's install needs: the browser, whether the system's libraries are installed too, and a way to stop. */
export type BrowserInstallRequest = {
  readonly browser: InstalledBrowser
  readonly withDeps: boolean
  /** With chromium, the full Chromium too; without, its headless shell alone, which a headless run starts. */
  readonly headed: boolean
  readonly env: Environment
  readonly signal: AbortSignal
}

const browserTitles: Readonly<Record<InstalledBrowser, string>> = {
  chromium: "Playwright's Chromium headless shell",
  firefox: "Playwright's Firefox",
  webkit: "Playwright's WebKit",
  chrome: 'Google Chrome',
  msedge: 'Microsoft Edge',
}

// How many lines of Playwright's output a failure keeps, from its end.
const keptLines = 4

/**
 * Whether a name is one of the browsers `retest install` installs through Playwright's installer.
 *
 * @example isInstalledBrowser('webkit') // true
 */
export function isInstalledBrowser(name: string): name is InstalledBrowser {
  return installedBrowsers.some((browser) => browser === name)
}

/**
 * Installs one browser with Playwright's installer, release 1.65.1, as `npx playwright install` would, with the system
 * libraries it needs when `withDeps` asks. Chromium is its headless shell alone unless `headed` asks for the full browser
 * too. Nothing is printed while it runs; the answer says how it ended.
 *
 * @example await installBrowser({ browser: 'firefox', withDeps: false, headed: false, env: process.env, signal })
 */
export async function installBrowser(request: BrowserInstallRequest): Promise<BrowserInstall> {
  let cli: string
  try {
    cli = playwrightCli()
  } catch (error) {
    return { ok: false, message: `Retest could not find Playwright ${playwrightVersion}'s installer: ${errorMessage(error)}. Install the playwright package, release ${playwrightVersion}.`, stopped: false }
  }
  const env: Record<string, string | undefined> = { ...request.env }
  quietPlaywright(env)
  const args = [cli, ...installerArguments(request)]
  return new Promise((resolve) => {
    const output: string[] = []
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'], signal: request.signal })
    const keep = (chunk: Buffer): void => {
      output.push(...chunk.toString('utf8').split(/\r?\n|\r/).map((line) => line.trim()).filter((line) => line !== ''))
      output.splice(0, Math.max(0, output.length - keptLines))
    }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    child.on('error', (error) => {
      if (request.signal.aborted) resolve({ ok: false, message: 'Stopped before the install finished.', stopped: true })
      else resolve({ ok: false, message: `Playwright's installer could not start: ${errorMessage(error)}.`, stopped: false })
    })
    child.on('close', (code, signal) => {
      if (request.signal.aborted) return resolve({ ok: false, message: 'Stopped before the install finished.', stopped: true })
      if (code === 0) return resolve({ ok: true })
      const how = signal === null ? `exited with code ${code ?? 'none'}` : `was ended by ${signal}`
      const said = output.length === 0 ? '' : `: ${output.join(' ')}`
      resolve({ ok: false, message: `Playwright's installer ${how}${said}`, stopped: false })
    })
  })
}

/**
 * One browser's install as the terminal shows it, in the columns the other installs use: a mark, the browser, and what
 * happened, or why it did not.
 *
 * @example describeBrowserInstall('firefox', { ok: true }, style) // "  ✓ firefox          Playwright's Firefox, from Playwright 1.65.1's installer, installed\n"
 */
export function describeBrowserInstall(browser: InstalledBrowser, result: BrowserInstall, style: Style, column: number, headed: boolean = false): string {
  if (!result.ok) return `  ${style.red(style.marks.failed)} ${browser.padEnd(column)}${result.message}\n`
  const title = browser === 'chromium' && headed ? "Playwright's Chromium and its headless shell" : browserTitles[browser]
  return `  ${style.green(style.marks.passed)} ${browser.padEnd(column)}${title}, from Playwright ${playwrightVersion}'s installer, installed\n`
}

// Playwright's command line, beside its package.json: the package exports no path to it.
/** What Playwright's installer is told: Chromium is its headless shell alone unless `headed`. @example installerArguments({ browser: 'chromium', withDeps: false, headed: false }) // ['install', '--only-shell', 'chromium'] */
export function installerArguments(request: Pick<BrowserInstallRequest, 'browser' | 'withDeps' | 'headed'>): string[] {
  return ['install', ...(request.withDeps ? ['--with-deps'] : []), ...(request.browser === 'chromium' && !request.headed ? ['--only-shell'] : []), request.browser]
}

function playwrightCli(): string {
  const require = createRequire(import.meta.url)
  const manifest = require.resolve('playwright/package.json')
  return installerOf(manifest, JSON.parse(readFileSync(manifest, 'utf8')))
}

/**
 * The command line of the playwright package whose package.json is `manifest`, read as `read`. Another release than the
 * one Retest drives is refused by name, as an npm override can install one: its installer would put browsers where the
 * driver does not look for them.
 *
 * @example installerOf('/app/node_modules/playwright/package.json', { version: '1.65.1', bin: { playwright: 'cli.js' } }) // '/app/node_modules/playwright/cli.js'
 */
export function installerOf(manifest: string, read: unknown): string {
  const version = typeof read === 'object' && read !== null ? Reflect.get(read, 'version') : undefined
  if (version !== playwrightVersion) throw new Error(`${manifest} is the playwright package at ${typeof version === 'string' ? `release ${version}` : 'no release it names'}, and Retest drives release ${playwrightVersion}, whose browsers another release's installer does not install`)
  const bin = typeof read === 'object' && read !== null ? Reflect.get(read, 'bin') : undefined
  const named = typeof bin === 'object' && bin !== null ? Reflect.get(bin, 'playwright') : undefined
  if (typeof named !== 'string') throw new Error(`${manifest} names no playwright command`)
  return join(dirname(manifest), named)
}
