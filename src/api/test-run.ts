import type { CommandResult, PageCommand } from '../protocol/commands.ts'
import type { EvaluationAnswer, EvaluationCall } from '../protocol/evaluation.ts'
import type { ChildEvent, StepHook } from '../protocol/events.ts'
import type { Failure, SourceLocation } from '../protocol/failures.ts'
import type { DialogAnswer, DialogRecord, DialogType } from '../protocol/dialogs.ts'
import type { FilesAnswer, FilesRequest } from '../protocol/files.ts'
import type { RouteReply, RouteRequest } from '../protocol/routes.ts'
import type { InboxAnswer, InboxRequest, ReceivedMessageRecord } from '../protocol/inbox.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import type { CheckAnswer, ChildMessage } from '../protocol/messages.ts'
import type { CheckRecord } from '../protocol/locator-checks.ts'
import type { Timeouts } from '../protocol/timeouts.ts'
import type { PopupAnswer, PopupRecord } from '../protocol/popups.ts'
import type { RawAnswer } from '../protocol/raw-access.ts'
import type { ReadAnswer, ReadRequest, ReadValue } from '../protocol/reads.ts'
import type { Work } from './command-lanes.ts'
import type { JoinedRaw, PlaywrightPage } from './raw-page.ts'
import type { RunTime } from './run-time.ts'
import type { BlockHooks, Hook, RunnableTest, RuntimeContext } from './test-body.ts'
import { dirname, join } from 'node:path'
import { describeCommand } from '../protocol/commands.ts'
import { Deadline, elapsedMs, smallestBudget } from '../protocol/deadline.ts'
import { failure, withAlso, withLocation } from '../protocol/failures.ts'
import { formatLine } from '../protocol/location.ts'
import { rawNotDeclared } from '../protocol/raw-access.ts'
import { ruleRefusal } from '../protocol/rules.ts'
import { readCallOptions, type ReadCallOptions } from './call-options.ts'
import { CommandLanes } from './command-lanes.ts'
import { callInScope, currentScope, type Scope } from './context.ts'
import { failureFrom, fromEarlierTest, RetestError } from './failure.ts'
import { Operation } from './operation.ts'
import { hostTime } from './run-time.ts'
import { callerLocation, describeLine } from './source-location.ts'
import { testContext } from './test-context.ts'
import { capitalize } from '../protocol/dialogs.ts'

export type TestRunOptions = {
  testId: string
  attemptId: string
  /** The test's name as declared. */
  name: string
  /** The test's file, POSIX and relative to `rootDir`. */
  file: string
  rootDir: string
  timeouts: Timeouts
  /** The apps the parent opened for the test, from the `run` message: its declared apps, or its default app. */
  apps: readonly string[]
  send: (message: ChildMessage) => void
  /** Command ids are unique in the process, so an answer meant for an earlier test never reaches a later one. */
  nextCommandId: () => number
  /** The clock the test's budgets and durations count on, and the waits assertions poll with. The host's by default. */
  time?: RunTime
  /** Lane D9: the test asked for raw Playwright access with `{ raw: true }`. */
  raw?: boolean
  /**
   * The whole address of each app's page whose driver tells it, redacted, from the `run` message, which `page.url()`
   * reads at once (lane D6, C-066); `notePageAddress` keeps it current.
   */
  addresses?: Readonly<Record<string, string>>
}

/**
 * A read of an inbox as the test asked for it: the call as the test wrote it, what it asks for, where the test sent it
 * from, and the time it gave itself with `{ timeout }`, when it gave one.
 */
export type InboxReading = { readonly label: string; readonly request: InboxRequest; readonly location: SourceLocation | undefined; readonly timeoutMs?: number }

/**
 * A wait the parent makes about files, as the test asked for it: the call as the test wrote it, what it waits for, where
 * the test sent it from, and its time in milliseconds, before the test's own time left cuts it.
 */
export type FilesWaiting = { readonly label: string; readonly request: FilesRequest; readonly location: SourceLocation | undefined; readonly timeoutMs: number }

/**
 * A wait for what an action opens on an app's page, as the test asked for it: the app, the call as the test wrote it,
 * where the test sent it from, the time it gave itself with `{ timeout }`, when it gave one, and the action, which the
 * wait runs once the page is armed.
 */
export type OpeningWait = {
  readonly app: string
  readonly label: string
  readonly location: SourceLocation | undefined
  readonly timeoutMs?: number | undefined
  readonly action: () => Promise<unknown>
}

/**
 * An answer to a dialog the test was given: the app whose page shows it, its id, whether to accept it and the text a
 * prompt takes, the call as the test wrote it and where, and the action that opened it, which the answer waits for.
 */
export type DialogAnswering = {
  readonly app: string
  readonly dialog: string
  readonly accept: boolean
  readonly promptText?: string | undefined
  readonly label: string
  readonly location: SourceLocation | undefined
  readonly acted: Promise<void>
}

/**
 * A check of an app's page, as the test asked for it: the matcher and its arguments, the element it was called on, absent
 * for a check of the page, its time, where the test sent it from, and whether the test asked for `expect.soft`.
 */
export type CheckAsking = {
  readonly app: string
  readonly check: CheckRecord
  readonly locator?: LocatorRecipe | undefined
  readonly timeoutMs: number
  readonly location: SourceLocation | undefined
  /** The step the test was in when it called `expect()`. */
  readonly stepId: string | undefined
  readonly soft: boolean
}

/** A change to an app's routes, as the test asked for it: the app, the call as the test wrote it, and where it was sent from. */
export type RouteChange = { readonly app: string; readonly label: string; readonly request: RouteRequest; readonly location: SourceLocation | undefined }

/**
 * A wait set up before its action, as `page.waitForEvent()` sets one up (C-032): the app, the call as the test wrote it,
 * where the test sent it from, and the time it gave itself with `{ timeout }`, when it gave one. It holds no app, so the
 * action that opens what it waits for goes as an ordinary command.
 */
export type AheadWait = {
  readonly app: string
  readonly label: string
  readonly location: SourceLocation | undefined
  readonly timeoutMs?: number | undefined
}

/** Where a wait for a dialog or a popup goes, and where the test sent it from. */
type WaitSending = { readonly app: string; readonly location: SourceLocation | undefined; readonly stepId: string | undefined }

/** What the parent is asked of a wait for a dialog or a popup. */
type WaitRequest = { kind: 'wait'; waitForEvent?: true } | { kind: 'stop'; wait: number }

/** How a test ended, as the child reports it. */
export type Verdict = { status: 'passed' | 'failed'; failure?: Failure; assertionCount: number; durationMs: number }

/** A page command a test's action sends: every command but a look. */
export type ActionCommand = Exclude<PageCommand, { kind: 'observe' | 'observePage' | 'observeLayout' | 'observeScreenshot' | 'observeLoadState' }>
type Progress = { readonly observed: boolean; readonly settled: boolean; readonly reason: unknown }
type Tracked = Work & { kind: 'action' | 'assertion' | 'read' | 'step'; operation: Progress }
type Ending = { kind: 'returned' } | { kind: 'threw'; error: unknown } | { kind: 'aborted' }
/** The blocks whose `beforeAll` hooks ran in this process and whose `afterAll` hooks have not, with the failure their tests get. */
export type OpenBlocks = Map<BlockHooks, Failure | undefined>
/** A fixture whose function has run up to `use()`: the value it handed over, and the rest of its function. */
export type FixtureBegun = { readonly value: Promise<unknown>; readonly tearDown: () => Promise<void> }
/** A command's budget, where the test sent it from, and the time the call gave itself, when it gave one. */
type Sending = { readonly timeoutMs: number; readonly location: SourceLocation | undefined; readonly callTimeoutMs?: number }
/** The times an app's page gives calls that name none: every call's, and the navigations' own. */
type DefaultTimes = { readonly all?: number; readonly navigation?: number }

// Commands that open a document, which the navigation budget times; the parent applies the same rule.
const navigationKinds: ReadonlySet<string> = new Set(['goto', 'reload', 'goBack', 'goForward'])

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

// What `beforeAll` and `afterAll` hooks receive: they run once for a block's tests, so no test's pages.
const noPages: RuntimeContext = Object.freeze({})
// A block as a sentence names it: its `test.describe` name, or the file.
const blockName = (block: BlockHooks): string => (block.describe === undefined ? 'the file' : JSON.stringify(block.describe.name))

/**
 * One test running in the child. It runs the test's hooks and function, sends each app's commands one at a
 * time, tracks every action, assertion and step the test creates, records each failure as it happens, and
 * decides the verdict.
 */
export class TestRun {
  readonly testId: string
  readonly attemptId: string
  readonly name: string
  readonly timeouts: Timeouts
  readonly time: RunTime
  readonly #options: TestRunOptions
  readonly #startedAt: number
  readonly #deadline: Deadline
  readonly #failures: Failure[] = []
  // The failures thrown into the test's code, and those of them that came back to Retest as nobody caught them.
  readonly #thrown = new Set<Failure>()
  readonly #escaped = new Set<Failure>()
  readonly #answers = new Map<number, (result: CommandResult) => void>()
  readonly #evaluations = new Map<number, (answer: EvaluationAnswer) => void>()
  readonly #checks = new Map<number, (answer: CheckAnswer) => void>()
  readonly #inboxReads = new Map<number, (answer: InboxAnswer) => void>()
  // Waits for dialogs and popups and answers to dialogs, by id; a wait is answered more than once, armed then opened.
  readonly #pageWaits = new Map<number, (answer: DialogAnswer | PopupAnswer) => void>()
  // The dialogs the test was given and has not answered yet, by id, with the call that gave each and where.
  readonly #dialogsOpen = new Map<string, { readonly type: DialogType; readonly call: string; readonly location: SourceLocation | undefined }>()
  // How the action running on each app ends, for a dialog `page.waitForEvent()` gave while it ran: its answer waits for
  // that action, as the wrapping form's waits for its own. Never the action's own operation, which only test code observes.
  readonly #acting = new Map<string, Promise<void>>()
  readonly #filesRequests = new Map<number, (answer: FilesAnswer) => void>()
  readonly #routeChanges = new Map<number, (answer: RouteReply) => void>()
  readonly #reads = new Map<number, (answer: ReadAnswer) => void>()
  // The whole address of each app's page, on a driver that tells it, as the parent last said it committed (C-066).
  readonly #addresses: Map<string, string>
  // Lane D9: each app's share of the browser launched for this test alone, by app, joined once; and the parent's answers.
  readonly #rawJoins = new Map<string, Promise<JoinedRaw>>()
  readonly #rawAnswers = new Map<number, (answer: RawAnswer) => void>()
  readonly #lanes = new CommandLanes()
  // The time each app's page gives a call that names none, as `page.setDefaultTimeout()` and
  // `page.setDefaultNavigationTimeout()` set it (C-169).
  readonly #defaultTimes = new Map<string, DefaultTimes>()
  readonly #aborted = Promise.withResolvers<void>()
  // Each fixture's value by the fixture, and the tear-downs of those set up, in the order they were set up.
  readonly #fixtures = new Map<object, Promise<unknown>>()
  readonly #tearDowns: { readonly name: string; readonly run: (stepId: string) => Promise<void> }[] = []
  // Work created since the last function the test ran returned; each function answers for its own.
  #tracked: Tracked[] = []
  #assertionCount = 0
  #stepCount = 0
  #state: 'running' | 'aborted' | 'finished' = 'running'

  constructor(options: TestRunOptions) {
    this.#options = options
    this.testId = options.testId
    this.attemptId = options.attemptId
    this.name = options.name
    this.timeouts = options.timeouts
    this.time = options.time ?? hostTime
    this.#startedAt = this.time.now()
    this.#deadline = new Deadline(options.timeouts.test, { startedAt: this.#startedAt, clock: this.time.now })
    this.#addresses = new Map(Object.entries(options.addresses ?? {}))
  }

  /**
   * The whole address of an app's page as the parent last told it, redacted, or undefined for a page whose driver does not
   * tell it, whose address is read with a look (lane D6, C-066).
   */
  address(app: string): string | undefined {
    return this.#addresses.get(app)
  }

  /** Keeps the address an app's page committed, as the parent tells it, for `page.url()` to read at once. */
  notePageAddress(app: string, url: string): void {
    this.#addresses.set(app, url)
  }

  /**
   * Asks the parent for a read of an app's page or of an element, or for a wait (lane D6): the parent looks itself
   * through the looks it serves and records, until it can answer or `timeoutMs` runs out, and answers with the value
   * alone, which `take` turns into what the test's method gives. It runs as `read` does: at once, on no app where an
   * action is running. A failure is the parent's own.
   */
  requestRead<T>(app: string, request: ReadRequest, timeoutMs: number, label: string, take: (value: ReadValue) => T): Operation<T> {
    const location = this.location()
    return this.read(app, label, location, async () => {
      const id = this.#options.nextCommandId()
      const stepId = currentScope()?.stepId
      const { promise, resolve } = Promise.withResolvers<ReadAnswer>()
      this.#reads.set(id, resolve)
      this.#options.send({
        type: 'read',
        testId: this.testId,
        attemptId: this.attemptId,
        id,
        app,
        request,
        timeoutMs,
        ...(location === undefined ? {} : { location }),
        ...(stepId === undefined ? {} : { stepId }),
      })
      const answer = await promise
      if (!answer.ok) throw this.fail(withLocation(answer.failure, location))
      return take(answer.value)
    })
  }

  resolveRead(id: number, answer: ReadAnswer): void {
    const resolve = this.#reads.get(id)
    if (resolve === undefined) return
    this.#reads.delete(id)
    resolve(answer)
  }

  /** The apps the parent opened for the test, in order: its declared apps, or its default app. */
  get apps(): readonly string[] {
    return this.#options.apps
  }

  /** Lane D9: whether the test asked for raw Playwright access, and so is typed no secret. */
  get raw(): boolean {
    return this.#options.raw === true
  }

  /** Where the test code that called into Retest sits. */
  location(): SourceLocation | undefined {
    return callerLocation(this.#options.rootDir)
  }

  /** Records a failure against the test and returns the error to throw into test code. */
  fail(problem: Failure): RetestError {
    this.record(problem)
    this.#thrown.add(problem)
    return new RetestError(problem)
  }

  /** Records a failure. Once the test has been stopped or has ended, nothing more counts against it. */
  record(problem: Failure): void {
    if (this.#state === 'running') this.#failures.push(problem)
  }

  /**
   * Records something thrown that nobody handled. A Retest error the test recorded where it happened is
   * not recorded again; one thrown outside any test, such as `expect()` called from a stray callback, is.
   * `origin` is the test whose code threw it, when that code ran inside a test; an earlier test is named.
   */
  recordThrown(error: unknown, origin?: TestRun): void {
    if (this.#isRecorded(error)) return
    const problem = failureFrom(error, this.#options.rootDir)
    this.record(origin === undefined || origin === this ? problem : fromEarlierTest(problem, origin.name))
  }

  /** Records what the test's code threw and nobody caught. A failure Retest threw into that code then was not caught there. */
  recordEscaped(error: unknown, origin?: TestRun): void {
    if (error instanceof RetestError) this.#escaped.add(error.failure)
    this.recordThrown(error, origin)
  }

  /**
   * Runs the test: the `afterAll` hooks of the open blocks it is not in, the `beforeAll` hooks of its blocks not open yet,
   * its `beforeEach` hooks until one throws, its function if none did, every `afterEach` hook and its fixtures' tear-down.
   * Then it decides the verdict. It stops waiting at once when the parent aborts. A setup runs in no block's hooks.
   */
  async execute(test: RunnableTest, open: OpenBlocks = new Map()): Promise<Verdict> {
    const built = testContext(this, test.apps, this.#options.apps)
    if ('failure' in built) {
      this.record(built.failure)
      return this.#finish(false)
    }
    const { context } = built
    const blocks = test.setup === true ? [] : (test.hooks.blocks ?? [])
    let ending = await this.#afterAll(open, blocks)
    if (ending.kind === 'returned') ending = await this.#beforeAll(blocks, open)
    if (ending.kind === 'returned') {
      ending = await this.#hooks('beforeEach', test.hooks.beforeEach, context)
      if (ending.kind === 'returned') ending = await this.#phase('the test', () => test.body(context))
      if (ending.kind !== 'aborted') ending = await this.#hooks('afterEach', test.hooks.afterEach, context)
    }
    for (const { name, run } of this.#tearDowns.toReversed()) {
      if (ending.kind !== 'aborted') ending = await this.#hook('fixture', undefined, run, name)
    }
    return this.#finish(ending.kind === 'aborted')
  }

  /** Runs the `afterAll` hooks of every block still open in this process, as the parent closes it. */
  async closeBlocks(open: OpenBlocks): Promise<void> {
    await this.#afterAll(open, [])
    this.#finish(false)
  }

  /**
   * A fixture's value in this test, set up the first time a function of the test names it. `begin` runs the fixture's
   * function in a step marked as a fixture, up to `use()`. The rest of the function runs in a step of its own after the
   * afterEach hooks, the fixture set up last first, even when the test failed.
   */
  fixture(key: object, name: string, begin: () => Promise<FixtureBegun>): Promise<unknown> {
    const known = this.#fixtures.get(key)
    if (known !== undefined) return known
    let stepId = this.#startStep(name, undefined, { hook: 'fixture' })
    const startedAt = this.time.now()
    const recordedBefore = this.#failures.length
    // The fixture's function keeps the scope it was called in after use(), so it reads whichever of its steps is open.
    const scope: Scope = { run: this, get stepId() { return stepId } }
    const value = callInScope(scope, begin).then(async ({ value, tearDown }) => {
      const given = await value
      const run = (tearDownStep: string): Promise<void> => {
        stepId = tearDownStep
        return tearDown()
      }
      this.#tearDowns.push({ name, run })
      return given
    })
    this.#fixtures.set(key, value)
    value.then(
      () => this.#finishStep(stepId, startedAt, this.#failures[recordedBefore]),
      (error: unknown) => this.#finishStep(stepId, startedAt, failureFrom(error, this.#options.rootDir)),
    )
    return value
  }

  /** The parent stopped the test: refuse new commands and stop waiting for its code. */
  abort(): void {
    if (this.#state !== 'running') return
    this.#state = 'aborted'
    this.#aborted.resolve()
  }

  resolveCommand(id: number, result: CommandResult): void {
    const answer = this.#answers.get(id)
    if (answer === undefined) return
    this.#answers.delete(id)
    answer(result)
  }

  /**
   * Asks the parent to run an AI check. The parent captures the evidence, calls the judge and records the verdict
   * itself; the answer only tells the test how it went. Ids share the command counter, so an answer meant for an
   * earlier test never reaches a later one.
   */
  requestEvaluation(call: EvaluationCall, location: SourceLocation | undefined): Promise<EvaluationAnswer> {
    const id = this.#options.nextCommandId()
    const stepId = currentScope()?.stepId
    const { promise, resolve } = Promise.withResolvers<EvaluationAnswer>()
    this.#evaluations.set(id, resolve)
    this.#options.send({ type: 'evaluate', testId: this.testId, attemptId: this.attemptId, id, call, ...(location === undefined ? {} : { location }), ...(stepId === undefined ? {} : { stepId }) })
    return promise
  }

  /**
   * Asks the parent to read an inbox. The parent reads the mailbox, looks again until a message arrives or the read's
   * time runs out, and answers with the message, its codes and links hidden; `wrap` turns that answer into what the
   * test receives. The read touches no page, so it holds no app, and it starts at once. Its time is its own `timeoutMs`,
   * or the assertion budget, cut to what the test has left. It changes what the next read gives, so it may not run
   * inside the function `expect.poll` calls.
   */
  readInbox<T>({ label, request, location, timeoutMs }: InboxReading, wrap: (message: ReceivedMessageRecord) => T): Operation<T> {
    const work = { label, location }
    const operation = this.#track<T>('read', work)
    const refusal = this.#refusal() ?? this.#whileReading(work)
    if (refusal !== undefined) {
      operation.reject(refusal)
      return operation
    }
    const id = this.#options.nextCommandId()
    const stepId = currentScope()?.stepId
    this.#inboxReads.set(id, (answer) => {
      if (answer.ok) operation.resolve(wrap(answer.message))
      else operation.reject(this.fail(withLocation(answer.failure, location)))
    })
    const budget = this.assertionBudget(timeoutMs ?? this.timeouts.assertion)
    this.#options.send({ type: 'inbox', testId: this.testId, attemptId: this.attemptId, id, request, timeoutMs: budget, ...(location === undefined ? {} : { location }), ...(stepId === undefined ? {} : { stepId }) })
    return operation
  }

  resolveInbox(id: number, answer: InboxAnswer): void {
    const resolve = this.#inboxReads.get(id)
    if (resolve === undefined) return
    this.#inboxReads.delete(id)
    resolve(answer)
  }

  /**
   * Asks the parent to arm an app's page for the next JavaScript dialog, runs the action once the page is armed, and
   * resolves with what `wrap` makes of the dialog as soon as it opens. The action is still waiting then, since a page
   * holds the input that opened a dialog until the dialog is answered; `wrap` is given the action's own promise, which
   * settles once the action does. An action that fails before any dialog opened fails the wait with its own failure,
   * and the parent stops waiting. A wait that sees no dialog in its time fails, unless its action failed meanwhile,
   * whose failure it gives instead. The wait acts on a page, so it may not run inside the function `expect.poll` calls.
   */
  waitForDialog<T>(wait: OpeningWait, wrap: (dialog: DialogRecord, acted: Promise<void>) => T): Operation<T> {
    return this.#waitForOpening('dialog', wait, (answer, acted) => {
      if (!('dialog' in answer)) throw new Error('Retest answered a wait for a dialog with a page')
      this.#dialogsOpen.set(answer.dialog.id, { type: answer.dialog.type, call: 'page.dialog()', location: wait.location })
      return wrap(answer.dialog, acted)
    })
  }

  /**
   * Asks the parent to arm an app's page for its next JavaScript dialog, at once, and resolves with what `wrap` makes of
   * the dialog as soon as it opens, as `page.waitForEvent('dialog')` does (C-032). The wait is set up before the action
   * that opens the dialog, which the test sends as an ordinary command, so the wait holds no app and is no second
   * command. `wrap` is given how the action running on the app when the dialog opened ends, so its answer waits for that
   * action, as the wrapping form's does. A wait nothing awaited fails as `not_awaited`. Only the Playwright driver serves
   * it; the parent refuses it by name on any other page.
   */
  waitForDialogAhead<T>(wait: AheadWait, wrap: (dialog: DialogRecord, acted: Promise<void>) => T): Operation<T> {
    return this.#waitAhead('dialog', wait, (answer) => {
      if (!('dialog' in answer)) throw new Error('Retest answered a wait for a dialog with a page')
      this.#dialogsOpen.set(answer.dialog.id, { type: answer.dialog.type, call: wait.label, location: wait.location })
      return wrap(answer.dialog, this.#acting.get(wait.app) ?? Promise.resolve())
    })
  }

  /**
   * As `waitForDialogAhead`, for the next page an app's page opens, as `page.waitForEvent('popup')` does: the parent hands
   * it over as an app of its own, and the wait resolves with what `wrap` makes of it once its first document has come.
   */
  waitForPopupAhead<T>(wait: AheadWait, wrap: (popup: PopupRecord) => T): Operation<T> {
    return this.#waitAhead('popup', wait, (answer) => {
      if (!('popup' in answer)) throw new Error('Retest answered a wait for a page with a dialog')
      return wrap(answer.popup)
    })
  }

  /**
   * As `waitForDialog`, for the next page the action opens: the parent hands it over as an app of its own, and the wait
   * resolves with what `wrap` makes of it once the action is over too, so the next command to the page that opened it
   * never meets the action still running. An action that fails fails the wait with its own failure.
   */
  waitForPopup<T>(wait: OpeningWait, wrap: (popup: PopupRecord) => T): Operation<T> {
    return this.#waitForOpening('popup', wait, async (answer, acted) => {
      if (!('popup' in answer)) throw new Error('Retest answered a wait for a page with a dialog')
      await acted
      return wrap(answer.popup)
    })
  }

  /**
   * Asks the parent to answer a dialog the test was given, then waits for the action that opened it, so the answer's
   * step ends once its action has. An answer the parent could not give fails, and an action that failed fails it too,
   * with its own failure. It acts on a page, so it may not run inside the function `expect.poll` calls.
   */
  answerDialog({ app, dialog, accept, promptText, label, location, acted }: DialogAnswering): Operation<void> {
    const work = { label, location }
    const operation = this.#track<void>('read', work)
    const refusal = this.#refusal() ?? this.#whileReading(work)
    if (refusal !== undefined) {
      operation.reject(refusal)
      return operation
    }
    this.#dialogsOpen.delete(dialog)
    const id = this.#options.nextCommandId()
    const stepId = currentScope()?.stepId
    this.#pageWaits.set(id, (answer) => {
      this.#pageWaits.delete(id)
      if (answer.kind === 'answered') acted.then(() => operation.resolve(), (error: unknown) => operation.reject(error))
      else if (answer.kind === 'failed') operation.reject(this.fail(withLocation(answer.failure, location)))
    })
    const request = { kind: 'answer' as const, dialog, accept, ...(promptText === undefined ? {} : { promptText }) }
    const timeoutMs = this.assertionBudget(this.timeouts.action)
    this.#options.send({ type: 'dialog', testId: this.testId, attemptId: this.attemptId, id, app, request, timeoutMs, ...(location === undefined ? {} : { location }), ...(stepId === undefined ? {} : { stepId }) })
    return operation
  }

  resolveDialog(id: number, answer: DialogAnswer): void {
    this.#pageWaits.get(id)?.(answer)
  }

  resolvePopup(id: number, answer: PopupAnswer): void {
    this.#pageWaits.get(id)?.(answer)
  }

  // The wait is armed before the action runs, so the parent hands over what the action's first command opens. The
  // answer to the request comes on another turn, so the action runs in the scope the test called from, as its step.
  #waitForOpening<T>(kind: 'dialog' | 'popup', { app, label, location, timeoutMs, action }: OpeningWait, take: (answer: Extract<DialogAnswer | PopupAnswer, { kind: 'opened' }>, acted: Promise<void>) => T | Promise<T>): Operation<T> {
    const work = { label, location }
    const operation = this.#track<T>('read', work)
    const refusal = this.#refusal() ?? this.#whileReading(work)
    if (refusal !== undefined) {
      operation.reject(refusal)
      return operation
    }
    const scope: Scope = currentScope() ?? { run: this }
    const id = this.#options.nextCommandId()
    const sending = { app, location, stepId: scope.stepId }
    let acted: Promise<void> | undefined
    let opened = false
    const fail = (problem: Failure): void => operation.reject(this.fail(withLocation(problem, location)))
    this.#pageWaits.set(id, (answer) => {
      if (answer.kind === 'armed') {
        const running = callInScope(scope, action).then(() => undefined)
        acted = running
        running.then(undefined, (error: unknown) => {
          if (opened) return
          this.#pageWaits.delete(id)
          this.#sendWait(kind, this.#options.nextCommandId(), { kind: 'stop', wait: id }, 1, sending)
          operation.reject(error)
        })
        return
      }
      this.#pageWaits.delete(id)
      if (answer.kind === 'opened') {
        opened = true
        // The action may still be running: `take` is given its promise, so its own end is never lost.
        const settled = acted ?? Promise.resolve()
        Promise.resolve()
          .then(() => take(answer, settled))
          .then((value) => operation.resolve(value), (error: unknown) => operation.reject(error))
        return
      }
      if (answer.kind !== 'failed') return
      // The action's own failure says more than a wait that saw nothing while the action ran.
      if (acted === undefined) fail(answer.failure)
      else acted.then(() => fail(answer.failure), (error: unknown) => operation.reject(error))
    })
    this.#sendWait(kind, id, { kind: 'wait' }, this.assertionBudget(timeoutMs ?? this.defaultTime(app, 'action') ?? this.timeouts.action), sending)
    return operation
  }

  // A wait set up before its action: armed at once, it runs nothing of its own, and settles when the parent answers it.
  #waitAhead<T>(kind: 'dialog' | 'popup', { app, label, location, timeoutMs }: AheadWait, take: (answer: Extract<DialogAnswer | PopupAnswer, { kind: 'opened' }>) => T): Operation<T> {
    const work = { label, location }
    const operation = this.#track<T>('read', work)
    const refusal = this.#refusal() ?? this.#whileReading(work)
    if (refusal !== undefined) {
      operation.reject(refusal)
      return operation
    }
    const id = this.#options.nextCommandId()
    this.#pageWaits.set(id, (answer) => {
      if (answer.kind === 'armed') return
      this.#pageWaits.delete(id)
      if (answer.kind === 'opened') {
        try {
          operation.resolve(take(answer))
        } catch (error) {
          operation.reject(error)
        }
        return
      }
      if (answer.kind === 'failed') operation.reject(this.fail(withLocation(answer.failure, location)))
    })
    const sending = { app, location, stepId: currentScope()?.stepId }
    this.#sendWait(kind, id, { kind: 'wait', waitForEvent: true }, this.assertionBudget(timeoutMs ?? this.timeouts.action), sending)
    return operation
  }

  #sendWait(kind: 'dialog' | 'popup', id: number, request: WaitRequest, timeoutMs: number, { app, location, stepId }: WaitSending): void {
    const scope = { testId: this.testId, attemptId: this.attemptId, id, app, timeoutMs, ...(location === undefined ? {} : { location }), ...(stepId === undefined ? {} : { stepId }) }
    this.#options.send(kind === 'dialog' ? { type: 'dialog', ...scope, request } : { type: 'popup', ...scope, request })
  }

  /**
   * Asks the parent to wait for what `request` names, runs `action` meanwhile when one is given, and resolves with what
   * `wrap` makes of the parent's answer once the action is over and the parent has answered. The wait holds no app, so
   * the action's own commands go as they would without it; the request goes first, so the parent is waiting before
   * the action's first command arrives. An action that fails fails the wait with its own failure, and the parent lets go
   * of what it armed. A wait with an action acts on a page, so it may not run inside the function `expect.poll` calls.
   */
  awaitFiles<T>({ label, request, location, timeoutMs }: FilesWaiting, wrap: (answer: Extract<FilesAnswer, { ok: true }>) => T | Promise<T>, action?: () => unknown): Operation<T> {
    const work = { label, location }
    const operation = this.#track<T>('read', work)
    // A wait for a picker or a download arms a page, whether its action comes with it or after it (C-032).
    const arming = action !== undefined || (request.kind !== 'saved' && request.kind !== 'release' && request.waitForEvent === true)
    const refusal = this.#refusal() ?? (arming ? this.#whileReading(work) : undefined)
    if (refusal !== undefined) {
      operation.reject(refusal)
      return operation
    }
    const id = this.#sendFiles(request, smallestBudget(timeoutMs, this.#deadline.commandTimeoutMs), location)
    const answered = new Promise<FilesAnswer>((resolve) => this.#filesRequests.set(id, resolve))
    started(action).then(
      async () => {
        const answer = await answered
        if (!answer.ok) return operation.reject(this.fail(withLocation(answer.failure, location)))
        try {
          operation.resolve(await wrap(answer))
        } catch (error) {
          operation.reject(error)
        }
      },
      (error: unknown) => {
        this.#filesRequests.delete(id)
        this.#sendFiles({ kind: 'release', request: id }, 1, location)
        operation.reject(error)
      },
    )
    return operation
  }

  resolveFiles(id: number, answer: FilesAnswer): void {
    const resolve = this.#filesRequests.get(id)
    if (resolve === undefined) return
    this.#filesRequests.delete(id)
    resolve(answer)
  }

  /**
   * Asks the parent to change an app's routes, and resolves once the page holds the change, so the test's next command
   * to the page meets it. It needs the app to itself, as an action does: a request already on its way when the routes
   * change could meet either. Its time is the action budget, cut to what the test has left. It changes what the page's
   * requests get, so it may not run inside the function `expect.poll` calls.
   */
  changeRoutes({ app, label, request, location }: RouteChange): Operation<void> {
    const work = { label, location }
    const operation = this.#track<void>('read', work)
    const refusal = this.#refusal() ?? this.#whileReading(work) ?? this.#clash(app, work, 'action')
    if (refusal !== undefined) {
      operation.reject(refusal)
      return operation
    }
    this.#lanes.startAction(app, work)
    const id = this.#options.nextCommandId()
    const stepId = currentScope()?.stepId
    this.#routeChanges.set(id, (answer) => {
      this.#lanes.endAction(app, work)
      if (answer.ok) operation.resolve()
      else operation.reject(this.fail(withLocation(answer.failure, location)))
    })
    const timeoutMs = this.assertionBudget(this.timeouts.action)
    this.#options.send({ type: 'route', testId: this.testId, attemptId: this.attemptId, id, app, request, timeoutMs, ...(location === undefined ? {} : { location }), ...(stepId === undefined ? {} : { stepId }) })
    return operation
  }

  resolveRoute(id: number, answer: RouteReply): void {
    const resolve = this.#routeChanges.get(id)
    if (resolve === undefined) return
    this.#routeChanges.delete(id)
    resolve(answer)
  }

  /**
   * Lane D9: Playwright's own page for an app's page, in a test with raw Playwright access. The parent shares the browser
   * it launched for this test alone, and this process joins it, once for each app: every later call gives the same page.
   * It sends nothing to the page, and needs no action running on the app, as a read does.
   */
  rawPage(app: string, location: SourceLocation | undefined): Operation<PlaywrightPage> {
    return this.read(app, 'page.raw()', location, async () => {
      if (!this.raw) throw this.fail(withLocation(rawNotDeclared(), location))
      let joining = this.#rawJoins.get(app)
      if (joining === undefined) {
        joining = this.#joinRaw(app, location)
        this.#rawJoins.set(app, joining)
      }
      const joined = await joining
      if (!joined.ok) throw this.fail(withLocation(joined.failure, location))
      return joined.page
    })
  }

  resolveRaw(id: number, answer: RawAnswer): void {
    const resolve = this.#rawAnswers.get(id)
    if (resolve === undefined) return
    this.#rawAnswers.delete(id)
    resolve(answer)
  }

  /**
   * Lane D9: ends this process's connections to the browsers it joined, within `timeoutMs`. The browsers go on for the
   * parent, which ends them with the test.
   */
  async leaveRaw(timeoutMs: number): Promise<void> {
    const joins = [...this.#rawJoins.values()]
    this.#rawJoins.clear()
    if (joins.length === 0) return
    const { leaveRaw } = await import('./raw-page.ts')
    const leaving = Promise.all(joins.map(async (joining) => {
      const joined = await joining
      if (joined.ok) await leaveRaw(joined.browser)
    }))
    const stop = new AbortController()
    await Promise.race([leaving.catch(() => undefined), this.time.sleep(timeoutMs, stop.signal).catch(() => undefined)])
    stop.abort()
  }

  // Asks the parent for the browser's share, then joins it in this process within the action budget.
  async #joinRaw(app: string, location: SourceLocation | undefined): Promise<JoinedRaw> {
    const id = this.#options.nextCommandId()
    const stepId = currentScope()?.stepId
    const { promise, resolve } = Promise.withResolvers<RawAnswer>()
    this.#rawAnswers.set(id, resolve)
    const deadline = new Deadline(this.assertionBudget(this.timeouts.action))
    this.#options.send({ type: 'raw', testId: this.testId, attemptId: this.attemptId, id, app, timeoutMs: deadline.commandTimeoutMs, ...(location === undefined ? {} : { location }), ...(stepId === undefined ? {} : { stepId }) })
    const answer = await promise
    if (!answer.ok) return answer
    const { joinRaw } = await import('./raw-page.ts')
    return joinRaw(answer.endpoint, answer.engine, deadline.commandTimeoutMs)
  }

  /**
   * The folder a path a test wrote is read against, as an import's is: that of the file the call came from, or the
   * test's own file when the call's place is unknown.
   */
  callerFolder(location: SourceLocation | undefined): string {
    return dirname(join(this.#options.rootDir, location?.file ?? this.#options.file))
  }

  #sendFiles(request: FilesRequest, timeoutMs: number, location: SourceLocation | undefined): number {
    const id = this.#options.nextCommandId()
    const stepId = currentScope()?.stepId
    this.#options.send({ type: 'files', testId: this.testId, attemptId: this.attemptId, id, request, timeoutMs, ...(location === undefined ? {} : { location }), ...(stepId === undefined ? {} : { stepId }) })
    return id
  }

  /**
   * Asks the parent to check an app's page. The parent looks, judges each look and looks again until the check passes or
   * its time runs out, writes the assertion itself, and answers how it ended; this process never sees a verdict it could
   * change. Ids share the command counter, so an answer meant for an earlier test never reaches a later one. A test that
   * has ended asks nothing, and gets the refusal.
   */
  requestCheck({ app, check, locator, timeoutMs, location, stepId, soft }: CheckAsking): Promise<CheckAnswer> {
    const refusal = this.#refusal()
    if (refusal !== undefined) return Promise.resolve({ ok: false, failure: refusal.failure })
    const id = this.#options.nextCommandId()
    const { promise, resolve } = Promise.withResolvers<CheckAnswer>()
    this.#checks.set(id, resolve)
    this.#options.send({
      type: 'check',
      testId: this.testId,
      attemptId: this.attemptId,
      id,
      app,
      check,
      ...(locator === undefined ? {} : { locator }),
      timeoutMs,
      ...(soft ? { soft: true as const } : {}),
      ...(location === undefined ? {} : { location }),
      ...(stepId === undefined ? {} : { stepId }),
    })
    return promise
  }

  resolveCheck(id: number, answer: CheckAnswer): void {
    const resolve = this.#checks.get(id)
    if (resolve === undefined) return
    this.#checks.delete(id)
    resolve(answer)
  }

  resolveEvaluation(id: number, answer: EvaluationAnswer): void {
    const resolve = this.#evaluations.get(id)
    if (resolve === undefined) return
    this.#evaluations.delete(id)
    resolve(answer)
  }

  emit(event: ChildEvent): void {
    if (this.#state !== 'finished') this.#options.send({ type: 'event', event })
  }

  countAssertion(): void {
    if (this.#state === 'running') this.#assertionCount++
  }

  /** How long an assertion may keep looking: its own budget, or `ownMs`, cut to what the test has left. */
  assertionBudget(ownMs: number = this.timeouts.assertion): number {
    return smallestBudget(ownMs, this.#deadline.commandTimeoutMs)
  }

  /**
   * Sets the time an app's page gives each call that names no `{ timeout }` of its own: every action, every wait for
   * what the page opens and, unless a navigation time is set, every `goto`, `reload`, `goBack` and `goForward`; or,
   * for `navigation`, those four alone. Longer or shorter than the config's budget, and always inside the test's time
   * (C-169). The page checked `timeoutMs` is a whole number of milliseconds Retest takes.
   */
  setDefaultTime(app: string, kind: 'all' | 'navigation', timeoutMs: number): void {
    const set = this.#defaultTimes.get(app) ?? {}
    this.#defaultTimes.set(app, kind === 'all' ? { ...set, all: timeoutMs } : { ...set, navigation: timeoutMs })
  }

  /**
   * The time a call on an app takes when it named none of its own: what the test set for the app's page, for a
   * navigation its navigation time first, or undefined when the test set none and the config's budget applies.
   */
  defaultTime(app: string, kind: 'action' | 'navigation'): number | undefined {
    const set = this.#defaultTimes.get(app)
    if (set === undefined) return undefined
    return kind === 'navigation' ? (set.navigation ?? set.all) : set.all
  }

  /**
   * Starts an action on an app at once. It fails straight away if anything else is running on that app. `options`
   * are what the test passed the action, such as `{ timeout: 2000 }`, which sets its time, longer or shorter than the
   * config's budget, inside the test's time (C-169); without one, the page's default time does, when the test set one.
   */
  action(app: string, command: ActionCommand, location: SourceLocation | undefined, options?: unknown): Operation<void> {
    return this.actionRead(app, command, location, readCallOptions(calledMethod(command), options))
  }

  /**
   * `action`, with its options already read by the method that took them, as a pointer action reads its button,
   * modifiers, position, click count and delay beside its time (C-017); a refusal rejects the action as `action` does.
   */
  actionRead(app: string, command: ActionCommand, location: SourceLocation | undefined, read: ReadCallOptions): Operation<void> {
    return this.actionAnswered<void>(app, command, { location, read }, () => undefined)
  }

  /**
   * `actionRead`, resolved with what `answer` makes of the page's answer, as `selectOption` resolves with the values it
   * chose (C-020).
   */
  actionAnswered<T>(app: string, command: ActionCommand, { location, read }: { readonly location: SourceLocation | undefined; readonly read: ReadCallOptions }, answer: (result: Extract<CommandResult, { ok: true }>) => T): Operation<T> {
    const work = { label: describeCommand(command), location }
    const operation = this.#track<T>('action', work)
    if (!read.ok) {
      const refused = failure('usage', read.problem, location)
      operation.reject(this.#refusal() ?? this.fail(read.rule === undefined ? refused : { ...refused, details: { rule: read.rule } }))
      return operation
    }
    const refusal = this.#refusal() ?? this.#whileReading(work) ?? this.#clash(app, work, 'action')
    if (refusal !== undefined) {
      operation.reject(refusal)
      return operation
    }
    this.#lanes.startAction(app, work)
    const navigation = navigationKinds.has(command.kind)
    const budget = navigation ? this.timeouts.navigation : this.timeouts.action
    const asked = read.timeoutMs ?? this.defaultTime(app, navigation ? 'navigation' : 'action')
    const own = asked === undefined ? {} : { callTimeoutMs: asked }
    const timeoutMs = asked ?? budget
    const acting = this.#startActing(app)
    void this.#send(app, command, { timeoutMs, location, ...own }).then((result) => {
      this.#lanes.endAction(app, work)
      if (result.ok) {
        acting.end()
        operation.resolve(answer(result))
        return
      }
      const problem = this.fail(withLocation(result.failure, location))
      acting.end(problem)
      operation.reject(problem)
    })
    return operation
  }

  /**
   * An assertion that starts only when test code awaits it. One that looks at an app's page waits for no
   * action there; one that reads a value (`app` undefined) touches no page.
   */
  assertion(label: string, location: SourceLocation | undefined, check: () => Promise<void>, app?: string | readonly string[]): Operation<void> {
    const work = { label, location }
    const operation: Operation<void> = this.#track('assertion', work, () => this.#startAssertion(operation, work, check, app))
    return operation
  }

  /**
   * Reads an app's page once outside any check, its address and title, as `page.url()` and `page.title()` do inside
   * `read`. No assertion follows such a look, so it is not marked as a check's.
   */
  readPage(app: string, timeoutMs: number, location: SourceLocation | undefined): Promise<CommandResult> {
    const refusal = this.#refusal()
    if (refusal !== undefined) return Promise.resolve({ ok: false, failure: refusal.failure })
    return this.#send(app, { kind: 'observePage' }, { timeoutMs, location })
  }

  /**
   * Reads an app's page outside an assertion, as `page.url()` does: it starts at once, waits for no action, and fails
   * straight away if an action is running on that app. It only reads, so it may run inside the function
   * `expect.poll` calls.
   */
  read<T>(app: string, label: string, location: SourceLocation | undefined, read: () => Promise<T>): Operation<T> {
    const work = { label, location }
    const operation = this.#track<T>('read', work)
    const refusal = this.#refusal() ?? this.#clash(app, work, 'look')
    if (refusal !== undefined) {
      operation.reject(refusal)
      return operation
    }
    this.#lanes.startLook(app, work)
    read().then(
      (value) => {
        this.#lanes.endLook(app, work)
        operation.resolve(value)
      },
      (error: unknown) => {
        this.#lanes.endLook(app, work)
        operation.reject(error)
      },
    )
    return operation
  }

  /** Runs a named step inside the test and resolves with its value. */
  step<T>(name: string, body: () => T | Promise<T>, location: SourceLocation | undefined, parentStepId?: string): Operation<T> {
    const operation = this.#track<T>('step', { label: `test.step(${JSON.stringify(name)})`, location })
    const refusal = this.#refusal()
    if (refusal !== undefined) {
      operation.reject(refusal)
      return operation
    }
    const stepId = this.#startStep(name, location, { parentStepId })
    const startedAt = this.time.now()
    // A step inside the function `expect.poll` calls may only read, like the function around it.
    const scope: Scope = currentScope()?.reading === true ? { run: this, stepId, reading: true } : { run: this, stepId }
    callInScope(scope, body).then(
      (value) => {
        this.#finishStep(stepId, startedAt, undefined)
        operation.resolve(value)
      },
      (error: unknown) => {
        this.#finishStep(stepId, startedAt, failureFrom(error, this.#options.rootDir))
        operation.reject(error)
      },
    )
    return operation
  }

  /** Describes a location for a message: `line 7` in the test's own file, `file:line` elsewhere. */
  describeLine(location: SourceLocation | undefined): string {
    return describeLine(location, this.#options.file)
  }

  // Each block's `beforeAll` hooks run once in this process, before the first of its tests, as steps of that test. A
  // failure there fails that test, and each later test of the block with the same failure, without running their code.
  async #beforeAll(blocks: readonly BlockHooks[], open: OpenBlocks): Promise<Ending> {
    for (const block of blocks) {
      const failed = open.get(block)
      if (failed !== undefined) {
        this.record(failed)
        return { kind: 'threw', error: failed }
      }
      if (open.has(block)) continue
      open.set(block, undefined)
      this.#tellDue(open)
      const recordedBefore = this.#failures.length
      const ending = await this.#hooks('beforeAll', block.beforeAll, noPages)
      const problem = this.#failures[recordedBefore]
      if (ending.kind === 'aborted') return ending
      if (problem === undefined) continue
      open.set(block, { ...problem, message: `test.beforeAll() failed before ${JSON.stringify(this.name)}, so this test did not start. ${problem.message}` })
      return { kind: 'threw', error: problem }
    }
    return { kind: 'returned' }
  }

  // The `afterAll` hooks of each open block `kept` does not hold, innermost first. A block stays due while they run. Their
  // failures are the file's, sent as the process's own errors: the test that runs next did nothing wrong.
  async #afterAll(open: OpenBlocks, kept: readonly BlockHooks[]): Promise<Ending> {
    for (const block of [...open.keys()].filter((each) => !kept.includes(each)).toReversed()) {
      const recordedBefore = this.#failures.length
      const ending = await this.#hooks('afterAll', block.afterAll, noPages)
      if (ending.kind === 'aborted') return ending
      for (const problem of this.#failures.splice(recordedBefore)) {
        this.#options.send({ type: 'process-error', failure: { ...problem, message: `test.afterAll() of ${blockName(block)} failed: ${problem.message}` } })
      }
      open.delete(block)
      this.#tellDue(open)
    }
    return { kind: 'returned' }
  }

  // The parent keeps the names of the blocks whose `afterAll` hooks are due, to name them if the process ends first.
  #tellDue(open: OpenBlocks): void {
    this.#options.send({ type: 'after-all-due', blocks: [...open.keys()].filter((block) => block.afterAll.length > 0).map(blockName) })
  }

  // Each hook runs as a step marked with its kind. `beforeEach` and `beforeAll` hooks stop at the first that throws, and
  // `beforeAll` at one that records a failure; every `afterEach` and `afterAll` hook runs, beside the test's failures.
  async #hooks(kind: StepHook, hooks: readonly Hook[], context: RuntimeContext): Promise<Ending> {
    const recordedBefore = this.#failures.length
    for (const hook of hooks) {
      const ending = await this.#hook(kind, hook.location, () => hook.body(context))
      if (ending.kind === 'aborted' || (ending.kind === 'threw' && kind.startsWith('before'))) return ending
      if (kind === 'beforeAll' && this.#failures.length > recordedBefore) return ending
    }
    return { kind: 'returned' }
  }

  async #hook(kind: StepHook, location: SourceLocation | undefined, body: (stepId: string) => unknown, name: string = kind): Promise<Ending> {
    const stepId = this.#startStep(name, location, { hook: kind })
    const startedAt = this.time.now()
    const recordedBefore = this.#failures.length
    const ending = await this.#phase(kind === 'fixture' ? `the fixture ${name}` : `its ${kind} hook`, () => body(stepId), stepId)
    if (ending.kind !== 'aborted') this.#finishStep(stepId, startedAt, this.#failures[recordedBefore])
    return ending
  }

  // Runs one function of the test. When it ends, what it threw and any work it left behind are recorded.
  async #phase(what: string, body: () => unknown, stepId?: string): Promise<Ending> {
    const scope: Scope = stepId === undefined ? { run: this } : { run: this, stepId }
    const ending = await Promise.race<Ending>([
      callInScope(scope, body).then(
        (): Ending => ({ kind: 'returned' }),
        (error: unknown): Ending => ({ kind: 'threw', error }),
      ),
      this.#aborted.promise.then((): Ending => ({ kind: 'aborted' })),
    ])
    if (ending.kind === 'aborted') return ending
    // Rejections nobody handled are reported after the current microtasks; let them arrive first.
    await yieldToEventLoop()
    if (ending.kind === 'threw') this.recordEscaped(ending.error)
    for (const problem of this.#dialogsLeftOpen(what)) this.record(problem)
    for (const problem of this.#unfinishedWork(what)) this.record(problem)
    return ending
  }

  #startStep(name: string, location: SourceLocation | undefined, marks: { parentStepId?: string | undefined; hook?: StepHook }): string {
    this.#stepCount++
    const stepId = `step-${this.#stepCount}`
    this.emit({
      type: 'step.started',
      testId: this.testId,
      attemptId: this.attemptId,
      stepId,
      name,
      ...(marks.parentStepId === undefined ? {} : { parentStepId: marks.parentStepId }),
      ...(location === undefined ? {} : { location }),
      ...(marks.hook === undefined ? {} : { hook: marks.hook }),
    })
    return stepId
  }

  #finishStep(stepId: string, startedAt: number, problem: Failure | undefined): void {
    const scope = { testId: this.testId, attemptId: this.attemptId, stepId, durationMs: elapsedMs(startedAt, this.time.now) }
    if (problem === undefined) this.emit({ type: 'step.finished', ...scope, status: 'passed' })
    else this.emit({ type: 'step.finished', ...scope, status: 'failed', failure: problem })
  }

  // A check that looks at several apps, as an AI check over screenshots of each does, holds the look lane of every one.
  #startAssertion(operation: Operation<void>, work: Work, check: () => Promise<void>, app: string | readonly string[] | undefined): void {
    const apps = app === undefined ? [] : typeof app === 'string' ? [app] : app
    const refusal = this.#refusal() ?? apps.map((each) => this.#clash(each, work, 'look')).find((clash) => clash !== undefined)
    if (refusal !== undefined) return operation.reject(refusal)
    for (const each of apps) this.#lanes.startLook(each, work)
    check().then(
      () => {
        for (const each of apps) this.#lanes.endLook(each, work)
        operation.resolve()
      },
      (error: unknown) => {
        for (const each of apps) this.#lanes.endLook(each, work)
        operation.reject(error)
      },
    )
  }

  #send(app: string, command: PageCommand, sending: Sending): Promise<CommandResult> {
    const id = this.#options.nextCommandId()
    const stepId = currentScope()?.stepId
    const { promise, resolve } = Promise.withResolvers<CommandResult>()
    const { timeoutMs, location, callTimeoutMs } = sending
    this.#answers.set(id, resolve)
    this.#options.send({
      type: 'command',
      testId: this.testId,
      attemptId: this.attemptId,
      id,
      app,
      command,
      timeoutMs,
      ...(location === undefined ? {} : { location }),
      ...(stepId === undefined ? {} : { stepId }),
      ...(callTimeoutMs === undefined ? {} : { callTimeoutMs }),
    })
    return promise
  }

  // Remembers how an app's action ends until it does; a rejection here is never one test code must handle.
  #startActing(app: string): { end(problem?: RetestError): void } {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    promise.catch(() => undefined)
    this.#acting.set(app, promise)
    return {
      end: (problem) => {
        if (this.#acting.get(app) === promise) this.#acting.delete(app)
        if (problem === undefined) resolve()
        else reject(problem)
      },
    }
  }

  #track<T>(kind: Tracked['kind'], work: Work, start?: () => void): Operation<T> {
    const operation = new Operation<T>(start)
    this.#tracked.push({ ...work, kind, operation })
    return operation
  }

  #refusal(): RetestError | undefined {
    if (this.#state === 'running') return undefined
    return new RetestError(failure('interrupted', 'This test has already ended, so Retest sent nothing to the page.'))
  }

  #whileReading(work: Work): RetestError | undefined {
    if (currentScope()?.reading !== true) return undefined
    // R5: an action repeated inside a check could turn a failure into a pass (lane C4).
    const happened = `expect.poll() calls its function again on every look, so the function may only read. ${work.label} on ${this.describeLine(work.location)} would run again each time.`
    return this.fail(ruleRefusal('R5', { class: 'usage', happened, todo: 'Take the action out of the function, and run it once before expect.poll().', location: work.location }))
  }

  // An action needs the app to itself; an assertion's look only needs no action running there.
  #clash(app: string, next: Work, kind: 'action' | 'look'): RetestError | undefined {
    const running = this.#lanes.blocking(app, kind)
    if (running === undefined) return undefined
    const runningLine = this.describeLine(running.location)
    const happened = `${capitalize(runningLine)} (${running.label}) was still running when ${this.describeLine(next.location)} (${next.label}) sent the next command to ${app}. Retest sends one command at a time to each app.`
    const details = { running: lineOrNull(running.location), next: lineOrNull(next.location) }
    // R2: a second command sent while one runs fails, in the rule's form (lane C4).
    return this.fail(ruleRefusal('R2', { class: 'concurrent_commands', happened, todo: `Add await on ${runningLine}.`, details, location: next.location }))
  }

  // A test that made no check is not failed here: the runner counts the checks it judged and decides whether a pass
  // proved anything, so this process's word that it passed is never the last one.
  #finish(aborted: boolean): Verdict {
    const durationMs = elapsedMs(this.#startedAt, this.time.now)
    const assertionCount = this.#assertionCount
    this.#state = 'finished'
    // A failure thrown into the test's code that never came back was caught there, and still fails the test (R5).
    const caught = (each: Failure): boolean => !aborted && this.#thrown.has(each) && !this.#escaped.has(each) && each.details?.['rule'] === undefined
    const [first, ...rest] = this.#failures.map((each) => (caught(each) ? { ...each, details: { ...each.details, rule: 'R5' } } : each))
    if (first !== undefined) return { status: 'failed', failure: withAlso(first, rest), assertionCount, durationMs }
    return { status: aborted ? 'failed' : 'passed', assertionCount, durationMs }
  }

  #isRecorded(error: unknown): boolean {
    return error instanceof RetestError && this.#failures.includes(error.failure)
  }

  // A dialog the test was given and never answered holds its page, and the action that opened it cannot finish.
  #dialogsLeftOpen(what: string): Failure[] {
    const open = [...this.#dialogsOpen.values()]
    this.#dialogsOpen.clear()
    return open.map(({ type, call, location }) => {
      const message = `The ${type} dialog ${call} gave on ${this.describeLine(location)} was still open when ${what} returned. Answer it with dialog.accept() or dialog.dismiss().`
      return failure('not_awaited', message, location)
    })
  }

  // Judges the work created since the last function returned, then forgets it.
  #unfinishedWork(what: string): Failure[] {
    const tracked = this.#tracked
    this.#tracked = []
    return tracked.flatMap((work) => {
      const where = this.describeLine(work.location)
      // R2: a forgotten await fails, in the rule's form (lane C4).
      if (work.kind !== 'step' && !work.operation.observed) {
        // The test's code never took this work's failure, so the test did not catch it (R5).
        if (work.operation.reason instanceof RetestError) this.#escaped.add(work.operation.reason.failure)
        const words =
          work.kind === 'assertion'
            ? { happened: `${work.label} on ${where} never ran because nothing awaited it.`, todo: 'Add await before expect().' }
            : { happened: `${work.label} on ${where} was never awaited.`, todo: 'Add await before it.' }
        return [ruleRefusal('R2', { class: 'not_awaited', ...words, location: work.location })]
      }
      if (work.operation.settled) return []
      return [ruleRefusal('R2', { class: 'not_awaited', happened: `${work.label} on ${where} was still running when ${what} returned.`, todo: 'Add await before it.', location: work.location })]
    })
  }
}

// An action's options are refused under the method the test called. A press with no element came from the keyboard,
// and the keyboard's own controls and an alert's answers are commands whose kind no test writes.
function calledMethod(command: ActionCommand): string {
  switch (command.kind) {
    case 'press':
      // Lane D3: the page keyboard's other members are presses too (C-023).
      if (command.stroke !== undefined) return `keyboard.${command.stroke}`
      if (command.typed !== undefined) return command.typed === 'keys' ? 'keyboard.type' : 'keyboard.insertText'
      return command.locator === undefined ? 'keyboard.press' : 'press'
    case 'fill':
      return command.sequentially === true ? 'pressSequentially' : 'fill'
    case 'check':
    case 'uncheck':
      return command.method ?? command.kind
    case 'nativeKeyboard':
      return `keyboard.${command.operation}`
    case 'nativeAlert':
      return `alert.${command.operation}`
    case 'setChooserFiles':
      return 'setFiles'
    case 'scrollIntoView':
      return 'scrollIntoViewIfNeeded'
    default:
      return command.kind
  }
}

// A function the test passed, started at once; what it throws as it starts is its failure, as what it rejects with is.
function started(action: (() => unknown) | undefined): Promise<unknown> {
  if (action === undefined) return Promise.resolve()
  try {
    return Promise.resolve(action())
  } catch (error) {
    return Promise.reject(error)
  }
}

export function lineOrNull(location: SourceLocation | undefined): string | null {
  return location === undefined ? null : formatLine(location)
}
