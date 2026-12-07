import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/driver/contract.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { isPlainObject, parse } from '../../src/protocol/schema.ts'
import { holderPlace, thisSystem } from '../../src/session/place.ts'
import { listAnswerSchema } from '../../src/session/wire.ts'
import { errorCode } from '../../src/shared/error-code.ts'
import { browserPath } from '../support/test-browser.ts'
import { configSource, environmentOutsideJob, freePort, isRunning, linkPackage, repositoryRoot, scratchFolder, sourceCommand, waitFor, writeFiles } from './cli-harness.ts'
import { filesHolding, reformattedForms, textHolds } from './secret-search.ts'

type Command = { code: number | null; stdout: string; stderr: string }
type Message = Readonly<Record<string, unknown>>
type Project = { folder: string; env: NodeJS.ProcessEnv }
type Values = { token: string; code: string; link: string }

const commandWithinMs = 120_000
const answerWithinMs = 90_000
const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const engineLabels: Readonly<Record<WebEngine, string>> = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' }

// Letters and digits made up for this run, so no part of ten characters of them is in anything a browser or Retest
// writes of its own.
function madeUp(length: number): string {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789'
  return [...randomBytes(length)].map((byte) => letters[byte % letters.length]).join('')
}

const signIn = `<!doctype html><meta charset="utf-8"><title>Sign up · Session secrets</title>
<h1>Sign up</h1>
<label>Token <input name="token"></label>
<label>Code <input name="code"></label>
<button type="button" id="send">Send code</button>
<p role="status" id="sent"></p>
<script>
document.getElementById('send').addEventListener('click', async () => {
  await fetch('/send', { method: 'POST' })
  document.getElementById('sent').textContent = 'Sent'
})
</script>`

// The app: the sign-up page; `/token` gives the function secret's value, so no file holds it; `/send` puts a message
// with a code and a sign-in link in the outbox, which `/outbox` gives the inbox's function; the link's page shows its
// own token in its heading, as a careless app might.
async function startSite(t: TestContext, values: Values): Promise<string> {
  const outbox: unknown[] = []
  let origin = ''
  const answer = (response: ServerResponse, type: string, body: string): void => {
    response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
    response.end(body)
  }
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const path = request.url ?? '/'
    if (path === '/') return answer(response, 'text/html; charset=utf-8', signIn)
    if (path === '/token') return answer(response, 'text/plain', values.token)
    if (path === '/outbox') return answer(response, 'application/json', JSON.stringify(outbox))
    if (request.method === 'POST' && path === '/send') {
      const link = `${origin}/magic/${values.link}`
      outbox.unshift({ subject: 'Your code', from: 'shop@example.test', text: `Your code is ${values.code}. Sign in at ${link}`, codes: [values.code], links: [{ url: link, text: 'Sign in' }], receivedAt: Date.now() })
      return answer(response, 'text/plain', 'sent')
    }
    if (path === `/magic/${values.link}`) return answer(response, 'text/html; charset=utf-8', `<!doctype html><title>Signed in</title><h1>Signed in with ${values.link}</h1>`)
    response.writeHead(404)
    response.end('Not found')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  origin = `http://127.0.0.1:${address.port}`
  return origin
}

function targetOf(engine: WebEngine, baseUrl: string): string {
  if (engine === 'chromium') return `chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(baseUrl)} })`
  return `{ browser: '${engine}', baseUrl: ${JSON.stringify(baseUrl)} }`
}

function retest(project: Project, args: readonly string[], withinMs = commandWithinMs): Promise<Command> {
  const [executable = process.execPath, ...leading] = sourceCommand
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...leading, ...args], { cwd: project.folder, env: project.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (text: string) => (stdout += text))
    child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`retest ${args.join(' ')} did not end within ${withinMs} ms. stderr:\n${stderr}`))
    }, withinMs)
    child.once('error', reject)
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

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

// --- Session secrets across engines (session-secrets) ---

for (const engine of engines) {
  const on = engine === 'chromium' ? '' : `, on ${engineLabels[engine]}`
  test(`an opened session hides a function secret, an inbox code and a link one line read from every later line, look and file${on}`, { timeout: 600_000 }, (t) => runSecretSession(t, engine))
}

async function runSecretSession(t: TestContext, engine: WebEngine): Promise<void> {
  const values: Values = { token: madeUp(16), code: madeUp(10), link: madeUp(24) }
  const site = await startSite(t, values)
  const folder = await scratchFolder(t, 'retest-session-secrets-')
  const inbox = `async ({ signal }) => (await fetch(${JSON.stringify(`${site}/outbox`)}, { signal })).json()`
  const token = `async () => (await fetch(${JSON.stringify(`${site}/token`)})).text()`
  await writeFiles(folder, { 'retest.config.ts': configSource(`{ apps: { web: ${targetOf(engine, site)} }, secrets: { token: ${token} }, inboxes: { owner: ${inbox} } }`) })
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const tmp = join(folder, 'tmp')
  await mkdir(tmp, { recursive: true })
  const project: Project = { folder, env: { ...environmentOutsideJob(), TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}) } }
  const browsers: number[] = []
  const holders: number[] = []
  const printed: string[] = []
  // On Windows a running Chromium holds some files of its profile for itself alone; the search names them.
  const locked = (paths: readonly string[]): void => t.diagnostic(`not read, held by the running browser for itself alone: ${paths.join(', ')}`)
  t.after(() => {
    for (const pid of holders) if (isRunning(pid)) process.kill(pid, 'SIGKILL')
    for (const pid of browsers) if (!browserGone(pid)) process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL')
  })
  const command = async (what: string, args: readonly string[], exit: number): Promise<string> => {
    const done = await retest(project, args)
    printed.push(done.stdout, done.stderr)
    t.diagnostic(`${what}, exit ${String(done.code)}:`)
    for (const line of `${done.stdout}${done.stderr}`.trimEnd().split('\n')) t.diagnostic(line)
    assert.equal(done.code, exit, `${what}: ${done.stdout}${done.stderr}`)
    return done.stdout
  }
  const tried = (what: string, line: string, exit: number): Promise<string> => command(what, ['session', 'try', line], exit)
  const holdsNone = (what: string, text: string): void => {
    for (const [name, value] of Object.entries(values)) assert.equal(textHolds(text, value), false, `${what} holds nothing of the ${name}`)
  }

  await command('retest session open', ['session', 'open'], 0)
  const listed = await command('retest session list', ['session', 'list', '--json'], 0)
  const answer: unknown = JSON.parse(listed)
  const sessions = isPlainObject(answer) ? parse(listAnswerSchema, answer['answer']) : undefined
  assert.ok(sessions?.ok === true, listed)
  browsers.push(...(sessions.value.sessions[0]?.browser.processIds ?? []))
  if (sessions.value.holder !== null) holders.push(sessions.value.holder.pid)

  await tried('try goto', "await page.goto('/')", 0)
  await tried('try the function secret', "await page.getByLabel('Token').fill(secret('token'))", 0)
  const tokenCheck = await tried('a later line fails a check of the field', "await expect(page.getByLabel('Token')).toHaveValue('not the token', { timeout: 1000 })", 1)
  assert.match(tokenCheck, /\{\{token\}\}/, 'the failed check saw the value, and says it by the name of the secret')
  holdsNone('the failed check of the token', tokenCheck)

  await tried('try send', "await page.getByRole('button', { name: 'Send code' }).click()", 0)
  await tried('try the inbox code', "await page.getByLabel('Code').fill((await inbox('owner').latest({ subject: 'Your code' })).code)", 0)
  const codeCheck = await tried('a later line fails a check of the code', "await expect(page.getByLabel('Code')).toHaveValue('not the code', { timeout: 1000 })", 1)
  assert.match(codeCheck, /\{\{code[^}]*\}\}/, 'the failed check saw the code, and says it by its placeholder')
  holdsNone('the failed check of the code', codeCheck)

  const look = await command('retest session look', ['session', 'look'], 0)
  holdsNone('the look', look)
  assert.match(look, /textbox "Token" \[secret\]: value withheld\n/, 'the field the function secret was typed into says its value is withheld')
  assert.match(look, /textbox "Code" \[secret\]: value withheld\n/, "and so does the field the inbox's code was typed into")
  assert.deepEqual(filesHolding(folder, values.token, locked), [], 'while the session is open, no file of the project holds the function secret')
  assert.deepEqual(filesHolding(folder, values.code, locked), [], 'nor the code')

  await tried('try the link', "await page.goto((await inbox('owner').latest({ subject: 'Your code' })).link())", 0)
  const linkCheck = await tried('a later line fails a check of the page the link opened', "await expect(page.getByRole('heading')).toHaveText('Not signed in', { timeout: 1000 })", 1)
  holdsNone('the failed check on the page the link opened', linkCheck)
  const linked = await command('retest session look, on the page the link opened', ['session', 'look'], 0)
  holdsNone('the look of the page the link opened', linked)
  assert.match(linked, /\n {2}page {5}http:\/\/127\.0\.0\.1:\d+\/magic\/(?:…|\{\{link[^}]*\}\}) /, 'the address shows where the link went, not its token')
  assert.deepEqual(filesHolding(folder, values.link, locked), [], "while the session is open, no file of the project holds the link's token")

  await command('retest session close', ['session', 'close'], 0)
  await waitFor('the browser to end after the close', () => browsers.every(browserGone), 30_000)
  await waitFor('the holder to end with its last session', () => !holders.some(isRunning), 30_000)
  holdsNone('everything the commands printed', printed.join('\n'))
  for (const [name, value] of Object.entries(values)) assert.deepEqual(filesHolding(folder, value, locked), [], `after the holder ended, no file of the project holds the ${name}`)
}

// An app the session holder starts itself, whose server prints every request it gets, as a dev server does, and a page
// that groups a card number in fours. The page is a file of its own, so no layer of quoting stands between this test
// and the page's script.
const serverSource = [
  "import { createServer } from 'node:http'",
  "import { readFileSync } from 'node:fs'",
  'const port = Number(process.argv[2])',
  "const page = readFileSync(new URL('./page.html', import.meta.url), 'utf8')",
  'createServer((request, response) => {',
  "  console.log(request.method + ' ' + request.url)",
  "  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })",
  "  response.end(request.url.startsWith('/pay') ? '<!doctype html><title>Paid</title><h1>Paid</h1>' : page)",
  "}).listen(port, '127.0.0.1')",
  '',
].join('\n')

const payPage = `<!doctype html><meta charset="utf-8"><title>Pay · Server log</title>
<form action="/pay" method="get"><label>Token <input name="token"></label><button>Pay</button></form>
<label>Card number <input id="card" autocomplete="off"></label>
<script>
  const card = document.getElementById('card')
  card.addEventListener('input', () => { card.value = card.value.replace(/\\D/g, '').replace(/(\\d{4})(?=\\d)/g, '$1 ') })
</script>`

const cardTest = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('pays with a card', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Card number').fill(secret('card'))
  await expect(page.getByLabel('Card number')).toHaveValue('0000', { timeout: 1000 })
})
`

// One word of a shell command line, as the app's start command is run: in sh on macOS and Linux, cmd.exe on Windows.
function shellWord(word: string): string {
  return process.platform === 'win32' ? `"${word}"` : `'${word.replaceAll("'", `'\\''`)}'`
}

test("an app server the session holder started logs no secret it knew, its logs go with the holder, and a field Retest typed a secret into stays out of every look, try and trace however the page grouped it", { timeout: 600_000 }, async (t) => {
  const token = madeUp(16)
  const cardNumber = [...randomBytes(16)].map((byte, index) => (index === 0 ? '4' : String(byte % 10))).join('')
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const folder = await scratchFolder(t, 'retest-session-server-log-')
  const command = [process.execPath, 'server.mjs', String(port)].map(shellWord).join(' ')
  await writeFiles(folder, {
    'retest.config.ts': configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(base)}, start: { command: ${JSON.stringify(command)}, ready: ${JSON.stringify(`${base}/`)} } }) }, secrets: { token: env('RETEST_DOOR_TOKEN'), card: env('RETEST_DOOR_CARD') } }`),
    'server.mjs': serverSource,
    'page.html': payPage,
    'tests/card.retest.ts': cardTest,
  })
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const tmp = join(folder, 'tmp')
  await mkdir(tmp, { recursive: true })
  const project: Project = { folder, env: { ...environmentOutsideJob(), TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}), RETEST_DOOR_TOKEN: token, RETEST_DOOR_CARD: cardNumber } }
  const place = holderPlace(realpathSync.native(folder), { ...thisSystem(), tmpdir: tmp })
  const holders: number[] = []
  const printed: string[] = []
  t.after(() => {
    for (const pid of holders) if (isRunning(pid)) process.kill(pid, 'SIGKILL')
  })
  const run = async (what: string, args: readonly string[], exit: number): Promise<string> => {
    const done = await retest(project, args)
    printed.push(done.stdout, done.stderr)
    t.diagnostic(`${what}, exit ${String(done.code)}:`)
    for (const line of `${done.stdout}${done.stderr}`.trimEnd().split('\n')) t.diagnostic(line)
    assert.equal(done.code, exit, `${what}: ${done.stdout}${done.stderr}`)
    return done.stdout
  }
  const cardForms = reformattedForms(cardNumber)
  const holdsNoCard = (what: string, text: string): void => {
    for (const form of cardForms) assert.equal(textHolds(text, form), false, `${what} holds nothing of the card number as ${JSON.stringify(form)}`)
  }

  await run('retest session open, which starts the app', ['session', 'open'], 0)
  const listed: unknown = JSON.parse(await run('retest session list', ['session', 'list', '--json'], 0))
  const sessions = isPlainObject(listed) ? parse(listAnswerSchema, listed['answer']) : undefined
  assert.ok(sessions?.ok === true && sessions.value.holder !== null)
  const holder = sessions.value.holder.pid
  holders.push(holder)
  await run('try goto', ['session', 'try', "await page.goto('/')"], 0)
  await run('try the token', ['session', 'try', "await page.getByLabel('Token').fill(secret('token'))"], 0)
  await run('try the card number', ['session', 'try', "await page.getByLabel('Card number').fill(secret('card'))"], 0)
  const look = await run('retest session look', ['session', 'look'], 0)
  assert.match(look, /textbox "Card number" \[secret\]: value withheld\n/, 'the field Retest typed the card number into is withheld')
  holdsNoCard('the look', look)
  holdsNoCard('a failed check of the field', await run('a check of the card field fails', ['session', 'try', "await expect(page.getByLabel('Card number')).toHaveValue('0000', { timeout: 1000 })"], 1))
  await run('try pay, which sends the token to the server', ['session', 'try', "await page.getByRole('button', { name: 'Pay' }).click()"], 0)

  // The server printed the request line with the token, and its log, the holder's own, holds the token by its name.
  const logs = join(place.logs, String(holder))
  const serverLog = join(logs, 'server-web.log')
  await waitFor('the server to log the payment', () => existsSync(serverLog) && readFileSync(serverLog, 'utf8').includes('GET /pay'), 30_000)
  assert.match(readFileSync(serverLog, 'utf8'), /GET \/pay\?token=\{\{token\}\}/)
  const noteLocked = (paths: readonly string[]): void => t.diagnostic(`not read, held by a running process for itself alone: ${paths.join(', ')}`)
  assert.deepEqual(filesHolding(place.logs, token, noteLocked), [], "no file of the holder's logs holds the token")

  await run('retest session close', ['session', 'close'], 0)
  await waitFor('the holder to end with its last session', () => !isRunning(holder), 30_000)
  assert.equal(existsSync(logs), false, "the holder's logs went with it")
  assert.deepEqual(filesHolding(folder, token, noteLocked), [], 'once the holder ended, no file of the project holds the token')

  const trace = await run('retest run --keep of the test that checks the card field', ['run', 'tests/card.retest.ts:3', '--keep'], 1)
  holdsNoCard("the run's short trace", trace)
  await run('retest session close of the kept screen', ['session', 'close'], 0)
  for (const value of [token, ...cardForms]) assert.equal(textHolds(printed.join('\n'), value), false, 'nothing the commands printed holds a secret, in any form the page gave it')
})

// --- MCP server over stdio (mcp-server) ---

// A project whose one app, web, is the browser the tests run, resolving Retest by its package name, with a temporary
// folder of its own that the server and the command share, as an agent's terminal and its MCP client do.
async function mcpProject(t: TestContext): Promise<Project> {
  const folder = await scratchFolder(t, 'retest-mcp-')
  await writeFiles(folder, { 'retest.config.ts': configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())} }) } }`) })
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const tmp = join(folder, 'tmp')
  await mkdir(tmp, { recursive: true })
  return { folder, env: { ...environmentOutsideJob(), TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}) } }
}

// An MCP client of the smallest kind: it writes one message per line and reads the server's lines as they come.
class McpClient {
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

// After the test, whatever it left running is ended, so a failure leaves nothing behind.
function endMcpAfter(t: TestContext, client: McpClient, found: { holder?: number; browsers: number[] }): void {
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
  const client = new McpClient(project)
  const found: { holder?: number; browsers: number[] } = { browsers: [] }
  endMcpAfter(t, client, found)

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

  const command = await retest(project, ['session', 'list', '--json'], answerWithinMs)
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
