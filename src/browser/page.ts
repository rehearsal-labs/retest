import type { CdpConnection } from './cdp/connection.ts'
import type { CdpSession } from './cdp/session.ts'
import type { ChromiumCaptureOptions } from './capture.ts'
import type { BrowserCommand, DispatchedCommand, ElementIdentity, FilesCapability, KeyedReading, NodePlace, NodePlacing, PageDownload, PageNavigation, PageReading, RequestResult, SessionIdentity, SessionOwner, TextQuery, TreeNodeIdentity, WebSession } from './contract.ts'
import type { ActionTarget, PendingNavigation, ReadyTarget } from './actionability.ts'
import type { DialogArming, DialogReply, UnwaitedDialog } from './dialogs.ts'
import type { BrowserDownloads, PageDownloads } from './downloads.ts'
import type { ActionIntent, PasswordValues, PlannedKey, Pointer, SelectPlan, Selection } from './element-queries.ts'
import type { Guard, GuardedIntent, GuardVerdict } from './input-guard.ts'
import type { PageWorld } from './isolated-world.ts'
import type { NavigationContext, Traversal } from './navigation.ts'
import type { PopupArming, PopupGestures, PopupHome, PopupWaitOptions } from './popups.ts'
import type { RecordedWindow, WindowKind } from './default-window.ts'
import type { TreeSource } from './page-tree.ts'
import type { FrameClip, FrameEncoding, PictureRequest, TakenPicture } from './screenshot.ts'
import type { ShellParity } from './shell-parity.ts'
import type { WheelUnits } from './wheel-delta.ts'
import type { DiagnosticCollection, DiagnosticSink } from '../diagnostics/observations.ts'
import type { ObserveAfter, CommandResult, PageObservation } from '../protocol/commands.ts'
import type { Emulation } from '../protocol/emulation.ts'
import type { Failure } from '../protocol/failures.ts'
import type { FrameOptions } from '../protocol/frame-options.ts'
import type { RecordIdentity } from '../protocol/identity.ts'
import type { Key, ModifierName } from '../protocol/keys.ts'
import type { FrameRecipe, LocatorRecipe } from '../protocol/locator.ts'
import type { PageFacts } from '../protocol/page-facts.ts'
import type { RouteAnswerRecord, RoutePattern } from '../protocol/routes.ts'
import type { StorageState, StoredOrigin } from '../protocol/storage-state.ts'
import { setTimeout as sleep } from 'node:timers/promises'
import { waitBeforeRead } from '../assertions/wait-before-read.ts'
import { ChromiumCollector } from '../diagnostics/chromium-collector.ts'
import { isNavigationKind } from '../protocol/commands.ts'
import { Deadline, monotonicClock } from '../protocol/deadline.ts'
import { emulationSchema } from '../protocol/emulation.ts'
import { formatSessionId } from '../protocol/evidence.ts'
import { errorMessage } from '../protocol/failures.ts'
import { frameOptionsProblem } from '../protocol/frame-options.ts'
import { keyStrokes, namedKeys, parseKey } from '../protocol/keys.ts'
import { describeLocator } from '../protocol/locator.ts'
import { optionChoicesProblem } from '../protocol/option-choices.ts'
import { parse, s } from '../protocol/schema.ts'
import { scrollProblem } from '../protocol/scroll-delta.ts'
import { secretPlaceholder } from '../protocol/secret.ts'
import { isWebUrl } from '../protocol/url.ts'
import { clickPointProblem } from '../protocol/viewport-point.ts'
import { invalidSelector, shadowRefused, waitUntilActionable } from './actionability.ts'
import { BrowserError } from './browser-error.ts'
import { ChromiumFrameSource } from './capture.ts'
import { CdpAbortedError, CdpBlockedError, CdpClosedError, CdpDisconnectedError, CdpInvalidResponseError, CdpPendingLimitError, CdpProtocolError, CdpTimeoutError } from './cdp/errors.ts'
import { readProtocol, request, sendOptions } from './cdp-results.ts'
import { awaitCheckedState } from './checked-state.ts'
import { doubleTapRefused } from './click-refusals.ts'
import { commandStopped, connectionEnded, failureFromError } from './command-failures.ts'
import { heldByDialog, keptByBeforeunload, PageDialogs, unwaitedDialogFailure, withKeptPage, withUnwaitedDialog } from './dialogs.ts'
import { Dispatch } from './dispatch.ts'
import { dragListenerScript, dragTo } from './drag.ts'
import { documentFactsSchema, pageFactsOf, pageTitleOf } from './document-facts.ts'
import { describeAction, describeChoices, dispatchPinned, observe, observeKeyed, pageSetOff, readSelection } from './element-queries.ts'
import { FileChoosers, setInputFiles } from './file-chooser.ts'
import { FrameError, FrameMissing, framesApart, FrameWorld, inFrame, notInFrames, PageFrames } from './frames.ts'
import { worldName } from './isolated-world.ts'
import { readLayout } from './layout.ts'
import { applyEmulation } from './emulation.ts'
import { clickAt, moveTo, pressKey, replaceSelection, tapAt, wheelAt, type Point } from './input.ts'
import { disarmGuard, guardFailure, guardInput } from './input-guard.ts'
import { IsolatedWorld } from './isolated-world.ts'
import { Listeners } from './listeners.ts'
import { nodeArguments } from './locate.ts'
import { navigate, reload, traverse } from './navigation.ts'
import { NavigationCauses } from './navigation-causes.ts'
import { NavigationTitles } from './navigation-titles.ts'
import { changeScript, guardScript, pageFactsFunction, pageLookFunction, placeNodeFunction, readPageFunction } from './page-scripts.ts'
import { readPageTree, readTreeNodeHandle } from './page-tree.ts'
import { originAndPath } from './page-url.ts'
import { closePage, disposeTarget, keepFocus, PagePopups } from './popups.ts'
import { windowRequests } from './default-window.ts'
import { parityRequests } from './shell-parity.ts'
import { PageRoutes, RouteTable, type RouteRefusal, type RouteRemoval } from './routes.ts'
import { readFrameClip, takeChromiumPicture } from './screenshot.ts'
import { readCookies, readLocalStorage, readOriginStorage } from './storage-state.ts'
import { wheelDelta } from './wheel-delta.ts'

export type PageOptions = {
  connection: CdpConnection
  session: CdpSession
  browserContextId: string
  baseUrl: string | undefined
  /** Applied before the page opens anything. A touch screen makes every click a tap. */
  emulation: Emulation | undefined
  /** Origins whose storage the page's context already holds, from a restored state. */
  restoredOrigins: readonly string[]
  /** The proxy the page's context sends its requests through, which a failed navigation names. */
  proxyServer: string | undefined
  /** Receives errors thrown by navigation listeners. */
  onListenerError: (error: unknown) => void
  /** Where the page's popups are watched for, and the target the page is. Absent where Retest cannot reach the pages a page opens. */
  popups?: PopupHome | undefined
  /**
   * Wraps each popup given to a test, with its target, as an Electron app wraps every window of its own. The popup's
   * own popups are wrapped the same way. Without it, a popup is the page Retest set up.
   */
  presentPopup?: ((page: WebSession, targetId: string) => WebSession) | undefined
  /** Marks a popup, which shares its opener's browser context: disposing it closes its own target and leaves the context. */
  popup?: true | undefined
  /** The browser's downloads, when the page's context saves them; without it, the context refuses every download. */
  downloads?: BrowserDownloads | undefined
  /** The routes the page shares with the page that opened it; a page of its own context starts with none. */
  routes?: RouteTable | undefined
  /**
   * Takes the dialogs Retest answered on the page before it was set up, as on an Electron app's first window, and stops
   * that answering: the page answers and tells every dialog from then on, those first.
   */
  answeredDialogs?: (() => readonly UnwaitedDialog[]) | undefined
  /** What a page of Chrome's headless shell is given to read as Chrome for Testing does; absent on any other browser. */
  parity?: ShellParity | undefined
  /** The window Retest 0.4.2 gave a page with no viewport, which a headless page of the pinned Chromium is given. */
  window?: RecordedWindow | undefined
  /** Which of the recorded window's places the page takes: a page's, a tab's, or none for a window opened with a size. */
  windowKind?: WindowKind | undefined
  /** How the browser treats a window the page opens with no click behind it; absent where no popup blocker applies. */
  popupGestures?: PopupGestures | undefined
  /** Adds a line to the browser's log. */
  note?: ((line: string) => void) | undefined
  /** How the browser reads a wheel's delta, by the version it reported. */
  wheelUnits: WheelUnits
}

type PointerAction = Extract<BrowserCommand, { kind: 'click' | 'tap' }>
type PointAction = Extract<BrowserCommand, { kind: 'clickAt' }>

/**
 * An action's input on the element `locator` finds, or, without one, on the document: a key for the page's
 * keyboard, or the wheel at the centre of the viewport. `input` sends it to the target that passed its checks, given
 * the world that readied it, which knows the frames on its way as that look found them. `commandToken` is the token the
 * action's command was given, which a navigation its input starts carries.
 */
type Acting = {
  locator: LocatorRecipe | undefined
  intent: GuardedIntent
  input: (target: ReadyTarget, world: PageWorld) => Promise<void>
  commandToken: number | undefined
}

/** A command's own time, the signal that stops it, its token, and the dispatch that records how far its input got. */
type Executing = { timeoutMs: number; signal: AbortSignal | undefined; commandToken: number | undefined; dispatch: Dispatch }

const retryPauseMs = 20
// How long `goto` may spend reading the title of the page it loaded; a page too busy to answer has none.
const loadedPageReadMs = 1000
const firstSelectionPauseMs = 20
const maxSelectionPauseMs = 200
// The modifier that moves the focus of a select that takes several options without changing what it holds.
const listModifier: ModifierName = process.platform === 'darwin' ? 'Meta' : 'Control'
const screenshotCommand = 'take a screenshot'
const frameCommand = 'take a frame of the page'
const emulationCommand = 'change the screen the page emulates'
const captureCommand = 'save the sign-in state'
const readCommand = 'read the page'
const treeCommand = 'read the whole page'
const placeCommand = 'find an element of a look at the whole page again'
const collectCommand = 'collect diagnostics'

const frameTreeSchema = s.object({ frameTree: s.object({ frame: s.object({ id: s.string(), url: s.string() }) }) })
// The function Chrome gives Retest's world in every document, which the change script calls.
const changeBinding = 'retestChanged'

// A page held before its first document opens with an empty one, and the document that replaces it takes over its window
// when the two share an origin, as a window.open window's does. A script that starts the empty document's world, as an
// Electron app's preload does, has Retest's scripts run there first. Measured on Electron 44.5.1, the browser then keeps
// Retest's world, with the guard and the drag listener those scripts made, and runs no script again for the document
// that took the window over; the listeners they added to the window hear none of its events until a listener of the
// same type is added again, and the change observer still watches the empty document. So such a page marks the
// document its scripts last ran in, and as its first document commits, one whose scripts ran in another wakes their
// listeners by adding and removing one of each type, and starts the change observer on itself. The Navigation API's
// listener needs no waking.
const scriptsMarkScript = 'globalThis.retestScriptsDocument = document'

/**
 * The window events Retest's scripts listen for from the start of each document: the input guard's, and the drag
 * listener's. The guard listens for the wheel only while a scroll is armed, and adds that listener in the document then.
 */
export const documentListenerTypes: readonly string[] = [
  'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick', 'touchstart', 'touchend', 'keydown', 'keypress', 'beforeinput', 'input', 'keyup',
  'pointerover', 'pointermove', 'mouseover', 'mousemove', 'change', 'dragstart', 'drop',
]

const rerunScriptsFunction = `function rerunScripts() {
  if (globalThis.retestScriptsDocument === document) return false
  for (const type of ${JSON.stringify(documentListenerTypes)}) {
    const wake = () => {}
    addEventListener(type, wake, true)
    removeEventListener(type, wake, true)
  }
  delete globalThis.retestChanges;
  ${changeScript};
  globalThis.retestScriptsDocument = document
  return true
}`
const rerunScriptsMs = 5000

const bindingCalledSchema = s.object({ name: s.string() })

const frameNavigatedSchema = s.object({
  frame: s.object({ id: s.string(), parentId: s.optional(s.string()), url: s.string(), loaderId: s.string() }),
})
const sameDocumentSchema = s.object({ frameId: s.string(), url: s.string() })
const navigatingSchema = s.object({ frameId: s.string(), url: s.string(), loaderId: s.string(), navigationType: s.string() })
const requestedSchema = s.object({ frameId: s.string(), url: s.string(), disposition: s.string() })
const lifecycleSchema = s.object({ frameId: s.string(), loaderId: s.string(), name: s.string() })
const frameSchema = s.object({ frameId: s.string() })
const readingSchema = s.object({ found: s.array(s.boolean()), title: s.string(), body: s.boolean() })
const pageLookSchema = s.object({ url: s.string(), title: s.string(), cut: s.array(s.enum(['url', 'title'])) })
const placedNodeSchema = s.discriminatedUnion('status', [
  s.object({ status: s.literal('document') }),
  s.object({ status: s.literal('gone') }),
  s.object({ status: s.literal('invalid'), query: s.number({ integer: true, min: 0 }), step: s.number({ integer: true, min: 0 }), message: s.string() }),
  s.object({ status: s.literal('shadow'), query: s.number({ integer: true, min: 0 }), host: s.string() }),
  s.object({ status: s.literal('placed'), key: s.string(), places: s.array(s.object({ place: s.number({ integer: true }), count: s.number({ integer: true, min: 0 }) })) }),
])
// The element of every frame, which a frame on a node's way is found among, at its place, in the document around it.
const frameElements: FrameRecipe = { by: 'css', selector: 'iframe, frame' }
// Every element of a document: the locator a frame's world is made with, whose frame path alone names the document.
const everyElement: LocatorRecipe = { by: 'css', selector: '*' }
const screenshotSchema = s.object({ data: s.string() })

// Navigations that keep the document. Any other replaces it when it commits.
const withinDocument: ReadonlySet<string> = new Set(['sameDocument', 'historySameDocument'])

/**
 * One page in a browser context of its own: a web session, which tells one element from another and finds the elements
 * of a look at the whole page again.
 */
export class ChromiumPage implements WebSession, ElementIdentity, TreeNodeIdentity {
  readonly #connection: CdpConnection
  readonly #session: CdpSession
  readonly #browserContextId: string
  readonly #baseUrl: string | undefined
  readonly #world: IsolatedWorld
  // The frames the page's locators look inside, each found again from the page for every call.
  readonly #frames: PageFrames
  readonly #navigations: Listeners<PageNavigation>
  // Told each time the main frame sets off for another document: when the page asks for it, and when the browser begins it.
  readonly #navigationStarts: Listeners<string>
  readonly #touch: boolean
  // The screen the page emulates as far as the browser has said: the one it opened with, then the last `setEmulation`
  // the browser answered. A change it may or may not have taken leaves the one before. That is safe: only the user
  // agent and the touch screen are read from it, a change never sends either, so both hold whichever screen the page
  // shows, and a frame reads the viewport's size from the browser, never from here.
  #emulation: Emulation | undefined
  // The end of the last change of the screen or scaled frame asked for, which the next one waits for.
  #screenTurn: Promise<void> = Promise.resolve()
  // How many documents the main frame has committed, which a double click's second press checks has not moved on.
  #documentsOpened = 0
  readonly #wheelUnits: WheelUnits
  readonly #proxyServer: string | undefined
  readonly #causes = new NavigationCauses()
  readonly #choosers: FileChoosers
  readonly #downloads: PageDownloads | undefined
  readonly #routes: PageRoutes
  // Every look waiting for the document to change, each woken by the next change, its own timer or the page's end.
  readonly #changeWaiters = new Set<() => void>()
  // Every look waiting for the document the main frame is opening, each woken as that navigation ends, by its own timer
  // or the page's end.
  readonly #documentWaiters = new Set<() => void>()
  // How many times the document changed, as its observer told, counting each new document.
  #changes = 0
  readonly #titles: NavigationTitles
  // The http and https origins the main frame opened, and those the restored state held, in the order they came.
  readonly #origins: Set<string>
  #mainFrameId: string
  #url: URL | undefined
  // How many commits of the main frame the page has been told, so a read of the frame that was overtaken is not kept.
  #commits = 0
  #pendingNavigation: PendingNavigation | undefined
  // A navigation of the main frame the page asked for and the browser has not begun yet, as a form's is from the click
  // that submits it until the task that sends it runs.
  #requestedNavigation: PendingNavigation | undefined
  #lostReason: string | undefined
  readonly #dialogs: PageDialogs
  readonly #popups: PagePopups | undefined
  // The target a popup closes when it is disposed; a page that opened its own context disposes that instead.
  readonly #popupTarget: string | undefined
  #disposing: Promise<void> | undefined
  // True for a page held before its first document until that document commits, when its scripts may need to run again.
  #heldFirstDocument = false
  // The session this page is, once the runner has named it: who holds it, and the identity its captures are recorded
  // as. Both are frozen copies, so neither what the caller holds nor a source the page hands out can change them.
  #named: { readonly owner: Readonly<SessionOwner>; readonly identity: Readonly<RecordIdentity> } | undefined

  /**
   * Applies the page's emulation, reads its main frame, then follows it through the events this enables, and has
   * every document it opens install Retest's input guard and its change observer before the page's own scripts run.
   * The frame is read again once its events are on, since a document that committed before that, as an app's own
   * window commits its first, is told by no event.
   *
   * No command needs another's answer, so all go out at once, and the page is open once all have answered; where an
   * order matters, the session keeps the order they were sent in, so each read finds the frame as it was when the
   * browser reached it. The page listens before anything goes, knowing its main frame from the start, since a page
   * target's main frame has the target's own id. `Runtime.enable` goes before the binding: Chrome delivers a binding's
   * calls only while the Runtime domain is enabled (fact F7 of the speed plan), as Playwright and Puppeteer enable it
   * on every page, and its other events have no listeners and are dropped. The popup watch, the scripts and the binding
   * are in place before the page runs a document of the test's, which it does only once the test navigates, after this
   * returns.
   *
   * @example const page = await ChromiumPage.open({ connection, session, browserContextId, baseUrl, emulation, restoredOrigins: [], onListenerError, popups }, deadline)
   */
  static async open(options: PageOptions & { readonly popups: PopupHome }, deadline: Deadline): Promise<ChromiumPage> {
    const { session, emulation, popups } = options
    const page = new ChromiumPage(options, { id: popups.targetId, url: '' })
    const sent = sendOptions(deadline)
    // A commit told before the reads answer is at least as new as both, so the reads are kept only without one.
    const commits = page.#commits
    const emulating = emulation === undefined ? Promise.resolve() : applyEmulation(session, emulation, deadline)
    // After the emulation, whose user agent a device gives must keep the languages the shell is given.
    const matching = [
      ...(options.parity === undefined ? [] : parityRequests(session, options.parity, emulation, deadline)),
      ...(options.window === undefined || emulation !== undefined ? [] : windowRequests(session, options.window, options.windowKind ?? 'page', deadline)),
    ]
    const before = request(session, 'Page.getFrameTree', undefined, frameTreeSchema, sent)
    const following = [
      request(session, 'Page.enable', undefined, s.object({}), sent),
      keepFocus(session, deadline),
      // The browser holds every new page from here on, so each popup this page opens is attached, waited for or not.
      popups.watch.start(deadline),
    ]
    const current = request(session, 'Page.getFrameTree', undefined, frameTreeSchema, sent)
    const preparing = [
      request(session, 'Page.setLifecycleEventsEnabled', { enabled: true }, s.object({}), sent),
      request(session, 'Runtime.enable', undefined, s.object({}), sent),
      request(session, 'Runtime.addBinding', { name: changeBinding, executionContextName: worldName }, s.object({}), sent),
      page.#world.addScript(guardScript, deadline),
      page.#world.addScript(changeScript, deadline),
      page.#world.addScript(dragListenerScript, deadline),
      page.#choosers.intercept(deadline),
    ]
    const [first, again] = await Promise.all([before, current, emulating, ...matching, ...following, ...preparing])
    if (page.#commits === commits) {
      page.#startFrom(first.frameTree.frame)
      page.#holdFrame(again.frameTree.frame)
    }
    return page
  }

  /**
   * Opens a page the browser holds before its first document, as a popup is held: a page held in a new renderer answers
   * nothing until it runs, so every command that sets it up goes out at once, in order, and the one that lets it run goes
   * last. Its main frame is the target itself, with no document yet. `ready` is given the page before anything is sent,
   * so its caller hears every navigation and dialog from the first.
   */
  static async openHeld(options: PageOptions, targetId: string, deadline: Deadline, ready: (page: ChromiumPage) => void): Promise<ChromiumPage> {
    const { session, emulation } = options
    const page = new ChromiumPage(options, { id: targetId, url: '' })
    page.#heldFirstDocument = true
    ready(page)
    const sent = sendOptions(deadline)
    const setUp = [
      emulation === undefined ? Promise.resolve() : applyEmulation(session, emulation, deadline),
      ...(options.parity === undefined ? [] : parityRequests(session, options.parity, emulation, deadline)),
      // A window the page opened as a tab gets the recorded tab's window; one it opened with a size keeps its own.
      ...(options.window === undefined || emulation !== undefined ? [] : windowRequests(session, options.window, options.windowKind ?? 'tab', deadline)),
      request(session, 'Page.enable', undefined, s.object({}), sent),
      keepFocus(session, deadline),
      page.#choosers.intercept(deadline),
      request(session, 'Page.setLifecycleEventsEnabled', { enabled: true }, s.object({}), sent),
      request(session, 'Runtime.enable', undefined, s.object({}), sent),
      request(session, 'Runtime.addBinding', { name: changeBinding, executionContextName: worldName }, s.object({}), sent),
      page.#world.addScript(guardScript, deadline),
      page.#world.addScript(changeScript, deadline),
      page.#world.addScript(dragListenerScript, deadline),
      page.#world.addScript(scriptsMarkScript, deadline),
      page.#routes.follow(deadline),
      request(session, 'Runtime.runIfWaitingForDebugger', undefined, s.object({}), sent),
    ]
    await Promise.all(setUp)
    return page
  }

  constructor(options: PageOptions, mainFrame: { id: string; url: string }) {
    this.#connection = options.connection
    this.#session = options.session
    this.#browserContextId = options.browserContextId
    this.#baseUrl = options.baseUrl
    this.#touch = options.emulation?.touch === true
    this.#emulation = options.emulation
    this.#wheelUnits = options.wheelUnits
    this.#proxyServer = options.proxyServer
    this.#origins = new Set(options.restoredOrigins)
    this.#mainFrameId = mainFrame.id
    this.#url = URL.parse(mainFrame.url) ?? undefined
    this.#navigations = new Listeners(options.onListenerError)
    this.#navigationStarts = new Listeners(options.onListenerError)
    this.#world = new IsolatedWorld(this.#session, () => this.#mainFrameId)
    this.#frames = new PageFrames({
      connection: options.connection,
      session: this.#session,
      world: this.#world,
      mainFrameId: () => this.#mainFrameId,
      onChange: () => this.#changed(),
      follow: (session, sent) => this.#choosers.follow(session, sent),
    })
    this.#dialogs = new PageDialogs(this.#session, options.onListenerError)
    // Taken before the page listens for dialogs, in the same turn, so no dialog is answered twice or not at all.
    this.#dialogs.answeredBefore(options.answeredDialogs?.() ?? [])
    this.#popupTarget = options.popup === true ? options.popups?.targetId : undefined
    // A popup's page is opened as this page was, in this page's context, and watches for the pages it opens in turn. The
    // dialogs answered before this page was set up are this page's alone.
    const { popups } = options
    this.#popups = popups === undefined ? undefined : new PagePopups({
      connection: options.connection,
      home: popups,
      open: (session, home, deadline, ready, window) => ChromiumPage.openHeld({ ...options, session, restoredOrigins: [], popups: home, popup: true, routes: this.#routes.table, answeredDialogs: undefined, windowKind: window }, home.targetId, deadline, ready),
      onListenerError: options.onListenerError,
      forward: (dialog) => this.#dialogs.forward(dialog),
      present: options.presentPopup,
      session: this.#session,
      gestures: options.popupGestures,
      note: options.note,
    })
    this.#choosers = new FileChoosers(this.#session, () => this.#mainFrameId)
    this.#routes = new PageRoutes(this.#session, options.routes ?? new RouteTable(), options.onListenerError)
    this.#downloads = options.downloads?.page({ session: this.#session, mainFrame: () => this.#mainFrameId, browserContextId: options.browserContextId, popup: options.popup === true })
    // A title is read from the document the page holds, which answers only while no other document is on its way,
    // and while the page is neither lost nor held by a dialog.
    this.#titles = new NavigationTitles({
      readable: () => this.#opening() === undefined && this.#lostReason === undefined && this.#dialogs.open === undefined,
      read: async (deadline) => pageTitleOf((await this.#world.call(pageFactsFunction, [], documentFactsSchema, deadline)).title),
    })
    this.#session.on('Page.frameNavigated', (params) => this.#frameNavigated(params))
    this.#session.on('Page.navigatedWithinDocument', (params) => this.#navigatedWithinDocument(params))
    this.#session.on('Page.frameRequestedNavigation', (params) => this.#navigationRequested(params))
    this.#session.on('Page.frameStartedNavigating', (params) => this.#navigationStarted(params))
    this.#session.on('Page.frameStoppedLoading', (params) => this.#loadingStopped(params))
    this.#session.on('Page.frameClearedScheduledNavigation', (params) => this.#scheduleCleared(params))
    this.#session.on('Page.lifecycleEvent', (params) => this.#lifecycle(params))
    this.#session.on('Runtime.bindingCalled', (params) => {
      const { name } = readProtocol(bindingCalledSchema, params, { method: 'Runtime.bindingCalled', sessionId: this.#session.id })
      if (name === changeBinding) this.#changed()
    })
    // A crashed page answers nothing, so commands waiting on it fail at once.
    this.#session.on('Inspector.targetCrashed', () => {
      this.#lostReason ??= 'the page crashed'
      this.#session.block('the page crashed')
      this.#dialogs.lost('the page crashed')
      this.#popups?.lost('the page crashed')
      this.#titles.dispose()
      this.#wake()
    })
    // A dialog holds the page until it is answered, and the command whose input opened it waits until then.
    this.#session.on('Page.javascriptDialogOpening', (params) => this.#dialogs.opened(params))
    this.#session.on('Page.javascriptDialogClosed', (params) => this.#dialogs.closed(params))
    // A `beforeunload` the test dismissed keeps the page, so the navigation it asked about never begins.
    this.#dialogs.onClosed(({ type, accepted }) => {
      if (type === 'beforeunload' && !accepted) this.#requestGone()
    })
    this.#session.onDetach((reason) => {
      this.#lostReason ??= reason
      this.#dialogs.lost(reason)
      this.#popups?.lost(reason)
      this.#titles.dispose()
      this.#wake()
    })
  }

  get url(): string | undefined {
    return this.#address()
  }

  /** The page's file pickers, when the browser lets Retest catch them, and its downloads, when its context saves them. */
  get files(): FilesCapability | undefined {
    if (!this.#choosers.enabled) return undefined
    const downloads = this.#downloads
    const saving = downloads === undefined ? {} : { onDownload: (listener: (download: PageDownload) => void) => downloads.onDownload(listener) }
    return { armFileChooser: () => this.#choosers.armFileChooser(), cancelChooser: (chooserId: string, timeoutMs: number) => this.#cancelChooser(chooserId, timeoutMs), ...saving }
  }

  // Closes a picker the page caught that will get no files, as `FilesCapability.cancelChooser` says. A page that is lost
  // or held by a dialog answers as a look does.
  async #cancelChooser(chooserId: string, timeoutMs: number): Promise<RequestResult> {
    const command = 'close the file picker'
    const blocked = this.#blocked(command, false)
    if (blocked !== undefined) return { ok: false, failure: blocked }
    try {
      return await this.#choosers.cancel(chooserId, this.#world, new Deadline(timeoutMs))
    } catch (error) {
      return { ok: false, failure: this.#blocked(command, false) ?? failureFromError(error, { command, timeoutMs, inputSent: false }) }
    }
  }

  async execute(command: BrowserCommand, timeoutMs: number, signal?: AbortSignal, commandToken?: number): Promise<CommandResult> {
    return (await this.dispatch(command, timeoutMs, signal, commandToken)).result
  }

  // The answer is read from the dispatch once the command has settled, so it says how far the input got by then. A
  // point no viewport has is refused before anything is sent, even a read of the title of a navigation told earlier.
  async dispatch(command: BrowserCommand, timeoutMs: number, signal?: AbortSignal, commandToken?: number): Promise<DispatchedCommand> {
    const misplaced = command.kind === 'clickAt' ? clickPointProblem({ x: command.x, y: command.y }) : undefined
    if (misplaced !== undefined) return { result: { ok: false, failure: misplaced }, input: 'not_sent' }
    const dispatch = new Dispatch()
    const dialogs = this.#dialogs.commandStarted()
    const acting = !command.kind.startsWith('observe')
    const result = await this.#choosers.around(acting, () => this.#describe(command), () => this.#execute(command, { timeoutMs, signal, commandToken, dispatch }))
    // The command's own outcome comes first. A dialog nothing waited for fails a command that passed, and follows the
    // failure of one that failed of its own accord; a dismissed beforeunload is the failure of a navigation it stopped.
    const during = dialogs()
    if (during.unwaited !== undefined) {
      const failure = result.ok ? unwaitedDialogFailure(this.#describe(command), during.unwaited, dispatch.sent) : withUnwaitedDialog(result.failure, during.unwaited)
      return { result: { ok: false, failure }, input: dispatch.input }
    }
    if (!result.ok && during.kept) {
      const failure = result.failure.class === 'not_actionable' ? keptByBeforeunload(this.#describe(command), dispatch.sent) : withKeptPage(result.failure)
      return { result: { ok: false, failure }, input: dispatch.input }
    }
    return { result, input: dispatch.input }
  }

  /**
   * Reads each locator's matches as `observe` does, all in one call of Retest's world in the current document, and keys
   * each element listed with the key that world keeps for the node. Waits for no change and sends no input, and reads
   * nothing while another document is on its way, as a look does; a page that is lost, closed or held by a dialog
   * answers as it does a look.
   */
  async readElements(locators: readonly LocatorRecipe[], timeoutMs: number, signal?: AbortSignal, passwords: PasswordValues = 'read'): Promise<KeyedReading> {
    const startedAt = monotonicClock()
    const deadline = new Deadline(timeoutMs, { signal, startedAt })
    const described = `read ${locators.map((locator) => describeLocator(locator)).join(' and ')}`
    try {
      await this.#titles.settle(deadline)
      signal?.throwIfAborted()
      const blocked = this.#blocked(described, false)
      if (blocked !== undefined) return { ok: false, failure: blocked }
      const apart = framesApart(locators, described)
      if (apart !== undefined) return { ok: false, failure: apart }
      const world = this.#worldOf(locators[0])
      const keyed = await this.#readDocument(world, deadline, (reading) => observeKeyed(world, locators, reading, passwords))
      if ('opening' in keyed) return { ok: false, failure: unreadWhileOpening(described, keyed.opening, deadline) }
      const read = keyed.value
      if ('reads' in read) return { ok: true, reads: read.reads, page: read.page }
      const named = locators[read.locator]
      if (named === undefined) throw new Error("Retest's keyed look named a locator it was not given")
      return { ok: false, failure: 'invalid' in read ? invalidSelector(read.invalid, named, undefined) : shadowRefused(read.shadow, named, undefined) }
    } catch (error) {
      if (error instanceof CdpTimeoutError) await outlast(startedAt + timeoutMs, signal)
      if (signal?.aborted === true) return { ok: false, failure: commandStopped(described, false, signal.reason) }
      if (error instanceof FrameError) return { ok: false, failure: this.#blocked(described, false) ?? error.failure(described, false) }
      return { ok: false, failure: this.#blocked(described, false) ?? failureFromError(error, { command: described, timeoutMs, inputSent: false }) }
    }
  }

  /**
   * Sends `command` as `dispatch` does, only to the node `key` names: every look that readies the element checks, in
   * the task of the hit test, that the locator's one match is that node, and a look that finds another fails the
   * command at once as `not_actionable` with `details.refused` `'moved'`, with no input sent. A key read in an earlier
   * document names nothing in this one.
   */
  dispatchTo(command: BrowserCommand, key: string, timeoutMs: number, signal?: AbortSignal, commandToken?: number): Promise<DispatchedCommand> {
    return dispatchPinned(command, key, () => this.dispatch(command, timeoutMs, signal, commandToken))
  }

  /**
   * Finds an element a look at the whole page listed again, from what the look's `elements` wrote for it: one call of
   * Retest's world in each document on its way, each of which must be the very document the look read there. In each
   * document around a frame, the frame's element is found as the one match of `iframe, frame` at its place now; in the
   * element's own document, the element is keyed as a keyed read keys it, with where each locator's matches list it.
   * Waits for no change and sends no input, and reads nothing while another document is on its way, as a look does; a
   * page that is lost, closed or held by a dialog answers as it does a look.
   */
  async placeTreeNode(element: string, locators: readonly LocatorRecipe[], timeoutMs: number, signal?: AbortSignal): Promise<NodePlacing> {
    const handle = readTreeNodeHandle(element)
    if (handle === undefined) return { ok: false, failure: { class: 'usage', message: 'Retest cannot read where this element of a look at the whole page is, so it sent nothing.', details: { inputSent: false } } }
    const startedAt = monotonicClock()
    const deadline = new Deadline(timeoutMs, { signal, startedAt })
    try {
      await this.#titles.settle(deadline)
      signal?.throwIfAborted()
      const blocked = this.#blocked(placeCommand, false)
      if (blocked !== undefined) return { ok: false, failure: blocked }
      const frame: FrameRecipe[] = []
      for (const [level, owner] of handle.frames.entries()) {
        const placed = await this.#placeNode(frame, handle.documents[level] ?? '', owner, [frameElements], deadline)
        if (!placed.ok || !placed.found) return placed
        const among = placed.places[0]?.place ?? -1
        // A frame's element no `iframe, frame` finds, as one inside a closed shadow root, holds no frame an action reaches.
        if (among < 0) return { ok: true, found: false, gone: 'element' }
        frame.push({ ...frameElements, pick: among })
      }
      const placed = await this.#placeNode(frame, handle.documents[handle.frames.length] ?? '', handle.node, locators, deadline)
      return placed.ok && placed.found ? { ...placed, frame } : placed
    } catch (error) {
      if (error instanceof CdpTimeoutError) await outlast(startedAt + timeoutMs, signal)
      if (signal?.aborted === true) return { ok: false, failure: commandStopped(placeCommand, false, signal.reason) }
      // A frame on the element's way that is gone took the element with it.
      if (error instanceof FrameMissing) return { ok: true, found: false, gone: 'element' }
      if (error instanceof FrameError) return { ok: false, failure: this.#blocked(placeCommand, false) ?? error.failure(placeCommand, false) }
      return { ok: false, failure: this.#blocked(placeCommand, false) ?? failureFromError(error, { command: placeCommand, timeoutMs, inputSent: false }) }
    }
  }

  /** A capture names this page\'s runner session beside its Chromium source. */
  async capture(timeoutMs: number): Promise<{ readonly ok: true; readonly capture: { readonly png: Uint8Array; readonly source: 'chromium'; readonly reference: { readonly sessionId: string }; readonly capturedAt: string } } | { readonly ok: false; readonly failure: Failure }> {
    const identity = this.#named?.identity
    if (identity === undefined) return { ok: false, failure: { class: 'unsupported', message: 'The runner has not named this page\'s session, so no capture can be attributed to it.' } }
    try {
      const png = await this.screenshot(timeoutMs)
      return { ok: true, capture: { png, source: 'chromium', reference: { sessionId: identity.sessionId }, capturedAt: new Date().toISOString() } }
    } catch (error) {
      if (error instanceof BrowserError) return { ok: false, failure: error.failure }
      throw error
    }
  }

  openingDocument(): boolean {
    return this.#opening() !== undefined
  }

  async screenshot(timeoutMs: number): Promise<Uint8Array> {
    return this.#captureViewport(screenshotCommand, new Deadline(timeoutMs), (deadline) => this.#capture({ format: 'png' }, deadline))
  }

  /**
   * One frame of what the page shows, as `options` asks, read by `frameOptionsProblem` as a live frame source reads its
   * own: a JPEG unless a PNG is asked, at `quality` for a JPEG. One without `maxWidth` is taken as `screenshot` takes
   * its picture, whenever that is, a page on its way to another document included.
   *
   * One no wider than `maxWidth` is a clip of what the visual viewport shows, from its size as the browser gives it, and
   * Chrome draws a clip again at the size asked, which it does only in a document the page holds: while the main frame
   * is on its way to another document, from the moment the page asks for it until that document commits or the browser
   * gives it up, a clipped capture had no answer on headless Chrome for Linux. So none is sent then: the frame waits for
   * that document, as a look does, within its time, and fails naming the address the page was still opening when the
   * time ends first. It also waits for a change of the screen or another such frame asked before it, so none reads the
   * viewport while another changes it. Sends no input.
   */
  async takeFrame(options: FrameOptions, timeoutMs: number): Promise<Uint8Array> {
    const asked = frameOptionsProblem(options)
    if (!asked.ok) throw new BrowserError(asked.failure)
    const chosen: FrameOptions = asked.options ?? {}
    const { format = 'jpeg', quality, maxWidth } = chosen
    const encoding: FrameEncoding = quality === undefined ? { format } : { format, quality }
    const deadline = new Deadline(timeoutMs)
    if (maxWidth === undefined) return this.#captureViewport(frameCommand, deadline, (each) => this.#capture(encoding, each))
    return this.#takeScaledFrame(encoding, maxWidth, deadline)
  }

  // A clipped capture has Chrome draw the page again at another size, and Chrome, as measured on Linux headless Chrome,
  // answers none while the main frame is on its way to another document. The frame waits for that document outside the
  // turn, so a change of the screen is not held up by the wait. A navigation the page sets off for while the frame waits
  // its turn, or reads the viewport, is waited for the same way; one that begins after the capture went leaves that
  // capture unanswered, and its time ends as the same failure.
  async #takeScaledFrame(encoding: FrameEncoding, maxWidth: number, deadline: Deadline): Promise<Uint8Array> {
    for (;;) {
      const opening = await this.#awaitDocument(deadline)
      if (opening !== undefined) throw new BrowserError(scaledWhileOpening(maxWidth, opening, deadline))
      let framed: { readonly value: Uint8Array | undefined } | undefined
      try {
        framed = await this.#inTurn(deadline, () => this.#scaledFrame(encoding, maxWidth, deadline))
      } catch (error) {
        const still = this.#opening()
        if (still !== undefined && error instanceof BrowserError && error.failure.class === 'timeout') throw new BrowserError(scaledWhileOpening(maxWidth, still, deadline))
        throw error
      }
      if (framed === undefined) throw new BrowserError(waitedOutTurn(frameCommand, deadline.budgetMs))
      if (framed.value !== undefined) return framed.value
    }
  }

  // One scaled frame of the document the page holds, or undefined when the page set off for another before the clipped
  // capture went, which then is never sent.
  #scaledFrame(encoding: FrameEncoding, maxWidth: number, deadline: Deadline): Promise<Uint8Array | undefined> {
    return this.#captureViewport(frameCommand, deadline, async (each) => {
      if (this.#opening() !== undefined) return undefined
      const clip = await readFrameClip(this.#session, maxWidth, each)
      return this.#opening() === undefined ? this.#capture({ ...encoding, clip }, each) : undefined
    })
  }

  /**
   * Applies a new screen to the page, as opening it applies its emulation, once the page has checked it keeps the user
   * agent and the touch screen it opened with. The user agent is never sent again: it is the one the page holds, and
   * sent again it would drop the languages a headless shell's page is given beside it. Only this page's own target
   * changes, so a popup that shares its context keeps the screen it has, and one it opens later opens with the screen
   * this page opened with. It waits for a change of the screen or a scaled frame asked before it, and is compared with
   * the page's screen once that has ended. Sends no input; a page that is lost or held by a dialog refuses, as a look
   * does. A change that reached the browser with no answer saying it was taken, as one whose time ran out, says it
   * cannot tell whether the page took it, in `details.screen` `'unknown'`.
   */
  async setEmulation(emulation: Emulation, timeoutMs: number): Promise<RequestResult> {
    const parsed = parse(emulationSchema, emulation)
    if (!parsed.ok) {
      const issues = parsed.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')
      return { ok: false, failure: { class: 'usage', message: `A screen to emulate is { viewport: { width, height }, deviceScaleFactor, touch, isMobile, userAgent? }: ${issues}.`, details: { inputSent: false } } }
    }
    const deadline = new Deadline(timeoutMs)
    const changed = await this.#inTurn(deadline, () => this.#changeScreen(emulation, deadline))
    return changed === undefined ? { ok: false, failure: waitedOutTurn(emulationCommand, timeoutMs) } : changed.value
  }

  async #changeScreen(emulation: Emulation, deadline: Deadline): Promise<RequestResult> {
    const refused = emulationChangeRefused(this.#emulation, emulation)
    if (refused !== undefined) return { ok: false, failure: refused }
    const blocked = this.#blocked(emulationCommand, false)
    if (blocked !== undefined) return { ok: false, failure: blocked }
    const { userAgent: _kept, ...screen } = emulation
    try {
      await applyEmulation(this.#session, screen, deadline)
    } catch (error) {
      // The screen it had is kept: see `#emulation` for why that is safe when the browser may have taken this one.
      return { ok: false, failure: this.#screenFailure(error, deadline.budgetMs) }
    }
    this.#emulation = { ...emulation, viewport: { ...emulation.viewport } }
    return { ok: true }
  }

  // A change of the screen whose commands never reached the browser changed nothing. One that reached it and had no
  // answer, or an answer that did not say it was done, as a refusal of one of its parts, may have been taken.
  #screenFailure(error: unknown, timeoutMs: number): Failure {
    const reached = mayHaveReached(error)
    const lost = this.#blocked(emulationCommand, reached)
    if (!reached) return lost ?? screenNotSent(error, timeoutMs)
    return screenUnknown(lost ?? (error instanceof CdpDisconnectedError ? connectionEnded(emulationCommand, true, error.reason) : undefined), error, timeoutMs)
  }

  // Runs `work` once every change of the screen and every scaled frame asked before it has ended, so no frame reads the
  // viewport's size while a change of the screen is under way. Undefined when the deadline came first: `work` never ran.
  async #inTurn<T>(deadline: Deadline, work: () => Promise<T>): Promise<{ readonly value: T } | undefined> {
    const before = this.#screenTurn
    const { promise: done, resolve } = Promise.withResolvers<void>()
    this.#screenTurn = before.then(() => done)
    try {
      if (!(await turnWithin(before, deadline))) return undefined
      return { value: await work() }
    } finally {
      resolve()
    }
  }

  // What Chrome draws of the viewport, through `Page.captureScreenshot`, encoded as asked, and clipped and scaled when
  // `clip` is given.
  async #capture(params: FrameEncoding & { readonly clip?: FrameClip }, deadline: Deadline): Promise<Uint8Array> {
    const { data } = await request(this.#session, 'Page.captureScreenshot', params, screenshotSchema, sendOptions(deadline))
    return Buffer.from(data, 'base64')
  }

  // A picture of the viewport, as `capture` takes it. A page between a failed navigation and its error page has no
  // document to capture, so it is asked again, within the time, until it has one.
  async #captureViewport<T>(command: string, deadline: Deadline, capture: (deadline: Deadline) => Promise<T>): Promise<T> {
    for (;;) {
      const finalRead = deadline.reached
      const blocked = this.#blocked(command, false)
      if (blocked !== undefined) throw new BrowserError(blocked)
      try {
        return await capture(deadline)
      } catch (error) {
        if (!(error instanceof CdpTimeoutError) && !isBetweenDocuments(error) || finalRead) throw this.#operationError(command, error, deadline.budgetMs)
        await waitBeforeRead(deadline, retryPauseMs)
      }
    }
  }

  /**
   * A picture for a screenshot comparison: the viewport, or the one shown element `request.locator` finds, clipped to
   * its box, as `takeChromiumPicture` takes it. A page between a failed navigation and its error page is pictured once
   * the error page is there, within the time, and a page opening another document once that document is there, as a
   * look reads it. Sends no input; a page that is lost or held by a dialog answers as a look.
   */
  async takePicture(request: PictureRequest, timeoutMs: number, signal?: AbortSignal): Promise<TakenPicture> {
    const startedAt = monotonicClock()
    const deadline = new Deadline(timeoutMs, { signal, startedAt })
    const described = request.locator === undefined ? screenshotCommand : `take a picture of ${describeLocator(request.locator)}`
    if (inFrame(request.locator)) return { ok: false, failure: notInFrames(described) }
    for (;;) {
      const finalRead = deadline.reached
      try {
        await this.#titles.settle(deadline)
        signal?.throwIfAborted()
        const blocked = this.#blocked(described, false)
        if (blocked !== undefined) return { ok: false, failure: blocked }
        const taken = await this.#readDocument(this.#world, deadline, (reading) => takeChromiumPicture({ session: this.#session, world: this.#world }, request, reading))
        return 'opening' in taken ? { ok: false, failure: unreadWhileOpening(described, taken.opening, deadline) } : taken.value
      } catch (error) {
        if (signal?.aborted === true) return { ok: false, failure: commandStopped(described, false, signal.reason) }
        if (isBetweenDocuments(error) && !finalRead) {
          await waitBeforeRead(deadline, retryPauseMs)
          continue
        }
        if (error instanceof CdpTimeoutError) await outlast(startedAt + timeoutMs, signal)
        return { ok: false, failure: this.#blocked(described, false) ?? failureFromError(error, { command: described, timeoutMs, inputSent: false }) }
      }
    }
  }

  /**
   * Reads the context's cookies, and the `localStorage` of each http or https origin the main frame opened or
   * the page's restored state held. The current document's origin is read in its own world, and every other one
   * from an empty document Retest serves for it, so no request reaches the site and none of its code runs.
   * Frames' own origins, sessionStorage, IndexedDB and partitioned cookies are not saved, nor origins whose
   * storage is empty.
   */
  async captureState(timeoutMs: number): Promise<StorageState> {
    const deadline = new Deadline(timeoutMs)
    const blocked = this.#blocked(captureCommand, false)
    if (blocked !== undefined) throw new BrowserError(blocked)
    try {
      const cookies = await readCookies(this.#connection, this.#browserContextId, deadline)
      const current = await this.#currentStorage(deadline)
      const others = [...this.#origins].filter((origin) => origin !== current?.origin)
      const context = { connection: this.#connection, browserContextId: this.#browserContextId }
      const earlier = await readOriginStorage(context, others, deadline)
      const shown = current === undefined || current.localStorage.length === 0 ? [] : [current]
      return { cookies, origins: [...shown, ...earlier] }
    } catch (error) {
      throw this.#operationError(captureCommand, error, timeoutMs)
    }
  }

  /**
   * Reads the page in Retest's world. A document about to be replaced is not read, since the browser would hold
   * the call until the new one commits. While the frame is on its way to another document, from the moment the page
   * asks for it, or once it sets off during the read, the reading says `navigating`, and `found` is empty: nothing was
   * read. An answer that does not answer each query once is refused: only Retest's own function answers, so it is a
   * fault of the browser.
   */
  async readPage(queries: readonly TextQuery[], timeoutMs: number): Promise<PageReading> {
    const started = monotonicClock()
    await this.#titles.settle(new Deadline(timeoutMs, { startedAt: started }))
    const blocked = this.#blocked(readCommand, false)
    if (blocked !== undefined) throw new BrowserError(blocked)
    const navigating = new AbortController()
    const stopListening = this.#navigationStarts.add(() => navigating.abort())
    try {
      if (this.#opening() === undefined) {
        const deadline = new Deadline(timeoutMs, { startedAt: started, signal: navigating.signal })
        const { found, title, body } = await this.#world.call(readPageFunction, [queries], readingSchema, deadline)
        if (found.length !== queries.length) {
          const source = { method: 'Runtime.callFunctionOn', sessionId: this.#session.id }
          throw new CdpInvalidResponseError(source, `it answered ${found.length} of ${queries.length} text queries`)
        }
        const titled = withTitle(pageTitleOf(title))
        return { url: this.#address(), ...titled, navigating: this.#opening() !== undefined, found, ...(body ? {} : { body: false }) }
      }
    } catch (error) {
      if (!navigating.signal.aborted) throw this.#operationError(readCommand, error, timeoutMs)
    } finally {
      stopListening()
    }
    return { url: this.#address(), navigating: true, found: [] }
  }

  onNavigation(listener: (navigation: PageNavigation) => void): () => void {
    return this.#navigations.add(listener)
  }

  /**
   * Arms the page for its next JavaScript dialog, which it then hands over instead of answering it. Armed at once, so
   * the action sent after this call cannot open a dialog Retest would answer itself.
   */
  armDialog(timeoutMs: number, signal?: AbortSignal): DialogArming {
    return this.#dialogs.arm(timeoutMs, signal)
  }

  /** Answers the dialog the page handed over, within `timeoutMs`. */
  answerDialog(id: string, reply: DialogReply, timeoutMs: number): Promise<RequestResult> {
    return this.#dialogs.answer(id, reply, timeoutMs)
  }

  /**
   * Adds a route to the page's routes, which its popups share, in place once Chrome holds the requests it matches. Sends
   * no input; a page that is lost or held by a dialog answers as a look does.
   */
  async addRoute(pattern: RoutePattern, answer: RouteAnswerRecord, timeoutMs: number): Promise<RequestResult> {
    return this.#changeRoutes(timeoutMs, (deadline) => this.#routes.add(pattern, answer, deadline))
  }

  /** Removes every route of the page's routes added with `pattern`, and says how many went. */
  async removeRoute(pattern: RoutePattern, timeoutMs: number): Promise<RouteRemoval> {
    return this.#changeRoutes(timeoutMs, (deadline) => this.#routes.remove(pattern, deadline))
  }

  /** Tells of each request a route matched whose answer Chrome refused, which the page failed in its place. */
  onRouteRefused(listener: (refusal: RouteRefusal) => void): () => void {
    return this.#routes.onRefused(listener)
  }

  async #changeRoutes<T extends RequestResult | RouteRemoval>(timeoutMs: number, change: (deadline: Deadline) => Promise<T>): Promise<T | { ok: false; failure: Failure }> {
    const command = 'change the routes'
    const blocked = this.#blocked(command, false)
    if (blocked !== undefined) return { ok: false, failure: blocked }
    try {
      return await change(new Deadline(timeoutMs))
    } catch (error) {
      return { ok: false, failure: this.#blocked(command, false) ?? failureFromError(error, { command, timeoutMs, inputSent: false }) }
    }
  }

  onUnwaitedDialog(listener: (dialog: UnwaitedDialog) => void): () => void {
    return this.#dialogs.onUnwaited(listener)
  }

  /**
   * Arms the page for the next page it opens, which it hands over set up as a page of its own and held before its first
   * document. A page whose popups Retest cannot reach refuses.
   */
  async armPopup(options: PopupWaitOptions): Promise<PopupArming> {
    if (this.#popups === undefined) return { ok: false, failure: { class: 'unsupported', message: 'Retest cannot reach the pages this window opens, so page.popup() has nothing to wait for.' } }
    const blocked = this.#blocked('wait for a popup', false)
    if (blocked !== undefined) return { ok: false, failure: blocked }
    return this.#popups.arm(options)
  }

  /**
   * Collects the page's console messages, runtime errors and network metadata from its own session. The collector's
   * listeners are added before its domains are enabled, so nothing after this call is missed. Sends no input.
   */
  async collectDiagnostics(sink: DiagnosticSink, timeoutMs: number): Promise<DiagnosticCollection> {
    const blocked = this.#blocked(collectCommand, false)
    if (blocked !== undefined) throw new BrowserError(blocked)
    const collector = new ChromiumCollector({ session: this.#session, mainFrameId: () => this.#mainFrameId, sink, answeredBy: (requestId, url) => this.#routes.answeredBy(requestId, url) })
    try {
      await collector.start(timeoutMs)
    } catch (error) {
      throw this.#operationError(collectCommand, error, timeoutMs)
    }
    return collector
  }

  /**
   * Names the session this page is, as the runner holds it: its id and the run, test, attempt and app that hold it. A
   * page is one session for its whole life, so naming it again with any other owner throws, run included; so does an
   * owner with an empty part, and an id that is not the attempt's and the app's.
   *
   * @example page.identify(appPage.session)
   */
  identify(session: SessionIdentity): void {
    const { sessionId, owner } = session
    const empty = ownerParts.filter((part) => owner[part] === '')
    if (empty.length > 0) throw new Error(`A session's owner names its run, test, attempt and app; this one names no ${empty.join(', ')}.`)
    const expected = formatSessionId(owner.attemptId, owner.app)
    if (sessionId !== expected) throw new Error(`A session of attempt ${owner.attemptId} and app ${owner.app} is ${expected}, not ${sessionId}.`)
    const known = this.#named
    if (known !== undefined) {
      if (sameOwner(known.owner, owner)) return
      throw new Error(`This page is session ${known.identity.sessionId} of ${describeOwner(known.owner)}; it cannot become session ${sessionId} of ${describeOwner(owner)}.`)
    }
    this.#named = {
      owner: Object.freeze({ ...owner }),
      identity: Object.freeze({ testId: owner.testId, attemptId: owner.attemptId, app: owner.app, sessionId }),
    }
  }

  /**
   * A frame source for the media process over this page's own session: Chrome's screencast of this page alone. Its
   * frames carry the page's own identity, as `identify` named it. The caller names the session it means to record, and a
   * page not yet named, or named as another session, gives a source that is unavailable and says why, so one page is
   * never recorded as another's session. Nothing is captured until it starts. Sends no input.
   */
  frameSource(identity: RecordIdentity, options?: ChromiumCaptureOptions): ChromiumFrameSource {
    const own = this.#named?.identity
    if (own === undefined) return new ChromiumFrameSource(this.#session, identity, options, `Retest has not named the session this page is, so it records nothing as ${identity.sessionId}.`)
    if (!sameSession(own, identity)) {
      const refused = `This page is session ${own.sessionId} of ${JSON.stringify(own.testId)}, not ${identity.sessionId} of ${JSON.stringify(identity.testId)}, so Retest records nothing of it as that session.`
      return new ChromiumFrameSource(this.#session, own, options, refused)
    }
    return new ChromiumFrameSource(this.#session, own, options)
  }

  dispose(timeoutMs: number): Promise<void> {
    this.#disposing ??= this.#dispose(new Deadline(timeoutMs))
    return this.#disposing
  }

  async #execute(command: BrowserCommand, { timeoutMs, signal, commandToken, dispatch }: Executing): Promise<CommandResult> {
    const startedAt = monotonicClock()
    const deadline = new Deadline(timeoutMs, { signal, startedAt })
    const described = this.#describe(command)
    try {
      await this.#titles.settle(deadline)
      signal?.throwIfAborted()
      const blocked = this.#blocked(described, false)
      if (blocked !== undefined) return { ok: false, failure: blocked }
      const result = await this.#run(command, deadline, dispatch, commandToken)
      if (result.ok) return result
      // A nested command can exhaust its allocation before this exact deadline. Only a timeout or a readiness
      // refusal that claims this whole budget is held through the remaining fraction.
      if (!stopped(signal) && waitedWholeBudget(result.failure, timeoutMs)) {
        await outlast(startedAt + timeoutMs, signal)
        if (signal !== undefined && stopped(signal)) return { ok: false, failure: commandStopped(described, dispatch.sent, signal.reason) }
      }
      return { ok: false, failure: this.#blocked(described, dispatch.sent) ?? result.failure }
    } catch (error) {
      if (error instanceof CdpTimeoutError) await outlast(startedAt + timeoutMs, signal)
      if (signal?.aborted === true) return { ok: false, failure: commandStopped(described, dispatch.sent, signal.reason) }
      if (error instanceof FrameError) return { ok: false, failure: this.#blocked(described, dispatch.sent) ?? error.failure(described, dispatch.sent) }
      const failure = this.#blocked(described, dispatch.sent) ?? failureFromError(error, { command: described, timeoutMs, inputSent: dispatch.sent })
      return { ok: false, failure }
    }
  }

  async #run(command: BrowserCommand, deadline: Deadline, dispatch: Dispatch, commandToken: number | undefined): Promise<CommandResult> {
    switch (command.kind) {
      case 'goto':
        return this.#goto(command.url, deadline, dispatch, commandToken)
      case 'reload':
      case 'goBack':
      case 'goForward':
        return this.#history(command.kind, deadline, dispatch, commandToken)
      case 'observe': {
        const waitedMs = command.after === undefined ? 0 : await this.#awaitChange(command.after, deadline)
        const world = this.#worldOf(command.locator)
        const read = await this.#readDocument(world, deadline, (reading) => observe(world, command.locator, reading))
        if ('opening' in read) return { ok: false, failure: unreadWhileOpening(this.#describe(command), read.opening, deadline) }
        const { value: observed, changes } = read
        if ('invalid' in observed) return { ok: false, failure: invalidSelector(observed.invalid, command.locator, undefined) }
        if ('shadow' in observed) return { ok: false, failure: shadowRefused(observed.shadow, command.locator, undefined) }
        return { ok: true, kind: 'observe', observation: observed.observation, page: observed.page, changes, ...(waitedMs > 0 ? { waitedMs } : {}) }
      }
      case 'observePage':
        return this.#observePage(command.after, deadline)
      case 'observeLayout':
        return this.#observeLayout(command, deadline)
      case 'observeTree':
        return this.#observeTree(deadline)
      case 'close':
        return closePage({ session: this.#session, dialogs: this.#dialogs, deadline, dispatch })
      case 'press':
        return this.#pressKey(command, deadline, dispatch, commandToken)
      case 'tap':
        if (!this.#touch) return { ok: false, failure: noTouchScreen(command) }
        return this.#pointer(command, 'tap', deadline, dispatch, commandToken)
      case 'click':
        return this.#pointer(command, this.#pointerInput(), deadline, dispatch, commandToken)
      case 'clickAt':
        return this.#clickAt(command, deadline, dispatch, commandToken)
      case 'hover': {
        const input = (target: ReadyTarget) => moveTo(this.#session, pointOf(target.point), deadline, dispatch)
        return pointed('hover', await this.#act({ locator: command.locator, intent: { action: 'hover', multiline: false }, input, commandToken }, deadline))
      }
      case 'fill': {
        const { locator, secret, allowedOrigins, passwordOnly } = command
        const intent: GuardedIntent = {
          action: 'fill',
          multiline: /[\n\r]/.test(command.value),
          ...(secret === undefined ? {} : { secret }),
          ...(allowedOrigins === undefined ? {} : { allowedOrigins }),
          ...(passwordOnly === undefined ? {} : { passwordOnly }),
        }
        const input = () => replaceSelection(this.#session, command.value, deadline, dispatch)
        return passed('fill', await this.#act({ locator, intent, input, commandToken }, deadline))
      }
      case 'select':
        return this.#select(command, deadline, dispatch, commandToken)
      case 'check':
      case 'uncheck':
        return this.#check(command, deadline, dispatch, commandToken)
      case 'scroll':
        return this.#scroll(command, deadline, dispatch, commandToken)
      case 'setInputFiles':
        if (inFrame(command.locator)) return { ok: false, failure: notInFrames(this.#describe(command)) }
        return setInputFiles({ world: this.#world, session: this.#session, pendingNavigation: () => this.#opening() }, command, deadline, dispatch)
      case 'setChooserFiles':
        return this.#choosers.setFiles(command, this.#world, deadline, dispatch)
      case 'dragTo': {
        const page = { session: this.#session, world: this.#world, touch: this.#touch, pendingNavigation: () => this.#opening() }
        return dragTo({ ...page, delivering: (work) => this.#causes.delivering(commandToken, work) }, command, deadline, dispatch)
      }
    }
  }

  // Page.navigate raises no request, so a navigation it starts is the goto's (fact F12). The page it loaded is
  // read after load, and a page too busy to answer keeps only its address.
  async #goto(url: string, deadline: Deadline, dispatch: Dispatch, commandToken: number | undefined): Promise<CommandResult> {
    const result = await this.#causes.opening(commandToken, () => navigate(this.#navigationContext(), url, deadline, dispatch))
    return this.#withLoadedPage(result, deadline)
  }

  // A reload and a move through the history are the test's own navigations, as a goto is.
  async #history(kind: 'reload' | Traversal, deadline: Deadline, dispatch: Dispatch, commandToken: number | undefined): Promise<CommandResult> {
    const context = this.#navigationContext()
    const result = await this.#causes.opening(commandToken, () => (kind === 'reload' ? reload(context, deadline, dispatch) : traverse(context, kind, deadline, dispatch)))
    return this.#withLoadedPage(result, deadline)
  }

  #navigationContext(): NavigationContext {
    return {
      session: this.#session,
      baseUrl: this.#baseUrl,
      mainFrameId: () => this.#mainFrameId,
      currentUrl: () => this.#url,
      proxyServer: this.#proxyServer,
      opened: (loaderId: string) => this.#causes.opened(loaderId),
    }
  }

  async #withLoadedPage(result: CommandResult, deadline: Deadline): Promise<CommandResult> {
    if (!result.ok || !isNavigationKind(result.kind) || !('url' in result)) return result
    return { ...result, page: await this.#loadedPage(result.url, deadline) }
  }

  // The page's address and title as `readPage` reads them. While another document is on its way, the look reads that
  // one once it is there, as every look does. A title is empty, not unknown, on a page that has none.
  async #observePage(after: ObserveAfter | undefined, deadline: Deadline): Promise<CommandResult> {
    const waitedMs = after === undefined ? 0 : await this.#awaitChange(after, deadline)
    const blocked = this.#blocked(readCommand, false)
    if (blocked !== undefined) return { ok: false, failure: blocked }
    const read = await this.#readDocument(this.#world, deadline, (reading) => this.#lookAtPage(reading))
    if ('opening' in read) return { ok: false, failure: unreadWhileOpening(readCommand, read.opening, deadline) }
    const { value: observation, changes } = read
    const base = this.#baseUrl === undefined ? null : URL.parse(this.#baseUrl)
    const baseUrl = base === null || !isWebUrl(base) ? {} : { baseUrl: originAndPath(base) }
    const url = this.#address()
    const title = observation.title === null ? undefined : pageTitleOf(observation.title)
    const page = url === undefined ? {} : { page: title === undefined ? { url } : { url, title } }
    return { ok: true, kind: 'observePage', observation, ...baseUrl, changes, ...(waitedMs > 0 ? { waitedMs } : {}), ...page }
  }

  // A layout look measures the page as it stands, and the elements the command names, in one call of Retest's world.
  async #observeLayout(command: Extract<BrowserCommand, { kind: 'observeLayout' }>, deadline: Deadline): Promise<CommandResult> {
    const waitedMs = command.after === undefined ? 0 : await this.#awaitChange(command.after, deadline)
    const measured = [command.locator, command.other].filter((locator) => locator !== undefined)
    const apart = framesApart(measured, this.#describe(command))
    if (apart !== undefined) return { ok: false, failure: apart }
    const world = this.#worldOf(command.locator)
    const measuring = await this.#readDocument(world, deadline, (reading) => readLayout(world, command, reading))
    if ('opening' in measuring) return { ok: false, failure: unreadWhileOpening(this.#describe(command), measuring.opening, deadline) }
    const { value: read, changes } = measuring
    if ('invalid' in read) return { ok: false, failure: invalidSelector(read.invalid, read.locator, undefined) }
    if ('shadow' in read) return { ok: false, failure: shadowRefused(read.shadow, read.locator, undefined) }
    return { ok: true, kind: 'observeLayout', observation: read.look, page: read.page, changes, ...(waitedMs > 0 ? { waitedMs } : {}) }
  }

  // A look at the whole page reads the document the main frame holds once no other is on its way, as every look does,
  // with the documents of the frames inside it, each through the session that reaches it.
  async #observeTree(deadline: Deadline): Promise<CommandResult> {
    const source: TreeSource = { session: this.#session, mainFrameId: () => this.#mainFrameId, frameTarget: (frameId, within) => this.#frames.targetOf(frameId, within) }
    const read = await this.#readDocument(this.#world, deadline, (reading) => readPageTree(source, reading))
    if ('opening' in read) return { ok: false, failure: unreadWhileOpening(treeCommand, read.opening, deadline) }
    const url = this.#address()
    return { ok: true, kind: 'observeTree', observation: read.value, changes: read.changes, ...(url === undefined ? {} : { page: { url } }) }
  }

  // One call of Retest's world in the document `frame` leads to, the page's own for none, which must be the document whose
  // world drew the token `expected`: the node's key there, and where each locator's matches list it.
  async #placeNode(frame: readonly FrameRecipe[], expected: string, node: number, locators: readonly LocatorRecipe[], deadline: Deadline): Promise<DocumentPlace> {
    const world = this.#worldOf(frame.length === 0 ? undefined : { ...everyElement, frame: [...frame] })
    const read = await this.#readDocument(world, deadline, (reading) => world.call(placeNodeFunction, nodeArguments(node, locators, [expected]), placedNodeSchema, reading))
    if ('opening' in read) return { ok: false, failure: unreadWhileOpening(placeCommand, read.opening, deadline) }
    const answer = read.value
    switch (answer.status) {
      case 'document':
        return { ok: true, found: false, gone: 'document' }
      case 'gone':
        return { ok: true, found: false, gone: 'element' }
      case 'invalid':
      case 'shadow': {
        const named = locators[answer.query]
        if (named === undefined) throw new Error("Retest's look for a node named a locator it was not given")
        return { ok: false, failure: answer.status === 'invalid' ? invalidSelector(answer, named, undefined) : shadowRefused(answer.host, named, undefined) }
      }
      case 'placed':
        if (answer.places.length !== locators.length) throw new Error(`Retest's look for a node answered ${answer.places.length} places for ${locators.length} locators`)
        return { ok: true, found: true, key: answer.key, places: answer.places }
    }
  }

  // The page's whole address and title, as the page has them, for `toHaveURL` and `toHaveTitle`; the page facts keep
  // origin and path.
  async #lookAtPage(deadline: Deadline): Promise<PageObservation> {
    const { url, title, cut } = await this.#world.call(pageLookFunction, [], pageLookSchema, deadline)
    return cut.length === 0 ? { url, title } : { url, title, cut }
  }

  async #loadedPage(url: string, deadline: Deadline): Promise<PageFacts> {
    if (this.#opening() !== undefined) return { url }
    try {
      const budget = new Deadline(Math.min(loadedPageReadMs, deadline.remainingMs), { signal: deadline.signal })
      return pageFactsOf(await this.#world.call(pageFactsFunction, [], documentFactsSchema, budget))
    } catch {
      return { url }
    }
  }

  // A double click is readied, checked, pinned and guarded once, as one click is, then pressed twice at that point. A
  // first click that sets the page off to another document has its second press held back.
  async #pointer(command: PointerAction, action: Pointer, deadline: Deadline, dispatch: Dispatch, commandToken: number | undefined): Promise<CommandResult> {
    const intent = pressIntent(action, command)
    const clicks = command.kind === 'click' ? command.clickCount : undefined
    if (clicks === 2 && action === 'tap') return { ok: false, failure: doubleTapRefused(describeAction(intent, command.locator)) }
    const second: SecondPress = { heldBack: false }
    const input = (target: ReadyTarget, world: PageWorld) => this.#press(action, target, clicks ?? 1, { deadline, dispatch, world, second })
    const acted = await this.#act({ locator: command.locator, intent, input, commandToken }, deadline)
    return pointed(action, second.heldBack ? heldBackAnswer(acted, describeAction(intent, command.locator)) : acted)
  }

  // A press at a point looks for no element: once no other document is on its way, the guard of the document the page
  // holds is armed for input any of its elements may take, and the press goes to whatever the page draws there. On a
  // page that emulates a touch screen it is a tap there, as every click is. A double one holds back its second press
  // as a double click does.
  async #clickAt(command: PointAction, deadline: Deadline, dispatch: Dispatch, commandToken: number | undefined): Promise<CommandResult> {
    const action = this.#pointerInput()
    const intent = pressIntent(action, command)
    if (command.clickCount === 2 && action === 'tap') return { ok: false, failure: doubleTapRefused(describeAction(intent, undefined)) }
    const second: SecondPress = { heldBack: false }
    const input = (target: ReadyTarget, world: PageWorld) => this.#press(action, target, command.clickCount ?? 1, { deadline, dispatch, world, second })
    const acted = await this.#act({ locator: undefined, intent, input, commandToken }, deadline)
    return pointed('clickAt', second.heldBack ? heldBackAnswer(acted, describeAction(intent, undefined)) : acted)
  }

  #press(action: Pointer, target: ReadyTarget, clicks: 1 | 2, { deadline, dispatch, world, second }: Pressing): Promise<void> {
    const point = pointOf(target.point)
    if (action === 'tap') return tapAt(this.#session, point, deadline, dispatch)
    if (clicks === 1) return clickAt(this.#session, point, deadline, dispatch)
    const opened = this.#documentsOpened
    const again = async (): Promise<boolean> => {
      const left = await this.#leftDocument(opened, world, target, deadline)
      second.heldBack = left
      return !left
    }
    return clickAt(this.#session, point, deadline, dispatch, { count: 2, again })
  }

  // Whether the page set off for another document, or opened one, since `opened` documents had committed: as the page
  // was told of the main frame and of the frames on the way to the element, and then as the guard of the document the
  // press went to heard it, or that document has gone. That document is asked last, and only when nothing told says so
  // already, since its answer comes after every event the page sent before it. A second press would land on whatever
  // that other document draws.
  async #leftDocument(opened: number, world: PageWorld, target: ReadyTarget, deadline: Deadline): Promise<boolean> {
    const told = (): boolean => this.#documentsOpened !== opened || this.#opening() !== undefined || (world instanceof FrameWorld && world.pendingNavigation() !== undefined)
    if (told()) return true
    const setOff = target.token !== null && (await pageSetOff(world, { document: target.context, token: target.token }, deadline))
    return setOff || told()
  }

  // The parent has read the key already. It is read again here because the parsed key is what the browser is sent.
  async #pressKey(command: Extract<BrowserCommand, { kind: 'press' }>, deadline: Deadline, dispatch: Dispatch, commandToken: number | undefined): Promise<CommandResult> {
    const parsed = parseKey(command.key)
    if (!parsed.ok) return { ok: false, failure: parsed.failure }
    const { locator, key } = command
    const input = () => pressKey(this.#session, parsed.key, deadline, dispatch)
    const intent: GuardedIntent = { action: 'press', key, strokes: keyStrokes(parsed.key), multiline: false }
    return passed('press', await this.#act({ locator, intent, input, commandToken }, deadline))
  }

  // Clicks the control, or its label when it is hidden, once, then waits for the state it asked for.
  async #check(command: Extract<BrowserCommand, { kind: 'check' | 'uncheck' }>, deadline: Deadline, dispatch: Dispatch, commandToken: number | undefined): Promise<CommandResult> {
    const { kind, locator } = command
    const pointer = this.#pointerInput()
    const intent = { action: kind, pointer, multiline: false }
    const send = pointer === 'tap' ? tapAt : clickAt
    const input = (target: ReadyTarget) => send(this.#session, pointOf(target.point), deadline, dispatch)
    const acted = await this.#act({ locator, intent, input, commandToken }, deadline)
    if (!acted.ok) return acted
    if (acted.kind === 'unchanged') return { ok: true, kind, changed: false, page: acted.page }
    const failure = await awaitCheckedState({ world: this.#worldOf(locator), locator, intent, via: acted.via, deadline })
    if (failure !== undefined) return { ok: false, failure }
    return { ok: true, kind, changed: true, ...(acted.via === undefined ? {} : { via: acted.via }), page: acted.page }
  }

  // The one delta a test gives is in CSS pixels. A browser that reads a wheel's delta in the viewport's own pixels
  // scrolls it divided by the visual viewport's scale, as a zoomed-out mobile page shows, so that browser is sent the
  // delta multiplied by it; one that reads CSS pixels is sent the delta as it is (wheel-delta.ts).
  async #scroll(command: Extract<BrowserCommand, { kind: 'scroll' }>, deadline: Deadline, dispatch: Dispatch, commandToken: number | undefined): Promise<CommandResult> {
    const problem = scrollProblem(command)
    if (problem !== undefined) return { ok: false, failure: problem }
    const input = ({ point, scale }: ReadyTarget) =>
      wheelAt(this.#session, pointOf(point), wheelDelta(command, scale, this.#wheelUnits), deadline, dispatch)
    const acted = await this.#act({ locator: command.locator, intent: { action: 'scroll', multiline: false }, input, commandToken }, deadline)
    return passed('scroll', acted)
  }

  // Chrome draws a select's list outside the page, where input cannot reach it (fact F3), so a select is chosen with
  // the keyboard while it is closed. A look finds the select ready and plans the keys that choose the options; each key
  // is then readied and guarded as a press on the select, and the selection is read until it is the one asked for.
  async #select(command: Extract<BrowserCommand, { kind: 'select' }>, deadline: Deadline, dispatch: Dispatch, commandToken: number | undefined): Promise<CommandResult> {
    const problem = optionChoicesProblem(command.choices)
    if (problem !== undefined) return { ok: false, failure: problem }
    const { locator } = command
    const intent = selectIntent(command)
    for (;;) {
      const target = await waitUntilActionable({ world: this.#worldOf(locator), locator, intent, deadline, pendingNavigation: () => this.#opening() })
      if (!target.ok) return target
      if (target.kind === 'unchanged') return { ok: true, kind: 'select', changed: false, page: target.page }
      if (this.#opening() !== undefined) continue
      if (target.plan === null) throw new Error("Retest's page script readied a select without the keys that choose it")
      const typed = await this.#typeSelection({ locator, intent, plan: target.plan, document: target.context, commandToken }, deadline, dispatch)
      // The page opened another document before the first key went, so the select is looked at and planned there.
      if (typed !== undefined) return typed
    }
  }

  // A select's own quiet second comes first, so no earlier key joins the type-ahead. Its keys carry times a millisecond
  // apart, so Chrome reads them as typed together however long each took to ready. The toggles of a select that takes
  // several have no type-ahead, and no times.
  // A plan belongs to the select in one document. A key never goes to a select another document holds, even one the
  // locator matches, so once a key has gone and the page opens another document, Retest types no more. Undefined when
  // the page opened another document before any key went.
  async #typeSelection({ locator, intent, plan, document, commandToken }: Typing, deadline: Deadline, dispatch: Dispatch): Promise<CommandResult | undefined> {
    const typeAhead = plan.keys.some((planned) => !planned.toggle)
    const quietMs = Math.min(plan.quietMs, deadline.remainingMs)
    if (quietMs > 0) await sleep(quietMs, undefined, { signal: deadline.signal })
    const startedAt = typeAhead ? Date.now() / 1000 : undefined
    let sent = 0
    let token: number | null = null
    const heard: (Selection | undefined)[] = []
    for (const [index, planned] of plan.keys.entries()) {
      const typed: KeysTyped = { locator, intent, sent: index, of: plan.keys.length, heard: lastHeard(heard) }
      if (token !== null && (await pageSetOff(this.#worldOf(locator), { document, token }, deadline))) return selectionLeft(typed)
      const key = plannedKey(planned)
      const at = startedAt === undefined ? undefined : startedAt + sent / 1000
      sent += 2 * keyStrokes(key)
      const typing: GuardedIntent = { ...intent, typing: { strokes: keyStrokes(key) } }
      const acting = { locator, intent: typing, input: () => pressKey(this.#session, key, deadline, dispatch, at), commandToken }
      const seeing = await this.#actSeeing(acting, document, deadline)
      if (!('target' in seeing)) return index === 0 ? undefined : selectionLeft(typed)
      const { target, verdict } = seeing
      if (!target.ok) return index === 0 ? target : { ok: false, failure: selectionCut(typed, target.failure) }
      if (target.kind === 'unchanged') return { ok: true, kind: 'select', changed: index > 0, page: target.page }
      token = target.token
      heard.push(verdict?.kind === 'seen' ? verdict.selection : undefined)
    }
    return this.#awaitSelection({ locator, intent, document, heard: lastHeard(heard) }, deadline)
  }

  // Retest never types again: a select that took the keys and holds other options fails once the action's time is up.
  // A select its own change took off the page, often with the document it was in, holds what the guard read as that
  // change arrived.
  async #awaitSelection({ locator, intent, document, heard }: AwaitedSelection, deadline: Deadline): Promise<CommandResult> {
    let last: Selection | undefined
    for (let attempt = 0; ; attempt += 1) {
      const finalRead = deadline.reached
      let read: Selection | undefined
      try {
        read = await readSelection(this.#worldOf(locator), { locator, choices: intent.choices, document }, deadline)
      } catch (error) {
        // The time ran out during a read, so the previous read is the latest there is.
        if (!(error instanceof CdpTimeoutError)) throw error
        if (finalRead && last === undefined) throw error
        if (finalRead) break
        await waitBeforeRead(deadline, Math.min(firstSelectionPauseMs * 2 ** attempt, maxSelectionPauseMs))
        continue
      }
      const gone = read === undefined || read.status === 'lost'
      if (gone && heard?.status === 'selected') return { ok: true, kind: 'select', changed: true, page: heard.page }
      if (read === undefined) return selectionLeft({ locator, intent, sent: 0, of: 0, heard })
      last = read
      if (last.status === 'selected') return { ok: true, kind: 'select', changed: true, page: last.page }
      if (finalRead) break
      await waitBeforeRead(deadline, Math.min(firstSelectionPauseMs * 2 ** attempt, maxSelectionPauseMs))
    }
    return { ok: false, failure: selectionStayed(locator, intent, last) }
  }

  // Input goes to whatever document the frame holds when the browser processes it. A navigation the browser
  // began after the page's ready answer would take it into the document it opens, so such a target is let go,
  // and the element is looked for again once that navigation is over.
  async #act(acting: Acting, deadline: Deadline): Promise<ActionTarget> {
    const seeing = await this.#actSeeing(acting, undefined, deadline)
    if (!('target' in seeing)) throw new Error("Retest's action moved on from a document it was not bound to")
    return seeing.target
  }

  // As `#act`, with what the guard saw of input that went. Bound to `document`, it sends nothing once the page holds
  // another document, however well the element there matches, and says the page moved on.
  async #actSeeing({ locator, intent, input, commandToken }: Acting, document: number | undefined, deadline: Deadline): Promise<Seeing | MovedOn> {
    const world = this.#worldOf(locator)
    // A frame on the element's path that is opening another document would take the input there, as the page would.
    const pendingNavigation = () => this.#opening() ?? (world instanceof FrameWorld ? world.pendingNavigation() : undefined)
    const wait = { world, locator, intent, deadline, pendingNavigation }
    for (;;) {
      const target = await waitUntilActionable(wait)
      if (!target.ok) return { target, verdict: undefined }
      const elsewhere = document !== undefined && target.context !== document
      if (target.kind === 'unchanged') return elsewhere ? { movedOn: true } : { target, verdict: undefined }
      const guard = guardOf(target)
      if (elsewhere) {
        await disarmGuard(world, guard, deadline)
        return { movedOn: true }
      }
      if (pendingNavigation() !== undefined) {
        await disarmGuard(world, guard, deadline)
        continue
      }
      const verdict = await this.#causes.delivering(commandToken, () => guardInput(world, guard, deadline, () => input(target, world)))
      const failure = guardFailure(verdict, intent, locator)
      return { target: failure === undefined ? target : { ok: false, failure }, verdict }
    }
  }

  // A page that emulates a touch screen taps wherever a person would click.
  #pointerInput(): Pointer {
    return this.#touch ? 'tap' : 'click'
  }

  // The world a locator's elements are found in: the frame its frame path names, or the page's own document.
  #worldOf(locator: LocatorRecipe | undefined): PageWorld {
    return inFrame(locator) ? this.#frames.world(locator) : this.#world
  }

  #address(): string | undefined {
    return this.#url === undefined ? undefined : originAndPath(this.#url)
  }

  // The current document's own storage is read in its world, where the page keeps writing it.
  async #currentStorage(deadline: Deadline): Promise<StoredOrigin | undefined> {
    const url = this.#url
    if (url === undefined || !this.#origins.has(url.origin)) return undefined
    return (await readLocalStorage(this.#world, deadline)) ?? undefined
  }

  // A page that crashed, closed or is held by a dialog stops answering, which says nothing about how fast it is.
  #blocked(command: string, inputSent: boolean): Failure | undefined {
    if (this.#lostReason !== undefined) return connectionEnded(command, inputSent, this.#lostReason)
    const held = this.#dialogs.held
    if (held !== undefined) return heldByDialog(command, held.type, inputSent)
    return undefined
  }

  #describe(command: BrowserCommand): string {
    switch (command.kind) {
      case 'goto': {
        const target = URL.parse(command.url, this.#baseUrl)
        return `open ${target === null ? JSON.stringify(command.url) : originAndPath(target)}`
      }
      case 'reload':
        return 'reload the page'
      case 'goBack':
        return 'go back'
      case 'goForward':
        return 'go forward'
      case 'observe':
        return `read ${describeLocator(command.locator)}`
      case 'observePage':
        return readCommand
      case 'observeTree':
        return treeCommand
      case 'observeLayout':
        return command.locator === undefined ? "measure the page's layout" : `measure ${describeLocator(command.locator)}`
      case 'close':
        return 'close the page'
      case 'hover':
        return `hover ${describeLocator(command.locator)}`
      case 'click':
        return describeAction(pressIntent(this.#pointerInput(), command), command.locator)
      case 'clickAt':
        return describeAction(pressIntent(this.#pointerInput(), command), undefined)
      case 'fill': {
        const { secret } = command
        return `fill ${describeLocator(command.locator)}${secret === undefined ? '' : ` with ${secretPlaceholder(secret)}`}`
      }
      case 'tap':
        return `tap ${describeLocator(command.locator)}`
      case 'press':
        return describeAction({ action: 'press', key: command.key, strokes: 1, multiline: false }, command.locator)
      case 'select':
        return describeAction(selectIntent(command), command.locator)
      case 'check':
      case 'uncheck':
      case 'scroll':
        return describeAction({ action: command.kind, pointer: this.#pointerInput(), multiline: false }, command.locator)
      case 'setInputFiles':
        return `set the files of ${describeLocator(command.locator)}`
      case 'setChooserFiles':
        return 'give the file picker files'
      case 'dragTo':
        return `drag ${describeLocator(command.locator)} to ${describeLocator(command.target)}`
    }
  }

  // Waits for the document to change past `after.changes`, or for `after.waitMs`, within the command's time. A page
  // that is lost or closed meanwhile wakes the wait, so the look that follows reports that instead of waiting on.
  async #awaitChange(after: ObserveAfter, deadline: Deadline): Promise<number> {
    const waitMs = Math.min(after.waitMs, deadline.remainingMs)
    if (this.#changes > after.changes || waitMs <= 0 || this.#lostReason !== undefined) return 0
    const startedAt = Date.now()
    await awaitWake(this.#changeWaiters, waitMs, deadline.signal)
    return Date.now() - startedAt
  }

  // The document the main frame is on its way to, from the moment the page asks for it until it commits or the browser
  // gives it up, or undefined while the frame holds the document it shows.
  #opening(): PendingNavigation | undefined {
    return this.#pendingNavigation ?? this.#requestedNavigation
  }

  // While the main frame is on its way to another document, a look reads nothing: this waits, within the look's time,
  // until that document commits or the browser gives the navigation up, and gives the navigation still on its way when
  // the time is up. Nothing is waited for when no navigation is under way. A page lost, or a look stopped, waits no more,
  // and its read says so.
  async #awaitDocument(deadline: Deadline): Promise<PendingNavigation | undefined> {
    for (;;) {
      const opening = this.#opening()
      if (opening === undefined || this.#lostReason !== undefined || deadline.signal?.aborted === true) return undefined
      if (deadline.reached) return opening
      await awaitWake(this.#documentWaiters, deadline.waitToEndMs, deadline.signal)
    }
  }

  /**
   * A look's read of the document the main frame holds, once no other is on its way. A navigation the page asks for or
   * the browser begins during the read throws the read away, since it read the document being left, and the look reads
   * the one that arrives instead. A read made in a frame while that frame, or one around it, was on its way to another
   * document is thrown away the same way, and made again once that document is there. `changes` is the page's count as
   * the read began, so a change during it is seen by the next look. When the time runs out first, it gives the
   * navigation still on its way.
   */
  async #readDocument<T>(world: PageWorld, deadline: Deadline, read: (deadline: Deadline) => Promise<T>): Promise<DocumentRead<T>> {
    for (;;) {
      const opening = await this.#awaitDocument(deadline)
      if (opening !== undefined) return { opening }
      const changes = this.#changes
      const leaving = new AbortController()
      const stopListening = this.#navigationStarts.add(() => leaving.abort())
      let value: T
      try {
        const signal = deadline.signal === undefined ? leaving.signal : AbortSignal.any([deadline.signal, leaving.signal])
        value = await read(new Deadline(deadline.remainingMs, { signal }))
      } catch (error) {
        if (!leaving.signal.aborted || deadline.signal?.aborted === true) throw error
        continue
      } finally {
        stopListening()
      }
      if (!(world instanceof FrameWorld) || world.pendingNavigation() === undefined) return { value, changes }
      const framed = await awaitFrames(world, deadline)
      if (framed !== undefined) return { opening: framed }
    }
  }

  #changed(): void {
    this.#changes += 1
    for (const wake of [...this.#changeWaiters]) wake()
  }

  // A page that is lost or closed wakes every look that waits, so each reports that instead of waiting on.
  #wake(): void {
    for (const wake of [...this.#changeWaiters]) wake()
    this.#documentArrived()
  }

  // The navigation the looks waited out ended, or the page asked for one the browser will now never begin.
  #documentArrived(): void {
    for (const wake of [...this.#documentWaiters]) wake()
  }

  // The navigation the page asked for will not begin: what it asked for went another way, or the page stayed.
  #requestGone(): void {
    this.#requestedNavigation = undefined
    this.#documentArrived()
  }

  async #dispose(deadline: Deadline): Promise<void> {
    this.#lostReason ??= 'the page was closed'
    this.#downloads?.close()
    this.#routes.dispose()
    this.#dialogs.lost('the page was closed')
    this.#popups?.lost('the page was closed')
    this.#titles.dispose()
    this.#wake()
    if (this.#connection.closeReason !== undefined) return
    // A popup shares its opener's context: the pages it opened while nothing waited close first, then its own target.
    if (this.#popupTarget !== undefined) {
      await this.#popups?.disposeUnwaited(deadline)
      return disposeTarget(this.#connection, this.#session, this.#popupTarget, deadline)
    }
    try {
      const params = { browserContextId: this.#browserContextId }
      await this.#connection.send('Target.disposeBrowserContext', params, sendOptions(deadline))
    } catch (error) {
      // A browser that went away took the context with it.
      if (error instanceof CdpDisconnectedError || error instanceof CdpClosedError) return
      throw new BrowserError(
        { class: 'cleanup_failed', message: `Could not close the page's browser context: ${errorMessage(error)}` },
        { cause: error },
      )
    }
  }

  // Turns an error from a browser call outside `execute`, which reads the page and sends no input, into its failure.
  // A timeout names the budget the caller gave.
  #operationError(command: string, error: unknown, timeoutMs: number): unknown {
    if (error instanceof BrowserError) return error
    const blocked = this.#blocked(command, false)
    if (blocked !== undefined) return new BrowserError(blocked, { cause: error })
    if (error instanceof CdpDisconnectedError || error instanceof CdpClosedError) {
      return new BrowserError(connectionEnded(command, false, error.reason), { cause: error })
    }
    if (error instanceof CdpTimeoutError) {
      const message = `Could not ${command} within ${timeoutMs} ms.`
      return new BrowserError({ class: 'timeout', message }, { cause: error })
    }
    return error
  }

  #frameNavigated(params: unknown): void {
    const { frame } = readProtocol(frameNavigatedSchema, params, { method: 'Page.frameNavigated', sessionId: this.#session.id })
    if (frame.parentId !== undefined) return
    this.#documentsOpened += 1
    this.#mainFrameId = frame.id
    this.#pendingNavigation = undefined
    this.#requestedNavigation = undefined
    this.#world.reset()
    if (this.#heldFirstDocument) this.#rerunScripts()
    this.#changed()
    this.#documentArrived()
    this.#moveTo(frame.url, frame.loaderId)
  }

  // Sent as the first document commits, before any later call into it, so a command finds its scripts in place. A
  // document that goes first takes the reused window with it, and the next one runs Retest's scripts from its start.
  #rerunScripts(): void {
    this.#heldFirstDocument = false
    this.#world.call(rerunScriptsFunction, [], s.boolean(), new Deadline(rerunScriptsMs)).catch(() => undefined)
  }

  // The page asked for a navigation of the main frame in its own tab: the request the cause of a navigation rests on.
  // Chrome tells it as the page asks, before it answers any later call into the page, but begins a form's submission
  // only in a later task, after the click that sent it has answered. From the request until the navigation begins, or
  // the browser drops it, the main frame is on its way to the document it asked for.
  #navigationRequested(params: unknown): void {
    const source = { method: 'Page.frameRequestedNavigation', sessionId: this.#session.id }
    const { frameId, url, disposition } = readProtocol(requestedSchema, params, source)
    if (frameId !== this.#mainFrameId || disposition !== 'currentTab') return
    this.#causes.requested(url)
    this.#requestedNavigation = { url }
    this.#navigationStarts.emit(url)
  }

  // The browser has begun a navigation of the main frame. Its document replaces the current one when it commits,
  // unless the browser gives it up first, as it does a 204 or a download, or begins another in its place.
  #navigationStarted(params: unknown): void {
    const source = { method: 'Page.frameStartedNavigating', sessionId: this.#session.id }
    const { frameId, url, loaderId, navigationType } = readProtocol(navigatingSchema, params, source)
    if (frameId !== this.#mainFrameId || withinDocument.has(navigationType)) return
    this.#pendingNavigation = { url }
    if (this.#requestedNavigation?.url === url) this.#requestedNavigation = undefined
    this.#causes.started(url, loaderId)
    this.#navigationStarts.emit(url)
  }

  // The main frame stopped loading with nothing committed since the navigation began: the browser gave it up, and
  // a request it had not started by now it never will.
  #loadingStopped(params: unknown): void {
    const { frameId } = readProtocol(frameSchema, params, { method: 'Page.frameStoppedLoading', sessionId: this.#session.id })
    if (frameId !== this.#mainFrameId) return
    this.#pendingNavigation = undefined
    this.#requestedNavigation = undefined
    this.#causes.stoppedLoading()
    this.#documentArrived()
  }

  // The page's own scheduling of a navigation of the main frame ended: Chrome tells it after the navigation began, and
  // as the only sign of one it dropped, as when a `beforeunload` kept the page.
  #scheduleCleared(params: unknown): void {
    const { frameId } = readProtocol(frameSchema, params, { method: 'Page.frameClearedScheduledNavigation', sessionId: this.#session.id })
    if (frameId === this.#mainFrameId) this.#requestGone()
  }

  #lifecycle(params: unknown): void {
    const { frameId, loaderId, name } = readProtocol(lifecycleSchema, params, { method: 'Page.lifecycleEvent', sessionId: this.#session.id })
    if (frameId === this.#mainFrameId && name === 'DOMContentLoaded') this.#titles.contentLoaded(loaderId)
  }

  #navigatedWithinDocument(params: unknown): void {
    const source = { method: 'Page.navigatedWithinDocument', sessionId: this.#session.id }
    const { frameId, url } = readProtocol(sameDocumentSchema, params, source)
    if (frameId !== this.#mainFrameId) return
    // A navigation the page asked for that the page's own Navigation API took within the document opens no other.
    this.#requestGone()
    this.#moveTo(url, undefined)
  }

  // The main frame as the page found it before it heard its events: the document it held before Retest set it up, as an
  // app's own window may, whose origin is not one the main frame opened.
  #startFrom(frame: { id: string; url: string }): void {
    if (frame.id !== this.#mainFrameId) {
      this.#mainFrameId = frame.id
      this.#world.reset()
    }
    this.#url = URL.parse(frame.url) ?? undefined
  }

  // The main frame as a read found it, when no event told of the document it holds: its address is the page's from now
  // on. No navigation is told for it, since nobody saw it commit.
  #holdFrame(frame: { id: string; url: string }): void {
    if (frame.id !== this.#mainFrameId) {
      this.#mainFrameId = frame.id
      this.#world.reset()
    }
    const url = URL.parse(frame.url) ?? undefined
    if (url === undefined || url.href === this.#url?.href) return
    this.#url = url
    if (isWebUrl(url)) this.#origins.add(url.origin)
  }

  // A new document, committed with its loader, is always news; within a document only a new path is, since a
  // fragment is never reported.
  #moveTo(address: string, loaderId: string | undefined): void {
    const url = URL.parse(address)
    if (url === null) throw new Error('The browser reported a main frame address that is not a URL')
    const previous = this.#url
    this.#commits += 1
    this.#url = url
    if (isWebUrl(url)) this.#origins.add(url.origin)
    const path = originAndPath(url)
    if (loaderId !== undefined) {
      const start = this.#causes.committed(loaderId)
      this.#navigations.emit({ url: path, title: this.#titles.committed(loaderId), document: 'new', ...start })
    } else if (previous === undefined || originAndPath(previous) !== path) {
      this.#navigations.emit({ url: path, title: this.#titles.movedWithinDocument(), document: 'same', ...this.#causes.movedWithinDocument() })
    }
  }
}

/** A look's read of the page's document, with the page's change count as it began, or the navigation it waited out in vain. */
type DocumentRead<T> = { value: T; changes: number } | { opening: PendingNavigation }

/** An element of a look at the whole page as one document on its way found it: its key and places there, or why not. */
type DocumentPlace = { readonly ok: true; readonly found: true; readonly key: string; readonly places: readonly NodePlace[] } | Exclude<NodePlacing, { readonly found: true }>

// Waits until `waiters` wakes it, `waitMs` pass, or `signal` aborts.
function awaitWake(waiters: Set<() => void>, waitMs: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    const wake = (): void => {
      waiters.delete(wake)
      clearTimeout(timer)
      signal?.removeEventListener('abort', wake)
      resolve()
    }
    const timer = setTimeout(wake, waitMs)
    waiters.add(wake)
    signal?.addEventListener('abort', wake, { once: true })
  })
}

// Waits, pausing between looks as an action does, until no frame on `world`'s path, as its last call found the path,
// is opening another document. Gives the navigation still on its way when the time is up.
async function awaitFrames(world: FrameWorld, deadline: Deadline): Promise<PendingNavigation | undefined> {
  for (;;) {
    const pending = world.pendingNavigation()
    if (pending === undefined) return undefined
    if (deadline.reached) return pending
    await waitBeforeRead(deadline, retryPauseMs)
  }
}

// A look whose time ran out while the page, or a frame on its locator's path, was still opening another document. It
// read nothing, so it says nothing of the page either way; the address is the one the frame was opening.
function unreadWhileOpening(command: string, opening: PendingNavigation, deadline: Deadline): Failure {
  const target = URL.parse(opening.url)
  const address = target === null ? opening.url : originAndPath(target)
  return {
    class: 'timeout',
    message: `Could not ${command} within ${deadline.budgetMs} ms: the page was still opening ${address}, so Retest read nothing.`,
    details: { check: 'navigation', url: address, waitedMs: deadline.budgetMs },
  }
}

function passed(kind: 'fill' | 'press' | 'scroll', acted: ActionTarget): CommandResult {
  return acted.ok ? { ok: true, kind, page: acted.page } : acted
}

// A pointer action that passed says where in the viewport its input went: the point the look readied it at.
function pointed(kind: 'click' | 'clickAt' | 'tap' | 'hover', acted: ActionTarget): CommandResult {
  if (!acted.ok) return acted
  if (acted.kind !== 'ready' || acted.point === null) return { ok: true, kind, page: acted.page }
  const { x, y } = acted.point
  return { ok: true, kind, point: { x, y }, page: acted.page }
}

// What a click, a tap or a click at a point asks of the guard and how messages name it: `clicks` only for a double
// click and `at` only for a point, so every other click asks the page what it always asked.
function pressIntent(action: Pointer, command: PointerAction | PointAction): GuardedIntent {
  const clickCount = command.kind === 'tap' ? undefined : command.clickCount
  const clicks = clickCount === undefined ? {} : { clicks: clickCount }
  const at = command.kind === 'clickAt' ? { at: { x: command.x, y: command.y } } : {}
  return { action, multiline: false, ...clicks, ...at }
}

// A page keeps the user agent it opened with, since the shell's languages are given beside it, and its touch screen,
// which decides whether its clicks are taps.
function emulationChangeRefused(current: Emulation | undefined, next: Emulation): Failure | undefined {
  if (next.userAgent !== current?.userAgent) {
    const kept = current?.userAgent === undefined ? "the browser's own user agent" : 'the user agent it opened with'
    return { class: 'unsupported', message: `Retest cannot change the user agent of a page that is open: the page keeps ${kept}. Open a new page for another user agent.`, details: { refused: 'userAgent', inputSent: false } }
  }
  if (next.touch !== (current?.touch === true)) {
    const kept = current?.touch === true ? 'a touch screen' : 'no touch screen'
    return { class: 'unsupported', message: `Retest cannot add or remove a touch screen on a page that is open: the page keeps ${kept}, which decides whether its clicks are taps. Open a new page for another screen.`, details: { refused: 'touch', inputSent: false } }
  }
  return undefined
}

/** Whether a double click held back its second press, because its first set the page off to another document. */
type SecondPress = { heldBack: boolean }

/** What a press needs: its command's time and dispatch, the world its element is in, and its second press's record. */
type Pressing = { deadline: Deadline; dispatch: Dispatch; world: PageWorld; second: SecondPress }

// A double click whose first click set the page off to another document sent no second press. Another element the
// guard saw take the first click's input still answers for it; anything else is told as that other document, which is
// how a click whose document was replaced is told.
function heldBackAnswer(acted: ActionTarget, action: string): ActionTarget {
  if (!acted.ok && acted.failure.details?.['interceptedBy'] !== undefined) return acted
  return {
    ok: false,
    failure: {
      class: 'outcome_unknown',
      message: `The first click to ${action} opened another document, so Retest did not send the second press. Retest cannot tell what that one click did.`,
      details: { reason: 'the page moved to a new document', secondPress: 'not_sent' },
    },
  }
}

// Whether a browser command that failed may have reached the browser: one written that got no answer, or an answer
// that did not say it was done, may have; one never written did not.
function mayHaveReached(error: unknown): boolean {
  if (error instanceof CdpTimeoutError || error instanceof CdpDisconnectedError || error instanceof CdpAbortedError || error instanceof CdpBlockedError) return error.written
  return !(error instanceof CdpClosedError || error instanceof CdpPendingLimitError)
}

// A change of the screen that never reached the browser: the page keeps the screen it had.
function screenNotSent(error: unknown, timeoutMs: number): Failure {
  if (error instanceof CdpTimeoutError || error instanceof CdpDisconnectedError || error instanceof CdpClosedError) return failureFromError(error, { command: emulationCommand, timeoutMs, inputSent: false })
  return { class: 'timeout', message: `Retest could not send the new screen to the browser: ${errorMessage(error)}. The page keeps the screen it had.` }
}

// A change of the screen the browser may have taken: it reached the browser, which did not answer that it was done.
// `lost` is how the page went, when it did.
function screenUnknown(lost: Failure | undefined, error: unknown, timeoutMs: number): Failure {
  const unknown = { screen: 'unknown' }
  if (lost !== undefined) return { ...lost, details: { ...lost.details, ...unknown } }
  const why = error instanceof CdpTimeoutError ? `the browser did not answer within ${timeoutMs} ms` : `the browser's answer did not say it was done (${errorMessage(error)})`
  return {
    class: error instanceof CdpTimeoutError ? 'timeout' : 'outcome_unknown',
    message: `Retest asked the browser for the new screen, and cannot tell whether the page took it: ${why}. The page may show the new screen or the one it had.`,
    details: unknown,
  }
}

// A frame no wider than `maxWidth` whose time ran out while the page was still opening another document, in which
// Chrome draws no frame at another size. It names the frame without `maxWidth`, which Chrome takes as the page shows it.
function scaledWhileOpening(maxWidth: number, opening: PendingNavigation, deadline: Deadline): Failure {
  const target = URL.parse(opening.url)
  const address = target === null ? opening.url : originAndPath(target)
  return {
    class: 'timeout',
    message: `Could not take a frame of the page no wider than ${maxWidth} pixels within ${deadline.budgetMs} ms: the page was still opening ${address}, and Chrome draws no frame at another size until a document is there. A frame without maxWidth is taken as the page shows it.`,
    details: { check: 'navigation', url: address, waitedMs: deadline.budgetMs },
  }
}

// A change of the screen or a scaled frame whose time ran out while another was under way, before it sent anything.
function waitedOutTurn(command: string, timeoutMs: number): Failure {
  return { class: 'timeout', message: `Could not ${command} within ${timeoutMs} ms: a change of the screen or a frame asked before it was still under way, so Retest sent nothing.`, details: { waitedMs: timeoutMs } }
}

// Whether `turn` came before the deadline did.
async function turnWithin(turn: Promise<void>, deadline: Deadline): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, deadline.remainingMs), false)
  })
  try {
    return await Promise.race([turn.then(() => true), late])
  } finally {
    clearTimeout(timer)
  }
}

// Every input arms the guard for its element before it goes; a select's look sends none, and its keys arm their own.
function guardOf({ context, token, around }: ReadyTarget): Guard {
  if (token === null) throw new Error("Retest's page script readied an action without arming its guard")
  return around === undefined ? { context, token } : { context, token, around }
}

/** A select's plan as it types: its keys, and the command they belong to. */
type Typing = {
  locator: LocatorRecipe
  intent: Extract<ActionIntent, { action: 'select' }>
  plan: SelectPlan
  document: number
  commandToken: number | undefined
}

/** The select whose keys went, what it was asked to hold, its document, and what the guard read as the last key arrived. */
type AwaitedSelection = {
  locator: LocatorRecipe
  intent: Extract<ActionIntent, { action: 'select' }>
  document: number
  heard: Selection | undefined
}

/** How far a select's plan got: `sent` of its `of` keys went, and the guard read `heard` as the last of them arrived. */
type KeysTyped = {
  locator: LocatorRecipe
  intent: Extract<ActionIntent, { action: 'select' }>
  sent: number
  of: number
  heard: Selection | undefined
}

/** An action's target, or why it failed, and what the guard saw of the input, when input went. */
type Seeing = { target: ActionTarget; verdict: GuardVerdict | undefined }

/** The page holds another document than the one an action was bound to, and nothing was sent there. */
type MovedOn = { movedOn: true }

function lastHeard(heard: readonly (Selection | undefined)[]): Selection | undefined {
  return heard.findLast((each) => each !== undefined)
}

function heldLabels(heard: Selection | undefined): string {
  if (heard === undefined) return ''
  const held = heard.selected.length === 0 ? 'nothing' : heard.selected.map((label) => JSON.stringify(label)).join(', ')
  return `, and the select held ${held} as the last of them arrived`
}

// The page began to open another document after keys went, or opened it. What the guard read as the last of them
// arrived decides: a select that held the options asked for chose them.
function selectionLeft({ locator, intent, sent, of, heard }: KeysTyped): CommandResult {
  if (heard?.status === 'selected') return { ok: true, kind: 'select', changed: true, page: heard.page }
  const keys = of === 0 ? 'the keys that choose it' : `${sent} of the ${of} keys that choose it`
  return {
    ok: false,
    failure: {
      class: 'not_actionable',
      message: `Could not select ${describeChoices(intent)} in ${describeLocator(locator)}: the page began to open another document after Retest typed ${keys}${heldLabels(heard)}. Retest typed no more.`,
      details: { check: 'selection', inputSent: true },
    },
  }
}

// A key after the first could not go. The keys before it went, and may have changed the selection.
function selectionCut({ sent, of, heard }: KeysTyped, failure: Failure): Failure {
  return {
    ...failure,
    message: `${failure.message} Retest had typed ${sent} of the ${of} keys that choose it${heldLabels(heard)}.`,
    details: { ...failure.details, inputSent: true },
  }
}

// A planned key as the keyboard sends it: a named key, with the list's modifier when it must leave the selection
// alone, or a character of an option's label, a space included.
function plannedKey({ key, toggle }: PlannedKey): Key {
  const held: ModifierName[] = toggle ? [listModifier] : []
  const named = namedKeys.find((name) => name === key) ?? (key === ' ' ? 'Space' : undefined)
  return named === undefined ? { kind: 'character', character: key, shift: false, held } : { kind: 'named', name: named, held }
}

function selectionStayed(locator: LocatorRecipe, intent: Extract<ActionIntent, { action: 'select' }>, last: Selection | undefined): Failure {
  const action = `select ${describeChoices(intent)} in ${describeLocator(locator)}`
  const after =
    last === undefined || last.status === 'lost'
      ? 'then no single select it matched still held the options asked for'
      : `the select holds ${last.selected.length === 0 ? 'nothing' : last.selected.map((label) => JSON.stringify(label)).join(', ')}`
  return {
    class: 'not_actionable',
    message: `Could not ${action}: Retest typed the keys that choose it, and ${after}. Retest does not type again.`,
    details: { check: 'selection', inputSent: true },
  }
}

function selectIntent(command: Extract<BrowserCommand, { kind: 'select' }>): Extract<ActionIntent, { action: 'select' }> {
  return { action: 'select', choices: command.choices, multiple: command.multiple === true, multiline: false }
}

// Two identities name one session when they name the same test, attempt, app and session id.
function sameSession(first: RecordIdentity, second: RecordIdentity): boolean {
  return first.testId === second.testId && first.attemptId === second.attemptId && first.app === second.app && first.sessionId === second.sessionId
}

// One entry for each key of `SessionOwner`, which the compiler checks, so a part the owner gains is compared too.
const ownerKeys: { readonly [Part in keyof SessionOwner]: Part } = { runId: 'runId', testId: 'testId', attemptId: 'attemptId', app: 'app' }
const ownerParts = Object.values(ownerKeys)

function sameOwner(first: SessionOwner, second: SessionOwner): boolean {
  return ownerParts.every((part) => first[part] === second[part])
}

// The attempt and the app are in the session id that goes beside this.
function describeOwner(owner: SessionOwner): string {
  return `run ${owner.runId}, test ${JSON.stringify(owner.testId)}`
}

function withTitle(title: string | undefined): { title?: string } {
  return title === undefined ? {} : { title }
}

// Only a key is ready without a point, and a key never goes through one.
function pointOf(point: Point | null): Point {
  if (point === null) throw new Error("Retest's page script readied a pointer action without a point")
  return point
}

function noTouchScreen(command: Extract<BrowserCommand, { kind: 'tap' }>): Failure {
  return {
    class: 'unsupported',
    message: `Could not tap ${describeLocator(command.locator)}: the page does not emulate a touch screen, and tap() needs one.`,
  }
}

// Waits until `endsAt` on the monotonic clock has passed, or `signal` aborts. Each command's timer is set for the whole
// milliseconds its budget has left and can fire a fraction of a millisecond early by the clock, so a timeout can come
// before the budget it names has passed. A poll's last look waits all but a moment of its budget, and its caller takes
// a timeout at the deadline as the deadline but one before it as the failure of the check, so a timeout is never told
// early. The WebKit page waits the same way.
async function outlast(endsAt: number, signal: AbortSignal | undefined): Promise<void> {
  for (let left = endsAt - monotonicClock(); left > 0 && signal?.aborted !== true; left = endsAt - monotonicClock()) {
    await sleep(Math.ceil(left), undefined, signal === undefined ? {} : { signal }).catch(() => undefined)
  }
}

// A failure a command tells at the end of its budget: a timeout, or one that says it waited the whole budget, such as an
// element still missing or covered when the time was up. The WebKit page holds the same failures.
function waitedWholeBudget(failure: Failure, budgetMs: number): boolean {
  return failure.class === 'timeout' || failure.details?.['waitedMs'] === budgetMs
}

// Read through a call, so a check after an await reads the signal as it is then.
function stopped(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

// Between a failed navigation and its error page, the page has no document to capture.
function isBetweenDocuments(error: unknown): boolean {
  return error instanceof CdpProtocolError && error.protocolMessage === 'Not attached to an active page'
}
