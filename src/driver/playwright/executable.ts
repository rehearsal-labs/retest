import { constants } from 'node:fs'
import { access, readdir, realpath, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { errorMessage } from '../../protocol/failures.ts'
import { errorCode } from '../../shared/error-code.ts'
import { LaunchError } from '../contract.ts'

const passBrowser = 'Pass the path to a Chromium or Chrome executable.'

/**
 * Checks that a path names a file this process may execute, and returns it as an absolute path.
 *
 * @example await checkExecutable('/Applications/Google Chrome.app') // throws, naming the binary inside
 */
export async function checkExecutable(path: string): Promise<string> {
  const absolute = resolve(path)
  const stats = await stat(absolute).catch((error: unknown) => {
    throw new LaunchError(missingMessage(absolute, error), { cause: error })
  })
  if (stats.isDirectory()) throw new LaunchError(await folderMessage(absolute))
  if (!stats.isFile()) throw new LaunchError(`${absolute} is not a file. ${passBrowser}`)
  await access(absolute, constants.X_OK).catch((error: unknown) => {
    throw new LaunchError(`${absolute} is not executable. Allow it to run, or pass another browser.`, { cause: error })
  })
  return absolute
}

function missingMessage(path: string, error: unknown): string {
  const code = errorCode(error)
  if (code === 'ENOENT' || code === 'ENOTDIR') return `No browser at ${path}. ${passBrowser}`
  return `Cannot read ${path}: ${errorMessage(error)}`
}

async function folderMessage(path: string): Promise<string> {
  const binaries = join(path, 'Contents', 'MacOS')
  const entries = await readdir(binaries).catch(() => undefined)
  if (entries === undefined) return `${path} is a folder. ${passBrowser}`
  const [only] = entries
  if (entries.length === 1 && only !== undefined) {
    return `${path} is a macOS app bundle. Pass the executable inside it: ${join(binaries, only)}`
  }
  return `${path} is a macOS app bundle. Pass the executable inside its Contents/MacOS folder.`
}

// What a Firefox or WebKit target names instead of a program Playwright cannot start.
const engineFix: Readonly<Record<'firefox' | 'webkit', string>> = {
  firefox: "Leave executablePath out to run the Firefox npx retest install firefox installs, or name the firefox program inside Playwright's build of it.",
  webkit: "Leave executablePath out to run the WebKit npx retest install webkit installs, or name the program inside Playwright's build of it: pw_run.sh on Linux, Playwright.app/Contents/MacOS/Playwright on macOS, Playwright.exe on Windows.",
}

/**
 * Checks that a program a Firefox or WebKit target names is one Playwright can start, and returns it as an absolute path.
 * Playwright drives only its own builds of the two engines: a release of Mozilla's Firefox starts and is never answered,
 * and a folder is no program, so either is refused at once, with what to name instead. Playwright's Firefox is told by
 * its `playwright.cfg`, beside the program, or in the app's Resources folder on macOS.
 *
 * @example await checkEngineProgram('firefox', '/Applications/Firefox.app/Contents/MacOS/firefox') // throws: not Playwright's Firefox
 */
export async function checkEngineProgram(engine: 'firefox' | 'webkit', path: string): Promise<string> {
  const absolute = resolve(path)
  const named = engine === 'firefox' ? 'Firefox' : 'WebKit'
  const fix = engineFix[engine]
  const stats = await stat(absolute).catch((error: unknown) => {
    const code = errorCode(error)
    throw new LaunchError(code === 'ENOENT' || code === 'ENOTDIR' ? `No ${named} at ${absolute}. ${fix}` : `Cannot read ${absolute}: ${errorMessage(error)}`, { cause: error })
  })
  if (stats.isDirectory()) throw new LaunchError(`${absolute} is a folder, not a program. ${fix}`)
  if (!stats.isFile()) throw new LaunchError(`${absolute} is not a file. ${fix}`)
  if (engine === 'firefox' && !(await isPlaywrightFirefox(absolute))) throw new LaunchError(`${absolute} is not Playwright's build of Firefox, the one Firefox Playwright starts. ${fix}`)
  await access(absolute, constants.X_OK).catch((error: unknown) => {
    throw new LaunchError(`${absolute} is not executable. Allow it to run, or name another program.`, { cause: error })
  })
  return absolute
}

// Playwright's Firefox carries the autoconfig file that loads its remote protocol: beside the program on Linux and
// Windows, and in the Resources folder of Nightly.app on macOS, whose program is in its MacOS folder.
async function isPlaywrightFirefox(program: string): Promise<boolean> {
  const folder = dirname(await realpath(program).catch(() => program))
  for (const config of [join(folder, 'playwright.cfg'), join(folder, '..', 'Resources', 'playwright.cfg')]) {
    if ((await stat(config).catch(() => undefined))?.isFile() === true) return true
  }
  return false
}
