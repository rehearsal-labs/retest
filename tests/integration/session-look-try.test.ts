import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/driver/contract.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { isPlainObject, parse } from '../../src/protocol/schema.ts'
import { errorCode } from '../../src/shared/error-code.ts'
import { listAnswerSchema } from '../../src/session/wire.ts'
import { browserPath } from '../support/test-browser.ts'
import { servePages } from './browser-harness.ts'
import { configSource, isRunning, linkPackage, repositoryRoot, scratchFolder, sourceCommand, waitFor, writeFiles } from './cli-harness.ts'
import { filesHolding, textHolds } from './secret-search.ts'

// A session opened with `retest session open`, on a page of this test's own, each command a process of its own:
// a try of a goto opens the page, a try types a secret by its name into an empty field, a look reads the page, and
// neither the try's answer nor the look holds the value; a password field's value is never in a look. On the Playwright
// driver the look lists the page's tree, where the typed secret reads as its name, on Chromium, Firefox and WebKit; on
// Retest's own drivers it says the tree needs that driver, on Chromium. Then close leaves no browser. The secret gate's
// search runs twice, while the session is open, its browser's profile in the project's temporary folder, and after the
// holder ended: no file of the project, the holder's own files and the browser's included, holds the value in any form.
// Then, on Chromium, a check that passed on a locator nothing in the session matched is not given back to keep, and one
// on a banner an earlier line saw, which a click then took away, is.

type Command = { code: number | null; stdout: string; stderr: string }

type Project = { folder: string; env: NodeJS.ProcessEnv }

const commandWithinMs = 120_000
// Made up, so that no run of ten characters of it is in anything a browser or Retest writes of its own.
const email = 'kq7v.zt3m@w9xp2lr8.test'
const password = 'hunter2-canary'

// The email field starts empty: the only copy of the secret's value on the page is the one the try types.
const page = `<!doctype html><title>Sign in · Door test</title>
<h1>Sign in</h1>
<form aria-label="Sign in">
<label>Email <input name="email"></label>
<label>Password <input type="password" name="password" value="${password}"></label>
<button type="button">Sign in</button>
</form>`

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']

const engineLabels: Readonly<Record<WebEngine, string>> = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' }

// The app's one target: Chromium at the test browser's path; Firefox and WebKit as the driver finds them, Playwright's
// own builds.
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

function shown(t: TestContext, what: string, command: Command): void {
  t.diagnostic(`${what}, exit ${String(command.code)}:`)
  for (const line of command.stdout.trimEnd().split('\n')) t.diagnostic(line)
}

for (const engine of engines) {
  const on = engine === 'chromium' ? '' : `, on ${engineLabels[engine]}`
  test(`an opened session: try opens the page and types a secret by name, look reads it with no value of a secret or a password${on}`, { timeout: 600_000 }, (t) => session(t, engine))
}

async function session(t: TestContext, engine: WebEngine): Promise<void> {
  const site = await servePages(t, { '/': page })
  const folder = await scratchFolder(t, 'retest-session-look-')
  const config = configSource(`{ apps: { web: ${targetOf(engine, site.url)} }, secrets: { email: env('DOOR_EMAIL') } }`)
  await writeFiles(folder, { 'retest.config.ts': config })
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const tmp = join(folder, 'tmp')
  await mkdir(tmp, { recursive: true })
  const project: Project = { folder, env: { ...process.env, TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}), DOOR_EMAIL: email } }
  const browsers: number[] = []
  const holders: number[] = []
  const printed: string[] = []
  // On Windows a running Chromium holds some files of its profile for itself alone; the search names them.
  const locked = (paths: readonly string[]): void => t.diagnostic(`not read, held by the running browser for itself alone: ${paths.join(', ')}`)
  t.after(() => {
    for (const pid of holders) if (isRunning(pid)) process.kill(pid, 'SIGKILL')
    for (const pid of browsers) if (!browserGone(pid)) process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL')
  })
  const command = async (args: readonly string[]): Promise<Command> => {
    const done = await retest(project, args)
    printed.push(done.stdout, done.stderr)
    return done
  }

  const opened = await command(['session', 'open'])
  shown(t, 'retest session open', opened)
  assert.equal(opened.code, 0, opened.stderr)
  assert.match(opened.stdout, new RegExp(`^Session s1 is open: the app web, target ${engine}, in `))
  assert.match(opened.stdout, /\nLook at it with look s1\. Close it with close s1\.\n$/)
  const listed = await command(['session', 'list', '--json'])
  const answer: unknown = JSON.parse(listed.stdout)
  const sessions = isPlainObject(answer) ? parse(listAnswerSchema, answer['answer']) : undefined
  assert.ok(sessions?.ok === true, listed.stdout)
  browsers.push(...(sessions.value.sessions[0]?.browser.processIds ?? []))
  if (sessions.value.holder !== null) holders.push(sessions.value.holder.pid)

  const went = await command(['session', 'try', "await page.goto('/')"])
  shown(t, 'retest session try goto', went)
  assert.equal(went.code, 0, went.stdout)
  const typed = await command(['session', 'try', "await page.getByLabel('Email').fill(secret('email'))"])
  shown(t, 'retest session try fill', typed)
  assert.equal(typed.code, 0, typed.stdout)
  assert.match(typed.stdout, /\n {2}fill label "Email" with secret email +done\n/)
  const look = await command(['session', 'look'])
  shown(t, 'retest session look', look)
  assert.equal(look.code, 0, look.stderr)
  assert.match(look.stdout, new RegExp(`\\n {2}page {5}${site.url.replaceAll('.', '\\.')}/ {2}"Sign in · Door test"\\n`))
  assert.match(look.stdout, /\n {13}textbox "Email" \[secret\]: value withheld\n/, 'the field Retest typed the secret into says its value is withheld, whatever the page made of it')
  assert.match(look.stdout, /\n {13}textbox "Password" \[password\]: value withheld\n/, 'a password field says its value is withheld, never what it holds')
  assert.match(look.stdout, /\n {11}form "Sign in"\n/)
  for (const [what, text] of [['the fill', typed.stdout], ['the look', look.stdout]] as const) {
    for (const value of [email, password]) assert.equal(text.includes(value), false, `${what} holds nothing of ${value}`)
  }
  assert.deepEqual(filesHolding(folder, email, locked), [], "while the session is open, no file of the project holds the secret's value, the browser's profile and the holder's files included, but for what the browser holds for itself alone")

  const narrowed = await command(['session', 'look', '--in', 'form "Sign in"'])
  shown(t, 'retest session look --in', narrowed)
  assert.equal(narrowed.code, 0, narrowed.stderr)
  assert.match(narrowed.stdout, /\n {2}part {5}form "Sign in"\n/)
  const nowhere = await command(['session', 'look', '--in', 'dialog "Nothing"'])
  assert.equal(nowhere.code, 2, 'a part that is not on the page is refused')
  assert.match(nowhere.stderr, /Nothing on the page matches/)

  const closed = await command(['session', 'close'])
  assert.equal(closed.code, 0, closed.stderr)
  await waitFor('the browser to end after the close', () => browsers.every(browserGone), 30_000)
  // The holder writes how it ended into the project's temporary folder as it goes; the folder is removed after it.
  await waitFor('the holder to end with its last session', () => !holders.some(isRunning), 30_000)
  assert.equal(printed.some((text) => textHolds(text, email)), false, "nothing any command printed holds the secret's value in any form")
  assert.deepEqual(filesHolding(folder, email, locked), [], "after the holder ended, no file of the project holds the secret's value")
}

// A cookie banner whose Close button removes it from the page.
const bannerPage = `<!doctype html><title>Banner · Door test</title>
<h1>Shop</h1>
<div role="status" id="banner">We use cookies <button type="button" onclick="document.getElementById('banner').remove()">Close</button></div>`

test('an opened session gives back no check that passed on a locator nothing in the session matched, and gives back one on a banner a line saw and a click took away', { timeout: 600_000 }, async (t) => {
  const site = await servePages(t, { '/': bannerPage })
  const folder = await scratchFolder(t, 'retest-session-matched-')
  await writeFiles(folder, { 'retest.config.ts': configSource(`{ apps: { web: ${targetOf('chromium', site.url)} } }`) })
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const project: Project = { folder, env: { ...process.env } }
  const holders: number[] = []
  const browsers: number[] = []
  t.after(() => {
    for (const pid of holders) if (isRunning(pid)) process.kill(pid, 'SIGKILL')
    for (const pid of browsers) if (!browserGone(pid)) process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL')
  })
  const opened = await retest(project, ['session', 'open'])
  assert.equal(opened.code, 0, opened.stderr)
  const listed = await retest(project, ['session', 'list', '--json'])
  const answer: unknown = JSON.parse(listed.stdout)
  const sessions = isPlainObject(answer) ? parse(listAnswerSchema, answer['answer']) : undefined
  assert.ok(sessions?.ok === true, listed.stdout)
  browsers.push(...(sessions.value.sessions[0]?.browser.processIds ?? []))
  if (sessions.value.holder !== null) holders.push(sessions.value.holder.pid)
  const tried = async (line: string): Promise<Command> => {
    const done = await retest(project, ['session', 'try', line])
    shown(t, `retest session try ${line}`, done)
    return done
  }

  assert.equal((await tried("await page.goto('/')")).code, 0)
  const misspelt = await tried("await expect(page.getByTestId('eror-banner')).toBeHidden()")
  assert.equal(misspelt.code, 0, 'the line passed')
  assert.match(misspelt.stdout, /^The line passed in /)
  assert.match(misspelt.stdout, /\ngetByTestId\('eror-banner'\) matched nothing at any point in this session\.\nA check on a locator that matches nothing passes whatever the app does\.\n/)
  assert.doesNotMatch(misspelt.stdout, /Keep this line/, 'a check that matched nothing is not given back')
  assert.match(misspelt.stdout, /\nCheck the spelling, or first check that it is there\.\n$/, 'it ends with what to do')

  for (const line of ["await expect(page.getByRole('status')).toBeVisible()", "await page.getByRole('button', { name: 'Close' }).click()", "await expect(page.getByRole('status')).toBeHidden()"]) {
    const done = await tried(line)
    assert.equal(done.code, 0, done.stdout)
    assert.ok(done.stdout.includes(`\nKeep this line in the test:\n  ${line}\n`), `${line} is given back to keep:\n${done.stdout}`)
  }

  const closed = await retest(project, ['session', 'close'])
  assert.equal(closed.code, 0, closed.stderr)
  await waitFor('the browser to end after the close', () => browsers.every(browserGone), 30_000)
  await waitFor('the holder to end with its last session', () => !holders.some(isRunning), 30_000)
})
