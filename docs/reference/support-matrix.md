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
| Drag and drop (`dragTo`) | Checked | Checked (`browser-actions.test.ts`) | Checked (`browser-actions.test.ts`) |
| Mocked responses (`page.route`, `context.route`) | Checked | Checked (`driver-playwright-guard-network.test.ts`) | Checked (refuses made-up 3xx redirects) |
| Frames (cross-site route & R1 secret checks) | Checked | Checked (`driver-playwright-guard-network.test.ts`, `driver-playwright-secrets.test.ts`) | Checked (`driver-playwright-guard-network.test.ts`, `driver-playwright-secrets.test.ts`) |
| Frames (full frame actions, layout & element screenshots) | Checked | Not yet checked | Not yet checked |
| Dialogs (`alert`, `confirm`, `prompt`, `beforeunload`) | Checked | Arming checked (`browser-dialogs-popups-files.test.ts`); full dialog acceptance/dismissal not yet checked | Arming checked (`browser-dialogs-popups-files.test.ts`); full dialog acceptance/dismissal not yet checked |
| Layout matchers (`toOverlap`, `toOverflowViewport`, `toHaveClippedText`, `toScrollHorizontally`, `toBeMisaligned`) | Checked (`web-interactions.test.ts`, `driver-playwright-finders-reads.test.ts`) | Not yet checked | Not yet checked |
| Screenshot comparison (`toHaveScreenshot`) | Checked | Checked | Checked |
| Video recording (VP9 WebM) | Checked | Checked | Checked |
| Diagnostics (console and network) | Checked (incl. service workers) | Checked (no service workers) | Checked (no service workers) |
| Raw Playwright access (`{ raw: true }`) | Checked | Checked | Checked |
| Headed browser (`headless: false` / `--headed`) | `headless: false` checked (`browser-context-routes-proxy.test.ts`); CLI `--headed` end-to-end not yet checked | Not yet checked | Not yet checked |
| Test inboxes (`inbox()`) | Checked | Not yet checked | Not yet checked |

Channel notes:

- `chrome()` stable and `chromium()` (Playwright Chromium + headless shell) are checked.
- `edge()` stable is checked where installed on macOS and Windows; `edge()` on Linux and Chrome/Edge `beta`, `dev` and `canary` channels are not yet checked.
- Only `http` proxies have been checked; `https`, `socks4` and `socks5` proxies are not yet checked.

See [Conformance](../compatibility/conformance.md), [Firefox differences](../compatibility/firefox.md) and [WebKit differences](../compatibility/webkit.md) for engine-specific behavior.

## Phones and desktop apps

| Platform | Status | Notes |
| --- | --- | --- |
| iOS simulator (WebDriverAgent) | Checked on iOS 26.5 simulator (macOS arm64) | `swipe`, `keyboard.*` and `alert.*` helpers tested against stand-in only |
| iOS simulator (`agent-device` 0.21.36) | Checked on iOS 26.5 simulator (macOS arm64) | R8 `dialog` not enforced (`notEnforced`) |
| macOS apps (`appium-mac2-driver`) | Checked on macOS arm64 | `alert.*` helpers tested against stand-in only |
| Electron 44.5.1 | Checked on macOS arm64 and Windows x64 | Downloads and popups checked on macOS only; mocked responses, frames, Linux and packaged apps not yet checked |
| Android (`agent-device` 0.21.36) | **Not yet checked** | Built and unit-tested against a stand-in only; never run on an emulator or device in the test suite; `secret()` refused under R1 |
| Real iPhones, iPads, Android devices, Windows native apps | Not built yet | |

## Not built yet

- Automatic test retries (forbidden by rule R5: failure is final).
- Full-page screenshots (`toHaveScreenshot({ fullPage: true })`).
- Native Windows apps, real mobile devices, device clouds and Windows on Arm supervisor.
- Closed shadow root traversal.
- `https`/`socks` authenticated proxies.
- AI checks live-provider verification on Anthropic and OpenAI (stand-in verified for Anthropic, OpenAI and Azure; live check ran against Azure AI Foundry).
