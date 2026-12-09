import type { ExitCode } from './events.ts'
import type { TestResult } from './result.ts'

/** How `retest verify` breaks the app for a test that passed: its last write request fails, or its last input step before a check sends nothing. */
export type VerifyMutantName = 'network-fail' | 'skip-action'

export const verifyMutantNames: readonly VerifyMutantName[] = ['network-fail', 'skip-action']

/**
 * `killed`: the mutant acted and the test then failed its checks. `survived`: it acted and the test still passed.
 * `not_applicable`: the test gave the mutant nothing to break. `error`: no verdict, as the mutant never acted or the
 * test failed in a way a broken app cannot cause.
 */
export type VerifyOutcome = 'killed' | 'survived' | 'not_applicable' | 'error'

/** The reason word of a survivor: the test passed with the app broken. */
export const survivedReason = 'mutant_survived'

/**
 * One mutant of a test. `subject` is what it broke, redacted: `POST /api/tasks/:id`, or the step as `describeCommand`
 * words it. `message` says why an `error` has no verdict.
 */
export type VerifyMutant = { name: VerifyMutantName; outcome: VerifyOutcome; subject?: string; durationMs?: number; message?: string }

/**
 * A test as verify reports it: its identity as its result gives it, how its baseline ended, and its mutants, none when
 * the baseline did not pass cleanly. `warning` is the reason word of a warned baseline; `raw` marks a test that used raw
 * Playwright access.
 */
export type VerifyTest = Pick<TestResult, 'testId' | 'name' | 'location' | 'describePath' | 'variant'> & {
  baseline: 'passed' | 'failed' | 'error' | 'warned'
  warning?: string
  raw?: true
  mutants: VerifyMutant[]
}

/** What `verifyFiles` answers and `retest verify --json` prints. */
export type VerifyResult = {
  exitCode: ExitCode
  durationMs: number
  tests: VerifyTest[]
  /** `leftOut`: the tests on targets that are not browsers, which verify did not run. */
  totals: { tests: number; killed: number; survived: number; notApplicable: number; error: number; leftOut: number }
}
