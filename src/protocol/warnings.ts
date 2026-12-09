import type { EvaluationRecord } from './evaluation.ts'
import type { TestStatus } from './events.ts'
import type { FailureDetail, SourceLocation } from './failures.ts'
import { failureDetailSchema, sourceLocationSchema } from './failures.ts'
import { formatLine } from './location.ts'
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
 * Why a test proved nothing: it made no check at all, none of its checks looked at the page, since a value the test
 * holds and an AI check's answer are not a look the runner judged, every check of the page passed on a locator that
 * matched nothing in the whole test (`never_matched`), or every check of the page read a page the test made up with a
 * route, or passed on nothing (`made_up_page`), or only its hooks and fixtures checked the page (`hook_checks`), or a
 * check passed before the app answered the test's input, and no longer holds after the answer (`stale_check`).
 */
export type MustCheckReason = 'no_checks' | 'page_not_checked' | 'never_matched' | 'made_up_page' | 'hook_checks' | 'stale_check'

/** Why a test with no check of the page proved nothing. */
export type UncheckedReason = Extract<MustCheckReason, 'no_checks' | 'page_not_checked' | 'hook_checks'>

/**
 * A passed check of the page that proved nothing about the app: it read a page whose main document a route of the test
 * answered (`route`, the route's pattern as the record writes it, and `address`, the document's origin and path), it
 * passed on a locator that matched nothing at any point in the test, as `toBeHidden()` on a misspelt test id does
 * (`neverMatched`, the locator as the record writes it), or both. `location` is the check's line.
 */
export type HollowCheck =
  | { readonly route: string; readonly address: string; readonly neverMatched?: string | undefined; readonly location?: SourceLocation | undefined }
  | { readonly route?: undefined; readonly address?: undefined; readonly neverMatched: string; readonly location?: SourceLocation | undefined }

/** The rule a test that proved nothing breaks. */
export const mustCheckRule: 'R2' = trustRules.R2.id

const reasonSentences: Readonly<Record<UncheckedReason, string>> = {
  no_checks: 'No check ran in this test.',
  page_not_checked: 'Nothing in this test checked the page.',
  hook_checks: 'Only a hook or a fixture checked the page.',
}

/** What to do about a test that proved nothing. */
const mustCheckAdvice = 'Add an expect() on the page for what the person should see at the end.'

/** What a report says of the tests that passed with a rule's warning, when those are all the warned tests. */
export const warnedTestsNote = 'Retest does not accept these tests as proof.'

/**
 * The warning a test that passed and proved nothing carries, at the test's own place.
 *
 * @example mustCheckWarning('no_checks').message // 'Warning: R2 must-check\nNo check ran in this test.\nAdd an expect() on the page for what the person should see at the end.'
 */
export function mustCheckWarning(reason: UncheckedReason, location?: SourceLocation): TestWarning {
  const message = ruleMessage(mustCheckRule, 'warning', { happened: reasonSentences[reason], todo: reason === 'hook_checks' ? 'Add an expect() in the test itself.' : mustCheckAdvice })
  return { rule: mustCheckRule, reason, message, ...(location === undefined ? {} : { location }) }
}

/**
 * The warning a test that passed carries when every check of the page it made proved nothing about the app: each passed
 * on a locator that matched nothing at any point in the test, or read a page the test's own route answered. It says what
 * Retest saw, each locator and each route with the address it answered once, with the line of the first check that met
 * it, then why that matters and what to do; `details` lists them for a program, one to a line.
 *
 * @example hollowChecksWarning([{ neverMatched: "getByTestId('eror-banner')", location }]).message
 * // "Warning: R2 must-check\nEvery check of the page in this test passed on a locator that matched nothing: getByTestId('eror-banner') matched nothing at any point in this test (checkout.retest.ts:14). A check on a locator that matches nothing passes whatever the app does.\nCheck the spelling, or first check that it is there."
 */
export function hollowChecksWarning(hollow: readonly HollowCheck[], location?: SourceLocation): TestWarning {
  const neverMatched = firstOfEach(hollow.flatMap((check) => (check.neverMatched === undefined ? [] : [{ name: check.neverMatched, location: check.location }])))
  const madeUp = firstOfEach(hollow.flatMap((check) => (check.route === undefined ? [] : [{ name: `${check.route} ${check.address}`, route: check.route, address: check.address, location: check.location }])))
  const requestsOnly = neverMatched.length > 0 && neverMatched.every(({ name }) => /^(not\.)?toHaveSent\(/.test(name))
  const unmatched = neverMatched.map(({ name, location: at }) => `${name} matched ${requestsOnly ? 'no request' : 'nothing'} at any point in this test${lineOf(at)}`)
  const served = madeUp.map(({ route, address, location: at }) => `the test's route for ${route} answered ${address}${lineOf(at)}`)
  const reason: MustCheckReason = madeUp.length === 0 ? 'never_matched' : 'made_up_page'
  const words = madeUp.length === 0
    ? requestsOnly
      ? { lead: 'Every check of the page in this test matched no request', why: 'A check that matches no request passes whatever the app does.', todo: 'Check the spelling, or also check what the page shows.' }
      : { lead: 'Every check of the page in this test passed on a locator that matched nothing', why: 'A check on a locator that matches nothing passes whatever the app does.', todo: 'Check the spelling, or first check that it is there.' }
    : neverMatched.length === 0
      ? { lead: "Every check of the page in this test read a page the test's own route answered", why: "A check of a page the test's own route answered passes whatever the app does.", todo: 'Check a page the app serves, and route only the requests that page makes.' }
      : { lead: "Every check of the page in this test read a page the test's own route answered, or passed on a locator that matched nothing", why: 'Such a check passes whatever the app does.', todo: 'Check a page the app serves, and first check that what you look for is there.' }
  const happened = `${words.lead}: ${[...served, ...unmatched].join('; ')}. ${words.why}`
  const message = ruleMessage(mustCheckRule, 'warning', { happened, todo: words.todo })
  const lines = (values: readonly string[]): string => values.join('\n')
  const details = {
    ...(neverMatched.length === 0 ? {} : { neverMatched: lines(neverMatched.map(({ name }) => name)) }),
    ...(madeUp.length === 0 ? {} : { routes: lines(madeUp.map(({ route }) => route)), addresses: lines(madeUp.map(({ address }) => address)) }),
  }
  return { rule: mustCheckRule, reason, message, ...(location === undefined ? {} : { location }), details }
}

/** The warning of a check that passed before the app answered a request the test's input sent, and fails after the answer. */
export function staleCheckWarning({ matcher, location, request, shows }: { matcher: string; location?: SourceLocation | undefined; request: string; shows: string }): TestWarning {
  const happened = `The check ${matcher}${lineOf(location)} passed before the app answered ${request}. After the answer: ${shows}`
  const message = ruleMessage(mustCheckRule, 'warning', { happened, todo: 'Check for what the answer changes.' })
  return { rule: mustCheckRule, reason: 'stale_check' satisfies MustCheckReason, message, ...(location === undefined ? {} : { location }), details: { request } }
}

// Each name once, at the place it was first met.
function firstOfEach<T extends { readonly name: string }>(found: readonly T[]): T[] {
  const seen = new Set<string>()
  return found.filter(({ name }) => {
    if (seen.has(name)) return false
    seen.add(name)
    return true
  })
}

function lineOf(location: SourceLocation | undefined): string {
  return location === undefined ? '' : ` (${formatLine(location)})`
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
