# Retest architecture

How Retest is built, as of release 0.7.0. The [start guide](start.md) and [reference](reference/README.md) say what each part does for a test; this page says
where it lives and why it is split as it is.

Retest owns its runner, test API, checks, trust rules, events and reports. Playwright 1.65.1, pinned exactly, is its one
runtime dependency, and drives the browsers. Phones and Mac apps have Retest's own drivers. Until 0.6.0 Retest drove
Chromium, Firefox and WebKit with clients of its own; those drivers are gone, and Playwright drives every browser.

## 1. What Retest owns, and what it does not

Retest owns test registration, collection, scheduling, deadlines, the checks and their retries, the nine trust rules, the
before-action look, the record of every step, the evidence and the reports. A test file's process never drives a page
itself: it asks Retest's own process, which holds the session and answers.

Playwright owns launching a browser, its contexts and pages, input, finding elements by Playwright's rules, and reading
a page. Retest calls it through one driver, and only through the contract below. Retest does not use `@playwright/test`:
`retest run --playwright` runs Playwright test files on Retest's own runner, with Retest's own checks.

Node.js 24.12 or later runs Retest.
Browsers come from Playwright's installer, which `retest install` runs.
Retest ships one Rust program, `retest-supervisor`, which holds every process a run starts on Windows.

## 2. The source tree

```text
src/
  api/          the test API: test(), page, locators, fixtures, secrets, the config's helpers
  assertions/   expect() and the matchers, value and page
  runner/       collection, runs, attempts, deadlines, the before-action look, sessions, recording, cleanup
  driver/       the driver contract, the capability declarations and the one error
    playwright/ the Playwright driver: browsers, Electron, pages, finders, actions, pictures, frames, the guard
  native/       the iOS simulator, macOS and agent-device drivers
  agent/        agent sessions: an agent opens a page, looks and acts without a test file
  playwright/   `retest run --playwright`: Playwright's test API mapped onto Retest's
  protocol/     versioned events, results, commands, failures and their schemas
  reporters/    terminal, agent, JSONL, HTML, JUnit and GitHub Actions reports
  diagnostics/  console, runtime errors and network records of a page
  evaluation/   AI checks: judges, budgets, frames and screenshots as evidence
  media/        the recorder over Playwright's ffmpeg, capture sources and picture rules
  config/       reading and checking `retest.config.ts`
  loader/       loading TypeScript test files with Node's own transformer
  store/        the run folder
  shared/       process ownership, paths and small helpers every part uses
  cli/          the commands: run, list, doctor, install, licences, init, inspect, report
crates/
  supervisor/   retest-supervisor, in Rust, for Windows
```

Dependencies point inward. The runner knows the driver contract and emits events; it never imports a driver's
internals. Reporters read events and never steer a run. The CLI composes the rest.

## 3. The driver contract

Every driver implements `src/driver/contract.ts`: a browser or app it owns, its pages, and the calls a page takes. Each
driver declares the capabilities it has (`src/driver/capabilities.ts`), from a closed list such as `dialogs`,
`routes`, `layout`, `elementIdentity` or `raw`. The runner reads the declaration before it calls, so a call to a
capability the driver did not declare never reaches the driver: it fails with the one error, `notSupported`, naming the
capability and what to do instead. A driver that declares a capability and cannot do it for one element or one case says
so with the same error.

A declaration also says which parts of rules R7 and R8 its driver cannot enforce, and a session's record names them
(`notEnforced`). The Playwright driver enforces every part on every engine. agent-device does not answer the system's
alerts, which its sessions name.

The Playwright driver serves Chromium, Chrome, Edge, Firefox, WebKit and Electron, each with a declaration of its own:
Firefox lays no page out as a phone does, and WebKit on macOS takes no proxy. The native drivers keep their own waiting
and matching this round.

## 4. A run

A run has two phases. Collection loads each selected file in a process of its own and lists its tests with stable ids
and source locations. Execution runs each test's attempt under its deadlines: setup, each action, each check, cleanup and
the test as a whole. A test file's process is never trusted to stop: the parent revokes its commands, asks it to stop,
gives a bounded grace and ends it.

Before every action, Retest's own process looks once through the page, as a check does, and again until each element the
action names matches exactly one. Checks look again until they pass or their time runs out; actions never repeat. A step
Retest could not finish says how far its input got, and an input that may have arrived is never read as a pass (R4).

Every event carries the run, the test, the attempt, the app and the source location, and is written to the run folder as
it happens. The reports are read from those events, so the terminal, the agent's report and the HTML report agree.

## 5. Evidence

Screenshots, recordings, diagnostics and AI checks' evidence live in the run folder, one place each.

Every recorded session encodes VP9 in WebM inside Retest's own process with Playwright's ffmpeg.
Chromium, Electron's first window and WebKit on Linux and Windows stream frames.
Firefox, WebKit on macOS, WebDriverAgent iOS simulators and macOS apps capture JPEG frames in a screenshot loop.
Retest stamps each frame with the run's clock and places it on constant-rate ticks.
The recorder starts only when a recorded session needs it.
Apps driven through `agent-device` are not recorded yet.

Retest keeps recordings and step pictures during sign-in. A secret fill turns the guard on pictures on before the first
key, and takes it off only when the driver proves the field hides its text or no input went out (R1). While on, that
session keeps no failure picture, attaches no picture on a failed comparison, and sends no picture or frame to a judge
or an agent until it ends. Writing secrets as `{{name}}` covers text records only, never pictures or video.

## 6. Processes

Retest owns every process a run starts: browsers, app servers, test file processes, encoders. On macOS and Linux each
launch gets a process group of its own, recorded by its start time, so a later run ends only what a killed run left of
its own. On Windows every launch is born in a Job Object that `retest-supervisor` holds, so nothing outlives Retest.

## 7. Agents

An agent can discover the API, open a session, look, act, run a file and inspect one failure. A look hands out
references that are good only in their session and while their look holds; every page pins its elements, so a reference
acts on the very node its look listed. A saved test keeps a durable locator, never a reference. AI checks are optional,
are judged only from evidence Retest captured, and have an inconclusive outcome.

## 8. Open source and Rehearsal

The library, the drivers, the checks, the protocol and the local reports are Apache-2.0. Rehearsal is a separate product
that consumes Retest through its public entries (`@rehearsal-labs/retest/runner` and `/protocol`); Retest never imports
Rehearsal's code.
