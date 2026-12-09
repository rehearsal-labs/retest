# Phones and desktop

After this page you can configure and run tests for iOS simulator apps, Android emulator apps, macOS apps, Electron apps, and multi-platform flows.

## Platform status

| Platform | Driver | Status |
| --- | --- | --- |
| iOS simulator apps | WebDriverAgent (default) | Checked on iOS 26.5 simulator with Xcode 26.5 (17F42) and 27.0 (27A266a), on macOS arm64; swipe, keyboard and alert helpers tested against stand-in only; recording through Playwright's ffmpeg not yet checked on a real simulator |
| iOS simulator apps | `agent-device` 0.21.36 (optional peer) | Checked on iOS 26.5 simulator with Xcode 27.0 (27A266a); recording not built yet |
| macOS apps | `appium-mac2-driver` macOS runner | Checked on macOS arm64 with Xcode 26.5 (17F42); refuses Xcode 27.0, which is not yet checked; alert helpers tested against stand-in only; recording through Playwright's ffmpeg not yet checked on a real window |
| Electron apps | Playwright Electron support | Checked with Electron 44.5.1 on macOS arm64 and Windows x64; downloads and popups on macOS only; mocked responses, frames, Linux and packaged apps not yet checked |
| Android apps | `agent-device` 0.21.36 | Checked on an Android 15 emulator, system image `android-35;google_apis;x86_64` revision 9, in Docker on Linux x64; recording not built yet; real devices not yet checked |
| Real iPhones, iPads, Android devices, Windows native apps | None | Not built yet |

## One test across platforms

Declare web, phone and desktop targets in `retest.config.ts` and list `{ apps: ['phone', 'web', 'desk'] }` on a test. See [tests/fixtures/cross-platform/tests/reference-flow.retest.ts](https://github.com/rehearsal-labs/retest/blob/main/tests/fixtures/cross-platform/tests/reference-flow.retest.ts) for the full checked flow.

```ts
import { chrome, defineConfig, env } from 'retest'

const config = defineConfig({
  apps: {
    phone: { platform: 'ios-simulator', appPath: './TaskPhone.app', device: 'iPhone 17', runtime: '26.5' },
    web: chrome({ baseUrl: 'http://127.0.0.1:4310' }),
    desk: { platform: 'macos', appPath: './TaskDesk.app' },
  },
  secrets: { password: env('TASKS_PASSWORD') },
  secretOrigins: { password: ['dev.retest.fixtures.taskphone', 'dev.retest.fixtures.taskdesk'] },
})
```

A test can combine one macOS app, one iOS simulator app and any number of web apps. Two macOS apps or two apps on the same simulator device/runtime in one test are refused because each holds one interactive session.

## iOS simulators and macOS apps

### Prerequisites and build

- macOS arm64 with an Xcode build the table above names for the driver, and the iOS 26.5 simulator runtime installed. A run and `retest doctor` refuse any other Xcode and name the one to install.
- Retest's own Mac-app tests run on GitHub's `macos-26` runner. Its own iOS simulator tests skip on Macs with fewer than 4 CPU cores: on that 3-core runner, a booting simulator made one reading of the process table take up to 80 seconds.
- For macOS apps: Automation Mode enabled without interactive prompts, and Screen Recording permission granted to the terminal or agent running Retest (checked by `retest doctor`).
- Build the pinned native executors locally from their checkouts with `npx retest install webdriveragent` and `npx retest install mac2`.
- On Windows, iOS and macOS targets are refused at setup by name while web targets continue.

### Configuration and API

```ts
phone: {
  platform: 'ios-simulator',
  appPath: './TaskPhone.app',
  device: 'iPhone 17',
  runtime: '26.5',
  arguments: ['-reset', '-serviceURL', 'http://127.0.0.1:4310'],
},
desk: {
  platform: 'macos',
  appPath: './TaskDesk.app',
  arguments: ['-reset'],
  environment: { TASK_MODE: 'test' },
},
```

- **Finders:** `getByTestId` (accessibility identifier), `getByRole`, `getByLabel`, `getByText`, chaining, `first`, `last`, `nth`. `getByPlaceholder` works on Android (by a field's hint) and is refused on iOS and macOS. CSS, frames and web navigation are refused.
- **Actions:** `tap` (iOS), `click` (macOS), `fill`, `press`, `scroll`. iOS also exposes `swipe`, `keyboard.wait()`, `keyboard.dismiss()`, `keyboard.dismissFirstRunCard()`, and both expose `alert.accept(label)` and `alert.dismiss(label)` (these helpers are tested against a stand-in only, not yet checked on real targets).
- **Matchers:** `toBeVisible`, `toBeHidden`, `toBeEnabled`, `toHaveText`, `toHaveValue`, `toBeSelected`, `toHaveCount` (with `.not`), and `toMatchAriaSnapshot` (see below). Text checks on editable fields are refused; use `toHaveValue`.
- **Secrets:** list the app's exact bundle id in `secretOrigins`. Secret values stay out of native tools and app environments. An iPhone secure field shows the last typed character for a moment; Retest treats the field as hidden.
- **Isolation:** an iOS test runs on a simulator Retest keeps and cleans after each test (see [Kept simulators](#kept-simulators)). macOS apps keep their app data and keychain; pass `-reset` if your app supports it.

### Kept simulators

Retest keeps a simulator for each device type and runtime, such as `retest-kept-1 iPhone 17 (26.5)`.
It stays on between tests and runs, so a test does not wait for a boot.
After each test, Retest cleans it for the next test.
Retest never uses or changes a simulator you made.

| After each test | What Retest does |
| --- | --- |
| The app and its data | Removes them; the next test installs the app again |
| The app's privacy grants | Resets them |
| Keychain, pasteboard, status bar overrides | Resets them |

Retest does not reset these, so a test may find them as an earlier test left them:

- A web sign-in made through Safari or a web sheet
- The app's notification permission
- The keyboard's first-run card, shown only once, and the words the keyboard learned
- A location a test set
- Appearance, such as dark mode, and text size
- A system app or a system alert left in front
- Other apps, such as one another project installed
- The orientation
- Photos, contacts, settings and logs

Use `fresh: true` when a test needs a simulator no earlier test touched, such as for a first sign-in.
Retest then makes a new simulator for each test and deletes it after:

```ts
phone: { platform: 'ios-simulator', appPath: './TaskPhone.app', device: 'iPhone 17', runtime: '26.5', fresh: true },
```

A kept simulator that does not clean or answer is deleted and made again.
The run says so in one line: `Retest deleted its kept simulator and made a new one: <reason>`.
This was checked with a stand-in only, not yet on a real simulator.
When a test's clean-up fails, Retest deletes its simulator, so the next test does not wait for it.
Each worker keeps a simulator of its own, so tests on one device type and runtime run side by side, such as on `retest-kept-2 iPhone 17 (26.5)`.
A target with `diagnostics.network` takes turns on one simulator instead, since its file's records cannot tell two tests apart.
A second Retest process running at the same time keeps its own too.
Kept simulators stay booted after a run, until `npx retest doctor --remove-simulators` deletes them.
One that a run is using stays.

On one Mac with 14 cores and 36 GB, a small test took 11 to 12 s on a kept simulator and 45 to 59 s on a new one.
On the same Mac, 12 small tests on six device types took 208 s with 1 worker, 122 s with 2, 98 s with 4 and 66 s with 6, and all passed.
On the same Mac, 8 small tests on one iPhone took 89 s with 1 worker, 55 to 57 s with 2 and 43 s with 4, and all passed.
That was once each worker had its simulator.
Retest makes new kept simulators one at a time, about 40 s each.
A worker whose simulator exists does not wait for that.
The wait for a turn does not count against the setup timeout; the making does.
The first run with 4 workers took 195 s, and 6 of 8 tests passed.
Each first boot still loaded the Mac, up to a load of 547.
Two tests failed where Retest could not read the Mac's processes in time.

### ARIA snapshots on phones and Mac apps

`toMatchAriaSnapshot()` on a phone or Mac app's locator works as on a web page. It uses the same lines, `/pattern/` matching, `--update-snapshots` baselines at `__snapshots__/<test-file>/<name>.aria.yml`, and line diff. Retest builds the tree from the app's accessibility tree, in the lines Playwright's `ariaSnapshot()` writes.

```ts
await expect(phone.getByRole('list')).toMatchAriaSnapshot('sign-in')
await expect(phone.getByTestId('service-status')).toMatchAriaSnapshot(`
  - text: /^Connected to /
`)
```

| Target | `toMatchAriaSnapshot()` |
| --- | --- |
| iOS simulator apps, WebDriverAgent | Checked on an iOS 26.5 simulator with Xcode 27.0 (27A266a) and WebDriverAgent 16.13.6 |
| iOS simulator apps, `agent-device` | Not yet checked on a simulator |
| macOS apps | Unit-tested against a tree in the shape the Mac driver reads; **not yet checked** on a real Mac app |
| Android apps | Checked on an Android 15 emulator through `agent-device` 0.21.36: a baseline written, matched, and a diff once the screen changed |

Each element type shows under one role, a role `getByRole` finds it by:

| Role | iOS | macOS | Android |
| --- | --- | --- | --- |
| `button` | Button | Button | Button |
| `link` | Link | Link | none |
| `textbox` | TextField, SecureTextField, TextView | TextField, SecureTextField, TextView | TextField, SecureTextField |
| `searchbox` | SearchField | SearchField | none |
| `- text:` line | StaticText | StaticText | StaticText |
| `switch` | Switch, Toggle | Switch, Toggle | Switch, Toggle |
| `checkbox` | none | CheckBox | CheckBox |
| `radio` | none | RadioButton | RadioButton |
| `slider` | Slider | Slider | Slider |
| `img` | Image | Image | Image |
| `heading` | a named element with the `Header` trait | none | a named element agent-device marks `heading` |
| `list` | Table, CollectionView | Table, Outline, CollectionView | CollectionView |
| `cell` | Cell | Cell | none |
| `tab`, `tablist` | Tab, TabBar | Tab, TabGroup | TabBar, as `tablist` |
| `alert` | Alert | Alert | none |

- On Android the types are Retest's names for Android's widget classes, such as Button for `android.widget.Button` and `android.widget.ImageButton`.
- On Android the tree holds only the app's own elements. The status bar and any window over the app are left out.
- An element of any other type shows as `generic` with its name. One with no name is left out, and what it holds shows in its place.
- A scroll indicator is left out, since it shows where a view is scrolled, not what it holds. On iOS that is an adjustable element that is not an accessibility element, and on macOS a ScrollBar.
- A field shows its value and a secure field shows `•••`, even when the value equals the field's name. An iOS field whose value equals its placeholder shows none, since Retest cannot tell the two apart.
- On Android a filled field is named by its hint, since Android labels it by its text: `- textbox "Task title": Buy milk`.
- A switch or checkbox that is on shows `[checked]`, a disabled control `[disabled]`, and a selected one `[selected]`.
- A secret typed into a field reads as `{{name}}` in the tree, the baseline and the diff.
- Only a locator takes it. `expect(app)` has no page form on a phone or Mac app.

## Phones through `agent-device`

Install the exact optional peer version checked with Retest:

```sh
npm install --save-dev agent-device@0.21.36
```

Enable `driver: 'agent-device'` for iOS simulator targets, or declare `platform: 'android'`:

```ts
phone: { platform: 'ios-simulator', driver: 'agent-device', appPath: './TaskPhone.app', device: 'iPhone 17', runtime: '26.5', arguments: ['-reset'] },
androidApp: { platform: 'android', appPath: './app-debug.apk', package: 'com.example.tasks', serial: 'emulator-5554' },
```

- **iOS simulator through `agent-device`:** checked on iOS 26.5 simulator. Runs on the same [kept simulator](#kept-simulators) as WebDriverAgent, or a new one for each test with `fresh: true`. Supports `tap`, `fill` (including `secret()`), `press`, `scroll`, standard native finders/matchers, and failure screenshots through `simctl`. Retest checks only for the software keyboard over an element; other covering views rely on `agent-device`'s snapshot. R8 `dialog` (system alerts) is not enforced and reported in `notEnforced`.
- **Android through `agent-device`:** checked on an Android 15 emulator, as the table above says. Because `agent-device` types text on Android through `adb` process arguments, Retest refuses `secret()` on Android under R1.
- An `agent-device` version other than `0.21.36` fails setup.
- Not built yet through `agent-device`: `swipe`, keyboard helpers, alerts, element scrolling, recording, diagnostics, launch `environment`, Android launch `arguments`, real devices and Windows.

### Android

- **The device:** name it by `device` or by `serial`, not both. `device` is a virtual device name, as `agent-device` lists it. When it is not running, Retest boots it headless and shuts it down after the run, so a machine with no display works. `serial` is the `adb` serial of a running emulator or device, such as `emulator-5554`. `package` must match the application id the APK installs.
- **`retest doctor`:** asks `agent-device` for its devices. A `serial` that is not running, or a `device` it does not list, is a problem that names what it lists.
- **Isolation:** one emulator serves every test of a target in a run. Before each test Retest removes the app and installs the APK again, so each test starts with no app data.
- **One run per device:** one Retest process drives a device at a time, across processes. A second run on the same device marks its tests not run and names the process that holds it. Give each run its own emulator.
- **Actions and matchers:** `tap`, `fill` and `press`, and the native matchers above. `toBeChecked` reads a checkbox.
- **Names:** a name is the text Android draws. A Material button draws its label in capitals, so find it with `getByRole('button', { name: 'ADD TASK' })`. A not-found names an element whose name differs only in case. `getByRole('heading')` finds a view the app marks as a heading.
- **Finding a field:** find it by its resource id with `getByTestId`, or by its hint with `getByPlaceholder`. Android labels an empty field by its hint and a filled one by its text. So `getByLabel` finds a field by its hint only while it is empty. A label drawn beside the field is a text of its own, and no finder reaches the field through it.
- **The app's own elements:** finders and checks search only the app's elements, never the status bar. When another window covers the app, such as the notification shade, a not-found names that window's package.
- **Screens that slide in:** a tap waits until a new screen has slid into place.
- **An emulator that stops:** the tests left for it are marked not run at once, with the reason.
- **Several emulators:** one app with several Android targets runs every test on each, one process per target. On a 32-core Linux x64 machine, throughput stopped growing at eight emulators, about 44 tests a minute. Each emulator used about 4 GB of memory.

## Electron apps

Retest does not install Electron. Point `executablePath` at your app's own Electron binary and `appPath` at the app folder or entry file. Both paths resolve from `retest.config.ts`.

- On macOS, pass the binary inside `Electron.app`, such as `./node_modules/electron/dist/Electron.app/Contents/MacOS/Electron`.
- On Windows, pass `electron.exe`, such as `./node_modules/electron/dist/electron.exe`.

```ts
import { defineConfig, electron } from 'retest'

export default defineConfig({
  apps: {
    desktop: electron({
      executablePath: './node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
      appPath: './desktop',
      // userDataDir: './.electron-data', // optional: persist data across tests
    }),
  },
})
```

- Each test launches Electron afresh with a temporary data folder (removed at exit) unless `userDataDir` is set. No two targets may share one `userDataDir`. Electron windows open visibly; Electron has no headless mode.
- The app's first window is the test's `page`. `page.goto()` is refused by name. Additional windows opened via `window.open`, target links or `BrowserWindow` are obtained with `page.popup()` (checked on macOS only; Windows not yet checked).
- Downloads in the first window work with `page.download()` (checked on macOS only; Windows not yet checked).
- Secrets require an `http` or `https` origin explicitly listed in `secretOrigins` (`file://` windows and web apps' `baseUrl` origins do not qualify).
- Electron `args` may not carry a secret. They are recorded only as a count and a SHA-256 hash. Switches for logs, net logs, tracing, crash dumps, the diagnostic folder and file-writing `--js-flags` are accepted; any file they write is the app's own, and Retest does not read or change it.
- Refused by name on Electron: `page.goto()`, `page.raw()`, `page.mouse`, `page.clock`, `page.request`, `page.localStorage`, `page.sessionStorage`, `test.setup` saved state, `emulate`, `viewport`, `proxy`, `headless`, Linux targets, packaged apps, and the five reserved `args` switch families (`--user-data-dir`, `--remote-debugging-*`, `--inspect*`, `--remote-allow-origins`, `--disk-cache-dir`).
- Mocked responses (`page.route`) and locators inside frames on Electron are **not yet checked**.

## Verify and score

`retest verify` and `retest score` run tests on every target. `skip-action` skips a phone's or a Mac app's input step, such as a tap or a swipe. Retest cannot see a phone's or a Mac app's requests, so `network-fail` is `not_applicable` there, and a suite score grades app testability on browser pages and Electron windows only. Checked on an Electron window on Windows, on an iOS 26.5 simulator through WebDriverAgent and on an Android 15 emulator; not yet checked on macOS apps or iOS through `agent-device`. See [Verify tests](verify.md#phones-mac-apps-and-electron).

## Native recording and diagnostics

WebDriverAgent iOS simulators, macOS apps and Electron's first window record VP9 WebM inside Retest with Playwright's `ffmpeg`.
No Rust and no machine `ffmpeg` are needed to record.
Install Playwright's `ffmpeg` beside a browser:

```sh
npx retest install chromium
```

Recording an iOS simulator or a macOS app through Playwright's `ffmpeg` has not yet been checked on a real simulator or window.
Apps driven through `agent-device` (Android, and iOS through `agent-device`) are not recorded yet.
Electron records its first window only; popups are not recorded.

For native diagnostics, configure `diagnostics: { logs: 'stdout' | 'none', network?: { path, client } }` on a native target to collect owned stdout and an explicit network JSONL log file. Electron's first-window console and network diagnostics are always `partial` because the window starts before capture attaches, so every Electron test fails today with `diagnostics.requireComplete: true`.
