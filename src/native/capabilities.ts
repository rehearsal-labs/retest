import type { NativeKind } from '../browser/contract.ts'
import type { DriverDeclaration } from '../driver/capabilities.ts'
import { declareDriver } from '../driver/capabilities.ts'

// What the native drivers declare, as measured in their code on 30 November 2026: WebDriverAgent for iOS simulator
// apps, the mac2 runner for apps on this Mac, and agent-device for Android apps and, when a target asks for it, iOS
// simulator apps. A native session takes fills, clicks or taps, keys and scrolls; the rest of a web page's actions,
// navigation and records belong to the web drivers. The phone drivers keep their own waiting and matching this round,
// so R7, R8 and R9 are still enforced inside their own code (SURFACE.md part 5).

/** Retest's iOS simulator driver, on WebDriverAgent: taps, swipes, the software keyboard and the system's alerts. */
export const webDriverAgentCapabilities: DriverDeclaration = declareDriver({ driver: 'webdriveragent', drives: 'ios-simulator', who: "Retest's iOS simulator driver" }, [
  'tap', 'fill', 'press', 'scroll', 'swipe',
  'secretFill', 'secretFieldMask',
  'liveFrames',
  'install', 'launch', 'alerts', 'keyboard',
])

/** Retest's macOS app driver, on the mac2 runner: clicks and alerts, no touch screen, no software keyboard, no install. */
export const mac2Capabilities: DriverDeclaration = declareDriver({ driver: 'mac2', drives: 'macos', who: "Retest's macOS app driver" }, [
  'click', 'fill', 'press', 'scroll',
  'secretFill', 'secretFieldMask',
  'liveFrames',
  'launch', 'alerts',
])

// agent-device takes taps, text, Enter and single characters, and one scroll of the screen at a time. A swipe, the
// software keyboard, the system's alerts and a recording through it are not built yet.
const agentDeviceOnAndroid: DriverDeclaration = declareDriver({ driver: 'agent-device', drives: 'android', who: 'agent-device on Android' }, [
  'tap', 'fill', 'press', 'scroll',
  'install', 'launch',
])

// On iOS agent-device also types a secret: it goes through the process's standard input, never an argument, which on
// Android adb would make it.
const agentDeviceOnIos: DriverDeclaration = declareDriver({ driver: 'agent-device', drives: 'ios-simulator', who: 'agent-device on an iOS simulator' }, [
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
