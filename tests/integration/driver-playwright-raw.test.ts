import type { WebEngine } from '../../src/browser/contract.ts'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { socketFolders } from '../../src/driver/playwright/raw.ts'
import { groupAlive } from '../../src/driver/playwright/runtime.ts'
import { rawAccessStamp, rawAccessUsed } from '../../src/protocol/raw-access.ts'
import { servePages } from './browser-harness.ts'
import { budgets, configSource, eventsOf, filesHolding, killedExit, readFinishedRun, runProject, startRun, testNamed, writeProject } from './cli-harness.ts'
import { drivenByPlaywright } from './engines.ts'
import { browserPath } from '../support/test-browser.ts'

// Lane D9: raw Playwright access through a real `retest run`, on Chromium, Firefox and WebKit, by probe A5's route. A test
// with { raw: true } takes Playwright's own page with page.raw(), in a browser launched for it alone, and evaluates a
// script there; its result says raw access was used. Retest still hears the page's dialogs: one the test answers itself
// is let through, one nobody answers fails the test as any dialog nothing waited for does. secret() in it is refused and
// the value reaches no file of the run, while a test without raw access in the same run types the secret in the shared
// browser. A test with two apps gets a browser for each, and a window and a file picker are a raw test's own to take. A
// strict run refuses a raw test before any browser starts, and a run killed outright leaves no raw browser behind.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? false : 'These cases are of the Playwright driver; set RETEST_DRIVER=playwright.'
const password = 'Raw-Canary 93f1-Qx7w'
const secrets = { RETEST_RAW_PASSWORD: password }

const shop = `<!doctype html><meta charset="utf-8"><title>Shop</title>
<h1>Shop</h1>
<label>Name <input id="name"></label>
<label>Password <input type="password" id="password" oninput="document.getElementById('typed').textContent = this.value === '' ? '' : 'typed'"></label>
<p id="typed" data-testid="typed"></p>
<button id="ask" onclick="document.getElementById('answer').textContent = confirm('Pay now?') ? 'yes' : 'no'">Ask</button>
<button id="alert" onclick="alert('Card declined'); document.getElementById('answer').textContent = 'alerted'">Alert</button>
<p id="answer" data-testid="answer"></p>
<button id="open" onclick="window.open('/other')">Open</button>
<input type="file" id="pick" onchange="document.getElementById('picked').textContent = this.files[0] ? this.files[0].name : ''">
<p id="picked" data-testid="picked"></p>`
const other = '<!doctype html><meta charset="utf-8"><title>Other</title><h1>Other</h1>'

function target(engine: WebEngine, url: string): string {
  return engine === 'chromium' ? `chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(url)} })` : `{ browser: '${engine}', baseUrl: ${JSON.stringify(url)} }`
}

async function project(t: TestContext, engine: WebEngine, tests: string, apps: readonly string[] = ['web']): Promise<{ root: string; url: string }> {
  const site = await servePages(t, { '/': shop, '/other': other })
  const declared = apps.map((app) => `${app}: ${target(engine, site.url)}`).join(', ')
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { ${declared} }, secrets: { password: env('RETEST_RAW_PASSWORD') } }`),
    'tests/raw.retest.ts': tests,
  })
  return { root, url: site.url }
}

// What a raw run is given: the secret, and on macOS an XDG_RUNTIME_DIR of the test's own, 700 and short, since the
// temporary folder this harness gives a run there is too long for a socket's path, and a person on a Mac with such a
// folder is told to set it too. Linux runs on Playwright's folder in the temporary folder, so both of its routes run.
function runEnvironment(t: TestContext): Record<string, string> {
  if (process.platform !== 'darwin') return secrets
  const folder = mkdtempSync('/tmp/rt-')
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  return { ...secrets, XDG_RUNTIME_DIR: folder }
}

// How many sockets a folder holds, none while it is not there yet.
function socketsIn(folder: string): number {
  try {
    return readdirSync(folder).filter((name) => name.endsWith('.sock')).length
  } catch {
    return 0
  }
}

// Every line of the browsers' logs, so a case can read what Retest noted of a shared browser.
function logLines(output: string): string[] {
  const folder = join(output, 'logs')
  return readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((path) => statSync(join(folder, path)).isFile())
    .flatMap((path) => readFileSync(join(folder, path), 'utf8').split('\n'))
}

const tests = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('reads the page through raw access', { raw: true }, async ({ page }) => {
  await page.goto('/')
  const playwrightPage = await page.raw()
  expect(new URL(playwrightPage.url()).pathname).toBe('/')
  const heading = await playwrightPage.evaluate(() => document.querySelector('h1')?.textContent)
  expect(heading).toBe('Shop')
  await expect(page.getByRole('heading', { name: 'Shop' })).toBeVisible()
})

test('answers a confirm itself', { raw: true }, async ({ page }) => {
  await page.goto('/')
  const playwrightPage = await page.raw()
  playwrightPage.once('dialog', (dialog) => void dialog.accept())
  await playwrightPage.click('#ask')
  await expect(page.getByTestId('answer')).toHaveText('yes')
})

test('leaves an alert to nobody', { raw: true }, async ({ page }) => {
  await page.goto('/')
  const playwrightPage = await page.raw()
  await playwrightPage.click('#alert')
  await expect(page.getByTestId('answer')).toHaveText('alerted')
})

test('opens a context of its own', { raw: true }, async ({ page }) => {
  await page.goto('/')
  const playwrightPage = await page.raw()
  const browser = playwrightPage.context().browser()
  if (browser === null) throw new Error('no browser')
  const context = await browser.newContext()
  const other = await context.newPage()
  await other.goto(playwrightPage.url())
  await other.evaluate(() => alert('From a context of its own'))
  await context.close()
  await expect(page.getByRole('heading', { name: 'Shop' })).toBeVisible()
})

test('types through raw access', { raw: true }, async ({ page }) => {
  await page.goto('/')
  const playwrightPage = await page.raw()
  await playwrightPage.locator('#name').pressSequentially('Ada')
  await expect(page.getByLabel('Name')).toHaveValue('Ada')
})

test('never calls page.raw()', { raw: true }, async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Name').fill('Ada')
  await expect(page.getByLabel('Name')).toHaveValue('Ada')
})

test('types a secret with raw access', { raw: true }, async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Password').fill(secret('password'))
})

test('types the secret without raw access', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Password').fill(secret('password'))
  await expect(page.getByTestId('typed')).toHaveText('typed')
})
`

for (const engine of engines) {
  test(`${engine}: a raw test evaluates a script on its own browser and passes stamped, its dialogs reach Retest, and its secret is refused while a plain test types one`, { skip, timeout: 180_000 }, async (t) => {
    const { root } = await project(t, engine, tests)
    const run = await runProject(t, root, { env: runEnvironment(t) })
    for (const line of logLines(run.output).filter((each) => each.includes('[retest]'))) t.diagnostic(line)

    const read = testNamed(run, 'reads the page through raw access')
    assert.equal(read.status, 'passed', read.failure?.message)
    assert.deepEqual(read.rawAccess, rawAccessStamp(), 'the result says raw access was used, and what it lost')
    assert.equal(read.failure, undefined, 'a raw test that checked the page passes clean of warnings')
    const finished = eventsOf(run.events, 'test.finished').find((event) => event.testId === read.testId)
    assert.deepEqual(finished?.rawAccess, rawAccessStamp(), 'test.finished says it too')

    const confirmed = testNamed(run, 'answers a confirm itself')
    for (const event of run.events.filter((each) => 'testId' in each && each.testId === confirmed.testId)) t.diagnostic(JSON.stringify(event).slice(0, 300))
    assert.equal(confirmed.status, 'passed', confirmed.failure?.message)
    assert.ok(rawAccessUsed(confirmed))
    assert.ok(logLines(run.output).some((line) => line.includes('The page showed a confirm dialog while the test held the page through raw Playwright access')), 'Retest heard the confirm the test answered')

    const alerted = testNamed(run, 'leaves an alert to nobody')
    assert.equal(alerted.status, 'failed', 'an alert nobody answered fails the test')
    assert.ok(rawAccessUsed(alerted), 'a failed raw test keeps its stamp')
    assert.match(alerted.failure?.message ?? '', /alert dialog that says "Card declined"/)
    const dialogs = eventsOf(run.events, 'dialog').filter((event) => event.testId === alerted.testId)
    assert.deepEqual(dialogs.map((event) => [event.dialog, event.by, event.answer]), [['alert', 'retest', 'dismissed']], "the alert is in Retest's record")

    const own = testNamed(run, 'opens a context of its own')
    assert.equal(own.status, 'passed', own.failure?.message)
    assert.ok(logLines(run.output).some((line) => line.includes('The test opened a browser context of its own')), "Retest's own connection heard the context the test opened")
    assert.ok(logLines(run.output).some((line) => line.includes("A page in the test's own context showed an alert dialog nobody answered; Retest dismissed it.")), 'an alert nobody answered there never held its page')

    // Finding 8 of the review of phases C and D: the guard lets the test's own typing through only once it holds the page.
    const typed = testNamed(run, 'types through raw access')
    assert.equal(typed.status, 'passed', typed.failure?.message)
    assert.ok(rawAccessUsed(typed))
    const kept = testNamed(run, 'never calls page.raw()')
    assert.equal(kept.status, 'passed', kept.failure?.message)
    assert.equal(rawAccessUsed(kept), false, 'a raw test that never took the page loses nothing, and its result says nothing of raw access')

    const refused = testNamed(run, 'types a secret with raw access')
    assert.equal(refused.status, 'failed')
    assert.equal(refused.failure?.details?.['rule'], 'R1')
    assert.match(refused.failure?.message ?? '', /^Refused: R1 secret-stays-out\nsecret\("password"\) is refused: this test has raw Playwright access/)

    const plain = testNamed(run, 'types the secret without raw access')
    assert.equal(plain.status, 'passed', plain.failure?.message)
    assert.equal(rawAccessUsed(plain), false)

    // Seven raw tests, seven browsers of their own; the plain test's is the eighth, shared. Each launch is told once; their
    // process ids are not counted, since Windows hands an ended process's id to the next one soon.
    const started = eventsOf(run.events, 'browser.started')
    assert.equal(started.length, 8, `eight browsers started: ${started.map((event) => event.pid).join(', ')}`)
    assert.equal(logLines(run.output).filter((line) => line.includes("Retest shared the browser with the test's process for raw Playwright access.")).length, 5, 'five browsers were shared, the ones whose tests called page.raw()')
    // Condition 4: the file bind writes, which names the endpoint and holds the launch options, was found and removed.
    assert.equal(logLines(run.output).some((line) => line.includes('Retest found no file of the shared browser to remove')), false)
    assert.deepEqual(logLines(run.output).filter((line) => line.includes("did not answer Retest's guard")), [], 'every document of a shared page let the test type')
    assert.deepEqual(filesHolding(run.output, password), [], 'no file of the run holds the secret')
    assert.equal(run.stdout.includes(password) || run.stderr.includes(password), false)
  })

  test(`${engine}: a strict run refuses a raw test by name before any browser starts`, { skip, timeout: 120_000 }, async (t) => {
    const { root } = await project(t, engine, `import { test } from '@rehearsal-labs/retest'

test('reads the page through raw access', { raw: true }, async ({ page }) => {
  await page.goto('/')
  await page.raw()
})
`)
    const run = await runProject(t, root, { env: runEnvironment(t), args: ['--strict'] })
    const refused = testNamed(run, 'reads the page through raw access')
    assert.equal(refused.status, 'not_run')
    assert.match(refused.failure?.message ?? '', /^Not run: this test asks for raw Playwright access, and this run is strict, so it refuses the test before it starts\./)
    assert.deepEqual(eventsOf(run.events, 'browser.started'), [], 'no browser started')
    assert.notEqual(run.exit.code, 0)
  })

  test(`${engine}: a run killed outright while a raw test holds its page leaves no raw browser behind`, { skip, timeout: 120_000 }, async (t) => {
    const { root } = await project(t, engine, `import { test } from '@rehearsal-labs/retest'

test('holds the page', { raw: true }, async ({ page }) => {
  await page.goto('/')
  const playwrightPage = await page.raw()
  await playwrightPage.evaluate(() => document.title)
  await new Promise((resolve) => setTimeout(resolve, 30000)) // a test that waits, to be killed
})
`)
    const environment = runEnvironment(t)
    const started = await startRun(t, { cwd: root, browser: false, files: ['tests/raw.retest.ts'], timeouts: budgets({ test: 60_000 }), env: environment })
    const browser = await started.retest.waitForEvent('browser.started')
    await started.retest.waitForEvent('action.completed', (event) => event.command === 'goto')
    // Condition 3: on Linux and macOS the socket lies in Playwright's folder for it, which only this user can open, and no
    // other user can change a folder above it (finding 14 of the review of phases C and D: Retest set nothing in its own
    // environment for it). The test's process asks for the page once its goto is done, and the share makes the socket
    // after that, so the case waits for the socket rather than a fixed time; Windows' pipe has no folder to wait on.
    const [folder] = socketFolders({ ...process.env, ...environment }, process.platform, started.retest.tmp)
    if (folder === undefined) await delay(1500) // the test's process joins its browser once its goto is done, and holds the page a moment later
    const waited = performance.now()
    while (folder !== undefined && socketsIn(folder) === 0 && performance.now() - waited < 15_000) await delay(100) // the share makes the socket on its own time
    if (folder !== undefined) {
      assert.equal(socketsIn(folder), 1, `one socket in ${folder} within 15 s of the goto`)
      assert.equal(statSync(folder).mode & 0o777, 0o700)
    }
    assert.ok(groupAlive(browser.pid), 'the raw browser runs while its test holds the page')
    // Condition 2: no secret in the browser's launch environment, which every program of this user can read on Linux.
    if (process.platform === 'linux') assert.equal(readFileSync(`/proc/${browser.pid}/environ`).includes(password), false, "the raw browser's environment holds no secret")
    started.retest.killOutright()
    const killed = await readFinishedRun(started)
    assert.deepEqual(killed.exit, killedExit)
    const asked = performance.now()
    while (groupAlive(browser.pid) && performance.now() - asked < 15_000) await delay(100) // a process ends on its own time
    assert.equal(groupAlive(browser.pid), false, `${engine}: the raw browser ${browser.pid} was still there 15 s after the run was killed`)
    // A run killed outright leaves its socket in Playwright's folder, which this harness's temporary folder removes; in
    // the system's temporary folder it is an empty socket file of this user's, in a folder only this user can open.
  })

  test(`${engine}: a raw test with two apps gets a browser for each, and takes a window and a file picker itself`, { skip, timeout: 180_000 }, async (t) => {
    const { root } = await project(t, engine, `import { expect, test } from '@rehearsal-labs/retest'

test('two apps, each in a browser of its own', { apps: ['owner', 'member'], raw: true }, async ({ owner, member }) => {
  await owner.goto('/')
  await member.goto('/other')
  const ownerPage = await owner.raw()
  const memberPage = await member.raw()
  expect(await ownerPage.evaluate(() => location.pathname)).toBe('/')
  expect(await memberPage.evaluate(() => location.pathname)).toBe('/other')
  expect(ownerPage.context().pages().length).toBe(1)
  await expect(owner.getByRole('heading', { name: 'Shop' })).toBeVisible()
  await expect(member.getByRole('heading', { name: 'Other' })).toBeVisible()
})

test('takes a window and a file picker itself', { apps: ['owner'], raw: true }, async ({ owner }) => {
  await owner.goto('/')
  const playwrightPage = await owner.raw()
  const [popup] = await Promise.all([playwrightPage.waitForEvent('popup'), playwrightPage.click('#open')])
  await popup.waitForLoadState()
  expect(new URL(popup.url()).pathname).toBe('/other')
  const [chooser] = await Promise.all([playwrightPage.waitForEvent('filechooser'), playwrightPage.click('#pick')])
  await chooser.setFiles({ name: 'report.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') })
  await expect(owner.getByTestId('picked')).toHaveText('report.txt')
  expect(popup.isClosed()).toBe(false)
})

test('asks for the raw page of a window', { apps: ['owner'], raw: true }, async ({ owner }) => {
  await owner.goto('/')
  const window = await owner.popup(() => owner.getByRole('button', { name: 'Open' }).click())
  await expect(window.getByRole('heading', { name: 'Other' })).toBeVisible()
  await window.raw()
})
`, ['owner', 'member'])
    const run = await runProject(t, root, { env: runEnvironment(t) })
    for (const line of logLines(run.output).filter((each) => each.includes('[retest]'))) t.diagnostic(line)
    const both = testNamed(run, 'two apps, each in a browser of its own')
    assert.equal(both.status, 'passed', both.failure?.message)
    assert.deepEqual(both.rawAccess, rawAccessStamp())
    const own = testNamed(run, 'takes a window and a file picker itself')
    assert.equal(own.status, 'passed', own.failure?.message)
    // Finding 13 of the review of phases C and D: raw() on a window is refused by name, not taken for a broken process
    // (test_error, "The process for this file asked for the raw page of …").
    const window = testNamed(run, 'asks for the raw page of a window')
    assert.equal(window.status, 'failed')
    assert.equal(window.failure?.class, 'usage')
    assert.match(window.failure?.message ?? '', /^raw\(\) is refused on a window the page opened\. Retest hands out Playwright's page for an app's own page only\./)
    assert.equal(rawAccessUsed(window), false, 'nothing was shared')
    // Two browsers for the test with two apps, and one for each of the others: each launch is told once.
    assert.equal(eventsOf(run.events, 'browser.started').length, 4)
    assert.equal(logLines(run.output).filter((line) => line.includes("Retest shared the browser with the test's process for raw Playwright access.")).length, 3)
    assert.ok(logLines(run.output).some((line) => line.includes("with no input of Retest's behind it; the test has raw Playwright access, so Retest kept it")), 'Retest kept the window the test opened')
    assert.ok(logLines(run.output).some((line) => line.includes("The page opened a file picker nothing of Retest's waited for; the test has raw Playwright access, so Retest left it to the test.")), 'Retest left the picker to the test')
    assert.deepEqual(logLines(run.output).filter((line) => line.includes("did not answer Retest's guard")), [], 'every document of a shared page let the test type')
  })
}

// With the switch unset, Retest's own drivers run the browsers, and none of them declares raw access: such a test does
// not run, and says so with the one error, before any browser starts for it.
test("Retest's own Chromium driver refuses a raw test with the one error, before a browser starts for it", { skip: drivenByPlaywright() ? "This case is of Retest's own drivers; leave RETEST_DRIVER unset." : false, timeout: 120_000 }, async (t) => {
  const { root } = await project(t, 'chromium', `import { test } from '@rehearsal-labs/retest'

test('reads the page through raw access', { raw: true }, async ({ page }) => {
  await page.goto('/')
  await page.raw()
})
`)
  const run = await runProject(t, root, { env: runEnvironment(t) })
  const refused = testNamed(run, 'reads the page through raw access')
  assert.equal(refused.status, 'not_run')
  assert.equal(refused.failure?.message, "Not supported: raw\nRetest's own Chromium driver cannot hand a test its own driver object.\nSet RETEST_DRIVER=playwright, or take { raw: true } out of the test.")
  assert.deepEqual(eventsOf(run.events, 'browser.started'), [], 'no browser started')
})
