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

## Run more than one verification at a time

By default Retest runs one Playwright command at a time. To allow two simultaneous reruns, set `metadata.retest.concurrency` at the top level of your Playwright config.

```ts
import { defineConfig } from '@playwright/test'

export default defineConfig({
  metadata: { retest: { concurrency: 2 } },
})
```

Both `retest verify` and `verify()` read this setting from the first run. Use a positive whole number. An invalid value stops verification with exit code 2. Leave it out or set it to 1 for sequential runs.

The first run finishes before any reruns start. The limit counts unchanged comparisons and runs with a break. Each break waits for its comparison. Two copies of the same test can then run at once, each with a different break. Playwright's `workers` setting still applies inside each run. With two reruns and four workers per run, you could have eight workers active.

Keep the app URL stable. Retest matches a failed save by its original host and port. If each rerun uses a new port, Retest can miss the save and report an incomplete result. One option is to start the app before verification and give each run its own isolated data and session.

Keep the limit at 1 if runs can overwrite the same login file, update the same account, reset a shared database or start a `webServer` on the same port. Retest gives each rerun its own output directory. It cannot isolate resources your app and fixtures manage. Even a worker index can repeat across runs. Conflicts can make a test fail for the wrong reason or let it pass on data left by another run.

## Run independent groups at the same time

Give each job its own app, database, accounts, session files and report folders. Keep tests that depend on each other together. The jobs can use Playwright's project and file filters. For independent files you can also divide the work with `--shard`.

For example, add this strategy to the job above if each runner starts its own disposable app.

```yaml
strategy:
  fail-fast: false
  matrix:
    shard: [1, 2, 3, 4, 5, 6]
```

Use `npx retest verify --shard=${{ matrix.shard }}/6` in the verification step. Require every job to pass. With multiple jobs, include the shard number in each artifact name. If the jobs would share an account or a database, keep them sequential.

## Try the isolated shop locally

After building Retest, run this example in `tests/fixtures/shop` with Node 24. It splits the 27 shop cases into ten groups. It keeps J, K and L together, gives the retry cases their own jobs and leaves E out because E stops the app. Each job runs the usual command with one worker. The weak tests should make the example exit 1.

The example needs ten available local ports from 53520 through 53529 and enough memory for ten browsers. Each shop stores its carts in its own process. Other apps need their own isolation before using this approach.

```sh
node --input-type=module <<'JS'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const groups = [['--project=signed-in']]
for (const filter of ['I the count', 'A no check|C the failing|F the count|H the count', 'B a misspelt|D a check|G a test']) {
  for (const browser of ['chromium', 'firefox', 'webkit']) {
    groups.push(['--project=' + browser, '--grep', filter])
  }
}

async function run(args, index) {
  const directory = await mkdtemp(join(tmpdir(), 'shop-'))
  try {
    const child = spawn(process.execPath, ['../../../dist/cli.js', 'verify', '--workers=1', ...args], {
      env: { ...process.env, TMPDIR: directory, SHOP_PORT: String(53520 + index) },
      stdio: 'inherit',
    })
    const [code] = await once(child, 'exit')
    return code ?? 2
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const results = await Promise.allSettled(groups.map(run))
const codes = results.map(result => result.status === 'fulfilled' ? result.value : 2)
process.exitCode = codes.includes(2) ? 2 : codes.some(code => code !== 0) ? 1 : 0
JS
```

## Plan for the extra runs

Retest runs an unchanged comparison for each affected project and file. Each planned break takes a separate Playwright run. A setup project can repeat the original selection. Allow time for these runs and for checks that wait until they time out. A Playwright error outside a test, such as a failed global teardown, stops verification with exit code 2.

With `--shard`, each job gives verdicts for the tests of its own shard. The later runs take whole files, so they may also run other tests of the same files.

The app under test sees every run. Each run is a new `playwright test`, so a `webServer` in your config starts the app again for each run, unless it reuses a server that is already running. When the app keeps data, such as a database, give the job a fresh copy, and let each test create its own data so it can run more than once.

Every run gets `--retries=0`, also when your config sets retries on CI with `retries: process.env.CI ? 2 : 0`. A test that passes only on such a retry is failed under Retest. Retries set inside a test file with `test.describe.configure()` still apply, and a break is then applied on every attempt.
