import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { TestContext } from 'node:test'
import type { Schema } from '../../src/protocol/schema.ts'
import type { HolderPlace } from '../../src/session/place.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { agentVariables } from '../../src/cli/agent-detection.ts'
import { isPlainObject, parse } from '../../src/protocol/schema.ts'
import { errorCode } from '../../src/shared/error-code.ts'
import { holderPlace, thisSystem } from '../../src/session/place.ts'
import { listAnswerSchema } from '../../src/session/wire.ts'
import { linkPackage, freePort, isRunning, repositoryRoot, scratchFolder, sourceCommand, waitFor, writeFiles } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'
import { filesHolding, textHolds } from './secret-search.ts'

// The whole door on the lamp shop of examples/door-sample, each call a process of its own as a coding agent makes it:
// the red test run with --keep keeps the checkout page; a look reads it; a try of a check of the alert, the symptom,
// passes and is not offered for keeping, since that screen shows the app as it fails; a try that types a secret into a field shows nothing of its value, nor does the next look; close
// leaves no browser. A second red test, which pays with the cookie banner open, keeps its page, and a try of its click
// on "Pay now" is refused, naming the banner that covers the button. Then the same calls through `retest mcp`, whose
// tools answer with the same text, and the server closes the screen it kept when its input ends. A second test runs the
// red test without --keep, and the command its report ends with keeps the screen when run as printed.
//
// It runs on the engine under test: Chromium from the shop's own config, and through door-sample-door-firefox.test.ts
// and door-sample-door-webkit.test.ts, Firefox and WebKit on the Playwright driver.
//
// On the Playwright driver the look lists the page's tree, with the alert that says "Card declined", and the field the
// secret was typed into reads as the secret's name; on Retest's own drivers the look says the tree needs that driver.
// The secret gate's search runs while the kept screen is open and again at the end: no file of the shop's folder, the
// run folders, the holder's files and the browsers' profiles included, holds the secret's value in any form.

type Command = { code: number | null; stdout: string; stderr: string }

type Shop = { folder: string; env: NodeJS.ProcessEnv; port: number; place: HolderPlace }

type Message = Readonly<Record<string, unknown>>

const shopFolder = join(repositoryRoot, 'examples/door-sample')
const redTest = 'tests/checkout.retest.ts'
const bannerTest = 'tests/banner.retest.ts'
const commandWithinMs = 180_000
const cardholder = 'Ada Canary 93f1'
const engine = engineUnderTest()

const bannerSource = `import { expect, test } from '@rehearsal-labs/retest'

test('pays with the cookie banner open', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click()
  await expect(page.getByRole('link', { name: 'Cart (1)' })).toBeVisible()
  await page.goto('/checkout')
  await page.getByLabel('Name on card').fill('Ada Lovelace')
  await page.getByLabel('Card number').fill('4242 4242 4242 4242')
  await page.getByLabel('I accept the terms of sale').check()
  await expect(page.getByRole('region', { name: 'Cookies' })).toBeVisible()
  await page.getByRole('button', { name: 'Pay now' }).click()
  await expect(page.getByTestId('notice')).toHaveText(/^Order #\\d+ is paid\\.$/)
})
`

const alertCheck = "await expect(page.getByRole('alert')).toHaveText('Card declined')"
const secretFill = "await page.getByLabel('Name on card').fill(secret('cardholder'))"
const payClick = "await page.getByRole('button', { name: 'Pay now' }).click()"

// Every file of the shop, by its path inside the shop's folder written with `/`, with a secret in its config.
function shopFiles(): Record<string, string> {
  const files: Record<string, string> = {}
  for (const path of readdirSync(shopFolder, { recursive: true, encoding: 'utf8' })) {
    const file = join(shopFolder, path)
    if (statSync(file).isFile()) files[path.split(sep).join('/')] = readFileSync(file, 'utf8')
  }
  const config = files['retest.config.ts'] ?? ''
  assert.ok(config.includes("import { chrome, defineConfig } from '@rehearsal-labs/retest'") && config.includes('  apps: {\n'), 'the shop config is as this test reads it')
  files['retest.config.ts'] = engine.name === 'chromium' ? withSecret(config) : onEngine()
  return { ...files, [bannerTest]: bannerSource }
}

// The shop's own config, with the secret the tries type.
function withSecret(config: string): string {
  return config
    .replace("import { chrome, defineConfig } from '@rehearsal-labs/retest'", "import { chrome, defineConfig, env } from '@rehearsal-labs/retest'")
    .replace('  apps: {\n', "  secrets: { cardholder: env('SHOP_CARDHOLDER') },\n  apps: {\n")
}

// On another engine the shop's one app is that engine's target, with the same address, window and start command, and
// the same secret.
function onEngine(): string {
  const settings = 'baseUrl, viewport: { width: 1280, height: 800 }, start: { command: `node server.ts --port ${port}`, ready: `${baseUrl}/` }'
  return [
    "import { defineConfig, env } from '@rehearsal-labs/retest'",
    '',
    "const port = process.env['SHOP_PORT'] ?? '4310'",
    'const baseUrl = `http://127.0.0.1:${port}`',
    '',
    `export default defineConfig({ secrets: { cardholder: env('SHOP_CARDHOLDER') }, apps: { shop: ${engine.target(settings)} } })`,
    '',
  ].join('\n')
}

function lineOf(files: Readonly<Record<string, string>>, file: string, text: string): number {
  const index = (files[file] ?? '').split('\n').findIndex((line) => line.includes(text))
  assert.ok(index !== -1, `${file} holds ${text}`)
  return index + 1
}

// A copy of the shop outside the repository, with Retest linked by its package name, on a port of its own, with a
// temporary folder of its own that every command and the MCP server share, as one agent's terminal and client do.
async function shopProject(t: TestContext, files: Readonly<Record<string, string>>): Promise<Shop> {
  const folder = await scratchFolder(t, 'retest-door-')
  await writeFiles(folder, files)
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const tmp = join(folder, 'tmp')
  await mkdir(tmp, { recursive: true })
  const port = await freePort()
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}), SHOP_PORT: String(port), SHOP_CARDHOLDER: cardholder }
  for (const name of agentVariables) delete env[name]
  const place = holderPlace(realpathSync.native(folder), { ...thisSystem(), tmpdir: tmp })
  return { folder, env, port, place }
}

// One `retest` command from source, run to its end.
function retest(shop: Shop, args: readonly string[]): Promise<Command> {
  const [executable = process.execPath, ...leading] = sourceCommand
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...leading, ...args], { cwd: shop.folder, env: shop.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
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

// An MCP client of the smallest kind: one message per line each way.
class Client {
  readonly child: ChildProcessWithoutNullStreams
  readonly lines: string[] = []
  stderr = ''
  readonly exited: Promise<number | null>
  readonly #waiting = new Map<number, (message: Message) => void>()
  #next = 0
  #pending = ''

  constructor(shop: Shop) {
    const [executable = process.execPath, ...leading] = sourceCommand
    this.child = spawn(executable, [...leading, 'mcp'], { cwd: shop.folder, env: shop.env, windowsHide: true })
    this.child.stdout.setEncoding('utf8').on('data', (text: string) => this.#read(text))
    this.child.stderr.setEncoding('utf8').on('data', (text: string) => (this.stderr += text))
    this.exited = new Promise((resolve) => this.child.once('close', (code) => resolve(code)))
  }

  async result(method: string, params: Readonly<Record<string, unknown>> = {}): Promise<Message> {
    this.#next += 1
    const id = this.#next
    const answered = new Promise<Message>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} was not answered within ${commandWithinMs} ms. stderr:\n${this.stderr}`)), commandWithinMs)
      this.#waiting.set(id, (message) => {
        clearTimeout(timer)
        resolve(message)
      })
    })
    this.notify({ jsonrpc: '2.0', id, method, params })
    const message = await answered
    const result = message['result']
    assert.ok(isPlainObject(result), `${method} has a result: ${JSON.stringify(message)}`)
    return result
  }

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

function answerOf<T>(command: Command, schema: Schema<T>): T {
  assert.equal(command.code, 0, `the command succeeded. stdout:\n${command.stdout}\nstderr:\n${command.stderr}`)
  const printed: unknown = JSON.parse(command.stdout)
  assert.ok(isPlainObject(printed) && printed['ok'] === true, command.stdout)
  const read = parse(schema, printed['answer'])
  assert.ok(read.ok, read.ok ? '' : JSON.stringify(read.issues))
  return read.value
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

// The pid of the holder that runs for the shop now, from its record, or undefined when none runs.
function holderPid(shop: Shop): number | undefined {
  if (!existsSync(shop.place.record)) return undefined
  const record: unknown = JSON.parse(readFileSync(shop.place.record, 'utf8'))
  return isPlainObject(record) && typeof record['pid'] === 'number' ? record['pid'] : undefined
}

// After the test, whatever a holder, its browsers and the server left running is ended.
function endAfter(t: TestContext, shop: Shop, browsers: Set<number>, clients: Client[]): void {
  t.after(async () => {
    for (const client of clients) if (client.child.exitCode === null && client.child.signalCode === null) client.child.kill('SIGKILL')
    const holder = holderPid(shop)
    if (holder !== undefined && isRunning(holder)) {
      process.kill(holder, 'SIGTERM')
      await sleep(5000) // a holder told to stop gets a moment to close its browsers before it is killed
      if (isRunning(holder)) process.kill(holder, 'SIGKILL')
    }
    for (const pid of browsers) {
      if (browserGone(pid)) continue
      if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL')
      else if (isRunning(pid)) process.kill(pid, 'SIGKILL')
    }
  })
}

// What the two doors print the same, once what differs from one run to the next is set aside: the session's number, a
// test's clock, a step's seconds and a waited time.
function sameWords(text: string): string {
  return text
    .trimEnd()
    .replace(/\bs\d+\b/g, 's#')
    .replace(/\b\d+:\d\d\b/g, '#:##')
    .replace(/\b\d+\.\ds\b/g, '#.#s')
    .replace(/\b\d+ ms\b/g, '# ms')
}

function shown(t: TestContext, what: string, text: string): void {
  t.diagnostic(`${what}:`)
  for (const line of text.trimEnd().split('\n')) t.diagnostic(line)
}

// The browser processes of the one open session, read by another process, as the agent's terminal would.
async function openBrowsers(shop: Shop, browsers: Set<number>): Promise<number[]> {
  const listed = answerOf(await retest(shop, ['session', 'list', '--json']), listAnswerSchema)
  const [session, ...others] = listed.sessions
  assert.ok(session !== undefined && others.length === 0, 'one session is open')
  for (const pid of session.browser.processIds) browsers.add(pid)
  return session.browser.processIds
}

const on = engine.name === 'chromium' ? '' : `, on ${engine.label}`

test(`the lamp shop through the door: run --keep, look, try, close, from the command line and over MCP with the same words${on}`, { timeout: 900_000 }, async (t) => {
  const files = shopFiles()
  const shop = await shopProject(t, files)
  const browsers = new Set<number>()
  const clients: Client[] = []
  endAfter(t, shop, browsers, clients)
  // On Windows a running Chromium holds some files of its profile for itself alone; the search names them.
  const locked = (paths: readonly string[]): void => t.diagnostic(`not read, held by the running browser for itself alone: ${paths.join(', ')}`)
  try {
    const redLine = lineOf(files, redTest, "test('pays for a cart'")
    const checkLine = lineOf(files, redTest, "getByTestId('notice')")
    const bannerLine = lineOf(files, bannerTest, "test('pays with the cookie banner open'")
    const said: Record<string, string> = {}
    const exits: Record<string, number | null> = {}

    // The command line.
    const red = await retest(shop, ['run', `${redTest}:${redLine}`, '--keep'])
    shown(t, `retest run ${redTest}:${redLine} --keep, exit ${String(red.code)}`, red.stdout)
    assert.equal(red.code, 1, `the run's own exit code for a failed test. stderr:\n${red.stderr}`)
    assert.match(red.stdout, / {2}screen {3}kept open as session s\d+ +next: look s\d+\n$/)
    said['run'] = red.stdout
    exits['run'] = red.code
    const kept = await openBrowsers(shop, browsers)

    const look = await retest(shop, ['session', 'look'])
    shown(t, 'retest session look', look.stdout)
    assert.equal(look.code, 0, look.stderr)
    const lines = look.stdout.trimEnd().split('\n')
    assert.match(lines[0] ?? '', new RegExp(`^Session s\\d+, shop, kept by the run of ${redTest.replaceAll('.', '\\.')}:${checkLine}$`))
    assert.equal(lines[1], `  page     http://127.0.0.1:${shop.port}/checkout  "Checkout · Lamp shop"`, 'the look is of the checkout page')
    assert.match(look.stdout, /\n {2}tree {5}/, "the look lists the page's tree")
    assert.match(look.stdout, /\n(?: {2}tree {5}| {11}) *alert: Card declined\n/, 'the tree holds the alert the failed check saw')
    assert.match(look.stdout, /\n(?: {2}tree {5}| {11}) *button "Pay now"\n/, 'and the button the test pressed')
    assert.match(look.stdout, /\n {2}dialogs {2}none since the screen was kept\n/)
    for (const line of lines) assert.ok([...line].length < 80, `a line shorter than 80 columns: ${line}`)
    said['look'] = look.stdout
    exits['look'] = look.code

    const checked = await retest(shop, ['session', 'try', alertCheck])
    shown(t, `retest session try "${alertCheck}"`, checked.stdout)
    assert.equal(checked.code, 0, `${checked.stdout}\n${checked.stderr}`)
    assert.match(checked.stdout, /^The line passed in \d+\.\ds\.\n {2}expect alert toHaveText +passed\n/)
    assert.equal(checked.stdout.includes('Keep this line'), false, "a check of the symptom that passes on the failed test's screen is never offered for keeping")
    assert.ok(checked.stdout.endsWith("\nIt passed on the screen the failed test kept, which shows the app as it fails.\nIt is not a line to keep. Leave the test's checks as they are and fix the app.\nA try is not a pass. Only run decides whether the test passes.\n"), 'it says the screen shows the app as it fails, and the last line says only a run decides')
    said['try check'] = checked.stdout
    exits['try check'] = checked.code

    const typed = await retest(shop, ['session', 'try', secretFill])
    shown(t, `retest session try "${secretFill}"`, typed.stdout)
    assert.equal(typed.code, 0, `${typed.stdout}\n${typed.stderr}`)
    assert.match(typed.stdout, /\n {2}fill label "Name on card" with secret cardholder +done\n/)
    const after = await retest(shop, ['session', 'look'])
    shown(t, 'retest session look, after the secret', after.stdout)
    assert.equal(after.code, 0, after.stderr)
    assert.match(after.stdout, /\n {2}dialogs {2}none since the last look\n/)
    assert.match(after.stdout, /\n(?: {2}tree {5}| {11}) *textbox "Name on card" \[secret\]: value withheld\n/, 'the field Retest typed the secret into says its value is withheld, whatever the page made of it')
    for (const [what, text] of [['the try', typed.stdout], ['the look after it', after.stdout]] as const) assert.equal(text.includes(cardholder), false, `${what} holds nothing of the secret's value`)
    assert.deepEqual(filesHolding(shop.folder, cardholder, locked), [], "while the screen is open, no file of the shop's folder holds the secret's value, the browser's profile included, but for what it holds for itself alone")
    said['try secret'] = typed.stdout
    exits['try secret'] = typed.code
    said['look again'] = after.stdout
    exits['look again'] = after.code

    const closed = await retest(shop, ['session', 'close'])
    assert.equal(closed.code, 0, closed.stderr)
    assert.match(closed.stdout, /^Session s\d+ is closed\.\nNo session is open now, so the session holder ends\.\n$/)
    said['close'] = closed.stdout
    exits['close'] = closed.code
    await waitFor('the kept browser to end after the close', () => kept.every(browserGone), 30_000)
    await waitFor('the holder to end with its last screen', () => holderPid(shop) === undefined, 30_000)

    const banner = await retest(shop, ['run', `${bannerTest}:${bannerLine}`, '--keep'])
    shown(t, `retest run ${bannerTest}:${bannerLine} --keep, exit ${String(banner.code)}`, banner.stdout)
    assert.equal(banner.code, 1, banner.stderr)
    said['run banner'] = banner.stdout
    exits['run banner'] = banner.code
    const covered = await openBrowsers(shop, browsers)
    const click = await retest(shop, ['session', 'try', payClick])
    shown(t, `retest session try "${payClick}", exit ${String(click.code)}`, click.stdout)
    assert.equal(click.code, 1, 'a line that failed exits 1')
    assert.match(click.stdout, /^The line failed in \d+\.\ds\.\n/)
    assert.match(click.stdout, /\nNot actionable: [^]*cookies-choice[^]*covers its centre/, 'the refusal names the banner that covers the button')
    for (const line of click.stdout.trimEnd().split('\n')) assert.ok([...line].length < 80, `a line shorter than 80 columns: ${line}`)
    assert.match(click.stdout, /\nA line that failed is never one to keep\.\nA try is not a pass\. Only run decides whether the test passes\.\n$/)
    said['try click'] = click.stdout
    exits['try click'] = click.code
    const shut = await retest(shop, ['session', 'close'])
    assert.equal(shut.code, 0, shut.stderr)
    said['close banner'] = shut.stdout
    exits['close banner'] = shut.code
    await waitFor("the banner screen's browser to end", () => covered.every(browserGone), 30_000)
    await waitFor('the holder to end', () => holderPid(shop) === undefined, 30_000)

    // The same calls over MCP.
    const client = new Client(shop)
    clients.push(client)
    await client.result('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'the door test', version: '1.0.0' } })
    client.notify({ jsonrpc: '2.0', method: 'notifications/initialized' })
    const calls: [string, string, Readonly<Record<string, unknown>>][] = [
      ['run', 'run', { file: redTest, line: redLine, keep: 'on-failure' }],
      ['look', 'look', {}],
      ['try check', 'try', { line: alertCheck }],
      ['try secret', 'try', { line: secretFill }],
      ['look again', 'look', {}],
      ['close', 'close', {}],
      ['run banner', 'run', { file: bannerTest, line: bannerLine, keep: 'on-failure' }],
      ['try click', 'try', { line: payClick }],
      ['close banner', 'close', {}],
    ]
    for (const [what, tool, args] of calls) {
      const answer = await client.tool(tool, args)
      // D130: a call the holder refused is exit 2 on the command line and an error over MCP; a test or a line that failed
      // is exit 1 there and an ordinary answer here, since the call itself went through. The words are the same.
      assert.ok(exits[what] === 0 || exits[what] === 1 || exits[what] === 2, `${what} has its command line's exit code`)
      assert.equal(answer.isError, exits[what] === 2, `${what}: the call went through on both doors, or was refused on both. ${answer.text}`)
      assert.equal(sameWords(answer.text), sameWords(said[what] ?? ''), `${what} reads the same over MCP as on the command line`)
      if (tool === 'run') await openBrowsers(shop, browsers)
    }
    assert.equal(JSON.stringify(client.lines).includes(cardholder), false, "nothing the server wrote holds the secret's value")
    assert.equal(textHolds(client.lines.join('\n'), cardholder) || Object.values(said).some((text) => textHolds(text, cardholder)), false, "nothing either door printed holds the secret's value in any form")

    // A screen the server's own run kept is closed when its input ends.
    const last = await client.tool('run', { file: redTest, line: redLine, keep: 'on-failure' })
    assert.match(last.text, /kept open as session s\d+/)
    const left = await openBrowsers(shop, browsers)
    client.child.stdin.end()
    const deadline = setTimeout(() => client.child.kill('SIGKILL'), 60_000)
    const code = await client.exited
    clearTimeout(deadline)
    assert.equal(code, 0, `the server ends with 0 when its input ends. stderr:\n${client.stderr}`)
    assert.match(client.stderr, /retest mcp: closed session s\d+, which it opened, as it ended\./)
    await waitFor('the browser of the screen the server kept to end', () => left.every(browserGone), 30_000)
    await waitFor('the holder to end with it', () => holderPid(shop) === undefined, 30_000)
    assert.deepEqual(filesHolding(shop.folder, cardholder, locked), [], "after the last holder ended, no file of the shop's folder holds the secret's value")
  } catch (error) {
    // The holder's own log names how each holder ended and any error it did not expect, and never a value.
    shown(t, "the session holders' log", existsSync(shop.place.log) ? readFileSync(shop.place.log, 'utf8') : 'none')
    for (const client of clients) shown(t, 'retest mcp, standard error', client.stderr)
    throw error
  }
})

// A run without --keep keeps no screen, and its agent report ends with the command that keeps the failed test's screen.
// That command, run as printed, keeps it.
test(`the lamp shop's failed run without --keep ends with a command that, run as printed, keeps the screen${on}`, { timeout: 600_000 }, async (t) => {
  const files = shopFiles()
  const shop = await shopProject(t, files)
  const browsers = new Set<number>()
  endAfter(t, shop, browsers, [])
  const redLine = lineOf(files, redTest, "test('pays for a cart'")
  const plain = await retest(shop, ['run', redTest, '--agent'])
  shown(t, `retest run ${redTest} --agent, exit ${String(plain.code)}`, plain.stdout)
  assert.equal(plain.code, 1, `the run's own exit code for a failed test. stderr:\n${plain.stderr}`)
  const lines = plain.stdout.trimEnd().split('\n')
  assert.match(lines.at(-3) ?? '', /^next: npx retest inspect /)
  assert.deepEqual(lines.slice(-2), [`next: npx retest run ${redTest}:${redLine} --keep`, '      keeps the failing screen open, to look at and try a line on'])
  assert.ok(lines.some((line) => line.startsWith('  console  ')) && lines.some((line) => line.startsWith('  network  ')), "the failed test's block gives the console and network lines")
  assert.equal(holderPid(shop), undefined, 'the run kept no screen, so no holder runs')

  const printed = (lines.at(-2) ?? '').replace(/^next: npx retest /, '')
  assert.ok(!/["']/.test(printed), `the command holds nothing to unquote: ${printed}`)
  const kept = await retest(shop, printed.split(' '))
  shown(t, `retest ${printed}, exit ${String(kept.code)}`, kept.stdout)
  assert.equal(kept.code, 1, kept.stderr)
  assert.match(kept.stdout, / {2}screen {3}kept open as session s\d+ +next: look s\d+\n$/)
  const held = await openBrowsers(shop, browsers)
  const closed = await retest(shop, ['session', 'close'])
  assert.equal(closed.code, 0, closed.stderr)
  await waitFor('the kept browser to end after the close', () => held.every(browserGone), 30_000)
  await waitFor('the holder to end with its last screen', () => holderPid(shop) === undefined, 30_000)
})
