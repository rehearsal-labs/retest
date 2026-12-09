# Moving to 0.6

After this page you can update tests, scripts and result readers written for Retest 0.5.2 to work with Retest 0.6.0 and later.

Retest 0.6.0 runs browsers on Playwright 1.65.1 and removes Retest's own browser drivers while keeping Retest's runner, assertions, reports and [trust rules](rules.md). See [CHANGELOG.md](../CHANGELOG.md) for full details.

## Installing and browsers

- **Playwright dependency:** Retest depends on `playwright@1.65.1` (exact pin). No browser downloads on `npm install`; run `npx retest install --with-deps chromium` (or `firefox`, `webkit`, `chrome`, `msedge`).
- **Removed browser env vars:** `RETEST_CHROMIUM`, `RETEST_HEADLESS_SHELL`, `RETEST_WEBKIT_BUILD` and `RETEST_FIREFOX_ROUTE` do nothing. Use `PLAYWRIGHT_BROWSERS_PATH` or `PLAYWRIGHT_DOWNLOAD_HOST` for custom paths or mirrors.
- **Firefox and WebKit binaries:** Playwright launches only its own Firefox and WebKit builds. Remove `executablePath` pointing at Mozilla Firefox or old WebKit builds.
- **`headlessShell` removed:** `chromium()` selects Playwright's headless shell automatically when headless and refuses `headlessShell` by name.
- **Node types:** add `@types/node` to `devDependencies` (or enable `skipLibCheck: true`) because `page.raw()` references Playwright's types.
- **Offline installs:** pack `playwright@1.65.1` and `playwright-core@1.65.1` beside Retest and point npm `overrides` at them; see [Get started](start.md#offline-installation).
- **Recordings:** web and Electron recordings encode VP9 WebM inside Retest using Playwright's ffmpeg, with PNG thumbnails and fitted frames. In 0.6, `retest install media` is only for phone and macOS apps and refuses on Windows. Retest 2.0.0 removed `retest install media` and records those apps with Playwright's ffmpeg too.
- **Ubuntu AppArmor:** re-apply the AppArmor profile commands Retest prints, as they now target Playwright's Chromium or headless shell path under `~/.cache/ms-playwright`.

## Test and behavior changes

- **Default viewport:** targets without `viewport` or `emulate` open at 1280 by 720. Three named devices adopted Playwright's dimensions (`Pixel 9`, `iPhone 17`, `iPad Pro 11`).
- **Channel discovery:** `chrome()` and `edge()` launch through Playwright channels at their standard install locations; pass `executablePath` on `chromium()` for custom locations. `--browser` also accepts `chromium`, `firefox` or `webkit`.
- **Ambiguous checks:** single-element checks (including `.not`, `toBeHidden()`, layout checks and element `toHaveScreenshot()`) fail immediately as `ambiguous` when multiple elements match.
- **Text comparison:** string checks drop zero-width spaces and soft hyphens and collapse whitespace; `RegExp` checks run against raw text (update `/^Saved \d/` to `/^Saved\s+\d/` when whitespace varies). `toContainText('')` and universal patterns like `/.*/` are refused.
- **Finders and shadow DOM:** roles and labels follow Playwright's role engine; open shadow root matches appear after light DOM matches; `display: contents` web components with visible shadow content read visible; `toBeEmpty()` reads open shadow text.
- **Labels and `aria-disabled`:** `toBeChecked()` and `toHaveValue()` follow `<label>` to its control; `aria-disabled` counts only on roles that support it.
- **Navigation and timeouts:** `goBack()` and `goForward()` with no history entry pass (`stayed: true`). `page.url()` is synchronous and returns the full redacted URL. Per-call `{ timeout }` can exceed default action/assertion timeouts within the test timeout.
- **Screenshots:** `toHaveScreenshot()` defaults to `animations: 'disabled'`, `caret: 'hide'` and `scale: 'css'`. Rewrite 0.5.2 baselines once with `retest run --update-screenshots` (or set `scale: 'device'` to preserve device-scale Chromium baselines).
- **Secrets and pixels:** videos and step pictures keep every field, a secret's included. A secret fill keeps its session's pictures from judges and agents, and keeps no failure picture, until the driver proves the field hides its text (`type="password"`, except on Edge) or that no input went out. Reads answer on password fields and on fields Retest typed a secret into, and a secret Retest knows reads and is recorded as `{{name}}` ([R1](rules.md#r1-secret-stays-out)).
- **Actions and input outcomes:** `fill()` fails if the field rejects the text; key-by-key typing stops on navigation or focus loss (`outcome_unknown`); lost browsers during Playwright actions report `outcome_unknown`; `page.close()` always runs `beforeunload` handlers.
- **Routes:** `page.route()` answers only that page and its frames (use `page.context().route()` to include popups); patterns follow Playwright glob/baseUrl/`URLPattern` rules.
- **Warnings and refusals:** tests with no page checks, only never-matched checks, or only route-mocked main documents pass with `Warning: R2 must-check` (and fail with exit 2 under `--strict`). Every rule refusal uses the 3-line `Refused: R# <name>` format. Omitted Playwright members fail by name as `unsupported`.
- **`toEqual` / `toStrictEqual`:** match Playwright Test semantics and refuse values Playwright compares unsafely (`Blob`, `ArrayBuffer`, `Promise`, opaque built-ins, etc.).
- **New refusals:** made-up documents that could read a secret field (including Chromium service workers in routed tests), unrequested popup windows without recent input, post-last-action file pickers, CSS comments/escapes in pseudo-classes, `test.step` options, Linux/packaged Electron apps and inspector-disabled Electron builds are refused by name.

## Running Retest from code (`runFiles`)

`runFiles` now takes two arguments (`options` and `reporters`), with no custom browser launcher argument:

```ts
await runFiles({ files, rootDir, apps, timeouts, outputDir, strict: true }, [reporter])
```

Remove any third launcher argument and any `launchers` option on `AgentHost`. Retest launches every browser through Playwright.

## Result and event readers (`schemaVersion: 1`)

- All new keys in `result.json` and `events.jsonl` are optional under `schemaVersion: 1` (`warning`, `rawAccess`, `unguardedSteps`, `madeUpResponses`, `madeUpDocuments`, `notEnforced`, `status` on navigation, `observed.read`, `valueWithheld`, `routeScope`, new `command` values `clear`/`focus`/`blur`/`scrollIntoView`). Upgrade readers to 0.6.0+ schemas because strict older readers reject unknown optional keys.
- A warned test keeps `status: 'passed'` with no `failure` and carries `warning`; read it with `testWarning()` / `isWarned()` from `retest/protocol`.
- A `{ raw: true }` pass carries `rawAccess`; read it with `rawAccessUsed()` / `passedWithRawAccess()`.
- Action `setup_failed` results now end `outcome_unknown`. `runtime_error.handledLater`, network `protocol`/`cache`/`transferredBytes` and stopped-download byte counts are no longer populated.
