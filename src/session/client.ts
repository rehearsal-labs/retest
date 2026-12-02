import type { ChildProcess } from 'node:child_process'
import type { Failure } from '../protocol/failures.ts'
import type { Exchanged } from './exchange.ts'
import type { HolderPlace } from './place.ts'
import type { CallContext, EndArgs, HolderStartMessage, LastHolder, ListAnswer, SessionCall, SessionReply } from './wire.ts'
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { errorMessage } from '../protocol/failures.ts'
import { isPlainObject, parse } from '../protocol/schema.ts'
import { conditionArguments } from '../runner/test-file-process.ts'
import { retestVersion } from '../version.ts'
import { noHolderFailure } from './endings.ts'
import { exchange } from './exchange.ts'
import { endingHolder, isAlive, readLastHolder } from './holder-files.ts'
import { checkPlace, configOf, currentAddress, holderPlace } from './place.ts'
import { endAnswerSchema, refusal, refusedAs, startingCalls, startVariable } from './wire.ts'

// What a door uses to reach its project's session holder: one call, one answer. A call that needs a holder starts one
// when none answers, and says what became of the one before; any other call answers from the holder's files. A run
// always gets a holder of its own: the client ends the project's holder, which closes what it held, and starts a new
// one with its own environment, so the run types the secrets of the command that asked for it. The client holds
// nothing between calls, and the only process it leaves running is the holder it started, which ends on its own. A
// client that started the holder keeps its start mark, so its later calls type the secrets of its environment, which
// is the holder's.

/** How to start a holder: its project's place, the start mark to give it, and the environment it runs with. */
export type HolderStart = { readonly place: HolderPlace; readonly token: string; readonly env: Readonly<Record<string, string | undefined>> }

/** Starts a holder and says how its start went. */
export type StartHolder = (start: HolderStart) => Promise<HolderStartMessage>

/**
 * How a client is made. `config` is the config file every call names. `env` is the caller's environment, which a holder
 * this client starts runs with, and so reads its secrets from. `place` is where the project's holder is, found from the
 * config's folder by default; `start` starts a holder, by forking `holder-main.ts` by default.
 */
export type SessionClientOptions = {
  readonly config: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly signal?: AbortSignal
  readonly place?: HolderPlace
  readonly start?: StartHolder
  readonly answerWithinMs?: number
}

/**
 * What one call takes beside its arguments: `signal` stops it. A stopped call closes its connection, and the holder
 * stops the call it was running for it, as the client's own signal stops every call.
 */
export type CallOptions = { readonly signal?: AbortSignal }

/** A call's answer, or its failure, and, when no holder answered first, what became of the one before. */
export type ClientAnswer = ({ readonly ok: true; readonly answer: unknown } | { readonly ok: false; readonly failure: Failure }) & { readonly lastHolder?: LastHolder }

/** How long a client waits to connect to a holder that is there. */
export const connectWithinMs = 2000

/** How long a client waits for an answer once connected. Every call the holder runs has its own, shorter, budgets. */
export const defaultAnswerWithinMs: number = 10 * 60_000

/** How long a starting holder has to say it is ready before the client that started it ends it. */
export const startWithinMs = 20_000

/** How long a holder that answered `end` has to leave its place before a run gives up on starting its own. */
export const endWithinMs = 10_000

/**
 * How long a client waits for a holder to answer `end`. The holder closes every session and browser first, each within
 * its own budget. One that takes longer is then waited for as a holder that is ending.
 */
export const endAnswerWithinMs = 30_000

/**
 * How long after a holder began to end its record is still taken for that holder. A record marked longer ago is a
 * holder that died as it ended, whatever process has its id now.
 */
export const endingRecordMs = 60_000

const holderEntry = fileURLToPath(new URL(`./holder-main${extname(fileURLToPath(import.meta.url))}`, import.meta.url))

/**
 * A door's way to its project's session holder.
 *
 * @example const answer = await new SessionClient({ config, env: process.env }).call({ call: 'list', args: {} })
 */
export class SessionClient {
  readonly #options: SessionClientOptions
  #starter: string | undefined

  constructor(options: SessionClientOptions) {
    this.#options = options
  }

  /**
   * Makes one call, starting a holder for a call that needs one when none answers. Never throws. `options.signal` stops
   * this call alone: the connection closes, and the holder stops what it was running for it.
   */
  async call(call: SessionCall, options: CallOptions = {}): Promise<ClientAnswer> {
    const signals = [this.#options.signal, options.signal].filter((each) => each !== undefined)
    const signal = signals.length === 0 ? undefined : AbortSignal.any(signals)
    let found: { readonly config: string; readonly project: string }
    try {
      found = configOf(this.#options.config)
    } catch (error) {
      return { ok: false, failure: refusal('usage', `Retest could not read the config ${this.#options.config}: ${errorMessage(error)}`, 'bad-request') }
    }
    const place = this.#options.place ?? holderPlace(found.project)
    // Another user who made the holders' folder first could answer every call, or write the files a client reads.
    const unsafe = checkPlace(place)
    if (unsafe !== undefined) return { ok: false, failure: unsafe }
    if (call.call === 'run') return this.#runInOwnHolder(place, found.config, call, signal)
    const first = await this.#exchange(place, found.config, call, signal)
    if (first.kind === 'stopped') return stopped()
    const starts = startingCalls.has(call.call)
    if (first.kind === 'answered' && (!starts || !isEnding(first.reply))) return replied(first.reply)
    // A holder that is ending took no call, and is waited for until it leaves its place. One that took the call and
    // broke, and keeps running past that wait, is never replaced.
    const left = await leaving(place, signal)
    if (left === 'stopped') return stopped()
    if (first.kind === 'cut' && left === 'there') return { ok: false, failure: refusal('session_lost', first.problem, 'holder-cut') }
    const lastHolder = first.kind === 'answered' ? undefined : readLastHolder(place)
    const last = lastHolder === undefined ? {} : { lastHolder }
    if (!starts) return { ...(await noHolderAnswer(call, found.project, lastHolder)), ...last }
    const started = await this.#start(place)
    if (started.kind === 'failed') return { ok: false, failure: refusal('setup_failed', `The session holder could not start. ${started.message}`, 'holder-start'), ...last }
    const second = await this.#exchange(place, found.config, call, signal)
    if (second.kind === 'stopped') return stopped()
    if (second.kind === 'answered') return { ...replied(second.reply), ...last }
    const problem = second.kind === 'cut' ? second.problem : `The session holder started, and nothing answers at ${place.address}.`
    return { ok: false, failure: refusal('setup_failed', problem, 'holder-start'), ...last }
  }

  // A run in a holder this client starts for it: the project's holder ends first, closing what it held and saying how,
  // then a new one starts with this client's environment and runs the test.
  async #runInOwnHolder(place: HolderPlace, config: string, call: SessionCall, signal: AbortSignal | undefined): Promise<ClientAnswer> {
    const ended = await this.#endHolder(place, config, signal)
    if (!ended.ok) return ended
    const last = ended.lastHolder === undefined ? {} : { lastHolder: ended.lastHolder }
    // The mark of a holder that ended matches no other holder, so it stays until a start of this client's replaces it:
    // a run that loses the race for the holder to another call of this client leaves that call's mark as it is.
    const started = await this.#start(place)
    if (started.kind === 'failed') return { ok: false, failure: refusal('setup_failed', `The session holder could not start. ${started.message}`, 'holder-start'), ...last }
    if (started.kind === 'lost') {
      const message = 'Another command started a session holder for this project as this run started its own, so Retest ran nothing. Run it again.'
      return { ok: false, failure: refusal('setup_failed', message, 'holder-taken'), ...last }
    }
    const answered = await this.#exchange(place, config, call, signal)
    if (answered.kind === 'stopped') return stopped()
    if (answered.kind === 'answered') return { ...replied(answered.reply), ...last }
    if (answered.kind === 'cut') return { ok: false, failure: refusal('session_lost', answered.problem, 'holder-cut'), ...last }
    return { ok: false, failure: refusal('setup_failed', `The session holder started, and nothing answers at ${place.address}.`, 'holder-start'), ...last }
  }

  /**
   * Ends the project's holder before a plain `retest run`, when one runs, so that the run never reuses an app server a
   * session holds: the holder closes every session and screen and every server it started, and its sessions end as
   * `run`, which a later call naming one of them reads. Starts no holder. Never throws.
   */
  async endForRun(): Promise<{ readonly ok: true } | { readonly ok: false; readonly failure: Failure }> {
    let found: { readonly config: string; readonly project: string }
    try {
      found = configOf(this.#options.config)
    } catch (error) {
      return { ok: false, failure: refusal('usage', `Retest could not read the config ${this.#options.config}: ${errorMessage(error)}`, 'bad-request') }
    }
    const place = this.#options.place ?? holderPlace(found.project)
    // A folder that is not this user's holds no holder of this user's, so there is nothing to end there.
    if (checkPlace(place) !== undefined) return { ok: true }
    const ended = await this.#endHolder(place, found.config, this.#options.signal, { why: 'run' })
    return ended.ok ? { ok: true } : ended
  }

  // Ends the project's holder, if one answers, and waits until it has left its place; says what became of it.
  async #endHolder(place: HolderPlace, config: string, signal: AbortSignal | undefined, args: EndArgs = {}): Promise<{ readonly ok: true; readonly lastHolder?: LastHolder } | { readonly ok: false; readonly failure: Failure }> {
    const asked = await this.#exchange(place, config, { call: 'end', args }, signal, endAnswerWithinMs)
    if (asked.kind === 'stopped') return stopped()
    if (asked.kind === 'absent' || asked.kind === 'cut') {
      // Nothing listens, or the connection was cut: a holder that is ending has stopped listening and closes its
      // browsers before it leaves its place, so the run waits for it, as for one that answered.
      const left = await leaving(place, signal)
      if (left === 'stopped') return stopped()
      if (left === 'there' && asked.kind === 'cut') return { ok: false, failure: refusal('session_lost', asked.problem, 'holder-cut') }
      if (left === 'there') {
        const pid = readLastHolder(place)
        const named = pid?.kind === 'died' ? ` (process ${pid.pid})` : ''
        const message = `The session holder for this project${named} answers no call and did not end within ${endWithinMs} ms, so Retest ran nothing. Its log is ${place.log}.`
        return { ok: false, failure: refusal('setup_failed', message, 'holder-start') }
      }
      const last = readLastHolder(place)
      return last?.kind === 'died' ? { ok: true, lastHolder: last } : { ok: true }
    }
    if (!asked.reply.ok) return { ok: false, failure: asked.reply.failure }
    const read = parse(endAnswerSchema, asked.reply.answer)
    if (!read.ok) return { ok: false, failure: refusal('session_lost', 'The session holder answered its end in a shape this Retest does not read.', 'bad-answer') }
    const { pid, sessions } = read.value
    const deadline = performance.now() + endWithinMs
    while (holderEnding(place, pid)) {
      if (performance.now() > deadline) {
        const message = `The session holder for this project (process ${pid}) closed its sessions and did not end within ${endWithinMs} ms, so Retest ran nothing. Its log is ${place.log}.`
        return { ok: false, failure: refusal('setup_failed', message, 'holder-start') }
      }
      await sleep(25)
    }
    return { ok: true, lastHolder: { kind: 'ended', endedAt: new Date().toISOString(), why: 'stopped', sessions } }
  }

  #exchange(place: HolderPlace, config: string, call: SessionCall, signal: AbortSignal | undefined, answerWithin?: number): Promise<Exchanged> {
    // On Windows the holder's pipe is named in its record; with none, no holder runs.
    const address = currentAddress(place)
    if (address === undefined) return Promise.resolve({ kind: 'absent', code: undefined })
    const context: CallContext = { id: `c-${randomUUID()}`, retest: retestVersion, config, ...(this.#starter === undefined ? {} : { starter: this.#starter }) }
    const answerWithinMs = Math.min(this.#options.answerWithinMs ?? defaultAnswerWithinMs, answerWithin ?? Number.POSITIVE_INFINITY)
    return exchange(address, context, call, { connectWithinMs, answerWithinMs, ...(signal === undefined ? {} : { signal }) })
  }

  async #start(place: HolderPlace): Promise<HolderStartMessage> {
    const token = randomUUID()
    const start = this.#options.start ?? forkHolder
    const started = await start({ place, token, env: this.#options.env })
    // A holder another call started won; this client shares no environment with it.
    if (started.kind === 'ready') this.#starter = token
    return started
  }
}

/**
 * Starts a holder the way the client does: `holder-main` forked with the same Node conditions as this process, in its
 * own process group and with no console of its own, nothing on its standard streams, the caller's environment and the
 * start mark. It answers once the holder says how its start went; then the client lets go of it, so the caller can exit
 * and leave only the holder. A holder that says nothing within `startWithinMs` is ended.
 *
 * @example const started = await forkHolder({ place, token: randomUUID(), env: process.env })
 */
export function forkHolder(start: HolderStart): Promise<HolderStartMessage> {
  const { promise, resolve } = Promise.withResolvers<HolderStartMessage>()
  let child: ChildProcess
  try {
    child = fork(holderEntry, ['--project', start.place.project], {
      cwd: start.place.project,
      detached: true,
      env: { ...start.env, [startVariable]: start.token },
      execArgv: conditionArguments(process.execArgv),
      serialization: 'json',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
    })
  } catch (error) {
    resolve({ kind: 'failed', message: `Retest could not start it: ${errorMessage(error)}` })
    return promise
  }
  const heard = (message: unknown): void => {
    const read = readStartMessage(message)
    if (read !== undefined) finish(read)
  }
  const failed = (error: Error): void => finish({ kind: 'failed', message: `Retest could not start it: ${error.message}` })
  const exited = (code: number | null, signal: NodeJS.Signals | null): void => {
    finish({ kind: 'failed', message: `It exited with ${signal ?? `code ${String(code)}`} before it was ready. Its log is ${start.place.log}.` })
  }
  const timer = setTimeout(() => {
    child.kill('SIGKILL')
    finish({ kind: 'failed', message: `It did not say it was ready within ${startWithinMs} ms, so Retest ended it. Its log is ${start.place.log}.` })
  }, startWithinMs)
  function finish(message: HolderStartMessage): void {
    clearTimeout(timer)
    child.off('message', heard)
    child.off('error', failed)
    child.off('exit', exited)
    if (child.connected) child.disconnect()
    child.unref()
    resolve(message)
  }
  child.on('message', heard)
  child.once('error', failed)
  child.once('exit', exited)
  return promise
}

/**
 * Whether the holder a record names is ending and still runs, so a call it cut short is not a reason to start another,
 * and a run waits for it to leave: it marked its record as it began to end, less than `endingRecordMs` ago, and a
 * process runs under its id. `pid` narrows it to the holder that answered an end. A record with no such mark is a holder
 * that died, whatever process has its id now, since a holder marks its record before it stops answering. A holder
 * removes its record once it has closed its sessions and its socket, and then it exits.
 */
function holderEnding(place: HolderPlace, pid?: number): boolean {
  const ending = endingHolder(place)
  if (ending === undefined || (pid !== undefined && ending.pid !== pid)) return false
  return Date.now() - ending.since < endingRecordMs && isAlive(ending.pid)
}

/**
 * Waits, at most `endWithinMs`, while the project's place is held by a holder that runs and did not answer: one that is
 * ending has stopped listening and leaves its place once it has closed its browsers. Says whether it `left`, is still
 * `there`, or the caller `stopped` waiting. A holder that died, or none, has left at once.
 */
async function leaving(place: HolderPlace, signal: AbortSignal | undefined): Promise<'left' | 'there' | 'stopped'> {
  const deadline = performance.now() + endWithinMs
  while (holderEnding(place)) {
    if (signal?.aborted === true) return 'stopped'
    if (performance.now() > deadline) return 'there'
    await sleep(25)
  }
  return 'left'
}

// With no holder, a list is empty, a run folder's trace is read from its files with no screen open, and any other call
// says why there is no session to answer it.
// The run call's module, which reads run folders, loads only for a trace: a plain run that ends a holder never needs it.
async function noHolderAnswer(call: SessionCall, project: string, last: LastHolder | undefined): Promise<ClientAnswer> {
  if (call.call === 'list') {
    const answer: ListAnswer = { sessions: [], holder: null }
    return { ok: true, answer }
  }
  if (call.call === 'trace') return (await import('./run-call.ts')).traceOfFolder(call.args, project, () => undefined)
  const args: Readonly<Record<string, unknown>> = call.args
  const named = args['session']
  return { ok: false, failure: noHolderFailure(typeof named === 'string' ? named : undefined, last) }
}

function replied(reply: SessionReply): ClientAnswer {
  return reply.ok ? { ok: true, answer: reply.answer } : { ok: false, failure: reply.failure }
}

function isEnding(reply: SessionReply): boolean {
  return !reply.ok && refusedAs(reply.failure) === 'holder-ending'
}

function stopped(): { readonly ok: false; readonly failure: Failure } {
  return { ok: false, failure: refusal('interrupted', 'The call to the session holder was stopped.', 'stopped') }
}

function readStartMessage(message: unknown): HolderStartMessage | undefined {
  if (!isPlainObject(message)) return undefined
  const { kind, pid, message: text } = message
  if (kind === 'ready' && typeof pid === 'number') return { kind, pid }
  if (kind === 'lost') return { kind }
  if (kind === 'failed' && typeof text === 'string') return { kind, message: text }
  return undefined
}
