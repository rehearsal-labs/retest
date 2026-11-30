import type { Same } from './support/same.ts'
import { expect, test, type KeyArgument, type Keyboard, type Locator } from '@rehearsal-labs/retest'

// The keys press() takes. A key the types can read is judged here; one they cannot, such as a string, when the test runs.
declare const typed: string
declare const direction: 'ArrowUp' | 'ArrowDown'
declare const misspelt: 'ArrowUp' | 'ArrowDwn'
declare const digits: `${number}`

export const named: Same<KeyArgument<'Enter'>, 'Enter'> = true
export const unread: Same<KeyArgument<string>, string> = true

test('presses keys', async ({ page }) => {
  const search = page.getByLabel('Search')
  await search.press('Enter')
  await search.press('a')
  await search.press('A')
  await search.press('7')
  await search.press('é')
  await search.press('?')
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Control+a')
  await page.keyboard.press('Meta+Shift+Z')
  await page.keyboard.press('Control+Alt+Delete')
  await page.keyboard.press('ControlOrMeta+Enter')
  await page.keyboard.press('Shift+Control+z')
  await page.keyboard.press('Control++')
  await search.press('Alt+ArrowLeft')
  await page.keyboard.press('PageDown')
  await page.keyboard.press(typed)
  await page.keyboard.press(direction)
  await page.keyboard.press(digits)
  // Every key Playwright names, which only the Playwright driver presses (C-022), and a press held for a while.
  await search.press('F1')
  await search.press('KeyA')
  await search.press('Shift+a')
  await search.press('Control+NumpadEnter')
  await page.keyboard.press('Meta')
  await page.keyboard.press('Insert', { delay: 50 })
  await search.press('ArrowDown', { delay: 50, timeout: 2000 })
  await expect(search).toBeVisible()
})

// A helper takes a key the way press() does, and passes it on.
export async function pressTwice<const K extends string>(target: Keyboard | Locator, key: KeyArgument<K>): Promise<void> {
  await target.press(key)
  await target.press(key)
}

test('refuses keys it does not send', async ({ page }) => {
  const search = page.getByLabel('Search')
  await search.press('Entr') // type-error TS2345 RetestTypeError<"press() takes a named key such as Enter or ArrowDown, one character, or modifiers and a key, such as Control+A.">
  await page.keyboard.press('Ctrl+a') // type-error TS2345 RetestTypeError<"press() takes the modifiers Shift, Control, Alt, Meta or ControlOrMeta before a key.">
  await page.keyboard.press('Control+') // type-error TS2345 press() takes a named key such as Enter
  await page.keyboard.press('Control+Entr') // type-error TS2345 press() takes a named key such as Enter
  await search.press('F13') // type-error TS2345 press() takes a named key such as Enter
  await search.press('Enter', { delay: '50' }) // type-error TS2322 Type 'string' is not assignable to type 'number'
  await search.press('Enter', { noWaitAfter: true }) // type-error TS2322 noWaitAfter is left out: a navigation the action starts is the action's own.
  await search.press('enter') // type-error TS2345 press() takes a named key such as Enter
  await search.press('Alternate') // type-error TS2345 press() takes a named key such as Enter
  await search.press('ab') // type-error TS2345 press() takes a named key such as Enter
  await search.press('') // type-error TS2345 press() takes a named key such as Enter
  await search.press(' ') // type-error TS2345 press() takes a named key such as Enter
  await page.keyboard.press('\n') // type-error TS2345 press() takes a named key such as Enter
  await page.keyboard.press(misspelt) // type-error TS2345 press() takes a named key such as Enter
  await page.keyboard.press(13) // type-error TS2345 Argument of type 'number' is not assignable to parameter of type 'string'
  await page.keyboard.press() // type-error TS2554 Expected 1-2 arguments, but got 0.
  await pressTwice(page.keyboard, 'Entr') // type-error TS2345 press() takes a named key such as Enter
})
