import type { OwnedBrowser, OwnedPage, SessionIdentity } from '../driver/contract.ts'
import type { EventBody } from '../protocol/events.ts'
import type { Failure } from '../protocol/failures.ts'
import type { RunResult } from '../protocol/result.ts'
import type { RouteAnswerSummary } from '../protocol/routes.ts'
import type { Timeouts } from '../protocol/timeouts.ts'
import type { Variant } from '../protocol/variant.ts'
import type { RunStore } from '../store/run-store.ts'
import type { AppServers, DetachedServer } from './app-servers.ts'
import type { BrowserPool } from './browser-pool.ts'
import type { RunOptions } from './contract.ts'
import type { Redactor } from './redactor.ts'
import type { InboxAccess, RunningTestOptions } from './running-test.ts'
import type { Visit } from './schedule.ts'
import type { SessionLease } from './sessions.ts'
import type { AppPage } from './test-pages.ts'
import { closeGraceMs } from '../driver/contract.ts'
import { describeValue } from '../protocol/schema.ts'
import { errorMessage, failure } from '../protocol/failures.ts'
import { bounded } from './bounded.ts'
import { abortGraceMs } from './running-test.ts'
import { timerMs } from './timer.ts'

/*
 * A run that stops at its first failure with its page open, for the door's fix loop.
 *
 * `runFiles(options, reporters)` with `keep` runs exactly one test, the setups it starts from aside, as any run runs it:
 * the hooks after the test, the host checks, the screenshot, the events, the result and the run folder all happen as
 * they do without `keep`, in the same order, and the result is final and written before `runFiles` answers. Then, in
 * place of closing the page of the app the test first failed on, its browser context and its browser, the run hands
 * them over in a `HeldPage`, beside the result:
 *
 *   const { result, held, notHeld } = await runFiles({ ...options, keep: 'on-failure' }, reporters)
 *
 * - `keep: 'on-failure'` keeps a page when the test failed: its body, a hook after it, a host check or an AI check.
 *   `keep: 'always'` keeps one whatever the outcome, once the body ran. A test that passed under `on-failure`, one that
 *   never ran, a run that was stopped, a lost browser, and an app that is not a web browser (an Electron app, a native
 *   app) keep nothing, and `notHeld` says why in one sentence.
 * - In a test with several apps, only the page of the app the first failed action or check went to is kept, or the
 *   test's first app when no action or check failed. Every other page closes as it does without `keep`; a page that
 *   shares the kept page's browser leaves the browser open with it.
 * - A selection that would run more than one test, or one test on more than one target, is refused before any test
 *   runs, as a usage failure that says so.
 * - The held page keeps every session its test reserved from `sessions` until `release()`, so the host's budget counts
 *   it. The run's cleanup checks never report the held page, its browser, its log or its app's server as left behind,
 *   and still report everything else.
 * - The server the run started for the kept app, if any, keeps running with the page, and stops on `release()`.
 * - `release()` closes everything as the run would have closed it, within the cleanup budget: the browser context, the
 *   browser, then the app's server; then it gives the sessions back and reads the run folder's logs again for secret
 *   values. It answers with each cleanup failure and never throws. A held page nobody releases ends with the process
 *   that holds it: each browser and server Retest starts is ended as that process exits.
 * - A browser lost while the page is held is told through `onLost`, and `lost` keeps the reason. `release()` is still
 *   the holder's to call.
 *
 * `runLine` in `run-line.ts` runs one line of test code on the held page.
 */

/** When a run of one test keeps a page open: when its test fails, or whatever its outcome. */
export type KeepPages = 'on-failure' | 'always'

/** A run of one test that keeps a page open, which `runFiles` answers with a `KeptRun`. */
export type KeepingRunOptions = RunOptions & { readonly keep: KeepPages }

/** What a run that keeps a page answers: its result, final and written, and the page it kept, or why it kept none. */
export type KeptRun =
  | { readonly result: RunResult; readonly held: HeldPage; readonly notHeld?: undefined }
  | { readonly result: RunResult; readonly held?: undefined; readonly notHeld: string }

/**
 * A made-up response the test added to the held page, which answers the page's requests still: its pattern as the run
 * recorded it, with every secret replaced, and what it answers.
 */
export type HeldRoute = { readonly pattern: string; readonly answer?: RouteAnswerSummary }

/** What the held browser is, for a listing: its product, version and process id. */
export type HeldBrowser = { readonly product: string; readonly version: string; readonly pid: number }

/**
 * What a line of test code needs of the run to run on its held page, as the test's body had it: the test's budgets, how
 * a `fill(secret('name'))` is typed, the run's inboxes, whether the page is a touch screen, and the environment the
 * test's process started with. Read by `runLine` through `heldLineTools`, and never public: the secret resolver turns a
 * name into its value.
 */
export type HeldLineTools = {
  readonly timeouts: Timeouts
  readonly fillSecret?: NonNullable<RunningTestOptions['fillSecret']>
  readonly requestSecret?: NonNullable<RunningTestOptions['requestSecret']>
  readonly inbox?: InboxAccess
  readonly touch: boolean
  readonly hiddenVariables: readonly string[]
  readonly environment?: Readonly<Record<string, string>>
  readonly redactor: Redactor
  /** The attribute a test id is read from, the run's config's when it names one other than data-testid (C-004). */
  readonly testIdAttribute?: string
  /** Tells `listener` once, as the page is released, so a line running then stops. Returns a function that stops listening. */
  readonly onRelease: (listener: () => void) => () => void
}

type HeldParts = {
  readonly kept: AppPage
  readonly target: string | undefined
  readonly baseUrl: string | undefined
  readonly secrets: readonly string[]
  readonly routes: readonly HeldRoute[]
  readonly tools: Omit<HeldLineTools, 'onRelease'>
  readonly server: DetachedServer | undefined
  readonly sessions: SessionLease | undefined
  readonly store: RunStore
}

const lineTools = new WeakMap<HeldPage, HeldLineTools>()

/**
 * What `runLine` needs of a held page, or undefined for a page that was never held.
 *
 * @example heldLineTools(held)?.timeouts.test // 30000
 */
export function heldLineTools(held: HeldPage): HeldLineTools | undefined {
  return lineTools.get(held)
}

/**
 * One app's page that a run kept open after its result was written, with what a later line of test code needs to act
 * on it as the test did. Only the run makes one; `release()` closes it.
 */
export class HeldPage {
  /** The app whose page this is, as the test named it: `page` in a run with no config. */
  readonly app: string
  /** The app's target in the config, or undefined in a run with no config. */
  readonly target: string | undefined
  /** The address relative paths resolve against, as the test's page had it. */
  readonly baseUrl: string | undefined
  /** The live page, as the runner holds it. */
  readonly page: OwnedPage
  /** The session the page is: its id, the run, test and attempt that held it, and the browser it runs on. */
  readonly session: SessionIdentity
  readonly browser: HeldBrowser
  /** The names of the secrets a line may type with `secret('name')`; their values stay in the runner. */
  readonly secrets: readonly string[]
  /** Hides every value the run learned, in what a line reports. */
  readonly redactor: Redactor
  /** The made-up responses the test added, which stay on the page. */
  readonly routes: readonly HeldRoute[]
  /** The test's budgets, which a line runs within. */
  readonly timeouts: Timeouts
  /** The attribute a test id is read from on this page: the run's config's when it names one, else undefined for data-testid. */
  readonly testIdAttribute: string | undefined
  readonly #owned: OwnedBrowser
  readonly #server: DetachedServer | undefined
  readonly #sessions: SessionLease | undefined
  readonly #store: RunStore
  readonly #lostListeners = new Set<(reason: string) => void>()
  readonly #releaseListeners = new Set<() => void>()
  readonly #stopHearing: () => void
  #lost: string | undefined
  #releasing: Promise<readonly Failure[]> | undefined

  constructor(parts: HeldParts) {
    const { kept } = parts
    this.app = kept.app
    this.target = parts.target
    this.baseUrl = parts.baseUrl
    this.page = kept.page
    this.session = kept.session
    this.browser = Object.freeze({ product: kept.browser.product, version: kept.browser.version, pid: kept.browser.pid })
    this.secrets = Object.freeze([...parts.secrets])
    this.redactor = parts.tools.redactor
    this.routes = Object.freeze(parts.routes.map((route) => Object.freeze({ ...route })))
    this.timeouts = parts.tools.timeouts
    this.testIdAttribute = parts.tools.testIdAttribute
    this.#owned = kept.browser
    this.#server = parts.server
    this.#sessions = parts.sessions
    this.#store = parts.store
    this.#stopHearing = kept.browser.onDisconnect((reason) => this.#heardLoss(reason))
    lineTools.set(this, { ...parts.tools, onRelease: (listener) => this.#onRelease(listener) })
  }

  /** Whether the page's browser is still there and the page has not been released. */
  get connected(): boolean {
    return this.#releasing === undefined && this.#lost === undefined && this.#owned.connected
  }

  /** Why the browser went away while the page was held, once it did. */
  get lost(): string | undefined {
    return this.#lost
  }

  /** Whether `release()` was called. */
  get released(): boolean {
    return this.#releasing !== undefined
  }

  /** Tells `listener` once if the browser goes away while the page is held, at once if it has. Returns a function that stops listening. */
  onLost(listener: (reason: string) => void): () => void {
    if (this.#lost !== undefined) {
      listener(this.#lost)
      return () => undefined
    }
    this.#lostListeners.add(listener)
    return () => this.#lostListeners.delete(listener)
  }

  /**
   * Closes the page's browser context, its browser and the server the run started for its app, within the cleanup
   * budget each, as the run would have; then gives back the sessions the test reserved and reads the run folder's logs
   * again for secret values. Answers with each cleanup failure, and never throws. A line still running is stopped
   * first. A second call answers as the first.
   */
  release(): Promise<readonly Failure[]> {
    this.#releasing ??= this.#close()
    return this.#releasing
  }

  async #close(): Promise<readonly Failure[]> {
    this.#stopHearing()
    for (const listener of [...this.#releaseListeners]) listener()
    this.#releaseListeners.clear()
    this.#lostListeners.clear()
    const { cleanup } = this.timeouts
    const failures: Failure[] = []
    // The test's context first, as the run closes a test's pages; a browser that is gone took its contexts with it.
    if (this.#owned.connected) {
      const disposed = await bounded(this.page.dispose(cleanup), timerMs(cleanup + abortGraceMs))
      if (disposed.status === 'timed_out') failures.push(failure('cleanup_failed', `Closing the held page's browser context took longer than ${cleanup} ms.`))
      if (disposed.status === 'failed') failures.push(failure('cleanup_failed', `Closing the held page's browser context failed: ${this.redactor.redact(errorMessage(disposed.error))}`))
    }
    // Then its browser, and the server its page talked to once the browser is gone.
    const closed = await bounded(this.#owned.close(cleanup).then(() => this.#owned.outputSettled), timerMs(cleanup + closeGraceMs + abortGraceMs))
    if (closed.status === 'failed') failures.push(failure('cleanup_failed', `Closing the held page's browser failed: ${this.redactor.redact(errorMessage(closed.error))}`))
    else if (closed.status !== 'done') failures.push(failure('cleanup_failed', `The held page's browser did not finish closing within the ${cleanup} ms cleanup budget.`))
    if (this.#server !== undefined) failures.push(...(await this.#server.stop()))
    this.#sessions?.release()
    try {
      this.#store.redactLogs((text) => this.redactor.redact(text))
    } catch (error) {
      failures.push(failure('reporting_failed', `Retest could not redact the logs of the held page's run: ${errorMessage(error)}`))
    }
    return failures
  }

  #heardLoss(reason: string): void {
    if (this.#releasing !== undefined || this.#lost !== undefined) return
    this.#lost = this.redactor.redact(reason)
    for (const listener of [...this.#lostListeners]) listener(this.#lost)
    this.#lostListeners.clear()
  }

  #onRelease(listener: () => void): () => void {
    if (this.#releasing !== undefined) {
      listener()
      return () => undefined
    }
    this.#releaseListeners.add(listener)
    return () => this.#releaseListeners.delete(listener)
  }
}

/** What the keeper needs of the run that keeps a page: when to keep one, and what the held page carries from the run. */
export type PageKeeperOptions = {
  readonly when: KeepPages
  readonly redactor: Redactor
  readonly store: RunStore
  /** The names of every secret the run resolved. */
  readonly secrets: readonly string[]
  /** The variables a test's process never sees, and its whole environment when the host gave one. */
  readonly hiddenVariables: readonly string[]
  readonly environment?: Readonly<Record<string, string>>
  /** The config's test id attribute, when it names one other than data-testid, which a line on the held page reads. */
  readonly testIdAttribute?: string
}

/** What a line on an attempt's page needs of the run, given as the attempt's body starts. */
export type AttemptLineTools = {
  readonly timeouts: Timeouts
  readonly targets: Variant
  readonly baseUrl: (app: string) => string | undefined
  readonly fillSecret?: NonNullable<RunningTestOptions['fillSecret']>
  readonly requestSecret?: NonNullable<RunningTestOptions['requestSecret']>
  readonly inbox?: InboxAccess
}

/** An attempt whose body ran, as the run is about to close its pages. */
export type KeepChoice = {
  readonly attemptId: string
  readonly setup: boolean
  /** The test's own pages, in the order it declared its apps. */
  readonly pages: readonly AppPage[]
  /** Whether the attempt failed before its pages close: its body, its checks or its diagnostics. */
  readonly failed: boolean
  readonly interrupted: boolean
  readonly connected: (browser: OwnedBrowser) => boolean
  /** The test's own app a page belongs to: its own name, or for a popup, the app whose page opened it. */
  readonly rootOf: (app: string) => string
  /** What keeps an app's page from being held, when something does: an Electron app or a native app. */
  readonly notABrowser: (page: AppPage) => string | undefined
  /** Whether the test asked for raw Playwright access, whose browser was shared with the test's own process. */
  readonly raw?: boolean
}

/**
 * Why the page of a test with raw Playwright access is never kept: its browser was shared with the test's own process,
 * which drove it outside Retest's record, and launched with no secret; a session holds only a page Retest alone drove.
 */
export const rawNotKept = 'This test asked for raw Playwright access, so its screen is not kept: a session holds only a page Retest alone drove.'


type Chosen = { readonly attemptId: string; readonly page: AppPage; readonly tools: AttemptLineTools }

/**
 * The run's side of keeping a page: it hears the run's events for the app the first failure was on and the routes each
 * page holds, chooses the page to keep as the run is about to close an attempt's pages, takes the attempt's sessions,
 * takes the page's browser and its app's server out of the run's own before the run closes them, and hands the page over
 * once the result is written.
 */
export class PageKeeper {
  readonly #options: PageKeeperOptions
  readonly #firstFailure = new Map<string, string>()
  readonly #routes = new Map<string, HeldRoute[]>()
  readonly #tools = new Map<string, AttemptLineTools>()
  #setupsKept = false
  #chosen: Chosen | undefined
  #sessions: SessionLease | undefined
  #server: DetachedServer | undefined
  readonly #stillWritten = new Set<string>()
  #detached = false
  #notHeld = 'No test ran, so no page was kept.'

  constructor(options: PageKeeperOptions) {
    this.#options = options
  }

  /**
   * Why a run with this schedule cannot keep a page: it would run more than one test, or one test on more than one
   * target. The setups a test starts from do not count, and are never kept; a run of setups alone keeps its one setup's.
   */
  scheduleProblem(visits: readonly Visit[]): Failure | undefined {
    const attempts = visits.flatMap((visit) => visit.attempts)
    const tests = attempts.filter((attempt) => attempt.test.registered.setup !== true)
    const kept = tests.length > 0 ? tests : attempts
    this.#setupsKept = tests.length === 0
    if (kept.length <= 1) return undefined
    return failure('usage', `A run that keeps its page runs one test on one target, and this selection runs ${kept.length}. Name one test by its file and line, and one target.`)
  }

  /** Hears each event of the run: the app each attempt first failed on, and the routes each page added and removed. */
  note(body: EventBody): void {
    if (body.type === 'action.failed' || body.type === 'assertion.failed') {
      // A check that names no app looked at the test's first, which the choice falls back to anyway.
      if (body.session !== undefined && !this.#firstFailure.has(body.attemptId)) this.#firstFailure.set(body.attemptId, body.session)
      return
    }
    if (body.type !== 'route' || body.failure !== undefined || body.session === undefined) return
    const key = routeKey(body.attemptId, body.session)
    const routes = this.#routes.get(key) ?? []
    const { pattern, answer } = body
    if (body.operation === 'add') this.#routes.set(key, [...routes, { pattern, ...(answer === undefined ? {} : { answer }) }])
    if (body.operation === 'remove') this.#routes.set(key, routes.filter((route) => route.pattern !== pattern))
  }

  /** What a line on the attempt's pages will need, as its body starts. */
  prepare(attemptId: string, tools: AttemptLineTools): void {
    this.#tools.set(attemptId, tools)
  }

  /**
   * The page to keep of an attempt whose body ran, which the run then leaves open, or undefined when it keeps none, with
   * the reason kept for `handOver`. Asked once the attempt's evidence is taken and before its pages close.
   */
  choose(choice: KeepChoice): AppPage | undefined {
    if (this.#chosen !== undefined || (choice.setup && !this.#setupsKept)) return undefined
    const reason = this.#unkept(choice)
    if (reason !== undefined) {
      this.#notHeld = reason
      return undefined
    }
    if (choice.raw === true) {
      this.#notHeld = rawNotKept
      return undefined
    }
    const failedOn = this.#firstFailure.get(choice.attemptId)
    const root = failedOn === undefined ? undefined : choice.rootOf(failedOn)
    const page = choice.pages.find((each) => each.app === root) ?? choice.pages[0]
    const tools = this.#tools.get(choice.attemptId)
    if (page === undefined || tools === undefined) {
      this.#notHeld = 'The test opened no page, so no page was kept.'
      return undefined
    }
    if (!choice.connected(page.browser)) {
      this.#notHeld = `The browser of ${page.app} was gone when the test ended, so no page was kept.`
      return undefined
    }
    const refusal = choice.notABrowser(page)
    if (refusal !== undefined) {
      this.#notHeld = refusal
      return undefined
    }
    this.#chosen = { attemptId: choice.attemptId, page, tools }
    return page
  }

  /** Takes the attempt's sessions when its page is held, so they stay counted until it is released. */
  keepsSessions(attemptId: string, sessions: SessionLease): boolean {
    if (this.#chosen?.attemptId !== attemptId) return false
    this.#sessions = sessions
    return true
  }

  /** Takes the held page's browser and its app's server out of the run's own, before the run closes them. Once. */
  detach(browsers: BrowserPool, servers: AppServers): void {
    if (this.#detached || this.#chosen === undefined) return
    this.#detached = true
    const { page } = this.#chosen
    const taken = browsers.detach(page.browser)
    if (taken?.logFile !== undefined) this.#stillWritten.add(taken.logFile)
    this.#server = servers.detach(page.app)
    if (this.#server !== undefined) this.#stillWritten.add(this.#server.logFile)
  }

  /** The logs something the run hands over still writes, which the run's last pass over its logs leaves alone. */
  get stillWritten(): ReadonlySet<string> {
    return this.#stillWritten
  }

  /**
   * The held page, once the run's result is written, or why there is none. A browser lost since the page was chosen
   * hands nothing over, and what was kept for it is closed.
   */
  async handOver(): Promise<{ held: HeldPage } | { notHeld: string }> {
    const chosen = this.#chosen
    if (chosen === undefined) return { notHeld: this.#notHeld }
    const { page, tools, attemptId } = chosen
    const { redactor, store, hiddenVariables, environment, secrets, testIdAttribute } = this.#options
    const target = tools.targets[page.app]
    const baseUrl = tools.baseUrl(page.app)
    const held = new HeldPage({
      kept: page,
      target,
      baseUrl,
      secrets: tools.fillSecret === undefined ? [] : secrets,
      routes: this.#routes.get(routeKey(attemptId, page.app)) ?? [],
      tools: {
        timeouts: tools.timeouts,
        ...(tools.fillSecret === undefined ? {} : { fillSecret: tools.fillSecret }),
        ...(tools.requestSecret === undefined ? {} : { requestSecret: tools.requestSecret }),
        ...(tools.inbox === undefined ? {} : { inbox: tools.inbox }),
        touch: page.touch,
        hiddenVariables,
        ...(environment === undefined ? {} : { environment }),
        redactor,
        ...(testIdAttribute === undefined ? {} : { testIdAttribute }),
      },
      server: this.#server,
      sessions: this.#sessions,
      store,
    })
    if (page.browser.connected) return { held }
    await held.release()
    return { notHeld: `The browser of ${page.app} was lost before the page could be handed over, so no page was kept.` }
  }

  // Why the attempt keeps nothing, before any page is looked at.
  #unkept({ failed, interrupted }: KeepChoice): string | undefined {
    if (interrupted) return 'The run was stopped, so no page was kept.'
    if (!failed && this.#options.when === 'on-failure') return 'The test did not fail, so no page was kept.'
    return undefined
  }
}

/**
 * What is wrong with a `keep` option, as one usage failure, or undefined when nothing is.
 *
 * @example keepOptionProblem('sometimes')?.class // 'usage'
 */
export function keepOptionProblem(value: unknown): Failure | undefined {
  if (value === 'on-failure' || value === 'always') return undefined
  return failure('usage', `keep: expected 'on-failure' or 'always', received ${describeValue(value)}.`)
}

function routeKey(attemptId: string, app: string): string {
  return JSON.stringify([attemptId, app])
}
