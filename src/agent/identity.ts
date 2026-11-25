import type { ElementIdentity, OwnedPage } from '../driver/contract.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import { locatorSteps } from '../protocol/locator.ts'

export type { ElementIdentity, KeyedRead, KeyedReading } from '../driver/contract.ts'

// How an agent session tells one element from another. Text never does: two elements can show the same, and an app can
// put another element showing the same in an element's place between two calls. Only a driver sees nodes, so a session
// asks it through its keyed read and acts through its pinned dispatch, the contract's `ElementIdentity`, which every
// page of the Playwright driver offers.

/**
 * Whether a page's driver offers element identity, as every page of the Playwright driver does.
 *
 * @example hasElementIdentity(page) // true on a page of the Playwright driver
 */
export function hasElementIdentity(page: OwnedPage): page is OwnedPage & ElementIdentity {
  return 'readElements' in page && typeof page.readElements === 'function' && 'dispatchTo' in page && typeof page.dispatchTo === 'function'
}

/**
 * Whether a locator keeps a match by its place at any step (`first()`, `last()`, `nth()`), so that another element can
 * take that place.
 *
 * @example keepsPlace({ by: 'role', role: 'button', pick: 1 }) // true
 */
export function keepsPlace(locator: LocatorRecipe): boolean {
  return locatorSteps(locator).some((step) => step.pick !== undefined)
}

