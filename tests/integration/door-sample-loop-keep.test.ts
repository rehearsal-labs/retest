import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { TestContext } from 'node:test'
import type { Schema } from '../../src/protocol/schema.ts'
import type { HolderPlace } from '../../src/session/place.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { agentVariables } from '../../src/cli/agent-detection.ts'
import { isPlainObject, parse } from '../../src/protocol/schema.ts'
import { holderPlace, thisSystem } from '../../src/session/place.ts'
import { closeAnswerSchema, listAnswerSchema } from '../../src/session/wire.ts'
import { errorCode } from '../../src/shared/error-code.ts'
import { answersAt, environmentOutsideJob, freePort, isRunning, linkPackage, repositoryRoot, scratchFolder, sourceCommand, waitFor, writeFiles } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'
import { filesHolding, textHolds } from './secret-search.ts'

// The door, keep lifecycle, and fix loop on the lamp shop of examples/door-sample:
// CLI and MCP parity (run --keep, look, try check, try secret, close, covered click, stdin-close cleanup),
// the full red -> look -> try -> close -> app fix -> green loop within 24x80 screens,
// and keep lifecycle (next: command runnable as printed, session list, holder replacement, close stopping server, green --keep).

type Command = { code: number | null; stdout: string; stderr: string }
type Shop = { folder: string; env: NodeJS.ProcessEnv; port: number; place: HolderPlace }
type Message = Readonly<Record<string, unknown>>

const shopFolder = join(repositoryRoot, 'examples/door-sample')
const redTest = 'tests/checkout.retest.ts'
const bannerTest = 'tests/banner.retest.ts'
const greenTest = 'tests/lamps.retest.ts'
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

const greenSource = `import { expect, test } from '@rehearsal-labs/retest'

test('shows the lamps', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Lamps and bulbs' })).toBeVisible()
})
`

const alertCheck = "await expect(page.getByRole('alert')).toHaveText('Card declined')"
const secretFill = "await page.getByLabel('Name on card').fill(secret('cardholder'))"
const payClick = "await page.getByRole('button', { name: 'Pay now' }).click()"

function shopFiles(): Record<string, string> {
  const files: Record<string, string> = {}
  for (const path of readdirSync(shopFolder, { recursive: true, encoding: 'utf8' })) {
    const file = join(shopFolder, path)
    if (statSync(file).isFile()) files[path.split(sep).join('/')] = readFileSync(file, 'utf8')
  }
  const config = files['retest.config.ts'] ?? ''
  assert.ok(config.includes("import { chrome, defineConfig } from '@rehearsal-labs/retest'") && config.includes('  apps: {\n'), 'the shop config is as this test reads it')
  files['retest.config.ts'] = engine.name === 'chromium' ? withSecret(config) : onEngine()
  return { ...files, [bannerTest]: bannerSource, [greenTest]: greenSource }
}

function withSecret(config: string): string {
  return config
    .replace("import { chrome, defineConfig } from '@rehearsal-labs/retest'", "import { chrome, defineConfig, env } from '@rehearsal-labs/retest'")
    .replace('  apps: {\n', "  secrets: { cardholder: env('SHOP_CARDHOLDER') },\n  apps: {\n")
}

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

async function shopProject(t: TestContext, files: Readonly<Record<string, string>>, prefix = 'retest-door-'): Promise<Shop> {
  const folder = await scratchFolder(t, prefix)
  await writeFiles(folder, files)
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const tmp = join(folder, 'tmp')
  await mkdir(tmp, { recursive: true })
  const port = await freePort()
  const env: NodeJS.ProcessEnv = { ...environmentOutsideJob(), TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}), SHOP_PORT: String(port), SHOP_CARDHOLDER: cardholder }
  for (const name of agentVariables) delete env[name]
  const place = holderPlace(realpathSync.native(folder), { ...thisSystem(), tmpdir: tmp })
  return { folder, env, port, place }
}

async function fixTheApp(shop: Shop): Promise<void> {
  const file = join(shop.folder, 'public/assets/checkout.js')
  const source = readFileSync(file, 'utf8')
  const fixed = source.replace("const shownTotal = summary.querySelector('[data-cart-total]')\n", '').replace('total: shownTotal.dataset.amount,', "total: summary.querySelector('[data-cart-total]').dataset.amount,")
  assert.notEqual(fixed, source, 'the fix applies to the shop')
  await writeFile(file, fixed)
}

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

function holderPid(shop: Shop): number | undefined {
  if (!existsSync(shop.place.record)) return undefined
  const record: unknown = JSON.parse(readFileSync(shop.place.record, 'utf8'))
  return isPlainObject(record) && typeof record['pid'] === 'number' ? record['pid'] : undefined
}

function endAfter(t: TestContext, shop: Shop, browsers: Set<number>, holders: Set<number>, clients: Client[]): void {
  t.after(async () => {
    for (const client of clients) if (client.child.exitCode === null && client.child.signalCode === null) client.child.kill('SIGKILL')
    const running = holderPid(shop)
    if (running !== undefined) holders.add(running)
    for (const pid of holders) {
      if (!isRunning(pid)) continue
      process.kill(pid, 'SIGTERM')
      await sleep(5000)
      if (isRunning(pid)) process.kill(pid, 'SIGKILL')
    }
    for (const pid of browsers) {
      if (browserGone(pid)) continue
      if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL')
      else if (isRunning(pid)) process.kill(pid, 'SIGKILL')
    }
  })
}

function sameWords(text: string): string {
  return text
    .trimEnd()
    .replace(/\bs\d+\b/g, 's#')
    .replace(/\b\d+:\d\d\b/g, '#:##')
    .replace(/\b\d+(\.\d)?s\b/g, '#.#s')
    .replace(/\b\d+ ms\b/g, '# ms')
}

function shown(t: TestContext, what: string, text: string): void {
  t.diagnostic(`${what}:`)
  for (const line of text.trimEnd().split('\n')) t.diagnostic(line)
}

function assertFitsScreen(what: string, text: string, most = 24): string[] {
  const lines = text.trimEnd().split('\n')
  assert.ok(lines.length <= most, `${what} fits in ${most} lines: ${lines.length} lines`)
  for (const line of lines) assert.ok([...line].length < 80, `${what}: a line shorter than 80 columns: ${line}`)
  return lines
}

function keptSession(lines: readonly string[]): string {
  const screen = lines.map((line) => /^ {2}screen {3}kept open as session (s\d+) +next: look s\d+$/.exec(line)?.[1]).find((id) => id !== undefined)
  assert.ok(screen !== undefined, `the trace says where the screen is:\n${lines.join('\n')}`)
  return screen
}

async function openBrowsers(shop: Shop, browsers: Set<number>): Promise<number[]> {
  const listed = answerOf(await retest(shop, ['session', 'list', '--json']), listAnswerSchema)
  const [session, ...others] = listed.sessions
  assert.ok(session !== undefined && others.length === 0, 'one session is open')
  for (const pid of session.browser.processIds) browsers.add(pid)
  return session.browser.processIds
}

async function startMcp(shop: Shop, clients: Client[]): Promise<Client> {
  const client = new Client(shop)
  clients.push(client)
  await client.result('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'the door test', version: '1.0.0' } })
  client.notify({ jsonrpc: '2.0', method: 'notifications/initialized' })
  return client
}

const on = engine.name === 'chromium' ? '' : `, on ${engine.label}`

test(`the lamp shop door and fix loop: CLI and MCP parity (run --keep, look, try, secret redaction, close, fix, green)${on}`, { timeout: 900_000 }, async (t) => {
  const files = shopFiles()
  const shop = await shopProject(t, files)
  const browsers = new Set<number>()
  const holders = new Set<number>()
  const clients: Client[] = []
  endAfter(t, shop, browsers, holders, clients)
  const locked = (paths: readonly string[]): void => t.diagnostic(`not read, held by the running browser for itself alone: ${paths.join(', ')}`)
  try {
    const redLine = lineOf(files, redTest, "test('pays for a cart'")
    const checkLine = lineOf(files, redTest, "getByTestId('notice')")
    const bannerLine = lineOf(files, bannerTest, "test('pays with the cookie banner open'")
    const said: Record<string, string> = {}
    const exits: Record<string, number | null> = {}

    // The command line door.
    const red = await retest(shop, ['run', `${redTest}:${redLine}`, '--keep'])
    shown(t, `retest run ${redTest}:${redLine} --keep, exit ${String(red.code)}`, red.stdout)
    assert.equal(red.code, 1, `the run's own exit code for a failed test. stderr:\n${red.stderr}`)
    const redLines = assertFitsScreen('run --keep', red.stdout)
    assert.match(redLines[0] ?? '', /^retest: 1 failed \(1\) in .+, exit 1$/, "it starts with the run's outcome and exit code")
    assert.match(redLines[1] ?? '', new RegExp(`^Failed pays for a cart +${redTest.replaceAll('.', '\\.')}:${checkLine} +\\d+:\\d\\d$`), 'it names the failing line')
    assert.ok(redLines.includes('           saw: "Card declined"'), 'it shows what the check saw')
    assert.ok(redLines.includes('           expected: /^Order #\\d+ is paid\\.$/'), 'and the pattern it expected')
    if (engine.name === 'chromium') {
      const joined = redLines.join(' ').replace(/\s+/g, ' ')
      assert.match(joined, / console 1 error Payment failed: POST \/orders answered 500: Something went wrong\. \(checkout\.js:\d+\) /)
    }
    assert.ok(redLines.includes('  network  POST /orders 500'), 'it names the failed request')
    assert.ok(redLines.includes('  rule     none'), 'no rule refused a step')
    assert.match(red.stdout, / {2}screen {3}kept open as session s\d+ +next: look s\d+\n$/)
    said['run'] = red.stdout
    exits['run'] = red.code
    const kept = await openBrowsers(shop, browsers)

    const look = await retest(shop, ['session', 'look'])
    shown(t, 'retest session look', look.stdout)
    assert.equal(look.code, 0, look.stderr)
    // A look lists the page's text too: here the order's rows and totals beside the form.
    const lookLines = assertFitsScreen('session look', look.stdout, 30)
    assert.match(lookLines[0] ?? '', new RegExp(`^Session s\\d+, shop, kept by the run of ${redTest.replaceAll('.', '\\.')}:${checkLine}$`))
    assert.equal(lookLines[1], `  page     http://127.0.0.1:${shop.port}/checkout  "Checkout · Lamp shop"`, 'the look is of the checkout page')
    assert.match(look.stdout, /\n {2}tree {5}/, "the look lists the page's tree")
    assert.match(look.stdout, /\n(?: {2}tree {5}| {11}) *alert: Card declined\n/, 'the tree holds the alert the failed check saw')
    assert.match(look.stdout, /\n(?: {2}tree {5}| {11}) *button "Pay now"\n/, 'and the button the test pressed')
    assert.match(look.stdout, /\n {13}row "Desk lamp \$32\.00 1 \$32\.00"\n/, "and the order's rows, one line each")
    assert.match(look.stdout, /\n {2}dialogs {2}none since the screen was kept\n/)
    said['look'] = look.stdout
    exits['look'] = look.code

    const checked = await retest(shop, ['session', 'try', alertCheck])
    shown(t, `retest session try "${alertCheck}"`, checked.stdout)
    assert.equal(checked.code, 0, `${checked.stdout}\n${checked.stderr}`)
    assertFitsScreen('session try check', checked.stdout)
    assert.match(checked.stdout, /^The line passed in \d+\.\ds\.\n {2}expect alert toHaveText +passed\n/)
    assert.equal(checked.stdout.includes('Keep this line'), false, "a check of the symptom that passes on the failed test's screen is never offered for keeping")
    assert.ok(checked.stdout.endsWith("\nIt passed on the screen the failed test kept, which shows the app as it fails.\nIt is not a line to keep. Leave the test's checks as they are and fix the app.\nA try is not a pass. Only run decides whether the test passes.\n"))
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
    assert.match(after.stdout, /\n(?: {2}tree {5}| {11}) *textbox "Name on card": \{\{cardholder\}\}\n/)
    for (const [what, text] of [['the try', typed.stdout], ['the look after it', after.stdout]] as const) assert.equal(text.includes(cardholder), false, `${what} holds nothing of the secret's value`)
    assert.deepEqual(filesHolding(shop.folder, cardholder, locked), [], "while the screen is open, no file of the shop's folder holds the secret's value")
    said['try secret'] = typed.stdout
    exits['try secret'] = typed.code
    said['look again'] = after.stdout
    exits['look again'] = after.code

    const closed = await retest(shop, ['session', 'close'])
    assert.equal(closed.code, 0, closed.stderr)
    assertFitsScreen('session close', closed.stdout)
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
    assert.match(click.stdout, /\nNot actionable: [^]*cookies-choice[^]*covers its centre/)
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

    // The same calls over MCP must return identical words and honor the secret gate.
    const client = await startMcp(shop, clients)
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

    // Apply the app fix and complete the fix loop to green on both CLI and MCP.
    await fixTheApp(shop)
    const cliGreen = await retest(shop, ['run', `${redTest}:${redLine}`, '--keep'])
    assert.equal(cliGreen.code, 0, `${cliGreen.stdout}\n${cliGreen.stderr}`)
    assertFitsScreen('cli green after fix', cliGreen.stdout)
    assert.match(cliGreen.stdout, /1 passed/)
    const emptyList = await retest(shop, ['session', 'list'])
    assert.equal(emptyList.code, 0, emptyList.stderr)
    assertFitsScreen('session list after green', emptyList.stdout)
    assert.match(emptyList.stdout, /^No session is open\./)

    const mcpAfterFix = await startMcp(shop, clients)
    const mcpGreen = await mcpAfterFix.tool('run', { file: redTest, line: redLine, keep: 'on-failure' })
    assert.equal(mcpGreen.isError, false, mcpGreen.text)
    assertFitsScreen('mcp green after fix', mcpGreen.text)
    assert.match(mcpGreen.text, /1 passed/)
    mcpAfterFix.child.stdin.end()
    const greenDeadline = setTimeout(() => mcpAfterFix.child.kill('SIGKILL'), 60_000)
    const greenCode = await mcpAfterFix.exited
    clearTimeout(greenDeadline)
    assert.equal(greenCode, 0)
  } catch (error) {
    shown(t, "the session holders' log", existsSync(shop.place.log) ? readFileSync(shop.place.log, 'utf8') : 'none')
    for (const client of clients) shown(t, 'retest mcp, standard error', client.stderr)
    throw error
  }
})

test(`the lamp shop keep lifecycle: printed next command, session list, holder replacement, close stopping server, green --keep${on}`, { timeout: 600_000 }, async (t) => {
  const files = shopFiles()
  const shop = await shopProject(t, files, 'retest-keep-')
  const browsers = new Set<number>()
  const holders = new Set<number>()
  endAfter(t, shop, browsers, holders, [])
  const redLine = lineOf(files, redTest, "test('pays for a cart'")
  const checkLine = lineOf(files, redTest, "getByTestId('notice')")

  // A run without --keep keeps no screen, and prints the runnable next: command.
  const plain = await retest(shop, ['run', redTest, '--agent'])
  shown(t, `retest run ${redTest} --agent, exit ${String(plain.code)}`, plain.stdout)
  assert.equal(plain.code, 1, `the run's own exit code for a failed test. stderr:\n${plain.stderr}`)
  const plainLines = plain.stdout.trimEnd().split('\n')
  assert.match(plainLines.at(-3) ?? '', /^next: npx retest inspect /)
  assert.deepEqual(plainLines.slice(-2), [`next: npx retest run ${redTest}:${redLine} --keep`, '      keeps the failing screen open, to look at and try a line on'])
  assert.equal(holderPid(shop), undefined, 'the run kept no screen, so no holder runs')

  const printed = (plainLines.at(-2) ?? '').replace(/^next: npx retest /, '')
  assert.ok(!/["']/.test(printed), `the command holds nothing to unquote: ${printed}`)
  const firstRun = await retest(shop, printed.split(' '))
  shown(t, `retest ${printed}, exit ${String(firstRun.code)}`, firstRun.stdout)
  assert.equal(firstRun.code, 1, firstRun.stderr)
  const first = keptSession(assertFitsScreen('printed next --keep', firstRun.stdout))

  const listed = answerOf(await retest(shop, ['session', 'list', '--json']), listAnswerSchema)
  const [screen, ...others] = listed.sessions
  assert.ok(screen !== undefined && others.length === 0, 'a second process sees one session')
  assert.deepEqual([screen.id, screen.app, screen.kept?.file, screen.kept?.line], [first, 'shop', redTest, checkLine])
  assert.equal(new URL(screen.address ?? 'about:blank').pathname, '/checkout', 'the kept screen is the checkout page')
  for (const pid of screen.browser.processIds) browsers.add(pid)
  if (listed.holder !== null) holders.add(listed.holder.pid)
  assert.ok(screen.browser.processIds.length > 0 && screen.browser.processIds.every(isRunning), 'its browser is open after the run exited')
  const human = await retest(shop, ['session', 'list'])
  t.diagnostic(`retest session list: ${human.stdout.trimEnd()}`)
  const targetName = engine.name === 'chromium' ? 'chrome' : engine.name
  assert.match(human.stdout, new RegExp(`^${first} {2}shop {2}${targetName} {2}http://127\\.0\\.0\\.1:${shop.port}/checkout {2}kept by the run of ${redTest.replaceAll('.', '\\.')}:${checkLine} {2}opened `))

  // A second --keep replaces the first holder and kills its browser.
  const again = await retest(shop, ['run', `${redTest}:${redLine}`, '--keep'])
  const secondLines = assertFitsScreen('second --keep', again.stdout)
  assert.equal(again.code, 1)
  const next = keptSession(secondLines)
  assert.notEqual(next, first)
  assert.equal(secondLines.at(-1), `Retest closed ${first} to start this run in a session holder of its own.`)
  await waitFor("the first screen's browser to end", () => screen.browser.processIds.every(browserGone), 30_000)

  const relisted = answerOf(await retest(shop, ['session', 'list', '--json']), listAnswerSchema)
  assert.deepEqual(relisted.sessions.map((session) => session.id), [next], 'only the new screen is open')
  const kept = relisted.sessions[0]
  for (const pid of kept?.browser.processIds ?? []) browsers.add(pid)
  if (relisted.holder !== null) holders.add(relisted.holder.pid)

  const closed = answerOf(await retest(shop, ['session', 'close', '--json']), closeAnswerSchema)
  assert.deepEqual(closed, { session: { id: next, ending: 'ended' }, holderEnding: true })
  await waitFor('the kept browser to end after the close', () => (kept?.browser.processIds ?? []).every(browserGone), 30_000)
  await waitFor('the holder to end with its last screen', () => holderPid(shop) === undefined, 30_000)
  assert.equal(await answersAt(`http://127.0.0.1:${shop.port}/`), false, 'the shop the run started stopped with the screen')

  // A green test run with --keep keeps nothing and leaves no holder.
  const passed = await retest(shop, ['run', `${greenTest}:3`, '--keep'])
  t.diagnostic(`retest run ${greenTest}:3 --keep, exit ${String(passed.code)}: ${passed.stdout.trimEnd()}`)
  assert.equal(passed.code, 0, passed.stderr)
  assert.match(passed.stdout, /^retest: 1 passed \(1\)/, 'a pass prints what a run prints')
  await waitFor('the holder of a run that kept nothing to end', () => holderPid(shop) === undefined, 30_000)
  assert.deepEqual(answerOf(await retest(shop, ['session', 'list', '--json']), listAnswerSchema), { sessions: [], holder: null }, 'nothing was kept')
})
