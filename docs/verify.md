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

First it runs the tests as `retest run` does, strict. A test that failed, or passed with a rule's warning, is reported as it is and gets no mutants. Fix it with `retest run` first.

Then each test that passed cleanly runs again once for each mutant. Each of these runs is a whole attempt with its own hooks, a fresh browser context and no retry. It is never a result of your run: the run folder's `result.json` holds the first run only, and the mutants' runs go in its `mutants` folder.

## The two mutants

- `network-fail` takes the last write request the test sent: a `fetch` or XHR `POST`, `PUT`, `PATCH` or `DELETE` to the page's own origin, sent while the test body ran. Every request with the same method and path then gets `500` with `{"error":"retest-mutant"}`, and none reaches your server. The query is ignored.
- `skip-action` takes the last input step with at least one check after it: a click (double click and tap too), fill (typing and clear too), press, check, uncheck, select or drag. That step returns at once and sends nothing to the page.

Steps in hooks and fixtures never count. A test with nothing for a mutant to break says `not_applicable` for it, such as a test that only reads a page.

Each check waits less while a mutant runs: three times the longest wait a check needed in the first run, at least 1 second, at most your `assertion` timeout. A killed mutant fails in a second or two instead of waiting out your timeout. A check with its own `timeout` keeps it.

## Read a survivor

```text
retest verify: 1 survived, 2 killed (3 tests) in 9.4s, exit 1
survived tests/notes.retest.ts:12 saves a note
  mutant: network-fail (POST /api/notes -> 500)
  test still passed when POST /api/notes returned 500 (mutant_survived)
  next: check what the server kept, such as the record after a reload, or its answer on the page
```

The test saved a note and passed while the server refused it. Its checks read only what the page showed before the server answered. Check the answer instead: a message that says it was saved, or the note after a reload.

A `skip-action` survivor means the step changed nothing the test checked. Its checks read text that was there before the step.

`--json` prints the result as one JSON document: each test with its `testId`, `name`, `location`, `describePath` and `variant`, its baseline, and each mutant with its `outcome`.

## Exit codes

- `0`: every mutant was killed or not applicable, and every test passed its first run.
- `1`: a mutant survived, or a test failed its first run.
- `2`: as for `retest run`, a rule's warning included, or a mutant's run ended in an error.

## What it cannot tell you

- A test on an app that keeps data between runs can survive because the first run's data is still there. Give each attempt data of its own, such as a note with a random name.
- It breaks only the last write request and the last input step. A hollow check on an earlier one goes unseen.
- It runs on browser targets only. Tests on phone, Mac and Electron targets are left out with one line.
