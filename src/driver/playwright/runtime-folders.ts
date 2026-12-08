import type { Dirent } from 'node:fs'
import { readFileSync, readlinkSync, rmSync } from 'node:fs'
import { lstat, mkdtemp, readdir, readFile, readlink, realpath, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import os, { hostname, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { errorMessage } from '../../protocol/failures.ts'
import { errorCode } from '../../shared/error-code.ts'

// The folders Playwright makes for a browser it launches, its profile (`playwright_<engine>dev_profile-…`) and its
// artifacts (`playwright-artifacts-…`, where downloads land first), and that only its own close removes (decision D118).
// Playwright makes both in the system's temporary folder, which it reads by calling `tmpdir()` on Node's `os` module as
// it launches (playwright-core 1.65.1, `_prepareToLaunch`). Retest gives each launch a folder of its own for them, named
// after this process and holding a file that says so, and points that call there while Playwright makes them. Only
// callers of the module's own function see it: Retest's code, which imports `tmpdir` by name, and every process
// started meanwhile, whose environment is unchanged, still get the system's folder. Retest's close removes the folder; a
// run killed outright leaves it, and the next launch on the machine removes every such folder whose process is gone.
// Nothing else is ever removed: a folder whose process lives, one another user owns, or one without the file. A browser
// shared for raw access is bound outside every launch's window (`outsideLaunches`), since Playwright reads `os.tmpdir()`
// for its socket's folder too (raw.ts).

const rootPrefix = 'retest-browser-'
const ownerFile = '.retest-browser-owner.json'
// mkdtemp's six characters after the prefix.
const ownedRoot = /^retest-browser-(\d+)-[A-Za-z0-9]{6}$/
// Playwright's own folders inside a launch's folder, which Retest's close removes after the browser has ended.
const playwrightFolder = /^(?:playwright_[a-z]+dev_profile-|playwright-artifacts-)/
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
  await writeFile(join(path, ownerFile), JSON.stringify(folderOwner()), { flag: 'wx', mode: 0o600 })
  return { path }
}

/** Whether Playwright made a browser's profile in a launch's folder, as it does when its launch reads the folder. */
export async function holdsProfile(folder: LaunchFolder): Promise<boolean> {
  try {
    return (await readdir(folder.path)).some((name) => name.startsWith('playwright_'))
  } catch {
    return false
  }
}

/**
 * Who owns a folder Retest makes for a run: this process, on this host, and on Linux in this process-id namespace since
 * this boot. A process id says nothing of a process in another container that shares the temporary folder, or of one
 * before the machine started again, so the sweep asks for all of them (`ownedHere`).
 */
export type FolderOwner = { readonly version: 1; readonly pid: number; readonly host: string; readonly pidNamespace?: string; readonly boot?: string }

/** The owner's record of a folder this process makes now. */
export function folderOwner(): FolderOwner {
  const { pidNamespace, boot } = machineFacts()
  return { version: 1, pid: process.pid, host: hostname(), ...(pidNamespace === undefined ? {} : { pidNamespace }), ...(boot === undefined ? {} : { boot }) }
}

/**
 * Whether an owner's record names process `pid` on this same host, in this process-id namespace since this boot, the one
 * case in which that process being gone can be told from here. A record that lacks any of them is a doubt, and a folder
 * is never removed on a doubt.
 *
 * @example ownedHere({ version: 1, pid: 42, host: 'build' }, 42) // true only on the host named build, and not on Linux
 */
export function ownedHere(record: unknown, pid: number): boolean {
  if (typeof record !== 'object' || record === null) return false
  const here = machineFacts()
  if (Reflect.get(record, 'pid') !== pid || Reflect.get(record, 'host') !== hostname()) return false
  if (here.pidNamespace !== undefined && Reflect.get(record, 'pidNamespace') !== here.pidNamespace) return false
  return here.boot === undefined || Reflect.get(record, 'boot') === here.boot
}

/** Whether process `pid` of this namespace is gone. Signal 0 only asks; any answer but "no such process" keeps it alive. */
export function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return errorCode(error) === 'ESRCH'
  }
}

// The process-id namespace and the boot this process runs in, on Linux, where containers sharing a temporary folder
// each have their own namespace; elsewhere, neither.
let facts: { pidNamespace?: string; boot?: string } | undefined
function machineFacts(): { pidNamespace?: string; boot?: string } {
  if (facts !== undefined) return facts
  if (process.platform !== 'linux') return (facts = {})
  const read = (reading: () => string): string | undefined => {
    try {
      return reading().trim() || undefined
    } catch {
      return undefined
    }
  }
  const pidNamespace = read(() => readlinkSync('/proc/self/ns/pid'))
  const boot = read(() => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8'))
  facts = { ...(pidNamespace === undefined ? {} : { pidNamespace }), ...(boot === undefined ? {} : { boot }) }
  return facts
}

// One launch at a time points the temporary folder, so two never take each other's folder or restore the wrong one.
let pointing: Promise<unknown> = Promise.resolve()

/**
 * Runs `launch`, which makes Playwright launch a browser, with `tmpdir()` of Node's `os` module, the call Playwright
 * makes, answering `folder` until Playwright has made its profile there, or `launch` has settled.
 */
export function launchingInto<T>(folder: LaunchFolder, launch: () => Promise<T>): Promise<T> {
  const turn = pointing.then(() => pointedWhile(folder, launch))
  pointing = turn.catch(() => undefined)
  return turn
}

/**
 * Runs `work` while no launch points `tmpdir()` of Node's `os` module at its folder: after the launches before it, and
 * before those after it. A browser shared for raw access is bound so, since Playwright reads that call for the
 * folder of the browser's socket as it binds.
 */
export function outsideLaunches<T>(work: () => Promise<T>): Promise<T> {
  const turn = pointing.then(() => work())
  pointing = turn.catch(() => undefined)
  return turn
}

async function pointedWhile<T>(folder: LaunchFolder, launch: () => Promise<T>): Promise<T> {
  const system = os.tmpdir
  const pointed = (): string => folder.path
  Object.defineProperty(os, 'tmpdir', { value: pointed, configurable: true, writable: true })
  const restore = (): void => {
    if (os.tmpdir === pointed) Object.defineProperty(os, 'tmpdir', { value: system, configurable: true, writable: true })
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

// The launch folders of this process that Retest's close has not removed, as when a second Ctrl+C quits at once or the
// program holding a kept page ends without closing its browser.
const leftAtExit = new Set<string>()

/**
 * Has `folder` removed, with all it holds, when this process exits before Retest's close removes it. Called once the
 * browser has launched: Playwright adds its own exit handler as it launches, which ends its browsers and removes their
 * folders, and removes that handler once its last browser has closed, so this one is put after it on each launch.
 */
export function removeAtExit(folder: LaunchFolder): void {
  leftAtExit.add(folder.path)
  process.off('exit', removeLeftAtExit)
  process.on('exit', removeLeftAtExit)
}

// On Windows a browser just ended, by Playwright's exit handler or by the Ctrl+C its console shares, holds its files for
// a moment. Node 24's rmSync does not wait between its own tries (it sleeps whole seconds, so 50 ms is none) and gives
// up at once on the error Windows gives a file still held, so the removal at exit tries again itself, every
// `exitRetryMs`, for at most `exitRemovalMs` in all.
const exitRemovalMs = 2000
const exitRetryMs = 50

function removeLeftAtExit(): void {
  const until = performance.now() + exitRemovalMs
  for (const path of leftAtExit) {
    for (;;) {
      try {
        rmSync(path, { recursive: true, force: true })
        break
      } catch {
        // Nothing can be said as the process exits; the next launch removes the folder, since its process is gone.
        if (performance.now() >= until) break
        pauseAtExit(exitRetryMs)
      }
    }
  }
}

// Blocks this thread for `ms`, the one way to wait in an exit handler.
function pauseAtExit(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Removes the folder of a launch whose browser has ended: Playwright's two folders in it, which its close removes
 * unless it was cut short, and the owner's file, then the folder once nothing else is in it. Says what it could not. A
 * folder still there afterwards is removed whole as this process exits.
 */
export async function removeLaunchFolder(folder: LaunchFolder): Promise<string[]> {
  leftAtExit.delete(folder.path)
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
  const kept = await rmdir(folder.path).then(() => false, (error: unknown) => {
    // Something of this process's own may have landed in the folder while it was the temporary folder; it stays until
    // this process exits.
    if (errorCode(error) === 'ENOENT') return false
    if (errorCode(error) !== 'ENOTEMPTY' && errorCode(error) !== 'EEXIST') problems.push(`Could not remove the browser's folder ${folder.path}: ${errorMessage(error)}`)
    return true
  })
  // A file the close could not remove, as one Windows still holds for a moment, goes with the folder as this process
  // exits, and a run killed outright leaves it to the next launch.
  if (kept) removeAtExit(folder)
  return problems
}

// The folder a Chromium browser makes in the temporary folder for its profile's socket, named after the browser and six
// random characters: as Chrome 158 and Chrome for Testing name it on macOS, and Chrome 158 and Chromium on Linux. A
// folder of any other name, Edge's among them, is left alone.
const singletonName = /^(?:com\.google\.Chrome|com\.google\.chrome\.for\.testing|org\.chromium\.Chromium)\.[A-Za-z0-9]{6}$/

/**
 * The folder a Chromium browser made in the temporary folder for its profile's socket, read from the link it keeps in
 * the profile while it runs, or undefined when there is none or it is not such a folder. The browser removes the folder
 * as it exits by itself, and leaves it when it is ended first.
 */
export async function singletonFolder(folder: LaunchFolder): Promise<string | undefined> {
  const profile = (await readdir(folder.path).catch(() => [])).find((name) => name.startsWith('playwright_chromiumdev_profile-'))
  if (profile === undefined) return undefined
  const socket = await readlink(join(folder.path, profile, 'SingletonSocket')).catch(() => undefined)
  if (socket === undefined || !isAbsolute(socket) || basename(socket) !== 'SingletonSocket') return undefined
  return (await isSingletonFolder(dirname(socket))) ? dirname(socket) : undefined
}

/**
 * Removes the two entries a Chromium browser makes in its socket's folder, then the folder if nothing else is in it.
 * Removes nothing from a path without such a folder's name, or from a link to a folder.
 */
export async function removeSingletonFolder(path: string): Promise<string[]> {
  if (!(await isSingletonFolder(path))) return []
  const unlessGone = (error: unknown): void => {
    if (errorCode(error) !== 'ENOENT') throw error
  }
  try {
    for (const name of ['SingletonSocket', 'SingletonCookie']) await unlink(join(path, name)).catch(unlessGone)
    await rmdir(path).catch(unlessGone)
    return []
  } catch (error) {
    return [`Could not remove ${path}, the folder the browser made for its socket: ${errorMessage(error)}. Remove it once the browser is gone.`]
  }
}

// Whether `path` has the name of a browser's socket folder and is a folder itself, not a link to one.
async function isSingletonFolder(path: string): Promise<boolean> {
  return singletonName.test(basename(path)) && (await lstat(path).then((stat) => stat.isDirectory(), () => false))
}

/**
 * Removes from the system's temporary folder the folder of every launch whose process is gone, with all it holds: a run
 * killed outright left it, with its browser's profile and the downloads that arrived. Says what it could not remove.
 */
export function sweepLaunchFolders(): Promise<string[]> {
  return sweepFoldersIn(tmpdir())
}

/**
 * Removes from `parent` the folder of every launch whose process is gone. A folder is removed only when its name and its
 * owner's file name the same process, the file names this host, and on Linux this process-id namespace and boot, that
 * process is gone, it is a folder and not a link, and on macOS and Linux this user owns it. Says what it could not remove.
 */
export async function sweepFoldersIn(parent: string): Promise<string[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(parent, { withFileTypes: true })
  } catch (error) {
    return [`Could not look for the folders of browsers a run killed outright left in ${parent}: ${errorMessage(error)}`]
  }
  const problems: string[] = []
  for (const entry of entries) {
    const pid = Number(ownedRoot.exec(entry.name)?.[1])
    if (!entry.isDirectory() || !Number.isSafeInteger(pid) || pid < 1 || pid === process.pid || !processGone(pid)) continue
    const path = join(parent, entry.name)
    if (!(await ownedBy(path, pid))) continue
    await rm(path, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => {
      problems.push(`Could not remove the folder ${path} of a browser whose run ended: ${errorMessage(error)}`)
    })
  }
  return problems
}

// Whether a launch's folder is one Retest made for process `pid` here: a folder, not a link, this user's, with the
// owner's file naming the same process on this host, namespace and boot.
async function ownedBy(path: string, pid: number): Promise<boolean> {
  try {
    const stat = await lstat(path)
    if (!stat.isDirectory() || (process.getuid !== undefined && stat.uid !== process.getuid())) return false
    return ownedHere(JSON.parse(await readFile(join(path, ownerFile), 'utf8')), pid)
  } catch {
    return false
  }
}
