import type { Alert, NativeKeyboard, NativeLocatorStep, NativeStepPick, SwipeDirection } from 'retest'
import { expect, test } from 'retest'

// Native helper types imported from the package root, so type-checking fails if any export is dropped.
test('native helper types come from the package root', async ({ page }) => {
  const pick: NativeStepPick = 'last'
  const step: NativeLocatorStep = { by: 'role', role: 'button', name: 'Save', pick }
  const direction: SwipeDirection = 'up'
  const keyboard: NativeKeyboard<'ios-simulator'> = page.keyboard
  const alert: Alert = page.alert
  await page.locator(step).tap()
  await page.swipe(direction)
  await keyboard.wait()
  await alert.accept('Allow')
  expect(1).toBe(1)
})
