import type { BrowserCommand, CaughtChooser, ChooserArm, DispatchedCommand, FilesCapability, InputDispatch, NodePlacing, OwnedBrowser, OwnedPage, ResolvedInputFiles, SessionIdentity, TreeNodeIdentity, WebEngine, WebRuntimeIdentity, WebSession } from '../browser/contract.ts'
import type { ChromiumCaptureOptions } from '../browser/capture.ts'
import type { UnwaitedDialog } from '../browser/dialogs.ts'
import type { LoadedSecret } from '../config/loaded.ts'
import type { CaptureAvailability, CaptureStart, CaptureStats, FrameSource, StartCapture } from '../media/capture.ts'
import type { CommandResult, Observation, PageCommand } from '../protocol/commands.ts'
import type { DialogAnswered, DialogType } from '../protocol/dialogs.ts'
import type { Emulation } from '../protocol/emulation.ts'
import type { Failure } from '../protocol/failures.ts'
import type { FileRecord } from '../protocol/files.ts'
import type { FrameOptions } from '../protocol/frame-options.ts'
import type { HostCheck, HostCheckRecord } from '../protocol/host-check.ts'
import type { RecordIdentity } from '../protocol/identity.ts'
import type { LayoutLook } from '../protocol/layout.ts'
import type { LocatorRecipe, LocatorStep, TextMatch } from '../protocol/locator.ts'
import type { OptionChoiceRecord } from '../protocol/option-choices.ts'
import type { PageFacts } from '../protocol/page-facts.ts'
import type { SecretRef } from '../protocol/secret.ts'
import type { StorageState } from '../protocol/storage-state.ts'
import type { ResolvedSecret } from '../runner/contract.ts'
import type { Requirement } from '../runner/fingerprint.ts'
import type { Redactor } from '../runner/redactor.ts'
import type { ResourceLease } from '../runner/resources.ts'
import type { SessionLease } from '../runner/sessions.ts'
import type { CheckIdentity, CheckOutcome } from './checks.ts'
import type { AgentDiagnostics, SessionDiagnostics } from './diagnostics.ts'
import type { AgentDownloads, SessionDownloads } from './downloads.ts'
import type { ElementIdentity, KeyedRead } from './identity.ts'
import type { ElementRef, ServedLook, ServedTree, TreeElement } from './looks.ts'
import type { AgentTreeNode } from './page-tree.ts'
import { dirname, isAbsolute } from 'node:path'
import { withPickerAdvice } from '../browser/file-chooser.ts'
import { wholePageUnread } from '../browser/page-tree.ts'
import { ariaRoles, type AriaRole } from '../protocol/aria-role.ts'
import { Deadline, smallestBudget } from '../protocol/deadline.ts'
import { describeCommand, pageCommandSchema } from '../protocol/commands.ts'
import { unwaitedDialogMessage, withDialogWords } from '../protocol/dialogs.ts'
import { errorMessage, failure, failureSchema } from '../protocol/failures.ts'
import { inputFilesProblem } from '../protocol/files.ts'
import { frameOptionsProblem } from '../protocol/frame-options.ts'
import { parseKey } from '../protocol/keys.ts'
import { describeLocator, everyStep, locatorProblem, locatorRecipeSchema } from '../protocol/locator.ts'
import { isName } from '../protocol/names.ts'
import { selectCommandProblem } from '../protocol/option-choices.ts'
import { describeValue, isArray, isPlainObject, parse, s } from '../protocol/schema.ts'
import { scrollProblem } from '../protocol/scroll-delta.ts'
import { maxTimeout } from '../protocol/timeouts.ts'
import { originOf, readOrigin } from '../protocol/url.ts'
import { clickPointProblem } from '../protocol/viewport-point.ts'
import { bounded } from '../runner/bounded.ts'
import { readFilePath } from '../runner/files.ts'
import { readSecret, SecretFiller } from '../runner/secrets.ts'
import { timerMs } from '../runner/timer.ts'
import { checkIdentity, recordedCheck, runPageCheck } from './checks.ts'
import { hasElementIdentity, hasTreeNodeIdentity, keepsPlace } from './identity.ts'
import { changedMatches, describeElementRef, elementRecipe, isElementRef, sameMatches, SessionLooks } from './looks.ts'
import { nestedTree, treeElements } from './page-tree.ts'
import { durableRecipeProblem, framedRecipeProblem, keyedRecipeProblem, oneReadRecipeProblem, otherFramesProblem, treeRecipeProblem } from './recipes.ts'
import { emulationProblems } from './screen.ts'

export type { FrameOptions } from '../protocol/frame-options.ts'

// One agent session: an isolated browser context and its page, held for one owner on one named target and engine, with
// a lease through the same resources table and session budget a test attempt draws on. It takes the commands a test's
// page takes, through the same driver call, one action at a time; it reads looks as a test's parent serves them, each
// with the session's id; it saves and restores sign-in state, gives frames of its page, hands over what the page said
// and asked for, and runs a host's required checks. Every text it hands back is redacted with the values its owner's
// sessions may type, and with nothing of another owner's. Its caller holds it through a lease that every call renews: a
// caller that goes silent for the whole lease loses the session, as a worker that died would.

/** Where an action goes: a durable recipe, or an element a current look listed. */
export type Locating = { readonly locator: LocatorRecipe; readonly ref?: undefined } | { readonly ref: ElementRef; readonly locator?: undefined }

/** Where an action that may go to the page's keyboard or viewport goes, when it names an element. */
export type Placing = Locating | { readonly locator?: undefined; readonly ref?: undefined }

/**
 * An action an agent sends: the commands a test's page takes, each with a durable `locator` or a look's `ref` where it
 * acts on an element. `click` with `clickCount: 2` is a double click. `clickAt` presses at a point of the viewport, `x`
 * and `y` CSS pixels from its top left corner, whatever the page draws there, and names no element. `fill` types text,
 * or a secret the host holds, by name. `setInputFiles` gives a file input the files at `files`, absolute paths on this
 * machine, in place of those it held, and an empty list clears it. `chooseFiles` clicks the element and gives the file
 * picker that click opens the files at `files`. Looks are `observe`, `observePage`, `observeTree` and `observeLayout`.
 */
export type AgentCommand =
  | { readonly kind: 'goto'; readonly url: string }
  | { readonly kind: 'reload' | 'goBack' | 'goForward' }
  | ({ readonly kind: 'click'; readonly clickCount?: 2 } & Locating)
  | { readonly kind: 'clickAt'; readonly x: number; readonly y: number; readonly clickCount?: 2 }
  | ({ readonly kind: 'hover' | 'check' | 'uncheck' } & Locating)
  | ({ readonly kind: 'fill'; readonly value: string | SecretRef } & Locating)
  | ({ readonly kind: 'select'; readonly choices: readonly OptionChoiceRecord[]; readonly multiple?: true } & Locating)
  | ({ readonly kind: 'press'; readonly key: string } & Placing)
  | ({ readonly kind: 'scroll'; readonly x: number; readonly y: number } & Placing)
  | ({ readonly kind: 'setInputFiles' | 'chooseFiles'; readonly files: readonly string[] } & Locating)

/** The files an action gives a page: the action, and each absolute path as a path the runner reads against its folder. */
export type GivenFiles = { readonly method: 'setInputFiles' | 'chooseFiles'; readonly records: readonly { readonly path: string; readonly folder: string }[] }

/**
 * How an action went: the page's answer, redacted; how far its input got, as the driver counted it (`not_sent` for an
 * action refused before the page was asked); and the recipe it went to, when it acted on an element.
 */
export type AgentAction = { readonly result: CommandResult; readonly input: InputDispatch; readonly locator?: LocatorRecipe; readonly dialogs?: readonly AgentDialog[] }

/**
 * A JavaScript dialog the page showed that Retest answered, since an agent session takes no dialog: its kind, its text,
 * redacted, how Retest answered it, and `words`, a sentence for the agent. One that showed between calls is named in the
 * answer of the next action or look, under `dialogs`; one that showed during an action is named in its failure.
 */
export type AgentDialog = { readonly type: DialogType; readonly message: string; readonly answered: DialogAnswered; readonly words: string }

/** An element a look listed: its reference, and its text and visibility as the look saw them, redacted. */
export type LookedElement = { readonly ref: ElementRef; readonly text: string; readonly visible: boolean }

/**
 * A look at a locator's matches: its id and session, the locator, the observation as the page answered it, redacted,
 * one reference for each element it lists, and the page it read.
 */
export type AgentLook = {
  readonly sessionId: string
  readonly observationId: string
  readonly locator: LocatorRecipe
  readonly observation: Observation
  readonly elements: readonly LookedElement[]
  readonly page?: PageFacts
}

/** A look's answer: the look, or why there is none. */
export type AgentObserved = ({ readonly ok: true; readonly look: AgentLook } | { readonly ok: false; readonly failure: Failure }) & { readonly dialogs?: readonly AgentDialog[] }

/** A look at the page itself: its id and session, and the page's address and title, redacted. It lists no element. */
export type AgentPageLook = { readonly sessionId: string; readonly observationId: string; readonly url: string | null; readonly title: string | null }

export type AgentObservedPage = ({ readonly ok: true; readonly page: AgentPageLook } | { readonly ok: false; readonly failure: Failure }) & { readonly dialogs?: readonly AgentDialog[] }

/**
 * A look at the whole page: its id and session, the page's root with every node inside it a person can perceive or use,
 * as Chrome's accessibility tree has them, redacted, each element with a reference; whether the page had more nodes than
 * `treeNodeLimit`, which the look leaves out from the first past it in the page's order; and the page it read.
 */
export type AgentTreeLook = {
  readonly sessionId: string
  readonly observationId: string
  readonly root: AgentTreeNode
  readonly nodesTruncated: boolean
  readonly page?: PageFacts
}

export type AgentObservedTree = ({ readonly ok: true; readonly tree: AgentTreeLook } | { readonly ok: false; readonly failure: Failure }) & { readonly dialogs?: readonly AgentDialog[] }

/**
 * What a layout look measures: the one element `locator` finds, with the one `other` finds beside it, and, with
 * `words`, how much of their words a container cuts off. Each is a durable locator, never a reference. Without
 * `locator` the look measures the page alone; `other` is measured only beside `locator`.
 */
export type AgentLayoutRequest = { readonly locator?: LocatorRecipe; readonly other?: LocatorRecipe; readonly words?: boolean }

/**
 * A layout look: its id and session, the locators it measured, redacted, the measurement exactly as the page took it,
 * which the layout matchers judge, and the page it read.
 */
export type AgentLayoutLook = {
  readonly sessionId: string
  readonly observationId: string
  readonly locator?: LocatorRecipe
  readonly other?: LocatorRecipe
  readonly layout: LayoutLook
  readonly page?: PageFacts
}

export type AgentObservedLayout = ({ readonly ok: true; readonly layout: AgentLayoutLook } | { readonly ok: false; readonly failure: Failure }) & { readonly dialogs?: readonly AgentDialog[] }

/** A durable recipe made from a reference, or why a read could not prove it finds the referenced element. */
export type AgentRecipe = { readonly ok: true; readonly locator: LocatorRecipe; readonly described: string } | { readonly ok: false; readonly failure: Failure }

/** A required check as a session ran it: its identity, the session that ran it, the check as recorded, and what it saw. */
export type AgentCheck = CheckOutcome & { readonly identity: CheckIdentity; readonly sessionId: string; readonly app: string; readonly check: HostCheckRecord }

export type AgentChecked = { readonly ok: true; readonly check: AgentCheck } | { readonly ok: false; readonly failure: Failure }

/**
 * Sign-in state a session saved: the context's cookies and `localStorage`, the session it came from and when, and the
 * owner and app of that session, the only ones a host restores it for. It holds session cookies, so it is the host's to
 * keep, and no record of Retest's holds it.
 */
export type AgentState = { readonly storage: StorageState; readonly savedFrom: string; readonly savedAt: string; readonly owner: string; readonly app: string }

export type AgentSavedState = { readonly ok: true; readonly state: AgentState } | { readonly ok: false; readonly failure: Failure }

/**
 * One frame of the page, as the driver encoded it, never decoded: its bytes, `format`, which says what they are, a PNG
 * or a JPEG, the session, and when it was taken.
 */
export type AgentFrame = { readonly bytes: Uint8Array; readonly format: 'png' | 'jpeg'; readonly sessionId: string; readonly capturedAt: string }

export type AgentFramed = { readonly ok: true; readonly frame: AgentFrame } | { readonly ok: false; readonly failure: Failure }

export type AgentFrameSource = { readonly ok: true; readonly source: FrameSource } | { readonly ok: false; readonly failure: Failure }

/**
 * What `frame()` takes: a time shorter than the session's budget, and how the one frame is encoded, read as a live frame
 * source reads its own `FrameOptions`. With no format, quality or width, the frame is the page's PNG, as it always was.
 */
export type AgentFrameOptions = CallOptions & FrameOptions

/**
 * How a new screen for the session's page went: taken, or not, with why. A refusal, made before the request reached the
 * browser, changes nothing. A failure after the request went may have changed the screen, and says so: the driver's own
 * failure is passed on as the driver gave it, redacted, and says whether it could tell; the session's own, when no
 * answer came in time or the session stopped meanwhile, says the page may have either screen, with `details.screen`
 * `unknown`.
 */
export type AgentScreenSet = { readonly ok: true } | { readonly ok: false; readonly failure: Failure }

export type AgentDiagnosed = { readonly ok: true; readonly diagnostics: AgentDiagnostics } | { readonly ok: false; readonly failure: Failure }

export type AgentDownloaded = { readonly ok: true; readonly downloads: AgentDownloads } | { readonly ok: false; readonly failure: Failure }

/**
 * A change to one of a session's own secrets: `secret`, its value, `{ value }`, or its source, `{ read }`, in place of the
 * one it had, and `origins`, the only origins it may be typed on, in place of those it had. A new secret needs both; a
 * part left out stays as it was.
 */
export type AgentSecretChange = { readonly secret?: ResolvedSecret; readonly origins?: readonly string[] }

/** How a change to a session's secrets went: made, or refused with why, and nothing changed. */
export type AgentSecretSet = { readonly ok: true } | { readonly ok: false; readonly failure: Failure }

/**
 * Why a session ended: its holder ended it, it held its browser for its whole hold, its caller went silent for its whole
 * lease, its host stopped, or its browser was lost. `sessions` says when its budget's session came back: at once, or
 * only once its browser closed, as for a context that would not close.
 */
export type AgentEnding = {
  readonly kind: 'ended' | 'held_too_long' | 'caller_silent' | 'stopped' | 'lost'
  readonly reason?: Failure
  readonly sessions: 'returned' | 'held_until_browser_closed'
}

export type AgentEnded = { readonly ok: true; readonly ending: AgentEnding } | { readonly ok: false; readonly ending: AgentEnding; readonly failure: Failure }

/** A renewed lease: how long the session now waits to hear from its caller again. */
export type AgentRenewed = { readonly ok: true; readonly leaseMs: number } | { readonly ok: false; readonly failure: Failure }

/** Per-call options: a time shorter than the session's budget for the call. */
export type CallOptions = { readonly timeoutMs?: number }

/**
 * The budgets a session's calls take, in milliseconds. `hold` is the longest a session may stay open, and the most an
 * open request may ask for; `lease` is how long a session waits to hear from its caller before it ends.
 */
export type AgentTimeouts = {
  readonly setup: number
  readonly action: number
  readonly navigation: number
  readonly assertion: number
  readonly cleanup: number
  readonly hold: number
  readonly lease: number
}

/** What a session needs of the host that opened it. */
export type SessionHost = {
  /**
   * Hides, in the session's answers, the values its owner's sessions may type: the host's secrets each may type and the
   * secrets each was given. Nothing of another owner's.
   */
  readonly redactor: Redactor
  /** Teaches a value the session read to what hides values where every session's text meets, the browsers' logs. */
  learnForLogs(name: string, value: string): void
  readonly timeouts: AgentTimeouts
  readonly stopped: Promise<void>
  stopReason(): Failure | undefined
  /** Settles once the browser has gone, closed or lost. */
  browserGone(browser: OwnedBrowser): Promise<void>
  forget(session: AgentSession): void
}

/** What a session is opened with. */
export type SessionParts = {
  readonly host: SessionHost
  readonly identity: SessionIdentity
  readonly runtime: WebRuntimeIdentity
  readonly owner: string
  readonly target: string
  readonly engine: WebEngine
  readonly baseUrl: string | undefined
  readonly restoredFrom: string | undefined
  readonly holdMs: number
  readonly leaseMs: number
  /** The host's secrets from its start, each value or source with its origins beyond a session's base URL. */
  readonly hostSecrets: ReadonlyMap<string, { readonly secret: ResolvedSecret; readonly origins: readonly string[] }>
  /** Which of `hostSecrets` this session may type, by name; undefined for every one. */
  readonly secrets: ReadonlySet<string> | undefined
  readonly browser: OwnedBrowser
  readonly page: OwnedPage
  readonly lease: ResourceLease
  /** What the page says and asks for, collected from before its first document, or why nothing is. */
  readonly diagnostics: SessionDiagnostics
  /** The downloads its browser context begins, heard of from before its first document, or why none are. */
  readonly downloads: SessionDownloads
}

type Lane = 'act' | 'look'
// A dialog as the page showed it, and the command that was on the page then, kept unredacted until an answer names it.
type HeardDialog = { readonly dialog: UnwaitedDialog; readonly command: string | undefined }
type Running = { readonly lane: Lane; readonly stop: AbortController; readonly done: PromiseWithResolvers<void> }
// The paths an action's files were checked as, by each file's place, with no type named for any of them.
type CheckedFiles = { readonly ok: true; readonly paths: readonly string[]; readonly mimeTypes: readonly (string | null)[] }
// What a `chooseFiles` needs once its click is ready to go: the click, the node it is pinned to, the files as the agent
// gave them and as they were checked, the action's time and stop, and the recipe its answer names.
type Choosing = {
  readonly click: BrowserCommand
  readonly pin: string | undefined
  readonly records: GivenFiles['records']
  readonly given: CheckedFiles
  readonly deadline: Deadline
  readonly signal: AbortSignal
  readonly located: { readonly locator?: LocatorRecipe }
}

// How long a command stopped by the session's end has to answer before the session closes its context anyway.
const answerGraceMs = 1000

// The commands an agent acts with; the looks have calls of their own.
const actionKinds: ReadonlySet<string> = new Set(['goto', 'reload', 'goBack', 'goForward', 'fill', 'click', 'clickAt', 'hover', 'press', 'select', 'check', 'uncheck', 'scroll', 'setInputFiles', 'chooseFiles'])
const navigationKinds: ReadonlySet<string> = new Set(['goto', 'reload', 'goBack', 'goForward'])
// The actions that may name an element, and so may take a reference in place of a locator.
const elementKinds: ReadonlySet<string> = new Set(['fill', 'click', 'hover', 'press', 'select', 'check', 'uncheck', 'scroll', 'setInputFiles', 'chooseFiles'])

// Stands in for a reference while the rest of a command is read against the page command schema.
const placeholderLocator: LocatorRecipe = { by: 'testId', value: 'reference' }

// What a picker nobody waited for fails an action with, beside what the page did: how an agent session gives one files.
const pickerAdvice = 'An agent session gives a file picker files with chooseFiles, which clicks the element and waits for the picker that click opens.'

const layoutRequestSchema = s.object({ locator: s.optional(locatorRecipeSchema), other: s.optional(locatorRecipeSchema), words: s.optional(s.boolean()) })

/**
 * An agent session, open from the moment its host hands it over until it ends. Every call is bounded by its budget,
 * by the call's own time and by what is left of the session's hold, and never throws for a page or application
 * problem: the answer carries the failure. An action needs the session to itself; looks, checks and saving state may
 * run beside each other but not beside an action, and a call that would overlap is refused before the page is asked.
 * Frames, diagnostics and downloads are taken beside anything, since they send no input. Every call, and `renew`, renews the
 * caller's lease; a session that hears nothing for its whole lease, with no call running, ends. Ending stops whatever
 * runs (input not yet sent is never sent, and input already sent is not taken back), closes the context within the
 * cleanup budget and gives the lease back; a context that would not close keeps its session from the budget until its
 * browser closes.
 */
export class AgentSession {
  readonly identity: SessionIdentity
  /** The browser the session runs on, as its driver read it: its engine, product, version, executable and processes. */
  readonly runtime: WebRuntimeIdentity
  readonly owner: string
  readonly target: string
  readonly engine: WebEngine
  /** The session whose saved state this one started from, when it started from one. */
  readonly restoredFrom: string | undefined
  readonly #host: SessionHost
  readonly #browser: OwnedBrowser
  readonly #page: OwnedPage
  readonly #lease: ResourceLease
  readonly #baseUrl: string | undefined
  readonly #looks: SessionLooks
  readonly #identity: ElementIdentity | undefined
  readonly #trees: TreeNodeIdentity | undefined
  // The host's secrets this session may type, as its open named them; undefined for every one.
  readonly #allowed: ReadonlySet<string> | undefined
  readonly #hostSecretNames: ReadonlySet<string>
  // Every secret the session may type, the host's it may and its own, which no other session sees.
  readonly #filler: SecretFiller
  // The names of the secrets the session was given itself, which have exactly their own origins.
  readonly #ownSecrets = new Set<string>()
  readonly #leaseMs: number
  readonly #hold: Deadline
  readonly #running = new Set<Running>()
  readonly #sources = new Set<FrameSource>()
  // The frame source handed out and not yet done; a page has one screencast, so a session gives one at a time.
  #liveSource: FrameSource | undefined
  readonly #diagnostics: SessionDiagnostics
  readonly #downloads: SessionDownloads
  readonly #listeners: (() => void)[] = []
  // Every dialog Retest answered on the session's page, and those not named in an answer yet, as the page showed them:
  // each is redacted as an answer names it, so a value that became a secret since is hidden then.
  readonly #answeredDialogs: HeardDialog[] = []
  #dialogsSince: HeardDialog[] = []
  // The command on the page now, as a dialog that shows meanwhile names it.
  #onPage: string | undefined
  readonly #ended = Promise.withResolvers<AgentEnded>()
  #holdTimer: NodeJS.Timeout | undefined
  #leaseTimer: NodeJS.Timeout | undefined
  #ending: { kind: AgentEnding['kind']; reason?: Failure } | undefined
  #state: 'open' | 'ending' | 'ended' = 'open'
  #tokens = 0

  constructor(parts: SessionParts) {
    this.identity = parts.identity
    this.runtime = parts.runtime
    this.owner = parts.owner
    this.target = parts.target
    this.engine = parts.engine
    this.restoredFrom = parts.restoredFrom
    this.#host = parts.host
    this.#browser = parts.browser
    this.#page = parts.page
    this.#lease = parts.lease
    this.#baseUrl = parts.baseUrl
    this.#looks = new SessionLooks(parts.identity.sessionId)
    this.#identity = hasElementIdentity(parts.page) ? parts.page : undefined
    this.#trees = hasTreeNodeIdentity(parts.page) ? parts.page : undefined
    this.#allowed = parts.secrets === undefined ? undefined : new Set(parts.secrets)
    this.#hostSecretNames = new Set(parts.hostSecrets.keys())
    const { host } = parts
    // A value the session may type is hidden in the answers of its owner's sessions, and in the browsers' logs.
    this.#filler = new SecretFiller(new Map<string, ResolvedSecret>(), new Map<string, LoadedSecret>(), {
      learn: (name, value) => {
        host.redactor.learn(name, value)
        host.learnForLogs(name, value)
      },
      redact: (text) => host.redactor.redact(text),
    })
    for (const [name, secret] of parts.hostSecrets) if (this.#allowed === undefined || this.#allowed.has(name)) this.#filler.hold(name, secret)
    this.#diagnostics = parts.diagnostics
    this.#downloads = parts.downloads
    this.#leaseMs = parts.leaseMs
    this.#hold = new Deadline(Math.min(parts.holdMs, maxTimeout))
    this.#listeners.push(
      parts.page.onNavigation((navigation) => {
        if (navigation.document === 'new') this.#looks.nextDocument()
      }),
      parts.browser.onDisconnect((reason) => void this.#finish({ kind: 'lost', reason: failure('session_lost', `The browser of session ${parts.identity.sessionId} was lost: ${reason}`) })),
      parts.page.onUnwaitedDialog?.((dialog) => this.#heardDialog(dialog)) ?? (() => undefined),
    )
    this.#holdTimer = setTimeout(() => {
      const reason = failure('timeout', `Session ${parts.identity.sessionId} held its browser for its whole ${parts.holdMs} ms hold, so Retest ended it.`)
      void this.#finish({ kind: 'held_too_long', reason: { ...reason, details: { holdMs: parts.holdMs } } })
    }, timerMs(parts.holdMs))
    this.#renewLease()
  }

  /** Every JavaScript dialog the session's page showed, which Retest answered, in order. */
  get answeredDialogs(): readonly AgentDialog[] {
    return this.#answeredDialogs.map((heard) => this.#toldDialog(heard))
  }

  /** The session's id, which every look, reference and frame it serves carries. */
  get sessionId(): string {
    return this.identity.sessionId
  }

  /** The app the session plays, as its host named it. */
  get app(): string {
    return this.identity.owner.app
  }

  /** What the session is for, as its host named it, such as discovery or reproduction. */
  get purpose(): string {
    return this.identity.owner.testId
  }

  get state(): 'open' | 'ending' | 'ended' {
    return this.#state
  }

  /** Why the session ended, once it is ending. */
  get ending(): { readonly kind: AgentEnding['kind']; readonly reason?: Failure } | undefined {
    return this.#ending
  }

  /** Settles once the session has ended, however it ended. */
  get ended(): Promise<AgentEnded> {
    return this.#ended.promise
  }

  /**
   * Whether the session's driver holds one element from a look to an action and compares two elements. Without it, a
   * reference acts only when its look listed that one element, through the look's own locator, and a recipe is the
   * look's own locator. Chromium's, Firefox's and WebKit's drivers do; a driver without a keyed read and a pinned
   * dispatch, as a stand-in may be, does not.
   */
  get pinsElements(): boolean {
    return this.#identity !== undefined
  }

  /** How long the session waits to hear from its caller before it ends. */
  get leaseMs(): number {
    return this.#leaseMs
  }

  /** Tells the session its caller is still there, as every call does, and sends nothing to the page. */
  renew(): AgentRenewed {
    const refusal = this.#refusal()
    if (refusal !== undefined) return { ok: false, failure: this.#host.redactor.redactFailure(refusal) }
    this.#renewLease()
    return { ok: true, leaseMs: this.#leaseMs }
  }

  /**
   * Reads a locator's matches once, and hands out a reference for each element listed. A single match that is a password
   * field, as the page reads its kind then, has no value in the answer.
   */
  observe(locator: LocatorRecipe, options: CallOptions = {}): Promise<AgentObserved> {
    return this.#inLane<AgentObserved>('look', (problem) => ({ ok: false, failure: problem }), async (signal) => {
      const problem = this.#locatorProblem(locator)
      if (problem !== undefined) return { ok: false, failure: problem }
      const timeoutMs = this.#budget(this.#host.timeouts.action, options)
      const startedOn = this.#looks.generation
      const read = await this.#readOne(locator, timeoutMs, signal)
      if (!read.ok) return { ...read, ...this.#dialogsNamed() }
      // The look keeps a copy of the locator, so a caller that changes its own object later cannot move a reference.
      const look = this.#looks.serve(structuredClone(locator), read.observation, startedOn, read.keys)
      const observation = this.#host.redactor.redactObservation(look.observation)
      const elements = observation.items.map((item, element) => ({ ref: { sessionId: this.sessionId, observationId: look.observationId, element }, text: item.text, visible: item.visible }))
      const page = read.page === undefined ? {} : { page: this.#redactedPage(read.page) }
      return { ok: true, look: { sessionId: this.sessionId, observationId: look.observationId, locator: this.#shownLocator(look.locator), observation, elements, ...page }, ...this.#dialogsNamed() }
    })
  }

  /** Reads the page's address and title once. */
  observePage(options: CallOptions = {}): Promise<AgentObservedPage> {
    return this.#inLane<AgentObservedPage>('look', (problem) => ({ ok: false, failure: problem }), async (signal) => {
      const answer = await this.#call({ kind: 'observePage' }, this.#budget(this.#host.timeouts.action, options), signal)
      if (!answer.result.ok) return { ok: false, failure: this.#agentFailure(answer.result.failure), ...this.#dialogsNamed() }
      if (answer.result.kind !== 'observePage') return { ok: false, failure: failure('test_error', 'The page answered a look at the page with another kind of answer.') }
      const { url, title } = this.#host.redactor.redactPageLook(answer.result.observation)
      return { ok: true, page: { sessionId: this.sessionId, observationId: this.#looks.servePage(), url, title }, ...this.#dialogsNamed() }
    })
  }

  /**
   * Reads the whole page once, as Chrome's accessibility tree has it: every node a person can perceive or use, in the
   * page's order, each frame's document under the frame's own node, and a reference for each element, good under the
   * rules of every reference. A driver that cannot look at a whole page refuses by name, and the page is not asked.
   */
  observeTree(options: CallOptions = {}): Promise<AgentObservedTree> {
    return this.#inLane<AgentObservedTree>('look', (problem) => ({ ok: false, failure: problem }), async (signal) => {
      if (this.#trees === undefined || this.#identity === undefined) return { ok: false, failure: wholePageUnread(this.engine) }
      const startedOn = this.#looks.generation
      const answer = await this.#call({ kind: 'observeTree' }, this.#budget(this.#host.timeouts.action, options), signal)
      if (!answer.result.ok) return { ok: false, failure: this.#agentFailure(answer.result.failure), ...this.#dialogsNamed() }
      if (answer.result.kind !== 'observeTree') return { ok: false, failure: failure('test_error', 'The page answered a look at the whole page with another kind of answer.') }
      const { observation } = answer.result
      const elements = treeElements(observation)
      if (elements === undefined) return { ok: false, failure: failure('test_error', 'The page answered a look at the whole page whose elements and nodes do not match.') }
      const tree = this.#looks.serveTree(elements, startedOn)
      const refOf = (element: number): ElementRef => ({ sessionId: this.sessionId, observationId: tree.observationId, element })
      const root = nestedTree(this.#host.redactor.redactTree(observation).nodes, refOf)
      if (root === undefined) return { ok: false, failure: failure('test_error', 'The page answered a look at the whole page with no single root.') }
      const page = answer.result.page === undefined ? {} : { page: this.#redactedPage(answer.result.page) }
      return { ok: true, tree: { sessionId: this.sessionId, observationId: tree.observationId, root, nodesTruncated: observation.nodesTruncated, ...page }, ...this.#dialogsNamed() }
    })
  }

  /**
   * Measures the page's layout once, as a layout matcher's look measures it: the viewport, the edge its content can end
   * at, how wide the document is and whether the viewport hides what runs past it sideways, and, for the one element
   * `locator` finds and the one `other` finds, how many each matched, the box of the one measured, what of it shows, and
   * with `words` how much of its words a container cuts off. It takes durable locators, never a reference: a look holds
   * no element to the one a reference names. A locator holding a secret's value is refused before the page is asked.
   */
  observeLayout(request: AgentLayoutRequest = {}, options: CallOptions = {}): Promise<AgentObservedLayout> {
    return this.#inLane<AgentObservedLayout>('look', (problem) => ({ ok: false, failure: problem }), async (signal) => {
      const read = readLayoutRequest(request)
      if (!read.ok) return { ok: false, failure: this.#host.redactor.redactFailure(read.failure) }
      // A copy of each locator, so a caller that changes its own object meanwhile changes nothing here.
      const locator = read.request.locator === undefined ? undefined : structuredClone(read.request.locator)
      const other = read.request.other === undefined ? undefined : structuredClone(read.request.other)
      for (const measured of [locator, other]) {
        const problem = measured === undefined ? undefined : this.#locatorProblem(measured)
        if (problem !== undefined) return { ok: false, failure: this.#host.redactor.redactFailure(problem) }
      }
      const command: BrowserCommand = { kind: 'observeLayout', ...(locator === undefined ? {} : { locator }), ...(other === undefined ? {} : { other }), ...(read.request.words === true ? { words: true as const } : {}) }
      const answer = await this.#call(command, this.#budget(this.#host.timeouts.action, options), signal)
      if (!answer.result.ok) return { ok: false, failure: this.#agentFailure(answer.result.failure), ...this.#dialogsNamed() }
      if (answer.result.kind !== 'observeLayout') return { ok: false, failure: failure('test_error', "The page answered a look at the page's layout with another kind of answer.") }
      const measuredLocators = { ...(locator === undefined ? {} : { locator: this.#shownLocator(locator) }), ...(other === undefined ? {} : { other: this.#shownLocator(other) }) }
      const page = answer.result.page === undefined ? {} : { page: this.#redactedPage(answer.result.page) }
      const layout: AgentLayoutLook = { sessionId: this.sessionId, observationId: this.#looks.serveLayout(), ...measuredLocators, layout: structuredClone(answer.result.observation), ...page }
      return { ok: true, layout, ...this.#dialogsNamed() }
    })
  }

  /**
   * Sends one action. An element is a durable `locator`, or a `ref` from a current look of this session, which is first
   * read again: a reference of another session, of a look this session no longer keeps, from an earlier document, or
   * whose look no longer matches the page is refused, and nothing is sent. On a driver that pins elements the action
   * goes only to the node the look listed; on one that cannot, a reference acts only when its look listed that one
   * element, through the look's own locator, and one of several elements or a place is refused by name. A double click
   * and `setInputFiles` follow the same rules. `clickAt` names no element, so it takes neither a locator nor a
   * reference, and its answer names no recipe. The paths of `setInputFiles` and `chooseFiles` are checked as the runner
   * checks a test's before anything is sent, and one with no file at it is refused, naming it. `chooseFiles` arms the
   * page for a file picker, clicks, and gives the picker that click opens the files, within the action's one budget; one
   * that opens none fails with its click sent. A passed click, click at a point, tap or hover keeps the `point` the
   * driver gives, unchanged.
   */
  act(command: AgentCommand, options: CallOptions = {}): Promise<AgentAction> {
    return this.#inLane<AgentAction>('act', (problem) => ({ result: { ok: false, failure: problem }, input: 'not_sent' }), async (signal) => {
      const read = readCommand(command)
      if (!read.ok) return notSent(this.#host.redactor.redactFailure(read.failure))
      const given = read.files === undefined ? undefined : this.#checkedFiles(read.files)
      if (given !== undefined && !given.ok) return notSent(given.failure)
      const budget = navigationKinds.has(read.command.kind) ? this.#host.timeouts.navigation : this.#host.timeouts.action
      const deadline = new Deadline(this.#budget(budget, options))
      let pageCommand = read.command
      let pin: string | undefined
      if (read.ref !== undefined) {
        const target = await this.#target(read.ref, deadline, signal)
        if (!target.ok) return notSent(target.failure)
        pageCommand = withLocator(read.command, target.locator)
        pin = target.key
      }
      const problem = commandProblem(pageCommand) ?? ('locator' in pageCommand && pageCommand.locator !== undefined ? this.#secretLocatorProblem(pageCommand.locator) : undefined)
      if (problem !== undefined) return notSent(problem)
      const located = 'locator' in pageCommand && pageCommand.locator !== undefined ? { locator: this.#shownLocator(pageCommand.locator) } : {}
      const browserCommand: { ok: true; command: BrowserCommand } | { ok: false; failure: Failure } =
        pageCommand.kind === 'setInputFiles' && given !== undefined ? { ok: true, command: { ...pageCommand, paths: given.paths, mimeTypes: given.mimeTypes } } : await this.#browserCommand(pageCommand, deadline, signal)
      if (!browserCommand.ok) return { ...notSent(browserCommand.failure), ...located }
      if (read.files?.method === 'chooseFiles' && given !== undefined) return this.#chooseFiles({ click: browserCommand.command, pin, records: read.files.records, given, deadline, signal, located })
      const answer = pin === undefined ? await this.#call(browserCommand.command, deadline.commandTimeoutMs, signal) : await this.#callPinned(browserCommand.command, pin, deadline.commandTimeoutMs, signal)
      // A picker nobody waited for is answered by what an agent session can do about one.
      const advised = withPickerAdvice(answer.result, pickerAdvice)
      const result = advised.ok ? this.#redactedResult(advised) : { ok: false as const, failure: this.#agentFailure(advised.failure) }
      return { result, input: answer.input, ...located, ...this.#dialogsNamed() }
    })
  }

  // The paths an action gives a page, checked as the runner checks a test's, before the page sees them: each read against
  // its folder, and refused unless a file is there, naming the path. A driver that gives a page no files refuses first,
  // by name. Nothing is sent either way.
  #checkedFiles({ method, records }: GivenFiles): CheckedFiles | { readonly ok: false; readonly failure: Failure } {
    if (this.#page.files === undefined) return { ok: false, failure: this.#noFiles() }
    const problem = inputFilesProblem(records, method)
    const checked = problem === undefined ? checkedPaths(records, method) : { ok: false as const, failure: problem }
    return checked.ok ? checked : { ok: false, failure: this.#host.redactor.redactFailure(checked.failure) }
  }

  #noFiles(): Failure {
    return { ...failure('unsupported', `The ${this.engine} driver gives this page no files, so Retest sent nothing.`), details: { engine: this.engine, inputSent: false } }
  }

  // Clicks the element and gives the file picker that click opens the files. The page is armed before the click goes, as
  // a test's page.fileChooser() arms it, so that picker comes to this action and is never shown; an arm that caught none
  // in the action's time is let go, so a picker that opens later fails the action it opens during, as any other does. Once
  // the click went, every failure says so, with `details.inputSent` true, and says what became of the files. A picker the
  // arm caught that gets no files is closed within what is left of the action's time, so the page hears `cancel` as from
  // a picker nobody waited for, and the failure says whether it was closed, or why not.
  async #chooseFiles({ click, pin, records, given, deadline, signal, located }: Choosing): Promise<AgentAction> {
    const files = this.#page.files
    if (files === undefined) return { ...notSent(this.#noFiles()), ...located }
    let arm: ChooserArm
    try {
      arm = files.armFileChooser()
    } catch (error) {
      return { ...notSent(failure('session_lost', `The browser call to wait for a file picker failed: ${this.#host.redactor.redact(errorMessage(error))}`)), ...located }
    }
    // The picker the arm caught, if it caught one, which a click that fails after it opened one leaves without files.
    const seen: { chooser: CaughtChooser | undefined } = { chooser: undefined }
    void arm.opened.then(
      (caught) => {
        seen.chooser = caught
      },
      () => undefined,
    )
    const clicked = pin === undefined ? await this.#call(click, deadline.commandTimeoutMs, signal) : await this.#callPinned(click, pin, deadline.commandTimeoutMs, signal)
    // A picker an earlier action opened, which nobody waited for, fails this click before it goes, and says what to do.
    const advised = withPickerAdvice(clicked.result, pickerAdvice)
    if (!advised.ok) {
      arm.release()
      // A picker that opened is a click that reached the page, whatever the click's own answer said of its input.
      const caught = seen.chooser
      if (caught === undefined) return { result: { ok: false, failure: this.#agentFailure(advised.failure) }, input: clicked.input, ...located, ...this.#dialogsNamed() }
      const closed = await this.#closePicker(files, caught.id, deadline, signal)
      const told = afterClick(advised.failure, `The file picker the click opened was given no files. ${closed}`)
      return { result: { ok: false, failure: this.#agentFailure(told) }, input: clicked.input === 'unknown' ? 'unknown' : 'sent', ...located, ...this.#dialogsNamed() }
    }
    const waitMs = Math.max(1, deadline.remainingMs)
    const stopped = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    const opened = await bounded(arm.opened, timerMs(waitMs), stopped)
    if (opened.status !== 'done') {
      arm.release()
      const named = click.kind === 'click' ? describeLocator(click.locator) : describeCommand(click)
      const why =
        opened.status === 'stopped' ? abortReason(signal)
        : opened.status === 'failed' ? thrownFailure(opened.error, 'The browser call to wait for a file picker failed')
        : { ...failure('timeout', `No file picker opened within ${waitMs} ms of the click on ${named}.`), details: { timeoutMs: waitMs } }
      return { result: { ok: false, failure: this.#host.redactor.redactFailure(afterClick(why, 'The click was sent, and no files were given.')) }, input: 'sent', ...located, ...this.#dialogsNamed() }
    }
    const chooser: ResolvedInputFiles = { kind: 'setChooserFiles', chooser: opened.value.id, files: [...records], list: true, paths: given.paths, mimeTypes: given.mimeTypes }
    const handed = await this.#call(chooser, deadline.commandTimeoutMs, signal)
    // The click went whatever became of the files; only an answer that cannot say whether they went leaves that unknown.
    const input = handed.input === 'unknown' ? 'unknown' : 'sent'
    if (handed.result.ok) return { result: this.#redactedResult(handed.result), input, ...located, ...this.#dialogsNamed() }
    const refused = handed.result.failure
    // Only files that never went leave the picker for closing: once they may have, a `cancel` would tell the page wrong.
    if (handed.input === 'not_sent') {
      const closed = await this.#closePicker(files, opened.value.id, deadline, signal)
      const told = afterClick(refused, `The click was sent, and the file picker it opened was given no files. ${closed}`)
      return { result: { ok: false, failure: this.#agentFailure(told) }, input, ...located, ...this.#dialogsNamed() }
    }
    const words = handed.input === 'unknown' ? 'The click was sent, and Retest cannot tell whether the file picker it opened took the files.' : ''
    return { result: { ok: false, failure: this.#agentFailure(afterClick(refused, words)) }, input, ...located, ...this.#dialogsNamed() }
  }

  // Closes the picker `chooser` the action caught and gave no files, within what is left of the action's time, and says
  // what the page heard of it, in the words the action's failure ends with: closed, no way to close it, or why not.
  async #closePicker(files: FilesCapability, chooser: string, deadline: Deadline, signal: AbortSignal): Promise<string> {
    if (files.cancelChooser === undefined) return `The ${this.engine} driver cannot close a picker it caught, so the picker stays as the page opened it, and the page heard no cancel.`
    if (signal.aborted) return 'The session stopped before Retest could close the picker, so the page heard no cancel.'
    const timeoutMs = deadline.remainingMs
    if (timeoutMs === 0) return 'The action had no time left to close the picker, so the page heard no cancel.'
    const notClosed = 'Retest could not close the picker, so the page may not have heard cancel.'
    const stopped = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    const closed = await bounded(files.cancelChooser(chooser, timeoutMs), timerMs(timeoutMs + answerGraceMs), stopped)
    switch (closed.status) {
      case 'done':
        return closed.value.ok ? 'Retest closed the picker, so the page heard cancel.' : `${notClosed} ${closed.value.failure.message}`
      case 'stopped':
        return `${notClosed} The session stopped while Retest closed it.`
      case 'failed':
        return `${notClosed} The browser call to close it failed: ${errorMessage(closed.error)}`
      case 'timed_out':
        return `${notClosed} The browser did not answer within ${timeoutMs} ms.`
    }
  }

  // An answer the page gave, redacted: its page text, and the names of the files an input took, which come from the
  // paths it was given.
  #redactedResult(result: CommandResult): CommandResult {
    const redacted = this.#host.redactor.redactCommandResult(result)
    if (redacted.ok && (redacted.kind === 'setInputFiles' || redacted.kind === 'setChooserFiles')) {
      const named = (files: readonly FileRecord[]): FileRecord[] => files.map((file) => ({ ...file, name: this.#host.redactor.redact(file.name) }))
      return { ...redacted, ...(redacted.files === undefined ? {} : { files: named(redacted.files) }), ...(redacted.kept === undefined ? {} : { kept: named(redacted.kept) }) }
    }
    return redacted
  }

  /**
   * Turns a reference into a durable recipe only when a read proves the recipe finds the referenced element itself,
   * never because it finds an element showing the same text. The recipe keeps no match by its place, in its own steps
   * or its frames'. On a driver that keys elements, one read resolves the look's element at its place and the recipe,
   * and the two must be one node. On a driver that cannot, the recipe must be the look's own locator and that read must
   * find exactly one element; any other recipe is refused by name. For an element of a look at the whole page, the
   * recipe names the frames the element is inside, outermost first, and none for an element of the page's own document:
   * its own steps must find the element alone in the element's own document, and a read through its frames must reach
   * that very element. The reference must be current, as for an action. Sends no input.
   */
  recipe(ref: ElementRef, locator: LocatorRecipe, options: CallOptions = {}): Promise<AgentRecipe> {
    return this.#inLane<AgentRecipe>('look', (problem) => ({ ok: false, failure: problem }), async (signal) => {
      const problem = durableRecipeProblem(locator) ?? this.#secretLocatorProblem(locator)
      if (problem !== undefined) return { ok: false, failure: problem }
      const deadline = new Deadline(this.#budget(this.#host.timeouts.action, options))
      const tree = this.#looks.resolveTree(ref)
      if (tree !== undefined) {
        if (!tree.ok) return tree
        const unproven = await this.#treeRecipe(tree, locator, deadline, signal)
        if (unproven !== undefined) return { ok: false, failure: this.#host.redactor.redactFailure(unproven) }
        return this.#provenRecipe(locator)
      }
      const resolved = this.#looks.resolve(ref)
      if (!resolved.ok) return resolved
      const { look, element } = resolved
      // As for an action, a look whose locator's text has since become a secret's value is not read again.
      const held = this.#secretLocatorProblem(look.locator)
      if (held !== undefined) return { ok: false, failure: held }
      // The reference as it was resolved, so a caller that changes its own object meanwhile changes nothing here.
      const named: ElementRef = { sessionId: this.sessionId, observationId: look.observationId, element }
      const proven = look.keys === undefined ? await this.#oneReadRecipe(named, look, element, locator, deadline, signal) : await this.#keyedRecipe(named, look, element, locator, deadline, signal)
      if (proven !== undefined) return { ok: false, failure: this.#host.redactor.redactFailure(proven) }
      return this.#provenRecipe(locator)
    })
  }

  /**
   * Runs one of the host's required checks against this session's page with the runner's own host check, looking again
   * until it passes or its time, the assertion budget by default, runs out. Its identity is the one the runner gives the
   * same check in a test held to `requirement`, the same in every session and attempt. A check that fails is a result,
   * not a refusal, in the runner's words.
   */
  check(check: HostCheck, requirement: Requirement, options: CallOptions = {}): Promise<AgentChecked> {
    return this.#inLane<AgentChecked>('look', (problem) => ({ ok: false, failure: problem }), async (signal) => {
      const identified = checkIdentity(check, requirement, this.app, this.#host.redactor)
      if (!identified.ok) return { ok: false, failure: this.#host.redactor.redactFailure(identified.failure) }
      const timeoutMs = this.#budget(check.timeoutMs ?? this.#host.timeouts.assertion, options)
      const stopped = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      const redact = (text: string): string => this.#host.redactor.redact(text)
      const browser = this.#browser
      const outcome = await runPageCheck(this.#page, check, { app: this.app, timeoutMs, redact, connected: () => browser.connected, stopped, stopReason: () => (signal.aborted ? abortReason(signal) : undefined) })
      const failed = outcome.failure === undefined ? {} : { failure: this.#host.redactor.redactFailure(outcome.failure) }
      return { ok: true, check: { ...outcome, ...failed, identity: identified.identity, sessionId: this.sessionId, app: this.app, check: recordedCheck(check, redact) } }
    })
  }

  /** Saves the context's cookies and `localStorage`, for the host to restore into another session it opens. */
  saveState(options: CallOptions = {}): Promise<AgentSavedState> {
    return this.#inLane<AgentSavedState>('look', (problem) => ({ ok: false, failure: problem }), async (signal) => {
      const timeoutMs = this.#budget(this.#host.timeouts.setup, options)
      const stopped = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      const captured = await bounded(this.#page.captureState(timeoutMs), timerMs(timeoutMs + answerGraceMs), stopped)
      if (captured.status === 'done') return { ok: true, state: { storage: captured.value, savedFrom: this.sessionId, savedAt: new Date().toISOString(), owner: this.owner, app: this.app } }
      if (captured.status === 'stopped') return { ok: false, failure: abortReason(signal) }
      if (captured.status === 'timed_out') return { ok: false, failure: failure('timeout', `Session ${this.sessionId} did not hand over its sign-in state within ${timeoutMs} ms.`) }
      return { ok: false, failure: this.#host.redactor.redactFailure(thrownFailure(captured.error, `Session ${this.sessionId} could not read its sign-in state`)) }
    })
  }

  /**
   * One frame of the page, exactly as the driver encoded it, taken beside any other call. Sends no input. With no format,
   * quality or width it is the page's PNG, as it always was. With any of them it is encoded as asked, the options read
   * as `frameSource` reads its own: a JPEG unless `format: 'png'`, at `quality` for a JPEG, and no wider than `maxWidth`
   * pixels, the page's proportions kept. Options Retest cannot read are refused before the page is asked, and a driver
   * that cannot encode one frame as asked refuses them by name. `format` says what the bytes are.
   */
  async frame(options: AgentFrameOptions = {}): Promise<AgentFramed> {
    const refusal = this.#refusal()
    if (refusal !== undefined) return { ok: false, failure: this.#host.redactor.redactFailure(refusal) }
    this.#renewLease()
    const { timeoutMs: _timeoutMs, ...encoding } = options
    const asked = frameOptionsProblem(encoding)
    if (!asked.ok) return { ok: false, failure: asked.failure }
    const wanted = asked.options
    const timeoutMs = this.#budget(this.#host.timeouts.action, options)
    const page = this.#page
    let taking: Promise<Uint8Array>
    if (wanted === undefined) taking = page.screenshot(timeoutMs)
    else if (page.takeFrame === undefined) {
      const message = `The ${this.engine} driver takes one frame as a PNG of the page only, so Retest took none in another format, quality or width. Leave the options out on this engine.`
      return { ok: false, failure: { ...failure('unsupported', message), details: { engine: this.engine } } }
    } else taking = page.takeFrame(wanted, timeoutMs)
    // A frame that asks for nothing is the screenshot's PNG; any other is a JPEG unless it asks for a PNG.
    const format = wanted === undefined ? 'png' : (wanted.format ?? 'jpeg')
    const shot = await bounded(taking, timerMs(timeoutMs + answerGraceMs))
    this.#renewLease()
    if (shot.status === 'done') return { ok: true, frame: { bytes: shot.value, format, sessionId: this.sessionId, capturedAt: new Date().toISOString() } }
    if (shot.status === 'failed') return { ok: false, failure: this.#host.redactor.redactFailure(thrownFailure(shot.error, `Session ${this.sessionId} could not capture its page`)) }
    return { ok: false, failure: failure('timeout', `Session ${this.sessionId} did not capture its page within ${timeoutMs} ms.`) }
  }

  /**
   * The driver's own live frame source of this page, for the media process: frames as the driver encoded them, each
   * with this session's identity, encoded as `options` asks where the driver can. A session gives one source at a time,
   * since a page has one screencast: while the one it gave is live, until it stops, its capture ends or its start fails,
   * another is refused by name. Refused by name too on a driver that gives none, and on one that cannot encode as asked.
   * The session stops it as it ends.
   */
  frameSource(options: FrameOptions = {}): AgentFrameSource {
    const refusal = this.#refusal()
    if (refusal !== undefined) return { ok: false, failure: this.#host.redactor.redactFailure(refusal) }
    this.#renewLease()
    const asked = frameOptionsProblem(options)
    if (!asked.ok) return { ok: false, failure: asked.failure }
    if (this.#liveSource !== undefined) {
      const message = `Session ${this.sessionId} gave a frame source that is still live, and a page has one screencast, so Retest gave no other. Stop that source first, or wait for its capture to end.`
      return { ok: false, failure: { ...failure('usage', message), details: { refused: 'frame-source-live' } } }
    }
    const page = this.#page
    if (!hasFrameSource(page)) {
      return { ok: false, failure: { ...failure('unsupported', `The ${this.engine} driver gives no live frame source of a page. Take frames one at a time with frame().`), details: { engine: this.engine } } }
    }
    const encoding = asked.options
    // Only Chrome's driver encodes its frames as asked; another's would take the options and keep its own encoding.
    if (encoding !== undefined && this.engine !== 'chromium') {
      return { ok: false, failure: { ...failure('unsupported', `The ${this.engine} driver's live frames take no format, quality or width, so Retest gave no frame source. Leave the options out on this engine.`), details: { engine: this.engine } } }
    }
    const { owner, sessionId } = this.identity
    const identity: RecordIdentity = { testId: owner.testId, attemptId: owner.attemptId, app: owner.app, sessionId }
    const driven = encoding === undefined ? page.frameSource(identity) : page.frameSource(identity, encoding)
    const availability = driven.availability()
    if (!availability.available) return { ok: false, failure: { ...failure('unsupported', availability.reason), details: { engine: this.engine } } }
    const source: FrameSource = new OneFrameSource(driven, () => {
      if (this.#liveSource === source) this.#liveSource = undefined
    })
    this.#liveSource = source
    this.#sources.add(source)
    return { ok: true, source }
  }

  /**
   * Gives the session's page a new screen, as an action does, with the session to itself: a viewport, a pixel ratio and
   * a mobile layout, read as an open request's `emulation` is, and applied as opening the page applies one, so the next
   * look reads the new viewport. The page keeps the user agent and the touch screen it opened with, and the driver
   * refuses another by name. It sends no input and keeps the document, so a reference from a look taken before is held
   * to the rules every reference is: one whose element the new layout took from its place is refused as `changed`, and
   * one whose element is still there acts as before. Refused by name on a driver that cannot change an open page's
   * screen. A refusal changes nothing; a failure once the request went may have changed the screen, as `AgentScreenSet`
   * says. Its time is the action budget, or a shorter `timeoutMs`.
   *
   * @example await session.setEmulation({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, touch: false, isMobile: true })
   */
  setEmulation(emulation: Emulation, options: CallOptions = {}): Promise<AgentScreenSet> {
    return this.#inLane<AgentScreenSet>('act', (problem) => ({ ok: false, failure: problem }), async (signal) => {
      const problems = emulationProblems(emulation)
      if (problems.length > 0) {
        const message = problems.length === 1 ? `setEmulation: ${problems[0]}.` : `setEmulation has ${problems.length} problems:\n${problems.map((each) => `  ${each}`).join('\n')}`
        return { ok: false, failure: { ...failure('usage', message), details: { inputSent: false } } }
      }
      const page = this.#page
      if (page.setEmulation === undefined) {
        const message = `The ${this.engine} driver cannot change the screen of a page that is open, so Retest sent nothing. Open a session with the screen in emulation.`
        return { ok: false, failure: { ...failure('unsupported', message), details: { engine: this.engine, inputSent: false } } }
      }
      // A copy, so a caller that changes its own object meanwhile changes nothing here.
      const screen = structuredClone(emulation)
      const timeoutMs = this.#budget(this.#host.timeouts.action, options)
      const stopped = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      const set = await bounded(page.setEmulation(screen, timeoutMs), timerMs(timeoutMs + answerGraceMs), stopped)
      if (set.status === 'done') return set.value.ok ? { ok: true } : { ok: false, failure: this.#host.redactor.redactFailure(set.value.failure) }
      // The request may have reached the browser before the session stopped waiting for its answer.
      const unanswered =
        set.status === 'stopped' ? abortReason(signal)
        : set.status === 'failed' ? thrownFailure(set.error, `Session ${this.sessionId} could not hear whether the browser took the new screen`)
        : failure('timeout', `Session ${this.sessionId} heard no answer within ${timeoutMs} ms to the new screen it asked for.`)
      const message = `${unanswered.message} The page may have the new screen or the one it had.`
      return { ok: false, failure: this.#host.redactor.redactFailure({ ...unanswered, message, details: { ...unanswered.details, screen: 'unknown' } }) }
    })
  }

  /**
   * What the page said and asked for that the browser has told of since the last call, or since the session opened: its
   * console messages, the errors it did not catch, and each request it sent with its answer or its failure, in the order
   * the browser told of them, collected from before the page's first document. Nothing ties an entry to the action that
   * caused it, and what an action caused may arrive after the action's answer, so a caller that wants an action's
   * requests reads until they arrive, or reads again later. `scope` says what the driver's collection hears. At most
   * `diagnosticEntryLimit` entries, the newest, and `entriesDropped` says how many older ones were left out. Redacted.
   * Sends nothing to the page, and is taken beside any other call. Refused by name where the driver collects nothing.
   */
  diagnostics(): AgentDiagnosed {
    const refusal = this.#refusal()
    if (refusal !== undefined) return { ok: false, failure: this.#host.redactor.redactFailure(refusal) }
    this.#renewLease()
    const diagnostics = this.#diagnostics
    if (!diagnostics.ok) return { ok: false, failure: this.#host.redactor.redactFailure(diagnostics.failure) }
    const { collection } = diagnostics
    const noConsole = collection.unavailable?.console
    const noNetwork = collection.unavailable?.network
    const redact = (text: string): string => this.#host.redactor.redact(text)
    const unavailable = { ...(noConsole === undefined ? {} : { console: redact(noConsole) }), ...(noNetwork === undefined ? {} : { network: redact(noNetwork) }) }
    const missing = noConsole === undefined && noNetwork === undefined ? {} : { unavailable }
    const scope = structuredClone(collection.scope)
    const covered = scope.reason === undefined ? scope : { ...scope, reason: redact(scope.reason) }
    return { ok: true, diagnostics: { sessionId: this.sessionId, scope: covered, ...diagnostics.log.read(), ...missing } }
  }

  /**
   * The downloads the session's browser context began since the last call, or since the session opened, and each one
   * still on its way, in the order the browser began them: each with the name the browser suggests, the address it came
   * from, and how it stands, in progress with the bytes so far, completed with the file's path and size, or canceled
   * with the browser's reason when it gives one. One still in progress is told again in each read until a read has told
   * how it ended. The browser saves each file in the folder the session was opened with, under the name it gives it;
   * Retest reads none of a file, renames none and removes none. At most `downloadEntryLimit`: past it, those that have
   * ended are left out first, oldest first, and one still on its way only when more than that many are on their way at
   * once; `entriesDropped` says how many were left out. Redacted. Sends nothing to the page, and is taken beside any
   * other call. Refused by name for a session opened without a downloads folder, and where the driver tells of no
   * download.
   */
  downloads(): AgentDownloaded {
    const refusal = this.#refusal()
    if (refusal !== undefined) return { ok: false, failure: this.#host.redactor.redactFailure(refusal) }
    this.#renewLease()
    const downloads = this.#downloads
    if (!downloads.ok) return { ok: false, failure: this.#host.redactor.redactFailure(downloads.failure) }
    return { ok: true, downloads: { sessionId: this.sessionId, ...downloads.log.read() } }
  }

  /**
   * Gives the session a secret of its own, or changes one it was given: its value or source, the only origins it may be
   * typed on, or both. A new one needs both, and its origins are exactly those given: the session's base URL is not
   * among them unless they name it. Only this session may type it, and it ends with the session. The answers of every
   * session of its owner hide its value from the moment it is set, of a look taken before as much as of one after, and
   * go on hiding a value replaced or dropped; no other owner's do. A source's value is hidden from the fill that reads
   * it. Each fill uses what stands when it begins. A name of the host's own secrets is refused, and so is a change Retest
   * cannot make, which then changes nothing. Sends nothing to the page.
   *
   * @example session.setSecret('password', { secret: { value: password }, origins: ['https://app.example.com'] })
   */
  setSecret(name: string, change: AgentSecretChange): AgentSecretSet {
    const refusal = this.#refusal()
    if (refusal !== undefined) return { ok: false, failure: this.#host.redactor.redactFailure(refusal) }
    this.#renewLease()
    try {
      const read = this.#secretChange(name, change)
      if (!read.ok) return read
      this.#filler.hold(name, read.change)
      this.#ownSecrets.add(name)
      return { ok: true }
    } catch (error) {
      return { ok: false, failure: failure('usage', `setSecret(${JSON.stringify(String(name))}) could not read its change: ${this.#host.redactor.redact(errorMessage(error))}`) }
    }
  }

  /**
   * Drops a secret the session was given, so no fill types it again. Its value stays hidden in the answers of its
   * owner's sessions. The host's own secrets stay for the session's life. Sends nothing to the page.
   */
  dropSecret(name: string): AgentSecretSet {
    const refusal = this.#refusal()
    if (refusal !== undefined) return { ok: false, failure: this.#host.redactor.redactFailure(refusal) }
    this.#renewLease()
    if (this.#ownSecrets.has(name)) {
      this.#filler.drop(name)
      this.#ownSecrets.delete(name)
      return { ok: true }
    }
    const why = this.#hostSecretNames.has(name) ? "is one of the host's secrets, which stay for the session's life" : 'is no secret the session was given'
    return { ok: false, failure: { ...failure('usage', `dropSecret(${JSON.stringify(name)}): ${JSON.stringify(name)} ${why}.`), details: { refused: 'not-own-secret' } } }
  }

  // A change to one of the session's own secrets, read whole before anything changes: its value or source as the filler
  // keeps it, and its origins as origins, or why it cannot be made. Read as JSON would come, whatever its type says. No
  // problem quotes a value.
  #secretChange(name: string, change: AgentSecretChange): { readonly ok: true; readonly change: { readonly secret?: ResolvedSecret; readonly origins?: readonly string[] } } | { readonly ok: false; readonly failure: Failure } {
    const refused = (problem: string, refusedAs: string): { readonly ok: false; readonly failure: Failure } => ({ ok: false, failure: { ...failure('usage', problem), details: { refused: refusedAs } } })
    if (typeof name !== 'string' || !isName(name)) return refused(`setSecret: a secret's name is letters, digits, "_" and "-", starting with a letter, received ${describeValue(name)}.`, 'secret-name')
    const named = `setSecret(${JSON.stringify(name)})`
    if (this.#hostSecretNames.has(name)) return refused(`${named}: the host holds a secret by that name from its start, so give this one another name.`, 'host-secret')
    if (!isPlainObject(change)) return refused(`${named}: expected { secret?, origins? }, received ${change === null ? 'null' : typeof change}.`, 'secret-change')
    const problems: string[] = []
    for (const [key, value] of Object.entries(change)) if (key !== 'secret' && key !== 'origins' && value !== undefined) problems.push(`${key}: unknown key`)
    const { secret, origins } = change
    const held = this.#ownSecrets.has(name)
    if (secret === undefined && origins === undefined) problems.push('give the secret, its origins, or both')
    else if (!held && (secret === undefined || origins === undefined)) problems.push(`the session holds no secret ${JSON.stringify(name)} yet, so give both its value or source and its origins`)
    const read = secret === undefined ? undefined : readSecret(name, secret)
    if (read?.ok === false) problems.push(`secret: ${read.problem}`)
    const kept = origins === undefined ? undefined : readOrigins(origins)
    if (origins !== undefined && kept === undefined) problems.push('origins: expected one or more http or https origins; to let it be typed nowhere, drop it with dropSecret')
    if (problems.length > 0) return refused(problems.length === 1 ? `${named}: ${problems[0]}.` : `${named} has ${problems.length} problems:\n${problems.map((each) => `  ${each}`).join('\n')}`, 'secret-change')
    const given = read?.ok === true ? { secret: read.secret } : {}
    return { ok: true, change: { ...given, ...(kept === undefined ? {} : { origins: kept }) } }
  }

  /** Ends the session: stops what runs, closes the context and gives the lease back. A second call waits for the first. */
  end(): Promise<AgentEnded> {
    return this.#finish({ kind: 'ended' })
  }

  /** Ends the session because its host stopped, with the host's reason. */
  stop(reason: Failure): Promise<AgentEnded> {
    return this.#finish({ kind: 'stopped', reason })
  }

  // Runs a call in its lane: refused when the session is not open, or when it would overlap what its lane may not.
  async #inLane<Answer>(lane: Lane, refuse: (problem: Failure) => Answer, work: (signal: AbortSignal) => Promise<Answer>): Promise<Answer> {
    const refusal = this.#refusal() ?? this.#overlap(lane)
    if (refusal !== undefined) return refuse(this.#host.redactor.redactFailure(refusal))
    const running: Running = { lane, stop: new AbortController(), done: Promise.withResolvers() }
    this.#running.add(running)
    this.#renewLease()
    try {
      return await work(running.stop.signal)
    } finally {
      this.#running.delete(running)
      running.done.resolve()
      // The caller is silent from the answer on, not from the moment it asked.
      this.#renewLease()
    }
  }

  #renewLease(): void {
    if (this.#state !== 'open') return
    clearTimeout(this.#leaseTimer)
    this.#leaseTimer = setTimeout(() => this.#leaseRanOut(), timerMs(this.#leaseMs))
  }

  // A call still running is a caller waiting for its answer, so the lease runs on from that answer.
  #leaseRanOut(): void {
    if (this.#running.size > 0) {
      this.#renewLease()
      return
    }
    const reason = failure('timeout', `Session ${this.sessionId} heard nothing from its caller for its whole ${this.#leaseMs} ms lease, so Retest ended it.`)
    void this.#finish({ kind: 'caller_silent', reason: { ...reason, details: { leaseMs: this.#leaseMs } } })
  }

  #refusal(): Failure | undefined {
    if (this.#state === 'open') return undefined
    const reason = this.#ending?.reason
    const said = reason === undefined ? '' : ` ${reason.message}`
    const kind = this.#ending?.kind
    const failureClass = kind === 'lost' ? 'session_lost' : kind === 'held_too_long' || kind === 'caller_silent' ? 'timeout' : kind === 'stopped' ? (reason?.class ?? 'interrupted') : 'usage'
    return { ...failure(failureClass, `Session ${this.sessionId} has ended, so Retest sent nothing to its page.${said}`), details: { sessionId: this.sessionId, ended: kind ?? 'ended' } }
  }

  // An action needs the session to itself; a look needs no action running.
  #overlap(lane: Lane): Failure | undefined {
    const busy = [...this.#running].find((running) => lane === 'act' || running.lane === 'act')
    if (busy === undefined) return undefined
    const asked = lane === 'act' ? 'an action' : 'a look'
    const running = busy.lane === 'act' ? 'an action' : 'a look'
    return failure('concurrent_commands', `Session ${this.sessionId} was asked for ${asked} while ${running} was still running there, so Retest sent nothing. A session takes one action at a time, and no look while an action runs.`)
  }

  #budget(budget: number, options: CallOptions): number {
    const own = options.timeoutMs !== undefined && Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0 ? [options.timeoutMs] : []
    return Math.max(1, smallestBudget(budget, ...own, this.#hold.remainingMs))
  }

  // Where a reference's action goes. The reference is resolved against its look, then the look's locator is read again
  // on the same document. On a driver that keys elements, the node the look listed must still be at its place, and the
  // action is pinned to it. On one that cannot, the page must still list what the look saw, and the look must have
  // listed that one element through a locator that keeps no place, so the driver's strict match refuses rather than
  // acts on another element should the page change before the input goes.
  async #target(asked: ElementRef, deadline: Deadline, signal: AbortSignal): Promise<{ ok: true; locator: LocatorRecipe; key?: string } | { ok: false; failure: Failure }> {
    const tree = this.#looks.resolveTree(asked)
    if (tree !== undefined) return tree.ok ? this.#treeTarget(tree.tree, tree.element, deadline, signal) : tree
    const resolved = this.#looks.resolve(asked)
    if (!resolved.ok) return resolved
    const { look, element } = resolved
    // A look taken before its locator's text became a secret's value would read it again on the page; it is refused.
    const held = this.#secretLocatorProblem(look.locator)
    if (held !== undefined) return { ok: false, failure: held }
    // The reference as it was resolved, so a caller that changes its own object meanwhile changes nothing here.
    const ref: ElementRef = { sessionId: this.sessionId, observationId: look.observationId, element }
    const key = look.keys?.[element]
    if (key !== undefined) {
      const read = await this.#readKeyed([look.locator], deadline.commandTimeoutMs, signal)
      if (!read.ok) return read
      if (this.#looks.generation !== look.generation) return { ok: false, failure: newDocument(ref) }
      const [fresh] = read.reads
      if (fresh === undefined) return { ok: false, failure: failure('test_error', 'The page answered a read of a locator with no read.') }
      if (fresh.keys[element] === key) return { ok: true, locator: elementRecipe(look.locator, element), key }
      // A list that changed says how; one that shows the same in another order can only say the element moved.
      return { ok: false, failure: sameMatches(look.observation, fresh.observation) ? this.#moved(ref, look, element) : this.#changed(ref, look, fresh.observation) }
    }
    const fresh = await this.#freshLook(ref, look, deadline, signal)
    if (!fresh.ok) return fresh
    if (look.observation.count !== 1 || keepsPlace(look.locator)) return { ok: false, failure: this.#unpinned(ref, look) }
    return { ok: true, locator: look.locator }
  }

  // Reads a look's locator again on a driver without keys: the page must be on the look's document and still list the
  // same matches, with the same text and visibility, in the same order. Returns what it read.
  async #freshLook(ref: ElementRef, look: ServedLook, deadline: Deadline, signal: AbortSignal): Promise<{ ok: true; observation: Observation } | { ok: false; failure: Failure }> {
    const answer = await this.#call({ kind: 'observe', locator: look.locator }, deadline.commandTimeoutMs, signal)
    if (!answer.result.ok) return { ok: false, failure: this.#agentFailure(answer.result.failure) }
    if (answer.result.kind !== 'observe') return { ok: false, failure: failure('test_error', 'The page answered a look with another kind of answer.') }
    if (this.#looks.generation !== look.generation) return { ok: false, failure: newDocument(ref) }
    if (!sameMatches(look.observation, answer.result.observation)) return { ok: false, failure: this.#changed(ref, look, answer.result.observation) }
    return { ok: true, observation: answer.result.observation }
  }

  #changed(ref: ElementRef, look: ServedLook, now: Observation): Failure {
    const message = `${describeElementRef(ref)} is stale: what ${look.observationId} saw of ${describeLocator(look.locator)} has changed (${changedMatches(look.observation, now)}). Look again.`
    return { ...failure('usage', this.#host.redactor.redact(message)), details: { refused: 'changed', ref: `${ref.observationId}.e${ref.element}`, sessionId: ref.sessionId } }
  }

  // A recipe on a driver without keys: the look is read again, as for an action, and that one read must prove it.
  async #oneReadRecipe(ref: ElementRef, look: ServedLook, element: number, locator: LocatorRecipe, deadline: Deadline, signal: AbortSignal): Promise<Failure | undefined> {
    const fresh = await this.#freshLook(ref, look, deadline, signal)
    if (!fresh.ok) return fresh.failure
    return oneReadRecipeProblem({ look, element, fresh: fresh.observation, locator, engine: this.engine })
  }

  // A recipe on a driver that keys elements: the look's locator and the recipe are read at once, and both must name the
  // node the look listed at the reference's place.
  async #keyedRecipe(ref: ElementRef, look: ServedLook, element: number, locator: LocatorRecipe, deadline: Deadline, signal: AbortSignal): Promise<Failure | undefined> {
    const read = await this.#readKeyed([look.locator, locator], deadline.commandTimeoutMs, signal)
    if (!read.ok) return read.failure
    if (this.#looks.generation !== look.generation) return newDocument(ref)
    const [lookRead, recipeRead] = read.reads
    if (lookRead === undefined || recipeRead === undefined) return failure('test_error', 'The page answered a read of two locators with fewer reads.')
    return keyedRecipeProblem({ look, element, lookRead, recipeRead, locator })
  }

  #moved(ref: ElementRef, look: ServedLook, element: number): Failure {
    const message = `${describeElementRef(ref)} is stale: the element ${look.observationId} listed at place ${element} of ${describeLocator(look.locator)} is no longer there. Look again.`
    return { ...failure('usage', this.#host.redactor.redact(message)), details: { refused: 'changed', ref: `${ref.observationId}.e${ref.element}`, sessionId: ref.sessionId } }
  }

  #unpinned(ref: ElementRef, look: ServedLook): Failure {
    const named = describeElementRef(ref)
    const locator = describeLocator(look.locator)
    const why = keepsPlace(look.locator)
      ? `${look.observationId} keeps a match of ${locator} by its place, and the ${this.engine} driver cannot hold one element from a look to an action, so another element could take that place before the input goes`
      : `${named} is one of ${look.observation.count} elements ${look.observationId} lists of ${locator}, and the ${this.engine} driver cannot hold one element from a look to an action, so the page could put another of them in its place before the input goes`
    const message = `${why}. Retest sent nothing. Look with a locator that finds only that element, with no first(), last() or nth(), or act with a durable locator.`
    return { ...failure('usage', this.#host.redactor.redact(message)), details: { refused: 'unpinned', ref: `${ref.observationId}.e${ref.element}`, sessionId: ref.sessionId, engine: this.engine } }
  }

  // Where a reference of a look at the whole page acts: the very element the look listed, which the page finds again in
  // the very documents the look read, and pins the action to. Its role and name, or else every element, only make the
  // recipe the pinned action goes through: the first whose matches list the element, at its place among them, inside the
  // frames on its way.
  async #treeTarget(tree: ServedTree, element: number, deadline: Deadline, signal: AbortSignal): Promise<{ ok: true; locator: LocatorRecipe; key: string } | { ok: false; failure: Failure }> {
    const ref: ElementRef = { sessionId: this.sessionId, observationId: tree.observationId, element }
    const listed = tree.elements[element]
    if (listed === undefined) return { ok: false, failure: failure('test_error', `${describeElementRef(ref)} names no element its look kept.`) }
    for (const recipe of this.#treeRecipes(listed)) {
      const placed = await this.#placeTreeNode(listed.node, [recipe], deadline, signal)
      if (!placed.ok) return placed
      if (this.#looks.generation !== tree.generation) return { ok: false, failure: newDocument(ref) }
      if (!placed.found) return { ok: false, failure: this.#treeGone(ref, placed.gone) }
      const place = placed.places[0]?.place ?? -1
      if (place < 0) continue
      const frame = placed.frame.length === 0 ? {} : { frame: [...placed.frame] }
      return { ok: true, locator: { ...recipe, pick: place, ...frame }, key: placed.key }
    }
    const message = `${describeElementRef(ref)} is an element no locator finds, as one inside a closed shadow root is, so Retest cannot hold an action to it. Retest sent nothing.`
    return { ok: false, failure: { ...failure('usage', message), details: { refused: 'unlocated', ref: `${ref.observationId}.e${ref.element}`, sessionId: ref.sessionId } } }
  }

  // The recipes an action on an element of a look at the whole page may go through, most telling first: its role and its
  // name, as Chrome computed them, when a role locator finds it by that role, then every element. A name that is empty,
  // that the look cut short or withheld, or that holds a secret's value is left out, since the recipe goes to the page.
  #treeRecipes({ role, name }: TreeElement): LocatorRecipe[] {
    const everyElement: LocatorRecipe = { by: 'css', selector: '*' }
    if (!isAriaRole(role)) return [everyElement]
    const named = name === undefined || name.trim() === '' || this.#host.redactor.holdsValue(name, true) ? {} : { name }
    return [{ by: 'role', role, ...named }, everyElement]
  }

  // A recipe for a reference of a look at the whole page. The read that finds the node again reads the recipe's own
  // steps in the node's own document, and they must find that node alone. The recipe names as many frames as the node is
  // inside, none for a node of the page's own document. For a node inside frames, a keyed read of the whole recipe then
  // goes through the recipe's frames, each of which must find one frame's element, and must list that very node alone: a
  // key names one node of one document, so only the frames the node is in reach it. A read that finds another lets the
  // node be found once more, so a frame that opened another document meanwhile is refused as that.
  async #treeRecipe({ tree, element }: { readonly tree: ServedTree; readonly element: number }, locator: LocatorRecipe, deadline: Deadline, signal: AbortSignal): Promise<Failure | undefined> {
    const ref: ElementRef = { sessionId: this.sessionId, observationId: tree.observationId, element }
    const listed = tree.elements[element]
    if (listed === undefined) return failure('test_error', `${describeElementRef(ref)} names no element its look kept.`)
    const { frame: _frames, ...own } = locator
    const placed = await this.#placeTreeNode(listed.node, [own], deadline, signal)
    if (!placed.ok) return placed.failure
    if (this.#looks.generation !== tree.generation) return newDocument(ref)
    if (!placed.found) return this.#treeGone(ref, placed.gone)
    const named = locator.frame?.length ?? 0
    if (named !== placed.frame.length) return otherFramesProblem({ observationId: tree.observationId, element, inside: placed.frame.length, locator })
    const [place] = placed.places
    if (place === undefined) return failure('test_error', 'The page answered a read of a recipe with no place.')
    const ownProblem = treeRecipeProblem({ observationId: tree.observationId, element, place, locator })
    if (ownProblem !== undefined || named === 0) return ownProblem
    const read = await this.#readKeyed([locator], deadline.commandTimeoutMs, signal)
    if (!read.ok) return read.failure
    if (this.#looks.generation !== tree.generation) return newDocument(ref)
    const [recipeRead] = read.reads
    if (recipeRead === undefined) return failure('test_error', 'The page answered a read of a locator with no read.')
    const framedProblem = framedRecipeProblem({ observationId: tree.observationId, element, key: placed.key, read: recipeRead, locator })
    if (framedProblem === undefined) return undefined
    const again = await this.#placeTreeNode(listed.node, [own], deadline, signal)
    if (again.ok && !again.found) return this.#treeGone(ref, again.gone)
    return framedProblem
  }

  // A reference whose element is no longer there, or whose document, the page's or a frame's, is no longer the one its
  // look read, which another element could share an id with.
  #treeGone(ref: ElementRef, gone: 'document' | 'element'): Failure {
    const named = { ref: `${ref.observationId}.e${ref.element}`, sessionId: ref.sessionId }
    if (gone === 'document') {
      const message = `${describeElementRef(ref)} is stale: the frame it is in, or the page, opened another document since ${ref.observationId} was taken. Look again.`
      return { ...failure('usage', message), details: { refused: 'new-document', ...named } }
    }
    const message = `${describeElementRef(ref)} is stale: the element ${ref.observationId} listed is no longer on the page. Look again.`
    return { ...failure('usage', message), details: { refused: 'changed', ...named } }
  }

  // The driver's call that finds a node of a look at the whole page again, with a throw read as a lost page.
  async #placeTreeNode(node: string, locators: readonly LocatorRecipe[], deadline: Deadline, signal: AbortSignal): Promise<NodePlacing> {
    const trees = this.#trees
    if (trees === undefined) return { ok: false, failure: wholePageUnread(this.engine) }
    try {
      const placing = await trees.placeTreeNode(node, locators, deadline.commandTimeoutMs, signal)
      return placing.ok ? placing : { ok: false, failure: this.#host.redactor.redactFailure(placing.failure) }
    } catch (error) {
      return { ok: false, failure: failure('session_lost', `The browser call to find an element of a look at the whole page again failed: ${errorMessage(error)}`) }
    }
  }

  // One locator read: through the driver's keyed read where it has one, so the look keeps its elements' keys.
  async #readOne(locator: LocatorRecipe, timeoutMs: number, signal: AbortSignal): Promise<{ ok: true; observation: Observation; keys?: readonly string[]; page?: PageFacts } | { ok: false; failure: Failure }> {
    if (this.#identity !== undefined) {
      const read = await this.#readKeyed([locator], timeoutMs, signal)
      if (!read.ok) return read
      const [only] = read.reads
      if (only === undefined) return { ok: false, failure: failure('test_error', 'The page answered a read of a locator with no read.') }
      return { ok: true, observation: only.observation, keys: only.keys, ...(read.page === undefined ? {} : { page: read.page }) }
    }
    const answer = await this.#call({ kind: 'observe', locator }, timeoutMs, signal)
    if (!answer.result.ok) return { ok: false, failure: this.#agentFailure(answer.result.failure) }
    if (answer.result.kind !== 'observe') return { ok: false, failure: failure('test_error', 'The page answered a look with another kind of answer.') }
    // A driver without a keyed read cannot be asked to withhold a password field's value, so no field's value is given.
    const observation = { ...answer.result.observation, value: null }
    return { ok: true, observation, ...(answer.result.page === undefined ? {} : { page: answer.result.page }) }
  }

  // The driver's keyed read, with a throw read as a lost page and an answer that does not key every element it lists
  // refused, since a key missing is an element no one could tell from another.
  async #readKeyed(locators: readonly LocatorRecipe[], timeoutMs: number, signal: AbortSignal): Promise<{ ok: true; reads: readonly KeyedRead[]; page?: PageFacts } | { ok: false; failure: Failure }> {
    const identity = this.#identity
    if (identity === undefined) return { ok: false, failure: failure('unsupported', `The ${this.engine} driver gives no keys for elements.`) }
    try {
      // A look never gives what a password field holds, as the page reads its kind then: the agent's own keys could
      // change the value in it, and a changed value is no longer one the redactor knows whole.
      const reading = await identity.readElements(locators, timeoutMs, signal, 'withheld')
      if (!reading.ok) return { ok: false, failure: this.#host.redactor.redactFailure(reading.failure) }
      const whole = reading.reads.length === locators.length && reading.reads.every((read) => read.keys.length === read.observation.items.length)
      if (!whole) return { ok: false, failure: failure('test_error', 'The page answered a keyed read without a key for every element it listed.') }
      return { ok: true, reads: reading.reads, ...(reading.page === undefined ? {} : { page: reading.page }) }
    } catch (error) {
      return { ok: false, failure: failure('session_lost', `The browser call for a keyed read failed: ${errorMessage(error)}`) }
    }
  }

  // A fill of a secret is checked against the page's origin and read only then, through the host's secrets.
  async #browserCommand(command: PageCommand, deadline: Deadline, signal: AbortSignal): Promise<{ ok: true; command: BrowserCommand } | { ok: false; failure: Failure }> {
    if (command.kind === 'swipe' || command.kind === 'nativeKeyboard' || command.kind === 'nativeAlert' || command.kind === 'tap' || command.kind === 'observe' || command.kind === 'observePage' || command.kind === 'observeTree') {
      return { ok: false, failure: failure('unsupported', `An agent session does not send ${describeCommand(command)}.`) }
    }
    // Files reach a page only through the paths `act` checked, which it gives the page itself.
    if (command.kind === 'setInputFiles' || command.kind === 'setChooserFiles') return { ok: false, failure: failure('test_error', `Retest sent ${describeCommand(command)} without the paths it checks first.`) }
    // An agent's action is pinned to the one element it read, and a drag acts on two.
    if (command.kind === 'dragTo') return { ok: false, failure: failure('unsupported', `An agent session does not send ${describeCommand(command)}.`) }
    // An agent session holds the page it opened for its whole lease, so it never closes it.
    if (command.kind === 'close') return { ok: false, failure: failure('unsupported', `An agent session does not send ${describeCommand(command)}: its page stays open for its lease.`) }
    // A screenshot comparison's picture belongs to a test's check, which keeps its baseline; an agent session keeps none.
    if (command.kind === 'observeScreenshot') return { ok: false, failure: failure('unsupported', `An agent session does not send ${describeCommand(command)}.`) }
    // An agent session holds no inbox, so it has no message whose code or link a command could name.
    if (command.kind === 'goto') return typeof command.url === 'string' ? { ok: true, command: { kind: 'goto', url: command.url } } : { ok: false, failure: failure('unsupported', 'An agent session holds no inbox, so Retest opened no link from one.') }
    if (command.kind !== 'fill') return { ok: true, command }
    const { locator, value } = command
    if (typeof value === 'string') return { ok: true, command: { kind: 'fill', locator, value } }
    if (!('secret' in value)) return { ok: false, failure: failure('unsupported', 'An agent session holds no inbox, so Retest typed no code from one.') }
    const name = value.secret
    const own = this.#ownSecrets.has(name)
    if (!own && !this.#typesHostSecret(name)) return { ok: false, failure: this.#untypable(name) }
    // A secret the session was given has exactly its own origins. One of the host's from its start may also be typed on
    // the session's base URL, as it always could.
    const appOrigins = own || this.#baseUrl === undefined ? [] : [originOf(this.#baseUrl)].filter((origin): origin is string => origin !== undefined)
    const resolved = await this.#filler.resolve({ kind: 'fill', locator, value: { secret: name } }, { pageUrl: this.#page.url, appOrigins, timeoutMs: deadline.commandTimeoutMs, signal })
    if (!resolved.ok) return { ok: false, failure: this.#host.redactor.redactFailure(resolved.failure) }
    // An agent session types a secret only into a password field, which the page checks as it types: a frame of it
    // would otherwise show the value, as a search box shows what is typed into it.
    return { ok: true, command: { ...resolved.command, passwordOnly: true } }
  }

  #typesHostSecret(name: string): boolean {
    return this.#hostSecretNames.has(name) && (this.#allowed === undefined || this.#allowed.has(name))
  }

  // Why the session cannot type a secret, naming only what it may know: the host's secrets from its start, which its
  // open named, and its own. Another session's secret is, to this one, a secret it does not hold.
  #untypable(name: string): Failure {
    const allowed = this.#allowed
    if (allowed !== undefined && this.#hostSecretNames.has(name)) {
      const named = allowed.size === 0 ? 'no secret' : `only ${[...allowed].map((each) => JSON.stringify(each)).join(', ')}`
      return { ...failure('usage', `Session ${this.sessionId} may type ${named}, so Retest did not type secret(${JSON.stringify(name)}) and read nothing.`), details: { refused: 'secret-not-allowed' } }
    }
    if (this.#hostSecretNames.size === 0 && this.#ownSecrets.size === 0) {
      return { ...failure('usage', `secret(${JSON.stringify(name)}) needs a host that holds secrets. This agent host holds none. Give the session one with setSecret.`), details: { refused: 'unknown-secret' } }
    }
    return { ...failure('usage', `Session ${this.sessionId} holds no secret ${JSON.stringify(name)}, so Retest typed nothing. Give the session one with setSecret.`), details: { refused: 'unknown-secret' } }
  }

  // The driver's call, with how far its input got where the driver says, and a throw read as the page's answer.
  async #call(command: BrowserCommand, timeoutMs: number, signal: AbortSignal): Promise<DispatchedCommand> {
    const page = this.#page
    this.#tokens += 1
    const token = this.#tokens
    this.#onPage = describeCommand(command)
    try {
      if (hasDispatch(page)) return await page.dispatch(command, timeoutMs, signal, token)
      const result = await page.execute(command, timeoutMs, signal, token)
      return { result, input: inputOf(command, result) }
    } catch (error) {
      const looking = isLook(command)
      const message = `The browser call for ${describeCommand(command)} failed: ${errorMessage(error)}`
      return { result: { ok: false, failure: failure(looking ? 'session_lost' : 'outcome_unknown', message) }, input: looking ? 'not_sent' : 'unknown' }
    } finally {
      this.#onPage = undefined
    }
  }

  // A failure the page gave, redacted, with a dialog Retest answered meanwhile named in words for an agent, which can
  // wrap nothing in page.dialog(): the dialog's text is redacted before it is quoted.
  #agentFailure(problem: Failure): Failure {
    return this.#host.redactor.redactFailure(withDialogWords(problem, (text) => this.#host.redactor.redact(text), 'agent'))
  }

  // A dialog the page showed is kept for the session's record, and one that showed between calls waits to be named in
  // the next answer; one that showed during an action is named in that action's own failure.
  #heardDialog(dialog: UnwaitedDialog): void {
    const heard: HeardDialog = { dialog, command: dialog.during ? this.#onPage : undefined }
    this.#answeredDialogs.push(heard)
    if (!dialog.during) this.#dialogsSince.push(heard)
  }

  // The dialogs not named in an answer yet, for the answer being given, and none from then on.
  #dialogsNamed(): { dialogs?: readonly AgentDialog[] } {
    const named = this.#dialogsSince
    this.#dialogsSince = []
    return named.length === 0 ? {} : { dialogs: named.map((heard) => this.#toldDialog(heard)) }
  }

  // The driver's pinned call, with a throw read as the page's answer as for any other call.
  async #callPinned(command: BrowserCommand, key: string, timeoutMs: number, signal: AbortSignal): Promise<DispatchedCommand> {
    const identity = this.#identity
    if (identity === undefined) return { result: { ok: false, failure: failure('unsupported', `The ${this.engine} driver cannot pin an element.`) }, input: 'not_sent' }
    this.#tokens += 1
    this.#onPage = describeCommand(command)
    try {
      return await identity.dispatchTo(command, key, timeoutMs, signal, this.#tokens)
    } catch (error) {
      return { result: { ok: false, failure: failure('outcome_unknown', `The browser call for ${describeCommand(command)} failed: ${errorMessage(error)}`) }, input: 'unknown' }
    } finally {
      this.#onPage = undefined
    }
  }

  #locatorProblem(locator: LocatorRecipe): Failure | undefined {
    return locatorProblem(locator) ?? this.#secretLocatorProblem(locator)
  }

  // A locator holding a whole value of a secret its owner's sessions may type could find where a page shows it, so it
  // never reaches the page; one holding another owner's is a locator like any other, so no refusal tells this session
  // what another owner holds. A CSS selector that tests the value attribute is refused too:
  // a page can keep that attribute in step with what a field holds, and the count of its matches would then spell out,
  // one guess at a time, a secret typed into a password field.
  #secretLocatorProblem(locator: LocatorRecipe): Failure | undefined {
    if (everyStep(locator).some((step) => step.by === 'css' && testsValue(step.selector))) {
      return { ...failure('usage', "Retest did not send this to the page: a CSS selector of the locator tests a field's value attribute, which a page can keep equal to what the field holds. Find the element by its role, label, test id or text."), details: { refused: 'value-selector' } }
    }
    const held = matchedTexts(locator).find((matched) => this.#host.redactor.holdsValue(matched.text, matched.exact))
    if (held === undefined) return undefined
    return failure('usage', `Retest did not send this to the page: the locator's ${held.named} holds the value of a secret. Find the element by its test id, or by text that holds no secret.`)
  }

  // A locator as an answer gives it back, redacted with the values its owner's sessions may type.
  #shownLocator(locator: LocatorRecipe): LocatorRecipe {
    return this.#host.redactor.redactFields(locatorRecipeSchema, structuredClone(locator))
  }

  #provenRecipe(locator: LocatorRecipe): AgentRecipe {
    return { ok: true, locator: this.#shownLocator(locator), described: this.#host.redactor.redact(describeLocator(locator)) }
  }

  // A dialog in the words an answer gives it, redacted with every value known when the answer is made.
  #toldDialog({ dialog, command }: HeardDialog): AgentDialog {
    const redact = (text: string): string => this.#host.redactor.redact(text)
    const message = redact(dialog.message)
    const parts = { type: dialog.type, text: message, answered: dialog.answered, popup: dialog.popup === true, reader: 'agent' as const }
    const words = unwaitedDialogMessage(dialog.during ? { ...parts, command: redact(command ?? 'act on the page') } : parts)
    return { type: dialog.type, message, answered: dialog.answered, words }
  }

  #redactedPage(page: PageFacts): PageFacts {
    const url = this.#host.redactor.redact(page.url)
    const title = page.title === undefined ? undefined : this.#host.redactor.redactTitle(page.title)
    return title === undefined ? { url } : { url, title }
  }

  async #finish(ending: { kind: AgentEnding['kind']; reason?: Failure }): Promise<AgentEnded> {
    if (this.#ending !== undefined) return this.#ended.promise
    this.#ending = ending
    this.#state = 'ending'
    clearTimeout(this.#holdTimer)
    clearTimeout(this.#leaseTimer)
    const reason = ending.reason ?? failure('interrupted', `Session ${this.sessionId} ended.`)
    for (const running of this.#running) running.stop.abort(reason)
    const { cleanup } = this.#host.timeouts
    const problems: string[] = []
    const stats = await bounded(Promise.all([...this.#sources].map((source) => source.stop(answerGraceMs))), timerMs(answerGraceMs * 2))
    if (stats.status !== 'done') problems.push(`A frame source of session ${this.sessionId} did not stop within ${answerGraceMs} ms.`)
    const diagnostics = this.#diagnostics
    try {
      if (diagnostics.ok) diagnostics.collection.stop()
    } catch (error) {
      problems.push(`Collecting what the page of session ${this.sessionId} says did not stop: ${errorMessage(error)}`)
    }
    const downloads = this.#downloads
    try {
      if (downloads.ok) downloads.stop()
    } catch (error) {
      problems.push(`Hearing of the downloads of session ${this.sessionId} did not stop: ${errorMessage(error)}`)
    }
    await bounded(Promise.all([...this.#running].map((running) => running.done.promise)), answerGraceMs)
    for (const stop of this.#listeners) stop()
    const lost = ending.kind === 'lost' || !this.#browser.connected
    const disposed = lost ? undefined : await bounded(this.#page.dispose(cleanup), timerMs(cleanup + answerGraceMs))
    const closed = lost || disposed?.status === 'done'
    if (!closed) {
      const why = disposed?.status === 'failed' ? `failed: ${errorMessage(disposed.error)}` : `did not finish within the ${cleanup} ms cleanup budget`
      problems.push(`Closing the browser context of session ${this.sessionId} ${why}, so its session stays counted until its browser closes.`)
    }
    let returned = true
    await this.#lease.release({
      whenFree: () => undefined,
      giveBackSessions: (sessions: SessionLease) => {
        if (closed) {
          sessions.release()
          return true
        }
        returned = false
        void this.#host.browserGone(this.#browser).then(() => sessions.release())
        return false
      },
      ending: false,
    })
    this.#state = 'ended'
    this.#host.forget(this)
    const record: AgentEnding = { kind: ending.kind, ...(ending.reason === undefined ? {} : { reason: this.#host.redactor.redactFailure(ending.reason) }), sessions: returned ? 'returned' : 'held_until_browser_closed' }
    const answer: AgentEnded = problems.length === 0 ? { ok: true, ending: record } : { ok: false, ending: record, failure: failure('cleanup_failed', this.#host.redactor.redact(problems.join(' '))) }
    this.#ended.resolve(answer)
    return answer
  }
}

/**
 * Reads an action as an agent sent it, from JSON as much as from code: one of the commands a test's page takes, with a
 * durable `locator` or a look's `ref` where it acts on an element, never both. The rest is read against the page
 * command schema, so an action an agent sends is a command a test could send. `click` takes `clickCount: 2` for a
 * double click. `clickAt` takes a point, `x` and `y`, and neither a locator nor a reference, each refused by name.
 * `setInputFiles` and `chooseFiles` take `files`, a list of absolute paths, which come back in `files`, each path beside
 * its own folder: `setInputFiles` as the test's command of that name, and `chooseFiles` as the click that opens the
 * picker, which clicks once.
 *
 * @example readCommand({ kind: 'click', ref: { sessionId: 'a:b', observationId: 'o1', element: 0 } }).ok // true
 * @example readCommand({ kind: 'clickAt', x: 120, y: 48, clickCount: 2 }).ok // true
 * @example readCommand({ kind: 'chooseFiles', locator: { by: 'role', role: 'button', name: 'Upload' }, files: ['/tmp/a.pdf'] }).files?.method // 'chooseFiles'
 */
export function readCommand(value: unknown): { ok: true; command: PageCommand; ref?: ElementRef; files?: GivenFiles } | { ok: false; failure: Failure } {
  if (!isPlainObject(value)) return { ok: false, failure: failure('usage', 'An action is an object with a kind, such as { kind: "click", locator }.') }
  const { ref, ...rest } = value
  const kind = rest['kind']
  if (typeof kind !== 'string' || !actionKinds.has(kind)) {
    return { ok: false, failure: failure('usage', `An agent acts with ${[...actionKinds].join(', ')}, and looks with observe(), observePage(), observeTree() and observeLayout(), received kind ${JSON.stringify(kind)}.`) }
  }
  if (ref !== undefined && !elementKinds.has(kind)) return { ok: false, failure: failure('usage', `${kind} acts on no element, so it takes no reference.`) }
  if (ref !== undefined && rest['locator'] !== undefined) return { ok: false, failure: failure('usage', 'An action names its element by a locator or by a reference, not both.') }
  if (ref !== undefined && !isElementRef(ref)) return { ok: false, failure: failure('usage', 'An element reference is { sessionId, observationId, element }, as a look hands it out.') }
  if (kind === 'clickAt') {
    if (rest['locator'] !== undefined) return { ok: false, failure: { ...failure('usage', 'clickAt presses at a point of the viewport and names no element, so it takes no locator. Click an element with click.'), details: { inputSent: false } } }
    const { x, y } = rest
    // The page command schema would refuse a point below 0 too, in words that say less.
    const misplaced = typeof x === 'number' && typeof y === 'number' ? clickPointProblem({ x, y }) : undefined
    if (misplaced !== undefined) return { ok: false, failure: misplaced }
  }
  if (kind === 'chooseFiles' && rest['clickCount'] !== undefined) return { ok: false, failure: { ...failure('usage', 'chooseFiles clicks once to open a file picker, so it takes no clickCount.'), details: { inputSent: false } } }
  const given = kind === 'setInputFiles' || kind === 'chooseFiles' ? readGivenFiles(kind, rest['files']) : undefined
  if (given !== undefined && !given.ok) return given
  const { files: _files, ...others } = rest
  // A picker's files go once its click has opened it, so `chooseFiles` is read as the click, and its files beside it.
  const shape = given === undefined ? rest : kind === 'setInputFiles' ? { ...others, files: given.files.records.map((record) => ({ ...record })), list: true } : { ...others, kind: 'click' }
  const parsed = parse(pageCommandSchema, ref === undefined ? shape : { ...shape, locator: placeholderLocator })
  if (!parsed.ok) return { ok: false, failure: failure('usage', `The action is not one Retest can send: ${parsed.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}.`) }
  const files = given === undefined ? {} : { files: given.files }
  return ref === undefined ? { ok: true, command: parsed.value, ...files } : { ok: true, command: parsed.value, ref, ...files }
}

// The files an agent gives a page: a list of absolute paths, each kept beside its own folder, as the runner keeps a path
// a test gave beside the folder of the file that named it.
function readGivenFiles(method: GivenFiles['method'], files: unknown): { ok: true; files: GivenFiles } | { ok: false; failure: Failure } {
  if (!isArray(files)) return { ok: false, failure: { ...failure('usage', `${method} takes files, a list of absolute paths, received ${describeValue(files)}.`), details: { inputSent: false } } }
  const records: { readonly path: string; readonly folder: string }[] = []
  for (const [index, path] of files.entries()) {
    if (typeof path !== 'string' || !isAbsolute(path)) {
      const shown = typeof path === 'string' ? JSON.stringify(path) : describeValue(path)
      return { ok: false, failure: { ...failure('usage', `${method}: files.${index} is ${shown}, and an agent session gives a page files by their absolute paths.`), details: { inputSent: false } } }
    }
    records.push({ path, folder: dirname(path) })
  }
  return { ok: true, files: { method, records } }
}

// The runner's own check of a test's paths: each read against its folder, and refused, naming it, unless a file is there.
// The first refused stops the rest, as a test's does. An agent gives no file by content, so no file has a type named.
function checkedPaths(records: GivenFiles['records'], method: string): CheckedFiles | { readonly ok: false; readonly failure: Failure } {
  const paths: string[] = []
  for (const record of records) {
    const read = readFilePath(record, method)
    if (!read.ok) return read
    paths.push(read.path)
  }
  return { ok: true, paths, mimeTypes: paths.map(() => null) }
}

// A layout look's request, read as JSON would come, whatever its type says: locators only, `other` beside `locator`.
function readLayoutRequest(request: unknown): { ok: true; request: { locator?: LocatorRecipe; other?: LocatorRecipe; words?: boolean } } | { ok: false; failure: Failure } {
  const asked = 'A layout look takes { locator?, other?, words? }, each locator a durable one and never a reference'
  if (!isPlainObject(request)) return { ok: false, failure: failure('usage', `${asked}, received ${describeValue(request)}.`) }
  const given = Object.fromEntries(Object.entries(request).filter(([, value]) => value !== undefined))
  const parsed = parse(layoutRequestSchema, given)
  if (!parsed.ok) return { ok: false, failure: failure('usage', `${asked}: ${parsed.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}.`) }
  if (parsed.value.other !== undefined && parsed.value.locator === undefined) return { ok: false, failure: failure('usage', 'A layout look measures other beside locator, so give locator too.') }
  return { ok: true, request: parsed.value }
}

/**
 * The same command sent to another element: the recipe a reference resolved to, in place of the stand-in it was read
 * with. A command that acts on no element is left as it is.
 *
 * @example withLocator({ kind: 'click', locator: stand-in }, { by: 'role', role: 'button', pick: 1 }).kind // 'click'
 */
export function withLocator(command: PageCommand, locator: LocatorRecipe): PageCommand {
  switch (command.kind) {
    case 'fill':
    case 'click':
    case 'tap':
    case 'hover':
    case 'select':
    case 'check':
    case 'uncheck':
    case 'press':
    case 'scroll':
    case 'swipe':
    case 'setInputFiles':
    case 'observe':
      return { ...command, locator }
    default:
      return command
  }
}

// What the test process's own checks refuse, which a session refuses before the page sees the command.
function commandProblem(command: PageCommand): Failure | undefined {
  const located = 'locator' in command && command.locator !== undefined ? locatorProblem(command.locator) : undefined
  if (located !== undefined) return located
  if (command.kind === 'press') {
    const parsed = parseKey(command.key)
    return parsed.ok ? undefined : parsed.failure
  }
  if (command.kind === 'select') return selectCommandProblem(command)
  if (command.kind === 'scroll') return scrollProblem(command)
  if (command.kind === 'clickAt') return clickPointProblem(command)
  return undefined
}

type MatchedText = { text: string; exact: boolean; named: 'text' | 'name' | 'pattern' | 'selector' }

// What each step of a locator matches against the page, the steps of its frames included, as the runner reads it for
// the same guard.
function matchedTexts(locator: LocatorRecipe): MatchedText[] {
  return everyStep(locator).flatMap((step: LocatorStep): MatchedText[] => {
    switch (step.by) {
      case 'testId':
        return []
      case 'css':
        return [{ text: step.selector, exact: true, named: 'selector' }]
      case 'role':
        return step.name === undefined ? [] : [textOf(step.name, step.exact, 'name')]
      default:
        return [textOf(step.text, step.exact, 'text')]
    }
  })
}

function textOf(text: TextMatch, exact: boolean | undefined, named: 'text' | 'name'): MatchedText {
  return typeof text === 'string' ? { text, exact: exact !== false, named } : { text: text.pattern, exact: false, named: 'pattern' }
}

function notSent(problem: Failure): AgentAction {
  return { result: { ok: false, failure: problem }, input: 'not_sent' }
}

// A failure of `chooseFiles` once its click went, with what became of the files in `words`: the click is input that
// went, so its details say so, whatever the call after it said of its own.
function afterClick(problem: Failure, words: string): Failure {
  return { ...problem, message: words === '' ? problem.message : `${problem.message} ${words}`, details: { ...problem.details, inputSent: true } }
}

function newDocument(ref: unknown): Failure {
  const named = isElementRef(ref) ? describeElementRef(ref) : 'The reference'
  return { ...failure('usage', `${named} is stale: the page opened another document while Retest read it. Look again.`), details: { refused: 'new-document' } }
}

function abortReason(signal: AbortSignal): Failure {
  const parsed = parse(failureSchema, signal.reason)
  return parsed.ok ? parsed.value : failure('interrupted', 'The session stopped the call.')
}

function thrownFailure(error: unknown, what: string): Failure {
  const reported = error instanceof Error && 'failure' in error ? parse(failureSchema, error.failure) : undefined
  return reported?.ok === true ? reported.value : failure('session_lost', `${what}: ${errorMessage(error)}`)
}

// Whether a role is one `getByRole` takes, so a role locator can find an element by it.
function isAriaRole(role: string): role is AriaRole {
  return ariaRoles.some((each) => each === role)
}

// A driver that says how far each command's input got; Retest's Chromium, Firefox and WebKit pages all do.
function hasDispatch(page: OwnedPage): page is WebSession {
  return 'dispatch' in page && typeof page.dispatch === 'function'
}

// The options reach only Chrome's driver, whose frame source takes them; the session never sends them to another.
function hasFrameSource(page: OwnedPage): page is WebSession & { frameSource(identity: RecordIdentity, options?: ChromiumCaptureOptions): FrameSource } {
  return 'frameSource' in page && typeof page.frameSource === 'function'
}

/**
 * The frame source a session hands out: the driver's, told back to the session as done once it stops, the capture its
 * first start began ends, or that first start fails, so the session gives another only then. A later start, which the
 * driver refuses since a source captures once, changes nothing: the first capture may still run. Two screencasts of
 * one page would each stop the other and label the other's frames.
 */
class OneFrameSource implements FrameSource {
  readonly name: FrameSource['name']
  readonly identity: RecordIdentity
  readonly #source: FrameSource
  readonly #done: () => void
  #started = false

  constructor(source: FrameSource, done: () => void) {
    this.name = source.name
    this.identity = source.identity
    this.#source = source
    this.#done = done
  }

  availability(): CaptureAvailability {
    return this.#source.availability()
  }

  async start(capture: StartCapture): Promise<CaptureStart> {
    if (this.#started) return this.#source.start(capture)
    this.#started = true
    try {
      const started = await this.#source.start({
        ...capture,
        ended: (reason) => {
          this.#done()
          capture.ended(reason)
        },
      })
      if (!started.ok) this.#done()
      return started
    } catch (error) {
      this.#done()
      throw error
    }
  }

  async stop(timeoutMs: number): Promise<CaptureStats> {
    try {
      return await this.#source.stop(timeoutMs)
    } finally {
      this.#done()
    }
  }
}

// Origins as a filler keeps them, or undefined unless there is at least one and every one is an http or https origin.
function readOrigins(origins: readonly string[]): string[] | undefined {
  if (!Array.isArray(origins) || origins.length === 0) return undefined
  const read = origins.map((origin) => (typeof origin === 'string' ? readOrigin(origin) : undefined))
  return read.every((origin): origin is string => origin !== undefined) ? read : undefined
}

// Whether a CSS selector tests an attribute named value, read as CSS reads it: its comments taken out, since CSS reads
// `[/**/value]` as `[value]`, and its escapes undone, so `[\76 alue]` and `[VALUE]` are found too. Read both ways round,
// so neither can hide the other; a selector that only looks like one is refused too, which is safe.
function testsValue(selector: string): boolean {
  const uncommented = (text: string): string => text.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '')
  const unescaped = (text: string): string =>
    text.replace(/\\(?:([0-9a-fA-F]{1,6})\s?|([\s\S]))/g, (_escape, hex: string | undefined, character: string | undefined) => {
      if (hex === undefined) return character ?? ''
      const code = Number.parseInt(hex, 16)
      return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : '\ufffd'
    })
  // The end of the text closes an attribute selector too, as CSS reads `input[value` as `input[value]`.
  const valueAttribute = /\[\s*(?:[^\]|]*\|)?value\s*(?:[~|^$*]?=|\]|$)/i
  return [selector, uncommented(selector), unescaped(uncommented(selector)), uncommented(unescaped(selector))].some((read) => valueAttribute.test(read))
}

// The looks an agent session sends, which send no input.
function isLook(command: BrowserCommand): boolean {
  return command.kind === 'observe' || command.kind === 'observePage' || command.kind === 'observeTree' || command.kind === 'observeLayout'
}

// How far a command's input got on a page that does not say: what its answer shows, and unknown where it shows nothing.
function inputOf(command: BrowserCommand, result: CommandResult): InputDispatch {
  if (isLook(command)) return 'not_sent'
  if (result.ok) return 'sent'
  const sent = result.failure.details?.['inputSent']
  if (typeof sent === 'boolean') return sent ? 'sent' : 'not_sent'
  if (['not_found', 'ambiguous', 'usage', 'unsupported', 'not_actionable', 'session_lost'].includes(result.failure.class)) return 'not_sent'
  return 'unknown'
}
