import type { LoadedApp } from '../config/loaded.ts'
import type { EventBody } from '../protocol/events.ts'
import type { Failure } from '../protocol/failures.ts'
import type { AppServerHandle } from './app-server.ts'
import type { Redactor } from './redactor.ts'
import { closeGraceMs } from '../driver/contract.ts'
import { errorMessage, failure } from '../protocol/failures.ts'
import { withoutCredentials } from '../protocol/url.ts'
import { describeExit } from '../shared/process-exit.ts'
import { AppServerError, startAppServer } from './app-server.ts'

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

  constructor(options: AppServersOptions) {
    this.#options = options
  }

  /** Why the app's server is not ready, or undefined once it is, or when the app has no `start`. */
  ensure(app: LoadedApp): Promise<Failure | undefined> {
    const lost = this.lost([app.name])
    if (lost !== undefined) return Promise.resolve(lost)
    const known = this.#ready.get(app.name)
    if (known !== undefined) return known
    const ready = this.#start(app)
    this.#ready.set(app.name, ready)
    return ready
  }

  /**
   * Why a test of these apps cannot pass: a server the run started for one of them has exited since it answered, so the
   * test did not finish against its app (R4). Undefined while every such server runs.
   */
  lost(apps: readonly string[]): Failure | undefined {
    const gone = this.#started.find(({ app, server }) => apps.includes(app) && server.exit !== undefined)
    const exit = gone?.server.exit
    if (gone === undefined || exit === undefined) return undefined
    const message = `The server Retest started for ${gone.app} exited with ${describeExit(exit)} after it answered. A test of ${gone.app} cannot pass without it. Its output is in ${this.#options.logFile(gone.app)}.`
    return { ...failure('session_lost', message), details: { app: gone.app, pid: gone.server.pid } }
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
