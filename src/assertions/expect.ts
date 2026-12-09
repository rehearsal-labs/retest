import type { LocatorTarget, PageTarget } from '../api/app-page.ts'
import type { Scope } from '../api/context.ts'
import type { BrowserContext, ElectronPage, Locator, NativeLocator, Page } from '../api/page.ts'
import type { RetestTypeError } from '../config/register.ts'
import type { AlignEdge, LayoutCheckRecord } from '../protocol/layout-checks.ts'
import type { ExpectedText, LocatorCheckRecord, PageCheckRecord } from '../protocol/locator-checks.ts'
import type { UrlPatternObject } from '../protocol/routes.ts'
import type { SentMatch } from '../protocol/sent-requests.ts'
import type { MaskReader, ScreenshotCallProblem } from './screenshot.ts'
import type { Called, OrderMatcher, ThrownExpectation, ValueCheck } from './value-checks.ts'
import { contextTarget, locatorTarget, pageTarget } from '../api/app-page.ts'
import { requireScope } from '../api/context.ts'
import { RetestError } from '../api/failure.ts'
import { formatValue } from '../api/format-value.ts'
import { misuse } from '../api/misuse.ts'
import { isThenable } from '../api/operation.ts'
import { urlPatternParts } from '../api/route.ts'
import { Secret } from '../api/secret.ts'
import { failure } from '../protocol/failures.ts'
import { ariaSnapshotProblem } from '../protocol/aria-snapshot.ts'
import { alignEdges, misaligned } from '../protocol/layout-checks.ts'
import { containsAnything, imageLoaded } from '../protocol/locator-checks.ts'
import { describeLocator, textPatternOf } from '../protocol/locator.ts'
import { rawAccessHas } from '../protocol/raw-access.ts'
import { isPlainObject, parse } from '../protocol/schema.ts'
import { sentMatchSchema } from '../protocol/sent-requests.ts'
import { maxTimeout } from '../protocol/timeouts.ts'
import { ruleRefusal } from '../protocol/rules.ts'
import { askCheck } from './ask-check.ts'
import { pollValue } from './poll-value.ts'
import { readScreenshotCall } from './screenshot.ts'
import { sentMatchProblem } from './sent-check.ts'
import { assertValue } from './value.ts'
import {
  closeToCheck,
  containCheck,
  containEqualCheck,
  definedCheck,
  equalCheck,
  falsyCheck,
  instanceCheck,
  lengthCheck,
  matchCheck,
  matchObjectCheck,
  nanCheck,
  negatedCheck,
  notComparedBy,
  nullCheck,
  orderCheck,
  propertyCheck,
  sameCheck,
  strictEqualCheck,
  throwCheck,
  truthyCheck,
  undefinedCheck,
} from './value-checks.ts'

// A refusal that says to read a fact of the page with a script ends with the sentence that turns raw access on.
// In `misplaced` each is written out, since a declaration needs its words; the unit tests hold them to that sentence.
const evaluateRaw = rawAccessHas('page.evaluate()')

// The type checker and JavaScript callers get the same sentence for a matcher used on the wrong kind of thing.
// What to do about a toContainText() that passes on any element (`containsAnything`), by what made it so. A text from a
// variable is the likely cause of an empty one, so the refusal says it.
const fromVariable = ' If the text comes from a variable, it was empty when the check ran.'
const containsAnythingAdvice: Readonly<Record<'text' | 'pattern' | 'list' | 'empty-list', { readonly note: string; readonly todo: string }>> = {
  text: { note: fromVariable, todo: 'Name the text you expect the element to contain.' },
  pattern: { note: '', todo: 'Use a pattern that needs some of the text you expect.' },
  list: { note: ' If a text comes from a variable, it was empty when the check ran.', todo: 'Name each text you expect, or check how many elements match with toHaveCount().' },
  'empty-list': { note: '', todo: 'Name the texts you expect, or check how many elements match with toHaveCount().' },
}

const misplaced = {
  toBe: 'toBe is for values. Use toHaveText or toBeVisible on a locator.',
  toEqual: 'toEqual is for values. Use toHaveText on a locator.',
  toContain: 'toContain is for values. Use toHaveText on a locator.',
  toMatch: 'toMatch is for values. Use toHaveText on a locator.',
  toBeVisible: 'toBeVisible is for locators. Use toBe on a value.',
  toBeHidden: 'toBeHidden is for locators. Use toBe on a value.',
  toBeSelected: 'toBeSelected is for native locators. Use toBe on a value.',
  toBeChecked: 'toBeChecked is for locators. Use toBe on a value.',
  toBeEnabled: 'toBeEnabled is for locators. Use toBe on a value.',
  toBeDisabled: 'toBeDisabled is for locators. Use toBe on a value.',
  toHaveText: 'toHaveText is for locators. Use toBe on a value.',
  toContainText: 'toContainText is for locators. Use toContain on a value.',
  toHaveCount: 'toHaveCount is for locators. Use toBe on a value.',
  toHaveValue: 'toHaveValue is for locators. Use toBe on a value.',
  toHaveURL: 'toHaveURL is for a page. Use toBe on a value.',
  toHaveTitle: 'toHaveTitle is for a page. Use toBe on a value.',
  toOverlap: 'toOverlap is for locators. Use toBe on a value.',
  toOverflowViewport: 'toOverflowViewport is for locators. Use toBe on a value.',
  toHaveClippedText: 'toHaveClippedText is for locators. Use toBe on a value.',
  toScrollHorizontally: 'toScrollHorizontally is for a page. Use toBe on a value.',
  layout: 'Layout matchers measure a web page. A native app has no page layout to measure.',
  toHaveScreenshot: 'toHaveScreenshot is for locators and pages. Use toEqual on a value.',
  screenshotNot: 'toHaveScreenshot has no .not. Save a baseline of the picture you expect instead.',
  screenshotNative: 'toHaveScreenshot compares web pages. Retest compares no picture of a native app yet.',
  ariaNot: 'toMatchAriaSnapshot has no .not, since a tree that differs in any line would pass it. Write the tree you expect instead.',
  twice: '.not is written once.',
  webOnly: "This matcher reads a state of a web page's element. A native app's elements have none Retest reads.",
  toContainClass: 'toContainClass is not in Retest. Use toHaveClass(/(^|\\s)selected(\\s|$)/), which finds one whole class among the others in the class attribute.',
  toHaveJSProperty: "toHaveJSProperty is not in Retest, since a page's scripts can set any property. Check an attribute with toHaveAttribute(), or read the property with page.evaluate() and check it with toBe(), a check that does not count as a check of the page (R2). Raw Playwright access has page.evaluate(): give the test { raw: true } and call page.raw().",
  toHaveRole: 'toHaveRole is not in Retest. Find the element by its role with getByRole() and check it with toBeVisible().',
  toHaveAccessibleName: 'toHaveAccessibleName is not in Retest. Find the element by its name with getByRole(role, { name }) and check it with toBeVisible().',
  toHaveAccessibleDescription: 'toHaveAccessibleDescription is not in Retest. Check the text of the element that describes it with toHaveText().',
  toHaveAccessibleErrorMessage: "toHaveAccessibleErrorMessage is not in Retest. Check the error's own element with toHaveText(), and the field with toHaveAttribute('aria-invalid', 'true').",
  toHaveValues: 'toHaveValues is not in Retest. Check the first chosen value with toHaveValue(), or read them all with page.evaluate() and check them with toEqual(), a check that does not count as a check of the page (R2). Raw Playwright access has page.evaluate(): give the test { raw: true } and call page.raw().',
  useInnerText: "useInnerText is not in Retest, which reads the element's text nodes. Leave it out, or read innerText with page.evaluate() and check it with toBe(), a check that does not count as a check of the page (R2). Raw Playwright access has page.evaluate(): give the test { raw: true } and call page.raw().",
  indeterminate: "toBeChecked({ indeterminate }) is not in Retest. Check aria-checked with toHaveAttribute('aria-checked', 'mixed').",
  pseudo: "toHaveCSS(…, { pseudo }) is not in Retest, which reads the element's own style. Read the pseudo-element's style with page.evaluate() and check it with toBe(), a check that does not count as a check of the page (R2). Raw Playwright access has page.evaluate(): give the test { raw: true } and call page.raw().",
  // Playwright's rarer screenshot options, in the words readScreenshotCall refuses them with.
  screenshotFullPage: 'toHaveScreenshot({ fullPage }) is not in Retest. Raw Playwright access has page.screenshot({ fullPage }): give the test { raw: true } and call page.raw().',
  screenshotClip: 'toHaveScreenshot({ clip }) is not in Retest. Raw Playwright access has page.screenshot({ clip }): give the test { raw: true } and call page.raw().',
  screenshotOmitBackground: 'toHaveScreenshot({ omitBackground }) is not in Retest. Raw Playwright access has page.screenshot({ omitBackground }): give the test { raw: true } and call page.raw().',
  screenshotStylePath: 'toHaveScreenshot({ stylePath }) is not in Retest. Raw Playwright access has page.screenshot({ style }): give the test { raw: true } and call page.raw().',
  screenshotSignal: 'toHaveScreenshot({ signal }) is not in Retest. Raw Playwright access has page.screenshot({ signal }): give the test { raw: true } and call page.raw().',
} as const

type Misplaced = typeof misplaced

// Playwright Test's asymmetric matchers, which Retest leaves out, each with what to write instead with the value
// matchers it has, and `expect.not`, which holds their negations.
const asymmetric = {
  any: "expect.any() is not in Retest. Check the field on its own, such as expect(typeof task.id).toBe('number') or expect(task.due).toBeInstanceOf(Date).",
  anything: 'expect.anything() is not in Retest. Leave the field out of the object you check with toMatchObject(), and check it on its own with toBeDefined() and not.toBeNull().',
  objectContaining: 'expect.objectContaining() is not in Retest. Use toMatchObject(), which checks the keys you name and leaves the others alone.',
  arrayContaining: 'expect.arrayContaining() is not in Retest. Check each item with toContain() or toContainEqual().',
  stringContaining: 'expect.stringContaining() is not in Retest. Check the text on its own with toContain().',
  stringMatching: 'expect.stringMatching() is not in Retest. Check the text on its own with toMatch().',
  closeTo: 'expect.closeTo() is not in Retest. Check the number on its own with toBeCloseTo().',
  not: 'expect.not is not in Retest. Put .not before the value matcher instead, such as expect(task).not.toMatchObject({ done: true }).',
} as const

type Asymmetric = typeof asymmetric

/** The asymmetric matchers Retest leaves out, by name. */
export const asymmetricMatchers: readonly (keyof Asymmetric)[] = Object.freeze(Object.keys(asymmetric).filter((name): name is keyof Asymmetric => name in asymmetric))

/**
 * A matcher's own options: `timeout`, in milliseconds, sets that check's time, shorter or longer than the assertion
 * budget, never more than the test has left.
 */
export type AssertionOptions = { readonly timeout?: number | undefined }

/** A value an object body of `toHaveSent` may hold, a secret among them, at any depth. */
type SentValue = string | number | boolean | null | Secret | readonly SentValue[] | { readonly [key: string]: SentValue }

/**
 * The request `toHaveSent` looks for: a request meets each part given. `url` is a path, an address or a glob as
 * `page.route()` takes it, all without the query, or a `RegExp`. `body` is an object the JSON body holds, the whole body, or a `RegExp`. `times` is an exact count.
 */
export type SentRequestMatch = {
  readonly method?: string | readonly string[] | undefined
  readonly url: string | RegExp
  readonly query?: Readonly<Record<string, string | Secret>> | undefined
  readonly headers?: Readonly<Record<string, string | Secret>> | undefined
  readonly body?: { readonly [key: string]: SentValue } | readonly SentValue[] | string | RegExp | undefined
  readonly status?: number | readonly number[] | undefined
  readonly times?: number | undefined
}

/** An option of Playwright's that Retest leaves out: the type check gives the sentence the run gives. */
type NotInRetest<Option extends 'useInnerText' | 'indeterminate' | 'pseudo' | 'screenshotFullPage' | 'screenshotClip' | 'screenshotOmitBackground' | 'screenshotStylePath' | 'screenshotSignal'> = RetestTypeError<Misplaced[Option]>

/**
 * A text matcher's options: `ignoreCase: true` compares in any case, and `false` takes the `i` flag off a `RegExp`.
 * Text is read from the element's text nodes, so Playwright's `useInnerText` is not taken.
 */
type TextAssertionOptions = AssertionOptions & { readonly ignoreCase?: boolean | undefined; readonly useInnerText?: NotInRetest<'useInnerText'> }

/** `toBeVisible`'s options: `visible: false` checks the element is hidden, as `toBeHidden()` does. */
type VisibleOptions = AssertionOptions & { readonly visible?: boolean | undefined }

/** `toBeChecked`'s options: `checked: false` checks the element is unchecked. */
type CheckedOptions = AssertionOptions & { readonly checked?: boolean | undefined; readonly indeterminate?: NotInRetest<'indeterminate'> }

/** `toBeEnabled`'s options: `enabled: false` checks the element is disabled. */
type EnabledOptions = AssertionOptions & { readonly enabled?: boolean | undefined }

/** `toBeEditable`'s options: `editable: false` checks the element is disabled or read only. */
type EditableOptions = AssertionOptions & { readonly editable?: boolean | undefined }

/** `toBeAttached`'s options: `attached: false` checks no element matches. */
type AttachedOptions = AssertionOptions & { readonly attached?: boolean | undefined }

/** `toBeInViewport`'s options: `ratio`, from 0 to 1, is how much of the element the viewport must show at least. */
type ViewportOptions = AssertionOptions & { readonly ratio?: number | undefined }

/**
 * `toBeMisaligned`'s options: `with` names other elements, a locator or a list of them on the same page, whose matches
 * are compared beside the locator's own.
 */
type AlignOptions = AssertionOptions & { readonly with?: Locator | readonly Locator[] | undefined }

/** `toHaveCSS`'s options. Playwright's `pseudo` is not taken. */
type CSSOptions = AssertionOptions & { readonly pseudo?: NotInRetest<'pseudo'> }

/**
 * `toHaveScreenshot`'s options. `threshold` is the colour distance, from 0 to 1, above which a pixel counts as
 * different: 0.2 when left out. `maxDiffPixels` is how many pixels may differ, and `maxDiffPixelRatio` what part of
 * them, from 0 to 1; with both, each must hold, and with neither, no pixel may differ. `timeout` sets the check's time,
 * in milliseconds, shorter or longer than the assertion budget, never more than the test has left.
 *
 * How the picture is taken, on the Playwright driver: `mask` lists elements of the same page that Retest paints over in
 * `maskColor` (`'#rrggbb'` or `'#rgb'`, `'#ff00ff'` when left out) before it compares; a mask can hide the very part of
 * the page that broke. `animations` is `'disabled'` (stopped for the picture) or `'allow'`, `caret` is `'hide'` or
 * `'initial'`, and `scale` is `'css'` (one pixel for each CSS pixel) or `'device'`; Playwright's choices, `'disabled'`,
 * `'hide'` and `'css'`, when left out. `fullPage`, `clip`, `omitBackground`, `stylePath` and `signal` are not in Retest.
 */
export type ScreenshotOptions = {
  readonly threshold?: number | undefined
  readonly maxDiffPixels?: number | undefined
  readonly maxDiffPixelRatio?: number | undefined
  readonly timeout?: number | undefined
  readonly mask?: readonly Locator[] | undefined
  readonly maskColor?: string | undefined
  readonly animations?: 'disabled' | 'allow' | undefined
  readonly caret?: 'hide' | 'initial' | undefined
  readonly scale?: 'css' | 'device' | undefined
  readonly fullPage?: NotInRetest<'screenshotFullPage'>
  readonly clip?: NotInRetest<'screenshotClip'>
  readonly omitBackground?: NotInRetest<'screenshotOmitBackground'>
  readonly stylePath?: NotInRetest<'screenshotStylePath'>
  readonly signal?: NotInRetest<'screenshotSignal'>
}

/**
 * A locator's matchers, as they are and after `.not`. Each looks at the page again until it passes or time runs out. A
 * matcher about one element fails at once as ambiguous when several match.
 */
export interface LocatorMatchers {
  /**
   * Waits until exactly one element matches and it is visible. Negated, or with `visible: false`, it passes once that
   * one element is hidden, or nothing matches.
   *
   * @example await expect(page.getByTestId('saved-task')).toBeVisible()
   */
  toBeVisible(options?: VisibleOptions): Promise<void>
  /**
   * Waits until no element matches, or the one that matches is hidden. Several matches fail at once as ambiguous.
   * Negated, it passes once the one match is visible.
   *
   * @example await expect(page.getByRole('dialog')).toBeHidden()
   */
  toBeHidden(options?: AssertionOptions): Promise<void>
  /**
   * Waits until exactly one element matches, it is a checkbox, a radio button or has a checkable role, and it is
   * checked. Negated, or with `checked: false`, it passes once that element is unchecked.
   *
   * @example await expect(page.getByLabel('I agree')).toBeChecked()
   */
  toBeChecked(options?: CheckedOptions): Promise<void>
  /**
   * Waits until exactly one element matches and it is enabled. With `enabled: false`, until it is disabled.
   *
   * @example await expect(page.getByRole('button', { name: 'Save' })).toBeEnabled()
   */
  toBeEnabled(options?: EnabledOptions): Promise<void>
  /**
   * Waits until exactly one element matches and it is disabled: a native control that is disabled, on its own or in
   * a disabled fieldset, or one whose nearest `aria-disabled`, on it or an ancestor, is true.
   *
   * @example await expect(page.getByRole('button', { name: 'Save' })).toBeDisabled()
   */
  toBeDisabled(options?: AssertionOptions): Promise<void>
  /**
   * Waits until exactly one element matches and its whole text equals `expected`, or matches a `RegExp`, or, given a
   * list, until the matches have exactly those texts in order. A string is compared with zero-width spaces and soft
   * hyphens dropped, both ends trimmed and each run of spaces or line breaks read as one space; case counts. A `RegExp`
   * meets the text as the page has it.
   *
   * @example
   * await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
   * await expect(page.getByRole('listitem')).toHaveText(['One', /^Two/])
   */
  toHaveText(expected: string | RegExp | readonly (string | RegExp)[], options?: TextAssertionOptions): Promise<void>
  /**
   * Waits until exactly one element matches and its text holds `expected`, case-sensitive unless `ignoreCase`, or
   * matches a `RegExp`; or, given a list, until each text is held by a match, in order, each in a later match than the
   * one before, as Playwright's does.
   *
   * @example
   * await expect(page.getByRole('status')).toContainText('saved')
   * await expect(page.getByRole('listitem')).toContainText(['Milk', 'Bread'])
   */
  toContainText(expected: string | RegExp | readonly (string | RegExp)[], options?: TextAssertionOptions): Promise<void>
  /**
   * Waits until exactly one element matches. With `attached: false`, until nothing matches.
   *
   * @example await expect(page.getByRole('dialog')).toBeAttached({ attached: false })
   */
  toBeAttached(options?: AttachedOptions): Promise<void>
  /**
   * Waits until exactly `count` elements match, visible or not.
   *
   * @example await expect(page.getByRole('listitem')).toHaveCount(2)
   */
  toHaveCount(count: number, options?: AssertionOptions): Promise<void>
  /**
   * Waits until exactly one field matches and its value is exactly `value`, or matches a `RegExp`.
   *
   * @example await expect(page.getByLabel('Title')).toHaveValue('Release checklist')
   */
  toHaveValue(value: string | RegExp, options?: AssertionOptions): Promise<void>
  readonly toBe: RetestTypeError<Misplaced['toBe']>
  readonly toEqual: RetestTypeError<Misplaced['toEqual']>
  readonly toContain: RetestTypeError<Misplaced['toContain']>
  readonly toMatch: RetestTypeError<Misplaced['toMatch']>
}

/**
 * Matchers of a web page's element, as they are and after `.not`, each reading a state Playwright's checks read, in a
 * place the page's own scripts cannot reach. They run on the Playwright driver.
 */
interface WebLocatorMatchers {
  /**
   * Waits until exactly one element matches and it takes typing: not disabled, and not read only. With
   * `editable: false`, until it is disabled or read only. An element that is neither a field nor editable content
   * passes neither way.
   *
   * @example await expect(page.getByLabel('Title')).toBeEditable()
   */
  toBeEditable(options?: EditableOptions): Promise<void>
  /**
   * Waits until exactly one element matches and it is empty: a field with no value, or an element with no text.
   *
   * @example await expect(page.getByRole('list')).toBeEmpty()
   */
  toBeEmpty(options?: AssertionOptions): Promise<void>
  /**
   * Waits until exactly one element matches and it holds the focus.
   *
   * @example await expect(page.getByLabel('Search')).toBeFocused()
   */
  toBeFocused(options?: AssertionOptions): Promise<void>
  /**
   * Waits until exactly one element matches and the viewport shows some of it, or at least `ratio` of it. Negated, it
   * passes once none of it shows, or nothing matches.
   *
   * @example await expect(page.getByRole('button', { name: 'Load more' })).toBeInViewport({ ratio: 0.5 })
   */
  toBeInViewport(options?: ViewportOptions): Promise<void>
  /**
   * Waits until exactly one element matches and it has the attribute `name`, or the attribute's whole value is
   * `value`, exactly unless `ignoreCase`, or matches a `RegExp`. Negated with a value, it passes on an element that
   * lacks the attribute.
   *
   * @example
   * await expect(page.getByRole('link', { name: 'Docs' })).toHaveAttribute('href', '/docs')
   * await expect(page.getByLabel('Email')).toHaveAttribute('required')
   */
  toHaveAttribute(name: string, options?: AssertionOptions): Promise<void>
  toHaveAttribute(name: string, value: string | RegExp, options?: TextAssertionOptions): Promise<void>
  /**
   * Waits until exactly one element matches and its whole class attribute is exactly `expected`, or matches a
   * `RegExp`; or, given a list, until the matches have exactly those class attributes, in order.
   *
   * @example await expect(page.getByRole('tab', { name: 'Open' })).toHaveClass(/selected/)
   */
  toHaveClass(expected: string | RegExp | readonly (string | RegExp)[], options?: AssertionOptions): Promise<void>
  /**
   * Waits until exactly one element matches and the computed value of its CSS property `name` is exactly `value`, or
   * matches a `RegExp`.
   *
   * @example await expect(page.getByRole('alert')).toHaveCSS('color', 'rgb(185, 28, 28)')
   */
  toHaveCSS(name: string, value: string | RegExp, options?: CSSOptions): Promise<void>
  /**
   * Waits until exactly one element matches and its id is exactly `id`, or matches a `RegExp`.
   *
   * @example await expect(page.getByRole('dialog')).toHaveId('settings')
   */
  toHaveId(id: string | RegExp, options?: AssertionOptions): Promise<void>
  /**
   * Waits until exactly one element matches and it is an image a person sees loaded: an `<img>`, or the `<img>` of a
   * `<picture>`, whose request ended with a picture of some size, and which the page shows. A broken image, or one that
   * asks for no picture, fails. Negated, it passes once the image is broken or asks for nothing. Its name is kept in
   * `imageLoaded`.
   *
   * @example await expect(page.getByRole('img', { name: 'Linen napkins' })).toBeLoaded()
   */
  [imageLoaded](options?: AssertionOptions): Promise<void>
  readonly toContainClass: RetestTypeError<Misplaced['toContainClass']>
  readonly toHaveJSProperty: RetestTypeError<Misplaced['toHaveJSProperty']>
  readonly toHaveRole: RetestTypeError<Misplaced['toHaveRole']>
  readonly toHaveAccessibleName: RetestTypeError<Misplaced['toHaveAccessibleName']>
  readonly toHaveAccessibleDescription: RetestTypeError<Misplaced['toHaveAccessibleDescription']>
  readonly toHaveAccessibleErrorMessage: RetestTypeError<Misplaced['toHaveAccessibleErrorMessage']>
  readonly toHaveValues: RetestTypeError<Misplaced['toHaveValues']>
}

/**
 * A locator's layout matchers, as they are and after `.not`. Each names a layout problem and passes while the page
 * shows it, so `.not` passes once it is gone. Each measures the page again until it passes or time runs out, needs
 * exactly one element for each locator, and passes neither way while an element is not shown.
 */
export interface LayoutMatchers {
  /**
   * Waits until exactly one element matches each locator and their visible boxes share more than 4 pixels both across
   * and down. A control inside a field never overlaps it, and an element never overlaps one it holds. Negated, it
   * passes once they share no more than that.
   *
   * @example await expect(page.getByRole('button', { name: 'Save' })).not.toOverlap(page.getByRole('link', { name: 'Help' }))
   */
  toOverlap(other: Locator, options?: AssertionOptions): Promise<void>
  /**
   * Waits until exactly one element matches and the visible part of it ends more than 1 pixel past the right edge of
   * the viewport, its width without the scrollbar. Negated, it passes once the element ends no further than that.
   *
   * @example await expect(page.getByTestId('price')).not.toOverflowViewport()
   */
  toOverflowViewport(options?: AssertionOptions): Promise<void>
  /**
   * Waits until exactly one element matches and a container that hides its overflow cuts off more than 4 pixels of
   * its words or the words of an element inside it. Text shortened on purpose, with an ellipsis or a line clamp, is
   * not cut off. Negated, it passes once no more than that is cut off.
   *
   * @example await expect(page.getByRole('heading')).not.toHaveClippedText()
   */
  toHaveClippedText(options?: AssertionOptions): Promise<void>
  /**
   * Waits until the elements are out of line: the line `edge` names, of every match of the locator and of every match
   * of the locators in `with`, spreads over more than 4 pixels. Each must be shown, and there must be at least two.
   * Negated, it passes once they line up, within 4 pixels of each other. Its name is kept in `misaligned`.
   *
   * @example await expect(page.getByTestId('card-title')).not.toBeMisaligned('top')
   */
  [misaligned](edge: AlignEdge, options?: AlignOptions): Promise<void>
}

/** Matchers for a locator. They look at the page again until they pass or time runs out, so await them. */
export interface LocatorAssertions extends LocatorMatchers, WebLocatorMatchers, LayoutMatchers {
  /**
   * The same matchers, each passing only on a look that shows the opposite. A missing element passes only
   * `.not.toBeVisible()`, `.not.toHaveCount()` and `.not.toHaveText([...])`.
   *
   * @example await expect(page.getByRole('dialog')).not.toBeVisible()
   */
  readonly not: NegatedLocatorAssertions
  /**
   * Takes pictures of the one element that matches, clipped to its box, at growing waits from 100 ms, until two in a
   * row are the same and the last matches the baseline `name` beside the test file, pixel by pixel, or time runs out.
   * The element must be shown and inside the viewport. No pixel may differ unless the options allow it. A missing
   * baseline fails the check; run with `--update-screenshots` to write it.
   *
   * @example await expect(page.getByTestId('chart')).toHaveScreenshot('chart', { maxDiffPixels: 50 })
   */
  toHaveScreenshot(name: string, options?: ScreenshotOptions): Promise<void>
  /**
   * Waits until exactly one element matches and its ARIA tree, as Playwright's `ariaSnapshot()` writes it, matches the
   * snapshot: text with a line break, or that starts with `-`, is the tree; any other text names a baseline beside the
   * test file, which a run with `--update-snapshots` writes. The whole tree must match, line by line, unlike Playwright's
   * partial match. A name or a text written `/pattern/` matches by that RegExp. A secret reads as `{{name}}` in the tree.
   *
   * @example await expect(page.getByRole('main')).toMatchAriaSnapshot(`
   *   - heading "Checkout" [level=2]
   *   - button "Pay"
   * `)
   */
  toMatchAriaSnapshot(snapshot: string, options?: AssertionOptions): Promise<void>
}

/** The matchers of a web page's element, refused on a native app's locator. */
type NativeRefusals = { readonly [Matcher in keyof WebLocatorMatchers]: RetestTypeError<Misplaced['webOnly']> }

/** A locator's matchers after `.not`. */
interface NativeLocatorAssertions extends LocatorMatchers, NativeRefusals {
  readonly [misaligned]: RetestTypeError<Misplaced['layout']>
  toBeSelected(options?: AssertionOptions): Promise<void>
  readonly toOverlap: RetestTypeError<Misplaced['layout']>
  readonly toOverflowViewport: RetestTypeError<Misplaced['layout']>
  readonly toHaveClippedText: RetestTypeError<Misplaced['layout']>
  readonly not: NativeNegatedLocatorAssertions
  readonly toHaveScreenshot: RetestTypeError<Misplaced['screenshotNative']>
  /**
   * Waits until exactly one element matches and its tree matches the snapshot, as on the web. The tree is the app's
   * accessibility tree, each element type under the role Retest's table gives it, in the lines Playwright writes.
   *
   * @example await expect(phone.getByRole('list')).toMatchAriaSnapshot('sign-in')
   */
  toMatchAriaSnapshot(snapshot: string, options?: AssertionOptions): Promise<void>
}
interface NativeNegatedLocatorAssertions extends LocatorMatchers, NativeRefusals {
  readonly [misaligned]: RetestTypeError<Misplaced['layout']>
  toBeSelected(options?: AssertionOptions): Promise<void>
  readonly toOverlap: RetestTypeError<Misplaced['layout']>
  readonly toOverflowViewport: RetestTypeError<Misplaced['layout']>
  readonly toHaveClippedText: RetestTypeError<Misplaced['layout']>
  readonly not: RetestTypeError<Misplaced['twice']>
  readonly toHaveScreenshot: RetestTypeError<Misplaced['screenshotNative']>
  readonly toMatchAriaSnapshot: RetestTypeError<Misplaced['ariaNot']>
}

export interface NegatedLocatorAssertions extends LocatorMatchers, WebLocatorMatchers, LayoutMatchers {
  readonly not: RetestTypeError<Misplaced['twice']>
  readonly toHaveScreenshot: RetestTypeError<Misplaced['screenshotNot']>
  readonly toMatchAriaSnapshot: RetestTypeError<Misplaced['ariaNot']>
}

/** A page's matchers, as they are and after `.not`. Each looks at the page again until it passes or time runs out. */
export interface PageMatchers {
  /**
   * Waits until the page's whole address, query and fragment included, equals `url`, in any case with `ignoreCase`,
   * or matches a `RegExp` anywhere, or a `URLPattern`. A relative URL resolves against the app's base URL. A function
   * is not taken: only Retest's own process judges the page (R6).
   *
   * @example
   * await expect(page).toHaveURL('/tasks?filter=open')
   * await expect(page).toHaveURL(new URLPattern({ pathname: '/tasks/:id' }))
   */
  toHaveURL(url: string | RegExp, options?: TextAssertionOptions): Promise<void>
  toHaveURL(url: UrlPatternObject, options?: AssertionOptions): Promise<void>
  /**
   * Waits until the page's title equals `title`, compared as `toHaveText` compares a string, or matches a `RegExp`
   * anywhere in the title as the page has it.
   *
   * @example await expect(page).toHaveTitle('Tasks')
   */
  toHaveTitle(title: string | RegExp, options?: AssertionOptions): Promise<void>
  /**
   * Waits until the page scrolls sideways: the document is more than 1 pixel wider than the viewport without its
   * scrollbar, and the page does not hide what runs past it. Negated, it passes once the page does not.
   *
   * @example await expect(page).not.toScrollHorizontally()
   */
  toScrollHorizontally(options?: AssertionOptions): Promise<void>
  /** Waits until the page sent a matching request since it opened. Negated, it judges what was sent so far. */
  toHaveSent(request: SentRequestMatch, options?: AssertionOptions): Promise<void>
  readonly toBe: RetestTypeError<Misplaced['toBe']>
  readonly toEqual: RetestTypeError<Misplaced['toEqual']>
}

/** Matchers for a page's browser context, on the requests of every page in it, popups included. */
export interface ContextAssertions {
  toHaveSent(request: SentRequestMatch, options?: AssertionOptions): Promise<void>
  readonly not: Pick<ContextAssertions, 'toHaveSent'>
}

/** Matchers for an app's page. They look again until they pass or time runs out, so await them. */
export interface PageAssertions extends PageMatchers {
  /**
   * The same matchers, each passing only on a look that shows the opposite.
   *
   * @example await expect(page).not.toHaveURL('/login')
   */
  readonly not: NegatedPageAssertions
  /**
   * Takes pictures of the page's viewport, at growing waits from 100 ms, until two in a row are the same and the last
   * matches the baseline `name` beside the test file, pixel by pixel, or time runs out. No pixel may differ unless the
   * options allow it. A missing baseline fails the check; run with `--update-screenshots` to write it.
   *
   * @example await expect(page).toHaveScreenshot('dashboard')
   */
  toHaveScreenshot(name: string, options?: ScreenshotOptions): Promise<void>
  /**
   * Waits until the ARIA tree of the page's body matches the snapshot, as a locator's does.
   *
   * @example await expect(page).toMatchAriaSnapshot('checkout')
   */
  toMatchAriaSnapshot(snapshot: string, options?: AssertionOptions): Promise<void>
}

/** A page's matchers after `.not`. */
export interface NegatedPageAssertions extends PageMatchers {
  readonly not: RetestTypeError<Misplaced['twice']>
  readonly toHaveScreenshot: RetestTypeError<Misplaced['screenshotNot']>
  readonly toMatchAriaSnapshot: RetestTypeError<Misplaced['ariaNot']>
}

/** Matchers that compare a value. `Result` is `void` for `expect`, and a promise for `expect.poll`. */
interface ValueMatchers<Actual, Result> {
  /**
   * Checks that the value is `expected`, compared with `Object.is`. `expected` must have the value's type.
   *
   * @example expect(count).toBe(2)
   */
  toBe(expected: NoInfer<Actual>): Result
  /**
   * Checks that the value equals `expected` deeply, as Playwright Test's: primitives by `Object.is`, own keys with a key
   * set to undefined left out, whatever the class, `Date`, `RegExp`, `URL` and `Error` each by what they show, `Map` and
   * `Set` by member in any order. Private fields are not seen. A buffer, a Promise, a weak collection, a Blob or a File
   * is refused by name.
   *
   * @example expect(task).toEqual({ title: 'Release checklist', done: false })
   */
  toEqual(expected: NoInfer<Actual>): Result
  /**
   * Checks that a string holds the text, case-sensitive, or that an array, a set or another iterable holds the item,
   * by SameValueZero.
   *
   * @example expect(tags).toContain('smoke')
   */
  readonly toContain: [Actual] extends [string]
    ? (text: string) => Result
    : [Actual] extends [Iterable<infer Item>]
      ? (item: Item) => Result
      : RetestTypeError<'toContain looks in a string, an array or another iterable.'>
  /**
   * Checks that the text matches the pattern anywhere, with the pattern's own flags, or holds a string, case-sensitive.
   *
   * @example expect(message).toMatch(/saved/i)
   */
  readonly toMatch: [Actual] extends [string] ? (pattern: RegExp | string) => Result : RetestTypeError<'toMatch is for strings.'>
}

/** `toThrow` as it is called: with nothing, part of the message, a `RegExp`, an error or an error class. */
type ThrowCall = (expected?: string | RegExp | Error | (abstract new (...args: never[]) => unknown)) => void

/**
 * A function `toThrow` may call: one that returns a promise is refused, since it ends later (R2). One that only throws
 * returns never, and one typed any may return anything; both are taken.
 */
type Thrower<Actual> = [Actual] extends [(...args: never[]) => infer Returned]
  ? IsAny<Returned> extends true
    ? ThrowCall
    : [Returned] extends [never]
      ? ThrowCall
      : [Returned] extends [PromiseLike<unknown>]
        ? RetestTypeError<'toThrow calls the function at once, and this one returns a promise. Await the call inside a try block instead.'>
        : ThrowCall
  : RetestTypeError<'toThrow calls a function. Pass the function itself, such as () => parse(text).'>

/** A matcher that compares numbers, refused on anything else. */
type NumberMatcher<Actual, Name extends string> = [Actual] extends [number | bigint] ? (bound: number | bigint) => void : RetestTypeError<`${Name} compares numbers.`>

/**
 * The rest of Playwright Test's value matchers, which `expect` checks at once. A value check is the test's
 * own: it never counts as a check of the page.
 */
interface MoreValueMatchers<Actual> {
  /**
   * Checks that the value equals `expected` deeply and strictly, as Playwright Test's: the same constructor, own keys
   * set to undefined included, the same holes in arrays. Private fields are not seen. The values `toEqual` refuses are
   * refused here too.
   *
   * @example expect(new Task('Release')).toStrictEqual(new Task('Release'))
   */
  toStrictEqual(expected: NoInfer<Actual>): void
  /**
   * Checks that an array or another iterable holds an item equal to `item`, as `toEqual` compares.
   *
   * @example expect(tasks).toContainEqual({ title: 'Release', done: false })
   */
  readonly toContainEqual: [Actual] extends [Iterable<infer Item>] ? (item: Item) => void : RetestTypeError<'toContainEqual looks in an array or another iterable.'>
  /**
   * Checks that the object holds every key of `expected`, each with a value that matches in turn.
   *
   * @example expect(task).toMatchObject({ title: 'Release' })
   */
  readonly toMatchObject: [Actual] extends [object] ? (expected: object) => void : RetestTypeError<'toMatchObject is for objects and arrays.'>
  /**
   * Checks the value's `length`.
   *
   * @example expect(tags).toHaveLength(2)
   */
  readonly toHaveLength: [Actual] extends [{ readonly length: number }] ? (length: number) => void : RetestTypeError<'toHaveLength reads a length, such as a string\'s or an array\'s.'>
  /**
   * Checks that the value has a property at `path`, own or inherited, equal to `value` when given.
   *
   * @example expect(task).toHaveProperty('owner.name', 'Ada')
   */
  toHaveProperty(path: string | readonly (string | number)[], value?: unknown): void
  /** Checks that the value is true in a condition. */
  toBeTruthy(): void
  /** Checks that the value is false in a condition: false, 0, -0, 0n, '', null, undefined or NaN. */
  toBeFalsy(): void
  /** Checks that the value is null. */
  toBeNull(): void
  /** Checks that the value is undefined. */
  toBeUndefined(): void
  /** Checks that the value is anything but undefined. */
  toBeDefined(): void
  /** Checks that the value is NaN. */
  toBeNaN(): void
  /** Checks that a number is greater than `bound`. */
  readonly toBeGreaterThan: NumberMatcher<Actual, 'toBeGreaterThan'>
  /** Checks that a number is greater than or equal to `bound`. */
  readonly toBeGreaterThanOrEqual: NumberMatcher<Actual, 'toBeGreaterThanOrEqual'>
  /** Checks that a number is less than `bound`. */
  readonly toBeLessThan: NumberMatcher<Actual, 'toBeLessThan'>
  /** Checks that a number is less than or equal to `bound`. */
  readonly toBeLessThanOrEqual: NumberMatcher<Actual, 'toBeLessThanOrEqual'>
  /**
   * Checks that a number is within half a unit of the `digits`th decimal place of `expected`, 2 when left out.
   *
   * @example expect(0.1 + 0.2).toBeCloseTo(0.3)
   */
  readonly toBeCloseTo: [Actual] extends [number] ? (expected: number, digits?: number) => void : RetestTypeError<'toBeCloseTo compares numbers.'>
  /** Checks that the value is an instance of `type`, as `instanceof` reads it. */
  toBeInstanceOf(type: abstract new (...args: never[]) => unknown): void
  /**
   * Calls the function once, at once, and checks that it threw: anything, an error whose message holds a string or
   * matches a `RegExp`, one with an error's message, or an instance of a class.
   *
   * @example expect(() => parsePrice('ten')).toThrow(/not a number/)
   */
  readonly toThrow: Thrower<Actual>
  /** The same as `toThrow`. */
  readonly toThrowError: Thrower<Actual>
}

/** The matchers of a web page's element, refused on a value. */
type ValueRefusals = { readonly [Matcher in keyof WebLocatorMatchers]: RetestTypeError<'This matcher is for locators. Use toBe on a value.'> }

/** A value's matchers after `.not`. */
interface NegatedValueAssertions<Actual> extends ValueMatchers<Actual, void>, MoreValueMatchers<Actual> {
  readonly not: RetestTypeError<Misplaced['twice']>
}

/** Matchers for a value. They check at once. */
export interface ValueAssertions<Actual> extends ValueMatchers<Actual, void>, MoreValueMatchers<Actual>, ValueRefusals {
  /**
   * The same matchers, each passing only on a value that shows the opposite.
   *
   * @example expect(items).not.toContain('Archived')
   */
  readonly not: NegatedValueAssertions<Actual>
  readonly resolves: RetestTypeError<'A value matcher checks a value, never a promise. Await the promise, then check its value.'>
  readonly rejects: RetestTypeError<'A value matcher checks a value, never a promise. Await the call inside a try block, then check what it threw.'>
  readonly toBeVisible: RetestTypeError<Misplaced['toBeVisible']>
  readonly toBeHidden: RetestTypeError<Misplaced['toBeHidden']>
  readonly toBeChecked: RetestTypeError<Misplaced['toBeChecked']>
  readonly toBeEnabled: RetestTypeError<Misplaced['toBeEnabled']>
  readonly toBeDisabled: RetestTypeError<Misplaced['toBeDisabled']>
  readonly toHaveText: RetestTypeError<Misplaced['toHaveText']>
  readonly toContainText: RetestTypeError<Misplaced['toContainText']>
  readonly toHaveCount: RetestTypeError<Misplaced['toHaveCount']>
  readonly toHaveValue: RetestTypeError<Misplaced['toHaveValue']>
  readonly toHaveURL: RetestTypeError<Misplaced['toHaveURL']>
  readonly toHaveTitle: RetestTypeError<Misplaced['toHaveTitle']>
  readonly toOverlap: RetestTypeError<Misplaced['toOverlap']>
  readonly toOverflowViewport: RetestTypeError<Misplaced['toOverflowViewport']>
  readonly toHaveClippedText: RetestTypeError<Misplaced['toHaveClippedText']>
  readonly toScrollHorizontally: RetestTypeError<Misplaced['toScrollHorizontally']>
  readonly toHaveScreenshot: RetestTypeError<Misplaced['toHaveScreenshot']>
  readonly [misaligned]: RetestTypeError<'This matcher is for locators. Use toBe on a value.'>
}

/** Matchers for `expect.poll`. Each calls the function again until its value passes, so await them. */
export interface PollAssertions<Value> extends ValueMatchers<Value, Promise<void>> {}

type IsAny<T> = 0 extends 1 & T ? true : false

/** The matchers `expect` offers for what it was given. */
export type Assertions<Actual> =
  IsAny<Actual> extends true
    ? RetestTypeError<'expect() received a value typed any. Write expect<T>(value) with its type.'>
    : [Actual] extends [NativeLocator]
      ? NativeLocatorAssertions
      : [Actual] extends [Locator]
      ? LocatorAssertions
      : [Actual] extends [Page | ElectronPage]
        ? PageAssertions
      : [Actual] extends [BrowserContext]
        ? ContextAssertions
      : [Actual] extends [PromiseLike<unknown>]
        ? RetestTypeError<'Await the promise before expect().'>
        : [Actual] extends [Secret]
          ? RetestTypeError<'A secret cannot be compared or printed.'>
          : ValueAssertions<Actual>

/** The matchers `expect.poll` offers for the value its function returns. */
type PollFor<Value> =
  IsAny<Value> extends true
    ? RetestTypeError<'expect.poll() read a value typed any. Give its function a return type.'>
    : [Value] extends [never]
      ? RetestTypeError<'expect.poll() needs a function that returns a value.'>
      : [Value] extends [Locator]
        ? RetestTypeError<'expect.poll() reads values. Pass the locator to expect() instead.'>
        : [Value] extends [Secret]
          ? RetestTypeError<'A secret cannot be compared or printed.'>
          : PollAssertions<Value>

/**
 * How `expect.poll` looks: `timeout` is its own budget in milliseconds, and `intervals` the waits between
 * looks in milliseconds, the last one repeating.
 */
export type PollOptions = { readonly timeout?: number | undefined; readonly intervals?: readonly number[] | undefined }

export interface Expect {
  /**
   * Checks something in a test. A locator gets matchers that wait and look again; any other value gets
   * matchers that check at once.
   *
   * @example
   * await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
   * expect(count).toBe(2)
   */
  <Actual>(actual: Actual): Assertions<Actual>
  /**
   * Like `expect`, but a check that does not pass lets the test go on. The test still fails at the end, with
   * every such failure.
   *
   * @example await expect.soft(page.getByTestId('task-count')).toHaveText('2')
   */
  soft<Actual>(actual: Actual): Assertions<Actual>
  /**
   * Calls `read` again until its value passes the matcher or time runs out. `read` may only read: an action
   * inside it fails the test, because it would run again on every look.
   *
   * @example await expect.poll(async () => (await fetch(url)).status).toBe(200)
   */
  poll<Read extends () => unknown>(read: Read, options?: PollOptions): PollFor<Awaited<ReturnType<Read>>>
  readonly any: RetestTypeError<Asymmetric['any']>
  readonly anything: RetestTypeError<Asymmetric['anything']>
  readonly objectContaining: RetestTypeError<Asymmetric['objectContaining']>
  readonly arrayContaining: RetestTypeError<Asymmetric['arrayContaining']>
  readonly stringContaining: RetestTypeError<Asymmetric['stringContaining']>
  readonly stringMatching: RetestTypeError<Asymmetric['stringMatching']>
  readonly closeTo: RetestTypeError<Asymmetric['closeTo']>
  readonly not: RetestTypeError<Asymmetric['not']>
}

function check<Actual>(actual: Actual): Assertions<Actual>
function check(actual: unknown): unknown {
  return expectation(actual, false)
}

function soft<Actual>(actual: Actual): Assertions<Actual>
function soft(actual: unknown): unknown {
  return expectation(actual, true)
}

function poll<Read extends () => unknown>(read: Read, options?: PollOptions): PollFor<Awaited<ReturnType<Read>>>
function poll(read: unknown, options?: unknown): unknown {
  const scope = requireScope('expect.poll()')
  if (!isReader(read)) throw misuse(`expect.poll() takes a function that reads a value, received ${formatValue(read)}.`, scope.run)
  const settings = readPollOptions(options)
  if (typeof settings === 'string') throw misuse(settings, scope.run)
  return new PollExpectation(scope, read, settings)
}

// An asymmetric matcher refused by name, inside a test as `unsupported`; `expect.not` is refused
// as it is read.
function leftOut(name: keyof Asymmetric): () => never {
  return () => {
    throw notInRetest(`expect.${name}`, asymmetric[name], requireScope(`expect.${name}()`))
  }
}

// The type check refuses each asymmetric matcher with its sentence, and the run refuses it by name, so the object is
// typed by its overload, as `check` is.
function expectApi(): Expect
function expectApi(): unknown {
  return Object.defineProperty(
    Object.assign(check, {
      soft,
      poll,
      any: leftOut('any'),
      anything: leftOut('anything'),
      objectContaining: leftOut('objectContaining'),
      arrayContaining: leftOut('arrayContaining'),
      stringContaining: leftOut('stringContaining'),
      stringMatching: leftOut('stringMatching'),
      closeTo: leftOut('closeTo'),
    }),
    'not',
    {
      get(): never {
        throw notInRetest('expect.not', asymmetric.not, requireScope('expect.not'))
      },
    },
  )
}

export const expect: Expect = expectApi()

function expectation(actual: unknown, soft: boolean): unknown {
  const scope = requireScope(soft ? 'expect.soft()' : 'expect()')
  const target = locatorTarget(actual)
  if (target !== undefined) return new LocatorExpectation(scope, target, { soft, negated: false })
  const page = pageTarget(actual)
  if (page !== undefined) return new PageExpectation(scope, page, { soft, negated: false })
  const context = contextTarget(actual)
  if (context !== undefined) return contextExpectation(new PageExpectation(scope, context, { soft, negated: false }, true))
  if (isThenable(actual)) throw misuse('Await the promise before expect().', scope.run)
  if (actual instanceof Secret) throw misuse('A secret cannot be compared or printed.', scope.run)
  return new ValueExpectation(scope, actual, soft)
}

/** How an expectation reports: soft lets the test go on, and negated passes only on the opposite. */
type Sense = { readonly soft: boolean; readonly negated: boolean }

class LocatorExpectation {
  readonly #scope: Scope
  readonly #target: LocatorTarget
  readonly #sense: Sense

  constructor(scope: Scope, target: LocatorTarget, sense: Sense) {
    this.#scope = scope
    this.#target = target
    this.#sense = sense
  }

  get not(): LocatorExpectation {
    if (this.#sense.negated) throw misuse(misplaced.twice, this.#scope.run)
    return new LocatorExpectation(this.#scope, this.#target, { ...this.#sense, negated: true })
  }

  toBeVisible(options?: unknown): Promise<void> {
    const { timeoutMs, values } = this.#read('toBeVisible', options, { visible: 'boolean' })
    return this.#assert(values['visible'] === false ? { matcher: 'toBeVisible', visible: false } : { matcher: 'toBeVisible' }, timeoutMs)
  }

  toBeHidden(options?: unknown): Promise<void> {
    return this.#assert({ matcher: 'toBeHidden' }, this.#read('toBeHidden', options).timeoutMs)
  }

  toBeSelected(options?: unknown): Promise<void> {
    return this.#assert({ matcher: 'toBeSelected' }, this.#read('toBeSelected', options).timeoutMs)
  }

  toBeChecked(options?: unknown): Promise<void> {
    const { timeoutMs, values } = this.#read('toBeChecked', options, { checked: 'boolean' })
    return this.#assert(values['checked'] === false ? { matcher: 'toBeChecked', checked: false } : { matcher: 'toBeChecked' }, timeoutMs)
  }

  toBeEnabled(options?: unknown): Promise<void> {
    const { timeoutMs, values } = this.#read('toBeEnabled', options, { enabled: 'boolean' })
    return this.#assert(values['enabled'] === false ? { matcher: 'toBeEnabled', enabled: false } : { matcher: 'toBeEnabled' }, timeoutMs)
  }

  toBeDisabled(options?: unknown): Promise<void> {
    return this.#assert({ matcher: 'toBeDisabled' }, this.#read('toBeDisabled', options).timeoutMs)
  }

  toBeEditable(options?: unknown): Promise<void> {
    const { timeoutMs, values } = this.#read('toBeEditable', options, { editable: 'boolean' })
    return this.#assert(values['editable'] === false ? { matcher: 'toBeEditable', editable: false } : { matcher: 'toBeEditable' }, timeoutMs)
  }

  toBeEmpty(options?: unknown): Promise<void> {
    return this.#assert({ matcher: 'toBeEmpty' }, this.#read('toBeEmpty', options).timeoutMs)
  }

  toBeFocused(options?: unknown): Promise<void> {
    return this.#assert({ matcher: 'toBeFocused' }, this.#read('toBeFocused', options).timeoutMs)
  }

  toBeAttached(options?: unknown): Promise<void> {
    const { timeoutMs, values } = this.#read('toBeAttached', options, { attached: 'boolean' })
    return this.#assert(values['attached'] === false ? { matcher: 'toBeAttached', attached: false } : { matcher: 'toBeAttached' }, timeoutMs)
  }

  toBeInViewport(options?: unknown): Promise<void> {
    const { timeoutMs, values } = this.#read('toBeInViewport', options, { ratio: 'ratio' })
    const ratio = values['ratio']
    return this.#assert(typeof ratio === 'number' ? { matcher: 'toBeInViewport', ratio } : { matcher: 'toBeInViewport' }, timeoutMs)
  }

  toHaveText(expected: unknown, options?: unknown): Promise<void> {
    const { timeoutMs, values } = this.#read('toHaveText', options, { ignoreCase: 'boolean' })
    const inCase = caseOption(values)
    if (typeof expected === 'string') return this.#assert({ matcher: 'toHaveText', text: expected, ...inCase }, timeoutMs)
    if (expected instanceof RegExp) return this.#assert({ matcher: 'toHaveText', pattern: textPatternOf(expected), ...inCase }, timeoutMs)
    // A copy, so the list the event sends is the one the assertion compared, whatever the test does to its own.
    if (isTextList(expected)) return this.#assert({ matcher: 'toHaveText', texts: expected.map(expectedText), ...inCase }, timeoutMs)
    throw misuse(`toHaveText() takes the expected text as a string or a RegExp, or a list of them, received ${formatValue(expected)}.`, this.#scope.run)
  }

  toContainText(expected: unknown, options?: unknown): Promise<void> {
    const { timeoutMs, values } = this.#read('toContainText', options, { ignoreCase: 'boolean' })
    const inCase = caseOption(values)
    const record = typeof expected === 'string' ? { matcher: 'toContainText' as const, text: expected, ...inCase }
      : expected instanceof RegExp ? { matcher: 'toContainText' as const, pattern: textPatternOf(expected), ...inCase }
      : isTextList(expected) ? { matcher: 'toContainText' as const, texts: expected.map(expectedText), ...inCase }
      : undefined
    if (record !== undefined) {
      // Playwright passes such a check on any element. A check that cannot fail proves nothing, so it is not taken; the
      // runner refuses it too (`checkRecordProblem`).
      const anything = containsAnything(record)
      if (anything !== undefined) {
        const { note, todo } = containsAnythingAdvice[anything.kind]
        throw misuse(`toContainText() got ${anything.phrase}, so the check proves nothing.${note}\n${todo}`, this.#scope.run)
      }
      return this.#assert(record, timeoutMs)
    }
    throw misuse(`toContainText() takes the text to look for as a string or a RegExp, or a list of them, received ${formatValue(expected)}.`, this.#scope.run)
  }

  toHaveCount(count: unknown, options?: unknown): Promise<void> {
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) return this.#assert({ matcher: 'toHaveCount', count }, this.#read('toHaveCount', options).timeoutMs)
    throw misuse(`toHaveCount() takes a whole number of elements, received ${formatValue(count)}.`, this.#scope.run)
  }

  toHaveValue(value: unknown, options?: unknown): Promise<void> {
    const { timeoutMs } = this.#read('toHaveValue', options)
    if (typeof value === 'string') return this.#assert({ matcher: 'toHaveValue', value }, timeoutMs)
    if (value instanceof RegExp) return this.#assert({ matcher: 'toHaveValue', pattern: textPatternOf(value) }, timeoutMs)
    throw misuse(`toHaveValue() takes the expected value as a string or a RegExp, received ${formatValue(value)}.`, this.#scope.run)
  }

  // As Playwright's: an object where the value would be, and no options after it, is the options.
  toHaveAttribute(name: unknown, value?: unknown, options?: unknown): Promise<void> {
    const { run } = this.#scope
    if (typeof name !== 'string' || name === '') throw misuse(`toHaveAttribute() takes the attribute's name, such as 'href', received ${formatValue(name)}.`, run)
    if (options === undefined && isPlainObject(value)) return this.#assert({ matcher: 'toHaveAttribute', name }, this.#read('toHaveAttribute', value).timeoutMs)
    if (value === undefined) return this.#assert({ matcher: 'toHaveAttribute', name }, this.#read('toHaveAttribute', options).timeoutMs)
    const { timeoutMs, values } = this.#read('toHaveAttribute', options, { ignoreCase: 'boolean' })
    const inCase = caseOption(values)
    if (typeof value === 'string') return this.#assert({ matcher: 'toHaveAttribute', name, value, ...inCase }, timeoutMs)
    if (value instanceof RegExp) return this.#assert({ matcher: 'toHaveAttribute', name, pattern: textPatternOf(value), ...inCase }, timeoutMs)
    throw misuse(`toHaveAttribute() takes the attribute's value as a string or a RegExp, received ${formatValue(value)}.`, run)
  }

  toHaveClass(expected: unknown, options?: unknown): Promise<void> {
    const { timeoutMs } = this.#read('toHaveClass', options)
    if (typeof expected === 'string') return this.#assert({ matcher: 'toHaveClass', value: expected }, timeoutMs)
    if (expected instanceof RegExp) return this.#assert({ matcher: 'toHaveClass', pattern: textPatternOf(expected) }, timeoutMs)
    if (isTextList(expected)) return this.#assert({ matcher: 'toHaveClass', texts: expected.map(expectedText) }, timeoutMs)
    throw misuse(`toHaveClass() takes the class attribute as a string or a RegExp, or a list of them, received ${formatValue(expected)}.`, this.#scope.run)
  }

  toHaveCSS(name: unknown, value: unknown, options?: unknown): Promise<void> {
    const { run } = this.#scope
    if (typeof name !== 'string' || name === '') throw misuse(`toHaveCSS() takes the CSS property's name, such as 'color', received ${formatValue(name)}.`, run)
    const { timeoutMs } = this.#read('toHaveCSS', options)
    if (typeof value === 'string') return this.#assert({ matcher: 'toHaveCSS', name, value }, timeoutMs)
    if (value instanceof RegExp) return this.#assert({ matcher: 'toHaveCSS', name, pattern: textPatternOf(value) }, timeoutMs)
    throw misuse(`toHaveCSS() takes the property's value as a string or a RegExp, received ${formatValue(value)}.`, run)
  }

  toHaveId(id: unknown, options?: unknown): Promise<void> {
    const { timeoutMs } = this.#read('toHaveId', options)
    if (typeof id === 'string') return this.#assert({ matcher: 'toHaveId', value: id }, timeoutMs)
    if (id instanceof RegExp) return this.#assert({ matcher: 'toHaveId', pattern: textPatternOf(id) }, timeoutMs)
    throw misuse(`toHaveId() takes the id as a string or a RegExp, received ${formatValue(id)}.`, this.#scope.run)
  }

  // It takes Playwright's arguments, so the Playwright dialect hands them on and the refusal reads the same.
  [imageLoaded](options?: unknown): Promise<void> {
    return this.#assert({ matcher: imageLoaded }, this.#read(imageLoaded, options).timeoutMs)
  }

  [misaligned](edge: unknown, options?: unknown): Promise<void> {
    const { run } = this.#scope
    if (!isAlignEdge(edge)) throw misuse(`${misaligned}() takes the line to compare, one of ${alignEdges.map((each) => `'${each}'`).join(', ')}, received ${formatValue(edge)}.`, run)
    const { timeoutMs } = this.#read(misaligned, options, { with: 'locators' })
    const given = isPlainObject(options) ? options['with'] : undefined
    const others = given === undefined ? [] : Array.isArray(given) ? given : [given]
    const recipes = others.map((other: unknown) => {
      const found = locatorTarget(other)
      if (found === undefined) throw misuse(`${misaligned}() takes other elements in { with } as locators, such as page.getByTestId('price'), received ${formatValue(other)}.`, run)
      if (found.run !== run) throw misuse('A locator in { with } belongs to another test. Find it again with its page.', run)
      if (found.app !== this.#target.app) throw misuse(`${misaligned}() compares elements of one page: ${describeLocator(this.#target.recipe)} is on ${this.#target.app} and ${describeLocator(found.recipe)} on ${found.app}.`, run)
      return found.recipe
    })
    return this.#measureWithin({ matcher: misaligned, edge, ...(recipes.length === 0 ? {} : { with: recipes }) }, timeoutMs)
  }

  // It takes Playwright's arguments, so the Playwright dialect hands them on and the refusal reads the same.
  toContainClass(_expected?: unknown, _options?: unknown): never {
    throw notInRetest('toContainClass', misplaced.toContainClass, this.#scope)
  }

  // It takes Playwright's arguments, so the Playwright dialect hands them on and the refusal reads the same.
  toHaveJSProperty(_name?: unknown, _value?: unknown, _options?: unknown): never {
    throw notInRetest('toHaveJSProperty', misplaced.toHaveJSProperty, this.#scope)
  }

  // It takes Playwright's arguments, so the Playwright dialect hands them on and the refusal reads the same.
  toHaveRole(_role?: unknown, _options?: unknown): never {
    throw notInRetest('toHaveRole', misplaced.toHaveRole, this.#scope)
  }

  // It takes Playwright's arguments, so the Playwright dialect hands them on and the refusal reads the same.
  toHaveAccessibleName(_name?: unknown, _options?: unknown): never {
    throw notInRetest('toHaveAccessibleName', misplaced.toHaveAccessibleName, this.#scope)
  }

  // It takes Playwright's arguments, so the Playwright dialect hands them on and the refusal reads the same.
  toHaveAccessibleDescription(_description?: unknown, _options?: unknown): never {
    throw notInRetest('toHaveAccessibleDescription', misplaced.toHaveAccessibleDescription, this.#scope)
  }

  // It takes Playwright's arguments, so the Playwright dialect hands them on and the refusal reads the same.
  toHaveAccessibleErrorMessage(_message?: unknown, _options?: unknown): never {
    throw notInRetest('toHaveAccessibleErrorMessage', misplaced.toHaveAccessibleErrorMessage, this.#scope)
  }

  // It takes Playwright's arguments, so the Playwright dialect hands them on and the refusal reads the same.
  toHaveValues(_values?: unknown, _options?: unknown): never {
    throw notInRetest('toHaveValues', misplaced.toHaveValues, this.#scope)
  }

  toMatchAriaSnapshot(snapshot: unknown, options?: unknown): Promise<void> {
    if (this.#sense.negated) throw misuse(misplaced.ariaNot, this.#scope.run)
    const { timeoutMs } = this.#read('toMatchAriaSnapshot', options)
    return this.#assert(ariaRecord(snapshot, this.#scope), timeoutMs)
  }

  toOverlap(other: unknown, options?: unknown): Promise<void> {
    const { run } = this.#scope
    const found = locatorTarget(other)
    if (found === undefined) throw misuse(`toOverlap() takes the other element's locator, such as page.getByTestId('help'), received ${formatValue(other)}.`, run)
    if (found.run !== run) throw misuse('The other locator belongs to another test. Find it again with its page.', run)
    if (found.app !== this.#target.app) {
      const own = describeLocator(this.#target.recipe)
      throw misuse(`toOverlap() compares two elements of one page: ${own} is on ${this.#target.app} and ${describeLocator(found.recipe)} on ${found.app}.`, run)
    }
    return this.#measure({ matcher: 'toOverlap', other: found.recipe }, options)
  }

  toOverflowViewport(options?: unknown): Promise<void> {
    return this.#measure({ matcher: 'toOverflowViewport' }, options)
  }

  toHaveClippedText(options?: unknown): Promise<void> {
    return this.#measure({ matcher: 'toHaveClippedText' }, options)
  }

  toHaveScreenshot(name: unknown, options?: unknown): Promise<void> {
    const { run, stepId } = this.#scope
    const { app, recipe } = this.#target
    const { soft, negated } = this.#sense
    const location = run.location()
    if (negated) throw misuse(misplaced.screenshotNot, run)
    if (this.#target.run !== run) throw misuse('This locator belongs to another test. Find it again with its page.', run)
    const call = readScreenshotCall(name, options, maskReader(run, app))
    if ('kind' in call) throw screenshotProblem(call, this.#scope)
    const label = `${soft ? 'expect.soft' : 'expect'}(${describeLocator(recipe)}).toHaveScreenshot()`
    return run.assertion(label, location, () => askCheck({ run, stepId, app, recipe, record: call.record, location, soft, timeoutMs: call.timeoutMs }), app)
  }

  toBe(): never {
    throw misuse(misplaced.toBe, this.#scope.run)
  }

  toEqual(): never {
    throw misuse(misplaced.toEqual, this.#scope.run)
  }

  toContain(): never {
    throw misuse(misplaced.toContain, this.#scope.run)
  }

  toMatch(): never {
    throw misuse(misplaced.toMatch, this.#scope.run)
  }

  #read(matcher: string, options: unknown, allowed: Readonly<Record<string, OptionKind>> = {}): MatcherOptions {
    if (this.#target.run !== this.#scope.run) throw misuse('This locator belongs to another test. Find it again with its page.', this.#scope.run)
    return readMatcherOptions(matcher, options, this.#scope, allowed)
  }

  #assert(matched: LocatorCheckRecord, timeoutMs: number | undefined): Promise<void> {
    const { run, stepId } = this.#scope
    const { app, recipe } = this.#target
    const { soft, negated } = this.#sense
    const location = run.location()
    if (this.#target.run !== run) throw misuse('This locator belongs to another test. Find it again with its page.', run)
    const record: LocatorCheckRecord = negated ? { ...matched, not: true } : matched
    const label = `${soft ? 'expect.soft' : 'expect'}(${describeLocator(recipe)})${negated ? '.not' : ''}.${matched.matcher}()`
    return run.assertion(label, location, () => askCheck({ run, stepId, app, recipe, record, location, soft, timeoutMs }), app)
  }

  #measure(matched: LayoutCheckRecord, options: unknown): Promise<void> {
    if (this.#target.run !== this.#scope.run) throw misuse('This locator belongs to another test. Find it again with its page.', this.#scope.run)
    return this.#measureWithin(matched, readAssertionOptions(matched.matcher, options, this.#scope))
  }

  #measureWithin(matched: LayoutCheckRecord, timeoutMs: number | undefined): Promise<void> {
    const { run, stepId } = this.#scope
    const { app, recipe } = this.#target
    const { soft, negated } = this.#sense
    const location = run.location()
    if (this.#target.run !== run) throw misuse('This locator belongs to another test. Find it again with its page.', run)
    const record: LayoutCheckRecord = negated ? { ...matched, not: true } : matched
    const label = `${soft ? 'expect.soft' : 'expect'}(${describeLocator(recipe)})${negated ? '.not' : ''}.${matched.matcher}()`
    return run.assertion(label, location, () => askCheck({ run, stepId, app, recipe, record, location, soft, timeoutMs }), app)
  }
}

class PageExpectation {
  readonly #scope: Scope
  readonly #target: PageTarget
  readonly #sense: Sense
  // A check of the page's browser context, made through `expect(page.context())`.
  readonly #context: boolean

  constructor(scope: Scope, target: PageTarget, sense: Sense, context = false) {
    this.#scope = scope
    this.#target = target
    this.#sense = sense
    this.#context = context
  }

  get not(): PageExpectation {
    if (this.#sense.negated) throw misuse(misplaced.twice, this.#scope.run)
    return new PageExpectation(this.#scope, this.#target, { ...this.#sense, negated: true }, this.#context)
  }

  toHaveSent(request: unknown, options?: unknown): Promise<void> {
    const { timeoutMs } = readMatcherOptions('toHaveSent', options, this.#scope)
    return this.#assert({ matcher: 'toHaveSent', request: readSentMatch(request, this.#scope), ...(this.#context ? { scope: 'context' as const } : {}) }, timeoutMs)
  }

  toHaveURL(url: unknown, options?: unknown): Promise<void> {
    const { run } = this.#scope
    // A function in the test would judge the page, which only Retest's own process does (R6).
    if (typeof url === 'function') {
      const happened = "toHaveURL() takes no function. Only Retest's own process judges the page, on an address it read itself."
      throw run.fail(ruleRefusal('R6', { class: 'usage', happened, todo: 'Pass the address as a string, a RegExp or a URLPattern.', location: run.location() }))
    }
    if (url instanceof URLPattern) return this.#assert({ matcher: 'toHaveURL', urlPattern: urlPatternParts(url) }, readMatcherOptions('toHaveURL', options, this.#scope).timeoutMs)
    const { timeoutMs, values } = readMatcherOptions('toHaveURL', options, this.#scope, { ignoreCase: 'boolean' })
    const inCase = caseOption(values)
    if (url instanceof RegExp) return this.#assert({ matcher: 'toHaveURL', pattern: textPatternOf(url), ...inCase }, timeoutMs)
    if (typeof url !== 'string' || url.trim() === '') {
      throw misuse(`toHaveURL() takes the address as a string, such as '/tasks', a RegExp or a URLPattern, received ${formatValue(url)}.`, run)
    }
    return this.#assert({ matcher: 'toHaveURL', url, ...inCase }, timeoutMs)
  }

  toHaveTitle(title: unknown, options?: unknown): Promise<void> {
    const { timeoutMs } = readMatcherOptions('toHaveTitle', options, this.#scope)
    if (typeof title === 'string') return this.#assert({ matcher: 'toHaveTitle', title }, timeoutMs)
    if (title instanceof RegExp) return this.#assert({ matcher: 'toHaveTitle', pattern: textPatternOf(title) }, timeoutMs)
    throw misuse(`toHaveTitle() takes the title as a string or a RegExp, received ${formatValue(title)}.`, this.#scope.run)
  }

  toScrollHorizontally(options?: unknown): Promise<void> {
    const { run, stepId } = this.#scope
    const { app } = this.#target
    const { soft, negated } = this.#sense
    const location = run.location()
    if (this.#target.run !== run) throw misuse('This page belongs to another test. Use the page this test was given.', run)
    const timeoutMs = readAssertionOptions('toScrollHorizontally', options, this.#scope)
    const record: LayoutCheckRecord = negated ? { matcher: 'toScrollHorizontally', not: true } : { matcher: 'toScrollHorizontally' }
    const label = `${soft ? 'expect.soft' : 'expect'}(page)${negated ? '.not' : ''}.toScrollHorizontally()`
    return run.assertion(label, location, () => askCheck({ run, stepId, app, recipe: undefined, record, location, soft, timeoutMs }), app)
  }

  toHaveScreenshot(name: unknown, options?: unknown): Promise<void> {
    const { run, stepId } = this.#scope
    const { app } = this.#target
    const { soft, negated } = this.#sense
    const location = run.location()
    if (negated) throw misuse(misplaced.screenshotNot, run)
    if (this.#target.run !== run) throw misuse('This page belongs to another test. Use the page this test was given.', run)
    const call = readScreenshotCall(name, options, maskReader(run, app))
    if ('kind' in call) throw screenshotProblem(call, this.#scope)
    const label = `${soft ? 'expect.soft' : 'expect'}(page).toHaveScreenshot()`
    return run.assertion(label, location, () => askCheck({ run, stepId, app, recipe: undefined, record: call.record, location, soft, timeoutMs: call.timeoutMs }), app)
  }

  // The page's tree is its body's, as Playwright's page.ariaSnapshot() reads it.
  toMatchAriaSnapshot(snapshot: unknown, options?: unknown): Promise<void> {
    const { run, stepId } = this.#scope
    const { app } = this.#target
    const { soft, negated } = this.#sense
    const location = run.location()
    if (negated) throw misuse(misplaced.ariaNot, run)
    if (this.#target.run !== run) throw misuse('This page belongs to another test. Use the page this test was given.', run)
    const { timeoutMs } = readMatcherOptions('toMatchAriaSnapshot', options, this.#scope)
    const record = ariaRecord(snapshot, this.#scope)
    const label = `${soft ? 'expect.soft' : 'expect'}(page).toMatchAriaSnapshot()`
    return run.assertion(label, location, () => askCheck({ run, stepId, app, recipe: { by: 'css', selector: 'body' }, record, location, soft, timeoutMs }), app)
  }

  toBe(): never {
    throw misuse(misplaced.toBe, this.#scope.run)
  }

  toEqual(): never {
    throw misuse(misplaced.toEqual, this.#scope.run)
  }

  #assert(matched: PageCheckRecord, timeoutMs: number | undefined): Promise<void> {
    const { run, stepId } = this.#scope
    const { app } = this.#target
    const { soft, negated } = this.#sense
    const location = run.location()
    if (this.#target.run !== run) throw misuse('This page belongs to another test. Use the page this test was given.', run)
    const record: PageCheckRecord = negated ? { ...matched, not: true } : matched
    const label = `${soft ? 'expect.soft' : 'expect'}(${this.#context ? 'page.context()' : 'page'})${negated ? '.not' : ''}.${matched.matcher}()`
    return run.assertion(label, location, () => askCheck({ run, stepId, app, recipe: undefined, record, location, soft, timeoutMs }), app)
  }
}

// `expect(page.context())`: toHaveSent alone, on every page of the context.
function contextExpectation(page: PageExpectation): ContextAssertions {
  return { get not() { return contextExpectation(page.not) }, toHaveSent: (request, options) => page.toHaveSent(request, options) }
}

// toHaveSent's request as the parent judges it: one method or status as a list, a RegExp as a pattern, the body as JSON
// or text, and a secret as its placeholder, which a request's value matches once the parent redacted it.
function readSentMatch(given: unknown, scope: Scope): SentMatch {
  if (!isPlainObject(given)) throw misuse(`toHaveSent() takes the request to look for, such as { method: 'POST', url: '/api/cart' }, received ${formatValue(given)}.`, scope.run)
  const { method, url, body, status } = given
  const unwritten = body === undefined || typeof body === 'string' || body instanceof RegExp ? undefined : unwrittenValue(body)
  if (unwritten !== undefined) throw misuse(`toHaveSent() cannot read its request: its body holds ${unwritten}, which JSON does not carry. Pass strings, finite numbers, true, false, null, lists and objects, or a RegExp as the whole body.`, scope.run)
  const list = (value: unknown): unknown => (value === undefined ? undefined : [value].flat())
  const sentBody = body === undefined ? undefined : typeof body === 'string' ? { text: body } : body instanceof RegExp ? { pattern: textPatternOf(body) } : { json: JSON.stringify(body) }
  const read = parse(sentMatchSchema, JSON.parse(JSON.stringify({ ...given, method: list(method), url: url instanceof RegExp ? textPatternOf(url) : url, body: sentBody, status: list(status) })))
  const problem = read.ok ? sentMatchProblem(read.value) : `${read.issues.map((issue) => `${issue.path.replace(/^\$\.?/, '')} (${issue.message})`).join(', ')}.`
  if (!read.ok || problem !== undefined) throw misuse(`toHaveSent() cannot read its request: ${problem}`, scope.run)
  return read.value
}

// The first value of a body object that JSON would drop or change: a RegExp, undefined, NaN, a BigInt or a loop.
function unwrittenValue(value: unknown, within: readonly object[] = []): string | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || value instanceof Secret) return undefined
  if (typeof value === 'number') return Number.isFinite(value) ? undefined : formatValue(value)
  if (typeof value === 'object' && within.includes(value)) return 'an object that holds itself'
  if (!Array.isArray(value) && !isPlainObject(value)) return formatValue(value)
  return Object.values(value).map((item) => unwrittenValue(item, [...within, value])).find((found) => found !== undefined)
}

// The value matchers `expect.poll` does not take, refused there by name.
const pollLeavesOut = [
  'toStrictEqual', 'toContainEqual', 'toMatchObject', 'toHaveLength', 'toHaveProperty', 'toBeTruthy', 'toBeFalsy', 'toBeNull', 'toBeUndefined',
  'toBeDefined', 'toBeNaN', 'toBeGreaterThan', 'toBeGreaterThanOrEqual', 'toBeLessThan', 'toBeLessThanOrEqual', 'toBeCloseTo', 'toBeInstanceOf',
  'toThrow', 'toThrowError',
] as const

class ValueExpectation {
  readonly #scope: Scope
  readonly #actual: unknown
  readonly #soft: boolean
  readonly #negated: boolean

  constructor(scope: Scope, actual: unknown, soft: boolean, negated = false) {
    this.#scope = scope
    this.#actual = actual
    this.#soft = soft
    this.#negated = negated
  }

  get not(): ValueExpectation {
    if (this.#negated) throw misuse(misplaced.twice, this.#scope.run)
    return new ValueExpectation(this.#scope, this.#actual, this.#soft, true)
  }

  // A promise handed to a value matcher would be checked before it settles, or never (R2).
  get resolves(): never {
    throw this.#promiseRefused('resolves')
  }

  get rejects(): never {
    throw this.#promiseRefused('rejects')
  }

  toBe(expected: unknown): void {
    this.#assert(sameCheck(expected))
  }

  toEqual(expected: unknown): void {
    this.#assert(equalCheck(expected))
  }

  toStrictEqual(expected: unknown): void {
    this.#assert(strictEqualCheck(expected))
  }

  toContain(expected: unknown): void {
    this.#assert(containCheck(expected))
  }

  toContainEqual(expected: unknown): void {
    this.#assert(containEqualCheck(expected))
  }

  toMatch(pattern: unknown): void {
    if (!(pattern instanceof RegExp) && typeof pattern !== 'string') throw misuse(`toMatch() takes a RegExp such as /saved/i, or a string, received ${formatValue(pattern)}.`, this.#scope.run)
    this.#assert(matchCheck(pattern))
  }

  toMatchObject(expected: unknown): void {
    if (typeof expected !== 'object' || expected === null) throw misuse(`toMatchObject() takes an object or an array to match, received ${formatValue(expected)}.`, this.#scope.run)
    this.#assert(matchObjectCheck(expected))
  }

  toHaveLength(length: unknown): void {
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) throw misuse(`toHaveLength() takes a whole number from 0, received ${formatValue(length)}.`, this.#scope.run)
    this.#assert(lengthCheck(length))
  }

  toHaveProperty(path: unknown, ...value: unknown[]): void {
    const { run } = this.#scope
    const valid = typeof path === 'string' || (Array.isArray(path) && path.every((key) => typeof key === 'string' || typeof key === 'number'))
    if (!valid) throw misuse(`toHaveProperty() takes a path such as 'address.city' or ['address', 'city'], received ${formatValue(path)}.`, run)
    if (value.length > 1) throw misuse(`toHaveProperty() takes a path and at most one value, received ${value.length} values.`, run)
    this.#assert(value.length === 0 ? propertyCheck(path) : propertyCheck(path, value[0]))
  }

  toBeTruthy(): void {
    this.#assert(truthyCheck())
  }

  toBeFalsy(): void {
    this.#assert(falsyCheck())
  }

  toBeNull(): void {
    this.#assert(nullCheck())
  }

  toBeUndefined(): void {
    this.#assert(undefinedCheck())
  }

  toBeDefined(): void {
    this.#assert(definedCheck())
  }

  toBeNaN(): void {
    this.#assert(nanCheck())
  }

  toBeGreaterThan(bound: unknown): void {
    this.#order('toBeGreaterThan', bound)
  }

  toBeGreaterThanOrEqual(bound: unknown): void {
    this.#order('toBeGreaterThanOrEqual', bound)
  }

  toBeLessThan(bound: unknown): void {
    this.#order('toBeLessThan', bound)
  }

  toBeLessThanOrEqual(bound: unknown): void {
    this.#order('toBeLessThanOrEqual', bound)
  }

  toBeCloseTo(expected: unknown, digits?: unknown): void {
    const { run } = this.#scope
    if (typeof expected !== 'number') throw misuse(`toBeCloseTo() takes the number to be close to, received ${formatValue(expected)}.`, run)
    if (digits !== undefined && (typeof digits !== 'number' || !Number.isSafeInteger(digits) || digits < 0)) throw misuse(`toBeCloseTo() takes the decimal places as a whole number from 0, received ${formatValue(digits)}.`, run)
    this.#assert(closeToCheck(expected, digits ?? 2))
  }

  toBeInstanceOf(type: unknown): void {
    if (!isClass(type)) throw misuse(`toBeInstanceOf() takes a class, such as Date or Error, received ${formatValue(type)}.`, this.#scope.run)
    this.#assert(instanceCheck(type))
  }

  toThrow(expected?: unknown): void {
    this.#throws('toThrow', expected)
  }

  toThrowError(expected?: unknown): void {
    this.#throws('toThrowError', expected)
  }

  toBeVisible(): never {
    throw misuse(misplaced.toBeVisible, this.#scope.run)
  }

  toBeHidden(): never {
    throw misuse(misplaced.toBeHidden, this.#scope.run)
  }

  toBeSelected(): never {
    throw misuse(misplaced.toBeSelected, this.#scope.run)
  }

  toBeChecked(): never {
    throw misuse(misplaced.toBeChecked, this.#scope.run)
  }

  toBeEnabled(): never {
    throw misuse(misplaced.toBeEnabled, this.#scope.run)
  }

  toBeDisabled(): never {
    throw misuse(misplaced.toBeDisabled, this.#scope.run)
  }

  toBeEditable(): never {
    throw misuse(forLocators('toBeEditable'), this.#scope.run)
  }

  toBeEmpty(): never {
    throw misuse(forLocators('toBeEmpty'), this.#scope.run)
  }

  toBeFocused(): never {
    throw misuse(forLocators('toBeFocused'), this.#scope.run)
  }

  toBeAttached(): never {
    throw misuse(forLocators('toBeAttached'), this.#scope.run)
  }

  toBeInViewport(): never {
    throw misuse(forLocators('toBeInViewport'), this.#scope.run)
  }

  toHaveText(): never {
    throw misuse(misplaced.toHaveText, this.#scope.run)
  }

  toContainText(): never {
    throw misuse(misplaced.toContainText, this.#scope.run)
  }

  toHaveCount(): never {
    throw misuse(misplaced.toHaveCount, this.#scope.run)
  }

  toHaveValue(): never {
    throw misuse(misplaced.toHaveValue, this.#scope.run)
  }

  toHaveAttribute(): never {
    throw misuse(forLocators('toHaveAttribute'), this.#scope.run)
  }

  toHaveClass(): never {
    throw misuse(forLocators('toHaveClass'), this.#scope.run)
  }

  toHaveCSS(): never {
    throw misuse(forLocators('toHaveCSS'), this.#scope.run)
  }

  toHaveId(): never {
    throw misuse(forLocators('toHaveId'), this.#scope.run)
  }

  [imageLoaded](): never {
    throw misuse(forLocators(imageLoaded), this.#scope.run)
  }

  [misaligned](): never {
    throw misuse(forLocators(misaligned), this.#scope.run)
  }

  toHaveURL(): never {
    throw misuse(misplaced.toHaveURL, this.#scope.run)
  }

  toHaveTitle(): never {
    throw misuse(misplaced.toHaveTitle, this.#scope.run)
  }

  toOverlap(): never {
    throw misuse(misplaced.toOverlap, this.#scope.run)
  }

  toOverflowViewport(): never {
    throw misuse(misplaced.toOverflowViewport, this.#scope.run)
  }

  toHaveClippedText(): never {
    throw misuse(misplaced.toHaveClippedText, this.#scope.run)
  }

  toScrollHorizontally(): never {
    throw misuse(misplaced.toScrollHorizontally, this.#scope.run)
  }

  toHaveScreenshot(): never {
    throw misuse(misplaced.toHaveScreenshot, this.#scope.run)
  }

  #order(matcher: OrderMatcher, bound: unknown): void {
    if (typeof bound !== 'number' && typeof bound !== 'bigint') throw misuse(`${matcher}() takes a number or a bigint, received ${formatValue(bound)}.`, this.#scope.run)
    this.#assert(orderCheck(matcher, bound))
  }

  // The function is called once, now, in the test's own scope. A Retest error from inside it, as an action refused,
  // stops the test as it would anywhere; a promise it returns cannot be judged now (R2).
  #throws(matcher: 'toThrow' | 'toThrowError', expected: unknown): void {
    const { run } = this.#scope
    if (!isThrownExpectation(expected)) {
      throw misuse(`${matcher}() takes nothing, part of the message, a RegExp, an error or an error class, received ${formatValue(expected)}.`, run)
    }
    const call = this.#actual
    if (typeof call !== 'function') throw misuse(`${matcher}() calls a function, received ${formatValue(call)}. Pass the function itself, such as () => parse(text).`, run)
    let called: Called
    try {
      const returned: unknown = Reflect.apply(call, undefined, [])
      if (isThenable(returned)) {
        // Settled quietly, so its own end is never an unhandled rejection; the test fails here, by name.
        Promise.resolve(returned).catch(() => undefined)
        const happened = `${matcher}() calls the function at once, and this one returned a promise, which ends later.`
        throw run.fail(ruleRefusal('R2', { class: 'usage', happened, todo: 'Await the call inside a try block instead, and check what it threw.', location: run.location() }))
      }
      called = { threw: false }
    } catch (error) {
      if (error instanceof RetestError) throw error
      called = { threw: true, error }
    }
    this.#assert(throwCheck(matcher, expected, called), called.threw ? called.error : undefined)
  }

  #promiseRefused(member: 'resolves' | 'rejects'): RetestError {
    const { run } = this.#scope
    const happened = `expect().${member} is not in Retest: a value matcher checks a value, never a promise.`
    return run.fail(ruleRefusal('R2', { class: 'usage', happened, todo: 'Await the promise first, then check its value, or what the page shows.', location: run.location() }))
  }

  #assert(check: ValueCheck, shownActual: unknown = this.#actual): void {
    const refused = check.refusal?.(this.#actual)
    if (refused !== undefined) throw misuse(refused, this.#scope.run)
    const notCompared = notComparedBy(check, this.#actual)
    if (notCompared !== undefined) throw notInRetest(check.matcher, notCompared, this.#scope)
    const judged = this.#negated ? negatedCheck(check) : check
    assertValue({ scope: this.#scope, check: judged, actual: this.#actual, shownActual, location: this.#scope.run.location(), soft: this.#soft })
  }
}

function isClass(value: unknown): value is abstract new (...args: never[]) => unknown {
  return typeof value === 'function'
}

// A matcher of a web page's element called on a value, with the sentence the type check gives.
function forLocators(matcher: string): string {
  return `${matcher} is for locators. Use toBe on a value.`
}

function isAlignEdge(value: unknown): value is AlignEdge {
  return alignEdges.some((edge) => edge === value)
}

function isThrownExpectation(value: unknown): value is ThrownExpectation {
  return value === undefined || typeof value === 'string' || value instanceof RegExp || value instanceof Error || isClass(value)
}

type PollSettings = { readonly timeoutMs?: number; readonly intervals?: readonly number[] }

class PollExpectation {
  readonly #scope: Scope
  readonly #read: () => unknown
  readonly #settings: PollSettings

  constructor(scope: Scope, read: () => unknown, settings: PollSettings) {
    this.#scope = scope
    this.#read = read
    this.#settings = settings
  }

  toBe(expected: unknown): Promise<void> {
    return this.#poll(sameCheck(expected))
  }

  toEqual(expected: unknown): Promise<void> {
    return this.#poll(equalCheck(expected))
  }

  toContain(expected: unknown): Promise<void> {
    return this.#poll(containCheck(expected))
  }

  toMatch(pattern: unknown): Promise<void> {
    if (!(pattern instanceof RegExp) && typeof pattern !== 'string') throw misuse(`toMatch() takes a RegExp such as /saved/i, or a string, received ${formatValue(pattern)}.`, this.#scope.run)
    return this.#poll(matchCheck(pattern))
  }

  // `.not` and the value matchers beyond these four stay out of expect.poll, each refused by name.
  get not(): never {
    throw notInRetest('expect.poll().not', 'expect.poll().not is not in Retest. Poll for the value you expect, with toBe, toEqual, toContain or toMatch.', this.#scope)
  }

  static {
    for (const matcher of pollLeavesOut) {
      Object.defineProperty(PollExpectation.prototype, matcher, {
        value(this: PollExpectation): never {
          const message = `expect.poll().${matcher}() is not in Retest, which polls with toBe, toEqual, toContain and toMatch. Return what you compare, and poll it with one of them, such as toBe(true).`
          throw notInRetest(`expect.poll().${matcher}`, message, requireScope('expect.poll()'))
        },
      })
    }
  }

  #poll(check: ValueCheck): Promise<void> {
    const { run, stepId } = this.#scope
    const location = run.location()
    const { timeoutMs, intervals } = this.#settings
    const read = this.#read
    return run.assertion(`expect.poll().${check.matcher}()`, location, () =>
      pollValue({ run, stepId, read, check, location, timeoutMs, intervals }),
    )
  }
}

function readPollOptions(options: unknown): PollSettings | string {
  if (options === undefined) return {}
  const shape = `expect.poll() options take timeout and intervals, such as { timeout: 10000, intervals: [100, 500] }, received ${formatValue(options)}.`
  if (typeof options !== 'object' || options === null || Array.isArray(options)) return shape
  if (Object.keys(options).some((key) => key !== 'timeout' && key !== 'intervals')) return shape
  const timeout = 'timeout' in options ? options.timeout : undefined
  const intervals = 'intervals' in options ? options.intervals : undefined
  if (timeout !== undefined && !isWholeMilliseconds(timeout, 1)) {
    return `expect.poll() takes timeout as a whole number of milliseconds from 1 to ${maxTimeout}, received ${formatValue(timeout)}.`
  }
  if (intervals !== undefined && !isWaits(intervals)) {
    return `expect.poll() takes intervals as a list of waits in whole milliseconds, such as [100, 500], received ${formatValue(intervals)}.`
  }
  return { ...(timeout === undefined ? {} : { timeoutMs: timeout }), ...(intervals === undefined ? {} : { intervals }) }
}

function isWholeMilliseconds(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= maxTimeout
}

function isWaits(value: unknown): value is readonly number[] {
  return Array.isArray(value) && value.length > 0 && value.every((wait) => isWholeMilliseconds(wait, 0))
}

function isReader(value: unknown): value is () => unknown {
  return typeof value === 'function'
}

function isTextList(value: unknown): value is readonly (string | RegExp)[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' || item instanceof RegExp)
}

function expectedText(item: string | RegExp): ExpectedText {
  return typeof item === 'string' ? item : textPatternOf(item)
}

/** What a matcher's option is: true or false, a ratio from 0 to 1, or locators its matcher reads itself. */
type OptionKind = 'boolean' | 'ratio' | 'locators'

/** A matcher's options as read: its own timeout, and each other option it takes, by name. */
type MatcherOptions = { readonly timeoutMs: number | undefined; readonly values: Readonly<Record<string, boolean | number>> }

// Options of Playwright's that Retest leaves out on purpose: each is refused by name, with where to find it.
const optionsNotInRetest: ReadonlySet<string> = new Set(['useInnerText', 'indeterminate', 'pseudo'])

/**
 * Reads a locator or page matcher's options: `{ timeout }` in whole milliseconds, and the options `allowed` names. The
 * timeout is returned as given; the check holds it to what the test has left. An option Retest leaves out on purpose fails
 * as `unsupported`, by name; any other unknown one as `usage`.
 */
function readMatcherOptions(matcher: string, options: unknown, scope: Scope, allowed: Readonly<Record<string, OptionKind>> = {}): MatcherOptions {
  if (options === undefined) return { timeoutMs: undefined, values: {} }
  const names = ['timeout', ...Object.keys(allowed)]
  const shape = `${matcher}() takes options such as { timeout: 2000 }, in milliseconds, received ${formatValue(options)}.`
  if (typeof options !== 'object' || options === null || Array.isArray(options)) throw misuse(shape, scope.run)
  const given = Object.entries(options).filter(([, value]) => value !== undefined)
  const left = given.find(([key]) => optionsNotInRetest.has(key))
  if (left !== undefined) throw notInRetest(`${matcher}({ ${left[0]} })`, optionLeftOut(matcher, left[0]), scope)
  if (given.some(([key]) => !names.includes(key))) {
    throw misuse(`${shape} ${names.length === 1 ? 'Its only option is timeout.' : `Its options are ${names.slice(0, -1).join(', ')} and ${names.at(-1)}.`}`, scope.run)
  }
  const values: Record<string, boolean | number> = {}
  let timeoutMs: number | undefined
  for (const [key, value] of given) {
    if (key === 'timeout') {
      if (!isWholeMilliseconds(value, 1)) throw misuse(`The timeout option of ${matcher}() must be a whole number of milliseconds from 1 to ${maxTimeout}, received ${formatValue(value)}.`, scope.run)
      timeoutMs = value
    } else if (allowed[key] === 'locators') {
      continue
    } else if (allowed[key] === 'ratio') {
      if (typeof value !== 'number' || !(value >= 0 && value <= 1)) throw misuse(`The ${key} option of ${matcher}() must be a number from 0 to 1, received ${formatValue(value)}.`, scope.run)
      values[key] = value
    } else {
      if (typeof value !== 'boolean') throw misuse(`The ${key} option of ${matcher}() must be true or false, received ${formatValue(value)}.`, scope.run)
      values[key] = value
    }
  }
  return { timeoutMs, values }
}

/** A layout or screenshot matcher's options: `{ timeout }` alone. */
function readAssertionOptions(matcher: string, options: unknown, scope: Scope): number | undefined {
  return readMatcherOptions(matcher, options, scope).timeoutMs
}

// The sentence an option Retest leaves out fails with, the matcher named as the test wrote it.
function optionLeftOut(matcher: string, option: string): string {
  if (option === 'indeterminate') return misplaced.indeterminate
  if (option === 'pseudo') return misplaced.pseudo
  return `${matcher}(…, { useInnerText }) is not in Retest, which reads the element's text nodes. Leave it out, or read innerText with page.evaluate() and check it with toBe(), a check that does not count as a check of the page (R2). ${evaluateRaw}`
}

// `ignoreCase` as the record carries it, when the test gave it.
function caseOption(values: Readonly<Record<string, boolean | number>>): { ignoreCase?: boolean } {
  const ignoreCase = values['ignoreCase']
  return typeof ignoreCase === 'boolean' ? { ignoreCase } : {}
}

// A matcher or an option of Playwright's that Retest leaves out on purpose: `unsupported`, by name.
function notInRetest(matcher: string, message: string, scope: Scope): RetestError {
  const { run } = scope
  return run.fail({ ...failure('unsupported', message, run.location()), details: { matcher } })
}

// toMatchAriaSnapshot's snapshot: the tree, when the text has a line break or starts with `-`, and else a baseline's name.
function ariaRecord(snapshot: unknown, scope: Scope): LocatorCheckRecord {
  if (typeof snapshot !== 'string') throw misuse(`toMatchAriaSnapshot() takes the tree or the name of its baseline first, and options after it, such as toMatchAriaSnapshot('checkout', { timeout: 5000 }), received ${formatValue(snapshot)}.`, scope.run)
  const inline = snapshot.includes('\n') || snapshot.trim().startsWith('-') || snapshot.trim() === ''
  const record = inline ? { matcher: 'toMatchAriaSnapshot' as const, text: snapshot } : { matcher: 'toMatchAriaSnapshot' as const, name: snapshot }
  const problem = ariaSnapshotProblem(record)
  if (problem !== undefined) throw misuse(`toMatchAriaSnapshot() ${problem}`, scope.run)
  return record
}

// What toHaveScreenshot throws for options it cannot take: a misuse as `usage`, an option Retest leaves out as
// `unsupported`.
function screenshotProblem(problem: ScreenshotCallProblem, scope: Scope): RetestError {
  return problem.kind === 'leftOut' ? notInRetest(`toHaveScreenshot({ ${problem.option ?? ''} })`, problem.message, scope) : misuse(problem.message, scope.run)
}

// Reads a mask's locator for a picture of `app` in this test: its recipe, or why it cannot mask.
function maskReader(run: Scope['run'], app: string): MaskReader {
  return (value) => {
    const found = locatorTarget(value)
    if (found === undefined) return `The mask option of toHaveScreenshot() takes locators, such as page.getByTestId('clock'), received ${formatValue(value)}.`
    if (found.run !== run) return 'A locator in the mask option belongs to another test. Find it again with its page.'
    if (found.app !== app) return `toHaveScreenshot() masks elements of the page it pictures: ${describeLocator(found.recipe)} is on ${found.app}, and the picture is of ${app}.`
    return found.recipe
  }
}
