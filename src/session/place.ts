import type { Stats } from 'node:fs'
import type { Failure } from '../protocol/failures.ts'
import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, posix, win32 } from 'node:path'
import { errorMessage } from '../protocol/failures.ts'
import { errorCode } from '../shared/error-code.ts'
import { refusal } from './wire.ts'

// Where a project's session holder listens, and the files it keeps beside its socket. A project is the folder its
// config file is in; its holder is named after a hash of that folder, so every command run against the same config
// reaches the same one. Only the same user reaches it: on macOS and Linux its folder is this user's own, mode 0700, and
// both the holder and every client check that before they use it; on Windows a named pipe's default access lets only
// its creator write to it, and its name carries a random part kept in the record in the user's own temporary folder.

/**
 * A project's holder: the folder it was named after and the key of that name, the private folder its files are in, the
 * socket path or pipe name it listens on, and its files. `record` holds the running holder's facts and is left behind
 * only by one that died; `ended` says how the last one ended; `counter` the last session number used; `lock` is held
 * while a holder starts; `log` is the holder's own log, and `logs` the folder of the holders' logs, one folder for each
 * holder, named after its process id.
 */
export type HolderPlace = {
  readonly project: string
  readonly key: string
  readonly folder: string
  readonly address: string
  readonly record: string
  readonly ended: string
  readonly lock: string
  readonly counter: string
  readonly log: string
  readonly logs: string
}

/** What a place is worked out from: the system, its temporary folder, and who the user is. */
export type PlaceSystem = { readonly platform: NodeJS.Platform; readonly tmpdir: string; readonly uid: number | undefined; readonly user: string }

// A socket's path holds at most 104 bytes on macOS and 108 on Linux, its terminating zero included.
const longestSocketPath = 100

/** This machine, as a place is worked out from. */
export function thisSystem(): PlaceSystem {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  return { platform: process.platform, tmpdir: tmpdir(), uid, user: userName() }
}

/**
 * The config file as every call names it, and the project it belongs to: its absolute real path, and the folder it is
 * in. Throws when the file is not there.
 *
 * @example configOf('/work/shop/retest.config.ts') // { config: '/work/shop/retest.config.ts', project: '/work/shop' }
 */
export function configOf(path: string): { readonly config: string; readonly project: string } {
  const config = realpathSync.native(path)
  return { config, project: dirname(config) }
}

/**
 * Where the holder of a project listens, and its files. On macOS and Linux the folder is `retest-<uid>` in the
 * temporary folder, or in `/tmp` when a socket path there would be too long; on Windows it is `retest-sessions` in the
 * user's temporary folder, and the holder listens on a named pipe that carries a hash of the user's name.
 *
 * @example holderPlace('/work/shop').address // '/tmp/retest-501/3f1c0e5b9a7d2c41.sock'
 */
export function holderPlace(project: string, system: PlaceSystem = thisSystem()): HolderPlace {
  const windows = system.platform === 'win32'
  const key = shortHash(windows ? project.toLowerCase() : project, 16)
  if (windows) {
    const folder = win32.join(system.tmpdir, 'retest-sessions')
    const address = `\\\\.\\pipe\\retest-session-${shortHash(system.user.toLowerCase(), 8)}-${key}`
    return placeIn(project, key, folder, address, win32.join)
  }
  const own = `retest-${system.uid ?? 'user'}`
  const inTemp = posix.join(system.tmpdir, own)
  const folder = Buffer.byteLength(posix.join(inTemp, `${key}.sock`)) <= longestSocketPath ? inTemp : posix.join('/tmp', own)
  return placeIn(project, key, folder, posix.join(folder, `${key}.sock`), posix.join)
}

/**
 * Makes the place's folder, and checks that it is this user's alone: on macOS and Linux a folder, not a link, owned by
 * this user, that nobody else may read or enter. A folder that is not is refused by name, and no holder runs there.
 *
 * @example preparePlace(holderPlace(project)) // undefined once the folder is ready
 */
export function preparePlace(place: HolderPlace, system: PlaceSystem = thisSystem()): Failure | undefined {
  try {
    mkdirSync(place.folder, { recursive: true, mode: 0o700 })
  } catch (error) {
    return refusal('setup_failed', `Retest could not make the folder for session holders, ${place.folder}: ${errorMessage(error)}`, 'holder-folder')
  }
  return checkPlace(place, system)
}

/**
 * Checks, before a client connects to a holder or reads a holder's files, that the place's folder is this user's alone,
 * as `preparePlace` does for a holder: on macOS and Linux a folder, not a link, owned by this user, that nobody else may
 * read or enter. A folder that is not there holds no holder, and passes. Another user who made the folder first could
 * listen there and answer every call, or write the files a client reads, so such a folder is refused by name.
 *
 * @example checkPlace(holderPlace(project)) // undefined when the folder is this user's alone, or not there
 */
export function checkPlace(place: HolderPlace, system: PlaceSystem = thisSystem()): Failure | undefined {
  if (system.platform === 'win32') return undefined
  let stats: Stats
  try {
    stats = lstatSync(place.folder)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined
    return refusal('setup_failed', `Retest could not check the folder for session holders, ${place.folder}: ${errorMessage(error)}`, 'holder-folder')
  }
  const problem =
    stats.isSymbolicLink() || !stats.isDirectory() ? 'it is not a folder of its own'
    : system.uid !== undefined && stats.uid !== system.uid ? `it belongs to user ${stats.uid}, not to this user, ${system.uid}`
    : (stats.mode & 0o077) !== 0 ? `others may use it (mode ${(stats.mode & 0o777).toString(8)})`
    : undefined
  if (problem === undefined) return undefined
  return refusal('setup_failed', `Retest keeps session holders in ${place.folder}, and ${problem}, so it uses no holder there. Remove it, and Retest makes it again for this user alone.`, 'holder-folder')
}

/**
 * Where the project's holder listens now: on macOS and Linux the place's socket; on Windows the named pipe the running
 * holder's record names, which is the place's name and a random part the holder chose, so another user cannot make the
 * pipe first. The record lives in the user's own temporary folder. Undefined on Windows when no record names one.
 *
 * @example currentAddress(holderPlace(project)) // '\\.\pipe\retest-session-1a2b3c4d-3f1c0e5b9a7d2c41-9e0f…'
 */
export function currentAddress(place: HolderPlace, system: PlaceSystem = thisSystem()): string | undefined {
  if (system.platform !== 'win32') return place.address
  try {
    const record: unknown = JSON.parse(readFileSync(place.record, 'utf8'))
    const address = typeof record === 'object' && record !== null && 'address' in record ? record.address : undefined
    return typeof address === 'string' && address.startsWith(`${place.address}-`) ? address : undefined
  } catch {
    return undefined
  }
}

/** A Windows pipe of its own for a holder that starts: the place's name and a random part. Elsewhere the socket. */
export function listeningAddress(place: HolderPlace, system: PlaceSystem = thisSystem()): string {
  return system.platform === 'win32' ? `${place.address}-${randomBytes(12).toString('hex')}` : place.address
}

function placeIn(project: string, key: string, folder: string, address: string, join: (...parts: string[]) => string): HolderPlace {
  return {
    project,
    key,
    folder,
    address,
    record: join(folder, `${key}.json`),
    ended: join(folder, `${key}.ended.json`),
    lock: join(folder, `${key}.lock`),
    counter: join(folder, `${key}.count`),
    log: join(folder, `${key}.log`),
    logs: join(folder, `${key}.logs`),
  }
}

function shortHash(text: string, length: number): string {
  return createHash('sha256').update(text).digest('hex').slice(0, length)
}

// The user a Windows pipe belongs to, by domain and name. A user with no entry in the system's user list, as in some
// containers, has only an id there, which a Unix place uses instead.
function userName(): string {
  if (process.platform === 'win32') return `${process.env['USERDOMAIN'] ?? ''}\\${process.env['USERNAME'] ?? ''}`
  try {
    return userInfo().username
  } catch {
    return ''
  }
}
