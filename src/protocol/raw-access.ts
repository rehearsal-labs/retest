import type { TestStatus } from './events.ts'
import type { Failure, SourceLocation } from './failures.ts'
import { failureSchema } from './failures.ts'
import { s, type Schema } from './schema.ts'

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
export const rawSecretRule = 'R1'

/**
 * The refusal of a secret, an inbox's code or a link that carries a token, in a test with raw Playwright access: such a
 * test holds Playwright's page and can read every field and address, so Retest types and opens none of them there (R1).
 * `what` names it as the test wrote it. Refused before any value is read.
 *
 * @example rawTestSecret("secret('password')").message // "secret('password') is refused: this test has raw Playwright access, …"
 */
export function rawTestSecret(what: string): Failure {
  const message = `${what} is refused: this test has raw Playwright access, and a test that holds Playwright's page can read every field and address. Retest types no secret there. Type it in a test without { raw: true }.`
  return { class: 'usage', message, details: { rule: rawSecretRule } }
}

/**
 * The refusal of `page.raw()` in a test that did not ask for raw access in its declaration.
 *
 * @example rawNotDeclared().message // 'page.raw() needs raw Playwright access, which this test did not ask for. …'
 */
export function rawNotDeclared(): Failure {
  return { class: 'usage', message: `page.raw() needs raw Playwright access, which this test did not ask for. Give the test { raw: true } in its options: test(name, { raw: true }, fn).` }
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

/** The key of `details` that marks a test that used raw Playwright access. */
export const rawAccessKey = 'rawAccess'

/** The first line of the stamp, as every report shows it. */
export const rawAccessTitle = 'Warning: raw Playwright access used'

/** What a test that used raw access loses (D32), in one sentence. */
export const rawAccessLosses =
  "This test held Playwright's own page, so Retest let it answer dialogs and keep windows itself (R8), typed no secret in it, and recorded what the page did, not each call the test made through Playwright."

/** What to do about it. */
export const rawAccessAdvice = "Use Retest's own page where it can do the job, and keep raw access for the rest."

/**
 * The stamp of a test that used raw access and passed, which its result carries where a failure would be: a warning, so
 * the test still reads as passed to a reader that knows nothing of it, and every report shows it as a warning.
 *
 * @example rawAccessWarning().message.split('\n')[0] // 'Warning: raw Playwright access used'
 */
export function rawAccessWarning(location?: SourceLocation): Failure {
  const message = [rawAccessTitle, rawAccessLosses, rawAccessAdvice].join('\n')
  return { class: 'unsupported', message, ...(location === undefined ? {} : { location }), details: { [rawAccessKey]: true } }
}

/**
 * A test's failure, or a passed test's warning, as its result carries it once the test used raw access. A passed test
 * carries the stamp, before any warning it had, such as R2's. Any other test keeps its own failure, class and words, with
 * `details.rawAccess` set. A test with no failure at all, as one that failed only in its cleanup, has nowhere to carry it.
 *
 * @example withRawAccess(undefined, 'passed')?.details?.['rawAccess'] // true
 */
export function withRawAccess(shown: Failure | undefined, status: TestStatus, location?: SourceLocation): Failure | undefined {
  if (status === 'passed' && shown === undefined) return rawAccessWarning(location)
  if (shown === undefined) return undefined
  const details = { ...shown.details, [rawAccessKey]: true }
  if (status !== 'passed') return { ...shown, details }
  return { ...shown, message: `${rawAccessWarning().message}\n${shown.message}`, details }
}

/**
 * Whether a test's result says it used raw Playwright access.
 *
 * @example rawAccessUsed({ failure: rawAccessWarning() }) // true
 */
export function rawAccessUsed(test: { readonly failure?: Failure | undefined }): boolean {
  return test.failure?.details?.[rawAccessKey] === true
}
