# Fix a test that proves nothing

Each section shows a test that Retest flags, the line Retest prints, and the fixed test. The examples test a small shop: a click on "Add Desk lamp to cart" sends `POST /api/cart`, and when the app answers, the page shows the new count and total.

## The check at line N failed and the test still passed

```ts
try {
  await expect(page.getByTestId('total')).toHaveText('$53');
} catch {}
```

Remove the `try`, so a wrong total fails the test:

```ts
await expect(page.getByTestId('total')).toHaveText('$53');
```

If the check now fails, the page shows another total. Check the expected value against what the feature should do. Never change it to whatever the page shows.

## This test checks nothing

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
```

End the test with a check of what the click changed:

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByTestId('count')).toHaveText('1');
```

When the line goes on with "It read the page once and decided nothing with a check", the test reads the page and decides nothing:

```ts
if (await page.getByText('Order confirmed').isVisible()) {
  await expect(page.getByTestId('total')).toHaveText('$47');
}
```

Replace the read with a check, so the test fails when the page is wrong:

```ts
await expect(page.getByTestId('total')).toHaveText('$47');
```

## The check passed before the app answered

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByTestId('count')).toHaveText('0');
```

The count is still 0 while the app saves. Check what the answer changes, and Playwright waits for it:

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByTestId('count')).toHaveText('1');
```

## The locator matched nothing

```ts
await expect(page.getByTestId('cuont')).toBeHidden();
```

`toBeHidden()`, `not.toBeVisible()` and `not.toBeAttached()` pass when the locator finds nothing. Fix the locator, and check something the action makes appear:

```ts
await expect(page.getByTestId('count')).toHaveText('1');
```

## The test answered the save itself

```ts
await page.route('**/api/cart', (route) =>
  route.request().method() === 'POST' ? route.fulfill({ json: { count: 1, total: 47 } }) : route.continue(),
);
```

Remove the route, so the save reaches the app and the check tests what the app did. A route that answers a request to another host, such as a payment provider, is fine.

## The test still passed when a save answered 500, or an action was skipped

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByRole('heading', { name: 'Lamp shop' })).toBeVisible();
```

The heading is there whatever the app does. Check what the save and the click change:

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByTestId('count')).toHaveText('1');
await expect(page.getByTestId('total')).toHaveText('$47');
```

With the save answered with 500, the page cannot show a count of 1, and with the click skipped, the count stays 0. The test fails with both breaks and gets a real pass.

## A break never came up, or the test also failed without it

The test does something else from one run to the next. Look for data an earlier run left behind, such as an account with a fixed email address that already exists. Give each run its own data, such as a name with a random part, and run `npx retest verify` again.
