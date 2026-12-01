import type { AriaRole } from '../protocol/aria-role.ts'
import type { InnerStep, LocatorPick, LocatorRecipe, LocatorStep, RoleStates, TextMatch } from '../protocol/locator.ts'
import { ariaRoles } from '../protocol/aria-role.ts'
import { locatorSteps, readSelector, roleStateKeys, textPatternOf } from '../protocol/locator.ts'
import { formatValue } from './format-value.ts'

// Each builder checks what a JavaScript caller passed, since types do not reach it, and says what is wrong.

export type BuiltRecipe = { readonly recipe: LocatorRecipe } | { readonly problem: string }

/** A locator a filter, `and()` or `or()` takes, read as the steps it holds, or why it is refused. */
export type HeldLocator = { readonly steps: InnerStep[] } | { readonly problem: string }

/** Reads a locator given to `option` of `member`, such as `has` of `filter()`, into the steps it holds. */
export type ReadHeld = (value: unknown, option: string) => HeldLocator

type Exactness = { readonly exact?: boolean }

const roles: ReadonlySet<string> = new Set(ariaRoles)

const roleOptionKeys: readonly string[] = ['name', 'description', 'exact', ...roleStateKeys]

// `locator(selector, options)` takes what Playwright's does; `filter()` takes `visible` besides, as Playwright's does.
const locatorKeys: readonly string[] = ['has', 'hasNot', 'hasText', 'hasNotText']
const filterKeys: readonly string[] = [...locatorKeys, 'visible']

/**
 * The recipe `getByTestId(id)` makes.
 *
 * @example testIdRecipe('save-task') // { recipe: { by: 'testId', value: 'save-task' } }
 */
export function testIdRecipe(id: unknown): BuiltRecipe {
  if (id instanceof RegExp) return { recipe: { by: 'testId', value: textPatternOf(id) } }
  if (typeof id !== 'string') return { problem: `getByTestId() takes a string or a RegExp, received ${formatValue(id)}.` }
  return { recipe: { by: 'testId', value: id } }
}

/**
 * The recipe `getByRole(role, options)` makes. Each option is written only when given; a name or description may be a
 * `RegExp`, and `exact` reads the ones that are text. The states are each true or false, and `level` a whole number
 * from 1.
 *
 * @example roleRecipe('button', { name: 'Save' }) // { recipe: { by: 'role', role: 'button', name: 'Save' } }
 * @example roleRecipe('heading', { level: 2 }) // { recipe: { by: 'role', role: 'heading', level: 2 } }
 */
export function roleRecipe(role: unknown, options: unknown): BuiltRecipe {
  if (!isAriaRole(role)) return { problem: `getByRole() takes an ARIA role such as 'button', received ${formatValue(role)}.` }
  const read = readOptions('getByRole', options, roleOptionKeys)
  if ('problem' in read) return read
  const { given } = read
  const name = given['name'] === undefined ? undefined : readName(given['name'])
  if (name === null) return { problem: `getByRole() takes name as a string or a RegExp, received ${formatValue(given['name'])}.` }
  const description = given['description'] === undefined ? undefined : readName(given['description'])
  if (description === null) return { problem: `getByRole() takes description as a string or a RegExp, received ${formatValue(given['description'])}.` }
  const exactness = readExact('getByRole', given['exact'], [name, description])
  if ('problem' in exactness) return exactness
  const states: RoleStates = {}
  for (const key of roleStateKeys) {
    const value = given[key]
    if (value === undefined) continue
    if (key === 'level') {
      if (!isLevel(value)) return { problem: `getByRole() takes level as a whole number from 1, received ${formatValue(value)}.` }
      states.level = value
      continue
    }
    if (typeof value !== 'boolean') return { problem: `getByRole() takes ${key} as true or false, received ${formatValue(value)}.` }
    states[key] = value
  }
  return { recipe: { by: 'role', role, ...(name === undefined ? {} : { name }), ...(description === undefined ? {} : { description }), ...exactness, ...states } }
}

/**
 * The recipe `getByLabel`, `getByText`, `getByPlaceholder`, `getByAltText` or `getByTitle` makes with `text` and
 * `options`. The text must hold more than spaces, or be a `RegExp`, which takes no `exact`.
 *
 * @example textRecipe('text', 'Saved', { exact: false }) // { recipe: { by: 'text', text: 'Saved', exact: false } }
 */
export function textRecipe(by: 'label' | 'text' | 'placeholder' | 'altText' | 'title', text: unknown, options: unknown): BuiltRecipe {
  const call = finderCall(by)
  const read = readText(text)
  if (read === null) return { problem: `${call}() takes the text to find, or a RegExp, received ${formatValue(text)}.` }
  const given = readOptions(call, options, ['exact'])
  if ('problem' in given) return given
  const exactness = readExact(call, given.given['exact'], [read])
  if ('problem' in exactness) return exactness
  return { recipe: { by, text: read, ...exactness } }
}

/**
 * The recipe `locator(selector)` makes: XPath when the selector starts with `//`, `..` or `xpath=`, as Playwright reads
 * it, and CSS otherwise. An empty selector is refused, and so are Playwright's selector engines, `>>`, its text
 * pseudo-classes and a selector in quotes, each by name.
 *
 * @example selectorRecipe('.task') // { recipe: { by: 'css', selector: '.task' } }
 * @example selectorRecipe('//li') // { recipe: { by: 'xpath', selector: '//li' } }
 */
export function selectorRecipe(selector: unknown): BuiltRecipe {
  if (typeof selector !== 'string') return { problem: `locator() takes a CSS or XPath selector as a string, received ${formatValue(selector)}.` }
  const read = readSelector(selector)
  return 'problem' in read ? read : { recipe: { by: read.by, selector: read.selector } }
}

/**
 * A recipe scoped inside another: the outer recipe's steps, then the inner one's, which finds elements inside those
 * the outer one keeps, in the frame the outer one is in.
 *
 * @example scopedRecipe({ by: 'testId', value: 'tasks' }, { by: 'role', role: 'listitem' }) // { by: 'role', role: 'listitem', within: [{ by: 'testId', value: 'tasks' }] }
 */
export function scopedRecipe(outer: LocatorRecipe, inner: LocatorRecipe): LocatorRecipe {
  const { within: _innerScope, dialect: _innerDialect, frame: _innerFrame, ...step } = inner
  return withStep(outer, step)
}

/**
 * A recipe with one more step after its own, in the same frame and by the same rules.
 *
 * @example withStep({ by: 'role', role: 'listitem' }, { by: 'filter', hasText: 'Milk' }) // { by: 'filter', hasText: 'Milk', within: [{ by: 'role', role: 'listitem' }] }
 */
export function withStep(recipe: LocatorRecipe, step: LocatorStep): LocatorRecipe {
  const dialect = recipe.dialect === undefined ? {} : { dialect: recipe.dialect }
  return { ...step, within: locatorSteps(recipe), ...dialect, ...(recipe.frame === undefined ? {} : { frame: recipe.frame }) }
}

/**
 * The recipe `first()`, `last()` or `nth(index)` makes: the same steps, keeping one match of the last. A locator that
 * has chosen one already chooses again from what it kept, as Playwright's does, so `first().nth(1)` keeps none.
 *
 * @example pickedRecipe({ by: 'role', role: 'listitem' }, 'nth(index)', 2) // { recipe: { by: 'role', role: 'listitem', pick: 2 } }
 * @example pickedRecipe({ by: 'role', role: 'listitem', pick: 'first' }, 'last()') // { recipe: { by: 'pick', pick: 'last', within: [{ by: 'role', role: 'listitem', pick: 'first' }] } }
 */
export function pickedRecipe(recipe: LocatorRecipe, call: 'first()' | 'last()' | 'nth(index)', index?: unknown): BuiltRecipe {
  const pick = call === 'first()' ? 'first' : call === 'last()' ? 'last' : readIndex(index)
  if (pick === undefined) return { problem: `nth() takes a whole number, counted from 0 and from the end when negative, received ${formatValue(index)}.` }
  if (recipe.pick === undefined) return { recipe: { ...recipe, pick } }
  return { recipe: withStep(recipe, { by: 'pick', pick }) }
}

/**
 * The filter step `filter(options)` makes, or `locator(selector, options)` after its selector: `has` and `hasNot` take
 * a locator, read by `held`, `hasText` and `hasNotText` text or a `RegExp`, and `filter()`'s `visible` true or false. A
 * string matches the whole text, case and all (R9); a `RegExp` loosens it. Options that ask nothing make no step, since
 * such a filter keeps every match.
 *
 * @example filterStep('filter', { hasText: 'Milk' }, held) // { step: { by: 'filter', hasText: 'Milk' } }
 * @example filterStep('filter', { visible: true }, held) // { step: { by: 'filter', visible: true } }
 */
export function filterStep(member: 'filter' | 'locator', options: unknown, held: ReadHeld): { readonly step: LocatorStep | undefined } | { readonly problem: string } {
  const read = readOptions(member, options, member === 'filter' ? filterKeys : locatorKeys)
  if ('problem' in read) return read
  const { given } = read
  const step: Extract<LocatorStep, { by: 'filter' }> = { by: 'filter' }
  for (const key of ['has', 'hasNot'] as const) {
    if (given[key] === undefined) continue
    const locator = held(given[key], key)
    if ('problem' in locator) return locator
    step[key] = locator.steps
  }
  for (const key of ['hasText', 'hasNotText'] as const) {
    const value = given[key]
    if (value === undefined) continue
    const text = readName(value)
    if (text === null) return { problem: `${member}() takes ${key} as a string or a RegExp, received ${formatValue(value)}.` }
    step[key] = text
  }
  const visible = given['visible']
  if (visible !== undefined) {
    if (typeof visible !== 'boolean') return { problem: `${member}() takes visible as true or false, received ${formatValue(visible)}.` }
    step.visible = visible
  }
  return { step: Object.keys(step).length > 1 ? step : undefined }
}

function finderCall(by: 'label' | 'text' | 'placeholder' | 'altText' | 'title'): string {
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

function readIndex(index: unknown): LocatorPick | undefined {
  return typeof index === 'number' && Number.isSafeInteger(index) ? index : undefined
}

function isAriaRole(value: unknown): value is AriaRole {
  return typeof value === 'string' && roles.has(value)
}

function isLevel(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

// Text with more than spaces, or a pattern; null for anything else.
function readText(text: unknown): TextMatch | null {
  if (text instanceof RegExp) return textPatternOf(text)
  return typeof text === 'string' && text.trim() !== '' ? text : null
}

function readName(name: unknown): TextMatch | null {
  if (name instanceof RegExp) return textPatternOf(name)
  return typeof name === 'string' ? name : null
}

type ReadOptions = { readonly given: Readonly<Record<string, unknown>> } | { readonly problem: string }

function readOptions(call: string, options: unknown, allowed: readonly string[]): ReadOptions {
  if (options === undefined) return { given: {} }
  const problem = { problem: `${call}() options take ${listed(allowed)}, received ${formatValue(options)}.` }
  if (typeof options !== 'object' || options === null || Array.isArray(options)) return problem
  if (Object.keys(options).some((key) => !allowed.includes(key))) return problem
  return { given: Object.fromEntries(Object.entries(options)) }
}

function listed(words: readonly string[]): string {
  return words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`
}

// `exact` reads the texts beside it that are strings, and is refused beside patterns alone.
function readExact(call: string, exact: unknown, texts: readonly (TextMatch | undefined)[]): Exactness | { readonly problem: string } {
  if (exact === undefined) return {}
  if (typeof exact !== 'boolean') return { problem: `${call}() takes exact as true or false, received ${formatValue(exact)}.` }
  const given = texts.filter((text) => text !== undefined)
  if (given.length > 0 && given.every((text) => typeof text !== 'string')) return { problem: `${call}() takes exact only with text. A RegExp says itself how it matches, so leave exact out.` }
  return { exact }
}
