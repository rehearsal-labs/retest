# Verify tests

After this page you can check that a passing test would fail if the app broke, read what `retest verify` prints, and know what it cannot tell you.

For every flag, see [CLI reference](reference/cli.md#retest-verify-options).

## What it proves

A test can pass while it checks nothing the app did. It reads text that was on the page before the press, or a note the page shows before the server answers. `retest verify` breaks the app in small ways and runs each passing test again. A test that still passes has not proved what its name says.

```sh
npx retest verify                              # every test, as retest run picks them
npx retest verify tests/notes.retest.ts:12     # one test
npx retest verify --mutations network-fail     # one mutant
npx retest verify --playwright tests/notes.spec.ts --browser chromium --base-url http://127.0.0.1:4173
```

First it runs the tests as `retest run` does, strict and with no retry. A test that failed, or passed with a rule's warning, is reported as it is and gets no mutants. Fix it with `retest run` first.

Then each test that passed cleanly runs again once for each mutant. Each of these runs is a whole attempt with its own hooks and no retry, in a fresh browser context, or with its app started as `retest run` starts it. It is never a result of your run: the run folder's `result.json` holds the first run only, and the mutants' runs go in its `mutants` folder.

## The two mutants

- `network-fail` takes the last write request the test sent: a `fetch` or XHR `POST`, `PUT`, `PATCH` or `DELETE` to the page's own origin, sent while the test body ran. A request one of the test's own routes answered does not count. Each request the test's page sends with the same method, origin and path then gets `500` with `{"error":"retest-mutant"}`, and none reaches your server. The query is ignored, and a path segment that is a number, an id or a token counts as `:id`, so `/api/notes/41` and `/api/notes/42` are the same request.
- `skip-action` takes the last input step with at least one check after it: a click (double click and tap too), fill (typing and clear too), press, check, uncheck, select, drag or a phone's swipe. A key held down or let up alone is not a step, nor is a scroll. That step returns at once and sends nothing to the page, and only when the step at its place is on the same line as in the first run.

Steps in hooks and fixtures never count. A test with nothing for a mutant to break says `not_applicable` for it, such as a test that only reads a page.

Each check waits less while a mutant runs: three times the longest wait a check, a poll or an inbox read needed in the first run, at least 1 second, at most your `assertion` timeout. A killed mutant fails in a second or two instead of waiting out your timeout. A check with its own `timeout` keeps it.

## Phones, Mac apps and Electron

`retest verify` runs tests on every target. `skip-action` skips a phone's or a Mac app's input step as it skips a browser's. Retest cannot see the requests a phone or a Mac app sends, so `network-fail` is `not_applicable` there, never an error. An Electron window is a Playwright page, so `network-fail` breaks a request its own page sends; a request the app's main process sends is not seen.

This is checked on an iOS 26.5 simulator through WebDriverAgent and on an Android 15 emulator. It is not yet checked on Electron, macOS apps or iOS through `agent-device`.

## Read a survivor

```text
retest verify: 1 survived, 2 killed (3 tests) in 9.4s, exit 1
survived tests/notes.retest.ts:12 saves a note
  mutant: network-fail (POST /api/notes -> 500)
  test still passed when POST /api/notes returned 500 (mutant_survived)
  next: check what the server kept, such as the record after a reload, or its answer on the page
```

The test saved a note and passed while the server refused it. Its checks read only what the page showed before the server answered. Check the answer instead: a message that says it was saved, or the note after a reload.

When a `toHaveSent()` with no `status` passed, the next step reads `add status to toHaveSent(), so the check waits for the server's answer`.

A `skip-action` survivor means the step changed nothing the test checked. Its checks read text that was there before the step.

## Read an error

```text
error tests/notes.retest.ts:23 throws when the save did not arrive
  mutant: network-fail (POST /notes/api/inbox)
  no verdict: the test failed in a way a broken app cannot cause: test_error, Error: The save did not arrive.
  next: npx retest inspect .retest/runs/2026-12-09T01-05-54.017Z/mutants/network-fail, then verify again
```

A mutant is killed only when it acted and the test then failed a check, or a step could not find, act on or wait for its element. It survived only when it acted and the test passed. Anything else is an error with no verdict, and one line says why:

- The mutant never acted: the test sent no such request, or another step stood at the skipped step's place.
- The test failed in a hook, or before the mutant acted, such as on data the first run left.
- The test failed in a way a broken app cannot cause, such as an error it threw itself. Use a check instead, so a broken app fails it.

Open the mutant's run with `retest inspect`, make the test do the same each time, and verify again.

`--json` prints the result as one JSON document: each test with its `testId`, `name`, `location`, `describePath` and `variant`, its baseline, and each mutant with its `outcome`.

## Exit codes

- `0`: every mutant was killed or not applicable, and every test passed its first run.
- `1`: a mutant survived, or a test failed its first run.
- `2`: as for `retest run`, a rule's warning included, or a mutant with no verdict when none survived.

## What it cannot tell you

- A test on an app that keeps data between runs can survive, or be killed, because of the first run's data. Give each attempt data of its own, such as a note with a random name.
- It breaks only the last write request and the last input step. A hollow check on an earlier one goes unseen.
- A request sent after the save, such as an error report or a page view, becomes the one `network-fail` breaks.
- An API with one address for reads and writes, such as `POST /graphql`, gets every request to it failed, reads included.
- Write requests from a popup, and requests a service worker answers, are not seen.
- A phone or a Mac app gives `network-fail` nothing to break, so a test there is proved by `skip-action` alone.
