import { s, type Schema } from './schema.ts'

// Lane D2 (C-049): facts a look reads of the elements it found only when a check asks for them. Every look reads the
// count, each match's text and visibility, and the one match's visibility, text, value, checked and enabled state; a
// check such as `toBeFocused()` or `toHaveAttribute('href', …)` needs one fact more, and its look asks for that fact
// alone. Only the Playwright driver reads them, in Playwright's own world; a page that does not is refused such a
// check by name before any look (`readsLookFacts` on the page). An `observation` event never carries them: the
// assertion's `actual` says what the fact was.

/**
 * What a look reads besides what every look reads, for the check that sent it: whether the one match takes typing
 * (`editable`), is empty (`empty`), holds the focus (`focused`) and how much of it the viewport shows (`viewport`);
 * the value of one of its attributes (`attribute`, by name) and one property of its computed style (`css`, by name);
 * its id (`id`); and the class attribute of each match (`classes`).
 */
export type LookFacts = {
  editable?: true
  empty?: true
  focused?: true
  viewport?: true
  attribute?: string
  css?: string
  id?: true
  classes?: true
}

/**
 * What a look read of the facts its check asked for. `editable`, `empty`, `focused`, `viewportRatio`, `attribute`,
 * `css` and `id` are the one match's, and absent unless exactly one element matched. `editable` says whether the match
 * takes typing, or why not, `disabled` before `read-only`, and is null for an element that cannot be edited or read
 * only, as Playwright's `toBeEditable` refuses one. `attribute` is null when the element
 * has no such attribute; `withheld: 'password'` stands for the value of a password field's `value` attribute, which
 * Retest never reads (R1). `classes` holds the class attribute of each listed match, in order, as `items` lists them.
 */
export type ObservedFacts = {
  editable?: 'editable' | 'disabled' | 'read-only' | null
  empty?: boolean
  focused?: boolean
  viewportRatio?: number
  attribute?: string | null
  withheld?: 'password'
  css?: string
  id?: string
  classes?: string[]
}

export const lookFactsSchema: Schema<LookFacts> = s.object({
  editable: s.optional(s.literal(true)),
  empty: s.optional(s.literal(true)),
  focused: s.optional(s.literal(true)),
  viewport: s.optional(s.literal(true)),
  attribute: s.optional(s.string()),
  css: s.optional(s.string()),
  id: s.optional(s.literal(true)),
  classes: s.optional(s.literal(true)),
})

export const observedFactsSchema: Schema<ObservedFacts> = s.object({
  editable: s.optional(s.nullable(s.enum(['editable', 'disabled', 'read-only']))),
  empty: s.optional(s.boolean()),
  focused: s.optional(s.boolean()),
  viewportRatio: s.optional(s.number({ min: 0 })),
  attribute: s.optional(s.nullable(s.string())),
  withheld: s.optional(s.literal('password')),
  css: s.optional(s.string()),
  id: s.optional(s.string()),
  classes: s.optional(s.array(s.string())),
})

/**
 * Whether a look asks for no fact beyond what every look reads.
 *
 * @example noLookFacts({}) // true
 */
export function noLookFacts(facts: LookFacts | undefined): boolean {
  return facts === undefined || Object.values(facts).every((value) => value === undefined)
}
