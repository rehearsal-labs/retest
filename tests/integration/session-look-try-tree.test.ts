import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/driver/contract.ts'
import type { TreeNode } from '../../src/driver/playwright/tree.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { LookAnswer } from '../../src/session/wire.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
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
<p>Items: <span data-testid="count">2</span></p>
<p data-testid="who">Signed in as <b data-testid="user">${treeEmail}</b></p>
<p hidden>Hidden note</p>
<p>${'A long note. '.repeat(20)}</p>
<table><tr><th>Lamp</th><th>Price</th></tr><tr data-testid="row-1"><td>Desk</td><td data-testid="price">$47</td></tr></table>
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

// The text a look lists, page by page as the review of 0.7.0 found it (A to H): a value holding a quote, a value split
// across two elements with test ids, the closed parts of a row, text around a link or a strong word, and text no person
// can see. Each value is made up, at least ten characters, so a part of it would be found too.
const quoteSecret = 'qu"ote-7Rk2vX9m'
const splitSecret = ['split-W3n', 'q8Lz-5Tc'] as const
const rowSecret = 'row-pw-Hn4c8Qz2'
const optionSecret = 'option-Vb7e2Kx9'
const frameSecret = 'frame-Tq5w3Mz8'
const hiddenSecret = 'hidden-Pz6r4Ny1'
const casesPage = `<!doctype html><title>Cases · Tree test</title>
<h1>Cart</h1>
<p>Items: <span data-testid="count">2</span></p>
<p>Total: <span data-testid="total">$12</span></p>
<p>Read the <a href="/terms">terms</a> before paying.</p>
<p>Cart total <strong>$46.00</strong></p>
<p data-testid="quoted">Your code is <b data-testid="code">${quoteSecret}</b> today</p>
<p>Key: <span data-testid="key-a">${splitSecret[0]}</span><span data-testid="key-b">${splitSecret[1]}</span></p>
<table><tr><td>Pass</td><td><input type="password" value="${rowSecret}"></td><td><select><option>${optionSecret}</option><option selected>Small</option></select></td><td><iframe srcdoc="<p>${frameSecret}</p>"></iframe></td></tr>
<tr aria-label="Order 1"><td>Desk lamp</td><td>$32</td></tr><tr data-testid="order-2"><td>Floor lamp</td><td data-testid="price-2">$47</td></tr></table>
<div role="row">Prefix <span role="cell">A</span></div>
<p style="width: 0; height: 0; overflow: hidden">Zero ${hiddenSecret}</p>
<p style="opacity: 0">Clear ${hiddenSecret}</p>
<p style="position: absolute; left: -9999px">Away ${hiddenSecret}</p>
<p>Saved</p><button>Saved</button><p data-testid="status">Saved</p>`

// The second review's pages: a row with no reference and a row with a password field in a shadow root (2), a list's
// option and what has a line of its own inside a line (3), a region whose name holds a secret (5), a slot's content (8b),
// text after many hidden lines (7), and text in a region past the element limit (9).
const reviewCanaries = { pointerless: 'canary-pe-8841x', shadow: 'canary-shpw-8841', option: 'canary-lb-8841x', region: 'canary-rg-8841x' } as const
const reviewPage = `<!doctype html><title>Review · Tree test</title>
<h1>Review</h1>
<table><tr style="pointer-events: none"><td>PERow</td><td><input type="password" aria-label="PE key" value="${reviewCanaries.pointerless}"></td></tr>
<tr><td>ShadowPWRow</td><td><pw-box></pw-box></td></tr></table>
<table><tr><td>Pick <div role="listbox" aria-label="Choice"><div role="option" aria-selected="true">Chosen</div><div role="option" data-testid="unselected-opt">${reviewCanaries.option}</div></div></td></tr></table>
<p>State <output data-testid="out">ready</output></p>
<p>Do <span role="button" data-testid="rbtn">Act</span> now</p>
<section aria-label="Sec ${reviewCanaries.region}"><p>Inside text</p><button>Go</button></section>
<x-slot><span data-testid="slotted">Inner</span></x-slot>
<script>
customElements.define('pw-box', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<input type="password" aria-label="Shadow key" value="${reviewCanaries.shadow}">' } })
customElements.define('x-slot', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<p>Before <slot></slot> After</p>' } })
</script>`
const ghostsPage = `<!doctype html><title>Ghosts</title><h1>Ghosts</h1>${'<p style="opacity: 0">Ghost</p>'.repeat(45)}<p>Seen after the ghosts</p>`
const latePage = `<!doctype html><title>Late</title><button>First</button><button>Second</button><section aria-label="Late part"><p>Late text</p></section><p>Last text</p>`

const manyPage = `<!doctype html><title>Orders</title><h1>Orders</h1>${Array.from({ length: 75 }, (_, index) => `<a href="/orders/${index + 1}">Order ${index + 1}</a>`).join(' ')}${Array.from({ length: 50 }, (_, index) => `<p>Note <b data-testid="note-${index + 1}">${index + 1}</b></p>`).join('')}`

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

// The first test types the secret, then fails at its check, so the run keeps the screen. The second fills the
// refusing field, so its run fails on the fill and keeps that screen.
const signUp = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('signs up', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('code').fill(secret('code'))
  await expect(page.getByTestId('said')).toHaveText('Signed up', { timeout: 1000 }) // fails on purpose, well within the test's time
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
  return [`${'  '.repeat(node.depth)}${node.role}`, node.name === '' ? '' : ` "${node.name}"`, node.states.length === 0 ? '' : ` [${node.states.join(', ')}]`, node.value === undefined ? '' : `: ${node.value}`].join('')
}

// --- Session look & try (session-look-try) ---

for (const engine of engines) {
  const on = engine === 'chromium' ? '' : `, on ${engineLabels[engine]}`
  test(`an opened session: try opens the page and types a secret by name, look redacts the secret${on}`, { timeout: 600_000 }, (t) => runLookTrySession(t, engine))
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
  assert.match(look.stdout, /\n {13}textbox "Email": \{\{email\}\}\n/, 'the field Retest typed the secret into shows its name, never its value')
  assert.match(look.stdout, new RegExp(`\\n {13}textbox "Password": ${canaryPassword}\\n`), 'a password field shows its plain value')
  assert.match(look.stdout, /\n {11}form "Sign in"\n/)
  for (const [what, text] of [['the fill', typed.stdout], ['the look', look.stdout]] as const) {
    assert.equal(text.includes(lookEmail), false, `${what} holds nothing of ${lookEmail}`)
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

// --- Accessibility tree across engines (session-tree, 1 shared browser per engine) ---

for (const engine of engines) {
  test(`the page's tree on the Playwright driver, ${engine}`, async (t) => {
    const site = await servePages(t, { '/form': treeForm, '/many': manyPage, '/cases': casesPage, '/review': reviewPage, '/ghosts': ghostsPage, '/late': latePage })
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

    await t.test('lists what a person can act on, what announces itself and the text none of them shows, and reads no frame', async (sub) => {
      const page = await newPage(sub)
      assertOk(await goto(page, '/form'))
      const read = await page.readTree({ limit: 60, texts: 40 }, 10_000)
      assert.ok(read.ok, read.ok ? '' : read.failure.message)
      const lines = read.tree.nodes.map(treeLine)
      sub.diagnostic(lines.join('\n'))
      const expectedLines = [
        'navigation "Main"',
        '  link "Home"',
        'heading "Sign in" [level=1]',
        'alert: Wrong password',
        'text "Items: 2"',
        '  text "2" [testId=count]',
        `text "Signed in as ${treeEmail}" [testId=who]`,
        `  text "${treeEmail}" [testId=user]`,
        'row "Lamp Price"',
        'row "Desk $47" [testId=row-1]',
        '  text "$47" [testId=price]',
        'form "Sign in"',
        `  textbox "Email": ${treeEmail}`,
        `  textbox "Password": ${canaryPassword}`,
        '  checkbox "Remember me" [checked]',
        '  button "Sign in"',
        'region "Cookies"',
        '  button "Only necessary cookies"',
      ]
      for (const expected of expectedLines) {
        assert.ok(lines.includes(expected), `the tree holds ${JSON.stringify(expected)}:\n${lines.join('\n')}`)
      }
      assert.deepEqual(lines.filter((each) => /^ *text "(Email|Password|Remember me|Hidden note)"/.test(each)), [], 'a label is not listed again, and hidden text not at all')
      assert.ok(lines.some((each) => each.startsWith('iframe')), 'a frame is listed')
      assert.equal(lines.some((each) => each.includes('Frame secret') || each.includes('Help"')), false, "a frame's content is not read")
      assert.equal(JSON.stringify(read).includes(framePassword), false, `no line holds ${framePassword}`)
      assert.equal(read.tree.left, 0)
    })

    await t.test("lists each text whole, as a locator finds it, with what is inside under it, and redacts it before a cut or a test id's line", async (sub) => {
      const page = await newPage(sub)
      const redactor = new Redactor()
      redactor.learn('quoted', quoteSecret)
      redactor.learn('split', splitSecret.join(''))
      redactor.learn('rowPassword', rowSecret)
      const watch = await ScreenWatch.start(page, (each) => redactor.redact(each), 10_000)
      sub.after(() => watch.stop())
      assertOk(await goto(page, '/cases'))
      const raw = await page.readTree({ limit: 60, texts: 40 }, 10_000)
      assert.ok(raw.ok, raw.ok ? '' : raw.failure.message)
      const answer = await lookAt({ id: 's1', app: 'web', page, redactor, readWithinMs: 10_000, watch, looked: false }, {}, undefined)
      assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
      const look = parse(lookAnswerSchema, answer.answer)
      assert.ok(look.ok && look.value.tree.state === 'read')
      const lines = look.value.tree.lines.map(treeLine)
      const text = answerText({ call: 'look', args: {} }, answer, Date.now()).text
      sub.diagnostic(text)
      const expectedLines = [
        'text "Items: 2"',
        '  text "2" [testId=count]',
        'text "Total: $12"',
        '  text "$12" [testId=total]',
        'text "Read the terms before paying."',
        '  link "terms"',
        'text "Cart total $46.00"',
        'text "Your code is {{quoted}} today" [testId=quoted]',
        '  text [testId=code]',
        'text "Key: {{split}}"',
        '  text [testId=key-a]',
        '  text [testId=key-b]',
        // A row with a password field gives no field's text, as the snapshot does not say which field it is.
        'row "Pass"',
        'row "Order 1"',
        'row "Floor lamp $47" [testId=order-2]',
        '  text "$47" [testId=price-2]',
        'row "Prefix A"',
        'text "Saved" [testId=status]',
      ]
      for (const expected of expectedLines) assert.ok(lines.includes(expected), `the look holds ${JSON.stringify(expected)}:\n${lines.join('\n')}`)
      assert.equal(lines.filter((each) => each === 'text "Saved"').length, 0, 'a text a button printed shows is not listed again, unless a test id is on it')
      for (const value of [quoteSecret, splitSecret.join(''), rowSecret, optionSecret, frameSecret, hiddenSecret]) {
        assert.equal(textHolds(text, value) || textHolds(JSON.stringify(look.value), value), false, `the look holds nothing of ${value}`)
      }
      for (const part of splitSecret) assert.equal(JSON.stringify(look.value).includes(part), false, `no line holds the part ${part}`)
      const rawLines = raw.tree.nodes.map(treeLine)
      for (const value of [optionSecret, frameSecret, hiddenSecret]) assert.equal(rawLines.some((each) => each.includes(value)), false, `no line read holds ${value}`)
      assert.equal(rawLines.some((each) => each.startsWith('row') && each.includes(rowSecret)), false, "a row's line holds nothing of its password field")
      // Each line's locator finds the one element the line is: by its text, by its test id, and a row by its name.
      const found = async (locator: LocatorRecipe): Promise<number> => {
        const result = await page.execute({ kind: 'observe', locator }, 5000)
        return result.ok && result.kind === 'observe' ? result.observation.count : -1
      }
      const texts = ['Items: 2', 'Total: $12', 'Read the terms before paying.', 'Cart total $46.00']
      const testIds = ['count', 'total', 'order-2', 'price-2']
      const rows = ['Order 1', 'Floor lamp $47', 'Prefix A']
      const counts = await Promise.all([...texts.map((each) => found({ by: 'text', text: each })), ...testIds.map((each) => found({ by: 'testId', value: each })), ...rows.map((each) => found({ by: 'role', role: 'row', name: each }))])
      assert.deepEqual(counts, [...texts, ...testIds, ...rows].map(() => 1), `each locator finds one element: ${JSON.stringify(counts)}`)
    })

    await t.test("fails closed where the page gives no read, lists nothing a list or a status already shows, and keeps a region's lines", async (sub) => {
      const page = await newPage(sub)
      const redactor = new Redactor()
      redactor.learn('region', reviewCanaries.region)
      const watch = await ScreenWatch.start(page, (each) => redactor.redact(each), 10_000)
      sub.after(() => watch.stop())
      assertOk(await goto(page, '/review'))
      const answer = await lookAt({ id: 's1', app: 'web', page, redactor, readWithinMs: 10_000, watch, looked: false }, {}, undefined)
      assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
      const look = parse(lookAnswerSchema, answer.answer)
      assert.ok(look.ok && look.value.tree.state === 'read')
      const lines = look.value.tree.lines.map(treeLine)
      sub.diagnostic(lines.join('\n'))
      for (const expected of ['row "PERow"', 'row "ShadowPWRow"', 'row "Pick Chosen"', 'text "State ready"', 'region "Sec {{region}}"', '  text "Inside text"', '  button "Go"', 'text "Before After"', '  text "Inner" [testId=slotted]']) {
        assert.ok(lines.includes(expected), `the look holds ${JSON.stringify(expected)}:\n${lines.join('\n')}`)
      }
      // A password field's own line shows its value, as every field's does; no text or row line holds it.
      const texts = lines.filter((each) => /^ *(text|row)\b/.test(each))
      for (const value of Object.values(reviewCanaries)) assert.equal(texts.some((each) => textHolds(each, value)), false, `no text or row line holds ${value}`)
      for (const value of [reviewCanaries.option, reviewCanaries.region]) assert.equal(textHolds(JSON.stringify(look.value), value), false, `no line holds ${value}`)
      assert.equal(lines.some((each) => each.includes('[testId=out]') || each.includes('[testId=rbtn]')), false, 'an output and a button made of a span have lines of their own, and no test id line under the text')
      assertOk(await goto(page, '/ghosts'))
      const ghosts = await page.readTree({ limit: 60, texts: 40 }, 10_000)
      assert.ok(ghosts.ok, ghosts.ok ? '' : ghosts.failure.message)
      assert.deepEqual(ghosts.tree.nodes.map(treeLine), ['heading "Ghosts" [level=1]', 'text "Seen after the ghosts"'], 'hidden lines take none of the limit')
      assertOk(await goto(page, '/late'))
      const late = await page.readTree({ limit: 2, texts: 40 }, 10_000)
      assert.ok(late.ok, late.ok ? '' : late.failure.message)
      assert.deepEqual([late.tree.nodes.map(treeLine), late.tree.left], [['button "First"', 'button "Second"', 'text "Late text"', 'text "Last text"'], 1], 'the text of a region past the limit moves up with it')
    })

    await t.test('is cut at its limit with a count of the rest, and narrowed to one part, which must match one element', async (sub) => {
      const page = await newPage(sub)
      assertOk(await goto(page, '/many'))
      const cut = await page.readTree({ limit: 60, texts: 40 }, 10_000)
      assert.ok(cut.ok, cut.ok ? '' : cut.failure.message)
      // 50 notes, a test id under each: 20 kept with theirs, the other 30 counted without theirs.
      assert.deepEqual([cut.tree.nodes.length, cut.tree.left], [100, 46], 'a heading and 75 links: 60 kept, 16 counted; the notes: 40 lines kept, 30 counted')
      assert.deepEqual(cut.tree.nodes.slice(-2).map(treeLine), ['text "Note 20"', '  text "20" [testId=note-20]'])
      assertOk(await goto(page, '/form'))
      const part = await page.readTree({ within: { by: 'role', role: 'region', name: 'Cookies' }, limit: 60, texts: 40 }, 10_000)
      assert.ok(part.ok, part.ok ? '' : part.failure.message)
      assert.deepEqual(part.tree.nodes.map(treeLine), ['region "Cookies"', '  button "Only necessary cookies"', '  button "Accept all cookies"'])
      const none = await page.readTree({ within: { by: 'role', role: 'dialog' }, limit: 60, texts: 40 }, 10_000)
      assert.deepEqual(none.ok ? undefined : none.failure.class, 'not_found')
      const several = await page.readTree({ within: { by: 'role', role: 'button' }, limit: 60, texts: 40 }, 10_000)
      assert.deepEqual(several.ok ? undefined : several.failure.class, 'ambiguous')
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

    await t.test('the look a door prints of the page: the tree and the text, a secret replaced by its name, and why there are no records yet', async (sub) => {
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
      assert.match(text, /\n {11}text "Signed in as \{\{email\}\}" \[testId=who\]\n {13}text \[testId=user\]\n/, 'a line inside a line the redactor changed keeps only its test id')
      const long = look.value.tree.state === 'read' ? look.value.tree.lines.find((each) => each.name.startsWith('A long note.')) : undefined
      assert.deepEqual([[...(long?.name ?? '')].length, long?.name.endsWith('…')], [120, true], 'a text is cut at 120 characters, with a mark')
      assert.match(text, new RegExp(`\\n {13}textbox "Password": ${canaryPassword}\\n`))
      for (const value of [framePassword, treeEmail]) assert.equal(text.includes(value) || JSON.stringify(look.value satisfies LookAnswer).includes(value), false, `the look holds nothing of ${value}`)
      for (const each of text.split('\n')) assert.ok([...each].length < 80, `shorter than 80 columns: ${each}`)
    })
  })
}

// --- Session try members & refused fills across engines (session-try-members) ---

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
  const site = await servePages(t, { '/': signUpPage, '/refusing': refusingPage })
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

// A failed value check on the field a secret was typed into, worded with the secret's name.
const secretCheck = "await expect(page.getByTestId('code')).toHaveValue('nothing like it', { timeout: 1000 })" // fails on purpose, well within the line's time

test("a try line on a kept screen uses dblclick, selectOption, setChecked, their checks and reads, and prints no secret's value", { timeout: 600_000 }, async (t) => {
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
  // A read (C-069) answers with what the page shows, redacted when it holds a secret.
  const read = await command('retest session try a read', ['session', 'try', "console.log('read:', await page.getByTestId('said').textContent())"])
  assert.equal(read.code, 0, `${read.stdout}${read.stderr}`)
  assert.match(read.stdout, /\n {2}read: Clicked twice\n/)
  const secretRead = await command('retest session try inputValue on code', ['session', 'try', "console.log('read:', await page.getByTestId('code').inputValue())"])
  assert.equal(secretRead.code, 0, `${secretRead.stdout}${secretRead.stderr}`)
  assert.match(secretRead.stdout, /\n {2}read: \{\{code\}\}\n/)
  const passwordRead = await command('retest session try inputValue on password', ['session', 'try', "console.log('read:', await page.getByTestId('password').inputValue())"])
  assert.equal(passwordRead.code, 0, `${passwordRead.stdout}${passwordRead.stderr}`)
  assert.match(passwordRead.stdout, new RegExp(`\\n {2}read: ${tryPassword}\\n`))
  assert.equal((await command('retest session look', ['session', 'look'])).code, 0)
  await close()
  assert.equal(printed.some((text) => textHolds(text, token)), false, "nothing any command printed holds the secret's value in any form")
})

// D206: a fill whose field takes none of its text fails, and no fill failure holds the text it typed. A door's try goes
// through the same driver, so the run's red fill and the same fill tried on its kept screen answer alike, and neither
// the door's output, its trace nor any file of the project holds the text typed.
const notTaken = 'the page received the text, but the field took none of it'
const notReached = "but the text never reached the element's document"

for (const engine of engines) {
  test(`a fill the field takes none of fails through the door as in a run, and nothing holds its text, on ${engine}`, { timeout: 900_000 }, async (t) => {
    // On Firefox the guard hears no text arrive, as the driver's own case expects there, so Retest cannot tell what
    // received the text: the run's verdict is ERROR, and the screen is kept as for a failure.
    const kept = await keptScreen(t, engine, 9, engine === 'firefox' ? 'Error' : 'Failed')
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
