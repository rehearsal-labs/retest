import type { DriverDeclaration } from '../driver/capabilities.ts'
import type { Failure } from '../protocol/failures.ts'
import type { CheckRecord } from '../protocol/locator-checks.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import { misaligned } from '../protocol/layout-checks.ts'
import { lookFactsFor } from '../protocol/locator-checks.ts'
import { describeLocator } from '../protocol/locator.ts'

// A check such as `toBeFocused()`, `toHaveAttribute()` or `toBeLoaded()` rests on a fact only the
// Playwright driver's look reads, and `toBeMisaligned()` on a layout look of every match, which only it measures. A
// native app's page refuses it by name before any look, since its elements have no such state, so such a check never
// half works. The ARIA tree of `toMatchAriaSnapshot()` is the one such fact every driver reads: a native look builds it
// from its own tree. A look is what every driver must do, so the list of capabilities has no name for these facts, and
// this refusal is not the one error of a capability a driver did not declare.

/**
 * The refusal of a check whose look needs a fact the page's driver does not read, or undefined when it reads it or the
 * check needs none.
 *
 * @example lookFactsRefusal({ matcher: 'toBeFocused' }, { by: 'testId', value: 'title' }, nativeCapabilities('android', true))?.class // 'unsupported'
 */
export function lookFactsRefusal(check: CheckRecord, locator: LocatorRecipe | undefined, driver: Pick<DriverDeclaration, 'driver' | 'who'> | undefined): Failure | undefined {
  // A phone's or a Mac app's requests leave the app itself, where no driver of Retest's sees them.
  if (check.matcher === 'toHaveSent' && driver !== undefined && driver.driver !== 'playwright') {
    return { class: 'unsupported', message: `expect(${check.scope === 'context' ? 'page.context()' : 'page'}).toHaveSent() reads the requests a browser's page sent, and ${driver.who} cannot see a native app's requests.`, details: { matcher: check.matcher, target: 'native' } }
  }
  const needs = (lookFactsFor(check) !== undefined && check.matcher !== 'toMatchAriaSnapshot') || check.matcher === misaligned
  if (!needs || driver === undefined || driver.driver === 'playwright') return undefined
  const call = `expect(${locator === undefined ? 'page' : describeLocator(locator)}).${check.matcher}()`
  return { class: 'unsupported', message: `${call} reads a state of a web page's element, and ${driver.who} reads no such state of a native app's elements.`, details: { matcher: check.matcher, target: 'native' } }
}
