import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { isPlainObject, parse } from '../../src/protocol/schema.ts'
import { errorCode } from '../../src/shared/error-code.ts'
import { listAnswerSchema } from '../../src/session/wire.ts'
import { browserPath } from '../support/test-browser.ts'
import { configSource, isRunning, linkPackage, repositoryRoot, scratchFolder, sourceCommand, waitFor, writeFiles } from './cli-harness.ts'

// `retest mcp` as an MCP client starts it: a real process, spoken to over its pipes. Its open tool opens a browser
// through the session holder, a `retest session list` in another process sees that same session, its close tool closes
// it, and then no browser and no holder is left. Standard output carries messages and nothing else.

type Message = Readonly<Record<string, unknown>>

type Project = { folder: string; env: NodeJS.ProcessEnv }

const answerWithinMs = 90_000

// A project whose one app, web, is the browser the tests run, resolving Retest by its package name, with a temporary
// folder of its own that the server and the command share, as an agent's terminal and its MCP client do.
async function mcpProject(t: TestContext): Promise<Project> {
  const folder = await scratchFolder(t, 'retest-mcp-')
  await writeFiles(folder, { 'retest.config.ts': configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())} }) } }`) })
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const tmp = join(folder, 'tmp')
  await mkdir(tmp, { recursive: true })
  return { folder, env: { ...process.env, TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}) } }
}

// An MCP client of the smallest kind: it writes one message per line and reads the server's lines as they come.
class Client {
  readonly child: ChildProcessWithoutNullStreams
  readonly lines: string[] = []
  stderr = ''
  readonly #waiting = new Map<number, (message: Message) => void>()
  readonly exited: Promise<number | null>
  #next = 0
  #pending = ''

  constructor(project: Project) {
    const [executable = process.execPath, ...leading] = sourceCommand
    this.child = spawn(executable, [...leading, 'mcp'], { cwd: project.folder, env: project.env, windowsHide: true })
    this.child.stdout.setEncoding('utf8').on('data', (text: string) => this.#read(text))
    this.child.stderr.setEncoding('utf8').on('data', (text: string) => (this.stderr += text))
    this.exited = new Promise((resolve) => this.child.once('close', (code) => resolve(code)))
  }

  async request(method: string, params: Readonly<Record<string, unknown>> = {}): Promise<Message> {
    this.#next += 1
    const id = this.#next
    const answered = new Promise<Message>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} was not answered within ${answerWithinMs} ms. stderr:\n${this.stderr}`)), answerWithinMs)
      this.#waiting.set(id, (message) => {
        clearTimeout(timer)
        resolve(message)
      })
    })
    this.notify({ jsonrpc: '2.0', id, method, params })
    return answered
  }

  async result(method: string, params: Readonly<Record<string, unknown>> = {}): Promise<Message> {
    const message = await this.request(method, params)
    const result = message['result']
    assert.ok(isPlainObject(result), `${method} has a result: ${JSON.stringify(message)}`)
    return result
  }

  // A tool's result: its one text, and whether it is an error.
  async tool(name: string, args: Readonly<Record<string, unknown>>): Promise<{ text: string; isError: boolean }> {
    const result = await this.result('tools/call', { name, arguments: args })
    const content = result['content']
    assert.ok(Array.isArray(content) && content.length === 1, JSON.stringify(result))
    const item: unknown = content[0]
    assert.ok(isPlainObject(item) && typeof item['text'] === 'string', JSON.stringify(result))
    return { text: String(item['text']), isError: result['isError'] === true }
  }

  notify(message: Readonly<Record<string, unknown>>): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  #read(text: string): void {
    this.#pending += text
    const parts = this.#pending.split('\n')
    this.#pending = parts.pop() ?? ''
    for (const part of parts) {
      const line = part.replace(/\r$/, '')
      this.lines.push(line)
      const message: unknown = JSON.parse(line)
      assert.ok(isPlainObject(message) && message['jsonrpc'] === '2.0', `standard output holds only messages: ${line}`)
      const id = message['id']
      if (typeof id === 'number') this.#waiting.get(id)?.(message)
    }
  }
}

// One `retest` command from source, run to its end.
function retest(project: Project, args: readonly string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const [executable = process.execPath, ...leading] = sourceCommand
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...leading, ...args], { cwd: project.folder, env: project.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (text: string) => (stdout += text))
    child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`retest ${args.join(' ')} did not end within ${answerWithinMs} ms. stderr:\n${stderr}`))
    }, answerWithinMs)
    child.once('error', reject)
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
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

// After the test, whatever it left running is ended, so a failure leaves nothing behind.
function endAfter(t: TestContext, client: Client, found: { holder?: number; browsers: number[] }): void {
  t.after(async () => {
    if (client.child.exitCode === null && client.child.signalCode === null) client.child.kill('SIGKILL')
    const { holder } = found
    if (holder !== undefined && isRunning(holder)) {
      process.kill(holder, 'SIGTERM')
      await sleep(5000) // a holder told to stop gets a moment to close its browsers before it is killed
      if (isRunning(holder)) process.kill(holder, 'SIGKILL')
    }
    for (const pid of found.browsers) {
      if (browserGone(pid)) continue
      if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL')
      else if (isRunning(pid)) process.kill(pid, 'SIGKILL')
    }
  })
}

test('an MCP client opens a browser through the open tool, the command line sees it, and the close tool leaves nothing running', { timeout: 300_000 }, async (t) => {
  const project = await mcpProject(t)
  const client = new Client(project)
  const found: { holder?: number; browsers: number[] } = { browsers: [] }
  endAfter(t, client, found)

  const initialized = await client.result('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'the integration test', version: '1.0.0' } })
  assert.equal(initialized['protocolVersion'], '2025-11-25')
  assert.match(String(initialized['instructions']), /Never change a check to get green\./, 'the skill is the instructions')
  client.notify({ jsonrpc: '2.0', method: 'notifications/initialized' })
  const listed = (await client.result('tools/list'))['tools']
  const tools = Array.isArray(listed) ? listed.map((each: unknown) => (isPlainObject(each) ? each['name'] : undefined)) : []
  assert.deepEqual(tools, ['run', 'open', 'look', 'try', 'close'])

  const opened = await client.tool('open', {})
  assert.equal(opened.isError, false, opened.text)
  assert.match(opened.text, /^Session s1 is open: the app web, target chromium, in /)

  const command = await retest(project, ['session', 'list', '--json'])
  assert.equal(command.code, 0, `stdout:\n${command.stdout}\nstderr:\n${command.stderr}`)
  const printed: unknown = JSON.parse(command.stdout)
  assert.ok(isPlainObject(printed) && printed['ok'] === true, command.stdout)
  const sessions = parse(listAnswerSchema, printed['answer'])
  assert.ok(sessions.ok, command.stdout)
  const [session] = sessions.value.sessions
  assert.ok(session !== undefined && sessions.value.holder !== null, 'another process sees the session the server opened')
  found.holder = sessions.value.holder.pid
  found.browsers = session.browser.processIds
  assert.deepEqual([sessions.value.sessions.length, session.id, session.app, session.engine], [1, 's1', 'web', 'chromium'])
  assert.ok(session.browser.processIds.length > 0 && session.browser.processIds.every(isRunning), 'its browser is open')

  const closed = await client.tool('close', { session: 's1' })
  assert.deepEqual(closed, { text: 'Session s1 is closed.\nNo session is open now, so the session holder ends.', isError: false })
  await waitFor('the browser to end after the close tool', () => session.browser.processIds.every(browserGone), 30_000)
  const holder = sessions.value.holder.pid
  await waitFor('the holder to end with its last session', () => !isRunning(holder), 30_000)

  client.child.stdin.end()
  const deadline = setTimeout(() => client.child.kill('SIGKILL'), 30_000)
  const code = await client.exited
  clearTimeout(deadline)
  assert.equal(code, 0, `the server ends with 0 when its input ends. stderr:\n${client.stderr}`)
  assert.equal(client.lines.length, 4, 'four requests, four lines, and nothing else on standard output')
  assert.match(client.stderr, /^retest mcp \S+: serving .+retest\.config\.ts on standard input and output\.\r?\n/)
})
