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
