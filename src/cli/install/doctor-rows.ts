import type { BuildPin, BuildPlatform } from './builds.ts'
import type { LoadedAgentDeviceTarget, LoadedConfig, LoadedNativeTarget } from '../../config/loaded.ts'
import type { AgentDeviceLoader } from '../../native/agent-device/package.ts'
import type { ExecutorName } from '../../native/executors.ts'
import type { NativeTools } from '../../native/processes.ts'
import type { Check } from '../doctor/checks.ts'
import type { Environment } from '../terminal.ts'
import { lstat } from 'node:fs/promises'
import { errorMessage } from '../../protocol/failures.ts'
import { agentDeviceTarget } from '../../config/native-targets.ts'
import { readAndroidTarget } from '../../native/agent-device/runtime.ts'
import { agentDeviceVersion, loadAgentDevice } from '../../native/agent-device/package.ts'
import { checkXcode, nativePins } from '../../native/executors.ts'
import { buildPlatform, cacheFolders, cacheVariable, describePin, describePlatform, findPin, inspectBuild, pinnedBuilds } from './builds.ts'
import { screenRecordingAllowed, screenRecordingGrant, screenRecordingHolder } from '../../native/macos-app.ts'
import { systemTools } from '../../native/processes.ts'
import { retestCommand } from '../../reporters/commands.ts'

/**
 * What `checkNativeTarget` reads beyond the target: the pins and the platform, this machine's unless a test passes
 * others, how agent-device is loaded for a target that runs through it, and the tools Xcode is read with, the system's
 * unless a test passes fakes.
 */
export type NativeRowOptions = { readonly pins?: readonly BuildPin[]; readonly platform?: BuildPlatform | undefined; readonly loadAgentDevice?: AgentDeviceLoader; readonly tools?: NativeTools; readonly signal?: AbortSignal | undefined }

/**
 * The row `doctor` gives a native target: the installed Xcode, checked as a run checks it before it builds or starts an
 * executor; the executor its runtime drives, WebDriverAgent for an iOS simulator app and the macOS runner for a macOS
 * app, as built and recorded in Retest's cache, or that it is not built yet, or what in it no longer matches its record;
 * then that the app bundle is where `appPath` says. Nothing is built, started or downloaded; what the app holds, the
 * simulator and Automation Mode are left to a run.
 *
 * @example await checkNativeTarget({ app: 'phone', subject: "{ platform: 'ios-simulator', … }", target, env: process.env })
 */
export async function checkNativeTarget(request: { readonly app: string; readonly subject: string; readonly target: LoadedNativeTarget; readonly env: Environment }, options: NativeRowOptions = {}): Promise<Check> {
  const { app, subject } = request
  const check = { group: app, subject }
  const throughAgent = agentDeviceTarget(request.target)
  if (throughAgent !== undefined) return checkAgentDeviceTarget(check, throughAgent, options.loadAgentDevice)
  const target = request.target
  if (target.platform === 'android') return { ...check, ok: false, text: 'An Android target runs through agent-device alone.' }
  const engine: ExecutorName = target.platform === 'macos' ? 'mac2' : 'webdriveragent'
  const pins = options.pins ?? pinnedBuilds
  const folders = cacheFolders(request.env)
  if (folders === undefined) {
    const named = findPin(engine, 'mac-arm64', pins)
    return { ...check, ok: false, text: `${cacheVariable()} is not set to an absolute folder, so Retest has no cache to read the ${named === undefined ? engine : describePin(named)} build from.` }
  }
  const platform = 'platform' in options ? options.platform : buildPlatform()
  const pin = platform === undefined ? undefined : findPin(engine, platform, pins)
  if (pin === undefined) {
    const machine = platform === undefined ? `${process.platform} ${process.arch}` : describePlatform(platform)
    return { ...check, ok: false, text: `Retest builds the ${engine} executor only on macOS arm64, and this machine is ${machine}, so the target ${target.name} of the app ${app} cannot start.` }
  }
  const xcode = await checkXcode(options.tools ?? systemTools, nativePins.toolchain, engine, options.signal)
  if (!xcode.ok) return { ...check, ok: false, text: xcode.failure.message }
  const inspection = await inspectBuild(pin, folders, { toolchain: xcode.toolchain })
  const permissions = engine === 'mac2' ? '; a macOS runner built again needs its permissions granted again' : ''
  if (inspection.state === 'missing') return { ...check, ok: false, text: `${describePin(pin)} is not built in Retest's cache`, fix: `Run ${retestCommand} install ${engine} to build it from its pinned commit; otherwise the first run builds it.` }
  if (inspection.state !== 'installed') return { ...check, ok: false, text: `${describePin(pin)} in ${inspection.folder} does not match its record: ${inspection.problems.join(' ')}`, fix: `Remove ${inspection.folder} and run ${retestCommand} install ${engine} again${permissions}.` }
  // An app bundle is a folder; what is in it is read by a run, which installs and launches it.
  const bundled = await lstat(target.appPath).then((stats) => stats.isDirectory(), () => false)
  if (!bundled) return { ...check, ok: false, text: `No app at ${target.appPath}, the path appPath gives.`, fix: 'Build the app there, or change the path.' }
  return { ...check, ok: true, text: `${describePin(pin)} built in Retest's cache${inspection.sha256 === undefined ? '' : ` · products sha256 ${inspection.sha256.slice(0, 12)}`}, and the app is there; doctor starts neither`, detail: inspection.folder }
}

/**
 * The row `doctor` gives a target that runs through agent-device: whether the release Retest was checked with is
 * installed beside Retest, and whether the app is where `appPath` says. For an iOS target nothing of agent-device is
 * started. For an Android target its daemon starts to list the devices, and the row says whether the one named is there.
 *
 * @example await checkAgentDeviceTarget({ group: 'phone', subject }, target) // { ok: true, text: 'agent-device 0.21.36 is installed, and the app is there; doctor starts neither' }
 */
export async function checkAgentDeviceTarget(check: { readonly group: string; readonly subject: string }, target: LoadedAgentDeviceTarget, load?: AgentDeviceLoader): Promise<Check> {
  const loaded = await loadAgentDevice(load)
  if (!loaded.ok) return { ...check, ok: false, text: loaded.failure.message }
  const present = await lstat(target.appPath).then((stats) => (target.platform === 'android' ? stats.isFile() : stats.isDirectory()), () => false)
  if (!present) return { ...check, ok: false, text: `No ${target.platform === 'android' ? 'APK' : 'app'} at ${target.appPath}, the path appPath gives.`, fix: 'Build the app there, or change the path.' }
  if (target.platform !== 'android') return { ...check, ok: true, text: `agent-device ${agentDeviceVersion} is installed, and the app is there; doctor starts neither` }
  const device = await readAndroidTarget(target.device, loaded.start, systemTools).catch((error: unknown) => ({ ok: false as const, problem: `Retest could not ask agent-device for the Android devices: ${errorMessage(error)}` }))
  if (!device.ok) return { ...check, ok: false, text: device.problem, fix: 'Check that agent-device is installed and runs, then run doctor again.' }
  const name = 'serial' in target.device ? target.device.serial : target.device.name
  return { ...check, ok: true, text: `agent-device ${agentDeviceVersion} is installed, the APK is there, and agent-device lists ${name} as ${device.running ? 'running' : 'an emulator a run boots'}` }
}

/** What `checkScreenRecording` reads with: the tools, the system's unless a test passes fakes, and a stop. */
export type ScreenRecordingOptions = { readonly tools?: NativeTools; readonly signal?: AbortSignal | undefined }

/**
 * The `macos` row of `doctor` for a config with a macOS app target: whether macOS lets the terminal or agent that runs
 * Retest record the screen, which the capture of the app's window needs, read within ten seconds without a prompt or a
 * capture. An iOS simulator app and a browser need no such permission, so a config without a macOS app gets no row, nor
 * does a machine that is not a Mac, where the target's own row says it cannot start.
 *
 * @example await checkScreenRecording(config, { signal }) // [{ group: 'macos', subject: 'Screen Recording', ok: false, … }]
 */
export async function checkScreenRecording(config: LoadedConfig, options: ScreenRecordingOptions = {}): Promise<Check[]> {
  const macos = [...config.apps.values()].some((app) => [...app.targets.values()].some((target) => 'platform' in target && target.platform === 'macos'))
  if (!macos || process.platform !== 'darwin') return []
  const check = { group: 'macos', subject: 'Screen Recording' }
  const fix = `${screenRecordingGrant}.`
  const reading = await screenRecordingAllowed(options.tools ?? systemTools, { timeoutMs: 10_000, signal: options.signal })
  if (!reading.ok) return [{ ...check, ok: false, text: `Retest could not read whether ${screenRecordingHolder} may record the screen (${reading.problem}).`, fix }]
  if (!reading.allowed) return [{ ...check, ok: false, text: `Screen Recording is off for ${screenRecordingHolder}, so Retest cannot capture a macOS app's window.`, fix }]
  return [{ ...check, ok: true, text: `on for ${screenRecordingHolder}, which the capture of a macOS app's window needs` }]
}
