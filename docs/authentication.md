# Authentication

Retest verifies signed-in tests with the sign-in you already have: a setup project, a fixture or a hook. For the concepts, see Playwright's [authentication guide](https://playwright.dev/docs/auth).

## Reusing authenticated state

Playwright loads the session from `storageState`. Assert the signed-in identity to confirm that the session is still valid. Each Retest run is a new `playwright test` command, so your setup may run again for each comparison run and simulated failure. See [How many runs it takes](how-it-works.md#how-many-runs-it-takes).

> [!WARNING]
> Use a test account that can sign in many times in a row. An account that locks after a few attempts, or a one-time code, makes later runs fail.

## Playwright setup projects

A setup project signs in once per Playwright run and saves the state for the projects that depend on it. It needs no changes for Retest.

`tests/auth.setup.ts` signs in from environment variables:

```ts
import { expect, test as setup } from '@playwright/test';

const authFile = 'playwright/.auth/user.json';

setup('sign in', async ({ page }) => {
  const username = process.env.TEST_USERNAME;
  const password = process.env.TEST_PASSWORD;
  if (!username || !password) throw new Error('Set TEST_USERNAME and TEST_PASSWORD.');

  await page.goto('/login');
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText(`Signed in as ${username}.`)).toBeVisible();

  await page.context().storageState({ path: authFile });
});
```

`playwright.config.ts` runs setup before the `chromium` tests:

```ts
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  use: { baseURL: 'http://localhost:3000' },
  projects: [
    { name: 'setup', testMatch: /.*\.setup\.ts/ },
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], storageState: 'playwright/.auth/user.json' },
      dependencies: ['setup'],
    },
  ],
});
```

`tests/cart.spec.ts` checks that it is signed in, then adds a lamp:

```ts
import { expect, test } from '@playwright/test';

test('adds a lamp to the cart', async ({ page }) => {
  await page.goto('/shop');
  await expect(page.getByText(`Signed in as ${process.env.TEST_USERNAME}.`)).toBeVisible();

  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await expect(page.getByTestId('count')).toHaveText('1');
});
```

Add `playwright/.auth/` to `.gitignore`, set `TEST_USERNAME` and `TEST_PASSWORD`, and run Retest.

```sh
npx retest verify
```

```text
Verified         tests/auth.setup.ts:5  sign in (setup)
Verified         tests/cart.spec.ts:3  adds a lamp to the cart (chromium)

2 tests evaluated: 2 verified.
```

Setup gets its own verdict: its assertion on line 14 detected a failed sign-in request and a skipped click on Sign in. Without an assertion or a page read, this setup gets **No simulation**.

Filtering by file, `--project` or `--grep` keeps setup, because Playwright runs the projects your selection depends on.

### When setup fails

If setup fails in the initial run, Playwright skips the tests that depend on it. Setup gets **Test failed**, the skipped tests get no verdict, and Retest exits with code `1`.

If the account accepts only the first sign-in, setup passes the first time and fails later. In this example, setup fails in every later run. Both tests get **Inconclusive**, and Retest exits with code `2`.

```text
Inconclusive     tests/auth.setup.ts:5  sign in (setup)
                 The test did not pass the comparison run.
Inconclusive     tests/cart.spec.ts:3  adds a lamp to the cart (chromium)
                 The test didn't run. Retest couldn't apply the simulation.

2 tests evaluated: 2 inconclusive.
```

Don't skip setup when a state file exists, as with `setup.skip(existsSync(authFile))`. If a setup project is skipped while a test that depends on it passes, verification stops with exit code `2`.

```text
A required setup project was skipped. Retest cannot verify the tests that depend on it.
```

## Authentication in fixtures

Some suites sign in for each test in a fixture or `beforeEach` hook. Retest treats that as preparation:

- Retest simulates failed requests and skipped actions only in the test body.
- Assertions in fixtures and hooks don't count. A test whose body only checks the page gets **No simulation**.
- A sign-in through the `request` fixture or `playwright.request` bypasses the browser, so Retest doesn't observe it.

A test that adds a lamp and checks the count can still get a **Verified** verdict, but it signs in again in every run, far more often than with a setup project.

## Testing authenticated features

Assert something only a signed-in user sees. Without a valid session, most apps redirect to the sign-in page, where an assertion that something is hidden also passes. That's why `cart.spec.ts` checks the account name first.

This test has no session, so the shop sends it to the sign-in page, which has no alert either.

```ts
import { expect, test } from '@playwright/test';

// The session is gone, as if it expired.
test.use({ storageState: { cookies: [], origins: [] } });

test('shows no error in the cart', async ({ page }) => {
  await page.goto('/shop');
  await expect(page.getByRole('alert')).toBeHidden();
});
```

A redirected test whose assertions are all `toBeHidden()` or negated, such as `not.toBeVisible()`, gets **Inconclusive**.

```text
Inconclusive     tests/expired.spec.ts:6  shows no error in the cart (chromium)
                 The page redirected. No check confirmed the destination.
```

Account data persists between runs. If the shop saves the cart, the comparison run starts with a lamp already in it. Reset the account in setup or create fresh data for each test.

## Session isolation

Retest starts one Playwright run at a time by default. If you raise [`concurrency`](reference/configuration.md#concurrency), runs can sign in at once and overwrite each other's session file. Give each run its own file in `playwright.config.ts`:

```ts
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

// Each Playwright run creates its own folder. Its workers load this file again and inherit the variable.
if (!process.env.AUTH_FILE) {
  const folder = mkdtempSync(path.join(tmpdir(), 'auth-'));
  process.env.AUTH_FILE = path.join(folder, 'user.json');
  process.once('exit', () => rmSync(folder, { recursive: true, force: true }));
}

export default defineConfig({
  testDir: './tests',
  metadata: { retest: { concurrency: 2 } },
  use: { baseURL: 'http://localhost:3000' },
  projects: [
    { name: 'setup', testMatch: /.*\.setup\.ts/ },
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], storageState: process.env.AUTH_FILE },
      dependencies: ['setup'],
    },
  ],
});
```

Save the state to the same file in `tests/auth.setup.ts`:

```ts
const authFile = process.env.AUTH_FILE;
```

Leave `AUTH_FILE` unset in your shell and in CI, so each run creates its own folder and deletes it at exit. Parallel runs still share the account: if one run's writes change what another sees, keep `concurrency` at `1` or use one account per run.

## Keeping credentials private

Read credentials from environment variables, as `auth.setup.ts` does. Retest passes its environment to every Playwright run. In GitHub Actions, set them from secrets on the step that runs Retest.

```yaml
      - run: npx retest verify
        env:
          TEST_USERNAME: ${{ secrets.TEST_USERNAME }}
          TEST_PASSWORD: ${{ secrets.TEST_PASSWORD }}
```

The session file holds a live session. After verification it holds the last run's session, so delete it when you're done. Retest never copies it or puts it in its report.

Keep account details out of test titles. Restrict access to Playwright reports, traces and screenshots. See [Reports](continuous-integration.md#reports).
