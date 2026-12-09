import type { MadeUpDocument } from '../driver/contract.ts'
import type { SourceLocation } from '../protocol/failures.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import type { HollowCheck } from '../protocol/warnings.ts'
import { isDeepStrictEqual } from 'node:util'
import { describeLocator } from '../protocol/locator.ts'

/**
 * A check of the page the runner judged and that passed: its app, its locator, when it has one, its line, whether its
 * look found no element while no look before it had found one, and the test's route that answered the page it read,
 * when one did.
 */
export type PassedPageCheck = {
  readonly app: string
  readonly locator?: LocatorRecipe | undefined
  readonly label?: string | undefined
  readonly location?: SourceLocation | undefined
  readonly neverMatched: boolean
  readonly madeUpBy?: MadeUpDocument | undefined
}

/**
 * Every locator an attempt found an element for, in a look it served or in an action that went, by app. A check that
 * passed on no element proves nothing about the app when its locator matched nothing in the whole attempt, as a misspelt
 * test id never does, and proves something when what it looked for was there at some moment, as a banner a click took
 * away was. An element found for a locator inside another was found for that one too, so a click on a button inside a
 * dialog says the dialog was there.
 */
export class MatchedLocators {
  readonly #found: { readonly app: string; readonly locator: LocatorRecipe }[] = []

  add(app: string, locator: LocatorRecipe): void {
    this.#found.push({ app, locator })
  }

  /** Whether the attempt found an element for `locator` on `app`, itself or through a locator inside it. */
  has(app: string, locator: LocatorRecipe): boolean {
    return this.#found.some((found) => found.app === app && holds(found.locator, locator))
  }

  /**
   * The checks among `passed` that proved nothing about the app, each once: one that read a page a route of the test
   * answered, one that passed on no element for a locator the whole attempt found nothing for, or one that did both.
   */
  hollow(passed: readonly PassedPageCheck[]): HollowCheck[] {
    return passed.flatMap((check): HollowCheck[] => {
      const where = check.location === undefined ? {} : { location: check.location }
      const unmatched = !check.neverMatched
        ? undefined
        : check.locator !== undefined
          ? (this.has(check.app, check.locator) ? undefined : describeLocator(check.locator))
          : (check.label ?? 'check')
      if (check.madeUpBy !== undefined) return [{ route: check.madeUpBy.route, address: check.madeUpBy.address, ...(unmatched === undefined ? {} : { neverMatched: unmatched }), ...where }]
      return unmatched === undefined ? [] : [{ neverMatched: unmatched, ...where }]
    })
  }
}

// Whether an element found for `found` was found for `wanted` too: the same frames and the same rules of finding, and
// `wanted`'s steps the first of `found`'s, a step that picks no match standing for the same step with a pick. Every
// later step narrows what the steps before it found, but `or()` adds to it, so an element found through `or()` says
// nothing of the steps before it.
function holds(found: LocatorRecipe, wanted: LocatorRecipe): boolean {
  if (!isDeepStrictEqual(found.frame, wanted.frame) || found.dialect !== wanted.dialect) return false
  const foundSteps = stepsOf(found)
  const wantedSteps = stepsOf(wanted)
  if (wantedSteps.length > foundSteps.length || foundSteps.slice(wantedSteps.length).some(isOrStep)) return false
  return wantedSteps.every((step, index) => covers(foundSteps[index], step))
}

function isOrStep(step: object): boolean {
  return 'by' in step && step.by === 'or'
}

// A recipe's steps, outermost first, its own last, each compared as it is written.
function stepsOf(recipe: LocatorRecipe): readonly object[] {
  const { within, dialect: _dialect, frame: _frame, ...own } = recipe
  return [...(within ?? []), own]
}

function covers(found: object | undefined, wanted: object): boolean {
  if (found === undefined) return false
  if (isDeepStrictEqual(found, wanted)) return true
  if ('pick' in wanted) return false
  return isDeepStrictEqual(Object.fromEntries(Object.entries(found).filter(([key]) => key !== 'pick')), wanted)
}
