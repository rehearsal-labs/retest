import type { NativeLook } from '../native/assertions.ts'
import { textCheckNote, unsupportedCheck } from '../native/assertions.ts'
import { describeElement } from '../native/locators.ts'
import { layoutRequestOf } from '../protocol/layout-checks.ts'
import { checkRecordProblem, isLayoutCheck, isPageCheck, isScreenshotCheck, locatorCheck, lookFactsFor } from '../protocol/locator-checks.ts'
import { lookFactsRefusal } from './check-facts.ts'
import { NativePageAdapter } from './native-pool.ts'
import { isAdded } from '../driver/contract.ts'
import type { AddedCommand, BrowserCommand, InputGuardFacts, OwnedPage, PageNavigation, ResolvedInputFiles } from '../driver/contract.ts'
import type { EvaluationRequests } from '../evaluation/attempt.ts'
import type { ActionKind, CommandResult, FillValue, ObserveAfter, PageCommand } from '../protocol/commands.ts'
import type { ChildEvent, EventBody, EventOrigin, StepHook } from '../protocol/events.ts'
import type { Failure, FailureClass, SourceLocation } from '../protocol/failures.ts'
import type { CheckRecord, LocatorCheckRecord } from '../protocol/locator-checks.ts'
import type { InboxCodeRef, InboxLinkRef, InboxRequest } from '../protocol/inbox.ts'
import type { FilesAnswer } from '../protocol/files.ts'
import type { CheckAnswer, ChildMessage, ParentMessage } from '../protocol/messages.ts'
import type { RawAnswer } from '../protocol/raw-access.ts'
import type { ReadAnswer } from '../protocol/reads.ts'
import type { CheckOutcome } from '../assertions/check-loop.ts'
import type { SecretRef } from '../protocol/secret.ts'
import type { Timeouts } from '../protocol/timeouts.ts'
import type { Variant } from '../protocol/variant.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import type { ProcessExit } from '../shared/process-exit.ts'
import type { PointerOptions, PointerRecord } from '../protocol/pointer.ts'
import type { PageFields } from './observations.ts'
import type { LookingPage } from './before-action.ts'
import type { NavigationStamp, NotedNavigation, PageDocument } from './page-navigations.ts'
import type { Redactor } from './redactor.ts'
import type { BaselineSource, KeptPicture, ScreenshotAccess } from './screenshot-baselines.ts'
import type { BodyChecks } from './must-check.ts'
import type { InboxCodeFill, InboxRead, InboxReadBudget, LinkResolution } from './inbox.ts'
import type { PopupRegistry } from './popups.ts'
import type { AttemptMutation } from './mutants.ts'
import type { FillResolution, SecretFill } from './secrets.ts'
import type { AttemptRaw } from './raw-access.ts'
import type { AttemptFiles } from './files.ts'
import type { ProcessEvent, TestFileMessage, TestFileProcess } from './test-file-process.ts'
import { hostTime } from '../api/run-time.ts'
import { checkShapeProblem, runCheck } from '../assertions/check-loop.ts'
import { refusedAnswer } from '../evaluation/attempt.ts'
import { quoteAriaBaseline } from '../protocol/aria-snapshot.ts'
import { commandLocators, describeCommand, isNavigationKind, withTestIdAttributeIn } from '../protocol/commands.ts'
import { Deadline, elapsedMs, monotonicClock } from '../protocol/deadline.ts'
import { dragProblem } from '../protocol/drag.ts'
import { formatSessionId } from '../protocol/evidence.ts'
import { errorMessage, failure, withAlso, withLocation } from '../protocol/failures.ts'
import { inputFilesProblem } from '../protocol/files.ts'
import { pickerRefusal, withPickerAdvice } from '../driver/file-chooser.ts'
import { answerOf, driverFault, inputSaid } from '../driver/answers.ts'
import { commandCapabilities, locatorFormUndeclared, notSupported, undeclared } from '../driver/capabilities.ts'
import { pressProblem } from '../protocol/press-keys.ts'
import { tapRefusal } from './touch-pointer.ts'
import { pointerOptionsOf, pointerRecordOf } from '../protocol/pointer.ts'
import { isPlainObject, jsonOf } from '../protocol/schema.ts'
import { codePlaceholderName, linkName } from '../protocol/inbox.ts'
import { formatLine } from '../protocol/location.ts'
import { rawNotDeclared, rawPopupRefusal, rawTestSecret } from '../protocol/raw-access.ts'
import { isScriptedField } from '../protocol/real-input.ts'
import { describeLocator, locatorProblem, withTestIdAttribute } from '../protocol/locator.ts'
import { observedRecord } from '../protocol/observation-record.ts'
import { selectCommandProblem } from '../protocol/option-choices.ts'
import { pictureOptionsOf, screenshotRequestProblem } from '../protocol/screenshot.ts'
import { scrollProblem } from '../protocol/scroll-delta.ts'
import { describeRead, readRequestProblem } from '../protocol/reads.ts'
import { nearRequestFor, notFoundNearDetails } from '../shared/near-match.ts'
import { describeExit } from '../shared/process-exit.ts'
import { awaitDocument, lookBeforeAction, sendLooked, toldInput } from './before-action.ts'
import { wordedAnswer } from './rule-facts.ts'
import { ruleRefusal } from '../protocol/rules.ts'
import { staleCheckWarning, type TestWarning } from '../protocol/warnings.ts'
import { bounded } from './bounded.ts'
import { eventWaitRefused } from './event-waits.ts'
import { MatchedLocators, type PassedPageCheck } from './matched-locators.ts'
import { cleanedLook, pageFields, ServedObservations } from './observations.ts'
import { isOurs } from './outcome.ts'
import { PageNavigations } from './page-navigations.ts'
import { readRefusal, runRead } from './reads.ts'
import { TestDialogs, withDialogText } from './dialogs.ts'
import { TestPopups } from './popups.ts'
import { TestRoutes } from './routes.ts'
import { askUnasked, unaskedAskMs } from './unasked.ts'
import { lineOrNull } from '../api/test-run.ts'

/** How long a stopped test's process has to answer, and a page that lost its browser has to say so. */
export const abortGraceMs = 1000

/** Why a step has no picture when the run stopped first. */
export const runStoppedNoPicture = 'The run stopped before a picture was taken.'

/** What a running test needs of its file's process. */
export type TestProcess = Pick<TestFileProcess, 'exit' | 'closed' | 'listen' | 'send' | 'kill'>

export type RunningTestOptions = {
  process: TestProcess
  /** Each app's page, in the order the test declared its apps. Commands name the app whose page takes them. */
  pages: ReadonlyMap<string, OwnedPage>
  testId: string
  attemptId: string
  /** The target of each app, which the child is told in a run from a config. */
  variant?: Variant
  /** `test` is this test's own budget. */
  timeouts: Timeouts
  /** Writes an event. `named` hears the sequence the event was written with, as a step's picture is named by it. */
  emit: (body: EventBody, origin?: EventOrigin, named?: (sequence: number) => void) => void
  /** Turns a secret fill into the text to type, or says why it may not be typed. Without it, a secret fill fails. */
  fillSecret?: (command: SecretFill, context: SecretFillContext) => Promise<FillResolution>
  /** The value of a secret a request names, once the request's address may take it (R1). Without it, such a request fails. */
  requestSecret?: (app: string, name: string, command: Extract<PageCommand, { kind: 'request' }>, call: { readonly timeoutMs: number; readonly signal: AbortSignal }) => Promise<string | Failure>
  /** Hides secret values in everything sent to the child. */
  redactor?: Redactor
  /** The apps whose page emulates a touch screen, where a click is sent, and recorded, as a tap. */
  touch?: ReadonlySet<string>
  /** Runs the test's AI checks in this process. Without it, every check is refused. */
  evaluations?: EvaluationRequests
  /** Reads the run's inboxes for the test, and resolves the codes and links they gave it. Without it, every read is refused. */
  inbox?: InboxAccess
  /**
   * Makes the pages a test's pages open sessions of the attempt, which `page.popup()` hands the test. Without it, every
   * wait for a popup is refused.
   */
  popups?: PopupRegistry
  /**
   * The attempt's files: what a test gives a file input, the pickers and downloads it waits for, and every download its
   * pages make. Without it, every command and request about files is refused.
   */
  files?: FilesAccess
  /** The test file is a Playwright test file, whose page has no `fileChooser()` and whose locators no `setInputFiles()`. */
  playwright?: true
  /** Told just before a secret's keys go to an app's page, and given the fill's answer once it came. */
  secretEntry?: (app: string) => (result: CommandResult) => void
  /**
   * Takes the pictures of the test's screenshot checks and keeps them, and leaves what a judged comparison needs in
   * the run folder or the baseline. Without it, every screenshot check is refused.
   */
  screenshots?: ScreenshotAccess
  /**
   * The browsers launched for a test with raw Playwright access alone, which `page.raw()` shares with its
   * process. Present only for such a test, which is then typed no secret, no inbox code and no link that carries a token.
   * Without it, `page.raw()` is refused by name.
   */
  raw?: AttemptRaw
  /**
   * The attribute a web page's test ids are read from, when the config's `testIdAttribute` names one other than
   * `data-testid`. The runner writes it into each test id step of a command to a web page.
   */
  testIdAttribute?: string
  /**
   * What the pages were found to hold before this attempt began, which the attempt adds to. A session's lines share
   * one, so a check that passed on no element is judged against every line run while the session was open, as a test's
   * check is judged against the whole test. Without it, the attempt starts with nothing found.
   */
  matched?: MatchedLocators
  /**
   * Takes the picture and the tree of an app's page as each action and check ends, before the test hears how it ended,
   * so the next step cannot change the page first, or notes why there is none as `skipped` says. Answers with what
   * names the step by its event. Present in a run that records.
   */
  stepPictures?: (app: string, skipped: string | undefined) => Promise<(sequence: number) => void>
  /** Verify's part in the attempt: told each input step, passed check and write request of the body, and the step a mutant skips. */
  mutation?: AttemptMutation
}

/**
 * What a running test needs of the run's inboxes: to read one, to turn a code it gave into the text a fill types, bound
 * to the origins it may be typed on, and to turn a link it gave into the address a goto opens, when its origin allows.
 */
export type InboxAccess = {
  read: (request: InboxRequest, budget: InboxReadBudget) => Promise<InboxRead>
  fillCode: (command: InboxCodeFill, context: SecretFillContext) => Promise<FillResolution>
  openLink: (reference: InboxLinkRef) => LinkResolution
}

/**
 * Where a secret fill is going: the app whose page takes it, the page's address as it stands now and a way to read it
 * again, or for a native app the bundle id its installed app names, the fill's own time, and a signal aborted when the
 * fill is stopped, as when its test is.
 */
export type SecretFillContext = { app: string; pageUrl: string | undefined; currentUrl?: () => string | undefined; bundleId?: string; timeoutMs: number; signal: AbortSignal }

/**
 * What the parent knows once the test body is over. `assertionCount` is how many assertions the parent wrote, passed or
 * failed, whatever count the test file's process sent with its verdict; `checks` the ones that passed, by who judged them.
 */
export type BodyReport = {
  failure?: Failure
  assertionCount: number
  checks: BodyChecks
  /** How the file's process had ended before the body was due. The body never started. */
  endedBeforeStart?: ProcessExit
  /** How the file's process ended during the test; later tests in the file cannot run. */
  processEnded?: ProcessExit
  /**
   * Retest killed the file's process during the test, so later tests in the file cannot run, though the process may
   * have answered the stop with its own verdict before the kill landed.
   */
  processKilled?: true
  /** The file's process ended on its own during the test, with nobody asking it to stop. */
  crashed?: true
  /** The test ran out of its own time. Its process is being ended, so later tests in the file cannot run. */
  timedOut: boolean
  /** The path of every project module the file's process had loaded when the test finished, as it said with its verdict. */
  modules?: string[]
  /** The test failed by the failure of its block's `beforeAll` in the file's process, as the process said. */
  blockFailed?: true
  /**
   * The failures the parent saw for itself during the body, in order: a page command's failed answer, an assertion
   * failure on a look it served, an AI check it refused because the run has no judges, its own stop of the test and
   * the process ending. A failure the test file's process reports is its claim unless it is one of these, and these
   * fail the test whatever the process claims. Absent when there were none.
   */
  observed?: readonly Failure[]
}

type CommandMessage = Extract<ChildMessage, { type: 'command' }>
type CheckMessage = Extract<ChildMessage, { type: 'check' }>
type ReadMessage = Extract<ChildMessage, { type: 'read' }>
/** What sends a look of the parent's own: a check or a read, by its test, app and place. */
type LookOwner = Pick<CheckMessage, 'testId' | 'attemptId' | 'app' | 'location' | 'stepId'>
/** A check the parent is making: the app it looks at, the check as the test wrote it, and where. */
type Checking = { app: string; label: string; location: SourceLocation | undefined }
type AssertionRecord = Extract<EventBody, { type: 'assertion.passed' | 'assertion.failed' }>
/** A look the browser was lost during, or while its check waited for the next: its app and the loss it fails with. */
type LostLook = { app: string; failure: Failure }
/** A check's look the parent's stop answered or refused: the app it looked at and the check's place in the test. */
type StoppedLook = { app: string; location: SourceLocation | undefined }
/** Work running on an app that another command may not overlap: as the test writes it, and where. */
type Busy = { label: string; location: SourceLocation | undefined }
/** An AI check the parent is running, and the apps whose pages it captures. */
type Evaluating = { apps: readonly string[]; location: SourceLocation | undefined }
type EvaluateMessage = Extract<ChildMessage, { type: 'evaluate' }>
type InboxReadMessage = Extract<ChildMessage, { type: 'inbox' }>
type RawMessage = Extract<ChildMessage, { type: 'raw' }>
type FilesMessage = Extract<ChildMessage, { type: 'files' }>
/** What a running test needs of its attempt's files. */
type FilesAccess = Pick<AttemptFiles, 'stage' | 'chooser' | 'download' | 'saved' | 'close'>
type TestScope = { testId: string; attemptId: string }
type InFlight = {
  message: CommandMessage
  /** The page of the app the command names. */
  page: OwnedPage
  /** The token the page is given with the command, which a navigation the command starts carries back. */
  commandToken: number
  /** The document the parent last saw that page commit when the command arrived. */
  document: PageDocument | undefined
  /** Settles once every navigation of that page told before the command arrived is written; absent when none waits. */
  navigations: Promise<void> | undefined
  startedAt: number
  /** The time the parent gave the command: the smallest of the action's budget, the call's own and the test's time left. */
  timeoutMs: number
  /** Whether the test's time left was that smallest: then the command's time running out is the test's. */
  testBound: boolean
  /** Settles once the page has answered. It exists before the page is called, which may lose its browser at once. */
  done: PromiseWithResolvers<void>
  /** Stops the page's work on the command when the test is revoked, with the revocation as its reason. */
  stop: AbortController
  /** The page's answer, kept while the command waits for the navigations before it to be written. */
  pageAnswer: CommandResult | undefined
  answered: boolean
  reported: boolean
  /** Takes the answer to a look the parent sent for its own check, which never goes to the test process. */
  respond: ((result: CommandResult) => void) | undefined
  /** What the page's guard on input did for the command, as its driver tells it with the answer, for the step's record. */
  guard: InputGuardFacts | undefined
  /** The page the command went to emulates a touch screen, as the page said when the runner asked (R7). */
  touch: boolean
  /** When the page's answer was ready, before the step's picture, which the action's time leaves out. */
  answeredAt?: number
  /** Names the step's picture by the action's event. */
  named?: (sequence: number) => void
  /** What a step a mutant skips answers, never sent to the page. */
  skipped: CommandResult | undefined
}

// What a test file can do about a file picker nobody waited for, which the picker's failure ends with.
const testPickerAdvice = 'To give a picker files, wrap the action that opens it in page.fileChooser(), or call setInputFiles() on the file input.'
const playwrightPickerAdvice = "Retest's Playwright compatibility cannot give a page files yet."

// The classes a poller gives a check whose time ran out on a look that fails it.
const checkClasses: ReadonlySet<FailureClass> = new Set<FailureClass>(['not_found', 'ambiguous', 'check_failed'])

// Failures that say the browser went away, from the page that saw it go.
const lossClasses: ReadonlySet<FailureClass> = new Set<FailureClass>(['session_lost', 'outcome_unknown'])

/** A command the parent sent a page: its app, and its step and place, which a navigation it started names. */
type SentCommand = { app: string; stamp: NavigationStamp }

/**
 * The parent's side of one test body. It forwards the child's page commands to the browser, reports
 * each action, writes down each look it serves, judges each assertion against the look it names, and
 * enforces the test's deadline. An assertion it cannot accept ends the test as a protocol violation. It keeps the
 * test file's process's lanes too: an action goes to an app only while no command and no AI check that captures that
 * app runs there, and a look or such an AI check only while no action does, so what the process's own lanes would have
 * refused is refused here, with a failure the parent records.
 * Stopping a test revokes it: later commands are refused,
 * commands in flight are answered and stopped in the page, the child is asked to abort, and a child that
 * does not answer within the grace period is killed. A check the stop cut short, and a test whose child answers with
 * such a check, fail with the stop, wherever in the check it landed. A test that runs out of time also ends its process,
 * whether it answered or not, because code from it may still be running there.
 */
export class RunningTest {
  readonly #options: RunningTestOptions
  readonly #inFlight = new Map<number, InFlight>()
  /** The AI checks running, by the id the test process gave each. */
  readonly #evaluating = new Map<number, Evaluating>()
  /** The checks of the page the parent is making, by the id the test process gave each. */
  readonly #checking = new Map<number, Checking>()
  /** The reads and waits the parent is making for the test, by the id the test process gave each. */
  readonly #reading = new Map<number, Checking>()
  /** How many looks the parent has sent for its own checks; each takes an id no test process sends. */
  #ownLooks = 0
  /** The inbox reads running, by the id the test process gave each, each stopped by its controller. */
  readonly #inboxReads = new Map<number, AbortController>()
  /** The test's JavaScript dialogs, and the pages its pages opened, which it was given as pages of its own, by app. */
  readonly #dialogs: TestDialogs
  readonly #popups: TestPopups
  /** The test's changes to its pages' routes, which answer requests with the test's own responses. */
  readonly #routes: TestRoutes
  readonly #popupPages = new Map<string, OwnedPage>()
  /** The waits for a file picker or a download running, by the id the test process gave each, and those it let go of. */
  readonly #filesRequests = new Map<number, AbortController>()
  readonly #releasedRequests = new Set<number>()
  /** The pictures screenshot looks took, by the id the test process gave each look, until the look is served. */
  readonly #pictures = new Map<number, KeptPicture>()
  readonly #finished = Promise.withResolvers<BodyReport>()
  #deadline: Deadline | undefined
  #startedAt: number | undefined
  #testTimer: NodeJS.Timeout | undefined
  #killTimer: NodeJS.Timeout | undefined
  /** The document each app's page last committed, as far as the parent knows. */
  readonly #documents = new Map<string, PageDocument>()
  readonly #navigations = new PageNavigations((navigation) => this.#writeNavigation(navigation))
  readonly #nativeLooks = new Map<string, { page: NativePageAdapter; look: NativeLook }>()
  readonly #observations: ServedObservations
  /** Every command sent to a page in this attempt, by the token the page was given with it. */
  readonly #sent = new Map<number, SentCommand>()
  #stepId: string | undefined
  #revocation: Failure | undefined
  /** Whether the test file's process has been asked to abort the test. */
  #abortSent = false
  /** Whether Retest has killed the test file's process. */
  #killSent = false
  /** The page's latest answer saying that it or the browser was gone. */
  #lossAnswer: Failure | undefined
  /** The latest look a check sent that no assertion has reported on since: the check that may still be looking. */
  #looking: CommandMessage | undefined
  /** Where in the test the last command the parent accepted was sent from. */
  #lastLocation: SourceLocation | undefined
  /** Where in the test the last action the parent accepted was sent from: what a page opened after it is placed at. */
  #lastAction: SourceLocation | undefined
  /** The look the browser was lost during, or between whose looks it was lost, until its check is recorded. */
  #lostLook: LostLook | undefined
  /** Settles once the check that was looking when the browser was lost has reported, or the test is over. */
  #checkReported: PromiseWithResolvers<void> | undefined
  /** The looks of checks the stop cut short, until each check has reported. */
  readonly #stoppedLooks: StoppedLook[] = []
  /** What the process said of each check the stop cut short, which its verdict may lead with. */
  readonly #stoppedChecks: Failure[] = []
  readonly #observed: Failure[] = []
  #report: BodyReport | undefined
  /** The process said the body ended; a later word that it did is not heard. */
  #bodyEnded = false
  /** What the process sent for the test after its report was written, which fails it all the same. */
  readonly #sentLate: Failure[] = []
  /** Settles once the process says back that it heard the body's end; everything it sent before is in by then. */
  #endHeard: PromiseWithResolvers<void> | undefined
  #assertionsSeen = 0
  // The steps whose input no guard on input judged, as their events say `unguarded`.
  #unguardedSteps = 0
  // What the attempt found on its pages, and each check of the page it judged that passed, for R2: a check that passed
  // on nothing the attempt ever found, or on a page the test made up, proves nothing about the app.
  readonly #matched: MatchedLocators
  readonly #passedChecks: PassedPageCheck[] = []
  readonly #passedElements: PassedElementCheck[] = []
  /** The passed assertions the parent wrote, by who judged them: itself on a look it served, or the process on a value. */
  #checks = { page: 0, value: 0, hooks: 0 }
  /** Whether a download reached the test, after which a check of a value checks what the page gave it (R2). */
  #downloaded = false
  /** The steps hooks and fixtures ran, and the steps inside them, by hook: their passed checks do not count for the test (R2). */
  readonly #hookSteps = new Map<string, StepHook>()
  readonly #openHooks = new Set<string>()
  #graceExpired = false
  #timedOut = false
  #stopNavigation: (() => void)[] = []

  constructor(options: RunningTestOptions) {
    this.#options = options
    this.#matched = options.matched ?? new MatchedLocators()
    this.#observations = new ServedObservations(options.redactor)
    const host = {
      testId: options.testId,
      attemptId: options.attemptId,
      timeouts: options.timeouts,
      page: (app: string) => options.pages.get(app) ?? this.#popupPages.get(app),
      refusal: () => (this.#report === undefined ? this.#revocation : failure('usage', 'No test is running, so Retest sent nothing to the page.')),
      remainingMs: () => this.#deadline?.remainingMs,
      answerable: () => this.#report === undefined && this.#revocation === undefined,
      commandsSent: () => this.#sent.size > 0,
      stepId: () => this.#stepId,
      send: (message: ParentMessage) => options.process.send(message),
      emit: (body: EventBody) => options.emit(body),
      observe: (problem: Failure) => {
        if (this.#report === undefined && this.#revocation === undefined) this.#observed.push(problem)
      },
      violation: (problem: string) => this.#violation(problem),
      redact: (text: string) => options.redactor?.redact(text) ?? text,
    }
    this.#dialogs = new TestDialogs(host)
    // A popup is one of the test's pages from the moment it opens: its navigations are written, its dialogs heard.
    const adopt = (app: string, page: OwnedPage, follow: (listener: (navigation: PageNavigation) => void) => () => void): void => {
      this.#popupPages.set(app, page)
      if (page.address !== undefined) this.#tellAddress(app, page.address)
      this.#followAddress(app, page)
      this.#stopNavigation.push(follow((navigation) => this.#navigated(app, navigation)), this.#dialogs.watch(app, page))
      this.#stopNavigation.push(this.#routes.watch(app, page))
    }
    this.#popups = new TestPopups({ ...host, adopt }, options.popups)
    this.#routes = new TestRoutes(host)
  }

  /** Starts the body in the child and resolves when it is over, however it ends. A process that has ended gets no body. */
  run(): Promise<BodyReport> {
    const { process, pages, testId, attemptId, variant, timeouts } = this.#options
    if (process.exit !== undefined) {
      this.#finish({ assertionCount: 0, endedBeforeStart: process.exit })
      return this.#finished.promise
    }
    this.#stopNavigation = [...pages].map(([app, page]) => page.onNavigation((navigation) => this.#navigated(app, navigation)))
    this.#stopNavigation.push(...[...pages].map(([app, page]) => this.#dialogs.watch(app, page)))
    this.#stopNavigation.push(...[...pages].map(([app, page]) => this.#routes.watch(app, page)))
    for (const [app, page] of pages) this.#followAddress(app, page)
    // A request a hook or a fixture sent is not the test's own, so verify keeps or fails one only while the body runs.
    this.#stopNavigation.push(...(this.#options.mutation?.follow(pages, () => this.#openHooks.size === 0 && this.#report === undefined) ?? []))
    process.listen((event) => this.#receive(event))
    // A page whose driver tells its whole address hands it to the test's `page.url()`, redacted, which reads it at once.
    const told = [...pages].flatMap(([app, page]) => (page.address === undefined ? [] : [[app, this.#redact(page.address)] as const]))
    const addresses = told.length === 0 ? {} : { addresses: Object.fromEntries(told) }
    process.send({ type: 'run', testId, attemptId, timeouts, apps: [...pages.keys()], ...(variant === undefined ? {} : { variant }), ...addresses })
    this.#startedAt = monotonicClock()
    this.#deadline = new Deadline(timeouts.test, { startedAt: this.#startedAt })
    this.#armTestTimer()
    return this.#finished.promise
  }

  /** Stops the test. The first reason wins; `graceMs` of 0 kills the child at once. */
  revoke(reason: Failure, graceMs: number): void {
    if (this.#abortSent || this.#report !== undefined) return
    this.#refuse(reason)
    this.#abort(this.#revocation ?? reason, graceMs)
  }

  // Refuses every later command with the reason, and answers and stops the commands in flight, without yet asking the
  // process to abort. The first reason wins.
  #refuse(reason: Failure): void {
    if (this.#revocation !== undefined) return
    this.#revocation = reason
    this.#observed.push(reason)
    clearTimeout(this.#testTimer)
    this.#options.evaluations?.cancel(reason)
    for (const read of this.#inboxReads.values()) read.abort(reason)
    for (const request of this.#filesRequests.values()) request.abort(reason)
    this.#dialogs.stop(reason)
    this.#popups.stop(reason)
    for (const page of this.#options.pages.values()) if (page instanceof NativePageAdapter) page.cancel(reason)
    this.#completeAnswered()
    for (const entry of this.#inFlight.values()) {
      this.#noteStoppedLook(entry.message)
      this.#answer(entry, { ok: false, failure: withLocation(reason, entry.message.location) })
      entry.stop.abort(reason)
    }
  }

  // A check whose look the stop answers or refuses is cut short by the stop, whatever its process then says of it.
  #noteStoppedLook({ app, command, location }: CommandMessage): void {
    if (isCheckLook(command)) this.#stoppedLooks.push({ app, location })
  }

  #abort(reason: Failure, graceMs: number): void {
    this.#abortSent = true
    const { process, redactor } = this.#options
    process.send({ type: 'abort', reason: redactor?.redact(reason.message) ?? reason.message })
    if (graceMs === 0) {
      this.#killSent = true
      void process.kill()
      return
    }
    this.#killTimer = setTimeout(() => {
      this.#graceExpired = true
      this.#killSent = true
      void process.kill()
    }, graceMs)
    void process.closed.then(() => clearTimeout(this.#killTimer))
  }

  /**
   * The browser went away. Only the page knows whether a command in flight had sent its input, and it
   * answers as soon as the connection is gone, so the test stops with that answer. An action that gives
   * none within the grace period may have taken effect. A check that was looking is answered with the loss and
   * reports it as its own failure, with its matcher and its place, which a process asked to abort would never send,
   * so the process is asked to abort once that check has reported, or once the grace period is over.
   */
  browserLost(reason: string): void {
    const answers = [...this.#inFlight.values()].map((entry) => entry.done.promise)
    void bounded(Promise.all(answers), abortGraceMs).then(async () => {
      if (this.#report !== undefined) return
      this.#navigations.writeWaiting()
      this.#completeAnswered()
      const loss = this.#lossFailure(reason)
      const looking = this.#looking
      if (looking === undefined || loss.class !== 'session_lost' || this.#revocation !== undefined) return this.revoke(loss, abortGraceMs)
      this.#lostLook ??= { app: looking.app, failure: loss }
      const reported = Promise.withResolvers<void>()
      this.#checkReported = reported
      this.#refuse(loss)
      await bounded(reported.promise, abortGraceMs)
      this.revoke(loss, abortGraceMs)
    })
  }

  /**
   * Waits for commands still with the browser, and for the titles of the navigations still to be written, up to
   * `timeoutMs`. Every navigation is written by then, before any action whose outcome is unknown: an action that
   * never answers is reported as one, and every command left is stopped in the page.
   */
  async settle(timeoutMs: number): Promise<void> {
    const deadline = new Deadline(timeoutMs)
    // A dialog the test left open holds its page and the action that opened it, so it is dismissed before anything waits.
    await this.#dialogs.settle(deadline.remainingMs)
    await bounded(Promise.all([...this.#inFlight.values()].map((entry) => entry.done.promise)), timeoutMs)
    await this.#navigations.flush(deadline.remainingMs)
    this.#completeAnswered()
    for (const entry of this.#inFlight.values()) {
      const unknown = unanswered('The browser had not answered when the test ended, so whether the action took effect is unknown.', entry.message.location)
      this.#reportAction(entry, { ok: false, failure: unknown }, this.#documentFields(entry.message.app))
      entry.stop.abort(unknown)
    }
  }

  /**
   * Waits up to `timeoutMs` for the titles of the navigations told since the body ended, as during the host checks,
   * and writes them. Nothing else is waited for: the body's commands were settled already.
   */
  settleNavigations(timeoutMs: number): Promise<void> {
    return this.#navigations.flush(timeoutMs)
  }

  /**
   * Stops listening to the page and the process, and writes any navigation still waiting for its title. A process
   * being ended after a timeout is still killed on time.
   */
  close(): void {
    clearTimeout(this.#testTimer)
    for (const stop of this.#stopNavigation) stop()
    this.#navigations.writeWaiting()
    this.#options.process.listen(undefined)
    this.#options.files?.close()
  }

  #receive(event: ProcessEvent): void {
    if (event.kind === 'exit') return this.#processEnded(event.exit)
    if (event.kind === 'invalid') return this.#violation(`sent a message Retest could not read: ${event.problem}`)
    const { message } = event
    if (message.type === 'end-heard') return this.#heardEnd(message)
    if (this.#bodyEnded && message.type !== 'test-finished') return this.#sentAfterEnd(message)
    switch (message.type) {
      case 'command':
        return this.#command(message)
      case 'event':
        return this.#childEvent(message.event)
      case 'check':
        return this.#check(message)
      case 'read':
        return this.#read(message)
      case 'evaluate':
        return this.#evaluate(message)
      case 'inbox':
        return this.#readInbox(message)
      case 'dialog':
        return this.#dialogs.receive(message)
      case 'popup':
        return this.#popups.receive(message)
      case 'files':
        return this.#filesRequest(message)
      case 'route':
        return this.#routes.receive(message)
      case 'raw':
        return this.#rawRequest(message)
      case 'test-finished':
        return this.#childFinished(message)
      default:
        return this.#violation(`sent ${message.type} while a test was running`)
    }
  }

  // `respond` takes the answer to a look the parent sent for its own check; without it the answer goes to the process.
  #command(message: CommandMessage, respond?: (result: CommandResult) => void): void {
    if (!this.#isOwn(message)) return this.#violation('sent a command for an inactive test attempt')
    if (this.#deadline?.reached === true) this.#runOutOfTime()
    const refusal = this.#report === undefined ? this.#revocation : failure('usage', 'No test is running, so Retest sent nothing to the page.')
    if (refusal !== undefined) {
      if (this.#report === undefined) this.#noteStoppedLook(message)
      return this.#reply(message.id, { ok: false, failure: withLocation(refusal, message.location) }, respond)
    }
    const page = this.#options.pages.get(message.app) ?? this.#popupPages.get(message.app)
    if (page === undefined && respond !== undefined) return respond({ ok: false, failure: withLocation(failure('usage', `The page of ${message.app} is gone, so Retest could not look at it.`), message.location) })
    if (page === undefined) return this.#violation(`sent a command for the app ${JSON.stringify(message.app)}, which this test does not use`)
    if (this.#inFlight.has(message.id) || this.#evaluating.has(message.id) || this.#inboxReads.has(message.id) || this.#checking.has(message.id) || this.#reading.has(message.id)) return this.#violation(`sent command ${message.id} again while the first was still running`)
    const running = this.#busyWith(message.app, isLook(message.command))
    if (running !== undefined) return this.#refuseConcurrent(message, running, respond)
    // Only a check's look waits for its assertion after a loss: a plain read reports nothing, so nothing is waited for.
    if (isLook(message.command)) {
      if (isCheckLook(message.command)) this.#looking = message
    } else if (this.#looking?.app === message.app) this.#looking = undefined
    if (message.location !== undefined) this.#lastLocation = message.location
    if (message.location !== undefined && !isLook(message.command)) this.#lastAction = message.location
    const deadline = this.#deadline
    // A command's time is the parent's to keep, whatever the test process claims: the time the call gave itself, longer
    // or shorter than the run's budget for its kind, or else that budget; either is cut to what the test has left.
    const asked = message.callTimeoutMs ?? Math.min(message.timeoutMs, this.#budgetOf(message.command))
    const testBound = deadline !== undefined && deadline.remainingMs <= asked
    const timeoutMs = deadline === undefined ? asked : Math.min(asked, deadline.remainingMs)
    this.#stepId = message.stepId
    const commandToken = this.#sent.size + 1
    this.#sent.set(commandToken, { app: message.app, stamp: stampOf(message.stepId, message.location) })
    const entry: InFlight = {
      message,
      page,
      commandToken,
      document: this.#documents.get(message.app),
      navigations: this.#navigations.waiting(message.app),
      startedAt: monotonicClock(),
      timeoutMs,
      testBound,
      done: Promise.withResolvers(),
      stop: new AbortController(),
      pageAnswer: undefined,
      answered: false,
      reported: false,
      respond,
      guard: undefined,
      touch: false,
      skipped: isLook(message.command) || this.#hookSteps.has(message.stepId ?? '') ? undefined : this.#options.mutation?.skipped(message.command, message.location),
    }
    this.#inFlight.set(message.id, entry)
    void this.#execute(entry, timeoutMs).finally(() => entry.done.resolve())
  }

  // What runs on the app that new work there may not overlap, as the test file's own lanes decide: an action needs its
  // app to itself, and a look, like an AI check that captures the app, needs no action running there, though looks and
  // such checks may overlap each other.
  #busyWith(app: string, looking: boolean): Busy | undefined {
    for (const entry of this.#inFlight.values()) {
      if (entry.message.app !== app) continue
      if (!looking || !isLook(entry.message.command)) return { label: describeCommand(entry.message.command), location: entry.message.location }
    }
    if (looking) return undefined
    for (const evaluating of this.#evaluating.values()) {
      if (evaluating.apps.includes(app)) return { label: 'test.evaluate()', location: evaluating.location }
    }
    for (const checking of [...this.#checking.values(), ...this.#reading.values()]) {
      if (checking.app === app) return { label: checking.label, location: checking.location }
    }
    return undefined
  }

  // The test file's own lanes never send such a command, so one that arrives came from a process that skipped them. It
  // goes nowhere near the page, and its refusal is the parent's own failure, which fails the test whatever the process
  // claims; an action's refusal is its failed event. What already runs goes on.
  #refuseConcurrent(message: CommandMessage, running: Busy, respond?: (result: CommandResult) => void): void {
    const { app, command, location } = message
    const refused = concurrentFailure(`sent ${describeCommand(command)} to ${app}`, running, location, 'Retest did not send it')
    this.#observed.push(refused)
    if (!isLook(command)) this.#writeAction(message, { ok: false, failure: refused }, this.#documentFields(app), { durationMs: 0 })
    this.#reply(message.id, { ok: false, failure: refused }, respond)
  }

  // A passed command's answer is written after every navigation that came before the command. A goto's, and a
  // failed command's, are written after the navigations noted before the answer: a goto names the page it opened,
  // and a failure names the page it was looked for on, which the frame may have opened while the command waited.
  async #execute(entry: InFlight, timeoutMs: number): Promise<void> {
    const { command, location, app } = entry.message
    let result: CommandResult
    try {
      result = await this.#run(entry, timeoutMs)
    } catch (error) {
      result = thrownResult(command, error)
    }
    // A command given only the time its test had left, whose time ran out, ran out of the test's: the test stops with
    // its own timeout, as its timer stops it, before the page's answer goes anywhere. The two clocks end together, and
    // the page's can answer first; the failure must not depend on which.
    if (entry.testBound && !result.ok && result.failure.class === 'timeout') await this.#testTimeUp()
    // R7: only a fill of a field its named exception allows may be set by script; any other said so is no real input.
    result = scriptedOutsideException(command, result)
    // A picker nobody waited for is answered by what this test file can call.
    result = withPickerAdvice(result, this.#options.playwright === true ? playwrightPickerAdvice : testPickerAdvice)
    // A dialog the page answered while the command ran is named in the failure, its text hidden as page text is.
    result = this.#popups.settled(app, withDialogText(result, (text) => this.#options.redactor?.redact(text) ?? text))
    entry.pageAnswer = result.ok ? result : { ok: false, failure: withLocation(result.failure, location) }
    // A timeout spent the command's budget already. Optional titles cannot delay the page's answer further.
    if (!result.ok && result.failure.class === 'timeout') this.#navigations.writeWaiting(app)
    const earlier = result.ok && !isNavigationKind(result.kind) ? entry.navigations : this.#navigations.waiting(app)
    if (earlier !== undefined) await earlier
    const named = isLook(command) ? undefined : await this.#stepPicture(app, entry)
    if (named !== undefined) entry.named = named
    this.#complete(entry)
  }

  // The step's picture, or why it has none: the test ran out of time, or was stopped.
  async #stepPicture(app: string, entry?: InFlight): Promise<((sequence: number) => void) | undefined> {
    if (this.#options.stepPictures === undefined) return undefined
    if (entry !== undefined) entry.answeredAt = monotonicClock()
    let noPicture: string | undefined
    if (this.#timedOut || this.#deadline?.reached === true) noPicture = 'The test ran out of time before a picture was taken.'
    else if (this.#revocation?.class === 'interrupted') noPicture = runStoppedNoPicture
    else if (this.#revocation !== undefined) noPicture = 'Retest stopped the test before a picture was taken.'
    return this.#options.stepPictures(app, noPicture)
  }

  // A command the page answered is recorded, then answered, once.
  #complete(entry: InFlight): void {
    const answer = entry.pageAnswer
    const { id, app } = entry.message
    if (answer === undefined || !this.#inFlight.delete(id)) return
    if (answer.ok && isNavigationKind(answer.kind) && 'url' in answer) this.#documents.set(app, openedDocument(answer))
    if (!answer.ok && lossClasses.has(answer.failure.class)) {
      this.#lossAnswer = answer.failure
      if (isLook(entry.message.command)) this.#lostLook ??= { app, failure: answer.failure }
    }
    this.#reportAction(entry, answer, commandPage(entry, answer, this.#documents.get(app)))
    this.#answer(entry, answer)
  }

  // As the test ends, a command the page answered that still waits for the navigations before it is recorded
  // with that answer, after those navigations, which are written at once.
  #completeAnswered(): void {
    const answered = [...this.#inFlight.values()].filter((entry) => entry.pageAnswer !== undefined)
    if (answered.length === 0) return
    this.#navigations.writeWaiting()
    for (const entry of answered) this.#complete(entry)
  }

  // A secret is read, within the command's own time, only once the page's current address, or the native app's
  // bundle id, may take it. What the test process's own checks refuse is refused again here, since it may send what
  // those checks never saw.
  async #run(entry: InFlight, budgetMs: number): Promise<CommandResult> {
    const { message, page, stop, commandToken } = entry
    if (entry.skipped !== undefined) return this.#skip(message, page, entry.skipped, { timeoutMs: budgetMs, signal: stop.signal })
    // The config's test id attribute is written into every test id step of a command to a web page, so the
    // runner's checks, its look before an action and the driver read it. The test's own records keep the command as the
    // test wrote it, so a look and the assertion on it still name one locator. A native app's test ids are not attributes.
    const testIdAttribute = this.#options.testIdAttribute
    const command = testIdAttribute === undefined || page instanceof NativePageAdapter ? message.command : withTestIdAttributeIn(message.command, testIdAttribute)
    // A command whose capability the page's driver did not declare never reaches the page (src/driver/capabilities.ts);
    // a locator form it lacks is named by the member that needs it.
    const forms = locatorFormUndeclared(page.capabilities, commandLocators(command))
    const problem = this.#popups.refusal(message.app, command) ?? commandProblem(command) ?? forms ?? undeclared(page.capabilities, commandCapabilities(command))
    if (problem !== undefined) {
      // A look the parent refuses is refused every time, so no check on it can pass: the refusal is the parent's own
      // failure, as an action's is through its event.
      if (isLook(command) && this.#revocation === undefined) this.#observed.push(withLocation(problem, message.location))
      return { ok: false, failure: problem }
    }
    // The parent holds every look while the page is on its way to another document, and looks itself before an
    // action on a driver that leaves it the look, holding it to one match and to R7 (before-action.ts). What is
    // left of the command's time then goes to the page.
    const deadline = new Deadline(budgetMs)
    const held = isLook(command) && (await awaitDocument(page, deadline, stop.signal))
    // R7: whether a click is a tap is asked of the page the action is for, every time, so a popup of a touch screen's page
    // taps too.
    entry.touch = await this.#touchOf(message.app, page, deadline.commandTimeoutMs)
    const looked = await lookBeforeAction({ page, command, deadline, signal: stop.signal, touch: entry.touch })
    if (!looked.ok) return { ok: false, failure: await this.#withNear(page, 'locator' in command && looked.failure.details?.['element'] !== 'target' ? command.locator : undefined, looked.failure) }
    // A command the parent did not hold goes with its whole time. An action it
    // looked before goes with what is left, and the page's failure then names the action's whole time (inWholeTime).
    const timeoutMs = held || looked.looked ? deadline.commandTimeoutMs : budgetMs
    const answered = (asking: Promise<CommandResult>): Promise<CommandResult> => this.#answered(command, page, stop.signal, asking)
    // An action goes to the page with the time it is handed; the guard's facts travel with the answer the page gave, and
    // go on the step's record. One the parent looked before goes through `sendLooked`, which looks again
    // while the page answers that the element changed since (`stale`), and names the action's whole time.
    // An action whose element the runner's look keyed goes to that element or to none.
    const looking: LookingPage = page
    const once = async (sent: BrowserCommand, handedMs: number, key?: string): Promise<CommandResult> => {
      const raw = key === undefined || looking.dispatchTo === undefined ? await page.execute(sent, handedMs, stop.signal, commandToken) : (await looking.dispatchTo(sent, key, handedMs, stop.signal, commandToken)).result
      entry.guard = page.inputGuardOf?.(raw)
      // A refusal the driver answered as facts is worded here, in its rule's form.
      return this.#answered(command, page, stop.signal, Promise.resolve(wordedAnswer(sent, raw)), looked.looked)
    }
    const touch = entry.touch
    const act = (sent: BrowserCommand, handedMs: number): Promise<CommandResult> =>
      looked.looked ? sendLooked({ page, command, deadline, signal: stop.signal, touch, ...(looked.key === undefined ? {} : { key: looked.key }) }, (ms, key) => once(sent, ms, key)) : once(sent, handedMs)
    if (command.kind === 'close') return this.#popups.close(message.app, message.location, () => answered(page.execute(command, timeoutMs, stop.signal, commandToken)))
    // An action the page takes otherwise than as `execute` takes it goes as every action does: through
    // `sendLooked` when the parent looked before it, so a `stale` answer is looked at again, held to the element
    // the parent judged.
    const actOtherwise = (send: (handedMs: number, key: string | undefined) => Promise<CommandResult>): Promise<CommandResult> =>
      looked.looked ? sendLooked({ page, command, deadline, signal: stop.signal, touch, ...(looked.key === undefined ? {} : { key: looked.key }) }, send) : send(timeoutMs, undefined)
    // `clear()` is the `fill('')` it is, through the same guard, recorded as the test wrote it.
    if (command.kind === 'clear') {
      const { locator } = command
      const cleared: BrowserCommand = { kind: 'fill', locator, value: '' }
      return actOtherwise(async (handedMs, key) => {
        const raw = key === undefined || looking.dispatchTo === undefined ? await page.execute(cleared, handedMs, stop.signal, commandToken) : (await looking.dispatchTo(cleared, key, handedMs, stop.signal, commandToken)).result
        entry.guard = page.inputGuardOf?.(raw)
        return this.#answered(command, page, stop.signal, Promise.resolve(asCleared(raw, locator)), looked.looked)
      })
    }
    // The commands only a driver that declares their capability takes, through its own member.
    if (isAdded(command)) {
      if (page.executeAdded === undefined) return { ok: false, failure: notAdded(page, command) }
      const executeAdded = page.executeAdded.bind(page)
      const added = command.kind === 'request' ? await this.#withSecrets(message.app, command, { timeoutMs, signal: stop.signal }) : command
      if ('failure' in added) return { ok: false, failure: added.failure }
      return actOtherwise(async (handedMs, key) => {
        const raw = await executeAdded(added, handedMs, stop.signal, commandToken, key)
        entry.guard = page.inputGuardOf?.(raw)
        return this.#answered(command, page, stop.signal, Promise.resolve(raw), looked.looked)
      })
    }
    if (command.kind === 'observeScreenshot') return this.#takePicture(message, command, timeoutMs, stop.signal)
    // Its answer is read as one of the closed list, as every action's is.
    if (command.kind === 'setViewportSize') return answered(resizeViewport(page, command, { timeoutMs, signal: stop.signal }))
    if (command.kind === 'swipe' || command.kind === 'nativeKeyboard' || command.kind === 'nativeAlert') {
      // Only a native app's driver declares these, so a page that reaches here is one: the page itself, not the runner's
      // types, says it takes them.
      return page instanceof NativePageAdapter ? answered(page.execute(command, timeoutMs, stop.signal)) : { ok: false, failure: notSupported(page.capabilities, { capability: commandCapabilities(command)[0] ?? 'swipe' }) }
    }
    if (command.kind === 'goto') {
      // A link from an inbox opens only once its origin is one it may open on; the page is given the address alone, with
      // the load state and the Referer the test asked for.
      const opened = typeof command.url === 'string' ? { ok: true as const, url: command.url } : this.#openLink(command.url)
      const options = { ...(command.waitUntil === undefined ? {} : { waitUntil: command.waitUntil }), ...(command.referer === undefined ? {} : { referer: command.referer }) }
      return opened.ok ? answered(page.execute({ kind: 'goto', url: opened.url, ...options }, timeoutMs, stop.signal, commandToken)) : { ok: false, failure: opened.failure }
    }
    if (command.kind === 'setInputFiles' || command.kind === 'setChooserFiles') return this.#giveFiles(command, (resolved) => act(resolved, timeoutMs))
    // R7: on a touch screen a click is a tap, decided here from the app's target, and the page sends what it is told. A
    // click a tap cannot be, of several presses, another button or a delay, is refused by name.
    const untappable = page.runnerLooks === true && touch ? tapRefusal(page.capabilities, command) : undefined
    if (untappable !== undefined) return { ok: false, failure: untappable }
    if (command.kind !== 'fill') return act(toldInput(page, command, touch), timeoutMs)
    const { locator, value } = command
    // Typed key by key at the caret, as pressSequentially types it, a secret through the same checks.
    const typing = { ...(command.sequentially === true ? { sequentially: true as const } : {}), ...(command.delay === undefined ? {} : { delay: command.delay }) }
    if (typeof value === 'string') return act({ kind: 'fill', locator, value, ...typing }, timeoutMs)
    const context: SecretFillContext = { app: message.app, ...destinationOf(page), timeoutMs, signal: stop.signal }
    const resolved = await this.#resolveFill(locator, value, context)
    if (!resolved.ok) return { ok: false, failure: resolved.failure }
    const ended = 'secret' in value ? this.#options.secretEntry?.(message.app) : undefined
    const result = await act({ ...resolved.command, ...typing }, deadline.commandTimeoutMs)
    ended?.(result)
    return result
  }

  // A step verify skips sends nothing. A secret it would have typed is read all the same, so the run's redactor knows it.
  async #skip({ command, app }: CommandMessage, page: OwnedPage, skipped: CommandResult, call: { timeoutMs: number; signal: AbortSignal }): Promise<CommandResult> {
    if (command.kind === 'fill' && typeof command.value !== 'string' && 'secret' in command.value) await this.#resolveFill(command.locator, command.value, { app, ...destinationOf(page), ...call })
    return skipped
  }

  // A driver's answer to an action is one of the closed list of the contract; any other is a fault of the driver, and the
  // test ends as Retest's own failure, never as the app's (src/driver/answers.ts). A look keeps its answer as it is.
  async #answered(command: PageCommand, page: OwnedPage, signal: AbortSignal, asking: Promise<CommandResult>, lookedFirst = false): Promise<CommandResult> {
    const result = await asking
    if (isLook(command)) return result
    const read = answerOf(command, result, { stopped: signal.aborted, lookedFirst })
    if (read.answer === 'fault') return { ok: false, failure: driverFault(describeCommand(command), result, page.capabilities) }
    // R4: a driver's own time that ran out once, as the driver says, its input was sent or may have been
    // leaves the action's outcome unknown, which is never the app's failure. One that sent nothing fails the step as a
    // timeout, and so does one that says nothing of its input.
    const said = result.ok ? undefined : inputSaid(result.failure)
    if (read.answer === 'timeout' && !result.ok && (said === 'sent' || said === 'unknown')) return { ok: false, failure: { ...result.failure, class: 'outcome_unknown' } }
    return result
  }

  // A screenshot look's picture stays in this process: the page takes it, it is kept until the look is served, and the
  // test process is told only its size and how it stands against its baseline. A look the attempt's pictures refuse is
  // refused every time, so no check on it can pass: the refusal is the parent's own failure.
  async #takePicture(message: CommandMessage, command: Extract<PageCommand, { kind: 'observeScreenshot' }>, timeoutMs: number, signal: AbortSignal): Promise<CommandResult> {
    const { screenshots } = this.#options
    const taken = screenshots === undefined ? { ok: false as const, refused: true as const, failure: failure('unsupported', 'This run takes no pictures for screenshot checks.') } : await screenshots.take(message.app, command, timeoutMs, signal)
    if (!taken.ok) {
      if (taken.refused === true && this.#revocation === undefined) this.#observed.push(withLocation(taken.failure, message.location))
      return { ok: false, failure: taken.failure }
    }
    if (taken.picture !== undefined) this.#pictures.set(message.id, taken.picture)
    return { ok: true, kind: 'observeScreenshot', observation: taken.look, ...(taken.page === undefined ? {} : { page: taken.page }) }
  }

  // A secret is read by the run's secrets, and a code by the run's inboxes; either says why it may not be typed. A test
  // with raw access is typed neither, before anything is read: its process holds the page and can read any field.
  #resolveFill(locator: LocatorRecipe, value: SecretRef | InboxCodeRef, context: SecretFillContext): Promise<FillResolution> {
    const { fillSecret, inbox, raw } = this.#options
    if (raw !== undefined) return Promise.resolve({ ok: false, failure: rawTestSecret('secret' in value ? `fill() of secret(${JSON.stringify(value.secret)})` : "fill() of an inbox message's code") })
    if ('secret' in value) return fillSecret === undefined ? Promise.resolve({ ok: false, failure: noSecrets(value.secret) }) : fillSecret({ kind: 'fill', locator, value }, context)
    return inbox === undefined ? Promise.resolve({ ok: false, failure: noInboxes(value.inbox) }) : inbox.fillCode({ kind: 'fill', locator, value }, context)
  }

  // R1: a request carries a secret only to an address the secret may go to, and follows no redirect, which could take
  // it elsewhere. A test with raw access is sent no secret, since its process can read the request.
  async #withSecrets(app: string, command: Extract<AddedCommand, { kind: 'request' }>, call: { readonly timeoutMs: number; readonly signal: AbortSignal }): Promise<AddedCommand | { failure: Failure }> {
    const { secrets = [], ...options } = command.options ?? {}
    const [first] = secrets
    if (first === undefined) return command
    const { requestSecret, raw } = this.#options
    if (raw !== undefined) return { failure: rawTestSecret(`a request with secret(${JSON.stringify(first.secret)})`) }
    if (requestSecret === undefined) return { failure: noSecrets(first.secret) }
    for (const { part, name, secret } of secrets) {
      const value = await requestSecret(app, secret, command, call)
      if (typeof value !== 'string') return { failure: value }
      options[part] = { ...options[part], [name]: value }
    }
    return { ...command, options: { ...options, maxRedirects: 0 } }
  }

  #openLink(reference: InboxLinkRef): LinkResolution {
    const { inbox, raw } = this.#options
    // A link can carry a token in its address, which a test with raw access could read from the page.
    if (raw !== undefined) return { ok: false, failure: rawTestSecret('goto() of a link from an inbox') }
    return inbox === undefined ? { ok: false, failure: noInboxes(reference.inbox) } : inbox.openLink(reference)
  }

  // An action is reported once: by the page's answer, or as unknown when the page gave none in time.
  #reportAction(entry: InFlight, result: CommandResult, page: PageFields): void {
    const { command, callTimeoutMs } = entry.message
    if (isLook(command) || entry.reported) return
    entry.reported = true
    // A command answered after the parent stopped the test failed because of that stop, which is already observed.
    if (!result.ok && this.#revocation === undefined) this.#observed.push(result.failure)
    if (!result.ok) this.#options.mutation?.failed(this.#hookSteps.has(entry.message.stepId ?? ''))
    const timing = callTimeoutMs === undefined ? {} : { timeoutMs: entry.timeoutMs, callTimeoutMs }
    this.#writeAction(entry.message, result, page, { durationMs: elapsedMs(entry.startedAt, () => entry.answeredAt ?? monotonicClock()), ...timing }, { guard: entry.guard, touch: entry.touch, named: entry.named, skipped: entry.skipped !== undefined })
  }

  #writeAction(message: CommandMessage, result: CommandResult, page: PageFields, timing: { durationMs: number; timeoutMs?: number; callTimeoutMs?: number }, asked: { readonly guard?: InputGuardFacts | undefined; readonly touch?: boolean; readonly named?: ((sequence: number) => void) | undefined; readonly skipped?: boolean } = {}): void {
    const { command, location, stepId, app } = message
    if (isLook(command)) return
    const { guard } = asked
    if (guard !== undefined && !guard.inPlace) this.#unguardedSteps += 1
    if (result.ok) for (const found of commandLocators(command)) this.#matched.add(app, found)
    const touch = asked.touch === true || this.#options.touch?.has(app) === true
    const fields = {
      testId: this.#options.testId,
      attemptId: this.#options.attemptId,
      ...(stepId === undefined ? {} : { stepId }),
      session: app,
      sessionId: formatSessionId(this.#options.attemptId, app),
      command: recordedKind(command.kind, result, touch),
      ...('locator' in command && command.locator !== undefined ? { locator: command.locator } : {}),
      ...page,
      durationMs: timing.durationMs,
      ...(location === undefined ? {} : { location }),
      ...actionDetails(command, result, touch),
      ...(timing.timeoutMs === undefined || timing.callTimeoutMs === undefined ? {} : { timeoutMs: timing.timeoutMs, callTimeoutMs: timing.callTimeoutMs }),
      ...guardFields(guard),
      ...(asked.skipped === true ? { skipped: true as const } : {}),
    }
    this.#options.emit(result.ok ? { type: 'action.completed', ...fields } : { type: 'action.failed', ...fields, failure: result.failure }, undefined, asked.named)
  }

  // The budget the run gives a command of this kind; a look's is the test process's to choose, within the test's time.
  #budgetOf(command: PageCommand): number {
    const { timeouts } = this.#options
    if (command.kind.startsWith('observe')) return timeouts.test
    return isNavigationKind(command.kind) ? timeouts.navigation : timeouts.action
  }

  // A look of the parent's own check is answered to that check even once the test is over, so the check always ends, but
  // then it is no longer served: nothing is written of it after the test's end.
  #answer(entry: InFlight, result: CommandResult): void {
    if (entry.answered) return
    if (this.#report !== undefined) {
      if (entry.respond === undefined) return
      entry.answered = true
      return entry.respond(this.#redacted(result))
    }
    entry.answered = true
    const served = this.#serve(entry, this.#redacted(result), entry.page instanceof NativePageAdapter && result.ok && result.kind === 'observe' ? entry.page.lookFor(result.observation) : undefined)
    if (entry.respond !== undefined) return entry.respond(served)
    this.#options.process.send({ type: 'command-result', id: entry.message.id, result: served })
  }

  #reply(id: number, result: CommandResult, respond: ((result: CommandResult) => void) | undefined): void {
    if (respond !== undefined) return respond(this.#redacted(result))
    this.#send(id, result)
  }

  #send(id: number, result: CommandResult): void {
    this.#options.process.send({ type: 'command-result', id, result: this.#redacted(result) })
  }

  // Page text, a URL or a failure may quote a secret value the page showed, so the child gets it redacted.
  #redacted(result: CommandResult): CommandResult {
    return this.#options.redactor?.redactCommandResult(result) ?? result
  }

  // A look the page answered is written down, as the test process receives it, before the answer goes; the
  // id and the session it carries are how an assertion names it.
  #serve(entry: InFlight, result: CommandResult, nativeLook?: NativeLook): CommandResult {
    const { command, app, stepId } = entry.message
    if (result.ok && result.kind === 'observePage' && command.kind === 'observePage') return this.#servePage(app, result)
    if (result.ok && result.kind === 'observeLayout' && command.kind === 'observeLayout') return this.#serveLayout(entry, command, result)
    if (result.ok && result.kind === 'observeScreenshot' && command.kind === 'observeScreenshot') return this.#servePicture(entry, command, result)
    if (!result.ok || result.kind !== 'observe' || command.kind !== 'observe') return result
    const { locator } = command
    const { observation } = result
    const page = commandPage(entry, result, this.#documents.get(app))
    const { testId, attemptId } = this.#options
    const sessionId = formatSessionId(attemptId, app)
    const observationId = this.#observations.serve({ app, sessionId, locator, observation, ...page })
    if (observation.count > 0) this.#matched.add(app, locator)
    if (nativeLook !== undefined && entry.page instanceof NativePageAdapter) this.#nativeLooks.set(observationId, { page: entry.page, look: nativeLook })
    const native = nativeLook === undefined ? {} : { native: { generation: nativeLook.reference.generation, selected: nativeLook.observation.selected, ...(nativeLook.matches.length === 1 && nativeLook.matches[0] !== undefined ? { element: describeElement(nativeLook.matches[0], nativeLook.tree.platform) } : {}) } }
    const step = stepId === undefined ? {} : { stepId }
    const waited = result.waitedMs === undefined ? {} : { waitedMs: result.waitedMs }
    this.#options.emit({ type: 'observation', testId, attemptId, ...step, session: app, observationId, sessionId, locator, ...page, observed: observedRecord(observation), ...native, durationMs: elapsedMs(entry.startedAt), ...waited })
    return { ...result, observationId, sessionId }
  }

  // A look at the page itself is kept for the assertion that names it, which records its address and title. Its looks
  // have no event of their own, since an observation event is a look at a locator's elements. It is kept redacted, as
  // the test process receives it, so the parent judges what the test process saw.
  #servePage(app: string, result: Extract<CommandResult, { kind: 'observePage' }>): CommandResult {
    const sessionId = formatSessionId(this.#options.attemptId, app)
    const { baseUrl } = result
    const observation = this.#options.redactor?.redactPageLook(result.observation) ?? cleanedLook(result.observation)
    const observationId = this.#observations.serve({ app, sessionId, page: baseUrl === undefined ? observation : { ...observation, baseUrl } })
    return { ...result, observation, observationId, sessionId }
  }

  // A layout look is kept for the assertion that names it, which records what it measured, with the elements and the
  // words the look was asked to measure, so the parent can tell a look made for one check from a look made for another.
  // Like a look at the page, it has no event of its own, since an observation event lists a locator's matches.
  #serveLayout(entry: InFlight, command: Extract<PageCommand, { kind: 'observeLayout' }>, result: Extract<CommandResult, { kind: 'observeLayout' }>): CommandResult {
    const { app } = entry.message
    const sessionId = formatSessionId(this.#options.attemptId, app)
    const page = commandPage(entry, result, this.#documents.get(app))
    const request = layoutRequestOf(command)
    const observationId = this.#observations.serve({ app, sessionId, request, layout: result.observation, ...page })
    return { ...result, observationId, sessionId }
  }

  // A screenshot look is kept for the assertion that names it, as a layout look is, with the element, the name and the
  // threshold it was taken for; its picture stays with the attempt's pictures. It has no event of its own.
  #servePicture(entry: InFlight, command: Extract<PageCommand, { kind: 'observeScreenshot' }>, result: Extract<CommandResult, { kind: 'observeScreenshot' }>): CommandResult {
    const { app, id } = entry.message
    const sessionId = formatSessionId(this.#options.attemptId, app)
    const page = commandPage(entry, result, this.#documents.get(app))
    const { locator, name, threshold } = command
    const request = { ...(locator === undefined ? {} : { locator }), name, ...(threshold === undefined ? {} : { threshold }), ...pictureOptionsOf(command) }
    const observationId = this.#observations.serve({ app, sessionId, picture: request, screenshot: result.observation, ...page })
    const picture = this.#pictures.get(id)
    this.#pictures.delete(id)
    this.#options.screenshots?.keep({ observationId, app, command, look: result.observation, picture })
    return { ...result, observationId, sessionId }
  }

  // The page's own answer when it gave one. An action it never answered may have taken effect.
  #lossFailure(reason: string): Failure {
    const action = [...this.#inFlight.values()].find((entry) => !entry.message.command.kind.startsWith('observe'))
    if (action !== undefined) {
      const { command, location } = action.message
      const unknown = unanswered(`The browser was lost during ${describeCommand(command)}, which had not answered ${abortGraceMs} ms later, so whether it took effect is unknown. ${reason}`, location)
      this.#reportAction(action, { ok: false, failure: unknown }, this.#documentFields(action.message.app))
      return unknown
    }
    // A look the page never answered is where the test was when the browser went; with nothing in flight, the check that
    // was between its looks, or else the last command the test sent.
    const looking = [...this.#inFlight.values()].find((entry) => isLook(entry.message.command))
    const where = looking?.message.location ?? this.#looking?.location ?? this.#lastLocation
    return this.#lossAnswer ?? failure('session_lost', `The browser was lost: ${reason}`, where)
  }

  // An assertion is written only as the parent judged it; one the parent cannot accept ends the test.
  #childEvent(event: ChildEvent): void {
    if (!this.#isOwn(event)) return this.#violation(`sent ${event.type} for an inactive test attempt`)
    // R2: a step a hook or a fixture ran, and every step inside it, holds checks that are not the test's own.
    const hook = event.type === 'step.started' ? (event.hook ?? this.#hookSteps.get(event.parentStepId ?? '')) : undefined
    if (hook !== undefined && event.type === 'step.started') this.#hookSteps.set(event.stepId, hook)
    if (hook !== undefined && event.type === 'step.started') this.#openHooks.add(event.stepId)
    if (event.type === 'step.finished') this.#openHooks.delete(event.stepId)
    if (event.type !== 'assertion.passed' && event.type !== 'assertion.failed') return this.#options.emit(event, 'child')
    this.#writeAssertion(event, 'child')
  }

  // The parent makes each check of the page itself: it looks, judges each look and looks again until the check passes or
  // its time runs out, as the test file's process once did, writes the assertion as its own, and answers how it ended.
  // The process only says what to check and for how long. A check holds its app as a look does, so no action runs there
  // until it ends, and its time is cut to what the test has left.
  #check(message: CheckMessage): void {
    if (!this.#isOwn(message)) return this.#violation('sent a check for an inactive test attempt')
    const { id, app, check, locator, location } = message
    if (this.#checking.has(id) || this.#inFlight.has(id) || this.#evaluating.has(id) || this.#inboxReads.has(id)) return this.#violation(`sent check ${id} again while the first was still running`)
    if (!this.#options.pages.has(app) && !this.#popupPages.has(app)) return this.#violation(`sent a check for the app ${JSON.stringify(app)}, which this test does not use`)
    const problem = checkRecordProblem(check) ?? checkShapeProblem(check, locator)
    if (problem !== undefined) return this.#violation(`sent a check Retest cannot make: ${problem}`)
    if (this.#deadline?.reached === true) this.#runOutOfTime()
    const refusal = this.#report === undefined ? this.#revocation : failure('usage', 'No test is running, so Retest checked nothing.')
    if (refusal !== undefined) return this.#answerCheck(id, { ok: false, failure: withLocation(refusal, location) })
    // A check whose look needs a fact this page does not read is refused by name before any look.
    const unread = lookFactsRefusal(check, locator, (this.#options.pages.get(app) ?? this.#popupPages.get(app))?.capabilities)
    // An ARIA snapshot named by its baseline compares with the file read here, whatever the process sent with the name.
    const baseline = check.matcher === 'toMatchAriaSnapshot' && !('text' in check) ? (this.#options.screenshots?.ariaBaseline(check.name) ?? { failure: failure('unsupported', 'This run keeps no baselines.') }) : undefined
    const unmade = unread ?? (baseline !== undefined && 'failure' in baseline ? baseline.failure : undefined)
    if (unmade !== undefined) {
      const refused = withLocation(unmade, location)
      this.#observed.push(refused)
      // A missing baseline is the check's own verdict, so `expect.soft` goes on after it, as after a missing picture.
      return this.#answerCheck(id, { ok: false, failure: refused, ...(message.soft === true && refused.class === 'check_failed' ? { soft: true as const } : {}) })
    }
    const label = `expect(${locator === undefined ? 'page' : describeLocator(locator)}).${check.matcher}()`
    const running = this.#busyWith(app, true)
    if (running !== undefined) {
      const refused = concurrentFailure(`asked for ${label} on ${app}`, running, location, 'Retest did not make it')
      this.#observed.push(refused)
      return this.#answerCheck(id, { ok: false, failure: refused })
    }
    this.#checking.set(id, { app, label, location })
    const deadline = this.#deadline
    const timeoutMs = deadline === undefined ? message.timeoutMs : Math.min(message.timeoutMs, deadline.remainingMs)
    const { testId, attemptId } = this.#options
    const compared = baseline === undefined || 'failure' in baseline || baseline.text === undefined ? check : { ...check, text: baseline.text }
    const request = { testId, attemptId, stepId: message.stepId, app, check: compared, locator, timeoutMs, location, soft: message.soft === true }
    void runCheck(request, { look: (command, lookMs) => this.#look(message, command, lookMs), time: hostTime }).then(
      async (checked) => {
        const outcome = baseline !== undefined && 'path' in baseline && baseline.text === undefined ? this.#writeAria(checked, { app, path: baseline.path, stepId: message.stepId, location }) : checked
        const named = await this.#stepPicture(app)
        const { failure: found, assertion } = outcome
        const looked = found?.class === 'not_found' && assertion.type === 'assertion.failed' && assertion.observationId !== undefined
        const page = this.#options.pages.get(message.app) ?? this.#popupPages.get(message.app)
        const near = looked ? await this.#withNear(page, locator, found) : undefined
        const settled = near === undefined || near === found || assertion.type !== 'assertion.failed' ? outcome : { ...outcome, failure: near, assertion: { ...assertion, failure: near } }
        this.#settleCheck(message, settled, named)
      },
      (error: unknown) => {
        this.#checking.delete(id)
        const broken = failure('test_error', `Retest could not make the check ${label}: ${errorMessage(error)}`, location)
        if (this.#report !== undefined) return
        this.#observed.push(broken)
        this.#answerCheck(id, { ok: false, failure: broken })
      },
    )
  }

  // A passed check in a run that writes ARIA baselines writes the tree its assertion recorded. An empty tree proves nothing
  // and a cut one never matches, so neither is written, and each fails the check, as a baseline Retest could not write does.
  #writeAria(outcome: CheckOutcome, written: Pick<BaselineSource, 'app' | 'path' | 'stepId' | 'location'>): CheckOutcome {
    const { assertion } = outcome
    const tree = assertion.type === 'assertion.passed' ? assertion.actual : null
    const name = assertion.check?.matcher === 'toMatchAriaSnapshot' && 'name' in assertion.check ? assertion.check.name : undefined
    if (tree === null || name === undefined || assertion.observationId === undefined) return outcome
    const unwritten = tree.text === '' ? ['is empty', 'An empty tree proves nothing: check an element that holds something.'] : tree.truncated ? [`has ${tree.length} characters, past the ${tree.text.length} Retest keeps`, 'Check a smaller part of the page.'] : undefined
    const problem = unwritten === undefined ? this.#options.screenshots?.writeAria({ ...written, name, tree: quoteAriaBaseline(tree.text), observationId: assertion.observationId }) : failure('usage', `The ARIA tree ${unwritten[0]}, so Retest wrote no baseline at ${written.path}. ${unwritten[1]}`)
    if (problem === undefined) return outcome
    const failed = withLocation(problem, written.location)
    return { assertion: { ...assertion, type: 'assertion.failed', failure: failed }, failure: failed, soft: false }
  }

  // One look of the parent's own check, sent as the test process's looks are, under an id no process sends, and answered
  // to the check alone.
  #look(owner: LookOwner, command: PageCommand, timeoutMs: number): Promise<CommandResult> {
    const { promise, resolve } = Promise.withResolvers<CommandResult>()
    this.#ownLooks++
    const { testId, attemptId, app, location, stepId } = owner
    this.#command({ type: 'command', testId, attemptId, id: -this.#ownLooks, app, command, timeoutMs, ...(location === undefined ? {} : { location }), ...(stepId === undefined ? {} : { stepId }) }, resolve)
    return promise
  }

  // After a not_found failure, take one extra look for near-match candidates without emitting an observation.
  async #withNear(page: OwnedPage | undefined, locator: LocatorRecipe | undefined, problem: Failure): Promise<Failure> {
    const budget = this.#deadline === undefined ? 1000 : Math.min(1000, this.#deadline.remainingMs)
    if (problem.class !== 'not_found' || locator === undefined || nearRequestFor(locator) === undefined) return problem
    if (page?.runnerLooks !== true || this.#report !== undefined || this.#revocation !== undefined || budget < 50) return problem
    const target = locator.by === 'testId' && locator.attribute === undefined && this.#options.testIdAttribute !== undefined ? { ...locator, attribute: this.#options.testIdAttribute } : locator
    try {
      const answer = await page.execute({ kind: 'observe', locator: target, near: true }, budget)
      const near = answer.ok && answer.kind === 'observe' && answer.observation.count === 0 ? notFoundNearDetails(locator, this.#options.redactor?.redactObservation(answer.observation) ?? answer.observation) : {}
      // A hint is found in any letter case, so one that holds a secret's value in another case is dropped, not shown.
      const shown = Object.values(near).some((hint) => this.#options.redactor?.holdsValue(hint, false) === true) ? {} : near
      return Object.keys(shown).length === 0 ? problem : { ...problem, details: { ...problem.details, ...shown } }
    } catch { return problem }
  }

  // A check that ended is written as the parent judged it, and the process hears how it ended: a pass, or the parent's own
  // failure, which may say more than the looks alone, as when the browser was lost while it looked. Only a failure that is
  // still the check's own verdict keeps `expect.soft`'s leave to go on.
  #settleCheck(message: CheckMessage, { assertion, failure: problem, soft }: CheckOutcome, named: ((sequence: number) => void) | undefined): void {
    this.#checking.delete(message.id)
    if (this.#report !== undefined) return
    const written = this.#writeAssertion(assertion, 'parent', named)
    if (written === undefined) return
    if (written.type === 'assertion.passed') return this.#answerCheck(message.id, { ok: true })
    this.#answerCheck(message.id, { ok: false, failure: written.failure, ...(soft && written.failure.class === problem?.class ? { soft: true as const } : {}) })
  }

  // Every failure the process hears is redacted here once, the refusals that name a locator or a read among them.
  #answerCheck(id: number, answer: CheckAnswer): void {
    this.#options.process.send({ type: 'check-result', id, answer: answer.ok ? answer : { ...answer, failure: this.#options.redactor?.redactFailure(answer.failure) ?? answer.failure } })
  }

  // A read of the page or of an element, or a wait, which the parent makes itself as it makes a check. It looks
  // through looks it serves and records (R6), each held while a document is on its way, holds its app as a look
  // does, so no action runs there until it ends, and keeps inside the test's time. A read that failed is the parent's own
  // failure, which fails the test whatever the process does with it, as an action's failure does. Only the value goes to
  // the process, redacted as page text is.
  #read(message: ReadMessage): void {
    if (!this.#isOwn(message)) return this.#violation('sent a read for an inactive test attempt')
    const { id, app, request, location } = message
    if (this.#reading.has(id) || this.#checking.has(id) || this.#inFlight.has(id) || this.#evaluating.has(id) || this.#inboxReads.has(id)) return this.#violation(`sent read ${id} again while the first was still running`)
    const page = this.#options.pages.get(app) ?? this.#popupPages.get(app)
    if (page === undefined) return this.#violation(`sent a read for the app ${JSON.stringify(app)}, which this test does not use`)
    const problem = readRequestProblem(request)
    if (problem !== undefined) return this.#violation(`sent a read Retest cannot make: ${problem}`)
    if (this.#deadline?.reached === true) this.#runOutOfTime()
    const refusal = this.#report === undefined ? this.#revocation : failure('usage', 'No test is running, so Retest read nothing.')
    if (refusal !== undefined) return this.#answerRead(id, { ok: false, failure: withLocation(refusal, location) })
    const label = describeRead(request)
    const unsupported = readRefusal(request, page.capabilities)
    if (unsupported !== undefined) {
      const refused = withLocation(unsupported, location)
      this.#observed.push(refused)
      return this.#answerRead(id, { ok: false, failure: refused })
    }
    const running = this.#busyWith(app, true)
    if (running !== undefined) {
      const refused = concurrentFailure(`asked for ${label} on ${app}`, running, location, 'Retest did not read it')
      this.#observed.push(refused)
      return this.#answerRead(id, { ok: false, failure: refused })
    }
    this.#reading.set(id, { app, label, location })
    const deadline = this.#deadline
    const timeoutMs = deadline === undefined ? message.timeoutMs : Math.min(message.timeoutMs, deadline.remainingMs)
    void runRead(request, timeoutMs, { look: (command, lookMs) => this.#look(message, command, lookMs), time: hostTime }).then(
      async (answer) => this.#settleRead(message, !answer.ok && request.kind === 'element' ? { ok: false, failure: await this.#withNear(page, request.locator, answer.failure) } : answer),
      (error: unknown) => this.#settleRead(message, { ok: false, failure: failure('test_error', `Retest could not run ${label}: ${errorMessage(error)}`) }),
    )
  }

  #settleRead(message: ReadMessage, answer: ReadAnswer): void {
    this.#reading.delete(message.id)
    if (this.#report !== undefined) return
    if (answer.ok) return this.#answerRead(message.id, answer)
    const shown = withLocation(this.#options.redactor?.redactFailure(answer.failure) ?? answer.failure, message.location)
    if (this.#revocation === undefined) this.#observed.push(shown)
    this.#answerRead(message.id, { ok: false, failure: shown })
  }

  #answerRead(id: number, answer: ReadAnswer): void {
    this.#options.process.send({ type: 'read-result', id, answer: answer.ok ? answer : { ok: false, failure: this.#options.redactor?.redactFailure(answer.failure) ?? answer.failure } })
  }

  // An assertion the parent writes: one the test process sent (`child`), or one of the parent's own checks (`parent`), whose
  // failure the parent saw for itself and which is always the parent's record. It is judged on the look it names before it
  // is written, and undefined is answered when the parent could not accept it, which ends the test.
  #writeAssertion(event: Extract<ChildEvent, { type: 'assertion.passed' | 'assertion.failed' }>, sentBy: EventOrigin, named?: (sequence: number) => void): AssertionRecord | undefined {
    // An assertion that names no app looks at the test's first one, as in the single-app mode. One that names an app
    // the test does not have names a session that never existed.
    if (event.session !== undefined && !this.#options.pages.has(event.session) && !this.#popupPages.has(event.session)) {
      this.#violation(`sent ${event.type} for the app ${JSON.stringify(event.session)}, which this test does not use`)
      return undefined
    }
    const [firstApp] = this.#options.pages.keys()
    const app = event.session ?? firstApp
    const looked = app === undefined ? {} : { sessionId: formatSessionId(this.#options.attemptId, app), ...this.#documentFields(app) }
    const native = event.observationId === undefined ? undefined : this.#nativeLooks.get(event.observationId)
    let assertion = event
    // A native look is judged on the tree the parent read, which can also show the reference stale or the check one the
    // platform cannot make; the parent's failure then stands in for any verdict the process sent, a pass included.
    let nativeFailure: Failure | undefined
    if (native !== undefined && event.check !== undefined && !isPageCheck(event.check) && !isLayoutCheck(event.check) && !isScreenshotCheck(event.check) && event.locator !== undefined) {
      const rule = locatorCheck(event.check)
      const unsupported = native.page.native.checkReference(native.look.reference) ?? unsupportedCheck(event.check, native.look.matches, event.locator, native.look.tree.platform)
      // A look that matched nothing agrees with the process's not_found, and one that matched several with its ambiguous.
      // The process's words say so, and they stand as on a browser.
      const { count } = native.look.observation
      const agreed = event.type === 'assertion.failed' && ((event.failure.class === 'not_found' && count === 0) || (event.failure.class === 'ambiguous' && count > 1))
      if (unsupported !== undefined || (!agreed && !rule.passes(native.look.observation))) {
        const element = native.look.matches[0]
        const description = element === undefined ? undefined : describeElement(element, native.look.tree.platform)
        const note = textCheckNote(event.check, native.look.matches, native.look.tree.platform)
        nativeFailure = unsupported ?? failure('check_failed', `${rule.mismatch(native.look.observation, describeCommand({ kind: 'observe', locator: event.locator }))}${description === undefined ? '' : ` Element: ${description}.`}${note === undefined ? '' : ` ${note}`}`)
        assertion = event.type === 'assertion.failed' ? event : { ...event, type: 'assertion.failed', failure: nativeFailure }
      }
    }
    // What a picture showed and the files a comparison left are the parent's to write, never the process's to claim.
    const { screenshot: _claimedScreenshot, attachments: _claimedAttachments, ...sent } = assertion
    const judged = this.#observations.judge(sent, { app, ...looked })
    if (!judged.ok) {
      if (sent.type === 'assertion.passed') this.#refusePass(judged.problem)
      else this.#violation(judged.problem)
      return undefined
    }
    const verdict = this.#settlePicture(this.#parentVerdict(judged.event, { app, check: event.check, nativeFailure }), event.check)
    const { event: recorded, seen } = verdict
    const own = sentBy === 'parent'
    const origin = own ? 'parent' : verdict.origin
    const hook = this.#hookSteps.get(recorded.stepId ?? '')
    // A class the parent did not see, and that would make the test ours rather than the app's, stays the process's claim.
    // A failed check of an afterAll hook is the file's, as the process reports it, not the failure of the test after it.
    if (recorded.type === 'assertion.failed' && hook !== 'afterAll' && (own || seen || !isOurs(recorded.failure))) this.#observed.push(recorded.failure)
    this.#assertionsSeen++
    const owned = hook === undefined
    // A check of a value once a download reached the test checks the file the page gave, as a check of the page does.
    if (recorded.type === 'assertion.passed') this.#checks[recorded.judgedBy !== 'parent' && !this.#downloaded ? 'value' : owned ? 'page' : 'hooks']++
    if (recorded.type === 'assertion.passed') this.#options.mutation?.passed(recorded.durationMs, owned && recorded.judgedBy === 'parent', owned && event.check?.matcher === 'toHaveSent' && event.check.request.status === undefined && event.check.not !== true)
    else this.#options.mutation?.failed(!owned)
    if (owned && recorded.type === 'assertion.passed' && recorded.judgedBy === 'parent' && app !== undefined) {
      const page = this.#options.pages.get(app) ?? this.#popupPages.get(app)
      const label = recorded.locator === undefined && recorded.neverMatched === true ? (recorded.expected === null ? recorded.matcher : `${recorded.matcher}(${recorded.expected.text})`) : undefined
      this.#passedChecks.push({ app, locator: recorded.locator, ...(label === undefined ? {} : { label }), location: recorded.location, neverMatched: recorded.neverMatched === true, madeUpBy: page?.madeUpDocument?.() })
      const { check } = event
      if (check !== undefined && recorded.locator !== undefined && page?.inputRequests?.unanswered === true && !isPageCheck(check) && !isLayoutCheck(check) && !isScreenshotCheck(check)) this.#passedElements.push({ app, check, locator: recorded.locator, location: recorded.location, inputs: page.inputRequests.inputs })
    }
    this.#looking = undefined
    this.#options.emit(recorded, origin, named)
    this.#checkReported?.resolve()
    return recorded
  }

  // Whose failure leads a failed check, and whether the parent saw it for itself. A loss the parent saw while the check
  // looked leads, since it cut the check short, and so does the parent's own stop of a check it cut short. Otherwise the
  // parent's own rule on the look the check names decides: where it fails, the parent's failure leads and the process's
  // follows in `also`, so a process can never turn a failure the parent saw into a loss, a setup failure, a timeout or any
  // other class. A web check whose process sent one of the classes a poller gives a check its time ran out on keeps the
  // process's words, which say how long it looked: each of them fails the test on the app, with the same status and exit
  // code. A native check's failure is always the parent's, since only the parent's tree read names the element. With no
  // look, or a look the check passes on, the process's failure stands as its claim.
  #parentVerdict(event: AssertionRecord, { app, check, nativeFailure }: { app: string | undefined; check: CheckRecord | undefined; nativeFailure: Failure | undefined }): { event: AssertionRecord; origin: EventOrigin; seen: boolean } {
    const lost = this.#lostCheck(event, app)
    if (lost.origin === 'parent') return { ...lost, seen: true }
    const stopped = this.#stoppedCheck(event, app)
    if (stopped !== undefined) return { event: stopped, origin: 'parent', seen: true }
    if (event.type !== 'assertion.failed') return { event, origin: 'child', seen: false }
    const own = nativeFailure ?? (event.observationId === undefined || check === undefined ? undefined : this.#observations.lookFailure(event.observationId, check))
    if (own === undefined) return { event, origin: 'child', seen: false }
    if (nativeFailure === undefined && checkClasses.has(event.failure.class)) return { event, origin: 'child', seen: true }
    return { event: { ...event, failure: withAlso(withLocation(own, event.location), [event.failure]) }, origin: 'parent', seen: true }
  }

  // A judged screenshot assertion leaves its pictures in the run folder when it failed, or writes its baseline when it
  // passed in a run that updates them. A baseline the run could not write fails the assertion with the parent's own
  // failure, which leads whatever the process said.
  #settlePicture(verdict: { event: AssertionRecord; origin: EventOrigin; seen: boolean }, check: CheckRecord | undefined): { event: AssertionRecord; origin: EventOrigin; seen: boolean } {
    const { event } = verdict
    const { screenshots } = this.#options
    if (screenshots === undefined || check === undefined || !isScreenshotCheck(check) || event.observationId === undefined) return verdict
    const step = event.stepId === undefined ? {} : { stepId: event.stepId }
    const place = event.location === undefined ? {} : { location: event.location }
    const settled = screenshots.settle({ passed: event.type === 'assertion.passed', check, observationId: event.observationId, ...step, ...place })
    const attached = settled.attachments === undefined ? event : { ...event, attachments: settled.attachments }
    if (settled.failure === undefined) return { ...verdict, event: attached }
    const failed = withLocation(settled.failure, event.location)
    if (attached.type === 'assertion.failed') return { event: { ...attached, failure: withAlso(failed, [attached.failure]) }, origin: 'parent', seen: true }
    const { judgedBy: _judgedBy, type: _type, ...fields } = attached
    return { event: { ...fields, type: 'assertion.failed', failure: failed }, origin: 'parent', seen: true }
  }

  // A check that failed because the browser was lost while it looked is the parent's own record, since the parent saw
  // the loss: the loss leads, at the check's place, and anything else the process says of it follows. Its matcher, its
  // expected text and the look it rests on are what the parent judged, as for a check whose look answered.
  #lostCheck(event: AssertionRecord, app: string | undefined): { event: AssertionRecord; origin: EventOrigin } {
    const lost = this.#lostLook
    if (lost === undefined || event.type !== 'assertion.failed' || app !== lost.app || !lossClasses.has(event.failure.class)) return { event, origin: 'child' }
    this.#lostLook = undefined
    return { event: { ...event, failure: withAlso(withLocation(lost.failure, event.location), [event.failure]) }, origin: 'parent' }
  }

  // A check the parent's stop cut short failed because of the stop, which the parent saw: the stop leads, at the check's
  // place, and what the process says of it follows, as for a loss. The earlier look it names is not judged, since a
  // check that misses a look looks again and this one was stopped before it could. A check was cut short when the stop
  // answered or refused one of its looks, whatever class its process then gives it: a check whose time was cut to the
  // test's sees its own time run out with the test's, and reports the look before as a failed check. A check that failed
  // as interrupted was cut short too: that is how the process ends a check whose look it refused itself once it was told
  // to stop. A check that ended on its own before the stop reached it keeps its process's failure.
  #stoppedCheck(event: AssertionRecord, app: string | undefined): AssertionRecord | undefined {
    const reason = this.#revocation
    if (reason === undefined || event.type !== 'assertion.failed') return undefined
    const index = this.#stoppedLooks.findIndex((look) => look.app === app && sameLocation(look.location, event.location))
    if (index === -1 && event.failure.class !== 'interrupted') return undefined
    if (index !== -1) this.#stoppedLooks.splice(index, 1)
    this.#stoppedChecks.push(event.failure)
    return { ...event, failure: withAlso(withLocation(reason, event.location), [event.failure]) }
  }

  // The parent captures the evidence and asks the judge itself; the test file's process only says what to judge, and
  // its own time bounds the check. An answer that comes once the test is over or stopped goes nowhere.
  #evaluate(message: EvaluateMessage): void {
    if (!this.#isOwn(message)) return this.#violation('sent an evaluation for an inactive test attempt')
    if (this.#evaluating.has(message.id) || this.#inFlight.has(message.id)) return this.#violation(`sent evaluation ${message.id} again while the first request was still running`)
    if (this.#deadline?.reached === true) this.#runOutOfTime()
    const { evaluations, process } = this.#options
    const refusal = this.#report === undefined ? this.#revocation : failure('usage', 'No test is running, so Retest judged nothing.')
    if (refusal !== undefined || evaluations === undefined) {
      const reason = withLocation(refusal ?? failure('evaluation_error', 'This run cannot run AI checks.'), message.location)
      // A check refused because the run has no judges is the parent's own refusal, so the class it gave stands when the
      // test reports it back; a check refused because the test is over is covered by the verdict.
      if (refusal === undefined) this.#observed.push(reason)
      process.send({ type: 'evaluation-result', id: message.id, answer: refusedAnswer(message.call.mode, reason) })
      return
    }
    // A check that captures an app's page holds that app as a look does, as the test file's own lanes hold it, so no
    // action runs there while the screenshot is taken and judged.
    const apps = capturedApps(message.call, [...this.#options.pages.keys()])
    const running = apps.map((app) => this.#busyWith(app, true)).find((busy) => busy !== undefined)
    if (running !== undefined) {
      const refused = concurrentFailure(`asked for test.evaluate() on ${apps.join(' and ')}`, running, message.location, 'Retest did not run it')
      this.#observed.push(refused)
      process.send({ type: 'evaluation-result', id: message.id, answer: refusedAnswer(message.call.mode, refused) })
      return
    }
    this.#evaluating.set(message.id, { apps, location: message.location })
    const remainingMs = this.#deadline?.remainingMs ?? this.#options.timeouts.test
    void evaluations
      .request(message.call, { location: message.location, stepId: message.stepId, remainingMs })
      .then((answer) => {
        // The check lets go of its apps before its answer goes, as a command does, so the test's next action is not refused.
        this.#evaluating.delete(message.id)
        if (this.#report === undefined && this.#revocation === undefined) process.send({ type: 'evaluation-result', id: message.id, answer })
      })
      .finally(() => this.#evaluating.delete(message.id))
  }

  // The parent reads the mailbox itself; the test file's process only names the inbox and the subject, and its own time
  // bounds the read, cut to what the test has left. A read touches no page, so no app is held. Every read the parent
  // answers is written down, the one stopped with its test too. A read that failed is the parent's own failure, which
  // fails the test whatever the process claims, unless the test was stopped already.
  #readInbox(message: InboxReadMessage): void {
    if (!this.#isOwn(message)) return this.#violation('sent an inbox read for an inactive test attempt')
    if (this.#inboxReads.has(message.id) || this.#inFlight.has(message.id) || this.#evaluating.has(message.id)) return this.#violation(`sent inbox read ${message.id} again while the first was still running`)
    if (this.#deadline?.reached === true) this.#runOutOfTime()
    const { inbox, process } = this.#options
    const refusal = this.#report === undefined ? this.#revocation : failure('usage', 'No test is running, so Retest read no inbox.')
    if (refusal !== undefined) return process.send({ type: 'inbox-result', id: message.id, answer: { ok: false, failure: withLocation(refusal, message.location) } })
    if (inbox === undefined) {
      const answer = { ok: false as const, failure: withLocation(noInboxes(message.request.inbox), message.location) }
      this.#observed.push(answer.failure)
      this.#writeInboxRead(message, { answer, messages: 0, looks: 0, waitedMs: 0 })
      return process.send({ type: 'inbox-result', id: message.id, answer })
    }
    const stop = new AbortController()
    this.#inboxReads.set(message.id, stop)
    const timeoutMs = this.#deadline === undefined ? message.timeoutMs : Math.min(message.timeoutMs, this.#deadline.remainingMs)
    const broken = (error: unknown): InboxRead => {
      const problem = failure('setup_failed', `Retest could not read the inbox ${JSON.stringify(message.request.inbox)}: ${this.#options.redactor?.redact(errorMessage(error)) ?? errorMessage(error)}`)
      return { answer: { ok: false, failure: problem }, messages: 0, looks: 0, waitedMs: 0 }
    }
    void inbox.read(message.request, { timeoutMs, signal: stop.signal }).then(undefined, broken).then((read) => {
      this.#inboxReads.delete(message.id)
      const answer = read.answer.ok ? read.answer : { ok: false as const, failure: withLocation(read.answer.failure, message.location) }
      if (!answer.ok && this.#revocation === undefined && this.#report === undefined) this.#observed.push(answer.failure)
      if (answer.ok) this.#options.mutation?.passed(read.waitedMs, false)
      this.#writeInboxRead(message, { ...read, answer })
      if (this.#report === undefined && this.#revocation === undefined) process.send({ type: 'inbox-result', id: message.id, answer })
    })
  }

  #writeInboxRead({ request, stepId, location }: InboxReadMessage, { answer, messages, looks, waitedMs }: InboxRead): void {
    const { testId, attemptId } = this.#options
    const { subject } = request
    const wanted = subject === undefined ? {} : { wanted: typeof subject === 'string' ? subject : `/${subject.pattern}/${subject.flags}` }
    const found = answer.ok
      ? { subject: answer.message.subject, receivedAt: answer.message.receivedAt, codes: answer.message.codes, links: answer.message.links.length }
      : { failure: answer.failure }
    const step = stepId === undefined ? {} : { stepId }
    const place = location === undefined ? {} : { location }
    this.#options.emit({ type: 'inbox.read', testId, attemptId, ...step, inbox: request.inbox, messages, looks, waitedMs, ...wanted, ...found, ...place })
  }

  // A file input takes paths on this machine: the parent checks each path the test gave, and writes each file given by
  // content to the run's folder, before `send` hands the command to the page. A native app takes no files, and its
  // driver declares none, so the parent's gate refuses it before anything is written.
  #giveFiles(command: Extract<PageCommand, { kind: 'setInputFiles' | 'setChooserFiles' }>, send: (resolved: ResolvedInputFiles) => Promise<CommandResult>): Promise<CommandResult> {
    const method = command.kind === 'setInputFiles' ? 'setInputFiles' : 'setFiles'
    const refused = (problem: Failure): Promise<CommandResult> => Promise.resolve({ ok: false, failure: problem })
    const problem = inputFilesProblem(command.files, method)
    if (problem !== undefined) return refused(problem)
    const { files } = this.#options
    if (files === undefined) return refused(failure('unsupported', `${method}() needs a run that keeps files, and this one keeps none, so Retest gave none.`))
    const staged = files.stage(command.files, method)
    if (!staged.ok) return refused(staged.failure)
    const resolved: ResolvedInputFiles = { ...command, paths: staged.paths, mimeTypes: staged.mimeTypes }
    return send(resolved)
  }

  // The parent arms the page and waits itself; the test file's process only names the app or the download, and its own
  // time bounds the wait, cut to what the test has left. A wait holds no app: the action it waits on runs as an ordinary
  // command. One that failed is the parent's own failure, which fails the test whatever the process claims, unless the
  // test was stopped already or the process let go of it because its action failed.
  #filesRequest(message: FilesMessage): void {
    if (!this.#isOwn(message)) return this.#violation('sent a request about files for an inactive test attempt')
    const { request, id, location } = message
    if (request.kind === 'release') {
      // Only a wait still running is let go of; one already answered has nothing left to stop.
      const waiting = this.#filesRequests.get(request.request)
      if (waiting === undefined) return
      this.#releasedRequests.add(request.request)
      waiting.abort(failure('interrupted', 'The action the test waited on failed, so Retest stopped waiting.'))
      return
    }
    if (this.#filesRequests.has(id) || this.#inFlight.has(id) || this.#evaluating.has(id) || this.#inboxReads.has(id)) return this.#violation(`sent request ${id} again while the first was still running`)
    if (request.kind !== 'saved' && !this.#options.pages.has(request.app)) return this.#violation(`sent a request for the app ${JSON.stringify(request.app)}, which this test does not use`)
    if (this.#deadline?.reached === true) this.#runOutOfTime()
    const { files, process } = this.#options
    const answer = (sent: FilesAnswer): void => process.send({ type: 'files-result', id, answer: sent.ok ? sent : { ok: false, failure: this.#options.redactor?.redactFailure(sent.failure) ?? sent.failure } })
    const refusal = this.#report === undefined ? this.#revocation : failure('usage', 'No test is running, so Retest waited for nothing.')
    if (refusal !== undefined) return answer({ ok: false, failure: withLocation(refusal, location) })
    // A wait set up before its action is the Playwright driver's; a page that cannot is refused it by name.
    const waited = request.kind === 'saved' ? undefined : this.#options.pages.get(request.app)
    if (request.kind !== 'saved' && request.waitForEvent === true && waited !== undefined && waited.waitsForEvents !== true) {
      const refused = withLocation(eventWaitRefused(request.kind === 'chooser' ? 'filechooser' : 'download', waited.capabilities), location)
      this.#observed.push(refused)
      return answer({ ok: false, failure: refused })
    }
    if (files === undefined) {
      const unkept = withLocation(failure('unsupported', 'This run keeps no files, so Retest waited for nothing.'), location)
      this.#observed.push(unkept)
      return answer({ ok: false, failure: unkept })
    }
    const stop = new AbortController()
    this.#filesRequests.set(id, stop)
    const timeoutMs = this.#deadline === undefined ? message.timeoutMs : Math.min(message.timeoutMs, this.#deadline.remainingMs)
    const budget = { timeoutMs, signal: stop.signal, stepId: message.stepId, location, waitForEvent: request.kind !== 'saved' && request.waitForEvent === true }
    const waiting = request.kind === 'chooser' ? files.chooser(request.app, budget) : request.kind === 'download' ? files.download(request.app, budget) : files.saved(request.download, budget)
    const broken = (error: unknown): FilesAnswer => ({ ok: false, failure: failure('session_lost', `The browser call failed: ${errorMessage(error)}`) })
    void waiting.then(undefined, broken).then((settled) => {
      this.#filesRequests.delete(id)
      const placed: FilesAnswer = settled.ok ? settled : { ok: false, failure: withLocation(settled.failure, location) }
      const ignored = this.#releasedRequests.delete(id)
      if (!placed.ok && !ignored && this.#revocation === undefined && this.#report === undefined) this.#observed.push(placed.failure)
      if (this.#report !== undefined || this.#revocation !== undefined || ignored) return
      if (placed.ok && placed.kind === 'download') this.#downloaded = true
      answer(placed)
    })
  }

  // The count of assertions is the parent's own, since a process can claim checks it never sent; whether the pass proved
  // anything is decided from the checks the parent wrote, once the parent's own checks after the body are in.
  #childFinished(message: Extract<TestFileMessage, { type: 'test-finished' }>): void {
    if (!this.#isOwn(message)) return this.#violation('finished an inactive test attempt')
    // The body ends once: a second word from the process that it ended, as after one its own code sent, changes nothing.
    if (this.#bodyEnded) return
    this.#bodyEnded = true
    // The body ended in its time: what the runner does after it, as asking the pages, is never the test's time.
    clearTimeout(this.#testTimer)
    const heard = this.#hearEnd()
    // A process that says the test failed has named its own failure, as one that saw work still running when the test
    // returned; only a pass is never written over work the runner still holds.
    if (message.status === 'passed') this.#unfinishedAtEnd()
    void this.#endBody(message, heard)
  }

  // The process is told its end was heard and asked to say so back. Messages arrive in the order they
  // were sent, so whatever it sent before its answer, as test code that sends the end itself and goes on in the same turn,
  // is heard before the report is written, and fails the test. A process that does not answer within the grace a process
  // is given to stop is not waited for longer.
  #hearEnd(): Promise<unknown> {
    const { process, testId, attemptId } = this.#options
    const answered = Promise.withResolvers<void>()
    this.#endHeard = answered
    process.send({ type: 'end-heard', testId, attemptId })
    return bounded(answered.promise, abortGraceMs)
  }

  // The process said back that it heard the end. One it says unasked, or for another attempt, breaks the protocol.
  #heardEnd(message: Extract<TestFileMessage, { type: 'end-heard' }>): void {
    const waiting = this.#endHeard
    if (!this.#isOwn(message) || waiting === undefined) return this.#violation('said it heard the end of a test Retest had not told it of')
    this.#endHeard = undefined
    waiting.resolve()
  }

  // R7: whether a click on this app's page is a tap. The app's target says so for the pages opened for it, and a page that
  // can say asks its own context, as a popup does, whose context is its opener's.
  async #touchOf(app: string, page: OwnedPage, timeoutMs: number): Promise<boolean> {
    if (this.#options.touch?.has(app) === true) return true
    return (await page.emulatesTouch?.(Math.max(1, timeoutMs))) === true
  }

  // Work the runner still holds when the process says the body ended is never written over by a pass,
  // whatever the process says. An honest process waits for every answer it was given before it ends, so this is work
  // the test left behind, or a process whose own code sent the end early. An action still with the page may have taken
  // effect, so the test cannot pass (R4); a check still looking was never awaited (R2).
  #unfinishedAtEnd(): void {
    if (this.#report !== undefined || this.#revocation !== undefined) return
    // A check, and a read or a wait the runner makes for the test, still running was not awaited.
    for (const { label, location } of [...this.#checking.values(), ...this.#reading.values()]) {
      this.#observed.push(ruleRefusal('R2', { class: 'not_awaited', happened: `${label}${onLine(location)} was still running when the test's process said the test had ended.`, todo: 'Add await before it.', location }))
    }
    for (const { message } of this.#inFlight.values()) {
      const { command, location } = message
      // A look of the runner's own check or read, under an id no process sends, is that one's, reported above.
      if (message.id < 0) continue
      if (isLook(command)) {
        this.#observed.push(ruleRefusal('R2', { class: 'not_awaited', happened: `${describeCommand(command)}${onLine(location)} was still running when the test's process said the test had ended.`, todo: 'Add await before it.', location }))
        continue
      }
      this.#observed.push(unanswered(`The test's process said the test had ended while ${describeCommand(command)}${onLine(location)} was still with the page, so whether it took effect is unknown.`, location))
    }
  }

  // As the body ends, the parent asks each page once what it opened that nobody waited for since the last action, so a
  // file picker the last action opened late, as on a timer, fails the test (R8); a dialog the page shows meanwhile is
  // heard as during the body. A test that sent no command, or was stopped, asks nothing.
  async #endBody(message: Extract<TestFileMessage, { type: 'test-finished' }>, heard: Promise<unknown>): Promise<void> {
    if (this.#sent.size > 0 && this.#revocation === undefined && this.#report === undefined) {
      const pages = [...this.#options.pages, ...this.#popupPages]
      const advice = this.#options.playwright === true ? playwrightPickerAdvice : testPickerAdvice
      // The ask has a time of its own, outside the body's budget, and the test's timer stopped as the body ended:
      // a picker already heard is never dropped for lack of time.
      for (const found of await askUnasked(pages, { several: pages.length > 1, location: this.#lastAction, timeoutMs: unaskedAskMs })) {
        if (this.#revocation === undefined && this.#report === undefined) this.#observed.push(found.details?.['picker'] === 'file' ? pickerRefusal(found, advice) : found)
      }
    }
    // What the process sent before it said back that it heard the end is in, and a word after the end has stopped the
    // test, which the verdict then says.
    await heard
    const modules = message.modules === undefined ? {} : { modules: message.modules }
    const block = message.blockFailed === true ? { blockFailed: true as const } : {}
    this.#finish({ ...this.#verdict(message), assertionCount: this.#assertionsSeen, ...modules, ...block })
  }

  #isOwn(scope: TestScope): boolean {
    return scope.testId === this.#options.testId && scope.attemptId === this.#options.attemptId
  }

  /**
   * The refusal of what the process sent for the test after its report was written and before the
   * test was closed, which fails the test as the report's own failures do. Empty for a process that kept to the protocol.
   */
  get sentAfterReport(): readonly Failure[] {
    return this.#sentLate
  }

  /** How many steps of the attempt went with no guard on input answering, which its result then says. */
  get unguardedSteps(): number {
    return this.#unguardedSteps
  }

  /** How many documents a route of the test answered on the attempt's pages so far, which its result then says. */
  get madeUpDocuments(): number {
    return [...this.#options.pages.values()].reduce((total, page) => total + (page.madeUpDocuments?.() ?? 0), 0)
  }

  /** How many requests of any kind a route of the test answered on the attempt's pages so far, which its result says. */
  get madeUpResponses(): number {
    return [...this.#options.pages.values()].reduce((total, page) => total + (page.madeUpResponses?.() ?? 0), 0)
  }

  /** Whether the test's process was given its browser to join through raw access, which its result then says. */
  get rawUsed(): boolean {
    return this.#options.raw?.used === true
  }

  /** R2: the warning for a check of an element that passed before the app answered the test's input (`staleCheck`). */
  staleCheck(stop: Promise<unknown>): Promise<TestWarning | undefined> {
    const { pages, redactor, testIdAttribute: attribute, timeouts } = this.#options
    const look: Parameters<typeof staleCheck>[0]['look'] = async ({ app, check, locator }, after) => {
      const facts = lookFactsFor(check)
      const answer = await pages.get(app)?.execute({ kind: 'observe', locator: attribute === undefined ? locator : withTestIdAttribute(locator, attribute), ...(after === undefined ? {} : { after }), ...(facts === undefined ? {} : { facts }) }, 1000).catch(() => undefined)
      return answer?.ok === true && answer.kind === 'observe' ? { failure: this.#observations.elementFailure(check, { locator, observation: redactor?.redactObservation(answer.observation) ?? answer.observation }), changes: answer.changes ?? 0 } : undefined
    }
    return staleCheck({ pages: [...pages].map(([app, page]) => [app, page.inputRequests] as const), passed: this.#passedElements, timeoutMs: timeouts.assertion, stop, look, redact: (text) => redactor?.redact(text) ?? text })
  }

  // `page.raw()`. Only a test with raw access has a browser of its own to share; the process is answered once
  // the browser listens for it, or with why it could not, within the test's own time. A refusal or a share that failed
  // fails the test whatever the process does with it.
  #rawRequest(message: RawMessage): void {
    if (!this.#isOwn(message)) return this.#violation('sent page.raw() for an inactive test attempt')
    if (this.#deadline?.reached === true) this.#runOutOfTime()
    const { raw, process } = this.#options
    const refusal = this.#report === undefined ? this.#revocation : failure('usage', 'No test is running, so Retest shared no browser.')
    if (refusal !== undefined) return process.send({ type: 'raw-result', id: message.id, answer: { ok: false, failure: withLocation(refusal, message.location) } })
    const popup = this.#popupPages.has(message.app)
    if (!this.#options.pages.has(message.app) && !popup) return this.#violation(`asked for the raw page of the app ${JSON.stringify(message.app)}, which this test does not use`)
    const answer = (given: RawAnswer): void => {
      const located: RawAnswer = given.ok ? given : { ok: false, failure: withLocation(given.failure, message.location) }
      if (!located.ok && this.#revocation === undefined && this.#report === undefined) this.#observed.push(located.failure)
      if (this.#report === undefined && this.#revocation === undefined) process.send({ type: 'raw-result', id: message.id, answer: located })
    }
    if (raw === undefined) return answer({ ok: false, failure: rawNotDeclared() })
    // A window the page opened is refused by name, never a protocol violation.
    if (popup) return answer({ ok: false, failure: rawPopupRefusal() })
    // Only a driver that declares raw access hands a test its own object; any other refuses with the one error.
    const page = this.#options.pages.get(message.app)
    const undeclaredRaw = page === undefined ? undefined : undeclared(page.capabilities, ['raw'])
    if (undeclaredRaw !== undefined) return answer({ ok: false, failure: undeclaredRaw })
    const timeoutMs = this.#deadline === undefined ? message.timeoutMs : Math.min(message.timeoutMs, this.#deadline.remainingMs)
    void raw.share(message.app, timeoutMs).then(answer)
  }

  // A test the parent stopped has failed for that reason, unless the child recorded an earlier failure. A child whose
  // first failure is the stop itself, as the answer to a command the stop cut short, only repeats the reason at that
  // command's place, and one whose first failure is a check the stop cut short only says how that check ended; the
  // reason stands as the parent gave it, as it does when the process ends before it answers.
  #verdict(message: Extract<TestFileMessage, { type: 'test-finished' }>): { failure?: Failure } {
    const reason = this.#revocation
    const own = message.failure
    if (reason !== undefined) {
      if (own === undefined || repeats(own, reason) || this.#stoppedChecks.some((check) => sameReport(own, check))) return { failure: reason }
      return { failure: withAlso(own, [reason]) }
    }
    if (message.status === 'passed') return {}
    return { failure: own ?? failure('test_error', 'The test process reported a failure without a reason.') }
  }

  #armTestTimer(): void {
    const deadline = this.#deadline
    if (deadline === undefined || this.#report !== undefined || this.#revocation !== undefined || this.#bodyEnded) return
    if (deadline.reached) return this.#runOutOfTime()
    this.#testTimer = setTimeout(() => this.#armTestTimer(), deadline.waitToEndMs)
  }

  // Waits for the test's own deadline, which can come up to a millisecond after that of a command cut to the time left,
  // whose budget is whole milliseconds rounded down, and runs the test out of time, unless it ended or stopped meanwhile.
  async #testTimeUp(): Promise<void> {
    const deadline = this.#deadline
    if (deadline === undefined) return
    while (!deadline.reached && this.#report === undefined && this.#revocation === undefined) {
      await new Promise((resolve) => setTimeout(resolve, Math.max(1, deadline.waitToEndMs)))
    }
    this.#runOutOfTime()
  }

  #runOutOfTime(): void {
    const startedAt = this.#startedAt
    if (startedAt === undefined || this.#revocation !== undefined || this.#report !== undefined || this.#bodyEnded) return
    const budget = this.#options.timeouts.test
    const waiting = this.#inFlight.values().next().value
    const detail = waiting === undefined ? '' : ` It was waiting for ${describeCommand(waiting.message.command)}.`
    const reason = failure('timeout', `The test ran longer than its ${budget} ms budget.${detail}`, waiting?.message.location)
    this.#timedOut = true
    this.revoke({ ...reason, details: { timeoutMs: budget, durationMs: elapsedMs(startedAt) } }, abortGraceMs)
  }

  #processEnded(exit: ProcessExit): void {
    const reason = this.#revocation
    const problem =
      reason === undefined
        ? failure('test_error', `The process for this file ended during the test (${describeExit(exit)}).`)
        : this.#graceExpired
          ? { ...reason, message: `${reason.message} Its process did not stop within ${abortGraceMs} ms of being asked, so Retest ended it.` }
          : reason
    if (problem !== reason) this.#observed.push(problem)
    this.#finish({ failure: problem, assertionCount: this.#assertionsSeen, processEnded: exit, ...(reason === undefined ? { crashed: true as const } : {}) })
  }

  #violation(problem: string): void {
    if (this.#report !== undefined) return
    this.revoke(failure('test_error', `The process for this file ${problem}.`), 0)
  }

  // Once the process has said the body ended, the runner takes nothing more for the test. An honest
  // process sends nothing after its end, so a word that comes later is test code speaking for it, and the process is not
  // the judge of when the test ended (R6). The word goes nowhere near the page, and the test fails whatever the process
  // said, so a pass is never written beside input the record does not account for.
  #sentAfterEnd(message: TestFileMessage): void {
    const location = 'location' in message ? message.location : undefined
    const happened = `The process for this file sent ${describeSent(message)} after it said the test had ended, so Retest did not take it.`
    const todo = "Let Retest's own calls end the test, which they do when its function returns."
    const refused = ruleRefusal('R6', { class: 'test_error', happened, todo, ...(location === undefined ? {} : { location }) })
    if (this.#report === undefined) return this.revoke(refused, 0)
    // Once the report is written, the word fails the test where the session reads it with the report, and the process
    // that sent it is ended, as one that broke the protocol is.
    if (this.#sentLate.length > 0) return
    this.#sentLate.push(refused)
    this.#killSent = true
    void this.#options.process.kill()
  }

  // A pass the process sent that the runner cannot judge as one, on a look it served, is R6's: only the runner decides
  // that a check passed. It ends the test as any other violation does, in the rule's form.
  #refusePass(problem: string): void {
    if (this.#report !== undefined) return
    this.revoke(ruleRefusal('R6', { class: 'test_error', happened: `The process for this file ${problem}.`, todo: "Check the page with Retest's expect(), whose look Retest judges itself." }), 0)
  }

  // The address moves at the commit; the event waits for the title. A navigation a command started belongs to that
  // command's step and place, however late it commits, as when Chrome tells of a link's navigation after the next
  // command began. Any other belongs to the step the test was in when it committed.
  #navigated(app: string, navigation: PageNavigation): void {
    const sent = navigation.commandToken === undefined ? undefined : this.#sent.get(navigation.commandToken)
    const stamp = sent !== undefined && sent.app === app ? sent.stamp : stampOf(this.#stepId, undefined)
    this.#documents.set(app, this.#navigations.note(app, navigation, stamp))
  }

  // A page whose driver tells its whole address tells the test's `page.url()` of every change from now on; the
  // address it starts at goes with the `run` message, or, for a popup, as it is adopted.
  #followAddress(app: string, page: OwnedPage): void {
    if (page.onAddress === undefined) return
    this.#stopNavigation.push(page.onAddress((address) => this.#tellAddress(app, address)))
  }

  // The test's `page.url()` reads the whole address at once from what the parent last told it, redacted, as Playwright's
  // reads what its page was last told. Nothing is told once the test is over.
  #tellAddress(app: string, address: string): void {
    if (this.#report !== undefined || this.#abortSent) return
    this.#options.process.send({ type: 'page-address', app, url: this.#redact(address) })
  }

  #redact(text: string): string {
    return this.#options.redactor?.redact(text) ?? text
  }

  #writeNavigation({ app, document, stamp, cause, opened, status }: NotedNavigation): void {
    const { testId, attemptId } = this.#options
    const { url, title } = document
    const { stepId, location } = stamp
    const step = stepId === undefined ? {} : { stepId }
    const place = location === undefined ? {} : { location }
    const sessionId = formatSessionId(attemptId, app)
    this.#options.emit({ type: 'navigation', testId, attemptId, ...step, session: app, sessionId, url, ...(title === undefined ? {} : { title }), cause, document: opened, ...place, ...(status === undefined ? {} : { status }) })
  }

  // The document the parent last saw an app's page commit, as an event records its page.
  #documentFields(app: string): PageFields {
    return documentFields(this.#documents.get(app))
  }

  // A timed-out test's process is asked to close; the kill timer from `revoke` ends it if it does not. The body is
  // over, so a navigation told from now on, as during the host checks, belongs to no step.
  #finish(report: Omit<BodyReport, 'timedOut' | 'observed' | 'checks'>): void {
    if (this.#report !== undefined) return
    const hollow = this.#matched.hollow(this.#passedChecks)
    this.#report = { ...report, checks: { ...this.#checks, ...(hollow.length === 0 ? {} : { hollow }) }, timedOut: this.#timedOut, ...(this.#killSent ? { processKilled: true as const } : {}), ...(this.#observed.length === 0 ? {} : { observed: [...this.#observed] }) }
    this.#stepId = undefined
    clearTimeout(this.#testTimer)
    this.#options.evaluations?.cancel(failure('evaluation_error', 'The test ended before the answer came.'))
    for (const read of this.#inboxReads.values()) read.abort(failure('interrupted', 'The test ended before the inbox answered.'))
    for (const request of this.#filesRequests.values()) request.abort(failure('interrupted', 'The test ended before the page opened a file picker or a download.'))
    this.#dialogs.stop(failure('interrupted', 'The test ended before the page opened a dialog.'))
    this.#popups.stop(failure('interrupted', 'The test ended before the page opened another page.'))
    this.#releasedRequests.clear()
    if (this.#timedOut) this.#options.process.send({ type: 'close' })
    else clearTimeout(this.#killTimer)
    this.#checkReported?.resolve()
    // A report written without the process's answer, as when it ended, waits for none.
    this.#endHeard?.resolve()
    this.#finished.resolve(this.#report)
  }
}

/**
 * The failure of an action the browser never answered, which Retest writes itself. Its input may have reached the page,
 * so it says so, as a driver's answer after the hand-over does: the type holds the field, so no such failure is silent on
 * its input (conformance X1, where a run stopped on a frozen page ended before the driver answered the click).
 *
 * @example unanswered('The browser had not answered when the test ended, so whether the action took effect is unknown.', undefined).details // { inputSent: true }
 */
function unanswered(message: string, location: SourceLocation | undefined): Failure & { readonly class: 'outcome_unknown'; readonly details: { readonly inputSent: true } } {
  return { class: 'outcome_unknown', message, ...(location === undefined ? {} : { location }), details: { inputSent: true } }
}

// What a command's events record of its page: the page it went to as the page read it, or, when the page said
// nothing, a goto's address or the document the command arrived on. A failed command names the document the
// parent last saw commit when the answer came, since the frame may have opened it while the command waited.
function commandPage(entry: InFlight, result: CommandResult, latest: PageDocument | undefined): PageFields {
  if (!result.ok) return documentFields(latest)
  if ('page' in result && result.page !== undefined) return pageFields(result.page.url, result.page.title)
  return 'url' in result ? { pageUrl: result.url } : documentFields(entry.document)
}

// Where a call is in the test file, as a sentence names it after the call: " on tests/a.retest.ts:4", or nothing.
// A word the process sent, as a sentence names it: a command and a check by their call, anything else by its kind.
function describeSent(message: TestFileMessage): string {
  switch (message.type) {
    case 'command':
      return describeCommand(message.command)
    case 'check':
      return `expect(${message.locator === undefined ? 'page' : describeLocator(message.locator)}).${message.check.matcher}()`
    case 'event':
      return message.event.type
    case 'read':
      return 'a read of the page'
    case 'evaluate':
      return 'test.evaluate()'
    case 'inbox':
      return 'an inbox read'
    case 'dialog':
      return 'a dialog request'
    case 'popup':
      return 'a popup request'
    case 'files':
      return 'a request about files'
    case 'route':
      return 'a route'
    case 'raw':
      return 'page.raw()'
    default:
      return `a ${message.type} message`
  }
}

function onLine(location: SourceLocation | undefined): string {
  return location === undefined ? '' : ` on ${formatLine(location)}`
}

function documentFields(document: PageDocument | undefined): PageFields {
  return document === undefined ? {} : pageFields(document.url, document.title)
}

// The same failure, as `withAlso` counts a repeat: its class and its words, wherever it was placed.
function repeats(own: Failure, reason: Failure): boolean {
  return own.class === reason.class && own.message === reason.message
}

// The failure a process reported for a check, as its verdict leads with it: the same class, words and place.
function sameReport(own: Failure, reported: Failure): boolean {
  return repeats(own, reported) && sameLocation(own.location, reported.location)
}

function sameLocation(first: SourceLocation | undefined, second: SourceLocation | undefined): boolean {
  return first?.file === second?.file && first?.line === second?.line && first?.column === second?.column
}

function stampOf(stepId: string | undefined, location: SourceLocation | undefined): NavigationStamp {
  return { ...(stepId === undefined ? {} : { stepId }), ...(location === undefined ? {} : { location }) }
}

// The document a goto, a reload or a move through the history opened, as its answer names it.
function openedDocument(result: Extract<CommandResult, { url: string }>): PageDocument {
  const title = result.page?.title
  return title === undefined ? { url: result.url } : { url: result.url, title }
}

// A page changes its viewport's size only on a driver that can: the Playwright driver's pages. A native app declares no
// emulation, so the runner refused it before; a page that declares emulation and cannot resize says so with the one
// error and sends nothing.
function resizeViewport(page: OwnedPage, command: Extract<PageCommand, { kind: 'setViewportSize' }>, call: { timeoutMs: number; signal: AbortSignal }): Promise<CommandResult> {
  const size = { width: command.width, height: command.height }
  if (page.setViewportSize !== undefined) return page.setViewportSize(size, call.timeoutMs, call.signal)
  const failure = notSupported(page.capabilities, {
    capability: 'emulation',
    cannot: `run ${describeCommand(command)}, since it keeps the size a page opened with`,
    instead: 'Give the target a viewport.',
  })
  return Promise.resolve({ ok: false, failure })
}

// What the test process's own checks refuse, which the parent refuses again before the page sees the command.
function commandProblem(command: PageCommand): Failure | undefined {
  const located = commandLocators(command).map(locatorProblem).find((problem) => problem !== undefined)
  if (located !== undefined) return located
  switch (command.kind) {
    case 'press':
      // A key only a driver with extra.everyKey presses passes here; the capability check names it. A
      // key held down or let up, and text typed, on the page's keyboard.
      return pressProblem(command)
    case 'select':
      return selectCommandProblem(command)
    case 'scroll':
      return scrollProblem(command)
    case 'dragTo':
      return dragProblem(command)
    case 'observeScreenshot': {
      // A name is a file name and a threshold a distance, so the parent refuses either before it reads any file.
      const problem = screenshotRequestProblem(command)
      return problem === undefined ? undefined : failure('usage', problem)
    }
    default:
      return undefined
  }
}

type ActionDetails = Pick<
  Extract<EventBody, { type: 'action.completed' }>,
  'valueLength' | 'secret' | 'inbox' | 'key' | 'choices' | 'multiple' | 'changed' | 'scroll' | 'input' | 'via' | 'touch' | 'direction' | 'operation' | 'button' | 'files' | 'kept' | 'drag' | 'pointer' | 'stroke' | 'typed' | 'sequentially' | 'method' | 'waitUntil' | 'referer' | 'stayed' | 'call'
>

const listed = { multiple: true } as const

// What a navigation's event says of the options the test gave it, and of a move through history that went nowhere.
function navigationDetails(command: Extract<PageCommand, { kind: 'goto' | 'reload' | 'goBack' | 'goForward' }>, result: CommandResult): ActionDetails {
  return {
    ...(command.waitUntil === undefined ? {} : { waitUntil: command.waitUntil }),
    ...(command.kind === 'goto' && command.referer !== undefined ? { referer: command.referer } : {}),
    ...(result.ok && 'stayed' in result && result.stayed === true ? { stayed: true as const } : {}),
  }
}
const tapped = { touch: true } as const
const scripted = { input: 'script' } as const

/**
 * What an action's event says besides its kind, locator and page, each only when it says something: how much a
 * fill typed or which secret, the key a press sent, the options a select chose, and whether the test passed them
 * as a list, the wheel's delta, the way a swipe went, what a native keyboard or alert call did and the alert button it
 * pressed. A select chooses with real keys, so no event says `input: 'script'` any more. A check or uncheck on a touch
 * screen taps. Whether the element changed, and a label clicked in the control's place,
 * come from the page's answer.
 */
function actionDetails(command: PageCommand, result: CommandResult, touch: boolean): ActionDetails {
  switch (command.kind) {
    case 'fill':
      // R7's named exception: a date, time, range or colour field the driver set by script, which the step says.
      return { ...typedValue(command.value), ...(result.ok && result.kind === 'fill' && result.input === 'script' ? scripted : {}), ...(command.sequentially === true ? { sequentially: true as const } : {}) }
    case 'goto': {
      const link = typeof command.url === 'string' ? {} : { secret: linkName(command.url.default === true ? undefined : command.url.link), inbox: command.url.inbox }
      return { ...link, ...navigationDetails(command, result) }
    }
    case 'reload':
    case 'goBack':
    case 'goForward':
      return navigationDetails(command, result)
    case 'clear':
      return result.ok && result.kind === 'clear' && result.input === 'script' ? scripted : {}
    case 'press':
      // Text typed on the page's keyboard is recorded by its length, as a fill's is, never as its text.
      if (command.typed !== undefined) return { valueLength: command.key.length, typed: command.typed }
      return { key: command.key, ...(command.stroke === undefined ? {} : { stroke: command.stroke }) }
    case 'select':
      return { choices: command.choices, ...(command.multiple === true ? listed : {}), ...changedOf(result), ...(command.method === undefined ? {} : { method: command.method }) }
    case 'check':
    case 'uncheck':
      return { ...changedOf(result), ...(result.ok && 'via' in result && result.via !== undefined ? { via: result.via } : {}), ...(touch ? tapped : {}), ...pointerDetails(pointerOptionsOf(command)), ...(command.method === undefined ? {} : { method: command.method }) }
    case 'click':
    case 'tap':
    case 'hover':
      return pointerDetails(command)
    case 'scroll':
      return { scroll: { x: command.x, y: command.y } }
    case 'swipe':
      return { direction: command.direction }
    case 'nativeKeyboard':
      return { operation: command.operation }
    case 'nativeAlert':
      return { operation: command.operation, ...(command.button === undefined ? {} : { button: command.button }) }
    case 'setInputFiles':
    case 'setChooserFiles':
      if (!result.ok || !('files' in result) || result.files === undefined) return {}
      return result.kept === undefined ? { files: result.files } : { files: result.files, kept: result.kept }
    case 'dragTo': {
      const through = result.ok && result.kind === 'dragTo' ? { through: result.through } : {}
      return { drag: { target: command.target, ...(command.steps === undefined ? {} : { steps: command.steps }), ...through } }
    }
    case 'mouse':
      return { call: { method: command.method, ...(command.x === undefined || command.y === undefined ? {} : { x: command.x, y: command.y }) } }
    case 'clock':
      return { call: { method: command.method, ...(command.time === undefined ? {} : { time: command.time }) } }
    case 'request':
      return { call: { method: command.method, url: command.url.split(/[?#]/)[0] ?? command.url } }
    case 'storage': {
      // The names of the cookies and items a call gave or read, so its step holds no value: an item's name where the call
      // takes one, the cookies it added or set, and the cookies or items it read.
      const named = (list: unknown): string[] => (Array.isArray(list) ? list.flatMap((each) => (isPlainObject(each) && typeof each['name'] === 'string' ? [each['name']] : [])) : [])
      const given = jsonOf(command.args ?? '[]')
      const first: unknown = Array.isArray(given) ? given[0] : undefined
      const cookies = command.method === 'addCookies' ? first : command.method === 'setStorageState' && isPlainObject(first) ? first['cookies'] : undefined
      const read = jsonOf(result.ok && result.kind === 'storage' ? (result.value ?? 'null') : 'null')
      const names = [...(command.method.endsWith('Item') && typeof first === 'string' ? [first] : []), ...named(cookies), ...named(isPlainObject(read) ? read['cookies'] : read)]
      return { call: { method: command.method, ...(names.length === 0 ? {} : { names }) } }
    }
    default:
      return {}
  }
}

/**
 * R7: a driver that answers it set a value by script sent no real input, which R7 allows only as its named exception: a
 * `fill` of a date, time, month, week, range or colour field, whose type the answer names (`field`), and whose step says
 * so (`input: 'script'`). Any other action said so, a fill of any other field, and a fill that names no field fail as
 * one whose outcome Retest cannot tell, naming the rule.
 */
function scriptedOutsideException(command: PageCommand, result: CommandResult): CommandResult {
  if (!result.ok || !('input' in result) || result.input !== 'script') return result
  const field = 'field' in result ? result.field : undefined
  // clear() is the fill('') it is, under the same exception.
  const typed = command.kind === 'fill' || command.kind === 'clear'
  if (typed && isScriptedField(field)) return result
  const into = !typed ? '' : field === undefined ? ' without saying what kind of field it set' : ` into a field of type ${JSON.stringify(field)}`
  const happened = `Retest's driver answered that it did ${describeCommand(command)} by script${into}, and a script may set only a date, time, month, week, range or colour field. Retest cannot tell what reached the page.`
  return { ok: false, failure: ruleRefusal('R7', { class: 'outcome_unknown', happened, todo: 'This is a fault of the driver, not of the test: report it with the driver and the step.', details: { input: 'script', ...(field === undefined ? {} : { field }) } }) }
}

/**
 * What the guard on input did, as the step's record says it: the input events it stopped, when it stopped any,
 * `guardErased` when the page had erased the guard, which listened again before it judged, and `unguarded` when no
 * guard answered in a document the input went to.
 */
function guardFields(guard: InputGuardFacts | undefined): { stoppedEvents?: number; guardErased?: true; unguarded?: true } {
  if (guard === undefined) return {}
  return {
    ...(guard.stoppedEvents > 0 ? { stoppedEvents: guard.stoppedEvents } : {}),
    ...(guard.erased === true ? { guardErased: true as const } : {}),
    ...(guard.inPlace ? {} : { unguarded: true as const }),
  }
}

// The pointer options an action went with, and a double click, as the step's record says them.
function pointerDetails(command: PointerOptions & { method?: 'dblclick' | undefined }): { pointer?: PointerRecord } {
  const record = pointerRecordOf(command)
  return record === undefined ? {} : { pointer: record }
}

function changedOf(result: CommandResult): { changed?: boolean } {
  return result.ok && 'changed' in result ? { changed: result.changed } : {}
}

// The page's answer says what it did; a failed click on a touch screen was a tap too.
function recordedKind(sent: ActionKind, result: CommandResult, touch: boolean): ActionKind {
  if (result.ok && result.kind !== 'observe' && result.kind !== 'observePage' && result.kind !== 'observeLayout' && result.kind !== 'observeScreenshot' && result.kind !== 'observeLoadState') return result.kind
  return sent === 'click' && touch ? 'tap' : sent
}

// Where a fill's secret would go: a native app has no address, so the bundle id read from its installed app. A page can
// be read again, so a fill that finds it on no address yet can wait for its first.
function destinationOf(page: OwnedPage): Pick<SecretFillContext, 'pageUrl' | 'currentUrl' | 'bundleId'> {
  return page instanceof NativePageAdapter ? { pageUrl: undefined, bundleId: page.bundleId } : { pageUrl: page.url, currentUrl: () => page.url }
}

function noSecrets(name: string): Failure {
  return failure('usage', `secret(${JSON.stringify(name)}) needs a config that declares it. This run has no secrets.`)
}

// A fill records how much it typed, or which secret, or that it typed an inbox's code, and never the text itself.
function typedValue(value: FillValue): { valueLength: number } | { secret: string; inbox?: string } {
  if (typeof value === 'string') return { valueLength: value.length }
  return 'secret' in value ? { secret: value.secret } : { secret: codePlaceholderName, inbox: value.inbox }
}

function noInboxes(name: string): Failure {
  return failure('usage', `inbox(${JSON.stringify(name)}) needs a config that declares it. This run has no inboxes.`)
}

function thrownResult(command: PageCommand, error: unknown): CommandResult {
  const message = `The browser call for ${describeCommand(command)} failed: ${errorMessage(error)}`
  return { ok: false, failure: failure(command.kind.startsWith('observe') ? 'session_lost' : 'outcome_unknown', message) }
}

// The apps whose pages an AI check captures: each screenshot's or recording's app, the test's first app when it names
// none, as the test file's process counts them. An app the test does not have is the check's own refusal.
function capturedApps(call: EvaluateMessage['call'], apps: readonly string[]): string[] {
  const [first] = apps
  const named = call.evidence.flatMap((selector) => (selector.kind === 'text' ? [] : [selector.app ?? first]))
  return [...new Set(named.filter((app): app is string => app !== undefined && apps.includes(app)))]
}

// Work refused because the app was busy: what was asked, what was still running there, and both places in the test.
function concurrentFailure(asked: string, running: Busy, location: SourceLocation | undefined, outcome: string): Failure {
  // R2: a second command sent while one runs fails, in the rule's form.
  const happened = `The test file's process ${asked} while ${running.label} was still running there, so ${outcome}. Retest sends one command at a time to each app, and no action while a check looks at it.`
  return ruleRefusal('R2', { class: 'concurrent_commands', happened, todo: `Add await before ${running.label}.`, details: { running: lineOrNull(running.location), next: lineOrNull(location) }, location })
}

// A look reads its app's page and changes nothing there; every other command is an action.
function isLook(command: PageCommand): command is Extract<PageCommand, { kind: 'observe' | 'observePage' | 'observeLayout' | 'observeScreenshot' | 'observeLoadState' }> {
  return command.kind === 'observe' || command.kind === 'observePage' || command.kind === 'observeLayout' || command.kind === 'observeScreenshot' || command.kind === 'observeLoadState'
}

// A look a check sent while it polls, which reports an assertion once it ends; a wait for a load state is no check's.
function isCheckLook(command: PageCommand): boolean {
  return isLook(command) && command.kind !== 'observeLoadState' && command.check === true
}

// A page that declares a capability an added command needs and has no way to run it says so with the one error, for
// that one case.
function notAdded(page: OwnedPage, command: AddedCommand): Failure {
  const [capability = 'focus'] = commandCapabilities(command)
  return notSupported(page.capabilities, { capability, cannot: `run ${describeCommand(command)}` })
}

// A clear is the fill('') it is; its answer and its failure name it as the test wrote it.
function asCleared(result: CommandResult, locator: LocatorRecipe): CommandResult {
  if (result.ok) return result.kind === 'fill' ? { ok: true, kind: 'clear', ...(result.input === undefined ? {} : { input: result.input }), ...(result.field === undefined ? {} : { field: result.field }), ...(result.page === undefined ? {} : { page: result.page }) } : result
  const filled = `fill ${describeLocator(locator)}`
  const message = result.failure.message.replaceAll(filled, `clear ${describeLocator(locator)}`)
  return message === result.failure.message ? result : { ok: false, failure: { ...result.failure, message } }
}

/** A check of an element that passed while its app's last input had a request with no response: the app's input count then. */
export type PassedElementCheck = { readonly app: string; readonly check: LocatorCheckRecord; readonly locator: LocatorRecipe; readonly location?: SourceLocation | undefined; readonly inputs: number }

/**
 * R2: once the app answered within `timeoutMs` and one second, looks again at each check of an element that passed after
 * its app's last input while a request that input sent was open. `look` gives its failure, redacted, and the change count.
 */
export async function staleCheck({ pages, passed, timeoutMs, stop, look, redact, clock = monotonicClock }: { pages: Iterable<readonly [string, OwnedPage['inputRequests']]>; passed: readonly PassedElementCheck[]; timeoutMs: number; stop: Promise<unknown>; look: (passed: PassedElementCheck, after: ObserveAfter | undefined) => Promise<{ readonly failure: Failure | undefined; readonly changes: number } | undefined>; redact: (text: string) => string; clock?: () => number }): Promise<TestWarning | undefined> {
  const deadline = new Deadline(Math.min(timeoutMs, 1000), { clock })
  for (const [app, requests] of pages) {
    const checks = requests === undefined || requests.open.size === 0 ? [] : passed.filter((check) => check.app === app && check.inputs === requests.inputs)
    if (requests === undefined || checks.length === 0) continue
    const answered = await bounded(requests.answered(), deadline.waitToEndMs, stop)
    if (answered.status === 'stopped') return undefined
    const request = answered.status === 'done' ? answered.value : undefined
    if (request === undefined) continue
    for (const check of checks) {
      const failure = await lookAgain(check, look, clock)
      if (failure !== undefined) return staleCheckWarning({ matcher: locatorCheck(check.check).matcher, location: check.location, request: redact(`${request.method} ${request.path}`), shows: failure.message })
    }
  }
  return undefined
}

// The check's failure once every look for 150 ms failed, or nothing once it held after a change: a redraw can blank a frame.
async function lookAgain(passed: PassedElementCheck, look: Parameters<typeof staleCheck>[0]['look'], clock: () => number): Promise<Failure | undefined> {
  let after: ObserveAfter | undefined
  let failingSince: number | undefined
  for (;;) {
    const seen = await look(passed, after)
    if (seen === undefined || (seen.failure === undefined && after !== undefined)) return undefined
    failingSince = seen.failure === undefined ? undefined : (failingSince ?? clock())
    if (failingSince !== undefined && clock() - failingSince >= 150) return seen.failure
    after = { changes: seen.changes, waitMs: 100 }
  }
}
