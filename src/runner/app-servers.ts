import type { LoadedApp } from '../config/loaded.ts'
import type { EventBody } from '../protocol/events.ts'
import type { Failure } from '../protocol/failures.ts'
import type { AppServerHandle } from './app-server.ts'
import type { Redactor } from './redactor.ts'
import { closeGraceMs } from '../driver/contract.ts'
import { errorMessage, failure } from '../protocol/failures.ts'
import { withoutCredentials } from '../protocol/url.ts'
import { describeExit } from '../shared/process-exit.ts'
import { AppServerError, probeReady, startAppServer } from './app-server.ts'

// How long the look after a test waits for the server's answer: as long as each look while it starts.
const lastLookMs = 1000

export type AppServersOptions = {
  /** The absolute path of an app server's log. */
  logFile: (app: string) => string
  redactor: Redactor
  /** Environment variables no server may see, such as the ones AI judges' credentials are read from. */
  hiddenVariables?: readonly string[]
  setupMs: number
  /** Aborted when the run is interrupted. */
  signal: AbortSignal
  emit: (body: EventBody) => void
}

/**
 * The servers a run's apps need. Each app with `start` is made ready once, the first time a test needs it, and
 * a server that fails keeps failing every later test that needs it. The servers the run started are stopped
 * when it ends; a server it found running is left alone.
 */
export class AppServers {
  readonly #options: AppServersOptions
  readonly #ready = new Map<string, Promise<Failure | undefined>>()
  readonly #started: { readonly app: string; readonly server: Extract<AppServerHandle, { status: 'started' }> }[] = []
  // The ready address of each app whose server is ready, started or found running, and why each gone server is gone.
  readonly #readyAt = new Map<string, string>()
  readonly #gone = new Map<string, Failure>()

  constructor(options: AppServersOptions) {
    this.#options = options
  }

  /** Why the app's server is not ready, or undefined once it is, or when the app has no `start`. */
  ensure(app: LoadedApp): Promise<Failure | undefined> {
    const lost = this.#lost(app.name)
    if (lost !== undefined) return Promise.resolve(lost)
    const known = this.#ready.get(app.name)
    if (known !== undefined) return known
    const ready = this.#start(app)
    this.#ready.set(app.name, ready)
    return ready
  }

  /**
   * Why a test of these apps did not finish against them (R4): the server of one of them exited, or did not answer its
   * ready address once more. Undefined while each answers. An app with no `start` is not asked.
   */
  async lost(apps: readonly string[]): Promise<Failure | undefined> {
    for (const app of apps) {
      const ready = this.#readyAt.get(app)
      if (this.#lost(app) === undefined && ready !== undefined && !(await probeReady(ready, lastLookMs))) this.#gone.set(app, this.#lostServer(app, ready))
    }
    return apps.map((app) => this.#lost(app)).find((found) => found !== undefined)
  }

  // Why the app's server is gone, once it exited or did not answer after a test.
  #lost(app: string): Failure | undefined {
    const ready = this.#readyAt.get(app)
    if (!this.#gone.has(app) && ready !== undefined && this.#started.some((each) => each.app === app && each.server.exit !== undefined)) this.#gone.set(app, this.#lostServer(app, ready))
    return this.#gone.get(app)
  }

  #lostServer(app: string, ready: string): Failure {
    const server = this.#started.find((each) => each.app === app)?.server
    const address = withoutCredentials(ready)
    const what = server === undefined ? `The server of ${app} that Retest found running` : `The server Retest started for ${app}`
    const how = server?.exit === undefined ? `did not answer at ${address} when a test of ${app} ended` : `exited with ${describeExit(server.exit)}`
    const log = server === undefined ? '' : ` Its output is in ${this.#options.logFile(app)}.`
    const message = `${what} ${how}. A test of ${app} cannot pass without its server.${log}`
    return { ...failure('session_lost', message), details: { app, server: address, ...(server === undefined ? {} : { pid: server.pid }) } }
  }

  /** Stops every server the run started, retaining every cleanup failure after all stops settle. */
  stop(): Promise<Failure[]> {
    return stopServers(this.#started.splice(0).map(({ server }) => server))
  }

  /**
   * Takes the server the run started for an app out of the run's, as a run that keeps the app's page open hands it on:
   * stopping the run's servers then leaves it running. Undefined when the run started none for the app.
   */
  detach(app: string): DetachedServer | undefined {
    const index = this.#started.findIndex((started) => started.app === app)
    const found = this.#started[index]
    if (found === undefined) return undefined
    this.#started.splice(index, 1)
    return { logFile: this.#options.logFile(app), stop: () => stopServers([found.server]) }
  }

  async #start({ name, start }: LoadedApp): Promise<Failure | undefined> {
    if (start === undefined) return undefined
    const { logFile, redactor, setupMs, signal, emit, hiddenVariables } = this.#options
    const ready = withoutCredentials(start.ready)
    try {
      const hidden = hiddenVariables === undefined ? {} : { hiddenVariables }
      const server = await startAppServer({ name, start, logFile: logFile(name), redactor, signal, ...hidden }, start.timeoutMs ?? setupMs)
      this.#readyAt.set(name, start.ready)
      if (server.status === 'reused') {
        emit({ type: 'app.reused', app: name, ready })
        return undefined
      }
      this.#started.push({ app: name, server })
      emit({ type: 'app.started', app: name, ready, pid: server.pid, durationMs: server.durationMs })
      return undefined
    } catch (error) {
      const problem = error instanceof AppServerError ? error.failure : failure('setup_failed', `The server for ${name} could not start: ${errorMessage(error)}`)
      emit({ type: 'app.failed', app: name, ready, failure: problem })
      return problem
    }
  }
}

/** A server taken out of a run's: where its log is, and how to stop it as the run would have. */
export type DetachedServer = { readonly logFile: string; stop(): Promise<Failure[]> }

// Stops servers at once, retaining every cleanup failure after all stops settle.
async function stopServers(servers: readonly AppServerHandle[]): Promise<Failure[]> {
  const stopped = await Promise.allSettled(servers.map((server) => server.stop(closeGraceMs)))
  return stopped.flatMap((entry): Failure[] => entry.status === 'fulfilled' ? [] : [entry.reason instanceof AppServerError ? entry.reason.failure : failure('cleanup_failed', `Stopping an app server: ${errorMessage(entry.reason)}`)])
}
