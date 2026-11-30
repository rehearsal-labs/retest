import type { NativeKind } from '../browser/contract.ts'
import type { Capability, CapabilityAdvice, DriverDeclaration } from '../driver/capabilities.ts'
import { declareDriver } from '../driver/capabilities.ts'

// What the native drivers declare, as measured in their code on 30 November 2026: WebDriverAgent for iOS simulator
// apps, the mac2 runner for apps on this Mac, and agent-device for Android apps and, when a target asks for it, iOS
// simulator apps. A native session takes fills, clicks or taps, keys and scrolls; the rest of a web page's actions,
// navigation and records belong to the web drivers. The phone drivers keep their own waiting and matching this round,
// so R7, R8 and R9 are still enforced inside their own code (SURFACE.md part 5), but for R8's dialog part, which stands
// on `alerts`: agent-device has none, so its sessions name that part as not enforced.

// What a web page has and a native app does not, in a native driver's own words.
const notWeb: Readonly<Partial<Record<Capability, CapabilityAdvice>>> = {
  navigate: { cannot: 'open an address, since a native app has none', instead: 'Use a web target for a web page.' },
  address: { cannot: "read a page's address, since a native app has none" },
  title: { cannot: "read a page's title, since a native app has none" },
  dialogs: { cannot: 'hand a test a JavaScript dialog, since a native app shows none', instead: 'Answer its alerts with page.alert.' },
  windows: { cannot: 'hand a test a browser page, since a native app opens none' },
  frames: { cannot: 'reach inside a frame, since a native app has none', instead: 'frame() is for a web page.' },
  shadowRoots: { cannot: 'look inside a shadow root, since a native app has none' },
  routes: { cannot: "answer a native app's requests with routes", instead: "page.route() answers the requests of a web page. Point the app at a service that answers as the test needs." },
  setInputFiles: { cannot: "give files to a file input, since a native app has none" },
  filePicker: { cannot: 'catch a web file picker, since a native app has none' },
  downloads: { cannot: "save a web page's downloads, since a native app has none" },
  layout: { cannot: 'measure a page layout, since a native app has none', instead: 'Layout matchers measure a web page.' },
  elementPicture: { cannot: 'take a picture of one element', instead: 'Compare the whole screen instead.' },
  savedState: { cannot: 'save or restore browser storage, since a native app has none' },
  hover: { cannot: 'hover, which is a web capability' },
  selectOption: { cannot: "choose a web select's option, which is a web capability" },
  check: { cannot: 'tick a web check box, which is a web capability' },
  dragTo: { cannot: 'drag, which is a web capability' },
}

/** Retest's iOS simulator driver, on WebDriverAgent: taps, swipes, the software keyboard and the system's alerts. */
export const webDriverAgentCapabilities: DriverDeclaration = declareDriver({ driver: 'webdriveragent', drives: 'ios-simulator', who: "Retest's iOS simulator driver", advice: { ...notWeb, click: { instead: 'An iOS app takes taps. Use tap().' } } }, [
  'tap', 'fill', 'press', 'scroll', 'swipe',
  'secretFill', 'secretFieldMask',
  'liveFrames',
  'install', 'launch', 'alerts', 'keyboard',
])

// A macOS app has no touch screen and no software keyboard, and runs where it is.
const macAdvice: Readonly<Partial<Record<Capability, CapabilityAdvice>>> = {
  ...notWeb,
  tap: { cannot: 'tap, since a macOS app has no touch screen', instead: 'Use click().' },
  swipe: { cannot: 'swipe in a macOS app', instead: 'Use scroll().' },
  keyboard: { cannot: 'show or dismiss a software keyboard, which a macOS app does not have' },
  install: { cannot: 'install a macOS app', instead: 'Retest launches a macOS app where it is, at its path. Name the app by its path.' },
}

/** Retest's macOS app driver, on the mac2 runner: clicks and alerts, no touch screen, no software keyboard, no install. */
export const mac2Capabilities: DriverDeclaration = declareDriver({ driver: 'mac2', drives: 'macos', who: "Retest's macOS app driver", advice: macAdvice }, [
  'click', 'fill', 'press', 'scroll',
  'secretFill', 'secretFieldMask',
  'liveFrames',
  'launch', 'alerts',
])

// agent-device takes taps, text, Enter and single characters, and one scroll of the screen at a time. A swipe, the
// software keyboard, the system's alerts and a recording through it are not built yet.
function agentDeviceAdvice(system: 'Android' | 'iOS'): Readonly<Partial<Record<Capability, CapabilityAdvice>>> {
  return {
    ...notWeb,
    click: { instead: `${system} apps take taps. Use tap().` },
    swipe: { cannot: 'swipe yet', instead: 'Use scroll().' },
    keyboard: { cannot: 'show or dismiss the software keyboard yet' },
    alerts: { cannot: "answer the system's alerts yet" },
    liveFrames: { cannot: 'record the screen yet' },
    secretFill: {
      cannot: 'type a secret: it types Android text through adb, where the text is an argument of a process on this machine and on the device, and a secret never goes in a process argument',
      instead: 'Type the secret on iOS, or fill the field with text that is not a secret.',
    },
  }
}
const agentDeviceOnAndroid: DriverDeclaration = declareDriver({ driver: 'agent-device', drives: 'android', who: 'agent-device on Android', advice: agentDeviceAdvice('Android') }, [
  'tap', 'fill', 'press', 'scroll',
  'install', 'launch',
])

// On iOS agent-device also types a secret: it goes through the process's standard input, never an argument, which on
// Android adb would make it.
const agentDeviceOnIos: DriverDeclaration = declareDriver({ driver: 'agent-device', drives: 'ios-simulator', who: 'agent-device on an iOS simulator', advice: agentDeviceAdvice('iOS') }, [
  'tap', 'fill', 'press', 'scroll',
  'secretFill', 'secretFieldMask',
  'install', 'launch',
])

/**
 * What the driver of a native session declares: agent-device's for a session it drives, otherwise WebDriverAgent's on
 * an iOS simulator and the mac2 runner's on this Mac.
 *
 * @example nativeCapabilities('android', true).who // 'agent-device on Android'
 */
export function nativeCapabilities(platform: NativeKind, throughAgentDevice: boolean): DriverDeclaration {
  if (throughAgentDevice || platform === 'android') return platform === 'android' ? agentDeviceOnAndroid : agentDeviceOnIos
  return platform === 'macos' ? mac2Capabilities : webDriverAgentCapabilities
}
