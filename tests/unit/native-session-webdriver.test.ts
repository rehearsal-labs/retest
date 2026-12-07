import type { TestContext } from 'node:test'
import type { AppBuild, NativeKind, ResetPolicy } from '../../src/driver/contract.ts'
import type { AgentDevicePort } from '../../src/native/agent-device/package.ts'
import type { SnapshotNode } from '../../src/native/agent-device/tree.ts'
import type { NativeObservation } from '../../src/native/assertions.ts'
import type { AppBundle, NativeExecutionIdentity } from '../../src/native/identity.ts'
import type { NativeInteractionSession } from '../../src/native/interaction-session.ts'
import type { RecordedProcess } from '../../src/native/processes.ts'
import type { AppProcessReading, CaptureSource, DriverAnswer, LaunchSpec, NativeAppDriver } from '../../src/native/session.ts'
import type { ScopedSource } from '../../src/native/source-scope.ts'
import type { ExecutorAppState, RequestBounds } from '../../src/native/webdriver-client.ts'
import type { EventBody } from '../../src/protocol/events.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { FakeElement } from './native-interaction-fake.ts'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { waitUntilDeadline } from '../../src/assertions/wait-before-read.ts'
import { AgentDeviceInteraction } from '../../src/native/agent-device/interaction.ts'
import { buildTree } from '../../src/native/agent-device/tree.ts'
import { nativeCheck, observeTree } from '../../src/native/assertions.ts'
import { mac2Capabilities, webDriverAgentCapabilities } from '../../src/native/capabilities.ts'
import { SecureFieldMemory } from '../../src/native/secure-fields.ts'
import { NativeAppSession, NativeError, SerialLane } from '../../src/native/session.ts'
import { ExecutorClient, executorRoutes, ExecutorSession, inputDispatch } from '../../src/native/webdriver-client.ts'
import { Deadline } from '../../src/protocol/deadline.ts'
import { formatSessionId } from '../../src/protocol/evidence.ts'
import { observedRecord } from '../../src/protocol/observation-record.ts'
import { NativePageAdapter } from '../../src/runner/native-pool.ts'
import { RunningTest } from '../../src/runner/running-test.ts'
import { unixOnly } from '../support/platform-skip.ts'
import { ScriptedProcess } from '../support/scripted-process.ts'
import { earlyClock } from './early-waits-clock.ts'
import { readRequests, solidPng, startFakeExecutor } from './native-fake-executor.ts'
import { deskSignIn, openFake, phoneSignIn } from './native-interaction-fake.ts'

// The macOS and iOS driver's own machinery: fake tools written as shell scripts, and POSIX processes and signals,
// which Windows, where a config that names a native app is refused, does not run.
const macDriver = { skip: unixOnly("the macOS driver's own machinery") }

describe('native app session', { concurrency: 8 }, () => {
  const bundle: AppBundle = { appPath: '/Apps/TaskDesk.app', bundleId: 'dev.retest.fixtures.taskdesk', version: '1.0', build: '1', executable: 'TaskDesk', platforms: ['MacOSX'], sha256: 'abc' }
  const identity: NativeExecutionIdentity = {
    platform: 'macos',
    app: { bundleId: bundle.bundleId, version: '1.0', build: '1', path: bundle.appPath, sha256: 'abc' },
    os: { name: 'macOS', version: '27.0.1', build: '26A434' },
    executor: { name: 'mac2', version: '4.3.6', commit: 'f38257191fa9f273a684f6a9c8c2b16d1272bd09', commitVerified: false, productsSha256: 'def', origin: 'adopted' },
    xcode: { version: '26.5', build: '17F42' },
  }
  const interrupted: Failure = { class: 'interrupted', message: 'The run was interrupted.' }
  type Behaviour = 'answer' | 'hang' | 'refused-connection' | 'invalid-session'

  class MemoryDriver implements NativeAppDriver {
    readonly platform = 'macos' as const
    readonly bundle = bundle
    readonly identity = identity
    readonly resetPolicy: ResetPolicy = { appData: 'kept', keychain: 'kept' }
    readonly captureSources: readonly CaptureSource[] = ['window-crop']
    readonly runtimeProcessIds: readonly number[] = [100, 101]
    readonly calls: string[] = []
    readonly behaviour: Record<string, Behaviour> = {}
    running = false
    pid = 4242
    command = '/Apps/TaskDesk.app/Contents/MacOS/TaskDesk -reset'
    foreignPids: number[] = []
    processReadFails = false
    failingReadings = 0
    readings = 0
    launchStartsApp = true
    readingsHang = false
    blocker: Failure | undefined
    forceEndLeft: string[] = []
    forceEnded: number[][] = []
    forceEndedProcesses: RecordedProcess[][] = []
    releases = 0
    startedAt: string | undefined
    exitingReadings = 0
    #exiting = 0
    sourceRedact: ((text: string) => string) | undefined
    inFlight = 0
    mostInFlight = 0
    dispatched: (() => void) | undefined

    async #call<T>(name: string, bounds: RequestBounds, answer: () => T): Promise<DriverAnswer<T>> {
      this.calls.push(name)
      this.inFlight += 1
      this.mostInFlight = Math.max(this.mostInFlight, this.inFlight)
      try {
        const behaviour = this.behaviour[name] ?? 'answer'
        if (behaviour === 'refused-connection') return { status: 'not_sent', reason: 'connection_refused', message: 'nothing listens' }
        if (behaviour === 'invalid-session') return { status: 'refused', error: 'invalid session id', message: 'gone', httpStatus: 404, durationMs: 1 }
        if (behaviour === 'hang') {
          this.dispatched?.()
          return await new Promise((resolve) => {
            const timer = setTimeout(() => resolve({ status: 'unknown', reason: 'timeout', message: 'no answer', durationMs: bounds.timeoutMs }), bounds.timeoutMs)
            bounds.signal?.addEventListener('abort', () => {
              clearTimeout(timer)
              resolve({ status: 'unknown', reason: 'stopped', message: 'stopped', durationMs: 1 })
            })
          })
        }
        await new Promise((resolve) => setTimeout(resolve, 5))
        return { status: 'answered', value: answer(), durationMs: 5 }
      } finally {
        this.inFlight -= 1
      }
    }

    install(_build: AppBuild, bounds: RequestBounds): Promise<DriverAnswer<unknown>> {
      return this.#call('install', bounds, () => null)
    }
    async launchBlocker(bounds: RequestBounds): Promise<Failure | undefined> {
      this.calls.push('launchBlocker')
      if (this.readingsHang) {
        await stopped(bounds)
        return { class: 'not_actionable', message: 'Retest could not read whether a copy runs, so it launched nothing.' }
      }
      return this.blocker
    }
    launch(_launch: LaunchSpec, bounds: RequestBounds): Promise<DriverAnswer<unknown>> {
      return this.#call('launch', bounds, () => {
        if (this.launchStartsApp) this.running = true
        return null
      })
    }
    activate(bounds: RequestBounds): Promise<DriverAnswer<unknown>> {
      return this.#call('activate', bounds, () => null)
    }
    terminate(bounds: RequestBounds): Promise<DriverAnswer<boolean>> {
      return this.#call('terminate', bounds, () => {
        const was = this.running
        this.running = false
        if (was) this.#exiting = this.exitingReadings
        return was
      })
    }
    state(bounds: RequestBounds): Promise<DriverAnswer<ExecutorAppState>> {
      return this.#call('state', bounds, (): ExecutorAppState => (this.running ? 4 : 1))
    }
    async processState(bounds: RequestBounds): Promise<AppProcessReading> {
      this.calls.push('processState')
      this.readings += 1
      if (this.readingsHang && bounds.signal !== undefined) {
        await stopped(bounds)
        return { ok: false, problem: 'ps was stopped' }
      }
      if (this.processReadFails) return { ok: false, problem: 'ps could not run' }
      if (this.failingReadings > 0) {
        this.failingReadings -= 1
        return { ok: false, problem: 'ps could not run' }
      }
      const start = this.startedAt === undefined ? {} : { startedAt: this.startedAt }
      const exiting = !this.running && this.#exiting > 0
      if (exiting) this.#exiting -= 1
      const own = this.running ? [{ pid: this.pid, command: this.command, ...start }] : exiting ? [{ pid: this.pid, command: '(TaskDesk)', ...start }] : []
      const processes = [...own, ...this.foreignPids.map((pid) => ({ pid, command: '/Elsewhere/TaskDesk.app/Contents/MacOS/TaskDesk' }))]
      return { ok: true, running: processes.length > 0, pids: processes.map((entry) => entry.pid), processes }
    }
    capture(_source: CaptureSource, bounds: RequestBounds): Promise<DriverAnswer<Uint8Array>> {
      return this.#call('capture', bounds, () => solidPng(8, 6))
    }
    source(bounds: RequestBounds, redact?: (text: string) => string): Promise<DriverAnswer<ScopedSource>> {
      this.sourceRedact = redact
      return this.#call('source', bounds, () => ({ xml: '<XCUIElementTypeWindow title="hunter2"/>', elements: 1, hashedMenuElements: 0 }))
    }
    async forceEnd(processes: readonly RecordedProcess[]): Promise<string[]> {
      this.forceEnded.push(processes.map((entry) => entry.pid))
      this.forceEndedProcesses.push([...processes])
      if (this.forceEndLeft.length === 0) this.running = false
      return this.forceEndLeft
    }
    async endExecutorSession(): Promise<string[]> {
      this.calls.push('endExecutorSession')
      return []
    }
    released(): void {
      this.releases += 1
    }
  }

  function stopped(bounds: RequestBounds): Promise<void> {
    return new Promise((resolve) => {
      if (bounds.signal?.aborted === true) resolve()
      bounds.signal?.addEventListener('abort', () => resolve(), { once: true })
    })
  }

  async function untilCalled(driver: MemoryDriver, call: string, times: number): Promise<void> {
    while (driver.calls.filter((made) => made === call).length < times) await new Promise((resolve) => setTimeout(resolve, 5))
  }

  function open(driver: MemoryDriver, attemptId = 'k3v9q0x2mb'): NativeAppSession {
    return new NativeAppSession(driver, { owner: { runId: 'run', testId: 'test', attemptId, app: 'desk' }, launch: { arguments: ['-reset'], environment: {} }, redact: (text) => text.replaceAll('hunter2', '{{password}}') })
  }

  test('scope retries pass only the remaining source budget to each driver read', async () => {
    const driver = new MemoryDriver()
    const budgets: number[] = []
    const source = driver.source.bind(driver)
    driver.source = async (bounds, redact) => {
      budgets.push(bounds.timeoutMs)
      if (budgets.length < 3) return { status: 'unknown', reason: 'unreadable', message: 'The app has no window in its tree.', durationMs: 0 }
      return source(bounds, redact)
    }
    const read = await open(driver).readSource(1000)
    assert.equal(read.ok, true)
    assert.equal(budgets.length, 3)
    assert.ok(budgets.every(budget => budget > 0 && budget <= 1000))
    for (let index = 1; index < budgets.length; index++) assert.ok((budgets[index] ?? 1000) < (budgets[index - 1] ?? 0), 'a retry never resets the read budget')
  })

  test('everything a session hands out carries its session id and the launch it belongs to', async () => {
    const session = open(new MemoryDriver())
    assert.equal(session.sessionId, formatSessionId('k3v9q0x2mb', 'desk'))
    assert.equal(session.identity.sessionId, session.sessionId)
    assert.deepEqual((await session.launch(5000)).input, 'sent')
    const capture = await session.capture(5000)
    assert.ok(capture.ok)
    if (!capture.ok) return
    const { instance } = capture.capture.reference
    assert.match(instance, /^[0-9a-f]{12}$/)
    assert.deepEqual(capture.capture.reference, { sessionId: session.sessionId, instance, generation: 1, observationId: 'o1' })
    assert.equal(capture.capture.source, 'window-crop')
    assert.deepEqual([capture.capture.width, capture.capture.height], [8, 6])
    const tree = await session.readSource(5000)
    assert.ok(tree.ok)
    if (!tree.ok) return
    assert.deepEqual(tree.tree.reference, { sessionId: session.sessionId, instance, generation: 1, observationId: 'o2' })
    assert.equal(tree.tree.source.xml, '<XCUIElementTypeWindow title="{{password}}"/>', 'the tree is redacted before it leaves the session')
  })

  test('a launch reads the state first, asks the operating system what blocks it, launches once and notes its process', async () => {
    const driver = new MemoryDriver()
    const session = open(driver)
    assert.deepEqual(await session.launch(5000), { result: { ok: true }, input: 'sent' })
    assert.deepEqual(driver.calls, ['state', 'launchBlocker', 'launch', 'processState'])
    assert.deepEqual(session.processIds, [4242])
    assert.deepEqual(await session.appState(5000), { ok: true, state: 'foreground' })
    assert.deepEqual(await session.terminate(5000), { result: { ok: true }, input: 'sent' })
    assert.deepEqual(await session.appState(5000), { ok: true, state: 'not_running' })
    assert.deepEqual(session.appStatus, { generation: 1, expectedRunning: false, endedUnexpectedly: false, unexpectedEnds: [] })
  })

  test('a launch is refused while the app runs, so the executors cannot bring it forward with none of the arguments', async () => {
    const driver = new MemoryDriver()
    driver.running = true
    const launched = await open(driver).launch(5000)
    assert.equal(launched.input, 'not_sent')
    assert.equal(!launched.result.ok && launched.result.failure.class, 'not_actionable')
    assert.equal(driver.calls.includes('launch'), false)
  })

  test('a running copy the operating system shows blocks the launch, and nothing is sent', async () => {
    const driver = new MemoryDriver()
    driver.blocker = { class: 'not_actionable', message: 'A copy of dev.retest.fixtures.taskdesk is already running (pid 99).' }
    const launched = await open(driver).launch(5000)
    assert.deepEqual(launched, { result: { ok: false, failure: driver.blocker }, input: 'not_sent' })
    assert.equal(driver.calls.includes('launch'), false)
  })

  test('a reference from an earlier launch, another session or a lost session is refused', async () => {
    const driver = new MemoryDriver()
    const session = open(driver)
    await session.launch(5000)
    const first = await session.capture(5000)
    assert.ok(first.ok)
    if (!first.ok) return
    assert.equal(session.checkReference(first.capture.reference), undefined)
    await session.terminate(5000)
    assert.equal(session.checkReference(first.capture.reference)?.class, 'not_actionable', 'the launch is over')
    await session.launch(5000)
    const stale = session.checkReference(first.capture.reference)
    assert.equal(stale?.class, 'not_actionable')
    assert.match(stale?.message ?? '', /from launch 1; the app is on launch 2/)
    const other = open(new MemoryDriver(), 'p0q1r2s3t4')
    assert.equal(other.checkReference(first.capture.reference)?.class, 'usage')
    session.markLost({ class: 'session_lost', message: 'gone' })
    const current = { ...first.capture.reference, generation: 2 }
    assert.equal(session.checkReference(current)?.class, 'session_lost')
  })

  test('a cancelled session sends nothing more, and a stop takes its class from the failure it carries', async () => {
    const driver = new MemoryDriver()
    const session = open(driver)
    session.cancel(interrupted)
    const launched = await session.launch(5000)
    assert.equal(launched.input, 'not_sent')
    assert.equal(!launched.result.ok && launched.result.failure.class, 'interrupted')
    assert.deepEqual(driver.calls, [])
  })

  test('a cancel after the launch went leaves its outcome unknown, records it, and reconciliation reads the process', async () => {
    const driver = new MemoryDriver()
    driver.behaviour['launch'] = 'hang'
    const session = open(driver)
    const dispatched = new Promise<void>((resolve) => {
      driver.dispatched = resolve
    })
    const launching = session.launch(10_000)
    await dispatched
    session.cancel(interrupted)
    const launched = await launching
    assert.equal(launched.input, 'unknown')
    assert.equal(!launched.result.ok && launched.result.failure.class, 'interrupted')
    assert.equal(!launched.result.ok && launched.result.failure.details?.['inputSent'], 'unknown')
    assert.equal(session.unknownOutcomes.length, 1)
    assert.equal(session.unknownOutcomes[0]?.kind, 'launch')
    assert.equal((await session.activate(5000)).input, 'not_sent', 'nothing new goes after the cancel')
    driver.running = true
    const reconciled = await session.reconcile(5000)
    assert.deepEqual(reconciled[0]?.reconciled, { ok: true, running: true, pids: [4242] })
    assert.equal(driver.calls.filter((call) => call === 'launch').length, 1, 'the launch went once')
  })

  test('a launch whose answer never came within its time is unknown and is never sent again', async () => {
    const driver = new MemoryDriver()
    driver.behaviour['launch'] = 'hang'
    const session = open(driver)
    const launched = await session.launch(60)
    assert.equal(launched.input, 'unknown')
    assert.equal(!launched.result.ok && launched.result.failure.class, 'timeout')
    assert.equal(session.unknownOutcomes.length, 1)
    assert.equal(session.appStatus.expectedRunning, false, 'no process of the app was seen, so nothing is expected to run')
  })

  test('a launch that timed out before its app started is not later taken for a crash', async () => {
    const driver = new MemoryDriver()
    driver.behaviour['launch'] = 'hang'
    const session = open(driver)
    await session.launch(60)
    assert.deepEqual(await session.appState(5000), { ok: true, state: 'not_running' })
    assert.deepEqual(session.appStatus.unexpectedEnds, [])
    assert.equal(session.appStatus.endedUnexpectedly, false)
  })

  test('a caller signal stopped for no failure counts as a timeout', async () => {
    const driver = new MemoryDriver()
    driver.behaviour['activate'] = 'hang'
    driver.running = true
    const session = open(driver)
    const stop = new AbortController()
    setTimeout(() => stop.abort('the caller gave up'), 30)
    const activated = await session.activate(5000, stop.signal)
    assert.equal(!activated.result.ok && activated.result.failure.class, 'timeout')
    assert.equal(activated.input, 'unknown')
  })

  test('an app found not running after its launch has ended unexpectedly; activate refuses instead of relaunching it', async () => {
    const driver = new MemoryDriver()
    const session = open(driver)
    await session.launch(5000)
    driver.running = false
    const activated = await session.activate(5000)
    assert.equal(activated.input, 'not_sent')
    assert.equal(!activated.result.ok && activated.result.failure.class, 'session_lost')
    assert.equal(!activated.result.ok && activated.result.failure.details?.['appEnded'], true)
    assert.equal(driver.calls.includes('activate'), false, 'XCTest would have launched it again')
    assert.deepEqual(session.appStatus, { generation: 1, expectedRunning: false, endedUnexpectedly: true, unexpectedEnds: [1] })
  })

  test('a lost executor connection loses the session: nothing more is sent', async () => {
    const driver = new MemoryDriver()
    driver.behaviour['state'] = 'refused-connection'
    const session = open(driver)
    const state = await session.appState(5000)
    assert.equal(!state.ok && state.failure.class, 'session_lost')
    const count = driver.calls.length
    const launched = await session.launch(5000)
    assert.equal(!launched.result.ok && launched.result.failure.class, 'session_lost')
    assert.equal(driver.calls.length, count)
  })

  test('a session the executor no longer knows is lost', async () => {
    const driver = new MemoryDriver()
    driver.behaviour['state'] = 'invalid-session'
    const session = open(driver)
    const state = await session.appState(5000)
    assert.equal(!state.ok && state.failure.class, 'session_lost')
    assert.equal(!(await session.capture(5000)).ok, true)
  })

  test('requests run one at a time in the order they came', async () => {
    const driver = new MemoryDriver()
    const session = open(driver)
    await session.launch(5000)
    await Promise.all([session.appState(5000), session.capture(5000), session.readSource(5000), session.activate(5000), session.appState(5000)])
    assert.equal(driver.mostInFlight, 1)
  })

  test('dispose terminates what the session launched, ends the executor session and lets the next session open', async () => {
    const driver = new MemoryDriver()
    const session = open(driver)
    await session.launch(5000)
    await session.dispose(5000)
    assert.equal(driver.running, false)
    assert.deepEqual(driver.calls.slice(-3), ['terminate', 'processState', 'endExecutorSession'])
    assert.equal(driver.releases, 1)
    const after = await session.appState(5000)
    assert.equal(!after.ok && after.failure.class, 'session_lost')
    await session.dispose(5000)
    assert.equal(driver.releases, 1, 'a second dispose waits for the first')
  })

  test('dispose ends only the processes of its own launch by the operating system when the executor cannot', async () => {
    const driver = new MemoryDriver()
    const session = open(driver)
    await session.launch(5000)
    driver.behaviour['terminate'] = 'refused-connection'
    driver.forceEndLeft = ['pid 4242 of dev.retest.fixtures.taskdesk is still running.']
    await assert.rejects(session.dispose(5000), (error: unknown) => error instanceof NativeError && error.failure.class === 'cleanup_failed' && /4242/.test(error.message))
    assert.deepEqual(driver.forceEnded, [[4242]])
  })

  test('a timeout outside 1 ms to the longest budget is a usage failure and sends nothing', async () => {
    const driver = new MemoryDriver()
    const launched = await open(driver).launch(0)
    assert.equal(!launched.result.ok && launched.result.failure.class, 'usage')
    assert.deepEqual(driver.calls, [])
  })

  test('a capture source the platform does not offer is unsupported', async () => {
    const capture = await open(new MemoryDriver()).capture(5000, { source: 'simulator-display' })
    assert.equal(!capture.ok && capture.failure.class, 'unsupported')
  })

  test('a serial lane lets one holder through at a time, and a wait stops with its signal or its time', async () => {
    const lane = new SerialLane()
    const first = await lane.acquire(undefined, 1000)
    assert.ok(first.ok)
    const timedOut = await lane.acquire(undefined, 30)
    assert.deepEqual(timedOut, { ok: false, reason: 'timed_out' })
    const stop = new AbortController()
    const stopped = lane.acquire(stop.signal, 1000)
    stop.abort()
    assert.deepEqual(await stopped, { ok: false, reason: 'stopped' })
    const waiting = lane.acquire(undefined, 1000)
    if (first.ok) first.release()
    const second = await waiting
    assert.ok(second.ok)
  })

  test('a launch that never went starts no new generation and leaves nothing to clean up', async () => {
    const driver = new MemoryDriver()
    driver.behaviour['launch'] = 'refused-connection'
    const session = open(driver)
    const launched = await session.launch(5000)
    assert.equal(launched.input, 'not_sent')
    assert.deepEqual(session.appStatus, { generation: 0, expectedRunning: false, endedUnexpectedly: false, unexpectedEnds: [] })
    assert.deepEqual(session.unknownOutcomes, [])
  })

  test('a launch whose state read never answered sends nothing, records no launch, and dispose ends nothing', async () => {
    const driver = new MemoryDriver()
    driver.behaviour['state'] = 'hang'
    const session = open(driver)
    const dispatched = new Promise<void>((resolve) => {
      driver.dispatched = resolve
    })
    const launching = session.launch(10_000)
    await dispatched
    session.cancel(interrupted)
    const launched = await launching
    assert.equal(launched.input, 'not_sent')
    assert.deepEqual(session.unknownOutcomes, [])
    assert.equal(session.appStatus.generation, 0)
    await session.dispose(5000)
    assert.deepEqual(driver.calls, ['state', 'endExecutorSession'], 'no launch, no terminate and no process was ended')
    assert.deepEqual(driver.forceEnded, [])
  })

  test('an activate whose state read never answered sends nothing', async () => {
    const driver = new MemoryDriver()
    driver.running = true
    driver.behaviour['state'] = 'hang'
    const activated = await open(driver).activate(60)
    assert.equal(activated.input, 'not_sent')
    assert.equal(!activated.result.ok && activated.result.failure.class, 'timeout')
    assert.equal(driver.calls.includes('activate'), false)
  })

  test('a crash nobody saw before a relaunch is kept after the relaunch', async () => {
    const driver = new MemoryDriver()
    const session = open(driver)
    await session.launch(5000)
    driver.running = false
    assert.deepEqual(await session.launch(5000), { result: { ok: true }, input: 'sent' })
    assert.deepEqual(session.appStatus, { generation: 2, expectedRunning: true, endedUnexpectedly: true, unexpectedEnds: [1] })
  })

  test('a copy the session did not launch is never terminated or ended, on any path', async () => {
    const driver = new MemoryDriver()
    const session = open(driver)
    await session.launch(5000)
    driver.foreignPids = [777]
    const terminated = await session.terminate(5000)
    assert.equal(terminated.input, 'not_sent')
    assert.match(!terminated.result.ok ? terminated.result.failure.message : '', /did not launch runs \(pid 777\)/)
    assert.equal(driver.calls.includes('terminate'), false, 'the executor terminates by bundle id or path, so it was not asked')
    await session.dispose(5000)
    assert.equal(driver.calls.includes('terminate'), false)
    assert.deepEqual(driver.forceEnded, [[4242]], 'only the session\'s own process was ended')
  })

  test('a copy that comes up after the launch\'s window is never the session\'s: terminate refuses it, dispose names it and ends nothing', async () => {
    const driver = new MemoryDriver()
    driver.behaviour['launch'] = 'hang'
    const session = open(driver)
    const launched = await session.launch(60)
    assert.equal(launched.input, 'unknown')
    driver.running = true
    driver.behaviour['terminate'] = 'refused-connection'
    const terminated = await session.terminate(5000)
    assert.equal(terminated.input, 'not_sent')
    assert.match(!terminated.result.ok ? terminated.result.failure.message : '', /did not launch runs \(pid 4242\)/)
    await assert.rejects(session.dispose(5000), (error: unknown) => error instanceof NativeError && error.failure.class === 'cleanup_failed' && /runs \(pid 4242\) after a launch of this session whose process the session never saw; it was not ended/.test(error.message))
    assert.deepEqual(driver.forceEnded, [], 'a copy seen after the window was not ended')
    assert.equal(driver.calls.includes('terminate'), false, 'nor terminated through the executor')
    assert.equal(driver.running, true)
  })

  test('the window that claims a launch\'s process never runs past the launch\'s own time', async () => {
    const driver = new MemoryDriver()
    driver.launchStartsApp = false
    const session = open(driver)
    const started = performance.now()
    const launched = await session.launch(150)
    const took = performance.now() - started
    assert.equal(!launched.result.ok && launched.result.failure.class, 'session_lost')
    assert.ok(took < 1000, `the launch took ${Math.round(took)} ms, past its 150 ms`)
  })

  test('a launch whose process reading fails within its window fails, and the session owns nothing of it', async () => {
    const driver = new MemoryDriver()
    const session = open(driver)
    driver.failingReadings = 1000
    const launched = await session.launch(150)
    assert.equal(launched.input, 'sent')
    assert.equal(!launched.result.ok && launched.result.failure.class, 'outcome_unknown')
    assert.match(!launched.result.ok ? launched.result.failure.message : '', /could not read the app's processes \(ps could not run\), so the session owns none of them/)
    assert.deepEqual(session.processIds, [])
    driver.failingReadings = 0
    driver.behaviour['terminate'] = 'refused-connection'
    await assert.rejects(session.dispose(5000), (error: unknown) => error instanceof NativeError && /never saw; it was not ended/.test(error.message))
    assert.deepEqual(driver.forceEnded, [])
  })

  test('a process the session recorded is ended only while its pid still runs the recorded command line', async () => {
    const driver = new MemoryDriver()
    const session = open(driver)
    await session.launch(5000)
    driver.command = '/usr/libexec/something-else'
    driver.behaviour['terminate'] = 'refused-connection'
    const terminated = await session.terminate(5000)
    assert.equal(terminated.input, 'not_sent', 'the process under the pid is not the session\'s, so nothing was terminated')
    await session.dispose(5000)
    assert.deepEqual(driver.forceEnded, [], 'the process now under the pid was not ended')
  })

  test('dispose ends the session\'s process under the command line it recorded at the launch', async () => {
    const driver = new MemoryDriver()
    const session = open(driver)
    await session.launch(5000)
    driver.behaviour['terminate'] = 'refused-connection'
    await session.dispose(5000)
    assert.deepEqual(driver.forceEndedProcesses, [[{ pid: 4242, command: '/Apps/TaskDesk.app/Contents/MacOS/TaskDesk -reset' }]])
  })

  test('a session whose launch never showed a process ends nothing at dispose, and says nothing is left', async () => {
    const driver = new MemoryDriver()
    driver.behaviour['launch'] = 'hang'
    const session = open(driver)
    await session.launch(60)
    await session.dispose(5000)
    assert.deepEqual(driver.forceEnded, [])
    assert.equal(driver.calls.includes('terminate'), false)
  })

  test('an app the session cannot read after a launch that may have gone makes dispose fail by name, never pass', async () => {
    const driver = new MemoryDriver()
    driver.behaviour['launch'] = 'hang'
    const session = open(driver)
    await session.launch(60)
    driver.processReadFails = true
    await assert.rejects(session.dispose(5000), (error: unknown) => error instanceof NativeError && error.failure.class === 'cleanup_failed' && /could not be read/.test(error.message))
  })

  test('a stop during the readings before a launch or a terminate takes its class from the stop', async () => {
    const driver = new MemoryDriver()
    driver.readingsHang = true
    const session = open(driver)
    const launchStop = new AbortController()
    const launching = session.launch(5000, launchStop.signal)
    await untilCalled(driver, 'launchBlocker', 1)
    launchStop.abort(interrupted)
    const launched = await launching
    assert.equal(launched.input, 'not_sent')
    assert.equal(!launched.result.ok && launched.result.failure.class, 'interrupted')
    driver.readingsHang = false
    await session.launch(5000)
    driver.readingsHang = true
    const terminateStop = new AbortController()
    const before = driver.calls.filter((made) => made === 'processState').length
    const terminating = session.terminate(5000, terminateStop.signal)
    await untilCalled(driver, 'processState', before + 1)
    terminateStop.abort(interrupted)
    const terminated = await terminating
    assert.equal(!terminated.result.ok && terminated.result.failure.class, 'interrupted')
    driver.readingsHang = false
  })

  test('an unknown launch attributes to itself only the processes shown right after it, and dispose ends those', async () => {
    const driver = new MemoryDriver()
    driver.behaviour['launch'] = 'hang'
    const session = open(driver)
    const dispatched = new Promise<void>((resolve) => {
      driver.dispatched = resolve
    })
    const launching = session.launch(10_000)
    await dispatched
    driver.running = true
    session.cancel(interrupted)
    const launched = await launching
    assert.equal(launched.input, 'unknown')
    assert.deepEqual(session.unknownOutcomes[0]?.processesAfter, { ok: true, running: true, pids: [4242] })
    driver.behaviour['terminate'] = 'refused-connection'
    await session.dispose(5000)
    assert.deepEqual(driver.forceEnded, [[4242]])
  })

  test('a failed process reading refuses the terminate by name', async () => {
    const driver = new MemoryDriver()
    const session = open(driver)
    await session.launch(5000)
    driver.processReadFails = true
    const terminated = await session.terminate(5000)
    assert.equal(terminated.input, 'not_sent')
    assert.match(!terminated.result.ok ? terminated.result.failure.message : '', /could not read which copies/)
  })

  test('a session reopened for the same attempt and app refuses the references of the one before', async () => {
    const first = open(new MemoryDriver())
    await first.launch(5000)
    const capture = await first.capture(5000)
    if (!capture.ok) throw new Error(capture.failure.message)
    await first.dispose(5000)
    const second = open(new MemoryDriver())
    await second.launch(5000)
    assert.equal(second.sessionId, first.sessionId)
    const refused = second.checkReference(capture.capture.reference)
    assert.equal(refused?.class, 'usage')
    assert.match(refused?.message ?? '', /earlier session/)
  })

  test('disposal never resends an unanswered terminate and ends only its retained launch record', async () => {
    const driver = new MemoryDriver()
    const session = open(driver)
    await session.launch(5000)
    driver.behaviour['terminate'] = 'hang'
    const terminated = await session.terminate(50)
    assert.equal(terminated.input, 'unknown')
    assert.equal(session.unknownOutcomes[0]?.kind, 'terminate')
    await session.dispose(5000)
    assert.equal(driver.calls.filter((call) => call === 'terminate').length, 1)
    assert.deepEqual(driver.forceEndedProcesses, [[{ pid: driver.pid, command: driver.command }]])
    assert.equal(driver.running, false)
    assert.equal(session.unknownOutcomes[0]?.kind, 'terminate', 'the unanswered request stays unknown after cleanup')
  })

  test('a terminate waits while the app it launched still shows by its short name as it exits', async () => {
    const driver = new MemoryDriver()
    driver.startedAt = 'Mon Oct 5 09:00:00 2026'
    driver.exitingReadings = 3
    const session = open(driver)
    assert.deepEqual(await session.launch(5000), { result: { ok: true }, input: 'sent' })
    assert.deepEqual(await session.terminate(5000), { result: { ok: true }, input: 'sent' })
    const afterTerminate = driver.calls.slice(driver.calls.lastIndexOf('terminate') + 1).filter((call) => call === 'processState').length
    assert.ok(afterTerminate >= 4, `the session read until the exiting app was gone (${afterTerminate} readings), never taking it for another process`)
    await session.dispose(5000)
  })

  test('a process under a recorded pid with another start is not the session\'s: terminate refuses it and dispose ends nothing', async () => {
    const driver = new MemoryDriver()
    driver.startedAt = 'Mon Oct 5 09:00:00 2026'
    const session = open(driver)
    await session.launch(5000)
    driver.startedAt = 'Mon Oct 5 09:05:00 2026'
    const terminated = await session.terminate(5000)
    assert.equal(terminated.input, 'not_sent')
    assert.match(!terminated.result.ok ? terminated.result.failure.message : '', /did not launch runs \(pid 4242\)/)
    assert.equal(driver.calls.includes('terminate'), false)
    await session.dispose(5000).catch(() => undefined)
    assert.deepEqual(driver.forceEnded, [], 'the process of another start is never ended')
  })

  test('a cancelled session refuses its references and every new request, and says it is cancelled; disposed, it says it has ended', async () => {
    const driver = new MemoryDriver()
    const session = open(driver)
    await session.launch(5000)
    const taken = await session.capture(5000)
    if (!taken.ok) throw new Error(taken.failure.message)
    assert.deepEqual([session.cancelled, session.ended], [false, false])
    assert.equal(session.checkReference(taken.capture.reference), undefined)
    session.cancel(interrupted)
    assert.deepEqual([session.cancelled, session.ended], [true, false])
    const refusal = session.checkReference(taken.capture.reference)
    assert.equal(refusal?.class, 'interrupted')
    assert.equal(refusal?.details?.['stale'], true)
    assert.match(refusal?.message ?? '', /belongs to a session that was cancelled/)
    const activated = await session.activate(5000)
    assert.deepEqual([activated.input, !activated.result.ok && activated.result.failure.class], ['not_sent', 'interrupted'])
    await session.dispose(5000)
    assert.deepEqual([session.cancelled, session.ended], [true, true])
  })

  test('a lost session says it has ended', () => {
    const session = open(new MemoryDriver())
    session.markLost({ class: 'session_lost', message: 'The runner app ended.' })
    assert.deepEqual([session.cancelled, session.ended], [false, true])
  })

  test('a tree is read with the session\'s redactor, so menu text is redacted before it is hashed', async () => {
    const driver = new MemoryDriver()
    const session = open(driver)
    await session.readSource(5000)
    assert.equal(driver.sourceRedact?.('Signed in as hunter2'), 'Signed in as {{password}}')
  })
})

describe('native webdriver client', { concurrency: 4 }, () => {
  async function executor(t: TestContext, config: Record<string, unknown> = {}): Promise<{ readonly client: ExecutorClient; readonly folder: string }> {
    const folder = await mkdtemp(join(tmpdir(), 'retest-native-client-'))
    await writeFile(join(folder, 'config.json'), JSON.stringify(config))
    const server = await startFakeExecutor({ folder })
    t.after(async () => {
      await server.close()
      await rm(folder, { recursive: true, force: true })
    })
    return { client: new ExecutorClient({ executor: 'webdriveragent', host: '127.0.0.1', port: server.port }), folder }
  }

  async function session(client: ExecutorClient): Promise<ExecutorSession> {
    const created = await client.createSession({ timeoutMs: 2000 })
    assert.equal(created.status, 'answered')
    if (created.status !== 'answered') throw new Error('no session')
    return created.value
  }

  const app = { bundleId: 'dev.retest.fixtures.taskphone' }

  test('the client can send only the exact routes, and none that types, reads back and types again', () => {
    for (const route of executorRoutes) assert.doesNotMatch(route, /\/value|\/clear/, route)
    const sessionMethods = Object.getOwnPropertyNames(ExecutorSession.prototype)
    const clientMethods = Object.getOwnPropertyNames(ExecutorClient.prototype)
    assert.deepEqual(sessionMethods.filter((name) => /value|clear/i.test(name)), [])
    assert.deepEqual(clientMethods.sort(), ['constructor', 'createSession', 'shutdown', 'status'])
    assert.equal(new Set(executorRoutes).size, 16)
  })

  test('an answer is answered and counts as sent; a WebDriver error is refused', async (t) => {
    const { client, folder } = await executor(t)
    const status = await client.status({ timeoutMs: 2000 })
    assert.deepEqual(status.status === 'answered' && status.value, { ready: true, os: 'Fake OS 1.0' })
    const active = await session(client)
    const launched = await active.launchApp({ target: app, arguments: ['-reset'], environment: { RETEST_SERVICE_URL: 'http://127.0.0.1:1' } }, { timeoutMs: 2000 })
    assert.equal(launched.status, 'answered')
    assert.equal(inputDispatch(launched), 'sent')
    const state = await active.appState(app, { timeoutMs: 2000 })
    assert.equal(state.status === 'answered' && state.value, 4)
    const launchRequest = readRequests(folder).find((request) => request.path.endsWith('/wda/apps/launch'))
    assert.deepEqual(JSON.parse(launchRequest?.body ?? '{}'), { bundleId: app.bundleId, arguments: ['-reset'], environment: { RETEST_SERVICE_URL: 'http://127.0.0.1:1' } })
    await active.terminateApp(app, { timeoutMs: 2000 })
  })

  test('a request with no answer before its deadline is an unknown outcome, sent once and never again', async (t) => {
    const { client, folder } = await executor(t, { routes: { 'POST /session/:session/wda/apps/launch': { hang: true } } })
    const active = await session(client)
    const started = performance.now()
    const launched = await active.launchApp({ target: app, arguments: [], environment: {} }, { timeoutMs: 120 })
    const took = performance.now() - started
    assert.equal(launched.status, 'unknown')
    assert.equal(launched.status === 'unknown' && launched.reason, 'timeout')
    assert.equal(inputDispatch(launched), 'unknown')
    assert.ok(took >= 110 && took < 2000, `ended after ${took} ms`)
    assert.equal(readRequests(folder).filter((request) => request.path.endsWith('/wda/apps/launch')).length, 1, 'the executor received the launch once')
  })

  test('a connection dropped after the request went is an unknown outcome', async (t) => {
    const { client } = await executor(t, { routes: { 'POST /session/:session/wda/apps/terminate': { drop: true } } })
    const active = await session(client)
    const terminated = await active.terminateApp(app, { timeoutMs: 2000 })
    assert.equal(terminated.status === 'unknown' && terminated.reason, 'connection_lost')
    assert.equal(inputDispatch(terminated), 'unknown')
  })

  test('nothing listening means the request was not sent', async () => {
    const blocker = createServer()
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const address = blocker.address()
    const port = address !== null && typeof address === 'object' ? address.port : 0
    await new Promise<void>((resolve) => blocker.close(() => resolve()))
    const client = new ExecutorClient({ executor: 'mac2', host: '127.0.0.1', port })
    const status = await client.status({ timeoutMs: 1000 })
    assert.equal(status.status === 'not_sent' && status.reason, 'connection_refused')
    assert.equal(inputDispatch(status), 'not_sent')
  })

  test('a stop before the request goes sends nothing; a stop after it went leaves the outcome unknown', async (t) => {
    const { client, folder } = await executor(t, { routes: { 'POST /session/:session/wda/apps/activate': { hang: true } } })
    const active = await session(client)
    const early = new AbortController()
    early.abort()
    const before = await active.activateApp(app, { timeoutMs: 2000, signal: early.signal })
    assert.equal(before.status === 'not_sent' && before.reason, 'stopped')
    assert.equal(readRequests(folder).filter((request) => request.path.endsWith('/activate')).length, 0)
    const late = new AbortController()
    setTimeout(() => late.abort(), 80)
    const after = await active.activateApp(app, { timeoutMs: 5000, signal: late.signal })
    assert.equal(after.status === 'unknown' && after.reason, 'stopped')
    assert.equal(readRequests(folder).filter((request) => request.path.endsWith('/activate')).length, 1)
  })

  test('an answer that is not WebDriver JSON is unknown, not a failure of the route', async (t) => {
    const { client } = await executor(t, { routes: { 'POST /session/:session/wda/apps/launch': { garbage: true } } })
    const launched = await (await session(client)).launchApp({ target: app, arguments: [], environment: {} }, { timeoutMs: 2000 })
    assert.equal(launched.status === 'unknown' && launched.reason, 'unreadable')
    assert.equal(inputDispatch(launched), 'unknown')
  })

  test('an error the route raises before acting counts as not sent; any other error as unknown', async (t) => {
    const { client } = await executor(t, { routes: { 'POST /session/:session/wda/apps/launch': { error: 'unknown error' }, 'POST /session/:session/wda/apps/activate': { error: 'invalid argument' } } })
    const active = await session(client)
    const launched = await active.launchApp({ target: app, arguments: [], environment: {} }, { timeoutMs: 2000 })
    assert.equal(launched.status === 'refused' && launched.error, 'unknown error')
    assert.equal(inputDispatch(launched), 'unknown')
    const activated = await active.activateApp(app, { timeoutMs: 2000 })
    assert.equal(inputDispatch(activated), 'not_sent')
  })

  test('a session the executor no longer knows sends nothing more', async (t) => {
    const { client, folder } = await executor(t)
    const first = await session(client)
    await session(client)
    const stale = await first.appState(app, { timeoutMs: 2000 })
    assert.equal(stale.status === 'refused' && stale.error, 'invalid session id')
    assert.match(first.ended ?? '', /no longer knows/)
    const count = readRequests(folder).length
    const after = await first.appState(app, { timeoutMs: 2000 })
    assert.equal(after.status === 'not_sent' && after.reason, 'session_ended')
    assert.equal(readRequests(folder).length, count, 'nothing reached the executor')
  })

  test('the tree leaves the client cut to the owned window, menus never kept', async (t) => {
    const { client } = await executor(t, { appName: 'TaskDesk' })
    const active = await session(client)
    const owned = await active.ownedSource({ platform: 'macos', bundleId: 'dev.retest.fixtures.taskdesk', appNames: ['TaskDesk'] }, { timeoutMs: 2000 })
    assert.equal(owned.status, 'answered')
    if (owned.status !== 'answered') return
    assert.match(owned.value.xml, /^<XCUIElementTypeWindow/)
    assert.doesNotMatch(owned.value.xml, /Recent Items|secret-file|MenuBar/)
    const other = await active.ownedSource({ platform: 'macos', bundleId: 'dev.retest.other', appNames: ['Other'] }, { timeoutMs: 2000 })
    assert.equal(other.status === 'unknown' && other.reason, 'unreadable')
    assert.doesNotMatch(other.status === 'unknown' ? other.message : '', /TaskDesk/)
  })

  test('key routes refuse the other executor\'s body shape without sending it', async (t) => {
    const { client, folder } = await executor(t)
    const active = await session(client)
    const pressed = await active.pressKeys(['a'], { timeoutMs: 1000 })
    assert.equal(pressed.status === 'not_sent' && pressed.reason, 'wrong_executor')
    assert.equal(readRequests(folder).filter((request) => request.path.endsWith('/wda/keys')).length, 0)
  })
})

describe('native capability declarations', { concurrency: 2 }, () => {
  const button = { by: 'testId', value: 'sign-in-button' } as const

  function oneError(failure: Failure | undefined, capability: string, driver: string): void {
    assert.ok(failure !== undefined, `expected the one error for ${capability}`)
    assert.equal(failure.class, 'unsupported')
    assert.match(failure.message, new RegExp(`^Not supported: ${capability}\\n`))
    assert.equal(failure.details?.['capability'], capability)
    assert.equal(failure.details?.['driver'], driver)
    assert.ok(failure.details?.['inputSent'] === false || failure.details?.['inputSent'] === 'not_sent', String(failure.details?.['inputSent']))
  }

  test("the iOS simulator's session declares WebDriverAgent's list, takes a tap, and refuses a click by name with nothing sent", async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    assert.equal(interaction.capabilities, webDriverAgentCapabilities)
    assert.equal(new NativePageAdapter(interaction).capabilities, webDriverAgentCapabilities)
    const tapped = await interaction.dispatch({ kind: 'tap', locator: button }, 2000)
    assert.equal(tapped.result.ok, true, JSON.stringify(tapped.result))
    const sentBefore = app.requests.length
    const clicked = await interaction.dispatch({ kind: 'click', locator: button }, 2000)
    oneError(clicked.result.ok ? undefined : clicked.result.failure, 'click', 'webdriveragent')
    assert.equal(clicked.input, 'not_sent')
    assert.equal(app.requests.length, sentBefore, 'nothing reached the executor')
  })

  test("a Mac app's session declares the mac2 runner's list, takes a click, and refuses a tap, a swipe and the keyboard by name with nothing sent", macDriver, async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    assert.equal(interaction.capabilities, mac2Capabilities)
    const clicked = await interaction.dispatch({ kind: 'click', locator: button }, 2000)
    assert.equal(clicked.result.ok, true, JSON.stringify(clicked.result))
    const sentBefore = app.requests.length
    const tapped = await interaction.dispatch({ kind: 'tap', locator: button }, 2000)
    oneError(tapped.result.ok ? undefined : tapped.result.failure, 'tap', 'mac2')
    const swiped = await interaction.gesture({ kind: 'swipe', direction: 'up' }, 2000)
    oneError(swiped.result.ok ? undefined : swiped.result.failure, 'swipe', 'mac2')
    const keyboard = await interaction.waitForKeyboard(1000)
    oneError(keyboard.ok ? undefined : keyboard.failure, 'keyboard', 'mac2')
    const dismissed = await interaction.dismissKeyboard(1000)
    oneError(dismissed.result.ok ? undefined : dismissed.result.failure, 'keyboard', 'mac2')
    assert.equal(app.requests.length, sentBefore, 'nothing reached the executor')
  })
})

describe('native secure fields', { concurrency: 4 }, () => {
  const canary = 'pw-canary-4471-xj'
  const password: LocatorRecipe = { by: 'testId', value: 'password-field' }
  const withheldActual = 'withheld: the value of a secure text field (R1)'
  const withheldWords = `getByTestId('password-field') has a value Retest does not write down, since it is the value of a secure text field (R1), expected "nothing like it".`

  function assertWithheld(observation: NativeObservation, given: string | null): void {
    assert.deepEqual([observation.value, observation.valueWithheld], [given, 'secure'], 'the look keeps the value for judging and marks it')
    const record = observedRecord(observation)
    assert.deepEqual([record.value, record.valueWithheld], [null, 'secure'])
    const failing = nativeCheck({ matcher: 'toHaveValue', value: 'nothing like it' })
    assert.equal(failing.passes(observation), false)
    assert.equal(failing.actual(observation), withheldActual)
    assert.equal(JSON.stringify(record).includes(canary), false)
    if (given === null) return
    assert.equal(failing.mismatch(observation, "getByTestId('password-field')"), withheldWords)
    assert.equal(nativeCheck({ matcher: 'toHaveValue', value: given }).passes(observation), true, 'judged on the value as it is')
  }

  function screenWith(base: () => FakeElement[], field: Partial<FakeElement>): () => FakeElement[] {
    return () =>
      base().map((element) => {
        if (element.type !== 'SecureTextField') return element
        const { text: _typed, ...rest } = element
        return { ...rest, ...field }
      })
  }

  async function observedOn(t: TestContext, platform: NativeKind, screen: () => FakeElement[]): Promise<NativeObservation> {
    const { interaction } = await openFake(t, { platform, screen })
    const looked = await interaction.observe(password, 2000)
    assert.ok(looked.ok, looked.ok ? '' : looked.failure.message)
    return looked.look.observation
  }

  test("WebDriverAgent (iOS): a secure field's value is withheld, given as bullets, as plain text, empty or not at all", async (t) => {
    for (const [field, given] of [
      [{ text: 'hunter2' }, '\u2022'.repeat(7)],
      [{ value: canary }, canary],
      [{ value: '' }, ''],
      [{ value: canary, omit: ['value'] }, null],
    ] as const) {
      assertWithheld(await observedOn(t, 'ios-simulator', screenWith(phoneSignIn, field)), given)
    }
  })

  test("the macOS runner: a secure field's value is withheld, as nothing, as plain text and as AppKit's masking characters", macDriver, async (t) => {
    for (const [field, given] of [
      [{ text: 'hunter2' }, ''],
      [{ value: canary }, canary],
      [{ value: '\uf79a'.repeat(7) }, '\uf79a'.repeat(7)],
    ] as const) {
      assertWithheld(await observedOn(t, 'macos', screenWith(deskSignIn, field)), given)
    }
  })

  const iosSnapshot: readonly SnapshotNode[] = [
    { index: 0, type: 'Other', label: 'TaskPhone', rect: { x: 0, y: 0, width: 402, height: 874 }, enabled: true, ref: 'e1' },
    { index: 1, parentIndex: 0, type: 'SecureTextField', value: '••••', placeholder: 'Password', identifier: 'password-field', rect: { x: 32, y: 365, width: 338, height: 23 }, enabled: true, password: true, ref: 'e2' },
  ]

  const androidSnapshot: readonly SnapshotNode[] = [
    { index: 0, type: 'android.widget.FrameLayout', rect: { x: 0, y: 0, width: 1080, height: 2400 }, visibleToUser: true, ref: 'e1' },
    { index: 1, parentIndex: 0, type: 'android.widget.EditText', value: canary, password: true, identifier: 'password-field', rect: { x: 40, y: 340, width: 1000, height: 120 }, enabled: true, visibleToUser: true, ref: 'e2' },
  ]

  test("agent-device: a secure field's value is withheld on iOS, given as bullets, and on Android, given as plain text", () => {
    const keep = (text: string): string => text
    for (const [nodes, platform, given] of [
      [iosSnapshot, 'ios-simulator', '••••'],
      [androidSnapshot, 'android', canary],
    ] as const) {
      const observed = observeTree(buildTree({ nodes, truncated: false }, platform, keep).tree, password)
      assert.ok(observed.ok, observed.ok ? '' : observed.failure.message)
      assertWithheld(observed.observation, given)
    }
  })

  test("agent-device on Android, through the runner: a secure field's plain text reaches no event and not the test's process, and its checks are judged on it", async (t) => {
    const port: AgentDevicePort = {
      call: (method) => {
        if (method === 'capture.snapshot') return Promise.resolve({ status: 'answered', value: { nodes: androidSnapshot, appBundleId: 'dev.retest.bench.tasks', refsGeneration: 1 }, durationMs: 1 })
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
      redact: (text) => text,
      install: () => Promise.resolve({ result: { ok: true }, input: 'sent' }),
      processes: () => Promise.resolve({ ok: false, problem: 'not read' }),
      screen: () => Promise.resolve({ ok: false, failure: { class: 'not_actionable', message: 'no screen' } }),
    })
    t.after(() => interaction.dispose(5000))
    assert.ok((await interaction.launch(5000)).result.ok)
    const process = new ScriptedProcess()
    const events: EventBody[] = []
    const budgets = { collection: 2000, setup: 2000, action: 2000, assertion: 2000, navigation: 2000, cleanup: 2000, test: 5000 }
    const running = new RunningTest({ process, pages: new Map([['tasks', new NativePageAdapter(interaction)]]), testId: 'test', attemptId: 'attempt', timeouts: budgets, emit: (body) => events.push(body) })
    const report = running.run()
    process.deliver({ type: 'command', ...process.scope, id: 1, app: 'tasks', command: { kind: 'observe', locator: password }, timeoutMs: 2000 })
    const look = await process.answer(1)
    assert.ok(look.ok && look.kind === 'observe')
    assert.deepEqual([look.observation.value, look.observation.valueWithheld], [null, 'secure'], "the test's process gets no value")
    const base = { testId: 'test', attemptId: 'attempt', session: 'tasks', observationId: look.observationId, sessionId: look.sessionId, locator: password, attempts: 1, expected: null, actual: null, durationMs: 1 }
    const failing = { matcher: 'toHaveValue', value: 'nothing like it' } as const
    process.deliver({ type: 'event', event: { type: 'assertion.failed', ...base, matcher: failing.matcher, check: failing, failure: { class: 'check_failed', message: 'The process says it failed.' } } })
    const matching = { matcher: 'toHaveValue', pattern: { pattern: '^pw-', flags: '' } } as const
    process.deliver({ type: 'event', event: { type: 'assertion.passed', ...base, matcher: matching.matcher, check: matching } })
    process.deliver({ type: 'test-finished', testId: 'test', attemptId: 'attempt', status: 'failed', failure: { class: 'check_failed', message: 'The process says it failed.' }, assertionCount: 2, durationMs: 0 })
    await report
    running.close()
    const observation = events.find((body) => body.type === 'observation')
    assert.ok(observation?.type === 'observation')
    assert.deepEqual([observation.observed.value, observation.observed.valueWithheld], [null, 'secure'])
    const failed = events.find((body) => body.type === 'assertion.failed')
    assert.equal(failed?.type === 'assertion.failed' ? failed.actual?.text : undefined, withheldActual)
    const passed = events.find((body) => body.type === 'assertion.passed')
    assert.equal(passed?.type === 'assertion.passed' ? passed.actual?.text : undefined, withheldActual, 'the pass was judged on the plain text, and records none of it')
    assert.equal(JSON.stringify(events).includes(canary), false, 'no event holds the plain text')
  })

  function shownAsText(app: { elements: FakeElement[] }, field: Partial<FakeElement>): void {
    app.elements = app.elements.map((element) => (element.type === 'SecureTextField' ? { ...element, type: 'TextField', ...field } : element))
  }

  async function looked(interaction: NativeInteractionSession, locator: LocatorRecipe): Promise<NativeObservation> {
    const look = await interaction.observe(locator, 2000)
    assert.ok(look.ok, look.ok ? '' : look.failure.message)
    return look.look.observation
  }

  test('WebDriverAgent (iOS): a secure field the app turns into a text field keeps its value withheld, by its identifier', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: screenWith(phoneSignIn, { value: canary }) })
    assertWithheld(await looked(interaction, password), canary)
    shownAsText(app, {})
    const shown = await looked(interaction, password)
    assertWithheld(shown, canary)
    const account = await looked(interaction, { by: 'testId', value: 'account-field' })
    assert.equal(account.valueWithheld, undefined)
  })

  test('WebDriverAgent (iOS): a text field no look saw as a secure field is written down', async (t) => {
    const { interaction } = await openFake(t, { platform: 'ios-simulator', screen: screenWith(phoneSignIn, { type: 'TextField', value: canary }) })
    const shown = await looked(interaction, password)
    assert.deepEqual([shown.value, shown.valueWithheld], [canary, undefined], 'only a field seen as secure is remembered')
  })

  test('the macOS runner: a new text field the app puts in the place of a secure field keeps its value withheld', macDriver, async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: screenWith(deskSignIn, { value: canary }) })
    assertWithheld(await looked(interaction, password), canary)
    shownAsText(app, { identifier: 'password-shown' })
    const shown = await looked(interaction, { by: 'testId', value: 'password-shown' })
    assert.deepEqual([shown.value, shown.valueWithheld], [canary, 'secure'])
    assert.deepEqual([observedRecord(shown).value, observedRecord(shown).valueWithheld], [null, 'secure'])
  })

  test('agent-device: a secure field the app turns into a text field keeps its value withheld, on Android and on iOS', () => {
    const keep = (text: string): string => text
    for (const [nodes, platform] of [
      [androidSnapshot, 'android'],
      [iosSnapshot, 'ios-simulator'],
    ] as const) {
      const memory = new SecureFieldMemory()
      const secure = buildTree({ nodes, truncated: false }, platform, keep).tree
      memory.note(secure)
      const toggled: SnapshotNode[] = nodes.map((node) => (node.password !== true ? node : platform === 'android' ? { ...node, password: false } : { ...node, password: false, type: 'TextField', value: canary }))
      const shownTree = buildTree({ nodes: toggled, truncated: false }, platform, keep).tree
      const remembered = observeTree(shownTree, password, memory)
      assert.ok(remembered.ok, remembered.ok ? '' : remembered.failure.message)
      assertWithheld(remembered.observation, canary)
      const forgotten = observeTree(shownTree, password, new SecureFieldMemory())
      assert.ok(forgotten.ok)
      assert.equal(forgotten.observation.valueWithheld, undefined, `${platform}: a memory that saw no secure field marks nothing`)
    }
  })
})

const retrySourceRoute = 'GET /session/:session/source'
const retryLocator = { by: 'testId', value: 'service-status' } as const
const retryField = { by: 'testId', value: 'account-field' } as const
const retryKeysRoute = 'POST /session/:session/wda/keys'
const retryClickRoute = 'POST /session/:session/element/:element/click'

describe('native source retry', { concurrency: 4 }, () => {
  for (const platform of ['ios-simulator', 'macos'] as const) {
    test(`a ${platform} runner observation looks again at a transient scope refusal within its budget`, async (t) => {
      const { app, interaction } = await openFake(t, { platform, screen: platform === 'macos' ? deskSignIn : phoneSignIn })
      if (platform === 'ios-simulator') app.foreignReads = 2
      else {
        app.windowHidden = true
        app.once(retrySourceRoute, () => app.once(retrySourceRoute, () => { app.windowHidden = false }))
      }
      const read = await new NativePageAdapter(interaction).execute({ kind: 'observe', locator: retryLocator }, 1000)
      assert.equal(read.ok, true, read.ok ? '' : read.failure.message)
      assert.ok(app.on(retrySourceRoute).length >= 2)
      assert.equal(app.requests.some(request => request.route.startsWith('POST')), false, 'only observations may repeat')
    })

    for (const phase of ['before input', 'after typing'] as const) {
      test(`a ${platform} account fill waits for its owned tree ${phase} and sends each input once`, macDriver, async (t) => {
        const { app, interaction } = await openFake(t, { platform, screen: platform === 'macos' ? deskSignIn : phoneSignIn })
        app.find('account-field').text = 'old'
        const refuse = (): void => {
          if (platform === 'ios-simulator') app.foreignReads = 2
          else {
            app.windowHidden = true
            app.once(retrySourceRoute, () => app.once(retrySourceRoute, () => { app.windowHidden = false }))
          }
        }
        if (phase === 'before input') refuse()
        else app.once(retryKeysRoute, () => app.once(retryKeysRoute, refuse))
        const filled = await interaction.dispatch({ kind: 'fill', locator: retryField, value: 'ada' }, 3000)
        assert.deepEqual(filled, { result: { ok: true, kind: 'fill' }, input: 'sent' })
        assert.equal(app.find('account-field').text, 'ada')
        assert.equal(app.on(retryClickRoute).length, 1, 'focus is sent once')
        assert.equal(app.on(retryKeysRoute).length, 2, 'one clear and one typing, including while read-back waits')
        assert.equal(interaction.inputs.at(-1)?.readBack, 'matched')
      })
    }
  }

  test('an account fill with no owned window keeps the scope refusal at its budget with no input sent', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    app.windowHidden = true
    const started = performance.now()
    const filled = await interaction.dispatch({ kind: 'fill', locator: retryField, value: 'ada' }, 120)
    assert.equal(filled.input, 'not_sent')
    assert.equal(filled.result.ok, false)
    assert.match(filled.result.ok ? '' : filled.result.failure.message, /The app has no window in its tree\./)
    assert.ok(performance.now() - started >= 120)
    assert.ok(app.on(retrySourceRoute).length >= 2)
    assert.equal(app.on(retryClickRoute).length, 0)
    assert.equal(app.on(retryKeysRoute).length, 0)
  })

  test('cancelling a transient scope wait stops observations and preserves not-sent input', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    app.foreignReads = 1000
    const controller = new AbortController()
    app.once(retrySourceRoute, () => controller.abort({ class: 'interrupted', message: 'Stopped by the test.' }))
    const read = await interaction.observe(retryLocator, 1000, controller.signal)
    assert.equal(read.ok, false)
    assert.equal(read.ok ? undefined : read.failure.class, 'interrupted')
    assert.equal(app.on(retrySourceRoute).length, 1)
    assert.equal(app.requests.some(request => request.route.startsWith('POST')), false)
  })

  test('a malformed tree is refused once, without turning arbitrary read failures into scope retries', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    app.behaviours.set(retrySourceRoute, { answer: '<XCUIElementTypeWindow/>' })
    const read = await interaction.observe(retryLocator, 1000)
    assert.equal(read.ok, false)
    assert.match(read.ok ? '' : read.failure.message, /The tree has no application element\./)
    assert.equal(app.on(retrySourceRoute).length, 1)
  })
})

describe('native source retry clock edge cases', () => {
  test('a permanent another-app tree keeps its refusal at the budget and sends no input', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    app.foreignReads = 1000
    const clock = earlyClock(t)
    const started = performance.now()
    const read = await clock.run(new NativePageAdapter(interaction).execute({ kind: 'observe', locator: retryLocator }, 120))
    assert.equal(read.ok, false)
    assert.match(read.ok ? '' : read.failure.message, /The tree is of another app, not dev\.retest\.fixtures\.taskphone\./)
    assert.ok(performance.now() - started >= 120, 'the refusal must allow the whole read budget')
    const reads = app.on(retrySourceRoute).length
    assert.ok(reads >= 2)
    assert.equal(app.requests.some(request => request.route.startsWith('POST')), false)
    clock.restore()
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(app.on(retrySourceRoute).length, reads, 'nothing keeps reading after the refusal')
  })

  test("a source refusal after a rounded command allocation holds the observation's original deadline", async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    const clock = earlyClock(t)
    let checks = 0
    t.mock.getter(interaction.session, 'cancelled', () => {
      if (++checks === 2) clock.spend(0.25)
      return false
    })
    const failure = { class: 'not_actionable', message: 'Reading the app tree: The tree is of another app, not dev.retest.fixtures.taskphone.' } as const
    let allocation = 0
    t.mock.method(interaction.session, 'readSource', async (timeoutMs: number, signal?: AbortSignal, deadline?: Deadline) => {
      allocation = timeoutMs
      await waitUntilDeadline(deadline ?? new Deadline(timeoutMs), signal)
      return { ok: false, failure } as const
    })
    const read = await clock.run(new NativePageAdapter(interaction).execute({ kind: 'observe', locator: retryLocator }, 120))
    assert.ok(allocation > 0 && allocation < 120, 'the source command uses only its remaining whole milliseconds')
    assert.deepEqual(read, { ok: false, failure: { ...failure, details: { check: 'tree' } } })
    assert.ok(clock.now() >= 120, `the observation returned at ${clock.now()} ms`)
    assert.ok(clock.now() < 122, 'the source refusal does not reset the original budget')
    assert.equal(app.requests.some(request => request.route.startsWith('POST')), false)
  })
})
