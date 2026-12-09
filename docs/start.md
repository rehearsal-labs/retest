# Get started

After this page you can install Retest, configure your app and browser, verify the setup with `doctor`, and run your first test.

## Prerequisites

- Node.js 24.12 or later on macOS, Linux or Windows x64. Retest runs `.ts` test files with Node's own TypeScript transformer. TypeScript is only for type checking.
- A browser installed through `retest install`, or Google Chrome or Microsoft Edge installed on your machine. Retest downloads nothing unless you ask.
- On Linux, Retest reads the processes it starts with `/bin/ps`. Slim images such as `node:24-slim` leave it out: install the `procps` package on Debian and Ubuntu.
- On Windows x64, Retest also needs its process supervisor (`retest install supervisor`), which requires Rust 1.88 or later and Visual Studio Build Tools.

## Initialize a project

```sh
npx --yes retest init --yes --browser chromium
npx retest install --with-deps chromium
```

Once your app answers at `http://localhost:3000` (or `start` is set in `retest.config.ts`), run `npx retest doctor` and `npx retest run`.

`retest init` creates files that are missing and never overwrites files you already have:

- `retest.config.ts` with the type registration block.
- `tests/example.retest.ts`.
- `tests/tsconfig.json`, extending your project's `tsconfig.json` when present.
- `package.json` updates: adds `test:e2e` and `typecheck:e2e` scripts and dev dependencies (`retest`, `typescript`, `@types/node`).
- `.gitignore`: adds `.retest/`.
- Coding-agent skills in `.agents/skills/retest` and `.claude/skills/retest`, updated when they differ from the installed version. Pass `--no-skill` to omit them.
- The `retest mcp` server in the file each coding agent you pick reads: `.mcp.json` for Claude Code, `.codex/config.toml` for Codex, `.cursor/mcp.json` for Grok Build and `.agents/mcp_config.json` for Antigravity CLI. Other servers in the file stay ([Set it up with `retest init`](coding-agents.md#set-it-up-with-retest-init)).
- `.github/workflows/retest.yml` when you pass `--ci github`.

`init` asks questions only at an interactive terminal with no coding agent detected. Every answer has a flag:

```sh
npx --yes retest init \
  --app web=http://localhost:3000 \
  --start "npm run dev" \
  --browser chromium \
  --mcp claude \
  --install
```

- **Package installation:** `init` installs packages only at an interactive terminal with no coding agent detected, or with `--yes` or `--install`. Otherwise run the install command it prints. Pass `--no-install` to skip installing.
- **Package manager detection:** `init` picks the manager from `packageManager` in `package.json`, then the lock file (`pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`, `package-lock.json`), then the tool that started `init`, then `npm`.
- **Failed installs:** if the package install fails, `init` exits 2 and keeps the files it wrote.
- **Default browser:** `init`'s default browser is Google Chrome (`chrome()`). Pass `--browser` to pick another target; the browser install command depends on the target (`npx retest install --with-deps <browser>`).
- **ES modules:** `init` sets `"type": "module"` in a `package.json` that has no `type`, so Node loads `.retest.ts` files as ES modules without warnings. A `type` set to something else is left as is, and `init` says to change it.

## Install browsers and tools

`retest install` installs browsers through Playwright 1.65.1's installer and builds Retest's pinned native tools:

```sh
npx retest install --with-deps chromium   # Chromium's headless shell and ffmpeg, plus Linux system libraries
npx retest install --headed chromium      # Also the full Chromium, for --headed and headless: false
npx retest install firefox webkit         # Playwright's Firefox and WebKit
npx retest install chrome msedge          # Google Chrome and Microsoft Edge
npx retest install --list                 # List Retest's pinned native tools; downloads nothing
```

- `npx retest install chromium`, and `npx retest install` with no engine, install the headless shell alone. A headless run starts it.
- `--headed` and `headless: false` need the full Chromium. Without it, `retest run --headed` and `retest doctor` stop with the command that installs it, `npx retest install --headed chromium`.

- Playwright stores browsers in `~/Library/Caches/ms-playwright` (macOS), `~/.cache/ms-playwright` (Linux) or `%LOCALAPPDATA%\ms-playwright` (Windows), or in `PLAYWRIGHT_BROWSERS_PATH`.
- Retest stores pinned builds in `~/Library/Caches/retest` (macOS), `$XDG_CACHE_HOME/retest` or `~/.cache/retest` (Linux), or `%LOCALAPPDATA%\retest` (Windows).
- `retest install --list` lists Retest's pinned native tools, not browsers. `retest doctor` checks each browser your config names.
- `retest run`, `retest doctor` and `retest install --list` never download anything.
- Run `retest licences [engine]` to print the verified licence notices kept with installed pinned builds.

## Configure `retest.config.ts`

Retest reads `retest.config.ts` in the current folder, or the file `--config <path>` names. The config loads in Retest's own process only; test files never import it.

```ts
import { app, chrome, chromium, defineConfig, env } from 'retest'

const config = defineConfig({
  apps: {
    web: chromium({
      baseUrl: 'http://127.0.0.1:4173',
      start: { command: 'npm run dev', ready: 'http://127.0.0.1:4173' },
    }),
    desktop: app({
      baseUrl: 'http://127.0.0.1:4173',
      targets: { chrome: chrome(), chromium: chromium() },
    }),
  },
  defaultApp: 'web',
  secrets: { password: env('APP_PASSWORD') },
  tags: ['smoke'],
  states: ['signed-in'],
  locks: ['saves'],
})

export default config

declare module 'retest' {
  interface Register {
    config: typeof config
  }
}
```

The `declare module` block registers your config type once for the TypeScript program. Your editor and `npm run typecheck:e2e` then check app names, tags, states, locks, secrets, inboxes and `testIds`. Retest checks the same rules at runtime too:

- Without a registered config, a test cannot declare `apps` or `state`.
- A config with no `locks` accepts no lock, and one with no `secrets` accepts no secret.
- A config with no `tags`, `states` or `testIds` accepts any string.
- `tap()` exists only when every target of the app emulates a touch screen.

### Starting the app server

When an app declares `start: { command, ready, cwd?, timeoutMs? }`, Retest checks `ready` before the first test that needs it:

1. If the port at `ready` accepts a connection, Retest uses that running server and never stops it.
2. Otherwise Retest runs `command` in a shell (`sh` on macOS/Linux, `cmd.exe` on Windows) in its own process group and logs output to `logs/app-<name>.log`.
3. Retest waits until `ready` answers any HTTP status within `timeoutMs` (or the setup timeout).
4. After each test, Retest asks `ready` again with a 1 s limit. No answer ends the test as not finished (`session_lost`, labelled `Server lost`, exit 2, or exit 1 if another test failed). An app with only `baseUrl` is not asked between tests.
5. When the run ends, Retest stops every server it started, even after Ctrl+C or a forced kill.

## Check the setup with `doctor`

```sh
npx retest doctor
```

`doctor` checks everything without running a test:

- Verifies Node.js 24.12 or later and TypeScript transformation.
- Launches and closes each configured browser target, printing its product, version and executable path.
- Clicks a button on a blank page of its own in each browser, then takes a picture, within the action timeout (10 s by default). An emulated phone gets a tap. No app page is touched. A browser that fails this is a problem, since its tests would fail the same way. The line says what failed and which browser to try.
- Starts and stops each app's `start` server (or checks that `baseUrl` answers).
- Verifies that every `env()` secret variable is set and valid.
- Verifies that each judge's `env()` credential is set, as a run reads it, and that a `retest/evaluation/ai-sdk` judge's packages are installed. It never shows the value and never calls the model.
- Checks the installed Xcode for each iOS simulator or macOS target that a pinned executor drives, as a run checks it.
- Asks `agent-device` whether it lists the emulator or device each Android target names. It boots nothing.
- Checks pinned build checksums and macOS Screen Recording permission when a macOS app is configured.
- Checks Playwright's `ffmpeg` when the config records an app.

`doctor` exits 0 when ready and 2 when something needs fixing, printing the exact fix. When a check fails, logs remain under `.retest/doctor/`.

## Write and run a first test

Create `tests/task.retest.ts`:

```ts runnable
import { expect, test } from 'retest'

test('adds a task and checks the list', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill('Write docs')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByTestId('saved-task')).toHaveText('Write docs')
})
```

Run the suite and check types:

```sh
npx retest run
npm run typecheck:e2e
```

## Windows setup

Retest runs on Windows x64 (checked on Windows Server 2025). Install the process supervisor beside your browsers:

```sh
npx retest install supervisor chromium firefox webkit
```

- `supervisor` builds `retest-supervisor.exe` from the shipped Rust crate and holds every child process in a Windows Job Object, so nothing outlives Retest even after `taskkill /F`.
- Only Windows needs `supervisor`; `retest install supervisor` refuses and exits 2 on macOS and Linux.
- Write `start.command` for `cmd.exe`, not `sh`.
- Paste commands Retest prints into PowerShell or Git Bash, not `cmd.exe`.
- Native Windows apps and Windows on Arm are not built yet.

## Offline installation

Where a machine has no network, pack Retest and its single runtime dependency (`playwright@1.65.1` and `playwright-core@1.65.1`) on a connected machine, point `overrides` in `package.json` at the tarballs, and install with `npm install --offline`. Copy a pre-populated `PLAYWRIGHT_BROWSERS_PATH` folder for browsers.

## Next steps

- [Write tests](write.md) for locators, actions, matchers, sign-in states, secrets and mocked routes.
- [Run tests](run.md) for test selection, browsers, parallelism and exit codes.
- [Configuration reference](reference/config.md) for every `retest.config.ts` key.
