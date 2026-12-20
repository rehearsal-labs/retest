# How it works

Retest runs your Playwright tests, checks every passing test against fixed rules, and simulates failures to find out whether each test detects them.

## The verification process

```steps
Run your tests
Check passing tests
Repeat without changes
Simulate failures
Report results
```

In the initial run, Playwright runs your selected tests without simulated failures. A passing test that meets every [verification rule](#verification-rules) is eligible for more runs when it performs an action or sends a write request before its last assertion. Retest runs it once more unchanged, the comparison run, and then once per simulated failure. Other tests get their verdict from the initial run. Fixed rules decide every verdict, with no AI model involved.

> [!NOTE]
> A test that reads the page after an action but makes no Playwright assertion is also eligible, as [Missing assertions](#missing-assertions) explains.

### Following one test

This test adds a lamp to a shop's cart. The click sends a `POST` request, and the page updates the count and total once the app responds.

```ts
import { test, expect } from '@playwright/test';

test('adds a lamp to the cart', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await expect(page.getByTestId('count')).toHaveText('1');
  await expect(page.getByTestId('total')).toHaveText('$47');
});
```

After Playwright's own output, `npx retest verify tests/cart.spec.ts` prints:

```text
Running comparison…
Simulating a failed request…
Simulating a skipped action…
Verified         tests/cart.spec.ts:3  adds a lamp to the cart (chromium)

1 test evaluated: 1 verified.
```

The test met every rule, so Retest ran it three more times. Both simulated failures made the count assertion on line 6 fail, so the test gets a **Verified** verdict.

## Verification rules

An ignored assertion failure, a premature assertion or a missing check can lead to **Needs attention**. An intercepted response on its own, or an app that stops responding, gives **Inconclusive** instead. [Understanding results](understanding-results.md) lists the line Retest prints for each rule.

### Missing assertions

A successful click only shows that Playwright could click the button. Retest reports a test with no Playwright assertion in its body, or with every assertion before its first action. Assert the change the user expects, such as the new item count.

> [!NOTE]
> A page read such as `isVisible()` isn't an assertion, because Retest can't tell what the test does with the value. If a test reads the page but makes no Playwright assertion, Retest only skips the last action before the last read. If Retest confirms the skipped action and the test still passes, it reports **Needs attention**. Without conclusive evidence it reports **Inconclusive**.
>
> Setup and teardown projects need no assertion. A redirected test whose assertions are all negative, such as `toBeHidden()`, gets **Inconclusive**.

### Ignored assertion failures

A test can pass after a failed assertion if it catches the error:

```ts
try {
  await expect(page.getByTestId('total')).toHaveText('$47');
} catch {}
```

Retest reports:

```text
The assertion on line 7 failed, but the test passed.
```

Let the assertion fail the test. A failed attempt inside `expect.poll()` or `expect(...).toPass()` doesn't count when the assertion passes in the end.

### Premature assertions

The cart shows zero items until the app responds, so this assertion passes too early:

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByTestId('count')).toHaveText('0');
```

If a write request is still pending when the last page assertion passes, Retest waits up to five seconds for the response when the test closes its browser context, then repeats that assertion. By then the count is `1`:

```text
The assertion on line 6 passed before the POST response arrived and failed when Retest checked again.
```

Assert the state the page ends in.

### Intercepted responses

When a test route answers a write request to your app with `route.fulfill()`, the app never handles it. A route that forwards the real response with `route.fetch()` looks the same to Retest. Mocked responses from other hosts, such as a payment provider, don't count.

### Application unavailable

When a request to the app fails and its host refuses connections, Retest reports **Inconclusive** with the finding **Application unavailable**, even if Playwright reported a failure.

The [TypeScript API](reference/javascript-api.md) identifies these findings with `missing-assertion`, `ignored-assertion-failure`, `premature-assertion`, `intercepted-response` and `application-unavailable`.

## Simulated failures

Retest simulates individual failures to determine whether your tests detect them. It makes one change per simulation run.

- **Failed request.** Retest can simulate failed writes to the application's host, including `POST`, `PUT`, `PATCH` and `DELETE` requests. The browser receives an HTTP 500 response, and the request never reaches your server.
- **Skipped action.** Retest skips an action such as a click, a fill or a key press. Playwright continues as if the action succeeded.

In the example, the HTML report shows:

```text
The check on line 6 failed after Retest simulated an HTTP 500 response to the POST request.
The check on line 6 failed when Retest skipped the click on line 5.
```

### Outcomes

| Outcome | API value | What happened |
| --- | --- | --- |
| Detected | `detected` | An assertion failed that passed in both unchanged runs. |
| Missed | `missed` | The test still passed. |
| Not applied | `not-applied` | The test didn't run, never reached the step, or Retest couldn't confirm the change. |
| Inconclusive | `inconclusive` | The comparison run failed, the app stopped responding, or Retest couldn't link the failure to an assertion. |

A test that misses any simulated failure gets **Needs attention**. A test that detects every planned simulation gets **Verified**. If Retest cannot reach either conclusion, it reports **Inconclusive**. A passing test with no findings and no eligible simulations gets **No simulation**.

> [!NOTE]
> Retest matches the failed assertion to the unchanged runs by location and matcher, and a page assertion also by locator and negation. The test must fail with a single error. A pass after the app accepted a retry of the failed request is inconclusive.

### Which steps Retest changes

Retest selects at most one write request and one action per test, each in a separate simulation run. It considers steps in the test body up to the end of the last successful check. If Retest observes a page read but no Playwright check, it can still skip the last eligible action before that read. It won't simulate a failed request in that case.

- **The request** is the last write request to the app: any method other than `GET`, `HEAD` or `OPTIONS`, sent to the page's host name on any port, and not answered by a test route. Retest answers it only after your routes let it through.
- **The action** is the last call to `click()`, `dblclick()`, `tap()`, `fill()`, `clear()`, `press()`, `pressSequentially()`, `check()`, `uncheck()`, `setChecked()`, `selectOption()`, `keyboard.press()`, `keyboard.type()` or `keyboard.insertText()`.

In later runs, a path segment that changes between the initial run and the comparison run, such as a new ID, still matches. A later run that never reaches the step, often because an earlier run changed the data, gives Not applied. Give each run fresh data and keep the app's address the same.

Setup projects differ in a few ways, which [Authentication](authentication.md) explains.

### How many runs it takes

This example takes four runs. Retest starts with the initial run, then performs one comparison run and two simulation runs.

Later runs select the eligible test by Playwright ID and keep required setup projects. Serial groups and tests with suite retries can repeat the file. If an isolated comparison fails, Retest can repeat the file to check for shared state. Runs with the same selection share a comparison. Retest runs them one at a time unless you [raise the concurrency](reference/configuration.md#concurrency).

> [!WARNING]
> Each run repeats real actions, including sign-ins and writes. Use a test environment with data you can reset.

## What Retest observes

Retest connects your tests to Playwright's browser server and adds its own reporter, so it links every action, assertion and request to its test.

| Activity | Examples |
| --- | --- |
| User actions | Clicks, taps, form input, selections and keyboard input |
| Page checks | Assertions such as `toHaveText()` and `toBeVisible()`, plus successful `waitForSelector()` and `locator.waitFor()` calls |
| Value assertions | `expect(total).toBe(47)` |
| Page reads | `isVisible()`, `textContent()`, `inputValue()` and `count()` |
| Requests from the page | Method, address without the query string, status, and who answered |

Retest evaluates the test body, the code after your fixtures and `beforeEach` hooks and before your `afterEach` hooks.

## Limitations

A **Verified** verdict covers only the simulated failures. A cart test can detect a missing item and still miss a pricing error. An unrelated change can also make the same assertion fail.

Retest doesn't change:

- Requests to other hosts, such as a call from `www.example.com` to `api.example.com`.
- Navigation, hovering, drag and drop, file uploads, `page.mouse`, or separate `keyboard.down()` and `keyboard.up()` calls.

Retest doesn't observe:

- Tests that launch their own browser or override `connectOptions`.
- Requests from the `request` fixture or `route.fetch()`, which run outside the page.
- Assertions outside Playwright, such as `node:assert`.

During verification, `download.path()` and `video.path()` are unavailable. Use `saveAs()` instead. Retest also changes a few [Playwright settings](reference/configuration.md#playwright-settings-retest-changes).

Retest hides request addresses and selectors, filters likely secrets in names and suppresses Playwright terminal output. Keep private data out of names. Filtering can miss it. Protect raw traces, attachments and reports saved by your tests and reporters. Retest cannot sanitize those files.
