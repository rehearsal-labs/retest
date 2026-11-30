import type { OwnedBrowser } from '../browser/contract.ts'
import type { LoadedApp, LoadedTarget } from '../config/loaded.ts'
import type { DriverDeclaration } from '../driver/capabilities.ts'
import type { Failure } from '../protocol/failures.ts'
import type { RawAnswer, RawEngine } from '../protocol/raw-access.ts'
import type { Variant } from '../protocol/variant.ts'
import { retestChromiumCapabilities, retestElectronCapabilities, retestFirefoxCapabilities, retestWebKitCapabilities } from '../browser/capabilities.ts'
import { notSupported } from '../driver/capabilities.ts'
import { playwrightCapabilities, playwrightElectronCapabilities } from '../driver/playwright/capabilities.ts'
import { nativeCapabilities } from '../native/capabilities.ts'
import { errorMessage } from '../protocol/failures.ts'
import { ruleRefusal } from '../protocol/rules.ts'

// Lane D9, the runner's side of raw Playwright access (SURFACE part 2, decision 3; probe A5; D31, D32). A test asks for it
// with `{ raw: true }`. Before anything starts, the runner refuses such a test where raw access cannot keep its
// conditions: in a strict run, on a driver that does not declare `raw` (Retest's own drivers, an
// Electron app, a native app), with the one error, and on a target that gives its pages a secret. A test it lets run gets a browser launched for it alone, which the test's process joins
// through `page.raw()`, and which ends with the test. The test is typed no secret, and its result says raw access was
// used once the browser was shared.

/** What the test's process is told to join: where the browser listens, and which of Playwright's engines it is. */
export type SharedBrowser = { readonly endpoint: string; readonly engine: RawEngine }

/**
 * A browser launched for one test with raw access alone, which can share itself with that test's process. Only the
 * Playwright driver's browsers can, and only those launched to be shared; `shareRaw` is absent on every other.
 */
export type ShareableBrowser = OwnedBrowser & { readonly shareRaw: (timeoutMs: number) => Promise<SharedBrowser> }

/**
 * Whether a browser was launched for one test with raw access alone, and so can be shared with it.
 *
 * @example isShareable(browser) // true for a browser BrowserPool.ensureOwn launched
 */
export function isShareable(browser: OwnedBrowser): browser is ShareableBrowser {
  return 'shareRaw' in browser && typeof browser.shareRaw === 'function'
}

/** What decides whether a test with raw access may start. */
export type RawStart = {
  /** The test asked for raw access. */
  readonly raw: boolean
  /** The run is strict, and counts only clean proof, which a test with raw access never is. */
  readonly strict: boolean
  /** The run's web targets run on the Playwright driver, the only one that can share a browser. */
  readonly playwrightDriver: boolean
  readonly targets: Variant
  readonly apps: ReadonlyMap<string, LoadedApp>
}

/**
 * Why a test that asked for raw access does not start, or undefined when it may, or did not ask. Said before any
 * browser starts for it: in a strict run, since such a test is never a clean pass; with the one error,
 * on a target whose driver does not declare `raw`; and on a target whose pages get HTTP credentials from a secret, since
 * the test is typed no secret.
 *
 * @example rawRefusal({ raw: true, strict: true, playwrightDriver: true, targets, apps })?.class // 'unsupported'
 */
export function rawRefusal(start: RawStart): Failure | undefined {
  if (!start.raw) return undefined
  if (start.strict) {
    const message = 'Not run: this test asks for raw Playwright access, and this run is strict, so it refuses the test before it starts. A test with raw access is never a clean pass. Run it without --strict, or take { raw: true } out of the test.'
    return { class: 'unsupported', message, details: { capability: 'raw' } }
  }
  for (const [app, name] of Object.entries(start.targets)) {
    const target = start.apps.get(app)?.targets.get(name)
    if (target === undefined) continue
    const refused = targetRefusal(app, target, start.playwrightDriver)
    if (refused !== undefined) return refused
  }
  return undefined
}

/**
 * What the driver that would run a target declares, before anything starts: the Playwright driver's on its engine when
 * RETEST_DRIVER chose it, else Retest's own, an Electron app's on either, and a native app's.
 *
 * @example targetDeclaration({ name: 'web', browser: 'firefox', headless: true }, true).who // 'The Playwright driver on Firefox'
 */
export function targetDeclaration(target: LoadedTarget, playwrightDriver: boolean): DriverDeclaration {
  if ('platform' in target) return nativeCapabilities(target.platform, target.driver === 'agent-device')
  if (target.browser === 'electron') return playwrightDriver ? playwrightElectronCapabilities : retestElectronCapabilities
  const engine = target.browser === 'firefox' || target.browser === 'webkit' ? target.browser : 'chromium'
  if (playwrightDriver) return playwrightCapabilities(engine)
  return engine === 'firefox' ? retestFirefoxCapabilities : engine === 'webkit' ? retestWebKitCapabilities : retestChromiumCapabilities
}

/**
 * The refusal of raw access on a run whose browsers Retest's own drivers start, which cannot share a browser.
 *
 * @example rawNeedsPlaywright().message // 'Not run: raw Playwright access needs the Playwright driver, …'
 */
export function rawNeedsPlaywright(): Failure {
  const message = "Not run: raw Playwright access needs the Playwright driver, and this run starts its browsers on Retest's own drivers. Set RETEST_DRIVER=playwright, or take { raw: true } out of the test."
  return { class: 'unsupported', message, details: { capability: 'raw' } }
}

// Only the Playwright driver declares raw access, on a browser's engine; Retest's own drivers, an Electron app and a
// native app refuse it with the one error. HTTP credentials are a secret the test's process could reach through the
// context it joins.
function targetRefusal(app: string, target: LoadedTarget, playwrightDriver: boolean): Failure | undefined {
  const declaration = targetDeclaration(target, playwrightDriver)
  if (!declaration.capabilities.has('raw')) {
    const instead = declaration.driver === 'retest' && declaration.drives !== 'electron' ? 'Set RETEST_DRIVER=playwright, or take { raw: true } out of the test.' : undefined
    return notSupported(declaration, { capability: 'raw', ...(instead === undefined ? {} : { instead }), details: { app, target: target.name } })
  }
  if ('platform' in target || target.browser === 'electron') return undefined
  if (target.context?.httpCredentials !== undefined) {
    const happened = `Not run: the target ${target.name} of the app ${app} gives its pages HTTP credentials from a secret, and a test with raw Playwright access is typed no secret.`
    return ruleRefusal('R1', { class: 'unsupported', happened, todo: 'Take { raw: true } out of the test, or use a target without httpCredentials.', details: { app, target: target.name } })
  }
  return undefined
}

/**
 * The browsers of one test with raw access, by app, each launched for it alone, and whether any was shared with the
 * test's process: a test whose browser was shared used raw access, and its result says so.
 */
export class AttemptRaw {
  readonly #browsers: ReadonlyMap<string, OwnedBrowser>
  readonly #redact: (text: string) => string
  #used = false

  constructor(browsers: ReadonlyMap<string, OwnedBrowser>, redact: (text: string) => string) {
    this.#browsers = browsers
    this.#redact = redact
  }

  /** Whether the test's process was given a browser to join. */
  get used(): boolean {
    return this.#used
  }

  /**
   * Shares the browser of `app` within `timeoutMs`, and says where the test's process joins it. From the moment it is
   * asked, the test counts as having used raw access, since its page may be reached from then on.
   */
  async share(app: string, timeoutMs: number): Promise<RawAnswer> {
    const browser = this.#browsers.get(app)
    if (browser === undefined || !isShareable(browser)) return { ok: false, failure: { class: 'unsupported', message: `The page of ${app} is not in a browser launched for this test alone, so Retest shared nothing.`, details: { capability: 'raw', app } } }
    this.#used = true
    try {
      const shared = await browser.shareRaw(timeoutMs)
      return { ok: true, endpoint: shared.endpoint, engine: shared.engine }
    } catch (error) {
      return { ok: false, failure: { class: 'setup_failed', message: `Retest could not share the browser of ${app} with the test's process: ${this.#redact(errorMessage(error))}` } }
    }
  }
}
