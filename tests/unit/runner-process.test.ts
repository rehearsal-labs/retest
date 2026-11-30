import type { ProcessEvent } from '../../src/runner/test-file-process.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { newAttemptId } from '../../src/runner/attempt-id.ts'
import { bounded } from '../../src/runner/bounded.ts'
import { loadTests } from '../../src/runner/load-tests.ts'
import { conditionArguments, endedCleanly, testFileEnvironment, TestFileProcess, unaskedFinished } from '../../src/runner/test-file-process.ts'
import { describeExit } from '../../src/shared/process-exit.ts'
import { isRunning, rootDir, supportFile } from '../support/run-harness.ts'
import { unixOnly } from '../support/platform-skip.ts'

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

// What a Windows test file's process is given empty when its environment leaves these out: every name libuv copies but
// Windows' own folder, and `named` aside.
function emptiedOnWindows(named: readonly string[]): Record<string, string> {
  const copied = ['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'PATH', 'TEMP', 'USERDOMAIN', 'USERNAME', 'USERPROFILE']
  return Object.fromEntries(copied.filter((name) => !named.includes(name)).map((name) => [name, '']))
}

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
      assert.equal(isRunning(pid), true, 'the grandchild is not Retest\'s to end')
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
