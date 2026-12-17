<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/rehearsal-labs/retest/main/docs/assets/retest-dark.svg">
    <img alt="retest" src="https://raw.githubusercontent.com/rehearsal-labs/retest/main/docs/assets/retest-light.svg" width="600">
  </picture>
</p>

<p align="center"><b>The test verification engine for AI coding agents.</b></p>

<p align="center">Open-source and deterministic. No model decides a verdict.</p>

Would your checkout test notice a failed save? Retest runs your Playwright tests again with one save answered with HTTP 500 or one action skipped. It reports which tests caught the change and which still passed.

Your tests stay plain `@playwright/test` files, and Playwright's own runner runs them. Start with one file against a disposable app. Retest repeats real actions, including sign-ins and writes.

## Install

```sh
npm install -D retest@beta
```

With pnpm, yarn or bun, run `pnpm add -D retest@beta`, `yarn add -D retest@beta` or `bun add -d retest@beta`.

## Run

```sh
npx retest verify
```

Everything after `verify` goes to `playwright test`. For example, `npx retest verify tests/cart.spec.ts --project=chromium` verifies one file in Chromium.

First you see Playwright's own output. Retest repeats each affected file unchanged for comparison, then runs each break separately. Only one test gets a break in each run. At the end it prints one verdict for each test:

```text
Proves nothing  tests/f-count-too-early.spec.js:3  F the count checked as 0 right after the click (chromium)
                The check at line 6 passed before the app answered POST. After the answer the check no longer holds.
Proves nothing  tests/g-ends-loading.spec.js:3  G a test that ends on a loading state (chromium)
                The test still passed when the POST request answered 500.
                The test still passed when the click at line 5 was skipped.
Real pass       tests/h-control.spec.js:4  H the count and the total after adding a lamp (chromium)

7 tests: 1 real pass, 6 prove nothing.
```

## Read the report

Each test gets one of five verdicts:

- **Real pass.** The test passed both unchanged runs and broke no rule. For every planned break, it failed at a check that passed in both unchanged runs.
- **Passed.** The test passed and broke no rule, but Retest found no save and no action before its last check to break.
- **Proves nothing.** Retest flagged a check or the test passed with a break. Read the finding before changing the test. It may still check other behavior.
- **Incomplete.** Retest could not judge the test, for example because the app stopped answering.
- **Failed.** Playwright says the test did not pass.

A **Real pass** covers only the breaks Retest tried. For example, a cart test can catch a failed save and still miss an incorrect price. A **Passed** result means Retest tried no break.

Retest recognizes successful selector waits and can skip direct keyboard input. A wait timing out after a break can leave the result **Incomplete**. Use a Playwright assertion to make the expected result explicit.

The exit code is `0` when every test is a real pass or passed, and `1` when a test failed or proves nothing. It is `2` when a test is incomplete and none failed or proves nothing, or when Retest could not finish. When Retest cannot finish, it prints a short message that says why, such as `Retest needs @playwright/test 1.66.0 or newer. This project has 1.65.1.`

## How it works

Retest starts Playwright's own browser server and sits on the connection between your tests and the browser. Every call between a test and the browser passes through Retest, so it records the test's actions, checks, reads and requests.

It judges each pass with fixed rules, such as "Retest saw no Playwright check in the test body". For each test that keeps to the rules, it looks for the last save and the last action before the test's last check. Each Playwright run changes at most one test. When Retest checks a dependent test, Playwright runs the sign-in normally.

### Signed-in tests

Keep your Playwright setup project and `storageState`. Setup can run again for each comparison and break. Use a test account and a fresh session file for each invocation. Keep session files and Playwright reports private. [How shared logins work](docs/breaks.md#shared-logins-and-tests-in-a-fixed-order)

### Parallel runs

Retest runs one Playwright invocation at a time by default. If reruns use the same app URL and keep their data and session files separate, you can raise [`metadata.retest.concurrency`](docs/ci.md#run-more-than-one-verification-at-a-time) in your Playwright config. Shared state can make verdicts unreliable.

## What Retest cannot see

Retest sees only what passes between the test and the browser it holds. It does not see a test that launches its own browser or sets its own `connectOptions`. It does not see requests the test sends itself, with the `request` fixture or `route.fetch()`. Only requests to the host the page came from count as the app's own.

While Retest holds the browser, `download.path()` and `video.path()` do not work, and `saveAs()` does. Retest passes `--retries=0`. Retries set inside a test file with `test.describe.configure()` still apply, and a break is then applied on every attempt. Each planned break takes another Playwright run. Use fresh data for each run. Retest answers the failed save inside the browser, so the save never reaches the app's server.

## Requirements

- Node 22 or newer.
- `@playwright/test` 1.66.0 or newer in your project.
- End-to-end web tests in Chromium, Firefox or WebKit.

## Documentation

Read the [quick start](docs/start.md), [verdicts and exit codes](docs/verdicts.md), [the rules](docs/rules.md), [the breaks](docs/breaks.md), [what Retest sees](docs/what-retest-sees.md), [running in CI](docs/ci.md) and [the `verify()` function](docs/reference/verify.md). Coding agents can load the skill in [`skill/SKILL.md`](skill/SKILL.md), which ships in the package.

## Licence

[Apache-2.0](LICENSE). Retest is made by [Rehearsal](https://rehearsal.dev).

## Acknowledgments

Thank you to [Blake Embrey](https://github.com/blakeembrey), who published the earlier `retest` package on npm, for passing the package name on to us.
