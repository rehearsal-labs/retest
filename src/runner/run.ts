import type { CollectedTest } from '../protocol/events.ts'
import type { Failure } from '../protocol/failures.ts'
import type { RunResult } from '../protocol/result.ts'
import type { Reporter } from '../reporters/reporter.ts'
import type { LaunchBrowser } from './browser-pool.ts'
import type { CollectedFile, CollectOptions, CollectResult, RunOptions, Selection } from './contract.ts'
import type { KeepingRunOptions, KeptRun } from './held-page.ts'
import type { Mutation } from './mutants.ts'
import type { CollectedTests, Plan, PlannedTest } from './plan.ts'
import type { RunConfig } from './run-config.ts'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { judgeVariables } from '../evaluation/judges.ts'
import { withAlso } from '../protocol/failures.ts'
import { variantKey } from '../protocol/variant.ts'
import { relativePosixPath } from '../shared/posix-path.ts'
import { asOneRun } from '../shared/process-system.ts'
import { RunStore } from '../store/run-store.ts'
import { loadTests, missingFileFailure } from './load-tests.ts'
import { collectedTest, planTests } from './plan.ts'
import { fileProcessFailure, reportedErrors } from './process-failures.ts'
import { collectConfig } from './run-config.ts'
import { RunSession } from './run-session.ts'
import { abortGraceMs } from './running-test.ts'
import { scheduleRun } from './schedule.ts'
import { secretVariables } from './secrets.ts'
import { searchSetups } from './setup-search.ts'
import { TestFileProcess } from './test-file-process.ts'
import { collectionWorkers, mapInWorkers } from './workers.ts'

export { RunFolderError } from '../store/run-store.ts'

/**
 * Runs the tests in each file, up to `workers` files at once, and writes the run folder and `.retest/last-run.json`.
 * Throws `RunFolderError` when the output folder cannot be used; every other problem is part of the result. Every web
 * target runs on the Playwright driver.
 *
 * With `keep`, the run is of one test, and the page it failed on stays open past the run's end: the answer is the
 * result, final and written, beside the page held (`held-page.ts`).
 *
 * @example const result = await runFiles(options, [reporter])
 * @example const { result, held } = await runFiles({ ...options, keep: 'on-failure' }, [reporter])
 */
export function runFiles(options: KeepingRunOptions, reporters: readonly Reporter[]): Promise<KeptRun>
export function runFiles(options: RunOptions, reporters: readonly Reporter[]): Promise<RunResult>
export function runFiles(options: RunOptions | KeepingRunOptions, reporters: readonly Reporter[], ...rest: readonly unknown[]): Promise<RunResult | KeptRun> {
  // A JavaScript host written for 0.5.2 may still pass a browser launcher third, which no type stops; it is refused by
  // name, never ignored, since the run would start browsers the host did not.
  if (rest.some((argument) => argument !== undefined)) return Promise.reject(new TypeError(launcherRefused))
  return runWith(options, reporters, undefined)
}

const launcherRefused = 'runFiles takes two arguments, the options and the reporters: Retest starts every browser through Playwright, and takes no browser launcher of your own since 0.6.0. Remove the third argument (docs/migrating-to-0.6.md).'

/**
 * Runs as `runFiles` does, with each browser started by `launch` in the Playwright driver's place: Retest's own tests
 * pass a stand-in browser here. `/runner` does not export it.
 *
 * @example const result = await runFilesWith(options, [reporter], fakeLauncher().launch)
 */
export function runFilesWith(options: KeepingRunOptions, reporters: readonly Reporter[], launch: LaunchBrowser): Promise<KeptRun>
export function runFilesWith(options: RunOptions, reporters: readonly Reporter[], launch: LaunchBrowser): Promise<RunResult>
export function runFilesWith(options: RunOptions | KeepingRunOptions, reporters: readonly Reporter[], launch: LaunchBrowser): Promise<RunResult | KeptRun> {
  return runWith(options, reporters, launch)
}

/** Runs as `runFiles` does, with `launch` when given, and with verify's part in the run when given (verify.ts). */
export function runWith(options: RunOptions, reporters: readonly Reporter[], launch: undefined, mutation: Mutation): Promise<RunResult>
export function runWith(options: RunOptions | KeepingRunOptions, reporters: readonly Reporter[], launch: LaunchBrowser | undefined): Promise<RunResult | KeptRun>
export async function runWith(options: RunOptions | KeepingRunOptions, reporters: readonly Reporter[], launch: LaunchBrowser | undefined, mutation?: Mutation): Promise<RunResult | KeptRun> {
  const store = RunStore.create(options.outputDir)
  try {
    const session = new RunSession({ options, reporters, ...(launch === undefined ? {} : { launch }), store, ...(keeps(options) ? { keep: options.keep } : {}), ...(mutation === undefined ? {} : { mutation }) })
    const result = await asOneRun(() => session.run())
    if (!keeps(options)) return result
    const handed = await session.handOver()
    return 'held' in handed ? { result, held: handed.held } : { result, notHeld: handed.notHeld }
  } finally {
    store.close()
  }
}

/**
 * Loads each file in its own process, as many at once as the machine has cores, and lists the tests it declares in
 * the order the files were given, checked as a run would check them: with a config, each test's apps and variants,
 * its tags and states, and the setups a run would take from the project's other test files, which follow the files
 * given. A file whose process fails after its tests were collected, as
 * on an error it throws then, keeps its tests and fails, as in a run. With a selection, only the tests and
 * variants a run would start are listed, setups they need included. Never launches a browser.
 *
 * @example const { files } = await collectFiles({ files: ['tests/tasks.retest.ts'], rootDir: '/work', timeouts })
 */
export async function collectFiles(options: CollectOptions): Promise<CollectResult> {
  const rootDir = resolve(options.rootDir)
  const config = collectConfig(options.config)
  const processFailures = new Map<string, Failure>()
  // A file's process never sees the variables the secrets and the judges' credentials are read from, as in a run.
  const hiddenVariables = [...secretVariables(options.config?.secrets ?? new Map()), ...judgeVariables(options.config?.evaluation)]
  const collect = async (file: string): Promise<CollectedTests> => {
    const { collected, processFailure } = await collectFile({ file, rootDir, timeoutMs: options.timeouts.collection, hiddenVariables })
    if (processFailure !== undefined) processFailures.set(file, processFailure)
    return collected
  }
  const files = options.files.map((file) => relativePosixPath(rootDir, resolve(rootDir, file)))
  const collected = await mapInWorkers(files, collectionWorkers(undefined), collect)
  const search = options.config === undefined ? undefined : await searchSetups({ rootDir, collected, collect })
  const plan = planTests(collected, config, search)
  const kept = options.selection === undefined ? undefined : scheduledVariants(plan, options.selection, config.variants)
  return {
    files: plan.files.map((file): CollectedFile => {
      if (!file.ok) return { file: file.file, collection: 'failed', failure: file.failure, tests: [] }
      const tests = file.tests.flatMap((test) => listed(test, config, kept))
      const problem = processFailures.get(file.file)
      return problem === undefined ? { file: file.file, collection: 'ok', tests } : { file: file.file, collection: 'ok', failure: problem, tests }
    }),
  }
}

// A run asked to keep a page: one whose options name `keep`, which then answers with a `KeptRun`.
function keeps(options: RunOptions | KeepingRunOptions): options is KeepingRunOptions {
  return 'keep' in options
}

type Loaded = { collected: CollectedTests; processFailure?: Failure }

type CollectFile = { file: string; rootDir: string; timeoutMs: number; hiddenVariables: readonly string[] }

async function collectFile({ file, rootDir, timeoutMs, hiddenVariables }: CollectFile): Promise<Loaded> {
  if (!existsSync(resolve(rootDir, file))) return { collected: { file, ok: false, failure: missingFileFailure(file) } }
  const child = TestFileProcess.spawn(hiddenVariables.length === 0 ? {} : { hiddenVariables })
  try {
    const loaded = await loadTests(child, { file, rootDir, timeoutMs })
    const closed = await child.close(abortGraceMs)
    if (!loaded.ok) return { collected: { file, ok: false, failure: withAlso(loaded.failure, reportedErrors(file, child.errors)) } }
    const problem = fileProcessFailure({ file, closed, errors: child.errors, killed: child.killed, exitRecorded: false })
    const collected: CollectedTests = { file, ok: true, tests: loaded.tests }
    return problem === undefined ? { collected } : { collected, processFailure: problem }
  } finally {
    await child.kill()
  }
}

// The variants of each test a run with this selection would choose, by test id, skipped tests included.
function scheduledVariants(plan: Plan, selection: Selection, variants: boolean): Map<string, Set<string>> {
  const kept = new Map<string, Set<string>>()
  const schedule = scheduleRun(plan, selection, variants)
  for (const attempt of [...schedule.visits.flatMap((visit) => visit.attempts), ...schedule.skipped]) {
    const keys = kept.get(attempt.test.testId) ?? new Set()
    kept.set(attempt.test.testId, keys.add(variantKey(attempt.targets)))
  }
  return kept
}

function listed(test: PlannedTest, config: RunConfig, kept: ReadonlyMap<string, ReadonlySet<string>> | undefined): CollectedTest[] {
  if (kept === undefined) return [collectedTest(test, config)]
  const keys = kept.get(test.testId)
  if (keys === undefined) return []
  return [collectedTest({ ...test, variants: test.variants.filter((variant) => keys.has(variantKey(variant))) }, config)]
}
