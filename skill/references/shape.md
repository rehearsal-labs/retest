# The shape of a test

A test is one file ending in `.retest.ts`. It does what a person would do, and ends with a check of
what that person should see. It imports what it uses from `retest`.

```ts
import { expect, secret, test } from 'retest'

test('pays for a cart', async ({ page }) => {
  await page.goto('/sign-in')
  await page.getByLabel('Email').fill('ada@shop.example')
  await page.getByLabel('Password').fill(secret('password'))
  await page.getByRole('button', { name: 'Sign in' }).click()
  await test.step('add a lamp to the cart', async () => {
    await page.goto('/products/lamp')
    await page.getByRole('button', { name: 'Add to cart' }).click()
    await expect(page.getByTestId('cart-count')).toHaveText('1')
  })
  await page.goto('/checkout')
  await page.getByLabel('Card number').fill('4242 4242 4242 4242')
  await page.getByRole('button', { name: 'Pay now' }).click()
  await expect(page.getByRole('heading', { name: /^Order #\d+$/ })).toBeVisible()
})
```

- `test(name, options?, fn)`. With one app in `retest.config.ts`, `fn` gets `page`.
  With `{ apps: ['owner', 'member'] }` it gets one page per app: `async ({ owner, member }) => …`.
- `goto('/checkout')` opens a path of the app's address. `test.step(name, fn)` names a group of lines.
- Finders: `getByRole(role, { name })`, `getByLabel`, `getByText`, `getByPlaceholder`, `getByTestId`, and `locator(css)` with CSS only.
- Actions: `click`, `fill`, `press`, `select`, `check`, `uncheck`, `hover`, `scroll`, `goBack`.
- Checks on a locator: `toBeVisible`, `toBeHidden`, `toHaveText`, `toContainText`, `toHaveValue`,
  `toHaveCount`, `toBeChecked`, `toBeEnabled`, `toBeDisabled`. On a page: `toHaveURL`, `toHaveTitle`,
  and `toHaveSent({ method: 'POST', url: '/api/cart', body: { id: 'lamp' }, status: 201 })` for a request it sent.
- `toMatchAriaSnapshot(tree | 'name')` compares the whole accessibility tree, on a page or a locator.
  A locator in a phone or Mac app takes it too. A person runs `retest run --update-snapshots` locally to write a named one, never an agent fixing a red test.
- On Android, finders search only the app's own elements. The status bar and the notification shade stay out.
- `secret('password')` names a secret the config defines. The test never holds its value.
- A wait wraps the action that causes it: `page.dialog(() => …)`, `page.popup`, `page.fileChooser`, `page.download`.
- `inbox(name)` reads an inbox the config declares, and hands on a code or link the test never holds:

```ts
const message = await inbox('shop').latest({ subject: 'Your sign-in code' })
await page.getByLabel('Code').fill(message.code)
await page.goto(message.link())
```

Await every action and every check. Text matches whole and with its case: `{ name: 'Pay' }` never
matches "Pay now". The rules every test follows: `retest guide rules`.
