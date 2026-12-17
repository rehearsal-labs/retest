# Verdicts and exit codes

Retest gives every test that ran one of five verdicts and ends with an exit code. This page explains each verdict, how Retest picks it, and how to read the report.

## The five verdicts

| Verdict | What it means |
| --- | --- |
| Real pass | The test passed and kept to every rule. For every planned break, it failed at a check that passed in both unchanged runs. |
| Passed | The test passed and kept to every rule, but Retest found no save and no action before its last check to break. |
| Proves nothing | A rule flagged the test or the test passed with a break. Read the finding to see which behavior is in question. |
| Incomplete | Retest could not judge the test. Read the evidence under its name. |
| Failed | Playwright says the test did not pass: it failed, timed out or was interrupted. |

A test that Playwright skipped gets no verdict and is left out of the report. So is a test marked `test.fail()` that fails as expected. A test marked `test.fail()` that passes is failed.

A test that only opens a page and checks what it shows gets passed, also when a fixture or a hook signs in first. Retest has nothing to break in such a test, so it cannot tell whether the test would notice a broken app. A test that opens a page and only runs `expect(true).toBe(true)` gets passed too.

## How much a verdict tells you

A real pass covers the particular save or action Retest changed. A test might catch a skipped click while missing a wrong total or a broken keyboard shortcut.

A surviving break shows that the test could pass without that step. The step might be redundant. A search box can update results as you type, before you press Search.

A successful `page.waitForSelector()` can give a test a passed verdict when there is nothing to break. A timeout alone cannot earn a real pass. If a break stops the test at a wait before it reaches an assertion, the result can be incomplete.

## How Retest picks a verdict

Retest goes through these questions in order and stops at the first one that applies:

1. Did the app stop answering during the test's first run? Then the test is incomplete.
2. Did the test not pass in the first run? Then it failed.
3. Apply [the rules](rules.md). A confirmed problem gives proves nothing. An ambiguous response or a redirect checked only by absence can give incomplete.
4. Is there nothing to break? Then it passed.
5. Did the test still pass with a [break](breaks.md)? Then it proves nothing.
6. Were all planned breaks caught? Then it is a real pass.
7. Otherwise, the test is incomplete.

A failed test gets no further look. Fix it first, then run Retest again.

## Read the report

The report has one line for each test, sorted by file and line:

```text
Proves nothing  tests/g-ends-loading.spec.js:3  G a test that ends on a loading state (chromium)
                The test still passed when the POST request answered 500.
                The test still passed when the click at line 5 was skipped.
Real pass       tests/h-control.spec.js:4  H the count and the total after adding a lamp (chromium)

7 tests: 1 real pass, 6 prove nothing.
```

Each line starts with the verdict, then the file and the line where the test starts, the test's title, and the Playwright project in brackets. A test inside `test.describe()` shows the describe titles first, joined with `›`.

Under a test that proves nothing or is incomplete, each line says what Retest found, in plain words. The last line counts the tests and each verdict. The report is in colour when it goes to a terminal, unless the `NO_COLOR` environment variable is set.

## Exit codes

| Code | When |
| --- | --- |
| `0` | Every test is a real pass or passed. |
| `1` | At least one test failed or proves nothing. |
| `2` | No test failed or proves nothing, but at least one is incomplete. Also when Retest could not finish. |

A run where every test is a real pass or passed exits with `0`, so a CI job passes. A test that proves nothing fails the job just as a failed test does.

## When Retest cannot finish

When Retest cannot finish, it prints a short message to stderr, prints no report and exits with `2`. These are the messages it prints:

- `Retest could not find @playwright/test from /path/to/project. Install it in the project first.`
- `Retest needs @playwright/test 1.66.0 or newer. This project has 1.65.1.`
- `Playwright's browser server did not start.`
- `Playwright ended without starting any test.` Check the arguments after `verify` and your Playwright config.
- `Playwright did not finish cleanly. Check the runner output for errors outside the tests.` A runner error, such as a failed global teardown, stops verification with exit code 2.
- `A required setup project was skipped. Retest cannot verify the tests that depend on it.`
- `Set metadata.retest.concurrency in your Playwright config to a positive whole number.`
- `The comparison changed which breaks Retest could try.`
- `No test ran.` Every test that Playwright started was skipped.
- `The run was stopped with Ctrl-C.`
