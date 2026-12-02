import type { NewPageOptions, PageNavigation, WebRuntimeIdentity, WebSession } from '../contract.ts'
import type { UnwaitedDialog } from '../dialogs.ts'
import type { ElectronLaunchOptions, ElectronRuntime, ElectronVersions, WindowsRecord } from '../electron.ts'
import type { OpenedPopup, PopupEnd } from '../popups.ts'
import type { DialogType } from '../../protocol/dialogs.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { ProcessExit } from '../../shared/process-exit.ts'
import type { DriverDeclaration } from '../capabilities.ts'
import type { ElectronApp } from './electron-page.ts'
import type { BrowserContext, Dialog, ElectronApplication, Page } from './library.ts'
import type { ContextEvents } from './page-events.ts'
import type { OpenedPage } from './runtime.ts'
import type { ChildProcess } from 'node:child_process'
import type { FileHandle } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { mkdir, open, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { BrowserError } from '../browser-error.ts'
import { closeGraceMs, LaunchError, webRuntimeIdentity } from '../contract.ts'
import { checkElectronFiles, ElectronLaunchError, readElectronVersion } from '../electron.ts'
import { Listeners } from './listeners.ts'
import { firstNavigation } from '../popups.ts'
import { createTemporaryProfile, discardProfile, removeStaleProfiles } from './profiles.ts'
import { writeRedactedLog } from './redacted-log.ts'
import { Deadline, monotonicClock } from '../../protocol/deadline.ts'
import { isDialogType } from '../../protocol/dialogs.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { parse, s } from '../../protocol/schema.ts'
import { describeExit } from '../../shared/process-exit.ts'
import { holdLaunch, prepareOwnedLaunch } from '../../shared/process-system.ts'
import { notSupported, openingCapabilities, undeclared } from '../capabilities.ts'
import { playwrightElectronCapabilities } from './capabilities.ts'
import { registerMeasureEngine } from './capture-measure.ts'
import { electronArguments, electronEnvironment, electronHold, electronHostRefusal, fuseFile, packagedApp, readInspectFuse, releaseSource, withoutPlaywrightSignalHandlers } from './electron-launch.ts'
import { committedFirst, ElectronWindowPage } from './electron-page.ts'
import { AppWindows, MainProcessWindows, ToldWindows } from './electron-windows.ts'
import { isTimeout, playwrightErrorText } from './errors.ts'
import { installGuard } from './guard.ts'
import { loadPlaywright, playwrightVersion } from './library.ts'
import { contextEvents } from './page-events.ts'
import { registerFilesFinder } from './page-events-files.ts'
import { endGroup, groupAlive } from './runtime.ts'
import { watchGroup } from './runtime-watch.ts'

// Lane B8, Electron (V2): an Electron app on Playwright's Electron support, `_electron.launch` with the app's own
// binary. What Playwright leaves out when it is
// given a binary, Retest adds (electron-launch.ts): its own environment, never the whole of this process's; a data
// folder for each launch, or the one the config names; the sandbox on, on Linux too; Chromium's fake keychain on
// macOS; and a binary that is not Electron, or one built with its inspector fuse off, refused by name before anything
// starts. Each window is a page of the driver (electron-page.ts), and every window is recorded (electron-windows.ts).
//
// Playwright starts the app with two ports on the loopback address: Chromium's debugging port, and the Node inspector
// of the app's main process, through which a program can run code in the app. The inspector's address is printed for
// Retest's process alone, so its port refuses a program that does not know it; the debugging port answers any local
// program while the app runs. The driver's README says what is reachable, and by whom.
//
// Retest itself reads three facts in the main process, through Playwright: its process id, its Electron and Chromium
// releases and its user agent, and whether a window is in the app's default session. Nothing it runs there acts.

const launchTimeoutMs = 30_000
// Electron's own build names its binary Electron inside Electron.app on macOS, and electron.exe on Windows.
const giveBinary = process.platform === 'win32' ? "Give the Electron binary: electron.exe in Electron's own build." : 'Give the Electron binary, inside Electron.app on macOS: Electron.app/Contents/MacOS/Electron.'
// Playwright keeps what the app printed while it started the app to itself, so the log begins after it.
const outputStartNote = "Retest writes the app's own output from here on: what it printed while Playwright started it, Playwright keeps to itself"
// How long the first window's document may take to load before the window becomes the test's page all the same.
const firstLoadMs = 10_000

/**
 * Launches an Electron app this run owns on the Playwright driver within `timeoutMs`, with the data folder the config
 * named, or a new one of Retest's, which goes once the app's processes have. Waits for the first window the app opens,
 * which becomes the test's page. The app never sees `ELECTRON_RUN_AS_NODE`, Electron's logging variables or
 * `hiddenVariables`, and its output reaches its log through the run's redactor. A binary that is not Electron, and one
 * whose inspector fuse is off, are refused by name before anything starts. Every failure is a `LaunchError`.
 *
 * @example const app = await launchElectron({ executablePath, appPath, args: [], windowsFile, logFile, app: 'desktop', target: 'electron', launch: 1 })
 */
export async function launchElectron(options: ElectronLaunchOptions, timeoutMs: number = launchTimeoutMs): Promise<ElectronRuntime> {
  const startedAt = monotonicClock()
  const deadline = new Deadline(timeoutMs, { startedAt })
  const host = electronHostRefusal(options.app)
  if (host !== undefined) throw new LaunchError(host)
  await checkElectronFiles(options.executablePath, options.appPath)
  const executable = resolve(options.executablePath)
  await refuseUnlaunchable(executable)
  await mkdir(dirname(options.logFile), { recursive: true }).catch((error: unknown) => {
    throw new LaunchError(`Cannot open the Electron app's log ${options.logFile}: ${errorMessage(error)}`, { cause: error })
  })
  const note = noteWriter(options.logFile, options.redact)
  for (const problem of await removeStaleProfiles(tmpdir())) note(problem)
  const folder = await dataFolderFor(options.userDataDir)
  // The log is opened before the launch, so the app's output is written from the moment the launch returns.
  const log = await open(options.logFile, 'a').catch(async (error: unknown) => {
    await releaseFolder(folder)
    throw new LaunchError(`Cannot open the Electron app's log ${options.logFile}: ${errorMessage(error)}`, { cause: error })
  })
  let application: ElectronApplication
  try {
    await registerFilesFinder()
    await registerMeasureEngine()
    const library = await loadPlaywright()
    const hold = await electronHold()
    // On Windows the runner is put in its job before the launch, so the app is born there and Windows ends it with the
    // runner however the runner ends; on macOS and Linux this does nothing.
    prepareOwnedLaunch()
    application = await withoutPlaywrightSignalHandlers(() =>
      library._electron.launch({
        executablePath: executable,
        args: electronArguments({ appPath: options.appPath, args: options.args, userDataDir: folder.path, hold }),
        env: electronEnvironment(options.hiddenVariables),
        // Playwright turns Chromium's sandbox off on Linux unless asked; Retest never turns it off.
        chromiumSandbox: true,
        acceptDownloads: true,
        timeout: deadline.commandTimeoutMs,
      }),
    )
  } catch (error) {
    // Playwright ends what it started before it throws. What it said, the app's own output included, goes to the log.
    note(`the launch failed: ${errorMessage(error)}`)
    await log.close().catch(() => undefined)
    await releaseFolder(folder)
    throw new ElectronLaunchError(launchFailure(error, { executable, appPath: options.appPath, logFile: options.logFile, timeoutMs }), Promise.resolve(), [], { cause: error })
  }
  return startApp({ application, options, executable, folder, log, note, deadline, startedAt })
}

type Started = {
  readonly application: ElectronApplication
  readonly options: ElectronLaunchOptions
  readonly executable: string
  readonly folder: DataFolder
  readonly log: FileHandle
  readonly note: (line: string) => void
  readonly deadline: Deadline
  readonly startedAt: number
}

// Everything is heard from the moment the launch returns, while Retest's hold keeps the app from its 'ready': the app's
// output, its windows and their dialogs. The page lanes' scripts go into the app's context, then the app is let go, so
// every window's first document has them and is heard from its start. Then the main process's own facts are read, and
// the first window waited for.
async function startApp(started: Started): Promise<ElectronRuntime> {
  const { application, options, executable, folder, log, note, deadline } = started
  const child = application.process()
  const output = writeRedactedLog([child.stdout, child.stderr].flatMap((stream) => (stream === null ? [] : [stream])), log, options.redact ?? ((text) => text), options.redactStream)
  note(outputStartNote)
  const context = application.context()
  const early = new EarlyDialogs(context)
  const windows = new AppWindows(started.startedAt, note)
  const main = new MainProcessWindows<Page>({ newest: () => newestWindowId(application) })
  const told = new ToldWindows<Page>()
  // Each window is told with the number Electron gave it and the window that opened it; one the main process made goes
  // to the waits for such windows.
  const tell = async (page: Page): Promise<void> => {
    const [opener, id] = await Promise.all([page.opener(), windowIdOf(application, page).catch(() => undefined)])
    if (id === undefined) return
    told.told(id, opener)
    if (opener === null) main.offer(page, id, null)
  }
  context.on('page', (page) => {
    windows.opened(page)
    tell(page).catch(() => undefined)
  })
  windows.alreadyOpen(application.windows())
  for (const page of application.windows()) tell(page).catch(() => undefined)
  const exited = processExit(child)
  let facts: MainFacts | undefined
  try {
    // The app is held as a browser is (runtime.ts): on Windows in a job of its own, and on macOS and Linux by its process
    // group, which a watcher ends should Retest be killed outright with the app open (runtime-watch.ts). The watcher
    // stops once the app has ended by any other way. A launch that cannot be held fails, as a browser's does.
    const problems = holdLaunch(child).capture()
    if (problems.length > 0) throw new UnheldAppError(`Retest could not record the Electron app's processes, so it ended the app. ${problems.join(' ')}`)
    if (child.pid !== undefined) {
      const watcher = watchGroup(child.pid)
      child.once('exit', () => watcher.stop())
      if (child.exitCode !== null || child.signalCode !== null) watcher.stop()
    }
    // Lane B6's guard on input is in every document of the app's windows, before the documents' own scripts.
    await within(installGuard(context), deadline.commandTimeoutMs, "Retest could not put its guard into the app's windows in time")
    const held = await within(application.evaluate(releaseApp), deadline.commandTimeoutMs, 'the app did not answer Retest')
    if (held !== true) {
      const unheld = "Retest could not hold the app at its start, so what its first window showed or logged before Retest listened, a dialog included, went unheard"
      windows.note(unheld)
      note(unheld)
    }
    facts = await readMainProcess(application, deadline)
    if (facts.electron === undefined || facts.chromium === undefined) throw new NotElectronError(executable)
    const first = await application.firstWindow({ timeout: deadline.commandTimeoutMs })
    note(`the app's data folder is ${await realpath(folder.path).catch(() => folder.path)}`)
    note(`Retest started Electron ${facts.electron} on the Playwright driver, Playwright ${playwrightVersion}, as process ${facts.pid}.`)
    const versions = { version: facts.electron, chromium: facts.chromium }
    return new PlaywrightElectronApp({ application, options, executable, versions, userAgent: facts.userAgent, pid: facts.pid, first, windows, main, told, early, folder, output, note, exited })
  } catch (error) {
    endApp(child.pid, facts?.pid)
    const gone = exited.then(() => waitForEnd(child.pid, facts?.pid, closeGraceMs)).then(() => releaseFolder(folder)).then(() => undefined)
    void gone.catch(() => undefined)
    const message = error instanceof NotElectronError ? `${error.message} ${giveBinary}` : error instanceof UnheldAppError ? error.message : launchFailure(error, { executable, appPath: options.appPath, logFile: options.logFile, timeoutMs: deadline.budgetMs })
    throw new ElectronLaunchError(message, gone, [], { cause: error }, output.closed.then(() => undefined))
  }
}

// Refuses, before anything starts, a binary Playwright cannot launch as Electron: one built with its inspector fuse off,
// and one that is not Electron, whose files name no Electron release and which holds no fuse wire.
async function refuseUnlaunchable(executable: string): Promise<void> {
  const fuse = await readInspectFuse(fuseFile(executable))
  if (fuse === 'off') throw new LaunchError(inspectorFuseOff(executable))
  if (fuse === 'absent' && (await readElectronVersion(executable, '')) === undefined) {
    throw new LaunchError(`${executable} is not Electron: its files name no Electron release, and it holds no Electron fuses. ${giveBinary}`)
  }
  const carried = await packagedApp(executable)
  if (carried !== undefined) throw new LaunchError(packagedAppRefusal(executable, carried))
}

/**
 * The refusal for a packaged Electron app, which runs the app it carries at `carried` in place of the `appPath` Retest
 * gives it.
 *
 * @example packagedAppRefusal('/Applications/Desk.app/Contents/MacOS/Desk', '/Applications/Desk.app/Contents/Resources/app.asar')
 */
export function packagedAppRefusal(executable: string, carried: string): string {
  return `${executable} is a packaged Electron app: it carries its own app, ${carried}, and runs that in place of appPath. Retest does not test a packaged app yet, so it started nothing. Give Electron's own binary, such as the one in node_modules/electron, as executablePath, and the app's folder as appPath.`
}

/**
 * The refusal for an Electron binary built with its EnableNodeCliInspectArguments fuse off: Playwright drives an
 * Electron app through its Node inspector, which that fuse closes.
 *
 * @example inspectorFuseOff('/opt/Desk.app/Contents/MacOS/Desk')
 */
export function inspectorFuseOff(executable: string): string {
  return `${executable} was built with its inspector fuse, EnableNodeCliInspectArguments, switched off. Retest drives an Electron app through the app's Node inspector, which that fuse closes, so it cannot launch this build. Test a build with the fuse on, such as the app's development build, or turn the fuse on in the build you test with @electron/fuses.`
}

// Run in the app's main process: lets the app go on to its 'ready', which Retest's hold kept it from.
const releaseApp = new Function('electron', releaseSource) as (electron: unknown) => unknown

// The id of the newest window the app has now, and the id of the window a page is: Electron numbers its windows in the
// order they are made.
const newestWindowSource = String.raw`
  return electron.BrowserWindow.getAllWindows().reduce((newest, window) => Math.max(newest, window.id), 0)
`
const newestWindow = new Function('electron', newestWindowSource) as (electron: unknown) => unknown
const windowIdSource = String.raw`
  return window === null || window === undefined ? undefined : window.id
`
const windowId = new Function('electron', 'window', windowIdSource) as (electron: unknown, window: unknown) => unknown

async function newestWindowId(application: ElectronApplication): Promise<number> {
  const newest = await within(application.evaluate(newestWindow), closeGraceMs, 'the app did not say which window is its newest')
  if (typeof newest !== 'number') throw new Error('the app named no newest window')
  return newest
}

// The numbers of the windows the app has now that it made after the window number `cutoff`.
const madeAfterSource = String.raw`
  return electron.BrowserWindow.getAllWindows().map((window) => window.id).filter((id) => id > cutoff)
`
const madeAfter = new Function('electron', 'cutoff', madeAfterSource) as (electron: unknown, cutoff: number) => unknown
const windowNumbersSchema = s.array(s.number({ integer: true, min: 1 }))

async function windowsMadeAfter(application: ElectronApplication, cutoff: number): Promise<number[] | undefined> {
  const answer = await within(application.evaluate(madeAfter, cutoff), closeGraceMs, 'the app did not say which windows it made').catch(() => undefined)
  const read = parse(windowNumbersSchema, answer)
  return read.ok ? read.value : undefined
}

async function windowIdOf(application: ElectronApplication, page: Page): Promise<number | undefined> {
  const window = await within(application.browserWindow(page), closeGraceMs, 'the window was not found')
  try {
    const id = await within(application.evaluate(windowId, window), closeGraceMs, 'the app did not say which window it is')
    return typeof id === 'number' ? id : undefined
  } finally {
    await window.dispose().catch(() => undefined)
  }
}

// What the app's main process says of itself, read through Playwright.
const mainFactsSchema = s.object({ pid: s.number({ integer: true, min: 1 }), electron: s.optional(s.string()), chromium: s.optional(s.string()), userAgent: s.string() })
type MainFacts = { readonly pid: number; readonly electron: string | undefined; readonly chromium: string | undefined; readonly userAgent: string }

// Run in the app's main process, which Playwright hands the electron module: its process id, its releases and the user
// agent its windows send. Code that runs in the app is written as text, as the driver's page scripts are.
const mainProcessFactsSource = String.raw`
  return { pid: process.pid, electron: process.versions.electron, chromium: process.versions.chrome, userAgent: electron.app.userAgentFallback }
`
const mainProcessFacts = new Function('electron', mainProcessFactsSource) as (electron: unknown) => unknown

async function readMainProcess(application: ElectronApplication, deadline: Deadline): Promise<MainFacts> {
  const answer = await within(application.evaluate(mainProcessFacts), deadline.commandTimeoutMs, 'the app\'s main process did not say what it is')
  const read = parse(mainFactsSchema, answer)
  if (!read.ok) throw new Error('the app\'s main process answered in a way Retest cannot read')
  const { pid, electron, chromium, userAgent } = read.value
  return { pid, electron, chromium, userAgent }
}

type AppParts = {
  readonly application: ElectronApplication
  readonly options: ElectronLaunchOptions
  readonly executable: string
  readonly versions: ElectronVersions
  readonly userAgent: string
  /** The app's main process. On Windows Playwright starts it through a shell, whose process `application.process()` is. */
  readonly pid: number
  readonly first: Page
  readonly windows: AppWindows
  readonly main: MainProcessWindows<Page>
  readonly told: ToldWindows<Page>
  readonly early: EarlyDialogs
  readonly folder: DataFolder
  readonly output: ReturnType<typeof writeRedactedLog>
  readonly note: (line: string) => void
  readonly exited: Promise<ProcessExit>
}

/** An Electron app this run launched on the Playwright driver, and owns. */
class PlaywrightElectronApp implements ElectronRuntime {
  readonly capabilities: DriverDeclaration = playwrightElectronCapabilities
  readonly product = 'Electron'
  readonly version: string
  readonly userAgent: string
  readonly pid: number
  readonly executablePath: string
  readonly electron: ElectronVersions
  readonly gone: Promise<void>
  readonly outputSettled: Promise<void>
  readonly #application: ElectronApplication
  readonly #context: BrowserContext
  readonly #named: Pick<ElectronLaunchOptions, 'app' | 'target' | 'launch' | 'windowsFile'>
  readonly #shellPid: number | undefined
  readonly #first: Page
  readonly #windows: AppWindows
  readonly #main: MainProcessWindows<Page>
  readonly #early: EarlyDialogs
  readonly #folder: DataFolder
  readonly #output: AppParts['output']
  readonly #note: (line: string) => void
  readonly #disconnects: Listeners<string>
  readonly #events: ContextEvents = contextEvents()
  readonly #shared: ElectronApp
  readonly #problems: string[] = []
  #lostReason: string | undefined
  #closeRequested = false
  #closing: Promise<void> | undefined
  #pageGiven = false

  constructor(parts: AppParts) {
    this.version = parts.versions.version
    this.electron = parts.versions
    this.userAgent = parts.userAgent
    this.pid = parts.pid
    this.executablePath = parts.executable
    this.#application = parts.application
    this.#context = parts.application.context()
    this.#named = { app: parts.options.app, target: parts.options.target, launch: parts.options.launch, windowsFile: parts.options.windowsFile }
    this.#shellPid = parts.application.process().pid
    this.#first = parts.first
    this.#windows = parts.windows
    this.#main = parts.main
    this.#early = parts.early
    this.#folder = parts.folder
    this.#output = parts.output
    this.#note = parts.note
    this.#disconnects = new Listeners((error) => this.#note(`a listener of the app's loss failed: ${errorMessage(error)}`))
    this.#shared = {
      app: parts.options.app,
      target: parts.options.target,
      windows: parts.windows,
      main: parts.main,
      told: parts.told,
      madeAfter: (cutoff) => windowsMadeAfter(parts.application, cutoff),
      idOf: (page) => windowIdOf(parts.application, page),
      connected: () => this.connected,
      adopt: (page) => this.#adopt(page),
    }
    this.outputSettled = parts.output.closed.then((problems) => void this.#problems.push(...problems))
    void parts.exited.then((exit) => this.#lost(`the Electron app ended with ${describeExit(exit)}`))
    // Gone once the main process has ended and every process the app started after it, and Retest's data folder with them.
    this.gone = parts.exited.then(() => this.#afterExit())
  }

  get connected(): boolean {
    return this.#lostReason === undefined
  }

  get closeRequested(): boolean {
    return this.#closeRequested
  }

  get identity(): WebRuntimeIdentity {
    return webRuntimeIdentity(this, 'chromium')
  }

  /**
   * The app's first window, given once, as the test's page. The app has no address of its own and takes no emulated
   * screen, proxy or saved sign-in state, each refused by name (C-091, C-096). The window's downloads are saved in the
   * folder the options name, and a window in a session of its own refuses a wait for one by name.
   */
  async newPage(options: NewPageOptions, timeoutMs: number): Promise<WebSession> {
    const { app, target } = this.#named
    if (this.#lostReason !== undefined) throw new BrowserError({ class: 'session_lost', message: `Could not reach the Electron app ${app}, because it is gone: ${this.#lostReason}.` })
    const lacking = undeclared(this.capabilities, openingCapabilities(options))
    if (lacking !== undefined) throw new BrowserError({ ...lacking, details: { ...lacking.details, app, target } })
    const refused = electronPageRefusal(options)
    if (refused !== undefined) throw new BrowserError({ class: 'unsupported', message: `The Electron app ${app} ${refused}`, details: { app, target } })
    if (this.#pageGiven) throw new BrowserError({ class: 'setup_failed', message: `The first window of the Electron app ${app} is already a test's page.` })
    this.#pageGiven = true
    const deadline = new Deadline(timeoutMs)
    const downloadsRefused = options.downloads === undefined ? undefined : await this.#downloadsRefusal(deadline)
    await this.#firstLoaded(deadline)
    const answered = this.#early.handOver(this.#first)
    const quit = (closeMs: number): Promise<void> => this.close(closeMs)
    return new ElectronWindowPage(this.#opened(this.#first, options.downloads), { app: this.#shared, first: { quit, answered, downloadsRefused } })
  }

  onDisconnect(listener: (reason: string) => void): () => void {
    const reason = this.#lostReason
    if (reason === undefined) return this.#disconnects.add(listener)
    // A listener that arrives after the loss still hears of it, once.
    queueMicrotask(() => listener(reason))
    return () => undefined
  }

  /**
   * Quits the app: Playwright's own close, which asks the main process to quit and waits for it, within the close
   * grace; then every process the app started that is left is ended. Retest's data folder goes once they have, and the
   * windows the app opened are written to `windowsFile`. A data folder the config named stays as the app left it. A
   * second call waits for the first.
   */
  close(timeoutMs: number): Promise<void> {
    this.#closing ??= this.#close(timeoutMs)
    return this.#closing
  }

  async #close(timeoutMs: number): Promise<void> {
    this.#closeRequested = true
    this.#windows.ending()
    const graceMs = Math.max(0, Math.min(closeGraceMs, timeoutMs - closeGraceMs))
    const quit = await settledWithin(this.#application.close(), graceMs)
    if (quit !== 'done') this.#endNow()
    const ended = await settledWithin(this.gone, Math.max(closeGraceMs, timeoutMs - graceMs))
    if (ended !== 'done') this.#problems.push(`The Electron app ${this.#named.app} was still running ${timeoutMs} ms after Retest asked it to quit.`)
    // Output a stray process still holds is cut, as it is for a browser's.
    this.#output.finishReading()
    await settledWithin(this.outputSettled, closeGraceMs)
    const { app, target, launch, windowsFile } = this.#named
    const notes = this.#windows.notes
    const record: WindowsRecord = { app, target, launch, pid: this.pid, windows: this.#windows.records, ...(notes.length === 0 ? {} : { notes }) }
    await mkdir(dirname(windowsFile), { recursive: true })
      .then(() => writeFile(windowsFile, `${JSON.stringify(record, null, 2)}\n`))
      .catch((error: unknown) => this.#problems.push(`Could not write the Electron app's windows to ${windowsFile}: ${errorMessage(error)}`))
    if (this.#problems.length > 0) throw new BrowserError({ class: 'cleanup_failed', message: this.#problems.join(' ') })
  }

  // What a window page of this app is opened with.
  #opened(page: Page, downloads: string | undefined): OpenedPage {
    return {
      engine: 'chromium',
      page,
      context: this.#context,
      baseUrl: undefined,
      onBrowserLost: (listener) => this.onDisconnect(listener),
      onListenerError: (error) => this.#note(`a listener of a window failed: ${errorMessage(error)}`),
      downloads,
      note: (line) => this.#note(line),
      contextEvents: this.#events,
      // R8's window part is not an Electron app's: a window a window's document opens with no input of Retest's behind
      // it is the app's own, kept and recorded, and goes to a wait by the rule a main-process window follows.
      unaskedWindows: { target: 'electron', keep: (popup) => void this.#keep(popup, page) },
    }
  }

  // A window the app's main process made, given to a wait: a page of its own from now on, its navigations told from
  // its first, and its end.
  // A window `opener`'s document opened with no input of Retest's behind it goes to `opener`'s waits by its number.
  async #keep(popup: Page, opener: Page): Promise<void> {
    const id = await windowIdOf(this.#application, popup).catch(() => undefined)
    if (id !== undefined) this.#main.offer(popup, id, opener)
  }

  #adopt(page: Page): OpenedPopup {
    const window = new ElectronWindowPage(this.#opened(page, undefined), { popupIn: this.#events, app: this.#shared })
    const told: PageNavigation[] = []
    const heard = new Listeners<PageNavigation>((error) => this.#note(`a listener of a window failed: ${errorMessage(error)}`))
    window.onNavigation((navigation) => {
      told.push(navigation)
      heard.emit(navigation)
    })
    const follow = (listener: (navigation: PageNavigation) => void): (() => void) => {
      for (const navigation of told) listener(navigation)
      return heard.add(listener)
    }
    const gone = new Promise<PopupEnd>((resolveEnd) => {
      const ended = (): void => {
        const reason = this.#lostReason
        resolveEnd(reason === undefined ? { kind: 'closed' } : { kind: 'lost', reason })
      }
      if (page.isClosed()) ended()
      else page.once('close', ended)
    })
    const closed = (): boolean => page.isClosed() && this.connected
    return { page: window, follow, first: (timeoutMs) => committedFirst(window, () => firstNavigation(follow, gone, timeoutMs)), gone, closed }
  }

  // Playwright gives the first window once its document has committed, which can be before the document's own scripts
  // ran, so an alert it shows as it loads could open during the test's first command and fail it. Retest answers it as
  // one shown at the app's start by waiting for the document's load first. A document still loading after `firstLoadMs`
  // is handed over as it is, which the log says.
  async #firstLoaded(deadline: Deadline): Promise<void> {
    const timeout = Math.max(1, Math.min(firstLoadMs, deadline.remainingMs))
    try {
      await this.#first.waitForLoadState('load', { timeout })
    } catch {
      if (this.connected && !this.#first.isClosed()) this.#note(`the app's first window had not loaded its document within ${timeout} ms, and became the test's page as it was`)
    }
  }

  // Whether a test can wait for the first window's downloads: Playwright saves those of the app's default session, so a
  // window in a session of its own, as a partition makes, keeps its downloads to the app and refuses a wait by name.
  async #downloadsRefusal(deadline: Deadline): Promise<Failure | undefined> {
    const { app, target } = this.#named
    const named = `The first window of the Electron app ${app}`
    const details = { app, target }
    const inDefault = await this.#inDefaultSession(this.#first, deadline).catch(() => undefined)
    if (inDefault === true) return undefined
    if (inDefault === false) {
      this.#windows.note("the first window is not in the app's default session, so Retest neither saves nor refuses its downloads: they go the app's own way")
      return notSupported(this.capabilities, { capability: 'downloads', cannot: `save the downloads of ${lowerFirst(named)}, which is in a session of its own, as a partition makes, since Retest sets where downloads go only in the app's default session`, details })
    }
    this.#windows.note('Retest could not read which session the first window is in, so it saves none of its downloads')
    return notSupported(this.capabilities, { capability: 'downloads', cannot: `save the downloads of ${lowerFirst(named)}, which may be in a session of its own: Retest could not read which session it is in`, details })
  }

  async #inDefaultSession(page: Page, deadline: Deadline): Promise<boolean | undefined> {
    const window = await within(this.#application.browserWindow(page), deadline.commandTimeoutMs, 'the window was not found')
    try {
      const answer = await within(this.#application.evaluate(sameSessionAsDefault, window), deadline.commandTimeoutMs, 'the main process did not answer')
      return typeof answer === 'boolean' ? answer : undefined
    } finally {
      await window.dispose().catch(() => undefined)
    }
  }

  // After the main process ended: what is left of the app is given the close grace to end, then ended; then Retest's
  // data folder goes, which only then holds no running process.
  async #afterExit(): Promise<void> {
    if (!(await waitForEnd(this.#shellPid, this.pid, closeGraceMs))) {
      this.#endNow()
      if (!(await waitForEnd(this.#shellPid, this.pid, closeGraceMs))) this.#problems.push(`Processes of the Electron app ${this.#named.app} were still there ${closeGraceMs} ms after Retest ended them.`)
    }
    const released = await releaseFolder(this.#folder)
    if (released !== undefined) this.#problems.push(released)
  }

  #endNow(): void {
    endApp(this.#shellPid, this.pid)
  }

  #lost(reason: string): void {
    if (this.#lostReason !== undefined) return
    this.#windows.ending()
    this.#lostReason = this.#closeRequested ? 'Retest quit the Electron app' : reason
    this.#disconnects.emit(this.#lostReason)
  }
}

/**
 * What an Electron app's page cannot take of the options it was opened with that is no capability, as the end of a
 * sentence that names the app, or undefined when it takes them all: a base URL, since the app has no address. An
 * emulated screen and a proxy are capabilities this driver does not declare, refused with the one error.
 *
 * @example electronPageRefusal({ baseUrl: 'http://127.0.0.1:4173' }) // "has no address of its own, so it takes no base URL: …"
 */
export function electronPageRefusal(options: NewPageOptions): string | undefined {
  if (options.baseUrl !== undefined) return "has no address of its own, so it takes no base URL: the test's page is the first window the app opened."
  return undefined
}

// Run in the app's main process: whether a window, as Playwright found it, is in the app's default session.
const sameSessionAsDefaultSource = String.raw`
  return window === null || window === undefined ? undefined : window.webContents.session === electron.session.defaultSession
`
function lowerFirst(text: string): string {
  return text.startsWith('The ') ? `the ${text.slice(4)}` : text
}

const sameSessionAsDefault = new Function('electron', 'window', sameSessionAsDefaultSource) as (electron: unknown, window: unknown) => unknown

/**
 * Dialogs the app's windows show before its first window is the test's page: each is answered as one nothing waited
 * for is, dismissed, or accepted for a `beforeunload`, so no dialog of the app waits for a person, and handed over to
 * the first window's page, which tells them to the runner. The runner writes such a dialog down and fails nothing.
 */
class EarlyDialogs {
  readonly #heard: { readonly from: Page | null; readonly dialog: UnwaitedDialog }[] = []
  readonly #stop: () => void
  #handed = false

  constructor(context: BrowserContext) {
    const heard = (dialog: Dialog): void => void this.#heard.push({ from: dialog.page(), dialog: answerEarly(dialog) })
    context.on('dialog', heard)
    this.#stop = () => context.off('dialog', heard)
  }

  /** Stops answering, and gives every dialog answered so far, in order; one of another window is marked a popup's. */
  handOver(first: Page): readonly UnwaitedDialog[] {
    if (this.#handed) return []
    this.#handed = true
    this.#stop()
    return this.#heard.map(({ from, dialog }) => (from === first ? dialog : { ...dialog, popup: true as const }))
  }
}

function answerEarly(dialog: Dialog): UnwaitedDialog {
  const type = dialog.type()
  const kind: DialogType = isDialogType(type) ? type : 'alert'
  const accept = kind === 'beforeunload'
  const answering = accept ? dialog.accept() : dialog.dismiss()
  answering.catch(() => undefined)
  return { type: kind, message: dialog.message(), answered: accept ? 'accepted' : 'dismissed', during: false }
}

/** The data folder an app runs on: the one the config named, or a new one of Retest's, which goes when the app does. */
type DataFolder = { readonly path: string; readonly owner: 'config' | 'retest' }

// The folder the config named, or a new one of Retest's, named as a browser profile is so a later run can tell whose
// it was.
async function dataFolderFor(named: string | undefined): Promise<DataFolder> {
  if (named !== undefined) return { path: named, owner: 'config' }
  const path = await createTemporaryProfile(tmpdir()).catch((error: unknown) => {
    throw new LaunchError(`Cannot create a temporary data folder for the Electron app: ${errorMessage(error)}`, { cause: error })
  })
  return { path, owner: 'retest' }
}

// Removes Retest's own data folder; a folder the config named stays. Says what went wrong, when something did.
async function releaseFolder(folder: DataFolder): Promise<string | undefined> {
  if (folder.owner !== 'retest') return undefined
  try {
    await discardProfile(folder.path)
    return undefined
  } catch (error) {
    return `Could not remove the Electron app's data folder ${folder.path}: ${errorMessage(error)}`
  }
}

// How the process Playwright started ended, at once if it has.
function processExit(child: ChildProcess): Promise<ProcessExit> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve({ code: child.exitCode, signal: child.signalCode })
  return new Promise((resolveExit) => child.once('exit', (code, signal) => resolveExit({ code, signal })))
}

// Ends every process the app started. On macOS and Linux the app leads a process group of its own; on Windows, which
// has none, Playwright starts it through a shell, and the shell's whole tree is ended, then the main process itself.
function endApp(shellPid: number | undefined, mainPid: number | undefined): void {
  if (process.platform !== 'win32') {
    if (shellPid !== undefined) endGroup(shellPid)
    return
  }
  if (shellPid !== undefined) spawnSync('taskkill', ['/pid', String(shellPid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
  if (mainPid !== undefined) endGroup(mainPid)
}

// Waits up to `waitMs` for every process of the app to go, and says whether they went.
async function waitForEnd(shellPid: number | undefined, mainPid: number | undefined, waitMs: number): Promise<boolean> {
  const alive = (): boolean => (shellPid !== undefined && groupAlive(shellPid)) || (process.platform === 'win32' && mainPid !== undefined && groupAlive(mainPid))
  const end = performance.now() + waitMs
  while (alive()) {
    if (performance.now() >= end) return false
    await sleep(20)
  }
  return true
}

// Retest's own lines in the app's log, each marked [retest] and redacted as the app's output is.
function noteWriter(logFile: string, redact: ((text: string) => string) | undefined): (line: string) => void {
  return (line) => {
    try {
      appendFileSync(logFile, `[retest] ${redact === undefined ? line : redact(line)}\n`)
    } catch {
      // The log is evidence, not the run: the run goes on without the line.
    }
  }
}

// A promise bounded by `waitMs`, rejecting with `late` once it is up. What the work does afterwards is dropped.
function within<T>(work: Promise<T>, waitMs: number, late: string): Promise<T> {
  work.catch(() => undefined)
  return new Promise<T>((resolveWork, reject) => {
    const timer = setTimeout(() => reject(new Error(late)), Math.max(1, waitMs))
    work.then(
      (value) => {
        clearTimeout(timer)
        resolveWork(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

// How a promise ended within `waitMs`: done, failed, or still going. A failure after that is dropped.
async function settledWithin(work: Promise<unknown>, waitMs: number): Promise<'done' | 'failed' | 'timed_out'> {
  try {
    await within(work, waitMs, 'timed out')
    return 'done'
  } catch (error) {
    return error instanceof Error && error.message === 'timed out' ? 'timed_out' : 'failed'
  }
}

class NotElectronError extends Error {
  override readonly name = 'NotElectronError'

  constructor(executable: string) {
    super(`${executable} started, but it is not Electron: its main process names no Electron or Chromium release.`)
  }
}

// A launch Retest could not hold, whose message is the launch's failure as it is.
class UnheldAppError extends Error {
  override readonly name = 'UnheldAppError'
}

type FailureContext = { readonly executable: string; readonly appPath: string; readonly logFile: string; readonly timeoutMs: number }

function launchFailure(error: unknown, { executable, appPath, logFile, timeoutMs }: FailureContext): string {
  const said = playwrightErrorText(error)
  const where = `What it said is in ${logFile}.`
  if (/Unable to open X display/.test(said)) return `${executable} could not open a display. On Linux an Electron app needs one: run under a virtual display, such as xvfb-run. ${where}`
  if (isTimeout(error)) return `The Electron app ${appPath} did not start, or opened no window, within ${timeoutMs} ms. ${where}`
  if (/Process failed to launch/.test(said)) return `${executable} exited before the app opened a window. ${where}`
  return `${executable} started, but Retest could not reach the app's first window: ${said}. ${where}`
}
