import type { ExitCode } from './events.ts'
import type { TestResult } from './result.ts'

/** How `retest verify` breaks the app for a test that passed: its last write request fails, or its last input step before a check sends nothing. */
export type VerifyMutantName = 'network-fail' | 'skip-action'

export const verifyMutantNames: readonly VerifyMutantName[] = ['network-fail', 'skip-action']

/** `killed`: the test failed with the mutant in place. `survived`: it still passed. `not_applicable`: the test gave the mutant nothing to break. */
export type VerifyOutcome = 'killed' | 'survived' | 'not_applicable'

/** The reason word of a survivor: the test passed with the app broken. */
export const survivedReason = 'mutant_survived'

/** One mutant of a test. `subject` is what it broke, redacted: `POST /api/tasks`, or the step as `describeCommand` words it. */
export type VerifyMutant = { name: VerifyMutantName; outcome: VerifyOutcome; subject?: string; durationMs?: number }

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
  totals: { tests: number; killed: number; survived: number; notApplicable: number }
}
