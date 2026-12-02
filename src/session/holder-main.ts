import type { HolderStartMessage } from './wire.ts'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { loadConfig } from '../config/load.ts'
import { errorMessage } from '../protocol/failures.ts'
import { retestVersion } from '../version.ts'
import { SessionHolder } from './holder.ts'
import { appendLog, configFingerprint, fileCounter, removeEndedLogs } from './holder-files.ts'
import { holderPlace } from './place.ts'
import { serveHolder } from './server.ts'
import { readHolderSettings } from './settings.ts'
import { findWebTarget } from './targets.ts'
import { startVariable } from './wire.ts'

// The session holder's process. A client forks it, detached, with the client's own environment and a start mark, and
// with nothing on its standard streams. It tells the client over the start channel that it is ready, that another
// holder of the project won, or why it could not start, and then serves until it ends. Its log holds its own lines
// only: when it started and ended, and the kind of an error it did not expect, never a message's text.

const project = readProject(process.argv.slice(2))
const starter = process.env[startVariable]
// The mark is the holder's alone; no browser and no config sees it.
delete process.env[startVariable]

const settings = readHolderSettings(process.env)
if (project === undefined || !settings.ok) {
  await tell({ kind: 'failed', message: project === undefined ? 'The session holder was started without --project <folder>.' : settings.ok ? '' : settings.failure.message })
  process.exit(2)
}

const place = holderPlace(project)
const log = (line: string): void => appendLog(place.log, line)
// This holder's own logs, its browsers' and its app servers', in a folder no other holder of the project writes to.
const logFolder = join(place.logs, String(process.pid))
const holder = new SessionHolder({
  project,
  retest: retestVersion,
  starter,
  env: process.env,
  settings: settings.settings,
  dependencies: {
    loadConfig: (path) => loadConfig(path),
    fingerprint: configFingerprint,
    findTarget: findWebTarget,
    nextNumber: fileCounter(place.counter, log),
    logFolder,
  },
})

const served = await serveHolder(holder, place)
if (!served.ok) {
  await holder.stop('empty')
  if (served.kind === 'lost') {
    await tell({ kind: 'lost' })
    process.exit(0)
  }
  log('could not start')
  await tell({ kind: 'failed', message: served.message })
  process.exit(2)
}

// The logs of a holder before this one that has ended go now, whatever ended it.
removeEndedLogs(place.logs, process.pid)
try {
  mkdirSync(logFolder, { recursive: true, mode: 0o700 })
} catch (error) {
  log('could not make the folder for its logs')
  await holder.stop('failed')
  await tell({ kind: 'failed', message: `The session holder could not make ${logFolder}: ${errorMessage(error)}` })
  process.exit(2)
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => void holder.stop('stopped'))
// An error Retest did not expect ends the holder, after it closes its sessions and browsers.
const unexpected = (error: unknown): void => {
  log(`unexpected ${error instanceof Error ? error.name : typeof error}${whereThrown(error)}`)
  void holder.stop('failed').finally(() => process.exit(1))
}
process.on('uncaughtException', unexpected)
process.on('unhandledRejection', unexpected)

log(`started, process ${process.pid}, Retest ${retestVersion}`)
await tell({ kind: 'ready', pid: process.pid })
const ending = await served.closed
log(`ended: ${ending.why}, ${ending.sessions.length} sessions${ending.problem === undefined ? '' : ', with a cleanup problem'}`)
process.exit(0)

// Tells the client that started the holder how its start went, once, if a client is still there to hear it.
function tell(message: HolderStartMessage): Promise<void> {
  return new Promise((resolve) => {
    if (process.send === undefined || !process.connected) {
      resolve()
      return
    }
    try {
      process.send(message, undefined, {}, () => resolve())
    } catch {
      resolve()
    }
  })
}

function readProject(args: readonly string[]): string | undefined {
  const at = args.indexOf('--project')
  const folder = at === -1 ? undefined : args[at + 1]
  return folder === undefined || folder === '' ? undefined : folder
}

// The file and line an error was thrown at, from the first frame of its stack: where to look, with none of its words.
function whereThrown(error: unknown): string {
  if (!(error instanceof Error) || error.stack === undefined) return ''
  const frame = error.stack.split('\n').find((line) => line.trimStart().startsWith('at '))
  const location = frame === undefined ? undefined : /\(?([^()\s]+:\d+:\d+)\)?$/.exec(frame.trim())?.[1]
  return location === undefined ? '' : ` at ${location}`
}
