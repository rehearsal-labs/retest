import type { EvaluationRecord } from '../protocol/evaluation.ts'
import type { SourceLocation } from '../protocol/failures.ts'
import type { HostCheckResult } from '../protocol/host-check.ts'
import { mustCheckWarning, type MustCheckReason, type TestWarning } from '../protocol/warnings.ts'

/**
 * The checks of a test's body that passed, as the runner wrote them: `page` it judged itself on a look it served, `value`
 * the test file's process judged on a value only it holds, such as `expect(1).toBe(1)`.
 */
export type BodyChecks = { readonly page: number; readonly value: number }

/** Everything an attempt checked, from the runner's own records: its body's checks, its host checks and its AI checks. */
export type AttemptChecks = {
  readonly body: BodyChecks
  readonly hostChecks: readonly HostCheckResult[]
  readonly evaluations: readonly EvaluationRecord[]
}

/**
 * Why an attempt that passed proved nothing, or nothing when it proved something. Only a check the runner judged on the
 * page proves something: a passed look the runner served the body, or a passed host check. A value check, and an AI
 * check that ran, whatever its answer, are checks that never looked at the page.
 *
 * @example unprovenReason({ body: { page: 0, value: 1 }, hostChecks: [], evaluations: [] }) // 'page_not_checked'
 */
export function unprovenReason(checks: AttemptChecks): MustCheckReason | undefined {
  const page = checks.body.page + checks.hostChecks.filter((check) => check.status === 'passed').length
  if (page > 0) return undefined
  const other = checks.body.value + checks.evaluations.filter((record) => record.verdict !== 'not_run' && record.verdict !== 'cancelled').length
  return other > 0 ? 'page_not_checked' : 'no_checks'
}

/**
 * The warning an attempt that passed carries when it proved nothing, at the test's own place, or nothing when it proved
 * something. Ask it only of an attempt that passed: a test that failed gets no warning on top.
 *
 * @example attemptWarning({ body: { page: 0, value: 0 }, hostChecks: [], evaluations: [] }, location)?.rule // 'R2'
 */
export function attemptWarning(checks: AttemptChecks, location: SourceLocation): TestWarning | undefined {
  const reason = unprovenReason(checks)
  return reason === undefined ? undefined : mustCheckWarning(reason, location)
}
