# Write tests

After this page you can write `.retest.ts` tests with locators, actions, assertions, sign-in states, secrets, files, dialogs, popups, routes and AI checks.

For complete option tables and edge cases, see [Test API reference](reference/test-api.md) and [Matchers reference](reference/matchers.md).

## Test structure

A test file ends in `.retest.ts`. Await every action and assertion. Each app takes one command at a time.

```ts runnable
import { expect, test } from 'retest'

test.describe('tasks', { tags: ['smoke'] }, (test) => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
  })

  test('saves a task in steps', async ({ page }) => {
    await test.step('fill and save', async () => {
      await page.getByLabel('Title').fill('Release checklist')
      await page.getByRole('button', { name: 'Save' }).click()
    })
    await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
  })
})
```

- `test(name, options?, fn)` accepts `apps`, `tags`, `state`, `locks`, `timeout` and `raw`. Names are unique within a file.
- A test with `{ apps: ['web', 'admin'] }` gets one page per app by name: `async ({ web, admin }) => ...`. Each app has its own browser context, and `state` takes one value per app, as in `{ web: 'signed-in' }`.
- `test.describe(name, options?, fn)` groups tests and passes `apps`, `tags`, `state` and `locks` down.
- `test.beforeEach(fn)` runs outermost first; `test.afterEach(fn)` runs innermost first, even after a failure.
- `test.for(rows)(name, options?, fn)` creates one test per row and passes the row as the second argument: `async ({ page }, { title }) => ...`. `$key` in the name interpolates `row.key`.
- `test.step(name, fn)` records a named step in reports and returns `fn`'s value.
- `test.skip` and `test.describe.skip` declare tests that do not run (reported as `skipped`, never `passed`).
- `test.only` and `test.describe.only` narrow a local run; CI refuses them unless `--allow-only` is passed.

Each test gets fresh browser contexts and pages.
A fresh browser context does not reset your app's backend database.
Test files load once to plan the run, then once per visit.
Top-level code runs each time, and tests share module state within one target's process ([Parallelism and locks](run.md#parallelism-and-locks)).

### Block hooks and fixtures

Use `test.beforeAll(fn)` and `test.afterAll(fn)` for shared setup or cleanup around a block.
`beforeAll` runs before the block's first test, outer blocks first.
`afterAll` runs when the next test outside the block starts, or as the process closes, inner blocks first.
Both take no arguments and do not run around `test.setup()`.
A failing `beforeAll` fails every test in the block without running it.
A failing `afterAll` fails the file while the next test is judged on its own.

Use `test.extend<Added>(fixtures)` to pass per-test helpers or values beside `page`.
Retest sets up a fixture when a test or hook names it in `{ ... }`.
Code after `await use(value)` runs after `afterEach` hooks, last set up first.
A fixture can wrap `page` or override an earlier fixture by naming it.
A check inside a hook or fixture does not count as the test's own check ([rule R2](rules.md#r2-must-check)).
See [Block hooks and fixtures](reference/test-api.md#block-hooks-and-fixtures) for how hooks run across targets, examples, error messages and limits.

## Sign-in state

Declare a setup with `test.setup(state, options?, fn)` at the top level of a file. When it passes, Retest saves cookies, `localStorage` and IndexedDB for each visited origin under that state name, then restores them for tests with `{ state }`.

```ts runnable
import { expect, secret, test } from 'retest'

test.setup('signed-in', async ({ page }) => {
  await page.goto('/login')
  await page.getByLabel('User name').fill('alice')
  await page.getByLabel('Password').fill(secret('password'))
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByTestId('account')).toHaveText('Signed in as alice')
})

test('opens account signed in', { state: 'signed-in' }, async ({ page }) => {
  await page.goto('/account')
  await expect(page.getByTestId('account')).toHaveText('Signed in as alice')
})
```

- Setups run once per target before tests that need them. Running one test file still finds and runs its setup in another `.retest.ts` file.
- If a setup fails, tests needing its state end `not_run` with the setup's failure.
- Saved state files stay readable only by your user and are deleted when the run ends. `sessionStorage` is not saved.
- For multiple accounts in one test, declare multiple apps in config and pass `state: { owner: 'owner-state', member: 'member-state' }`.

### A saved sign-in shares one server session

A setup signs in once, and every test that names its state in `{ state }` gets the same cookies.
The server sees one session, so these tests share whatever the app keeps under it, such as a cart.
Repeats (`--repeat-each`) and retries (`--retries`) share it too, and each starts where the last one left off.
A test that adds one item finds two on its second repeat, and a wrong test can pass on its retry.

There are two ways out:

- Give each test its own data, such as a list with a name no other test uses, and check only that data.
- When a test needs a clean account, sign in inside the test with a request. The server starts a new session at that sign-in, and its cookie goes into the test's own browser context.

```ts
import { expect, secret, test } from 'retest'

test('adds one item to a new cart', async ({ page }) => {
  await page.request.post('/login', { form: { user: 'alice', password: secret('password') } })
  await page.goto('/cart')
  await page.getByRole('button', { name: 'Add Milk' }).click()
  await expect(page.getByTestId('count')).toHaveText('1')
})
```

A new session helps only with data the app keeps under the session. Data it keeps under the account stays shared, so give that test its own data.

## Locators

Retest finds a locator's element again before every action and every check. An action needs exactly one match: zero waits for the action timeout, and two or more fail immediately as `ambiguous`.

| Locator | Finds |
| --- | --- |
| `getByTestId(id \| pattern)` | `data-testid` (or `testIdAttribute` in config) |
| `getByRole(role, options?)` | Element by ARIA role, accessible name, description and states |
| `getByLabel(text, options?)` | Form control by label (`<label>`, `aria-label`, `aria-labelledby`) |
| `getByText(text, options?)` | Innermost element with matching text |
| `getByPlaceholder(text, options?)` | Element by `placeholder` attribute |
| `getByAltText(text, options?)` | Element by `alt` attribute (web only) |
| `getByTitle(text, options?)` | Element by `title` attribute (web only) |
| `locator(cssOrXpath, filter?)` | Plain CSS selector or XPath (`//`, `..`, `xpath=`) |

Rule R9: text and names match the whole text in the same case, trimmed, with runs of spaces read as one. Pass `{ exact: false }` to match a part, `{ ignoreCase: true }` to match any case, or both. A `RegExp` matches as written.

Chain locators to scope searches, pick one match with `first()`, `last()` or `nth(index)`, or narrow matches with `filter({ has, hasNot, hasText, hasNotText, visible })`, `and(other)` and `or(other)`.

```ts runnable
import { expect, test } from 'retest'

test('filters and scopes locators', async ({ page }) => {
  await page.goto('/items')
  const row = page.getByRole('listitem').filter({ hasText: /Milk/ })
  await row.getByRole('button', { name: 'Remove' }).click()
  await expect(page.getByTestId('status')).toHaveText('Removed Milk')
})
```

### Shadow DOM and frames

Every finder searches through open shadow roots automatically. Closed shadow roots stay out of reach.

Use `page.frame(locator)` or `page.frameLocator(selector)` to look inside an `<iframe>`:

```ts runnable
import { expect, test } from 'retest'

test('acts inside an iframe', async ({ page }) => {
  await page.goto('/frame')
  const panel = page.frameLocator('iframe[title="Inner panel"]')
  await panel.getByRole('button', { name: 'Confirm' }).click()
  await expect(panel.getByTestId('frame-status')).toHaveText('Confirmed')
})
```

On Chromium, full frame interactions, screenshots and layout checks are verified. On Firefox and WebKit, cross-site frame routing is verified; full frame actions and frame screenshots on Firefox and WebKit are not yet checked in the current suite.

## Actions

Actions send real browser input once and never retry after input goes out. `force: true` is refused under rule R7.

- Navigation: `page.goto(url, { waitUntil?, referer?, timeout? })`, `page.reload()`, `page.goBack()`, `page.goForward()`.
- Pointer: `click(options?)`, `dblclick(options?)`, `hover(options?)`, `tap(options?)` (touch targets only), `dragTo(target, { steps?, timeout? })`, plus viewport pointer calls on `page.mouse` ([Mouse](reference/test-api.md#mouse)).
- Typing and keys: `fill(value)`, `clear()`, `press(key, { delay? })`, `pressSequentially(value, { delay? })`, `focus()`, `blur()`, `page.keyboard.press/down/up/type/insertText`. Keys on `page.keyboard` go wherever the focus is: Tab moves into a frame and out again, and text typed there reaches the frame's field.
- Forms and scrolling: `select(choice)` / `selectOption(choice)`, `check()`, `uncheck()`, `setChecked(boolean)`, `scroll({ x, y })`, `scrollIntoViewIfNeeded()`.
- Clock, API requests, cookies and storage: `page.clock` fakes page timers ([Fake clock](reference/test-api.md#fake-clock)), `page.request` / `page.context().request` send HTTP requests with context cookies ([API requests](reference/test-api.md#api-requests)), and `page.context().cookies()`, `addCookies()`, `clearCookies()`, `storageState()`, `setStorageState()`, `page.localStorage` and `page.sessionStorage` read and write browser state ([Cookies and storage](reference/test-api.md#cookies-and-storage)).
- Reads and waits: `page.url()`, `page.title()`, `page.waitForURL()`, `page.waitForLoadState()`, `page.waitForTimeout()`, `locator.waitFor()`, element reads (`textContent`, `innerText`, `inputValue`, `getAttribute`, `count`, `isVisible`, `isHidden`, `isEnabled`, `isDisabled`, `isEditable`, `isChecked`, `boundingBox`, `all`, `allTextContents`, `allInnerTexts`), and page reads by selector (`page.textContent(selector)` and the others).

Checks on values returned from element reads run in the test process and do not count as page checks under rule R2. Assert directly on the locator with `expect(locator)` so Retest retries the look.

### Drag and drop

```ts runnable
import { expect, test } from 'retest'

test('drags a card to another column', async ({ page }) => {
  await page.goto('/drag')
  await page.getByTestId('card').dragTo(page.getByTestId('done-column'))
  await expect(page.getByTestId('drag-status')).toHaveText('Dropped card')
})
```

Drag and drop is checked on Chromium, Firefox, WebKit and Electron.

## Files, dialogs and popups

Unexpected dialogs and file pickers fail the action or test under rule R8. Wrap the triggering action or arm a wait beforehand with `page.waitForEvent()`.

```ts runnable
import { expect, test } from 'retest'

test('uploads a file and answers a dialog', async ({ page }) => {
  await page.goto('/files')
  await page.getByLabel('Attachment').setInputFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    content: 'hello',
  })
  await expect(page.getByTestId('upload-status')).toHaveText('Uploaded notes.txt')

  await page.goto('/dialogs')
  const dialog = await page.dialog(() => page.getByRole('button', { name: 'Delete' }).click())
  expect(dialog.message).toBe('Delete this item?')
  await dialog.accept()
  await expect(page.getByTestId('dialog-status')).toHaveText('Deleted')
})
```

```ts runnable
import { expect, test } from 'retest'

test('drives a popup window', async ({ page }) => {
  await page.goto('/popup')
  const help = await page.popup(() => page.getByRole('link', { name: 'Help' }).click())
  await expect(help.getByRole('heading', { name: 'Help center' })).toBeVisible()
  await help.close()
})
```

- File inputs: `setInputFiles(path | { name, mimeType?, content | buffer } | list)`. Pass `[]` to clear.
- File pickers: `const chooser = await page.fileChooser(() => trigger.click()); await chooser.setFiles(...)`.
- Downloads: `const download = await page.download(() => link.click())`, then `download.suggestedFilename`, `await download.path()`, `await download.saveAs(path)`. Downloads holding a secret value are removed and not kept. An `expect()` that runs after the download arrives, such as one on the file's name or text, counts as a check under rule R2.
- Event waits: `page.waitForEvent('dialog' | 'popup' | 'filechooser' | 'download')` works before an action. For a dialog, start the click without awaiting it, accept or dismiss the dialog, then await the click.

## Matchers

Locator and page matchers retry in Retest's own process until they pass or time out. Add `.not` to assert the opposite, or use `expect.soft()` to collect multiple failures in one test.

- Visibility and state: `toBeVisible()`, `toBeHidden()`, `toBeAttached()`, `toBeEnabled()`, `toBeDisabled()`, `toBeEditable()`, `toBeChecked()`, `toBeEmpty()`, `toBeFocused()`, `toBeInViewport()`, `toBeLoaded()`.
- Content and attributes: `toHaveText()`, `toContainText()`, `toHaveValue()`, `toHaveCount()`, `toHaveAttribute()`, `toHaveClass()`, `toHaveCSS()`, `toHaveId()`.
- Page: `expect(page).toHaveURL(url | RegExp | URLPattern)`, `expect(page).toHaveTitle(title | RegExp)`, `expect(page).toHaveSent(request)` ([Requests the page sent](#requests-the-page-sent)).
- Layout (checked on Chromium; Firefox and WebKit not yet checked): `not.toOverlap(other)`, `not.toOverflowViewport()`, `not.toHaveClippedText()`, `not.toScrollHorizontally()`, `not.toBeMisaligned(edge, { with? })`.
- Screenshots: `expect(page).toHaveScreenshot('name')` and `expect(locator).toHaveScreenshot('name', { mask?, maxDiffPixels?, maxDiffPixelRatio?, threshold?, animations?, caret?, scale? })`. Update baselines with `retest run --update-screenshots`.
- ARIA trees: `expect(locator).toMatchAriaSnapshot(tree | 'name')` and `expect(page).toMatchAriaSnapshot(tree | 'name')`. The whole tree must match. Write baselines with `retest run --update-snapshots`. A locator in a phone or Mac app takes it too, its tree built from the app's accessibility tree ([ARIA snapshots on phones and Mac apps](phones-and-desktop.md#aria-snapshots-on-phones-and-mac-apps)).
- Values and polling: `toBe`, `toEqual`, `toStrictEqual`, `toContain`, `toContainEqual`, `toMatch`, `toMatchObject`, `toHaveLength`, `toHaveProperty`, `toBeGreaterThan`, `toBeCloseTo`, `toBeInstanceOf`, `toThrow`, and `expect.poll(fn)`.

```ts runnable
import { expect, test } from 'retest'

test('checks layout properties', async ({ page }) => {
  await page.goto('/layout')
  await expect(page.getByTestId('save-btn')).not.toOverlap(page.getByTestId('help-link'))
  await expect(page.getByTestId('price')).not.toOverflowViewport()
  await expect(page).not.toScrollHorizontally()
})
```

### Requests the page sent

`expect(page).toHaveSent(request)` checks the requests a page sent since it opened, those of hooks and `page.goto()` included. `expect(page.context()).toHaveSent(request)` checks every page of the context, popups included.

- `url` is required. A string that starts with `/`, such as `/api/cart`, is matched with the request's path, on any origin. Any other string is matched with its origin and path. Either may be a glob, as `page.route()` reads it. A string `url` never holds the query: name it in `query`. A `RegExp` is searched for in the whole address.
- `method`: one method or a list, in any case.
- `query` and `headers`: each one you name must match. Header names match in any case. Headers the browser adds, such as `cookie`, are seen once the answer came.
- `body`: an object matches the parts it names in a JSON body, and a list in it matches whole and in order. A string must equal the whole body. A `RegExp` is searched for in it. A body longer than 64 KB is cut, so an object or a string cannot match it, and a miss says so.
- `status`: a number or a list. The check then waits for the answer.
- `times`: the exact count. Without it, one request or more passes.

The check waits and looks again, as other checks do. With `times`, it passes when the count is reached and fails once the count is passed. A request that comes after the check passed is not counted, so check after the page shows the result. `.not` judges the requests sent so far and does not wait for a request that was never sent. With `status` or `headers`, `.not` waits up to its timeout for the answer of a request that meets every other part. `retest verify` reports a check that a request sent before the step already met.

A secret matches by its value, and every message shows it as `{{name}}`. The `authorization` header that `httpCredentials` sends shows as the password's `{{name}}` too. On a miss, the message lists up to three requests closest to the one asked for, and says when a request failed. `expect(popup)` sees only what the popup sent after Retest had its page, so use `expect(page.context())` for a popup's first request. On a phone or a Mac app, the check fails as `unsupported`. Checked on Chromium, Firefox and WebKit. Electron is not yet checked.

```ts runnable
import { expect, test } from 'retest'

test('loads the tasks once', async ({ page }) => {
  await page.goto('/api-view')
  await expect(page).toHaveSent({ method: 'GET', url: '/api/tasks', status: 200, times: 1 })
  await expect(page).not.toHaveSent({ method: 'POST', url: '/api/tasks' })
})
```

`retest verify` counts it as a check. `network-fail` fails it only when it names a `status`.

## Secrets and inboxes

Declare secrets in `retest.config.ts` with `env('VAR_NAME')` or an async function. Type them with `secret('name')`:

```ts
await page.getByLabel('Password').fill(secret('password'))
```

- The test process never receives the secret value. Retest types it only on allowed origins (`baseUrl` origins and `secretOrigins`) and writes `{{password}}` in events, logs and reports.
- An `env()` secret that is missing, empty or shorter than 4 characters stops the run with exit 2 before any test.
- Secrets work alongside `page.route()` and `context.route()` wherever Retest's guard on typing reaches the field's document.
- Retest keeps full recordings and step pictures during sign-in. Writing a secret as `{{name}}` covers text only, not a secret the app draws on screen.
- After a secret is typed into a field that shows its text, AI checks and agents get no picture of that session ([the guard on pictures](rules.md#r1-secret-stays-out)).

For email verification flows, declare `inboxes` in config and read messages with `inbox('name').latest({ subject? })`, then pass `message.code` to `fill()` and `message.link()` to `goto()`. Hold a lock (`{ locks: ['inbox'] }`) so parallel tests do not consume each other's messages. Reading messages and typing `message.code` are checked on Chromium, Firefox and WebKit. Typing a one-time code leaves the guard on pictures off. Opening `message.link()` with `goto()` is checked on Chromium; Firefox and WebKit are not yet checked.

## Mocked responses

Intercept requests with data responses or network errors using `page.route()` or `page.context().route()`:

```ts runnable
import { expect, test } from 'retest'

test('mocks an API response', async ({ page }) => {
  await page.route('**/api/tasks', {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify([{ title: 'Stubbed task' }]),
  })
  await page.goto('/api-view')
  await expect(page.getByTestId('api-result')).toHaveText('Stubbed task')
  await page.unroute('**/api/tasks')
})
```

- Patterns accept Playwright globs, `RegExp` or `URLPattern`. Responses accept `{ status?, headers?, contentType?, body? }` or `{ abort }`.
- A route answers every method. Pass `{ method: 'POST' }` as the third argument to answer that method alone. A request of another method goes on as if the route were not there.
- Checked on Chromium, Firefox and WebKit, including cross-site frames. WebKit refuses made-up 3xx redirects by name. Electron mocked responses are not yet checked.
- A test whose every page check reads a page whose main document came from a route triggers an R2 warning; route data requests, not the page under test.

## AI checks

Ask a configured judge to evaluate captured evidence against a written requirement with `test.evaluate()`:

```ts
await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
await test.evaluate({
  requirement: 'The confirmation message clearly names the saved task.',
  evidence: { capture: 'screenshot' },
})
```

- Configure judges under `evaluation` in `retest.config.ts`, using `retest/evaluation/ai-sdk` (optional peers: `ai` plus `@ai-sdk/anthropic`, `@ai-sdk/openai` or `@ai-sdk/azure`) or a custom `EvaluatorFactory`.
- Evidence supports `{ capture: 'screenshot' }`, `{ text }`, `{ recording: { step | lastMs } }` and `{ diagnostics }`.
- A model can fail a test, or leave it `inconclusive`, but never counts as a page check (R3). Pair every AI check with a deterministic `expect()` on the page.

## TypeScript and imports

Retest loads ES modules (`.ts`, `.mts`, `.js`, `.mjs`) directly through Node's TypeScript transformer, resolves extensionless relative imports and `tsconfig.json` `paths` aliases, and requires `import type` for type-only imports. CommonJS test files, JSX and decorators fail at load time.
