import type { TestRun } from '../api/test-run.ts'
import type { SourceLocation } from '../protocol/failures.ts'
import type { CheckRecord } from '../protocol/locator-checks.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'

export type AskCheckOptions = {
  run: TestRun
  stepId: string | undefined
  app: string
  /** The matcher and its arguments, which Retest's own process looks with and judges. */
  record: CheckRecord
  /** The element the matcher was called on; absent for a check of the page. */
  recipe: LocatorRecipe | undefined
  location: SourceLocation | undefined
  /** From `expect.soft`: a check that does not pass is recorded, and the test goes on. */
  soft: boolean
  /** The matcher's own `timeout`, which may shorten the assertion budget and never lengthens it. */
  timeoutMs?: number | undefined
}

/**
 * Has Retest's own process make a check of an app's page, and counts it. That process looks, judges each look and looks
 * again until the check passes or its time runs out, and writes the assertion; this process only says what to check and
 * for how long, and hears how it ended. A failure is thrown into the test, unless it is the check's own verdict under
 * `expect.soft`: then it is recorded, and the test goes on.
 */
export async function askCheck(options: AskCheckOptions): Promise<void> {
  const { run, app, record, recipe, location, stepId, soft } = options
  const answer = await run.requestCheck({ app, check: record, locator: recipe, timeoutMs: assertionTime(run, options.timeoutMs), location, stepId, soft })
  run.countAssertion()
  if (answer.ok) return
  if (answer.soft === true) return run.record(answer.failure)
  throw run.fail(answer.failure)
}

/**
 * How long an assertion may look: the assertion budget, or its own `timeout` when that is shorter, within what the
 * test has left.
 *
 * @example assertionTime(run, 2000) // 2000 when the assertion budget is 5000
 */
export function assertionTime(run: TestRun, ownMs: number | undefined): number {
  return run.assertionBudget(ownMs === undefined ? undefined : Math.min(ownMs, run.timeouts.assertion))
}
