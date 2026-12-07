import type { NewPageOptions, OwnedBrowser, RuntimeIdentity, SessionIdentity } from '../driver/contract.ts'
import type { ElectronRuntime } from '../driver/electron.ts'
import type { LoadedContextSettings, LoadedTarget } from '../config/loaded.ts'
import type { RecordingSettings } from '../config/read-recording.ts'
import type { DiagnosticsPolicy } from '../diagnostics/policy.ts'
import type { AttemptEvaluations, AttemptHostCheck } from '../evaluation/attempt.ts'
import type { AppPixelRules, PixelPolicyRecord, PixelRequest, SecretEntry } from '../media/policy.ts'
import type { NativeSecretField } from '../native/input.ts'
import type { ContextSettings } from '../protocol/context-settings.ts'
import type { DiagnosticsSummary } from '../protocol/diagnostics.ts'
import type { EvaluationRecord } from '../protocol/evaluation.ts'
import type { TestWarning } from '../protocol/warnings.ts'
import type { EventBody, EventOrigin, LeasePart, Shard, TestStatus } from '../protocol/events.ts'
import type { BundleRecord, CleanupRecord, ExecutionRecord, ModuleRecord, PreparationRecord, RequirementCheck } from '../protocol/execution.ts'
import type { Failure } from '../protocol/failures.ts'
import type { HostCheckResult } from '../protocol/host-check.ts'
import type { RecordIdentity } from '../protocol/identity.ts'
import type { EvidenceGap, EvidenceStatus, RecordingRecord } from '../protocol/recording.ts'
import type { Evidence, FileResult, Narrowed, RunResult, TestResult } from '../protocol/result.ts'
import type { StorageState } from '../protocol/storage-state.ts'
import type { Variant } from '../protocol/variant.ts'
import type { Reporter } from '../reporters/reporter.ts'
import type { ProcessExit } from '../shared/process-exit.ts'
import type { ArtifactReference, RetentionMoment } from '../store/artifacts.ts'
import type { RunStore } from '../store/run-store.ts'
import type { LaunchBrowser, LaunchElectron, ReadyTarget as WebReadyTarget } from './browser-pool.ts'
import type { ChildOutput, RunOptions, Selection, StopReason } from './contract.ts'
import type { HostChecks, TestHostCheck } from './host-checks.ts'
import type { RunOutcome } from './outcome.ts'
import type { CollectedTests, Plan, PlannedFile, PlannedTest } from './plan.ts'
import type { RunConfig } from './run-config.ts'
import type { CheckedPages } from './run-host-checks.ts'
import type { BodyReport, InboxAccess, RunningTestOptions } from './running-test.ts'
import type { Attempt, Phases, Schedule, Visit } from './schedule.ts'
import type { RunJudges } from './fingerprint.ts'
import type { HostPreparations, TestPreparation } from './preparation.ts'
import type { AcquiredStage, HeldApp, ResourceLease, ResourceNeed } from './resources.ts'
import type { DiscoverMedia, StartMedia } from './run-media.ts'
import type { SecretEntryEnd } from './running-test.ts'
import type { SessionLease } from './sessions.ts'
import type { AppPage, PagesContext } from './test-pages.ts'
import type { FilesPage } from './files.ts'
import type { HeldPage, KeepPages } from './held-page.ts'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { closeGraceMs } from '../driver/contract.ts'
import { AttemptDiagnostics } from '../diagnostics/attempt.ts'
import { defaultRecordingSettings, recordsApp, resolveRecording } from '../config/read-recording.ts'
import { defaultDiagnosticsPolicy, recordedPolicy, resolveDiagnostics, withDiagnosticsFailure } from '../diagnostics/policy.ts'
import { countsAsAssertion } from '../evaluation/policy.ts'
import { unenforcedRuleParts } from '../driver/capabilities.ts'
import { notRunRecords, RunEvaluations, withEvaluationFailures } from '../evaluation/run-evaluations.ts'
import { microsecondsSince } from '../media/capture.ts'
import { defaultAppPixelRules, PixelCapturePolicy } from '../media/policy.ts'
import { discoverPlaywrightMedia, sessionRecorder, startPlaywrightMedia } from '../media/playwright-media.ts'
import { describeCommand } from '../protocol/commands.ts'
import { elapsedMs, monotonicClock } from '../protocol/deadline.ts'
import { retestEventSchema } from '../protocol/events.ts'
import { formatSessionId } from '../protocol/evidence.ts'
import { withoutVariables } from '../shared/environment.ts'
import { sha256Hex } from '../shared/sha256.ts'
import { attemptEnding, canonicalJson, withFinalBundle } from '../protocol/execution.ts'
import { errorMessage, failure, withAlso } from '../protocol/failures.ts'
import { runResultSchema } from '../protocol/result.ts'
import { retriesProblem } from '../protocol/retries.ts'
import { appLogFile, browserLogFile, childLogFile, stateFile, targetBrowserLogFile, testId, testTitle } from '../protocol/run-folder.ts'
import { originOf, withoutCredentials } from '../protocol/url.ts'
import { variantKey } from '../protocol/variant.ts'
import { firstBrowsers } from '../reporters/targets.ts'
import { relativePosixPath } from '../shared/posix-path.ts'
import { runnerStrayProblems } from '../shared/process-system.ts'
import { applyRetention, recordingArtifactReferences, ArtifactSequences, downloadsFolder, inventoryArtifacts, planRetention } from '../store/artifacts.ts'
import { retestVersion } from '../version.ts'
import { AppServers } from './app-servers.ts'
import { newAttemptId } from './attempt-id.ts'
import { bounded } from './bounded.ts'
import { NativeBrowserAdapter, NativePageAdapter, NativePool } from './native-pool.ts'
import type { LaunchWithLogs, ReadyNativeTarget, StartNative } from './native-pool.ts'
import { BrowserPool } from './browser-pool.ts'
import { collectionWorkers, defaultBrowsers, defaultWorkers, mapInWorkers, runInWorkers } from './workers.ts'
import { EventLog } from './event-log.ts'
import { attemptEvidence, evidenceFailure, runEvidence } from './evidence-status.ts'
import { appBuildsProblem, bundleRecord, configurationRecord, executionRecord, executionSettings, hashModules, judgeFor, redactedRecord, Requirements, runJudges, secretDeclarations } from './fingerprint.ts'
import { focusOf, onlyRefusal } from './focus.ts'
import { hostChecksScopeProblem, hostChecksShapeProblem, notRunHostChecks, recordedHostChecks, testHostChecks } from './host-checks.ts'
import { lastRunOf, lastRunPath, writeLastRun } from './last-run.ts'
import { FileLoad, loadTests, missingFileFailure } from './load-tests.ts'
import { SharedLocks } from './locks.ts'
import { inDeclarationOrder } from './result-order.ts'
import { attemptWarning } from './must-check.ts'
import { rawAccessStamp } from '../protocol/raw-access.ts'
import { interruptionOf, runOutcome, stopReasonOf, testStatus } from './outcome.ts'
import { collectedTest, planTests } from './plan.ts'
import { declaredBackend, preparationsScopeProblem, preparationsShapeProblem, prepareAttempt, readPreparations, testPreparations } from './preparation.ts'
import { endedAfterFinishing, endedBeforeTest, fileProcessFailure, laterTestsReason, reportedErrors } from './process-failures.ts'
import { AttemptFiles } from './files.ts'
import { keepOptionProblem, PageKeeper } from './held-page.ts'
import { AttemptInbox } from './inbox.ts'
import { contextSettingsFor } from './context-settings.ts'
import { Redactor } from './redactor.ts'
import { runConfig } from './run-config.ts'
import { runHostChecks } from './run-host-checks.ts'
import { AttemptRecorder, discoverMediaLocation, LeftoverSweep, RunMedia, startMediaProcess } from './run-media.ts'
import { abortGraceMs, RunningTest } from './running-test.ts'
import { attemptKey, phasesOf, scheduleRun, selectionFingerprint, shardFiles, shardPlan, shardRepeatProblems } from './schedule.ts'
import { AttemptScreenshots, pictureApp, ScreenshotBaselines } from './screenshot-baselines.ts'
import { SecretFiller, secretValuesProblem, secretVariables } from './secrets.ts'
import { AttemptSteps } from './step-pictures.ts'
import { emptySelectionFailure, selectionProblem, testSelected, variantSelected } from './selection.ts'
import { acquireResources, hostResources, leasePart, partFree, recordedPart, resourceNeeds, sessionResource } from './resources.ts'
import { sessionOptionsProblem } from './sessions.ts'
import { searchSetups } from './setup-search.ts'
import { skippedCheckFailures } from './skipped-checks.ts'
import { attemptRefusal, targetDriver } from './target-drivers.ts'
import { AttemptRaw, isShareable, rawRefusal } from './raw-access.ts'
import { TestFileProcess } from './test-file-process.ts'
import { timerMs } from './timer.ts'
import { AttemptPopups } from './popups.ts'
import { captureFailure, disposePages, openPage, saveState } from './test-pages.ts'

export type RunSessionOptions = {
  options: RunOptions
  reporters: readonly Reporter[]
  /** Starts every browser in the Playwright driver's place: tests pass a stand-in; absent, the driver starts it. */
  launch?: LaunchBrowser
  store: RunStore
  /** Starts an Electron app: the Playwright driver's Electron launcher when absent; tests pass a fake. */
  launchElectron?: LaunchElectron
  /** Starts a native runtime, and launches a native app with its standard output kept: Retest's own when absent; tests pass stand-ins. */
  native?: { readonly start?: StartNative; readonly launchWithLogs?: LaunchWithLogs }
  /** Starts the media process of a run that records: Retest's own `retest-media` when absent; tests pass a stand-in. */
  startMedia?: StartMedia
  discoverMedia?: DiscoverMedia
  /** Keeps the page the run's one test failed on open past the run's end, for `handOver` (`held-page.ts`). */
  keep?: KeepPages
}

type ReadyTarget = WebReadyTarget | ReadyNativeTarget

// How much longer than the media process's own deadline the run waits for a recording's end.
const finishMarginMs = 5000

// How long an attempt that ended as lost waits for its browser's own word of the loss. A page and its browser hear a
// killed browser from the same closed connection, so the browser's word follows within milliseconds; one second leaves
// room for a loaded machine. A browser that is still there costs that attempt this second at most and never holds the
// run.
const lossHearingMs = 1000

// Whether an attempt runs again: it failed or ended in an error a retry can change, with nothing left to clean up, or
// it passed a retry with a warning. A refusal of the test's code fails again, and an action whose outcome is unknown may
// already have reached the app (R4).
function retryable({ status, failure: ended, cleanupFailures, warning }: { status: TestStatus; failure?: Failure | undefined; cleanupFailures?: readonly Failure[] | undefined; warning?: TestWarning | undefined }): boolean {
  if (status === 'unsteady') return warning !== undefined
  const fixed = ['usage', 'unsupported', 'outcome_unknown'].includes(ended?.class ?? '')
  return (status === 'failed' || status === 'error') && (cleanupFailures ?? []).length === 0 && !fixed
}

// Whether an attempt's verdict is its page answering that it was lost, in the words every web driver shares
// (`connectionEnded`): lost before its input, or after it with the outcome unknown, marked `lost` in its details. An
// outcome the guard could not tell carries a reason too, with the browser alive, and is no loss.
function pageLost(verdict: Failure | undefined): boolean {
  if (verdict === undefined || (verdict.class !== 'session_lost' && verdict.class !== 'outcome_unknown')) return false
  return verdict.details?.['lost'] === true
}

// Why a page a test's page opened has no diagnostics: Retest watches only the pages a test begins with.
const notCaptured = 'popups are not captured'
// Why such a page has no recording: a browser's popup, and a window of an Electron app other than its first (C-035, C-095).
const popupNotRecorded = 'Popups are not captured, so Retest did not record this page.'
const windowNotRecorded = "Retest records an Electron app's first window only, so it did not record this window."

type Opened<T> = { ok: true; value: T } | { ok: false; failure: Failure }
/**
 * One attempt as its events and result name it, and the host checks it has. `variant` is absent in milestone 1's
 * mode.
 */
type Described = {
  testId: string
  attemptId: string
  test: PlannedTest
  targets: Variant
  variant?: Variant
  repeat?: number
  hostChecks: TestHostCheck[]
  hostEvaluations: AttemptHostCheck[]
  hostPreparations: TestPreparation[]
  /** Which retry of the test the attempt is, from 1. Absent on its first attempt. */
  retry?: number
}
/**
 * `paths` names every module the file's process said it had loaded when the attempt ended. `leftOpen` holds the browsers
 * whose contexts the attempt could not close, which keep its sessions until they close. `blockFailed` marks a test that
 * failed by its block's `beforeAll` in the file's process.
 */
type TestOutcome = { result: TestResult; laterTests?: Failure; paths?: string[]; leftOpen?: readonly OwnedBrowser[]; blockFailed?: true }
/**
 * The modules of the file's process, by path: those it loaded with the file, those known before this attempt, and the
 * parent's own hash of each.
 */
type AttemptModules = { collected: readonly string[] | undefined; known: readonly string[]; hashes: Map<string, string> }
/** The attempt's browser contexts once closed: the cleanup failures to report, and the browsers whose contexts stayed open. */
type ClosedPages = { cleanupFailures: Failure[]; leftOpen: OwnedBrowser[] }
/**
 * What an attempt that started records besides its verdict: its execution identity, the host's preparation and cleanup,
 * and in a run that records, its recordings.
 */
type AttemptRecords = { execution?: ExecutionRecord; preparations?: PreparationRecord[]; cleanups?: CleanupRecord[]; recordings?: RecordingRecord[] }
/**
 * `checked` is each host check's result once they ran; without it, every check is listed as not run. `evaluated` is
 * every AI check the attempt ended; without it, each of the host's is listed as not run.
 */
type Finished = Described & {
  startedAt: number
  failure: Failure | undefined
  /** The warning of an attempt that passed and proved nothing, which its result and its `test.finished` carry. */
  warning?: TestWarning
  assertionCount: number
  evidence: Evidence[]
  cleanupFailures: Failure[]
  checked?: HostCheckResult[]
  evaluated?: EvaluationRecord[]
  /** The file's process ended on its own during the body. */
  crashed?: boolean
  /** The file's process ended during the attempt, or Retest ended it, so no later attempt runs in it. */
  processEnded?: true
  /** Every failure the parent saw for itself during the attempt, which an ending that names a check, a crash or an unknown outcome needs. */
  seen?: readonly Failure[]
  /** A browser of the attempt was gone when its checks were over. */
  browserLost?: boolean
  /** The bundle the attempt ran in the end, when its body loaded modules after it started. */
  finalBundle?: BundleRecord
  /** Each session's diagnostics, once its capture ended. */
  diagnostics?: DiagnosticsSummary[]
  /** Each recorded session's recording, once it ended, in a run that records. */
  recordings?: RecordingRecord[]
  /** The test's process was given its browser to join through raw access, which its result says. */
  rawAccess?: true
  /** How many steps went with no guard on input answering, which its result and its `test.finished` say. */
  unguardedSteps?: number
  /** How many documents a route of the test answered, which its result and its `test.finished` say. */
  madeUpDocuments?: number
  /** How many requests of any kind a route of the test answered, which its result and its `test.finished` say. */
  madeUpResponses?: number
} & AttemptRecords
/** An attempt that ran to its end, or one whose body never started, with why. */
type Ran =
  | { kind: 'finished'; finished: Finished; laterTests?: Failure; paths?: string[]; leftOpen?: readonly OwnedBrowser[]; blockFailed?: true }
  | { kind: 'not_run'; reason: Failure; cleanupFailures: Failure[]; leftOpen?: readonly OwnedBrowser[]; recordings?: RecordingRecord[] }
/** What a file's visits added up to: its results in the order they ran, and its process failures. */
type FileRecord = { tests: TestResult[]; failures: Failure[] }
type Output = { write: (stream: ChildOutput['stream'], text: string) => void; end: () => void }
/** What a visit's attempts came to in its file's process, and whether the file loaded. */
type VisitRun = { loaded: boolean; tests: TestResult[]; exitRecorded: boolean }
/**
 * Visits that workers take in order, a setup lane's or the tests', and how many have been taken. With `overlap`, the
 * processes of the next files load their files before a worker takes them, and a worker goes on to its next file while
 * the last one's process closes. Without it, the next visit's process is started ahead, but is sent its file only in its
 * turn.
 */
type Phase = { visits: readonly Visit[]; overlap: boolean; taken: number }
/**
 * A process started for a visit before its turn: what it printed meanwhile, kept for its file's log, and its load,
 * once its file was sent to it.
 */
type Ahead = { child: TestFileProcess; output: HeldBack; load?: FileLoad }
/** Output held back until it can be written to its file's log, in the order it came, and passed straight on after. */
type HeldBack = { write: Output['write']; passTo: (output: Output) => void }

// How many files' processes load ahead of their turn on two workers or more. Workers often free up close together, and
// with one file ahead they waited on loads: 1,000 tests in 50 files on four workers on an 8-CPU Linux machine lost 4.2 s
// of worker time between files with one ahead, 1.4 s with two and 0.7 s with four, against 13.9 s loading each file in
// its turn; four ahead kept ten file processes alive at once, two seven (15 November 2026).
const filesAhead = 2

function heldBack(): HeldBack {
  const held: [ChildOutput['stream'], string][] = []
  let target: Output | undefined
  return {
    write: (stream, text) => (target === undefined ? void held.push([stream, text]) : target.write(stream, text)),
    passTo: (output) => {
      for (const [stream, text] of held.splice(0)) output.write(stream, text)
      target = output
    },
  }
}

// A target's first browser keeps the log's name; each further one adds its number, as logs/browser-2.log.
function instanceLogFile(file: string, instance: number): string {
  return instance === 0 ? file : file.replace(/\.log$/, `-${instance + 1}.log`)
}

/** What `run.started` records of the host's sessions, requirement, app builds and preparations. */
type RecordedHostOptions = {
  sessions?: { owner: string; perOwner: number; host: number; waitMs: number }
  requirement?: { version: string; checks: RequirementCheck[] }
  appBuilds?: Record<string, string>
  preparations?: string[]
}

/** A run's plan: the config it follows and what collection found. */
type Planned = { config: RunConfig; plan: Plan }
/** What a failed load printed, kept to be written in the order the files were given, and the log it goes to. */
type HeldOutput = { logFile: string; chunks: [ChildOutput['stream'], string][] }
/** What one file's load collected, with its output when the load failed. */
type Collection = { collected: CollectedTests; held?: HeldOutput }
/** A saved state to restore into an app's new page, and the names its event records. */
type Restored = { storage: StorageState; named: { state: string; app: string; target: string } }
/** A setup's state for one target: saved, or why it is not. */
type StateOutcome = { ok: true } | { ok: false; failure: Failure; target: string }
/** What a run's result says besides its outcome. It is fixed once the run is over. */
type ResultFacts = Omit<RunResult, keyof RunOutcome>

/**
 * One run of selected files: the parent's whole lifecycle. Every file is collected first, each in a process of its
 * own and several at once, so the run knows every test before any starts. Then each visit runs its attempts in a new
 * process for its file: setups first, once per target, each target's one after another and the targets side by side,
 * then the rest in file order on the workers, a file whose tests run on several targets in a visit for each, repeats
 * together, up to `workers` visits at once. On two workers or more the next files' processes load them while other
 * files run, and a worker goes on while its last file's process closes; on one, one file's code runs at a time. A
 * browser launches the first time a test that holds its lease needs it; app servers start the first time a test needs
 * them, and every test gets a new page for each of its apps.
 */
export class RunSession {
  readonly #options: RunOptions
  readonly #store: RunStore
  readonly #events: EventLog
  readonly #redactor = new Redactor()
  readonly #reporterNames: string
  readonly #rootDir: string
  /** Where each screenshot's baseline is, and, in a run that updates them, what the run wrote. */
  readonly #baselines: ScreenshotBaselines
  readonly #allFiles: string[]
  readonly #files: string[]
  readonly #shard: Shard | undefined
  readonly #repeatEach: number | undefined
  #shardState: { fingerprint: string; allowEmptyShare: boolean } | undefined
  readonly #runId = randomUUID()
  readonly #startedAt = new Date()
  readonly #start = monotonicClock()
  readonly #stopped = Promise.withResolvers<void>()
  readonly #releases: Promise<unknown>[] = []
  readonly #processes = new Set<TestFileProcess>()
  /** Each process started before its visit's turn, by the visit. */
  readonly #ahead = new Map<Visit, Ahead>()
  /** Processes still closing behind a worker that went on, each completing its file's record once closed. */
  readonly #closing: Promise<void>[] = []
  readonly #records = new Map<string, FileRecord>()
  readonly #states = new Map<string, StateOutcome>()
  readonly #runFailures: Failure[] = []
  readonly #nativeStarts: NonNullable<RunResult['natives']> = []
  readonly #nativeEnded = new Set<string>()
  // How many checks passed on a locator that had found no element in its attempt, as their events marked them.
  #neverMatchedChecks = 0
  readonly #nativeScopes = new Map<string, Described>()
  readonly #native: NativePool
  readonly #browsers: BrowserPool
  /** Whether the run's web targets run on the Playwright driver, the only one that shares a browser with a raw test. */
  readonly #servers: AppServers
  readonly #secrets: SecretFiller
  readonly #hiddenVariables: string[]
  /** The run's host checks, once their shape is known to be right. */
  readonly #hostChecks: HostChecks | undefined
  readonly #hostChecksProblem: Failure | undefined
  /** The run's judges, call budget and host AI checks. */
  readonly #evaluations: RunEvaluations
  readonly #workers: number
  /** How many files load at once to collect their tests. */
  readonly #collectionWorkers: number
  /** The most browsers a target's tests are spread over. */
  readonly #browserCount: number
  #stopReason: Failure | undefined
  /** Why the run was stopped from outside, once it was. */
  #stoppedBy: StopReason | undefined
  #interruption: Failure | undefined
  /** Every test whose body is running, with the browsers its pages are in. */
  readonly #running = new Set<{ running: RunningTest; browsers: readonly OwnedBrowser[] }>()
  /**
   * The run's lock table, which holds the locks, desktops, devices and data folders attempts hold, and each test
   * attempt's place in the order waiters are served, by attempt key.
   */
  readonly #locks = new SharedLocks()
  readonly #lockOrder = new Map<string, number>()
  /** Each app target's workers, numbered in the order they first warmed or asked for its browser. */
  readonly #browserTurns = new Map<string, Map<number, number>>()
  /** For each file's process whose last attempt left `afterAll` hooks due, what gives that attempt's locks back. */
  readonly #lockHolds = new Map<TestFileProcess, () => void>()
  /** Every lease the run's attempts took, and those being given back, which the run waits for before it ends. */
  readonly #leases = new Set<ResourceLease>()
  readonly #letting = new Set<Promise<void>>()
  /** How `test.only` narrowed the run, once it did. */
  #narrowed: Narrowed | undefined
  /** The checks the host required of tests that test code skipped, which were never made. */
  readonly #hostFailures: Failure[] = []
  /** The host's preparations, once their shape is known to be right, and the requirement its checks belong to. */
  readonly #preparations: HostPreparations | undefined
  readonly #requirements: Requirements
  /** The run's judges as fingerprints read them. */
  readonly #judges: RunJudges
  /**
   * Sessions held for contexts that could not be closed, each given back when its browsers close, or, once every runtime
   * of the run has been asked to close, when the run ends.
   */
  readonly #heldSessions = new Set<(after: 'browser_closed' | 'run_ended') => void>()
  /** What the run refuses in its sessions, preparations, requirement and app builds before it loads anything. */
  readonly #hostProblems: (Failure | undefined)[]
  /** How the run captures and judges console, runtime error and network diagnostics. */
  readonly #diagnostics: DiagnosticsPolicy
  /** What the run records, and each app's pixel rules. */
  readonly #recording: RecordingSettings
  /** Keeps a page open past the run's end, in a run of one test that asks. */
  readonly #keeper: PageKeeper | undefined
  readonly #retries: number
  readonly #pixels: ReadonlyMap<string, AppPixelRules>
  /** Whether any app of the run is recorded; only then is a media process ever started, or evidence written. */
  readonly #recordsApps: boolean
  /** The pixel capture policy, once the run records anything or an app states its pixel rules. */
  readonly #policy: PixelCapturePolicy | undefined
  /** The run's one media process, in a run that records. */
  // The run's two recorders, each started only when a session of its kind is recorded.
  readonly #media: { readonly web: RunMedia; readonly native: RunMedia } | undefined
  /** The run's clock in whole microseconds, the clock frames are stamped with and every event's `elapsedMs` counts. */
  readonly #clockUs: () => number
  /** Each running attempt's recordings, by attempt id, and each attempt by its id for the policy's records. */
  readonly #recorders = new Map<string, AttemptRecorder>()
  readonly #attempts = new Map<string, Described>()
  /** When each running attempt started, in milliseconds since 1970: a message its inboxes received before then is not its. */
  readonly #attemptStarts = new Map<string, number>()
  readonly #sequences = new ArtifactSequences()
  /** Each attempt's lost or withheld failure screenshots, for its evidence. */
  readonly #screenshotGaps = new Map<string, EvidenceGap[]>()
  /** The app of the test's own that each popup came from, by the popup's app name, whose capture rules it follows. */
  readonly #popupRoots = new Map<string, string>()
  /** Every recording the run wrote down, and every partial file a record names, as retention reads them. */
  readonly #recordingReferences: ArtifactReference[] = []
  /** Recordings retention removed, by path, and why. */
  readonly #partialReferences: ArtifactReference[] = []
  #secretEntries = 0
  /** The native fact accompanying the policy's synchronous stretch-close record. */
  #nativeResumeReason: { sessionId: string; secret: string; reason: NonNullable<Extract<EventBody, { type: 'capture.resumed' }>['reason']> } | undefined
  #nativeEntryField: { sessionId: string; secret: string; field: NativeSecretField; exposedFromUs?: number } | undefined
  #mediaReleased = false

  constructor({ options, reporters, launch, store, launchElectron, native, startMedia, discoverMedia, keep }: RunSessionOptions) {
    const { apps, timeouts } = options
    this.#options = options
    this.#workers = options.workers ?? defaultWorkers()
    this.#collectionWorkers = collectionWorkers(options.workers)
    this.#browserCount = options.browsers ?? defaultBrowsers(this.#workers)
    this.#store = store
    this.#rootDir = resolve(options.rootDir)
    this.#baselines = new ScreenshotBaselines({ rootDir: this.#rootDir, update: options.updateScreenshots === true })
    this.#allFiles = options.files.map((file) => relativePosixPath(this.#rootDir, resolve(this.#rootDir, file)))
    const shardProblems = shardRepeatProblems(options.shard, options.repeatEach)
    const valid = shardProblems.length === 0
    this.#shard = valid ? options.shard : undefined
    this.#repeatEach = valid && options.repeatEach !== undefined && options.repeatEach > 1 ? options.repeatEach : undefined
    this.#files = this.#shard === undefined ? this.#allFiles : shardFiles(this.#allFiles, this.#shard)
    this.#reporterNames = describeReporters(reporters)
    this.#events = new EventLog({
      runId: this.#runId,
      store,
      reporters,
      elapsedMs: () => elapsedMs(this.#start),
      onFailure: (problem) => {
        this.#stopReason ??= problem
      },
      redact: (event) => this.#redactor.redactFields(retestEventSchema, event),
      redactText: (text) => this.#redactor.redact(text),
    })
    store.setClock(() => elapsedMs(this.#start))
    const named = apps.kind === 'config'
    // Judges' credentials are taught to the redactor before any server or browser starts, and their variables are left
    // out of the environment each test file process, server and browser is given.
    this.#evaluations = new RunEvaluations({ config: apps.kind === 'config' ? apps.config : undefined, hostEvaluations: options.hostEvaluations, redactor: this.#redactor, env: process.env })
    const judgeVariables = this.#evaluations.hiddenVariables
    const declared = apps.kind === 'config' ? apps.config.secrets : new Map()
    // A browser or an Electron app never sees the variables secrets are read from, as the test process does not, and an
    // Electron app's own output is redacted as it is written.
    this.#hiddenVariables = [...secretVariables(declared), ...judgeVariables]
    this.#native = new NativePool({
      logFolder: (app, target, attemptId) => store.pathOf(`logs/native/${attemptId}/${app}/${target}`),
      setupMs: timeouts.setup, cleanupMs: timeouts.cleanup, signal: options.signal,
      hiddenVariables: this.#hiddenVariables, redact: (text) => this.#redactor.redact(text),
      onLost: (browser, reason) => { for (const test of this.#running) if (test.browsers.includes(browser)) test.running.browserLost(reason) },
      onEnded: (browser) => {
        const sessionId = formatSessionId(browser.owner.attemptId, browser.owner.app)
        const described = this.#nativeScopes.get(browser.owner.attemptId)
        if (this.#nativeEnded.has(sessionId) || described === undefined || browser.page === undefined) return
        this.#emitFor(described, { type: 'native.ended', testId: browser.owner.testId, attemptId: browser.owner.attemptId, session: browser.owner.app, sessionId, unknownOutcomes: browser.page.recordedOutcomes })
      },
      ...(native?.start === undefined ? {} : { start: native.start }),
      ...(native?.launchWithLogs === undefined ? {} : { launchWithLogs: native.launchWithLogs }),
    })
    this.#browsers = new BrowserPool({
      ...(launch === undefined ? {} : { launch }),
      ...(launchElectron === undefined ? {} : { launchElectron }),
      hiddenVariables: this.#hiddenVariables,
      redact: (text) => this.#redactor.redact(text),
      redactStream: () => this.#redactor.stream(),
      logFile: (app, target, instance) => store.pathOf(instanceLogFile(named ? targetBrowserLogFile(variantKey({ [app]: target })) : browserLogFile, instance)),
      headless: options.headless,
      named,
      timeouts,
      stopped: this.#stopped.promise,
      interruption: () => this.#interruption,
      onStarted: ({ info, userAgent, pid, instance, instances, engine, build }) => {
        const numbered = { ...(instance === undefined ? {} : { instance }), ...(instances === undefined ? {} : { instances }) }
        const built = { ...(engine === undefined ? {} : { engine }), ...(build === undefined ? {} : { build }) }
        this.#events.emit({ type: 'browser.started', ...info, ...built, userAgent, pid, ...numbered })
      },
      onLost: (browser, reason) => {
        for (const test of this.#running) if (test.browsers.includes(browser)) test.running.browserLost(reason)
      },
    })
    this.#servers = new AppServers({
      hiddenVariables: judgeVariables,
      logFile: (app) => store.pathOf(appLogFile(app)),
      redactor: this.#redactor,
      setupMs: timeouts.setup,
      signal: options.signal,
      emit: (body) => void this.#events.emit(body),
    })
    this.#secrets = new SecretFiller(apps.kind === 'config' ? apps.secrets : new Map(), declared, this.#redactor)
    this.#hostChecksProblem = options.hostChecks === undefined ? undefined : hostChecksShapeProblem(options.hostChecks)
    this.#hostChecks = this.#hostChecksProblem === undefined ? options.hostChecks : undefined
    const preparationsProblem = preparationsShapeProblem(options.prepare)
    this.#preparations = readPreparations(options.prepare)
    const redact = (text: string): string => this.#redactor.redact(text)
    this.#requirements = new Requirements(options.requirement, redact)
    this.#judges = runJudges(apps.kind === 'config' ? apps.config.evaluation : undefined, this.#rootDir, redact)
    // A check's fingerprint is public, so one that holds a value the run has read is refused rather than hashed.
    const requirementProblem = this.#requirements.shapeProblem ?? this.#requirements.contentProblem(this.#hostChecks, this.#evaluations.recorded(), this.#judges, (text) => redact(text) !== text)
    const appNames = apps.kind === 'config' ? [...apps.config.apps.keys()] : ['page']
    this.#hostProblems = [sessionOptionsProblem(options.sessions), preparationsProblem, requirementProblem, appBuildsProblem(options.appBuilds, appNames)]
    const keepProblem = keep === undefined ? undefined : keepOptionProblem(keep)
    if (keepProblem !== undefined) this.#hostProblems.push(keepProblem)
    const retriesIssue = options.retries === undefined ? undefined : retriesProblem(options.retries)
    if (retriesIssue !== undefined) this.#hostProblems.push(failure('usage', `retries: ${retriesIssue}.`))
    for (const message of shardProblems) this.#hostProblems.push(failure('usage', message))
    const environment = options.testEnvironment === undefined ? {} : { environment: options.testEnvironment }
    const secretNames = apps.kind === 'config' ? [...apps.secrets.keys()] : []
    this.#keeper = keep === undefined || keepProblem !== undefined ? undefined : new PageKeeper({ when: keep, redactor: this.#redactor, store, secrets: secretNames, hiddenVariables: this.#hiddenVariables, ...environment, ...this.#testIdAttribute() })
    // A run that keeps a page keeps the first failure's, so it runs no retry, whatever the config says.
    this.#retries = keep === undefined ? (options.retries ?? (apps.kind === 'config' ? apps.config.retries : undefined) ?? 0) : 0
    // The host's block replaces the config's; one that cannot be read refuses the run before it loads anything.
    const diagnostics = resolveDiagnostics(options.diagnostics, apps.kind === 'config' ? apps.config.diagnostics : undefined)
    this.#diagnostics = diagnostics.ok ? diagnostics.policy : defaultDiagnosticsPolicy
    if (!diagnostics.ok) this.#hostProblems.push(diagnostics.failure)
    // Recording is off unless asked. Secret entry still needs the pixel policy for screenshot checks, even when no
    // app records or states pixel rules, and so does an inbox, whose code is typed as a secret is (C-162). A run that
    // records nothing starts no media process and writes no evidence status.
    const pixels = apps.kind === 'config' ? (apps.config.pixels ?? new Map<string, AppPixelRules>()) : new Map<string, AppPixelRules>()
    const recording = resolveRecording(options.recording, apps.kind === 'config' ? apps.config.recording : undefined, appNames, pixels)
    if (!recording.ok) this.#hostProblems.push(recording.failure)
    this.#pixels = pixels
    this.#recording = recording.ok ? recording.settings : defaultRecordingSettings
    this.#recordsApps = appNames.some((app) => recordsApp(this.#recording, app, pixels))
    this.#clockUs = microsecondsSince(this.#start)
    const inboxes = apps.kind === 'config' ? (apps.config.inboxes?.size ?? 0) : 0
    this.#policy = this.#recordsApps || pixels.size > 0 || declared.size > 0 || inboxes > 0 ? new PixelCapturePolicy({ rules: (app) => pixels.get(this.#popupRoots.get(app) ?? app) ?? defaultAppPixelRules, clock: this.#clockUs, record: (record) => this.#policyRecord(record) }) : undefined
    // A web page records in Retest's own process over Playwright's ffmpeg; a phone's or a Mac app's screen records in
    // retest-media. Either starts only when a session of its kind is recorded, and the first to start sweeps.
    if (this.#recordsApps) {
      const sweep = new LeftoverSweep()
      const recorder = (discover: DiscoverMedia, start: StartMedia): RunMedia => new RunMedia({
        location: startMedia !== undefined && discoverMedia === undefined && options.media !== undefined ? options.media : signal => (discoverMedia ?? discover)(options.media, process.env, timeouts.setup, signal),
        start: startMedia ?? start,
        env: withoutVariables(process.env, this.#hiddenVariables),
        signal: options.signal,
        emit: (body) => void this.#events.emit(body),
        timeouts: { start: timeouts.setup, close: timeouts.cleanup, leftovers: timeouts.cleanup },
        runFolder: store.directory,
        sweep,
      })
      this.#media = { web: recorder(discoverPlaywrightMedia, startPlaywrightMedia), native: recorder(discoverMediaLocation, startMediaProcess) }
    }
  }

  /**
   * In a run that keeps a page, the page it kept once its result is written, or why it kept none. Asked once `run` has
   * answered.
   */
  handOver(): Promise<{ held: HeldPage } | { notHeld: string }> {
    // A run with no keeper here was asked to keep a page with a value it refused, which its result names.
    return this.#keeper?.handOver() ?? Promise.resolve({ notHeld: 'The run refused its keep option, so no page was kept.' })
  }

  async run(): Promise<RunResult> {
    const { signal } = this.#options
    const interrupt = (): void => this.#interrupt()
    signal.addEventListener('abort', interrupt, { once: true })
    try {
      this.#emitRunStarted()
      if (signal.aborted) this.#interrupt()
      const files = await this.#runFiles()
      await this.#release()
      return await this.#finish(files)
    } finally {
      signal.removeEventListener('abort', interrupt)
      await Promise.all([...this.#processes].map((process) => process.kill()))
      await this.#release()
    }
  }

  // Checks whose shape is wrong are left out: the run refuses them before it loads anything.
  #emitRunStarted(): void {
    const { apps, timeouts, commandLineTimeouts } = this.#options
    const recorded =
      apps.kind === 'config'
        ? { config: relativePosixPath(this.#rootDir, apps.config.file), ...recordedBaseUrls(apps.baseUrls) }
        : { ...(apps.baseUrl === undefined ? {} : { baseUrl: withoutCredentials(apps.baseUrl) }), ...(apps.browserPath === undefined ? {} : { browserPath: apps.browserPath }), ...(apps.browserName === undefined ? {} : { browser: apps.browserName }) }
    const evaluations = this.#evaluations.recorded()
    const checks = {
      ...(this.#hostChecks === undefined ? {} : { hostChecks: recordedHostChecks(this.#hostChecks) }),
      ...(evaluations === undefined ? {} : { hostEvaluations: evaluations }),
      ...this.#recordedHostOptions(),
    }
    this.#events.emit({
      type: 'run.started',
      retestVersion,
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      rootDir: this.#rootDir,
      files: this.#files,
      options: {
        ...recorded,
        timeouts,
        ...(commandLineTimeouts === undefined ? {} : { commandLineTimeouts }),
        workers: this.#workers,
        browsers: this.#browserCount,
        ...(this.#shard === undefined ? {} : { shard: this.#shard }),
        ...(this.#repeatEach === undefined ? {} : { repeatEach: this.#repeatEach }),
        ...(this.#options.playwright === true ? { playwright: true as const } : {}),
        reporter: this.#reporterNames,
        ...checks,
      },
    })
  }

  // What run.started records of the host's sessions, requirement, app builds and preparations, each only when given
  // with a shape the run accepts.
  #recordedHostOptions(): RecordedHostOptions {
    const [sessionsProblem, , requirementProblem, buildsProblem] = this.#hostProblems
    const { sessions, appBuilds } = this.#options
    const requirement = requirementProblem === undefined ? this.#requirements.recorded() : undefined
    // The host writes the owner and the builds, so they are redacted as any text a host writes is.
    const redact = (text: string): string => this.#redactor.redact(text)
    return {
      ...(sessions === undefined || sessionsProblem !== undefined
        ? {}
        : { sessions: { owner: redact(sessions.owner), perOwner: sessions.budget.limits.perOwner, host: sessions.budget.limits.host, waitMs: sessions.waitMs ?? this.#options.timeouts.setup } }),
      ...(requirement === undefined ? {} : { requirement }),
      ...(appBuilds === undefined || buildsProblem !== undefined ? {} : { appBuilds: Object.fromEntries(Object.entries(appBuilds).map(([app, build]) => [app, redact(build)])) }),
      ...(this.#preparations === undefined ? {} : { preparations: Object.keys(this.#preparations) }),
    }
  }

  // A run the command line or the caller set up wrongly loads nothing, and neither does one that matches no
  // test. Host checks that name no test the run will run, or an app a test does not use, start nothing.
  async #runFiles(): Promise<FileResult[]> {
    const { apps } = this.#options
    const configured = runConfig(apps)
    const selection = this.#options.selection ?? {}
    const problem = configured.ok ? selectionProblem(selection, this.#allFiles, configured.config) : configured.failure
    const secrets = apps.kind === 'config' ? secretValuesProblem(apps.secrets) : undefined
    for (const found of [problem, secrets, this.#hostChecksProblem, this.#evaluations.shapeProblem, ...this.#hostProblems]) if (found !== undefined) this.#failRun(found)
    if (!configured.ok) return this.#files.map((file) => this.#collectionFailed(file, this.#notLoaded()))
    const { wholePlan, wholeSchedule, plan, schedule } = await this.#plan(configured.config, selection)
    const planned: Planned = { config: configured.config, plan }
    if (this.#shard !== undefined) this.#shardState = { fingerprint: selectionFingerprint(wholePlan, wholeSchedule, { total: this.#shard.total, strict: this.#isStrict(), repeatEach: this.#repeatEach }), allowEmptyShare: wholeSchedule.visits.length > 0 }
    const collected = wholePlan.files.some((file) => file.ok && file.tests.length > 0)
    if (this.#stopReason === undefined && wholeSchedule.selected === 0 && collected) this.#failRun(emptySelectionFailure(selection, this.#narrowed))
    if (this.#stopReason === undefined && this.#shard !== undefined && wholeSchedule.visits.length === 0 && wholeSchedule.skipped.length > 0) this.#failRun(failure('usage', 'Every selected test is skipped, so no test ran.'))
    const keepProblem = this.#keeper?.scheduleProblem(schedule.visits)
    if (this.#stopReason === undefined && keepProblem !== undefined) this.#failRun(keepProblem)
    // A skipped test is part of the selection, so host checks may name it, but nothing starts for it.
    const wholeSkipped = wholeSchedule.skipped.map((attempt) => ({ file: attempt.test.file, attempts: [attempt] }))
    const checks = this.#stopReason === undefined ? this.#hostChecksScope(wholePlan, [...wholeSchedule.visits, ...wholeSkipped]) : undefined
    if (checks !== undefined) this.#failRun(checks)
    for (const attempt of schedule.skipped) this.#skip(attempt, planned)
    // An attempt that needs a target with no driver ends here, before any server starts or browser launches, and
    // takes no share of the browsers. Setups run first, so every state is saved before a test starts from it: each
    // target's setups one after another, and the targets side by side on the workers. Then the test visits run on the
    // workers, a file whose tests run on several targets in a process for each, each worker keeping to one of the
    // browsers its targets are spread over.
    const visits = this.#stopReason === undefined ? this.#refuseUndriven(schedule.visits, planned, selection) : schedule.visits
    const phases = phasesOf(visits)
    for (const [position, attempt] of phases.tests.flatMap((visit) => visit.attempts).entries()) this.#lockOrder.set(attemptKey(attempt), position)
    this.#spreadBrowsers(planned.config, phases)
    try {
      await runInWorkers(phases.setups, this.#workers, async (lane, worker) => {
        const setups: Phase = { visits: lane, overlap: false, taken: 0 }
        for (const visit of lane) await this.#runVisit(visit, planned, worker, setups)
      })
      const tests: Phase = { visits: phases.tests, overlap: this.#workers > 1, taken: 0 }
      await runInWorkers(phases.tests, this.#workers, (visit, worker) => this.#runVisit(visit, planned, worker, tests))
    } finally {
      await this.#settleBehind()
    }
    return planned.plan.files.map((file) => (file.ok ? this.#fileResult(file, planned.config.variants) : { file: file.file, collection: 'failed', failure: file.failure, tests: [] }))
  }

  // Each refused attempt is not run, with the refusal that names its target, and leaves the schedule. A setup the
  // selection did not choose was added for the attempts that start from its state, so one that no remaining attempt
  // needs leaves too, and nothing starts for it. A visit left with no attempt starts no process.
  #refuseUndriven(visits: readonly Visit[], planned: Planned, selection: Selection): Visit[] {
    let refused = false
    const runnable = visits.map(({ file, attempts }) => ({
      file,
      attempts: attempts.filter((attempt) => {
        const refusal =
          attemptRefusal(attempt.targets, planned.config.apps, { setup: attempt.test.registered.setup === true }) ??
          rawRefusal({ raw: attempt.test.registered.raw === true, strict: this.#isStrict(), targets: attempt.targets, apps: planned.config.apps })
        if (refusal === undefined) return true
        refused = true
        this.#record(file).tests.push(this.#notRun(this.#describe(attempt, planned), refusal))
        return false
      }),
    }))
    const needed = refused ? this.#setupsStillNeeded(runnable, planned, selection) : undefined
    const kept = runnable.map(({ file, attempts }) => ({
      file,
      attempts: attempts.filter((attempt) => attempt.test.registered.setup !== true || needed === undefined || needed.has(attemptKey(attempt))),
    }))
    return kept.filter((visit) => visit.attempts.length > 0)
  }

  // The setups the remaining attempts start from, a setup's own states included, and every setup the selection chose
  // for itself, by attempt key.
  #setupsStillNeeded(visits: readonly Visit[], planned: Planned, selection: Selection): Set<string> {
    const { plan, config } = planned
    const attempts = visits.flatMap((visit) => visit.attempts)
    const chosen = (attempt: Attempt): boolean => {
      const file = plan.files.find((each) => each.file === attempt.test.file)
      const selected = testSelected(attempt.test, selection) && variantSelected(attempt.test.testId, config.variants ? attempt.targets : undefined, selection)
      return file?.ok === true && file.borrowed !== true && selected
    }
    const needed = new Set<string>()
    const waiting = attempts.filter((attempt) => attempt.test.registered.setup !== true || chosen(attempt))
    for (let attempt = waiting.pop(); attempt !== undefined; attempt = waiting.pop()) {
      if (attempt.test.registered.setup === true) needed.add(attemptKey(attempt))
      for (const [app, state] of attempt.test.states) {
        const setup = plan.setups.get(state)
        const target = attempt.targets[app]
        if (setup === undefined || target === undefined) continue
        const key = attemptKey({ test: setup.test, targets: { [app]: target } })
        const scheduled = attempts.find((each) => attemptKey(each) === key)
        if (scheduled !== undefined && !needed.has(key)) waiting.push(scheduled)
      }
    }
    return needed
  }

  #failRun(problem: Failure): void {
    this.#runFailures.push(problem)
    this.#stopReason ??= problem
  }

  // A run that may not narrow fails before any test; one that may says so in its events and its result.
  #narrow(narrowed: Narrowed): void {
    const { forbidOnly } = this.#options
    if (forbidOnly !== undefined) {
      this.#failRun(onlyRefusal(narrowed, forbidOnly))
      return
    }
    this.#narrowed = narrowed
    this.#events.emit({ type: 'run.narrowed', ...narrowed })
  }

  // A target's browsers follow its load. The workers that will really run, no more than there are files, get a
  // browser each, or what the run asked for; a target that carries a share of the run's tests gets that share of them,
  // at least one, and never more than the files that use it. So a run of one target gives each worker its own browser,
  // and the targets of a matrix divide the workers' browsers by their share of the tests. Then the browsers the workers'
  // first visits ask for start launching, the setup lanes' first and the tests' first, while the files' processes
  // start. Only a run whose plan holds a test to run warms any, so a run with nothing to run launches none; a warmed
  // browser no test asks for after all, as when the run stops first, is closed with the others and never told.
  #spreadBrowsers(config: RunConfig, { setups, tests }: Phases): void {
    const workers = Math.min(this.#workers, tests.length)
    // Browsers are counted by files, so splitting a file into a visit for each target launches no more of them.
    const files = Math.min(workers, new Set(tests.map((visit) => visit.file)).size)
    if (files >= 2) this.#spreadOver(config, tests, files)
    if (this.#stopReason !== undefined) return
    this.#warmFirstVisits(config, setups.slice(0, this.#workers).flatMap((lane) => lane.slice(0, 1)))
    this.#warmFirstVisits(config, tests.slice(0, workers))
  }

  // Each worker takes the next visit as it starts, so the first visits go to the workers in order, and each target of a
  // visit warms the browser its worker will be given.
  #warmFirstVisits(config: RunConfig, first: readonly Visit[]): void {
    // A test with raw access gets a browser of its own as it starts, so it warms none of the shared ones.
    const asks = first.flatMap((visit, worker) => visit.attempts.filter((attempt) => attempt.test.registered.raw !== true).flatMap((attempt) => Object.entries(attempt.targets).map(([app, target]) => ({ app, target, worker }))))
    const warmed = new Set<string>()
    for (const ask of asks) {
      const id = JSON.stringify([ask.app, ask.target, ask.worker])
      const app = config.apps.get(ask.app)
      const target = app?.targets.get(ask.target)
      if (warmed.has(id) || app === undefined || target === undefined) continue
      warmed.add(id)
      this.#browsers.warm(app, target, this.#browserTurn(ask.app, ask.target, ask.worker))
    }
  }

  // A worker's place among the workers that warmed or asked for an app target. The pool keeps each place to one of the
  // target's browsers. A target can run on a few workers only, since each of a file's targets is a visit of its own.
  // Counted so, a target's workers use its first browsers, whichever workers they are.
  #browserTurn(app: string, target: string, worker: number): number {
    const id = JSON.stringify([app, target])
    const turns = this.#browserTurns.get(id) ?? new Map<number, number>()
    this.#browserTurns.set(id, turns)
    const turn = turns.get(worker) ?? turns.size
    turns.set(worker, turn)
    return turn
  }

  #spreadOver(config: RunConfig, tests: readonly Visit[], workers: number): void {
    const base = this.#options.browsers ?? defaultBrowsers(workers)
    const total = tests.reduce((count, visit) => count + visit.attempts.length, 0)
    const uses = new Map<string, { app: string; target: string; attempts: number; files: Set<string> }>()
    for (const visit of tests) {
      // A test with raw access uses no shared browser.
      for (const attempt of visit.attempts.filter((each) => each.test.registered.raw !== true)) {
        for (const [app, target] of Object.entries(attempt.targets)) {
          const id = JSON.stringify([app, target])
          const use = uses.get(id) ?? { app, target, attempts: 0, files: new Set<string>() }
          use.attempts += 1
          use.files.add(visit.file)
          uses.set(id, use)
        }
      }
    }
    for (const use of uses.values()) {
      const app = config.apps.get(use.app)
      const target = app?.targets.get(use.target)
      if (app === undefined || target === undefined) continue
      const share = Math.ceil((base * use.attempts) / total)
      this.#browsers.spread(app, target, Math.max(1, Math.min(share, workers, use.files.size)))
    }
  }

  #hostChecksScope(plan: Plan, visits: readonly Visit[]): Failure | undefined {
    const tests = [...new Map(visits.flatMap((visit) => visit.attempts).map(({ test }) => [test.testId, test])).values()]
    const unloaded = plan.files.flatMap((file) => (file.ok ? [] : [file.file]))
    const pageChecks = this.#hostChecks === undefined ? undefined : hostChecksScopeProblem(this.#hostChecks, tests, unloaded)
    const preparations = this.#preparations === undefined ? undefined : preparationsScopeProblem(this.#preparations, tests, unloaded)
    return pageChecks ?? this.#evaluations.scopeProblem(tests, unloaded) ?? preparations
  }

  async #plan(config: RunConfig, selection: Selection): Promise<{ wholePlan: Plan; wholeSchedule: Schedule; plan: Plan; schedule: Schedule }> {
    const collected = await this.#collectAll()
    const search = this.#options.apps.kind === 'config' ? await searchSetups({ rootDir: this.#rootDir, collected, collect: (file) => this.#look(file) }) : undefined
    const wholePlan = planTests(collected, config, search)
    const focus = focusOf(wholePlan)
    const activeFocus = focus !== undefined && this.#stopReason === undefined && this.#options.forbidOnly === undefined ? focus : undefined
    const wholeSchedule = scheduleRun(wholePlan, selection, config.variants, activeFocus, this.#repeatEach)
    const sliced = this.#shard === undefined ? { plan: wholePlan, schedule: wholeSchedule } : shardPlan(wholePlan, new Set(this.#files), selection, config.variants, activeFocus, this.#repeatEach)
    for (const file of sliced.plan.files) {
      if (file.ok) this.#events.emit({ type: 'collection.completed', file: file.file, tests: file.tests.map((test) => collectedTest(test, config)) })
      else this.#events.emit({ type: 'collection.failed', file: file.file, failure: file.failure })
    }
    if (focus !== undefined && this.#stopReason === undefined) this.#narrow(focus.narrowed)
    return { wholePlan, wholeSchedule, ...sliced }
  }

  // Files load up to `#collectionWorkers` at once, each in a process of its own. What each collected, and the output a
  // failed load kept, come back in the order the files were given, whichever load ends first.
  async #collectAll(): Promise<CollectedTests[]> {
    const loads = await mapInWorkers(this.#allFiles, this.#collectionWorkers, (file) => this.#collect(file))
    for (const { collected, held } of loads) if (held !== undefined && this.#files.includes(collected.file)) this.#writeHeld(collected.file, held)
    return loads.map(({ collected }) => collected)
  }

  // Loading a file to plan the run keeps its output only when the load fails: the load that runs its tests
  // produces the same output again, and a file whose load failed is not loaded again.
  async #collect(file: string): Promise<Collection> {
    if (this.#stopReason !== undefined) return { collected: { file, ok: false, failure: this.#notLoaded() } }
    if (!existsSync(resolve(this.#rootDir, file))) return { collected: { file, ok: false, failure: missingFileFailure(file) } }
    const logFile = childLogFile(file)
    const chunks: HeldOutput['chunks'] = []
    const collected = await this.#load(file, { onOutput: (stream, text) => chunks.push([stream, text]), logFile })
    if (collected.ok) return { collected }
    return { collected: { file, ok: false, failure: this.#interruption ?? collected.failure }, held: { logFile, chunks } }
  }

  #writeHeld(file: string, { logFile, chunks }: HeldOutput): void {
    const output = this.#outputFor(file, logFile)
    for (const [stream, text] of chunks) output.write(stream, text)
    output.end()
  }

  // A file looked through for setups is not part of the run, so nothing it prints is kept.
  async #look(file: string): Promise<CollectedTests> {
    if (this.#stopReason !== undefined) return { file, ok: false, failure: this.#notLoaded() }
    return this.#load(file, { onOutput: () => undefined })
  }

  async #load(file: string, { onOutput, logFile }: { onOutput: Output['write']; logFile?: string }): Promise<CollectedTests> {
    const child = this.#spawn(onOutput)
    try {
      const timeoutMs = this.#options.timeouts.collection
      const loaded = await loadTests(child, { file, rootDir: this.#rootDir, timeoutMs, ...(logFile === undefined ? {} : { logFile }) })
      await child.close(abortGraceMs)
      if (loaded.ok) return { file, ok: true, tests: loaded.tests }
      return { file, ok: false, failure: withAlso(loaded.failure, reportedErrors(file, child.errors)) }
    } finally {
      await this.#forget(child)
    }
  }

  // A visit takes the process started for it ahead, when there is one, and what that process printed meanwhile goes to
  // the file's log first. A visit the run no longer runs closes it, keeping nothing of it: its file never ran.
  async #runVisit(visit: Visit, planned: Planned, worker: number, phase: Phase): Promise<void> {
    const { file, attempts } = visit
    const record = this.#record(file)
    const ahead = this.#take(visit, phase)
    if (this.#stopReason !== undefined) {
      if (ahead !== undefined) this.#behind(this.#dismiss(ahead.child))
      const reason = this.#stopReason
      record.tests.push(...attempts.map((attempt) => this.#notRun(this.#describe(attempt, planned), reason)))
      return
    }
    const logFile = childLogFile(file)
    const output = this.#outputFor(file, logFile)
    const child = ahead?.child ?? this.#spawn(output.write)
    ahead?.output.passTo(output)
    const load = ahead?.load ?? FileLoad.begin(child, { file, rootDir: this.#rootDir, logFile })
    let ran: VisitRun
    try {
      ran = await this.#loadAndRun(child, load, visit, planned, { worker, startedAhead: ahead !== undefined, startAhead: () => this.#startAhead(phase) })
    } catch (error) {
      await this.#forget(child)
      output.end()
      throw error
    }
    const closing = this.#closeVisit(child, visit, ran, output)
    if (!phase.overlap) return closing
    // The worker goes on to its next file while this one's process closes; the file's results are complete once it has.
    this.#behind(closing.catch((error: unknown) => this.#events.reportFailure(failure('cleanup_failed', `Retest could not finish with the process for ${file}: ${errorMessage(error)}`))))
  }

  // The process is closed before the visit's results are final, so an error it reports after its last test, or
  // an ending no test explains before it said it had finished, fails the file. The event keeps that failure for a run
  // that stops before it finishes. A process with `afterAll` hooks due runs them as it closes, in a test's time, and
  // its last attempt's locks go once it has closed. The failure of a file with a process for each target names it.
  async #closeVisit(child: TestFileProcess, { file, target }: Visit, ran: VisitRun, output: Output): Promise<void> {
    const record = this.#record(file)
    try {
      const graceMs = child.afterAllDue.length > 0 ? this.#options.timeouts.test : abortGraceMs
      const closed = await child.close(graceMs)
      record.tests.push(...ran.tests)
      if (!ran.loaded) return
      const end = { file, closed, errors: child.errors, killed: child.killed, exitRecorded: ran.exitRecorded, graceMs, afterAllDue: child.afterAllDue }
      // An ending that fails nothing is still written down, beside whatever the process printed as it ended.
      const note = endedAfterFinishing(end)
      if (note !== undefined) output.write('stderr', `${note}\n`)
      const found = fileProcessFailure(end)
      if (found === undefined) return
      const problem = target === undefined ? found : { ...found, message: `On ${target}: ${found.message}` }
      this.#events.emit({ type: 'file.failed', file, failure: problem })
      record.failures.push(problem)
    } finally {
      await this.#forget(child)
      output.end()
    }
  }

  // The processes for the next visits, which with overlap load their files at once, two ahead; without, one is started
  // and waits. A process that cannot be started ahead is left to its visit, which starts it in its turn and says why it
  // could not.
  #startAhead(phase: Phase): void {
    if (this.#stopReason !== undefined) return
    const count = phase.overlap ? filesAhead : 1
    for (const visit of phase.visits.slice(phase.taken, phase.taken + count)) {
      if (this.#ahead.has(visit)) continue
      const output = heldBack()
      let child: TestFileProcess
      try {
        child = this.#spawn(output.write)
      } catch {
        return
      }
      const ahead: Ahead = { child, output }
      if (phase.overlap) ahead.load = FileLoad.begin(child, { file: visit.file, rootDir: this.#rootDir, logFile: childLogFile(visit.file) })
      this.#ahead.set(visit, ahead)
    }
  }

  // Workers take visits in order, so the visits after the last one taken are the next to run.
  #take(visit: Visit, phase: Phase): Ahead | undefined {
    phase.taken = Math.max(phase.taken, phase.visits.indexOf(visit) + 1)
    const ahead = this.#ahead.get(visit)
    this.#ahead.delete(visit)
    return ahead
  }

  // A process that will run nothing is asked to close, and killed if it does not.
  async #dismiss(child: TestFileProcess): Promise<void> {
    await child.close(abortGraceMs)
    await this.#forget(child)
  }

  #behind(work: Promise<void>): void {
    this.#closing.push(work)
  }

  // Every process still closing behind a worker has closed, and any started for a visit that never took it is closed
  // too, before the run's results are read.
  async #settleBehind(): Promise<void> {
    for (const { child } of this.#ahead.values()) this.#behind(this.#dismiss(child))
    this.#ahead.clear()
    await Promise.all(this.#closing)
  }

  // A visit whose process was started ahead starts the next ones once its file has loaded. One whose process started in
  // its turn, as the first visits of a phase do, starts them once its first test is over, so they never slow the loads,
  // browser launches and first tests a run begins with: started as soon as the first file loaded, they made a run's
  // first test start 40 ms later on four workers (15 November 2026).
  async #loadAndRun(child: TestFileProcess, load: FileLoad, { file, attempts }: Visit, planned: Planned, place: { worker: number; startedAhead: boolean; startAhead: () => void }): Promise<VisitRun> {
    const { worker } = place
    let startAhead: (() => void) | undefined = place.startAhead
    const startOnce = (): void => {
      startAhead?.()
      startAhead = undefined
    }
    const { loaded, errors } = await load.within(this.#options.timeouts.collection)
    if (place.startedAhead || !loaded.ok) startOnce()
    if (!loaded.ok) {
      const reason = this.#interruption ?? withAlso(loaded.failure, reportedErrors(file, errors))
      return { loaded: false, tests: attempts.map((attempt) => this.#notRun(this.#describe(attempt, planned), reason)), exitRecorded: false }
    }
    const declared = new Set(loaded.tests.map((test) => testId(file, testTitle(test.name, (test.describes ?? []).map((block) => block.name)))))
    const tests: TestResult[] = []
    let laterTests: Failure | undefined
    // An attempt's bundle is what the process loaded with the file, and what that attempt itself loaded first: a module an
    // earlier test imported is that test's, so a test's bundle is the same whichever tests ran before it.
    const hashes = new Map<string, string>()
    let known: readonly string[] = loaded.modules ?? []
    for (const attempt of attempts) {
      const described = this.#describe(attempt, planned)
      const modules: AttemptModules = { collected: loaded.modules, known, hashes }
      const outcome: TestOutcome = declared.has(described.testId)
        ? await this.#runRetried(child, attempt, described, planned, { notRunReason: laterTests, worker, modules })
        : { result: this.#notRun(described, failure('collection_failed', 'Not run: its file no longer declared it when it loaded again to run it.')) }
      tests.push(outcome.result)
      laterTests ??= outcome.laterTests
      known = outcome.paths ?? known
      startOnce()
    }
    return { loaded: true, tests, exitRecorded: laterTests !== undefined }
  }

  // A test that failed or ended in an error runs again in the same process, up to the run's retries, while the process
  // lives and the run goes on. Its result stays its first attempt's, failure included (R5). It is unsteady only when a
  // retry passed with no warning: a retry that passed with one proves nothing, so the next retry runs. A server of the
  // test's apps that is gone stays gone, so no retry runs against it and the attempt that lost it stands (R4). A block's
  // `beforeAll` runs once in the process, so a test that failed by its failure fails again on any retry, and is not retried.
  async #runRetried(child: TestFileProcess, attempt: Attempt, described: Described, planned: Planned, place: { notRunReason: Failure | undefined; worker: number; modules: AttemptModules }): Promise<TestOutcome> {
    const first = await this.#runAttempt(child, described, planned, place)
    let last = first
    let attempts = 1
    while (retryable(last.result) && attempts <= this.#retries) {
      const noRetry = last.laterTests !== undefined || child.exit !== undefined || this.#stopReason !== undefined || last.blockFailed !== undefined
      if (noRetry || (await this.#servers.lost(described.test.apps)) !== undefined) break
      const modules = { ...place.modules, known: last.paths ?? place.modules.known }
      last = await this.#runAttempt(child, { ...this.#describe(attempt, planned), retry: attempts }, planned, { ...place, modules })
      attempts += 1
    }
    if (attempts === 1) return first
    const status = last.result.status === 'unsteady' && last.result.warning === undefined ? 'unsteady' : first.result.status
    // A setup that ends failed keeps its state from its dependents, whatever a retry saved.
    return { ...last, result: this.#settled(described, { ...first.result, status, attempts }) }
  }

  // An attempt acquires everything it needs before anything is launched for it, in the acquisition order of
  // resources.ts: its locks, then the desktop, devices and data folders, then its sessions. Then its apps' servers and
  // browsers are made ready, an Electron app launched for it alone among them, and it runs. An Electron app launched for
  // it is quit before its result is written, and what it holds is given back in reverse order once it is really free.
  async #runAttempt(child: TestFileProcess, described: Described, planned: Planned, place: { notRunReason: Failure | undefined; worker: number; modules: AttemptModules }): Promise<TestOutcome> {
    this.#freeLocks(child)
    const skip = this.#stopReason ?? place.notRunReason ?? this.#missingState(described, planned.plan)
    if (skip !== undefined) return { result: this.#notRun(described, skip) }
    if (child.exit !== undefined) return { result: this.#notRun(described, endedBeforeTest(child.exit)) }
    const held = await this.#acquire(described, planned.config)
    if (!held.ok) return { result: this.#notRun(described, held.failure) }
    const launched = new Map<string, ReadyTarget>()
    let leftOpen: readonly OwnedBrowser[] = []
    try {
      const ready = await this.#prepare(described, planned.config, place.worker, launched, held.lease)
      if (!ready.ok) {
        const quitFailures = await this.#quitLaunches(planned.config, described, launched, [])
        return { result: this.#notRun(described, this.#stopReason ?? ready.failure, quitFailures) }
      }
      const outcome = await this.#runHolding(child, described, planned, ready.value, place.modules)
      leftOpen = outcome.leftOpen ?? []
      return outcome
    } finally {
      this.#letGo(described, held.lease, launched, leftOpen, this.#holdLocks(child))
    }
  }

  // The attempt's needs, from its apps and locks, acquired stage by stage within their bounds, each stage's event
  // written as it is granted. The wait counts against no budget of the test. One that cannot have everything does not
  // run, holding nothing.
  async #acquire(described: Described, config: RunConfig): Promise<{ ok: true; lease: ResourceLease } | { ok: false; failure: Failure }> {
    const { testId: holder, attemptId } = described
    const { sessions, timeouts } = this.#options
    const needs = this.#needs(described, config)
    if (!needs.ok) return needs
    const position = this.#lockOrder.get(attemptKey(described)) ?? Number.MAX_SAFE_INTEGER
    const draw = sessions === undefined ? undefined : { budget: sessions.budget, owner: sessions.owner, waitMs: sessions.waitMs ?? timeouts.setup }
    const grant = await acquireResources(
      {
        attemptId,
        holder,
        scope: this.#runId,
        position,
        needs: needs.value,
        locks: this.#locks,
        resources: hostResources,
        sessions: draw,
        pastLeaseMs: timeouts.setup,
        releaseWithinMs: timeouts.cleanup,
        variant: described.variant,
        onAcquired: (stage) => this.#recordStage(described, stage),
      },
      this.#stopped.promise,
    )
    if (!grant.ok) return { ok: false, failure: grant.stopped ? (this.#stopReason ?? grant.failure) : grant.failure }
    const { lease } = grant
    // A lease that holds nothing has nothing to finish when the run ends, so the run does not keep it.
    if (!lease.empty) this.#leases.add(lease)
    // A run stopped as the grant came gives everything back at once: nothing was launched or opened that could still be
    // in use, and its sessions were never recorded as reserved.
    if (this.#stopReason !== undefined) {
      void lease.release({
        whenFree: () => undefined,
        giveBackSessions: (granted) => {
          granted.release()
          return true
        },
        ending: true,
      })
      return { ok: false, failure: this.#stopReason }
    }
    if (!lease.empty) this.#recordLease(described, lease)
    return { ok: true, lease }
  }

  // The attempt's needs. Reading a data folder's real path and its volume's case rule can fail, and then the attempt does
  // not run: two names for one folder could otherwise hold two leases.
  #needs({ test, targets }: Described, config: RunConfig): Opened<ResourceNeed[]> {
    try {
      return { ok: true, value: resourceNeeds({ apps: test.apps, targets, config: config.apps, locks: test.registered.locks ?? [], owner: this.#options.sessions?.owner }) }
    } catch (error) {
      return { ok: false, failure: failure('setup_failed', `Not run: Retest could not read where a data folder of the test is, or whether its disk ignores case: ${errorMessage(error)}`) }
    }
  }

  // Each stage of an acquisition as it is granted: the locks as Phase 1 recorded them, the desktop, devices and data
  // folders, and the sessions, which a run stopped meanwhile never records.
  #recordStage(described: Described, stage: AcquiredStage): void {
    const { testId, attemptId, test } = described
    const redact = (text: string): string => this.#redactor.redact(text)
    if (stage.kind === 'locks') {
      const heldBy = stage.heldBy.length === 0 ? {} : { heldBy: [...stage.heldBy] }
      this.#emitFor(described, { type: 'lock.acquired', testId, attemptId, locks: [...(test.registered.locks ?? [])], waitedMs: stage.waitedMs, ...heldBy })
      return
    }
    if (stage.kind === 'resources') {
      const resources = stage.needs.map((need) => recordedPart({ ...leasePart(need), name: redact(need.name) }))
      const holders = { ...(stage.heldBy.length === 0 ? {} : { heldBy: [...stage.heldBy] }), ...(stage.heldElsewhere === 0 ? {} : { heldElsewhere: stage.heldElsewhere }) }
      this.#emitFor(described, { type: 'resource.acquired', testId, attemptId, resources, waitedMs: stage.waitedMs, ...holders })
      return
    }
    const { sessions } = this.#options
    if (sessions === undefined || this.#stopReason !== undefined) return
    const { perOwner, host } = sessions.budget.limits
    const { waitedMs, active } = stage.lease
    this.#emitFor(described, { type: 'session.reserved', testId, attemptId, owner: redact(sessions.owner), sessions: test.apps.length, waitedMs, active: { ...active }, limits: { perOwner, host } })
  }

  // The whole lease once everything is held, and its expiry when a part it covers does not come free in time.
  #recordLease(described: Described, lease: ResourceLease): void {
    const redact = (text: string): string => this.#redactor.redact(text)
    const record = lease.record(redact)
    const { testId, attemptId } = described
    this.#emitFor(described, { type: 'lease.taken', testId, attemptId, lease: record })
    lease.onExpired((expiry) => {
      const parts = (needs: readonly ResourceNeed[]): LeasePart[] => needs.map((need) => recordedPart({ ...leasePart(need), name: redact(need.name) }))
      this.#emitFor(described, { type: 'lease.expired', testId, attemptId, lease: record, held: parts(expiry.held), released: parts(expiry.released) })
    })
  }

  // An Electron app launched for this attempt alone quits when its page closes. One whose page never opened, because a
  // later app was not ready or its window never came, is quit here. Each must be gone within the cleanup budget, or
  // the attempt records a cleanup failure beside its outcome, which never softens a failure it already has. An app whose
  // page could not be closed already has its failure. A stopped run quits every app as it ends.
  async #quitLaunches(config: RunConfig, { targets }: Described, launched: ReadonlyMap<string, ReadyTarget>, leftOpen: readonly OwnedBrowser[]): Promise<Failure[]> {
    const { cleanup } = this.#options.timeouts
    const failures: Failure[] = []
    for (const [app, { browser }] of launched) {
      const resource = sessionResource(targetOf(config, app, targets[app]))
      if (browser instanceof NativeBrowserAdapter) {
        const problem = await this.#native.closeApp(browser, cleanup)
        if (problem !== undefined) failures.push(failure('cleanup_failed', `Closing the native app ${app}: ${problem}`))
        continue
      }
      // A browser launched for a test with raw access alone ends with it, as an Electron app does.
      if (isShareable(browser)) {
        const closed = await bounded(this.#browsers.closeOwn(browser), timerMs(cleanup + closeGraceMs + abortGraceMs))
        if (closed.status !== 'done') failures.push(failure('cleanup_failed', `Closing the browser launched for this test alone ${closed.status === 'failed' ? `failed: ${errorMessage(closed.error)}` : `did not finish within the ${cleanup} ms cleanup budget.`}`))
        continue
      }
      if (resource !== 'app-launch' && resource !== 'data-folder') continue
      if (!isElectronRuntime(browser) || leftOpen.includes(browser)) continue
      const quitting = browser.closeRequested ? browser.gone : browser.close(cleanup).then(() => browser.gone)
      const quit = await bounded(quitting, timerMs(cleanup + abortGraceMs))
      if (quit.status === 'done') continue
      const detail = quit.status === 'failed' ? `failed: ${errorMessage(quit.error)}` : `did not finish within the ${cleanup} ms cleanup budget.`
      failures.push(failure('cleanup_failed', `Quitting the Electron app ${app} ${detail}`))
    }
    return failures
  }

  // Gives the lease back, in reverse order, in the background: the next attempt need not wait for it, and the run waits
  // for every release before it ends. A release that fails is the run's own problem, said as one, never a rejection
  // nothing hears.
  #letGo(described: Described, lease: ResourceLease, launched: ReadonlyMap<string, ReadyTarget>, leftOpen: readonly OwnedBrowser[], locksUntil: Promise<void> | undefined): void {
    if (lease.empty) return
    const apps = this.#heldApps(described, launched)
    const releasing = lease
      .release({
        whenFree: (need) => partFree(need, apps),
        giveBackSessions: (sessions) => this.#releaseSessions(described, sessions, described.test.apps.length, leftOpen),
        ending: this.#interruption !== undefined,
        locksUntil,
      })
      .catch((error: unknown) => this.#events.reportFailure(failure('cleanup_failed', `Retest could not give back what ${described.testId} held: ${errorMessage(error)}`)))
    this.#letting.add(releasing)
    void releasing.finally(() => this.#letting.delete(releasing))
  }

  // An attempt that leaves `afterAll` hooks due keeps its locks while they may run: until the next attempt in its
  // process starts, or the process has closed. Its sessions and other parts go as usual, as those hooks take no page.
  #holdLocks(child: TestFileProcess): Promise<void> | undefined {
    if (child.afterAllDue.length === 0) return undefined
    const held = Promise.withResolvers<void>()
    this.#lockHolds.set(child, held.resolve)
    return held.promise
  }

  #freeLocks(child: TestFileProcess): void {
    this.#lockHolds.get(child)?.()
    this.#lockHolds.delete(child)
  }

  // What each of the attempt's apps says about when it is free. An Electron app on a named data folder answers with the
  // pool's own chain for that folder, which settles once every app the pool launched there, or gave up launching and
  // that may still have come up, is gone. An app launched for this attempt alone answers once its processes are gone.
  // A browser target holds no desktop, device or data folder. A native session, once the runner drives one, says so here.
  #heldApps({ targets, attemptId }: Described, launched: ReadonlyMap<string, ReadyTarget>): Map<string, HeldApp> {
    const apps = new Map<string, HeldApp>()
    for (const [app, target] of Object.entries(targets)) {
      const loaded = this.#options.apps.kind === 'config' ? this.#options.apps.config.apps.get(app)?.targets.get(target) : undefined
      const folder = loaded !== undefined && 'browser' in loaded && loaded.browser === 'electron' ? loaded.userDataDir : undefined
      const browser = launched.get(app)?.browser
      const native = this.#native.heldApp(attemptId, app)
      if (native !== undefined) apps.set(app, native)
      else if (folder !== undefined) apps.set(app, { whenFree: () => this.#browsers.folderSettled(folder) })
      else if (browser !== undefined && isElectronRuntime(browser)) apps.set(app, { whenFree: () => browser.gone })
      else if (browser !== undefined && isShareable(browser) && browser.gone !== undefined) {
        const gone = browser.gone
        apps.set(app, { whenFree: () => gone })
      }
    }
    return apps
  }

  // Sessions come back once the attempt's contexts are closed. Contexts it could not close still count until their
  // browsers close, or the run ends, and the event says which it was. A browser or native app whose close fails never
  // says it is free, so only the run's end gives such sessions back.
  // Says whether the sessions came back now.
  #releaseSessions(described: Described, lease: SessionLease, count: number, leftOpen: readonly OwnedBrowser[]): boolean {
    // A held page keeps its test's sessions until it is released, after the run.
    if (this.#keeper?.keepsSessions(described.attemptId, lease) === true) return false
    const owner = this.#redactor.redact(this.#options.sessions?.owner ?? '')
    let released = false
    // The event is written before the sessions go, so no attempt they go to can be recorded as reserving them first.
    const release = (after: 'contexts_closed' | 'browser_closed' | 'run_ended'): void => {
      if (released) return
      released = true
      this.#emitFor(described, { type: 'session.released', testId: described.testId, attemptId: described.attemptId, owner, sessions: count, after })
      lease.release()
    }
    const open = [...new Set(leftOpen)]
    if (open.length === 0) {
      release('contexts_closed')
      return true
    }
    const finish = (after: 'browser_closed' | 'run_ended'): void => {
      this.#heldSessions.delete(finish)
      release(after)
    }
    this.#heldSessions.add(finish)
    const free = open.map((browser) => browser instanceof NativeBrowserAdapter
      ? this.#native.heldApp(described.attemptId, browser.owner.app)?.whenFree?.() ?? new Promise<void>(() => undefined)
      : this.#browsers.whenFree(browser))
    void Promise.all(free).then(() => finish('browser_closed'), () => undefined)
    return false
  }

  // The parent records what the attempt runs before anything acts on an app, then the host prepares its state. A
  // preparation that does not succeed keeps the body from running. The host's cleanup runs once the attempt is over,
  // however it ended, and a cleanup that fails is kept beside the attempt's failure.
  async #runHolding(child: TestFileProcess, described: Described, planned: Planned, prepared: ReadonlyMap<string, ReadyTarget>, modules: AttemptModules): Promise<TestOutcome> {
    const startedAt = monotonicClock()
    const { test } = described
    const execution = this.#executionRecord(described, planned, prepared, hashModules(this.#rootDir, modules.collected, modules.hashes))
    const shown = { name: test.registered.name, file: test.file, location: test.registered.location, ...describePath(test), ...setupMark(test) }
    // A host's preparation can send mail the test then reads, so the attempt's inboxes count from here.
    this.#attemptStarts.set(described.attemptId, Date.now())
    const retry = described.retry === undefined ? {} : { retry: described.retry }
    this.#emitFor(described, { type: 'test.started', testId: described.testId, attemptId: described.attemptId, ...shown, execution, ...retry })
    const finished: Finished = { ...described, startedAt, failure: undefined, assertionCount: 0, evidence: [], cleanupFailures: [], execution }
    const { variant } = described
    const owner = this.#options.sessions?.owner
    const preparing = await prepareAttempt({
      preparations: described.hostPreparations,
      scope: { testId: described.testId, attemptId: described.attemptId, file: test.file, ...(variant === undefined ? {} : { variant }), ...(owner === undefined ? {} : { owner }) },
      timeouts: this.#options.timeouts,
      stopped: this.#stopped.promise,
      interruption: () => this.#interruption,
      emit: (body) => this.#emitFor(described, body),
      redact: (text) => this.#redactor.redact(text),
    })
    const ran: Ran =
      preparing.failure === undefined
        ? await this.#runPrepared(child, described, planned, prepared, finished)
        : { kind: 'finished', finished: { ...finished, failure: preparing.failure, seen: [preparing.failure] } }
    // An app launched for the attempt is gone before the host cleans its state up, so it cannot touch that state again.
    this.#attemptStarts.delete(described.attemptId)
    const quitFailures = await this.#quitLaunches(planned.config, described, prepared, ran.leftOpen ?? [])
    const cleaned = await preparing.cleanUp(ran.kind === 'not_run' || ran.finished.failure !== undefined)
    const records = { execution, preparations: preparing.records, cleanups: cleaned.records }
    const leftOpen = ran.leftOpen === undefined ? {} : { leftOpen: ran.leftOpen }
    const recorded = ran.kind === 'not_run' && ran.recordings !== undefined ? { recordings: ran.recordings } : {}
    if (ran.kind === 'not_run') return { result: this.#notRun(described, ran.reason, [...ran.cleanupFailures, ...quitFailures, ...cleaned.failures], { ...records, ...recorded }), ...leftOpen }
    const grown = this.#finalBundle(modules, ran.paths, execution)
    const ended = ran.laterTests === undefined ? {} : { processEnded: true as const }
    const result = this.#finishTest({ ...ran.finished, ...records, ...grown, ...ended, cleanupFailures: [...ran.finished.cleanupFailures, ...quitFailures, ...cleaned.failures] })
    const blockFailed = ran.blockFailed === undefined ? {} : { blockFailed: ran.blockFailed }
    return { result, ...(ran.laterTests === undefined ? {} : { laterTests: ran.laterTests }), ...(ran.paths === undefined ? {} : { paths: ran.paths }), ...blockFailed, ...leftOpen }
  }

  // The modules the attempt loaded for the first time join the bundle the file loaded with it; none, and the bundle it
  // started with stands.
  #finalBundle(modules: AttemptModules, paths: readonly string[] | undefined, execution: ExecutionRecord): { finalBundle?: BundleRecord } {
    if (paths === undefined) return {}
    const known = new Set(modules.known)
    const added = paths.filter((path) => !known.has(path))
    if (added.length === 0) return {}
    const bundle = bundleRecord(hashModules(this.#rootDir, [...(modules.collected ?? []), ...added], modules.hashes))
    return bundle === undefined || bundle.sha256 === execution.bundle?.sha256 ? {} : { finalBundle: bundle }
  }

  // Closes the attempt's browser contexts and says which stayed open. With session limits a stopped run still closes
  // them, within the cleanup budget, since other attempts wait for those sessions; without, a stopped run leaves them to
  // close with their browsers, as before.
  async #closePages(context: PagesContext, pages: readonly AppPage[]): Promise<ClosedPages> {
    if (this.#options.sessions === undefined) return { cleanupFailures: await disposePages(context, pages), leftOpen: [] }
    const cleanup = this.#options.timeouts.cleanup
    const cleanupFailures: Failure[] = []
    const leftOpen: OwnedBrowser[] = []
    for (const { page, browser } of pages) {
      if (!this.#connected(browser)) continue
      const disposed = await bounded(page.dispose(cleanup), timerMs(cleanup + abortGraceMs))
      if (disposed.status === 'done') continue
      leftOpen.push(browser)
      if (this.#interruption !== undefined) continue
      const detail = disposed.status === 'failed' ? `failed: ${errorMessage(disposed.error)}` : `took longer than ${cleanup} ms.`
      cleanupFailures.push(failure('cleanup_failed', `Closing the test's browser context ${detail}`))
    }
    return { cleanupFailures, leftOpen }
  }

  // The attempt once its state is prepared: its pages open, its body runs, the parent's checks follow, and the pages
  // close. It ends without a verdict of its own only when the file's process ended before the body could start.
  async #runPrepared(child: TestFileProcess, described: Described, planned: Planned, prepared: ReadonlyMap<string, ReadyTarget>, finished: Finished): Promise<Ran> {
    const context = this.#pagesContext(described)
    // A native app's capture starts as its page opens, before the app launches; a web page's once every page is open.
    const diagnostics = this.#attemptDiagnostics(described)
    const opened = await this.#openPages(context, described, prepared, planned.config, diagnostics)
    // A stopped run does not close the pages that opened before the one that failed, so their browsers hold the sessions.
    const halfOpen = this.#interruption === undefined ? [] : [...prepared.values()].map((target) => target.browser)
    if (!opened.ok) {
      const { summaries } = await diagnostics.finishNative(this.#interruption === undefined ? 'attempt_ended' : 'run_interrupted')
      return { kind: 'finished', finished: { ...finished, failure: opened.failure, seen: [opened.failure], diagnostics: this.#interruption === undefined ? summaries : this.#unstartedWebDiagnostics(described, prepared, summaries) }, leftOpen: halfOpen }
    }
    const interruption = this.#interruption
    if (interruption !== undefined) {
      const { summaries } = await diagnostics.finishNative('run_interrupted')
      const closed = await this.#closePages(context, opened.value)
      return { kind: 'finished', finished: { ...finished, failure: interruption, seen: [interruption], diagnostics: this.#unstartedWebDiagnostics(described, prepared, summaries) }, leftOpen: closed.leftOpen }
    }
    const pages = opened.value
    // Code the previous test left behind can end the process while the pages open.
    if (child.exit !== undefined) return this.#bodyNotRun(context, pages, child.exit, diagnostics)
    // Capture starts on every page before the body runs, so before any page navigates. A run stopped meanwhile waits for
    // no page, and the attempt ends as interrupted.
    await diagnostics.start(pages.filter((page) => !(page.browser instanceof NativeBrowserAdapter)), this.#options.timeouts.setup, this.#stopped.promise)
    // As for a stop that came while the pages opened: the pages are closed, and a context that stayed open keeps its sessions.
    if (this.#interruption !== undefined) {
      const stoppedBy = this.#interruption
      const { summaries } = await diagnostics.finishNative('run_interrupted')
      const closed = await this.#closePages(context, pages)
      return { kind: 'finished', finished: { ...finished, failure: stoppedBy, seen: [stoppedBy], diagnostics: this.#unstartedWebDiagnostics(described, prepared, summaries) }, leftOpen: closed.leftOpen }
    }
    // Each recorded session's recording begins once capture of diagnostics has, before the body's first action; every
    // way out below finishes them before the pages close, and a run that records nothing has no recorder.
    const recorder = this.#recorderFor(described)
    try {
      await recorder?.start(pages)
      return await this.#runRecorded(child, described, planned, finished, { context, pages, diagnostics, recorder })
    } finally {
      await recorder?.finish()
      this.#recorders.delete(described.attemptId)
      for (const { session } of pages) this.#policy?.pageLeft(recordIdentity(described, session.owner.app, session.sessionId), 'session_ended')
      // The policy records nothing more of an attempt whose pages are gone.
      this.#attempts.delete(described.attemptId)
    }
  }

  // The attempt once its pages are open and its recordings, if any, have begun: its body runs, the parent's checks
  // follow, its recordings finish, and the pages close.
  async #runRecorded(child: TestFileProcess, described: Described, planned: Planned, finished: Finished, opened: { context: PagesContext; pages: readonly AppPage[]; diagnostics: AttemptDiagnostics; recorder: AttemptRecorder | undefined }): Promise<Ran> {
    const { context, pages, diagnostics, recorder } = opened
    const evaluations = this.#evaluations.attempt({ context, pages, hostChecks: described.hostEvaluations, runSignal: this.#options.signal, diagnostics: Object.freeze({ snapshot: (app: string) => diagnostics.snapshot(app) }), ...(recorder === undefined ? {} : { recordings: recorder }) })
    // A run that records keeps a picture and the tree of each step of the pages it records, for a test that fails.
    const steps = recorder === undefined ? undefined : new AttemptSteps(context, pages, new Set(pages.flatMap(({ app }) => (recordsApp(this.#recording, app, this.#pixels) ? [app] : []))))
    const { report, running, popups } = await this.#runBody(child, pages, described, planned.config, evaluations, steps)
    let checked: CheckedPages | undefined
    try {
      if (report.endedBeforeStart !== undefined) return await this.#bodyNotRun(context, pages, report.endedBeforeStart, diagnostics, recorder)
      // The body passed only if its required AI checks passed too, by the parent's own records, whatever the test
      // file's process reported about them. Host checks read the pages as the body left them, so they come before the
      // screenshot and the saved state. The pages' navigations are still written while they run, since a check may
      // wait for a document to arrive. The host's AI checks follow, only when everything before them passed.
      const body = withEvaluationFailures({ reported: report.failure, recorded: await evaluations.failures(), observed: report.observed ?? [] })
      checked = body === undefined ? await runHostChecks(context, pages, described.hostChecks) : undefined
      if ((body ?? checked?.failure) === undefined) await evaluations.runHostChecks()
      else evaluations.skipHostChecks()
      if (checked !== undefined) await running.settleNavigations(this.#settleBudget())
    } finally {
      running.close()
    }
    // A word the test's process sent after its report was written fails the test as the report's own failures do (R6).
    const observed = [...(report.observed ?? []), ...running.sentAfterReport, ...(checked?.failure === undefined ? [] : [checked.failure])]
    // A page a test's page opened is neither recorded nor watched for diagnostics, and its records say so.
    for (const popup of popups.all()) {
      const root = this.#popupRoots.get(popup.app) ?? popup.app
      diagnostics.notCaptured(popup.app, popup.session, notCaptured)
      recorder?.notRecorded(popup, root, isElectronTarget(targetOf(planned.config, root, described.targets[root])) ? windowNotRecorded : popupNotRecorded)
    }
    // Capture ends once the body, its dispatched commands and the parent's checks are over, before the screenshot and
    // before any app is closed. A diagnostics policy's failure follows any failure the test already had, and never
    // replaces it.
    const diagnosed = await diagnostics.finishNative(this.#interruption === undefined ? 'attempt_ended' : 'run_interrupted')
    // Recordings end after the last check and before the screenshot, so their frames stop before anything is closed.
    const recordings = recorder === undefined ? {} : { recordings: await recorder.finish() }
    const ended = withDiagnosticsFailure(withEvaluationFailures({ reported: report.failure ?? checked?.failure, recorded: await evaluations.failures(), observed }), diagnosed.failure)
    // A server of the test's apps that is gone leaves the test unfinished (R4). It leads, and what failed stays under it.
    const lost = this.#interruption === undefined ? await this.#servers.lost(described.test.apps) : undefined
    const verdict = lost === undefined || ended === undefined ? (lost ?? ended) : { ...lost, details: { ...lost.details, also: [`${ended.class}: ${ended.message}`, ended.details?.['also']].filter((line) => typeof line === 'string').join('\n') } }
    // The popups still open are pictured and closed with the pages, each before the page that opened it.
    const evidence = verdict === undefined ? [] : await captureFailure(context, [...pages, ...popups.open()])
    const unsaved = verdict === undefined ? await this.#saveSetupState(context, described, pages) : undefined
    if (pageLost(verdict)) await this.#hearLoss(pages)
    const browserLost = pages.some((page) => !this.#connected(page.browser))
    // A run that keeps a page leaves the one it chose open; its sessions stay held with it (`#releaseSessions`).
    const kept = this.#keeper?.choose({
      attemptId: described.attemptId,
      setup: described.test.registered.setup === true,
      pages,
      failed: (verdict ?? unsaved) !== undefined,
      interrupted: this.#interruption !== undefined,
      connected: (browser) => this.#connected(browser),
      rootOf: (app) => this.#popupRoots.get(app) ?? app,
      notABrowser: notHeldOn,
      raw: described.test.registered.raw === true,
    })
    const { cleanupFailures, leftOpen } = await this.#closePages(context, [...popups.open(), ...pages].filter((page) => page !== kept))
    for (const { session } of popups.all()) this.#policy?.pageLeft(recordIdentity(described, session.owner.app, session.sessionId), 'session_ended')
    const problem = verdict ?? unsaved
    if (problem !== undefined || cleanupFailures.length > 0) this.#writeSteps(steps)
    const hostChecks = checked === undefined ? {} : { checked: checked.results }
    const crashed = report.crashed === true ? { crashed: true } : {}
    const seen = [...observed, ...(diagnosed.failure === undefined ? [] : [diagnosed.failure]), ...(unsaved === undefined ? [] : [unsaved])]
    const laterTests = laterTestsReason(described.test.registered.name, report)
    const evaluated = [...evaluations.records]
    // Whether a pass proved anything is decided from the parent's own records alone: the body's checks it wrote, its host
    // checks and its AI checks. A test that failed, or whose cleanup failed, gets no warning on top.
    const checks = { body: report.checks, hostChecks: checked?.results ?? [], evaluations: evaluated }
    const warning = problem === undefined && cleanupFailures.length === 0 ? attemptWarning(checks, described.test.registered.location) : undefined
    // The test's own AI checks the parent recorded count as assertions, as they did in the test's process.
    const assertionCount = report.assertionCount + evaluated.filter((record) => record.source === 'test' && countsAsAssertion(record.mode, record.verdict)).length
    return {
      kind: 'finished',
      finished: { ...finished, failure: problem, ...(warning === undefined ? {} : { warning }), assertionCount, evidence, cleanupFailures, ...hostChecks, evaluated, ...crashed, seen, browserLost, diagnostics: diagnosed.summaries, ...recordings, ...(running.rawUsed ? { rawAccess: true } : {}), ...(running.unguardedSteps === 0 ? {} : { unguardedSteps: running.unguardedSteps }), ...madeUpOf(running.madeUpDocuments, running.madeUpResponses) },
      ...(laterTests === undefined ? {} : { laterTests }),
      ...(report.modules === undefined ? {} : { paths: report.modules }),
      ...(report.blockFailed === undefined ? {} : { blockFailed: report.blockFailed }),
      leftOpen,
    }
  }

  // A failed attempt's steps are written once it has ended. Steps that could not be written leave the report with none,
  // which it says, and never change how the test ended.
  #writeSteps(steps: AttemptSteps | undefined): void {
    try {
      steps?.write()
    } catch {
      // The report reads no steps file, and says the test kept no steps.
    }
  }

  // The attempt's execution identity, from what is known before its first action: the bundle its file's process
  // loaded, the configuration of its targets, the runtime, its sessions and the browsers they run in, the session
  // owner, the app builds the host named, the requirement and the state each app starts from.
  #executionRecord(described: Described, planned: Planned, prepared: ReadonlyMap<string, ReadyTarget>, modules: readonly ModuleRecord[] | undefined): ExecutionRecord {
    const { test, targets, attemptId } = described
    const { apps, sessions, appBuilds, testEnvironment } = this.#options
    const timeouts = { ...this.#options.timeouts, ...(test.registered.timeout === undefined ? {} : { test: test.registered.timeout }) }
    const judges = described.hostEvaluations.flatMap((check) => judgeFor(this.#judges, check.judge) ?? [])
    const policy = recordedPolicy(this.#diagnostics)
    const settings = executionSettings({
      config: planned.config,
      evaluation: apps.kind === 'config' ? apps.config.evaluation : undefined,
      judges,
      headless: this.#options.headless,
      test,
      targets,
      timeouts,
      environment: testEnvironment,
      diagnostics: { capture: this.#diagnostics.capture, ...(policy === undefined ? {} : { policy }), limits: { ...this.#diagnostics.limits } },
      playwright: this.#options.playwright === true,
    })
    for (const [app, name] of Object.entries(targets)) {
      const target = planned.config.apps.get(app)?.targets.get(name)
      const recorded = settings.apps[app]
      if (target === undefined || recorded === undefined || !('platform' in target)) continue
      if ((target.arguments?.length ?? 0) > 0) recorded.args = { count: target.arguments?.length ?? 0, sha256: sha256Hex(canonicalJson(target.arguments)) }
      if (Object.keys(target.environment ?? {}).length > 0) recorded.environment = { count: Object.keys(target.environment ?? {}).length, sha256: sha256Hex(canonicalJson(target.environment)) }
    }
    const recordedSessions = [...prepared].map(([app, { runtime, browser }]) => {
      const resource = sessionResource(targetOf(planned.config, app, targets[app]))
      const notEnforced = unenforcedRuleParts(browser.capabilities)
      return {
        app,
        sessionId: formatSessionId(attemptId, app),
        engine: runtime.kind === 'web' ? runtime.engine : runtime.kind,
        product: browser.product,
        version: browser.version,
        resource,
        ...(runtime.kind === 'web' ? {} : { native: runtime.execution }),
        ...(notEnforced.length === 0 ? {} : { notEnforced }),
      }
    })
    const startingState = test.apps.map((app) => {
      const state = test.states.get(app)
      const native = prepared.get(app)?.browser
      if (native instanceof NativeBrowserAdapter) return { app, browserStorage: 'none' as const, native: native.startingState, backendData: declaredBackend(described.hostPreparations, app) }
      const storage = state === undefined ? { browserStorage: freshOrReused(planned.config, app, targets[app]) } : { browserStorage: 'saved' as const, state }
      return { app, ...storage, backendData: declaredBackend(described.hostPreparations, app) }
    })
    const builds = appBuilds === undefined || this.#hostProblems[3] !== undefined ? undefined : appBuilds
    const redact = (text: string): string => this.#redactor.redact(text)
    // The settings are redacted before they are hashed, and the whole record again before it is written.
    const record = executionRecord({
      configuration: configurationRecord(settings, redact),
      modules,
      secretReferences: secretDeclarations(planned.config.secrets),
      runtime: { retest: retestVersion, node: process.version, platform: `${process.platform}-${process.arch}` },
      sessions: recordedSessions,
      owner: sessions?.owner,
      appBuilds: builds,
      apps: test.apps,
      requirement: this.#requirements.forTest(described.hostChecks, described.hostEvaluations, this.#judges),
      startingState,
    })
    return redactedRecord(record, redact)
  }

  // Every app's server and browser, before the test starts; any that is not ready keeps the test from running. Each app
  // made ready goes into `launched` at once, so an Electron app launched for this attempt is quit even when a later app
  // is not ready.
  async #prepare(described: Described, config: RunConfig, worker: number, launched: Map<string, ReadyTarget>, lease: ResourceLease): Promise<Opened<Map<string, ReadyTarget>>> {
    const { test, targets, testId, attemptId } = described
    const ready = new Map<string, ReadyTarget>()
    for (const name of test.apps) {
      const app = config.apps.get(name)
      const targetName = targets[name]
      const target = targetName === undefined ? undefined : app?.targets.get(targetName)
      if (app === undefined || target === undefined) return { ok: false, failure: failure('test_error', `The config has no target ${JSON.stringify(targetName)} for ${name}.`) }
      const driver = targetDriver(name, target, { native: true })
      if (!driver.ok) return driver
      let browser: Opened<ReadyTarget>
      if (driver.driver === 'macos' || driver.driver === 'ios-simulator' || driver.driver === 'android') {
        // Only a native app's end, which can come once the attempt is over, needs the attempt found by its id.
        this.#nativeScopes.set(attemptId, described)
        const unready = await this.#servers.ensure(app)
        if (unready !== undefined) return { ok: false, failure: this.#interruption ?? unready }
        browser = await this.#native.ensure(name, driver.target, { runId: this.#runId, testId, attemptId, app: name }, lease)
      } else {
        // Both start inside this attempt's complete lease, preserving concurrent browser and server setup. A test with raw
        // access gets a browser launched for it alone, which ends with it.
        const browsing = test.registered.raw === true ? this.#browsers.ensureOwn(app, driver.target) : this.#browsers.ensure(app, driver.target, this.#browserTurn(name, driver.target.name, worker))
        const [unready, opened] = await Promise.all([this.#servers.ensure(app), browsing])
        browser = opened
        if (opened.ok) launched.set(name, opened.value)
        if (unready !== undefined) return { ok: false, failure: this.#interruption ?? unready }
      }
      if (!browser.ok) return browser
      ready.set(name, browser.value)
      launched.set(name, browser.value)
    }
    return { ok: true, value: ready }
  }

  async #openPages(context: PagesContext, described: Described, ready: ReadonlyMap<string, ReadyTarget>, config: RunConfig, diagnostics: AttemptDiagnostics): Promise<Opened<AppPage[]>> {
    const pages: AppPage[] = []
    for (const [app, { browser, runtime, emulation, proxy, context: loadedSettings }] of ready) {
      const state = this.#restoredState(described, app)
      if (state !== undefined && !state.ok) {
        await disposePages(context, pages)
        return state
      }
      const baseUrl = runtime.kind === 'web' ? config.apps.get(app)?.baseUrl : undefined
      const downloads = this.#downloadsOf(described, app, runtime)
      // The context's other settings, each secret read here for this page alone (R1).
      const settings = loadedSettings === undefined ? undefined : await this.#contextSettings(context, described, app, loadedSettings, config)
      if (settings !== undefined && !settings.ok) {
        await disposePages(context, pages)
        return settings
      }
      const options: NewPageOptions = {
        ...(baseUrl === undefined ? {} : { baseUrl }),
        ...(emulation === undefined ? {} : { emulation }),
        ...(state === undefined ? {} : { storageState: state.value.storage }),
        ...(proxy === undefined ? {} : { proxy }),
        ...(downloads === undefined ? {} : { downloads: downloads.folder }),
        ...(settings === undefined ? {} : { context: settings.value }),
      }
      const { testId: id, attemptId } = described
      const session = { sessionId: formatSessionId(attemptId, app), owner: { runId: this.#runId, testId: id, attemptId, app }, runtime }
      const unwatched = browser instanceof NativeBrowserAdapter ? await this.#watchNative(diagnostics, browser, session) : undefined
      if (unwatched !== undefined) {
        await disposePages(context, pages)
        return { ok: false, failure: unwatched }
      }
      const opened = await openPage(context, browser, options)
      if (!opened.ok) {
        await disposePages(context, pages)
        return opened
      }
      opened.value.identify?.(session)
      pages.push({ app, page: opened.value, browser, touch: runtime.kind === 'ios-simulator' || runtime.kind === 'android' || emulation?.touch === true, session })
      if (browser instanceof NativeBrowserAdapter) {
        const native = { sessionId: session.sessionId, app, target: targetsName(described.targets, app), product: browser.product, identity: browser.identity.execution }
        this.#nativeStarts.push(native)
        this.#emitFor(described, { type: 'native.started', testId: id, attemptId, session: app, ...native })
      }
      if (state !== undefined) this.#emitFor(described, { type: 'state.restored', testId: described.testId, attemptId: described.attemptId, ...state.value.named, sessionId: session.sessionId })
    }
    return { ok: true, value: pages }
  }

  // A target's context settings with each secret read within the setup budget, for the origin it goes to, which
  // the secret's own rule must allow as it must for a fill: the test's apps' base URLs and its secretOrigins.
  async #contextSettings(context: PagesContext, described: Described, app: string, loaded: LoadedContextSettings, config: RunConfig): Promise<Opened<ContextSettings>> {
    const stop = new AbortController()
    void context.stopped.then(() => stop.abort(context.interruption() ?? failure('interrupted', 'The run was stopped.')))
    const appOrigins = described.test.apps.flatMap((name) => originOf(config.apps.get(name)?.baseUrl) ?? [])
    const call = { timeoutMs: context.timeouts.setup, signal: stop.signal }
    const resolved = await contextSettingsFor(loaded, {
      app,
      target: described.targets[app] ?? app,
      baseUrl: config.apps.get(app)?.baseUrl,
      appOrigins,
      secret: (name, destination) => this.#secrets.settingValue(name, destination, call),
    })
    return resolved.ok ? { ok: true, value: resolved.settings } : resolved
  }

  #restoredState({ test, targets }: Described, app: string): Opened<Restored> | undefined {
    const state = test.states.get(app)
    const target = targets[app]
    if (state === undefined || target === undefined) return undefined
    try {
      return { ok: true, value: { storage: this.#store.readState(stateFile(state, target)), named: { state, app, target } } }
    } catch (error) {
      return { ok: false, failure: failure('setup_failed', `Retest could not read the saved state ${JSON.stringify(state)}: ${errorMessage(error)}`) }
    }
  }

  async #saveSetupState(context: PagesContext, { test, targets }: Described, pages: readonly AppPage[]): Promise<Failure | undefined> {
    const [page] = pages
    if (test.registered.setup !== true || page === undefined) return undefined
    const target = targets[page.app]
    return target === undefined ? undefined : saveState(context, page, test.registered.name, target)
  }

  // A setup's result decides its state for that target: its dependents do not run without it. A cleanup failure
  // alone comes after the state was saved.
  #settled({ test, targets }: Described, result: TestResult): TestResult {
    const [app] = test.apps
    const target = app === undefined ? undefined : targets[app]
    if (test.registered.setup !== true || target === undefined) return result
    const key = stateKey(test.registered.name, target)
    if (result.failure === undefined || result.status === 'unsteady') this.#states.set(key, { ok: true })
    else this.#states.set(key, { ok: false, failure: result.failure, target })
    return result
  }

  #missingState({ test, targets }: Described, plan: Plan): Failure | undefined {
    for (const [app, state] of test.states) {
      const target = targets[app]
      const outcome = target === undefined ? undefined : this.#states.get(stateKey(state, target))
      if (outcome?.ok === true) continue
      if (outcome !== undefined) {
        return { ...outcome.failure, message: `Not run: the setup ${JSON.stringify(state)} did not pass on ${outcome.target}. ${outcome.failure.message}` }
      }
      const setup = plan.setups.get(state)
      const where = setup === undefined ? 'no file in this run' : `${setup.test.file}, which could not be collected`
      return failure('setup_failed', `Not run: the setup ${JSON.stringify(state)} is in ${where}.`)
    }
    return undefined
  }

  // The body, settled: every command answered or reported as unknown. The test keeps hearing its pages' navigations
  // until the caller closes it, after the host checks.
  async #runBody(child: TestFileProcess, pages: readonly AppPage[], described: Described, config: RunConfig, evaluations: AttemptEvaluations, steps: AttemptSteps | undefined): Promise<{ report: BodyReport; running: RunningTest; popups: AttemptPopups }> {
    const { test, testId: id, attemptId, variant } = described
    const timeouts = { ...this.#options.timeouts, ...(test.registered.timeout === undefined ? {} : { test: test.registered.timeout }) }
    const appOrigins = test.apps.flatMap((app) => originOf(config.apps.get(app)?.baseUrl) ?? [])
    // An Electron app shows whatever origin it serves, so a fill on its window takes only the origins `secretOrigins` lists.
    // A window the app opened later, which page.popup() gave the test, is the app's as much as its first.
    const electron = new Set(test.apps.filter((app) => isElectronTarget(targetOf(config, app, described.targets[app]))))
    const fillSecret: RunningTestOptions['fillSecret'] = (command, context) => this.#secrets.resolve(command, { ...context, appOrigins, ...(this.#inElectron(electron, context.app) ? { target: 'electron' as const } : {}) })
    // A secret a request may not carry fails the step, as a refused fill does; a secret Retest cannot read stays a setup failure.
    // A popup's relative address goes to its opener app's base URL.
    const requestSecret: RunningTestOptions['requestSecret'] = async (app, name, command, call) => {
      const origin = URL.parse(command.url, config.apps.get(this.#popupRoots.get(app) ?? app)?.baseUrl)?.origin ?? command.url
      const value = await this.#secrets.settingValue(name, { origin, appOrigins, setting: describeCommand(command) }, call)
      return typeof value === 'string' || value.details?.['rule'] !== 'R1' ? value : { ...value, class: 'not_actionable' }
    }
    const inbox = this.#inboxAccess(described, appOrigins, electron)
    const popups = new AttemptPopups({ pages, runId: this.#runId, rooted: (popup, app) => this.#popupRoots.set(popup, app) })
    const files = new AttemptFiles({
      pages: new Map(pages.map((page) => [page.app, this.#filesPage(described, config, page)])),
      runFolder: this.#store.directory,
      testId: id,
      attemptId,
      redactor: this.#redactor,
      emit: (body) => this.#emitFor(described, body),
    })
    const screenshots = new AttemptScreenshots({
      baselines: this.#baselines,
      context: this.#pagesContext(described),
      // A popup is one of the test's pages once it opens, so a page's matchers reach it; it follows the rules of its root.
      app: (name) => {
        const found = pages.find((page) => page.app === name) ?? popups.all().find((page) => page.app === name)
        return found === undefined ? undefined : pictureApp(found.page, found.session.runtime, electron.has(this.#popupRoots.get(name) ?? name))
      },
      testFile: test.file,
    })
    this.#keeper?.prepare(attemptId, { timeouts, targets: described.targets, baseUrl: (app) => config.apps.get(app)?.baseUrl, ...(config.variants ? { fillSecret, requestSecret } : {}), ...(inbox === undefined ? {} : { inbox }) })
    const running = new RunningTest({
      process: child,
      pages: new Map(pages.map(({ app, page }) => [app, page])),
      testId: id,
      attemptId,
      ...(variant === undefined ? {} : { variant }),
      timeouts,
      emit: (body, origin, named) => {
        const sequence = this.#emitFor(described, body, origin)
        named?.(sequence)
      },
      ...(config.variants ? { fillSecret, requestSecret } : {}),
      redactor: this.#redactor,
      touch: new Set(pages.filter((page) => page.touch).map(({ app }) => app)),
      evaluations,
      popups,
      ...(inbox === undefined ? {} : { inbox }),
      files,
      ...(this.#options.playwright === true ? { playwright: true as const } : {}),
      ...(this.#policy === undefined ? {} : { secretEntry: (app: string, secret: string) => this.#secretEntry(described, [...pages, ...popups.open()], app, secret) }),
      screenshots,
      // Only a test that asked for raw access has a browser of its own to share, and is typed no secret.
      ...(test.registered.raw === true ? { raw: new AttemptRaw(new Map(pages.map(({ app, browser }) => [app, browser])), (text) => this.#redactor.redact(text)) } : {}),
      ...this.#testIdAttribute(),
      ...(steps === undefined ? {} : { stepPictures: (app: string, skipped: string | undefined) => steps.take(app, skipped) }),
    })
    // The test is known as running only while its body runs, as before: a browser lost while it settles is the
    // next test's problem, not this one's.
    const active = { running, browsers: pages.map(({ browser }) => browser) }
    this.#running.add(active)
    let report: BodyReport
    try {
      report = await running.run()
    } finally {
      this.#running.delete(active)
    }
    await running.settle(this.#settleBudget())
    return { report, running, popups }
  }

  // The attempt's reads of the config's inboxes, which bind a code and a link to the origins of the test's apps' base URLs
  // and the inbox's own, as a secret is bound. None in a run whose config declares no inbox.
  #inboxAccess(described: Described, appOrigins: readonly string[], electron: ReadonlySet<string>): InboxAccess | undefined {
    const { apps } = this.#options
    const inboxes = apps.kind === 'config' ? apps.config.inboxes : undefined
    if (inboxes === undefined) return undefined
    const attempt = new AttemptInbox({ inboxes, redactor: this.#redactor, startedAt: this.#attemptStarts.get(described.attemptId) ?? Date.now() })
    return {
      read: (request, options) => attempt.read(request, options),
      fillCode: (command, context) => attempt.resolveCode(command, { ...context, appOrigins, ...(this.#inElectron(electron, context.app) ? { target: 'electron' as const } : {}) }),
      openLink: (reference) => attempt.resolveLink(reference, { appOrigins }),
    }
  }

  // Whether a page of the test is a window of one of its Electron apps: one of the test's own, or a popup one of them opened.
  #inElectron(electron: ReadonlySet<string>, app: string): boolean {
    return electron.has(this.#popupRoots.get(app) ?? app)
  }

  // Every browser's page, an Electron app's window included, saves its downloads in its session's folder of the run. A
  // native app has none Retest keeps.
  #downloadsOf(described: Described, app: string, runtime: RuntimeIdentity): { folder: string; reference: string } | undefined {
    if (runtime.kind !== 'web') return undefined
    const reference = downloadsFolder({ testId: described.testId, attemptId: described.attemptId, app, sessionId: formatSessionId(described.attemptId, app) })
    return { folder: join(this.#store.directory, reference), reference }
  }

  // An app's page as the attempt's files see it, with where it runs, for a refusal that names it.
  #filesPage(described: Described, config: RunConfig, { app, page, session }: AppPage): FilesPage {
    const { runtime } = session
    const downloads = this.#downloadsOf(described, app, runtime)
    const electron = isElectronTarget(targetOf(config, app, described.targets[app]))
    const where =
      runtime.kind !== 'web' ? 'in a native app'
      : electron ? 'in an Electron app'
      : runtime.engine === 'firefox' ? 'on Firefox'
      : runtime.engine === 'webkit' ? 'on WebKit'
      : 'on this browser'
    return { capabilities: page.capabilities, files: page.files, where, sessionId: session.sessionId, ...(downloads === undefined ? {} : { downloads }), ...(electron ? { electron: true as const } : {}) }
  }

  // An interrupted run waits for nothing more.
  #settleBudget(): number {
    return this.#interruption === undefined ? this.#options.timeouts.cleanup : 0
  }

  // A body that never ran leaves only blank pages: they are released, and nothing is captured from them. A capture
  // that started is ended and written, though no result names it.
  async #bodyNotRun(context: PagesContext, pages: readonly AppPage[], exit: ProcessExit, diagnostics?: AttemptDiagnostics, recorder?: AttemptRecorder): Promise<Ran> {
    await diagnostics?.finishNative('attempt_ended')
    const recordings = recorder === undefined ? {} : { recordings: await recorder.finish() }
    const { cleanupFailures, leftOpen } = await this.#closePages(context, pages)
    return { kind: 'not_run', reason: endedBeforeTest(exit), cleanupFailures, leftOpen, ...recordings }
  }

  // A passed attempt that proved nothing keeps its status, carries no failure and says why in its own `warning`; its
  // ending is a pass too. A retry that passed is unsteady, never passed, in its event, its ending and its result, its
  // warning kept.
  #finishTest(finished: Finished): TestResult {
    const { failure: problem, cleanupFailures } = finished
    const status = testStatus(problem, cleanupFailures)
    const durationMs = elapsedMs(finished.startedAt)
    const warning = status === 'passed' ? finished.warning : undefined
    const shown = finished.retry !== undefined && status === 'passed' ? 'unsteady' : status
    // A test whose file's process ended runs no retry it had left, and its last attempt says so.
    const stopped = finished.processEnded === true && this.#stopReason === undefined && (finished.retry ?? 0) < this.#retries && retryable({ status: shown, failure: problem, cleanupFailures, warning })
    // A test that used raw access says so, and what it lost, on its result and its test.finished (D32, D127).
    const raw = finished.rawAccess === true ? { rawAccess: rawAccessStamp() } : {}
    const unguarded = {
      ...(finished.unguardedSteps === undefined ? {} : { unguardedSteps: finished.unguardedSteps }),
      ...(finished.madeUpResponses === undefined ? {} : { madeUpResponses: finished.madeUpResponses }),
      ...(finished.madeUpDocuments === undefined ? {} : { madeUpDocuments: finished.madeUpDocuments }),
    }
    const outcome = {
      ...(problem === undefined ? {} : { failure: problem }),
      ...(warning === undefined ? {} : { warning }),
      ...(cleanupFailures.length === 0 ? {} : { cleanupFailures }),
    }
    const { testId: id, attemptId, assertionCount } = finished
    const checks = hostCheckResults(finished.checked ?? notRunHostChecks(finished.hostChecks))
    const evaluated = evaluationResults(finished.evaluated ?? this.#notRunEvaluations(finished))
    const ending = attemptEnding({
      status: shown,
      failure: problem,
      cleanupFailures,
      hostChecks: checks.hostChecks,
      evaluations: evaluated.evaluations,
      seen: finished.seen,
      crashed: finished.crashed === true,
      browserLost: finished.browserLost === true,
      interruption: this.#interruption,
    })
    const { finalBundle } = finished
    const bundle = finalBundle === undefined ? {} : { bundle: finalBundle }
    const evidenceStatus = this.#evidenceOf(attemptId, finished.recordings)
    this.#emitFor(finished, { type: 'test.finished', testId: id, attemptId, status: shown, durationMs, assertionCount, ...outcome, ending, ...(stopped ? { retriesStopped: true } : {}), ...bundle, ...checksNotRun(checks.hostChecks), ...evidenceStatus, ...raw, ...unguarded })
    const recordings = this.#retain(attemptId, shown, finished.recordings)
    const execution = finished.execution === undefined ? undefined : withFinalBundle(finished.execution, finalBundle)
    const records = attemptRecords({ ...finished, ...(execution === undefined ? {} : { execution }) })
    const diagnostics = finished.diagnostics === undefined || finished.diagnostics.length === 0 ? {} : { diagnostics: finished.diagnostics }
    return this.#settled(finished, { ...this.#resultHead(finished), status: shown, durationMs, assertionCount, ...outcome, ...checks, ...evaluated, ...records, ending, ...diagnostics, ...recordings, ...evidenceStatus, ...raw, ...unguarded, evidence: finished.evidence })
  }

  // A check the host required of a skipped test is never made, and test code cannot waive it, so it fails the run.
  #skip(attempt: Attempt, planned: Planned): void {
    const described = this.#describe(attempt, planned)
    this.#record(attempt.test.file).tests.push(this.#skipped(described))
    const { testId: id, test, hostChecks, hostEvaluations } = described
    this.#hostFailures.push(...skippedCheckFailures({ testId: id, location: test.registered.location, hostChecks, hostEvaluations: hostEvaluations.map((check) => check.id) }))
  }

  // A skipped test never starts: it has no test.started, no pages and no verdict of its own.
  #skipped(described: Described): TestResult {
    const { testId: id, attemptId } = described
    const ending = { kind: 'skipped' as const }
    const checks = hostCheckResults(notRunHostChecks(described.hostChecks))
    const evaluated = evaluationResults(this.#notRunEvaluations(described))
    const evidenceStatus = this.#evidenceOf(attemptId, undefined)
    this.#emitFor(described, { type: 'test.finished', testId: id, attemptId, status: 'skipped', durationMs: 0, assertionCount: 0, ending, ...checksNotRun(checks.hostChecks), ...evidenceStatus })
    return { ...this.#resultHead(described), status: 'skipped', durationMs: 0, assertionCount: 0, ...checks, ...evaluated, ending, ...evidenceStatus, evidence: [] }
  }

  #notRun(described: Described, reason: Failure, cleanupFailures: Failure[] = [], attempt: AttemptRecords = {}): TestResult {
    const cleanup = cleanupFailures.length === 0 ? {} : { cleanupFailures }
    const { testId: id, attemptId } = described
    const checks = hostCheckResults(notRunHostChecks(described.hostChecks))
    const evaluated = evaluationResults(this.#notRunEvaluations(described))
    const ending = attemptEnding({ status: 'not_run', failure: reason, cleanupFailures, hostChecks: checks.hostChecks, evaluations: evaluated.evaluations, interruption: this.#interruption })
    const evidenceStatus = this.#evidenceOf(attemptId, attempt.recordings)
    this.#emitFor(described, { type: 'test.finished', testId: id, attemptId, status: 'not_run', durationMs: 0, assertionCount: 0, failure: reason, ...cleanup, ending, ...checksNotRun(checks.hostChecks), ...evidenceStatus })
    const records = attemptRecords(attempt)
    const recordings = this.#retain(attemptId, 'not_run', attempt.recordings)
    return this.#settled(described, { ...this.#resultHead(described), status: 'not_run', durationMs: 0, assertionCount: 0, failure: reason, ...cleanup, ...checks, ...evaluated, ...records, ending, ...recordings, ...evidenceStatus, evidence: [] })
  }

  // The host's AI checks of an attempt that never reached them, each written as it is listed, so a result rebuilt from the
  // events lists them as result.json does. An attempt that reached them wrote its own.
  #notRunEvaluations(described: Described): EvaluationRecord[] {
    const records = notRunRecords(described.hostEvaluations, (text) => this.#redactor.redact(text))
    for (const evaluation of records) this.#emitFor(described, { type: 'evaluation.finished', testId: described.testId, attemptId: described.attemptId, evaluation })
    return records
  }

  #resultHead({ test, testId: id, attemptId, variant, repeat }: Described): Pick<TestResult, 'testId' | 'name' | 'file' | 'location' | 'describePath' | 'variant' | 'variantKey' | 'repeat' | 'setup' | 'attemptId'> {
    const variantFields = variant === undefined ? {} : { variant, variantKey: variantKey(variant) }
    const { name, location } = test.registered
    return { testId: id, name, file: test.file, location, ...describePath(test), ...variantFields, ...(repeat === undefined ? {} : { repeat }), ...setupMark(test), attemptId }
  }

  #describe({ test, targets, repeat }: Attempt, planned: Planned): Described {
    const described = {
      testId: test.testId,
      attemptId: newAttemptId(),
      test,
      targets,
      ...(repeat === undefined ? {} : { repeat }),
      hostChecks: testHostChecks(this.#hostChecks, test),
      hostEvaluations: this.#evaluations.hostChecksFor(test),
      hostPreparations: testPreparations(this.#preparations, test),
    }
    return planned.config.variants ? { ...described, variant: targets } : described
  }

  // Every event of an attempt carries its variant and repeat, which the child never sends. Answers the sequence it was written with.
  #emitFor({ variant, repeat }: Pick<Described, 'variant' | 'repeat'>, body: EventBody, origin?: EventOrigin): number {
    if (body.type === 'native.ended') this.#nativeEnded.add(body.sessionId)
    this.#keeper?.note(body)
    if (body.type === 'assertion.passed' && body.neverMatched === true) this.#neverMatchedChecks += 1
    const plain = !('attemptId' in body) || (variant === undefined && repeat === undefined)
    const { sequence } = plain
      ? this.#events.emit(body, origin)
      : this.#events.emit({ ...body, ...(variant === undefined ? {} : { variant, variantKey: variantKey(variant) }), ...(repeat === undefined ? {} : { repeat }) }, origin)
    this.#observe(body)
    return sequence
  }

  // What a run that records, or has a capture policy, reads of its attempts' events once they are written: steps for AI
  // checks of a step's frames, a page that opened another document, which the policy hears of, and failure screenshots
  // that were lost or withheld, for the attempt's evidence.
  #observe(body: EventBody): void {
    if (this.#policy === undefined || !('attemptId' in body)) return
    this.#recorders.get(body.attemptId)?.noteEvent(body)
    if (body.type === 'navigation' && body.document === 'new' && body.sessionId !== undefined && body.session !== undefined) {
      this.#policy.newDocument({ testId: body.testId, attemptId: body.attemptId, app: body.session, sessionId: body.sessionId })
    }
    if (body.type === 'evidence.failed' && this.#recordsApps) {
      const gaps = this.#screenshotGaps.get(body.attemptId) ?? []
      gaps.push({ code: body.withheld === undefined ? 'screenshot_failed' : 'screenshot_withheld', message: body.message, ...(body.session === undefined ? {} : { app: body.session }), ...(body.sessionId === undefined ? {} : { sessionId: body.sessionId }) })
      this.#screenshotGaps.set(body.attemptId, gaps)
    }
  }

  // The attempt's recorder, in a run that records. The attempt is known by its id from now on, so the capture policy's
  // records name its variant.
  #recorderFor(described: Described): AttemptRecorder | undefined {
    this.#attempts.set(described.attemptId, described)
    const media = this.#media
    if (media === undefined) return undefined
    const { cleanup, setup } = this.#options.timeouts
    const recorder = new AttemptRecorder({
      media: (runtime) => (sessionRecorder(runtime) === 'playwright' ? media.web : media.native),
      runId: this.#runId,
      runFolder: this.#store.directory,
      testId: described.testId,
      attemptId: described.attemptId,
      settings: this.#recording,
      records: (app) => recordsApp(this.#recording, app, this.#pixels),
      withheldFrom: (app) => (this.#pixels.get(app)?.recordings === 'never' ? `The config does not allow recordings of ${app}, so Retest recorded none.` : undefined),
      judge: this.#policy,
      runSignal: this.#options.signal,
      clock: this.#clockUs,
      sequences: this.#sequences,
      // The media process finishes a video within the cleanup budget; the wait for its end allows a little more.
      timeouts: { start: setup, stop: cleanup, deadline: cleanup, finish: cleanup + finishMarginMs, release: cleanup },
      keepFrames: this.#options.apps.kind === 'config' && this.#options.apps.config.evaluation !== undefined,
      emit: (body) => this.#emitFor(described, body),
    })
    this.#recorders.set(described.attemptId, recorder)
    return recorder
  }

  // The pixel policy's records, as events of the attempt they belong to, and the stretch's start and end, applied to the
  // session's recording: a stretch withholds its frames; its end starts the capture afresh.
  #policyRecord(record: PixelPolicyRecord): void {
    const described = this.#attempts.get(record.attemptId)
    const scope = { testId: record.testId, attemptId: record.attemptId, session: record.session, sessionId: record.sessionId }
    const recorder = this.#recorders.get(record.attemptId)
    if (record.type === 'capture.withheld') {
      recorder?.withhold(record.sessionId, record.fromUs)
      const native = this.#nativeEntryField
      const field = native?.sessionId === record.sessionId && native.secret === record.secret ? { nativeField: native.field } : {}
      const from = field.nativeField === 'secure' ? native?.exposedFromUs : record.exposedFromUs
      const exposed = from === undefined ? {} : { exposedFromUs: from }
      this.#emitFor(described ?? {}, { type: 'capture.withheld', ...scope, secret: record.secret, cause: from === undefined ? record.cause : 'unmasked_while_typed', fromUs: record.fromUs, ...exposed, ...field })
      return
    }
    if (record.type === 'capture.resumed') {
      const native = this.#nativeResumeReason
      const reason = native?.sessionId === record.sessionId && native.secret === record.secret ? { reason: native.reason } : {}
      this.#emitFor(described ?? {}, { type: 'capture.resumed', ...scope, secret: record.secret, endedBy: record.endedBy, ...reason, fromUs: record.fromUs, untilUs: record.untilUs })
      void recorder?.resume(record.sessionId)
      return
    }
    this.#emitFor(described ?? {}, { type: 'capture.masked_entry', ...scope, secret: record.secret, atUs: record.atUs })
  }

  // Native secret entry keeps pixels by default. The opt-in withholds plain or unreadable fields and uses guarded
  // clearance. Secure fields always keep pixels, and their required masked read-back still judges the fill.
  #secretEntry(described: Described, pages: readonly AppPage[], app: string, secret: string): SecretEntryEnd {
    const policy = this.#policy
    const page = pages.find((each) => each.app === app)
    if (policy === undefined || page === undefined) return () => undefined
    this.#secretEntries += 1
    const fact = { kind: 'unread', reason: 'the driver does not report yet which field a secret is typed into' } as const
    const identity = recordIdentity(described, app, page.session.sessionId)
    const field = `fill-${this.#secretEntries}`
    if (page.page instanceof NativePageAdapter) {
      let entry: SecretEntry | undefined
      let nativeField: NativeSecretField = 'unreadable'
      let beganUs: number | undefined
      const beginWithheld = (): SecretEntry => {
        const previous = this.#nativeEntryField
        const exposed = nativeField === 'secure' && beganUs !== undefined ? { exposedFromUs: beganUs } : {}
        this.#nativeEntryField = { sessionId: page.session.sessionId, secret, field: nativeField, ...exposed }
        try {
          return policy.beginSecretEntry({ identity, secret, field, fact: { kind: 'unread', reason: nativeField === 'plain' ? 'the native field shows its text' : 'native secure masking could not be verified' } })
        } finally {
          this.#nativeEntryField = previous
        }
      }
      const cleared = (change: 'gone' | 'empty' | 'masked'): void => {
        const previous = this.#nativeResumeReason
        this.#nativeResumeReason = { sessionId: page.session.sessionId, secret, reason: change === 'gone' ? 'the field that received the secret is gone' : 'the field reads back masked' }
        try {
          policy.fieldChanged(identity, field, change)
        } finally {
          this.#nativeResumeReason = previous
        }
      }
      page.page.native.prepareSecretEntry({
        begin: type => {
          nativeField = type
          beganUs = this.#clockUs()
          const withheld = this.#recording.nativeWithholding && type !== 'secure'
          const branch = type === 'secure' ? 'typed into a secure field' : type === 'plain' ? withheld ? 'typed into a plain field, pixels withheld' : 'typed into a plain field, pixels kept' : withheld ? 'field type unreadable, pixels withheld' : 'field type unreadable, pixels kept'
          this.#emitFor(described, { type: 'capture.native_entry', testId: described.testId, attemptId: described.attemptId, session: app, sessionId: page.session.sessionId, secret, nativeField: type, branch, atUs: beganUs })
          if (withheld) entry = beginWithheld()
        },
        end: (input, verified) => {
          if (nativeField === 'secure' && verified && beganUs !== undefined) this.#emitFor(described, { type: 'capture.masked_entry', testId: described.testId, attemptId: described.attemptId, session: app, sessionId: page.session.sessionId, secret, nativeField, readBack: 'length_matched', atUs: beganUs })
          // Failed read-back and unknown input remain failures; they do not change the selected pixel mode.
          if (entry !== undefined) policy.endSecretEntry(entry, { fact, input })
        },
        ...(this.#recording.nativeWithholding ? { cleared } : {}),
      })
      return () => undefined
    }
    // A driver that reads the field a secret goes into says what it is just before the first key and reads it again
    // after the last, so a password field's pictures are kept and a stretch ends when the field is gone, empty or masked.
    // It also looks at the whole page from then on, for a field the browser puts back with a secret in it. Until the
    // driver has read the field, and from then until it has looked at the page again, every capture of the session waits.
    const watched = page.page.watchSecretFill
    if (watched !== undefined && page.page.capabilities.capabilities.has('secretFieldMask')) {
      const entry = policy.watchSecretEntry({ identity, secret, field })
      watched.call(page.page, {
        clock: this.#clockUs,
        found: (found, readUs) => policy.fieldFound(entry, found, readUs),
        read: (read) => policy.fieldRead(entry, read),
        looking: () => policy.looksWanted(identity),
        look: (look) => policy.pageLooked(identity, look),
      })
      return (input) => policy.endSecretEntry(entry, { fact, input })
    }
    const entry = policy.beginSecretEntry({ identity, secret, field, fact })
    return (input) => policy.endSecretEntry(entry, { fact, input })
  }

  // An attempt's evidence, in a run that records: from its recordings, and from its failure screenshots when it recorded
  // anything. A run that records nothing writes none.
  #evidenceOf(attemptId: string, recordings: readonly RecordingRecord[] | undefined): { evidenceStatus?: EvidenceStatus } {
    const gaps = this.#screenshotGaps.get(attemptId) ?? []
    this.#screenshotGaps.delete(attemptId)
    return this.#recordsApps ? { evidenceStatus: attemptEvidence(recordings ?? [], gaps) } : {}
  }

  // An attempt's recordings once it has finished: kept, or, when the config keeps only failures and it passed, removed by
  // retention, each removal written before the file goes and named on the record.
  #retain(attemptId: string, status: TestStatus, recordings: readonly RecordingRecord[] | undefined): { recordings?: RecordingRecord[] } {
    if (recordings === undefined || recordings.length === 0) return {}
    for (const record of recordings) {
      for (const reference of recordingArtifactReferences(record, 'recording.finished')) {
        if (reference.path === record.partialPath) this.#partialReferences.push(reference)
        else this.#recordingReferences.push(reference)
      }
    }
    if (this.#recording.keep !== 'failures' || status !== 'passed') return { recordings: [...recordings] }
    const removed = this.#applyRetention({ kind: 'attempt_finished', attemptId, status }, this.#recordingReferences)
    return { recordings: recordings.map((record) => (record.path !== undefined && removed.has(record.path) ? { ...record, removed: 'passed_attempt_recording' as const } : record)) }
  }

  // Applies the retention rules at one moment, inside the run folder only, and says which files it removed.
  #applyRetention(moment: RetentionMoment, references: readonly ArtifactReference[]): Set<string> {
    const folder = this.#store.directory
    try {
      const inventory = inventoryArtifacts(folder, references)
      const plan = planRetention({ moment, rules: { recordings: this.#recording.keep }, references, inventory })
      if (plan.removals.length === 0) return new Set()
      const outcome = applyRetention(folder, plan, { removing: (record) => this.#events.emitPersisted({ ...record }), removed: (record) => { this.#events.emit({ ...record }) }, failed: (record) => { this.#events.emit({ ...record }) } })
      return new Set(outcome.removed.map((record) => record.path))
    } catch (error) {
      this.#events.reportFailure(failure('cleanup_failed', `Retest could not apply its rules for keeping recordings: ${errorMessage(error)}`))
      return new Set()
    }
  }

  // Prepared web sessions have explicit capture status even when cancellation stopped page opening.
  #unstartedWebDiagnostics(described: Described, prepared: ReadonlyMap<string, ReadyTarget>, summaries: readonly DiagnosticsSummary[]): DiagnosticsSummary[] {
    const merged = [...summaries]
    const registered = new Set(summaries.map(summary => summary.sessionId))
    for (const [app, target] of prepared) {
      if (target.runtime.kind !== 'web') continue
      const sessionId = formatSessionId(described.attemptId, app)
      if (registered.has(sessionId)) continue
      const capture: DiagnosticsSummary['console'] = this.#diagnostics.capture
        ? { state: 'unavailable', reason: 'the run was interrupted before capture started' }
        : { state: 'disabled' }
      const diagnostics: DiagnosticsSummary = { app, sessionId, console: capture, network: { ...capture } }
      merged.push(diagnostics)
      registered.add(sessionId)
      this.#emitFor(described, { type: 'diagnostics.finished', testId: described.testId, attemptId: described.attemptId, session: app, sessionId, diagnostics })
    }
    return merged
  }

  // The attempt's diagnostics, before any capture starts. Each web page's capture starts within the setup budget once
  // the pages are open, and one that cannot start is recorded as unavailable while the attempt goes on.
  #attemptDiagnostics(described: Described): AttemptDiagnostics {
    return new AttemptDiagnostics({
      policy: this.#diagnostics,
      redactor: this.#redactor,
      writeArtifact: (path, bytes) => this.#store.writeArtifact(path, bytes),
      emit: (body) => this.#emitFor(described, body),
      testId: described.testId,
      attemptId: described.attemptId,
      variant: described.variant,
      named: described.variant !== undefined,
    })
  }

  // A native app's sources start before it launches: the declared network file's interval opens now, and the launch
  // binds the app's standard output to the log source. An app whose target declares no network file has none, and says
  // so; one whose target keeps no log, or in a run that captures nothing, is launched by its executor.
  async #watchNative(diagnostics: AttemptDiagnostics, browser: NativeBrowserAdapter, session: SessionIdentity): Promise<Failure | undefined> {
    try {
      const sources = await diagnostics.startNative(session.owner.app, session, browser.target.diagnostics?.network, { logs: this.#diagnostics.capture && browser.keepsStdout })
      if (this.#diagnostics.capture) browser.keepLogs(sources.logs)
      return undefined
    } catch (error) {
      return failure('setup_failed', `Retest could not start the diagnostics of ${session.owner.app}: ${this.#redactor.redact(errorMessage(error))}`)
    }
  }

  #connected(browser: OwnedBrowser): boolean { return browser instanceof NativeBrowserAdapter ? this.#native.connected(browser) : this.#browsers.connected(browser) }

  // A page can answer its browser's loss before the browser itself says so, as when the browser is killed while a click
  // is with the page. The pool hands a browser out again until the browser says it is gone, so the test after it would
  // begin on a dead browser and end in an error. An attempt that ended as lost waits, up to `lossHearingMs`, for each of
  // its web browsers that still reads as there to say so; the pool then marks it lost, and the next test is not run.
  async #hearLoss(pages: readonly AppPage[]): Promise<void> {
    const browsers = new Set(pages.map((page) => page.browser).filter((browser) => !(browser instanceof NativeBrowserAdapter) && this.#connected(browser)))
    await Promise.all(
      [...browsers].map(async (browser) => {
        const waited = new AbortController()
        let stopHearing: (() => void) | undefined
        const heard = new Promise<void>((resolve) => {
          stopHearing = browser.onDisconnect(() => resolve())
        })
        await Promise.race([heard, delay(lossHearingMs, undefined, { signal: waited.signal }).catch(() => undefined)])
        waited.abort()
        stopHearing?.()
      }),
    )
  }

  #pagesContext(described: Described): PagesContext {
    const policy = this.#policy
    return {
      ...(policy === undefined ? {} : { pixels: { decide: (request: PixelRequest) => policy.decide(request), settle: (request: PixelRequest, timeoutMs: number) => policy.settle(request, timeoutMs), awaitClear: (request: PixelRequest, timeoutMs: number) => policy.awaitClear(request, timeoutMs), clock: this.#clockUs } }),

      store: this.#store,
      timeouts: this.#options.timeouts,
      stopped: this.#stopped.promise,
      interruption: () => this.#interruption,
      connected: (browser) => this.#connected(browser),
      release: (work) => void this.#releases.push(work.catch(() => undefined)),
      named: described.variant !== undefined,
      emit: (body) => this.#emitFor(described, body),
      redact: (text) => this.#redactor.redact(text),
      testId: described.testId,
      attemptId: described.attemptId,
    }
  }

  #record(file: string): FileRecord {
    const known = this.#records.get(file)
    if (known !== undefined) return known
    const record: FileRecord = { tests: [], failures: [] }
    this.#records.set(file, record)
    return record
  }

  // Results are recorded as attempts end, and skipped ones before any runs; the file lists them as collection did.
  #fileResult({ file, tests: planned }: Extract<PlannedFile, { ok: true }>, variants: boolean): FileResult {
    const record = this.#record(file)
    const tests = inDeclarationOrder(record.tests, planned, variants)
    const { failures } = record
    const [first, ...rest] = failures
    return first === undefined ? { file, collection: 'ok', tests } : { file, collection: 'ok', failure: withAlso(first, rest), tests }
  }

  #collectionFailed(file: string, reason: Failure): FileResult {
    this.#events.emit({ type: 'collection.failed', file, failure: reason })
    return { file, collection: 'failed', failure: reason, tests: [] }
  }

  #notLoaded(): Failure {
    const reason = this.#stopReason ?? failure('interrupted', 'The run was interrupted.')
    return failure(reason.class, `Not loaded: ${reason.message}`)
  }

  #spawn(onOutput: Output['write']): TestFileProcess {
    const { testEnvironment } = this.#options
    const environment = testEnvironment === undefined ? {} : { environment: testEnvironment }
    const child = TestFileProcess.spawn({ onOutput, hiddenVariables: this.#hiddenVariables, playwright: this.#options.playwright === true, ...environment })
    this.#processes.add(child)
    return child
  }

  async #forget(child: TestFileProcess): Promise<void> {
    await child.kill()
    this.#processes.delete(child)
    this.#freeLocks(child)
  }

  // Each stream is redacted as it arrives; a tail that may be part of a secret waits for the next chunk.
  #outputFor(file: string, logFile: string): Output {
    const streams = { stdout: this.#redactor.stream(), stderr: this.#redactor.stream() }
    const keep = (stream: ChildOutput['stream'], text: string): void => {
      if (text === '') return
      try {
        this.#store.appendLog(logFile, text)
        this.#options.onOutput?.({ file, stream, text })
      } catch (error) {
        this.#events.reportFailure(failure('reporting_failed', `Retest could not keep the output of ${file}: ${errorMessage(error)}`))
      }
    }
    return {
      write: (stream, text) => keep(stream, streams[stream].write(text)),
      end: () => {
        keep('stdout', streams.stdout.end())
        keep('stderr', streams.stderr.end())
      },
    }
  }

  #interrupt(): void {
    if (this.#interruption !== undefined) return
    const stoppedBy = stopReasonOf(this.#options.signal)
    const reason = interruptionOf(stoppedBy)
    this.#stoppedBy = stoppedBy
    this.#interruption = reason
    this.#stopReason = reason
    this.#stopped.resolve()
    for (const test of this.#running) test.running.revoke(reason, 0)
    for (const process of this.#processes) void process.kill()
  }

  // Browsers close before the servers their pages talked to stop; saved states go last. A state that stays
  // behind holds session cookies, so failing to remove it fails the run.
  async #release(): Promise<void> {
    // A held page's browser and its app's server stay open past the run's end, so nothing below closes them.
    this.#keeper?.detach(this.#browsers, this.#servers)
    await this.#releaseMedia()
    for (const failure of await this.#native.close()) this.#events.reportFailure(failure)
    try { await this.#browsers.close() }
    catch (error) { this.#events.reportFailure(failure('cleanup_failed', `Closing the run's browsers: ${errorMessage(error)}`)) }
    await bounded(Promise.all(this.#letting), this.#options.timeouts.cleanup)
    // Every runtime has been asked to close and every lease to let go, so sessions still held for contexts that could not
    // be closed come back now, so a host budget that outlives the run never loses them. A browser
    // that closed meanwhile gives its own back first, as `browser_closed`; the rest say the run ended with them held.
    await new Promise<void>((resolve) => setImmediate(resolve))
    for (const finish of [...this.#heldSessions]) finish('run_ended')
    // The table the desktop, devices and data folders live in outlasts the run. What still comes free now is given back;
    // a part whose app is still there stays held, and its lease says so.
    await Promise.all([...this.#leases].map((lease) => lease.finish(this.#options.timeouts.cleanup)))
    for (const problem of await this.#servers.stop()) this.#events.reportFailure(problem)
    await this.#evaluations.close(this.#options.timeouts.cleanup)
    await bounded(Promise.all(this.#releases), this.#options.timeouts.cleanup)
    try {
      this.#store.removeStates()
    } catch (error) {
      this.#events.reportFailure(failure('cleanup_failed', `Retest could not remove the saved states: ${errorMessage(error)}`))
    }
    this.#redactRecords()
    // Rewriting a log while its writer is still active can race an issued write. A timeout fails cleanup and keeps
    // the rewrite pending until every browser writer has actually settled.
    const outputSettled = Promise.all(this.#browsers.outputSettlements).then(() => undefined)
    const output = await bounded(outputSettled, this.#options.timeouts.cleanup)
    if (output.status === 'done') this.#redactLogs()
    else {
      const message = output.status === 'failed'
        ? `Browser output did not settle: ${errorMessage(output.error)}`
        : 'Browser output is still pending; final log redaction could not be confirmed.'
      this.#events.reportFailure(failure('cleanup_failed', message))
      void outputSettled.then(() => this.#redactLogs(), () => undefined)
    }
  }

  // Every recording is finished, and both recorders closed and their processes confirmed gone, before any browser, app
  // or executor is asked to close, so evidence is saved first; then the partial files lost recordings left and no record
  // names go. A run that records nothing has nothing here, and closes as it always has.
  async #releaseMedia(): Promise<void> {
    if (this.#media === undefined || this.#mediaReleased) return
    this.#mediaReleased = true
    await Promise.all([...this.#recorders.values()].map((recorder) => recorder.finish()))
    const recorders = [this.#media.web, this.#media.native]
    const problems = await Promise.all(recorders.map((recorder) => recorder.close()))
    for (const problem of problems) if (problem !== undefined) this.#events.reportFailure(problem)
    if (recorders.some((recorder) => recorder.started)) this.#applyRetention({ kind: 'run_finished' }, [...this.#recordingReferences, ...this.#partialReferences])
  }

  // The events and the JSON evidence were redacted with what was known as each was written. What was written before a
  // value was learned, such as a page's text shown before a secret's function was first read, is redacted again here,
  // before any reporter reads the events back. Only this process writes them, so no browser need have settled first.
  #redactRecords(): void {
    if (!this.#redactor.active) return
    try {
      this.#store.redactEvents((event) => this.#redactor.redactFields(retestEventSchema, event), (text) => this.#redactor.redact(text))
      this.#store.redactJsonArtifacts((text) => this.#redactor.redact(text))
    } catch (error) {
      this.#events.reportFailure(failure('reporting_failed', `Retest could not redact the run's events and evidence again: ${errorMessage(error)}`))
    }
  }

  // Browsers and servers write their own logs, and every log was redacted with what was known as it was written,
  // so all of them are read again once the browsers, the servers and the test file processes are gone.
  #redactLogs(): void {
    if (!this.#redactor.active) return
    try {
      this.#store.redactLogs((text) => this.#redactor.redact(text), this.#keeper?.stillWritten)
      this.#store.redactDiagnostics((text) => this.#redactor.redact(text))
    } catch (error) {
      this.#events.reportFailure(failure('reporting_failed', `Retest could not redact the logs: ${errorMessage(error)}`))
    }
  }

  // Clocks and test facts are fixed once. The settled outcome is persisted after reporters end, so a final
  // reporter failure is part of the event record as well as result.json.
  async #finish(files: FileResult[]): Promise<RunResult> {
    await this.#events.flush()
    // On Windows, what Retest's own job still holds that no launch's job does, by pid and name; empty elsewhere.
    for (const problem of await runnerStrayProblems()) this.#events.reportFailure(failure('cleanup_failed', problem))
    const browsers = firstBrowsers(this.#browsers.started.map((started) => started.info))
    const evidence = this.#recordsApps ? { evidenceStatus: runEvidence(files.flatMap((file) => file.tests), [], this.#recording.required) } : {}
    const facts: ResultFacts = {
      schemaVersion: 1,
      runId: this.#runId,
      retestVersion,
      startedAt: this.#startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: elapsedMs(this.#start),
      browser: browsers[0] ?? null,
      ...(this.#nativeStarts.length === 0 ? {} : { natives: this.#nativeStarts }),
      ...(this.#options.apps.kind === 'config' ? { browsers } : {}),
      ...(this.#narrowed === undefined ? {} : { narrowed: this.#narrowed }),
      ...(this.#baselines.written === 0 ? {} : { baselinesWritten: this.#baselines.written }),
      ...(this.#neverMatchedChecks === 0 ? {} : { neverMatchedChecks: this.#neverMatchedChecks }),
      ...(this.#shard === undefined ? {} : { shard: { ...this.#shard, ...(this.#shardState === undefined ? {} : { fingerprint: this.#shardState.fingerprint }) } }),
      ...(this.#repeatEach === undefined ? {} : { repeatEach: this.#repeatEach }),
      ...evidence,
      files,
    }
    this.#writeLastRun(facts)
    const finished = this.#result(facts)
    const { status, exitCode, complete, counts, durationMs, failure: problem } = finished
    const resultFacts = {
      startedAt: facts.startedAt,
      finishedAt: facts.finishedAt,
      ...(this.#options.apps.kind === 'config' ? { namedApps: true as const } : {}),
      ...(this.#shardState === undefined ? {} : { shardFingerprint: this.#shardState.fingerprint }),
    }
    this.#events.emit({ type: 'run.finished', resultFacts, status, exitCode, complete, counts, durationMs, ...(problem === undefined ? {} : { failure: problem }), ...evidence })
    await this.#events.end(finished)
    const settled = this.#result(facts)
    if (!isDeepStrictEqual(settled, finished)) this.#events.recordOutcome(settled)
    try {
      const result = this.#result(facts)
      this.#store.writeResult(result)
      return result
    } catch (error) {
      this.#events.reportFailure(failure('reporting_failed', `Retest could not write result.json: ${errorMessage(error)}`))
      this.#events.recordOutcome(this.#result(facts))
      return this.#result(facts)
    }
  }

  // `lastRunFile: false` records nothing, and a path records there instead of under the root directory.
  #writeLastRun(facts: ResultFacts): void {
    const path = lastRunPath(this.#rootDir, this.#options.lastRunFile)
    if (path === undefined) return
    try {
      writeLastRun(path, lastRunOf(facts))
    } catch (error) {
      const shown = this.#options.lastRunFile === undefined ? relativePosixPath(this.#rootDir, path) : path
      this.#events.reportFailure(failure('reporting_failed', `Retest could not write ${shown}: ${errorMessage(error)}`))
    }
  }

  // Whether a test that passed with a warning stops the run: the caller's word, else the config's, else it does.
  #isStrict(): boolean {
    return this.#options.strict ?? !(this.#options.apps.kind === 'config' && this.#options.apps.config.strict === false)
  }

  // The config's attribute for test ids, when it names one other than data-testid (C-004).
  #testIdAttribute(): { testIdAttribute?: string } {
    const attribute = this.#options.apps.kind === 'config' ? this.#options.apps.config.testIdAttribute : undefined
    return attribute === undefined ? {} : { testIdAttribute: attribute }
  }

  #result(facts: ResultFacts): RunResult {
    const lacking = facts.evidenceStatus === undefined ? undefined : evidenceFailure(facts.evidenceStatus)
    const strict = this.#isStrict()
    const outcome = runOutcome({
      stoppedBy: this.#stoppedBy,
      runFailures: this.#runFailures,
      hostFailures: this.#hostFailures,
      outputFailures: this.#events.failures,
      ...(lacking === undefined ? {} : { evidenceFailure: lacking }),
      ...(strict ? { strict } : {}),
      ...(this.#shardState?.allowEmptyShare === true ? { allowEmptyShare: true as const } : {}),
      files: facts.files,
    })
    return this.#redactor.redactFields(runResultSchema, withOutcome(facts, outcome))
  }
}

// The responses and the documents among them a route of the test answered, as a test's result counts them, each left
// out when there were none.
function madeUpOf(documents: number, responses: number): { madeUpDocuments?: number; madeUpResponses?: number } {
  return { ...(responses === 0 ? {} : { madeUpResponses: responses }), ...(documents === 0 ? {} : { madeUpDocuments: documents }) }
}

// An Electron app on a data folder its target names starts from whatever that folder holds; Retest made every other
// folder an app or a browser starts from, for this attempt alone.
function freshOrReused(config: RunConfig, app: string, target: string | undefined): 'fresh' | 'reused' {
  const loaded = target === undefined ? undefined : config.apps.get(app)?.targets.get(target)
  return loaded !== undefined && 'browser' in loaded && loaded.browser === 'electron' && loaded.userDataDir !== undefined ? 'reused' : 'fresh'
}

function targetOf(config: RunConfig, app: string, target: string | undefined): LoadedTarget | undefined {
  return target === undefined ? undefined : config.apps.get(app)?.targets.get(target)
}

function isElectronTarget(target: LoadedTarget | undefined): boolean {
  return target !== undefined && 'browser' in target && target.browser === 'electron'
}

// What keeps an app's page from being held past the run: only a browser's page is.
function notHeldOn({ app, browser, session }: AppPage): string | undefined {
  if (browser instanceof NativeBrowserAdapter || session.runtime.kind !== 'web') return `${app} is a native app, and Retest keeps only a browser's page, so no page was kept.`
  if (isElectronRuntime(browser)) return `${app} is an Electron app, and Retest keeps only a browser's page, so no page was kept.`
  if (isShareable(browser)) return `${app} ran with raw Playwright access, in a browser launched for its test alone that ends with the test, so no page was kept.`
  return undefined
}

// The pool hands an Electron app out as a browser; only an Electron app says when its processes are gone.
function isElectronRuntime(browser: OwnedBrowser): browser is ElectronRuntime {
  return 'gone' in browser && 'closeRequested' in browser
}

// A state is saved once for each target, so the pair names one outcome.
function stateKey(state: string, target: string): string {
  return JSON.stringify([state, target])
}

function withOutcome(facts: ResultFacts, outcome: RunOutcome): RunResult {
  const { files, ...head } = facts
  const { complete, status, exitCode, counts, failure: problem } = outcome
  return { ...head, complete, status, exitCode, counts, ...(problem === undefined ? {} : { failure: problem }), files }
}

// A result lists host checks only for a test that had some.
function hostCheckResults(results: HostCheckResult[]): { hostChecks?: HostCheckResult[] } {
  return results.length === 0 ? {} : { hostChecks: results }
}

// The host checks a test's end records as never run, so the events hold every check its result lists.
function checksNotRun(results: readonly HostCheckResult[] | undefined): { hostChecksNotRun?: { check: HostCheckResult['check']; app: string }[] } {
  const notRun = (results ?? []).filter((result) => result.status === 'not_run').map(({ check, app }) => ({ check, app }))
  return notRun.length === 0 ? {} : { hostChecksNotRun: notRun }
}

// A result lists AI checks only for a test that had some.
function evaluationResults(records: EvaluationRecord[]): { evaluations?: EvaluationRecord[] } {
  return records.length === 0 ? {} : { evaluations: records }
}

// A result lists the execution identity of an attempt that started, and the host's preparations and cleanups only
// when it had some.
function attemptRecords({ execution, preparations, cleanups }: AttemptRecords): AttemptRecords {
  return {
    ...(execution === undefined ? {} : { execution }),
    ...(preparations === undefined || preparations.length === 0 ? {} : { preparations }),
    ...(cleanups === undefined || cleanups.length === 0 ? {} : { cleanups }),
  }
}

function describePath(test: PlannedTest): { describePath?: string[] } {
  return test.describePath.length === 0 ? {} : { describePath: test.describePath }
}

function setupMark(test: PlannedTest): { setup?: true } {
  return test.registered.setup === true ? { setup: true } : {}
}

// Base URLs keep their credentials for the browser; everything recorded or printed goes without them.
function recordedBaseUrls(baseUrls: Readonly<Record<string, string>> | undefined): { baseUrls?: Record<string, string> } {
  if (baseUrls === undefined || Object.keys(baseUrls).length === 0) return {}
  return { baseUrls: Object.fromEntries(Object.entries(baseUrls).map(([app, url]) => [app, withoutCredentials(url)])) }
}

function describeReporters(reporters: readonly Reporter[]): string {
  return reporters.length === 0 ? 'none' : reporters.map((reporter) => reporter.name).join(',')
}

function targetsName(targets: Variant, app: string): string { return targets[app] ?? app }

// A session's record identity: the attempt that holds it, its app and its id.
function recordIdentity({ testId, attemptId }: Pick<Described, 'testId' | 'attemptId'>, app: string, sessionId: string): RecordIdentity {
  return { testId, attemptId, app, sessionId }
}

