# Changelog

What each version of Retest holds.

## 2.0.0-beta.0

The first version of Retest, in beta.

- `npx retest verify` runs a project's `@playwright/test` tests with Playwright's own runner, judges every pass with fixed rules, breaks the app from outside and runs the tests again. Everything after `verify` goes to `playwright test`.
- Five rules: a check failed and the test still passed, the test checks nothing, a check passed before the app answered, a locator matched nothing, and the test answered a save itself. A test whose app stopped answering is incomplete.
- Two breaks: the test's last save answered with status 500, and its last action skipped.
- Five verdicts: real pass, passed, proves nothing, incomplete and failed. The exit code is 0, 1 or 2.
- `verify()` runs the same from code and returns the result.
- Works with `@playwright/test` 1.66.0 or newer in Chromium, Firefox and WebKit, on Node 22 or newer.
