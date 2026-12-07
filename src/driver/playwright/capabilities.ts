import type { WebEngine } from '../contract.ts'
import type { Capability, CapabilityAdvice, DriverDeclaration } from '../capabilities.ts'
import { clickModifiersCapability, declareDriver, everyKeyCapability, inputDelayCapability, mouseButtonCapability, selectOptionFormsCapability, setCheckedCapability } from '../capabilities.ts'

// What the Playwright driver declares, as measured in its code (SURFACE.md part 5, "The drivers after step 2"). A
// capability is declared only where a command of Retest's reaches it today and the driver answers it on that engine:
// the actions Retest's test API has no command for yet (a double click, a click at a point, holding keys, typing key by
// key) wait for the lane that adds the command, and so do a PDF and a picture of the whole page. Lane D6 adds
// moving the focus, a navigation's load states and Referer, and the reads of an element. Where an engine lacks a capability Playwright offers on the others, the engine's declaration leaves it out, so
// the runner refuses it by name before the driver is asked: Playwright takes `isMobile` on Firefox and does nothing with
// it; and Playwright's WebKit on macOS puts a page's proxy in place only after the page's first requests have gone
// (D85). A tap is on every engine: the driver taps where Retest opened the context with a touch screen, whatever the
// page reports of its touch points, which Playwright's Firefox and WebKit report as none (lane B2, round 3).

const engineNames: Readonly<Record<WebEngine, string>> = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' }

// What the driver does on every engine.
const everyEngine: readonly Capability[] = [
  'click', 'hover', 'fill', 'press', 'selectOption', 'check', 'scroll', 'dragTo', 'setInputFiles', 'focus',
  // Phase D (lane D3): two fast clicks, a click at a point, another button, held modifiers, a delay, and every key.
  'doubleClick', 'clickAt', mouseButtonCapability, clickModifiersCapability, inputDelayCapability, everyKeyCapability, 'holdKeys', 'typeKeys', selectOptionFormsCapability, setCheckedCapability,
  'navigate', 'address', 'title', 'loadStates', 'referer',
  'locatorForms',
  'dialogs', 'filePicker', 'downloads', 'windows', 'popupBlocker', 'frames', 'shadowRoots',
  'routes', 'consoleRecords', 'networkRecords', 'requests', 'mouse', 'clock',
  'emulation', 'touch', 'savedState',
  'secretFill', 'secretFieldMask', 'keyGuard',
  'elementPicture', 'maskedPicture', 'stillPicture', 'cssScalePicture', 'liveFrames', 'layout', 'elementIdentity', 'elementReads',
]

// Each engine and system's declaration, made once.
const declared = new Map<string, DriverDeclaration>()

// Why an engine lacks what Playwright offers on the others, and what to do instead.
const advice: Readonly<Partial<Record<Capability, CapabilityAdvice>>> = {
  mobileLayout: { cannot: 'lay a page out as a phone does, which Playwright does not support on Firefox', instead: 'Give this Firefox target a screen with isMobile false, or run it on Chromium or WebKit.' },
  proxy: {
    cannot: "send a page through a proxy on macOS, where WebKit puts a page's proxy in place only after the page's first requests have gone",
    instead: 'Run this target on Chromium or Firefox, or on WebKit on Linux or Windows, or leave out its proxy.',
  },
}

/**
 * What the Playwright driver declares for pages of `engine`, on the system `platform` runs: everything it does on every
 * engine, a tap among it, a phone's layout on Chromium and WebKit, a proxy wherever the engine puts it in place
 * before a page's first request, and raw access (lane D9), which probe A5 measured on all three engines and systems:
 * a test that asks for it gets a browser of its own, which the driver shares with the test's process.
 *
 * @example playwrightCapabilities('firefox').capabilities.has('mobileLayout') // false
 */
export function playwrightCapabilities(engine: WebEngine, platform: NodeJS.Platform = process.platform): DriverDeclaration {
  const key = `${engine} ${platform}`
  const known = declared.get(key)
  if (known !== undefined) return known
  const mobileLayout: readonly Capability[] = engine === 'firefox' ? [] : ['mobileLayout']
  const tap: readonly Capability[] = ['tap']
  const proxy: readonly Capability[] = engine === 'webkit' && platform === 'darwin' ? [] : ['proxy']
  const declaration = declareDriver({ driver: 'playwright', drives: engine, who: `The Playwright driver on ${engineNames[engine]}`, advice }, [...everyEngine, ...tap, ...mobileLayout, ...proxy, 'raw'])
  declared.set(key, declaration)
  return declaration
}

/**
 * What the Playwright driver declares for the windows of an Electron app: what it does on Chromium, but an emulated
 * screen, a touch screen and its taps, a proxy and a popup blocker, since the app shows its own windows, sends its
 * requests its own way and opens a window by itself as a matter of course (DECISIONS.md D104); a saved sign-in state,
 * since the app keeps its own storage and saving one stays out of 0.6.0 (C-096); raw access, since Playwright has no
 * way to share an Electron app (probe A5, question 6); and the mouse, the clock and API requests, untested in an app.
 */
export const playwrightElectronCapabilities: DriverDeclaration = declareDriver(
  {
    driver: 'playwright',
    drives: 'electron',
    who: 'The Playwright driver on an Electron app',
    advice: {
      raw: { cannot: "share the app with the test's process, which Playwright has no way to do", instead: 'Take { raw: true } out of the test.' },
      savedState: { cannot: 'save or restore a sign-in state in an app that keeps its own storage', instead: "Set userDataDir to keep the app's data from one launch to the next." },
    },
  },
  everyEngine.filter((capability) => !['emulation', 'touch', 'popupBlocker', 'savedState', 'requests', 'mouse', 'clock'].includes(capability)),
)
