# Trust rules

After this page you can read every rule Retest enforces (R1 to R9), understand why a step was refused or warned, and decide when to turn strict mode off or use raw Playwright access.

Retest holds every test to nine rules. Each rule stops a test from passing while the app is broken, or stops a secret from leaving a run. Two words this page uses: a **look** is Retest reading the page to find an element and its state, and a **record** is what a run writes down (events, result and reports).

## What a refusal or warning says

When a rule stops a step, the failure has three lines: the rule id and name, what happened, and what to do. The failure keeps its class (such as `not_actionable` or `usage`) and carries `details.rule` (such as `"R7"`).

```text
Refused: R7 real-input
Could not click getByRole('button', { name: 'Pay now' }): another element, <div class="cookie-banner">, was on top of it each time Retest pressed. Retest stopped each press before the page received it.
Close what covers it first, or check that it belongs there.
```

A test that passed without proving anything gets a warning in the same form:

```text
Warning: R2 must-check
No check ran in this test.
Add an expect() on the page for what the person should see at the end.
```

A refusal outside the nine rules uses its own form: a missing driver capability starts with `Not supported:`, and a wrong call fails as `usage`.

## The nine rules

### R1 secret-stays-out

You name a secret in your test with `secret('password')`. Retest removes `env()` secret variables from the test process, types the value itself, and writes `{{password}}` in every text record.

- Retest types a secret only on allowed origins: `baseUrl` origins and `secretOrigins`, or exact bundle ids for native apps.
- Beyond the origin check, Retest refuses a secret fill in one case: it could not reach its guard on typing in the field's document. The fill fails with that reason, not with a timeout. Secrets work beside `page.route()` and `context.route()` wherever that guard reaches.
- Reads answer on password fields and on fields Retest typed a secret into: `inputValue()`, `getAttribute()`, `textContent()`, `innerText()`, `allTextContents()`, `allInnerTexts()` and page selector reads. A secret Retest knows reads as `{{name}}`. A locator may hold a secret's value, and records write it as `{{name}}`.
- Cookies and storage calls (`cookies()`, `addCookies()`, `clearCookies()`, `storageState()`, `setStorageState()`, `localStorage`, `sessionStorage`) take no `secret()`. Sign in once in `test.setup()` and start tests with `{ state }`.
- `page.request` and `page.context().request` take a secret only in `headers`, `form` or `params`. Retest sends it only to an allowed origin and follows no redirect. Responses write known secrets as `{{name}}` ([API requests](reference/test-api.md#api-requests)).
- **The guard on pictures:** a secret fill turns it on for its session before the first key. While it is on, no picture or frame of that session goes to a judge or an agent, and Retest keeps no failure picture. A failed `toHaveScreenshot()` attaches no picture. Videos and step pictures go on, for people. The failure card says so. In a recorded run, it adds that step pictures and video may show the secret.
- The guard comes off only when the driver proves the field hides its text, or that no input went out. A fill can take it off only if that fill turned it on. Otherwise it stays on until the session ends. Fields that hide their text are `<input type="password">` in browsers and Electron, except on Microsoft Edge, and secure fields on iPhone and Mac. A one-time code from an inbox does not turn the guard on ([Pictures and secrets](reference/artifacts-and-events.md#pictures-and-secrets)).

**What R1 cannot do:** R1 is not an operating-system sandbox: test code runs as your user. Retest does not hide a secret drawn on screen in videos or step pictures. The guard on pictures reads the field's kind before and after the keys. A field switched to show its text after the fill answered is not followed. An iPhone secure field shows the last typed character for a moment, and Retest counts it as hiding its text. A value the page changes before showing it, such as a card number in groups, is not recognised. Nor is a value the page shows in pieces, in separate elements, such as two buttons that each show half of it. Reads, records, trees and agent looks show it as the page shows it. A function secret is hidden only from its first read on. Text files are rewritten when the run finishes, unless the run is killed outright. The guard on typing does not reach a closed shadow root, or a cross-site frame that takes focus mid-typing. `retest inspect` does not hide a secret in its code frame; the terminal card from `retest run` does.

**To do:** fill with `secret('name')` and list allowed origins in `secretOrigins`.

### R2 must-check

A test that checked nothing on the page is never a clean pass.

- A test with no checks, or only value checks (`expect(1).toBe(1)`) or AI checks, receives a `Warning: R2 must-check`.
  A value check that runs after `page.download()` gave the test its download counts: it checks the file the page gave.
- A check inside a hook or a fixture does not count as the test's own check.
  When only a hook or a fixture checked the page, the warning reads `Only a hook or a fixture checked the page.` and `Add an expect() in the test itself.` (exit 2 in a strict run, the default).
- A forgotten `await`, two overlapping commands on one app, or a promise passed to `expect()` fails the test.
- A test also receives `Warning: R2 must-check` when every passed page check either:
  - passed because nothing matched (`toBeHidden()`, `toHaveCount(0)`, `.not.toBeVisible()`) on a locator that never matched anything during the test (such as a misspelt test id), or
  - read a page whose main document came from the test's own `page.route()` or `context.route()`.
- One real page check that avoids both keeps the test clean. Mocking API data or scripts with routes keeps the test clean (`madeUpResponses` and `madeUpDocuments` record the counts).

**A check that passed before the app answered.** A click can send a request, and a check right after it can read the page before the answer changes it.

- Retest notes the requests each input action sends: a click, tap, key press, typing, fill, check, select or drag.
  A select or `pressSequentially()` is one action, however many keys it types.
  It notes a fetch or XHR from the element's frame to that frame's own origin, with a method other than `GET`, `HEAD` or `OPTIONS`.
  The request must start between the moment Retest hands the input to the browser and 50 ms after Retest's guard has judged it.
  That time includes the browser's own wait for the element to be ready. A redirect is followed to its last hop.
- Only the requests of an app's last input action count. Each new action forgets the requests of the one before.
- When a test passes with no other warning, Retest looks for such a request that is still open on an app.
  It also needs an element check on that app that passed after the app's last input, before that request had a response.
  Otherwise nothing is waited for.
- With both, Retest waits for the answer, up to the assertion timeout and at most 1 second.
  Only a response is an answer. A request that failed or was cut off, or a page that closed, gives none, and the test passes clean.
- Then it looks again at each element check on that app that passed after the last input, letting the page change for 100 ms.
  A check that holds stays clean. One that still fails after about 150 ms gives the warning (`stale_check`).
- Page, layout and screenshot checks, popups, phone and Mac apps and raw tests are not looked at again.

```text
Warning: R2 must-check
The check toHaveText (cart.retest.ts:8) passed before the app answered POST /api/cart. After the answer: getByTestId('count') has text "1", expected "0". Compared whole text, zero-width spaces and soft hyphens dropped, ends trimmed, each run of spaces or line breaks read as one space.
Check for what the answer changes.
```

The terminal names the warning under the test as it ends. Its words come once, in the Warnings block at the end of the run.

What it costs: a test may wait up to 1 second at its end for the answer.
That happens when its last input's request is still open, and a check passed before the request had a response.
It holds for a request the input started from a worker or with `keepalive` too.

Limits:

- A request the input starts more than 50 ms after the guard judged it is not seen, such as a save that waits for typing to stop.
- A check made before the app's last input is never looked at again.
- A check that passed after the response's headers came, while its body was still on the way, is not looked at again.
- A request with no answer in 1 second is left alone, and the test passes clean.
- A check of something shown only while the app works, such as a spinner, a "Saving" text or a clock, gets the warning when the answer changes it.
  After such a check, check what the answer changes.

**To do:** add an `expect()` on what a person sees on the page, check that an element appeared before checking it disappeared, check for what an action's answer changes, and `await` every call.

### R3 no-model-decides

A model never acts on the page and never passes a test.

An AI check (`test.evaluate`) can fail a test or leave it `inconclusive`, but a passed AI check is not a page check. A test whose only checks are AI checks gets R2's warning ("Nothing in this test checked the page.").

**To do:** pair AI checks with deterministic page assertions such as `toHaveText()` or `toBeVisible()`.

### R4 unfinished-is-not-a-pass

Work Retest could not finish, such as a lost browser or an input whose delivery is uncertain, never counts as a pass.

- Once an action is handed to Playwright, a lost browser or timeout after input may have gone ends `outcome_unknown` (never retried).
- An action still running when the test body ends fails the test as `outcome_unknown`.
- A test that never ran ends `not_run`, never `passed`.
- For an app with `start`, Retest asks the app's `ready` address again after each test, with a 1 s limit. No answer ends the test as not finished: class `session_lost`, label `Server lost`, exit 2 (or exit 1 if another test failed). An app with only `baseUrl` is not asked between tests.

**To do:** inspect whether input arrived, fix what stopped the run, and rerun the test.

### R5 failure-is-final

A failure is never removed from the record and never becomes a pass.

Not a retry, not a later passing check, not a `try/catch` in the test, and not an action inside `expect.poll()`. A failed check caught by test code still fails the test. A failure the test caught keeps its check message, carries `details.rule: "R5"`, and prints the card note "R5 failure-is-final: the test caught this failure. A caught failure still fails the test." A test that fails and then passes on a retry is unsteady, never passed. Its result keeps its first failure, and its events keep every attempt.

**To do:** let failures stand and fix the cause.

### R6 runner-judges

Only Retest's own process decides whether a check passed, on a look it took itself.

- Predicate functions that let test code judge a check are refused (`toHaveURL(fn)`, `waitForURL(fn)`, `waitForEvent(..., { predicate })`).
- Page-script calls (`page.evaluate()`, `evaluateHandle()`, `waitForFunction()`, `addInitScript()`, `addScriptTag()`, `exposeFunction()`, `exposeBinding()`, and locator `evaluate()`, `evaluateAll()`, `evaluateHandle()`) are refused because a script skips real input (R7) and lets the test judge the page (R6).
- A forged pass from the test process, or a command sent after the test ended, is refused and ends the test with `test_error`.

**To do:** pass expected values, strings, `RegExp` or `URLPattern`, not predicate functions.

### R7 real-input

Clicks and keys go through real browser input on elements a person can reach. On a touch screen, a click is a tap.

Retest refuses or stops:

- `force: true` on any action.
- Keys sent to a hidden or disabled element, or `focus()` on a hidden, disabled, covered or non-focusable element.
- Input to a field that drops keyboard focus, or clicks/presses/hovers intercepted by a covering element (stopped by Retest's input guard before page listeners hear them).
- A `page.mouse` call at a point outside the viewport, and a press (`down`, `click`, `dblclick`) at a point over a frame.
  The guard does not judge `move`, `up` and `wheel`, and their steps say so ([Mouse](reference/test-api.md#mouse)).
- Values set by script, except two named exceptions recorded with `input: 'script'`: date/time/month/week/range/colour fields (which lack a portable keyboard flow) and clearing a file input. `setInputFiles()` also sets hidden `<input type="file">` controls and dispatches real browser `input` and `change` events.
- Page-script calls (`page.evaluate()`, `evaluateHandle()`, `waitForFunction()`, `addInitScript()`, `addScriptTag()`, `exposeFunction()`, `exposeBinding()`, and locator `evaluate()`, `evaluateAll()`, `evaluateHandle()`), because a script skips real input (R7) and lets the test judge the page (R6).

A click or fill whose element stays covered, hidden, disabled, read-only, inert or moving until timeout fails as `not_actionable` (Playwright's actionability wait), without naming R7 unless the input guard stopped a press.

**What R7 cannot do:** if no guard answers in a document, the step is marked `unguarded` and counted in `unguardedSteps` (does not fail strict runs). On WebKit, hostile opener code running synchronously during `window.open` on the same site can tamper with the popup before the guard runs; ordinary apps do not do this.

**To do:** wait for the element a person uses, or close what covers it.

### R8 nothing-unasked

A dialog, file picker or window nobody waited for never passes silently.

- An unexpected dialog or file picker during an action fails that action (Retest dismisses the dialog or closes the picker, and accepts unexpected `beforeunload` so navigation finishes). One opening after the last action fails the test.
- A popup window is kept only when a click, tap or key from Retest went to that page within the previous 5 seconds (one window per input). Other windows are closed and logged. Windows an Electron app opens itself are kept.

**What R8 cannot do:** a window closed by Retest has already made its initial navigation request once.

**To do:** handle expected dialogs, pickers and windows with `page.dialog()`, `page.fileChooser()`, `page.popup()` or `page.waitForEvent()`.

### R9 whole-text

Names and text in Retest locators match the whole text, in the same case, unless the test asks otherwise.

- `getByText('Saved')` matches `"Saved"`. It never matches `"Not saved"` or `"saved"`.
- Two options each change one thing. `exact: false` matches a part and keeps the case. `ignoreCase: true` matches any case and keeps the whole text. Pass both for a part in any case.
- Playwright makes `exact: false` a part match in any case, and so do other test runners. Retest splits the two. Write their `{ exact: false }` as `{ exact: false, ignoreCase: true }`.
- `ignoreCase` works wherever `exact` does, and on `filter({ hasText, hasNotText })`. `toHaveText()` and `toContainText()` take it too.
- A `RegExp` matches as written and takes neither option.
- When a whole-text `getByText()` finds nothing, the failure says what the page holds. It prints `Found "Sign in to Acme". Your text is a part of it.` or `Found "sign in". It differs only in case.` It never names a text that holds a secret.
- Playwright's text engine and text pseudo-classes (`:has-text()`, `text=`, `>>`, `:visible`) are refused under R9.
- Files run with `retest run --playwright` keep Playwright's matching: a part in any case unless `exact: true`. They take no `ignoreCase`.

**To do:** pass the full text. Add `{ exact: false }` for a part or `{ ignoreCase: true }` for any case, or use a `RegExp`.

## Raw Playwright access

A test can opt into Playwright's own `Page` with `{ raw: true }` and `await page.raw()` on Chromium, Firefox and WebKit (refused on Electron and native apps). Its browser context takes the app's `baseUrl` as Playwright's `baseURL`, so `(await page.raw()).goto('/login')` opens a path as `page.goto()` does.

- The test gets its own dedicated browser, which adds about 1 to 1.5 s to it on a Mac. It loses four guarantees, recorded in `rawAccess: { loses: ['R7', 'R8', 'calls', 'secrets'] }`:
  - `R7`: the input guard allows typing through Playwright after `page.raw()`.
  - `R8`: dialogs, windows and file pickers the test handles itself are not failed under R8.
  - `calls`: Retest records page effects rather than individual raw Playwright calls.
  - `secrets`: no secret, inbox code or inbox link may be used (`R1`), and a target with `httpCredentials` does not run a raw test. Sign in once in `test.setup()` and start the raw test from that state with `{ state }`. Or type it in a test without `{ raw: true }`.
- A request the page sent needs no raw access: check it with `expect(page).toHaveSent()` ([Requests the page sent](write.md#requests-the-page-sent)).
- Raw tests run in a strict run too. Reports mark a raw pass with `~` ("passed with raw access"), counted apart from clean passes, and it does not fail the run. A failing raw test fails the run. In `report.html`, a run whose every passed test used raw access is headed `~ Passed with raw access`.

## Strict runs

Every run is strict by default.

- Any test that passed with a rule warning fails the run with exit 2 (class `no_assertions`, labelled `Warning in a strict run`).
- Pass `--no-strict`, or set `strict: false` in `retest.config.ts` or `runFiles`, to let a warned run exit 0. Warnings are still printed.
- `{ raw: true }` tests run in a strict run and are listed apart as "passed with raw access" (`~`); `--no-strict` has nothing to do with raw tests.
- `--strict` is still accepted and wins over `strict: false` in the config. Passing `--strict` and `--no-strict` together is a usage error.
- Advisory AI check warnings and `unguardedSteps` do not fail a strict run.

## What drivers do not enforce

When a driver cannot enforce a part of R7 or R8, each session in `result.json` lists it under `notEnforced` and reports print a line naming the rule and part (`dialog`, `file-picker`, `window` or `key`):

| Driver | Not enforced |
| --- | --- |
| Playwright driver (Chromium, Firefox, WebKit) | None |
| Playwright driver (Electron) | None (app-opened windows are ordinary, not R8) |
| Native WebDriverAgent (iOS simulator) and mac2 (macOS) | None |
| `agent-device` (iOS and Android) | R8 `dialog` (system alerts not yet handled) |
