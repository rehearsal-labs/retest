import type { CaptureReference } from './evidence.ts'
import type { NativeExecutionRecord } from './execution.ts'
import { actionKindSchema, keyStrokes, typedAs, type ActionKind, type KeyStroke, type TypedAs } from './commands.ts'
import { loadStates, type LoadState } from './reads.ts'
import {
  diagnosticLimitsSchema,
  diagnosticScopeSchema,
  diagnosticsPolicyRecordSchema,
  diagnosticsSummarySchema,
  type DiagnosticLimits,
  type DiagnosticScope,
  type DiagnosticsPolicyRecord,
  type DiagnosticsSummary,
} from './diagnostics.ts'
import { dialogTypeSchema, type DialogType } from './dialogs.ts'
import { dragRecordSchema, type DragRecord } from './drag.ts'
import { emulationSchema, type Emulation } from './emulation.ts'
import { evaluationRecordSchema, hostEvaluationRecordSchema, type EvaluationRecord, type HostEvaluationRecord } from './evaluation.ts'
import { testWarningSchema, type TestWarning } from './warnings.ts'
import {
  bundleRecordSchema,
  cleanupRecordSchema,
  endingSchema,
  executionRecordSchema,
  nativeExecutionIdentitySchema,
  preparationRecordSchema,
  requirementCheckSchema,
  type BundleRecord,
  type CleanupRecord,
  type Ending,
  type ExecutionRecord,
  type PreparationRecord,
  type RequirementCheck,
} from './execution.ts'
import {
  failureSchema,
  sourceLocationSchema,
  truncatedTextSchema,
  type Failure,
  type SourceLocation,
  type TruncatedText,
} from './failures.ts'
import { fileRecordSchema, type FileRecord } from './files.ts'
import {
  hostCheckActualSchema,
  hostCheckRecordSchema,
  type HostCheckActual,
  type HostCheckRecord,
} from './host-check.ts'
import { captureSourceNameSchema, type CaptureSourceName } from './identity.ts'
import { layoutRecordSchema, type LayoutRecord } from './layout-checks.ts'
import { checkRecordSchema, type CheckRecord } from './locator-checks.ts'
import { locatorRecipeSchema, type LocatorRecipe } from './locator.ts'
import { observedRecordSchema, type ObservedRecord } from './observation-record.ts'
import { optionChoiceRecordSchema, type OptionChoiceRecord } from './option-choices.ts'
import { navigationCauseSchema, navigationDocumentSchema, type NavigationCause, type NavigationDocument } from './page-facts.ts'
import { pointerRecordSchema, type PointerRecord } from './pointer.ts'
import {
  evidenceStatusSchema,
  leftoverRecordSchema,
  mediaStartedRecordSchema,
  recordingRecordSchema,
  runEvidenceStatusSchema,
  type EvidenceStatus,
  type LeftoverRecord,
  type MediaStartedRecord,
  type RecordingRecord,
  type RunEvidenceStatus,
} from './recording.ts'
import { rawAccessRecordSchema, type RawAccessRecord } from './raw-access.ts'
import { routeAnswerSummarySchema, type RouteAnswerSummary } from './routes.ts'
import { s, type Schema } from './schema.ts'
import { attachmentSchema, screenshotRecordSchema, type Attachment, type ScreenshotRecord } from './screenshot.ts'
import { partialTimeoutsSchema, timeoutsSchema, type Timeouts } from './timeouts.ts'
import { variantSchema, type Variant } from './variant.ts'

/**
 * `inconclusive` is a test whose required AI check its judge could not decide. `skipped` is a test that `test.skip`, or a `test.describe.skip` around
 * it, kept from running: it is never a pass. A run recorded before skipping existed has none. `unsteady` is a test that
 * failed and then passed on a retry: it is never a pass either, and its result keeps its first failure.
 */
export type TestStatus = 'passed' | 'failed' | 'error' | 'not_run' | 'inconclusive' | 'skipped' | 'unsteady'
/** `unsteady` is a run with no failure where a test passed only on a retry. It exits 0 and is never a pass. */
export type RunStatus = 'passed' | 'failed' | 'error' | 'interrupted' | 'unsteady'
/** 130 and 143 are a run stopped by SIGINT and by SIGTERM. */
export type ExitCode = 0 | 1 | 2 | 130 | 143
export type Shard = { current: number; total: number }
/** `skipped` and `unsteady` are present only when a test ended so, so a run without one reads as runs did before. */
export type Counts = { passed: number; failed: number; error: number; notRun: number; inconclusive: number; skipped?: number; unsteady?: number }

/**
 * A test as collection found it. `describePath` names its `test.describe` blocks, outermost first. `apps` are
 * the apps it runs with, and `variants` each run of it, when the run has a config. `setup` marks a
 * `test.setup`, and `setupFor` one the run took from a file it was not given: the files whose tests start from
 * its state. `row` is a `test.for` row's number in its list, from 1, which `file:line#row` selects, since every
 * row has the line of its `test.for`. `skip` marks a test `test.skip` or a skipped block declared, `only` one that
 * `test.only` or a block marked only singled out, and `locks` the shared state it holds while it runs. Each field is
 * present only when it says something.
 */
export type CollectedTest = {
  testId: string
  name: string
  location: SourceLocation
  row?: number
  describePath?: string[]
  tags?: string[]
  apps?: string[]
  setup?: true
  setupFor?: string[]
  variants?: Variant[]
  skip?: true
  only?: true
  locks?: string[]
}

/**
 * A browser target: its name in its app and, for a target that emulates a screen, what it emulates and the
 * named device, if it is one. A target with `emulation` is always reported as emulated. `proxy` is the proxy
 * its pages' requests go through, and the hosts that go around it; never a user name or password. `electron` is
 * set for an Electron app: its Electron release, read from the binary, and the Chromium it embeds, as
 * `Browser.getVersion` reported it.
 */
export type TargetInfo = {
  name: string
  emulation?: Emulation
  device?: string
  proxy?: { server: string; bypass?: string[] }
  electron?: { version: string; chromium: string }
}

/**
 * What an attempt can hold before it acts, in the order every attempt acquires them: a named lock, the interactive
 * desktop of the Mac Retest runs on, an iOS simulator device, an Electron app's named data folder, and its owner's
 * browser sessions.
 */
export type ResourceKind = 'lock' | 'desktop' | 'device' | 'data-folder' | 'sessions'

/** The platform of a device a lease holds: an iOS simulator, or an Android emulator or device. */
export type DevicePlatform = 'ios-simulator' | 'android'

/**
 * One part of a lease: what it holds, by kind and name, and the apps it serves. A lock serves no app. The desktop's
 * name is `macos`, a device's its simulator and runtime or its Android name or serial, with its `platform`, a data
 * folder's its path, and sessions' their owner, with `count` sessions, one for each app.
 */
export type LeasePart = { kind: ResourceKind; name: string; apps?: string[]; count?: number; platform?: DevicePlatform }

/**
 * What an attempt holds while it runs, once it holds all of it: each part in the order it was acquired, when it was
 * taken, and how long after the attempt lets go a desktop, a device or a data folder may take to come free before the
 * lease expires: the cleanup budget.
 */
export type LeaseRecord = { covers: LeasePart[]; takenAt: string; releaseWithinMs: number }

/**
 * Who reported an event. `parent` is a fact the parent process saw for itself; `child` is a claim the test
 * file's process made, which the parent checked for shape and passed on.
 */
export type EventOrigin = 'parent' | 'child'

/** What the parent adds to each event as it writes it. `elapsedMs` is monotonic time since the run started. */
export type EventStamp = {
  schemaVersion: 1
  runId: string
  sequence: number
  time: string
  elapsedMs: number
  origin: EventOrigin
}

/**
 * `session` is the app the event concerns: `page` in a run without a config, otherwise the app's name. It is the `app` of
 * the record identity in `identity.ts`; events keep the name they have always had.
 */
type Common = { session?: string }
type TestScope = { testId: string; attemptId: string }
/** Which run of the test an attempt is, when the run has a config. The parent adds it to every attempt's events. */
type VariantScope = { variant?: Variant; variantKey?: string; repeat?: number }
type AttemptScope = TestScope & VariantScope
type StepScope = AttemptScope & { stepId?: string }
/**
 * An action as the parent recorded it. `pageUrl` and `pageTitle` name the page it went to. Each field after
 * `location` is present only when it says something.
 */
type ActionFields = StepScope & {
  /** The session of the app's page the action went to. Absent in runs recorded before actions named it. */
  sessionId?: string
  command: ActionKind
  locator?: LocatorRecipe
  pageUrl?: string
  pageTitle?: string
  durationMs: number
  location?: SourceLocation
  /**
   * The length of the text a `fill` typed. A secret fill names its secret instead, and a fill of an inbox's code names
   * `code`; a `goto` to an inbox's link names the link, `link` or `link:2`, as it prints.
   */
  valueLength?: number
  secret?: string
  /** The inbox a `fill` took its code from, or a `goto` its link. */
  inbox?: string
  /** The key a `press` sent, as the test wrote it. */
  key?: string
  /** The options a `select` chose, as the test named them. */
  choices?: OptionChoiceRecord[]
  /** A `select` the test gave a list, even a list of one, as a `<select multiple>` takes. */
  multiple?: true
  /** False when a `select`, `check` or `uncheck` found the element already as asked, and sent nothing. */
  changed?: boolean
  /** The wheel's delta a `scroll` sent, in CSS pixels. */
  scroll?: { x: number; y: number }
  /**
   * How the input reached the page when it was not real input: a `fill` of a date, time, range or colour field that the
   * driver set by script, R7's named exception.
   */
  input?: 'script'
  /**
   * How many input events the guard on input stopped before any listener of the page heard them, as a press another
   * element took, which was then sent again until it landed. Absent when it stopped none.
   */
  stoppedEvents?: number
  /** No guard on input answered in a document the input went to, so nothing judged the input there. */
  unguarded?: true
  /**
   * The page had erased the guard on input, as `document.open()` does, and the guard listened again before it judged
   * this input. A listener the page added before then hears input before the guard can stop it.
   */
  guardErased?: true
  /** A `check` or `uncheck` that clicked the control's own label, because the control is hidden. */
  via?: 'label'
  /** A step `retest verify`'s skip-action mutant skipped: it sent nothing to the page. */
  skipped?: true
  /** A `check` or `uncheck` that tapped, on a page that emulates a touch screen. */
  touch?: true
  /** The way a native `swipe` went. */
  direction?: 'up' | 'down' | 'left' | 'right'
  /** What a native keyboard or alert call did: `keyboard.wait()`, `dismiss()` or `dismissFirstRunCard()`, `alert.accept()` or `dismiss()`. */
  operation?: 'wait' | 'dismiss' | 'dismissFirstRunCard' | 'accept'
  /** The label of the button a native alert call pressed, as the test wrote it. */
  button?: string
  /** The files a `setInputFiles` or a file picker's `setFiles` gave the input, as its `change` carried them. */
  files?: FileRecord[]
  /**
   * A `dragTo`'s target, the positions the test asked for when it did, and, once it dropped, whether it reached the page
   * through mouse events alone or through the browser's drag events.
   */
  drag?: DragRecord
  /**
   * The pointer options a click, a tap, a hover, a check or an uncheck went with, each only when the test gave it: the
   * button, the modifiers held, the point of the element, the presses in a row and the wait before each release, and
   * `method: 'dblclick'` for a double click the test wrote as `dblclick()`.
   */
  pointer?: PointerRecord
  /** A key `keyboard.down` held down, or `keyboard.up` let up, on the page's keyboard. */
  stroke?: KeyStroke
  /** Text the page's keyboard typed key by key (`keys`) or put in at once (`text`), recorded by `valueLength` alone. */
  typed?: TypedAs
  /** A fill typed key by key at the caret, as `pressSequentially` types it. */
  sequentially?: true
  /**
   * The method the test called when it is not the kind's own: `selectOption`, whose forms `choices` names, or
   * `setChecked`, for a `check` or an `uncheck`.
   */
  method?: 'selectOption' | 'setChecked'
  /** What the input held once the page's own listeners ran, when that differs from `files`, as when a page clears it. */
  kept?: FileRecord[]
  /**
   * For a call that gave itself `{ timeout }`: in `callTimeoutMs` what it asked for, and in `timeoutMs` the time the
   * parent gave the command, the smallest of that, the action or navigation budget and the test's time left. Both
   * are absent when the call gave none.
   */
  timeoutMs?: number
  callTimeoutMs?: number
  /** The load state a `goto`, `reload`, `goBack` or `goForward` waited for, when the test named one other than `load`. */
  waitUntil?: LoadState
  /** The `Referer` a `goto` sent, as the test gave it. */
  referer?: string
  /** A `goBack` or `goForward` the page had no history entry for: it went nowhere and passed, as Playwright's do. */
  stayed?: true
  /**
   * A call of `page.mouse`, `page.clock`, `page.request`, cookies or storage: its method, and its point, wheel distance,
   * time, address without its query, or the names of the cookies or storage items it gave or read, never their values.
   */
  call?: { method: string; x?: number; y?: number; time?: number | string; url?: string; names?: string[] }
}
/** A check the parent ran after the test's body. `session` is the app whose page it read. */
type HostCheckFields = AttemptScope & {
  session: string
  /** The session of the page it read. Absent in runs recorded before host checks named it. */
  sessionId?: string
  check: HostCheckRecord
  actual: HostCheckActual
  attempts: number
  timeoutMs: number
  durationMs: number
}
type AssertionFields = TestScope & {
  stepId?: string
  matcher: string
  locator?: LocatorRecipe
  expected: TruncatedText | null
  actual: TruncatedText | null
  comparison?: string
  attempts: number
  /**
   * How many looks sent for this check got no answer, besides a look cut off by the check's own time and a look taken
   * while the page opened another document. Absent when there were none.
   */
  unanswered?: number
  timeoutMs?: number
  durationMs: number
  location?: SourceLocation
  pageUrl?: string
  pageTitle?: string
  /** The look a locator assertion's verdict rested on: its last. */
  observationId?: string
  /**
   * The session of the page a locator or page assertion looked at. The test process sends back the session of the
   * look it names, as the look came; the parent writes the session it served that look in, or, when the assertion
   * names no look, the session of the app it judged it on. A value assertion has none.
   */
  sessionId?: string
  /**
   * What the look a layout assertion rested on measured, as the parent judged it, with the viewport's size. Absent on
   * every other assertion.
   */
  layout?: LayoutRecord
  /**
   * What the picture a screenshot assertion rested on showed against its baseline, as the parent judged it. Absent on
   * every other assertion.
   */
  screenshot?: ScreenshotRecord
  /** Files the parent left in the run folder for the assertion, such as a failed screenshot comparison's pictures. */
  attachments?: Attachment[]
  /** From `expect.soft`: the test went on after it failed. */
  soft?: true
}
/**
 * A locator or page assertion as the test process sends it also carries its matcher and arguments whole, in `check`,
 * since `expected` is cut short. The parent reads it and never writes it.
 */
type SentAssertionFields = AssertionFields & { check?: CheckRecord }

/** What a step other than `test.step()` ran: a hook of one kind, or a fixture. */
export type StepHook = 'beforeEach' | 'afterEach' | 'beforeAll' | 'afterAll' | 'fixture'

type StepEvent =
  | (TestScope & {
      type: 'step.started'
      stepId: string
      parentStepId?: string
      name: string
      location?: SourceLocation
      hook?: StepHook
    })
  | (TestScope & { type: 'step.finished'; stepId: string; status: 'passed' | 'failed'; durationMs: number; failure?: Failure })

/**
 * An assertion as the parent writes it. On a pass, the parent says who judged it: `parent` when it judged the
 * observation the assertion names, `child` for a value only the test process holds. `neverMatched` marks a locator
 * assertion that passed on a look that found no element, such as `toBeHidden()` or `toHaveCount(0)`, when no look this
 * attempt had served by then found an element for that locator on that app: a locator that matches nothing anywhere,
 * as a misspelt one does, passes such a check as well.
 */
type AssertionEvent =
  | (AssertionFields & { type: 'assertion.passed'; judgedBy: EventOrigin; neverMatched?: true })
  | (AssertionFields & { type: 'assertion.failed'; failure: Failure })

/**
 * Step and assertion events, which the child reports for the parent to stamp. `hook` marks the step a hook ran as,
 * or a fixture's set-up or tear-down.
 */
export type ChildEvent = Common &
  (
    | StepEvent
    | (SentAssertionFields & { type: 'assertion.passed' })
    | (SentAssertionFields & { type: 'assertion.failed'; failure: Failure })
  )

/**
 * An event before the parent stamps it. Page URLs are origin and path, with no query or fragment, and page titles
 * are the page's own text, present only when the page has one. A `navigation` of a new document is written once
 * its title is known, and says what started it in `cause`, and in `document` whether it committed a new document
 * or moved to a new path within the one the frame held. A navigation a command's input or `goto` started names
 * that command's `stepId` and `location`, however late it committed; any other names the step the test was in when
 * it committed, and no location. A run from an earlier release may have no `cause`, or no `document`. The
 * browser's `pid` is also its process group, and so is an app server's. `browser.started` comes once for
 * each app target, the first time it is used; app targets that launch the same browser share its `pid`. An Electron
 * app launches afresh for each test, so each further launch comes too, numbered in `instance`; its `product` is
 * `Electron` and its `version` Electron's own.
 * `file.failed` is a collected file whose process failed outside its tests. The failure on `run.finished`
 * is the run's own, one that no single test explains, such as a browser that did not start or output that
 * could not be kept. A failure during final reporter callbacks is kept in a later `run.outcome`; it changes only
 * the outcome, and result reconstruction uses it after the facts in `run.finished`. State events never carry the state itself. An `observation` is a look the parent
 * served the test process, written before the answer; `observed` is what the test process received, redacted.
 * Host check events are always the parent's. `sessionId` names the session an app's page is in one attempt, as
 * `formatSessionId` writes it: a look, an action, a navigation, a locator or page assertion, a host check, a saved state
 * and the evidence a session captured carry it, in runs recorded since each did. `lock.acquired` comes before
 * `test.started` for an attempt whose test holds locks, once it holds them all. `run.narrowed` comes after collection
 * when `test.only` kept part of the files' tests. A `skipped` test has a `test.finished` and no `test.started`.
 * `session.reserved` comes before `test.started` for an attempt of a run with session limits, once it holds a session
 * for each of its apps, and `session.released` when it gives them back: once its contexts are closed, or, when they could
 * not be closed, once their browsers have, or at the latest when the run ends. `resource.acquired` comes once an attempt holds the desktop, the devices and
 * the data folders it needs, after its locks and before its sessions, and `lease.taken` once it holds everything, before
 * `test.started`. `lease.expired` is a desktop, a device or a data folder that did not come free within the cleanup
 * budget once the attempt let go, which comes after its `test.finished`. `test.started` records the attempt's execution identity, and `test.finished` how it ended and,
 * when its body loaded more of the project, the bundle it ran in the end, and the host checks that never ran. A host AI
 * check that never ran has its own `evaluation.finished`, with the verdict `not_run`. `preparation.finished` and `cleanup.finished`
 * are the host's preparation and cleanup of the attempt, as the parent saw them end.
 */
export type NativeOutcomeRecord = { source: 'lifecycle' | 'input'; id: string; kind: string; generation: number; route?: string; input?: 'not_sent' | 'sent' | 'unknown'; failure?: Failure; reconciled?: { running?: boolean; pids?: number[]; problem?: string } }

const nativeOutcomeRecordSchema: Schema<NativeOutcomeRecord> = s.object({ source: s.enum(['lifecycle', 'input']), id: s.string(), kind: s.string(), generation: s.number({ integer: true, min: 0 }), route: s.optional(s.string()), input: s.optional(s.enum(['not_sent', 'sent', 'unknown'])), failure: s.optional(failureSchema), reconciled: s.optional(s.object({ running: s.optional(s.boolean()), pids: s.optional(s.array(s.number({ integer: true, min: 1 }))), problem: s.optional(s.string()) })) })

export type EventBody =
  | (Common & VariantScope & (StepEvent | AssertionEvent))
  | (Common &
      (
        | {
            type: 'run.started'
            retestVersion: string
            node: string
            platform: string
            rootDir: string
            files: string[]
            options: {
              /**
               * A run without a config: the base URL and the browser given on the command line, the Chromium at a path, or
               * the engine `browser` names: `chromium`, `firefox` or `webkit`.
               */
              baseUrl?: string
              browserPath?: string
              browser?: string
              /** A run from a config: its path relative to the root, and the base URLs the command line replaced, by app. */
              config?: string
              baseUrls?: Record<string, string>
              timeouts: Timeouts
              /** The budgets the command line gave, which a rerun command repeats. Absent when there was no command line. */
              commandLineTimeouts?: Partial<Timeouts>
              /** How many test files ran at once. Absent in runs recorded before there were workers. */
              workers?: number
              /** How many browsers each target's tests were spread over, at most. */
              browsers?: number
              shard?: Shard
              repeatEach?: number
              /** The run was of Playwright test files, through Retest's compatibility. */
              playwright?: true
              /** The flags that let the run write screenshot and ARIA baselines. */
              updateScreenshots?: true
              updateSnapshots?: true
              reporter: string
              /** The host checks the run was asked to run, by test id or file. */
              hostChecks?: Record<string, HostCheckRecord[]>
              /** The host's AI checks the run was asked to run, by test id or file. */
              hostEvaluations?: Record<string, HostEvaluationRecord[]>
              /** The session owner the host named, and the limits its sessions were held to. */
              sessions?: { owner: string; perOwner: number; host: number; waitMs: number }
              /** The requirement version the host's checks belong to, and every check it holds. */
              requirement?: { version: string; checks: RequirementCheck[] }
              /** The app builds the host named, by app. */
              appBuilds?: Record<string, string>
              /** The keys the host gave preparations under, test ids or files. */
              preparations?: string[]
            }
          }
        | {
            type: 'browser.started'
            product: string
            version: string
            /** The web engine that ran it, as the driver that launched it is: an Electron app's is `chromium`. */
            engine?: 'chromium' | 'firefox' | 'webkit'
            /**
             * The browser's own build, when its driver read one: for Chromium, the source revision `Browser.getVersion`
             * answered; for Firefox, the `moz:buildID` its `session.new` answered; for WebKit, the revision its build folder
             * is named for, as Playwright names it (`webkit-2359`). Absent when the driver read none, never taken from a pin.
             */
            build?: string
            userAgent: string
            pid: number
            executablePath: string
            app?: string
            target?: TargetInfo
            /** On a target's first browser, when its tests are spread over several: how many. */
            instances?: number
            /** On each further browser of a target, or each further launch of an Electron app: its number, from 2. */
            instance?: number
          }
        | (AttemptScope & { type: 'native.started'; sessionId: string; app: string; target: string; product: string; identity: NativeExecutionRecord })
        | (AttemptScope & { type: 'native.ended'; sessionId: string; unknownOutcomes: NativeOutcomeRecord[] })
        | { type: 'app.started'; app: string; ready: string; pid: number; durationMs: number }
        | { type: 'app.reused'; app: string; ready: string }
        | { type: 'app.failed'; app: string; ready: string; failure: Failure }
        | { type: 'collection.completed'; file: string; tests: CollectedTest[] }
        | { type: 'collection.failed'; file: string; failure: Failure }
        | { type: 'file.failed'; file: string; failure: Failure }
        | (AttemptScope & {
            type: 'lock.acquired'
            /** The locks the attempt holds from now until it ends, in the order the test declared them. */
            locks: string[]
            /** How long it waited for them, which no budget of the test counts. 0 when they were free. */
            waitedMs: number
            /** The tests that held one of them when it asked, when it had to wait. */
            heldBy?: string[]
          })
        | (AttemptScope & {
            type: 'resource.acquired'
            /** The desktop, devices and data folders the attempt holds from now until it lets go, in the acquisition order. */
            resources: LeasePart[]
            /** How long it waited for them, which no budget of the test counts. 0 when they were free. */
            waitedMs: number
            /** The tests of this run that held one of them when it asked. */
            heldBy?: string[]
            /** How many of them another run in the same process held when it asked; those runs' tests are not named. */
            heldElsewhere?: number
          })
        | (AttemptScope & {
            type: 'lease.taken'
            /** Everything the attempt holds from now until it lets go. */
            lease: LeaseRecord
          })
        | {
            type: 'run.narrowed'
            /** Every `test.only` and `test.describe.only` in the run's files. */
            only: SourceLocation[]
            /** How many of the files' tests it kept, and how many the files hold, setups left out of both. */
            kept: number
            collected: number
          }
        | (AttemptScope & {
            type: 'session.reserved'
            /** The owner the sessions count against, as the host named it. */
            owner: string
            /** How many sessions the attempt holds, one for each of its apps. */
            sessions: number
            /** How long it waited for them, which no budget of the test counts. When they were free it is the time the request itself took: 0, or a millisecond or two on a busy machine. */
            waitedMs: number
            /** The sessions active once these were granted, for the owner and on the whole host, these included. */
            active: { owner: number; host: number }
            limits: { perOwner: number; host: number }
          })
        | (AttemptScope & {
            type: 'lease.expired'
            lease: LeaseRecord
            /** What did not come free within `releaseWithinMs`, which stays held until it is. */
            held: LeasePart[]
            /** What the runner gave back besides. */
            released: LeasePart[]
          })
        | (AttemptScope & {
            type: 'session.released'
            owner: string
            sessions: number
            /**
             * `contexts_closed` once the attempt closed its contexts; `browser_closed` when it could not, once their browsers
             * closed; `run_ended` when not even that was confirmed, as for a native app whose close failed, once every
             * runtime of the run had been asked to close.
             */
            after: 'contexts_closed' | 'browser_closed' | 'run_ended'
          })
        | (AttemptScope & {
            type: 'test.started'
            name: string
            file: string
            location: SourceLocation
            describePath?: string[]
            setup?: true
            /** What the attempt runs: its bundle, configuration, runtime, sessions, requirement and starting state. */
            execution?: ExecutionRecord
            /** Which retry of the test the attempt is, from 1. Absent on its first attempt. */
            retry?: number
          })
        | (AttemptScope & { type: 'preparation.finished'; preparation: PreparationRecord })
        | (AttemptScope & { type: 'cleanup.finished'; cleanup: CleanupRecord })
        | (AttemptScope & { type: 'state.saved'; state: string; app: string; target: string; sessionId?: string })
        | (AttemptScope & { type: 'state.restored'; state: string; app: string; target: string; sessionId?: string })
        | (ActionFields & { type: 'action.completed' })
        | (ActionFields & { type: 'action.failed'; failure: Failure })
        | (StepScope & {
            type: 'navigation'
            /** The session of the page that navigated. Absent in runs recorded before navigations named it. */
            sessionId?: string
            url: string
            title?: string
            cause?: NavigationCause
            document?: NavigationDocument
            location?: SourceLocation
            /** The HTTP status of the response the new document came from, on a driver that tells it. */
            status?: number
          })
        | (StepScope & {
            type: 'observation'
            observationId: string
            /** The session that served the look. Absent in runs recorded before sessions had ids. */
            sessionId?: string
            locator: LocatorRecipe
            pageUrl?: string
            pageTitle?: string
            observed: ObservedRecord
            native?: { generation: number; selected: boolean | null; element?: string }
            durationMs: number
            /** How long the look waited for the page to change before it read it. Absent when it did not wait. */
            waitedMs?: number
          })
        | (HostCheckFields & { type: 'host_check.passed' })
        | (HostCheckFields & { type: 'host_check.failed'; failure: Failure })
        | (AttemptScope & {
            type: 'evidence.captured'
            kind: 'screenshot'
            path: string
            reason: 'failure'
            /** The session that captured it, and when the capture came back. Absent in runs recorded before sessions had ids. */
            sessionId?: string
            capturedAt?: string
            /** When the capture came back on the run's clock, in whole milliseconds, as `elapsedMs` counts. */
            capturedElapsedMs?: number
            /** What took it. */
            source?: CaptureSourceName
            captureReference?: CaptureReference
            /** The look id the parent gave the capture when it served it to the test file's process as a look. */
            observationId?: string
          })
        /** `withheld` says the pixel capture policy kept the screenshot from being taken or kept, and why. */
        | (AttemptScope & { type: 'evidence.failed'; kind: 'screenshot'; reason: 'failure'; message: string; sessionId?: string; source?: CaptureSourceName; withheld?: 'app_rules' | 'secret_entry' })
        /**
         * A recording of one app session began: its capture is running and the media process is writing it. `number`
         * counts the session's recordings from 1. `path` is where its video will be, relative to the run folder, if it ends
         * with one. `startedUs` is when capture began, on the run's clock in whole microseconds. Only a run that records
         * writes it.
         */
        | (AttemptScope & {
            type: 'recording.started'
            sessionId: string
            recordingId: string
            number: number
            source: CaptureSourceName
            mode: 'screencast' | 'screenshot-loop'
            path: string
            fps: number
            width: number
            height: number
            codec: 'h264' | 'vp8' | 'vp9'
            container: 'mp4' | 'webm'
            route: 'decoded' | 'encoded'
            keepFrames: boolean
            startedUs: number
          })
        /**
         * How one app session's recording ended, or why it never began, with its evidence status apart from the test's
         * outcome. Comes before the attempt's `test.finished`.
         */
        | (AttemptScope & { type: 'recording.finished'; sessionId: string; recording: RecordingRecord })
        /** The run's media process started and greeted: once per run that records, and once more after a crash. */
        | { type: 'media.started'; media: MediaStartedRecord }
        /** The run's media process could not be started, or its encoder cannot record; `code` says which. */
        | { type: 'media.failed'; start: number; code: 'media_unavailable' | 'encoder_unavailable'; message: string }
        /** The run's media process ended while the run still needed it; `recordings` were running and are lost. */
        | { type: 'media.lost'; pid: number; start: number; exit: { code: number | null; signal: string | null }; recordings: number; restart: boolean }
        /**
         * The run's media process closed at the end of the run and is gone, as the ownership layer confirmed; `forced`
         * when its recorded processes had to be stopped, and `problems` when cleanup could not be confirmed.
         */
        | { type: 'media.closed'; pid: number; start: number; forced: boolean; exit?: { code: number | null; signal: string | null }; problems?: string[] }
        /**
         * A recording a killed run left, found by this run: the run it belonged to, the output it wrote, as a reference
         * in that run's folder, what the media process found there and what it removed. Only outputs a run that is no
         * longer running named in its own events are ever looked at.
         */
        | { type: 'media.leftovers'; previousRunId: string; folder: string; reference: string; status: 'ok' | 'in_use' | 'invalid' | 'unconfirmed'; removed: LeftoverRecord[]; skipped: number; problem?: string }
        // The four capture events below were written by 0.6.0 and earlier, when Retest withheld pixels; they stay readable.
        /** A stretch the pixel capture policy withheld captures of one session around a secret, from `fromUs` on the run's clock. */
        | (AttemptScope & { type: 'capture.withheld'; sessionId: string; secret: string; nativeField?: 'secure' | 'plain' | 'unreadable'; cause: 'text' | 'typed_characters' | 'unknown' | 'unmasked_while_typed'; fromUs: number; exposedFromUs?: number })
        /** The end of a withheld stretch: what ended it and its span on the run's clock. */
        | (AttemptScope & { type: 'capture.resumed'; sessionId: string; secret: string; endedBy: 'nothing_typed' | 'field_gone' | 'field_empty' | 'field_masked' | 'new_document' | 'session_ended'; reason?: 'the field reads back masked' | 'the field that received the secret is gone'; fromUs: number; untilUs: number })
        /** The native secret-entry pixel decision, without the secret value; secure fills still require masked read-back. */
        | (AttemptScope & { type: 'capture.native_entry'; sessionId: string; secret: string; nativeField: 'secure' | 'plain' | 'unreadable'; branch: 'typed into a secure field' | 'typed into a plain field, pixels kept' | 'typed into a plain field, pixels withheld' | 'field type unreadable, pixels kept' | 'field type unreadable, pixels withheld'; atUs: number })
        /** A secret typed into a field that masks it, so capture went on. */
        | (AttemptScope & { type: 'capture.masked_entry'; sessionId: string; secret: string; nativeField?: 'secure' | 'plain' | 'unreadable'; readBack?: 'length_matched'; atUs: number })
        /** A request to remove a file. Its persistence is required before unlink. */
        | (VariantScope & { type: 'artifact.removal_requested'; path: string; kind: 'screenshot' | 'thumbnail' | 'recording' | 'frames' | 'diagnostics' | 'report' | 'partial'; reason: 'passed_attempt_recording' | 'thumbnail_of_removed' | 'lost_recording_partial'; moment: 'attempt_finished' | 'run_finished'; bytes: number; testId?: string; attemptId?: string; sessionId?: string })
        /** A completed removal, written after unlink succeeded. */
        | (VariantScope & { type: 'artifact.removed'; path: string; kind: 'screenshot' | 'thumbnail' | 'recording' | 'frames' | 'diagnostics' | 'report' | 'partial'; reason: 'passed_attempt_recording' | 'thumbnail_of_removed' | 'lost_recording_partial'; moment: 'attempt_finished' | 'run_finished'; bytes: number; testId?: string; attemptId?: string; sessionId?: string })
        /** A requested removal that was refused or failed, so the file is still there. */
        | (VariantScope & { type: 'artifact.removal_failed'; path: string; kind: 'screenshot' | 'thumbnail' | 'recording' | 'frames' | 'diagnostics' | 'report' | 'partial'; reason: 'passed_attempt_recording' | 'thumbnail_of_removed' | 'lost_recording_partial'; moment: 'attempt_finished' | 'run_finished'; message: string; testId?: string; attemptId?: string; sessionId?: string })
        /**
         * The start marker of one session's diagnostics capture: what it covers, its limits, and the policy the run
         * judges it by, when anything is strict or required. Written once capture has started, before the page's first
         * navigation. A session whose capture never started has none. `session` names the app, as on evidence.
         */
        | (AttemptScope & {
            type: 'diagnostics.started'
            sessionId: string
            scope: DiagnosticScope
            limits: DiagnosticLimits
            startedAt: string
            policy?: DiagnosticsPolicyRecord
          })
        /** The end of one session's capture, with its summary and its artifact. Always the parent's. */
        | (AttemptScope & { type: 'diagnostics.finished'; sessionId: string; diagnostics: DiagnosticsSummary })
        /** An AI check the parent ran, from the test's `test.evaluate` or the host's checks, once it ended. Always the parent's. */
        | (StepScope & { type: 'evaluation.finished'; evaluation: EvaluationRecord })
        /**
         * A screenshot's baseline a run with `--update-screenshots` wrote, from the picture an assertion settled on, or an
         * ARIA baseline a run with `--update-snapshots` wrote, from the tree, which has no size. Always the parent's. `path`
         * is the baseline's, POSIX and relative to the project's root; `replaced` says a baseline was there before.
         * `observationId` names the look whose picture or tree it is, and `session` the app whose page it shows.
         */
        | (StepScope & {
            type: 'baseline.written'
            sessionId: string
            observationId: string
            name: string
            path: string
            width?: number
            height?: number
            scale?: number
            replaced: boolean
            location?: SourceLocation
          })
        /**
         * A test's read of an inbox, once it ended. Always the parent's. `messages` is how many the mailbox held on the last
         * look, `looks` how many times Retest asked it, none for a read refused before it asked, and `waitedMs` how long the
         * read took. `wanted` is the subject the
         * test asked for, a `RegExp` written `/source/flags`. A read that found a message records its `subject`, when it
         * arrived and how many codes and links it holds, each code and each link that carries a token in the subject
         * replaced by its placeholder; a read that found none records why in `failure`.
         */
        | (StepScope & {
            type: 'inbox.read'
            inbox: string
            messages: number
            looks: number
            waitedMs: number
            wanted?: string
            subject?: string
            receivedAt?: string
            codes?: number
            links?: number
            location?: SourceLocation
            failure?: Failure
          })
        /**
         * A JavaScript dialog an app's page opened, once it closed. Always the parent's. `dialog` is its kind and `message`
         * its text, with every value the run hides replaced, cut to 300 code units. `answer` says whether it was accepted or
         * dismissed, and `by` who answered it: the test, through `dialog.accept()` or `dialog.dismiss()`, or Retest, which
         * answers a dialog nothing waited for and one the test left open when it ended. `typed` is how many characters a
         * prompt was given. `location` names the call that answered it.
         */
        | (StepScope & {
            type: 'dialog'
            sessionId: string
            dialog: DialogType
            message: string
            answer: 'accepted' | 'dismissed'
            by: 'test' | 'retest'
            typed?: number
            location?: SourceLocation
          })
        /**
         * A page an app's page opened, once a `page.popup()` was given it. Always the parent's. `session` and `sessionId` name
         * the page that opened it; `popup` is the app name its own commands and events go by, and `popupSessionId` its
         * session. `url` is the first address it opened, its origin and path, and `title` that page's title. `location`
         * names the `page.popup()` call.
         */
        | (StepScope & {
            type: 'popup.opened'
            sessionId: string
            popup: string
            popupSessionId: string
            url: string
            title?: string
            location?: SourceLocation
          })
        /** A page a test was given by `page.popup()` that closed while the test ran, without the test closing it. `session` names it. */
        | (StepScope & { type: 'popup.closed'; sessionId: string })
        /**
         * A download its app's browser context made, once it ended or its test did. Always the parent's. `suggestedFilename`
         * is the name the browser suggested and `url` the address it came from, its origin and path, each with every secret
         * replaced. `startedIn` says where it began when that was not the app's page or a frame inside it: `popup`, a page
         * it opened, or `other`, another page of its context. A `completed` download names its file in the run folder in
         * `path`, with its size in bytes in `size`; a `withheld` one held the value of a secret, so its file was removed,
         * and `failure` says so; a `canceled` one says how many bytes arrived of how many, and why in `failure`; an
         * `unfinished` one was still on its way when its test ended. `awaited` marks one a `page.download()` waited for,
         * and `location` names that call.
         */
        | (StepScope & {
            type: 'download'
            sessionId: string
            suggestedFilename: string
            url: string
            startedIn?: 'popup' | 'other'
            state: 'completed' | 'withheld' | 'canceled' | 'unfinished'
            path?: string
            size?: number
            receivedBytes?: number
            totalBytes?: number
            awaited?: true
            location?: SourceLocation
            failure?: Failure
          })
        /**
         * A change to an app's routes, once its page held it or refused it, or an answer of a route that Chrome refused.
         * Always the parent's. `operation` is `add`, `remove`, `removeAll` or `answer`, and `pattern` the route's pattern
         * as the test wrote it, with every secret replaced, then cut to the message limit, and empty for `removeAll`, which
         * takes none. `scope` is `context` for a route of the page's browser context, which answers its popups too, and
         * absent for one of the page. An added route records its `answer`: its status, content type, header names and body
         * size, or the error it refuses requests with. A removal records how many routes went in `removed`. An `answer`
         * names the request in `url`, its origin and path, which Retest failed in its place. `failure` says why nothing
         * changed or what the browser refused, and `location` names the call.
         */
        | (StepScope & {
            type: 'route'
            sessionId: string
            operation: 'add' | 'remove' | 'removeAll' | 'answer'
            pattern: string
            scope?: 'context'
            url?: string
            answer?: RouteAnswerSummary
            removed?: number
            location?: SourceLocation
            failure?: Failure
          })
        | (AttemptScope & {
            type: 'test.finished'
            status: TestStatus
            durationMs: number
            assertionCount: number
            failure?: Failure
            /** Why a test that passed is not accepted as proof, as the result's `warning` says it. Only on a test that passed or a retry that did. */
            warning?: TestWarning
            cleanupFailures?: Failure[]
            /** What ended the attempt. Absent in runs recorded before endings were. */
            ending?: Ending
            /** The file's process ended during the attempt, so the retries the test had left did not run. */
            retriesStopped?: true
            /** The bundle the attempt ran in the end, when its body loaded modules after `test.started` recorded it. */
            bundle?: BundleRecord
            /**
             * The host checks of the attempt that never ran, in order, each with the app whose page it would have read: a
             * skipped or not-run test's, those after a page that could not be read, and those of a body that ended before
             * its checks. Absent when every check ran, or the test had none, and in runs recorded before it was written.
             */
            hostChecksNotRun?: { check: HostCheckRecord; app: string }[]
            /** The attempt's evidence, apart from its status. Absent in a run that records nothing, and in runs recorded before it. */
            evidenceStatus?: EvidenceStatus
            /** The test used raw Playwright access, and this is what it lost. Absent otherwise, and in runs recorded before it. */
            rawAccess?: RawAccessRecord
            /** How many steps of the attempt went with no guard on input answering, as the result's `unguardedSteps` says. */
            unguardedSteps?: number
            /** How many requests of any kind a route of the test answered, as the result's `madeUpResponses` says. */
            madeUpResponses?: number
            /** How many documents a route of the test answered, as the result's `madeUpDocuments` says. */
            madeUpDocuments?: number
          })
        | {
            type: 'run.finished'
            resultFacts?: { startedAt: string; finishedAt: string; namedApps?: true; shardFingerprint?: string }
            status: RunStatus
            exitCode: ExitCode
            complete: boolean
            counts: Counts
            durationMs: number
            failure?: Failure
            /** The run's evidence over every attempt. Absent in a run that records nothing, and in runs recorded before it. */
            evidenceStatus?: RunEvidenceStatus
          }
        | {
            /** Final outcome after reporter shutdown; clocks and test facts remain in run.finished. */
            type: 'run.outcome'
            status: RunStatus
            exitCode: ExitCode
            complete: boolean
            failure?: Failure
          }
      ))

/** A version 1 event, one line of `events.jsonl`. */
export type RetestEvent = EventStamp & EventBody

const count = s.number({ integer: true, min: 0 })
const duration = s.number({ min: 0 })
const processId = s.number({ integer: true, min: 1 })
const names = s.optional(s.array(s.string()))

export const testStatusSchema: Schema<TestStatus> = s.enum(['passed', 'failed', 'error', 'not_run', 'inconclusive', 'skipped', 'unsteady'])
export const runStatusSchema: Schema<RunStatus> = s.enum(['passed', 'failed', 'error', 'interrupted', 'unsteady'])
export const exitCodeSchema: Schema<ExitCode> = s.union([s.literal(0), s.literal(1), s.literal(2), s.literal(130), s.literal(143)])
export const countsSchema: Schema<Counts> = s.object({
  passed: count,
  failed: count,
  error: count,
  notRun: count,
  inconclusive: count,
  skipped: s.optional(count),
  unsteady: s.optional(count),
})
export const targetInfoSchema: Schema<TargetInfo> = s.object({
  name: s.string(),
  emulation: s.optional(emulationSchema),
  device: s.optional(s.string()),
  proxy: s.optional(s.object({ server: s.string(), bypass: s.optional(s.array(s.string())) })),
  electron: s.optional(s.object({ version: s.string(), chromium: s.string() })),
})

const collectedTestSchema: Schema<CollectedTest> = s.object({
  testId: s.string(),
  name: s.string(),
  location: sourceLocationSchema,
  row: s.optional(s.number({ integer: true, min: 1 })),
  describePath: names,
  tags: names,
  apps: names,
  setup: s.optional(s.literal(true)),
  setupFor: names,
  variants: s.optional(s.array(variantSchema)),
  skip: s.optional(s.literal(true)),
  only: s.optional(s.literal(true)),
  locks: names,
})

const resourceKindSchema: Schema<ResourceKind> = s.enum(['lock', 'desktop', 'device', 'data-folder', 'sessions'])
const leasePartSchema: Schema<LeasePart> = s.object({
  kind: resourceKindSchema,
  name: s.string(),
  apps: s.optional(s.array(s.string())),
  count: s.optional(s.number({ integer: true, min: 1 })),
  platform: s.optional(s.enum(['ios-simulator', 'android'])),
})
const leaseRecordSchema: Schema<LeaseRecord> = s.object({ covers: s.array(leasePartSchema), takenAt: s.string(), releaseWithinMs: s.number({ integer: true, min: 1 }) })

const origin = s.enum(['parent', 'child'])
const common = { session: s.optional(s.string()) }
const envelope = {
  schemaVersion: s.literal(1),
  runId: s.string(),
  sequence: count,
  time: s.string(),
  elapsedMs: duration,
  origin,
  ...common,
}
const testScope = { testId: s.string(), attemptId: s.string() }
const variantScope = { variant: s.optional(variantSchema), variantKey: s.optional(s.string()), repeat: s.optional(s.number({ integer: true, min: 1 })) }
const attemptScope = { ...testScope, ...variantScope }
const stepScope = { ...attemptScope, stepId: s.optional(s.string()) }
const actionFields = {
  ...stepScope,
  sessionId: s.optional(s.string()),
  command: actionKindSchema,
  locator: s.optional(locatorRecipeSchema),
  pageUrl: s.optional(s.string()),
  pageTitle: s.optional(s.string()),
  durationMs: duration,
  location: s.optional(sourceLocationSchema),
  valueLength: s.optional(count),
  secret: s.optional(s.string()),
  inbox: s.optional(s.string()),
  key: s.optional(s.string()),
  choices: s.optional(s.array(optionChoiceRecordSchema)),
  multiple: s.optional(s.literal(true)),
  changed: s.optional(s.boolean()),
  scroll: s.optional(s.object({ x: s.number(), y: s.number() })),
  input: s.optional(s.literal('script')),
  stoppedEvents: s.optional(s.number({ integer: true, min: 1 })),
  unguarded: s.optional(s.literal(true)),
  guardErased: s.optional(s.literal(true)),
  via: s.optional(s.literal('label')),
  skipped: s.optional(s.literal(true)),
  touch: s.optional(s.literal(true)),
  direction: s.optional(s.enum(['up', 'down', 'left', 'right'])),
  operation: s.optional(s.enum(['wait', 'dismiss', 'dismissFirstRunCard', 'accept'])),
  button: s.optional(s.string()),
  files: s.optional(s.array(fileRecordSchema)),
  drag: s.optional(dragRecordSchema),
  // A pointer action's button, modifiers, position, click count and delay, and a double click.
  pointer: s.optional(pointerRecordSchema),
  stroke: s.optional(s.enum(keyStrokes)),
  typed: s.optional(s.enum(typedAs)),
  sequentially: s.optional(s.literal(true)),
  method: s.optional(s.enum(['selectOption', 'setChecked'])),
  kept: s.optional(s.array(fileRecordSchema)),
  timeoutMs: s.optional(count),
  callTimeoutMs: s.optional(s.number({ integer: true, min: 1 })),
  waitUntil: s.optional(s.enum(loadStates)),
  referer: s.optional(s.string()),
  stayed: s.optional(s.literal(true)),
  call: s.optional(s.object({ method: s.string(), x: s.optional(s.number()), y: s.optional(s.number()), time: s.optional(s.union([s.number(), s.string()])), url: s.optional(s.string()), names: s.optional(s.array(s.string())) })),
}
const assertionFields = {
  ...testScope,
  stepId: s.optional(s.string()),
  matcher: s.string(),
  locator: s.optional(locatorRecipeSchema),
  expected: s.nullable(truncatedTextSchema),
  actual: s.nullable(truncatedTextSchema),
  comparison: s.optional(s.string()),
  attempts: count,
  unanswered: s.optional(count),
  timeoutMs: s.optional(count),
  durationMs: duration,
  location: s.optional(sourceLocationSchema),
  pageUrl: s.optional(s.string()),
  pageTitle: s.optional(s.string()),
  observationId: s.optional(s.string()),
  sessionId: s.optional(s.string()),
  layout: s.optional(layoutRecordSchema),
  screenshot: s.optional(screenshotRecordSchema),
  attachments: s.optional(s.array(attachmentSchema)),
  soft: s.optional(s.literal(true)),
}
const sentAssertionFields = { ...assertionFields, check: s.optional(checkRecordSchema) }
const processExitSchema = s.object({ code: s.nullable(s.number({ integer: true })), signal: s.nullable(s.string()) })
const artifactKinds = ['screenshot', 'thumbnail', 'recording', 'frames', 'diagnostics', 'report', 'partial'] as const
const removalFields = {
  path: s.string(),
  kind: s.enum(artifactKinds),
  reason: s.enum(['passed_attempt_recording', 'thumbnail_of_removed', 'lost_recording_partial']),
  moment: s.enum(['attempt_finished', 'run_finished']),
  testId: s.optional(s.string()),
  attemptId: s.optional(s.string()),
  session: s.optional(s.string()),
  sessionId: s.optional(s.string()),
  ...variantScope,
}
const stateFields = { ...attemptScope, state: s.string(), app: s.string(), target: s.string(), sessionId: s.optional(s.string()) }
const hostCheckFields = {
  ...attemptScope,
  session: s.string(),
  sessionId: s.optional(s.string()),
  check: hostCheckRecordSchema,
  actual: hostCheckActualSchema,
  attempts: count,
  timeoutMs: s.number({ integer: true, min: 1 }),
  durationMs: duration,
}

const stepStarted = {
  type: s.literal('step.started'),
  ...testScope,
  stepId: s.string(),
  parentStepId: s.optional(s.string()),
  name: s.string(),
  location: s.optional(sourceLocationSchema),
  hook: s.optional(s.enum(['beforeEach', 'afterEach', 'beforeAll', 'afterAll', 'fixture'])),
}
const stepFinished = {
  type: s.literal('step.finished'),
  ...testScope,
  stepId: s.string(),
  status: s.enum(['passed', 'failed']),
  durationMs: duration,
  failure: s.optional(failureSchema),
}

export const childEventSchema: Schema<ChildEvent> = s.discriminatedUnion('type', [
  s.object({ ...common, ...stepStarted }),
  s.object({ ...common, ...stepFinished }),
  s.object({ ...common, type: s.literal('assertion.passed'), ...sentAssertionFields }),
  s.object({ ...common, type: s.literal('assertion.failed'), ...sentAssertionFields, failure: failureSchema }),
])

export const retestEventSchema: Schema<RetestEvent> = s.discriminatedUnion('type', [
  s.object({
    ...envelope,
    type: s.literal('run.started'),
    retestVersion: s.string(),
    node: s.string(),
    platform: s.string(),
    rootDir: s.string(),
    files: s.array(s.string()),
    options: s.object({
      baseUrl: s.optional(s.string()),
      browserPath: s.optional(s.string()),
      browser: s.optional(s.string()),
      config: s.optional(s.string()),
      baseUrls: s.optional(s.record(s.string())),
      timeouts: timeoutsSchema,
      commandLineTimeouts: s.optional(partialTimeoutsSchema),
      workers: s.optional(s.number({ integer: true, min: 1 })),
      browsers: s.optional(s.number({ integer: true, min: 1 })),
      shard: s.optional(s.object({ current: s.number({ integer: true, min: 1 }), total: s.number({ integer: true, min: 1 }) })),
      repeatEach: s.optional(s.number({ integer: true, min: 2 })),
      playwright: s.optional(s.literal(true)),
      updateScreenshots: s.optional(s.literal(true)),
      updateSnapshots: s.optional(s.literal(true)),
      reporter: s.string(),
      hostChecks: s.optional(s.record(s.array(hostCheckRecordSchema))),
      hostEvaluations: s.optional(s.record(s.array(hostEvaluationRecordSchema))),
      sessions: s.optional(
        s.object({ owner: s.string(), perOwner: s.number({ integer: true, min: 1 }), host: s.number({ integer: true, min: 1 }), waitMs: s.number({ integer: true, min: 1 }) }),
      ),
      requirement: s.optional(s.object({ version: s.string(), checks: s.array(requirementCheckSchema) })),
      appBuilds: s.optional(s.record(s.string())),
      preparations: names,
    }),
  }),
  s.object({
    ...envelope,
    type: s.literal('browser.started'),
    product: s.string(),
    version: s.string(),
    engine: s.optional(s.enum(['chromium', 'firefox', 'webkit'])),
    build: s.optional(s.string()),
    userAgent: s.string(),
    pid: processId,
    executablePath: s.string(),
    app: s.optional(s.string()),
    target: s.optional(targetInfoSchema),
    instances: s.optional(s.number({ integer: true, min: 2 })),
    instance: s.optional(s.number({ integer: true, min: 2 })),
  }),
  s.object({ ...envelope, ...attemptScope, type: s.literal('native.started'), sessionId: s.string(), app: s.string(), target: s.string(), product: s.string(), identity: nativeExecutionIdentitySchema }),
  s.object({ ...envelope, ...attemptScope, type: s.literal('native.ended'), sessionId: s.string(), unknownOutcomes: s.array(nativeOutcomeRecordSchema) }),
  s.object({ ...envelope, type: s.literal('app.started'), app: s.string(), ready: s.string(), pid: processId, durationMs: duration }),
  s.object({ ...envelope, type: s.literal('app.reused'), app: s.string(), ready: s.string() }),
  s.object({ ...envelope, type: s.literal('app.failed'), app: s.string(), ready: s.string(), failure: failureSchema }),
  s.object({
    ...envelope,
    type: s.literal('collection.completed'),
    file: s.string(),
    tests: s.array(collectedTestSchema),
  }),
  s.object({ ...envelope, type: s.literal('collection.failed'), file: s.string(), failure: failureSchema }),
  s.object({ ...envelope, type: s.literal('file.failed'), file: s.string(), failure: failureSchema }),
  s.object({
    ...envelope,
    type: s.literal('lock.acquired'),
    ...attemptScope,
    locks: s.array(s.string()),
    waitedMs: duration,
    heldBy: names,
  }),
  s.object({
    ...envelope,
    type: s.literal('resource.acquired'),
    ...attemptScope,
    resources: s.array(leasePartSchema),
    waitedMs: duration,
    heldBy: names,
    heldElsewhere: s.optional(s.number({ integer: true, min: 1 })),
  }),
  s.object({ ...envelope, type: s.literal('lease.taken'), ...attemptScope, lease: leaseRecordSchema }),
  s.object({
    ...envelope,
    type: s.literal('run.narrowed'),
    only: s.array(sourceLocationSchema),
    kept: count,
    collected: count,
  }),
  s.object({
    ...envelope,
    type: s.literal('session.reserved'),
    ...attemptScope,
    owner: s.string(),
    sessions: s.number({ integer: true, min: 1 }),
    waitedMs: duration,
    active: s.object({ owner: count, host: count }),
    limits: s.object({ perOwner: s.number({ integer: true, min: 1 }), host: s.number({ integer: true, min: 1 }) }),
  }),
  s.object({
    ...envelope,
    type: s.literal('lease.expired'),
    ...attemptScope,
    lease: leaseRecordSchema,
    held: s.array(leasePartSchema),
    released: s.array(leasePartSchema),
  }),
  s.object({
    ...envelope,
    type: s.literal('session.released'),
    ...attemptScope,
    owner: s.string(),
    sessions: s.number({ integer: true, min: 1 }),
    after: s.enum(['contexts_closed', 'browser_closed', 'run_ended']),
  }),
  s.object({
    ...envelope,
    type: s.literal('test.started'),
    ...attemptScope,
    name: s.string(),
    file: s.string(),
    location: sourceLocationSchema,
    describePath: names,
    setup: s.optional(s.literal(true)),
    execution: s.optional(executionRecordSchema),
    retry: s.optional(s.number({ integer: true, min: 1 })),
  }),
  s.object({ ...envelope, type: s.literal('preparation.finished'), ...attemptScope, preparation: preparationRecordSchema }),
  s.object({ ...envelope, type: s.literal('cleanup.finished'), ...attemptScope, cleanup: cleanupRecordSchema }),
  s.object({ ...envelope, type: s.literal('state.saved'), ...stateFields }),
  s.object({ ...envelope, type: s.literal('state.restored'), ...stateFields }),
  s.object({ ...envelope, ...variantScope, ...stepStarted }),
  s.object({ ...envelope, ...variantScope, ...stepFinished }),
  s.object({ ...envelope, type: s.literal('action.completed'), ...actionFields }),
  s.object({ ...envelope, type: s.literal('action.failed'), ...actionFields, failure: failureSchema }),
  s.object({
    ...envelope,
    type: s.literal('navigation'),
    ...stepScope,
    sessionId: s.optional(s.string()),
    url: s.string(),
    title: s.optional(s.string()),
    cause: s.optional(navigationCauseSchema),
    document: s.optional(navigationDocumentSchema),
    location: s.optional(sourceLocationSchema),
    status: s.optional(s.number({ integer: true, min: 0 })),
  }),
  s.object({
    ...envelope,
    type: s.literal('observation'),
    ...stepScope,
    observationId: s.string(),
    sessionId: s.optional(s.string()),
    locator: locatorRecipeSchema,
    pageUrl: s.optional(s.string()),
    pageTitle: s.optional(s.string()),
    observed: observedRecordSchema,
    native: s.optional(s.object({ generation: count, selected: s.nullable(s.boolean()), element: s.optional(s.string()) })),
    durationMs: duration,
    waitedMs: s.optional(duration),
  }),
  s.object({ ...envelope, type: s.literal('host_check.passed'), ...hostCheckFields }),
  s.object({ ...envelope, type: s.literal('host_check.failed'), ...hostCheckFields, failure: failureSchema }),
  s.object({ ...envelope, ...variantScope, type: s.literal('assertion.passed'), ...assertionFields, judgedBy: origin, neverMatched: s.optional(s.literal(true)) }),
  s.object({ ...envelope, ...variantScope, type: s.literal('assertion.failed'), ...assertionFields, failure: failureSchema }),
  s.object({
    ...envelope,
    type: s.literal('evidence.captured'),
    ...attemptScope,
    kind: s.literal('screenshot'),
    path: s.string(),
    reason: s.literal('failure'),
    sessionId: s.optional(s.string()),
    capturedAt: s.optional(s.string()),
    capturedElapsedMs: s.optional(count),
    source: s.optional(captureSourceNameSchema),
    captureReference: s.optional(s.object({ instance: s.string(), generation: s.number({ integer: true, min: 0 }), observationId: s.string() })),
    observationId: s.optional(s.string()),
  }),
  s.object({
    ...envelope,
    type: s.literal('evidence.failed'),
    ...attemptScope,
    kind: s.literal('screenshot'),
    reason: s.literal('failure'),
    message: s.string(),
    sessionId: s.optional(s.string()),
    source: s.optional(captureSourceNameSchema),
    withheld: s.optional(s.enum(['app_rules', 'secret_entry'])),
  }),
  s.object({
    ...envelope,
    type: s.literal('recording.started'),
    ...attemptScope,
    sessionId: s.string(),
    recordingId: s.string(),
    number: s.number({ integer: true, min: 1 }),
    source: captureSourceNameSchema,
    mode: s.enum(['screencast', 'screenshot-loop']),
    path: s.string(),
    fps: s.number({ integer: true, min: 1 }),
    width: s.number({ integer: true, min: 1 }),
    height: s.number({ integer: true, min: 1 }),
    codec: s.enum(['h264', 'vp8', 'vp9']),
    container: s.enum(['mp4', 'webm']),
    route: s.enum(['decoded', 'encoded']),
    keepFrames: s.boolean(),
    startedUs: count,
  }),
  s.object({ ...envelope, type: s.literal('recording.finished'), ...attemptScope, sessionId: s.string(), recording: recordingRecordSchema }),
  s.object({ ...envelope, type: s.literal('media.started'), media: mediaStartedRecordSchema }),
  s.object({ ...envelope, type: s.literal('media.failed'), start: s.number({ integer: true, min: 1 }), code: s.enum(['media_unavailable', 'encoder_unavailable']), message: s.string() }),
  s.object({ ...envelope, type: s.literal('media.lost'), pid: processId, start: s.number({ integer: true, min: 1 }), exit: processExitSchema, recordings: count, restart: s.boolean() }),
  s.object({ ...envelope, type: s.literal('media.closed'), pid: processId, start: s.number({ integer: true, min: 1 }), forced: s.boolean(), exit: s.optional(processExitSchema), problems: s.optional(s.array(s.string())) }),
  s.object({ ...envelope, type: s.literal('media.leftovers'), previousRunId: s.string(), folder: s.string(), reference: s.string(), status: s.enum(['ok', 'in_use', 'invalid', 'unconfirmed']), removed: s.array(leftoverRecordSchema), skipped: count, problem: s.optional(s.string()) }),
  s.object({ ...envelope, type: s.literal('capture.withheld'), ...attemptScope, sessionId: s.string(), secret: s.string(), nativeField: s.optional(s.enum(['secure', 'plain', 'unreadable'])), cause: s.enum(['text', 'typed_characters', 'unknown', 'unmasked_while_typed']), fromUs: count, exposedFromUs: s.optional(count) }),
  s.object({ ...envelope, type: s.literal('capture.resumed'), ...attemptScope, sessionId: s.string(), secret: s.string(), endedBy: s.enum(['nothing_typed', 'field_gone', 'field_empty', 'field_masked', 'new_document', 'session_ended']), reason: s.optional(s.enum(['the field reads back masked', 'the field that received the secret is gone'])), fromUs: count, untilUs: count }),
  s.object({ ...envelope, type: s.literal('capture.native_entry'), ...attemptScope, sessionId: s.string(), secret: s.string(), nativeField: s.enum(['secure', 'plain', 'unreadable']), branch: s.enum(['typed into a secure field', 'typed into a plain field, pixels kept', 'typed into a plain field, pixels withheld', 'field type unreadable, pixels kept', 'field type unreadable, pixels withheld']), atUs: count }),
  s.object({ ...envelope, type: s.literal('capture.masked_entry'), ...attemptScope, sessionId: s.string(), secret: s.string(), nativeField: s.optional(s.enum(['secure', 'plain', 'unreadable'])), readBack: s.optional(s.literal('length_matched')), atUs: count }),
  s.object({ ...envelope, type: s.literal('artifact.removal_requested'), ...removalFields, bytes: count }),
  s.object({ ...envelope, type: s.literal('artifact.removed'), ...removalFields, bytes: count }),
  s.object({ ...envelope, type: s.literal('artifact.removal_failed'), ...removalFields, message: s.string() }),
  s.object({
    ...envelope,
    type: s.literal('diagnostics.started'),
    ...attemptScope,
    sessionId: s.string(),
    scope: diagnosticScopeSchema,
    limits: diagnosticLimitsSchema,
    startedAt: s.string(),
    policy: s.optional(diagnosticsPolicyRecordSchema),
  }),
  s.object({ ...envelope, type: s.literal('diagnostics.finished'), ...attemptScope, sessionId: s.string(), diagnostics: diagnosticsSummarySchema }),
  s.object({ ...envelope, type: s.literal('evaluation.finished'), ...stepScope, evaluation: evaluationRecordSchema }),
  s.object({
    ...envelope,
    type: s.literal('baseline.written'),
    ...stepScope,
    sessionId: s.string(),
    observationId: s.string(),
    name: s.string(),
    path: s.string(),
    width: s.optional(s.number({ integer: true, min: 1 })),
    height: s.optional(s.number({ integer: true, min: 1 })),
    scale: s.optional(s.number({ min: 0 })),
    replaced: s.boolean(),
    location: s.optional(sourceLocationSchema),
  }),
  s.object({
    ...envelope,
    type: s.literal('inbox.read'),
    ...stepScope,
    inbox: s.string(),
    messages: count,
    looks: count,
    waitedMs: duration,
    wanted: s.optional(s.string()),
    subject: s.optional(s.string()),
    receivedAt: s.optional(s.string()),
    codes: s.optional(count),
    links: s.optional(count),
    location: s.optional(sourceLocationSchema),
    failure: s.optional(failureSchema),
  }),
  s.object({
    ...envelope,
    type: s.literal('dialog'),
    ...stepScope,
    sessionId: s.string(),
    dialog: dialogTypeSchema,
    message: s.string(),
    answer: s.enum(['accepted', 'dismissed']),
    by: s.enum(['test', 'retest']),
    typed: s.optional(count),
    location: s.optional(sourceLocationSchema),
  }),
  s.object({
    ...envelope,
    type: s.literal('popup.opened'),
    ...stepScope,
    sessionId: s.string(),
    popup: s.string(),
    popupSessionId: s.string(),
    url: s.string(),
    title: s.optional(s.string()),
    location: s.optional(sourceLocationSchema),
  }),
  s.object({ ...envelope, type: s.literal('popup.closed'), ...stepScope, sessionId: s.string() }),
  s.object({
    ...envelope,
    type: s.literal('download'),
    ...stepScope,
    sessionId: s.string(),
    suggestedFilename: s.string(),
    url: s.string(),
    startedIn: s.optional(s.enum(['popup', 'other'])),
    state: s.enum(['completed', 'withheld', 'canceled', 'unfinished']),
    path: s.optional(s.string()),
    size: s.optional(count),
    receivedBytes: s.optional(count),
    totalBytes: s.optional(count),
    awaited: s.optional(s.literal(true)),
    location: s.optional(sourceLocationSchema),
    failure: s.optional(failureSchema),
  }),
  s.object({
    ...envelope,
    type: s.literal('route'),
    ...stepScope,
    sessionId: s.string(),
    operation: s.enum(['add', 'remove', 'removeAll', 'answer']),
    pattern: s.string(),
    scope: s.optional(s.literal('context')),
    url: s.optional(s.string()),
    answer: s.optional(routeAnswerSummarySchema),
    removed: s.optional(count),
    location: s.optional(sourceLocationSchema),
    failure: s.optional(failureSchema),
  }),
  s.object({
    ...envelope,
    type: s.literal('test.finished'),
    ...attemptScope,
    status: testStatusSchema,
    durationMs: duration,
    assertionCount: count,
    failure: s.optional(failureSchema),
    warning: s.optional(testWarningSchema),
    cleanupFailures: s.optional(s.array(failureSchema)),
    ending: s.optional(endingSchema),
    retriesStopped: s.optional(s.literal(true)),
    bundle: s.optional(bundleRecordSchema),
    hostChecksNotRun: s.optional(s.array(s.object({ check: hostCheckRecordSchema, app: s.string() }))),
    evidenceStatus: s.optional(evidenceStatusSchema),
    rawAccess: s.optional(rawAccessRecordSchema),
    unguardedSteps: s.optional(s.number({ integer: true, min: 1 })),
    madeUpResponses: s.optional(s.number({ integer: true, min: 1 })),
    madeUpDocuments: s.optional(s.number({ integer: true, min: 1 })),
  }),
  s.object({
    ...envelope,
    type: s.literal('run.finished'),
    resultFacts: s.optional(s.object({ startedAt: s.string(), finishedAt: s.string(), namedApps: s.optional(s.literal(true)), shardFingerprint: s.optional(s.string()) })),
    status: runStatusSchema,
    exitCode: exitCodeSchema,
    complete: s.boolean(),
    counts: countsSchema,
    durationMs: duration,
    failure: s.optional(failureSchema),
    evidenceStatus: s.optional(runEvidenceStatusSchema),
  }),
  s.object({
    ...envelope,
    type: s.literal('run.outcome'),
    status: runStatusSchema,
    exitCode: exitCodeSchema,
    complete: s.boolean(),
    failure: s.optional(failureSchema),
  }),
])
