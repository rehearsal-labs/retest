# From Playwright

After this page you can run existing Playwright `.spec.ts` files with `retest run --playwright`, understand where Retest differs from Playwright, and use raw Playwright access when a test needs an API Retest leaves out.

## Run Playwright test files unchanged

Pass `--playwright` to run `.spec.ts` files without installing `@playwright/test`:

```sh
npx retest run --playwright --browser chromium --base-url http://127.0.0.1:4173
npx retest run --playwright tests/checkout.spec.ts --browser chromium --base-url http://127.0.0.1:4173
```

Example Playwright test that runs directly under `retest run --playwright`:

```ts runnable playwright
import { expect, test } from '@playwright/test'

test('saves a task with Playwright imports', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill('Check migration')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByTestId('saved-task')).toHaveText('Check migration')
})
```

How `--playwright` resolves files and imports:

- With no files named, Retest discovers `.spec.ts`, `.spec.js`, `.spec.mts` and `.spec.mjs` files (skipping `.test.` files so unit tests are not picked up). Named `.test.` files still run when passed explicitly.
- `@playwright/test` and `playwright/test` resolve automatically to `@rehearsal-labs/retest/playwright`.
- Retest does not read `playwright.config.ts`. Supply browser, base URL, workers and timeouts via CLI flags or `retest.config.ts`.
- The human report header reads `retest <version>, playwright compatibility`, and `run.started.options.playwright` is `true`.

See [Playwright compatibility](compatibility/playwright.md) for the case-by-case comparison run against Playwright.

### What works under `--playwright`

- Structure: `test`, `test.describe`, `test.beforeEach`, `test.afterEach`, `test.step`, and the `page` fixture.
- Navigation and waits: `page.goto`, `reload`, `goBack`, `goForward`, `url`, `title`, `waitForURL`, `waitForLoadState`, `waitForTimeout`, `setDefaultTimeout`, `setDefaultNavigationTimeout`, `locator.waitFor`.
- Locators: `getByRole`, `getByLabel`, `getByText`, `getByTestId`, `getByPlaceholder`, `getByAltText`, `getByTitle`, `locator` (CSS and XPath), `filter`, `and`, `or`, `first`, `last`, `nth`, open shadow roots, and table rows by cell text. Under `--playwright`, text/label/placeholder/role-name finders match any substring case-insensitively unless `exact: true`, matching Playwright's defaults.
- Actions and reads: `click`, `dblclick`, `hover`, `fill`, `clear`, `press`, `pressSequentially`, `check`, `uncheck`, `selectOption`, `focus`, `blur`, `scrollIntoViewIfNeeded`, `page.keyboard.press/down/up/type/insertText`, pointer options (`button`, `modifiers`, `position`, `clickCount`, `delay`), and element reads (`textContent`, `innerText`, `inputValue`, `getAttribute`, `count`, `isVisible`, `isEnabled`, `isChecked`, `boundingBox`, `all`, `allTextContents`).
- Assertions: all Retest locator, page and value matchers, `.not`, `expect.soft` and `expect.poll`.

Unsupported Playwright APIs fail at the exact line as `unsupported`, naming the member and what to use instead. Nothing is silently ignored. Under `--playwright`, files (`setInputFiles`, `fileChooser`, `download`), `test.skip`, `test.only`, `test.use`, custom fixtures and reading return values from `goto`/`reload`/`goBack`/`goForward` are refused by name.

## Key differences when moving to `.retest.ts`

1. **Whole-text matching (R9).** In `.retest.ts` files, `getByText('Saved')`, `getByRole('button', { name: 'Save' })`, `getByLabel`, `getByPlaceholder` and `filter({ hasText })` match the whole trimmed text, case-sensitive. Use `{ exact: false }` or a `RegExp` (such as `/Saved/i`) for partial matches.
2. **Trust rules (R1 to R9).** No `force: true`; no retries after input is sent; tests that check nothing on the page get an R2 warning and exit 2 by default; unexpected dialogs and file pickers fail; `toContainText('')` is refused.
3. **Timeouts.** Default test timeout is 60 s and action timeout is 10 s (Playwright defaults to 30 s test and no action limit). Timeouts of `0` are refused.
4. **Select and date inputs.** `select()` / `selectOption()` uses keyboard input on `<select>` elements, refuses ambiguous option matches, and sends nothing if already selected. Date/time/range/colour fills read back the field and fail if the browser rejected the value.
5. **Close and properties.** `page.close()` always runs `beforeunload` handlers (`runBeforeUnload` is refused). `download.suggestedFilename` and `chooser.multiple` are properties, not methods.
6. **Sign-in state instead of `storageState`.** Use `test.setup('signed-in', ...)` and `{ state: 'signed-in' }` instead of `playwright.config.ts` project dependencies and `test.use({ storageState })`.
7. **No `test.beforeAll` / `test.afterAll` / `test.extend`.** Use `test.setup` for shared sign-in state and `beforeEach` / `afterEach` for per-test setup.
8. **Selector engines.** `locator()` accepts plain CSS and XPath (`//`, `..`, `xpath=`). Playwright's `:has-text()`, `:visible`, `text=`, `_react=` and `>>` are refused; use `getByText()`, `filter({ hasText })`, `filter({ visible: true })` and chained locators instead.
9. **Traces and screenshots.** Playwright `tracing`, `recordHar` and `recordVideo` are refused because they can record secrets unredacted (R1). Use `retest inspect`, `retest report` and Retest's `recording` config instead.

## Raw Playwright access

For an API Retest leaves out, such as `page.evaluate()`, give the test `{ raw: true }` and call `await page.raw()`. Every run is strict by default, so such a test needs `--no-strict` or `strict: false` in `retest.config.ts`:

```ts runnable no-strict
import { expect, test } from '@rehearsal-labs/retest'

test('reads raw page state when needed', { raw: true }, async ({ page }) => {
  await page.goto('/')
  const playwrightPage = await page.raw()
  const heading = await playwrightPage.evaluate(() => document.querySelector('h1')?.textContent?.trim())
  expect(heading).toBe('Tasks')
  await expect(page.getByRole('heading', { name: 'Tasks' })).toBeVisible()
})
```

- Runs on Chromium, Firefox and WebKit in a dedicated browser for that test. Refused on Electron and native apps.
- No secret (`secret()`, inbox code or inbox link) may be used in a `{ raw: true }` test (R1).
- Records `rawAccess: { loses: ['R7', 'R8', 'calls', 'secrets'] }` and prints as `~` ("passed with raw access").
- Refused before any browser starts in a strict run (the default). Pass `--no-strict` or set `strict: false` in `retest.config.ts` to run it.

See [Test API reference](reference/test-api.md#refused-playwright-members) for the full list of Playwright members refused by name.
