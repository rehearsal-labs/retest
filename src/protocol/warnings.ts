import type { EvaluationRecord } from './evaluation.ts'
import type { TestStatus } from './events.ts'
import type { FailureDetail, SourceLocation } from './failures.ts'
import { failureDetailSchema, sourceLocationSchema } from './failures.ts'
import { ruleMessage, trustRules } from './rules.ts'
import { s, type Schema } from './schema.ts'

/**
 * Why a test that passed is not accepted as proof: the rule it did not meet, such as `R2`, why as a word a program reads,
 * such as `no_checks`, what the reports print, one line each (the rule, why, and what to do), the test's place, and what
 * else a kind of warning has to say. `rule` and `reason` are words, not a closed list, so a later kind of warning, as for a
 * test that stays green when its app is changed, is read by a reader of today without a change.
 */
export type TestWarning = {
  rule: string
  reason: string
  message: string
  location?: SourceLocation
  details?: Record<string, FailureDetail>
}

export const testWarningSchema: Schema<TestWarning> = s.object({
  rule: s.string(),
  reason: s.string(),
  message: s.string(),
  location: s.optional(sourceLocationSchema),
  details: s.optional(s.record(failureDetailSchema)),
})

/**
 * Why a test proved nothing: it made no check at all, or none of its checks looked at the page, since a value the test
 * holds and an AI check's answer are not a look the runner judged.
 */
export type MustCheckReason = 'no_checks' | 'page_not_checked'

/** The rule a test that proved nothing breaks. */
export const mustCheckRule: 'R2' = trustRules.R2.id

/** The rule's name, as the first line of its warning says it after the id. */
export const mustCheckName: string = trustRules.R2.name

const reasonSentences: Readonly<Record<MustCheckReason, string>> = {
  no_checks: 'There are no checks in this test.',
  page_not_checked: 'Nothing in this test checked the page.',
}

/** What to do about a test that proved nothing. */
export const mustCheckAdvice = 'Add an expect() on the page for what the person should see at the end.'

/** What a report says of the tests that passed with a rule's warning, when those are all the warned tests. */
export const warnedTestsNote = 'Retest does not accept these tests as proof.'

/**
 * The warning a test that passed and proved nothing carries, at the test's own place.
 *
 * @example mustCheckWarning('no_checks').message // 'Warning: R2 must-check\nThere are no checks in this test.\nAdd an expect() on the page for what the person should see at the end.'
 */
export function mustCheckWarning(reason: MustCheckReason, location?: SourceLocation): TestWarning {
  const message = ruleMessage(mustCheckRule, 'warning', { happened: reasonSentences[reason], todo: mustCheckAdvice })
  return { rule: mustCheckRule, reason, message, ...(location === undefined ? {} : { location }) }
}

/** A test as the warning readers take it: its status, its rule's warning, and its AI checks. */
type Warned = { readonly status: TestStatus; readonly warning?: TestWarning | undefined; readonly evaluations?: readonly Pick<EvaluationRecord, 'warning'>[] | undefined }

/**
 * A test's rule warning: why Retest passed it and does not accept it as proof. Only a test that passed carries one.
 *
 * @example testWarning({ status: 'passed', warning: mustCheckWarning('no_checks') })?.rule // 'R2'
 */
export function testWarning(test: Pick<Warned, 'warning'>): TestWarning | undefined {
  return test.warning
}

/**
 * Every warning a test that passed carries, in one place, as the reports print them: its rule's warning, line by line,
 * then each of its advisory AI checks that did not pass. A test with any other status has none: its failure says what
 * there is to say.
 *
 * @example warningLines({ status: 'passed', warning: mustCheckWarning('no_checks') })[0] // 'Warning: R2 must-check'
 */
export function warningLines(test: Warned): string[] {
  if (test.status !== 'passed') return []
  const rule = test.warning === undefined ? [] : test.warning.message.split('\n')
  return [...rule, ...(test.evaluations ?? []).flatMap((record) => (record.warning === undefined ? [] : [record.warning]))]
}

/**
 * Whether a test passed with a warning of either kind: a rule's, or an advisory AI check's that did not pass.
 *
 * @example isWarned({ status: 'passed', evaluations: [{ warning: 'The advisory AI check evaluation-1 failed.' }] }) // true
 */
export function isWarned(test: Warned): boolean {
  return warningLines(test).length > 0
}

/**
 * How many of the tests passed with a warning of either kind.
 *
 * @example countWarned([{ status: 'passed', warning: mustCheckWarning('no_checks') }, { status: 'passed' }]) // 1
 */
export function countWarned(tests: readonly Warned[]): number {
  return tests.filter(isWarned).length
}

/**
 * How many of the tests passed with a rule's warning, which Retest does not accept as proof.
 *
 * @example countRuleWarned([{ status: 'passed', warning: mustCheckWarning('no_checks') }]) // 1
 */
export function countRuleWarned(tests: readonly Warned[]): number {
  return tests.filter((test) => test.status === 'passed' && test.warning !== undefined).length
}

/**
 * What a report says of proof after the count of warned tests: that Retest does not accept the tests with a rule's
 * warning as proof, all of them or how many, or nothing when every warning is an advisory AI check's.
 *
 * @example proofNote({ ruleWarned: 1, warned: 3 }) // "Retest does not accept the 1 with a rule's warning as proof."
 */
export function proofNote({ ruleWarned, warned }: { ruleWarned: number; warned: number }): string | undefined {
  if (ruleWarned === 0) return undefined
  return ruleWarned === warned ? warnedTestsNote : `Retest does not accept the ${ruleWarned} with a rule's warning as proof.`
}
