# Continuous integration

Run Retest on every pull request to check that your tests still catch regressions. `npx retest verify` never prompts, so it works in any CI system.

## GitHub Actions

Install Retest as a development dependency, commit your lockfile and add this workflow as `.github/workflows/retest.yml`.

```yaml
name: Retest
on: pull_request
permissions:
  contents: read

jobs:
  verify:
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps:
      - uses: actions/checkout@v6
        with:
          persist-credentials: false
      - uses: actions/setup-node@v6
        with:
          node-version: 24
      - run: npm ci
      - run: npx playwright install --with-deps
      - run: npx retest verify
      - uses: actions/upload-artifact@v7
        if: always()
        with:
          name: retest-report
          path: retest-report/index.html
```

If Playwright doesn't start your app through `webServer`, start it in a step before `npx retest verify`. Retest runs your tests several times, so raise `timeout-minutes` for a large suite.

`npx retest init` can write this file for npm, pnpm, Yarn or Bun.

## Exit codes

A non-zero exit code fails the job.

| Code | Meaning |
| --- | --- |
| `0` | Every test got **Verified** or **No simulation**. |
| `1` | A test got **Test failed** or **Needs attention**. |
| `2` | Retest could not finish, or a test got **Inconclusive** and none got code `1`. |

Exit code `0` can include **No simulation**. Check individual verdicts before claiming that every test detected a simulated failure. When Retest cannot finish, the job log has the reason. The [CLI reference](reference/cli.md#exit-codes) lists every exit code.

## Parallel execution

Retest runs one Playwright command at a time, and Playwright's `workers` still run tests in parallel inside it. Raise Retest's [`concurrency`](reference/configuration.md#concurrency) only when your tests are fully isolated.

### Split a suite across jobs

Playwright's `--shard` option works with Retest. Give each shard its own app, database and accounts, and a report named after it.

```yaml
jobs:
  verify:
    runs-on: ubuntu-latest
    timeout-minutes: 60
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2]
    steps:
      # Checkout, Node.js, dependencies and browsers, as above.
      - run: npx retest verify --shard=${{ matrix.shard }}/2
      - uses: actions/upload-artifact@v7
        if: always()
        with:
          name: retest-report-${{ matrix.shard }}
          path: retest-report/index.html
```

## Test isolation

[Each run](how-it-works.md#how-many-runs-it-takes) is a separate Playwright command, so sign-ins, writes, global setup, setup projects and `webServer` run again every time.

- **Use fresh data.** Create what a test needs inside the test, with unique names. Leftover data can change the next run, and the test then gets **Inconclusive**.
- **Keep the app address stable.** Retest matches requests across runs by address, so if the host or port changes, it cannot simulate the failed request.
- **Use test accounts.** Keep saved [sign-in state](authentication.md) out of version control and artifacts.
- **Don't depend on retries.** Retest sets `--retries=0`. Retries set with `test.describe.configure()` still apply.

## Reports

Retest preserves your original Playwright reports and stores verification runs separately.

- **Retest's report**, `retest-report/index.html`, is one offline HTML file with every verdict and its evidence. Each run replaces it.
- **Playwright's reports** come from the initial run. Later runs write to a temporary folder that Retest deletes.

To upload Playwright's report too, add its folder to the artifact.

```yaml
      - uses: actions/upload-artifact@v7
        if: always()
        with:
          name: retest-report
          path: |
            retest-report/index.html
            playwright-report/
```

> [!WARNING]
> Retest's report leaves out request paths and selectors. Playwright's reports, traces and attachments can contain account data. Check them before you upload them from a public repository.

Only the CLI writes `retest-report/`. The [TypeScript API](reference/javascript-api.md) returns the same results as data.
