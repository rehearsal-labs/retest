# Fix failures

After this page you can read failure cards, inspect saved runs without rerunning tests, generate HTML reports, inspect console and network diagnostics, and debug a failing screen live with `--keep`.

## Read a failure card

When a test fails, Retest prints one card with:

- The failed check, locator and page title/URL.
- Expected and received values (or a diff) and how long Retest waited.
- The source line in your test file.
- The failure screenshot path and diagnostics summary.
- Exact `Rerun` and `Inspect` commands for that test and variant.

```text
  ✗ tests/tasks.retest.ts › saves a task  5.3s

    Check failed     toHaveText
    Locator          getByTestId('saved-task')
    Page             "Tasks" at http://127.0.0.1:62029/
    - Expected       "Release checklist"
    + Received       "Release checklist (draft)"
    Hint             The received text holds the expected text inside a longer text.
    Compared         whole text, zero-width spaces and soft hyphens dropped, ends trimmed, each run of spaces or line breaks read as one space
    Waited           5s for toHaveText, looked 14 times, 1 gave no answer, limit 5s

    tests/tasks.retest.ts:7:48
      5 │   await page.getByLabel('Title').fill('Release checklist')
      6 │   await page.getByRole('button', { name: 'Save' }).click()
    › 7 │   await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
      8 │ })

    Screenshot       .retest/runs/2026-12-07T03-56-25.240Z/artifacts/tests-tasks-retest-ts-save-0tbqrmr0qfa7z-430ufox32d-web-1fszmh3anyupd-failure.png
    Diagnostics      web: console empty · network 1 request · .retest/runs/2026-12-07T03-56-25.240Z/diagnostics/tests-tasks-retest-ts-save-0tbqrmr0qfa7z-430ufox32d-web-1fszmh3anyupd.jsonl
    Rerun            npx retest run tests/tasks.retest.ts:3
    Inspect          npx retest inspect .retest/runs/2026-12-07T03-56-25.240Z --test "tests/tasks.retest.ts > saves a task"
```

Card details:

- **Diagnostics scope:** a failure card leaves out the long `Scope` paragraph. Only an Electron failure keeps a `Scope` note: Retest does not capture the main process, and each window's capture covers that window only. `retest inspect` keeps the full scope paragraph under `Diagnostics`.
- **Mistyped test id:** a one-step `getByTestId('totl')` with no scope, filter or pick that finds nothing prints `No element has the test id "totl". Did you mean "total"?` (test ids only).
- **Whole-text mismatch:** a whole-text `getByText('Signed in as sam.')` that finds nothing prints `No element has the whole text "Signed in as sam.". A longer text holds the words: "Signed in as sam. Help".`
- **Longer received text:** a `toHaveText` failure whose received text holds the expected text adds a `Hint` line: `The received text holds the expected text inside a longer text.` No card tells you to change a check.
- **Look counts:** the failure card, `retest inspect` and the HTML timeline print the same count for a failed check, such as `looked 6 times` or `looked 6 times, 1 gave no answer`. Passed checks leave out the unanswered count.
- **Caught failures:** a failure the test caught keeps its check message, carries `details.rule: "R5"`, and adds the note `R5 failure-is-final: the test caught this failure. A caught failure still fails the test.`
- **Special labels:** an app server that stops answering after a test is labelled `Server lost` (class `session_lost`). A strict run's failure for warned tests is labelled `Warning in a strict run` (class `no_assertions`).
- **Repeats:** in a `--repeat-each` run, failure cards, the agent's `next:` line and `report.html` name the repeat.
- **Retries:** a retried test keeps its first failure card and adds an `Attempts` line ([Retries](run.md#retries)).

Every run saves its events to `.retest/runs/<time>/` so you can examine a failure without rerunning the suite.

## Inspect a run folder

`retest inspect` reads any run folder without launching a browser. If a run was killed before finishing, `inspect` rebuilds the result from `events.jsonl` and marks it incomplete.

```sh
npx retest inspect .retest/runs/<time>
npx retest inspect .retest/runs/<time> --json
npx retest inspect .retest/runs/<time> --test "tests/tasks.retest.ts > saves a task"
npx retest inspect .retest/runs/<time> --test "tests/tasks.retest.ts > saves a task" --target desktop=chromium
npx retest inspect .retest/runs/<time> --test "tests/tasks.retest.ts > saves a task" --repeat 2
```

With `--test`, `inspect` prints the step-by-step timeline: navigations with their cause (`goto`, `action` or `page`), every action and duration, every check with the same look count as the failure card, console messages and network requests on the same clock, the full diagnostics scope paragraph under `Diagnostics`, screenshots, downloads and AI checks. Add `--repeat <k>` to open one repeat from a `--repeat-each` run.
For a retried test, `inspect` marks each retry `started retry <n>` and prints `file <path>` for each attempt's diagnostics.

`retest inspect` does not hide a secret in its code frame. The terminal card printed during `retest run` does. For a run folder written by 0.6.0, `retest inspect` still prints `"its value withheld"` for recorded password or secret fields.

## Open the HTML report

Generate a self-contained HTML report during or after a run:

```sh
npx retest run --reporter html
npx retest report .retest/runs/<time>
npx retest report merge retest-share-1 retest-share-2 --output retest-merged
```

`retest report merge <folder>... [--output <dir>]` merges share folders from `--shard` into one new folder (default `.retest/runs/<time>`).
It writes `events.jsonl`, `result.json`, copied `artifacts/` and `diagnostics/`, and `report.html`, and prints the terminal summary.
The merged folder does not hold the shares' `logs/`.

`report.html` lives inside the run folder, needs no server and makes no network requests. Open it directly in a browser. It shows:

- Run status, exit code, warnings and failures first.
- Failure screenshots, screenshot comparison diffs (expected, actual, diff side by side) and code frames.
- Per-test timelines, console and network tables, AI check verdicts and browser/build versions.
- Inline video playback for recorded runs, where clicking any timeline step seeks the video to that moment.
- For an unsteady run, the page title ends with `Unsteady`, the heading reads `~ Unsteady`, and the summary adds the `Unsteady` row.
- For a run whose every passed test used raw access, the heading reads `~ Passed with raw access`.
- The summary counts tests and setups apart, adding a `Setups` row when the run has setups.
- A retried test's card adds an `Attempts` line, and its timeline marks `started retry <n>` and lists each attempt's `video <path>` (when recorded) and `file <path>` (for diagnostics).

### Step viewer

In a run that records (`recording: { record: true }`, `--record on` or `--record on-failure`), a failed attempt keeps each action and check as a step. Open `report.html` in the run folder to inspect them:

- Each step row on a failed test's timeline has **The page as this step ended**.
- Opened, it shows the app's picture as the step answered (or `No picture.` and why), the page tree the step read, and that app's console lines and requests since its step before answered.
- An attempt keeps the pictures and trees of its last 200 steps. Passing attempts write no step files.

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

`look` lists what a person can act on, by role and name, and the page's text between them. On a shop's failed cart test it prints:

```text
Session s1, web, kept by the run of tests/cart.retest.ts:25
  page     http://127.0.0.1:3000/shop  "Lamp shop"
  tree     heading "Lamp shop" [level=1]
           text "Signed in as sam. Help"
             link "Help"
           text "Desk lamp, $47 Add to cart"
             button "Add Desk lamp to cart"
           text "Floor lamp, $120 Add to cart"
             button "Add Floor lamp to cart"
           text "Bulb, $6 Add to cart"
             button "Add Bulb to cart"
           heading "Cart" [level=2]
           text "Items: 2"
             text "2" [testId=count]
           text "Total: $12"
             text "$12" [testId=total]
           heading "Receipt" [level=2]
           button "Upload a receipt"
  dialogs  none since the screen was kept
  console  none since the screen was kept
  network  no failed requests since the screen was kept
```

- A `text` line is an element's whole text, as `getByText('Total: $12')` finds it, with its links and bold words. What is inside it is listed under it: a link or a button, and each element with a test id, such as `text "$12" [testId=total]`, which is `getByTestId('total')`. A test id in brackets is always that line's own element's.
- A table row is one `row` line with the row's name, as `getByRole('row', { name: 'Desk lamp $32.00 1 $32.00' })` finds it, and its cells' test ids under it.
- A frame, a password field and a list's options other than the chosen one add nothing to a line. Playwright counts a password field's value and a frame's title in a row's name, and every option of a list in a text, so a line with one of them is not what `getByRole` or `getByText` finds.
- When Retest hides a secret in a line, the lines under it show only their test ids, such as `text "Code: {{password}}"` with `text [testId=code-start]` under it.
- A look lists text a person can see. It leaves out text that is hidden, has no size, is fully transparent, lies left of or above the page, or is in a frame. It still lists text that a box around it hides, such as a closed menu with no height, and text meant for screen readers only. A hidden element inside a line, such as a `<span hidden>`, stays in the line's text, as `getByText` matches the line with it. Text a slot shows is not in the line around it, as `getByText` reads it, but a test id in it is listed under that line.
- Text a listed element already shows, such as a button's name, a heading, or a field's label or value, is not listed again, unless a test id is on it.
- A look lists at most 60 elements and 40 lines of text, rows and the test ids under them. Text a person cannot see, or that an element already shows, takes none of the 40. A look counts the elements, texts and rows it leaves out, not the test ids under them. A look cuts each text at 120 characters, and the terminal cuts it to fit the line, never its test id. A step's record keeps 200 characters of a text, and none of the start of a secret it was cut inside, once the run knows the secret. Narrow a long page with `--in`.
- The step viewer's trees and the MCP `look` tool list the same lines.

- Put the tried line in single quotes in a shell, or pass `--from file.txt` (`--from -` for stdin), so the shell does not expand `$` values.
- Every `try` runs under Retest's rules and prints the same not-found message as a run (including test-id suggestions and longer-text matches). A passing `try` never counts as a passing test; run `retest run` after fixing the app.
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
- If a capture a strict rule reads is `partial` or `unavailable`, or if `requireComplete: true` and a capture Retest takes is not `complete`, the test ends `error` (`reporting_failed`, exit 2).
- Retest does not capture popups. Their state is `not_captured`, which fails no strict rule and no `requireComplete` check. Summaries count each as a page not captured, and `report.html` does not call that evidence complete.
- Set `diagnostics: { capture: false }` to turn capture off.

## Run folder layout

Default output folder: `.retest/runs/<time>/`.

```text
<run>/events.jsonl                                     version 1 JSONL events, flushed live
<run>/result.json                                      summary written once at the end
<run>/report.html                                      HTML report (with --reporter html or retest report)
<run>/junit.xml                                        JUnit XML report (with --reporter junit)
<run>/logs/<file-slug>.log                             test file stdout and stderr
<run>/logs/browser-<target>.log                        browser output (logs/browser.log without config)
<run>/logs/app-<name>.log                              app server output
<run>/artifacts/<test-slug>-<attempt>[-<app>]-failure.png  failure screenshots
<run>/artifacts/<test-slug>-<attempt>-steps/steps.json step viewer index for failed recorded attempts (`1.png`, ...)
<run>/artifacts/<attempt>/<app>/recording-1.webm       VP9 WebM recordings
<run>/artifacts/<attempt>/<app>/downloads/<name>       saved downloads
<run>/artifacts/<attempt>/<app>/<name>-<look>-diff.png failed screenshot baseline diffs
<run>/diagnostics/<test-slug>-<attempt>[-<app>].jsonl  console and network records per session
.retest/last-run.json                                  failures and unsteady tests for --last-failed
```

Temporary `states/` (saved sign-in cookies) and `uploads/` (files staged on disk from uploaded content) exist only while the run is active and are removed when a run ends cleanly. See [Artifacts and events reference](reference/artifacts-and-events.md) for retention rules, safe artifact reading and picture rules around secrets.
