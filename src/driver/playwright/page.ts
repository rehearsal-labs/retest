import type { DriverDeclaration } from '../capabilities.ts'
import type { AddedCommand, BrowserCommand, DispatchedCommand, ElementIdentity, ResolvedFill, FilesCapability, InputGuardFacts, KeyedLook, MadeUpDocument, KeyedReading, PageNavigation, PageReading, RequestResult, SessionIdentity, SessionOwner, TextQuery, WebSession } from '../contract.ts'
import type { DialogArming, DialogReply, UnwaitedDialog } from '../dialogs.ts'
import type { PopupArming, PopupWaitOptions } from '../popups.ts'
import type { RouteRefusal, RouteRemoval } from '../routes.ts'
import type { PictureRequest, TakenPicture } from '../screenshot.ts'
import type { DiagnosticCollection, DiagnosticSink } from '../../diagnostics/observations.ts'
import type { FrameSource } from '../../media/capture.ts'
import type { SecretFieldWatch } from '../../media/policy.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import { describeCommand as describeTestCommand } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { RecordIdentity } from '../../protocol/identity.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import type { RouteAnswerRecord, RoutePattern, RouteScope } from '../../protocol/routes.ts'
import type { StorageState } from '../../protocol/storage-state.ts'
import type { ContextEvents } from './page-events.ts'
import type { OpenedPage, PageOpener } from './runtime.ts'
import type { PageSession } from './session.ts'
import type { TreeReading, TreeRequest } from './tree.ts'
import { BrowserError } from '../browser-error.ts'
import { heldByDialog } from '../dialogs.ts'
import { originAndPath } from '../../shared/page-url.ts'
import { Deadline } from '../../protocol/deadline.ts'
import { formatSessionId } from '../../protocol/evidence.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { describeLocator } from '../../protocol/locator.ts'
import { describeOptionChoice, describeOptionChoices } from '../../protocol/option-choices.ts'
import { secretPlaceholder } from '../../protocol/secret.ts'
import { shorten } from '../../protocol/text.ts'
import { check, click, fill, heardFocus, hover, reasonForTimeout, tap, touchScreen } from './actions.ts'
import { clockCommand, mouseCommand, requestCommand } from './actions-calls.ts'
import { dragTo } from './actions-drag.ts'
import { focusCommand } from './actions-focus.ts'
import { setInputFiles } from './actions-files.ts'
import { press, select } from './actions-keys.ts'
import { scroll } from './actions-scroll.ts'
import { browsersContextOptions, browsersOpenFailure, setViewportSize } from './browsers-context.ts'
import { Call } from './call.ts'
import { playwrightCapabilities } from './capabilities.ts'
import { frameSource, observeLayout, screenshot, takePicture } from './capture.ts'
import { connectionEnded, failureFromPlaywright, withInputSaid } from './errors.ts'
import { dispatchPinned } from './finders-identity.ts'
import { observe, observeKeyed, observePage, readElements } from './finders.ts'
import { markSecretField } from './finders-reads.ts'
import { inputGuardFactsOf, installGuard } from './guard.ts'
import { addRouteIn, collectDiagnostics, followProxy, madeUpDocumentsOf, madeUpReaderOf, networkContextOptions, networkRefusal, onRouteRefused, removeRoutesIn, throughProxy } from './network.ts'
import { contextEvents, eventContextOptions, PageEvents } from './page-events.ts'
import { browserWindows } from './page-events-windows.ts'
import { captureState, contextOptionsFor, disposePage, goto, history, NavigationTracker, PageLoss, readPage, runtimeRefusal } from './runtime.ts'
import { waitForLoadState } from './runtime-load-states.ts'
import { watchNextFill } from './pictures-fields.ts'
import { fillSecret, isSecretFill } from './secrets.ts'
import { typeSequentially } from './actions-typing.ts'
import { readTree } from './tree.ts'

// The thin page class: one page of the Playwright driver, as the runner holds it, composed of the lanes. It routes
// each command to the lane that owns it, gives every member of the contract to the lane file that answers it, and keeps
// what every command shares: its time, the titles settled before it starts, the page's loss, what the page opened while
// it ran, and how a thrown Playwright error becomes the command's failure. Only the foundation changes this file; a lane
// that builds a member changes the lane function this file calls.

/** How the browser opens a page of this driver: each lane's refusals and context options, and this class. */
export const pageOpener: PageOpener = {
  refusal: (options, where) => runtimeRefusal(options, where.engine) ?? networkRefusal(options, where),
  contextOptions: (options) => ({ ...contextOptionsFor(options), ...eventContextOptions(options), ...networkContextOptions(options), ...browsersContextOptions(options) }),
  // Lane D5: a context the browser would not open for one of the page's settings says which.
  openFailure: (error, options, engine) => browsersOpenFailure(error, options.context, engine),
  open: (opened) => new PlaywrightPage(opened),
}

const ownerParts = ['runId', 'testId', 'attemptId', 'app'] as const

/** One page in a browser context of its own, on the Playwright driver. */
export class PlaywrightPage implements WebSession, ElementIdentity {
  readonly #session: PageSession
  readonly #navigation: NavigationTracker
  readonly #loss: PageLoss
  readonly #events: PageEvents
  // A page Retest opened in a context of its own, or a popup a page of the context opened, which closes by itself.
  readonly #kind: 'page' | 'popup'
  // The session this page is, once the runner has named it, as a frozen copy of who holds it.
  #named: { readonly sessionId: string; readonly owner: Readonly<SessionOwner> } | undefined
  #disposing: Promise<void> | undefined
  // Lane B6: the guard on input goes into the page's context before its first command, so it is in every document the
  // page opens, before that document's own scripts (guard.ts).
  readonly #guarded: Promise<void>
  // Lane C2: the runner looks before every action and holds it to one match (src/runner/before-action.ts).
  readonly runnerLooks = true as const

  /** Lane C4, review finding 2: whether the page's context emulates a touch screen, a popup's as its opener's. */
  emulatesTouch(timeoutMs: number): Promise<boolean> {
    return touchScreen(this.#session, new Call({ timeoutMs }))
  }

  /** Lane C2 and B2: what the guard on input did for the command whose answer `result` is, for the step's record. */
  inputGuardOf(result: CommandResult): InputGuardFacts | undefined {
    return inputGuardFactsOf(result)
  }

  madeUpDocument(): MadeUpDocument | undefined {
    return madeUpDocumentsOf(this.#session).route()
  }

  madeUpDocuments(): number {
    return madeUpDocumentsOf(this.#session).documents()
  }

  madeUpResponses(): number {
    return madeUpDocumentsOf(this.#session).responses()
  }
  /** Lane D4: a wait set up before its action, as `page.waitForEvent()` sets it up, is armed the moment it arrives (C-032). */
  readonly waitsForEvents = true

  /** `popupIn` is what a popup shares with the pages of its context; a page Retest opened starts its context's own. */
  constructor(opened: OpenedPage, popupIn?: ContextEvents) {
    const loss = new PageLoss(opened)
    const navigation = new NavigationTracker(opened.page, opened.onListenerError)
    this.#loss = loss
    this.#navigation = navigation
    this.#session = {
      engine: opened.engine,
      page: opened.page,
      context: opened.context,
      baseUrl: opened.baseUrl,
      proxy: opened.proxy,
      channel: opened.channel,
      navigation,
      lost: () => loss.reason,
      onListenerError: opened.onListenerError,
      madeUpReader: madeUpReaderOf(opened),
    }
    followProxy(opened.context, opened.proxy)
    // Lane B3: a popup is set up as a page of its own, in its opener's context, the moment Playwright tells of it.
    // Lane B8: the windows of one Electron app share their context's events, the first window's included.
    const context = popupIn ?? opened.contextEvents ?? contextEvents()
    this.#kind = popupIn === undefined ? 'page' : 'popup'
    this.#events = new PageEvents(this.#session, {
      kind: this.#kind,
      downloads: opened.downloads,
      note: opened.note,
      onBrowserLost: opened.onBrowserLost,
      context,
      openPopup: (popup) => this.popupPage({ ...opened, page: popup }, context),
      // Lane B8: R8's window part asks the kind of target; a browser's page blocks a window no input opened.
      unasked: opened.unaskedWindows ?? browserWindows,
      // Lane D9: once the browser is shared with a raw test, its dialogs, windows and pickers are the test's to take too.
      raw: opened.raw,
    })
    // Lane D9: in a browser launched for a raw test, the guard lets the test's own typing through Playwright reach its page
    // once the browser is shared with the test's process, and not before.
    this.#guarded = installGuard(opened.context, opened.raw !== undefined)
    this.#guarded.catch(() => undefined)
  }

  /** Lane B8: the page a popup of this page becomes. A window of an Electron app makes a window of the same app. */
  popupPage(opened: OpenedPage, context: ContextEvents): WebSession {
    return new PlaywrightPage(opened, context)
  }

  /** What the Playwright driver declares on this page's engine. */
  get capabilities(): DriverDeclaration {
    return playwrightCapabilities(this.#session.engine)
  }

  get url(): string | undefined {
    return this.#navigation.url
  }

  /** Lane D6: the main frame's whole address, as Playwright's `page.url()` gives it, which the test's `page.url()` reads (C-066). */
  get address(): string {
    return this.#session.page.url()
  }

  get files(): FilesCapability {
    return this.#events.files
  }

  async execute(command: BrowserCommand, timeoutMs: number, signal?: AbortSignal, commandToken?: number): Promise<CommandResult> {
    return (await this.dispatch(command, timeoutMs, signal, commandToken)).result
  }

  /**
   * Runs a command within `timeoutMs`, and says how far its input got. Never throws for a page or application problem:
   * the answer carries the failure. A dialog or file picker the page opened while the command ran fails it.
   */
  async dispatch(command: BrowserCommand, timeoutMs: number, signal?: AbortSignal, commandToken?: number): Promise<DispatchedCommand> {
    const described = describeCommand(command, this.#session.baseUrl)
    // A navigation whose beforeunload the test dismissed will not happen: Playwright's Firefox and WebKit wait it out to
    // its time, so it is stopped then, and the page's events say the page stayed (lane B3's `around`).
    const kept = new AbortController()
    const leaving = command.kind === 'goto' || command.kind === 'reload' || command.kind === 'goBack' || command.kind === 'goForward'
    const stayed: Failure = { class: 'not_actionable', message: 'The test dismissed the beforeunload dialog, so the page stayed where it was.' }
    const stopHearing = leaving ? this.#events.onPageKept(() => kept.abort(stayed)) : undefined
    let call: Call
    try {
      call = new Call({ timeoutMs, signal: !leaving ? signal : signal === undefined ? kept.signal : AbortSignal.any([signal, kept.signal]), commandToken })
    } catch (error) {
      stopHearing?.()
      return { result: { ok: false, failure: { class: 'usage', message: `Could not ${described}: ${errorMessage(error)}` } }, input: 'not_sent' }
    }
    try {
      const result = await this.#events.around({ command, described, call }, () => this.#execute(command, call, described))
      return { result: withInputSaid(command.kind, heardFocus(result, call), { input: call.input, stopped: call.signal?.aborted === true }), input: call.input }
    } finally {
      stopHearing?.()
    }
  }

  /**
   * The runner's look before an action (review finding 7): `observe` of the element the action is for, held as every
   * look is, which also gives the key of each element it lists, so the action goes to the element the runner judged.
   */
  async lookToAct(recipe: LocatorRecipe, timeoutMs: number, signal?: AbortSignal): Promise<KeyedLook> {
    const command: BrowserCommand = { kind: 'observe', locator: recipe }
    const described = describeCommand(command, this.#session.baseUrl)
    let call: Call
    try {
      call = new Call({ timeoutMs, signal })
    } catch (error) {
      return { result: { ok: false, failure: { class: 'usage', message: `Could not ${described}: ${errorMessage(error)}` } }, keys: [] }
    }
    let keys: readonly string[] = []
    const keyed = async (): Promise<CommandResult> => {
      const looked = await observeKeyed(this.#session, recipe, call)
      if (!looked.ok) return looked
      keys = looked.keys
      return looked.result
    }
    const result = await this.#events.around({ command, described, call }, () => this.#execute(command, call, described, keyed))
    return { result, keys: result.ok ? keys : [] }
  }

  /**
   * Lane D6: a command added in step 2, run as every command is, within `timeoutMs`: `focus`, `blur` and
   * `scrollIntoView` (actions-focus.ts), the wait for a load state (runtime-load-states.ts), and the mouse, the clock and
   * a request (actions-calls.ts). With `key`, the
   * element the runner judged before the action (review finding 7), the command acts on that node or on none, as
   * `dispatchTo` holds an action to it.
   */
  async executeAdded(command: AddedCommand, timeoutMs: number, signal?: AbortSignal, commandToken?: number, key?: string): Promise<CommandResult> {
    const described = describeAdded(command)
    let call: Call
    try {
      call = new Call({ timeoutMs, signal, commandToken })
    } catch (error) {
      return { ok: false, failure: { class: 'usage', message: `Could not ${described}: ${errorMessage(error)}` } }
    }
    const session = this.#session
    const stand = wrappedAs(command)
    const run = (): Promise<CommandResult> => runAdded(session, command, call, described)
    const work = async (): Promise<CommandResult> => withInputSaid(command.kind, await this.#events.around({ command: stand, described, call }, () => this.#execute(stand, call, described, run)), { input: call.input, stopped: call.signal?.aborted === true })
    if (key === undefined) return work()
    return (await dispatchPinned(stand, key, async () => ({ result: await work(), input: call.input }))).result
  }

  /** Element identity's keyed read (lane B1, finders.ts). */
  readElements(locators: readonly LocatorRecipe[], timeoutMs: number, signal?: AbortSignal): Promise<KeyedReading> {
    return readElements(this.#session, locators, timeoutMs, signal)
  }

  /** Element identity's pinned dispatch (lane B1, finders-identity.ts): `dispatch`, acting on the node `key` names or on none. */
  dispatchTo(command: BrowserCommand, key: string, timeoutMs: number, signal?: AbortSignal, commandToken?: number): Promise<DispatchedCommand> {
    return dispatchPinned(command, key, () => this.dispatch(command, timeoutMs, signal, commandToken))
  }

  screenshot(timeoutMs: number): Promise<Uint8Array> {
    return screenshot(this.#session, timeoutMs)
  }

  readPage(queries: readonly TextQuery[], timeoutMs: number): Promise<PageReading> {
    // A dialog the test was given and has not answered holds the page, as it holds every command (lane B3).
    const held = this.#events.heldDialog()
    if (held !== undefined) return Promise.reject(new BrowserError(heldByDialog('read the page', held, false)))
    return readPage(this.#session, queries, timeoutMs)
  }

  onNavigation(listener: (navigation: PageNavigation) => void): () => void {
    return this.#navigation.onNavigation(listener)
  }

  /** Lane D6: the main frame's whole address each time it changes (C-066). */
  onAddress(listener: (address: string) => void): () => void {
    return this.#navigation.onAddress(listener)
  }

  openingDocument(): boolean {
    return this.#navigation.opening() !== undefined
  }

  captureState(timeoutMs: number): Promise<StorageState> {
    return captureState(this.#session, timeoutMs)
  }

  /** Lane D5: the viewport's width and height, changed on the open page. */
  setViewportSize(size: { readonly width: number; readonly height: number }, timeoutMs: number, signal?: AbortSignal): Promise<CommandResult> {
    return setViewportSize(this.#session, size, timeoutMs, signal)
  }

  takePicture(request: PictureRequest, timeoutMs: number, signal?: AbortSignal): Promise<TakenPicture> {
    return takePicture(this.#session, request, timeoutMs, signal)
  }

  /** Lane D7 (C-063, C-064): the next secret fill reads its field with `watch`, before its first key and after its last. */
  watchSecretFill(watch: SecretFieldWatch): void {
    watchNextFill(this.#session, watch)
  }

  /** Frames of this page for the session `identity` names, for the recorder and for live frames (lane B5). */
  frameSource(identity: RecordIdentity): FrameSource {
    const named = this.#named
    const own = named === undefined ? undefined : { testId: named.owner.testId, attemptId: named.owner.attemptId, app: named.owner.app, sessionId: named.sessionId }
    return frameSource(this.#session, own, identity)
  }

  collectDiagnostics(sink: DiagnosticSink, timeoutMs: number): Promise<DiagnosticCollection> {
    return collectDiagnostics(this.#session, sink, timeoutMs)
  }

  armDialog(timeoutMs: number, signal?: AbortSignal): DialogArming {
    return this.#events.armDialog(timeoutMs, signal)
  }

  answerDialog(id: string, reply: DialogReply, timeoutMs: number): Promise<RequestResult> {
    return this.#events.answerDialog(id, reply, timeoutMs)
  }

  onUnwaitedDialog(listener: (dialog: UnwaitedDialog) => void): () => void {
    return this.#events.onUnwaitedDialog(listener)
  }

  armPopup(options: PopupWaitOptions): Promise<PopupArming> {
    return this.#events.armPopup(options)
  }

  onRouteRefused(listener: (refusal: RouteRefusal) => void): () => void {
    return onRouteRefused(this.#session, listener)
  }

  /** The page as a short tree of roles and names, for the door's look, with no password field's value (tree.ts). */
  readTree(request: TreeRequest, timeoutMs: number, signal?: AbortSignal): Promise<TreeReading> {
    return readTree(this.#session, request, timeoutMs, signal)
  }

  /** Lane D4: a route by Playwright's rules, of the page or of its browser context (C-041, C-042). */
  addRouteIn(scope: RouteScope, pattern: RoutePattern, answer: RouteAnswerRecord, timeoutMs: number): Promise<RequestResult> {
    return addRouteIn(this.#session, scope, pattern, answer, timeoutMs)
  }

  /** Lane D4: takes away the routes of the page or of its browser context added with `pattern`, or every one of them. */
  removeRoutesIn(scope: RouteScope, pattern: RoutePattern | undefined, timeoutMs: number): Promise<RouteRemoval> {
    return removeRoutesIn(this.#session, scope, pattern, timeoutMs)
  }

  /**
   * Names the session this page is, as the runner holds it. A page is one session for its whole life, so naming it
   * again as another throws; so does an owner with an empty part, and an id that is not the attempt's and the app's.
   */
  identify(session: SessionIdentity): void {
    const { sessionId, owner } = session
    const empty = ownerParts.filter((part) => owner[part] === '')
    if (empty.length > 0) throw new Error(`A session's owner names its run, test, attempt and app; this one names no ${empty.join(', ')}.`)
    const expected = formatSessionId(owner.attemptId, owner.app)
    if (sessionId !== expected) throw new Error(`A session of attempt ${owner.attemptId} and app ${owner.app} is ${expected}, not ${sessionId}.`)
    const known = this.#named
    if (known === undefined) {
      this.#named = { sessionId, owner: Object.freeze({ ...owner }) }
      return
    }
    if (ownerParts.every((part) => known.owner[part] === owner[part])) return
    throw new Error(`This page is session ${known.sessionId}; it cannot become session ${sessionId}.`)
  }

  /** Disposes the page's browser context. A second call waits for the first. */
  dispose(timeoutMs: number): Promise<void> {
    this.#disposing ??= this.#dispose(timeoutMs)
    return this.#disposing
  }

  // Lane D6: the field a secret went into is noted in its document's look engine, so no read gives it to the test (R1).
  async #fillSecret(command: ResolvedFill, call: Call): Promise<CommandResult> {
    const result = await fillSecret(this.#session, command, call)
    if (!result.ok) return result
    const unmarked = await markSecretField(this.#session, command)
    return unmarked === undefined ? result : { ok: false, failure: unmarked }
  }

  async #dispose(timeoutMs: number): Promise<void> {
    this.#loss.closing()
    const deadline = new Deadline(timeoutMs)
    try {
      await this.#events.dispose(this.#kind, deadline.commandTimeoutMs)
      if (this.#kind === 'page') await disposePage(this.#session, deadline.commandTimeoutMs)
    } finally {
      this.#events.stop()
      this.#navigation.stop()
      this.#loss.stop()
    }
  }

  // A command run as every command is, through `run`, which runs the command itself unless a caller gives its own way.
  async #execute(command: BrowserCommand, call: Call, described: string, run: () => Promise<CommandResult> | CommandResult = () => this.#run(command, call)): Promise<CommandResult> {
    const timeoutMs = call.deadline.budgetMs
    try {
      await call.within(this.#guarded)
      await this.#navigation.settleTitles(call.deadline)
      call.signal?.throwIfAborted()
      const lost = this.#loss.reason
      if (lost !== undefined) return { ok: false, failure: connectionEnded(described, false, lost) }
      const result = await run()
      if (result.ok || result.failure.class !== 'timeout') return result
      await call.outlast()
      return { ok: false, failure: await reasonForTimeout(this.#session, command, result.failure, described, timeoutMs) }
    } catch (error) {
      const failure = failureFromPlaywright(error, { command: described, timeoutMs, inputSent: call.inputSent, lost: this.#loss.reason, signal: call.signal })
      if (failure.class !== 'timeout' || call.signal?.aborted === true) return { ok: false, failure }
      await call.outlast()
      return { ok: false, failure: await reasonForTimeout(this.#session, command, failure, described, timeoutMs) }
    }
  }

  #run(command: BrowserCommand, call: Call): Promise<CommandResult> | CommandResult {
    const session = this.#session
    switch (command.kind) {
      case 'goto':
        return goto(session, command, call).then((result) => throughProxy(session, result))
      case 'reload':
      case 'goBack':
      case 'goForward':
        return history(session, command, call)
      case 'observe':
        return observe(session, command, call)
      case 'observePage':
        return observePage(session, command, call)
      case 'observeLayout':
        return observeLayout(session, command, call)
      case 'click':
        return click(session, command, call)
      case 'fill':
        if (isSecretFill(command)) return this.#fillSecret(command, call)
        // Lane D3: typed key by key at the caret, as pressSequentially types it (C-023).
        return command.sequentially === true ? typeSequentially(session, command, call) : fill(session, command, call)
      case 'tap':
        return tap(session, command, call)
      case 'hover':
        return hover(session, command, call)
      case 'press':
        return press(session, command, call)
      case 'select':
        return select(session, command, call)
      case 'check':
      case 'uncheck':
        return check(session, command, call)
      case 'scroll':
        return scroll(session, command, call)
      case 'setInputFiles':
        return setInputFiles(session, command, call)
      case 'dragTo':
        return dragTo(session, command, call)
      case 'setChooserFiles':
        return this.#events.setChooserFiles(command, call)
      case 'close':
        return this.#events.closePage(call)
    }
  }
}

/**
 * Lane D6: an added command as failures name it: "focus getByTestId('title')", "wait for the page's load state".
 *
 * @example describeAdded({ kind: 'blur', locator: { by: 'testId', value: 'title' } }) // "blur getByTestId('title')"
 */
export function describeAdded(command: AddedCommand): string {
  switch (command.kind) {
    case 'focus':
    case 'blur':
      return `${command.kind} ${describeLocator(command.locator)}`
    case 'scrollIntoView':
      return `scroll ${describeLocator(command.locator)} into view`
    case 'observeLoadState':
      return `wait for the page's ${JSON.stringify(command.state)} state`
    case 'mouse':
    case 'clock':
    case 'request':
      return `call ${describeTestCommand(command)}`
  }
}

function runAdded(session: PageSession, command: AddedCommand, call: Call, described: string): Promise<CommandResult> {
  if (command.kind === 'observeLoadState') return waitForLoadState(session, command, call)
  if (command.kind === 'mouse') return mouseCommand(session, command, call, described)
  if (command.kind === 'clock') return clockCommand(session, command, call, described)
  if (command.kind === 'request') return requestCommand(session, command, call, described)
  return focusCommand(session, command, call)
}

// The page's events read only whether a command acts and whether its input is a gesture: moving the focus or scrolling
// an element into view acts as a hover does, with no gesture, and so do the clock and a mouse that moves, lets its button
// up or turns its wheel. A mouse press is a gesture, as a key is. A wait for a load state and a request only look, as a
// look at the page does.
function wrappedAs(command: AddedCommand): BrowserCommand {
  if (command.kind === 'observeLoadState' || command.kind === 'request') return { kind: 'observePage' }
  if (command.kind === 'mouse' && (command.method === 'down' || command.method === 'click' || command.method === 'dblclick')) return { kind: 'press', key: '' }
  if (command.kind === 'mouse' || command.kind === 'clock') return { kind: 'scroll', x: 0, y: 0 }
  return { kind: 'hover', locator: command.locator }
}

/**
 * A command as failures name it: "open http://127.0.0.1:4173/tasks", "click getByTestId('save')". A fill never names
 * its value; a secret names its placeholder.
 *
 * @example describeCommand({ kind: 'click', locator: { by: 'testId', value: 'save' } }, undefined) // "click getByTestId('save')"
 */
export function describeCommand(command: BrowserCommand, baseUrl: string | undefined): string {
  switch (command.kind) {
    case 'goto': {
      const target = URL.parse(command.url, baseUrl)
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
      return 'read the page'
    case 'observeLayout':
      return command.locator === undefined ? "measure the page's layout" : `measure ${describeLocator(command.locator)}`
    case 'close':
      return 'close the page'
    case 'fill':
      return `fill ${describeLocator(command.locator)}${command.secret === undefined ? '' : ` with ${secretPlaceholder(command.secret)}`}`
    case 'press': {
      // Lane D3: text typed on the page's keyboard is named by its length, never by its text (C-023).
      const verb = command.typed !== undefined ? `type ${[...command.key].length} characters` : command.stroke === 'down' ? `hold ${shorten(command.key)} down` : command.stroke === 'up' ? `let ${shorten(command.key)} up` : `press ${shorten(command.key)}`
      return command.locator === undefined ? verb : `${verb} on ${describeLocator(command.locator)}`
    }
    case 'select': {
      const method = command.method ?? 'select'
      const choices = command.multiple === true ? `[${command.choices.map((choice) => describeOptionChoice(choice, method)).join(', ')}]` : describeOptionChoices(command.choices, method)
      return `select ${choices} in ${describeLocator(command.locator)}`
    }
    case 'scroll':
      return command.locator === undefined ? 'scroll the page' : `scroll ${describeLocator(command.locator)}`
    case 'setInputFiles':
      return `set the files of ${describeLocator(command.locator)}`
    case 'setChooserFiles':
      return 'give the file picker files'
    case 'dragTo':
      return `drag ${describeLocator(command.locator)} to ${describeLocator(command.target)}`
    case 'click':
    case 'tap':
    case 'hover':
    case 'check':
    case 'uncheck':
      return `${command.kind} ${describeLocator(command.locator)}`
  }
}
