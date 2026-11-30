import type { HolderEnding } from './holder.ts'
import type { HolderPlace } from './place.ts'
import type { HolderFacts, LastHolder } from './wire.ts'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { errorMessage } from '../protocol/failures.ts'
import { isPlainObject, parse } from '../protocol/schema.ts'
import { errorCode } from '../shared/error-code.ts'
import { lastHolderSchema } from './wire.ts'

// The files a holder keeps beside its socket, each this user's alone: the lock a starting holder takes, the record of
// the running holder, how the last one ended, the last session number used, and the holder's own log. None holds a
// secret's value or a message a page or a config wrote.

/** A lock taken, and how to give it back. */
export type TakenLock = { readonly ok: true; release(): void } | { readonly ok: false; readonly message: string }

// How often a starting holder looks again at a lock another holder holds.
const lockPauseMs = 25

/**
 * Takes the lock a starting holder holds while it checks for another holder and starts listening, waiting up to
 * `waitMs` for one held by another starting holder. A lock whose holder process has ended is taken over.
 *
 * @example const lock = await takeLock(place.lock); if (lock.ok) lock.release()
 */
export async function takeLock(path: string, waitMs = 10_000): Promise<TakenLock> {
  const mark = `${process.pid} ${randomUUID()}\n`
  const deadline = performance.now() + waitMs
  for (;;) {
    try {
      writeFileSync(path, mark, { flag: 'wx', mode: 0o600 })
      return { ok: true, release: () => (readText(path) === mark ? rmSync(path, { force: true }) : undefined) }
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') return { ok: false, message: `Retest could not take the lock ${path}: ${errorMessage(error)}` }
    }
    const held = readText(path)
    const pid = Number(held?.split(' ')[0])
    if (held !== undefined && !(Number.isSafeInteger(pid) && pid > 0 && isAlive(pid))) {
      rmSync(path, { force: true })
      continue
    }
    if (performance.now() > deadline) return { ok: false, message: `Another session holder of this project is starting, and held ${path} for ${waitMs} ms.` }
    await sleep(lockPauseMs)
  }
}

/** Writes the running holder's record: who it is, and where it listens. */
export function writeRecord(place: HolderPlace, facts: HolderFacts, address: string = place.address): void {
  const record = { pid: facts.pid, startedAt: facts.startedAt, retest: facts.retest, project: facts.project, address }
  writeFileSync(place.record, `${JSON.stringify(record)}\n`, { mode: 0o600 })
}

/**
 * Writes how the holder `pid` ended, and removes its record, since it no longer runs. A record another holder wrote
 * since, one that started while this one closed its browsers, is that holder's and stays.
 */
export function writeEnding(place: HolderPlace, ending: HolderEnding, pid: number): void {
  const ended: LastHolder = { kind: 'ended', endedAt: ending.endedAt, why: ending.why, sessions: [...ending.sessions] }
  const record = readJson(place.record)
  if (isPlainObject(record) && record['pid'] !== pid) return
  writeFileSync(place.ended, `${JSON.stringify(ended)}\n`, { mode: 0o600 })
  rmSync(place.record, { force: true })
}

/**
 * What became of the project's last holder, when none answers: a record left behind says it died, with its process
 * id; otherwise the record of its ending says how it ended. Undefined when neither is there.
 *
 * @example readLastHolder(place) // { kind: 'died', pid: 4242, startedAt: '2026-11-29T10:00:00.000Z' }
 */
export function readLastHolder(place: HolderPlace): LastHolder | undefined {
  const record = readJson(place.record)
  if (isPlainObject(record)) {
    const { pid, startedAt } = record
    if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 && typeof startedAt === 'string') return { kind: 'died', pid, startedAt }
  }
  const ended = parse(lastHolderSchema, readJson(place.ended))
  return ended.ok ? ended.value : undefined
}

/**
 * Hands out session numbers from the last one the project's holders used, so a new holder never gives out an id an
 * old one gave. A number that cannot be written is still handed out, and the failure goes to `log`.
 *
 * @example const nextNumber = fileCounter(place.counter, (line) => appendLog(place.log, line)); nextNumber() // 1
 */
export function fileCounter(path: string, log: (line: string) => void): () => number {
  const text = readText(path)?.trim()
  let last = text !== undefined && /^\d+$/.test(text) ? Number(text) : 0
  return () => {
    last += 1
    try {
      writeFileSync(path, `${last}\n`, { mode: 0o600 })
    } catch (error) {
      log(`could not keep the session number ${last}: ${errorCode(error) ?? 'unknown error'}`)
    }
    return last
  }
}

/**
 * The SHA-256 of a config file's bytes, to tell whether it changed.
 *
 * @example await configFingerprint('/work/shop/retest.config.ts') // '9f2c…'
 */
export async function configFingerprint(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

/** Adds one line to the holder's log, with when. A log that cannot be written is left as it is. */
export function appendLog(path: string, line: string): void {
  try {
    appendFileSync(path, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 })
  } catch {
    // The log is the holder's own notes; losing a line of it changes nothing a door sees.
  }
}

/**
 * Whether a process runs under `pid`: one this user may signal, or one that refuses this user, which runs as well.
 *
 * @example isAlive(process.pid) // true
 */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errorCode(error) === 'EPERM'
  }
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function readJson(path: string): unknown {
  const text = readText(path)
  if (text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
