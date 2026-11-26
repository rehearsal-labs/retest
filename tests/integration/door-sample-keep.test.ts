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
import { closeAnswerSchema, listAnswerSchema } from '../../src/session/wire.ts'
import { answersAt, freePort, isRunning, linkPackage, repositoryRoot, scratchFolder, sourceCommand, waitFor, writeFiles } from './cli-harness.ts'

// The point of lane D2 on the lamp shop of examples/door-sample: its red test run with `retest run --keep` prints the
// short trace, which names the failing line, what the check saw, the page's console error and its failed request, and
// keeps the checkout page open as a session. A second process lists that screen, a second run ends the holder that kept
// it and keeps its own, and `retest session close` releases the last one, leaving no browser, holder or shop server. A
// test that passes keeps nothing. Each command is a process of its own, as a coding agent runs them.

type Command = { code: number | null; stdout: string; stderr: string }

type Shop = { folder: string; env: NodeJS.ProcessEnv; port: number; place: HolderPlace }

const shopFolder = join(repositoryRoot, 'examples/door-sample')
const redTest = 'tests/checkout.retest.ts'
const greenTest = 'tests/lamps.retest.ts'
const commandWithinMs = 180_000

const green = `import { expect, test } from '@rehearsal-labs/retest'

test('shows the lamps', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Lamps and bulbs' })).toBeVisible()
})
`

// Every file of the shop, by its path inside the shop's folder written with `/`.
function shopFiles(): Record<string, string> {
  const files: Record<string, string> = {}
  for (const path of readdirSync(shopFolder, { recursive: true, encoding: 'utf8' })) {
    const file = join(shopFolder, path)
    if (statSync(file).isFile()) files[path.split(sep).join('/')] = readFileSync(file, 'utf8')
  }
  return files
}

function lineOf(files: Readonly<Record<string, string>>, file: string, text: string): number {
  const index = (files[file] ?? '').split('\n').findIndex((line) => line.includes(text))
  assert.ok(index !== -1, `${file} holds ${text}`)
  return index + 1
}

// A copy of the shop outside the repository, with Retest linked by its package name, on a port of its own, with a
// temporary folder of its own that every command shares, as the commands of one terminal do.
async function shopProject(t: TestContext, files: Readonly<Record<string, string>>): Promise<Shop> {
  const folder = await scratchFolder(t, 'retest-keep-')
  await writeFiles(folder, files)
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const tmp = join(folder, 'tmp')
  await mkdir(tmp, { recursive: true })
  const port = await freePort()
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}), SHOP_PORT: String(port) }
  for (const name of agentVariables) delete env[name]
  const place = holderPlace(realpathSync.native(folder), { ...thisSystem(), tmpdir: tmp })
  return { folder, env, port, place }
}

// One `retest` command from source, run to its end: its exit, and once its output has closed.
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

// After the test, whatever a holder and its browsers left running is ended, so a failure leaves nothing behind.
function endAfter(t: TestContext, shop: Shop, browsers: Set<number>, holders: Set<number>): void {
  t.after(async () => {
    const running = holderPid(shop)
    if (running !== undefined) holders.add(running)
    for (const pid of holders) {
      if (!isRunning(pid)) continue
      process.kill(pid, 'SIGTERM')
      await sleep(5000) // a holder told to stop gets a moment to close its browsers before it is killed
      if (isRunning(pid)) process.kill(pid, 'SIGKILL')
    }
    for (const pid of browsers) {
      if (browserGone(pid)) continue
      if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL')
      else if (isRunning(pid)) process.kill(pid, 'SIGKILL')
    }
  })
}

// The short trace as printed, checked to fit one screen: at most 24 lines, each shorter than 80 columns.
function printedTrace(t: TestContext, what: string, command: Command): string[] {
  t.diagnostic(`${what}, exit ${String(command.code)}:`)
  for (const line of command.stdout.trimEnd().split('\n')) t.diagnostic(line)
  const lines = command.stdout.trimEnd().split('\n')
  assert.ok(lines.length <= 24, `the trace fits one screen: ${lines.length} lines`)
  for (const line of lines) assert.ok([...line].length < 80, `a line shorter than 80 columns: ${line}`)
  return lines
}

function keptSession(lines: readonly string[]): string {
  const screen = lines.map((line) => /^ {2}screen {3}kept open as session (s\d+) +next: look s\d+$/.exec(line)?.[1]).find((id) => id !== undefined)
  assert.ok(screen !== undefined, `the trace says where the screen is:\n${lines.join('\n')}`)
  return screen
}

test("the lamp shop's red test with --keep prints the short trace and keeps the checkout page, which a second process lists and close releases", { timeout: 600_000 }, async (t) => {
  const files = { ...shopFiles(), [greenTest]: green }
  const shop = await shopProject(t, files)
  const browsers = new Set<number>()
  const holders = new Set<number>()
  endAfter(t, shop, browsers, holders)
  const testLine = lineOf(files, redTest, "test('pays for a cart'")
  const checkLine = lineOf(files, redTest, "getByTestId('notice')")

  const red = await retest(shop, ['run', `${redTest}:${testLine}`, '--keep'])
  const lines = printedTrace(t, `retest run ${redTest}:${testLine} --keep`, red)
  assert.equal(red.code, 1, `the run's own exit code for a failed test. stderr:\n${red.stderr}`)
  assert.match(lines[0] ?? '', new RegExp(`^FAIL pays for a cart +${redTest.replaceAll('.', '\\.')}:${checkLine} +\\d+:\\d\\d$`), 'it names the failing line')
  assert.ok(lines.includes('           saw: "Card declined"'), 'it shows what the check saw')
  assert.ok(lines.includes('           expected: /^Order #\\d+ is paid\\.$/'), 'and the pattern it expected, as the test wrote it')
  const said = lines.join(' ').replace(/\s+/g, ' ')
  assert.match(said, / console 1 error Payment failed: POST \/orders answered 500: Something went wrong\. \(checkout\.js:\d+\) /, "it names the page's console error by its text and place")
  assert.ok(lines.includes('  network  POST /orders 500'), 'it names the failed request')
  assert.ok(lines.includes('  rule     none'), 'no rule refused a step')
  const first = keptSession(lines)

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
  assert.match(human.stdout, new RegExp(`^${first} {2}shop {2}chrome {2}http://127\\.0\\.0\\.1:${shop.port}/checkout {2}kept by the run of ${redTest.replaceAll('.', '\\.')}:${checkLine} {2}opened `))

  const again = await retest(shop, ['run', `${redTest}:${testLine}`, '--keep'])
  const second = printedTrace(t, 'the same run again', again)
  assert.equal(again.code, 1)
  const next = keptSession(second)
  assert.notEqual(next, first)
  assert.equal(second.at(-1), `Retest closed ${first} to start this run in a session holder of its own.`)
  await waitFor('the first screen\'s browser to end', () => screen.browser.processIds.every(browserGone), 30_000)

  const relisted = answerOf(await retest(shop, ['session', 'list', '--json']), listAnswerSchema)
  assert.deepEqual(relisted.sessions.map((session) => session.id), [next], 'only the new screen is open, so the fix loop never waits on its own last screen')
  const kept = relisted.sessions[0]
  for (const pid of kept?.browser.processIds ?? []) browsers.add(pid)
  if (relisted.holder !== null) holders.add(relisted.holder.pid)

  const closed = answerOf(await retest(shop, ['session', 'close', '--json']), closeAnswerSchema)
  assert.deepEqual(closed, { session: { id: next, ending: 'ended' }, holderEnding: true })
  await waitFor('the kept browser to end after the close', () => (kept?.browser.processIds ?? []).every(browserGone), 30_000)
  await waitFor('the holder to end with its last screen', () => holderPid(shop) === undefined, 30_000)
  assert.equal(await answersAt(`http://127.0.0.1:${shop.port}/`), false, 'the shop the run started stopped with the screen')

  const passed = await retest(shop, ['run', `${greenTest}:3`, '--keep'])
  t.diagnostic(`retest run ${greenTest}:3 --keep, exit ${String(passed.code)}: ${passed.stdout.trimEnd()}`)
  assert.equal(passed.code, 0, passed.stderr)
  assert.match(passed.stdout, /^retest: 1 passed \(1\)/, 'a pass prints what a run prints')
  await waitFor('the holder of a run that kept nothing to end', () => holderPid(shop) === undefined, 30_000)
  assert.deepEqual(answerOf(await retest(shop, ['session', 'list', '--json']), listAnswerSchema), { sessions: [], holder: null }, 'nothing was kept')
})
