# The rules

Retest judges every test that passed its first run with four fixed rules. The report lists each finding. When Retest cannot tell whether a check or a save worked, it reports an incomplete result.

The rules are checked in the order of this page, and every rule that applies is reported. A test that keeps to all four goes on to [the breaks](breaks.md). A fifth check, whether the app stopped answering, applies to every test and is at the end of this page.

The rules count two kinds of checks. Page checks include browser assertions such as `toHaveText()` and successful selector waits. A value check is an `expect()` on a plain value, such as `expect(total).toBe(47)`, and the test's own process decides it.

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
Retest saw no Playwright check in the test body.
```

Retest counts Playwright `expect()` checks and successful selector waits in the test body. For example, `await page.waitForSelector('.warning')` checks that the warning appears. If a break causes a timeout, Retest cannot tell whether the wait was the test's assertion or a step preparing for another action. `await expect(page.locator('.warning')).toBeVisible()` gives Retest a specific assertion to match across runs.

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

Retest can see the read but cannot tell whether it feeds an assertion outside Playwright. It tries skipping the last action before the read. Here the test still passes, so Retest prints:

```text
The test still passed when the click at line 5 was skipped.
```

A check that comes before the test's first action says nothing about the action. When no check comes after it, Retest names the action:

```text
Retest saw no Playwright check after the click at line 6.
```

A test in a project that other projects name in `dependencies` or `teardown`, such as a sign-in that saves its session, may check nothing. When a setup project fails, Playwright does not run the tests that need it. Checks and actions in fixtures and hooks do not count here. If a required setup project skips every test and a dependent test passes, verification stops with exit 2.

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
The check at line 6 passed before the app answered POST. After the answer the check no longer holds.
```

A save is a request to the host the page came from, with a method other than GET, HEAD or OPTIONS. This rule looks only at the last page check that passed.

To fix the test, check what the answer changes. Playwright's `toHaveText()` waits until the count shows it:

```ts
await expect(page.getByTestId('count')).toHaveText('1');
```

In the result of `verify()`, the reason is `checked-too-early`.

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
A test route supplied the POST response. Retest cannot tell whether the app handled the save.
```

This finding alone gives an incomplete verdict. A route can also forward a real response from `route.fetch()`. Check how the route obtained the response before changing the test. A route that answers a request to another host, such as a payment provider, does not break this rule.

In the result of `verify()`, the reason is `faked-answer`.

## The app stopped answering

Retest checks every test, passed or not, for an app that stopped answering. When a request to the host the page came from fails, Retest tries to open a connection to that host and port itself. When the host refuses that connection, the test is incomplete, and Retest prints:

```text
The app at 127.0.0.1:4411 stopped answering during the test.
```

A test that ran while the app was down cannot be judged, so this finding never makes a test prove nothing. Find out why the app stopped, and keep it running for every run. Retest runs the tests several times, and each run is a new `playwright test`, so a `webServer` in your Playwright config starts the app again for each run, unless it reuses a server that is already running.

In the result of `verify()`, the reason is `app-stopped`.
