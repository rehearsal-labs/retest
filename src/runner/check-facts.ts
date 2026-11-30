import type { OwnedPage } from '../browser/contract.ts'
import type { Failure } from '../protocol/failures.ts'
import type { CheckRecord } from '../protocol/locator-checks.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import { lookFactsFor } from '../protocol/locator-checks.ts'
import { describeLocator } from '../protocol/locator.ts'
import { NativePageAdapter } from './native-pool.ts'

// Lane D2 (C-049): a check such as `toBeFocused()` or `toHaveAttribute()` rests on a fact only the Playwright driver's
// look reads. Every other page refuses it by name before any look, so such a check never half works: Retest's own
// drivers, which are deleted at the end of step 2, and a native app, whose elements have no such state.

/**
 * The refusal of a check whose look needs a fact the page does not read, or undefined when the page reads it or the
 * check needs none.
 *
 * @example lookFactsRefusal({ matcher: 'toBeFocused' }, { by: 'testId', value: 'title' }, ownDriverPage)?.class // 'unsupported'
 */
export function lookFactsRefusal(check: CheckRecord, locator: LocatorRecipe | undefined, page: OwnedPage | undefined): Failure | undefined {
  if (lookFactsFor(check) === undefined || page === undefined || page.readsLookFacts === true) return undefined
  const call = `expect(${locator === undefined ? 'page' : describeLocator(locator)}).${check.matcher}()`
  if (page instanceof NativePageAdapter) {
    return { class: 'unsupported', message: `${call} reads a state of a web page's element, and a native app's elements have none Retest reads.`, details: { capability: 'lookFacts', target: 'native' } }
  }
  return {
    class: 'unsupported',
    message: `${call} runs on the Playwright driver, and this page runs on Retest's own driver. Run the test with RETEST_DRIVER=playwright.`,
    details: { capability: 'lookFacts', driver: 'retest' },
  }
}
