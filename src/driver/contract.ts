import type { NativeExecutionIdentity } from '../native/identity.ts'
import type { NativeAppSession, NativeSessionOptions, NativeCapture, UnknownOutcome } from '../native/session.ts'
import type { NativeUnknownOutcome } from '../native/interaction-session.ts'
import type { FrameSource } from '../media/capture.ts'
import type { DriverDeclaration } from './capabilities.ts'
import type { RecordIdentity } from '../protocol/identity.ts'
import type { DiagnosticCollection, DiagnosticSink } from '../diagnostics/observations.ts'
import type { CommandResult, Observation, PageCommand } from '../protocol/commands.ts'
import type { ContextSettings } from '../protocol/context-settings.ts'
import type { Emulation } from '../protocol/emulation.ts'
import type { Failure } from '../protocol/failures.ts'
import type { TextQuery } from '../protocol/host-check.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import type { NavigationCause, NavigationDocument, PageFacts } from '../protocol/page-facts.ts'
import type { LoadState } from '../protocol/reads.ts'
import type { StorageState } from '../protocol/storage-state.ts'
import type { PictureRequest, TakenPicture } from './screenshot.ts'
import type { DialogArming, DialogReply, UnwaitedDialog } from './dialogs.ts'
import type { PopupArming, PopupWaitOptions } from './popups.ts'
import type { RouteRefusal, RouteRemoval } from './routes.ts'
import type { RouteAnswerRecord, RoutePattern, RouteScope } from '../protocol/routes.ts'

export type { Emulation } from '../protocol/emulation.ts'
export type { TextQuery } from '../protocol/host-check.ts'

// The session and capability contract. A runtime is what sessions open in: a browser process for the web, later a
// simulator or a desktop app. A session is one app's page or window in one attempt. The runner acquires a target's
// runtime from the driver its kind needs, opens a session for each app before the test's first action, sends each
// session bounded commands, and keeps what it observes. `OwnedBrowser` and `OwnedPage` are the web runtime and
// session as the runner holds them; `WebRuntime` and `WebSession` add what every driver states. Chromium and native drivers
// share this contract; the runner supplies the native interaction layer for native sessions.

/** The kinds of target a session runs on. The first web engine is Chromium; native targets use their own executor. */
export type TargetKind = 'web' | 'ios-simulator' | 'macos' | 'android'

/**
 * The native kinds of target: an app on an iOS simulator, an app on the Mac Retest runs on, and an Android app on an
 * emulator or a device, which runs through agent-device.
 */
export type NativeKind = Exclude<TargetKind, 'web'>

/** The engines a web target runs on. Chromium, Chrome and Edge are all the `chromium` engine. */
export type WebEngine = 'chromium' | 'firefox' | 'webkit'

/**
 * The drivers a target can need: one for each web engine and one for each native kind. The
 * runner asks the driver a target needs for its runtime, and no other: a target whose driver does not exist fails
 * setup by name, and no driver stands in for another.
 */
export type DriverName = WebEngine | NativeKind

/**
 * What a web session runs on, as its driver read it: the engine, the product and version the browser itself
 * reported, the absolute path of the executable that was started, and the ids of the processes it owns. A Chromium
 * browser owns one process, which is also its process group.
 */
export type WebRuntimeIdentity = {
  readonly kind: 'web'
  readonly engine: WebEngine
  readonly product: string
  readonly version: string
  readonly executablePath: string
  readonly processIds: readonly number[]
}

/**
 * What a native session runs on: the app's bundle id and version as its bundle states them, the absolute path of
 * the app that was installed or launched, the processes it owns, and for an iOS simulator, its device and runtime
 * as the simulator names them. An Android app's bundle id is its package, and its device is the emulator or device as
 * agent-device names it. The runner embeds the execution identity read from the real target.
 */
export type NativeRuntimeIdentity = { readonly execution?: NativeExecutionIdentity } & (
  | {
      readonly kind: 'ios-simulator'
      readonly bundleId: string
      readonly appVersion?: string
      readonly appPath: string
      readonly device: string
      readonly runtime: string
      readonly processIds: readonly number[]
    }
  | { readonly kind: 'macos'; readonly bundleId: string; readonly appVersion?: string; readonly appPath: string; readonly processIds: readonly number[] }
  | { readonly kind: 'android'; readonly bundleId: string; readonly appVersion?: string; readonly appPath: string; readonly device: string; readonly processIds: readonly number[] }
)

export type RuntimeIdentity = WebRuntimeIdentity | NativeRuntimeIdentity

/**
 * Who holds a session: the run, and the test, attempt and app within it. An attempt gives each of its apps a session
 * of its own, so an attempt and an app name one session.
 */
export type SessionOwner = { readonly runId: string; readonly testId: string; readonly attemptId: string; readonly app: string }

/**
 * A session's identity: its id, which every observation it serves and every piece of evidence it captures carries,
 * who holds it, and what it runs on.
 */
export type SessionIdentity = { readonly sessionId: string; readonly owner: SessionOwner; readonly runtime: RuntimeIdentity }

/**
 * How far a command's input got. Every event a command sends to act is input, a click's mouse move among them, since
 * a move can set off hover handlers. `not_sent`: no input event went. It does not mean nothing changed: before any
 * input, on every look while an action waits for its element, the readiness look may have focused the element (for
 * `fill` and `press`), selected a field's text (for `fill`) or scrolled the element into view (for every action but
 * `press`), and the page's focus, blur and scroll handlers run on those. A driver author or a replay host must not
 * read `not_sent` as an untouched page. `sent`: the target confirmed each input that went, so it may have acted.
 * `unknown`: an input went and no confirmation came back: the connection was lost, the time ran out, or the browser
 * answered it with an error. Chrome's error answer does not prove the event was not dispatched, so it counts as
 * unknown, as the failure beside it says Retest cannot tell; an earlier event the target confirmed does not make it
 * sent. Input that may have gone is never sent again. Stopping a command sends nothing more and never takes back
 * input that went.
 */
export type InputDispatch = 'not_sent' | 'sent' | 'unknown'

/**
 * A command's answer, and how far its input got. A command whose session was lost after its input went answers
 * `outcome_unknown`, with `input` `sent` or `unknown`; the runner keeps that answer and the last document it saw the
 * page commit, and takes no screenshot of a session that is gone.
 */
export type DispatchedCommand = { readonly result: CommandResult; readonly input: InputDispatch }

/**
 * The session and generation an observation belongs to. A generation is one document of a web page, or one launch
 * of a native app. A reference to what an observation saw is good only in the session that served it: the parent
 * hands the test process each look's id with its session, and refuses an assertion that sends back another session,
 * as one replaying a look an earlier attempt served would. To act, a reference is good only while its generation is
 * current. Chromium keeps that rule inside the page: each action's element is readied and guarded in
 * the document's own execution context, input readied in a document that has gone is never sent, and the element is
 * looked for again in the document that replaced it. Chromium does not report its generation.
 */
export type ObservationScope = { readonly sessionId: string; readonly generation: number }

/**
 * How to launch a browser. `hiddenVariables` are environment variables its process must not see, such as the ones AI
 * judges' credentials are read from; the browser inherits every other variable of this process.
 */
export type OutputRedactor = { write(text: string): string; end(): string; cut?(): string }
export type LaunchOptions = { executablePath: string; logFile: string; headless: boolean; hiddenVariables?: readonly string[]; redact?: (text: string) => string; redactStream?: () => OutputRedactor }

/**
 * A browser context's proxy: Chrome's proxy server, `scheme://host:port`, and its bypass rules. Loopback
 * addresses go around the proxy unless `bypass` holds `<-loopback>`.
 */
export type ProxyOptions = { server: string; bypass: readonly string[] }

/**
 * How to open a page. Relative `goto` URLs resolve against `baseUrl`. `emulation` applies before the page loads
 * anything; without its `userAgent` the page keeps the browser's own. `storageState` is restored before the
 * test's first command: its cookies in the new context, and each origin's `localStorage` before that origin's
 * own scripts run. `proxy` is a setting of the page's new browser context, so every request of the page goes
 * through it. `downloads` is the absolute folder the context saves the page's downloads in; without it, the browser
 * refuses every download. `context` holds the context's other settings, with each secret's value read; only the
 * Playwright driver takes them, and the runner refuses them by name before any other driver is asked.
 */
export type NewPageOptions = { baseUrl?: string; emulation?: Emulation; storageState?: StorageState; proxy?: ProxyOptions; downloads?: string; context?: ContextSettings }

/**
 * What `readPage` saw. `url` is the main frame's origin and path as of its latest commit, and `title` the
 * document's title as the page has it, when it has one; the parent redacts, cleans and cuts it. `navigating` is
 * true while the frame is opening another document. `found` answers each query in order. `body` is false when the
 * document has no body, such as an XML or SVG document, so it has no visible text to read and `found` says nothing.
 */
export type PageReading = { url: string | undefined; title?: string | undefined; navigating: boolean; found: boolean[]; body?: false }

/**
 * A navigation of the main frame, told when it commits. `url` is its origin and path. `title` settles, and never
 * rejects, with the document's title as the page has it, or undefined when it has none: once its
 * `DOMContentLoaded` fires, once the next command to the page begins, or one second after the commit, whichever
 * comes first, and at the next commit with the title it had then. A navigation within the document settles at
 * once, with the title as it stands. `cause` says what started it, and `document` whether it committed a new
 * document or moved to a new path within the one the frame held. `commandToken` is the token `execute` was given
 * for the command whose input or `goto` started it, when one did, however late it commits.
 */
export type PageNavigation = {
  url: string
  title: Promise<string | undefined>
  cause: NavigationCause
  document: NavigationDocument
  commandToken?: number
  /** The HTTP status of the response the new document came from, on a driver that tells it (C-065). */
  status?: number
}

/**
 * A `fill` whose value is the text to type. The parent reads a secret, and checks the page's origin may take
 * it, before the page sees the command, so the page never holds a secret reference. `secret` is the value's
 * label: the name of the secret it came from, written `{{name}}` wherever the page would name the value.
 *
 * `allowedOrigins` binds the text to those origins. The page checks the document's origin in the same call that
 * focuses the field, and from before the focus until the text arrives it cancels any navigation the page starts
 * to another document. While the browser is on a navigation of the frame, one the page began earlier or a
 * server redirected, the fill waits for the document it brings and checks that one instead. Should a document
 * still arrive while the text is on its way, its own guard stops the text. In every case the fill fails with
 * `not_actionable` naming the origin, and the text reaches no document Retest did not check.
 */
export type ResolvedFill = { kind: 'fill'; locator: LocatorRecipe; value: string; secret?: string; allowedOrigins?: readonly string[]; sequentially?: true; delay?: number }

/**
 * A `goto` whose target is an address. The parent reads a link from an inbox, and checks its origin may open it,
 * before the page sees the command, so the page never holds a link reference.
 */
export type ResolvedGoto = { kind: 'goto'; url: string; waitUntil?: LoadState; referer?: string }

/**
 * A `setInputFiles`, or a file picker's `setFiles`, whose files are absolute paths on this machine: the parent checks
 * each path the test gave, and writes a file given by content to a folder of its own, before the page sees the
 * command. `mimeTypes` holds, by each file's place, the type the test named for a file by content, or null; the page
 * checks it against the type the browser gives the file. `chooser` is the id the page gave a picker it caught.
 */
export type ResolvedInputFiles = Extract<PageCommand, { kind: 'setInputFiles' | 'setChooserFiles' }> & { paths: readonly string[]; mimeTypes: readonly (string | null)[] }

/**
 * A page command as the page runs it: every `fill` carries the text to type, every `goto` an address and every
 * command that gives an input files their paths, and every other command, `select`, `check`, `uncheck` and `scroll`
 * among them, is as the test sent it.
 */
export type BrowserCommand =
  | Exclude<PageCommand, { kind: 'fill' | 'goto' | 'swipe' | 'nativeKeyboard' | 'nativeAlert' | 'setInputFiles' | 'setChooserFiles' | 'observeScreenshot' | 'setViewportSize' | 'check' | 'uncheck' | 'clear' | AddedCommand['kind'] }>
  | ResolvedFill
  | ResolvedGoto
  | ResolvedInputFiles
  | ResolvedTick

/**
 * A `check` or `uncheck` as the page runs it. `tap` says the runner decided that its click is a tap, since the app's
 * target emulates a touch screen (R7). A driver that leaves the look to the runner (`runnerLooks`) taps or
 * clicks as told.
 */
export type ResolvedTick = Extract<PageCommand, { kind: 'check' | 'uncheck' }> & { readonly tap?: true }

/**
 * How long `close` waits for a browser's process group to go once it has been killed. A killed process takes a
 * moment to go, so this is the one wait no budget sets: it stands however small the budget is.
 */
export const closeGraceMs: number = 1000

/**
 * What sessions open in, whatever the kind of target. It tells of its loss once, to every listener, even one that
 * arrives after it. A loss ends each session in it: a command whose input may have gone answers `outcome_unknown`,
 * and one that sent nothing `session_lost`. `close` is finite, and a failure to close is reported beside the
 * failure that ended the test, never in its place.
 */
export interface SessionRuntime {
  readonly identity: RuntimeIdentity
  readonly connected: boolean
  /** Settles after stdout/stderr, every issued log write and the log close; present on runtimes that own output. */
  readonly outputSettled?: Promise<void>
  /** Returns a function that removes the listener. */
  onDisconnect(listener: (reason: string) => void): () => void
  /** Ends the runtime and everything it started within `timeoutMs`. A second call waits for the first. */
  close(timeoutMs: number): Promise<void>
}

/**
 * One app's page or window in one attempt, as every driver offers it. Each command is bounded by its `timeoutMs`
 * and never throws for a page or application problem: the answer carries the failure, and says how far the input
 * got. Aborting `signal` stops the command: input not yet sent is never sent, and input already sent is not taken
 * back. The failure then takes its class from `signal.reason`, a `Failure`, and anything else counts as a timeout.
 * `dispose` is finite, and its failure never replaces the one that ended the test.
 */
export interface Session<Command> {
  dispatch(command: Command, timeoutMs: number, signal?: AbortSignal, commandToken?: number): Promise<DispatchedCommand>
  /** A PNG of what the session shows, within `timeoutMs`. Sends no input. */
  screenshot(timeoutMs: number): Promise<Uint8Array>
  capture?(timeoutMs: number): Promise<{ readonly ok: true; readonly capture: SessionCapture } | { readonly ok: false; readonly failure: Failure }>
  cancel?(reason: Failure): void
  reconcile?(timeoutMs: number): Promise<readonly SessionUnknownOutcome[]>
  readonly unknownOutcomes?: readonly SessionUnknownOutcome[]
  dispose(timeoutMs: number): Promise<void>
}

/** Navigation, a web capability: `goto` among the commands, and the page's address, title and committed navigations. */
export interface NavigationCapability {
  /**
   * The main frame's origin and path as of its latest commit, as navigations are told, or undefined while it has
   * none. The parent's secret origin check reads it, so it never waits for a title.
   */
  readonly url: string | undefined
  /**
   * Reads the page's address, its title and whether its visible text holds each query, within `timeoutMs`. Sends
   * no input. The visible text is `document.body.innerText` of the top-level document, its whitespace normalised as
   * locators normalise it, and lowercased when the query ignores case. It never leaves the page: only the answers do,
   * one for each query.
   */
  readPage(queries: readonly TextQuery[], timeoutMs: number): Promise<PageReading>
  /**
   * Main frame navigations, each told when it commits: a new document, or a new path within the document. Returns
   * a function that removes the listener.
   */
  onNavigation(listener: (navigation: PageNavigation) => void): () => void
}

/**
 * Storage state, a web capability: the context's cookies and `localStorage` read back here, and restored into a new
 * context by `NewPageOptions.storageState`.
 */
export interface StorageStateCapability {
  /**
   * Reads the context's cookies, and `localStorage` for each origin the page visited, within `timeoutMs`. What
   * it returns holds session cookies: it goes to the run folder's `states` and nowhere else.
   */
  captureState(timeoutMs: number): Promise<StorageState>
}

/**
 * Contexts, the proxy and emulation, web capabilities: each session opens in a new browser context of its own,
 * whose `NewPageOptions` give its storage state, its proxy and the screen it emulates.
 */
export interface ContextCapability {
  /** Opens a page in a new browser context within `timeoutMs`. */
  newPage(options: NewPageOptions, timeoutMs: number): Promise<WebSession>
}

/** A browser this run launched, with its own process group and temporary profile. */
export interface OwnedBrowser {
  /**
   * What the driver that launched it declares it can do, which the runner reads before it opens a page with an emulated
   * screen, a proxy or a saved state (`src/driver/capabilities.ts`).
   */
  readonly capabilities: DriverDeclaration
  readonly product: string
  readonly version: string
  readonly userAgent: string
  /** The browser's process id, which is also its process group. */
  readonly pid: number
  /** The absolute path of the executable that was launched. */
  readonly executablePath: string
  readonly connected: boolean
  /** Settles after every stdout/stderr log write and the log close, when this runtime owns output. */
  readonly outputSettled?: Promise<void>
  /** Process and output completion, independent of whether another cleanup step failed. */
  readonly gone?: Promise<void>
  /** Opens a page in a new browser context within `timeoutMs`. */
  newPage(options: NewPageOptions, timeoutMs: number): Promise<OwnedPage>
  /** Returns a function that removes the listener. */
  onDisconnect(listener: (reason: string) => void): () => void
  /**
   * Asks the browser to close and ends its process group at once, since a test browser has nothing to save and
   * Chrome's own shutdown takes about half a second. `close` waits up to `closeGraceMs` for the group to go, within
   * `timeoutMs`. Resolves once the group is gone and the profile is removed. A second call waits for the first.
   */
  close(timeoutMs: number): Promise<void>
}

/** A web page as the runner holds it: its commands, navigation, storage state, a screenshot and disposal. */
export interface OwnedPage extends NavigationCapability, StorageStateCapability {
  /**
   * What the page's driver declares it can do. The runner reads it before it calls: a command or a request whose
   * capability is not declared never reaches the page, and fails with the one error (`src/driver/capabilities.ts`).
   */
  readonly capabilities: DriverDeclaration
  identify?(session: SessionIdentity): void
  /**
   * Runs a command within `timeoutMs`, and answers as `Session.dispatch` does, without saying how far the input got.
   * Never throws for a page or application problem; the result carries the failure instead. Aborting `signal` stops
   * the command: input not yet sent is never sent, and input already sent is not taken back. The failure then takes
   * its class from `signal.reason`, a `Failure` (anything else counts as a timeout), and says whether input was sent.
   * `tap` needs a page that emulates a touch screen. A result that passed names the page the command went to in
   * `page`, read in the same call that checked or read the element, and after `load` for a `goto`. Before a command
   * goes past its start, every navigation already told has its `title` settled. A navigation the command's input or
   * `goto` started carries `commandToken` back. An `observe` answers with `changes`, how many times the document has
   * changed as the page counts it; one with `after` first waits for the count to pass `after.changes`, or for
   * `after.waitMs`, and says how long in `waitedMs`.
   */
  execute(command: BrowserCommand, timeoutMs: number, signal?: AbortSignal, commandToken?: number): Promise<CommandResult>
  screenshot(timeoutMs: number): Promise<Uint8Array>
  /**
   * Whether the main frame is on its way to another document, as `readPage` reports `navigating`: from the moment the
   * page asks for one, or the browser begins one, until it commits or the browser gives it up. A capability of Chromium
   * pages, answered at once from what the page has been told, with no call to the browser. The runner holds every look
   * while it is true (C-054).
   */
  openingDocument?(): boolean
  /**
   * Set by a driver that leaves the look before an action to the runner (SURFACE part 5, "Who does what"). The
   * runner looks once and again through `execute({ kind: 'observe' })` until each element the action names matches
   * exactly one, judges what R7 asks of it, words every refusal, and only then hands the action over with what is left of
   * its time. Such a driver's look returns every match and never picks one, and its finder names a table row from its
   * cells. Absent on the phone and Mac drivers, which keep their own looks this round.
   */
  readonly runnerLooks?: true
  /**
   * Whether this page's context emulates a touch screen, as Retest opened it; a popup shares
   * its opener's context and answers the same. On a driver that leaves the look to the runner, a click on such a page is
   * sent as a tap (R7), so the runner asks the page the action is for, every time. Absent on drivers that tap by
   * themselves.
   */
  emulatesTouch?(timeoutMs: number): Promise<boolean>
  /**
   * The runner's look before an action at the element the action is for, on a driver that
   * leaves the look to the runner and offers element identity. It is `execute({ kind: 'observe' })` in every way, held
   * as every look is, and it also gives the key of each element it lists, as a keyed read does, so the runner hands the
   * action to the element it judged through `dispatchTo`.
   */
  lookToAct?(recipe: LocatorRecipe, timeoutMs: number, signal?: AbortSignal): Promise<KeyedLook>
  /**
   * What the driver's guard on input did for the command whose answer `result` is, read in the same process as the
   * answer arrives: how many input events it stopped before the page heard them, and whether it was in place in every
   * document the input went to (D28, D46). Undefined for a command that sent no input through a guard. The runner writes
   * it on the step's record (`stoppedEvents`, `unguarded`).
   */
  inputGuardOf?(result: CommandResult): InputGuardFacts | undefined
  /**
   * The test's route that answered the document the page's main frame shows now, and that document's address, or
   * undefined for a document the app served. The runner asks it as it writes a check that passed: a check of a page the
   * test's own route answered proves nothing about the app (R2).
   */
  madeUpDocument?(): MadeUpDocument | undefined
  /** How many inputs the page was sent, the requests its last input action sent that are open, and a wait for none: the one answered, if any (R2). */
  readonly inputRequests?: { readonly inputs: number; readonly open: ReadonlyMap<unknown, unknown>; readonly unanswered: boolean; answered(): Promise<{ readonly method: string; readonly path: string } | undefined> }
  /** How many documents, of any frame, a route of the test answered in the page's browser context so far. */
  madeUpDocuments?(): number
  /** How many requests of any kind, documents included, a route of the test answered in the page's browser context so far. */
  madeUpResponses?(): number
  /**
   * A picture for a screenshot comparison, a capability of Chromium pages: the viewport, or the one shown element
   * `request.locator` finds, clipped to its box, with the device scale factor it was taken at, within `timeoutMs`. Sends
   * no input. Absent on a driver that has only `screenshot`, whose comparisons take the viewport alone.
   */
  takePicture?(request: PictureRequest, timeoutMs: number, signal?: AbortSignal): Promise<TakenPicture>
  /** Disposes the page's browser context. */
  dispose(timeoutMs: number): Promise<void>
  /**
   * Diagnostics, a capability of Chromium pages: starts collecting the page's console messages, runtime errors and
   * network metadata into `sink`, within `timeoutMs`, and resolves with what the collection covers. The parent calls
   * it before the page's first navigation, and stops it once the attempt's checks are over. Collecting is read-only:
   * it sends no input, never reads a page object and never asks for a body. Rejects when capture cannot start. Absent
   * on a driver that collects nothing, whose results then say so.
   */
  collectDiagnostics?(sink: DiagnosticSink, timeoutMs: number): Promise<DiagnosticCollection>
  /**
   * Dialogs, a capability of web pages: arms the page, at once, for its next JavaScript dialog, which it then hands to
   * the test instead of answering it. The wait lasts `timeoutMs`, and `signal` stops it. A page that cannot hand a dialog
   * over answers `unsupported`, naming its engine; a page without the method has no dialogs to give.
   */
  armDialog?(timeoutMs: number, signal?: AbortSignal): DialogArming
  /** Answers, within `timeoutMs`, a dialog the page handed to the test: accepted, with a prompt's text, or dismissed. */
  answerDialog?(id: string, reply: DialogReply, timeoutMs: number): Promise<RequestResult>
  /** Hears each dialog the page answered itself because nothing waited for it. Returns a function that stops listening. */
  onUnwaitedDialog?(listener: (dialog: UnwaitedDialog) => void): () => void
  /**
   * Popups, a capability of Chromium, Firefox and WebKit pages: arms the page for the next page it opens, which it hands
   * to the test as a page of its own, held before its first document, or on Firefox set up before it. A page that cannot
   * answers `unsupported`, naming its engine.
   */
  armPopup?(options: PopupWaitOptions): Promise<PopupArming>
  /** File pickers and downloads, a capability of Chromium, Firefox and WebKit pages. Absent on a driver that has neither. */
  readonly files?: FilesCapability | undefined
  /** Tells of each request a route matched whose answer Chrome refused, which the page failed in its place. */
  onRouteRefused?(listener: (refusal: RouteRefusal) => void): () => void
  /**
   * Routes by Playwright's rules, a capability of the Playwright driver (C-041, C-042): adds a route of this page, or with
   * `scope` 'context' of its browser context, which answers every page of the context, the popups it opens included,
   * after a page's own routes. A glob follows Playwright's rules, and one that starts with neither `*` nor a scheme is
   * read against the page's base address; a regular expression and a URL pattern are taken too. A page without it
   * changes no route, and the runner refuses each change by name.
   */
  addRouteIn?(scope: RouteScope, pattern: RoutePattern, answer: RouteAnswerRecord, timeoutMs: number): Promise<RequestResult>
  /**
   * Removes the routes of `scope` added with `pattern`, or every route of `scope` when `pattern` is undefined, within
   * `timeoutMs`, and says how many went.
   */
  removeRoutesIn?(scope: RouteScope, pattern: RoutePattern | undefined, timeoutMs: number): Promise<RouteRemoval>
  /**
   * For verify: tells of each POST, PUT, PATCH or DELETE fetch or XHR the page sends to its own origin, and, once it was
   * routed, whether a route of the test answered it. Returns a function that stops.
   */
  onWriteRequest?(listener: (sent: WriteRequest, routed: () => boolean) => void): () => void
  /**
   * For verify's network-fail mutant: answers each fetch or XHR of the page like `request`, whatever its query, with
   * status 500 and `{"error":"retest-mutant"}` while `fails()` says so, so none reaches the app.
   */
  failRequests?(request: WriteRequest, fails: () => boolean, timeoutMs: number): Promise<RequestResult>
  /**
   * Waits set up before their action, as `page.waitForEvent()` sets them up, a capability of the Playwright driver
   * (C-032): the page arms for its next dialog, popup, file picker or download the moment such a wait arrives, before
   * the command that opens it. A page without it is refused such a wait by name.
   */
  readonly waitsForEvents?: true
  /**
   * The viewport's size, changed on the open page within `timeoutMs`, a capability of the Playwright driver's pages:
   * the width and height alone, as Playwright changes them; the pixel ratio and a mobile layout stay as the page opened
   * with. Answers as `execute` does. A page without the method cannot change its size, and the runner says so by name.
   */
  setViewportSize?(size: { readonly width: number; readonly height: number }, timeoutMs: number, signal?: AbortSignal): Promise<CommandResult>
  /**
   * A command only a capable driver takes, run within `timeoutMs` and answered as `execute` answers: `focus`, `blur`
   * and `scrollIntoView` of the one element a locator finds, and the wait of `observeLoadState`. The runner calls it
   * only for a capability the driver declared, after its own look before the action; a page without it is refused by
   * name. With `key`, the element that look judged, the command acts on that node or on none, as `dispatchTo` holds an
   * action to it.
   */
  executeAdded?(command: AddedCommand, timeoutMs: number, signal?: AbortSignal, commandToken?: number, key?: string): Promise<CommandResult>
  /**
   * The main frame's whole address as of its latest commit, query and fragment included, as the driver has it now, on a
   * driver that tells it (C-066). The runner hands it, redacted, to the test's `page.url()`, which reads it at
   * once. Absent on the phone and Mac drivers, whose apps have no address.
   */
  readonly address?: string | undefined
  /**
   * Tells the main frame's whole address each time it changes: a new document, a move within one, and a new query or
   * fragment alone, which is no navigation. Returns a function that stops telling. A capability of the drivers that have
   * `address` (C-066).
   */
  onAddress?(listener: (address: string) => void): () => void
}

/**
 * A command only a driver that declares its capability takes, through `executeAdded`, never through `execute`: moving
 * the focus onto an element (`focus`) or off it (`blur`), scrolling an element into view, waiting for a load state of
 * the page's document, and a call of `page.mouse`, `page.clock`, `page.request`, cookies or storage. A `clear` reaches a
 * page as the `fill('')` it is.
 */
export type AddedCommand = Extract<PageCommand, { kind: 'focus' | 'blur' | 'scrollIntoView' | 'observeLoadState' | 'mouse' | 'clock' | 'request' | 'storage' }>

export function isAdded(command: PageCommand): command is AddedCommand {
  return ['focus', 'blur', 'scrollIntoView', 'observeLoadState', 'mouse', 'clock', 'request', 'storage'].includes(command.kind)
}

/** A document a route of the test answered: the route's pattern as the record names it, and the address, origin and path. */
export type MadeUpDocument = { readonly route: string; readonly address: string }

/**
 * What a guard on input did for one command: the input events it stopped, whether a guard answered and judged every
 * input of it (`inPlace`), and whether the page had erased the guard, which listened again before it judged (`erased`).
 */
export type InputGuardFacts = { readonly stoppedEvents: number; readonly inPlace: boolean; readonly erased?: true }

/** A file picker a page caught for a test: the id the page gave it, and whether its input takes several files. */
export type CaughtChooser = { readonly id: string; readonly multiple: boolean }

/**
 * A page armed for the next file picker it opens. `opened` settles once one opens. `release` lets go of the arm when
 * no picker is wanted any more; a picker that opens after it is one nobody expected.
 */
export type ChooserArm = { readonly opened: Promise<CaughtChooser>; release(): void }

/**
 * How a download ended, as the browser said: the file it saved, or that it stopped, with how many bytes had arrived of
 * how many when the browser says so, and, from a browser that gives one, its own words for why it stopped. Firefox
 * gives neither count for a download it stopped, and they are absent then.
 */
export type DownloadEnd =
  | { readonly state: 'completed'; readonly filePath: string; readonly receivedBytes: number; readonly totalBytes: number }
  | { readonly state: 'canceled'; readonly receivedBytes?: number; readonly totalBytes?: number; readonly reason?: string }

/** Where a download began, when not in the page itself or a frame inside it: a page it opened, or another page. */
export type DownloadStart = 'popup' | 'other'

/**
 * A download a page began, as the browser told it: its id, the address it comes from, the name the browser suggests
 * for it, where it began when that was not the page itself or a frame inside it, and its end once the browser says it
 * completed or stopped. `progress` is how many bytes had arrived of how many when the browser last said; a total of 0
 * means the server gave none. It is undefined from a browser that tells no progress, as Firefox does.
 */
export type PageDownload = {
  readonly guid: string
  readonly url: string
  readonly suggestedFilename: string
  readonly startedIn?: DownloadStart
  readonly ended: Promise<DownloadEnd>
  progress(): { readonly receivedBytes: number; readonly totalBytes: number } | undefined
}

/**
 * File pickers and downloads on a page. Every file picker the page opens is caught, and never shown: the one a test
 * armed for goes to it, and any other fails the action that opened it and is cancelled, as a person closing it would.
 * `onDownload` tells of every download its browser context makes, from the moment it is added, and returns a function
 * that removes the listener; it is absent on a page whose browser context refuses downloads. `downloadsRefused` says
 * why a page that could otherwise save downloads saves none, as an Electron window in a session of its own does.
 */
export interface FilesCapability {
  armFileChooser(): ChooserArm
  onDownload?(listener: (download: PageDownload) => void): () => void
  readonly downloadsRefused?: Failure
  /**
   * How many file pickers the page opened that nobody waited for since an action last took them, each closed unanswered,
   * once the browser's word of any picker already opened has been heard, within `timeoutMs`; taking them counts each
   * once. The runner asks once as a test's body ends, so a picker opened after the last action fails the test (R8).
   */
  unasked?(timeoutMs: number): Promise<number>
}

/**
 * One locator's matches as a keyed read saw them: the observation `observe` answers, and a key for each element it
 * lists, in the same order.
 */
export type KeyedRead = { readonly observation: Observation; readonly keys: readonly string[] }

/** A look's answer, as `observe` gives it, and the key of each element it lists; no key when it failed. */
export type KeyedLook = { readonly result: CommandResult; readonly keys: readonly string[] }

/** A keyed read of several locators, taken at once, and the page it read; or why there is none. */
export type KeyedReading = { readonly ok: true; readonly reads: readonly KeyedRead[]; readonly page?: PageFacts } | { readonly ok: false; readonly failure: Failure }

/**
 * Element identity, a web capability: telling one element from another from one call to the next, which text never
 * does, since two elements can show the same and a page can put one in another's place. A driver offers it by these
 * two methods; the agent sessions detect them on the page. Chromium's page offers it.
 */
export interface ElementIdentity {
  /**
   * Reads each locator's matches as `observe` does, all in one task of the page's current main-frame document, so
   * nothing of the page runs between them, and gives each element listed a key: the same key for the same node in
   * every read of that document, never the key of another node, and a key read in an earlier document matches
   * nothing. `keys.length` equals the elements the observation lists. Sends no input.
   */
  readElements(locators: readonly LocatorRecipe[], timeoutMs: number, signal?: AbortSignal): Promise<KeyedReading>
  /**
   * Sends `command` as `dispatch` does, and only to the node `key` names: in the task that readies the element, the
   * task of the hit test, the command's locator must find that node, or the command is refused at once, with no wait
   * for the element to come back, as `not_actionable` with `details.refused` `'moved'`, and no input goes. A command
   * that acts on no element is refused with `usage`, since there is no node to hold it to.
   */
  dispatchTo(command: BrowserCommand, key: string, timeoutMs: number, signal?: AbortSignal, commandToken?: number): Promise<DispatchedCommand>
}

/** A web session: the shared commands, with navigation and storage state. A Chromium page is one. */
export interface WebSession extends Session<BrowserCommand>, OwnedPage {
  identify?(session: SessionIdentity): void
  frameSource?(identity: RecordIdentity): FrameSource
}

/**
 * A web runtime: a browser whose every session opens in a new context of its own, with its storage state, proxy and
 * emulation. A Chromium browser is one.
 */
export interface WebRuntime extends SessionRuntime, ContextCapability, OwnedBrowser {
  readonly identity: WebRuntimeIdentity
  newPage(options: NewPageOptions, timeoutMs: number): Promise<WebSession>
}

/**
 * A browser's identity as a web runtime, from what the browser reported at launch.
 *
 * @example webRuntimeIdentity(browser, 'chromium') // { kind: 'web', engine: 'chromium', product: 'Chrome', version: '154.0.8037.92', executablePath, processIds: [4242] }
 */
export function webRuntimeIdentity(browser: Pick<OwnedBrowser, 'product' | 'version' | 'executablePath' | 'pid'>, engine: WebEngine): WebRuntimeIdentity {
  const { product, version, executablePath, pid } = browser
  return { kind: 'web', engine, product, version, executablePath, processIds: [pid] }
}

/** A native app build to install or launch: the absolute path of its app bundle. */
export type LaunchSpec = { readonly arguments: readonly string[]; readonly environment: Readonly<Record<string, string>> }

export type SessionCapture = NativeCapture | { readonly png: Uint8Array; readonly source: 'chromium'; readonly reference: { readonly sessionId: string }; readonly capturedAt: string }
export type SessionUnknownOutcome = UnknownOutcome | NativeUnknownOutcome

export type AppBuild = { readonly appPath: string }

/** Where a native app is: not running, or running in the background or in the foreground. */
export type AppState = 'not_running' | 'background' | 'foreground'

/**
 * What a native session starts from. Relaunching an app clears nothing by itself: `appData` and `keychain` each say
 * whether the driver resets it before the session starts, or keeps what the last session left.
 */
export type ResetPolicy = { readonly appData: 'reset' | 'kept'; readonly keychain: 'reset' | 'kept' }

/** A gesture on the element a locator finds, or without one, on the centre of the screen. */
export type Gesture =
  | { readonly kind: 'tap'; readonly locator?: LocatorRecipe }
  | { readonly kind: 'swipe'; readonly locator?: LocatorRecipe; readonly direction: 'up' | 'down' | 'left' | 'right' }

/** A request a page sent that may write: its method, its address's origin, and its pathname with each id written `:id`. */
export type WriteRequest = { readonly method: string; readonly origin: string; readonly path: string }

/** A request's answer: done, or the failure that says why not. */
export type RequestResult = { readonly ok: true } | { readonly ok: false; readonly failure: Failure }

/** A request's answer, and how far the request got, as `InputDispatch` counts it for input. */
export type DispatchedRequest = { readonly result: RequestResult; readonly input: InputDispatch }

/** Where an app is, or the failure that says why it could not be read. */
export type AppStateReading = { readonly ok: true; readonly state: AppState; readonly endedUnexpectedly?: boolean } | { readonly ok: false; readonly failure: Failure }

/**
 * An app's lifecycle, a native capability: install a build, launch the app, bring it to the front, terminate it and
 * read where it is. Each request is bounded by its `timeoutMs` and never throws for an app or platform problem: the
 * answer carries the failure, and says how far the request got, so a `terminate` whose time ran out after it went
 * answers `unknown`. Aborting `signal` stops the request: one not sent is never sent, and one that went is not taken
 * back. Terminating an app resets none of its data; `resetPolicy` says what a session starts from.
 */
export interface AppLifecycleCapability {
  readonly resetPolicy: ResetPolicy
  install?(build: AppBuild, timeoutMs: number, signal?: AbortSignal): Promise<DispatchedRequest>
  launch(timeoutMs: number, signal?: AbortSignal, spec?: LaunchSpec): Promise<DispatchedRequest>
  activate(timeoutMs: number, signal?: AbortSignal): Promise<DispatchedRequest>
  terminate(timeoutMs: number, signal?: AbortSignal): Promise<DispatchedRequest>
  /** Sends nothing to the app. */
  appState(timeoutMs: number, signal?: AbortSignal): Promise<AppStateReading>
}

/** Gestures, a native capability: each sent once as real input, as `Session.dispatch` sends a command. */
export interface GestureCapability {
  gesture(gesture: Gesture, timeoutMs: number, signal?: AbortSignal): Promise<DispatchedRequest>
}

/** A native session: commands, lifecycle, gestures, capture and its unresolved action outcomes. */
export interface NativeSession<Command> extends Session<Command>, AppLifecycleCapability, GestureCapability {
  capture(timeoutMs: number): Promise<{ readonly ok: true; readonly capture: NativeCapture } | { readonly ok: false; readonly failure: Failure }>
  cancel(reason: Failure): void
  reconcile(timeoutMs: number): Promise<readonly SessionUnknownOutcome[]>
  readonly unknownOutcomes: readonly SessionUnknownOutcome[]
}

/** What native sessions open in: a simulator, or the Mac Retest runs on. */
export interface NativeRuntime extends SessionRuntime {
  readonly identity: NativeRuntimeIdentity
  openSession(options: NativeSessionOptions, timeoutMs: number, signal?: AbortSignal): Promise<{ readonly ok: true; readonly session: NativeAppSession } | { readonly ok: false; readonly failure: Failure }>
}

/** Thrown when a browser cannot be launched. The message names the problem. */
export class LaunchError extends Error {
  override readonly name = 'LaunchError'
  readonly failure: Failure

  constructor(message: string, options?: ErrorOptions & { failureClass?: 'setup_failed' | 'cleanup_failed' }) {
    super(message, options)
    this.failure = { class: options?.failureClass ?? 'setup_failed', message }
  }
}
