import { s, type Schema } from './schema.ts'

// Facts a look reads of the elements it found only when something asks for them. Every look reads the count, each
// match's text and visibility, and the one match's visibility, text, value, checked and enabled state. A check of lane
// D2 (C-049), such as `toBeFocused()` or `toHaveAttribute('href', …)`, and a read of the test's own of lane D6 (C-069),
// such as `textContent()`, need one fact more, and the look asks for that fact alone. Only the Playwright driver reads
// them, in Playwright's own world. A page that does not is refused such a check by name before any look
// (`lookFactsRefusal`), and such a read through the capability `elementReads`. An `observation` event carries none of a
// check's facts, whose assertion's `actual` says what they were; it carries a read's, under `observed.read`.

/**
 * What a look reads besides what every look reads. For a check: whether the one match takes typing (`editable`), is
 * empty (`empty`), holds the focus (`focused`) and how much of it the viewport shows (`viewport`); one property of its
 * computed style (`css`, by name); its id (`id`); the class attribute of each match (`classes`); and how its picture
 * stands (`image`). For a check or a read: the value of one of the one match's attributes (`attribute`, by name). For a
 * read: the one match's `textContent`, its `innerText`, the value of the field it is or that its label names
 * (`inputValue`) and its box on the page (`box`); and the `textContent` of every match (`texts`), or its `innerText`
 * (`texts: 'inner'`).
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
  textContent?: true
  innerText?: true
  inputValue?: true
  box?: true
  texts?: true | 'inner'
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

/** An element's box on the page, in CSS pixels from the top left of the main frame's viewport, as Playwright gives it. */
export type ElementBox = { x: number; y: number; width: number; height: number }

/**
 * Why a look left a fact out (R1): `password` for the value of a password field, and `secret` for the value or the text
 * of a field Retest typed a secret into, which the page may have changed into a form no redactor finds.
 */
export type WithheldFact = 'password' | 'secret'

/**
 * Why a look's value is withheld from every record (R1, D143): a web password field's (`password`), a field's Retest
 * typed a secret into (`secret`), or a phone's or a Mac app's secure text field's (`secure`), whatever its platform gave.
 */
export const withheldValues = ['password', 'secret', 'secure'] as const

/** One of `withheldValues`. */
export type WithheldValue = (typeof withheldValues)[number]

/**
 * What a look read of the facts it was asked for. `editable`, `empty`, `focused`, `viewportRatio`, `attribute`, `css`,
 * `id`, `textContent`, `innerText`, `inputValue` and `box` are the one match's, and absent unless exactly one element
 * matched. `editable` says whether the match takes typing, or why not, `disabled` before `read-only`, and is null for an
 * element that cannot be edited or read only, as Playwright's `toBeEditable` refuses one. `attribute` is null when the
 * element has no such attribute. `innerText` is null for an element that is not an HTML element, and `inputValue` for
 * one that is neither an `<input>`, a `<textarea>` nor a `<select>`, nor the label of one. `box` is null for an element
 * the page lays out nowhere. `classes` holds the class attribute of each listed match, in order, as `items` lists them;
 * `texts` every match's `textContent`, in document order. `withheld` names the one fact the look did not read, and why
 * (R1); the fact itself is then left out. `holdsFieldValue` says it was left out because it holds what the field holds,
 * rather than because it is the field's value or an attribute a page keeps in step with it (D190).
 */
export type ObservedFacts = {
  editable?: 'editable' | 'disabled' | 'read-only' | null
  empty?: boolean
  focused?: boolean
  viewportRatio?: number
  attribute?: string | null
  withheld?: WithheldFact
  holdsFieldValue?: true
  css?: string
  id?: string
  classes?: string[]
  image?: ImageState
  textContent?: string
  innerText?: string | null
  inputValue?: string | null
  box?: ElementBox | null
  texts?: string[]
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
  textContent: s.optional(s.literal(true)),
  innerText: s.optional(s.literal(true)),
  inputValue: s.optional(s.literal(true)),
  box: s.optional(s.literal(true)),
  texts: s.optional(s.union([s.literal(true), s.literal('inner')])),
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

export const elementBoxSchema: Schema<ElementBox> = s.object({ x: s.number(), y: s.number(), width: s.number({ min: 0 }), height: s.number({ min: 0 }) })

export const observedFactsSchema: Schema<ObservedFacts> = s.object({
  editable: s.optional(s.nullable(s.enum(['editable', 'disabled', 'read-only']))),
  empty: s.optional(s.boolean()),
  focused: s.optional(s.boolean()),
  viewportRatio: s.optional(s.number({ min: 0 })),
  attribute: s.optional(s.nullable(s.string())),
  withheld: s.optional(s.enum(['password', 'secret'])),
  holdsFieldValue: s.optional(s.literal(true)),
  css: s.optional(s.string()),
  id: s.optional(s.string()),
  classes: s.optional(s.array(s.string())),
  image: s.optional(imageStateSchema),
  textContent: s.optional(s.string()),
  innerText: s.optional(s.nullable(s.string())),
  inputValue: s.optional(s.nullable(s.string())),
  box: s.optional(s.nullable(elementBoxSchema)),
  texts: s.optional(s.array(s.string())),
})

/**
 * Whether a look asks for no fact beyond what every look reads.
 *
 * @example noLookFacts({}) // true
 */
export function noLookFacts(facts: LookFacts | undefined): boolean {
  return facts === undefined || Object.values(facts).every((value) => value === undefined)
}
