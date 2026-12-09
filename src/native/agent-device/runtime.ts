import type { AppBuild, DispatchedRequest, InputDispatch, NativeRuntimeIdentity } from '../../driver/contract.ts'
import type { LoadedAgentDeviceTarget } from '../../config/loaded.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { AndroidDevice, AppBundle, NativeExecutionIdentity, PackageExecutor } from '../identity.ts'
import type { NativeTools } from '../processes.ts'
import type { NativeSessionOptions, ProcessReading } from '../session.ts'
import type { RequestBounds } from '../webdriver-client.ts'
import type { AgentDeviceTarget, ScreenCapture } from './interaction.ts'
import type { AgentDeviceAnswer, AgentDeviceHost, AgentDevicePort, AgentDeviceStarter } from './package.ts'
import type { ChildProcess } from 'node:child_process'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { describeAndroidDevice } from '../../config/native-targets.ts'
import { Deadline } from '../../protocol/deadline.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { maxTimeout } from '../../protocol/timeouts.ts'
import { sha256Hex } from '../../shared/sha256.ts'
import { endHolder, holdKernelLock } from '../desktop-lock.ts'
import { nativePins } from '../executors.ts'
import { readAppBundle, runtimeIdentity } from '../identity.ts'
import { worst } from '../input.ts'
import type { KeptSimulator } from '../ios-simulator.ts'
import { bootSimulator, cleanSimulator, createSimulator, deleteSimulator, installOnSimulator, resolveSimulatorTarget, shutdownSimulator, simulatorAppProcesses, simulatorScreenshot, sweepOrphanedSimulators, takeKeptSimulator } from '../ios-simulator.ts'
import { childEnvironment, describeCommand, listProcesses, offExit, onExit, runCommand } from '../processes.ts'
import { NativeError } from '../session.ts'
import { makeOwnedFolder, sweepOwnedFolders } from '../temporary-folders.ts'
import { AgentDeviceInteraction } from './interaction.ts'
import { agentDeviceVersion, loadAgentDevice } from './package.ts'

// The runtime of a target agent-device drives. Retest owns the device's lifecycle where it can: for an iOS target it
// takes the simulator it keeps for the target's device type and runtime, installs the app with simctl and, at the end,
// cleans it and leaves it on. A `fresh` target's simulator is created for it, then shut down and deleted at the end, and
// Retest checks that no process of it is left. An Android emulator or device is not Retest's: agent-device finds
// it by its name or serial, boots an emulator that is not running, which Retest then shuts down at the end, and installs
// the APK afresh. Either way agent-device's daemon runs inside this process, in a state folder of the runtime's own that
// is deleted at the end, with the environment Retest's tools get, so it never sees a secret's variable.
//
// An iOS runtime serves one test. An Android runtime can serve every test of its target in a run, one at a time: its
// daemon, its agent-device session and the emulator stay up between tests, and each test removes the app and installs
// the APK afresh within that session. A runtime that lost agent-device, or one of whose calls may still be running in
// the daemon, serves no further test.


type AgentDeviceTargetConfig = LoadedAgentDeviceTarget

/** What starting an agent-device runtime needs. `starter` is agent-device's, loaded from where Retest is installed, unless a test gives a stand-in. */
export type AgentDeviceRuntimeOptions = {
  readonly target: AgentDeviceTargetConfig
  readonly tools: NativeTools
  readonly timeoutMs: number
  readonly signal?: AbortSignal | undefined
  readonly redact: (text: string) => string
  readonly starter?: AgentDeviceStarter
  /** Reads a file's bytes, for the APK's checksum; Node's own unless a test gives a stand-in. */
  readonly readBytes?: (path: string) => Promise<Uint8Array>
}

type StartFailure = { readonly ok: false; readonly failure: Failure; readonly idle?: true; readonly cleaned?: true; readonly bootFailed?: true }

type Platform =
  | { readonly kind: 'ios'; readonly udid: string; readonly folder: string; readonly exitHook: () => void; readonly kept: KeptSimulator | undefined }
  | { readonly kind: 'android'; readonly serial: string; readonly folder: string; readonly bootedHere: boolean; readonly lock: ChildProcess }

/** The runtime of one agent-device target: its device, agent-device's daemon in this process, and the app it runs. */
export class AgentDeviceRuntime {
  /** agent-device's runtime has no port of Retest's. */
  readonly port = 0
  readonly #options: AgentDeviceRuntimeOptions
  readonly #host: AgentDeviceHost
  readonly #platform: Platform
  readonly #session: string
  readonly #listeners = new Set<(reason: string) => void>()
  #bundle: AppBundle
  #execution: NativeExecutionIdentity
  #lost: string | undefined
  #closing: Promise<void> | undefined
  #screens = 0
  // Whether the app is known not to run: its install just ended any copy, and nothing has opened it since.
  #stopped = false
  // Whether this runtime opened the app since its last install, so its close closes it.
  #opened = false
  #gone = false
  // Whether a call went unanswered, so it may still be running in the daemon when the next test starts.
  #unsettled = false
  // Every call of this runtime and its interactions goes through here, so the runtime knows what each left behind.
  readonly #port: AgentDevicePort = {
    call: async (method, options, bounds) => {
      if (method === 'apps.open') {
        this.#stopped = false
        this.#opened = true
      }
      const answer = await this.#host.port.call(method, options, bounds)
      if (answer.status === 'timeout' || answer.status === 'lost' || (answer.status === 'stopped' && answer.dispatched === 'unknown')) this.#unsettled = true
      return answer
    },
  }

  /**
   * Starts a runtime: loads agent-device and checks its version, then makes the device ready. A refusal before anything
   * was made says it is `idle`; a failed start whose device and folder were proved removed says it is `cleaned`.
   */
  static async start(options: AgentDeviceRuntimeOptions): Promise<{ readonly ok: true; readonly runtime: AgentDeviceRuntime } | StartFailure> {
    const deadline = new Deadline(Math.max(1, Math.min(maxTimeout, Math.floor(options.timeoutMs))))
    let starter = options.starter
    if (starter === undefined) {
      const loaded = await loadAgentDevice()
      if (!loaded.ok) return { ...loaded, idle: true }
      starter = loaded.start
    }
    return options.target.platform === 'android' ? startAndroid(options, options.target, starter, deadline) : startIos(options, options.target, starter, deadline)
  }

  /** @internal Made by `start` alone. */
  constructor(parts: { readonly options: AgentDeviceRuntimeOptions; readonly host: AgentDeviceHost; readonly platform: Platform; readonly session: string; readonly bundle: AppBundle; readonly execution: NativeExecutionIdentity }) {
    this.#options = parts.options
    this.#host = parts.host
    this.#platform = parts.platform
    this.#session = parts.session
    this.#bundle = parts.bundle
    this.#execution = parts.execution
  }

  get bundle(): AppBundle {
    return this.#bundle
  }

  get execution(): NativeExecutionIdentity {
    return this.#execution
  }

  get identity(): NativeRuntimeIdentity {
    return runtimeIdentity(this.#execution, [])
  }

  get connected(): boolean {
    return this.#lost === undefined && this.#closing === undefined
  }

  /**
   * Whether this runtime may serve its target's next test once the current one has ended: an Android runtime that
   * still has agent-device and no call that may still be running. An iOS runtime serves one test, on a simulator of its
   * own.
   */
  reusable(): boolean {
    return this.#platform.kind === 'android' && this.connected && !this.#unsettled
  }

  onDisconnect(listener: (reason: string) => void): () => void {
    if (this.#lost !== undefined) {
      const reason = this.#lost
      queueMicrotask(() => listener(reason))
      return () => undefined
    }
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** An agent-device runtime drives its app itself; it opens no executor session. */
  openSession(): Promise<{ readonly ok: false; readonly failure: Failure }> {
    return Promise.resolve({ ok: false, failure: { class: 'setup_failed', message: 'An agent-device runtime opens no executor session; its interaction session drives the app.' } })
  }

  /** Opens the interaction session the runner drives the app through. */
  openInteraction(options: NativeSessionOptions, _timeoutMs: number, _signal: AbortSignal): Promise<{ readonly ok: true; readonly value: AgentDeviceInteraction } | { readonly ok: false; readonly failure: Failure }> {
    if (!this.connected) return Promise.resolve({ ok: false, failure: { class: 'setup_failed', message: `The agent-device runtime is ${this.#lost === undefined ? 'closing' : `lost: ${this.#lost}`}.` } })
    const device: AgentDeviceTarget = this.#platform.kind === 'ios' ? { platform: 'ios', udid: this.#platform.udid } : { platform: 'android', serial: this.#platform.serial }
    const android = this.#platform.kind === 'android'
    const interaction = new AgentDeviceInteraction({
      port: this.#port,
      session: this.#session,
      sessionId: `${options.owner.attemptId}:${options.owner.app}`,
      platform: android ? 'android' : 'ios-simulator',
      device,
      bundleId: this.#bundle.bundleId,
      launch: options.launch,
      redact: options.redact,
      install: (build, bounds) => this.#install(build, bounds),
      processes: (bounds) => this.#processes(bounds),
      screen: this.#screen(),
      onLost: (reason) => this.#lose(reason),
      // An Android app the runtime has just installed is not running, so its launch need not stop it first.
      relaunch: () => !android || !this.#stopped,
      // The Android app stays open until the runtime's next test removes it, or the runtime closes.
      closeOnDispose: !android,
    })
    return Promise.resolve({ ok: true, value: interaction })
  }

  /** Whether its close found the Android device no longer running. */
  gone(): boolean {
    return this.#gone
  }

  /**
   * Ends everything the runtime started within `timeoutMs`: agent-device's session, shutting down a simulator or an
   * emulator it booted, its daemon, and on iOS a simulator made for this runtime, which is deleted, then checks that no
   * process of that simulator is left. A kept simulator is cleaned and stays on. Rejects with a `NativeError` naming what
   * is left; the lease then stays held. A second call waits for the first.
   */
  close(timeoutMs: number): Promise<void> {
    this.#closing ??= this.#close(timeoutMs)
    return this.#closing
  }

  async #close(timeoutMs: number): Promise<void> {
    const deadline = new Deadline(Math.max(1, Math.min(maxTimeout, Math.floor(timeoutMs))))
    const problems: string[] = []
    const shutdown = this.#platform.kind === 'ios' && this.#platform.kept === undefined
    const selection = this.#platform.kind === 'ios' ? { platform: 'ios', udid: this.#platform.udid } : { platform: 'android', serial: this.#platform.serial }
    // The last test's Android app is still open: its interaction left it for a next test. A runtime agent-device lost
    // cannot close it.
    if (this.#platform.kind === 'android' && this.#opened && this.#lost === undefined) {
      const ended = await this.#host.port.call('apps.close', { session: this.#session, ...selection, app: this.#bundle.bundleId }, { timeoutMs: Math.min(deadline.commandTimeoutMs, 60_000) })
      if (ended.status !== 'answered' && !(ended.status === 'refused' || (ended.status === 'failed' && ended.code === 'SESSION_NOT_FOUND'))) problems.push(this.#options.redact(`agent-device did not close the app: ${describeAnswer(ended)}`))
    }
    const closed = await this.#host.port.call('sessions.close', { session: this.#session, ...selection, ...(shutdown ? { shutdown: true } : {}) }, { timeoutMs: Math.min(deadline.commandTimeoutMs, 60_000) })
    // A session never opened, as when no test launched the app, is one agent-device does not know.
    if (closed.status !== 'answered' && !(closed.status === 'refused' || (closed.status === 'failed' && closed.code === 'SESSION_NOT_FOUND'))) problems.push(this.#options.redact(`agent-device did not close its session: ${describeAnswer(closed)}`))
    // Closing the session leaves an Android emulator running, so one this runtime booted is shut down by its serial.
    if (this.#platform.kind === 'android' && this.#platform.bootedHere) {
      const down = await this.#host.port.call('devices.shutdown', { platform: 'android', serial: this.#platform.serial }, { timeoutMs: Math.min(deadline.commandTimeoutMs, 60_000) })
      if (down.status !== 'answered') problems.push(this.#options.redact(`agent-device did not shut down the emulator it booted: ${describeAnswer(down)}`))
    }
    // A device agent-device no longer lists as running holds nothing to close, so what failed on it keeps no lease.
    if (this.#platform.kind === 'android' && problems.length > 0) {
      const listed = await this.#host.port.call('devices.list', { platform: 'android' }, { timeoutMs: Math.min(deadline.commandTimeoutMs, 30_000) })
      const serial = this.#platform.serial
      this.#gone = listed.status === 'answered' && !(Array.isArray(listed.value) ? listed.value.flatMap(readAndroidDevice) : []).some((device) => device.booted && device.serial === serial)
      if (this.#gone) problems.length = 0
    }
    const host = await this.#host.close(deadline.commandTimeoutMs)
    if (!host.ok) problems.push(this.#options.redact(host.problem))
    else problems.push(...host.leftovers.map((line) => this.#options.redact(line)))
    const kept = this.#platform.kind === 'ios' ? this.#platform.kept : undefined
    if (this.#platform.kind === 'ios' && kept === undefined) problems.push(...(await this.#removeSimulator(this.#platform.udid, deadline)))
    // A kept simulator is cleaned before its lock is let go; one that does not close or clean stays locked until this process ends.
    if (kept !== undefined) {
      const cleaned = await cleanSimulator(this.#options.tools, kept.udid, this.#bundle.bundleId, { timeoutMs: Math.min(deadline.commandTimeoutMs, 60_000) })
      if (cleaned !== undefined) problems.push(this.#options.redact(cleaned.message))
    }
    await rm(this.#platform.folder, { recursive: true, force: true }).catch((error: unknown) => problems.push(`Retest could not remove agent-device's state folder ${this.#platform.folder}: ${errorMessage(error)}`))
    if (this.#platform.kind === 'ios') {
      offExit(this.#platform.exitHook)
      if (problems.length === 0) await kept?.release().catch((error: unknown) => problems.push(errorMessage(error)))
    }
    // A device this runtime could not close cleanly stays locked until this process ends.
    else if (problems.length === 0) await endHolder(this.#platform.lock).catch((error: unknown) => problems.push(errorMessage(error)))
    if (problems.length > 0) throw new NativeError({ class: 'cleanup_failed', message: problems.join(' ') })
  }

  // Shuts the simulator down and deletes it, then waits for every process that names it, such as agent-device's
  // xcodebuild, to end. One that outlasts the simulator by the wait is ended; any still left is named.
  async #removeSimulator(udid: string, deadline: Deadline): Promise<string[]> {
    const { tools } = this.#options
    const problems: string[] = []
    const down = await shutdownSimulator(tools, udid, { timeoutMs: Math.min(deadline.commandTimeoutMs, 60_000) })
    if (down !== undefined) problems.push(`Shutting the simulator ${udid} down failed: ${down.message}`)
    const deleted = await deleteSimulator(tools, udid, { timeoutMs: Math.min(deadline.commandTimeoutMs, 60_000) })
    if (deleted !== undefined) problems.push(`Deleting the simulator ${udid} failed: ${deleted.message}`)
    const left = await processesNaming(udid, tools, deadline, Math.min(deadline.remainingMs, 30_000))
    if (typeof left === 'string') return [...problems, left]
    for (const entry of left) {
      try { process.kill(entry.pid, 'SIGTERM') } catch { /* gone already */ }
    }
    if (left.length === 0) return problems
    const still = await processesNaming(udid, tools, deadline, Math.min(deadline.remainingMs, 5000))
    if (typeof still === 'string') return [...problems, still]
    return [...problems, ...still.map((entry) => `A process of the simulator ${udid} was still running after it was deleted: pid ${entry.pid}.`)]
  }

  async #install(build: AppBuild, bounds: RequestBounds): Promise<DispatchedRequest> {
    if (this.#platform.kind === 'ios') {
      const installed = await installOnSimulator(this.#options.tools, this.#platform.udid, build.appPath, bounds)
      if (installed.code === 0) return { result: { ok: true }, input: 'sent' }
      const input = installed.started ? 'sent' : 'not_sent'
      return { result: { ok: false, failure: { class: 'setup_failed', message: this.#options.redact(`Installing the app on the simulator failed: ${describeCommand('xcrun simctl install', installed)}`), details: { inputSent: input } } }, input }
    }
    const deadline = new Deadline(Math.max(1, Math.min(maxTimeout, Math.floor(bounds.timeoutMs))))
    const within = (): RequestBounds => ({ timeoutMs: deadline.commandTimeoutMs, signal: bounds.signal })
    const device = { platform: 'android', serial: this.#platform.serial }
    const failed = (message: string, input: InputDispatch): DispatchedRequest => ({ result: { ok: false, failure: { class: 'setup_failed', message: this.#options.redact(message), details: { inputSent: input } } }, input })
    // Until this install succeeds, the app may be running, as a failed one can leave it.
    this.#stopped = false
    // The APK is read for every test the runtime serves, so the identity names the build this test's install pushed.
    let sha256: string
    try {
      sha256 = sha256Hex(await (this.#options.readBytes ?? readApk)(build.appPath))
    } catch (error) {
      return failed(`Retest cannot read the APK at ${build.appPath}: ${errorMessage(error)}`, 'not_sent')
    }
    // Any copy of the app goes first, with its data, so the app starts with no data of an earlier test or run.
    // agent-device's uninstall reads the device's packages and removes the app only when it is there. Its reinstall runs
    // adb's uninstall whatever the device holds, and on Android 15 that fails for an app the device does not have. adb's
    // pm clear would be faster, but on Android 15 it keeps an account of the app's own type, files in its OBB folder and
    // the enabled state it gave its own components, which removing the app does not. Both calls name the session: once a
    // test has opened the app, agent-device's session holds the device and refuses a call without it.
    const removed = await this.#port.call('apps.uninstall', { ...device, session: this.#session, app: this.#bundle.bundleId }, within())
    if (removed.status !== 'answered') return failed(`agent-device did not remove the app before installing the APK: ${describeAnswer(removed)}`, inputOf(removed))
    // An uninstall that says the app was not there changed nothing on the device.
    const removal: InputDispatch = typeof removed.value === 'object' && removed.value !== null && Reflect.get(removed.value, 'wasInstalled') === false ? 'not_sent' : 'sent'
    const answer = await this.#port.call('apps.install', { ...device, session: this.#session, app: this.#bundle.bundleId, appPath: build.appPath }, within())
    if (answer.status !== 'answered') return failed(`agent-device did not install the APK: ${describeAnswer(answer)}`, worst(removal, inputOf(answer)))
    const installed = installedPackage(answer.value)
    if (installed !== this.#bundle.bundleId) return { result: { ok: false, failure: { class: 'setup_failed', message: this.#options.redact(`The APK installed ${installed === undefined ? 'a package agent-device did not name' : installed}, not ${this.#bundle.bundleId}, the package the target names, so Retest launches nothing.`) } }, input: 'sent' }
    this.#stopped = true
    this.#opened = false
    if (sha256 !== this.#bundle.sha256) {
      this.#bundle = { ...this.#bundle, sha256 }
      this.#execution = { ...this.#execution, app: { ...this.#execution.app, sha256 } }
    }
    return { result: { ok: true }, input: 'sent' }
  }

  async #processes(bounds: RequestBounds): Promise<ProcessReading> {
    if (this.#platform.kind === 'android') return { ok: false, problem: "Retest reads no Android process list yet, so it could not tell whether the app runs." }
    const read = await simulatorAppProcesses(this.#options.tools, this.#platform.udid, this.#bundle.bundleId, bounds)
    return read.ok ? { ok: true, running: read.running, pids: read.pids } : { ok: false, problem: this.#options.redact(read.problem) }
  }

  // On iOS the simulator's own display, read by simctl, as Retest's own driver reads it. On Android, agent-device's
  // screenshot, written to the runtime's state folder, read and removed.
  #screen(): ScreenCapture {
    return async (bounds) => {
      if (this.#platform.kind === 'ios') {
        const taken = await simulatorScreenshot(this.#options.tools, this.#platform.udid, this.#platform.folder, bounds)
        return taken.ok ? { ok: true, png: taken.image, source: 'simulator-display' } : { ok: false, failure: { class: 'not_actionable', message: `simctl took no screenshot: ${describeCommand('xcrun simctl io screenshot', taken.result)}` } }
      }
      const path = join(this.#platform.folder, `screen-${++this.#screens}.png`)
      const answer = await this.#host.port.call('capture.screenshot', { session: this.#session, platform: 'android', serial: this.#platform.serial, path }, bounds)
      if (answer.status !== 'answered') return { ok: false, failure: { class: 'not_actionable', message: `agent-device took no screenshot: ${describeAnswer(answer)}` } }
      try {
        return { ok: true, png: new Uint8Array(await readFile(path)), source: 'executor-screen' }
      } catch (error) {
        return { ok: false, failure: { class: 'not_actionable', message: `Retest could not read agent-device's screenshot: ${errorMessage(error)}` } }
      } finally {
        await rm(path, { force: true }).catch(() => undefined)
      }
    }
  }

  #lose(reason: string): void {
    if (this.#lost !== undefined || this.#closing !== undefined) return
    this.#lost = reason
    for (const listener of this.#listeners) listener(reason)
    this.#listeners.clear()
  }
}

/** What an agent-device executor record names: the package and the version Retest checked. */
const executor: PackageExecutor = { name: 'agent-device', version: agentDeviceVersion, package: 'agent-device' }

async function startIos(options: AgentDeviceRuntimeOptions, target: Extract<AgentDeviceTargetConfig, { readonly platform: 'ios-simulator' }>, starter: AgentDeviceStarter, deadline: Deadline): Promise<{ readonly ok: true; readonly runtime: AgentDeviceRuntime } | StartFailure> {
  const { tools } = options
  const bounds = (): RequestBounds => ({ timeoutMs: deadline.commandTimeoutMs, signal: options.signal })
  if (process.platform !== 'darwin') return idle('An iOS simulator app needs macOS with Xcode.')
  // Until the simulator is created, every step reads and holds nothing.
  const xcode = await readXcode(tools, options.signal)
  if (typeof xcode === 'string') return idle(xcode)
  const resolved = await resolveSimulatorTarget(target, nativePins, tools, bounds())
  if (!resolved.ok) return { ...resolved, idle: true }
  const bundle = await readAppBundle(target.appPath, 'ios-simulator', tools, options.signal)
  if (!bundle.ok) return { ...bundle, idle: true }
  const swept = await sweepOrphanedSimulators(tools, bounds())
  if (swept.problems.length > 0) return idle(swept.problems.join(' '))
  const folders = await sweepOwnedFolders(tools).catch((error: unknown) => ({ removed: [], kept: 0, problems: [`Retest could not look through the temporary folder for what earlier runs left: ${errorMessage(error)}`] }))
  if (folders.problems.length > 0) return idle(folders.problems.join(' '))
  let folder: string
  try {
    folder = await makeOwnedFolder('retest-agent-device-', tools)
  } catch (error) {
    return idle(`Retest could not make agent-device's state folder: ${errorMessage(error)}`)
  }
  const name = `retest-native-${process.pid}-${randomBytes(4).toString('hex')}`
  const created = target.fresh === true ? await createSimulator(tools, { name, deviceType: resolved.deviceType.identifier, runtime: resolved.runtime.identifier }, bounds()) : await takeKeptSimulator(tools, { ...resolved, bundleId: bundle.bundle.bundleId }, bounds())
  if (!created.ok) {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined)
    // An unanswered create may have made a device; its name lets a later start report it. A kept one is let go again.
    return 'started' in created && created.started ? { ok: false, failure: created.failure } : { ok: false, failure: created.failure, idle: true }
  }
  const kept = 'kept' in created ? created.kept : undefined
  const udid = 'kept' in created ? created.kept.udid : created.udid
  const exitHook = (): void => {
    if (kept !== undefined) return
    try {
      const env = childEnvironment(undefined, tools.hiddenVariables)
      spawnSync(tools.xcrun, ['simctl', 'shutdown', udid], { stdio: 'ignore', timeout: 30_000, env })
      spawnSync(tools.xcrun, ['simctl', 'delete', udid], { stdio: 'ignore', timeout: 30_000, env })
    } catch {
      // Throwing here would replace the exit code Retest chose.
    }
  }
  onExit(exitHook)
  const undo = async (failure: Failure, host?: AgentDeviceHost): Promise<StartFailure> => {
    const problems: string[] = []
    if (host !== undefined) {
      const closed = await host.close(60_000)
      if (!closed.ok) problems.push(closed.problem)
      else problems.push(...closed.leftovers)
    }
    const down = kept === undefined ? await shutdownSimulator(tools, udid, { timeoutMs: 60_000 }) : undefined
    if (down !== undefined) problems.push(down.message)
    const gone = kept === undefined ? await deleteSimulator(tools, udid, { timeoutMs: 60_000 }) : undefined
    if (gone !== undefined) problems.push(gone.message)
    if (problems.length === 0) await kept?.release().catch((error: unknown) => problems.push(errorMessage(error)))
    else await kept?.made().catch((error: unknown) => problems.push(errorMessage(error)))
    await rm(folder, { recursive: true, force: true }).catch((error: unknown) => problems.push(errorMessage(error)))
    offExit(exitHook)
    if (problems.length > 0) return { ok: false, failure: { ...failure, details: { ...failure.details, also: options.redact(problems.join(' ')) } } }
    return { ok: false, failure, cleaned: true }
  }
  const booted = kept === undefined ? await bootSimulator(tools, udid, bounds()) : undefined
  if (booted !== undefined) return undo(booted)
  let host: AgentDeviceHost
  try {
    host = await starter({ stateDir: folder, env: childEnvironment(undefined, tools.hiddenVariables), cwd: folder })
  } catch (error) {
    return undo({ class: 'setup_failed', message: options.redact(`agent-device's daemon did not start: ${errorMessage(error)}`) })
  }
  const execution: NativeExecutionIdentity = {
    platform: 'ios-simulator',
    app: { bundleId: bundle.bundle.bundleId, ...(bundle.bundle.version === undefined ? {} : { version: bundle.bundle.version }), ...(bundle.bundle.build === undefined ? {} : { build: bundle.bundle.build }), path: bundle.bundle.appPath, sha256: bundle.bundle.sha256 },
    os: { name: 'iOS', version: resolved.runtime.version, build: resolved.runtime.build },
    device: { name: kept?.name ?? name, type: resolved.deviceType.name, udid, ...(kept?.replaced === undefined ? {} : { replaced: kept.replaced }) },
    executor,
    xcode,
  }
  const session = `retest-${process.pid}-${randomBytes(4).toString('hex')}`
  await kept?.made()
  return { ok: true, runtime: new AgentDeviceRuntime({ options, host, platform: { kind: 'ios', udid, folder, exitHook, kept }, session, bundle: bundle.bundle, execution }) }
}

async function startAndroid(options: AgentDeviceRuntimeOptions, target: Extract<AgentDeviceTargetConfig, { readonly platform: 'android' }>, starter: AgentDeviceStarter, deadline: Deadline): Promise<{ readonly ok: true; readonly runtime: AgentDeviceRuntime } | StartFailure> {
  const { tools } = options
  const bounds = (): RequestBounds => ({ timeoutMs: deadline.commandTimeoutMs, signal: options.signal })
  let apk: Uint8Array
  try {
    apk = await (options.readBytes ?? readApk)(target.appPath)
  } catch (error) {
    return idle(`Retest cannot read the APK at ${target.appPath}: ${errorMessage(error)}`)
  }
  const folders = await sweepOwnedFolders(tools).catch((error: unknown) => ({ removed: [], kept: 0, problems: [`Retest could not look through the temporary folder for what earlier runs left: ${errorMessage(error)}`] }))
  if (folders.problems.length > 0) return idle(folders.problems.join(' '))
  let folder: string
  try {
    folder = await makeOwnedFolder('retest-agent-device-', tools)
  } catch (error) {
    return idle(`Retest could not make agent-device's state folder: ${errorMessage(error)}`)
  }
  let host: AgentDeviceHost
  try {
    host = await starter({ stateDir: folder, env: childEnvironment(undefined, tools.hiddenVariables), cwd: folder })
  } catch (error) {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined)
    return idle(options.redact(`agent-device's daemon did not start: ${errorMessage(error)}`))
  }
  const giveUp = async (failure: Failure, bootedSerial?: string): Promise<StartFailure> => {
    const problems: string[] = []
    if (bootedSerial !== undefined) {
      const down = await host.port.call('devices.shutdown', { platform: 'android', serial: bootedSerial }, { timeoutMs: 60_000 })
      if (down.status !== 'answered') problems.push(`agent-device did not shut down the emulator it booted: ${describeAnswer(down)}`)
    }
    const closed = await host.close(60_000)
    if (!closed.ok) problems.push(closed.problem)
    else problems.push(...closed.leftovers)
    await rm(folder, { recursive: true, force: true }).catch((error: unknown) => problems.push(errorMessage(error)))
    if (problems.length > 0) return { ok: false, failure: { ...failure, details: { ...failure.details, also: options.redact(problems.join(' ')) } } }
    return { ok: false, failure, ...(bootedSerial === undefined ? { idle: true as const } : { cleaned: true as const }) }
  }
  const wanted = describeAndroidDevice(target.device)
  const found = await findAndroidDevice(host, target.device, bounds())
  if (!found.ok) return giveUp({ class: 'setup_failed', message: options.redact(found.problem) })
  let device = found.device
  let bootedHere = false
  if (!device.booted) {
    if (device.kind !== 'emulator') return giveUp({ class: 'setup_failed', message: options.redact(`The Android device ${wanted} is not running. Retest boots only emulators, so start the device, or name an emulator.`) })
    // Headless, as a machine with no display cannot show the emulator's window and its boot never ends there.
    const boot = await host.port.call('devices.boot', { platform: 'android', headless: true, ...('serial' in target.device ? { serial: target.device.serial } : { device: target.device.name }) }, bounds())
    if (boot.status !== 'answered') {
      // An emulator whose boot was not answered in time may still be starting: one listed with a serial is shut down.
      const late = await findAndroidDevice(host, target.device, { timeoutMs: 15_000 })
      const lateSerial = late.ok && late.device.serial !== '' ? late.device.serial : undefined
      if (boot.status === 'stopped' || options.signal?.aborted === true) return giveUp({ class: 'interrupted', message: options.redact(`Booting the emulator ${wanted} was stopped.`) }, lateSerial)
      return { ...(await giveUp({ class: 'setup_failed', message: options.redact(`agent-device did not boot the emulator ${wanted}: ${describeAnswer(boot)} Start the emulator once by hand to read its own error.`) }, lateSerial)), bootFailed: true }
    }
    bootedHere = true
    const again = await findAndroidDevice(host, target.device, bounds())
    if (!again.ok || !again.device.booted) return giveUp({ class: 'setup_failed', message: options.redact(again.ok ? `The emulator ${wanted} did not finish starting after agent-device booted it. Start it once by hand to see why.` : again.problem) }, again.ok && again.device.serial !== '' ? again.device.serial : undefined)
    device = again.device
  }
  const lock = await holdDeviceLock(device.serial, tools)
  if (!lock.ok) return giveUp({ class: 'setup_failed', message: options.redact(lock.problem) }, bootedHere && device.serial !== '' ? device.serial : undefined)
  const android: AndroidDevice = { name: device.name, serial: device.serial, kind: device.kind, ...(device.model === undefined ? {} : { model: device.model }) }
  const bundle: AppBundle = { appPath: target.appPath, bundleId: target.package, name: target.package, executable: target.package, platforms: ['Android'], sha256: sha256Hex(apk) }
  const execution: NativeExecutionIdentity = {
    platform: 'android',
    app: { bundleId: target.package, path: target.appPath, sha256: bundle.sha256 },
    os: { name: 'Android', version: device.osVersion ?? 'unreported', build: 'unreported' },
    android,
    executor,
  }
  const session = `retest-${process.pid}-${randomBytes(4).toString('hex')}`
  return { ok: true, runtime: new AgentDeviceRuntime({ options, host, platform: { kind: 'android', serial: device.serial, folder, bootedHere, lock: lock.holder }, session, bundle, execution }) }
}

/**
 * Whether a run can use the Android device a target names, as doctor asks: agent-device lists it, and it runs, or it
 * is an emulator a run boots. Starts agent-device in a folder of its own and boots nothing.
 *
 * @example await readAndroidTarget(target.device, loaded.start, systemTools) // { ok: true, running: false }
 */
export async function readAndroidTarget(wanted: Extract<AgentDeviceTargetConfig, { readonly platform: 'android' }>['device'], start: AgentDeviceStarter, tools: NativeTools): Promise<{ readonly ok: true; readonly running: boolean } | { readonly ok: false; readonly problem: string }> {
  const folder = await makeOwnedFolder('retest-agent-device-', tools)
  try {
    const host = await start({ stateDir: folder, env: childEnvironment(undefined, tools.hiddenVariables), cwd: folder })
    const found = await findAndroidDevice(host, wanted, { timeoutMs: 30_000 }).finally(() => host.close(30_000))
    if (!found.ok) return found
    if (!found.device.booted && found.device.kind !== 'emulator') return { ok: false, problem: `The Android device ${describeAndroidDevice(wanted)} is not running. Retest boots only emulators, so start the device, or name an emulator.` }
    return { ok: true, running: found.device.booted }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

// One Retest process drives an Android device at a time, across every process on the machine: a kernel lock on its
// serial, which the system lets go when the holding process ends, and which its holder names by writing its pid.
async function holdDeviceLock(serial: string, tools: NativeTools): Promise<{ readonly ok: true; readonly holder: ChildProcess } | { readonly ok: false; readonly problem: string }> {
  const path = join('/tmp', `retest-android-${serial.replace(/[^\w.-]/g, '_')}.lock`)
  const held = await holdKernelLock({ path, tools, name: `lock on the Android device ${serial}` })
  if (held.ok) return writeFile(path, String(process.pid)).then(() => held, () => held)
  if (held.reason !== 'held') return { ok: false, problem: held.reason }
  const pid = await readFile(path, 'utf8').catch(() => '')
  return { ok: false, problem: `Another Retest process${/^\d+$/.test(pid) ? ` (pid ${pid})` : ''} drives the Android device ${serial}, so this test did not run. Run one at a time on a device, or give each run its own.` }
}

type ListedAndroid = { readonly name: string; readonly serial: string; readonly kind: 'emulator' | 'device'; readonly booted: boolean; readonly model?: string; readonly osVersion?: string }

/**
 * The Android emulator or device a target names, among those agent-device lists: by its adb serial, or by its name.
 * None, or several by one name, fails by name, listing what agent-device found.
 *
 * @example await findAndroidDevice(host, { serial: 'emulator-5554' }, { timeoutMs: 30_000 })
 */
async function findAndroidDevice(host: AgentDeviceHost, wanted: Extract<AgentDeviceTargetConfig, { readonly platform: 'android' }>['device'], bounds: RequestBounds): Promise<{ readonly ok: true; readonly device: ListedAndroid } | { readonly ok: false; readonly problem: string }> {
  const answer = await host.port.call('devices.list', { platform: 'android' }, bounds)
  if (answer.status !== 'answered') return { ok: false, problem: `agent-device did not list the Android devices: ${describeAnswer(answer)}` }
  const listed = Array.isArray(answer.value) ? answer.value.flatMap((entry) => readAndroidDevice(entry)) : []
  const matches = listed.filter((device) => ('serial' in wanted ? device.serial === wanted.serial : device.name === wanted.name))
  const [device, ...others] = matches
  const seen = listed.length === 0 ? 'it lists none' : `it lists ${listed.map((entry) => `${entry.name} (${entry.booted ? entry.serial : 'not running'})`).join(', ')}`
  if (device === undefined) return { ok: false, problem: `agent-device finds no Android emulator or device with the ${describeAndroidDevice(wanted)}: ${seen}.` }
  if (others.length > 0) return { ok: false, problem: `agent-device lists ${matches.length} Android devices with the ${describeAndroidDevice(wanted)}. Name the one to use by its serial.` }
  return { ok: true, device }
}

function readAndroidDevice(entry: unknown): ListedAndroid[] {
  if (typeof entry !== 'object' || entry === null || Reflect.get(entry, 'platform') !== 'android') return []
  const get = (key: string): unknown => Reflect.get(entry, key)
  const android: unknown = get('android')
  const identifiers: unknown = get('identifiers')
  const serialValue: unknown = (typeof android === 'object' && android !== null ? Reflect.get(android, 'serial') : undefined) ?? (typeof identifiers === 'object' && identifiers !== null ? Reflect.get(identifiers, 'serial') : undefined)
  const name = get('name')
  const kind = get('kind')
  const model = get('model')
  const osVersion = get('osVersion')
  if (typeof name !== 'string') return []
  return [{
    name,
    serial: typeof serialValue === 'string' ? serialValue : '',
    kind: kind === 'emulator' ? 'emulator' : 'device',
    booted: get('booted') === true,
    ...(typeof model === 'string' ? { model } : {}),
    ...(typeof osVersion === 'string' ? { osVersion } : {}),
  }]
}

// Whether a request that did not succeed reached the device: only agent-device's refusal, or a stop before it went,
// proves it did not.
function inputOf(answer: Exclude<AgentDeviceAnswer, { readonly status: 'answered' }>): InputDispatch {
  return answer.status === 'refused' || (answer.status === 'stopped' && answer.dispatched === 'no') ? 'not_sent' : 'unknown'
}

// An APK's bytes, as Node reads them.
function readApk(path: string): Promise<Uint8Array> {
  return readFile(path).then((bytes) => new Uint8Array(bytes))
}

// The package an install answer names: its package, or its app id.
function installedPackage(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const named: unknown = Reflect.get(value, 'package') ?? Reflect.get(value, 'appId')
  return typeof named === 'string' ? named : undefined
}

// The Xcode that agent-device builds its runner with, as `xcodebuild -version` names it, or why it cannot be read.
async function readXcode(tools: NativeTools, signal: AbortSignal | undefined): Promise<{ readonly version: string; readonly build: string } | string> {
  const result = await runCommand(tools.xcodebuild, ['-version'], { timeoutMs: 30_000, signal, hiddenVariables: tools.hiddenVariables })
  if (result.code !== 0) return `Xcode is needed for iOS simulator apps and ${describeCommand('xcodebuild -version', result)}. Install Xcode and select it with xcode-select.`
  const version = /^Xcode (\S+)/m.exec(result.stdout)?.[1]
  const build = /^Build version (\S+)/m.exec(result.stdout)?.[1]
  if (version === undefined || build === undefined) return 'Retest could not read which Xcode is installed from xcodebuild -version.'
  return { version, build }
}

// Every process whose command line names the simulator, once none is left or the wait ends: a simulator's id is
// unique, and Retest made this one, so a process that names it is one this runtime started through agent-device.
async function processesNaming(udid: string, tools: NativeTools, deadline: Deadline, waitMs: number): Promise<readonly { readonly pid: number }[] | string> {
  const until = performance.now() + waitMs
  for (;;) {
    let listed: Awaited<ReturnType<typeof listProcesses>>
    try {
      listed = await listProcesses(tools, Math.max(1, Math.min(10_000, deadline.commandTimeoutMs)))
    } catch (error) {
      return `Retest could not read whether a process of the simulator ${udid} is left: ${errorMessage(error)}`
    }
    const left = listed.filter((entry) => entry.pid !== process.pid && entry.command.includes(udid))
    if (left.length === 0 || performance.now() >= until || deadline.reached) return left
    await sleep(250)
  }
}

function describeAnswer(answer: Exclude<AgentDeviceAnswer, { readonly status: 'answered' }>): string {
  switch (answer.status) {
    case 'refused':
    case 'failed':
      return `${answer.code}${answer.reason === undefined ? '' : ` (${answer.reason})`}: ${answer.message}`
    case 'lost':
    case 'timeout':
      return answer.message
    case 'stopped':
      return 'the request was stopped'
  }
}

function idle(message: string): StartFailure {
  return { ok: false, failure: { class: 'setup_failed', message }, idle: true }
}
