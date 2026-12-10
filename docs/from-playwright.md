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
- `@playwright/test` and `playwright/test` resolve automatically to `retest/playwright`. Type-checking these files, as `npm run typecheck:e2e` does, still needs `@playwright/test` installed.
- Retest does not read `playwright.config.ts`. Supply browser, base URL, workers and timeouts via CLI flags or `retest.config.ts`.
- A variable that `retest.config.ts` declares as a secret, such as `env('SHOP_PASSWORD')`, is not in the test's `process.env`. Import `secret` from `retest` and pass `secret('password')` to `fill()`.
- The human report header reads `retest <version>, playwright compatibility`, and `run.started.options.playwright` is `true`.

See [Playwright compatibility](compatibility/playwright.md) for the case-by-case comparison run against Playwright.

### What works under `--playwright`

- Structure: `test` and `test.describe` (including `{ tag }` details), `test.beforeEach`, `test.afterEach`, `test.beforeAll`, `test.afterAll`, `test.extend`, `test.step`, `page`, and `request` (the default app's `page.request`, with the page's cookies).
- Navigation and waits: `page.goto`, `reload`, `goBack`, `goForward`, `url`, `title`, `waitForURL`, `waitForLoadState`, `waitForTimeout`, `setDefaultTimeout`, `setDefaultNavigationTimeout`, `locator.waitFor`.
- Locators: `getByRole`, `getByLabel`, `getByText`, `getByTestId`, `getByPlaceholder`, `getByAltText`, `getByTitle`, `locator` (CSS and XPath), `filter`, `and`, `or`, `first`, `last`, `nth`, open shadow roots, and table rows by cell text. Under `--playwright`, text/label/placeholder/role-name finders match any substring case-insensitively unless `exact: true`, matching Playwright's defaults, and take no `ignoreCase`.
- Actions: `click`, `dblclick`, `hover`, `fill`, `clear`, `press`, `pressSequentially`, `check`, `uncheck`, `selectOption`, `focus`, `blur`, `scrollIntoViewIfNeeded`, pointer options (`button`, `modifiers`, `position`, `clickCount`, `delay`), and `page.keyboard.press/down/up/type/insertText`.
- Mouse, clock and requests: `page.mouse` (`move`, `down`, `up`, `click`, `dblclick`, `wheel`), `page.clock` (`install`, `fastForward`, `runFor`, `pauseAt`, `resume`, `setFixedTime`, `setSystemTime`), and `page.request` (`get`, `post`, `put`, `patch`, `delete`, `head`, `fetch`).
- Reads: element reads (`textContent`, `innerText`, `inputValue`, `getAttribute`, `count`, `isVisible`, `isHidden`, `isEnabled`, `isDisabled`, `isEditable`, `isChecked`, `boundingBox`, `all`, `allTextContents`, `allInnerTexts`) and page reads by selector (`page.textContent(selector)` and the other nine).
- Assertions: all Retest locator, page and value matchers, `.not`, `expect.soft` and `expect.poll`. (`toMatchAriaSnapshot()` compares the whole ARIA tree line by line rather than matching a partial subtree template.)

```ts runnable playwright
import { expect, test } from '@playwright/test'

test('uses the request fixture and selector reads', async ({ page, request }) => {
  const listed = await request.get('/api/tasks')
  expect(listed.ok()).toBe(true)
  await page.goto('/')
  expect(await page.textContent('h1')).toBe('Tasks')
  await expect(page.getByRole('heading', { name: 'Tasks' })).toBeVisible()
})
```

Unsupported Playwright calls fail at the exact line as `unsupported`, naming the member and what to use instead.
Under `--playwright`, each refusal reads `<member> is not supported yet by Retest's Playwright compatibility.` (with an alternative where Retest has one).
Still refused under `--playwright`:

- Files (`setInputFiles`, `fileChooser`, `download`) and `page.context()`.
- Built-in fixtures other than `page` and `request`, such as `context` and `browser`.
- `test.skip`, `test.only`, `test.use`, and reading return values from `goto`, `reload`, `goBack` or `goForward`.
- Playwright members Retest omits, such as `page.touchscreen`, `context.clock`, `innerHTML` and `page.evaluate` (see [Refused Playwright members](reference/test-api.md#refused-playwright-members)).

## Key differences when moving to `.retest.ts`

1. **Whole-text matching (R9).** In `.retest.ts` files, `getByText('Saved')`, `getByRole('button', { name: 'Save' })`, `getByLabel`, `getByPlaceholder` and `filter({ hasText })` match the whole trimmed text, in the same case. Playwright's `{ exact: false }` matches a part in any case. Retest has one option for each: `{ exact: false }` matches a part in the same case, and `{ ignoreCase: true }` matches any case. Write `{ exact: false, ignoreCase: true }` for Playwright's match, or use a `RegExp` such as `/Saved/i`. `filter()` takes no `exact`, so for part of a text there, pass a `RegExp`: `filter({ hasText: /Buy milk/ })`.
2. **Trust rules (R1 to R9).** No `force: true`; no retries after input is sent; tests that check nothing on the page get an R2 warning and exit 2 by default; unexpected dialogs and file pickers fail; `toContainText('')` is refused.
3. **Timeouts.** Default test timeout is 60 s and action timeout is 10 s (Playwright defaults to 30 s test and no action limit). Timeouts of `0` are refused.
4. **Select and date inputs.** `select()` / `selectOption()` uses keyboard input on `<select>` elements, refuses ambiguous option matches, and sends nothing if already selected. Date/time/range/colour fills read back the field and fail if the browser rejected the value.
5. **Close and properties.** `page.close()` always runs `beforeunload` handlers (`runBeforeUnload` is refused). `download.suggestedFilename` and `chooser.multiple` are properties, not methods.
6. **Sign-in state and storage.** Use `test.setup('signed-in', ...)` and `{ state: 'signed-in' }` instead of `playwright.config.ts` project dependencies and `test.use({ storageState })`. For direct reads and writes on browsers in `.retest.ts` files, `page.context().cookies()`, `addCookies()`, `clearCookies()`, `storageState()`, `setStorageState()`, `page.localStorage` and `page.sessionStorage` read and write browser state, and take no `secret()` ([Cookies and storage](reference/test-api.md#cookies-and-storage)).
7. **Block hooks and fixtures.**
   `test.beforeAll`, `test.afterAll` and `test.extend` work in `.retest.ts` and `--playwright` files.
   Block hooks take no arguments.
   `test.extend` has no fixture options (`scope: 'worker'`, `auto`, `option`) and reads plain destructured names (`{ page, list }`).
   Checks inside hooks or fixtures do not count under R2.
   See [Block hooks and fixtures](reference/test-api.md#block-hooks-and-fixtures).
8. **Selector engines.** `locator()` accepts plain CSS and XPath (`//`, `..`, `xpath=`). Playwright's `:has-text()`, `:visible`, `text=`, `_react=` and `>>` are refused; use `getByText()`, `filter({ hasText })`, `filter({ visible: true })` and chained locators instead.
9. **Traces and recordings.** Playwright `tracing` and `recordHar` are refused because they can record secrets unredacted (R1). `recordVideo` is refused because Retest records the run itself. Use `retest inspect`, `retest report` and Retest's `recording` config instead.
10. **Mouse, clock, requests and selector reads.**
    Selector reads fail on several matches where Playwright reads the first, and `textContent()` never returns `null`.
    `page.mouse` refuses off-viewport points and presses on frames under R7.
    `page.request` restricts secrets under R1 and returns `set-cookie` and `set-cookie2` in `headers()`.
    `page.touchscreen`, `context.clock` and `innerHTML` are refused.
    See [Test API reference](reference/test-api.md#mouse).

## Raw Playwright access

For an API Retest leaves out, such as `page.evaluate()`, give the test `{ raw: true }` and call `await page.raw()`:

```ts runnable
import { expect, test } from 'retest'

test('reads raw page state when needed', { raw: true }, async ({ page }) => {
  await page.goto('/')
  const playwrightPage = await page.raw()
  const heading = await playwrightPage.evaluate(() => document.querySelector('h1')?.textContent?.trim())
  expect(heading).toBe('Tasks')
  await expect(page.getByRole('heading', { name: 'Tasks' })).toBeVisible()
})
```

- Runs on Chromium, Firefox and WebKit in a dedicated browser for that test. Refused on Electron and native apps.
- No secret (`secret()`, inbox code or inbox link) may be used in a `{ raw: true }` test (R1). Sign in once in `test.setup()` and start the raw test from that state with `{ state }`. Or type it in a test without `{ raw: true }`.
- Runs in a strict run too. Records `rawAccess: { loses: ['R7', 'R8', 'calls', 'secrets'] }`, lists passing raw tests apart as `~` ("passed with raw access") without failing the run, and fails the run when a raw test fails. In `report.html`, a run whose every passed test used raw access is headed `~ Passed with raw access`.

See [Test API reference](reference/test-api.md#refused-playwright-members) for the full list of Playwright members refused by name.
