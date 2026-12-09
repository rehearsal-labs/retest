# Configuration reference

After this page you can configure every key in `retest.config.ts`, including targets, browser contexts, proxies, locks, leases, diagnostics, recordings and AI judges.

## Top-level keys of `defineConfig`

| Key | Purpose |
| --- | --- |
| `apps` | Named apps: `app({ baseUrl?, start?, targets })`, or a single target with optional `baseUrl` and `start` |
| `defaultApp` | App bound to `page`. Defaults to the only app; required when multiple apps exist and any test omits `apps` |
| `runs` | Target pairings (`[{ desktop: 'chrome', phone: 'pixel' }]`) when a test uses multiple multi-target apps |
| `secrets` | Named secret sources: `env('VAR')` or `({ signal }) => string \| Promise<string>` |
| `secretOrigins` | Additional allowed origins (or native bundle ids) per secret name |
| `inboxes` | Named mailboxes: `({ signal }) => Promise<InboxMessage[]>` or `{ messages, origins }` |
| `testIds` | Type-only list or constant object restricting `getByTestId()` at compile time |
| `testIdAttribute` | Attribute read by `getByTestId()` on web pages (`data-testid` by default; letters, digits, `-`, `_`) |
| `tags` | Allowed test tags; `--tag` refuses undeclared tags |
| `states` | Allowed `test.setup` state names |
| `locks` | Allowed lock names for `test(..., { locks })` |
| `timeouts` | Millisecond timeouts (`collection`, `setup`, `action`, `navigation`, `assertion`, `test`, `cleanup`) |
| `evaluation` | AI check judges, `defaultJudge`, `timeoutMs` and `limits` |
| `diagnostics` | Console/network capture, `strict`, `requireComplete` and `limits` |
| `recording` | Video recording settings (`record`, `apps`, `required`, `keep`, `fps`, `size`) |
| `pixels` | Per-app picture and recording rules (`{ screenshots?: 'allowed' \| 'never', recordings?: 'allowed' \| 'never' }`) |
| `strict` | Default `true`: exits 2 on rule warnings. Set `false` to let warned runs exit 0. `{ raw: true }` tests run either way |
| `retries` | Whole number from `0` to `100` (default `0`): how many times a test that failed or ended in an error runs again ([Retries](../run.md#retries)) |

Names for apps, targets, secrets, inboxes, tags, states and locks start with a letter and hold letters, digits, `_` and `-` (tags cannot be `and`, `or` or `not`). Relative `executablePath`, `appPath` and `start.cwd` resolve from the config file's directory. Unknown keys fail validation with exit 2.

Register types once in `retest.config.ts`:

```ts
declare module 'retest' {
  interface Register {
    config: typeof config
  }
}
```

## Browser targets

- `chromium({ executablePath?, headless?, viewport?, emulate?, proxy?, ...context })`: runs Playwright's headless shell when headless, or full Chromium when `headless: false` or `--headed` (or `executablePath` when set). `npx retest install chromium` installs the headless shell, and `npx retest install --headed chromium` adds full Chromium.
- `chrome({ channel?, headless?, viewport?, emulate?, proxy?, ...context })`: Google Chrome (`stable`, `beta`, `dev`, `canary`).
- `edge({ channel?, headless?, viewport?, emulate?, proxy?, ...context })`: Microsoft Edge (`stable`, `beta`, `dev`, `canary`).
- `firefox({ headless?, viewport?, emulate?, proxy?, ...context })` or `{ browser: 'firefox', ... }`: Playwright's Firefox. Refuses `isMobile: true`.
- `webkit({ headless?, viewport?, emulate?, proxy?, ...context })` or `{ browser: 'webkit', ... }`: Playwright's WebKit. Refuses `proxy` on macOS and refuses wheel `scroll()` with `isMobile: true`.
- `electron({ executablePath, appPath, args?, userDataDir? })`: Electron desktop app (macOS arm64 and Windows x64). Point `executablePath` at your app's own Electron binary; Retest does not install Electron.

### Emulation and viewport

- Without `viewport` or `emulate`, pages open at 1280 by 720.
- `viewport: { width, height }` sets window size with pixel ratio 1 and no touch screen. Cannot be combined with `emulate`.
- `emulate` accepts any Playwright device name (for example `'Pixel 7'`, `'Pixel 9'`, `'Galaxy S24'`, `'iPhone 17'`, `'iPad Pro 11'`, `'iPhone 15 landscape'`) or `{ viewport: { width, height }, deviceScaleFactor, touch, isMobile?, userAgent? }`.
- `page.setViewportSize({ width, height })` resizes an open page without changing `deviceScaleFactor`, `touch` or `isMobile`.

### Browser context settings

Every browser target accepts:

- `locale`: language tag (such as `'de-DE'`).
- `timezoneId`: IANA time zone (such as `'Europe/Berlin'`).
- `geolocation`: `{ latitude, longitude, accuracy? }` (pair with `permissions: ['geolocation']`).
- `permissions`: granted browser permissions (such as `['geolocation']`, `['notifications']`).
- `colorScheme`: `'light' | 'dark' | 'no-preference'`.
- `reducedMotion`: `'reduce' | 'no-preference'`.
- `forcedColors`: `'active' | 'none'`.
- `screen`: `{ width, height }` for `window.screen`.
- `offline`: `true` to start offline.
- `serviceWorkers`: `'block'` to prevent service worker registration.
- `httpCredentials`: `{ username, password: { secret: '<name>' }, origin? }`. `password` must reference a secret; credentials are sent only to `origin` (or the app's `baseUrl` origin) if allowed by R1.

Refused by name in every browser config:

- `recordHar`, `tracesDir`, `tracing`, `trace`, `extraHTTPHeaders` (R1).
- `recordVideo` (Retest records the run itself; set `recording: { record: true }` instead), `ignoreHTTPSErrors` (an app with a broken certificate must not pass; fix the certificate or trust its authority on this machine), `clientCertificates` (Playwright makes the browser accept every certificate with it; leave it out).
- `bypassCSP`, `javaScriptEnabled`, `contrast`, `slowMo`, `downloadsPath`, `args`, `ignoreDefaultArgs`, `firefoxUserPrefs`, `headlessShell`.

### Proxy

```ts
web: chromium({ baseUrl, proxy: { server: 'http://127.0.0.1:8080', bypass: ['localhost', '.internal.example'] } })
```

- `server` accepts `http`, `https`, `socks4` or `socks5` URLs without credentials (only `http` proxies have been checked).
- Retest does not sign in to a proxy: credentials in `server` or `username`/`password` fields are refused by name. Run a local forwarding proxy if upstream auth is needed.
- Loopback addresses go through the proxy. On Chromium, name a loopback host in `bypass` (such as `'localhost'` or `'127.0.0.1'`) to send it around the proxy; `'<-loopback>'` changes nothing. On Firefox and WebKit, loopback addresses go through the proxy whatever `bypass` says.
- On macOS, WebKit refuses `proxy` by name; on Windows, WebKit allows one proxy per browser.

## Phone and desktop targets

A target with `platform` is a phone or desktop app. [Phones and desktop](../phones-and-desktop.md) covers each one.

```ts
phone: { platform: 'android', appPath: './app-debug.apk', package: 'com.example.tasks', serial: 'emulator-5554' },
```

| Key | Android |
| --- | --- |
| `platform` | `'android'` |
| `appPath` | The APK, relative to the config's folder. Retest installs it afresh for each test. |
| `package` | The application id the APK installs. Retest launches it, and `secretOrigins` names it. |
| `device` | A virtual device name `agent-device` lists. A run boots it headless when it is not running. |
| `serial` | The `adb` serial of a running emulator or device, such as `emulator-5554`. Give `device` or `serial`, not both. |

iOS simulator targets take `platform: 'ios-simulator'`, `appPath`, `device` and `runtime`, and macOS targets `platform: 'macos'` and `appPath`. Both take `arguments` and `environment`.

## Runs

A test runs once per target, or once per matching `runs` entry. When two or more apps in a test have several targets each and no `runs` entry names them all, the file fails collection.

## Inboxes

- An inbox function returns messages newest first, each `{ subject, from, text, codes: string[], links: { url, text }[], receivedAt }`. The host program finds the codes and links itself.
- A code shorter than 4 characters fails the read as `setup_failed`.
- `latest()` returns only messages received since the test started and never the same message twice. `receivedAt` must come from a clock that agrees with Retest's.

## App server (`start`)

```ts
start: { command: 'npm run dev', ready: 'http://127.0.0.1:4173', cwd: './app', timeoutMs: 30_000 }
```

If `ready` already accepts connections, Retest reuses it and leaves it running. Otherwise Retest launches `command` in its own process group (`sh` on macOS/Linux, `cmd.exe` on Windows), logs to `logs/app-<name>.log`, waits for any HTTP response at `ready`, and stops the process group when the run ends.

After each test, Retest asks `ready` again with a 1 s limit. No answer ends the test as not finished (`session_lost`, labelled `Server lost`, exit 2, or exit 1 if another test failed). An app with only `baseUrl` is not asked between tests.

## Locks, resources and leases

Before Retest opens a page or starts an app for a test, the test takes what it needs in this order:

1. Named `locks` declared on the test/describe (scoped to one run).
2. Shared machine resources: macOS desktop, iOS simulator, Android device, or Electron `userDataDir` (shared across runs in the same process; macOS desktop, Android devices and native network log files also lock across processes). An iOS target takes a simulator Retest keeps for its device type and runtime, one for each worker, or a new one with `fresh: true` ([Kept simulators](../phones-and-desktop.md#kept-simulators)).
3. Host `SessionBudget` slots (when running via `runFiles` with `sessions`).

Wait times do not consume the test timeout. Resources are released in reverse order on exit; if cleanup does not free a desktop, simulator or `userDataDir` within the cleanup timeout, a `lease.expired` event is recorded and the resource stays held. An Android device that `agent-device` no longer lists as running is freed at once, and the tests left for it are marked not run.

## Diagnostics, recording and evaluation config

- **`diagnostics`:** `{ capture?: boolean, strict?: { runtimeErrors?, consoleErrors?, transportFailures?, httpErrors?, allow?: string[] }, requireComplete?: boolean, limits?: { consoleEntries?, consoleBytes?, requests?, networkBytes?, textLength?, stackFrames? } }`. Default limits: 1000 console entries (1 MiB), 1000 request hops (2 MiB), 4096 chars per message, 20 stack frames.
- **`recording`:** `{ record?: boolean, apps?: Record<string, boolean>, required?: boolean, keep?: 'all' | 'failures', fps?: number, size?: { width, height } }`. Defaults: `record: false`, `keep: 'all'`, `fps: 10` (1 to 30), `size: 1280x720` (even integers 16 to 4096), `required: false`. `recording.nativeWithholding` is refused: remove it. Override `record` and `keep` for one run with `--record <off|on|on-failure>`. When recording is on, failed attempts also save per-step pictures and page trees for `report.html`.
- **`evaluation`:** `{ judges: Record<string, { adapter, credentials?, options?, accepts: ('text' | 'images' | 'frames')[] }>, defaultJudge?, timeoutMs?, limits?: { callsPerTest?, callsPerRun?, concurrentCalls?, maxOutputTokens?, maxInputBytes?, maxImages?, maxImageWidth?, maxImageHeight?, maxFrames?, maxDiagnosticRecords? } }`. Defaults: `timeoutMs: 30000`, `callsPerTest: 5`, `callsPerRun: 100`, `concurrentCalls: 2`, `maxOutputTokens: 1000`, `maxInputBytes: 8000000`, `maxImages: 4`, `maxImageWidth/Height: 4096`, `maxFrames: 16`, `maxDiagnosticRecords: 200`.
