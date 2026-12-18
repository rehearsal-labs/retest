# Verdicts and exit codes

Read the verdict for each test and the evidence below it. The exit code summarizes the whole run for CI.

## The five verdicts

| Verdict | What it means | What to do |
| --- | --- | --- |
| **Real pass** | The test caught every failure Retest tried. | Check whether those failures cover the behavior you care about. |
| **Passed** | The test passed the rules. Retest found no eligible action or save to change. | Review what the test actually checks. |
| **Proves nothing** | A rule found a problem or the test passed despite a simulated failure. | Read the finding and check the affected step. |
| **Incomplete** | Retest couldn’t reach a reliable conclusion. | Check setup, app availability, and the unchanged run. |
| **Failed** | Playwright reported an unexpected result in the first run. | Start with Playwright’s error. |

Retest omits skipped tests and expected failures. A test marked `test.fail()` that unexpectedly passes gets **Failed**.

## What a real pass proves

The test passed twice without changes. For each simulated failure, an assertion that passed in both runs then failed. A timeout or cleanup error alone can’t establish a match.

That evidence only covers the [failures Retest tried](breaks.md). A cart test can catch a missing item and still miss a pricing error. An unrelated change can also cause the same assertion to fail.

## Read a finding

```text
The test still passed when the click at line 5 was skipped.
```

Open the test at line 5. If the click should update the cart, assert the new item count. If the page already updates as you type, a search button click may be redundant. Other checks in the test can still be useful.

When a test misses one simulated failure and catches another, **Proves nothing** takes priority. If the evidence is uncertain and no failure went undetected, the verdict is **Incomplete**.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Every reported test received **Real pass** or **Passed**. |
| `1` | At least one test received **Failed** or **Proves nothing**. |
| `2` | Retest couldn’t finish, or at least one test was **Incomplete** and none triggered code `1`. |

A successful CI job can include tests where Retest simulated no failure. To check individual results, use the [TypeScript API](reference/verify.md).

If an assertion in a setup project fails, Retest reports **Failed** and exits with `1`. Playwright skips dependent tests. They receive no verdict.

## When verification stops

If Retest can’t finish, it prints an error and exits with `2`. You won’t get a partial report.

- **No tests ran.** Check your project, filters, and skipped tests.
- **Playwright reported an error outside a test.** Check the runner output, including global setup and teardown.
- **The comparison changed.** Use fresh data and a stable app URL so the same actions and requests occur on each run.
- **Playwright couldn’t start.** Check the [requirements](start.md#before-you-start) and installed browsers.
