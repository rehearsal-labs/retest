import { expect, test } from 'retest'

// A native app's locator takes `toMatchAriaSnapshot` as a web page's does, and refuses its `.not` alike.
test('ARIA snapshots on native apps', { apps: ['iphone', 'mac'] }, async ({ iphone, mac }) => {
  await expect(iphone.getByRole('list')).toMatchAriaSnapshot('sign-in')
  await expect(mac.getByTestId('task-title')).toMatchAriaSnapshot(`
    - textbox: Buy milk
  `, { timeout: 2000 })
  await expect(iphone.getByRole('list')).not.toMatchAriaSnapshot('sign-in') // type-error TS2349 RetestTypeError<"toMatchAriaSnapshot has no .not, since a tree that differs in any line would pass it. Write the tree you expect instead.">
})
