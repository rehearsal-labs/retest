# Running in CI

Run `npx retest verify` in CI the way you run `npx playwright test`. The job passes only when every test is a real pass or passed.

## GitHub Actions

This workflow runs Retest on every pull request:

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

The steps are the ones you use for Playwright, with `npx retest verify` in place of `npx playwright test`. `npx playwright install --with-deps` installs the browsers your project's Playwright needs, with their system packages. To verify one browser only, install that one and pass its project, as in `npx retest verify --project=chromium`.

The report is at the end of the step's log, after Playwright's own output. The job fails with exit code `1` when a test failed or proves nothing. Otherwise it fails with `2` when a test is incomplete, or when Retest could not finish. [Verdicts and exit codes](verdicts.md) lists every case.

## Keep Playwright's reports

The first run is an ordinary Playwright run with your reporters, so it writes the reports it always writes. The later runs write to a temporary folder and leave them as they are. When your config uses Playwright's HTML reporter, upload its folder as you would without Retest:

```yaml
      - uses: actions/upload-artifact@v4
        if: ${{ !cancelled() }}
        with:
          name: playwright-report
          path: playwright-report/
```

## Plan for the extra runs

Retest usually runs the tests four times, and a test that fails with a break waits until its check times out. [Tests that depend on each other](breaks.md) may take more runs. Set `timeout-minutes` with that in mind.

With `--shard`, each job gives verdicts for the tests of its own shard. The later runs take whole files, so they may also run other tests of the same files.

The app under test sees every run. Each run is a new `playwright test`, so a `webServer` in your config starts the app again for each run, unless it reuses a server that is already running. When the app keeps data, such as a database, give the job a fresh copy, and let each test create its own data so it can run more than once.

Every run gets `--retries=0`, also when your config sets retries on CI with `retries: process.env.CI ? 2 : 0`. A test that passes only on such a retry is failed under Retest. Retries set inside a test file with `test.describe.configure()` still apply, and a break is then applied on every attempt.
