import type { Server } from 'node:http'
import type { BuildPin, CacheFolders } from '../../src/cli/install/builds.ts'
import type { InstallLock } from '../../src/cli/install/lock.ts'
import type { ExecutorBuild } from '../../src/native/executors.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { buildFolder, cacheFolders, findPin, recordFile } from '../../src/cli/install/builds.ts'
import { takeInstallLock } from '../../src/cli/install/lock.ts'
import { folderChecksum } from '../../src/native/executors.ts'
import { sha256Hex } from '../../src/shared/sha256.ts'
import { tempFolder } from '../support/temp-folder.ts'

// Stand-in builds the pin tests inspect and break, and the cache and lock helpers they share.

/** A file of a stand-in build: text, text with a mode, or a link. */
export type StandInEntry = string | { readonly text: string; readonly mode: number } | { readonly link: string }

/** The real pin of `engine`, with one licence file of the test's own, since only a real build has the real texts. */
export function standInExecutorPin(engine: 'webdriveragent' | 'mac2', licence = 'licence text\n'): BuildPin {
  const real = findPin(engine, 'mac-arm64')
  assert.ok(real !== undefined)
  return { ...real, licences: { inspected: true, files: [{ path: 'licenses/Stand-in-LICENSE.txt', title: 'a licence text', licence: 'BSD-3-Clause', sha256: sha256Hex(licence), published: true }] } }
}

/** Writes a finished build of `pin` into the cache as the executor build step records one, and returns its folder. */
export async function writeExecutorStandIn(folders: CacheFolders, pin: BuildPin, licence = 'licence text\n'): Promise<string> {
  const folder = buildFolder(folders, pin)
  await writeEntries(folder, { 'licenses/Stand-in-LICENSE.txt': licence, 'derived/Build/Products/Debug/Runner.app/runner': 'runner', 'derived/Build/Products/runner.xctestrun': 'xctestrun' })
  const products = join(folder, 'derived/Build/Products/Debug')
  const build: ExecutorBuild = {
    schemaVersion: 1,
    executor: pin.engine,
    version: pin.version,
    commit: pin.commit,
    key: 'key',
    xcode: pin.xcode,
    sdk: 'macosx26.5',
    architecture: 'arm64',
    origin: 'built',
    derivedDataPath: join(folder, 'derived'),
    xctestrun: join(folder, 'derived/Build/Products/runner.xctestrun'),
    products,
    productsSha256: await folderChecksum(products),
    xctestrunSha256: sha256Hex('xctestrun'),
    recordedAt: '2026-10-03T19:01:55.011Z',
    licenses: [{ path: join(folder, 'licenses/Stand-in-LICENSE.txt'), spdx: 'BSD-3-Clause', sha256: sha256Hex(licence) }],
    notices: [],
  }
  await writeFile(join(folder, recordFile), JSON.stringify(build))
  return folder
}

/**
 * The environment that makes `home` the user's home folder: HOME, and on Windows, where a user's caches live in the
 * local application data folder rather than under HOME, that folder inside it as a Windows profile has it.
 *
 * @example cacheFolders(homeEnvironment(home))
 */
export function homeEnvironment(home: string): Record<string, string> {
  return process.platform === 'win32' ? { HOME: home, LOCALAPPDATA: join(home, 'AppData', 'Local') } : { HOME: home }
}

/** A cache under a new home folder of its own. */
export function temporaryCache(): { readonly home: string; readonly folders: CacheFolders } {
  const home = tempFolder('retest-builds-home-')
  const folders = cacheFolders(homeEnvironment(home))
  if (folders === undefined) throw new Error(`No cache folders for the home folder ${home}.`)
  return { home, folders }
}

/** `text` as a regular expression that matches it exactly, such as a path with dots and backslashes in it. */
export function escapePattern(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Writes files under `root`, making their folders, with their modes and links. */
export async function writeEntries(root: string, entries: Readonly<Record<string, StandInEntry>>): Promise<void> {
  for (const [path, entry] of Object.entries(entries)) {
    const target = join(root, path)
    await mkdir(dirname(target), { recursive: true })
    if (typeof entry === 'string') await writeFile(target, entry)
    else if ('link' in entry) await symlink(entry.link, target)
    else {
      await writeFile(target, entry.text)
      await chmod(target, entry.mode)
    }
  }
}

/** An install lock held by a process the test started, until `release` lets it go or `kill` ends the process. */
export type ChildLockHolder = { readonly pid: number; release(): Promise<void>; kill(): Promise<void> }

/** The installer stand-in the lock tests run in processes of their own. */
export const lockHolderScript: string = fileURLToPath(new URL('./builds-lock-holder.ts', import.meta.url))

/** Starts a process that takes the install lock at `path`, with `env` added to its environment, and resolves once it holds it. */
export async function holdLockInChild(path: string, env: Readonly<Record<string, string>> = {}): Promise<ChildLockHolder> {
  const child = spawn(process.execPath, ['--conditions=retest-source', lockHolderScript, 'hold', path], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ...env } })
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  const first = await new Promise<string>((resolve) => {
    let text = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      text += chunk
      if (text.includes('\n')) resolve(text.slice(0, text.indexOf('\n')))
    })
    child.once('exit', () => resolve(text))
  })
  if (first !== 'held' || child.pid === undefined) {
    child.kill('SIGKILL')
    await exited
    throw new Error(`The lock holder did not take ${path}: ${first}`)
  }
  const pid = child.pid
  return {
    pid,
    release: async () => {
      child.stdin.end()
      await exited
    },
    kill: async () => {
      child.kill('SIGKILL')
      await exited
    },
  }
}

/** Takes the install lock at `path` once it is free, for up to five seconds: a holder that exits is passed over once `ps` shows it gone. */
export async function takeWhenFree(path: string): Promise<Extract<InstallLock, { ok: true }>> {
  const deadline = Date.now() + 5000
  for (;;) {
    const lock = await takeInstallLock(path)
    if (lock.ok) return lock
    if (Date.now() > deadline) assert.fail(`The install lock ${path} was still held after five seconds: ${lock.message}`)
    await sleep(50)
  }
}

/**
 * The newest generation of the install lock at `path`, and whether its holder let go of it: whether the released mark
 * named after that generation's own token is beside it.
 */
export function lockState(path: string): { readonly generation: number; readonly released: boolean } {
  const names = existsSync(path) ? readdirSync(path) : []
  const generation = Math.max(0, ...names.map((name) => Number(/^(\d+)\.json$/.exec(name)?.[1] ?? 0)))
  if (generation === 0) return { generation, released: false }
  const value: unknown = JSON.parse(readFileSync(join(path, `${generation}.json`), 'utf8'))
  const token = typeof value === 'object' && value !== null && 'token' in value && typeof value.token === 'string' ? value.token : ''
  return { generation, released: names.includes(`${generation}.${token}.released`) }
}

/** The port a server the test started listens on. */
export function listeningPort(server: Server): number {
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object', 'the server listens on a port')
  return address.port
}
