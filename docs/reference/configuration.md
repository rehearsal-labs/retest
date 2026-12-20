# Configuration

Retest has one setting, `concurrency`, which you set in your Playwright config. Everything else comes from Playwright.

```ts
import { defineConfig } from '@playwright/test'

export default defineConfig({
  metadata: {
    retest: {
      concurrency: 2,
    },
  },
})
```

| Option | Type | Default |
| --- | --- | --- |
| `concurrency` | `number` | `1` |

## `concurrency`

The maximum number of Playwright commands Retest runs concurrently after the initial run.

Each simulated failure gets its own Playwright command. The setting changes how long verification takes, not how Retest judges a test. Retest reads only the top-level `metadata`, not a project's.

### Before you raise it

Raise `concurrency` only when your tests are isolated:

- The app is started once, before verification. Overlapping runs that start it on the same port can stop verification.
- Each test creates its own data and never resets shared data.
- No two tests share an account whose state changes, such as a cart. Two copies of a test can run at once.
- Saved sign-in state has [one path per run](../authentication.md#session-isolation).

### Concurrency and workers

Playwright's `workers` apply inside each command, so the two multiply: `concurrency: 2` with `workers: 4` runs up to eight browsers at once.

Worker indexes restart at 0 in each command, so tests that pick an account by `testInfo.workerIndex` or `testInfo.parallelIndex` can pick the same one.

### Invalid values

`concurrency` must be a positive whole number. A value such as `0`, `1.5` or `'2'` stops verification after the initial run, with exit code `2`.

```text
Set metadata.retest.concurrency in your Playwright config to a positive whole number.
```

## Environment variables

`NO_COLOR` turns off color, which Retest uses only in a terminal. `CI` makes `npx retest init` stop with exit code `2`. Retest passes your environment to Playwright.

## Playwright settings Retest changes

- **Retries.** Retest sets `--retries=0`. Retries set with `test.describe.configure()` still apply.
- **Reporters.** Yours run in the initial run only. Retest suppresses runner output in the terminal.
- **Output.** Every run requests tracing off and overrides `outputDir` with a private temporary folder. Retest removes it after the run, including automatic screenshots, videos and error context. Tests and reporters can still save their own files elsewhere.
- **Test selection.** Later runs target a test by Playwright ID where possible. Serial suites, suite retries, setup dependencies and explicit shards or test lists can require broader runs.
- **HTML report.** Never opens on its own. Use `npx playwright show-report`.
- **Browser.** A test that sets `connectOptions` or launches its own browser bypasses Retest.
