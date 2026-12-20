# CLI

The `retest` command sets up Retest in a Playwright project and verifies its tests. Run it in the folder where you run `npx playwright test`.

```sh npm
npx retest verify
```

```sh pnpm
pnpm exec retest verify
```

```sh yarn
yarn retest verify
```

```sh bun
bunx retest verify
```

## Commands

```text
Verify the effectiveness of your Playwright tests.

Usage
  npx retest init                          Set up Retest interactively
  npx retest verify [Playwright arguments] Verify your tests without prompts
  npx retest --help                        Show help
  npx retest --version                     Show the installed version

Examples
  npx retest verify tests/cart.spec.ts
  npx retest verify --project=chromium

Use a test environment where you can safely repeat sign-ins and writes.
```

`npx retest --help`, or `npx retest` alone, prints this usage, and `--version` prints the installed version.

## `retest init`

Run `npx retest init` in an interactive terminal to choose tests and set up Retest. It asks, in order:

1. **Tests.** Choose by number, or press Enter for all. With several projects, choose projects first.
2. **Development dependency.** Skipped when `package.json` already lists `retest`.
3. **Agent skill.** Copies the bundled skill into your coding agents' skill folders.
4. **GitHub Actions.** Writes a workflow that verifies every test on pull requests. Skipped when a `retest.yml` or a workflow that runs `retest verify` exists. See [Continuous integration](../continuous-integration.md).
5. **Safety.** Asks whether the tests are safe to repeat. Yes runs them as `retest verify` would.

Questions 2 to 5 default to no, and you can run init again.

```text
Retest · 2 tests found
  1. [chromium] › cart.spec.js › adds a lamp to the cart
  2. [chromium] › cart.spec.js › shows the shop heading
Select tests to verify by number, separated by commas [all] 1
Add Retest as a development dependency (npm install -D retest@2.0.0-beta.1)? [y/N]
Project skill folders · .agents/skills/retest, .claude/skills/retest
Install the Retest skill for your coding agents? [y/N]
Add a GitHub Actions workflow to verify all tests on pull requests and upload the HTML report? [y/N]
Retest repeats real actions, including sign-ins, writes and Playwright setup. Use data you can reset.
Is it safe to repeat this test? [y/N] y
```

Init picks the package manager from the `packageManager` field in `package.json`, then from your lockfile, and defaults to npm. With lockfiles of two package managers, it skips the dependency and workflow questions.

Init detects Claude Code, Codex, Cursor and GitHub Copilot from files such as `.claude` or `AGENTS.md`, or from their command on your `PATH`. Claude Code gets `.claude/skills/retest`, and the others `.agents/skills/retest`. An agent that already has the skill gets no copy.

### When init stops

Init refuses to start, with exit code `2`, when you pass it arguments, when standard input or output isn't a terminal, or when `CI` is set. Use `retest verify` there.

Ctrl-C at a question, or no to the safety question, prints `Verification cancelled. No tests were run. Any setup changes remain in place.` and exits with code `0`. Steps you approved stay in place.

If you choose some tests and a title contains `›` or a line break, init stops with exit code `2`, because Playwright can't read that test list. Use `retest verify` with a Playwright filter.

## `retest verify`

```sh
npx retest verify
npx retest verify tests/cart.spec.ts
npx retest verify --project=chromium
npx retest verify --grep="checkout"
```

`verify` asks no questions, so use it in CI, from coding agents and for reruns. It runs your tests with Playwright, then the later runs: a comparison run for each selected test or group, and one run for each simulated failure. See [How it works](../how-it-works.md).

### Playwright arguments

Retest forwards Playwright arguments with the overrides below. File filters, `--project`, `--grep` and `--workers` work as usual. Later runs target individual tests when possible. [Test selection](configuration.md#playwright-settings-retest-changes) explains when other tests can run again.

### Arguments Retest sets

Retest adds its own arguments after yours, so its values win.

| Argument | Under Retest |
| --- | --- |
| `--retries` | Always `0`. Retries set with `test.describe.configure()` still apply. |
| `--reporter` | Configured reporters run on the first run. Retest suppresses Playwright terminal output throughout. |
| `--output`, `--trace` | All runs use temporary output and request tracing off. |
| `--shard`, `--test-list` | An explicit shard or list keeps its selection on later runs. |
| `--last-failed` | Retest stops with exit code `2`. Its temporary folder has no previous run to select from. |
| `--list`, `--help` | Retest stops with exit code `2`, because Playwright starts no test. |

[Configuration](configuration.md#playwright-settings-retest-changes) lists the other Playwright settings Retest changes.

### Output

```text
Running Playwright tests…
Running comparison…
Simulating a failed request…
Simulating a skipped action…
Running comparison…
Simulating a failed request…
Simulating a skipped action…
Verified         tests/cart.spec.js:3  adds a lamp to the cart (chromium)
Needs attention  tests/cart.spec.js:10  shows the shop heading (chromium)
                 The test passed despite a simulated HTTP 500 response to the POST request.
                 The test passed even when Retest skipped the click on line 12.

2 tests evaluated: 1 verified, 1 needs attention.

Next steps
  Review the expected result and the assertion at tests/cart.spec.js:10.
  npx retest verify tests/cart.spec.js:10 --project=chromium
  Open retest-report/index.html.
```

Progress lines go to standard error, and the verdicts and next steps to standard output. If Retest can't finish, it prints the reason instead. [Understanding results](../understanding-results.md) explains each verdict.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Every test got **Verified** or **No simulation**. Also `--help`, `--version`, and an `init` you stopped before it ran tests. |
| `1` | At least one test got **Test failed** or **Needs attention**. |
| `2` | Retest couldn't finish, or a test got **Inconclusive** and none got code `1`. Also an unknown command, and an `init` that refused to start or failed. |

## Files

Every verification replaces the HTML report, `retest-report/index.html`: one HTML file with no scripts or external requests. If Retest can't write it, Retest prints `Could not write the HTML report.` and keeps the exit code.

Init writes only what you approve: `retest` in `package.json` and the lockfile, the skill in `.claude/skills/retest/` or `.agents/skills/retest/`, and `.github/workflows/retest.yml`. It never replaces an existing skill or workflow.
