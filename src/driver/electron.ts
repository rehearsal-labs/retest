import type { OutputRedactor, OwnedBrowser, SessionRuntime, WebRuntimeIdentity } from './contract.ts'
import { constants } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { errorMessage } from '../protocol/failures.ts'
import { errorCode } from '../shared/error-code.ts'
import { LaunchError } from './contract.ts'

// An Electron app as the runner and `retest doctor` know it, whichever launcher starts it: how it is launched, what a
// launched app is, the windows it opened, and the checks of its files before anything starts.

// Electron's own build names its binary Electron inside Electron.app on macOS, and electron.exe on Windows.
const giveBinary = process.platform === 'win32' ? "Give the Electron binary: electron.exe in Electron's own build." : 'Give the Electron binary, inside Electron.app on macOS: Electron.app/Contents/MacOS/Electron.'
const userAgentVersion = /\bElectron\/(\d+\.\d+\.\d+(?:-[\w.]+)?)/
const bundleVersion = /<key>CFBundleVersion<\/key>\s*<string>([^<]+)<\/string>/

/** How to launch an Electron app. Every path is absolute. */
export type ElectronLaunchOptions = {
  /** The Electron binary, inside Electron.app on macOS, and electron.exe on Windows. */
  readonly executablePath: string
  /** The app's folder, which holds its package.json, or its entry file. */
  readonly appPath: string
  /** What the app receives after its path. */
  readonly args: readonly string[]
  /**
   * The data folder the config named, which the app keeps from one launch to the next. Retest never removes it, and
   * leaves it to Electron to make. Without it, the app gets a new folder of Retest's in the temporary folder, removed
   * when the app quits, as a browser's profile is.
   */
  readonly userDataDir?: string
  /** Where the launch writes, once the app has quit, the windows the app opened. */
  readonly windowsFile: string
  /** Receives the app's stdout and stderr, and Retest's notes on its windows. */
  readonly logFile: string
  /** Environment variables the app must not see, as a browser must not. */
  readonly hiddenVariables?: readonly string[]
  /**
   * Rewrites each line written to `logFile`, the app's own output and Retest's notes alike, as the run's redactor does,
   * since an app's main process can print what a test typed into it. Without it the lines are written as they are.
   */
  readonly redact?: (text: string) => string
  readonly redactStream?: () => OutputRedactor
  /** The app and target as the config names them, which refusals and the windows record name. */
  readonly app: string
  readonly target: string
  /** Which launch of the target this is, from 1. */
  readonly launch: number
}

/** The Electron release an app runs on, read from its binary, and the Chromium it embeds, as the app reported it. */
export type ElectronVersions = { readonly version: string; readonly chromium: string }

/**
 * An Electron app this run launched, as the runner holds it: its one page is the first window the app opened, given
 * once, and closing that page quits the app. `product` is `Electron` and `version` Electron's own.
 */
export interface ElectronRuntime extends OwnedBrowser, SessionRuntime {
  readonly identity: WebRuntimeIdentity
  readonly electron: ElectronVersions
  /** True once Retest asked the app to quit, so the disconnect that follows is no loss. */
  readonly closeRequested: boolean
  /**
   * Settles once the app's main process has exited and none of its processes is left, which can be a second after its
   * pipe closed: only then is its data folder free for another launch.
   */
  readonly gone: Promise<void>
}

/**
 * A window the app opened: its number, in the order Retest learned of the windows from 1, whether a test can reach it,
 * and when it opened and closed, in milliseconds after the launch began. The first window is the test's page, and a
 * later one is reachable once `page.popup()` gave it to a test, which names it in `page`. `opener` is the number of the
 * window whose document opened it, when the app named one; a window the app's main process opened names none.
 * `existing` marks a window already open when Retest began to watch the app's windows: the browser lists those in an
 * order of its own, and `openedMs` is when Retest learned of it. A window still open when the app quit has no
 * `closedMs`.
 */
export type WindowRecord = { window: number; reachable: boolean; openedMs: number; existing?: true; opener?: number; page?: string; closedMs?: number }

/**
 * What `windowsFile` holds: the launch, the app's process, every window it opened, and `notes` on anything Retest could
 * not set up in the app's first window.
 */
export type WindowsRecord = { app: string; target: string; launch: number; pid: number; windows: WindowRecord[]; notes?: string[] }

/** A rejected launch may still own processes. Its data folder stays held until `gone` settles. */
export class ElectronLaunchError extends LaunchError {
  readonly gone: Promise<void>
  readonly outputSettled: Promise<void>

  constructor(message: string, gone: Promise<void>, cleanupProblems: readonly string[], options?: ErrorOptions, outputSettled: Promise<void> = gone) {
    super(message, { ...options, failureClass: cleanupProblems.length === 0 ? 'setup_failed' : 'cleanup_failed' })
    this.gone = gone
    this.outputSettled = outputSettled
  }
}

/**
 * The Electron release a binary runs, from what the binary states: the Electron framework's bundle on macOS, the
 * `version` file beside the binary in Electron's own builds, or else the user agent the app reported. Undefined when
 * none of them names one, as for a binary that is not Electron.
 *
 * @example await readElectronVersion('/opt/Electron.app/Contents/MacOS/Electron', userAgent) // '44.5.1'
 */
export async function readElectronVersion(executablePath: string, userAgent: string): Promise<string | undefined> {
  const folder = dirname(executablePath)
  const plist = await readFile(join(folder, '..', 'Frameworks', 'Electron Framework.framework', 'Resources', 'Info.plist'), 'utf8').catch(() => undefined)
  const bundled = plist === undefined ? undefined : bundleVersion.exec(plist)?.[1]?.trim()
  if (bundled !== undefined && bundled !== '') return bundled
  const file = (await readFile(join(folder, 'version'), 'utf8').catch(() => undefined))?.trim()
  if (file !== undefined && /^\d+\.\d+\.\d+/.test(file)) return file
  return userAgentVersion.exec(userAgent)?.[1]
}

/**
 * Checks, without starting anything, that an Electron target's binary can run and that its app is where it says.
 * Throws a `LaunchError` that names the problem.
 *
 * @example await checkElectronFiles('/opt/Electron.app/Contents/MacOS/Electron', '/work/desktop')
 */
export async function checkElectronFiles(executablePath: string, appPath: string): Promise<void> {
  await checkElectronBinary(executablePath)
  await checkApp(appPath)
}

async function checkElectronBinary(path: string): Promise<string> {
  const absolute = resolve(path)
  const stats = await stat(absolute).catch((error: unknown) => {
    const code = errorCode(error)
    const message = code === 'ENOENT' || code === 'ENOTDIR' ? `No Electron binary at ${absolute}. ${giveBinary}` : `Cannot read ${absolute}: ${errorMessage(error)}`
    throw new LaunchError(message, { cause: error })
  })
  if (stats.isDirectory()) {
    const inside = absolute.endsWith('.app') ? ` Give the executable inside it: ${join(absolute, 'Contents', 'MacOS', 'Electron')} for Electron's own build.` : ` ${giveBinary}`
    throw new LaunchError(`${absolute} is a folder.${inside}`)
  }
  if (!stats.isFile()) throw new LaunchError(`${absolute} is not a file. ${giveBinary}`)
  await access(absolute, constants.X_OK).catch((error: unknown) => {
    throw new LaunchError(`${absolute} is not executable. Allow it to run, or give another Electron binary.`, { cause: error })
  })
  return absolute
}

// Electron shows a dialog of its own for an app it cannot find, and that dialog waits for a person, so a path that
// cannot be an app is refused before anything starts.
async function checkApp(appPath: string): Promise<void> {
  const stats = await stat(appPath).catch((error: unknown) => {
    throw new LaunchError(`No Electron app at ${appPath}: give the app's folder, which holds its package.json, or its entry file.`, { cause: error })
  })
  if (!stats.isDirectory()) return
  const entries = await Promise.all(['package.json', 'index.js'].map((name) => stat(join(appPath, name)).then(() => true, () => false)))
  if (!entries.includes(true)) throw new LaunchError(`${appPath} holds no package.json or index.js, so Electron would not find an app in it.`)
}
