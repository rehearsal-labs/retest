import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/driver/contract.ts'
import type { TreeNode } from '../../src/driver/playwright/tree.ts'
import type { LookAnswer } from '../../src/session/wire.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { PlaywrightPage } from '../../src/driver/playwright/page.ts'
import { isPlainObject, parse } from '../../src/protocol/schema.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { answerText } from '../../src/session/answer-text.ts'
import { lookAt } from '../../src/session/look.ts'
import { holderPlace, thisSystem } from '../../src/session/place.ts'
import { ScreenWatch } from '../../src/session/screen-watch.ts'
import { listAnswerSchema, lookAnswerSchema } from '../../src/session/wire.ts'
import { errorCode } from '../../src/shared/error-code.ts'
import { assertOk, browserPath, closeMs, goto, scratchFolder as browserScratchFolder, servePages, setupMs } from './browser-harness.ts'
import { configSource, environmentOutsideJob, isRunning, linkPackage, repositoryRoot, scratchFolder, sourceCommand, waitFor, writeFiles } from './cli-harness.ts'
import { filesHolding, reformattedForms, textHolds } from './secret-search.ts'

type Command = { code: number | null; stdout: string; stderr: string }
type Project = { folder: string; env: NodeJS.ProcessEnv }

const commandWithinMs = 120_000
const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const engineLabels: Readonly<Record<WebEngine, string>> = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' }

// Made up, so that no run of ten characters of it is in anything a browser or Retest writes of its own.
const lookEmail = 'kq7v.zt3m@w9xp2lr8.test'
const canaryPassword = 'hunter2-canary'
const framePassword = 'frame-canary-77'
const treeEmail = 'ada@example.com'
const cardNumber = '5137902644183395'
const token = 'tq4h-9wz2-rk7m-c3vx'
const tryPassword = 'pw-canary-4471-xj'

// The email field starts empty: the only copy of the secret's value on the page is the one the try types.
const signInPage = `<!doctype html><title>Sign in · Door test</title>
<h1>Sign in</h1>
<form aria-label="Sign in">
<label>Email <input name="email"></label>
<label>Password <input type="password" name="password" value="${canaryPassword}"></label>
<button type="button">Sign in</button>
</form>`

// A cookie banner whose Close button removes it from the page.
const bannerPage = `<!doctype html><title>Banner · Door test</title>
<h1>Shop</h1>
<div role="status" id="banner">We use cookies <button type="button" onclick="document.getElementById('banner').remove()">Close</button></div>`

const treeForm = `<!doctype html><html><head><title>Sign in · Tree test</title><script>
  // The page's own world says no input is a password field, and gives no input's value away.
  const own = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'type')
  Object.defineProperty(HTMLInputElement.prototype, 'type', { configurable: true, get() { return 'text' }, set(value) { own.set.call(this, value) } })
</script></head><body>
<nav aria-label="Main"><a href="/form">Home</a> <a href="/many">Orders</a></nav>
<main>
<h1>Sign in</h1>
<p role="alert">Wrong password</p>
<form aria-label="Sign in">
<label>Email <input name="email" value="${treeEmail}"></label>
<label>Password <input id="password" type="password" name="password" value="${canaryPassword}"></label>
<label><input type="checkbox" checked> Remember me</label>
<button type="submit">Sign in</button>
</form>
<button aria-labelledby="password">Show</button>
<section aria-label="Cookies" data-test="cookies"><button>Only necessary cookies</button> <button>Accept all cookies</button></section>
<iframe title="Help" srcdoc="<label>Frame secret <input type=password value=${framePassword}></label><button>Help</button>"></iframe>
</main></body></html>`

// A sign-in form whose "show password" button turns the password field to text, as many apps' forms do, and a web
// component with a password field of its own in an open shadow root, which its own button turns to text.
const togglePage = `<!doctype html><title>Toggle</title>
<label>Password <input id="pw" type="password" value="${canaryPassword}"></label>
<button type="button" onclick="document.getElementById('pw').type = 'text'">Show password</button>
<pin-field></pin-field>
<script>
  customElements.define('pin-field', class extends HTMLElement {
    connectedCallback() {
      const root = this.attachShadow({ mode: 'open' })
      root.innerHTML = '<label>PIN <input id="pin" type="password" value="${framePassword}"></label><button type="button">Show PIN</button>'
      root.querySelector('button').addEventListener('click', () => { root.getElementById('pin').type = 'text' })
    }
  })
</script>`

// A card number field that groups what is typed into it in fours, as many checkouts do, and a field beside it that
// holds no secret.
const cardPage = `<!doctype html><title>Card</title>
<label>Card number <input id="card" autocomplete="off"></label>
<label>Name <input value="Ada"></label>
<script>
  const card = document.getElementById('card')
  card.addEventListener('input', () => { card.value = card.value.replace(/\\D/g, '').replace(/(\\d{4})(?=\\d)/g, '$1 ') })
</script>`

const manyPage = `<!doctype html><title>Orders</title><h1>Orders</h1>${Array.from({ length: 75 }, (_, index) => `<a href="/orders/${index + 1}">Order ${index + 1}</a>`).join(' ')}`

const signUpPage = `<!doctype html><title>Sign up · Try test</title>
<h1>Sign up</h1>
<form aria-label="Sign up">
<label>Invite code <input data-testid="code"></label>
<label>Password <input type="password" data-testid="password" value="${tryPassword}"></label>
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
<script>document.querySelector('[data-testid=password]').value = ${JSON.stringify([tryPassword.slice(0, 5), tryPassword.slice(5, 10), tryPassword.slice(10)])}.join('')</script>`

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

// The app's one target: Chromium at the test browser's path; Firefox and WebKit as the driver finds them, Playwright's
// own builds.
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
  for (const line of `${command.stdout}${command.stderr}`.trimEnd().split('\n')) t.diagnostic(line)
}

function treeLine(node: TreeNode): string {
  return [`${'  '.repeat(node.depth)}${node.role}`, node.name === '' ? '' : ` "${node.name}"`, node.states.length === 0 ? '' : ` [${node.states.join(', ')}]`, node.valueWithheld === undefined ? '' : ` value withheld (${node.valueWithheld})`, node.value === undefined ? '' : `: ${node.value}`].join('')
}

// --- Session look & try (session-look-try) ---

for (const engine of engines) {
  const on = engine === 'chromium' ? '' : `, on ${engineLabels[engine]}`
  test(`an opened session: try opens the page and types a secret by name, look reads it with no value of a secret or a password${on}`, { timeout: 600_000 }, (t) => runLookTrySession(t, engine))
}

async function runLookTrySession(t: TestContext, engine: WebEngine): Promise<void> {
  const site = await servePages(t, { '/': signInPage })
  const folder = await scratchFolder(t, 'retest-session-look-')
  const config = configSource(`{ apps: { web: ${targetOf(engine, site.url)} }, secrets: { email: env('DOOR_EMAIL') } }`)
  await writeFiles(folder, { 'retest.config.ts': config })
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const tmp = join(folder, 'tmp')
  await mkdir(tmp, { recursive: true })
  const project: Project = { folder, env: { ...environmentOutsideJob(), TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}), DOOR_EMAIL: lookEmail } }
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
    const done = await retest(project.folder, project.env, args)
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
    for (const value of [lookEmail, canaryPassword]) assert.equal(text.includes(value), false, `${what} holds nothing of ${value}`)
  }
  assert.deepEqual(filesHolding(folder, lookEmail, locked), [], "while the session is open, no file of the project holds the secret's value, the browser's profile and the holder's files included, but for what the browser holds for itself alone")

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
  assert.equal(printed.some((text) => textHolds(text, lookEmail)), false, "nothing any command printed holds the secret's value in any form")
  assert.deepEqual(filesHolding(folder, lookEmail, locked), [], "after the holder ended, no file of the project holds the secret's value")
}

test('an opened session gives back no check that passed on a locator nothing in the session matched, and gives back one on a banner a line saw and a click took away', { timeout: 600_000 }, async (t) => {
  const site = await servePages(t, { '/': bannerPage })
  const folder = await scratchFolder(t, 'retest-session-matched-')
  await writeFiles(folder, { 'retest.config.ts': configSource(`{ apps: { web: ${targetOf('chromium', site.url)} } }`) })
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const tmp = join(folder, 'tmp')
  await mkdir(tmp, { recursive: true })
  const project: Project = { folder, env: { ...environmentOutsideJob(), TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}) } }
  const holders: number[] = []
  const browsers: number[] = []
  t.after(() => {
    for (const pid of holders) if (isRunning(pid)) process.kill(pid, 'SIGKILL')
    for (const pid of browsers) if (!browserGone(pid)) process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL')
  })
  const opened = await retest(project.folder, project.env, ['session', 'open'])
  assert.equal(opened.code, 0, opened.stderr)
  const listed = await retest(project.folder, project.env, ['session', 'list', '--json'])
  const answer: unknown = JSON.parse(listed.stdout)
  const sessions = isPlainObject(answer) ? parse(listAnswerSchema, answer['answer']) : undefined
  assert.ok(sessions?.ok === true, listed.stdout)
  browsers.push(...(sessions.value.sessions[0]?.browser.processIds ?? []))
  if (sessions.value.holder !== null) holders.push(sessions.value.holder.pid)
  const tried = async (line: string): Promise<Command> => {
    const done = await retest(project.folder, project.env, ['session', 'try', line])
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

  const closed = await retest(project.folder, project.env, ['session', 'close'])
  assert.equal(closed.code, 0, closed.stderr)
  await waitFor('the browser to end after the close', () => browsers.every(browserGone), 30_000)
  await waitFor('the holder to end with its last session', () => !holders.some(isRunning), 30_000)
})

// --- Accessibility tree & secret withholding across engines (session-tree, 1 shared browser per engine) ---

for (const engine of engines) {
  test(`the page's tree on the Playwright driver, ${engine}`, async (t) => {
    const site = await servePages(t, { '/form': treeForm, '/many': manyPage, '/toggle': togglePage, '/card': cardPage })
    const folder = await browserScratchFolder(t)
    const program = engine === 'chromium' ? { executablePath: browserPath() } : {}
    const browser = await launchPlaywright({ engine, ...program, headless: true, logFile: join(folder, 'browser.log') }, setupMs)
    t.after(() => browser.close(closeMs))

    async function newPage(sub: TestContext): Promise<PlaywrightPage> {
      const page = await browser.newPage({ baseUrl: site.url }, setupMs)
      sub.after(() => page.dispose(closeMs))
      assert.ok(page instanceof PlaywrightPage, 'a page of the Playwright driver')
      return page
    }

    await t.test('lists what a person can act on and what announces itself, and no password field holds its value', async (sub) => {
      const page = await newPage(sub)
      assertOk(await goto(page, '/form'))
      const read = await page.readTree({ limit: 60 }, 10_000)
      assert.ok(read.ok, read.ok ? '' : read.failure.message)
      const lines = read.tree.nodes.map(treeLine)
      sub.diagnostic(lines.join('\n'))
      for (const expected of ['navigation "Main"', '  link "Home"', 'heading "Sign in" [level=1]', 'alert: Wrong password', 'form "Sign in"', `  textbox "Email": ${treeEmail}`, '  textbox "Password" value withheld (password)', '  checkbox "Remember me" [checked]', '  button "Sign in"', 'region "Cookies"', '  button "Only necessary cookies"']) {
        assert.ok(lines.includes(expected), `the tree holds ${JSON.stringify(expected)}:\n${lines.join('\n')}`)
      }
      assert.ok(lines.includes('button "•••"'), `a password's value that names another element is taken out of its name:\n${lines.join('\n')}`)
      assert.ok(lines.some((each) => each.startsWith('iframe')), 'a frame is listed')
      assert.equal(lines.some((each) => each.includes('Frame secret') || each.includes('Help"')), false, "a frame's content is not read")
      const whole = JSON.stringify(read)
      for (const value of [canaryPassword, framePassword]) assert.equal(whole.includes(value), false, `no line holds ${value}`)
      assert.equal(read.tree.left, 0)
    })

    await t.test('is cut at its limit with a count of the rest, and narrowed to one part, which must match one element', async (sub) => {
      const page = await newPage(sub)
      assertOk(await goto(page, '/many'))
      const cut = await page.readTree({ limit: 60 }, 10_000)
      assert.ok(cut.ok, cut.ok ? '' : cut.failure.message)
      assert.deepEqual([cut.tree.nodes.length, cut.tree.left], [60, 16], 'a heading and 75 links: 60 kept, 16 counted')
      assertOk(await goto(page, '/form'))
      const part = await page.readTree({ within: { by: 'role', role: 'region', name: 'Cookies' }, limit: 60 }, 10_000)
      assert.ok(part.ok, part.ok ? '' : part.failure.message)
      assert.deepEqual(part.tree.nodes.map(treeLine), ['region "Cookies"', '  button "Only necessary cookies"', '  button "Accept all cookies"'])
      const none = await page.readTree({ within: { by: 'role', role: 'dialog' }, limit: 60 }, 10_000)
      assert.deepEqual(none.ok ? undefined : none.failure.class, 'not_found')
      const several = await page.readTree({ within: { by: 'role', role: 'button' }, limit: 60 }, 10_000)
      assert.deepEqual(several.ok ? undefined : several.failure.class, 'ambiguous')
    })

    await t.test('a field a "show password" button turned to text keeps its value withheld, as every look withholds it (R1, D143)', async (sub) => {
      const page = await newPage(sub)
      assertOk(await goto(page, '/toggle'))
      const before = await page.readTree({ limit: 60 }, 10_000)
      assert.ok(before.ok, before.ok ? '' : before.failure.message)
      assert.ok(before.tree.nodes.map(treeLine).includes('textbox "Password" value withheld (password)'))
      assert.ok(before.tree.nodes.map(treeLine).includes('textbox "PIN" value withheld (password)'), 'a password field in an open shadow root is one')
      assertOk(await page.execute({ kind: 'click', locator: { by: 'role', role: 'button', name: 'Show password' } }, 10_000))
      assertOk(await page.execute({ kind: 'click', locator: { by: 'role', role: 'button', name: 'Show PIN' } }, 10_000))
      const after = await page.readTree({ limit: 60 }, 10_000)
      assert.ok(after.ok, after.ok ? '' : after.failure.message)
      const lines = after.tree.nodes.map(treeLine)
      for (const field of ['Password', 'PIN']) assert.ok(lines.includes(`textbox "${field}" value withheld (password)`), `the field shown as text is still a password field:\n${lines.join('\n')}`)
      for (const value of [canaryPassword, framePassword]) assert.equal(JSON.stringify([before, after]).includes(value), false, `no look holds ${value}`)
    })

    await t.test('a field Retest typed a secret into keeps its value out of the tree, however the page changed the text (R1)', async (sub) => {
      const page = await newPage(sub)
      assertOk(await goto(page, '/card'))
      assertOk(await page.execute({ kind: 'fill', locator: { by: 'label', text: 'Card number' }, value: cardNumber, secret: 'card', allowedOrigins: [site.url] }, 10_000))
      const read = await page.readTree({ limit: 60 }, 10_000)
      assert.ok(read.ok, read.ok ? '' : read.failure.message)
      const lines = read.tree.nodes.map(treeLine)
      assert.ok(lines.includes('textbox "Card number" value withheld (secret)'), `the field Retest typed the secret into is withheld:\n${lines.join('\n')}`)
      assert.ok(lines.includes('textbox "Name": Ada'), `a field with no secret shows its value:\n${lines.join('\n')}`)
      for (const formatted of reformattedForms(cardNumber)) assert.equal(textHolds(JSON.stringify(read), formatted), false, `the tree holds nothing of ${formatted}`)
    })

    await t.test("a look's part named by its test id reads the attribute the config names, and data-testid with none (C-004)", async (sub) => {
      const page = await newPage(sub)
      const watch = await ScreenWatch.start(page, (text) => text, 10_000)
      sub.after(() => watch.stop())
      assertOk(await goto(page, '/form'))
      const screen = { id: 's1', app: 'web', page, redactor: new Redactor(), readWithinMs: 10_000, watch, looked: false }
      const named = await lookAt({ ...screen, testIdAttribute: 'data-test' }, { in: 'testId "cookies"' }, undefined)
      assert.ok(named.ok, named.ok ? '' : named.failure.message)
      const look = parse(lookAnswerSchema, named.answer)
      assert.ok(look.ok)
      const { tree } = look.value
      assert.deepEqual(tree.state === 'read' ? tree.lines.map((each) => `${each.role} "${each.name}"`) : tree.reason, ['region "Cookies"', 'button "Only necessary cookies"', 'button "Accept all cookies"'])
      const unnamed = await lookAt(screen, { in: 'testId "cookies"' }, undefined)
      assert.equal(unnamed.ok ? undefined : unnamed.failure.class, 'not_found', 'with no attribute a test id is data-testid, which the page does not have')
    })

    await t.test('the look a door prints of the page: the tree, a secret replaced by its name, and why there are no records yet', async (sub) => {
      const page = await newPage(sub)
      const redactor = new Redactor()
      redactor.learn('email', treeEmail)
      const watch = await ScreenWatch.start(page, (text) => redactor.redact(text), 10_000)
      sub.after(() => watch.stop())
      assertOk(await goto(page, '/form'))
      const answer = await lookAt({ id: 's1', app: 'web', page, redactor, readWithinMs: 10_000, watch, looked: false }, {}, undefined)
      assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
      const look = parse(lookAnswerSchema, answer.answer)
      assert.ok(look.ok)
      const text = answerText({ call: 'look', args: {} }, answer, Date.now()).text
      sub.diagnostic(`retest session look, on ${engine}:`)
      for (const each of text.split('\n')) sub.diagnostic(each)
      assert.match(text, /\n {2}page {5}http:\/\/127\.0\.0\.1:\d+\/form {2}"Sign in · Tree test"\n/)
      assert.match(text, /\n {13}textbox "Email": \{\{email\}\}\n/)
      assert.match(text, /\n {13}textbox "Password" \[password\]: value withheld\n/)
      for (const value of [canaryPassword, framePassword, treeEmail]) assert.equal(text.includes(value) || JSON.stringify(look.value satisfies LookAnswer).includes(value), false, `the look holds nothing of ${value}`)
      for (const each of text.split('\n')) assert.ok([...each].length < 80, `shorter than 80 columns: ${each}`)
    })
  })
}

// --- Session try members, password withholding & refused fills across engines (session-try-members) ---

type Kept = {
  readonly folder: string
  readonly env: NodeJS.ProcessEnv
  readonly command: (what: string, args: readonly string[]) => Promise<Command>
  readonly printed: string[]
  readonly close: () => Promise<void>
}

// A project whose red test at `line` failed, run with --keep, so the screen is kept as s1: as Failed with exit 1, or,
// for an outcome Retest cannot tell, as Error with exit 2. The run's outcome and exit code come first, then the trace.
async function keptScreen(t: TestContext, engine: WebEngine, line: number, verdict: 'Failed' | 'Error' = 'Failed'): Promise<Kept> {
  const site = await servePages(t, { '/': signUpPage, '/password': passwordPage, '/refusing': refusingPage })
  const folder = await scratchFolder(t, 'retest-session-members-')
  await writeFiles(folder, {
    'retest.config.ts': configSource(`{ apps: { web: ${targetOf(engine, site.url)} }, secrets: { code: env('TRY_CODE') } }`),
    'tests/sign-up.retest.ts': signUp,
  })
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const tmp = join(folder, 'tmp')
  await mkdir(tmp, { recursive: true })
  const env: NodeJS.ProcessEnv = { ...environmentOutsideJob(), TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}), TRY_CODE: token }
  const printed: string[] = []
  const command = async (what: string, args: readonly string[]): Promise<Command> => {
    const done = await retest(folder, env, args)
    shown(t, what, done)
    printed.push(done.stdout, done.stderr)
    return done
  }
  const ran = await command('retest run --keep', ['run', `tests/sign-up.retest.ts:${line}`, '--keep'])
  assert.equal(ran.code, verdict === 'Failed' ? 1 : 2, `the test is red. stderr:\n${ran.stderr}`)
  const [outcome = '', trace = ''] = ran.stdout.split('\n')
  assert.match(outcome, verdict === 'Failed' ? /^retest: 1 failed \(1\) in .+, exit 1$/ : /^retest: 1 error \(1\) in .+, exit 2, incomplete$/, ran.stdout)
  assert.ok(trace.startsWith(`${verdict} `), ran.stdout)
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
  for (const [value, what] of [[token, "the secret's value"], [tryPassword, "the password field's value"]] as const) {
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
    assert.equal([...printed, ...client.answers].some((text) => textHolds(text, tryPassword)), false, "nothing either door printed or returned holds the password field's value in any form")
    assert.deepEqual(filesHolding(folder, tryPassword, locked), [], "no file of the project holds the password field's value, the run folder and the holder's files included")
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
    const kept = await keptScreen(t, engine, 15, engine === 'firefox' ? 'Error' : 'Failed')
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
    for (const formatted of reformattedForms(marker)) {
      if (printed.some((text) => textHolds(text, formatted))) found.push(`printed: ${formatted}`)
      for (const held of filesHolding(folder, formatted, locked)) found.push(`file ${JSON.stringify(held)}: ${formatted}`)
    }
    assert.deepEqual(found, [], 'nothing the door printed and no file of the project holds the text the fill typed')
  })
}
