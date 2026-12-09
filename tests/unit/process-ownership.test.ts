import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { ExecutorBuild } from '../../src/native/executors.ts'
import type { MetadataProcessRequest } from '../../src/shared/metadata-process.ts'
import type { OwnedProcessIdentity, ProcessOwnershipSystem } from '../../src/shared/process-ownership.ts'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readdirSync } from 'node:fs'
import fs from 'node:fs/promises'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Worker } from 'node:worker_threads'
import { freePort, startExecutor } from '../../src/native/executor-process.ts'
import { OwnedProcess } from '../../src/native/processes.ts'
import { ExecutorClient } from '../../src/native/webdriver-client.ts'
import { Deadline } from '../../src/protocol/deadline.ts'
import { metadataOutputLimit, processTableOutputLimit, readMetadataProcess, readMetadataProcessAsync, useMetadataWorkerModule } from '../../src/shared/metadata-process.ts'
import { OwnedProcessGroup, sameProcessIdentity } from '../../src/shared/process-ownership.ts'
import { jobSystem, Supervisor } from '../../src/shared/process-supervisor.ts'
import { unixOnly, windowsOnly } from '../support/platform-skip.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { earlyClock } from './early-waits-clock.ts'
import { alive } from './native-fake-executor.ts'
import { fakeTools, startedProcesses } from './native-fake-tools.ts'
import { standInProcess, standInSupervisor } from './process-supervisor-world.ts'

// Runs first while no earlier process-table reading has grown a pooled SharedArrayBuffer.
describe('metadata output memory', () => {
  const environment = { PATH: '/usr/bin:/bin' }

  test('process-table readings in flight together claim memory for what they print, not their whole bound each', async (t) => {
    const restore = useMetadataWorkerModule(new URL('./metadata-gated-worker.ts', import.meta.url))
    t.after(restore)
    let worker: Worker | undefined
    const claimed: number[] = []
    const post = Worker.prototype.postMessage
    t.mock.method(Worker.prototype, 'postMessage', function (this: Worker, request: MetadataProcessRequest): void {
      worker = this
      claimed.push(request.output.byteLength)
      post.call(this, request)
    })
    const texts = Array.from({ length: 12 }, (_, index) => `reading ${index}`)
    const readings = texts.map((text) => readMetadataProcessAsync({ command: '/bin/echo', args: [text], environment, outputLimit: processTableOutputLimit }))
    assert.ok(worker !== undefined)
    post.call(worker, { release: true })
    assert.deepEqual(await Promise.all(readings), texts.map((text) => `${text}\n`))
    const total = claimed.reduce((sum, bytes) => sum + bytes, 0)
    assert.equal(claimed.length, 12)
    assert.ok(total <= metadataOutputLimit, `twelve readings of a few bytes each claimed ${total} bytes together`)
  })
})

describe('metadata process readings', () => {
  const metadataModule = new URL('../../src/shared/metadata-process.ts', import.meta.url).href
  const environment = { PATH: '/usr/bin:/bin' }

  function echo(text: string): { readonly command: string; readonly args: readonly string[] } {
    return process.platform === 'win32' ? { command: process.execPath, args: ['-e', 'process.stdout.write(`${process.argv[1]}\\n`)', text] } : { command: '/bin/echo', args: [text] }
  }
  const sleepOneSecond = process.platform === 'win32' ? { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 1000)'] } : { command: '/bin/sleep', args: ['1'] }

  function answered(): string {
    return readMetadataProcess({ ...echo('answered'), environment })
  }

  const largeTable = { command: process.execPath, args: ['-e', "let text = ''; for (let pid = 100; pid < 5100; pid += 1) text += `${String(pid).padStart(5)}     1 ${String(pid).padStart(5)} S    Mon Oct  5 09:00:00 2026     /fake/process-${pid} ${'x'.repeat(1200)}\\n`; process.stdout.write(text)"], environment }

  test('a whole process table larger than a short reading may print is read whole under the table bound, without and with holding the thread', async () => {
    for (const text of [readMetadataProcess({ ...largeTable, outputLimit: processTableOutputLimit }), await readMetadataProcessAsync({ ...largeTable, outputLimit: processTableOutputLimit })]) {
      assert.ok(text.length > metadataOutputLimit, `the table is ${text.length} bytes`)
      const lines = text.trimEnd().split('\n')
      assert.equal(lines.length, 5000)
      assert.match(lines.at(-1) ?? '', /^ 5099     1  5099 S    Mon Oct {2}5 09:00:00 2026 {5}\/fake\/process-5099 x{1200}$/, 'the last process is read whole')
    }
  })

  test('completed metadata readings reuse their output buffer instead of allocating a process-table buffer on every look', async (t) => {
    const buffers = new Map<number, Set<SharedArrayBuffer>>()
    const post = Worker.prototype.postMessage
    t.mock.method(Worker.prototype, 'postMessage', function (this: Worker, request: MetadataProcessRequest): void {
      const seen = buffers.get(request.output.maxByteLength) ?? new Set<SharedArrayBuffer>()
      seen.add(request.output)
      buffers.set(request.output.maxByteLength, seen)
      post.call(this, request)
    })
    for (let reading = 0; reading < 6; reading += 1) {
      for (const outputLimit of [metadataOutputLimit, processTableOutputLimit]) {
        const query = { ...echo(String(reading)), environment, outputLimit }
        assert.equal(readMetadataProcess(query), `${reading}\n`)
        assert.equal(await readMetadataProcessAsync(query), `${reading}\n`)
      }
    }
    assert.deepEqual([...buffers].map(([limit, seen]) => [limit, seen.size]), [[metadataOutputLimit, 1], [processTableOutputLimit, 1]])
  })

  test('concurrent metadata readings hold separate output buffers until each completion is consumed', async (t) => {
    const restore = useMetadataWorkerModule(new URL('./metadata-gated-worker.ts', import.meta.url))
    t.after(restore)
    let worker: Worker | undefined
    const buffers: SharedArrayBuffer[] = []
    const post = Worker.prototype.postMessage
    t.mock.method(Worker.prototype, 'postMessage', function (this: Worker, request: MetadataProcessRequest): void {
      worker = this
      buffers.push(request.output)
      post.call(this, request)
    })
    const readings = ['first', 'second', 'third'].map((text) => readMetadataProcessAsync({ ...echo(text), environment, outputLimit: processTableOutputLimit }))
    assert.equal(new Set(buffers).size, 3, 'a query in flight never shares its output with another')
    assert.ok(worker !== undefined)
    post.call(worker, { release: true })
    assert.deepEqual(await Promise.all(readings), ['first\n', 'second\n', 'third\n'])
    assert.equal(readMetadataProcess({ ...echo('later'), environment, outputLimit: processTableOutputLimit }), 'later\n')
    const reused = buffers[3]
    assert.ok(reused !== undefined && buffers.slice(0, 3).includes(reused), 'a completed buffer can serve the next reading')
  })

  test('an abandoned metadata query never returns its output buffer for another reading', async (t) => {
    const restore = useMetadataWorkerModule(new URL('./metadata-gated-worker.ts', import.meta.url))
    t.after(restore)
    const buffers: SharedArrayBuffer[] = []
    const post = Worker.prototype.postMessage
    t.mock.method(Worker.prototype, 'postMessage', function (this: Worker, request: MetadataProcessRequest): void {
      buffers.push(request.output)
      post.call(this, request)
    })
    const stop = new AbortController()
    const waiting = readMetadataProcessAsync({ ...echo('abandoned'), environment, outputLimit: processTableOutputLimit, deadline: new Deadline(1000, { signal: stop.signal }) })
    stop.abort()
    await assert.rejects(waiting, /caller deadline.*cancelled/)
    restore()
    assert.equal(readMetadataProcess({ ...echo('fresh'), environment, outputLimit: processTableOutputLimit }), 'fresh\n')
    assert.equal(buffers.length, 2)
    assert.notEqual(buffers[0], buffers[1], 'a worker whose completion was never confirmed cannot lend its buffer')
  })

  test('a short reading keeps its 4 MiB bound, a bound past the table bound is refused, and a table past its bound fails rather than being cut', () => {
    assert.throws(() => readMetadataProcess(largeTable), /^Error: The metadata process exceeded its output limit\.$/)
    assert.throws(() => readMetadataProcess({ ...largeTable, outputLimit: processTableOutputLimit + 1 }), RangeError)
    assert.throws(() => readMetadataProcess({ ...largeTable, outputLimit: metadataOutputLimit - 1 }), RangeError)
    const tooLarge = { ...largeTable, args: ['-e', `process.stdout.write(Buffer.alloc(${processTableOutputLimit + 1}, 'x'))`], outputLimit: processTableOutputLimit }
    assert.throws(() => readMetadataProcess(tooLarge), /^Error: The metadata process exceeded its output limit\.$/)
    assert.equal(answered(), 'answered\n', 'a refused reading leaves later readings answered')
  })

  test('a worker that stalls on one query fails that query alone, and the next query starts a fresh worker that answers', () => {
    assert.equal(answered(), 'answered\n', 'the usual worker answers before the stall')
    const restore = useMetadataWorkerModule(new URL('./metadata-stalled-worker.ts', import.meta.url))
    try {
      assert.throws(() => readMetadataProcess({ ...echo('never'), environment, timeoutMs: 100 }), /The metadata worker did not answer the query/)
    } finally {
      restore()
    }
    assert.equal(answered(), 'answered\n', 'one stalled worker does not refuse every later reading')
    assert.equal(answered(), 'answered\n')
  })

  test('a worker that ends before it answers fails a query that holds the thread at its bound, and is replaced a few times at most for one that does not', async (t) => {
    const restore = useMetadataWorkerModule(new URL('./metadata-exiting-worker.ts', import.meta.url))
    t.after(restore)
    let posted = 0
    const post = Worker.prototype.postMessage
    t.mock.method(Worker.prototype, 'postMessage', function (this: Worker, request: MetadataProcessRequest): void {
      posted += 1
      post.call(this, request)
    })
    assert.throws(() => readMetadataProcess({ ...echo('never'), environment, timeoutMs: 200 }), /The metadata worker (did not answer|ended before it answered) the query\./)
    posted = 0
    const started = performance.now()
    await assert.rejects(readMetadataProcessAsync({ ...echo('never'), environment }), /The metadata worker ended before it answered the query\./)
    assert.ok(posted <= 3, `the query was posted to at most three workers, not as many as could start: ${posted}`)
    assert.ok(performance.now() - started < 3000, 'the query did not wait out its whole bound')
    restore()
    assert.equal(answered(), 'answered\n', 'the usual worker answers again')
  })

  test("a metadata process the host has no room to start fails naming the system's reason, without and with holding the thread", async (t) => {
    const restore = useMetadataWorkerModule(new URL('./metadata-unstartable-worker.ts', import.meta.url))
    t.after(restore)
    assert.throws(() => readMetadataProcess({ ...echo('never'), environment }), /^Error: The metadata process could not start \(ENOMEM\)\.$/)
    await assert.rejects(readMetadataProcessAsync({ ...echo('never'), environment }), /^Error: The metadata process could not start \(ENOMEM\)\.$/)
    restore()
    assert.equal(answered(), 'answered\n', 'a host with room again is read again')
  })

  test('a program that is not installed is named, and ps with the package that has it', () => {
    assert.throws(() => readMetadataProcess({ command: '/nowhere/ps', args: [], environment }), /^Error: \/nowhere\/ps is not installed\. On Debian and Ubuntu, install the procps package\.$/)
    assert.throws(() => readMetadataProcess({ command: '/nowhere/lsof', args: [], environment }), /^Error: \/nowhere\/lsof is not installed\.$/)
  })

  test('a caller deadline bounds a stalled synchronous worker including its startup allowance', () => {
    const restore = useMetadataWorkerModule(new URL('./metadata-stalled-worker.ts', import.meta.url))
    const started = performance.now()
    try {
      assert.throws(() => readMetadataProcess({ ...echo('never'), environment, timeoutMs: 100, deadline: new Deadline(100) }), /did not answer|not confirmed/)
      assert.ok(performance.now() - started < 600, 'the caller does not also spend the worker startup allowance')
    } finally {
      restore()
    }
    assert.equal(answered(), 'answered\n', 'the failed query does not disable later readings')
  })

  test('a caller deadline bounds a stalled asynchronous worker while the event loop can run', async () => {
    const restore = useMetadataWorkerModule(new URL('./metadata-stalled-worker.ts', import.meta.url))
    const started = performance.now()
    let ticks = 0
    const timer = setInterval(() => { ticks += 1 }, 5)
    try {
      await assert.rejects(readMetadataProcessAsync({ ...echo('never'), environment, timeoutMs: 100, deadline: new Deadline(100) }), /did not answer|not confirmed/)
      assert.ok(performance.now() - started < 600, 'the caller does not also spend the worker startup allowance')
      assert.ok(ticks > 0, 'waiting for metadata leaves the event loop free')
    } finally {
      clearInterval(timer)
      restore()
    }
    assert.equal(answered(), 'answered\n')
  })

  test('an ended caller deadline refuses a metadata query before it can start', async () => {
    const options = { ...echo('must not run'), environment, deadline: new Deadline(0) }
    assert.throws(() => readMetadataProcess(options), /not started.*caller deadline/)
    await assert.rejects(readMetadataProcessAsync(options), /not started.*caller deadline/)
    assert.equal(answered(), 'answered\n')
  })

  test('cancelling a caller wakes an asynchronous metadata wait and leaves later readings available', async () => {
    const restore = useMetadataWorkerModule(new URL('./metadata-stalled-worker.ts', import.meta.url))
    const controller = new AbortController()
    const started = performance.now()
    try {
      const pending = readMetadataProcessAsync({ ...echo('never'), environment, timeoutMs: 1000, deadline: new Deadline(2000, { signal: controller.signal }) })
      const timer = setTimeout(() => controller.abort(), 20)
      try {
        await assert.rejects(pending, /caller deadline.*cancelled/)
        assert.ok(performance.now() - started < 600, 'cancellation wakes the wait without spending its remaining budget')
      } finally {
        clearTimeout(timer)
      }
    } finally {
      restore()
    }
    assert.equal(answered(), 'answered\n')
  })

  test('a metadata process stuck past its deadline fails its own query, and later queries are still read', async () => {
    assert.throws(() => readMetadataProcess({ ...sleepOneSecond, environment, timeoutMs: 50 }), /The metadata process did not answer before its deadline/)
    assert.equal(answered(), 'answered\n', 'the stuck child is not yet ended, and a new reading is still taken')
    await delay(1500)
  })

  test('a reading waited for without holding the thread runs past its own bound to its caller deadline; one that holds the thread or has no deadline keeps its bound', async () => {
    const late = process.platform === 'win32' ? { command: process.execPath, args: ['-e', 'setTimeout(() => console.log("late"), 200)'] } : { command: '/bin/sh', args: ['-c', 'sleep 0.2; echo late'] }
    assert.equal(await readMetadataProcessAsync({ ...late, environment, timeoutMs: 50, deadline: new Deadline(5000) }), 'late\n')
    assert.throws(() => readMetadataProcess({ ...late, environment, timeoutMs: 50, deadline: new Deadline(5000) }), /The metadata process did not answer before its deadline/)
    await assert.rejects(readMetadataProcessAsync({ ...late, environment, timeoutMs: 50 }), /The metadata process did not answer before its deadline/)
    await delay(400)
  })

  test('stuck metadata processes cannot pile up: past a few, queries are refused naming them until they end', { skip: unixOnly('on Windows a stuck metadata process is ended when its query is given up on; the case below') }, async () => {
    for (let stuck = 0; stuck < 4; stuck += 1) {
      assert.throws(() => readMetadataProcess({ ...sleepOneSecond, environment, timeoutMs: 50 }), /did not answer before its deadline/)
    }
    assert.throws(answered, /4 earlier metadata processes that did not answer have not been confirmed ended/)
    await delay(1500)
    assert.equal(answered(), 'answered\n', 'once they end on their own, readings are taken again')
  })

  test('on Windows a stuck metadata process is ended when its query is given up on, so none piles up', { skip: windowsOnly('a stuck metadata process is left to end by itself on macOS and Linux; the case above') }, () => {
    for (let stuck = 0; stuck < 4; stuck += 1) {
      assert.throws(() => readMetadataProcess({ ...sleepOneSecond, environment, timeoutMs: 50 }), /did not answer before its deadline/)
    }
    assert.equal(answered(), 'answered\n', 'the stuck ones were ended, so the next reading is taken at once')
  })

  test('a host started from text with --input-type reads metadata through its worker', async () => {
    const script = `
      const { readMetadataProcess } = await import(${JSON.stringify(metadataModule)})
      process.stdout.write(readMetadataProcess({ ...${JSON.stringify(echo('answered'))}, environment: { PATH: '/usr/bin:/bin' } }))
    `
    const child = spawn(process.execPath, ['--conditions=retest-source', '--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    const [code] = await once(child, 'exit')
    assert.equal(code, 0, stderr)
    assert.equal(stdout, 'answered\n')
  })

  test('a host with only an asynchronous metadata query stays alive until its answer or caller failure', async () => {
    for (const stalled of [false, true]) {
      const worker = new URL('./metadata-stalled-worker.ts', import.meta.url).href
      const script = `
        const { readMetadataProcessAsync, useMetadataWorkerModule } = await import(${JSON.stringify(metadataModule)})
        const { Deadline } = await import(${JSON.stringify(new URL('../../src/protocol/deadline.ts', import.meta.url).href)})
        ${stalled ? `useMetadataWorkerModule(new URL(${JSON.stringify(worker)}))` : ''}
        try {
          process.stdout.write(await readMetadataProcessAsync({ ...${JSON.stringify(echo('answered'))}, environment: { PATH: '/usr/bin:/bin' }${stalled ? ', deadline: new Deadline(200)' : ''} }))
        } catch (error) {
          process.stderr.write(String(error))
          process.exitCode = 2
        }
      `
      const child = spawn(process.execPath, ['--conditions=retest-source', '--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
      const [code] = await once(child, 'close')
      assert.equal(code, stalled ? 2 : 0, stderr)
      if (stalled) {
        assert.equal(stdout, '')
        assert.match(stderr, /did not answer|not confirmed/)
      } else {
        assert.equal(stderr, '')
        assert.equal(stdout, 'answered\n')
      }
    }
  })
})

describe('process ownership', () => {
  const psHost = unixOnly('the host here is ps, which Windows does not have; process-supervisor.test.ts reads real launches from their jobs')

  class RecordedHost implements ProcessOwnershipSystem {
    processes: OwnedProcessIdentity[]
    failure: string | undefined
    readonly signals: { pid: number; signal: NodeJS.Signals }[] = []

    constructor(processes: OwnedProcessIdentity[]) {
      this.processes = processes
    }

    read(): OwnedProcessIdentity[] {
      if (this.failure !== undefined) throw new Error(this.failure)
      return this.processes.map((entry) => ({ ...entry }))
    }

    signal(pid: number, signal: NodeJS.Signals | 0): void {
      if (!this.processes.some((entry) => entry.pid === pid)) throw Object.assign(new Error('The process is gone.'), { code: 'ESRCH' })
      if (signal === 0) return
      assert.ok(pid > 0, 'cleanup must signal a verified pid, never a numeric group')
      this.signals.push({ pid, signal })
      if (signal === 'SIGKILL') this.processes = this.processes.filter((entry) => entry.pid !== pid)
    }

    replace(pid: number, change: Partial<OwnedProcessIdentity>): void {
      this.processes = this.processes.map((entry) => entry.pid === pid ? { ...entry, ...change } : entry)
    }
  }

  const retest = 28246
  const started = 'Mon Oct  5 03:01:49 2026'
  const app = '/cache/chrome-mac-arm64/Google Chrome for Testing.app/Contents'
  const helperPath = `${app}/Frameworks/Google Chrome for Testing Framework.framework/Versions/153.0.8010.12/Helpers/Google Chrome for Testing Helper.app/Contents/MacOS/Google Chrome for Testing Helper`
  const exiting = '(Google Chrome fo)'
  const root: OwnedProcessIdentity = {
    pid: 28948, parentPid: retest, groupId: 28948, state: 'Rs', startedAt: started,
    command: `${app}/MacOS/Google Chrome for Testing --remote-debugging-pipe --user-data-dir=/tmp/retest-profile --headless --no-first-run --no-default-browser-check --disable-background-networking --use-mock-keychain about:blank`,
  }
  const network: OwnedProcessIdentity = { pid: 28955, parentPid: 28948, groupId: 28948, state: 'R', startedAt: started, command: `${helperPath} --type=utility --utility-sub-type=network.mojom.NetworkService --lang=en-US` }
  const gpu: OwnedProcessIdentity = { pid: 28956, parentPid: 28948, groupId: 28948, state: 'S', startedAt: started, command: `${helperPath} --type=gpu-process --headless --use-angle=swiftshader-webgl` }

  function launched(...processes: OwnedProcessIdentity[]): { host: RecordedHost; group: OwnedProcessGroup } {
    const host = new RecordedHost([root, ...processes])
    const group = new OwnedProcessGroup(root.pid, retest, host)
    assert.deepEqual(group.capture(), [])
    return { host, group }
  }

  describe('a process is recognised by fields that cannot change while it lives', () => {
    test('a recorded helper whose arguments ps can no longer read while it exits is the same process, and is ended', () => {
      for (const state of ['R', 'S', 'U', '?E']) {
        const { host, group } = launched(network, gpu)
        host.replace(network.pid, { command: exiting, state })
        host.replace(gpu.pid, { command: exiting, state })
        assert.deepEqual(group.signalReport('SIGKILL'), { problems: [], identityRefusals: [] }, `host state ${state}`)
        assert.deepEqual(host.signals.map((entry) => entry.pid), [gpu.pid, network.pid, root.pid])
        assert.equal(group.remains(), false)
      }
    })

    test('a verified identity read while the process exits keeps the command line Retest recorded', () => {
      const { host, group } = launched(network)
      host.replace(network.pid, { command: exiting, state: '?E' })
      assert.deepEqual(group.verifiedIdentity(network.pid), { ...network, state: '?E' })
      const handedOff = group.groupFor(network.pid)
      assert.ok(handedOff !== undefined, 'an exiting recorded helper can still be handed off')
      host.replace(network.pid, { command: '/usr/bin/another-tool' })
      assert.match(handedOff.signal('SIGKILL').join(' '), /Recorded process 28955 has a different identity/, 'the handed-off record kept the readable command')
      assert.deepEqual(host.signals, [])
    })

    test('an exiting launch root still owns the helpers it started while it began to exit', () => {
      const { host, group } = launched()
      host.replace(root.pid, { command: exiting, state: '?Es' })
      host.processes.push({ ...network, command: exiting, state: 'S' }, { ...gpu, command: exiting, state: '?E' })
      assert.deepEqual(group.capture(), [], 'helpers whose parent is the recorded root are recorded, not left as unknown group members')
      assert.deepEqual(group.signalReport('SIGKILL'), { problems: [], identityRefusals: [] })
      assert.deepEqual(host.signals.map((entry) => entry.pid).sort(), [root.pid, network.pid, gpu.pid].sort())
      assert.equal(group.remains(), false)
    })

    test('a process recorded before ps could read its arguments keeps its first readable command, and a later change is refused', () => {
      const profiles: OwnedProcessIdentity = { pid: 28961, parentPid: root.pid, groupId: root.pid, state: 'R', startedAt: started, command: '(profiles)' }
      const { host, group } = launched(profiles)
      host.replace(profiles.pid, { command: '/usr/bin/profiles status -type enrollment', state: 'S' })
      assert.deepEqual(group.capture(), [])
      assert.equal(group.verifiedIdentity(profiles.pid)?.command, '/usr/bin/profiles status -type enrollment')
      host.replace(profiles.pid, { command: '/usr/bin/another-tool' })
      assert.equal(group.verifiedIdentity(profiles.pid), undefined)
      const report = group.signalReport('SIGKILL')
      assert.match(report.identityRefusals.join(' '), /Recorded process 28961 has a different identity \(recorded descendant; command reading changed;/)
      assert.equal(host.signals.some((entry) => entry.pid === profiles.pid), false)
    })

    test('a parent that exits, or a new process group, leaves a recorded helper the same process', () => {
      const { host, group } = launched(network, gpu)
      host.replace(root.pid, { state: 'Z', command: '<defunct>' })
      host.replace(network.pid, { parentPid: 1 })
      host.replace(gpu.pid, { parentPid: 1, groupId: gpu.pid })
      assert.deepEqual(group.signalReport('SIGKILL'), { problems: [], identityRefusals: [] })
      assert.deepEqual(host.signals.map((entry) => entry.pid), [gpu.pid, network.pid], 'the zombie root needs no signal')
    })

    test('a zombie is neither signaled nor refused, whatever ps shows for its command', () => {
      const { host, group } = launched(network)
      host.replace(network.pid, { state: 'Z', command: '<defunct>' })
      host.replace(root.pid, { state: 'Z', command: exiting })
      assert.deepEqual(group.signalReport('SIGKILL'), { problems: [], identityRefusals: [] })
      assert.deepEqual(host.signals, [])
    })
  })

  describe('a different process is still refused', () => {
    test('a pid reused by a process started at another moment is refused, whatever its command reads', () => {
      for (const command of [network.command, exiting, '/usr/bin/another-tool']) {
        const { host, group } = launched(network)
        host.replace(network.pid, { startedAt: 'Mon Oct  5 03:01:50 2026', command, parentPid: 1, groupId: network.pid })
        const report = group.signalReport('SIGKILL')
        assert.deepEqual(report.problems, [])
        assert.match(report.identityRefusals.join(' '), /Recorded process 28955 has a different identity \(recorded descendant; start reading changed/, command)
        assert.equal(host.signals.some((entry) => entry.pid === network.pid), false, command)
        assert.equal(group.verifiedIdentity(network.pid), undefined, command)
      }
    })

    test('two readable command lines with the same start are refused, since the start reading has whole seconds', () => {
      const { host, group } = launched(network)
      host.replace(network.pid, { command: '/usr/bin/another-tool --serve' })
      const report = group.signalReport('SIGKILL')
      assert.match(report.identityRefusals.join(' '), /Recorded process 28955 has a different identity \(recorded descendant; command reading changed;/)
      assert.equal(host.signals.some((entry) => entry.pid === network.pid), false)
      assert.equal(group.remains(), true, 'a process with the recorded start still holds cleanup')
    })

    test('a process table that cannot be read in time is a failed verification, never a different identity, and signals nothing', () => {
      const { host, group } = launched(network)
      host.failure = 'The metadata process did not answer before its deadline.'
      const report = group.signalReport('SIGKILL')
      assert.deepEqual(report.identityRefusals, [])
      assert.match(report.problems.join(' '), /Could not read ownership of process 28948: The metadata process did not answer before its deadline/)
      assert.equal(host.signals.length, 0)
      assert.equal(group.remains(), true, 'an unanswered reading cannot prove the browser ended')
      host.failure = undefined
      assert.deepEqual(group.signalReport('SIGKILL'), { problems: [], identityRefusals: [] })
      assert.deepEqual(host.signals.map((entry) => entry.pid), [network.pid, root.pid])
    })
  })

  class OnePidHost extends RecordedHost {
    readonly calls: string[] = []
    table: OwnedProcessIdentity[] | undefined

    override read(): OwnedProcessIdentity[] {
      this.calls.push('read table')
      return (this.table ?? super.read()).map((entry) => ({ ...entry }))
    }

    readProcess(pid: number): OwnedProcessIdentity | undefined {
      this.calls.push(`read ${pid}`)
      const found = this.processes.find((entry) => entry.pid === pid)
      return found === undefined ? undefined : { ...found }
    }

    override signal(pid: number, signal: NodeJS.Signals | 0): void {
      this.calls.push(`signal ${pid}`)
      super.signal(pid, signal)
    }
  }

  describe('each signal follows a fresh reading of that one pid', () => {
    test('100 absent historical helpers need only one individual identity reading for the live root', () => {
      const history = Array.from({ length: 100 }, (_, index): OwnedProcessIdentity => ({ ...network, pid: 30000 + index }))
      const host = new OnePidHost([root, ...history])
      const group = new OwnedProcessGroup(root.pid, retest, host)
      assert.deepEqual(group.capture(), [])
      host.processes = [root]
      host.calls.length = 0
      assert.deepEqual(group.signalReport('SIGTERM'), { problems: [], identityRefusals: [] })
      assert.deepEqual(host.signals.map((entry) => entry.pid), [root.pid])
      assert.deepEqual(host.calls, ['read table', `read ${root.pid}`, `signal ${root.pid}`])
    })

    test('a failed snapshot holds ownership and signals nothing even when individual readings would succeed', () => {
      const host = new OnePidHost([root, network])
      const group = new OwnedProcessGroup(root.pid, retest, host)
      assert.deepEqual(group.capture(), [])
      host.failure = 'snapshot failed'
      host.calls.length = 0
      const report = group.signalReport('SIGKILL')
      assert.match(report.problems.join(' '), /snapshot failed/)
      assert.deepEqual(report.identityRefusals, [])
      assert.deepEqual(host.calls, ['read table'])
      assert.equal(host.signals.length, 0)
      assert.equal(group.remains(), true)
      host.failure = undefined
      assert.deepEqual(group.signalReport('SIGKILL'), { problems: [], identityRefusals: [] })
      assert.deepEqual(host.signals.map((entry) => entry.pid), [network.pid, root.pid])
      assert.match(group.readProblems.join(' '), /snapshot failed/)
    })

    test('a helper shown gone is forgotten before that pid returns outside the launch ancestry', () => {
      const host = new OnePidHost([root, network])
      const group = new OwnedProcessGroup(root.pid, retest, host)
      assert.deepEqual(group.capture(), [])
      host.processes = [root]
      assert.deepEqual(group.capture(), [])
      host.processes.push({ ...network, parentPid: 1, groupId: network.pid, startedAt: 'another start' })
      host.calls.length = 0
      assert.deepEqual(group.signalReport('SIGTERM'), { problems: [], identityRefusals: [] })
      assert.deepEqual(host.calls, ['read table', `read ${root.pid}`, `signal ${root.pid}`])
      assert.deepEqual(host.signals.map((entry) => entry.pid), [root.pid])
    })

    test('every recorded pid is read alone right before its own signal', () => {
      const host = new OnePidHost([root, network, gpu])
      const group = new OwnedProcessGroup(root.pid, retest, host)
      assert.deepEqual(group.capture(), [])
      host.calls.length = 0
      assert.deepEqual(group.signalReport('SIGKILL'), { problems: [], identityRefusals: [] })
      assert.deepEqual(host.calls, ['read table', `read ${gpu.pid}`, `signal ${gpu.pid}`, `read ${network.pid}`, `signal ${network.pid}`, `read ${root.pid}`, `signal ${root.pid}`])
    })

    test('a pid reused after the table was read is refused on the one-pid reading, not signaled', () => {
      const host = new OnePidHost([root, network])
      const group = new OwnedProcessGroup(root.pid, retest, host)
      assert.deepEqual(group.capture(), [])
      host.table = [root, network]
      host.replace(network.pid, { startedAt: 'Mon Oct  5 03:01:50 2026', command: '/usr/bin/another-tool', parentPid: 1, groupId: network.pid })
      const report = group.signalReport('SIGKILL')
      assert.match(report.identityRefusals.join(' '), /Recorded process 28955 has a different identity \(recorded descendant; start reading changed/)
      assert.deepEqual(host.signals.map((entry) => entry.pid), [root.pid], 'only the root, which is still the recorded process, is signaled')
    })

    test('a one-pid reading that fails signals nothing further and is kept as a read problem', () => {
      const host = new OnePidHost([root, network])
      const group = new OwnedProcessGroup(root.pid, retest, host)
      assert.deepEqual(group.capture(), [])
      host.readProcess = () => { throw new Error('The metadata process did not answer before its deadline.') }
      const report = group.signalReport('SIGKILL')
      assert.match(report.problems.join(' '), /Could not verify recorded process 28955, so it was not signaled/)
      assert.deepEqual(host.signals, [])
      assert.match(group.readProblems.join(' '), /did not answer before its deadline/)
    })

    test('a deadline ending during identity comparison prevents the signal on both cleanup paths', async () => {
      for (const asynchronous of [false, true]) {
        let now = 0
        const signals: number[] = []
        const current: OwnedProcessIdentity = { ...root, get command() { now = 10; return root.command } }
        const group = new OwnedProcessGroup(root.pid, retest, {
          read: () => [root],
          readAsync: async () => [root],
          readProcess: () => current,
          readProcessAsync: async () => current,
          signal: (pid) => { signals.push(pid) },
        })
        assert.deepEqual(group.capture(), [])
        const deadline = new Deadline(10, { clock: () => now })
        const report = asynchronous ? await group.signalReportAsync('SIGKILL', deadline) : group.signalReport('SIGKILL', deadline)
        assert.deepEqual(signals, [], 'identity comparison used the last of the caller budget')
        assert.match(report.problems.join(' '), /deadline/)
        assert.equal(group.remains(), true)
      }
    })

    test('the host reads one real pid, and an absent pid as absent rather than as a failed reading', { skip: psHost }, async () => {
      const child = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' })
      try {
        await once(child, 'spawn')
        const pid = child.pid
        assert.ok(pid !== undefined)
        const group = new OwnedProcessGroup(pid)
        assert.deepEqual(group.capture(), [])
        assert.deepEqual(group.signalReport('SIGKILL'), { problems: [], identityRefusals: [] })
        const [, signal] = await once(child, 'exit')
        assert.equal(signal, 'SIGKILL')
        assert.deepEqual(group.signalReport('SIGKILL'), { problems: [], identityRefusals: [] }, 'a pid that is gone is read as gone, with no failed reading')
        assert.deepEqual(group.readProblems, [])
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }
    })
  })

  describe('a reading taken without holding the thread', () => {
    test('an older background snapshot cannot restore helpers a newer snapshot showed gone', async () => {
      const host = new OnePidHost([root, network])
      const reading = Promise.withResolvers<OwnedProcessIdentity[]>()
      const group = new OwnedProcessGroup(root.pid, retest, Object.assign(host, { readAsync: () => reading.promise }))
      assert.deepEqual(group.capture(), [])
      const pending = group.captureAsync()
      host.processes = [root]
      assert.deepEqual(group.capture(), [])
      reading.resolve([root, network])
      assert.deepEqual(await pending, [])
      host.calls.length = 0
      assert.deepEqual(group.signalReport('SIGTERM'), { problems: [], identityRefusals: [] })
      assert.deepEqual(host.calls, ['read table', `read ${root.pid}`, `signal ${root.pid}`])
    })

    test('records a process that appeared beneath the launch, as a reading taken at once would', async () => {
      const host = new RecordedHost([root])
      const background = Object.assign(host, { readAsync: async () => host.read() })
      const group = new OwnedProcessGroup(root.pid, retest, background)
      assert.deepEqual(group.capture(), [])
      host.processes.push(network)
      assert.deepEqual(await group.captureAsync(), [])
      assert.deepEqual(group.signalReport('SIGKILL'), { problems: [], identityRefusals: [] })
      assert.deepEqual(host.signals.map((entry) => entry.pid), [network.pid, root.pid], 'the helper recorded from the background reading is ended through its record')
    })

    test('a background reading that fails records nothing and is no read problem, since it decides nothing', async () => {
      const host = new RecordedHost([root])
      const failing = Object.assign(host, { readAsync: async (): Promise<OwnedProcessIdentity[]> => { throw new Error('The metadata worker did not answer the query.') } })
      const group = new OwnedProcessGroup(root.pid, retest, failing)
      assert.deepEqual(group.capture(), [])
      host.processes.push(network)
      assert.deepEqual(await group.captureAsync(), [])
      assert.deepEqual(group.readProblems, [])
      assert.equal(group.verifiedIdentity(network.pid), undefined, 'nothing was recorded from the failed reading')
    })

    test('on the host, a background reading records a child started after the launch was recorded', { skip: psHost }, async () => {
      const shell = spawn('/bin/sh', ['-c', 'sleep 30 & echo $!; wait'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
      try {
        await once(shell, 'spawn')
        const pid = shell.pid
        assert.ok(pid !== undefined)
        const group = new OwnedProcessGroup(pid)
        assert.deepEqual(group.capture(), [])
        const [printed] = await once(shell.stdout, 'data')
        const sleeper = Number(String(printed).trim())
        assert.ok(Number.isSafeInteger(sleeper) && sleeper > 1, `the shell printed its child: ${String(printed)}`)
        assert.deepEqual(await group.captureAsync(), [])
        assert.ok(group.verifiedIdentity(sleeper) !== undefined, 'the child is recorded beneath the launch')
        assert.deepEqual(group.signalReport('SIGKILL'), { problems: [], identityRefusals: [] })
        await once(shell, 'exit')
        for (let tries = 0; tries < 100 && group.remains(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 20))
        assert.equal(group.remains(), false, 'the shell and its child are gone')
      } finally {
        if (shell.exitCode === null && shell.signalCode === null) shell.kill('SIGKILL')
      }
    })
  })

  describe('asynchronous cleanup keeps the immediate identity check and its caller budget', () => {
    function asynchronous(host: OnePidHost): ProcessOwnershipSystem {
      return {
        read: () => host.read(),
        readAsync: async () => host.read(),
        readProcess: () => { throw new Error('cleanup must use the asynchronous one-pid reading') },
        readProcessAsync: async (pid) => host.readProcess(pid),
        signal: (pid, signal) => host.signal(pid, signal),
      }
    }

    test('the host ends a recorded process through asynchronous cleanup while timers can run', { skip: psHost }, async () => {
      const child = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' })
      let timer: NodeJS.Timeout | undefined
      try {
        await once(child, 'spawn')
        assert.ok(child.pid !== undefined)
        const group = new OwnedProcessGroup(child.pid)
        assert.deepEqual(group.capture(), [])
        const exited = once(child, 'exit')
        let ticks = 0
        timer = setInterval(() => { ticks += 1 }, 1)
        assert.deepEqual(await group.signalReportAsync('SIGKILL', new Deadline(1000)), { problems: [], identityRefusals: [] })
        const [, signal] = await exited
        assert.equal(signal, 'SIGKILL')
        assert.ok(ticks > 0, 'the host timer ran during its asynchronous process readings')
        assert.equal(await group.remainsAsync(new Deadline(1000)), false)
      } finally {
        clearInterval(timer)
        if (child.exitCode === null && child.signalCode === null) {
          const exited = once(child, 'exit')
          child.kill('SIGKILL')
          await exited
        }
      }
    })

    test('100 absent historical helpers need only the live root reading on asynchronous cleanup too', async () => {
      const history = Array.from({ length: 100 }, (_, index): OwnedProcessIdentity => ({ ...network, pid: 30000 + index }))
      const host = new OnePidHost([root, ...history])
      const group = new OwnedProcessGroup(root.pid, retest, asynchronous(host))
      assert.deepEqual(group.capture(), [])
      host.processes = [root]
      host.calls.length = 0
      assert.deepEqual(await group.signalReportAsync('SIGTERM', new Deadline(1000)), { problems: [], identityRefusals: [] })
      assert.deepEqual(host.calls, ['read table', `read ${root.pid}`, `signal ${root.pid}`])
      assert.deepEqual(host.signals.map((entry) => entry.pid), [root.pid])
    })

    test('a pid reused between the asynchronous snapshot and its own reading is never signaled', async () => {
      const host = new OnePidHost([root, network])
      const group = new OwnedProcessGroup(root.pid, retest, asynchronous(host))
      assert.deepEqual(group.capture(), [])
      host.table = [root, network]
      host.replace(network.pid, { startedAt: 'another start', parentPid: 1, groupId: network.pid })
      const report = await group.signalReportAsync('SIGKILL', new Deadline(1000))
      assert.deepEqual(report.problems, [])
      assert.match(report.identityRefusals.join(' '), /start reading changed/)
      assert.deepEqual(host.signals.map((entry) => entry.pid), [root.pid])
    })

    test('a failed asynchronous snapshot holds ownership without any individual read or signal', async () => {
      const host = new OnePidHost([root, network])
      const group = new OwnedProcessGroup(root.pid, retest, asynchronous(host))
      assert.deepEqual(group.capture(), [])
      host.failure = 'snapshot failed'
      host.calls.length = 0
      assert.match((await group.signalReportAsync('SIGKILL')).problems.join(' '), /snapshot failed/)
      assert.deepEqual(host.calls, ['read table'])
      assert.equal(host.signals.length, 0)
      assert.equal(await group.remainsAsync(), true)
      host.failure = undefined
      assert.deepEqual(await group.signalReportAsync('SIGKILL'), { problems: [], identityRefusals: [] })
      assert.deepEqual(host.signals.map((entry) => entry.pid), [network.pid, root.pid])
    })

    test('a failed asynchronous one-pid query neither signals nor forgets the candidate, and a later query can succeed', async () => {
      const host = new OnePidHost([root, network])
      const system = asynchronous(host)
      const read = system.readProcessAsync
      system.readProcessAsync = async () => { throw new Error('one-pid failed') }
      const group = new OwnedProcessGroup(root.pid, retest, system)
      assert.deepEqual(group.capture(), [])
      assert.match((await group.signalReportAsync('SIGKILL')).problems.join(' '), /Could not verify recorded process 28955.*one-pid failed/)
      assert.equal(host.signals.length, 0)
      assert.equal(await group.remainsAsync(), true)
      assert.ok(read !== undefined)
      system.readProcessAsync = read
      assert.deepEqual(await group.signalReportAsync('SIGKILL'), { problems: [], identityRefusals: [] })
      assert.deepEqual(host.signals.map((entry) => entry.pid), [network.pid, root.pid])
      assert.match(group.readProblems.join(' '), /one-pid failed/)
    })

    test('a deadline ending during the snapshot dispatches no individual query and does not release ownership', async () => {
      let now = 0
      const deadline = new Deadline(10, { clock: () => now })
      const host = new OnePidHost([root, network])
      const system = asynchronous(host)
      system.readAsync = async () => { now = 10; return host.read() }
      const group = new OwnedProcessGroup(root.pid, retest, system)
      assert.deepEqual(group.capture(), [])
      host.calls.length = 0
      const report = await group.signalReportAsync('SIGKILL', deadline)
      assert.match(report.problems.join(' '), /not confirmed before its deadline/)
      assert.deepEqual(host.calls, ['read table'])
      assert.deepEqual(host.signals, [])
      assert.equal(await group.remainsAsync(deadline), true)
    })

    test('a deadline ending during a one-pid reading prevents its signal and every later query', async () => {
      let now = 0
      const deadline = new Deadline(10, { clock: () => now })
      const host = new OnePidHost([root, network])
      const system = asynchronous(host)
      system.readProcessAsync = async (pid) => { now = 10; return host.readProcess(pid) }
      const group = new OwnedProcessGroup(root.pid, retest, system)
      assert.deepEqual(group.capture(), [])
      host.calls.length = 0
      assert.match((await group.signalReportAsync('SIGKILL', deadline)).problems.join(' '), /Could not verify recorded process 28955.*deadline/)
      assert.deepEqual(host.calls, ['read table', `read ${network.pid}`])
      assert.deepEqual(host.signals, [])
      assert.equal(group.remains(), true)
    })

    test('forgetting a gone launch root does not adopt a different process group reusing its number', () => {
      const host = new OnePidHost([root, network])
      const group = new OwnedProcessGroup(root.pid, retest, host)
      assert.deepEqual(group.capture(), [])
      host.processes = [{ ...network, parentPid: 1 }]
      assert.deepEqual(group.capture(), [])
      host.processes.push({ ...root, startedAt: 'another start' }, { ...gpu, parentPid: root.pid, startedAt: 'another start' })
      assert.deepEqual(group.signalReport('SIGKILL'), { problems: [], identityRefusals: [] })
      assert.deepEqual(host.signals.map((entry) => entry.pid), [network.pid])
      assert.equal(group.remains(), false, 'the unrelated new group does not hold the old launch resource')
    })
  })

  describe('sameProcessIdentity', () => {
    test('compares pid and start always, and the command only where both readings could read it', () => {
      assert.equal(sameProcessIdentity(network, { ...network, state: 'U' }), true)
      assert.equal(sameProcessIdentity(network, { ...network, command: exiting }), true, 'macOS prints the short name in parentheses')
      assert.equal(sameProcessIdentity({ ...network, command: 'chrome --type=renderer' }, { ...network, command: '[chrome]' }), true, 'procps prints it in brackets')
      assert.equal(sameProcessIdentity({ ...network, command: exiting }, network), true, 'a record taken before the arguments could be read')
      assert.equal(sameProcessIdentity(network, { ...network, pid: network.pid + 1 }), false)
      assert.equal(sameProcessIdentity(network, { ...network, startedAt: 'Mon Oct  5 03:01:48 2026', command: exiting }), false)
      assert.equal(sameProcessIdentity(network, { ...network, command: `${helperPath} --type=renderer` }), false)
      assert.equal(sameProcessIdentity(network, { ...network, command: '(Google Chrome for Testing)' }), false, 'longer than the kernel name, so it is a readable command line')
      assert.equal(sameProcessIdentity(network, { ...network, command: '(Google Chrome fo) --type=renderer' }), false)
    })
  })

  const linuxStarted = 'Fri Oct  9 14:20:34 2026'
  const linuxChrome = '/opt/google/chrome/chrome'
  const linuxRoot: OwnedProcessIdentity = {
    pid: 23, parentPid: retest, groupId: 23, state: 'Rs', startedAt: 'Fri Oct  9 14:20:33 2026',
    command: `${linuxChrome} --remote-debugging-pipe --user-data-dir=/tmp/retest-cdp --headless --no-first-run --no-default-browser-check --disable-background-networking about:blank`,
  }
  const zygoteSwitches = '--type=zygote --headless --crashpad-handler-pid=0 --enable-crash-reporter=, --noerrdialogs --user-data-dir=/tmp/retest-cdp --change-stack-guard-on-fork=enable'
  const networkSwitches = '--type=utility --utility-sub-type=network.mojom.NetworkService --lang=en-US --service-sandbox-type=none --use-angle=swiftshader-webgl --crashpad-handler-pid=0 --enable-crash-reporter=, --noerrdialogs --user-data-dir=/tmp/retest-cdp --change-stack-guard-on-fork=enable'
  const zygote: OwnedProcessIdentity = { pid: 45, parentPid: 23, groupId: 23, state: 'R', startedAt: linuxStarted, command: `${linuxChrome} ${zygoteSwitches}` }
  const zygoteStarted = `${linuxChrome} ${zygoteSwitches} --no-first-run --ozone-platform=headless --ozone-override-screen-size=800,600 --use-angle=swiftshader-webgl`
  const networkForked: OwnedProcessIdentity = { pid: 86, parentPid: 23, groupId: 23, state: 'R', startedAt: linuxStarted, command: linuxRoot.command }
  const networkExecuted = `/proc/self/exe ${networkSwitches}`
  const networkStarted = `${linuxChrome} ${networkSwitches}`

  function linuxLaunch(...processes: OwnedProcessIdentity[]): { host: OnePidHost; group: OwnedProcessGroup } {
    const host = new OnePidHost([linuxRoot, ...processes])
    const group = new OwnedProcessGroup(linuxRoot.pid, retest, host)
    assert.deepEqual(group.capture(), [])
    return { host, group }
  }

  describe('a Chrome helper on Linux that rewrites its own command line as it starts is the process recorded', () => {
    test('each reading taken while a helper starts is the helper it becomes, which is ended, not refused', () => {
      const cases = [
        { recorded: zygote, started: zygoteStarted, how: 'the switches headless Chrome adds were appended' },
        { recorded: { ...networkForked, command: networkExecuted }, started: networkStarted, how: '/proc/self/exe was replaced by the executable it names' },
        { recorded: networkForked, started: networkExecuted, how: 'the fork made its exec' },
        { recorded: networkForked, started: networkStarted, how: 'the fork made its exec and named its executable' },
      ]
      for (const { recorded, started: became, how } of cases) {
        const { host, group } = linuxLaunch(recorded)
        host.replace(recorded.pid, { command: became, state: 'Sl' })
        assert.equal(group.verifiedIdentity(recorded.pid)?.command, became, how)
        assert.deepEqual(group.signalReport('SIGKILL'), { problems: [], identityRefusals: [] }, how)
        assert.deepEqual(host.signals.map((entry) => entry.pid), [recorded.pid, linuxRoot.pid], how)
      }
    })

    test('a zygote read again once it started still owns the renderer it then forks', () => {
      const { host, group } = linuxLaunch(zygote)
      host.replace(zygote.pid, { command: zygoteStarted, state: 'S' })
      const renderer: OwnedProcessIdentity = { pid: 166, parentPid: zygote.pid, groupId: linuxRoot.pid, state: 'Rl', startedAt: linuxStarted, command: `${linuxChrome} --type=renderer --user-data-dir=/tmp/retest-cdp` }
      host.processes.push(renderer)
      assert.deepEqual(group.capture(), [], 'the renderer is recorded beneath its zygote, not left as a member whose launch could not be verified')
      assert.deepEqual(group.signalReport('SIGKILL'), { problems: [], identityRefusals: [] })
      assert.deepEqual(host.signals.map((entry) => entry.pid), [renderer.pid, zygote.pid, linuxRoot.pid])
    })

    test('a helper the table records as it starts, and its own reading then shows renamed, is ended on both cleanup paths', async () => {
      for (const asynchronous of [false, true]) {
        const host = new OnePidHost([linuxRoot])
        const system: ProcessOwnershipSystem = !asynchronous ? host : {
          read: () => host.read(),
          readAsync: async () => host.read(),
          readProcess: () => { throw new Error('cleanup must use the asynchronous one-pid reading') },
          readProcessAsync: async (pid) => host.readProcess(pid),
          signal: (pid, signal) => host.signal(pid, signal),
        }
        const group = new OwnedProcessGroup(linuxRoot.pid, retest, system)
        assert.deepEqual(group.capture(), [])
        host.table = [linuxRoot, { ...networkForked, command: networkExecuted }]
        host.processes = [linuxRoot, { ...networkForked, command: networkStarted, state: 'S' }]
        const report = asynchronous ? await group.signalReportAsync('SIGKILL', new Deadline(1000)) : group.signalReport('SIGKILL')
        assert.deepEqual(report, { problems: [], identityRefusals: [] }, `asynchronous: ${asynchronous}`)
        assert.deepEqual(host.signals.map((entry) => entry.pid), [networkForked.pid, linuxRoot.pid], `asynchronous: ${asynchronous}`)
      }
    })

    test('a changed command line is still refused when its start or parent changed, it runs another executable than its parent, or it changed other than by switches added at its end', () => {
      const executed = { ...networkForked, command: networkExecuted }
      const cases: { recorded: OwnedProcessIdentity; change: Partial<OwnedProcessIdentity>; refusal: RegExp }[] = [
        { recorded: executed, change: { command: networkStarted, startedAt: 'Fri Oct  9 14:20:35 2026' }, refusal: /recorded descendant; start reading changed, command reading changed;/ },
        { recorded: executed, change: { command: networkStarted, parentPid: 1 }, refusal: /recorded descendant; command reading changed;/ },
        { recorded: zygote, change: { command: zygoteStarted, parentPid: 1 }, refusal: /recorded descendant; command reading changed;/ },
        { recorded: networkForked, change: { command: networkStarted, parentPid: 1 }, refusal: /recorded descendant; command reading changed;/ },
        { recorded: executed, change: { command: `/usr/bin/another-tool ${networkSwitches}` }, refusal: /recorded descendant; command reading changed;/ },
        { recorded: networkForked, change: { command: `/usr/bin/another-tool ${networkSwitches}` }, refusal: /recorded descendant; command reading changed;/ },
        { recorded: executed, change: { command: `${linuxChrome} --type=renderer --user-data-dir=/tmp/retest-cdp` }, refusal: /recorded descendant; command reading changed;/ },
        { recorded: zygote, change: { command: `${linuxChrome} --type=zygote --headless` }, refusal: /recorded descendant; command reading changed;/ },
        { recorded: zygote, change: { command: `${zygote.command}--no-first-run` }, refusal: /recorded descendant; command reading changed;/ },
        { recorded: zygote, change: { command: `${zygote.command} --no-first-run after-exec` }, refusal: /recorded descendant; command reading changed;/ },
        { recorded: { ...zygote, command: `/usr/bin/another-tool ${zygoteSwitches}` }, change: { command: `/usr/bin/another-tool ${zygoteSwitches} --no-first-run` }, refusal: /recorded descendant; command reading changed;/ },
      ]
      for (const { recorded, change, refusal } of cases) {
        const { host, group } = linuxLaunch(recorded)
        host.replace(recorded.pid, { ...change, state: 'S' })
        assert.equal(group.verifiedIdentity(recorded.pid), undefined, JSON.stringify(change))
        assert.match(group.signalReport('SIGKILL').identityRefusals.join(' '), refusal, JSON.stringify(change))
        assert.equal(host.signals.some((entry) => entry.pid === recorded.pid), false, JSON.stringify(change))
      }
    })

    test("macOS Chrome's paths hold spaces, so no executable is read from them, and a helper's grown command line is refused", () => {
      const { host, group } = launched(network)
      host.replace(network.pid, { command: `${network.command} --enable-logging` })
      assert.match(group.signalReport('SIGKILL').identityRefusals.join(' '), /Recorded process 28955 has a different identity \(recorded descendant; command reading changed;/)
      assert.equal(host.signals.some((entry) => entry.pid === network.pid), false)
    })

    test('the launch root is never read as a helper that started: its own grown command line is refused', () => {
      const { host, group } = linuxLaunch()
      host.replace(linuxRoot.pid, { command: `${linuxRoot.command} --ozone-platform=headless` })
      assert.match(group.signalReport('SIGKILL').identityRefusals.join(' '), /Recorded process 23 has a different identity \(launch root; command reading changed;/)
      assert.deepEqual(host.signals, [])
    })
  })
})

describe('shared process ownership readings', () => {
  const retest = 41000
  const root: OwnedProcessIdentity = { pid: 41100, parentPid: retest, groupId: 41100, state: 'Ss', startedAt: 'Mon Oct 12 21:43:09 2026', command: '/owned/browser --headless' }
  const helper: OwnedProcessIdentity = { pid: 41101, parentPid: root.pid, groupId: root.pid, state: 'S', startedAt: 'Mon Oct 12 21:43:09 2026', command: '/owned/helper --type=renderer' }
  const lateHelper: OwnedProcessIdentity = { pid: 41102, parentPid: root.pid, groupId: root.pid, state: 'S', startedAt: 'Mon Oct 12 21:43:10 2026', command: '/owned/helper --type=renderer' }

  class HeldHost implements ProcessOwnershipSystem {
    processes: OwnedProcessIdentity[]
    readonly asynchronous: { deadline: Deadline | undefined; began: OwnedProcessIdentity[]; answer: (processes: readonly OwnedProcessIdentity[]) => void; fail: (error: Error) => void }[] = []
    readonly signals: string[] = []

    constructor(processes: OwnedProcessIdentity[]) {
      this.processes = processes
    }

    read(): OwnedProcessIdentity[] {
      return this.processes.map((entry) => ({ ...entry }))
    }

    readAsync(deadline?: Deadline): Promise<readonly OwnedProcessIdentity[]> {
      const { promise, resolve, reject } = Promise.withResolvers<readonly OwnedProcessIdentity[]>()
      this.asynchronous.push({ deadline, began: this.read(), answer: resolve, fail: reject })
      if (deadline !== undefined) {
        const ended = setTimeout(() => reject(new Error('The metadata query was not confirmed before its caller deadline ended or was cancelled.')), deadline.waitToEndMs)
        ended.unref()
        void promise.then(() => clearTimeout(ended), () => clearTimeout(ended))
      }
      return promise
    }

    async readProcessAsync(pid: number): Promise<OwnedProcessIdentity | undefined> {
      return this.read().find((entry) => entry.pid === pid)
    }

    signal(pid: number, signal: NodeJS.Signals | 0): void {
      this.signals.push(`${signal} ${pid}`)
    }

    answer(index: number): void {
      const reading = this.asynchronous[index]
      assert.ok(reading !== undefined, `reading ${index} was started`)
      reading.answer(this.read())
    }

    answerAsBegun(index: number): void {
      const reading = this.asynchronous[index]
      assert.ok(reading !== undefined, `reading ${index} was started`)
      reading.answer(reading.began)
    }
  }

  function launched(processes: OwnedProcessIdentity[]): { host: HeldHost; group: OwnedProcessGroup } {
    const host = new HeldHost(processes)
    const group = new OwnedProcessGroup(root.pid, retest, host)
    assert.deepEqual(group.capture(), [])
    return { host, group }
  }

  const bounded = { timeout: 10_000 }

  async function settled(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }

  describe('callers that read a group at once share one reading', () => {
    test('three waits on one group, as a close runs them, start one reading and all answer from it', bounded, async () => {
      const { host, group } = launched([root, helper])
      host.processes = []
      const answers = Promise.all([group.remainsAsync(new Deadline(5000)), group.remainsAsync(new Deadline(5000)), group.remainsAsync(new Deadline(4000))])
      await settled()
      assert.equal(host.asynchronous.length, 1, 'one reading, not one for each caller')
      host.answer(0)
      assert.deepEqual(await answers, [false, false, false])
      assert.equal(host.asynchronous.length, 1, 'no caller read again once one of them saw the group gone')
      assert.deepEqual(group.readProblems, [])
    })

    test('a snapshot its callers apply one after another does not make a reading begun after it stale', bounded, async () => {
      const { host, group } = launched([root, helper])
      const capturing = group.captureAsync().then(() => group.remainsAsync())
      const remaining = group.remainsAsync()
      await settled()
      assert.equal(host.asynchronous.length, 1)
      host.answer(0)
      assert.equal(await remaining, true)
      await settled()
      assert.equal(host.asynchronous.length, 2, 'the capture asked again once it had applied the first reading')
      host.processes = []
      host.answer(1)
      assert.equal(await capturing, false)
      assert.equal(host.asynchronous.length, 2, 'the second reading was applied, not discarded and started again')
    })

    test('once a newer reading shows the group gone, a caller waiting on an older one stops without reading again', bounded, async () => {
      const { host, group } = launched([root, helper])
      const waiting = [group.remainsAsync(), group.remainsAsync()]
      await settled()
      host.processes = []
      assert.equal(group.remains(), false, 'a reading taken at once shows the group gone')
      host.processes = [root, helper]
      host.answer(0)
      assert.deepEqual(await Promise.all(waiting), [false, false])
      assert.equal(host.asynchronous.length, 1, 'the older snapshot is not applied, and no reading follows it')
    })

    test('an older reading is still never applied over a newer one: it is read again', bounded, async () => {
      const { host, group } = launched([root, helper])
      const waiting = group.remainsAsync()
      await settled()
      host.processes = [root]
      assert.deepEqual(group.capture(), [], 'a reading taken at once is applied first')
      host.answer(0)
      await settled()
      assert.equal(host.asynchronous.length, 2, 'the snapshot that began before it was read again')
      host.processes = []
      host.answer(1)
      assert.equal(await waiting, false)
    })
  })

  describe('each caller keeps its own deadline on a shared reading', () => {
    test('a caller sharing a reading that fails moves at once to a fresh one, and answers within its own deadline without a read problem', bounded, async () => {
      const { host, group } = launched([root, helper])
      const background = group.captureAsync()
      await settled()
      const joining = group.remainsAsync(new Deadline(2000))
      await settled()
      assert.equal(host.asynchronous.length, 1, 'the caller shares the reading under way')
      host.asynchronous[0]?.fail(new Error('The metadata worker did not answer the query.'))
      assert.deepEqual(await background, [], 'a background capture whose reading failed decides nothing')
      await settled()
      assert.equal(host.asynchronous.length, 2, 'the caller that shared it read again')
      host.processes = []
      host.answer(1)
      assert.equal(await joining, false)
      assert.deepEqual(group.readProblems, [])
    })

    test('a caller sharing a reading still under way waits for it only until its own deadline, and leaves it running for the caller that began it', bounded, async () => {
      const { host, group } = launched([root, helper])
      const starting = group.remainsAsync()
      await settled()
      const joining = group.remainsAsync(new Deadline(20))
      assert.equal(await joining, true, 'a reading not confirmed in time holds the resource')
      assert.match(group.readProblems.join(' '), /not confirmed before its (caller )?deadline/)
      host.processes = []
      host.answer(0)
      assert.equal(await starting, false)
    })

    test("a reading another caller's shorter deadline ended is read again within the joining caller's own", bounded, async () => {
      const { host, group } = launched([root, helper])
      const short = new Deadline(5000)
      const long = new Deadline(10_000)
      const shortWait = group.remainsAsync(short)
      await settled()
      const longWait = group.remainsAsync(long)
      await settled()
      assert.equal(host.asynchronous.length, 1)
      host.asynchronous[0]?.fail(new Error('The metadata query was not confirmed before its caller deadline ended or was cancelled.'))
      assert.equal(await shortWait, true)
      await settled()
      assert.equal(host.asynchronous.length, 2, 'the joining caller read again')
      assert.equal(host.asynchronous[1]?.deadline, long, 'under its own deadline')
      host.processes = []
      host.answer(1)
      assert.equal(await longWait, false)
      assert.equal(group.readProblems.length, 1, 'only the caller whose reading failed keeps a read problem')
    })
  })

  describe('a capture or a signal pass reads the host as it is when asked', () => {
    test('a signal pass asked while a background capture reads does not take that reading, so a helper born between is recorded and ended', bounded, async () => {
      const { host, group } = launched([root, helper])
      const background = group.captureAsync()
      await settled()
      host.processes = [root, helper, lateHelper]
      const killing = group.signalReportAsync('SIGKILL', new Deadline(5000))
      await settled()
      assert.equal(host.asynchronous.length, 2, 'the signal pass began a reading of its own')
      host.answerAsBegun(0)
      host.answerAsBegun(1)
      assert.deepEqual(await killing, { problems: [], identityRefusals: [] })
      await background
      assert.deepEqual(host.signals, [`SIGKILL ${lateHelper.pid}`, `SIGKILL ${helper.pid}`, `SIGKILL ${root.pid}`])
    })

    test('a capture asked while another reads begins its own, and a wait for the group asked later shares it', bounded, async () => {
      const { host, group } = launched([root])
      const first = group.captureAsync()
      await settled()
      host.processes = [root, helper]
      const second = group.captureAsync()
      const waiting = group.remainsAsync()
      await settled()
      assert.equal(host.asynchronous.length, 2, 'two captures, and the wait shares the later one')
      host.answerAsBegun(0)
      host.answerAsBegun(1)
      assert.deepEqual(await first, [])
      assert.deepEqual(await second, [])
      assert.equal(await waiting, true)
      assert.ok(group.verifiedIdentity(helper.pid) !== undefined, 'the helper born before the second capture was asked is recorded')
    })
  })

  describe('a reading on a worker ended for another query', () => {
    test('is asked again of a fresh worker, so a caller waiting with it answers within its deadline without a read problem', { ...bounded, skip: unixOnly('the host here is ps, which Windows does not have; the next case makes the same promise of a job reading') }, async (t) => {
      const sleeper = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' })
      t.after(() => { if (sleeper.exitCode === null && sleeper.signalCode === null) sleeper.kill('SIGKILL') })
      await once(sleeper, 'spawn')
      assert.ok(sleeper.pid !== undefined)
      const group = new OwnedProcessGroup(sleeper.pid)
      assert.deepEqual(group.capture(), [])
      const restore = useMetadataWorkerModule(new URL('./metadata-slow-worker.ts', import.meta.url))
      t.after(restore)
      let settledMs: number | undefined
      const background = group.captureAsync().then((problems) => { settledMs = performance.now() - asked; return problems })
      assert.throws(() => readMetadataProcess({ command: '/bin/sleep', args: ['1'], environment: { PATH: '/usr/bin:/bin' }, deadline: new Deadline(50) }), /caller deadline|did not answer/)
      const asked = performance.now()
      assert.equal(await group.remainsAsync(new Deadline(2000)), true, 'the process is still there')
      const ms = performance.now() - asked
      assert.ok(ms < 1500, `the caller answered from a fresh reading, not at its deadline: ${Math.round(ms)} ms`)
      assert.deepEqual(group.readProblems, [])
      assert.deepEqual(await background, [], 'the background capture was answered too')
      assert.ok(settledMs !== undefined && settledMs < 1500, `the background reading was asked again at once, not left to its own bound: ${Math.round(settledMs ?? -1)} ms`)
    })
  })

  describe('a job reading on a worker ended for another query', () => {
    test('is asked again of a fresh worker, so a caller waiting with it answers within its deadline without a read problem', bounded, async (t) => {
      const stand = standInSupervisor(4242, { processes: [standInProcess(4242, 1), standInProcess(5000, 4242)] })
      const supervisor = new Supervisor(stand.program, 4242)
      supervisor.hold()
      const group = new OwnedProcessGroup(5000, 4242, jobSystem(supervisor, supervisor.adopt(5000)))
      assert.deepEqual(group.capture(), [])
      const restore = useMetadataWorkerModule(new URL('./metadata-slow-worker.ts', import.meta.url))
      t.after(restore)
      let settledMs: number | undefined
      const background = group.captureAsync().then((problems) => { settledMs = performance.now() - asked; return problems })
      assert.throws(() => readMetadataProcess({ command: process.execPath, args: ['-e', '', 'stuck'], environment: {}, deadline: new Deadline(50) }), /caller deadline|did not answer/)
      const asked = performance.now()
      assert.equal(await group.remainsAsync(new Deadline(2000)), true, 'the launch is still there')
      const ms = performance.now() - asked
      assert.ok(ms < 1500, `the caller answered from a fresh reading, not at its deadline: ${Math.round(ms)} ms`)
      assert.deepEqual(group.readProblems, [])
      assert.deepEqual(await background, [], 'the background capture was answered too')
      assert.ok(settledMs !== undefined && settledMs < 1500, `the background reading was asked again at once, not left to its own bound: ${Math.round(settledMs ?? -1)} ms`)
    })
  })

  describe('the first reading of an owner', () => {
    test('a first reading that failed still counts as read', bounded, () => {
      const host = new HeldHost([root])
      host.read = () => { throw new Error('The metadata worker did not answer the query.') }
      const group = new OwnedProcessGroup(root.pid, retest, host)
      assert.match(group.capture().join(' '), /did not answer/)
      assert.equal(group.captured, true)
    })
  })
})

describe('standalone process table reading', () => {
  test('an awaited asynchronous reading of the process table completes in a standalone process with no other live handle', { skip: unixOnly('this reading is ps, which Windows does not have; process-supervisor.test.ts makes the same promise of a job reading') }, async () => {
    const module = new URL('../../src/shared/process-ownership.ts', import.meta.url).href
    const source = `import { readProcessTableAsync } from ${JSON.stringify(module)}; const entries = await readProcessTableAsync(); process.stdout.write(String(entries.length > 0))`
    const result = await promisify(execFile)(process.execPath, ['--conditions=retest-source', '--input-type=module', '-e', source])
    assert.equal(result.stdout, 'true')
    assert.equal(result.stderr, '')
  })
})

describe('profile quit cleanup', () => {
  const program = fileURLToPath(new URL('./profile-quit-program.ts', import.meta.url))

  function startProgram(folder: string): ChildProcessWithoutNullStreams {
    const env = { ...process.env, TMPDIR: folder, TEMP: folder, TMP: folder }
    return spawn(process.execPath, ['--conditions=retest-source', program], { env, stdio: 'pipe' })
  }

  function profilesIn(folder: string): string[] {
    return readdirSync(folder).filter((name) => name.startsWith('retest-profile-'))
  }

  function linesOf(child: ChildProcessWithoutNullStreams): (wanted: string) => Promise<void> {
    let stdout = ''
    let stderr = ''
    const waiting = new Set<() => void>()
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
      for (const wake of [...waiting]) wake()
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    child.on('exit', () => { for (const wake of [...waiting]) wake() })
    return (wanted) => new Promise((resolve, reject) => {
      const look = (): void => {
        if (stdout.split('\n').some((line) => line === wanted || line.startsWith(`${wanted} `))) {
          waiting.delete(look)
          resolve()
        } else if (child.exitCode !== null || child.signalCode !== null) {
          waiting.delete(look)
          reject(new Error(`the program ended before it printed ${wanted}: ${stdout}${stderr}`))
        }
      }
      waiting.add(look)
      look()
    })
  }

  test("a quit after an Electron app's profile is made and before the app starts leaves no profile", async () => {
    const folder = tempFolder('retest-profile-quit-')
    const child = startProgram(folder)
    const exited = once(child, 'exit')
    const printed = linesOf(child)
    await printed('profile')
    assert.equal(profilesIn(folder).length, 1, 'the profile is there while its launch goes on')
    child.stdin.write('quit\n')
    assert.deepEqual(await exited, [130, null])
    assert.deepEqual(profilesIn(folder), [], 'the exit hooks removed the profile no app had been started on')
  })
})

describe('native executor early process waits', () => {
  test('native executor readiness sends its final status probe after early timers', { skip: unixOnly("the macOS driver's own machinery, whose fake tools are shell scripts, does not run on Windows") }, async (t) => {
    const fake = await fakeTools(t)
    await fake.configure({ executorStart: 'runner-not-ready' })
    const products = join(fake.root, 'derived', 'Build', 'Products')
    await fs.mkdir(join(products, 'Debug'), { recursive: true })
    const xctestrun = join(products, 'WebDriverAgentRunner_macosx26.5-arm64.xctestrun')
    await fs.writeFile(xctestrun, 'fake test run')
    const build: ExecutorBuild = { schemaVersion: 1, executor: 'mac2', version: '4.3.6', commit: 'f38257191fa9f273a684f6a9c8c2b16d1272bd09', key: 'k', xcode: { version: '26.5', build: '17F42' }, sdk: 'macosx26.5', architecture: 'arm64', origin: 'adopted', derivedDataPath: join(fake.root, 'derived'), xctestrun, products: join(products, 'Debug'), productsSha256: 'p', xctestrunSha256: 'x', recordedAt: new Date().toISOString(), licenses: [], notices: [] }
    const port = await freePort()
    const hostTimer = setTimeout
    const clock = earlyClock(t, 120); const probes: number[] = []
    let cleanup = false
    const cleanupStarted = Promise.withResolvers<void>()
    const resumeCleanup = Promise.withResolvers<void>()
    const originalStop = OwnedProcess.prototype.stop
    t.mock.method(OwnedProcess.prototype, 'stop', async function (this: OwnedProcess, graceMs: number) {
      cleanup = true
      cleanupStarted.resolve()
      await resumeCleanup.promise
      return originalStop.call(this, graceMs)
    })
    t.mock.method(ExecutorClient.prototype, 'status', async () => {
      probes.push(clock.now()); clock.spend()
      return { status: 'answered', value: { ready: false, os: undefined }, durationMs: 0 }
    })
    const starting = startExecutor({ executor: 'mac2', build, destination: 'platform=macOS,arch=arm64', port, environment: {}, logFile: join(fake.root, 'executor.log'), resultFolder: join(fake.root, 'result'), tools: fake.tools, bounds: { timeoutMs: 120 }, isRunnerApp: (command) => command.includes('WebDriverAgentRunner-Runner'), tie: 'command' })
    try {
      await clock.run(Promise.race([starting, cleanupStarted.promise]), () => probes.length > 0 && clock.now() < 120, () => new Promise<void>(resolve => hostTimer(resolve, 1)))
    } finally {
      clock.restore()
      resumeCleanup.resolve()
    }
    const result = await starting
    assert.ok(cleanup, `the failed readiness start awaited owned-process cleanup: ${JSON.stringify(result)}`)
    assert.ok(!result.ok && result.failure.class === 'setup_failed', JSON.stringify(result))
    assert.match(result.failure.message, /did not answer \/status within 120 ms/)
    assert.ok((probes.at(-1) ?? -1) >= 120, `last probe at ${probes.at(-1)}: ${probes.join(', ')}`)
    assert.ok((probes.at(-1) ?? Infinity) < 122, 'the final readiness probe is bounded')
    assert.deepEqual((await startedProcesses(fake.root)).filter(alive), [], 'all owned fake processes ended')
    assert.deepEqual(result.leftRunning, [])
    assert.equal(result.failure.details?.['also'], undefined, 'owned-process cleanup reported no failure')
  })
})
