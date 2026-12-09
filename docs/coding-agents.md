# Coding agents

After this page you can run Retest in compact agent mode, debug failures live with `--keep` and `retest session`, install and read Retest's agent skill, and connect an MCP client with `retest mcp`.

## Agent report mode

When Retest detects a coding agent environment variable (`CLAUDECODE`, `CODEX_THREAD_ID`, `CODEX_SANDBOX`, `CURSOR_AGENT`, `ANTIGRAVITY_AGENT`, `GEMINI_CLI`, `AGENT` or `AI_AGENT`), `retest run` prints a short report that ends with the next commands to run:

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
- **`--keep` flags.** `--keep` accepts only `--config`, `--target`, `--strict` and `--no-strict` (refuses `--workers`, `--headed`, `--base-url`, `--timeouts`, `--retries`, `--shard`, `--repeat-each`, `--playwright`, `--record` and `--watch`). `--keep` runs no retries even when `retest.config.ts` sets `retries` ([Retries](run.md#retries)). Its output starts with the run's outcome and exit code. It does not hold Electron, native or `{ raw: true }` screens. `retest session open` needs a browser target: a config with only phone or desktop apps is refused with `no-web-target`.

## Agent skill and `retest guide`

`retest init` installs Retest's coding-agent skill into both `.agents/skills/retest/` (Codex, Grok Build, Antigravity CLI) and `.claude/skills/retest/` (Claude Code), and updates it on re-run when the installed Retest version changes.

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

### Set it up with `retest init`

`retest init` adds the `retest` server to the file each coding agent reads in the project:

| Agent | File |
| --- | --- |
| Claude Code | `.mcp.json` |
| Codex | `.codex/config.toml` |
| Grok Build, formerly Cursor | `.cursor/mcp.json` |
| Antigravity CLI, which replaced Gemini CLI | `.agents/mcp_config.json` |

The Grok Build and Antigravity CLI files follow those tools' docs and were not loaded by the tools. Windows was not run.

At a terminal, `init` asks which agents to set up. It ticks each agent whose command (`claude`, `codex`, `grok` or `agy`) is on `PATH`, or whose file is in the project. Press Enter to take them, type names with commas, or answer `none`:

```text
  Set up the Retest MCP server for which coding agents?
    [x] claude       Claude Code
    [x] codex        Codex
    [ ] grok-build   Grok Build
    [ ] antigravity  Antigravity CLI
  Names with commas, or none (claude, codex) ›
```

`--mcp claude,codex` and `--no-mcp` answer without the question, and `--yes` takes the ticked agents. Run by a coding agent, `init` sets up that agent alone.

The entry runs `npx retest mcp`, or the form of the project's package manager, such as `pnpm exec retest mcp`. It names `PATH`, the temporary folder and each variable of the config's `env()` secrets, never a value. Grok Build's entry names `TMPDIR` only when it is set where `init` runs. `init` reads the config after it installs the packages, since the config imports them. When the config does not load, `init` says so: run it again once the config loads. The entries for Codex and Antigravity CLI raise the tool timeout to 600 seconds, and a timeout you set stays. Antigravity CLI's docs give no way to pass on a variable by its name, so its entry names none.

Other servers and settings in the file stay, and an entry that is already right leaves the file as it is. When `init` cannot change a file safely, it leaves the file as is and prints the lines to set by hand. It does the same for a file behind a link that leads outside the project, for a `.codex/config.toml` that sets servers under `[mcp_servers]` or with dotted keys, and for a `retest` table it did not write, whose lines you check. Codex reads `.codex/config.toml` only in a project you trust. Claude Code asks once before it starts a server from `.mcp.json`.

### Claude Code (`.mcp.json`)

```json
{
  "mcpServers": {
    "retest": {
      "type": "stdio",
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

Set every `${VAR}` of `.mcp.json` in the shell that starts Claude Code. Claude Code warns about one that is not set.

### Codex (`.codex/config.toml`)

```toml
[mcp_servers.retest]
command = "npx"
args = ["retest", "mcp"]
env_vars = ["APP_PASSWORD", "PATH", "TMPDIR"]
tool_timeout_sec = 600
```

Codex ends a tool call after 60 seconds unless `tool_timeout_sec` says otherwise, and a full run can take minutes.

### Grok Build (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "retest": {
      "type": "stdio",
      "command": "npx",
      "args": ["retest", "mcp"],
      "env": {
        "APP_PASSWORD": "${env:APP_PASSWORD}",
        "PATH": "${env:PATH}",
        "TMPDIR": "${env:TMPDIR}"
      }
    }
  }
}
```

### Antigravity CLI (`.agents/mcp_config.json`)

```json
{
  "mcpServers": {
    "retest": {
      "command": "npx",
      "args": ["retest", "mcp"],
      "timeoutSeconds": 600
    }
  }
}
```

Pass `"--config", "/absolute/path/to/retest.config.ts"` in `args` when the agent starts outside the project folder. When MCP input closes, `retest mcp` closes every session it opened and exits.

## Programmatic agent sessions

To drive browser sessions directly from TypeScript without test files or the CLI, see `AgentHost` and `runFiles(..., { keep })` / `runLine()` in [Host API reference](reference/host-api.md).
