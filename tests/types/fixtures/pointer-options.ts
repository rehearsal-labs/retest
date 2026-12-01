import type { Same } from './support/same.ts'
import { test, type ClickOptions, type DblclickOptions, type ElementPoint, type Locator, type PointOptions, type PositionOptions } from '@rehearsal-labs/retest'

// The pointer options of phase D (lane D3): a click's button, modifiers, point, presses and delay, a double click, and a
// hover, a check or an uncheck at a point. force stays refused under R7, and trial, noWaitAfter, signal, steps and
// scroll are left out, each a type error that says what to do instead. What the types cannot see, such as a click count of 4, is
// refused when the test runs.
declare const point: ElementPoint

export const clickTakes: Same<Parameters<Locator['click']>[0], ClickOptions | undefined> = true
export const dblclickTakes: Same<Parameters<Locator['dblclick']>[0], DblclickOptions | undefined> = true
export const hoverTakes: Same<Parameters<Locator['hover']>[0], PointOptions | undefined> = true
export const checkTakes: Same<Parameters<Locator['check']>[0], PositionOptions | undefined> = true

test('clicks with options, twice, and at a point', async ({ page }) => {
  const row = page.getByRole('row', { name: 'Ada' })
  await row.click({ button: 'right' })
  await row.click({ button: 'middle', modifiers: ['Shift', 'ControlOrMeta'], position: { x: 4, y: 2.5 }, clickCount: 3, delay: 20, timeout: 2000 })
  await row.dblclick()
  await row.dblclick({ button: 'left', modifiers: ['Alt'], position: point, delay: 0 })
  await row.hover({ position: point, modifiers: ['Meta'] })
  await page.getByLabel('Remember me').check({ position: { x: 1, y: 1 } })
  await page.getByLabel('Remember me').uncheck({ position: point, timeout: 500 })
})

test('refuses what the pointer actions do not take', async ({ page }) => {
  const row = page.getByRole('row', { name: 'Ada' })
  await row.click({ button: 'back' }) // type-error TS2322 Type '"back"' is not assignable to type
  await row.click({ modifiers: ['Hyper'] }) // type-error TS2322 Type '"Hyper"' is not assignable to type
  await row.click({ position: { x: 1 } }) // type-error TS2741 Property 'y' is missing in type '{ x: number; }' but required in type 'ElementPoint'.
  await row.click({ force: true }) // type-error TS2322 force is refused: Retest acts only on an element a person could reach (R7 real-input).
  await row.click({ trial: true }) // type-error TS2322 trial is left out: Retest runs an action only for real.
  await row.click({ noWaitAfter: true }) // type-error TS2322 noWaitAfter is left out: a navigation the action starts is the action's own.
  await row.click({ signal: new AbortController().signal }) // type-error TS2741 signal is left out: an action ends when its time does.
  await row.click({ steps: 5 }) // type-error TS2322 steps is left out: Retest moves the mouse to the element's point in one move.
  await row.hover({ scroll: 'none' }) // type-error TS2322 scroll is left out: Retest scrolls the element into view when it is not.
  await row.dblclick({ clickCount: 2 }) // type-error TS2353 'clickCount' does not exist in type 'DblclickOptions'.
  await row.hover({ button: 'right' }) // type-error TS2353 'button' does not exist in type 'PointOptions'.
  await row.check({ modifiers: ['Shift'] }) // type-error TS2353 'modifiers' does not exist in type 'PositionOptions'.
  await page.dblclick() // type-error TS2339 Property 'dblclick' does not exist on type 'Page<false>'.
})
