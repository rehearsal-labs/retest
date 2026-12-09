import { expect, test } from '@rehearsal-labs/retest'

// `toMatchAriaSnapshot` on a page and on a locator: the tree or a baseline's name first, then the usual options. It
// has no `.not`, and a value has no tree. Each marked line fails the type check.
test('ARIA snapshot matcher', async ({ page }) => {
  await expect(page.getByRole('main')).toMatchAriaSnapshot(`
    - heading "Checkout" [level=2]
    - button /Pay/
  `)
  await expect(page).toMatchAriaSnapshot('checkout', { timeout: 2000 })
  await expect.soft(page.getByRole('main')).toMatchAriaSnapshot('- main')
  await expect(page).toMatchAriaSnapshot() // type-error TS2554 Expected 1-2 arguments, but got 0.
  await expect(page).toMatchAriaSnapshot({ name: 'checkout.aria.yml' }) // type-error TS2345 Argument of type '{ name: string; }' is not assignable to parameter of type 'string'
  await expect(page).not.toMatchAriaSnapshot('checkout') // type-error TS2349 RetestTypeError<"toMatchAriaSnapshot has no .not, since a tree that differs in any line would pass it. Write the tree you expect instead.">
  await expect(page.getByRole('main')).not.toMatchAriaSnapshot('- main') // type-error TS2349 RetestTypeError<"toMatchAriaSnapshot has no .not, since a tree that differs in any line would pass it. Write the tree you expect instead.">
  await expect('- main').toMatchAriaSnapshot('- main') // type-error TS2339 Property 'toMatchAriaSnapshot' does not exist on type
})
