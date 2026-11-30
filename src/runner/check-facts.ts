import type { DriverDeclaration } from '../driver/capabilities.ts'
import type { Failure } from '../protocol/failures.ts'
import type { CheckRecord } from '../protocol/locator-checks.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import { misaligned } from '../protocol/layout-checks.ts'
import { lookFactsFor } from '../protocol/locator-checks.ts'
import { describeLocator } from '../protocol/locator.ts'

// Lane D2 (C-049): a check such as `toBeFocused()`, `toHaveAttribute()` or `toBeLoaded()` rests on a fact only the
// Playwright driver's look reads, and `toBeMisaligned()` on a layout look of every match, which only it measures. Every other page refuses it by name before any look, so such a check never half works: Retest's own
// drivers, which are deleted at the end of step 2, and a native app, whose elements have no such state. A look is what
// every driver must do (SURFACE part 5), so the list of capabilities has no name for these facts, and this refusal is
// not the one error of a capability a driver did not declare.

/**
 * The refusal of a check whose look needs a fact the page's driver does not read, or undefined when it reads it or the
 * check needs none.
 *
 * @example lookFactsRefusal({ matcher: 'toBeFocused' }, { by: 'testId', value: 'title' }, retestChromiumCapabilities)?.class // 'unsupported'
 */
export function lookFactsRefusal(check: CheckRecord, locator: LocatorRecipe | undefined, driver: Pick<DriverDeclaration, 'driver' | 'who'> | undefined): Failure | undefined {
  const needs = lookFactsFor(check) !== undefined || check.matcher === misaligned
  if (!needs || driver === undefined || driver.driver === 'playwright') return undefined
  const call = `expect(${locator === undefined ? 'page' : describeLocator(locator)}).${check.matcher}()`
  if (driver.driver !== 'retest') {
    return { class: 'unsupported', message: `${call} reads a state of a web page's element, and ${driver.who} reads no such state of a native app's elements.`, details: { matcher: check.matcher, target: 'native' } }
  }
  return {
    class: 'unsupported',
    message: `${call} runs on the Playwright driver, and this page runs on Retest's own driver. Run the test with RETEST_DRIVER=playwright.`,
    details: { matcher: check.matcher, driver: 'retest' },
  }
}
