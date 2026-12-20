# Understanding results

Playwright reports whether the test passed. Retest reports what the test detected. A test can pass in Playwright and still get **Needs attention**. Skipped tests and tests marked `test.fail()` that failed get no verdict.

## Reading the report

Retest prints one line per test, with what it found under each test that needs attention. This run has one test per verdict.

```sh
npx retest verify tests/cart.spec.ts --project=chromium
```

```text
Verified         tests/cart.spec.ts:3  adds a lamp to the cart (chromium)
No simulation    tests/cart.spec.ts:10  lists the floor lamp (chromium)
Needs attention  tests/cart.spec.ts:15  shows the shop after adding a lamp (chromium)
                 The test passed despite a simulated HTTP 500 response to the POST request.
                 The test passed even when Retest skipped the click on line 17.
Inconclusive     tests/cart.spec.ts:21  adds a lamp with a mocked cart (chromium)
                 A test route supplied the POST response. Retest cannot confirm whether the application handled the request.
Test failed      tests/cart.spec.ts:29  totals a lamp and a bulb (chromium)
                 Failure phase: test body. Test body executed: yes.

5 tests evaluated: 1 verified, 1 without simulations, 1 needs attention, 1 inconclusive, 1 test failed.

Next steps
  Inspect the Playwright failure at tests/cart.spec.ts:29.
  npx retest verify tests/cart.spec.ts:29 --project=chromium
  Open retest-report/index.html.
```

**Next steps** suggests a test to investigate and a command to run it again. Retest prioritizes **Test failed**, then **Needs attention**, then **Inconclusive**. Set `NO_COLOR` to turn off colors.

## Verdicts

### Verified

Retest applied at least one simulation. The test detected every simulated failure.

```ts
test('adds a lamp to the cart', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await expect(page.getByTestId('count')).toHaveText('1');
  await expect(page.getByTestId('total')).toHaveText('$47');
});
```

Retest simulated a failed request in one run and skipped the click in another. The count assertion failed both times. Retest reports **Detected** because the same assertion passed in both unchanged runs. The HTML report shows:

```text
The check on line 6 failed after Retest simulated an HTTP 500 response to the POST request.
The check on line 6 failed when Retest skipped the click on line 5.
```

**What to do.** Check which simulations the test detected. A **Verified** verdict covers those simulations only. This test still misses the pricing error in the two-item example below.

### No simulation

The test passed the verification rules, but Retest found no eligible failure to simulate.

```ts
test('lists the floor lamp', async ({ page }) => {
  await page.goto('/shop');
  await expect(page.getByRole('button', { name: 'Add Floor lamp to cart' })).toBeVisible();
});
```

This test only opens the page, and Retest never changes navigation, so it found no [step to change](how-it-works.md#simulated-failures).

**What to do.** Confirm the test covers the intended behavior. A page-load test may need no interaction. If you expect a change after a click, include the click and assert its result.

### Needs attention

Retest found an ineffective check or a simulated failure that the test missed.

```ts
test('shows the shop after adding a lamp', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await expect(page.getByRole('heading', { name: 'Lamp shop' })).toBeVisible();
});
```

The heading stays visible even when the cart doesn't change. [Getting started](getting-started.md#your-first-result) shows how to fix this assertion.

The [verification rules](how-it-works.md#verification-rules) can also give this verdict before Retest simulates anything, such as when a test has no assertion after its first action.

| Line in the report | What to do |
| --- | --- |
| `The assertion on line 8 failed, but the test passed.` | Check whether a `try` block or `.catch()` ignored the assertion error. Let the error fail the test. |
| `The assertion on line 6 passed before the POST response arrived and failed when Retest checked again.` | Assert the state the page reaches after the response. |

**What to do.** Inspect the reported step. Add or improve the assertion for the intended behavior. Don't delete or loosen it to get a better verdict.

### Inconclusive

Retest couldn't gather enough evidence to reach a reliable conclusion.

```ts
test('adds a lamp with a mocked cart', async ({ page }) => {
  await page.route('**/api/cart', (route) =>
    route.request().method() === 'POST' ? route.fulfill({ json: { count: 1, total: 47 } }) : route.continue());
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await expect(page.getByTestId('count')).toHaveText('1');
});
```

The route mocks the cart's POST response, so the write never reaches the app and Retest simulates no failure. Remove the route or limit it to other hosts, such as a payment provider.

Other lines with this verdict:

| Line in the report | What to do |
| --- | --- |
| `Retest detected no Playwright checks in the test body. It read the page once.` | Turn the read into a Playwright assertion. |
| `The page redirected. No check confirmed the destination.` | Assert something specific about the destination. |
| `The test did not pass the comparison run.` | Look for data left by an earlier run or a timing-dependent assertion. |
| `Retest could not confirm that it skipped the click on line 5.` | Check whether the test took another path. Give each run fresh data. |
| `Retest could not match this failure to a check that passed in both the initial and comparison runs.` | Check for timeouts, cleanup errors or an assertion that differed between runs. |

**What to do.** Fix the cause named under the test and run it again.

### Test failed

The test failed during its initial Playwright run.

```ts
test('totals a lamp and a bulb', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await expect(page.getByTestId('count')).toHaveText('1');
  await page.getByRole('button', { name: 'Add Bulb to cart' }).click();
  await expect(page.getByTestId('total')).toHaveText('$53');
});
```

Retest simulates failures only for tests that pass. The terminal and HTML report show whether setup, the test body or teardown failed and whether the body ran. Either answer can be unknown. A setup failure alone does not explain why a sign-in failed. For the original error, run the affected test directly in Playwright when safe.

A `test.fail()` test that passes also gets this verdict.

**What to do.** Investigate the initial Playwright failure before changing the test. Preserve correct assertions and fix the underlying issue.

## When more than one verdict applies

A test gets one verdict: the first of these that matches.

1. **Inconclusive** if the app stopped responding, even in a failed test.
2. **Test failed** if the test failed in Playwright.
3. **Needs attention** if a verification rule found an ignored, missing or early assertion. A missing check gives **Inconclusive** if the test also read the page and no other rule establishes **Needs attention**.
4. **Needs attention** if the test missed any simulated failure.
5. **Inconclusive** for uncertain evidence: a mocked response, page reads without an assertion, a redirect checked only by negative assertions, or a simulated failure with no clear result.
6. **Verified** if the test detected every planned simulation and at least one ran.
7. **No simulation** if Retest found nothing to simulate.

## The HTML report

Each CLI verification writes `retest-report/index.html` in the current folder, replacing the last one. It opens offline, lists failures first and shows each simulated failure's [outcome](how-it-works.md#outcomes): Detected, Missed, Not applied or Inconclusive. Retest redacts request paths and selectors in simulation details and omits runner errors. Test titles can still contain private data. [Continuous integration](continuous-integration.md#reports) shows how to upload it.

## Exit codes

The verdicts set the exit code. See [Exit codes](continuous-integration.md#exit-codes).

## When verification stops

If Retest can't finish, it prints the reason and next steps instead of verdicts, and exits with `2`. Here a filter matched no tests.

```sh
npx retest verify --grep "checkout"
```

```text
No tests were executed. Check your project and filters with npx playwright test --list.

Next steps
  Retry npx retest verify with your Playwright arguments.
  Open retest-report/index.html.
```

A run also stops on an error outside a test, a [skipped setup project](authentication.md#when-setup-fails), an invalid [`concurrency`](reference/configuration.md#concurrency), Ctrl-C, or a project without `@playwright/test` 1.66.0 or later. A difference in steps between runs does not by itself stop verification. If Retest cannot confirm a simulation, its outcome is **Not applied**.
