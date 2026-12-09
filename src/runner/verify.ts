import type { ExitCode } from '../protocol/events.ts'
import type { TestResult } from '../protocol/result.ts'
import type { VerifyMutant, VerifyMutantName, VerifyResult, VerifyTest } from '../protocol/verify.ts'
import type { Reporter } from '../reporters/reporter.ts'
import type { RunApps, RunOptions } from './contract.ts'
import type { AttemptFacts, Mutant, Watch } from './mutants.ts'
import { join } from 'node:path'
import { elapsedMs, monotonicClock } from '../protocol/deadline.ts'
import { verifyMutantNames } from '../protocol/verify.ts'
import { mutantWaitMs, mutationKey } from './mutants.ts'
import { interruptedExitCode } from './outcome.ts'
import { runMutated } from './run.ts'

/** A run's options, and the mutants to run: both when absent. */
export type VerifyOptions = RunOptions & { readonly mutations?: readonly VerifyMutantName[] }

/**
 * Proves that a test that passes fails when the app breaks. A strict baseline runs the tests as `runFiles` would, with
 * `reporters`, and notes what each attempt's body did. Then each test that passed cleanly on browser targets runs once
 * for each mutant it gives something to break: its last write request answered with 500 (`network-fail`), or its last
 * input step before a page check sending nothing (`skip-action`). Each mutant is a run of its own, with no retry and no
 * reporter, in the run folder's `mutants` folder, so a mutant attempt is never a result of the baseline.
 *
 * @example const result = await verifyFiles(options, [reporter])
 */
export function verifyFiles(options: VerifyOptions, reporters: readonly Reporter[] = []): Promise<VerifyResult> {
  return verifyWith(options, reporters)
}

/** As `verifyFiles`, with the first run's pages watched for `retest score` (score-page.ts). `/runner` does not export it. */
export async function verifyWith(options: VerifyOptions, reporters: readonly Reporter[], watch?: Watch): Promise<VerifyResult> {
  const startedAt = monotonicClock()
  const { mutations = verifyMutantNames, ...runOptions } = options
  const { onOutput: _shownInBaseline, ...quiet } = runOptions
  const facts = new Map<string, AttemptFacts>()
  const baseline = await runMutated({ ...runOptions, strict: true }, reporters, { facts, ...(watch === undefined ? {} : { watch }) })
  const tests = baseline.files.flatMap((file) => file.tests).filter((test) => test.setup !== true && test.status !== 'skipped' && onBrowsers(test, options.apps))
  const clean = tests.filter((test) => test.status === 'passed' && test.warning === undefined)
  const outcomes = new Map<string, VerifyMutant>()
  let erred = false
  for (const name of mutations) {
    if (options.signal.aborted) break
    const mutants = new Map(clean.flatMap((test) => mutantOf(name, facts.get(keyOf(test)), options.timeouts.assertion).map((mutant) => [keyOf(test), mutant] as const)))
    if (mutants.size === 0) continue
    const lastFailed = clean.filter((test) => mutants.has(keyOf(test))).map((test) => ({ testId: test.testId, ...(test.variantKey === undefined ? {} : { variantKey: test.variantKey }), status: 'failed' as const }))
    const run = await runMutated({ ...quiet, outputDir: join(options.outputDir, 'mutants', name), selection: { ...options.selection, lastFailed }, retries: 0, lastRunFile: false }, [], { mutants })
    const ran = new Map(run.files.flatMap((file) => file.tests).map((test) => [keyOf(test), test] as const))
    for (const [key, mutant] of mutants) {
      const result = ran.get(key)
      const outcome = result?.status === 'passed' ? 'survived' : result?.status === 'failed' ? 'killed' : undefined
      if (result === undefined || outcome === undefined) erred = true
      else outcomes.set(`${name}\n${key}`, { name, outcome, subject: mutant.subject, durationMs: result.durationMs })
    }
  }
  const verified = tests.map((test) => verifiedTest(test, mutations.flatMap((name) => mutantResult(name, outcomes.get(`${name}\n${keyOf(test)}`), facts.get(keyOf(test))))))
  const all = verified.flatMap((test) => test.mutants)
  const count = (outcome: VerifyMutant['outcome']): number => all.filter((mutant) => mutant.outcome === outcome).length
  const totals = { tests: verified.length, killed: count('killed'), survived: count('survived'), notApplicable: count('not_applicable') }
  const exitCode = options.signal.aborted ? interruptedExitCode(options.signal) : exitOf(baseline.exitCode, totals.survived, erred)
  return { exitCode, durationMs: elapsedMs(startedAt), tests: verified, totals }
}

function keyOf({ testId, variant }: TestResult): string {
  return mutationKey(testId, variant)
}

// The mutant of a name a test's baseline gives something to break, if any, with its checks' wait.
function mutantOf(name: VerifyMutantName, facts: AttemptFacts | undefined, assertionMs: number): Mutant[] {
  if (facts === undefined) return []
  const checkWaitMs = mutantWaitMs(assertionMs, facts.longestCheckMs)
  if (name === 'network-fail') return facts.write === undefined ? [] : [{ name, ...facts.write, checkWaitMs }]
  return facts.input === undefined ? [] : [{ name, ...facts.input, checkWaitMs }]
}

// A mutant that ran, one the test gave nothing to break, or none for a mutant whose attempt ended in an error.
function mutantResult(name: VerifyMutantName, ran: VerifyMutant | undefined, facts: AttemptFacts | undefined): VerifyMutant[] {
  if (ran !== undefined) return [ran]
  if (facts === undefined || mutantOf(name, facts, 0).length > 0) return []
  return [{ name, outcome: 'not_applicable' }]
}

// The test's identity as its result gives it, its baseline, and its mutants once the baseline passed cleanly.
function verifiedTest(test: TestResult, mutants: VerifyMutant[]): VerifyTest {
  const { testId, name, location, describePath, variant, status, warning } = test
  const baseline = status === 'passed' ? (warning === undefined ? 'passed' : 'warned') : status === 'failed' || status === 'unsteady' ? 'failed' : 'error'
  return {
    testId,
    name,
    location,
    ...(describePath === undefined ? {} : { describePath }),
    ...(variant === undefined ? {} : { variant }),
    baseline,
    ...(warning === undefined ? {} : { warning: warning.reason }),
    ...(test.rawAccess === undefined ? {} : { raw: true as const }),
    mutants: baseline === 'passed' ? mutants : [],
  }
}

// Every app of the test runs on a browser target, Electron apart; a run without a config runs on one browser.
function onBrowsers({ variant }: TestResult, apps: RunApps): boolean {
  if (apps.kind === 'browser') return true
  return Object.entries(variant ?? {}).every(([app, target]) => {
    const loaded = apps.config.apps.get(app)?.targets.get(target)
    return loaded !== undefined && 'browser' in loaded && loaded.browser !== 'electron'
  })
}

// The baseline's own code first, then 1 for a survivor, then 2 for a mutant attempt that ended in an error.
function exitOf(baseline: ExitCode, survived: number, erred: boolean): ExitCode {
  if (baseline !== 0) return baseline
  if (survived > 0) return 1
  return erred ? 2 : 0
}
