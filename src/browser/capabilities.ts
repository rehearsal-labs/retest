import type { Capability, CapabilityAdvice, DriverDeclaration } from '../driver/capabilities.ts'
import { declareDriver } from '../driver/capabilities.ts'

// What Retest's own web drivers declare, as measured in their code on 30 November 2026. These drivers are deleted at
// the end of step 2; until then they declare what they do, so the runner refuses what they lack by name before it asks
// them, as it does for the Playwright driver. A capability is declared only where a command of Retest's reaches it
// today and the driver answers it.

// What Retest's Chromium driver does, on Chrome, Chromium and Edge.
const chromium: readonly Capability[] = [
  'click', 'tap', 'hover', 'fill', 'press', 'selectOption', 'check', 'scroll', 'dragTo', 'setInputFiles',
  'navigate', 'address', 'title',
  'dialogs', 'filePicker', 'downloads', 'windows', 'popupBlocker', 'frames', 'shadowRoots',
  'routes', 'proxy', 'consoleRecords', 'networkRecords',
  'emulation', 'touch', 'mobileLayout', 'savedState',
  'secretFill', 'keyGuard',
  'elementPicture', 'liveFrames', 'layout', 'elementIdentity',
]

// What Retest's Firefox and WebKit drivers do. Neither emulates a touch screen, so neither taps; neither hands a test its
// dialogs, answers requests with routes, sends a page through a proxy, drags, reaches inside a frame, measures the
// layout or takes a picture of one element; and neither blocks a window the page opens by itself, as Chrome does. A
// dialog still holds the page, so the action that opened it fails: each enforces R8's dialog part in its own code.
const firefoxAndWebKit: readonly Capability[] = [
  'click', 'hover', 'fill', 'press', 'selectOption', 'check', 'scroll', 'setInputFiles',
  'navigate', 'address', 'title',
  'filePicker', 'downloads', 'windows', 'shadowRoots',
  'consoleRecords', 'networkRecords',
  'emulation', 'savedState',
  'secretFill', 'keyGuard',
  'liveFrames', 'elementIdentity',
]

// What Retest's Chromium driver does in an Electron app's window: the app shows its own windows and keeps its own
// storage, so the window takes no emulated screen, proxy or saved state; Retest has not checked how an app's own
// requests meet a route, nor looked inside a frame of a window; and an app opens a window by itself as a matter of course.
const electron: readonly Capability[] = [
  'click', 'hover', 'fill', 'press', 'selectOption', 'check', 'scroll', 'dragTo', 'setInputFiles',
  'navigate', 'address', 'title',
  'dialogs', 'filePicker', 'downloads', 'windows', 'shadowRoots',
  'consoleRecords', 'networkRecords',
  'secretFill', 'keyGuard',
  'liveFrames', 'layout',
]

/** What Retest's own Chromium driver declares. */
export const retestChromiumCapabilities: DriverDeclaration = declareDriver({ driver: 'retest', drives: 'chromium', who: "Retest's own Chromium driver" }, chromium)

// What to do on Firefox and WebKit instead: Retest's own Chromium driver has each of these.
const onChromium: CapabilityAdvice = { instead: 'Run this test on Chromium, Chrome or Edge.' }
const firefoxAdvice: Readonly<Partial<Record<Capability, CapabilityAdvice>>> = {
  dialogs: onChromium, routes: onChromium, dragTo: onChromium, frames: onChromium, layout: onChromium, elementPicture: { instead: 'Compare the whole page instead.' },
  proxy: { cannot: "send one page's requests through a proxy: the Firefox release Retest drives ignores the proxy of a user context", instead: 'Leave out proxy for a Firefox target.' },
  touch: { instead: 'A Firefox target takes a viewport, and no device.' },
  mobileLayout: { instead: 'A Firefox target takes a viewport, and no device.' },
}
const webKitAdvice: Readonly<Partial<Record<Capability, CapabilityAdvice>>> = {
  dialogs: onChromium, routes: onChromium, dragTo: onChromium, frames: onChromium, layout: onChromium, elementPicture: { instead: 'Compare the whole page instead.' },
  proxy: { instead: 'Remove the proxy from this WebKit target.' },
  touch: { instead: 'Give this WebKit target a viewport, or a screen with isMobile and touch false.' },
  mobileLayout: { instead: 'Give this WebKit target a viewport, or a screen with isMobile and touch false.' },
}
const electronAdvice: Readonly<Partial<Record<Capability, CapabilityAdvice>>> = {
  emulation: { cannot: 'emulate a screen in an app that shows its own windows' },
  proxy: { cannot: 'send an app that sends its requests its own way through a proxy' },
  savedState: { cannot: 'save or restore a sign-in state in an app that keeps its own storage', instead: "Set userDataDir to keep the app's data from one launch to the next." },
}

/** What Retest's own Firefox driver declares. */
export const retestFirefoxCapabilities: DriverDeclaration = declareDriver({ driver: 'retest', drives: 'firefox', who: "Retest's own Firefox driver", advice: firefoxAdvice, enforcesInOwnCode: ['dialog'] }, firefoxAndWebKit)

/** What Retest's own WebKit driver declares. */
export const retestWebKitCapabilities: DriverDeclaration = declareDriver({ driver: 'retest', drives: 'webkit', who: "Retest's own WebKit driver", advice: webKitAdvice, enforcesInOwnCode: ['dialog'] }, firefoxAndWebKit)

/** What Retest's own Chromium driver declares in the windows of an Electron app. */
export const retestElectronCapabilities: DriverDeclaration = declareDriver({ driver: 'retest', drives: 'electron', who: "Retest's own driver of an Electron app", advice: electronAdvice }, electron)

/**
 * The declaration of Retest's own driver whose name a shared page script knows it by: `Firefox`, `WebKit`, or none for
 * Chromium, as `rolesStopAtShadowRoots` names the engine whose command is running.
 *
 * @example retestCapabilitiesNamed('WebKit') === retestWebKitCapabilities // true
 */
export function retestCapabilitiesNamed(engine: string | undefined): DriverDeclaration {
  if (engine === 'Firefox') return retestFirefoxCapabilities
  if (engine === 'WebKit') return retestWebKitCapabilities
  return retestChromiumCapabilities
}
