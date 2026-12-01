import type { CssToken, CssTokens } from './css-tokens.ts'
import type { Failure } from './failures.ts'
import { ariaRoles, type AriaRole } from './aria-role.ts'
import { cssTokens } from './css-tokens.ts'
import { parse, s, type Schema } from './schema.ts'
import { rawAccessHas } from './raw-access.ts'
import { quoteText } from './text.ts'
import { ruleMessage, usageFailure } from './rules.ts'

/** A regular expression as a recipe carries it: its source and its flags, as a `RegExp` gives them. */
export type TextPattern = { pattern: string; flags: string }

/** What a locator's name or text is compared with: a string, read as `exact` says, or a pattern searched for in it. */
export type TextMatch = string | TextPattern

/** Which of a step's matches it keeps: the first, the last, or the one at an index from 0, counted from the end when negative. */
export type LocatorPick = 'first' | 'last' | number

/**
 * The states `getByRole` asks of an element besides its role and name, as Playwright's role finder reads them from ARIA
 * attributes and native state: ticked, disabled, expanded, pressed or selected, and its level. `includeHidden` finds
 * elements the accessibility tree leaves out too.
 */
export type RoleStates = {
  checked?: boolean
  disabled?: boolean
  expanded?: boolean
  includeHidden?: boolean
  level?: number
  pressed?: boolean
  selected?: boolean
}

/** The keys of `RoleStates`, in the order a recipe is written with them. */
export const roleStateKeys: readonly (keyof RoleStates)[] = ['checked', 'disabled', 'expanded', 'includeHidden', 'level', 'pressed', 'selected']

/**
 * A step that finds elements: by test id, role, label, text, placeholder, alt text or title, or by a CSS or XPath
 * selector; and which of them it keeps. `name`, `description` and `text` match with whitespace normalised: `exact`,
 * the default, is a case-sensitive match on the whole string, and `exact: false` a case-insensitive substring match. A
 * pattern is searched for in the text with its own flags, and takes no `exact`. `css` is a CSS selector, matched as
 * `querySelectorAll` matches it; `xpath` an XPath expression, read from the elements the step before kept, as
 * Playwright reads it. A test id matches the whole value of its attribute, case and all, or a pattern is searched for
 * in it; `attribute` names the attribute when the config's `testIdAttribute` names one other than `data-testid`, as
 * the runner writes it in (C-004).
 */
export type FinderStep =
  | { by: 'testId'; value: TextMatch; attribute?: string; pick?: LocatorPick }
  | {
      by: 'role'
      role: AriaRole
      name?: TextMatch
      description?: TextMatch
      exact?: boolean
      checked?: boolean
      disabled?: boolean
      expanded?: boolean
      includeHidden?: boolean
      level?: number
      pressed?: boolean
      selected?: boolean
      pick?: LocatorPick
    }
  | { by: 'label'; text: TextMatch; exact?: boolean; pick?: LocatorPick }
  | { by: 'text'; text: TextMatch; exact?: boolean; pick?: LocatorPick }
  | { by: 'placeholder'; text: TextMatch; exact?: boolean; pick?: LocatorPick }
  | { by: 'altText'; text: TextMatch; exact?: boolean; pick?: LocatorPick }
  | { by: 'title'; text: TextMatch; exact?: boolean; pick?: LocatorPick }
  | { by: 'css'; selector: string; pick?: LocatorPick }
  | { by: 'xpath'; selector: string; pick?: LocatorPick }

/** A choice of one match made again, after the step before already kept one: `first().nth(1)` is a pick step after `first()`. */
export type PickStep = { by: 'pick'; pick: LocatorPick }

/**
 * A filter on the matches of the step before that holds no locator: `hasText` keeps those whose text matches,
 * `hasNotText` those whose text does not, and `visible` those shown, or with `false` those hidden, as a look reads it
 * for `toBeVisible`. A string matches the whole text, case and all (R9); a pattern is searched for.
 */
export type TextFilterStep = { by: 'filter'; hasText?: TextMatch; hasNotText?: TextMatch; visible?: boolean; pick?: LocatorPick }

/**
 * A step of a locator given to another, inside `has`, `hasNot`, `and()` or `or()`: any step but one that holds a locator
 * of its own, so a recipe nests locators one level deep.
 */
export type InnerStep = FinderStep | PickStep | TextFilterStep

/**
 * One step of a recipe. A finder finds elements inside those the step before kept, never those elements themselves; the
 * first step of a recipe is always one. The other steps work on the matches of the step before: a pick step keeps one of
 * them; a filter keeps those that hold an element `has` finds inside them, those that hold none `hasNot` finds, those
 * whose text `hasText` and `hasNotText` read as they say, and those `visible` asks for, shown or hidden; `and` keeps
 * those its locator finds too; `or` adds what its locator finds, in document order. The locator of `has`, `hasNot`,
 * `and` and `or` is its steps: those of `has` and `hasNot` look inside each match, and those of `and` and `or` in the
 * document the recipe finds in.
 */
export type LocatorStep =
  | FinderStep
  | PickStep
  | { by: 'filter'; has?: InnerStep[]; hasNot?: InnerStep[]; hasText?: TextMatch; hasNotText?: TextMatch; visible?: boolean; pick?: LocatorPick }
  | { by: 'and'; locator: InnerStep[]; pick?: LocatorPick }
  | { by: 'or'; locator: InnerStep[]; pick?: LocatorPick }

/** Whose rules a recipe finds by where Retest's own differ: Playwright's, for a test file Retest runs under `--playwright`. */
export type LocatorDialect = 'playwright'

/**
 * The `<iframe>` or `<frame>` element of a frame, found as a locator finds an element: its last step, and in `within`
 * the steps it is scoped to, in the document of the frame around it.
 */
export type FrameRecipe = LocatorStep & { within?: LocatorStep[] }

/**
 * How to find an element again: its last step, and in `within` the steps before it, first to last. A recipe without
 * `within` or `pick` is the flat recipe Retest has always written. With `dialect: 'playwright'`, `getByLabel` also finds
 * any element whose `aria-label` or `aria-labelledby` names it, as Playwright's does. `frame` names the frames the
 * element is inside, outermost first, each by the element that holds it in the document before; a recipe without it
 * finds in the page's own document. Every finder but XPath looks through open shadow roots.
 */
export type LocatorRecipe = LocatorStep & { within?: LocatorStep[]; dialect?: LocatorDialect; frame?: FrameRecipe[] }

const exact = s.optional(s.boolean())
const flag = s.optional(s.boolean())
const pickValue = s.union([s.literal('first'), s.literal('last'), s.number({ integer: true })])
const pick = s.optional(pickValue)

export const textPatternSchema: Schema<TextPattern> = s.object({ pattern: s.string(), flags: s.string() })

const textMatch = s.union([s.string(), textPatternSchema])

const testIdStep = { by: s.literal('testId'), value: textMatch, attribute: s.optional(s.string()), pick }
const roleStep = {
  by: s.literal('role'),
  role: s.enum(ariaRoles),
  name: s.optional(textMatch),
  description: s.optional(textMatch),
  exact,
  checked: flag,
  disabled: flag,
  expanded: flag,
  includeHidden: flag,
  level: s.optional(s.number({ integer: true, min: 1 })),
  pressed: flag,
  selected: flag,
  pick,
}
const labelStep = { by: s.literal('label'), text: textMatch, exact, pick }
const textStep = { by: s.literal('text'), text: textMatch, exact, pick }
const placeholderStep = { by: s.literal('placeholder'), text: textMatch, exact, pick }
const altTextStep = { by: s.literal('altText'), text: textMatch, exact, pick }
const titleStep = { by: s.literal('title'), text: textMatch, exact, pick }
const cssStep = { by: s.literal('css'), selector: s.string(), pick }
const xpathStep = { by: s.literal('xpath'), selector: s.string(), pick }
const pickStep = { by: s.literal('pick'), pick: pickValue }
const textFilterStep = { by: s.literal('filter'), hasText: s.optional(textMatch), hasNotText: s.optional(textMatch), visible: flag, pick }

export const innerStepSchema: Schema<InnerStep> = s.discriminatedUnion('by', [
  s.object(testIdStep),
  s.object(roleStep),
  s.object(labelStep),
  s.object(textStep),
  s.object(placeholderStep),
  s.object(altTextStep),
  s.object(titleStep),
  s.object(cssStep),
  s.object(xpathStep),
  s.object(pickStep),
  s.object(textFilterStep),
])

const inner = s.array(innerStepSchema)
const filterStep = { by: s.literal('filter'), has: s.optional(inner), hasNot: s.optional(inner), hasText: s.optional(textMatch), hasNotText: s.optional(textMatch), visible: flag, pick }
const andStep = { by: s.literal('and'), locator: inner, pick }
const orStep = { by: s.literal('or'), locator: inner, pick }

export const locatorStepSchema: Schema<LocatorStep> = s.discriminatedUnion('by', [
  s.object(testIdStep),
  s.object(roleStep),
  s.object(labelStep),
  s.object(textStep),
  s.object(placeholderStep),
  s.object(altTextStep),
  s.object(titleStep),
  s.object(cssStep),
  s.object(xpathStep),
  s.object(pickStep),
  s.object(filterStep),
  s.object(andStep),
  s.object(orStep),
])

const within = s.optional(s.array(locatorStepSchema))
const dialect = s.optional(s.literal('playwright'))

export const frameRecipeSchema: Schema<FrameRecipe> = s.discriminatedUnion('by', [
  s.object({ ...testIdStep, within }),
  s.object({ ...roleStep, within }),
  s.object({ ...labelStep, within }),
  s.object({ ...textStep, within }),
  s.object({ ...placeholderStep, within }),
  s.object({ ...altTextStep, within }),
  s.object({ ...titleStep, within }),
  s.object({ ...cssStep, within }),
  s.object({ ...xpathStep, within }),
  s.object({ ...pickStep, within }),
  s.object({ ...filterStep, within }),
  s.object({ ...andStep, within }),
  s.object({ ...orStep, within }),
])

const frame = s.optional(s.array(frameRecipeSchema))

export const locatorRecipeSchema: Schema<LocatorRecipe> = s.discriminatedUnion('by', [
  s.object({ ...testIdStep, within, dialect, frame }),
  s.object({ ...roleStep, within, dialect, frame }),
  s.object({ ...labelStep, within, dialect, frame }),
  s.object({ ...textStep, within, dialect, frame }),
  s.object({ ...placeholderStep, within, dialect, frame }),
  s.object({ ...altTextStep, within, dialect, frame }),
  s.object({ ...titleStep, within, dialect, frame }),
  s.object({ ...cssStep, within, dialect, frame }),
  s.object({ ...xpathStep, within, dialect, frame }),
  s.object({ ...pickStep, within, dialect, frame }),
  s.object({ ...filterStep, within, dialect, frame }),
  s.object({ ...andStep, within, dialect, frame }),
  s.object({ ...orStep, within, dialect, frame }),
])

/**
 * The steps of a recipe in the order the page resolves them, first to last, each without `within`.
 *
 * @example locatorSteps({ by: 'text', text: 'Save', within: [{ by: 'testId', value: 'dialog' }] }).length // 2
 */
export function locatorSteps(recipe: LocatorRecipe): LocatorStep[] {
  const { within: scope, dialect: _dialect, frame: _frame, ...last } = recipe
  return [...(scope ?? []), last]
}

/**
 * The locators a step holds, each as its steps: the locators of `has` and `hasNot` of a filter, and the locator of
 * `and` or `or`. None for any other step.
 *
 * @example heldLocators({ by: 'and', locator: [{ by: 'title', text: 'Subscribe' }] }).length // 1
 */
export function heldLocators(step: LocatorStep): InnerStep[][] {
  switch (step.by) {
    case 'filter':
      return [...(step.has === undefined ? [] : [step.has]), ...(step.hasNot === undefined ? [] : [step.hasNot])]
    case 'and':
    case 'or':
      return [step.locator]
    default:
      return []
  }
}

/**
 * Every step a recipe matches against a page: those of the frames it is in first, then its own, each followed by the
 * steps of the locators it holds. What a guard that reads a recipe's text, such as the refusal of a secret's value, must
 * read whole.
 *
 * @example everyStep({ by: 'text', text: 'Paid', frame: [{ by: 'css', selector: '#pay' }] }).length // 2
 */
export function everyStep(recipe: LocatorRecipe): LocatorStep[] {
  const own = [...(recipe.frame ?? []).flatMap(locatorSteps), ...locatorSteps(recipe)]
  return own.flatMap((step) => [step, ...heldLocators(step).flat()])
}

/**
 * A recipe's steps as the steps of a locator held inside another, by `has`, `hasNot`, `and()` or `or()`, or undefined
 * when one of them holds a locator of its own, since a recipe nests locators one level deep.
 *
 * @example innerStepsOf({ by: 'role', role: 'button' }) // [{ by: 'role', role: 'button' }]
 */
export function innerStepsOf(recipe: LocatorRecipe): InnerStep[] | undefined {
  const steps: InnerStep[] = []
  for (const step of locatorSteps(recipe)) {
    if (step.by === 'and' || step.by === 'or') return undefined
    if (step.by === 'filter') {
      if (step.has !== undefined || step.hasNot !== undefined) return undefined
      const { has: _has, hasNot: _hasNot, ...text } = step
      steps.push(text)
      continue
    }
    steps.push(step)
  }
  return steps
}

/**
 * The frame path of a frame whose element `locator` finds: the frames that element is inside, then the element itself.
 *
 * @example framePathOf({ by: 'css', selector: 'iframe', frame: [{ by: 'testId', value: 'outer' }] }).length // 2
 */
export function framePathOf(locator: LocatorRecipe): FrameRecipe[] {
  const { dialect: _dialect, frame: path, ...element } = locator
  return [...(path ?? []), element]
}

/**
 * A frame's element as a recipe of its own, found by the rules of the locator whose path holds it.
 *
 * @example frameLocator({ by: 'css', selector: 'iframe' }, { by: 'text', text: 'Pay', dialect: 'playwright' }).dialect // 'playwright'
 */
export function frameLocator(frame: FrameRecipe, locator: LocatorRecipe): LocatorRecipe {
  return locator.dialect === undefined ? frame : { ...frame, dialect: locator.dialect }
}

/**
 * Whether two frame paths name the same frames, step for step: two recipes without one are both the page itself.
 *
 * @example sameFramePath(undefined, []) // true
 */
export function sameFramePath(first: readonly FrameRecipe[] | undefined, second: readonly FrameRecipe[] | undefined): boolean {
  return JSON.stringify(first ?? []) === JSON.stringify(second ?? [])
}

/**
 * Writes a recipe as the calls that make it. `exact` is written only when it is false, since true is the default; by
 * Playwright's rules, where false is the default, only when it is true.
 *
 * @example describeLocator({ by: 'role', role: 'button', name: 'Save' }) // "getByRole('button', { name: 'Save' })"
 * @example describeLocator({ by: 'role', role: 'listitem', pick: 'last', within: [{ by: 'testId', value: 'tasks' }] }) // "getByTestId('tasks').getByRole('listitem').last()"
 * @example describeLocator({ by: 'label', text: 'Card number', frame: [{ by: 'css', selector: 'iframe#pay' }] }) // "frame(locator('iframe#pay')).getByLabel('Card number')"
 * @example describeLocator({ by: 'filter', hasText: 'Milk', within: [{ by: 'role', role: 'listitem' }] }) // "getByRole('listitem').filter({ hasText: 'Milk' })"
 */
export function describeLocator(recipe: LocatorRecipe): string {
  return `${describeFrames(recipe.frame ?? [], recipe.dialect)}${describeSteps(locatorSteps(recipe), recipe.dialect)}`
}

/**
 * Writes a frame path as the calls that reach it, each frame by its element's locator, with the dot that follows, or
 * nothing for the page itself.
 *
 * @example describeFrames([{ by: 'css', selector: 'iframe#pay' }]) // "frame(locator('iframe#pay'))."
 */
export function describeFrames(path: readonly FrameRecipe[], dialect?: LocatorDialect): string {
  return path.map((frame) => `frame(${describeSteps(locatorSteps(frame), dialect)}).`).join('')
}

function describeSteps(steps: readonly LocatorStep[], dialect: LocatorDialect | undefined): string {
  return steps.map((step, index) => `${index === 0 ? '' : '.'}${describeStep(step, dialect)}`).join('')
}

/**
 * Writes one step as the call that makes it, with the pick that follows it.
 *
 * @example describeStep({ by: 'css', selector: '.task', pick: 2 }) // "locator('.task').nth(2)"
 * @example describeStep({ by: 'pick', pick: 1 }) // 'nth(1)'
 */
export function describeStep(step: LocatorStep, dialect?: LocatorDialect): string {
  if (step.by === 'pick') return describePick(step.pick).slice(1)
  return `${describeFinder(step, dialect)}${describePick(step.pick)}`
}

function describeFinder(step: Exclude<LocatorStep, PickStep>, dialect: LocatorDialect | undefined): string {
  switch (step.by) {
    case 'testId':
      return `getByTestId(${describeTextMatch(step.value)})`
    case 'role':
      return `getByRole(${stringLiteral(step.role)}${describeRoleOptions(step, dialect)})`
    case 'css':
      return `locator(${stringLiteral(step.selector)})`
    case 'xpath':
      return `locator(${stringLiteral(writtenXPath(step.selector))})`
    case 'filter':
      return `filter(${describeFilter(step, dialect)})`
    case 'and':
    case 'or':
      return `${step.by}(${describeSteps(step.locator, dialect)})`
    default:
      return `${finderName(step.by)}(${describeTextMatch(step.text)}${describeOptions([], step.exact, dialect)})`
  }
}

function describePick(choice: LocatorPick | undefined): string {
  if (choice === undefined) return ''
  return typeof choice === 'number' ? `.nth(${choice})` : `.${choice}()`
}

// A role's options in the order a test writes them: the name and description, `exact`, then each state it asks for.
function describeRoleOptions(step: Extract<LocatorStep, { by: 'role' }>, dialect: LocatorDialect | undefined): string {
  const texts = [
    ...(step.name === undefined ? [] : [`name: ${describeTextMatch(step.name)}`]),
    ...(step.description === undefined ? [] : [`description: ${describeTextMatch(step.description)}`]),
  ]
  const states = roleStateKeys.flatMap((key) => (step[key] === undefined ? [] : [`${key}: ${String(step[key])}`]))
  return describeOptions(texts, step.exact, dialect, states)
}

function describeOptions(texts: readonly string[], exact: boolean | undefined, dialect: LocatorDialect | undefined, after: readonly string[] = []): string {
  const written = dialect === 'playwright' ? exact === true : exact === false
  const options = [...texts, ...(written ? [`exact: ${String(exact)}`] : []), ...after]
  return options.length === 0 ? '' : `, { ${options.join(', ')} }`
}

function describeFilter(step: Extract<LocatorStep, { by: 'filter' }>, dialect: LocatorDialect | undefined): string {
  const options = [
    ...(step.has === undefined ? [] : [`has: ${describeSteps(step.has, dialect)}`]),
    ...(step.hasNot === undefined ? [] : [`hasNot: ${describeSteps(step.hasNot, dialect)}`]),
    ...(step.hasText === undefined ? [] : [`hasText: ${describeTextMatch(step.hasText)}`]),
    ...(step.hasNotText === undefined ? [] : [`hasNotText: ${describeTextMatch(step.hasNotText)}`]),
    ...(step.visible === undefined ? [] : [`visible: ${String(step.visible)}`]),
  ]
  return options.length === 0 ? '' : `{ ${options.join(', ')} }`
}

function finderName(by: 'label' | 'text' | 'placeholder' | 'altText' | 'title'): string {
  switch (by) {
    case 'label':
      return 'getByLabel'
    case 'text':
      return 'getByText'
    case 'placeholder':
      return 'getByPlaceholder'
    case 'altText':
      return 'getByAltText'
    case 'title':
      return 'getByTitle'
  }
}

/**
 * Writes text as a test writes it: a string as a single-quoted string, a pattern as a regular expression literal.
 *
 * @example describeTextMatch({ pattern: '^Save', flags: 'i' }) // '/^Save/i'
 */
export function describeTextMatch(text: TextMatch): string {
  return typeof text === 'string' ? stringLiteral(text) : `/${text.pattern}/${text.flags}`
}

/**
 * A `RegExp` as a recipe or a check carries it. `source` already escapes each slash, so it writes back as it was.
 *
 * @example textPatternOf(/^save/i) // { pattern: '^save', flags: 'i' }
 */
export function textPatternOf(regex: RegExp): TextPattern {
  return { pattern: regex.source, flags: regex.flags }
}

/**
 * Whether a pattern finds a match anywhere in the text, with its own flags. A new expression each time, so a `g` or
 * `y` flag never carries a position from one text to the next.
 *
 * @example patternMatches('Saved 3 tasks', { pattern: '\\d tasks', flags: '' }) // true
 */
export function patternMatches(text: string, { pattern, flags }: TextPattern): boolean {
  return new RegExp(pattern, flags).test(text)
}

/**
 * Why a pattern cannot be read as a JavaScript regular expression, or undefined when it can.
 *
 * @example patternProblem({ pattern: '(', flags: '' }) // 'Invalid regular expression: /(/: Unterminated group'
 */
export function patternProblem({ pattern, flags }: TextPattern): string | undefined {
  try {
    new RegExp(pattern, flags)
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/**
 * The first step of a recipe that kept no element, by its index from 0, and how many elements it matched before its
 * pick, which is more than 0 only when the pick kept none of them. With `frame`, the step is one of the recipe of the
 * frame at that place in the recipe's frame path, whose element was not there, so nothing inside it was looked for.
 */
export type EmptyStep = { step: number; matched: number; frame?: number }

export const emptyStepSchema: Schema<EmptyStep> = s.object({
  step: s.number({ integer: true, min: 0 }),
  matched: s.number({ integer: true, min: 0 }),
  frame: s.optional(s.number({ integer: true, min: 0 })),
})

/**
 * Says which step of a recipe that matched nothing kept nothing, as a sentence, or undefined when that is the last
 * step and it matched no element, which the recipe as a whole already says. A frame whose element is not there is
 * always named, since the recipe as a whole names the element inside it.
 *
 * @example describeEmptyStep({ by: 'role', role: 'button', within: [{ by: 'testId', value: 'tasks' }] }, { step: 0, matched: 0 }) // "getByTestId('tasks') matched no element."
 * @example describeEmptyStep({ by: 'text', text: 'Paid', frame: [{ by: 'css', selector: '#pay' }] }, { frame: 0, step: 0, matched: 0 }) // "frame(locator('#pay')) found no frame."
 * @example describeEmptyStep({ by: 'pick', pick: 1, within: [{ by: 'css', selector: 'li', pick: 'first' }] }, { step: 1, matched: 1 }) // "locator('li').first() matched 1 element, and nth(1) keeps none of them."
 */
export function describeEmptyStep(recipe: LocatorRecipe, empty: EmptyStep): string | undefined {
  if (empty.frame !== undefined) return describeMissingFrame(recipe, empty.frame, empty)
  const steps = locatorSteps(recipe)
  const step = steps[empty.step]
  if (step === undefined || (empty.matched === 0 && empty.step === steps.length - 1)) return undefined
  return describeKeptNothing(steps, empty, recipe.dialect)
}

// A frame's element that is not there, and, when an earlier step of its recipe kept nothing, that step.
function describeMissingFrame(recipe: LocatorRecipe, place: number, empty: EmptyStep): string | undefined {
  const path = recipe.frame ?? []
  const frame = path[place]
  if (frame === undefined) return undefined
  const named = `${describeFrames(path.slice(0, place + 1), recipe.dialect).slice(0, -1)} found no frame.`
  const steps = locatorSteps(frame)
  if (steps[empty.step] === undefined || (empty.matched === 0 && empty.step === steps.length - 1)) return named
  return `${named} ${describeKeptNothing(steps, empty, recipe.dialect)}`
}

// A pick step chooses from what the steps before it kept, so the steps before it are what matched.
function describeKeptNothing(steps: readonly LocatorStep[], empty: EmptyStep, dialect: LocatorDialect | undefined): string {
  const step = steps[empty.step]
  if (step === undefined) throw new Error(`A locator has no step ${empty.step}`)
  const before = describeSteps(steps.slice(0, empty.step), dialect)
  const finder = step.by === 'pick' ? '' : describeFinder(step, dialect)
  const where = finder === '' ? before : before === '' ? finder : `${before}.${finder}`
  if (empty.matched === 0) return `${where} matched no element.`
  const elements = empty.matched === 1 ? '1 element' : `${empty.matched} elements`
  return `${where} matched ${elements}, and ${describePick(step.pick).slice(1)} keeps none of them.`
}

/**
 * The member of the test API a recipe uses that only a driver which declares `locatorForms` finds with, the first one in
 * its frames, its steps and the locators they hold, as the one error names it; undefined for a recipe Retest's own
 * drivers find. The Playwright driver finds them all.
 *
 * @example newerFinder({ by: 'altText', text: 'Logo' }) // 'getByAltText()'
 * @example newerFinder({ by: 'role', role: 'button', name: 'Save' }) // undefined
 */
export function newerFinder(recipe: LocatorRecipe): string | undefined {
  for (const step of everyStep(recipe)) {
    const member = newerMember(step)
    if (member !== undefined) return member
  }
  return undefined
}

function newerMember(step: LocatorStep): string | undefined {
  switch (step.by) {
    case 'testId':
      if (step.attribute !== undefined) return 'testIdAttribute'
      return typeof step.value === 'string' ? undefined : 'a RegExp in getByTestId()'
    case 'xpath':
      return 'XPath'
    case 'altText':
      return 'getByAltText()'
    case 'title':
      return 'getByTitle()'
    case 'filter':
      return 'filter()'
    case 'and':
      return 'and()'
    case 'or':
      return 'or()'
    case 'pick':
      return `${describeStep(step)} after another choice`
    case 'role': {
      const option = step.description === undefined ? roleStateKeys.find((key) => step[key] !== undefined) : 'description'
      return option === undefined ? undefined : `getByRole()'s ${option}`
    }
    default:
      return undefined
  }
}

/**
 * One text a locator matches against the page, and how: a name, a description, a text, a pattern's source, which may
 * ignore case, or a CSS or XPath selector, which matches attributes and text as written.
 */
export type LocatorText = { readonly text: string; readonly exact: boolean; readonly named: 'text' | 'name' | 'description' | 'pattern' | 'selector' }

/**
 * Every text a recipe matches against the page, in its frames, its steps and the locators they hold: what a guard that
 * keeps a secret's value from reaching the page as a locator reads. A string a step matches whole is exact, and one it
 * matches as any part is not.
 *
 * @example locatorTexts({ by: 'filter', hasText: 'Paid', within: [{ by: 'role', role: 'row' }] }) // [{ text: 'Paid', exact: true, named: 'text' }]
 */
export function locatorTexts(recipe: LocatorRecipe): LocatorText[] {
  return everyStep(recipe).flatMap(stepTexts)
}

function stepTexts(step: LocatorStep): LocatorText[] {
  switch (step.by) {
    case 'testId':
    case 'pick':
    case 'and':
    case 'or':
      return []
    case 'css':
    case 'xpath':
      return [{ text: step.selector, exact: true, named: 'selector' }]
    case 'role':
      return [
        ...(step.name === undefined ? [] : [textOf(step.name, step.exact, 'name')]),
        ...(step.description === undefined ? [] : [textOf(step.description, step.exact, 'description')]),
      ]
    case 'filter':
      return [
        ...(step.hasText === undefined ? [] : [textOf(step.hasText, undefined, 'text')]),
        ...(step.hasNotText === undefined ? [] : [textOf(step.hasNotText, undefined, 'text')]),
      ]
    default:
      return [textOf(step.text, step.exact, 'text')]
  }
}

function textOf(text: TextMatch, exactness: boolean | undefined, named: 'text' | 'name' | 'description'): LocatorText {
  return typeof text === 'string' ? { text, exact: exactness !== false, named } : { text: text.pattern, exact: false, named: 'pattern' }
}

/**
 * What the test process and the parent both refuse, as `usage`, in a recipe before it reaches the page, in its own
 * steps, in those of its frames and in the locators they hold: a recipe or held locator that does not start with a
 * finder, a held locator with no steps, a pattern that is not a regular expression, `exact` beside nothing but
 * patterns, a selector that is empty or written in a syntax Retest does not take, and an index that is not a safe
 * integer. Whether CSS or XPath is valid is for the page to tell.
 *
 * @example locatorProblem({ by: 'css', selector: 'text=Save' })?.class // 'usage'
 */
export function locatorProblem(recipe: LocatorRecipe): Failure | undefined {
  for (const steps of [...(recipe.frame ?? []).map(locatorSteps), locatorSteps(recipe)]) {
    const problem = stepsProblem(steps)
    if (problem !== undefined) return usageFailure(problem)
  }
  return undefined
}

function stepsProblem(steps: readonly LocatorStep[]): string | undefined {
  const [first] = steps
  if (first === undefined) return 'A locator needs at least one step, and this one has none.'
  if (first.by === 'pick' || first.by === 'filter' || first.by === 'and' || first.by === 'or') {
    return `A locator starts with a finder, such as getByRole() or locator(), and this one starts with ${describeStep(first)}.`
  }
  for (const step of steps) {
    const problem = stepProblem(step) ?? heldLocators(step).map(stepsProblem).find((held) => held !== undefined)
    if (problem !== undefined) return problem
  }
  return undefined
}

function stepProblem(step: LocatorStep): string | undefined {
  if (typeof step.pick === 'number' && !Number.isSafeInteger(step.pick)) {
    return `nth() takes a whole number, counted from 0, received ${step.pick}.`
  }
  switch (step.by) {
    case 'testId':
      return (step.attribute === undefined ? undefined : testIdAttributeProblem(step.attribute)) ?? textMatchProblem('getByTestId', step.value, undefined)
    case 'pick':
    case 'and':
    case 'or':
      return undefined
    case 'css':
      return cssSelectorProblem(step.selector)
    case 'xpath':
      return xpathProblem(step.selector)
    case 'role':
      return roleProblem(step)
    case 'filter':
      return [step.hasText, step.hasNotText].flatMap((text) => (text === undefined ? [] : [textMatchProblem('filter', text, undefined)])).find((problem) => problem !== undefined)
    default:
      return textMatchProblem(finderName(step.by), step.text, step.exact)
  }
}

// `exact` reads a role's name and description, and is refused only beside patterns alone.
function roleProblem(step: Extract<LocatorStep, { by: 'role' }>): string | undefined {
  const texts = [step.name, step.description].flatMap((text) => (text === undefined ? [] : [text]))
  for (const text of texts) {
    if (typeof text === 'string') continue
    const problem = patternProblem(text)
    if (problem !== undefined) return `getByRole() received a RegExp the page cannot read: ${problem}.`
  }
  const patternsAlone = texts.length > 0 && texts.every((text) => typeof text !== 'string')
  if (step.exact !== undefined && patternsAlone) return 'getByRole() takes exact only with text. A RegExp says itself how it matches, so leave exact out.'
  return undefined
}

function textMatchProblem(call: string, text: TextMatch, exactness: boolean | undefined): string | undefined {
  if (typeof text === 'string') return undefined
  const problem = patternProblem(text)
  if (problem !== undefined) return `${call}() received a RegExp the page cannot read: ${problem}.`
  if (exactness !== undefined) return `${call}() takes exact only with text. A RegExp says itself how it matches, so leave exact out.`
  return undefined
}

// The block from here to `cssPartProblem` ports Playwright 1.65.1's selector parser: `parseSelectorString` from
// `packages/isomorphic/selectorParser.ts`, and the name check of `parseCSS` with its `customCSSNames` from
// `packages/isomorphic/cssParser.ts` and `selectorParser.ts` (https://github.com/microsoft/playwright).
// Copyright (c) Microsoft Corporation.
// Licensed under the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0). See NOTICE.
//
// How Playwright 1.65.1 reads a selector string (`parseSelectorString`, `playwright-core/lib/coreBundle.js` lines 2808 to
// 2876): it splits the string into parts at each `>>` outside quotes, and reads a part as an engine when the words before
// its first `=` are an engine's name, as its text engine when the part is a quoted string, as XPath when it starts with
// `//` after any opening parentheses or with `..`, and as CSS otherwise. A CSS part goes through its CSS tokenizer
// (`css-tokens.ts`), and `parseCSS` (lines 2475 to 2655) reads each name after a colon, decoded and lower-cased, as a
// pseudo-class of its own when `customCSSNames` (line 3052) lists it. Retest takes a test's string only as one CSS part
// with no pseudo-class of Playwright's own, or as one XPath part, so no string a test writes reaches any other engine,
// Retest's own included (phase review, finding 1; second review, finding 1).
const engineName = /^[a-zA-Z_0-9-+:*]+$/
const xpathStart = /^\(*\/\//
// Playwright's own pseudo-classes: `customCSSNames` less the CSS ones it evaluates itself (`not`, `is`, `where`, `has`,
// `scope`).
const playwrightPseudoClasses: ReadonlySet<string> = new Set(['light', 'visible', 'text', 'text-matches', 'text-is', 'has-text', 'above', 'below', 'right-of', 'left-of', 'near', 'nth-match'])

/**
 * The parts Playwright's selector parser splits a selector into: at each `>>` outside quotes, a backslash escaping the
 * character after it, and quotes ignored inside a `text=` part's body, each part trimmed, as its parser does.
 *
 * @example playwrightParts('#list >> li') // ['#list', 'li']
 * @example playwrightParts('[title="a >> b"]') // ['[title="a >> b"]']
 */
export function playwrightParts(selector: string): string[] {
  if (!selector.includes('>>')) return [selector.trim()]
  const parts: string[] = []
  let index = 0
  let start = 0
  let quote: string | undefined
  const textBodyStarted = (): boolean => {
    const match = /^\s*text\s*=(.*)$/.exec(selector.substring(start, index))
    return match !== null && match[1] !== undefined && match[1] !== ''
  }
  while (index < selector.length) {
    const character = selector.charAt(index)
    if (character === '\\' && index + 1 < selector.length) {
      index += 2
    } else if (character === quote) {
      quote = undefined
      index += 1
    } else if (quote === undefined && (character === '"' || character === "'" || character === '`') && !textBodyStarted()) {
      quote = character
      index += 1
    } else if (quote === undefined && character === '>' && selector.charAt(index + 1) === '>') {
      parts.push(selector.substring(start, index).trim())
      index += 2
      start = index
    } else {
      index += 1
    }
  }
  parts.push(selector.substring(start, index).trim())
  return parts
}

// The engine a part names before its first `=`, by Playwright's own rule, or undefined for a part that names none.
function namedEngine(part: string): { readonly name: string; readonly body: string } | undefined {
  const equals = part.indexOf('=')
  if (equals === -1) return undefined
  const name = part.substring(0, equals).trim()
  return engineName.test(name) ? { name, body: part.substring(equals + 1) } : undefined
}

function quotedPart(part: string): boolean {
  return part.length > 1 && (part.startsWith('"') || part.startsWith("'")) && part.endsWith(part.charAt(0))
}

function xpathPart(part: string): boolean {
  return xpathStart.test(part) || part.startsWith('..')
}

/**
 * How `locator(selector)` reads a selector: XPath when Playwright reads it as XPath, after `xpath=` or starting with `//`
 * or `..`, and CSS otherwise; or why it is refused before the page sees it. Playwright's other selector engines, `>>`
 * between selectors, a quoted string, which is its text engine, and its own pseudo-classes inside CSS, such as
 * `:has-text()`, stay out of Retest, and each is refused by name.
 *
 * @example readSelector('//li') // { by: 'xpath', selector: '//li' }
 * @example readSelector('xpath=/html/body') // { by: 'xpath', selector: '/html/body' }
 * @example readSelector('_react=Cart') // { problem: 'locator() takes a CSS or XPath selector, received "_react=Cart". _react= is …' }
 */
export function readSelector(selector: string): { readonly by: 'css' | 'xpath'; readonly selector: string } | { readonly problem: string } {
  if (selector.trim() === '') return { problem: 'locator() takes a CSS or XPath selector, received an empty one.' }
  const received = `locator() takes a CSS or XPath selector, received ${quoteText(selector)}.`
  const parts = playwrightParts(selector)
  const [part = ''] = parts
  if (parts.length > 1) return { problem: `${received} Retest does not chain selectors with >>: chain locators instead, as in locator('#list').locator('li'). ${rawAccessHas('>>')}` }
  const engine = namedEngine(part)
  if (engine !== undefined && engine.name === 'xpath') {
    const expression = engine.body.trim()
    const problem = xpathProblem(expression)
    return problem === undefined ? { by: 'xpath', selector: expression } : { problem }
  }
  // R9: Playwright's text engine matches part of a text in any case, so it is refused in the rule's form (lane C4).
  if (engine !== undefined && engine.name.toLowerCase() === 'text') return { problem: partialText(`${received} text= is Playwright's text engine`, "Playwright's text engine") }
  if (engine !== undefined) {
    return { problem: `${received} ${engine.name}= is one of Playwright's selector engines, which Retest does not take: find with getByText(), getByRole() or another finder instead. ${rawAccessHas(`the ${engine.name}= engine`)}` }
  }
  if (quotedPart(part)) return { problem: partialText(`${received} A selector in quotes is Playwright's text engine`, "Playwright's text engine") }
  if (xpathPart(part)) {
    const problem = xpathProblem(selector)
    return problem === undefined ? { by: 'xpath', selector } : { problem }
  }
  const problem = cssPartProblem(part, received)
  return problem === undefined ? { by: 'css', selector } : { problem }
}

type PseudoClass = { readonly name: string; readonly escaped: boolean }

/**
 * Why a CSS part is refused, read as Playwright's tokenizer reads it: a pseudo-class of Playwright's own, by its decoded
 * name in any case; then, since a port could drift from Playwright, any CSS comment and any pseudo-class whose name holds
 * an escape, which no test needs.
 */
function cssPartProblem(part: string, received: string): string | undefined {
  const read = readCss(part)
  if (read === undefined) return `${received} Retest could not read it as CSS the way Playwright reads CSS. Write the selector without comments and escapes. ${rawAccessHas('every selector Playwright reads')}`
  const named = pseudoClassesOf(read.tokens)
  const own = named.find((pseudo) => playwrightPseudoClasses.has(pseudo.name))
  if (own !== undefined && textPseudoClasses.has(own.name)) return partialText(`${received} :${own.name} is Playwright's own, not CSS`, `:${own.name}`)
  if (own !== undefined) return `${received} :${own.name} is Playwright's own, not CSS, and Retest does not take it: ${insteadOf(own.name)}. ${rawAccessHas(`:${own.name}`)}`
  if (read.comments > 0) return `${received} It holds a CSS comment, which Retest does not take in a selector: remove the comment. ${rawAccessHas('selectors with CSS comments')}`
  const escaped = named.find((pseudo) => pseudo.escaped)
  if (escaped !== undefined) return `${received} The name of its pseudo-class :${escaped.name} is written with an escape, which Retest does not take: write :${escaped.name} as it is. ${rawAccessHas('escapes in a pseudo-class name')}`
  return undefined
}

// The tokens, or undefined where the tokenizer gives up, as Playwright's does on a string that would loop.
function readCss(part: string): CssTokens | undefined {
  try {
    return cssTokens(part)
  } catch {
    return undefined
  }
}

// Every name right after a colon. Playwright's parser reads one only where a simple selector stands; Retest reads every
// one, inside brackets and a built-in function's arguments too, so no place can hold one Retest did not read.
function pseudoClassesOf(tokens: readonly CssToken[]): PseudoClass[] {
  const found: PseudoClass[] = []
  tokens.forEach((token, index) => {
    if (index === 0 || tokens[index - 1]?.type !== ':') return
    if (token.type === 'IDENT' || token.type === 'FUNCTION') found.push({ name: token.value.toLowerCase(), escaped: token.escaped })
  })
  return found
}

// Playwright's pseudo-classes that match text, part of it and in any case unless told otherwise (R9).
const textPseudoClasses: ReadonlySet<string> = new Set(['text', 'text-is', 'text-matches', 'has-text'])

// R9's refusal of a way to match text that Playwright reads as part of a text, in the rule's form.
function partialText(happened: string, raw: string): string {
  return ruleMessage('R9', 'refused', { happened: `${happened}, which matches part of a text and ignores case, and Retest does not take it.`, todo: `Use getByText() or filter({ hasText }) instead, which match whole text. ${rawAccessHas(raw)}` })
}

// What to use in place of each of Playwright's own pseudo-classes.
function insteadOf(pseudo: string): string {
  switch (pseudo) {
    case 'visible':
      return 'keep what is shown with filter({ visible: true }), or check it with toBeVisible()'
    case 'above':
    case 'below':
    case 'right-of':
    case 'left-of':
    case 'near':
      return 'find the element by what it is, with getByRole() or filter({ has })'
    case 'nth-match':
      return 'choose one with nth() instead'
    case 'light':
      return "every finder of Retest's looks through open shadow roots already"
    default:
      return 'find the element by what it is, with getByRole() or getByText()'
  }
}

/**
 * Why a CSS step's selector is refused before Playwright or the page sees it, or undefined when Playwright reads it as
 * one part of plain CSS, which the page then says is valid or not. The same check holds for every recipe, whatever made
 * it: a test, the session door or a line run on a held page.
 *
 * @example cssSelectorProblem('#list >> li') // "locator() takes a CSS or XPath selector, received \"#list >> li\". …"
 */
export function cssSelectorProblem(selector: string): string | undefined {
  const read = readSelector(selector)
  if ('problem' in read) return read.problem
  if (read.by === 'xpath') return `A CSS step holds ${quoteText(selector)}, which is XPath. locator() makes an XPath step of a selector that starts with //, .. or xpath=.`
  return undefined
}

/**
 * Why an XPath step's expression is refused, or undefined when Playwright reads `xpath=` and the expression as one XPath
 * part, which only its XPath engine evaluates.
 *
 * @example xpathProblem('//ul >> li') // "locator() takes a CSS or XPath selector, received \"//ul >> li\". …"
 */
export function xpathProblem(expression: string): string | undefined {
  if (expression.trim() === '') return 'locator() takes an XPath expression after xpath=, received none.'
  if (playwrightParts(`xpath=${expression}`).length === 1) return undefined
  return `locator() takes a CSS or XPath selector, received ${quoteText(expression)}. Retest does not chain selectors with >>: chain locators instead, as in locator('#list').locator('li'). ${rawAccessHas('>>')}`
}

/** The attribute Playwright reads a test id from unless the config names another (`testIdAttribute`). */
export const defaultTestIdAttribute = 'data-testid'

// A plain attribute name: letters, digits, `-` and `_`, starting with a letter. It goes inside a selector, so nothing a
// config writes can close the attribute, start another selector or hide a comment.
const plainAttribute = /^[A-Za-z][A-Za-z0-9_-]*$/

/**
 * Why a test id's attribute is refused, or undefined for a plain attribute name, such as `data-test`, `data-cy` or
 * `data-qa`.
 *
 * @example testIdAttributeProblem('data-cy') // undefined
 * @example testIdAttributeProblem('data-test"]') // 'testIdAttribute takes a plain attribute name, …'
 */
export function testIdAttributeProblem(attribute: string): string | undefined {
  if (plainAttribute.test(attribute)) return undefined
  return `testIdAttribute takes a plain attribute name of letters, digits, - and _, such as 'data-test', received ${quoteText(attribute)}.`
}

/**
 * The recipe with every test id step reading `attribute`, in its frames, its steps and the locators they hold; the
 * recipe itself when `attribute` is the default. A step that names an attribute already keeps it.
 *
 * @example withTestIdAttribute({ by: 'testId', value: 'save' }, 'data-test') // { by: 'testId', value: 'save', attribute: 'data-test' }
 */
export function withTestIdAttribute(recipe: LocatorRecipe, attribute: string): LocatorRecipe {
  if (attribute === defaultTestIdAttribute) return recipe
  const read = parse(locatorRecipeSchema, testIdStepsNamed(recipe, attribute))
  return read.ok ? read.value : recipe
}

/**
 * Data holding recipes, a recipe or a command, with each test id step at any depth given `attribute` unless it names
 * one. A pattern's own object has no `by`, so it is left as it is. The caller reads the result with its own schema.
 */
export function testIdStepsNamed(value: unknown, attribute: string): unknown {
  if (Array.isArray(value)) return value.map((item) => testIdStepsNamed(item, attribute))
  if (typeof value !== 'object' || value === null) return value
  const step = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, testIdStepsNamed(item, attribute)]))
  return step['by'] === 'testId' && step['attribute'] === undefined ? { ...step, attribute } : step
}

/**
 * How an XPath step writes its expression in `locator()`: as it is when Playwright reads it as XPath by itself, and
 * after `xpath=` otherwise.
 *
 * @example writtenXPath('/html/body') // 'xpath=/html/body'
 */
export function writtenXPath(expression: string): string {
  return xpathPart(expression.trim()) ? expression : `xpath=${expression}`
}

const requote: Record<string, string> = { '\\"': '"', "'": "\\'", '\u2028': '\\u2028', '\u2029': '\\u2029' }

/**
 * Writes text as a single-quoted JavaScript string, as a test would write it.
 *
 * @example stringLiteral("Ada's task") // "'Ada\\'s task'"
 */
export function stringLiteral(text: string): string {
  // JSON escapes what a JavaScript string needs, except the quote swap and two characters that end a line.
  const escaped = JSON.stringify(text)
    .slice(1, -1)
    .replace(/\\"|['\u2028\u2029]/g, (match) => requote[match] ?? match)
  return `'${escaped}'`
}
