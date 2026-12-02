import type { LaunchFolder } from './runtime-folders.ts'
import { rmSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { makeLaunchFolder, removeAtExit as removeLaunchAtExit, removeLaunchFolder } from './runtime-folders.ts'

const ownershipFile = '.retest-profile-owner.json'
// The profiles this process made that no process has been started on yet. Nothing runs in them, so the process removes
// them as it exits, however it exits, as when a second Ctrl+C lands while a launch opens its log; the process started
// on one takes it over with an exit hook of its own, which removes it once that process is shown gone.
const unstarted = new Set<string>()
let removedAtExit = false

/**
 * Creates an exclusive temporary profile and records its owner before any app can use it. Until `profileStarted` hands
 * it to the process started on it, this process removes it as it exits.
 */
export async function createTemporaryProfile(folder: string, pid: number = process.pid): Promise<string> {
  const root = await realpath(folder)
  const path = await mkdtemp(join(root, profilePrefix(pid)))
  removeAtExit(path)
  try {
    await writeFile(join(path, ownershipFile), JSON.stringify({ version: 1, pid, path }), { flag: 'wx', mode: 0o600 })
    return path
  } catch (error) {
    await discardProfile(path)
    throw error
  }
}

/** Hands a temporary profile to the process just started on it, whose own exit hook removes it from now on. */
export function profileStarted(path: string): void {
  unstarted.delete(path)
}

/** Removes a temporary profile no process was started on. */
export async function discardProfile(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true, maxRetries: 3 })
  unstarted.delete(path)
}

function removeAtExit(path: string): void {
  unstarted.add(path)
  if (removedAtExit) return
  removedAtExit = true
  process.on('exit', () => {
    for (const unused of unstarted) {
      try {
        rmSync(unused, { recursive: true, force: true, maxRetries: 3 })
      } catch {
        // Throwing here would replace the exit code Retest chose, and skip the profiles after this one.
      }
    }
  })
}

/**
 * An app's temporary data folder and the launch folder it is made in (runtime-folders.ts), whose owner's file names
 * this process. A run killed outright leaves both, and the next launch of a browser or an app on the machine removes the
 * launch folder, with the data folder in it, once this process is gone, by the same check it gives a browser's folder.
 */
export type AppDataFolder = { readonly path: string; readonly launch: LaunchFolder }

/**
 * Makes an app's temporary data folder inside a launch folder of its own, both removed as this process exits unless
 * `discardAppDataFolder` removed them first.
 */
export async function createAppDataFolder(): Promise<AppDataFolder> {
  const launch = await makeLaunchFolder()
  removeLaunchAtExit(launch)
  try {
    return { path: await createTemporaryProfile(launch.path), launch }
  } catch (error) {
    await removeLaunchFolder(launch)
    throw error
  }
}

/** Removes an app's temporary data folder and its launch folder, and says what it could not remove. */
export async function discardAppDataFolder(folder: AppDataFolder): Promise<string[]> {
  await discardProfile(folder.path)
  return removeLaunchFolder(folder.launch)
}

/**
 * How the temporary profile folders of a process begin, so a later run can tell whose each one was.

 *
 * @example profilePrefix(4242) // 'retest-profile-4242-'
 */
export function profilePrefix(pid: number): string {
  return `retest-profile-${pid}-`
}
