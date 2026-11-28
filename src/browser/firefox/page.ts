import type { BidiClient } from './bidi-client.ts'
import type { BrowserCommand, DispatchedCommand, ElementIdentity, FilesCapability, KeyedReading, PageDownload, PageNavigation, PageReading, RequestResult, SessionIdentity, TextQuery, WebSession } from '../contract.ts'
import type { PopupEnd, PopupWaitOptions } from '../popups.ts'
import type { ActionTarget, ReadyTarget } from '../actionability.ts'
import type { ActionIntent, PasswordValues, PlannedKey, Pointer, SelectPlan, Selection } from '../element-queries.ts'
import type { Guard, GuardedIntent, GuardVerdict } from '../input-guard.ts'
import type { Traversal } from './navigation.ts'
import type { DiagnosticCollection, DiagnosticSink } from '../../diagnostics/observations.ts'
import type { ObserveAfter, CommandResult, PageObservation } from '../../protocol/commands.ts'
import type { Emulation } from '../../protocol/emulation.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { RecordIdentity } from '../../protocol/identity.ts'
import type { Key, ModifierName } from '../../protocol/keys.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import type { PageFacts } from '../../protocol/page-facts.ts'
import type { Infer, Schema } from '../../protocol/schema.ts'
import type { StorageState, StoredOrigin } from '../../protocol/storage-state.ts'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { waitBeforeRead } from '../../assertions/wait-before-read.ts'
import { FirefoxCollector } from '../../diagnostics/firefox-collector.ts'
import { isNavigationKind } from '../../protocol/commands.ts'
import { Deadline, monotonicClock } from '../../protocol/deadline.ts'
import { formatSessionId } from '../../protocol/evidence.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { namedKeys, parseKey } from '../../protocol/keys.ts'
import { describeLocator } from '../../protocol/locator.ts'
import { optionChoicesProblem } from '../../protocol/option-choices.ts'
import { s } from '../../protocol/schema.ts'
import { scrollProblem } from '../../protocol/scroll-delta.ts'
import { secretPlaceholder } from '../../protocol/secret.ts'
import { isWebUrl } from '../../protocol/url.ts'
import { describePoint } from '../../protocol/viewport-point.ts'
import { invalidSelector, shadowRefused, waitUntilActionable } from '../actionability.ts'
import { BrowserError } from '../browser-error.ts'
import { CdpClosedError, CdpDisconnectedError, CdpInvalidResponseError, CdpTimeoutError } from '../cdp/errors.ts'
import { awaitCheckedState } from '../checked-state.ts'
import { commandStopped, connectionEnded, dialogOpened, failureFromError } from '../command-failures.ts'
import { Dispatch } from '../dispatch.ts'
import { documentFactsSchema, pageFactsOf, pageTitleOf } from '../document-facts.ts'
import { describeAction, describeChoices, dispatchPinned, observe, observeKeyed, readSelection } from '../element-queries.ts'
import { disarmGuard, guardFailure, guardInput } from '../input-guard.ts'
import { originRefusal } from '../origin-refusal.ts'
import { isGoneContext, IsolatedWorld } from '../isolated-world.ts'
import { clickAtRefused, doubleClickRefused } from '../click-refusals.ts'
import { dragRefused } from '../drag.ts'
import { routesRefused, type RouteRemoval } from '../routes.ts'
import { setInputFiles } from '../file-chooser.ts'
import { dialogsUnsupported, type DialogArming } from '../dialogs.ts'
import { browserCommandLocators, framesUnreached } from '../frames.ts'
import { rolesStopAtShadowRoots } from '../locate.ts'
import { layoutUnmeasured } from '../layout.ts'
import { type PopupArming } from '../popups.ts'
import { Listeners } from '../listeners.ts'
import { NavigationCauses } from '../navigation-causes.ts'
import { NavigationTitles } from '../navigation-titles.ts'
import { changeScript, guardScript, pageFactsFunction, pageLookFunction, readPageFunction } from '../page-scripts.ts'
import { wholePageUnread } from '../page-tree.ts'
import { originAndPath } from '../page-url.ts'
import { readLocalStorage } from '../storage-state.ts'
import { FirefoxFrameSource } from './capture.ts'
import { readBidi } from './bidi-client.ts'
import { BidiProtocolError } from './bidi-errors.ts'
import { cdpError, FirefoxBridge } from './bridge.ts'
import { FirefoxDownloads, FirefoxFileChoosers } from './files.ts'
import { FirefoxPagePopups, FirefoxPopupWatch } from './popups.ts'
import { clickAt, moveTo, pressedStrokes, pressKey, selectionProblem, toggleRefusal, typeText, typedStrokes, typingProblem, wheelAt, type Point } from './input.ts'
import { NavigationHold } from './navigation-hold.ts'
import { errorPageReason, navigate, NavigationWatcher, reload, traverse } from './navigation.ts'
import { navigationShim, relayScript, sandboxName, wrapped } from './sandbox.ts'
import { inWindowOrder } from './window-order.ts'
import { readFirefoxCookies, readFirefoxOriginStorage } from './storage.ts'
import { subscribedSchema } from './subscriptions.ts'

export type FirefoxPageOptions = {
  client: BidiClient
  /** The tab's browsing context, and the user context it was made in, which holds its storage alone. */
  context: string
  userContext: string
  baseUrl: string | undefined
  /** The viewport and pixel ratio, applied before the page opens anything. */
  emulation: Emulation | undefined
  /** Origins whose storage the user context already holds, from a restored state. */
  restoredOrigins: readonly string[]
  /** Receives errors thrown by navigation listeners. */
  onListenerError: (error: unknown) => void
  /**
   * Where the page's downloads go: the session's own folder, and the browser's own folder Firefox saves them in on
   * their way. Without it, Firefox refuses every download of the user context.
   */
  downloads?: FirefoxPageDownloads | undefined
}

/** The two folders a Firefox page's downloads pass through: Firefox's own on their way, then the session's. */
export type FirefoxPageDownloads = { readonly folder: string; readonly staging: string }

/**
 * What every page of one user context shares: the browser's connection and the user context, the channels Retest's
 * document script speaks through, that script, which the user context's preload script runs, and the watch for the
 * pages its pages open. The test's page made them as it opened; a popup is a page of the same user context.
 */
type UserContextScope = {
  readonly client: BidiClient
  readonly userContext: string
  readonly baseUrl: string | undefined
  readonly onListenerError: (error: unknown) => void
  readonly channels: { readonly changed: string; readonly documented: string }
  readonly script: string
  readonly watch: FirefoxPopupWatch
}

/** One page of a user context: its tab, the storage it began with, and, for a popup, the address its tab held when Firefox told of it. */
type PageParts = {
  readonly scope: UserContextScope
  readonly context: string
  readonly restoredOrigins: readonly string[]
  readonly popup?: { readonly url: string }
  readonly downloads?: FirefoxPageDownloads | undefined
}

// The network events every page of a user context hears from its start, through the user context's own subscription.
const userContextNetworkEvents = ['network.beforeRequestSent', 'network.responseStarted'] as const

type PointerAction = Extract<BrowserCommand, { kind: 'click' | 'tap' }>
/**
 * One guarded action. `hold` is the navigation hold of a fill bound to origins: a navigation it holds is one the fill
 * will refuse and cancel, which the action then never waits for, and each look for the element lets go what it held
 * before that look began (`NavigationHold` says why).
 */
type Acting = {
  locator: LocatorRecipe | undefined
  intent: GuardedIntent
  input: (target: ReadyTarget) => Promise<void>
  commandToken: number | undefined
  hold?: NavigationHold
}
type Executing = { timeoutMs: number; signal: AbortSignal | undefined; commandToken: number | undefined; dispatch: Dispatch }

const retryPauseMs = 20
const loadedPageReadMs = 1000
const firstSelectionPauseMs = 20
const maxSelectionPauseMs = 200
const listModifier: ModifierName = process.platform === 'darwin' ? 'Meta' : 'Control'
const screenshotCommand = 'take a screenshot'
const captureCommand = 'save the sign-in state'
const readCommand = 'read the page'
const collectCommand = 'collect diagnostics'
const guardInstallMs = 5000

const readingSchema = s.object({ found: s.array(s.boolean()), title: s.string(), body: s.boolean() })
const pageLookSchema = s.object({ url: s.string(), title: s.string(), cut: s.array(s.enum(['url', 'title'])) })
const screenshotSchema = s.object({ data: s.string() })
const contextEventSchema = s.object({ context: s.string() })
const navigationEventSchema = s.object({ context: s.string(), navigation: s.nullable(s.string()), url: s.string() })
const promptSchema = s.object({ context: s.string(), type: s.string() })
const responseSchema = s.object({
  context: s.string(),
  navigation: s.nullable(s.string()),
  request: s.object({ url: s.string() }),
  response: s.object({ status: s.number(), headers: s.optional(s.array(s.object({ name: s.string(), value: s.object({ type: s.string(), value: s.optional(s.string()) }) }))) }),
})
const requestSchema = s.object({
  context: s.string(),
  navigation: s.nullable(s.string()),
  redirectCount: s.number(),
  request: s.object({ url: s.string(), destination: s.optional(s.string()) }),
})
const messageSchema = s.object({ channel: s.string(), data: s.object({ type: s.string(), value: s.optional(s.string()) }), source: s.object({ context: s.optional(s.string()) }) })
const treeSchema = s.object({ contexts: s.array(s.object({ url: s.string() })) })
const scriptSchema = s.object({ script: s.string() })
const frameCreatedSchema = s.object({ context: s.string(), parent: s.nullable(s.string()) })
const fileDialogSchema = s.object({ context: s.string(), element: s.optional(s.object({ sharedId: s.optional(s.string()) })), multiple: s.boolean() })
const callAnswerSchema = s.object({ type: s.enum(['success', 'exception']), exceptionDetails: s.optional(s.object({ text: s.string() })) })

// How often a document checks its own address, for a move within it that no action caused and that changed nothing in
// it: Firefox 133 tells no event for `history.pushState`.
const addressPollMs = 50

/**
 * The script every document of the tab runs in Retest's sandbox before its own scripts: the relays the input guard
 * listens through, the change observer reporting through `changed` with the document's address, a check of that
 * address every few milliseconds, and `documented`, which tells Retest the document committed and where. Channels are
 * how BiDi lets a sandbox speak to Retest; the page can see neither them nor the sandbox's timer.
 *
 * The guard itself is installed by a call (`relayScript` says why): the moment Retest hears the document commit, and by
 * every action's own check if that call has not landed yet. Either way its listeners join the relays, which were there
 * before the page's own. `claimType` is the user context's own event type for the sandbox calls reach to claim the
 * document, written into the script, since a preload script takes nothing but channels; the page never sees the script.
 *
 * The script runs once in each document. A popup that `window.open` opened at an address of its opener's origin keeps
 * the window of its first, empty document for the document that replaces it, and Firefox 158 runs no preload script in
 * that document, so Retest runs this one there itself once Firefox tells the document committed; the relays and the
 * timer the empty document's run left on that window stay, ahead of the page's own listeners, and the change observer
 * is made again for the new document.
 */
const documentScript = (claimType: string): string => `(changed, documented) => {
  if (globalThis.retestDocumented === document) return;
  globalThis.retestDocumented = document;
  const claimType = ${JSON.stringify(claimType)};
  ${relayScript}
  globalThis.retestChanged = () => changed(location.href);
  if (globalThis.retestChangesDocument !== document) delete globalThis.retestChanges;
  globalThis.retestChangesDocument = document;
  ${changeScript};
  let address = location.href;
  clearInterval(globalThis.retestAddressCheck);
  globalThis.retestAddressCheck = setInterval(() => {
    if (location.href === address) return;
    address = location.href;
    changed(address);
  }, ${addressPollMs});
  documented(location.href)
}`

/** Has the document's own script report its address, which Retest reads as a move within it when the path changed. */
const tellAddressFunction = `function tellAddress() {
  globalThis.retestChanged?.()
  return true
}`

// How long an action's input waits for the guard's verdict call to wait in the page before it goes anyway.
const verdictWaitMs = 2000

// How long the address check after an action's input may take: a document that is going answers late or never.
const addressCallMs = 1000

/** Installs the shared input guard in the document's sandbox, from a call. */
const installGuardFunction = `function installRetestGuard() {
  ${navigationShim}
  ${guardScript}
}`

/** Retest's per-document function that turns the fill guard an action armed into one for typing key by key. */
const keystrokesFunction = `function typeKeys(token, strokes) {
  const guard = globalThis.retestGuard
  const armed = guard === undefined ? null : guard.armed
  if (armed === null || armed.token !== token) return false
  // Firefox types key by key, so the fill waits for each key's release, and the value Retest selected is replaced by
  // the first key alone: the guard selects it again on that key's beforeinput, and on no later one.
  armed.last = 'keyup'
  armed.left = strokes
  const typed = (event) => {
    if (!event.isTrusted || guard.armed !== armed) return
    armed.action = 'typing'
    window.removeEventListener('beforeinput', typed, true)
  }
  window.addEventListener('beforeinput', typed, true)
  return true
}`

/**
 * One tab in a user context of its own: a web session on Firefox, through WebDriver BiDi. The page code, the
 * actionability checks, the input guard and the failure messages are the ones Chromium uses, run in Retest's sandbox
 * of each document through `FirefoxBridge`; navigation, input, storage and capture speak BiDi.
 */
export class FirefoxPage implements WebSession, ElementIdentity {
  #navigationHold: NavigationHold | undefined
  readonly #client: BidiClient
  readonly #bridge: FirefoxBridge
  readonly #context: string
  readonly #userContext: string
  readonly #baseUrl: string | undefined
  readonly #world: IsolatedWorld
  readonly #navigations: Listeners<PageNavigation>
  readonly #navigationStarts: Listeners<string>
  readonly #causes = new NavigationCauses()
  readonly #titles: NavigationTitles
  readonly #changeWaiters = new Set<() => void>()
  readonly #watchers = new Set<NavigationWatcher>()
  readonly #origins: Set<string>
  readonly #stops: (() => void)[] = []
  readonly #scope: UserContextScope
  readonly #channels: { readonly changed: string; readonly documented: string }
  // Set for a popup, a page of the user context that another of its pages opened.
  readonly #popup: boolean
  readonly #frames = new Set<string>()
  readonly #choosers = new FirefoxFileChoosers()
  readonly #downloads: FirefoxDownloads | undefined
  readonly #popups: FirefoxPagePopups
  readonly #ended = Promise.withResolvers<PopupEnd>()
  #closedItself = false
  // While the tab is being closed: what a prompt it opens does to the close.
  #closingPrompt: ((type: string) => void) | undefined
  readonly #subscriptions = new Map<string, number>()
  // The id a later Firefox gave each counted event's subscription, and how many of each subscription's events are live.
  readonly #subscriptionIds = new Map<string, string>()
  readonly #liveEvents = new Map<string, number>()
  // The ids of the user context's subscriptions to its pages' events and network events, which the test's page made.
  #pageSubscription: string | undefined
  #networkSubscription: string | undefined
  #changes = 0
  #url: URL | undefined
  #commits = 0
  #documents = 0
  #opening = 0
  // Whether a navigation started since the opening command began, which is then that command's.
  #claimed = false
  // The navigation under way: its id, its address, and, for one Firefox 158 did not announce, the id Firefox gave its
  // request, which is the document's still showing and names the navigation's response and its end.
  #pending: { id: string; url: string; requestedAs?: string } | undefined
  readonly #started = new Set<string>()
  #document: string | undefined
  #lostReason: string | undefined
  #dialog: string | undefined
  #disposing: Promise<void> | undefined
  #identity: RecordIdentity | undefined
  #preload: string | undefined

  /**
   * Follows the tab's events, then has every document it opens run Retest's guard and change observer before the page's
   * own scripts, and runs them in the document it holds now, which opened before. Applies the viewport.
   *
   * @example const page = await FirefoxPage.open({ client, context, userContext, baseUrl, emulation, restoredOrigins: [], onListenerError }, deadline)
   */
  static async open(options: FirefoxPageOptions, deadline: Deadline): Promise<FirefoxPage> {
    // The claim's event type is random, so no page can listen for it or send it.
    const scope: UserContextScope = {
      client: options.client,
      userContext: options.userContext,
      baseUrl: options.baseUrl,
      onListenerError: options.onListenerError,
      channels: { changed: `retest-changed-${options.userContext}`, documented: `retest-documented-${options.userContext}` },
      script: documentScript(`retest-claim-${randomUUID()}`),
      watch: new FirefoxPopupWatch(options.client, options.userContext, options.onListenerError),
    }
    const page = new FirefoxPage({ scope, context: options.context, restoredOrigins: options.restoredOrigins, downloads: options.downloads })
    try {
      await page.#start(options, deadline)
    } catch (error) {
      await page.dispose(deadline.commandTimeoutMs).catch(() => {
        // The browser removes the user context, with the tab, and the error that matters is the one below.
      })
      throw error
    }
    return page
  }

  // A popup's page is made the moment Firefox tells of its browsing context, and sends nothing as it is made: the user
  // context's preload script, subscriptions and viewport are its already. Its tab holds its first, empty document.
  static #popupOf(scope: UserContextScope, context: string, url: string): FirefoxPage {
    return new FirefoxPage({ scope, context, restoredOrigins: [], popup: { url } })
  }

  private constructor(parts: PageParts) {
    const { scope } = parts
    const options = { client: scope.client, context: parts.context, onListenerError: scope.onListenerError }
    this.#scope = scope
    this.#client = scope.client
    this.#context = parts.context
    this.#userContext = scope.userContext
    this.#baseUrl = scope.baseUrl
    this.#origins = new Set(parts.restoredOrigins)
    this.#channels = scope.channels
    this.#popup = parts.popup !== undefined
    this.#navigations = new Listeners(options.onListenerError)
    this.#navigationStarts = new Listeners(options.onListenerError)
    this.#bridge = new FirefoxBridge({ client: options.client, context: options.context, onListenerError: (_event, error) => options.onListenerError(error) })
    // The user context's own subscription brings these events from its start; a hold or a collector that asks for them
    // again sends nothing, and one that ends leaves them on.
    for (const event of userContextNetworkEvents) this.#subscriptions.set(event, 1)
    const { downloads } = parts
    this.#downloads = downloads === undefined ? undefined : new FirefoxDownloads({ client: scope.client, userContext: scope.userContext, context: parts.context, ...downloads, onListenerError: scope.onListenerError })
    this.#popups = new FirefoxPagePopups({ watch: scope.watch, context: parts.context, open: (context, url) => FirefoxPage.#popupOf(scope, context, url), onListenerError: scope.onListenerError })
    if (parts.popup !== undefined) {
      this.#holdAddress(parts.popup.url)
      // The empty document the popup opened with is the one it holds; the first that replaces it is its first navigation.
      this.#documents = 0
    }
    this.#world = new IsolatedWorld(this.#bridge.session, () => this.#context)
    this.#titles = new NavigationTitles({
      readable: () => this.#pending === undefined && this.#lostReason === undefined && this.#dialog === undefined,
      read: async (deadline) => pageTitleOf((await this.#world.call(pageFactsFunction, [], documentFactsSchema, deadline)).title),
    })
    this.#listen('browsingContext.navigationStarted', navigationEventSchema, ({ navigation, url }) => this.#navigationStarted(navigation, url))
    this.#listen('browsingContext.fragmentNavigated', navigationEventSchema, ({ url }) => this.#movedWithinDocument(url))
    this.#listen('browsingContext.domContentLoaded', navigationEventSchema, ({ navigation, url }) => this.#contentLoaded(navigation, url))
    this.#listen('browsingContext.load', navigationEventSchema, ({ navigation, url }) => this.#loaded(navigation, url))
    this.#listen('browsingContext.navigationFailed', navigationEventSchema, ({ navigation }) => this.#navigationFailed(navigation))
    this.#listen('browsingContext.navigationCommitted', navigationEventSchema, ({ navigation, url }) => this.#navigationCommitted(navigation, url))
    this.#listen('network.beforeRequestSent', requestSchema, (params) => this.#requested(params))
    this.#listen('network.responseStarted', responseSchema, (params) => this.#responded(params))
    this.#listen('browsingContext.downloadWillBegin', navigationEventSchema, ({ navigation, url }) => this.#downloading(navigation, url))
    this.#listen('browsingContext.userPromptOpened', promptSchema, ({ type }) => this.#promptOpened(type))
    this.#listen('browsingContext.userPromptClosed', contextEventSchema, () => this.#promptClosed())
    this.#listen('browsingContext.contextDestroyed', contextEventSchema, () => {
      this.#closedItself = this.#client.closeReason === undefined
      this.#ended.resolve(this.#closedItself ? { kind: 'closed' } : { kind: 'lost', reason: this.#client.closeReason ?? 'the browser went away' })
      this.#lose('the page was closed')
      // A popup that is gone hears nothing more, whether or not anyone disposes of it; its commands are refused as lost.
      if (this.#popup) this.#stop()
    })
    // The frames inside the tab, whose file pickers are the page's.
    this.#stops.push(
      this.#client.on('browsingContext.contextCreated', (params) => {
        const { context, parent } = readBidi(frameCreatedSchema, params, 'browsingContext.contextCreated')
        if (parent !== null && (parent === this.#context || this.#frames.has(parent))) this.#frames.add(context)
      }),
      this.#client.on('browsingContext.contextDestroyed', (params) => {
        this.#frames.delete(readBidi(contextEventSchema, params, 'browsingContext.contextDestroyed').context)
      }),
      this.#client.on('input.fileDialogOpened', (params) => {
        const { context, element, multiple } = readBidi(fileDialogSchema, params, 'input.fileDialogOpened')
        if (context === this.#context || this.#frames.has(context)) this.#choosers.opened(context, element?.sharedId, multiple)
      }),
    )
    this.#stops.push(this.#client.on('script.message', (params) => this.#message(params)))
    this.#stops.push(this.#client.onDisconnect((reason) => {
      this.#ended.resolve({ kind: 'lost', reason })
      this.#lose(reason)
    }))
  }

  /** How the page's browsing context ended: closed while the browser stayed, or lost with the browser. */
  get ended(): Promise<PopupEnd> {
    return this.#ended.promise
  }

  /** Whether the page's browsing context closed while the browser stayed, as a popup that closes itself does. */
  get closedItself(): boolean {
    return this.#closedItself
  }

  /**
   * The page's file pickers, and its downloads when its user context saves them. Every file picker the page opens is
   * caught, since Firefox closes each one at once for Retest's session, so a caught picker that will get no files is
   * only let go.
   */
  get files(): FilesCapability {
    const downloads = this.#downloads
    const saving = downloads === undefined ? {} : { onDownload: (listener: (download: PageDownload) => void) => downloads.onDownload(listener) }
    const cancelChooser = (chooserId: string): Promise<RequestResult> => Promise.resolve(this.#choosers.cancel(chooserId))
    return { armFileChooser: () => this.#choosers.armFileChooser(), cancelChooser, ...saving }
  }

  get url(): string | undefined {
    return this.#address()
  }

  async execute(command: BrowserCommand, timeoutMs: number, signal?: AbortSignal, commandToken?: number): Promise<CommandResult> {
    return (await this.dispatch(command, timeoutMs, signal, commandToken)).result
  }

  // The answer is read from the dispatch once the command has settled, so it says how far the input got by then.
  async dispatch(command: BrowserCommand, timeoutMs: number, signal?: AbortSignal, commandToken?: number): Promise<DispatchedCommand> {
    const unreached = framesUnreached(browserCommandLocators(command), 'Firefox')
    if (unreached !== undefined) return { result: { ok: false, failure: unreached }, input: 'not_sent' }
    const dispatch = new Dispatch()
    const acting = !command.kind.startsWith('observe')
    const run = () => rolesStopAtShadowRoots('Firefox', () => this.#execute(command, { timeoutMs, signal, commandToken, dispatch }))
    const result = await this.#choosers.around(acting, () => this.#describe(command), run)
    return { result, input: dispatch.input }
  }

  /**
   * Reads each locator's matches as `observe` does, all in one call of Retest's sandbox in the current document, and
   * keys each element listed with the key that sandbox keeps for the node. The role and label lookups of every locator
   * are scoped together, and one Firefox cannot answer as Chrome does is refused by name, as a look refuses it. Waits
   * for no change and sends no input; a page that is lost, closed or held by a dialog answers as a look does.
   */
  readElements(locators: readonly LocatorRecipe[], timeoutMs: number, signal?: AbortSignal, passwords: PasswordValues = 'read'): Promise<KeyedReading> {
    const unreached = framesUnreached(locators, 'Firefox')
    if (unreached !== undefined) return Promise.resolve({ ok: false, failure: unreached })
    return rolesStopAtShadowRoots('Firefox', () => this.#readElements(locators, timeoutMs, signal, passwords))
  }

  async #readElements(locators: readonly LocatorRecipe[], timeoutMs: number, signal: AbortSignal | undefined, passwords: PasswordValues): Promise<KeyedReading> {
    const startedAt = monotonicClock()
    const deadline = new Deadline(timeoutMs, { signal, startedAt })
    const described = `read ${locators.map((locator) => describeLocator(locator)).join(' and ')}`
    try {
      await this.#titles.settle(deadline)
      signal?.throwIfAborted()
      const blocked = this.#blocked(described, false)
      if (blocked !== undefined) return { ok: false, failure: blocked }
      const read = await this.#bridge.resolvingAll(locators, () => observeKeyed(this.#world, locators, deadline, passwords))
      if ('reads' in read) return { ok: true, reads: read.reads, page: read.page }
      const named = locators[read.locator]
      if (named === undefined) throw new Error("Retest's keyed look named a locator it was not given")
      return { ok: false, failure: 'invalid' in read ? invalidSelector(read.invalid, named, undefined) : shadowRefused(read.shadow, named, undefined) }
    } catch (error) {
      if (error instanceof CdpTimeoutError) await outlast(startedAt + timeoutMs, signal)
      if (signal?.aborted === true) return { ok: false, failure: commandStopped(described, false, signal.reason) }
      if (error instanceof BrowserError) return { ok: false, failure: this.#blocked(described, false) ?? error.failure }
      return { ok: false, failure: this.#blocked(described, false) ?? failureFromError(error, { command: described, timeoutMs, inputSent: false }) }
    }
  }

  /**
   * Sends `command` as `dispatch` does, only to the node `key` names: every look that readies the element checks, in
   * the call of the hit test, that the locator's one match is that node, and a look that finds another fails the command
   * at once as `not_actionable` with `details.refused` `'moved'`, with no input sent. A key read in an earlier document
   * names nothing in this one.
   */
  dispatchTo(command: BrowserCommand, key: string, timeoutMs: number, signal?: AbortSignal, commandToken?: number): Promise<DispatchedCommand> {
    return dispatchPinned(command, key, () => this.dispatch(command, timeoutMs, signal, commandToken))
  }

  async screenshot(timeoutMs: number): Promise<Uint8Array> {
    const deadline = new Deadline(timeoutMs)
    for (;;) {
      const finalRead = deadline.reached
      const blocked = this.#blocked(screenshotCommand, false)
      if (blocked !== undefined) throw new BrowserError(blocked)
      try {
        const params = { context: this.#context, origin: 'viewport', format: { type: 'image/png' } }
        const { data } = await this.#client.request('browsingContext.captureScreenshot', params, screenshotSchema, { timeoutMs: deadline.commandTimeoutMs })
        return Buffer.from(data, 'base64')
      } catch (error) {
        const mapped = this.#operationError(screenshotCommand, cdpError('browsingContext.captureScreenshot', this.#bridge.session.id, error), timeoutMs)
        // Between a document going and the next one arriving there is nothing to capture for a moment.
        const retryable = (mapped instanceof BrowserError && mapped.failure.class === 'timeout')
          || (this.#pending !== undefined && error instanceof BidiProtocolError && (error.error === 'unknown error' || error.error === 'unable to capture screen'))
        if (!retryable || finalRead) throw mapped
        await waitBeforeRead(deadline, retryPauseMs)
      }
    }
  }

  /**
   * Reads the user context's cookies, and the `localStorage` of each http or https origin the tab opened or its restored
   * state held: the current document's own in Retest's sandbox, and every other one from an empty document Retest
   * serves for it, so no request reaches the site and none of its code runs. Frames' own origins, sessionStorage and
   * IndexedDB are not saved, nor origins whose storage is empty.
   */
  async captureState(timeoutMs: number): Promise<StorageState> {
    const deadline = new Deadline(timeoutMs)
    const blocked = this.#blocked(captureCommand, false)
    if (blocked !== undefined) throw new BrowserError(blocked)
    try {
      const cookies = await readFirefoxCookies(this.#client, this.#userContext, deadline)
      const current = await this.#currentStorage(deadline)
      const others = [...this.#origins].filter((origin) => origin !== current?.origin)
      const earlier = await readFirefoxOriginStorage(this.#client, this.#userContext, others, deadline)
      const shown = current === undefined || current.localStorage.length === 0 ? [] : [current]
      return { cookies, origins: [...shown, ...earlier] }
    } catch (error) {
      throw this.#operationError(captureCommand, cdpError('storage.getCookies', this.#bridge.session.id, error), timeoutMs)
    }
  }

  async readPage(queries: readonly TextQuery[], timeoutMs: number): Promise<PageReading> {
    const started = monotonicClock()
    await this.#titles.settle(new Deadline(timeoutMs, { startedAt: started }))
    const blocked = this.#blocked(readCommand, false)
    if (blocked !== undefined) throw new BrowserError(blocked)
    const navigating = new AbortController()
    const stopListening = this.#navigationStarts.add(() => navigating.abort())
    try {
      if (this.#pending === undefined) {
        const deadline = new Deadline(timeoutMs, { startedAt: started, signal: navigating.signal })
        const { found, title, body } = await this.#world.call(readPageFunction, [queries], readingSchema, deadline)
        if (found.length !== queries.length) {
          throw new CdpInvalidResponseError({ method: 'Runtime.callFunctionOn', sessionId: this.#bridge.session.id }, `it answered ${found.length} of ${queries.length} text queries`)
        }
        return { url: this.#address(), ...withTitle(pageTitleOf(title)), navigating: this.#pending !== undefined, found, ...(body ? {} : { body: false }) }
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

  /** Firefox cannot hand its dialogs to a test yet, so the page refuses by name; a dialog it opens holds it as before. */
  armDialog(): DialogArming {
    return { ok: false, failure: dialogsUnsupported('Firefox') }
  }

  /**
   * Arms the page for the next page it opens, which it hands over as a page of its own, made the moment Firefox tells of
   * it, with Retest's script in every document it opens from its first.
   */
  async armPopup(options: PopupWaitOptions): Promise<PopupArming> {
    const blocked = this.#blocked('wait for a popup', false)
    if (blocked !== undefined) return { ok: false, failure: blocked }
    return this.#popups.arm(options)
  }

  /** Firefox cannot answer a page's requests with routes yet, so the page refuses by name and holds no route. */
  async addRoute(): Promise<RequestResult> {
    return { ok: false, failure: routesRefused('on Firefox') }
  }

  async removeRoute(): Promise<RouteRemoval> {
    return { ok: false, failure: routesRefused('on Firefox') }
  }

  /**
   * Collects the tab's console messages, runtime errors and network metadata from its own BiDi events. The collector
   * listens before it subscribes, so nothing after this call is missed. Sends no input.
   */
  async collectDiagnostics(sink: DiagnosticSink, timeoutMs: number): Promise<DiagnosticCollection> {
    const blocked = this.#blocked(collectCommand, false)
    if (blocked !== undefined) throw new BrowserError(blocked)
    const subscriptions = { subscribe: (events: readonly string[], timeoutMs: number) => this.#subscribe(events, { timeoutMs }), unsubscribe: (events: readonly string[]) => this.#unsubscribe(events) }
    const collector = new FirefoxCollector({ client: this.#client, context: this.#context, sink, subscriptions })
    try {
      await collector.start(timeoutMs)
    } catch (error) {
      throw this.#operationError(collectCommand, cdpError('session.subscribe', this.#bridge.session.id, error), timeoutMs)
    }
    return collector
  }

  /**
   * Names the session this page is, as the runner holds it. A page is one session for its whole life, so naming it
   * again as another throws, and so does an id that is not the attempt's and the app's.
   */
  identify(session: SessionIdentity): void {
    const { sessionId, owner } = session
    const expected = formatSessionId(owner.attemptId, owner.app)
    if (sessionId !== expected) throw new Error(`A session of attempt ${owner.attemptId} and app ${owner.app} is ${expected}, not ${sessionId}.`)
    const identity = { testId: owner.testId, attemptId: owner.attemptId, app: owner.app, sessionId }
    const known = this.#identity
    if (known !== undefined && !sameSession(known, identity)) throw new Error(`This page is session ${known.sessionId} of ${JSON.stringify(known.testId)}; it cannot become ${sessionId}.`)
    this.#identity = identity
  }

  /** The session this page was named as, which its captures belong to. */
  get identity(): RecordIdentity | undefined {
    return this.#identity
  }

  /** A PNG screenshot loop of this session, through the existing BiDi screenshot route. */
  frameSource(identity: RecordIdentity): FirefoxFrameSource { return new FirefoxFrameSource(this, identity) }

  /** Why this page ended, also read by its frame source while capture is suspended. */
  get lostReason(): string | undefined { return this.#lostReason }

  /** The tab's browsing context, which a capture of it names. */
  get context(): string {
    return this.#context
  }

  dispose(timeoutMs: number): Promise<void> {
    this.#disposing ??= this.#dispose(new Deadline(timeoutMs))
    return this.#disposing
  }

  // Everything the page sets up is its user context's, so a page it opens has it from its first document: the
  // subscriptions to the pages' events, the preload script, the viewport, and where downloads go.
  async #start(options: FirefoxPageOptions, deadline: Deadline): Promise<void> {
    const send = () => ({ timeoutMs: deadline.commandTimeoutMs, signal: deadline.signal })
    const userContexts = [this.#userContext]
    this.#pageSubscription = (await this.#client.request('session.subscribe', { events: ['browsingContext', 'script', 'input.fileDialogOpened'], userContexts }, subscribedSchema, send())).subscription
    const channels = this.#channelArguments()
    // A navigation answered with no document is told by its response alone (`#responded`), and one Firefox 158 does not
    // announce by its document's request (`#requested`).
    this.#networkSubscription = (await this.#client.request('session.subscribe', { events: userContextNetworkEvents, userContexts }, subscribedSchema, send())).subscription
    const preload = await this.#client.request('script.addPreloadScript', { functionDeclaration: this.#scope.script, arguments: channels, sandbox: sandboxName, userContexts }, scriptSchema, send())
    this.#preload = preload.script
    const { emulation } = options
    if (emulation !== undefined) {
      const viewport = { width: emulation.viewport.width, height: emulation.viewport.height }
      await this.#client.request('browsingContext.setViewport', { userContexts, viewport, devicePixelRatio: emulation.deviceScaleFactor }, s.object({}), send())
      await this.#client.request('browsingContext.setViewport', { context: this.#context, viewport, devicePixelRatio: emulation.deviceScaleFactor }, s.object({}), send())
    }
    const { downloads } = options
    if (downloads !== undefined) await mkdir(downloads.staging, { recursive: true })
    const downloadBehavior = downloads === undefined ? { type: 'denied' } : { type: 'allowed', destinationFolder: downloads.staging }
    await this.#client.request('browser.setDownloadBehavior', { downloadBehavior, userContexts }, s.object({}), send())
    const tree = await this.#client.request('browsingContext.getTree', { root: this.#context, maxDepth: 0 }, treeSchema, send())
    const current = tree.contexts[0]?.url
    if (current !== undefined) this.#holdAddress(current)
    // The document the tab opened with was there before the preload script; it runs the same script now. Its message
    // reports the document already held, so it is no navigation.
    this.#documents = -1
    const initial = await this.#client.request('script.callFunction', { functionDeclaration: this.#scope.script, arguments: channels, target: { context: this.#context, sandbox: sandboxName }, awaitPromise: false, resultOwnership: 'none' }, callAnswerSchema, send())
    if (initial.type === 'exception') throw new BrowserError({ class: 'setup_failed', message: `Retest's page script failed in the page's first document: ${initial.exceptionDetails?.text ?? 'it threw'}` })
    // The script's command reply can precede its channel message. Navigation must not overtake that initial message.
    while (this.#documents < 0 && !deadline.expired && this.#lostReason === undefined) {
      deadline.signal?.throwIfAborted()
      await this.#awaitChange({ changes: this.#changes, waitMs: deadline.remainingMs }, deadline)
    }
    deadline.signal?.throwIfAborted()
    if (this.#documents < 0) throw new BrowserError({ class: 'setup_failed', message: "Firefox did not acknowledge Retest's script in the page's first document before the setup deadline." })
  }

  // The channels Retest's document script speaks through, as BiDi hands them to a script.
  #channelArguments(): { type: string; value: { channel: string; ownership: string } }[] {
    return [
      { type: 'channel', value: { channel: this.#channels.changed, ownership: 'none' } },
      { type: 'channel', value: { channel: this.#channels.documented, ownership: 'none' } },
    ]
  }

  // Runs Retest's document script in the document the popup holds now, which tells of it once if no run of the script
  // in that document has. Firefox 158 runs no preload script in the document that replaces a popup's first, empty one on
  // the same window, so its commit is told this way. A document that went before the call reached it needs none.
  #runDocumentScript(): void {
    const params = { functionDeclaration: this.#scope.script, arguments: this.#channelArguments(), target: { context: this.#context, sandbox: sandboxName }, awaitPromise: false, resultOwnership: 'none' }
    this.#client.send('script.callFunction', params, { timeoutMs: guardInstallMs }).catch(() => undefined)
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
      if (!stopped(signal) && waitedWholeBudget(result.failure, timeoutMs)) {
        await outlast(startedAt + timeoutMs, signal)
        if (signal !== undefined && stopped(signal)) return { ok: false, failure: commandStopped(described, dispatch.sent, signal.reason) }
      }
      return { ok: false, failure: this.#blocked(described, dispatch.sent) ?? result.failure }
    } catch (error) {
      if (error instanceof CdpTimeoutError) await outlast(startedAt + timeoutMs, signal)
      if (signal?.aborted === true) return { ok: false, failure: commandStopped(described, dispatch.sent, signal.reason) }
      if (error instanceof BrowserError) return { ok: false, failure: this.#blocked(described, dispatch.sent) ?? error.failure }
      const failure = this.#blocked(described, dispatch.sent) ?? failureFromError(error, { command: described, timeoutMs, inputSent: dispatch.sent })
      return { ok: false, failure }
    }
  }

  async #run(command: BrowserCommand, deadline: Deadline, dispatch: Dispatch, commandToken: number | undefined): Promise<CommandResult> {
    switch (command.kind) {
      case 'goto':
        await this.#navigationHold?.release(false, deadline)
        return this.#goto(command.url, deadline, dispatch, commandToken)
      case 'reload':
      case 'goBack':
      case 'goForward':
        await this.#navigationHold?.release(false, deadline)
        return this.#history(command.kind, deadline, dispatch, commandToken)
      case 'observe': {
        const waitedMs = command.after === undefined ? 0 : await this.#awaitChange(command.after, deadline)
        const changes = this.#changes
        const observed = await this.#bridge.resolving(command.locator, () => observe(this.#world, command.locator, deadline))
        if ('invalid' in observed) return { ok: false, failure: invalidSelector(observed.invalid, command.locator, undefined) }
        if ('shadow' in observed) return { ok: false, failure: shadowRefused(observed.shadow, command.locator, undefined) }
        return { ok: true, kind: 'observe', observation: observed.observation, page: observed.page, changes, ...(waitedMs > 0 ? { waitedMs } : {}) }
      }
      case 'observePage':
        return this.#observePage(command.after, deadline)
      case 'observeLayout':
        return { ok: false, failure: layoutUnmeasured('Firefox') }
      case 'observeTree':
        return { ok: false, failure: wholePageUnread('Firefox') }
      case 'close':
        return this.#close(deadline, dispatch)
      case 'press':
        return this.#pressKey(command, deadline, dispatch, commandToken)
      case 'tap':
        return { ok: false, failure: noTouchScreen(command) }
      case 'click':
        if (command.clickCount === 2) return { ok: false, failure: doubleClickRefused('Firefox') }
        return this.#pointer(command, 'click', deadline, dispatch, commandToken)
      case 'clickAt':
        return { ok: false, failure: clickAtRefused('Firefox') }
      case 'hover': {
        const input = (target: ReadyTarget) => moveTo(this.#bridge.session, this.#context, pointOf(target.point), deadline, dispatch)
        return passed('hover', await this.#act({ locator: command.locator, intent: { action: 'hover', multiline: false }, input, commandToken }, deadline))
      }
      case 'fill':
        return this.#fill(command, deadline, dispatch, commandToken)
      case 'select':
        return this.#select(command, deadline, dispatch, commandToken)
      case 'check':
      case 'uncheck':
        return this.#check(command, deadline, dispatch, commandToken)
      case 'scroll':
        return this.#scroll(command, deadline, dispatch, commandToken)
      case 'setInputFiles': {
        // The shared look finds the input and holds it in Retest's sandbox; the bridge hands it over by its shared
        // reference, and its files go in through `input.setFiles`.
        const page = { world: this.#world, session: this.#bridge.session, pendingNavigation: () => this.#pending }
        return this.#bridge.resolving(command.locator, () => setInputFiles(page, command, deadline, dispatch))
      }
      case 'setChooserFiles':
        return this.#choosers.setFiles(command, this.#bridge, deadline, dispatch)
      case 'dragTo':
        return { ok: false, failure: dragRefused('Firefox') }
    }
  }

  // Closes the tab through `browsingContext.close`, which runs the page's `beforeunload` handlers first, and waits for
  // Firefox to tell the tab is gone. A `beforeunload` dialog holds the page, as every dialog does on Firefox, so the
  // close fails at once by name, its input sent. A tab still open past the command's time fails as a timeout.
  async #close(deadline: Deadline, dispatch: Dispatch): Promise<CommandResult> {
    const { promise, resolve } = Promise.withResolvers<CommandResult>()
    // A browser lost while the tab closes took the tab with it, which says nothing of the close.
    void this.#ended.promise.then((end) => resolve(end.kind === 'closed' ? { ok: true, kind: 'close' } : { ok: false, failure: connectionEnded('close the page', true, end.reason) }))
    const timer = setTimeout(() => resolve({ ok: false, failure: { class: 'timeout', message: `Retest asked the page to close, and it was still open after ${deadline.budgetMs} ms.`, details: { inputSent: true } } }), deadline.waitToEndMs)
    this.#closingPrompt = (type) => resolve({ ok: false, failure: dialogOpened('close the page', type, true) })
    try {
      try {
        // The browser's windows open and close one at a time (`inWindowOrder` says why).
        await inWindowOrder(this.#client, deadline, () => dispatch.send(this.#bridge.session, 'browsingContext.close', { context: this.#context, promptUnload: true }, deadline))
      } catch (error) {
        // A tab that went as it was asked to may take the answer with it, and a prompt it opened holds the answer back.
        if (!this.#closedItself && this.#dialog === undefined) throw error
      }
      return await promise
    } finally {
      clearTimeout(timer)
      this.#closingPrompt = undefined
    }
  }

  async #goto(url: string, deadline: Deadline, dispatch: Dispatch, commandToken: number | undefined): Promise<CommandResult> {
    const result = await this.#openingWith(commandToken, () => navigate(this.#navigationContext(deadline), url, deadline, dispatch))
    return this.#withLoadedPage(result, deadline)
  }

  async #history(kind: 'reload' | Traversal, deadline: Deadline, dispatch: Dispatch, commandToken: number | undefined): Promise<CommandResult> {
    const context = this.#navigationContext(deadline)
    const result = await this.#openingWith(commandToken, () => (kind === 'reload' ? reload(context, deadline, dispatch) : traverse(context, kind, deadline, dispatch)))
    return this.#withLoadedPage(result, deadline)
  }

  async #openingWith<T>(commandToken: number | undefined, work: () => Promise<T>): Promise<T> {
    this.#opening += 1
    this.#claimed = false
    try {
      return await this.#causes.opening(commandToken, work)
    } finally {
      this.#opening -= 1
    }
  }

  #navigationContext(deadline: Deadline) {
    return {
      session: this.#bridge.session,
      context: this.#context,
      baseUrl: this.#baseUrl,
      currentUrl: () => this.#url,
      watch: () => this.#watch(),
      movedWithin: () => this.#readAddress(deadline),
      opened: (navigation: string) => this.#causes.opened(navigation),
    }
  }

  #watch(): NavigationWatcher {
    const watcher = new NavigationWatcher(() => this.#watchers.delete(watcher))
    this.#watchers.add(watcher)
    const stopped = this.#lostReason ?? this.#bridge.channel.blockReason
    if (stopped !== undefined) watcher.onStopped(stopped)
    return watcher
  }

  // A move through the history within the document is told by no BiDi event, so the address is read from the document.
  async #readAddress(deadline: Deadline): Promise<void> {
    try {
      const { href } = await this.#world.call(pageFactsFunction, [], documentFactsSchema, new Deadline(Math.min(loadedPageReadMs, deadline.remainingMs), { signal: deadline.signal }))
      this.#movedWithinDocument(href)
    } catch {
      // A page too busy to answer keeps the address it had; the next change it reports tells the new one.
    }
  }

  async #withLoadedPage(result: CommandResult, deadline: Deadline): Promise<CommandResult> {
    if (!result.ok || !isNavigationKind(result.kind) || !('url' in result)) return result
    return { ...result, page: await this.#loadedPage(result.url, deadline) }
  }

  async #observePage(after: ObserveAfter | undefined, deadline: Deadline): Promise<CommandResult> {
    const waitedMs = after === undefined ? 0 : await this.#awaitChange(after, deadline)
    const changes = this.#changes
    const blocked = this.#blocked(readCommand, false)
    if (blocked !== undefined) return { ok: false, failure: blocked }
    const observation = await this.#lookAtPage(deadline)
    const base = this.#baseUrl === undefined ? null : URL.parse(this.#baseUrl)
    const baseUrl = base === null || !isWebUrl(base) ? {} : { baseUrl: originAndPath(base) }
    const url = this.#address()
    const title = observation.title === null ? undefined : pageTitleOf(observation.title)
    const page = url === undefined ? {} : { page: title === undefined ? { url } : { url, title } }
    return { ok: true, kind: 'observePage', observation, ...baseUrl, changes, ...(waitedMs > 0 ? { waitedMs } : {}), ...page }
  }

  async #lookAtPage(deadline: Deadline): Promise<PageObservation> {
    const held: PageObservation = { url: this.#url?.href ?? null, title: null }
    if (this.#pending !== undefined) return held
    const navigating = new AbortController()
    const stopListening = this.#navigationStarts.add(() => navigating.abort())
    try {
      const signal = deadline.signal === undefined ? navigating.signal : AbortSignal.any([deadline.signal, navigating.signal])
      const { url, title, cut } = await this.#world.call(pageLookFunction, [], pageLookSchema, new Deadline(deadline.remainingMs, { signal }))
      return cut.length === 0 ? { url, title } : { url, title, cut }
    } catch (error) {
      if (navigating.signal.aborted) return held
      throw error
    } finally {
      stopListening()
    }
  }

  async #loadedPage(url: string, deadline: Deadline): Promise<PageFacts> {
    if (this.#pending !== undefined) return { url }
    try {
      const budget = new Deadline(Math.min(loadedPageReadMs, deadline.remainingMs), { signal: deadline.signal })
      return pageFactsOf(await this.#world.call(pageFactsFunction, [], documentFactsSchema, budget))
    } catch {
      return { url }
    }
  }

  async #pointer(command: PointerAction, action: Pointer, deadline: Deadline, dispatch: Dispatch, commandToken: number | undefined): Promise<CommandResult> {
    const input = (target: ReadyTarget) => clickAt(this.#bridge.session, this.#context, pointOf(target.point), deadline, dispatch)
    return passed(action, await this.#act({ locator: command.locator, intent: { action, multiline: false }, input, commandToken }, deadline))
  }

  // Firefox has no command that inserts text as one edit, so a fill types its value key by key into the field the
  // shared checks focused and selected, and the guard counts every key's release.
  async #fill(command: Extract<BrowserCommand, { kind: 'fill' }>, deadline: Deadline, dispatch: Dispatch, commandToken: number | undefined): Promise<CommandResult> {
    const { locator, secret, allowedOrigins, passwordOnly } = command
    const problem = typingProblem(command.value)
    if (problem !== undefined) {
      const value = secret === undefined ? `the text, which ${problem}` : `${secretPlaceholder(secret)}, which holds a character Firefox reads as a named key`
      return { ok: false, failure: { class: 'unsupported', message: `Could not fill ${describeLocator(locator)} with ${value}. Firefox types text key by key, and cannot type it.` } }
    }
    const intent: GuardedIntent = {
      action: 'fill',
      multiline: /[\n\r]/.test(command.value),
      ...(secret === undefined ? {} : { secret }),
      ...(allowedOrigins === undefined ? {} : { allowedOrigins }),
      ...(passwordOnly === undefined ? {} : { passwordOnly }),
    }
    const strokes = typedStrokes(command.value)
    let refused: string | undefined
    const hold = allowedOrigins === undefined ? undefined : await this.#holdNavigations(intent, locator, deadline)
    if (hold !== undefined) this.#navigationHold = hold
    const input = async (target: ReadyTarget): Promise<void> => {
      const guard = guardOf(target)
      let armed: boolean
      try {
        armed = await this.#world.callIn(guard.context, keystrokesFunction, [guard.token, strokes], s.boolean(), deadline)
      } catch (error) {
        // The document the field was readied in went before any key was sent: the page left on its own.
        if (isGoneContext(error)) throw new BrowserError(movedBeforeTyping(intent, locator), { cause: error })
        throw error
      }
      if (!armed) return
      // The page set off for another document as the field took the focus: nothing is typed, as on Chromium.
      refused = hold?.leaving
      if (refused !== undefined) return
      hold?.typing()
      await typeText(this.#bridge.session, this.#context, command.value, deadline, dispatch)
    }
    try {
      const acted = await this.#act({ locator, intent, input, commandToken, ...(hold === undefined ? {} : { hold }) }, deadline)
      if (refused !== undefined) return { ok: false, failure: originRefusal({ origin: refused, leaving: true }, intent, locator) }
      return passed('fill', acted)
    } finally {
      await hold?.release(refused !== undefined, deadline)
      if (this.#navigationHold === hold) this.#navigationHold = undefined
    }
  }

  // Holds the tab's navigations while a fill bound to origins looks for its field and types (`NavigationHold` says how).
  // A hold Firefox refuses ends the fill before any input, by name.
  async #holdNavigations(intent: GuardedIntent, locator: LocatorRecipe, deadline: Deadline): Promise<NavigationHold> {
    try {
      return await this.#arm(deadline)
    } catch (error) {
      if (!(error instanceof BidiProtocolError)) throw cdpError('network.addIntercept', this.#bridge.session.id, error)
      const text = intent.secret === undefined ? 'the text' : secretPlaceholder(intent.secret)
      throw new BrowserError({ class: 'not_actionable', message: `Could not fill ${describeLocator(locator)} with ${text}: Firefox refused to hold the page's navigations while Retest typed (${error.error}). Retest typed nothing.`, details: { inputSent: false } }, { cause: error })
    }
  }

  #arm(deadline: Deadline): Promise<NavigationHold> {
    return NavigationHold.arm(
      {
        client: this.#client,
        context: this.#context,
        subscribe: (events, send) => this.#subscribe(events, send),
        unsubscribe: (events) => this.#unsubscribe(events),
        onNavigationStart: (listener) => this.#navigationStarts.add(listener),
        navigationFailed: (navigation) => this.#navigationFailed(navigation),
        stopLoading: (timeoutMs) => this.#stopLoading(timeoutMs),
      },
      deadline,
    )
  }

  // A navigation the fill refused whose request never reached the intercept, as one that needs no network request, is
  // stopped as the browser's Stop button stops it.
  async #stopLoading(timeoutMs: number): Promise<void> {
    const pending = this.#pending
    const params = { functionDeclaration: '() => window.stop()', arguments: [], target: { context: this.#context, sandbox: sandboxName }, awaitPromise: false, resultOwnership: 'none' }
    await this.#client.send('script.callFunction', params, { timeoutMs }).catch(() => undefined)
    if (pending !== undefined) this.#navigationFailed(pending.id)
  }

  // Subscriptions are counted by event, so the navigation hold and the diagnostics collector never end each other's. A
  // subscription a later Firefox gave an id is ended by it once none of the events it was made for is wanted.
  async #subscribe(events: readonly string[], send: { timeoutMs: number; signal?: AbortSignal | undefined }): Promise<void> {
    const fresh = events.filter((event) => (this.#subscriptions.get(event) ?? 0) === 0)
    if (fresh.length > 0) {
      const { subscription } = await this.#client.request('session.subscribe', { events: fresh, contexts: [this.#context] }, subscribedSchema, send)
      if (subscription !== undefined) {
        for (const event of fresh) this.#subscriptionIds.set(event, subscription)
        this.#liveEvents.set(subscription, fresh.length)
      }
    }
    for (const event of events) this.#subscriptions.set(event, (this.#subscriptions.get(event) ?? 0) + 1)
  }

  #unsubscribe(events: readonly string[]): void {
    const ended: string[] = []
    for (const event of events) {
      const count = (this.#subscriptions.get(event) ?? 0) - 1
      if (count <= 0) {
        this.#subscriptions.delete(event)
        ended.push(event)
      } else this.#subscriptions.set(event, count)
    }
    const unnamed = ended.filter((event) => !this.#subscriptionIds.has(event))
    const finished = ended.flatMap((event) => this.#endEvent(event))
    if (this.#client.closeReason !== undefined || this.#lostReason !== undefined) return
    for (const id of finished) this.#client.send('session.unsubscribe', { subscriptions: [id] }).catch(() => undefined)
    if (unnamed.length > 0) this.#client.send('session.unsubscribe', { events: unnamed, contexts: [this.#context] }).catch(() => undefined)
  }

  // Forgets an ended event's subscription id, and names the subscription once none of its events is live.
  #endEvent(event: string): string[] {
    const id = this.#subscriptionIds.get(event)
    if (id === undefined) return []
    this.#subscriptionIds.delete(event)
    const live = (this.#liveEvents.get(id) ?? 1) - 1
    if (live > 0) {
      this.#liveEvents.set(id, live)
      return []
    }
    this.#liveEvents.delete(id)
    return [id]
  }

  async #pressKey(command: Extract<BrowserCommand, { kind: 'press' }>, deadline: Deadline, dispatch: Dispatch, commandToken: number | undefined): Promise<CommandResult> {
    const parsed = parseKey(command.key)
    if (!parsed.ok) return { ok: false, failure: parsed.failure }
    const { locator, key } = command
    const input = () => pressKey(this.#bridge.session, this.#context, parsed.key, deadline, dispatch)
    const intent: GuardedIntent = { action: 'press', key, strokes: pressedStrokes(parsed.key), multiline: false }
    return passed('press', await this.#act({ locator, intent, input, commandToken }, deadline))
  }

  async #check(command: Extract<BrowserCommand, { kind: 'check' | 'uncheck' }>, deadline: Deadline, dispatch: Dispatch, commandToken: number | undefined): Promise<CommandResult> {
    const { kind, locator } = command
    const intent = { action: kind, pointer: 'click' as const, multiline: false }
    const input = (target: ReadyTarget) => clickAt(this.#bridge.session, this.#context, pointOf(target.point), deadline, dispatch)
    const acted = await this.#act({ locator, intent, input, commandToken }, deadline)
    if (!acted.ok) return acted
    if (acted.kind === 'unchanged') return { ok: true, kind, changed: false, page: acted.page }
    const failure = await this.#bridge.resolving(locator, () => awaitCheckedState({ world: this.#world, locator, intent, via: acted.via, deadline }))
    if (failure !== undefined) return { ok: false, failure }
    return { ok: true, kind, changed: true, ...(acted.via === undefined ? {} : { via: acted.via }), page: acted.page }
  }

  async #scroll(command: Extract<BrowserCommand, { kind: 'scroll' }>, deadline: Deadline, dispatch: Dispatch, commandToken: number | undefined): Promise<CommandResult> {
    const problem = scrollProblem(command)
    if (problem !== undefined) return { ok: false, failure: problem }
    // One scroll is one wheel event carrying the whole delta, as on Chromium. Firefox moves at most one page for it;
    // splitting the delta into several turns would have the page hear several wheel events nobody asked for, and a
    // page that loads more as it nears its end would load again for each.
    const input = ({ point, scale }: ReadyTarget) => wheelAt(this.#bridge.session, this.#context, pointOf(point), { x: command.x * scale, y: command.y * scale }, deadline, dispatch)
    return passed('scroll', await this.#act({ locator: command.locator, intent: { action: 'scroll', multiline: false }, input, commandToken }, deadline))
  }

  // Firefox draws a select's list outside the page, where input cannot reach it, so a select is chosen with the keyboard
  // while it is closed, by the plan the shared check makes. Each key is readied and guarded as a press on the select.
  async #select(command: Extract<BrowserCommand, { kind: 'select' }>, deadline: Deadline, dispatch: Dispatch, commandToken: number | undefined): Promise<CommandResult> {
    const problem = optionChoicesProblem(command.choices)
    if (problem !== undefined) return { ok: false, failure: problem }
    const { locator } = command
    const intent = selectIntent(command)
    // Several options of a native list are chosen only by toggling, so such a request is refused before the list is
    // looked for: a label lookup alone is many round trips on Firefox.
    if (command.choices.length > 1) return toggleRefused(locator, intent)
    return this.#bridge.resolving(locator, async () => {
      for (;;) {
        const target = await waitUntilActionable({ world: this.#world, locator, intent, deadline, pendingNavigation: () => this.#pending })
        if (!target.ok) return target
        if (target.kind === 'unchanged') return { ok: true, kind: 'select', changed: false, page: target.page }
        if (this.#pending !== undefined) continue
        if (target.plan === null) throw new Error("Retest's page script readied a select without the keys that choose it")
        const typed = await this.#typeSelection({ locator, intent, plan: target.plan, document: target.context, commandToken }, deadline, dispatch)
        if (typed !== undefined) return typed
      }
    })
  }

  // As on Chromium, with one difference Firefox makes: its sandbox has no Navigation API, so the guard cannot see the
  // page set off for another document. Retest reads that from Firefox's own navigation events instead: once the page
  // began to open another document, or opened one, after a key went, it types no more.
  async #typeSelection({ locator, intent, plan, document, commandToken }: Typing, deadline: Deadline, dispatch: Dispatch): Promise<CommandResult | undefined> {
    if (selectionProblem(plan) !== undefined) return toggleRefused(locator, intent)
    const commits = this.#commits
    // Firefox's trusted Escape release resets native incremental search without waiting for its timer.
    const keys = [{ key: 'Escape', toggle: false }, ...plan.keys]
    const heard: (Selection | undefined)[] = []
    for (const [index, planned] of keys.entries()) {
      const typed: KeysTyped = { locator, intent, sent: index, of: keys.length, heard: lastHeard(heard) }
      if (index > 0 && (this.#pending !== undefined || this.#commits !== commits)) return selectionLeft(typed)
      const key = plannedKey(planned)
      const typing: GuardedIntent = { ...intent, typing: { strokes: pressedStrokes(key) } }
      const acting = { locator, intent: typing, input: () => pressKey(this.#bridge.session, this.#context, key, deadline, dispatch), commandToken }
      const seeing = await this.#actSeeing(acting, document, deadline)
      if (!('target' in seeing)) return index === 0 ? undefined : selectionLeft(typed)
      const { target, verdict } = seeing
      if (!target.ok) return index === 0 ? target : { ok: false, failure: selectionCut(typed, target.failure) }
      if (target.kind === 'unchanged') return { ok: true, kind: 'select', changed: index > 0, page: target.page }
      heard.push(verdict?.kind === 'seen' ? verdict.selection : undefined)
    }
    return this.#awaitSelection({ locator, intent, document, heard: lastHeard(heard) }, deadline)
  }

  async #awaitSelection({ locator, intent, document, heard }: AwaitedSelection, deadline: Deadline): Promise<CommandResult> {
    let last: Selection | undefined
    for (let attempt = 0; ; attempt += 1) {
      const finalRead = deadline.reached
      let read: Selection | undefined
      try {
        read = await readSelection(this.#world, { locator, choices: intent.choices, document }, deadline)
      } catch (error) {
        if (!(error instanceof CdpTimeoutError)) throw error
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

  async #act(acting: Acting, deadline: Deadline): Promise<ActionTarget> {
    const seeing = await this.#bridge.resolving(acting.locator, () => this.#actSeeing(acting, undefined, deadline))
    if (!('target' in seeing)) throw new Error("Retest's action moved on from a document it was not bound to")
    return seeing.target
  }

  // Input goes to whatever document the tab holds when Firefox dispatches it. A navigation Firefox began after the
  // page's ready answer would take it into the document it opens, so such a target is let go, and the element is looked
  // for again once that navigation is over.
  #actSeeing(acting: Acting, document: number | undefined, deadline: Deadline): Promise<Seeing | MovedOn> {
    return this.#actSeeingInOrder(acting, document, deadline)
  }

  async #actSeeingInOrder({ locator, intent, input, commandToken, hold }: Acting, document: number | undefined, deadline: Deadline): Promise<Seeing | MovedOn> {
    // The tab's window is brought to the front before its element is readied. Four windows of one browser filling at
    // once, ten rounds of four with and without one input turn for the whole browser, lost no text either way, so each
    // window's actions run on their own.
    try {
      await this.#client.send('browsingContext.activate', { context: this.#context }, { timeoutMs: deadline.commandTimeoutMs, signal: deadline.signal })
    } catch (error) {
      if (error instanceof BidiProtocolError) throw new BrowserError({
        class: error.error === 'no such frame' ? 'session_lost' : 'not_actionable',
        message: `Firefox could not activate the window before Retest readied its input: ${error.error}. Retest sent no input.`,
        details: { inputSent: false },
      }, { cause: error })
      throw cdpError('browsingContext.activate', this.#bridge.session.id, error)
    }
    const pending = () => (hold?.leaving !== undefined ? undefined : this.#pending)
    // Each look starts by letting go what the hold held before it, as the page's own, and waits for that document.
    const looking = () => {
      hold?.letGo()
      return pending()
    }
    const wait = { world: this.#world, locator, intent, deadline, pendingNavigation: looking }
    for (;;) {
      const target = await waitUntilActionable(wait)
      if (!target.ok) return { target, verdict: undefined }
      const elsewhere = document !== undefined && target.context !== document
      if (target.kind === 'unchanged') return elsewhere ? { movedOn: true } : { target, verdict: undefined }
      const guard = guardOf(target)
      if (elsewhere) {
        await disarmGuard(this.#world, guard, deadline)
        return { movedOn: true }
      }
      if (pending() !== undefined) {
        await disarmGuard(this.#world, guard, deadline)
        continue
      }
      const verdict = await this.#causes.delivering(commandToken, async () => {
        const deliver = async (): Promise<void> => {
          await this.#bridge.callsStarted(Math.max(1, Math.min(deadline.remainingMs, verdictWaitMs)))
          await input(target)
        }
        const heard = await guardInput(this.#world, guard, deadline, deliver)
        await this.#tellAddress(guard.context, deadline)
        return heard
      })
      const failure = guardFailure(verdict, intent, locator)
      return { target: failure === undefined ? target : { ok: false, failure }, verdict }
    }
  }

  // Firefox tells no event for a move within the document, such as `history.pushState`, so after an action's input the
  // document says where it is while the action is still being delivered, and a move the input caused is the action's.
  // A document that went meanwhile has nothing to say.
  async #tellAddress(context: number, deadline: Deadline): Promise<void> {
    await this.#world.callIn(context, tellAddressFunction, [], s.boolean(), new Deadline(Math.max(1, Math.min(deadline.remainingMs, addressCallMs)))).catch(() => undefined)
  }

  #address(): string | undefined {
    return this.#url === undefined ? undefined : originAndPath(this.#url)
  }

  async #currentStorage(deadline: Deadline): Promise<StoredOrigin | undefined> {
    const url = this.#url
    if (url === undefined || !this.#origins.has(url.origin)) return undefined
    return (await readLocalStorage(this.#world, deadline)) ?? undefined
  }

  #blocked(command: string, inputSent: boolean): Failure | undefined {
    if (this.#lostReason !== undefined) return connectionEnded(command, inputSent, this.#lostReason)
    if (this.#dialog !== undefined) return dialogOpened(command, this.#dialog, inputSent)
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
        return 'read the whole page'
      case 'observeLayout':
        return command.locator === undefined ? "measure the page's layout" : `measure ${describeLocator(command.locator)}`
      case 'close':
        return 'close the page'
      case 'hover':
        return `hover ${describeLocator(command.locator)}`
      case 'click':
        return `${command.clickCount === 2 ? 'double-click' : 'click'} ${describeLocator(command.locator)}`
      case 'clickAt':
        return `${command.clickCount === 2 ? 'double-click' : 'click'} at ${describePoint(command)}`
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
        return describeAction({ action: command.kind, pointer: 'click', multiline: false }, command.locator)
      case 'setInputFiles':
        return `set the files of ${describeLocator(command.locator)}`
      case 'setChooserFiles':
        return 'give the file picker files'
      case 'dragTo':
        return `drag ${describeLocator(command.locator)} to ${describeLocator(command.target)}`
    }
  }

  async #awaitChange(after: ObserveAfter, deadline: Deadline): Promise<number> {
    const waitMs = Math.min(after.waitMs, deadline.remainingMs)
    if (this.#changes > after.changes || waitMs <= 0 || this.#lostReason !== undefined) return 0
    const startedAt = Date.now()
    await new Promise<void>((resolve) => {
      const wake = (): void => {
        this.#changeWaiters.delete(wake)
        clearTimeout(timer)
        deadline.signal?.removeEventListener('abort', wake)
        resolve()
      }
      const timer = setTimeout(wake, waitMs)
      this.#changeWaiters.add(wake)
      deadline.signal?.addEventListener('abort', wake, { once: true })
    })
    return Date.now() - startedAt
  }

  #changed(): void {
    this.#changes += 1
    this.#wake()
  }

  #wake(): void {
    for (const wake of [...this.#changeWaiters]) wake()
  }

  async #dispose(deadline: Deadline): Promise<void> {
    this.#lostReason ??= 'the page was closed'
    this.#titles.dispose()
    this.#wake()
    for (const watcher of [...this.#watchers]) watcher.onStopped(this.#lostReason)
    this.#popups.lost(this.#lostReason)
    // The pages this page opened while nothing waited close first; a popup the test was given is the runner's to close.
    await this.#popups.disposeUnwaited(deadline)
    if (this.#popup) return this.#disposePopup(deadline)
    this.#stop()
    this.#bridge.channel.close(this.#lostReason)
    this.#scope.watch.dispose()
    try {
      await this.#removeUserContext(deadline)
    } finally {
      await this.#downloads?.close()
    }
  }

  async #removeUserContext(deadline: Deadline): Promise<void> {
    if (this.#client.closeReason !== undefined) return
    const options = () => ({ timeoutMs: deadline.commandTimeoutMs })
    const problems: string[] = []
    const attempt = async (what: string, work: () => Promise<unknown>): Promise<void> => {
      try {
        await work()
      } catch (error) {
        // A browser that went away took the tab and its user context with it.
        if (this.#client.closeReason !== undefined) return
        problems.push(`Could not ${what}: ${errorMessage(error)}`)
      }
    }
    const preload = this.#preload
    if (preload !== undefined) await attempt("remove the page's preload script", () => this.#client.send('script.removePreloadScript', { script: preload }, options()))
    // Firefox 158 names every subscription; one it gave no id ends with the user context, whose events stop with it.
    for (const id of [this.#pageSubscription, this.#networkSubscription]) {
      if (id !== undefined) await attempt("stop following the page's events", () => this.#client.send('session.unsubscribe', { subscriptions: [id] }, options()))
    }
    await attempt("close the page's user context", () => inWindowOrder(this.#client, deadline, () => this.#client.send('browser.removeUserContext', { userContext: this.#userContext }, options())))
    if (problems.length > 0) throw new BrowserError({ class: 'cleanup_failed', message: problems.join(' ') })
  }

  // A popup shares its opener's user context: disposing it closes its own tab, without running its `beforeunload`
  // handlers, and waits within the deadline for Firefox to tell the tab is gone. A tab that is gone already, or a browser
  // that is, needs nothing.
  async #disposePopup(deadline: Deadline): Promise<void> {
    try {
      if (this.#closedItself || this.#client.closeReason !== undefined) return
      try {
        await inWindowOrder(this.#client, deadline, () => this.#client.send('browsingContext.close', { context: this.#context, promptUnload: false }, { timeoutMs: deadline.commandTimeoutMs }))
      } catch (error) {
        // A tab that closed between the check and the call is gone, as asked.
        const gone = this.#closedItself || this.#client.closeReason !== undefined || (error instanceof BidiProtocolError && error.error === 'no such frame')
        if (!gone) throw new BrowserError({ class: 'cleanup_failed', message: `Could not close the popup: ${errorMessage(error)}` }, { cause: error })
        return
      }
      let timer: NodeJS.Timeout | undefined
      await Promise.race([this.#ended.promise, new Promise<void>((resolve) => (timer = setTimeout(resolve, deadline.waitToEndMs)))])
      clearTimeout(timer)
      if (!this.#closedItself && this.#client.closeReason === undefined) {
        throw new BrowserError({ class: 'cleanup_failed', message: `Could not close the popup: it was still open ${deadline.budgetMs} ms after Retest asked.` })
      }
    } finally {
      this.#stop()
      this.#bridge.channel.close(this.#lostReason ?? 'the page was closed')
    }
  }

  #operationError(command: string, error: unknown, timeoutMs: number): unknown {
    if (error instanceof BrowserError) return error
    const blocked = this.#blocked(command, false)
    if (blocked !== undefined) return new BrowserError(blocked, { cause: error })
    if (error instanceof CdpDisconnectedError || error instanceof CdpClosedError) return new BrowserError(connectionEnded(command, false, error.reason), { cause: error })
    if (error instanceof CdpTimeoutError) return new BrowserError({ class: 'timeout', message: `Could not ${command} within ${timeoutMs} ms.` }, { cause: error })
    const reason = this.#client.closeReason
    if (reason !== undefined) return new BrowserError(connectionEnded(command, false, reason), { cause: error })
    return error
  }

  #listen<T extends { context: string }>(method: string, schema: Schema<T>, handle: (params: T) => void): void {
    this.#stops.push(
      this.#client.on(method, (params) => {
        const read = readBidi(schema, params, method)
        if (read.context === this.#context) handle(read)
      }),
    )
  }

  #stop(): void {
    for (const stop of this.#stops.splice(0)) stop()
    this.#bridge.dispose()
  }

  // Firefox began a navigation of the tab's document. A navigation the page starts while an action's input is being
  // delivered is that action's; one a goto, reload or move through the history starts is that command's. Firefox says
  // nothing of who asked for a navigation, so the first one to start while such a command opens is the command's, as
  // its answer later confirms for a goto or a reload, and any other is the page's own, such as one a script starts
  // while the document the goto opened is parsed.
  #navigationStarted(navigation: string | null, url: string, requestedAs?: string): void {
    const id = navigation ?? `navigation-${this.#commits}-${url}`
    const commands = this.#opening > 0 && !this.#claimed
    if (commands) this.#claimed = true
    else this.#causes.requested(url)
    this.#causes.started(url, id)
    this.#started.add(id)
    this.#pending = requestedAs === undefined ? { id, url } : { id, url, requestedAs }
    this.#navigationStarts.emit(url)
    for (const watcher of [...this.#watchers]) watcher.onStarted(id)
  }

  // A document committed, as its own run of Retest's script told: the document of the navigation on its way, or one no
  // navigation announced, such as Firefox's error page for an address it refused at once.
  #committed(href: string): void {
    this.#documents += 1
    if (this.#documents === 0) {
      this.#changed()
      return
    }
    const id = this.#pending?.id ?? `document-${this.#documents}`
    this.#pending = undefined
    this.#started.clear()
    this.#document = id
    this.#world.reset()
    this.#bridge.forgetDocument()
    this.#guardDocument()
    this.#changed()
    this.#moveTo(href, id)
    for (const watcher of [...this.#watchers]) watcher.onCommitted(id)
  }

  // Installs the guard in the document that just committed, as early as Retest can. A document that went before the call
  // reached it needs none, and an action's own check installs it where this call did not.
  #guardDocument(): void {
    const params = { functionDeclaration: wrapped(installGuardFunction), arguments: [{ type: 'string', value: '[]' }], target: { context: this.#context, sandbox: sandboxName }, awaitPromise: false, resultOwnership: 'none' }
    this.#client.send('script.callFunction', params, { timeoutMs: guardInstallMs }).catch(() => undefined)
  }

  // Firefox 158 tells a navigation's commit, Firefox 133 does not; the document itself is heard from Retest's script
  // either way. What the commit adds is the address of Firefox's error page, which names its reason, before the page's
  // own events say it.
  #navigationCommitted(navigation: string | null, url: string): void {
    // A popup's document whose own run of the script has not told of it yet may be one Firefox runs no preload script in.
    if (this.#popup && navigation !== null && this.#pendingNamed(navigation) !== undefined) this.#runDocumentScript()
    if (errorPageReason(url) === undefined) return
    const id = this.#documentOf(navigation, url)
    for (const watcher of [...this.#watchers]) watcher.onContentLoaded(id, url)
  }

  // Firefox 158 announces no navigation a document's own script starts as it loads, such as from a load handler; the
  // only word of it is the request for the next document, named by the navigation of the document still showing. That
  // request starts the navigation here, as Firefox 133's announcement did, so nothing is done in a document about to
  // be replaced. Any other document request is a navigation Firefox announced, or one of a frame.
  #requested({ navigation, redirectCount, request }: Infer<typeof requestSchema>): void {
    if (request.destination !== 'document' || redirectCount > 0 || navigation === null) return
    if (this.#pending !== undefined || navigation !== this.#document) return
    const url = URL.parse(request.url)
    if (url === null || !isWebUrl(url)) return
    this.#navigationStarted(null, request.url, navigation)
  }

  // The navigation under way, when `navigation` names it: by its own id, or by the id Firefox gave the request of one it
  // did not announce.
  #pendingNamed(navigation: string): { id: string; url: string } | undefined {
    const pending = this.#pending
    return pending !== undefined && (pending.id === navigation || pending.requestedAs === navigation) ? pending : undefined
  }

  #contentLoaded(navigation: string | null, url: string): void {
    const id = this.#documentOf(navigation, url)
    this.#titles.contentLoaded(id)
    for (const watcher of [...this.#watchers]) watcher.onContentLoaded(id, url)
  }

  #loaded(navigation: string | null, url: string): void {
    const id = this.#documentOf(navigation, url)
    for (const watcher of [...this.#watchers]) watcher.onLoaded(id)
  }

  // Firefox names a document's events by the navigation that opened it; a document no navigation announced takes the
  // id the page gave it, and its events, which carry an id of Firefox's own, are its. Firefox 133 names a document's
  // load by the navigation under way when it fires instead: a load handler that sets off for another address has the
  // load named by that navigation, though it is the current document's, at the current document's address.
  #documentOf(navigation: string | null, url: string): string {
    const current = this.#document ?? 'document'
    if (navigation === null) return current
    const pending = this.#pending
    if (pending !== undefined && navigation === pending.id && url !== pending.url && url === this.#url?.href) return current
    return current.startsWith('document-') && !this.#started.has(navigation) && navigation !== current ? current : navigation
  }

  // The response of the navigation under way says it opens no document: no content, or a download. Firefox 133 keeps such
  // a navigation as started until another one begins, and only then says it failed, so the response is what ends it.
  #responded({ navigation, request, response }: Infer<typeof responseSchema>): void {
    const pending = navigation === null ? undefined : this.#pendingNamed(navigation)
    if (pending === undefined) return
    const disposition = response.headers?.find((header) => header.name.toLowerCase() === 'content-disposition')?.value.value
    const download = disposition !== undefined && /^\s*attachment\b/i.test(disposition)
    if (response.status !== 204 && response.status !== 205 && !download) return
    this.#abandon(pending, request.url)
  }

  // Firefox 158 announces a navigation a load handler sent to a download only once the download's response came, and
  // then says the download begins, naming that navigation; it never commits, so the download is what ends it.
  #downloading(navigation: string | null, url: string): void {
    const pending = navigation === null ? undefined : this.#pendingNamed(navigation)
    if (pending !== undefined) this.#abandon(pending, url)
  }

  // The navigation under way opened no document at `url`: the browser gave it up, and the page stayed where it was.
  #abandon(pending: { id: string }, url: string): void {
    this.#pending = undefined
    this.#causes.stoppedLoading()
    this.#started.delete(pending.id)
    for (const watcher of [...this.#watchers]) watcher.onAbandoned(pending.id, url)
  }

  // Firefox gave a navigation up, or Retest failed its request, as a hold that cancels one does with the id Firefox gave
  // the request: the navigation under way it names ends.
  #navigationFailed(navigation: string | null): void {
    if (navigation === null) return
    const pending = this.#pendingNamed(navigation)
    if (pending !== undefined) {
      this.#pending = undefined
      this.#causes.stoppedLoading()
    }
    const id = pending?.id ?? navigation
    this.#started.delete(id)
    for (const watcher of [...this.#watchers]) watcher.onFailed(id)
  }

  #movedWithinDocument(href: string): void {
    this.#moveTo(href, undefined)
    for (const watcher of [...this.#watchers]) watcher.onMovedWithinDocument()
  }

  #promptOpened(type: string): void {
    this.#dialog = type
    const reason = `a JavaScript ${type} dialog holds the page`
    this.#bridge.channel.block(reason)
    for (const watcher of [...this.#watchers]) watcher.onStopped(reason)
    this.#closingPrompt?.(type)
  }

  #promptClosed(): void {
    this.#dialog = undefined
    if (this.#lostReason === undefined) this.#bridge.channel.unblock()
  }

  #lose(reason: string): void {
    if (this.#lostReason !== undefined) return
    this.#lostReason = reason
    this.#bridge.channel.close(reason)
    this.#titles.dispose()
    this.#wake()
    for (const watcher of [...this.#watchers]) watcher.onStopped(reason)
    this.#popups.lost(reason)
  }

  // Retest's own script speaks through two channels of this tab: a document committed, and the document changed. A
  // change also tells the document's address, which is how a new path within the document, as `history.pushState`
  // makes, reaches Retest on Firefox: right after the input of the action that caused it, at the next change of the
  // document, or at the document's next check of its own address, whichever comes first.
  #message(params: unknown): void {
    let read
    try {
      read = readBidi(messageSchema, params, 'script.message')
    } catch {
      return
    }
    if (read.source.context !== this.#context || read.data.type !== 'string' || read.data.value === undefined) return
    const href = read.data.value
    if (read.channel === this.#channels.documented) {
      // Firefox 158 runs the script in a passing document with no address while a navigation moves to another process;
      // only a document with an address committed. A popup's first, empty document is the one its page began with.
      if (href !== '' && !(this.#popup && this.#documents === 0 && href === 'about:blank')) this.#committed(href)
      return
    }
    if (read.channel !== this.#channels.changed) return
    this.#changed()
    const url = URL.parse(href)
    if (url === null || this.#pending !== undefined || this.#url === undefined) return
    if (url.origin === this.#url.origin && originAndPath(url) !== originAndPath(this.#url)) this.#movedWithinDocument(href)
  }

  #holdAddress(address: string): void {
    const url = URL.parse(address) ?? undefined
    if (url === undefined) return
    this.#url = url
    if (isWebUrl(url)) this.#origins.add(url.origin)
  }

  // A new document is always news; within a document only a new path is, since a fragment is never reported.
  #moveTo(address: string, navigation: string | undefined): void {
    const url = URL.parse(address)
    if (url === null) return
    const previous = this.#url
    this.#commits += 1
    this.#url = url
    if (isWebUrl(url)) this.#origins.add(url.origin)
    const path = originAndPath(url)
    if (navigation !== undefined) {
      const start = this.#causes.committed(navigation)
      this.#navigations.emit({ url: path, title: this.#titles.committed(navigation), document: 'new', ...start })
    } else if (previous === undefined || originAndPath(previous) !== path) {
      this.#navigations.emit({ url: path, title: this.#titles.movedWithinDocument(), document: 'same', ...this.#causes.movedWithinDocument() })
    }
  }
}

// A command's last round trip is given what is left of its budget, and Firefox's answer can be timed out a moment
// before that budget has passed. A timeout is never told early: the command waits until its budget is up, as
// Chromium's page does, so a check that polls takes a timeout at the deadline as the deadline.
async function outlast(endsAt: number, signal: AbortSignal | undefined): Promise<void> {
  for (let left = endsAt - monotonicClock(); left > 0 && signal?.aborted !== true; left = endsAt - monotonicClock()) {
    await sleep(Math.ceil(left), undefined, signal === undefined ? {} : { signal }).catch(() => undefined)
  }
}

function passed(kind: 'click' | 'tap' | 'fill' | 'hover' | 'press' | 'scroll', acted: ActionTarget): CommandResult {
  return acted.ok ? { ok: true, kind, page: acted.page } : acted
}

function guardOf({ context, token }: ReadyTarget): Guard {
  if (token === null) throw new Error("Retest's page script readied an action without arming its guard")
  return { context, token }
}

/** A select's plan as it types: its keys, and the command they belong to. */
type Typing = { locator: LocatorRecipe; intent: Extract<ActionIntent, { action: 'select' }>; plan: SelectPlan; document: number; commandToken: number | undefined }

/** The select whose keys went, what it was asked to hold, its document, and what the guard read as the last key arrived. */
type AwaitedSelection = { locator: LocatorRecipe; intent: Extract<ActionIntent, { action: 'select' }>; document: number; heard: Selection | undefined }

/** How far a select's plan got: `sent` of its `of` keys went, and the guard read `heard` as the last of them arrived. */
type KeysTyped = { locator: LocatorRecipe; intent: Extract<ActionIntent, { action: 'select' }>; sent: number; of: number; heard: Selection | undefined }

type Seeing = { target: ActionTarget; verdict: GuardVerdict | undefined }

type MovedOn = { movedOn: true }

function lastHeard(heard: readonly (Selection | undefined)[]): Selection | undefined {
  return heard.findLast((each) => each !== undefined)
}

// The select failures below are worded as the Chromium page words them, so a test reads the same on either engine.
function heldLabels(heard: Selection | undefined): string {
  if (heard === undefined) return ''
  const held = heard.selected.length === 0 ? 'nothing' : heard.selected.map((label) => JSON.stringify(label)).join(', ')
  return `, and the select held ${held} as the last of them arrived`
}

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

function selectionCut({ sent, of, heard }: KeysTyped, failure: Failure): Failure {
  return { ...failure, message: `${failure.message} Retest had typed ${sent} of the ${of} keys that choose it${heldLabels(heard)}.`, details: { ...failure.details, inputSent: true } }
}

function plannedKey({ key, toggle }: PlannedKey): Key {
  const held: ModifierName[] = toggle ? [listModifier] : []
  const named = namedKeys.find((name) => name === key) ?? (key === ' ' ? 'Space' : undefined)
  return named === undefined ? { kind: 'character', character: key, shift: false, held } : { kind: 'named', name: named, held }
}

// The document a fill readied its field in went before Retest sent a key: the page left on its own, and nothing was typed.
function movedBeforeTyping(intent: GuardedIntent, locator: LocatorRecipe): Failure {
  const text = intent.secret === undefined ? 'the text' : secretPlaceholder(intent.secret)
  return {
    class: 'not_actionable',
    message: `Could not fill ${describeLocator(locator)} with ${text}: the page opened another document after Retest readied the field and before it typed. Retest typed nothing.`,
    details: { inputSent: false, moved: true },
  }
}

function selectionStayed(locator: LocatorRecipe, intent: Extract<ActionIntent, { action: 'select' }>, last: Selection | undefined): Failure {
  const action = `select ${describeChoices(intent)} in ${describeLocator(locator)}`
  const after =
    last === undefined || last.status === 'lost'
      ? 'then no single select it matched still held the options asked for'
      : `the select holds ${last.selected.length === 0 ? 'nothing' : last.selected.map((label) => JSON.stringify(label)).join(', ')}`
  return { class: 'not_actionable', message: `Could not ${action}: Retest typed the keys that choose it, and ${after}. Retest does not type again.`, details: { check: 'selection', inputSent: true } }
}

// Firefox's refusal of a select that needs a key that toggles an option, worded as the shared look words it.
function toggleRefused(locator: LocatorRecipe, intent: Extract<ActionIntent, { action: 'select' }>): CommandResult {
  return { ok: false, failure: { class: 'unsupported', message: `Could not select ${describeChoices(intent)} in ${describeLocator(locator)}: ${toggleRefusal} Retest sent no input.`, details: { inputSent: false } } }
}

// Firefox sends no key that toggles an option, so the look refuses a select that needs one as soon as it finds it.
function selectIntent(command: Extract<BrowserCommand, { kind: 'select' }>): Extract<ActionIntent, { action: 'select' }> {
  return { action: 'select', choices: command.choices, multiple: command.multiple === true, multiline: false, toggleRefusal }
}

function sameSession(first: RecordIdentity, second: RecordIdentity): boolean {
  return first.testId === second.testId && first.attemptId === second.attemptId && first.app === second.app && first.sessionId === second.sessionId
}

function withTitle(title: string | undefined): { title?: string } {
  return title === undefined ? {} : { title }
}

function pointOf(point: Point | null): Point {
  if (point === null) throw new Error("Retest's page script readied a pointer action without a point")
  return point
}

// Firefox's BiDi emulates no touch screen in the release Retest drives, so no page takes a tap.
function noTouchScreen(command: Extract<BrowserCommand, { kind: 'tap' }>): Failure {
  return { class: 'unsupported', message: `Could not tap ${describeLocator(command.locator)}: the page does not emulate a touch screen, and tap() needs one.` }
}

function stopped(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function waitedWholeBudget(failure: Failure, budgetMs: number): boolean {
  return failure.class === 'timeout' || failure.details?.['waitedMs'] === budgetMs
}
