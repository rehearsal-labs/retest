import type { BrowserCommand, DispatchedCommand, FilesCapability, KeyedLook, PageNavigation, RequestResult, SessionIdentity, WebSession } from '../contract.ts'
import type { DriverDeclaration } from '../capabilities.ts'
import type { DialogReply, UnwaitedDialog } from '../dialogs.ts'
import type { OpenedPopup, PopupArming, PopupWait, PopupWaitOptions } from '../popups.ts'
import type { DiagnosticCollection, DiagnosticSink } from '../../diagnostics/observations.ts'
import type { DiagnosticScope } from '../../protocol/diagnostics.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import type { AppWindows, MainProcessWindows, MainWindowWait, ToldWindows } from './electron-windows.ts'
import type { Page } from './library.ts'
import type { ContextEvents } from './page-events.ts'
import type { OpenedPage } from './runtime.ts'
import { errorMessage, failureSchema } from '../../protocol/failures.ts'
import { parse } from '../../protocol/schema.ts'
import { titleReadLimit } from '../../protocol/page-facts.ts'
import { playwrightElectronCapabilities } from './capabilities.ts'
import { FirstWindowChoice } from './electron-windows.ts'
import { PlaywrightPage } from './page.ts'
import { pageTitle } from './page-title.ts'

// Lane B8: a window of an Electron app as a page of the Playwright driver. It is the driver's own page, so every look,
// action, dialog, file picker, download and record a page lane builds works in it as it does in a browser's page, and
// `goto` opens an address as it does there (C-090); R1's origin rule, held in the runner, still says where a secret may
// be typed. What a window adds: the app's first window is the test's page, given once, and disposing it quits the app; a
// wait for a window takes one the window's document opens, as a browser's popup, or one the app's main process makes
// once an action of the test reached the app after the wait began. Its sign-in state is lane B7's read of the page's
// context, which for a window is the app's default session.

/** What every window of one Electron app shares. */
export type ElectronApp = {
  /** The app and target as the config names them, which refusals name. */
  readonly app: string
  readonly target: string
  readonly windows: AppWindows
  readonly main: MainProcessWindows<Page>
  /** The windows Playwright told of, by the numbers Electron gave them, with their openers. */
  readonly told: ToldWindows<Page>
  /** The numbers of the windows the app has now that it made after the window number `cutoff`, or undefined when it cannot say. */
  readonly madeAfter: (cutoff: number) => Promise<readonly number[] | undefined>
  /** The number Electron gave the window a page shows, or undefined when it cannot say. */
  readonly idOf: (page: Page) => Promise<number | undefined>
  /** Whether the app is still there. */
  readonly connected: () => boolean
  /** Makes a window the app's main process made into a page a test is given. */
  readonly adopt: (page: Page) => OpenedPopup
}

/**
 * What the app's first window adds: how the app quits, which disposing the window does; the dialogs Retest answered
 * before the window became the test's page; and why a test cannot wait for its downloads, when it cannot.
 */
export type FirstWindow = {
  readonly quit: (timeoutMs: number) => Promise<void>
  readonly answered: readonly UnwaitedDialog[]
  readonly downloadsRefused: Failure | undefined
}

/** What makes a window: the context events it shares when it is not the first, its app, and, for the first, `first`. */
export type WindowParts = { readonly popupIn?: ContextEvents | undefined; readonly app: ElectronApp; readonly first?: FirstWindow | undefined }

// The sentence a command's loss gains once the app closed its first window and runs on.
const firstClosedNote = "The Electron app closed its first window, which was the test's page; only a window page.popup() gave the test is still within its reach."
// How long the title of a window's first document, there when the window is handed over, may take to read.
const titleReadMs = 1000
// Why a window's capture is partial, whatever it heard: Playwright hears the windows, and neither the main process's
// requests nor its console reach them (C-094), nor do the app's other windows reach this one's.
const outsideWindows = "an Electron app's main process runs outside its windows, so its requests and its console messages are not captured, and neither are the app's other windows"
// Why a window's capture is partial when the window already showed a page as it began, in the words of Retest's own
// driver: the capture hears the window from then on, and what the page did before is not in it.
const lateCapture = "the app's window was already showing its page when capture began, so what the page logged or loaded before then was not captured"

/** One window of an Electron app on the Playwright driver. */
export class ElectronWindowPage extends PlaywrightPage {
  readonly #app: ElectronApp
  readonly #page: Page
  readonly #first: FirstWindow | undefined
  #answeredGiven = false

  constructor(opened: OpenedPage, parts: WindowParts) {
    super(opened, parts.popupIn)
    this.#app = parts.app
    this.#page = opened.page
    this.#first = parts.first
  }

  /** What the Playwright driver declares in an Electron app's windows. */
  override get capabilities(): DriverDeclaration {
    return playwrightElectronCapabilities
  }

  /** A window this window's document opens is a window of the same app. */
  override popupPage(opened: OpenedPage, context: ContextEvents): WebSession {
    return new ElectronWindowPage(opened, { popupIn: context, app: this.#app })
  }

  /**
   * Runs a command as a browser's page does. Any command but a look counts as an action that may reach the app: a window
   * its main process makes after it began may go to a wait (electron-windows.ts). Once the app closed its first window,
   * a command the first window lost says so.
   */
  override async dispatch(command: BrowserCommand, timeoutMs: number, signal?: AbortSignal, commandToken?: number): Promise<DispatchedCommand> {
    if (!command.kind.startsWith('observe')) await this.#app.main.beforeAction()
    const answer = await super.dispatch(command, timeoutMs, signal, commandToken)
    return { ...answer, result: this.#firstClosed(answer.result) }
  }

  /** The runner's keyed look before an action (lane C4), which says the app closed its first window as a command does. */
  override async lookToAct(recipe: LocatorRecipe, timeoutMs: number, signal?: AbortSignal): Promise<KeyedLook> {
    const looked = await super.lookToAct(recipe, timeoutMs, signal)
    return { ...looked, result: this.#firstClosed(looked.result) }
  }

  // Once the app closed its first window, a command or a look the first window lost says so.
  #firstClosed(result: CommandResult): CommandResult {
    if (result.ok || this.#first === undefined || !this.#app.connected() || !this.#app.windows.firstClosed) return result
    const { failure } = result
    if (failure.class !== 'session_lost' && failure.class !== 'outcome_unknown') return result
    return { ok: false, failure: { ...failure, message: `${failure.message} ${firstClosedNote}` } }
  }

  // An answer is input to the app, which its main process may answer with a window.
  override async answerDialog(id: string, reply: DialogReply, timeoutMs: number): Promise<RequestResult> {
    await this.#app.main.beforeAction()
    return super.answerDialog(id, reply, timeoutMs)
  }

  /** Every dialog nothing waited for, beginning, once, with the ones Retest answered before this was the test's page. */
  override onUnwaitedDialog(listener: (dialog: UnwaitedDialog) => void): () => void {
    const stop = super.onUnwaitedDialog(listener)
    const answered = this.#first?.answered ?? []
    if (!this.#answeredGiven && answered.length > 0) {
      this.#answeredGiven = true
      queueMicrotask(() => {
        for (const dialog of answered) listener(dialog)
      })
    }
    return stop
  }

  /** The window's file pickers, and its downloads, or why a test cannot wait for them there. */
  override get files(): FilesCapability {
    const files = super.files
    const refused = this.#first?.downloadsRefused
    if (refused === undefined) return files
    return { armFileChooser: () => files.armFileChooser(), downloadsRefused: refused }
  }

  /**
   * Waits for the next window that belongs to this one: a window its document opens on the back of a click, as a
   * browser's popup, or a window made once an action reached the app after the wait began, by the app's main process or
   * by this window's document with no input of Retest's behind it. Of those, the wait takes the window the app made first,
   * by the numbers Electron gives its windows as it makes them, whichever Playwright tells of first: two windows one
   * step opens reach the test the same way every run (`FirstWindowChoice`). The others stay the app's.
   */
  override async armPopup(options: PopupWaitOptions): Promise<PopupArming> {
    const fromDocument = new AbortController()
    const signal = options.signal === undefined ? fromDocument.signal : AbortSignal.any([options.signal, fromDocument.signal])
    const document = await super.armPopup({ ...options, signal })
    if (!document.ok) return document
    const { promise, resolve } = Promise.withResolvers<PopupWait>()
    let main: MainWindowWait | undefined
    // A window that came and is held is still the caller's to stop.
    const stop = (): void => {
      choice.end()
      finish({ ok: false, failure: stoppedWait(options.signal?.reason) })
    }
    const finish = (wait: PopupWait): void => {
      main?.cancel()
      options.signal?.removeEventListener('abort', stop)
      fromDocument.abort({ class: 'interrupted', message: 'The window the app made first came another way.' })
      resolve(wait)
    }
    const choice = new FirstWindowChoice<OpenedPopup>({
      cutoff: () => main?.cutoff(),
      madeAfter: (cutoff) => this.#app.madeAfter(cutoff),
      isTheWaits: (id) => this.#app.told.takenIn(id, this.#page),
      chosen: (popup, id) => {
        this.#app.told.taken(id)
        finish({ ok: true, popup })
      },
    })
    // A window the main process made, or this window's document with no input behind it, is the app's again when not
    // taken: it goes on to the next wait, if one waits for it. This wait hears of nothing more first, since a window is
    // let go only once the choice is made or the wait ends, and so is never offered back to it.
    const letGo = (page: Page, id: number, opener: Page | null): void => {
      main?.cancel()
      this.#app.main.offer(page, id, opener)
    }
    main = this.#app.main.wait(this.#page, (page, id, opener) => choice.came({ id, hand: () => this.#app.adopt(page), leave: () => letGo(page, id, opener) }))
    document.opened.then(
      async (wait) => {
        // A wait that ran out of time while a window that came is held is answered by the choice, at most its grace later.
        if (!wait.ok) {
          if (wait.failure.class === 'timeout' && !choice.empty) return
          choice.end()
          return finish(wait)
        }
        const popup = withCommittedFirst(wait.popup)
        const id = popup.page instanceof ElectronWindowPage ? await popup.page.windowNumber() : undefined
        if (id === undefined) {
          choice.end()
          return finish({ ok: true, popup })
        }
        choice.came({ id, hand: () => popup })
      },
      (error: unknown) => {
        choice.end()
        finish({ ok: false, failure: { class: 'setup_failed', message: `Retest could not wait for a window of the Electron app ${this.#app.app}: ${errorMessage(error)}` } })
      },
    )
    options.signal?.addEventListener('abort', stop, { once: true })
    return { ok: true, opened: promise }
  }

  /** The number Electron gave this window as the app made it, or undefined when the app cannot say. */
  windowNumber(): Promise<number | undefined> {
    return this.#app.idOf(this.#page)
  }

  /**
   * The window's console and network records, as a browser page's, always partial: a window that already showed a page
   * did things before the capture began, and what the app's main process logs and requests, and what its other windows
   * do, happen outside this window, which the scope says. So `requireComplete` still fails on Electron.
   */
  override async collectDiagnostics(sink: DiagnosticSink, timeoutMs: number): Promise<DiagnosticCollection> {
    const collection = await super.collectDiagnostics(sink, timeoutMs)
    const url = this.#page.url()
    const why = url !== '' && !url.startsWith('about:') ? lateCapture : outsideWindows
    const startedLate = collection.startedLate === undefined ? why : `${collection.startedLate}; ${why}`
    return {
      scope: electronScope(collection.scope),
      startedLate,
      ...(collection.unavailable === undefined ? {} : { unavailable: collection.unavailable }),
      stop: () => collection.stop(),
    }
  }

  /** Names the window as the runner holds it, and tells the app's windows record which page of the test it became. */
  override identify(session: SessionIdentity): void {
    super.identify(session)
    this.#app.windows.reached(this.#page, session.owner.app)
  }

  /**
   * The title of the document the window shows now, read from Playwright's page as a popup's first title is, or none
   * when it is empty or does not come within `timeoutMs`.
   */
  async titleNow(timeoutMs: number): Promise<string | undefined> {
    const reading = pageTitle(this.#page)
    reading.catch(() => undefined)
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<undefined>((settle) => {
      timer = setTimeout(() => settle(undefined), Math.max(1, timeoutMs))
    })
    try {
      const title = await Promise.race([reading.catch(() => undefined), late])
      if (title === undefined || title.trim() === '') return undefined
      if (title.length <= titleReadLimit) return title
      const code = title.charCodeAt(titleReadLimit - 1)
      return title.slice(0, code >= 0xd800 && code <= 0xdbff ? titleReadLimit - 1 : titleReadLimit)
    } finally {
      clearTimeout(timer)
    }
  }

  /** The first window quits the app; any other closes, with the windows it opened while nothing waited. */
  override dispose(timeoutMs: number): Promise<void> {
    return this.#first === undefined ? super.dispose(timeoutMs) : this.#first.quit(timeoutMs)
  }
}

/**
 * What a capture of an Electron window covers: what a page's covers, and never the app's main process or its other
 * windows.
 *
 * @example electronScope(scope).network.notCovered.slice(-2) // ['main_process', 'other_windows']
 */
export function electronScope(scope: DiagnosticScope): DiagnosticScope {
  const reason = "An Electron app's main process runs outside its windows, so neither its own console nor its requests are captured, and a window's capture covers that window alone."
  return {
    ...scope,
    console: { covered: [...scope.console.covered], notCovered: [...scope.console.notCovered, 'main_process', 'other_windows'] },
    network: { covered: [...scope.network.covered], notCovered: [...scope.network.notCovered, 'main_process', 'other_windows'] },
    reason: scope.reason === undefined ? reason : `${reason} ${scope.reason}`,
  }
}

/**
 * A window as a wait hands it over, whose first document may have committed before it was set up as a page: an app's
 * window usually shows a file of the app's, and its document is there by then. Such a document is the window's first
 * navigation, with its title once read; a window still on its first empty document tells the next one it commits.
 */
export function withCommittedFirst(popup: OpenedPopup): OpenedPopup {
  const { page } = popup
  if (!(page instanceof ElectronWindowPage)) return popup
  return { ...popup, first: (timeoutMs) => committedFirst(page, () => popup.first(timeoutMs)) }
}

/**
 * The first navigation of a window just handed over: the document it shows already, or else the next one it commits.
 *
 * @example await committedFirst(window, () => firstNavigation(follow, gone, 5000))
 */
export async function committedFirst(page: ElectronWindowPage, next: () => Promise<PageNavigation | undefined>): Promise<PageNavigation | undefined> {
  const url = page.url
  if (url === undefined || url.startsWith('about:')) return next()
  return { url, title: page.titleNow(titleReadMs), cause: 'page', document: 'new' }
}

// A wait the caller stopped says why, with the class its reason gives, as a page's wait does.
function stoppedWait(reason: unknown): Failure {
  const parsed = parse(failureSchema, reason)
  return parsed.ok ? parsed.value : { class: 'interrupted', message: 'Retest stopped waiting for a page to open.' }
}
