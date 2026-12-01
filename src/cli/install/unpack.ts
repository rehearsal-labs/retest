import type { FileHandle } from 'node:fs/promises'
import type { ArchiveFormat } from '../../browser/builds.ts'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdtemp, open, realpath, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { crc32 } from 'node:zlib'
import { environmentVariable } from '../../browser/builds.ts'
import { describeCommand, runCommand } from '../../native/processes.ts'
import { Deadline } from '../../protocol/deadline.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { errorCode, isMissingFile } from '../../shared/error-code.ts'
import { removePath } from './file-changes.ts'

// Unpacks a zip whose checksum was already verified, with the system's own tools: ditto on macOS, unzip on Linux, and on
// Windows its own tar.exe, which is libarchive's bsdtar. Nothing is unpacked before its bytes match the pin, and
// nothing from an archive is ever run.

/** The tools that unpack archives, by absolute path. */
export type UnpackTools = { readonly ditto: string; readonly unzip: string; readonly tar: string }

// The tar a Git shell puts first on PATH is GNU tar, which reads no zip, so Windows' own is named by the Windows
// folder.
const windowsTar = win32.join(environmentVariable(process.env, 'SystemRoot', 'win32') ?? 'C:\\Windows', 'System32', 'tar.exe')

export const systemUnpackTools: UnpackTools = { ditto: '/usr/bin/ditto', unzip: '/usr/bin/unzip', tar: windowsTar }

/** What `unpackArchive` needs: the verified archive, how it is packed, an empty folder to unpack into, and the host. */
export type UnpackRequest = {
  readonly archive: string
  readonly format: ArchiveFormat
  readonly into: string
  readonly platform: NodeJS.Platform
  readonly tools: UnpackTools
  readonly signal: AbortSignal
  readonly timeoutMs: number
}

/**
 * Unpacks a verified zip into an empty folder, whole, keeping its links and modes, and returns why it could not, or
 * undefined once it has.
 *
 * @example await unpackArchive({ archive, format: { format: 'zip' }, into, platform: 'darwin', tools: systemUnpackTools, signal, timeoutMs: 600_000 })
 */
export async function unpackArchive(request: UnpackRequest): Promise<string | undefined> {
  if (request.platform === 'win32') return unpackWithTar(request, request.archive)
  if (request.platform === 'darwin') return run(request.tools.ditto, ['-x', '-k', request.archive, request.into], request, 'ditto')
  if (!(await exists(request.tools.unzip))) return `Unpacking a zip on Linux needs unzip at ${request.tools.unzip}. Install it, for example with apt-get install unzip, and run the install again.`
  return run(request.tools.unzip, ['-q', request.archive, '-d', request.into], request, 'unzip')
}

// bsdtar refuses a member whose path is absolute or climbs out with `..`, and makes no link a Windows build would need.
async function unpackWithTar(request: UnpackRequest, archive: string): Promise<string | undefined> {
  if (!(await exists(request.tools.tar))) return `Unpacking on Windows needs its own tar.exe at ${request.tools.tar}, which Windows includes from Windows 10 version 1803.`
  return run(request.tools.tar, ['-x', '-f', archive, '-C', request.into], request, 'tar')
}

async function run(tool: string, args: readonly string[], request: UnpackRequest, name: string): Promise<string | undefined> {
  const result = await runCommand(tool, args, { timeoutMs: request.timeoutMs, signal: request.signal })
  return result.code === 0 ? undefined : `Unpacking the archive failed: ${clause(describeCommand(name, result))}.`
}

// A command's account as a clause the sentence around it ends, without the full stop its last line may bring.
function clause(text: string): string {
  return text.replace(/\.+$/, '')
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, (error: unknown) => !isMissingFile(error))
}
