# Coding agents

After this page you can run Retest in compact agent mode, debug failures live with `--keep` and `retest session`, install and read Retest's agent skill, and connect an MCP client with `retest mcp`.

## Agent report mode

When Retest detects a coding agent environment variable (`CLAUDECODE`, `CODEX_THREAD_ID`, `CODEX_SANDBOX`, `CURSOR_AGENT`, `GEMINI_CLI`, `AGENT` or `AI_AGENT`), `retest run` prints a short report that ends with the next commands to run:

```text
retest: 1 failed (1) in 6.1s, exit 1
fail tests/task.retest.ts:7 saves a task
  check_failed toHaveText getByTestId('saved-task')
  expected "Release checklist" received "Release checklis" waited 5002ms for toHaveText, looked 14 times, limit 5000ms
next: npx retest inspect .retest/runs/... --test "tests/task.retest.ts > saves a task" --json
next: npx retest run tests/task.retest.ts:3 --keep
      keeps the failing screen open, to look at and try a line on
```

Pass `--agent` to force this output anywhere, or `--no-agent` (or `--reporter human`) to print the full human report inside an agent shell.

When a run has setups, the first line counts tests and setups apart, as in `retest: 5 passed (5), setups: 1 passed, in 1.1s, exit 0`.

An unsteady test prints `unsteady <file:line> <name>` (with `(repeat <k>)` under `--repeat-each`), its first failure, and `attempts <n>, the last one passed`.
The short trace labels an unsteady test `Unsteady` ([Retries](run.md#retries)).

## Keep a failing screen open (`--keep` and `retest session`)

`--keep` runs one test in a background process. When the test fails, Retest writes the result and prints a short trace. The browser stays open so you can look at the screen and try lines:

```sh
npx retest run tests/checkout.retest.ts:3 --keep
npx retest session look s1
npx retest session look s1 --in 'region "Cart"'
npx retest session look s1 --trace
npx retest session try s1 'await expect(page.getByRole("link", { name: "Cart (3)" })).toBeVisible()'
npx retest session try s1 --from line.txt
npx retest session close s1
```

To write a new test from scratch on a live page:

```sh
npx retest session open
npx retest session look
npx retest session try 'await page.goto("/")'
npx retest session close
```

Key session rules:

- **Single quotes in shells.** Wrap tried lines in single quotes (`'...'`) or pass `--from <file>` (`--from -` for stdin) so bash or zsh does not expand `$` prices or backticks.
- **All rules apply.** `try` runs in a test-file process under R1 to R9 (secrets are typed by name only, `look` shows field values with typed secrets written as `{{name}}`, and `force` is refused). Not-found messages match `retest run`, including test-id suggestions and longer-text matches.
- **Try is never a pass.** On an `open` session, a passing line is printed back to keep (unless a check passed on a locator that matched nothing in the session). On a `--keep` failing screen, no line is offered to keep so the agent does not rewrite checks to match a broken app. Only `retest run` decides whether a test passes.
- **Limits and cleanup.** When one session is open, `look`, `try` and `close` need no id. `retest session list` shows open sessions. Sessions close after 30 minutes idle or 2 hours total (configurable via `RETEST_SESSION_IDLE_MS` and `RETEST_SESSION_HOLD_MS`), and the holder exits when its last session closes.
- **`--keep` flags.** `--keep` accepts only `--config`, `--target`, `--strict` and `--no-strict` (refuses `--workers`, `--headed`, `--base-url`, `--timeouts`, `--retries`, `--shard`, `--repeat-each`, `--playwright`, `--record` and `--watch`). `--keep` runs no retries even when `retest.config.ts` sets `retries` ([Retries](run.md#retries)). Its output starts with the run's outcome and exit code. It does not hold Electron, native or `{ raw: true }` screens.

## Agent skill and `retest guide`

`retest init` installs Retest's coding-agent skill into both `.agents/skills/retest/` (Codex, Cursor) and `.claude/skills/retest/` (Claude Code), and updates it on re-run when the installed Retest version changes.

Print the skill or any documentation page from the terminal with `retest guide`:

```sh
npx retest guide                     # print the skill overview and topics
npx retest guide fix                 # print a skill topic (fix, write, shape, rules, refused, playwright)
npx retest guide docs                # list documentation pages
npx retest guide docs/start          # print a documentation page
npx retest guide docs/reference/cli  # print a reference page
```

## Connect an MCP client (`retest mcp`)

`retest mcp` serves the same session holder over MCP stdio with five tools (`run`, `open`, `look`, `try`, `close`), using the skill as server instructions and each skill topic as a markdown resource (`retest://guide`, `retest://guide/<topic>`).

Two more tools run in the server itself and answer the JSON their command's `--json` prints. Call `verify` (`files`, `playwright`, `mutations`) after writing or editing a test, once `run` says it passed: a survivor means the test still passes with the app broken. It follows `retest verify`'s rule for the config and can take minutes. Call `score` (`url` or `files`) on a page before writing its tests, and again after changing the page. With `url` it reads no config, so it works in a folder without one. With `files` it grades the suite as `retest score` does with test files, and follows `retest verify`'s rule for the config.

The MCP `run` tool's text starts with the run's outcome and exit code. Runs are strict by default unless the config sets `strict: false`; passing `strict: false` to `run` works as `--no-strict`.

Pass three things in the MCP client's environment so secrets resolve and MCP shares the same session holder as your terminal:

1. Every environment variable read by `env()` secrets in `retest.config.ts` (never hardcode secret values in config files).
2. `PATH`.
3. The temporary directory (`TMPDIR`, plus `TEMP` and `TMP` on Windows).

### Claude Code (`.mcp.json`)

```json
{
  "mcpServers": {
    "retest": {
      "command": "npx",
      "args": ["retest", "mcp"],
      "env": {
        "APP_PASSWORD": "${APP_PASSWORD}",
        "PATH": "${PATH}",
        "TMPDIR": "${TMPDIR:-/tmp}"
      }
    }
  }
}
```

Ensure every `${VAR}` referenced in `.mcp.json` is set in the shell that starts Claude Code.

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.retest]
command = "npx"
args = ["retest", "mcp"]
cwd = "/absolute/path/to/your/project"
env_vars = ["APP_PASSWORD", "PATH", "TMPDIR"]
tool_timeout_sec = 600
```

Raise the tool timeout (for example `tool_timeout_sec = 600`) so full test runs do not hit a 60-second client timeout. Pass `"--config", "/absolute/path/to/retest.config.ts"` in `args` when starting outside the project folder. When MCP input closes, `retest mcp` closes every session it opened and exits.

## Programmatic agent sessions

To drive browser sessions directly from TypeScript without test files or the CLI, see `AgentHost` and `runFiles(..., { keep })` / `runLine()` in [Host API reference](reference/host-api.md).
