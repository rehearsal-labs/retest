<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/rehearsal-labs/retest/main/docs/assets/retest-dark.svg">
    <img alt="retest" src="https://raw.githubusercontent.com/rehearsal-labs/retest/main/docs/assets/retest-light.svg" width="600">
  </picture>
  <br>
  by <a href="https://rehearsal.dev"><b>Rehearsal</b></a>
</p>

<p align="center">
  <b>One test across web, mobile and desktop.</b>
</p>

Retest drives browsers through Playwright and holds every test to [nine rules](docs/rules.md). Retest is built for software engineers and coding agents. Every run saves its events so you can read them without rerunning tests. Coding agents can keep a failing page open, look at it and try a line.

## Install

Retest runs on Node.js 24.12 or later on macOS, Linux or Windows x64.

```sh
npx --yes @rehearsal-labs/retest init --yes --browser chromium
npx retest install --with-deps chromium
```

At an interactive terminal, run `npx @rehearsal-labs/retest init` to answer prompts (default browser: Google Chrome). Once your app runs at `http://localhost:3000` or `start` is set in `retest.config.ts`, check the setup with `npx retest doctor`.

## First test

Save this test as `tests/task.retest.ts`:

```ts runnable
import { expect, test } from '@rehearsal-labs/retest'

test('saves a task', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill('Release checklist')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})
```

Run it:

```sh
npx retest run
```

## What Retest refuses to pass

- A test that checks nothing on the page fails the run.
- A model never acts on the page or passes a test.
- Nothing in a run turns a failure, unfinished step or lost browser into a pass.
- Retest refuses forced clicks and clicks on covered, hidden or disabled elements.
- A dialog or file picker nobody waited for fails the test.
- Secrets stay out of test code, and every text Retest writes shows them as `{{name}}`.

## Documentation

- [Get started](docs/start.md): install Retest, configure apps and run your first test.
- [Write tests](docs/write.md): locators, actions, matchers, secrets, inboxes and routes.
- [Run tests](docs/run.md): filters, browsers, parallelism, timeouts, reporters and exit codes.
- [Fix failures](docs/fix.md): inspect runs, open HTML reports and debug on a live screen.
- [CI and containers](docs/ci.md): GitHub Actions, Ubuntu AppArmor and Docker.
- [Trust rules](docs/rules.md): the nine rules (R1 to R9) and raw Playwright access.
- [From Playwright](docs/from-playwright.md): run `.spec.ts` files with `--playwright` and key differences.
- [Phones and desktop](docs/phones-and-desktop.md): iOS simulators, macOS apps, Electron and Android status.
- [Coding agents](docs/coding-agents.md): `--keep`, `retest session`, skills and `retest mcp`.
- [Reference](docs/reference/README.md): full CLI, config, API, matcher, artifact and host lists.
- [Architecture](https://github.com/rehearsal-labs/retest/blob/main/docs/architecture.md) and [Contributing](https://github.com/rehearsal-labs/retest/blob/main/CONTRIBUTING.md).

## License

[Apache-2.0](LICENSE). Built by [Rehearsal](https://rehearsal.dev). You never need Rehearsal to use Retest.
