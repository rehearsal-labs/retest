# Run tests

After this page you can run and filter tests, choose browsers and devices, control parallelism and timeouts, pick reporters, and interpret exit codes.

For every command and flag, see [CLI reference](reference/cli.md).

## Basic runs

```sh
npx retest run                              # every .retest.ts file under the current folder
npx retest run tests/tasks.retest.ts        # one file
npx retest run tests/tasks.retest.ts:22     # the test, test.for or test.describe on line 22
npx retest run tests/tasks.retest.ts:22#2   # row 2 of a test.for (counted from 1)
npx retest list                             # list collected tests without launching a browser
```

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
- `--last-failed`: run only tests that did not pass in `.retest/last-run.json`. Every run overwrites `.retest/last-run.json`.
- `--base-url <url | app=url>`: override an app's base URL (for example against a preview deployment).

A selection that matches nothing, or only skipped tests, exits 2.

`test.only` and `test.describe.only` narrow a local run and print a warning. When `CI` is set, any `only` stops the run with exit 2 unless you pass `--allow-only`.

## Browsers and targets

Configure browser targets in `retest.config.ts`:

- `chromium({ executablePath?, headless?, emulate?, viewport?, proxy? })`: runs Playwright's Chromium, using Playwright's headless shell when headless. With `--headed` or `headless: false`, runs full Playwright Chromium. The headless shell has no PDF viewer, no Widevine and no `window.chrome`. Use `chrome()`, or Chromium with a window, for those tests.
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

Pass `--headed` on the command line or set `headless: false` on a target to show browser windows. On Linux, run under `xvfb-run` or set `DISPLAY`.

A shown browser is checked on Chromium only (`headless: false`). End-to-end CLI `--headed` runs and headed runs on Firefox and WebKit are not yet checked.

## Parallelism and locks

- `--workers <n>`: test files run in parallel, each in its own Node process. Default is half the CPU cores (at least 1). Tests inside one file run one after another.
- `--browsers <n>`: browser instances per target (default: one per worker).
- **Locks:** declare `locks: ['inbox']` in `retest.config.ts` and `{ locks: ['inbox'] }` on tests that share external state (such as one mailbox or counter). Tests sharing a lock never overlap across workers within one run. Waiting for a lock does not consume the test timeout.

## Timeouts

Defaults (milliseconds): `collection=10000`, `setup=60000`, `action=10000`, `navigation=30000`, `assertion=5000`, `test=60000`, `cleanup=10000`.

Override defaults in `retest.config.ts` under `timeouts`, or per run with `--timeouts`:

```sh
npx retest run --timeouts action=5000,test=30000
```

Individual calls take `{ timeout }` inside the test's remaining time. `page.setDefaultTimeout(ms)` and `page.setDefaultNavigationTimeout(ms)` set page defaults; `0` (unlimited) is refused.

## Reporters and output

- `--reporter human`: default terminal report for people.
- `--reporter agent`: compact report ending with the next `inspect` and `--keep` commands. Selected automatically when a coding agent environment variable (`CLAUDECODE`, `CODEX_THREAD_ID`, `CODEX_SANDBOX`, `CURSOR_AGENT`, `GEMINI_CLI`, `AGENT`, `AI_AGENT`) is set; pass `--no-agent` to force human output, or `--agent` to force agent output.
- `--reporter jsonl`: streams only versioned JSONL event lines to stdout.
- `--reporter html`: prints the human report and writes `<run>/report.html`.
- `--output <dir>`: write the run folder to `<dir>` (must be empty or new) instead of `.retest/runs/<time>`.
- `--update-screenshots`: rewrite baselines for every `toHaveScreenshot()` check in the run.

## Strict runs and warnings

A test that proves nothing about the page (no checks, only value or AI checks, checks only on locators that never matched, or checks only on a route-mocked main document) gets a `Warning: R2 must-check`.

Pass `--strict` (or set `strict: true` in `retest.config.ts`) so any rule warning exits 2 and tests with `{ raw: true }` are refused before any browser starts. Advisory AI warnings never stop a run.

## Recording a run

Recording is off by default. Enable it in `retest.config.ts`:

```ts
recording: {
  record: true,
  keep: 'failures', // 'all' (default) or 'failures'
  fps: 10,
  size: { width: 1280, height: 720 },
  required: false,
}
```

Web and Electron targets record VP9 WebM videos inside Retest using Playwright's ffmpeg (installed with `retest install chromium`). Phone and macOS apps use `retest-media` (`retest install media`). When `required: true`, incomplete recording evidence exits 2 (unless a test already failed with exit 1).

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | All selected tests passed and cleaned up. |
| `1` | At least one test failed a check, host check, required AI check or strict diagnostics rule. |
| `2` | Usage error, invalid config, missing secret, setup/collection/cleanup failure, lost browser, inconclusive required AI check, incomplete required diagnostics or recording, `test.only` under `CI`, or rule warning / raw access under `--strict`. |
| `130` | Interrupted by Ctrl+C (SIGINT) or programmatic stop. |
| `143` | Stopped by SIGTERM (or Ctrl+Break on Windows). |

Signals (`130`, `143`) take precedence over `2`, and run-level trust failures (`2`) take precedence over `1`.
