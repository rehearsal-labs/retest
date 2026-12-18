# Verification rules

Retest checks passing tests for common problems before it simulates failures. Each finding includes a reason you can also read through the [API](reference/verify.md).

## Ignored assertions

A test can pass after a failed assertion if it catches the error.

```ts
try {
  await expect(page.getByTestId('count')).toHaveText('1');
} catch {}
```

Let the assertion fail the test. Retest recognizes successful retries inside `expect.poll()` and `expect(...).toPass()`.

API reason `failed-check-ignored`.

## Missing checks

Clicking a button tells you that Playwright could click it. Add an assertion for the change the user expects.

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByTestId('count')).toHaveText('1');
```

Retest looks for checks in the test body after the action. Setup projects can prepare state without an assertion. Checks in fixtures and hooks belong to setup.

A successful selector wait can count as a check. A call like `isVisible()` only reads a value. If a read might feed a separate assertion, Retest may try skipping the preceding action. Without enough evidence, the result is **Incomplete**.

After a redirect, assert something specific about the destination. A missing element alone can also mean that the session expired.

API reason `no-check`.

## Checks that pass too early

A cart can still show zero items while the app saves the first item. A check for zero can pass before the response arrives.

If a save is pending when the last page assertion passes, Retest can repeat that assertion before the browser context closes. It waits up to five seconds for the response. If the assertion no longer holds, check the expected final state.

API reason `checked-too-early`.

## Responses supplied by the test

A route can return a successful response without saving anything. It can also forward a real response from `route.fetch()`. When the test supplies a same-host save response, Retest can’t tell which happened.

This finding alone gives **Incomplete**. Check the route before changing the test. Requests to other hosts, such as payment providers, fall outside this rule.

API reason `faked-answer`.

## When the app stops responding

Retest also checks app availability, even for tests that fail. If a page request fails and the app host refuses a connection, Retest reports **Incomplete**. Check that the app stays available across runs.

API reason `app-stopped`.

[See how Retest simulates failures](breaks.md).
