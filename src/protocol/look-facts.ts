import { s, type Schema } from './schema.ts'

// Facts a look reads of the elements it found only when something asks for them. Every look reads the count, each
// match's text and visibility, and the one match's visibility, text, value, checked and enabled state. A read of the
// test's own (lane D6, C-069) needs one fact more, and its look asks for that fact alone. Only the Playwright driver
// reads them, in Playwright's own world; the runner refuses such a read on any other driver through the capability
// `elementReads`. Lane D2 asks the same look for the facts its checks need, under the same names.

/**
 * What a look reads besides what every look reads: the value of one of the one match's attributes (`attribute`, by
 * name), its `textContent`, its `innerText`, the value of the field it is or that its label names (`inputValue`), and
 * its box on the page (`box`); and the `textContent` of every match (`texts`).
 */
export type LookFacts = {
  attribute?: string
  textContent?: true
  innerText?: true
  inputValue?: true
  box?: true
  texts?: true
}

/** An element's box on the page, in CSS pixels from the top left of the main frame's viewport, as Playwright gives it. */
export type ElementBox = { x: number; y: number; width: number; height: number }

/**
 * Why a look left a fact out (R1): `password` for the value of a password field, and `secret` for the value or the text
 * of a field Retest typed a secret into, which the page may have changed into a form no redactor finds.
 */
export type WithheldFact = 'password' | 'secret'

/**
 * What a look read of the facts it was asked for. `attribute`, `textContent`, `innerText`, `inputValue` and `box` are the
 * one match's, and absent unless exactly one element matched. `attribute` is null when the element has no such
 * attribute. `innerText` is null for an element that is not an HTML element, and `inputValue` for one that is neither
 * an `<input>`, a `<textarea>` nor a `<select>`, nor the label of one. `box` is null for an element the page lays out
 * nowhere. `texts` holds every match's `textContent`, in document order. `withheld` names the one fact the look did not
 * read, and why; the fact itself is then left out.
 */
export type ObservedFacts = {
  attribute?: string | null
  textContent?: string
  innerText?: string | null
  inputValue?: string | null
  box?: ElementBox | null
  texts?: string[]
  withheld?: WithheldFact
}

export const lookFactsSchema: Schema<LookFacts> = s.object({
  attribute: s.optional(s.string()),
  textContent: s.optional(s.literal(true)),
  innerText: s.optional(s.literal(true)),
  inputValue: s.optional(s.literal(true)),
  box: s.optional(s.literal(true)),
  texts: s.optional(s.literal(true)),
})

export const elementBoxSchema: Schema<ElementBox> = s.object({ x: s.number(), y: s.number(), width: s.number({ min: 0 }), height: s.number({ min: 0 }) })

export const observedFactsSchema: Schema<ObservedFacts> = s.object({
  attribute: s.optional(s.nullable(s.string())),
  textContent: s.optional(s.string()),
  innerText: s.optional(s.nullable(s.string())),
  inputValue: s.optional(s.nullable(s.string())),
  box: s.optional(s.nullable(elementBoxSchema)),
  texts: s.optional(s.array(s.string())),
  withheld: s.optional(s.enum(['password', 'secret'])),
})

/**
 * Whether a look asks for no fact beyond what every look reads.
 *
 * @example noLookFacts({}) // true
 */
export function noLookFacts(facts: LookFacts | undefined): boolean {
  return facts === undefined || Object.values(facts).every((value) => value === undefined)
}
