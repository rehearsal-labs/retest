import type { TestContext } from 'node:test'
import type { Schema } from '../../src/protocol/schema.ts'
import type { LastHolder } from '../../src/session/wire.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { isPlainObject, parse } from '../../src/protocol/schema.ts'
import { errorCode } from '../../src/shared/error-code.ts'
import { closeAnswerSchema, lastHolderSchema, listAnswerSchema, openAnswerSchema } from '../../src/session/wire.ts'
import { browserPath } from '../support/test-browser.ts'
import { configSource, isRunning, linkPackage, repositoryRoot, scratchFolder, sourceCommand, waitFor, writeFiles } from './cli-harness.ts'

// The point of the session holder: separate `retest session` commands, each a process of its own that exits, reach one
// open browser. Each command here is a new process; the holder the first one starts outlives it, and ends with its last
// session, taking its browser with it. A holder killed outright leaves no browser on macOS and Linux; on Windows this
// file reports what it found.

type Command = { code: number | null; stdout: string; stderr: string }

type Project = { folder: string; env: NodeJS.ProcessEnv }

const commandWithinMs = 90_000

// A project whose one app, web, is the browser the tests run, in a folder that resolves Retest by its package name, with
// a temporary folder of its own that every command of the test shares, as the commands of one terminal do.
async function sessionProject(t: TestContext, extra: Readonly<Record<string, string>> = {}): Promise<Project> {
  const folder = await scratchFolder(t, 'retest-session-')
  await writeFiles(folder, { 'retest.config.ts': configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())} }) } }`) })
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const tmp = join(folder, 'tmp')
  await mkdir(tmp, { recursive: true })
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}), ...extra }
  return { folder, env }
}

// One `retest` command from source, run to its end. It resolves only once the command has exited and its output has
// closed, so a command that left a process holding its output would never resolve.
function retest(project: Project, args: readonly string[]): Promise<Command> {
  const [executable = process.execPath, ...leading] = sourceCommand
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...leading, ...args], { cwd: project.folder, env: project.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (text: string) => (stdout += text))
    child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`retest ${args.join(' ')} did not end within ${commandWithinMs} ms. stderr:\n${stderr}`))
    }, commandWithinMs)
    child.once('error', reject)
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

// The answer a `--json` command printed, read with its call's schema.
function answerOf<T>(command: Command, schema: Schema<T>): { answer: T; lastHolder: LastHolder | undefined } {
  assert.equal(command.code, 0, `the command succeeded. stdout:\n${command.stdout}\nstderr:\n${command.stderr}`)
  const printed: unknown = JSON.parse(command.stdout)
  assert.ok(isPlainObject(printed) && printed['ok'] === true, command.stdout)
  const read = parse(schema, printed['answer'])
  assert.ok(read.ok, read.ok ? '' : JSON.stringify(read.issues))
  const last = printed['lastHolder'] === undefined ? undefined : parse(lastHolderSchema, printed['lastHolder'])
  if (last !== undefined) assert.ok(last.ok, 'lastHolder is one of the wire')
  return { answer: read.value, lastHolder: last?.ok === true ? last.value : undefined }
}

// The refusal a `--json` command printed.
function refusalOf(command: Command): { refused: unknown; message: unknown } {
  assert.equal(command.code, 2, `the command was refused. stdout:\n${command.stdout}\nstderr:\n${command.stderr}`)
  const printed: unknown = JSON.parse(command.stdout)
  assert.ok(isPlainObject(printed) && printed['ok'] === false && isPlainObject(printed['failure']), command.stdout)
  const failure = printed['failure']
  return { refused: isPlainObject(failure['details']) ? failure['details']['refused'] : undefined, message: failure['message'] }
}

// Whether a browser has ended: its main process, and on macOS and Linux every process of the group it leads.
function browserGone(pid: number): boolean {
  if (isRunning(pid)) return false
  if (process.platform === 'win32') return true
  try {
    process.kill(-pid, 0)
    return false
  } catch (error) {
    return errorCode(error) === 'ESRCH'
  }
}

// After the test, whatever this test's holder and browser left running is ended, so a failure leaves nothing behind.
function endAfter(t: TestContext, holderPid: number, browserPids: readonly number[]): void {
  t.after(async () => {
    if (isRunning(holderPid)) {
      process.kill(holderPid, 'SIGTERM')
      await sleep(5000) // a holder told to stop gets a moment to close its browsers before it is killed
      if (isRunning(holderPid)) process.kill(holderPid, 'SIGKILL')
    }
    for (const pid of browserPids) {
      if (browserGone(pid)) continue
      if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL')
      else if (isRunning(pid)) process.kill(pid, 'SIGKILL')
    }
  })
}

test('three separate commands reach one open browser, and the browser is gone after the close', { timeout: 240_000 }, async (t) => {
  const project = await sessionProject(t)
  const opened = answerOf(await retest(project, ['session', 'open', '--json']), openAnswerSchema)
  const { session, holder } = opened.answer
  endAfter(t, holder.pid, session.browser.processIds)
  assert.deepEqual([session.id, session.app, session.target, session.engine], ['s1', 'web', 'chromium', 'chromium'])
  assert.ok(session.browser.processIds.length > 0)
  assert.ok(isRunning(holder.pid), 'the holder outlived the command that started it')
  assert.ok(session.browser.processIds.every(isRunning), 'the browser is open after its command exited')

  const listed = answerOf(await retest(project, ['session', 'list', '--json']), listAnswerSchema)
  assert.deepEqual(listed.answer.sessions.map((each) => [each.id, each.browser.processIds]), [[session.id, session.browser.processIds]], 'a second process sees the same session in the same browser')
  assert.equal(listed.answer.holder?.pid, holder.pid, 'and reaches the same holder')

  const closed = answerOf(await retest(project, ['session', 'close', session.id, '--json']), closeAnswerSchema)
  assert.deepEqual(closed.answer, { session: { id: session.id, ending: 'ended' }, holderEnding: true })
  await waitFor('the browser to end after the close', () => session.browser.processIds.every(browserGone), 30_000)
  await waitFor('the holder to end with its last session', () => !isRunning(holder.pid), 30_000)

  const after = answerOf(await retest(project, ['session', 'list', '--json']), listAnswerSchema)
  assert.deepEqual(after.answer, { sessions: [], holder: null })
  assert.equal(after.lastHolder?.kind, 'ended')
  assert.deepEqual(after.lastHolder?.kind === 'ended' ? [after.lastHolder.why, after.lastHolder.sessions] : [], ['last-session-ended', [{ id: session.id, app: 'web', ending: 'ended' }]])
})

test('a holder killed outright leaves no browser, the next command says it died, and the next open starts a new one', { timeout: 240_000 }, async (t) => {
  const project = await sessionProject(t)
  const opened = answerOf(await retest(project, ['session', 'open', '--json']), openAnswerSchema)
  const { session, holder } = opened.answer
  endAfter(t, holder.pid, session.browser.processIds)
  process.kill(holder.pid, 'SIGKILL')
  await waitFor('the killed holder to end', () => !isRunning(holder.pid), 10_000)
  const deadline = performance.now() + 30_000
  while (!session.browser.processIds.every(browserGone) && performance.now() < deadline) await sleep(100) // looks again until the deadline, which is what bounds the wait
  const left = session.browser.processIds.filter((pid) => !browserGone(pid))
  if (process.platform === 'win32') t.diagnostic(`windows: 30 s after the holder was killed outright, ${left.length === 0 ? 'its browser had ended' : `browser processes ${left.join(', ')} were still running`}`)
  else assert.deepEqual(left, [], 'no browser outlived the killed holder')

  const listed = answerOf(await retest(project, ['session', 'list', '--json']), listAnswerSchema)
  assert.deepEqual(listed.answer, { sessions: [], holder: null })
  assert.deepEqual(listed.lastHolder, { kind: 'died', pid: holder.pid, startedAt: holder.startedAt })
  const closing = refusalOf(await retest(project, ['session', 'close', session.id, '--json']))
  assert.equal(closing.refused, 'holder-died')

  const reopened = answerOf(await retest(project, ['session', 'open', '--json']), openAnswerSchema)
  endAfter(t, reopened.answer.holder.pid, reopened.answer.session.browser.processIds)
  assert.deepEqual(reopened.lastHolder, { kind: 'died', pid: holder.pid, startedAt: holder.startedAt }, 'the open says the holder before died')
  assert.notEqual(reopened.answer.holder.pid, holder.pid, 'a new holder answers')
  assert.equal(reopened.answer.session.id, 's2', 'the new holder hands out no id the dead one used')
  const closed = answerOf(await retest(project, ['session', 'close', '--json']), closeAnswerSchema)
  assert.equal(closed.answer.session?.id, 's2')
  await waitFor('the new browser to end after the close', () => reopened.answer.session.browser.processIds.every(browserGone), 30_000)
  await waitFor('the new holder to end', () => !isRunning(reopened.answer.holder.pid), 30_000)
})

test('a session nothing calls ends after its idle time, a setting of the command that started the holder', { timeout: 240_000 }, async (t) => {
  const project = await sessionProject(t, { RETEST_SESSION_IDLE_MS: '3000' })
  const opened = answerOf(await retest(project, ['session', 'open', '--json']), openAnswerSchema)
  const { session, holder } = opened.answer
  endAfter(t, holder.pid, session.browser.processIds)
  await waitFor('the idle session to end, and its holder and browser with it', () => !isRunning(holder.pid) && session.browser.processIds.every(browserGone), 60_000)
  const listed = answerOf(await retest(project, ['session', 'list', '--json']), listAnswerSchema)
  assert.equal(listed.lastHolder?.kind, 'ended')
  const endings = listed.lastHolder?.kind === 'ended' ? listed.lastHolder.sessions.map((each) => each.ending) : []
  assert.ok(endings[0] === 'caller_silent' || endings[0] === 'stopped', `the session ended for want of a call, as ${endings.join(', ')}`)
  const closing = refusalOf(await retest(project, ['session', 'close', session.id, '--json']))
  assert.equal(closing.refused, 'session-ended')
})
