# Probes A5 and A6

Two measurements for step 2 of the round "Retest on Playwright". This folder is its own small project, not part of
Retest's package, and the branch it lives on is never merged.

- **A5, raw Playwright access.** A parent program launches a browser and opens a page with a base address, saved
  sign-in state and emulation. A child program connects to it over `browser.bind()` with `connect()`,
  `launchServer()` with `connect()`, and `connectOverCDP()`. The parent records what the child sees, what the
  parent's own listeners hear while the child acts, what the child can reach, and what each side does when the other
  goes away. A second user of the machine tries each way in. `electron/probe.ts` asks the same of an Electron app.
- **A6, Firefox's console.** Pages log objects whose getters, conversions and proxy traps count each call, and throw
  errors whose `message` is a getter. The probe reads each console message and page error one read at a time and
  counts the page code each read ran, on Chromium, Firefox and WebKit.

Nothing here runs on a developer's machine. `.github/workflows/probe.yml` runs it on GitHub on Linux, macOS and
Windows on every push to a `probe/**` branch, and uploads the results.

| File | What it does |
| --- | --- |
| `raw/parent.ts <engine>` | A5 on one browser: the three routes, cell by cell |
| `raw/child.ts` | The second program, driven step by step over IPC |
| `electron/probe.ts` | A5 question 6, on an Electron app |
| `console/probe.ts <engine>` | A6 on one browser |
| `other-user/` | Makes a second user of the machine and the attempt it runs |
| `summarize.ts <folder>` | Joins the result files into one Markdown table per probe |
