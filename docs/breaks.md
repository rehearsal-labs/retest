# The breaks

For each test that passed and kept to [the rules](rules.md), Retest breaks the app in up to two small ways and runs the tests again. A test that still passes on a broken app proves nothing about the part that was broken.

## The two breaks

Retest picks both breaks from what the test's own code did in its first run, up to the moment its last check ended. It never picks what fixtures and hooks do, such as a sign-in in `beforeEach`. The last check is the later of the last page check and the last value check that passed.

- **A failed save.** Retest takes the last save the test sent to the app before that moment, and answers it with status 500 and a small JSON error. A save is a request to the host the page came from, on any port, with a method other than GET, HEAD or OPTIONS. A save that the test answered with its own route is never picked.
- **A skipped action.** Retest takes the last action the test took before that moment and answers it as done, without sending it to the browser. An action is a click, double click, fill, key press, typing, check, uncheck, option selection or tap. This includes direct keyboard calls to `press()`, `type()` and `insertText()`. Retest skips the entire call. It leaves separate `down()` and `up()` calls together and never skips a navigation such as `page.goto()`.

Retest answers the failed save inside the browser, so the save never reaches the app's server. When the test sent the same request more than once, only the same one as in the first run fails, such as the second `POST /api/cart`, and the others reach the app as usual.

A test that creates its own data often saves to a new address in each run, such as `/users/ann/notes` and then `/users/bob/notes`. Retest compares two runs without a break to match the changing part internally. The public result hides the address and the action selector.

A test with no such save and no such action gets no break. Its verdict is passed.

## The runs

The first run uses your reporters and output folder. For each project and file with breaks to try, Retest runs the file once unchanged for comparison. It then starts a separate Playwright run for each break on each test. For example, two tests in one file with two breaks each take six runs in total.

Playwright includes the projects the file depends on. For setup, Retest selects the dependent files that ran. It keeps the original selection if it cannot identify those files. Identical selections share one unchanged comparison.

Later runs use only Retest's reporter and write to a temporary folder. Every run gets `--retries=0`. Retries set inside a test file with `test.describe.configure()` still apply, and a break is then applied on every attempt.

## Shared logins and tests in a fixed order

Playwright's usual way to share a login is a setup project: one test signs in and saves the session, and the tests that need it load that session. Retest checks the sign-in separately. When Retest breaks an action or save in a dependent test, Playwright runs the sign-in normally. Each test can still see server data left by another test. Give each run fresh data.

Set the dependent project's `dependencies` to the setup project's name. Save the signed-in browser state in setup and load that file with `use.storageState` in the dependent project. The login is shared within a Playwright invocation. Retest can start several invocations.

Check the signed-in identity or a private page in the test body. An expired session can redirect to a login page where a negative check also passes. A session file alone cannot tell you which account the app accepted. Use a fresh path per invocation, keep it out of version control, and remove it after the run.

In a group with `mode: 'serial'`, earlier tests run unchanged when Retest checks a later test.

## What a break shows

Each break has one of four outcomes, and the words in the report say which:

| Outcome | When | Retest prints |
| --- | --- | --- |
| Caught | The test failed at a check that passed in both unchanged runs. | The check at line 6 failed when the POST request answered 500. |
| Survived | The test still passed with the break. | The test still passed when the click at line 5 was skipped. |
| Not applied | The test did not run in any of the runs with this break. | The test did not run in this run, so the break was not tried. |
| Not applied | The save or the action never came up in the break's run, or Retest could not confirm that it applied the break. | The POST request never came up in this run. |
| Unsure | The comparison failed, the app stopped answering or the failure could not be matched to a check. | Retest could not match the failure to a check that passed in both unchanged runs. |

Retest looks for a single error at the location of a failed check in the test body. The check must end after the break and match the location and matcher in both unchanged runs. For a browser check, the selector and negation must match too. A selector wait timing out, the whole test timing out or a cleanup failure cannot establish a catch. An unrelated change to the app can still make the same check fail.

If a break survived, the verdict is proves nothing. A test that caught every planned break gets a real pass. Otherwise the test is incomplete.

A second successful request with the same method and address after an injected 500 can indicate a retry. Retest marks that break unsure. It cannot tell whether the app recovered or another save succeeded.

## Fix a test that survived

This test adds a lamp to the cart and checks the shop's heading:

```ts
import { expect, test } from '@playwright/test';

test('adds a desk lamp', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await expect(page.getByRole('heading', { name: 'Lamp shop' })).toBeVisible();
});
```

The heading is there before the click, after it, and when the save fails, so the test survives both breaks:

```text
The test still passed when the POST request answered 500.
The test still passed when the click at line 5 was skipped.
```

To fix the test, check what the save changes on the page:

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByTestId('count')).toHaveText('1');
await expect(page.getByTestId('total')).toHaveText('$47');
```

With the save answered with 500, the page cannot show a count of 1, and with the click skipped, the count stays 0. The test fails with both breaks, passes without them, and gets a real pass.

## When a break is not applied or unsure

A break is not applied when the test does something else in the break's run, so the save or the action never comes up. A test that depends on data an earlier run left behind does this, such as a test that creates an account with a fixed email address. Give each run its own data, such as a name with a random part, so the test does the same thing every time.

An unsure result can mean the unchanged comparison failed or the failure came from somewhere else, such as cleanup. Check whether earlier runs left data behind or a check depends on timing. Run `npx playwright test` a few times in a row to find that reason, fix it, and run Retest again.
