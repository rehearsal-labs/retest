# Artifacts and events reference

After this page you can read Retest's run folder files, version 1 event records, diagnostics format, retention rules and picture rules around secrets.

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
<run>/artifacts/<title>-<attempt>[-<app>[_<target>]]-failure.png  failure screenshots
<run>/artifacts/<title>-<attempt>-steps/steps.json        step viewer index for a failed recorded attempt (pictures `1.png`, ...)
<run>/artifacts/<attempt>/<app>/recording-1.webm          VP9 WebM recording
<run>/artifacts/<title>-<attempt>-<app>-<check>-<id>-frame-001.jpg  frames extracted for AI checks (.png when resized)
<run>/artifacts/<attempt>/<app>/downloads/<name>          saved downloads
<run>/artifacts/<attempt>/<app>/<name>-<look>-diff.png    screenshot comparison expected/actual/diff images
<run>/diagnostics/<title>-<attempt>[-<app>[_<target>]].jsonl  console, runtime error and network records
<run>/electron/<app-target>/<launch>/windows.json         Electron window tracking log
.retest/last-run.json                                     last run failures and unsteady tests for --last-failed
```

An attempt's files start with `<title>-<attempt>`: the test's title as lowercase words, describe blocks first, cut at a word to 32 characters, then the attempt id, which keeps every attempt's files apart. A file of one app adds `-<app>`, and `_<target>` when the test runs on more than one of that app's targets, as in `artifacts/saves-a-task-in-each-desktop-psqs55mktl-desktop_chromium-failure.png`. A name holds only lowercase letters, digits, `-` and `_`, so it is the same on every file system. A name that holds anything else, or is longer than 24 characters, becomes a slug ending in a hash.

Temporary `<run>/states/` (saved sign-in cookies) and `<run>/uploads/<attempt>/` (files staged on disk from uploaded content) exist only while a run is active and are deleted when a run ends cleanly.

For a file with tests on several targets, `logs/<file-slug>.log` holds the output of all its target processes.
The lines are mixed together and do not name the target.

A merged run folder from `retest report merge <folder>... [--output <dir>]` holds `events.jsonl`, `result.json`, copied `artifacts/` and `diagnostics/`, and `report.html`. It does not hold the shares' `logs/`.

## Events and schemas (`schemaVersion: 1`)

- Every line of `events.jsonl` is one JSON object with `schemaVersion: 1`, `elapsedMs` (run clock) and `origin: 'parent' | 'child'`.
- Session records carry `testId`, `attemptId`, `session` (or `app`), `sessionId` (`<attemptId>:<app>`) and `observationId` (`o1`, `o2`, ...) when resting on a look.
- Navigation events record `title` (redacted, control characters stripped, cut at 300 code units), `document` (`'new' | 'same'`) and `cause` (`'goto' | 'action' | 'page'`).
- Rule R2 warning records carry `reason`: `no_checks`, `page_not_checked`, `hook_checks`, `never_matched`, `made_up_page` or `stale_check`.
- A strict run's failure for warned tests uses class `no_assertions` (labelled `Warning in a strict run`). A dead `start` app server uses class `session_lost` (labelled `Server lost`). A failure caught by test code keeps its check message and carries `details.rule: "R5"`.
- Runs split into shares (`--shard`) record `shard` (`{ current, total, fingerprint }`) in `result.json` and `shard` in `run.started.options`.
- Runs with `--update-screenshots` or `--update-snapshots` record `updateScreenshots` or `updateSnapshots` as `true` in `run.started.options`, and the reports name that flag beside the baselines it wrote.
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
- Published JSON Schemas live in `dist/schemas/event-v1.schema.json` and `dist/schemas/result-v1.schema.json` after `npm run build` (exported as `eventSchemaUrl` and `resultSchemaUrl` from `retest/protocol`).
- `result.json`, `events.jsonl` and `junit.xml` count setups with tests. The terminal summary, the agent's first line, the GitHub summary and `report.html` count tests and setups apart, with a `Setups` row when the run has setups.
- Readers built from newer releases read older v1 folders; older strict readers reject folders carrying newer optional v1 fields.

## Diagnostics records

Each session diagnostics artifact is JSONL (`capture.started`, records in arrival order, `capture.finished`) with record types `console` (`c1`, ...), `runtime_error` (`e1`, ...), `network.request`, `network.response`, `network.finished`, `network.failed` and `network.pending` (`n1`, ...).

- Capture states: `complete`, `partial` (limits hit, unreadable event or lost page), `unavailable`, `not_captured` (such as popups) or `disabled`. `not_captured` fails no strict rule and no `requireComplete` check; summaries count `"1 popup not captured"`, and `report.html` does not call that evidence complete.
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

## Pictures and secrets

Retest writes known secrets as `{{name}}` in text files. Pictures and videos show the screen as it was. A recording keeps every frame of a sign-in, and step pictures go on, for people.

- **Per-app rules (`pixels.<app>`):** `screenshots: 'allowed' | 'never'` and `recordings: 'allowed' | 'never'`. Refused captures are omitted and recorded. An AI check whose picture or frames are refused ends `error`.
- **The guard on pictures:** a secret fill turns the guard on for its session before the first key. It comes off only if this fill turned it on (and no later secret fill began) and the driver proves the field hides its text or no input was sent. A driver that says nothing counts as showing it. A fill that fails after keys were sent keeps the guard on.
- **Fields that hide text:** `<input type="password">` in browsers and Electron (Microsoft Edge counts as showing it, because Edge draws a reveal button), and a secure field on iPhone and Mac. Retest reads the field kind once, at the fill; a password field later switched to show its text is not followed. An iPhone secure field shows the last typed character for a moment, and Retest treats it as hidden.
- **What the guard blocks:** while the guard is on, no picture and no frame goes to a judge, an AI check or an agent, no failure picture is kept, and a failed `toHaveScreenshot()` attaches no expected, actual or diff picture. Videos and step pictures go on, for people.
- **Evidence and AI checks:** keeping a failure picture out for this guard leaves attempt evidence `complete`. The card reads `Screenshot not saved: Retest took no failure screenshot of <app> because a secret it typed may show there.` In a recorded run, it adds `Step pictures and video of <app> may show the secret.` An AI check refused its screenshot or recording frames ends with verdict `error` and `Retest took no picture of <app> because a secret it typed may show there.` A one-time code from an inbox does not turn the guard on.
- **Removed settings:** `recording.nativeWithholding` is refused (`is no longer read, so remove it`), and `RETEST_NATIVE_WITHHOLDING` is no longer read.
- **Step pictures:** in recorded runs, a failed attempt keeps the picture and page tree for up to its last 200 steps whenever `pixels.<app>.screenshots` allows screenshots.
- **0.6.0 run folders:** Retest no longer writes `capture.withheld`, `capture.resumed`, `capture.masked_entry`, `capture.native_entry`, the `pixels_withheld` gap reason, `frames.withheld`, `withheld` stretch counts, `valueWithheld`, `textWithheld`, `unread` (on trees) or `details.withheld` on an agent's refused frame. Run folders written by 0.6.0 still read, and `retest inspect` still prints `"its value withheld"` for them.
- **Limits:** Retest does not hide secrets drawn on screen in videos or step pictures. Keep run folders where secrets can be stored safely.
