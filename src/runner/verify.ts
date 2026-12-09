import type { ExitCode } from '../protocol/events.ts'
import type { TestResult } from '../protocol/result.ts'
import type { VerifyMutant, VerifyMutantName, VerifyResult, VerifyTest } from '../protocol/verify.ts'
import type { Reporter } from '../reporters/reporter.ts'
import type { RunOptions } from './contract.ts'
import type { AttemptFacts, Mutant, Mutation, Watch } from './mutants.ts'
import { join } from 'node:path'
import { elapsedMs, monotonicClock } from '../protocol/deadline.ts'
import { verifyMutantNames } from '../protocol/verify.ts'
import { mutantWaitMs, mutationKey } from './mutants.ts'
import { interruptedExitCode } from './outcome.ts'
import { runWith } from './run.ts'

/**
 * A run's options, and the mutants to run: both when absent. A first run that rewrote baselines, repeated tests or ran a
 * share of them would not be the run the mutants are measured against, so those options are not taken.
 */
export type VerifyOptions = Omit<RunOptions, 'updateScreenshots' | 'updateSnapshots' | 'repeatEach' | 'shard'> & { readonly mutations?: readonly VerifyMutantName[] }

/**
 * Proves that a test that passes fails when the app breaks. A strict first run with no retry runs the tests on every
 * target as `runFiles` would, with `reporters`, and notes what each attempt's body did. Then each test that passed
 * cleanly runs once for each mutant it gives something to break: its last write request answered with 500
 * (`network-fail`), on a page whose driver sees its requests, or its last input step before a page check sending
 * nothing (`skip-action`). Each mutant is a run of its own, with no retry and no reporter, in the run folder's `mutants`
 * folder, so a mutant attempt is never a result of the first run.
 *
 * @example const result = await verifyFiles(options, [reporter])
 */
export function verifyFiles(options: VerifyOptions, reporters: readonly Reporter[] = []): Promise<VerifyResult> {
  return verifyWith(options, reporters)
}

/** As `verifyFiles`, with the first run's pages watched for `retest score` (score-page.ts). `/runner` does not export it. */
export async function verifyWith(options: VerifyOptions, reporters: readonly Reporter[], watch?: Watch): Promise<VerifyResult> {
  const startedAt = monotonicClock()
  const { mutations: named = verifyMutantNames, ...runOptions } = options
  const { onOutput: _shownInFirstRun, ...quiet } = runOptions
  const mutations = verifyMutantNames.filter((name) => named.includes(name))
  const first: Mutation = { facts: new Map(), ...(watch === undefined ? {} : { watch }) }
  const baseline = await runWith({ ...runOptions, strict: true, retries: 0 }, reporters, undefined, first)
  const tests = baseline.files.flatMap((file) => file.tests).filter((test) => test.setup !== true && test.status !== 'skipped')
  const clean = tests.filter((test) => test.status === 'passed' && test.warning === undefined)
  const outcomes = new Map<string, VerifyMutant>()
  for (const name of mutations) {
    if (options.signal.aborted) break
    const mutants = new Map<string, Mutant>()
    for (const key of clean.map(keyOf)) {
      const mutant = mutantOf(name, first.facts.get(key), options.timeouts.assertion)
      if (mutant === undefined) outcomes.set(`${name}\n${key}`, { name, outcome: 'not_applicable' })
      else mutants.set(key, mutant)
    }
    if (mutants.size === 0) continue
    const lastFailed = clean.filter((test) => mutants.has(keyOf(test))).map((test) => ({ testId: test.testId, ...(test.variantKey === undefined ? {} : { variantKey: test.variantKey }), status: 'failed' as const }))
    const mutated: Mutation = { facts: new Map(), mutants }
    const run = await runWith({ ...quiet, outputDir: join(options.outputDir, 'mutants', name), selection: { ...options.selection, lastFailed }, retries: 0, lastRunFile: false }, [], undefined, mutated)
    const results = new Map(run.files.flatMap((file) => file.tests).map((test) => [keyOf(test), test] as const))
    for (const [key, { subject }] of mutants) {
      const result = results.get(key)
      const { outcome, message } = verdict(name, result, mutated.facts.get(key))
      outcomes.set(`${name}\n${key}`, { name, outcome, subject, ...(result === undefined ? {} : { durationMs: result.durationMs }), ...(message === undefined ? {} : { message }) })
    }
  }
  const verified = tests.map((test) => verifiedTest(test, mutations.flatMap((name) => outcomes.get(`${name}\n${keyOf(test)}`) ?? [])))
  const all = verified.flatMap((test) => test.mutants)
  const count = (outcome: VerifyMutant['outcome']): number => all.filter((mutant) => mutant.outcome === outcome).length
  const totals = { tests: verified.length, killed: count('killed'), survived: count('survived'), notApplicable: count('not_applicable'), error: count('error') }
  const exitCode = options.signal.aborted ? interruptedExitCode(options.signal) : exitOf(baseline.exitCode, totals)
  return { exitCode, durationMs: elapsedMs(startedAt), tests: verified, totals }
}

function keyOf({ testId, variant }: TestResult): string {
  return mutationKey(testId, variant)
}

// The mutant of a name the first run's facts give, with its checks' wait and its subject, redacted with every secret the
// first run knew, or none when the test gave it nothing to break.
function mutantOf(name: VerifyMutantName, facts: AttemptFacts | undefined, assertionMs: number): Mutant | undefined {
  if (facts === undefined) return undefined
  const { write, input, redact } = facts
  const waitMs = mutantWaitMs(assertionMs, facts.longestWaitMs)
  if (name === 'network-fail') return write === undefined ? undefined : { name, ...write, subject: redact(`${write.request.method} ${write.request.path}`), waitMs }
  return input === undefined ? undefined : { name, position: input.position, line: input.line, subject: redact(input.step), waitMs }
}

// The failures a broken app can cause, the only ones that kill a mutant.
const killing: ReadonlySet<string> = new Set(['check_failed', 'host_check_failed', 'not_found', 'not_actionable', 'ambiguous', 'timeout'])

// Killed or survived only when the mutant acted, and killed only by a failure a broken app can cause, first seen after
// it acted, in the body. Anything else has no verdict, and says why.
function verdict(name: VerifyMutantName, result: TestResult | undefined, facts: AttemptFacts | undefined): Pick<VerifyMutant, 'outcome' | 'message'> {
  if (result === undefined) return { outcome: 'error', message: 'its attempt did not run' }
  const { failure } = result
  const ended = failure === undefined ? '' : `: ${failure.class}, ${failure.message.split('\n')[0] ?? ''}`
  if (facts?.acted !== true && failure !== undefined) return { outcome: 'error', message: `the test failed before the mutant acted${ended}` }
  if (facts?.acted !== true) return { outcome: 'error', message: name === 'network-fail' ? 'the test sent no such request while its body ran' : 'the test did not reach the step at its place' }
  if (result.status === 'passed') return { outcome: 'survived', ...(name === 'network-fail' && facts.sentOnly === true ? { message: "add status to toHaveSent(), so the check waits for the server's answer" } : {}) }
  if (failure !== undefined && killing.has(failure.class) && facts.failedFirst === undefined) return { outcome: 'killed' }
  return { outcome: 'error', message: `the test failed ${facts.failedFirst ?? 'in a way a broken app cannot cause'}${ended}` }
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

// The first run's own code first, then 1 for a survivor, then 2 for a mutant with no verdict.
function exitOf(baseline: ExitCode, { survived, error }: VerifyResult['totals']): ExitCode {
  if (baseline !== 0) return baseline
  if (survived > 0) return 1
  return error > 0 ? 2 : 0
}
