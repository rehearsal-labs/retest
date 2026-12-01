import { s, type Schema } from './schema.ts'

// Lane D2 (C-049): facts a look reads of the elements it found only when a check asks for them. Every look reads the
// count, each match's text and visibility, and the one match's visibility, text, value, checked and enabled state; a
// check such as `toBeFocused()` or `toHaveAttribute('href', …)` needs one fact more, and its look asks for that fact
// alone. Only the Playwright driver reads them, in Playwright's own world; a page that does not is refused such a
// check by name before any look (`lookFactsRefusal`). An `observation` event never carries them: the
// assertion's `actual` says what the fact was.

/**
 * What a look reads besides what every look reads, for the check that sent it: whether the one match takes typing
 * (`editable`), is empty (`empty`), holds the focus (`focused`) and how much of it the viewport shows (`viewport`);
 * the value of one of its attributes (`attribute`, by name) and one property of its computed style (`css`, by name);
 * its id (`id`); the class attribute of each match (`classes`); and how its picture stands (`image`).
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
  image?: true
}

/**
 * How the one match's picture stands, for `toBeLoaded`. An `<img>`, or the `<img>` of a `<picture>`, says whether its
 * request has ended (`complete`, also true for an image that asks for nothing), the picture's own size (`naturalWidth`,
 * `naturalHeight`, 0 for one that never loaded), whether a request has its address (`asked`, from `currentSrc`, which
 * Chromium and Firefox leave empty until a lazy image's request starts), whether the page loads it only once it is near
 * the viewport (`lazy`), whether its box lies wholly outside its document's viewport (`offscreen`), and the size the page
 * draws it at (`width`, `height`). Any other element is not an image Retest reads: `what` names it, and `background`
 * says it shows a CSS background image.
 */
export type ImageState =
  | { kind: 'image'; complete: boolean; naturalWidth: number; naturalHeight: number; asked: boolean; lazy: boolean; offscreen: boolean; width: number; height: number }
  | { kind: 'other'; what: 'input-image' | 'svg-image' | 'element'; tag: string; background: boolean }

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
  image?: ImageState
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
  image: s.optional(s.literal(true)),
})

const imageStateSchema: Schema<ImageState> = s.union([
  s.object({
    kind: s.literal('image'),
    complete: s.boolean(),
    naturalWidth: s.number({ min: 0 }),
    naturalHeight: s.number({ min: 0 }),
    asked: s.boolean(),
    lazy: s.boolean(),
    offscreen: s.boolean(),
    width: s.number({ min: 0 }),
    height: s.number({ min: 0 }),
  }),
  s.object({ kind: s.literal('other'), what: s.enum(['input-image', 'svg-image', 'element']), tag: s.string(), background: s.boolean() }),
])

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
  image: s.optional(imageStateSchema),
})

/**
 * Whether a look asks for no fact beyond what every look reads.
 *
 * @example noLookFacts({}) // true
 */
export function noLookFacts(facts: LookFacts | undefined): boolean {
  return facts === undefined || Object.values(facts).every((value) => value === undefined)
}
