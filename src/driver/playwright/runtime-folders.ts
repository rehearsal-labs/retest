import type { Dirent } from 'node:fs'
import { lstat, mkdtemp, readdir, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { errorMessage } from '../../protocol/failures.ts'
import { errorCode } from '../../shared/error-code.ts'

// The folders Playwright makes for a browser it launches, its profile (`playwright_<engine>dev_profile-…`) and its
// artifacts (`playwright-artifacts-…`, where downloads land first), and that only its own close removes (decision D118).
// Playwright makes both in the system's temporary folder, read through `os.tmpdir()` as it launches (playwright-core
// 1.65.1, `_prepareToLaunch`). Retest gives each launch a folder of its own for them, named after this process and
// holding a file that says so, and points the temporary folder there while Playwright makes them. Retest's close removes
// it; a run killed outright leaves it, and the next launch on the machine removes every such folder whose process is
// gone. Nothing else is ever removed: a folder whose process lives, one another user owns, or one without the file.

const rootPrefix = 'retest-browser-'
const ownerFile = '.retest-browser-owner.json'
// mkdtemp's six characters after the prefix.
const ownedRoot = /^retest-browser-(\d+)-[A-Za-z0-9]{6}$/
// Playwright's own folders inside a launch's folder, which Retest's close removes after the browser has ended.
const playwrightFolder = /^(?:playwright_[a-z]+dev_profile-|playwright-artifacts-)/
// What `os.tmpdir()` reads, by system: TMPDIR on macOS and Linux, TEMP on Windows, each first in its list.
const temporaryVariable = process.platform === 'win32' ? 'TEMP' : 'TMPDIR'
// How often the launch's folder is read for Playwright's profile while the temporary folder points there.
const readEveryMs = 2

/** The folder of one launch: where Playwright makes its profile and artifacts folders. */
export type LaunchFolder = { readonly path: string }

/**
 * Makes the folder of one launch in the system's temporary folder, readable by this user alone, with the file that names
 * this process as its owner.
 */
export async function makeLaunchFolder(): Promise<LaunchFolder> {
  const parent = await realpath(tmpdir())
  const path = await mkdtemp(join(parent, `${rootPrefix}${process.pid}-`))
  await writeFile(join(path, ownerFile), JSON.stringify({ version: 1, pid: process.pid }), { flag: 'wx', mode: 0o600 })
  return { path }
}

// One launch at a time points the temporary folder, so two never take each other's folder or restore the wrong one.
let pointing: Promise<unknown> = Promise.resolve()

/**
 * Runs `launch`, which makes Playwright launch a browser, with the system's temporary folder pointing into `folder`
 * until Playwright has made its profile there, or `launch` has settled. The browser's own environment is the one its
 * launch options name, so the browser never sees the change.
 */
export function launchingInto<T>(folder: LaunchFolder, launch: () => Promise<T>): Promise<T> {
  const turn = pointing.then(() => pointedWhile(folder, launch))
  pointing = turn.catch(() => undefined)
  return turn
}

async function pointedWhile<T>(folder: LaunchFolder, launch: () => Promise<T>): Promise<T> {
  const before = process.env[temporaryVariable]
  process.env[temporaryVariable] = folder.path
  let restored = false
  const restore = (): void => {
    if (restored) return
    restored = true
    if (before === undefined) delete process.env[temporaryVariable]
    else process.env[temporaryVariable] = before
  }
  let settled = false
  const launching = launch().finally(() => {
    settled = true
    restore()
  })
  launching.catch(() => undefined)
  // Playwright makes its artifacts folder, then its profile, before it starts the browser.
  while (!settled && !(await holdsProfile(folder))) await sleep(readEveryMs)
  restore()
  return launching
}

async function holdsProfile(folder: LaunchFolder): Promise<boolean> {
  try {
    return (await readdir(folder.path)).some((name) => name.startsWith('playwright_'))
  } catch {
    return false
  }
}

/**
 * Removes the folder of a launch whose browser has ended: Playwright's two folders in it, which its close removes
 * unless it was cut short, and the owner's file, then the folder once nothing else is in it. Says what it could not.
 */
export async function removeLaunchFolder(folder: LaunchFolder): Promise<string[]> {
  const problems: string[] = []
  let names: string[] = []
  try {
    names = await readdir(folder.path)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return []
    return [`Could not read the browser's folder ${folder.path}: ${errorMessage(error)}`]
  }
  for (const name of names.filter((entry) => playwrightFolder.test(entry) || entry === ownerFile)) {
    await rm(join(folder.path, name), { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => {
      problems.push(`Could not remove ${join(folder.path, name)}: ${errorMessage(error)}`)
    })
  }
  await rmdir(folder.path).catch((error: unknown) => {
    // Something of this process's own may have landed in the folder while it was the temporary folder; it stays, and the
    // next launch after this process has ended removes it.
    if (errorCode(error) !== 'ENOENT' && errorCode(error) !== 'ENOTEMPTY' && errorCode(error) !== 'EEXIST') problems.push(`Could not remove the browser's folder ${folder.path}: ${errorMessage(error)}`)
  })
  return problems
}

/**
 * Removes from `parent`, the system's temporary folder, the folder of every launch whose process is gone, with all it
 * holds: a run killed outright left it, with its browser's profile and the downloads that arrived. A folder is removed
 * only when its name and its owner's file name the same process, that process is gone, and on macOS and Linux this user
 * owns it. Says what it could not remove.
 */
export async function sweepLaunchFolders(parent: string = tmpdir()): Promise<string[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(parent, { withFileTypes: true })
  } catch (error) {
    return [`Could not look for the folders of browsers a run killed outright left in ${parent}: ${errorMessage(error)}`]
  }
  const problems: string[] = []
  for (const entry of entries) {
    const pid = Number(ownedRoot.exec(entry.name)?.[1])
    if (!entry.isDirectory() || !Number.isSafeInteger(pid) || pid < 1 || pid === process.pid || processAlive(pid)) continue
    const path = join(parent, entry.name)
    if (!(await ownedBy(path, pid))) continue
    await rm(path, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => {
      problems.push(`Could not remove the folder ${path} of a browser whose run ended: ${errorMessage(error)}`)
    })
  }
  return problems
}

// Whether a launch's folder is one Retest made for process `pid`: a folder, not a link, this user's, with the owner's
// file naming the same process.
async function ownedBy(path: string, pid: number): Promise<boolean> {
  try {
    const stat = await lstat(path)
    if (!stat.isDirectory() || (process.getuid !== undefined && stat.uid !== process.getuid())) return false
    const owner: unknown = JSON.parse(await readFile(join(path, ownerFile), 'utf8'))
    return typeof owner === 'object' && owner !== null && 'pid' in owner && owner.pid === pid
  } catch {
    return false
  }
}

// Signal 0 only asks whether a process exists. EPERM means it does, and belongs to someone else.
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errorCode(error) !== 'ESRCH'
  }
}
