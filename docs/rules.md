# The rules

Retest judges every test that passed its first run with five fixed rules. A test that breaks a rule proves nothing, and the report prints one line for each rule it breaks.

The rules are checked in the order of this page, and every rule that applies is reported. A test that keeps to all five goes on to [the breaks](breaks.md). A sixth check, whether the app stopped answering, applies to every test and is at the end of this page.

The rules count two kinds of checks. A page check is an `expect()` on a locator or a page, such as `toHaveText()`, and the browser decides it. A value check is an `expect()` on a plain value, such as `expect(total).toBe(47)`, and the test's own process decides it.

The examples test a small lamp shop, with `baseURL` set to the shop in the Playwright config. Each lamp has an "Add to cart" button. A click sends `POST /api/cart`, and when the shop answers, the page shows the new count and total. The shop answers a save after 600 milliseconds, and it gets the total wrong when the cart holds two different items.

## A check failed and the test still passed

This test wraps its check in `try`, so a failed check does not fail the test:

```ts
import { expect, test } from '@playwright/test';

test('adds a desk lamp and a bulb', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await page.getByRole('button', { name: 'Add Bulb to cart' }).click();
  try {
    await expect(page.getByTestId('total')).toHaveText('$53');
  } catch {}
});
```

Retest sees the check fail in the browser while Playwright reports a pass, and prints:

```text
The check at line 8 failed and the test still passed.
```

The same happens with `.catch()` on a check, and with a value check such as `expect(total).toBe(53)` inside `try`. A check inside `expect(...).toPass()` or `expect.poll()` is different: when it fails at first and the outer check passes in the end, the failed tries do not count.

To fix the test, remove the `try` and let the check fail the test. In the shop, the test then fails because the shop shows the wrong total. That failure is the test doing its job.

In the result of [`verify()`](reference/verify.md), the reason is `failed-check-ignored`.

## The test checks nothing

This test clicks and ends without a check:

```ts
import { test } from '@playwright/test';

test('adds a desk lamp', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
});
```

Retest prints:

```text
This test checks nothing.
```

A test can also read the page without checking it. Here the check sits behind an `if` that is never true, so no check runs:

```ts
import { expect, test } from '@playwright/test';

test('shows the total of an order', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  if (await page.getByText('Order confirmed').isVisible()) {
    await expect(page.getByTestId('total')).toHaveText('$47');
  }
});
```

Retest counts the reads, such as `isVisible()`, `textContent()` and `count()`, and prints:

```text
This test checks nothing. It read the page once and decided nothing with a check.
```

To fix the test, end it with a check of what the action changed, without an `if` around it:

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByTestId('count')).toHaveText('1');
```

In the result of `verify()`, the reason is `no-check`.

## A check passed before the app answered

This test checks the count right after the click:

```ts
import { expect, test } from '@playwright/test';

test('shows the count after adding a lamp', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await expect(page.getByTestId('count')).toHaveText('0');
});
```

The count is still 0 while the shop saves, so the check passes before the shop has answered. Retest never holds the test while it runs. When the last page check that passed did so while a save of the test was still open, Retest waits up to five seconds for the answer when the test ends, before its browser context closes, and asks that check again. Here the count is 1 after the answer, so Retest prints:

```text
The check at line 6 passed before the app answered POST /api/cart. After the answer the check no longer holds.
```

A save is a request to the host the page came from, with a method other than GET, HEAD or OPTIONS. This rule looks only at the last page check that passed.

To fix the test, check what the answer changes. Playwright's `toHaveText()` waits until the count shows it:

```ts
await expect(page.getByTestId('count')).toHaveText('1');
```

In the result of `verify()`, the reason is `checked-too-early`.

## A locator matched nothing

This test checks that an element is hidden, but its test id is misspelt:

```ts
import { expect, test } from '@playwright/test';

test('adds a desk lamp', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await expect(page.getByTestId('cuont')).toBeHidden();
});
```

`toBeHidden()`, `not.toBeVisible()` and `not.toBeAttached()` pass when the locator finds nothing, so a locator that matches nothing passes them every time. When such a check passes on a locator the test never acted on, Retest counts the matches itself. It prints:

```text
The locator at line 6 matched nothing, and the test never used it for anything else.
```

The rule applies only when every page check that passed is such a check and no value check passed.

To fix the test, correct the locator and check something the action shows:

```ts
await expect(page.getByTestId('count')).toHaveText('1');
```

In the result of `verify()`, the reason is `matched-nothing`.

## The test answered a save itself

This test answers the shop's save with its own route, so the request never reaches the shop:

```ts
import { expect, test } from '@playwright/test';

test('adds a lamp', async ({ page }) => {
  await page.route('**/api/cart', (route) =>
    route.request().method() === 'POST' ? route.fulfill({ json: { count: 1, total: 47 } }) : route.continue(),
  );
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await expect(page.getByTestId('count')).toHaveText('1');
});
```

The page shows a count of 1, but only because the test said so. Retest prints:

```text
The test answered POST /api/cart itself, so the app never handled the save.
```

To fix the test, remove the route for the save so the request reaches the app. A route that answers a request to another host, such as a payment provider, does not break this rule.

In the result of `verify()`, the reason is `faked-answer`.

## The app stopped answering

Retest checks every test, passed or not, for an app that stopped answering. When a request to the host the page came from fails, Retest tries to open a connection to that host and port itself. When the host refuses that connection, the test is incomplete, and Retest prints:

```text
The app at 127.0.0.1:4411 stopped answering during the test.
```

A test that ran while the app was down cannot be judged, so this finding never makes a test prove nothing. Find out why the app stopped, and keep it running for every run. Retest runs the tests up to four times, and each run is a new `playwright test`, so a `webServer` in your Playwright config starts the app again for each run, unless it reuses a server that is already running.

In the result of `verify()`, the reason is `app-stopped`.
