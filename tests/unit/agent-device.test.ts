import type { TestContext } from 'node:test'
import type { LoadedAgentDeviceTarget } from '../../src/config/loaded.ts'
import type { AgentDeviceInteractionOptions } from '../../src/native/agent-device/interaction.ts'
import type { AgentDeviceAnswer, AgentDeviceHost, AgentDeviceMethod, AgentDevicePort, AgentDeviceStarter } from '../../src/native/agent-device/package.ts'
import type { RequestBounds } from '../../src/native/webdriver-client.ts'
import type { SnapshotNode } from '../../src/native/agent-device/tree.ts'
import type { NativeTree } from '../../src/native/locators.ts'
import type { EventBody } from '../../src/protocol/events.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { LocatorCheckRecord } from '../../src/protocol/locator-checks.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { checkAgentDeviceTarget, checkNativeTarget } from '../../src/cli/install/doctor-rows.ts'
import { AgentDeviceInteraction } from '../../src/native/agent-device/interaction.ts'
import { agentDeviceVersion, loadAgentDevice, shutdownLeftovers } from '../../src/native/agent-device/package.ts'
import { AgentDeviceRuntime } from '../../src/native/agent-device/runtime.ts'
import { androidElementTypes, buildTree, readSnapshot } from '../../src/native/agent-device/tree.ts'
import { observeTree, unsupportedCheck } from '../../src/native/assertions.ts'
import { nativeCapabilities } from '../../src/native/capabilities.ts'
import { endHolder, holdKernelLock } from '../../src/native/desktop-lock.ts'
import { describeElement, identifierOf, locate, textReading, valueReading, visibilityReading } from '../../src/native/locators.ts'
import { systemTools } from '../../src/native/processes.ts'
import { holdsOneLabelNote, locatorCheck, oneLabelNote } from '../../src/protocol/locator-checks.ts'
import { NativePageAdapter } from '../../src/runner/native-pool.ts'
import { RunningTest } from '../../src/runner/running-test.ts'
import { screenshotSource } from '../../src/runner/test-pages.ts'
import { sha256Hex } from '../../src/shared/sha256.ts'
import { unixOnly } from '../support/platform-skip.ts'
import { ScriptedProcess } from '../support/scripted-process.ts'
import { fakeAppBundle, fakeTools } from './native-fake-tools.ts'

// What `doctor` says of a target driven through agent-device, which it reads without starting anything, and what
// takes such a session's failure screenshot.
describe('agent-device doctor checks and screenshot sources', () => {
  const subject = { group: 'phone', subject: "{ platform: 'ios-simulator', driver: 'agent-device' }" }
  const loader = (version: string) => () => Promise.resolve({ module: { startAgentDevice: () => Promise.reject(new Error('doctor starts nothing')) }, version })

  test('doctor names the installed agent-device, the app and on Android the device, or what is missing', { skip: process.platform === 'win32' ? 'agent-device is not built for Windows yet' : false }, async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'retest-doctor-agent-device-'))
    t.after(() => rm(folder, { recursive: true, force: true }))
    const app = join(folder, 'TaskPhone.app')
    await mkdir(app)
    const apk = join(folder, 'app-debug.apk')
    await writeFile(apk, 'PK')
    const ios: LoadedAgentDeviceTarget = { name: 'ios-simulator', platform: 'ios-simulator', appPath: app, device: 'iPhone 17', runtime: '26.5', driver: 'agent-device' }
    const android: LoadedAgentDeviceTarget = { name: 'android', platform: 'android', appPath: apk, package: 'com.example.tasks', device: { serial: 'emulator-5554' }, driver: 'agent-device' }
    const ready = await checkAgentDeviceTarget(subject, ios, loader(agentDeviceVersion))
    assert.deepEqual(ready, { ...subject, ok: true, text: `agent-device ${agentDeviceVersion} is installed, and the app is there; doctor starts neither` })
    // On Android doctor asks agent-device which devices it lists, and boots none.
    const listed = [{ platform: 'android', name: 'Pixel_9', kind: 'emulator', booted: true, identifiers: { serial: 'emulator-5554' } }, { platform: 'android', name: 'proof35', kind: 'emulator', booted: false, identifiers: { serial: 'proof35' } }]
    const lists = () => Promise.resolve({ module: { startAgentDevice: () => Promise.resolve({ client: { devices: { list: () => Promise.resolve(listed) } }, close: () => Promise.resolve({}) }) }, version: agentDeviceVersion })
    const rows = await Promise.all([{ serial: 'emulator-5554' }, { name: 'proof35' }, { serial: 'emulator-5600' }].map((device) => checkAgentDeviceTarget(subject, { ...android, device }, lists)))
    assert.deepEqual(rows.map((row) => row.text), [
      `agent-device ${agentDeviceVersion} is installed, the APK is there, and agent-device lists emulator-5554 as running`,
      `agent-device ${agentDeviceVersion} is installed, the APK is there, and agent-device lists proof35 as an emulator a run boots`,
      'agent-device finds no Android emulator or device with the serial emulator-5600: it lists Pixel_9 (emulator-5554), proof35 (not running).',
    ])
    assert.deepEqual(rows.map((row) => row.ok), [true, true, false])
    const other = await checkAgentDeviceTarget(subject, ios, loader('0.20.0'))
    assert.ok(!other.ok)
    assert.match(other.text, /installed agent-device is 0\.20\.0/)
    const missing = await checkAgentDeviceTarget(subject, { ...ios, appPath: join(folder, 'Missing.app') }, loader(agentDeviceVersion))
    assert.ok(!missing.ok && /No app at/.test(missing.text))
    // A native target's row goes to the agent-device row when the target runs through it.
    const routed = await checkNativeTarget({ app: 'phone', subject: subject.subject, target: android, env: {} }, { loadAgentDevice: lists })
    assert.ok(routed.ok && /APK is there/.test(routed.text))
  })

  test("an iOS session through agent-device is captured from the simulator's display; an Android one by agent-device's screenshot", () => {
    const executor = { name: 'agent-device', version: agentDeviceVersion, package: 'agent-device' } as const
    const app = { bundleId: 'dev.retest.fixtures.taskphone', path: '/TaskPhone.app', sha256: '0'.repeat(64) }
    assert.equal(screenshotSource({ kind: 'ios-simulator', bundleId: app.bundleId, appPath: app.path, device: 'iPhone 17', runtime: 'iOS 26.5', processIds: [], execution: { platform: 'ios-simulator', app, os: { name: 'iOS', version: '26.5', build: '23F77' }, executor } }), 'simulator-display')
    assert.equal(screenshotSource({ kind: 'android', bundleId: 'com.example.tasks', appPath: '/app.apk', device: 'Pixel_9', processIds: [], execution: { platform: 'android', app, os: { name: 'Android', version: '16', build: 'unreported' }, executor } }), 'executor-screen')
    assert.equal(screenshotSource({ kind: 'ios-simulator', bundleId: app.bundleId, appPath: app.path, device: 'iPhone 17', runtime: 'iOS 26.5', processIds: [] }), 'executor-screen', "WebDriverAgent's sessions keep their executor screenshot")
  })
})

// Loading agent-device, the optional peer, and reading what its client answers. The loader is a stand-in, so these run
// whether agent-device is installed or not; a stand-in error carries the code and details agent-device's own errors carry.
describe('agent-device package loading and protocol client', () => {
  class AgentDeviceError extends Error {
    readonly code: string
    readonly details: Record<string, unknown> | undefined
    constructor(code: string, message: string, details?: Record<string, unknown>) {
      super(message)
      this.code = code
      this.details = details
    }
  }

  type Received = { readonly method: string; readonly options: Record<string, unknown> }

  // A module like agent-device's: `startAgentDevice` gives a host whose client answers each call as `answer` says.
  function standIn(answer: (method: string, options: Record<string, unknown>) => Promise<unknown>, received: Received[] = [], report: unknown = { runners: { stopped: [], handedOff: [] }, requests: { drained: 0, abandoned: 0 }, sessions: { closed: 1, failed: 0 }, platformOwners: 'closed', plugins: { disposed: [], failed: [], pending: [] }, providerReleases: { completed: [], pending: [], unknown: [] } }): { readonly module: unknown; readonly started: Record<string, unknown>[] } {
    const started: Record<string, unknown>[] = []
    const group = (name: string, methods: readonly string[]): Record<string, (options: Record<string, unknown>) => Promise<unknown>> =>
      Object.fromEntries(methods.map((method) => [method, (options: Record<string, unknown>) => {
        received.push({ method: `${name}.${method}`, options })
        return answer(`${name}.${method}`, options)
      }]))
    const client = { capture: group('capture', ['snapshot', 'screenshot']), interactions: group('interactions', ['press', 'fill']), apps: group('apps', ['open', 'close']) }
    return {
      started,
      module: {
        startAgentDevice: (options: Record<string, unknown>) => {
          started.push(options)
          return Promise.resolve({ client, clientConfig: {}, close: () => Promise.resolve(report) })
        },
      },
    }
  }

  test('a missing agent-device fails setup naming the release to install; another version is refused by name', async () => {
    const missing = Object.assign(new Error("Cannot find package 'agent-device'"), { code: 'ERR_MODULE_NOT_FOUND' })
    const absent = await loadAgentDevice(() => Promise.reject(missing))
    assert.ok(!absent.ok)
    assert.equal(absent.failure.class, 'setup_failed')
    assert.match(absent.failure.message, new RegExp(`not installed\\. Install it beside Retest with npm install --save-dev agent-device@${agentDeviceVersion.replaceAll('.', '\\.')}`))
    const other = await loadAgentDevice(() => Promise.resolve({ module: standIn(() => Promise.resolve({})).module, version: '0.22.0' }))
    assert.ok(!other.ok)
    assert.match(other.failure.message, /the installed agent-device is 0\.22\.0\. Retest runs only the release it was checked with/)
    const unread = await loadAgentDevice(() => Promise.resolve({ module: {}, version: undefined }))
    assert.ok(!unread.ok && /of a version Retest cannot read/.test(unread.failure.message))
    const empty = await loadAgentDevice(() => Promise.resolve({ module: {}, version: agentDeviceVersion }))
    assert.ok(!empty.ok && /no startAgentDevice/.test(empty.failure.message))
  })

  test('the installed agent-device is the checked release', async () => {
    const loaded = await loadAgentDevice()
    assert.ok(loaded.ok, loaded.ok ? '' : loaded.failure.message)
    assert.equal(loaded.version, agentDeviceVersion)
  })

  test("a started host runs in its own state folder with the given environment, and each call goes to the client's method with its options and a signal", async () => {
    const received: Received[] = []
    const fake = standIn((method) => Promise.resolve(method === 'capture.snapshot' ? { nodes: [] } : {}), received)
    const loaded = await loadAgentDevice(() => Promise.resolve({ module: fake.module, version: agentDeviceVersion }))
    assert.ok(loaded.ok)
    const host = await loaded.start({ stateDir: '/tmp/state', env: { PATH: '/usr/bin' }, cwd: '/tmp/state' })
    assert.deepEqual(fake.started, [{ stateDir: '/tmp/state', host: { env: { PATH: '/usr/bin' }, cwd: '/tmp/state' } }])
    const answer = await host.port.call('capture.snapshot', { session: 's', udid: 'U' }, { timeoutMs: 1000 })
    assert.equal(answer.status, 'answered')
    assert.equal(received[0]?.method, 'capture.snapshot')
    assert.equal(received[0]?.options['session'], 's')
    assert.ok(received[0]?.options['signal'] instanceof AbortSignal)
    const missing = await host.port.call('devices.list', {}, { timeoutMs: 1000 })
    assert.ok(missing.status === 'refused' && missing.code === 'UNSUPPORTED_OPERATION')
    assert.deepEqual(await host.close(1000), { ok: true, leftovers: [] })
  })

  test("only agent-device's own proof that a request never reached the device reads as refused; anything else may have reached it", async () => {
    const errors: Record<string, unknown> = {
      'interactions.press': new AgentDeviceError('COMMAND_FAILED', 'stale ref', { reason: 'ref_generation_mismatch', dispatched: 'no' }),
      'interactions.fill': new AgentDeviceError('COMMAND_FAILED', 'runner gone', { reason: 'runner_lost', dispatched: 'unknown' }),
      'apps.open': new AgentDeviceError('COMMAND_FAILED', 'no word on dispatch'),
      'apps.close': 'a string, not an error of agent-device',
    }
    const fake = standIn((method) => Promise.reject(errors[method]))
    const loaded = await loadAgentDevice(() => Promise.resolve({ module: fake.module, version: agentDeviceVersion }))
    assert.ok(loaded.ok)
    const host = await loaded.start({ stateDir: '/tmp/state', env: {}, cwd: '/tmp' })
    const bounds = { timeoutMs: 1000 }
    assert.deepEqual(await host.port.call('interactions.press', {}, bounds), { status: 'refused', code: 'COMMAND_FAILED', reason: 'ref_generation_mismatch', message: 'stale ref', durationMs: 0 })
    const fill = await host.port.call('interactions.fill', {}, bounds)
    assert.ok(fill.status === 'failed' && fill.reason === 'runner_lost')
    const open = await host.port.call('apps.open', {}, bounds)
    assert.ok(open.status === 'failed' && open.reason === undefined, 'a failure no producer classified may have reached the device')
    const close = await host.port.call('apps.close', {}, bounds)
    assert.equal(close.status, 'lost')
  })

  test('a call that does not answer in time is a timeout and is cancelled; one stopped before it went never went', async () => {
    let seen: AbortSignal | undefined
    const fake = standIn((_method, options) => {
      const signal = options['signal']
      if (signal instanceof AbortSignal) seen = signal
      return new Promise(() => undefined)
    })
    const loaded = await loadAgentDevice(() => Promise.resolve({ module: fake.module, version: agentDeviceVersion }))
    assert.ok(loaded.ok)
    const host = await loaded.start({ stateDir: '/tmp/state', env: {}, cwd: '/tmp' })
    const late = await host.port.call('interactions.press', {}, { timeoutMs: 30 })
    assert.equal(late.status, 'timeout')
    assert.equal(seen?.aborted, true, 'agent-device is told to cancel the request')
    const stop = new AbortController()
    stop.abort()
    assert.deepEqual(await host.port.call('interactions.press', {}, { timeoutMs: 1000, signal: stop.signal }), { status: 'stopped', dispatched: 'no', durationMs: 0 })
    const inFlight = new AbortController()
    const pending = host.port.call('interactions.press', {}, { timeoutMs: 1000, signal: inFlight.signal })
    inFlight.abort()
    const stopped = await pending
    assert.ok(stopped.status === 'stopped' && stopped.dispatched === 'unknown')
  })

  test("a daemon's shutdown report is read into what it left behind, in words", () => {
    assert.deepEqual(shutdownLeftovers({ runners: { stopped: ['A'], handedOff: [] }, requests: { drained: 1, abandoned: 0 }, sessions: { closed: 1, failed: 0 }, platformOwners: 'closed', plugins: { pending: [] }, providerReleases: { pending: [], unknown: [] } }), [])
    const left = shutdownLeftovers({ runners: { stopped: [], handedOff: ['SIM-1'] }, requests: { abandoned: 2 }, sessions: { failed: 1 }, platformOwners: 'pending', plugins: { pending: ['browserstack'] }, providerReleases: { pending: ['l1'], unknown: [] } })
    assert.equal(left.length, 6)
    assert.match(left[0] ?? '', /left the runner of SIM-1 running/)
    assert.deepEqual(shutdownLeftovers(undefined), ['agent-device closed its daemon without a report of what it stopped.'])
  })
})

// Snapshots agent-device gives, read into the trees Retest's locators and checks read. The iOS nodes are TaskPhone's
// sign-in screen as agent-device 0.21.36 snapshotted it on the iOS 26.5 simulator. The first Android nodes are written
// from agent-device's documented node fields; the benchmark task app's nodes came from the Android 15 emulator.
describe('agent-device snapshot trees and locators', () => {
  const iosNodes: readonly SnapshotNode[] = [
    { index: 0, type: 'Other', label: 'TaskPhone', rect: { x: 0, y: 0, width: 402, height: 874 }, enabled: true, ref: 'e1' },
    { index: 1, parentIndex: 0, type: 'NavigationBar', identifier: 'TaskPhone', rect: { x: 0, y: 62, width: 402, height: 106 }, enabled: true, ref: 'e2' },
    { index: 2, parentIndex: 0, type: 'CollectionView', rect: { x: 0, y: 0, width: 402, height: 874 }, enabled: true, ref: 'e3' },
    { index: 3, parentIndex: 2, type: 'Cell', rect: { x: 16, y: 253, width: 370, height: 42 }, enabled: true, ref: 'e4' },
    { index: 4, parentIndex: 3, type: 'StaticText', label: 'Sign in', rect: { x: 16, y: 253, width: 370, height: 42 }, enabled: true, ref: 'e5' },
    { index: 5, parentIndex: 2, type: 'Cell', rect: { x: 16, y: 295, width: 370, height: 54 }, enabled: true, ref: 'e6' },
    { index: 6, parentIndex: 5, type: 'TextField', value: 'Account', placeholder: 'Account', identifier: 'account-field', rect: { x: 32, y: 311, width: 338, height: 23 }, enabled: true, password: false, editable: true, ref: 'e7' },
    { index: 7, parentIndex: 2, type: 'Cell', rect: { x: 16, y: 350, width: 370, height: 54 }, enabled: true, ref: 'e8' },
    { index: 8, parentIndex: 7, type: 'SecureTextField', value: '••••', placeholder: 'Password', identifier: 'password-field', rect: { x: 32, y: 365, width: 338, height: 23 }, enabled: true, password: true, focused: true, ref: 'e9' },
    { index: 9, parentIndex: 2, type: 'Cell', rect: { x: 16, y: 404, width: 370, height: 54 }, enabled: true, ref: 'e10' },
    { index: 10, parentIndex: 9, type: 'Button', label: 'Sign in', identifier: 'sign-in-button', rect: { x: 16, y: 404, width: 370, height: 54 }, enabled: false, ref: 'e11' },
    { index: 11, parentIndex: 9, type: 'StaticText', label: 'Hidden', rect: { x: 16, y: 404, width: 0, height: 0 }, enabled: true, ref: 'e12' },
  ]

  const androidNodes: readonly SnapshotNode[] = [
    { index: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 1080, height: 2400 }, visibleToUser: true, ref: 'e1' },
    { index: 1, parentIndex: 0, type: 'android.widget.EditText', value: '', placeholder: 'Title', hintShowing: true, identifier: 'dev.retest.tasks:id/title', rect: { x: 40, y: 200, width: 1000, height: 120 }, enabled: true, visibleToUser: true, ref: 'e2' },
    { index: 2, parentIndex: 0, type: 'android.widget.EditText', value: 'secret', password: true, identifier: 'password', rect: { x: 40, y: 340, width: 1000, height: 120 }, enabled: true, visibleToUser: true, ref: 'e3' },
    { index: 3, parentIndex: 0, type: 'android.widget.Button', label: 'Save', contentDescription: 'save-task', rect: { x: 40, y: 480, width: 400, height: 120 }, enabled: true, visibleToUser: true, ref: 'e4' },
    { index: 4, parentIndex: 0, type: 'android.widget.ImageButton', label: 'close-dialog', rect: { x: 900, y: 40, width: 120, height: 120 }, enabled: true, visibleToUser: true, ref: 'e5' },
    { index: 5, parentIndex: 0, type: 'android.widget.Switch', label: 'Done', checked: true, rect: { x: 40, y: 620, width: 400, height: 120 }, enabled: true, visibleToUser: false, ref: 'e6' },
    { index: 6, parentIndex: 0, type: 'com.example.CustomView', label: 'Custom', rect: { x: 40, y: 760, width: 400, height: 120 }, visibleToUser: true, ref: 'e7' },
  ]

  const keep = (text: string): string => text

  test('readSnapshot reads the nodes, the app, the ref generation and whether the tree was cut, and refuses what is not a snapshot', () => {
    const read = readSnapshot({ nodes: [{ index: 0, type: 'Other', ref: 'e1', rect: { x: 0, y: 0, width: 1, height: 1 }, interactionBlocked: 'covered', extra: { kept: false } }], appBundleId: 'dev.retest.fixtures.taskphone', refsGeneration: 739354, truncated: false })
    assert.ok(read.ok)
    assert.deepEqual(read.snapshot, { nodes: [{ index: 0, type: 'Other', ref: 'e1', rect: { x: 0, y: 0, width: 1, height: 1 }, covered: true }], appBundleId: 'dev.retest.fixtures.taskphone', refsGeneration: 739354, truncated: false })
    const cut = readSnapshot({ nodes: [], truncated: true })
    assert.ok(cut.ok && cut.snapshot.truncated)
    assert.equal(readSnapshot(undefined).ok, false)
    assert.equal(readSnapshot({ nodes: 'none' }).ok, false)
    assert.equal(readSnapshot({ nodes: [{ type: 'Other' }] }).ok, false, 'a node without an index cannot be placed')
  })

  test("an iOS tree keeps the snapshot's types, its identifiers as verified test ids, and the readings Retest's checks use", () => {
    const { tree, refs, rawValues, focused } = buildTree({ nodes: iosNodes, truncated: false }, 'ios-simulator', keep)
    assert.equal(tree.elements.length, iosNodes.length)
    assert.equal(tree.root.type, 'Other')
    const account = locate(tree, { by: 'testId', value: 'account-field' })
    assert.ok(account.ok)
    const [field] = account.matches
    assert.ok(field !== undefined)
    assert.equal(field.type, 'TextField')
    assert.equal(refs.get(field), 'e7')
    assert.deepEqual(identifierOf(field, 'ios-simulator'), { kind: 'verified', identifier: 'account-field' })
    // An empty field reads back as its placeholder, which an empty field and one holding that text both give.
    assert.deepEqual(valueReading(field, 'ios-simulator'), { kind: 'placeholder', placeholder: 'Account' })
    // A navigation bar whose identifier equals its title still counts: agent-device reports the identifier itself.
    const bar = locate(tree, { by: 'testId', value: 'TaskPhone' })
    assert.ok(bar.ok && bar.matches.length === 1)
    const password = locate(tree, { by: 'testId', value: 'password-field' })
    assert.ok(password.ok && password.matches[0] !== undefined)
    assert.equal(password.matches[0].type, 'SecureTextField')
    assert.equal(password.matches[0].attributes['type'], 'XCUIElementTypeSecureTextField')
    assert.equal(rawValues.get(password.matches[0]), '••••')
    assert.ok(focused.has(password.matches[0]))
    // The header's text and the button's name both read "Sign in"; a pick takes the last.
    const signIn = locate(tree, { by: 'text', text: 'Sign in' })
    assert.ok(signIn.ok)
    assert.deepEqual(signIn.matches.map((element) => element.type), ['StaticText', 'Button'])
    const last = locate(tree, { by: 'text', text: 'Sign in', pick: 'last' })
    assert.ok(last.ok && last.matches[0]?.type === 'Button')
    // A chain: the account field inside the second cell.
    const chained = locate(tree, { by: 'testId', value: 'account-field', within: [{ by: 'role', role: 'cell', pick: 1 }] })
    assert.ok(chained.ok && chained.matches.length === 1)
    const button = locate(tree, { by: 'role', role: 'button', name: 'Sign in' })
    assert.ok(button.ok && button.matches.length === 1)
    const observed = observeTree(tree, { by: 'testId', value: 'sign-in-button' })
    assert.ok(observed.ok)
    assert.equal(observed.observation.enabled, false)
    assert.equal(observed.observation.visible, true)
    assert.equal(observed.observation.text, 'Sign in')
    // A node with no area is not on screen.
    const hidden = locate(tree, { by: 'text', text: 'Hidden' })
    assert.ok(hidden.ok && hidden.matches[0] !== undefined)
    assert.deepEqual(visibilityReading(hidden.matches[0], 'ios-simulator'), { kind: 'read', value: false })
    // A cell carries no label, so Retest read no text of it, and a failed text check does not say it has empty text.
    const cell = observeTree(tree, { by: 'role', role: 'cell', pick: 'first' })
    assert.ok(cell.ok && cell.observation.text === null)
    assert.match(locatorCheck({ matcher: 'toHaveText', text: 'Sign in' }).mismatch(cell.observation, "getByRole('cell').first()"), /^getByRole\('cell'\)\.first\(\) has no text Retest could read, expected "Sign in"\./)
  })

  test('an Android tree maps widget classes to element types, reads resource ids and content descriptions, and refuses to take a label for a test id', () => {
    const { tree } = buildTree({ nodes: androidNodes, truncated: false }, 'android', keep)
    const types = tree.elements.map((element) => element.type)
    assert.deepEqual(types, ['Other', 'TextField', 'SecureTextField', 'Button', 'Button', 'Switch', 'Other'])
    assert.equal(androidElementTypes['androidx.recyclerview.widget.RecyclerView'], 'CollectionView')
    // A resource id counts whole and by the name after `:id/`.
    for (const value of ['dev.retest.tasks:id/title', 'title']) {
      const found = locate(tree, { by: 'testId', value })
      assert.ok(found.ok && found.matches.length === 1, value)
    }
    // A content description agent-device reports beside the text counts.
    const save = locate(tree, { by: 'testId', value: 'save-task' })
    assert.ok(save.ok && save.matches[0]?.type === 'Button')
    // A label that may be a content description or text is never a test id, and the lookup says so.
    const close = locate(tree, { by: 'testId', value: 'close-dialog' })
    assert.ok(close.ok)
    assert.deepEqual(close.matches, [])
    assert.deepEqual(close.unverified, { value: 'close-dialog', count: 1 })
    // A field showing its hint holds nothing; Android says so, so the value is read as empty, not as the hint.
    const title = locate(tree, { by: 'testId', value: 'title' })
    assert.ok(title.ok && title.matches[0] !== undefined)
    assert.deepEqual(valueReading(title.matches[0], 'android'), { kind: 'read', value: '' })
    // A switch holds its state as 1 or 0; Android reports the user cannot see it.
    const done = locate(tree, { by: 'role', role: 'switch' })
    assert.ok(done.ok && done.matches[0] !== undefined)
    assert.equal(done.matches[0].attributes['value'], '1')
    assert.deepEqual(visibilityReading(done.matches[0], 'android'), { kind: 'read', value: false })
    // A role Retest's Android table does not name is refused by name; a class it does not name has no role.
    const alert = locate(tree, { by: 'role', role: 'alert' })
    assert.ok(!alert.ok && alert.failure.class === 'unsupported')
    assert.match(alert.failure.message, /no Android element type/)
    const custom = locate(tree, { by: 'text', text: 'Custom' })
    assert.ok(custom.ok && custom.matches[0] !== undefined)
    assert.deepEqual(textReading(custom.matches[0], 'android'), { kind: 'read', value: 'Custom' })
    assert.equal(describeElement(custom.matches[0], 'android'), 'a Other named "Custom"')
    // A text check on a field is refused, as on iOS: a field's text is what was typed.
    assert.equal(unsupportedCheck({ matcher: 'toHaveText', text: 'x' }, title.matches, { by: 'testId', value: 'title' }, 'android')?.class, 'unsupported')
  })

  // The benchmark task app's own nodes on the Android 15 emulator, as agent-device 0.21.36 snapshotted them on 13 November
  // 2026, before Save and after it. Android's own dump of the first screen gives the saved task `text=""` and
  // `content-desc="saved_task"`, and the title `text="Bench Tasks"` and `content-desc=""`; agent-device gives both a label
  // and neither a content description.
  function benchmarkScreen(saved: string | undefined): unknown {
    const app = { enabled: true, selected: false, editable: false, password: false, hintShowing: false, bundleId: 'dev.retest.bench.tasks', visibleToUser: true }
    return {
      appBundleId: 'dev.retest.bench.tasks',
      refsGeneration: 856597,
      truncated: false,
      nodes: [
        { ...app, index: 7, type: 'android.widget.FrameLayout', rect: { x: 0, y: 136, width: 1080, height: 2264 }, depth: 0, ref: 'e8', kind: 'group' },
        { ...app, index: 8, type: 'android.view.ViewGroup', identifier: 'android:id/decor_content_parent', rect: { x: 0, y: 136, width: 1080, height: 2201 }, depth: 1, parentIndex: 7, ref: 'e9', kind: 'group' },
        { ...app, index: 9, type: 'android.widget.TextView', label: 'Bench Tasks', rect: { x: 42, y: 174, width: 301, height: 71 }, depth: 2, parentIndex: 8, ref: 'e10', kind: 'text' },
        { ...app, index: 10, type: 'android.widget.FrameLayout', identifier: 'android:id/content', rect: { x: 0, y: 283, width: 1080, height: 2054 }, depth: 2, parentIndex: 8, ref: 'e11', kind: 'group' },
        { ...app, index: 11, type: 'android.widget.LinearLayout', rect: { x: 0, y: 283, width: 1080, height: 2054 }, depth: 3, parentIndex: 10, ref: 'e12', kind: 'group' },
        saved === undefined
          ? { ...app, index: 12, type: 'android.widget.EditText', label: 'Task title', value: '', contentDescription: 'task_title', editable: true, hintShowing: true, placeholder: 'Task title', identifier: 'dev.retest.bench.tasks:id/task_title', rect: { x: 48, y: 379, width: 984, height: 118 }, hittable: true, depth: 4, parentIndex: 11, ref: 'e13', kind: 'text-field' }
          : { ...app, index: 12, type: 'android.widget.EditText', label: saved, value: saved, contentDescription: 'task_title', editable: true, placeholder: 'Task title', selectionStart: 19, selectionEnd: 19, identifier: 'dev.retest.bench.tasks:id/task_title', rect: { x: 48, y: 379, width: 984, height: 118 }, focused: true, hittable: true, depth: 4, parentIndex: 11, ref: 'e13', kind: 'text-field' },
        { ...app, index: 13, type: 'android.widget.Button', label: 'Save', contentDescription: 'save_task', identifier: 'dev.retest.bench.tasks:id/save_task', rect: { x: 48, y: 497, width: 984, height: 126 }, hittable: true, depth: 4, parentIndex: 11, ref: 'e14', kind: 'button' },
        { ...app, index: 14, type: 'android.widget.TextView', label: saved ?? 'saved_task', ...(saved === undefined ? {} : { contentDescription: 'saved_task' }), identifier: 'dev.retest.bench.tasks:id/saved_task', rect: { x: 48, y: 623, width: 984, height: 71 }, depth: 4, parentIndex: 11, ref: 'e15', kind: 'text' },
      ],
    }
  }

  test('an Android view reads as its text, or as the label agent-device gives a view with no text, and a layout as empty text', () => {
    const treeOf = (saved: string | undefined): NativeTree => {
      const read = readSnapshot(benchmarkScreen(saved))
      assert.ok(read.ok)
      return buildTree(read.snapshot, 'android', keep).tree
    }
    const judged = (tree: NativeTree, recipe: LocatorRecipe, record: LocatorCheckRecord): { readonly text: string | null; readonly passes: boolean } => {
      const observed = observeTree(tree, recipe)
      assert.ok(observed.ok && observed.matches.length === 1)
      assert.equal(unsupportedCheck(record, observed.matches, recipe, 'android'), undefined, 'the check is judged on the text it read')
      return { text: observed.observation.text, passes: locatorCheck(record).passes(observed.observation) }
    }
    const empty = treeOf(undefined)
    // The title has text and no content description: it reads as its text, and a check of it passes.
    assert.deepEqual(judged(empty, { by: 'text', text: 'Bench Tasks' }, { matcher: 'toHaveText', text: 'Bench Tasks' }), { text: 'Bench Tasks', passes: true })
    // The saved task shows nothing, and agent-device gives it its content description as its label, which is read.
    const savedTask = { by: 'testId', value: 'saved_task' } as const
    assert.deepEqual(judged(empty, savedTask, { matcher: 'toHaveText', text: 'Release checklist 1' }), { text: 'saved_task', passes: false })
    assert.deepEqual(judged(empty, savedTask, { matcher: 'toHaveText', text: '' }), { text: 'saved_task', passes: false })
    // A button with text and a content description beside it reads as its text; a layout with neither as empty text.
    assert.deepEqual(judged(empty, { by: 'testId', value: 'save_task' }, { matcher: 'toHaveText', text: 'Save' }), { text: 'Save', passes: true })
    const layout = empty.elements.find((element) => element.attributes['class'] === 'android.widget.LinearLayout')
    assert.ok(layout !== undefined)
    assert.deepEqual(textReading(layout, 'android'), { kind: 'read', value: '' })
    // After Save agent-device reports the content description apart, beside the label that is the view's text.
    const filled = treeOf('Release checklist 1')
    assert.deepEqual(judged(filled, savedTask, { matcher: 'toHaveText', text: 'Release checklist 1' }), { text: 'Release checklist 1', passes: true })
    const found = locate(filled, savedTask)
    assert.ok(found.ok)
    const [saved] = found.matches
    assert.ok(saved !== undefined)
    assert.deepEqual(saved.testIds?.verified, ['dev.retest.bench.tasks:id/saved_task', 'saved_task'])
    assert.equal(saved.attributes['text'], 'Release checklist 1', 'the text is known apart from the description')
    // getByText finds a view by its label, getByLabel the field by its label, which is its hint while it is empty.
    const byText = locate(empty, { by: 'text', text: 'saved_task' })
    assert.ok(byText.ok && byText.matches.length === 1)
    const field = locate(empty, { by: 'label', text: 'Task title' })
    assert.ok(field.ok && field.matches.length === 1 && field.matches[0]?.type === 'TextField')
  })

  // The parent's own verdict on a look at the benchmark app through agent-device: the failure of a text check read from a
  // label with no content description beside it says the label may be the view's content description; nothing else does.
  test('a text check that fails on an Android label agent-device gave a view with no text says it may be its content description', async (t) => {
    let saved: string | undefined
    let generation = 0
    const port: AgentDevicePort = {
      call: (method) => {
        if (method === 'capture.snapshot') {
          generation += 1
          const screen = benchmarkScreen(saved)
          return Promise.resolve({ status: 'answered', value: typeof screen === 'object' && screen !== null ? { ...screen, refsGeneration: generation } : screen, durationMs: 1 })
        }
        return Promise.resolve({ status: 'answered', value: method === 'apps.open' ? { appBundleId: 'dev.retest.bench.tasks' } : {}, durationMs: 1 })
      },
    }
    const interaction = new AgentDeviceInteraction({
      port,
      session: 'retest-1-session',
      sessionId: 'attempt:tasks',
      platform: 'android',
      device: { platform: 'android', serial: 'emulator-5554' },
      bundleId: 'dev.retest.bench.tasks',
      launch: { arguments: [], environment: {} },
      redact: keep,
      install: () => Promise.resolve({ result: { ok: true }, input: 'sent' }),
      processes: () => Promise.resolve({ ok: false, problem: 'not read' }),
      screen: () => Promise.resolve({ ok: false, failure: { class: 'not_actionable', message: 'no screen' } }),
    })
    t.after(() => interaction.dispose(5000))
    const launched = await interaction.launch(5000)
    assert.ok(launched.result.ok)
    const scripted = new ScriptedProcess()
    const events: EventBody[] = []
    const budgets = { collection: 2000, setup: 2000, action: 2000, assertion: 2000, navigation: 2000, cleanup: 2000, test: 5000 }
    const running = new RunningTest({ process: scripted, pages: new Map([['tasks', new NativePageAdapter(interaction)]]), testId: 'test', attemptId: 'attempt', timeouts: budgets, emit: (body) => events.push(body) })
    const report = running.run()
    let id = 0
    const check = async (locator: LocatorRecipe, record: LocatorCheckRecord, claimed: 'passed' | 'failed', said: Failure = { class: 'check_failed', message: 'The process says it failed.' }): Promise<Failure | undefined> => {
      id += 1
      scripted.deliver({ type: 'command', ...scripted.scope, id, app: 'tasks', command: { kind: 'observe', locator }, timeoutMs: 2000 })
      const look = await scripted.answer(id)
      if (!look.ok || look.kind !== 'observe') throw new Error('no native look')
      const base = { testId: 'test', attemptId: 'attempt', session: 'tasks', observationId: look.observationId, sessionId: look.sessionId, locator, matcher: record.matcher, check: record, attempts: 1, expected: null, actual: null, durationMs: 1 }
      const before = events.length
      scripted.deliver({ type: 'event', event: claimed === 'passed' ? { type: 'assertion.passed', ...base } : { type: 'assertion.failed', ...base, failure: said } })
      const written = events.slice(before).find((body) => body.type === 'assertion.passed' || body.type === 'assertion.failed')
      return written?.type === 'assertion.failed' ? written.failure : undefined
    }
    const savedTask = { by: 'testId', value: 'saved_task' } as const
    const empty = await check(savedTask, { matcher: 'toHaveText', text: 'Release checklist 1' }, 'failed')
    assert.equal(empty?.class, 'check_failed')
    assert.match(empty?.message ?? '', /^a look at getByTestId\('saved_task'\) has text "saved_task", expected "Release checklist 1"\./)
    assert.ok(empty?.message.endsWith(` ${oneLabelNote('saved_task')}`), empty?.message)
    assert.equal(oneLabelNote('saved_task'), 'agent-device gives an Android view one label for its text and its content description, so if the view has no text, "saved_task" is its content description.')
    assert.ok(holdsOneLabelNote(empty?.message ?? ''), 'a reporter shows the message, which says more than the values')
    // The title's check passes on its text, and a failing check of a text known apart carries no note.
    assert.equal(await check({ by: 'text', text: 'Bench Tasks' }, { matcher: 'toHaveText', text: 'Bench Tasks' }, 'passed'), undefined)
    saved = 'Release checklist 1'
    const known = await check(savedTask, { matcher: 'toHaveText', text: 'saved_task' }, 'failed')
    assert.equal(known?.class, 'check_failed')
    assert.equal(holdsOneLabelNote(known?.message ?? ''), false, known?.message)
    assert.equal(await check(savedTask, { matcher: 'toHaveText', text: 'Release checklist 1' }, 'passed'), undefined)
    // A look that matched nothing keeps the process's not_found, whose words say so, as on a browser.
    const missed: Failure = { class: 'not_found', message: "getByTestId('saved_taks') matched no element. Looked 1 time in 2000 ms." }
    const missing = await check({ by: 'testId', value: 'saved_taks' }, { matcher: 'toBeVisible' }, 'failed', missed)
    assert.deepEqual([missing?.class, missing?.message], [missed.class, missed.message])
    // A look that matched several keeps the process's ambiguous: a saved task named Save sits beside the Save button.
    saved = 'Save'
    const several: Failure = { class: 'ambiguous', message: `getByText('Save') matched 2 elements, and toBeVisible needs exactly one. Their texts are "Save" and "Save".` }
    const both = await check({ by: 'text', text: 'Save' }, { matcher: 'toBeVisible' }, 'failed', several)
    assert.deepEqual([both?.class, both?.message], [several.class, several.message])
    scripted.deliver({ type: 'test-finished', testId: 'test', attemptId: 'attempt', status: 'failed', failure: { class: 'check_failed', message: 'The process says it failed.' }, assertionCount: 6, durationMs: 0 })
    await report
    running.close()
  })

  // toMatchAriaSnapshot through the parent's own check on the benchmark app's recorded Android tree, the saved task's
  // title a secret's value. Android refuses typing a secret, but a value the app shows is redacted.
  test('toMatchAriaSnapshot reads an Android screen, shows a secret typed into a field as its value under the hint, and fails with the tree it read', async (t) => {
    const typed = 'Release checklist 7'
    let saved: string | undefined
    const port: AgentDevicePort = {
      call: (method) => Promise.resolve({ status: 'answered', value: method === 'capture.snapshot' ? benchmarkScreen(saved) : method === 'apps.open' ? { appBundleId: 'dev.retest.bench.tasks' } : {}, durationMs: 1 }),
    }
    const interaction = new AgentDeviceInteraction({
      port,
      session: 'retest-1-session',
      sessionId: 'attempt:tasks',
      platform: 'android',
      device: { platform: 'android', serial: 'emulator-5554' },
      bundleId: 'dev.retest.bench.tasks',
      launch: { arguments: [], environment: {} },
      redact: (text) => text.replaceAll(typed, '{{task}}'),
      install: () => Promise.resolve({ result: { ok: true }, input: 'sent' }),
      processes: () => Promise.resolve({ ok: false, problem: 'not read' }),
      screen: () => Promise.resolve({ ok: false, failure: { class: 'not_actionable', message: 'no screen' } }),
    })
    t.after(() => interaction.dispose(5000))
    assert.ok((await interaction.launch(5000)).result.ok)
    const answers = new Map<number, (answer: unknown) => void>()
    const scripted = new ScriptedProcess((message) => (message.type === 'check-result' ? answers.get(message.id)?.(message.answer) : undefined))
    const events: EventBody[] = []
    const budgets = { collection: 2000, setup: 2000, action: 2000, assertion: 2000, navigation: 2000, cleanup: 2000, test: 5000 }
    const running = new RunningTest({ process: scripted, pages: new Map([['tasks', new NativePageAdapter(interaction)]]), testId: 'test', attemptId: 'attempt', timeouts: budgets, emit: (body) => events.push(body) })
    const report = running.run()
    let id = 0
    const check = async (text: string, timeoutMs: number): Promise<{ readonly expected?: string; readonly actual?: string; readonly failure?: Failure }> => {
      id += 1
      const answered = new Promise((resolve) => answers.set(id, resolve))
      scripted.deliver({ type: 'check', ...scripted.scope, id, app: 'tasks', check: { matcher: 'toMatchAriaSnapshot', text }, locator: { by: 'testId', value: 'android:id/content' }, timeoutMs })
      await answered
      const judged = events.findLast((body) => body.type === 'assertion.passed' || body.type === 'assertion.failed')
      if (judged?.type !== 'assertion.passed' && judged?.type !== 'assertion.failed') throw new Error('no assertion')
      return { ...(judged.expected === null ? {} : { expected: judged.expected.text }), ...(judged.actual === null ? {} : { actual: judged.actual.text }), ...(judged.type === 'assertion.failed' ? { failure: judged.failure } : {}) }
    }
    const empty = ['- textbox "Task title"', '- button "Save"', '- text: saved_task'].join('\n')
    assert.deepEqual(await check(empty, 1000), { expected: empty, actual: empty })
    saved = typed
    const filled = ['- textbox "Task title": {{task}}', '- button "Save"', '- text: {{task}}'].join('\n')
    const pattern = ['- textbox "Task title": /\\{\\{task\\}\\}/', '- button "Save"', '- text: {{task}}'].join('\n')
    assert.deepEqual(await check(pattern, 1000), { expected: pattern, actual: pattern })
    const failed = await check(empty, 300)
    assert.deepEqual([failed.failure?.class, failed.expected, failed.actual], ['check_failed', empty, filled])
    assert.equal(failed.failure?.message, `The ARIA tree of a look at getByTestId('android:id/content') does not match the snapshot. Element: the Other "android:id/content".`)
    scripted.deliver({ type: 'test-finished', testId: 'test', attemptId: 'attempt', status: 'failed', failure: { class: 'check_failed', message: 'The process says it failed.' }, assertionCount: 3, durationMs: 0 })
    await report
    running.close()
  })

  test('several top nodes get a root of their own, and every text the app wrote is redacted before it is kept', () => {
    const nodes: SnapshotNode[] = [
      { index: 0, type: 'android.widget.TextView', label: 'Code 8271', rect: { x: 0, y: 0, width: 10, height: 10 }, visibleToUser: true, ref: 'e1' },
      { index: 1, type: 'android.widget.EditText', value: '8271', identifier: 'code-8271', rect: { x: 0, y: 20, width: 10, height: 10 }, visibleToUser: true, ref: 'e2' },
    ]
    const { tree, rawValues } = buildTree({ nodes, truncated: false }, 'android', (text) => text.replaceAll('8271', '{{code}}'))
    assert.equal(tree.root.type, 'Application')
    assert.deepEqual(tree.root.children.map((child) => child.type), ['StaticText', 'TextField'])
    assert.equal(tree.elements[1]?.attributes['label'], 'Code {{code}}')
    const field = tree.elements[2]
    assert.ok(field !== undefined)
    assert.equal(field.attributes['value'], '{{code}}')
    assert.deepEqual(field.testIds?.verified, ['code-{{code}}'])
    // The fill's own read-back keeps the value as the app holds it, inside the session alone.
    assert.equal(rawValues.get(field), '8271')
  })

  test('getByLabel finds a labelled field on iOS and on Android, and not a button or a text with that label', () => {
    const nodes = (platform: 'ios-simulator' | 'android'): SnapshotNode[] => [
      { index: 0, type: platform === 'android' ? 'android.widget.FrameLayout' : 'Other', rect: { x: 0, y: 0, width: 400, height: 800 }, visibleToUser: true, ref: 'e1' },
      { index: 1, parentIndex: 0, type: platform === 'android' ? 'android.widget.EditText' : 'TextField', label: 'Title', value: '', rect: { x: 0, y: 10, width: 400, height: 40 }, visibleToUser: true, enabled: true, ref: 'e2' },
      { index: 2, parentIndex: 0, type: platform === 'android' ? 'android.widget.Button' : 'Button', label: 'Title', rect: { x: 0, y: 60, width: 400, height: 40 }, visibleToUser: true, enabled: true, ref: 'e3' },
      { index: 3, parentIndex: 0, type: platform === 'android' ? 'android.widget.TextView' : 'StaticText', label: 'Title', rect: { x: 0, y: 110, width: 400, height: 40 }, visibleToUser: true, ref: 'e4' },
    ]
    for (const platform of ['ios-simulator', 'android'] as const) {
      const { tree } = buildTree({ nodes: nodes(platform), truncated: false }, platform, keep)
      const found = locate(tree, { by: 'label', text: 'Title' })
      assert.ok(found.ok, platform)
      assert.deepEqual(found.matches.map((element) => element.type), ['TextField'], platform)
      const loose = locate(tree, { by: 'label', text: 'itl', exact: false })
      assert.ok(loose.ok && loose.matches.length === 1, platform)
    }
  })

  test('getByRole heading finds the Android node agent-device marks heading, and not a text beside it', () => {
    const { tree } = buildTree({ nodes: [
      { index: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 1080, height: 2400 }, visibleToUser: true, ref: 'e1' },
      { index: 1, parentIndex: 0, type: 'android.widget.TextView', label: 'Tasks', heading: true, rect: { x: 0, y: 200, width: 1080, height: 80 }, visibleToUser: true, ref: 'e2' },
      { index: 2, parentIndex: 0, type: 'android.widget.TextView', label: 'Tasks', rect: { x: 0, y: 300, width: 1080, height: 80 }, visibleToUser: true, ref: 'e3' },
    ], truncated: false }, 'android', keep)
    const found = locate(tree, { by: 'role', role: 'heading', name: 'Tasks' })
    assert.deepEqual(found.ok ? found.matches.map((element) => element.attributes['y']) : [], ['200'])
  })
})

// The agent-device interaction session against a stand-in for agent-device's client: what Retest sends, once, for each
// action, how it waits for an element, what it records when agent-device says the action did or may have reached the
// device, how a secret is kept to its app, and how each look reads the screen. The stand-in answers as agent-device
// 0.21.36 answered on the iOS simulator; nothing here touches a device.
describe('agent-device interaction sessions', () => {
  const bundleId = 'dev.retest.fixtures.taskphone'
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

  type Call = { readonly method: AgentDeviceMethod; readonly options: Readonly<Record<string, unknown>> }
  type Handler = (options: Readonly<Record<string, unknown>>, device: StandIn) => AgentDeviceAnswer | Promise<AgentDeviceAnswer>

  const answered = (value: unknown = {}): AgentDeviceAnswer => ({ status: 'answered', value, durationMs: 1 })
  const refused = (reason: string, code = 'COMMAND_FAILED'): AgentDeviceAnswer => ({ status: 'refused', code, reason, message: `refused: ${reason}`, durationMs: 1 })

  /** A stand-in for agent-device: the screen it shows, every call it was sent, and what it answers each method. */
  class StandIn {
    readonly calls: Call[] = []
    screen: SnapshotNode[]
    app: string | undefined = bundleId
    generation = 100
    truncated = false
    readonly handlers = new Map<AgentDeviceMethod, Handler>()
    readonly port: AgentDevicePort

    constructor(screen: SnapshotNode[]) {
      this.screen = screen
      this.port = {
        call: async (method, options) => {
          this.calls.push({ method, options })
          const handler = this.handlers.get(method)
          if (handler !== undefined) return handler(options, this)
          if (method === 'capture.snapshot') return answered({ nodes: this.screen, ...(this.app === undefined ? {} : { appBundleId: this.app }), refsGeneration: ++this.generation, truncated: this.truncated })
          return answered()
        },
      }
    }

    sent(method: AgentDeviceMethod): Call[] {
      return this.calls.filter((call) => call.method === method)
    }

    update(identifier: string, change: Partial<SnapshotNode>): void {
      this.screen = this.screen.map((node) => (node.identifier === identifier ? { ...node, ...change } : node))
    }
  }

  function signInScreen(): SnapshotNode[] {
    return [
      { index: 0, type: 'Other', label: 'TaskPhone', rect: { x: 0, y: 0, width: 402, height: 874 }, enabled: true, ref: 'e1' },
      { index: 1, parentIndex: 0, type: 'Cell', rect: { x: 16, y: 295, width: 370, height: 54 }, enabled: true, ref: 'e2' },
      { index: 2, parentIndex: 1, type: 'TextField', value: 'Account', placeholder: 'Account', identifier: 'account-field', rect: { x: 32, y: 311, width: 338, height: 23 }, enabled: true, ref: 'e3' },
      { index: 3, parentIndex: 0, type: 'Cell', rect: { x: 16, y: 350, width: 370, height: 54 }, enabled: true, ref: 'e4' },
      { index: 4, parentIndex: 3, type: 'SecureTextField', value: 'Password', placeholder: 'Password', identifier: 'password-field', rect: { x: 32, y: 365, width: 338, height: 23 }, enabled: true, password: true, ref: 'e5' },
      { index: 5, parentIndex: 0, type: 'Button', label: 'Sign in', identifier: 'sign-in-button', rect: { x: 16, y: 404, width: 370, height: 54 }, enabled: true, ref: 'e6' },
      { index: 6, parentIndex: 0, type: 'StaticText', label: 'Release checklist', rect: { x: 16, y: 470, width: 370, height: 20 }, enabled: true, ref: 'e7' },
      { index: 7, parentIndex: 0, type: 'StaticText', label: 'Release checklist', rect: { x: 16, y: 500, width: 370, height: 20 }, enabled: true, ref: 'e8' },
    ]
  }

  type Options = Partial<Omit<AgentDeviceInteractionOptions, 'port'>>

  async function opened(device: StandIn, options: Options = {}): Promise<{ readonly session: AgentDeviceInteraction; readonly lost: string[] }> {
    const lost: string[] = []
    const session = new AgentDeviceInteraction({
      port: device.port,
      session: 'retest-1-session',
      sessionId: 'attempt-1:phone',
      platform: 'ios-simulator',
      device: { platform: 'ios', udid: 'SIM-UDID' },
      bundleId,
      launch: { arguments: ['-reset'], environment: {} },
      redact: (text) => text.replaceAll('hunter-2-secret', '{{password}}'),
      install: () => Promise.resolve({ result: { ok: true }, input: 'sent' }),
      processes: () => Promise.resolve({ ok: true, running: true, pids: [4242] }),
      screen: () => Promise.resolve({ ok: true, png: new Uint8Array(png), source: 'simulator-display' }),
      onLost: (reason) => lost.push(reason),
      ...options,
    })
    const launched = await session.launch(5000)
    assert.ok(launched.result.ok, launched.result.ok ? '' : launched.result.failure.message)
    return { session, lost }
  }

  test('a launch opens the app afresh through agent-device with its arguments, and every call names the session and the simulator', async () => {
    const device = new StandIn(signInScreen())
    const { session } = await opened(device)
    assert.deepEqual(device.calls, [{ method: 'apps.open', options: { app: bundleId, relaunch: true, launchArgs: ['-reset'], platform: 'ios', udid: 'SIM-UDID', session: 'retest-1-session' } }])
    assert.equal(session.generation, 1)
    assert.equal(session.bundleId, bundleId)
  })

  test('a tap waits for the element to hold still across two looks, then sends one press to the ref of the latest look, pinned to its generation', async () => {
    const device = new StandIn(signInScreen())
    const { session } = await opened(device)
    const startedAt = performance.now()
    const tapped = await session.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 5000)
    assert.ok(tapped.result.ok, tapped.result.ok ? '' : tapped.result.failure.message)
    assert.equal(tapped.input, 'sent')
    assert.ok(performance.now() - startedAt >= 100, 'two looks at least 100 ms apart')
    const presses = device.sent('interactions.press')
    assert.equal(presses.length, 1)
    assert.equal(presses[0]?.options['ref'], `@e6~s${device.generation}`)
    assert.ok(device.sent('capture.snapshot').length >= 2)
    assert.deepEqual(session.inputs.map((record) => [record.kind, record.input]), [['tap', 'sent']])
    assert.deepEqual(session.unknownOutcomes, [])
  })

  test("on Android only the app's own nodes are searched: the status bar is left out, and a window over the app is named when nothing matches", async () => {
    const app = 'dev.retest.tasks'
    const clock: SnapshotNode = { index: 0, type: 'android.widget.TextView', label: '3:21', bundleId: 'com.android.systemui', systemBar: 'status', rect: { x: 47, y: 47, width: 104, height: 43 }, enabled: true, visibleToUser: true, ref: 'e1' }
    const add: SnapshotNode = { index: 1, type: 'android.widget.Button', label: 'ADD TASK', bundleId: app, rect: { x: 0, y: 594, width: 237, height: 126 }, enabled: true, visibleToUser: true, ref: 'e2' }
    const device = new StandIn([clock, add])
    device.app = app
    const { session } = await opened(device, { platform: 'android', device: { platform: 'android', serial: 'emulator-5554' }, bundleId: app })
    const onClock = await session.dispatch({ kind: 'tap', locator: { by: 'text', text: '3:21' } }, 300)
    const missed = onClock.result.ok ? '' : onClock.result.failure.message
    assert.ok(missed.startsWith("Could not tap getByText('3:21'): no element matched within 300 ms.") && !missed.includes('window'), missed)
    assert.ok((await session.dispatch({ kind: 'tap', locator: { by: 'role', role: 'button', name: 'ADD TASK' } }, 5000)).result.ok)
    device.screen = [clock, { index: 2, type: 'android.widget.FrameLayout', bundleId: 'com.android.systemui', rect: { x: 0, y: 0, width: 1080, height: 2400 }, enabled: true, visibleToUser: true, ref: 'e3' }]
    const covered = await session.dispatch({ kind: 'tap', locator: { by: 'role', role: 'button', name: 'ADD TASK' } }, 300)
    const named = covered.result.ok ? '' : covered.result.failure.message
    assert.ok(named.endsWith(" A window of com.android.systemui is over the app, and Retest searches only the app's own elements."), named)
  })

  test('on Android a tap waits while the app is still sliding onto the display, and presses only once it has settled', async () => {
    const app = 'dev.retest.tasks'
    const at = (x: number): SnapshotNode[] => [
      { index: 0, type: 'android.widget.FrameLayout', bundleId: app, rect: { x, y: 0, width: 1080, height: 2400 }, visibleToUser: true, ref: 'e1' },
      { index: 1, parentIndex: 0, type: 'android.widget.Button', label: 'BACK', bundleId: app, rect: { x, y: 434, width: 231, height: 126 }, enabled: true, visibleToUser: true, ref: 'e2' },
    ]
    const device = new StandIn(at(188))
    device.app = app
    let looks = 0
    let pressedAfter = 0
    device.handlers.set('capture.snapshot', (_options, standIn) => {
      looks += 1
      if (looks === 4) standIn.screen = at(0)
      return answered({ nodes: standIn.screen, appBundleId: app, viewport: { width: 1080, height: 2400 }, refsGeneration: ++standIn.generation })
    })
    device.handlers.set('interactions.press', () => {
      pressedAfter = looks
      return answered()
    })
    const { session } = await opened(device, { platform: 'android', device: { platform: 'android', serial: 'emulator-5554' }, bundleId: app })
    const tapped = await session.dispatch({ kind: 'tap', locator: { by: 'role', role: 'button', name: 'BACK' } }, 5000)
    assert.ok(tapped.result.ok, tapped.result.ok ? '' : tapped.result.failure.message)
    assert.ok(pressedAfter >= 5, `pressed after ${pressedAfter} looks, two of them on the settled screen`)
  })

  test('a press agent-device refused unsent because the screen moved on is looked for again and sent once more; nothing else repeats', async () => {
    const device = new StandIn(signInScreen())
    let refusals = 1
    device.handlers.set('interactions.press', () => (refusals-- > 0 ? refused('ref_generation_mismatch') : answered({ message: 'Tapped' })))
    const { session } = await opened(device)
    const tapped = await session.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 5000)
    assert.ok(tapped.result.ok)
    assert.equal(device.sent('interactions.press').length, 2)
    assert.deepEqual(session.inputs.map((record) => record.input), ['sent'], 'the refused press never reached the device and is not kept')
  })

  test('a press that may have reached the device is never sent again: its outcome is unknown, and reconciling reads the app', async () => {
    const device = new StandIn(signInScreen())
    device.handlers.set('interactions.press', () => ({ status: 'failed', code: 'COMMAND_FAILED', message: 'the runner did not answer', durationMs: 1 }))
    const { session } = await opened(device)
    const tapped = await session.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 5000)
    assert.ok(!tapped.result.ok)
    assert.equal(tapped.result.failure.class, 'outcome_unknown')
    assert.equal(tapped.input, 'unknown')
    assert.equal(tapped.result.failure.details?.['inputSent'], 'unknown')
    assert.match(tapped.result.failure.message, /may have reached the device; Retest does not send it again/)
    assert.equal(device.sent('interactions.press').length, 1)
    const outcomes = await session.reconcile(5000)
    assert.equal(outcomes.length, 1)
    assert.equal(outcomes[0]?.source, 'input')
    assert.deepEqual(outcomes[0]?.outcome.reconciled, { ok: true, running: true, pids: [4242] })
  })

  test('a timeout after the press went is an unknown outcome kept in the ledger', async () => {
    const device = new StandIn(signInScreen())
    device.handlers.set('interactions.press', () => ({ status: 'timeout', message: 'agent-device did not answer interactions.press within 50 ms.', durationMs: 50 }))
    const { session } = await opened(device)
    const tapped = await session.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 5000)
    assert.equal(tapped.input, 'unknown')
    assert.ok(!tapped.result.ok && tapped.result.failure.class === 'timeout')
    assert.equal(session.unknownOutcomes.length, 1)
  })

  test("agent-device's runtime going away while a press is out loses the session: the press is unknown and nothing more is sent", async () => {
    const device = new StandIn(signInScreen())
    device.handlers.set('interactions.press', () => ({ status: 'lost', message: "agent-device's interactions.press failed outside agent-device: socket closed", durationMs: 1 }))
    const { session, lost } = await opened(device)
    const tapped = await session.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 5000)
    assert.ok(!tapped.result.ok && tapped.result.failure.class === 'outcome_unknown')
    assert.equal(lost.length, 1)
    const before = device.calls.length
    const looked = await session.observe({ by: 'testId', value: 'sign-in-button' }, 1000)
    assert.ok(!looked.ok && looked.failure.class === 'session_lost')
    assert.equal(device.calls.length, before, 'a lost session sends nothing')
  })

  test('several matches fail at once and nothing is pressed; a disabled element is waited for until the deadline', async () => {
    const device = new StandIn(signInScreen())
    const { session } = await opened(device)
    const several = await session.dispatch({ kind: 'tap', locator: { by: 'text', text: 'Release checklist' } }, 5000)
    assert.ok(!several.result.ok && several.result.failure.class === 'ambiguous')
    device.update('sign-in-button', { enabled: false })
    const disabled = await session.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 400)
    assert.ok(!disabled.result.ok)
    assert.equal(disabled.result.failure.class, 'not_actionable')
    assert.match(disabled.result.failure.message, /it is disabled/)
    assert.equal(disabled.input, 'not_sent')
    assert.equal(device.sent('interactions.press').length, 0)
  })

  // agent-device's mark is the only reading of what lies over an element: Retest's tree says where each element is, but
  // not which of two overlapping elements is drawn on top.
  test('an element agent-device marks covered is never pressed: Retest looks again within the action time, names the check, and taps once the mark is gone', async () => {
    const device = new StandIn(signInScreen())
    let covered = true
    device.handlers.set('capture.snapshot', (_options, standIn) => answered({ nodes: standIn.screen.map((node) => (covered && node.identifier === 'sign-in-button' ? { ...node, interactionBlocked: 'covered' } : node)), appBundleId: bundleId, refsGeneration: ++standIn.generation, truncated: false }))
    const { session } = await opened(device)
    const blocked = await session.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 400)
    assert.ok(!blocked.result.ok)
    assert.equal(blocked.input, 'not_sent')
    assert.equal(blocked.result.failure.class, 'not_actionable')
    assert.equal(blocked.result.failure.details?.['check'], 'covered')
    assert.match(blocked.result.failure.message, /within 400 ms: something lies over it: agent-device reads something else drawn over/)
    assert.ok(device.sent('capture.snapshot').length >= 3, 'it kept looking until its time ran out')
    assert.equal(device.sent('interactions.press').length, 0)
    covered = false
    const tapped = await session.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 5000)
    assert.ok(tapped.result.ok, tapped.result.ok ? '' : tapped.result.failure.message)
    assert.equal(device.sent('interactions.press').length, 1)
    // agent-device refuses a press it finds covered as it acts, sending nothing; Retest looks again and sends it once more.
    let refusals = 1
    device.handlers.set('interactions.press', () => (refusals-- > 0 ? refused('target_covered') : answered()))
    const again = await session.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 5000)
    assert.ok(again.result.ok, again.result.ok ? '' : again.result.failure.message)
    assert.equal(device.sent('interactions.press').length, 3)
    assert.deepEqual(session.inputs.map((record) => record.input), ['sent', 'sent'], 'the refused press never reached the device and is not kept')
  })

  test('a secret goes to the secure field once, kept out of agent-device diagnostics, and its masked read-back is checked', async () => {
    const device = new StandIn(signInScreen())
    device.handlers.set('interactions.fill', (options, standIn) => {
      standIn.update('password-field', { value: '•'.repeat(String(options['text']).length), focused: true })
      return answered({ text: '[REDACTED]' })
    })
    const { session } = await opened(device)
    const filled = await session.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'password-field' }, value: 'hunter-2-secret', secret: 'password' }, 5000)
    assert.ok(filled.result.ok, filled.result.ok ? '' : filled.result.failure.message)
    const [fill] = device.sent('interactions.fill')
    assert.equal(fill?.options['text'], 'hunter-2-secret')
    assert.equal(fill?.options['textStdin'], true)
    assert.equal(filled.result.kind === 'fill' && filled.result.masks, true, 'a secure field masks the secret')
    assert.deepEqual(session.inputs.map((record) => [record.kind, record.readBack]), [['keys', 'length_matched']])
  })

  test('a secret typed into a plain field, or into a secure field that reads back as a plain one, is answered as one the field does not mask', async () => {
    for (const field of ['account-field', 'password-field']) {
      const device = new StandIn(signInScreen())
      device.handlers.set('interactions.fill', (options, standIn) => {
        standIn.update(field, { type: 'TextField', password: false, value: String(options['text']) })
        return answered({ text: '[REDACTED]' })
      })
      const { session } = await opened(device)
      const filled = await session.dispatch({ kind: 'fill', locator: { by: 'testId', value: field }, value: 'hunter-2-secret', secret: 'password' }, 5000)
      assert.ok(filled.result.ok, filled.result.ok ? '' : filled.result.failure.message)
      assert.equal(filled.result.kind === 'fill' && filled.result.masks, false, field)
    }
  })

  test('a secret is typed only into a screen of the app the config allows', async () => {
    const device = new StandIn(signInScreen())
    const { session } = await opened(device)
    device.app = 'com.example.other'
    const elsewhere = await session.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'password-field' }, value: 'hunter-2-secret', secret: 'password' }, 400)
    assert.ok(!elsewhere.result.ok)
    assert.equal(device.sent('interactions.fill').length, 0)
    device.app = undefined
    const unnamed = await session.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'password-field' }, value: 'hunter-2-secret', secret: 'password' }, 1000)
    assert.ok(!unnamed.result.ok)
    assert.equal(unnamed.result.failure.details?.['check'], 'destination')
    assert.match(unnamed.result.failure.message, /did not say which app/)
    assert.doesNotMatch(unnamed.result.failure.message, /hunter-2-secret/)
    assert.equal(device.sent('interactions.fill').length, 0)
  })

  test('on Android a secret is refused before anything is sent: agent-device types Android text through adb arguments', async () => {
    const device = new StandIn(signInScreen())
    const { session } = await opened(device, { platform: 'android', device: { platform: 'android', serial: 'emulator-5554' } })
    const before = device.calls.length
    const filled = await session.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'password-field' }, value: 'hunter-2-secret', secret: 'password' }, 1000)
    assert.ok(!filled.result.ok && filled.result.failure.class === 'unsupported')
    assert.match(filled.result.failure.message, /process argument/)
    assert.equal(device.calls.length, before)
  })

  test('a plain fill whose field reads back other text fails, with the input sent and nothing typed again', async () => {
    const device = new StandIn(signInScreen())
    device.handlers.set('interactions.fill', (_options, standIn) => {
      standIn.update('account-field', { value: 'ad' })
      return answered()
    })
    const { session } = await opened(device)
    const filled = await session.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'account-field' }, value: 'ada' }, 5000)
    assert.ok(!filled.result.ok)
    assert.equal(filled.input, 'sent')
    assert.equal(filled.result.failure.details?.['inputSent'], 'sent')
    assert.match(filled.result.failure.message, /reads back as "ad"/)
    assert.equal(device.sent('interactions.fill').length, 1)
  })

  test('an Android field found by its hint reads back once filled, and getByPlaceholder finds it empty or filled', async () => {
    const app = 'dev.retest.tasks'
    const field: SnapshotNode = { index: 0, type: 'android.widget.EditText', label: 'Task title', value: '', placeholder: 'Task title', hintShowing: true, identifier: `${app}:id/task_input`, bundleId: app, rect: { x: 0, y: 476, width: 1080, height: 118 }, enabled: true, editable: true, visibleToUser: true, ref: 'e12' }
    const device = new StandIn([field])
    device.app = app
    device.handlers.set('interactions.fill', (options, standIn) => {
      standIn.update(`${app}:id/task_input`, { label: String(options['text']), value: String(options['text']), hintShowing: false })
      return answered()
    })
    const { session } = await opened(device, { platform: 'android', device: { platform: 'android', serial: 'emulator-5554' }, bundleId: app })
    const byHint = await session.dispatch({ kind: 'fill', locator: { by: 'label', text: 'Task title' }, value: 'Call home' }, 5000)
    assert.ok(byHint.result.ok, byHint.result.ok ? '' : byHint.result.failure.message)
    const byPlaceholder = await session.dispatch({ kind: 'fill', locator: { by: 'placeholder', text: 'Task title' }, value: 'Walk' }, 5000)
    assert.ok(byPlaceholder.result.ok, byPlaceholder.result.ok ? '' : byPlaceholder.result.failure.message)
    assert.equal(device.sent('interactions.fill').length, 2)
  })

  test('a fill on an element that is not a field is refused unsent', async () => {
    const device = new StandIn(signInScreen())
    const { session } = await opened(device)
    const filled = await session.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'sign-in-button' }, value: 'x' }, 5000)
    assert.ok(!filled.result.ok && filled.result.failure.class === 'unsupported')
    assert.equal(device.sent('interactions.fill').length, 0)
  })

  test('Enter goes to the focused field through the keyboard, a character is typed, and other keys are refused by name', async () => {
    const device = new StandIn(signInScreen())
    device.update('account-field', { focused: true })
    const { session } = await opened(device)
    const enter = await session.dispatch({ kind: 'press', locator: { by: 'testId', value: 'account-field' }, key: 'Enter' }, 5000)
    assert.ok(enter.result.ok, enter.result.ok ? '' : enter.result.failure.message)
    assert.equal(device.sent('command.keyboard')[0]?.options['action'], 'enter')
    const character = await session.dispatch({ kind: 'press', key: 'a' }, 5000)
    assert.ok(character.result.ok)
    assert.equal(device.sent('interactions.type')[0]?.options['text'], 'a')
    const tab = await session.dispatch({ kind: 'press', key: 'Tab' }, 5000)
    assert.ok(!tab.result.ok && tab.result.failure.class === 'unsupported')
    const button = await session.dispatch({ kind: 'press', locator: { by: 'testId', value: 'sign-in-button' }, key: 'Enter' }, 5000)
    assert.ok(!button.result.ok && button.result.failure.class === 'unsupported')
    assert.equal(device.sent('command.keyboard').length, 1)
  })

  test('a field without the focus is tapped once to take it before its key, and one that does not take it gets no key', async () => {
    const device = new StandIn(signInScreen())
    device.handlers.set('interactions.press', (_options, standIn) => {
      standIn.update('account-field', { focused: true })
      return answered()
    })
    const { session } = await opened(device)
    const pressed = await session.dispatch({ kind: 'press', locator: { by: 'testId', value: 'account-field' }, key: 'Enter' }, 5000)
    assert.ok(pressed.result.ok, pressed.result.ok ? '' : pressed.result.failure.message)
    assert.deepEqual(device.calls.filter((call) => call.method !== 'capture.snapshot' && call.method !== 'apps.open').map((call) => call.method), ['interactions.press', 'command.keyboard'])
    device.handlers.set('interactions.press', () => answered())
    device.update('account-field', { focused: false })
    const unfocused = await session.dispatch({ kind: 'press', locator: { by: 'testId', value: 'account-field' }, key: 'Enter' }, 5000)
    assert.ok(!unfocused.result.ok)
    assert.equal(unfocused.input, 'sent', 'the tap went')
    assert.equal(device.sent('command.keyboard').length, 1, 'no key without the focus')
  })

  test('a scroll is one gesture over the screen in one direction; an element, two axes or none are refused', async () => {
    const device = new StandIn(signInScreen())
    const { session } = await opened(device)
    const down = await session.dispatch({ kind: 'scroll', x: 0, y: 120 }, 5000)
    assert.ok(down.result.ok)
    const up = await session.dispatch({ kind: 'scroll', x: 0, y: -40 }, 5000)
    assert.ok(up.result.ok)
    assert.deepEqual(device.sent('interactions.scroll').map((call) => [call.options['direction'], call.options['pixels']]), [['down', 120], ['up', 40]])
    for (const command of [{ kind: 'scroll' as const, locator: { by: 'testId' as const, value: 'account-field' }, x: 0, y: 10 }, { kind: 'scroll' as const, x: 10, y: 10 }]) {
      const refusal = await session.dispatch(command, 5000)
      assert.ok(!refusal.result.ok && refusal.result.failure.class === 'unsupported')
    }
    const none = await session.dispatch({ kind: 'scroll', x: 0, y: 0 }, 5000)
    assert.ok(!none.result.ok && none.result.failure.class === 'usage')
    assert.equal(device.sent('interactions.scroll').length, 2)
    // A gesture agent-device saw move nothing went all the same: the content was at its end.
    device.handlers.set('interactions.scroll', () => ({ status: 'failed', code: 'COMMAND_FAILED', reason: 'scroll_no_progress', message: 'scroll down moved nothing', durationMs: 1 }))
    const atEnd = await session.dispatch({ kind: 'scroll', x: 0, y: 120 }, 5000)
    assert.ok(atEnd.result.ok)
    assert.equal(atEnd.input, 'sent')
    // Any other failure of the gesture keeps its unknown outcome.
    device.handlers.set('interactions.scroll', () => ({ status: 'failed', code: 'COMMAND_FAILED', reason: 'gesture_failed', message: 'the runner did not answer', durationMs: 1 }))
    const unknown = await session.dispatch({ kind: 'scroll', x: 0, y: 120 }, 5000)
    assert.ok(!unknown.result.ok && unknown.result.failure.class === 'outcome_unknown')
    assert.equal(session.unknownOutcomes.length, 1)
  })

  test('a swipe, the keyboard helpers, alerts and a click are refused by name and send nothing', async () => {
    const device = new StandIn(signInScreen())
    const { session } = await opened(device)
    const before = device.calls.length
    const swipe = await session.gesture({ kind: 'swipe', direction: 'up' }, 1000)
    assert.ok(!swipe.result.ok && swipe.result.failure.class === 'unsupported')
    const dismiss = await session.dismissKeyboard(1000)
    assert.ok(!dismiss.result.ok && dismiss.result.failure.class === 'unsupported')
    const wait = await session.waitForKeyboard(1000)
    assert.ok(!wait.ok && wait.failure.class === 'unsupported')
    const alert = await session.answerAlert({ button: 'Allow', route: 'accept' }, 1000)
    assert.ok(!alert.result.ok && alert.result.failure.class === 'unsupported')
    const click = await session.dispatch({ kind: 'click', locator: { by: 'testId', value: 'sign-in-button' } }, 1000)
    assert.ok(!click.result.ok && click.result.failure.class === 'unsupported')
    assert.equal(device.calls.length, before)
  })

  test('a look serves an observation of its own launch; a relaunch makes it stale, and a tree cut short or of another app is a look that saw nothing', async () => {
    const device = new StandIn(signInScreen())
    const { session } = await opened(device)
    const looked = await session.observe({ by: 'testId', value: 'account-field' }, 5000)
    assert.ok(looked.ok)
    assert.equal(looked.look.observation.count, 1)
    assert.equal(looked.look.observation.value, null, 'a value equal to the placeholder is not read either way')
    assert.equal(session.checkReference(looked.look.reference), undefined)
    const relaunched = await session.launch(5000)
    assert.ok(relaunched.result.ok)
    assert.equal(session.checkReference(looked.look.reference)?.class, 'not_actionable')
    device.truncated = true
    const cut = await session.observe({ by: 'testId', value: 'account-field' }, 1000)
    assert.ok(!cut.ok && cut.failure.details?.['check'] === 'tree')
    device.truncated = false
    device.app = 'com.apple.springboard'
    const other = await session.observe({ by: 'testId', value: 'account-field' }, 1000)
    assert.ok(!other.ok && other.failure.details?.['check'] === 'tree')
  })

  test("a launch whose outcome is unknown is kept as a lifecycle outcome, and a capture is the runtime's PNG with this session's reference", async () => {
    const device = new StandIn(signInScreen())
    const { session } = await opened(device)
    device.handlers.set('apps.open', () => ({ status: 'failed', code: 'COMMAND_FAILED', message: 'simctl launch did not answer', durationMs: 1 }))
    const launched = await session.launch(5000)
    assert.equal(launched.input, 'unknown')
    assert.deepEqual(session.unknownOutcomes.map((entry) => [entry.source, entry.outcome.kind]), [['lifecycle', 'launch']])
    const captured = await session.capture(5000)
    assert.ok(captured.ok)
    assert.deepEqual([captured.capture.source, captured.capture.width, captured.capture.height, captured.capture.reference.sessionId], ['simulator-display', 1, 1, 'attempt-1:phone'])
  })

  test('disposing closes the app through agent-device once, and the session then refuses every request', async () => {
    const device = new StandIn(signInScreen())
    const { session } = await opened(device)
    await session.dispose(5000)
    await session.dispose(5000)
    assert.deepEqual(device.sent('apps.close').map((call) => call.options['app']), [bundleId])
    const after = await session.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 1000)
    assert.ok(!after.result.ok && after.input === 'not_sent')
  })

  test('a launch the runtime says follows an install sends no relaunch, and a session whose runtime closes the app leaves it open', async () => {
    const device = new StandIn(signInScreen())
    let stopped = true
    const { session } = await opened(device, { platform: 'android', device: { platform: 'android', serial: 'emulator-5554' }, launch: { arguments: [], environment: {} }, relaunch: () => !stopped, closeOnDispose: false })
    stopped = false
    const again = await session.launch(5000)
    assert.ok(again.result.ok)
    assert.deepEqual(device.sent('apps.open').map((call) => call.options['relaunch']), [undefined, true], 'a launch while a copy may run stops it first')
    await session.dispose(5000)
    assert.equal(device.sent('apps.close').length, 0)
    const after = await session.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 1000)
    assert.ok(!after.result.ok && after.input === 'not_sent', 'a disposed session refuses every request all the same')
  })

  test('a message from agent-device is redacted before it reaches a failure', async () => {
    const device = new StandIn(signInScreen())
    device.handlers.set('interactions.press', () => refused('ambiguous_target hunter-2-secret', 'AMBIGUOUS_MATCH'))
    const { session } = await opened(device)
    const tapped = await session.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 5000)
    assert.ok(!tapped.result.ok)
    assert.equal(tapped.input, 'not_sent')
    assert.doesNotMatch(tapped.result.failure.message, /hunter-2-secret/)
    assert.match(tapped.result.failure.message, /\{\{password\}\}/)
  })

  // What agent-device declares is what it does: a tap, a fill, a key and a scroll reach it; a click, a
  // swipe, the software keyboard and the system's alerts, which it does not declare, are refused with the one error naming
  // each, and nothing reaches the device. On Android a secret is not declared either.
  test('agent-device declares what it does, and refuses what it does not with the one error, sending nothing', async () => {
    for (const platform of ['ios-simulator', 'android'] as const) {
      const device = new StandIn(signInScreen())
      const { session } = await opened(device, platform === 'android' ? { platform, device: { platform: 'android', serial: 'emulator-5554' } } : {})
      assert.equal(session.capabilities, nativeCapabilities(platform, true))
      const before = device.calls.length
      const refusals: (readonly [string, { readonly ok: true } | { readonly ok: false; readonly failure: Failure }])[] = [
        ['click', (await session.dispatch({ kind: 'click', locator: { by: 'testId', value: 'sign-in-button' } }, 1000)).result],
        ['swipe', (await session.gesture({ kind: 'swipe', direction: 'up' }, 1000)).result],
        ['keyboard', await session.waitForKeyboard(1000)],
        ['keyboard', (await session.dismissKeyboard(1000)).result],
        ['alerts', (await session.answerAlert({ button: 'OK', route: 'accept' }, 1000)).result],
      ]
      if (platform === 'android') refusals.push(['secretFill', (await session.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'password-field' }, value: 'hunter-2-secret', secret: 'password' }, 1000)).result])
      for (const [capability, answer] of refusals) {
        assert.ok(!answer.ok, `${platform} ${capability}`)
        assert.equal(answer.failure.class, 'unsupported', `${platform} ${capability}`)
        assert.match(answer.failure.message, new RegExp(`^Not supported: ${capability}\\nagent-device on `), `${platform} ${capability}`)
        assert.deepEqual([answer.failure.details?.['capability'], answer.failure.details?.['driver']], [capability, 'agent-device'], `${platform} ${capability}`)
      }
      assert.equal(device.calls.length, before, `${platform}: nothing reached agent-device`)
    }
  })
})

// The Android runtime against a stand-in for agent-device: finding the emulator or device a target names, booting an
// emulator only when it is not running and shutting down only one it booted, installing the APK afresh and checking
// the package it installed, and closing everything it started. No Android SDK, emulator or device runs here; these are
// the only checks of the Android path, which has not run on a real emulator or device.
describe('agent-device Android runtime lifecycle', () => {
  // agent-device's state folder is a folder Retest owns, which names this process by the start ps reads. Windows has no
  // ps, and a run there refuses every native target before any runtime starts.
  const androidHost = { skip: unixOnly('a Windows run refuses every native target before any runtime starts, and Windows has no ps') }

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  const apk = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3])

  type Call = { readonly method: AgentDeviceMethod; readonly options: Readonly<Record<string, unknown>>; readonly bounds: RequestBounds }

  /**
   * agent-device's daemon as the runtime sees it: devices it lists, what it installs, every call it gets, and its close.
   * The device holds the app or not, with what an earlier run saved. Its install, uninstall and reinstall answer as
   * agent-device 0.21.36 answered them on the Android 15 emulator: a reinstall of an app the device does not have fails,
   * since adb's uninstall of it fails there with `DELETE_FAILED_INTERNAL_ERROR`; an uninstall reads the device's packages
   * first and says whether the app was there.
   */
  class StandInDaemon {
    readonly calls: Call[] = []
    readonly started: { readonly stateDir: string; readonly env: Readonly<Record<string, string>> }[] = []
    readonly answers = new Map<AgentDeviceMethod, AgentDeviceAnswer>()
    readonly handlers = new Map<AgentDeviceMethod, (options: Readonly<Record<string, unknown>>, bounds: RequestBounds) => AgentDeviceAnswer | Promise<AgentDeviceAnswer>>()
    booted: boolean
    closed = 0
    installs = 'dev.retest.tasks'
    installed = true
    saved: string | undefined
    /** The agent-device session that holds the device once it opened the app, until it closes. */
    heldBy: string | undefined
    readonly kind: 'emulator' | 'device'
    readonly serial: string

    constructor(options: { readonly booted: boolean; readonly kind?: 'emulator' | 'device'; readonly serial?: string }) {
      this.booted = options.booted
      this.kind = options.kind ?? 'emulator'
      this.serial = options.serial ?? 'emulator-5554'
    }

    get starter(): AgentDeviceStarter {
      return (options) => {
        this.started.push({ stateDir: options.stateDir, env: options.env })
        const host: AgentDeviceHost = {
          port: { call: (method, callOptions, bounds) => this.#answer(method, callOptions, bounds) },
          close: () => {
            this.closed += 1
            this.heldBy = undefined
            return Promise.resolve({ ok: true, leftovers: [] })
          },
        }
        return Promise.resolve(host)
      }
    }

    sent(method: AgentDeviceMethod): Call[] {
      return this.calls.filter((call) => call.method === method)
    }

    async #answer(method: AgentDeviceMethod, options: Readonly<Record<string, unknown>>, bounds: RequestBounds): Promise<AgentDeviceAnswer> {
      this.calls.push({ method, options, bounds })
      const answered = (value: unknown): AgentDeviceAnswer => ({ status: 'answered', value, durationMs: 1 })
      const handled = this.handlers.get(method)
      if (handled !== undefined) return handled(options, bounds)
      // An emulator starts booting even when agent-device's answer does not come in time.
      if (method === 'devices.boot') this.booted = true
      const given = this.answers.get(method)
      if (given !== undefined) return given
      const app = String(options['app'])
      const session = options['session']
      if (this.heldBy !== undefined && method.startsWith('apps.') && session !== this.heldBy) return { status: 'refused', code: 'DEVICE_IN_USE', message: `android device ${this.serial} is owned by session "${this.heldBy}".`, durationMs: 1 }
      switch (method) {
        case 'devices.list':
          return answered([
            { platform: 'ios', name: 'iPhone 17', kind: 'simulator', booted: false, identifiers: {} },
            { platform: 'android', name: 'Pixel_9', kind: this.kind, booted: this.booted, model: 'Pixel 9', osVersion: '16', identifiers: this.booted ? { serial: this.serial } : {}, ...(this.booted ? { android: { serial: this.serial } } : {}) },
          ])
        case 'devices.boot':
          return answered({})
        case 'apps.reinstall':
          if (!this.installed) return { status: 'failed', code: 'COMMAND_FAILED', message: `adb uninstall failed for ${app}`, durationMs: 1 }
          this.saved = undefined
          return answered({ app: options['app'], appPath: options['appPath'], platform: 'android', package: this.installs, identifiers: {} })
        case 'apps.uninstall': {
          const was = this.installed
          this.installed = false
          this.saved = undefined
          return answered(was ? { platform: 'android', app, wasInstalled: true, appId: app, message: `Uninstalled: ${app}` } : { platform: 'android', app, wasInstalled: false, message: `Not installed: ${app}` })
        }
        case 'apps.install':
          this.installed = true
          return answered({ app: options['app'], appPath: options['appPath'], platform: 'android', appId: this.installs, package: this.installs, identifiers: { session: 'default', appId: this.installs, package: this.installs } })
        case 'apps.open':
          if (typeof session === 'string') this.heldBy = session
          return answered({ session, appBundleId: app })
        case 'apps.close':
        case 'sessions.close':
          if (session !== this.heldBy) return { status: 'failed', code: 'SESSION_NOT_FOUND', message: 'No active session', durationMs: 1 }
          this.heldBy = undefined
          return answered({ session })
        case 'capture.screenshot':
          await writeFile(String(options['path']), png)
          return answered({ path: options['path'] })
        default:
          return answered({})
      }
    }
  }

  function androidTarget(device: { readonly name: string } | { readonly serial: string }): LoadedAgentDeviceTarget {
    return { name: 'android', platform: 'android', appPath: '/work/app-debug.apk', package: 'dev.retest.tasks', device, driver: 'agent-device' }
  }

  // Starts a runtime that is closed when the test ends however it ends, so a failing check leaves no state folder behind.
  // The APK reads as `apk` unless the test gives what each read returns.
  async function start(t: TestContext, daemon: StandInDaemon, device: { readonly name: string } | { readonly serial: string }, readBytes: () => Promise<Uint8Array> = () => Promise.resolve(apk)): ReturnType<typeof AgentDeviceRuntime.start> {
    const started = await AgentDeviceRuntime.start({ target: androidTarget(device), tools: { ...systemTools, hiddenVariables: ['RETEST_SECRET_VARIABLE'] }, timeoutMs: 30_000, redact: (text) => text, starter: daemon.starter, readBytes })
    if (started.ok) t.after(() => started.runtime.close(10_000))
    return started
  }

  // The interaction session a test's app opens on the runtime, disposed when the test ends.
  async function interactionOf(t: TestContext, runtime: AgentDeviceRuntime, attemptId = 'a1'): Promise<AgentDeviceInteraction> {
    const opened = await runtime.openInteraction({ owner: { runId: 'r', testId: 't', attemptId, app: 'tasks' }, launch: { arguments: [], environment: {} }, redact: (text) => text }, 1000, new AbortController().signal)
    assert.ok(opened.ok)
    t.after(() => opened.value.dispose(5000))
    return opened.value
  }

  test('an emulator that is not running is booted, named in the identity, and shut down at the end with the daemon and its folder', androidHost, async (t) => {
    process.env['RETEST_SECRET_VARIABLE'] = 'kept-from-agent-device'
    t.after(() => {
      delete process.env['RETEST_SECRET_VARIABLE']
    })
    const daemon = new StandInDaemon({ booted: false })
    const started = await start(t, daemon, { name: 'Pixel_9' })
    assert.ok(started.ok, started.ok ? '' : started.failure.message)
    const { runtime } = started
    assert.equal(daemon.sent('devices.boot')[0]?.options['device'], 'Pixel_9')
    assert.equal(daemon.sent('devices.boot')[0]?.options['headless'], true, 'a machine with no display boots it')
    assert.equal(daemon.started[0]?.env['RETEST_SECRET_VARIABLE'], undefined, "agent-device's daemon never sees a hidden variable")
    assert.deepEqual(runtime.execution, {
      platform: 'android',
      app: { bundleId: 'dev.retest.tasks', path: '/work/app-debug.apk', sha256: sha256Hex(apk) },
      os: { name: 'Android', version: '16', build: 'unreported' },
      android: { name: 'Pixel_9', serial: 'emulator-5554', kind: 'emulator', model: 'Pixel 9' },
      executor: { name: 'agent-device', version: '0.21.36', package: 'agent-device' },
    })
    assert.equal(runtime.identity.kind, 'android')
    const folder = daemon.started[0]?.stateDir ?? ''
    assert.ok(existsSync(folder))
    await runtime.close(10_000)
    assert.equal(daemon.sent('devices.shutdown')[0]?.options['serial'], 'emulator-5554', 'the emulator Retest booted is shut down')
    assert.equal(daemon.closed, 1)
    assert.equal(existsSync(folder), false, "agent-device's state folder is removed")
  })

  test('a running device named by serial is used as it is: nothing is booted, and nothing is shut down', androidHost, async (t) => {
    const daemon = new StandInDaemon({ booted: true })
    const started = await start(t, daemon, { serial: 'emulator-5554' })
    assert.ok(started.ok, started.ok ? '' : started.failure.message)
    assert.equal(daemon.sent('devices.boot').length, 0)
    await started.runtime.close(10_000)
    assert.equal(daemon.sent('sessions.close')[0]?.options['shutdown'], undefined)
    assert.equal(daemon.sent('devices.shutdown').length, 0)
  })

  test('one process drives a device at a time: a second runtime on its serial is refused, naming the holder, until the first closes', androidHost, async (t) => {
    const first = await start(t, new StandInDaemon({ booted: true }), { serial: 'emulator-5554' })
    assert.ok(first.ok, first.ok ? '' : first.failure.message)
    const second = await start(t, new StandInDaemon({ booted: true }), { serial: 'emulator-5554' })
    assert.equal(second.ok ? '' : second.failure.message, `Another Retest process (pid ${process.pid}) drives the Android device emulator-5554, so this test did not run. Run one at a time on a device, or give each run its own.`)
    await first.runtime.close(10_000)
    const third = await start(t, new StandInDaemon({ booted: true }), { serial: 'emulator-5554' })
    assert.ok(third.ok, third.ok ? '' : third.failure.message)
  })

  test('a close that fails on a device that went away frees the device instead of holding it', androidHost, async (t) => {
    const gone = new StandInDaemon({ booted: true })
    const lost = await start(t, gone, { serial: 'emulator-5554' })
    assert.ok(lost.ok, lost.ok ? '' : lost.failure.message)
    gone.answers.set('sessions.close', { status: 'failed', code: 'COMMAND_FAILED', message: "adb: device 'emulator-5554' not found", durationMs: 1 })
    gone.booted = false
    await lost.runtime.close(10_000)
    assert.equal(gone.sent('devices.list').length, 2, 'the close asked agent-device whether the device still runs')
    assert.equal(lost.runtime.gone(), true, 'so a failed session close on it keeps no lease either')
    const again = await start(t, new StandInDaemon({ booted: true }), { serial: 'emulator-5554' })
    assert.ok(again.ok, again.ok ? '' : again.failure.message)
  })

  test('the APK is installed afresh through agent-device, and an install of another package is refused before any launch', androidHost, async (t) => {
    const daemon = new StandInDaemon({ booted: true })
    const started = await start(t, daemon, { serial: 'emulator-5554' })
    assert.ok(started.ok)
    const opened = await started.runtime.openInteraction({ owner: { runId: 'r', testId: 't', attemptId: 'a1', app: 'tasks' }, launch: { arguments: [], environment: {} }, redact: (text) => text }, 1000, new AbortController().signal)
    assert.ok(opened.ok)
    const session = opened.value
    assert.equal(session.platform, 'android')
    const installed = await session.install({ appPath: '/work/app-debug.apk' }, 5000)
    assert.ok(installed.result.ok)
    // Both name the runtime's agent-device session, which holds the device once a test has opened the app.
    const named = daemon.sent('apps.uninstall')[0]?.options['session']
    assert.match(String(named), /^retest-\d+-[0-9a-f]{8}$/)
    assert.deepEqual(daemon.sent('apps.uninstall')[0]?.options, { platform: 'android', serial: 'emulator-5554', session: named, app: 'dev.retest.tasks' })
    assert.deepEqual(daemon.sent('apps.install')[0]?.options, { platform: 'android', serial: 'emulator-5554', session: named, app: 'dev.retest.tasks', appPath: '/work/app-debug.apk' })
    daemon.installs = 'com.example.other'
    const other = await session.install({ appPath: '/work/app-debug.apk' }, 5000)
    assert.ok(!other.result.ok)
    assert.match(other.result.failure.message, /installed com\.example\.other, not dev\.retest\.tasks/)
    // A capture is agent-device's screenshot, written to the runtime's folder and read back.
    const launched = await session.launch(5000)
    assert.ok(launched.result.ok)
    const captured = await session.capture(5000)
    assert.ok(captured.ok, captured.ok ? '' : captured.failure.message)
    assert.equal(captured.capture.source, 'executor-screen')
    assert.deepEqual(daemon.sent('apps.open')[0]?.options, { app: 'dev.retest.tasks', relaunch: true, platform: 'android', serial: 'emulator-5554', session: daemon.sent('apps.open')[0]?.options['session'] })
    await session.dispose(5000)
    await started.runtime.close(10_000)
  })

  test('the APK installs on a device without the app and on one with it, and the app starts with no data of an earlier run', androidHost, async (t) => {
    for (const had of [false, true]) {
      const daemon = new StandInDaemon({ booted: true })
      daemon.installed = had
      daemon.saved = had ? 'Release checklist 1' : undefined
      const started = await start(t, daemon, { serial: 'emulator-5554' })
      assert.ok(started.ok, started.ok ? '' : started.failure.message)
      const session = await interactionOf(t, started.runtime)
      const installed = await session.install({ appPath: '/work/app-debug.apk' }, 5000)
      const which = had ? 'a device with the app' : 'a device without the app'
      assert.ok(installed.result.ok, installed.result.ok ? '' : `${which}: ${installed.result.failure.message}`)
      assert.equal(installed.input, 'sent', which)
      assert.equal(daemon.installed, true, which)
      assert.equal(daemon.saved, undefined, `${which} keeps nothing an earlier run saved`)
      assert.equal(daemon.sent('apps.reinstall').length, 0, which)
      const named = daemon.sent('apps.uninstall')[0]?.options['session']
      assert.deepEqual(daemon.sent('apps.uninstall').map((call) => call.options), [{ platform: 'android', serial: 'emulator-5554', session: named, app: 'dev.retest.tasks' }], which)
      assert.deepEqual(daemon.sent('apps.install').map((call) => call.options), [{ platform: 'android', serial: 'emulator-5554', session: named, app: 'dev.retest.tasks', appPath: '/work/app-debug.apk' }], which)
      await started.runtime.close(10_000)
    }
  })

  test('an install that fails says truthfully whether anything reached the device, and is never sent again', androidHost, async (t) => {
    const refused: AgentDeviceAnswer = { status: 'refused', code: 'DEVICE_NOT_READY', message: 'The device is not ready.', durationMs: 1 }
    const failed: AgentDeviceAnswer = { status: 'failed', code: 'COMMAND_FAILED', message: 'adb install failed', durationMs: 1 }
    const cases: readonly { readonly name: string; readonly had: boolean; readonly method: AgentDeviceMethod; readonly answer: AgentDeviceAnswer; readonly input: 'sent' | 'not_sent' | 'unknown'; readonly installs: number }[] = [
      { name: 'an uninstall agent-device refused', had: true, method: 'apps.uninstall', answer: refused, input: 'not_sent', installs: 0 },
      { name: 'an uninstall that failed', had: true, method: 'apps.uninstall', answer: { ...failed, message: 'adb uninstall failed for dev.retest.tasks' }, input: 'unknown', installs: 0 },
      { name: 'an uninstall stopped before it went', had: true, method: 'apps.uninstall', answer: { status: 'stopped', dispatched: 'no', durationMs: 1 }, input: 'not_sent', installs: 0 },
      { name: 'an install refused where there was no app', had: false, method: 'apps.install', answer: refused, input: 'not_sent', installs: 1 },
      { name: 'an install refused after the app was removed', had: true, method: 'apps.install', answer: refused, input: 'sent', installs: 1 },
      { name: 'an install that failed', had: false, method: 'apps.install', answer: failed, input: 'unknown', installs: 1 },
      { name: 'an install that timed out', had: true, method: 'apps.install', answer: { status: 'timeout', message: 'agent-device did not answer apps.install within 5000 ms.', durationMs: 5000 }, input: 'unknown', installs: 1 },
    ]
    for (const entry of cases) {
      const daemon = new StandInDaemon({ booted: true })
      daemon.installed = entry.had
      daemon.answers.set(entry.method, entry.answer)
      const started = await start(t, daemon, { serial: 'emulator-5554' })
      assert.ok(started.ok, started.ok ? '' : started.failure.message)
      const session = await interactionOf(t, started.runtime)
      const installed = await session.install({ appPath: '/work/app-debug.apk' }, 5000)
      assert.ok(!installed.result.ok, entry.name)
      assert.equal(installed.result.failure.class, 'setup_failed', entry.name)
      assert.equal(installed.input, entry.input, entry.name)
      assert.equal(installed.result.failure.details?.['inputSent'], entry.input, entry.name)
      assert.equal(daemon.sent('apps.install').length, entry.installs, `${entry.name}: the install is sent at most once`)
      assert.equal(daemon.sent('apps.reinstall').length, 0, entry.name)
      await started.runtime.close(10_000)
    }
  })

  test('a device agent-device does not list is refused by name, listing what it does list, and nothing is left', androidHost, async (t) => {
    const daemon = new StandInDaemon({ booted: true })
    const started = await start(t, daemon, { serial: 'emulator-5560' })
    assert.ok(!started.ok)
    assert.equal(started.idle, true)
    assert.match(started.failure.message, /no Android emulator or device with the serial emulator-5560: it lists Pixel_9 \(emulator-5554\)/)
    assert.equal(daemon.closed, 1)
    assert.equal(existsSync(daemon.started[0]?.stateDir ?? ''), false)
  })

  test('an emulator whose boot is not answered in time is shut down once agent-device lists it', androidHost, async (t) => {
    const daemon = new StandInDaemon({ booted: false })
    daemon.answers.set('devices.boot', { status: 'timeout', message: 'agent-device did not answer devices.boot within 5000 ms.', durationMs: 5000 })
    const started = await start(t, daemon, { name: 'Pixel_9' })
    assert.ok(!started.ok)
    assert.deepEqual([started.bootFailed, started.cleaned], [true, true])
    assert.equal(daemon.sent('devices.shutdown')[0]?.options['serial'], 'emulator-5554', 'the emulator that was still starting is shut down')
    assert.equal(started.failure.message, 'agent-device did not boot the emulator device Pixel_9: agent-device did not answer devices.boot within 5000 ms. Start the emulator once by hand to read its own error.')
  })

  test('a physical device that is not running is refused: Retest boots only emulators', androidHost, async (t) => {
    const daemon = new StandInDaemon({ booted: false, kind: 'device' })
    const started = await start(t, daemon, { name: 'Pixel_9' })
    assert.ok(!started.ok)
    assert.equal(started.failure.message, 'The Android device device Pixel_9 is not running. Retest boots only emulators, so start the device, or name an emulator.')
    assert.equal(daemon.sent('devices.boot').length, 0)
  })

  test('one runtime serves each test of its target: the daemon starts once, and each test removes the app and installs the APK in its session, starting with no data of the one before', androidHost, async (t) => {
    const daemon = new StandInDaemon({ booted: true })
    daemon.saved = 'Saved by an earlier run'
    const started = await start(t, daemon, { serial: 'emulator-5554' })
    assert.ok(started.ok, started.ok ? '' : started.failure.message)
    const { runtime } = started
    for (const attempt of ['a1', 'a2', 'a3']) {
      const session = await interactionOf(t, runtime, attempt)
      const installed = await session.install({ appPath: '/work/app-debug.apk' }, 5000)
      assert.ok(installed.result.ok, installed.result.ok ? '' : `${attempt}: ${installed.result.failure.message}`)
      assert.equal(installed.input, 'sent', attempt)
      assert.equal(daemon.saved, undefined, `${attempt} starts with nothing an earlier test or run saved`)
      const launched = await session.launch(5000)
      assert.ok(launched.result.ok, attempt)
      daemon.saved = `Saved by ${attempt}`
      await session.dispose(5000)
      assert.equal(runtime.reusable(), true, `${attempt}: the runtime can serve the next test`)
    }
    assert.equal(daemon.started.length, 1, "agent-device's daemon starts once")
    const named = daemon.sent('apps.open')[0]?.options['session']
    assert.deepEqual(daemon.sent('apps.uninstall').map((call) => call.options['session']), [named, named, named], 'each test removes the app, in the session that holds the device')
    assert.deepEqual(daemon.sent('apps.install').map((call) => call.options['session']), [named, named, named], 'and installs the APK in it')
    // An install ended any copy of the app, so no launch stops one first.
    assert.deepEqual(daemon.sent('apps.open').map((call) => call.options['relaunch']), [undefined, undefined, undefined])
    assert.equal(daemon.sent('apps.close').length, 0, "a test leaves the app for the next test's install to remove")
    await runtime.close(10_000)
    assert.deepEqual(daemon.calls.slice(-2).map((call) => [call.method, call.options['app'], call.options['session']]), [['apps.close', 'dev.retest.tasks', named], ['sessions.close', undefined, named]], 'the close ends the app the last test left, then the session')
    assert.equal(daemon.closed, 1)
  })

  test('an APK rebuilt between two tests of one runtime is the build installed, and the identity names it', androidHost, async (t) => {
    const daemon = new StandInDaemon({ booted: true })
    const rebuilt = new Uint8Array([...apk, 9])
    const reads = [apk, apk]
    const started = await start(t, daemon, { serial: 'emulator-5554' }, () => Promise.resolve(reads.shift() ?? rebuilt))
    assert.ok(started.ok, started.ok ? '' : started.failure.message)
    const { runtime } = started
    const first = await interactionOf(t, runtime, 'a1')
    assert.ok((await first.install({ appPath: '/work/app-debug.apk' }, 5000)).result.ok)
    await first.dispose(5000)
    assert.equal(runtime.execution.app.sha256, sha256Hex(apk))
    const second = await interactionOf(t, runtime, 'a2')
    assert.ok((await second.install({ appPath: '/work/app-debug.apk' }, 5000)).result.ok)
    await second.dispose(5000)
    assert.equal(daemon.sent('apps.install').length, 2)
    assert.equal(runtime.execution.app.sha256, sha256Hex(rebuilt), 'the identity names the build now on the device')
    assert.equal(runtime.bundle.sha256, sha256Hex(rebuilt))
    assert.equal(runtime.identity.processIds.length, 0)
  })

  test('a runtime that lost agent-device, or one of whose calls went unanswered, serves no further test', androidHost, async (t) => {
    const cases: readonly { readonly name: string; readonly answer: AgentDeviceAnswer; readonly connected: boolean }[] = [
      { name: 'agent-device gone', answer: { status: 'lost', message: "agent-device's capture.snapshot failed outside agent-device: the daemon is gone", durationMs: 1 }, connected: false },
      { name: 'a look that timed out', answer: { status: 'timeout', message: 'agent-device did not answer capture.snapshot within 1000 ms.', durationMs: 1000 }, connected: true },
      { name: 'a look stopped once it had gone', answer: { status: 'stopped', dispatched: 'unknown', durationMs: 1 }, connected: true },
    ]
    for (const entry of cases) {
      const daemon = new StandInDaemon({ booted: true })
      const started = await start(t, daemon, { serial: 'emulator-5554' })
      assert.ok(started.ok, started.ok ? '' : started.failure.message)
      const { runtime } = started
      const session = await interactionOf(t, runtime, 'a1')
      assert.ok((await session.install({ appPath: '/work/app-debug.apk' }, 5000)).result.ok)
      assert.ok((await session.launch(5000)).result.ok)
      assert.equal(runtime.reusable(), true, entry.name)
      daemon.answers.set('capture.snapshot', entry.answer)
      const looked = await session.observe({ by: 'testId', value: 'saved_task' }, 1000)
      assert.ok(!looked.ok, entry.name)
      await session.dispose(5000)
      assert.equal(runtime.connected, entry.connected, entry.name)
      assert.equal(runtime.reusable(), false, `${entry.name}: the runtime serves no further test`)
      await runtime.close(10_000).catch(() => undefined)
    }
  })

  test('an exhausted boot deadline still discovers and shuts down a late-booting emulator', androidHost, async (t) => {
    const daemon = new StandInDaemon({ booted: false })
    const realNow = performance.now.bind(performance)
    let elapsed = 0
    t.mock.method(performance, 'now', () => realNow() + elapsed)
    daemon.handlers.set('devices.boot', () => {
      elapsed = 60_000
      daemon.booted = true
      return { status: 'timeout', message: 'agent-device did not answer devices.boot within 30000 ms.', durationMs: 30_000 }
    })
    daemon.handlers.set('devices.list', (_options, bounds) => {
      if (bounds.timeoutMs < 1000) return { status: 'timeout', message: `devices.list timed out in ${bounds.timeoutMs} ms`, durationMs: bounds.timeoutMs }
      return {
        status: 'answered',
        value: [{ platform: 'android', name: 'Pixel_9', kind: 'emulator', booted: daemon.booted, identifiers: daemon.booted ? { serial: daemon.serial } : {} }],
        durationMs: 1,
      }
    })
    const started = await start(t, daemon, { name: 'Pixel_9' })
    assert.ok(!started.ok)
    assert.deepEqual([started.bootFailed, started.cleaned], [true, true])
    const lateList = daemon.sent('devices.list')[1]
    assert.ok((lateList?.bounds.timeoutMs ?? 0) >= 15_000 && lateList?.bounds.signal === undefined)
    assert.equal(daemon.sent('devices.shutdown')[0]?.options['serial'], 'emulator-5554')
  })

  test('an aborted emulator boot does not mark bootFailed and still shuts down a late-booting emulator', androidHost, async () => {
    const daemon = new StandInDaemon({ booted: false })
    const stop = new AbortController()
    daemon.handlers.set('devices.boot', () => {
      daemon.booted = true
      stop.abort()
      return { status: 'stopped', dispatched: 'unknown', durationMs: 1 }
    })
    daemon.handlers.set('devices.list', (_options, bounds) => {
      if (bounds.signal?.aborted === true) return { status: 'stopped', dispatched: 'no', durationMs: 0 }
      return {
        status: 'answered',
        value: [{ platform: 'android', name: 'Pixel_9', kind: 'emulator', booted: daemon.booted, identifiers: daemon.booted ? { serial: daemon.serial } : {} }],
        durationMs: 1,
      }
    })
    const started = await AgentDeviceRuntime.start({ target: androidTarget({ name: 'Pixel_9' }), tools: systemTools, timeoutMs: 30_000, signal: stop.signal, redact: (text) => text, starter: daemon.starter, readBytes: () => Promise.resolve(apk) })
    assert.ok(!started.ok)
    assert.equal(started.failure.class, 'interrupted')
    assert.equal(started.bootFailed, undefined)
    assert.equal(started.cleaned, true)
    assert.doesNotMatch(started.failure.message, /by hand/)
    assert.equal(daemon.sent('devices.shutdown')[0]?.options['serial'], 'emulator-5554')
  })

  test('an emulator still unbooted with no serial after devices.boot does not call devices.shutdown with an empty serial', androidHost, async (t) => {
    const daemon = new StandInDaemon({ booted: false })
    daemon.handlers.set('devices.boot', () => ({ status: 'answered', value: {}, durationMs: 1 }))
    const started = await start(t, daemon, { name: 'Pixel_9' })
    assert.ok(!started.ok)
    assert.equal(started.idle, true)
    assert.equal(daemon.sent('devices.shutdown').length, 0)
  })

  test('a holdDeviceLock failure after booting an emulator shuts that emulator down', androidHost, async (t) => {
    const serial = `emulator-lock-${process.pid}`
    const held = await holdKernelLock({ path: join('/tmp', `retest-android-${serial}.lock`), tools: systemTools, name: 'test lock' })
    assert.ok(held.ok)
    if (!held.ok) return
    t.after(() => endHolder(held.holder))
    const daemon = new StandInDaemon({ booted: false, serial })
    const started = await start(t, daemon, { name: 'Pixel_9' })
    assert.ok(!started.ok)
    assert.equal(started.cleaned, true)
    assert.equal(daemon.sent('devices.shutdown')[0]?.options['serial'], serial)
  })

  test('an iOS agent-device runtime strips started on kept-simulator create failure and keeps its lock held when close clean-up fails', { skip: process.platform === 'darwin' ? false : 'iOS simulators run only on macOS' }, async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'retest-ad-ios-home-'))
    const previous = process.env['HOME']
    process.env['HOME'] = home
    t.after(async () => {
      if (previous === undefined) delete process.env['HOME']
      else process.env['HOME'] = previous
      await rm(home, { recursive: true, force: true })
    })
    const fake = await fakeTools(t)
    const appPath = await fakeAppBundle(fake.root, { platform: 'ios-simulator', name: 'TaskPhone', bundleId: 'dev.retest.fixtures.taskphone' })
    const target: LoadedAgentDeviceTarget = { name: 'ios', platform: 'ios-simulator', appPath, device: 'iPhone 17', runtime: '26.5', driver: 'agent-device' }
    const starter: AgentDeviceStarter = () => Promise.resolve({ port: { call: () => Promise.resolve({ status: 'answered', value: {}, durationMs: 1 }) }, close: () => Promise.resolve({ ok: true, leftovers: [] }) })

    await fake.configure({ simctl: { create: { fail: 'create refused' } } })
    const failed = await AgentDeviceRuntime.start({ target, tools: fake.tools, timeoutMs: 30_000, redact: (text) => text, starter })
    assert.ok(!failed.ok)
    assert.equal(failed.idle, true)

    await fake.configure({})
    const started = await AgentDeviceRuntime.start({ target, tools: fake.tools, timeoutMs: 30_000, redact: (text) => text, starter })
    assert.ok(started.ok, started.ok ? '' : started.failure.message)
    if (!started.ok) return
    const name = started.runtime.execution.device?.name ?? ''
    await fake.configure({ simctl: { privacy: { fail: 'privacy refused' } } })
    await assert.rejects(started.runtime.close(30_000), /privacy refused/)
    assert.deepEqual(await holdKernelLock({ path: join(home, 'Library', 'Caches', 'retest', 'simulators', `${name}.lock`), tools: fake.tools, name: 'check kept lock' }), { ok: false, reason: 'held' })
  })
})
