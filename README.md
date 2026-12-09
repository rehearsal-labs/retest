<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/rehearsal-labs/retest/main/docs/assets/retest-dark.svg">
    <img alt="retest" src="https://raw.githubusercontent.com/rehearsal-labs/retest/main/docs/assets/retest-light.svg" width="600">
  </picture>
</p>

<p align="center"><b>The open-source deterministic verification engine for coding agents.</b></p>

End-to-end tests for web, phone and desktop apps, held to rules that refuse a pass the test did not prove. Retest runs new `.retest.ts` files, and your existing Playwright `.spec.ts` files with `--playwright`.

```sh
npx retest score http://localhost:3000
npx retest verify --playwright --browser chromium --base-url http://localhost:3000
npx retest init
```

- `score` rates how testable a web page is, out of 100, and lists the fixes worth the most points. Given test files, it grades the suite.
- `verify` runs each passing test again with its last write request failing, then with its last input step skipped, and names every test that still passes. With a `retest.config.ts` it needs neither flag.
- `init` writes a config, an example test, the skill that teaches coding agents Retest, and the MCP server entry for Claude Code, Codex, Grok Build and Antigravity CLI.

## What Retest refuses to pass

When a model writes the code and a model decides the tests pass, nothing was verified. Retest's own process judges every check, on a look at the page it took itself. Each refusal or warning names its rule and says what to do, and a warning fails the run unless you turn strict runs off.

- A secret leaving the run. Retest types it only on allowed origins, and every text record shows `{{name}}` (R1).
- A test that checks nothing on the page (R2).
- A check that passed only because it ran before the app answered (R2, `stale_check`).
- A pass decided by a model. No model acts on the page either (R3).
- A lost browser, an unfinished step, or an input nobody knows arrived (R4).
- A failure, even one the test caught. A test that passes only on a retry is `unsteady` (R5).
- A check judged by the test's own code, such as a predicate function or a script in the page (R6).
- A forced click, or a click on a covered, hidden or disabled element (R7).
- A dialog or file picker nobody waited for (R8).
- In a `.retest.ts` file, a name or text that matches only part of what the page shows (R9).
- A test that still passes when `retest verify` fails its last write request or skips its last input step (`mutant_survived`).

A test that asks for Playwright's own page with `{ raw: true }` gives up R7, R8 and its secrets, and its result says so. Read [the nine rules](docs/rules.md) and their limits.

## Start

Retest runs on Node.js 24.12 or later on macOS, Linux or Windows x64. Save this test as `tests/task.retest.ts`:

```ts runnable
import { expect, test } from 'retest'

test('saves a task', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill('Release checklist')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})
```

Set up the project, install Chromium, run the test, and check that it fails when saving breaks. The test opens your app at the `baseUrl` in `retest.config.ts`, which `init` sets to `http://localhost:3000`. Start your app there first, or give the config a [`start` command](docs/start.md#starting-the-app-server):

```sh
npx --yes retest init --yes --browser chromium
npx retest install --with-deps chromium
npx retest run
npx retest verify tests/task.retest.ts
```

A check can also compare a page's whole ARIA tree against a saved one with [`toMatchAriaSnapshot()`](docs/reference/matchers.md#aria-snapshot-comparison-tomatchariasnapshot).

Documentation: [get started](docs/start.md), [write tests](docs/write.md), [run tests](docs/run.md), [verify tests](docs/verify.md), [score a page or a suite](docs/score.md), [fix failures](docs/fix.md), [CI and containers](docs/ci.md), [from Playwright](docs/from-playwright.md), [phones and desktop](docs/phones-and-desktop.md), [coding agents](docs/coding-agents.md) and the [reference](docs/reference/README.md). On GitHub: [architecture](https://github.com/rehearsal-labs/retest/blob/main/docs/architecture.md) and [contributing](https://github.com/rehearsal-labs/retest/blob/main/CONTRIBUTING.md).

## License

[Apache-2.0](LICENSE). Retest runs on your own machine and needs no account. It sends no usage data. Want agents that explore your app, check each pull request, repeat every failure blind before calling it a bug, and write Retest tests from the flows you save? Request early access at [rehearsal.dev](https://rehearsal.dev).

Thanks to Blake Embrey, who published the earlier `retest` package on npm and passed the name on.
