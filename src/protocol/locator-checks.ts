import type { Observation, PageLookPart, PageObservation } from './commands.ts'
import type { LayoutCheckRecord } from './layout-checks.ts'
import type { TextPattern } from './locator.ts'
import type { LookFacts, ObservedFacts, WithheldFact, WithheldValue } from './look-facts.ts'
import type { UrlPatternParts } from './routes.ts'
import { observedItemLimit } from './commands.ts'
import { layoutCheckRecordSchema, layoutMatchers } from './layout-checks.ts'
import { describeTextMatch, patternMatches, patternProblem, textPatternSchema } from './locator.ts'
import { textAsWritten, valueWithheldFromRecord } from './observation-record.ts'
import { titleReadLimit } from './page-facts.ts'
import { describeRoutePattern, urlPatternPartNames, urlPatternPartsSchema } from './routes.ts'
import { s, type Schema } from './schema.ts'
import { screenshotCheckProblem, screenshotCheckRecordSchema, type ScreenshotCheckRecord } from './screenshot.ts'
import { checkText, quoteText, textComparison } from './text.ts'

/** What a locator assertion looks for in each observation. */
export type LocatorCheck = {
  /** The matcher as the test wrote it: `not.` before it when negated. */
  readonly matcher: string
  readonly expected: string
  readonly comparison?: string
  /** A check about the one element that matches: none is `not_found`, and several `ambiguous`. */
  readonly single: boolean
  passes(observation: Observation): boolean
  actual(observation: Observation): string | null
  /** Why the elements that matched did not pass, as a sentence. */
  mismatch(observation: Observation, locator: string): string
  /**
   * Why the check is not made on the one element that matched at all, as `toBeLoaded` on an element that is not an
   * image: it fails at once, as `unsupported`, either way. Absent on a check that is made on any element.
   */
  refused?(observation: Observation, locator: string): string | undefined
}

/** A text, or a pattern searched for in it, as a list given to `toHaveText` holds them. */
export type ExpectedText = string | TextPattern

/** Marks a check the test negated with `.not`. */
type Negation = { not?: true }

/**
 * The name of the matcher that checks an image loaded, kept here alone so it can change in one place: the records, the
 * runner, `expect` and the Playwright dialect read it from here.
 */
export const imageLoaded = 'toBeLoaded'

/** `ignoreCase` as the test gave it: true compares in any case; false takes the `i` flag off a `RegExp` (C-048). */
type CaseOption = { ignoreCase?: boolean }

/**
 * A locator matcher and its arguments, whole, and `not` when the test negated it. The test process sends it with
 * each locator assertion, and the parent rebuilds the check from it to judge the observation the assertion names. A
 * state matcher's own option that turns it around, as `toBeVisible({ visible: false })`, is kept only when false.
 */
export type LocatorCheckRecord = Negation &
  (
    | { matcher: 'toBeHidden' | 'toBeSelected' | 'toBeDisabled' | 'toBeEmpty' | 'toBeFocused' | typeof imageLoaded }
    | { matcher: 'toBeVisible'; visible?: false }
    | { matcher: 'toBeChecked'; checked?: false }
    | { matcher: 'toBeEnabled'; enabled?: false }
    | { matcher: 'toBeEditable'; editable?: false }
    | { matcher: 'toBeAttached'; attached?: false }
    | { matcher: 'toBeInViewport'; ratio?: number }
    | ({ matcher: 'toHaveText'; text: string } & CaseOption)
    | ({ matcher: 'toHaveText'; pattern: TextPattern } & CaseOption)
    | ({ matcher: 'toHaveText'; texts: ExpectedText[] } & CaseOption)
    | ({ matcher: 'toContainText'; text: string } & CaseOption)
    | ({ matcher: 'toContainText'; pattern: TextPattern } & CaseOption)
    | ({ matcher: 'toContainText'; texts: ExpectedText[] } & CaseOption)
    | { matcher: 'toHaveCount'; count: number }
    | { matcher: 'toHaveValue'; value: string }
    | { matcher: 'toHaveValue'; pattern: TextPattern }
    | { matcher: 'toHaveAttribute'; name: string }
    | ({ matcher: 'toHaveAttribute'; name: string; value: string } & CaseOption)
    | ({ matcher: 'toHaveAttribute'; name: string; pattern: TextPattern } & CaseOption)
    | { matcher: 'toHaveClass'; value: string }
    | { matcher: 'toHaveClass'; pattern: TextPattern }
    | { matcher: 'toHaveClass'; texts: ExpectedText[] }
    | { matcher: 'toHaveCSS'; name: string; value: string }
    | { matcher: 'toHaveCSS'; name: string; pattern: TextPattern }
    | { matcher: 'toHaveId'; value: string }
    | { matcher: 'toHaveId'; pattern: TextPattern }
  )

/** A page matcher and its arguments, whole, and `not` when the test negated it. */
export type PageCheckRecord = Negation &
  (
    | ({ matcher: 'toHaveURL'; url: string } & CaseOption)
    | ({ matcher: 'toHaveURL'; pattern: TextPattern } & CaseOption)
    | { matcher: 'toHaveURL'; urlPattern: UrlPatternParts }
    | { matcher: 'toHaveTitle'; title: string }
    | { matcher: 'toHaveTitle'; pattern: TextPattern }
  )

/**
 * Any check an assertion that rests on a look carries: one about a locator's elements, one about the page, or one that
 * measures the page's layout.
 */
export type CheckRecord = LocatorCheckRecord | PageCheckRecord | LayoutCheckRecord | ScreenshotCheckRecord

const not = s.optional(s.literal(true))
const off = s.optional(s.literal(false))
const ignoreCase = s.optional(s.boolean())
const expectedText = s.union([s.string(), textPatternSchema])

export const locatorCheckRecordSchema: Schema<LocatorCheckRecord> = s.union([
  s.object({ matcher: s.enum(['toBeHidden', 'toBeSelected', 'toBeDisabled', 'toBeEmpty', 'toBeFocused', imageLoaded]), not }),
  s.object({ matcher: s.literal('toBeVisible'), visible: off, not }),
  s.object({ matcher: s.literal('toBeChecked'), checked: off, not }),
  s.object({ matcher: s.literal('toBeEnabled'), enabled: off, not }),
  s.object({ matcher: s.literal('toBeEditable'), editable: off, not }),
  s.object({ matcher: s.literal('toBeAttached'), attached: off, not }),
  s.object({ matcher: s.literal('toBeInViewport'), ratio: s.optional(s.number({ min: 0 })), not }),
  s.object({ matcher: s.literal('toHaveText'), text: s.string(), ignoreCase, not }),
  s.object({ matcher: s.literal('toHaveText'), pattern: textPatternSchema, ignoreCase, not }),
  s.object({ matcher: s.literal('toHaveText'), texts: s.array(expectedText), ignoreCase, not }),
  s.object({ matcher: s.literal('toContainText'), text: s.string(), ignoreCase, not }),
  s.object({ matcher: s.literal('toContainText'), pattern: textPatternSchema, ignoreCase, not }),
  s.object({ matcher: s.literal('toContainText'), texts: s.array(expectedText), ignoreCase, not }),
  s.object({ matcher: s.literal('toHaveCount'), count: s.number({ integer: true, min: 0 }), not }),
  s.object({ matcher: s.literal('toHaveValue'), value: s.string(), not }),
  s.object({ matcher: s.literal('toHaveValue'), pattern: textPatternSchema, not }),
  s.object({ matcher: s.literal('toHaveAttribute'), name: s.string(), not }),
  s.object({ matcher: s.literal('toHaveAttribute'), name: s.string(), value: s.string(), ignoreCase, not }),
  s.object({ matcher: s.literal('toHaveAttribute'), name: s.string(), pattern: textPatternSchema, ignoreCase, not }),
  s.object({ matcher: s.literal('toHaveClass'), value: s.string(), not }),
  s.object({ matcher: s.literal('toHaveClass'), pattern: textPatternSchema, not }),
  s.object({ matcher: s.literal('toHaveClass'), texts: s.array(expectedText), not }),
  s.object({ matcher: s.literal('toHaveCSS'), name: s.string(), value: s.string(), not }),
  s.object({ matcher: s.literal('toHaveCSS'), name: s.string(), pattern: textPatternSchema, not }),
  s.object({ matcher: s.literal('toHaveId'), value: s.string(), not }),
  s.object({ matcher: s.literal('toHaveId'), pattern: textPatternSchema, not }),
])

export const pageCheckRecordSchema: Schema<PageCheckRecord> = s.union([
  s.object({ matcher: s.literal('toHaveURL'), url: s.string(), ignoreCase, not }),
  s.object({ matcher: s.literal('toHaveURL'), pattern: textPatternSchema, ignoreCase, not }),
  s.object({ matcher: s.literal('toHaveURL'), urlPattern: urlPatternPartsSchema, not }),
  s.object({ matcher: s.literal('toHaveTitle'), title: s.string(), not }),
  s.object({ matcher: s.literal('toHaveTitle'), pattern: textPatternSchema, not }),
])

export const checkRecordSchema: Schema<CheckRecord> = s.union([locatorCheckRecordSchema, pageCheckRecordSchema, layoutCheckRecordSchema, screenshotCheckRecordSchema])

/**
 * Whether a check is about the page rather than a locator's elements.
 *
 * @example isPageCheck({ matcher: 'toHaveTitle', title: 'Tasks' }) // true
 */
export function isPageCheck(record: CheckRecord): record is PageCheckRecord {
  return record.matcher === 'toHaveURL' || record.matcher === 'toHaveTitle'
}

/**
 * Whether a check measures the page's layout rather than reading a locator's elements or the page's address and title.
 *
 * @example isLayoutCheck({ matcher: 'toScrollHorizontally', not: true }) // true
 */
export function isLayoutCheck(record: CheckRecord): record is LayoutCheckRecord {
  return layoutMatchers.some((matcher) => matcher === record.matcher)
}

/**
 * Whether a check compares a picture of the page or of an element with a baseline.
 *
 * @example isScreenshotCheck({ matcher: 'toHaveScreenshot', name: 'dashboard' }) // true
 */
export function isScreenshotCheck(record: CheckRecord): record is ScreenshotCheckRecord {
  return record.matcher === 'toHaveScreenshot'
}

const lookMatchers: ReadonlySet<string> = new Set([
  'toBeVisible',
  'toBeHidden',
  'toBeChecked',
  'toBeSelected',
  'toBeEnabled',
  'toBeDisabled',
  'toBeEditable',
  'toBeEmpty',
  'toBeFocused',
  'toBeAttached',
  'toBeInViewport',
  imageLoaded,
  'toHaveText',
  'toContainText',
  'toHaveCount',
  'toHaveValue',
  'toHaveAttribute',
  'toHaveClass',
  'toHaveCSS',
  'toHaveId',
  'toHaveURL',
  'toHaveTitle',
  ...layoutMatchers,
  'toHaveScreenshot',
])

/**
 * Whether a matcher, as an event writes it, `not.` included, is a locator or page matcher, whose pass only a look the
 * parent served can carry.
 *
 * @example decidedByLook('not.toHaveURL') // true
 */
export function decidedByLook(matcher: string): boolean {
  return lookMatchers.has(matcher.startsWith('not.') ? matcher.slice('not.'.length) : matcher)
}

/**
 * Why the parent cannot judge a check a test process sent, or undefined when it can: a pattern that is not a regular
 * expression. The test's own API never sends one.
 *
 * @example checkRecordProblem({ matcher: 'toHaveText', pattern: { pattern: '(', flags: '' } }) // 'Invalid regular expression: …'
 */
export function checkRecordProblem(record: CheckRecord): string | undefined {
  if (isScreenshotCheck(record)) return screenshotCheckProblem(record)
  if (record.matcher === 'toBeInViewport' && record.ratio !== undefined && record.ratio > 1) return `a ratio of ${record.ratio}, past 1`
  if ((record.matcher === 'toHaveAttribute' || record.matcher === 'toHaveCSS') && record.name === '') return `a ${record.matcher} check with no name`
  if ('urlPattern' in record) return urlPatternProblem(record.urlPattern)
  const patterns = 'pattern' in record ? [record.pattern] : 'texts' in record ? record.texts.filter((text) => typeof text !== 'string') : []
  for (const pattern of patterns) {
    const problem = patternProblem(pattern)
    if (problem !== undefined) return problem
  }
  const anything = containsAnything(record)
  return anything === undefined ? undefined : `toContainText() with ${anything.phrase}, so it passes on any element`
}

// Texts a pattern is tried on to tell whether it finds a match in any text: an empty one, a word, spaces and a line
// break, and a mix of letters, digits and signs. A pattern that matches all of them, as /.*/ or /x?/ does, matches
// whatever an element holds; one that needs any part of a text, or the whole of an empty one, as /^$/ does, fails one.
const anyTextProbes: readonly string[] = ['', 'Retest', ' \n', 'a1 B2-?']

/**
 * Why a `toContainText()` check passes on any element, so it proves nothing, or undefined when it can fail: an empty or
 * blank text, which every element contains; a pattern that finds a match in any text, as `/x?/` does; an empty list,
 * which any matches hold, none included; or a list that holds one of the first two. `kind` says which.
 *
 * @example containsAnything({ matcher: 'toContainText', text: '  ' })?.phrase // 'an empty text, which every element contains'
 */
export function containsAnything(record: CheckRecord): { readonly kind: 'text' | 'pattern' | 'list' | 'empty-list'; readonly phrase: string } | undefined {
  if (record.matcher !== 'toContainText') return undefined
  if ('text' in record) return checkText(record.text) === '' ? { kind: 'text', phrase: 'an empty text, which every element contains' } : undefined
  if ('pattern' in record) return matchesAnyText(record.pattern) ? { kind: 'pattern', phrase: `the pattern ${describeTextMatch(record.pattern)}, which finds a match in any text` } : undefined
  if (record.texts.length === 0) return { kind: 'empty-list', phrase: 'an empty list, which any elements match, none included' }
  const found = record.texts.find((text) => (typeof text === 'string' ? checkText(text) === '' : matchesAnyText(text)))
  if (found === undefined) return undefined
  const part = typeof found === 'string' ? 'an empty text, which every element contains' : `the pattern ${describeTextMatch(found)}, which finds a match in any text`
  return { kind: 'list', phrase: `a list that holds ${part}` }
}

function matchesAnyText({ pattern, flags }: TextPattern): boolean {
  const unanchored = new RegExp(pattern, flags.replace(/[gy]/g, ''))
  return anyTextProbes.every((probe) => unanchored.test(probe))
}

/**
 * A locator check with every text it compares with passed through `map`, patterns' sources included, as the parent
 * records what it judged with each secret value hidden.
 *
 * @example mapLocatorCheckText({ matcher: 'toHaveText', text: 'Hi hunter2' }, (text) => text.replaceAll('hunter2', '{{password}}'))
 */
export function mapLocatorCheckText(record: LocatorCheckRecord, map: (text: string) => string): LocatorCheckRecord {
  if ('pattern' in record) return { ...record, pattern: mapPattern(record.pattern, map) }
  if ('texts' in record) return { ...record, texts: record.texts.map((text) => (typeof text === 'string' ? map(text) : mapPattern(text, map))) }
  if ('text' in record) return { ...record, text: map(record.text) }
  if ('value' in record) return { ...record, value: map(record.value) }
  return record
}

/**
 * A page check with the address, title or pattern it compares with passed through `map`.
 *
 * @example mapPageCheckText({ matcher: 'toHaveTitle', title: 'Hi hunter2' }, (text) => text.replaceAll('hunter2', '{{password}}'))
 */
export function mapPageCheckText(record: PageCheckRecord, map: (text: string) => string): PageCheckRecord {
  if ('pattern' in record) return { ...record, pattern: mapPattern(record.pattern, map) }
  if ('url' in record) return { ...record, url: map(record.url) }
  if ('urlPattern' in record) return { ...record, urlPattern: mapUrlPatternParts(record.urlPattern, map) }
  return { ...record, title: map(record.title) }
}

function mapPattern(pattern: TextPattern, map: (text: string) => string): TextPattern {
  return { ...pattern, pattern: map(pattern.pattern) }
}

/**
 * The rule the test process polls with and the parent judges with. A state matcher's option that turns it around, as
 * `toBeEnabled({ enabled: false })`, judges as its negation does, as Playwright's does, and keeps its own name.
 *
 * @example locatorCheck({ matcher: 'toHaveText', text: 'Saved' }).passes(observation)
 */
export function locatorCheck(record: LocatorCheckRecord): LocatorCheck {
  return inWrittenWords(builtCheck(record))
}

// R1 (D143): a check is judged on the look as it is, and its `actual` and words read the look's text as every record
// writes it (`textAsWritten`), with a sentence that says what [withheld] stands for when it shows.
const withheldTextNote = 'Retest writes [withheld] in place of the text of a field it typed a secret into (R1).'

function inWrittenWords(check: LocatorCheck): LocatorCheck {
  return {
    ...check,
    actual: (observation) => check.actual(textAsWritten(observation)),
    mismatch: (observation, locator) => {
      const words = check.mismatch(textAsWritten(observation), locator)
      return observation.textWithheld === undefined || !words.includes('[withheld]') ? words : `${words} ${withheldTextNote}`
    },
  }
}

function builtCheck(record: LocatorCheckRecord): LocatorCheck {
  const negated = record.not === true
  switch (record.matcher) {
    case 'toBeVisible':
      if (record.visible === false) return renamed(negated ? someVisibleCheck() : hiddenCheck(), 'toBeVisible', negated)
      return single(visibleRule, negated)
    case 'toBeHidden':
      return negated ? someVisibleCheck() : hiddenCheck()
    case 'toBeChecked':
      return turned(checkedRule, negated, record.checked === false)
    case 'toBeSelected':
      return single(selectedRule, negated)
    case 'toBeEnabled':
      return turned(enabledRule, negated, record.enabled === false)
    case 'toBeDisabled':
      return single(disabledRule, negated)
    case 'toBeEditable':
      return turned(editableRule, negated, record.editable === false)
    case 'toBeAttached':
      return turned(attachedRule, negated, record.attached === false)
    case 'toBeEmpty':
      return single(emptyRule, negated)
    case 'toBeFocused':
      return single(focusedRule, negated)
    case 'toBeInViewport':
      return single(viewportRule(record.ratio ?? 0), negated)
    case imageLoaded:
      return single(loadedRule, negated)
    case 'toHaveText':
      if ('texts' in record) return textsCheck(record.texts, negated, record.ignoreCase)
      return single('pattern' in record ? patternRule('toHaveText', record.pattern, record.ignoreCase) : textRule(record.text, record.ignoreCase === true), negated)
    case 'toContainText':
      if ('texts' in record) return containedTextsCheck(record.texts, negated, record.ignoreCase)
      return single('pattern' in record ? patternRule('toContainText', record.pattern, record.ignoreCase) : containRule(record.text, record.ignoreCase === true), negated)
    case 'toHaveCount':
      return countCheck(record.count, negated)
    case 'toHaveValue':
      return single('pattern' in record ? valuePatternRule(record.pattern) : valueRule(record.value), negated)
    case 'toHaveAttribute':
      if ('value' in record) return single(attributeRule(record.name, record.value, record.ignoreCase), negated)
      if ('pattern' in record) return single(attributeRule(record.name, record.pattern, record.ignoreCase), negated)
      return single(attributePresentRule(record.name), negated)
    case 'toHaveClass':
      if ('texts' in record) return classesCheck(record.texts, negated)
      return single(heldFactRule({ matcher: 'toHaveClass', what: 'class attribute', expected: 'pattern' in record ? record.pattern : record.value, read: (facts) => facts.classes?.[0] }), negated)
    case 'toHaveCSS':
      return single(heldFactRule({ matcher: 'toHaveCSS', what: `CSS ${record.name}`, expected: 'pattern' in record ? record.pattern : record.value, read: (facts) => facts.css }), negated)
    case 'toHaveId':
      return single(heldFactRule({ matcher: 'toHaveId', what: 'id', expected: 'pattern' in record ? record.pattern : record.value, read: (facts) => facts.id }), negated)
  }
}

/**
 * The facts a look must read for a check, besides what every look reads, or undefined when it needs none (C-049).
 *
 * @example lookFactsFor({ matcher: 'toHaveAttribute', name: 'href' }) // { attribute: 'href' }
 */
export function lookFactsFor(record: CheckRecord): LookFacts | undefined {
  switch (record.matcher) {
    case 'toBeEditable':
      return { editable: true }
    case 'toBeEmpty':
      return { empty: true }
    case 'toBeFocused':
      return { focused: true }
    case 'toBeInViewport':
      return { viewport: true }
    case 'toHaveAttribute':
      return { attribute: record.name }
    case 'toHaveCSS':
      return { css: record.name }
    case 'toHaveId':
      return { id: true }
    case 'toHaveClass':
      return { classes: true }
    case imageLoaded:
      return { image: true }
    default:
      return undefined
  }
}

// A check under the name the test wrote, as an option that turns another check around keeps it.
function renamed(check: LocatorCheck, matcher: string, negated: boolean): LocatorCheck {
  return { ...check, matcher: negated ? `not.${matcher}` : matcher }
}

// A state matcher whose option turns it around: it judges as its negation, under its own name, and expects what that
// negation expects.
function turned(rule: SingleRule, negated: boolean, turnedAround: boolean): LocatorCheck {
  return renamed(single(rule, negated !== turnedAround), rule.matcher, negated)
}

const listComparison = `every match in order, each by ${textComparison}, or a RegExp search anywhere in the text as the page has it`
const containComparison = 'any part of the text, case-sensitive, zero-width spaces and soft hyphens dropped, ends trimmed, each run of spaces or line breaks read as one space'
const containListComparison = `each in order in a later match than the one before, by ${containComparison}, or a RegExp search anywhere in the text as the page has it`
const patternComparison = 'a RegExp search anywhere in the text as the page has it, with the flags of the pattern'
const anyCase = ', in any case'

/**
 * A pattern with its `i` flag as `ignoreCase` says, as Playwright's checks take it: added when true, taken off when
 * false, and as written when the test gave no `ignoreCase`.
 *
 * @example patternWithCase({ pattern: 'saved', flags: 'g' }, true) // { pattern: 'saved', flags: 'gi' }
 */
export function patternWithCase(pattern: TextPattern, ignoreCase: boolean | undefined): TextPattern {
  if (ignoreCase === undefined) return pattern
  const flags = pattern.flags.replace('i', '')
  return { ...pattern, flags: ignoreCase ? `${flags}i` : flags }
}

// How a comparison reads with `ignoreCase`: in any case when true; a pattern loses its `i` flag when false.
function caseNote(ignoreCase: boolean | undefined, pattern: boolean): string {
  if (ignoreCase === true) return anyCase
  return ignoreCase === false && pattern ? ', case-sensitive whatever its flags' : ''
}

// A string as a check compares text with it (`checkText`), lower case too when the test asked for any case.
function caseText(text: string, ignoreCase: boolean | undefined): string {
  const read = checkText(text)
  return ignoreCase === true ? read.toLowerCase() : read
}
const valuePatternComparison = 'a RegExp search anywhere in the value, with the flags of the pattern'
const checkableKinds = 'a checkbox, a radio button or an element with a checkable role'

/**
 * A condition on the one element a locator matches. `holds` says whether the element meets it, or undefined when the
 * element cannot have it at all, as a value on something that is not a field. `unmet` says why it does not, and
 * `met` why it does, for a negated check. `absentIsFalse` marks a condition that no element at all leaves false.
 */
type SingleRule = {
  matcher: LocatorCheckRecord['matcher']
  expected: string
  negatedExpected?: string
  comparison?: string
  holds(observation: Observation): boolean | undefined
  actual(observation: Observation): string | null
  unmet(observation: Observation, locator: string): string
  met(observation: Observation, locator: string): string
  absentIsFalse?: true
  /** Why the check is not made on this element at all, which no later look changes. */
  refused?(observation: Observation, locator: string): string | undefined
}

/**
 * A check on the one element that matches. It passes when that element meets the rule, or, negated, when it does not,
 * and a negated check passes on no element only when the rule says so. An element that cannot have the condition
 * fails either way.
 */
function single(rule: SingleRule, negated: boolean): LocatorCheck {
  return {
    matcher: negated ? `not.${rule.matcher}` : rule.matcher,
    expected: negated ? (rule.negatedExpected ?? rule.expected) : rule.expected,
    ...(rule.comparison === undefined ? {} : { comparison: rule.comparison }),
    single: true,
    passes: (observation) => {
      if (negated && observation.count === 0) return rule.absentIsFalse === true
      return observation.count === 1 && rule.holds(observation) === !negated
    },
    actual: rule.actual,
    mismatch: (observation, locator) => (negated && rule.holds(observation) === true ? rule.met(observation, locator) : rule.unmet(observation, locator)),
    ...(rule.refused === undefined ? {} : { refused: rule.refused }),
  }
}

function known(value: boolean | null): boolean | undefined {
  return value === null ? undefined : value
}

// Playwright's semantics: no element is not visible, so `.not.toBeVisible()` passes on none.
const visibleRule: SingleRule = {
  matcher: 'toBeVisible',
  expected: 'visible',
  negatedExpected: 'not visible',
  holds: (observation) => known(observation.visible),
  actual: (observation) => (observation.visible === null ? null : observation.visible ? 'visible' : 'hidden'),
  unmet: (_observation, locator) => `${locator} is hidden.`,
  met: (_observation, locator) => `${locator} is visible.`,
  absentIsFalse: true,
}

const selectedRule: SingleRule = {
  matcher: 'toBeSelected', expected: 'selected',
  holds: (observation) => observation.selected ?? undefined,
  actual: (observation) => observation.selected === undefined || observation.selected === null ? null : observation.selected ? 'selected' : 'not selected',
  unmet: (_observation, locator) => `${locator} is not selected.`,
  met: (_observation, locator) => `${locator} is selected.`,
}

const checkedRule: SingleRule = {
  matcher: 'toBeChecked',
  expected: 'checked',
  negatedExpected: 'unchecked',
  holds: (observation) => known(observation.checked),
  actual: (observation) => (observation.checked === null ? null : observation.checked ? 'checked' : 'unchecked'),
  unmet: (observation, locator) => (observation.checked === null ? `${locator} is not ${checkableKinds}.` : `${locator} is unchecked.`),
  met: (_observation, locator) => `${locator} is checked.`,
}

const enabledRule: SingleRule = {
  matcher: 'toBeEnabled',
  expected: 'enabled',
  negatedExpected: 'disabled',
  holds: (observation) => known(observation.enabled),
  actual: enabledActual,
  unmet: (_observation, locator) => `${locator} is disabled.`,
  met: (_observation, locator) => `${locator} is enabled.`,
}

const disabledRule: SingleRule = {
  matcher: 'toBeDisabled',
  expected: 'disabled',
  negatedExpected: 'enabled',
  holds: (observation) => (observation.enabled === null ? undefined : !observation.enabled),
  actual: enabledActual,
  unmet: (_observation, locator) => `${locator} is enabled.`,
  met: (_observation, locator) => `${locator} is disabled.`,
}

function enabledActual(observation: Observation): string | null {
  return observation.enabled === null ? null : observation.enabled ? 'enabled' : 'disabled'
}

// A text the tree did not report, as WebDriverAgent leaves out an empty label, is never written as a text.
function hasText(observation: Observation): string {
  return observation.text === null ? 'has no text Retest could read' : `has text ${quoteText(observation.text)}`
}

// The note's fixed words, by which a reporter tells a message that holds it.
const oneLabel = 'agent-device gives an Android view one label for its text and its content description'

/**
 * The sentence a failed text check adds on Android when the text it compared is a label agent-device gave with no
 * content description beside it, which on a view with no text is that description.
 *
 * @example oneLabelNote('saved_task') // 'agent-device gives an Android view one label … "saved_task" is its content description.'
 */
export function oneLabelNote(label: string): string {
  return `${oneLabel}, so if the view has no text, ${quoteText(label)} is its content description.`
}

/** Whether a failure's message holds `oneLabelNote`, which says more than the values a check compared. */
export function holdsOneLabelNote(message: string): boolean {
  return message.includes(oneLabel)
}

/** Passes when exactly one element matches and its whole text equals `expected` under `textComparison`, in any case when asked. */
function textRule(expected: string, ignoreCase: boolean): SingleRule {
  const wanted = caseText(expected, ignoreCase)
  const comparison = `${textComparison}${ignoreCase ? anyCase : ''}`
  return {
    matcher: 'toHaveText',
    expected,
    comparison,
    holds: (observation) => (observation.text === null ? undefined : caseText(observation.text, ignoreCase) === wanted),
    actual: (observation) => observation.text,
    unmet: (observation, locator) => `${locator} ${hasText(observation)}, expected ${quoteText(expected)}. Compared ${comparison}.`,
    met: (observation, locator) => `${locator} ${hasText(observation)}, expected any other text. Compared ${comparison}.`,
  }
}

/** Passes when exactly one element matches and its text holds `expected`, case-sensitive, under `containComparison`. */
function containRule(expected: string, ignoreCase: boolean): SingleRule {
  const wanted = caseText(expected, ignoreCase)
  const comparison = ignoreCase ? containComparison.replace('case-sensitive', 'in any case') : containComparison
  return {
    matcher: 'toContainText',
    expected,
    comparison,
    holds: (observation) => (observation.text === null ? undefined : caseText(observation.text, ignoreCase).includes(wanted)),
    actual: (observation) => observation.text,
    unmet: (observation, locator) => `${locator} ${hasText(observation)}, expected it to contain ${quoteText(expected)}. Compared ${comparison}.`,
    met: (observation, locator) => `${locator} ${hasText(observation)}, which contains ${quoteText(expected)}, expected it not to.`,
  }
}

/** Passes when exactly one element matches and the pattern finds a match in its text as the page has it. */
function patternRule(matcher: 'toHaveText' | 'toContainText', pattern: TextPattern, ignoreCase: boolean | undefined): SingleRule {
  const shown = describeTextMatch(pattern)
  const searched = patternWithCase(pattern, ignoreCase)
  const comparison = `${patternComparison}${caseNote(ignoreCase, true)}`
  return {
    matcher,
    expected: shown,
    comparison,
    holds: (observation) => (observation.text === null ? undefined : patternMatches(observation.text, searched)),
    actual: (observation) => observation.text,
    unmet: (observation, locator) => `${locator} ${hasText(observation)}, expected it to match ${shown}. Compared ${comparison}.`,
    met: (observation, locator) => `${locator} ${hasText(observation)}, which matches ${shown}, expected it not to.`,
  }
}

// R1 (D143): a check judges a field's value as it is, and writes down none of a password field's or a native secure
// text field's, nor of a field Retest typed a secret into unless it is empty or only placeholders; its `actual` and its
// words say the value is withheld (`valueWithheldFromRecord`).
const withheldFields: Readonly<Record<WithheldValue, string>> = { password: 'a password field', secret: 'a field Retest typed a secret into', secure: 'a secure text field' }

function valueActual(observation: Observation): string | null {
  const withheld = valueWithheldFromRecord(observation)
  return withheld === undefined ? observation.value : `withheld: the value of ${withheldFields[withheld]} (R1)`
}

function valuePhrase(observation: Observation): string {
  const withheld = valueWithheldFromRecord(observation)
  return withheld === undefined ? `value ${quoteText(observation.value ?? '')}` : `a value Retest does not write down, since it is the value of ${withheldFields[withheld]} (R1)`
}

/** Passes when exactly one element matches, it is a field, and its value is exactly `expected`. */
function valueRule(expected: string): SingleRule {
  return {
    matcher: 'toHaveValue',
    expected,
    comparison: 'the whole value, exactly',
    holds: (observation) => (observation.value === null ? undefined : observation.value === expected),
    actual: valueActual,
    unmet: (observation, locator) => (observation.value === null ? `${locator} is not a field with a value.` : `${locator} has ${valuePhrase(observation)}, expected ${quoteText(expected)}.`),
    met: (observation, locator) => `${locator} has ${valuePhrase(observation)}, expected any other value.`,
  }
}

/** Passes when exactly one element matches, it is a field, and the pattern finds a match in its value as it is. */
function valuePatternRule(pattern: TextPattern): SingleRule {
  const shown = describeTextMatch(pattern)
  return {
    matcher: 'toHaveValue',
    expected: shown,
    comparison: valuePatternComparison,
    holds: (observation) => (observation.value === null ? undefined : patternMatches(observation.value, pattern)),
    actual: valueActual,
    unmet: (observation, locator) => (observation.value === null ? `${locator} is not a field with a value.` : `${locator} has ${valuePhrase(observation)}, expected it to match ${shown}.`),
    met: (observation, locator) => `${locator} has ${valuePhrase(observation)}, which matches ${shown}, expected it not to.`,
  }
}

// The facts a look read for a check that asked for more (C-049), or undefined when the look read none, as a page that
// does not read them answers; a check on such a look passes neither way.
function factsOf(observation: Observation): ObservedFacts | undefined {
  return observation.facts
}

// A look that did not read the fact its check needs: refused by name before any look on a page that cannot, so this
// says only what is missing.
function unread(what: string, locator: string): string {
  return `Retest's look did not read the ${what} of ${locator}.`
}

const editableWords: Record<'editable' | 'disabled' | 'read-only', string> = { editable: 'editable', disabled: 'disabled', 'read-only': 'read only' }

// Editable as Playwright's `toBeEditable` reads it: neither disabled nor read only; an element that cannot be either
// passes neither way, as Playwright refuses it.
const editableRule: SingleRule = {
  matcher: 'toBeEditable',
  expected: 'editable',
  negatedExpected: 'not editable',
  holds: (observation) => {
    const editable = factsOf(observation)?.editable
    return editable === undefined || editable === null ? undefined : editable === 'editable'
  },
  actual: (observation) => {
    const editable = factsOf(observation)?.editable
    return editable === undefined || editable === null ? null : editableWords[editable]
  },
  unmet: (observation, locator) => {
    const editable = factsOf(observation)?.editable
    if (editable === undefined) return unread('editable state', locator)
    if (editable === null) return `${locator} is not an <input>, a <textarea>, a <select> or editable content, and its role takes no aria-readonly, so it is neither editable nor read only.`
    return `${locator} is ${editableWords[editable]}.`
  },
  met: (_observation, locator) => `${locator} is editable.`,
}

// Attached when one element matches; no element is detached, so the negation passes on none.
const attachedRule: SingleRule = {
  matcher: 'toBeAttached',
  expected: 'attached',
  negatedExpected: 'detached',
  holds: () => true,
  actual: (observation) => (observation.count === 0 ? 'detached' : 'attached'),
  unmet: (_observation, locator) => `${locator} matched no element.`,
  met: (_observation, locator) => `${locator} is attached.`,
  absentIsFalse: true,
}

const emptyRule: SingleRule = {
  matcher: 'toBeEmpty',
  expected: 'empty',
  negatedExpected: 'not empty',
  holds: (observation) => factsOf(observation)?.empty,
  actual: (observation) => {
    const empty = factsOf(observation)?.empty
    return empty === undefined ? null : empty ? 'empty' : 'not empty'
  },
  unmet: (observation, locator) => (factsOf(observation)?.empty === undefined ? unread('content', locator) : `${locator} is not empty.`),
  met: (_observation, locator) => `${locator} is empty.`,
}

const focusedRule: SingleRule = {
  matcher: 'toBeFocused',
  expected: 'focused',
  negatedExpected: 'not focused',
  holds: (observation) => factsOf(observation)?.focused,
  actual: (observation) => {
    const focused = factsOf(observation)?.focused
    return focused === undefined ? null : focused ? 'focused' : 'not focused'
  },
  unmet: (observation, locator) => (factsOf(observation)?.focused === undefined ? unread('focus', locator) : `${locator} does not hold the focus.`),
  met: (_observation, locator) => `${locator} holds the focus.`,
}

// In the viewport as Playwright's `toBeInViewport` reads it: some of it shows, and at least `ratio` of it. No element is
// outside the viewport, so the negation passes on none, as Playwright's.
function viewportRule(ratio: number): SingleRule {
  const part = ratio === 0 ? 'some of it' : `at least ${ratio} of it`
  return {
    matcher: 'toBeInViewport',
    expected: ratio === 0 ? 'in viewport' : `in viewport, ${part}`,
    negatedExpected: ratio === 0 ? 'outside the viewport' : `in viewport, less than ${ratio} of it`,
    comparison: "the part of the element the page's viewport shows, through every frame it is in, as an IntersectionObserver gives it",
    holds: (observation) => {
      const shown = factsOf(observation)?.viewportRatio
      return shown === undefined ? undefined : shown > 0 && shown > ratio - 1e-9
    },
    actual: (observation) => {
      const shown = factsOf(observation)?.viewportRatio
      return shown === undefined ? null : `viewport ratio ${shown}`
    },
    unmet: (observation, locator) => {
      const shown = factsOf(observation)?.viewportRatio
      if (shown === undefined) return unread('place in the viewport', locator)
      return shown === 0 ? `${locator} is outside the viewport.` : `${locator} shows ${roundRatio(shown)} of itself in the viewport, expected ${part}.`
    },
    met: (observation, locator) => `${locator} shows ${roundRatio(factsOf(observation)?.viewportRatio ?? 0)} of itself in the viewport, expected ${ratio === 0 ? 'none' : `less than ${ratio}`}.`,
    absentIsFalse: true,
  }
}

function roundRatio(ratio: number): string {
  return String(Math.round(ratio * 1000) / 1000)
}

const imageShown = 'an <img>, or the <img> of a <picture>'

// Why an element is not an image `toBeLoaded` reads: an input or an SVG image draws its picture another way, and a CSS
// background image is a style, not an element's own picture.
function notAnImage(image: Extract<NonNullable<ObservedFacts['image']>, { kind: 'other' }>, locator: string): string {
  if (image.what === 'input-image') return `${locator} is an <input type="image">, which ${imageLoaded} does not read. It reads ${imageShown}.`
  if (image.what === 'svg-image') return `${locator} is an SVG <image>, which ${imageLoaded} does not read. It reads ${imageShown}.`
  if (image.background) return `${locator} shows its picture as a CSS background image, which ${imageLoaded} does not read. It reads ${imageShown}.`
  return `${locator} is a <${image.tag}>, not an image. ${imageLoaded} reads ${imageShown}.`
}

// The picture of an <img> as the check reads it: loaded with a size and shown, broken, asking for nothing, still
// loading, lazy and not loaded because the browser has not reached it (review finding 14), or loaded but not shown;
// undefined for a look that read no image. An image that asks for nothing is complete on every engine, so a request that
// has not ended is read first: a lazy image whose request has no address yet, or one off screen, waits for a scroll.
function pictureOf(observation: Observation): { state: 'loaded' | 'broken' | 'none' | 'loading' | 'deferred' | 'unseen'; image: Extract<NonNullable<ObservedFacts['image']>, { kind: 'image' }> } | undefined {
  const image = factsOf(observation)?.image
  if (image === undefined || image.kind !== 'image') return undefined
  if (!image.complete) return { state: image.lazy && (!image.asked || image.offscreen) ? 'deferred' : 'loading', image }
  if (!image.asked) return { state: 'none', image }
  if (image.naturalWidth === 0 || image.naturalHeight === 0) return { state: 'broken', image }
  return { state: observation.visible === true && image.width > 0 && image.height > 0 ? 'loaded' : 'unseen', image }
}

// An image loaded as a person sees it: its request ended with a picture of some size, and the page shows it. A broken
// one, or one that asks for no picture, has not. One still loading, a lazy one the browser has not loaded because it is
// not near the viewport, and one loaded but not shown pass neither way, so .not.toBeLoaded() never passes on an image
// that would load once a person scrolls to it.
const loadedRule: SingleRule = {
  matcher: imageLoaded,
  expected: 'loaded',
  negatedExpected: 'not loaded',
  comparison: "the image's own size once its request ended, and the element shown, each read where the page's scripts cannot reach",
  holds: (observation) => {
    const picture = pictureOf(observation)
    if (picture === undefined || picture.state === 'loading' || picture.state === 'deferred' || picture.state === 'unseen') return undefined
    return picture.state === 'loaded'
  },
  actual: (observation) => {
    const picture = pictureOf(observation)
    if (picture === undefined) return null
    const { image } = picture
    if (picture.state === 'loaded') return `loaded, ${image.naturalWidth} by ${image.naturalHeight} pixels`
    if (picture.state === 'deferred') return image.asked ? 'not loaded, lazy and off screen' : 'not started, lazy'
    return { broken: 'broken', none: 'no source', loading: 'loading', unseen: 'not shown' }[picture.state]
  },
  unmet: (observation, locator) => {
    const picture = pictureOf(observation)
    if (picture === undefined) return unread('picture', locator)
    switch (picture.state) {
      case 'none':
        return `${locator} asks for no picture: it has no source.`
      case 'loading':
        return `${locator} is still loading its picture.`
      case 'deferred':
        return picture.image.asked
          ? `${locator} has not loaded its picture: it loads lazily, and it is off screen. Scroll to it first.`
          : `${locator} has not started loading its picture: it loads lazily, once it is near the viewport. Scroll to it first.`
      case 'broken':
        return `${locator} is broken: its picture's request ended with nothing to draw.`
      case 'unseen':
        return `${locator} is not shown, so Retest cannot tell that a person sees its picture.`
      case 'loaded':
        return `${locator} has loaded its picture.`
    }
  },
  met: (observation, locator) => {
    const image = pictureOf(observation)?.image
    return image === undefined ? `${locator} has loaded its picture.` : `${locator} has loaded its picture, ${image.naturalWidth} by ${image.naturalHeight} pixels, shown at ${roundSize(image.width)} by ${roundSize(image.height)}.`
  },
  refused: (observation, locator) => {
    const image = factsOf(observation)?.image
    return image?.kind === 'other' ? notAnImage(image, locator) : undefined
  },
}

function roundSize(pixels: number): string {
  return String(Math.round(pixels * 10) / 10)
}

// Why a field's value attribute is not read (R1): a password field's, and, since lane D6 notes them, a field's Retest typed
// a secret into.
const withheldValue: Readonly<Record<WithheldFact, string>> = {
  password: 'Retest does not read the value attribute of a password field, since a page can keep what was typed there (R1).',
  secret: 'Retest does not read the value attribute of a field it typed a secret into, since the page may have changed the secret into a form no redactor finds (R1).',
}

// `toHaveAttribute(name)`: the element has the attribute, whatever its value.
function attributePresentRule(name: string): SingleRule {
  const quoted = JSON.stringify(name)
  const present = (observation: Observation): boolean | undefined => {
    const facts = factsOf(observation)
    if (facts === undefined || (facts.attribute === undefined && facts.withheld === undefined)) return undefined
    return facts.withheld !== undefined || facts.attribute !== null
  }
  return {
    matcher: 'toHaveAttribute',
    expected: `attribute ${quoted}`,
    negatedExpected: `no attribute ${quoted}`,
    holds: present,
    actual: (observation) => {
      const has = present(observation)
      return has === undefined ? null : has ? 'attribute present' : 'attribute not present'
    },
    unmet: (observation, locator) => (present(observation) === undefined ? unread(`attribute ${quoted}`, locator) : `${locator} has no attribute ${quoted}.`),
    met: (_observation, locator) => `${locator} has the attribute ${quoted}.`,
  }
}

// `toHaveAttribute(name, value)`: an attribute the element does not have matches no value, so the negation passes on it,
// as Playwright's. A password field's value attribute passes neither way (R1).
function attributeRule(name: string, expected: string | TextPattern, ignoreCase: boolean | undefined): SingleRule {
  return factRule({
    matcher: 'toHaveAttribute',
    what: `attribute ${JSON.stringify(name)}`,
    expected,
    ignoreCase,
    read: (facts) => (facts.withheld === undefined ? facts.attribute : undefined),
    withheld: (facts) => (facts.withheld === undefined ? undefined : name.toLowerCase() === 'value' ? withheldValue[facts.withheld] : withheldFact(`attribute ${JSON.stringify(name)}`, facts.withheld, facts.holdsFieldValue)),
  })
}

// R1 (D143): why a look left out a fact of a password field, or of a field Retest typed a secret into: an attribute whose
// purpose is the field's value (aria-valuetext, aria-valuenow), or, said as it is so nobody goes looking, any other
// attribute, class attribute, style property or id that holds what the field holds (D190). The value is never written.
function withheldFact(what: string, why: WithheldFact, holding: true | undefined): string {
  const field = why === 'password' ? 'a password field' : 'a field it typed a secret into'
  if (holding === true) return `Retest does not read the ${what} of ${field}: it holds what the field holds, which Retest never writes down (R1).`
  return why === 'password'
    ? `Retest does not read the ${what} of a password field, since it holds what was typed there (R1).`
    : `Retest does not read the ${what} of a field it typed a secret into, since it can hold the secret in a form no redactor finds (R1).`
}

// A class attribute, a style property or an id, compared as `factRule` compares a fact, and left out as `withheldFact`
// says when it held what was typed into the field.
function heldFactRule(options: Omit<FactRuleOptions, 'withheld'>): SingleRule {
  return factRule({
    ...options,
    read: (facts) => (facts.withheld === undefined ? options.read(facts) : undefined),
    withheld: (facts) => (facts.withheld === undefined ? undefined : withheldFact(options.what, facts.withheld, facts.holdsFieldValue)),
  })
}

type FactRuleOptions = {
  matcher: 'toHaveAttribute' | 'toHaveClass' | 'toHaveCSS' | 'toHaveId'
  /** The fact as a sentence names it, such as `attribute "href"`. */
  what: string
  expected: string | TextPattern
  ignoreCase?: boolean | undefined
  /** The fact's text, null when the element has none, undefined when the look did not read it. */
  read: (facts: ObservedFacts) => string | null | undefined
  /** Why Retest left the fact out on purpose, when it did. */
  withheld?: (facts: ObservedFacts) => string | undefined
}

// A text fact of the one match compared as Playwright compares it: a string whole and exactly, in any case when asked,
// and a pattern searched for anywhere with its own flags and the `i` flag as `ignoreCase` says. Nothing is trimmed.
function factRule({ matcher, what, expected, ignoreCase, read, withheld }: FactRuleOptions): SingleRule {
  const pattern = typeof expected === 'string' ? undefined : patternWithCase(expected, ignoreCase)
  const shown = typeof expected === 'string' ? expected : describeTextMatch(expected)
  const comparison =
    typeof expected === 'string' ? `the whole ${what}, exactly${ignoreCase === true ? anyCase : ''}` : `a RegExp search anywhere in the ${what}, with the flags of the pattern${caseNote(ignoreCase, true)}`
  const valueOf = (observation: Observation): string | null | undefined => {
    const facts = factsOf(observation)
    return facts === undefined ? undefined : read(facts)
  }
  const reason = (observation: Observation): string | undefined => {
    const facts = factsOf(observation)
    return facts === undefined || withheld === undefined ? undefined : withheld(facts)
  }
  const matches = (value: string): boolean => {
    if (pattern !== undefined) return patternMatches(value, pattern)
    return ignoreCase === true ? value.toLowerCase() === shown.toLowerCase() : value === shown
  }
  return {
    matcher,
    expected: shown,
    comparison,
    holds: (observation) => {
      const value = valueOf(observation)
      if (value === undefined) return undefined
      return value !== null && matches(value)
    },
    actual: (observation) => valueOf(observation) ?? null,
    unmet: (observation, locator) => {
      const value = valueOf(observation)
      if (value === undefined) return reason(observation) ?? unread(what, locator)
      if (value === null) return `${locator} has no ${what}.`
      return `${locator} has ${what} ${quoteText(value)}, expected ${pattern === undefined ? quoteText(shown) : `it to match ${shown}`}. Compared ${comparison}.`
    },
    met: (observation, locator) => {
      const value = valueOf(observation) ?? ''
      return `${locator} has ${what} ${quoteText(value)}, ${pattern === undefined ? 'expected any other' : `which matches ${shown}, expected it not to`}.`
    },
  }
}

// R1 (D190): the class attributes of a list of matches, left out because one of them is a password field or a field
// Retest typed a secret into, and its class attribute holds what the field holds.
function classesWithheld(locator: string, why: WithheldFact): string {
  const field = why === 'password' ? 'a password field' : 'a field Retest typed a secret into'
  return `Retest does not read the class attributes of ${locator}: one of the matches is ${field}, and its class attribute holds what the field holds, which Retest never writes down (R1).`
}

/**
 * `toHaveClass([...])`, as Playwright's: the matches, hidden ones included, have exactly these class attributes in order,
 * each compared whole and exactly, or searched with a `RegExp`; negated, what Retest read shows they do not. More matches
 * than Retest reads cannot pass either way unless one it read differs.
 */
export function classesCheck(expected: readonly ExpectedText[], negated = false): LocatorCheck {
  const classesIn = (observation: Observation): readonly string[] | undefined => factsOf(observation)?.classes
  const matchesAt = (value: string, wanted: ExpectedText | undefined): boolean => (wanted === undefined ? false : typeof wanted === 'string' ? value === wanted : patternMatches(value, wanted))
  const differsAt = (classes: readonly string[]): number => classes.findIndex((value, index) => !matchesAt(value, expected[index]))
  const same = (observation: Observation): boolean => {
    const classes = classesIn(observation)
    return classes !== undefined && !observation.itemsTruncated && observation.count === expected.length && differsAt(classes) === -1
  }
  const differs = (observation: Observation): boolean => {
    const classes = classesIn(observation)
    return classes !== undefined && (observation.count !== expected.length || differsAt(classes) !== -1)
  }
  const comparison = 'every match in order, each by its whole class attribute exactly, or a RegExp search anywhere in it'
  return {
    matcher: negated ? 'not.toHaveClass' : 'toHaveClass',
    expected: describeTexts(expected),
    comparison,
    single: false,
    passes: negated ? differs : same,
    actual: (observation) => {
      const classes = classesIn(observation)
      return classes === undefined ? null : JSON.stringify(classes)
    },
    mismatch: (observation, locator) => {
      const classes = classesIn(observation)
      const withheld = factsOf(observation)?.withheld
      if (classes === undefined) return withheld === undefined ? unread('class attributes', locator) : classesWithheld(locator, withheld)
      if (negated) {
        if (!observation.itemsTruncated) return `${locator} has exactly these classes, expected any others. Compared ${comparison}.`
        return `${locator} matched ${observation.count} elements. Retest reads the first ${observedItemLimit}, and they all match, so it cannot tell that the classes differ.`
      }
      if (observation.count !== expected.length) return `${locator} matched ${elements(observation.count)}, expected ${expected.length}.`
      if (observation.itemsTruncated) return `${locator} matched ${observation.count} elements. Retest reads the first ${observedItemLimit}, so it cannot compare every class attribute.`
      const index = differsAt(classes)
      const wanted = expected[index]
      const shown = wanted === undefined ? '""' : typeof wanted === 'string' ? quoteText(wanted) : `to match ${describeTextMatch(wanted)}`
      return `Match ${index + 1} of ${locator} has class ${quoteText(classes[index] ?? '')}, expected ${shown}. Compared ${comparison}.`
    },
  }
}

/** Passes when exactly one element matches and it is visible. */
export function visibleCheck(): LocatorCheck {
  return single(visibleRule, false)
}

/**
 * Passes when nothing matches, or the one element that matches is hidden. Several matches fail `ambiguous`, as every
 * check about one element does, whether or not any of them is visible (C-044).
 */
export function hiddenCheck(): LocatorCheck {
  return {
    matcher: 'toBeHidden',
    expected: 'hidden',
    single: true,
    passes: (observation) => observation.count === 0 || (observation.count === 1 && observation.visible === false),
    actual: hiddenActual,
    mismatch: (_observation, locator) => `${locator} is visible.`,
  }
}

/**
 * `.not.toBeHidden()`: passes once the one element that matches is visible. No element is hidden, so none fails, and
 * several fail as they do every check on one element.
 */
function someVisibleCheck(): LocatorCheck {
  return { ...single(visibleRule, false), matcher: 'not.toBeHidden' }
}

function hiddenActual(observation: Observation): string {
  if (observation.count === 0) return 'no element'
  if (observation.count === 1) return observation.visible === true ? 'visible' : 'hidden'
  return `${visibleCount(observation)} of ${observation.count} visible`
}

/**
 * Passes when the matches, hidden ones included, have these texts in document order, or, negated, when what Retest
 * read shows they do not: another number of matches, or a text that differs. More matches than Retest reads cannot
 * pass either way unless one it read differs.
 */
export function textsCheck(expected: readonly ExpectedText[], negated = false, ignoreCase?: boolean): LocatorCheck {
  const differsAt = (observation: Observation): number => observation.items.findIndex((item, index) => !textMatches(item.text, expected[index], ignoreCase))
  const comparison = `${listComparison}${caseNote(ignoreCase, true)}`
  const same = (observation: Observation): boolean => !observation.itemsTruncated && observation.count === expected.length && differsAt(observation) === -1
  const differs = (observation: Observation): boolean => observation.count !== expected.length || differsAt(observation) !== -1
  return {
    matcher: negated ? 'not.toHaveText' : 'toHaveText',
    expected: describeTexts(expected),
    comparison,
    single: false,
    passes: negated ? differs : same,
    actual: (observation) => JSON.stringify(observation.items.map((item) => item.text)),
    mismatch: (observation, locator) => {
      if (negated) {
        if (!observation.itemsTruncated) return `${locator} has exactly these texts, expected any others. Compared ${comparison}.`
        return `${locator} matched ${observation.count} elements. Retest reads the first ${observedItemLimit}, and they all match, so it cannot tell that the texts differ.`
      }
      if (observation.count !== expected.length) return `${locator} matched ${elements(observation.count)}, expected ${expected.length}.`
      if (observation.itemsTruncated) {
        return `${locator} matched ${observation.count} elements. Retest reads the first ${observedItemLimit}, so it cannot compare every text.`
      }
      const index = differsAt(observation)
      const item = observation.items[index]
      const wanted = expected[index]
      const shown = wanted === undefined ? '""' : typeof wanted === 'string' ? quoteText(wanted) : `to match ${describeTextMatch(wanted)}`
      return `Match ${index + 1} of ${locator} has text ${quoteText(item?.text ?? '')}, expected ${shown}. Compared ${textComparison}${caseNote(ignoreCase, false)}.`
    },
  }
}

function textMatches(text: string, wanted: ExpectedText | undefined, ignoreCase: boolean | undefined): boolean {
  if (wanted === undefined) return false
  return typeof wanted === 'string' ? caseText(text, ignoreCase) === caseText(wanted, ignoreCase) : patternMatches(text, patternWithCase(wanted, ignoreCase))
}

// Whether each wanted text is found, in order, each in a later item than the one before, as Playwright reads a list.
function inOrder<Item>(wanted: readonly ExpectedText[], items: readonly Item[], found: (item: Item, want: ExpectedText) => boolean): boolean {
  let next = 0
  for (const item of items) {
    const want = wanted[next]
    if (want === undefined) break
    if (found(item, want)) next += 1
  }
  return next === wanted.length
}

/**
 * `toContainText([...])`, as Playwright's: passes when each text, in order, is part of a later match than the one before,
 * or, for a `RegExp`, is found in it, hidden matches included; the matches may be more than the texts. Negated, it
 * passes when what Retest read shows they are not. More matches than Retest reads pass only on those it read.
 */
export function containedTextsCheck(expected: readonly ExpectedText[], negated = false, ignoreCase?: boolean): LocatorCheck {
  const contains = (text: string, want: ExpectedText): boolean =>
    typeof want === 'string' ? caseText(text, ignoreCase).includes(caseText(want, ignoreCase)) : patternMatches(text, patternWithCase(want, ignoreCase))
  const found = (observation: Observation): boolean => inOrder(expected, observation.items.map((item) => item.text), contains)
  const comparison = ignoreCase === true ? containListComparison.replace('case-sensitive', 'in any case') : `${containListComparison}${caseNote(ignoreCase, true)}`
  return {
    matcher: negated ? 'not.toContainText' : 'toContainText',
    expected: describeTexts(expected),
    comparison,
    single: false,
    passes: (observation) => (negated ? !observation.itemsTruncated && !found(observation) : found(observation)),
    actual: (observation) => JSON.stringify(observation.items.map((item) => item.text)),
    mismatch: (observation, locator) => {
      if (negated && found(observation)) return `${locator} has texts that hold these in order, expected them not to. Compared ${comparison}.`
      if (observation.itemsTruncated) return `${locator} matched ${observation.count} elements. Retest reads the first ${observedItemLimit}, so it cannot tell what the rest hold.`
      return `${locator} ${observation.count === 0 ? 'matched no element' : `has texts ${JSON.stringify(observation.items.map((item) => item.text))}`}, expected them to hold ${describeTexts(expected)} in order. Compared ${comparison}.`
    },
  }
}

// The list as the test wrote it: JSON for a list of strings, with each pattern written as a literal.
function describeTexts(expected: readonly ExpectedText[]): string {
  return `[${expected.map((text) => (typeof text === 'string' ? JSON.stringify(text) : describeTextMatch(text))).join(',')}]`
}

/** Passes when exactly `count` elements match, visible or not, or, negated, any other number. */
export function countCheck(count: number, negated = false): LocatorCheck {
  return {
    matcher: negated ? 'not.toHaveCount' : 'toHaveCount',
    expected: String(count),
    single: false,
    passes: (observation) => (observation.count === count) !== negated,
    actual: (observation) => String(observation.count),
    mismatch: (observation, locator) =>
      negated ? `${locator} matched ${elements(observation.count)}, expected any other number.` : `${locator} matched ${elements(observation.count)}, expected ${count}.`,
  }
}

/** Passes when exactly one element matches and its whole text equals `expected` under `textComparison`. */
export function textCheck(expected: string): LocatorCheck {
  return single(textRule(expected, false), false)
}

/** Passes when exactly one element matches, it is a field, and its value is exactly `expected`. */
export function valueCheck(expected: string): LocatorCheck {
  return single(valueRule(expected), false)
}

function visibleCount(observation: Observation): number {
  return observation.items.filter((item) => item.visible).length
}

function elements(count: number): string {
  if (count === 0) return 'no element'
  return count === 1 ? '1 element' : `${count} elements`
}

/** A look at the page as a page check reads it: what the page showed, and the app's base URL, origin and path. */
export type PageLook = PageObservation & { baseUrl?: string }

/** What a page assertion looks for in each look at the page. */
export type PageCheck = {
  readonly matcher: string
  readonly expected: string
  readonly comparison: string
  passes(look: PageLook): boolean
  actual(look: PageLook): string | null
  /** Why the page did not pass, as a sentence. */
  mismatch(look: PageLook): string
}

const urlComparison = "the page's whole address, exactly, a relative URL resolved against the app's base URL"
const urlPatternComparison = "a RegExp search anywhere in the page's whole address, with the flags of the pattern"
const titleComparison = 'whole title, zero-width spaces and soft hyphens dropped, ends trimmed, each run of spaces or line breaks read as one space'
const titlePatternComparison = 'a RegExp search anywhere in the title as the page has it, with the flags of the pattern'

/**
 * The rule the test process polls a page assertion with, and the parent judges it with, on the page's whole address,
 * query and fragment included, as Playwright compares it, or on its title. A title Retest has not read, as while
 * another document is on its way, passes neither way. Neither does a part the page held more of than Retest read, nor,
 * for a negation, a part that holds the placeholder of a secret, where Retest cannot tell what the page showed.
 *
 * @example pageCheck({ matcher: 'toHaveTitle', title: 'Tasks' }).passes({ url: 'http://127.0.0.1:4173/', title: 'Tasks' })
 */
export function pageCheck(record: PageCheckRecord): PageCheck {
  const negated = record.not === true
  const matcher = negated ? `not.${record.matcher}` : record.matcher
  const rule = pageRule(record)
  const part: PageLookPart = record.matcher === 'toHaveTitle' ? 'title' : 'url'
  const unjudged = (look: PageLook): string | undefined => {
    if (look.cut?.includes(part) === true) return `${partNames[part]} is longer than the ${titleReadLimit} characters Retest reads, so Retest could not judge it.`
    if (negated && look.hidden?.includes(part) === true) return `${partNames[part]} holds a secret Retest hides, so Retest could not judge that it is not the one expected.`
    return undefined
  }
  return {
    matcher,
    expected: rule.expected,
    comparison: rule.comparison,
    passes: (look) => unjudged(look) === undefined && rule.holds(look) === !negated,
    actual: rule.actual,
    mismatch: (look) => unjudged(look) ?? (negated && rule.holds(look) === true ? rule.met(look) : rule.unmet(look)),
  }
}

const partNames: Record<PageLookPart, string> = { url: "The page's address", title: "The page's title" }

type PageRule = {
  expected: string
  comparison: string
  holds(look: PageLook): boolean | undefined
  actual(look: PageLook): string | null
  unmet(look: PageLook): string
  met(look: PageLook): string
}

function pageRule(record: PageCheckRecord): PageRule {
  if (record.matcher === 'toHaveTitle') return 'pattern' in record ? titlePatternRule(record.pattern) : titleRule(record.title)
  if ('urlPattern' in record) return urlPartsRule(record.urlPattern)
  return 'pattern' in record ? urlPatternRule(record.pattern, record.ignoreCase) : urlRule(record.url, record.ignoreCase === true)
}

function urlRule(expected: string, ignoreCase: boolean): PageRule {
  const at = (look: PageLook): string => (look.url === null ? 'The page has no address yet' : `The page is at ${quoteText(look.url)}`)
  const resolved = (look: PageLook): string | undefined => URL.parse(expected, look.baseUrl)?.href
  const same = (url: string, wanted: string): boolean => (ignoreCase ? url.toLowerCase() === wanted.toLowerCase() : url === wanted)
  return {
    expected,
    comparison: `${urlComparison}${ignoreCase ? anyCase : ''}`,
    holds: (look) => {
      const wanted = resolved(look)
      return look.url === null || wanted === undefined ? undefined : same(look.url, wanted)
    },
    actual: (look) => look.url,
    unmet: (look) => {
      const wanted = resolved(look)
      if (wanted === undefined) return `${quoteText(expected)} is not a full URL, and the app has no base URL to resolve it against.`
      return `${at(look)}, expected ${quoteText(wanted)}.`
    },
    met: (look) => `${at(look)}, expected any other address.`,
  }
}

function urlPatternRule(pattern: TextPattern, ignoreCase: boolean | undefined): PageRule {
  const shown = describeTextMatch(pattern)
  const searched = patternWithCase(pattern, ignoreCase)
  return {
    expected: shown,
    comparison: `${urlPatternComparison}${caseNote(ignoreCase, true)}`,
    holds: (look) => (look.url === null ? undefined : patternMatches(look.url, searched)),
    actual: (look) => look.url,
    unmet: (look) => (look.url === null ? 'The page has no address yet.' : `The page is at ${quoteText(look.url)}, expected it to match ${shown}.`),
    met: (look) => `The page is at ${quoteText(look.url ?? '')}, which matches ${shown}, expected it not to.`,
  }
}

// `toHaveURL(new URLPattern(…))`, as Playwright's: the pattern tests the page's whole address, part by part (C-048).
// A URLPattern's `ignoreCase` does not cross, since nothing reads it back from a pattern, so the parts are tested as
// written and in any case: an address that matches only in any case is one the dropped option would decide, and passes
// neither way, so no check, negated or not, passes because the option was lost (review finding 12).
function urlPartsRule(parts: UrlPatternParts): PageRule {
  const shown = describeRoutePattern({ urlPattern: parts })
  const asWritten = (url: string): boolean => new URLPattern(parts).test(url)
  const otherCase = (url: string): boolean => !asWritten(url) && new URLPattern(parts, { ignoreCase: true }).test(url)
  return {
    expected: shown,
    comparison: "a URLPattern tested on the page's whole address, part by part; an address that matches it only in another case is not judged",
    holds: (look) => (look.url === null || otherCase(look.url) ? undefined : asWritten(look.url)),
    actual: (look) => look.url,
    unmet: (look) => {
      if (look.url === null) return 'The page has no address yet.'
      if (otherCase(look.url)) return `The page is at ${quoteText(look.url)}, which matches ${shown} only in another case. ${caseUnknown}`
      return `The page is at ${quoteText(look.url)}, expected it to match ${shown}.`
    },
    met: (look) => `The page is at ${quoteText(look.url ?? '')}, which matches ${shown}, expected it not to.`,
  }
}

const caseUnknown = 'Retest cannot read whether a URLPattern ignores case, so it judges this address neither way. Pass a RegExp instead, with the i flag to ignore case.'

/**
 * Why a URL pattern's parts make no `URLPattern`, or undefined when they do.
 *
 * @example urlPatternProblem({ ...anyParts, pathname: '(' }) // "Failed to construct 'URLPattern': …"
 */
export function urlPatternProblem(parts: UrlPatternParts): string | undefined {
  try {
    new URLPattern(parts)
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function mapUrlPatternParts(parts: UrlPatternParts, map: (text: string) => string): UrlPatternParts {
  const mapped = { ...parts }
  for (const name of urlPatternPartNames) mapped[name] = map(parts[name])
  return mapped
}

function titleRule(expected: string): PageRule {
  const wanted = checkText(expected)
  return {
    expected,
    comparison: titleComparison,
    holds: (look) => (look.title === null ? undefined : checkText(look.title) === wanted),
    actual: (look) => look.title,
    unmet: (look) => (look.title === null ? titleUnread : `The page's title is ${quoteText(look.title)}, expected ${quoteText(expected)}. Compared ${titleComparison}.`),
    met: (look) => `The page's title is ${quoteText(look.title ?? '')}, expected any other title.`,
  }
}

function titlePatternRule(pattern: TextPattern): PageRule {
  const shown = describeTextMatch(pattern)
  return {
    expected: shown,
    comparison: titlePatternComparison,
    holds: (look) => (look.title === null ? undefined : patternMatches(look.title, pattern)),
    actual: (look) => look.title,
    unmet: (look) => (look.title === null ? titleUnread : `The page's title is ${quoteText(look.title)}, expected it to match ${shown}.`),
    met: (look) => `The page's title is ${quoteText(look.title ?? '')}, which matches ${shown}, expected it not to.`,
  }
}

const titleUnread = 'The page was opening another document, so Retest could not read its title.'
