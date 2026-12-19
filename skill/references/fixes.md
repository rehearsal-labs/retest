# Investigate verification findings

Use the finding and simulation evidence to decide which assertion needs attention. The examples test a small shop: a click on "Add Desk lamp to cart" sends `POST /api/cart`, and when the app answers, the page shows the new count and total.

## Ignored assertion failure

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

## Missing assertion

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
```

End the test with a check of what the click changed:

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByTestId('count')).toHaveText('1');
```

A conditional check might never run. Retest can try skipping the last action before a read to see whether the test still passes.

```ts
if (await page.getByText('Order confirmed').isVisible()) {
  await expect(page.getByTestId('total')).toHaveText('$47');
}
```

Replace the read with a check, so the test fails when the page is wrong:

```ts
await expect(page.getByTestId('total')).toHaveText('$47');
```

## Premature assertion

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByTestId('count')).toHaveText('0');
```

The count is still 0 while the app saves. Assert the count the user expects after the response arrives.

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByTestId('count')).toHaveText('1');
```

## Intercepted response

```ts
await page.route('**/api/cart', (route) =>
  route.request().method() === 'POST' ? route.fulfill({ json: { count: 1, total: 47 } }) : route.continue(),
);
```

Check whether the route mocks a response or forwards one with `route.fetch()`. If the test is meant to exercise a real write, let that request reach the application in a safe test environment. Keep intentional mocks for unrelated services.

## Undetected request failure or skipped action

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByRole('heading', { name: 'Lamp shop' })).toBeVisible();
```

The heading is visible even when the cart stays empty. Keep that assertion and check the resulting count and total.

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByRole('heading', { name: 'Lamp shop' })).toBeVisible();
await expect(page.getByTestId('count')).toHaveText('1');
await expect(page.getByTestId('total')).toHaveText('$47');
```

A check that something is hidden passes every time when its locator is misspelt, such as `expect(page.getByTestId('cuont')).toBeHidden()`. Fix the locator, and check something the action makes appear.

In this shop the count stays at zero after a simulated HTTP 500 response or a skipped click. The count assertion detects both simulated failures. Retest reports **Verified**.

## Simulation not applied or inconclusive

Check whether the test took a different path during the comparison or simulation run. Look for data an earlier run left behind, such as an account with a fixed email address that already exists. Give each run its own data, such as a name with a random part, and run `npx retest verify` again.
