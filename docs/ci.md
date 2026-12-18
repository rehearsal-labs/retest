# Running in CI

Use Retest in your Playwright job to check whether your tests catch regressions.

## GitHub Actions

Install Retest as a development dependency and commit your lockfile. This example assumes Playwright starts your test app. If you start it separately, keep that step before verification.

```yaml
name: Retest
on: pull_request

jobs:
  verify:
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps:
      - uses: actions/checkout@v6
      - uses: actions/setup-node@v6
        with:
          node-version: 24
      - run: npm ci
      - run: npx playwright install --with-deps
      - run: npx retest verify
```

To check one project, use `npx retest verify --project=chromium`. The report appears after Playwright’s output. [Exit codes](verdicts.md#exit-codes) tell you why a job failed.

## Keep runs independent

Retest may run the same test several times. Each run can sign in, create data, or start a Playwright `webServer`. Give each test fresh data and allow time for [the extra runs](breaks.md#how-many-times-a-test-runs).

Keep the app URL and port stable. A different address can prevent Retest from matching a save. Use test accounts and keep [session files](breaks.md#shared-logins-and-tests-in-a-fixed-order) private.

## Run more than one verification at a time

Retest runs one Playwright command at a time by default. Keep that setting if runs share an account, overwrite a session file, reset a database, or compete for the same port.

If your runs are independent, set a limit in your Playwright configuration.

```ts
import { defineConfig } from '@playwright/test';

export default defineConfig({
  metadata: { retest: { concurrency: 2 } },
});
```

The initial run finishes first. The limit applies to comparisons and simulations. Each simulation waits for its comparison. Two copies of the same test can then run at once.

- Use a positive integer. Both `verify()` and the CLI default to `1`. An invalid value stops verification with exit code `2`.
- Playwright’s `workers` setting applies inside each run. Two reruns with four workers each can use eight workers. Worker indexes can repeat across runs.
- Retest separates output folders. Your app and fixtures still need to isolate their own data.

## Split a suite across jobs

Use Playwright’s `--shard` option only when each job has its own app, database, accounts, and report folders. Keep dependent tests together. Reruns may include other tests from the same file.

For two independent jobs, use `--shard=1/2` and `--shard=2/2`. Require both jobs to pass.

## Reports and retries

The first run uses your Playwright reporters. Later runs use temporary folders. Limit access to reports, traces, and attachments because they can contain account data.

Retest passes `--retries=0` to Playwright. Retries configured inside a test file with `test.describe.configure()` still apply. Retest repeats the simulated failure on each attempt.
