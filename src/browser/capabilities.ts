import type { Capability, DriverDeclaration } from '../driver/capabilities.ts'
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
// layout or takes a picture of one element; and neither blocks a window the page opens by itself, as Chrome does.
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

/** What Retest's own Firefox driver declares. */
export const retestFirefoxCapabilities: DriverDeclaration = declareDriver({ driver: 'retest', drives: 'firefox', who: "Retest's own Firefox driver" }, firefoxAndWebKit)

/** What Retest's own WebKit driver declares. */
export const retestWebKitCapabilities: DriverDeclaration = declareDriver({ driver: 'retest', drives: 'webkit', who: "Retest's own WebKit driver" }, firefoxAndWebKit)

/** What Retest's own Chromium driver declares in the windows of an Electron app. */
export const retestElectronCapabilities: DriverDeclaration = declareDriver({ driver: 'retest', drives: 'electron', who: "Retest's own driver of an Electron app" }, electron)
