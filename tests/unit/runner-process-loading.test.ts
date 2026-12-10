import type { ResolveFnOutput, ResolveHookContext } from 'node:module'
import type { ChildOutput } from '../../src/runner/contract.ts'
import type { FileProcessEnd } from '../../src/runner/process-failures.ts'
import type { ClosedProcess, ProcessEvent } from '../../src/runner/test-file-process.ts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { promisify } from 'node:util'
import { transformTypeScript } from '../../src/loader/transform.ts'
import { failure } from '../../src/protocol/failures.ts'
import { isArray } from '../../src/protocol/schema.ts'
import { newAttemptId } from '../../src/runner/attempt-id.ts'
import { bounded } from '../../src/runner/bounded.ts'
import { loadTests } from '../../src/runner/load-tests.ts'
import { exportedSpecifiers, ownPackageResolver } from '../../src/runner/own-package.ts'
import { endedAfterFinishing, fileProcessFailure, reportedErrors } from '../../src/runner/process-failures.ts'
import { runFilesWith } from '../../src/runner/run.ts'
import { conditionArguments, endedCleanly, testFileEnvironment, TestFileProcess, unaskedFinished } from '../../src/runner/test-file-process.ts'
import { foldCase, withoutVariables } from '../../src/shared/environment.ts'
import { describeExit } from '../../src/shared/process-exit.ts'
import { fakeLauncher } from '../support/fake-browser.ts'
import { unixOnly } from '../support/platform-skip.ts'
import { runProject, tempProject } from '../support/project.ts'
import { isRunning, newRunFolder, quickTimeouts, rootDir, runSupportFiles, supportFile } from '../support/run-harness.ts'
import { tempFolder } from '../support/temp-folder.ts'

describe('test file processes', () => {
  // What a Windows test file's process is given empty when its environment leaves these out: every name libuv copies but
  // Windows' own folder, and `named` aside.
  function emptiedOnWindows(named: readonly string[]): Record<string, string> {
    const copied = ['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'PATH', 'TEMP', 'USERDOMAIN', 'USERNAME', 'USERPROFILE']
    return Object.fromEntries(copied.filter((name) => !named.includes(name)).map((name) => [name, '']))
  }

  describe('conditionArguments', () => {
    test('keeps --conditions in each of its forms and drops everything else', () => {
      assert.deepEqual(
        conditionArguments(['--test', '--conditions=retest-source', '-C', 'dev', '--conditions', 'other', '-C=last', '--inspect']),
        ['--conditions=retest-source', '-C', 'dev', '--conditions', 'other', '-C=last'],
      )
      assert.deepEqual(conditionArguments(['--conditions']), [])
      assert.deepEqual(conditionArguments([]), [])
    })
  })

  describe('testFileEnvironment', () => {
    // NODE_COMPILE_CACHE turns Node's compile cache on as a process starts, before child.ts could keep it off on Windows.
    test("leaves NODE_COMPILE_CACHE out of a test file's environment on Windows only, with the hidden variables", () => {
      const environment = { Node_Compile_Cache: 'C:\\cache', PATH: 'C:\\Windows', RETEST_PASSWORD: 'hunter2' }
      assert.deepEqual(testFileEnvironment({ environment, hiddenVariables: ['RETEST_PASSWORD'] }, 'win32'), { PATH: 'C:\\Windows', ...emptiedOnWindows(['PATH']) })
      assert.deepEqual(testFileEnvironment({ environment }, 'win32'), { PATH: 'C:\\Windows', RETEST_PASSWORD: 'hunter2', ...emptiedOnWindows(['PATH']) })
      for (const platform of ['darwin', 'linux'] as const) {
        assert.deepEqual(testFileEnvironment({ environment: { NODE_COMPILE_CACHE: '/cache', RETEST_PASSWORD: 'hunter2' }, hiddenVariables: ['RETEST_PASSWORD'] }, platform), { NODE_COMPILE_CACHE: '/cache' })
      }
    })

    // libuv gives a Windows process its parent's value of a few variables its environment leaves out.
    test('on Windows a variable libuv would copy from Retest is given empty when the environment leaves it out or it is hidden', () => {
      const given = testFileEnvironment({ environment: { LINE_SEES: 'the test environment' } }, 'win32')
      assert.deepEqual(given, { LINE_SEES: 'the test environment', ...emptiedOnWindows([]) }, "the test's environment is the whole of it: PATH, TEMP and the user's names are empty, Windows' own folder left to Windows")
      const own = { Path: 'C:\\Windows', USERNAME: 'ada', SystemRoot: 'C:\\Windows' }
      const hidden = testFileEnvironment({ environment: own, hiddenVariables: ['username', 'SYSTEMROOT'] }, 'win32')
      assert.equal(hidden['USERNAME'], '', 'a hidden name libuv would copy is given empty, so it stays hidden')
      assert.equal(hidden['SYSTEMROOT'], '', "even Windows' own folder, when a config hides it")
      assert.equal(hidden['Path'], 'C:\\Windows')
      const inherited = testFileEnvironment({ hiddenVariables: ['USERNAME'] }, 'win32')
      assert.equal(inherited['USERNAME'], '', "this process's own environment hides the same name")
      assert.deepEqual(testFileEnvironment({ environment: { LINE_SEES: 'x' } }, 'linux'), { LINE_SEES: 'x' }, 'elsewhere nothing is added')
    })
  })

  describe('waiting', () => {
    test('bounded waits for work, a timeout or a stop, whichever comes first', async () => {
      assert.deepEqual(await bounded(Promise.resolve(3), 1000), { status: 'done', value: 3 })
      const error = new Error('no')
      assert.deepEqual(await bounded(Promise.reject(error), 1000), { status: 'failed', error })
      assert.deepEqual(await bounded(new Promise(() => {}), 10), { status: 'timed_out' })
      assert.deepEqual(await bounded(new Promise(() => {}), 1000, Promise.resolve()), { status: 'stopped' })
    })

    test('describes how a process ended', () => {
      assert.equal(describeExit({ code: 1, signal: null }), 'exit code 1')
      assert.equal(describeExit({ code: null, signal: 'SIGKILL' }), 'signal SIGKILL')
      assert.equal(describeExit({ code: null, signal: null }), 'exit code unknown')
      assert.equal(endedCleanly({ code: 0, signal: null }), true)
      assert.equal(endedCleanly({ code: 1, signal: null }), false)
      assert.equal(endedCleanly({ code: null, signal: 'SIGTERM' }), false)
    })
  })

  describe('TestFileProcess', () => {
    test('closes when asked and is gone afterwards', async () => {
      const child = TestFileProcess.spawn()
      const pid = child.pid
      assert.ok(pid !== undefined)
      const closed = await child.close(1000)
      assert.deepEqual(closed, { exit: { code: 0, signal: null }, forced: false, finished: true })
      assert.equal(child.alive, false)
      assert.equal(child.killed, false)
      assert.equal(isRunning(pid), false)
    })

    test('a killed process reports its signal, and sending to it afterwards does nothing', async () => {
      const events: string[] = []
      const child = TestFileProcess.spawn()
      child.listen((event) => events.push(event.kind))
      const exit = await child.kill()
      assert.deepEqual(exit, { code: null, signal: 'SIGKILL' })
      assert.equal(child.killed, true)
      child.send({ type: 'close' })
      assert.deepEqual(events, ['exit'])
      assert.deepEqual(await child.close(1000), { exit, forced: false, finished: false })
    })

    test('an error thrown while no test runs is kept, and has arrived once the process has closed', async () => {
      const file = supportFile('after-load-error.retest.ts')
      const child = TestFileProcess.spawn({ onOutput: () => undefined })
      const loaded = await loadTests(child, { file, rootDir, timeoutMs: 5000 })
      assert.equal(loaded.ok, true)
      const kinds: string[] = []
      child.listen((event) => kinds.push(event.kind))
      const exit = await child.closed
      assert.deepEqual(exit, { code: 1, signal: null })
      assert.deepEqual(child.errors, [
        { class: 'test_error', message: 'Error: thrown after the file loaded', location: { file, line: 4, column: 9 } },
      ])
      assert.deepEqual(kinds, ['exit'], 'the error is not a message for whoever listens')
      assert.equal(child.killed, false)
    })

    test('a process too busy to close is killed after the grace period, and says so', async () => {
      const file = supportFile('busy-after-load.retest.ts')
      const busy = Promise.withResolvers<void>()
      const child = TestFileProcess.spawn({
        onOutput: (_stream, text) => {
          if (text.includes('busy')) busy.resolve()
        },
      })
      assert.equal((await loadTests(child, { file, rootDir, timeoutMs: 5000 })).ok, true)
      await busy.promise
      const closed = await child.close(200)
      assert.deepEqual(closed, { exit: { code: null, signal: 'SIGKILL' }, forced: true, finished: false })
      assert.equal(child.killed, true)
    })

    test('closes a bounded time after it exits, though a process it started still holds its output pipes', { skip: unixOnly("on Windows Node puts a child's own children in a job that ends with it, so none outlives the test file to hold its pipes") }, async () => {
      const file = supportFile('grandchild.retest.ts')
      const output: string[] = []
      const child = TestFileProcess.spawn({ onOutput: (_stream, text) => output.push(text) })
      assert.equal((await loadTests(child, { file, rootDir, timeoutMs: 5000 })).ok, true)
      const pid = Number(/grandchild pid (\d+)/.exec(output.join(''))?.[1])
      assert.ok(Number.isInteger(pid) && isRunning(pid), 'the test file started a process of its own')
      try {
        const startedAt = Date.now()
        const closed = await child.close(1000)
        assert.deepEqual(closed, { exit: { code: 0, signal: null }, forced: false, finished: true })
        assert.ok(Date.now() - startedAt < 2500, `closed in ${Date.now() - startedAt} ms while the grandchild still ran`)
        assert.equal(isRunning(pid), true, "the grandchild is not Retest's to end")
      } finally {
        process.kill(pid, 'SIGKILL')
      }
    })

    test('a process that said it had finished after the request to close is known to have, however it then ended', async () => {
      const file = supportFile('dies-after-finishing.retest.ts')
      const child = TestFileProcess.spawn({ onOutput: () => undefined })
      assert.equal((await loadTests(child, { file, rootDir, timeoutMs: 5000 })).ok, true)
      const kinds: string[] = []
      child.listen((event) => kinds.push(event.kind))
      const closed = await child.close(1000)
      assert.deepEqual([closed.forced, closed.finished, endedCleanly(closed.exit), child.killed], [false, true, false, false], describeExit(closed.exit))
      assert.deepEqual(kinds, ['exit'], 'the answer is not a message for whoever listens')
    })

    test('a finished that comes before the request to close is an invalid event, and is not kept', async () => {
      const file = supportFile('finishes-early.retest.ts')
      const child = TestFileProcess.spawn({ onOutput: () => undefined })
      const events: ProcessEvent[] = []
      const collected = Promise.withResolvers<void>()
      child.listen((event) => {
        events.push(event)
        if (event.kind === 'exit' || (event.kind === 'message' && event.message.type === 'collected')) collected.resolve()
      })
      child.send({ type: 'collect', file, rootDir })
      await collected.promise
      const closed = await child.close(1000)
      assert.deepEqual(events.slice(0, 2).map((event) => (event.kind === 'message' ? event.message.type : event)), [{ kind: 'invalid', problem: unaskedFinished }, 'collected'])
      assert.deepEqual([closed.forced, closed.finished, endedCleanly(closed.exit), child.killed], [false, false, false, false], 'it ended on the request to close, before it said it had finished')
    })

    test('an abort or an answer with no test running changes nothing', async () => {
      const output: string[] = []
      const child = TestFileProcess.spawn({ onOutput: (_stream, text) => output.push(text) })
      const kinds: string[] = []
      child.listen((event) => kinds.push(event.kind))
      child.send({ type: 'abort', reason: 'nothing is running' })
      child.send({ type: 'command-result', id: 3, result: { ok: true, kind: 'click' } })
      await new Promise((resolve) => setTimeout(resolve, 100))
      assert.equal(child.alive, true)
      const { exit } = await child.close(1000)
      assert.equal(exit.code, 0)
      assert.deepEqual(kinds, ['exit'])
      assert.deepEqual(output, [])
    })
  })

  describe('newAttemptId', () => {
    test('is ten random lowercase letters and digits', () => {
      const ids = Array.from({ length: 1000 }, () => newAttemptId())
      for (const id of ids) assert.match(id, /^[a-z0-9]{10}$/)
      assert.equal(new Set(ids).size, ids.length)
      const characters = new Set(ids.join(''))
      assert.ok(characters.size > 30, `only ${characters.size} different characters appeared`)
    })
  })
})

describe('process failures', () => {
  const file = 'a.retest.ts'
  const clean: FileProcessEnd = { file, closed: { exit: { code: 0, signal: null }, forced: false, finished: true }, errors: [], killed: false, exitRecorded: false }
  const late = failure('test_error', 'Error: late', { file, line: 4, column: 9 })
  const killedExit: ClosedProcess = { exit: { code: null, signal: 'SIGKILL' }, forced: false, finished: false }
  const crashedAfterFinishing: ClosedProcess = { exit: { code: 3221226505, signal: null }, forced: false, finished: true }

  describe('fileProcessFailure', () => {
    test('a process that closed cleanly after its tests leaves the file without a failure', () => {
      assert.equal(fileProcessFailure(clean), undefined)
    })

    test('every error reported while no test ran fails the file, first one leading, at its own location', () => {
      const second = failure('test_error', 'Error: later')
      const problem = fileProcessFailure({ ...clean, closed: { exit: { code: 1, signal: null }, forced: false, finished: false }, errors: [late, second] })
      assert.deepEqual(problem, {
        class: 'test_error',
        message: 'a.retest.ts threw an error while no test was running: Error: late',
        location: late.location,
        details: { also: 'test_error: a.retest.ts threw an error while no test was running: Error: later' },
      })
    })

    test('a reported error is kept even when a test already records how the process ended', () => {
      assert.equal(fileProcessFailure({ ...clean, errors: [late], exitRecorded: true, killed: true })?.location, late.location)
    })

    test('an exit code or a signal nobody explains fails the file', () => {
      assert.deepEqual(fileProcessFailure({ ...clean, closed: { exit: { code: 3, signal: null }, forced: false, finished: false } }), {
        class: 'test_error',
        message: 'The process for a.retest.ts ended with exit code 3 while no test was running.',
      })
      assert.equal(
        fileProcessFailure({ ...clean, closed: killedExit })?.message,
        'The process for a.retest.ts ended with signal SIGKILL while no test was running.',
      )
    })

    test('a process that did not close when asked, and had not said it had finished, fails the file', () => {
      const forced: FileProcessEnd = { ...clean, closed: { ...killedExit, forced: true }, killed: true }
      assert.deepEqual(fileProcessFailure(forced), {
        class: 'test_error',
        message: 'The process for a.retest.ts did not close within 1000 ms of being asked to, so Retest ended it.',
      })
    })

    test('an ending Retest caused, or a test already records, adds nothing', () => {
      assert.equal(fileProcessFailure({ ...clean, closed: killedExit, killed: true }), undefined)
      assert.equal(fileProcessFailure({ ...clean, closed: { exit: { code: 1, signal: null }, forced: false, finished: false }, exitRecorded: true }), undefined)
    })

    test('a process that ended badly after it said it had finished leaves the file without a failure, whatever the ending', () => {
      assert.equal(fileProcessFailure({ ...clean, closed: crashedAfterFinishing }), undefined)
      assert.equal(fileProcessFailure({ ...clean, closed: { ...killedExit, finished: true } }), undefined)
      assert.equal(fileProcessFailure({ ...clean, closed: { exit: { code: null, signal: 'SIGABRT' }, forced: false, finished: true } }), undefined)
    })

    test('the same ending before the process said it had finished fails the file as it always has', () => {
      assert.deepEqual(fileProcessFailure({ ...clean, closed: { ...crashedAfterFinishing, finished: false } }), {
        class: 'test_error',
        message: 'The process for a.retest.ts ended with exit code 3221226505 while no test was running.',
      })
    })

    test('errors the process reported still fail the file, though it said it had finished', () => {
      const problem = fileProcessFailure({ ...clean, closed: crashedAfterFinishing, errors: [late] })
      assert.deepEqual(problem, { class: 'test_error', message: 'a.retest.ts threw an error while no test was running: Error: late', location: late.location })
    })

    test('a process that said it had finished and then had not exited when Retest ended it leaves the file without a failure', () => {
      const forced: FileProcessEnd = { ...clean, closed: { ...killedExit, forced: true, finished: true }, killed: true }
      assert.equal(fileProcessFailure(forced), undefined)
    })

    test('errors the process reported still fail the file when Retest ended it after it said it had finished', () => {
      const forced: FileProcessEnd = { ...clean, closed: { ...killedExit, forced: true, finished: true }, killed: true, errors: [late] }
      assert.deepEqual(fileProcessFailure(forced), { class: 'test_error', message: 'a.retest.ts threw an error while no test was running: Error: late', location: late.location })
    })
  })

  describe('endedAfterFinishing', () => {
    test('names how a process ended badly after it said it had finished', () => {
      assert.equal(
        endedAfterFinishing({ ...clean, closed: crashedAfterFinishing }),
        'The process ended with exit code 3221226505 after it had finished its work. No test was running, so nothing fails.',
      )
      assert.equal(
        endedAfterFinishing({ ...clean, closed: { ...killedExit, finished: true } }),
        'The process ended with signal SIGKILL after it had finished its work. No test was running, so nothing fails.',
      )
    })

    test('names a process that had finished and had not exited when Retest ended it', () => {
      assert.equal(
        endedAfterFinishing({ ...clean, closed: { ...killedExit, forced: true, finished: true }, killed: true }),
        'The process had finished its work but had not exited within 1000 ms of being asked to close, so Retest ended it. No test was running, so nothing fails.',
      )
    })

    test('says nothing of a clean ending, an ending before the process said it had finished, or one that fails the file or Retest caused', () => {
      assert.equal(endedAfterFinishing(clean), undefined)
      assert.equal(endedAfterFinishing({ ...clean, closed: { ...crashedAfterFinishing, finished: false } }), undefined)
      assert.equal(endedAfterFinishing({ ...clean, closed: crashedAfterFinishing, errors: [late] }), undefined)
      assert.equal(endedAfterFinishing({ ...clean, closed: { ...killedExit, forced: true, finished: false }, killed: true }), undefined)
      assert.equal(endedAfterFinishing({ ...clean, closed: { ...killedExit, forced: true, finished: true }, killed: true, errors: [late] }), undefined)
      assert.equal(endedAfterFinishing({ ...clean, closed: { ...killedExit, finished: true }, killed: true }), undefined)
      assert.equal(endedAfterFinishing({ ...clean, closed: crashedAfterFinishing, exitRecorded: true }), undefined)
    })
  })

  describe('reportedErrors', () => {
    test('names the file and keeps each error in order', () => {
      assert.deepEqual(
        reportedErrors(file, [late]).map((problem) => problem.message),
        ['a.retest.ts threw an error while no test was running: Error: late'],
      )
      assert.deepEqual(reportedErrors(file, []), [])
    })
  })
})

describe('the test environment and variable hiding', () => {
  const hostVariable = 'RETEST_UNIT_HOST_TOKEN'
  const secretVariable = 'RETEST_UNIT_ENV_SECRET'
  const systemVariables = new Set<string>()

  before(async () => {
    // A fresh Node process with an empty supplied environment shows only variables the runtime or OS creates, such as
    // CoreFoundation's encoding on macOS and libuv's io_uring setting under Linux container restrictions.
    const { stdout } = await promisify(execFile)(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env)))'], { env: {}, timeout: 5000 })
    const names: unknown = JSON.parse(stdout)
    assert.ok(isArray(names))
    for (const name of names) {
      assert.equal(typeof name, 'string')
      if (typeof name === 'string') systemVariables.add(name)
    }
    process.env[hostVariable] = 'host-only-4417'
    process.env[secretVariable] = 'secret-value-8812'
  })
  after(() => {
    delete process.env[hostVariable]
    delete process.env[secretVariable]
  })

  // The names the test printed, from its line of output.
  function printed(output: readonly ChildOutput[]): string[] {
    const match = /environment (\[.*\])/.exec(output.map((chunk) => chunk.text).join(''))
    assert.ok(match?.[1] !== undefined, 'the test printed its environment')
    const names: unknown = JSON.parse(match[1])
    assert.ok(isArray(names))
    return names.flatMap((name) => (typeof name === 'string' && !systemVariables.has(name) ? [name] : []))
  }

  describe('the test environment', () => {
    test("with testEnvironment, the test process gets exactly those variables and nothing of the parent; without it, the parent's", async () => {
      const given = await runSupportFiles(['environment.retest.ts'], { testEnvironment: { RETEST_CANARY: 'visible', LANG: 'C' }, strict: false })
      assert.equal(given.result.exitCode, 0)
      assert.deepEqual(printed(given.output), ['LANG', 'RETEST_CANARY'])
      const inherited = await runSupportFiles(['environment.retest.ts'])
      assert.ok(printed(inherited.output).includes(hostVariable))
    })

    test('a variable an env secret reads is hidden from the test process, even when testEnvironment holds it', async () => {
      const root = tempProject({
        'retest.config.ts': `import { chromium, defineConfig, env } from 'retest'
export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }) },
  secrets: { token: env('${secretVariable}') },
})
`,
        'tests/environment.retest.ts': `import { expect, test } from 'retest'
test('prints its environment', () => {
  console.log(\`environment \${JSON.stringify(Object.keys(process.env).sort())}\`)
  expect(true).toBe(true)
})
`,
      })
      const record = await runProject(root, {
      strict: false,
        files: ['tests/environment.retest.ts'],
        env: { [secretVariable]: 'secret-value-8812' },
        testEnvironment: { [secretVariable]: 'secret-value-8812', RETEST_CANARY: 'visible' },
      })
      assert.equal(record.result.exitCode, 0)
      assert.deepEqual(printed(record.output), ['RETEST_CANARY'])
    })

    test('on Windows a variable an env secret reads is hidden whatever the case of its name; elsewhere another case is another variable', async () => {
      const otherCase = 'Retest_Unit_Env_Secret'
      const root = tempProject({
        'retest.config.ts': `import { chromium, defineConfig, env } from 'retest'
export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }) },
  secrets: { token: env('${secretVariable}') },
})
`,
        'tests/environment.retest.ts': `import { expect, test } from 'retest'
test('prints its environment', () => {
  console.log(\`environment \${JSON.stringify(Object.keys(process.env).sort())}\`)
  expect(true).toBe(true)
})
`,
      })
      const record = await runProject(root, {
      strict: false,
        files: ['tests/environment.retest.ts'],
        env: { [secretVariable]: 'secret-value-8812' },
        testEnvironment: { [otherCase]: 'secret-value-8812', RETEST_CANARY: 'visible' },
      })
      assert.equal(record.result.exitCode, 0)
      assert.deepEqual(printed(record.output), process.platform === 'win32' ? ['RETEST_CANARY'] : ['RETEST_CANARY', otherCase])
    })
  })

  describe('withoutVariables', () => {
    const environment = { Path: 'C:\\Windows', TEMP: 'C:\\Temp', Retest_Password: 'hunter2', RETEST_CANARY: 'visible' }

    test('on Windows takes a hidden name as one name in every case, as Windows does: Path is PATH', () => {
      assert.deepEqual(withoutVariables(environment, ['PATH', 'RETEST_PASSWORD'], 'win32'), { TEMP: 'C:\\Temp', RETEST_CANARY: 'visible' })
      assert.deepEqual(withoutVariables(environment, ['retest_canary'], 'win32'), { Path: 'C:\\Windows', TEMP: 'C:\\Temp', Retest_Password: 'hunter2' })
    })

    test('on macOS and Linux takes a hidden name exactly, as they do: Path is not PATH', () => {
      for (const platform of ['darwin', 'linux'] as const) {
        assert.deepEqual(withoutVariables(environment, ['PATH', 'RETEST_PASSWORD'], platform), environment)
        assert.deepEqual(withoutVariables(environment, ['Path', 'Retest_Password'], platform), { TEMP: 'C:\\Temp', RETEST_CANARY: 'visible' })
      }
      assert.deepEqual(withoutVariables(environment, undefined, 'win32'), environment)
    })

    // Windows compares a name character by character; a character whose upper case is two, as ß is SS, stays one.
    test('on Windows folds each character to one character, so straße is not STRASSE but is STRAßE', () => {
      assert.equal(foldCase('straße'), 'STRAßE')
      assert.equal(foldCase('ﬁle'), 'ﬁLE')
      assert.deepEqual(withoutVariables({ straße: 'kept' }, ['STRASSE'], 'win32'), { straße: 'kept' })
      assert.deepEqual(withoutVariables({ straße: 'hidden' }, ['STRAßE'], 'win32'), {})
    })
  })
})

describe('own-package resolve hook', () => {
  const name = 'retest'

  // Imports the package by name and by one of its subpaths, as a host's generated test does.
  const testFile = `import { expect, test } from '${name}'
import { testId } from '${name}/protocol'

test('loads the running copy', async ({ page }) => {
  await page.goto('/')
  expect(testId('a.retest.ts', 'x')).toBe('a.retest.ts > x')
  await expect(page.getByTestId('save-task')).toBeVisible()
})
`

  // A copy of Retest that is not the one running: it registers nothing, and says so if a test file uses it.
  const otherCopy = {
    'package.json': JSON.stringify({ name, type: 'module', exports: { '.': './index.js' } }),
    'index.js': `export function test() { throw new Error('This is another copy of Retest.') }\nexport const expect = test\n`,
  }

  function write(root: string, files: Readonly<Record<string, string>>): void {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
  }

  async function runIn(root: string) {
    const { launch } = fakeLauncher()
    const output: ChildOutput[] = []
    const result = await runFilesWith(
      {
        files: ['a.retest.ts'],
        rootDir: root,
        apps: { kind: 'browser', browserPath: '/fake/chromium', baseUrl: 'http://127.0.0.1:4173' },
        timeouts: quickTimeouts,
        outputDir: newRunFolder(),
        headless: true,
        signal: new AbortController().signal,
        lastRunFile: false,
        onOutput: (chunk) => void output.push(chunk),
      },
      [],
      launch,
    )
    return { result, output }
  }

  // Whether any folder from `folder` up holds a node_modules, where Node would look for the package.
  function nodeModulesAbove(folder: string): boolean {
    for (let current = folder; ; current = dirname(current)) {
      if (existsSync(join(current, 'node_modules'))) return true
      if (dirname(current) === current) return false
    }
  }

  describe('the test process resolves Retest to the copy that runs it', () => {
    test('a test file in a folder with no node_modules collects and runs, and its process prints nothing of its own', async () => {
      const root = tempFolder('no-modules-')
      write(root, { 'a.retest.ts': testFile })
      assert.equal(nodeModulesAbove(root), false, 'nothing up the tree could give the package')
      const { result, output } = await runIn(root)
      assert.deepEqual([result.exitCode, result.files[0]?.collection, result.files[0]?.tests.map((entry) => entry.status)], [0, 'ok', ['passed']])
      assert.deepEqual(output, [], 'no warning or anything else on stdout or stderr')
    })

    test('a test file beside another copy gets the running copy, by name and by subpath', async () => {
      const root = tempFolder('other-copy-')
      write(root, { 'a.retest.ts': testFile, ...Object.fromEntries(Object.entries(otherCopy).map(([path, text]) => [`node_modules/${name}/${path}`, text])) })
      const { result } = await runIn(root)
      assert.deepEqual([result.exitCode, result.files[0]?.collection, result.files[0]?.failure], [0, 'ok', undefined])
    })
  })

  describe('exportedSpecifiers', () => {
    test('names this package and each subpath its exports allow, and nothing else', () => {
      const manifest: unknown = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'))
      assert.deepEqual(exportedSpecifiers(manifest), new Set([name, `${name}/runner`, `${name}/protocol`, `${name}/playwright`, `${name}/agent`, `${name}/evaluation/ai-sdk`, `${name}/package.json`]))
    })

    test('an exports map of conditions alone exports the name only, and a manifest without a name or exports is refused', () => {
      assert.deepEqual(exportedSpecifiers({ name: 'pkg', exports: { import: './index.js', default: './index.cjs' } }), new Set(['pkg']))
      for (const manifest of [{ name: 'pkg' }, { exports: { '.': './index.js' } }, { name: 'pkg', exports: './index.js' }, null]) {
        assert.throws(() => exportedSpecifiers(manifest), /The Retest package\.json has no name or no exports map\./)
      }
    })
  })

  describe('ownPackageResolver', () => {
    test("resolves the package's own specifiers from its own module, keeping the conditions, and leaves the rest as they came", () => {
      const own = 'file:///opt/retest/dist/runner/own-package.js'
      const hook = ownPackageResolver(new Set([name, `${name}/runner`]), own)
      const asked: [string, Partial<ResolveHookContext> | undefined][] = []
      const next = (specifier: string, context?: Partial<ResolveHookContext>): ResolveFnOutput => {
        asked.push([specifier, context])
        return { url: `file:///resolved/${specifier}` }
      }
      const context: ResolveHookContext = { conditions: ['node', 'import', 'retest-source'], importAttributes: {}, parentURL: 'file:///work/tests/a.retest.ts' }
      for (const specifier of [name, `${name}/runner`, `${name}/src/index.ts`, `${name}-other`, './helpers.ts']) hook(specifier, context, next)
      assert.deepEqual(asked, [
        [name, { ...context, parentURL: own }],
        [`${name}/runner`, { ...context, parentURL: own }],
        [`${name}/src/index.ts`, context],
        [`${name}-other`, context],
        ['./helpers.ts', context],
      ])
    })
  })
})

// A test file's process, as a run starts it: Node transforms the project's TypeScript, and the project's resolve hook
// reads its tsconfig paths. The browser is a fake; consumer-loading.test.ts runs the same in Chrome.
describe('a test file loads with the project TypeScript contract', () => {
  // A path inside a pattern: a Windows path's backslashes and a folder's dots are literal.
  function escape(text: string): string {
    return text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }

  const model = `// An enum and parameter properties, which type stripping alone cannot load.
export enum Control {
  Save = 'save-task',
}

export class Screen {
  constructor(
    readonly control: Control,
    private readonly label: string,
  ) {}

  describe(): string {
    return \`\${this.label} \${this.control}\`
  }

  fail(): never {
    throw new Error(\`failed on purpose: \${this.label}\`)
  }
}
`

  const passing = `import { expect, test } from 'retest'
import { Control, Screen } from '@model/screen'
import { label } from './label'

test('uses an alias, an enum, parameter properties and an extensionless helper', async ({ page }) => {
  const screen = new Screen(Control.Save, label())
  expect(screen.describe()).toBe('tasks save-task')
  await page.goto('/')
  await expect(page.getByTestId(screen.control)).toBeVisible()
})
`

  const failing = `import { test } from 'retest'
import { Control, Screen } from '@model/screen'

test('throws from a transformed helper', async () => {
  new Screen(Control.Save, 'thrown').fail()
})
`

  function project(files: Readonly<Record<string, string>>): string {
    const root = realpathSync(tempFolder('typescript-'))
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    return root
  }

  async function run(root: string, files: string[]) {
    const { launch } = fakeLauncher()
    const output: ChildOutput[] = []
    const result = await runFilesWith(
      {
        files,
        rootDir: root,
        apps: { kind: 'browser', browserPath: '/fake/chromium', baseUrl: 'http://127.0.0.1:4173' },
        timeouts: quickTimeouts,
        outputDir: newRunFolder(),
        headless: true,
        signal: new AbortController().signal,
        lastRunFile: false,
        // These files' tests check values, not a page: the run is not strict, so a value check passes it.
        strict: false,
        onOutput: (chunk) => void output.push(chunk),
      },
      [],
      launch,
    )
    return { result, output }
  }

  const everyday = {
    'package.json': JSON.stringify({ type: 'module' }),
    'tsconfig.json': JSON.stringify({ extends: './tsconfig.base.json' }),
    'tsconfig.base.json': '{\n  "compilerOptions": {\n    "baseUrl": ".",\n    // read through extends\n    "paths": { "@model/*": ["support/*"] },\n  },\n}\n',
    'support/screen.ts': model,
    'tests/label.ts': `export function label(): string {\n  return 'tasks'\n}\n`,
    'tests/passing.retest.ts': passing,
    'tests/failing.retest.ts': failing,
  }

  test('a test file with an alias, an enum, parameter properties and an extensionless helper collects and passes, printing nothing', async () => {
    const { result, output } = await run(project(everyday), ['tests/passing.retest.ts'])
    assert.deepEqual([result.exitCode, result.files[0]?.collection, result.files[0]?.tests.map((entry) => entry.status)], [0, 'ok', ['passed']])
    assert.deepEqual(output, [], "no warning from Node's transformer reaches the output")
  })

  test('an error thrown in a transformed helper is located on its TypeScript line', async () => {
    const { result } = await run(project(everyday), ['tests/failing.retest.ts'])
    const [failed] = result.files[0]?.tests ?? []
    assert.deepEqual([failed?.status, failed?.failure?.class, failed?.failure?.message], ['failed', 'test_error', 'Error: failed on purpose: thrown'])
    const line = model.split('\n').findIndex((text) => text.includes('throw new Error')) + 1
    assert.deepEqual(failed?.failure?.location, { file: 'support/screen.ts', line, column: 11 })
  })

  test('a failed check in a transformed file names its TypeScript line, which the transformer moved, and its column', async () => {
    const source = `import { expect, test } from 'retest'

// Written on one line each, and printed on several by Node's transformer.
enum Shade { Light = 'light', Dark = 'dark' }
class Theme { constructor(readonly shade: Shade, private readonly name: string) {} }

test('checks a transformed value', async () => {
  expect(new Theme(Shade.Dark, 'night').shade).toBe('light')
})
`
    const { result } = await run(project({ 'package.json': JSON.stringify({ type: 'module' }), 'tests/shade.retest.ts': source }), ['tests/shade.retest.ts'])
    const [failed] = result.files[0]?.tests ?? []
    assert.deepEqual([failed?.status, failed?.failure?.class], ['failed', 'check_failed'])
    const lines = source.split('\n')
    const line = lines.findIndex((text) => text.includes(".toBe('light')")) + 1
    assert.deepEqual(failed?.failure?.location, { file: 'tests/shade.retest.ts', line, column: (lines[line - 1] ?? '').indexOf("toBe('light')") + 1 })
    const ran = transformTypeScript(source, 'file:///shade.retest.ts', 'shade.retest.ts').split('\n')
    assert.notEqual(ran.findIndex((text) => text.includes(".toBe('light')")) + 1, line, 'the line moved in what Node ran, so only the source map names it')
  })

  test('the tsconfig nearest the test file governs its imports, and an import it cannot find names that tsconfig', async () => {
    const root = project({
      'package.json': JSON.stringify({ type: 'module' }),
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
      'tests/tsconfig.json': JSON.stringify({ extends: '../tsconfig.json', compilerOptions: { paths: { '@local/*': ['./local/*'] } } }),
      'tests/local/greet.ts': `export function greet(): string {\n  return 'hello'\n}\n`,
      'tests/alias.retest.ts': `import { expect, test } from 'retest'\nimport { greet } from '@local/greet'\n\ntest('uses the alias of the nearer tsconfig', async () => {\n  expect(greet()).toBe('hello')\n})\n`,
      'tests/missing.retest.ts': `import { test } from 'retest'\nimport { gone } from './gone'\n\ntest('never loads', async () => {\n  gone()\n})\n`,
    })
    const { result } = await run(root, ['tests/alias.retest.ts', 'tests/missing.retest.ts'])
    const [alias, missing] = result.files
    assert.deepEqual(alias?.tests.map((entry) => entry.status), ['passed'])
    assert.equal(missing?.collection, 'failed')
    assert.match(missing?.failure?.message ?? '', new RegExp(`Imports from that file follow ${escape(join(root, 'tests/tsconfig.json'))}\\.$`))
  })

  test('a CommonJS JavaScript helper loads as Node loads it, and a CommonJS test file fails naming the construct', async () => {
    const helper = await run(project({ ...everyday, 'support/data.cjs': `module.exports = { heading: 'Tasks' }\n`, 'tests/helper.retest.ts': `import { expect, test } from 'retest'\nimport data from '../support/data.cjs'\n\ntest('reads a CommonJS helper', async () => {\n  expect(data.heading).toBe('Tasks')\n})\n` }), ['tests/helper.retest.ts'])
    assert.deepEqual([helper.result.exitCode, helper.result.files[0]?.tests.map((entry) => entry.status)], [0, ['passed']])
    const suite = await run(project({ 'package.json': '{}', 'tests/suite.retest.ts': `const { expect, test } = require('retest')\n\ntest('is CommonJS', async () => {\n  expect(1).toBe(1)\n})\n` }), ['tests/suite.retest.ts'])
    const [file] = suite.result.files
    assert.deepEqual([suite.result.exitCode, file?.collection, file?.failure?.class], [2, 'failed', 'collection_failed'])
    assert.match(file?.failure?.message ?? '', /^Could not load tests\/suite\.retest\.ts\. Error: tests\/suite\.retest\.ts uses require\(\), so Node loads it as CommonJS\./)

    const cjsPkgEsmTs = await run(project({
      'package.json': '{ "type": "commonjs" }',
      'tests/esm.retest.ts': `import { expect, test } from 'retest'\n\ntest('loads ESM ts in commonjs package', async () => {\n  expect(1).toBe(1)\n})\n`,
    }), ['tests/esm.retest.ts'])
    assert.deepEqual([cjsPkgEsmTs.result.exitCode, cjsPkgEsmTs.result.files[0]?.tests.map((entry) => entry.status)], [0, ['passed']])
  })

  test('a tsconfig that cannot be read fails each file as a usage problem naming it, and no test runs', async () => {
    const root = project({ ...everyday, 'tsconfig.base.json': '{ "compilerOptions": ' })
    const { result } = await run(root, ['tests/passing.retest.ts'])
    assert.equal(result.exitCode, 2)
    const [file] = result.files
    assert.deepEqual([file?.collection, file?.failure?.class, file?.tests], ['failed', 'usage', []])
    assert.match(file?.failure?.message ?? '', new RegExp(`^${escape(join(root, 'tsconfig.base.json'))} is not valid JSON: `))
  })
})
