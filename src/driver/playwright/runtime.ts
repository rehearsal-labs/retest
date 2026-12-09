import type { NewPageOptions, PageNavigation, PageReading, ProxyOptions, ResolvedGoto, TextQuery, WebEngine, WebRuntime, WebRuntimeIdentity, WebSession } from '../contract.ts'
import type { DriverDeclaration } from '../capabilities.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { NavigationCause, PageFacts } from '../../protocol/page-facts.ts'
import type { LoadState } from '../../protocol/reads.ts'
import type { PlaywrightLaunch } from '../choice.ts'
import type { Browser, BrowserContext, BrowserContextOptions, BrowserServer, BrowserType, Frame, Page, Request, Response } from './library.ts'
import type { ContextEvents } from './page-events.ts'
import type { UnaskedWindows } from './page-events-windows.ts'
import type { RawState, SharedEndpoint } from './raw.ts'
import type { LaunchFolder } from './runtime-folders.ts'
import type { StartFailureExplanation } from './start-failure.ts'
import type { OwnedProcessGroup } from '../../shared/process-ownership.ts'
import type { NavigationState, PageSession } from './session.ts'
import { appendFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { BrowserError } from '../browser-error.ts'
import { closeGraceMs, LaunchError, webRuntimeIdentity } from '../contract.ts'
import { checkEngineProgram, checkExecutable } from './executable.ts'
import { Listeners } from './listeners.ts'
import { originAndPath } from '../../shared/page-url.ts'
import { Deadline } from '../../protocol/deadline.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { titleReadLimit } from '../../protocol/page-facts.ts'
import { isWebUrl } from '../../protocol/url.ts'
import { withoutVariables } from '../../shared/environment.ts'
import { errorCode } from '../../shared/error-code.ts'
import { describeExit } from '../../shared/process-exit.ts'
import { holdLaunch, prepareOwnedLaunch } from '../../shared/process-system.ts'
import { Call } from './call.ts'
import { playwrightCapabilities } from './capabilities.ts'
import { holdChromeSession } from './chrome-capture.ts'
import { closedReason, connectionEnded, connectionRefused, failureFromPlaywright, isTimeout, navigationErrorText, playwrightErrorText } from './errors.ts'
import { loadPlaywright, playwrightVersion, quietPlaywright } from './library.ts'
import { contextRefusal, noteContextOptions } from './runtime-context.ts'
import { firefoxPreferences, firstSaveWaitMs, firstSessionSave } from './runtime-firefox.ts'
import { withoutConsole } from './runtime-console.ts'
import { holdsProfile, launchingInto, makeLaunchFolder, removeAtExit, removeLaunchFolder, removeSingletonFolder, singletonFolder, sweepLaunchFolders } from './runtime-folders.ts'
import { giveFixedFont, needsFixedFont } from './runtime-fonts.ts'
import { rawDialogGraceMs, RawShare } from './raw.ts'
import { keepBrowserOutput } from './runtime-output.ts'
import { watchGroup } from './runtime-watch.ts'
import { readPageText, registerPageReading } from './runtime-page-text.ts'
import { pageTitle } from './page-title.ts'
import { commandLines, explainStartFailure, launchedProgram, readStartAttempt } from './start-failure.ts'
import { gotoSchemeRefusal } from '../../protocol/left-out.ts'

// Browsers and state: launch, contexts, emulation, saved sign-in state, navigation and its reports, and lost
// browsers: the launch and the close, a page in a context of its own with a base address, the screen it emulates and the
// state it starts from (runtime-context.ts), `goto`, reload and the moves through history, the reports of every
// navigation of the main frame with their cause and title, the page's text for host checks, and the signal of a lost
// page or browser.
//
// The browser is started through Playwright's browser server, on the loopback address and a path nobody can guess, and
// Retest connects to it in the same process: Playwright gives the browser's process, which Retest needs to own and end
// its process group, only through the server. The browser gets this process's environment, every hidden variable left
// out, and Chrome's sandbox stays on. Playwright's handlers for Ctrl-C and SIGTERM are off, so Retest's own run ends its
// browsers. No trace, HAR or video is ever started: Playwright records none unless asked. The browser's own output is
// read from the server's process, redacted line by line, into the browser's log.

/** How a page of a browser is opened: what refuses it, what its context is given, and what serves it. page.ts builds it. */
export type PageOpener = {
  /**
   * Why a page cannot open with these options on the Playwright driver, or undefined when it can. `where` is the
   * engine and the browser the page would open in, which a proxy on WebKit on Windows needs to know.
   */
  readonly refusal: (options: NewPageOptions, where: { readonly engine: WebEngine; readonly browser: Browser }) => Failure | undefined
  /** What the driver's parts add to the options of the page's new browser context. */
  readonly contextOptions: (options: NewPageOptions) => BrowserContextOptions
  /** The failure a context the browser would not open says, when it names one of the page's settings. */
  readonly openFailure?: ((error: unknown, options: NewPageOptions, engine: WebEngine) => Failure | undefined) | undefined
  /** The page every part of the driver serves, built once its context and its Playwright page are open. */
  readonly open: (opened: OpenedPage) => WebSession
}

/** A Playwright page in a browser context of its own, as the browser hands it to the page class. */
export type OpenedPage = {
  readonly engine: WebEngine
  readonly page: Page
  readonly context: BrowserContext
  readonly baseUrl: string | undefined
  /** Hears the browser's loss, at once when it is already gone. Returns a function that stops listening. */
  readonly onBrowserLost: (listener: (reason: string) => void) => () => void
  /** Where an error thrown by a listener of the page's goes: a line of the browser's log. */
  readonly onListenerError: (error: unknown) => void
  /** The folder the page's context saves downloads in, when the page was opened with one. */
  readonly downloads?: string | undefined
  /** Adds a line to the browser's log, where a window Retest closed as blocked is recorded. */
  readonly note?: ((line: string) => void) | undefined
  /** What the windows of one Electron app share, the first window's included; a browser's page starts its own. */
  readonly contextEvents?: ContextEvents | undefined
  /** What becomes of a window the page opens with no input of Retest's behind it; absent, a browser's rule. */
  readonly unaskedWindows?: UnaskedWindows | undefined
  /** The proxy the page's browser context goes through, when the page was opened with one. */
  readonly proxy?: ProxyOptions | undefined
  /** The channel the browser was started from, such as `msedge`, when one was named. */
  readonly channel?: string | undefined
  /** How the page's browser stands with raw access, when it was launched for one raw test alone. */
  readonly raw?: RawState | undefined
}

const engineNames: Readonly<Record<WebEngine, string>> = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' }

// What a close keeps back from its whole allowance, after the wait for a Windows job, for the removal of the browser's
// folder and its notes, so the close ends inside what its caller allows.
const folderRemovalMs = 250

// How long a close waits for a Chromium browser (Chromium, Chrome, Edge) to exit once asked, before it ends the group.
// Chromium exits within about 100 ms; Google Chrome on macOS can sit idle for seconds first. A test browser has nothing
// to save by then: Retest writes every file of the run itself. WebKit keeps the rest of the close: it exits within
// about 100 ms, and on macOS its helper processes are outside its group.
const exitGraceMs = 500

/**
 * Starts a browser of `options.engine` on the Playwright driver within `timeoutMs`: the program `executablePath` names,
 * or Playwright's own build of the engine. Every failure is a `LaunchError` that names the problem.
 */
export async function startBrowser(options: PlaywrightLaunch, timeoutMs: number, opener: PageOpener): Promise<WebRuntime> {
  const budget = new Deadline(timeoutMs)
  const named = engineNames[options.engine]
  // The log's folder is made here, so the browser's log, and Retest's own lines in it, are kept wherever it is asked for.
  await mkdir(dirname(options.logFile), { recursive: true }).catch((error: unknown) => {
    throw new LaunchError(`${named} did not start on the Playwright driver: Retest could not make the folder of its log ${options.logFile}: ${errorMessage(error)}`, { cause: error })
  })
  const note = logNote(options.logFile, options.redact)
  // A program the test names is checked before Playwright starts it, so a path with no browser, a folder, or a Firefox
  // that is not Playwright's own build says so at once in Retest's words, where Playwright would wait out its time.
  if (options.executablePath !== undefined) {
    try {
      if (options.engine === 'chromium') await checkExecutable(options.executablePath)
      else await checkEngineProgram(options.engine, options.executablePath)
    } catch (error) {
      note(errorMessage(error))
      throw error
    }
  }
  const library = await loadPlaywright()
  const type: BrowserType = library[options.engine]
  // The folders of browsers a run killed outright left go before this one starts, and Playwright makes
  // this browser's profile and artifacts folders in a folder of this launch's own, which the close removes.
  for (const problem of await sweepLaunchFolders()) note(problem)
  const folder = await makeLaunchFolder().catch((error: unknown) => {
    const message = `${named} did not start on the Playwright driver: Retest could not make the folder for its profile: ${errorMessage(error)}`
    note(message)
    throw new LaunchError(message, { cause: error })
  })
  // Read as soon as the browser runs: the link to it leaves the profile as Chrome starts to close, and goes with the
  // profile when Playwright kills the browser.
  let singleton: string | undefined
  const leaveFolder = async (): Promise<void> => {
    if (singleton !== undefined) for (const problem of await removeSingletonFolder(singleton)) note(problem)
    for (const problem of await removeLaunchFolder(folder)) note(problem)
  }
  let server: BrowserServer
  try {
    await registerPageReading(library)
    // On Windows the runner is put in its job before its first launch, so the browser is born there and Windows ends it
    // with the runner however the runner ends; on macOS and Linux this does nothing.
    prepareOwnedLaunch()
    const launch = {
      headless: options.headless,
      ...(options.executablePath === undefined ? {} : { executablePath: options.executablePath }),
      // Chrome's and Edge's channels as Playwright finds them where each installs.
      ...(options.channel === undefined ? {} : { channel: options.channel }),
      env: browserEnvironment(options.hiddenVariables),
      chromiumSandbox: true,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      host: '127.0.0.1',
      timeout: budget.commandTimeoutMs,
      // Firefox keeps no history, session or field values of its pages in its profile (R1, runtime-firefox.ts).
      ...(options.engine === 'firefox' ? { firefoxUserPrefs: { ...firefoxPreferences } } : {}),
    }
    server = await launchingInto(folder, () => withoutConsole(() => type.launchServer(launch)))
    // A program that exits without Retest's close, which removes the folder, still leaves none of it.
    removeAtExit(folder)
    singleton = await singletonFolder(folder)
  } catch (error) {
    const explained = options.engine === 'chromium' && !isTimeout(error) ? await explainLaunch(error, options.executablePath) : undefined
    const message = launchFailure(named, error, timeoutMs, options, explained)
    note(message)
    await leaveFolder()
    // The commands go last, each on a line of its own, so nothing after them breaks one when it is copied.
    throw new LaunchError(`${message}${commandLines(explained)}`, { cause: error })
  }
  // The folder is Playwright's only because it reads the temporary folder through `os.tmpdir()` as it launches: a
  // Playwright that stops doing so leaves this folder empty and its profile where nothing sweeps it, and the log says so.
  if (!(await holdsProfile(folder))) note(`Playwright made no profile in Retest's folder for this browser, ${folder.path}, so a run killed outright could leave the browser's profile in the temporary folder, where the next launch does not remove it.`)
  const child = server.process()
  keepBrowserOutput([child.stdout, child.stderr], logLine(options.logFile), options.redact)
  const pid = child.pid
  if (pid === undefined) {
    await server.kill().catch(() => undefined)
    await leaveFolder()
    throw new LaunchError(`${named} did not start on the Playwright driver: it has no process.`)
  }
  // The browser is held as every launch of Retest's is: on Windows in a job of its own, which the run's end reads for
  // what it left, and on macOS and Linux by its process group. A launch that cannot be held fails, as Retest's own do.
  const held = holdLaunch(child)
  const problems = held.capture()
  if (problems.length > 0) {
    await server.kill().catch(() => undefined)
    await leaveFolder()
    const message = `${named} did not start on the Playwright driver: Retest could not record the browser's processes. ${problems.join(' ')}`
    note(message)
    throw new LaunchError(message)
  }
  // Should Retest be killed outright, the watcher ends the browser it can no longer end (runtime-watch.ts); it stops as
  // soon as the browser has ended by any other way.
  const watcher = watchGroup(pid)
  child.once('exit', () => watcher.stop())
  if (child.exitCode !== null || child.signalCode !== null) watcher.stop()
  try {
    const browser = await type.connect(server.wsEndpoint(), { timeout: budget.commandTimeoutMs })
    const reading = await readBrowser(browser, options.engine, budget)
    // The page that reading opened and closed set off Firefox's first session save; every later one waits out the run.
    if (options.engine === 'firefox' && !(await firstSessionSave(child.spawnargs, Math.min(firstSaveWaitMs, budget.remainingMs)))) {
      note(`Firefox's session store made no first save within ${firstSaveWaitMs} ms of the launch, so a later save could write the addresses of pages a test closed into its profile.`)
    }
    // A channel's program, and Chromium's, which may be its headless shell, are the ones Playwright found and started.
    const started = options.channel !== undefined || options.engine === 'chromium'
    const executablePath = options.executablePath ?? (started ? child.spawnfile : type.executablePath())
    note(`Retest started ${reading.product} ${reading.version} on the Playwright driver, Playwright ${playwrightVersion}, as process ${pid}.`)
    return new PlaywrightBrowser({ engine: options.engine, server, browser, pid, held, executablePath, note, opener, folder, singleton, ...reading, ...(options.shareable === true ? { shareWith: type } : {}), channel: options.channel })
  } catch (error) {
    await server.kill().catch(() => undefined)
    await leaveFolder()
    const message = launchFailure(named, error, timeoutMs, { channel: options.channel })
    note(message)
    throw new LaunchError(message, { cause: error })
  }
}

type BrowserReading = { readonly product: string; readonly version: string; readonly userAgent: string; readonly build: string | undefined }

type BrowserParts = BrowserReading & {
  readonly engine: WebEngine
  readonly server: BrowserServer
  readonly browser: Browser
  readonly pid: number
  /** The browser's processes as Retest holds them: on Windows its launch's job, with every process the browser started. */
  readonly held: OwnedProcessGroup
  readonly executablePath: string
  readonly note: (line: string) => void
  readonly opener: PageOpener
  /** The folder Playwright made the browser's profile and artifacts folders in, which the close removes. */
  readonly folder: LaunchFolder
  /** The folder of a Chromium browser's socket in the temporary folder, which the close removes (runtime-folders.ts). */
  readonly singleton: string | undefined
  /** The browser was launched for one raw test alone, and shares itself through this type's `connect`. */
  readonly shareWith?: BrowserType
  /** The channel the browser was started from, when one was named. */
  readonly channel?: string | undefined
}

/**
 * A browser the Playwright driver started, with its own process group. It tells of its loss once, to every listener,
 * even one that arrives after it: its process ending, or its connection closing. Closing it ends its process group.
 */
export class PlaywrightBrowser implements WebRuntime {
  readonly product: string
  readonly version: string
  readonly userAgent: string
  readonly pid: number
  readonly executablePath: string
  /** The source revision a Chromium browser reported, when it reported one; Firefox and WebKit report none. */
  readonly build: string | undefined
  readonly gone: Promise<void>
  readonly #engine: WebEngine
  readonly #server: BrowserServer
  readonly #browser: Browser
  readonly #note: (line: string) => void
  readonly #opener: PageOpener
  readonly #folder: LaunchFolder
  readonly #singleton: string | undefined
  readonly #held: OwnedProcessGroup
  readonly #channel: string | undefined
  readonly #losses: Listeners<string>
  #lostReason: string | undefined
  #closeRequested = false
  #closing: Promise<void> | undefined
  // How this browser stands with raw access, and its share, when it was launched for one raw test alone.
  readonly #raw: { readonly state: RawState; readonly share: RawShare } | undefined
  /** Shares the browser with its raw test's process (raw.ts); present only on a browser launched to be shared. */
  readonly shareRaw: ((timeoutMs: number) => Promise<SharedEndpoint>) | undefined

  constructor(parts: BrowserParts) {
    this.product = parts.product
    this.version = parts.version
    this.userAgent = parts.userAgent
    this.pid = parts.pid
    this.executablePath = parts.executablePath
    this.build = parts.build
    this.#engine = parts.engine
    this.#server = parts.server
    this.#browser = parts.browser
    this.#note = parts.note
    this.#opener = parts.opener
    this.#folder = parts.folder
    this.#singleton = parts.singleton
    this.#held = parts.held
    this.#channel = startedChannel(parts.engine, parts.channel, parts.executablePath)
    this.#losses = new Listeners((error) => this.#note(`A listener of the browser's loss failed: ${errorMessage(error)}`))
    const state: RawState | undefined = parts.shareWith === undefined ? undefined : { shared: false, graceMs: rawDialogGraceMs, note: parts.note }
    this.#raw = state === undefined || parts.shareWith === undefined ? undefined : { state, share: new RawShare({ browser: parts.browser, type: parts.shareWith, engine: parts.engine, state }) }
    const raw = this.#raw
    this.shareRaw = raw === undefined ? undefined : (timeoutMs) => raw.share.share(timeoutMs)
    const exited = Promise.withResolvers<void>()
    const child = parts.server.process()
    child.once('exit', (code, signal) => {
      this.#lost(`the browser process ended with ${describeExit({ code, signal })}`)
      exited.resolve()
    })
    if (child.exitCode !== null || child.signalCode !== null) {
      this.#lost('the browser process ended')
      exited.resolve()
    }
    parts.browser.on('disconnected', () => this.#lost('the browser disconnected'))
    // Gone once the process has ended and, after it, the rest of its group, which the close ends too.
    this.gone = exited.promise.then(() => groupEnded(this.pid, closeGraceMs)).then(() => undefined)
  }

  get identity(): WebRuntimeIdentity {
    return webRuntimeIdentity(this, this.#engine)
  }

  /** What the Playwright driver declares on this browser's engine. */
  get capabilities(): DriverDeclaration {
    return playwrightCapabilities(this.#engine)
  }

  get connected(): boolean {
    return this.#lostReason === undefined
  }

  onDisconnect(listener: (reason: string) => void): () => void {
    const reason = this.#lostReason
    if (reason === undefined) return this.#losses.add(listener)
    listener(reason)
    return () => undefined
  }

  /** Opens a page in a new browser context of its own within `timeoutMs`. */
  async newPage(options: NewPageOptions, timeoutMs: number): Promise<WebSession> {
    const lost = this.#lostReason
    if (lost !== undefined) throw new BrowserError({ class: 'session_lost', message: `Could not open a page, because the browser is gone: ${lost}.` })
    const refused = this.#opener.refusal(options, { engine: this.#engine, browser: this.#browser })
    if (refused !== undefined) throw new BrowserError(refused)
    const call = new Call({ timeoutMs })
    // A test with raw access reaches its app by path through `page.raw()`, as a Playwright test does from its base URL.
    const base = this.#raw === undefined || options.baseUrl === undefined ? {} : { baseURL: options.baseUrl }
    const opening = this.#openContext({ ...this.#opener.contextOptions(options), ...base })
    let opened: { readonly context: BrowserContext; readonly page: Page }
    try {
      opened = await call.within(opening)
    } catch (error) {
      // A context that opens after the wait gave up is closed, so nothing of it stays.
      opening.then(({ context }) => context.close(), () => undefined).catch(() => undefined)
      const gone = this.#lostReason ?? closedReason(error)
      if (gone !== undefined) throw new BrowserError({ class: 'session_lost', message: `Could not open a page, because the browser is gone: ${gone}.` }, { cause: error })
      if (isTimeout(error)) throw new BrowserError({ class: 'setup_failed', message: `Opening a new page took longer than ${timeoutMs} ms.` }, { cause: error })
      const named = this.#opener.openFailure?.(error, options, this.#engine)
      if (named !== undefined) throw new BrowserError(named, { cause: error })
      throw new BrowserError({ class: 'setup_failed', message: `Could not open a page: ${playwrightErrorText(error)}` }, { cause: error })
    }
    const { context, page } = opened
    const onListenerError = (error: unknown): void => this.#note(`A listener of a page failed: ${errorMessage(error)}`)
    return this.#opener.open({ engine: this.#engine, page, context, baseUrl: options.baseUrl, onBrowserLost: (listener) => this.onDisconnect(listener), onListenerError, downloads: options.downloads, note: (line) => this.#note(line), proxy: options.proxy, raw: this.#raw?.state, channel: this.#channel })
  }

  /**
   * Closes the browser and ends its process group: Playwright's own close first, which ends the browser and removes its
   * profile, given `exitGraceMs` at most on Chromium, then every process left in the group. Firefox is ended at once
   * instead of asked to quit: as it quits it writes its session, the addresses of the pages it was closing among it on
   * Linux and Windows, into its profile (R1, runtime-firefox.ts), and a test browser has nothing to save. Waits up to
   * `closeGraceMs` for the group to go, however small the budget is, and on Windows what is left of both for the
   * processes the browser started, before its folder is removed. A second call waits for the first.
   */
  close(timeoutMs: number): Promise<void> {
    this.#closing ??= this.#close(timeoutMs)
    return this.#closing
  }

  async #close(timeoutMs: number): Promise<void> {
    // A browser already lost can leave processes behind that hold its output open, and Playwright's server then waits for
    // the program's end, all of the close's budget; so they end first.
    const lost = this.#lostReason !== undefined
    this.#closeRequested = true
    if (lost) await this.#endProcesses()
    const budget = new Deadline(timeoutMs)
    // What a close may take in all: its budget and the grace it waits beyond it for the group, which every caller allows.
    // The wait for a Windows job ends a little before, so the folder's removal and the close's notes fit inside it too.
    const whole = new Deadline(timeoutMs + closeGraceMs - folderRemovalMs)
    // Retest's own connection to a shared browser ends first, and the folder its socket lay in goes.
    if (this.#raw !== undefined) await settledWithin(this.#raw.share.close(), budget.remainingMs)
    const graceful = this.#engine !== 'firefox'
    if (graceful) await settledWithin(this.#browser.close(), budget.remainingMs)
    const exitMs = this.#engine === 'chromium' ? Math.min(budget.remainingMs, exitGraceMs) : budget.remainingMs
    const closed = graceful ? await settledWithin(this.#server.close(), exitMs) : 'ended'
    if (closed === 'timed_out') this.#note(`Retest ended the browser ${exitMs} ms after asking it to close. It ends every browser that has not exited by then.`)
    await this.#endProcesses()
    if (closed !== 'done') await settledWithin(this.#server.kill(), closeGraceMs)
    const ended = await groupEnded(this.pid, closeGraceMs)
    if (ended && this.#singleton !== undefined) for (const problem of await removeSingletonFolder(this.#singleton)) this.#note(problem)
    // The browser's profile and artifacts folders go once nothing of it can write there.
    if (ended && (await this.#jobEmptied(whole.remainingMs))) for (const problem of await removeLaunchFolder(this.#folder)) this.#note(problem)
    this.#lost('Retest closed the browser')
    this.#note(ended ? 'Retest closed the browser.' : `Retest closed the browser, and its process group ${this.pid} was still there ${closeGraceMs} ms later.`)
    if (!ended) throw new BrowserError({ class: 'cleanup_failed', message: `The browser's process group ${this.pid} was still there ${closeGraceMs} ms after Retest ended it.` })
  }

  // Ends whatever is left of the browser's processes as one: its process group on macOS and Linux, and on Windows its
  // launch's job, which holds every process the browser started. The job is ended with a time of its own, never only
  // what is left of the close: nothing else ends a process that outlived the browser, and a close that spent its budget
  // waiting on the browser once ended none, so the run reported its end while they ran.
  async #endProcesses(): Promise<void> {
    endGroup(this.pid)
    if (!this.#held.heldByJob) return
    const report = await this.#held.signalReportAsync('SIGKILL', new Deadline(closeGraceMs))
    for (const problem of [...report.problems, ...report.identityRefusals]) this.#note(problem)
  }

  // On Windows the browser's own process can end before the processes it started, its GPU, network and page processes,
  // which hold files in its profile a while longer, so a removal of the folder then fails. They are in the launch's job,
  // which `#endProcesses` ended whole, and which is read until it holds nothing, as the process group is on macOS and
  // Linux. A job still holding something at the end of the wait leaves the folder to be removed as Retest exits; the
  // close itself stands.
  async #jobEmptied(waitMs: number): Promise<boolean> {
    if (!this.#held.heldByJob) return true
    const deadline = new Deadline(waitMs)
    while (await this.#held.remainsAsync(deadline)) {
      if (deadline.expired) {
        this.#note(`The processes the browser started were still there ${waitMs} ms after Retest ended them, so its folder ${this.#folder.path} is removed as Retest exits.`)
        return false
      }
      await sleep(20)
    }
    return true
  }

  async #openContext(options: BrowserContextOptions): Promise<{ readonly context: BrowserContext; readonly page: Page }> {
    const context = await this.#browser.newContext(options)
    noteContextOptions(context, options)
    try {
      // On macOS a Chromium page sets monospace in Menlo, as a person's Chrome does (runtime-fonts.ts): the first page
      // before the test's first command, and every page it opens as that page appears.
      const fixed = needsFixedFont(this.#engine)
      const given = new WeakMap<Page, Promise<void>>()
      const give = (page: Page): Promise<void> => {
        const giving = given.get(page) ?? giveFixedFont(context, page)
        given.set(page, giving)
        return giving
      }
      if (fixed) context.on('page', (opened) => void give(opened).catch((error: unknown) => this.#note(`Retest could not set the fixed font of a page the page opened: ${playwrightErrorText(error)}`)))
      // Every Chromium page is given its session to Chrome as it appears, before it opens any document (chrome-capture.ts).
      const chromium = this.#engine === 'chromium'
      const hold = (opened: Page): Promise<void> => holdChromeSession(context, opened).then(
        () => undefined,
        (error: unknown) => this.#note(`Retest could not attach to a page for its picture while it opens a document: ${playwrightErrorText(error)}`),
      )
      if (chromium) context.on('page', (opened) => void hold(opened))
      const page = await context.newPage()
      if (fixed) await give(page)
      if (chromium) await hold(page)
      return { context, page }
    } catch (error) {
      await context.close().catch(() => undefined)
      throw error
    }
  }

  #lost(reason: string): void {
    if (this.#lostReason !== undefined) return
    this.#lostReason = this.#closeRequested ? 'Retest closed the browser' : reason
    if (!this.#closeRequested) this.#note(`Retest lost the browser: ${reason}.`)
    this.#losses.emit(this.#lostReason)
  }
}

/**
 * Why a page cannot open with these options on `engine` for its runtime settings, or undefined when it can: a screen
 * the engine cannot emulate, or a saved state that cannot be restored as it is.
 */
export function runtimeRefusal(options: NewPageOptions, engine: WebEngine): Failure | undefined {
  return contextRefusal(options, engine)
}

export { captureState, contextOptionsFor } from './runtime-context.ts'

/**
 * The environment a browser starts with: this process's, every variable `hidden` names left out, and Playwright's own
 * debug switches taken out.
 *
 * @example browserEnvironment(['RETEST_PASSWORD'], { PATH: '/usr/bin', RETEST_PASSWORD: 'x' }) // { PATH: '/usr/bin' }
 */
export function browserEnvironment(hidden: readonly string[] | undefined, environment: Readonly<Record<string, string | undefined>> = process.env): Record<string, string | undefined> {
  const kept = withoutVariables(environment, hidden)
  quietPlaywright(kept)
  return kept
}

async function readBrowser(browser: Browser, engine: WebEngine, budget: Deadline): Promise<BrowserReading> {
  const version = browser.version()
  if (engine === 'chromium') {
    const session = await browser.newBrowserCDPSession()
    try {
      const reported = await session.send('Browser.getVersion', undefined, { timeout: budget.commandTimeoutMs })
      const slash = reported.product.indexOf('/')
      const product = slash === -1 ? reported.product : reported.product.slice(0, slash)
      return { product, version, userAgent: reported.userAgent, build: reported.revision === '' ? undefined : reported.revision }
    } finally {
      await session.detach().catch(() => undefined)
    }
  }
  // Firefox and WebKit say their user agent only to a page, so one is opened in a context of its own and closed.
  const context = await browser.newContext()
  try {
    const page = await context.newPage()
    const userAgent: unknown = await page.evaluate('navigator.userAgent')
    if (typeof userAgent !== 'string') throw new Error('The browser gave no user agent')
    return { product: engineNames[engine], version, userAgent, build: undefined }
  } finally {
    await context.close().catch(() => undefined)
  }
}

// The line Playwright's launch log keeps for a program that ended before it answered as a browser, in the words of
// release 1.65.1: `<process did exit: exitCode=9, signal=null>`.
const processExit = /<process did exit: exitCode=(-?\d+|null), signal=(\w+|null)>/

// A browser that is not installed says how to install it, with retest install, which runs the installer of
// the Playwright release the driver runs, since each release starts the builds of its own. A program named by its path
// that ended before it answered as a browser is named.
function launchFailure(named: string, error: unknown, timeoutMs: number, launch: { readonly channel?: string | undefined; readonly executablePath?: string | undefined; readonly headless?: boolean }, explained?: StartFailureExplanation): string {
  if (isTimeout(error)) return `${named} did not start on the Playwright driver within ${timeoutMs} ms.`
  if (explained !== undefined) return `${named} did not start on the Playwright driver: ${explained.text}`
  const exited = launch.executablePath === undefined ? null : processExit.exec(error instanceof Error ? error.message : String(error))
  if (exited !== null) {
    const how = exited[1] === 'null' ? `on the signal ${exited[2] ?? 'it was sent'}` : `with code ${exited[1] ?? 'none'}`
    return `${named} did not start on the Playwright driver: ${launch.executablePath} exited ${how} before it answered as a browser. Pass the path to a ${named} executable.`
  }
  const missing = /Executable doesn't exist|distribution '[^']+' is not found/.test(playwrightErrorText(error))
  // Playwright ends a missing channel's first line with its own "Failed to launch browser", which the advice replaces.
  const said = missing ? playwrightErrorText(error).replace(/\s*Failed to launch browser\.?$/, '') : playwrightErrorText(error)
  const install = missing ? ` ${installAdvice(named, launch.channel, process.env['PLAYWRIGHT_BROWSERS_PATH'], launch.headless)}` : ''
  return `${named} did not start on the Playwright driver: ${said}${said.endsWith('.') ? '' : '.'}${install}`
}

// Chrome's own words for why it stopped, which Playwright's launch error carries among the browser's output, and the
// program it started, so the advice names the file an AppArmor profile must name (start-failure.ts).
async function explainLaunch(error: unknown, executablePath: string | undefined): Promise<StartFailureExplanation | undefined> {
  const text = error instanceof Error ? error.message : String(error)
  const program = executablePath ?? launchedProgram(text)
  return program === undefined ? undefined : explainStartFailure(text, await readStartAttempt(program))
}

/**
 * The channel a browser counts as: the one it was started from, or `msedge` for Edge started by its path.
 *
 * @example startedChannel('chromium', undefined, '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge') // 'msedge'
 */
export function startedChannel(engine: WebEngine, channel: string | undefined, executablePath: string): string | undefined {
  return channel ?? (engine === 'chromium' && /edge/i.test(basename(executablePath)) ? 'msedge' : undefined)
}

/**
 * What to run to install a browser the Playwright driver starts: `retest install`, which runs Playwright's installer, for
 * Playwright's own build of an engine and for the stable releases of Chrome and Edge. Their other channels come from
 * Google's and Microsoft's own downloads. A folder `PLAYWRIGHT_BROWSERS_PATH` names, other than 0, is where Retest
 * looked for Playwright's own build. A run with `--headed` or `headless: false` needs the full Chromium, which `install --headed` installs.
 *
 * @example installAdvice('Firefox', undefined) // 'Install it with npx retest install firefox.'
 */
export function installAdvice(named: string, channel: string | undefined, browsersPath?: string, headless: boolean = true): string {
  const looked = browsersPath === undefined || ['', '0'].includes(browsersPath) ? '' : `; Retest looked in ${browsersPath}, the folder PLAYWRIGHT_BROWSERS_PATH names`
  if (channel === undefined && !headless && named === 'Chromium') return `A run with --headed or headless: false needs the full Chromium. Install it with npx retest install --headed chromium${looked}.`
  if (channel === undefined) return `Install it with npx retest install ${named.toLowerCase()}${looked}.`
  if (channel === 'chrome' || channel === 'msedge') return `Install it with npx retest install ${channel}.`
  return `Install it from ${channel.startsWith('msedge') ? "Microsoft's" : "Google's"} own download page; retest install installs the stable release of Chrome and Edge alone.`
}

// Retest's own lines in the browser's log, each marked [retest], beside the browser's own output (runtime-output.ts). A
// line that cannot be written is dropped: the log is evidence, not the run.
function logNote(logFile: string, redact: ((text: string) => string) | undefined): (line: string) => void {
  const write = logLine(logFile)
  return (line) => write(`[retest] ${redact === undefined ? line : redact(line)}`)
}

function logLine(logFile: string): (line: string) => void {
  return (line) => {
    try {
      appendFileSync(logFile, `${line}\n`)
    } catch {
      // The run goes on without the line.
    }
  }
}

/**
 * Whether any process of a browser's group is still there. On Windows, which has no process groups, the browser's own
 * process. macOS answers EPERM for a group whose last processes have ended and are not yet reaped.
 */
export function groupAlive(pid: number): boolean {
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 0)
    return true
  } catch (error) {
    return errorCode(error) === 'EPERM'
  }
}

/** Ends every process of a browser's group at once, as a crash would; on Windows, the browser's own process. */
export function endGroup(pid: number): void {
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL')
  } catch {
    // Nothing of the group is left.
  }
}

/** Waits up to `waitMs` for a browser's process group to go, and says whether it went. */
async function groupEnded(pid: number, waitMs: number): Promise<boolean> {
  const end = performance.now() + waitMs
  while (groupAlive(pid)) {
    if (performance.now() >= end) return false
    await sleep(20)
  }
  return true
}

// How a promise ended within `waitMs`: done, failed, or still going. A failure after that is dropped.
async function settledWithin(work: Promise<unknown>, waitMs: number): Promise<'done' | 'failed' | 'timed_out'> {
  work.catch(() => undefined)
  let timer: NodeJS.Timeout | undefined
  const timedOut = new Promise<'timed_out'>((resolve) => {
    timer = setTimeout(() => resolve('timed_out'), Math.max(0, waitMs))
  })
  try {
    return await Promise.race([work.then(() => 'done' as const, () => 'failed' as const), timedOut])
  } finally {
    clearTimeout(timer)
  }
}

// What started a navigation of the main frame, and the token of the command whose input or goto started it.
type NavigationStart = { readonly cause: NavigationCause; readonly commandToken?: number }

// A command at work in the page, by the token its caller gave it; a goto's has claimed the request it made, and keeps
// the latest request of its navigation, a server's redirects followed.
type Working = { readonly commandToken: number | undefined; claimed: boolean; request?: PendingRequest }

// A navigation request of the main frame: what started it, the goto, reload or move through history it is the
// navigation of, whether an answer came, whether the browser finished or gave it up, and whether its document committed.
type PendingRequest = { readonly url: string; start: NavigationStart; readonly work: Working | undefined; answered: boolean; ended: boolean; committed: boolean; status?: number }

// A navigation the guard heard the page begin during a command's input, which Playwright has not told of yet.
type Begun = { readonly url: string; readonly start: NavigationStart; readonly until: number }

// How long a navigation the guard heard begin counts as on its way with no request told: the browser tells of its
// request within moments, so this bounds only a navigation the page dropped after the guard heard it.
const begunWaitMs = 2000

// The title of the latest new document, until it settles.
type PendingTitle = { readonly commit: number; settled: boolean; readonly settle: (title: string | undefined) => void; readonly timer: NodeJS.Timeout }

// A title settles at the document's DOMContentLoaded, or at the latest this long after its commit.
const titleWaitMs = 1000
// How long a title read may take before the title counts as none.
const titleReadMs = 1000

/**
 * Follows the main frame of a page through Playwright's events, and tells each of its navigations as it commits: a new
 * document, or a move to a new path within the document; a move to a new fragment is no navigation. Playwright does not
 * say which a commit is, so a commit whose address a navigation request of the frame asked for is a new document, as is
 * one that changes the origin, and any other is a move within the document. What started a navigation is read from its
 * request: the request a `goto`, reload or move through history made first is that command's, a request made while an
 * action's input was being delivered is that action's, and any other, a server's redirect excepted, which keeps the
 * cause of the request it redirects, is the page's own.
 */
export class NavigationTracker implements NavigationState {
  readonly #page: Page
  readonly #navigations: Listeners<PageNavigation>
  readonly #addresses: Listeners<string>
  readonly #openingWork: Working[] = []
  readonly #deliveringWork: Working[] = []
  readonly #requests = new Map<Request, PendingRequest>()
  readonly #stops: (() => void)[] = []
  #url: URL | undefined
  #latestRequest: PendingRequest | undefined
  #latestOpened: Working | undefined
  #begun: Begun | undefined
  #commits = 0
  #title: PendingTitle | undefined

  constructor(page: Page, onListenerError: (error: unknown) => void) {
    this.#page = page
    this.#navigations = new Listeners(onListenerError)
    this.#addresses = new Listeners(onListenerError)
    this.#url = URL.parse(page.url()) ?? undefined
    const requested = (request: Request): void => this.#requested(request)
    const ended = (request: Request): void => {
      const pending = this.#requests.get(request)
      if (pending !== undefined) pending.ended = true
    }
    const answered = (response: Response): void => {
      const pending = this.#requests.get(response.request())
      if (pending === undefined) return
      pending.answered = true
      // The status of the answer the document comes from, which its navigation's event records.
      pending.status = response.status()
    }
    const navigated = (frame: Frame): void => this.#committed(frame)
    const loaded = (): void => void this.#readTitleWhenSettled(this.#title)
    page.on('request', requested)
    page.on('response', answered)
    page.on('requestfinished', ended)
    page.on('requestfailed', ended)
    page.on('framenavigated', navigated)
    page.on('domcontentloaded', loaded)
    this.#stops.push(
      () => page.off('request', requested),
      () => page.off('response', answered),
      () => page.off('requestfinished', ended),
      () => page.off('requestfailed', ended),
      () => page.off('framenavigated', navigated),
      () => page.off('domcontentloaded', loaded),
    )
  }

  get url(): string | undefined {
    return this.#url === undefined ? undefined : originAndPath(this.#url)
  }

  get commits(): number {
    return this.#commits
  }

  opening(): string | undefined {
    for (const pending of this.#requests.values()) if (!pending.ended) return pending.url
    const begun = this.#begun
    return begun !== undefined && performance.now() < begun.until ? begun.url : undefined
  }

  begunBy(commandToken: number | undefined, url: string): void {
    const start: NavigationStart = commandToken === undefined ? { cause: 'action' } : { cause: 'action', commandToken }
    const wanted = withoutFragment(URL.parse(url))
    // A request Playwright told of before the guard was read is the command's too, unless a goto or the command's own
    // input already claimed it.
    const told = [...this.#requests.values()].reverse().find((pending) => !pending.committed && withoutFragment(URL.parse(pending.url)) === wanted)
    if (told !== undefined) {
      if (told.start.cause === 'page') told.start = start
      return
    }
    this.#begun = { url, start, until: performance.now() + begunWaitMs }
  }

  stayed(): void {
    this.#begun = undefined
  }

  opened<T>(commandToken: number | undefined, work: () => Promise<T>): Promise<T> {
    const entry: Working = { commandToken, claimed: false }
    this.#latestOpened = entry
    return during(this.#openingWork, entry, work)
  }

  givenUp(): string | undefined {
    const request = this.#latestOpened?.request
    // A request a later navigation of the frame replaced was not given up: another navigation took its place.
    if (request === undefined || !request.answered || request.committed || request !== this.#latestRequest) return undefined
    const address = URL.parse(request.url)
    return address === null ? request.url : originAndPath(address)
  }

  delivering<T>(commandToken: number | undefined, work: () => Promise<T>): Promise<T> {
    return during(this.#deliveringWork, { commandToken, claimed: false }, work)
  }

  async settleTitles(deadline: Deadline): Promise<void> {
    const pending = this.#title
    if (pending === undefined || pending.settled) return
    // The document is about to be replaced: its title is no longer one the page can be trusted to give.
    if (this.opening() !== undefined) return pending.settle(undefined)
    await this.#readTitleInto(pending, Math.min(titleReadMs, deadline.remainingMs))
  }

  onNavigation(listener: (navigation: PageNavigation) => void): () => void {
    return this.#navigations.add(listener)
  }

  /** Hears the main frame's whole address each time it changes, a new query or fragment alone included. */
  onAddress(listener: (address: string) => void): () => void {
    return this.#addresses.add(listener)
  }

  /** Stops following the page, and settles a title still waiting as none. */
  stop(): void {
    for (const stop of this.#stops.splice(0)) stop()
    this.#title?.settle(undefined)
  }

  #requested(request: Request): void {
    if (!request.isNavigationRequest() || !isMainFrame(request)) return
    const from = request.redirectedFrom()
    const redirected = from === null ? undefined : this.#requests.get(from)
    const claimed = redirected === undefined ? this.#claim() : undefined
    const work = redirected?.work ?? claimed?.work
    const start = redirected?.start ?? claimed?.start ?? this.#deliveredOrBegun(request.url())
    const pending: PendingRequest = { url: request.url(), start, work, answered: false, ended: false, committed: false }
    if (work !== undefined) work.request = pending
    this.#requests.set(request, pending)
    this.#latestRequest = pending
  }

  // The goto, reload or move through history at work, for the first navigation request it makes; none after that.
  #claim(): { readonly start: NavigationStart; readonly work: Working } | undefined {
    const opening = this.#openingWork.at(-1)
    if (opening === undefined || opening.claimed) return undefined
    opening.claimed = true
    return { start: startOf('goto', opening), work: opening }
  }

  // A request no goto made, and none of a command's input being delivered: the command's whose input the guard heard
  // begin it, or the page's own.
  #deliveredOrBegun(url: string): NavigationStart {
    const begun = this.#begun
    if (this.#deliveringWork.length > 0 || begun === undefined || withoutFragment(URL.parse(url)) !== withoutFragment(URL.parse(begun.url))) return this.#delivered()
    this.#begun = undefined
    return begun.start
  }

  // A request no goto made: the action's whose input is being delivered, or the page's own.
  #delivered(): NavigationStart {
    const delivering = this.#deliveringWork.at(-1)
    return delivering === undefined ? { cause: 'page' } : startOf('action', delivering)
  }

  #committed(frame: Frame): void {
    if (frame.parentFrame() !== null) return
    const url = URL.parse(frame.url())
    if (url === null) return
    // Whatever the guard heard begin either committed now or was replaced by what did.
    this.#begun = undefined
    const previous = this.#url
    const request = this.#requestFor(url)
    if (request !== undefined) request.committed = true
    this.#url = url
    this.#commits += 1
    // The whole address, each time it changes, a new query or fragment alone included.
    if (previous?.href !== url.href) this.#addresses.emit(url.href)
    if (request !== undefined || previous === undefined || previous.origin !== url.origin) {
      this.#forgetUpTo(request)
      this.#title?.settle(undefined)
      const start = request?.start ?? this.#unannounced()
      const status = request?.status === undefined ? {} : { status: request.status }
      this.#navigations.emit({ url: originAndPath(url), title: this.#newTitle(), document: 'new', ...start, ...status })
      return
    }
    if (originAndPath(previous) === originAndPath(url)) return
    this.#navigations.emit({ url: originAndPath(url), title: this.#currentTitle(), document: 'same', ...this.#withinDocument() })
  }

  // The navigation request whose address the frame committed, the latest first; an error page or a blank one that the
  // frame commits in place of the address it asked for is the latest request's.
  #requestFor(url: URL): PendingRequest | undefined {
    const committed = withoutFragment(url)
    const requests = [...this.#requests.values()].reverse()
    return requests.find((pending) => withoutFragment(URL.parse(pending.url)) === committed) ?? (isWebUrl(url) ? undefined : requests[0])
  }

  // A commit ends its own request and every request of the frame made before it. A request made after it is the next
  // document's, which Firefox and WebKit can tell before they tell this commit, as for a page that leaves as it parses.
  #forgetUpTo(committed: PendingRequest | undefined): void {
    if (committed === undefined) return
    for (const [request, pending] of this.#requests) {
      this.#requests.delete(request)
      if (pending === committed) return
    }
  }

  #unannounced(): NavigationStart {
    const opening = this.#openingWork.at(-1)
    return opening === undefined ? { cause: 'page' } : startOf('goto', opening)
  }

  #withinDocument(): NavigationStart {
    const opening = this.#openingWork.at(-1)
    return opening === undefined ? this.#delivered() : startOf('goto', opening)
  }

  #newTitle(): Promise<string | undefined> {
    const { promise, resolve } = Promise.withResolvers<string | undefined>()
    const pending: PendingTitle = {
      commit: this.#commits,
      settled: false,
      settle: (title) => {
        if (pending.settled) return
        pending.settled = true
        clearTimeout(pending.timer)
        resolve(title)
      },
      timer: setTimeout(() => void this.#readTitleWhenSettled(pending), titleWaitMs),
    }
    pending.timer.unref()
    this.#title = pending
    return promise
  }

  // A title read now, for a move within the document, which keeps the title it has; none while another document is on
  // its way, since the browser can then answer with the one it shows for the document that is loading.
  async #currentTitle(): Promise<string | undefined> {
    if (this.opening() !== undefined) return undefined
    const commits = this.#commits
    const title = await readTitle(this.#page, titleReadMs)
    return this.#commits === commits && this.opening() === undefined ? title : undefined
  }

  // At the document's DOMContentLoaded, or a second after its commit: its title, read now, unless another document is on
  // its way, when the next commit or the next command settles it instead.
  async #readTitleWhenSettled(pending: PendingTitle | undefined): Promise<void> {
    if (this.opening() !== undefined) return
    await this.#readTitleInto(pending, titleReadMs)
  }

  // Reads the page's title into a document's pending title, unless another document committed, or set off, meanwhile.
  async #readTitleInto(pending: PendingTitle | undefined, waitMs: number): Promise<void> {
    if (pending === undefined || pending.settled) return
    const title = await readTitle(this.#page, waitMs)
    pending.settle(this.#commits === pending.commit && this.opening() === undefined ? title : undefined)
  }
}

/**
 * `goto`: opens an address in the main frame and waits for the `load` event of the document it brings, or of a
 * document that replaced it before it loaded, as a client-side redirect does, or for the load state the test named,
 * and sends the `Referer` the test gave. A move to a fragment of the current document is complete once the
 * browser reports it. An address the browser gets an answer for and opens no document for, as an answer with no
 * content or a download, fails at once, naming it and the page that stayed.
 */
export async function goto(session: PageSession, command: ResolvedGoto, call: Call): Promise<CommandResult> {
  const target = resolveTarget(command.url, session.baseUrl)
  if (!target.ok) return target
  const shown = originAndPath(target.url)
  const options = { waitUntil: command.waitUntil ?? 'load', ...(command.referer === undefined ? {} : { referer: command.referer }) }
  try {
    await session.navigation.opened(call.commandToken, () => call.handOver((limits) => session.page.goto(target.url.href, { ...limits, ...options })))
  } catch (error) {
    return { ok: false, failure: await navigationFailure(session, error, 'open', shown, call) }
  }
  const current = session.navigation.url ?? shown
  return { ok: true, kind: 'goto', url: current, page: await loadedPage(session, current) }
}

/**
 * `reload`, `goBack` and `goForward`: the test's own navigations, as a goto is, each waiting for the `load` event of the
 * document it opens, or for the load state the test named. A move through history with no entry that way goes
 * nowhere and passes, as Playwright's does, and its answer says it stayed. A navigation the browser gives up without
 * opening a document, as for an answer with no content or a download, fails at once, naming the address it asked for and
 * the page that stayed.
 */
export async function history(session: PageSession, command: { readonly kind: 'reload' | 'goBack' | 'goForward'; readonly waitUntil?: LoadState }, call: Call): Promise<CommandResult> {
  const { kind } = command
  const before = session.page.url()
  const shown = session.navigation.url ?? 'the page'
  const verb = kind === 'reload' ? 'reload' : kind === 'goBack' ? 'go back to' : 'go forward to'
  const waitUntil = command.waitUntil ?? 'load'
  const options = (limits: { readonly timeout: number; readonly signal?: AbortSignal }) => ({ ...limits, waitUntil })
  let moved = true
  try {
    await session.navigation.opened(call.commandToken, () =>
      call.handOver(async (limits) => {
        if (kind === 'reload') return session.page.reload(options(limits))
        const answered = kind === 'goBack' ? await session.page.goBack(options(limits)) : await session.page.goForward(options(limits))
        moved = answered !== null || session.page.url() !== before
        return answered
      }),
    )
  } catch (error) {
    return { ok: false, failure: await navigationFailure(session, error, verb, shown, call) }
  }
  const current = session.navigation.url ?? shown
  // No entry that way is no failure, as in Playwright, whose goBack() and goForward() answer null.
  if (!moved) return { ok: true, kind, url: current, page: await loadedPage(session, current), stayed: true }
  return { ok: true, kind, url: current, page: await loadedPage(session, current) }
}

// A navigation that failed after it was handed to the browser: the page went, the time ran out, the browser gave the
// navigation up once it had its answer, or the browser said why.
async function navigationFailure(session: PageSession, error: unknown, verb: string, address: string, call: Call): Promise<Failure> {
  const command = `${verb} ${address}`
  if (call.signal?.aborted === true) return failureFromPlaywright(error, { command, timeoutMs: call.deadline.budgetMs, inputSent: call.inputSent, signal: call.signal })
  const gone = session.lost() ?? closedReason(error)
  if (gone !== undefined) return connectionEnded(command, true, gone)
  if (isTimeout(error)) {
    await call.outlast()
    return { class: 'timeout', message: `${address} did not finish loading within ${call.deadline.budgetMs} ms.`, details: { url: address } }
  }
  const errorText = navigationErrorText(error)
  const abandoned = namesItsReason(errorText) ? undefined : await givenUpAddress(session, call)
  if (abandoned !== undefined) return gaveUp(verb, abandoned, session.navigation.url)
  return { class: 'not_actionable', message: `Could not ${command}: ${asSentence(errorText)}${nothingAnswers(errorText, address, session.baseUrl)}`, details: { url: address, errorText } }
}

// The advice for an address of the app's base URL where nothing accepts the connection: the app is not up there.
function nothingAnswers(errorText: string, address: string, baseUrl: string | undefined): string {
  const origin = URL.parse(address)?.origin
  if (!connectionRefused(errorText) || origin === undefined || origin !== URL.parse(baseUrl ?? '')?.origin) return ''
  return `\nNothing answers at ${origin}. Start the app there, or set start in retest.config.ts so Retest starts it. See docs/start.md#starting-the-app-server.`
}

// Whether the browser named a reason of its own for a navigation it had an answer to: a Chromium code other than its
// word for an aborted load, as for a proxy that asks for credentials or an error answer with no body, or a Firefox error
// code. Such a navigation was not given up: the browser opens its error page for it, which Chromium may tell only after
// the navigation's failure, so its words are quoted. Chromium's `net::ERR_ABORTED`
// and Firefox's `NS_BINDING_ABORTED` are their words for an answer with no content; a download is Playwright's
// "Download is starting" on every engine (Playwright 1.65.1, measured on Linux).
function namesItsReason(errorText: string): boolean {
  return /^net::ERR_(?!ABORTED\b)/.test(errorText) || /^NS_ERROR_/.test(errorText)
}

// How long a failed navigation waits for the browser to tell the answer to its request, which can come a moment after
// the failure, before it is read as a navigation the browser could not make.
const givenUpWaitMs = 250

// The address of the navigation the browser gave up once it had its answer, as for an answer with no content or a
// download, or undefined for a navigation that failed otherwise.
async function givenUpAddress(session: PageSession, call: Call): Promise<string | undefined> {
  const end = performance.now() + givenUpWaitMs
  for (;;) {
    const address = session.navigation.givenUp()
    if (address !== undefined || session.navigation.opening() === undefined || call.deadline.reached || performance.now() >= end) return address
    await call.pause(retryPauseMs)
  }
}

function gaveUp(verb: string, address: string, stayed: string | undefined): Failure {
  const message = `Could not ${verb} ${address}: the browser sent the request and gave the navigation up without opening a document, as it does for a response with no content or a download. The page stayed on ${stayed ?? 'the page'}.`
  return { class: 'not_actionable', message, details: { url: address, inputSent: true } }
}

// A browser's words as the end of a sentence: WebKit's own end with a full stop, Chromium's and Firefox's do not.
function asSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`
}

// How long a wait for the browser pauses between two looks.
const retryPauseMs = 20

// The page a navigation opened, as its title stands once it loaded; a page still opening another, or too busy to say
// its title within a second, keeps only its address.
async function loadedPage(session: PageSession, url: string): Promise<PageFacts> {
  if (session.navigation.opening() !== undefined) return { url }
  const title = await readTitle(session.page, titleReadMs)
  return title === undefined ? { url } : { url, title }
}

type Resolved = { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly failure: Failure }

function resolveTarget(url: string, baseUrl: string | undefined): Resolved {
  const target = URL.parse(url) ?? (baseUrl === undefined ? null : URL.parse(url, baseUrl))
  if (target === null) return { ok: false, failure: { class: 'usage', message: unresolvable(url, baseUrl) } }
  if (!isWebUrl(target)) return { ok: false, failure: { class: 'unsupported', message: gotoSchemeRefusal(target.protocol) } }
  return { ok: true, url: target }
}

function unresolvable(url: string, baseUrl: string | undefined): string {
  if (baseUrl === undefined) return `goto(${JSON.stringify(url)}) needs a full URL, because no base URL was given.`
  if (!URL.canParse(baseUrl)) return `The base URL ${JSON.stringify(baseUrl)} is not a valid URL.`
  return `goto(${JSON.stringify(url)}) is not a valid URL.`
}

/**
 * Reads the page's address, its title and whether its visible text holds each query, within `timeoutMs`, for host
 * checks, in Playwright's own world, where the page cannot change the answer (runtime-page-text.ts). Sends no input.
 */
export function readPage(session: PageSession, queries: readonly TextQuery[], timeoutMs: number): Promise<PageReading> {
  return readPageText(session, queries, timeoutMs)
}

/** Closes a page's browser context within `timeoutMs`. A browser already gone has nothing left to close. */
export async function disposePage(session: PageSession, timeoutMs: number): Promise<void> {
  const closing = await settledWithin(session.context.close(), timeoutMs)
  if (closing === 'timed_out') throw new BrowserError({ class: 'cleanup_failed', message: `The page's browser context did not close within ${timeoutMs} ms.` })
}

/**
 * Follows whether a page is there: it crashed, it or its context closed, or its browser went. The first reason is the
 * one every later command reads.
 */
export class PageLoss {
  #reason: string | undefined
  #closing = false
  readonly #stops: (() => void)[] = []

  constructor(opened: OpenedPage) {
    const crashed = (): void => this.#lose('the page crashed')
    // A page Retest disposed reads as closed, as on every driver; one that closed on its own, or whose context did, says so.
    const closed = (): void => this.#lose(this.#closing ? 'the page was closed' : 'the page closed')
    opened.page.on('crash', crashed)
    opened.page.on('close', closed)
    opened.context.on('close', closed)
    this.#stops.push(
      () => opened.page.off('crash', crashed),
      () => opened.page.off('close', closed),
      () => opened.context.off('close', closed),
      opened.onBrowserLost((reason) => this.#lose(reason)),
    )
  }

  /** Why the page is gone, or undefined while it is there. */
  get reason(): string | undefined {
    return this.#reason
  }

  /** Retest is closing the page itself, so its close is not a loss the page caused. */
  closing(): void {
    this.#closing = true
  }

  stop(): void {
    for (const stop of this.#stops.splice(0)) stop()
  }

  #lose(reason: string): void {
    this.#reason ??= reason
  }
}

function isMainFrame(request: Request): boolean {
  try {
    return request.frame().parentFrame() === null
  } catch {
    // A request with no frame, as a service worker's, is no navigation of the page.
    return false
  }
}

function startOf(cause: NavigationCause, working: Working): NavigationStart {
  return working.commandToken === undefined ? { cause } : { cause, commandToken: working.commandToken }
}

// Commands at work in one page come one at a time, so the latest is the one the browser acts for.
async function during<T>(working: Working[], entry: Working, work: () => Promise<T>): Promise<T> {
  working.push(entry)
  try {
    return await work()
  } finally {
    working.splice(working.indexOf(entry), 1)
  }
}

function withoutFragment(url: URL | null): string | undefined {
  if (url === null) return undefined
  const copy = new URL(url.href)
  copy.hash = ''
  return copy.href
}

// The page's title as the browser has it, cut to the length Retest reads, or none when it is empty or the page did not
// say it within `waitMs`.
async function readTitle(page: Page, waitMs: number): Promise<string | undefined> {
  const reading = pageTitle(page)
  reading.catch(() => undefined)
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, waitMs))
  })
  try {
    const title = await Promise.race([reading.catch(() => undefined), late])
    return title === undefined || title === '' ? undefined : cutTitle(title)
  } finally {
    clearTimeout(timer)
  }
}

function cutTitle(title: string): string {
  if (title.length <= titleReadLimit) return title
  const code = title.charCodeAt(titleReadLimit - 1)
  return title.slice(0, code >= 0xd800 && code <= 0xdbff ? titleReadLimit - 1 : titleReadLimit)
}
