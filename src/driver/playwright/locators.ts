import type { AriaRole } from '../../protocol/aria-role.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { LocatorDialect, LocatorPick, LocatorRecipe, LocatorStep, TextMatch } from '../../protocol/locator.ts'
import type { Locator, Page } from './library.ts'
import { locatorProblem, locatorSteps } from '../../protocol/locator.ts'
import { lookEngineName } from './finders-engine.ts'
import { pinnedTo } from './finders-identity.ts'
import { frameScope, stepIn } from './finders.ts'
import { checkJoined } from './joined-selector.ts'

// The one entry point every lane uses to turn a locator recipe into Playwright locators. It checks the recipe as the
// parent does, finds the frame the recipe names, and builds one step after another, each inside the elements the step
// before it kept. How a single step becomes a Playwright finder, and how frames are found, is the finders lane's, in
// finders.ts; this file only composes them, and only the foundation changes it. The building is written over any
// locator type with Playwright's finders, so a test can follow it with no browser.

/** The options Playwright's `getByRole` takes. */
export type RoleFinderOptions = {
  name?: string | RegExp
  description?: string | RegExp
  exact?: boolean
  checked?: boolean
  disabled?: boolean
  expanded?: boolean
  includeHidden?: boolean
  level?: number
  pressed?: boolean
  selected?: boolean
}

/** What Playwright's `filter()` keeps of a locator's matches, as a step's filter asks it. */
export type FilterOptions<L> = { has?: L; hasNot?: L; hasText?: string | RegExp; hasNotText?: string | RegExp }

/** Where a step looks, written as the finders Playwright's page, frames and locators share. */
export interface FinderScope<L> {
  getByRole(role: AriaRole, options?: RoleFinderOptions): L
  getByTestId(testId: string | RegExp): L
  getByText(text: string | RegExp, options?: { exact?: boolean }): L
  getByLabel(text: string | RegExp, options?: { exact?: boolean }): L
  getByPlaceholder(text: string | RegExp, options?: { exact?: boolean }): L
  getByAltText(text: string | RegExp, options?: { exact?: boolean }): L
  getByTitle(text: string | RegExp, options?: { exact?: boolean }): L
  locator(selector: string): L
}

/** What a step found: matches a pick can narrow, that the next step looks inside, and, for a frame's element, its frame. */
export interface Matches<L> extends FinderScope<L> {
  first(): L
  last(): L
  nth(index: number): L
  /** The matches a filter keeps, as Playwright's `filter()` keeps them. */
  filter(options: FilterOptions<L>): L
  /** The matches `locator` finds too, as Playwright's `and()` keeps them. */
  and(locator: L): L
  /** These matches and those `locator` finds, as Playwright's `or()` gives them. */
  or(locator: L): L
  /** The frame the element holds, as a scope its own steps look in, as Playwright's `contentFrame()` gives it. */
  contentFrame(): FinderScope<L>
}

/**
 * What every step of a recipe is built with: the rules it finds by, and where the locators a step holds start, which is
 * the page itself, since Playwright reads them from each match or from the document the recipe finds in, never through
 * the frames on the recipe's path.
 */
export type StepContext<L> = { readonly dialect: LocatorDialect | undefined; readonly root: FinderScope<L> }

/**
 * One step of a located recipe: what it keeps after its pick, and what it matched before the pick, which an empty look
 * reads to say which step kept nothing.
 */
export type LocatedStep<L = Locator> = { readonly kept: L; readonly matched: L; readonly pick: LocatorPick | undefined }

/** A recipe as locators of one type: the whole recipe's locator, and each of its steps in order; or why there is none. */
export type LocatedIn<L> = { readonly ok: true; readonly locator: L; readonly steps: readonly LocatedStep<L>[] } | { readonly ok: false; readonly failure: Failure }

/** A recipe as Playwright locators. */
export type Located = LocatedIn<Locator>

/**
 * Builds the Playwright locator a recipe names on `page`, or the failure that refuses the recipe: a recipe the parent
 * refuses as `usage`, or a part the finders lane has not built yet, by name.
 *
 * @example locate(page, { by: 'role', role: 'button', name: 'Save' }) // { ok: true, locator: page.getByRole('button', { name: 'Save', exact: true }), steps }
 */
export function locate(page: Page, recipe: LocatorRecipe): Located {
  return pinnedTo(locateIn(page, recipe), recipe)
}

/**
 * `locate`, written over any locator type with Playwright's finders, starting in `scope`.
 *
 * @example locateIn(page, { by: 'css', selector: '//button' }) // { ok: false, failure: { class: 'usage', … } }
 */
export function locateIn<L extends Matches<L>>(scope: FinderScope<L>, recipe: LocatorRecipe): LocatedIn<L> {
  const problem = locatorProblem(recipe)
  if (problem !== undefined) return { ok: false, failure: problem }
  const framed = frameScope(scope, recipe)
  if (!framed.ok) return framed
  return { ok: true, ...buildSteps(framed.scope, recipe, scope) }
}

/**
 * Builds each step of a recipe after the one before it, starting in `scope`, with each step's pick. `root` is the page
 * the locators a step holds start in, `scope` itself when it is the page.
 *
 * @example buildSteps(page, { by: 'text', text: 'Save', within: [{ by: 'testId', value: 'dialog' }] }).locator // page.getByTestId('dialog').getByText('Save', { exact: true })
 */
export function buildSteps<L extends Matches<L>>(scope: FinderScope<L>, recipe: LocatorRecipe, root: FinderScope<L> = scope): { readonly locator: L; readonly steps: readonly LocatedStep<L>[] } {
  return buildStepList(scope, locatorSteps(recipe), { dialect: recipe.dialect, root })
}

/**
 * Builds steps one after another, starting in `scope`: a finder inside what the step before kept, any other step on
 * those matches themselves (`stepIn`), each with its pick.
 *
 * @example buildStepList(page, [{ by: 'role', role: 'listitem' }, { by: 'pick', pick: 1 }], { dialect: undefined, root: page }).locator // page.getByRole('listitem').nth(1)
 */
export function buildStepList<L extends Matches<L>>(scope: FinderScope<L>, list: readonly LocatorStep[], context: StepContext<L>): { readonly locator: L; readonly steps: readonly LocatedStep<L>[] } {
  const steps: LocatedStep<L>[] = []
  let within: FinderScope<L> = scope
  let last: L | undefined
  for (const step of list) {
    const matched = stepIn(within, last, step, context)
    const kept = withPick(matched, step.pick)
    // What Playwright will read of the selector is what Retest joined (third review, finding 2): a finder after the scope
    // it looks in, any other step after the matches it works on, each with its pick.
    checkJoined(isFinder(step) ? within : last, kept, [...stepEngines(step, context.dialect), ...(step.pick === undefined ? [] : ['nth'])])
    steps.push({ kept, matched, pick: step.pick })
    within = kept
    last = kept
  }
  if (last === undefined) throw new Error('A locator recipe has at least one step')
  return { locator: last, steps }
}

function isFinder(step: LocatorStep): boolean {
  return step.by !== 'pick' && step.by !== 'filter' && step.by !== 'and' && step.by !== 'or'
}

/**
 * The engines of the parts a step joins to the selector before it, before its pick, in the order Playwright's client
 * joins them: one for a finder, two for a label Retest also finds a control inside of, none for a pick step, whose one
 * part is its pick, and for a filter one for each of `hasText`, `hasNotText`, `has` and `hasNot` it holds, in that
 * order, then Retest's own look engine for `visible`. Playwright joins no part for an empty text, which only
 * Playwright's dialect hands it as it is; Retest's own makes a pattern of it.
 *
 * @example stepEngines({ by: 'filter', hasText: 'Milk', visible: true }, undefined) // ['internal:has-text', 'retest-look-…']
 */
export function stepEngines(step: LocatorStep, dialect: LocatorDialect | undefined): string[] {
  switch (step.by) {
    case 'testId':
      return ['internal:testid']
    case 'role':
      return ['internal:role']
    case 'label':
      // Under Retest's rules a label matched whole or by a pattern also finds a control inside its own label, joined as
      // an `or` after Playwright's own finder (`byLabel` in finders.ts).
      return dialect === 'playwright' || (typeof step.text === 'string' && step.exact === false) ? ['internal:label'] : ['internal:label', 'internal:or']
    case 'text':
      return ['internal:text']
    case 'placeholder':
    case 'altText':
    case 'title':
      return ['internal:attr']
    case 'css':
      return ['css']
    case 'xpath':
      return ['xpath']
    case 'pick':
      return []
    case 'and':
      return ['internal:and']
    case 'or':
      return ['internal:or']
    case 'filter':
      return [
        ...(joinsText(step.hasText, dialect) ? ['internal:has-text'] : []),
        ...(joinsText(step.hasNotText, dialect) ? ['internal:has-not-text'] : []),
        ...(step.has === undefined ? [] : ['internal:has']),
        ...(step.hasNot === undefined ? [] : ['internal:has-not']),
        ...(step.visible === undefined ? [] : [lookEngineName]),
      ]
  }
}

function joinsText(text: TextMatch | undefined, dialect: LocatorDialect | undefined): boolean {
  return text !== undefined && !(dialect === 'playwright' && text === '')
}

/**
 * A step's pick on its matches: the first, the last, or the one at an index from 0, counted from the end when negative,
 * as Playwright's `nth` counts it.
 *
 * @example withPick(locator, -2) // locator.nth(-2)
 */
export function withPick<L extends Matches<L>>(matches: L, pick: LocatorPick | undefined): L {
  if (pick === undefined) return matches
  if (pick === 'first') return matches.first()
  if (pick === 'last') return matches.last()
  return matches.nth(pick)
}
