# Run tests

After this page you can run and filter tests, choose browsers and devices, split runs into shares, repeat or retry tests, control parallelism and timeouts, pick reporters, and read exit codes.

For every command and flag, see [CLI reference](reference/cli.md).

## Basic runs

```sh
npx retest run                              # every .retest.ts file under the current folder
npx retest run tests                        # every .retest.ts file under a folder
npx retest run tests/tasks.retest.ts        # one file
npx retest run tests/tasks.retest.ts:22     # the test, test.for or test.describe on line 22
npx retest run tests/tasks.retest.ts:22#2   # row 2 of a test.for (counted from 1)
npx retest list                             # list collected tests without launching a browser
```

Both `retest run` and `retest list` accept folders as arguments. A folder stands for every test file in it and below it. A folder with no test file is a usage error, a file inside a named folder runs once, and a path that does not exist says `<path> does not exist.`

Without a config file, pass `--browser` (`chromium`, `firefox`, `webkit` or an executable path) and `--base-url`:

```sh
npx retest run tests/task.retest.ts --browser chromium --base-url http://127.0.0.1:4173
```

`--browser` is a usage error when `retest.config.ts` exists; define targets in the config instead.

## Select tests

Combine selection flags to narrow a run. Setups required by selected tests run automatically, even from other files.

- `--grep <text | /pattern/flags>`: keep tests whose full title (`describe > test name`) contains `<text>` or matches `/pattern/flags`. The `g` and `y` flags are refused.
- `--tag "<expression>"`: boolean expression with `and`, `or`, `not` and parentheses (for example `"smoke and not slow"`). Tags must be declared in `retest.config.ts`.
- `--target <app=name>`: run only that target for the app. Repeat for additional apps.
- `--last-failed`: run only tests that did not pass in `.retest/last-run.json`, including unsteady tests ([Retries](#retries)). With `--repeat-each`, Retest keeps each test's worst status: failed, error, unsteady, then not run. Every run overwrites `.retest/last-run.json`.
- `--base-url <url | app=url>`: override an app's base URL (for example against a preview deployment).

A selection that matches nothing, or only skipped tests, exits 2.

`test.only` and `test.describe.only` narrow a local run and print a warning. When `CI` is set, any `only` stops the run with exit 2 unless you pass `--allow-only`.

## Browsers and targets

Configure browser targets in `retest.config.ts`:

- `chromium({ executablePath?, headless?, emulate?, viewport?, proxy? })`: runs Playwright's Chromium, using Playwright's headless shell when headless. With `--headed` or `headless: false`, runs full Playwright Chromium, which `npx retest install --headed chromium` installs. The headless shell has no PDF viewer, no Widevine and no `window.chrome`. Use `chrome()`, or Chromium with `headless: false`, for those tests.
- `chrome({ channel?, ... })`: runs installed Google Chrome (`stable`, `beta`, `dev`, `canary`). Only `chrome()` stable is checked in Retest's suite; beta, dev and canary are not yet checked.
- `edge({ channel?, ... })`: runs installed Microsoft Edge. Only launching the stable channel is checked (where Edge is installed on macOS and Windows); running tests on Edge, Linux and preview channels are not yet checked.
- `firefox({ ... })` and `webkit({ ... })`: run Playwright's Firefox and WebKit builds on macOS, Linux and Windows.

Target notes:

- Default viewport without `viewport` or `emulate` is 1280 by 720.
- `emulate` accepts any Playwright device name (such as `'Pixel 7'` or `'iPhone 15 landscape'`) or `{ viewport, deviceScaleFactor, touch, isMobile?, userAgent? }`.
- Firefox refuses `isMobile: true` (`mobileLayout` is unsupported on Playwright Firefox).
- WebKit refuses mouse-wheel `scroll()` on pages with `isMobile: true`, and refuses `proxy` on macOS.
- See [Firefox differences](compatibility/firefox.md), [WebKit differences](compatibility/webkit.md) and [Support matrix](reference/support-matrix.md) for verified per-engine behavior.

### Headed runs

Pass `--headed` on the command line or set `headless: false` on a target to show browser windows. On Linux, run Chrome and Chromium under `xvfb-run` or set `DISPLAY`. Without a display on Linux, the launch error does not name the missing display.

Shown Chrome and Chromium windows are checked (`headless: false`, including Linux under `Xvfb`). Headed runs on Firefox and WebKit are not yet checked.

## Parallelism and locks

`--workers <n>` sets how many file processes run at once (default: half the CPU cores, at least 1).
`--browsers <n>` sets browser instances per target (default: one per worker).

Tests inside one file run one after another on each target, and the targets run side by side.
A file with tests on several targets runs one Node process per target.
A file whose tests each have one target stays in one process.
Module state in a test file is not shared between targets.
A run takes about as long as its slowest browser.
Measured on one Mac with a shop app's five tests: one browser took 8.7 s and three browsers took 12.1 s.

```ts
// retest.config.ts
targets: { chromium: chromium(), firefox: firefox(), webkit: webkit() }
```

```sh
npx retest run --workers 3
```

What stays in order:

- Tests inside one file run in order on each target.
- Each target's setups run in order in their own lane, and the lanes run side by side before tests start.
- A test's repeats (`--repeat-each`) on one target run in order in that target's process.
- A retry runs in its target's process while other targets go on.
- With `--workers 1`, a file's targets run one after another.

### Locks

Declare `locks: ['inbox']` in `retest.config.ts` and `{ locks: ['inbox'] }` on tests or blocks sharing external state.
Tests sharing a lock never overlap across workers within one run.
Waiting for a lock does not consume the test timeout.
`test.beforeAll()` runs under the block's first test's locks.
The last test's locks stay held while `test.afterAll()` runs at process close.
An `afterAll` between two tests runs under the next test's locks.

## Shares and repeats

### Split a run into shares (`--shard`)

Pass `--shard=<i>/<n>` (or `--shard <i>/<n>`) to run one share of the test files:

```sh
npx retest run --shard=1/4 --output retest-share-1
npx retest run --shard=2/4 --output retest-share-2
npx retest run --shard=3/4 --output retest-share-3
npx retest run --shard=4/4 --output retest-share-4
```

- Retest sorts test files by path and cuts them into `n` shares of near equal size.
- A file that holds only setups is in no share. Each share runs the setups its own tests start from.
- Every share plans the whole selection first. `test.only`, filters and setups mean the same in each share.
- A share with no tests exits 0 and prints `Share <i>/<n> has no tests to run.`, only when the whole selection has tests to run. When the whole selection matches nothing or only skipped tests, every share exits 2 with the same message a whole run gives.
- Every share must get the same files, filters (`--grep`, `--tag`, `--target`, `--last-failed`), strict setting and `--repeat-each`. Each share writes a fingerprint of the selection that `retest report merge` compares.

### Merge shares (`retest report merge`)

Combine share folders into one new run folder:

```sh
npx retest report merge retest-share-1 retest-share-2 retest-share-3 retest-share-4 --output retest-merged
```

- `retest report merge <folder>... [--output <dir>]` writes `events.jsonl`, `result.json`, copied `artifacts/` and `diagnostics/`, and `report.html` into a new folder (default `.retest/runs/<time>`). It prints the terminal summary.
- The merged folder does not hold the shares' `logs/`.
- Merge takes share folders from `--shard` only, and exits 2 when a share is missing, outside 1 to `n`, given twice, of another total, from another selection, or names a file it cannot copy safely.
- The merged exit code is worked out again from the merged tests and is never better than the worst share: `0` passed or unsteady, `1` a test failed, `2` a share is incomplete or the run could not check everything, `130` interrupted, `143` stopped by SIGTERM.
- Shares run with different `--retries` counts still merge, and a merged run exiting `0` with an unsteady test ends `unsteady` ([Retries](#retries)).

### Repeat each test (`--repeat-each`)

Pass `--repeat-each <n>` to run each chosen test `n` times:

```sh
npx retest run tests/tasks.retest.ts --repeat-each 5
```

- Each repeat is its own result (`repeat: 1` to `n` when `n` is 2 or more). One failed repeat fails the run. Setups run once per target.
- Repeats of a test on one target run in that target's process, so top-level module state carries across repeats on that target.
- Open one repeat with `npx retest inspect <run-folder> --test "<id>" --repeat <k>`. Failure cards, the agent's `next:` line and `report.html` name the repeat.
- With [Retries](#retries), each repeat retries on its own, and its card and `retest inspect --repeat <k>` name the repeat and its attempts.

Shares, report merge and repeats are not yet checked on Firefox, WebKit, Electron or phones.

## Retries

Retries are off by default.
Turn them on with `retries` in `retest.config.ts` or `--retries <n>` on the command line.
Both take a whole number from `0` to `100`.
`--retries` overrides the config, so `--retries 0` turns retries off.

```ts
// retest.config.ts
import { chrome, defineConfig } from 'retest'

export default defineConfig({
  apps: { web: chrome({ baseUrl: 'http://127.0.0.1:4310' }) },
  retries: 2,
})
```

```sh
npx retest run tests/checkout.retest.ts --retries 1
```

A test that passes on a retry is unsteady, never passed ([rule R5](rules.md#r5-failure-is-final)).
An unsteady run exits `0`.

What runs again:

- A test that failed or ended in an error runs again in the same file process against the same app server.
- State left in the file process or the app server can carry into a retry.
- `beforeEach`, `afterEach` and fixtures run again on each attempt.
- `beforeAll` and `afterAll` run once around a test and all its retries.
- A retry that passes with a rule warning (such as R2) is marked `unsteady` with that warning, and the next retry runs.
- A test ends `unsteady` only when a retry passes with no rule warning; otherwise it keeps its first status and failure.
- A setup that ends `unsteady` shares its saved state; one that ends failed shares no state (`not_run` for dependents).

What never runs again:

- A test that hit the test timeout or whose file process crashed.
- A test whose cleanup failed, or whose run was stopped.
- A `usage`, `unsupported` or `outcome_unknown` failure, or an `inconclusive` AI check.
- A test whose `start` app server stopped answering.
- A test failed by its block's `beforeAll` (and later tests in that block, with no `Attempts` line).
- A file failure from `afterAll`.
- Any test run with `--keep` or the host API's `keep`.

What `unsteady` means and what the terminal prints:

- **Unsteady test:** it did not pass at first and passed on a retry with no rule warning; it keeps its first failure and records `attempts`.
- **Unsteady run:** the run exits `0` with at least one `unsteady` test, and no report shows it as passed.
- **Attempt line:** `~ <name>  retry 1 · 186 ms  unsteady`.
- **Summary row:** `Unsteady  1 test did not pass at first, then passed on a retry`.
- **Card line:** `Attempts  2, the last one passed` when unsteady, or `Attempts  3` when every attempt failed.
- **Process ended:** `Attempts  1. The process for this file ended, so no retry ran` (or `no further retry ran` after a retry).

Retries are not yet checked on Firefox, WebKit, Electron or phones.

## Timeouts

Defaults (milliseconds): `collection=10000`, `setup=60000`, `action=10000`, `navigation=30000`, `assertion=5000`, `test=60000`, `cleanup=10000`.

Override defaults in `retest.config.ts` under `timeouts`, or per run with `--timeouts`:

```sh
npx retest run --timeouts action=5000,test=30000
```

Individual calls take `{ timeout }` inside the test's remaining time. `page.setDefaultTimeout(ms)` and `page.setDefaultNavigationTimeout(ms)` set page defaults; `0` (unlimited) is refused.

## Reporters and output

- `--reporter human`: default terminal report for people.
- `--reporter agent`: compact report ending with the next `inspect` and `--keep` commands. Selected automatically when a coding agent environment variable (`CLAUDECODE`, `CODEX_THREAD_ID`, `CODEX_SANDBOX`, `CURSOR_AGENT`, `ANTIGRAVITY_AGENT`, `GEMINI_CLI`, `AGENT`, `AI_AGENT`) is set; pass `--no-agent` to force human output, or `--agent` to force agent output.
- `--reporter jsonl`: streams only versioned JSONL event lines to stdout.
- `--reporter html`: prints the human report and writes `<run>/report.html`.
- `--reporter junit`: prints the human report and writes `<run>/junit.xml`. See [CI and containers](ci.md#reports-and-github-actions) for JUnit and GitHub Actions output.
- `--output <dir>`: write the run folder to `<dir>` (must be empty or new) instead of `.retest/runs/<time>`.
- `--update-screenshots`: rewrite baselines for every `toHaveScreenshot()` check in the run.
- `--update-snapshots`: write baselines for every named `toMatchAriaSnapshot()` check in the run.

The terminal summary, the agent's first line, the GitHub summary and `report.html` count tests and setups apart, adding a `Setups` row when the run has setups. The terminal names each file as `1 test and 1 setup`, and its `Checks` row counts the tests' checks only. `result.json`, `events.jsonl` and `junit.xml` count setups with tests.

## Strict runs and warnings

Every run is strict by default.

A test that proves nothing about the page (no checks, only value or AI checks, checks only in hooks or fixtures, checks only on locators that never matched, or checks only on a route-mocked main document) gets a `Warning: R2 must-check`.
So does a test whose check passed before the app answered its input ([Rule R2](rules.md#r2-must-check)).

- In a strict run, a test that passed with a rule warning fails the run with exit 2 (class `no_assertions`, labelled `Warning in a strict run`).
- A test that fails and passes a retry only with a rule warning ends failed with exit `1`, not `unsteady` ([Retries](#retries)).
- `{ raw: true }` tests run in a strict run too. Their passes are listed apart as "passed with raw access" (`~`) and do not fail the run; a failing raw test fails the run.
- Pass `--no-strict`, or set `strict: false` in `retest.config.ts`, to let warned runs exit 0. Warnings are still printed. `--no-strict` has nothing to do with raw tests.
- `--strict` is still accepted and wins over `strict: false` in the config. Passing `--strict` and `--no-strict` together is a usage error.
- Advisory AI warnings never stop a run.

## Recording a run

Recording is off by default. Turn it on for one run with `--record`, or set `recording` in `retest.config.ts`:

```sh
npx retest run --record on-failure
```

- `--record <off|on|on-failure>` replaces the config's `record` and `keep` (`on` keeps all recordings; `on-failure` keeps failures only).
- `--record` keeps `apps`, `fps`, `size` and `required` from `retest.config.ts`.
- `--record` cannot go with `--keep`. `--record off` exits 2 when `recording.required: true` is set in the config.

```ts
recording: {
  record: true,
  keep: 'failures', // 'all' (default) or 'failures'
  fps: 10,
  size: { width: 1280, height: 720 },
  required: false,
}
```

Recorded targets encode VP9 WebM videos inside Retest with Playwright's `ffmpeg`.
Run `npx retest install chromium`, which installs `ffmpeg` beside the browser.
Web pages, Electron's first window, WebDriverAgent iOS simulators and macOS apps use this recorder.
No Rust and no machine `ffmpeg` are needed to record.
Apps driven through `agent-device` are not recorded yet.
`retest doctor` checks Playwright's `ffmpeg` whenever the config records an app.
When `required: true`, incomplete recording evidence exits 2, or 1 if a test failed.

In a run that records, a failed attempt saves step pictures and page trees for `report.html`. See [Fix failures](fix.md#open-the-html-report).

## Watch mode

Pass `--watch` to run the chosen tests and watch the project folder. On each file change, Retest runs the same tests with the same filters:

```sh
npx retest run tests/checkout.retest.ts --grep "saves cart" --watch
```

- `--watch` cannot go with `--output`, `--update-screenshots`, `--update-snapshots` or `--keep`.
- Watch ignores dot folders, `node_modules`, `__screenshots__` folders and each run's output folder.
- Watch does not read `retest.config.ts` again after start. Press Ctrl+C and run `retest run --watch` again to pick up config changes.
- On Linux, a project with very many folders can reach the system's watch limit (`ENOSPC` or `EMFILE`).
- Watch mode prints status lines on stderr:
  - `Watching for changes. Press q or Ctrl+C to stop.` in a terminal, or `Watching for changes. Stop with Ctrl+C.` when standard input is not a terminal.
  - `Changed <path>. Running the chosen tests again.` or `Changed <n> files. Running the chosen tests again.`
  - `<path> changes during every run, so watch ignores it now.`
  - `<config-path> changed. Press Ctrl+C, then run retest run --watch again to use the new config.`
  - `No chosen test file exists now, so nothing ran.`
  - `Could not watch <cwd>: the system reached its limit on watched folders (<code>). Raise the limit, or run without --watch.`
- Exit codes: stopping during a run exits with that run's code (`130` when interrupted). Pressing `q` while waiting exits with the last run's code. Ctrl+C while waiting exits `130`, and SIGTERM exits `143`.
- Watch mode is not yet checked on Windows, in a real terminal's raw mode, or with Firefox, WebKit, Electron and phone targets.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Every selected test passed or ended unsteady, and cleaned up. |
| `1` | At least one test failed a check, host check, required AI check or strict diagnostics rule, or called a Retest API wrongly (a `usage` failure inside a test, such as a `secret()` where none may go). |
| `2` | Usage error on the command line, invalid config, a test's call to an API Retest leaves out (`unsupported`, such as `page.evaluate()`), missing secret, setup/collection/cleanup failure, lost browser or app server, inconclusive required AI check, incomplete required diagnostics or recording, `test.only` under `CI`, or a rule warning in a strict run (the default). |
| `130` | Interrupted by Ctrl+C (SIGINT) or programmatic stop. |
| `143` | Stopped by SIGTERM (or Ctrl+Break on Windows). |

Signals (`130`, `143`) take precedence over every other code. A failed test makes the run exit `1` beside most reasons for `2`, such as a dead app server or a rule warning in a strict run. Two problems of the run itself still exit `2` beside a failed test: output Retest could not write, and a host check required of a skipped test.
