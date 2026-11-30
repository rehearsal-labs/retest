import type { AriaRole } from '../../protocol/aria-role.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { LocatorPick, LocatorRecipe } from '../../protocol/locator.ts'
import type { Locator, Page } from './library.ts'
import { locatorProblem, locatorSteps } from '../../protocol/locator.ts'
import { pinnedTo } from './finders-identity.ts'
import { frameScope, stepFinder } from './finders.ts'

// The one entry point every lane uses to turn a locator recipe into Playwright locators. It checks the recipe as the
// parent does, finds the frame the recipe names, and builds one step after another, each inside the elements the step
// before it kept. How a single step becomes a Playwright finder, and how frames are found, is the finders lane's, in
// finders.ts; this file only composes them, and only the foundation changes it. The building is written over any
// locator type with Playwright's finders, so a test can follow it with no browser.

/** Where a step looks, written as the finders Playwright's page, frames and locators share. */
export interface FinderScope<L> {
  getByRole(role: AriaRole, options?: { name?: string | RegExp; exact?: boolean }): L
  getByTestId(testId: string): L
  getByText(text: string | RegExp, options?: { exact?: boolean }): L
  getByLabel(text: string | RegExp, options?: { exact?: boolean }): L
  getByPlaceholder(text: string | RegExp, options?: { exact?: boolean }): L
  locator(selector: string): L
}

/** What a step found: matches a pick can narrow, that the next step looks inside, and, for a frame's element, its frame. */
export interface Matches<L> extends FinderScope<L> {
  first(): L
  last(): L
  nth(index: number): L
  /** The frame the element holds, as a scope its own steps look in, as Playwright's `contentFrame()` gives it. */
  contentFrame(): FinderScope<L>
  /** The elements either matches, as Playwright's `or()`: one step that Playwright writes as two finders (finders.ts). */
  or(other: L): L
  /** The elements both match, as Playwright's `and()`. */
  and(other: L): L
}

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
  return { ok: true, ...buildSteps(framed.scope, recipe) }
}

/**
 * Builds each step of a recipe inside the one before it, starting in `scope`, with each step's pick.
 *
 * @example buildSteps(page, { by: 'text', text: 'Save', within: [{ by: 'testId', value: 'dialog' }] }).locator // page.getByTestId('dialog').getByText('Save', { exact: true })
 */
export function buildSteps<L extends Matches<L>>(scope: FinderScope<L>, recipe: LocatorRecipe): { readonly locator: L; readonly steps: readonly LocatedStep<L>[] } {
  const steps: LocatedStep<L>[] = []
  let within: FinderScope<L> = scope
  let last: L | undefined
  for (const step of locatorSteps(recipe)) {
    const matched = stepFinder(within, step, recipe.dialect)
    const kept = withPick(matched, step.pick)
    steps.push({ kept, matched, pick: step.pick })
    within = kept
    last = kept
  }
  if (last === undefined) throw new Error('A locator recipe has at least one step')
  return { locator: last, steps }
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
