# Quick start

Install Retest in a project that already has Playwright tests, run `npx retest verify`, and read the verdict of each test.

## Before you start

You need a project whose tests run with `npx playwright test`, with `@playwright/test` 1.66.0 or newer and its browsers installed. You also need Node 22 or newer. Retest needs no config file, and your tests stay as they are.

Use a disposable app with resettable data. Retest repeats tests, including setup and any successful writes. Keep the app URL stable across runs. If tests share a login, see [shared logins](breaks.md#shared-logins-and-tests-in-a-fixed-order).

## Install Retest

Add Retest to the project's dev dependencies. This version is a beta, so install it with the `beta` tag:

```sh
npm install -D retest@beta
```

With pnpm, yarn or bun, the command is `pnpm add -D retest@beta`, `yarn add -D retest@beta` or `bun add -d retest@beta`.

## Run it

Run the command from the folder where you run `npx playwright test`:

```sh
npx retest verify
```

Everything after `verify` goes to `playwright test` as it is. You can pick files, projects and tests the way you always do:

```sh
npx retest verify tests/cart.spec.ts --project=chromium
```

First you see Playwright's own output, because the first run is an ordinary Playwright run with your reporters. Retest then runs the tests again, quietly, and prints one line before each of those runs:

```text
Running the tests again with no break, to compare.
Running again with one failed save.
Running again with one skipped action.
```

At the end it prints the report: one line for each test with its verdict, what Retest found under each test that proves nothing or is incomplete, and a summary.

```text
Proves nothing  tests/f-count-too-early.spec.js:3  F the count checked as 0 right after the click (chromium)
                The check at line 6 passed before the app answered POST. After the answer the check no longer holds.
Real pass       tests/h-control.spec.js:4  H the count and the total after adding a lamp (chromium)
```

## Check the evidence

Read the finding under each verdict. If a click was skipped, check whether the page could already show the expected result before the click. If Retest saw no check, look for a wait or an assertion outside Playwright. A useful test can still receive that finding.

Start with one file and compare the result with `npx playwright test` on the same data. A [real pass](verdicts.md) covers only the changes Retest tried.

## Fix what it finds

Each line under a test names what is wrong and, where it can, the line of the test. The test above checks the cart count right after the click, while the app is still saving:

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByTestId('count')).toHaveText('0');
```

The count is still 0 at that moment, so the check passes before the app has done anything. Check what the app's answer changes instead:

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByTestId('count')).toHaveText('1');
```

Run `npx retest verify` again after each fix. [The rules](rules.md) and [the breaks](breaks.md) show every finding with a test that causes it and a way to fix the test.

## Ask a coding agent

A coding agent can run Retest and fix its own tests. Give it a prompt like this one:

```text
Run `npx retest verify`. Check each finding against the test. If a wait or another assertion already checks the behavior, explain the limitation. Otherwise fix the gap. For a failed test, read Playwright's output. For an incomplete test, find out why Retest could not judge it. Never weaken, skip or delete a check to get a better verdict. If a test fails because the app is wrong, tell me instead of changing the test. Run `npx retest verify` again until every test is a real pass or passed, or tell me why a test cannot be.
```

The package ships a skill for coding agents at `node_modules/retest/skill/SKILL.md`. It says when to run Retest, what each verdict and finding means, and what to do about it.
