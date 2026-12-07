import type { SpawnSyncReturns } from 'node:child_process'
import type { TestContext } from 'node:test'
import type { MetadataProcessRequest } from '../../src/shared/metadata-process.ts'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { before, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { TextDecoder } from 'node:util'
import { Worker } from 'node:worker_threads'
import { takeInstallLock } from '../../src/cli/install/lock.ts'
import { takeDesktopLock } from '../../src/native/desktop-lock.ts'
import { killRecordedNow, OwnedProcess, systemTools } from '../../src/native/processes.ts'
import { sweepOwnedFolders } from '../../src/native/temporary-folders.ts'
import { processRuns } from '../../src/runner/media-leftovers.ts'
import { metadataComplete, metadataRunning, metadataSuccess } from '../../src/shared/metadata-process.ts'
import { unixOnly } from '../support/platform-skip.ts'

const zones = unixOnly('a start read through ps in a time zone exists only on Unix; Windows keeps each process start as UTC ticks')

describe('process zone probe', () => {
  const probe = fileURLToPath(new URL('./process-zone-probe.ts', import.meta.url))
  const readers = ['metadata sync', 'metadata async', 'shared table', 'shared individual', 'shared async table', 'shared async individual', 'native command', 'native list', 'native table', 'native own', 'media table', 'media async table', 'media individual', 'media async individual', 'media owner start', 'install start']
  const results: unknown[] = []

  before(async () => {
    if (zones !== false) return
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, env: { PATH: process.env['PATH'], TZ: 'Etc/GMT+12' }, stdio: 'ignore' })
    const ended = once(child, 'exit')
    try {
      assert.ok(child.pid !== undefined)
      for (const zone of ['Etc/GMT+12', 'Etc/GMT-14']) {
        const read: SpawnSyncReturns<string> = spawnSync(process.execPath, ['--conditions=retest-source', probe, String(child.pid), String(process.pid)], { encoding: 'utf8', env: { PATH: process.env['PATH'], TZ: zone }, timeout: 60_000 })
        assert.equal(read.status, 0, read.stderr)
        results.push(JSON.parse(read.stdout))
      }
    } finally {
      child.kill('SIGKILL')
      await ended
    }
  })

  for (const reader of readers) {
    test(`${reader} reads a real process started in another TZ as UTC0`, { skip: zones }, () => {
      for (const value of results) {
        assert.ok(typeof value === 'object' && value !== null && reader in value)
        const reading: unknown = Reflect.get(value, reader)
        assert.ok(typeof reading === 'object' && reading !== null && 'actual' in reading && 'expected' in reading)
        assert.equal(reading.actual, reading.expected, reader)
      }
    })
  }
})

describe('process zone lifecycle', () => {
  test('the native ownership table and immediate async identity both read their real child in UTC0', { skip: zones }, async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'retest-native-zone-'))
    const requests = new Map<ArrayBufferLike, MetadataProcessRequest>()
    const readings: { readonly args: readonly string[]; readonly text: string }[] = []
    const post = Worker.prototype.postMessage
    t.mock.method(Worker.prototype, 'postMessage', function (this: Worker, request: MetadataProcessRequest) {
      requests.set(request.output, request)
      return post.call(this, request)
    })
    const decode = TextDecoder.prototype.decode
    t.mock.method(TextDecoder.prototype, 'decode', function (this: TextDecoder, ...args: Parameters<TextDecoder['decode']>) {
      const text = decode.call(this, ...args)
      const input = args[0]
      const request = input !== undefined && ArrayBuffer.isView(input) ? requests.get(input.buffer) : undefined
      if (request !== undefined) {
        const control = new Int32Array(request.control)
        if (Atomics.load(control, 0) === metadataComplete && Atomics.load(control, 1) === metadataSuccess) readings.push({ args: request.args, text })
      }
      return text
    })
    const zone = process.env['TZ']
    let owned: OwnedProcess | undefined
    try {
      process.env['TZ'] = 'Etc/GMT+12'
      owned = await OwnedProcess.start({ command: '/bin/sleep', args: ['60'], logFile: join(folder, 'sleep.log'), environment: { TZ: 'Etc/GMT+12' } })
      const reference = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(owned.pid)], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC0' } })
      assert.equal(reference.status, 0)
      const expected = reference.stdout.trim().replace(/\s+/g, ' ')
      process.env['TZ'] = 'Etc/GMT-14'
      assert.deepEqual(await owned.stop(0), [])
      const kinds = new Set<string>()
      for (const reading of readings) {
        if (!reading.args.some((argument) => argument.includes('lstart'))) continue
        const row = reading.text.split('\n').find((line) => line.trim().startsWith(`${owned?.pid} `))
        if (row === undefined) continue
        const fields = row.trim().split(/\s+/)
        assert.equal(fields.slice(4, 9).join(' '), expected)
        kinds.add(reading.args.includes('-p') ? 'individual' : 'table')
      }
      assert.deepEqual([...kinds].sort(), ['individual', 'table'])
    } finally {
      if (zone === undefined) delete process.env['TZ']
      else process.env['TZ'] = zone
      if (owned !== undefined) await owned.stop(0)
      await rm(folder, { recursive: true, force: true })
    }
  })

  test('the native exit reader ends only its recorded real child using the UTC0 start', { skip: zones }, async () => {
    const child = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore', env: { TZ: 'Etc/GMT+12' } })
    const ended = once(child, 'exit')
    const zone = process.env['TZ']
    try {
      assert.ok(child.pid !== undefined)
      const read = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(child.pid)], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC0' } })
      assert.equal(read.status, 0)
      process.env['TZ'] = 'Etc/GMT-14'
      killRecordedNow([{ pid: child.pid, command: '/bin/sleep 60', startedAt: read.stdout.trim().replace(/\s+/g, ' ') }], systemTools)
      assert.equal(await Promise.race([ended.then(() => true), sleep(1000).then(() => false)]), true, 'the verified exit-hook signal ends its child')
      assert.equal(child.signalCode, 'SIGKILL')
    } finally {
      if (zone === undefined) delete process.env['TZ']
      else process.env['TZ'] = zone
      child.kill('SIGKILL')
      await ended
    }
  })
})

describe('process zone legacy records', () => {
  async function fixture(t: TestContext): Promise<{ root: string; pid: number; localStart: string; stop: () => Promise<void> }> {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'retest-zone-record-'))
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: { PATH: process.env['PATH'], TZ: 'Etc/GMT+12' }, stdio: 'ignore' })
    const ended = once(child, 'exit')
    const stop = async (): Promise<void> => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await ended
    }
    t.after(async () => {
      await stop()
      await rm(root, { recursive: true, force: true })
    })
    assert.ok(child.pid !== undefined)
    const reading = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(child.pid)], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'Etc/GMT+12' } })
    assert.equal(reading.status, 0)
    return { root, pid: child.pid, stop, localStart: reading.stdout.trim().replace(/\s+/g, ' ') }
  }

  test('a pre-change native folder owner cannot be mistaken for a gone live process', { skip: zones }, async (t) => {
    const { root, pid, localStart } = await fixture(t)
    const folder = join(root, 'retest-ios-legacy')
    await mkdir(folder)
    const original = JSON.stringify({ pid, startedAt: localStart })
    await writeFile(join(folder, 'retest-owner.json'), original)
    const report = await sweepOwnedFolders(systemTools, root)
    assert.deepEqual(report.removed, [])
    assert.equal(report.kept, 1)
    assert.match(report.problems.join(' '), /cannot confirm.*time zone/)
    assert.equal(await readFile(join(folder, 'retest-owner.json'), 'utf8'), original)
    process.kill(pid, 0)
  })

  test('a pre-change desktop record is refused and preserved before any start comparison', { skip: process.platform === 'darwin' ? false : 'the desktop kernel lock requires macOS' }, async (t) => {
    const { root, pid, localStart } = await fixture(t)
    const path = join(root, 'desktop.lock')
    const recordPath = join(root, 'desktop.json')
    const original = JSON.stringify({ pid, startedAt: new Date().toISOString(), holderStartedAt: localStart, holderCommand: 'node legacy-holder', runnerApps: [] })
    await writeFile(recordPath, original)
    const taken = await takeDesktopLock({ path, tools: systemTools })
    try {
      assert.equal(taken.ok, false)
      assert.match(taken.ok ? '' : taken.failure.message, /cannot confirm.*time zone/)
      assert.equal(await readFile(recordPath, 'utf8'), original)
      process.kill(pid, 0)
    } finally {
      if (taken.ok) await taken.lock.release()
    }
  })

  test('a pre-change media owner mark is unconfirmed even when its pid is live', { skip: zones }, async (t) => {
    const { pid, localStart } = await fixture(t)
    assert.equal(await processRuns({ pid, startedAt: localStart }), undefined)
    process.kill(pid, 0)
  })

  test('a live legacy install generation is refused by file and kept byte for byte, then replaced after whole-table absence', { skip: zones }, async (t) => {
    const { root, pid, localStart, stop } = await fixture(t)
    const path = join(root, 'install.lock')
    await mkdir(path)
    const original = JSON.stringify({ version: 1, token: 'legacy', pid, startedAt: localStart, command: 'node legacy-installer' })
    await writeFile(join(path, '1.json'), original)
    const taken = await takeInstallLock(path)
    try {
      assert.equal(taken.ok, false)
      const file = join(path, '1.json')
      assert.deepEqual(taken, { ok: false, message: `Retest cannot confirm the recorded start time zone in the install generation ${file}; pid ${pid} is present. Remove ${file} once no install of this build is running.` })
      assert.equal(await readFile(join(path, '1.json'), 'utf8'), original)
      process.kill(pid, 0)
    } finally {
      if (taken.ok) await taken.release()
    }
    await stop()
    const gone = await takeInstallLock(path)
    assert.ok(gone.ok, gone.ok ? '' : gone.message)
    if (gone.ok) await gone.release()
    assert.equal(await readFile(join(path, '1.json'), 'utf8'), original, 'the legacy generation stays while a new one replaces its ownership')
    assert.match(await readFile(join(path, '2.json'), 'utf8'), /"version":2/)
  })
})

describe('process zone metadata worker', () => {
  test('the metadata worker reads UTC0 even when a raw request asks for another zone', { skip: zones }, async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', env: { PATH: process.env['PATH'], TZ: 'Etc/GMT+12' } })
    const ended = once(child, 'exit')
    const worker = new Worker(process.env['RETEST_TIMEZONE_WORKER'] === undefined ? new URL('../../src/shared/metadata-process-worker.ts', import.meta.url) : new URL(process.env['RETEST_TIMEZONE_WORKER']), { execArgv: [] })
    try {
      assert.ok(child.pid !== undefined)
      const reference = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(child.pid)], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC0' } })
      assert.equal(reference.status, 0)
      for (const zone of ['Etc/GMT+12', 'Etc/GMT-14']) {
        const control = new Int32Array(new SharedArrayBuffer(12))
        const output = new SharedArrayBuffer(4 * 1024 * 1024)
        worker.postMessage({ command: '/bin/ps', args: ['-o', 'lstart=', '-p', String(child.pid)], environment: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: zone }, timeoutMs: 5000, control: control.buffer, output })
        const deadline = performance.now() + 6000
        while (Atomics.load(control, 0) !== metadataComplete) {
          assert.ok(performance.now() < deadline, 'the worker answers within its existing bound')
          const state = Atomics.load(control, 0)
          assert.ok(state === 0 || state === metadataRunning)
          const wait = Atomics.waitAsync(control, 0, state, deadline - performance.now())
          if (wait.async) await wait.value
        }
        assert.equal(Atomics.load(control, 1), metadataSuccess)
        const text = new TextDecoder().decode(new Uint8Array(output, 0, Atomics.load(control, 2)))
        assert.equal(text.trim(), reference.stdout.trim())
      }
    } finally {
      await worker.terminate()
      child.kill('SIGKILL')
      await ended
    }
  })
})
