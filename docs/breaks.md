# The breaks

For each test that passed and kept to [the rules](rules.md), Retest breaks the app in up to two small ways and runs the tests again. A test that still passes on a broken app proves nothing about the part that was broken.

## The two breaks

Retest picks both breaks from what the test's own code did in its first run, up to the moment its last check ended. It never picks what fixtures and hooks do, such as a sign-in in `beforeEach`. The last check is the later of the last page check and the last value check that passed.

- **A failed save.** Retest takes the last save the test sent to the app before that moment, and answers it with status 500 and a small JSON error. A save is a request to the host the page came from, on any port, with a method other than GET, HEAD or OPTIONS. A save that the test answered with its own route is never picked.
- **A skipped action.** Retest takes the last action the test took before that moment and answers it as done, without sending it to the browser. An action is a click, double click, fill, key press, typing, check, uncheck, option selection or tap. A navigation such as `page.goto()` is never skipped.

Retest answers the failed save inside the browser, so the save never reaches the app's server. When the test sent the same request more than once, only the same one as in the first run fails, such as the second `POST /api/cart`, and the others reach the app as usual.

A test that creates its own data often saves to a new address in each run, such as `/users/ann/notes` and then `/users/bob/notes`. Retest compares two runs without a break to find the part that changes, and prints it as `*`, such as `POST /users/*/notes`.

A test with no such save and no such action gets no break. Its verdict is passed.

## The runs

`npx retest verify` usually runs your tests four times, each time with your arguments:

1. The first run, with no break. It is an ordinary Playwright run with your reporters and your output folder.
2. A second run with no break, when at least one test has something to break. It shows whether a test passes twice in a row.
3. A run with the failed saves, when at least one test has one.
4. A run with the skipped actions, when at least one test has one.

Runs 2 to 4 run only the files that hold a test with a break, and the projects those files depend on. They print nothing but one line each, use only Retest's reporter, and write Playwright's output to a temporary folder, so your reports and results from the first run stay as they are. Every run gets `--retries=0`. Retries set inside a test file with `test.describe.configure()` still apply, and a break is then applied on every attempt.

## Shared logins and tests in a fixed order

Playwright's usual way to share a login is a setup project: one test signs in and saves the session, and the tests that need it load that session. Retest breaks the sign-in test like any other test. When it fails, as it should, Playwright does not run the tests that need it. Retest then repeats the run with the sign-in working, so those tests get their own breaks. Tests in a project that does not depend on the sign-in run as usual. You configure nothing.

The same happens in a group with `mode: 'serial'`, where a failed test keeps the later ones from running. Each test in the group can take one more run of its file for each break, so a long serial group makes Retest slow.

## What a break shows

Each break has one of four outcomes, and the words in the report say which:

| Outcome | When | Retest prints |
| --- | --- | --- |
| Caught | The test failed with the break and passed in both runs without it. | The test failed when POST /api/cart answered 500. |
| Survived | The test still passed with the break. | The test still passed when the click at line 5 was skipped. |
| Not applied | The test did not run in any of the runs with this break. | The test did not run in this run, so the break was not tried. |
| Not applied | The save or the action never came up in the break's run, or Retest could not confirm that it applied the break. | The save POST /api/cart never came up in this run. |
| Unsure | The test failed with the break and also without it, or the app stopped answering. | The test also failed without the break, so this run shows nothing. |

The verdict follows from the outcomes. A test with a break that survived proves nothing. Otherwise a test with a break that was caught is a real pass. A test whose breaks were all not applied or unsure is incomplete.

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
The test still passed when POST /api/cart answered 500.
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

A break is unsure when the test failed with it and did not pass in the second run with no break. The test then fails for some other reason, such as data left by an earlier run or a check that depends on timing. Run `npx playwright test` a few times in a row to find that reason, fix it, and run Retest again.
