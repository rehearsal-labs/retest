# Getting started

Retest is an open-source tool that helps developers and AI coding agents verify the effectiveness of their tests.

A passing test tells you that its assertions succeeded. Retest helps you find out whether those assertions would catch a regression.

Retest checks passing tests for common mistakes, then runs them again with simulated failures. Everything runs locally, and fixed rules decide each verdict.

## Installation

Install Retest as a development dependency in your existing Playwright project.

```sh npm
npm install -D retest
```

```sh pnpm
pnpm add -D retest
```

```sh yarn
yarn add -D retest
```

```sh bun
bun add -d retest
```

> [!NOTE]
> Retest requires Node.js 22 or later and Playwright Test 1.66 or later. It supports end-to-end tests in Chromium, Firefox and WebKit.

> [!TIP]
> For interactive setup, run `npx retest init`. You choose the tests, whether to add the agent skill and a GitHub Actions workflow, and whether to run the tests.

## Running Retest

Run the following command from your project directory.

```sh
npx retest verify
```

You can also verify a specific test file.

```sh
npx retest verify tests/cart.spec.ts
```

Retest uses your existing Playwright tests and configuration. [Arguments after `verify`](reference/cli.md#playwright-arguments) go to Playwright, so filters such as `--project=chromium` and `--grep` work as usual.

> [!WARNING]
> Retest runs your tests multiple times. Use a test environment with data you can reset.

## Your first result

`tests/cart.spec.ts` has two tests that add a lamp to the cart.

```ts
import { expect, test } from '@playwright/test';

test('adds a lamp to the cart', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await expect(page.getByRole('heading', { name: 'Lamp shop' })).toBeVisible();
});

test('shows the lamp in the cart total', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await expect(page.getByTestId('count')).toHaveText('1');
  await expect(page.getByTestId('total')).toHaveText('$47');
});
```

Running `npx retest verify tests/cart.spec.ts` prints this:

```text
Running Playwright tests…
  ✓  1 [chromium] › tests/cart.spec.ts:3:1 › adds a lamp to the cart (854ms)
  ✓  2 [chromium] › tests/cart.spec.ts:9:1 › shows the lamp in the cart total (896ms)

  2 passed (2.1s)
Running comparison…
Simulating a failed request…
Simulating a skipped action…
Simulating a failed request…
Simulating a skipped action…
Needs attention  tests/cart.spec.ts:3  adds a lamp to the cart (chromium)
                 The test passed despite a simulated HTTP 500 response to the POST request.
                 The test passed even when Retest skipped the click on line 5.
Verified         tests/cart.spec.ts:9  shows the lamp in the cart total (chromium)

2 tests evaluated: 1 verified, 1 needs attention.

Next steps
  Review the expected result and the assertion at tests/cart.spec.ts:3.
  npx retest verify tests/cart.spec.ts:3 --project=chromium
  Open retest-report/index.html.
```

Both tests pass in Playwright. Retest then runs the file again, once as a comparison run and once for each simulated failure: a failed `POST` request and a skipped click for each test.

The first test gets **Needs attention**: the heading is visible whether or not the lamp reaches the cart. The second gets **Verified**: its count check on line 12 failed under each simulated failure.

To fix the first test, keep the heading assertion and add a check for the cart count.

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByRole('heading', { name: 'Lamp shop' })).toBeVisible();
await expect(page.getByTestId('count')).toHaveText('1');
```

Run Retest again and confirm both tests detect each simulated failure.

[Understanding results](understanding-results.md) explains every verdict and the HTML report.

## Using Retest with AI coding agents

Retest ships with a skill for coding agents. It tells an agent when to run `npx retest verify`, what each verdict means and how to fix a test without weakening it.

`npx retest init` offers to install the skill for the agents it detects. You can also point any agent at `node_modules/retest/skill/SKILL.md`. Agents run `npx retest verify`, which never prompts.

Ask your agent to verify the tests it changes.

```prompt
Use the Retest skill to verify the Playwright tests you changed.
Report which simulations were detected or missed. Explain any inconclusive results.
For tests with no simulation, review what the assertions cover.
Never weaken a test to get a better verdict.
```
