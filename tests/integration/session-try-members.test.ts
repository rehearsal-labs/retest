import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { holderPlace, thisSystem } from '../../src/session/place.ts'
import { browserPath } from '../support/test-browser.ts'
import { servePages } from './browser-harness.ts'
import { configSource, linkPackage, repositoryRoot, scratchFolder, sourceCommand, waitFor, writeFiles } from './cli-harness.ts'
import { drivenByPlaywright } from './engines.ts'
import { textHolds } from './secret-search.ts'

// A try line on a screen a run kept may use the members phase D added, as a test may: dblclick(), selectOption(),
// setChecked(), the checks of what they did and a read, each through `retest session try`. A read of the field a
// secret was typed into, or of a password field, is refused. On Retest's own drivers, which
// declare no double click, dblclick() is refused by name. A value check that fails on the field the test typed a secret
// into prints the secret's name, never its value, on either driver (R1); on a password field it prints the field's
// value today, the second test's finding. Each command is a process of its own, as a coding agent runs them.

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

// Types the secret, then fails at its check, so the run keeps the screen.
const signUp = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('signs up', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('code').fill(secret('code'))
  await expect(page.getByTestId('said')).toHaveText('Signed up', { timeout: 1000 }) // fails on purpose, well within the test's time
})
`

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

type Kept = { readonly command: (what: string, args: readonly string[]) => Promise<Command>; readonly printed: readonly string[]; readonly close: () => Promise<void> }

// A project whose red test typed the secret and failed at its check, run with --keep, so the screen is kept as s1.
async function keptScreen(t: TestContext): Promise<Kept> {
  const site = await servePages(t, { '/': page })
  const folder = await scratchFolder(t, 'retest-session-members-')
  await writeFiles(folder, {
    'retest.config.ts': configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(site.url)} }) }, secrets: { code: env('TRY_CODE') } }`),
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
  const ran = await command('retest run --keep', ['run', 'tests/sign-up.retest.ts:3', '--keep'])
  assert.equal(ran.code, 1, `the test is red. stderr:\n${ran.stderr}`)
  assert.match(ran.stdout, /^FAIL signs up /)
  assert.match(ran.stdout, / {2}screen {3}kept open as session s1 +next: look s1\n$/)
  const close = async (): Promise<void> => {
    assert.equal((await command('retest session close', ['session', 'close'])).code, 0)
    // The holder removes its browser's profile as it ends, inside the folder this test removes after it.
    const record = holderPlace(realpathSync.native(folder), { ...thisSystem(), tmpdir: tmp }).record
    await waitFor('the holder to end with its last session', () => !existsSync(record), 30_000)
  }
  return { command, printed, close }
}

// A failed value check on the field a secret was typed into, worded with the secret's name.
const secretCheck = "await expect(page.getByTestId('code')).toHaveValue('nothing like it', { timeout: 1000 })" // fails on purpose, well within the line's time

test("a try line on a kept screen uses dblclick, selectOption, setChecked, their checks and a read, and prints no secret's or password field's value", { timeout: 600_000 }, async (t) => {
  const { command, printed, close } = await keptScreen(t)
  if (drivenByPlaywright()) {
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
  } else {
    const twice = await command("retest session try dblclick, on Retest's own driver", ['session', 'try', "await page.getByTestId('twice').dblclick()"])
    assert.equal(twice.code, 1)
    assert.match(twice.stdout, /\nNot supported: doubleClick\nRetest's own Chromium driver cannot double-click\.\n/, 'the one error for a capability stands as it is')
  }
  const checked = await command('retest session try toHaveValue on the secret', ['session', 'try', secretCheck])
  assert.equal(checked.code, 1, `${checked.stdout}${checked.stderr}`)
  assert.match(checked.stdout, /has value "\{\{code\}\}"/, "the secret's value reads as its name")
  // A read (C-069) answers with what the page shows, which the line prints; it never reads the field a secret was typed
  // into, nor a password field (R1), on either driver.
  if (drivenByPlaywright()) {
    const read = await command('retest session try a read', ['session', 'try', "console.log('read:', await page.getByTestId('said').textContent())"])
    assert.equal(read.code, 0, `${read.stdout}${read.stderr}`)
    assert.match(read.stdout, /\n {2}read: Clicked twice\n/)
  }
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

// Found on 1 December 2026 on both drivers, and reported: a failed value check prints a password field's value, as a
// test's own failure does in the run's trace. The wording is the runner's check's, not the door's.
const passwordFinding = "a failed value check prints a password field's value, on both drivers (reported 1 December 2026)"

test("a failed value check on a password field prints nothing of the field's value", { timeout: 600_000, todo: passwordFinding }, async (t) => {
  const { command, printed, close } = await keptScreen(t)
  const line = "await expect(page.getByTestId('password')).toHaveValue('nothing like it', { timeout: 1000 })" // fails on purpose, well within the line's time
  const checked = await command('retest session try toHaveValue on the password field', ['session', 'try', line])
  assert.equal(checked.code, 1, `${checked.stdout}${checked.stderr}`)
  await close()
  assert.equal(printed.some((text) => textHolds(text, password)), false, "nothing any command printed holds the password field's value in any form")
})
