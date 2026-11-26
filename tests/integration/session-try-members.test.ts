import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/driver/contract.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { isPlainObject } from '../../src/protocol/schema.ts'
import { holderPlace, thisSystem } from '../../src/session/place.ts'
import { browserPath } from '../support/test-browser.ts'
import { servePages } from './browser-harness.ts'
import { configSource, linkPackage, repositoryRoot, scratchFolder, sourceCommand, waitFor, writeFiles } from './cli-harness.ts'
import { filesHolding, reformattedForms, textHolds } from './secret-search.ts'

// A try line on a screen a run kept may use the members phase D added, as a test may: dblclick(), selectOption(),
// setChecked(), the checks of what they did and a read, each through `retest session try`. On Retest's own drivers,
// which declare no double click, dblclick() is refused by name. A value check that fails on the field the test typed a
// secret into prints the secret's name, never its value, on either driver (R1). A password field's value, which Retest
// does not know as a secret, is withheld wherever it would show (R1, D143, D175): in a failing and a passing check, a
// read, a look, the run's trace and `retest inspect`, through both doors, on every engine of the driver, and the canary
// search finds it in nothing printed or returned and in no file of the project. Each command is a process of its own, as
// a coding agent runs them.

type Command = { code: number | null; stdout: string; stderr: string }

const commandWithinMs = 120_000
// Made up, so that no run of ten characters of either is in anything a browser or Retest writes of its own.
const token = 'tq4h-9wz2-rk7m-c3vx'
const password = 'pw-canary-4471-xj'

const page = `<!doctype html><title>Sign up · Try test</title>
<h1>Sign up</h1>
<form aria-label="Sign up">
<label>Invite code <input data-testid="code"></label>
<label>Password <input type="password" data-testid="password" value="${password}"></label>
<label>Country <select data-testid="country"><option value="ca">Canada</option><option value="fr">France</option></select></label>
<label><input type="checkbox" data-testid="news"> Send me news</label>
<button type="button" data-testid="twice" ondblclick="document.querySelector('[data-testid=said]').textContent = 'Clicked twice'">Twice</button>
<p data-testid="said">Not yet</p>
</form>`

// A password field whose value no secret holds. The page's script joins it from pieces shorter than the canary search's
// ten characters, so the page the browser may cache holds no part of it: what the search finds, Retest wrote.
const passwordPage = `<!doctype html><title>Sign in · Try test</title>
<h1>Sign in</h1>
<form aria-label="Sign in">
<label>Password <input type="password" data-testid="password"></label>
</form>
<script>document.querySelector('[data-testid=password]').value = ${JSON.stringify([password.slice(0, 5), password.slice(5, 10), password.slice(10)])}.join('')</script>`

// A field that takes none of the text a fill types, in each engine's own way, as the driver's fill-words test makes it:
// a beforeinput listener cancels the text where the browser lets it; on Firefox, whose fill is one composition no
// listener can cancel, the field turns read-only as the composition starts. The run fills Name and the door's try fills
// Nickname, so on Firefox the try meets a field that is not read-only yet, as the run did.
const refusingPage = `<!doctype html><meta charset="utf-8"><title>Refusing · Try test</title>
<label>Name <input id="name"></label>
<label>Nickname <input id="nickname"></label>
<script>
  for (const field of document.querySelectorAll('input')) {
    field.addEventListener('beforeinput', (event) => event.preventDefault())
    field.addEventListener('compositionstart', () => { field.readOnly = true })
  }
</script>`

// The text a fill types into the refusing field. The test file and the try line make it from its parts as they run, so
// neither holds any part of it the search looks for.
const marker = 'marker-door-k8vq3'
const madeMarker = `[${marker.split('-').map((part) => JSON.stringify(part)).join(', ')}].join('-')`

// The first test types the secret, then fails at its check, so the run keeps the screen. The second passes one value
// check on the password field and fails another, so its trace and its run folder hold both checks. The third fills the
// refusing field, so its run fails on the fill and keeps that screen.
const signUp = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('signs up', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('code').fill(secret('code'))
  await expect(page.getByTestId('said')).toHaveText('Signed up', { timeout: 1000 }) // fails on purpose, well within the test's time
})

test('checks the password', async ({ page }) => {
  await page.goto('/password')
  await expect(page.getByTestId('password')).not.toHaveValue('')
  await expect(page.getByTestId('password')).toHaveValue('nothing like it', { timeout: 1000 }) // fails on purpose, well within the test's time
})

test('signs in with a name the page refuses', async ({ page }) => {
  await page.goto('/refusing')
  await page.getByLabel('Name').fill(${madeMarker})
})
`

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']

// The app's one target: Chromium at the test browser's path; Firefox and WebKit as the driver finds them.
function targetOf(engine: WebEngine, baseUrl: string): string {
  if (engine === 'chromium') return `chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(baseUrl)} })`
  return `{ browser: '${engine}', baseUrl: ${JSON.stringify(baseUrl)} }`
}

function retest(folder: string, env: NodeJS.ProcessEnv, args: readonly string[]): Promise<Command> {
  const [executable = process.execPath, ...leading] = sourceCommand
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...leading, ...args], { cwd: folder, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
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

function shown(t: TestContext, what: string, command: Command): void {
  t.diagnostic(`${what}, exit ${String(command.code)}:`)
  for (const line of `${command.stdout}${command.stderr}`.trimEnd().split('\n')) t.diagnostic(line)
}

type Kept = {
  readonly folder: string
  readonly env: NodeJS.ProcessEnv
  readonly command: (what: string, args: readonly string[]) => Promise<Command>
  readonly printed: string[]
  readonly close: () => Promise<void>
}

// A project whose red test at `line` failed, run with --keep, so the screen is kept as s1: as FAIL with exit 1, or, for
// an outcome Retest cannot tell, as ERROR with exit 2.
async function keptScreen(t: TestContext, engine: WebEngine, line: number, verdict: 'FAIL' | 'ERROR' = 'FAIL'): Promise<Kept> {
  const site = await servePages(t, { '/': page, '/password': passwordPage, '/refusing': refusingPage })
  const folder = await scratchFolder(t, 'retest-session-members-')
  await writeFiles(folder, {
    'retest.config.ts': configSource(`{ apps: { web: ${targetOf(engine, site.url)} }, secrets: { code: env('TRY_CODE') } }`),
    'tests/sign-up.retest.ts': signUp,
  })
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const tmp = join(folder, 'tmp')
  await mkdir(tmp, { recursive: true })
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}), TRY_CODE: token }
  const printed: string[] = []
  const command = async (what: string, args: readonly string[]): Promise<Command> => {
    const done = await retest(folder, env, args)
    shown(t, what, done)
    printed.push(done.stdout, done.stderr)
    return done
  }
  const ran = await command('retest run --keep', ['run', `tests/sign-up.retest.ts:${line}`, '--keep'])
  assert.equal(ran.code, verdict === 'FAIL' ? 1 : 2, `the test is red. stderr:\n${ran.stderr}`)
  assert.ok(ran.stdout.startsWith(`${verdict} `), ran.stdout)
  assert.match(ran.stdout, / {2}screen {3}kept open as session s1 +next: look s1\n$/)
  const close = async (): Promise<void> => {
    assert.equal((await command('retest session close', ['session', 'close'])).code, 0)
    // The holder removes its browser's profile as it ends, inside the folder this test removes after it.
    const record = holderPlace(realpathSync.native(folder), { ...thisSystem(), tmpdir: tmp }).record
    await waitFor('the holder to end with its last session', () => !existsSync(record), 30_000)
  }
  return { folder, env, command, printed, close }
}

// A client of `retest mcp` in the project, the other door: one request at a time, each answer read as its text.
class McpClient {
  readonly child: ChildProcessWithoutNullStreams
  readonly exited: Promise<number | null>
  readonly answers: string[] = []
  readonly #waiting = new Map<number, (message: Readonly<Record<string, unknown>>) => void>()
  #next = 0
  #pending = ''

  constructor(kept: Kept) {
    const [executable = process.execPath, ...leading] = sourceCommand
    this.child = spawn(executable, [...leading, 'mcp'], { cwd: kept.folder, env: kept.env, windowsHide: true })
    this.child.stdout.setEncoding('utf8').on('data', (text: string) => this.#read(text))
    this.child.stderr.setEncoding('utf8').on('data', (text: string) => this.answers.push(text))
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
    this.answers.push(text)
    this.#pending += text
    const parts = this.#pending.split('\n')
    this.#pending = parts.pop() ?? ''
    for (const part of parts) {
      const message: unknown = JSON.parse(part)
      if (isPlainObject(message) && typeof message['id'] === 'number') this.#waiting.get(message['id'])?.(message)
    }
  }
}

// The run folder the kept run wrote, under the project's .retest/runs.
function runFolderOf(folder: string): string {
  const runs = join(folder, '.retest', 'runs')
  const [newest] = readdirSync(runs).filter((name) => name !== 'latest' && statSync(join(runs, name)).isDirectory()).sort().reverse()
  assert.ok(newest !== undefined, `a run folder under ${runs}`)
  return join(runs, newest)
}

// A failed value check on the field a secret was typed into, worded with the secret's name.
const secretCheck = "await expect(page.getByTestId('code')).toHaveValue('nothing like it', { timeout: 1000 })" // fails on purpose, well within the line's time

test("a try line on a kept screen uses dblclick, selectOption, setChecked, their checks and a read, and prints no secret's or password field's value", { timeout: 600_000 }, async (t) => {
  const { command, printed, close } = await keptScreen(t, 'chromium', 3)
  for (const line of [
    "await page.getByTestId('twice').dblclick()",
    "await expect(page.getByTestId('said')).toHaveText('Clicked twice')",
    "await page.getByTestId('country').selectOption('fr')",
    "await expect(page.getByTestId('country')).toHaveValue('fr')",
    "await page.getByTestId('news').setChecked(true)",
    "await expect(page.getByTestId('news')).toBeChecked()",
    "await page.getByTestId('news').setChecked(false)",
    "await expect(page.getByTestId('news')).not.toBeChecked()",
  ]) {
    const tried = await command(`retest session try ${line}`, ['session', 'try', line])
    assert.equal(tried.code, 0, `${line}\n${tried.stdout}${tried.stderr}`)
  }
  const checked = await command('retest session try toHaveValue on the secret', ['session', 'try', secretCheck])
  assert.equal(checked.code, 1, `${checked.stdout}${checked.stderr}`)
  assert.match(checked.stdout, /has value "\{\{code\}\}"/, "the secret's value reads as its name")
  // A read (C-069) answers with what the page shows, which the line prints; it never reads the field a secret was typed
  // into, nor a password field (R1), on either driver.
  const read = await command('retest session try a read', ['session', 'try', "console.log('read:', await page.getByTestId('said').textContent())"])
  assert.equal(read.code, 0, `${read.stdout}${read.stderr}`)
  assert.match(read.stdout, /\n {2}read: Clicked twice\n/)
  for (const testId of ['code', 'password']) {
    const line = `console.log('read:', await page.getByTestId('${testId}').inputValue())`
    const refused = await command(`retest session try inputValue on ${testId}`, ['session', 'try', line])
    assert.equal(refused.code, 1, `the read of ${testId} is refused\n${refused.stdout}${refused.stderr}`)
  }
  assert.equal((await command('retest session look', ['session', 'look'])).code, 0)
  await close()
  for (const [value, what] of [[token, "the secret's value"], [password, "the password field's value"]] as const) {
    assert.equal(printed.some((text) => textHolds(text, value)), false, `nothing any command printed holds ${what} in any form`)
  }
})

// D175: a password field's value is withheld wherever it would show, whatever it holds (lane D6's fix, D143's rule).
const passwordCheck = "await expect(page.getByTestId('password')).toHaveValue('nothing like it', { timeout: 1000 })" // fails on purpose, well within the line's time

for (const engine of engines) {
  test(`a password field's value is in nothing either door prints or returns, and in no file of the project, on ${engine}`, { timeout: 900_000 }, async (t) => {
    const kept = await keptScreen(t, engine, 9)
    const { command, printed, close, folder } = kept
    const ran = printed.join('')
    assert.match(ran, /the value of a password field/, "the run's trace says the value is withheld")
    const failing = await command('retest session try a failing value check', ['session', 'try', passwordCheck])
    assert.equal(failing.code, 1, `${failing.stdout}${failing.stderr}`)
    assert.match(failing.stdout, /the value of a password field/)
    const passing = await command('retest session try a passing value check', ['session', 'try', "await expect(page.getByTestId('password')).not.toHaveValue('')"])
    assert.equal(passing.code, 0, `${passing.stdout}${passing.stderr}`)
    const read = await command('retest session try a read', ['session', 'try', "console.log('read:', await page.getByTestId('password').inputValue())"])
    assert.equal(read.code, 1, `the read is refused\n${read.stdout}${read.stderr}`)
    const look = await command('retest session look', ['session', 'look'])
    assert.equal(look.code, 0, look.stderr)
    assert.match(look.stdout, /\n {13}textbox "Password" \[password\]: value withheld\n/, 'the tree says the value is withheld')
    assert.equal((await command('retest session look --trace', ['session', 'look', '--trace'])).code, 0)
    const run = runFolderOf(folder)
    assert.equal((await command('retest inspect', ['inspect', run])).code, 0)
    assert.equal((await command('retest inspect --json', ['inspect', run, '--json'])).code, 0)

    // The other door, on the same screen: a failing check and a look through `retest mcp`.
    const client = new McpClient(kept)
    t.after(() => client.child.kill('SIGKILL'))
    await client.result('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'the integration test', version: '1.0.0' } })
    client.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    assert.match(await client.tool('try', { session: 's1', line: passwordCheck }), /the value of a password field/)
    await client.tool('look', { session: 's1' })
    client.child.stdin.end()
    assert.equal(await client.exited, 0, 'the server ends with 0 when its input ends')

    await close()
    const locked = (paths: readonly string[]): void => t.diagnostic(`not read, held by the running browser for itself alone: ${paths.join(', ')}`)
    assert.equal([...printed, ...client.answers].some((text) => textHolds(text, password)), false, "nothing either door printed or returned holds the password field's value in any form")
    assert.deepEqual(filesHolding(folder, password, locked), [], "no file of the project holds the password field's value, the run folder and the holder's files included")
  })
}

// D206: a fill whose field takes none of its text fails, and no fill failure holds the text it typed. A door's try goes
// through the same driver, so the run's red fill and the same fill tried on its kept screen answer alike, and neither
// the door's output, its trace nor any file of the project holds the text typed.
const notTaken = 'the page received the text, but the field took none of it'
const notReached = "but the text never reached the element's document"

for (const engine of engines) {
  test(`a fill the field takes none of fails through the door as in a run, and nothing holds its text, on ${engine}`, { timeout: 900_000 }, async (t) => {
    // On Firefox the guard hears no text arrive, as the driver's own case expects there, so Retest cannot tell what
    // received the text: the run's verdict is ERROR, and the screen is kept as for a failure.
    const kept = await keptScreen(t, engine, 15, engine === 'firefox' ? 'ERROR' : 'FAIL')
    const { command, printed, close, folder } = kept
    const words = (text: string): string => text.replace(/\s+/g, ' ')
    const expected = engine === 'firefox' ? notReached : notTaken
    assert.ok(words(printed.join('')).includes(expected), `the run's trace says why the fill failed: ${expected}`)
    const line = `await page.getByLabel('Nickname').fill(${madeMarker})`
    const tried = await command('retest session try the refused fill', ['session', 'try', line])
    assert.equal(tried.code, 1, `${tried.stdout}${tried.stderr}`)
    assert.ok(words(tried.stdout).includes(expected), `the try answers as the run did: ${expected}`)
    const look = await command('retest session look', ['session', 'look'])
    assert.equal(look.code, 0, look.stderr)
    assert.match(look.stdout, /\n {2}tree {5}textbox "Name"(?: \[[^\]]*\])?\n/, 'the look shows the empty field and nothing new')
    assert.equal((await command('retest session look --trace', ['session', 'look', '--trace'])).code, 0)
    await close()
    const locked = (paths: readonly string[]): void => t.diagnostic(`not read, held by the running browser for itself alone: ${paths.join(', ')}`)
    const found: string[] = []
    for (const form of reformattedForms(marker)) {
      if (printed.some((text) => textHolds(text, form))) found.push(`printed: ${form}`)
      for (const held of filesHolding(folder, form, locked)) found.push(`file ${JSON.stringify(held)}: ${form}`)
    }
    assert.deepEqual(found, [], 'nothing the door printed and no file of the project holds the text the fill typed')
  })
}
