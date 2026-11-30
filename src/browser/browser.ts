import type { DriverDeclaration } from '../driver/capabilities.ts'
import type { CdpConnection } from './cdp/connection.ts'
import type { CdpSession } from './cdp/session.ts'
import type { ChromiumProcess } from './chromium-process.ts'
import type { NewPageOptions, ProxyOptions, WebRuntime, WebRuntimeIdentity, WebSession } from './contract.ts'
import type { RecordedWindow } from './default-window.ts'
import type { ShellHost, ShellParity } from './shell-parity.ts'
import type { WheelUnits } from './wheel-delta.ts'
import type { Schema } from '../protocol/schema.ts'
import { Deadline } from '../protocol/deadline.ts'
import { errorMessage } from '../protocol/failures.ts'
import { s } from '../protocol/schema.ts'
import { withoutCredentials } from '../protocol/url.ts'
import { describeExit } from '../shared/process-exit.ts'
import { BrowserError } from './browser-error.ts'
import { retestChromiumCapabilities } from './capabilities.ts'
import { CdpClosedError, CdpDisconnectedError } from './cdp/errors.ts'
import { request, sendOptions } from './cdp-results.ts'
import { closeGraceMs, webRuntimeIdentity } from './contract.ts'
import { BrowserDownloads } from './downloads.ts'
import { Listeners } from './listeners.ts'
import { ChromiumPage } from './page.ts'
import { PopupWatch } from './popups.ts'
import { recordedWindow } from './default-window.ts'
import { grantChromeDefaults, shellParity } from './shell-parity.ts'
import { restoreState } from './storage-state.ts'
import { wheelUnits } from './wheel-delta.ts'

/** What `Browser.getVersion` said, split into a product name and its version, with the source revision when it gave one. */
export type BrowserVersion = { product: string; version: string; userAgent: string; revision?: string }

export type BrowserOptions = {
  process: ChromiumProcess
  executablePath: string
  connection: CdpConnection
  version: BrowserVersion
  /** Receives errors thrown by listeners, which must not reach the connection or the process. */
  onListenerError: (error: unknown) => void
  /** Adds a line to the browser's log. */
  note?: ((line: string) => void) | undefined
  /** Whether the browser was started headless: only a headless page is given the window Retest 0.4.2 gave it. */
  headless?: boolean | undefined
  /** The machine as Chrome's headless shell is given it, read while it started; this process's own when absent. */
  host?: ShellHost | undefined
}

const contextSchema = s.object({ browserContextId: s.string() })
const targetSchema = s.object({ targetId: s.string() })

/** A page's target in its new context, attached, with the origins whose storage the context was given first. */
type OpenedTarget = { restoredOrigins: string[]; target: { targetId: string }; session: CdpSession }

/** A Chromium browser this run launched and owns: a web runtime. */
export class ChromiumBrowser implements WebRuntime {
  readonly capabilities: DriverDeclaration = retestChromiumCapabilities
  readonly product: string
  readonly version: string
  /** The source revision the running browser said it was built from, when it said one. */
  readonly revision: string | undefined
  readonly userAgent: string
  readonly pid: number
  readonly executablePath: string
  readonly outputSettled: Promise<void>
  readonly gone: Promise<void>
  readonly #process: ChromiumProcess
  readonly #connection: CdpConnection
  readonly #onListenerError: (error: unknown) => void
  readonly #disconnects: Listeners<string>
  readonly #popups: PopupWatch
  readonly #downloads: BrowserDownloads
  // Present for Chrome's headless shell alone, as the product it names itself says.
  readonly #parity: ShellParity | undefined
  readonly #window: RecordedWindow | undefined
  readonly #wheelUnits: WheelUnits
  readonly #note: ((line: string) => void) | undefined
  readonly #cleanupProblems: string[] = []
  #disconnectReason: string | undefined
  #closeRequested = false
  #closing: Promise<void> | undefined

  constructor(options: BrowserOptions) {
    this.product = options.version.product
    this.version = options.version.version
    this.revision = options.version.revision
    this.userAgent = options.version.userAgent
    this.pid = options.process.pid
    this.executablePath = options.executablePath
    this.outputSettled = options.process.outputSettled
    this.gone = options.process.gone()
    this.#process = options.process
    this.#connection = options.connection
    this.#onListenerError = options.onListenerError
    this.#disconnects = new Listeners(options.onListenerError)
    this.#popups = new PopupWatch(options.connection)
    this.#downloads = new BrowserDownloads(options.connection, options.onListenerError)
    this.#parity = shellParity(options.version, options.host)
    this.#window = options.headless === true ? recordedWindow(options.version) : undefined
    this.#wheelUnits = wheelUnits(options.version)
    this.#note = options.note
    this.#connection.onDisconnect((reason) => {
      // A pipe that closes is often a browser beginning to exit; its helpers are recorded while it may still be their parent.
      // The reading does not hold the thread: on a loaded host one held to a second failed the close of a browser that ended cleanly.
      this.#process.recordDescendantsSoon()
      this.#disconnected(reason)
    })
    if (this.#connection.closeReason !== undefined) this.#disconnected(this.#connection.closeReason)
    void this.#process.exited.then((exit) => {
      try { this.#disconnected(`the browser process ended with ${describeExit(exit)}`) }
      catch (error) { this.#cleanupProblems.push(`Could not report the browser's process exit: ${errorMessage(error)}`) }
      try { this.#connection.close() }
      catch (error) { this.#cleanupProblems.push(`Could not close the browser's debugging pipe: ${errorMessage(error)}`) }
    })
  }

  get connected(): boolean {
    return this.#disconnectReason === undefined
  }

  get identity(): WebRuntimeIdentity {
    return webRuntimeIdentity(this, 'chromium')
  }

  // A page runs in a renderer process the browser starts for it. Recording it right after, while its parent is alive,
  // keeps it owned if the browser's main process later dies first and leaves it to launchd.
  async newPage(options: NewPageOptions, timeoutMs: number): Promise<WebSession> {
    try {
      return await this.#openPage(options, timeoutMs)
    } finally {
      this.#process.recordDescendantsSoon()
    }
  }

  async #openPage(options: NewPageOptions, timeoutMs: number): Promise<WebSession> {
    if (this.#disconnectReason !== undefined) throw this.#lost(this.#disconnectReason)
    const deadline = new Deadline(timeoutMs)
    const { browserContextId } = await this.#request('Target.createBrowserContext', browserContextOptions(options.proxy), contextSchema, deadline)
    try {
      // A download goes to the folder the runner gave the page, and otherwise is refused: it would land in the person's
      // own Downloads folder, whatever the profile. Only a navigation the test makes can start one, after the page is
      // open, so the setting goes out beside the page's target rather than before it.
      const { storageState } = options
      const context = { connection: this.#connection, browserContextId }
      const [, { restoredOrigins, target, session }] = await Promise.all([
        this.#downloads.configure(browserContextId, options.downloads, deadline),
        this.#openTarget(context, storageState, deadline),
        ...(this.#parity === undefined ? [] : grantChromeDefaults(this.#connection, browserContextId, this.#parity, deadline)),
      ])
      const pageOptions = {
        connection: this.#connection,
        session,
        browserContextId,
        baseUrl: options.baseUrl,
        emulation: options.emulation,
        restoredOrigins,
        // A failed navigation names the proxy, so the page holds its address without a user name or password.
        proxyServer: options.proxy === undefined ? undefined : withoutCredentials(options.proxy.server),
        onListenerError: this.#onListenerError,
        popups: { watch: this.#popups, targetId: target.targetId },
        downloads: options.downloads === undefined ? undefined : this.#downloads,
        parity: this.#parity,
        window: this.#window,
        // Chrome blocks a window opened with no click itself; the shell opens it, and Retest closes it.
        popupGestures: this.#parity === undefined ? 'chrome' as const : 'shell' as const,
        note: this.#note,
        wheelUnits: this.#wheelUnits,
      }
      return await ChromiumPage.open(pageOptions, deadline)
    } catch (error) {
      await this.#connection.send('Target.disposeBrowserContext', { browserContextId }, sendOptions(deadline)).catch(() => {
        // The context goes with the browser when it closes, and the error that matters is the one below.
      })
      throw this.#setupError(error)
    }
  }

  async #openTarget(context: { connection: CdpConnection; browserContextId: string }, storageState: NewPageOptions['storageState'], deadline: Deadline): Promise<OpenedTarget> {
    const restoredOrigins = storageState === undefined ? [] : await restoreState(context, storageState, deadline)
    const target = await this.#request('Target.createTarget', { url: 'about:blank', browserContextId: context.browserContextId }, targetSchema, deadline)
    const session = await this.#connection.attach(target.targetId, sendOptions(deadline))
    return { restoredOrigins, target, session }
  }

  onDisconnect(listener: (reason: string) => void): () => void {
    const reason = this.#disconnectReason
    if (reason === undefined) return this.#disconnects.add(listener)
    // A listener that arrives after the disconnect still hears about it, once.
    const late = new Listeners<string>(this.#onListenerError)
    const remove = late.add(listener)
    queueMicrotask(() => late.emit(reason))
    return remove
  }

  close(timeoutMs: number): Promise<void> {
    this.#closing ??= this.#close(timeoutMs)
    return this.#closing
  }

  // Ask Chrome to close and end its verified owners at once. The caller's cleanup deadline bounds confirmation
  // of their shutdown and removal of the temporary profile.
  async #close(timeoutMs: number): Promise<void> {
    this.#closeRequested = true
    const deadline = new Deadline(timeoutMs)
    // A short protocol budget retains stop(0)'s established ownership cleanup allowance.
    const ownershipDeadline = deadline.budgetMs < 2 * closeGraceMs ? new Deadline(2 * closeGraceMs) : deadline
    // Helpers are read before Chrome is asked to quit, from a reading that does not hold the thread.
    await this.#process.recordDescendantsNow(ownershipDeadline)
    if (this.connected) {
      this.#connection.send('Browser.close', undefined, sendOptions(deadline)).catch(() => {
        // Chrome often closes the pipe instead of answering, and `stop` ends the process group either way.
      })
    }
    const problems = await this.#process.stop(0, ownershipDeadline)
    try { this.#connection.close() }
    catch (error) { problems.push(`Could not close the browser's debugging pipe: ${errorMessage(error)}`) }
    problems.push(...this.#cleanupProblems)
    if (problems.length > 0) throw new BrowserError({ class: 'cleanup_failed', message: problems.join(' ') })
  }

  async #request<T>(method: string, params: object, schema: Schema<T>, deadline: Deadline): Promise<T> {
    try {
      return await request(this.#connection, method, params, schema, sendOptions(deadline))
    } catch (error) {
      throw this.#setupError(error)
    }
  }

  #setupError(error: unknown): BrowserError {
    if (error instanceof BrowserError) return error
    if (error instanceof CdpDisconnectedError || error instanceof CdpClosedError) {
      return this.#lost(this.#disconnectReason ?? error.reason, error)
    }
    return new BrowserError({ class: 'setup_failed', message: `Could not open a page: ${errorMessage(error)}` }, { cause: error })
  }

  #lost(reason: string, cause?: unknown): BrowserError {
    return new BrowserError({ class: 'session_lost', message: `Could not open a page, because the browser is gone: ${reason}.` }, { cause })
  }

  #disconnected(reason: string): void {
    if (this.#disconnectReason !== undefined) return
    this.#disconnectReason = this.#closeRequested ? 'Retest closed the browser' : reason
    this.#disconnects.emit(this.#disconnectReason)
  }
}

/**
 * The parameters of `Target.createBrowserContext` for a page. A proxy is a setting of the browser context, so
 * each page's requests, its frames' and its service workers' included, go through its own. Chrome sends
 * loopback addresses around a proxy unless the bypass rules hold `<-loopback>`.
 *
 * @example browserContextOptions({ server: 'http://127.0.0.1:8080', bypass: ['<-loopback>', '*.internal'] }) // { proxyServer: 'http://127.0.0.1:8080', proxyBypassList: '<-loopback>;*.internal' }
 */
export function browserContextOptions(proxy: ProxyOptions | undefined): { proxyServer?: string; proxyBypassList?: string } {
  if (proxy === undefined) return {}
  const bypass = proxy.bypass.length === 0 ? {} : { proxyBypassList: proxy.bypass.join(';') }
  return { proxyServer: proxy.server, ...bypass }
}
