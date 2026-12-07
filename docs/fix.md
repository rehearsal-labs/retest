# Fix failures

After this page you can read failure cards, inspect saved runs without rerunning tests, generate HTML reports, inspect console and network diagnostics, and debug a failing screen live with `--keep`.

## Read a failure card

When a test fails, Retest prints one card with:

- The failed check, locator and page title/URL.
- Expected and received values (or a diff) and how long Retest waited.
- The source line in your test file.
- The failure screenshot path and diagnostics summary.
- Exact `Rerun` and `Inspect` commands for that test and variant.

Every run saves its events to `.retest/runs/<time>/` so you can examine a failure without rerunning the suite.

## Inspect a run folder

`retest inspect` reads any run folder without launching a browser. If a run was killed before finishing, `inspect` rebuilds the result from `events.jsonl` and marks it incomplete.

```sh
npx retest inspect .retest/runs/<time>
npx retest inspect .retest/runs/<time> --json
npx retest inspect .retest/runs/<time> --test "tests/tasks.retest.ts > saves a task"
npx retest inspect .retest/runs/<time> --test "tests/tasks.retest.ts > saves a task" --target desktop=chromium
```

With `--test`, `inspect` prints the step-by-step timeline: navigations with their cause (`goto`, `action` or `page`), every action and duration, every check with look count, console messages and network requests on the same clock, screenshots, downloads and AI checks.

## Open the HTML report

Generate a self-contained HTML report during or after a run:

```sh
npx retest run --reporter html
npx retest report .retest/runs/<time>
```

`report.html` lives inside the run folder, needs no server and makes no network requests. Open it directly in a browser. It shows:

- Run status, exit code, warnings and failures first.
- Failure screenshots, screenshot comparison diffs (expected, actual, diff side by side) and code frames.
- Per-test timelines, console and network tables, AI check verdicts and browser/build versions.
- Inline video playback for recorded runs, where clicking any timeline step seeks the video to that moment.

## Debug live on the failing screen

Run one test with `--keep` to hold its browser open when it fails:

```sh
npx retest run tests/tasks.retest.ts:3 --keep
```

Retest writes the final run result first, prints a short trace, and names the open session (such as `s1`). Then inspect the screen and try single lines of test code against it:

```sh
npx retest session look s1
npx retest session look s1 --in 'region "Cart"'
npx retest session look s1 --trace
npx retest session try s1 'await expect(page.getByTestId("total")).toHaveText("$53")'
npx retest session close s1
```

- Put the tried line in single quotes in a shell, or pass `--from file.txt` (`--from -` for stdin), so the shell does not expand `$` values.
- Every `try` runs under Retest's rules. A passing `try` never counts as a passing test; run `retest run` after fixing the app.
- See [Coding agents](coding-agents.md) for the full session loop and MCP tools.

## Console and network diagnostics

Retest captures console messages, uncaught runtime errors and network requests automatically for every browser test (passing and failing) and writes them to `<run>/diagnostics/`.

- Chromium captures the page, all same-site and cross-site frames, dedicated workers and service workers.
- Firefox and WebKit capture the page, all frames and dedicated workers (no service workers).
- Shared workers, request/response headers and bodies are never captured. URLs have credentials, query strings, fragments and token-like path segments scrubbed before saving, and every secret is replaced with `{{name}}`.

Fail tests automatically on page errors with `diagnostics` in `retest.config.ts`:

```ts
diagnostics: {
  strict: {
    runtimeErrors: true,
    consoleErrors: false,
    transportFailures: true,
    httpErrors: true,
    allow: ['/favicon.ico'],
  },
  requireComplete: false,
}
```

- Matching a `strict` rule fails a passing test with `host_check_failed` (exit 1) and points to the record ids in the diagnostics file.
- If a strict rule's capture is `partial` or `unavailable`, or if `requireComplete: true` and any capture is not `complete`, the test ends `error` (`reporting_failed`, exit 2).
- Set `diagnostics: { capture: false }` to turn capture off.

## Run folder layout

Default output folder: `.retest/runs/<time>/`.

```text
<run>/events.jsonl                                     version 1 JSONL events, flushed live
<run>/result.json                                      summary written once at the end
<run>/report.html                                      HTML report (with --reporter html or retest report)
<run>/logs/<file-slug>.log                             test file stdout and stderr
<run>/logs/browser-<target>.log                        browser output (logs/browser.log without config)
<run>/logs/app-<name>.log                              app server output
<run>/artifacts/<test-slug>-<attempt>[-<app>]-failure.png  failure screenshots
<run>/artifacts/<attempt>/<app>/recording-1.webm       recordings (or .mp4 for native apps)
<run>/artifacts/<attempt>/<app>/downloads/<name>       saved downloads
<run>/artifacts/<attempt>/<app>/<name>-<look>-diff.png failed screenshot baseline diffs
<run>/diagnostics/<test-slug>-<attempt>[-<app>].jsonl  console and network records per session
.retest/last-run.json                                  failures for --last-failed
```

Temporary `states/` (saved sign-in cookies) and `uploads/` (files staged on disk from uploaded content) exist only while the run is active and are removed when a run ends cleanly. See [Artifacts and events reference](reference/artifacts-and-events.md) for retention rules, safe artifact reading and pixel withholding around secrets.
