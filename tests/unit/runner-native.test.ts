import type { TestContext } from 'node:test'
import type { LoadedNativeTarget, LoadedSecret } from '../../src/config/loaded.ts'
import type { AppBuild, ResetPolicy } from '../../src/driver/contract.ts'
import type { AgentDeviceAnswer, AgentDeviceHost, AgentDeviceMethod, AgentDeviceStarter } from '../../src/native/agent-device/package.ts'
import type { SnapshotNode } from '../../src/native/agent-device/tree.ts'
import type { ExecutorBuild } from '../../src/native/executors.ts'
import type { AppBundle, NativeExecutionIdentity } from '../../src/native/identity.ts'
import type { LoggedNativeLaunch, LoggedNativeLaunchOptions, NativeLogSource } from '../../src/native/logs.ts'
import type { RecordedProcess } from '../../src/native/processes.ts'
import type { AppProcessReading, CaptureSource, DriverAnswer, LaunchSpec, NativeAppDriver, NativeLauncher, NativeSessionOptions } from '../../src/native/session.ts'
import type { ScopedSource } from '../../src/native/source-scope.ts'
import type { ExecutorAppState, ExecutorSession, RequestBounds } from '../../src/native/webdriver-client.ts'
import type { CommandResult, PageCommand } from '../../src/protocol/commands.ts'
import type { EventBody, RetestEvent } from '../../src/protocol/events.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { RecordIdentity } from '../../src/protocol/identity.ts'
import type { RunResult } from '../../src/protocol/result.ts'
import type { ResolvedSecret, RunOptions } from '../../src/runner/contract.ts'
import type { NativePoolRuntime, NativeRuntimeStarters, StartNative } from '../../src/runner/native-pool.ts'
import type { ResourceNeed } from '../../src/runner/resources.ts'
import type { PagesContext } from '../../src/runner/test-pages.ts'
import type { FakePage } from '../support/fake-browser.ts'
import type { FakeElement, FakeInteraction } from './native-interaction-fake.ts'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { setImmediate as nextTurn, setTimeout as pause } from 'node:timers/promises'
import { configFileName, loadConfig } from '../../src/config/load.ts'
import { validateConfig } from '../../src/config/validate.ts'
import { parseArtifact } from '../../src/diagnostics/artifact.ts'
import { AgentDeviceRuntime } from '../../src/native/agent-device/runtime.ts'
import { runtimeIdentity } from '../../src/native/identity.ts'
import { NativeAppSession, NativeError } from '../../src/native/session.ts'
import { ExecutorClient } from '../../src/native/webdriver-client.ts'
import { describeCommand } from '../../src/protocol/commands.ts'
import { Deadline } from '../../src/protocol/deadline.ts'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { formatSessionId } from '../../src/protocol/evidence.ts'
import { executionRecordSchema } from '../../src/protocol/execution.ts'
import { parse } from '../../src/protocol/schema.ts'
import { SharedLocks } from '../../src/runner/locks.ts'
import { BoundNativeInteractionSession, NativePageAdapter, NativePool, startBuilt } from '../../src/runner/native-pool.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { acquireResources, partFree, ResourceLease } from '../../src/runner/resources.ts'
import { RunSession } from '../../src/runner/run-session.ts'
import { RunningTest } from '../../src/runner/running-test.ts'
import { resolveSecrets, SecretFiller } from '../../src/runner/secrets.ts'
import { SessionBudget } from '../../src/runner/sessions.ts'
import { openPage } from '../../src/runner/test-pages.ts'
import { rebuildRecordedResult } from '../support/rebuild-recorded-result.ts'
import { RunStore } from '../../src/store/run-store.ts'
import { FakeBrowser, fakeLauncher } from '../support/fake-browser.ts'
import { unixOnly } from '../support/platform-skip.ts'
import { tempProject } from '../support/project.ts'
import { newRunFolder, quickTimeouts, readEvents } from '../support/run-harness.ts'
import { ScriptedProcess } from '../support/scripted-process.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { deskSignIn, FakeApp, openFake, phoneSignIn } from './native-interaction-fake.ts'
import { standInRun } from './runner-native-stand-in.ts'

const nativeApps = { skip: unixOnly('Windows refuses a native app at its setup, before anything starts for it') }

// ---------------------------------------------------------------------------
// Android agent-device runtime reuse and recovery
// ---------------------------------------------------------------------------

describe('android agent-device runtime reuse', () => {
  const androidHost = { skip: unixOnly('a Windows run refuses every native target before any runtime starts, and Windows has no ps') }
  const pkg = 'dev.retest.tasks'
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

  class TaskDevice {
    readonly calls: { readonly daemon: number; readonly method: AgentDeviceMethod; readonly options: Readonly<Record<string, unknown>> }[] = []
    daemons = 0
    closedDaemons = 0
    installed = false
    stored: string | undefined
    running: { title: string; saved: string } | undefined
    heldBy: string | undefined
    generation = 0
    readonly lose = new Map<AgentDeviceMethod, number>()

    get starter(): AgentDeviceStarter {
      return () => {
        const daemon = ++this.daemons
        const host: AgentDeviceHost = {
          port: { call: (method, options) => Promise.resolve(this.#answer(daemon, method, options)) },
          close: () => {
            this.closedDaemons += 1
            this.heldBy = undefined
            return Promise.resolve({ ok: true, leftovers: [] })
          },
        }
        return Promise.resolve(host)
      }
    }

    sent(method: AgentDeviceMethod): typeof this.calls {
      return this.calls.filter((call) => call.method === method)
    }

    #answer(daemon: number, method: AgentDeviceMethod, options: Readonly<Record<string, unknown>>): AgentDeviceAnswer {
      this.calls.push({ daemon, method, options })
      const answered = (value: unknown): AgentDeviceAnswer => ({ status: 'answered', value, durationMs: 1 })
      const lostAt = this.lose.get(method)
      if (lostAt !== undefined && this.sent(method).length === lostAt) return { status: 'lost', message: `agent-device's ${method} failed outside agent-device: its runtime is gone`, durationMs: 1 }
      const session = options['session']
      if (this.heldBy !== undefined && method.startsWith('apps.') && session !== this.heldBy) return { status: 'refused', code: 'DEVICE_IN_USE', message: `android device emulator-5554 is owned by session "${this.heldBy}".`, durationMs: 1 }
      switch (method) {
        case 'devices.list':
          return answered([{ platform: 'android', name: 'Pixel_9', kind: 'emulator', booted: true, model: 'Pixel 9', osVersion: '15', identifiers: { serial: 'emulator-5554' }, android: { serial: 'emulator-5554' } }])
        case 'apps.uninstall': {
          const was = this.installed
          this.installed = false
          this.stored = undefined
          this.running = undefined
          return answered({ platform: 'android', app: pkg, wasInstalled: was })
        }
        case 'apps.install':
          this.installed = true
          return answered({ app: pkg, platform: 'android', appId: pkg, package: pkg, identifiers: {} })
        case 'apps.open':
          if (!this.installed) return { status: 'failed', code: 'APP_NOT_INSTALLED', message: `No package found matching "${pkg}"`, durationMs: 1 }
          if (typeof session === 'string') this.heldBy = session
          if (options['relaunch'] === true || this.running === undefined) this.running = { title: '', saved: this.stored ?? 'Nothing saved' }
          return answered({ session, appBundleId: pkg })
        case 'apps.close':
        case 'sessions.close':
          if (session !== this.heldBy) return { status: 'failed', code: 'SESSION_NOT_FOUND', message: 'No active session', durationMs: 1 }
          this.heldBy = undefined
          this.running = undefined
          return answered({ session })
        case 'capture.snapshot':
          return answered({ nodes: this.#screen(), appBundleId: pkg, refsGeneration: ++this.generation, truncated: false })
        case 'interactions.fill':
          if (this.running === undefined || !String(options['ref']).startsWith('@e2')) return { status: 'refused', code: 'COMMAND_FAILED', reason: 'ref_not_found', message: 'no such ref', durationMs: 1 }
          this.running.title = String(options['text'])
          return answered({})
        case 'interactions.press':
          if (this.running === undefined || !String(options['ref']).startsWith('@e3')) return { status: 'refused', code: 'COMMAND_FAILED', reason: 'ref_not_found', message: 'no such ref', durationMs: 1 }
          this.stored = this.running.title
          this.running.saved = this.running.title
          return answered({})
        case 'capture.screenshot':
          return answered({ path: options['path'] })
        default:
          return answered({})
      }
    }

    #screen(): SnapshotNode[] {
      const shown = this.running ?? { title: '', saved: '' }
      const at = (y: number): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } => ({ x: 48, y, width: 984, height: 120 })
      return [
        { index: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 1080, height: 2400 }, visibleToUser: true, ref: 'e1' },
        { index: 1, parentIndex: 0, type: 'android.widget.EditText', value: shown.title, placeholder: 'Task title', hintShowing: shown.title === '', identifier: `${pkg}:id/task_title`, rect: at(200), enabled: true, visibleToUser: true, ref: 'e2' },
        { index: 2, parentIndex: 0, type: 'android.widget.Button', label: 'Save', identifier: `${pkg}:id/save_task`, rect: at(340), enabled: true, visibleToUser: true, ref: 'e3' },
        { index: 3, parentIndex: 0, type: 'android.widget.TextView', label: shown.saved, identifier: `${pkg}:id/saved_task`, rect: at(480), enabled: true, visibleToUser: true, ref: 'e4' },
      ]
    }
  }

  const tests = `import { expect, test } from '@rehearsal-labs/retest'

for (const n of [1, 2, 3]) {
  test(\`saves task \${n}\`, { apps: ['tasks'] }, async ({ tasks }) => {
    await expect(tasks.getByTestId('saved_task')).toHaveText('Nothing saved')
    await tasks.getByTestId('task_title').fill(\`Release checklist \${n}\`)
    await tasks.getByTestId('save_task').tap()
    await expect(tasks.getByTestId('saved_task')).toHaveText(\`Release checklist \${n}\`)
  })
}
`

  async function androidRun(t: TestContext, device: TaskDevice): Promise<{ readonly result: RunResult; readonly events: RetestEvent[] }> {
    const start: StartNative = async (target, context) => {
      if (target.platform !== 'android') return { ok: false, failure: { class: 'setup_failed', message: 'this run has Android targets only' }, idle: true }
      const started = await AgentDeviceRuntime.start({ target, tools: context.tools, timeoutMs: context.timeoutMs, signal: context.signal, redact: context.redact, starter: device.starter, readBytes: () => Promise.resolve(new Uint8Array(png)) })
      if (!started.ok) return { ok: false, failure: started.failure, ...(started.idle === true ? { idle: true as const } : {}), ...(started.cleaned === true ? { cleaned: true as const } : {}) }
      const { runtime } = started
      return { ok: true, value: { runtime, close: (timeoutMs) => runtime.close(timeoutMs) } }
    }
    const root = tempProject({
      [configFileName]: `import { defineConfig } from '@rehearsal-labs/retest'\nexport default defineConfig({ apps: { tasks: { platform: 'android', appPath: 'app-debug.apk', package: '${pkg}', serial: 'emulator-5554' } } })\n`,
      'tests/tasks.retest.ts': tests,
    })
    const loaded = await loadConfig(join(root, configFileName))
    assert.ok(loaded.ok, loaded.ok ? '' : loaded.failure.message)
    const secrets = resolveSecrets(loaded.config, {})
    assert.ok(secrets.ok)
    const folder = newRunFolder()
    const store = RunStore.create(folder)
    const options: RunOptions = {
      files: ['tests/tasks.retest.ts'],
      rootDir: root,
      apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets },
      timeouts: { ...quickTimeouts, setup: 5000, action: 3000, assertion: 1000, cleanup: 2000, test: 15_000 },
      outputDir: folder,
      headless: true,
      workers: 1,
      signal: new AbortController().signal,
      lastRunFile: false,
    }
    let result: RunResult
    try {
      result = await new RunSession({ options, reporters: [], launch: fakeLauncher().launch, store, native: { start } }).run()
    } finally {
      store.close()
    }
    t.diagnostic(`calls: ${device.calls.map((call) => `${call.daemon}:${call.method}`).join(' ')}`)
    return { result, events: readEvents(folder).events }
  }

  function statuses(events: readonly RetestEvent[]): string[] {
    return events.flatMap((event) => (event.type === 'test.finished' ? [event.status] : []))
  }

  test('one agent-device daemon serves every Android test of the run, and each test still starts with nothing an earlier one saved', androidHost, async (t) => {
    const device = new TaskDevice()
    device.installed = true
    device.stored = 'Saved by an earlier run'
    const { result, events } = await androidRun(t, device)
    assert.deepEqual(statuses(events), ['passed', 'passed', 'passed'], 'every test found nothing saved, then saved its own task')
    assert.deepEqual([result.status, result.exitCode], ['passed', 0])
    assert.equal(device.daemons, 1, "agent-device's daemon starts once for the run")
    assert.equal(device.sent('devices.list').length, 1, 'the emulator is looked up once')
    assert.equal(device.sent('apps.uninstall').length, 3, 'each test removes the app, with what the one before saved')
    assert.equal(device.sent('apps.install').length, 3, 'and installs the APK afresh')
    assert.deepEqual(device.sent('apps.open').map((call) => call.options['relaunch']), [undefined, undefined, undefined])
    assert.deepEqual([device.sent('apps.close').length, device.sent('sessions.close').length, device.closedDaemons], [1, 1, 1], 'the run closes the app, the session and the daemon once, at its end')
    assert.equal(device.heldBy, undefined, 'nothing holds the emulator once the run ends')
  })

  test('a test whose agent-device runtime was lost leaves it to no later test: the next test starts a new one, which the test after reuses', androidHost, async (t) => {
    const device = new TaskDevice()
    device.lose.set('capture.snapshot', 1)
    const { events } = await androidRun(t, device)
    assert.deepEqual(statuses(events), ['error', 'passed', 'passed'], 'the first test ends as an error; the two after it pass')
    assert.equal(device.daemons, 2, 'the lost runtime is replaced once, and its replacement serves the third test')
    assert.equal(device.closedDaemons, 2, 'the lost runtime is closed before its replacement starts, and the replacement at the run end')
    const second = device.calls.filter((call) => call.daemon === 2).map((call) => call.method)
    assert.equal(second[0], 'devices.list', 'the new runtime looks the emulator up afresh')
    assert.ok(device.calls.filter((call) => call.daemon === 1 && call.method === 'sessions.close').length === 1, 'the lost runtime still closes its session')
    assert.equal(device.heldBy, undefined)
  })
})

// ---------------------------------------------------------------------------
// Native diagnostics ordering and logged launches
// ---------------------------------------------------------------------------

describe('native diagnostics and logged launches', () => {
  const command = (app: FakeApp): string => `/fake/${app.appName}.app/${app.appName}`

  function identityOf(app: FakeApp): NativeExecutionIdentity {
    const platform = app.platform === 'macos' ? 'macos' : 'ios-simulator'
    return {
      platform,
      app: { bundleId: app.bundleId, version: '1.0', build: '1', path: `/fake/${app.appName}.app`, sha256: 'a'.repeat(64) },
      os: platform === 'macos' ? { name: 'macOS', version: '26.5', build: 'fake' } : { name: 'iOS', version: '26.5', build: 'fake' },
      ...(platform === 'macos' ? {} : { device: { name: 'retest-native-fake', type: 'iPhone 17', udid: '12345678-1234-1234-1234-123456789012' } }),
      executor: { name: platform === 'macos' ? 'appium-mac2-driver' : 'WebDriverAgent', version: '0', commit: '0'.repeat(40), commitVerified: false, productsSha256: 'b'.repeat(64), origin: 'adopted' },
      xcode: { version: '26.5', build: 'fake' },
    }
  }

  function bundleOf(app: FakeApp): AppBundle {
    return { appPath: `/fake/${app.appName}.app`, bundleId: app.bundleId, version: '1.0', build: '1', executable: app.appName, platforms: [app.platform === 'macos' ? 'MacOSX' : 'iPhoneSimulator'], sha256: 'a'.repeat(64) }
  }

  class StandInDriver implements NativeAppDriver {
    readonly platform: 'ios-simulator' | 'macos'
    readonly bundle: AppBundle
    readonly identity: NativeExecutionIdentity
    readonly resetPolicy: ResetPolicy = { appData: 'reset', keychain: 'reset' }
    readonly runtimeProcessIds: readonly number[] = []
    readonly captureSources: readonly CaptureSource[] = ['executor-screen']
    blocker: Failure | undefined
    readonly #app: FakeApp
    readonly #executor: ExecutorSession
    readonly #order: string[]

    constructor(app: FakeApp, executor: ExecutorSession, order: string[]) {
      this.#app = app
      this.#executor = executor
      this.#order = order
      this.platform = app.platform === 'macos' ? 'macos' : 'ios-simulator'
      this.bundle = bundleOf(app)
      this.identity = identityOf(app)
    }

    async install(build: AppBuild): Promise<DriverAnswer<unknown>> {
      void build
      return { status: 'answered', value: null, durationMs: 0 }
    }

    async launchBlocker(): Promise<Failure | undefined> {
      this.#order.push('launch blocker')
      return this.blocker
    }

    launch(launch: LaunchSpec, bounds: RequestBounds): Promise<DriverAnswer<unknown>> {
      this.#order.push('executor launch')
      return this.#executor.launchApp({ target: { bundleId: this.#app.bundleId }, ...launch }, bounds)
    }

    activate(bounds: RequestBounds): Promise<DriverAnswer<unknown>> {
      this.#order.push('activate')
      return this.#executor.activateApp({ bundleId: this.#app.bundleId }, bounds)
    }

    terminate(bounds: RequestBounds): Promise<DriverAnswer<boolean>> {
      this.#order.push('terminate')
      return this.#executor.terminateApp({ bundleId: this.#app.bundleId }, bounds)
    }

    state(bounds: RequestBounds): Promise<DriverAnswer<ExecutorAppState>> {
      return this.#executor.appState({ bundleId: this.#app.bundleId }, bounds)
    }

    async processState(): Promise<AppProcessReading> {
      const running = this.#app.running
      return { ok: true, running, pids: running ? [this.#app.pid] : [], processes: running ? [{ pid: this.#app.pid, command: command(this.#app) }] : [] }
    }

    capture(_source: CaptureSource, bounds: RequestBounds): Promise<DriverAnswer<Uint8Array>> {
      return this.#executor.screenshot(bounds)
    }

    source(bounds: RequestBounds): Promise<DriverAnswer<ScopedSource>> {
      return this.#executor.ownedSource({ platform: this.platform, bundleId: this.#app.bundleId, appNames: [this.#app.appName] }, bounds)
    }

    async forceEnd(processes: readonly RecordedProcess[]): Promise<string[]> {
      void processes
      this.#app.running = false
      return []
    }

    async endExecutorSession(bounds: RequestBounds): Promise<string[]> {
      const ended = await this.#executor.end(bounds)
      return ended.status === 'answered' || ended.status === 'refused' ? [] : [ended.message]
    }

    released(): void {}
  }

  type StandIn = { readonly app: FakeApp; readonly client: ExecutorClient; readonly order: string[] }

  async function standIn(t: TestContext, platform: 'ios-simulator' | 'macos', screen: (app: FakeApp) => FakeElement[]): Promise<StandIn> {
    const app = new FakeApp({ platform, screen })
    const port = await app.listen()
    t.after(() => app.close())
    return { app, client: new ExecutorClient({ executor: platform === 'macos' ? 'mac2' : 'webdriveragent', host: '127.0.0.1', port }), order: [] }
  }

  async function openSession(stand: StandIn, options: Omit<NativeSessionOptions, 'owner' | 'redact'> & Partial<Pick<NativeSessionOptions, 'owner' | 'redact'>>): Promise<{ session: NativeAppSession; driver: StandInDriver; executor: ExecutorSession }> {
    const created = await stand.client.createSession({ timeoutMs: 2000 })
    if (created.status !== 'answered') throw new Error('the stand-in opened no session')
    const driver = new StandInDriver(stand.app, created.value, stand.order)
    const session = new NativeAppSession(driver, { owner: { runId: 'run', testId: 'test', attemptId: 'attempt', app: 'phone' }, redact: (text) => text, ...options })
    return { session, driver, executor: created.value }
  }

  function standInLauncher(stand: StandIn, answer: 'answered' | 'unknown' | 'decline' = 'answered'): NativeLauncher {
    return async (launch) => {
      stand.order.push(`launcher ${launch.arguments.join(' ')}`)
      if (answer === 'decline') return undefined
      stand.app.running = true
      stand.app.elements = stand.app.screen(stand.app)
      if (answer === 'unknown') return { answer: { status: 'failed', input: 'unknown', failure: { class: 'outcome_unknown', message: 'The launch may have happened.' } }, processes: [] }
      return { answer: { status: 'answered', value: null, durationMs: 1 }, processes: [{ pid: stand.app.pid, command: command(stand.app) }] }
    }
  }

  const launchSpec = { arguments: ['-reset'], environment: {} }

  describe('a launch the session owner makes in place of the executor', () => {
    test("goes after the session's own checks, sends nothing to the executor's launch route, and the session owns the process it names", async (t) => {
      const stand = await standIn(t, 'ios-simulator', () => [{ type: 'StaticText', identifier: 'state', label: 'Open' }])
      const { session } = await openSession(stand, { launch: launchSpec, launcher: standInLauncher(stand) })
      const launched = await session.launch(2000)
      assert.equal(launched.result.ok, true, launched.result.ok ? '' : launched.result.failure.message)
      assert.deepEqual(stand.order, ['launch blocker', 'launcher -reset'])
      assert.equal(stand.app.on('POST /session/:session/wda/apps/launch').length, 0, "the executor's launch route was never asked")
      assert.deepEqual(session.processIds, [stand.app.pid])
      assert.equal(session.appStatus.expectedRunning, true)
      await session.dispose(2000)
      assert.equal(stand.app.running, false, 'disposing ended the process the launch named, as its own')
      assert.deepEqual(stand.order.slice(2), ['terminate'])
    })

    test('a launch blocker stops it before the launcher is asked', async (t) => {
      const stand = await standIn(t, 'macos', () => [])
      const { session, driver } = await openSession(stand, { launch: launchSpec, launcher: standInLauncher(stand) })
      driver.blocker = { class: 'not_actionable', message: 'A copy of the app is already running.' }
      const refused = await session.launch(2000)
      assert.deepEqual([refused.input, refused.result.ok ? undefined : refused.result.failure.class], ['not_sent', 'not_actionable'])
      assert.deepEqual(stand.order, ['launch blocker'])
      assert.equal(stand.app.running, false)
      await session.dispose(2000)
    })

    test("a launcher that declines leaves the launch to the executor's route", async (t) => {
      const stand = await standIn(t, 'ios-simulator', () => [])
      const { session } = await openSession(stand, { launch: launchSpec, launcher: standInLauncher(stand, 'decline') })
      assert.equal((await session.launch(2000)).result.ok, true)
      assert.deepEqual(stand.order, ['launch blocker', 'launcher -reset', 'executor launch'])
      assert.equal(stand.app.on('POST /session/:session/wda/apps/launch').length, 1)
      await session.dispose(2000)
    })

    test('a launch whose outcome is unknown is kept as unknown and reconciled, never taken back, and what it started is still ended', async (t) => {
      const stand = await standIn(t, 'ios-simulator', () => [])
      const { session } = await openSession(stand, { launch: launchSpec, launcher: standInLauncher(stand, 'unknown') })
      const launched = await session.launch(2000)
      assert.deepEqual([launched.input, launched.result.ok ? undefined : launched.result.failure.class], ['unknown', 'outcome_unknown'])
      assert.equal(session.appStatus.generation, 1, 'a launch that may have gone starts a new launch')
      const [unknown] = await session.reconcile(2000)
      assert.deepEqual([unknown?.kind, unknown?.reconciled], ['launch', { ok: true, running: true, pids: [stand.app.pid] }])
      assert.deepEqual(session.processIds, [stand.app.pid], "the process the operating system showed in the launch window is the session's own")
      await session.dispose(2000)
      assert.equal(stand.app.running, false)
    })
  })

  describe("a run keeps a native app's diagnostics from before its launch until its body and checks are over", nativeApps, () => {
    const phoneTests = `import { expect, test } from '@rehearsal-labs/retest'

test('saves on the phone', { apps: ['phone'] }, async ({ phone }) => {
  await phone.getByTestId('save').tap()
  await expect(phone.getByTestId('state')).toHaveText('Saved')
})
`
    const deskTests = `import { expect, test } from '@rehearsal-labs/retest'

test('reads the desk', { apps: ['desk'] }, async ({ desk }) => {
  await expect(desk.getByTestId('state')).toHaveText('Open')
})
`

    type Recorded = { events: RetestEvent[]; folder: string; order: string[]; launches: LoggedNativeLaunchOptions[] }

    async function recordedRun(t: TestContext, diagnostics: string, platform: 'ios-simulator' | 'macos' = 'ios-simulator', topLevel = ''): Promise<Recorded> {
      const scratch = tempFolder('native-diagnostics-run-')
      const network = join(scratch, 'network.jsonl')
      let sequence = 0
      const appendRequest = (client: 'ios' | 'macos', path: string): void => {
        sequence += 1
        appendFileSync(network, `${JSON.stringify({ schemaVersion: 1, type: 'http.request', sequence, startedAt: new Date().toISOString(), method: 'POST', path, status: 201, durationMs: 3, client, completed: true })}\n`)
      }
      writeFileSync(network, '')
      appendRequest('ios', '/api/before-the-test')
      let source: NativeLogSource | undefined
      const say = (line: string): void => source?.push(Buffer.from(`${line}\n`))
      const stand = await standIn(t, platform, (app) => platform === 'macos' ? [{ type: 'StaticText', identifier: 'state', value: 'Open', frame: { x: 40, y: 100, width: 200, height: 16 } }] : [
        {
          type: 'Button', identifier: 'save', label: 'Save', frame: { x: 16, y: 300, width: 200, height: 44 },
          onClick: () => {
            say('POST /api/tasks 201 3ms')
            appendRequest('ios', '/api/tasks')
            appendRequest('macos', '/api/tasks/other-client')
            const state = app.elements.find((element) => element.identifier === 'state')
            if (state !== undefined) state.label = 'Saved'
          },
        },
        { type: 'StaticText', identifier: 'state', label: 'Open', frame: { x: 16, y: 360, width: 200, height: 20 } },
      ])
      const launches: LoggedNativeLaunchOptions[] = []
      const launchWithLogs = async (options: LoggedNativeLaunchOptions): Promise<LoggedNativeLaunch> => {
        stand.order.push('launch with logs')
        launches.push(options)
        source = options.source
        const process = { pid: stand.app.pid, command: command(stand.app) }
        options.source.bind(process, platform === 'macos' ? 'macos-stdout' : 'simctl-stdout')
        stand.app.running = true
        stand.app.elements = stand.app.screen(stand.app)
        say('started')
        return {
          process,
          ...(platform === 'macos' ? {} : { launcher: { pid: 4343, command: 'xcrun simctl launch --console' } }),
          stop: async () => {
            stand.order.push('stop')
            say('after the stop')
            appendRequest('ios', '/api/after-the-stop')
            stand.app.running = false
          },
        }
      }
      const execution = identityOf(stand.app)
      const start: StartNative = async () => {
        stand.order.push('runtime start')
        const runtime: NativePoolRuntime = {
          identity: runtimeIdentity(execution, []),
          execution,
          bundle: bundleOf(stand.app),
          port: 0,
          connected: true,
          onDisconnect: () => () => undefined,
          openSession: async (options) => {
            const opened = await openSession(stand, options)
            return { ok: true, session: opened.session, client: stand.client, executor: opened.executor }
          },
          close: async () => undefined,
        }
        return { ok: true, value: { runtime, close: async () => { stand.order.push('runtime close') } } }
      }
      const app = platform === 'macos' ? `desk: { platform: 'macos', appPath: 'TaskDesk.app'` : `phone: { platform: 'ios-simulator', appPath: 'TaskPhone.app', device: 'iPhone 17', runtime: '26.5'`
      const root = tempProject({
        'retest.config.ts': `import { defineConfig } from '@rehearsal-labs/retest'\nexport default defineConfig({ apps: { ${app}, arguments: ['-reset']${diagnostics.replace('NETWORK', JSON.stringify(network))} } }${topLevel} })\n`,
        'tests/app.retest.ts': platform === 'macos' ? deskTests : phoneTests,
      })
      const loaded = await loadConfig(join(root, configFileName))
      assert.ok(loaded.ok, loaded.ok ? '' : loaded.failure.message)
      const secrets = resolveSecrets(loaded.config, {})
      assert.ok(secrets.ok)
      const folder = newRunFolder()
      const store = RunStore.create(folder)
      const options = { files: ['tests/app.retest.ts'], rootDir: root, apps: { kind: 'config' as const, config: loaded.config, secrets: secrets.secrets }, timeouts: { ...quickTimeouts, setup: 5000, action: 3000, assertion: 3000, cleanup: 5000, test: 15_000 }, outputDir: folder, headless: true, workers: 1, signal: new AbortController().signal }
      try {
        const result = await new RunSession({ options, reporters: [], launch: fakeLauncher().launch, store, native: { start, launchWithLogs } }).run()
        assert.equal(result.exitCode, 0, JSON.stringify(result.files))
      } finally {
        store.close()
      }
      return { events: readEvents(folder).events, folder, order: stand.order, launches }
    }

    function sequence(events: readonly RetestEvent[], type: RetestEvent['type']): number {
      const found = events.find((event) => event.type === type)
      assert.ok(found !== undefined, `the run recorded ${type}`)
      return found.sequence
    }

    test('the sources start before the launch, keep what the app does in its body, and finish before the stop and the runtime end', async (t) => {
      const { events, folder, order, launches } = await recordedRun(t, ", diagnostics: { network: { path: NETWORK, client: 'ios' } }")
      assert.deepEqual(order.filter((step) => step !== 'launch blocker'), ['runtime start', 'launch with logs', 'terminate', 'stop', 'runtime close'], 'the session ended the app before the launch was stopped, and the runtime ended last')
      assert.deepEqual(order.filter((step) => step === 'executor launch'), [], "the executor's launch route was never asked")
      const [launch] = launches
      assert.ok(launch !== undefined && launches.length === 1)
      assert.deepEqual([launch.target, launch.launch], [{ platform: 'ios-simulator', udid: '12345678-1234-1234-1234-123456789012', bundleId: 'dev.retest.fixtures.taskphone', executable: 'TaskPhone' }, { arguments: ['-reset'], environment: {} }])

      const started = events.find((event) => event.type === 'test.started')
      assert.ok(started?.type === 'test.started')
      const sessionId = formatSessionId(started.attemptId, 'phone')
      assert.ok(sequence(events, 'diagnostics.started') < sequence(events, 'native.started'), 'capture started before the app launched')
      assert.ok(sequence(events, 'diagnostics.finished') < sequence(events, 'native.ended'), 'capture finished before the session ended')
      const finished = events.find((event) => event.type === 'diagnostics.finished')
      assert.ok(finished?.type === 'diagnostics.finished' && finished.sessionId === sessionId)
      const summary = finished.diagnostics
      assert.equal(summary.console.state, 'complete')
      assert.equal(summary.network.state, 'complete')
      assert.equal(summary.scope?.source, 'owned_app')
      assert.ok(summary.path !== undefined)
      const artifact = parseArtifact(readFileSync(join(folder, summary.path), 'utf8'), summary.path)
      assert.ok(artifact.ok, artifact.ok ? '' : artifact.problem)
      const logs = artifact.lines.flatMap((line) => (line.type === 'console' ? [line.text.text] : []))
      const routes = artifact.lines.flatMap((line) => (line.type === 'network.request' ? [line.url] : []))
      assert.deepEqual(logs, ['started', 'POST /api/tasks 201 3ms'], 'the lines from the launch and the body, and none after the stop')
      assert.deepEqual(routes, ['/api/tasks'], "this client's records from the attempt only: none before it, none of the other client, none after the stop")
      for (const line of artifact.lines) assert.deepEqual([line.testId, line.attemptId, line.app, line.sessionId], [started.testId, started.attemptId, 'phone', sessionId])

      const result = events.find((event) => event.type === 'run.finished')
      assert.ok(result !== undefined)
      const rebuilt = rebuildRecordedResult(events)
      assert.deepEqual(rebuilt.files[0]?.tests[0]?.diagnostics, [summary], 'the result names the native source as the events do')
    })

    test('on macOS the app launched with its output kept is then activated, so the runner drives that app and brings it in front', async (t) => {
      const { events, folder, order, launches } = await recordedRun(t, ", diagnostics: { network: { path: NETWORK, client: 'macos' } }", 'macos')
      assert.deepEqual(order.filter((step) => step !== 'launch blocker'), ['runtime start', 'launch with logs', 'activate', 'terminate', 'stop', 'runtime close'])
      assert.deepEqual(launches.map((launch) => launch.target), [{ platform: 'macos', executable: '/fake/TaskDesk.app/Contents/MacOS/TaskDesk' }])
      const finished = events.find((event) => event.type === 'diagnostics.finished')
      assert.ok(finished?.type === 'diagnostics.finished' && finished.diagnostics.path !== undefined)
      assert.equal(finished.diagnostics.console.state, 'complete')
      assert.deepEqual(finished.diagnostics.network, { state: 'unavailable', reason: 'the source wrote no network records for the owned app' }, 'the desk made no request of its own in this test')
      const artifact = parseArtifact(readFileSync(join(folder, finished.diagnostics.path), 'utf8'), finished.diagnostics.path)
      assert.ok(artifact.ok)
      assert.deepEqual(artifact.lines.map((line) => (line.type === 'console' ? `${line.source} ${line.text.text}` : line.type)), ['capture.started', 'macos-stdout started', 'capture.finished'])
    })

    test('an app with no declared network file says so, and one that keeps no log is launched by its executor and says so', async (t) => {
      const plain = await recordedRun(t, '')
      const plainSummary = plain.events.find((event) => event.type === 'diagnostics.finished')
      assert.ok(plainSummary?.type === 'diagnostics.finished')
      assert.equal(plainSummary.diagnostics.console.state, 'complete')
      assert.deepEqual(plainSummary.diagnostics.network, { state: 'unavailable', reason: 'the app provides no network source' })
      assert.deepEqual(plain.launches.length, 1)

      const quiet = await recordedRun(t, ", diagnostics: { logs: 'none' }")
      assert.deepEqual(quiet.launches, [], 'nothing launched the app with its output kept')
      assert.deepEqual(quiet.order.filter((step) => step !== 'launch blocker'), ['runtime start', 'executor launch', 'terminate', 'runtime close'])
      const quietSummary = quiet.events.find((event) => event.type === 'diagnostics.finished')
      assert.ok(quietSummary?.type === 'diagnostics.finished')
      assert.deepEqual([quietSummary.diagnostics.console, quietSummary.diagnostics.network], [{ state: 'unavailable', reason: 'the app provides no log source' }, { state: 'unavailable', reason: 'the app provides no network source' }])
    })

    test('a run that captures nothing launches the app by its executor, opens no network file and records both sources as disabled', async (t) => {
      const off = await recordedRun(t, ", diagnostics: { network: { path: NETWORK, client: 'ios' } }", 'ios-simulator', ', diagnostics: { capture: false }')
      assert.deepEqual(off.launches, [])
      assert.deepEqual(off.order.filter((step) => step !== 'launch blocker'), ['runtime start', 'executor launch', 'terminate', 'runtime close'])
      assert.equal(off.events.some((event) => event.type === 'diagnostics.started'), false)
      const summary = off.events.find((event) => event.type === 'diagnostics.finished')
      assert.ok(summary?.type === 'diagnostics.finished')
      assert.deepEqual([summary.diagnostics.console, summary.diagnostics.network, summary.diagnostics.path], [{ state: 'disabled' }, { state: 'disabled' }, undefined])
    })
  })
})

// ---------------------------------------------------------------------------
// Native run-end, network locks, openPage error classes, and runtime refusals
// ---------------------------------------------------------------------------

describe('native run end, adapter, and runtime startup', () => {
  const budgets = { collection: 2000, setup: 2000, action: 2000, assertion: 2000, navigation: 2000, cleanup: 2000, test: 5000 }
  const stateScreen = () => [{ type: 'StaticText', identifier: 'state', label: 'Open', frame: { x: 16, y: 360, width: 200, height: 20 } }]
  const wrongState = `import { expect, test } from '@rehearsal-labs/retest'

test('checks a state the app never shows', { apps: ['phone'] }, async ({ phone }) => {
  await expect(phone.getByTestId('state')).toHaveText('Done', { timeout: 300 })
})
`

  describe('a native app whose page and runtime will not close', () => {
    test('gives its sessions back when the run ends, says so, and counts the failed close once', { timeout: 60_000, ...nativeApps }, async (t) => {
      const budget = new SessionBudget({ perOwner: 1, host: 1 })
      const run = await standInRun(t, {
        device: 'iPhone 17 left held',
        screen: stateScreen,
        tests: wrongState,
        prepare: (app) => app.behaviours.set('DELETE /session/:session', { hang: true }),
        closeRuntime: async () => {
          throw new Error('Reading the processes timed out.')
        },
        options: { sessions: { owner: 'agent-1', budget, waitMs: 2000 } },
      })
      const [result] = run.result.files.flatMap((file) => file.tests)
      assert.deepEqual([result?.status, result?.failure?.class], ['failed', 'check_failed'])
      assert.ok(result?.cleanupFailures?.some((each) => each.message.startsWith('Closing the native app phone:')), JSON.stringify(result?.cleanupFailures))
      const released = run.events.filter((event) => event.type === 'session.released')
      assert.deepEqual(released.map((event) => event.type === 'session.released' ? [event.sessions, event.after] : []), [[1, 'run_ended']], 'the held session came back at the end of the run, and the event says how')
      assert.deepEqual(budget.snapshot(), { host: 0, owners: new Map(), waiting: 0 }, 'a budget that outlives the run lost nothing')
      assert.equal(run.result.failure, undefined, 'the close the attempt already recorded is not reported again as a failure of the run')
      assert.equal(run.result.exitCode, 1, 'the app failed a check, and one failed close is not counted twice')
      const started = run.events.find((event) => event.type === 'test.started')
      assert.deepEqual(started?.type === 'test.started' ? started.execution?.startingState.map((each) => [each.app, each.browserStorage]) : undefined, [['phone', 'none']], 'a native app says it has no browser storage')
    })
  })

  describe('the native page adapter', () => {
    test('refuses the first-run keyboard card on macOS by name, before anything is read or pressed', { timeout: 60_000 }, async (t) => {
      const fake = await openFake(t, { platform: 'macos', screen: stateScreen })
      const page = new NativePageAdapter(fake.interaction)
      const refused = await page.execute({ kind: 'nativeKeyboard', operation: 'dismissFirstRunCard' }, 2000)
      assert.deepEqual([refused.ok, refused.ok ? undefined : refused.failure.class], [false, 'unsupported'])
      assert.match(refused.ok ? '' : refused.failure.message, /^Not supported: keyboard\nRetest's macOS app driver cannot dismiss the first-run keyboard card, an iOS screen a macOS app does not have\./)
      assert.deepEqual(fake.app.requests, [], 'nothing reached the executor')
    })
  })

  describe('native keyboard, alert and swipe calls in the record', () => {
    test("an alert's description names the button the test wrote", () => {
      assert.equal(describeCommand({ kind: 'nativeAlert', operation: 'accept', button: 'Allow' }), "page.alert.accept('Allow')")
      assert.equal(describeCommand({ kind: 'nativeAlert', operation: 'dismiss' }), 'page.alert.dismiss()')
    })

    test('each action event says which way a swipe went, what a keyboard or alert call did and which button it pressed', { timeout: 60_000 }, async (t) => {
      const fake = await openFake(t, { platform: 'ios-simulator', screen: stateScreen })
      const process = new ScriptedProcess()
      const events: EventBody[] = []
      const running = new RunningTest({ process, pages: new Map([['phone', new NativePageAdapter(fake.interaction)]]), testId: 'test', attemptId: 'attempt', timeouts: budgets, emit: (event) => events.push(event) })
      const report = running.run()
      const commands: PageCommand[] = [
        { kind: 'swipe', direction: 'left' },
        { kind: 'nativeKeyboard', operation: 'wait' },
        { kind: 'nativeKeyboard', operation: 'dismiss' },
        { kind: 'nativeAlert', operation: 'accept', button: 'Allow' },
      ]
      for (const [index, command] of commands.entries()) {
        process.deliver({ type: 'command', ...process.scope, id: index + 1, app: 'phone', command, timeoutMs: 1000 })
        await process.answer(index + 1)
      }
      process.deliver({ type: 'test-finished', testId: 'test', attemptId: 'attempt', status: 'passed', assertionCount: 0, durationMs: 0 })
      await report
      await running.settle(1000)
      running.close()
      const actions = events.filter((event) => event.type === 'action.completed' || event.type === 'action.failed')
      assert.deepEqual(actions.map((event) => [event.command, event.direction, event.operation, event.button]), [
        ['swipe', 'left', undefined, undefined],
        ['nativeKeyboard', undefined, 'wait', undefined],
        ['nativeKeyboard', undefined, 'dismiss', undefined],
        ['nativeAlert', undefined, 'accept', 'Allow'],
      ])
      for (const [index, event] of actions.entries()) assert.equal(parse(retestEventSchema, { schemaVersion: 1, runId: 'run', sequence: index + 1, time: new Date().toISOString(), elapsedMs: 1, origin: 'parent', ...event }).ok, true)
    })
  })

  describe('a declared native network file', () => {
    const need: ResourceNeed = { kind: 'device', name: 'iPhone 17 on 26.5', key: 'native-device', apps: ['phone'] }
    const leaseFor = (attemptId: string): ResourceLease => new ResourceLease({ request: { attemptId, holder: 'test', scope: 'run', position: 0, needs: [need], pastLeaseMs: 2000, releaseWithinMs: 2000, locks: new SharedLocks(), resources: new SharedLocks() }, locks: undefined, resources: undefined, sessions: undefined })

    async function poolFor(t: TestContext): Promise<NativePool> {
      const fake = await openFake(t, { platform: 'ios-simulator', launch: false, screen: () => [] })
      const runtime: NativePoolRuntime = {
        identity: { kind: 'ios-simulator', bundleId: fake.app.bundleId, appPath: '/fixture/TaskPhone.app', device: 'iPhone 17', runtime: '26.5', processIds: [] },
        execution: fake.session.execution,
        bundle: { appPath: '/fixture/TaskPhone.app', bundleId: fake.app.bundleId, executable: 'TaskPhone', sha256: 'a'.repeat(64), platforms: ['iPhoneSimulator'] },
        port: 0, connected: true, onDisconnect: () => () => undefined,
        openSession: async () => ({ ok: true, session: fake.session }), close: async () => undefined,
      }
      return new NativePool({ logFolder: () => '/unused', setupMs: 2000, cleanupMs: 2000, signal: new AbortController().signal, hiddenVariables: [], redact: (text) => text, onLost: () => undefined, start: async () => ({ ok: true, value: { runtime, close: async () => undefined } }), interact: async () => ({ ok: true, value: fake.interaction }) })
    }

    test('is held by one run at a time, so two runs never read one file for one client together', { timeout: 60_000, skip: process.platform === 'darwin' ? false : 'native apps and lockf run only on a Mac' }, async (t) => {
      const folder = tempFolder('native-network-lock-')
      const target: LoadedNativeTarget = { name: 'phone', platform: 'ios-simulator', appPath: '/fixture/TaskPhone.app', device: 'iPhone 17', runtime: '26.5', diagnostics: { logs: 'none', network: { path: join(folder, 'network.jsonl'), client: 'ios' } } }
      const first = await poolFor(t)
      const second = await poolFor(t)
      const owner = { runId: 'run', testId: 'test', attemptId: 'a1', app: 'phone' }
      const held = await first.ensure('phone', target, owner, leaseFor('a1'))
      assert.equal(held.ok, true, held.ok ? '' : held.failure.message)
      const refused = await second.ensure('phone', target, { ...owner, attemptId: 'a2' }, leaseFor('a2'))
      assert.deepEqual([refused.ok, refused.ok ? undefined : refused.failure.class], [false, 'setup_failed'])
      assert.match(refused.ok ? '' : refused.failure.message, /^Another run reads the network file .*network\.jsonl for its native app/)
      assert.deepEqual(await first.close(), [])
      const third = await (await poolFor(t)).ensure('phone', target, { ...owner, attemptId: 'a3' }, leaseFor('a3'))
      assert.equal(third.ok, true, 'once the first run let the file go, another may read it')
      if (third.ok) await third.value.browser.close(2000)
      await second.close()
    })
  })

  describe("a native app's diagnostics scope", () => {
    test('a target that keeps no log covers no console, and says so in its scope and its summary alike', { timeout: 60_000, ...nativeApps }, async (t) => {
      const run = await standInRun(t, {
        screen: stateScreen,
        tests: `import { expect, test } from '@rehearsal-labs/retest'\n\ntest('reads the state', { apps: ['phone'] }, async ({ phone }) => {\n  await expect(phone.getByTestId('state')).toHaveText('Open')\n})\n`,
      })
      assert.equal(run.result.exitCode, 0, JSON.stringify(run.result.files))
      const started = run.events.find((event) => event.type === 'diagnostics.started')
      assert.deepEqual(started?.type === 'diagnostics.started' ? started.scope.console : undefined, { covered: [], notCovered: ['owned_process'] })
      const finished = run.events.find((event) => event.type === 'diagnostics.finished')
      assert.equal(finished?.type === 'diagnostics.finished' ? finished.diagnostics.console.state : undefined, 'unavailable')
    })
  })

  describe('a page that could not be opened', () => {
    const context = (): PagesContext => ({ store: RunStore.create(newRunFolder()), timeouts: budgets, stopped: new Promise(() => undefined), interruption: () => undefined, connected: () => true, release: () => undefined, named: true, emit: () => undefined, redact: (text) => text, testId: 'test', attemptId: 'attempt' })
    const failing = (error: Error): FakeBrowser => {
      class Refusing extends FakeBrowser {
        override async newPage(): Promise<FakePage> {
          throw error
        }
      }
      return new Refusing({}, { executablePath: '/fake/chromium', logFile: '/dev/null', headless: true })
    }

    for (const kept of ['outcome_unknown', 'cleanup_failed', 'unsupported'] as const) {
      test(`keeps a native launch's ${kept} rather than reading as a plain setup failure`, { timeout: 60_000 }, async () => {
        const opened = await openPage(context(), failing(new NativeError({ class: kept, message: 'The launch may have happened.' })), {})
        assert.deepEqual([opened.ok, opened.ok ? undefined : opened.failure.class], [false, kept])
        assert.match(opened.ok ? '' : opened.failure.message, /The launch may have happened\./)
      })
    }

    test('any other native failure stays a setup failure', { timeout: 60_000 }, async () => {
      const opened = await openPage(context(), failing(new NativeError({ class: 'not_actionable', message: 'A copy of the app is running.' })), {})
      assert.equal(opened.ok ? undefined : opened.failure.class, 'setup_failed')
    })
  })

  describe('a native runtime that refuses to start', () => {
    const deskNeed: ResourceNeed = { kind: 'desktop', name: 'macos', key: 'macos', apps: ['desk'] }
    const deskTarget: LoadedNativeTarget = { name: 'macos', platform: 'macos', appPath: '/fixture/TaskDesk.app' }
    const build: ExecutorBuild = { schemaVersion: 1, executor: 'mac2', version: '0', commit: '0'.repeat(40), key: 'k', xcode: { version: '26.5', build: 'fake' }, sdk: 'macosx', architecture: 'arm64', origin: 'adopted', derivedDataPath: '/unused', xctestrun: '/unused', products: '/unused', productsSha256: 'a'.repeat(64), xctestrunSha256: 'b'.repeat(64), recordedAt: '2026-10-05T00:00:00.000Z', licenses: [], notices: [] }
    const refusal = { class: 'setup_failed' as const, message: "Another Retest process drives this Mac's desktop." }
    const leaseOn = (attemptId: string): ResourceLease => new ResourceLease({ request: { attemptId, holder: 'test', scope: 'run', position: 0, needs: [deskNeed], pastLeaseMs: 2000, releaseWithinMs: 2000, locks: new SharedLocks(), resources: new SharedLocks() }, locks: undefined, resources: undefined, sessions: undefined })

    test('a proved-cleaned iOS start keeps its failure and frees the device through the built-runtime adapter', async () => {
      const phoneNeed: ResourceNeed = { kind: 'device', name: 'cleaned boot', key: 'cleaned-boot', apps: ['phone'] }
      const phoneTarget: LoadedNativeTarget = { name: 'phone', platform: 'ios-simulator', appPath: '/fixture/TaskPhone.app', device: 'iPhone 17', runtime: '26.5' }
      const leaseOnPhone = (attemptId: string): ResourceLease => new ResourceLease({ request: { attemptId, holder: 'test', scope: 'run', position: 0, needs: [phoneNeed], pastLeaseMs: 2000, releaseWithinMs: 2000, locks: new SharedLocks(), resources: new SharedLocks() }, locks: undefined, resources: undefined, sessions: undefined })
      let starts = 0
      const bootFailure = { class: 'setup_failed' as const, message: 'Bootstatus refused after its process ended.' }
      const starters: NativeRuntimeStarters = { ios: async () => { starts++; return { ok: false, failure: bootFailure, cleaned: true } }, macos: async () => { throw new Error('no desktop start expected') } }
      const pool = new NativePool({ logFolder: () => '/unused', setupMs: 2000, cleanupMs: 2000, signal: new AbortController().signal, hiddenVariables: [], redact: (text) => text, onLost: () => undefined, start: (target, context) => startBuilt(target, context, { ...build, executor: 'webdriveragent', sdk: 'iphonesimulator' }, starters) })
      const owner = { runId: 'run', testId: 'test', attemptId: 'cleaned-1', app: 'phone' }
      const first = await pool.ensure('phone', phoneTarget, owner, leaseOnPhone(owner.attemptId))
      assert.equal(first.ok, false)
      assert.equal(first.ok ? undefined : first.failure, bootFailure, 'cleanup cannot soften the original boot failure')
      let freed = false
      void pool.heldApp(owner.attemptId, 'phone')?.whenFree?.().then(() => { freed = true })
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(freed, true, 'the proved-cleaned start releases the lease without waiting for expiry')
      await pool.ensure('phone', phoneTarget, { ...owner, attemptId: 'cleaned-2' }, leaseOnPhone('cleaned-2'))
      assert.equal(starts, 2)
      assert.deepEqual(await pool.close(), [])
    })

    function poolStarting(answer: { ok: false; failure: typeof refusal; idle?: true }): { pool: NativePool; starts: () => number } {
      let starts = 0
      const starters: NativeRuntimeStarters = { ios: async () => answer, macos: async () => { starts++; return answer } }
      const pool = new NativePool({ logFolder: () => '/unused', setupMs: 2000, cleanupMs: 2000, signal: new AbortController().signal, hiddenVariables: [], redact: (text) => text, onLost: () => undefined, start: (target, context) => startBuilt(target, context, build, starters) })
      return { pool, starts: () => starts }
    }

    test('frees the desktop when the refusal says it started nothing, so the next attempt may start it again and the run ends clean', { timeout: 60_000 }, async () => {
      const { pool, starts } = poolStarting({ ok: false, failure: refusal, idle: true })
      const owner = { runId: 'run', testId: 'test', attemptId: 'a1', app: 'desk' }
      const first = await pool.ensure('desk', deskTarget, owner, leaseOn('a1'))
      assert.equal(first.ok ? undefined : first.failure.message, refusal.message)
      const free = partFree(deskNeed, new Map([['desk', pool.heldApp('a1', 'desk') ?? {}]]))
      assert.ok(free !== undefined)
      await free
      await pool.ensure('desk', deskTarget, { ...owner, attemptId: 'a2' }, leaseOn('a2'))
      assert.equal(starts(), 2, 'the second attempt was not kept behind a start that launched nothing')
      assert.deepEqual(await pool.close(), [])
    })

    test('keeps the desktop held when the refusal does not say it started nothing', { timeout: 60_000 }, async () => {
      const { pool, starts } = poolStarting({ ok: false, failure: refusal })
      const owner = { runId: 'run', testId: 'test', attemptId: 'a1', app: 'desk' }
      assert.equal((await pool.ensure('desk', deskTarget, owner, leaseOn('a1'))).ok, false)
      await pool.ensure('desk', deskTarget, { ...owner, attemptId: 'a2' }, leaseOn('a2'))
      assert.equal(starts(), 1, 'no second runtime starts behind an uncertain one')
      assert.match((await pool.close())[0]?.message ?? '', /could not prove the native start/)
    })
  })
})

// ---------------------------------------------------------------------------
// Native secrets & executor session handover
// ---------------------------------------------------------------------------

describe('native secrets and executor session handover', () => {
  const budgets = { collection: 2000, setup: 2000, action: 3000, assertion: 2000, navigation: 2000, cleanup: 2000, test: 8000 }
  const phoneBundle = 'dev.retest.fixtures.taskphone'
  const deskBundle = 'dev.retest.fixtures.taskdesk'
  const appOrigins = ['http://127.0.0.1:4310']
  const password = { by: 'testId', value: 'password-field' } as const
  const inputRoutes = ['POST /session/:session/element/:element/click', 'POST /session/:session/wda/keys', 'POST /session/:session/actions', 'POST /session/:session/wda/element/:element/scroll']

  type Fill = { readonly answer: CommandResult; readonly events: readonly EventBody[]; readonly sent: string }

  const freshValue = (): string => `native-${randomBytes(12).toString('hex')}`
  const declared = (origins: readonly string[]): Map<string, LoadedSecret> => new Map([['password', { source: { env: 'RETEST_UNIT_NATIVE_PASSWORD' }, origins }]])

  async function fillThroughParent(fake: FakeInteraction, app: string, filler: SecretFiller, redactor: Redactor): Promise<Fill> {
    const child = new ScriptedProcess()
    const events: EventBody[] = []
    const running = new RunningTest({
      process: child,
      pages: new Map([[app, new NativePageAdapter(fake.interaction)]]),
      testId: 'test',
      attemptId: 'attempt',
      timeouts: budgets,
      emit: (event) => events.push(event),
      fillSecret: (command, context) => filler.resolve(command, { ...context, appOrigins }),
      redactor,
    })
    const report = running.run()
    const command: PageCommand = { kind: 'fill', locator: password, value: { secret: 'password' } }
    child.deliver({ type: 'command', ...child.scope, id: 1, app, command, timeoutMs: 3000 })
    const answer = await child.answer(1)
    child.deliver({ type: 'test-finished', testId: 'test', attemptId: 'attempt', status: answer.ok ? 'passed' : 'failed', assertionCount: 0, durationMs: 0 })
    await report
    running.close()
    return { answer, events, sent: JSON.stringify(child.sent) }
  }

  async function openWithRedactor(t: TestContext, platform: 'ios-simulator' | 'macos', screen: () => FakeElement[]): Promise<{ readonly fake: FakeInteraction; readonly redactor: Redactor }> {
    const redactor = new Redactor()
    const fake = await openFake(t, { platform, screen, redact: (text) => redactor.redact(text) })
    return { fake, redactor }
  }

  const inputRequests = (fake: FakeInteraction): string[] =>
    fake.app.requests.filter((request) => inputRoutes.includes(request.route)).map((request) => request.route)

  for (const [platform, app, bundle, screen] of [['ios-simulator', 'phone', phoneBundle, phoneSignIn], ['macos', 'desk', deskBundle, deskSignIn]] as const) {
    test(`${platform}: a secret is typed into the app whose bundle id secretOrigins names, and recorded by name`, { skip: platform === 'macos' ? unixOnly("the macOS driver's own machinery") : false }, async (t) => {
      const { fake, redactor } = await openWithRedactor(t, platform, screen)
      const value = freshValue()
      const filler = new SecretFiller(new Map<string, ResolvedSecret>([['password', { value }]]), declared([...appOrigins, bundle]), redactor)
      const { answer, events, sent } = await fillThroughParent(fake, app, filler, redactor)

      assert.equal(answer.ok, true, answer.ok ? '' : answer.failure.message)
      assert.equal(fake.app.find('password-field').text === value, true, 'the field holds the value the parent typed')
      assert.equal(inputRequests(fake).length > 0, true, 'the fill sent input to the executor')
      const action = events.find((event) => event.type === 'action.completed')
      assert.equal(action?.type === 'action.completed' ? action.secret : undefined, 'password', 'the fill is recorded by the secret it typed')
      assert.equal(action?.type === 'action.completed' ? action.valueLength : undefined, undefined, 'and never by the length of the text')
      assert.equal(JSON.stringify(events).includes(value), false, 'no event holds the value')
      assert.equal(sent.includes(value), false, 'nothing the child is sent holds the value')
    })

    test(`${platform}: a secret is refused, before its value is read, for an app whose bundle id secretOrigins does not name`, async (t) => {
      for (const origins of [[...appOrigins], [...appOrigins, bundle === phoneBundle ? deskBundle : phoneBundle]]) {
        const { fake, redactor } = await openWithRedactor(t, platform, screen)
        let reads = 0
        const value = freshValue()
        const source: ResolvedSecret = { read: async () => { reads += 1; return value } }
        const filler = new SecretFiller(new Map([['password', source]]), declared(origins), redactor)
        const { answer, events, sent } = await fillThroughParent(fake, app, filler, redactor)

        assert.equal(answer.ok ? undefined : answer.failure.class, 'not_actionable')
        const named = origins.filter((origin) => !origin.includes('://'))
        const permitted = named.length === 0 ? 'no native app, since secretOrigins names no bundle id for it' : named.join(', ')
        assert.equal(answer.ok ? undefined : answer.failure.message, `Refused: R1 secret-stays-out\nRetest did not type the secret "password": the app is ${bundle}, and it may be typed only into ${permitted}.\nAdd the app's bundle id to secretOrigins if it belongs there.`)
        assert.deepEqual(answer.ok ? undefined : answer.failure.details, { bundleId: bundle, rule: 'R1' })
        assert.equal(reads, 0, 'the function source was never called')
        assert.deepEqual(inputRequests(fake), [], 'no input reached the executor')
        assert.equal(fake.app.find('password-field').text, '')
        assert.equal(events.find((event) => event.type === 'action.failed')?.type, 'action.failed')
        assert.equal(sent.includes(value), false)
      }
    })
  }

  test('the native page refuses a resolved secret fill that names another app, and sends nothing', async (t) => {
    const fake = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    const page = new NativePageAdapter(fake.interaction)
    assert.equal(page.bundleId, phoneBundle)
    for (const allowedOrigins of [undefined, [deskBundle], ['http://127.0.0.1:4310']]) {
      const answer = await page.execute({ kind: 'fill', locator: password, value: 'withheld-value', secret: 'password', ...(allowedOrigins === undefined ? {} : { allowedOrigins }) }, 2000)
      assert.equal(answer.ok ? undefined : answer.failure.class, 'unsupported')
      assert.equal(answer.ok ? undefined : answer.failure.message, `Retest typed no secret into ${phoneBundle}: a secret reaches a native app only after Retest has checked that secretOrigins names its bundle id.`)
    }
    assert.deepEqual(fake.app.requests, [], 'the executor received nothing')
  })

  const target: LoadedNativeTarget = { name: 'phone', platform: 'ios-simulator', appPath: '/fixture/TaskPhone.app', device: 'iPhone 17', runtime: '26.5' }
  const need: ResourceNeed = { kind: 'device', name: 'iPhone 17 on 26.5', key: 'native-device', apps: ['phone'] }

  const lease = (): ResourceLease =>
    new ResourceLease({ request: { attemptId: 'attempt', holder: 'test', scope: 'run', position: 0, needs: [need], pastLeaseMs: 2000, releaseWithinMs: 2000, locks: new SharedLocks(), resources: new SharedLocks() }, locks: undefined, resources: undefined, sessions: undefined })

  function runtimeOver(fake: FakeInteraction, handover: (() => { readonly client: ExecutorClient }) | undefined, port = 1): NativePoolRuntime {
    const identity = fake.session.identity.runtime
    if (identity.kind === 'web') throw new Error('expected a native runtime')
    return {
      identity,
      execution: fake.session.execution,
      bundle: { appPath: target.appPath, bundleId: fake.app.bundleId, executable: 'TaskPhone', sha256: 'a'.repeat(64), platforms: ['iPhoneSimulator'] },
      port,
      connected: true,
      onDisconnect: () => () => undefined,
      openSession: async () => (handover === undefined ? { ok: true, session: fake.session } : { ok: true, session: fake.session, ...handover(), executor: fake.executor }),
      close: async () => undefined,
    }
  }

  function pool(runtime: NativePoolRuntime): NativePool {
    const start: StartNative = async () => ({ ok: true, value: { runtime, close: async () => undefined } })
    return new NativePool({ logFolder: () => '/unused', setupMs: 2000, cleanupMs: 2000, signal: new AbortController().signal, hiddenVariables: [], redact: (text) => text, onLost: () => undefined, start })
  }

  async function decoyExecutor(t: TestContext): Promise<{ readonly port: number; readonly asked: string[] }> {
    const asked: string[] = []
    const server = createServer((request, response) => {
      asked.push(`${request.method ?? 'GET'} ${request.url ?? ''}`)
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ value: { ready: true }, sessionId: 'another-session' }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const address = server.address()
    if (address === null || typeof address !== 'object') throw new Error('the decoy has no port')
    return { port: address.port, asked }
  }

  test('the native pool drives the executor session the runtime handed over and asks no executor for its active session', async (t) => {
    const fake = await openFake(t, { platform: 'ios-simulator', launch: false, screen: () => [{ type: 'StaticText', identifier: 'state', label: 'Open' }] })
    const decoy = await decoyExecutor(t)
    const natives = pool(runtimeOver(fake, () => ({ client: new ExecutorClient({ executor: 'webdriveragent', host: '127.0.0.1', port: 1 }) }), decoy.port))
    const ready = await natives.ensure('phone', target, { runId: 'run', testId: 'test', attemptId: 'attempt', app: 'phone' }, lease())
    assert.equal(ready.ok, true, ready.ok ? '' : ready.failure.message)
    if (!ready.ok) return
    const page = await ready.value.browser.newPage({}, 2000)
    const answer = await page.execute({ kind: 'observe', locator: { by: 'testId', value: 'state' } }, 2000)
    assert.equal(answer.ok && answer.kind === 'observe' ? answer.observation.text : null, 'Open')
    assert.deepEqual(decoy.asked, [], 'the pool never asked the executor which session is active')
    assert.equal(fake.app.on('GET /status').length, 0)
    assert.equal(fake.app.requests.some((request) => request.path.includes(`/session/${fake.app.sessionId}/`)), true, 'requests went to the session the runtime opened')
    assert.deepEqual(await natives.close(), [])
  })

  test('the native pool opens no interaction session on a runtime that hands over no executor session', async (t) => {
    const fake = await openFake(t, { platform: 'ios-simulator', launch: false, screen: () => [] })
    const decoy = await decoyExecutor(t)
    const natives = pool(runtimeOver(fake, undefined, decoy.port))
    const refused = await natives.ensure('phone', target, { runId: 'run', testId: 'test', attemptId: 'attempt', app: 'phone' }, lease())
    assert.equal(refused.ok ? undefined : refused.failure.class, 'setup_failed')
    assert.equal(refused.ok ? undefined : refused.failure.message, 'The native runtime did not hand over the executor session it opened for the app, and Retest attaches to no other.')
    assert.deepEqual(decoy.asked, [], 'nothing attached by asking the executor')
    assert.equal(fake.app.on('launch').length, 0)
    assert.deepEqual(await natives.close(), [])
  })
})

// ---------------------------------------------------------------------------
// Native wiring: frame sources, resource leases, launch validation, lanes, stale refs
// ---------------------------------------------------------------------------

describe('native runner wiring', () => {
  const owner = { runId: 'run', testId: 'test', attemptId: 'attempt', app: 'phone' }
  const target: LoadedNativeTarget = { name: 'phone', platform: 'ios-simulator', appPath: '/fixture/TaskPhone.app', device: 'iPhone 17', runtime: '26.5' }
  const need: ResourceNeed = { kind: 'device', name: 'iPhone 17 on 26.5', key: 'native-device', apps: ['phone'] }
  const budgets = { collection: 2000, setup: 2000, action: 2000, assertion: 2000, navigation: 2000, cleanup: 2000, test: 5000 }

  for (const platform of ['ios-simulator', 'macos'] as const) {
    test(`the ${platform} runner page delegates a fresh native recording source with its identity`, async (t) => {
      const fake = await openFake(t, { platform, screen: () => [] })
      const { testId, attemptId, app } = fake.session.identity.owner
      const identity: RecordIdentity = { testId, attemptId, app, sessionId: fake.session.sessionId }
      const requestsBefore = fake.app.requests.length
      const delegated: RecordIdentity[] = []
      const sources: ReturnType<typeof fake.interaction.frameSource>[] = []
      const open = fake.interaction.frameSource.bind(fake.interaction)
      fake.interaction.frameSource = (record) => {
        delegated.push(record)
        const source = open(record)
        sources.push(source)
        return source
      }
      const page = new NativePageAdapter(fake.interaction)
      assert.equal(typeof page.frameSource, 'function', 'recorded native runs must receive the session frame hook')
      assert.ok(page.frameSource)
      const first = page.frameSource(identity)
      const second = page.frameSource(identity)
      assert.deepEqual(delegated, [identity, identity])
      assert.equal(first, sources[0])
      assert.equal(second, sources[1])
      assert.notEqual(first, second, 'resuming after withheld pixels must open a fresh source')
      assert.deepEqual(first.identity, identity)
      assert.equal(first.name, platform === 'macos' ? 'window-crop' : 'simulator-display')
      assert.equal(first.availability().available, true)
      assert.equal(fake.app.requests.length, requestsBefore, 'opening the hook sends no request to the app')
    })
  }

  function lease(needs: readonly ResourceNeed[]): ResourceLease {
    return new ResourceLease({ request: { attemptId: 'attempt', holder: 'test', scope: 'run', position: 0, needs, pastLeaseMs: 2000, releaseWithinMs: 2000, locks: new SharedLocks(), resources: new SharedLocks() }, locks: undefined, resources: undefined, sessions: undefined })
  }

  test('the native pool refuses startup without the matching acquired resource', async () => {
    let starts = 0
    const pool = new NativePool({ logFolder: () => '/unused', setupMs: 2000, cleanupMs: 2000, signal: new AbortController().signal, hiddenVariables: [], redact: (text) => text, onLost: () => undefined, start: async () => { starts++; return { ok: false, failure: { class: 'setup_failed', message: 'unused' } } } })
    const refused = await pool.ensure('phone', target, owner, lease([]))
    assert.equal(refused.ok, false)
    assert.equal(starts, 0)
    assert.deepEqual(await pool.close(), [])
  })

  test('acquisition precedes native startup, launch follows session setup, and release waits for shutdown', async (t) => {
    const order: string[] = []
    const endings: string[] = []
    const fake = await openFake(t, { platform: 'ios-simulator', launch: false, screen: () => [{ type: 'StaticText', identifier: 'state', label: 'Open' }] })
    const closed = Promise.withResolvers<void>()
    const runtime: NativePoolRuntime = {
      identity: fake.session.identity.runtime.kind === 'web' ? (() => { throw new Error('expected native') })() : fake.session.identity.runtime,
      execution: fake.session.execution,
      bundle: { appPath: '/fixture/TaskPhone.app', bundleId: fake.app.bundleId, executable: 'TaskPhone', sha256: 'a'.repeat(64), platforms: ['iPhoneSimulator'] },
      port: 0, connected: true, onDisconnect: () => () => undefined,
      openSession: async () => ({ ok: true, session: fake.session }), close: async () => undefined,
    }
    const start: StartNative = async (_target, context) => {
      order.push('start')
      assert.deepEqual(context.tools.hiddenVariables, ['WITHHELD'])
      assert.equal(context.redact('sensitive'), '{{redacted}}')
      assert.equal(fake.app.on('launch').length, 0)
      return { ok: true, value: { runtime, close: async () => { order.push('close'); await closed.promise } } }
    }
    const pool = new NativePool({ logFolder: () => '/unused', setupMs: 2000, cleanupMs: 2000, signal: new AbortController().signal, hiddenVariables: ['WITHHELD'], redact: (text) => text === 'sensitive' ? '{{redacted}}' : text, onLost: () => undefined, onEnded: (browser) => endings.push(browser.owner.app), start, interact: async () => ({ ok: true, value: fake.interaction }) })
    const acquired = await acquireResources({ attemptId: 'attempt', holder: 'test', scope: 'run', position: 0, needs: [need], pastLeaseMs: 2000, releaseWithinMs: 2000, locks: new SharedLocks(), resources: new SharedLocks(), onAcquired: () => order.push('acquired') }, new Promise(() => undefined))
    assert.equal(acquired.ok, true)
    if (!acquired.ok) return
    const ready = await pool.ensure('phone', target, owner, acquired.lease)
    assert.equal(ready.ok, true, ready.ok ? '' : ready.failure.message)
    if (!ready.ok) return
    assert.deepEqual(order, ['acquired', 'start'])
    assert.equal(fake.app.running, false, 'opening and installing do not launch the app')
    const page = await ready.value.browser.newPage({}, 2000)
    assert.equal(fake.app.running, true)
    const answer = await page.execute({ kind: 'observe', locator: { by: 'testId', value: 'state' } }, 2000)
    assert.equal(answer.ok && answer.kind === 'observe' ? answer.observation.text : null, 'Open')
    let free = false
    const release = partFree(need, new Map([['phone', pool.held(ready.value.browser)]]))?.then(() => { free = true })
    await nextTurn()
    assert.equal(free, false)
    closed.resolve()
    await release
    assert.equal(fake.app.running, false)
    assert.equal(free, true)
    assert.deepEqual(endings, ['phone'])
    assert.deepEqual(await pool.close(), [])
    await acquired.lease.release({ whenFree: () => undefined, giveBackSessions: () => true, ending: false })
  })

  test('native launch validation refuses owned switches and malformed settings without quoting values', () => {
    for (const launch of [{ arguments: ['--remote-debugging-port=sensitive'] }, { environment: { NODE_OPTIONS: 'sensitive' } }, { arguments: ['ok', { value: 'sensitive' }] }, { environment: 'sensitive' }]) {
      const result = validateConfig({ apps: { phone: { platform: target.platform, appPath: target.appPath, device: target.device, runtime: target.runtime, ...launch } } }, '/work/retest.config.ts')
      assert.equal(result.ok, false)
      if (!result.ok) assert.ok(!result.failure.message.includes('sensitive'))
    }
  })

  test('the runner native session refuses changed launch settings and records an unexpected app end', async (t) => {
    const fake = await openFake(t, { platform: 'ios-simulator', launch: false, screen: () => [] })
    const session = new BoundNativeInteractionSession({ session: fake.session, client: new ExecutorClient({ executor: 'webdriveragent', host: '127.0.0.1', port: 1 }), executor: fake.executor, redact: (text) => text, processes: async () => ({ ok: true, running: fake.app.running, pids: fake.app.running ? [fake.app.pid] : [] }) }, { arguments: [], environment: {} })
    const refused = await session.launch(2000, undefined, { arguments: ['sensitive'], environment: {} })
    assert.equal(refused.result.ok ? undefined : refused.result.failure.class, 'unsupported')
    assert.equal(refused.input, 'not_sent')
    assert.equal(fake.app.on('launch').length, 0)
    assert.ok(!JSON.stringify(refused).includes('sensitive'))
    assert.equal((await session.launch(2000, undefined, { arguments: [], environment: {} })).result.ok, true)
    assert.deepEqual(await session.appState(2000), { ok: true, state: 'foreground', endedUnexpectedly: false })
    fake.app.running = false
    assert.deepEqual(await session.appState(2000), { ok: true, state: 'not_running', endedUnexpectedly: true })
    await session.dispose(2000)
  })

  test('parent native checks preserve failure, selected state and identity against a forged verdict', async (t) => {
    const fake = await openFake(t, { platform: 'ios-simulator', screen: () => [{ type: 'Button', identifier: 'task', label: 'Open', selected: false, frame: { x: 20, y: 100, width: 120, height: 40 } }] })
    const page = new NativePageAdapter(fake.interaction)
    const process = new ScriptedProcess()
    const events: EventBody[] = []
    const running = new RunningTest({ process, pages: new Map([['phone', page]]), testId: 'test', attemptId: 'attempt', timeouts: budgets, emit: (event) => events.push(event) })
    const report = running.run()
    const send = (id: number, command: PageCommand) => { process.deliver({ type: 'command', ...process.scope, id, app: 'phone', command, timeoutMs: 2000 }); return process.answer(id) }
    const recipe = { by: 'testId', value: 'task' } as const
    const observed = await send(1, { kind: 'observe', locator: recipe })
    assert.equal(observed.ok && observed.kind === 'observe' ? observed.sessionId : undefined, 'attempt:phone')
    if (!observed.ok || observed.kind !== 'observe') throw new Error('no observation')
    process.deliver({ type: 'event', event: { type: 'assertion.passed', testId: 'test', attemptId: 'attempt', session: 'phone', observationId: observed.observationId, sessionId: observed.sessionId, locator: recipe, matcher: 'toBeSelected', check: { matcher: 'toBeSelected' }, attempts: 1, expected: null, actual: null, durationMs: 1 } })
    process.deliver({ type: 'test-finished', testId: 'test', attemptId: 'attempt', status: 'passed', assertionCount: 1, durationMs: 0 })
    const ended = await report
    assert.equal(ended.observed?.[0]?.class, 'check_failed')
    assert.match(ended.observed?.[0]?.message ?? '', /task.*not selected/)
    const failed = events.find((event) => event.type === 'assertion.failed')
    assert.equal(failed?.type === 'assertion.failed' ? failed.sessionId : undefined, 'attempt:phone')
    const look = events.find((event) => event.type === 'observation')
    assert.equal(look?.type === 'observation' ? look.native?.selected : undefined, false)
    for (const [index, event] of events.entries()) assert.equal(parse(retestEventSchema, { schemaVersion: 1, runId: 'run', sequence: index + 1, time: new Date().toISOString(), elapsedMs: 1, origin: 'parent', ...event }).ok, true)
    running.close()
  })

  test('forged web actions and native secret input reach no executor input route', async (t) => {
    const fake = await openFake(t, { platform: 'ios-simulator', screen: () => [{ type: 'TextField', identifier: 'account', text: '' }] })
    const page = new NativePageAdapter(fake.interaction)
    const refused = await page.execute({ kind: 'goto', url: 'https://example.test/' }, 2000)
    assert.equal(refused.ok ? undefined : refused.failure.class, 'unsupported')
    const fill = await page.execute({ kind: 'fill', locator: { by: 'testId', value: 'account' }, value: 'withheld', secret: 'credential' }, 2000)
    assert.equal(fill.ok ? undefined : fill.failure.class, 'unsupported')
    assert.equal(fake.app.requests.length, 0)
  })

  test('native execution records retain the app, operating system, executor pin and Xcode', async (t) => {
    const fake = await openFake(t, { platform: 'ios-simulator', launch: false, screen: () => [] })
    const record = { configuration: { sha256: 'a'.repeat(64), settings: { apps: {}, timeouts: budgets, locks: [], diagnostics: { capture: false, limits: {} } } }, runtime: { retest: 'test', node: process.version, platform: process.platform }, sessions: [{ app: 'phone', sessionId: 'attempt:phone', engine: 'ios-simulator', product: 'TaskPhone', version: '1', resource: 'device', native: fake.session.execution }], startingState: [{ app: 'phone', browserStorage: 'none', backendData: 'external', native: { appData: 'reset', keychain: 'reset', boundary: 'fresh simulator', notIsolated: ['backend'] } }] }
    const parsed = parse(executionRecordSchema, record)
    assert.equal(parsed.ok, true, parsed.ok ? '' : JSON.stringify(parsed.issues))
    if (parsed.ok) assert.deepEqual(parsed.value.sessions[0]?.native, fake.session.execution)
    const { browserStorage: _storage, ...withoutStorage } = record.startingState[0] ?? { browserStorage: 'none' }
    assert.equal(parse(executionRecordSchema, { ...record, startingState: [withoutStorage] }).ok, false)
  })

  test('an uncertain native start keeps its resource reserved and reports cleanup uncertainty', async () => {
    let starts = 0
    const pool = new NativePool({ logFolder: () => '/unused', setupMs: 2000, cleanupMs: 2000, signal: new AbortController().signal, hiddenVariables: [], redact: (text) => text, onLost: () => undefined, start: async () => { starts++; throw new Error('start lost its answer') } })
    assert.equal((await pool.ensure('phone', target, owner, lease([need]))).ok, false)
    let free = false
    void pool.heldApp('attempt', 'phone')?.whenFree?.().then(() => { free = true })
    await nextTurn()
    assert.equal(free, false)
    const secondNeed = { ...need, apps: ['other'] }
    assert.equal((await pool.ensure('other', target, { ...owner, app: 'other' }, lease([secondNeed]))).ok, false)
    assert.equal(starts, 1, 'an uncertain start is never followed by another runtime on that resource')
    assert.match((await pool.close())[0]?.message ?? '', /could not prove.*ended/)
  })

  test('a native start that proves it launched nothing releases its held part', async () => {
    const pool = new NativePool({ logFolder: () => '/unused', setupMs: 2000, cleanupMs: 2000, signal: new AbortController().signal, hiddenVariables: [], redact: (text) => text, onLost: () => undefined, start: async () => ({ ok: false, idle: true, failure: { class: 'setup_failed', message: 'no launch' } }) })
    assert.equal((await pool.ensure('phone', target, owner, lease([need]))).ok, false)
    const free = partFree(need, new Map([['phone', pool.heldApp('attempt', 'phone') ?? {}]]))
    assert.ok(free !== undefined)
    await free
    assert.deepEqual(await pool.close(), [])
  })

  test('native cancellation preserves a dispatched unknown outcome and prevents another action', async (t) => {
    const fake = await openFake(t, { platform: 'ios-simulator', screen: () => [{ type: 'Button', identifier: 'save', label: 'Save', frame: { x: 20, y: 100, width: 120, height: 40 } }] })
    const route = 'POST /session/:session/element/:element/click'
    fake.app.behaviours.set(route, { hang: true })
    const page = new NativePageAdapter(fake.interaction)
    const child = new ScriptedProcess()
    const events: EventBody[] = []
    const running = new RunningTest({ process: child, pages: new Map([['phone', page]]), testId: 'test', attemptId: 'attempt', timeouts: budgets, emit: (event) => events.push(event) })
    const report = running.run()
    child.deliver({ type: 'command', ...child.scope, id: 1, app: 'phone', command: { kind: 'tap', locator: { by: 'testId', value: 'save' } }, timeoutMs: 2000 })
    const deadline = new Deadline(2000)
    while (fake.app.on(route).length === 0 && !deadline.expired) await pause(1)
    assert.equal(fake.app.on(route).length, 1, 'the executor received the request before revocation')
    running.revoke({ class: 'interrupted', message: 'stopped by the parent' }, 0)
    await report
    await running.settle(2000)
    await fake.interaction.reconcile(2000)
    assert.equal(fake.interaction.unknownOutcomes.length, 1)
    const outcome = fake.interaction.unknownOutcomes[0]
    assert.equal(outcome?.source === 'input' ? outcome.outcome.input : undefined, 'unknown')
    assert.equal(outcome?.source === 'input' ? outcome.outcome.route : undefined, route)
    assert.equal(page.recordedOutcomes[0]?.input, 'unknown')
    assert.equal(page.recordedOutcomes[0]?.generation, 1)
    const refused = await page.execute({ kind: 'tap', locator: { by: 'testId', value: 'save' } }, 2000)
    assert.equal(refused.ok, false)
    assert.equal(fake.app.on(route).length, 1, 'a dispatch that may have gone is never resent')
    assert.equal(events.filter((event) => event.type === 'action.failed').length, 1)
    running.close()
  })

  test('native assertions reject a reference from a launch that ended', async (t) => {
    const fake = await openFake(t, { platform: 'ios-simulator', screen: () => [{ type: 'StaticText', identifier: 'state', label: 'Open' }] })
    const child = new ScriptedProcess()
    const events: EventBody[] = []
    const running = new RunningTest({ process: child, pages: new Map([['phone', new NativePageAdapter(fake.interaction)]]), testId: 'test', attemptId: 'attempt', timeouts: budgets, emit: (event) => events.push(event) })
    const report = running.run()
    const recipe = { by: 'testId', value: 'state' } as const
    child.deliver({ type: 'command', ...child.scope, id: 1, app: 'phone', command: { kind: 'observe', locator: recipe }, timeoutMs: 2000 })
    const answer = await child.answer(1)
    if (!answer.ok || answer.kind !== 'observe') throw new Error('no native observation')
    await fake.interaction.terminate(2000)
    child.deliver({ type: 'event', event: { type: 'assertion.passed', testId: 'test', attemptId: 'attempt', session: 'phone', observationId: answer.observationId, sessionId: answer.sessionId, locator: recipe, matcher: 'toHaveText', check: { matcher: 'toHaveText', text: 'Open' }, attempts: 1, expected: null, actual: null, durationMs: 1 } })
    child.deliver({ type: 'test-finished', testId: 'test', attemptId: 'attempt', status: 'passed', assertionCount: 1, durationMs: 0 })
    const ended = await report
    assert.equal(ended.observed?.[0]?.details?.['stale'], true)
    assert.equal(events.filter((event) => event.type === 'assertion.passed').length, 0)
    running.close()
  })

  test('bundle destinations are native secret origins; a web-only config still requires HTTP origins', () => {
    const value = { secrets: { password: { env: 'WITHHELD' } }, secretOrigins: { password: ['dev.retest.fixtures.taskphone'] } }
    const native = validateConfig({ ...value, apps: { phone: { platform: target.platform, appPath: target.appPath, device: target.device, runtime: target.runtime } } }, '/work/retest.config.ts')
    assert.equal(native.ok, true, native.ok ? '' : native.failure.message)
    if (native.ok) assert.deepEqual(native.config.secrets.get('password')?.origins, ['dev.retest.fixtures.taskphone'])
    const web = validateConfig({ ...value, apps: { web: { browser: 'chrome' } } }, '/work/retest.config.ts')
    assert.equal(web.ok, false)
  })

  test('the parent refuses a forged second action or look while native input is in flight', async (t) => {
    const fake = await openFake(t, { platform: 'ios-simulator', screen: () => [{ type: 'Button', identifier: 'save', label: 'Save', frame: { x: 20, y: 100, width: 120, height: 40 } }] })
    const route = 'POST /session/:session/element/:element/click'
    fake.app.behaviours.set(route, { delayMs: 100 })
    const child = new ScriptedProcess()
    const running = new RunningTest({ process: child, pages: new Map([['phone', new NativePageAdapter(fake.interaction)]]), testId: 'test', attemptId: 'attempt', timeouts: budgets, emit: () => undefined })
    const report = running.run()
    const locator = { by: 'testId', value: 'save' } as const
    child.deliver({ type: 'command', ...child.scope, id: 1, app: 'phone', command: { kind: 'tap', locator }, timeoutMs: 2000 })
    const deadline = new Deadline(2000)
    while (fake.app.on(route).length === 0 && !deadline.expired) await pause(1)
    assert.equal(fake.app.on(route).length, 1)
    for (const [id, kind] of [[2, 'tap'], [3, 'observe']] as const) {
      child.deliver({ type: 'command', ...child.scope, id, app: 'phone', command: { kind, locator }, timeoutMs: 2000 })
      const answer = await child.answer(id)
      assert.equal(answer.ok ? undefined : answer.failure.class, 'concurrent_commands')
    }
    assert.equal((await child.answer(1)).ok, true)
    child.deliver({ type: 'test-finished', testId: 'test', attemptId: 'attempt', status: 'passed', assertionCount: 0, durationMs: 0 })
    assert.deepEqual((await report).observed?.map((problem) => problem.class), ['concurrent_commands', 'concurrent_commands'])
    assert.equal(fake.app.on(route).length, 1)
    running.close()
  })
})

// ---------------------------------------------------------------------------
// Native secure-field pixel branches and read-back failure handling
// ---------------------------------------------------------------------------

describe('native secure-field capture branches', nativeApps, () => {
  const fields = ['secure', 'plain', 'unreadable'] as const

  for (const nativeWithholding of [undefined, false, true]) {
    test(`native secure/plain/unreadable entries with withholding ${nativeWithholding ?? 'default'} record their pixel branches and preserve required failures`, async (t) => {
      const value = randomBytes(18).toString('hex')
      let launchIndex = 0
      const requestStarts: number[] = []
      const run = await standInRun(t, {
        configFields: `${nativeWithholding === undefined ? '' : `recording: { nativeWithholding: ${nativeWithholding} }, `}secrets: { password: env('RETEST_UNIT_PRIVATE') }, secretOrigins: { password: ['dev.retest.fixtures.taskphone'] }`,
        secretEnvironment: { RETEST_UNIT_PRIVATE: value },
        screen: (app) => {
          app.behaviours.clear()
          app.windowHidden = false
          const field = fields[launchIndex++]
          assert.ok(field !== undefined)
          requestStarts.push(app.requests.length)
          return phoneSignIn().map((element) => element.identifier !== 'password-field' ? element : {
            ...element,
            ...(field === 'plain' ? { type: 'TextField' } : {}),
            ...(field === 'unreadable' ? { omit: ['type'] } : {}),
          })
        },
        tests: `import { expect, secret, test } from '@rehearsal-labs/retest'\n${fields.map((field) => `
          test('required wrong state ${field}', { apps: ['phone'] }, async ({ phone }) => {
            await phone.getByTestId('password-field').fill(secret('password'))
            expect(1).toBe(2)
          })`).join('\n')}`,
      })
      const results = run.result.files.flatMap((file) => file.tests)
      assert.equal(run.result.exitCode, 1)
      assert.equal(results.length, fields.length)
      for (const [index, field] of fields.entries()) {
        const result = results[index]
        assert.ok(result !== undefined, field)
        assert.equal(result.status, 'failed', field)
        assert.equal(result.failure?.class, 'check_failed', field)
        const events = run.events.filter((event) => 'attemptId' in event && event.attemptId === result.attemptId)
        const withheld = nativeWithholding === true && field !== 'secure'
        const entries = events.filter((event) => event.type === 'capture.native_entry')
        assert.equal(entries.length, 1, field)
        const entry = entries[0]
        assert.ok(entry?.type === 'capture.native_entry', field)
        assert.equal(entry.nativeField, field, field)
        assert.equal(entry.branch, field === 'secure' ? 'typed into a secure field' : field === 'plain' ? `typed into a plain field, pixels ${withheld ? 'withheld' : 'kept'}` : `field type unreadable, pixels ${withheld ? 'withheld' : 'kept'}`, field)
        assert.equal(events.filter((event) => event.type === 'capture.withheld').length, withheld ? 1 : 0, field)
        const masked = events.filter((event) => event.type === 'capture.masked_entry')
        assert.equal(masked.length, field === 'secure' ? 1 : 0, field)
        if (field === 'secure') assert.equal(masked[0]?.readBack, 'length_matched')
        assert.equal(events.filter((event) => event.type === 'evidence.captured').length, withheld ? 0 : 1, field)
        assert.equal(events.filter((event) => event.type === 'capture.resumed').length, withheld ? 1 : 0, field)
        const completed = events.find((event) => event.type === 'action.completed' && event.command === 'fill')
        assert.ok(completed?.type === 'action.completed', field)
        const slice = run.app.requests.slice(requestStarts[index], requestStarts[index + 1])
        assert.equal(slice.filter((request) => request.route === 'POST /session/:session/wda/keys' && request.body.includes(value)).length, 1, `${field}: the secret was typed once`)
      }
      assert.equal(JSON.stringify(run.result).includes(value), false)
      assert.equal(JSON.stringify(run.events).includes(value), false)
    })
  }

  const problems = ['type-changed', 'missing-value', 'unknown-input'] as const

  for (const nativeWithholding of [undefined, true]) {
    test(`native secure read-back failures with withholding ${nativeWithholding ?? 'default'} preserve failures and keep selected pixels`, async (t) => {
      const value = randomBytes(18).toString('hex')
      let launchIndex = 0
      const requestStarts: number[] = []
      const run = await standInRun(t, {
        configFields: `${nativeWithholding === undefined ? '' : 'recording: { nativeWithholding: true }, '}secrets: { password: env('RETEST_UNIT_PRIVATE') }, secretOrigins: { password: ['dev.retest.fixtures.taskphone'] }`,
        secretEnvironment: { RETEST_UNIT_PRIVATE: value },
        screen: (app) => {
          app.behaviours.clear()
          app.windowHidden = false
          const problem = problems[launchIndex++]
          assert.ok(problem !== undefined)
          requestStarts.push(app.requests.length)
          const route = problem === 'unknown-input' ? 'POST /session/:session/wda/keys' : 'GET /session/:session/source'
          const react = (): void => {
            if (problem === 'unknown-input' && app.requests.at(-1)?.body.includes(value)) app.behaviours.set(route, { drop: true })
            else if (problem !== 'unknown-input' && app.find('password-field').text) {
              if (problem === 'type-changed') app.find('password-field').type = 'TextField'
              else app.find('password-field').omit = ['value']
            } else app.once(route, react)
          }
          app.once(route, react)
          return phoneSignIn()
        },
        tests: `import { secret, test } from '@rehearsal-labs/retest'\n${problems.map((problem) => `
          test('requires confirmed secret input ${problem}', { apps: ['phone'] }, async ({ phone }) => {
            await phone.getByTestId('password-field').fill(secret('password'))
            throw new Error('failed input must stop the body')
          })`).join('\n')}`,
      })
      assert.notEqual(run.result.exitCode, 0)
      const results = run.result.files.flatMap((file) => file.tests)
      assert.equal(results.length, problems.length)
      for (const [index, problem] of problems.entries()) {
        const result = results[index]
        assert.ok(result !== undefined, problem)
        const events = run.events.filter((event) => 'attemptId' in event && event.attemptId === result.attemptId)
        const failed = events.find((event) => event.type === 'action.failed' && event.command === 'fill')
        assert.ok(failed?.type === 'action.failed', problem)
        assert.equal(failed.failure.class, problem === 'unknown-input' ? 'outcome_unknown' : 'not_actionable', problem)
        assert.equal(events.filter((event) => event.type === 'capture.masked_entry').length, 0, `${problem}: failed input supplies no masked read-back proof`)
        assert.equal(events.filter((event) => event.type === 'capture.withheld').length, 0, problem)
        const entry = events.find((event) => event.type === 'capture.native_entry')
        assert.ok(entry?.type === 'capture.native_entry', problem)
        assert.equal(entry.branch, 'typed into a secure field', problem)
        assert.equal(events.filter((event) => event.type === 'evidence.captured').length, problem === 'unknown-input' ? 0 : 1, problem)
        assert.equal(events.some((event) => event.type === 'evidence.failed' && event.message.includes('withheld')), false, problem)
        assert.equal(events.filter((event) => event.type === 'capture.resumed').length, 0, problem)
        const slice = run.app.requests.slice(requestStarts[index], requestStarts[index + 1])
        assert.equal(slice.filter((request) => request.route === 'POST /session/:session/wda/keys' && request.body.includes(value)).length, 1, problem)
      }
      assert.equal(JSON.stringify(run.result).includes(value), false)
      assert.equal(JSON.stringify(run.events).includes(value), false)
    })
  }
})

// ---------------------------------------------------------------------------
// Native withholding & clearance resume conditions
// ---------------------------------------------------------------------------

describe('native secret capture withholding and resume', nativeApps, () => {
  type WithholdState = 'focused' | 'unmasked' | 'secure-unmasked' | 'masked' | 'empty' | 'unread' | 'tree-unread' | 'window-gone' | 'field-gone' | 'disabled'

  async function runStates(t: TestContext, states: readonly WithholdState[], nativeWithholding: boolean): Promise<void> {
    const secretValue = randomBytes(18).toString('hex')
    let launchIndex = 0
    const run = await standInRun(t, {
      configFields: `recording: { nativeWithholding: ${nativeWithholding} }, secrets: { password: env('RETEST_UNIT_PRIVATE') }, secretOrigins: { password: ['dev.retest.fixtures.taskphone'] }`,
      secretEnvironment: { RETEST_UNIT_PRIVATE: secretValue },
      screen: (app) => {
        app.behaviours.clear()
        app.windowHidden = false
        const state = states[launchIndex++]
        assert.ok(state !== undefined)
        const fields = phoneSignIn()
        const password = fields.find((field) => field.identifier === 'password-field')
        assert.ok(password)
        password.type = 'TextField'
        const button = fields.find((field) => field.identifier === 'sign-in-button')
        assert.ok(button)
        button.onClick = (current) => {
          if (!current.find('password-field').text) return
          if (state === 'focused') return
          current.focused = undefined
          current.keyboardShown = false
          if (state !== 'unmasked') current.find('password-field').type = 'SecureTextField'
          if (state === 'unread') current.behaviours.set('GET /session/:session/element/:element/attribute/:name', { error: 'unknown error' })
          if (state === 'tree-unread') current.behaviours.set('GET /session/:session/source', { error: 'unknown error' })
          if (state === 'unmasked') current.find('password-field').type = 'TextField'
          if (state === 'secure-unmasked') {
            const route = 'GET /session/:session/element/:element/attribute/:name'
            const exposeValue = (): void => {
              if (current.requests.at(-1)?.path.endsWith('/attribute/value')) current.behaviours.set(route, { answer: 'visible field text' })
              else current.once(route, exposeValue)
            }
            current.once(route, exposeValue)
          }
          if (state === 'empty') current.find('password-field').text = ''
          if (state === 'field-gone' || state === 'tree-unread' || state === 'disabled') current.elements = current.elements.filter((field) => field.identifier !== 'password-field')
          if (state === 'window-gone') current.windowHidden = true
        }
        return fields
      },
      tests: `import { expect, secret, test } from '@rehearsal-labs/retest'\n${states.map((state) => `
        test('keeps the application failure ${state}', { apps: ['phone'] }, async ({ phone }) => {
          await phone.getByTestId('password-field').fill(secret('password'))
          await phone.getByTestId('sign-in-button').tap()
          expect(1).toBe(2)
        })`).join('\n')}`,
    })
    assert.equal(run.result.exitCode, 1, JSON.stringify(run.result.files.flatMap((file) => file.tests).map((result) => result.failure)))
    const results = run.result.files.flatMap((file) => file.tests)
    assert.equal(results.length, states.length)
    for (const [index, state] of states.entries()) {
      const result = results[index]
      assert.ok(result !== undefined, state)
      assert.equal(result.status, 'failed', state)
      assert.equal(result.failure?.class, 'check_failed', state)
      const events = run.events.filter((event) => 'attemptId' in event && event.attemptId === result.attemptId)
      const early = events.filter((event) => event.type === 'capture.resumed' && event.endedBy !== 'session_ended')
      const allowed = ['masked', 'empty', 'window-gone', 'field-gone'].includes(state)
      assert.equal(early.length, allowed ? 1 : 0, state)
      assert.equal(events.filter((event) => event.type === 'evidence.captured').length, allowed || state === 'disabled' ? 1 : 0, state)
      assert.equal(events.filter((event) => event.type === 'capture.withheld').length, state === 'disabled' ? 0 : 1, state)
      if (allowed) {
        const end = early[0]
        assert.ok(end?.type === 'capture.resumed', state)
        const gone = state === 'window-gone' || state === 'field-gone'
        assert.equal(end.endedBy, gone ? 'field_gone' : state === 'empty' ? 'field_empty' : 'field_masked', state)
        assert.equal(end.reason, gone ? 'the field that received the secret is gone' : 'the field reads back masked', state)
        const fill = events.find((event) => event.type === 'action.completed' && event.command === 'fill')
        assert.ok(fill, state)
        assert.ok(end.elapsedMs >= fill.elapsedMs, state)
      }
    }
    assert.equal(JSON.stringify(run.result).includes(secretValue), false)
    assert.equal(JSON.stringify(run.events).includes(secretValue), false)
  }

  test('withholding enabled clears only proved safe pixels across all clearance states', async (t) => {
    await runStates(t, ['focused', 'unmasked', 'masked', 'empty', 'unread', 'tree-unread', 'window-gone', 'field-gone', 'secure-unmasked'], true)
  })

  test('withholding disabled keeps pixels without withholding', async (t) => {
    await runStates(t, ['disabled'], false)
  })
})
