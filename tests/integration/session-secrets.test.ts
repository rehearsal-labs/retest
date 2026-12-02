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
import { isPlainObject, parse } from '../../src/protocol/schema.ts'
import { errorCode } from '../../src/shared/error-code.ts'
import { holderPlace, thisSystem } from '../../src/session/place.ts'
import { listAnswerSchema } from '../../src/session/wire.ts'
import { browserPath } from '../support/test-browser.ts'
import { configSource, freePort, isRunning, linkPackage, repositoryRoot, scratchFolder, sourceCommand, waitFor, writeFiles } from './cli-harness.ts'
import { filesHolding, reformattedForms, textHolds } from './secret-search.ts'

// R1 on a session opened with `retest session open`, where every line runs in a process of its own: what one line
// reads, a secret a function gives, an inbox's code and a link that carries a token, stays hidden from every later
// line, from every look and from every file, because the session has one redactor that every line teaches. One line
// types the function secret, a later one fails a check of that field, and its answer names the secret, never the
// value; the same for the inbox's code and for the page the link opened. Nothing either command printed, and no file of
// the project (the holder's files and the browser's profile in its temporary folder), holds any of the three values.
// On the Playwright driver on Chromium, Firefox and WebKit, and on Retest's own Chromium driver.

type Command = { code: number | null; stdout: string; stderr: string }

type Project = { folder: string; env: NodeJS.ProcessEnv }

type Values = { token: string; code: string; link: string }

const commandWithinMs = 120_000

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

for (const engine of engines) {
  const on = engine === 'chromium' ? '' : `, on ${engineLabels[engine]}`
  test(`an opened session hides a function secret, an inbox code and a link one line read from every later line, look and file${on}`, { timeout: 600_000 }, (t) => session(t, engine))
}

async function session(t: TestContext, engine: WebEngine): Promise<void> {
  const values: Values = { token: madeUp(16), code: madeUp(10), link: madeUp(24) }
  const site = await startSite(t, values)
  const folder = await scratchFolder(t, 'retest-session-secrets-')
  const inbox = `async ({ signal }) => (await fetch(${JSON.stringify(`${site}/outbox`)}, { signal })).json()`
  const token = `async () => (await fetch(${JSON.stringify(`${site}/token`)})).text()`
  await writeFiles(folder, { 'retest.config.ts': configSource(`{ apps: { web: ${targetOf(engine, site)} }, secrets: { token: ${token} }, inboxes: { owner: ${inbox} } }`) })
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const tmp = join(folder, 'tmp')
  await mkdir(tmp, { recursive: true })
  const project: Project = { folder, env: { ...process.env, TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}) } }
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
  const tokenCheck = await tried('a later line fails a check of the field', "await expect(page.getByLabel('Token')).toHaveValue('not the token')", 1)
  assert.match(tokenCheck, /\{\{token\}\}/, 'the failed check saw the value, and says it by the name of the secret')
  holdsNone('the failed check of the token', tokenCheck)

  await tried('try send', "await page.getByRole('button', { name: 'Send code' }).click()", 0)
  await tried('try the inbox code', "await page.getByLabel('Code').fill((await inbox('owner').latest({ subject: 'Your code' })).code)", 0)
  const codeCheck = await tried('a later line fails a check of the code', "await expect(page.getByLabel('Code')).toHaveValue('not the code')", 1)
  assert.match(codeCheck, /\{\{code[^}]*\}\}/, 'the failed check saw the code, and says it by its placeholder')
  holdsNone('the failed check of the code', codeCheck)

  const look = await command('retest session look', ['session', 'look'], 0)
  holdsNone('the look', look)
  assert.match(look, /textbox "Token" \[secret\]: value withheld\n/, 'the field the function secret was typed into says its value is withheld')
  assert.match(look, /textbox "Code" \[secret\]: value withheld\n/, "and so does the field the inbox's code was typed into")
  assert.deepEqual(filesHolding(folder, values.token, locked), [], 'while the session is open, no file of the project holds the function secret')
  assert.deepEqual(filesHolding(folder, values.code, locked), [], 'nor the code')

  await tried('try the link', "await page.goto((await inbox('owner').latest({ subject: 'Your code' })).link())", 0)
  const linkCheck = await tried('a later line fails a check of the page the link opened', "await expect(page.getByRole('heading')).toHaveText('Not signed in')", 1)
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
  await expect(page.getByLabel('Card number')).toHaveValue('0000')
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
  const project: Project = { folder, env: { ...process.env, TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}), RETEST_DOOR_TOKEN: token, RETEST_DOOR_CARD: cardNumber } }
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
  holdsNoCard('a failed check of the field', await run('a check of the card field fails', ['session', 'try', "await expect(page.getByLabel('Card number')).toHaveValue('0000')"], 1))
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

