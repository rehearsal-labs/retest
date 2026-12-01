# Retest usage guide

How to set up, run and read Retest, in detail: the config, the test API, the command line, running Retest from a program of your own, and what Retest does not do yet. The [README](../README.md) is the short tour.

Retest runs TypeScript test files against Chromium-family browsers, through its own runner and its own CDP client, and against Playwright's WebKit build on macOS, through a client of its own for WebKit's inspector. A project has a config with named apps, several browser targets, emulated devices, secrets, tags and sign-in state. Retest has no runtime dependencies, and it downloads a browser only when `retest install` is asked to.

Retest has been exercised on macOS arm64, in Docker on Linux x64 and arm64, and on Windows x64 on GitHub's Windows Server 2025 runner. The hosted release gates run on all four platforms and require every lane to pass the same commit. See [Releasing Retest](releasing.md) for the gate setup and prerequisites.

Some rules on this page were checked only in unit tests with the fake browser, not on Chrome: a finder after a step that keeps several elements; `first().nth()` refusing; the modifier rules of `press` beyond the shortcuts the Chrome checks press, `Shift+Tab` among them; the macOS editing commands other than `Meta+A`, and several of them, `Alt+Delete`, `Meta+ArrowUp` and `Meta+ArrowDown` among them, appear in no test at all; `check` on a `switch`, `menuitemcheckbox`, `menuitemradio` or `aria-checked="mixed"`; a wheel another element takes; `getByLabel` on a `slider`, `spinbutton` or `switch`; `toContainText` with a `RegExp`; `.not.toBeChecked()` on an element that cannot be checked; `.not.toHaveText()` on no match; and the 65,536-character limit and the "could not judge" negation, which are checked as functions alone.

The npm package name is `@rehearsal-labs/retest`; see [the naming check](naming.md). The library and public protocol use Apache-2.0.

Every test is held to nine trust rules, R1 to R9. [Trust rules](rules.md) names each one, what it guards against, what Retest says when it refuses something, and what to do. A refusal of a rule starts with a line such as `Refused: R7 real-input` and carries the rule in `details.rule`.

## Prerequisites

- Node.js 24.12 or later. Retest loads `.ts` files with Node's own TypeScript transformer, so TypeScript is needed only to check types; see [TypeScript and imports](#typescript-and-imports).
- An installed Chromium, Google Chrome or Microsoft Edge, or a pinned build that `retest install` put in Retest's cache; see [Pinned browser builds](#pinned-browser-builds). Nothing is downloaded unless you ask. Where a path is asked for, give the executable itself, not a macOS app bundle.
- macOS, Linux or Windows x64. Linux was exercised inside Docker, on x64 and arm64; see [Run in a container](#run-in-a-container). Windows also needs Retest's process supervisor; see [Windows](#windows).

## Install and build

```sh
npm install        # playwright 1.65.1, Retest's one dependency; TypeScript 6 and 7 and @types/node to build and check
npm run build      # empties dist/, then writes it, including dist/schemas/event-v1.schema.json and result-v1.schema.json
npm run typecheck  # tsc 6, then tsc 7
```

From a checkout, run the command line from source with `node --conditions=retest-source src/cli/main.ts`, or from the build with `node dist/cli/main.js`. The examples below write `retest` for either.

To use Retest in another project before it is published, pack it and install the tarball:

```sh
npm run build
npm pack --pack-destination /tmp
cd /path/to/your/project
npm install /tmp/rehearsal-labs-retest-0.0.0.tgz
npx retest --help
```

Installing Retest installs its one dependency, `playwright` 1.65.1, with `playwright-core` 1.65.1, from the registry.
Neither downloads a browser; `npx playwright@1.65.1 install --with-deps chromium` does, and `retest init` names the
command for the browser a target runs.

### Media recording prerequisites and installation

Recording needs `retest-media` and a host-installed ffmpeg. Retest ships no ffmpeg. The source build path is exercised on macOS arm64, on Linux x64 with the GNU Rust host target, and on Windows x64 with the MSVC Rust host target. Hosted Linux x64 checks also build the npm package's source offline into a fresh target and cache, and verify its protocol and recorded checksum. No media build path is provided for macOS x64, Linux arm64 or Windows on Arm.

The crate uses Rust edition 2024, which requires Rust 1.85 or later. Its pinned image dependency and the crate itself require Rust 1.88 or later. Put both `cargo` and `rustc` from a matching host toolchain on `PATH`. On Windows that toolchain is `x86_64-pc-windows-msvc`, which links with the Visual Studio Build Tools. Install ffmpeg with the host's package manager, such as `brew install ffmpeg` on macOS, `sudo apt-get install ffmpeg` on Debian or `winget install Gyan.FFmpeg` on Windows. ffmpeg must provide the rawvideo demuxer and either libx264 with the MP4 muxer or libvpx with the WebM muxer. The optional encoded input route also needs image2pipe and the PNG or MJPEG decoder. The media process's own probe decides which route is available.

```sh
npx retest install media
npx retest install --list --verify --json
npx retest doctor
# With the pinned crates already cached, prohibit Cargo network access:
npx retest install media --offline
```

`install media` explicitly builds the source carried in the package. No install script runs it automatically. It checks the shipped crate, lock and notices against their source pin, builds with `cargo build --release --locked` in fresh staging and target folders, refuses a changed lock, checks the release binary's version and protocol, and records its source digest, target triple, rustc version and binary SHA-256. Cargo may fetch only the dependencies selected by the pinned lock. Offline mode needs those crates cached already. The package does not vendor crates.

The binary goes under `~/Library/Caches/retest/media` on macOS, `$XDG_CACHE_HOME/retest/media` or `~/.cache/retest/media` on Linux, and `%LOCALAPPDATA%\retest\media` on Windows, where it is `retest-media.exe`. It uses the same generation lock as the browser installer. A damaged or unverifiable folder is named and left alone; remove that named folder only after its install has ended, then install again. `--list` checks the binary and licence hashes without launching anything; `--verify` also refuses unrecorded entries.

The media discovery function checks the caller's explicit executable setting first, then `RETEST_MEDIA_BINARY`, then the checked cache record. `RETEST_FFMPEG` names ffmpeg when the caller gives none; otherwise `PATH` is searched. An explicit but unusable name refuses setup. No Cargo target folder is searched. To use a developer build, set `RETEST_MEDIA_BINARY` to its release binary. A run that requests no recording needs neither tool. When the config asks for recording, doctor reports the binary, protocol and checksum, Rust build tools when needed, ffmpeg's version and licence line, and the input, encoder and muxer requirements with fixes.

`install media --media-binary <path>` and `install media --media-mirror <url>` accept only an exact prebuilt build with a checksum already pinned by Retest. No published media artifact has such a pin yet, so both commands refuse before reading or downloading a binary. A user-provided checksum cannot make an unverified build trusted. Shipping platform binaries in the package remains a separate release choice.

ffmpeg's licence depends on its build. The Homebrew build exercised here reports GNU GPL version 3 or later and includes libx264 and libvpx. Retest runs it as a separate program and distributes no ffmpeg build. The crate's third-party notices and licence texts, generated from Cargo.lock, ship with the package and are copied beside the installed media binary.

### Pinned browser builds

Retest pins the builds it was tested with. Chrome for Testing 153.0.8010.12 and its headless shell are pinned for macOS arm64, Linux x64 and Windows x64. Firefox 158.0.1 and Electron 44.5.1 are pinned for macOS arm64 and Windows x64. macOS arm64 also has WebKit build 2359 (WebKit 26.6) and the two native executors, WebDriverAgent 16.13.6 and the macOS runner of appium-mac2-driver 4.3.6. `retest install` puts a pinned build into Retest's cache, and only the ones you name:

```sh
retest install                    # Chrome for Testing and its headless shell, which a chromium() target runs
retest install --list             # what is pinned for this machine and what the cache holds; downloads nothing
retest install --list --verify    # also reads every file of each installed build again and holds the whole against the pin
retest install electron           # downloads, checks and records the pinned Electron
```

- The cache is `~/Library/Caches/retest` on macOS, `$XDG_CACHE_HOME/retest` or `~/.cache/retest` on Linux, and `%LOCALAPPDATA%\retest` on Windows. Each build has a folder of its own, named after its engine, version and platform, with the unpacked build in `build/` and its record in `build.json`: where it came from, the archive's size and SHA-256, the checksums of its executable, its pinned files and its licence notices, and one checksum of the whole build.
- Retest downloads the archive beside the builds and keeps it under a temporary name until its size and SHA-256 match the pin. It deletes one that does not match without unpacking it. Then it unpacks the build into a staging folder and checks it: the executable is there and can run, the pinned files and licence notices are there with their checksums, no link leads outside the build, and the build holds nothing but folders, files and links, with no file that would run as its owner or group. Only then does it write the record, move the build into place and delete the archive. If unpacking fails, it keeps the verified archive, and the next install uses it.
- One install of a build runs at a time on one machine. Another process holding that build's install lock makes the install stop with the lock's path and that process named; the lock goes when its holder ends, however it ends. Retest does not coordinate installs between machines or containers that share a cache, through a network home or a mounted folder: while one of them holds the lock, an install from another is refused. Give each its own cache.
- `--list` and `doctor` report a build as installed only when it is one `retest install` installs and it reads as its pin says. A folder in the cache for a build that `retest install` refuses is listed as not installed by Retest, with the folder to remove; nothing in it is read, and no run launches it.
- An install prints a short notice message, WebKit names the folder keeping its notices, and `install --list` gives one line of licence names per pin. `retest licences` lists the pins carrying notices, `retest licences webkit` prints locally available texts with source and patches pointers, `--list --json` retains every notice file, identifier and checksum, and `doctor` still verifies notices and names missing files.
- `retest install` builds the native executors on this Mac from their pinned commits with the pinned Xcode, from the source checkouts a native run builds from. It clones nothing, and leaves a build already recorded as it is.
- `retest run`, `retest doctor` and `retest install --list` never download or install anything.
- A target's own `executablePath` always wins. `retest install` prints the installed binary's path, which stays the same while the build is installed: give it to `chromium({ executablePath })` or `electron({ executablePath })`. A `chromium()` target that names no path runs the installed headless shell or Chrome for Testing by itself, as [Chrome's headless shell](#chromes-headless-shell) says.
- `RETEST_DOWNLOAD_MIRROR` fetches from a mirror instead of each publisher. The pinned address's host becomes the first folder under the mirror, as in `https://mirror.example.com/github.com/electron/electron/releases/download/v44.5.1/electron-v44.5.1-darwin-arm64.zip`, and the checksums still apply. Downloads go over https, or over http only from this machine. Retest refuses a mirror address with a user name, password, query or fragment in it, and prints and records only the origin and path of any address.
- `--list --json` prints one document with each pin, its state, where it is installed, and the install command or why it is refused.
- Exit codes: 0 when every engine named is installed; 2 when one is not, or when `--list` finds a build that no longer matches its record or a folder for a build Retest does not install; 130 and 143 when stopped.

### Windows

Retest runs on Windows x64. It was checked on Windows Server 2025, on GitHub's `windows-2025` runner. It needs Node.js 24.12 or later, as everywhere, and one program of its own, the process supervisor:

```sh
npx retest install supervisor chromium firefox electron media
```

- Only Windows needs `supervisor`. Elsewhere `retest install supervisor` refuses and exits 2, so leave it out of a script that also runs on macOS or Linux. Retest holds every process a run starts in a Job Object through it, so nothing a run starts outlives Retest. Without it, Retest starts no process and says how to install it.
- `retest install supervisor` builds `retest-supervisor.exe` from the source in the package, as `install media` builds `retest-media.exe`. Both need Rust 1.88 or later for `x86_64-pc-windows-msvc`, with the Visual Studio Build Tools, and `cargo` and `rustc` on `PATH`. Retest builds the supervisor first, whatever order the command names it in, since the other installs run their tools through it.
- Recordings also need ffmpeg on `PATH`, such as from `winget install Gyan.FFmpeg`.
- Retest killed outright, as by `taskkill /F`, leaves nothing it started running: no browser, app server, test file process or helper.
- When the run ends, Retest names a helper a test left running as a cleanup failure. The helper ends when Retest exits. Start a program that must outlive the run outside Retest.
- The cache is `%LOCALAPPDATA%\retest`.
- Mozilla publishes Firefox for Windows only as an installer. Retest never runs it. It unpacks Firefox from the archive inside with Windows' own `tar.exe`, which must read LZMA. The `tar.exe` 3.8.9 of Windows Server 2025 does. Retest refuses one that cannot by name, and the `tar.exe` of an older Windows is unverified.
- `chrome()` and `edge()` look for the browser under `%ProgramFiles%`, `%ProgramFiles(x86)%` and `%LOCALAPPDATA%`, in that order.
- An app server's `command` runs in `cmd.exe`. Write it for `cmd.exe`, not for `sh`.
- Ctrl+C stops a run with exit 130. Windows sends a console program no SIGTERM, so Ctrl+Break stops a run with exit 143.
- The commands Retest prints, such as a failure card's rerun line, are quoted for PowerShell and Git Bash. Git Bash misreads one kind of value: one that holds a single quote beside a backslash, `$`, `"`, a backtick or `!`. Paste the commands into either shell, not into `cmd.exe`.
- In a Windows console where none of `WT_SESSION`, `TERM_PROGRAM` and `TERM` is set, the report shows `√` and `×` in place of `✓` and `✗`.

Not in this release:

- A WebKit target fails its setup on Windows, and `retest install webkit` says there is no build to install.
- Retest pins no browser for Windows on Arm and builds no supervisor for it.
- Retest has no driver for native Windows apps.
- A run on Windows refuses each iOS simulator or macOS target at its setup, naming its key.

## Tests

```sh
npm run test:unit         # focused checks, no browser
npm run test:types        # compile-fail fixtures on TypeScript 6 and 7
npm run test:integration  # real processes and real browsers, one file at a time
npm test                  # all three, in that order
```

The core browser integration tests need two Chromium browsers. Platform, media and live-provider tests report a skip when their prerequisites are unavailable.

- The first is `RETEST_TEST_BROWSER`, or `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` when that exists. Config runs find Google Chrome by themselves, through `chrome()`.
- The second is `RETEST_TEST_SECOND_BROWSER`, or Chrome for Testing where Playwright unpacks it on macOS: `~/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`. It is a plain browser build. No Playwright code runs.
- A headless `chromium()` target runs Chrome's headless shell, so the tests of the example projects need one: `RETEST_TEST_HEADLESS_SHELL`, the shell `retest install chromium` installs. The checks that hold the shell against Chrome for Testing run only when `RETEST_TEST_CHROME_FOR_TESTING` names Chrome for Testing of the same release too.
- The two must be different builds. The matrix checks read each one's version and tell them apart by it. They read it with `--version`, or on Windows from the executable file, since Chrome there prints nothing for `--version` and keeps running.
- On Windows the integration files also need the supervisor: the one `retest install supervisor` built, or a developer build that `RETEST_SUPERVISOR_BINARY` names.

The tests start their own fixture servers and browsers with temporary profiles, and stop only those.

## Start a project

```sh
npx @rehearsal-labs/retest init
npx retest doctor
npx retest run
```

The first line names the package in full, since npx runs a package the project does not have yet, and on npm `retest` alone is another package. Once `init` has installed Retest, `npx retest` runs the project's own.

`retest init` writes four things and changes two:

- `retest.config.ts`, with the block that registers its types;
- `tests/example.retest.ts`;
- `tests/tsconfig.json`, which extends the project's own `tsconfig.json` when there is one and lets `tsc` pass what Retest loads and refuse what it does not; see [TypeScript and imports](#typescript-and-imports);
- `.github/workflows/retest.yml`, only with `--ci github`. It installs the browser the config runs on, with the system libraries it needs, through Playwright's installer: `npx playwright@1.65.1 install --with-deps chromium`, or `chrome`, `msedge`, `firefox` or `webkit`. When `init` leaves a config as it was, the step installs Playwright's builds of every engine;
- `package.json`, which it creates for ES modules when there is none: the `test:e2e` and `typecheck:e2e` scripts, and `@rehearsal-labs/retest`, `typescript` and `@types/node` in `devDependencies`, each one only when neither `dependencies` nor `devDependencies` lists it;
- `.retest/` in `.gitignore`.

It never overwrites a file, and a package that is listed keeps its version. A file that is already there is reported as "left as is", so running `init` twice changes nothing.

Retest is added at the caret of the version that runs `init`, such as `^0.5.2`; a checkout, whose version is 0.0.0, adds `latest`. TypeScript is added at `^7.0.2`, one of the two lines Retest's types are checked on, and `@types/node` at `^24.12.0`, for the oldest Node Retest runs on.

When it adds a package, `init` then runs the project's install with its package manager, which prints its own output: `npm install`, `pnpm install`, `yarn install` or `bun install`. The package manager is the one `packageManager` in `package.json` names, else the one whose lock file is in the folder, else the one that started `init`, such as `pnpm dlx`, else npm. If the install fails, `init` exits with code 2 and says which command to run yourself; the files it wrote stay. `--install` runs the install even when no package was added.

It asks questions only at a terminal where no coding agent is detected. Each question has a flag: `--app name=url`, `--start "command"`, `--browser chromium|chrome|edge|firefox|webkit`, and `--install` or `--no-install` for the install, which is asked last and is yes unless you say no. `--yes` takes the default for every question without a flag, so it installs. Where `init` asks nothing and `--yes` is not given, a question without a flag gets no answer: the install does not run, and the next steps start with its command. The default browser is the first one installed where Retest looks: Chrome, then Edge, then Chromium from `RETEST_CHROMIUM`. Firefox and WebKit run on the Playwright driver; choosing one adds a note with the command that installs it.

A project that does not say `"type": "module"` in `package.json` gets a note: add it, or Node guesses each test file's module format and warns that it did.

## The config

A project's config is `retest.config.ts` in the folder Retest runs from, or the file `--config <path>` names. Retest imports it in its own process only, as it loads test files; see [TypeScript and imports](#typescript-and-imports). The test files never load it.

```ts
import { app, chrome, chromium, defineConfig, env } from '@rehearsal-labs/retest'

const baseUrl = process.env['TASK_APP_URL'] ?? 'http://127.0.0.1:4173'

const config = defineConfig({
  apps: {
    web: chrome({ baseUrl }),
    admin: chrome({ baseUrl }),
    desktop: app({ baseUrl, targets: { chrome: chrome(), chromium: chromium() } }),
    phone: app({ baseUrl, targets: { pixel: chrome({ emulate: 'Pixel 9' }), iphone: chrome({ emulate: 'iPhone 17' }) } }),
  },
  defaultApp: 'web',
  runs: [
    { desktop: 'chrome', phone: 'pixel' },
    { desktop: 'chromium', phone: 'iphone' },
  ],
  secrets: { password: env('TASK_APP_PASSWORD') },
  tags: ['smoke', 'roles', 'browsers', 'phone'],
  states: ['signed-in'],
  locks: ['saves'],
  timeouts: { action: 5000, assertion: 5000, test: 30_000 },
})

export default config

declare module '@rehearsal-labs/retest' {
  interface Register {
    config: typeof config
  }
}
```

This is [examples/tasks/retest.config.ts](../examples/tasks/retest.config.ts), without its comments.

### Register

The `declare module` block registers the config's type once, for every file in the same TypeScript program. The type check then knows your names:

- `apps` in a test takes only the config's app names, and a test can only use the apps it declares.
- `tags`, `state`, `secret()` and `getByTestId()` take only the config's tags, states, secrets and test ids. A config that lists no `tags`, `states` or `testIds` accepts any string for them. One that declares no `secrets` accepts none.
- `inbox()` takes only the config's inboxes. A config that declares no `inboxes` accepts none.
- `locks` in a test takes only the config's locks. A config that lists no `locks` accepts none.
- `tap()` exists only on an app whose every target emulates a touch screen.
- An iOS simulator, macOS or Android app's page has no `goto`, `select`, `check` or `uncheck`. Its elements take `tap()` on iOS and Android and `click()` on macOS. A wrong method is a type error that says what to use.

Without a registered config, a test may not declare `apps` or `state`: the type error says how to register. `page` still works, and so do any tag, secret name and test id.

A registration applies to its whole program. Keep a registered project in its own `tsconfig`. This repository's example has its own, and the root `tsconfig.json` leaves it out.

The type check helps TypeScript callers only. Retest checks the same things again when it loads the config and the tests, because JavaScript callers have no types.

### Keys

| Key | What it holds |
| --- | --- |
| `apps` | Each app: `app({ baseUrl?, start?, targets })`, or a target on its own, which may carry `baseUrl` and `start` |
| `defaultApp` | The app `page` is. Defaults to the only app. With several apps and none named, a test without `apps` fails collection |
| `runs` | App name to target name, one entry per pairing, for tests that use two or more apps with several targets each |
| `secrets` | Each secret's source: `env(name)`, or a function |
| `secretOrigins` | For a secret, more origins where it may be typed |
| `inboxes` | Each test mailbox: a function that reads it, or `{ messages, origins }`; see [Inboxes](#inboxes) |
| `testIds` | The test ids `getByTestId` accepts, as a list or an object of constants. Only the type check reads it |
| `testIdAttribute` | The attribute `getByTestId` reads on a web page, such as `'data-test'`, `'data-cy'` or `'data-qa'`. `data-testid` by default. It takes a plain attribute name of letters, digits, `-` and `_`. Another attribute needs the Playwright driver |
| `tags` | The tags tests may use. `--tag` refuses any other |
| `states` | The names `test.setup` may save |
| `locks` | The shared state tests may hold with `locks`. A run refuses any other |
| `timeouts` | Budgets that replace the defaults. `--timeouts` replaces these in turn |
| `evaluation` | The AI judges, the default judge, their time and limits; see [AI checks](#ai-checks) |
| `diagnostics` | Console and network capture, its strict and required policies and its limits; see [Console and network diagnostics](#console-and-network-diagnostics) |
| `strict` | `true` makes the run count only clean proof: a test that passed with a rule's warning stops it with exit 2, and a test that asks for raw Playwright access does not run. `--strict` does the same; see [Strict runs](#strict-runs) |

Names of apps, targets, secrets, inboxes, tags, states and locks hold letters, digits, `_` and `-`, and start with a letter. A tag cannot be `and`, `or` or `not`. `executablePath`, `appPath` and `start.cwd` are relative to the config's folder. `baseUrl` and `start.ready` are http or https addresses. A key set to `undefined` counts as absent. An unknown key is an error.

An invalid config is a usage error, exit 2, before anything runs. The message names the file and each key at fault, such as `apps.web.baseUrl: expected an http or https URL, received "ftp://tasks.example"`. Every problem is named at once, except that a target whose shape cannot be read stops at that.

### Targets

A target is a browser to run in:

- `chromium({ headlessShell?, executablePath?, headless?, emulate? })` runs Chrome's headless shell when it runs headless, and Chrome for Testing when it runs shown or says `headlessShell: false`: the builds `retest install chromium` installs, or those `RETEST_HEADLESS_SHELL` and `RETEST_CHROMIUM` name. With `executablePath`, it runs the browser there.
- `chrome({ channel?, headless?, emulate? })` runs Google Chrome. `channel` is `stable`, the default, or `beta`, `dev` or `canary`.
- `edge({ channel?, headless?, emulate? })` runs Microsoft Edge the same way.
- `firefox({ headless?, emulate? })` and `webkit({ headless?, emulate? })` run Firefox and WebKit, as described [below](#webkit).

Each of them also takes `proxy`, described [below](#proxy), and, on the Playwright driver, the [browser context settings](#browser-context-settings).

On the Playwright driver (`RETEST_DRIVER=playwright`), Chrome and Edge start through Playwright's channels, where each installs: `chrome`, `chrome-beta`, `chrome-dev` and `chrome-canary`, and `msedge`, `msedge-beta`, `msedge-dev` and `msedge-canary`. A channel that is not installed fails the test's setup and says how to install it: `npx playwright@1.65.1 install chrome-beta` for the stable and beta channels of either and Edge's dev channel, and Google's or Microsoft's own download for the rest. Edge's canary channel has no Linux build. Firefox and WebKit are Playwright's own builds, on every system: `npx playwright@1.65.1 install firefox webkit`. WebKit is the engine as Playwright builds it, not a browser of Apple's.

[The next section](#chromes-headless-shell) says what the headless shell is and how it differs from Chrome.

The config accepts Firefox and WebKit targets with `{ browser: 'firefox' }` or `{ browser: 'webkit' }`. WebKit runs on Retest's WebKit driver, described [next](#webkit), and Firefox on Retest's Firefox driver, described [after it](#firefox). Native targets use the runner described below.

### Chrome's headless shell

Google builds a second program from each Chrome for Testing release: `chrome-headless-shell`, Chromium's web engine with no browser around it and no window. A headless `chromium()` target runs it. On a Linux machine with 8 CPUs it ran 1,000 tests on four workers in 50 s, where Chrome for Testing took 125 s, and the first test started about half a second later. The [changelog](../CHANGELOG.md) has the numbers.

```sh
npx retest install chromium   # Chrome for Testing 153.0.8010.12 and its headless shell, each checked against its SHA-256
```

- Which program runs: a headless `chromium()` target runs the shell; `headlessShell: false` runs Chrome for Testing instead; a shown run, with `--headed` or `headless: false`, runs Chrome for Testing, since the shell cannot show a window. `executablePath` runs the browser it names. `chrome()` and `edge()` run Google Chrome and Microsoft Edge as before.
- Where each is found: the shell from `RETEST_HEADLESS_SHELL`, then the pinned build in Retest's cache; Chrome for Testing from `RETEST_CHROMIUM`, then the pinned build. A build in the cache runs only while it reads as its pin and record say, which a run checks once for each target by reading the executable whole: about half a second for the shell on Linux. A program named by `RETEST_HEADLESS_SHELL` or `executablePath` is not checked against a pin. When the shell is missing, the run fails at setup and says to run `npx retest install chromium`. Retest never starts Chrome for Testing in its place, so which program ran never depends on what a machine holds.
- `headlessShell: true` with `executablePath` requires a file named `chrome-headless-shell`, or `chrome-headless-shell.exe` on Windows. `headlessShell: true` takes no `headless: false`.
- The run says which program ran. `browser.started`, `result.json` and the reports name the product the browser gives for itself: `HeadlessChrome` for the shell, `Chrome` for Chrome for Testing, each with its version, source revision and executable.
- `doctor` names the build each target runs in its `builds` rows, and `install --list` and `licences` list the shell beside Chromium.
- Checked on Linux x64, on Ubuntu 24.04 with Chrome's sandbox on, on macOS 27.2 arm64, and on Windows Server 2025 x64 on GitHub's `windows-2025` runner.

The shell lacks Chrome's browser layer, so Retest gives it what that layer gives a page. Measured against Chrome for Testing 153.0.8010.12 on Linux x64, macOS arm64 and Windows x64, a page then reads the same:

- **Windows a page opens with no click.** Chrome blocks them, and the shell has no popup blocker. Chrome tells Retest of every window a page opens and whether a click or key press opened it. In the shell, Retest refuses every request such a window makes and closes it, so its first document is never asked for and never runs. A test waiting for one with `page.popup()` fails at once, on Chrome and on the shell, saying the page opened a window without a click and Chrome blocks it. A test that does not wait carries on, and the browser's log records the window. The page's own script still sees the difference: on Chrome `window.open()` returns `null`, and in the shell a window that Retest then closes.
- **Languages.** `Accept-Language` and `navigator.languages` are Chrome's: `en-US,en;q=0.9` in an American English locale. On Linux the locale comes from `LANGUAGE`, `LC_ALL`, `LC_MESSAGES` and `LANG`, as Chrome reads it; on macOS and Windows from the locale Node reads, which can differ from the one Chrome takes from the system's settings. Checked for `en_US` and `fr_FR` on Linux.
- **User agent and client hints.** The user agent gives `HeadlessChrome/153.0.0.0` and the client hints name Chromium and the grease brand, as Chrome's do. The system's version comes from where Chrome reads it: on macOS the system's own record of its version, on Windows the registry. Where Retest cannot read it, the shell keeps its own user agent and client hints.
- **The window when a test sets no viewport.** A headless page of Chrome for Testing 153.0.8010.12 or of its shell reads the viewport, window, screen and place Retest 0.4.2 gave it, so its layout checks and pictures are as they were. On Linux that is a 780 by 437 viewport in a 780 by 580 window at 20, 20 on an 800 by 600 screen; a window it opens as a tab is 780 by 493 at 20, 20. On macOS it is 756 by 413 in a 756 by 556 window at 44, 44, for a tab too. On Windows it is 764 by 429 in a 780 by 580 window at 20, 20 on an 800 by 600 screen; a tab is 764 by 485 at 20, 20. Other browsers and other releases were not recorded, and keep the window their browser gives. A window a page opens with a size keeps what its browser gives it, which differs in the shell: for a 300 by 200 window, Chrome gives a 300 by 199 viewport, on macOS at 44, 44 and on Windows in a 316 by 273 window, and the shell 300 by 200, on macOS at 0, 0.
- **Fonts.** The generic families are Chrome's defaults, so text draws and measures as in Chrome. On Linux and Windows a page of text and form controls drew the same pixels as Chrome for Testing.
- **Permissions.** `clipboard-write`, `background-sync` and `screen-wake-lock` read as granted, as Chrome grants them without asking.
- **Frames of another site** run in a process of their own, as Chrome's site isolation runs them.

What still differs:

- A page another page of its context covers stays visible in the shell. In Chrome, a page opened as a new tab hides the page that opened it, so that page reads `document.visibilityState` as `hidden`. Both read as focused, since Retest keeps every page focused.
- `Notification.permission` reads `denied` in the shell and `default` in Chrome. Both answer `prompt` to `navigator.permissions.query()`.
- `storage-access` reads `prompt` in the shell. Chrome reads it as granted on a page of its own site.
- A page that answers with an empty 404 or 500 opens as an empty page in the shell. Chrome shows its own error page, so `goto()` fails there.
- A site or a proxy that asks for a password: the shell shows the answer the server sent with the request for one, and `goto()` passes. Chrome gives up, so `goto()` fails.
- The shell has no PDF viewer, so a PDF downloads; `navigator.pdfViewerEnabled` is false and `navigator.plugins` is empty. It has no Widevine for protected video, and no `window.chrome`. Run Chrome for Testing, with `headlessShell: false`, to get them.
- A worker's own requests carry `en-US,en` with no weights, where Chrome sends `en-US,en;q=0.9`.
- On macOS, form controls and a few text edges draw slightly differently: 215 of the 312,228 pixels of a page of text and controls. `toHaveScreenshot()` passes it at its default threshold of 0.2 and fails it with `threshold: 0`.
- A page with a viewport of its own reads its window at 0, 0 in the shell, and in Chrome at the place Chrome gives each new window, such as 10, 10 then 20, 20 on Linux. On macOS the shell also reads the viewport's size as the window's, where Chrome reads its 756 by 556 window.

### WebKit

A WebKit target runs WebKit build 2359 on macOS, over the build's inspector pipe, through Retest's own client. On any other system, Windows included, a WebKit target fails its setup, naming the system.

```ts
export default defineConfig({
  apps: { web: { browser: 'webkit', executablePath: '/Users/me/Library/Caches/ms-playwright/webkit-2359', baseUrl: 'http://127.0.0.1:3000' } },
})
```

- `executablePath` names the unpacked build's folder or the executable inside it. Without it, Retest reads `RETEST_WEBKIT_BUILD`. It looks nowhere else and downloads nothing. `retest install webkit` ships WebKit's licence notices with the build and refuses only while the archive's checksum is unpinned.
- Retest checks the build's `protocol.json` against the one its driver speaks, and fails the test's setup for any other build. `doctor` reads the build without starting it: "WebKit 626.1.6+, build 2359 found; a run starts it".
- Each test gets a browser context of its own. The browser runs with a temporary home, which Retest removes when it closes. Its helper processes, for networking, graphics and web content, run outside its process group: Retest records each one while the browser runs and ends only those. A home that a Retest process killed outright left behind is removed at the next launch.
- `browser.started` names the engine `webkit`, product `WebKit`, version `626.1.6+, build 2359` and build `2359`: WebKit's own version and the exact build revision.
- A WebKit target takes a viewport, a pixel ratio and a user agent. A mobile layout, a touch screen, `tap` or a proxy fails by name. A layout matcher fails as `unsupported`.

Where WebKit differs from Chrome, Retest reports what WebKit does, or refuses by name:

- A failed navigation is told in WebKit's words, such as "Could not connect to the server.", not Chrome's `net::ERR_` names.
- A title keeps the control characters WebKit's `document.title` keeps. For example, the raw title `\x9BBell tab \x1B[2J` keeps ESC, while Chrome reads `\x9BBell tab [2J`. Assert the engine's raw title when checking `toHaveTitle`; the record cleans controls for display.
- After WebKit gives up a move through the history, such as back onto a response with no content, the page keeps its document but WebKit's history stays at the entry it gave up. The next `goto` drops the entries after that one, and a later `goBack` goes to the entry WebKit gave up, not to the page that stayed. After such a move, open the page you want with `goto`.
- `getByRole` with a name is refused for a cell, a column or row header, a grid cell or a tooltip whose name comes from its text. An explicit `aria-label` or `aria-labelledby` remains usable. An unnamed native option lookup is refused; a named lookup is refused when a native option could answer it. Use `getByText()`, `getByTestId()` or a role lookup by position with `nth()`, and `select()` to choose an option.
- `select()` chooses several options of a `<select multiple>` only when the requested set is contiguous and reaches the first or last reachable option, or starts beside the first or last reachable option that the list already holds alone. A set with a gap, or an interior set that requires passing an unrequested option, is refused before any key is sent. An unchanged selection sends no input.
- Console and network diagnostics cover the document and its frames on build 2359, including frames of another site. Workers are named as not covered in the capture status.
- A `getByRole` or `getByLabel` step is refused by name when an open shadow root in its search could hold a match, since the tree Retest reads stops at shadow roots. Test ids, text, placeholders and CSS look through open roots as on Chrome. A locator inside a frame fails as `unsupported`.
- `setInputFiles`, `page.fileChooser()`, `page.download()`, `page.popup()` and a popup's `close()` follow the rules of [Files](#files) and [Dialogs and popups](#dialogs-and-popups). WebKit shows no picker and tells the page nothing of one, so a page never hears `cancel`, and a picker nothing waited for fails its action saying so. WebKit counts no bytes of a download: the bytes that arrived are read from its file, its total is 0, and a download WebKit stops fails in WebKit's own words, such as "The network connection was lost.". A download a link with `target="_blank"` starts in the page it opens is told as the page's own, with no `startedIn`.
- Retest answers no dialog on WebKit, so `page.dialog()` fails `unsupported`. A popup's `beforeunload` dialog holds it, and its `close()` fails by name. A dialog holds every page of its web process, which a page shares with the pages it opens to its own site and by `window.open`: a command to such a page times out, naming the dialog another page shows.

### Firefox

A Firefox target runs Firefox 158.0.1 on macOS on Apple silicon and on Windows x64, over WebDriver BiDi, through Retest's own client. No WebDriver server is involved. Every rule below was checked on macOS and on Windows, except those of uploads, the file picker, downloads and popups, which were checked on macOS alone.

```ts
export default defineConfig({
  apps: { web: { browser: 'firefox', baseUrl: 'http://127.0.0.1:3000', viewport: { width: 1280, height: 720 } } },
})
```

- `executablePath` names the Firefox binary explicitly; its reported version and build are recorded even when they differ from the tested build. Without it, Retest uses an intact pinned cache build, or the system's Firefox only when its version and build match Firefox 158.0.1 build 20261019185856. It looks for that one in `/Applications` on macOS, and in `Mozilla Firefox` under `%ProgramFiles%`, `%ProgramFiles(x86)%` and `%LOCALAPPDATA%` on Windows. A damaged cache or a different system build fails setup by name, without falling back. Retest downloads nothing. On any other platform a Firefox target fails setup by name.
- `doctor` reads the binary's version and build from the app's own files without starting it: "Firefox 158.0.1 build 20261019185856 found; a run starts it".
- The default route starts Firefox as a child process. It is the route the CI checks take on macOS and on Windows, and the only one Windows has. A macOS host app that may not read `~/Library/Application Support/Firefox` cannot start a child Firefox. Set `RETEST_FIREFOX_ROUTE=launch-services` on such a Mac.
- Each launch gets a fresh profile in a temporary folder, which Retest removes when the browser closes. Firefox allows one WebDriver BiDi session per browser, so every test's page opens in a user context of its own, with its own cookies and storage, inside that one session.
- On macOS, Firefox keeps running when the Retest process that started it is killed outright. The launch records the Firefox it started, and the next launch ends a recorded Firefox whose launcher is gone, with its folder, and nothing else.
- `browser.started` names the engine `firefox`, the product `Firefox`, its version and its reported build.
- A Firefox target takes a viewport and pixel ratio. A mobile layout, a touch screen, a user agent, `tap` or a proxy fails by name. A layout matcher fails as `unsupported`.

Where Firefox differs from Chrome, Retest reports what Firefox does, or refuses by name:

- `fill` types its text key by key, and the input guard counts each key. Text holding a code point WebDriver reserves for a named key, U+E000 to U+E05D, is refused before any key is sent. When the page moves the focus away as the fill starts, the failure names `keydown` as the event Retest stopped, where Chrome names `beforeinput`.
- `select()` on a `<select multiple>` that needs keyboard input is refused before any key is sent, also for a single option. The refusal comes as soon as Retest finds the list, without waiting for it to show or stand still. A list of several options is refused before Retest looks for the list at all, even one the list already holds. One option the list already holds alone sends no input and succeeds. Firefox does not expose its native focused option, so Retest cannot verify a move before Space toggles that option. Run a test that changes options of a multiple select on Chrome or WebKit.
- An uppercase letter or a shifted symbol is typed with Shift held, so the page also hears the Shift key go down and up. On macOS, Home follows the system's key bindings and leaves the caret where it was: typing `abcd`, then Home, then X gives `abcdX`. Shift+Home still selects to the start of the field. On Windows, Home moves the caret to the start, as on Chrome.
- One wheel event scrolls a box as far as on Chrome, which Firefox 133 did not.
- A refused connection is `not_actionable` with a message ending `connectionFailure.` and `errorText: 'connectionFailure'`, rather than Chrome's `net::ERR_CONNECTION_REFUSED`. Assert Firefox's own error text. A raw title keeps ESC, for example `\x9BBell tab \x1B[2J`; Chrome reads `\x9BBell tab [2J`. Assert that exact raw title when checking `toHaveTitle`.
- In the shared fixture, a page that starts a fetch and immediately leaves for another document loses the request on Firefox. Await a required request before navigating, and verify delivery at the server.
- `getByRole` confirms Firefox's names against Retest's whitespace normalization. Every lookup carries its own requested names. Loose and pattern names require Firefox to confirm the candidate names; a source it cannot confirm is refused by name. Password fields use their labelling markup, with hidden, nested or generated label content refused. Roles whose membership differs from Chrome, and known differing native markup, are refused by name rather than returning another set silently. These include generic, caption, presentation, rowgroup and gridcell lookups; named cells and figures; failed images; and the differing date, datalist and editable controls. Firefox also counts three things Chrome does not: an option directly in a combobox, a tree item outside a tree and a list item outside a list. A lookup of such a role is refused on a page that holds one. Native tables with a visible caption or header of their own, or an explicit table, grid or treegrid role, permit row, unnamed-cell and header lookups. A visible native table without those cues still refuses table roles because the engines may disagree about layout tables. A cell looked up by name stays refused in this release, although Firefox 158 names a cell from its text. Use `getByText()`, `getByTestId()` or an unnamed cell's position with `nth()`. An `img` lookup is refused when an image that did not load could answer it.
- `frame()` returns one PNG of the page. There is no live frame source.
- Firefox closes every file picker as it opens, so none is ever shown. A picker the test waited for is still given to it, and its input takes the files, but the page has heard the input's `cancel` first, where on Chrome it hears only `input` and `change`. A page that undoes something on `cancel` does so before the files arrive: give such an input its files with `setInputFiles()`, which opens no picker.
- Firefox tells no progress of a download, and nothing of the bytes of one it stopped: such a download fails `path()` with "The browser stopped the download of broken.csv, and says neither why nor how much of it had arrived. Retest saved nothing.", and its `download` event, like an `unfinished` one's, has no `receivedBytes` or `totalBytes`. Firefox names the page a link with a target was in as the page its download began in, so that download has no `startedIn`, where Chrome says `popup`.
- A popup opens in a window of its own, so its opener stays shown. Firefox cannot hold a popup before its first document, so the preload script, the event subscriptions and the viewport are its opener's user context's, made as the test's page opened. A popup has the viewport of the page that opened it from its first document.
- A popup's `close()` runs its `beforeunload` handlers, and a handler that asks holds the popup, as every dialog holds a Firefox page: the close fails `unsupported`, naming the dialog, and Retest closes the popup without asking when the test ends.
- A `getByRole` or `getByLabel` step is refused by name when an open shadow root in its search could hold a match, since Firefox's accessibility locator stops at shadow roots. Test ids, text, placeholders and CSS look through open roots as on Chrome. A locator inside a frame fails as `unsupported`.
- Diagnostics record the network only. On Firefox 158.0.1, as on 133.0.3 before it, the console subscription runs enumerable getters in logged objects, including nested objects, before Retest receives the entry. The tested strings, numbers, plain data object and DOM node ran no getter. Subscription serialization options do not prevent object getters, and filtering received entries for primitive arguments is too late. Retest therefore keeps console `unavailable`; a strict console or runtime-error rule fails as "could not judge". Requests of the page and its frames, of its own site or another, are recorded with their responses, redirects, failures and pending ends, as on Chrome. A request a dedicated worker makes is recorded as its page's, since Firefox names only the browsing context, and only a navigation's request has a resource type, `Document`.

### Native apps

Retest drives iOS simulator apps and native macOS apps through its runner. The reference flow ran on real targets: one test signed in on TaskPhone on iOS Simulator 26.5 with `secret()`, created a task there, changed it in Chrome and saw the change on TaskDesk on macOS. The public swipe, keyboard and alert helpers are built, but they ran only against a stand-in executor, never on a real simulator or desktop. `doctor` still reports native targets as having no driver; that diagnostic has not been connected.

Configure the app bundle and the platform's launch settings:

```ts
const config = defineConfig({
  apps: {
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
      arguments: ['-reset', '-windowFrame', '20,60,700,480'],
      environment: { TASK_MODE: 'test' },
    },
  },
})
```

`appPath` is relative to the config. iOS needs a simulator build, an installed device type and runtime, the pinned Xcode and the pinned executor sources or builds. macOS needs the native executor and Automation Mode already enabled without a prompt, and its window capture needs Screen Recording for the terminal or agent that runs Retest, which `retest doctor` checks. A prompt is a refusal; Retest does not accept it. A native target takes no `baseUrl`, viewport, browser emulation, proxy or saved browser state. An app's targets must share one kind.

On Windows, a run refuses an iOS simulator or macOS target at its setup, before anything starts for it. Its one sentence names the target's key, as in "apps.desk is a macOS app, which Retest runs only on a Mac." The run's other tests go on, and `doctor` shows the same sentence.

`arguments` and `environment` are optional. Retest refuses its own debugging and data-folder switches by name, executor environment names and malformed settings. Argument and environment values are excluded from execution settings: those settings retain their counts and SHA-256 hashes. Variables that supply secrets or host credentials are withheld from native tools and the launched app, including an attempted explicit environment override.

After registering the config's type, a test gets native handles under the app names:

```ts
test('shows the account field', { apps: ['phone', 'desk'] }, async ({ phone, desk }) => {
  await phone.getByTestId('account-field').fill('ada')
  await expect(phone.getByTestId('account-field')).toHaveValue('ada')
  await desk.getByTestId('sign-in-button').click()
})
```

A test may use one macOS app and one iOS app beside web apps, as the reference flow does with the phone, Chrome and the desk. The desktop's executor and each simulator serve one app session at a time, so a test with two macOS apps, or two apps on one simulator device type and runtime, is not run: the run refuses it by name before anything starts for it.

Native locators use accessibility identifiers through `getByTestId`, supported roles through `getByRole`, labels through `getByLabel` and text through `getByText`. These finders can be chained to scope a lookup, with `first`, `last` and `nth` picking a match. CSS, placeholder lookup and web navigation are refused even when a test forges a command. Each action needs exactly one match. iOS takes `tap`; macOS takes `click`. Both expose `fill`, `press` and `scroll`, and `locator(step)` takes a step written as data. An iOS page also has `swipe`, `keyboard.wait()`, `keyboard.dismiss()` and `keyboard.dismissFirstRunCard()`; a macOS page has none of them, as a type error, and the runner refuses them as `unsupported` if a test reaches them anyway. `alert.accept('Allow')` and `alert.dismiss('Not Now')` press the one button with that label on either platform.

The native assertion types expose `toBeVisible`, `toBeHidden`, `toBeEnabled`, `toHaveText`, `toHaveValue`, `toBeSelected` and `toHaveCount`, with `.not`. The parent judges them from its scoped native tree, and a verdict supplied by the test process cannot soften a failure. A property the platform does not expose is unsupported, including selected state on an element without one. Text checks on editable fields are refused; use a value check. The native layer refuses stale references, records input whose outcome is unknown and never resends it.

An iOS test starts a fresh simulator after it acquires all its resources, and shutdown deletes that simulator. A macOS app's data and keychain are kept. `-reset` requests the app's own reset when it offers one; this is recorded as an app request and does not claim OS isolation. Backend state remains external unless the host declares a preparation. A desktop or device lease comes free only after its native session and runtime end; an uncertain shutdown retains the lease. Retest never adopts or ends an app copy it did not launch.

A native secret destination is the exact bundle identifier in `secretOrigins`, such as `dev.retest.fixtures.taskphone`. It is not a web origin. A `fill` with `secret()` types into a native app only once `secretOrigins` names the bundle identifier Retest read from the installed app; the executor's output is redacted a whole line at a time before it is written. Text redaction does not protect image pixels.

`native.started` records the app bundle, build, checksum, OS, executor pin and Xcode beside the session id. `native.ended` keeps unresolved action outcomes. Result files and `inspect --test` retain native sessions and named capture sources. iOS executor-screen capture was exercised through the runner. A macOS app's window capture takes the app's own window by its window number, so another app's window over it is neither in the image nor a reason to refuse it, and it needs Screen Recording for the terminal or agent that runs Retest. Capture writers use the run's clock; older store callers retain the clock inferred from events as a fallback. Events remain at `schemaVersion: 1`; old strict readers refuse the new event types and fields.

Retest finds Chrome and Edge where they install: on macOS in `/Applications` and `~/Applications`, on Linux in the standard paths, and on Windows under `%ProgramFiles%`, `%ProgramFiles(x86)%` and `%LOCALAPPDATA%`. A browser that is not there is a setup failure that lists the paths it tried, before any test that needs it. Only `chrome()` stable and `chromium({ executablePath })` were run. No check has run `edge()` or another Chrome channel.

`headless` defaults to true. `--headed` shows every browser. Nobody has run a browser with a window yet.

Targets on the same executable, with the same headless setting and emulation, share one browser process. Each distinct target launches once, the first time a test needs it, and closes when the run ends. Every test gets a new browser context and page for each of its apps.

### Phones through agent-device

Retest can drive an iOS simulator app, and an Android app, through [agent-device](https://github.com/callstack/agent-device), Callstack's device layer under the MIT licence. Retest keeps its own locators, matchers, rules, events and reports. agent-device performs one action at a time and reads the screen; nothing else.

agent-device is an optional peer of Retest, as the AI SDK packages are. A project that tests only websites installs nothing new. A project that drives a phone through it installs the one release Retest was checked with:

```sh
npm install --save-dev agent-device@0.21.36
```

Another version fails the target's setup by name, before anything starts. `doctor` says whether it is installed, and starts nothing.

```ts
const config = defineConfig({
  apps: {
    phone: { platform: 'ios-simulator', driver: 'agent-device', appPath: './TaskPhone.app', device: 'iPhone 17', runtime: '26.5', arguments: ['-reset'] },
    tasks: { platform: 'android', appPath: './app-debug.apk', package: 'com.example.tasks', serial: 'emulator-5554' },
  },
  secrets: { password: env('TASKS_PASSWORD') },
  secretOrigins: { password: ['dev.retest.fixtures.taskphone'] },
})
```

- `driver: 'agent-device'` opts an iOS simulator target in. Without it, or with `driver: 'webdriveragent'`, the target runs on Retest's WebDriverAgent driver as before.
- An Android target always runs through agent-device. `appPath` is the APK. `package` is the application id it installs, which Retest launches and checks against what agent-device installed. `device`, the name agent-device lists, or `serial`, the adb serial, names the emulator or device: one of the two.
- An iOS target through agent-device takes `arguments`, and no `environment` or `diagnostics`. An Android target takes none of the three yet. Each is refused by name.
- A test's handle is the iOS one, or for Android `NativePage<'android'>`, with `tap()` and no `click()`.

| | iOS simulator through agent-device | Android through agent-device |
| --- | --- | --- |
| Checked | On the iOS 26.5 simulator with Xcode 27.0, against TaskPhone | Not run on an emulator or a device. Unit tests against a stand-in only |
| Finders | `getByTestId` reads the accessibility identifier; `getByRole`, `getByLabel`, `getByText`; chains; `first`, `last`, `nth` | `getByTestId` reads the resource id, whole or after `:id/`, or a content description agent-device reports beside the text; the same others |
| Actions | `tap`, `fill` with secrets, `press` of Enter or one character, `scroll` of the screen along one axis | The same, without secrets |
| Checks | `toBeVisible`, `toBeHidden`, `toBeEnabled`, `toHaveText`, `toHaveValue`, `toHaveCount`, with `.not` | The same |
| Failure screenshot | The simulator's display, through simctl | agent-device's screenshot |

On the simulator, the check pressed Enter. A single character, `getByLabel` and the refusals ran only against a stand-in: TaskPhone's fields carry no accessibility label in agent-device's tree, only a placeholder. An Android label agent-device took from a content description cannot be told from text, so it never counts as a test id, and a lookup that finds only such a label says so.

On Android, a view's text is the text it shows, or its content description when it shows no text. agent-device reports the two as one label. It reports the content description apart only when it differs from the text. A view with neither reads as empty text. So `toHaveText('')` cannot pass on an empty view that has a content description. And `toHaveText(X)` passes on a view with no text whose content description is X. When a text check fails on a label with no content description beside it, its message says the label may be the view's content description. `getByText` finds a view by the same label. On the Android 15 emulator, the benchmark's task app showed this. Its title passed `toHaveText` with its text. Its empty saved task, whose content description is `saved_task`, passed `toHaveText('saved_task')`, and failed `toHaveText('')` with that message. After Save it passed `toHaveText` with the title.

#### Lifecycle

- iOS: as with Retest's own driver, each runtime creates a simulator of its own from the device type and runtime, boots it and installs the app with simctl, so the app's data and keychain start empty. At the end Retest closes agent-device's session, shuts the simulator down and deletes it, and checks that no process naming it is left.
- agent-device builds its XCTest runner with the installed Xcode the first time it drives a simulator, into `~/.agent-device/apple-runner`, and reuses it afterwards. Retest builds nothing for it. XCTest writes its result bundles into the same folder, and agent-device keeps them.
- Android: the emulator or device is not Retest's. Retest boots an emulator that is not running, keeps it up until the run ends, and shuts down only one it booted.
- Before each test Retest removes the app, if the device has it, and installs the APK afresh. On the Android 15 emulator this ran on a device without the app, and on one whose copy held a task saved by an earlier run, which was gone.
- Removing the app clears what an earlier test or run left: the app's data, caches and preferences, its folders on shared storage, OBB included, its keys in the Android keystore, accounts of its own type, permissions granted while it ran, its notification channels and shortcuts, and the enabled state it gave its own components. Each of these was checked on the Android 15 emulator. Files outside the app's own folders, such as in Download, and other apps stay as they are.
- Clearing the app's data with adb's `pm clear` would be faster, but on Android 15 it keeps an account of the app's own type, files in its OBB folder and the enabled state the app gave its own components. So Retest removes the app instead.
- The tests of one Android target on one device share agent-device's daemon and session for the whole run. agent-device starts once, finds the device once and sets up its keyboard once. A test leaves its app open, the next test's removal ends it, and the run's end closes it.
- The APK is read for every test, so a build that changes during a run is the one the next test installs, and that test's `native.started` names its checksum.
- A runtime that lost agent-device, or one whose call went unanswered, serves no later test. The next test starts agent-device again and finds the device afresh.
- agent-device's daemon runs inside Retest's process, in a state folder of the runtime's own, with the environment Retest's tools get, so it never sees a secret's variable. The folder is deleted at the end, and a later run deletes one that a killed run left.

#### How an action goes

- Retest reads agent-device's snapshot and finds exactly one element by its own rules. It waits until the element is visible, enabled, not marked covered by agent-device, not under the software keyboard, and holds still across two looks at least 100 ms apart. Then it sends one action to that element by the ref agent-device gave it, pinned to that snapshot. If the screen moved on in between, agent-device refuses the ref and sends nothing, and Retest looks again within the action's time.
- Retest itself checks only for the software keyboard over the element. Its tree says where each element is, but not which of two overlapping elements is drawn on top. So for `tap`, `fill` and `press` on an element, any other cover is agent-device's reading. agent-device can miss a cover, such as a bar an app draws over its own button. The tap then counts as sent, and only a later check fails.
- An action agent-device did not prove unsent is never sent again. A timeout, a failure without that proof, or agent-device's runtime going away while an action was out is an unknown outcome, and `native.ended` keeps it.
- A scroll that agent-device saw move nothing, its `scroll_no_progress`, counts as sent: the gesture went and the content was at its end.
- A `fill` is one fill, then a read-back: a plain field must hold the text, and a secure field one masking character for each character typed.

#### Secrets

- A secret is typed only into the app whose bundle id, or Android package, `secretOrigins` names, and only when agent-device's snapshot says the screen belongs to that app.
- The value goes from Retest to agent-device's daemon inside the same process, and on to its runner on the simulator over a local connection. It is never in a process argument. Retest marks the fill so agent-device keeps the text out of its own answers, logs and recordings.
- On Android agent-device types text through adb, where the text is an argument of a process on the machine that runs Retest and on the device. So Retest refuses a secret on Android and types nothing.
- XCTest can write typed text into its own logs and result bundles. Use test-only credentials. In the check that ran, the password was in no file of the run, and in no file agent-device's runner wrote while it ran.

`native.started` names agent-device as `executor: { name: 'agent-device', version: '0.21.36', package: 'agent-device' }`, with the Xcode on iOS. For Android it names `android: { name, serial, kind, model }` and no Xcode. These are additive version 1 fields.

Not built yet through agent-device: `swipe`, the keyboard helpers, alerts, scrolling one element, recording, the app's output and network diagnostics, a launch environment, Android launch arguments, real iPhones, device clouds, and Windows.

### Electron apps

`electron({ executablePath, appPath, args?, userDataDir? })` is a desktop app built on Electron. Retest drives it with its Chromium driver, over the app's own debugging pipe.

```ts
import { defineConfig, electron } from '@rehearsal-labs/retest'

export default defineConfig({
  apps: {
    desktop: electron({ executablePath: 'electron/dist/Electron.app/Contents/MacOS/Electron', appPath: 'desktop' }),
  },
})
```

- `executablePath` is the Electron binary. On macOS it is the file inside `Electron.app/Contents/MacOS`, and on Windows it is `electron.exe`. `appPath` is the app's folder, which holds its `package.json`, or its entry file. Both are relative to the config's folder.
- `args` reach the app after its path. Retest sets the debugging pipe and the data folder itself, so an argument that starts with `--remote-debugging-` or names `--user-data-dir` is refused. A secret never goes in `args`: give it through `secrets`. Each attempt's record keeps the arguments as their count and the SHA-256 of their list, never their text, so a change to them changes the configuration fingerprint. A short secret could still be guessed from that hash.
- An Electron app has no address. It takes no `baseUrl`, and no `headless`, `emulate`, `viewport` or `proxy`. An app's targets are all Electron apps or none. It may carry `start`, for a server the app talks to.
- No two Electron targets may name the same `userDataDir`. The config is refused, naming both, since each target's launches would wait on the other's.

How a test runs:

- Each test launches the app afresh, in a process group of its own, or a Job Object of its own on Windows, and quits it when the test ends. Retest closes the app's debugging pipe, which Electron quits on, waits up to one second for the app's processes to end, and kills any that are left.
- The first window the app opens is the test's page. What Retest's own checks ran there: `getByTestId`, `getByRole`, `getByLabel` and `getByText` with `first()` and `nth()`; `fill`, `click`, `press` and `check`; `toHaveText`, `toHaveCount`, `toBeChecked`, `.not.toBeChecked()`, `toBeVisible`, `toHaveTitle` and `toHaveURL`; `page.url()`, `reload()`, `goBack()` and `goForward()`. The rest of the page API goes to the window as it goes to a Chrome page, and was not run on Electron.
- A window the app opens later is a page of the test only once `page.popup()` gives it, as [Windows the app opens](#windows-the-app-opens) says.
- Without `userDataDir`, each launch gets a new data folder in the temporary folder, as a browser's profile does. Retest removes it, with whatever the app stored in it, after confirming the app's processes have ended. A folder left by a run that was killed outright is retained: a later run cannot prove it is still disposable.
- With `userDataDir`, every launch uses that folder, so the app keeps its data from one test to the next. Retest leaves the folder as the app left it, and each attempt's record says the app's storage was reused, not fresh. Launches of the target take turns on the folder, each starting once every process of the one before it has gone.
- Fresh means a new Chromium data folder and nothing more. What the app keeps elsewhere carries over from one launch to the next. This includes the user defaults of the binary's bundle (`com.github.Electron`, shared by every unpacked app run on Electron's own binary), the binary's cache under the user cache folder, `~/Library/Logs/<app name>` when the app writes logs there, and any file the app writes outside its data folder.
- The app never sees the environment variables that judges' credentials come from. It never sees `ELECTRON_RUN_AS_NODE`, which would make the binary run as plain Node. Nor does it see Electron's logging variables, such as `ELECTRON_ENABLE_LOGGING`, which would print its windows' console lines into its output.
- The app's output goes to its browser log. A run that passes its redactor to the launch writes each line redacted, so a secret the app prints shows as its placeholder.
- On macOS the app gets Chromium's fake keychain, so its safe storage stays out of your login keychain.
- The app's windows open on your screen. Electron has no headless mode.
- Retest keeps the first window's page focused as far as its own scripts can tell, as it does every Chrome page. A window behind another one, or covered by one, gets no frames from Chromium otherwise, and every action there waits on frames.

What Retest refuses, by name:

- `page.goto()` on an Electron app is a type error: "An Electron app has no address. Its page is the first window the app opens." If it runs anyway, it fails as `unsupported`.
- A window after the first that no `page.popup()` gave the test. Each launch writes `electron/<app and target>/<launch>/windows.json` in the run folder. It lists every window in the order Retest learned of it, with when it opened and closed, whether a test could reach it, `opener`, the number of the window whose document opened it, and `page`, the name of the page `page.popup()` made of it. A window the app's main process made names no opener. A window already open when Retest began to watch is marked `existing`, and its opening time is when Retest learned of it. The browser log notes each new window, where it came from, and the page it became. When the app closes its first window, the next command to that page fails with `session_lost`, and the message says only a window `page.popup()` gave the test is still within its reach.
- The main process, native menus and native dialogs: a test reaches only what the windows it was given show.
- A locator inside a frame of a window fails as `unsupported`: no test has looked inside a frame of an Electron window yet.
- Sign-in state: a test cannot restore one into an Electron app, and a `test.setup` on one runs its body, then fails as `unsupported` when Retest cannot save its state. Use `userDataDir` to keep the app's data.
- In an Electron window a secret is typed only on an http or https origin that `secretOrigins` lists for it. The base URLs of the test's other apps do not count there. A window on a `file://` address has no such origin, so the fill is refused. A window the app serves from `http://127.0.0.1:<port>` takes the secret once `secretOrigins` names that origin.

On Electron, a page's origin is whatever the app says it is: an app can show its own page under any address, as Retest's fixture shows its page under its service's. Naming an origin in `secretOrigins` therefore means trusting the app with the secret. A web app's `baseUrl` never lets a secret into an Electron window, even when the window shows that origin.

The app opens its first window as it starts, and Electron answers on its pipe only once the app is ready, so the window's page has usually loaded before Retest reaches it. Retest reads the page's address from the window itself, so `page.url()`, `toHaveURL` and the secret rule know it from the start. When Retest reaches the window before its first document has arrived, a secret fill waits for that document within the fill's time. Retest's own scripts start in that page after the app's scripts have run. If Retest cannot start its change observer there, `windows.json` and the browser log note it, and checks in that page wait out their timers instead of waking on a change.

Console and network diagnostics come from the first window, and they are always `partial` there, with the reason: "the app's window was already showing its page when capture began, so what the page logged or loaded before then was not captured". Today, a diagnostics policy with `requireComplete` fails every Electron test for that reason: Retest cannot reach the window before the app's own page has run, so the start of every capture is missing. Each capture also says it does not cover the app's main process or its other windows, and why. An app's requests made from its main process are not captured.

`browser.started` comes for each launch. Its `product` is `Electron`, and its `version` is the Electron release. Retest reads the release from the binary's files: the Electron framework's bundle on macOS, or the `version` file beside Electron's own build. When the files name none, as a packaged app's may not, it reads the release from the user agent the app reports. `target.electron` holds that release and the Chromium it embeds, as the app reported it. Launches after the first carry `instance`. The human report prints `started desktop=electron  Electron 44.5.1 · Chromium 152.0.7977.130` and marks the target `(Electron)` on every test line and failure card.

`doctor` checks that the binary is a file it may run and that the app is there. It names the Electron release when the binary's files state one, and says so when they do not. It does not start the app.

An Electron app can be one of several apps in a test, as a browser can. Retest's own check names two apps, an Electron target and a Chrome target, in one test. The test creates a task in the Electron window and reads its id from the window's address. It then opens that task by its id on the web, marks it done there, and waits until the Electron window shows it done. When the service never passes changes on to the web, the same test fails at the web's check, which names the task's id, and nothing after that check runs.

Downloads in the first window follow the rules [Files](#files) gives for a Chrome page, with what the app's main process changes:

- From the launch on, Electron refuses every download of the app's default session, so none goes the app's own way into your Downloads folder. Once the window is a test's page, each download is saved in the session's folder of the run, as on Chrome. When the run gives the window no folder, Electron keeps refusing them.
- A download the window or a frame inside it begins is the window's own, and so is one the main process starts for the window with `webContents.downloadURL()`. One begun in a window the first window opened, as a link with `target="_blank"` opens, is given to `page.download()` and recorded as begun in a `popup`, as on Chrome. One any other window begins is saved and recorded, and never given to `page.download()`. No test has run a download from a second window yet.
- The app's `will-download` handler still runs, but Retest decides where each download goes. A path the handler gives with `item.setSavePath()`, and a save dialog it asks for with `item.setSaveDialogOptions()`, do not take effect: the run folder keeps the file, no dialog shows, and the app's `DownloadItem` still reports the path the app gave, though no file is there. What the app then does with a file at its own path is not what it does without Retest.
- A handler that cancels a download, with `item.cancel()` or `event.preventDefault()`, reaches Retest only as a download that stopped with no reason. `path()` and `saveAs()` fail `not_actionable`, and say that the app's main process can cancel a download and that Retest cannot see whether it did.
- A handler that pauses a download, with `item.pause()`, reaches Retest only as a download that does not finish. `path()` and `saveAs()` fail `timeout`, and say that the app can pause one. The download is recorded as `unfinished`.
- A download the main process starts with `session.downloadURL()` belongs to no window. Chromium tells Retest nothing of it, and still saves it in the run's folder. `page.download()` waits out its time, and its failure says such a download is told of to nobody. Once the app has quit, Retest removes the file, since no record names it and nothing read it for secrets, and the launch's `windows.json` says so in `notes`.
- Once the app has quit, Retest also removes anything else Chromium left in the folder under a download's id, such as the part of a download that never finished.
- A first window in a session of its own, as a `partition` in its `webPreferences` makes, has its downloads refused by name: `page.download()` fails `unsupported`. Electron takes a download behavior for its default session only, so Retest neither saves nor refuses that window's downloads. They go the app's own way, which can be a save dialog that waits for a person, or a file in your Downloads folder. The launch's `windows.json` notes it. An Electron build that does not let Retest set where its downloads go is treated the same way; Electron 44.5.1 lets it.
- A save dialog the app opens itself, with `dialog.showSaveDialog()`, is a native dialog, which no test reaches.

Downloads were run on Electron 44.5.1 on macOS arm64, and not yet on Windows.

Checked with Electron 44.5.1 from the official release, on macOS arm64 and on Windows x64. Linux and packaged apps were not run.

#### Windows the app opens

```ts
// A window the first window's document opens, by window.open or a link with a target.
const notes = await page.popup(() => page.getByRole('button', { name: 'Open notes' }).click())
await notes.getByLabel('Note').fill('Ship on Friday')
await notes.close()

// A BrowserWindow the app's main process makes when the window asks it to.
const settings = await page.popup(() => page.getByRole('button', { name: 'Open settings' }).click())
await settings.getByLabel('Dark mode').check()
await expect(page.getByTestId('theme')).toHaveText('Theme: dark')
```

`page.popup(action, { timeout? })` gives the window the action makes the app open as a page of its own, by the rules [Dialogs and popups](#dialogs-and-popups) gives a Chrome popup: its finders, actions, matchers, failure screenshot and dialogs are its own, it is named after the page that waited for it, as `desktop/popup-1`, `popup.close()` closes it, and Retest closes it when the test ends, before the app quits. It keeps an Electron window's rules: `goto`, `route`, a locator inside a frame and a saved state are refused by name, and a secret is typed only on an origin `secretOrigins` lists for it. A popup window's own popups work the same way.

An app opens a window in one of two ways, and Electron 44.5.1 tells them apart over its debugging pipe:

- A window's document opens it, by `window.open` or a link with a target, `noopener` included. Electron names the window that opened it, so it goes to that window's wait, as a Chrome popup goes to its page. One that a window opens while nothing waits is kept, as on Chrome, and is never given to a later wait.
- The app's main process makes a `BrowserWindow`, as it does when a window asks for one over IPC. Electron names no window that opened it, and nothing on the pipe ties it to the action, so Retest goes by when it opened. It gives the window to the wait when it opens after the wait began and after an action of the test, or an answer to a dialog, went to one of the app's windows. One that opens before then, or while nothing waits, is let run and let go, and `windows.json` marks it unreachable. So a window the main process makes on a timer, or late for an earlier action, is never given to a wait whose action had not yet gone to the app. Once the action has gone, Retest cannot tell such a window from the action's own, since it cannot see the main process: the first window that opens is the one given. A `WebContentsView` the main process adds to a window looks the same over the pipe as a new window, so Retest cannot tell the two apart either.

On Retest's own Chromium driver, one window of an app waits at a time: a second `page.popup()` while another window of the same app waits fails `usage`, since a window the main process makes could answer either wait. On the Playwright driver several waits may be armed at once, on one window or on several (C-089): each takes its own window, in the order the windows open, the oldest wait first, by the rules above.

A window `window.open` opens on its opener's origin keeps the window of the empty document it began with. When the app's preload ran in that empty document, Retest's scripts ran there too, and Electron stops their listeners hearing the next document's input until they are woken. Retest wakes them, and starts its change observer, as the window's first document commits.

Popup windows are not recorded, and their console and network are not captured: their diagnostics are `unavailable`, "popups are not captured", as a Chrome popup's are. Popup windows were run with Electron 44.5.1 on macOS arm64 only.

### Proxy

`proxy: { server, bypass? }` on a target sends the requests of its pages through a proxy:

```ts
web: chromium({ baseUrl, proxy: { server: 'http://127.0.0.1:8080', bypass: ['<-loopback>'] } }),
```

- `server` is an `http`, `https`, `socks4` or `socks5` address with a host. Retest keeps its scheme, host and port. Only an `http` proxy was run.
- `bypass` holds Chrome's bypass rules, such as `localhost`, `*.internal` or `<-loopback>`. An entry may not be empty or hold `;`.
- On Retest's own Chromium driver, Chrome sends loopback addresses, such as `127.0.0.1` and `localhost`, around a proxy unless `bypass` holds `<-loopback>`. Retest does what Chrome does there. To test an app on your own machine through a proxy, add `<-loopback>`.
- On the Playwright driver, loopback addresses go through the proxy unless `bypass` names a loopback host, as Playwright does (C-080), on Chromium, Firefox and WebKit. `<-loopback>` changes nothing there, so a config that holds it works on both drivers.
- The proxy belongs to each test's browser context, so every request of the page goes through it: the page, its fetches, its service worker's requests and a frame from another site. An `https` address goes through a `CONNECT` tunnel.
- The browser's own requests go through it too, such as a `CONNECT` to a search engine. The proxy sees requests your test did not make.
- Targets that differ only by their proxy share one browser.

Retest does not sign in to a proxy (C-081). It refuses a `server` with a user name or password in it, and Playwright's `username` and `password` beside `server`, each by name, and says why: "apps.web.proxy.password is refused: Retest does not sign in to a proxy, so every request through a proxy that asks for a sign-in fails. Give a proxy that needs no sign-in. Raw Playwright access has a proxy's sign-in: give the test { raw: true } and call page.raw()." No message quotes either value. A host that needs credentials runs a proxy of its own, on loopback, that adds them.

When the proxy fails, the page cannot open, and the test ends in an error with `setup_failed` that names the proxy: "Could not open http://127.0.0.1:4173/ through the proxy http://127.0.0.1:9999: net::ERR_PROXY_CONNECTION_FAILED. The proxy failed, not the app." Retest reads five of Chrome's errors this way: `ERR_PROXY_CONNECTION_FAILED`, `ERR_TUNNEL_CONNECTION_FAILED`, `ERR_PROXY_AUTH_UNSUPPORTED`, `ERR_PROXY_CERTIFICATE_INVALID` and `ERR_NO_SUPPORTED_PROXIES`. Real Chrome gave the first two in Retest's checks: a proxy that refused the connection, and a tunnel the proxy could not open.

A proxy that asks for credentials, with a 407, gets no answer. Chrome then gives `net::ERR_INVALID_AUTH_CREDENTIALS`, the same error it gives when a site's own page asks for a password and gets none. Retest cannot tell the two apart, so the test fails as for a page that would not open: `not_actionable` "Could not open http://127.0.0.1:4173/: net::ERR_INVALID_AUTH_CREDENTIALS."

Retest never tells Chrome to ignore certificate errors. A proxy that shows its own certificate for the sites it carries fails as Chrome fails it.

`browser.started` records each target's `proxy`, its server and bypass rules. The human report prints them where the browser started, as in `started web=chrome  Chrome 154.0.8037.92 · proxy http://127.0.0.1:8080 · bypass <-loopback>`. No report shows a user name or password.

### Apps and runs

Each app a test declares gets its own browser context and page, so two apps start with separate cookies and storage. Two apps are how a test plays two people, such as an owner and a member. Each app takes one command at a time, and two apps may act at once.

How many times a test runs depends on the targets of its apps:

- Each app has one target: once.
- One app has several targets: once per target.
- Two or more apps have several targets each: once for each entry in `runs` that names all of them. With no such entry, the test's file fails collection.

Each run of a test is a variant, such as `desktop=chromium`. Its key is its `app=target` pairs, sorted and joined with commas. A result is unique by its test id and its variant key.

`--base-url url` replaces the default app's base URL, and `--base-url app=url` a named app's. That is how CI points the tests at a preview deployment. `--browser` is milestone 1's mode, and is a usage error beside a config. It takes `chromium`, `firefox` or `webkit`, which runs a target of that engine as a config's would, or the path of a Chromium or Chrome, which runs that program. Write a program named `chromium` in the folder as `./chromium`.

### Emulation

`emulate` makes a desktop browser pretend to be a device. It is never the device itself.

- A name from the built-in table: `'Pixel 9'`, `'Galaxy S24'`, `'iPhone 17'` or `'iPad Pro 11'`. Each gives a viewport, a pixel ratio, `isMobile`, a touch screen and a user agent. An Android device's user agent names the running browser's own major version. The sizes come from published specifications and were not measured on the devices.
- An object: `{ viewport: { width, height }, deviceScaleFactor, touch, isMobile?, userAgent? }`. `isMobile` defaults to false. Without `userAgent`, the browser keeps its own.

On the Playwright driver, `emulate` takes the name of any of Playwright's devices, such as `'Pixel 7'` or `'iPhone 15 landscape'`, with Playwright's viewport, pixel ratio, touch screen, mobile layout, user agent and the screen size `window.screen` reads. The four names of Retest's own table are Playwright's devices there too, so three of them change size, as a person who knows Playwright expects:

| Name | Retest's own drivers | Playwright driver |
| --- | --- | --- |
| `'Pixel 9'` | 412 by 923 at 2.625 | 360 by 732 at 3, screen 360 by 808 |
| `'Galaxy S24'` | 360 by 780 at 3 | 360 by 780 at 3 |
| `'iPhone 17'` | 402 by 874 at 3 | 402 by 681 at 3, screen 402 by 874 |
| `'iPad Pro 11'` | 834 by 1210 at 2 | 834 by 1194 at 2 |

The user agents are Playwright's too, written for the browser each device ships with. A name Playwright does not know is refused before anything runs, with the nearest name Playwright has. Retest's own drivers know only the four names of their table, and refuse any other before anything runs.

A target with neither `viewport` nor `emulate` keeps the browser's own window on Retest's own drivers, such as 780 by 437 on Linux. On the Playwright driver it gets Playwright's default, 1280 by 720, on every engine, shown or not. A screenshot baseline taken without a viewport therefore changes once.

`page.setViewportSize({ width, height })` changes the viewport of the open page, as Playwright's does, and is recorded as a step. Only the width and height change: a pixel ratio, a touch screen or a phone's layout stays as the page opened with, and a test that asks for one is refused, since only a new page takes it. Retest's own drivers refuse it by name and send nothing.

`viewport: { width, height }` on a target sizes its pages and nothing else, as in `chromium({ viewport: { width: 1280, height: 720 } })`. It is the same as `emulate: { viewport: { width, height }, deviceScaleFactor: 1, touch: false }`: no touch screen, a pixel ratio of 1, and the browser's own user agent. A target takes `viewport` or `emulate`, not both; a config with both is refused before anything runs. A native app takes neither.

An emulated target is marked "emulated" in every event, result and report, a target with a viewport included. A named device sends no user-agent client hints, so the page sees only the device's user agent.

On a touch screen, `click()` is sent as a tap and recorded as a tap.

### Browser context settings

On the Playwright driver (`RETEST_DRIVER=playwright`), a browser target takes the settings of Playwright's browser contexts by their Playwright names. Each test's page gets a new context with them:

```ts
web: chrome({
  baseUrl,
  locale: 'de-DE',
  timezoneId: 'Europe/Berlin',
  geolocation: { latitude: 52.52, longitude: 13.4 },
  permissions: ['geolocation'],
  colorScheme: 'dark',
  httpCredentials: { username: 'staging', password: { secret: 'stagingPassword' } },
}),
```

- `locale` is a language tag, which `navigator.language`, `Intl` and the `Accept-Language` header use.
- `timezoneId` is a time zone such as `Europe/Berlin`.
- `geolocation: { latitude, longitude, accuracy? }` is the place the page reads. The page reads it only with the `geolocation` permission. On Firefox the page gets the place without asking, and `navigator.permissions`, asked before the page reads its place, still answers `prompt` for it.
- `permissions` lists what the page is allowed, such as `geolocation` or `notifications`. A name the engine does not know fails the test's setup and names it.
- `colorScheme` is `light`, `dark` or `no-preference`; `reducedMotion` is `reduce` or `no-preference`; `forcedColors` is `active` or `none`.
- `screen: { width, height }` is the size `window.screen` reads.
- `offline: true` starts the page with no network.
- `serviceWorkers: 'block'` keeps service workers from registering. As Playwright does it, the page's registration answers with nothing, and Playwright writes a warning to the page's console, which the console record keeps.
- `httpCredentials: { username, password, origin? }` answers a site that asks for a user name and password. `password` is always a secret, by its name in `secrets`, and `username` is text or a secret. The test's process never sees either value. They go to one origin and no other: `origin`, or the app's base URL's origin when it is left out. A secret goes there only when it may be typed there, so the origin is one of the test's apps' base URLs or one `secretOrigins` lists for the secret; any other fails the test's setup and says which origins it may go to.

Retest's own drivers refuse each of these settings by name: the test's setup fails before anything starts, and the message says to run on the Playwright driver.

Some of Playwright's options are refused by name in every config, with the reason:

- `recordHar`, `recordVideo`, `tracesDir`, `tracing` and `trace`: each writes what a test typed, a secret among it, into a file Retest does not redact (R1). Retest keeps its own record of every step and request, and records video itself with `recording`.
- `ignoreHTTPSErrors`: Retest never ignores certificate errors (R1).
- `extraHTTPHeaders`: Playwright sends them to every site a page asks, and a secret may go only to the sites the config lets it go to (R1). Not built yet.
- `clientCertificates`: Playwright answers with a client certificate through a proxy of its own that makes the browser accept every site's certificate, and Retest never ignores certificate errors (R1). Not built yet.

### Starting the app server

An app with `start: { command, ready, cwd?, timeoutMs? }` gets its server started when a test first needs it:

1. Retest asks `ready` with an HTTP GET. Any HTTP answer counts, whatever its status.
2. If the port at `ready` takes the connection, a server is already there, however slowly it answers. Retest uses that server and never stops it. It waits for the server's answer within `timeoutMs`, or the setup budget. A server that never answers is a setup failure that says Retest found it there and started nothing.
3. If the connection is refused, or neither opens nor is refused within a second, Retest runs `command` in a shell, as a process group of its own, with its output in `logs/app-<name>.log`. The shell is `sh` on macOS and Linux and `cmd.exe` on Windows, where the server gets a console of its own with no window. It waits for `ready` within `timeoutMs`, or the setup budget.
4. When the run ends, it sends the group SIGTERM, then SIGKILL after one second. On Windows it presses Ctrl+C on the server's console, then ends everything the server started one second later.

On Windows, a server that handles Ctrl+C stops cleanly, and any other is ended a second later. A Node server hears Ctrl+C as SIGINT, not SIGTERM. A Retest started with Ctrl+C turned off, as an SSH session or a service starts it, passes that on to its servers, and they do not hear the Ctrl+C.

A server that exits early, or never answers, is a setup failure for every test that needs it: they do not run. The server's output is in its log, and the failure says where. If Retest itself is killed with SIGKILL on macOS or Linux, nothing is left to stop a server it started. On Windows a server ends with Retest, however Retest ends.

### Locks

Tests in different files run at the same time, so two that share something outside the page, such as one inbox, one staging account or one counter on a server, can disturb each other. A lock keeps them apart:

```ts
// retest.config.ts
locks: ['inbox'],

// a test file
test('reads the code from the inbox', { locks: ['inbox'] }, async ({ page }) => {})
```

- Two tests that hold a common lock never run at the same time, across workers and browsers. Tests that hold different locks, or none, run beside them as before.
- A test takes all of its locks at once, or waits and takes none, so two tests cannot each hold what the other waits for. `test.describe` passes its `locks` down, and a test's own add to them.
- When a lock frees, the waiting tests are served in the run's order, the one planned first going first. A test that waits for two locks keeps both from every test planned after it, so it is never overtaken for ever.
- A test waits for its locks before anything is launched for it and before its budget starts. The wait counts against none of its budgets, and its `durationMs` leaves it out.
- `lock.acquired` records, before `test.started`, the locks an attempt holds, how long it waited for them in `waitedMs`, and in `heldBy` the tests that held one of them when it asked. The human report adds `holds lock inbox, after waiting 2.1s` under the test, then `held by` and those tests when it had to wait. `inspect --test` shows the first line in the timeline.
- A lock name must be in the config's `locks`. Any other, or any lock when the config lists none, fails its file with a usage error that names the declared ones. Without a config, as with `--browser`, any name holds.
- A lock belongs to one run and lasts one run. Two runs at once, even two in one process, do not see each other's locks, so a named lock never keeps two runs apart. The Mac's desktop, a simulator and an Electron data folder are different: one table holds them for every run in the process (see Resources and leases).

The example's count of every save holds the lock `saves`, as does every test that saves; [examples/tasks](../examples/tasks) shows it. Tests that read one [inbox](#inboxes) hold a lock the same way: Retest takes none for them on its own.

### Resources and leases

A test holds everything it needs before it acts on any app. Retest works out what that is from the test's apps and locks:

- each lock the test holds
- the Mac's interactive desktop, for a macOS app
- its simulator, for an iOS app
- the data folder, for an Electron app whose target names `userDataDir`
- one session for each app, when the host gave `sessions`

A browser target needs nothing of its own. Each test gets a new browser context, so tests on one browser run side by side. An Electron app without `userDataDir` gets a new folder for each launch, so it needs nothing either. Two apps on one data folder take it once. A test with two apps on the desktop, or on one simulator device type and runtime, is not run at all: the run refuses it by name before it acquires anything, since one app session runs on each.

A data folder is held under its real path: a link and the folder it points to are one folder, and on a volume that ignores case, so are `.data/Desk` and `.data/desk`. Retest reads a volume's case rule by writing a small file in a temporary folder beside the data folder, looking for it with its name's case turned over, and removing it. When it cannot write or read that file, the test does not run, with `setup_failed`, rather than guess.

How a test gets them:

- Every test acquires in one order, in three steps. Its locks come first, from the run's own table: a named lock keeps the tests of one run apart, never two runs. The desktop, simulators and data folders come next, from one table that every run in the process shares, since a Mac has one desktop and a folder is one folder whichever run names it. Sessions come last, from the host's budget. Within a step everything is taken at once or not at all, and within a kind it goes by name.
- A test holds each step while it waits for the next, and never waits for anything earlier in the order than what it holds. So no two tests can each hold what the other waits for.
- Nothing starts for a test until it holds all of it. No browser context opens, no Electron app launches and no host preparation runs before then. The run does not start any Electron app early, so with one session and four workers, one Electron app runs at a time.
- A test waits for a lock for as long as the test holding it runs, as before; that test is bound by its own budgets.
- A test waits for the desktop, a simulator or a data folder for as long as the test holding it is inside its lease. Once that lease has expired, it waits at most the setup budget more.
- Sessions wait at most `waitMs` from the moment the test asks, as before.
- A test that does not get everything it needs does not run. It ends with `setup_failed`, the failure names what it waited for and who held it, and it gives back whatever it held. Only tests of the same run are named. Another run's holders are counted, never named: `heldElsewhere` for the desktop, simulators and data folders, and `heldByOthers`, the sessions every other run holds, whatever its owner.
- Waits count against none of the test's budgets. Its `durationMs` leaves them out.

How a test gives them back:

- In the reverse order, however the test ended. That includes a launch that failed, a host preparation that failed, a browser lost while the pages opened and a stopped run.
- Sessions come back once the test's browser contexts close, as before.
- A data folder comes back once every Electron app the run launched on it has gone, including a launch the run gave up waiting for, whose app may still come up. A desktop or a simulator comes back once whatever made its app ready says its native session has ended. The runner supplies that signal from native shutdown. A free signal that fails says nothing, so the part stays held.
- What a test holds while it runs is its lease. Once the test lets go, a desktop, simulator or data folder has the cleanup budget to come free. One that does not expires the lease and stays held until it is free, so no other test gets it while it may still be in use. The locks after it in the order come back.
- An Electron app launched for a test is quit before the test's result is written: by closing its page, or, when its page never opened, by the runner. An app that is not gone within the cleanup budget is a `cleanup_failed` beside the test's outcome. A test that passed then ends `error`, and a test that already failed keeps its failure.
- A stopped run withdraws every test still waiting, and none of them runs. When the run ends, it waits up to the cleanup budget for what is still coming free. A desktop, simulator or data folder whose app is still there then stays held, past the run's end, and its lease is recorded as expired, so no later run in the process is handed it.

What the run folder records:

- `lock.acquired` comes when the locks are granted, with the same fields as before.
- `resource.acquired` comes when the desktop, simulators and data folders are granted. It lists them in `resources`, with `waitedMs`, the tests of this run that held one in `heldBy`, and in `heldElsewhere` how many another run held.
- `session.reserved` comes when the sessions are granted, with the same fields as before.
- `lease.taken` comes once the test holds everything, before `test.started`. Its `lease` lists what it covers in the acquisition order, when it was taken in `takenAt`, and `releaseWithinMs`, the cleanup budget.
- `lease.expired` names what did not come free in time in `held`, and in `released` what had really come back by then; sessions whose browser contexts could not close are not among them. It comes after the test's `test.finished`, or as the run ends.
- Each session in an attempt's execution record names its `resource`: `browser-context`, `app-launch`, `data-folder`, `desktop` or `device`.
- The human report prints `holds the data folder /work/.data/desk of desk=electron, after waiting 1.2s` under the test. When a test waited for a lock or a resource, a line under it now says who held it: `held by tests/a.retest.ts > a holds the folder`, or `held by another run in this process`. The failure card of a test that did not get what it needed lists `Waited for`, `Held by`, `Other runs held` or `Others held`, and what it `Gave back`.
- A reader built before this release refuses a run folder in which any test held a lock, a resource or sessions. `lease.taken`, `resource.acquired` and `lease.expired` are event types it does not know. Every attempt's execution record also carries `resource` now, so it refuses every run folder with an attempt in it.

Limits:

- Locks last one run, as before, and never keep two runs apart. The desktop, simulators and data folders last as long as the process. Two processes on one Mac do not see each other's leases; the desktop's lock, and the lock on a native app's declared network file, are held across processes.
- Native runtimes start only after the test has acquired its complete lease. The native sign-in flows remain blocked as described above.
- Commands to one app go one at a time. The test file's process refuses a second while one runs, with `concurrent_commands`, and the parent refuses one that reaches it anyway, as the parent's own failure.

## Write a test

A test file ends in `.retest.ts`:

```ts
import { expect, test } from '@rehearsal-labs/retest'

test('saves a task', { tags: ['smoke'] }, async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill('Release checklist')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})
```

`test(name, options?, fn)` takes these options:

- `apps`: the apps the test uses. Its function then receives one page per app, by name, instead of `page`.
- `tags`: tags that `--tag` selects it by.
- `state`: a saved sign-in state to start from. With several apps, give one per app: `state: { web: 'signed-in' }`.
- `locks`: the shared state it holds while it runs, described under [Locks](#locks).
- `timeout`: its own budget in milliseconds.

Names are unique in a file. [examples/tasks/tests](../examples/tasks/tests) uses every part of the API.

### Structure

- `test.describe(name, options?, fn)` groups tests. Its name joins their ids, as in `tests/tasks.retest.ts > tasks > saves a task`. Its `apps`, `tags` and `state` pass down to every test inside. Its function receives `test`, which knows the block's apps. Blocks nest. Two blocks with one name under the same parent fail collection.
- `test.beforeEach(fn)` and `test.afterEach(fn)` run around each test in their file or block.
  - `beforeEach` hooks run outermost first, and `afterEach` hooks innermost first. Within a block, hooks run in the order they were declared.
  - A `beforeEach` that fails skips the rest of the `beforeEach` hooks and the test body.
  - Every `afterEach` runs, even after a failure. A hook's failure sits beside the test's first failure, in `failure.details.also`, and never replaces it.
  - Each hook is reported as a step marked `beforeEach` or `afterEach`.
- `test.for(rows)(name, options?, fn)` declares one test per row. Each `$key` in the name takes the row's `key`. The function gets the row after the context. Two rows that make the same name fail collection.
- `test.step(name, fn)` runs part of a test as a reported step and returns what `fn` returns.
- `test.skip(name, options?, fn)` declares a test that does not run, and `test.describe.skip` a block whose tests do not. Each is reported as `skipped`, its own status and never a pass: no `test.started`, no pages, no setup run for it, and `skipped` in `counts`. `test.finished` records it. A skipped test inside a block marked only is still skipped. A check a host requires of a skipped test, a host check or an AI check, is not made, and test code cannot waive it, so the run cannot pass; see [Host checks](#host-checks).
- `test.only(name, options?, fn)` and `test.describe.only` single out tests: a run keeps only those, in every file it loads, and leaves the rest out. Inside a block marked only, every test runs unless a test or block within it is marked only too. Setups the kept tests need still run. [Choosing tests](#choosing-tests) says what a run with `only` prints, and why CI refuses it.

### Sign-in state

`test.setup(state, options?, fn)` declares a setup at the top level of a file. It uses exactly one app. It signs in the way a person would, and when it passes, Retest saves that browser context's cookies, and the `localStorage` of the origins it visited, under the state's name.

```ts
test.setup('signed-in', async ({ page }) => {
  await page.goto('/login')
  await page.getByLabel('User name').fill('alice')
  await page.getByLabel('Password').fill(secret('password'))
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByTestId('account')).toHaveText('Signed in as alice')
})

test('shows the account', { state: 'signed-in' }, async ({ page }) => {
  await page.goto('/account')
  await expect(page.getByText('Signed in as alice')).toBeVisible()
})
```

- A setup runs before any test that needs its state, once for each target those tests use.
- A test with `state` gets a new context with the state restored before its body runs. A test without it starts signed out.
- A setup that fails makes every test that needs it `not_run`, with the setup's failure as the reason.
- A state no setup saves is a collection error. When you run only some files, Retest looks for a missing setup in the other `.retest.ts` files under the root, in path order, and runs only the setups the chosen tests need. The report says so, as in "ran setup signed-in from tests/sign-in.retest.ts for tests/roles.retest.ts".
- On the Playwright driver the state keeps each origin's IndexedDB too, as Playwright reads it, so an app that keeps its sign-in there, as Firebase does, starts signed in. Retest's own drivers save cookies and `localStorage` alone.
- The saved state is a file in `<run>/states/` while the run goes on. It holds session cookies, so Retest deletes it when the run ends, even after Ctrl+C. Only a run killed outright, with SIGKILL or with `taskkill /F` on Windows, leaves it behind. Events say a state was saved or restored, never what it holds.
- The file is readable by this user only, on Windows as on macOS and Linux.
- `sessionStorage` is not saved.

### Locators

A locator is a recipe, not an element. Retest finds the element again for every action and every look. An action needs exactly one match: none waits until the action budget runs out, and more than one fails at once as `ambiguous`.

| Locator | Finds |
| --- | --- |
| `getByTestId(id)` | Elements whose test id equals `id` exactly. The test id is `data-testid`, or the attribute the config's `testIdAttribute` names; another attribute is Playwright driver only |
| `getByTestId(pattern)` | Elements whose test id holds a match of the `RegExp`, with its own flags. Playwright driver only |
| `getByRole(role, { name?, exact? })` | Elements with this ARIA role and, when given, this accessible name |
| `getByRole(role, { description?, checked?, disabled?, expanded?, includeHidden?, level?, pressed?, selected? })` | Elements with this role, this accessible description and these states. Playwright driver only |
| `getByLabel(text, { exact? })` | Form controls whose accessible name matches: roles `textbox`, `searchbox`, `combobox`, `listbox`, `checkbox`, `radio`, `switch`, `slider` and `spinbutton`, and a file input a `<label>`, `aria-label` or `aria-labelledby` names |
| `getByText(text, { exact? })` | The innermost elements whose text matches |
| `getByPlaceholder(text, { exact? })` | Elements whose `placeholder` attribute matches |
| `getByAltText(text, { exact? })` | Elements whose `alt` attribute matches, such as images. Playwright driver only |
| `getByTitle(text, { exact? })` | Elements whose `title` attribute matches. Playwright driver only |
| `locator(selector)` | Elements a CSS selector matches, as `querySelectorAll` matches it |
| `locator(xpath)` | Elements an XPath expression that starts with `//`, `..` or `xpath=` matches. Playwright driver only |
| `locator(selector, { has?, hasNot?, hasText?, hasNotText? })` | The selector's matches that `filter()` keeps, below. Playwright driver only |

The members marked "Playwright driver only" run with `RETEST_DRIVER=playwright`, as do `filter()`, `and()`, `or()` and a choice made after another choice, below. On Retest's own drivers and in a native app, each one fails at once with the one error for a capability a driver lacks, `locatorForms`, names the member and sends nothing: "Not supported: locatorForms / Retest's own Chromium driver cannot find with filter(). / Run this test on the Playwright driver: set RETEST_DRIVER=playwright." (three lines).

How names and text match:

- Both sides are trimmed, and each run of spaces or line breaks reads as one space.
- `exact` defaults to true: the whole string, case and all. `name: 'Save'` never matches "Save draft" or "save".
- `exact: false` matches any part, in any case. `name: 'save', exact: false` matches "Save", "save" and "Save draft".
- A `RegExp` in place of the text, or as `name`, is searched for anywhere in the trimmed text, with its own flags: `getByText(/^Saved \d+ tasks$/)` or `getByRole('button', { name: /save/i })`. A `RegExp` takes no `exact`, and giving both fails `usage`.
- A role's `description` matches as its name does, and `exact` reads both. Beside a `RegExp` name, `exact` reads the description alone.
- `getByAltText` and `getByTitle` read the attribute as a placeholder is read: trimmed, each run of spaces as one, whole and case-sensitive unless `exact: false`.
- A test id matches its attribute's whole value, case and all, as Playwright's does, and a `RegExp` is searched for in it.
- `filter({ hasText })` and `filter({ hasNotText })` match the element's whole text, case and all: `hasText: 'Milk'` keeps "Milk", never "Not milk" or "milk". Playwright's own filter matches any part in any case, and has no `exact`. To match a part, pass a `RegExp`: `hasText: /milk/i`. The same holds for `locator(selector, { hasText })`. This is rule R9: names and text match whole unless the test says otherwise.

Finding inside a locator:

- Every finder above is also a method of a locator. It finds elements inside the elements that locator keeps, never those elements themselves: `page.getByTestId('inbox').getByRole('button', { name: 'Delete' })`.
- A step looks inside every element the step before it kept, so `page.locator('li').getByRole('button')` finds the buttons of every list item.
- `first()`, `last()` and `nth(index)` keep one of a locator's matches, by its place in the document. `nth` counts from 0, and from the end when negative, so `nth(-1)` is the last. An index past the matches keeps none, and an action waits as it does for no match. Choose, then find inside: `getByRole('listitem').nth(1).getByRole('button')`.
- A choice made after another chooses from what the first one kept, as in Playwright: `first().nth(1)` keeps nothing, and `filter({ hasText: /milk/i }).nth(1)` keeps the second match the filter kept. On Retest's own drivers a locator chooses once.
- An action still needs exactly one match. `first()`, `last()` and `nth()` are how a test chooses one, and the step's record keeps the choice in its locator.
- `filter({ has, hasNot, hasText, hasNotText })` keeps some of a locator's matches: those that hold an element `has` finds, those that hold none `hasNot` finds, and those whose text matches `hasText` and not `hasNotText`. `has` and `hasNot` take a locator, and its steps look inside each match: `page.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Delete' }) })`.
- `filter({ visible: true })` keeps the matches that are shown, and `filter({ visible: false })` those that are hidden, each judged as `toBeVisible()` judges an element. It picks the copy of a control the page shows: `page.getByTestId('save').filter({ visible: true }).click()`.
- `and(locator)` keeps the matches `locator` finds too: `page.getByRole('button').and(page.getByTitle('Subscribe'))`. `or(locator)` adds the matches `locator` finds, in the order the page shows them: `page.getByRole('button', { name: 'New' }).or(page.getByText('Nothing to add'))`.
- A locator given to `has`, `hasNot`, `and()` or `or()` is of the same page and the same frame, and holds no `has`, `hasNot`, `and()` or `or()` of its own.
- Retest nests locators one level deep, and a second level fails `usage`: chain the locators instead, as in `filter({ has: page.getByRole('cell').getByRole('button') })`, which keeps the rows with a button inside a cell. [Raw Playwright access](#raw-playwright-access) nests them further.
- An action or a matcher that finds nothing names the step that kept nothing, as in "getByTestId('trash') matched no element" or "getByRole('listitem') matched 4 elements, and nth(9) keeps none of them."
- Reports, events and failures write a chain as the test wrote it. An event's `locator` holds the last step, with the steps before it in `within`.

CSS and XPath:

- `locator(selector)` takes CSS, or XPath that starts with `//`, `..` or `xpath=`, as Playwright tells them apart: `locator('//ul[@aria-label="Tasks"]/li')`, `locator('xpath=/html/body')`.
- XPath inside a locator starts from each element that locator keeps, so `getByRole('list').locator('//li')` finds the list's items. `..` reaches the element's parent. XPath does not look into shadow roots.
- Retest takes a selector only as Playwright reads plain CSS or XPath. Playwright's selector engines, such as `text=`, `role=` or `_react=`, `>>`, a selector in quotes, which is its text engine, and its own pseudo-classes, such as `:has-text()`, `:visible`, `:near()` or `:nth-match()`, stay out. Each fails `usage` before anything is sent, names what it is and says what to use: `getByText()` or `getByRole()` for an engine, chained `locator()` calls for `>>`, `filter({ hasText })` for `:has-text()`, `nth()` for `:nth-match()`. A selector that holds `>>` or a pseudo-class only inside a quoted string, such as `[title="a >> b"]`, is plain CSS. [Raw Playwright access](#raw-playwright-access) has all of them.
- A selector the browser cannot read fails at once as `usage`, and names the step that holds it.
- Inside a locator, a CSS selector matches as that element's own `querySelectorAll` does: the elements below it that match, and a combinator may reach above it.

Where the name comes from:

- `getByRole` and `getByLabel` use the accessibility tree Chrome computes. So the name comes from `aria-label`, `aria-labelledby`, `<label for>`, a wrapping `<label>`, `title`, a placeholder or the content, as Chrome decides. Retest does not compute names itself.
- A file input is the one exception. `getByLabel` finds it only through a `<label>` for it or around it, its `aria-label`, or the elements its `aria-labelledby` names. Chrome's tree names an unlabelled file input after its own button, such as Choose File, which no page wrote.
- Chrome gives a table row or a list item a name only from `aria-label` or `aria-labelledby`, not from its text, as Retest's own Chromium driver reads its tree. So there `getByRole('row', { name: 'Ada 36' })` is refused as `unsupported`; find the row by its place, as in `getByRole('row').nth(1)`, a cell by its name, or the row by a test id. On the Playwright driver a row is named from its cells, as Playwright names it, so `getByRole('row', { name: 'Ada 36' })` finds the row, whole and case-sensitive as every name.
- They leave out elements Chrome leaves out of that tree: `aria-hidden`, `display: none`, `hidden`, `visibility: hidden` and `inert`.
- `getByText` reads the text in the page. It skips `script`, `style`, `template` and `noscript`. It finds hidden elements too, and reports them as not visible.
- `getByPlaceholder` reads the attribute as the page wrote it.

All of them search the page's own document and every open shadow root in it. None looks into a frame until the test names the frame with `page.frame()`, below. A Playwright test file run with `--playwright` finds by Playwright's rules where Retest can; see [Run Playwright test files](#run-playwright-test-files).

#### Shadow DOM and frames

```ts
// Shadow DOM: nothing to write. Every finder looks through open shadow roots.
await page.getByRole('button', { name: 'Pay' }).click() // the button is inside <my-checkout>'s shadow root
await expect(page.getByTestId('total')).toHaveText('$42.00') // so is this
await page.locator('my-checkout button.primary').click() // CSS crosses open shadow roots too

// Frames: a frame is named by the locator of its <iframe>, and finders inside it work as on a page.
const payment = page.frame(page.locator('iframe[title="Secure payment"]'))
await payment.getByLabel('Card number').fill(secret('card'))
await payment.getByRole('button', { name: 'Pay' }).click()
await expect(payment.getByText('Thank you')).toBeVisible()
const notes = payment.frame(payment.locator('iframe')) // a frame inside a frame
```

Shadow roots:

- Every finder looks through open shadow roots: test ids, role, label, text, placeholder and CSS, on a page, in a frame and inside a locator. Matches come in the order the page shows them, with a slot's content where the slot stands.
- A closed shadow root stays closed. Nothing inside it is found.
- CSS matches across open shadow roots as Playwright's CSS engine does: each compound selector may stand on either side of a root's edge, so `my-checkout button.primary` finds a button inside the element's root. There is no `>>>`.
- Role and label names come from Chrome's accessibility tree, which reads through shadow roots. `aria-labelledby` does not reach an element in another root, as the browser does not.
- A host's text is its own children's text, then its root's text, as Playwright reads it. A slot holds no text of its own.
- Text a slot shows is found on the element that holds it in the page. In `<my-button>Pay now</my-button>`, `getByText('Pay now')` finds `<my-button>`, visible as the button its root draws.
- An action on an element inside a shadow root is checked and guarded as any other, and an element of the same root that covers it is named. Text or an element a slot shows inside the element counts as the element, so `getByRole('button', { name: 'Pay now' }).click()` presses that button.
- On Firefox and WebKit, the accessibility tree Retest reads stops at shadow roots. A `getByRole` or `getByLabel` step fails at once as `unsupported` when an open shadow root in its search could hold a match, and names the root's host. A root that holds no element of the role, or not every word of the name, is left alone. Test ids, text, placeholders and CSS look through open roots on every engine.

Frames:

- `page.frame(locator)` takes the locator of an `<iframe>` or a `<frame>` on the page and gives a frame. A frame has a page's finders, and `frame()` for a frame inside it. It has no `goto`, and `toHaveURL` and `toHaveTitle` stay the page's.
- `frameLocator(selector)` is Playwright's name for the same thing: `page.frameLocator('iframe#pay')` is `page.frame(page.locator('iframe#pay'))`. A frame and a locator have it too, for a frame inside them.
- The frame's element is found again for every command, through every frame on its path. A frame that is removed and added again is found again.
- A frame of another site, which Chrome runs in a process of its own, works as a frame of the page's own origin does. A look inside it never scrolls the page.
- A frame whose element is not there is waited for, as an element is. An action fails `not_found` once its time is up and names the frame: "frame(locator('iframe#pay')) found no frame." A look finds nothing. An element that is not a frame fails `usage` at once, and a frame's locator that matches several elements fails `ambiguous` at once.
- `click`, `fill`, `press`, `hover`, `scroll`, `check`, `select` and `tap` work in a frame. Retest checks the element in the frame's own document. Then, in each document around the frame, it checks that the frame is shown, in view, standing still and the element where the input lands. A frame the page hides is refused as a hidden element is. A frame that an element of the page covers is refused, and that element is named.
- Input goes to the page at that point in its viewport, and the browser passes it to the frame, as it does a person's. A frame the page draws at another size, as with a CSS `scale`, gets the point where its element is drawn.
- The guard watches a press in a frame in every document on its way: the page, each frame around it and its own. If an element of the page takes the press, Retest stops it there and names that element, as on the page.
- A navigation inside a frame, such as a form's post, belongs to the frame. It is not a navigation of the page, and the frame's locators find in the new document at their next use. While a frame on an element's path opens another document, an action waits, then acts in that document.
- Matchers read in a frame as on a page, the layout matchers included, measured in the frame's own document and viewport. An element in a frame the page hides reads as hidden. A step in a frame records the frame's document as its page.
- A secret is typed into a frame only on an origin the secret may reach. To type one into a frame of another site, name that site's origin in `secretOrigins`.
- Reports, events and failures write a frame as the test wrote it: `frame(locator('iframe#pay')).getByLabel('Card number').fill(secret('card'))`. An event's `locator` holds the frame's path in `frame`.
- A file picker that a click in a frame opens goes to `page.fileChooser()`, as the page's own do, in a frame of another site too. With nothing waiting for it, the click fails, as on the page.
- A failure screenshot is of the page's view. A frame in that view is in the picture, and one below it is not: a check scrolls nothing.
- On Retest's own drivers, `setInputFiles` and a screenshot comparison of an element in a frame fail as `unsupported`. On the Playwright driver both work. A screenshot comparison of an element in a frame, or in a frame inside a frame, is taken as on the page, with the same options and masks. The element is scrolled into view inside its frames. Its box is read in the page's view once the animations of every frame have stopped, and must lie inside each frame it is in. A frame of another site works the same way.
- A layout matcher that compares two elements in different frames fails `usage`, since one look reads one document.
- Frames work on Chrome and Chromium. On Firefox, on WebKit and in an Electron window, a locator inside a frame fails as `unsupported`, naming where it ran.

### Actions

- `page.goto(url)` opens a URL and waits for the `load` event. A relative URL resolves against the app's base URL. A page that replaces itself before `load` is followed to its own `load`. On the Playwright driver, `{ waitUntil }` waits for another load state instead, as Playwright's does: `'commit'`, `'domcontentloaded'`, `'load'` or `'networkidle'`; and `{ referer }` sends that `Referer`. Neither is on Retest's own drivers, which refuse them by name with the one error (`loadStates`, `referer`). `goto` gives no response: the navigation's event records the response's `status`, as `404`, and the step records the `waitUntil` and `referer` the test gave.
- `page.reload()` reloads the page and waits for its `load`, or for the load state `{ waitUntil }` names.
- `page.goBack()` and `page.goForward()` move one entry through the page's history, as the browser's buttons do, and wait for that page, or for a move within the document, or for the load state `{ waitUntil }` names. On the Playwright driver a page with no entry that way stays where it is and the call passes, as Playwright's does, and its step says `stayed: true`. On Retest's own drivers it fails `not_actionable`, and nothing is sent.
- When the browser gives up the navigation of a `reload`, `goBack` or `goForward` without opening a document, as it does for a response with no content (204), which was run, or a download, which was not, the action fails `not_actionable` at once, naming the address it gave up, with `details.inputSent: true`. The page stays where it was.
- `locator.fill(value)` focuses a text-like `input` or a `textarea`, selects its value and types the new one. `value` is text or a `secret()`. On the Playwright driver it also fills an element the page lets a person type into (`contenteditable`), puts a line break into a one-line field as the browser takes it, and sets a date, time, month, week, range or colour field by script, as [Fields set by script](#fields-set-by-script) says.
- `locator.click()` presses the mouse at the element's centre once it is visible, stable, enabled and not covered. On a touch screen it taps. On the Playwright driver it takes Playwright's options, as [Click options](#click-options) says.
- `locator.dblclick()` clicks the element twice in a row, which the page hears as two clicks and a `dblclick`. It takes the options of `click()` but `clickCount`.
- `locator.hover()` moves the mouse to the element's centre once it is visible, stable and not covered. A disabled element can be hovered. It takes `position` and `modifiers`.
- `locator.tap()` taps the element's centre. It exists only on an app whose every target emulates a touch screen.
- `locator.press(key)` focuses the element and presses one key, or one shortcut, on it. The element must be attached, visible and enabled, and keep the keyboard focus once Retest focuses it. There is no check at a point, since a key does not go through one.
- `page.keyboard.press(key)` presses one key, or one shortcut, on whatever holds the keyboard focus, with no checks.
- `locator.select(choice)` chooses options of a `<select>` with the keyboard: by label, by `{ value }`, or a list of them.
- `locator.check()` and `locator.uncheck()` tick and untick a checkbox, a radio button or an element with a checkable role. Each takes `position`, a point of the control to click.
- `locator.scroll({ x, y })` turns the mouse wheel at the element's centre. `page.scroll({ x, y })` turns it at the centre of the viewport.
- `locator.dragTo(target)` presses the mouse on the element, moves it to the centre of the element `target` finds, and releases it there, as [Drag and drop](#drag-and-drop) says.
- `locator.clear()` empties a field. It is `fill('')`, through the same checks and the same guard, and its step says `clear`.
- `locator.focus()` moves the keyboard focus onto the element, on the Playwright driver. R7 real-input: the focus goes only where a person could put it. The element must be visible, enabled and not covered at its centre; a hidden one fails `not_actionable` once its time is up, with `details.rule: 'R7'`, as a key's does. Retest then checks all of that again and moves the focus in one step of the page, in Playwright's own world, and an element that does not keep the focus, as a plain `<div>`, fails `not_actionable` too, where Playwright's `focus()` passes and moves nothing. No script sets the focus anywhere else.
- `locator.blur()` takes the keyboard focus off the element, as Playwright's does, on the Playwright driver.
- `locator.scrollIntoViewIfNeeded()` scrolls the page until the element is in view, unless it is already, with Playwright's own wait, on the Playwright driver. Every action already brings its element into view; this is for what a page does once an element is seen.

Before an action on the Playwright driver, Retest's own process looks once through the page's look, as a check does, and again until each element the action names matches exactly one. Several matches fail at once as `ambiguous`, and none fails `not_found` once the action's time is up; nothing is sent meanwhile. A key waits there until its element is visible and enabled, and fails with `details.rule: 'R7'` when its time runs out first. Only then does Playwright's own wait for the element run, inside what is left of the action's time. Retest's own drivers make the same look inside the page, with the same words.

No action takes `force` (R7 real-input): `click({ force: true })` fails `usage` with `details.rule: 'R7'`, "Refused: R7 real-input", then "click() has no force option: Retest acts only on an element a person could reach.", then "Wait for the element with expect(), or close what covers it first." Nothing is sent. A `fill` a driver sets by script, R7's named exception for a date, time, range or colour field, says so in its step: `input: 'script'`. A driver that says it did any other action by script fails that step as `outcome_unknown`, with `details.rule: 'R7'`.

What the guard on input did for an action goes on its step too, in `action.completed` or `action.failed`: `stoppedEvents`, how many input events it stopped before any listener of the page heard them, as a press a cover took and that was sent again until it landed; and `unguarded: true` when a document the input went to had no guard in place, as a page that rewrote itself with `document.open()`. Each is absent when it says nothing.

A navigation that `reload`, `goBack` or `goForward` started is recorded with the cause `goto`, as a goto's is.

What a test reads of the page and of its elements, and what it waits for, is in [Reading the page and waiting](#reading-the-page-and-waiting), below.

Retest checks the element just before it acts, and a guard in the page watches the input itself. If the press, the release or the click lands on another element, Retest stops that event before any listener of the page hears it. The action then fails `not_actionable` and names the element that took it. For an element in a frame, the guards of the page and of each frame around it watch the press too. While the page, or a frame on the element's path, is on its way to another document, no action starts: Retest waits for that document and looks for the element there, and an action whose time runs out meanwhile fails `not_actionable`, naming the address the page was opening. On Chrome that wait starts when the page asks for the document, as a form's button does, not only once the browser begins to load it. Typing that arrives in a document that replaced the one Retest checked is stopped by that document's own guard, and the fill fails `not_actionable`, naming the document. Two cases end as `outcome_unknown` instead, because Retest cannot see where the input went:

- the press never reaches the element's document, as when a same-origin frame covers the element;
- the page moves to a new document before the guard reports, and that document received no typing.

A check never reads the page an action is leaving, on every driver that tells Retest a document is on its way: Retest's own Chromium driver and the Playwright driver. From the moment the page asks for another document, as a link, a form's button or a script that sets `location` does, until that document is there or the browser gives the navigation up, the runner holds every look: a check's, the look before an action and a host check's. The check keeps looking within its time and reads the new document once it is there. So `click(save)` then `expect(heading).toBeVisible()` judges the page the server answers with, an error page included. A check whose time runs out first fails `timeout`: "The page was still opening http://127.0.0.1:4173/save when the check's 5000 ms ran out, so the check read nothing." This holds for locator, page, layout and screenshot checks, for `page.title()` and every read and wait of an element, for host checks, and in a frame that is opening another document. On the Playwright driver `page.url()` reads the address at once, as Playwright's does, so right after such a click it is still the page being left; check the next address with `toHaveURL`, which waits. A move within the document, such as a fragment or `history.pushState`, opens no document, and a navigation the browser gives up, as for a response with no content or a download, stops counting when it is given up.

Retest knows of a navigation only once the page asks for it. A click whose listener submits the form from a `setTimeout` has answered before then, so a check on the next line can still read the page the click leaves. A page that navigates later on a timer of its own is the same: check something that only the new page shows. Firefox and WebKit pages read the document they hold while another is on its way.

The guard covers press, release, click, touch and typing events, the wheel while a scroll is on its way, and the mouse's arrival while a hover is. A hover's `pointerover` or `pointermove` must reach the element. If another element takes it, Retest stops the event before the page's listeners hear it, and the hover fails `not_actionable`, naming that element; the browser's own `:hover` style may already show on it. The mouse's move before a click is not guarded, so hover events such as `pointerover` still reach the page then, and so do the `input` and `change` events a checkbox fires after a click. On Chrome and Chromium, the run folder keeps every download, as [Files](#files) says.

#### Fields set by script

A date, `time`, `datetime-local`, `month`, `week`, `range` or `color` field has no keyboard route that works alike in every browser, so on the Playwright driver `fill` sets its value by script, as Playwright's fill does, and the page hears an `input` and a `change` event the script sends. This is one of R7's two named exceptions. The field must be visible, enabled, editable and not covered first, as for any fill. The step says so: its record has `input: 'script'`, and every report adds "set by script" to the step.

Retest then reads the field back. Playwright reports such a fill done whatever the field kept, so a value the field does not take, as `'tomorrow'` for a date or `'150'` for a range up to 100, fails `not_actionable` with `details.check: 'value'`, naming what the field holds: "Could not fill getByTestId('date'): Retest set it to 'tomorrow' by script, and it is empty. A date field takes a value such as 2026-12-01." A colour is compared in any case, since the field keeps `#ff8800` for `#FF8800`. Where the browser shows a text field for such an input, as Firefox does for `month` and `week`, and WebKit on Windows for date, time and colour inputs, `fill` types into it as into any text field. A `secret()` is never set by script: its fill refuses a field that is not one a person types into.

A line break in a one-line field goes in as the browser takes it, as Playwright's fill puts it in: Chrome, Firefox and WebKit each keep a space in its place, so `fill('one\ntwo')` leaves `one two`. A `textarea` keeps the line break. A secret with a line break is still refused for a one-line field, since the field would keep another value than the secret.

#### Click options

On the Playwright driver, `click()`, `dblclick()`, `hover()`, `check()` and `uncheck()` take these options of Playwright's, beside `timeout`:

| Option | Takes | Taken by |
| --- | --- | --- |
| `button` | `'left'`, `'right'` or `'middle'` | `click`, `dblclick` |
| `modifiers` | a list of `'Shift'`, `'Control'`, `'Alt'`, `'Meta'` and `'ControlOrMeta'`, each once | `click`, `dblclick`, `hover` |
| `position` | `{ x, y }`, a point of the element in CSS pixels from the top left corner of its padding box | all five |
| `clickCount` | 1 to 3 presses in a row; 2 is a double click | `click` |
| `delay` | 0 to 10000 milliseconds between each press and its release | `click`, `dblclick` |

```ts
await page.getByRole('row', { name: 'Ada' }).click({ button: 'right' })
await page.getByText('Release checklist').dblclick()
await page.getByRole('link', { name: 'Docs' }).click({ modifiers: ['ControlOrMeta'] })
await page.getByTestId('chart').click({ position: { x: 40, y: 12 } })
```

Each press is real input and goes through the guard on input, as a plain click does:

- A click at a point presses only when the element at that point is the one named or one inside it. Another element there fails the click `not_actionable` once its time is up, naming the element and the point, as "another element, `<div class="cover">`, covers its point { x: 10, y: 10 }". Nothing is pressed.
- A double click, or a click of several presses, is done only when every press reaches the element. When another element takes a later press, the guard stops that press and the click fails `not_actionable`.
- `modifiers` are keys: the page hears each go down before the press and up after it, on whatever holds the keyboard focus. `ControlOrMeta` is Meta on macOS and Control elsewhere.
- On a touch screen, where a click is a tap, a double click, the right or middle button and a delay fail `unsupported` before anything is sent: a tap has none of them. `position` and `modifiers` go with the tap.
- `check()` and `uncheck()` at a point of a hidden control, which Retest clicks through its label, fail `unsupported`: the point is the control's, and the label is clicked instead. Leave out `position`, or click the label at a point of its own.

A value out of range fails `usage` at the call, naming the option and what it takes, and nothing is sent: a `clickCount` of 4, a `delay` above 10000, a point that is negative or not a number, a modifier written twice, or an option the action does not take. Five of Playwright's options are left out, each refused by name as `usage`, with a type error that says the same:

- `trial`: "click() takes no trial option: Retest runs an action only for real. Check that the element is ready with expect(), such as toBeVisible() or toBeEnabled()."
- `noWaitAfter`: "click() takes no noWaitAfter option: a navigation the action starts is the action's own, and the next look waits for its document."
- `signal`: "click() takes no signal option: an action ends when its time does, and the test's own time ends it."
- `steps`: "click() takes no steps option: Retest moves the mouse to the element's point in one move."
- `scroll`: "click() takes no scroll option: Retest scrolls the element into view when it is not, as a person would. To check that it is in view already, use expect(locator).toBeInViewport()."

Each ends with "Raw Playwright access has trial: give the test { raw: true } and call page.raw()." with the option's own name.

Retest's own drivers and the native drivers take none of these options. A test that gives one on them fails `unsupported`, naming the capability: `doubleClick` for two or three presses, `clickAt` for a point, `extra.mouseButton`, `extra.clickModifiers` and `extra.inputDelay`. A call without options sends what it always sent.

The step's record keeps the options the test gave in `pointer`, as `{ "button": "right" }`, with `"method": "dblclick"` for a double click written so, and reports write the step as the test wrote it, as `getByText('Release checklist').dblclick()`.

### Reading the page and waiting

A test can read the page and its elements, and wait for what the page does, as Playwright's can. Each read and each wait runs in Retest's own process, the runner, never in the test's: the test sends what it wants as data, and the runner looks itself, through the looks it serves and records, as a check does, and answers with the value alone. A read is held while the page is on its way to another document, as every look is, and keeps inside the test's time. A read takes `{ timeout }`, which sets its own time as an action's does; without it, the page's default time or the action budget, and for `waitForURL` and `waitForLoadState` the navigation budget. A read or a wait that fails fails the test, even when the test catches it, as an action's failure does. A read nothing awaits fails as not awaited.

The page:

- `page.url()` is the page's whole address, at once, with no `await`, as Playwright's is: the address the page last committed, query and fragment included, a new query or fragment alone too. Every value Retest knows as a secret is hidden in it as `{{name}}`, as an inbox link's token is. A token in the address that no secret and no inbox declares is the page's text like any other, and the test can read it. An awaited `page.url()` gives the same. On Retest's own drivers, which tell no whole address, `await page.url()` still gives the origin and path, read with a look.
- `await page.title()` is the page's whole title, with every value Retest knows as a secret hidden, or empty for a page with none. It waits for a document on its way to arrive. Records keep their cut of 300 code units. A title longer than the 65,536 code units Retest reads of a page fails by name; check its start with `toHaveTitle`. On Retest's own drivers the title is cut to 300 code units and trimmed at its end, as before.
- `page.waitForURL(url)` waits until the page's address matches `url`, then until its document has reached `{ waitUntil }`, `load` unless given. `url` is a glob, a `RegExp` or a `URLPattern`, matched by Playwright's own rules: a glob that starts with neither `*` nor a scheme is read against the app's base URL. The address it matches is the one `page.url()` gives, with secrets hidden. It takes no function: the test's own function would decide when the page is where it should be, and the runner decides that itself (R6 runner-judges); it fails `unsupported` with `details.rule: 'R6'`, and raw Playwright access has a predicate.
- `page.waitForLoadState(state)` waits until the page's document has reached `'domcontentloaded'`, `'load'`, the default, or `'networkidle'`, no request for half a second. While another document is on its way, it waits for that one, where Playwright's answers for the document being left.
- `page.waitForTimeout(ms)` waits `ms` milliseconds inside the test's time. A check that looks again until it passes waits better; this is for what a page does on a timer.

An element, each read on the Playwright driver; Retest's own drivers refuse each one by name with the one error, `elementReads`:

- `textContent()`, `innerText()`, `inputValue()`, `getAttribute(name)`, `isEnabled()`, `isChecked()` and `boundingBox()` wait until exactly one element matches, as Playwright's do: several fail at once as `ambiguous`, and none fails `not_found` once the time is up. `innerText()` of an element that is not HTML, such as an SVG one, `inputValue()` of one that is neither a field nor the label of one, and `isChecked()` of one with nothing to tick, fail `usage`. `inputValue()` follows a label to its field. `getAttribute()` gives `null` for an attribute the element does not have. `boundingBox()` is the element's box in CSS pixels from the top left of the main frame's viewport, whatever frame it is in, or `null` for an element laid out nowhere.
- `count()`, `isVisible()`, `allTextContents()` and `all()` read the page as it is now, and do not wait. `isVisible()` is `false` when nothing matches, and fails as `ambiguous` on several matches. `all()` gives `nth(0)`, `nth(1)` and so on, one for each match, each found again when it is used.
- `locator.waitFor({ state })` waits until the element is `'visible'`, the default, `'attached'`, `'detached'` or `'hidden'`. Several matches fail at once, as Playwright's strict waits do. A wait whose time runs out fails `timeout`, saying how the element stood.

Each read is read in Playwright's own world, out of reach of the page's scripts, in the same step of the page as the look that found the element, and the look's `observation` event records it under `observed.read`, with its texts cut as a look's are. Only the box is measured by Playwright itself, right after the look. What a read gives the test is page text, with every value Retest knows as a secret hidden.

R1 secret-stays-out: a read never gives the test a password field's value, nor what a field Retest typed a secret into holds, whatever the page made of the secret since, nor the text of an editable element it typed a secret into. Such a read fails `usage` with `details.rule: 'R1'` and `details.withheld`, `'password'` or `'secret'`: "getByLabel('Card').inputValue() does not read a field Retest typed a secret into (R1 secret-stays-out). Check what the page shows instead, such as a message beside the field." `getAttribute('value')` of such a field is refused the same way.

R2 must-check: a check of a value a read gave, as `expect(await status.textContent()).toBe('Saved')`, is the test's own, and is no check of the page. A test whose only checks are such checks passes with the warning "Nothing in this test checked the page." Check the element itself, as `await expect(status).toHaveText('Saved')`, which looks again until it passes.

Left out on purpose, each refused by name, `unsupported`, with what to use instead and the sentence that raw Playwright access has it: `page.content()`, `page.emulateMedia()`, `page.frames()`, `page.mainFrame()`, `page.workers()`, `page.viewportSize()`, `locator.ariaSnapshot()`, `locator.highlight()` and `locator.selectText()`. The type check knows none of them.

### Pressing keys

`press` takes one key, with modifiers when the test names them:

- A named key: `Enter`, `Tab`, `Escape`, `Backspace`, `Delete`, `Space`, `ArrowUp`, `ArrowDown`, `ArrowLeft`, `ArrowRight`, `Home`, `End`, `PageUp` or `PageDown`.
- One character, such as `a`, `7`, `?` or `é`. Retest presses the key that types it on a US keyboard, with Shift for an uppercase letter or a symbol such as `!`. A character no US key types, such as `é`, is sent as its text alone.
- Modifiers and a key, joined by `+`: `Shift+Tab`, `Control+A`, `Meta+Shift+Z`, `Control+Alt+Delete`, or `Control++` for the plus key. The modifiers are `Shift`, `Control`, `Alt`, `Meta` and `ControlOrMeta`, which is Meta on macOS and Control elsewhere.

How a shortcut is pressed:

- Each modifier goes down in the order written, stays down for the key, and comes up in reverse, so the page hears a `keydown` and a `keyup` for each, as from a person's keyboard. The key's own events carry every modifier held.
- A letter in a shortcut names its key, whatever its case: `Control+A` is `Control+a`. Shift is pressed only when it is written, as in `Control+Shift+T`.
- A shortcut with Control, Alt or Meta types nothing into a field.
- `Shift+` with a character and no other modifier fails `usage` on Retest's own drivers: press the uppercase letter itself. The Playwright driver takes it, below. A modifier written twice, or one `press` does not know, such as `Ctrl` or `Cmd`, fails `usage` on every driver.

On the Playwright driver, `press` takes every key Playwright's keyboard names, besides those above:

- The code of any key of a US keyboard, as Playwright names it: `F1` to `F12`, `Insert`, `CapsLock`, `ContextMenu`, `KeyA` to `KeyZ`, `Digit0` to `Digit9`, `Backquote`, `Minus`, `Equal`, `BracketLeft`, `Semicolon`, `Quote`, `Comma`, `Period`, `Slash`, `Backslash`, the left and right `Shift`, `Control`, `Alt` and `Meta` keys, as `ShiftLeft`, the media keys, as `MediaPlayPause`, and the numeric keypad, as `Numpad7` or `NumpadEnter`.
- A modifier on its own, as `Shift` or `ControlOrMeta`, which goes down and comes up.
- `Shift` with a character, as `Shift+a`. Playwright sends the character as written with Shift held, so the field gets `a` and the page hears Shift. To type `A` with Shift, name the key by its code: `Shift+KeyA`.
- Modifiers with any of these, as `Control+F5` or `Shift+KeyA`.

The key's `keydown` carries the code the test named, as `KeyA`, and the key the US layout gives it, as `a`. `press(key, { delay })` holds the key down that many milliseconds, from 0 to 10000, before its release.

On Retest's own drivers and the native drivers, such a key fails `unsupported`, naming the capability `extra.everyKey`, and a `delay` fails `unsupported`, naming `extra.inputDelay`. Nothing is sent. A key no driver takes, such as `F13` or `Entr`, fails `usage` everywhere, in the words above.

What the browser does with a shortcut:

- The page's own listeners hear it, so an app's shortcut, such as `ControlOrMeta+K` for a palette, works.
- On macOS, Chrome edits a field only by commands the window system would give it. Retest sends macOS's own command with these shortcuts: `Meta+A` (select all), `Meta+Z` and `Meta+Shift+Z` (undo and redo), `Meta+Backspace`, `Meta` with an arrow key, `Alt+ArrowLeft` and `Alt+ArrowRight`, `Alt+Backspace` and `Alt+Delete`, each arrow also with Shift to extend the selection. Any other shortcut edits nothing on macOS. Of these, `Meta+A` was run.
- On Linux, Chrome applies its own editing shortcuts, such as `Control+A`. Retest has not run a shortcut on Linux.

#### Holding keys and typing

On the Playwright driver, the page's keyboard and a locator have Playwright's typing members too:

- `page.keyboard.down(key)` holds one key down on whatever holds the keyboard focus, and `page.keyboard.up(key)` lets it go. Each takes one key of a US keyboard, such as `Shift`, `ArrowDown`, `a` or `KeyA`, with no modifiers and no `delay`. A key held stays held across actions until `up()`, as it does on Playwright's keyboard: a click while Shift is down is a Shift-click, and `press('KeyA')` types `A`. The guard on input judges `down()` by the key's `keydown` and `up()` by its `keyup`, as it judges a press.
- `page.keyboard.type(text, { delay })` types text key by key on whatever holds the focus, as Playwright's keyboard does: a character of a US keyboard goes as its key, with no Shift of its own, and any other, such as `é`, goes in as text. `delay` holds each key.
- `page.keyboard.insertText(text)` puts text in at once where the focus is, with no key events, as Playwright's `insertText` does. Retest fills a field the same way. It is real input, which the guard on input watches as it watches typing.
- `locator.pressSequentially(value, { delay })` types the value key by key at the caret once the element is visible, enabled and keeps the keyboard focus Retest moves to it. Nothing is selected first, so a field keeps what it held: two calls of `'ab'` and `'c'` leave `abc`.

The keyboard's members name no field, so none of them types a `secret()` or an inbox's code: each fails `usage` with `details.rule: 'R1'`: "Refused: R1 secret-stays-out", then "keyboard.type() names no field, so Retest never types a secret with it.", then "Use fill() or pressSequentially() on the field." `pressSequentially(secret())` goes through every check of a secret's `fill`: the field's origin must be one the secret may be typed on, the guard must be in place, the page is held where it is while the text goes, and the element must be a field. The secret goes in one character at a time with `insertText`, never through Playwright's own typing, whose failures write the text they type.

A step's record keeps `stroke: 'down'` or `'up'` beside the key held or let go, and `typed: 'keys'` or `'text'` beside `valueLength` for text typed on the keyboard, never the text itself. A value typed key by key is recorded as a `fill`, by its length or its secret's name, with `sequentially: true`.

On Retest's own drivers and the native drivers, each of these fails `unsupported`, naming `holdKeys` or `typeKeys`, and nothing is sent.

The type check refuses a misspelt key, such as `press('Entr')` or `press('F13')`, and a modifier it does not know, such as `press('Ctrl+a')`. It takes every key above, including the Playwright driver's. A key it cannot read, such as a `string`, is checked when the test runs; an unknown one fails `usage`, and the message lists what `press` takes. `KeyArgument<K>` lets a helper take a key the way `press` does.

What a press does:

- The key goes down and comes back up as real keyboard input, so the page hears the same events a person's key gives it.
- Enter in a form field submits the form once. The press passed once its `keydown` reached the field. The page that answers the form is the page's own navigation, and is recorded as one.
- A `keydown` the page cancels with `preventDefault` still reached its element, and the press passes.
- The first `keydown` decides, which for a shortcut is its first modifier's. It must reach the element or something inside it. If the keyboard focus moved to another element before the key arrived, as when a dialog takes the focus, Retest stops the key before any listener of the page hears it, and the press fails `not_actionable`, naming that element. Once the `keydown` has reached the element, the rest of the keystroke belongs to the page, so a key that makes the page move the focus or submit a form is never stopped halfway.
- A key for the page's keyboard while the focus is inside a frame never reaches the page's document. Retest cannot see where it went, so the press ends `outcome_unknown`, naming the frame.
- While the browser is opening another document in the frame, no press starts, as for every action.
- A browser lost after the key went down leaves the outcome unknown: `outcome_unknown`, and the key is never sent again.

Action events record the key in `key`, as the test wrote it. Reports write a press as the test wrote it: `getByLabel('Search').press('Enter')` or `page.keyboard.press('Control+A')`.

### Choosing, ticking and scrolling

`select(choice)` takes one option or a list:

- A string names an option by its label, as a person reads it: the whole label, case and all, with each run of spaces read as one. `{ value }` names it by its `value` attribute, exactly.
- A list chooses exactly those options of a `<select multiple>` and clears the others. A list for a select that takes one option, and an empty list, fail `usage`.
- Each choice must match exactly one option. An option that is not there yet is waited for until the action budget runs out, and then the select fails `not_found`, naming it. Two options that match fail at once as `ambiguous`. A disabled option, or one in a disabled group, is waited for, and then fails `not_actionable`.
- The `<select>` must pass the checks a click does: visible, stable, enabled and not covered.
- An element that is not a `<select>` fails at once as `unsupported`. Choose from a list the page draws itself with `click()`.
- When the selection already is the one asked for, nothing is sent, and the event says `changed: false`.

`select` chooses with the keyboard, as a person can, because Chrome draws a select's list outside the page, where input cannot reach it:

- For a select that takes one option, Retest focuses it and types the shortest start of the option's label that lands on it, as Chrome jumps to the next option whose label starts with what was typed. It waits first until a second has passed since a key last went to that select, so no earlier key joins the typing. An option whose label another option shares is reached by typing its first letter again.
- For a `<select multiple>`, Retest moves the focus to the first option with Meta held, Control off macOS, steps down the list, and toggles each option whose state is not the one asked for with that modifier and Space. Disabled and hidden options are skipped, as Chrome skips them.
- Each key must reach the select, as a press's key must, or the select fails as a press would, naming its choice.
- The page hears the keys and the browser's own `input` and `change` events, trusted, once for each option the select lands on or toggles. An option whose label starts like an earlier option's may be landed on first, and the page hears that option chosen on the way.
- Then Retest reads the selection until it is the one asked for, or the action budget runs out. It never types again: a select left holding other options fails `not_actionable`, with `details: { check: 'selection', inputSent: true }`.
- A select whose own `change` takes it off the page, or opens another page, cannot be read afterwards. Retest reads what it holds as its `input` or `change` event arrives, before the page's listeners run, and it passes if that was the selection asked for. A select still on the page is read as it stands, so one whose listener puts another option back fails.
- Every key of a select goes to the select in the document Retest planned it in. Once a key has made the page set off for another document, Retest types no more, even into a select of the same locator on the next page. The select then passes if it held the options asked for when the last key arrived, and otherwise fails `not_actionable`, saying how many of its keys went and what the select held, with `details.inputSent: true`.
- An option no key reaches, such as one with no label to type, or a hidden option a list must change, fails `unsupported` at once, and nothing is typed.
- Lists were run on Chrome on macOS, with Meta, and on Linux and Windows, with Control.

`check()` and `uncheck()`:

- The element is a native checkbox or radio button, or has the role `checkbox`, `radio`, `switch`, `menuitemcheckbox` or `menuitemradio`. Anything else fails `unsupported`. A native control reads its `checked` state, and any other its `aria-checked`. `aria-checked="mixed"` counts as not checked.
- A control already as asked gets nothing, and the event says `changed: false`.
- Otherwise Retest clicks it once, with every check a click makes. On a touch screen it taps, and the event says `touch: true`.
- A native control that is not visible, with exactly one visible label of its own, is clicked through that label. This is how a person ticks a styled checkbox. The event says `via: 'label'`, and reports say "clicked its label".
- After the click, Retest reads the control until it is as asked or the action budget runs out. It never clicks again. A control that took the click and stayed as it was fails `not_actionable`, with `details: { check: 'state', inputSent: true }`.
- `uncheck()` on a radio button fails `unsupported`. A person unchecks one by choosing another.
- On the Playwright driver, `setChecked(checked)` is `check()` when `checked` is true and `uncheck()` when it is false, with the same options, checks and reading after the click. Anything but true or false fails `usage`. Reports write it as `getByLabel('Newsletter').setChecked(true)`, and the event's `method` is `setChecked`. Retest's own drivers refuse it as `unsupported`, naming `extra.setChecked`: use `check()` or `uncheck()` there.

`scroll({ x, y })`:

- `x` and `y` are CSS pixels, positive right and down. Both missing or 0, or either not a finite number, fails `usage`.
- `locator.scroll` needs the checks a click does, and its `wheel` event must reach the element or something inside it. A `wheel` another element takes is stopped before it reaches that element, and the scroll fails `not_actionable`, naming that element. A wheel listener the page puts on the window in the capture phase hears it first, since Retest listens for the wheel only while a scroll is on its way. `page.scroll` has no checks.
- One wheel event carries the whole distance. The scroll passes once that event reached its element. It says nothing about how far the page moved, since smooth scrolling may still be going. The next action waits for its element to stand still.
- The distance is the CSS pixels the page scrolls, also on an emulated phone whose page is zoomed out to fit, and in a frame on such a page. Chrome reads a wheel's delta in CSS pixels from build 158.0.8111.0, and in the viewport's own pixels before it, so Retest sends an older build the distance times the page's zoom. It goes by the version the browser reports: Chrome's build, the Chromium build of an Electron app, and Microsoft Edge's major version.
- The page's own `WheelEvent.deltaY` is not the distance on such a page. For 60 pixels on a 412-pixel phone page zoomed out to 0.42, at a pixel ratio of 2.625, it read 22.9 in the page and in a frame of the page's own origin. In a frame of another site it read 60 on Chrome 158 and 25.2 on the builds before.
- On a touch screen, `scroll` still turns the wheel. It does not swipe.
- Retest listens for `wheel` only while a scroll is on its way, so the page scrolls as it always does.
- Every action already brings its element into view. Scroll only for what the page does on scroll, such as loading more items, or enabling a button once a text has been read to its end.

Reports write each of these as the test wrote it, with what the call leaves out: `getByLabel('Toppings').select(['Basil', { value: 'olives' }])`, `getByLabel('Newsletter').check(), clicked its label`, `getByTestId('agree').check(), already checked, sent nothing`, or `page.scroll({ y: 600 })`. A run recorded before select used the keyboard says `input: 'script'` on its selects, and reports say "set by script".

### Files

```ts
// Upload: an <input type="file">, visible or hidden, gets files by path or by content.
await page.getByLabel('Attachment').setInputFiles('./fixtures/report.pdf')
await page.getByLabel('Photos').setInputFiles(['./a.png', './b.png'])
await page.getByLabel('Notes').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', content: 'hello' })
await page.getByLabel('Attachment').setInputFiles([]) // clears the input

// A button that opens the file picker: the picker is caught, never shown.
const chooser = await page.fileChooser(() => page.getByRole('button', { name: 'Upload' }).click())
chooser.multiple // whether its input takes several files
await chooser.setFiles('./fixtures/report.pdf')

// Download: the action that starts it is wrapped, and the run folder keeps the file.
const download = await page.download(() => page.getByRole('link', { name: 'Export CSV' }).click())
download.suggestedFilename // 'tasks.csv'
const path = await download.path() // inside the run folder; read it with node:fs
await download.saveAs('./out/tasks.csv') // a copy, for the test's own checks
```

`setInputFiles(files)` gives an `<input type="file">` the files, in place of those it held:

- It takes a path, a file by content, `{ name, mimeType?, content }` or Playwright's `{ name, mimeType?, buffer }`, or a list of them. `content` is text, written as UTF-8, or bytes; `buffer` is bytes. An empty list clears the input.
- The files given by content in one call hold at most 50 MiB together, as Playwright allows. More fails `usage` before anything is sent, naming the size: "setInputFiles() takes files given by content of at most 50 MiB in one call, together, received 61.0 MiB. Write a larger file to disk and give its path." No file is cut short.
- A file's bytes go only to the file Retest writes for the browser. The action's event, the reports and the logs name the file and its size, never its bytes.
- A folder is refused by name, `usage`: "setInputFiles() received /work/tests/photos, which is a folder. Retest gives an input files, never a folder. Raw Playwright access has folder uploads: give the test { raw: true } and call page.raw()." 
- A path is read against the folder of the file that makes the call, as an import is. A path with no file at it fails `usage`, naming the path.
- Retest writes a file given by content to `uploads/<attempt>/` in the run folder, for the browser to read. It removes the folder when the test ends, and the test never learns the path.
- The input must be there and enabled. It need not be visible, since an upload input often hides behind a button. A missing or disabled input is waited for until the action budget runs out.
- A locator that finds a `<label>` gives the files to the input the label names.
- More than one match fails at once as `ambiguous`. An element that is not a file input fails at once as `not_actionable`, naming what it found. Two files for an input without `multiple` fail `usage`, and nothing is sent.
- The files go in through Chrome's own `DOM.setFileInputFiles`, as a choice in the picker does, through Firefox's `input.setFiles`, and on WebKit through `DOM.setInputFiles`, once the page is granted read access to them. The page hears the input's own `input` and `change` events.
- Chrome reads an empty list as a closed picker, which leaves the input as it was. So Retest clears an input from its own world, and the `input` and `change` events it fires have `isTrusted` false.
- Chrome types each file by the end of its name. A `mimeType` Chrome does not give the file fails `usage`, after the input took the file.
- Retest reads the files back as the page's `change` event found them. The action's event lists each in `files`, with its name, its size in bytes and its type.
- A page may empty or change the input in its own `change` handler, and the action still passes. The event then lists what the input holds afterwards in `kept`.
- `getByLabel` finds a file input only through its label, never by the browser's own button text. A hidden input is left out, so find it by test id or CSS.

`page.fileChooser(action, { timeout? })` catches a file picker:

- Every Chrome, Firefox and WebKit page catches each file picker it opens, so no picker is ever shown. Firefox closes each one as it opens, so on Firefox the page hears the input's `cancel` before the files arrive.
- The wait starts before `action` runs and lasts its own `timeout`, or the page's default time, or else the action budget. Once `action` is done, it gives the picker that opened.
- `chooser.multiple` says whether the picker's input takes several files. `chooser.setFiles(files)` takes what `setInputFiles` takes, and is an action of its own.
- No picker in that time fails `timeout`. A picker that belongs to no input, as `showOpenFilePicker()` opens, fails `unsupported`. An action that fails gives `fileChooser` its own failure.
- A page waits for one picker at a time.
- A picker the test did not wait for fails the action that opened it, as `not_actionable`, with `details.picker: 'file'`. Retest closes it, so the page hears `cancel` and stays usable. WebKit tells the page nothing of such a picker, so a WebKit page hears no `cancel`, and stays usable.
- That failure says how to wait for a picker. In an agent session or a Playwright test file, it says files cannot be given there.
- A picker an input in a frame of the page's own site opens is caught too. Retest reads that input from its own world, so the page's scripts cannot change what it reads.
- A picker that opens after its action answered, as from a timer, fails the next action on that page. That action sends nothing.
- A picker that opens after the test's last action fails the test once its body ends (R8 nothing-unasked). Retest asks each page once, as the body ends, what it opened that nobody waited for. The failure is `not_actionable`, placed at the last action, with `details.rule: 'R8'` and `details.picker: 'file'`, in the rule's form: "Refused: R8 nothing-unasked", then "The page opened a file picker after the test's last action, and nothing was waiting for one. Retest closed the picker.", then how to wait for a picker. This holds on every web driver.

`page.download(action, { timeout? })` waits for a download:

- Each download in a Chrome, Firefox or WebKit session is saved in the session's folder, `artifacts/<attempt>/<app>/downloads/`, under the name the page suggested.
- In that name, each run of characters other than letters, digits, `.`, `_` and `-` becomes one `-`. A name the folder already holds gets `-2`, `-3` and so on before its extension.
- The wait starts before `action` runs and lasts its own `timeout`, or the page's default time, or else the action budget. Once `action` is done, it gives the download that began. No download in that time fails `timeout`.
- The download may begin in the page, in any of its frames, frames of other sites included, or in a page it opened, as a link with `target="_blank"` does, and that page's frames.
- A download another page of the session begins is saved and recorded too, but `page.download` never takes it.
- `download.suggestedFilename` is the name the browser suggested, with every secret replaced by its placeholder.
- `download.path({ timeout? })` waits until the file is saved, for its own `timeout`, or the page's default time, or else the navigation budget. It gives the file's absolute path.
- `download.saveAs(path)` waits the same way, then copies the file to `path`, read against the calling file's folder. It makes the folders it needs. The run folder keeps its own copy.
- A download the browser stops, as when the server breaks off, fails `path()` and `saveAs()` as `not_actionable`. On Chrome and WebKit the failure says how many bytes arrived; Chrome gives no reason of its own, and WebKit's reason follows in its own words. Firefox says neither how much arrived nor why, and the failure says so. Retest keeps no file for it.
- A download no test waits for is saved and recorded all the same.
- A download whose file holds the value of a secret is not kept. Retest removes the file and records the download as `withheld`. `path()` and `saveAs()` fail `unsupported` and say why.

Each download writes one `download` event when it ends. A download still on its way when its test ends is recorded as `unfinished`. The event names the suggested name, the address it came from as its origin and path, and its `state`. `startedIn` is `popup` for a download a page it opened began, and `other` for one another page began. A saved download adds its `path` in the run folder and its `size`; a withheld one adds its `size` and its `failure`; a stopped one adds the bytes that arrived and its `failure`. A file's content never reaches an event. `inspect --test` and the HTML report show each download among the steps, and the report links each saved file under Downloads, also for a test that failed.

On Chrome, Firefox and WebKit, `setInputFiles`, `fileChooser` and `download` all work, with the differences [the Firefox section](#firefox) and [WebKit](#webkit) list. An Electron app's window takes all three as a Chrome page does, and [Electron apps](#electron-apps) says what the app's main process changes about its downloads. All three were run on Chrome on macOS, on Firefox 158.0.1 and WebKit build 2359 on macOS on Apple silicon, and on Electron 44.5.1 on macOS.

### Dialogs and popups

```ts
// A dialog the action opens: an alert, a confirm, a prompt or a beforeunload confirmation.
const dialog = await page.dialog(() => page.getByRole('button', { name: 'Delete' }).click())
dialog.type // 'alert' | 'confirm' | 'prompt' | 'beforeunload'
dialog.message // the text the page showed
dialog.defaultValue // a prompt's default, else ''
await dialog.accept() // or dialog.accept('Ada') for a prompt, or dialog.dismiss()

// A page the action opens: a link with a target, window.open, a sign-in popup.
const terms = await page.popup(() => page.getByRole('link', { name: 'Terms' }).click())
await expect(terms.getByRole('heading', { name: 'Terms' })).toBeVisible()
await terms.getByLabel('Email').fill('alice@example.com')
await terms.close()
```

`page.dialog(action, { timeout? })` gives the next dialog the page opens:

- Retest arms the page before `action` runs, and gives the dialog as soon as it opens.
- A dialog holds the page, so the action is still waiting when `page.dialog()` resolves. Await `page.dialog()` first, then `dialog.accept()` or `dialog.dismiss()`. Each resolves once the dialog is answered and the action is over. When the action failed, it fails with the action's own failure.
- `accept(text)` answers a prompt with the text. With no text, a prompt is answered with its default, as OK does. Text for any other dialog fails `usage`. `dismiss()` is Cancel, so a prompt gives `null`.
- Answer each dialog once. A second answer fails `usage`.
- The wait lasts its own `timeout`, or the page's default time, or else the action budget. No dialog in that time fails `timeout`: "No dialog opened within 500 ms." An action that fails first gives `page.dialog()` its own failure.
- While a dialog the test was given is open, any other command to that page fails at once as `not_actionable`, and sends nothing. An action whose time runs out on the open dialog fails `timeout`, and says why.
- A test that returns with such a dialog still open fails `not_awaited`, naming the line of its `page.dialog()`. Retest dismisses the dialog before it takes the failure screenshot.
- The text is page text: every value the run hides is replaced in it.

Two dialogs in a row take two waits, the second around the first one's answer:

```ts
const first = await page.dialog(() => page.getByRole('button', { name: 'Import' }).click())
const second = await page.dialog(() => first.accept())
await second.accept()
```

A `beforeunload` dialog comes from `goto`, `reload`, `goBack`, `goForward` and `close()`. Chrome asks it only of a page that has had a click; a page nobody clicked leaves without asking. Accepted, the page leaves. Dismissed, the page stays where it was, and the command fails `not_actionable`: "Retest could not open …: its beforeunload dialog was dismissed, so the page stayed where it was."

A dialog nothing waited for is answered by Retest at once, so the page stays usable. It is dismissed, and a `beforeunload` dialog is accepted, so the navigation the test asked for happens. The action it opened during fails `not_actionable`, naming the dialog and its text: "The page opened a confirm dialog that says "Delete this task?" while Retest tried to click getByTestId('delete'). Retest dismissed it. To answer it, wrap the action in page.dialog()." An action that failed of its own accord keeps its own failure, and the dialog follows it in a sentence of its own: "… The page also opened an alert dialog that says "Saved", and Retest dismissed it." A dialog that opens while no action runs, as from a timer, fails the test the same way. No dialog is ever answered as a pass. A dialog answered before the test's first command, as an Electron app's alert at start, is written down and fails nothing: no action of the test opened it.

`page.popup(action, { timeout? })` gives the next page the page opens, by `window.open`, a link or a form with a target:

- Retest arms the page before `action` runs. It takes the first page the page opens after that.
- Chrome and WebKit hold the new page before its first document. Retest sets it up as it sets up every page, with the input guard, then lets it run. Firefox cannot hold a page; there, Retest's script, its events and the viewport are set up for every page of the opener's user context before the popup opens. So a sign-in popup that sends itself on at once is followed from its first page.
- `page.popup()` resolves once the popup's first document has arrived and the action is over. The wait lasts its own `timeout`, or the page's default time, or else the action budget. No page in that time fails `timeout`. An action that fails first gives `page.popup()` its own failure.
- The popup is a page of its own: every command, read and check works on it, and so do its own dialogs and popups. It has the emulation of the page that opened it.
- The page that opened it keeps its place, so an action on `page` still acts on `page`. Retest keeps every Chrome page focused as far as its own scripts can tell, so a window in front of it stops nothing. On Firefox each popup opens in a window of its own, so its opener stays shown.
- A page opened while nothing waited is no popup of the test, and Retest still sets it up and keeps it. A dialog it shows is answered as above and told as its opener's: "A page this page opened showed an alert dialog that says "Welcome" while no action was running. Retest dismissed it." It closes with the page that opened it. A later wait takes only a page opened after it began. A `window.open` into a window it opened before reuses that window, which is no new popup.
- `popup.close()` closes the popup and waits for it to go, after its `beforeunload` handlers run. Answer their dialog with `popup.dialog(() => popup.close())`. A `beforeunload` dialog nothing waited for is accepted, so the popup closes, and the close fails as any action with such a dialog does. `close()` on one of the test's own pages fails `usage`: those close when the test ends.
- A popup that closes itself is written down as `popup.closed`. A command to it after that fails `not_actionable`: "This page closed itself, so Retest sent nothing to it." A command after `close()` fails `usage`. A popup whose browser was lost did not close itself: its commands fail `session_lost`, as the opener's do.
- A popup is named after the page that opened it: `web/popup-1`, then `web/popup-2`, and `web/popup-1/popup-1` for a popup's own. Its session id is `<attempt>:web/popup-1`. It follows the capture rules of the app that opened it, and a secret is typed on it only on the origins the secret allows.
- When the test fails, each popup still open gets a failure screenshot of its own, named by its app. Retest closes every popup as the test ends, before the page that opened it.
- A popup is not recorded, and its console and network are not captured: those cover the pages the test began with. Its diagnostics are `unavailable`, "popups are not captured". In a run that records its app, it has a recording that never began, whose gap says the same, so the attempt's evidence is partial, never complete.
- A test that is stopped or ends stops its waits for a dialog or a popup. A popup that opens after that is closed, and is no page of the test.

#### Waiting before the action: `page.waitForEvent()`

On the Playwright driver (`RETEST_DRIVER=playwright`), a test can start waiting for a dialog, a popup, a file picker or a download before the action that opens it, as Playwright's `page.waitForEvent()` does:

```ts
// A dialog: start the click, take the dialog, answer it, then let the click end.
const shown = page.waitForEvent('dialog')
const deleting = page.getByRole('button', { name: 'Delete' }).click()
const dialog = await shown
await dialog.accept()
await deleting

// A popup, a file picker or a download: wait, act, then take it.
const opened = page.waitForEvent('popup')
await page.getByRole('link', { name: 'Terms' }).click()
const terms = await opened

const [help] = await Promise.all([page.waitForEvent('popup'), page.getByRole('button', { name: 'Open help' }).click()])
const picking = page.waitForEvent('filechooser')
await page.getByRole('button', { name: 'Upload' }).click()
await (await picking).setFiles('./fixtures/report.pdf')
const downloading = page.waitForEvent('download')
await page.getByRole('link', { name: 'Export CSV' }).click()
const download = await downloading
```

- It takes `'dialog'`, `'popup'`, `'filechooser'` or `'download'`, and gives what `page.dialog()`, `page.popup()`, `page.fileChooser()` and `page.download()` give. Any other of Playwright's page events fails `unsupported` by name. [Raw Playwright access](#raw-playwright-access) has them.
- Several waits for a popup may be armed at once (C-089). Each takes its own page, in the order the pages open: the oldest wait takes the first page an input after it began let through, the next wait the next page. A window with no input of Retest's behind it is still closed, and the oldest wait fails for it (R8). Playwright gives every such wait the same page; Retest gives each a page of its own, since each is a page of the test by its own name.
- Retest arms the page the moment the wait is set up. The wait holds no app, so the action after it is no second command, and `Promise.all` with the action works.
- The wait lasts the action budget, or a shorter `{ timeout }`, from the moment it is set up. No dialog, page, picker or download in that time fails `timeout`.
- A dialog holds the page, so the click that opened it is still running when the wait gives the dialog. Start the click without awaiting it, answer the dialog, then await the click. `dialog.accept()` and `dialog.dismiss()` resolve once the action that was running is over too. Awaiting the click first waits for the dialog the test holds, and the click fails `timeout`, naming the dialog.
- A wait the test never awaits fails `not_awaited`: "page.waitForEvent('dialog') on line 7 was never awaited. Add await before it."
- It takes no predicate, as a function or as `{ predicate }`, and fails `usage` with rule R6 for one: the next one the page opens is handed over, and a check on the page decides the test. [Raw Playwright access](#raw-playwright-access) has a predicate.
- A wait for one thing is no wait for another. A dialog or a file picker nothing waited for fails the action that opened it, as above (R8), whatever else the test waits for.
- `page.on()`, `page.once()` and `page.off()` fail `unsupported` with rule R8: a listener in the test's process could answer a dialog or a file picker with no failure. [Raw Playwright access](#raw-playwright-access) has them.

On Retest's own drivers, `page.waitForEvent()` fails `unsupported` by name, and says which wrapping form to write instead: "page.waitForEvent('dialog') runs on the Playwright driver, and this page runs on Retest's own driver. Wrap the action that opens it instead: page.dialog(() => button.click())."

Each dialog that closed writes a `dialog` event: its kind in `dialog`, its text in `message`, cut to 300 code units, `answer` (`accepted` or `dismissed`), and `by`, `test` or `retest`. A prompt accepted with text adds `typed`, the count of its characters, never the text. Opening a popup writes `popup.opened`: `session` names the page that opened it, `popup` the popup's app, `popupSessionId` its session, and `url` and `title` its first page. A first page that sends the browser on before its title can be read has no title. `inspect --test` and the HTML report show both among the steps, and name the app of every row in a test that was given a popup, so a popup's steps read as its own.

On Firefox and WebKit, `page.popup()` and `close()` work as above, and `page.dialog()` fails `unsupported`, naming the engine: a dialog holds the page, and a popup's `beforeunload` dialog fails its `close()` by name. On WebKit, a dialog a popup nothing waited for shows is not answered, and holds the pages of its web process. [Firefox](compatibility/firefox.md) and [WebKit](compatibility/webkit.md) say how. An Electron app's window hands its dialogs over as a Chrome page does, and `page.popup()` gives it the windows the app opens, from a window's document or from the app's main process, with the differences [Windows the app opens](#windows-the-app-opens) names: a window the main process makes is given by when it opened, and one window of an app waits at a time. Dialogs and popups were run on Chrome on macOS, dialogs and popups on Electron 44.5.1 on macOS, and popups on Firefox 158.0.1 and WebKit build 2359 on macOS on Apple silicon.

### Drag and drop

```ts
// A card the page lets you drag (draggable, dragstart, drop): its drop handler reads what the drag carries.
await page.getByText('Write release notes').dragTo(page.getByTestId('done-column'))
// A list that follows the mouse itself, with more steps for one that wants to see the mouse travel.
await page.getByTestId('handle').dragTo(page.getByTestId('slot-3'), { steps: 10 })
```

`locator.dragTo(target, { steps?, timeout? })` drags the element onto the element `target` finds:

- Both must be ready before anything is sent. The element passes the checks a click does: visible, stable, enabled and not covered. The target must be visible, stable and not covered at its centre. Both must be in the viewport together, since Retest does not scroll while it drags.
- A locator that finds nothing is waited for until the action budget runs out, then fails `not_found`, naming it. Two matches fail at once as `ambiguous`. A covered target fails `not_actionable`, naming what covers it. In each case, nothing is sent.
- Retest presses the mouse at the element's centre, and the guard checks the press as it checks a click's. When another element takes the press, Retest stops the press and its release before the page hears them, and the drag fails `not_actionable`, naming that element.
- The mouse then moves in `steps` positions, 5 unless given, along a straight line to the target's centre, read again once the press is in. The button is held on every move, so a page that follows the mouse itself, such as a sortable list or a canvas, sees the drag. The mouse is released at the target's centre.
- Chrome does not run an HTML drag (`draggable`, `dragstart`, `drop`) from mouse input a test sends. When the page begins one, Chrome hands it to Retest, which carries it on with the browser's drag events, `dragenter` and `dragover`, to a `drop` at the target. The page's `drop` handler reads the drag's `dataTransfer`, and the dragged element hears its `dragend`. As in a person's drag, no mouse release follows the drop: the page hears no `pointerup` or `mouseup`.
- Retest hears the page's `dragstart` before any of the page's own listeners, so a page that stops its propagation still has its drag carried on.
- A drag event goes to the element at its point. When another element covers the target's centre at the drop, Retest cancels the drag, and it fails `not_actionable`, naming that element. A mouse drag is released whatever is at the point, since a page that follows the mouse often draws what it drags there.
- The page may move the target while the mouse travels. Just before the drop, Retest reads the target again, and moves once more to its centre if it moved.
- A target that left the page by then gets no drop. Retest cancels an HTML drag, and releases a mouse drag where the moves ended, which the page may take as a drop. The drag fails `not_actionable`, says which it did, and has `details.inputSent: true`.
- Once the press is in, a drag whose time runs out fails `timeout` with `details.inputSent: true`, as a click does. Retest then cancels an HTML drag the browser still holds, and the page hears its `dragend` with no drop. A mouse drag gets its button released where the mouse is. Either way the page takes input again.
- `steps` is a whole number from 1 to 100. Anything else fails `usage`.
- A drag from or to an element in a frame, and a drag on a page that emulates a touch screen, fail `unsupported`.

Each drag is one step, written as the test wrote it: `getByText('Write release notes').dragTo(getByTestId('done-column'))` in the events, the HTML report and `inspect`. The action's event has `drag`: the target, the steps when the test gave them, and, once it dropped, `through`, `mouse` or `drag-events`. Reports add "through drag events" to an HTML drag.

On Firefox and WebKit, `dragTo` fails `unsupported`, naming the engine. An agent session does not send it. Drag and drop was run on Chrome on macOS, and on Electron 44.5.1 on macOS.

### Matchers

Locator matchers look again until they pass or the assertion budget runs out. They never repeat an action. Await them. Retest's own process makes each check: the test file's process sends the matcher and its time, and Retest's process looks, judges each look, looks again and writes the result. The page tells Retest when its document changes, so a look follows a change as soon as 50 ms have passed since the previous look; without a change, looks come 50, 100 and 250 ms apart, then every 500 ms.

- `toBeVisible()`: exactly one match, and it is visible.
- `toBeHidden()`: nothing matches, or the one match is hidden. Several matches fail `ambiguous`, hidden or not.
- `toBeChecked()`: exactly one match, a checkbox, a radio button or an element with a checkable role, and it is checked. `aria-checked="mixed"` is not checked. On the Playwright driver it is read as Playwright's checks read it: the match, or the button, checkbox or radio it is inside, or the control its `<label>` names, so `expect(page.getByText('I agree')).toBeChecked()` reads the box that label is for. The checkable roles are Playwright's: a checkbox, a switch, a radio, an option, a tree item and their menu kinds, an element's own role included, such as an `<option>`'s. On Retest's own drivers the match itself is read, with the role its `role` attribute gives, as in 0.5.2.
- `toBeEnabled()` and `toBeDisabled()`: exactly one match, and it is enabled, or disabled. On the Playwright driver, disabled is read as Playwright's checks read it. The match, or the button, checkbox or radio it is inside, or the control its `<label>` names, is a native control that is disabled: on its own, in a disabled `<optgroup>`, or in a disabled `<fieldset>` outside its legend. Or its role takes `aria-disabled`, such as a button, a link, a checkbox, a text box, a tab or an option, and the nearest `aria-disabled` on it or an ancestor is `true`. So a plain `<div>` inside an `aria-disabled` container is enabled, and the text inside a disabled button is disabled. On Retest's own drivers, as in 0.5.2, the match itself is read, and its nearest `aria-disabled` counts whatever its role. Actions check only the native disabled state, so a click still goes to an element that `aria-disabled` alone marks.
- `toHaveText(text)`: exactly one match, whose whole text equals `text`, or matches a `RegExp` anywhere.
- `toHaveText([...texts])`: the matches, hidden ones included, have exactly these texts, in document order. The list may hold strings and `RegExp`s.
- `toContainText(text)`: exactly one match, whose text holds `text`, case and all, or matches a `RegExp` anywhere.
- `toContainText([...texts])`: each text is held by a match, in order, each by a later match than the one before, as Playwright's does. The matches may be more than the texts, hidden ones included.
- `toHaveCount(n)`: exactly `n` matches, visible or not.
- `toBeAttached()`: exactly one match. With `{ attached: false }`, nothing matches.
- `toHaveValue(value)`: exactly one field matches, and its whole value is exactly `value`, or matches a `RegExp` anywhere. On the Playwright driver a match inside a `<label>`, that is not itself a field, a button, a link or a checkable control, reads the value of the control the label names, as Playwright's does: `expect(page.getByText('Title')).toHaveValue('Release')` reads the field that label is for. On Retest's own drivers such a match is not a field, as in 0.5.2.

Nine more matchers read one more fact of the one match. They run on the Playwright driver, which reads each fact in Playwright's own world, in the same step as the rest of the look, so a page's own scripts cannot change what Retest reads. On Retest's own drivers, and on a native app, each fails as `unsupported` before any look, naming the matcher, as in `expect(getByLabel('Title')).toBeFocused() runs on the Playwright driver, and this page runs on Retest's own driver.` An `observation` event keeps its shape and never holds the fact; the assertion's `actual` says what it was.

- `toBeEditable()`: the match takes typing, as Playwright's reads it: an `<input>`, `<textarea>` or `<select>` without `readonly`, an element whose role takes `aria-readonly` without `aria-readonly="true"`, or editable content, that is not disabled. The match, or the button, checkbox or radio it is inside, or the control its `<label>` names, is read. Any other element is neither editable nor read only, and passes neither way. With `{ editable: false }`, the match is disabled or read only. The failure says which.
- `toBeEmpty()`: an `<input>` or `<textarea>` with no value, or any other element whose `textContent` is only spaces.
- `toBeFocused()`: the match is the active element of its document or shadow root, and its document has the focus.
- `toBeInViewport()`: the viewport shows some of the match, or with `{ ratio }`, from 0 to 1, at least that part of it. Retest works out at once what an IntersectionObserver gives Playwright: the match's box, cut by each element whose overflow it is inside of and that does not show it, then by the viewport. Inside a frame, it is cut by the frame's viewport, then by the part of the frame its page shows, and so on up to the top page's viewport, so a button in a frame below the fold is outside the viewport, as a person sees it. Each part is read in Playwright's own world, in the document it belongs to. An element with no box shows none of itself. One of no size shows all of itself when it is inside. `.not.toBeInViewport()` passes when nothing matches.
- `toHaveAttribute(name)`: the match has the attribute. `toHaveAttribute(name, value)`: the attribute's whole value is exactly `value`, or matches a `RegExp`, with `{ ignoreCase }` as for text. Nothing is trimmed. A match without the attribute fails, so `.not.toHaveAttribute(name, value)` passes on it. The `value` attribute of a password field is never read (R1), since a page can keep what was typed there: a check of its value passes neither way and says so. Its presence is read.
- `toHaveClass(expected)`: the match's whole class attribute is exactly `expected`, or matches a `RegExp`. `toHaveClass([...])`: the matches have exactly these class attributes, in order.
- `toHaveCSS(name, value)`: the computed value of the CSS property `name` is exactly `value`, or matches a `RegExp`, as `getComputedStyle` gives it, such as `rgb(185, 28, 28)` for a colour.
- `toHaveId(id)`: the match's id is exactly `id`, or matches a `RegExp`.
- `toBeLoaded()`: the match is an image a person sees loaded: an `<img>`, or the `<img>` of a `<picture>`, whose request ended with a picture of some size, and which the page shows. A broken image fails, as does one that asks for no picture. One still loading passes neither way until its time runs out, and so does one the page does not show. An image the page loads only near the viewport, with `loading="lazy"`, has not loaded while it is far from the viewport, so it passes neither way too, and `.not.toBeLoaded()` never passes on a lazy image that might load fine once a person scrolls to it. Scroll to it first, as `page.scroll({ y: 2000 })`, then check it. Retest reads the image's `complete`, `naturalWidth`, `naturalHeight`, `currentSrc` and `loading` in Playwright's own world, so a page that redefines them for its own scripts changes nothing. An `<input type="image">`, an SVG `<image>`, a CSS background image and any other element are refused by name at once, as `unsupported`. `.not.toBeLoaded()` passes once the image is broken or asks for no picture.

```ts
await expect(page.getByRole('img', { name: 'Linen napkins' })).toBeLoaded()
```

  Its failures say what the image did: "getByRole('img', { name: 'Linen napkins' }) is broken: its picture's request ended with nothing to draw.", "… is still loading its picture.", "… has not started loading its picture: it loads lazily, once it is near the viewport. Scroll to it first.", "… asks for no picture: it has no source.", or "… shows its picture as a CSS background image, which toBeLoaded does not read. It reads an <img>, or the <img> of a <picture>."

A string in `toHaveText`, `toContainText` and `toHaveTitle` is compared as Playwright's checks compare it: zero-width spaces and soft hyphens are dropped on both sides, both ends are trimmed, and each run of spaces or line breaks reads as one space. Case counts. A `RegExp` meets the text as the page has it, spaces and line breaks included, as Playwright's does. `toHaveValue` compares exactly. Retest 0.5.2 kept zero-width spaces and soft hyphens, and tried a `RegExp` on the folded text, so `/^Saved \d tasks$/` passed on `Saved   3 tasks`. Write `/^Saved\s+\d tasks$/` for that page now. An observation lists at most 100 matches, so `toHaveText([...])` cannot pass when more match.

A matcher about one element fails `ambiguous` on the first look that finds several, as Playwright's do, and is not looked at again: every matcher above but `toHaveCount` and `toHaveText([...])`, each after `.not` too, the layout matchers and `toHaveScreenshot` of an element. Its failure says how many matched. Retest 0.5.2 kept looking until the time ran out.

The page has two matchers of its own, which look again in the same way:

- `expect(page).toHaveURL(url)`: the page's whole address, query and fragment included, equals `url`, as Playwright compares it. A relative URL resolves against the app's base URL. A `RegExp` is searched for anywhere in the whole address.
- `expect(page).toHaveTitle(title)`: the page's whole title equals `title`, compared as `toHaveText` compares a string, or matches a `RegExp` anywhere in the title as the page has it. On Firefox and WebKit, a look while another document is on its way has no title, and passes neither way.

Both read the address and the title as the page has them, up to 65,536 characters each, with every secret value replaced by its placeholder. A page that holds more than that passes neither way. A negation also fails when the part it compares holds a placeholder, since Retest cannot tell what the page showed there; the failure says it could not judge.

The parent judges each passed page matcher on the look it names, as it judges a locator matcher. A look at the page has no `observation` event of its own: the assertion names it in `observationId` and records the page it read in `pageUrl`, the whole redacted address, and `pageTitle`, cut to 300 code units. Navigation events keep the origin and path only.

`.not` before a locator or page matcher passes only on a look that shows the opposite, as in `await expect(page.getByRole('dialog')).not.toBeVisible()`:

- No element is the opposite only where the matcher says so. `.not.toBeVisible()` passes when nothing matches, as Playwright documents, and so do `.not.toHaveCount(n)` and `.not.toHaveText([...])`, since no match is another count and other texts. Every other negation needs exactly one element: `.not.toHaveText('Draft')` on none fails `not_found`, and on several fails `ambiguous`.
- `.not.toBeHidden()` passes once exactly one element matches and it is visible. No match fails `not_found`, and several fail `ambiguous`.
- A check that passes because nothing matches cannot tell an element the page never showed from a locator that finds nothing, such as a misspelt test id. It still passes. When no look of the test's attempt had found an element for that locator by then, its `assertion.passed` says `neverMatched: true`, `result.json` counts such checks in `neverMatchedChecks`, and the human report prints one line, such as `No match  1 check passed with a locator that matched nothing in its test`. To prove such a locator, check it once in the same test where the element is there, before the check that it is gone, as in `await expect(banner).toBeVisible()` after the action that shows it.
- An element that cannot have the state passes neither way: `.not.toBeChecked()` on a paragraph fails, as `toBeChecked()` does.
- `.not.toBeAttached()`, `toBeAttached({ attached: false })` and `.not.toBeInViewport()` pass when nothing matches, as Playwright's do.
- Events and reports write a negated matcher as `not.toBeVisible`.

Every locator and page matcher takes `{ timeout }` in milliseconds, as in `toBeVisible({ timeout: 2000 })`. It sets that check's time, shorter or longer than the assertion budget, as Playwright's does, and never more than the test has left. `page.setDefaultTimeout()` leaves checks alone, as Playwright's leaves `expect` alone. The event records the time the assertion had in `timeoutMs`.

The options Playwright's checks take, each judged by Retest's own process:

- `{ ignoreCase: true }` on `toHaveText`, `toContainText`, `toHaveAttribute` with a value, and `toHaveURL`: a string is compared in any case, and a `RegExp` gets the `i` flag. `{ ignoreCase: false }` takes the `i` flag off a `RegExp`. Without it, text is whole and case-sensitive (R9).
- `toBeVisible({ visible: false })` is `toBeHidden()`. `toBeChecked({ checked: false })`, `toBeEnabled({ enabled: false })`, `toBeEditable({ editable: false })` and `toBeAttached({ attached: false })` check the opposite state. Each keeps its own name in events, and its expected value says the state it checked, such as `unchecked`.
- `toHaveURL(new URLPattern({ pathname: '/tasks/:id' }))` tests the page's whole address, part by part. The pattern crosses to Retest's own process as its parts, so an `ignoreCase` given when it was made is not carried, and `{ ignoreCase }` beside it is refused by the type check. So that a lost `ignoreCase` never decides a check, an address that matches the pattern only in another case, such as `/Login` for `{ pathname: '/login' }`, passes neither way, with or without `.not`, and the failure says so. To compare in any case, pass a `RegExp` with the `i` flag.

What stays out is refused by name, as `unsupported`, and each refusal says what to write instead: the nearest check Retest has, or a read of the fact checked with a value matcher, which is the test's own check and does not count as a check of the page (R2). The options `useInnerText`, `indeterminate` and `pseudo`, and the matchers `toContainClass`, `toHaveJSProperty`, `toHaveRole`, `toHaveAccessibleName`, `toHaveAccessibleDescription`, `toHaveAccessibleErrorMessage`, `toHaveValues` and `toMatchAriaSnapshot`, as in `toHaveRole is not in Retest. Find the element by its role with getByRole() and check it with toBeVisible().` `toHaveURL()` with a function fails as `usage` with rule R6: only Retest's own process judges the page, on an address it read itself. The type check refuses each of them too.

Five layout matchers measure where the page draws an element. Each names a layout problem and passes while the page shows it, so `.not` passes once the problem is gone. A test that a layout bug stays fixed uses `.not`:

```ts
await expect(page.getByRole('button', { name: 'Save' })).not.toOverlap(page.getByRole('link', { name: 'Help' }))
await expect(page.getByTestId('price')).not.toOverflowViewport()
await expect(page.getByRole('heading')).not.toHaveClippedText()
await expect(page).not.toScrollHorizontally()
await expect(page.getByTestId('card-title')).not.toBeMisaligned('top')
```

- `toOverlap(other)`: exactly one element matches each locator, and their visible boxes share more than 4 pixels both across and down. A control inside a field, such as a button that clears a search, never overlaps it. The two locators must find two separate elements: an element and one inside it pass neither way. `other` is a locator of the same page.
- `toOverflowViewport()`: exactly one element matches, and its visible box ends more than 1 pixel past the right edge of the viewport. It measures the right edge only.
- `toHaveClippedText()`: exactly one element matches, and a container that hides its overflow cuts off more than 4 pixels of its words, or of the words of one of the first 200 elements inside it. An element that shows no words passes neither way.
- `expect(page).toScrollHorizontally()`: the document is more than 1 pixel wider than the viewport without its scrollbar, and the page does not hide what runs past it.
- `toBeMisaligned(edge, { with })`: the elements are out of line: the line `edge` names spreads over more than 4 pixels from the first element to the last. `edge` is `'left'`, `'right'`, `'top'` or `'bottom'` for an edge of each element's box, `'center'` for the line through its middle across, where `text-align: center` puts text, or `'middle'` for the line through its middle down, where `vertical-align: middle` puts it. The elements are every match of the locator, and every match of each locator in `with`, a locator or a list of them on the same page: `expect(page.getByText('Linen napkins')).not.toBeMisaligned('top', { with: page.getByText('Cotton towels') })`. There must be at least two, at most 50 for each locator, and each must be shown; otherwise it passes neither way. The box is the one the page lays the element out in, its client rect, whatever cuts part of it from view. It measures on the Playwright driver; Retest's own drivers refuse it by name.

How a layout look measures:

- An element is shown when it is inside the body, neither it nor any element around it has `display: none` or an opacity of 0, its own `visibility` is `visible`, and at least 2 pixels of it show each way. Each element a layout matcher measures must be shown: one that is missing, hidden or matched more than once passes neither way, so it is never read as the problem or as its absence.
- An element's visible box is its client rect, cut down along each axis by every element around it whose overflow on that axis is not `visible`. The body cuts nothing. A fixed element stands on the viewport, so nothing above it cuts it.
- Words are cut off only along an axis whose overflow is `hidden` or `clip`, never by a container that scrolls, and never by one that shortens its text on purpose with `text-overflow: ellipsis` or a line clamp. An element that hides its own overflow cuts off its words by how far they run past it.
- The edge is the viewport's width without its scrollbar. The page hides what runs past it when the root's `overflow-x` is `hidden` or `clip`, or the body's is while the root's is `visible`.
- 1 pixel past an edge is what rounding alone reaches, so it never counts.

A failure names what was measured, in CSS pixels, and the viewport's width: "getByTestId('save') and getByTestId('help') overlap: they share 32 by 32 pixels at 390 pixels wide.", "getByTestId('price') ends 14 pixels past the right edge at 390 pixels wide.", "A container cuts off 14 pixels of the words in getByRole('heading') at 390 pixels wide.", "The page is 404 pixels wide and scrolls 14 pixels sideways at 390 pixels wide." or "The 3 matches of getByTestId('card-title') are out of line: their tops spread over 8 pixels, and match 2 of getByTestId('card-title') sits 8 pixels below the middle of them at 1280 pixels wide." When a scrollbar takes part of the width, the sentence gives the width without it too. The assertion event records the measurement in `layout`, to a tenth of a pixel: the viewport's size, the edge, and `shared`, `pastEdge`, `cut` or `documentWidth`. A `toBeMisaligned` assertion records the viewport's size and the edge there, and its spread in `actual`. A layout look has no `observation` event of its own: the assertion names it in `observationId`, and the parent judges the assertion on that look, as it judges every locator matcher.

Layout matchers measure Chrome and Chromium pages. They were run on Chrome on macOS, at emulated widths. On Firefox, on WebKit and on a native app they fail as `unsupported`.

Value matchers check at once. They are the ones Playwright Test has, and `.not` turns each around, as in `expect(tags).not.toContain('archived')`. A value check is the test's own: it never looked at the page, so a test whose only checks are value checks passes with R2's warning. A value matcher given a locator, a page or a promise is refused, as `expect(promise)` is; so are `.resolves` and `.rejects` (R2).

- `toBe(expected)` compares with `Object.is`.
- `toEqual(expected)` compares deeply as Playwright Test's does: primitives by `Object.is`, so `NaN` equals `NaN` and `0` is not `-0`; objects and arrays by their own enumerable keys, symbols included, whatever their class, with a key set to undefined, or an array's hole, read as no key at all; `Date` by its time, two invalid ones unequal; `RegExp` by its source and flags; `URL` by its address; an `Error` by its message; `Map` and `Set` by their members in any order, an object key found by an equal one; `URLSearchParams`, `Headers` and other iterables item by item; boxed primitives by their value; typed arrays item by item. A cycle equals only a cycle of the same shape.
- `toStrictEqual(expected)` compares as `toEqual` does, and also as Playwright Test's: a key set to undefined counts, both values are made by the same class, arrays keep the same length and holes, and typed arrays compare by their bytes.
- An instance of a class is compared by its own keys, as in Playwright: private fields and state held in closures are not compared, so compare the values the class exposes when that state matters.
- Where Playwright's own answer is broken or meaningless, both refuse the value by name, as `unsupported`, and say what to compare instead: "toEqual does not compare a Blob in Retest: toEqual in Playwright finds any two Blobs equal, since what a Blob holds is not in its keys. Compare its text, such as expect(await blob.text()).toBe('Saved')." The refused values are exactly these: an `ArrayBuffer` or a `DataView`, which Playwright's `toEqual` finds always equal and its `toStrictEqual` throws on; a `SharedArrayBuffer`, which Playwright finds always equal; a `Promise`; a `WeakMap`, `WeakSet` or `WeakRef`; a `Blob` or a `File`; two errors with one message that differ in their cause or fields, such as a status, which Playwright would call equal; and two `Set`s or `Map`s equal one way only, where Playwright's answer turns on which value it is given first. `toContainEqual`, `toHaveProperty`, `expect.poll(…).toEqual()` and `toMatchObject`, for each value it compares whole, use the same comparison and the same refusals. The same object compared with itself is always equal.
- `toContain(item)` looks in a string for the text, or in an array, a set or another iterable for the item, by SameValueZero.
- `toContainEqual(item)` looks in an array or another iterable for an item equal to `item`, as `toEqual` compares.
- `toMatch(pattern)` tests a string against a `RegExp`, or looks in it for a string.
- `toMatchObject(object)` checks that the value holds every key of `object`, each value matching in turn: an object by its own keys again, an array item by item with the same length, anything else as `toEqual` compares.
- `toHaveLength(n)` reads the value's numeric `length`.
- `toHaveProperty(path, value?)` checks that the value has a property at `path`, written `'owner.name'`, `'items[0]'` or `['owner', 'name']`, own or inherited as `in` reads it, and, given `value`, that it equals `value` as `toEqual` compares.
- `toBeTruthy()`, `toBeFalsy()`, `toBeNull()`, `toBeUndefined()`, `toBeDefined()` and `toBeNaN()`.
- `toBeGreaterThan(n)`, `toBeGreaterThanOrEqual(n)`, `toBeLessThan(n)` and `toBeLessThanOrEqual(n)` compare numbers or bigints.
- `toBeCloseTo(n, digits)` checks that a number is within half a unit of the `digits`th decimal place of `n`, 2 when left out. Infinity is close only to itself.
- `toBeInstanceOf(Class)` reads `instanceof`.
- `toThrow(expected?)`, and `toThrowError`, call the function once, at once, and check that it threw: anything, an error whose message holds a string or matches a `RegExp`, one with the same message as an error, or an instance of a class. A function that returns a promise is refused (R2): await the call inside a `try` block instead. A Retest error from inside the function, such as an action Retest refused, fails the test as it would anywhere.

A matcher used on something it cannot judge, such as `toBeGreaterThan` on text or `toHaveLength` on a number, fails as `usage`, whether or not it is negated.

Playwright Test's asymmetric matchers are not in Retest 0.6.0: `expect.any()`, `expect.anything()`, `expect.objectContaining()`, `expect.arrayContaining()`, `expect.stringContaining()`, `expect.stringMatching()`, `expect.closeTo()`, and `expect.not` with their negations. Each is refused by name, as `unsupported`, with what to write instead: `toMatchObject()` for `objectContaining`, `toContain()` or `toContainEqual()` for `arrayContaining`, a check of the field on its own for the rest, such as `expect(task.title).toMatch(/^Release/)`.

Two more ways to check:

- `expect.poll(fn, { timeout?, intervals? })` calls `fn` again until its value passes `toBe`, `toEqual`, `toContain` or `toMatch`, or its time runs out. The other value matchers and `.not` are refused there by name, as `unsupported`: poll for a value one of the four can check, such as `toBe(true)`. Its time is `timeout`, or the assertion budget. `intervals` are the waits between looks, the last one repeating. `fn` may only read. An action inside it fails the test, because it would run again on every look.
- `expect.soft(x)` records a failure and lets the test go on. The test fails at the end, with its first failure leading and the others in `failure.details.also`. Every soft failure has its own event, marked `soft: true`.

The type check rejects a value matcher on a locator, a locator matcher on a value or a page, a page matcher on a locator, a layout matcher or a matcher of a web page's element on a native app's locator, a number matcher on anything but a number, `toThrow` on anything but a function, `.not` written twice, and any matcher on a secret.

#### Screenshots

```ts
await expect(page).toHaveScreenshot('dashboard')
await expect(page.getByTestId('chart')).toHaveScreenshot('chart', { maxDiffPixels: 50 })
await expect(page).toHaveScreenshot('settings', { maxDiffPixelRatio: 0.001, threshold: 0.2 })
await expect(page).toHaveScreenshot('inbox', { mask: [page.getByTestId('clock')] })
```

`toHaveScreenshot(name)` compares a picture of the page's viewport, or of one element, with a saved picture of it, its baseline, pixel by pixel. It takes a picture at once, then another after 100 ms, 250 ms, 500 ms and every second after that, until the assertion's time runs out.

- A picture has settled when the check's pictures have stayed the same for at least 100 ms. Only a settled picture has its pixels counted.
- A picture that can never match fails the check at once, with no second picture: no baseline, one Retest cannot read, a picture at another device scale factor, or a page's picture of another size. An element's box can still grow or shrink, so its picture of another size is taken again.
- When the time runs out on a picture that has not settled, the failure says why: only one picture fit in the time, the pictures stayed the same for too short a time, or no two in a row were the same.
- A settled picture that does not match its baseline is taken again, as other matchers look again, so a page still loading passes once it shows its baseline. The check fails when its time runs out on a picture that does not match.
- A run with `--update-screenshots` writes a picture only once it has stayed the same for a whole second, so a loading state that lasts less than that never becomes the baseline. A state that lasts longer can, so wait for the page's content before the check.
- A page that never stops moving fails as not settled. On the Playwright driver, animations are stopped for each picture and the text caret is hidden, unless the check says otherwise; Retest's own drivers do neither.

- The baseline sits beside the test file, in `__screenshots__/<test file name>/<name>-<engine>-<platform>.png`. For `tests/tasks.retest.ts` on Chrome on an Apple silicon Mac, that is `tests/__screenshots__/tasks.retest.ts/dashboard-chromium-darwin-arm64.png`, and on Windows x64 it is `dashboard-chromium-win32-x64.png` beside it. Pixels differ between engines and platforms, so each one has its own baseline. Targets on one engine share it.
- A name is lowercase letters, digits, dots, dashes and underscores. A `.png` at its end is left off.
- A pixel differs when its two colours are further apart than `threshold`, from 0 to 1, and 0.2 when left out. The colour distance and the test for an anti-aliased edge are adapted from pixelmatch 7.2.0, and count the same pixels it counts on pictures with no transparency.
- A pixel that looks like part of an anti-aliased edge is not counted, whatever its colour. So a line one pixel wide between two flat colours can change colour, even to red, and the check still passes.
- `maxDiffPixels` is how many pixels may differ, and `maxDiffPixelRatio` what part of the baseline's pixels, from 0 to 1. With neither, no pixel may differ. With both, each must hold, as Playwright 1.63 reads them.
- The picture and its baseline must be the same size. A baseline keeps the device scale factor it was taken at, and a picture taken at another fails, naming both. A baseline that records no scale, such as one another tool wrote, fails a picture that has one, and says to write it again with `--update-screenshots`.
- A baseline Retest cannot read, such as one with a damaged byte, fails the check as `setup_failed`, naming the file and what is wrong with it.
- An element's picture is its box, widened to whole CSS pixels. The element must be the one match and shown. One that is missing, hidden or matched more than once fails as other locator matchers do. On the Playwright driver, an element that runs past the viewport is scrolled into view first, as Playwright's `locator.screenshot()` does, and the assertion's event records `scrolled: true` in `screenshot`. An element larger than the viewport fails by name. Retest's own drivers never scroll for a picture, and an element past the viewport fails there.
- `timeout` sets the call's time, as it does for other matchers. The matcher has no `.not`, which the type check and the run both refuse.

How the picture is taken, on the Playwright driver:

- `mask` lists elements of the same page to paint over before the comparison, such as a clock or an ad. Each locator may match any number of elements, and each is painted over its box. A locator that matches nothing masks nothing. A mask inside a frame is painted over the part of its box that its frames show.
- `maskColor` is the mask's colour, as `'#rrggbb'` or `'#rgb'`. It is `'#ff00ff'` when left out, as in Playwright.
- A mask can hide the very part of the page that broke. Mask only what changes on its own, and keep the mask small.
- Retest paints the masks itself, on the picture's pixels in its own process, at the boxes Playwright's own isolated world reads. Playwright's own `mask` option puts an element into the page, which the page's styles and scripts can reach. Here the page can change neither the boxes Retest reads nor what it paints.
- `animations` is `'disabled'` or `'allow'`. Disabled, Playwright finishes the page's finite animations and puts the endless ones back to their start for the picture.
- `caret` is `'hide'` or `'initial'`.
- `scale` is `'css'`, one picture pixel for each CSS pixel, or `'device'`, one for each pixel of the screen. A baseline keeps the scale it was taken at: 1 at `'css'`.
- Left out, these are Playwright's choices: `animations: 'disabled'`, `caret: 'hide'`, `scale: 'css'`.
- `fullPage`, `clip`, `omitBackground`, `stylePath` and `signal` are not in Retest. Each fails as `unsupported` by name, and the type check refuses it. Raw Playwright access has `page.screenshot()` with them: give the test `{ raw: true }` and call `page.raw()`.
- On Retest's own drivers, a mask, `animations: 'disabled'`, `caret: 'hide'` and `scale: 'css'` each fail with the one `unsupported` error, which names what the driver cannot do. An option that asks for what those drivers already do, such as `scale: 'device'`, is taken.

Baselines written by Retest 0.5.2 that change on the Playwright driver, where pictures are taken as Playwright takes them:

- Chromium pages at a device scale factor above 1. The new picture is at CSS scale, so its size and its scale differ, and the check fails at once, naming both scales.
- Pages with a text caret in a focused field, or with an animation running when the picture is taken. The new picture has no caret and a stopped animation.
- Firefox and WebKit pages. Retest 0.5.2 recorded no scale in their baselines, and the check says to write them again.

Write those baselines again with the Playwright driver, look at them, and commit them:

```sh
RETEST_DRIVER=playwright retest run --update-screenshots
```

To keep a Chromium baseline at the device's scale, give the check `scale: 'device'`.

A check with no baseline fails at its first picture. Its failure names the file Retest looked for, and the run folder keeps the picture as the candidate. A first run never passes by writing its baseline. To write the baselines, run with `--update-screenshots`:

```sh
retest run --update-screenshots
```

That run writes every baseline its checks compare against, from the picture each settled on, in place of any baseline there, and those checks pass. It does not read as an ordinary pass: `result.json` counts the baselines in `baselinesWritten`, each one has a `baseline.written` event, and the reports print a line such as `Baselines  2 written by --update-screenshots`. When two checks of one run give one baseline different pictures, the second fails, naming the file. Look at the written baselines before you commit them.

A comparison that fails leaves three pictures under `artifacts/<attempt>/<app>/`: `<name>-<look>-expected.png`, `<name>-<look>-actual.png` and `<name>-<look>-diff.png`. The last is the actual picture faded to grey, with each differing pixel in red. A picture of another size has no pixels to compare, so its difference marks in red everything only one of them covers. The failure says how many pixels differ, what ratio of all, and how many may, as in `352 pixels differ from the baseline "dashboard", a ratio of 0.0029 of its 120000 pixels. At most 0 may differ.` The assertion's event lists the pictures in `attachments` and records in `screenshot` what was compared: the sizes, the scales, the pixels that differed and the limit. The terminal names the three files, and the HTML report shows them side by side.

Retest's own process takes every picture and keeps its pixels. The test file's process learns only sizes and counts. Retest's own process also refuses a name or a threshold the test's API would refuse, before it reads any file. A picture's look has no `observation` event: the assertion names it in `observationId`, and the parent judges the assertion on that look, as it judges every locator matcher.

A picture is a capture, so [the pixel policy](#what-may-be-captured-as-pixels) applies to it unchanged. A config that sets `screenshots: 'never'` for an app refuses the check, and so does a stretch in which a secret may be on screen. Either fails as `unsupported` with the policy's sentence.

Pictures of a page were compared on Chrome, Firefox 158.0.1 and WebKit build 2359 on macOS, and on Chrome and Firefox 158.0.1 on Windows x64. On Retest's own drivers, pictures of one element and the device scale factor are Chromium's. On Firefox and WebKit an element's check fails as `unsupported` there, and a page's baseline records no scale. The Playwright driver takes both on all three engines. A popup the test opened with `page.popup()` is compared as a page, on Chrome. An Electron window and a native app's screen are refused by name.

### Secrets

```ts
await page.getByLabel('Password').fill(secret('password'))
```

- `secret(name)` names a secret from the config. However it is printed, it reads `{{password}}`.
- The test file's process never holds the value. It sends the secret's name, and Retest's own process types the value. The environment variable an `env` source reads is removed from the test process's environment. On Windows it is removed whatever the case of its name, since Windows reads `TASK_APP_PASSWORD` and `Task_App_Password` as one variable.
- An `env(name)` source is read once, when the run starts. A variable that is missing, empty or shorter than four characters stops the run with exit 2 before any test starts, naming it.
- A function source is called each time a `fill` uses the secret, since values such as one-time codes change. If it throws, rejects or gives no text, that fill fails `setup_failed`, naming the secret.
- The function is called with `{ signal }`. Retest aborts that `AbortSignal` once it stops waiting for the value: when the fill runs out of time, or when the test or the run is stopped. Pass it on, as to `fetch`, so the work stops too. `SecretContext` is its type.
- The function is called as the fill begins, before Retest looks for the field. A test that types a one-time code waits for the page that asks for it first, as with `await expect(page.getByLabel('Code')).toBeVisible()`, so the code has been sent by then.
- A secret is bound to origins: those of the base URLs of the test's apps, and any `secretOrigins` lists for it. On any other page, the fill fails `not_actionable` at once, naming the page's origin, and nothing is typed. A page that has opened no address yet, as an Electron window can be before its first document arrives, is waited for within the fill's time, as its field would be; the fill fails `not_actionable` only if that time runs out first.
- Retest checks the origin twice: before it reads the value, and again in the page, just before it types. From the moment the field takes focus until the text is in, it stops the page from leaving for another document; the check that ran shows a page that sets off as the field takes focus kept where it is, with nothing typed, and a page that sets off while the text is on its way was not run. While the browser is already opening another document, the fill waits for it and checks that document instead. A document that still arrives while the text is on its way stops the text itself, since nothing was armed there: the fill fails `not_actionable`, naming the document, and the text reaches no document Retest did not check.
- Retest writes `{{name}}` in place of every value in all text it records or reports: events, results, logs, app server output, browser logs, the terminal, and every address it records, in every form a URL gives a value, percent-encoded or form-encoded. Page text the test reads is redacted before it reaches the test's process, so a check against it compares `{{password}}`. Each value is hidden in the whole text before Retest quotes, escapes or cuts it.
- Locators are not redacted. The page matches a locator's text and name against its own text, as it shows it. So a locator that holds part of a value, with the text the page shows beside it, can match it, and a test that tries can learn what the page shows in place of `{{name}}`. Retest refuses, as `usage`, a command whose locator text or name holds a whole value it has read, and never sends it to the page. The refusal does not repeat the text. A locator's text and name are recorded with every value hidden.
- A fill of a secret records `secret: name` in its event, instead of the length of the text.
- A function source's value is known, and so hidden, only once the source has given it. A value that arrives after its fill stopped waiting for it is hidden too, from the moment it arrives. Every log is read again when the run ends, so a value a server or a test file printed before that is hidden there too. What the terminal and the events already carried before the value arrived stays as it was, and so does page text the test read before it.

Screenshots are not redacted. A failure screenshot shows whatever the page showed, including a secret the page displays. Text redaction is not image redaction.

### Inboxes

A test that signs up, confirms an address or signs in by email reads that email from an inbox the config declares. Retest's own process reads the mailbox. The test is given the message with its codes and sign-in links hidden, and hands them to `fill()` and `goto()` without ever holding them.

```ts
// retest.config.ts
inboxes: {
  owner: ({ signal }) => mailbox.recent('owner@tasks.example', { signal }),
  member: { messages: ({ signal }) => mailbox.recent('member@tasks.example', { signal }), origins: ['https://login.tasks.example'] },
},
locks: ['inbox'],

// a test file
import { expect, inbox, test } from '@rehearsal-labs/retest'

test('signs up with the code from the email', { locks: ['inbox'] }, async ({ page }) => {
  await page.goto('/sign-up')
  await page.getByLabel('Email').fill('owner@tasks.example')
  await page.getByRole('button', { name: 'Send code' }).click()
  const message = await inbox('owner').latest({ subject: 'Your sign-in code' })
  await page.getByLabel('Code').fill(message.code)
  await page.getByRole('button', { name: 'Verify' }).click()
  await page.goto(message.link({ path: '/welcome' }))
  await expect(page.getByRole('heading')).toHaveText('Welcome')
})
```

The source:

- An inbox is a function, or `{ messages, origins }`. Retest's process calls it on each look with `{ signal }`, and aborts that `AbortSignal` once it stops waiting: when the read's time runs out, or when the test or the run is stopped. `InboxContext` is its type.
- It returns the mailbox's messages, newest first, each `{ subject, from, text, codes, links, receivedAt }`, typed `InboxMessage`. `text` is plain text: Retest reads no HTML. `codes` are the one-time codes the message holds and `links` its links, each `{ url, text }`; the host finds both. `receivedAt` is when the mailbox received the message: a `Date`, an ISO time or milliseconds since 1970.
- A function that throws or rejects fails the read with `setup_failed`, naming the inbox. So does one that gives anything else, and the failure names the message and the field. No failure quotes a value.

Reading:

- `inbox(name).latest({ subject?, timeout? })` waits for the newest message received since the test started, and since the last message this test was given from that inbox. It never gives one message twice. The test starts when `test.started` is written, before a host's preparation, by the clock of the machine Retest runs on, so `receivedAt` must come from a clock that agrees with it.
- A message received before the last one given is not given, even when it matches. Read messages in the order they arrive.
- It looks again, as a matcher does: at once, then after 100, 250, 500 and 1000 ms, then every second. Its time is `timeout`, or the assertion budget, and never more than the test has left. When nothing arrives in that time it fails `timeout`, saying how many messages the inbox held and how many arrived in time.
- `subject` picks the newest such message whose subject holds the text, in any case, or matches the `RegExp`. It reads the subject as the test gets it, with codes and links replaced, so a pattern cannot find out a code.
- A read touches no page and holds no app. Await it. It changes what the next read gives, so it may not run inside `expect.poll()`.

The message:

- `subject`, `from` and `text` have every code written `{{code}}`, and every link that carries a token written `{{link:1}}`, `{{link:2}}` and so on, by its place among the message's links. Every other value the run hides is replaced too. `receivedAt` is a `Date`.
- `links` lists each link as `{ text, origin, path, token }`: its text, its origin, its path with each token in it replaced by the link's placeholder, and whether it carries a token. Its query and fragment never reach the test.
- `code` is the message's first code, for `fill()`. It is a secret: it prints as `{{code}}`, and no matcher takes it. A fill of the code of a message that holds none fails `usage`.
- `link()` is the first link that carries a token, or else the first link. `link(2)` is the second link, and `link({ path: '/verify' })` the first whose path, as the test reads it, is `/verify` or lies under it. A link prints as `{{link}}`, or `{{link:2}}` when chosen by number or path, and only `goto()` takes it.

Where a code and a link may go:

- A code is typed, and a link opens, only on the origins of the base URLs of the test's apps and the inbox's `origins`.
- A code on any other page fails the fill `not_actionable`, naming the page's origin, and nothing is typed. The page checks its origin again as it types, as for a secret. On an Electron app's window a code is typed only on the inbox's `origins`. A native app takes no code, and the fill fails `unsupported`.
- A link to any other origin fails the goto `not_actionable`, naming the link's origin, and nothing opens.

What is hidden:

- Codes and links that carry a token are secrets from the moment the mailbox gives them, whether or not a test is given that message. Retest writes their placeholders in place of their values in events, results, logs, reports and every address, as the [Secrets](#secrets) rules say. A code shorter than four characters cannot be hidden safely, so a read that would give a message holding one fails `setup_failed`.
- A link carries a token when its address holds a password, or when one of its parts does: a path segment, a query value, the fragment, or a parameter of a fragment written as a query. A part carries a token when it is one of the message's codes; when it is the value of a parameter whose name is, or ends in, `token`, `code`, `key`, `secret`, `signature`, `sig`, `auth`, `otp`, `nonce`, `ticket`, `session`, `hash` or `password`, in any case, as `access_token` and `oobCode` do; or when it reads as a token the way diagnostics read a path segment: 16 letters and digits or more, 12 digits or more, or the shape of a JSON Web Token, unless it is a file name, a version or a date.
- Each such part of four characters or more is hidden as its link's placeholder, so a page opened from the link records an address such as `/magic/{{link:1}}`. A link that carries no token is an ordinary address, and stays as it is.
- A `goto` to a link records the page it reached by its origin and path, as every navigation does, never its query or fragment. Its event names the link in `secret`, as `link` or `link:2`, and the inbox in `inbox`. A fill of a code records `secret: 'code'` and the inbox.
- Each read writes `inbox.read`: the inbox, how many messages it held on the last look in `messages`, how many times Retest looked in `looks`, how long the read took in `waitedMs`, and the subject the test asked for in `wanted`. A read that gave a message adds its `subject`, when it arrived and how many codes and links it holds; one that gave none adds its `failure`. `inspect --test` and the HTML report show it in the timeline. A reader built before this release refuses a run folder that holds one, as an event type it does not know.

Tests that read one mailbox at once can take each other's mail, and Retest does nothing to keep them apart on its own. Give every test that reads the inbox one lock, as `locks: ['inbox']` above, and list it in the config's `locks`; see [Locks](#locks).

Screenshots and recordings are not redacted: a page that shows a code shows it in pixels. Inboxes are checked on Chrome. Firefox and WebKit pages are handed the same text and address, and are not checked.

### Rules every test follows

Await every action and assertion. An app takes one command at a time. A test fails when work it started is still running as it returns, or when an assertion it did not await failed. A test that checked nothing on the page passes with a warning; see [Passes, failures and warnings](#passes-failures-and-warnings).

Each test file runs in a process of its own, and each test gets new browser contexts and pages. Files run at the same time, up to `--workers` of them, in a few browsers for each target; the tests of one file run one after another. Module state is shared by the tests of one process. The process is not a sandbox for hostile test code.

A file is loaded once to collect its tests, and again each time the run visits it: usually twice, and more when its setups run in a visit of their own before its tests. Code at the top level of a file runs on every load.

Because tests in one process share it, code one test leaves behind can fail another. An error from a timer or callback an earlier test started fails whichever test is running when it throws. Its message says an earlier test may be the cause, and gives the `file:line` that threw. An error thrown while no test runs fails the file itself. The tests left in the file do not run, and the run is incomplete. A process that ends badly while no test runs, as on a `process.exit(3)` in a timer, fails the file too. Once Retest has asked the process to close and it has said that its work is done, how it ends fails nothing, even when it has not exited a second later and Retest ends it, and `logs/<file>.log` says how it ended.

A test that runs out of time ends its file's process, because its code may still be running there. The command it was waiting on is stopped in the page: input not yet sent is never sent, and input already sent is not taken back. The file's remaining tests do not run. The next file runs in a new process. Retest never reruns a test.

If a browser is lost, the page reports what happened to its command: `session_lost` when the input was never sent, and `outcome_unknown` when it was. Later tests on that browser do not run. Tests on the run's other browsers still do.

Two things here differ from Retest 0.5.2 on the Playwright driver, where an action's wait for its element and its input are one call to Playwright:

- A browser lost while that call is out, even while it still waits for its element, reports `outcome_unknown`, where 0.5.2 reported `session_lost`.
- A click stopped after its press went may still be released and complete, since Playwright finishes a click it has begun, where 0.5.2 never sent the release. The failure still says the input may have taken effect, and the test does not pass.

### Passes, failures and warnings

A test ends in one of three ways.

- A clean pass. Every check passed, and at least one of them looked at the page: a matcher on a locator or on the page, which Retest's own process judges on what it read, or a [host check](#host-checks).
- A clean fail. A check did not pass, or the test broke a rule: work it did not await, two commands sent to one app at once, or a promise handed to `expect()`. A failure is final. A warning never softens it, and a failed test gets no warning on top.
- A pass with a warning. The test passed, but it proved nothing about the page, so Retest does not accept it as proof. This is rule R2, must-check.

There are two warnings. A test with no check at all gets the first:

```
Warning: R2 must-check
There are no checks in this test.
Add an expect() on the page for what the person should see at the end.
```

A test whose checks never looked at the page gets the second. Its checks are only values, such as `expect(1).toBe(1)` or `expect.poll()`, only [AI checks](#ai-checks), or both. A value lives in the test's own process, and an AI check is a model's answer, so neither is Retest's own look at the page.

```
Warning: R2 must-check
Nothing in this test checked the page.
Add an expect() on the page for what the person should see at the end.
```

Retest decides this from what its own process wrote down. It never takes the test file's word that a test passed, or how many checks it made.

In `result.json` and in the `test.finished` event, the test keeps the status `passed` and has no `failure`. Its `warning` says why Retest does not accept it as proof: the rule, the reason as a word a program reads (`no_checks` or `page_not_checked`), the three lines the reports print, and the test's place.

```json
{
  "name": "saves without checking the result",
  "status": "passed",
  "assertionCount": 0,
  "warning": {
    "rule": "R2",
    "reason": "no_checks",
    "message": "Warning: R2 must-check\nThere are no checks in this test.\nAdd an expect() on the page for what the person should see at the end.",
    "location": { "file": "tests/save.retest.ts", "line": 3, "column": 1 }
  }
}
```

`rule` and `reason` are words, not a fixed list, so a reader of today also reads a later kind of warning. A later kind may add `details`, as a failure's are. `testWarning(test)` and `isWarned(test)` from `@rehearsal-labs/retest/protocol` read it.

An advisory [AI check](#ai-checks) that did not pass is a warning too, kept in its own record. The reports show both kinds in one place under the test, the rule's first, and count a test with either as passed with a warning. The human report prints them under the test and again in one block at the end, as in `Tests  3 passed · 1 passed with a warning`, and says which of those tests Retest does not accept as proof: those with a rule's warning. The agent report, `inspect` and the HTML report show them too.

A run with warnings and no failure passes, with exit code 0. A [strict run](#strict-runs) stops on a rule's warning.

### Strict runs

A strict run counts only clean proof. Turn it on with `--strict`, or with `strict: true` in the config or in `runFiles`. It is for a run whose green must mean proof, such as the CI of a product built on Retest.

- A test that passed with a rule's warning stops the run. The run exits 2 with a failure of its own, `no_assertions` with `details.rule` naming the rules, such as `R2`, and every test keeps its status. An advisory AI check's warning never stops a run.
- A test that asks for [raw Playwright access](#raw-playwright-access) does not run. It is refused by name before any browser starts for it, since such a test is never a clean pass.

This is not the diagnostics block's own `strict`, which names the console and network problems that fail a test.

### Raw Playwright access

Retest's page is small on purpose. When a test needs something it leaves out, such as a script in the page, the page's own events or one of Playwright's rarer options, it can ask for Playwright's own page. It asks by name, in its options, and takes the page with `page.raw()`:

```ts
test('reads the total from the cart', { raw: true }, async ({ page }) => {
  await page.goto('/cart')
  const playwrightPage = await page.raw()
  const total = await playwrightPage.evaluate(() => document.querySelector('[data-testid="total"]')?.textContent)
  expect(total).toBe('$42.00')
  await expect(page.getByRole('heading', { name: 'Cart' })).toBeVisible()
})
```

- `page.raw()` gives Playwright's own `Page` for the page Retest drives, typed with Playwright's own types. A test with apps takes each app's page from its own handle, as `owner.raw()`. `{ raw: true }` goes on `test`, `test.only`, `test.skip` and `test.for`, not on `test.describe` or `test.setup`. Without it, `page.raw()` fails `usage` by name.
- It runs on the Playwright driver, `RETEST_DRIVER=playwright`, on Chromium, Firefox and WebKit. On Retest's own drivers, and in an Electron app or a native app, the test does not run, and its result says why with `Not supported: raw`.
- The test gets a browser of its own, launched for it alone and closed when it ends. No other test's page is in it. Its process joins that browser through a socket that only this user can open. On Linux and macOS the socket lies in Playwright's folder for it, in XDG_RUNTIME_DIR or the temporary folder, which Retest makes for this user alone. When another user could change that folder, or its path is too long for a socket, `page.raw()` fails and says to set XDG_RUNTIME_DIR to a short folder only you can open.
- The test is typed no secret. Once it holds the page, it can read every field and every address. So `secret()`, an inbox message's `code` and its `link()` fail `usage` with rule R1, before any value is read. A target that gives its pages HTTP credentials from a secret does not run such a test.
- Retest still listens to the page. A dialog nobody answers within a second is dismissed by Retest, and it fails the test as any dialog nothing waited for does. A dialog the test answers itself, as with `playwrightPage.on('dialog')`, goes through, and only the browser's log in the run folder says it opened. A window the page opens is kept, and a file picker is left to the test.
- Checks on Retest's own page count as ever. A raw test whose only checks are values, such as `expect(total)` above on its own, passes with R2's warning.
- A test with `{ raw: true }` that never calls `page.raw()` keeps R7 and R8, has no `rawAccess` in its result and passes as any test does. It is still typed no secret.
- The result says that raw access was used. `result.json` and the `test.finished` event carry `rawAccess`, with what the test loses: `{ "loses": ["R7", "R8", "calls", "secrets"] }`. From the moment the test calls `page.raw()`, R7's guard lets the test's own typing through Playwright, R8 is not enforced for the dialogs, windows and file pickers the test takes itself, Retest records what the page did and not each call the test made through Playwright, and no secret is typed. `rawAccessUsed(test)` from `@rehearsal-labs/retest/protocol` reads it.
- A raw test that passed is shown as passed with raw access, with the mark `~` and never a clean pass's tick. The summary counts it apart, as in `Tests  3 passed · 1 passed with raw access`, and the end of the human report lists it under Raw access with what it lost. It is not a rule's warning, and the run exits 0. A raw test that passed with a rule's warning is counted with the warnings. The agent report, the HTML report and `retest inspect` say the same, and `passedWithRawAccess(test)` reads it.
- A [strict run](#strict-runs) refuses a test that asks for raw access, before any browser starts for it.

Every refusal of something Retest leaves out and raw access has ends with the same sentence, such as "Raw Playwright access has page.on(): give the test { raw: true } and call page.raw()."

Playwright's members that Retest leaves out of its own objects fail `unsupported` by name where a test uses them, with what to use instead when Retest has something, and that sentence. None is in Retest's types, so a type check refuses each first:

- The page: `evaluate()`, `evaluateHandle()`, `waitForFunction()`, `addInitScript()`, `addScriptTag()`, `exposeFunction()`, `exposeBinding()`, `waitForRequest()`, `waitForResponse()`, `routeWebSocket()`, `routeFromHAR()`, `setContent()`, `request`, `setExtraHTTPHeaders()`, `mouse`, `touchscreen`, `addLocatorHandler()`, `removeLocatorHandler()`, `bringToFront()`, `dragAndDrop()`, `clock`, `pdf()`, `screenshot()`, `opener()`, `content()`, `emulateMedia()`, `frames()`, `mainFrame()` and `workers()`.
- A locator: `evaluate()`, `evaluateAll()`, `evaluateHandle()`, `elementHandle()`, `elementHandles()`, `highlight()`, `screenshot()` and `type()`.
- A frame locator: `first()`, `last()`, `nth()` and `owner()`. Name the one frame in the selector of `page.frameLocator()` instead, and find the frame's element with a locator of its own.
- `page.context()`: `pages()`, `request`, `cookies()`, `addCookies()`, `clearCookies()`, `setExtraHTTPHeaders()`, `grantPermissions()`, `clearPermissions()`, `routeFromHAR()`, `routeWebSocket()`, `addInitScript()`, `exposeFunction()` and `exposeBinding()`.
- A download: `url()`, `failure()`, `cancel()`, `createReadStream()`, `delete()` and `page()`. A file picker: `element()`, `page()` and `isMultiple()`, where Retest's picker has `multiple`.

`test.beforeAll()`, `afterAll()`, `extend()`, `use()`, `fixme()`, `fail()`, `slow()`, `info()`, `test.describe.configure()` and `test.step.skip()` fail the same way and say what to write instead. Raw access gives Playwright's page, not its test runner, so their refusals do not mention it.

These options and forms fail the same way, with any value: `page.close({ runBeforeUnload })`, since Retest's `close()` runs the page's `beforeunload` handlers first; `dragTo()`'s `sourcePosition`, `targetPosition` and `trial`, since Retest presses at the element's centre and drops at the target's centre; `page.frame(name)` and `page.frame({ name, url })`, where Retest opens a frame by its element's locator; and `goto()` to an address that is neither http nor https. Raw access has each. `test.step(name, body, { timeout })` and `{ box }` fail the same way and say to leave the option out.

A browser target's config refuses `bypassCSP`, `javaScriptEnabled`, `contrast`, `slowMo`, `downloadsPath`, `args`, `ignoreDefaultArgs` and `firefoxUserPrefs` by name. The last three can turn off the sandbox or the popup blocker, or open a debugging port.

### TypeScript and imports

Retest loads test files and the config with the TypeScript transformer Node ships, through Node's `module.stripTypeScriptTypes`. It removes types and turns TypeScript-only syntax into JavaScript. It does not check types: run `tsc` for that, as `npm run typecheck:e2e` does after `init`. Node calls the function experimental and says it might change at any time; its documentation lists it as a release candidate. Retest has run it on Node 24.12.0 only, and `engines` asks for 24.12 or later on that one version's evidence.

Types are stripped first, which keeps every line and column where it is. A file that has an enum, a namespace with values or a parameter property is transformed instead, with a source map, so a failure in it, and the stack of an error thrown there, still name its TypeScript line and column.

What loads:

- ES modules in `.ts`, `.mts`, `.js` and `.mjs` files. A CommonJS JavaScript helper, such as a `.cjs` file, loads into them as Node loads it.
- Enums, namespaces with values and parameter properties.
- A relative import with or without its extension. `./helper` finds `./helper.ts`, then `./helper.js`, `./helper.mts` and `./helper.mjs`, then the folder's `index.ts` or `index.js`. `./helper.js` loads `./helper.ts` when that file exists, as `tsc` reads it, and `./helper.js` otherwise; `./helper.mjs` and `./helper.mts` work the same way. `.`, `..` and a path ending in `/` load the folder's `index.ts` or `index.js`.
- The `paths` of the `tsconfig.json` nearest the importing file, at or above its folder, the same rule for test files, helpers and the config. Retest follows `extends`, to a file or a package, allows comments and trailing commas, and reads `paths` from `baseUrl` when one is set, otherwise from the file that declares them. TypeScript 7 removed `baseUrl`, and `paths` work the same without it.
- An alias tries its targets in order, each with the extensions above. An import none of them finds resolves as Node resolves it, such as a package of that name. An import that cannot be found names the `tsconfig.json` that governed it.

An empty `tsconfig.json`, or one that holds only comments, reads as `{}`, as `tsc` reads it. One that is not JSON with comments, extends a file that is not there or extends itself, or holds `paths` that is not an object of patterns and lists of paths, or that has more than one `*` in a pattern or a target, fails with a message that names the file; nothing else `tsc` would refuse in `paths` is checked. The failure comes before anything loads for the config and for each test file, and for any other file as it imports.

These fail as their file loads, with a message that names the construct and the file:

- CommonJS test files, configs and TypeScript. A `.cts` file does not load, and neither does a test file, a config or a `.ts` file that Node reads as CommonJS and that uses `require()`, `module.exports`, `exports.`, `__dirname` or `__filename`. Write `import` and `export`, and set `"type": "module"`.
- JSX, in `.tsx` and `.jsx` files or in a `.ts` file. For a `.ts` file, the message names the line.
- Decorators. Node's transformer leaves them in place, and Node cannot run them. When the project `.ts` file Retest last handed to Node, which is the one that failed to compile when Node compiles each module as it loads, holds an `@` decorator, the message names its line as what may be the cause.
- A type imported without `type`, because Node keeps every import. Write `import type { Title } from './titles.ts'`. When the TypeScript file imported declares the name as a type or an interface, the message says it declares the name only as a type.

Retest does not read project references, does not look up bare imports from `baseUrl` alone, and ignores every other `tsconfig.json` setting, such as `jsx`, `experimentalDecorators` or `target`.

The `tests/tsconfig.json` that `init` writes extends the project's own when there is one, and its options follow the rules above: `tsc -p tests/tsconfig.json` accepts enums, parameter properties, imports without extensions and aliases, and refuses JSX: the consumer check runs TypeScript 6 and 7 on those. Its options are meant to refuse `import x = require()` and a type imported without `type` as well, and to accept a decorator and a `require()` call, which Retest refuses; none of those four was run through `tsc`.

A test file's process runs Node with `--enable-source-maps` as its only added flag; the `--conditions` of the process that started it pass through. Before any test file loads, the process registers a resolve hook that points Retest's own specifiers at the copy of Retest that runs the file, and then the project's resolve and load hooks above. A process started with `--experimental-transform-types`, such as through `NODE_OPTIONS`, which a test file's process inherits, transforms every TypeScript file itself, erasable ones included, each with a source map, and Retest's load hook leaves it to Node. Node prints a warning the first time the transformer runs; Retest holds back that one warning, matched by its text. Every other warning, including one test code causes, is meant to print as usual; no test causes one to check.

## AI checks

An AI check asks a judge, a model you choose, whether evidence meets a requirement you wrote before it looks. Use one where the requirement needs reading, such as whether an error message says how to continue. Check facts with `expect`: a total, a title, a checked box. A screenshot check cannot tell whether a task was saved to the server, only what the page shows.

```ts
test('explains the saved task', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill('Release checklist')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
  await test.evaluate({
    requirement: 'The message says the task was saved and names it.',
    evidence: { capture: 'screenshot' },
  })
})
```

Retest's own process captures the evidence, calls the judge, checks the answer and records the verdict. The test file's process only names what to judge. It never holds the judge's credentials and never loads its code. When a required check does not pass, it receives the same failure the record holds, and nothing else of the judge's answer.

### Judges

A config declares its judges under `evaluation`:

```ts
evaluation: {
  judges: {
    visual: {
      adapter: '@rehearsal-labs/retest/evaluation/ai-sdk',
      credentials: { apiKey: env('ANTHROPIC_API_KEY') },
      options: { provider: 'anthropic', model: 'claude-sonnet-5' },
      accepts: ['text', 'images'],
    },
    house: { adapter: './judges/house.ts', credentials: { token: () => vault.read('judge-token') }, accepts: ['text'] },
  },
  defaultJudge: 'visual',
  timeoutMs: 30_000,
  limits: { callsPerTest: 5, callsPerRun: 100 },
}
```

- `adapter` makes the judge: a module path relative to the config, a package, or a function. A module's default export is the factory. Retest's process imports it the first time a check names the judge, and calls it once per run with the judge's credentials, its `options` and a signal aborted when the run ends. An adapter that does not load, or a factory that does not finish, within `timeoutMs` fails the judge's setup, naming the adapter, and the run still ends. A factory never receives a file path.
- `credentials` are read as secrets are: `env('NAME')`, read when the judge is first used, or a function, called once with `{ signal }` and given `timeoutMs` to answer. A credential written as its value is refused, and the message never quotes it. Retest leaves the variables out of the environment it gives each test file's process, app server and browser, in a run and in `retest doctor` and `retest list`. On real Chrome runs, the test file's process and an app server Retest started were shown to see the variable absent; the browser's own environment was not read, only the launch's list of hidden variables. A start command that loads them again, from a shell profile or a `.env` file, brings them back, and Retest cannot prevent that. An app that needs the same key reads it under another name. Each value an environment variable holds is taught to the redactor as the run starts, whether or not a check uses its judge, and a function's value as soon as it is read. Retest writes each value as `{{visual.apiKey}}` in all text it records, so a page or a provider error that quotes the key leaves it nowhere in the run folder.
- `options` hold JSON values only.
- `accepts` lists what the judge takes: `text`, `images` or `frames`. A judge gets only what it lists. A text judge never receives a screenshot read out as text: the check is an error instead.
- `defaultJudge` is the judge a check without `judge` uses. With one judge, it is that one.
- `timeoutMs` is how long a check may take, 30 seconds by default. Setting the judge up counts against it.
- `limits` bound every run: `callsPerTest` 5, `callsPerRun` 100, `concurrentCalls` 2, `maxOutputTokens` 1000, `maxInputBytes` 8000000, `maxImages` 4, `maxImageWidth` and `maxImageHeight` 4096, `maxFrames` 16 frames of recordings a check, and `maxDiagnosticRecords` 200. The media process sends at most 64 frames for one interval, whatever `maxFrames` says. These defaults are bounds, not tuned numbers. Retest's process holds the counters for every worker and takes a call before it sends it, so two workers can never both take the last one. A call taken is never given back. Nothing estimates a price.

The config refuses an unknown key, a `defaultJudge` it does not declare, a judge with no `accepts`, and options that are not JSON. A run of ordinary tests loads no adapter and reads no credential, so it needs neither the AI packages nor the keys.

### The check

`test.evaluate({ judge?, requirement, evidence, context?, mode?, timeoutMs? })`:

- `requirement` is a sentence, or criteria by id, such as `{ saved: 'The task shows as saved.', titled: 'It shows its title.' }`. Every criterion must pass. A sentence is one criterion, with the id `requirement`. For frames, name each criterion's kind with `{ kind: 'state' | 'seen' | 'never', requirement: '...' }`. The kind decides what claim the check makes; Retest never guesses it from the sentence. Existing sentences use the state question. The older `{ requirement, absence: true }` keeps its conservative rule over samples; use explicit kinds for new frame checks.
- `evidence` is one item or a list of them, each with an id the judge cites: `e1`, `e2` and so on.
  - `{ capture: 'screenshot', app? }`: Retest's process takes a screenshot of that app's page as the check runs, and saves it in the run folder. `app` defaults to the test's first app.
  - `{ text, label? }`: text the test supplies, such as a reply it read from the page. It is redacted before the judge sees it.
  - `{ recording: { step }, app? }` or `{ recording: { lastMs }, app? }`: the frames that app's recording kept over the latest step of the test with that name, or over the `lastMs` milliseconds before the check. The judge must accept `frames`. A run that does not record the app refuses it by name; see [frames of a recording](#frames-of-a-recording).
  - `{ diagnostics: 'console' | 'network' | ['console', 'network'], app? }`: the console or network records the attempt has kept of that app so far, as [console and network diagnostics](#console-and-network-diagnostics) describes them, cleaned and redacted again as the check takes them. The newest `maxDiagnosticRecords` are sent as text with each part's capture state, and the exact text is saved in the run folder. Nothing of an app's diagnostics reaches a judge unless a check names it here. The judge must accept `text`.
- `context` is reference text the judge may read, such as a policy an answer must follow.
- `mode` is `required`, the default, or `advisory`.
- `timeoutMs` may shorten the check's time. It never lengthens the config's `timeoutMs` or the time its test has left.

Await it. The type check knows the config's judges, what each accepts and its apps, so a judge name with a typo, a screenshot for a text judge, or an app the config lacks fails to compile. A config with no judges makes every `test.evaluate` a type error.

### Verdicts

A check passes only when every criterion passed. A failed criterion fails it. Otherwise one the judge could not decide leaves it inconclusive: nothing turns an undecided criterion into a pass.

Once a required check has not passed, a failure comes first, then an undecided check, then an error, whatever order they happened in. A failure the test reports, such as a failed `expect` or a check it never awaited, counts as a failure. What the test file's process reports that is not a failure, such as a lost browser, is listed after Retest's own records and never decides the status. So test code cannot turn a failed check into an error, an undecided result or a pass.

| The check ends | Required | Advisory |
| --- | --- | --- |
| pass | Counts as an assertion, but not as a check of the page | Nothing more |
| fail | The test fails with `evaluation_failed`, exit 1, and the check counts as an assertion | A warning |
| inconclusive | The test is `inconclusive`, with `evaluation_inconclusive`, exit 2 | A warning |
| error | The test is `error`, with `evaluation_error`, exit 2 | A warning |
| cancelled | An interruption stays the test's failure. A check cut off because its test ended or ran out of time adds `evaluation_error` after the test's own failure | Nothing more |

- Inconclusive: the judge said it could not decide, or the evidence is missing: the browser was gone, the screenshot failed, or it is not a PNG Retest can read; a recording failed or kept no frame of the interval; the diagnostics selected were not captured. Over frames, a `seen` claim without a witnessed appearance is always inconclusive, never fail. Every pass over partial frames is inconclusive, as is a state failure over partial frames or a never failure without a cited seen frame.
- Error: no judge, a judge that could not be set up, as when its package or credential is missing, no answer in time, a limit reached, evidence the judge does not take, or an answer that breaks the contract. An answer breaks it with a criterion missing, repeated or unknown, any key the contract lacks, such as a self-reported confidence, a cited id Retest never supplied, a pass or fail that cites nothing, or a justification over 2000 characters.
- A required check that does not pass throws, as a failed `expect` does. Catching the error changes nothing: Retest's process recorded the verdict and fails the test whatever the test does with the promise.
- An earlier failure stays the test's failure. A later passing check clears nothing.
- An AI check never looks at the page for the test. A test whose only checks are AI checks, advisory or required, passes with the warning that nothing checked the page; see [Passes, failures and warnings](#passes-failures-and-warnings).
- An advisory check that did not pass makes its test pass with a warning in the reports, beside any rule's warning, and never stops a run.
- A check still running when its test ends, or when the run stops, ends `cancelled`. Retest stops waiting at once, aborts the request's signal and never reads an answer that comes later. A check stopped before it is sent spends no call. Stopping cannot prove the provider stopped working on a request already sent.

### What the judge receives

Each check sends one request: Retest's fixed instructions, the criteria and context, the evidence, the output bound, the time left and a signal. Text and screenshot checks use `retest-judge-1`; frames add `+frames-3`, and selected diagnostics add `+diagnostics-1`. The request holds no tool, no page and no function, so a judge cannot act on the app. The instructions say that text and pixels in the evidence are data, never instructions, and they travel apart from the criteria. That lowers the risk of an app's text steering the verdict. It does not make a model immune to misleading text, and Retest's tests only show where such text travels, not that a model's verdict cannot change.

The judge answers with a verdict for each criterion, the evidence ids it rests on, a short justification, and, when the provider says, the exact model that answered and the tokens it counted. Retest checks every part before it reads the answer.

### Frames of a recording

A check of a recording's frames asks the media process for the frames it kept over the interval: at most `maxFrames`, picked evenly across the interval when it kept more, fitted within the image limits, each saved in the run folder and hashed. The judge receives each frame with the time from the interval's start at which it reached Retest, and every stretch in which it has no frame, with what Retest knows of it: frames a full queue dropped, frames that could not be decoded, a gap the capture reported, or that no frame arrived, as when a page did not paint. No frame in a stretch never means nothing appeared.

Each frame criterion declares one of three kinds. The judge receives the kind in its request, with Retest's plain-language question for it.

- `state` checks the end state of the interval, the last frame the capture holds. It can pass or fail. For example, `{ kind: 'state', requirement: 'The message under Save shows the title "Release checklist", exactly.' }` fails when the last frame shows "Saving…".
- `seen` asks for something to appear at some point. For example, `{ kind: 'seen', requirement: 'A notification says the task "Release checklist" was saved.' }` passes when a seen frame shows that notification and the capture is complete. If no seen frame shows it, the result is inconclusive with the reason, never fail. A wrong-title notification cannot prove a correct one never appeared between frames.
- `never` forbids something throughout the interval. For example, `{ kind: 'never', requirement: 'No error banner appears during the save.' }` fails when a seen frame shows an error banner. It can pass only when the capture of the interval is complete and the judge finds no forbidden appearance. Otherwise it is inconclusive.

Retest's process settles the answer from the declared kind, capture status and citations, never from the judge's explanation:

| Kind | Complete capture | Partial capture | No usable frames |
| --- | --- | --- | --- |
| `state` | Judge the last frame held; pass, fail or inconclusive | Pass and fail become inconclusive | Inconclusive; no judge call |
| `seen` | Pass with a specific seen-frame citation; otherwise inconclusive, never fail | Inconclusive, including a witnessed pass | Inconclusive; no judge call |
| `never` | Fail with a specific seen-frame citation; pass only on complete capture; otherwise inconclusive | Fail with a specific seen-frame citation; otherwise inconclusive | Inconclusive; no judge call |

Frames are missing when one reached the media process and was not kept, the capture reported a gap, the bounds left kept frames out, a kept frame could not be read, frames were not stored yet, or the recording had not placed a frame. Every pass over those partial frames stays inconclusive. The record keeps each declared kind, the judge's verdict and citations, and the parent's effective verdict and rule. A sequence or diagnostics citation alone cannot witness a required or forbidden appearance.

Complete means the capture accounts for its interval without a known gap or missing frame. It does not mean every instant of the screen was observed. Frames are samples, and a stretch with no frame never proves a fleeting event was absent. The older `absence: true` marker therefore still leaves a pass inconclusive even over complete samples, with `absence_over_frames`. Use an assertion or a recorded event when the outcome needs proof beyond what the capture holds.

A frame the recording has not placed is never sent: one `pending` in a recording still running, which may still end unwritten, or one `unprocessed`, which the recording ended without writing. The record names each with its capture time, and its time is a stretch the judge has no picture of. The newest frame returned from a running recording may be pending until the next frame arrives. An interval that includes it cannot count a pass; an older interval need not include that frame. Check the interval's evidence status, or select a step that is over.

A run that does not record the app, and frames the pixel capture policy withholds from judges, make the check an error; a recording that failed leaves it inconclusive. None of them lets a required check pass.

`retest run` records apps when recording is requested and gives evaluation checks their recording and step intervals. Browser diagnostics checks receive a read-only snapshot of the selected app's bounded records and capture states, with the attempt and session identity preserved. Taking a snapshot leaves collection running. A part that is disabled or unavailable stays so; a check with no usable selected part is inconclusive. Live native diagnostics do not yet supply this view and are reported unavailable for evaluation. The real-Chrome frame integration also exercises the gathering and settlement path directly against the media process.

### Records

A check that ran, was cancelled or, for a host's check, never ran writes an `evaluation.finished` event, always the parent's, so a result rebuilt from the events lists the same checks as `result.json`. A check refused before the parent took it, as when no test was running, writes none. Each test's result lists its checks in `evaluations`: the test's own in the order they ended, then the host's. A test's own checks are numbered `evaluation-1`, `evaluation-2` and so on in each attempt. A record holds the check's id, its source, mode, judge and verdict, each criterion with its verdict and citations, a SHA-256 of the criteria and context as the judge received them, the evidence, the justification, a reason when there is no judged verdict, a failure or a warning, and the evaluator: provider, model, model revision, evaluator version, instruction version, the sampling the call sent, any setting it did not send as given with the provider's reason, latency and token usage when given. A piece of evidence names its kind, its SHA-256 and size, and for a screenshot the app, session, attempt, capture time, pixel size and file. A frames record names the interval on the run's clock and the step, each frame sent with its capture time, file, hash and what the recording made of it, the stretches with no frame, how many frames reached the media process and how many it kept, the frames the bounds left out and those not placed, and its status: `complete`, or `partial` or `unavailable` with the reason. A diagnostics record names the parts selected, each part's capture state, the ids of the records sent, how many the bound left out, and the file holding the text the judge received. The bytes stay in the run folder and the text stays out of the record.

The judge's words, every reason, and every string an evaluator or its provider returns, model names included, pass through the redactor before Retest keeps them. Screenshots are not image-redacted. A check consults the pixel policy before capture and again over the capture span before saving or sending pixels. A refused capture saves and sends no image. The policy cannot infer secrets an app displays outside a declared withholding stretch; text redaction does not hide them in an allowed image.

A check that did not pass adds its lines to its test's failure card, under the card's other lines: the check, each criterion, what the judge said and the evidence, then one line for each check that passed. For a failed check the card reads:

```text
    AI check failed
    The AI check evaluation-1 failed: the judge found "saved" not met. It said: "The banner reads 'Could not save'."

    AI check         evaluation-1 failed, required, judge visual (anthropic claude-sonnet-5-20260901)
    Criterion        saved: fail, cites e1
    Judge said       "The banner reads 'Could not save'."
    Evidence         e1 screenshot of web 1280x720 .retest/runs/…/artifacts/…-evaluation-1-….png
```

A warning prints under its test, even a passing one, with a `!`. The summary gains a row counting the required checks by verdict, then advisory passes and warnings, such as `AI checks  1 failed · 3 passed · 1 warning`. The agent report puts the same lines under each failure, and a `warn` line under each passing test that has a warning. `retest inspect --test` shows each check in the timeline.

### The AI SDK adapter

`@rehearsal-labs/retest/evaluation/ai-sdk` is a judge over the Vercel AI SDK for Anthropic, OpenAI and Azure OpenAI deployments. Retest does not install the SDK: install `ai@^7.0.127` with `@ai-sdk/anthropic@^4.0.71`, `@ai-sdk/openai@^4.0.83` or `@ai-sdk/azure@^4.0.90` yourself. They are optional peers of Retest. Without them, a check that names the judge fails its setup with `evaluation_error`, naming the missing package, and every other test runs.

Options: `provider`, `anthropic`, `openai` or `azure`, and `model`, the model id, both required; `temperature` and `topP` when you want them; and `baseURL`, an endpoint you name, by default the provider's public API. `baseURL` must be https, or http only to this machine (`localhost`, `127.0.0.1` or `::1`), so the key and the evidence never cross a network in clear text. Credential: `apiKey`. The adapter makes its own provider instance with your key and an endpoint, so it uses no gateway and no environment variable of the SDK's own. It ignores `ANTHROPIC_BASE_URL` and `OPENAI_BASE_URL`: to send judge requests through a gateway or to a data-residency endpoint, set `baseURL`. Before this change, a judge without `baseURL` left the endpoint to the SDK, which read those variables and sent your key wherever they pointed.

The provider decides which sampling settings it sends. OpenAI and Azure drop `temperature` and `topP` for a model the SDK takes to be a reasoning model, judging by its id, or on Azure by the deployment's name. Anthropic drops them for some models, and caps `temperature` at 1. Each record keeps under `sampling` only what the call sent, and names a dropped or changed setting in `samplingNotSent` with the provider's reason. None of the three provider packages sends a seed, so the adapter refuses `seed`.

The adapter asks for structured output with retries off and no tools: Anthropic's native output format, and OpenAI's strict JSON schema. It asks OpenAI and Azure not to keep the request, with `store: false`. Anthropic's API has no such setting, so Retest claims nothing about what Anthropic keeps. It writes app text into the request as a JSON string, so nothing in it can end an evidence item. It checks the answer before Retest checks it again. A host that bundles the SDK can call `createAiSdkEvaluatorWith(setup, load)` from the same export, and the adapter loads `ai` and the provider's package through `load` instead of `import`.

For a model deployed on an Azure OpenAI resource, install `@ai-sdk/azure` and set `provider: 'azure'`. `model` is the name of your deployment, not a model id. Name the endpoint with `resourceName`, the resource's name, or with `baseURL`, such as `https://<resource>.openai.azure.com/openai`. Give exactly one of them. A judge with both or neither fails its setup, and the message names both options. Retest's stand-in tests exercised two shapes, `<resource>.openai.azure.com` by name or by that base URL. One live run used a third against a real deployment: a base URL on `<name>.services.ai.azure.com/openai/v1`, with no `apiVersion`. Foundry project addresses (`<name>.services.ai.azure.com/api/projects/...`) and `.cognitiveservices.azure.com` addresses are untested. Leave `apiVersion` out unless your endpoint needs one: the SDK then sends `api-version=v1`, and Microsoft's v1 API does not need a dated version. The adapter refuses `apiVersion` where the SDK would send none: a base URL whose path ends in `/openai/v1`, a Foundry project address, or a host outside Azure's own. Read the key from a variable of your own. The usual name is `RETEST_EVALUATION_AZURE_KEY`, which Retest's live check also reads. The adapter gives the SDK the key and the endpoint itself, so the SDK never reads `AZURE_API_KEY` or `AZURE_RESOURCE_NAME`. Each check sends one request to the Responses API at that endpoint, naming the deployment as its model, with the key in the `api-key` header, a strict JSON schema, `store: false`, retries off and no tools.

```ts
azure: {
  adapter: '@rehearsal-labs/retest/evaluation/ai-sdk',
  credentials: { apiKey: env('RETEST_EVALUATION_AZURE_KEY') },
  options: { provider: 'azure', resourceName: 'my-resource', model: 'my-deployment' },
  accepts: ['text', 'images'],
},
```

Its tests ran ai 7.0.127, @ai-sdk/anthropic 4.0.71, @ai-sdk/openai 4.0.83 and @ai-sdk/azure 4.0.90 against a local stand-in for each provider's API, from the packed package. The stand-in answered at Azure addresses, and at `api.anthropic.com` and `api.openai.com` for judges with no `baseURL`, while `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `AZURE_RESOURCE_NAME` and the providers' key variables named other values. They prove the request the SDK sends and how the adapter reads the reply. One live run has called a provider: an Azure AI Foundry deployment judged one text check and one screenshot check through the adapter, and both passed. Anthropic and OpenAI have not been called, so their model ids on this page are untested. The live checks skip by name when their keys are not supplied.

### A judge of your own

An adapter module's default export takes the setup and returns an evaluator. `EvaluatorFactory` and the types around it come from the root export.

```ts
import type { EvaluationRequest, EvaluatorFactory, JudgeAnswer } from '@rehearsal-labs/retest'

// Your own call to the model: it sends the request and reads the reply. Retest does not supply it.
declare function askHouseModel(token: string | undefined, request: EvaluationRequest): Promise<{ criteria: JudgeAnswer['criteria']; summary: string }>

const judge: EvaluatorFactory = ({ credentials, options }) => ({
  identity: { provider: 'house', model: String(options['model']), version: 'house-judge/1' },
  async evaluate(request) {
    const reply = await askHouseModel(credentials['token'], request)
    return { criteria: reply.criteria, justification: reply.summary }
  },
})

export default judge
```

`evaluate` receives the request described above and returns the answer. Use `request.instructions` as the system prompt, keep the evidence apart from it, stop when `request.signal` aborts, and never send a tool. Retest checks whatever comes back.

## Console and network diagnostics

On Chrome and WebKit, each test's pages have their console, their uncaught errors and their requests recorded, in passing and failing runs alike. On Firefox, their requests are recorded. Nothing in them fails a test unless the config asks: a test may well exercise a 404 or an error message on purpose. What follows describes Chrome's records; [Per engine](#per-engine) says what WebKit records and leaves out, and why Firefox records requests only.

```text
<run>/diagnostics/<test>-<attempt>.jsonl         one file for each test's page, named with the app in a run from a config
```

### What is captured

- Console messages: each type as Chrome names it (`log`, `debug`, `info`, `warning`, `error`, `table`, `assert`, `count`, `trace`, `dir` and the rest), its level, its text, the address, line and column it came from, and whether it came from the page's main frame or an embedded one. The text is the arguments as the console shows them: strings as written, other values as Chrome describes them, an error with its stack, a function by the first line of its source, and an object's properties one level deep as Chrome previewed them, strings in quotes. Chrome cuts a value of 100 characters or more in a preview, keeping its start and its end; Retest keeps none of such a value and writes `(cut)`, since a secret cut in two is one the redactor can no longer find. Retest never reads a page object itself, so no getter of the page runs, and it keeps no handle to one. `%s` and the other format directives are left as written.
- Chrome's own entries, such as `Failed to load resource`, with `origin: 'browser'` and the request each is about.
- Runtime errors: an error the page threw and did not catch, and a promise rejected with no handler, each with Chrome's own line, such as `Uncaught Error: boom`, and the first frames of its stack. A rejection the page handled later is marked `handledLater`, and counted apart from the errors it never handled.
- Requests: each hop's method, address, resource type and frame; its response's status and content type, whether a cache or a service worker answered, when Chrome says, and the protocol; when it finished, how long it took by Chrome's own clock and how many bytes Chrome counted; or why it failed. A 404 or a 500 is a response with that status. A refused connection, a name that does not resolve or a cancelled request is a failure, with Chrome's reason and no status. Chrome ends an error answer with no body with a failure after the response; it counts once, as the HTTP error, and the requests of the error page Chrome shows instead are marked `out_of_scope`. Each hop of a redirect is a request of its own, and its response names the next. A request still open when the test ends is marked pending, with how far it got and why.
- A duration or a size Chrome did not give is left out, never written as zero.

### What is left out

- No header and no body, of a request or of a response. Cookie, Set-Cookie and Authorization never reach a file.
- Every address field, and every address with a scheme in a text, such as the frames of a stack, loses its user name and password, its query, written `?…`, and its fragment, written `#…`. A path segment that looks like a token is written `…`: a JSON Web Token, or, unless it is a file name, a version or a date, a segment of 12 digits or more or of 16 letters and digits or more. A long slug is hidden too, once it holds 16 letters and digits; `buy-milk` is kept. A `data:` address keeps its media type only. An address without a scheme inside a text, such as `/api?token=…` in a message, is kept as the page wrote it, after the redactor has read it.
- Every text from the page passes through the redactor before its addresses are cleaned and before it is cut, so a secret the page logs, throws or puts in an address reads `{{name}}`. A text longer than four times the message limit is first cut to that length, and the redactor reads that much, holding back a tail that may be the start of a secret; what lay beyond the cut is never read and never kept. The files are redacted again when the run ends, as logs are.

### Scope

Capture starts on each test's page before it opens anything, and ends once the test body and the parent's checks are over, before a failure screenshot and before the page closes. Each result and each artifact names its engine and what it covers. On Chrome:

- Covered: the page's document; the frames Chrome renders in the page's own process, frames of the page's origin among them; a dedicated worker's console messages, which Chrome forwards with their level only.
- Not covered: a frame of another site, which Chrome runs in a process of its own; a dedicated worker's requests; a service worker's own messages and requests; shared workers. A request Chrome hands to one of these, such as a worker's own script or the document of another site's frame, is marked `out_of_scope` rather than pending. A response a service worker answered for the page is recorded, with `serviceWorker: true`.

### Per engine

Each capture names its engine in `scope.engine`, and what it covers:

| Engine | Console covers | Network covers |
| --- | --- | --- |
| Chrome | the page's document, frames in the page's process, a dedicated worker's messages | the page's document, frames in the page's process |
| WebKit | the page's document and its frames, of its own site and of others | the page's document and its frames, of its own site and of others |
| Firefox | nothing: the console is `unavailable` | the page's document and its frames, of its own site and of others |

The same diagnostics pages ran on each engine on macOS, in thirteen cases with the same assertions. Chrome and WebKit passed all of them:

- each console level and the other console types, every argument of a message, and the frame or worker each record came from, with the scope matching what arrived;
- uncaught errors and unhandled rejections, each as its own kind;
- a 404 and a 500 apart from a refused connection, each hop of a redirect, durations by the engine's own clock, and a request left pending;
- capture into another site and back, and across a reload;
- two pages at once, a browser shared by two files, and a stopped run;
- the entry and request limits, with `requireComplete`;
- secrets in messages, errors, addresses and stacks;
- the `strict` policy, on runtime errors and on HTTP errors with an allow list;
- a test that fails its own check, a quiet page, capture turned off, a closed page, and a browser lost mid-capture.

The byte limit, the cut of an oversized message, a renderer crash, the reports and `inspect` ran on Chrome only.

WebKit's records differ from Chrome's as follows. A field WebKit does not give is left out.

- A response names no protocol, and a redirect's hop no size.
- A message names its frame when WebKit names the script it came from. A message the browser logs names none, unless it is about a request.
- A dedicated worker's messages are not captured. Its own requests are left out, and its script counts as the page's request.
- `console.count` is recorded at the debug level, as WebKit reports it.
- A message or a repeat that comes without WebKit's own time is counted as unread, so the console capture is partial. Retest never stamps it with its own clock.

On Firefox, Retest records no console message and no runtime error. Firefox 158.0.1, like 133.0.3 before it, runs enumerable getters while serializing logged objects before delivery. Its log subscription ignores `serializationOptions: { maxObjectDepth: 0 }`, although that option works on script results. A primitive-only filter after delivery cannot prevent those side effects, so Retest does not subscribe. Each page's console is `unavailable`, with that reason. A probe on the real browser found getters run in nested objects too, while strings, numbers, a plain data object and a DOM node ran none. Firefox requests are recorded, with these differences from Chrome:

- A request a dedicated worker makes is recorded as the page's, since Firefox names it by the page.
- A request has a resource type only when it is a navigation's document.

The thirteen cases ran on Firefox and passed for its requests: the frames, the 404, the 500 and the refused connection, the redirect, the pending request, capture across sites, two pages at once, the shared browser, the stopped run, the limits, a secret in an address, and a lost browser. Network rules of the `strict` policy judge as on Chrome. With its console unavailable, `requireComplete` and a `strict` rule on runtime or console errors end each Firefox test as `reporting_failed`.

### Capture status

A test's result lists each page's capture in `diagnostics`, with a state for its console and one for its network:

- `complete`: everything in scope from start to end. Zero records means the page produced none.
- `partial`, with a reason and the counts: records were dropped at a limit, the browser sent an event Retest could not read, or the page crashed or its connection ended. What came before stays.
- `unavailable`, with the reason: capture never started, or its file could not be saved. No file claims a capture.
- `disabled`: the run turned capture off.

### Limits

Each test attempt, all its apps together, keeps at most 1000 console messages and runtime errors in 1 MiB, and 1000 request hops in 2 MiB. Each message is cut at 4096 characters, and each stack at 20 frames. A cut message or error text keeps its full length beside it; a cut address is marked `urlTruncated`, with no length; and the short fields, such as a method, a status text, a failure reason, a function name, a content type or a protocol, are cut to their own limits with no mark. A record past a limit is dropped and counted. A request is kept only while the attempt can also hold its response and its end, so a kept request never loses them. These are bounds, not tuned numbers.

### The config

```ts
diagnostics: {
  strict: { runtimeErrors: true, httpErrors: true, allow: ['/favicon.ico'] },
  requireComplete: false,
  limits: { consoleEntries: 1000, consoleBytes: 1048576, requests: 1000, networkBytes: 2097152, textLength: 4096, stackFrames: 20 },
}
```

- `capture: false` records nothing, and every result says `disabled`.
- `strict` fails a test that otherwise passed when its pages had any of what it names: `runtimeErrors`, leaving out a rejection the page handled later; `consoleErrors`, written by the page's own code or its workers; `transportFailures`, leaving out a cancelled request and the failure that ends an error answer; and `httpErrors`, a status of 400 or more. A record whose text or address holds an `allow` entry is not counted. Retest's own process decides from the records it kept, whatever the test code does. The test fails with `host_check_failed`, naming the counts and each record by its session and id, such as `Records: k3v9q0x2mb:web e1, n4 in diagnostics/….jsonl`, and the run exits 1. A message's text never enters the failure. A failure the test already had stays first, with the policy's after it in `details.also`.
- A strict rule never passes on capture that was not all there. When a kind a rule reads, the console for `runtimeErrors` and `consoleErrors` and the network for the others, is not `complete`, as when debug lines used up the limit before the error, the test is `error`, with `reporting_failed` saying the policy could not judge it, and the run exits 2. When a strict rule also matched, the match comes first: the test is `failed` with `host_check_failed`, the run exits 1, and `reporting_failed` follows in `details.also`.
- `requireComplete: true` keeps a test from passing when any of its capture is not `complete`: the test is `error`, with `reporting_failed`, and the run exits 2. Capture that was lost never replaces a failure the test already had.
- A program passes the same block as `RunOptions.diagnostics`, which replaces the config's whole block. A block that cannot be read refuses the run before any test runs.

### Reports

The terminal shows counts, never what a message says. A failed test's card has a line for each page, naming a partial or unavailable capture with its reason, and, beside its artifact, what the capture covers:

```text
    Diagnostics      web: console 18 entries, 2 errors, 1 warning, 2 runtime errors · network 14 requests, 2 HTTP errors, 1 failed, 1 pending, 2 out of scope · .retest/runs/…/diagnostics/….jsonl
    Scope            web: console covers top level document, same process frames, dedicated workers; network covers top level document, same process frames
```

The summary gains a row when the pages did something worth a look, a capture was partial or unavailable, or a record was cut, counting in this order runtime errors, console errors, HTTP errors, failed requests, partial captures, unavailable captures and records cut, such as `Diagnostics  2 runtime errors · 1 console error · 1 HTTP error · 1 failed request · 1 partial capture · 3 unavailable captures · .retest/runs/…/diagnostics`. So a run on a driver that collects nothing never prints what a complete, quiet capture prints, which is nothing. The agent report has the same, as a `diagnostics:` line and lines under each failure.

`retest inspect --test` shows each page's capture under the timeline: its counts, what it covers, its first 50 console entries and a table of its first 100 requests with method, address, status, duration and failure; the artifact and `--json` keep them all. Each row is at its time since the test started, on the timeline's clock, with the action that was running then. A time says when something happened, never that an action caused it. With `--json`, each page's lines are under `diagnostics`.

### Records

`diagnostics.started` is written as capture starts, with its scope, its limits and the policy, and `diagnostics.finished` as it ends, with the page's summary and its artifact. A capture whose run was cut off before its end is `unavailable` in the rebuilt result. A run stopped while a page is still starting its capture waits for no page: the test is interrupted, and that capture is `unavailable`.

An artifact is JSON lines: `capture.started`, the records in the order they came, and `capture.finished`. The records are `console`, `runtime_error`, `network.request`, `network.response`, `network.finished`, `network.failed` and `network.pending`. Each carries its test, attempt, app and session, and its target in a run with variants. Console messages and errors are numbered `c1`, `e1` and on, and request hops `n1` and on; a hop's later records carry its id. AI checks receive no diagnostics.

## Mocked responses

On Chrome, a test can answer its page's requests itself, or refuse them, before they leave the browser:

```ts
await page.route('**/api/tasks', { status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 1, title: 'Stubbed' }]) })
await page.route('**/api/slow', { abort: 'connectionrefused' })
await page.route(/\/api\/tasks\/\d+$/, { status: 404, body: 'Not found' })
await page.goto('/') // the page renders the stubbed list
await page.unroute('**/api/tasks')
```

`page.route(pattern, answer)` answers every request of the page whose address `pattern` matches, from then on:

- `pattern` is a glob or a `RegExp`. A glob matches the whole address, query included: `**` matches any run of characters, `*` any run without a `/`, and every other character only itself. It starts with `*` or with a scheme, such as `https://`, and any other glob fails `usage`. A `RegExp` is searched for anywhere in the address, with its own flags. The fragment is no part of what is matched, since the request Chrome holds has none.
- `answer` is data, since no function crosses from the test's process to the one that drives the browser. A response is `{ status?, headers?, contentType?, body? }`. `status` is 200 unless given, from 200 to 599. Its phrase is the standard one, such as `Not Found`, or `Status 599` for a status that has none. `contentType` sets the `Content-Type` header. `body` is text, sent as UTF-8, or bytes. A 3xx with a `location` header is followed, as from a server.
- A refusal is `{ abort }`. It fails the request with one of Chrome's network errors, in lower case: `aborted`, `accessdenied`, `addressunreachable`, `blockedbyclient`, `blockedbyresponse`, `connectionaborted`, `connectionclosed`, `connectionfailed`, `connectionrefused`, `connectionreset`, `failed`, `internetdisconnected`, `namenotresolved` or `timedout`. An answer with a refusal and a response fails `usage`.
- A later route answers before an earlier one. A request no route matches goes on unchanged, through the target's proxy as any request does.
- `page.route()` resolves once Chrome holds the requests the route matches, so a `goto` after it meets the route. It needs the app to itself, as an action does, within the action budget.
- `page.unroute(pattern)` removes every route added with that pattern, written as it was added: the same glob, or a `RegExp` with the same source and flags. A pattern no route was added with fails `usage`.
- Routes belong to the page and end with it. A page the page opens shares one set of routes with it, whether or not `page.popup()` waited for it: a route added or removed through either changes both.
- A change takes effect once Chrome confirms it. One Chrome did not confirm in time fails, and leaves the routes as they were.
- Chrome may refuse an answer when a request arrives. Retest then fails that request, so the page sees a network error and never waits. The test fails `setup_failed`, naming the request. No answer the checks above let through was found that Chrome refuses, so this was run against a stand-in browser only.
- A route answers the page's own requests and those of its frames of the same site: a document, a fetch and an image were run. It does not answer a frame of another site, which Chrome keeps apart from the page. A request a service worker answers for the page passes the routes too: Chrome sends it through the worker, never the page, so it reaches the network as the worker sends it.

A mocked body is test data: Retest never treats it as a secret, and a secret written into one is the test's to keep out. What the page shows of it is page text, read and redacted as any page text is, so a secret the test types into a page a route served still reads as its name in every report.

Each `page.route()` and `page.unroute()` writes a `route` event at its line: `operation` (`add` or `remove`), `pattern` as the test wrote it, and for an added route its `answer`: the status, the content type, the header names and the body's size, or the error it refuses requests with. A body or a header's value never reaches an event. A removal records how many routes went, in `removed`. An answer Chrome refused writes `operation: 'answer'`, with the request's origin and path in `url` and the failure. A pattern is redacted whole before it is cut to the message limit, and a secret in a `RegExp` is hidden as the expression writes it, escaped. The HTML report and `inspect --test` show each as a step, such as `page.route('**/api/tasks') answers 200, application/json, 21 bytes`.

In the diagnostics, a response a route gave, or a request it refused, is recorded as any other, with `mocked: true` and the route's pattern in `route`. Each hop of a redirect is marked on its own: a 3xx a route gave is marked, and the page it leads to is not, unless a route answers that too. A request whose answer Chrome refused adds Chrome's reason in `routeRefused`. The HTML report's network section writes "mocked by page.route('**/api/tasks')" under it.

On Firefox and WebKit, `page.route()` and `page.unroute()` fail `unsupported`, naming the engine. On an Electron app's page they are a type error, and its window refuses them by name. Routes were run on Chrome on macOS.

### Routes on the Playwright driver

On the Playwright driver (`RETEST_DRIVER=playwright`), routes follow Playwright's rules on Chromium, Firefox and WebKit, and a page's browser context takes routes too:

```ts
await page.route('/api/tasks', { contentType: 'application/json', body: '[]' }) // read against the app's base URL
await page.route('**/api/{tasks,users}', { status: 404 })
await page.route(new URLPattern({ pathname: '/api/tasks/:id' }), { status: 404 })
await page.context().route('/terms', { contentType: 'text/html', body: '<h1>Terms</h1>' }) // answers popups too
await page.unrouteAll()
await page.context().unrouteAll()
```

- A glob follows Playwright's rules: `*` matches any run without a `/`, `**` any run, `**/` after a `/` nothing or whole path segments, `{a,b}` either word, and `\` makes the next character itself. A glob that starts with neither `*` nor a scheme is read against the app's base URL, so `/api/tasks` matches only that address and `?` marks its query. An empty glob matches every request. A glob with its braces out of order fails `usage`.
- A `URLPattern` is matched by its parts, case and all. It crosses to the browser's process as its parts, so an `ignoreCase` given when it was made is not carried. `unroute()` takes away a route whose pattern has the same parts.
- `status` is any whole number. A status the browser will not take fails the request in the route's place, as above.
- `page.context().route()` answers every page of the app's browser context: the page, and every popup it and its popups open, the popup's first document included. A page's own routes answer only that page and its frames, never a popup, which has routes of its own. A request both match is answered by the page's route. Within each, a later route answers before an earlier one.
- `page.unrouteAll()` and `page.context().unrouteAll()` take every route of the page or of the context away. With none, they pass. They take Playwright's `behavior`, which changes nothing: Retest's routes answer with data, so no handler of theirs is still running when they go.
- A secret is never typed into a document a route served, of the page or of its context, a popup's first document included (R1). The fill fails `not_actionable`: "Could not fill getByLabel('Password') with {{password}}: the page shows a made-up response, and Retest never types {{password}} into one. Retest did not type it."
- While any page of a context has a route of the context, Playwright answers none of the context's requests from the browser's cache, as it does for any context that routes.
- Each change writes a `route` event, with `scope: 'context'` for a route of the context, and `operation: 'removeAll'` for `unrouteAll()`, which takes no pattern. The report writes `context.route('/terms') answers 200, text/html, 14 bytes` and `context.unrouteAll() removed 1 route`.
- In the diagnostics, a hop a route of the context answered or refused adds `routeScope: 'context'` beside `mocked` and `route`, and the HTML report's network section writes "mocked by context.route('/terms')". A popup's own requests are not captured, as before.

On Retest's own drivers, nothing of this changes: a glob is a whole address, `status` runs from 200 to 599, and a popup shares the routes of the page that opened it. `page.context().route()`, `unrouteAll()` and a `URLPattern` fail `unsupported` by name there: "context.route() runs on the Playwright driver, and this page runs on Retest's own driver. Use page.route() on each page instead." The checks a glob and a status get there now come from Retest's process that drives the browser, after the call is made, with the same class and words as before.

## Native diagnostics and screenshot checks

The internal native collectors use an owned app's stdout and an explicitly declared network metadata file. They do not subscribe to the machine's logs. TaskPhone's stdout comes through the launch proxy's pipe in `simctl launch --console`; TaskDesk's stdout comes through the pipe its launcher opened. A line names its test, attempt, app, session, owned pid and source (`simctl-stdout` or `macos-stdout`). Text is redacted and bounded before persistence. Native lines retain `consoleType: 'stdout'` and `origin: 'native'`; they supply no JavaScript exception or console-error classification.

The fixture service's `--network-log <file>` supplies versioned JSON lines with method, route, status, measured request time, client and completion status. The collector opens that declared file before app launch, then reads appended records for `ios` or `macos` only. Request, response and completion records retain the app's identity and `app-network-file` provenance. No header or body is accepted. Routes pass through redaction and URL sanitization. The launch owner must keep each file/client interval exclusive to its attempt: the service's client name cannot distinguish two simultaneous copies of the same app.

Both sources report `complete`, `partial` with a reason, `unavailable` with a reason, or `disabled`. A native source with no records never claims `complete`. An app with no declared network source says `unavailable: the app provides no network source`. A declared file that is missing or unreadable says so. Overflow, an invalid record or an interrupted line preserves the records already kept and reports `partial`. The same diagnostics limits and parent policy apply; a strict JavaScript error rule cannot pass on native stdout.

Native screenshot evidence uses the session's actual PNG and named capture source: `executor-screen`, `simulator-display` or `window-crop`. Each saved image retains its test, attempt, app, session, capture reference, capture time, run-clock time and PNG hash. A check selecting several apps keeps those values for each image; their timestamps do not claim simultaneous capture. The parent freezes the pixels and judges the answer under the existing required-check rules. A later pass cannot clear an earlier required failure. Exact task identity and synchronization still need deterministic assertions.

Screenshots are pixels. Text redaction does not hide a secret displayed in an image. These proofs use screens with no secrets; no pixel masking capability was added. The native proof uses the local fake evaluator's decoded pixel-hash mode, which requires no model credential and measures the evidence path, not a live model's accuracy.

A native target names its sources under `diagnostics`, such as `diagnostics: { network: { path: './service/network.jsonl', client: 'ios' } }`. `logs` is `'stdout'` unless you set `'none'`. With `'stdout'`, Retest launches the app itself and reads its standard output from a pipe. On the simulator it uses `simctl launch --console`. On macOS it starts the app's executable and then activates the app, because the macOS runner drives only an app it launched or activated. With `'none'`, or in a run with `capture: false`, the executor launches the app, a log Retest did not keep says `unavailable: the app provides no log source`, and the capture's scope lists the app's process as not covered. `network` names the metadata file, relative to the config, and the client name its records give this app. An app without it says `unavailable: the app provides no network source`. The config refuses two apps that declare one file and client, and two targets of one app on different simulators, naming both keys. While an app with a network file runs, it holds a lock for that file, which the system lets go if Retest's process dies, so a second run on the same Mac, in this process or another, that would read the same file fails that app's setup by name instead of mixing the two runs' records. Both sources start before the app launches and finish once the body, its dispatched commands and the parent's checks are over, before anything closes. The result, the events, the artifact and `inspect --test` show them as they show a browser page's capture. It ran with the fixture apps on an iOS 26.5 simulator and on macOS. The network file cannot tell two copies of one client apart.

## Run the example

The example project is in [examples/tasks](../examples/tasks). Start the fixture app in one terminal. It prints its address, such as `http://127.0.0.1:53124`:

```sh
node fixtures/task-app/cli.ts              # a working app
node fixtures/task-app/cli.ts --mode broken  # saves the title without its last character
```

Run the example from its folder in another:

```sh
cd examples/tasks
export TASK_APP_URL=http://127.0.0.1:53124
export TASK_APP_PASSWORD='correct horse battery staple'
export RETEST_CHROMIUM=/path/to/chromium   # the second desktop browser
node --conditions=retest-source ../../src/cli/main.ts run
node ../../node_modules/typescript/bin/tsc -p tsconfig.json
```

Against the working app all 15 tests pass, and the `signed-in` setup with them. Against the broken app five fail with a failure card. The example's `tsconfig.json` resolves the package to its source in this repository; a project that installs it leaves `customConditions` out.

Milestone 1's example still runs without a config: `retest run examples/task.retest.ts --browser <path> --base-url <url>`.

## Run tests

```sh
retest run                                   # every .retest.ts file under this folder
retest run tests/tasks.retest.ts:22          # the test, test.for or test.describe declared on line 22
retest run --tag "smoke and not slow"
retest run --grep "/^tasks > saves/i"
retest run --target desktop=chromium
retest run --last-failed
```

With a config and no files, `run` and `list` take every `.retest.ts` file under the folder. They skip `node_modules` and folders whose names start with a dot.

### Choosing tests

- `--grep text` keeps tests whose full title contains the text. The full title is the `test.describe` names and the test's name, joined by ` > `. `--grep /pattern/flags` matches a pattern instead; the `g` and `y` flags are refused.
- `--tag "expression"` keeps tests whose tags satisfy it. It reads `and`, `or`, `not` and parentheses. A tag the config does not list is a usage error that points at it.
- `file:line` keeps the test, `test.for` or `test.describe` declared on that line. Add `#row` to keep one row of a `test.for`, as in `tests/tasks.retest.ts:22#2`. The rows count from 1, and `list` and a failure card's rerun command show each row's number.
- `--last-failed` keeps the tests the last run did not pass: failed, ended in an error, or not run. Each is kept for the variant that did not pass. Every run writes them to `.retest/last-run.json`.
- `--target app=name` keeps the runs that use that target for that app. Repeat it for other apps. A test that does not use the app is left out.

The filters combine: a test runs when it passes all of them. The setups the chosen tests need run too. A selection that keeps nothing exits 2 and says why.

`test.only` narrows a run before the filters do. A run with `only` checks less than its files hold, so it says so: `run.narrowed` names every `test.only` and `test.describe.only` with how many tests they kept, `result.json` keeps the same in `narrowed`, and the reports print a warning such as `test.only at tests/a.retest.ts:3 keeps 2 of 14 tests, so the run checks less than the suite.` The exit line adds `narrowed by test.only`.

When the `CI` environment variable is set to anything but nothing, `0` or `false`, a run whose files hold any `test.only` or `test.describe.only` is a usage error before any test runs, exit 2, naming each file and line. No browser starts. `--allow-only` runs it anyway. A program that calls `runFiles` asks for the same with `forbidOnly`, whose text ends the error's message.

A test declared with `test.skip` counts as chosen but does not run. A run whose every chosen test is skipped checked nothing, and exits 2 saying so.

### Other options

- `--config <path>` loads another config.
- `--reporter human|jsonl|agent`. With `jsonl`, stdout holds only event lines.
- `--timeouts action=500,test=3000` replaces some budgets.
- `--output <dir>` names a new run folder. Retest refuses one that holds files.
- `--workers <n>` sets how many test files run at once, each in a process of its own. The default is half the machine's cores, at least one. Setups run first, one after another, so every saved state exists before a test starts from it. `--workers 1` runs the files one after another. Tests in different files run at the same time, so two that share something outside the page, such as one account or one counter on a server, can disturb each other: give each its own, or hold a [lock](#locks), as the example's count of saves does.
- `--browsers <n>` sets how many browsers a target's tests are spread over, each worker keeping to one. The default is one browser for each worker that has a file to run. A target that runs a share of the run's tests, as each target of a matrix does, gets that share of the browsers, at least one, and never more than the files that use it. One browser serves all its pages from a single process, which two workers already saturate; the human report says how many a target has, as in `started web=chromium  Chrome 154 · 3 browsers`, each further browser is a `browser.started` event with its `instance`, and its log is `logs/browser-…-2.log` and so on.
- `--allow-only` runs the tests marked only when `CI` is set, which otherwise refuses them.
- `--update-screenshots` writes every [screenshot baseline](#screenshots) the run's checks compare against, from the picture each settled on, and passes those checks. The reports say how many baselines it wrote.
- `--strict` makes the run count only clean proof: it exits 2 when a test passed with a rule's warning, such as a test that checked nothing on the page, and it refuses a test that asks for raw Playwright access. Without it, a warned run exits 0 and prints the warnings. See [Strict runs](#strict-runs).
- `--headed` shows every browser window. On the Playwright driver Retest's suite runs one shown test on each engine, on Linux, macOS and Windows. On Linux a shown browser needs a display: run Retest under `xvfb-run`, or set `DISPLAY` to one.
- `--keep` runs one test, `file:line`, and keeps the screen of a test that fails open as a session, for a coding agent to look at and try lines on. It goes only with `--config`, `--target` and `--strict`, and refuses any other option by name. See [Coding agents](#coding-agents).
- `--agent` and `--no-agent`. Retest prints the short agent report when `CLAUDECODE`, `CODEX_THREAD_ID`, `CODEX_SANDBOX`, `CURSOR_AGENT`, `GEMINI_CLI`, `AGENT` or `AI_AGENT` is set, unless you pick `--reporter` or `--no-agent`.

The human report labels each variant, as in `phone=pixel (emulated)`, and ends with a line for each target when there is more than one. A failure card's rerun command names the test by `file:line` and its variant by `--target`. On Windows, a card's commands are quoted for PowerShell and Git Bash, with the one exception [Windows](#windows) names.

### Budgets

Every wait answers to one of these budgets. The defaults are collection 10000, setup 60000, action 10000, navigation 30000, assertion 5000, test 60000 and cleanup 10000 milliseconds.

- `collection`: loading each test file.
- `setup`: launching a browser, opening each test's pages, and starting an app server without its own `timeoutMs`.
- `action`, `navigation` and `assertion`: one command each, and never more than the test has left. `goto` and every action take `{ timeout }` in milliseconds, as in `click({ timeout: 2000 })`, which sets that call's time, shorter or longer than its budget, as Playwright's does. `page.setDefaultTimeout(ms)` sets the time of every later call on that page that gives none of its own: each action, each wait such as `page.dialog()`, and each navigation. `page.setDefaultNavigationTimeout(ms)` sets the time of `goto`, `reload`, `goBack` and `goForward` alone, ahead of `setDefaultTimeout`. A popup starts with neither. Each takes a whole number of milliseconds from 1; Playwright's `0`, no limit at all, is refused, since every call stays inside the test's time. The parent keeps that time, whatever the test file's process claims, and cuts it to what the test has left. The call's `action.completed` or `action.failed` records what it asked for in `callTimeoutMs`, its own timeout or the page's default, and in `timeoutMs` the time it was given, which is shorter when the test's time left was. A failure card names the call as the limit only when its timeout was the one applied.
- `test`: one test.
- `cleanup`: commands a test left running, the failure screenshots, closing each test's pages, and closing the browsers at the end. A test that ran out of its time while its Chromium page was still opening another document waits one second for that page's failure screenshot on Retest's own Chromium driver, not the cleanup budget. A picture that comes within the second is kept; when none comes, its `evidence.failed` event says so. On the Playwright driver that picture gets the cleanup budget, as every failure screenshot does, and a Chromium page there is pictured by Chrome's own capture of what it shows while it opens the document.

Two fixed graces of one second sit on top:

- A test file's process has one second to stop once asked. Then Retest kills it.
- A browser that has not closed within the cleanup budget is killed with its process group. So is an app server still running one second after SIGTERM, or after Ctrl+C on Windows. On Windows, the process group is everything it started. Retest then waits one second more for it to go.

## Coding agents

A coding agent fixes an app from a red test, and writes new tests, through three doors that make the same calls and print the same words: the command line, the skill that `retest init` installs, and `retest mcp`. `retest guide` prints the skill, and `retest guide fix` one topic of it.

```sh
retest run tests/checkout.retest.ts:3 --keep    # the short trace; a failed test's screen stays open as s1
retest session look s1                          # the address, the page as a tree of roles and names, what came since
retest session look s1 --in 'region "Cookies"'  # one part of the page, named as a line of the look names it
retest session try s1 "await expect(page.getByRole('link', { name: 'Cart (3)' })).toBeVisible()"
retest session open                             # a fresh screen on the config's default app, for writing a test
retest session close s1
```

- `run --keep` runs the test in a session holder of its own, a process that keeps the screen after the command exits. A second `run --keep` closes the screen the last one kept. The run's result is written before the screen is kept, so nothing a session does changes a verdict.
- `run --keep --strict`, or `strict: true` in the config, makes it a strict run, which counts only clean proof: a test that passed with a rule's warning fails it with exit 2, and a test that asks for raw Playwright access does not run. Over MCP the `run` tool takes `strict: true`.
- `look` reads the screen once. On the Playwright driver (`RETEST_DRIVER=playwright`) it lists what a person can act on and what announces itself, as Playwright's own snapshot names them, cut at sixty lines. A password field's value is never in it, and every value Retest knows as a secret is replaced by its name. On Retest's own drivers the look gives the address, the title, the dialogs and the records, and says the tree needs the Playwright driver.
- `try` runs one line of test code on the screen, in a test file's process of its own, under every rule a test runs under: the runner judges each look, a secret is typed by name only, and no click is forced. The line sees the session's pages by their app names and as `page`, with `expect`, `secret` and `inbox`, and no variable of an earlier line. On a session opened to write a test, a line that passed is given back to keep in the test. On the screen a failed test kept, no line is: that screen shows the app as it fails, so a check that passes there checks the bug, and the test's checks stay as they are. A line that failed is never given back, and exits 1. A passing try is not a pass: only a run decides.
- A session takes one call at a time, and a second gets `concurrent_commands`. One call needs no session id when one session is open. A session ends after 30 minutes with no call and after 2 hours.
- `retest mcp` serves `run`, `open`, `look`, `try` and `close` as MCP tools over standard input and output, with the skill as its instructions. A request the client cancels stops its call. When its input ends, it closes the sessions it opened.
- Retest names a next step as a call, such as `next: look s1`. In a terminal `run` is `retest run` and every other call `retest session <call>`; over MCP each is the tool of the same name.

### Connecting an MCP client

The session holder reads secrets only from the environment of the process that started it, and a terminal and an MCP server reach the same holder only when they see the same temporary folder. So a client's settings pass on three things: every variable the config's `env()` secrets read, `PATH`, and the temporary folder (`TMPDIR`, and `TEMP` and `TMP` on Windows). Name the variables; never write a value into the settings file. A run can take minutes, so raise the client's tool timeout.

Claude Code, in the project's `.mcp.json`, started from a shell that has the variables:

```json
{
  "mcpServers": {
    "retest": {
      "command": "npx",
      "args": ["retest", "mcp"],
      "env": { "TEST_PASSWORD": "${TEST_PASSWORD}", "TMPDIR": "${TMPDIR:-/tmp}" }
    }
  }
}
```

Claude Code passes a `${VAR}` that is not set as its own text, so set every one. Codex, in `config.toml`:

```toml
[mcp_servers.retest]
command = "npx"
args = ["retest", "mcp"]
cwd = "/absolute/path/to/the/project"
env_vars = ["TEST_PASSWORD", "TMPDIR"]
tool_timeout_sec = 600
```

Start the client in the project's folder, or add `"--config", "/absolute/path/to/retest.config.ts"` to `args`.

## Run Playwright test files

`retest run --playwright` runs test files written for Playwright, unchanged, as far as Retest's compatibility goes. It is early, and the lists below are all of it. [The compatibility table](compatibility/playwright.md) runs a fixed corpus of Playwright tests under a pinned Playwright and under Retest, case by case, and says where they agree and which cases are declared gaps, counted out of all of them. A case agrees only when both runs end it alike, an intended failure at the same check on the same values, and only when both runs as wholes exit alike.

```sh
retest run --playwright --browser "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --base-url http://127.0.0.1:3000
retest run --playwright tests/checkout.spec.ts --browser /usr/bin/chromium --base-url http://127.0.0.1:3000
```

- Files end in `.spec.ts`, `.spec.js`, `.spec.mts` or `.spec.mjs`, or the same with `.test.`. With none named, Retest takes every `.spec.` file under the folder and leaves `.test.` files out, since a project's unit tests end the same way.
- `@playwright/test` and `playwright/test` resolve to Retest's own `@rehearsal-labs/retest/playwright`, wherever the file is. Neither package has to be installed in the project.
- Imports resolve as in Retest's own test files: `./helper` finds `./helper.ts`, then `./helper.js`, `./helper.mts` and `./helper.mjs`, then the folder's `index.ts` or `index.js`; `./helper.js` loads `./helper.ts` when that file exists; and the `paths` of the nearest `tsconfig.json` apply, as under "TypeScript and imports".
- What runs: `test`, `test.describe`, `test.beforeEach`, `test.afterEach` and `test.step`; the `page` fixture; `page.goto`, `reload`, `goBack`, `goForward`, `url` and `title`; `page.waitForURL`, `waitForLoadState` and `waitForTimeout`, and a locator's reads and `waitFor`, `clear`, `focus`, `blur` and `scrollIntoViewIfNeeded`, as [Reading the page and waiting](#reading-the-page-and-waiting) and [Actions](#actions) say; `getByRole`, `getByLabel`, `getByText`, `getByTestId`, `getByPlaceholder` and `locator`, on a page and on a locator; on the Playwright driver also `getByAltText`, `getByTitle`, the states and description of `getByRole`, XPath, `locator(selector, options)`, and a locator's `filter`, `and` and `or`, each matching as Playwright's does; a locator's `first`, `last` and `nth`; `page.keyboard.press`; a locator's `fill`, `click`, `hover`, `press`, `check`, `uncheck` and `selectOption`; on the Playwright driver also a locator's `dblclick` and `pressSequentially`, `page.keyboard.down`, `up`, `type` and `insertText`, Playwright's `button`, `modifiers`, `position`, `clickCount` and `delay` on the actions that take them, and `delay` on a key, as [Click options](#click-options) and [Holding keys and typing](#holding-keys-and-typing) say; `expect` with every locator, page and value matcher Retest has, each also after `.not`, with the options Retest takes; `expect.soft` and `expect.poll`.
- `selectOption` takes Playwright's forms. One option named by its label, `{ label: 'High' }`, or by its value, `{ value: 'high' }`, goes to Retest's `select`, which every driver takes. A bare string, which names the option whose value or label it is, a list, `{ index }` and an option named by several keys go to Retest's own `selectOption`, as [Choosing, ticking and scrolling](#choosing-ticking-and-scrolling) says: on the Playwright driver it chooses them with keys and answers the values chosen, and Retest's own drivers refuse them by name until they go in this release. A string that names two options, one by its value and one by its label, fails `ambiguous`. `null` is refused.
- `{ timeout }` on `goto`, `reload`, `goBack`, `goForward`, those actions and the matchers goes to Retest's own, which sets that call's time, shorter or longer than the budget, inside the test's time; so do `waitUntil` on the four and `referer` on `goto`. So do `page.setDefaultTimeout()` and `page.setDefaultNavigationTimeout()`. A matcher's other options go to Retest's matcher as they are, and one Retest leaves out, such as `useInnerText`, fails by name there.
- Everything else fails where it is used, as `unsupported`, naming the member: "page.dragAndDrop is not supported yet by Retest's Playwright compatibility." Nothing is skipped or dropped. Any other option is refused by name, such as `page.reload({ referer })`, `locator.click({ force })`, `locator.fill(value, { noWaitAfter })`, `locator.press(key, { noWaitAfter })`, `locator.selectOption(values, { force })` or `expect().toHaveText(…, { useInnerText })`, and so is `test.step`'s third argument. `getByRole('row', { name })`, `test.skip`, `test.only`, `test.use`, test details, a titled hook and a fixture other than `page` are each refused by name too. A test that meets one ends as an error at that line, and the run exits 2, or 1 when another test failed its checks.
- Files are not supported yet. `setInputFiles` is refused by name, since Playwright reads a path against the folder it runs in and Retest against the test file's. Retest's own `fileChooser` and `download` are refused too. A file picker the page opens fails the action that opened it, and Retest closes the picker.
- Playwright's `goto`, `reload`, `goBack` and `goForward` answer a response, and `selectOption` the values it chose. Retest's `selectOption` answers the values too; its `goto`, `reload`, `goBack` and `goForward` answer nothing, and neither does a `selectOption` that went to `select`, so under `--playwright` each of those answers a value that fails by name, as `unsupported`, the moment the test reads anything from it: "The response page.goto() returns is not supported yet by Retest's Playwright compatibility." Awaiting the call and leaving its answer alone is fine, and a call nothing awaited is still reported as not awaited.
- The rules are Retest's. A test that checked nothing on the page passes with a warning, a locator that matches several elements is ambiguous, an action is sent once, and `toHaveText` compares whole text.
- Finders follow Playwright's rules where Retest can. `getByText`, `getByLabel`, `getByPlaceholder` and a role's `name` match any part of the text in any case, unless `exact: true`; both trim the text and read each run of spaces as one. `exact` beside a `RegExp`, or on a role with no name, is left out, as Playwright ignores it. `getByLabel` also finds any element that an `aria-label`, or the text an `aria-labelledby` points at, names. Reports write these locators as the file wrote them. Retest's own test files keep Retest's defaults.
- Finders look inside open shadow roots, as Playwright's do. Under `--playwright` on Firefox or WebKit, a role or label lookup fails as `unsupported` when an open shadow root in its search could hold a match, as it does in Retest's own files.
- A table row by name is found on the Playwright driver by its cells' text, as Playwright finds it, and the types take it. Retest's own drivers refuse it by name when it runs, since Chrome's accessibility tree gives a row no name from its cells: take the row by position with `nth()`, or find a cell by name.
- What still differs from Playwright:
  - Names come from Chrome's accessibility tree, not from Playwright's own reckoning, for the roles that are not refused too. The comparison's corpus finds buttons, links, tabs, cells, column headers, headings, alerts, status lines and unnamed rows by role, and Playwright and Retest agreed on every one of those lookups.
  - `getByLabel` finds a form control that Chrome names by its `placeholder` or `title`, which Playwright's does not, and leaves out a form control Chrome leaves out of its tree, such as a hidden one, which Playwright's finds.
  - On Retest's own drivers, `toBeEnabled` and `toBeDisabled` take `aria-disabled` from the element or the nearest ancestor that has it, whatever the element's role. Playwright reads it only for an element whose role takes `aria-disabled`, such as a button, so a plain element inside an `aria-disabled` container is disabled to Retest's own drivers and enabled to Playwright. The Playwright driver reads it as Playwright does.
  - `selectOption` chooses with the keyboard, so the page hears the keys as well as `input` and `change`, where Playwright sets the choice from a script. It waits for the select to be visible, stable, enabled and not covered, where Playwright needs it visible and enabled. It refuses an option that several options name, where Playwright takes the first. It sends nothing when the select already holds the option, where Playwright sets it again and fires `input` and `change`. It works on the select itself, where Playwright also follows a `<label>` to its control. Both compare a label trimmed with each run of spaces read as one; Playwright also drops zero-width spaces and soft hyphens first.
  - A date, time, month, week, range or colour field is set by script, as Playwright sets it, and then read back: a field that keeps another value than the one given, as an empty date field for `'tomorrow'`, fails, where Playwright reports the fill done.
  - Budgets are Retest's: a test has 60 seconds and an action 10, where Playwright gives a test 30 seconds and an action no limit of its own. Both give a check 5 seconds.
  - A `{ timeout }`, or a page's default time, never runs past the test's own time, and a time of `0` is refused.
  - `goBack` and `goForward` with no entry that way stay where they are and pass, as Playwright's do, on the Playwright driver; on Retest's own drivers they fail instead of answering `null`.
  - `page.close()` runs the page's `beforeunload` handlers first, as a person closing a tab would, where Playwright's runs them only with `runBeforeUnload: true`. `runBeforeUnload` is refused by name.
  - `download.suggestedFilename` is a property, as in Retest 0.5.2, where Playwright's is a method: read it without `()`. A file picker's `multiple` is a property too, where Playwright has `isMultiple()`, which is refused by name.
- `playwright.config.ts` is not read. The browser, the base URL, the workers and the budgets come from the command line, or from `retest.config.ts`.
- The human report's first line says `playwright compatibility`, and `run.started.options.playwright` is true, so no reader takes the run for Playwright's own.

## Check the setup

```sh
retest doctor
```

`doctor` loads the config and checks everything a run needs, without running a test:

- For each target, it launches the browser once, reports its product, version and path, and closes it. A target with a proxy shows the proxy's address and bypass rules. `doctor` does not check the proxy itself, since each page's context uses it, not the launch.
- For each app with `start`, it starts the server, waits for `ready` and stops it. A server already running is left alone.
- For each app with only a `baseUrl`, it checks that the address answers.
- It checks that each secret's environment variable is set.
- For a target of an engine Retest pins a build of, it adds a `builds` row: the installed build the target runs, with its version and checksum, or what in it no longer matches its record; a target's own path, when it wins over an installed build; for a target that names no path, the installed build, which a Firefox target then runs and a Chromium or WebKit target runs once its path or variable names it; and for a Chromium or WebKit target that names no build, with none installed, the install command or the reason `retest install` refuses it. A folder in the cache for a build `retest install` refuses is never called installed: the row says Retest did not install or check it. Chrome and Edge run the browser the machine has and get no row. Only the cache is read; nothing is downloaded or installed.
- For a config with a macOS app, it reads whether the terminal or agent that runs Retest has Screen Recording, which the app's window capture needs. It asks macOS without a prompt and takes no picture; an iOS simulator app or a browser needs no such permission.
- For an iOS simulator or macOS target, it reads the executor its run drives, WebDriverAgent or the macOS runner, from Retest's cache: built, with its checksum, not built yet, with the command that builds it, or what in it no longer matches its record. Then it checks that the app bundle is at `appPath`. It starts nothing, and leaves what the app holds, the simulator, Xcode and Automation Mode to a run.
- It checks that Node is 24.12 or later, and starts Node with a test file process's flags, in the environment a run gives, to transform a snippet with an enum and a parameter property through Retest's own transform module and run it from a data URL; the project hooks take no part in that probe. Node gets a line only when one of the two fails.

Each problem comes with its fix. `doctor` exits 0 when everything is ready and 2 otherwise. When a browser or a server fails, the message points to its log, which is kept under `.retest/doctor/<time>/`. Otherwise `doctor` removes its logs.

## Run in a container

Retest never turns Chrome's sandbox off. On Linux the sandbox creates user namespaces, which Docker's default seccomp profile refuses. A container that runs Retest needs three things, and no capability:

- A user other than root. Chrome does not start its sandbox as root.
- A seccomp profile that allows the namespaces. [`docker/linux/chromium-seccomp.json`](../docker/linux/chromium-seccomp.json) is Docker's own default profile with five rules added, for the calls Google Chrome 154 and Chromium 154 were traced making: `clone` with `CLONE_NEWUSER`, with `CLONE_NEWUSER | CLONE_NEWPID | CLONE_NEWNET` and with `CLONE_NEWPID`, `unshare(CLONE_NEWUSER)`, and `chroot`, which the sandbox calls inside its own user namespace. Docker's default allows `chroot` only while the container keeps `CAP_SYS_CHROOT`; the added rule lets a container drop every capability. Chrome for Testing 153 runs with the profile too. Everything else stays as Docker has it.
- An init, `docker run --init`, to reap the processes a browser leaves as it ends. Without one they stay behind as zombies, and Retest reports the browser as still there after it closed.

```sh
docker run --rm --init --cap-drop ALL --security-opt seccomp=docker/linux/chromium-seccomp.json --user node <image> npx retest run
```

Without the profile, Chrome stops before it answers and the run exits 2 with the cause: "Chrome's sandbox could not start, because this system does not let the browser create user namespaces." The setuid helpers Debian (`chromium-sandbox`) and Google Chrome (`chrome-sandbox`) ship do not help in Docker. They create namespaces too, and Docker refuses those to a container without `CAP_SYS_ADMIN`.

Docker gives a container 64 MB of `/dev/shm`, which was enough for Retest's own tests. Debian's `chromium` command adds `--disable-dev-shm-usage` by itself when there is less. For Google Chrome and large pages, give the container more with `--shm-size`.

Outside a container, Ubuntu 23.10 and later restrict user namespaces with AppArmor instead. [Run on Ubuntu](#run-on-ubuntu) has the steps.

Retest's own checks run on Linux with [`docker/linux/run.sh`](../docker/linux/run.sh). It builds [`docker/linux/Dockerfile`](../docker/linux/Dockerfile), Node.js 24 on Debian 13 with Google Chrome and Debian's Chromium, and runs it as the user `node` with the settings above. With no arguments it runs every gate; `docker/linux/run.sh npm run test:unit` runs one.

## Run on Ubuntu

Ubuntu 23.10 and later let a program create user namespaces only when an AppArmor profile allows it. Chrome's sandbox needs them. The profiles AppArmor ships include one for Google Chrome at `/opt/google/chrome/chrome`, but none names a browser in a folder of its own, such as the Chrome for Testing that `retest install chromium` puts under `~/.cache/retest/browsers`, or under `$XDG_CACHE_HOME/retest/browsers` when that is set. That browser stops before it answers, and the run exits 2.

The message says what to type when three things hold: `/proc/sys/kernel/apparmor_restrict_unprivileged_userns` reads `1`, Retest's own AppArmor label is `unconfined`, and Retest is not in a Docker or Podman container. Then its last two lines are commands that write a profile for the browser's file and load it. For the build `retest install chromium` installs for a user named `runner`, they are:

```sh
printf '%s\n' 'abi <abi/4.0>,' 'include <tunables/global>' '' '/home/runner/.cache/retest/browsers/chromium-153.0.8010.12-linux-x64/build/chrome-linux64/chrome flags=(unconfined) {' '  userns,' '}' | sudo tee /etc/apparmor.d/home.runner..cache.retest.browsers.chromium-153.0.8010.12-linux-x64.build.chrome-linux64.chrome > /dev/null
sudo apparmor_parser -r /etc/apparmor.d/home.runner..cache.retest.browsers.chromium-153.0.8010.12-linux-x64.build.chrome-linux64.chrome
```

This is the profile [Chromium documents](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md) for its own builds, narrowed to one file. The browser stays unconfined, as it was, and may now create user namespaces. Every other program stays restricted. AppArmor loads the file again at each boot.

- The profile names the file with every symbolic link resolved, because that is the path AppArmor matches.
- The path holds the user's home folder and the build's version. Another user, or a Retest that pins another build, needs a profile of its own.
- Anyone who can put a program at that path gets the same permission. Under a home folder, that is the folder's owner.
- A path with characters other than letters, digits and `. _ + @ -`, which a profile could read as a pattern, gets the advice in words and no commands. So does a path whose profile file AppArmor would not load at boot, such as one that would start with a dot.

Chromium and Ubuntu document two other ways. Retest prints neither: the first lifts the restriction for every program, and the second adds a program that runs as root.

- `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` turns the restriction off for every program until the next boot. Chromium warns that this "disables a useful Ubuntu security feature".
- Chrome's setuid helper: `chrome_sandbox` beside the browser, owned by root with mode 4755, and named by `CHROME_DEVEL_SANDBOX` in the browser's environment. It runs as root for whoever starts it, and Chromium says the older sandbox it starts may be slightly weaker.

In every other case, such as a container, a setting that reads `0`, Retest running under an AppArmor profile, or a fact Retest cannot read, the message names both ways in words and prints no commands, as in a container above.

Checked on GitHub's `ubuntu-24.04` runner, Ubuntu 24.04.5, outside a container, with the Chrome for Testing 153 that `retest install chromium` installs. [`.github/workflows/ubuntu-sandbox.yml`](../.github/workflows/ubuntu-sandbox.yml) runs the whole path: it installs the browser, sees the run stop, applies the commands the message printed, and needs the same test to pass with the sandbox on. It is started by hand. Other Ubuntu versions, other browsers and Electron were not run.

## List and inspect

```sh
retest list --json
retest list --tag smoke
retest inspect .retest/runs/<time>
retest inspect .retest/runs/<time> --json
retest inspect .retest/runs/<time> --test "tests/devices.retest.ts > saves a task in each desktop browser" --target desktop=chromium
```

`list` loads each file the way a run does and prints its tests with their source lines, tags, locks, apps and variants. A test declared with `test.skip` shows `(skip)`, and one that `test.only` or a block marked only singles out shows `(only)`; `list` itself lists every test either way. It takes the same selection flags as `run`, and opens no browser.

`inspect` reads a run folder and never runs anything. It shows each test's variant and, for one test, the app of each action. A run that stopped before writing `result.json` is rebuilt from `events.jsonl` and marked incomplete, so it never reads as a pass.

For one test, `inspect --test` shows every step in time order. Under a locator check it shows the looks the check took and the one its verdict rested on, and it says when a pass is only the test file's own word:

```text
     20 ms  navigated to "Tasks" at http://127.0.0.1:4173/, by goto
    209 ms  click getByRole('button', { name: 'Save' })  45 ms
    263 ms  ✓ toHaveText getByTestId('saved-task')  54 ms
              looked 2 times, passed on o2: 1 match, text "Release checklist"
    272 ms  ✓ toMatch  1 ms, 1 look, reported by the test file
    575 ms  web  ✗ host check address: http://127.0.0.1:4173/  303 ms, 4 looks  host_check_failed
                   page "Account" at http://127.0.0.1:4173/account
```

Each navigation shows the page's title and what opened it. Looks that no check claimed, such as those of a check the run stopped, collapse into one line. Host checks come after the body, each with what the page showed when it failed.

## The HTML report

```sh
retest run --reporter html
retest report .retest/runs/<time>
```

Both write `report.html` into the run folder. `--reporter html` prints the human report as well, and writes the file once the run ends. `report` builds it from a folder that already exists, finished or not, and replaces an earlier one. Either way the report is made from `events.jsonl` and `result.json` alone; a folder without `result.json` is rebuilt from its events and the report says the run did not finish.

The report is one file. It needs no server, loads no font, script or style sheet from anywhere, and opens from its file address. Screenshots are linked by their paths inside the run folder, so the folder can be moved or zipped and the report still shows them. Page addresses are shown as text, never as links.

What it shows:

- How the run ended and its exit code, with the same Tests and Exit lines the terminal prints, then the run's own failure and whether it stopped, did not check everything, or was narrowed by `test.only`.
- Each failure first: the check, the locator, the page, both values or their diff, the wait, the screenshot, and the lines of the test around the failing call.
- For every test, its outcome and, as a separate fact, how much of its evidence is here: complete, partial or unavailable, each loss with its reason. A screenshot the run could not save, a file that is not where its record says, or a file the safe read refused (missing, a link, outside the folder, and so on) is named in a dashed frame where the picture would have been.
- The steps of each app in time order, as `inspect --test` shows them; the console and network records of each session, read from its diagnostics artifact, with what the capture covers and whether it is partial or unavailable; each AI check with every criterion's verdict, the evidence it cites, the judge's words, the provider, model, versions and token usage; the targets with each browser's engine and build; and the replay facts: the bundle and its modules' hashes, the configuration's hash, the requirement and its checks, where each app started, and the host's preparation and cleanup.
- In a run that records, each recording of a test: whether it is complete, partial or unavailable, each gap the run named, the video from the run folder, what became of the frames, and how long the pixel policy withheld capture. A recording with no video says so where the video would have been and names any partial file kept; one removed after its test passed, because the config keeps recordings of failures only, says that. Click a timeline step to seek that test's recording to the step's run-clock moment. A row for a named app moves that app's video; a test-wide step moves each recording of the test. The report subtracts shortened gaps and clamps to the recording and playable video intervals. An incomplete clock mapping gives a plain refusal note and leaves the video alone.
- Files in the run folder that no record names, such as a recording left unfinished.

The file also holds the outcome as JSON, for a program that keeps only the report, in `<script type="application/json" id="retest-outcome">`: `version` (1), the run's `runId`, `status`, `exitCode`, `complete`, `counts` and `source` (`result.json`, `events.jsonl` or `run`, where its result was read from), and in `tests`, in run order, each test's `testId`, `name`, `variantKey`, `status`, `failureClass` and `evidence` (`complete`, `partial`, `unavailable` or `none`). A key without a value is left out. The browser never runs it.

The report has exactly two passive JSON blocks. `retest-recording-clocks`, version 1, holds each test's generated element id, test identity and title, and each recording's identity, app, session, path and clock. Both blocks escape every string for JSON inside HTML, including `</script>`. Exactly one constant inline script reads the clocks and assigns the video's time; it contains no run data and fetches nothing. The Content-Security-Policy meta tag authorizes only that script's SHA-256 hash and the report's style hash, with event-handler attributes and other executable sources refused. Everything a test, a page, a browser or a model wrote stays text. Control characters and characters that reorder visible text are written as their escapes. Images and videos load from the report's own place; on a file address Chrome reads that as any file, so the report itself links only to paths inside the run folder.

The report built by `--reporter html` reads the result the run hands its reporters, a moment before the run writes `result.json`. When something after that changes the outcome, such as a reporter that fails or a `result.json` that cannot be written, run `retest report` on the folder for a report of the final state.

## The run folder

Without `--output`, a run goes to `.retest/runs/<time>`.

```text
<run>/events.jsonl                 one version 1 event per line, written as it happens
<run>/result.json                  written once, at the end; missing means the run did not finish
<run>/logs/<file>.log              a test file's stdout and stderr, together
<run>/logs/browser-<target>.log    each browser's own output; logs/browser.log without a config
<run>/logs/app-<name>.log          the output of a server Retest started
<run>/artifacts/*.png              one failure screenshot for each app page of a failed test
<run>/diagnostics/*.jsonl          each test page's console, runtime errors and requests
<run>/states/                      saved sign-in state, only while the run goes on
<run>/uploads/<attempt>/           files a test gave an input by content, only while their test runs
.retest/last-run.json              the tests the last run did not pass, for --last-failed
```

A program that calls `runFiles` can move `.retest/last-run.json` with `lastRunFile: '<path>'`, or write none with `lastRunFile: false`.

Every event says who reported it: `origin: 'parent'` for what Retest's own process saw, and `origin: 'child'` for what the test file's process claimed. Every event of a test's run carries its `variant` and `variantKey`, and every event about an app names it in `session`. Milestone 1's mode has one app, named `page`, and no variants.

`browser.started` comes once for each app target, with the app and the target, and whether it is emulated. Its `engine` names the web engine that ran it, `chromium`, `firefox` or `webkit`, an Electron app's being `chromium`. Its `build` is the browser's own build as its driver read it from the running browser: Chromium's source revision from `Browser.getVersion`, Firefox's `moz:buildID` from its `session.new`, and the WebKit build's revision from its folder's name, as Playwright names it (`webkit-2359`). A driver that read none writes no `build`; none is taken from a pinned table. `app.started`, `app.reused` and `app.failed` tell what became of each server. `state.saved` and `state.restored` name a state, never its contents. `result.json` lists every app target's browser in `browsers`, and each screenshot names its app.

A session is one app's page in one attempt. Its id is the attempt's id and the app's name, such as `k3v9q0x2mb:web`. `observation`, `evidence.captured` and `evidence.failed` name it in `sessionId`. A screenshot's event and its entry in `result.json` also give its `attemptId`, and when it was taken in `capturedAt`. Runs recorded before sessions had ids have none of these.

`observation` is a look the parent served the test file's process, and `host_check.passed` and `host_check.failed` are host checks. [Use Retest from code](#use-retest-from-code) explains both, and `judgedBy` on `assertion.passed`.

### Titles and what opened each page

A `navigation` event names the page's title in `title`, what opened it in `cause`, and in `document` whether it opened a new document (`new`) or moved to a new path within the one the page had (`same`). Actions, looks and assertions name the title of the page they went to in `pageTitle`, beside `pageUrl`, and a host check's `actual` has `title`. Reports show the title before the address, as in `"Account" at http://127.0.0.1:4173/account`.

- A title is the page's `document.title`, trimmed, with its control characters removed, and cut to 300 code units. A page with no title has none. Titles are page text: a secret in one reads `{{name}}`. The browser hands Retest the title as the page has it, up to 65,536 code units. Retest hides each secret in it before it removes control characters, trims and cuts it, and again after, so no value is left half-written, and none is joined back together by the cleaning.
- An action or a look reads the title in the same call that checks or reads the element. `goto` reads it after `load`. An action that failed names the page as Retest last saw it commit when the failure came, since the page may have opened another document while the action waited for it, and its event comes after that document's `navigation`.
- A new document's `navigation` is written once its title is known: when its content has loaded, when the test's next command to that page begins, or one second after it opened, whichever comes first. It is always written before the events of any command that began after it. A page that sends the browser on at once can leave its navigation with no title.
- A new path within the document, through the history API, is written at once, with the title as it stands. A title the page sets later is not a navigation. The next action or look reads it.

`cause` is one of three:

- `goto`: the navigation a `goto`, `reload`, `goBack` or `goForward` started.
- `action`: a navigation the page asked for while an action's input was on its way. For a click, a key or a scroll, that runs from the input until Retest's next call into the page has answered, since Chrome can report a link's navigation after the click itself has answered. For `select`, it runs from each key it types, as for a key.
- `page`: anything else, such as a redirect the page makes on its own after it loads, a timer, or the browser. A navigation a `setTimeout` in a click listener starts is the page's.

A navigation that a `goto` or an action started names that command's step in `stepId`, and where the command is in the test file in `location`. That holds however late it commits, as when Chrome reports a link's navigation after the next command has begun. Any other navigation names the step the test was in when it committed, and has no `location`.

A problem no single test explains, such as a browser that did not start, is the run's own `failure` in `run.finished` and `result.json`. A file whose process failed outside its tests has a `failure` of its own, and a `file.failed` event.

Paths inside the folder are relative, so the folder can be moved. The JSON Schemas for events and results are in `dist/schemas` after a build.

`schemaVersion` is still 1, and every field this release added is optional, so a reader built from this release reads run folders written before it. The other way round does not hold: every object in the schema refuses a key it does not know, so a reader built before this release, `readRunFolder` and `inspect` included, refuses a run folder written by it. Every attempt now writes `execution` in `test.started` and `ending` in `test.finished`, so that is every folder with an attempt in it, not only one with an AI check, a diagnostics artifact or a RegExp locator. Keep the reader as new as the writer.

## Records and the session they came from

Every record that comes from a session carries the same keys: `testId`, `attemptId`, `app`, `sessionId` and, when the record rests on a look, `observationId`. A session is one app's page in one attempt, and its id is the attempt's id and the app's name, such as `k3v9q0x2mb:web`. Events name the app in `session`, as they always have; every other record calls it `app`. A key is there only when the writer knew it.

| Record | Keys it carries |
| --- | --- |
| `action.completed`, `action.failed`, `navigation` | `testId`, `attemptId`, `session`, `sessionId` |
| `observation` | the same, and `observationId` |
| `assertion.passed`, `assertion.failed` on a locator or the page | the same; `observationId` when it names a look, and `sessionId` is the session that served that look |
| `host_check.passed`, `host_check.failed`, `state.saved` | `testId`, `attemptId`, the app, `sessionId` |
| `evidence.captured` and a screenshot in `result.json` | `attemptId`, the app, `sessionId`, `source`, `capturedAt`, `capturedElapsedMs` |
| each line of a diagnostics artifact | `testId`, `attemptId`, `app`, `sessionId` |
| each screenshot an AI check sent its judge | `testId`, `attemptId`, `app`, `sessionId`, `source`, `capturedAt`, `capturedElapsedMs` |

`source` says what took a screenshot: `chromium` for a Chromium page or an Electron window, `firefox` or `webkit` for a page of those engines, each taken through the engine's own protocol, or a native session's own source, `executor-screen`, `simulator-display` or `window-crop`. `capturedAt` is the wall-clock time the capture came back. `capturedElapsedMs` is the same moment on the run's clock, in whole milliseconds since the run started, the clock every event's `elapsedMs` counts on, so a screenshot falls between the events around it.

To find everything one session produced, read `events.jsonl`, `result.json` and the diagnostics artifacts, and keep what has its `sessionId`. `inspect --test` shows the source and the session on each screenshot's line:

```text
     5.3s  screenshot .retest/runs/<time>/artifacts/tests-tasks-retest-ts-saves-a-task-<hash>-k3v9q0x2mb-web-<hash>-failure.png  chromium, session k3v9q0x2mb:web
```

A screenshot is pixels. Text redaction never reaches it: a secret the page shows is in the picture. Keep run folders where secrets may be kept.

A recording of a Chromium page uses Chrome's screencast of that page. Chrome sends frames when it chooses to, as the page paints, and waits for each to be acknowledged before the next, so some paints never arrive as a frame. Retest keeps each frame as the JPEG or PNG Chrome encoded and stamps it with the run's clock and the page's identity. A page that stands still sends no frames, and the video shows its last frame for as long as it stood still. No frame between two moments never means nothing appeared on the page in between. Retest's own tests feed those frames to its media process and check what it wrote.

`schemaVersion` is still 1 and these keys are optional, so a reader built from this release reads older run folders. A reader built before them refuses a folder that has them, which is every folder with an action, a navigation or a screenshot in it.

## Recording a run

Recording is off by default. Ask for it in `retest.config.ts`; no recording CLI flag is implemented:

```ts
export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173' }) },
  recording: {
    record: true,
    apps: { web: true },
    required: false,
    keep: 'all',
    fps: 10,
    size: { width: 1280, height: 720 },
  },
  pixels: { web: { screenshots: 'allowed', recordings: 'allowed' } },
})
```

`record` asks for every configured app. An `apps` entry overrides it for that app: `false` excludes an app, and `true` records only that app when `record` is false. `pixels.<app>.recordings: 'never'` forbids its recording. Naming that app as `true` is a configuration error. `required: true` with no recorded app is also an error. Frame rate is an integer from 1 to 30; width and height are even integers from 16 to 4096. Defaults are 10 fps, 1280 by 720, and `keep: 'all'`. `keep: 'failures'` removes a passed attempt's recording under [the retention rules](#what-is-kept). `RunOptions.recording` replaces the whole config block for a programmatic run.

The runner currently accepts `RunOptions.media: { executable, ffmpeg? }`, or `RETEST_MEDIA_BINARY` and `RETEST_FFMPEG`. It starts no media process or discovery when recording is off. Automatic use of the install cache is awaiting the media discovery interface; an installed binary can be named explicitly. ffmpeg is a host prerequisite. No tool is downloaded by a run.

Each recorded app session has one recording for its attempt. Another attempt has another id and path. Capture starts before the first action and ends after the last assertion and host check. The runner then saves the recording before closing its pages, media process and browsers. An interruption, timeout or lost browser follows the same bounded finalization path. A lost media worker is restarted once for a later recording; losing that replacement refuses further recordings.

Evidence is separate from the test's observed outcome. The result and JSONL carry `evidenceStatus`, with `state: 'complete'`, `'partial'`, `'unavailable'` or `'not_requested'`. A partial or unavailable state names its gaps. When recording was not requested the optional field is absent. Human and agent reports show evidence separately. A recording failure does not turn a passed test into a failed test. If `required` is true, incomplete evidence makes the run end with `evidence_incomplete`, exit 2; an already failed test still leads with exit 1. Every test keeps its observed outcome.

`recording.started` names the run, test, attempt, app session, capture mode, output, dimensions and rate. `recording.finished` adds the frame tallies, media counts, status, reasons and video facts. A recording that could not begin has only a finish event saying why. A usable video has a portable `path`; an unchecked leftover has only `partialPath` and never claims to be playable. A killed run's leftovers are removed only after its recorded owner is confirmed gone; active or unreadable owners are left alone.

The recording's `clock.videoZeroUs` is the first frame's time on the run's clock. For an event, subtract it from `elapsedMs * 1000` to find the video's microsecond position. When `clock.shortened` lists shortened gaps, subtract their elapsed shortening before seeking. A screenshot keeps its own capture time and source. Sampling, still-page holds and withheld stretches never prove that nothing appeared between frames.

Secret fills are withheld conservatively: the runner has no driver masking fact yet, so even a password input is treated as unread. Frames and failure screenshots of that session stay withheld until a new document or session end. An unknown action outcome keeps the stretch open. The recording reports `pixels_withheld` separately from dropped frames. AI screenshot evidence checks the same policy before capture and again before saving or sending returned pixels. The policy is active when recording is requested, an app declares `pixels`, or the config declares secrets. A screenshot check in a run with recording off still refuses pixels during a secret withholding stretch. Text redaction never protects pixels.

## Artifacts

Screenshots, recordings, frames, diagnostics and the report live in the run folder and nowhere else. Each has one place:

```text
<run>/artifacts/<attempt>/<app>/screenshot-failure-1.png     a screenshot, named by why it was taken and a number
<run>/artifacts/<attempt>/<app>/screenshot-evaluation-2.png  a screenshot an AI check sent its judge
<run>/artifacts/<attempt>/<app>/thumbnail-recording-1.jpg    a small picture made from a recording or a screenshot
<run>/artifacts/<attempt>/<app>/recording-1.mp4              a recording; recording-1.mp4.partial while it is written
<run>/artifacts/<attempt>/<app>/frames-1/000000.jpg          frames kept for an AI check of a stretch of time
<run>/artifacts/<attempt>/<app>/dashboard-o7-diff.png        a failed screenshot comparison's picture, named by the check and its look
<run>/artifacts/<attempt>/<app>/downloads/tasks.csv          a download, under the name the page suggested
<run>/diagnostics/<attempt>.<app>.jsonl                      one session's console and network records
<run>/report.html                                            the run's HTML report
```

`<attempt>` is the attempt's id. `<app>` is the app's name cut to a few letters, with a hash of the whole name, so two apps whose names differ only in case never share a folder. A name holds nothing else: no test title, no page text, no secret. A screenshot is `png` or `jpg`, as the target encoded it; a recording is `mp4` or `webm`, as the media process chose.

Records name each file by its path relative to the run folder, with forward slashes, so a run folder can be moved and still read. Such a reference is made of letters, digits, `.`, `_` and `-`, in parts split by `/`, none empty and none starting with `.`. A path with `..`, an absolute path, a backslash, a scheme or any other character is not a reference, and Retest refuses it without looking at the disk.

Retest reads an artifact only when all of this holds, and otherwise refuses it, naming why:

- `invalid_reference`: the record's path is not a reference.
- `missing`: nothing is there.
- `symbolic_link` and `outside_run_folder`: some part of the path is a symbolic link. Retest follows no link in a run folder; `outside_run_folder` says the link leads out of it.
- `hard_link`: the file has more than one name. The other name could be anywhere, so Retest reads only a file with one name.
- `not_regular_file`: a folder, a pipe, a socket or a device.
- `too_large`: over the size the reader stated. Every read states one.
- `changed`: the file, or a folder above it, was swapped between the check and the open, as for a link, or the file grew or shrank while it was read.

Retest checks every part of the path without following links, opens the file without following a link and without waiting on a pipe, then checks that the open file is the one it checked, that every folder above it, the run folder included, is still the folder it checked, and that the file's name still leads to it. A program that flips a folder between a link and the real folder several times, each flip landing between two of those steps, could still get a file read through the link. Node has no way to open a file relative to an open folder, and macOS no way to ask an open file for its path, so nothing closes that gap entirely. Such a program already runs as you; the checks stop a link or a second name left in a run folder, and any single swap.

Retest can also list what a run folder holds against what its events and `result.json` name: each named file that is there, each named file that is not, with why, each file nothing names, and every link or special file it did not follow. The run's own files, `events.jsonl`, `result.json`, `report.html`, `logs/` and `states/`, are left out.

### What is kept

Everything is kept, except in two cases:

- When the config keeps recordings of failures only, an attempt that passed loses its recordings, and the thumbnails made from them, once the attempt has finished and its recordings have ended. A recording an AI check judged is kept, and so is every recording of an attempt that did not pass: failed, error, inconclusive or never run.
- When the run finishes and the media process has closed, a `.partial` file a lost recording left under `artifacts/` is removed, unless a record names it as what was left of that recording.

Screenshots, frames, downloads, diagnostics, the report and logs are never removed. Nothing outside `artifacts/` is removed, a file whose path has a link in it or that has a second name is kept, and nothing is removed at any other moment. Each removal is recorded before the file goes, so no record ever names as present a file that is gone. If the file then cannot be removed, that is recorded too, and the file counts as present.

A run without recording keeps its existing screenshot and diagnostics behavior. Recording runs use these artifact paths and retention rules.

## What may be captured as pixels

Text redaction hides a secret's value in every text Retest writes. It never reaches pixels: a screenshot or a frame shows whatever the screen showed. So Retest decides what it captures by a separate policy.

### What each app allows

Each app has two rules, `screenshots` and `recordings`, each `allowed` or `never`. Both are allowed unless the config says otherwise.

- `screenshots` covers every single capture: the screenshot taken when a test fails, the screenshots an AI check sends its judge, an agent session's frames, and the pictures a screenshot comparison takes.
- `recordings` covers frames that run: saved recordings and live frames sent to a viewer. Allowing them does not turn recording on; a run records only when asked.

A capture the rules forbid is not taken. The run says so where the capture would have been. An AI check whose evidence was not taken cannot pass: a required check without its evidence is never a pass.

The policy runs in every run that has secrets, an inbox, pixel rules or a recording. An inbox counts because a code from an email is typed as a secret is: Retest 0.5.2 had no policy in a run with an inbox and nothing else, so such a code could stay in a screenshot.

### Around a browser secret

While a browser secret is typed into a field that shows its text, Retest stops requesting new captures of that app's session and pauses its screencast. A Mac window capture also stops while any session is withheld, a rule kept from when it was cut from the shared display. A capture already dispatched when the stretch opens cannot be undone; its image is discarded on arrival if its read window overlaps the stretch, and the missing interval is recorded as withheld. Capture resumes after the stretch closes and the old screencast has confirmed its stop. The stretch begins just before the first key is sent. It ends when Retest sees one of these:

- the field is gone from the page or the screen, or no longer shown;
- the field reads back empty;
- the field now masks its text;
- the page opens another document;
- the session ends.

A fill that sent no key ends its stretch at once. A fill whose keys may or may not have gone keeps it. A page that moves to another path within the same document has not left, so the stretch goes on until the field is seen gone.

On the Playwright driver, Retest reads the field itself. Just before the first key it reads what the field is. From the last key on it reads the field again every 40 ms, for as long as the field may hold the secret:

- A capture taken after the last read waits for the next one, and that read decides whether it is kept. A capture still waiting after 2 seconds is withheld.
- A field that shows its text is withheld from just before the first key until a read sees it empty, out of its document, or masking.
- A field taken out of its document is still read, since a page can put it back. If it comes back, every capture since the read before is withheld.
- So a sign-in that takes its form off the page ends the stretch there, and the rest of the test is recorded.
- A field hidden only by a style is still in its document, so it is still withheld.

Retest's own drivers do not report the field. There, every browser secret is withheld as a field that shows its text, until the page opens another document or the session ends.

A capture is withheld when the time it could have been taken touches the stretch: from the moment it was asked for until it reached Retest. A screenshot taken just before the field was seen empty, and back just after, is withheld. A screencast frame is not asked for, so its time starts when the screencast last started: once a stretch has begun, the screencast must start again after it ends before its frames are kept.

The withheld stretch is recorded as withheld by policy, with the app, the session, the secret's name and when it began and ended. It is never counted as dropped frames, and a gap in a recording that it explains never means nothing happened on the screen. A failure screenshot that falls in the stretch is withheld, and the run says why.

A macOS app's window capture is withheld while any session of the run has a stretch open; the window's own image holds no other window, but the rule is kept from when the capture was cut from the Mac's display.

### Browser fields that mask what is typed

On the Playwright driver, the policy keeps capturing a field that masks every character, read by read:

- In Chromium, Firefox and WebKit, an `<input>` whose `type` property is `password` masks, except on Edge's channels. The property reads `text` for a type the browser does not know, so a made-up type never counts. Retest measured each engine on each system it runs on: two values of one length typed into a password input give the same pixels in every picture, whatever style the page gives the field, `-webkit-text-security: none !important` included.
- A text input, a textarea, an element edited through `contenteditable`, or any other field shows its text. A style that draws text as dots, such as `-webkit-text-security: disc` or a font of dots, does not count. It draws dots, but the page can take it away at any moment, and no read can tell.
- A field the driver could not read is treated as showing its text.
- Each read also counts every change of the field's `type`, and every time the field was put back into its document, since the read before. A read that sees the field show its text, as a "show password" button makes it, or sees such a change, withholds every capture since the read before. The stretch lasts until a read sees the field masking, empty or out of its document again.

The reads are made in Playwright's own isolated world, so a page's scripts cannot change what Retest reads of `type`, the field's value or whether it is in its document. The record calls a kept password field `capture.masked_entry`, and a stretch its `capture.withheld` and `capture.resumed`, with `endedBy` `field_masked`, `field_empty` or `field_gone`.

Retest's own drivers report no field, so the policy withholds every browser secret there.

### What the policy cannot protect

- A secret the app shows on its own: echoed on the next page, in a message, or copied into another element, such as a text field a "show password" button puts in the password field's place. Retest reads the field the keys went into, and no other.
- A field the app puts back into a document of another frame, or fills again with the secret after it was read empty.
- A browser's own button that shows a password field's text without changing its type. Edge draws one, which a click or Alt+F8 presses; Retest counts a password field on Edge's channels as one that shows its text, so it keeps no picture of it while it holds the secret. Other browsers' buttons were not measured.
- Text the app showed before Retest was told it is a secret, such as a one-time code a function source returns after the page already showed it.
- Frames already sent live to a viewer before a native field was read as unmasked.

Keep run folders, and anything a run sends elsewhere, where the secrets they may hold can be kept.

### Native secret entry

Native secret entry keeps pixels by default: secure fields rely on the platform's dots and required masked read-back, while plain fields may show characters in screenshots or video. Set `recording: { nativeWithholding: true }` or the overriding environment variable `RETEST_NATIVE_WITHHOLDING=true` to enable the earlier plain-field withholding and guarded resume; secure fields never withhold in either mode.

`RETEST_NATIVE_WITHHOLD_RESUME` has been removed. Withholding resumes only after the guarded rule verifies an unfocused masked or empty field, the verified filled field's disappearance, or its owned window's disappearance, with no software keyboard on iOS. Failed or uncertain reads keep an enabled stretch open. `RETEST_NATIVE_WITHHOLDING=false` restores the default. The setting applies to recording frames, failure screenshots and evaluation screenshots even when recording is off. Only the literal environment values `true` and `false` are accepted. Browser withholding is unchanged.

`capture.native_entry` records the branch "typed into a secure field", "typed into a plain field, pixels kept", "typed into a plain field, pixels withheld", or the corresponding unreadable-field branch, without secret characters. A secure fill's `capture.masked_entry` records `readBack: length_matched` only after successful masked verification. Failed read-back or unknown input keeps its failure and sends no second input. The resume event keeps its earlier reason and identity requirements, and every capture whose read span overlaps an enabled stretch remains discarded after resume. These are additive version 1 events and fields; current readers accept older folders, while older strict readers refuse folders carrying the additions. Text redaction does not protect pixels or an app's later password echoes.

## Use Retest from code

A program can run tests itself, with no command line. This guide calls such a program a host. A host runs Retest on its own machines, often for apps it did not write. The root export stays the authoring API, and a host uses two subpaths:

- `@rehearsal-labs/retest/runner` exports `runFiles`, `runLine`, `collectFiles`, `validateConfig`, `resolveSecrets`, `readRunFolder`, `defaultTimeouts`, `mergeTimeouts`, `RunFolderError`, `RunFolderReadError` and `LaunchError`, and the types a caller needs: `RunOptions`, `StopReason`, `HostCheck`, `RunFolder`, `CollectOptions`, `CollectResult`, `LoadedConfig`, `ResolvedSecret`, `ResolvedSecrets`, `Reporter`, `ChildOutput`, `LaunchBrowser` and the browser contract a custom launcher implements, `PageNavigation` included. It also exports the session contract's types, which a driver implements. A `WebRuntime` names what it runs on in `identity`, and a `WebSession` answers `dispatch(command, timeoutMs, signal?, token?)` with the result `execute` gives and how far the command's input got: `not_sent`, `sent` or `unknown`. A launcher a host passes still returns an `OwnedBrowser`, and a run does not record how far an input got yet. `SessionBudget` counts browser sessions across runs, and `HostPreparation`, `PreparationAnswer`, `PreparationContext`, `CleanupContext`, `SessionOptions` and `Requirement` type the options below. `LoadedInbox`, `InboxSource`, `InboxReader`, `InboxMessage`, `InboxMessageLink` and `InboxContext` type an inbox a host reads for a run. `KeepPages`, `KeepingRunOptions`, `KeptRun`, `HeldPage`, `HeldRoute`, `HeldBrowser`, `LinePage`, `LineOptions`, `LineAnswer`, `LineStep`, `LineLook` and `Redactor` type a page a run keeps open and the lines run on it.
- `@rehearsal-labs/retest/protocol` exports the event, result, command and failure types, their schemas, `parse`, `testId` and `testTitle`, `defaultTimeouts` and `mergeTimeouts`, `eventSchemaUrl` and `resultSchemaUrl`, the file URLs of the JSON Schema files, and `eventsFile`, `resultFile` and `logsFolder`, the names of a run folder's files, `formatSessionId`, which writes a session's id, `testWarning`, `isWarned`, `mustCheckRule` and `testWarningSchema`, which read a test's warning, name its rule and check its shape, and the type `TestWarning`. `PageFacts`, `NavigationCause`, `OptionChoiceRecord` and `EvidenceReference` are among its types, and so are `ExecutionRecord`, `PreparationRecord`, `CleanupRecord` and `Ending`, with their schemas.

The root export adds `OptionChoice`, `ScrollDelta` and `SecretContext` for code that passes options, distances or a secret's context on, and `InboxContext` and `InboxMessage` for code that reads a mailbox.

### The config in memory

`defineConfig` and `validateConfig(value, path)` work in memory. `path` is a label. Relative paths in the config start from its folder, and `run.started` records it, relative to the root, as the run's config. No file has to be behind it.

`resolveSecrets(config, env)` gives the map `runFiles` takes in `apps.secrets`. It reads each `env` source from `env` once, and keeps each function source to call on every use. A missing, empty or short value is a failure that names it. A host that gives every secret as a function passes `{}`.

```ts
import { chromium, defineConfig } from '@rehearsal-labs/retest'
import { defaultTimeouts, resolveSecrets, runFiles, validateConfig, type Reporter } from '@rehearsal-labs/retest/runner'

const loaded = validateConfig(
  defineConfig({
    apps: { web: chromium({ baseUrl, proxy: { server: proxyUrl, bypass: ['<-loopback>'] } }) },
    secrets: { password: () => vault.read('password'), code: () => inbox.latestCode() },
  }),
  join(root, 'host.config.ts'),
)
if (!loaded.ok) throw new Error(loaded.failure.message)
const secrets = resolveSecrets(loaded.config, {})
if (!secrets.ok) throw new Error(secrets.failure.message)

const result = await runFiles(
  {
    files: [file],
    rootDir: root,
    apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets },
    timeouts: defaultTimeouts,
    outputDir,
    headless: true,
    signal: stop.signal,
    hostChecks: { [file]: [{ kind: 'address', origin: baseUrl, path: '/' }, { kind: 'text', text: 'Release checklist' }] },
    testEnvironment: { CANARY: 'visible' },
  },
  [reporter],
)
```

This is the heart of [examples/host/host.ts](../examples/host/host.ts). A test file can live anywhere, in a folder with no `node_modules` too. Its process loads `@rehearsal-labs/retest` and its subpaths from the copy of Retest that runs it, whatever copy sits beside the file.

A host that holds a test mailbox gives it as an inbox, a function in the config in memory, as it gives a secret's function. `validateConfig` keeps it, the run calls it in its own process on each look, and `resolveSecrets` leaves it alone, so nothing else is passed to `runFiles`:

```ts
const loaded = validateConfig(
  defineConfig({
    apps: { web: chromium({ baseUrl }) },
    inboxes: { owner: { messages: ({ signal }) => mailbox.recent(ownerAddress, { signal }), origins: [signInOrigin] } },
    locks: ['inbox'],
  }),
  join(root, 'host.config.ts'),
)
```

Each message the function gives is `{ subject, from, text, codes, links, receivedAt }`, with the codes and links the host found in it; [Inboxes](#inboxes) says how a test reads it and what Retest hides.

### Host checks

`RunOptions.hostChecks` holds checks the parent process runs itself, after a test's body, on the page the test left. A test passes only if its body and its checks pass. They are the part of a verdict test code cannot write. There is no config key or command line flag for them.

A test declared with `test.skip` never runs, so a check keyed to it, by its id or by its file, is never made. The test stays `skipped` and the check `not_run`, and the run cannot pass: it ends with `host_check_failed`, exit 2, naming the test and the check, in `run.finished`, `result.json` and every report. The same holds for an AI check a host keys to a skipped test.

Keys name what the checks apply to:

- A test id, `file > describe path > name`. `testId(file, testTitle(name, describePath))` from `/protocol` builds one. The checks apply to every variant of the test.
- A file, POSIX and relative to the root, as `run.started.files` lists it. Its checks apply to every test collected from that file, setups included, and come before a test's own checks.

Two kinds of check:

- `{ kind: 'address', origin, path? }`: the page's origin must equal `origin`. With `path`, a string must equal the page's path, and a `RegExp` must match it. The query and the fragment are never read.
- `{ kind: 'text', text, ignoreCase?, absent? }`: the page's visible text must hold `text`. The visible text is `document.body.innerText` of the top-level document, with whitespace read as locators read it. Frames, shadow roots and hidden elements are not in it. The check is case-sensitive unless `ignoreCase`. With `absent`, the text must not be there. A document with no body, such as an XML or SVG page, has no visible text, so a text check on it fails, with `absent` too, and its `actual` says `body: false`.

Every check also takes `app`, the app whose page it reads, which defaults to the test's first app, and `name`, which reports show. `timeoutMs` is how long it may look, the assertion budget by default.

Before any test runs, the run refuses each of these as a usage error, exit 2, and starts no browser: a key that names no selected test and no selected file, a check whose `app` the test does not use, an `origin` that is not an http or https origin, a `RegExp` with the `g` or `y` flag, empty `text`, a `timeoutMs` that is not a whole number from 1, and any key a check does not have. A typo never gives a green run.

How the checks run:

- After the body and its `afterEach` hooks, and before the failure screenshot, before a setup's state is saved and before the pages close.
- Only when the body passed. When the body failed, or the test did not run, every check is listed as `not_run`.
- In the order given, and all of them: a failed check does not stop the next.
- Each looks at once, then again after waiting 50, 100, 250 and 500 ms in turn, then every 500 ms, until it passes or its time runs out. It only reads the page, so nothing repeats. While the browser is opening another document, a check waits for it. A document that commits while the checks run is written as a `navigation` like any other. It has no step, since the body is over, unless an action of the body started it.

The verdict:

- A failed check fails the test with `host_check_failed`, exit 1, like any failed check. The first check that failed is the test's failure, and the others are in `failure.details.also`.
- The failure screenshot is taken after the checks, so it shows the page they read.
- A check that could not read the page makes the test an error with `session_lost`, and the checks after it do not run. That is a page or browser that was gone, or a page that answered no read in the check's whole time.
- A failure of ours, such as a lost browser, is the test's failure even after a check that failed. The test is then an error, and the failed checks before it are in `failure.details.also`, in order.
- An interrupted run stops the checks, and the test ends `interrupted`.

An `absent` check passes at once on a blank page. Pair it with an `address` check.

A check sees the final page, not the steps to it. It cannot tell whether the test reached that page by the flow you meant. It can require that no `goto` opened that page: of the app's navigations before the checks, the last one whose `cause` is not `page` must say `cause: 'action'`. Leave out the navigations the page made on its own, such as an app that tidies its address as it loads, or a script that sends it on. They come after the navigation that brought the test there, and do not say who opened the page. That says nothing about the steps before that navigation.

The parent writes `host_check.passed` or `host_check.failed` for each check, with the check, the app, what the page showed on the last look, how many times it looked and for how long. `run.started` records every check the run was asked for, so a reader can tell a check that was never asked for from one that is missing. Each test's result lists its checks in `hostChecks`, in order, with `passed`, `failed` or `not_run`. A check that never ran is listed in its test's `test.finished`, under `hostChecksNotRun` with its app, and a host AI check that never ran has an `evaluation.finished` with the verdict `not_run`, so a result rebuilt from the events lists every check `result.json` lists. A check's `text`, `name` and `path` are redacted as page text is, since a host holds the run's secrets and writes every field of a check; the page is still asked for the text, and the path still matched, as written.

Reports show a failed check as a card of its own:

```text
    Host check failed  address on web
    Expected         http://127.0.0.1:4173/
    Page             "Account" at http://127.0.0.1:4173/account
    Waited           303 ms, looked 4 times, limit 300 ms
```

A check that did not run is a `Not run` line on the test's card. The summary gains a row such as `Host checks  4 failed · 10 passed · 1 not run`. Passing checks add nothing else. The agent report writes a line such as `host_check_failed address on web expected http://127.0.0.1:4173/thanks, page "Your cart" at http://127.0.0.1:4173/cart`.

The command line cannot give host checks, so a report of a run that had them prints no command to run a test again. Each card points to `retest inspect` instead. The same goes for a run whose config has no file behind it.

### Host AI checks

`RunOptions.hostEvaluations` holds AI checks the host requires, keyed as host checks are, by test id or file. The parent runs them itself, on that attempt's pages, and test code cannot skip, weaken or answer them. `/runner` exports their types, `HostEvaluation` and `HostEvidence`, and `/protocol` exports `EvaluationRecord` and the types inside it.

```ts
hostEvaluations: {
  [file]: [
    {
      id: 'saved-message',
      criteria: { saved: 'The message says the task was saved.', named: 'It names the task.' },
      evidence: { capture: 'screenshot', app: 'web' },
    },
  ],
}
```

- `id` names the check and never changes. `criteria` maps each criterion's id to its requirement. `evidence` is `{ capture: 'screenshot', app? }` or `{ text, label? }`, one or a list. `judge`, `context` and `timeoutMs` work as in `test.evaluate`, and the config's `defaultJudge` applies.
- Every host AI check is required. A test passes only if its body, its host checks and its host AI checks pass. Its own `timeoutMs` may shorten the config's, never lengthen it.
- They run after the host checks, and only when the body, the test's own AI checks and the host checks all passed. Otherwise each is listed as `not_run` and adds nothing to the failure the test already has.
- A run interrupted before or while they run ends the check in flight `cancelled` and lists the rest as `not_run`, and the interruption is the test's failure, as with host checks: a test whose required check never ran never passes.
- The parent captures their screenshots from that attempt's sessions, and each record names the attempt and the session. A test that asks for the same requirement as advisory, or catches an error, changes nothing about the host's check.
- Before any test runs, the run refuses each of these as a usage error, exit 2, and starts no browser: a key that names no selected test and no selected file, host checks in a run with no judges, a judge the config lacks, evidence the judge does not take, an app a test does not use, an id a test gets twice from its file and its own key, an unknown key, a criterion that is empty or has an id that is not a name, and a `timeoutMs` that is not a whole number from 1.
- `run.started.options.hostEvaluations` records every check the run was asked for, with every value hidden in its criteria, context, evidence text and labels, as a host check's text is. Each record in a result has `source: 'host'`.
- A host whose judge reads a key from its own secret store gives the credential as a function. The parent calls it once, and the key never reaches the test file's process, the run folder, an event or a report.

### Participants with their own accounts

A test that names several apps gets a browser context and a page for each, and the apps of one config may share a base URL. That is how one flow holds several participants, such as an owner and a member, each signed in as a different test account: give each app its own `test.setup` and name the states in the test's `state`.

```ts
test.setup('owner-account', { apps: ['owner'] }, async ({ owner }) => { /* sign in as owner-a */ })
test.setup('member-account', { apps: ['member'] }, async ({ member }) => { /* sign in as member-b */ })

test('the member reads the record the owner made', { apps: ['owner', 'member'], state: { owner: 'owner-account', member: 'member-account' } }, async ({ owner, member }) => {
  const reference = 'record-' + randomUUID()
  // the owner makes the record under `reference`; the member opens it by `reference`
})
```

Each participant keeps its own cookies and local storage. Each look and each screenshot names its session, the attempt's id and the app, so the parent can tell whose page it was. On Chrome this is tested with two and with four participants on one origin, each signed in as its own account. Find a shared record by a value the test made, not by a title another attempt may also have used.

Participants are the apps a test declares before it runs. A test cannot open another context, a popup or a second tab.

### Session limits

`RunOptions.sessions` holds back a run's browser sessions. A session is one browser context and its page, not a browser process.

```ts
const budget = new SessionBudget({ perOwner: 4, host: 8 })
await Promise.all([
  runFiles({ ...options, outputDir: first, sessions: { owner: 'worker-1', budget } }, []),
  runFiles({ ...options, outputDir: second, sessions: { owner: 'worker-2', budget } }, []),
])
```

- `owner` is whoever the sessions count against, such as one of the host's workers. The host vouches for it; Retest takes it as given.
- `budget` is shared by every run given the same one, in one process. It never lets one owner hold more than `perOwner` sessions, or all owners together more than `host`.
- An attempt asks for a session for each of its apps, all at once. It never holds some while it waits for the rest. It asks after its locks, and the wait counts against none of its budgets.
- Requests are served in the order they came. One held back by its own owner's limit keeps no other owner waiting. The first one held back by the host's limit keeps the sessions that free up, so a test with four apps is never passed over forever by tests with one.
- An attempt waits at most `waitMs`, the setup budget by default. One that gets nothing in that time does not run, with `setup_failed`. So does one that needs more sessions than either limit allows, at once.
- An attempt gives its sessions back once it has closed its browser contexts and its host cleanups have run, a stopped run's too, within the cleanup budget. A context that could not be closed keeps its sessions until its browser closes, which may be the end of the run.
- A stopped run withdraws every request it was waiting on.
- A page a run keeps open (`keep`, below) holds every session its test took until `release()`, and the run records no `session.released` for them.
- `session.reserved` records, before `test.started`, the owner, how many sessions the attempt took, how long it waited and what was active once it had them. `session.released` records when it gave them back: `after: 'contexts_closed'`, `'browser_closed'` when its contexts could not be closed, or `'run_ended'` when not even their browser or native app could be confirmed closed, given back once every runtime of the run had been asked to close. `run.started` records the owner and the limits.

Without `sessions`, nothing is counted, and runs work as before.

### Agent sessions

An agent, such as a model exploring an app, can drive a browser without a test file, through the same drivers, page commands, looks and session budget a test uses. The API is `AgentHost` and `AgentSession`, imported from `@rehearsal-labs/retest/agent`.

```ts
import { AgentHost } from '@rehearsal-labs/retest/agent'

const host = new AgentHost({ targets: { chrome: { engine: 'chromium', executablePath } }, budget, logFolder, secrets: { values: { password: { value } } } })
const opened = await host.open({ owner: 'worker-1', app: 'owner', purpose: 'discovery', target: 'chrome', engine: 'chromium', baseUrl })
if (!opened.ok) throw new Error(opened.failure.message)
const { session } = opened
await session.act({ kind: 'goto', url: '/login' })
const field = await session.observe({ by: 'testId', value: 'user' })
const [first] = field.ok ? field.look.elements : []
if (first !== undefined) await session.act({ kind: 'fill', ref: first.ref, value: 'owner-a' })
const saved = await session.saveState()
await session.end()
await host.close()
```

- A target names its engine, and an open names the target and the engine. A target on another engine is refused by name, and so is a browser that says it is another engine than its target's, which the host then closes. No engine runs in another's place. Each target's browser starts once, with that engine's own driver, and every session opens in a new browser context of it. A browser that is lost is closed two seconds later through its own driver's close, which removes its profile, and started again for the next session that asks. The host closes every browser it started when it closes.
- `open` never throws, whatever a launcher does, and gives back everything it was granted when it fails. A failed launch is forgotten, so the next open tries again. `close` waits for a browser still starting, within the setup and cleanup budgets, closes it as it arrives, and reports a close that failed instead of answering `ok`.
- `open` waits for one session from `budget`, the same `SessionBudget` that `runFiles` takes in `sessions`, and for the named `locks`, all at once. One that gets nothing within `waitMs`, the setup budget by default, is refused with the words a test gets, holding nothing. The refusal names only the asking owner's own sessions, in `details.heldBy`, and counts every other session in `details.heldByOthers`. The session holds a lease through the same resources table a test attempt uses. Agent sessions and test runs given one budget never hold more sessions together than it allows. A lock keeps the sessions of one host apart; it is not a test run's lock.
- Every call has a budget, and the session's `holdMs` bounds them all. It is at most the host's `timeouts.hold`, ten minutes by default, and a request for more is refused by name. A call never throws for a page problem: the answer carries the failure. A session that held its browser for its whole hold is ended. So is every session of a host that is stopped (`host.stop(reason)`), and every session of a browser that is lost. Ending stops what runs: input not yet sent is never sent, and input already sent is not taken back. Then the context is closed within the cleanup budget and the session goes back to the budget. A context that would not close keeps its session counted until its browser closes. `session.ended` settles with why it ended: `ended`, `held_too_long`, `caller_silent`, `stopped` or `lost`.
- The caller holds its session through a lease. Every call renews it, and so does `session.renew()`, which sends nothing to the page. A session that hears nothing for its whole lease, the host's `timeouts.lease`, one minute by default, while no call is running, is ended as `caller_silent`, and its context and session are given back. A caller that waits for a person between calls renews the lease while it waits.
- `act` sends one of the commands a test's page takes: `goto`, `reload`, `goBack`, `goForward`, `click`, `hover`, `fill`, `press`, `select`, `check`, `uncheck` and `scroll`. An element is a `locator`, or a `ref` from a look. The answer is the page's result, redacted; `input`, how far the input got (`not_sent`, `sent` or `unknown`); and the recipe it went to. A session takes one action at a time. Looks, checks and saving state may run beside each other, but never beside an action, and a call that would overlap is refused before the page is asked. Frames are taken beside anything.
- `observe(locator)` reads a locator's matches once and lists up to 100 of them, each with a reference: `{ sessionId, observationId, element }`. A reference is good only in the session that served its look, while that look is among the session's last 32, on the document the look read, and while a fresh read of the look's locator still lists the same matches with the same text and visibility. Otherwise it is refused, `details.refused` says why (`other-session`, `unknown-look`, `expired`, `new-document`, `changed`, `no-element` or `unpinned`), and nothing is sent. `observePage()` reads the address and the title.
- A reference acts only on the element it names, never on another element that shows the same text. `session.pinsElements` says whether the session's driver can hold one element from a look to the action. Chrome's and Firefox's can: a reference acts on the very element its look listed, wherever the look listed it, twins that show the same included. It is refused with `changed` when that element is no longer at its place, and when the page puts another element in its place while the action waits for it, the page answers `not_actionable` with `details.refused` `moved`. Either way nothing is sent. WebKit's driver cannot hold an element yet. There a reference acts only when its look listed that one element, through the look's own locator: should the page add a second match before the input goes, the action is refused instead of going to another element. Refused there, with `unpinned` and nothing sent: a reference into a look that lists more than one element, and one into a look whose locator keeps a match by its place (`first()`, `last()` or `nth()`). To act on one element of a list there, look with a locator that finds only it, or act with a durable locator.
- A saved test keeps a recipe, never a reference. `recipe(ref, locator)` turns a reference into one only when a read proves the recipe finds that very element. Finding an element that shows the same text proves nothing, since another element can show it too. The recipe keeps no match by its place. On Chrome one read finds the look's element at its place and the recipe's element at once, and accepts the recipe only when both are one node; a recipe that finds another element is refused with `other-element`. Firefox's and WebKit's drivers cannot compare two elements yet, so there the only recipe a read proves is the look's own locator, when that read finds exactly one element, and every other recipe is refused with `unproven`. There, look with the locator you want to keep, and ask for the recipe of the one element that look lists.
- `saveState()` saves the context's cookies and `localStorage`, with the session it came from, that session's owner and app, and when. It holds session cookies, so it is the host's to keep. `open({ state })` restores it into a new context before the page loads anything, and only for a session of the same owner and app; another is refused by name (`other-owner` or `other-app`). A session opened without it starts empty. Nothing else passes between sessions: what one does after its state was saved never reaches another.
- `frame()` is one PNG of the page, as the driver encoded it. `frameSource()` is the driver's own live frame source for the media process, its frames carrying the session's identity and kept encoded. Chrome's is its screencast. Firefox's and WebKit's drivers give none through the session contract, so it is refused by name there.
- `check(hostCheck, requirement)` runs a host's required check against the session's page with the runner's own host check, looking again until it passes or its time runs out, so it decides and words its result as a test's would. Its identity, the requirement's version, the check's id and the SHA-256 of its content, is the one a test held to the same requirement records for the same check, in every session and attempt. A frozen requirement refuses a changed check by name. A check that fails is a result with `details.checkId`, not a refusal.
- A JavaScript dialog the page shows is answered by Retest, as for a test: dismissed, or accepted for a `beforeunload`. An action it opened during fails, saying what the page showed and what Retest answered: "The page showed a confirm dialog that says "Delete this task?" while Retest tried to click getByTestId('delete'). Retest answered no." One that opened between calls is named in the next answer of `act`, `observe` or `observePage`, under `dialogs`, each with its kind, its text, how it was answered and `words`, a sentence for the agent. `session.answeredDialogs` lists every one. Its text is redacted.
- The host holds the secrets. A `fill` of `{ secret: 'password' }` types only on the session's base URL origin and the origins the host lists for it. An open may name the secrets its session may type, as `secrets: ['password']`; a fill of any other is refused and that secret is not read. Every text an answer holds, looks, failures and addresses included, is redacted.
- An agent session writes no events and no run folder.

Run on macOS arm64 with Google Chrome 154, Firefox 133 and WebKit build 2359, then again with Firefox 158.0.1 on macOS, and with Chrome and Firefox 158.0.1 on Windows x64. Everything above passed on Chrome, Firefox and WebKit, with a live frame source on Chrome only and element identity on Chrome and Firefox. Four sessions typing at once on Firefox once answered as sent while text did not reach every field; that was a defect of the Firefox driver, now fixed. Firefox 133 ran a preload script twice in a new window's first document, and the copy without an input guard stopped the keys.

### Keep the page a test failed on

A host that helps someone fix a failing test can keep the page the test failed on, and run lines of test code on it afterwards. `keep` on `runFiles` runs one test and answers with its result and the page:

```ts
import { runFiles, runLine } from '@rehearsal-labs/retest/runner'

const { result, held, notHeld } = await runFiles({ ...options, selection: { locations: [{ file, line }] }, keep: 'on-failure' }, [reporter])
if (held !== undefined) {
  const answer = await runLine(held, "await expect(page.getByText('Order #')).toBeVisible()")
  await held.release()
}
```

- The run is an ordinary run in every other way. Its hooks, host checks, screenshot, events and `result.json` are what they would be without `keep`, and the result is final and written before `runFiles` answers.
- `keep: 'on-failure'` keeps a page when the test failed, and `keep: 'always'` keeps one whatever the outcome, once the test's body ran. A test that passed, one that never ran, a stopped run, a lost browser, an Electron app and a native app keep nothing. `notHeld` says why.
- In a test with several apps, Retest keeps the page of the app whose action or check failed first, or the test's first app. Every other page closes as usual.
- A selection that would run more than one test, or one test on more than one target, is a usage failure before any test runs. The setups a test starts from run as usual and are never kept.
- The page keeps its browser context, its browser, the made-up responses the test added (`held.routes`), the sessions its test took, and the server the run started for its app. The run reports none of them as left behind.
- `held.release()` closes all of them within the cleanup budget, gives the sessions back, and answers with any cleanup failure. A page nobody releases ends with the program that holds it.
- `held.onLost(listener)` hears a browser that goes away while the page is held, and `held.lost` keeps why.

`runLine(page, line)` runs one line of test code on a held page, or on any page a host owns through the browser contract, passed as `{ page, app, timeouts }` with `apps` for its config's secrets and inboxes. The line runs as a test's body, in a test file's process of its own. It sees the page as `page` and under its app's name, with `expect`, `secret`, `inbox` and `test`. Every rule of a test holds, with one exception: a line that makes no check is not failed for it. A line sees no variable of an earlier line, and a second line on a page while one runs is refused with `concurrent_commands`. The answer gives the line's status and failure, its actions and checks as their events (`steps`), the looks its checks rested on (`looks`), every event of the line, and what it printed.

### Preparing an attempt's state

`RunOptions.prepare` holds the host's own preparation and cleanup, keyed as host checks are, by test id or file. A file's preparation runs before a test's own.

```ts
prepare: {
  [file]: {
    prepare: async ({ attemptId, signal }) => {
      const receipt = await fixtures.seed({ recipe: 'shared-records@1', signal })
      return { status: 'prepared', recipe: 'shared-records@1', seed: 1, receipt, metadata: { records: 1 } }
    },
    cleanup: async ({ prepared, failed }) => fixtures.remove(prepared?.receipt),
  },
}
```

- `prepare` runs once the attempt has its browsers, locks and sessions, after `test.started` and before the attempt opens a page. It has `timeoutMs`, the setup budget by default, and a `signal` aborted when that runs out or the run stops.
- It answers `{ status: 'prepared', recipe, seed?, receipt?, metadata? }`, or `{ status: 'failed' | 'uncertain', reason }` when it knows it did not prepare the state or cannot tell. A `recipe`, `seed` or `receipt` longer than 500 characters, or a `metadata` value that long, is refused, which makes the preparation `uncertain`; a `reason`, and the text of anything thrown, is cut to 500. `metadata` is up to 32 flat values. The record redacts every string; the cleanup gets the answer as it was given. A receipt names an operation; it does not prove the data is the same.
- A preparation that fails, throws, does not answer in time or answers anything else ends the attempt before any app action, with `setup_failed`, status `error`. The body never runs, and the preparations after it are not called. Giving up on a preparation does not undo what it started.
- A preparation that was never called, because an earlier one did not succeed or the run had stopped, is recorded as `not_run`, and its cleanup does not run. One the run stopped while it ran is `cancelled`, and its cleanup runs.
- `cleanup` runs once the attempt is over, whenever its preparation was called: after a pass, after a failure, after a failed preparation and after the run was stopped. A declaration with nothing to prepare runs its cleanup when every preparation before it was called; once one failed or the run stopped, the declarations after it, with or without a `prepare`, are left alone. After a stop without session limits, it runs before the run closes its browsers, so the attempt's pages may still be open; with session limits, it runs once the attempt has closed them. It has `cleanupTimeoutMs`, the cleanup budget by default. A cleanup that fails or runs out of time is a `cleanup_failed` in the test's `cleanupFailures`, beside its own failure and never in its place. Alone, it makes a passing test an error.
- Cleanup is the parent's work. A parent that is killed outright, such as by SIGKILL, runs no cleanup at all.
- `backendData: 'reused'` or `'external'` declares a backend that is not prepared: kept on purpose, or managed elsewhere. `apps` names the apps a preparation covers, all the test's apps by default.
- `preparation.finished` and `cleanup.finished` record each one, and the test's result lists them in `preparations` and `cleanups`.

Retest does not look inside the app's data, and it does not reset it. A fresh browser context is not a fresh database: a test can find what an earlier run left on the server.

### What an attempt ran

`test.started` carries `execution`, and the test's result keeps it:

- `bundle`: the modules of the project this attempt ran, by path from the root and the SHA-256 the parent read from disk, and a fingerprint of the list. That is the modules the test file's process loaded with the file, and the ones this attempt loaded for the first time, which `test.finished` adds in `bundle`. A module an earlier test in the same process imported first is that test's, so a test's bundle is the same in a full run and in a run of it alone, unless it imports that same module late itself. Modules under `node_modules` and Retest's own are left out.
- `configuration`: what changes how this test runs, and its fingerprint. That is its own apps' targets, browsers, channels, headless settings, emulated screens and proxies without credentials, its budgets, the locks it holds, the names of the variables the host gave its process in `testEnvironment`, never their values, the diagnostics policy, and the judges its host AI checks use: each one's adapter code (the SHA-256 of a file adapter, the installed version of a package adapter, or `codeUnavailable` for a factory), its options as a fingerprint, its time and limits, and the version of Retest's instructions to judges. The base URL and the browser's path are left out, since they say where things are, not how the test runs. A judge the test names only in its own `test.evaluate` is not known before it runs: each such check's record names its judge and the version that judge reported.
- `secretReferences`: the config's secrets by name and source, beside the fingerprint and not in it, since which of them a test types is not known before it runs.
- `runtime` (Retest, Node and the platform), `sessions` (each app's session id and the browser as it reported itself), `owner`, and `appBuilds`, which the host gives in `RunOptions.appBuilds` by app.
- `startingState`: for each app, whether its browser storage was `fresh` or `saved`, restored from a saved state, and its backend data as the host declared it: `prepared`, `reused`, `external` or `unavailable` when nothing was said.
- `unavailable` names what Retest could not record, such as `app-build:web` or `judge-code:<judge>`.

Every string is redacted before it is hashed or written, so a rotated secret changes no fingerprint. On Chrome, a changed helper, budget, target or judge adapter changes the matching fingerprint, and a file the test never loaded, or a judge it never uses, changes nothing.

### Requirements and check ids

`RunOptions.requirement` holds the version the host's checks belong to: `{ version: 'saves-v1' }`. With it, every host check needs an `id`. Host AI checks have one already. An id is bound to the SHA-256 of its check's content: kind, app, text or address, options and time, but not its `name`; for an AI check, its criteria, evidence and judge, the judge's adapter code and options included. The version and every string of a check are redacted before they are recorded or hashed.

`run.started.options.requirement` lists every check with its fingerprint. To freeze a requirement, pass them back:

```ts
requirement: { version: 'saves-v1', checks: { 'saved-title': '3f1c…', 'saved-reads-well': '9a07…' } }
```

Before any test runs, a frozen requirement refuses a check whose content changed under its id, a check it does not hold and one it holds that the run does not have, each by name, as a usage error. Any requirement also refuses a check with no id, one id for two different checks, a check that holds the value of a secret read from the environment, since a fingerprint is public, and an id such as `evaluation-1`, which belongs to a test's own AI checks. A changed check needs a new version.

A check's id is in its result, its events, and its failure's `details.checkId`. Each result has `ending`, which says what ended the attempt: `passed`, `assertion_failed` for the test's own checks, `required_check_failed` with `checkId` for the host's, `check_error` for a required check the parent could not complete, such as one whose page did not answer in time, `action_failed`, `setup_failed`, `timed_out`, `crashed`, `cancelled`, `outcome_unknown`, `inconclusive`, `evaluation_error`, `test_error`, `cleanup_failed`, `not_run` or `skipped`. `notRun` names each required check that never ran. An earlier action failure or a failed setup never reads as the intended check failing.

An ending rests on the parent's own records. A kind that names a required check, a crash or an unknown outcome needs the parent to have seen it: its host check failed, its browser was gone or the test file's process ended on its own, an action it dispatched never answered. A failure the test file's process only reports is the test's own, `assertion_failed` for a failed value check or an `expect.poll` that ran out of time, and `test_error` for anything else, whatever class it gives.

A test that reproduces a defect fails like any other, and exits 1. On Chrome, a fixed test passes against a correct app, fails at its intended check against a broken one and passes again once the app is repaired, with the same bundle, configuration and requirement fingerprints and only the app build changed.

### What a pass rests on

Retest's own process, the parent, makes every check of the page. The test file's process sends one check: the matcher, its arguments, the element and the time. The parent looks, judges each look with the check's rule, looks again until the check passes or its time runs out, writes the assertion as its own, with the origin `parent`, and tells the test file's process only whether the check passed and, if not, its failure.

Every time the parent looks at the page for a check, or answers the test file's process with what the page showed, it writes an `observation` event first. Each look has an id, `o1`, `o2` and so on, counted within the attempt. A look at the page itself, for `url()`, `title()`, `toHaveURL` and `toHaveTitle`, takes an id from the same count and writes no event, so the ids of the `observation` events can skip one. An assertion at a locator that looked 13 times writes 13 events. `observed` holds what the process received, redacted, so page text that holds a secret reads `{{name}}` there.

A locator assertion names the look its verdict rested on, its last, in `observationId`, with the session that served it. A test file's process can still send an assertion it made on looks it asked for itself, as Retest's own did before 0.6.0. Ids start again at `o1` in every attempt, so the parent refuses such an assertion whose session is not the one that served its look, as when a process names a look from an earlier attempt. The parent judges each passed locator assertion again, on that look, with the same rule. It writes the matcher, the expected value, the comparison, the actual value and the page address from its own records, never from what the test file's process sent.

`assertion.passed` says who judged it, in `judgedBy`:

- `parent`: a locator assertion the parent judged on the look it names, or `toHaveURL` and `toHaveTitle`, judged on the look at the page the assertion names.
- `child`: a value assertion, such as `toBe` or `expect.poll`. The values live only in the test file's process, so the pass is that process's own word. `inspect` marks such a pass "reported by the test file".

Only a `parent` pass, or a passed host check, makes a pass a clean one. A test whose passes are all `child`, or that has none, passes with R2's warning, as [Passes, failures and warnings](#passes-failures-and-warnings) says. `assertionCount` is the parent's own count of the assertions it wrote and the test's AI checks it recorded, whatever count the test file's process sent.

A locator assertion the parent passed on a look that found no element, such as `toBeHidden()` or `toHaveCount(0)`, also says `neverMatched: true` when no look the attempt had served by then found an element for that locator on that app. `result.json` counts these in `neverMatchedChecks`. Both are optional fields of schema version 1, so a reader built before this release refuses a run folder that has them.

A test file that sends a pass the look does not support, such as `toBeVisible` on a look that matched nothing, has broken the protocol. The test ends `test_error`, its process is killed, and no `assertion.passed` is written for the claim. A failed assertion carries no mark: a test may always fail itself.

### Stop a run, and say why

`RunOptions.signal` stops a run when it is aborted. Its `reason` may be `'SIGINT'`, `'SIGTERM'` or a `Failure`, such as `{ class: 'interrupted', message: 'The host is shutting down, so it stopped the run.' }`. Any other reason counts as `'SIGINT'`.

A `Failure` is recorded as the run's `failure`, in `run.finished` and `result.json`, and as the failure of each test the run stopped or kept from running. The run's status is `interrupted`, and its exit code is 130. The human and agent reports print it at the end, under "Run failed", also when the run stopped while it was loading a file.

### The test process's environment

`RunOptions.testEnvironment` is the whole environment of each test file's process. Without it, the process gets the parent's environment. Either way, the variables `env` secrets read are removed. A host passes its own credentials in its own environment and gives the tests only what they need. The command line does not set it. On macOS the system adds `__CF_USER_TEXT_ENCODING` to every process.

### Read a run folder

`readRunFolder(folder)` reads a run folder back and checks it against the schemas. It returns `{ source, result, events, warnings }`. A run that stopped before it wrote `result.json` is rebuilt from `events.jsonl` and marked incomplete, and `warnings` says so. A folder that is missing, unreadable or not a run folder throws `RunFolderReadError`. This is how `retest inspect` reads one.

### Two runs at once

One process may call `runFiles` again before the first call ends, with another root and another run folder. Each run starts its own browsers, keeps its own secrets and writes only its own folder and its own `lastRunFile`.

### What a host can trust

- The parent writes every event and stamps its `origin`. Only `step.*` and `assertion.*` events come from the test file's process, and the parent checks their shape and judges every passed locator assertion.
- Actions, navigations, observations, host checks and every outcome are the parent's own facts.
- The `RunResult` that `runFiles` returns, and the events a reporter receives, come from the parent's memory. `result.json` and `events.jsonl` are copies, in a folder the test file's process can write. A host that must trust a run takes the result from `runFiles` and the events from its own reporter, and reads the run folder only for screenshots and logs.
- Each navigation's `cause`, `document`, step and `location` are the parent's facts. A host can require that no `goto` opened the page its checks read.
- The list of modules in an attempt's `bundle` comes from the test file's process, which says what it loaded; the hash of each is the parent's own reading of the file from disk when the list arrived. A process could leave a module out of its list.
- An attempt's `ending` rests on the parent's own records, never on the class of a failure the test file's process reports.
- The test file's process is not a sandbox. It runs as the same user, can read and write what that user can, and can reach the network. A host that runs code it did not write runs all of Retest inside isolation it controls, such as one container per run.
- Screenshots are not redacted.

### A host-style run

[examples/host](../examples/host) is a host. `host.ts` builds its config in memory and gives the password and a one-time code as functions. It writes [checkout.retest.ts](../examples/host/checkout.retest.ts) into a new folder of its own under the system's temporary folder, with no `node_modules`, and makes that folder the run's root. It sends Chrome for Testing through a proxy, adds three host checks keyed by the file, gives the test process only `CANARY`, and writes no `last-run.json`. Its reporter prints each event as a JSON line as it arrives. At the end it reads its run folder back with `readRunFolder`, and says whether the folder holds the same result and events it got from memory. SIGTERM makes it stop the run with a `Failure` that says the host is shutting down. Windows sends a program no SIGTERM, so there the host also listens for Ctrl+Break, which Node gives as SIGBREAK. A host of your own that does not listen for SIGBREAK is ended by Ctrl+Break, with no result.

The test signs in with a code, follows the account page's link to its tasks, saves a task, and prints which of `CANARY`, `HOST_TOKEN` and `HOST_PASSWORD` it can see. The page the host checks was opened by that link, so its last navigation says `cause: 'action'`.

To run it against the fixtures, from a project that installed the packed tarball, with `host.ts` and `checkout.retest.ts` copied into it:

```sh
node fixtures/task-app/cli.ts --require-header x-retest-proxy --outbox /tmp/outbox.txt   # prints $APP
node fixtures/proxy/cli.ts                                                                  # prints $PROXY
export RETEST_CHROMIUM=/path/to/chrome-for-testing HOST_PASSWORD='correct horse battery staple' HOST_TOKEN=host-only
node host.ts "$APP" "$PROXY" /tmp/outbox.txt /tmp/host-run
```

The first two commands run from this repository. The app refuses every request without the header the proxy adds, so a page that loads came through the proxy. `host.ts` prints the folder it wrote the test into, as `root <folder>`, and leaves it there, since `inspect` shows the test's code from it. Against `--mode wrong-page`, where a save leaves the page on `/drafts`, the same run fails with `host_check_failed` and exit 1.

## Exit codes

- 0: every selected test passed and cleaned up. Tests declared with `test.skip` do not count against it, and a run narrowed by `test.only` says so beside its exit code. A test that passed with a warning counts as passed, and the reports print the warning. So does a test that passed with [raw Playwright access](#raw-playwright-access), and the reports say what it lost.
- 1: tests ran and at least one failed its checks, a host check, a required AI check or a strict diagnostics policy included, even if others hit problems.
- 2: nothing trustworthy came out, or a test could not be checked. This covers a required AI check that was inconclusive or could not run, a required diagnostics capture that was not complete, usage errors, an invalid config, a missing secret, missing files, collection and setup failures, a lost browser, tests that did not run, cleanup failures, results that could not be written, a selection that kept nothing or only skipped tests, a check a host required of a skipped test, `test.only` when `CI` is set without `--allow-only`, a test that passed with a rule's warning in a [strict run](#strict-runs), and a test a strict run refused for asking for raw Playwright access.
- 130: interrupted with Ctrl+C, or stopped by a program with a `Failure` as the reason.
- 143: stopped by SIGTERM, as a CI runner does on cancel.

Windows sends a console program no SIGTERM. There Ctrl+C gives 130 and Ctrl+Break gives 143. A Retest started with Ctrl+C turned off, as a service or an SSH session can start it, does not hear Ctrl+C.

SIGINT and SIGTERM take the same path. The running test stops, and the run records `interrupted`, writes `result.json`, closes the browsers, stops the servers it started and deletes saved state. On Windows, Ctrl+C and Ctrl+Break take that path. A second signal of either kind quits at once, and its exit hooks still end the browsers and servers and delete saved state.

130 and 143 win over everything. 2 for a run that cannot be trusted as a whole, one no test ran in, one whose output or a file's process failed, or one with a host check it could not run, wins over 1. Otherwise a failed test gives 1 before anything else: a test that errored, was not run or was left undecided beside a failed test still exits 1, and 2 only when no test failed.

## What Retest does not do yet

- Browsers: Chromium, Chrome and Edge; Firefox 158.0.1 on macOS and on Windows x64; and WebKit build 2359 on macOS. Firefox has no phone or touch emulation and no proxy, and no AI check has judged a Firefox screenshot yet. WebKit has no phone or touch emulation and no proxy, its recorded frames cannot be AI evidence yet, and no AI check has judged a WebKit screenshot yet. iOS simulator and macOS apps run through the runner, one macOS app and one app per simulator in a test, with their swipe, keyboard and alert helpers run only against a stand-in executor. An iOS simulator app through agent-device ran on the iOS 26.5 simulator; Android through agent-device is built and has run only against a stand-in, never on an emulator or a device. No Safari, real phones or tablets are claimed. Browser emulation is a desktop browser pretending.
- Exercised on macOS arm64, in hosted Docker gates on Linux x64 and arm64, and on Windows Server 2025 x64 on GitHub's runner. Linux outside a container, Windows 10 and 11, Edge, and Chrome beta, dev and canary remain unverified. Unpacking Firefox with the `tar.exe` of Windows 10, or of Windows 11 before 24H2, is unverified.
- The keyboard presses one key or one shortcut at a time: no key held down across actions, and no text typed key by key. `fill` types text. On macOS, only the shortcuts in Retest's table edit a field, and no shortcut was run on Linux.
- `select` chooses with the keyboard, and was run on macOS, Linux and Windows. `scroll` is one wheel event, also on a touch screen: no swipe.
- Host checks are given only by a program, through `runFiles`. They read the final page, not the steps to it, and not frames or shadow roots. A navigation's `cause` says what opened that page, and nothing about the steps before.
- Retest does not sign in to a proxy. Only an `http` proxy was run.
- `--headed`, and `headless: false` in a config, were never run.
- Locators see nothing inside a closed shadow root. Frames work on Chrome and Chromium only: on Firefox, WebKit and in an Electron window a locator inside a frame is refused. In a frame, `setInputFiles` and a screenshot of an element are refused. On Firefox and WebKit, a role or label lookup is refused when an open shadow root in its search could hold a match. `filter()`, `and()`, `or()`, `getByAltText()`, `getByTitle()`, XPath, the states and description of `getByRole()`, and a choice made after another run on the Playwright driver only, and are refused by name on Retest's own drivers. A locator holds others one level deep. Playwright's selector engines and `>>` stay out.
- No dialogs on Firefox and WebKit, where a JavaScript dialog fails the command as unsupported. Uploads, the file picker, downloads and popups on Firefox and WebKit were run on macOS alone. In an Electron app, a window the main process makes is given to `page.popup()` by when it opened, since nothing ties it to the action; one window of an app waits at a time; and popup windows were run on macOS only.
- No drag and drop or mocked responses on Firefox and WebKit, and no mocked responses in an Electron app. A route answers no frame of another site and no request a service worker answers, and was not run against a dedicated worker's requests.
- Layout matchers measure Chrome and Chromium pages only, and were run on macOS, Linux and Windows. They measure the elements a test names, and do not search the page for layout problems.
- Screenshot comparison takes the viewport or one element inside it: no full-page picture, no masked region, and no animation stopped first. A picture of one element is Chromium's. An Electron window and a native app's screen are not compared, and nothing was compared on Linux. Targets on one engine and platform share a baseline.
- No retries, watch mode, custom fixtures or `test.extend`, and no `test.skip()` called inside a test with a condition. Files run on workers; the tests of one file do not. A lock lasts one run and is not shared with another process.
- `retest install` installs the pinned Chrome for Testing, Firefox, WebKit and Electron on macOS arm64, and builds the native executors and the media process. On Linux x64 it pins Chrome for Testing only, and installing it there was not run. On Windows x64 it installs the pinned Chrome for Testing, Firefox and Electron, and builds the process supervisor and the media process.
- No `toMeet` or `test.eval`. The agent session API writes no events. AI checks judge text, screenshots and recorded frames: a screenshot cannot be cropped to a region or masked, and no live judge's accuracy has been measured on the labelled corpus; only the fake judges have run it. The Azure AI SDK adapter has been exercised against a live deployment.
- Test files are loaded more than once: once to plan the run, and again for each visit that runs them. Top-level code runs each time.
- Screenshots are not redacted. A secret the page shows appears in its screenshot.
- A function source's value is hidden only from the moment its source gives it; page text read before that reached the test's process as it was.
- Locators match the page's text as it shows it, not redacted. Retest refuses a locator that holds a whole secret value, but a locator that holds part of one, with the text beside it, can still match it.
- A page that moves the keyboard focus into a frame of another site as the text arrives can receive the text there. Retest reports `outcome_unknown` and names the frame; it cannot stop typing inside a frame it is not attached to.
- Diagnostics come from browser pages only, within the scope above, and Firefox records requests but no console messages: no request or response body or header, no WebSocket message, and nothing from a frame of another site, a service worker or a shared worker. Network observation does not wait on or replay a request. A request `page.route()` answers is recorded as mocked.
- SIGKILL stops Retest without a result, and so does `taskkill /F` on Windows. `inspect` reads the folder as incomplete. On Linux, the last line of `events.jsonl` can be cut off; `inspect` leaves it out and says so. The browser profile it left is retained, since a later run cannot prove it is still disposable. On macOS and Linux nothing stops a server it started. On Windows everything it started ends with it. Saved state, with its session cookies, stays in its run folder.
- `list --json` has no published JSON Schema. Events and results do.

## Project documents

- [README](../README.md)
- [Architecture](architecture.md)
- [Playwright compatibility](compatibility/playwright.md) and [conformance on Chrome, Firefox and WebKit](compatibility/conformance.md)
- Where [Firefox](compatibility/firefox.md) and [WebKit](compatibility/webkit.md) differ from Chrome
- [The basic workflow cases](compatibility/workflow-cases.md)
- [Contributing](../CONTRIBUTING.md)
