# Artifacts and events reference

After this page you can read Retest's run folder files, version 1 event records, diagnostics format, retention rules and pixel-withholding rules around secrets.

## Run folder layout

Default folder: `.retest/runs/<ISO-timestamp>/` (override with `--output <dir>`). Paths recorded inside events and results are relative POSIX paths so a run folder can be moved or archived.

```text
<run>/events.jsonl                                        version 1 JSONL event stream
<run>/result.json                                         summary written once at run end
<run>/report.html                                         self-contained HTML report (when requested)
<run>/junit.xml                                           JUnit XML report (with --reporter junit)
<run>/logs/<file-slug>.log                                test file stdout and stderr
<run>/logs/browser-<target>.log                           browser stderr (logs/browser.log without config)
<run>/logs/app-<name>.log                                 managed app server stdout and stderr
<run>/artifacts/<test-slug>-<attempt>[-<app>]-failure.png failure screenshots
<run>/artifacts/<test-slug>-<attempt>-steps/steps.json    step viewer index for a failed recorded attempt (pictures `1.png`, ...)
<run>/artifacts/<attempt>/<app>/recording-1.webm          VP9 WebM recording
<run>/artifacts/<test>-<attempt>-<app>-<check>-<id>-frame-001.jpg  frames extracted for AI checks (.png when resized)
<run>/artifacts/<attempt>/<app>/downloads/<name>          saved downloads
<run>/artifacts/<attempt>/<app>/<name>-<look>-diff.png    screenshot comparison expected/actual/diff images
<run>/diagnostics/<test-slug>-<attempt>[-<app>].jsonl     console, runtime error and network records
<run>/electron/<app-target>/<launch>/windows.json         Electron window tracking log
.retest/last-run.json                                     last run failures and unsteady tests for --last-failed
```

Temporary `<run>/states/` (saved sign-in cookies) and `<run>/uploads/<attempt>/` (files staged on disk from uploaded content) exist only while a run is active and are deleted when a run ends cleanly.

For a file with tests on several targets, `logs/<file-slug>.log` holds the output of all its target processes.
The lines are mixed together and do not name the target.

A merged run folder from `retest report merge <folder>... [--output <dir>]` holds `events.jsonl`, `result.json`, copied `artifacts/` and `diagnostics/`, and `report.html`. It does not hold the shares' `logs/`.

## Events and schemas (`schemaVersion: 1`)

- Every line of `events.jsonl` is one JSON object with `schemaVersion: 1`, `elapsedMs` (run clock) and `origin: 'parent' | 'child'`.
- Session records carry `testId`, `attemptId`, `session` (or `app`), `sessionId` (`<attemptId>:<app>`) and `observationId` (`o1`, `o2`, ...) when resting on a look.
- Navigation events record `title` (redacted, control characters stripped, cut at 300 code units), `document` (`'new' | 'same'`) and `cause` (`'goto' | 'action' | 'page'`).
- Rule R2 warning records carry `reason`: `no_checks`, `page_not_checked`, `hook_checks`, `never_matched` or `made_up_page`.
- A strict run's failure for warned tests uses class `no_assertions` (labelled `Warning in a strict run`). A dead `start` app server uses class `session_lost` (labelled `Server lost`). A failure caught by test code keeps its check message and carries `details.rule: "R5"`.
- Runs split into shares (`--shard`) record `shard` (`{ current, total, fingerprint }`) in `result.json` and `shard` in `run.started.options`.
- Repeated runs (`--repeat-each` 2 or more) record `repeatEach` on the run and `repeat` (from 1) on each repeated test result and attempt event.
- In runs from a config, `result.browsers` lists each target once, sorted by app name, then target name.
- `result.browser` is the first entry of `result.browsers`, or `null` when no browser started.
- Results rebuilt from `events.jsonl` and `report.html` list browsers in the same order.
- When a file runs one process per target, each `file.failed` message starts with its target, as in `On web=firefox:`.
- Every process failure of a file is kept in `events.jsonl`, `result.json` (later failures in `details.also`) and rebuilt results.
- Retries record `retry` (from `1`) on `test.started`, and `retriesStopped: true` on `test.finished` when the file process ended with retries left.
- A retry that passes ends its attempt with `status: 'unsteady'` and `ending.kind: 'unsteady'`, keeping any rule `warning`.
- A retried test in `result.json` keeps its first attempt's fields and failure, adds `attempts` (from `2`), and gets `status: 'unsteady'` only when a retry passes with no rule warning.
- A run exiting `0` with at least one unsteady test records `status: 'unsteady'` and `counts.unsteady` in `run.finished` and `result.json` ([Retries](../run.md#retries)).
- When a run learns a secret mid-run (such as from a function source or inbox), Retest atomically rewrites `events.jsonl` via `events.jsonl.partial` before `run.finished` so saved files hold `{{name}}`.
- Published JSON Schemas live in `dist/schemas/event-v1.schema.json` and `dist/schemas/result-v1.schema.json` after `npm run build` (exported as `eventSchemaUrl` and `resultSchemaUrl` from `@rehearsal-labs/retest/protocol`).
- Readers built from newer releases read older v1 folders; older strict readers reject folders carrying newer optional v1 fields.

## Diagnostics records

Each session diagnostics artifact is JSONL (`capture.started`, records in arrival order, `capture.finished`) with record types `console` (`c1`, ...), `runtime_error` (`e1`, ...), `network.request`, `network.response`, `network.finished`, `network.failed` and `network.pending` (`n1`, ...).

- Capture states: `complete`, `partial` (limits hit, unreadable event or lost page), `unavailable`, `not_captured` (such as popups) or `disabled`.
- Left out by design: request/response headers and bodies, shared workers, URL credentials, query strings (`?...`), fragments (`#...`) and token-like path segments (`...`).
- Default limits per attempt (all apps combined): 1000 console entries in 1 MiB, 1000 request hops in 2 MiB, 4096 chars per text, 20 stack frames.
- On Chromium, console and network cover top-level document, same-site and cross-site frames, dedicated workers and service workers. Firefox and WebKit cover the same except service workers.

## Artifact safety and retention

- Retest refuses to read any artifact path that is invalid, missing, a symbolic link, outside the run folder, a hard link, not a regular file, over the caller's size limit or swapped between checks.
- Everything is retained except:
  - With `recording: { keep: 'failures' }`, recordings for passed attempts (not referenced by an AI check) are removed when the attempt finishes; recordings of unsteady attempts are kept.
  - Unreferenced `.partial` recording leftovers are removed when the run finishes.
- Screenshots, frames, downloads, diagnostics, logs, `report.html`, `junit.xml` and failed-attempt step files are never deleted by retention.
- In recorded runs, a failed attempt saves step pictures and trees for up to its last 200 steps (`steps.json` and `1.png`, ...). Passing attempts write no step files.

## Recordings

- **One recorder:** Retest encodes VP9 WebM (max 600 kbit/s, 10 fps default) in its own process with Playwright's `ffmpeg`, and makes no thumbnails.
- **Web and Electron:** Chromium, Electron's first window and non-macOS WebKit stream frames (taking a picture if no first paint arrives within 500 ms after navigation). Firefox and macOS WebKit capture JPEG frames in a screenshot loop (each screenshot capped at 4 s).
- **Phone and macOS apps:** WebDriverAgent iOS simulators (`simctl io screenshot`) and macOS apps (`screencapture`) capture JPEG frames in a screenshot loop. Recording them through Playwright's `ffmpeg` is not yet checked on a real simulator or window. Apps driven through `agent-device` are not recorded yet.
- **Closing the recorder:** Retest waits for each `ffmpeg` encoder to exit. An encoder that had to be killed is noted on close, and one whose exit is not seen is a cleanup failure.
- Recording failures never turn a passed test into a failed test; evidence completeness is tracked separately in `evidenceStatus` (`complete`, `partial`, `unavailable`, `not_requested`). When `recording.required: true`, incomplete evidence exits 2 (or 1 if a test failed).
- Recording clocks (`clock.videoZeroUs` and `clock.shortened`) map every `elapsedMs` timeline step to the video position in `report.html`.

## Pixel policy and secret withholding

Text redaction never reaches pixels. Retest enforces a separate pixel capture policy whenever a run declares secrets, inboxes, `pixels` rules or recordings:

- **Per-app rules (`pixels.<app>`):** `screenshots: 'allowed' | 'never'` and `recordings: 'allowed' | 'never'`. Refused captures are omitted and recorded; an AI check missing required pixels cannot pass.
- **Masked browser password fields:** `<input type="password">` draws dots on Chromium, Firefox and WebKit, so its frames and screenshots are kept (`capture.masked_entry`). On Edge's channels, password fields are treated as unmasked because Edge's reveal button and Alt+F8 can show characters while `type` remains `password`.
- **Plain-text secret fields:** typing a secret into a non-password field (or toggling a "show password" control) opens a withholding stretch (`capture.withheld`) before the first key. Retest pauses screencasts and discards overlapping captures until reads (every 40 ms) confirm the field is empty, removed or masked again (`capture.resumed`), plus a 300 ms paint wait before resuming video.
- **Navigation and view transitions:** leaving a document does not end withholding until the next document paints (or renders plus 1 second) with no active view transition. Retest also polls visible fields across documents on allowed origins using salted SHA-256 digests inside Playwright's isolated world so browser back/reload autofill triggers withholding again.
- **Native apps:** secure fields rely on platform masking plus masked length read-back. Plain native fields keep pixels by default; set `recording: { nativeWithholding: true }` or `RETEST_NATIVE_WITHHOLDING=true` to withhold them until guarded resume confirms the field is gone, masked, empty or unfocused (with no iOS keyboard).
- **Step pictures:** in recorded runs, a step keeps its picture only when the pixel policy allows it and its page tree holds no secret Retest knows. The tree holds headings, alerts, status messages and controls in its first 60 lines. A secret in other text, in a `srcdoc` frame, in a cross-origin frame or past line 60 can still appear.
- **Limits:** Retest cannot hide a secret the app itself renders as plain text outside tracked fields, inside a closed shadow root, or between 40 ms polls. Keep run folders where secrets can be stored safely.
