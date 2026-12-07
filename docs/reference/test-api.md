# Test API reference

After this page you can look up exact signatures, options, edge cases and refused Playwright members for `.retest.ts` test files.

## Test declarations

- `test(name, options?, fn)`: `options` accepts `{ apps?, tags?, state?, locks?, timeout?, raw? }`.
- `test.describe(name, options?, fn)`: inherits `apps`, `tags`, `state` and `locks` into nested tests.
- `test.setup(state, options?, fn)`: top-level setup using one app; saves cookies, `localStorage` and IndexedDB under `state`.
- `test.for(rows)(name, options?, fn)`: expands one test per row; `$key` interpolates `row.key`.
- `test.beforeEach(fn)` and `test.afterEach(fn)`: per-test hooks (outermost-first before, innermost-first after).
- `test.step(name, fn)`: named step returning `fn`'s value (`{ timeout }` and `{ box }` are refused).
- `test.skip`, `test.describe.skip`, `test.only`, `test.describe.only`.

## Locators

Available on `page`, frames and locators (chaining narrows matches inside the parent match):

- `getByTestId(id | RegExp)`: exact match on `data-testid` (or `testIdAttribute`), or `RegExp` search (web only).
- `getByRole(role, { name?, exact?, description?, checked?, disabled?, expanded?, includeHidden?, level?, pressed?, selected? })`: extra options beyond `name` and `exact` are web only. Table rows match by joined cell text.
- `getByLabel(text | RegExp, { exact? })`: form controls and labelled file inputs.
- `getByText(text | RegExp, { exact? })`: innermost elements matching text (skips `script`, `style`, `template`, `noscript`).
- `getByPlaceholder(text | RegExp, { exact? })`: matches the `placeholder` attribute.
- `getByAltText(text | RegExp, { exact? })` and `getByTitle(text | RegExp, { exact? })`: web only.
- `locator(selector, { has?, hasNot?, hasText?, hasNotText? })`: plain CSS or XPath (`//`, `..`, `xpath=`). Filter options are web only.
- `filter({ has?, hasNot?, hasText?, hasNotText?, visible? })`, `and(other)`, `or(other)`: web only; nested one level deep, same page and frame.
- `first()`, `last()`, `nth(index)`: negative index counts from the end.
- `page.frame(locator)` and `frameLocator(selector)`: look inside an `<iframe>` or `<frame>` (nestable).

Matching rules (R9): strings trim whitespace, collapse internal whitespace runs to one space, and match whole and case-sensitive unless `exact: false`. `RegExp` searches anywhere in the trimmed text and cannot be paired with `exact`. Every finder traverses open shadow roots automatically; closed shadow roots stay unreachable.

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

## Reads and waits

All run in Retest's own process, redact known secrets, wait out in-flight navigations, and refuse reading password or secret-filled fields under R1:

- Page: `page.url()` (sync, whole redacted URL), `await page.title()`, `page.waitForURL(glob | RegExp | URLPattern, { waitUntil?, timeout? })`, `page.waitForLoadState('domcontentloaded' | 'load' | 'networkidle', { timeout? })`, `page.waitForTimeout(ms)`.
- Element (wait for 1 match): `textContent()`, `innerText()`, `inputValue()`, `getAttribute(name)`, `isEnabled()`, `isChecked()`, `boundingBox()`, `waitFor({ state?: 'visible' | 'attached' | 'detached' | 'hidden', timeout? })`.
- Element (immediate): `count()`, `isVisible()`, `allTextContents()`, `all()`.

## Files, dialogs, popups and routes

- `locator.setInputFiles(files)`: path (relative to calling test file), `{ name, mimeType?, content | buffer }`, array, or `[]` to clear. Content uploads capped at 50 MiB total per call; folders refused.
- `page.fileChooser(action, { timeout? })` returns `{ multiple, setFiles(files) }`.
- `page.download(action, { timeout? })` returns `{ suggestedFilename, path({ timeout? }), saveAs(path) }`. Downloads containing a known secret are deleted and withheld.
- `page.dialog(action, { timeout? })` returns `{ type, message, defaultValue, accept(text?), dismiss() }`.
- `page.popup(action, { timeout? })` returns a new `Page` handle (`popup.close()` closes it).
- `page.waitForEvent('dialog' | 'popup' | 'filechooser' | 'download', { timeout? })`: arm before the triggering action; predicates refused under R6.
- `page.route(pattern, answer)`, `page.unroute(pattern)`, `page.unrouteAll()`, `page.context().route/unroute/unrouteAll()`:
  - `pattern`: Playwright glob (relative paths resolve against `baseUrl`), `RegExp` or `URLPattern`.
  - `answer`: `{ status?, headers?, contentType?, body? }` or `{ abort }` (`aborted`, `accessdenied`, `addressunreachable`, `blockedbyclient`, `blockedbyresponse`, `connectionaborted`, `connectionclosed`, `connectionfailed`, `connectionrefused`, `connectionreset`, `failed`, `internetdisconnected`, `namenotresolved`, `timedout`).

## Secrets and inboxes

- `secret(name)`: passes only the name to Retest; prints as `{{name}}`.
- `inbox(name).latest({ subject?, timeout? })`: polls the configured mailbox for the newest unread message since test start (`{ subject, from, text, receivedAt, code, links, link(n | { path }) }`). Codes and token links are redacted as `{{code}}` and `{{link:1}}` and restricted to allowed origins.

## Refused Playwright members

Every Playwright 1.65.1 member Retest omits fails as `unsupported` by name (and in TypeScript) with a pointer to the Retest alternative or `{ raw: true }` and `page.raw()`:

- **Page:** `evaluate`, `evaluateHandle`, `waitForFunction`, `addInitScript`, `addScriptTag`, `exposeFunction`, `exposeBinding`, `waitForRequest`, `waitForResponse`, `routeWebSocket`, `routeFromHAR`, `setContent`, `request`, `setExtraHTTPHeaders`, `mouse`, `touchscreen`, `addLocatorHandler`, `removeLocatorHandler`, `bringToFront`, `dragAndDrop`, `clock`, `pdf`, `screenshot`, `opener`, `content`, `emulateMedia`, `frames`, `mainFrame`, `workers`, `waitForSelector`, `waitForNavigation`, `on`/`once`/`off`/`addListener`, `localStorage`, `consoleMessages`, and selector-string actions (`page.click(sel)`, etc.).
- **Locator:** `evaluate`, `evaluateAll`, `evaluateHandle`, `elementHandle`, `elementHandles`, `highlight`, `screenshot`, `type`, `isHidden`, `isDisabled`, `isEditable`, `innerHTML`, `allInnerTexts`, `dispatchEvent`, `drop`, `contentFrame`, `page`.
- **Frame locator:** `first`, `last`, `nth`, `owner`.
- **Context:** `pages`, `request`, `cookies`, `addCookies`, `clearCookies`, `setExtraHTTPHeaders`, `grantPermissions`, `clearPermissions`, `routeFromHAR`, `routeWebSocket`, `addInitScript`, `exposeFunction`, `exposeBinding`, `on`/`once`/`off`, `newPage`, `storageState`, `close`, `tracing`.
- **Test, download and chooser:** `test.beforeAll`, `afterAll`, `extend`, `use`, `fixme`, `fail`, `slow`, `info`, `test.describe.configure`, `test.step.skip`; `download.url/failure/cancel/createReadStream/delete/page`; `chooser.element/page/isMultiple`.
