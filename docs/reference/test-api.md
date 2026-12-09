# Test API reference

After this page you can look up exact signatures, options, edge cases and refused Playwright members for `.retest.ts` test files.

## Test declarations

- `test(name, options?, fn)`: `options` accepts `{ apps?, tags?, state?, locks?, timeout?, raw? }`.
- `test.describe(name, options?, fn)`: inherits `apps`, `tags`, `state` and `locks` into nested tests.
- `test.setup(state, options?, fn)`: top-level setup using one app; saves cookies, `localStorage` and IndexedDB under `state`.
- `test.for(rows)(name, options?, fn)`: expands one test per row; `$key` interpolates `row.key`.
- `test.beforeEach(fn)` and `test.afterEach(fn)`: per-test hooks (outermost-first before, innermost-first after).
- `test.beforeAll(fn)` and `test.afterAll(fn)`: once-per-block hooks in each target's process.
- `test.extend<Added>(fixtures)`: returns a `test` with per-test fixtures.
- `test.step(name, fn)`: named step returning `fn`'s value (`{ timeout }` and `{ box }` are refused).
- `test.skip`, `test.describe.skip`, `test.only`, `test.describe.only`.

### Block hooks and fixtures

`test.beforeAll(fn: () => void | Promise<void>)` and `test.afterAll(fn: () => void | Promise<void>)` run once in each target's process.
A block on three targets runs each hook three times.
`beforeAll` runs before the block's first test, outer blocks first.
`afterAll` runs when the next test outside the block starts, or at process close, inner blocks first.
Both take no arguments.
Passing a parameter fails collection and points to `test.beforeEach()` or `test.afterEach()`.

```ts runnable
import { expect, test } from 'retest'

let seeded = ''

test.describe('tasks', (test) => {
  test.beforeAll(async () => {
    seeded = 'Release checklist'
  })
  test.afterAll(async () => {
    seeded = ''
  })

  test('saves the seeded task', async ({ page }) => {
    await page.goto('/')
    await page.getByLabel('Title').fill(seeded)
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
  })
})
```

- A failing `beforeAll` fails every test in the block without running its body.
- A recorded failure also stops later `beforeAll` hooks in that block.
- The block's `afterAll` hooks still run when the block ends.
- A failing `afterAll` fails the file, between tests and at close, so the run does not exit 0.
- Its failure reads `<file> threw an error while no test was running: test.afterAll() of "<block>" failed: ...` (or `of the file` at the top level).
- The next test runs and is judged on its own.
- At process close, `afterAll` gets the test timeout.
- If the process ends first, the result and terminal say `test.afterAll() of "<block>" did not finish: the process for <file> ended first.`
- Repeats (`--repeat-each`) of a block's tests share one `beforeAll` and one `afterAll` on each target.
- `beforeAll` and `afterAll` run once across a test's retries, and their failures trigger no retries ([Retries](../run.md#retries)).
- A share (`--shard`) runs only the block hooks of its own files.
- Block hooks do not run around `test.setup()`.
- For how locks cover `beforeAll` and `afterAll`, see [Locks](../run.md#locks).

`base.extend<Added>(fixtures)` returns a `test` whose tests and hooks receive those fixtures beside their pages.
Each fixture is a value other than a function, or an async function `(fixtures, use) => Promise<void>`.
Retest sets up a fixture the first time a test or hook names it in `{ ... }`.
Code after `await use(value)` runs after `afterEach` hooks, last set up first, even when a test fails.

```ts runnable
import { expect, test as base } from 'retest'

type TaskForm = { save(title: string): Promise<void> }

const test = base.extend<{ form: TaskForm }>({
  form: async ({ page }, use) => {
    await page.goto('/')
    await use({
      save: async (title) => {
        await page.getByLabel('Title').fill(title)
        await page.getByRole('button', { name: 'Save' }).click()
      },
    })
  },
})

test('saves a task through a fixture', async ({ form, page }) => {
  await form.save('Release checklist')
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})
```

- A fixture may override `page` or a parent fixture by naming it, such as `page: async ({ page }, use) => { ...; await use(page) }`.
- A later `extend()` may change a fixture's type.
- Checks inside a hook or fixture do not count as the test's own check ([rule R2](../rules.md#r2-must-check)).
- Common fixture errors:
  - Calling `use()` twice: `The fixture <name> called use() twice. Call it once.`
  - Returning without `use()`: `The fixture <name> returned without calling use(). Call await use(value) once the value is set up.`
  - Options tuple: `The fixture <name> is written as [function, options]. Retest has no fixture options, such as scope: 'worker', auto or option. Pass the function alone.`
  - Unreadable parameter (such as `(context) =>` or `{ ...rest }`): `Retest could not read the names this function takes. Write its first parameter as { page, list }, with plain names.`
  - Unknown name: `There is no fixture or page named <name>. The fixtures and pages here are ...`
  - Cycle: `The fixture <name> needs itself: ... Remove one of these uses.`
- Limits: no worker-scoped fixtures, `auto` or `option`.
- Limits: no typed top-level fixture needing a second app's page, and pass `<{ ... }>` for typed fixtures.
- Limits: a function value for a fixture must go through `use()`.

## Locators

Available on `page`, frames and locators (chaining narrows matches inside the parent match):

- `getByTestId(id | RegExp)`: exact match on `data-testid` (or `testIdAttribute`), or `RegExp` search (web only).
- `getByRole(role, { name?, exact?, ignoreCase?, description?, checked?, disabled?, expanded?, includeHidden?, level?, pressed?, selected? })`: extra options beyond `name`, `exact` and `ignoreCase` are web only. Table rows match by joined cell text.
- `getByLabel(text | RegExp, { exact?, ignoreCase? })`: form controls and labelled file inputs.
- `getByText(text | RegExp, { exact?, ignoreCase? })`: innermost elements matching text (skips `script`, `style`, `template`, `noscript`).
- `getByPlaceholder(text | RegExp, { exact?, ignoreCase? })`: matches the `placeholder` attribute.
- `getByAltText(text | RegExp, { exact?, ignoreCase? })` and `getByTitle(text | RegExp, { exact?, ignoreCase? })`: web only.
- `locator(selector, { has?, hasNot?, hasText?, hasNotText?, ignoreCase? })`: plain CSS or XPath (`//`, `..`, `xpath=`). Filter options are web only.
- `filter({ has?, hasNot?, hasText?, hasNotText?, ignoreCase?, visible? })`, `and(other)`, `or(other)`: web only; nested one level deep, same page and frame.
- `first()`, `last()`, `nth(index)`: negative index counts from the end.
- `page.frame(locator)` and `frameLocator(selector)`: look inside an `<iframe>` or `<frame>` (nestable).

Matching rules (R9): strings drop zero-width spaces and soft hyphens, trim whitespace and collapse internal whitespace runs to one space. They match the whole text in the same case. `exact: false` matches a part, and `ignoreCase: true` any case; pass both for a part in any case. In a filter, `ignoreCase` reads `hasText` and `hasNotText`. A `RegExp` searches anywhere in the trimmed text and takes neither option. Every finder traverses open shadow roots automatically; closed shadow roots stay unreachable.

## Actions and pointer options

- `page.goto(url, { waitUntil?, referer?, timeout? })`: `waitUntil` is `'commit' | 'domcontentloaded' | 'load' | 'networkidle'`.
- `page.reload({ waitUntil?, timeout? })`, `page.goBack({ waitUntil?, timeout? })`, `page.goForward({ waitUntil?, timeout? })`: no history entry passes with `stayed: true`.
- `page.setViewportSize({ width, height })`, `page.setDefaultTimeout(ms)`, `page.setDefaultNavigationTimeout(ms)`, `page.close()` (runs `beforeunload` handlers; only valid on popups).
- `locator.click(options?)`, `dblclick(options?)`, `hover(options?)`, `check(options?)`, `uncheck(options?)`, `setChecked(boolean, options?)`, `tap(options?)`:
  - `button`: `'left' | 'right' | 'middle'` (`click`, `dblclick`).
  - `modifiers`: array of `'Shift' | 'Control' | 'Alt' | 'Meta' | 'ControlOrMeta'` (`click`, `dblclick`, `hover`).
  - `position`: `{ x, y }` CSS pixels from padding box top-left (`click`, `dblclick`, `hover`, `check`, `uncheck`, `tap`).
  - `clickCount`: 1 to 3 (`click`).
  - `delay`: 0 to 10000 ms (`click`, `dblclick`, `press`).
  - Refused options: `force` (R7), `trial`, `noWaitAfter`, `signal`, `steps` (on click), `scroll`.
- `locator.fill(value | secret(), { timeout? })`: types text or `secret()` into text, textarea or `contenteditable` fields and verifies the field accepted it. Sets `date`, `time`, `datetime-local`, `month`, `week`, `range` and `color` inputs by script (`input: 'script'`, R7 exception) and reads back the value.
- `locator.clear({ timeout? })`: `fill('')` recorded as `clear`.
- `locator.press(key, { delay?, timeout? })` and `page.keyboard.press(key, { delay? })`: named keys (`Enter`, `Tab`, `Escape`, `Backspace`, `Delete`, `Space`, arrows, `Home`, `End`, `PageUp`, `PageDown`), single characters, US key codes (`F1` to `F12`, `Insert`, `KeyA` to `KeyZ`, `Digit0` to `Digit9`, numpad, media keys), and modifier shortcuts (`ControlOrMeta+K`).
- `locator.pressSequentially(value | secret(), { delay?, timeout? })`, `page.keyboard.down(key)`, `up(key)`, `type(text, { delay? })`, `insertText(text)`. Keyboard methods refuse `secret()` under R1 because they name no field.
- `locator.select(choice)` and `locator.selectOption(choice)`: chooses `<select>` options via keyboard by label, `{ value }`, `{ label }`, `{ index }` or list (`<select multiple>`); `selectOption` returns chosen values.
- `locator.focus({ timeout? })` (under R7: must be visible, enabled, uncovered and retain focus), `locator.blur({ timeout? })`, `locator.scrollIntoViewIfNeeded({ timeout? })`.
- `locator.scroll({ x?, y? })` and `page.scroll({ x?, y? })`: mouse wheel in CSS pixels.
- `locator.dragTo(target, { steps?, timeout? })`: `steps` 1 to 100 (default 5); supports HTML drag events and mouse drags. Cross-frame and touch drags are refused.

### Mouse

`page.mouse` offers `move(x, y, { steps? })`, `down({ button?, clickCount? })`, `up({ button?, clickCount? })`, `click(x, y, { button?, clickCount?, delay? })`, `dblclick(x, y, { button?, delay? })` and `wheel(deltaX, deltaY)`.
Points are CSS pixels in the viewport, and `mouse.down()` presses at the last point a `page.mouse` call gave (or `0, 0` before any point call).

```ts
await page.mouse.move(20, 30)
await page.mouse.down()
await page.mouse.up()
await page.mouse.click(40, 50)
await page.mouse.dblclick(60, 70)
await page.mouse.wheel(0, 120)
```

- Rule R7: Retest refuses a point outside the viewport before any input (`Refused: R7 real-input`, naming the viewport size).
- Rule R7: Retest refuses a press (`down`, `click`, `dblclick`) on a frame before any input (`Refused: R7 real-input`), pointing to a locator inside `page.frameLocator()`.
- A point names no element, so a press on a covered or disabled element is not refused.
- For a press, the guard checks only that the page heard it.
- `move`, `up` and `wheel` go unguarded, and their steps say `went unguarded: Retest's guard on input does not judge a mouse move, a release or a wheel`.
- Step lines print as `page.mouse.click(40, 50)` and `page.mouse.wheel(0, 120)`.
- On Electron, `page.mouse` is refused (`Retest does not support page.mouse in an Electron app yet. Click an element with a locator's click().` in TypeScript; `Not supported: mouse` at run time).

### Fake clock

`page.clock` offers `install({ time? })`, `fastForward(ticks)`, `runFor(ticks)`, `pauseAt(time)`, `resume()`, `setFixedTime(time)` and `setSystemTime(time)`.
Install the clock before the page's scripts run, because `runFor()` and `fastForward()` do not fail before `install()`.
Retest's own waits and recorded durations stay in real time.

```ts
await page.clock.install({ time: new Date('2031-06-01T09:00:00Z') })
await page.goto('/')
await page.clock.runFor(60_000)
```

- An invalid `Date` fails as `usage`: `page.clock.<method>() received an invalid Date. Check the date you passed.`
- A call without a time fails as `usage`: `Could not call page.clock.<method>(): give the call a time.`
- A time Playwright refuses, such as one in the past, fails as `usage`: `Could not call page.clock.<method>(...): <reason>. Check the time given to the clock.`
- Step lines print as `page.clock.install(1938070800000)` and `page.clock.runFor(60000)`.
- On Electron, `page.clock` is refused (`Retest does not support page.clock in an Electron app yet. Use page.clock on a browser's page.` in TypeScript; `Not supported: clock` at run time).

### API requests

`page.request` and `page.context().request` offer `get`, `post`, `put`, `patch`, `delete`, `head` and `fetch(url, { method?, ... })`.
Options accept `data`, `form`, `headers`, `params`, `failOnStatusCode`, `maxRedirects` and `timeout`.
A relative URL resolves against the app's `baseUrl`, and a popup's resolves against its opener app's `baseUrl`.

```ts
const created = await page.request.post('/api/tasks', {
  data: { title: 'Milk' },
  headers: { Authorization: secret('apiToken') },
})
```

- Non-string `data` is sent as JSON, adding `content-type: application/json` unless a `content-type` header is already set.
- Each response exposes `ok()`, `status()`, `statusText()`, `url()`, `headers()`, `text()`, `json()` and `dispose()`.
- `response.body()` fails with `response.body() is not in Retest. Read the body with text() or json().`
- `response.headersArray()` fails with `response.headersArray() is not in Retest. Read the headers with headers().`
- Pass `secret()` only in `headers`, `form` or `params`.
- A secret in `data` fails as a plain `usage` error with no rule name: `page.request.post() takes a secret only in headers, form or params, not in data. Move the secret into headers, form or params.`
- Retest sends a secret only to an allowed origin, follows no redirect, and refuses secret requests in `{ raw: true }` tests.
- In responses, Retest writes a secret as `{{name}}` in header names (any letter case) and values, the body, the URL and the status text.
- Retest recognises the secret as typed, URL-encoded, and in base64 or base64url.
- Retest does not recognise a copy in another letter case outside header names, or split into parts.
- Requests share the browser context's cookies, and responses return `set-cookie` and `set-cookie2` in `headers()`.
- Failures:
  - `failOnStatusCode: true` on a non-2xx response fails as `not_actionable`, naming the URL (without query or fragment), status and status text.
  - No server at the address fails as `not_actionable`, naming the origin and stating Retest sent nothing.
  - Running out of time fails as `outcome_unknown` (rule R4), stating the request may or may not have taken effect.
  - A relative URL with no `baseUrl` fails as `usage` and asks to set `baseUrl` or pass a full URL.
- Step lines print as `page.request.post('/api/tasks')`, leaving out the URL's query and fragment.
- On Electron, `page.request` is refused (`Retest does not support page.request in an Electron app yet. Use page.request on a browser's page.` in TypeScript; `Not supported: requests` at run time).

### Cookies and storage

On Chromium, Firefox and WebKit, read and write cookies and web storage directly (refused on Electron pages and native apps):

- Context: `page.context().cookies(urls?)`, `addCookies(cookies)`, `clearCookies(options?)`, `storageState(options?)` and `setStorageState(state)`.
- Page (current origin): `page.localStorage` and `page.sessionStorage`, each with `getItem(name)`, `setItem(name, value)`, `removeItem(name)`, `clear()` and `items()`.

```ts
await page.context().addCookies([{ name: 'consent', value: 'accepted', url: 'http://127.0.0.1:4173' }])
await page.localStorage.setItem('theme', 'dark')
const state = await page.context().storageState({ path: 'states/saved.json' })
await page.context().setStorageState('states/saved.json')
```

- None of these calls takes a `secret()`, in any cookie, item, state or `storageState()` path: `<call> cannot take a secret(). Sign in once in test.setup(), and start the test from that state with { state }.`
- Any known secret returned by a read is written as `{{name}}`.
- A step names each cookie or item it gave or read, never its value: `page.context().addCookies(), 1 cookie: consent`.
- A state file `path` is read and written in the test's process, relative to the test file's folder, as `setInputFiles()` and `download.saveAs()` read theirs. An empty `path` writes no file.
- `storageState({ path })` writes the file readable by its owner alone (mode `600`), since it holds the session's cookies. Keep the file out of git.
- State file failures:
  - Missing file: `page.context().setStorageState() could not read <path>: the file is not there.`
  - Invalid JSON: `page.context().setStorageState() could not read <path>: the file is not JSON.`
  - Non-object JSON: `page.context().setStorageState() could not read <path>: the file does not hold a state object.`
  - Write failure: `page.context().storageState() could not write <path>: <reason>.`
- To start a test signed in, save a state with `test.setup()` and pass `{ state }` ([Sign-in state](../write.md#sign-in-state)).

## Reads and waits

All run in Retest's own process, write known secrets as `{{name}}`, wait out in-flight navigations, and answer on password fields and fields Retest typed a secret into:

```ts
await page.getByLabel('Password').fill(secret('password'))
expect(await page.getByLabel('Password').inputValue()).toBe('{{password}}')
```

A plain password typed without `secret()` reads as itself. A locator may hold a secret's value, and Retest writes it as `{{name}}` in every record.

- Page: `page.url()` (sync, whole redacted URL), `await page.title()`, `page.waitForURL(glob | RegExp | URLPattern, { waitUntil?, timeout? })`, `page.waitForLoadState('domcontentloaded' | 'load' | 'networkidle', { timeout? })`, `page.waitForTimeout(ms)`.
- Page by selector: `getAttribute(selector, name, options?)`, `textContent(selector, options?)`, `innerText(selector, options?)`, `inputValue(selector, options?)`, `isVisible(selector, options?)`, `isHidden(selector, options?)`, `isEnabled(selector, options?)`, `isDisabled(selector, options?)`, `isEditable(selector, options?)`, `isChecked(selector, options?)`.
- Each selector read matches `page.locator(selector)` and fails as `ambiguous` on several matches, where Playwright reads the first.
- Element (wait for 1 match): `textContent()` (returns `string`, never `null`), `innerText()`, `inputValue()`, `getAttribute(name)`, `isEnabled()`, `isDisabled()`, `isEditable()`, `isChecked()`, `boundingBox()`, `waitFor({ state?: 'visible' | 'attached' | 'detached' | 'hidden', timeout? })`.
- Element (immediate): `count()`, `isVisible()`, `isHidden()`, `allTextContents()`, `allInnerTexts()`, `all()`.
- `isVisible()` and `isHidden()` fail on several matches; `allInnerTexts()` fails if any match is not an HTML element (such as `<svg>`).

## Files, dialogs, popups and routes

- `locator.setInputFiles(files)`: path (relative to calling test file), `{ name, mimeType?, content | buffer }`, array, or `[]` to clear. Content uploads capped at 50 MiB total per call; folders refused.
- `page.fileChooser(action, { timeout? })` returns `{ multiple, setFiles(files) }`.
- `page.download(action, { timeout? })` returns `{ suggestedFilename, path({ timeout? }), saveAs(path) }`. Downloads containing a known secret are removed and not kept.
- `page.dialog(action, { timeout? })` returns `{ type, message, defaultValue, accept(text?), dismiss() }`.
- `page.popup(action, { timeout? })` returns a new `Page` handle (`popup.close()` closes it).
- `page.waitForEvent('dialog' | 'popup' | 'filechooser' | 'download', { timeout? })`: arm before the triggering action; predicates refused under R6.
- `page.route(pattern, answer, { method? })`, `page.unroute(pattern)`, `page.unrouteAll()`, `page.context().route/unroute/unrouteAll()`:
  - `pattern`: Playwright glob (relative paths resolve against `baseUrl`), `RegExp` or `URLPattern`.
  - `answer`: `{ status?, headers?, contentType?, body? }` or `{ abort }` (`aborted`, `accessdenied`, `addressunreachable`, `blockedbyclient`, `blockedbyresponse`, `connectionaborted`, `connectionclosed`, `connectionfailed`, `connectionrefused`, `connectionreset`, `failed`, `internetdisconnected`, `namenotresolved`, `timedout`).
  - `method`: one HTTP method, such as `'POST'`, in any case. The route answers that method alone. A request of another method goes on as if the route were not there.
- `expect(page).toHaveSent(request)` and `expect(page.context()).toHaveSent(request)` check the requests the page, or every page of the context, sent since the test began ([Matchers](matchers.md)).

## Secrets and inboxes

- `secret(name)`: passes only the name to Retest; prints as `{{name}}`.
- `inbox(name).latest({ subject?, timeout? })`: polls the configured mailbox for the newest unread message since test start (`{ subject, from, text, receivedAt, code, links, link(n | { path }) }`). Codes and token links are redacted as `{{code}}` and `{{link:1}}` and restricted to allowed origins.

## Refused Playwright members

Every Playwright 1.65.1 member Retest leaves out fails as `unsupported` by name (and in TypeScript).
Page, locator, frame locator, context, download and file chooser refusals read `<owner>.<member>() is not in Retest` (without `()` for properties such as `page.touchscreen` and `context.clock`).
Each names why when helpful, names the Retest alternative, and ends with `Raw Playwright access has <what>: give the test { raw: true } and call page.raw().`
Refusals on `test`, `test.describe` and `test.step` read `<owner>.<member>() is not in Retest` with any alternative and no raw-access line.
Refusals on `page.on()`, `page.once()` and `page.off()` use `Refused: R8 nothing-unasked` and point to `page.waitForEvent()` and raw access.

- **Page:** `evaluate`, `evaluateHandle`, `waitForFunction`, `addInitScript`, `addScriptTag`, `exposeFunction`, `exposeBinding`, `waitForRequest` and `waitForResponse` (use `expect(page).toHaveSent()`), `routeWebSocket`, `routeFromHAR`, `setContent`, `setExtraHTTPHeaders`, `touchscreen` (taps without naming an element; use `locator.tap()`), `addLocatorHandler`, `removeLocatorHandler`, `bringToFront`, `dragAndDrop`, `pdf`, `screenshot`, `opener`, `content`, `innerHTML` (HTML can hide typed secrets; use `toHaveText()`), `emulateMedia`, `frames`, `mainFrame`, `workers`, `waitForSelector`, `waitForNavigation`, `on`/`once`/`off`/`addListener`, `consoleMessages`, and selector-string actions (`page.click(sel)`, etc.; selector-string reads work).
- **Locator:** `evaluate`, `evaluateAll`, `evaluateHandle`, `elementHandle`, `elementHandles`, `highlight`, `screenshot`, `type`, `innerHTML` (use `toHaveText()`), `dispatchEvent`, `drop`, `contentFrame`, `page`.
- **Frame locator:** `first`, `last`, `nth`, `owner`.
- **Context:** `pages`, `clock` (not in Retest; use `page.clock` or raw access), `setExtraHTTPHeaders`, `grantPermissions`, `clearPermissions`, `routeFromHAR`, `routeWebSocket`, `addInitScript`, `exposeFunction`, `exposeBinding`, `on`/`once`/`off`, `newPage`, `close`, `tracing`.
- **Test, download, chooser and response:** `test.use`, `fixme`, `fail`, `slow`, `info`, `test.describe.configure`, `test.step.skip`; `download.url/failure/cancel/createReadStream/delete/page`; `chooser.element/page/isMultiple`; `response.body` (use `text()` or `json()`) and `response.headersArray` (use `headers()`).
- **Electron:** `page.mouse`, `page.clock`, `page.request`, `page.localStorage` and `page.sessionStorage` are refused by name (beside `page.goto()`, `page.raw()`, `route()` and `context()`).
