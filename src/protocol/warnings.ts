import type { TestStatus } from './events.ts'
import type { Failure, SourceLocation } from './failures.ts'

/**
 * Why a test proved nothing: it made no check at all, or none of its checks looked at the page, since a value the test
 * holds and an AI check's answer are not a look the runner judged.
 */
export type MustCheckReason = 'no_checks' | 'page_not_checked'

/** The rule a test that proved nothing breaks, as `details.rule` names it. */
export const mustCheckRule = 'R2'

/** The rule's name, as the first line of its warning says it after the id. */
export const mustCheckName = 'must-check'

const reasonSentences: Readonly<Record<MustCheckReason, string>> = {
  no_checks: 'There are no checks in this test.',
  page_not_checked: 'Nothing in this test checked the page.',
}

/** What to do about a test that proved nothing. */
export const mustCheckAdvice = 'Add an expect() on the page for what the person should see at the end.'

/** What a report says once about every test that passed with a warning. */
export const warnedTestsNote = 'Retest does not accept these tests as proof.'

/**
 * The warning a test that passed and proved nothing carries, at the test's own place: its rule, why, and what to do, one
 * per line, with the rule's id in `details.rule`. It keeps the class a test with no assertion had before it was a
 * warning, so a reader of the result that knows nothing of warnings still reads it.
 *
 * @example mustCheckWarning('no_checks').message // 'Warning: R2 must-check\nThere are no checks in this test.\nAdd an expect() on the page for what the person should see at the end.'
 */
export function mustCheckWarning(reason: MustCheckReason, location?: SourceLocation): Failure {
  const message = [`Warning: ${mustCheckRule} ${mustCheckName}`, reasonSentences[reason], mustCheckAdvice].join('\n')
  return { class: 'no_assertions', message, ...(location === undefined ? {} : { location }), details: { rule: mustCheckRule } }
}

/**
 * A test's warning: the failure a passed test carries. Retest passed the test and does not accept it as proof. A test
 * with any other status has no warning: its failure is its own, and a warning never softens it.
 *
 * @example testWarning({ status: 'passed', failure: mustCheckWarning('no_checks') })?.details?.rule // 'R2'
 */
export function testWarning(test: { readonly status: TestStatus; readonly failure?: Failure | undefined }): Failure | undefined {
  return test.status === 'passed' ? test.failure : undefined
}

/**
 * How many of the tests passed with a warning.
 *
 * @example countWarned([{ status: 'passed', failure: mustCheckWarning('no_checks') }, { status: 'passed' }]) // 1
 */
export function countWarned(tests: readonly { readonly status: TestStatus; readonly failure?: Failure | undefined }[]): number {
  return tests.filter((test) => testWarning(test) !== undefined).length
}
