import type { Failure } from '../../protocol/failures.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import { describeLocator } from '../../protocol/locator.ts'
import { ruleRefusal } from '../../protocol/rules.ts'
import { secretPlaceholder } from '../../protocol/secret.ts'

/** Where a fill bound to origins would have typed: the document's origin, or the one the page set off to open. */
export type Refusal = { origin: string; leaving: boolean }

/** What a fill carries that decides where its text may go: the secret it types, and the origins it is bound to. */
export type FillBinding = { readonly secret?: string | undefined; readonly allowedOrigins?: readonly string[] | undefined }

/**
 * The failure for a fill whose text would have reached an origin it is not bound to. The text was never typed.
 * An opaque origin, such as `about:blank`'s, arrives as `'null'`.
 *
 * @example originRefusal({ origin: 'https://evil.example', leaving: false }, { secret: 'password', allowedOrigins: ['https://app.example'] }, locator)
 */
export function originRefusal({ origin, leaving }: Refusal, intent: FillBinding, locator: LocatorRecipe): Failure {
  const text = intent.secret === undefined ? 'the text' : secretPlaceholder(intent.secret)
  const opaque = origin === 'null'
  const where = opaque ? 'a page with no web origin' : origin
  const allowed = [...new Set(intent.allowedOrigins ?? [])]
  const reason = leaving
    ? `the page started to open ${where} before Retest typed. Retest kept the page where it was and did not type ${text}.`
    : `the page is on ${where}, and ${allowed.length === 0 ? `no origin may take ${text}` : `${text} may be typed only on ${allowed.join(', ')}`}. Retest did not type it.`
  const details = { origin: opaque ? null : origin, ...(leaving ? { leaving } : {}) }
  // Lane C4: R1's form, shared by every web driver that words this refusal.
  return ruleRefusal('R1', { class: 'not_actionable', happened: `Could not fill ${describeLocator(locator)} with ${text}: ${reason}`, todo: originAdvice({ origin, leaving, opaque, secret: intent.secret }), details })
}

// What to do about a fill refused for its origin: wait for the page that was on its way, or allow the origin.
function originAdvice({ origin, leaving, opaque, secret }: { readonly origin: string; readonly leaving: boolean; readonly opaque: boolean; readonly secret: string | undefined }): string {
  if (leaving) return 'Wait for the page to finish opening the next address, then fill the field there.'
  if (opaque || secret === undefined) return 'Fill the field on a page of an origin it may be typed on.'
  return `Add ${origin} to secretOrigins.${secret} in the config if the secret belongs there.`
}
