import type { LaunchOptions, OwnedBrowser, OutputRedactor, ProxyOptions, WebEngine, WebRuntimeIdentity } from '../browser/contract.ts'
import type { ElectronLaunchOptions, ElectronRuntime } from '../browser/electron.ts'
import type { FirefoxLaunchOptions } from '../browser/firefox/launch.ts'
import type { WebKitLaunchOptions } from '../browser/webkit/browser.ts'
import type { LoadedApp, LoadedChromiumTarget, LoadedContextSettings, LoadedElectronTarget, LoadedFirefoxTarget, LoadedProxy, LoadedTarget, LoadedWebKitTarget } from '../config/loaded.ts'
import type { Emulation } from '../protocol/emulation.ts'
import type { TargetInfo } from '../protocol/events.ts'
import type { Failure } from '../protocol/failures.ts'
import type { BrowserInfo } from '../protocol/result.ts'
import type { Timeouts } from '../protocol/timeouts.ts'
import type { Bounded } from './bounded.ts'
import type { WebTargetDriver } from './target-drivers.ts'
import type { LaunchPlaywright, WebDriverChoice } from '../driver/choice.ts'
import { rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { ChromiumBrowser } from '../browser/browser.ts'
import { closeGraceMs, LaunchError, webRuntimeIdentity } from '../browser/contract.ts'
import { ElectronLaunchError, launchElectron } from '../browser/electron.ts'
import { ProcessLaunchError } from '../browser/chromium-process.ts'
import { firefoxRoute } from '../browser/firefox/route.ts'
import { BrowserError } from '../browser/browser-error.ts'
import { emulationFor, isDeviceName } from '../config/devices.ts'
import { errorMessage, failure } from '../protocol/failures.ts'
import { slug } from '../protocol/run-folder.ts'
import { withoutCredentials } from '../protocol/url.ts'
import { variantKey } from '../protocol/variant.ts'
import { bounded } from './bounded.ts'
import { abortGraceMs } from './running-test.ts'
import { rawNeedsPlaywright } from './raw-access.ts'
import { ownDriverRefusal, targetDriver } from './target-drivers.ts'
import { timerMs } from './timer.ts'

/** Starts a browser. The runner passes its setup budget; tests pass a fake. */
export type LaunchBrowser = (options: LaunchOptions, timeoutMs: number) => Promise<OwnedBrowser>

/** Starts an Electron app. The runner passes its setup budget; tests pass a fake. */
export type LaunchElectron = (options: ElectronLaunchOptions, timeoutMs: number) => Promise<ElectronRuntime>

/** Starts Firefox. The runner passes its setup budget; tests pass a fake. */
export type LaunchFirefox = (options: FirefoxLaunchOptions, timeoutMs: number) => Promise<OwnedBrowser>

/** Finds the Firefox a target launches, or says why there is none. */
export type FindFirefox = (target: LoadedFirefoxTarget, app: string, env: Readonly<Record<string, string | undefined>>) => Promise<{ ok: true; path: string } | { ok: false; failure: Failure }>

/** Starts a WebKit build. The runner passes its setup budget; tests pass a fake. */
export type LaunchWebKit = (options: WebKitLaunchOptions, timeoutMs: number) => Promise<OwnedBrowser>

/** Finds the executable a Chromium target launches, or says why there is none, naming the paths it tried. */
export type FindExecutable = (target: LoadedChromiumTarget) => Promise<{ ok: true; path: string } | { ok: false; failure: Failure }>

/**
 * An app target ready for pages: its browser and what it is, what its pages emulate, the proxy each page's browser
 * context sends its requests through, and the context's other settings, with each secret by name, which the run reads
 * as it opens each page.
 */
export type ReadyTarget = { browser: OwnedBrowser; runtime: WebRuntimeIdentity; emulation?: Emulation; proxy?: ProxyOptions; context?: LoadedContextSettings }

export type Opened<T> = { ok: true; value: T } | { ok: false; failure: Failure }

/**
 * A browser as an app target first used it. The info names no app or target in milestone 1's mode. When a target's
 * tests are spread over several browsers, the first says how many in `instances`, and each further one its number
 * in `instance`, from 2.
 */
/** A browser the pool started, as its events tell it: what it is, the engine that ran it and the build its driver read, when it read one. */
export type StartedTarget = { info: BrowserInfo; userAgent: string; pid: number; instance?: number; instances?: number; engine?: WebEngine; build?: string }

export type BrowserPoolOptions = {
  launch: LaunchBrowser
  findExecutable: FindExecutable
  /** Where a browser writes its stderr, as an absolute path, from the app target that launched it and which of the target's browsers it is, from 0. */
  logFile: (app: string, target: string, instance: number) => string
  /** False shows every browser; true leaves each target's own setting. */
  headless: boolean
  /** Whether events name each browser's app and target, as a run from a config does. */
  named: boolean
  timeouts: Pick<Timeouts, 'setup' | 'cleanup'>
  /** Settles when the run is interrupted, which ends any wait for a launch. */
  stopped: Promise<void>
  interruption: () => Failure | undefined
  /** Told once for each app target, the first time a test uses it. */
  onStarted: (started: StartedTarget) => void
  /** Told when a browser this pool launched goes away while the run still needs it. */
  onLost: (browser: OwnedBrowser, reason: string) => void
  /** Environment variables no browser may see, such as the ones AI judges' credentials are read from. */
  hiddenVariables?: readonly string[]
  /** Starts an Electron app: Retest's own launcher when absent. */
  launchElectron?: LaunchElectron
  /** Starts Firefox, and finds the Firefox a target launches: Retest's own when absent. */
  launchFirefox?: LaunchFirefox
  findFirefox?: FindFirefox
  /** Starts a WebKit build: Retest's own launcher when absent. */
  launchWebKit?: LaunchWebKit
  /**
   * Rewrites each line an Electron app's log receives, as the run's redactor does, since the app's own output can hold
   * what a test typed into it. Without it the app's output is written as the app printed it.
   */
  redact?: (text: string) => string
  redactStream?: () => OutputRedactor
  /**
   * Which driver runs the web targets, as RETEST_DRIVER chose it for a run on Retest's own launchers. Absent, or Retest's
   * own, every target runs as it always has. Playwright's moves every browser target onto the Playwright driver, and
   * every Electron target onto its Electron launcher. A value that names no driver refuses every web target by name.
   */
  webDriver?: WebDriverChoice
  /** Starts a browser on the Playwright driver: the driver's own when absent; tests pass a fake. */
  launchPlaywright?: LaunchPlaywright
}

type Launched = { kind: 'ready'; browser: OwnedBrowser } | { kind: 'unavailable'; failure: Failure; browser?: OwnedBrowser }
type AppTarget =
  | { ok: true; key: string; emulation?: Emulation; proxy?: LoadedProxy; engine?: WebEngine; context?: LoadedContextSettings }
  | { ok: true; key: string; electron: LoadedElectronTarget }
  | { ok: false; failure: Failure }
type WebTarget = LoadedChromiumTarget | LoadedFirefoxTarget | LoadedWebKitTarget
/**
 * What one of an app target's browsers takes to launch: the key every app target with the same browser shares, the
 * options, the launcher, and how to read the build the driver found in the browser it launched. An Electron target has
 * no browser of its own to plan.
 */
type LaunchPlan =
  | {
      ok: true
      kind: 'browser'
      key: string
      options: LaunchOptions
      launch: LaunchBrowser
      build: (browser: OwnedBrowser) => string | undefined
      target: WebTarget
      engine?: WebEngine
      device?: NamedDevice
      /** Lane D9: launches a browser that can share itself with one raw test's process; the Playwright driver's alone. */
      launchShareable?: LaunchBrowser
    }
  | { ok: true; kind: 'electron'; target: LoadedElectronTarget }
  | { ok: false; failure: Failure }
type BrowserPlan = Extract<LaunchPlan, { kind: 'browser' }>

/**
 * The run's browsers and Electron apps. A target runs on the driver it needs: Chromium's, which also drives Electron
 * apps, or Firefox's, or WebKit's. A run refuses the tests of any other target before it asks the pool; should one still reach it,
 * it fails setup by name and launches nothing. Each distinct target, its executable with its headless setting and emulation, launches
 * once, the first time a test needs it or when the run warms it, and app targets that are the same share that one
 * launch. A proxy belongs to each page's browser context, so targets that differ only by proxy share a browser too. A
 * browser that fails to launch, or is lost, is not launched again: every later test that needs it does not run. App
 * targets take their turns at setup in the order they were first asked for, so the result lists them in that order. A
 * target's tests can be spread over several browsers, each worker keeping to one: one browser serves every context it
 * is given from a single process, which a run on many workers saturates. The browsers of one target are set up in the
 * same turn, each launching as its worker asks, without waiting for the others.
 *
 * An Electron app is launched afresh for each test that asks for it, and quits when the test closes its page. Warming
 * launches none, since a launch takes what the test holding the app's lease holds; its first launch is the target's
 * setup, when the first test asks: an app that fails then is not launched again, as a browser is not. Every later launch serves one test, fails only that test when it fails, and is told as a further browser. An app
 * lost during a test fails that test alone; the next test gets a new launch.
 */
export class BrowserPool {
  readonly #options: BrowserPoolOptions
  readonly #launched = new Map<string, Launched>()
  // Every browser launch by its key from the moment it begins, whether a warm or a target's setup began it, and each
  // launch a warm began that no test has asked for yet, with the log it writes to.
  readonly #starting = new Map<string, Promise<void>>()
  readonly #unclaimed = new Map<string, string>()
  // How each of an app target's browsers launches, read once for its warm and its setup alike.
  readonly #plans = new Map<string, Promise<LaunchPlan>>()
  // Each Chromium target's program, found once for all its browsers: finding a pinned build in Retest's cache reads its
  // whole executable for its checksum, about half a second for the headless shell on Linux.
  readonly #executables = new Map<string, ReturnType<FindExecutable>>()
  readonly #appTargets = new Map<string, Promise<AppTarget>>()
  // When each app target's turn at setup begins: once every target asked for before it is set up.
  readonly #turns = new Map<string, Promise<unknown>>()
  readonly #started: StartedTarget[] = []
  readonly #releases: Promise<unknown>[] = []
  readonly #outputSettlements = new Set<Promise<void>>()
  // Each launched browser's output settlement and log, so a browser taken out of the pool takes both with it.
  readonly #outputOf = new Map<OwnedBrowser, Promise<void>>()
  readonly #logFiles = new Map<OwnedBrowser, string>()
  readonly #cleanupProblems: string[] = []
  readonly #runtimeGone = new Map<OwnedBrowser, Promise<void>>()
  readonly #free = new Map<OwnedBrowser, { promise: Promise<void>; resolve(): void }>()
  // How many browsers each app target's tests are spread over; one where nothing was said.
  readonly #sizes = new Map<string, number>()
  // Each Electron target's launches so far, and the app its first launch left for the first test that asks.
  readonly #launches = new Map<string, number>()
  readonly #spareApps = new Map<string, ElectronRuntime>()
  // Every Electron app the pool launched, closed with the browsers, and the launches still on their way.
  readonly #apps = new Set<OwnedBrowser>()
  readonly #launchingApps = new Set<Promise<unknown>>()
  // A data folder the config named holds one running app at a time, which Chromium does not guard: each launch on it
  // waits for the app before it to go.
  readonly #folders = new Map<string, Promise<void>>()
  // Lane D9: the browsers launched for one test with raw access alone, closed with the rest should the run end first, and
  // how many each target has had, which names each one's log.
  readonly #own = new Set<OwnedBrowser>()
  readonly #ownLaunches = new Map<string, number>()
  #setups: Promise<unknown> = Promise.resolve()
  #closing: Promise<void> | undefined

  constructor(options: BrowserPoolOptions) {
    this.#options = options
  }

  /** Every app target's browser, in the order they were first used. */
  get started(): readonly StartedTarget[] {
    return this.#started
  }

  /** Includes abandoned launches: no browser log can still receive output once these settle. */
  get outputSettlements(): readonly Promise<void>[] {
    return [...this.#outputSettlements]
  }

  /** Pipe loss is no proof of cleanup. Real runtimes supply process/output proof; fakes need a successful close. */
  whenFree(browser: OwnedBrowser): Promise<void> {
    if (browser.gone !== undefined) this.#runtimeGone.set(browser, browser.gone)
    const gone = this.#runtimeGone.get(browser)
    if (gone !== undefined) return gone
    let free = this.#free.get(browser)
    if (free === undefined) {
      free = Promise.withResolvers<void>()
      this.#free.set(browser, free)
    }
    return free.promise
  }

  /**
   * Settles once every Electron app this pool launched on the data folder, or gave up launching there, is gone: the
   * folder is free of this pool's apps. At once for a folder it never launched on.
   */
  folderSettled(folder: string): Promise<void> {
    return this.#folders.get(folder) ?? Promise.resolve()
  }

  /** Whether a browser or an Electron app from this pool is still there. */
  connected(browser: OwnedBrowser): boolean {
    if (this.#closing !== undefined || !browser.connected) return false
    return this.#apps.has(browser) || [...this.#launched.values()].some((entry) => entry.kind === 'ready' && entry.browser === browser)
  }

  /**
   * Spreads an app target's tests over this many browsers. Said once for it, before it is warmed or asked for. An
   * Electron app launches for each test anyway, so its tests are not spread.
   */
  spread(app: LoadedApp, target: LoadedTarget, browsers: number): void {
    if (!Number.isInteger(browsers) || browsers < 1) throw new RangeError(`A target runs in a whole number of browsers from 1, received ${browsers}.`)
    this.#sizes.set(JSON.stringify([app.name, target.name]), browsers)
  }

  #sizeOf(app: LoadedApp, target: LoadedTarget): number {
    if (isElectron(target)) return 1
    return this.#sizes.get(JSON.stringify([app.name, target.name])) ?? 1
  }

  /**
   * Starts launching an app target's browser now, the one `worker` will be given, or without a worker every browser
   * the target's tests are spread over, so it launches while the test processes start instead of when the first test
   * asks. Said after the target's spread. Nothing is told of the browser until a test asks for the target, and `ensure`
   * then takes the launch this began, whose failure it reports to that test. A launch no test asks for is closed with
   * the pool, untold, and its log goes once it closes cleanly. An Electron target is not warmed: its app runs for one
   * test at a time, and launches only once that test holds what it needs.
   */
  warm(app: LoadedApp, target: LoadedTarget, worker?: number): void {
    if (isElectron(target) || this.#closing !== undefined) return
    const size = this.#sizeOf(app, target)
    const instances = worker === undefined ? Array.from({ length: size }, (_, instance) => instance) : [worker % size]
    for (const instance of instances) {
      this.#warmOne(app, target, instance).catch(() => {
        // The target's setup reads the same plan, and reports its problem to the test that needs the target.
      })
    }
  }

  async #warmOne(app: LoadedApp, target: LoadedTarget, instance: number): Promise<void> {
    const plan = await this.#planLaunch(app, target, instance)
    if (!plan.ok || plan.kind !== 'browser' || this.#closing !== undefined || this.#starting.has(plan.key)) return
    this.#unclaimed.set(plan.key, plan.options.logFile)
    await this.#launchOnce(plan)
  }

  /**
   * The target's browser for a worker: each worker keeps to one of the browsers the target's tests are spread over.
   * For an Electron target, an app of the caller's own: the one the target's setup launched, the first time, and a new
   * launch each time after.
   */
  async ensure(app: LoadedApp, target: LoadedTarget, worker = 0): Promise<Opened<ReadyTarget>> {
    const known = await this.#appTarget(app, target, worker % this.#sizeOf(app, target))
    if (!known.ok) return known
    if ('electron' in known) return this.#electronApp(app, known.electron, known.key)
    const launched = this.#launched.get(known.key)
    if (this.#closing !== undefined) return { ok: false, failure: failure('setup_failed', 'The browser was closed.') }
    if (launched?.kind !== 'ready') return { ok: false, failure: launched?.failure ?? failure('setup_failed', 'The browser was closed.') }
    const emulation = known.emulation === undefined ? {} : { emulation: known.emulation }
    const proxy = known.proxy === undefined ? {} : { proxy: known.proxy }
    const context = known.context === undefined ? {} : { context: known.context }
    const runtime = webRuntimeIdentity(launched.browser, known.engine ?? 'chromium')
    return { ok: true, value: { browser: launched.browser, runtime, ...emulation, ...proxy, ...context } }
  }

  /**
   * Lane D9: a browser of the target launched for one test with raw Playwright access alone, never one another test
   * shares: the test's process joins it, and would see every page of a shared one (probe A5). Only the Playwright
   * driver's browsers can be shared, so a target it does not run is refused by name. It is told as the target's browser
   * is, with a log of its own. The caller closes it with `closeOwn` as its test ends; the pool closes it with the rest
   * should the run end first.
   */
  async ensureOwn(app: LoadedApp, target: LoadedTarget): Promise<Opened<ReadyTarget>> {
    const closed = (): Opened<ReadyTarget> => ({ ok: false, failure: this.#options.interruption() ?? failure('setup_failed', 'The browser was closed.') })
    if (this.#closing !== undefined) return closed()
    const plan = await this.#planLaunch(app, target, 0)
    if (!plan.ok) return plan
    if (plan.kind !== 'browser' || plan.launchShareable === undefined) return { ok: false, failure: rawNeedsPlaywright() }
    const { setup, cleanup } = this.#options.timeouts
    const id = JSON.stringify([app.name, target.name])
    const launch = (this.#ownLaunches.get(id) ?? 0) + 1
    this.#ownLaunches.set(id, launch)
    const logFile = ownLogFile(plan.options.logFile, launch)
    const launching = plan.launchShareable({ ...plan.options, logFile }, setup)
    this.#trackOutput(launching)
    const launched = await bounded(launching, timerMs(setup + abortGraceMs), this.#options.stopped)
    if (launched.status !== 'done') {
      if (launched.status !== 'failed') this.#releases.push(launching.then((browser) => this.#closeBrowser(browser, cleanup), () => undefined).catch((error: unknown) => this.#cleanupProblems.push(cleanupMessage(error))))
      const stopped = launched.status === 'stopped' ? this.#options.interruption() : undefined
      return { ok: false, failure: stopped ?? launchFailure(launched, setup, 'The browser') }
    }
    const browser = launched.value
    if (this.#closing !== undefined) {
      this.#releases.push(this.#closeBrowser(browser, cleanup).catch((error: unknown) => this.#cleanupProblems.push(cleanupMessage(error))))
      return closed()
    }
    this.#own.add(browser)
    this.#logFiles.set(browser, logFile)
    browser.onDisconnect((reason) => {
      if (this.#closing === undefined && this.#own.has(browser)) this.#options.onLost(browser, reason)
    })
    this.#announceOwn(app, plan, browser, id)
    const emulation = emulationOf(plan, browser)
    const context = contextOf(plan)
    const runtime = webRuntimeIdentity(browser, plan.engine ?? 'chromium')
    return { ok: true, value: { browser, runtime, ...(emulation === undefined ? {} : { emulation }), ...(plan.target.proxy === undefined ? {} : { proxy: plan.target.proxy }), ...(context === undefined ? {} : { context }) } }
  }

  /** Lane D9: closes, within the cleanup budget, a browser `ensureOwn` launched, as its test ends. */
  async closeOwn(browser: OwnedBrowser): Promise<void> {
    if (!this.#own.delete(browser)) return
    await this.#closeBrowser(browser, this.#options.timeouts.cleanup)
  }

  /**
   * Takes a browser out of the pool, as a run that keeps a page open hands its browser on: closing the pool then leaves
   * it running, waits for none of its output, and tells of no loss of it. Says where it writes its log, when the pool
   * launched it. Undefined for a browser the pool does not hold, or holds no longer.
   */
  detach(browser: OwnedBrowser): { logFile?: string } | undefined {
    const key = [...this.#launched].find(([, entry]) => entry.kind === 'ready' && entry.browser === browser)?.[0]
    if (key === undefined) return undefined
    this.#launched.delete(key)
    const settled = this.#outputOf.get(browser)
    if (settled !== undefined) this.#outputSettlements.delete(settled)
    const logFile = this.#logFiles.get(browser)
    return logFile === undefined ? {} : { logFile }
  }

  /**
   * Closes every browser and Electron app within the cleanup budget, and waits for any launch the run gave up on. A
   * setup still queued launches nothing once this is called, and one in flight is waited for, so no browser or app
   * starts after the close. A second call waits for the first.
   */
  close(): Promise<void> {
    this.#closing ??= this.#closeAll()
    return this.#closing
  }

  async #closeAll(): Promise<void> {
    const { cleanup } = this.#options.timeouts
    await this.#setups
    await Promise.allSettled(this.#starting.values())
    await Promise.allSettled(this.#launchingApps)
    const browsers = [...this.#launched.values()].flatMap((entry) => (entry.browser === undefined ? [] : [entry.browser]))
    const own = [...this.#own]
    this.#own.clear()
    const closed = await Promise.all([...browsers, ...this.#apps, ...own].map((browser) => bounded(this.#closeBrowser(browser, cleanup), timerMs(cleanup + closeGraceMs + abortGraceMs))))
    for (const ending of closed) {
      if (ending.status === 'failed') this.#cleanupProblems.push(cleanupMessage(ending.error))
      else if (ending.status !== 'done') this.#cleanupProblems.push("A browser or Electron app did not finish cleanup within the run's cleanup budget.")
    }
    const released = await bounded(Promise.all(this.#releases), cleanup)
    if (released.status === 'failed') this.#cleanupProblems.push(cleanupMessage(released.error))
    else if (released.status !== 'done') this.#cleanupProblems.push("An abandoned browser or Electron launch did not finish cleanup within the run's cleanup budget.")
    // A launch a warm began for a test that never asked for it was never told, so once everything the pool started is
    // gone without a problem, its log goes too and the run folder holds nothing of it. A problem keeps every log.
    if (this.#cleanupProblems.length === 0) {
      for (const logFile of this.#unclaimed.values()) {
        await rm(logFile, { force: true }).catch((error: unknown) => this.#cleanupProblems.push(`Retest could not remove the log of a browser no test used: ${errorMessage(error)}`))
      }
    }
    if (this.#cleanupProblems.length > 0) throw new BrowserError({ class: 'cleanup_failed', message: [...new Set(this.#cleanupProblems)].join(' ') })
  }

  // Each app target's setups take their turn in the order the target was first asked for, each remembered for every
  // later ask. A browser of a target asked for during or after its turn is set up at once, beside the others.
  #appTarget(app: LoadedApp, target: LoadedTarget, instance: number): Promise<AppTarget> {
    const id = JSON.stringify([app.name, target.name, instance])
    let known = this.#appTargets.get(id)
    if (known === undefined) {
      const turnId = JSON.stringify([app.name, target.name])
      const turn = this.#turns.get(turnId) ?? this.#setups
      this.#turns.set(turnId, turn)
      known = turn.then(() => this.#first(app, target, instance))
      this.#setups = Promise.all([this.#setups, known.catch(() => undefined)])
      this.#appTargets.set(id, known)
    }
    return known
  }

  async #first(app: LoadedApp, loaded: LoadedTarget, instance: number): Promise<AppTarget> {
    const closed = (): AppTarget => ({ ok: false, failure: this.#options.interruption() ?? failure('setup_failed', 'The browser was closed.') })
    if (this.#closing !== undefined) return closed()
    const plan = await this.#planLaunch(app, loaded, instance)
    if (!plan.ok) return plan
    if (plan.kind === 'electron') return this.#firstApp(app, plan.target)
    if (this.#closing !== undefined) return closed()
    const { key, target, engine } = plan
    await this.#launchOnce(plan)
    const warmed = this.#unclaimed.delete(key)
    const launched = this.#launched.get(key)
    if (launched?.kind !== 'ready') {
      // A browser a warm launched and lost before any test asked for it is still told, once, so the run names it.
      if (warmed && launched?.browser !== undefined) this.#announce(app, plan, launched.browser, instance)
      return { ok: false, failure: launched?.failure ?? failure('setup_failed', 'The browser was closed.') }
    }
    const { browser } = launched
    const emulation = emulationOf(plan, browser)
    const context = contextOf(plan)
    this.#announce(app, plan, browser, instance)
    return { ok: true, key, ...(engine === undefined ? {} : { engine }), ...(emulation === undefined ? {} : { emulation }), ...(target.proxy === undefined ? {} : { proxy: target.proxy }), ...(context === undefined ? {} : { context }) }
  }

  #planLaunch(app: LoadedApp, loaded: LoadedTarget, instance: number): Promise<LaunchPlan> {
    const id = JSON.stringify([app.name, loaded.name, instance])
    let plan = this.#plans.get(id)
    if (plan === undefined) {
      plan = this.#plan(app, loaded, instance)
      this.#plans.set(id, plan)
    }
    return plan
  }

  async #plan(app: LoadedApp, loaded: LoadedTarget, instance: number): Promise<LaunchPlan> {
    const driver = targetDriver(app.name, loaded)
    if (!driver.ok) return driver
    const chosen = this.#options.webDriver
    if (chosen !== undefined && !chosen.ok) return { ok: false, failure: failure('setup_failed', chosen.message) }
    if (chosen?.driver === 'playwright') return this.#planPlaywright(app, driver, instance)
    if (driver.driver === 'electron') return { ok: true, kind: 'electron', target: driver.target }
    // Lane D5: what only the Playwright driver takes is refused by name before Retest's own driver starts anything.
    const refused = ownDriverRefusal(app.name, driver.target)
    if (refused !== undefined) return { ok: false, failure: refused }
    if (driver.driver === 'firefox') return this.#planFirefox(app, driver.target, instance)
    if (driver.driver === 'webkit') return this.#planWebKit(app, driver.target, instance)
    const headless = this.#options.headless && driver.target.headless
    // A shown run finds its program as shown, since a headless chromium() target runs Chrome's headless shell, which
    // cannot show a window.
    const target = headless ? driver.target : { ...driver.target, headless }
    const found = await this.#chromiumExecutable(target)
    if (!found.ok) return found
    const executablePath = found.path
    const key = JSON.stringify([executablePath, headless, target.emulate ?? null, instance])
    const hidden = this.#options.hiddenVariables === undefined ? {} : { hiddenVariables: this.#options.hiddenVariables }
    const redacting = this.#options.redact === undefined ? {} : { redact: this.#options.redact }
    const streaming = this.#options.redactStream === undefined ? {} : { redactStream: this.#options.redactStream }
    const options = { executablePath, headless, logFile: this.#options.logFile(app.name, target.name, instance), ...hidden, ...redacting, ...streaming }
    // Chromium's source revision, from `Browser.getVersion`.
    const build = (browser: OwnedBrowser): string | undefined => (browser instanceof ChromiumBrowser ? browser.revision : undefined)
    return { ok: true, kind: 'browser', key, options, launch: this.#options.launch, build, target }
  }

  // Each Chromium target's program, found once for all its browsers, whichever driver starts them.
  #chromiumExecutable(target: LoadedChromiumTarget): ReturnType<FindExecutable> {
    const lookup = JSON.stringify(target)
    let finding = this.#executables.get(lookup)
    if (finding === undefined) {
      finding = this.#options.findExecutable(target)
      this.#executables.set(lookup, finding)
    }
    return finding
  }

  // With RETEST_DRIVER=playwright every browser target runs on the Playwright driver: a Chromium target the program
  // Retest's own driver would start, found the same way, and a Firefox or WebKit target the program its config names,
  // or Playwright's own build of the engine. An Electron target is launched as before, on the driver's Electron launcher
  // (`#electronLauncher`). The driver loads only for a run that uses it.
  async #planPlaywright(app: LoadedApp, driver: Extract<WebTargetDriver, { ok: true }>, instance: number): Promise<LaunchPlan> {
    if (driver.driver === 'electron') return { ok: true, kind: 'electron', target: driver.target }
    const playwright = await import('../driver/playwright/index.ts')
    const engine = engineOf(driver.target)
    const headless = this.#options.headless && driver.target.headless
    // Lane D5: Chrome and Edge start from Playwright's channels, where each installs (C-168); a Chromium target starts
    // the program Retest's own driver would.
    const channel = playwrightChannel(driver.target)
    let executablePath: string | undefined
    if (driver.driver === 'chromium' && channel === undefined) {
      const found = await this.#chromiumExecutable(headless ? driver.target : { ...driver.target, headless })
      if (!found.ok) return found
      executablePath = found.path
    } else if (driver.driver !== 'chromium') {
      executablePath = driver.target.executablePath
    }
    // Lane D5: a device by name is Playwright's, its sizes winning over Retest's own table for the names both have (C-076).
    const device = typeof driver.target.emulate === 'string' ? await namedDevice(playwright, app.name, driver.target) : undefined
    if (device !== undefined && !device.ok) return device
    const key = JSON.stringify(['playwright', engine, executablePath ?? channel ?? null, headless, driver.target.emulate ?? null, instance])
    const hidden = this.#options.hiddenVariables === undefined ? {} : { hiddenVariables: this.#options.hiddenVariables }
    const redacting = this.#options.redact === undefined ? {} : { redact: this.#options.redact }
    const logFile = this.#options.logFile(app.name, driver.target.name, instance)
    const named = executablePath === undefined ? (channel === undefined ? {} : { channel }) : { executablePath }
    const start = this.#options.launchPlaywright ?? playwright.launchPlaywright
    // The pool's own record of the program: the one the target names, the channel, whose program Playwright finds only
    // as it starts it, or the build of the engine Playwright starts.
    let recorded = executablePath ?? channel
    if (recorded === undefined) {
      try {
        recorded = await playwright.playwrightExecutable(engine)
      } catch (error) {
        return { ok: false, failure: error instanceof LaunchError ? error.failure : failure('setup_failed', errorMessage(error)) }
      }
    }
    const options: LaunchOptions = { executablePath: recorded, headless, logFile, ...hidden, ...redacting }
    const launchWith = (shareable: boolean): LaunchBrowser => (given, timeoutMs) => {
      const hiding = given.hiddenVariables === undefined ? {} : { hiddenVariables: given.hiddenVariables }
      const redact = given.redact === undefined ? {} : { redact: given.redact }
      return start({ engine, ...named, headless: given.headless, logFile: given.logFile, ...hiding, ...redact, ...(shareable ? { shareable: true } : {}) }, timeoutMs)
    }
    const launch = launchWith(false)
    // Chromium's source revision, as the browser reported it; Firefox and WebKit report none to Playwright.
    const build = (browser: OwnedBrowser): string | undefined => (browser instanceof playwright.PlaywrightBrowser ? browser.build : undefined)
    return { ok: true, kind: 'browser', key, options, launch, build, target: driver.target, engine, ...(device === undefined ? {} : { device: device.value }), launchShareable: launchWith(true) }
  }

  // A Firefox target launches the Firefox its path, the pinned build in Retest's cache or the system install names, by
  // the route the machine's RETEST_FIREFOX_ROUTE chooses; every page it serves opens in a user context of its own. Its
  // driver loads only for a run with a Firefox target.
  async #planFirefox(app: LoadedApp, target: LoadedFirefoxTarget, instance: number): Promise<LaunchPlan> {
    const route = firefoxRoute(process.env)
    if (!route.ok) return { ok: false, failure: failure('setup_failed', route.message) }
    const findFirefox = this.#options.findFirefox ?? (await import('../browser/firefox/executable.ts')).findFirefoxExecutable
    const found = await findFirefox(target, app.name, process.env)
    if (!found.ok) return found
    const executablePath = found.path
    const headless = this.#options.headless && target.headless
    const key = JSON.stringify(['firefox', executablePath, headless, instance])
    const hidden = this.#options.hiddenVariables === undefined ? {} : { hiddenVariables: this.#options.hiddenVariables }
    const redacting = this.#options.redact === undefined ? {} : { redact: this.#options.redact }
    const streaming = this.#options.redactStream === undefined ? {} : { redactStream: this.#options.redactStream }
    const options = { executablePath, headless, logFile: this.#options.logFile(app.name, target.name, instance), ...hidden, ...redacting, ...streaming }
    const launch = this.#options.launchFirefox ?? (await import('../browser/firefox/launch.ts')).launchFirefox
    const { FirefoxBrowser } = await import('../browser/firefox/browser.ts')
    // Firefox's `moz:buildID`, from `session.new`.
    const build = (browser: OwnedBrowser): string | undefined => (browser instanceof FirefoxBrowser ? browser.buildId : undefined)
    return { ok: true, kind: 'browser', key, options, launch: (given, timeoutMs) => launch({ ...given, route: route.route }, timeoutMs), build, target, engine: 'firefox' }
  }

  // A WebKit target launches the build its path or RETEST_WEBKIT_BUILD names, and nothing else; every page it serves opens
  // in a browser context of its own. The build gets an environment of its own, so no hidden variable can reach it. Its
  // driver loads only for a run with a WebKit target.
  async #planWebKit(app: LoadedApp, target: LoadedWebKitTarget, instance: number): Promise<LaunchPlan> {
    const [{ webKitBuildPath }, { launchWebKit, WebKitBrowser }] = await Promise.all([import('../browser/webkit/build.ts'), import('../browser/webkit/browser.ts')])
    const found = webKitBuildPath(target, process.env)
    if (!found.ok) return found
    const headless = this.#options.headless && target.headless
    const key = JSON.stringify(['webkit', found.path, headless, target.emulate ?? null, instance])
    const redacting = this.#options.redact === undefined ? {} : { redact: this.#options.redact }
    const streaming = this.#options.redactStream === undefined ? {} : { redactStream: this.#options.redactStream }
    const options = { executablePath: found.path, headless, logFile: this.#options.logFile(app.name, target.name, instance), ...redacting, ...streaming }
    const launch = this.#options.launchWebKit ?? launchWebKit
    const launchBuild: LaunchBrowser = (given, timeoutMs) => {
      const redact = given.redact === undefined ? {} : { redact: given.redact }
      const stream = given.redactStream === undefined ? {} : { redactStream: given.redactStream }
      return launch({ buildPath: given.executablePath, buildSource: found.source, logFile: given.logFile, headless: given.headless, ...redact, ...stream }, timeoutMs)
    }
    // WebKit's revision, from its build folder's name.
    const build = (browser: OwnedBrowser): string | undefined => (browser instanceof WebKitBrowser ? browser.build.revision : undefined)
    return { ok: true, kind: 'browser', key, options, launch: launchBuild, build, target, engine: 'webkit' }
  }

  // A browser's launch, begun once for its key by whichever asks first, a warm or a target's setup, and shared by every
  // app target with that key. Once it settles, `#launched` says how it stands now, a loss since included.
  #launchOnce({ key, options, launch }: BrowserPlan): Promise<void> {
    let launching = this.#starting.get(key)
    if (launching === undefined) {
      launching = this.#launch(key, options, launch).then(() => undefined)
      this.#starting.set(key, launching)
    }
    return launching
  }

  // The target's setup: its first launch, which the first test that asks for the target gets.
  async #firstApp(app: LoadedApp, target: LoadedElectronTarget): Promise<AppTarget> {
    const key = JSON.stringify(['electron', app.name, target.name])
    const launched = await this.#launchApp(app, target, key)
    if (!launched.ok) return launched
    this.#spareApps.set(key, launched.value)
    return { ok: true, key, electron: target }
  }

  async #electronApp(app: LoadedApp, target: LoadedElectronTarget, key: string): Promise<Opened<ReadyTarget>> {
    if (this.#closing !== undefined) return { ok: false, failure: this.#options.interruption() ?? failure('setup_failed', 'The Electron app was closed.') }
    const spare = this.#spareApps.get(key)
    this.#spareApps.delete(key)
    const ready = spare?.connected === true ? { ok: true as const, value: spare } : await this.#launchApp(app, target, key)
    if (!ready.ok) return ready
    return { ok: true, value: { browser: ready.value, runtime: ready.value.identity } }
  }

  #launchApp(app: LoadedApp, target: LoadedElectronTarget, key: string): Promise<Opened<ElectronRuntime>> {
    const launching = this.#startApp(app, target, key)
    const settled = (): void => {
      this.#launchingApps.delete(launching)
    }
    this.#launchingApps.add(launching)
    launching.then(settled, settled)
    return launching
  }

  async #startApp(app: LoadedApp, target: LoadedElectronTarget, key: string): Promise<Opened<ElectronRuntime>> {
    const { setup, cleanup } = this.#options.timeouts
    const closed = (): Opened<ElectronRuntime> => ({ ok: false, failure: this.#options.interruption() ?? failure('setup_failed', 'The Electron app was closed.') })
    const launch = (this.#launches.get(key) ?? 0) + 1
    this.#launches.set(key, launch)
    const logFile = this.#options.logFile(app.name, target.name, 0)
    const { executablePath, appPath, args, userDataDir } = target
    const turn = this.#folderTurn(userDataDir)
    const waited = await bounded(turn.ready, setup, this.#options.stopped)
    if (waited.status !== 'done' || this.#closing !== undefined) {
      turn.pass()
      return waited.status === 'timed_out' && userDataDir !== undefined ? { ok: false, failure: failure('setup_failed', busyFolder(app.name, userDataDir, setup)) } : closed()
    }
    const hidden = this.#options.hiddenVariables === undefined ? {} : { hiddenVariables: this.#options.hiddenVariables }
    const redacting = this.#options.redact === undefined ? {} : { redact: this.#options.redact }
    const streaming = this.#options.redactStream === undefined ? {} : { redactStream: this.#options.redactStream }
    const named = userDataDir === undefined ? {} : { userDataDir }
    const windowsFile = join(launchFolder(logFile, app.name, target.name, launch), 'windows.json')
    const options = { executablePath, appPath, args, ...named, windowsFile, logFile, app: app.name, target: target.name, launch, ...hidden, ...redacting, ...streaming }
    const launching = (await this.#electronLauncher())(options, setup)
    this.#trackOutput(launching)
    const launched = await bounded(launching, timerMs(setup + abortGraceMs), this.#options.stopped)
    if (launched.status !== 'done') {
      // A launch given up on may still bring its app up; the folder is handed on only once that app is gone, whether or
      // not quitting it reported a problem.
      const free = launched.status === 'failed'
        ? failedLaunchGone(launched.error)
        : launching.then((started) => this.#closeBrowser(started, cleanup).catch((error: unknown) => this.#cleanupProblems.push(cleanupMessage(error))).then(() => started.gone), (error: unknown) => failedLaunchGone(error))
      this.#releases.push(free.then(turn.pass).catch((error: unknown) => this.#cleanupProblems.push(cleanupMessage(error))))
      const stopped = launched.status === 'stopped' ? this.#options.interruption() : undefined
      return { ok: false, failure: stopped ?? launchFailure(launched, setup, 'The Electron app') }
    }
    const started = launched.value
    this.#runtimeGone.set(started, started.gone)
    // The folder is free once every process of the app is gone, which can be a second after its pipe closed.
    void started.gone.then(turn.pass, (error: unknown) => this.#cleanupProblems.push(cleanupMessage(error)))
    started.onDisconnect((reason) => this.#appLost(started, reason))
    // An app that finished launching while the pool was closing is closed with the rest, never handed out.
    if (this.#closing !== undefined) {
      this.#releases.push(this.#closeBrowser(started, cleanup).catch((error: unknown) => this.#cleanupProblems.push(cleanupMessage(error))))
      return closed()
    }
    this.#apps.add(started)
    this.#announceApp(app, target, started, launch)
    return { ok: true, value: started }
  }

  // An Electron app's launcher: the caller's; the Playwright driver's when RETEST_DRIVER=playwright chose that driver, which
  // loads only then; or Retest's own.
  async #electronLauncher(): Promise<LaunchElectron> {
    if (this.#options.launchElectron !== undefined) return this.#options.launchElectron
    const chosen = this.#options.webDriver
    if (chosen?.ok === true && chosen.driver === 'playwright') return (await import('../driver/playwright/index.ts')).launchElectron
    return launchElectron
  }

  // A launch's turn at the data folder the config named, after every launch before it on the folder has gone; a
  // launch on a temporary folder of its own has it at once. `pass` hands the folder on, once.
  #folderTurn(folder: string | undefined): { ready: Promise<void>; pass: () => void } {
    if (folder === undefined) return { ready: Promise.resolve(), pass: () => undefined }
    const before = this.#folders.get(folder) ?? Promise.resolve()
    const done = Promise.withResolvers<void>()
    // A launch that gives up still waits for the one before it, so the folder is never handed to two apps at once.
    const passed = before.then(() => done.promise)
    this.#folders.set(folder, passed)
    return { ready: before, pass: () => done.resolve() }
  }

  #appLost(started: ElectronRuntime, reason: string): void {
    if (this.#closing !== undefined || started.closeRequested) return
    this.#options.onLost(started, reason)
  }

  // Each launch is told, so every process an Electron target started is in the events; the result lists the target
  // once, by its first launch.
  #announceApp(app: LoadedApp, target: LoadedElectronTarget, started: ElectronRuntime, launch: number): void {
    const { product, version, userAgent, pid, executablePath, electron } = started
    const described: TargetInfo = { name: target.name, electron: { version: electron.version, chromium: electron.chromium } }
    const named = this.#options.named ? { app: app.name, target: described } : {}
    const announced: StartedTarget = { info: { product, version, executablePath, ...named }, userAgent, pid, ...(launch > 1 ? { instance: launch } : {}), engine: 'chromium' }
    if (launch === 1) this.#started.push(announced)
    this.#options.onStarted(announced)
  }

  async #launch(key: string, options: LaunchOptions, launch: LaunchBrowser = this.#options.launch): Promise<Launched> {
    const { setup, cleanup } = this.#options.timeouts
    const launching = launch(options, setup)
    this.#trackOutput(launching)
    const launched = await bounded(launching, timerMs(setup + abortGraceMs), this.#options.stopped)
    if (launched.status !== 'done') {
      if (launched.status !== 'failed') this.#releases.push(launching.then((browser) => this.#closeBrowser(browser, cleanup), (error: unknown) => failedLaunchGone(error)).catch((error: unknown) => this.#cleanupProblems.push(cleanupMessage(error))))
      else if (launched.error instanceof ProcessLaunchError) this.#releases.push(launched.error.gone.catch((error: unknown) => this.#cleanupProblems.push(cleanupMessage(error))))
      const stopped = launched.status === 'stopped' ? this.#options.interruption() : undefined
      const entry: Launched = { kind: 'unavailable', failure: stopped ?? launchFailure(launched, setup, 'The browser') }
      this.#launched.set(key, entry)
      return entry
    }
    const browser = launched.value
    // A browser that finished launching while the pool was closing is closed with the rest, never handed out.
    if (this.#closing !== undefined) {
      this.#releases.push(this.#closeBrowser(browser, cleanup).catch((error: unknown) => this.#cleanupProblems.push(cleanupMessage(error))))
      const entry: Launched = { kind: 'unavailable', failure: this.#options.interruption() ?? failure('setup_failed', 'The browser was closed.') }
      this.#launched.set(key, entry)
      return entry
    }
    const entry: Launched = { kind: 'ready', browser }
    this.#launched.set(key, entry)
    this.#logFiles.set(browser, options.logFile)
    browser.onDisconnect((reason) => this.#lost(key, browser, reason))
    return entry
  }

  #trackOutput(launching: Promise<OwnedBrowser>): void {
    const settled = launching.then((browser) => browser.outputSettled, (error: unknown) => error instanceof ElectronLaunchError || error instanceof ProcessLaunchError ? error.outputSettled : undefined).then(() => undefined)
    void settled.catch(() => undefined)
    this.#outputSettlements.add(settled)
    void launching.then((browser) => void this.#outputOf.set(browser, settled), () => undefined)
  }

  async #closeBrowser(browser: OwnedBrowser, timeoutMs: number): Promise<void> {
    this.whenFree(browser)
    await browser.close(timeoutMs)
    await browser.outputSettled
    if (!this.#runtimeGone.has(browser)) this.#free.get(browser)?.resolve()
  }

  #lost(key: string, browser: OwnedBrowser, reason: string): void {
    if (this.#closing !== undefined || this.#launched.get(key)?.kind !== 'ready') return
    const problem = failure('session_lost', `Not run: the browser was lost earlier in this run. ${reason}`)
    this.#launched.set(key, { kind: 'unavailable', failure: problem, browser })
    this.#options.onLost(browser, reason)
  }

  // The run's result lists each app target once, so only its first browser joins `started`; every browser is told, with
  // the build its driver read about it, never one taken from a pin.
  #announce(app: LoadedApp, plan: BrowserPlan, browser: OwnedBrowser, instance: number): void {
    const { target, build: readBuild } = plan
    const { product, version, userAgent, pid, executablePath } = browser
    const emulation = emulationOf(plan, browser)
    const device = typeof target.emulate === 'string' ? { device: target.emulate } : {}
    const proxy = target.proxy === undefined ? {} : { proxy: recordedProxy(target.proxy) }
    const described: TargetInfo = { name: target.name, ...(emulation === undefined ? {} : { emulation }), ...device, ...proxy }
    const named = this.#options.named ? { app: app.name, target: described } : {}
    const size = this.#sizeOf(app, target)
    const numbered = instance > 0 ? { instance: instance + 1 } : size > 1 ? { instances: size } : {}
    const build = readBuild(browser)
    const started: StartedTarget = { info: { product, version, executablePath, ...named }, userAgent, pid, ...numbered, engine: engineOf(target), ...(build === undefined ? {} : { build }) }
    if (instance === 0) this.#started.push(started)
    this.#options.onStarted(started)
  }

  // Lane D9: a browser launched for one raw test is told as the target's browsers are; it joins `started` only when the
  // target has no other, so the run's result names every target it used once.
  #announceOwn(app: LoadedApp, plan: BrowserPlan, browser: OwnedBrowser, id: string): void {
    const { target, build: readBuild } = plan
    const { product, version, userAgent, pid, executablePath } = browser
    const emulation = emulationOf(plan, browser)
    const device = typeof target.emulate === 'string' ? { device: target.emulate } : {}
    const proxy = target.proxy === undefined ? {} : { proxy: recordedProxy(target.proxy) }
    const described: TargetInfo = { name: target.name, ...(emulation === undefined ? {} : { emulation }), ...device, ...proxy }
    const named = this.#options.named ? { app: app.name, target: described } : {}
    const build = readBuild(browser)
    const started: StartedTarget = { info: { product, version, executablePath, ...named }, userAgent, pid, engine: engineOf(target), ...(build === undefined ? {} : { build }) }
    if (!this.#appTargets.has(JSON.stringify([app.name, target.name, 0])) && this.#ownLaunches.get(id) === 1) this.#started.push(started)
    this.#options.onStarted(started)
  }
}

// Lane D9: each browser launched for one raw test writes a log of its own beside the target's, as logs/browser-raw-1.log.
function ownLogFile(logFile: string, launch: number): string {
  return logFile.replace(/\.log$/, `-raw-${launch}.log`)
}

// The engine a browser target runs on, as the driver that launches it is.
function engineOf(target: WebTarget): WebEngine {
  return target.browser === 'firefox' || target.browser === 'webkit' ? target.browser : 'chromium'
}

// What a target's pages emulate in the browser that serves them: one of Playwright's devices on the Playwright driver,
// and otherwise Retest's own device for that browser's version, or the target's own screen.
function emulationOf({ target, device }: BrowserPlan, browser: OwnedBrowser): Emulation | undefined {
  if (device !== undefined) return device.emulation
  const { emulate } = target
  if (emulate === undefined) return undefined
  if (typeof emulate !== 'string') return emulationFor(emulate, browser.version)
  // The config refuses any other name for Retest's own drivers, and the pool any other before they start.
  if (!isDeviceName(emulate)) throw new Error(`Retest's own drivers have no device named ${JSON.stringify(emulate)}.`)
  return emulationFor(emulate, browser.version)
}

// A target's context settings, with the screen of the Playwright device it names when it gives no screen of its own.
function contextOf({ target, device }: BrowserPlan): LoadedContextSettings | undefined {
  const screen = device?.screen
  if (screen === undefined || target.context?.screen !== undefined) return target.context
  return { ...target.context, screen }
}

/** One of Playwright's devices, as a page on the Playwright driver emulates it, by the name a target gave. */
type NamedDevice = { readonly emulation: Emulation; readonly screen?: { readonly width: number; readonly height: number } }

type DriverModule = typeof import('../driver/playwright/index.ts')

// Lane D5: a device a target names, read from Playwright's table, or a setup failure that names it and the nearest name
// Playwright has.
async function namedDevice(playwright: DriverModule, app: string, target: WebTarget): Promise<{ ok: true; value: NamedDevice } | { ok: false; failure: Failure }> {
  const name = typeof target.emulate === 'string' ? target.emulate : ''
  const device = await playwright.playwrightDevice(name)
  if (device !== undefined) return { ok: true, value: device }
  const near = await playwright.nearestDevice(name)
  const offer = near === undefined ? ' Name one of them, such as "Pixel 7", or describe the screen with an object.' : ` Did you mean ${JSON.stringify(near)}?`
  const message = `The target ${target.name} of the app ${app} emulates ${JSON.stringify(name)}, which is not one of Playwright's devices.${offer}`
  return { ok: false, failure: { class: 'setup_failed', message, details: { app, target: target.name } } }
}

// Lane D5: Chrome's and Edge's channels by Playwright's names; a Chromium, Firefox or WebKit target has none.
function playwrightChannel(target: WebTarget): string | undefined {
  if (target.browser === 'chrome') return target.channel === 'stable' ? 'chrome' : `chrome-${target.channel}`
  if (target.browser === 'edge') return target.channel === 'stable' ? 'msedge' : `msedge-${target.channel}`
  return undefined
}

// The proxy's address and bypass rules as events record them; a user name or password never is.
function recordedProxy({ server, bypass }: LoadedProxy): NonNullable<TargetInfo['proxy']> {
  return { server: withoutCredentials(server), ...(bypass.length === 0 ? {} : { bypass: [...bypass] }) }
}

function launchFailure(launched: Exclude<Bounded<OwnedBrowser>, { status: 'done' }>, setupMs: number, subject: string): Failure {
  if (launched.status === 'failed') {
    const { error } = launched
    return error instanceof LaunchError ? error.failure : failure('setup_failed', `${subject} did not start: ${errorMessage(error)}`)
  }
  return failure('setup_failed', `${subject} did not start within the ${setupMs} ms setup budget.`)
}

function isElectron(target: LoadedTarget): target is LoadedElectronTarget {
  return 'browser' in target && target.browser === 'electron'
}

// A browser's log sits in the run folder's `logs`, and each Electron launch keeps its folder beside them, in
// `electron`, with the windows the app opened.
function launchFolder(logFile: string, app: string, target: string, launch: number): string {
  return join(dirname(dirname(logFile)), 'electron', slug(variantKey({ [app]: target })), String(launch))
}

function busyFolder(app: string, folder: string, setupMs: number): string {
  return `Another test's launch of the Electron app ${app} still held its data folder ${folder} after ${setupMs} ms. The folder holds one running app at a time: run the tests that share it one after another, or give each target a folder of its own.`
}

function failedLaunchGone(error: unknown): Promise<void> {
  return error instanceof ElectronLaunchError || error instanceof ProcessLaunchError ? error.gone : Promise.resolve()
}

function cleanupMessage(error: unknown): string {
  return error instanceof BrowserError ? error.failure.message : errorMessage(error)
}
