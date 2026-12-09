import type { TestContext } from 'node:test'
import type { ExecutorBuild, NativePinSet, PinnedLicense } from '../../src/native/executors.ts'
import type { CommandResult, ListedProcess, NativeTools } from '../../src/native/processes.ts'
import type { MetadataProcessRequest } from '../../src/shared/metadata-process.ts'
import type { OwnedProcessIdentity } from '../../src/shared/process-ownership.ts'
import type { FakeTools, GrandchildTool } from './native-fake-tools.ts'
import assert from 'node:assert/strict'
import childProcess, { ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { openSync } from 'node:fs'
import { chmod, cp, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { DesktopLock, takeDesktopLock } from '../../src/native/desktop-lock.ts'
import { freeOnLoopback, freePort, selectedXcodebuild, watchExecutor, xcodebuildShim } from '../../src/native/executor-process.ts'
import { ensureExecutorBuild, facebookBsdHeader, folderChecksum, nativePins, pinKey, readBuildRecord, testedToolchains } from '../../src/native/executors.ts'
import { commandOf, endProblem, endRecorded, killRecordedNow, listProcesses, OwnedProcess, processExists, readProcessTable, runCommand, systemTools, terminationGraceMs } from '../../src/native/processes.ts'
import { NativeError } from '../../src/native/session.ts'
import { makeOwnedFolder, sweepOwnedFolders } from '../../src/native/temporary-folders.ts'
import { Deadline } from '../../src/protocol/deadline.ts'
import { isPlainObject } from '../../src/protocol/schema.ts'
import { metadataComplete, metadataOutputLimit, metadataSuccess, processTableOutputLimit, readMetadataProcess } from '../../src/shared/metadata-process.ts'
import { OwnedProcessGroup } from '../../src/shared/process-ownership.ts'
import { sha256Hex } from '../../src/shared/sha256.ts'
import { controlledClock } from '../support/controlled-clock.ts'
import { unixOnly } from '../support/platform-skip.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { alive } from './native-fake-executor.ts'
import { endedPid, fakeCheckout, fakeTools, grandchildTool, processStart, silentTool, stubbornTool } from './native-fake-tools.ts'

// The macOS and iOS driver's own machinery: fake tools written as shell scripts, and POSIX processes and signals,
// which Windows, where a config that names a native app is refused, does not run.
const macDriver = { skip: unixOnly("the macOS driver's own machinery") }

// Kernel locks via /usr/bin/lockf run only on macOS (and BSDs).
const darwinOnly = { skip: process.platform === 'darwin' ? false : 'kernel lockf tests run only on macOS' }

describe('native processes', () => {
  // A start reading as `ps` prints it, for stand-in `ps` scripts, and as Retest records it, one-spaced.
  const shownStart = 'Mon Oct  5 09:00:00 2026'
  const recordedStart = 'Mon Oct 5 09:00:00 2026'

  // A metadata fixture changes its command after launch and records any SIGTERM. Only the test ends this child.
  async function unansweredMetadata(t: TestContext, overflow: boolean): Promise<{ readonly path: string; readonly folder: string }> {
    const folder = await mkdtemp(join(tmpdir(), 'retest-native-metadata-'))
    const path = join(folder, 'ps.mjs')
    const realKill = process.kill.bind(process)
    await writeFile(path, [
      `#!${process.execPath}`,
      "import { writeFileSync } from 'node:fs'",
      `const folder = ${JSON.stringify(folder)}`,
      "process.title = 'retest-metadata-command-changed'",
      "writeFileSync(folder + '/pid', String(process.pid))",
      "process.on('SIGTERM', () => writeFileSync(folder + '/term', 'received'))",
      "process.stdout.on('error', () => {})",
      "process.stderr.on('error', () => {})",
      'setInterval(() => {}, 1000)',
      overflow
        ? `process.stdout.write('/recorded/process\\n', () => process.stderr.write(Buffer.alloc(${metadataOutputLimit + 1}, 'x')))`
        : "process.stdout.write('/recorded/process\\n')",
    ].join('\n'))
    await chmod(path, 0o700)
    t.after(async () => {
      try {
        const pid = Number(await readFile(join(folder, 'pid'), 'utf8'))
        if (!Number.isSafeInteger(pid) || pid < 2) throw new Error('The metadata fixture did not record its pid.')
        try { realKill(pid, 'SIGKILL') } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
        }
        // The worker observes close before accepting another query. Wait for this test's child to be reaped.
        for (let tries = 0; tries < 200; tries += 1) {
          try { realKill(pid, 0) } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ESRCH') break
            throw error
          }
          await sleep(25)
        }
        await sleep(25)
      } finally { await rm(folder, { recursive: true, force: true }) }
    })
    return { path, folder }
  }

  // A `ps` of the test's own: a shell script with `body` as its text, in a folder removed after the test.
  async function scriptedPs(t: TestContext, body: string): Promise<{ readonly tools: NativeTools; readonly folder: string }> {
    const folder = await mkdtemp(join(tmpdir(), 'retest-native-ps-'))
    t.after(() => rm(folder, { recursive: true, force: true }))
    const path = join(folder, 'ps')
    await writeFile(path, `#!/bin/sh\n${body.replaceAll('$FOLDER', folder)}\n`)
    await chmod(path, 0o755)
    return { tools: { ...systemTools, ps: path }, folder }
  }

  // A Node process that ignores SIGTERM, as an app slow to quit does; it ends only with SIGKILL.
  function stubbornChild(t: TestContext): { readonly pid: number; readonly signal: Promise<NodeJS.Signals | null> } {
    const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => undefined); setInterval(() => undefined, 1000)"], { stdio: 'ignore' })
    t.after(() => child.kill('SIGKILL'))
    return { pid: child.pid ?? 0, signal: new Promise((resolve) => child.once('exit', (_code, signal) => resolve(signal))) }
  }

  // What came first: the tool saying it started its grandchild, or `ended`. A stop or a reading that comes once the tool
  // has said so finds the grandchild under the launch.
  function startedBefore(tool: GrandchildTool, ended: Promise<unknown>): Promise<string> {
    return Promise.race([tool.ready().then((said) => (said ? 'started' : 'silent')), ended.then(() => 'ended', () => 'ended')])
  }

  // The timeout and cancellation tests exercise actual process exit, without sharing the metadata worker's startup and
  // queue with the parallel unit tree. Tables remain whole, and every signal still gets its immediate individual reading.
  function cancellationIdentities(pid?: number): OwnedProcessIdentity[] {
    const columns = 'pid=,ppid=,pgid=,stat=,lstart=,args='
    const args = pid === undefined ? ['-ww', '-axo', columns] : ['-ww', '-o', columns, '-p', `${pid},${process.pid}`]
    const text = execFileSync('/bin/ps', args, { encoding: 'utf8', maxBuffer: processTableOutputLimit, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC0' } })
    const lines = text.split('\n').filter(line => line.trim() !== '')
    assert.ok(lines.length > 0, 'an empty reading cannot establish absence')
    return lines.map(line => {
      const fields = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(line)
      assert.ok(fields !== null, 'every process identity must be readable')
      const [, pid, parentPid, groupId, state, startedAt, command] = fields
      assert.ok(pid !== undefined && parentPid !== undefined && groupId !== undefined && state !== undefined && startedAt !== undefined && command !== undefined)
      return { pid: Number(pid), parentPid: Number(parentPid), groupId: Number(groupId), state, startedAt, command }
    })
  }

  test('successful malformed process listings are unreadable rather than empty', macDriver, async (t) => {
    for (const line of ['not a process', '42', '42   ', `42 ${shownStart}`, '42 /no/start', `9007199254740992 ${shownStart} /unsafe/pid`]) {
      const { tools } = await scriptedPs(t, `printf '%s\\n' '7 ${shownStart} /valid/process' '${line}'`)
      await assert.rejects(listProcesses(tools, 5000), /ps returned an unreadable process entry/)
    }
  })

  test('a timed out command ends only its launched and recorded processes', macDriver, async (t) => {
    const tool = await silentTool(t)
    let said: boolean | undefined
    let grandchild: OwnedProcessIdentity | undefined
    const running = runCommand('/bin/sh', ['-c', `'${tool.path}' & wait`], {
      timeoutMs: 400,
      ownershipSystem: {
        read: () => {
          said ??= tool.readyNow()
          const table = cancellationIdentities()
          const launch = table.find(entry => entry.parentPid === process.pid && entry.command.includes(tool.path))
          grandchild ??= table.find(entry => launch !== undefined && entry.parentPid === launch.pid)
          return table
        },
        readProcess: pid => cancellationIdentities(pid).find(entry => entry.pid === pid),
        signal: (pid, signal) => { process.kill(pid, signal) },
      },
    })
    const result = await running
    assert.equal(said, true, 'the grandchild said it runs before the launch was first read')
    assert.ok(grandchild !== undefined, 'the first reading held the grandchild under the launch')
    assert.equal(result.timedOut, true)
    assert.equal(result.started, true)
    assert.deepEqual(result.cleanupProblems, [], 'every process of the launch was recorded and ended')
    assert.equal(processExists(grandchild.pid), false, 'the grandchild went with the group')
  })

  test('a reading that confirms a finished command\'s end may answer past the grace within its own budget, and not past that budget', macDriver, async () => {
    // As on a loaded Mac, where ps answers in seconds: every reading after the launch answers late.
    const finished = (lateMs: number): Promise<CommandResult> => runCommand('/bin/sh', ['-c', 'exit 0'], {
      timeoutMs: 5000, graceMs: 20, readingMs: 300,
      ownershipSystem: {
        read: () => cancellationIdentities(),
        readAsync: async () => { await sleep(lateMs); return cancellationIdentities() },
        readProcess: pid => cancellationIdentities(pid).find(entry => entry.pid === pid),
        signal: (pid, signal) => { process.kill(pid, signal) },
      },
    })
    const inTime = await finished(150)
    assert.deepEqual([inTime.code, inTime.cleanupProblems], [0, []], 'a reading that answers after the grace, within its budget, confirms the end')
    const tooLate = await finished(600)
    assert.equal(tooLate.code, 1, 'a reading that answers past its budget leaves the end unconfirmed')
    assert.match(tooLate.cleanupProblems.join(' '), /The ownership reading was not confirmed before its deadline ended or was cancelled\./)
  })

  test('a short command stopped by its signal is ended, and one stopped before it starts never runs', macDriver, async (t) => {
    const tool = await grandchildTool(t)
    const folder = dirname(tool.path)
    const stop = new AbortController()
    const running = runCommand(tool.path, [], {
      timeoutMs: 30_000, signal: stop.signal,
      ownershipSystem: {
        read: () => cancellationIdentities(),
        readProcess: pid => cancellationIdentities(pid).find(entry => entry.pid === pid),
        signal: (pid, signal) => { process.kill(pid, signal) },
      },
    })
    assert.equal(await startedBefore(tool, running), 'started', 'the tool started its grandchild before anything stopped it')
    const grandchild = await tool.grandchild()
    const recorded = cancellationIdentities(grandchild).find(entry => entry.pid === grandchild)
    assert.ok(recorded !== undefined)
    t.after(async () => {
      if (processExists(grandchild)) {
        const outcome = await endRecorded(systemTools, recorded, 0)
        assert.ok(outcome === 'ended' || outcome === 'gone', `the recorded grandchild could not be confirmed ended: ${JSON.stringify(outcome)}`)
      }
    })
    stop.abort()
    const result = await running
    assert.deepEqual([result.stopped, result.timedOut], [true, false])
    assert.deepEqual(result.cleanupProblems, [], 'cancellation must confirm clean shutdown')
    assert.equal(processExists(grandchild), false)
    const never = await runCommand('/bin/sh', ['-c', `echo ran > '${join(folder, 'ran')}'`], { timeoutMs: 1000, signal: stop.signal })
    assert.deepEqual([never.started, never.stopped], [false, true])
    assert.equal(await readFile(join(folder, 'ran'), 'utf8').catch(() => 'absent'), 'absent')
  })

  test('a command that cannot start answers exit 127 and is not started', async () => {
    const result = await runCommand('/nonexistent/tool', [], { timeoutMs: 1000 })
    assert.deepEqual([result.code, result.started], [127, false])
  })

  test('a synchronous process-start failure answers exit 127 without claiming ownership or starting input', macDriver, async (t) => {
    const before = process.listenerCount('exit')
    t.mock.method(childProcess, 'spawn', () => { throw new Error('spawn ENOMEM') })
    syncBuiltinESMExports()
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
    const result = await runCommand('/bin/echo', ['must not run'], { timeoutMs: 1000 })
    assert.deepEqual(result, { code: 127, signal: null, stdout: '', stderr: 'spawn ENOMEM', timedOut: false, stopped: false, started: false, cleanupProblems: [] })
    assert.equal(process.listenerCount('exit'), before, 'a process that never started has no ownership exit hook')
  })

  test('a long-running process stops its recorded descendants, and its exit hook goes with them', macDriver, async (t) => {
    const tool = await grandchildTool(t)
    const before = process.listenerCount('exit')
    const owned = await OwnedProcess.start({ command: tool.path, args: [], logFile: join(dirname(tool.path), 'log', 'process.log') })
    assert.equal(process.listenerCount('exit'), before + 1)
    assert.equal(await startedBefore(tool, owned.exited), 'started', 'the tool started its grandchild before it ended')
    const grandchild = await tool.grandchild()
    assert.deepEqual(await owned.stop(0), [])
    assert.notEqual(owned.exit, undefined)
    assert.equal(processExists(grandchild), false)
    assert.equal(process.listenerCount('exit'), before)
  })

  test('a tool sees neither hidden variables nor an inherited TEST_RUNNER_ variable, and sees what it is given', macDriver, async (t) => {
    process.env['RETEST_FAKE_JUDGE_KEY'] = 'judge-key-value'
    process.env['TEST_RUNNER_USE_PORT'] = '9999'
    t.after(() => {
      delete process.env['RETEST_FAKE_JUDGE_KEY']
      delete process.env['TEST_RUNNER_USE_PORT']
    })
    const result = await runCommand('/usr/bin/env', [], { timeoutMs: 5000, environment: { TEST_RUNNER_USE_IP: '127.0.0.1' }, hiddenVariables: ['RETEST_FAKE_JUDGE_KEY'] })
    assert.doesNotMatch(result.stdout, /judge-key-value|RETEST_FAKE_JUDGE_KEY/)
    assert.doesNotMatch(result.stdout, /TEST_RUNNER_USE_PORT/)
    assert.match(result.stdout, /^TEST_RUNNER_USE_IP=127\.0\.0\.1$/m)
  })

  test('a long-running process sees neither hidden variables nor an inherited TEST_RUNNER_ variable', macDriver, async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'retest-native-processes-'))
    process.env['RETEST_FAKE_JUDGE_KEY'] = 'judge-key-value'
    process.env['TEST_RUNNER_MJPEG_SERVER_PORT'] = '9100'
    t.after(async () => {
      delete process.env['RETEST_FAKE_JUDGE_KEY']
      delete process.env['TEST_RUNNER_MJPEG_SERVER_PORT']
      await rm(folder, { recursive: true, force: true })
    })
    const logFile = join(folder, 'env.log')
    const owned = await OwnedProcess.start({ command: '/usr/bin/env', args: [], logFile, environment: { TEST_RUNNER_USE_PORT: '51815' }, hiddenVariables: ['RETEST_FAKE_JUDGE_KEY'] })
    await owned.waitForExit(5000)
    const logged = await readFile(logFile, 'utf8')
    assert.doesNotMatch(logged, /judge-key-value|TEST_RUNNER_MJPEG_SERVER_PORT/)
    assert.match(logged, /^TEST_RUNNER_USE_PORT=51815$/m)
  })

  test('an inherited SIMCTL_CHILD_ variable never reaches a tool, so simctl passes none to an app on its own', async (t) => {
    process.env['SIMCTL_CHILD_RETEST_FAKE'] = 'leaked'
    t.after(() => {
      delete process.env['SIMCTL_CHILD_RETEST_FAKE']
    })
    const result = await runCommand('/usr/bin/env', [], { timeoutMs: 5000 })
    assert.doesNotMatch(result.stdout, /SIMCTL_CHILD_RETEST_FAKE/)
  })

  test('an exit-hook kill ends a recorded process with SIGKILL only while its command line is the recorded one', macDriver, async (t) => {
    const child = spawn('/bin/sleep', ['601'], { stdio: 'ignore' })
    t.after(() => child.kill('SIGKILL'))
    const pid = child.pid ?? 0
    const ended = new Promise<NodeJS.Signals | null>((resolve) => child.once('exit', (_code, signal) => resolve(signal)))
    await sleep(100)
    killRecordedNow([{ pid, command: '/bin/sleep 999' }], systemTools)
    await sleep(100)
    assert.equal(processExists(pid), true, 'a pid whose command line is another is left alone')
    killRecordedNow([{ pid, command: '/bin/sleep 601' }], systemTools)
    const signal = await Promise.race([ended, sleep(5000, 'still running')])
    assert.equal(signal, 'SIGKILL')
    assert.equal(processExists(pid), false)
  })

  test('the exit-hook kill runs ps without the hidden variables', macDriver, async (t) => {
    const { tools, folder } = await scriptedPs(t, 'env > "$FOLDER/env.txt"\nexec /bin/ps "$@"')
    process.env['RETEST_FAKE_JUDGE_KEY'] = 'judge-key-value'
    t.after(() => {
      delete process.env['RETEST_FAKE_JUDGE_KEY']
    })
    killRecordedNow([{ pid: process.pid, command: 'not this process' }], { ps: tools.ps, hiddenVariables: ['RETEST_FAKE_JUDGE_KEY'] })
    const seen = await readFile(join(folder, 'env.txt'), 'utf8')
    assert.match(seen, /^PATH=/m, 'ps ran')
    assert.doesNotMatch(seen, /judge-key-value|RETEST_FAKE_JUDGE_KEY/)
    assert.equal(processExists(process.pid), true)
  })

  test('reading a pid tells a running process, a free pid and a reading that failed apart', macDriver, async (t) => {
    const child = spawn('/bin/sleep', ['602'], { stdio: 'ignore' })
    t.after(() => child.kill('SIGKILL'))
    await sleep(100)
    assert.deepEqual(await commandOf(systemTools, child.pid ?? 0), { state: 'present', command: '/bin/sleep 602', startedAt: processStart(child.pid ?? 0) })
    child.kill('SIGKILL')
    await new Promise((resolve) => child.once('exit', resolve))
    assert.deepEqual(await commandOf(systemTools, child.pid ?? 0), { state: 'absent' })
    const failing = await scriptedPs(t, 'echo "ps: sysctl failed" >&2\nexit 1')
    const reading = await commandOf(failing.tools, process.pid)
    assert.equal(reading.state, 'unreadable', 'a ps that fails is not taken for a free pid')
  })

  test('a recorded process is not sent SIGKILL when its pid runs another command line after the grace period', macDriver, async (t) => {
    const child = stubbornChild(t)
    await sleep(150)
    const recorded = await commandOf(systemTools, child.pid)
    assert.equal(recorded.state, 'present')
    if (recorded.state !== 'present') return
    // The first reading shows the recorded process; every later one shows another command line under the same pid.
    const { tools, folder } = await scriptedPs(t, `if [ -e "$FOLDER/read" ]; then echo "${recorded.startedAt} /usr/libexec/another-process"; else touch "$FOLDER/read"; cat "$FOLDER/command.txt"; fi`)
    await writeFile(join(folder, 'command.txt'), `${recorded.startedAt} ${recorded.command}\n`)
    const outcome = await endRecorded(tools, { pid: child.pid, command: recorded.command, startedAt: recorded.startedAt }, 300)
    assert.equal(outcome, 'ended', 'the recorded process is no longer under its pid')
    await sleep(200)
    assert.equal(processExists(child.pid), true, 'the process now under the pid was sent no SIGKILL')
  })

  test('a recorded process that ignores SIGTERM is sent SIGKILL while its command line is still the recorded one', macDriver, async (t) => {
    const child = stubbornChild(t)
    await sleep(150)
    const recorded = await commandOf(systemTools, child.pid)
    if (recorded.state !== 'present') throw new Error('the child was not read')
    assert.equal(await endRecorded(systemTools, { pid: child.pid, command: recorded.command, startedAt: recorded.startedAt }, 300), 'ended')
    assert.equal(await Promise.race([child.signal, sleep(5000, 'still running')]), 'SIGKILL')
  })

  test('a process group that ends on its own takes its exit hook with it', macDriver, async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'retest-native-processes-'))
    t.after(() => rm(folder, { recursive: true, force: true }))
    const before = process.listenerCount('exit')
    const owned = await OwnedProcess.start({ command: '/bin/sh', args: ['-c', 'exit 0'], logFile: join(folder, 'process.log') })
    await owned.waitForExit(5000)
    for (let tries = 0; tries < 50 && process.listenerCount('exit') > before; tries += 1) await sleep(20)
    assert.equal(process.listenerCount('exit'), before, 'no hook is left to signal a group id that is gone')
  })

  test('malformed recorded pids and blank commands permit no reading or destructive signal', async (t) => {
    const kill = t.mock.method(process, 'kill', () => true)
    // If the entry guard is removed, a completed fake matching reading would expose the invalid destructive pid.
    const posted = t.mock.method(Worker.prototype, 'postMessage', (request: MetadataProcessRequest) => {
      const text = request.args.at(-1) === '424242' ? '' : '/recorded/process'
      const bytes = new TextEncoder().encode(text)
      new Uint8Array(request.output).set(bytes)
      const control = new Int32Array(request.control)
      Atomics.store(control, 1, metadataSuccess)
      Atomics.store(control, 2, bytes.length)
      Atomics.store(control, 0, metadataComplete)
      Atomics.notify(control, 0)
    })
    const records = [
      ...[-2, 0, 1, Number.NaN, 1.5, Number.MAX_SAFE_INTEGER + 1].map((pid) => ({ pid, command: '/recorded/process' })),
      { pid: 424242, command: '' },
      { pid: 424243, command: ' \t\n' },
    ]
    for (const record of records) {
      killRecordedNow([record], { ps: '/metadata-fixture-must-not-run' })
      assert.deepEqual(await endRecorded({ ...systemTools, ps: '/metadata-fixture-must-not-run' }, record, 0), {
        unreadable: 'The recorded process needs a valid positive pid and a nonempty command.',
      })
    }
    assert.equal(posted.mock.callCount(), 0, 'malformed ownership never requests host metadata')
    assert.equal(kill.mock.callCount(), 0, 'no malformed pid reaches a process signal, including signal 0')
  })

  test('exit-hook matching output from a failed ps never authorizes a signal', async (t) => {
    const { tools } = await scriptedPs(t, `echo "${shownStart} /recorded/process"\nexit 1`)
    const kill = t.mock.method(process, 'kill', () => true)
    killRecordedNow([{ pid: 424242, command: '/recorded/process', startedAt: recordedStart }], tools)
    assert.equal(kill.mock.callCount(), 0)
  })

  test('an unanswered metadata child whose command changed is left running without any timeout signal', macDriver, async (t) => {
    const fixture = await unansweredMetadata(t, false)
    assert.throws(() => readMetadataProcess({ command: fixture.path, args: [], environment: {}, timeoutMs: 1000 }), /did not answer before its deadline/)
    const pid = Number(await readFile(join(fixture.folder, 'pid'), 'utf8'))
    assert.equal(processExists(pid), true, 'the unanswered metadata child is left alone')
    await assert.rejects(readFile(join(fixture.folder, 'term'), 'utf8'), { code: 'ENOENT' })
    assert.equal(readMetadataProcess({ command: '/bin/echo', args: ['read'], environment: { PATH: '/usr/bin:/bin' }, timeoutMs: 1000 }), 'read\n', 'a later reading is still taken while the unanswered child runs')
  })

  test('exit-hook matching output from an unanswered ps never authorizes a signal or ends the metadata child', macDriver, async (t) => {
    const fixture = await unansweredMetadata(t, false)
    const realKill = process.kill.bind(process)
    const signals: { pid: number; signal: NodeJS.Signals | number | undefined }[] = []
    t.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
      signals.push({ pid, signal })
      return pid === 424242 ? true : realKill(pid, signal)
    })
    killRecordedNow([{ pid: 424242, command: '/recorded/process' }], { ps: fixture.path })
    const pid = Number(await readFile(join(fixture.folder, 'pid'), 'utf8'))
    assert.equal(realKill(pid, 0), true)
    assert.deepEqual(signals, [], 'neither matching partial output nor timeout permits an application signal')
    await assert.rejects(readFile(join(fixture.folder, 'term'), 'utf8'), { code: 'ENOENT' })
  })

  test('exit-hook matching stdout with overflowing stderr never authorizes a signal or ends the metadata child', macDriver, async (t) => {
    const fixture = await unansweredMetadata(t, true)
    const realKill = process.kill.bind(process)
    const signals: { pid: number; signal: NodeJS.Signals | number | undefined }[] = []
    t.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
      signals.push({ pid, signal })
      return pid === 424242 ? true : realKill(pid, signal)
    })
    killRecordedNow([{ pid: 424242, command: '/recorded/process' }], { ps: fixture.path })
    const pid = Number(await readFile(join(fixture.folder, 'pid'), 'utf8'))
    assert.equal(realKill(pid, 0), true)
    assert.deepEqual(signals, [], 'a failed bounded reading never exposes matching partial stdout to cleanup')
    await assert.rejects(readFile(join(fixture.folder, 'term'), 'utf8'), { code: 'ENOENT' })
  })

  for (const refused of ['SIGTERM', 'SIGKILL'] as const) {
    test(`a refused ${refused} is a cleanup failure while the recorded process still exists`, macDriver, async (t) => {
      const record = { pid: 424242, command: '/recorded/process', startedAt: recordedStart }
      const { tools } = await scriptedPs(t, `echo "${shownStart} /recorded/process"`)
      const realKill = process.kill.bind(process)
      const signals: (NodeJS.Signals | number | undefined)[] = []
      t.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
        if (pid !== record.pid) return realKill(pid, signal)
        signals.push(signal)
        if (signal === refused) throw Object.assign(new Error('permission denied'), { code: 'EPERM' })
        return true
      })
      const outcome = await endRecorded(tools, record, 0)
      assert.deepEqual(outcome, { signalFailed: `${refused} failed: permission denied` })
      assert.match(endProblem(record, outcome) ?? '', /could not end pid 424242/)
      assert.deepEqual(signals.filter((signal) => signal !== 0), refused === 'SIGTERM' ? ['SIGTERM'] : ['SIGTERM', 'SIGKILL'])
    })
  }

  // A fake ChildProcess and host ledger: no process is started and no signal reaches the operating system.
  async function fakeOwnedProcess(t: TestContext, options: { initialAbsent?: boolean; initialReadFails?: boolean } = {}) {
    const folder = await mkdtemp(join(tmpdir(), 'retest-native-owned-'))
    const temporary = join(folder, 'temporary')
    await mkdir(temporary)
    await writeFile(join(temporary, 'fixture'), 'retained fixture')
    const child = new ChildProcess()
    const pid = 700001
    Object.defineProperty(child, 'pid', { value: pid })
    Object.defineProperty(child, 'stdout', { value: new PassThrough() })
    Object.defineProperty(child, 'stderr', { value: new PassThrough() })
    const root: OwnedProcessIdentity = { pid, parentPid: process.pid, groupId: pid, startedAt: 'root-birth', command: '/owned/executor' }
    const descendant: OwnedProcessIdentity = { pid: pid + 1, parentPid: pid, groupId: pid, startedAt: 'child-birth', command: '/owned/child' }
    const state = { processes: options.initialAbsent === true || options.initialReadFails === true ? [] : [root, descendant], failRead: false }
    const signals: { pid: number; signal: NodeJS.Signals | 0 }[] = []
    let first = true
    const before = new Set(process.listeners('exit'))
    const logFile = join(folder, 'output.log')
    const owned = new OwnedProcess(child, logFile, openSync(logFile, 'a', 0o600), {
      command: '/owned/executor', args: [], logFile, temporaryFolders: [temporary],
      ownershipSystem: {
        read: () => {
          const initial = first
          first = false
          if (state.failRead || (initial && options.initialReadFails === true)) throw new Error('host reading failed')
          return state.processes.map((entry) => ({ ...entry }))
        },
        signal: (pid, signal) => { signals.push({ pid, signal }) },
      },
    })
    const [hook, removeHook] = process.listeners('exit').filter((listener) => !before.has(listener))
    assert.ok(hook)
    assert.ok(removeHook)
    let closed = false
    const close = (): void => {
      if (closed) return
      closed = true
      Object.defineProperty(child, 'exitCode', { value: 0 })
      child.emit('exit', 0, null)
      child.emit('close', 0, null)
    }
    const waitClosed = async (): Promise<void> => {
      const timer = new AbortController()
      try {
        await Promise.race([owned.exited, sleep(1000, undefined, { signal: timer.signal }).then(() => { throw new Error('the fake native output did not settle') })])
      } finally { timer.abort() }
    }
    t.after(async () => {
      state.failRead = false
      state.processes = []
      close()
      await waitClosed()
      await rm(folder, { recursive: true, force: true })
    })
    return { owned, state, signals, root, descendant, temporary, hook, removeHook, close, waitClosed }
  }

  test('native exit cleanup reads ownership again and never signals a changed descendant or a numeric group', async (t) => {
    const fake = await fakeOwnedProcess(t)
    fake.state.failRead = true
    fake.hook(0)
    assert.deepEqual<typeof fake.signals>(fake.signals, [], 'a failed host reading authorizes no exit-hook signal')
    fake.state.failRead = false
    fake.state.processes = [fake.root, { ...fake.descendant, startedAt: 'another-birth' }]
    fake.hook(0)
    assert.deepEqual(fake.signals, [{ pid: fake.root.pid, signal: 'SIGKILL' }])
    assert.ok(fake.signals.every((entry) => entry.pid > 0), 'each signal addresses a verified positive pid')
  })

  test('a missing first snapshot is harmless only after confirmed exit and absence; a failed first reading remains a failure', async (t) => {
    const absent = await fakeOwnedProcess(t, { initialAbsent: true })
    absent.close()
    assert.deepEqual(await absent.owned.stop(0), [])
    assert.deepEqual(absent.signals, [])
    const failed = await fakeOwnedProcess(t, { initialReadFails: true })
    failed.close()
    assert.match((await failed.owned.stop(0)).join(' '), /host reading failed/)
    assert.deepEqual(failed.signals, [], 'a later absent reading never grants ownership')
  })

  test('a failed liveness reading remains a cleanup failure after confirmed absence and closed output', async (t) => {
    const fake = await fakeOwnedProcess(t)
    fake.state.failRead = true
    assert.equal(await fake.owned.processesRemain(), true, 'the unanswered liveness reading holds ownership')
    fake.state.failRead = false
    fake.state.processes = []
    fake.close()
    const problems = await fake.owned.stop(0)
    assert.match(problems.join(' '), /Could not read ownership of process.*host reading failed/)
    assert.equal(problems.filter((problem) => problem.includes('host reading failed')).length, 1, 'the retained reading failure is deduplicated')
    assert.equal(await fake.owned.processesRemain(), false, 'later absence proves the processes ended but does not erase the failed read')
    assert.deepEqual(fake.signals, [], 'a failed reading never grants signal authority')
    assert.equal(await readFile(join(fake.temporary, 'fixture'), 'utf8').catch(() => 'absent'), 'absent')
  })

  test('stop waits for Node exit and output settlement even after the host confirms absence', async (t) => {
    const fake = await fakeOwnedProcess(t)
    fake.state.processes = []
    const stopping = fake.owned.stop(0)
    let settled = false
    void stopping.then(() => { settled = true })
    await sleep(25)
    assert.equal(settled, false, 'host absence alone does not finish native cleanup')
    assert.equal(fake.owned.exit, undefined)
    fake.close()
    assert.deepEqual(await stopping, [])
    assert.notEqual(fake.owned.exit, undefined)
    assert.equal(await readFile(join(fake.temporary, 'fixture'), 'utf8').catch(() => 'absent'), 'absent')
  })

  test('stop reports unconfirmed output and keeps the same failed cleanup promise', async (t) => {
    const fake = await fakeOwnedProcess(t)
    fake.state.processes = []
    const stopping = fake.owned.stop(0, new Deadline(150))
    assert.match((await stopping).join(' '), /output pipes remain/)
    assert.equal(fake.owned.exit, undefined)
    assert.equal(fake.owned.stop(0), stopping)
    assert.equal(await readFile(join(fake.temporary, 'fixture'), 'utf8'), 'retained fixture')
  })

  test('a recorded descendant whose live command changed is never signaled and keeps cleanup held', async (t) => {
    const fake = await fakeOwnedProcess(t)
    const changed = { ...fake.descendant, command: '/owned/child after exec' }
    fake.state.processes = [fake.root, changed]
    const clock = controlledClock(t)
    try {
      const stopping = fake.owned.stop(0)
      await clock.flush()
      await clock.advance(1)
      assert.ok(fake.signals.some((entry) => entry.pid === fake.root.pid && entry.signal === 'SIGTERM'))
      fake.state.processes = [changed]
      fake.close()
      await clock.flush()
      await clock.advance(terminationGraceMs)
      await clock.advance(1005)
      const problems = await stopping
      assert.match(problems.join(' '), /different identity.*command reading changed/)
      assert.equal(fake.signals.some((entry) => entry.pid === changed.pid), false, 'changed commands never gain signal authority')
      assert.equal(await fake.owned.processesRemain(), true)
      // The temporary output goes after a short wait whatever remains, since it can hold what XCTest named its typing by;
      // the remaining process still keeps cleanup failed and the exit hook installed.
      await fake.owned.exited
    } finally {
      clock.restore()
    }
    assert.equal(await readFile(join(fake.temporary, 'fixture'), 'utf8').catch(() => 'absent'), 'absent')
    assert.equal(await fake.owned.processesRemain(), true)
    assert.match((await fake.owned.finishOutput(1)).join(' '), /different identity/)
  })

  test('an unsignaled changed descendant may end naturally, but cleanup waits for absence and output proof', async (t) => {
    const fake = await fakeOwnedProcess(t)
    const changed = { ...fake.descendant, command: '/owned/child exiting' }
    fake.state.processes = [fake.root, changed]
    const stopping = fake.owned.stop(0)
    let settled = false
    void stopping.then(() => { settled = true })
    for (let tries = 0; tries < 100 && !fake.signals.some((entry) => entry.pid === fake.root.pid && entry.signal === 'SIGTERM'); tries += 1) await sleep(5)
    assert.ok(fake.signals.some((entry) => entry.pid === fake.root.pid && entry.signal === 'SIGTERM'))
    fake.state.processes = []
    await sleep(30)
    assert.equal(settled, false, 'fresh process absence still needs Node exit and closed output')
    assert.equal(await readFile(join(fake.temporary, 'fixture'), 'utf8'), 'retained fixture')
    fake.close()
    assert.deepEqual(await stopping, [])
    assert.equal(fake.signals.some((entry) => entry.pid === changed.pid), false, 'Retest sent no signal to the changed process')
    assert.equal(await fake.owned.processesRemain(), false)
    assert.equal(await readFile(join(fake.temporary, 'fixture'), 'utf8').catch(() => 'absent'), 'absent')
  })

  test('an unrecorded orphan retains native process and temporary-output ownership after its leader exits', async (t) => {
    const fake = await fakeOwnedProcess(t)
    fake.state.processes = [{ ...fake.descendant, pid: fake.descendant.pid + 1, parentPid: 1, startedAt: 'unrecorded-birth' }]
    fake.close()
    assert.equal(await fake.owned.processesRemain(), true)
    const problems = await fake.owned.finishOutput(1)
    assert.match(problems.join(' '), /remain|ownership could not be verified/)
    assert.equal(await readFile(join(fake.temporary, 'fixture'), 'utf8'), 'retained fixture')
    fake.hook(0)
    assert.deepEqual(fake.signals, [], 'group membership is never signal authority')
    fake.state.processes = []
    await fake.waitClosed()
    assert.equal(await readFile(join(fake.temporary, 'fixture'), 'utf8').catch(() => 'absent'), 'absent')
  })

  test('an unexpected liveness error remains unreadable after a recorded SIGTERM', macDriver, async (t) => {
    const record = { pid: 424242, command: '/recorded/process', startedAt: recordedStart }
    const { tools } = await scriptedPs(t, `echo "${shownStart} /recorded/process"`)
    const realKill = process.kill.bind(process)
    const signals: (NodeJS.Signals | number | undefined)[] = []
    t.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
      if (pid !== record.pid) return realKill(pid, signal)
      if (signal === 0) throw Object.assign(new Error('liveness read failed'), { code: 'EIO' })
      signals.push(signal)
      return true
    })
    assert.throws(() => processExists(record.pid), /liveness read failed/)
    assert.deepEqual(await endRecorded(tools, record, 0), { unreadable: 'liveness read failed' })
    assert.deepEqual(signals, ['SIGTERM'], 'the failed read authorizes no SIGKILL or successful cleanup')
  })

  test('executor watching reports a failed liveness reading without inventing an exit', (t) => {
    const realKill = process.kill.bind(process)
    t.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
      if (pid !== 424242) return realKill(pid, signal)
      throw Object.assign(new Error('liveness read failed'), { code: 'EIO' })
    })
    t.mock.timers.enable({ apis: ['setInterval'] })
    const reported: { pid: number; problem?: string }[] = []
    const stop = watchExecutor([424242], (pid, problem) => { reported.push(problem === undefined ? { pid } : { pid, problem }) })
    t.mock.timers.tick(500)
    stop()
    assert.equal(reported.length, 1)
    assert.match(reported[0]?.problem ?? '', /could not read whether runner pid 424242 remains: liveness read failed/)
  })

  test('an app ps shows by its short name while it exits is still the recorded process: it is ended, never taken for another', macDriver, async (t) => {
    const child = stubbornChild(t)
    await sleep(150)
    const start = processStart(child.pid)
    const { tools } = await scriptedPs(t, `echo "${start} (node)"`)
    const outcome = await endRecorded(tools, { pid: child.pid, command: `${process.execPath} -e stubborn`, startedAt: start }, 300)
    assert.equal(outcome, 'ended')
    assert.equal(await Promise.race([child.signal, sleep(5000, 'still running')]), 'SIGKILL', 'the exiting process was the recorded one and was ended')
  })

  test('a record without a start leaves a process ps shows by its short name undecided, and sends it nothing', macDriver, async (t) => {
    const record = { pid: 424242, command: '/Applications/TaskDesk.app/Contents/MacOS/TaskDesk' }
    const { tools } = await scriptedPs(t, `echo "${shownStart} (TaskDesk)"`)
    const realKill = process.kill.bind(process)
    const signals: (NodeJS.Signals | number | undefined)[] = []
    t.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
      if (pid !== record.pid) return realKill(pid, signal)
      signals.push(signal)
      return true
    })
    const outcome = await endRecorded(tools, record, 0)
    assert.deepEqual(outcome, { unreadable: 'ps showed pid 424242 without its command line, and the record holds no start to tell it by.' })
    assert.match(endProblem(record, outcome) ?? '', /could not read whether pid 424242 is still running/, 'an undecided reading is a problem, never nothing left')
    assert.deepEqual(signals, [])
  })

  test('a pid another process took under the identical command line is left alone, by its start', macDriver, async (t) => {
    const child = stubbornChild(t)
    await sleep(150)
    const recorded = await commandOf(systemTools, child.pid)
    if (recorded.state !== 'present') throw new Error('the child was not read')
    assert.equal(await endRecorded(systemTools, { pid: child.pid, command: recorded.command, startedAt: 'Thu Jan 1 00:00:00 1970' }, 0), 'other')
    await sleep(200)
    assert.equal(processExists(child.pid), true, 'a process of another start under the recorded pid is sent nothing')
  })

  test('an exit-hook kill leaves a pid another process took under the identical command line, and kills the recorded one', macDriver, async (t) => {
    const child = spawn('/bin/sleep', ['603'], { stdio: 'ignore' })
    t.after(() => child.kill('SIGKILL'))
    const pid = child.pid ?? 0
    const ended = new Promise<NodeJS.Signals | null>((resolve) => child.once('exit', (_code, signal) => resolve(signal)))
    await sleep(100)
    killRecordedNow([{ pid, command: '/bin/sleep 603', startedAt: 'Thu Jan 1 00:00:00 1970' }], systemTools)
    await sleep(100)
    assert.equal(processExists(pid), true, 'the same command line under another start is not the recorded process')
    killRecordedNow([{ pid, command: '/bin/sleep 603', startedAt: processStart(pid) }], systemTools)
    assert.equal(await Promise.race([ended, sleep(5000, 'still running')]), 'SIGKILL')
  })

  test('every process listed carries its start', macDriver, async (t) => {
    const child = spawn('/bin/sleep', ['604'], { stdio: 'ignore' })
    t.after(() => child.kill('SIGKILL'))
    await sleep(100)
    const listed = (await listProcesses(systemTools, 10_000)).find((entry) => entry.pid === child.pid)
    assert.deepEqual(listed, { pid: child.pid, command: '/bin/sleep 604', startedAt: processStart(child.pid ?? 0) })
  })

  // A process name of about 200 KB, which `ps -ww` prints whole as the first word of the command line. Linux refuses any
  // one argument past 128 KiB (MAX_ARG_STRLEN) with E2BIG, so there the name is 100 KB and more sleeps make up the table.
  const wideName = `retest-wide-table-${'w'.repeat((process.platform === 'linux' ? 100 : 200) * 1024)}`

  // Sleeps of the test's own under `wideName`, enough that the whole table `ps -ww` prints passes a short reading's 4 MiB
  // by at least 1 MiB, as a busy Mac's table did. Each is ended after the test through the handle that started it.
  async function widenTable(t: TestContext): Promise<readonly ChildProcess[]> {
    const tableBytes = (): number => execFileSync('/bin/ps', ['-ww', '-axo', 'pid=,ppid=,pgid=,stat=,lstart=,args='], { maxBuffer: processTableOutputLimit, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC0' } }).length
    const count = Math.max(1, Math.ceil((metadataOutputLimit + 1024 * 1024 - tableBytes()) / wideName.length))
    const children = Array.from({ length: count }, () => spawn('/bin/sleep', ['60'], { stdio: 'ignore', argv0: wideName }))
    t.after(() => { for (const child of children) child.kill('SIGKILL') })
    await Promise.all(children.map((child) => once(child, 'spawn')))
    assert.ok(tableBytes() > metadataOutputLimit + 512 * 1024, 'the whole table is larger than a short reading may print')
    return children
  }

  async function wideReadings(children: readonly ChildProcess[]): Promise<{ readonly table: readonly OwnedProcessIdentity[]; readonly listed: readonly ListedProcess[] }> {
    for (let reading = 1; ; reading += 1) {
      const table = await readProcessTable()
      const listed = await listProcesses(systemTools, 10_000)
      const unread = children.filter((child) => [table, listed].some((entries) => entries.find((entry) => entry.pid === child.pid)?.command === '(sleep)'))
      if (unread.length === 0 || reading === 3) return { table, listed }
      for (const child of unread) assert.ok(child.exitCode === null && child.signalCode === null && child.pid !== undefined && processExists(child.pid), `wide process ${child.pid} shown without its arguments has ended`)
    }
  }

  test('ownership readings take a whole process table larger than 4 MiB, and still read a pid again before signalling it', macDriver, async (t) => {
    const children = await widenTable(t)
    const { table, listed } = await wideReadings(children)
    for (const child of children) {
      assert.equal(table.find((entry) => entry.pid === child.pid)?.command, `${wideName} 60`, 'the ownership table holds each wide process whole')
      assert.equal(listed.find((entry) => entry.pid === child.pid)?.command, `${wideName} 60`, 'the process list holds each wide process whole')
    }
    const [first] = children
    if (first?.pid === undefined) throw new Error('no wide process started')
    const group = new OwnedProcessGroup(first.pid)
    assert.deepEqual(group.capture(), [], 'the launch is recorded from the whole table')
    const ended = once(first, 'exit')
    assert.deepEqual(group.signalReport('SIGKILL'), { problems: [], identityRefusals: [] })
    assert.equal((await ended)[1], 'SIGKILL')
    assert.equal(group.remains(), false, 'a whole table later shows it gone')
    assert.deepEqual(group.readProblems, [])
  })

  test('a process list longer than a command\'s output limit is refused, never read as a shorter command', macDriver, async (t) => {
    const { tools } = await scriptedPs(t, `printf '7 ${shownStart} /valid/process\\n9 ${shownStart} /cut/'; head -c 17000000 /dev/zero | tr '\\0' x; printf '\\n'`)
    await assert.rejects(listProcesses(tools, 30_000), /ps listed more than the 16777216 characters Retest reads of one command, so the list may be cut/)
  })

  function blockingReadings(t: TestContext): { count(): number; callers(): readonly string[] } {
    const original = Atomics.wait
    const callers: string[] = []
    t.mock.method(Atomics, 'wait', (...args: Parameters<typeof Atomics.wait>): ReturnType<typeof Atomics.wait> => {
      callers.push(new Error('blocking reading').stack ?? '')
      return original(...args)
    })
    return { count: () => callers.length, callers: () => [...callers] }
  }

  test('a short command takes its ownership readings without blocking the main thread', macDriver, async (t) => {
    const readings = blockingReadings(t)
    const result = await runCommand('/bin/echo', ['ready'], { timeoutMs: 5000 })
    assert.equal(result.stdout, 'ready\n')
    assert.deepEqual(result.cleanupProblems, [])
    assert.equal(readings.count(), 0, 'no reading waited on the main thread')
  })

  test('a long-running process takes no blocking ownership reading while it runs', macDriver, async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'retest-native-processes-'))
    t.after(() => rm(folder, { recursive: true, force: true }))
    const readings = blockingReadings(t)
    const activity: { kind: 'reading' | 'signal'; pid?: number; individual?: boolean; signal?: NodeJS.Signals | number }[] = []
    const postMessage = Worker.prototype.postMessage
    t.mock.method(Worker.prototype, 'postMessage', function (this: Worker, request: MetadataProcessRequest) {
      const selected = request.args.indexOf('-p')
      activity.push({ kind: 'reading', individual: selected !== -1, ...(selected === -1 ? {} : { pid: Number(request.args[selected + 1]?.split(',')[0]) }) })
      return postMessage.call(this, request)
    })
    const kill = process.kill.bind(process)
    t.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
      if (signal !== undefined && signal !== 0) activity.push({ kind: 'signal', pid, signal })
      return kill(pid, signal)
    })
    const owned = await OwnedProcess.start({ command: '/bin/sleep', args: ['30'], logFile: join(folder, 'sleep.log') })
    t.after(() => owned.stop(0))
    await sleep(200)
    assert.equal(readings.count(), 0, 'the descendant watch reads without blocking')
    assert.deepEqual(await owned.stop(0), [])
    const signalled = activity.filter(entry => entry.kind === 'signal')
    assert.equal(signalled.length, 1, 'the stop sends exactly one signal')
    const signal = signalled[0]
    assert.ok(signal)
    const signalIndex = activity.indexOf(signal)
    assert.deepEqual(activity.filter(entry => entry.individual === true), [{ kind: 'reading', individual: true, pid: signal.pid }], 'the stop makes exactly one individual reading of the pid it signals')
    assert.deepEqual(activity[signalIndex - 1], { kind: 'reading', individual: true, pid: signal.pid }, 'the individual reading is immediately before the signal, with no intervening host operation')
    assert.equal(readings.count(), 0, 'no ownership reading during start, watch or stop blocks the main thread')
  })

  test('a child the executor starts after its own start is still found and ended at the stop', macDriver, async (t) => {
    const tool = await grandchildTool(t, { gated: true })
    const owned = await OwnedProcess.start({ command: tool.path, args: [], logFile: join(dirname(tool.path), 'process.log') })
    assert.equal(await owned.processesRemain(), true, 'the start was read while the tool waited at its gate')
    await tool.open()
    assert.equal(await startedBefore(tool, owned.exited), 'started', 'the tool started its grandchild before it ended')
    const grandchild = await tool.grandchild()
    assert.equal(processExists(grandchild), true)
    assert.deepEqual(await owned.stop(0), [])
    assert.equal(processExists(grandchild), false, 'the child started later was recorded through its ancestry and ended')
  })

  test('the temporary output is deleted once the process closed, even while an unowned member of its group remains', async (t) => {
    const fake = await fakeOwnedProcess(t)
    fake.state.processes = [{ ...fake.descendant, pid: fake.descendant.pid + 1, parentPid: 1, startedAt: 'unrecorded-birth' }]
    const clock = controlledClock(t)
    try {
      fake.close()
      await clock.flush()
      await clock.advance(terminationGraceMs + 1005)
      await fake.owned.exited
    } finally {
      clock.restore()
    }
    assert.equal(await readFile(join(fake.temporary, 'fixture'), 'utf8').catch(() => 'absent'), 'absent')
    assert.equal(await fake.owned.processesRemain(), true, 'the unowned member still holds cleanup')
    assert.match((await fake.owned.finishOutput(1)).join(' '), /ownership could not be verified/)
    assert.deepEqual(fake.signals, [], 'it is never signaled')
  })

  test('the exit hook deletes the temporary output even while members of the group remain', async (t) => {
    const fake = await fakeOwnedProcess(t)
    fake.state.processes = [fake.root, fake.descendant, { ...fake.descendant, pid: fake.descendant.pid + 1, parentPid: 1, startedAt: 'unrecorded-birth' }]
    fake.removeHook(0)
    assert.equal(await readFile(join(fake.temporary, 'fixture'), 'utf8').catch(() => 'absent'), 'absent')
  })

  test('a new run folder names this process as its maker, by pid and start, readable by its owner alone', macDriver, async (t) => {
    const folder = await makeOwnedFolder('retest-executor-', systemTools)
    t.after(() => rm(folder, { recursive: true, force: true }))
    assert.deepEqual(JSON.parse(await readFile(join(folder, 'retest-owner.json'), 'utf8')), { startTimeVersion: 1, pid: process.pid, startedAt: processStart(process.pid) })
    assert.equal((await stat(join(folder, 'retest-owner.json'))).mode & 0o777, 0o600)
  })

  test('a sweep deletes only absent makers\' folders and retains live makers with matching or mismatched starts', macDriver, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'retest-native-sweep-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const live = spawn('/bin/sleep', ['605'], { stdio: 'ignore' })
    t.after(() => live.kill('SIGKILL'))
    await sleep(100)
    const ended = await endedPid()
    const folder = async (name: string, owner?: string): Promise<string> => {
      const path = join(root, name)
      await mkdir(path)
      await writeFile(join(path, 'result.txt'), 'staged')
      if (owner !== undefined) await writeFile(join(path, 'retest-owner.json'), owner)
      return path
    }
    const gone = await folder('retest-executor-gone', JSON.stringify({ startTimeVersion: 1, pid: ended, startedAt: recordedStart }))
    const taken = await folder('retest-macos-taken', JSON.stringify({ startTimeVersion: 1, pid: live.pid, startedAt: 'Thu Jan 1 00:00:00 1970' }))
    const running = await folder('retest-ios-running', JSON.stringify({ startTimeVersion: 1, pid: live.pid, startedAt: processStart(live.pid ?? 0) }))
    const unrecorded = await folder('retest-executor-unrecorded')
    const unreadable = await folder('retest-executor-unreadable', 'not a record')
    const other = await folder('another-tool-gone', JSON.stringify({ startTimeVersion: 1, pid: ended, startedAt: recordedStart }))
    const target = await folder('linked-target', JSON.stringify({ startTimeVersion: 1, pid: ended, startedAt: recordedStart }))
    await symlink(target, join(root, 'retest-executor-link'))
    const swept = await sweepOwnedFolders(systemTools, root)
    assert.deepEqual([...swept.removed].sort(), [gone])
    assert.equal(swept.kept, 4)
    assert.deepEqual(swept.problems, [])
    for (const kept of [taken, running, unrecorded, unreadable, other, target]) assert.equal((await stat(kept)).isDirectory(), true, `${kept} is kept`)
    assert.equal((await stat(join(root, 'retest-executor-link'))).isDirectory(), true, 'a link is never followed or deleted')
  })

  test('a sweep keeps a folder whose maker cannot be read', macDriver, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'retest-native-sweep-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    await mkdir(join(root, 'retest-executor-held'))
    await writeFile(join(root, 'retest-executor-held', 'retest-owner.json'), JSON.stringify({ startTimeVersion: 1, pid: process.pid, startedAt: recordedStart }))
    const failing = await scriptedPs(t, 'echo "ps: sysctl failed" >&2\nexit 1')
    const swept = await sweepOwnedFolders(failing.tools, root)
    assert.deepEqual([swept.removed, swept.kept], [[], 1])
    assert.equal((await stat(join(root, 'retest-executor-held'))).isDirectory(), true)
  })

  test('a start runs the selected Xcode\'s own xcodebuild, never the shim that execs it under the same pid', macDriver, async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'retest-native-xcrun-'))
    t.after(() => rm(folder, { recursive: true, force: true }))
    const xcrun = join(folder, 'xcrun')
    await writeFile(xcrun, '#!/bin/sh\nif [ "$1 $2" = "--find xcodebuild" ]; then echo /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild; exit 0; fi\nexit 64\n')
    await chmod(xcrun, 0o755)
    assert.equal(await selectedXcodebuild({ ...systemTools, xcrun, xcodebuild: xcodebuildShim }), '/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild')
    assert.equal(await selectedXcodebuild({ ...systemTools, xcrun, xcodebuild: '/Fakes/bin/xcodebuild' }), '/Fakes/bin/xcodebuild', 'any other path is run as given')
    const failing = join(folder, 'failing-xcrun')
    await writeFile(failing, '#!/bin/sh\necho "xcrun: error: unable to find utility" >&2\nexit 72\n')
    await chmod(failing, 0o755)
    const refused = await selectedXcodebuild({ ...systemTools, xcrun: failing, xcodebuild: xcodebuildShim })
    assert.match(typeof refused === 'string' ? refused : refused.problem, /could not find the selected Xcode's xcodebuild: xcrun --find xcodebuild ended with exit code 72/)
  })

  test('native cleanup clears 100 dead helpers from one signal snapshot and individually reads only the live root asynchronously', async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'retest-native-history-'))
    t.after(() => rm(folder, { recursive: true, force: true }))
    const child = new ChildProcess()
    const pid = 700101
    Object.defineProperty(child, 'pid', { value: pid })
    Object.defineProperty(child, 'stdout', { value: new PassThrough() })
    Object.defineProperty(child, 'stderr', { value: new PassThrough() })
    const root = { pid, parentPid: process.pid, groupId: pid, startedAt: 'birth', command: '/owned/executor' }
    let entries = [root, ...Array.from({ length: 100 }, (_, index) => ({ ...root, pid: pid + 1 + index, parentPid: pid, command: `/owned/helper-${index}` }))]
    const calls: string[] = []
    let cleaning = false
    const logFile = join(folder, 'output.log')
    const before = new Set(process.listeners('exit'))
    const owned = new OwnedProcess(child, logFile, openSync(logFile, 'a', 0o600), {
      command: '/owned/executor', args: [], logFile,
      ownershipSystem: {
        read: () => { if (cleaning) throw new Error('cleanup used a synchronous table'); return entries },
        readAsync: async () => { calls.push('table'); return entries },
        readProcess: () => { throw new Error('cleanup used a synchronous identity') },
        readProcessAsync: async (pid) => { calls.push(`identity ${pid}`); return entries.find((entry) => entry.pid === pid) },
        signal: (pid) => {
          calls.push(`signal ${pid}`); entries = []
          Object.defineProperty(child, 'exitCode', { value: 0, configurable: true })
          child.emit('exit', 0, null); child.emit('close', 0, null)
        },
      },
    })
    entries = [root]
    cleaning = true
    try {
      assert.deepEqual(await owned.stop(0), [])
      assert.deepEqual(calls.filter((call) => call.startsWith('identity')), [`identity ${pid}`])
      assert.deepEqual(calls.filter((call) => call.startsWith('signal')), [`signal ${pid}`])
      const signalAt = calls.indexOf(`signal ${pid}`)
      assert.deepEqual(calls.slice(signalAt - 2, signalAt + 1), ['table', `identity ${pid}`, `signal ${pid}`])
    } finally {
      cleaning = false; entries = []
      if (child.exitCode === null) { Object.defineProperty(child, 'exitCode', { value: 0, configurable: true }); child.emit('exit', 0, null); child.emit('close', 0, null) }
      for (const hook of process.listeners('exit')) if (!before.has(hook)) process.off('exit', hook)
      await owned.finishOutput(1000)
    }
  })

  // Takes `port` on `host` and keeps it, or answers undefined when something there holds it or the host lacks the address.
  async function hold(t: TestContext, host: string, port: number): Promise<number | undefined> {
    const server = createServer()
    const held = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false))
      server.listen({ port, host }, () => resolve(true))
    })
    if (!held) return undefined
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const address = server.address()
    return typeof address === 'object' && address !== null ? address.port : undefined
  }

  test('a port held on ::1 alone is not free, and the executor\'s port is drawn past it from below the ephemeral range', async (t) => {
    let held: number | undefined
    for (let port = 31_000; held === undefined && port < 31_200; port += 1) held = await hold(t, '::1', port)
    if (held === undefined) {
      t.skip('this host has no ::1, or no port from 31000 to 31199 was free on it')
      return
    }
    assert.equal(await freeOnLoopback(held), false, 'the listener on ::1 holds the port though 127.0.0.1 is free')
    const free = held + 200
    assert.equal(await freeOnLoopback(free), true, `port ${free} is free on both addresses`)
    const draws = [held, free].map((port) => (port - 20_000 + 0.5) / (49_152 - 20_000))
    t.mock.method(Math, 'random', () => draws.shift() ?? 0.5)
    assert.equal(await freePort(), free)
    assert.deepEqual(draws, [], 'the held port was drawn and passed over')
    const probe = await hold(t, '127.0.0.1', held)
    assert.equal(probe, held, '127.0.0.1 alone shows the port free')
  })

  test('a command that ignores SIGTERM is killed once the grace it is given has passed, the default one unless it is given another', macDriver, async (t) => {
    const [shortTool, standardTool] = await Promise.all([stubbornTool(t), stubbornTool(t)])
    const graced = async (tool: Awaited<ReturnType<typeof stubbornTool>>, graceMs: number | undefined): Promise<number> => {
      const stop = new AbortController()
      const running = runCommand(tool.path, [], { timeoutMs: 60_000, signal: stop.signal, ...(graceMs === undefined ? {} : { graceMs }) })
      const first = await Promise.race([tool.ready().then((said) => (said ? 'trapped' : 'silent')), running.then(() => 'ended')])
      assert.equal(first, 'trapped', 'the tool set its trap before anything signalled it')
      const stoppedAt = performance.now()
      stop.abort()
      const result = await running
      assert.equal(result.stopped, true)
      assert.deepEqual(result.cleanupProblems, [])
      return performance.now() - stoppedAt
    }
    const [short, standard] = await Promise.all([graced(shortTool, 300), graced(standardTool, undefined)])
    assert.ok(short >= 300, `a 300 ms grace ended the command ${short} ms after it was stopped`)
    assert.ok(standard >= terminationGraceMs, `the default grace ended the command ${standard} ms after it was stopped`)
    const apart = (terminationGraceMs - 300) / 2
    assert.ok(standard - short > apart, `the default grace took ${standard} ms and the 300 ms one ${short} ms, less than ${apart} ms apart`)
  })
})

describe('native desktop lock', () => {
  const lockModule = fileURLToPath(new URL('../../src/native/desktop-lock.ts', import.meta.url))
  const toolsModule = fileURLToPath(new URL('../../src/native/processes.ts', import.meta.url))

  async function folder(t: TestContext): Promise<string> {
    const made = await mkdtemp(join(tmpdir(), 'retest-native-lock-'))
    t.after(() => rm(made, { recursive: true, force: true }))
    return made
  }

  type Racer = {
    readonly ready: Promise<void>
    readonly said: Promise<{ readonly took: boolean; readonly message: string }>
    readonly pid: number
    readonly exited: Promise<void>
    start(): void
    end(): void
    noteAfterTakeover(): Promise<string>
  }

  // A process that loads its modules, signals `ready`, then tries to take the lock as soon as the test sends `go`
  // (no CPU spinloop). Told `note`, it tries to write the record; told `exit`, it leaves.
  async function spawnRacer(t: TestContext, root: string, lock: string): Promise<Racer> {
    const script = join(root, `racer-${Math.random().toString(36).slice(2)}.ts`)
    await writeFile(script, [
      `import { takeDesktopLock } from ${JSON.stringify(lockModule)}`,
      `import { systemTools } from ${JSON.stringify(toolsModule)}`,
      'let buffer = ""',
      'let taken',
      'const handle = async (line) => {',
      '  if (line === "go") {',
      `    taken = await takeDesktopLock({ path: ${JSON.stringify(lock)}, tools: systemTools })`,
      '    process.stdout.write(JSON.stringify({ took: taken.ok, message: taken.ok ? "" : taken.failure.message }) + "\\n")',
      '    return',
      '  }',
      '  if (line === "note" && taken?.ok) {',
      '    try { taken.lock.note({ runnerApps: [] }); process.stdout.write("noted\\n") } catch (error) { process.stdout.write(`refused: ${error instanceof Error ? error.message : String(error)}\\n`) }',
      '    return',
      '  }',
      '  if (line === "exit") process.exit(0)',
      '}',
      'process.stdin.setEncoding("utf8").on("data", (chunk) => {',
      '  buffer += chunk',
      '  for (let nl = buffer.indexOf("\\n"); nl !== -1; nl = buffer.indexOf("\\n")) {',
      '    const line = buffer.slice(0, nl).trim()',
      '    buffer = buffer.slice(nl + 1)',
      '    void handle(line)',
      '  }',
      '})',
      'process.stdout.write("ready\\n")',
    ].join('\n'))
    const child = spawn(process.execPath, ['--conditions=retest-source', script], { stdio: ['pipe', 'pipe', 'inherit'] })
    t.after(() => child.kill('SIGKILL'))
    const lines: string[] = []
    const waiting: ((line: string) => void)[] = []
    let partial = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      partial += chunk
      for (let nl = partial.indexOf('\n'); nl !== -1; nl = partial.indexOf('\n')) {
        const line = partial.slice(0, nl)
        partial = partial.slice(nl + 1)
        if (line.length === 0) continue
        const next = waiting.shift()
        if (next === undefined) lines.push(line)
        else next(line)
      }
    })
    const nextLine = (): Promise<string> => {
      const ready = lines.shift()
      if (ready !== undefined) return Promise.resolve(ready)
      return new Promise((resolve) => waiting.push(resolve))
    }
    const ready = nextLine().then((line) => {
      assert.equal(line, 'ready')
    })
    const said = ready.then(() => nextLine()).then((line) => {
      const value: unknown = JSON.parse(line)
      return isPlainObject(value) ? { took: value['took'] === true, message: typeof value['message'] === 'string' ? value['message'] : '' } : { took: false, message: line }
    })
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    return {
      ready,
      said,
      pid: child.pid ?? 0,
      exited,
      start: () => { child.stdin.write('go\n') },
      end: () => { child.stdin.write('exit\n') },
      noteAfterTakeover: () => {
        child.stdin.write('note\n')
        return nextLine()
      },
    }
  }

  async function startRacer(t: TestContext, root: string, lock: string): Promise<Racer> {
    const entry = await spawnRacer(t, root, lock)
    await entry.ready
    entry.start()
    return entry
  }

  async function recordOf(lock: string): Promise<Record<string, unknown> | undefined> {
    const text = await readFile(lock.replace(/\.lock$/, '.json'), 'utf8').catch(() => '')
    if (text.length === 0) return undefined
    const value: unknown = JSON.parse(text)
    return isPlainObject(value) ? value : undefined
  }

  test('four processes taking the desktop at once: exactly one holds it, every time, and the record names it', darwinOnly, async (t) => {
    const root = await folder(t)
    for (let round = 0; round < 2; round += 1) {
      const lock = join(root, `desktop-${round}.lock`)
      const racers = await Promise.all([0, 1, 2, 3].map(() => spawnRacer(t, root, lock)))
      await Promise.all(racers.map((entry) => entry.ready))
      for (const entry of racers) entry.start()
      const said = await Promise.all(racers.map((entry) => entry.said))
      assert.equal(said.filter((entry) => entry.took).length, 1, `round ${round}: ${JSON.stringify(said)}`)
      const winner = racers[said.findIndex((entry) => entry.took)]
      assert.equal((await recordOf(lock))?.['pid'], winner?.pid, 'the record names the process that holds the lock')
      for (const [index, entry] of said.entries()) if (!entry.took) assert.match(entry.message, /Another (Retest )?process/, `racer ${index}`)
      for (const entry of racers) entry.end()
      await Promise.all(racers.map((entry) => entry.exited))
    }
  })

  test('a refusal names the live holder by pid, how it was started and when it took the desktop', darwinOnly, async (t) => {
    const root = await folder(t)
    const lock = join(root, 'desktop.lock')
    const holder = await startRacer(t, root, lock)
    assert.equal((await holder.said).took, true)
    const refused = await takeDesktopLock({ path: lock, tools: systemTools })
    assert.equal(refused.ok, false)
    const message = !refused.ok ? refused.failure.message : ''
    assert.match(message, new RegExp(`Another Retest process \\(pid ${holder.pid}, started as ".*racer-.*\\.ts" at \\d{4}-\\d\\d-\\d\\dT`))
    holder.end()
    await holder.exited
  })

  test('a desktop this process holds says so, and a mismatched record with its live pid is refused by name', darwinOnly, async (t) => {
    const root = await folder(t)
    const lock = join(root, 'desktop.lock')
    const first = await takeDesktopLock({ path: lock, tools: systemTools })
    assert.ok(first.ok)
    if (!first.ok) return
    t.after(() => first.lock.release())
    const second = await takeDesktopLock({ path: lock, tools: systemTools })
    assert.match(!second.ok ? second.failure.message : '', /This process already holds the desktop lock/)
    await first.lock.release()
    const file = join(root, 'desktop.json')
    for (const startTimeVersion of [1, undefined]) {
      const original = JSON.stringify({ ...(startTimeVersion === undefined ? {} : { startTimeVersion }), pid: process.pid, startedAt: '2026-10-03T00:00:00.000Z', holderCommand: 'node earlier', runnerApps: [] })
      await writeFile(file, original)
      const third = await takeDesktopLock({ path: lock, tools: systemTools })
      try {
        assert.equal(third.ok, false)
        assert.equal(!third.ok && third.idle, true)
        assert.equal(third.ok ? '' : third.failure.message, startTimeVersion === 1
          ? `The Retest process recorded as the previous desktop holder (pid ${process.pid}) is present. A start-time mismatch cannot confirm it is gone. The record ${file} is kept. Remove ${file} once no runner is running.`
          : `Retest cannot confirm the recorded start time zone in the desktop record ${file}; recorded pid(s) ${process.pid} are present. The record and processes were left alone. Remove ${file} once no runner is running.`)
        assert.equal(await readFile(file, 'utf8'), original)
      } finally { if (third.ok) await third.lock.release() }
      await writeFile(file, JSON.stringify({ ...(startTimeVersion === undefined ? {} : { startTimeVersion }), pid: await endedPid(), startedAt: '2026-10-03T00:00:00.000Z', holderCommand: 'node gone', runnerApps: [] }))
      const gone = await takeDesktopLock({ path: lock, tools: systemTools })
      assert.ok(gone.ok, !gone.ok ? gone.failure.message : '')
      if (gone.ok) {
        assert.deepEqual(gone.recovered, [])
        await gone.lock.release()
      }
    }
  })

  test('a holder killed outright lets the desktop go at once, and the next taker recovers what its record names', darwinOnly, async (t) => {
    const fake = await fakeTools(t)
    const lock = join(fake.root, 'desktop.lock')
    const holder = await startRacer(t, fake.root, lock)
    assert.equal((await holder.said).took, true)
    const runner = spawn('sleep', ['600'], { detached: true, stdio: 'ignore' })
    t.after(() => runner.kill('SIGKILL'))
    const runnerCommand = '/Products/Debug/WebDriverAgentRunner-Runner.app/Contents/MacOS/WebDriverAgentRunner-Runner'
    await writeFile(join(fake.root, 'processes.json'), JSON.stringify([{ pid: runner.pid, command: runnerCommand }]))
    const record = await recordOf(lock)
    await writeFile(join(fake.root, 'desktop.json'), JSON.stringify({ ...record, runnerApps: [{ pid: runner.pid, command: runnerCommand, startedAt: processStart(runner.pid ?? 0) }] }))
    process.kill(holder.pid, 'SIGKILL')
    await holder.exited
    const taken = await takeDesktopLock({ path: lock, tools: fake.tools })
    assert.ok(taken.ok, !taken.ok ? taken.failure.message : '')
    if (!taken.ok) return
    t.after(() => taken.lock.release())
    assert.deepEqual(taken.recovered, [runner.pid])
    assert.equal(alive(runner.pid), false)
    assert.equal((await recordOf(lock))?.['pid'], process.pid, 'the record now names the new holder')
  })

  test('stale recovery ends recorded pids but refuses a group with unrecorded members', darwinOnly, async (t) => {
    const fake = await fakeTools(t)
    const lock = join(fake.root, 'desktop.lock')
    const runner = spawn('sleep', ['600'], { detached: true, stdio: 'ignore' })
    const xcodebuild = spawn('/bin/sh', ['-c', 'sleep 600 & wait'], { detached: true, stdio: 'ignore' })
    const stranger = spawn('sleep', ['600'], { detached: true, stdio: 'ignore' })
    t.after(() => {
      for (const child of [runner, stranger]) child.kill('SIGKILL')
      try {
        if (xcodebuild.pid !== undefined) process.kill(-xcodebuild.pid, 'SIGKILL')
      } catch {
        // The group is gone already, which is what the test wants.
      }
    })
    const listed = [
      { pid: runner.pid, command: '/Products/Debug/WebDriverAgentRunner-Runner.app/Contents/MacOS/WebDriverAgentRunner-Runner' },
      { pid: xcodebuild.pid, command: 'xcodebuild test-without-building -xctestrun /a.xctestrun -destination platform=macOS' },
      { pid: stranger.pid, command: '/Products/Debug/WebDriverAgentRunner-Runner.app/Contents/MacOS/WebDriverAgentRunner-Runner -other' },
    ]
    await writeFile(join(fake.root, 'processes.json'), JSON.stringify(listed))
    const started = (pid: number | undefined): string => processStart(pid ?? 0)
    const holder = await endedPid()
    await writeFile(join(fake.root, 'desktop.json'), JSON.stringify({ startTimeVersion: 1, pid: holder, startedAt: '2026-10-03T00:00:00.000Z', holderCommand: 'node gone', holderStartedAt: 'Sat Oct 3 00:00:00 2026', xcodebuild: { ...listed[1], startedAt: started(xcodebuild.pid) }, runnerApps: [{ ...listed[0], startedAt: started(runner.pid) }, { pid: stranger.pid, command: listed[0]?.command, startedAt: started(stranger.pid) }] }))
    const refused = await takeDesktopLock({ path: lock, tools: fake.tools })
    assert.equal(refused.ok, false)
    assert.match(!refused.ok ? refused.failure.message : '', /still has members whose launch ownership was not recorded; Retest left them alone/)
    assert.equal(alive(runner.pid), false)
    assert.equal(alive(xcodebuild.pid), false, 'only the persisted leader pid was ended')
    assert.equal(alive(stranger.pid), true, 'a process whose command line is not the recorded one is left alone')
    assert.equal((await recordOf(lock))?.['pid'], holder, 'the old record stays until its unrecorded members are gone')
  })

  test('a gone holder\'s record is kept, and the desktop refused, until what it names is confirmed ended', darwinOnly, async (t) => {
    const fake = await fakeTools(t)
    await fake.configure({ psFails: true })
    const lock = join(fake.root, 'desktop.lock')
    const runner = await endedPid()
    const left = { startTimeVersion: 1, pid: await endedPid(), startedAt: '2026-10-03T00:00:00.000Z', holderCommand: 'node gone', runnerApps: [{ pid: runner, command: 'x' }] }
    await writeFile(join(fake.root, 'desktop.json'), JSON.stringify(left))
    const refused = await takeDesktopLock({ path: lock, tools: fake.tools })
    assert.match(!refused.ok ? refused.failure.message : '', new RegExp(`could not read whether the Retest process that held the desktop before \\(pid ${left.pid}\\) still runs.*The record`))
    assert.deepEqual(await recordOf(lock), left, 'a failed holder identity reading does not release the record')
    await fake.configure({})
    const ps = join(fake.root, 'runner-reading-ps')
    await writeFile(ps, `#!/bin/sh\nif [ "$5" = "${runner}" ]; then echo "ps: could not run" >&2; exit 1; fi\nexec "${fake.tools.ps}" "$@"\n`)
    await chmod(ps, 0o755)
    const runnerRefused = await takeDesktopLock({ path: lock, tools: { ...fake.tools, ps } })
    assert.match(!runnerRefused.ok ? runnerRefused.failure.message : '', new RegExp(`could not read whether pid ${runner} is still running.*is kept, so a later start can try again`))
    assert.deepEqual(await recordOf(lock), left, 'the record still names what is left')
    await fake.configure({})
    const taken = await takeDesktopLock({ path: lock, tools: fake.tools })
    assert.ok(taken.ok, !taken.ok ? taken.failure.message : '')
    if (taken.ok) await taken.lock.release()
  })

  test('a runner app the gone holder never tied to its start is named and never ended, and its record kept until it is gone', darwinOnly, async (t) => {
    const fake = await fakeTools(t)
    const lock = join(fake.root, 'desktop.lock')
    const untied = spawn('sleep', ['600'], { detached: true, stdio: 'ignore' })
    t.after(() => untied.kill('SIGKILL'))
    const command = '/Products/Debug/WebDriverAgentRunner-Runner.app/Contents/MacOS/WebDriverAgentRunner-Runner'
    await writeFile(join(fake.root, 'processes.json'), JSON.stringify([{ pid: untied.pid, command }]))
    await writeFile(join(fake.root, 'desktop.json'), JSON.stringify({ startTimeVersion: 1, pid: await endedPid(), startedAt: '2026-10-03T00:00:00.000Z', holderCommand: 'node gone', runnerApps: [], untied: [{ pid: untied.pid, command, startedAt: processStart(untied.pid ?? 0) }] }))
    const refused = await takeDesktopLock({ path: lock, tools: fake.tools })
    assert.match(!refused.ok ? refused.failure.message : '', new RegExp(`A runner app \\(pid ${untied.pid}\\) appeared during that process's start, which ended before tying it to the start, so Retest did not end it`))
    assert.equal(alive(untied.pid), true)
    untied.kill('SIGKILL')
    await new Promise((resolve) => untied.once('exit', resolve))
    const taken = await takeDesktopLock({ path: lock, tools: fake.tools })
    assert.ok(taken.ok, !taken.ok ? taken.failure.message : '')
    if (taken.ok) await taken.lock.release()
  })

  test('a record Retest cannot read is never overwritten, and the desktop is refused by name', darwinOnly, async (t) => {
    const root = await folder(t)
    const lock = join(root, 'desktop.lock')
    await writeFile(join(root, 'desktop.json'), '{"pid": "not a number"')
    const refused = await takeDesktopLock({ path: lock, tools: systemTools })
    assert.match(!refused.ok ? refused.failure.message : '', /is not one Retest can read/)
    assert.equal(await readFile(join(root, 'desktop.json'), 'utf8'), '{"pid": "not a number"')
    const again = await takeDesktopLock({ path: lock, tools: systemTools })
    assert.match(!again.ok ? again.failure.message : '', /is not one Retest can read/)
  })

  test('a holder writes the record only while it holds the lock and the record is its own', darwinOnly, async (t) => {
    const root = await folder(t)
    const lock = join(root, 'desktop.lock')
    const taken = await takeDesktopLock({ path: lock, tools: systemTools })
    assert.ok(taken.ok)
    if (!taken.ok) return
    taken.lock.note({ runnerApps: [{ pid: 4242, command: 'runner' }] })
    assert.deepEqual((await recordOf(lock))?.['runnerApps'], [{ pid: 4242, command: 'runner' }])
    await writeFile(join(root, 'desktop.json'), JSON.stringify({ startTimeVersion: 1, pid: 99, startedAt: '2026-10-04T00:00:00.000Z', holderCommand: 'other', runnerApps: [] }))
    assert.throws(() => taken.lock.note({ runnerApps: [] }), /is not this process's/)
    await taken.lock.release()
    assert.equal((await recordOf(lock))?.['pid'], 99, 'a record that is not this holder\'s is not removed on release')
    assert.throws(() => taken.lock.note({ runnerApps: [] }), /already let go/)
  })

  test('a racer that took over keeps writing its own record while the others stay refused', darwinOnly, async (t) => {
    const root = await folder(t)
    const lock = join(root, 'desktop.lock')
    await writeFile(join(root, 'desktop.json'), JSON.stringify({ startTimeVersion: 1, pid: await endedPid(), startedAt: '2026-10-03T00:00:00.000Z', holderCommand: 'node gone', runnerApps: [] }))
    const racers = await Promise.all([0, 1, 2].map(() => spawnRacer(t, root, lock)))
    await Promise.all(racers.map((entry) => entry.ready))
    for (const entry of racers) entry.start()
    const said = await Promise.all(racers.map((entry) => entry.said))
    assert.equal(said.filter((entry) => entry.took).length, 1, JSON.stringify(said))
    const winner = racers[said.findIndex((entry) => entry.took)]
    assert.equal(await winner?.noteAfterTakeover(), 'noted')
    await sleep(50)
    assert.equal((await recordOf(lock))?.['pid'], winner?.pid)
    for (const entry of racers) entry.end()
    await Promise.all(racers.map((entry) => entry.exited))
  })

  // No process or kernel lock is started: the fake only supplies the pipe and exit events of a holder.
  async function fakeDesktopLock(t: TestContext) {
    const root = await folder(t)
    const holder = new ChildProcess()
    Object.defineProperty(holder, 'pid', { value: 6001 })
    const input = new PassThrough()
    Object.defineProperty(holder, 'stdin', { value: input })
    const signaled = t.mock.method(holder, 'kill', () => true)
    const lock = new DesktopLock(join(root, 'desktop.lock'), holder, { pid: process.pid, startedAt: '2026-10-04T00:00:00.000Z', holderCommand: 'node fake-owner', runnerApps: [] })
    await writeFile(lock.recordPath, JSON.stringify(lock.record))
    return { holder, input, signaled, lock }
  }

  test('release waits for the holder exit and leaves its record for the next kernel holder', async (t) => {
    const { holder, input, signaled, lock } = await fakeDesktopLock(t)
    const releasing = lock.release()
    assert.strictEqual(lock.release(), releasing, 'concurrent callers share the same cleanup')
    assert.equal(input.destroyed, true, 'closing the pipe asks the holder to exit')
    assert.deepEqual(await recordOf(lock.path), lock.record, 'the pending cleanup keeps its record')
    Object.defineProperty(holder, 'exitCode', { value: 0 })
    holder.emit('exit', 0, null)
    await releasing
    assert.deepEqual(await recordOf(lock.path), lock.record, 'the next kernel holder recovers the stale record')
    assert.equal(signaled.mock.callCount(), 0, 'cooperative cleanup sends no signal')
  })

  test('an unanswered holder exit is cleanup_failed, retains its record, and remains failed on repeated release', async (t) => {
    const { holder, signaled, lock } = await fakeDesktopLock(t)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const releasing = lock.release()
    const failure = assert.rejects(releasing, (error: unknown) => {
      assert.ok(error instanceof NativeError)
      assert.equal(error.failure.class, 'cleanup_failed')
      assert.match(error.message, /did not confirm its exit.*record .* is kept/)
      return true
    })
    t.mock.timers.tick(5000)
    await failure
    assert.deepEqual(await recordOf(lock.path), lock.record)
    assert.equal(signaled.mock.callCount(), 0, 'the deadline does not authorize a SIGKILL')
    assert.strictEqual(lock.release(), releasing, 'a failed cleanup never becomes a silent success')
    Object.defineProperty(holder, 'exitCode', { value: 0 })
    holder.emit('exit', 0, null)
    await assert.rejects(lock.release(), /did not confirm its exit/)
    assert.deepEqual(await recordOf(lock.path), lock.record, 'a late exit leaves recovery to the next holder')
  })

  test('a failed pipe close reports cleanup_failed without signaling or removing the record', async (t) => {
    const { input, signaled, lock } = await fakeDesktopLock(t)
    t.mock.method(input, 'destroy', () => { throw new Error('pipe close failed') })
    const releasing = lock.release()
    await assert.rejects(releasing, (error: unknown) => {
      assert.ok(error instanceof NativeError)
      assert.equal(error.failure.class, 'cleanup_failed')
      assert.match(error.message, /pipe close failed.*record .* is kept/)
      return true
    })
    assert.strictEqual(lock.release(), releasing)
    assert.deepEqual(await recordOf(lock.path), lock.record)
    assert.equal(signaled.mock.callCount(), 0)
  })

  test('an exit hook leaves both unconfirmed and exited holder records for the next kernel holder', async (t) => {
    const pending = await fakeDesktopLock(t)
    pending.lock.releaseNow()
    assert.equal(pending.input.destroyed, true)
    assert.deepEqual(await recordOf(pending.lock.path), pending.lock.record)
    assert.equal(pending.signaled.mock.callCount(), 0)
    const ended = await fakeDesktopLock(t)
    Object.defineProperty(ended.holder, 'exitCode', { value: 0 })
    ended.holder.emit('exit', 0, null)
    ended.lock.releaseNow()
    assert.deepEqual(await recordOf(ended.lock.path), ended.lock.record)
    assert.equal(ended.signaled.mock.callCount(), 0)
  })

  test('a holder clears its record once everything it named ended, and keeps naming itself', darwinOnly, async (t) => {
    const root = await folder(t)
    const lock = join(root, 'desktop.lock')
    const taken = await takeDesktopLock({ path: lock, tools: systemTools })
    assert.ok(taken.ok, !taken.ok ? taken.failure.message : '')
    if (!taken.ok) return
    t.after(() => taken.lock.release())
    taken.lock.note({ xcodebuild: { pid: 4241, command: 'xcodebuild test-without-building', startedAt: 'Mon Oct 5 09:00:00 2026' }, runnerApps: [{ pid: 4242, command: 'runner', startedAt: 'Mon Oct 5 09:00:01 2026' }], untied: [] })
    taken.lock.clear()
    const record = await recordOf(lock)
    assert.equal(record?.['pid'], process.pid)
    assert.equal(record?.['holderStartedAt'], processStart(process.pid), 'the holder names itself by pid and start')
    assert.deepEqual([record?.['xcodebuild'], record?.['runnerApps'], record?.['untied']], [undefined, [], []], 'no pid of the runner is left for a later start to read')
    await taken.lock.release()
    const leader = spawn('/bin/sleep', ['600'], { detached: true, stdio: 'ignore' })
    t.after(() => leader.kill('SIGKILL'))
    const next = await takeDesktopLock({ path: lock, tools: systemTools })
    assert.ok(next.ok, !next.ok ? next.failure.message : '')
    if (next.ok) await next.lock.release()
  })

  test('a record whose holder still runs is refused whole: nothing it names is ended or its group read', darwinOnly, async (t) => {
    const fake = await fakeTools(t)
    const lock = join(fake.root, 'desktop.lock')
    const runner = spawn('sleep', ['600'], { detached: true, stdio: 'ignore' })
    t.after(() => runner.kill('SIGKILL'))
    const command = '/Products/Debug/WebDriverAgentRunner-Runner.app/Contents/MacOS/WebDriverAgentRunner-Runner'
    const holder = spawn('sleep', ['600'], { stdio: 'ignore' })
    t.after(() => holder.kill('SIGKILL'))
    await writeFile(join(fake.root, 'processes.json'), JSON.stringify([{ pid: runner.pid, command }, { pid: holder.pid, command: 'node holder' }]))
    const record = { startTimeVersion: 1, pid: holder.pid, startedAt: '2026-10-03T00:00:00.000Z', holderCommand: 'node holder', holderStartedAt: processStart(holder.pid ?? 0), xcodebuild: { pid: runner.pid, command, startedAt: processStart(runner.pid ?? 0) }, runnerApps: [{ pid: runner.pid, command, startedAt: processStart(runner.pid ?? 0) }] }
    await writeFile(join(fake.root, 'desktop.json'), JSON.stringify(record))
    const refused = await takeDesktopLock({ path: lock, tools: fake.tools })
    assert.equal(!refused.ok ? refused.failure.message : '', `The Retest process recorded as the previous desktop holder (pid ${holder.pid}) is present. A start-time mismatch cannot confirm it is gone. The record ${join(fake.root, 'desktop.json')} is kept. Remove ${join(fake.root, 'desktop.json')} once no runner is running.`)
    assert.equal((await fake.calls()).some(call => call.tool === 'ps' && (call.args.includes(String(runner.pid)) || call.args.includes('-g'))), false, 'no runner identity or group read follows a live-holder refusal')
    assert.equal(!refused.ok && refused.idle, true, 'the refusal let the lock go and started nothing')
    assert.equal(alive(runner.pid), true, 'a running holder\'s runner is not ended')
    assert.deepEqual(await recordOf(lock), record)
  })

  test('a process a record names without a start is never ended: recovery refuses while its command runs', darwinOnly, async (t) => {
    const fake = await fakeTools(t)
    const lock = join(fake.root, 'desktop.lock')
    const runner = spawn('sleep', ['600'], { detached: true, stdio: 'ignore' })
    t.after(() => runner.kill('SIGKILL'))
    const command = '/Products/Debug/WebDriverAgentRunner-Runner.app/Contents/MacOS/WebDriverAgentRunner-Runner'
    await writeFile(join(fake.root, 'processes.json'), JSON.stringify([{ pid: runner.pid, command }]))
    await writeFile(join(fake.root, 'desktop.json'), JSON.stringify({ startTimeVersion: 1, pid: await endedPid(), startedAt: '2026-10-03T00:00:00.000Z', holderCommand: 'node gone', runnerApps: [{ pid: runner.pid, command }] }))
    const refused = await takeDesktopLock({ path: lock, tools: fake.tools })
    assert.match(!refused.ok ? refused.failure.message : '', new RegExp(`pid ${runner.pid} runs the command line the record names, which was written before records kept a start, so Retest did not end it`))
    assert.equal(alive(runner.pid), true)
  })

  test('a recorded runner with a mismatched start is left alive and its record kept until its pid is absent', darwinOnly, async (t) => {
    const fake = await fakeTools(t)
    const lock = join(fake.root, 'desktop.lock')
    const runner = spawn('sleep', ['600'], { detached: true, stdio: 'ignore' })
    t.after(() => runner.kill('SIGKILL'))
    const command = '/Products/Debug/WebDriverAgentRunner-Runner.app/Contents/MacOS/WebDriverAgentRunner-Runner'
    await writeFile(join(fake.root, 'processes.json'), JSON.stringify([{ pid: runner.pid, command }]))
    const file = join(fake.root, 'desktop.json')
    const original = JSON.stringify({ startTimeVersion: 1, pid: await endedPid(), startedAt: '2026-10-03T00:00:00.000Z', holderCommand: 'node gone', runnerApps: [{ pid: runner.pid, command, startedAt: 'Thu Jan 1 00:00:00 1970' }] })
    await writeFile(file, original)
    const refused = await takeDesktopLock({ path: lock, tools: fake.tools })
    assert.equal(refused.ok, false)
    assert.equal(!refused.ok && refused.idle, true)
    assert.ok((!refused.ok ? refused.failure.message : '').includes(`pid ${runner.pid} is present with a different identity; Retest left it alone. Remove ${file} once no runner is running.`))
    assert.equal(await readFile(file, 'utf8'), original)
    assert.equal(alive(runner.pid), true, 'the same command line under another start is not the recorded runner app')
    const ended = once(runner, 'exit')
    runner.kill('SIGKILL')
    await ended
    const gone = await takeDesktopLock({ path: lock, tools: fake.tools })
    assert.ok(gone.ok, !gone.ok ? gone.failure.message : '')
    if (gone.ok) await gone.lock.release()
  })

  test('a refusal because another process holds the desktop says it left nothing behind', darwinOnly, async (t) => {
    const root = await folder(t)
    const lock = join(root, 'desktop.lock')
    const holder = await startRacer(t, root, lock)
    assert.equal((await holder.said).took, true)
    const refused = await takeDesktopLock({ path: lock, tools: systemTools })
    assert.deepEqual(!refused.ok && [refused.failure.class, refused.idle], ['setup_failed', true])
    holder.end()
    await holder.exited
  })
})

describe('native executors', { concurrency: 4 }, () => {
  const bsdText = 'Fake BSD licence text\n'
  const apacheText = 'Fake Apache licence text\n'

  // The real pins with licence checksums of the fake texts, so the fake checkouts pass the licence check.
  const fakeBsd: PinnedLicense = { from: 'webdriveragent', path: 'LICENSE', copiedAs: 'WebDriverAgent-LICENSE.txt', spdx: 'BSD-3-Clause', sha256: sha256Hex(bsdText) }
  const fakeApache: PinnedLicense = { from: 'mac2', path: 'LICENSE', copiedAs: 'Apache-2.0-LICENSE.txt', spdx: 'Apache-2.0', sha256: sha256Hex(apacheText) }
  const testPins: NativePinSet = {
    toolchain: nativePins.toolchain,
    executors: {
      webdriveragent: { ...nativePins.executors.webdriveragent, licenses: [fakeBsd, fakeApache] },
      mac2: { ...nativePins.executors.mac2, licenses: [{ ...fakeApache, copiedAs: 'appium-mac2-driver-LICENSE.txt' }, fakeBsd] },
    },
  }
  const statusCodesHeader = '/*\n * Copyright (C) 2013 Neo Visionaries Inc.\n *\n * Licensed under the Apache License, Version 2.0 (the "License");\n */\n\n#ifndef FBHTTPStatusCodes_h\n'

  async function sources(fake: FakeTools, heads: { readonly webdriveragent?: string; readonly mac2?: string } = {}): Promise<{ readonly webdriveragent: string; readonly mac2: string }> {
    const webdriveragent = await fakeCheckout(fake.root, { name: 'WebDriverAgent', head: heads.webdriveragent ?? nativePins.executors.webdriveragent.commit, licenses: { LICENSE: bsdText, 'WebDriverAgentLib/Routing/FBHTTPStatusCodes.h': statusCodesHeader } })
    const mac2 = await fakeCheckout(fake.root, { name: 'appium-mac2-driver', head: heads.mac2 ?? nativePins.executors.mac2.commit, licenses: { LICENSE: apacheText, 'WebDriverAgentMac/WebDriverAgentLib/Routing/FBHTTPStatusCodes.h': statusCodesHeader } })
    await mkdir(join(mac2, 'WebDriverAgentMac', 'WebDriverAgentLib'), { recursive: true })
    await writeFile(join(mac2, 'WebDriverAgentMac', 'WebDriverAgentLib', 'FBLogger.h'), `/**\n * ${facebookBsdHeader.split('\n').join('\n * ')}\n */\n`)
    await writeFile(join(mac2, 'WebDriverAgentMac', 'WebDriverAgentLib', 'AMOwn.h'), '// Apache-2.0\n')
    return { webdriveragent, mac2 }
  }

  function ensure(fake: FakeTools, options: { readonly executor: 'webdriveragent' | 'mac2'; readonly sources: { readonly webdriveragent: string; readonly mac2: string }; readonly adoptFrom?: readonly string[]; readonly timeoutMs?: number }): ReturnType<typeof ensureExecutorBuild> {
    return ensureExecutorBuild({ ...options, pins: testPins, cacheRoot: join(fake.root, 'cache'), logFile: join(fake.root, 'build.log'), timeoutMs: options.timeoutMs ?? 30_000, tools: fake.tools, architecture: 'arm64' })
  }

  async function builds(fake: FakeTools): Promise<number> {
    return (await fake.calls()).filter((call) => call.tool === 'xcodebuild' && call.args[0] === 'build-for-testing').length
  }

  async function setUp(t: TestContext, tools: Record<string, unknown> = {}): Promise<FakeTools> {
    const fake = await fakeTools(t)
    await fake.configure(tools)
    return fake
  }

  test('the pin names the tested toolchain', () => {
    assert.deepEqual(nativePins.toolchain.xcode, { version: '26.5', build: '17F42' })
    assert.deepEqual(nativePins.toolchain.iosRuntimes, [{ version: '26.5', build: '23F77' }])
    assert.equal(nativePins.executors.webdriveragent.commit, '9d1d17ddb59e6097ddc3324b23ca9f4174507b12')
    assert.equal(nativePins.executors.mac2.commit, 'f38257191fa9f273a684f6a9c8c2b16d1272bd09')
    assert.equal(nativePins.executors.webdriveragent.licenses[0]?.sha256, 'd9910c6ba5e4c29ae415ee3ce875c9e18a60d8bc4d7fe2c2d104db2a718b1bb4')
    assert.equal(nativePins.executors.mac2.licenses[0]?.sha256, 'c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4')
  })

  test('on Xcode 27.0 WebDriverAgent builds into a folder of its own, and the macOS runner is refused with the Xcode to install', darwinOnly, async (t) => {
    assert.deepEqual(testedToolchains(nativePins.toolchain, 'webdriveragent').map(({ xcode, sdkVersion }) => [xcode.build, sdkVersion]), [['17F42', '26.5'], ['27A266a', '27.0']])
    assert.deepEqual(testedToolchains(nativePins.toolchain, 'mac2').map(({ xcode }) => xcode.build), ['17F42'])
    const fake = await setUp(t, { xcodeVersion: '27.0', xcodeBuild: '27A266a' })
    const source = await sources(fake)
    const built = await ensure(fake, { executor: 'webdriveragent', sources: source })
    assert.ok(built.ok, built.ok ? '' : built.failure.message)
    if (!built.ok) return
    const later = testedToolchains(testPins.toolchain, 'webdriveragent').at(-1)
    assert.ok(later !== undefined)
    assert.deepEqual([built.action, built.build.xcode, built.build.sdk], ['built', { version: '27.0', build: '27A266a' }, 'iphonesimulator27.0'])
    assert.ok(built.folder.endsWith(`webdriveragent-16.13.6-${pinKey(testPins.executors.webdriveragent, later, 'arm64')}`))
    assert.notEqual(pinKey(testPins.executors.webdriveragent, later, 'arm64'), pinKey(testPins.executors.webdriveragent, testPins.toolchain, 'arm64'))
    const mac = await ensure(fake, { executor: 'mac2', sources: source })
    assert.equal(!mac.ok && mac.failure.message, 'The macOS runner is pinned to Xcode 26.5 (17F42) and this Mac has Xcode 27.0 (27A266a). It uses XCTest internals, so only a tested Xcode build is used. Install Xcode 26.5 (17F42) and select it with xcode-select.')
    assert.equal(await builds(fake), 1, 'nothing was built for the macOS runner')
  })

  test('a build key changes with anything that changes the build and with nothing else', () => {
    const pin = nativePins.executors.mac2
    const key = pinKey(pin, nativePins.toolchain, 'arm64')
    assert.match(key, /^[0-9a-f]{16}$/)
    assert.equal(pinKey(pin, nativePins.toolchain, 'arm64'), key)
    assert.notEqual(pinKey(pin, { ...nativePins.toolchain, xcode: { version: '26.5', build: '17F43' } }, 'arm64'), key)
    assert.notEqual(pinKey({ ...pin, commit: '0'.repeat(40) }, nativePins.toolchain, 'arm64'), key)
    assert.notEqual(pinKey(pin, nativePins.toolchain, 'x86_64'), key)
  })

  test('a build runs once into a folder keyed by the pin, records its checksums and licences, and is reused after', darwinOnly, async (t) => {
    const fake = await setUp(t)
    const source = await sources(fake)
    const first = await ensure(fake, { executor: 'webdriveragent', sources: source })
    assert.ok(first.ok, first.ok ? '' : first.failure.message)
    if (!first.ok) return
    assert.equal(first.action, 'built')
    assert.match(first.folder, new RegExp(`webdriveragent-16\\.13\\.6-${pinKey(testPins.executors.webdriveragent, testPins.toolchain, 'arm64')}$`))
    assert.equal(first.build.productsSha256, await folderChecksum(first.build.products))
    assert.equal(first.build.codeDirectoryHash !== undefined, true)
    assert.equal(await readFile(join(first.folder, 'licenses', 'WebDriverAgent-LICENSE.txt'), 'utf8'), bsdText)
    assert.equal(await readFile(join(first.folder, 'licenses', 'Apache-2.0-LICENSE.txt'), 'utf8'), apacheText)
    assert.match(await readFile(join(first.folder, 'licenses', 'FBHTTPStatusCodes-NOTICE.txt'), 'utf8'), /Neo Visionaries Inc\.[\s\S]*Apache License, Version 2\.0/)
    assert.deepEqual(first.build.notices.map((notice) => notice.path.split('/').at(-1)), ['FBHTTPStatusCodes-NOTICE.txt'])
    const second = await ensure(fake, { executor: 'webdriveragent', sources: source })
    assert.equal(second.ok && second.action, 'reused')
    assert.equal(await builds(fake), 1, 'the second call built nothing')
  })

  test('the macOS runner carries its own licence, WebDriverAgent\'s and the BSD notice its borrowed files keep', darwinOnly, async (t) => {
    const fake = await setUp(t)
    const built = await ensure(fake, { executor: 'mac2', sources: await sources(fake) })
    assert.ok(built.ok, built.ok ? '' : built.failure.message)
    if (!built.ok) return
    assert.deepEqual(built.build.licenses.map((license) => license.spdx), ['Apache-2.0', 'BSD-3-Clause'])
    assert.equal(built.build.notices[0]?.files, 1)
    assert.equal(built.build.notices[1]?.path.endsWith('FBHTTPStatusCodes-NOTICE.txt'), true)
    const notice = await readFile(built.build.notices[0]?.path ?? '', 'utf8')
    assert.match(notice, /Copyright \(c\) 2015-present, Facebook, Inc\./)
    assert.match(notice, /WebDriverAgentMac\/WebDriverAgentLib\/FBLogger\.h/)
    assert.doesNotMatch(notice, /AMOwn/)
  })

  test('a built macOS runner that changed is refused, never built again', darwinOnly, async (t) => {
    const fake = await setUp(t)
    const source = await sources(fake)
    const built = await ensure(fake, { executor: 'mac2', sources: source })
    if (!built.ok) throw new Error(built.failure.message)
    await writeFile(join(built.build.products, 'WebDriverAgentRunner-Runner.app', 'runner'), 'changed')
    const again = await ensure(fake, { executor: 'mac2', sources: source })
    assert.match(!again.ok ? again.failure.message : '', /have checksum .*, not the recorded/)
    assert.equal(await builds(fake), 1)
  })

  test('an earlier build the pinned Xcode made is taken over in place', darwinOnly, async (t) => {
    const fake = await setUp(t)
    const source = await sources(fake)
    const earlier = join(fake.root, 'earlier-derived')
    const made = await ensureExecutorBuild({ executor: 'mac2', sources: source, pins: testPins, cacheRoot: join(fake.root, 'other-cache'), logFile: join(fake.root, 'build.log'), timeoutMs: 30_000, tools: fake.tools, architecture: 'arm64' })
    if (!made.ok) throw new Error(made.failure.message)
    await cp(made.build.derivedDataPath, earlier, { recursive: true })
    const adopted = await ensure(fake, { executor: 'mac2', sources: source, adoptFrom: [join(fake.root, 'missing'), earlier] })
    assert.ok(adopted.ok)
    if (!adopted.ok) return
    assert.equal(adopted.action, 'adopted')
    assert.equal(adopted.build.origin, 'adopted')
    assert.equal(adopted.build.derivedDataPath, earlier)
    assert.equal(adopted.build.productsSha256, made.build.productsSha256)
    assert.equal(await builds(fake), 1, 'only the earlier build ran xcodebuild')
  })

  test('an earlier build another Xcode made is not taken over', darwinOnly, async (t) => {
    const fake = await setUp(t, { xcodeBuild: '17F41' })
    const source = await sources(fake)
    const earlier = join(fake.root, 'earlier-derived')
    await ensureExecutorBuild({ executor: 'mac2', sources: source, pins: { ...testPins, toolchain: { ...testPins.toolchain, xcode: { version: '26.5', build: '17F41' } } }, cacheRoot: join(fake.root, 'other'), logFile: join(fake.root, 'build.log'), timeoutMs: 30_000, tools: fake.tools, architecture: 'arm64' }).then(async (made) => {
      if (!made.ok) throw new Error(made.failure.message)
      await cp(made.build.derivedDataPath, earlier, { recursive: true })
    })
    await fake.configure({})
    const result = await ensure(fake, { executor: 'mac2', sources: source, adoptFrom: [earlier] })
    assert.equal(result.ok && result.action, 'built')
  })

  for (const [name, tools, heads, message] of [
    ['an Xcode other than the pinned build', { xcodeBuild: '17F43' }, {}, /pinned to Xcode 26\.5 \(17F42\)/],
    ['a source at another commit', {}, { webdriveragent: '1'.repeat(40) }, /not the pinned 9d1d17dd/],
    ['a source with changed files', { dirtySource: true }, {}, /changes to tracked files/],
    ['a source with files the pinned commit does not hold', { untrackedSource: true }, {}, /holds 1 file\(s\) the pinned commit does not/],
  ] as const) {
    test(`${name} is refused before anything is built`, macDriver, async (t) => {
      const fake = await setUp(t, tools)
      const result = await ensure(fake, { executor: 'webdriveragent', sources: await sources(fake, heads) })
      assert.equal(!result.ok && result.failure.class, 'setup_failed')
      assert.match(!result.ok ? result.failure.message : '', message)
      assert.equal(await builds(fake), 0)
    })
  }

  test('a licence that is not the pinned text is refused', macDriver, async (t) => {
    const fake = await setUp(t)
    const source = await sources(fake)
    await writeFile(join(source.webdriveragent, 'LICENSE'), 'another licence\n')
    const result = await ensure(fake, { executor: 'webdriveragent', sources: source })
    assert.match(!result.ok ? result.failure.message : '', /not the pinned/)
  })

  async function lockHolder(t: TestContext, path: string): Promise<{ end(): Promise<void> }> {
    const holder = spawn('/usr/bin/lockf', ['-k', '-s', '-t', '0', path, '/bin/sh', '-c', 'echo locked; exec /bin/cat > /dev/null'], { stdio: ['pipe', 'pipe', 'ignore'] })
    const exited = new Promise<void>((resolve) => holder.once('exit', () => resolve()))
    const end = async (): Promise<void> => {
      holder.stdin.destroy()
      await exited
    }
    t.after(end)
    await new Promise<void>((resolve, reject) => {
      holder.stdout.once('data', () => {
        holder.stdout.destroy()
        resolve()
      })
      holder.once('exit', (code) => reject(new Error(`lockf exited with ${code ?? 'a signal'} before holding the lock`)))
    })
    return { end }
  }

  test('a build another live process holds is waited for, and refused when it is held past the build\'s time; a lock its dead holder left is taken over', darwinOnly, async (t) => {
    const fake = await setUp(t)
    const source = await sources(fake)
    const folder = join(fake.root, 'cache', `webdriveragent-16.13.6-${pinKey(testPins.executors.webdriveragent, testPins.toolchain, 'arm64')}`)
    await mkdir(folder, { recursive: true })
    const holder = await lockHolder(t, join(folder, 'build.lock'))
    const held = await ensure(fake, { executor: 'webdriveragent', sources: source, timeoutMs: 1000 })
    assert.match(!held.ok ? held.failure.message : '', /Another process holds the build lock .*build\.lock: it is building this executor/)
    assert.equal(await builds(fake), 0, 'nothing was built while the lock was held')
    // A second start of the same executor, as two iOS targets of one run start at once, waits for the first.
    const waiting = ensure(fake, { executor: 'webdriveragent', sources: source })
    await sleep(1000)
    assert.equal(await builds(fake), 0)
    await holder.end()
    const waited = await waiting
    assert.equal(waited.ok && waited.action, 'built')
    await writeFile(join(folder, 'build.lock'), '999999')
    const taken = await ensure(fake, { executor: 'webdriveragent', sources: source })
    assert.equal(taken.ok && taken.action, 'reused')
  })

  test('a build lock whose file is still empty, as a holder leaves it before writing anything, is never taken over', darwinOnly, async (t) => {
    const fake = await setUp(t)
    const source = await sources(fake)
    const folder = join(fake.root, 'cache', `webdriveragent-16.13.6-${pinKey(testPins.executors.webdriveragent, testPins.toolchain, 'arm64')}`)
    await mkdir(folder, { recursive: true })
    await lockHolder(t, join(folder, 'build.lock'))
    assert.equal(await readFile(join(folder, 'build.lock'), 'utf8'), '')
    const held = await ensure(fake, { executor: 'webdriveragent', sources: source, timeoutMs: 1000 })
    assert.equal(held.ok, false)
    assert.equal(await builds(fake), 0)
  })

  test('a user scheme of the runner\'s name in the checkout is refused, even where git ignores it', macDriver, async (t) => {
    const fake = await setUp(t)
    const source = await sources(fake)
    const schemes = join(source.mac2, 'WebDriverAgentMac', 'WebDriverAgentMac.xcodeproj', 'xcuserdata', 'someone.xcuserdatad', 'xcschemes')
    await mkdir(schemes, { recursive: true })
    await writeFile(join(schemes, 'WebDriverAgentRunner.xcscheme'), '<Scheme/>')
    const result = await ensure(fake, { executor: 'mac2', sources: source })
    assert.match(!result.ok ? result.failure.message : '', /user scheme .*WebDriverAgentRunner\.xcscheme that would replace the pinned WebDriverAgentRunner scheme/)
    assert.equal(await builds(fake), 0)
  })

  test('a missing checkout names the repository and the commit to clone', macDriver, async (t) => {
    const fake = await setUp(t)
    const result = await ensure(fake, { executor: 'webdriveragent', sources: { webdriveragent: join(fake.root, 'absent'), mac2: join(fake.root, 'absent-too') } })
    assert.match(!result.ok ? result.failure.message : '', /git clone https:\/\/github\.com\/appium\/WebDriverAgent .*absent && git -C .*absent checkout 9d1d17ddb59e6097ddc3324b23ca9f4174507b12/)
  })

  test('a build recorded before the pin named all its licence files gets them, products untouched', darwinOnly, async (t) => {
    const fake = await setUp(t)
    const source = await sources(fake)
    const first = await ensure(fake, { executor: 'webdriveragent', sources: source })
    if (!first.ok) throw new Error(first.failure.message)
    const record = join(first.folder, 'build.json')
    const older = { ...first.build, licenses: first.build.licenses.slice(0, 1), notices: [] }
    await writeFile(record, JSON.stringify(older))
    const again = await ensure(fake, { executor: 'webdriveragent', sources: source })
    assert.ok(again.ok)
    if (!again.ok) return
    assert.equal(again.action, 'reused')
    assert.equal(again.build.productsSha256, first.build.productsSha256)
    assert.deepEqual(again.build.notices.map((notice) => notice.path.split('/').at(-1)), ['FBHTTPStatusCodes-NOTICE.txt'])
    assert.equal(again.build.licenses.length, 2)
    assert.equal(await builds(fake), 1)
  })

  test('the build record is read only as a regular file: a link is never followed, a FIFO never waited on', { timeout: 15_000, ...macDriver }, async () => {
    const folder = tempFolder('retest-executor-record-')
    const record: ExecutorBuild = {
      schemaVersion: 1,
      executor: 'webdriveragent',
      version: nativePins.executors.webdriveragent.version,
      commit: nativePins.executors.webdriveragent.commit,
      key: 'key',
      xcode: nativePins.toolchain.xcode,
      sdk: 'iphonesimulator26.5',
      architecture: 'arm64',
      origin: 'built',
      derivedDataPath: join(folder, 'derived'),
      xctestrun: join(folder, 'runner.xctestrun'),
      products: join(folder, 'products'),
      productsSha256: sha256Hex('products'),
      xctestrunSha256: sha256Hex('xctestrun'),
      recordedAt: '2026-10-05T00:00:00.000Z',
      licenses: [],
      notices: [],
    }
    await writeFile(join(folder, 'build.json'), JSON.stringify(record))
    assert.deepEqual(await readBuildRecord(folder), { kind: 'found', build: record })
    const elsewhere = join(tempFolder('retest-executor-record-'), 'build.json')
    await rename(join(folder, 'build.json'), elsewhere)
    await symlink(elsewhere, join(folder, 'build.json'))
    assert.deepEqual(await readBuildRecord(folder), { kind: 'unreadable', problem: 'it is a link, not a file' })
    await rm(join(folder, 'build.json'))
    await writeFile(join(folder, 'build.json'), `${JSON.stringify(record)}${' '.repeat(1024 * 1024)}`)
    assert.match(JSON.stringify(await readBuildRecord(folder)), /it is \d+ bytes, more than the 1048576 a record Retest writes may take/)
    await rm(join(folder, 'build.json'))
    assert.equal(spawnSync('/usr/bin/mkfifo', [join(folder, 'build.json')]).status, 0)
    assert.deepEqual(await readBuildRecord(folder), { kind: 'unreadable', problem: 'it is a FIFO, not a file' })
  })

  test('a run reusing a build is refused by name, never held or misled, by a link or a FIFO at its record or test run file', darwinOnly, async (t) => {
    const fake = await setUp(t)
    const source = await sources(fake)
    const first = await ensure(fake, { executor: 'webdriveragent', sources: source })
    if (!first.ok) throw new Error(first.failure.message)
    const record = join(first.folder, 'build.json')
    const kept = join(fake.root, 'kept-build.json')
    await rename(record, kept)
    await symlink(kept, record)
    const linked = await ensure(fake, { executor: 'webdriveragent', sources: source })
    assert.equal(linked.ok ? linked.action : linked.failure.message, `The executor build record ${record} cannot be read: it is a link, not a file. Remove ${first.folder} to build again.`)
    await rm(record)
    assert.equal(spawnSync('/usr/bin/mkfifo', [record]).status, 0)
    const piped = await ensure(fake, { executor: 'webdriveragent', sources: source })
    assert.equal(piped.ok ? piped.action : piped.failure.message, `The executor build record ${record} cannot be read: it is a FIFO, not a file. Remove ${first.folder} to build again.`)
    await rm(record)
    await rename(kept, record)
    await rm(first.build.xctestrun)
    assert.equal(spawnSync('/usr/bin/mkfifo', [first.build.xctestrun]).status, 0)
    const runFile = await ensure(fake, { executor: 'webdriveragent', sources: source })
    assert.match(runFile.ok ? runFile.action : runFile.failure.message, new RegExp(`^The recorded WebDriverAgent test run file cannot be read: ${first.build.xctestrun.replaceAll('.', '\\.')} is a FIFO, not a file\\. Remove `))
    assert.equal(await builds(fake), 1, 'nothing was built again')
  })
})
