# Support matrix

After this page you can see exactly which browsers, operating systems, features and native platforms are verified by tests today, and which are not yet checked.

Retest claims a capability works only where a test in this repository exercises it on the real target. Anything else is marked **not yet checked** or **not built yet**.

## Operating systems

| OS | Status | Notes |
| --- | --- | --- |
| macOS arm64 | Checked | Full unit, browser, Electron and native suites |
| Linux x64 and arm64 (Docker) | Checked | Full unit and browser suites with Chrome sandbox on (`docker/linux/run.sh`); Linux outside a container checked only for Ubuntu 24.04 AppArmor (`ubuntu-sandbox.yml`) |
| Windows x64 | Checked (Windows Server 2025) | Requires `retest install supervisor`; Windows 10/11 not yet checked; Windows on Arm not built yet |

## Web browsers (via Playwright 1.65.1)

| Capability | Chromium / Chrome stable | Firefox | WebKit |
| --- | --- | --- | --- |
| Conformance suite (148 cases, 15 runs) | Checked | Checked | Checked |
| Locators, actions, assertions, reads, waits | Checked | Checked | Checked |
| Emulation (viewport, pixel ratio, touch, tap) | Checked | Checked (refuses `isMobile: true`) | Checked (refuses wheel `scroll` on `isMobile: true`) |
| Proxy (`http` proxy without auth) | Checked | Checked | Checked on Linux and Windows; refused on macOS |
| Drag and drop (`dragTo`) | Checked | Checked | Checked |
| Mouse, clock, API requests, cookies and storage (`page.mouse`, `page.clock`, `page.request`, `context.cookies`, `storageState`, `localStorage`, `sessionStorage`) | Checked (zoomed phone pages and secret requests from a held page not yet checked) | Checked | Checked |
| Block hooks and fixtures (`test.beforeAll`, `test.afterAll`, `test.extend`) | Checked | Not yet checked | Not yet checked |
| Mocked responses (`page.route`, `context.route`) | Checked | Checked | Checked (refuses made-up 3xx redirects) |
| Frames (cross-site routes) | Checked | Checked | Checked |
| Frames (full frame actions, layout & element screenshots) | Checked | Not yet checked | Not yet checked |
| Dialogs (`alert`, `confirm`, `prompt`, `beforeunload`) | Checked | Arming checked; full dialog acceptance/dismissal not yet checked | Arming checked; full dialog acceptance/dismissal not yet checked |
| Layout matchers (`toOverlap`, `toOverflowViewport`, `toHaveClippedText`, `toScrollHorizontally`, `toBeMisaligned`) | Checked | Not yet checked | Not yet checked |
| Screenshot comparison (`toHaveScreenshot`) | Checked | Checked | Checked |
| Video recording (VP9 WebM) | Checked | Checked | Checked |
| Diagnostics (console and network) | Checked (incl. service workers) | Checked (no service workers) | Checked (no service workers) |
| Raw Playwright access (`{ raw: true }`) | Checked | Checked | Checked |
| Headed browser (`headless: false` / `--headed`) | Chrome and Chromium checked (`headless: false`, including Linux under `Xvfb`; without a display, the launch error does not name the missing display) | Not yet checked | Not yet checked |
| Watch mode (`--watch`) | Checked on macOS and Linux (Windows and real terminal raw mode not yet checked) | Not yet checked | Not yet checked |
| Shares, report merge and repeats (`--shard`, `report merge`, `--repeat-each`) | Checked (Electron and phones not yet checked) | Not yet checked | Not yet checked |
| Retries (`retries`, `--retries`) | Checked (Electron and phones not yet checked) | Not yet checked | Not yet checked |
| Test inboxes (`inbox()`) | Checked | `latest()` and code `fill()` checked; `link()` `goto()` not yet checked | `latest()` and code `fill()` checked; `link()` `goto()` not yet checked |

Channel notes:

- `chrome()` stable and `chromium()` (Playwright Chromium + headless shell) are checked.
- Only launching `edge()` stable is checked (where Edge is installed on macOS and Windows); running tests on Edge, `edge()` on Linux and Chrome/Edge `beta`, `dev` and `canary` channels are not yet checked.
- Only `http` proxies have been checked; `https`, `socks4` and `socks5` proxies are not yet checked.

See [Conformance](../compatibility/conformance.md), [Firefox differences](../compatibility/firefox.md) and [WebKit differences](../compatibility/webkit.md) for engine-specific behavior.

## Phones and desktop apps

| Platform | Status | Notes |
| --- | --- | --- |
| iOS simulator (WebDriverAgent) | Checked on iOS 26.5 simulator (macOS arm64) | Retest's own simulator tests skip on Macs with fewer than 4 CPU cores, such as 3-core CI runners; `swipe`, `keyboard.*` and `alert.*` helpers tested against stand-in only; recording through Playwright's ffmpeg not yet checked on a real simulator |
| iOS simulator (`agent-device` 0.21.36) | Checked on iOS 26.5 simulator (macOS arm64) | Retest's own simulator tests skip on Macs with fewer than 4 CPU cores, such as 3-core CI runners; R8 `dialog` not enforced (`notEnforced`); recording not built yet |
| macOS apps (`appium-mac2-driver`) | Checked on macOS arm64 | Runs in CI on `macos-26`; `alert.*` helpers tested against stand-in only; recording through Playwright's ffmpeg not yet checked on a real window |
| Electron 44.5.1 | Checked on macOS arm64 and Windows x64 | Downloads and popups checked on macOS only; `page.mouse`, `page.clock`, `page.request`, `page.localStorage` and `page.sessionStorage` refused by name; mocked responses, frames, Linux and packaged apps not yet checked |
| Android (`agent-device` 0.21.36) | Checked on an Android 15 emulator (Linux x64, in Docker) | System image `android-35;google_apis;x86_64` revision 9; not run in Retest's own test suite; R8 `dialog` not enforced (`notEnforced`); `secret()` refused under R1; recording not built yet |
| Real iPhones, iPads, Android devices, Windows native apps | Not built yet | |

## Not built yet

- Full-page screenshots (`toHaveScreenshot({ fullPage: true })`).
- Native Windows apps, real mobile devices, device clouds and Windows on Arm supervisor.
- Closed shadow root traversal.
- `https`/`socks` authenticated proxies.
- AI checks live-provider verification on Anthropic and OpenAI (stand-in verified for Anthropic, OpenAI and Azure; live check ran against Azure AI Foundry).
