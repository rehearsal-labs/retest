import type { EvaluationRecord } from './evaluation.ts'
import type { TestStatus } from './events.ts'
import type { Failure } from './failures.ts'
import { failureSchema } from './failures.ts'
import { s, type Schema } from './schema.ts'
import { ruleRefusal, trustRules } from './rules.ts'
import { isWarned, type TestWarning } from './warnings.ts'

// Raw Playwright access: a test declared with `{ raw: true }` takes Playwright's own page with `page.raw()`. Retest leaves
// the rare options of Playwright out on purpose (V13), and every refusal of one that raw access has ends with the same
// sentence, so a reader learns one way to turn it on. Every lane that refuses such a thing calls `rawAccessHas`.

/** How a test turns raw Playwright access on, in the words every refusal that points to it uses. */
export const rawAccessHowTo = 'give the test { raw: true } and call page.raw()'

/** The sentence a refusal ends with when raw Playwright access has `What`, as a type a type error can show. */
export type RawAccessHas<What extends string> = `Raw Playwright access has ${What}: ${typeof rawAccessHowTo}.`

/**
 * The sentence a refusal ends with when Retest leaves `what` out and raw Playwright access has it: it names the thing and
 * how to turn raw access on.
 *
 * @example rawAccessHas('page.on()') // 'Raw Playwright access has page.on(): give the test { raw: true } and call page.raw().'
 */
export function rawAccessHas<const What extends string>(what: What): RawAccessHas<What> {
  return `Raw Playwright access has ${what}: ${rawAccessHowTo}.`
}

/** The rule a secret in a test with raw access would break, as `details.rule` names it. */
export const rawSecretRule: 'R1' = trustRules.R1.id

/**
 * The refusal of a secret, an inbox's code or a link that carries a token, in a test with raw Playwright access: such a
 * test holds Playwright's page and can read every field and address, so Retest types and opens none of them there (R1).
 * `what` names it as the test wrote it. Refused before any value is read.
 *
 * @example rawTestSecret("secret('password')").message // "secret('password') is refused: this test has raw Playwright access, …"
 */
export function rawTestSecret(what: string): Failure {
  const happened = `${what} is refused: this test has raw Playwright access, and a test that holds Playwright's page can read every field and address. Retest types no secret there.`
  const todo = 'Sign in once in test.setup() and start the raw test from that state with { state }. Or type it in a test without { raw: true }.'
  return ruleRefusal(rawSecretRule, { class: 'usage', happened, todo })
}

/**
 * The refusal of `page.raw()` in a test that did not ask for raw access in its declaration.
 *
 * @example rawNotDeclared().message // 'page.raw() needs raw Playwright access, which this test did not ask for. …'
 */
export function rawNotDeclared(): Failure {
  return { class: 'usage', message: `page.raw() needs raw Playwright access, which this test did not ask for. Give the test { raw: true } in its options: test(name, { raw: true }, fn).` }
}

/**
 * The refusal of `raw()` on a window the page opened, which `page.popup()` gave the test. Playwright has no public handle
 * that names one page on two connections, and its place in the context's list moves when a page before it closes, so
 * Retest could hand out the wrong page; the test reaches the window from Playwright's page of the app instead.
 *
 * @example rawPopupRefusal().message // 'raw() is refused on a window the page opened. …'
 */
export function rawPopupRefusal(): Failure {
  return { class: 'usage', message: "raw() is refused on a window the page opened. Retest hands out Playwright's page for an app's own page only. Take the window from that page: waitForEvent('popup') or context().pages() on the page that page.raw() gives." }
}

/** The engines a raw test's browser can be: Playwright's three. */
export type RawEngine = 'chromium' | 'firefox' | 'webkit'

/**
 * The parent's answer to `page.raw()`: where the test's process connects to the browser launched for the test alone, and
 * which of Playwright's engines it is, or why the parent refused. The browser's first context is the app's own, and its
 * first page is the page Retest drives.
 */
export type RawAnswer = { ok: true; endpoint: string; engine: RawEngine } | { ok: false; failure: Failure }

export const rawAnswerSchema: Schema<RawAnswer> = s.union([
  s.object({ ok: s.literal(true), endpoint: s.string(), engine: s.enum(['chromium', 'firefox', 'webkit']) }),
  s.object({ ok: s.literal(false), failure: failureSchema }),
])

/**
 * What a test that used raw Playwright access loses (D32): `R7`, since its own typing through Playwright reaches the page
 * with no guard of Retest's behind it; `R8`, since the test can answer a dialog, keep a window or take a file picker
 * itself before Retest does; `calls`, since Retest records what the page did, not each call the test made through
 * Playwright; and `secrets`, since it is typed no secret.
 */
export type RawAccessLoss = 'R7' | 'R8' | 'calls' | 'secrets'

/**
 * The stamp of a test that used raw access, on its result and its `test.finished`: what it loses. A test whose browser
 * was never shared with its process has none. It is an optional key of schema version 1 (D127).
 */
export type RawAccessRecord = { loses: RawAccessLoss[] }

export const rawAccessRecordSchema: Schema<RawAccessRecord> = s.object({ loses: s.array(s.enum(['R7', 'R8', 'calls', 'secrets'])) })

/**
 * The stamp every test that used raw access carries: it loses all three.
 *
 * @example rawAccessStamp() // { loses: ['R7', 'R8', 'calls', 'secrets'] }
 */
export function rawAccessStamp(): RawAccessRecord {
  return { loses: ['R7', 'R8', 'calls', 'secrets'] }
}

/** The first line every report shows under a test that used raw access. */
export const rawAccessTitle = 'raw Playwright access used'

const lossWords: Readonly<Record<RawAccessLoss, string>> = {
  R7: "R7's guard let the test's own typing through Playwright reach the page",
  R8: 'R8 is not enforced for the dialogs, windows and file pickers the test took itself',
  calls: 'Retest recorded what the page did, not each call the test made through Playwright',
  secrets: 'the test was typed no secret',
}

/**
 * What a test that used raw access lost, in one sentence for a report.
 *
 * @example describeRawAccess(rawAccessStamp()) // "R7's guard let the test's own typing through Playwright reach the page; R8 is not enforced for the dialogs, windows and file pickers the test took itself; Retest recorded what the page did, not each call the test made through Playwright; and the test was typed no secret."
 */
export function describeRawAccess(record: RawAccessRecord): string {
  const words = record.loses.map((loss) => lossWords[loss])
  const last = words.pop()
  if (last === undefined) return 'Raw Playwright access was used.'
  const joined = words.length === 0 ? last : `${words.join('; ')}; and ${last}`
  return `${joined.charAt(0).toUpperCase()}${joined.slice(1)}.`
}

/**
 * Whether a test's result or `test.finished` says it used raw Playwright access.
 *
 * @example rawAccessUsed({ rawAccess: rawAccessStamp() }) // true
 */
export function rawAccessUsed(test: { readonly rawAccess?: RawAccessRecord | undefined }): boolean {
  return test.rawAccess !== undefined
}

/** A test as the reports read its pass: its status, its warnings and its raw access. */
type RawPassed = {
  readonly status: TestStatus
  readonly rawAccess?: RawAccessRecord | undefined
  readonly warning?: TestWarning | undefined
  readonly evaluations?: readonly Pick<EvaluationRecord, 'warning'>[] | undefined
}

/** What every report says of a test that passed with raw access (D151, ruling 1). */
export const rawPassWords = 'passed with raw access'

/** The mark every report draws for a test that passed with raw access, in place of a clean pass's tick. */
export const rawPassMark = '~'

/**
 * Whether a test passed with raw access, and with no warning: such a test is never a clean pass, and is counted apart.
 * A test with raw access that passed with a warning is counted with the warned tests, which say more.
 *
 * @example passedWithRawAccess({ status: 'passed', rawAccess: rawAccessStamp() }) // true
 */
export function passedWithRawAccess(test: RawPassed): boolean {
  return test.status === 'passed' && test.rawAccess !== undefined && !isWarned(test)
}

/**
 * How many of the tests passed with raw access and no warning.
 *
 * @example countRawPassed([{ status: 'passed', rawAccess: rawAccessStamp() }, { status: 'passed' }]) // 1
 */
export function countRawPassed(tests: readonly RawPassed[]): number {
  return tests.filter(passedWithRawAccess).length
}

/**
 * The sentence the block of tests that passed with raw access starts with. It is no rule's warning and does not say the
 * tests proved nothing: the line under each says what it did without.
 *
 * @example rawPassedSentence(2) // '2 tests passed with raw access.'
 */
export function rawPassedSentence(count: number): string {
  return `${count === 1 ? '1 test' : `${count} tests`} ${rawPassWords}.`
}
