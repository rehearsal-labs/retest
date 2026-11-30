import type { TestContext } from 'node:test'
import type { OutgoingMessage, Transport } from '../../src/browser/cdp/transport.ts'
import type { LaunchOptions, OwnedBrowser } from '../../src/browser/contract.ts'
import type { ElectronLaunchOptions, ElectronRuntime } from '../../src/browser/electron.ts'
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { isRecord } from '../../src/browser/cdp/message.ts'
import { launchElectron } from '../../src/browser/electron.ts'
import { PipeTransport } from '../../src/browser/cdp/transport.ts'
import { signalGroup } from '../../src/browser/chromium-process.ts'
import { firefoxPlatformProblem } from '../../src/browser/firefox/executable.ts'
import { launchFirefox } from '../../src/browser/firefox/launch.ts'
import { FirefoxBrowser } from '../../src/browser/firefox/browser.ts'
import { firefoxRoute } from '../../src/browser/firefox/route.ts'
import { launchBrowser } from '../../src/browser/launch.ts'
import { launchWebKit } from '../../src/browser/webkit/browser.ts'
import { webKitPin } from '../../src/browser/webkit/build.ts'
import { webDriverChoice } from '../../src/driver/choice.ts'
import { launchElectron as launchElectronOnPlaywright, launchPlaywright } from '../../src/driver/playwright/index.ts'
import { endGroup } from '../../src/driver/playwright/runtime.ts'
import { errorCode } from '../../src/shared/error-code.ts'
import { browserPath } from '../support/test-browser.ts'
import { firefoxGate } from './firefox-gate.ts'

// One place that says which web engine an integration test drives, so a suite written against Chromium runs unchanged
// on another engine: a file such as `firefox-basic.test.ts` sets RETEST_TEST_ENGINE and imports the suites, whose
// harness launches, configures and names the browser through `engineUnderTest()`. Assertions never branch on the
// engine; a case whose instrument only exists on one engine's protocol says so through `protocolOnly`.
//
// It is also the one place that says which driver the tests drive it with. With RETEST_DRIVER=playwright every engine
// launches on the Playwright driver, and a `retest` process the tests start is told the same, so any suite runs
// unchanged on Playwright: Chromium at the test browser's path, Firefox and WebKit as Playwright's own builds, on every
// system. A case whose instrument speaks one of Retest's own driver protocols, such as a gate that holds DevTools
// messages, is skipped by name there, as on an engine that does not speak it.

/** The web engines the integration tests can drive. */
export type EngineName = 'chromium' | 'firefox' | 'webkit'

/**
 * How a test launches an engine's browser: where its log goes, whether it shows, and how its output is redacted when a
 * test asks. The engine knows its executable.
 */
export type EngineLaunch = Pick<LaunchOptions, 'logFile' | 'headless' | 'redact' | 'redactStream'>

/**
 * One engine as the integration tests use it. `launch` starts its browser for a test that drives a driver directly.
 * `target` is a config target on the engine as TypeScript source, with `settings` (source too, such as
 * `baseUrl: 'http://127.0.0.1:4173'`) inside it; `build` picks the second distinct build a test asks for, where the
 * machine has one, and the same build otherwise. `secondBuild` is `distinct` only for an engine whose second target is
 * another build; a test that asks for two builds on any other engine runs one build twice, and must say so.
 * `environment` is what a `retest` process needs to start this engine on this machine, beside its config.
 */
export type TestEngine = {
  readonly name: EngineName
  readonly label: string
  launch(options: EngineLaunch, timeoutMs: number): Promise<OwnedBrowser>
  /**
   * Launches the engine's browser with `gate` between Retest and it, read in the engine's own protocol: the one hook a
   * case that puts a message exactly where a race would needs. An engine without it skips such a case, saying so.
   */
  launchGated?(options: EngineLaunch, timeoutMs: number, gate: InputGate): Promise<OwnedBrowser>
  /** Ends a browser the test launched at once, as a crash would, by what the engine's driver owns of it. */
  crash?(browser: OwnedBrowser): void | Promise<void>
  target(settings?: string, build?: 'first' | 'second'): string
  readonly secondBuild?: 'distinct'
  readonly environment: Readonly<Record<string, string>>
}

/** A piece of input as every engine's protocol carries it: a key's down, character and up halves, or inserted text. */
export type GatedInput = 'key down' | 'key char' | 'key up' | 'text'

/**
 * What a case does to the messages between Retest and the browser, in no one protocol's words: hold a piece of input
 * back until a promise settles, and hear the address of each document the page's main frame finishes loading.
 */
export type InputGate = {
  /** A promise to hold the input back for, or undefined to let it go at once. */
  hold?: (input: GatedInput) => Promise<void> | undefined
  loaded?: (url: string) => void
}

/**
 * Why `engine` cannot be driven on this machine, in one sentence, or undefined where it can: Firefox and WebKit are
 * pinned for macOS on Apple silicon, so a Chromium suite's case that launches one of them elsewhere skips by name,
 * as the per-engine suite files do. On a Mac without the build the case still fails, so a missing install is seen.
 *
 * @example engineAbsence('webkit') // 'Retest runs WebKit on macOS only, and this machine is linux x64.'
 */
export function engineAbsence(engine: Exclude<EngineName, 'chromium'>): string | undefined {
  if (drivenByPlaywright()) return undefined
  if (engine === 'firefox') return firefoxPlatformProblem()
  if (process.platform === 'darwin') return undefined
  return `Retest runs WebKit on macOS only, and this machine is ${process.platform} ${process.arch}.`
}

const defaultFirefox = '/Applications/Firefox.app/Contents/MacOS/firefox'

const defaultSecondChromium = join(
  homedir(),
  'Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
)

const chromium: TestEngine = {
  name: 'chromium',
  label: 'Chrome',
  launch: (options, timeoutMs) => launchBrowser({ ...options, executablePath: browserPath() }, timeoutMs),
  launchGated: (options, timeoutMs, gate) => launchBrowser({ ...options, executablePath: browserPath() }, timeoutMs, (pipe) => chromiumGate(new PipeTransport(pipe), gate)),
  crash: (browser) => {
    signalGroup(browser.pid, 'SIGKILL')
  },
  target: (settings, build) => {
    if (build !== 'second') return `chrome({ ${settings ?? ''} })`
    const second = process.env['RETEST_TEST_SECOND_BROWSER'] || defaultSecondChromium
    if (!existsSync(second)) throw new Error(`No second browser to test with: set RETEST_TEST_SECOND_BROWSER, or unpack Chrome for Testing at ${defaultSecondChromium}`)
    return `chromium({ executablePath: ${JSON.stringify(second)}, ${settings ?? ''} })`
  },
  secondBuild: 'distinct',
  environment: {},
}

const firefox: TestEngine = {
  name: 'firefox',
  label: 'Firefox',
  launch: (options, timeoutMs) => launchFirefox({ ...options, executablePath: firefoxPath(), route: testFirefoxRoute() }, timeoutMs),
  launchGated: (options, timeoutMs, gate) => launchFirefox({ ...options, executablePath: firefoxPath(), route: testFirefoxRoute() }, timeoutMs, firefoxGate(gate)),
  crash: (browser) => {
    if (!(browser instanceof FirefoxBrowser)) throw new Error('The Firefox crash gate needs the Firefox browser this test launched')
    return browser.crash()
  },
  // The machine has one Firefox, so a test that asks for a second build gets the same one.
  target: (settings) => `{ browser: 'firefox', executablePath: ${JSON.stringify(firefoxPath())}, ${settings ?? ''} }`,
  get environment() {
    return { RETEST_FIREFOX_ROUTE: testFirefoxRoute() }
  },
}

const webkit: TestEngine = {
  name: 'webkit',
  label: 'WebKit',
  launch: (options, timeoutMs) => launchWebKit(webKitOptions(options), timeoutMs),
  launchGated: (options, timeoutMs, gate) => launchWebKit(webKitOptions(options), timeoutMs, (pipe) => webKitGate(new PipeTransport(pipe), gate)),
  // The browser's main process leads a process group of its own, which this test launched; its helpers end with it.
  crash: (browser) => {
    process.kill(-browser.pid, 'SIGKILL')
  },
  // The machine has one WebKit build, so a test that asks for a second gets the same one.
  target: (settings) => `{ browser: 'webkit', executablePath: ${JSON.stringify(webKitPath())}, ${settings ?? ''} }`,
  environment: {},
}

// An engine whose driver a lane has not wired in yet has no entry; asking for it fails by name.
const engines: Readonly<Partial<Record<EngineName, TestEngine>>> = { chromium, firefox, webkit }

/**
 * The engine the integration tests drive: RETEST_TEST_ENGINE, or Chromium when it is unset, on the driver
 * RETEST_DRIVER chooses.
 *
 * @example engineUnderTest().name // 'chromium'
 */
export function engineUnderTest(): TestEngine {
  const named = process.env['RETEST_TEST_ENGINE'] ?? 'chromium'
  const found = Object.entries(engines).find(([name]) => name === named)?.[1]
  if (found === undefined) throw new Error(`RETEST_TEST_ENGINE names ${JSON.stringify(named)}, and the integration tests have no such engine: ${Object.keys(engines).join(', ')}.`)
  return drivenByPlaywright() ? onPlaywright(found) : found
}

/**
 * Whether the tests drive their engine through the Playwright driver: RETEST_DRIVER=playwright. A value that names no
 * driver fails the test that asks, as it fails a run.
 *
 * @example if (drivenByPlaywright()) t.diagnostic('on the Playwright driver')
 */
export function drivenByPlaywright(): boolean {
  const choice = webDriverChoice(process.env)
  if (!choice.ok) throw new Error(choice.message)
  return choice.driver === 'playwright'
}

/**
 * Launches an Electron app on the driver the tests run, as a run's browser pool does: Retest's own Chromium driver over
 * its debugging pipe, or, with RETEST_DRIVER=playwright, the Playwright driver's Electron launcher.
 *
 * @example const app = await launchTestElectron({ executablePath, appPath, args: [], windowsFile, logFile, app: 'desk', target: 'electron', launch: 1 }, 30_000)
 */
export function launchTestElectron(options: ElectronLaunchOptions, timeoutMs: number = 30_000): Promise<ElectronRuntime> {
  return drivenByPlaywright() ? launchElectronOnPlaywright(options, timeoutMs) : launchElectron(options, timeoutMs)
}

/**
 * Why a shared suite cannot run on `engine` on this machine, or undefined where it can: the Playwright driver runs
 * Firefox and WebKit on every system, and Retest's own drivers run Firefox where its platform check allows and WebKit
 * on macOS only. The files that run a shared suite on Firefox or WebKit skip by this.
 *
 * @example const skip = sharedSuiteSkip('webkit') // undefined on macOS, or with RETEST_DRIVER=playwright
 */
export function sharedSuiteSkip(engine: Exclude<EngineName, 'chromium'>): string | undefined {
  if (drivenByPlaywright()) return undefined
  if (engine === 'firefox') return firefoxPlatformProblem()
  return process.platform === 'darwin' ? undefined : `Retest runs WebKit on macOS only, and this host is ${process.platform}`
}

// An engine as the Playwright driver launches it: Chromium at the test browser's path, as a run finds it, and Firefox
// and WebKit as Playwright's own builds, so their targets name no program. It offers no gate, since the gates speak the
// old drivers' protocols, and a crash ends the browser's process group, which Playwright starts as a group of its own.
function onPlaywright(engine: TestEngine): TestEngine {
  const name = engine.name
  const second = engine.secondBuild === undefined ? {} : { secondBuild: engine.secondBuild }
  return {
    name,
    label: engine.label,
    launch: (options, timeoutMs) => {
      const program = name === 'chromium' ? { executablePath: browserPath() } : {}
      const redact = options.redact === undefined ? {} : { redact: options.redact }
      return launchPlaywright({ engine: name, ...program, headless: options.headless, logFile: options.logFile, ...redact }, timeoutMs)
    },
    crash: (browser) => endGroup(browser.pid),
    target: (settings, build) => (name === 'chromium' ? engine.target(settings, build) : `{ browser: '${name}', ${settings ?? ''} }`),
    ...second,
    environment: { RETEST_DRIVER: 'playwright' },
  }
}

/**
 * Whether a case can run on the engine under test: true when it can, and otherwise false after marking the test
 * skipped with `reason`, for a case whose instrument only exists on `engine`'s protocol, such as a transport that
 * holds a DevTools message back. The caller returns at once on false. Never used to excuse a difference in behaviour.
 *
 * @example if (!protocolOnly(t, 'chromium', 'the gate holds DevTools messages')) return
 */
export function protocolOnly(t: { skip(message?: string): void }, engine: EngineName, reason: string): boolean {
  const current = engineUnderTest().name
  if (drivenByPlaywright()) {
    t.skip(`${reason}, which the Playwright driver does not speak`)
    return false
  }
  if (current === engine) return true
  t.skip(`${reason}, which ${current} does not speak`)
  return false
}

/**
 * Launches a headless browser of the engine under test with its transport behind `gate`, closed after the test with its
 * process group checked. An engine with no gate marks the test skipped with `reason` and gives undefined; the caller
 * returns at once on that.
 *
 * @example const browser = await launchWithGate(t, { hold: (input) => (input === 'key up' ? new Promise(() => {}) : undefined) }, 'the gate holds a key up back')
 */
export async function launchWithGate(t: TestContext, gate: InputGate, reason: string): Promise<OwnedBrowser | undefined> {
  const engine = engineUnderTest()
  if (engine.launchGated === undefined) {
    t.skip(`${reason}, and the ${engine.label} entry of engines.ts supplies no gate`)
    return undefined
  }
  const folder = await mkdtemp(join(tmpdir(), 'retest-browser-test-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const browser = await engine.launchGated({ logFile: join(folder, 'browser.log'), headless: true }, 30_000, gate)
  t.diagnostic(`browser ${browser.product} ${browser.version}, pid and process group ${browser.pid}`)
  t.after(async () => {
    await browser.close(5000)
    assert.equal(signalGroup(browser.pid, 0), false, `process group ${browser.pid} should be gone`)
  })
  return browser
}

/**
 * Ends the browser of the engine under test at once, as a crash would; an engine whose entry cannot fails by name.
 *
 * @example await crashBrowser(browser)
 */
export async function crashBrowser(browser: OwnedBrowser): Promise<void> {
  const engine = engineUnderTest()
  if (engine.crash === undefined) throw new Error(`The ${engine.label} entry of engines.ts cannot end its browser as a crash would.`)
  await engine.crash(browser)
}

// Chrome's protocol: key events and text insertion are commands of their own, and the main frame's documents are told
// by `Page.frameNavigated` and its `load` lifecycle event.
function chromiumGate(inner: Transport, gate: InputGate): Transport {
  const frames = new Map<string, string>()
  return gatedTransport(inner, {
    inputOf: (message) => {
      const params = isRecord(message['params']) ? message['params'] : {}
      if (message['method'] === 'Input.insertText') return 'text'
      if (message['method'] !== 'Input.dispatchKeyEvent') return undefined
      return params['type'] === 'keyUp' ? 'key up' : params['type'] === 'char' ? 'key char' : 'key down'
    },
    heard: (message) => {
      const params = isRecord(message['params']) ? message['params'] : {}
      const frame = isRecord(params['frame']) ? params['frame'] : undefined
      if (message['method'] === 'Page.frameNavigated' && frame !== undefined && frame['parentId'] === undefined && typeof frame['id'] === 'string' && typeof frame['url'] === 'string') frames.set(frame['id'], frame['url'])
      const loaded = message['method'] === 'Page.lifecycleEvent' && params['name'] === 'load' && typeof params['frameId'] === 'string' ? frames.get(params['frameId']) : undefined
      if (loaded !== undefined) gate.loaded?.(loaded)
    },
    hold: gate.hold,
  })
}

// WebKit's protocol: a key event goes to the page proxy, text goes to the page target wrapped in
// `Target.sendMessageToTarget`, and the target's events come back wrapped in `Target.dispatchMessageFromTarget`.
function webKitGate(inner: Transport, gate: InputGate): Transport {
  const frames = new Map<string, string>()
  const unwrapped = (message: Record<string, unknown>, method: string): Record<string, unknown> | undefined => {
    const params = isRecord(message['params']) ? message['params'] : {}
    if (message['method'] !== method || typeof params['message'] !== 'string') return undefined
    const inner: unknown = JSON.parse(params['message'])
    return isRecord(inner) ? inner : undefined
  }
  return gatedTransport(inner, {
    inputOf: (message) => {
      const params = isRecord(message['params']) ? message['params'] : {}
      if (message['method'] === 'Input.dispatchKeyEvent') return params['type'] === 'keyUp' ? 'key up' : 'key down'
      return unwrapped(message, 'Target.sendMessageToTarget')?.['method'] === 'Page.insertText' ? 'text' : undefined
    },
    heard: (message) => {
      const event = unwrapped(message, 'Target.dispatchMessageFromTarget')
      const params = event !== undefined && isRecord(event['params']) ? event['params'] : {}
      const frame = isRecord(params['frame']) ? params['frame'] : undefined
      if (event?.['method'] === 'Page.frameNavigated' && frame !== undefined && frame['parentId'] === undefined && typeof frame['id'] === 'string' && typeof frame['url'] === 'string') frames.set(frame['id'], frame['url'])
      const loaded = event?.['method'] === 'Page.loadEventFired' && typeof params['frameId'] === 'string' ? frames.get(params['frameId']) : undefined
      if (loaded !== undefined) gate.loaded?.(loaded)
    },
    hold: gate.hold,
  })
}

type GateReading = {
  inputOf: (message: Record<string, unknown>) => GatedInput | undefined
  heard: (message: Record<string, unknown>) => void
  hold: InputGate['hold']
}

function gatedTransport(inner: Transport, reading: GateReading): Transport {
  return {
    listen(handlers) {
      inner.listen({
        ...handlers,
        message(text) {
          const message: unknown = JSON.parse(text)
          if (isRecord(message)) reading.heard(message)
          handlers.message(text)
        },
      })
    },
    send(text) {
      const message: unknown = JSON.parse(text)
      const input = isRecord(message) ? reading.inputOf(message) : undefined
      const held = input === undefined ? undefined : reading.hold?.(input)
      if (held === undefined) return inner.send(text)
      return heldMessage(held, () => inner.send(text))
    },
    close: () => inner.close(),
  }
}

// A message that goes out once the hold ends, unless it was withdrawn by then.
function heldMessage(held: Promise<void>, send: () => OutgoingMessage): OutgoingMessage {
  let sent: OutgoingMessage | undefined
  let withdrawn = false
  void held.then(() => {
    if (!withdrawn) sent = send()
  })
  return {
    get written() {
      return sent?.written ?? false
    },
    withdraw() {
      withdrawn = true
      sent?.withdraw()
    },
  }
}

// The WebKit build's launch options from a test's, the build from RETEST_TEST_WEBKIT or the cache.
function webKitOptions(options: EngineLaunch) {
  const redact = options.redact === undefined ? {} : { redact: options.redact }
  const stream = options.redactStream === undefined ? {} : { redactStream: options.redactStream }
  return { buildPath: webKitPath(), buildSource: 'RETEST_TEST_WEBKIT', logFile: options.logFile, headless: options.headless, ...redact, ...stream }
}

/**
 * The skip for a file that drives a real Firefox, or false where one runs: macOS on Apple silicon, and Windows x64 with
 * RETEST_TEST_FIREFOX naming the pinned build, since Windows has no place a Firefox is looked for by default.
 *
 * @example test('a refusal', { skip: firefoxHostSkip() }, () => {})
 */
export function firefoxHostSkip(): string | false {
  if (process.platform === 'darwin' && process.arch === 'arm64') return false
  if (process.platform === 'win32' && process.arch === 'x64' && (process.env['RETEST_TEST_FIREFOX'] ?? '') !== '') return false
  return 'Retest runs Firefox on macOS on Apple silicon, and on Windows x64 with RETEST_TEST_FIREFOX naming the pinned build'
}

/**
 * The Firefox the tests drive: RETEST_TEST_FIREFOX, or Firefox where macOS installs it.
 *
 * @example firefoxPath() // '/Applications/Firefox.app/Contents/MacOS/firefox'
 */
export function firefoxPath(): string {
  const configured = process.env['RETEST_TEST_FIREFOX']
  if (configured) return configured
  if (existsSync(defaultFirefox)) return defaultFirefox
  throw new Error(`No Firefox to test with: set RETEST_TEST_FIREFOX, or install Firefox at ${defaultFirefox}`)
}

/**
 * How the tests start Firefox. RETEST_FIREFOX_ROUTE when it is set. Otherwise the product's default, spawn, unless
 * this process may not read Firefox's data folder on macOS: a host app without that grant never gets a spawned Firefox
 * to start (the Phase 1 record shows why), so the tests take the Launch Services route there and say so.
 *
 * @example testFirefoxRoute() // 'spawn'
 */
export function testFirefoxRoute(): 'spawn' | 'launch-services' {
  const configured = firefoxRoute(process.env)
  if (!configured.ok) throw new Error(configured.message)
  if (process.env['RETEST_FIREFOX_ROUTE'] !== undefined && process.env['RETEST_FIREFOX_ROUTE'] !== '') return configured.route
  return firefoxDataReadable() ? 'spawn' : 'launch-services'
}

/**
 * The WebKit build the tests drive: RETEST_TEST_WEBKIT, or the pinned build where Playwright's installer unpacks it on
 * macOS. Without one the tests fail rather than skip.
 *
 * @example webKitPath() // '/Users/me/Library/Caches/ms-playwright/webkit-2359'
 */
export function webKitPath(): string {
  const configured = process.env['RETEST_TEST_WEBKIT']
  if (configured) return configured
  const cached = join(homedir(), 'Library', 'Caches', 'ms-playwright', `webkit-${webKitPin.revision}`)
  if (existsSync(cached)) return cached
  throw new Error(`No WebKit build to test with: set RETEST_TEST_WEBKIT, or unpack Playwright's WebKit build ${webKitPin.revision} at ${cached}`)
}

function firefoxDataReadable(): boolean {
  if (process.platform !== 'darwin') return true
  try {
    readdirSync(join(homedir(), 'Library', 'Application Support', 'Firefox'))
    return true
  } catch (error) {
    return errorCode(error) !== 'EPERM'
  }
}
