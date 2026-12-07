# Retest for one who knows Playwright

Retest runs on the `playwright` library, so it finds, waits and acts as Playwright does. It is its own runner, with its own `expect`, and these differences are on purpose. Each one is a rule with an id.

- **Text matches whole.** `getByText('Saved')` does not match "Not saved", and `{ name: 'Pay' }` does not match "Pay now". Playwright matches any part, in any case. Say `{ exact: false }` or use a `RegExp` when you mean part of a text. (R9)
- **No `force`.** A click on a covered, hidden or disabled element is refused, and there is no option to push it through. Clear the way as a person would. A key goes only to an element a person can reach. (R7)
- **A wait wraps its action, or is set up before it.** `const dialog = await page.dialog(() => button.click())`, and the same for `page.popup`, `page.fileChooser` and `page.download`. `page.waitForEvent('dialog')`, `'popup'`, `'filechooser'` and `'download'` work as in Playwright: start the wait, then act. It takes no predicate. For a dialog, start the click without awaiting it, answer the dialog, then await the click. There is no `page.on('dialog')`. A dialog nobody waited for fails the action, where Playwright dismisses it and passes. (R8)
- **Secrets go by name.** `fill(secret('password'))`. The test's process never holds the value: there is no `process.env.PASSWORD` to read, and every log, report and trace shows `{{password}}`. (R1)
- **Three outcomes.** A clean pass, a clean fail, or a warning for a test that proved nothing: no checks at all, only checks of values such as `expect(1).toBe(1)`, or checks of the page that passed only on something never on it, or on a page the test's own route made up. A warning stays green and is not proof. Playwright passes such a test. (R2)
- **The runner judges.** A check of the page is judged by Retest on a look it recorded, not by the test's own code. Check the page with locator and page matchers, not by reading text into a variable. (R6)
- **No retries.** Retest never runs a test again to get a pass, and a caught failure still fails the test. (R5)
- **A lost browser is not a pass.** It ends as `outcome_unknown` or `session_lost`, never as passed and never retried in silence. (R4)
- **No scripts in the page.** There is no `page.evaluate`, `$eval` or `addInitScript`. Read the page through finders and checks. A test that asks for raw access, `test(name, { raw: true }, fn)`, gets Playwright's own page from `page.raw()`, and gives up R7, R8 and its secrets: its result says "passed with raw access". A run is strict by default and does not start such a test. Only `--no-strict` or `strict: false` runs it.
- **Imports.** `test`, `expect`, `secret` and `inbox` come from `@rehearsal-labs/retest`, not from `@playwright/test`. There are no fixtures: the apps come from `retest.config.ts`, one page per app, by name.

What stays the same: one match per action, and several fail as `ambiguous`; `getByRole`, `getByLabel`, `getByText`, `getByPlaceholder` and `getByTestId`; `test.step` and `test.describe`; `toBeVisible`, `toHaveText`, `toHaveURL` and the other common matchers, which wait as Playwright's do.
