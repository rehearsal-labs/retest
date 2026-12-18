# Simulating failures

Retest changes one thing at a time to see whether a passing test notices. The API calls each change a `break`.

## What changes

Retest selects up to two steps in the test body before the last successful check finishes.

- **Failed save.** Retest returns HTTP 500 for the last eligible write. The browser receives the error and the request never reaches the server.
- **Skipped action.** Retest skips the last eligible interaction, such as a click, a selection, or a key press. Playwright continues as if the action completed.

A save is a request to the page’s host on any port, using a method other than `GET`, `HEAD`, or `OPTIONS`. Retest excludes responses supplied by test routes. It matches the request occurrence across runs, even when a path segment changes with new test data.

Retest leaves navigation, fixtures, and hooks alone. If the test has no Playwright assertion, a page read may still give Retest an action to skip. See the [verification rules](rules.md#missing-checks).

## How many times a test runs

Playwright runs your selection first. Retest repeats each affected project and file unchanged for comparison, then starts a separate run for each simulated failure. Tests with the same selection share a comparison.

For example, two tests in one file with two changes each take six runs. That includes the original run, one comparison, and four simulations. Use fresh data each time.

## Shared logins and tests in a fixed order

Use a Playwright setup project to sign in once per Playwright run.

1. In setup, sign in with a test account. Assert that the page shows the expected identity, then save the browser state with `context.storageState({ path })`.
2. Set the dependent project’s `dependencies` to the setup project name in an array. Set `use.storageState` to the same path.
3. In each dependent test, check the signed-in identity or content that only this account can see.

Retest evaluates the setup test separately. If it only saves browser state after signing in, Retest may report **Passed** without simulating a failure. When Retest changes a step in a dependent test, Playwright runs setup normally. Setup may run again for every comparison and simulation. In a serial group, earlier tests run unchanged before a later test.

Use a fresh session file for each invocation. Keep it out of version control and delete it afterward. A saved file alone can’t tell you whether the session is still valid.

If setup fails, Playwright skips dependent tests. If a required setup project skips every test but a dependent test passes, Retest stops with exit code `2`. Check the setup filters and remove stale state before trying again.

## Interpreting a simulation

| API outcome | What happened |
| --- | --- |
| `caught` | An assertion failed after the change. That assertion passed in both unchanged runs. |
| `survived` | Retest confirmed the change and the test still passed. |
| `not-applied` | The test skipped the step, didn’t run, or Retest couldn’t confirm the change. |
| `unsure` | The comparison failed, the app stopped responding, or the evidence was ambiguous. |

Retest matches an assertion by location and matcher. Page assertions must also match the selector and negation. A timeout or cleanup failure alone is inconclusive.

If the app successfully repeats a request after a simulated 500, it may have recovered. Retest reports `unsure`. Check retries and shared data before changing your assertions.

[Read the verdicts](verdicts.md) or [review the limits](what-retest-sees.md).
