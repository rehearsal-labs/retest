import type { ExitCode } from '../../src/protocol/events.ts'
import type { RunOptions } from '../../src/runner/contract.ts'
import type { WatchDirectory, WatchHandle } from '../../src/cli/watch.ts'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, test } from 'node:test'
import { CliError } from '../../src/cli/errors.ts'
import { watchRun, type WatchablePlan } from '../../src/cli/watch.ts'
import { chromium } from '../../src/config/define.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { fakeCli, loadedConfig, playing } from './cli-fixtures.ts'
import { browserPath, capture, file, passingRun, projectFolder } from './reporters-fixtures.ts'

describe('--record and --watch options', () => {
  const root = projectFolder()
  writeFileSync(join(root, 'examples', 'other.retest.ts'), '')

  test('--record sets recording options without a config and rejects unknown choices', async () => {
    for (const [value, expected] of [
      ['off', { record: false }],
      ['on', { record: true, keep: 'all' }],
      ['on-failure', { record: true, keep: 'failures' }],
    ] as const) {
      const fake = fakeCli({ cwd: root, runFiles: playing(passingRun(root)) })
      const code = await fake.cli(['run', file, '--browser', browserPath, '--record', value])
      assert.equal(code, 0, fake.stderr.text)
      assert.deepEqual(fake.runs[0]?.options.recording, expected)
    }

    const bad = fakeCli({ cwd: root, runFiles: playing(passingRun(root)) })
    assert.equal(await bad.cli(['run', file, '--browser', browserPath, '--record', 'on-fail']), 2)
    assert.match(bad.stderr.text, /--record must be off, on or on-failure, received "on-fail"\. Did you mean on-failure\?/)
    assert.equal(bad.runs.length, 0)
  })

  test('--record overrides a config recording block while preserving frame settings on enable and withholding on off', async () => {
    const configRoot = tempFolder('retest-record-config-')
    mkdirSync(join(configRoot, 'tests'), { recursive: true })
    writeFileSync(join(configRoot, 'retest.config.ts'), 'export default {}\n')
    writeFileSync(join(configRoot, 'tests', 'a.retest.ts'), '')
    const config = loadedConfig(configRoot, {
      apps: { web: chromium({ executablePath: browserPath }), admin: chromium({ executablePath: browserPath }) },
      defaultApp: 'web',
      recording: { record: true, apps: { web: false }, required: true, nativeWithholding: true, keep: 'all', fps: 15, size: { width: 640, height: 480 } },
    })

    const runWith = async (extra: string[]) => {
      const fake = fakeCli({ cwd: configRoot, config, runFiles: playing(passingRun(configRoot)) })
      const code = await fake.cli(['run', 'tests/a.retest.ts', ...extra])
      assert.equal(code, 0, fake.stderr.text)
      return fake.runs[0]?.options.recording
    }

    assert.equal(await runWith([]), undefined)
    assert.deepEqual(await runWith(['--record', 'off']), { nativeWithholding: true, record: false })
    assert.deepEqual(await runWith(['--record', 'on']), { nativeWithholding: true, fps: 15, size: { width: 640, height: 480 }, required: true, record: true, keep: 'all' })
    assert.deepEqual(await runWith(['--record', 'on-failure']), { nativeWithholding: true, fps: 15, size: { width: 640, height: 480 }, required: true, record: true, keep: 'failures' })
  })

  test('--watch rejects --output, and --keep rejects both --watch and --record', async () => {
    const fake = fakeCli({ cwd: root, runFiles: playing(passingRun(root)) })
    assert.equal(await fake.cli(['run', file, '--browser', browserPath, '--watch', '--output', 'out']), 2)
    assert.match(fake.stderr.text, /--watch runs more than once, so it cannot go with --output\./)
    assert.equal(fake.runs.length, 0)

    const withKeep = tempFolder('retest-keep-flags-')
    mkdirSync(join(withKeep, 'tests'), { recursive: true })
    writeFileSync(join(withKeep, 'retest.config.ts'), 'export default {}\n')
    writeFileSync(join(withKeep, 'tests', 'a.retest.ts'), '')
    const kept = fakeCli({ cwd: withKeep })
    assert.equal(await kept.cli(['run', 'tests/a.retest.ts:1', '--keep', '--watch', '--record', 'on']), 2)
    assert.match(kept.stderr.text, /cannot go with --watch or --record\./)
  })
})

describe('watchRun', () => {
  type FakeWatcher = {
    watch: WatchDirectory
    emitChange: (filename: string | null) => void
    emitError: (error: Error) => void
    closed: () => boolean
  }

  function createFakeWatcher(): FakeWatcher {
    const emitter = new EventEmitter()
    let listener: ((event: string, filename: string | Buffer | null) => void) | undefined
    let isClosed = false
    const watch: WatchDirectory = (_path, options, onChange) => {
      assert.deepEqual(options, { recursive: true })
      listener = onChange
      const handle: WatchHandle = {
        close: () => { isClosed = true },
        on: (event, handler) => { emitter.on(event, handler) },
      }
      return handle
    }
    return {
      watch,
      emitChange: (filename) => listener?.('change', filename),
      emitError: (error) => { emitter.emit('error', error) },
      closed: () => isClosed,
    }
  }

  function makeProject(): string {
    const cwd = tempFolder('retest-watch-unit-')
    mkdirSync(join(cwd, 'tests'), { recursive: true })
    mkdirSync(join(cwd, 'src'), { recursive: true })
    mkdirSync(join(cwd, '.retest', 'runs', 'old'), { recursive: true })
    mkdirSync(join(cwd, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(cwd, 'tests', 'a.retest.ts'), 'test("a")\n')
    writeFileSync(join(cwd, 'tests', 'b.retest.ts'), 'test("b")\n')
    writeFileSync(join(cwd, 'src', 'app.ts'), 'export const x = 1\n')
    writeFileSync(join(cwd, '.retest', 'runs', 'old', 'events.jsonl'), '')
    writeFileSync(join(cwd, 'node_modules', 'pkg', 'index.js'), '')
    return cwd
  }

  function basePlan(cwd: string, files: string[], signal: AbortSignal, selection?: RunOptions['selection']): WatchablePlan {
    return {
      runFolder: '.retest/runs/initial',
      options: {
        files,
        rootDir: cwd,
        apps: { kind: 'browser', browserName: 'chromium' },
        timeouts: defaultTimeouts,
        outputDir: join(cwd, '.retest/runs/initial'),
        headless: true,
        ...(selection === undefined ? {} : { selection }),
        signal,
      },
    }
  }

  function waitForCount(list: readonly unknown[], count: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + 3000
      const poll = (): void => {
        if (list.length >= count) resolve()
        else if (Date.now() > deadline) reject(new Error(`expected ${count} runs, saw ${list.length}`))
        else setTimeout(poll, 5)
      }
      poll()
    })
  }

  test('runs initial tests, reruns changed test file, reruns last chosen tests on non-test file change, and stops cleanly on q', async () => {
    const cwd = makeProject()
    const watcher = createFakeWatcher()
    const input = Object.assign(new PassThrough(), {
      isTTY: true,
      rawStates: [] as boolean[],
      setRawMode(mode: boolean) { this.rawStates.push(mode) },
    })
    const stderr = capture()
    const controller = new AbortController()
    const executed: WatchablePlan[] = []
    let clock = 1_700_000_000_000

    const done = watchRun({
      plan: basePlan(cwd, ['tests/a.retest.ts', 'tests/b.retest.ts'], controller.signal),
      dependencies: { cwd, stderr, signal: controller.signal },
      execute: async (plan): Promise<ExitCode> => { executed.push(plan); return 0 },
      input,
      watch: watcher.watch,
      debounceMs: 10,
      now: () => clock,
    })

    await waitForCount(executed, 1)
    assert.deepEqual(executed[0]?.options.files, ['tests/a.retest.ts', 'tests/b.retest.ts'])
    assert.match(stderr.text, /Watching for changes\. Press q or Ctrl\+C to stop\./)

    // Non-test file before any test file edit reruns all initial chosen tests.
    watcher.emitChange('src/app.ts')
    await waitForCount(executed, 2)
    assert.deepEqual(executed[1]?.options.files, ['tests/a.retest.ts', 'tests/b.retest.ts'])

    // Ignored paths (.retest, node_modules, directories, missing files) trigger nothing.
    watcher.emitChange('.retest/runs/old/events.jsonl')
    watcher.emitChange('node_modules/pkg/index.js')
    watcher.emitChange('tests')
    watcher.emitChange('tests/deleted.retest.ts')
    watcher.emitChange(null)
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(executed.length, 2)

    // Changed test file runs only that file and becomes the last chosen tests.
    watcher.emitChange('tests\\b.retest.ts')
    await waitForCount(executed, 3)
    assert.deepEqual(executed[2]?.options.files, ['tests/b.retest.ts'])
    assert.match(stderr.text, /Changed tests\/b\.retest\.ts\. Running again\./)

    // Next non-test file change reruns the last chosen tests (tests/b.retest.ts).
    watcher.emitChange('src/app.ts')
    await waitForCount(executed, 4)
    assert.deepEqual(executed[3]?.options.files, ['tests/b.retest.ts'])

    // Every run received a distinct outputDir even with a frozen clock.
    assert.equal(new Set(executed.map((run) => run.options.outputDir)).size, 4)

    input.write('q')
    assert.equal(await done, 0)
    assert.equal(watcher.closed(), true)
    assert.deepEqual(input.rawStates, [true, false])
    assert.equal(input.listenerCount('data'), 0)
  })

  test('narrows selection on test file changes and queues changes arriving during a run', async () => {
    const cwd = makeProject()
    const watcher = createFakeWatcher()
    const input = new PassThrough()
    const controller = new AbortController()
    const executed: WatchablePlan[] = []
    let releaseFirst: (() => void) | undefined

    const done = watchRun({
      plan: basePlan(cwd, ['tests/a.retest.ts'], controller.signal, {
        grep: 'saves',
        locations: [{ file: 'tests/a.retest.ts', line: 3 }],
        lastFailed: [{ testId: 'tests/a.retest.ts > saves', status: 'failed' }],
      }),
      dependencies: { cwd, stderr: capture(), signal: controller.signal },
      execute: async (plan): Promise<ExitCode> => {
        executed.push(plan)
        if (executed.length === 1) await new Promise<void>((r) => { releaseFirst = r })
        return 0
      },
      input,
      watch: watcher.watch,
      debounceMs: 5,
    })

    await waitForCount(executed, 1)
    assert.ok(executed[0]?.options.selection?.lastFailed !== undefined)
    // Edit a different test file while the first run is still running.
    watcher.emitChange('tests/b.retest.ts')
    await new Promise((r) => setTimeout(r, 20))
    releaseFirst?.()

    await waitForCount(executed, 2)
    assert.deepEqual(executed[1]?.options.files, ['tests/b.retest.ts'])
    assert.deepEqual(executed[1]?.options.selection, { grep: 'saves' })

    input.write('q')
    assert.equal(await done, 0)
  })

  test('stops an active run on q, handles Ctrl+C and SIGTERM exit codes, and surfaces watcher errors', async () => {
    const cwd = makeProject()

    // q during an active run aborts the run's signal and exits 0.
    const w1 = createFakeWatcher()
    const in1 = new PassThrough()
    const c1 = new AbortController()
    let sawAbort = false
    const run1 = watchRun({
      plan: basePlan(cwd, ['tests/a.retest.ts'], c1.signal),
      dependencies: { cwd, stderr: capture(), signal: c1.signal },
      execute: async (plan): Promise<ExitCode> => {
        await new Promise<void>((resolve) => {
          plan.options.signal.addEventListener('abort', () => { sawAbort = true; resolve() }, { once: true })
          in1.write('q')
        })
        return 130
      },
      input: in1,
      watch: w1.watch,
      debounceMs: 5,
    })
    assert.equal(await run1, 0)
    assert.equal(sawAbort, true)
    assert.equal(w1.closed(), true)

    // Ctrl+C (\u0003) triggers onInterrupt -> exit 130.
    const w2 = createFakeWatcher()
    const in2 = new PassThrough()
    const c2 = new AbortController()
    const run2 = watchRun({
      plan: basePlan(cwd, ['tests/a.retest.ts'], c2.signal),
      dependencies: { cwd, stderr: capture(), signal: c2.signal },
      execute: async (): Promise<ExitCode> => 0,
      input: in2,
      watch: w2.watch,
      debounceMs: 5,
      onInterrupt: () => c2.abort('SIGINT'),
    })
    await new Promise((r) => setTimeout(r, 15))
    in2.write('\u0003')
    assert.equal(await run2, 130)
    assert.equal(w2.closed(), true)

    // SIGTERM abort -> exit 143.
    const w3 = createFakeWatcher()
    const c3 = new AbortController()
    const run3 = watchRun({
      plan: basePlan(cwd, ['tests/a.retest.ts'], c3.signal),
      dependencies: { cwd, stderr: capture(), signal: c3.signal },
      execute: async (): Promise<ExitCode> => 0,
      input: new PassThrough(),
      watch: w3.watch,
      debounceMs: 5,
    })
    await new Promise((r) => setTimeout(r, 15))
    c3.abort('SIGTERM')
    assert.equal(await run3, 143)

    // Watcher error surfaces as CliError and closes watcher.
    const w4 = createFakeWatcher()
    const c4 = new AbortController()
    const run4 = watchRun({
      plan: basePlan(cwd, ['tests/a.retest.ts'], c4.signal),
      dependencies: { cwd, stderr: capture(), signal: c4.signal },
      execute: async (): Promise<ExitCode> => 0,
      input: new PassThrough(),
      watch: w4.watch,
      debounceMs: 5,
    })
    await new Promise((r) => setTimeout(r, 15))
    w4.emitError(new Error('watch failed'))
    await assert.rejects(run4, (error: unknown) => error instanceof CliError && error.message.includes('watch failed'))
    assert.equal(w4.closed(), true)
  })
})
