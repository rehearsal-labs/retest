# Quick start

Verify a test in your existing Playwright project. You can keep your tests and configuration as they are.

## Before you start

Use Node.js 22 or later and `@playwright/test` 1.66.0 or later. Install the browsers your project uses.

**Use a test environment with data you can reset.** Retest repeats real actions, including sign-ins and writes. Keep the app URL stable and use a test account for [shared logins](breaks.md#shared-logins-and-tests-in-a-fixed-order).

## Install Retest

From your project directory, install the beta as a development dependency.

```sh
npm install -D retest@beta
```

You can also use `pnpm add -D retest@beta`, `yarn add -D retest@beta`, or `bun add -d retest@beta`.

## Run a test

Start with one file. Replace the example path and project with your own.

```sh
npx retest verify tests/cart.spec.ts --project=chromium
```

Retest passes the arguments after `verify` to Playwright. To verify the whole suite, run `npx retest verify`.

## Read the result

The Retest report follows Playwright’s output. Here’s a finding from the example shop.

```text
The test still passed when the click at line 5 was skipped.
```

The test clicks “Add to cart” and checks the shop heading.

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByRole('heading', { name: 'Lamp shop' })).toBeVisible();
```

The heading is visible even when the cart stays empty. Check the result of the click instead.

```ts
await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
await expect(page.getByTestId('count')).toHaveText('1');
```

Run Retest again. A **Real pass** covers the failures Retest tried. **Passed** means there was no eligible failure to simulate. See [all five verdicts](verdicts.md).

## Ask a coding agent

Point your agent to `node_modules/retest/skill/SKILL.md`. The skill explains how to verify tests and interpret the results. Try this prompt.

> Run `npx retest verify` on the cart test. Show me which failures it caught and explain any it missed. Keep existing assertions. If you find a bug in the app, tell me what failed.
