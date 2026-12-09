import type { LoadedConfig } from '../config/loaded.ts'
import type { DiagnosticsConfig, RecordingConfig, SecretContext } from '../config/types.ts'
import type { HostEvaluation } from '../protocol/evaluation.ts'
import type { CollectedTest, Shard } from '../protocol/events.ts'
import type { Failure } from '../protocol/failures.ts'
import type { HostCheck } from '../protocol/host-check.ts'
import type { LastRunTest } from '../protocol/last-run.ts'
import type { Timeouts } from '../protocol/timeouts.ts'
import type { Variant } from '../protocol/variant.ts'
import type { Requirement } from './fingerprint.ts'
import type { HostPreparations } from './preparation.ts'
import type { SessionOptions } from './sessions.ts'

export type { DiagnosticsConfig, PixelsConfig, RecordingConfig, StrictDiagnostics } from '../config/types.ts'
export type { HostCheck } from '../protocol/host-check.ts'
export type { HostEvaluation, HostEvidence } from '../protocol/evaluation.ts'
export type { Requirement } from './fingerprint.ts'
export type { CleanupContext, HostPreparation, HostPreparations, PreparationAnswer, PreparationContext, PreparedState } from './preparation.ts'
export type { ActiveSessions, SessionLimits, SessionOptions } from './sessions.ts'

/** What stops a run from outside. The run stops the same way for each; its exit code says which it was. */
export type StopSignal = 'SIGINT' | 'SIGTERM'

/**
 * Why a run was stopped: the signal that asked, or a `Failure` that says why, which the run records as its
 * interruption, in `run.finished` and in each test it stopped. A run stopped by a `Failure` exits 130, as for
 * SIGINT.
 */
export type StopReason = StopSignal | Failure

/**
 * Milestone 1's mode, from `--browser`: one app, named `page`, on one browser, with no config. The browser is the
 * Chromium or Chrome at `browserPath`, or, from `--browser chromium`, `firefox` or `webkit`, the engine
 * `browserName` names, found as a config's target of that engine is.
 */
export type SingleApp = { kind: 'browser'; baseUrl?: string } & ({ browserPath: string; browserName?: undefined } | { browserName: SingleBrowserName; browserPath?: undefined })

/** The engines `--browser` names. */
export type SingleBrowserName = 'chromium' | 'firefox' | 'webkit'

/**
 * A secret ready for the run: the value of an `env` source, read once when the run started, or a function
 * source's `read`, which the parent calls each time a `fill` uses the secret, with a signal aborted when the
 * fill's time runs out.
 */
export type ResolvedSecret = { readonly value: string } | { readonly read: (context: SecretContext) => Promise<string> }

/**
 * A run from a config. `baseUrls` are the command line's base URLs by app name, each replacing that app's own.
 * `secrets` holds every secret the config declares, resolved in this process before any test runs; no value
 * ever reaches a test file's process.
 */
export type ConfiguredApps = {
  kind: 'config'
  config: LoadedConfig
  baseUrls?: Readonly<Record<string, string>>
  secrets: ReadonlyMap<string, ResolvedSecret>
}

export type RunApps = SingleApp | ConfiguredApps

/** A `--tag` expression, parsed: tags joined by `and`, `or` and `not`, with parentheses. */
export type TagExpression =
  | { kind: 'tag'; tag: string }
  | { kind: 'not'; operand: TagExpression }
  | { kind: 'and' | 'or'; left: TagExpression; right: TagExpression }

/**
 * A `file:line` from the command line, or `file:line#row` for one row of a `test.for`, counted from 1. `file` is
 * POSIX and relative to the root directory.
 */
export type FileLine = { file: string; line: number; row?: number }

/**
 * Which of the collected tests run. A test runs when it passes every filter given:
 *
 * - `grep`: a substring of its full title (`testTitle`), or a pattern that matches it.
 * - `tags`: its tags satisfy the expression.
 * - `locations`: a file named with lines keeps only the tests, `test.for` rows and `test.describe` blocks
 *   declared on those lines, and a line with a row keeps only that row; a file named without a line keeps all
 *   of its tests.
 * - `lastFailed`: the tests `.retest/last-run.json` recorded, each for the variant it recorded.
 * - `targets`: a variant runs when it uses the named target for every app named, as `--target web=beta` asks.
 *
 * A selection that keeps no test is a usage failure that says why.
 */
export type Selection = {
  grep?: string | RegExp
  tags?: TagExpression
  locations?: FileLine[]
  lastFailed?: LastRunTest[]
  targets?: Variant
}

export type RunOptions = {
  files: string[]
  rootDir: string
  /** The apps and browsers tests run in. */
  apps: RunApps
  /** The budgets after the config's and the command line's are laid over the defaults. */
  timeouts: Timeouts
  /** The budgets the command line gave, which a printed rerun command repeats; absent when there was no command line. */
  commandLineTimeouts?: Partial<Timeouts>
  outputDir: string
  /** False shows every browser, as `--headed` asks; true leaves each target's own setting, headless by default. */
  headless: boolean
  /** Absent runs every test in `files`. */
  selection?: Selection
  /**
   * How many test files run at once, each in a process of its own, and how many load
   * at once to collect their tests. Setups run first, one after another. Absent: half the machine's cores, and at
   * least one, and collection loads one file for each core.
   */
  workers?: number
  /**
   * How many browsers a target that runs all of the run's tests is spread over, each worker keeping to one. A
   * target that runs a share of the tests gets that share of them, at least one, and never more than the workers
   * or the files that use it. Absent: one browser for each worker that has a file to run.
   */
  browsers?: number
  shard?: Shard
  repeatEach?: number
  /**
   * Refuses a run whose files mark any test or block with `only`, as a usage failure before any test runs. The text
   * says why, and ends the failure's message: the command line refuses `only` when CI is set, unless `--allow-only`
   * is given. Absent, `only` narrows the run and the reports say so.
   */
  forbidOnly?: string
  /**
   * Writes every screenshot baseline the run's checks compare against, from the picture each settled on, in place of
   * any there, and passes those checks. The result counts what it wrote. Absent: each check compares with its baseline.
   */
  updateScreenshots?: true
  /**
   * Writes every ARIA baseline the run's checks compare against, from the tree each settled on, in place of any there,
   * and passes those checks. The result counts what it wrote with the screenshots'. Absent: each check compares with its
   * baseline.
   */
  updateSnapshots?: true
  /**
   * A strict run counts only clean proof. A test that passed with a rule's warning, as when it checked nothing on the page,
   * stops the run: the run fails with its own failure, `no_assertions` with `details.rule` naming the rules, and exit code
   * 2, or 1 when a test failed. Every test keeps its status; an advisory AI check's warning stays advisory. Given, it
   * decides whatever the config's `strict` says. Absent: the config's, and strict without one. False: a run with warnings and no failure passes with exit code 0, its warnings
   * printed under each test and again at the end.
   */
  strict?: boolean
  /**
   * The files are Playwright test files. Their imports of `@playwright/test` resolve to Retest's own
   * `/playwright` subpath, relative imports may leave out their extension, and the run says so in `run.started`.
   */
  playwright?: true
  /**
   * How many times a test that failed or ended in an error runs again, from 0 to 100. A test that passes on a retry is
   * unsteady, never passed, and keeps its first failure. Given, it decides whatever the config's `retries` says. Absent:
   * the config's, and 0 without one. A run that keeps a page runs no retry.
   */
  retries?: number
  /** Aborted to stop the run. Its reason is a `StopReason`: 'SIGINT', 'SIGTERM' or a `Failure` that says why. */
  signal: AbortSignal
  /** Receives each test file's stdout and stderr as it arrives. The run folder keeps a copy either way. */
  onOutput?: (output: ChildOutput) => void
  /**
   * Checks the parent runs after a test's body, keyed by test id (`testId(file, title)`) or by file, POSIX and
   * relative to the root as `run.started` lists it. A file's checks apply to every test collected from it, and
   * come before a test's own. A test passes only if its checks pass. A key that names no selected test and no
   * file a selected test comes from is a usage failure before any test runs.
   */
  hostChecks?: Readonly<Record<string, readonly HostCheck[]>>
  /**
   * Required AI checks the parent runs after a test's body and its host checks, on that attempt's pages, keyed as
   * `hostChecks` are. Each has an id that never changes, its criteria, its evidence and, optionally, its judge. Test
   * code cannot skip, weaken or answer one. A key that names no selected test, a judge the config lacks or an app a
   * test does not use is a usage failure before any test runs.
   */
  hostEvaluations?: Readonly<Record<string, readonly HostEvaluation[]>>
  /**
   * The owner this run's browser sessions count against and the budget they come from. Each attempt reserves a session
   * for each of its apps, all at once, before its first action, and waits for them in turn, at most `waitMs`; one that
   * gets none does not run. Absent: sessions are not counted, and the browser pool works as before.
   */
  sessions?: SessionOptions
  /**
   * Preparation and cleanup the parent runs for each attempt, keyed as `hostChecks` are. A preparation runs once the
   * attempt holds its browsers, locks and sessions and before it opens a page; one that fails, does not answer in time
   * or answers what Retest cannot read ends the attempt with `setup_failed`, and the body never runs. Each cleanup runs
   * once the attempt is over, within its own time, and its failure is reported beside the attempt's, never in its place.
   */
  prepare?: HostPreparations
  /**
   * The requirement version the host's checks belong to, and, once frozen, each check's fingerprint. With it, every host
   * check needs an id, and a check whose content differs from its frozen fingerprint is refused by name before any test
   * runs.
   */
  requirement?: Requirement
  /** Each app's build as the host knows it, such as a commit or an image digest, by app name. Each attempt records it. */
  appBuilds?: Readonly<Record<string, string>>
  /** The test process's whole environment. Absent: the parent's, without the variables secrets read. */
  testEnvironment?: Readonly<Record<string, string>>
  /**
   * Where the run records the tests it did not pass, which `--last-failed` reads: a path, resolved from the
   * current directory as `outputDir` is, or false to record nothing. Absent: `.retest/last-run.json` under
   * `rootDir`.
   */
  lastRunFile?: string | false
  /**
   * Console, runtime error and network capture for this run, in the shape a config's `diagnostics` takes. Given, it
   * replaces the config's whole block. A strict policy is enforced by this process from what the pages did, whatever
   * the test code does; a required capture keeps a test from passing when its capture is not complete. A block that
   * cannot be read is a usage failure before any test runs.
   */
  diagnostics?: DiagnosticsConfig
  /**
   * Video recording for this run, in the shape a config's `recording` takes. Given, it replaces the config's whole block.
   * A block that cannot be read is a usage failure before any test runs. Absent, and without a config block, nothing is
   * recorded and no media process starts.
   */
  recording?: RecordingConfig
  /**
   * Where a stand-in recorder is, for a test that passes its own start. A run records with Playwright's own ffmpeg,
   * and one without it records nothing and says why in every recording's evidence; no test's outcome changes.
   */
  media?: MediaLocation
}

/**
 * Where the recorder's ffmpeg is: `ffmpeg`, or `executable` when absent. A run that records nothing never reads it.
 */
export type MediaLocation = { readonly executable: string; readonly ffmpeg?: string }

export type ChildOutput = { file: string; stream: 'stdout' | 'stderr'; text: string }

/**
 * `config` gives each test its apps and variants, and checks them, as a run from it would; without it, collection
 * is milestone 1's.
 */
export type CollectOptions = {
  files: string[]
  rootDir: string
  timeouts: Pick<Timeouts, 'collection'>
  config?: LoadedConfig
  selection?: Selection
}

/**
 * What collection found in one file. A file that failed collection has a failure and no tests; one whose
 * process failed after its tests were collected keeps them, with a failure.
 */
export type CollectedFile = { file: string; collection: 'ok' | 'failed'; failure?: Failure; tests: CollectedTest[] }

/** Every selected file, in order. Collecting never launches a browser. */
export type CollectResult = { files: CollectedFile[] }
