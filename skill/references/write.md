# Write a new test

Build the test one line at a time on a real screen, and keep only the lines Retest gives back. Read `retest.config.ts` first: it names the apps, their addresses and the secrets a test may use.

1. Open a screen on the app: `retest session open`, or `retest session open --app admin` for one of several apps. It prints the session's id, such as `s1`.
2. Look at it: `retest session look s1`. It lists what a person can act on, by role and name, as `getByRole` names them, and the page's text with its test ids.
3. Try the next step as one line of test code:

       retest session try s1 'await page.getByLabel("Password").fill(secret("password"))'

   Retest prints what happened and the line to keep. Copy that line into the test as it is. A line that failed is never given back, so it never goes in the test.
4. Look again, and try the next step. Repeat until the flow is done.
5. End with a check of what the person should see, and try it too:

       retest session try s1 'await expect(page.getByRole("heading", { name: /^Order #\d+$/ })).toBeVisible()'

6. Close the screen: `retest session close s1`.
7. Write the kept lines into one file, such as `tests/checkout.retest.ts`, in the shape `retest guide shape` shows, and run it: `retest run tests/checkout.retest.ts`.
8. Prove it fails when the feature breaks: `retest verify tests/checkout.retest.ts`. For each mutant that survived, add a check of what its request or step changes, and verify again.

A test is done when `retest run` passes it cleanly, with no warning, and `retest verify` finds no mutant that survived.

## Lines that pass Retest's rules

- Find elements as a person names them: `getByRole` with its name, `getByLabel`, `getByText`. Use `getByTestId` only where the page gives the element no name.
- Write the whole text the page shows: `{ name: 'Pay now' }`, not `'Pay'`.
- Never type a password or an emailed code into the test. Use `secret('password')`, and `message.code` from `inbox`.
- Check what the person should see after each important step, not only that a click went through. A test with no check of the page gets a warning, not a pass.
- Wrap an action that opens a dialog, a popup, a file picker or a download in its wait, such as `page.dialog(() => …)`.
- Each `try` runs alone. A line sees the pages by their app names, `expect`, `secret` and `inbox`, and no variable from an earlier line.
- `try` gives no R2 warning, since one line is not a test. The test still needs its checks.
- A line whose check passed on a locator nothing in the session matched is not given back.
- A line's action really happens, and the screen stays changed.
- From a terminal, only a session opened by the command that started the session holder types secrets. To type them in another, close every session and open again, or use the MCP tools.
- Never ask for raw access, `{ raw: true }`, to get past a refusal: a test that passed with it is not a clean pass.

If Retest refuses a line, run `retest guide refused`. Do not look for another line that slips past the rule.
