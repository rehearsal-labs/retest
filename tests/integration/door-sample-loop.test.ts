import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { agentVariables } from '../../src/cli/agent-detection.ts'
import { isPlainObject } from '../../src/protocol/schema.ts'
import { freePort, linkPackage, repositoryRoot, scratchFolder, sourceCommand, writeFiles } from './cli-harness.ts'

// The whole fix loop on the lamp shop, as a person or an agent goes through it, from the command line and then over MCP:
// the red test run with --keep, a look, a try that passes on the kept screen, a try that fails, close, then the right
// fix of tests/support/door-sample-answer.md and the run that is green. Every answer is printed whole, so the words an
// agent reads can be read here, and each fits on one screen: at most 24 lines, each shorter than 80 columns.

type Command = { code: number | null; stdout: string; stderr: string }

type Shop = { folder: string; env: NodeJS.ProcessEnv }

const shopFolder = join(repositoryRoot, 'examples/door-sample')
const commandWithinMs = 180_000
const passingTry = "await expect(page.getByRole('link', { name: 'Cart (3)' })).toBeVisible()"
const failingTry = "await expect(page.getByTestId('notice')).toHaveText(/^Order #\\d+ is paid\\.$/)"

async function shopProject(t: TestContext, prefix: string): Promise<Shop> {
  const folder = await scratchFolder(t, prefix)
  const files: Record<string, string> = {}
  for (const path of readdirSync(shopFolder, { recursive: true, encoding: 'utf8' })) {
    const file = join(shopFolder, path)
    if (statSync(file).isFile()) files[path.split(sep).join('/')] = readFileSync(file, 'utf8')
  }
  await writeFiles(folder, files)
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const tmp = join(folder, 'tmp')
  await mkdir(tmp, { recursive: true })
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}), SHOP_PORT: String(await freePort()) }
  for (const name of agentVariables) delete env[name]
  return { folder, env }
}

// The right fix of the answer file: read the total from the summary as it is drawn when the person pays.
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

// One answer as a person reads it: printed whole, and on one screen.
function read(t: TestContext, what: string, text: string): string {
  t.diagnostic(`${what}:`)
  const lines = text.trimEnd().split('\n')
  for (const line of lines) t.diagnostic(line)
  assert.ok(lines.length <= 24, `${what} fits on one screen: ${lines.length} lines`)
  for (const line of lines) assert.ok([...line].length < 80, `${what}: a line shorter than 80 columns: ${line}`)
  return text
}

async function command(t: TestContext, shop: Shop, args: readonly string[], exit: number): Promise<string> {
  const done = await retest(shop, args)
  const said = read(t, `retest ${args.join(' ')}, exit ${String(done.code)}`, `${done.stdout}${done.stderr}`)
  assert.equal(done.code, exit, said)
  return said
}

class Client {
  readonly child: ChildProcessWithoutNullStreams
  readonly exited: Promise<number | null>
  readonly #waiting = new Map<number, (message: Readonly<Record<string, unknown>>) => void>()
  #next = 0
  #pending = ''

  constructor(shop: Shop) {
    const [executable = process.execPath, ...leading] = sourceCommand
    this.child = spawn(executable, [...leading, 'mcp'], { cwd: shop.folder, env: shop.env, windowsHide: true })
    this.child.stdout.setEncoding('utf8').on('data', (text: string) => this.#read(text))
    this.child.stderr.resume()
    this.exited = new Promise((resolve) => this.child.once('close', (code) => resolve(code)))
  }

  async result(method: string, params: Readonly<Record<string, unknown>>): Promise<Readonly<Record<string, unknown>>> {
    this.#next += 1
    const id = this.#next
    const answered = new Promise<Readonly<Record<string, unknown>>>((resolve) => this.#waiting.set(id, resolve))
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    const message = await answered
    const result = message['result']
    assert.ok(isPlainObject(result), JSON.stringify(message))
    return result
  }

  async tool(name: string, args: Readonly<Record<string, unknown>>): Promise<string> {
    const result = await this.result('tools/call', { name, arguments: args })
    const content = result['content']
    assert.ok(Array.isArray(content), JSON.stringify(result))
    const item: unknown = content[0]
    assert.ok(isPlainObject(item) && typeof item['text'] === 'string', JSON.stringify(result))
    return item['text']
  }

  #read(text: string): void {
    this.#pending += text
    const parts = this.#pending.split('\n')
    this.#pending = parts.pop() ?? ''
    for (const part of parts) {
      const message: unknown = JSON.parse(part)
      if (isPlainObject(message) && typeof message['id'] === 'number') this.#waiting.get(message['id'])?.(message)
    }
  }
}

test('the fix loop on the lamp shop from the command line: red with --keep, look, try, close, the fix, green', { timeout: 900_000 }, async (t) => {
  const shop = await shopProject(t, 'retest-loop-cli-')
  const red = await command(t, shop, ['run', 'tests/checkout.retest.ts:3', '--keep'], 1)
  assert.match(red, /screen {3}kept open as session s\d+ +next: look s\d+\n/)
  await command(t, shop, ['session', 'look'], 0)
  const passed = await command(t, shop, ['session', 'try', passingTry], 0)
  assert.match(passed, /It is not a line to keep\./)
  const failed = await command(t, shop, ['session', 'try', failingTry], 1)
  assert.match(failed, /A line that failed is never one to keep\./)
  await command(t, shop, ['session', 'close'], 0)
  await fixTheApp(shop)
  const green = await command(t, shop, ['run', 'tests/checkout.retest.ts:3', '--keep'], 0)
  assert.match(green, /1 passed/)
  assert.match(await command(t, shop, ['session', 'list'], 0), /^No session is open\./)
})

test('the same loop over MCP: run, look, try, try, close, the fix, run', { timeout: 900_000 }, async (t) => {
  const shop = await shopProject(t, 'retest-loop-mcp-')
  const client = new Client(shop)
  t.after(() => {
    if (client.child.exitCode === null) client.child.kill('SIGKILL')
  })
  await client.result('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'the loop test', version: '1.0.0' } })
  client.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  const red = read(t, 'run', await client.tool('run', { file: 'tests/checkout.retest.ts', line: 3, keep: 'on-failure' }))
  assert.match(red, /kept open as session s\d+/)
  read(t, 'look', await client.tool('look', {}))
  assert.match(read(t, 'try, passing', await client.tool('try', { line: passingTry })), /It is not a line to keep\./)
  assert.match(read(t, 'try, failing', await client.tool('try', { line: failingTry })), /A line that failed is never one to keep\./)
  read(t, 'close', await client.tool('close', {}))
  await fixTheApp(shop)
  assert.match(read(t, 'run after the fix', await client.tool('run', { file: 'tests/checkout.retest.ts', line: 3, keep: 'on-failure' })), /1 passed/)
  client.child.stdin.end()
  assert.equal(await client.exited, 0)
})
