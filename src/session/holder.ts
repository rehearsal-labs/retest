import type { AgentSession } from '../agent/session.ts'
import type { AgentLaunchers } from '../agent/targets.ts'
import type { WebEngine } from '../browser/contract.ts'
import type { LoadedConfig } from '../config/loaded.ts'
import type { ConfigResult } from '../config/validate.ts'
import type { Failure } from '../protocol/failures.ts'
import type { HolderSettings } from './settings.ts'
import type { FindTarget, HostTargets } from './targets.ts'
import type { CallAnswer, CallContext, CloseAnswer, CloseArgs, EndedSession, EndingKind, HelloAnswer, HolderEndReason, HolderFacts, LaterCall, ListAnswer, OpenAnswer, OpenArgs, SessionFacts, SessionRequest } from './wire.ts'
import { AgentHost, AgentHostError } from '../agent/host.ts'
import { judgeVariables } from '../evaluation/judges.ts'
import { errorMessage, failure } from '../protocol/failures.ts'
import { readOrigin } from '../protocol/url.ts'
import { resolveSecrets, secretVariables } from '../runner/secrets.ts'
import { SessionBudget } from '../runner/sessions.ts'
import { timerMs } from '../runner/timer.ts'
import { endedSessionFailure } from './endings.ts'
import { chooseTarget, hostTargets } from './targets.ts'
import { refusal, startVariable } from './wire.ts'

// The session holder: one agent host, held by one long-lived process for one project, and the calls a door makes on
// it. It reads the project's config once, at its first open, the way `retest run` reads it, and keeps it for its life.
// Each open gives a session of that host a short id; a session runs one call at a time. The holder ends when its last
// session ends, when nothing has called it for its idle time, or soon after it started if nobody opened anything.
// It knows nothing of sockets: `server.ts` hands it each call.

/** The most sessions one holder keeps open at once. */
export const holderSessionLimit = 4

/** How long a holder that has served no call waits for its first before it ends. */
export const emptyHolderMs = 10_000

// What the holder's sessions count against in the session budget, and what they are for.
const owner = 'door'

// How many ended sessions a holder remembers, to say how each ended.
const rememberedEndings = 64

/**
 * What a holder reaches outside itself. `loadConfig` imports and validates a config file; `fingerprint` reads it as
 * it stands, to tell whether it changed; `findTarget` finds a web target's browser; `launchers` replace the drivers'
 * own, as a test of Retest does; `nextNumber` hands out session numbers, kept across holders of the project;
 * `logFolder` is the absolute folder the browsers' logs go to.
 */
export type HolderDependencies = {
  readonly loadConfig: (path: string) => Promise<ConfigResult>
  readonly fingerprint: (path: string) => Promise<string>
  readonly findTarget: FindTarget
  readonly launchers?: AgentLaunchers
  readonly nextNumber: () => number
  readonly logFolder: string
}

/**
 * A call another lane builds, on one held session. The holder finds the session the call names, refuses a second call
 * while one runs, and hands it the session.
 */
export type SessionCallHandler = (held: HeldSession, args: Readonly<Record<string, unknown>>) => Promise<CallAnswer>

/**
 * How a holder is made. `starter` is the start mark the process that started it was given, which its calls carry;
 * `env` is the holder's own environment, its starter's, which secrets are read from. `calls` are the later calls
 * built so far; a call left out answers that it is not built yet. `emptyMs` is how long it waits for a first call.
 */
export type HolderOptions = {
  readonly project: string
  readonly retest: string
  readonly starter: string | undefined
  readonly env: Readonly<Record<string, string | undefined>>
  readonly settings: HolderSettings
  readonly dependencies: HolderDependencies
  readonly calls?: Readonly<Partial<Record<LaterCall, SessionCallHandler>>>
  readonly pid?: number
  readonly emptyMs?: number
  readonly now?: () => Date
}

/**
 * A session the holder keeps: its id, the agent session, the app and target it runs, its engine and base URL, the
 * secrets it may type, when it opened and was last called, and the call it runs now.
 */
export type HeldSession = {
  readonly id: string
  readonly session: AgentSession
  readonly app: string
  readonly target: string
  readonly engine: WebEngine
  readonly baseUrl: string | undefined
  readonly secrets: readonly string[]
  readonly openedAt: Date
  lastCallAt: Date
  running: string | undefined
}

/** How a holder ended: when, why, how each of its sessions ended, and what went wrong closing its browsers. */
export type HolderEnding = { readonly endedAt: string; readonly why: HolderEndReason; readonly sessions: readonly EndedSession[]; readonly problem?: string }

// The config a holder read at its first open, and everything made from it.
type Bound = { readonly config: string; readonly fingerprint: string; readonly loaded: LoadedConfig; readonly targets: HostTargets; readonly host: AgentHost; readonly secretNames: readonly string[] }
type Binding = { readonly ok: true; readonly bound: Bound } | { readonly ok: false; readonly failure: Failure }

/**
 * A session holder. `answer` serves one call and never throws; `stop` ends every session, closes every browser and
 * settles `ended`. The server tells it when a connection arrives and leaves, so it never ends while a caller waits.
 */
export class SessionHolder {
  readonly startedAt: Date
  readonly pid: number
  readonly #options: HolderOptions
  readonly #now: () => Date
  readonly #sessions = new Map<string, HeldSession>()
  readonly #endings: EndedSession[] = []
  readonly #ended = Promise.withResolvers<HolderEnding>()
  readonly #endingStarted = Promise.withResolvers<void>()
  #binding: Promise<Binding> | undefined
  #config: string | undefined
  #running = 0
  #connections = 0
  #opened = 0
  #called = false
  #waited = false
  #stopping: Promise<HolderEnding> | undefined
  #idleTimer: NodeJS.Timeout | undefined
  readonly #emptyTimer: NodeJS.Timeout

  constructor(options: HolderOptions) {
    this.#options = options
    this.#now = options.now ?? (() => new Date())
    this.startedAt = this.#now()
    this.pid = options.pid ?? process.pid
    this.#emptyTimer = setTimeout(() => {
      this.#waited = true
      this.#maybeEnd()
    }, timerMs(options.emptyMs ?? emptyHolderMs))
    this.#touch()
  }

  /** Settles once the holder has ended, with how. */
  get ended(): Promise<HolderEnding> {
    return this.#ended.promise
  }

  /** Whether the holder is ending or has ended. */
  get ending(): boolean {
    return this.#stopping !== undefined
  }

  /** Settles as the holder begins to end, before it closes its sessions and browsers. */
  get endingStarted(): Promise<void> {
    return this.#endingStarted.promise
  }

  /** What the holder says of itself. */
  facts(): HolderFacts {
    return { pid: this.pid, startedAt: this.startedAt.toISOString(), retest: this.#options.retest, project: this.#options.project, config: this.#config ?? null, sessions: this.#sessions.size }
  }

  /** A caller connected. */
  arrived(): void {
    this.#connections += 1
  }

  /** A caller's connection closed. */
  left(): void {
    this.#connections = Math.max(0, this.#connections - 1)
    this.#maybeEnd()
  }

  /** Serves one call. Never throws: anything that went wrong is the answer's failure. */
  async answer(request: SessionRequest): Promise<CallAnswer> {
    if (this.#stopping !== undefined) return { ok: false, failure: refusal('interrupted', 'The session holder is ending, so it took no new call.', 'holder-ending') }
    if (request.call === 'hello') {
      const answer: HelloAnswer = { holder: this.facts() }
      return { ok: true, answer }
    }
    if (request.retest !== this.#options.retest && request.call !== 'list' && request.call !== 'close') {
      const message = `The session holder for this project runs Retest ${this.#options.retest}, and this command is Retest ${request.retest}. Close its sessions, and the next open starts a holder of this version.`
      return { ok: false, failure: refusal('setup_failed', message, 'retest-version', { holder: this.#options.retest }) }
    }
    this.#running += 1
    this.#touch()
    try {
      switch (request.call) {
        case 'open':
          return await this.#open(request, request.args)
        case 'close':
          return await this.#close(request.args)
        case 'list':
          return { ok: true, answer: this.#list() }
        default:
          return await this.#later(request, request.call, request.args)
      }
    } catch (error) {
      return { ok: false, failure: failure('test_error', `The session holder failed on a ${request.call} call: ${errorMessage(error)}`) }
    } finally {
      this.#running -= 1
      this.#called = true
      this.#touch()
      this.#maybeEnd()
    }
  }

  /** Ends every session, closes every browser the holder launched, and settles `ended`. A second call waits for the first. */
  stop(why: HolderEndReason): Promise<HolderEnding> {
    if (this.#stopping === undefined) {
      this.#endingStarted.resolve()
      this.#stopping = this.#stop(why)
    }
    return this.#stopping
  }

  async #stop(why: HolderEndReason): Promise<HolderEnding> {
    clearTimeout(this.#idleTimer)
    clearTimeout(this.#emptyTimer)
    let problem: string | undefined
    const binding = this.#binding
    const bound = binding === undefined ? undefined : await binding
    if (bound?.ok === true) {
      const closed = await bound.bound.host.close()
      if (!closed.ok) problem = closed.failure.message
    }
    for (const held of [...this.#sessions.values()]) this.#forget(held, held.session.ending?.kind ?? 'stopped', held.session.ending?.reason?.message)
    const ending: HolderEnding = { endedAt: this.#now().toISOString(), why, sessions: [...this.#endings], ...(problem === undefined ? {} : { problem }) }
    this.#ended.resolve(ending)
    return ending
  }

  async #open(request: CallContext, args: OpenArgs): Promise<CallAnswer> {
    const binding = await this.#bound(request.config)
    if (!binding.ok) return binding
    const { bound } = binding
    if (this.#sessions.size >= holderSessionLimit) {
      const message = `This project already has ${this.#sessions.size} sessions open, the most the session holder keeps at once. Close one first: ${this.#openIds()}.`
      return { ok: false, failure: refusal('usage', message, 'too-many-sessions', { limit: holderSessionLimit }) }
    }
    const chosen = chooseTarget(bound.loaded, bound.targets, args)
    if (!chosen.ok) return chosen
    const starter = this.#options.starter !== undefined && request.starter === this.#options.starter
    const opened = await bound.host.open({
      owner,
      app: chosen.app,
      purpose: owner,
      target: chosen.hostTarget,
      engine: chosen.engine,
      ...(chosen.baseUrl === undefined ? {} : { baseUrl: chosen.baseUrl }),
      // Only the process that started the holder shares its environment, so only its sessions type its secrets.
      ...(starter ? {} : { secrets: [] }),
      waitMs: 1,
    })
    if (!opened.ok) return { ok: false, failure: opened.failure }
    const { session } = opened
    if (this.#stopping !== undefined) {
      await session.end()
      return { ok: false, failure: refusal('interrupted', 'The session holder ended while the session opened, so Retest closed it.', 'holder-ending') }
    }
    const now = this.#now()
    const held: HeldSession = {
      id: `s${this.#options.dependencies.nextNumber()}`,
      session,
      app: chosen.app,
      target: chosen.target,
      engine: chosen.engine,
      baseUrl: chosen.baseUrl,
      secrets: starter ? bound.secretNames : [],
      openedAt: now,
      lastCallAt: now,
      running: undefined,
    }
    this.#sessions.set(held.id, held)
    this.#opened += 1
    void session.ended.then((ended) => this.#forget(held, ended.ending.kind, ended.ending.reason?.message))
    const answer: OpenAnswer = { session: this.#sessionFacts(held), withheld: starter ? [] : [...bound.secretNames], holder: this.facts() }
    return { ok: true, answer }
  }

  async #close(args: CloseArgs): Promise<CallAnswer> {
    const which = this.#which(args.session)
    if (!which.ok) return which
    const { held } = which
    const ended = await held.session.end()
    this.#forget(held, ended.ending.kind, ended.ending.reason?.message)
    const holderEnding = this.#sessions.size === 0 && this.#running <= 1 && this.#connections <= 1
    const answer: CloseAnswer = { session: { id: held.id, ending: ended.ending.kind }, ...(ended.ok ? {} : { problem: ended.failure.message }), holderEnding }
    return { ok: true, answer }
  }

  #list(): ListAnswer {
    return { sessions: [...this.#sessions.values()].map((held) => this.#sessionFacts(held)), holder: this.facts() }
  }

  // A call another lane builds: refused by name until it is, and otherwise run on the one session it names, one at a
  // time, on the config the session was opened with.
  async #later(request: CallContext, call: LaterCall, args: Readonly<Record<string, unknown>>): Promise<CallAnswer> {
    const handler = this.#options.calls?.[call]
    if (handler === undefined) return { ok: false, failure: refusal('unsupported', `The session call ${call} is not built yet.`, 'not-built', { call }) }
    const named = args['session']
    if (named !== undefined && typeof named !== 'string') return { ok: false, failure: refusal('usage', `The ${call} call names its session by its id, such as "s1".`, 'bad-request') }
    const which = this.#which(named)
    if (!which.ok) return which
    const { held } = which
    if (held.running !== undefined) {
      const message = `Session ${held.id} is still running a ${held.running} call, so Retest did not start this ${call} call. A session takes one call at a time.`
      return { ok: false, failure: refusal('concurrent_commands', message, 'concurrent', { session: held.id, running: held.running }) }
    }
    held.running = call
    held.lastCallAt = this.#now()
    try {
      const binding = await this.#bound(request.config)
      if (!binding.ok) return binding
      return await handler(held, args)
    } finally {
      held.running = undefined
      held.lastCallAt = this.#now()
    }
  }

  // The config the holder read at its first open, read now if this is it. A later call must name the same file, and
  // the file must hold what it held then: the holder's browsers and secrets came from it.
  async #bound(config: string): Promise<Binding> {
    const fresh = this.#binding === undefined
    this.#binding ??= this.#bind(config)
    const binding = this.#binding
    const result = await binding
    if (!result.ok) {
      if (this.#binding === binding) this.#binding = undefined
      return result
    }
    if (fresh) return result
    const problem = await this.#sameConfig(result.bound, config)
    return problem === undefined ? result : { ok: false, failure: problem }
  }

  async #sameConfig(bound: Bound, config: string): Promise<Failure | undefined> {
    if (config !== bound.config) {
      const message = `The session holder for this folder serves ${bound.config}, and this call names ${config}. Close its sessions to use another config.`
      return refusal('usage', message, 'other-config', { config: bound.config })
    }
    let now: string
    try {
      now = await this.#options.dependencies.fingerprint(config)
    } catch (error) {
      return refusal('usage', `Retest could not read ${config}: ${errorMessage(error)}`, 'config-changed', { config })
    }
    if (now === bound.fingerprint) return undefined
    const held = this.#openIds()
    const message = `${config} changed since the session holder read it to open ${held === '' ? 'its sessions' : held}. Close the sessions it holds, and the next open reads the config again.`
    return refusal('usage', message, 'config-changed', { config })
  }

  // Reads the config as `retest run` reads it, resolves its secrets from the holder's own environment, finds each web
  // target's browser, and makes the agent host every session opens in.
  async #bind(config: string): Promise<Binding> {
    const { dependencies, settings, env } = this.#options
    const loaded = await dependencies.loadConfig(config)
    if (!loaded.ok) return loaded
    let fingerprint: string
    try {
      fingerprint = await dependencies.fingerprint(config)
    } catch (error) {
      return { ok: false, failure: refusal('usage', `Retest could not read ${config}: ${errorMessage(error)}`, 'bad-request', { config }) }
    }
    const secrets = resolveSecrets(loaded.config, env)
    if (!secrets.ok) return secrets
    const targets = await hostTargets(loaded.config, dependencies.findTarget)
    if (Object.keys(targets.targets).length === 0) {
      const [first] = targets.problems.values()
      return { ok: false, failure: first ?? refusal('unsupported', 'The config has no browser target, and a session through the session holder runs in a browser.', 'no-web-target') }
    }
    // An agent host types a secret only on web origins; a native app's bundle id has no place in a session.
    const origins = Object.fromEntries([...loaded.config.secrets].map(([name, secret]) => [name, secret.origins.filter((origin) => readOrigin(origin) !== undefined)]))
    let host: AgentHost
    try {
      host = new AgentHost({
        targets: targets.targets,
        budget: new SessionBudget({ perOwner: holderSessionLimit, host: holderSessionLimit }),
        logFolder: dependencies.logFolder,
        timeouts: { hold: settings.holdMs, lease: settings.idleMs },
        ...(dependencies.launchers === undefined ? {} : { launchers: dependencies.launchers }),
        ...(secrets.secrets.size === 0 ? {} : { secrets: { values: Object.fromEntries(secrets.secrets), origins } }),
        hiddenVariables: [...secretVariables(loaded.config.secrets), ...judgeVariables(loaded.config.evaluation), startVariable],
      })
    } catch (error) {
      return { ok: false, failure: error instanceof AgentHostError ? error.failure : failure('setup_failed', `Retest could not make the session holder's agent host: ${errorMessage(error)}`) }
    }
    this.#config = config
    return { ok: true, bound: { config, fingerprint, loaded: loaded.config, targets, host, secretNames: [...secrets.secrets.keys()] } }
  }

  // The session a call names, or the only one open when it names none; an ended one is refused with how it ended.
  #which(name: string | undefined): { ok: true; held: HeldSession } | { ok: false; failure: Failure } {
    if (name === undefined) {
      const open = [...this.#sessions.values()]
      const [only] = open
      if (open.length === 1 && only !== undefined) return { ok: true, held: only }
      if (open.length === 0) return { ok: false, failure: refusal('usage', 'No session is open.', 'no-session') }
      return { ok: false, failure: refusal('usage', `${open.length} sessions are open: ${this.#openIds()}. Name the one you mean.`, 'which-session') }
    }
    const held = this.#sessions.get(name)
    if (held !== undefined) return { ok: true, held }
    const ended = this.#endings.findLast((each) => each.id === name)
    if (ended !== undefined) return { ok: false, failure: endedSessionFailure(ended) }
    const open = this.#openIds()
    return { ok: false, failure: refusal('usage', `There is no session ${name}.${open === '' ? ' No session is open.' : ` Open now: ${open}.`}`, 'unknown-session', { session: name }) }
  }

  #openIds(): string {
    return [...this.#sessions.keys()].join(', ')
  }

  #sessionFacts(held: HeldSession): SessionFacts {
    const { runtime } = held.session
    return {
      id: held.id,
      app: held.app,
      target: held.target,
      engine: held.engine,
      address: held.session.address ?? null,
      baseUrl: held.baseUrl ?? null,
      openedAt: held.openedAt.toISOString(),
      lastCallAt: held.lastCallAt.toISOString(),
      secrets: [...held.secrets],
      browser: { product: runtime.product, version: runtime.version, processIds: [...runtime.processIds] },
    }
  }

  // A session that ended, however it ended, leaves the holder and is remembered with how it ended.
  #forget(held: HeldSession, ending: EndingKind, message: string | undefined): void {
    if (this.#sessions.get(held.id) !== held) return
    this.#sessions.delete(held.id)
    this.#endings.push({ id: held.id, app: held.app, ending, ...(message === undefined || ending === 'ended' ? {} : { message }) })
    if (this.#endings.length > rememberedEndings) this.#endings.shift()
    this.#maybeEnd()
  }

  // Every call starts the holder's idle time again. A call still running is a caller waiting for its answer.
  #touch(): void {
    if (this.#stopping !== undefined) return
    clearTimeout(this.#idleTimer)
    this.#idleTimer = setTimeout(() => {
      if (this.#running > 0) this.#touch()
      else void this.stop('idle')
    }, timerMs(this.#options.settings.idleMs))
  }

  // The holder ends once nothing is open, running or connected: when its last session ended, or, before any call came,
  // once it has waited its empty time.
  #maybeEnd(): void {
    if (this.#stopping !== undefined || this.#sessions.size > 0 || this.#running > 0 || this.#connections > 0) return
    if (this.#opened === 0 && !this.#called && !this.#waited) return
    void this.stop(this.#opened === 0 ? 'empty' : 'last-session-ended')
  }
}
