import type { ChildProcess } from 'node:child_process'
import type { Failure } from '../protocol/failures.ts'
import type { Exchanged } from './exchange.ts'
import type { HolderPlace } from './place.ts'
import type { CallContext, HolderStartMessage, LastHolder, ListAnswer, SessionCall, SessionReply } from './wire.ts'
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { errorMessage } from '../protocol/failures.ts'
import { isPlainObject } from '../protocol/schema.ts'
import { conditionArguments } from '../runner/test-file-process.ts'
import { retestVersion } from '../version.ts'
import { noHolderFailure } from './endings.ts'
import { exchange } from './exchange.ts'
import { isAlive, readLastHolder } from './holder-files.ts'
import { configOf, holderPlace } from './place.ts'
import { refusal, refusedAs, startingCalls, startVariable } from './wire.ts'

// What a door uses to reach its project's session holder: one call, one answer. A call that needs a holder starts one
// when none answers, and says what became of the one before; any other call answers from the holder's files. The
// client holds nothing between calls, and the only process it leaves running is the holder it started, which ends on
// its own. A client that started the holder keeps its start mark, so its later calls type the secrets of its
// environment, which is the holder's.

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

/** A call's answer, or its failure, and, when no holder answered first, what became of the one before. */
export type ClientAnswer = ({ readonly ok: true; readonly answer: unknown } | { readonly ok: false; readonly failure: Failure }) & { readonly lastHolder?: LastHolder }

/** How long a client waits to connect to a holder that is there. */
export const connectWithinMs = 2000

/** How long a client waits for an answer once connected. Every call the holder runs has its own, shorter, budgets. */
export const defaultAnswerWithinMs: number = 10 * 60_000

/** How long a starting holder has to say it is ready before the client that started it ends it. */
export const startWithinMs = 20_000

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

  /** Makes one call, starting a holder for a call that needs one when none answers. Never throws. */
  async call(call: SessionCall): Promise<ClientAnswer> {
    let found: { readonly config: string; readonly project: string }
    try {
      found = configOf(this.#options.config)
    } catch (error) {
      return { ok: false, failure: refusal('usage', `Retest could not read the config ${this.#options.config}: ${errorMessage(error)}`, 'bad-request') }
    }
    const place = this.#options.place ?? holderPlace(found.project)
    const first = await this.#exchange(place, found.config, call)
    if (first.kind === 'stopped') return stopped()
    const starts = startingCalls.has(call.call)
    if (first.kind === 'answered' && (!starts || !isEnding(first.reply))) return replied(first.reply)
    // A holder that took the call and broke may still be running; only one that is gone is replaced.
    if (first.kind === 'cut' && holderRuns(place)) return { ok: false, failure: refusal('session_lost', first.problem, 'holder-cut') }
    const lastHolder = first.kind === 'answered' ? undefined : readLastHolder(place)
    const last = lastHolder === undefined ? {} : { lastHolder }
    if (!starts) return { ...noHolderAnswer(call, lastHolder), ...last }
    const started = await this.#start(place)
    if (started.kind === 'failed') return { ok: false, failure: refusal('setup_failed', `The session holder could not start. ${started.message}`, 'holder-start'), ...last }
    const second = await this.#exchange(place, found.config, call)
    if (second.kind === 'stopped') return stopped()
    if (second.kind === 'answered') return { ...replied(second.reply), ...last }
    const problem = second.kind === 'cut' ? second.problem : `The session holder started, and nothing answers at ${place.address}.`
    return { ok: false, failure: refusal('setup_failed', problem, 'holder-start'), ...last }
  }

  #exchange(place: HolderPlace, config: string, call: SessionCall): Promise<Exchanged> {
    const context: CallContext = { id: `c-${randomUUID()}`, retest: retestVersion, config, ...(this.#starter === undefined ? {} : { starter: this.#starter }) }
    const { signal } = this.#options
    const answerWithinMs = this.#options.answerWithinMs ?? defaultAnswerWithinMs
    return exchange(place.address, context, call, { connectWithinMs, answerWithinMs, ...(signal === undefined ? {} : { signal }) })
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

/** Whether the holder a record names still runs, so a call it cut short is not a reason to start another. */
function holderRuns(place: HolderPlace): boolean {
  const last = readLastHolder(place)
  return last?.kind === 'died' && isAlive(last.pid)
}

// With no holder, a list is empty, and any other call says why there is no session to answer it.
function noHolderAnswer(call: SessionCall, last: LastHolder | undefined): ClientAnswer {
  if (call.call === 'list') {
    const answer: ListAnswer = { sessions: [], holder: null }
    return { ok: true, answer }
  }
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

function stopped(): ClientAnswer {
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
