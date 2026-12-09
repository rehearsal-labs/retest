# CLI reference

After this page you can look up any Retest command, option, exit code or environment variable.

Run as `npx retest <command> [options]`. Before installation, `npx --yes retest init` sets a project up. Global flags: `-h`, `--help`, `-v`, `--version`.

## Commands

| Command | Purpose |
| --- | --- |
| `retest init [options]` | Create config, example test, `tests/tsconfig.json`, scripts, `.gitignore`, skills and optional CI workflow |
| `retest doctor [options]` | Verify Node, browsers, app servers, secrets, judges' credentials and packages, Xcode, pinned builds and macOS permissions without running tests |
| `retest install [engine...]` | Install Playwright browsers or Retest pinned builds (`webdriveragent`, `mac2`, `supervisor`) |
| `retest licences [engine]` | Print verified licence notices kept with installed pinned builds |
| `retest list [files...]` | Collect and list tests from files or folders with lines, tags, apps and targets without opening a browser |
| `retest run [files...]` | Run `.retest.ts` files or folders (or `.spec.*` with `--playwright`) |
| `retest verify [files...]` | Prove that each passing test fails when the app breaks, with the `network-fail` and `skip-action` mutants ([Verify tests](../verify.md)) |
| `retest inspect <run-folder>` | Inspect a run folder or one test's timeline without running anything |
| `retest report <run-folder>` | Write self-contained `report.html` into a run folder, or merge the run folders of a run's shares with `report merge <folder>...` |
| `retest guide [topic]` | Print the coding-agent skill, a skill topic, or a documentation page |
| `retest session <action> [id]` | Drive a persistent browser session (`open`, `look`, `try`, `close`, `list`) |
| `retest mcp [options]` | Run the MCP stdio server exposing `run`, `open`, `look`, `try`, `close`, `verify` and `score` |
| `retest score <url> \| [files...]` | Grade how testable one page is without a config, or how honest a suite's tests are and how testable the pages they end on are, from 0 to 100, with a ranked fix list ([Score a page or a suite](../score.md)) |
| `retest help [command]` | Show help for any command |

## `retest init` options

- `--app <name=url>`: app name and base URL (for example `web=http://localhost:3000`).
- `--start <command>`: command that starts the app server.
- `--browser <name>`: `chromium`, `chrome`, `edge`, `firefox` or `webkit`.
- `--ci <name>`: write a CI workflow (`github` writes `.github/workflows/retest.yml`, asking for Node `^24.12`, adding an AppArmor step for Chromium, and naming each `env()` variable from `retest.config.ts` for secrets and judges' credentials as commented `env:` lines, or one example line without a readable config; not yet run on GitHub).
- `--install` / `--no-install`: run or skip package manager installation.
- `--no-skill`: skip installing `.agents/skills/retest` and `.claude/skills/retest`.
- `--mcp <names>`: set up the `retest mcp` server for these agents, with commas between: `claude` (`.mcp.json`), `codex` (`.codex/config.toml`), `grok-build` (`.cursor/mcp.json`) and `antigravity` (`.agents/mcp_config.json`). Run by a coding agent, `init` sets up that agent alone ([Coding agents](../coding-agents.md#set-it-up-with-retest-init)).
- `--no-mcp`: set up the MCP server for no agent.
- `--yes`: accept defaults for all prompts without flags.

## `retest doctor` options

- `--config <path>`: config path (default `retest.config.ts`).
- `--remove-simulators`: delete the iOS simulators Retest keeps between runs, and no others. One that a run is using stays. Runs no check ([Kept simulators](../phones-and-desktop.md#kept-simulators)).

## `retest install` options

Engines: `chromium` (default when omitted), `firefox`, `webkit`, `chrome`, `msedge`, `webdriveragent`, `mac2`, `supervisor`.
`chromium` installs Chromium's headless shell and Playwright's `ffmpeg`, which a headless run needs.

`retest install media` is removed and exits 2.
Run `npx retest install chromium`, which installs Playwright's `ffmpeg` beside the browser.

- `--with-deps`: install Linux system libraries with browsers via Playwright's installer.
- `--headed`: with `chromium`, also install the full Chromium, which `--headed` and `headless: false` need.
- `--list`: show pinned builds and local cache status without downloading.
- `--verify`: with `--list`, read each installed build's files again and compare them with the install record.
- `--json`: with `--list`, print one JSON document.

## `retest list` options

Arguments may name files or folders. A folder stands for every test file in it and below it; a folder with no test file is a usage error, a file inside a named folder runs once and whole, and a missing path says `<path> does not exist.`

- `--config <path>`: config file (default `retest.config.ts`).
- `--grep <text | /pattern/flags>`: keep tests whose full title contains `<text>` or matches `/pattern/flags`.
- `--tag <expression>`: filter by boolean tag expression (`and`, `or`, `not`, parentheses).
- `--target <app=name>`: filter by app target (repeatable).
- `--last-failed`: list tests that did not pass in `.retest/last-run.json`, including unsteady tests.
- `--json`: print one JSON document (no JSON Schema published for `list --json`).

## `retest run` options

- `--config <path>`: config file (default `retest.config.ts`).
- `--browser <name|path>`: run without a config using `chromium`, `firefox`, `webkit` or a Chromium/Chrome binary path. Refused when a config file exists.
- `--base-url <url | app=url>`: override base URL (repeatable for named apps).
- `--grep <text | /pattern/flags>`: keep tests whose full title contains `<text>` or matches `/pattern/flags` (`g` and `y` flags refused).
- `--tag <expression>`: filter by declared tag expression.
- `--target <app=name>`: select target per app (repeatable).
- `--last-failed`: rerun tests that did not pass in `.retest/last-run.json`, including unsteady tests.
- `--reporter <name>`: `human`, `jsonl`, `agent`, `html` or `junit` (`junit` prints the human report and writes `<run>/junit.xml`).
- `--output <dir>`: write run folder to `<dir>` (must be empty or nonexistent; default `.retest/runs/<time>`).
- `--timeouts <list>`: comma-separated millisecond timeouts (`collection`, `setup`, `action`, `navigation`, `assertion`, `test`, `cleanup`).
- `--workers <n>`: parallel file processes (default half CPU cores, min 1). Retest refuses counts with leading zeros, such as `01`.
- `--browsers <n>`: browsers per target (default one per worker).
- `--retries <n>`: rerun a test that failed or ended in an error, from `0` to `100` (default: config `retries`, or `0`). Overrides config `retries`, so `--retries 0` turns retries off. A test that passes on a retry is `unsteady`, never `passed`. Cannot go with `--keep`. See [Retries](../run.md#retries).
- `--shard <i/n>`: run one share of the test files (such as `1/4` or `--shard=1/4`). Test files are sorted by path and cut into `n` near equal shares. A file of setups alone is in none. Each share runs the setups its tests need. Every share plans the whole selection first and writes a selection fingerprint. An empty share exits 0 and prints `Share <i>/<n> has no tests to run.` when other shares have tests to run; when the whole selection matches nothing or only skipped tests, every share exits 2.
- `--repeat-each <n>`: run each chosen test `n` times in its target's process. Each repeat is its own result (`repeat: 1` to `n` when `n` is 2 or more). One failed repeat fails the run. Setups run once per target.
- `--playwright`: run Playwright `.spec.*` files via `retest/playwright`.
- `--allow-only`: permit `test.only` when `CI` is set.
- `--update-screenshots`: update baselines for `toHaveScreenshot()`.
- `--update-snapshots`: write baselines for `toMatchAriaSnapshot()` from the tree each check reads.
- `--strict`: fail the run on a rule warning (exit 2, labelled `Warning in a strict run`, class `no_assertions`) even when `retest.config.ts` sets `strict: false`. Every run is strict by default. Cannot go with `--no-strict`.
- `--no-strict`: let a test with a rule warning pass the run with exit 0. Warnings are still printed. Has no effect on `{ raw: true }` tests, which run in strict runs too.
- `--headed`: show browser windows. Chrome and Chromium work on Linux under `xvfb-run`. Without a display, the launch error does not name the missing display. Firefox and WebKit headed runs are not yet checked.
- `--agent` / `--no-agent`: force agent or human terminal report.
- `--keep`: run one test (`file:line`) in the session holder and keep its failing screen open; allowed only with `--config`, `--target`, `--strict` and `--no-strict`.
- `--record <off|on|on-failure>`: set video recording for one run. Replaces config `record` and `keep`, keeps `apps`, `fps`, `size` and `required`. Cannot go with `--keep`; `--record off` exits 2 when `recording.required: true`.
- `--watch`: run the chosen tests, then watch the project folder and rerun on file changes. Cannot go with `--output`, `--update-screenshots`, `--update-snapshots` or `--keep`.

## `retest verify` options

`retest verify` takes the same files, config and selection as `retest run`: `--config`, `--browser`, `--base-url`, `--grep`, `--tag`, `--target`, `--last-failed`, `--timeouts`, `--output`, `--playwright`, and `--agent` / `--no-agent`. Its first run is always strict, with no retry. Two flags are its own:

- `--mutations <list>`: comma-separated mutants to run (`network-fail`, `skip-action`; default both).
- `--json`: print the result as one JSON document. Cannot go with `--agent`.

It runs tests on every target. On a phone or a Mac app, `network-fail` is `not_applicable`: Retest cannot see the app's requests.

Exit codes: `0` when every mutant was killed or not applicable, `1` when a mutant survived or a test failed its first run, `2` as for `retest run` (a rule's warning included) or when a mutant has no verdict and none survived.

## `retest inspect`, `report`, `guide`, `session`, `mcp` options

- **`inspect <run-folder>`:** `--json`, `--test <id>`, `--target <app=name>` (repeatable), `--repeat <n>` (with `--test`, counted from 1). `inspect` does not hide a secret in its code frame.
- **`report <run-folder>`:** writes `report.html` into `<run-folder>` (no options beyond `-h`/`--help`).
- **`report merge <folder>...`:** `--output <dir>` (new folder for merged `events.jsonl`, `result.json`, copied `artifacts/` and `diagnostics/`, and `report.html`; default `.retest/runs/<time>`; does not copy `logs/`). Prints the terminal summary. Takes share folders from `--shard` only and exits 2 on missing, out-of-range, duplicate, mismatched or unsafe shares.
- **`guide [topic]`:** skill overview (no topic), skill topic (`fix`, `playwright`, `refused`, `rules`, `shape`, `write`), user doc index (`docs`), or user doc page (`docs/start`, `docs/write`, `docs/reference/cli`, etc.).
- **`session <open|look|try|close|list> [id]`:** `--config <path>`, `--app <name>` (with `open`), `--target <name>` (with `open`), `--in <part>` (with `look`), `--trace` (with `look`), `--from <file | ->` (with `try`), `--json`.
- **`mcp`:** `--config <path>`.

## `retest score` options

- `--browser <name|path>`: `chromium` (default), `firefox`, `webkit`, or a Chromium's path. With an address, `retest score` reads no config.
- With test files, `retest score` runs `retest verify` and takes the same files, config and selection flags as `retest run`. It grades app testability on browser pages and Electron windows only; with none, strict tests and killed mutants alone make the score.
- `--min-score <n>`: exit 1 when the score is below `n`, a whole number from 0 to 100.
- `--json`: print the result as one JSON document.
- `--agent`: print the card for coding agents, ending with the next step.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Passed or unsteady, and cleaned up (or read/installed/listed cleanly). |
| `1` | One or more tests failed a check, host check, required AI check, strict diagnostics rule or `session try` line, or called a Retest API wrongly (a `usage` failure inside a test, such as a `secret()` where none may go). For `retest score`, a score below `--min-score`. |
| `2` | Usage error on the command line, invalid config, a test's call to an API Retest leaves out (`unsupported`, such as `page.evaluate()`), missing secret, missing browser/build, collection/setup/cleanup failure, lost browser or app server, inconclusive required AI check, incomplete required diagnostics or recording, `test.only` under `CI`, or a rule warning in a strict run (the default). For `retest score`, a page that did not open or answered 400 or more, a failed run, or a page a test ended on that could not be graded. |
| `130` | Interrupted by SIGINT (Ctrl+C) or programmatic stop. |
| `143` | Stopped by SIGTERM (or Ctrl+Break on Windows). |

A dead app server in the same run as an unrelated failed test exits 1, not 2. For `retest report merge`, the exit code is worked out again from the merged tests and is never better than the worst share: `0` passed or unsteady, `1` a test failed, `2` a share is unreadable, missing, mismatched or incomplete, or the merged run could not check everything, `130` a share was interrupted, `143` a share was stopped by SIGTERM.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `CI` | Refuses `test.only` unless `--allow-only` is passed (any value except empty, `0`, `false`) |
| `CLAUDECODE`, `CODEX_THREAD_ID`, `CODEX_SANDBOX`, `CURSOR_AGENT`, `ANTIGRAVITY_AGENT`, `GEMINI_CLI`, `AGENT`, `AI_AGENT` | Auto-select compact agent terminal output unless `--reporter` or `--no-agent` is set |
| `GITHUB_ACTIONS` | Prints a `::error file=...,line=...::...` annotation for each failed check (and `::warning` for an unsteady test) when the reporter is not `jsonl` |
| `GITHUB_STEP_SUMMARY` | Appends a Markdown run summary table (with `Unsteady` when any test is unsteady and `Setups` when the run has setups) and failed or unsteady test list to this file |
| `GITHUB_WORKSPACE` | Makes GitHub Actions annotation file paths relative to this folder |
| `PLAYWRIGHT_BROWSERS_PATH` | Custom folder for Playwright browser installs |
| `RETEST_SESSION_IDLE_MS`, `RETEST_SESSION_HOLD_MS` | Override session idle timeout (default 30 min) and max hold (default 2 h) in ms |
| `XDG_RUNTIME_DIR`, `TMPDIR` (`TEMP`, `TMP` on Windows) | Shared temporary/socket location for session holder and raw Playwright sockets |
