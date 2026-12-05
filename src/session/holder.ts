import type { AgentSession } from '../agent/session.ts'
import type { AgentLaunchers } from '../agent/targets.ts'
import type { WebEngine } from '../driver/contract.ts'
import type { LoadedConfig } from '../config/loaded.ts'
import type { ConfigResult } from '../config/validate.ts'
import type { Failure } from '../protocol/failures.ts'
import type { RunResult } from '../protocol/result.ts'
import type { Timeouts } from '../protocol/timeouts.ts'
import type { ShortTrace, TraceScreen } from '../reporters/trace.ts'
import type { AppServerHandle } from '../runner/app-server.ts'
import type { ResolvedSecret } from '../runner/contract.ts'
import type { HeldPage, KeptRun } from '../runner/held-page.ts'
import type { LinePage } from '../runner/run-line.ts'
import type { Hiding, LookScreen } from './look.ts'
import type { PlannedRun, RunTest } from './run-call.ts'
import type { HolderSettings } from './settings.ts'
import type { FindTarget, HostTargets } from './targets.ts'
import type { CallAnswer, CallContext, CloseAnswer, CloseArgs, EndAnswer, EndArgs, EndedSession, EndingKind, HelloAnswer, HolderEndReason, HolderFacts, KeptFrom, ListAnswer, LookArgs, OpenAnswer, OpenArgs, RunAnswer, RunArgs, SessionFacts, SessionRequest, TryArgs } from './wire.ts'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { AgentHost, AgentHostError, withLogRedactor, withStandInBrowsers } from '../agent/host.ts'
import { closeGraceMs } from '../driver/contract.ts'
import { sanitizeUrl } from '../diagnostics/sanitize.ts'
import { judgeVariables } from '../evaluation/judges.ts'
import { errorMessage, failure, failureSchema } from '../protocol/failures.ts'
import { parse } from '../protocol/schema.ts'
import { defaultTimeouts, mergeTimeouts } from '../protocol/timeouts.ts'
import { shortTrace } from '../reporters/trace.ts'
import { AppServerError, startAppServer } from '../runner/app-server.ts'
import { MatchedLocators } from '../runner/matched-locators.ts'
import { Redactor } from '../runner/redactor.ts'
import { resolveSecrets, SecretFiller, secretVariables } from '../runner/secrets.ts'
import { SessionBudget } from '../runner/sessions.ts'
import { timerMs } from '../runner/timer.ts'
import { endedSessionFailure } from './endings.ts'
import { redactFolder } from './holder-files.ts'
import { lookAt } from './look.ts'
import { keepRunCall, planHeldRun, runWithRunner, traceOfFolder, traceReporter } from './run-call.ts'
import { ScreenWatch } from './screen-watch.ts'
import { chooseTarget, hostTargets } from './targets.ts'
import { tryLine } from './try-line.ts'
import { refusal, startVariable } from './wire.ts'

// The session holder: one agent host, held by one long-lived process for one project, and the calls a door makes on
// it. It reads the project's config once, at its first open or run, the way `retest run` reads it, and keeps it for
// its life. Each open gives a session of that host a short id; a session runs one call at a time. A run runs one test
// through the runner, and the page of a test that failed becomes a session too, a kept screen, until it is closed. A
// look reads a session's screen (`look.ts`), and a try runs one line of test code on it through the runner's own
// `runLine` (`try-line.ts`), on an opened session and on a kept screen alike. The holder ends when its last session
// ends, when nothing has called it for its idle time, when a call ends it, or soon after it started if nobody opened
// anything. It knows nothing of sockets: `server.ts` hands it each call.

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
 * own, as a test of Retest does; `runTest` runs one test, Retest's own runner when absent; `nextNumber` hands out
 * session numbers, kept across holders of the project; `logFolder` is the absolute folder of this holder's own logs, its
 * browsers' and its app servers', which no other holder writes to. The holder removes it as it ends, unless it opened
 * nothing: the failure of an open that never opened may name a server's log there, so that folder waits for the next
 * holder of the project to remove it.
 */
export type HolderDependencies = {
  readonly loadConfig: (path: string) => Promise<ConfigResult>
  readonly fingerprint: (path: string) => Promise<string>
  readonly findTarget: FindTarget
  readonly launchers?: AgentLaunchers
  readonly runTest?: RunTest
  readonly nextNumber: () => number
  readonly logFolder: string
}

/**
 * How a holder is made. `starter` is the start mark the process that started it was given, which its calls carry;
 * `env` is the holder's own environment, its starter's, which secrets are read from. `emptyMs` is how long it waits for
 * a first call.
 */
export type HolderOptions = {
  readonly project: string
  readonly retest: string
  readonly starter: string | undefined
  readonly env: Readonly<Record<string, string | undefined>>
  readonly settings: HolderSettings
  readonly dependencies: HolderDependencies
  readonly pid?: number
  readonly emptyMs?: number
  readonly now?: () => Date
}

/**
 * A session the holder keeps: its id, the agent session, the app and target it runs, its engine and base URL, the
 * secrets it may type, when it opened and was last called, and the call it runs now. `redactor` is the holder's own, which
 * knows every value any of its opened sessions may type or read, `lineSecrets` are the secrets a line on it may type, `watch` hears its page between two looks, and
 * `looked` says whether it was looked at yet. `matched` holds every locator its lines found an element for, for as long
 * as it is open.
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
  readonly redactor: Redactor
  readonly lineSecrets: ReadonlyMap<string, ResolvedSecret>
  readonly watch: ScreenWatch
  readonly matched: MatchedLocators
  lastCallAt: Date
  running: string | undefined
  looked: boolean
}

/**
 * A screen a run kept: the held page of a test that failed, as a session of the holder. It has an id from the same
 * numbers as an opened session's, counts against the same limit, and is listed and closed the same way. `page` is the
 * runner's own `HeldPage`, which `runLine` takes as it is; `from` names the run that kept it; `watch` hears its page
 * from the moment it was kept. It ends after the holder's idle time with no call naming it, after its hold whatever
 * happens, when its browser is lost, and when it is closed.
 */
export type KeptScreen = {
  readonly id: string
  readonly page: HeldPage
  readonly app: string
  readonly target: string
  readonly engine: WebEngine
  readonly processIds: readonly number[]
  readonly from: KeptFrom
  readonly openedAt: Date
  readonly watch: ScreenWatch
  lastCallAt: Date
  running: string | undefined
  looked: boolean
}

// Where a kept screen came from: the run folder, and the failing line its trace names, or the test's own line.
function keptFrom(runFolder: string, trace: ShortTrace | null, page: HeldPage, result: RunResult): KeptFrom {
  if (trace !== null) return { runFolder, file: trace.file, line: trace.line }
  const test = result.files.flatMap((file) => file.tests).find((each) => each.testId === page.session.owner.testId)
  return { runFolder, file: test?.location.file ?? page.session.owner.testId, line: test?.location.line ?? 1 }
}

/** How a holder ended: when, why, how each of its sessions ended, and what went wrong closing its browsers. */
export type HolderEnding = { readonly endedAt: string; readonly why: HolderEndReason; readonly sessions: readonly EndedSession[]; readonly problem?: string }

// The config a holder read at its first open or run, and everything made from it: the secrets it resolved, the
// session budget its sessions and its runs share, and the budgets a line on an opened session runs within.
type Bound = {
  readonly config: string
  readonly fingerprint: string
  readonly loaded: LoadedConfig
  readonly targets: HostTargets
  readonly host: AgentHost
  readonly budget: SessionBudget
  readonly secrets: ReadonlyMap<string, ResolvedSecret>
  readonly secretNames: readonly string[]
  readonly timeouts: Timeouts
}
type Binding = { readonly ok: true; readonly bound: Bound } | { readonly ok: false; readonly failure: Failure }

// A session the holder keeps, as a call finds it: one a door opened, or a screen a run kept.
type Entry = { readonly kind: 'opened'; readonly held: HeldSession } | { readonly kind: 'kept'; readonly screen: KeptScreen }

// What a kept screen holds that is the holder's own: its timers and how it stops hearing of a lost browser.
type ScreenClock = { idle: NodeJS.Timeout | undefined; hold: NodeJS.Timeout | undefined; stopHearing: () => void; released: Promise<readonly Failure[]> | undefined }

// The run the holder is running, and how to stop it.
type RunningTest = { readonly controller: AbortController; readonly done: Promise<void>; readonly test: string }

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
  readonly #kept = new Map<string, KeptScreen>()
  // Every value the holder knows: the config's, and every value a line of any of its opened sessions read. It is each
  // opened session's redactor, since every session of a holder belongs to one project, and it hides them in a kept
  // screen's text after the run's own redactor, and in its app servers' and browsers' logs.
  readonly #redactor = new Redactor()
  // The app servers the holder started for opened sessions, by app, stopped when the holder ends.
  readonly #servers = new Map<string, AppServerHandle>()
  // How the holder's sessions end when it stops: `run` when a plain run of the project ended it.
  #stoppedAs: EndingKind = 'stopped'
  readonly #clocks = new WeakMap<KeptScreen, ScreenClock>()
  readonly #releases = new Set<Promise<unknown>>()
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
  #runningTest: RunningTest | undefined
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
    return { pid: this.pid, startedAt: this.startedAt.toISOString(), retest: this.#options.retest, project: this.#options.project, config: this.#config ?? null, sessions: this.#sessionCount() }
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

  /**
   * Serves one call. Never throws: anything that went wrong is the answer's failure. `signal` aborts when the caller's
   * connection closes, which stops a run the caller is waiting for, as an interrupt stops `retest run`.
   */
  async answer(request: SessionRequest, signal?: AbortSignal): Promise<CallAnswer> {
    // Any caller may end the holder, of any version: ending it is how a run gets a holder of its own command.
    if (request.call === 'end') return this.#end(request.args)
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
          return await this.#open(request, request.args, signal)
        case 'close':
          return await this.#close(request.args)
        case 'list':
          return { ok: true, answer: this.#list() }
        case 'run':
          return await this.#run(request, request.args, signal)
        case 'look':
          return await this.#onScreen(request, { call: 'look', args: request.args }, signal)
        case 'try':
          return await this.#onScreen(request, { call: 'try', args: request.args }, signal)
      }
    } catch (error) {
      return { ok: false, failure: this.#redactAll(failure('test_error', `The session holder failed on a ${request.call} call: ${errorMessage(error)}`)) }
    } finally {
      this.#running -= 1
      this.#called = true
      this.#touch()
      this.#maybeEnd()
    }
  }

  // A failure of the holder's own, hidden by every value any session or kept screen knows, since it names no one session.
  #redactAll(problem: Failure): Failure {
    const redactors = [this.#redactor, ...[...this.#kept.values()].map((screen) => screen.page.redactor)]
    return redactors.reduce((hidden, redactor) => redactor.redactFailure(hidden), problem)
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
    // A run still running is stopped as an interrupt stops one, and its result is written before the screens close.
    const running = this.#runningTest
    if (running !== undefined) {
      running.controller.abort(failure('interrupted', 'The session holder ended, so the run it was running stopped.'))
      await running.done
    }
    for (const screen of [...this.#kept.values()]) void this.#endKept(screen, 'stopped')
    await Promise.all([...this.#releases])
    const binding = this.#binding
    const bound = binding === undefined ? undefined : await binding
    if (bound?.ok === true) {
      const closed = await bound.bound.host.close()
      if (!closed.ok) problem = closed.failure.message
    }
    for (const held of [...this.#sessions.values()]) this.#forget(held, held.session.ending?.kind ?? 'stopped', held.session.ending?.reason?.message)
    const servers = await Promise.allSettled([...this.#servers.values()].map((server) => server.stop(closeGraceMs)))
    this.#servers.clear()
    const unstopped = servers.flatMap((each) => (each.status === 'rejected' ? [errorMessage(each.reason)] : []))
    const logs = this.#settleLogs()
    const problems = [...unstopped, ...(logs === undefined ? [] : [logs])]
    if (problems.length > 0) problem = [problem, ...problems].filter((each) => each !== undefined).join(' ')
    const ending: HolderEnding = { endedAt: this.#now().toISOString(), why, sessions: [...this.#endings], ...(problem === undefined ? {} : { problem }) }
    this.#ended.resolve(ending)
    return ending
  }

  // The holder's own logs, once nothing writes to them: removed, since every server and browser that wrote them has
  // ended. A holder that opened nothing keeps them, each file written again with every value it knew by its end, since
  // the failure of its open may name its server's log; the next holder of the project removes them. Says what failed.
  #settleLogs(): string | undefined {
    const folder = this.#options.dependencies.logFolder
    try {
      if (this.#opened === 0) redactFolder(folder, (text) => this.#redactor.redact(text))
      else rmSync(folder, { recursive: true, force: true })
      return undefined
    } catch (error) {
      return `Retest could not ${this.#opened === 0 ? 'hide the secrets in' : 'remove'} the session holder's logs, ${folder}: ${errorMessage(error)}`
    }
  }

  async #open(request: CallContext, args: OpenArgs, signal: AbortSignal | undefined): Promise<CallAnswer> {
    const binding = await this.#bound(request.config)
    if (!binding.ok) return binding
    const { bound } = binding
    const full = this.#full()
    if (full !== undefined) return { ok: false, failure: full }
    const chosen = chooseTarget(bound.loaded, bound.targets, args)
    if (!chosen.ok) return chosen
    const served = await this.#serve(bound, chosen.app)
    if (served !== undefined) return { ok: false, failure: served }
    const starter = this.#options.starter !== undefined && request.starter === this.#options.starter
    const opened = await bound.host.open({
      owner,
      app: chosen.app,
      purpose: owner,
      target: chosen.hostTarget,
      engine: chosen.engine,
      ...(chosen.baseUrl === undefined ? {} : { baseUrl: chosen.baseUrl }),
      ...(chosen.viewport === undefined ? {} : { viewport: chosen.viewport }),
      waitMs: 1,
    })
    if (!opened.ok) return { ok: false, failure: this.#redactor.redactFailure(opened.failure) }
    const { session } = opened
    // The holder's redactor, which every line on every opened session teaches, so a look or a try of one session hides
    // what another learned. Only the process that started the holder shares its environment, so only its sessions type
    // its secrets; every session hides them.
    const redactor = this.#redactor
    const lineSecrets = starter ? taughtSecrets(bound, redactor) : withheldSecrets(bound.secretNames)
    const watch = await ScreenWatch.start(session.page, (text) => redactor.redact(text), bound.timeouts.action)
    if (this.#stopping !== undefined) {
      watch.stop()
      await session.end()
      return { ok: false, failure: refusal('interrupted', 'The session holder ended while the session opened, so Retest closed it.', 'holder-ending') }
    }
    // A caller that went away, as a cancelled MCP request or Ctrl-C does, never hears the session's id, so nothing it
    // opened is kept: no session nobody knows holds a browser and a place in the limit for its idle time.
    if (signal?.aborted === true) {
      watch.stop()
      await session.end()
      return { ok: false, failure: refusal('interrupted', 'The call that opened the session was stopped, so Retest closed it.', 'stopped') }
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
      redactor,
      lineSecrets,
      watch,
      matched: new MatchedLocators(),
      lastCallAt: now,
      running: undefined,
      looked: false,
    }
    this.#sessions.set(held.id, held)
    this.#opened += 1
    void session.ended.then((ended) => this.#forget(held, ended.ending.kind, ended.ending.reason?.message))
    const answer: OpenAnswer = { session: this.#sessionFacts(held), withheld: starter ? [] : [...bound.secretNames], holder: this.facts() }
    return { ok: true, answer }
  }

  // The app's server, made ready as a run makes it before its first page: started from the config's `start` when nothing
  // answers at its address yet, and found when something does. A server the holder started stays until the holder
  // ends, for every session of the app; a plain run of the project ends the holder first, so no run reuses it.
  async #serve(bound: Bound, appName: string): Promise<Failure | undefined> {
    const app = bound.loaded.apps.get(appName)
    if (app?.start === undefined || this.#servers.has(appName)) return undefined
    const hidden = [...secretVariables(bound.loaded.secrets), ...judgeVariables(bound.loaded.evaluation), startVariable]
    try {
      const logFile = join(this.#options.dependencies.logFolder, `server-${appName}.log`)
      const server = await startAppServer({ name: appName, start: app.start, logFile, redactor: this.#redactor, hiddenVariables: hidden }, app.start.timeoutMs ?? bound.timeouts.setup)
      if (server.status === 'started') this.#servers.set(appName, server)
      return undefined
    } catch (error) {
      return error instanceof AppServerError ? error.failure : failure('setup_failed', `The server for ${appName} could not start: ${errorMessage(error)}`)
    }
  }

  async #close(args: CloseArgs): Promise<CallAnswer> {
    // With no session open, close stops a run that is going: the way out of a run whose caller is gone.
    const running = this.#runningTest
    if (args.session === undefined && this.#sessions.size === 0 && this.#kept.size === 0 && running !== undefined) {
      running.controller.abort(failure('interrupted', 'Another command closed the session holder, so the run stopped.'))
      await running.done
      // Nothing is open, and the run kept nothing, so the holder ends once this answer has gone.
      const answer: CloseAnswer = { stoppedRun: running.test, holderEnding: this.#sessions.size === 0 && this.#kept.size === 0 }
      return { ok: true, answer }
    }
    const which = this.#which(args.session)
    if (!which.ok) return which
    const { entry } = which
    if (entry.kind === 'kept') {
      const problems = await this.#endKept(entry.screen, 'ended')
      const problem = problems.length === 0 ? {} : { problem: problems.map((each) => each.message).join(' ') }
      const answer: CloseAnswer = { session: { id: entry.screen.id, ending: 'ended' }, ...problem, holderEnding: this.#endsAfterClose() }
      return { ok: true, answer }
    }
    const { held } = entry
    const ended = await held.session.end()
    this.#forget(held, ended.ending.kind, ended.ending.reason?.message)
    const answer: CloseAnswer = { session: { id: held.id, ending: ended.ending.kind }, ...(ended.ok ? {} : { problem: ended.failure.message }), holderEnding: this.#endsAfterClose() }
    return { ok: true, answer }
  }

  // Whether the holder ends once the close that asks answers: nothing else is open, running or connected.
  #endsAfterClose(): boolean {
    return this.#sessionCount() === 0 && this.#running <= 1 && this.#connections <= 1
  }

  #list(): ListAnswer {
    const opened = [...this.#sessions.values()].map((held) => this.#sessionFacts(held))
    const kept = [...this.#kept.values()].map((screen) => this.#keptFacts(screen))
    return { sessions: [...opened, ...kept].sort((first, second) => first.openedAt.localeCompare(second.openedAt)), holder: this.facts() }
  }

  // Ends the holder at a caller's asking, and answers once it has: every run stopped, every screen and session closed,
  // every browser it launched closed.
  async #end(args: EndArgs): Promise<CallAnswer> {
    // A run still going is another command's, which is waiting for its answer: a second run never stops it.
    const running = this.#runningTest
    if (running !== undefined && this.#stopping === undefined) {
      const message = `A run of ${running.test} is still going in this project's session holder, so Retest started nothing. Wait for it to end, or stop it with close, then run again.`
      return { ok: false, failure: refusal('concurrent_commands', message, 'run-in-progress', { running: 'run' }) }
    }
    if (args.why === 'run' && this.#stopping === undefined) this.#stoppedAs = 'run'
    const ending = await this.stop(args.why === 'run' ? 'run' : 'stopped')
    const answer: EndAnswer = { pid: this.pid, sessions: [...ending.sessions] }
    return { ok: true, answer }
  }

  // A run of one test, as `retest run` makes it, in this holder's project: with the config the holder read and the
  // secrets of the environment it started in, which only the command that started it shares. Once the result is
  // written, the page of a test that failed is kept as a session when the call asks.
  async #run(request: CallContext, args: RunArgs, signal: AbortSignal | undefined): Promise<CallAnswer> {
    if (this.#options.starter === undefined || request.starter !== this.#options.starter) {
      const message = "A run goes to a session holder its own command started, since the run types the secrets of that command's environment. This command did not start this one, so Retest ran nothing."
      return { ok: false, failure: refusal('usage', message, 'not-starter') }
    }
    // A run reaches only a holder its own command started for it, which holds no session and runs no test yet: the client
    // ends the project's holder before each run, and a holder refuses to end while a run of its own is going.
    const binding = await this.#bound(request.config)
    if (!binding.ok) return binding
    const { bound } = binding
    const controller = new AbortController()
    const source = { project: this.#options.project, config: bound.loaded, secrets: bound.secrets, budget: bound.budget, owner, env: this.#options.env }
    const planned = planHeldRun(args, source, this.#now(), controller.signal)
    if (!planned.ok) return planned
    const callerLeft = (): void => controller.abort(failure('interrupted', 'The command that asked for this run went away, so the run stopped.'))
    if (signal?.aborted === true) callerLeft()
    signal?.addEventListener('abort', callerLeft, { once: true })
    const work = this.#runPlanned(planned, args, signal)
    this.#runningTest = { controller, done: work.then(() => undefined, () => undefined), test: args.line === undefined ? args.file : `${args.file}:${String(args.line)}` }
    try {
      return await work
    } finally {
      this.#runningTest = undefined
      signal?.removeEventListener('abort', callerLeft)
    }
  }

  async #runPlanned(planned: Extract<PlannedRun, { ok: true }>, args: RunArgs, signal: AbortSignal | undefined): Promise<CallAnswer> {
    const traced = traceReporter(planned.shownFolder)
    const runTest = this.#options.dependencies.runTest ?? runWithRunner
    let kept: KeptRun
    try {
      kept = await runTest({ options: planned.options, keep: args.keep, reporters: [traced.reporter] })
    } catch (error) {
      // A run that cannot start, as one whose browser was not found, says why in the failure its error carries, as
      // `retest run` prints it.
      const reported = error instanceof Error && 'failure' in error ? parse(failureSchema, error.failure) : undefined
      if (reported?.ok === true) return { ok: false, failure: reported.value }
      throw error
    }
    const runFolder = planned.options.outputDir
    const trace = shortTrace({ result: kept.result, events: traced.events, runFolder }) ?? null
    const made = kept.held === undefined ? kept.notHeld : await this.#keep(kept.held, keptFrom(runFolder, trace, kept.held, kept.result))
    // A caller that went away while the screen was being kept never hears its id, so the screen is not kept.
    if (signal?.aborted === true && typeof made !== 'string') await this.#endKept(made, 'stopped')
    const screen: TraceScreen = typeof made === 'string' ? { kind: 'not-kept', reason: made } : { kind: 'kept', session: made.id }
    const session = typeof made === 'string' ? null : this.#keptFacts(made)
    // A call that did not ask to keep the screen is told the call that would.
    const keepRun = args.keep === undefined && trace !== null ? keepRunCall(kept.result, traced.events, args) : undefined
    const answer: RunAnswer = { runFolder, exitCode: kept.result.exitCode, report: traced.report(), trace, screen, session, holder: this.facts(), ...(keepRun === undefined ? {} : { keepRun }) }
    return { ok: true, answer }
  }

  // Makes a held page a kept screen of the holder, or closes it and says why it is not one: the holder is ending, the
  // page is not a browser's, or its browser was lost on the way.
  async #keep(page: HeldPage, from: KeptFrom): Promise<KeptScreen | string> {
    const { runtime } = page.session
    if (runtime.kind !== 'web') {
      await page.release()
      return `The page of ${page.app} is not a browser's, so no screen was kept.`
    }
    if (this.#stopping !== undefined) {
      await page.release()
      return 'The session holder ended as the run did, so Retest closed the screen.'
    }
    if (!page.connected) {
      await page.release()
      return `The browser of ${page.app} was lost as the run ended, so no screen was kept.`
    }
    const hiding = this.#keptHiding(page)
    const watch = await ScreenWatch.start(page.page, (text) => hiding.redact(text), page.timeouts.action)
    if (this.#stopping !== undefined || !page.connected) {
      watch.stop()
      await page.release()
      return this.#stopping !== undefined ? 'The session holder ended as the run did, so Retest closed the screen.' : `The browser of ${page.app} was lost as the run ended, so no screen was kept.`
    }
    const now = this.#now()
    const screen: KeptScreen = {
      id: `s${this.#options.dependencies.nextNumber()}`,
      page,
      app: page.app,
      target: page.target ?? page.app,
      engine: runtime.engine,
      processIds: [...runtime.processIds],
      from,
      openedAt: now,
      watch,
      lastCallAt: now,
      running: undefined,
      looked: false,
    }
    const clock: ScreenClock = { idle: undefined, hold: undefined, stopHearing: () => undefined, released: undefined }
    this.#kept.set(screen.id, screen)
    this.#clocks.set(screen, clock)
    this.#opened += 1
    clock.stopHearing = page.onLost((reason) => void this.#endKept(screen, 'lost', reason))
    if (this.#kept.get(screen.id) !== screen) return `The browser of ${page.app} was lost as the run ended, so no screen was kept.`
    clock.hold = setTimeout(() => void this.#endKept(screen, 'held_too_long'), timerMs(this.#options.settings.holdMs))
    this.#renewKept(screen)
    return screen
  }

  // A call named the kept screen: its idle time starts again.
  #renewKept(screen: KeptScreen): void {
    const clock = this.#clocks.get(screen)
    if (clock === undefined || this.#kept.get(screen.id) !== screen) return
    screen.lastCallAt = this.#now()
    clearTimeout(clock.idle)
    clock.idle = setTimeout(() => void this.#endKept(screen, 'caller_silent'), timerMs(this.#options.settings.idleMs))
  }

  // A kept screen that ends, however it ends, leaves the holder, is remembered with how it ended, and its page is
  // released: its context, its browser and its app's server closed, its sessions given back. Answers with what went
  // wrong closing it. The holder may end once the release is done.
  #endKept(screen: KeptScreen, given: EndingKind, message?: string): Promise<readonly Failure[]> {
    const ending = given === 'stopped' ? this.#stoppedAs : given
    const clock = this.#clocks.get(screen)
    if (this.#kept.get(screen.id) !== screen || clock === undefined) return clock?.released ?? Promise.resolve([])
    this.#kept.delete(screen.id)
    clearTimeout(clock.idle)
    clearTimeout(clock.hold)
    clock.stopHearing()
    screen.watch.stop()
    this.#remember({ id: screen.id, app: screen.app, ending, ...(message === undefined || ending === 'ended' ? {} : { message }) })
    const released = screen.page.release()
    clock.released = released
    this.#releases.add(released)
    void released.then(() => {
      this.#releases.delete(released)
      this.#maybeEnd()
    })
    return released
  }

  // The refusal an open or a run gets when the holder keeps as many sessions as it may, kept screens among them.
  #full(): Failure | undefined {
    const count = this.#sessionCount()
    if (count < holderSessionLimit) return undefined
    const message = `This project already has ${count} sessions open, the most the session holder keeps at once. Close one first: ${this.#openIds()}.`
    return refusal('usage', message, 'too-many-sessions', { limit: holderSessionLimit })
  }

  #sessionCount(): number {
    return this.#sessions.size + this.#kept.size
  }

  // A look or a try on the one session it names, an opened session or a kept screen, one call at a time, on the config
  // the session was opened with. A caller that goes away stops the call.
  async #onScreen(request: CallContext, call: { readonly call: 'look'; readonly args: LookArgs } | { readonly call: 'try'; readonly args: TryArgs }, signal: AbortSignal | undefined): Promise<CallAnswer> {
    const which = this.#which(call.args.session)
    if (!which.ok) return which
    const { entry } = which
    // A look with `trace` is the way back to the short trace of the run that kept a screen, as `run` printed it, for a
    // caller whose run answer never came. It asks the page nothing, so it waits on no call the session runs.
    if (call.call === 'look' && call.args.trace === true) {
      if (entry.kind === 'opened') return { ok: false, failure: refusal('usage', `Session ${entry.held.id} was opened, not kept by a run, so it has no trace. A run's trace is what run prints.`, 'no-trace', { session: entry.held.id }) }
      this.#renewKept(entry.screen)
      return traceOfFolder({ run: entry.screen.from.runFolder }, this.#options.project, () => entry.screen.id)
    }
    const busy = entry.kind === 'kept' ? entry.screen : entry.held
    if (busy.running !== undefined) {
      const message = `Session ${busy.id} is still running a ${busy.running} call, so Retest did not start this ${call.call} call. A session takes one call at a time.`
      return { ok: false, failure: refusal('concurrent_commands', message, 'concurrent', { session: busy.id, running: busy.running }) }
    }
    busy.running = call.call
    busy.lastCallAt = this.#now()
    try {
      const binding = await this.#bound(request.config)
      if (!binding.ok) return binding
      if (entry.kind === 'kept') return await this.#onKept(entry.screen, call, signal)
      return await this.#onOpened(entry.held, binding.bound, call, signal)
    } finally {
      busy.running = undefined
      busy.lastCallAt = this.#now()
      if (entry.kind === 'kept') this.#renewKept(entry.screen)
    }
  }

  async #onKept(screen: KeptScreen, call: { readonly call: 'look'; readonly args: LookArgs } | { readonly call: 'try'; readonly args: TryArgs }, signal: AbortSignal | undefined): Promise<CallAnswer> {
    this.#renewKept(screen)
    const { page } = screen
    const hiding = this.#keptHiding(page)
    if (call.call === 'try') return tryLine({ session: screen.id, on: page, redactor: hiding }, call.args, signal)
    // The run's own config named the attribute its test ids were read from, which the held page carries (C-004).
    const attribute = page.testIdAttribute === undefined ? {} : { testIdAttribute: page.testIdAttribute }
    const look: LookScreen = { id: screen.id, app: screen.app, page: page.page, redactor: hiding, readWithinMs: page.timeouts.action, watch: screen.watch, kept: screen.from, looked: screen.looked, ...attribute }
    const answer = await lookAt(look, call.args, signal)
    if (answer.ok) screen.looked = true
    return answer
  }

  // An opened session's page is reached around its agent session, which is renewed before and after the call so its
  // lease runs from the call's end.
  async #onOpened(held: HeldSession, bound: Bound, call: { readonly call: 'look'; readonly args: LookArgs } | { readonly call: 'try'; readonly args: TryArgs }, signal: AbortSignal | undefined): Promise<CallAnswer> {
    const renewed = held.session.renew()
    if (!renewed.ok) return renewed
    try {
      if (call.call === 'try') {
        // The session's own redactor, so what one line reads stays hidden from every later line and look (R1).
        // And its own record of what its lines found, so a check passes on nothing only when no line of the session found it.
        const on: LinePage = { page: held.session.page, app: held.app, timeouts: bound.timeouts, apps: { kind: 'config', config: bound.loaded, secrets: held.lineSecrets }, openedAt: held.openedAt, redactor: held.redactor, matched: held.matched }
        return await tryLine({ session: held.id, on, redactor: held.redactor }, call.args, signal)
      }
      // The project's config, which the holder read, names the attribute a test id is read from (C-004); a line reads it
      // from the same config through `apps`.
      const attribute = bound.loaded.testIdAttribute === undefined ? {} : { testIdAttribute: bound.loaded.testIdAttribute }
      const look: LookScreen = { id: held.id, app: held.app, page: held.session.page, redactor: held.redactor, readWithinMs: bound.timeouts.action, watch: held.watch, looked: held.looked, ...attribute }
      const answer = await lookAt(look, call.args, signal)
      if (answer.ok) held.looked = true
      return answer
    } finally {
      held.session.renew()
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
    // The config's values are hidden from the start, in every log the holder writes, before any session opens.
    void new SecretFiller(secrets.secrets, loaded.config.secrets, this.#redactor)
    const targets = await hostTargets(loaded.config, dependencies.findTarget)
    if (Object.keys(targets.targets).length === 0) {
      const [first] = targets.problems.values()
      return { ok: false, failure: first ?? refusal('unsupported', 'The config has no browser target, and a session through the session holder runs in a browser.', 'no-web-target') }
    }
    // The sessions a door opens and the runs the holder makes draw on one budget, so a kept screen counts as one.
    const budget = new SessionBudget({ perOwner: holderSessionLimit, host: holderSessionLimit })
    let host: AgentHost
    try {
      // The host holds no secret: a session's lines type them through the runner, each with the session's redactor.
      // Its browsers write their logs with the holder's redactor, which knows every value any session learns.
      host = withLogRedactor(new AgentHost({
        targets: targets.targets,
        budget,
        logFolder: dependencies.logFolder,
        timeouts: { hold: settings.holdMs, lease: settings.idleMs },
        hiddenVariables: [...secretVariables(loaded.config.secrets), ...judgeVariables(loaded.config.evaluation), startVariable],
      }), this.#redactor)
      // Retest's own tests give the holder stand-in browsers, which the host starts in the Playwright driver's place.
      if (dependencies.launchers !== undefined) withStandInBrowsers(host, dependencies.launchers)
    } catch (error) {
      return { ok: false, failure: error instanceof AgentHostError ? error.failure : failure('setup_failed', `Retest could not make the session holder's agent host: ${errorMessage(error)}`) }
    }
    this.#config = config
    const timeouts = mergeTimeouts(defaultTimeouts, loaded.config.timeouts ?? {})
    return { ok: true, bound: { config, fingerprint, loaded: loaded.config, targets, host, budget, secrets: secrets.secrets, secretNames: [...secrets.secrets.keys()], timeouts } }
  }

  // The session a call names, or the only one open when it names none, an opened session or a kept screen; an ended
  // one is refused with how it ended.
  #which(name: string | undefined): { ok: true; entry: Entry } | { ok: false; failure: Failure } {
    if (name === undefined) {
      const open: Entry[] = [...[...this.#sessions.values()].map((held) => ({ kind: 'opened' as const, held })), ...[...this.#kept.values()].map((screen) => ({ kind: 'kept' as const, screen }))]
      const [only] = open
      if (open.length === 1 && only !== undefined) return { ok: true, entry: only }
      if (open.length === 0) return { ok: false, failure: refusal('usage', 'No session is open.', 'no-session') }
      return { ok: false, failure: refusal('usage', `${open.length} sessions are open: ${this.#openIds()}. Name the one you mean.`, 'which-session') }
    }
    const held = this.#sessions.get(name)
    if (held !== undefined) return { ok: true, entry: { kind: 'opened', held } }
    const screen = this.#kept.get(name)
    if (screen !== undefined) return { ok: true, entry: { kind: 'kept', screen } }
    const ended = this.#endings.findLast((each) => each.id === name)
    if (ended !== undefined) return { ok: false, failure: endedSessionFailure(ended) }
    const open = this.#openIds()
    return { ok: false, failure: refusal('usage', `There is no session ${name}.${open === '' ? ' No session is open.' : ` Open now: ${open}.`}`, 'unknown-session', { session: name }) }
  }

  #openIds(): string {
    return [...this.#sessions.keys(), ...this.#kept.keys()].join(', ')
  }

  #sessionFacts(held: HeldSession): SessionFacts {
    const { runtime } = held.session
    return {
      id: held.id,
      app: held.app,
      target: held.target,
      engine: held.engine,
      address: held.session.address === undefined ? null : held.redactor.redact(sanitizeUrl(held.session.address)),
      baseUrl: held.baseUrl ?? null,
      openedAt: held.openedAt.toISOString(),
      lastCallAt: held.lastCallAt.toISOString(),
      secrets: [...held.secrets],
      browser: { product: runtime.product, version: runtime.version, processIds: [...runtime.processIds] },
    }
  }

  // A kept screen as `list` and `run` show it. Its address is where the page last told Retest it was; reading it asks
  // the page nothing.
  #keptFacts(screen: KeptScreen): SessionFacts {
    const { page } = screen
    const { url } = page.page
    return {
      id: screen.id,
      app: screen.app,
      target: screen.target,
      engine: screen.engine,
      address: url === undefined ? null : this.#keptHiding(page).redact(sanitizeUrl(url)),
      baseUrl: page.baseUrl ?? null,
      openedAt: screen.openedAt.toISOString(),
      lastCallAt: screen.lastCallAt.toISOString(),
      secrets: [...page.secrets],
      browser: { product: page.browser.product, version: page.browser.version, processIds: [...screen.processIds] },
      kept: screen.from,
    }
  }

  // A kept screen's text hidden with what its run learned, then with every value the holder knows, which its opened
  // sessions' lines taught it.
  #keptHiding(page: HeldPage): Hiding {
    return { redact: (text) => this.#redactor.redact(page.redactor.redact(text)), redactFailure: (failure) => this.#redactor.redactFailure(page.redactor.redactFailure(failure)) }
  }

  // A session that ended, however it ended, leaves the holder and is remembered with how it ended.
  #forget(held: HeldSession, given: EndingKind, message: string | undefined): void {
    if (this.#sessions.get(held.id) !== held) return
    const ending = given === 'stopped' ? this.#stoppedAs : given
    this.#sessions.delete(held.id)
    held.watch.stop()
    this.#remember({ id: held.id, app: held.app, ending, ...(message === undefined || ending === 'ended' ? {} : { message }) })
    this.#maybeEnd()
  }

  #remember(ended: EndedSession): void {
    this.#endings.push(ended)
    if (this.#endings.length > rememberedEndings) this.#endings.shift()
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
    if (this.#stopping !== undefined || this.#sessionCount() > 0 || this.#releases.size > 0 || this.#running > 0 || this.#connections > 0) return
    if (this.#opened === 0 && !this.#called && !this.#waited) return
    void this.stop(this.#opened === 0 ? 'empty' : 'last-session-ended')
  }
}

// The secrets a line on a session the starter opened may type: the holder's own, each value a function source reads
// taught to the session's redactor as it is read, so a look never shows it. The plain values it was taught already.
function taughtSecrets(bound: Bound, redactor: Redactor): ReadonlyMap<string, ResolvedSecret> {
  const taught = new Map<string, ResolvedSecret>()
  for (const [name, secret] of bound.secrets) {
    if ('value' in secret) taught.set(name, secret)
    else
      taught.set(name, {
        read: async (context) => {
          const value = await secret.read(context)
          teach(redactor, bound, new Map([[name, { value }]]))
          return value
        },
      })
  }
  return taught
}

// Teaches a redactor the values it is given, as the runner's own secret filler teaches them: only a value long enough
// to hide safely.
function teach(redactor: Redactor, bound: Bound, values: ReadonlyMap<string, ResolvedSecret>): void {
  void new SecretFiller(values, bound.loaded.secrets, redactor)
}

// The secrets a line on a session another command opened may name: none can be typed, and a fill of one says why.
function withheldSecrets(names: readonly string[]): ReadonlyMap<string, ResolvedSecret> {
  const reason = 'this session types no secret, since the command that opened it did not start the session holder. Close every session, then open again'
  return new Map(names.map((name): [string, ResolvedSecret] => [name, { read: () => Promise.reject(new Error(reason)) }]))
}
