import type { ResetPolicy } from '../driver/contract.ts'

// What clean state means for a native app, per platform, as Retest arranges it and as far as it reaches. A relaunch
// alone clears nothing: an app's defaults, files and keychain items outlive its process on both platforms.

/** One kind of state an app can leave behind, and what the policy does about it. */
export type StateItem = { readonly state: string; readonly how: string }

/**
 * A platform's reset policy: where one isolation boundary starts and ends, what Retest clears at that boundary, what
 * it leaves for the app's own reset to clear, what it does not isolate at all, and the contract's summary of it.
 */
export type NativeResetPolicy = {
  readonly platform: 'ios-simulator' | 'macos' | 'android'
  readonly boundary: string
  readonly cleared: readonly StateItem[]
  /** State Retest does not touch and the app may clear itself, when the test passes it the app's own reset switch. */
  readonly leftToTheApp: readonly StateItem[]
  readonly notIsolated: readonly StateItem[]
  readonly contract: ResetPolicy
}

/**
 * iOS simulator apps. Retest keeps a simulator for each device type and runtime and cleans it after each test, or for a
 * `fresh` target creates one for each test and deletes it after. Within one test, a relaunch keeps what the app wrote.
 */
export const iosSimulatorResetPolicy: NativeResetPolicy = {
  platform: 'ios-simulator',
  boundary: 'One test: Retest keeps a simulator for each device type and runtime, on between tests and runs, and cleans it after each test. With fresh: true it creates a simulator for each test and deletes it after.',
  cleared: [
    { state: "The app's container: its documents, caches and defaults", how: 'The app is removed after each test and installed again for the next, or its new simulator is deleted.' },
    { state: 'Keychain items', how: "Reset after each test, or the new simulator's keychain is empty." },
    { state: 'Privacy grants such as photos, contacts and location', how: 'Reset after each test, or the new simulator has granted nothing.' },
    { state: 'The pasteboard and status bar overrides', how: 'Reset after each test, or the new simulator has none.' },
  ],
  leftToTheApp: [{ state: 'Anything the app writes while it runs, across a terminate and relaunch within one test', how: 'A relaunch keeps it. A test that needs a clean app within one test passes the app its own reset switch.' }],
  notIsolated: [
    { state: "The app's backend: accounts, records and sessions on its servers", how: 'Outside the simulator. The host prepares it, for example through a reset route of its service.' },
    { state: 'The Mac: its network, its clock and the simulator runtime itself', how: 'Shared by every simulator on the Mac.' },
    { state: 'The WebDriverAgent build in the executor cache', how: 'Built once for the pinned set and installed into each simulator by xcodebuild.' },
    { state: "Photos, contacts and data of the simulator's own apps, its settings, its logs and other apps on it", how: 'A kept simulator keeps them across tests and runs. With fresh: true each test gets a new simulator.' },
    { state: "The simulator's pasteboard while a test runs", how: "Not checked. Simulator.app, while it is open, shares the Mac's pasteboard with a booted simulator. The reset after each test is checked." },
  ],
  contract: { appData: 'reset', keychain: 'reset' },
}

/**
 * iOS simulator apps driven through agent-device. The simulator is handled as with Retest's own driver. What differs is
 * the runner in it, agent-device's own XCTest runner.
 */
const agentDeviceIosResetPolicy: NativeResetPolicy = {
  ...iosSimulatorResetPolicy,
  notIsolated: [
    ...iosSimulatorResetPolicy.notIsolated.filter((item) => !item.state.includes('WebDriverAgent')),
    { state: "agent-device's XCTest runner and its test results", how: 'agent-device builds its runner once into the .agent-device folder of your home folder and keeps it there for every simulator it drives, with the result bundles XCTest writes while it runs.' },
  ],
}

/**
 * Android apps, driven through agent-device. Retest does not create the emulator or device: before each test it
 * removes the app and installs it afresh, and leaves the device as it found it otherwise. What removing the app clears
 * was checked on the Android 15 emulator.
 */
const androidResetPolicy: NativeResetPolicy = {
  platform: 'android',
  boundary: "One test: before each test Retest removes the app from the emulator or device and installs the APK afresh through agent-device. The tests of one target on one device share agent-device's daemon and session for the run. Retest boots an emulator only when it is not running, keeps it up until the run ends, and shuts down only an emulator it booted.",
  cleared: [
    { state: "The app's data, caches and preferences, and its own folders on shared storage, OBB included", how: 'Removing the app deletes them; the new install starts with none.' },
    { state: 'Keys the app kept in the Android keystore, and accounts of its own type', how: 'Removing the app deletes them.' },
    { state: 'Permissions granted while it ran, its notification channels and shortcuts, and the enabled state it gave its own components', how: 'Removing the app forgets them; the new install starts from its manifest.' },
  ],
  leftToTheApp: [{ state: 'Anything the app writes while it runs, within one test', how: 'A test launches the app once. The next test removes it.' }],
  notIsolated: [
    { state: "The app's backend: accounts, records and sessions on its servers", how: 'Outside the device. The host prepares it, for example through a reset route of its service.' },
    { state: "Other apps, other accounts, settings, and files outside the app's own folders on the emulator or device", how: "The device is not Retest's: Retest neither creates nor erases it." },
    { state: 'Permissions the app was granted', how: 'Removing the app forgets them, but a device policy can grant them again on install.' },
    { state: "agent-device's helper apps on the device", how: 'agent-device installs its snapshot and keyboard helpers and keeps them installed.' },
    { state: "agent-device's keyboard and its hold on the device", how: "While its session is open agent-device makes its own keyboard the device's input method, and the session holds the device for every test of the target. Both end with the run." },
  ],
  contract: { appData: 'reset', keychain: 'reset' },
}

/**
 * macOS apps. Retest launches a new process of the app at its path and terminates that process at the end, and never
 * touches a copy it did not start. macOS has no per-app reset, and Retest deletes none of an app's data: it cannot know
 * that an app at a path is a test-owned copy rather than the user's own.
 */
export const macosResetPolicy: NativeResetPolicy = {
  platform: 'macos',
  boundary: 'One launch: Retest starts a new process of the app at its path, refuses to start while a copy with the same bundle id runs, and terminates the process it started when the session ends.',
  cleared: [
    { state: 'The running process and its memory', how: 'Each launch is a new process; a running copy blocks the launch rather than being reused.' },
  ],
  leftToTheApp: [
    { state: "The app's defaults domain", how: "Kept across a relaunch. Only the app's own reset clears it, such as a launch argument the app reads; the session passes the launch arguments the test gives it." },
    { state: 'Files the app keeps in Application Support, its container or its caches', how: 'Kept across a relaunch. A test-owned app needs a launch argument that points it at a fresh folder or deletes its own files.' },
    { state: 'Keychain items the app wrote', how: 'Kept. A test-owned app deletes the keychain items it names itself.' },
  ],
  notIsolated: [
    { state: 'Windows macOS restores from an earlier run (Saved Application State)', how: 'Retest clears nothing on disk. An app can turn restoration off, or be launched with -ApplePersistenceIgnoreState YES.' },
    { state: 'Autosaved documents, recent documents and the Apple menu Recent Items', how: 'Kept by macOS for the user, across launches and across runs.' },
    { state: 'Privacy grants (TCC), Launch Services registration and the pasteboard', how: 'Shared with the user and every other app.' },
    { state: 'Other apps, their windows, focus, the pointer and the keyboard', how: 'One interactive desktop: native work on it is serialized behind one macOS runner.' },
    { state: "The app's backend: accounts, records and sessions on its servers", how: 'Outside the Mac app. The host prepares it, for example through a reset route of its service.' },
  ],
  contract: { appData: 'kept', keychain: 'kept' },
}

/**
 * The reset policy of a native platform, and of the driver that runs it when that is not Retest's own executor.
 *
 * @example resetPolicyFor('macos').contract // { appData: 'kept', keychain: 'kept' }
 */
export function resetPolicyFor(platform: 'ios-simulator' | 'macos' | 'android', driver?: 'agent-device'): NativeResetPolicy {
  if (platform === 'android') return androidResetPolicy
  if (platform === 'macos') return macosResetPolicy
  return driver === 'agent-device' ? agentDeviceIosResetPolicy : iosSimulatorResetPolicy
}
