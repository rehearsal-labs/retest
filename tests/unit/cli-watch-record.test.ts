import type { ExitCode } from '../../src/protocol/events.ts'
import type { RunOptions } from '../../src/runner/contract.ts'
import type { WatchRunRequest } from '../../src/cli/watch.ts'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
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

type WatchDirectory = NonNullable<WatchRunRequest<WatchablePlan>['watch']>

describe('--record and --watch options', () => {
  const root = projectFolder()
  writeFileSync(join(root, 'examples', 'other.retest.ts'), '')

  test('--record preserves excluded apps, refuses off when required is true, and avoids "session" in help', async () => {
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

    const configRoot = tempFolder('retest-record-config-')
    mkdirSync(join(configRoot, 'tests'), { recursive: true })
    writeFileSync(join(configRoot, 'retest.config.ts'), 'export default {}\n')
    writeFileSync(join(configRoot, 'tests', 'a.retest.ts'), '')

    const optionalConfig = loadedConfig(configRoot, {
      apps: { web: chromium({ executablePath: browserPath }), admin: chromium({ executablePath: browserPath }) },
      defaultApp: 'web',
      recording: { record: true, apps: { admin: false }, required: false, nativeWithholding: true, keep: 'all', fps: 15, size: { width: 640, height: 480 } },
    })
    const runWith = async (config: typeof optionalConfig, extra: string[]) => {
      const fake = fakeCli({ cwd: configRoot, config, runFiles: playing(passingRun(configRoot)) })
      const code = await fake.cli(['run', 'tests/a.retest.ts', ...extra])
      return { code, recording: fake.runs[0]?.options.recording, stderr: fake.stderr.text, runs: fake.runs.length }
    }

    assert.deepEqual((await runWith(optionalConfig, [])).recording, undefined)
    assert.deepEqual((await runWith(optionalConfig, ['--record', 'off'])).recording, { nativeWithholding: true, record: false })
    assert.deepEqual((await runWith(optionalConfig, ['--record', 'on'])).recording, { nativeWithholding: true, fps: 15, size: { width: 640, height: 480 }, required: false, apps: { admin: false }, record: true, keep: 'all' })
    assert.deepEqual((await runWith(optionalConfig, ['--record', 'on-failure'])).recording, { nativeWithholding: true, fps: 15, size: { width: 640, height: 480 }, required: false, apps: { admin: false }, record: true, keep: 'failures' })

    const requiredConfig = loadedConfig(configRoot, {
      apps: { web: chromium({ executablePath: browserPath }), admin: chromium({ executablePath: browserPath }) },
      defaultApp: 'web',
      recording: { record: true, apps: { admin: false }, required: true, nativeWithholding: true, keep: 'all', fps: 15, size: { width: 640, height: 480 } },
    })
    const refused = await runWith(requiredConfig, ['--record', 'off'])
    assert.equal(refused.code, 2)
    assert.equal(refused.runs, 0)
    assert.match(refused.stderr, /--record off/)
    assert.match(refused.stderr, /recording\.required: true/)
    assert.match(refused.stderr, /Remove --record off, or set recording\.required to false\./)

    const help = fakeCli({ cwd: root })
    assert.equal(await help.cli(['help', 'run']), 0)
    const recordHelp = help.stdout.text.slice(help.stdout.text.indexOf('--record <when>'), help.stdout.text.indexOf('--watch'))
    assert.equal(recordHelp.includes('session'), false, recordHelp)
  })

  test('--watch rejects --output and --update-screenshots, and --keep rejects both --watch and --record', async () => {
    const out = fakeCli({ cwd: root, runFiles: playing(passingRun(root)) })
    assert.equal(await out.cli(['run', file, '--browser', browserPath, '--watch', '--output', 'out']), 2)
    assert.match(out.stderr.text, /--watch runs more than once, so it cannot go with --output\./)
    assert.equal(out.runs.length, 0)

    const shots = fakeCli({ cwd: root, runFiles: playing(passingRun(root)) })
    assert.equal(await shots.cli(['run', file, '--browser', browserPath, '--watch', '--update-screenshots']), 2)
    assert.match(shots.stderr.text, /--watch runs more than once, so it cannot go with --update-screenshots\./)
    assert.equal(shots.runs.length, 0)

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
      return {
        close: () => { isClosed = true },
        on: (event, handler) => { emitter.on(event, handler) },
      }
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
    mkdirSync(join(cwd, 'tests', '__screenshots__', 'a.retest.ts'), { recursive: true })
    mkdirSync(join(cwd, 'src'), { recursive: true })
    mkdirSync(join(cwd, 'runs', 'initial'), { recursive: true })
    mkdirSync(join(cwd, '.retest', 'runs', 'old'), { recursive: true })
    mkdirSync(join(cwd, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(cwd, 'retest.config.ts'), 'export default {}\n')
    writeFileSync(join(cwd, 'tests', 'a.retest.ts'), 'test("a")\n')
    writeFileSync(join(cwd, 'tests', 'b.retest.ts'), 'test("b")\n')
    writeFileSync(join(cwd, 'tests', '__screenshots__', 'a.retest.ts', 'home-chromium-darwin-arm64.png'), 'png')
    writeFileSync(join(cwd, 'src', 'app.ts'), 'export const x = 1\n')
    writeFileSync(join(cwd, 'app.log'), 'start\n')
    writeFileSync(join(cwd, 'runs', 'initial', 'result.json'), '{}')
    writeFileSync(join(cwd, '.retest', 'runs', 'old', 'events.jsonl'), '')
    writeFileSync(join(cwd, 'node_modules', 'pkg', 'index.js'), '')
    return cwd
  }

  function basePlan(
    cwd: string,
    files: string[],
    signal: AbortSignal,
    extra: { selection?: RunOptions['selection']; apps?: RunOptions['apps']; runFolder?: string } = {},
  ): WatchablePlan {
    const runFolder = extra.runFolder ?? '.retest/runs/initial'
    return {
      runFolder,
      options: {
        files,
        rootDir: cwd,
        apps: extra.apps ?? { kind: 'browser', browserName: 'chromium' },
        timeouts: defaultTimeouts,
        outputDir: join(cwd, runFolder),
        headless: true,
        ...(extra.selection === undefined ? {} : { selection: extra.selection }),
        signal,
      },
    }
  }

  function waitFor(condition: () => boolean, label: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + 3000
      const poll = (): void => {
        if (condition()) resolve()
        else if (Date.now() > deadline) reject(new Error(`timed out waiting for ${label}`))
        else setTimeout(poll, 5)
      }
      poll()
    })
  }

  test('reruns the first chosen tests with filters on any change, ignores own writes, handles config changes and deletions', async () => {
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
    const config = loadedConfig(cwd, { apps: { web: chromium({ executablePath: browserPath }) }, defaultApp: 'web' })

    const done = watchRun({
      plan: basePlan(cwd, ['tests/a.retest.ts', 'tests/b.retest.ts'], controller.signal, {
        selection: { grep: 'b saves' },
        apps: { kind: 'config', config, secrets: new Map() },
        runFolder: 'runs/initial',
      }),
      dependencies: { cwd, stderr, signal: controller.signal },
      execute: async (plan): Promise<ExitCode> => { executed.push(plan); return 0 },
      input,
      watch: watcher.watch,
      debounceMs: 5,
    })

    await waitFor(() => executed.length === 1 && stderr.text.includes('Watching for changes.'), 'initial run')
    assert.deepEqual(executed[0]?.options.files, ['tests/a.retest.ts', 'tests/b.retest.ts'])
    assert.deepEqual(executed[0]?.options.selection, { grep: 'b saves' })
    assert.match(stderr.text, /Watching for changes\. Press q or Ctrl\+C to stop\./)

    // Changing one test file still runs all first chosen tests with the same --grep filter.
    watcher.emitChange('tests\\a.retest.ts')
    await waitFor(() => executed.length === 2, 'second run after test file change')
    assert.deepEqual(executed[1]?.options.files, ['tests/a.retest.ts', 'tests/b.retest.ts'])
    assert.deepEqual(executed[1]?.options.selection, { grep: 'b saves' })
    assert.match(stderr.text, /Changed tests\/a\.retest\.ts\. Running the chosen tests again\./)

    // Ignored paths (dot folders, node_modules, baselines, own run folder, directories, deleted files, null) start nothing.
    watcher.emitChange('.retest/runs/old/events.jsonl')
    watcher.emitChange('node_modules/pkg/index.js')
    watcher.emitChange('tests/__screenshots__/a.retest.ts/home-chromium-darwin-arm64.png')
    watcher.emitChange('runs/initial/result.json')
    watcher.emitChange('tests')
    watcher.emitChange('tests/deleted.retest.ts')
    watcher.emitChange(null)
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(executed.length, 2)

    // Changed config file prints a notice and does not run.
    watcher.emitChange('retest.config.ts')
    await waitFor(() => stderr.text.includes('retest.config.ts changed.'), 'config change notice')
    assert.match(stderr.text, /retest\.config\.ts changed\. Press Ctrl\+C, then run retest run --watch again to use the new config\./)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(executed.length, 2)

    // Deleting all chosen test files never prints "Running the chosen tests again." and runs nothing.
    unlinkSync(join(cwd, 'tests', 'a.retest.ts'))
    unlinkSync(join(cwd, 'tests', 'b.retest.ts'))
    watcher.emitChange('tests/a.retest.ts')
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(executed.length, 2)
    watcher.emitChange('src/app.ts')
    await waitFor(() => stderr.text.includes('No chosen test file exists now'), 'missing chosen files notice')
    assert.equal(stderr.text.includes('Changed src/app.ts. Running the chosen tests again.'), false)
    assert.equal(executed.length, 2)

    input.write('q')
    assert.equal(await done, 0)
    assert.equal(watcher.closed(), true)
    assert.deepEqual(input.rawStates, [true, false])
    assert.equal(input.listenerCount('data'), 0)
  })

  test('ignores a path that changes during two runs in a row and shows the non-TTY waiting line', async () => {
    const cwd = makeProject()
    const watcher = createFakeWatcher()
    const input = new PassThrough()
    const stderr = capture()
    const controller = new AbortController()
    const executed: WatchablePlan[] = []

    const done = watchRun({
      plan: basePlan(cwd, ['tests/a.retest.ts'], controller.signal),
      dependencies: { cwd, stderr, signal: controller.signal },
      execute: async (plan): Promise<ExitCode> => {
        executed.push(plan)
        // Simulate the app writing app.log during every run.
        watcher.emitChange('app.log')
        await new Promise((r) => setTimeout(r, 15))
        return 0
      },
      input,
      watch: watcher.watch,
      debounceMs: 5,
    })

    await waitFor(() => stderr.text.includes('app.log changes during every run, so watch ignores it now.'), 'app.log ignored notice')
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(executed.length, 2)
    assert.match(stderr.text, /Watching for changes\. Stop with Ctrl\+C\./)
    assert.equal(stderr.text.includes('Press q'), false)

    // Later app.log changes do nothing and do not repeat the message; a user edit still runs once.
    watcher.emitChange('app.log')
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(executed.length, 2)

    watcher.emitChange('src/app.ts')
    await waitFor(() => executed.length === 3, 'user edit run')
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(executed.length, 3)
    assert.equal(stderr.text.split('app.log changes during every run, so watch ignores it now.').length - 1, 1)

    input.write('q')
    assert.equal(await done, 0)
  })

  test('exits with run code on q during a run or after a failed run, handles signals, and explains ENOSPC/EMFILE', async () => {
    const cwd = makeProject()

    // q during an active run aborts the run and exits with that run's own exit code (130).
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
    assert.equal(await run1, 130)
    assert.equal(sawAbort, true)
    assert.equal(w1.closed(), true)

    // q while idle after a failed run exits with that failed run's exit code (1).
    const wFail = createFakeWatcher()
    const inFail = new PassThrough()
    const cFail = new AbortController()
    const errFail = capture()
    const runFail = watchRun({
      plan: basePlan(cwd, ['tests/a.retest.ts'], cFail.signal),
      dependencies: { cwd, stderr: errFail, signal: cFail.signal },
      execute: async (): Promise<ExitCode> => 1,
      input: inFail,
      watch: wFail.watch,
      debounceMs: 5,
    })
    await waitFor(() => errFail.text.includes('Watching for changes.'), 'idle after failed run')
    inFail.write('q')
    assert.equal(await runFail, 1)

    // Ctrl+C (\u0003) -> 130; SIGTERM -> 143.
    const w2 = createFakeWatcher()
    const in2 = new PassThrough()
    const c2 = new AbortController()
    const err2 = capture()
    const run2 = watchRun({
      plan: basePlan(cwd, ['tests/a.retest.ts'], c2.signal),
      dependencies: { cwd, stderr: err2, signal: c2.signal },
      execute: async (): Promise<ExitCode> => 0,
      input: in2,
      watch: w2.watch,
      debounceMs: 5,
      onInterrupt: () => c2.abort('SIGINT'),
    })
    await waitFor(() => err2.text.includes('Watching for changes.'), 'idle before Ctrl+C')
    in2.write('\u0003')
    assert.equal(await run2, 130)

    const w3 = createFakeWatcher()
    const c3 = new AbortController()
    const err3 = capture()
    const run3 = watchRun({
      plan: basePlan(cwd, ['tests/a.retest.ts'], c3.signal),
      dependencies: { cwd, stderr: err3, signal: c3.signal },
      execute: async (): Promise<ExitCode> => 0,
      input: new PassThrough(),
      watch: w3.watch,
      debounceMs: 5,
    })
    await waitFor(() => err3.text.includes('Watching for changes.'), 'idle before SIGTERM')
    c3.abort('SIGTERM')
    assert.equal(await run3, 143)

    // Watcher ENOSPC and EMFILE errors name the watched-folder limit rather than permissions.
    for (const code of ['ENOSPC', 'EMFILE'] as const) {
      const controller = new AbortController()
      await assert.rejects(
        watchRun({
          plan: basePlan(cwd, ['tests/a.retest.ts'], controller.signal),
          dependencies: { cwd, stderr: capture(), signal: controller.signal },
          execute: async (): Promise<ExitCode> => 0,
          input: new PassThrough(),
          watch: () => { throw Object.assign(new Error(`${code}: limit`), { code }) },
        }),
        (error: unknown) => error instanceof CliError && error.message.includes(`watched folders (${code})`) && !error.message.includes('permissions'),
      )
    }

    // Generic async watcher error surfaces as CliError and closes watcher.
    const w4 = createFakeWatcher()
    const c4 = new AbortController()
    const err4 = capture()
    const run4 = watchRun({
      plan: basePlan(cwd, ['tests/a.retest.ts'], c4.signal),
      dependencies: { cwd, stderr: err4, signal: c4.signal },
      execute: async (): Promise<ExitCode> => 0,
      input: new PassThrough(),
      watch: w4.watch,
      debounceMs: 5,
    })
    await waitFor(() => err4.text.includes('Watching for changes.'), 'idle before error')
    w4.emitError(new Error('watch failed'))
    await assert.rejects(run4, (error: unknown) => error instanceof CliError && error.message.includes('watch failed'))
    assert.equal(w4.closed(), true)
  })
})
