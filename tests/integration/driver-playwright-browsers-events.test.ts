import type { TestContext } from 'node:test'
import type { NewPageOptions, OwnedPage, PageDownload, WebEngine, WebRuntime, WebSession } from '../../src/driver/contract.ts'
import type { OpenedPopup } from '../../src/driver/popups.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import type { FinishedRun } from './cli-harness.ts'
import type { TestEngine } from './engines.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { TASKS_CSV } from '../../fixtures/task-app/files-page.ts'
import { LaunchError } from '../../src/driver/contract.ts'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { blockedWindow } from '../../src/driver/playwright/page-events-windows.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { assertOk, browserPath, click, closeMs, failureOf, goto, observe, observeUntil, openApp, scratchFolder, servePages, setupMs, timed, within } from './browser-harness.ts'
import { serveBrowsersSite } from './browsers-site.ts'
import { configSource, eventsOf, filesHolding, runProject, runRetest, statesLeftIn, testNamed, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'

// Playwright driver browser channels, run-level browser/context options, context routes, event waits,
// in-memory file uploads, and R8 page-events (popups, pickers, downloads, dialogs, beforeunload).
// Page-event tests share one Chromium browser instance; CLI runner-logic tests run on Chromium,
// while `--browser <engine>` verifies all three engines.

// --- Browser channels (C-168) ---

async function launchChannel(t: TestContext, channel: string): Promise<WebRuntime> {
  const folder = await scratchFolder(t)
  const browser = await launchPlaywright({ engine: 'chromium', channel, headless: true, logFile: join(folder, 'browser.log') }, setupMs)
  t.after(() => browser.close(closeMs))
  return browser
}

async function openOnRuntime(t: TestContext, browser: WebRuntime, options: NewPageOptions): Promise<OwnedPage> {
  const page = await browser.newPage(options, setupMs)
  t.after(() => page.dispose(closeMs))
  return page
}

async function channelLaunchFailure(t: TestContext, channel: string): Promise<string> {
  try {
    await launchChannel(t, channel)
  } catch (error) {
    assert.ok(error instanceof LaunchError, String(error))
    return error.message
  }
  return assert.fail(`${channel} started`)
}

test("Chrome's stable channel starts through Playwright's channel, where Chrome installs, and records the program it ran (C-168)", async (t) => {
  const site = await serveBrowsersSite(t)
  const browser = await launchChannel(t, 'chrome')
  assert.match(browser.product, /Chrome/)
  assert.match(browser.executablePath, /chrome(\.exe)?$|Google Chrome$/)
  const page = await openOnRuntime(t, browser, { baseUrl: site.url })
  assertOk(await goto(page, '/probe'))
  assert.equal((await observe(page, 'viewport')).text, '1280x720')
})

test("Edge's stable channel starts where it is installed, and says how to install it where it is not (C-168)", async (t) => {
  if (process.platform === 'linux') {
    assert.equal(await channelLaunchFailure(t, 'msedge'), "Chromium did not start on the Playwright driver: Chromium distribution 'msedge' is not found at /opt/microsoft/msedge/msedge. Install it with npx retest install msedge.")
    return
  }
  if (process.platform === 'darwin' && !existsSync('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')) {
    assert.equal(await channelLaunchFailure(t, 'msedge'), "Chromium did not start on the Playwright driver: Chromium distribution 'msedge' is not found at /Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge. Install it with npx retest install msedge.")
    return
  }
  const browser = await launchChannel(t, 'msedge')
  assert.match(browser.product, /Edg/)
})

test("Chrome's canary channel, which Playwright's installer cannot install, says where to get it (C-168)", { skip: process.platform === 'linux' ? false : 'Only the Linux image is known to have no Chrome Canary' }, async (t) => {
  assert.equal(
    await channelLaunchFailure(t, 'chrome-canary'),
    "Chromium did not start on the Playwright driver: Chromium distribution 'chrome-canary' is not found at /opt/google/chrome-canary/chrome. Install it from Google's own download page; retest install installs the stable release of Chrome and Edge alone.",
  )
})

// --- Browser run options, HTTP credentials, devices, viewport, IndexedDB, --browser (lane D5) ---

const allEngines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const httpAccount = { username: 'ada', password: 'Basic-Pass 7Qx2-Lm9w' }

function browsersConfig(body: string): string {
  return `import { chrome, chromium, defineConfig, env, firefox, webkit } from '@rehearsal-labs/retest'\n\nexport default defineConfig(${body})\n`
}

test("chromium: a password from a secret signs in on the app's own origin, and no file of the run holds it (C-082, R1)", async (t) => {
  const site = await serveBrowsersSite(t, httpAccount)
  const root = await writeProject(t, {
    'retest.config.ts': browsersConfig(`{
  apps: { web: chrome({ baseUrl: ${JSON.stringify(site.url)}, locale: 'de-DE', httpCredentials: { username: 'ada', password: { secret: 'basic' } } }) },
  secrets: { basic: env('RETEST_BASIC_PASSWORD') },
}`),
    'tests/private.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('signs in with HTTP credentials', async ({ page }) => {
  await page.goto('/private')
  await expect(page.getByTestId('who')).toHaveText('Signed in as ada')
  await page.goto('/probe')
  await expect(page.getByTestId('language')).toHaveText('de-DE')
})
`,
  })
  const run = await runProject(t, root, { env: { RETEST_BASIC_PASSWORD: httpAccount.password } })
  const signedIn = testNamed(run, 'signs in with HTTP credentials')
  assert.equal(signedIn.status, 'passed', signedIn.failure?.message)
  assert.deepEqual(filesHolding(run.output, httpAccount.password), [], 'no file of the run folder holds the password')
  assert.equal(run.stdout.includes(httpAccount.password) || run.stderr.includes(httpAccount.password), false, 'the terminal never shows it')
})

test('credentials whose secret may not go to their origin fail the page by name, and the password is never read', async (t) => {
  const site = await serveBrowsersSite(t, httpAccount)
  const root = await writeProject(t, {
    'retest.config.ts': browsersConfig(`{
  apps: { web: chrome({ baseUrl: ${JSON.stringify(site.url)}, httpCredentials: { username: 'ada', password: { secret: 'basic' }, origin: 'https://elsewhere.example' } }) },
  secrets: { basic: env('RETEST_BASIC_PASSWORD') },
}`),
    'tests/private.retest.ts': `import { test } from '@rehearsal-labs/retest'\n\ntest('opens the private page', async ({ page }) => {\n  await page.goto('/private')\n})\n`,
  })
  const run = await runProject(t, root, { env: { RETEST_BASIC_PASSWORD: httpAccount.password } })
  const refused = testNamed(run, 'opens the private page')
  assert.notEqual(refused.status, 'passed')
  assert.match(refused.failure?.message ?? '', new RegExp(`^Refused: R1 secret-stays-out\\nRetest did not send the secret "basic" of httpCredentials\\.password to https://elsewhere\\.example: it may go to only ${site.url.replaceAll('.', '\\.')}\\.\\nAdd https://elsewhere\\.example to secretOrigins\\.basic if it belongs there\\.$`))
  assert.equal(refused.failure?.details?.['rule'], 'R1')
  assert.equal(site.requests('/private'), 0)
})

test("a device of Playwright's by name sets the page's screen (C-076)", async (t) => {
  const site = await serveBrowsersSite(t)
  const root = await writeProject(t, {
    'retest.config.ts': browsersConfig(`{ apps: { phone: chrome({ baseUrl: ${JSON.stringify(site.url)}, emulate: 'Pixel 7' }) } }`),
    'tests/screen.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('reads the screen of a Pixel 7', async ({ page }) => {
  await page.goto('/probe')
  await expect(page.getByTestId('viewport')).toHaveText('412x839')
  await expect(page.getByTestId('screen')).toHaveText('412x915')
})
`,
  })
  const run = await runProject(t, root)
  const pixel = testNamed(run, 'reads the screen of a Pixel 7')
  assert.equal(pixel.status, 'passed', pixel.failure?.message)
  const started = eventsOf(run.events, 'browser.started')[0]
  assert.equal(started?.target?.device, 'Pixel 7')
  assert.deepEqual(started?.target?.emulation?.viewport, { width: 412, height: 839 })
})

test('page.setViewportSize changes the open page and is recorded as a step (C-163)', async (t) => {
  const site = await serveBrowsersSite(t)
  const root = await writeProject(t, {
    'retest.config.ts': browsersConfig(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(site.url)} }) } }`),
    'tests/viewport.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('narrows the page', async ({ page }) => {
  await page.goto('/probe')
  await expect(page.getByTestId('viewport')).toHaveText('1280x720')
  await page.setViewportSize({ width: 390, height: 700 })
  await expect(page.getByTestId('viewport')).toHaveText('390x700')
})

test('asks for a pixel ratio on an open page', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 700, deviceScaleFactor: 3 } as never)
})
`,
  })
  const run = await runProject(t, root)
  const narrowed = testNamed(run, 'narrows the page')
  assert.equal(narrowed.status, 'passed', narrowed.failure?.message)
  const resized = eventsOf(run.events, 'action.completed').filter((event) => event.command === 'setViewportSize')
  assert.equal(resized.length, 1, 'the resize is a step of its own')
  const ratio = testNamed(run, 'asks for a pixel ratio on an open page')
  assert.equal(ratio.failure?.message, 'setViewportSize() changes the width and height alone, and deviceScaleFactor sets a pixel ratio, which a page takes as it opens. Set emulate on the target instead.')
})

test('a setup keeps IndexedDB in its state, the test that needs it starts with it, and no state is left (C-084)', async (t) => {
  const site = await serveBrowsersSite(t)
  const root = await writeProject(t, {
    'retest.config.ts': browsersConfig(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(site.url)} }) }, states: ['stored'] }`),
    'tests/stored.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test.setup('stored', async ({ page }) => {
  await page.goto('/store')
  await expect(page.getByTestId('stored')).toHaveText('stored')
})

test('starts with the token', { state: 'stored' }, async ({ page }) => {
  await page.goto('/stored')
  await expect(page.getByTestId('token')).toHaveText('token-of-ada since 2026-11-30')
})

test('starts without it', async ({ page }) => {
  await page.goto('/stored')
  await expect(page.getByTestId('token')).toHaveText('none')
})
`,
  })
  const run = await runProject(t, root)
  for (const name of ['starts with the token', 'starts without it']) {
    const result = testNamed(run, name)
    assert.equal(result.status, 'passed', `${name}: ${result.failure?.message ?? ''}`)
  }
  assert.deepEqual(statesLeftIn(run.output), [])
})

for (const engine of allEngines) {
  test(`--browser ${engine} runs the files in ${engine} with no config (C-128)`, async (t) => {
    const site = await serveBrowsersSite(t)
    const root = await writeProject(t, {
      'tests/home.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'\n\ntest('opens the home page', async ({ page }) => {\n  await page.goto('/')\n  await expect(page.getByTestId('home')).toHaveText('Home')\n})\n`,
    })
    const run = await runRetest(t, { files: ['tests/home.retest.ts'], cwd: root, browser: engine, baseUrl: site.url })
    const home = testNamed(run, 'opens the home page')
    assert.equal(home.status, 'passed', home.failure?.message)
    const started = eventsOf(run.events, 'browser.started')
    assert.equal(started[0]?.engine, engine)
    assert.equal(eventsOf(run.events, 'run.started')[0]?.options.browser, engine)
  })
}

// --- Context routes, unrouteAll, and URL patterns (C-041, C-042) ---

const contextRoutePassword = 'context-route-secret-4d91'

const contextRouteNames = {
  secret: 'a secret is not typed into a popup whose document a route of the context served',
  popups: "a route of the context answers a popup's first document, which a route of the page does not",
  order: "a page's own route answers before its context's, and unrouteAll takes the context's away",
  patterns: 'a URLPattern and a glob with braces answer the popups they name',
  unknown: 'unroute of a pattern no route of the context was added with fails',
} as const

const madeUpHelp = '<!doctype html><title>Made-up help</title><label>Password <input type="password" data-testid="password"></label><p data-testid="typed">Nothing typed</p><script>document.querySelector("input").addEventListener("input", (event) => { document.querySelector("[data-testid=typed]").textContent = event.target.value.length + " typed" })</script>'

const contextRouteTests = `import { expect, secret, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(contextRouteNames.secret)}, async ({ page }) => {
  await page.context().route('/popups/help', { contentType: 'text/html', body: ${JSON.stringify(madeUpHelp)} })
  await page.goto('/popups')
  const opened = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Open help' }).click()
  const help = await opened
  await expect(help.getByTestId('typed')).toHaveText('Nothing typed')
  await help.getByLabel('Password').fill(secret('password'))
})

test(${JSON.stringify(contextRouteNames.popups)}, async ({ page }) => {
  await page.route('/popups/help', { contentType: 'text/html', body: '<p data-testid="help-text">From the page</p>' })
  await page.context().route('**/popups/help', { contentType: 'text/html', body: '<p data-testid="help-text">From the context</p>' })
  await page.goto('/popups')
  const help = await page.popup(() => page.getByRole('button', { name: 'Open help' }).click())
  await expect(help.getByTestId('help-text')).toHaveText('From the context')
})

test(${JSON.stringify(contextRouteNames.order)}, async ({ page }) => {
  await page.context().route('/popups', { contentType: 'text/html', body: '<p data-testid="status">From the context</p>' })
  await page.route('/popups', { contentType: 'text/html', body: '<p data-testid="status">From the page</p>' })
  await page.goto('/popups')
  await expect(page.getByTestId('status')).toHaveText('From the page')
  await page.unrouteAll()
  await page.reload()
  await expect(page.getByTestId('status')).toHaveText('From the context')
  await page.context().unrouteAll({ behavior: 'ignoreErrors' })
  await page.reload()
  await expect(page.getByTestId('status')).toHaveText('Ready')
})

test(${JSON.stringify(contextRouteNames.patterns)}, async ({ page }) => {
  await page.context().route(new URLPattern({ pathname: '/popups/terms' }), { contentType: 'text/html', body: '<p data-testid="saved">From a URL pattern</p>' })
  await page.context().route('**/popups/{help,size}', { contentType: 'text/html', body: '<p data-testid="help-text">From braces</p>' })
  await page.goto('/popups')
  const terms = await page.popup(() => page.getByRole('link', { name: 'Terms' }).click())
  await expect(terms.getByTestId('saved')).toHaveText('From a URL pattern')
  const help = await page.popup(() => page.getByRole('button', { name: 'Open help' }).click())
  await expect(help.getByTestId('help-text')).toHaveText('From braces')
})

test(${JSON.stringify(contextRouteNames.unknown)}, async ({ page }) => {
  await page.context().route('/popups/help', { body: 'never asked' })
  await page.context().unroute('/popups/nothing')
})
`

test("routes of the page's browser context, unrouteAll and Playwright's patterns", async (t) => {
  const engine: TestEngine = engineUnderTest()
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(app.url)}`)} }, secrets: { password: env('RETEST_D4_PASSWORD') } }`),
    'tests/context-routes.retest.ts': contextRouteTests,
  })
  const finished = await runProject(t, root, { env: { ...engine.environment, RETEST_D4_PASSWORD: contextRoutePassword } })
  assert.equal(finished.exit.code, 1, finished.stderr)
  assert.deepEqual(filesHolding(finished.output, contextRoutePassword), [], 'the secret reached no file of the run')

  const secretTest = testNamed(finished, contextRouteNames.secret)
  assert.equal(secretTest.failure?.class, 'not_actionable', JSON.stringify(secretTest.failure))
  assert.match(secretTest.failure?.message ?? '', /^Refused: R1 secret-stays-out\nCould not fill getByLabel\('Password'\) with \{\{password\}\}: the field's own document at http:\/\/127\.0\.0\.1:\d+\/popups\/help shows a made-up response, and Retest never types a secret where one can read it\. Retest did not type it\.\nType the secret on a page the app's own server sent, with no route or HAR answering it in this test\.$/)
  assert.equal(secretTest.failure?.details?.['rule'], 'R1')
  assert.equal(secretTest.failure?.details?.['reader'], 'field')

  for (const name of [contextRouteNames.popups, contextRouteNames.order, contextRouteNames.patterns]) {
    const result = testNamed(finished, name)
    assert.equal(result.status, 'passed', `${name}: ${JSON.stringify(result.failure)}`)
  }
  const unknown = testNamed(finished, contextRouteNames.unknown)
  assert.deepEqual([unknown.failure?.class, unknown.failure?.message], ['usage', "context.unroute('/popups/nothing') matches no route of this page's browser context. Pass the pattern the route was added with, as it was written."])

  const order = testNamed(finished, contextRouteNames.order)
  const changes = eventsOf(finished.events, 'route').filter((event) => event.testId === order.testId)
  assert.deepEqual(
    changes.map(({ operation, pattern, scope, removed }) => ({ operation, pattern, scope, removed })),
    [
      { operation: 'add', pattern: "'/popups'", scope: 'context', removed: undefined },
      { operation: 'add', pattern: "'/popups'", scope: undefined, removed: undefined },
      { operation: 'removeAll', pattern: '', scope: undefined, removed: 1 },
      { operation: 'removeAll', pattern: '', scope: 'context', removed: 1 },
    ],
  )
  const artifacts = (order.diagnostics ?? []).flatMap((summary) => (summary.path === undefined ? [] : [summary.path]))
  const lines = artifacts.flatMap((path) => readFileSync(join(finished.output, path), 'utf8').trim().split('\n').map((line): unknown => JSON.parse(line)))
  const marked = lines.flatMap((line) => (typeof line === 'object' && line !== null && 'type' in line && line.type === 'network.response' && 'mocked' in line ? [{ route: 'route' in line ? line.route : undefined, scope: 'routeScope' in line ? line.routeScope : undefined }] : []))
  assert.deepEqual(marked, [{ route: "'/popups'", scope: undefined }, { route: "'/popups'", scope: 'context' }], JSON.stringify(marked))

  const patterns = testNamed(finished, contextRouteNames.patterns)
  const written = eventsOf(finished.events, 'route').filter((event) => event.testId === patterns.testId).map((event) => event.pattern)
  assert.deepEqual(written, ["new URLPattern({ pathname: '/popups/terms' })", "'**/popups/{help,size}'"])
})

// --- page.waitForEvent() (C-032) ---

const waitNames = {
  dialog: 'a dialog waited for before the click is handed over, and its answer lets the click end',
  unwaited: 'a wait for a popup is no wait for a dialog: the alert the click opened still fails the click',
  popup: 'a popup waited for before the click is a page of its own',
  together: 'a wait and its click in one Promise.all is no second command',
  two: 'two waits for a popup take their own pages, in the order the pages open',
  chooser: 'a file picker waited for before the click takes the files it is given',
  download: 'a download waited for before the click is kept and read back',
  unawaited: 'a wait nothing awaits fails as not awaited',
  nothing: 'a wait that sees nothing fails when its time runs out',
} as const

const waitTests = `import { readFile } from 'node:fs/promises'
import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(waitNames.dialog)}, async ({ page }) => {
  await page.goto('/dialogs')
  const shown = page.waitForEvent('dialog')
  const deleting = page.getByRole('button', { name: 'Delete' }).click()
  const dialog = await shown
  expect([dialog.type, dialog.message]).toEqual(['confirm', 'Delete this task?'])
  await dialog.accept()
  await deleting
  await expect(page.getByTestId('status')).toHaveText('Deleted')
})

test(${JSON.stringify(waitNames.unwaited)}, async ({ page }) => {
  await page.goto('/dialogs')
  const opened = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Save' }).click()
  await opened
})

test(${JSON.stringify(waitNames.popup)}, async ({ page }) => {
  await page.goto('/popups')
  const opened = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Open help' }).click()
  const help = await opened
  await expect(help.getByTestId('help-text')).toHaveText('Ask us anything.')
})

test(${JSON.stringify(waitNames.together)}, async ({ page }) => {
  await page.goto('/popups')
  const [terms] = await Promise.all([page.waitForEvent('popup'), page.getByRole('link', { name: 'Terms' }).click()])
  await terms.getByLabel('Email').fill('ada@example.com')
  await terms.getByRole('button', { name: 'Save' }).click()
  await expect(terms.getByTestId('saved')).toHaveText('Saved ada@example.com')
})

test(${JSON.stringify(waitNames.two)}, async ({ page }) => {
  await page.goto('/popups')
  const first = page.waitForEvent('popup')
  const second = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Open help' }).click()
  await page.getByRole('link', { name: 'Terms' }).click()
  const help = await first
  const terms = await second
  await expect(help.getByTestId('help-text')).toHaveText('Ask us anything.')
  await expect(terms.getByLabel('Email')).toBeVisible()
})

test(${JSON.stringify(waitNames.chooser)}, async ({ page }) => {
  await page.goto('/files')
  const picking = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Upload' }).click()
  const chooser = await picking
  expect(chooser.multiple).toBe(false)
  await chooser.setFiles({ name: 'notes.txt', mimeType: 'text/plain', content: 'hello' })
  await expect(page.getByTestId('heard')).toContainText('hidden-upload change: notes.txt 5')
})

test(${JSON.stringify(waitNames.download)}, async ({ page }) => {
  await page.goto('/files')
  const downloading = page.waitForEvent('download')
  await page.getByRole('link', { name: 'Export CSV' }).click()
  const download = await downloading
  expect(download.suggestedFilename).toBe('tasks.csv')
  expect(await readFile(await download.path(), 'utf8')).toBe(${JSON.stringify(TASKS_CSV)})
  await expect(page.getByRole('link', { name: 'Export CSV' })).toBeVisible()
})

test(${JSON.stringify(waitNames.unawaited)}, async ({ page }) => {
  await page.goto('/dialogs')
  page.waitForEvent('dialog')
  await expect(page.getByTestId('status')).toHaveText('Ready')
})

test(${JSON.stringify(waitNames.nothing)}, async ({ page }) => {
  await page.goto('/popups')
  await page.waitForEvent('popup', { timeout: 1000 })
})
`

function waitEnding(finished: FinishedRun, name: string): { status: string; class?: string; message?: string } {
  const result = testNamed(finished, name)
  return { status: result.status, ...(result.failure === undefined ? {} : { class: result.failure.class, message: result.failure.message }) }
}

test('page.waitForEvent() set up before its action', async (t) => {
  const engine: TestEngine = engineUnderTest()
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(app.url)}`)} } }`),
    'tests/waits.retest.ts': waitTests,
  })
  const finished = await runProject(t, root, { env: engine.environment })
  assert.equal(finished.exit.code, 1, finished.stderr)
  for (const name of [waitNames.dialog, waitNames.popup, waitNames.together, waitNames.two, waitNames.chooser, waitNames.download]) {
    assert.deepEqual(waitEnding(finished, name), { status: 'passed' }, name)
  }
  const unwaited = waitEnding(finished, waitNames.unwaited)
  assert.equal(unwaited.class, 'not_actionable', JSON.stringify(unwaited))
  assert.match(unwaited.message ?? '', /^Refused: R8 nothing-unasked\nThe page opened an alert dialog that says "Saved the task" while Retest tried to click getByRole\('button', \{ name: 'Save' \}\)\. Retest dismissed it\./)
  assert.equal(waitEnding(finished, waitNames.unawaited).class, 'not_awaited')
  assert.match(waitEnding(finished, waitNames.unawaited).message ?? '', /^Refused: R2 must-check\npage\.waitForEvent\('dialog'\) on line \d+ was never awaited\.\nAdd await before it\./)
  const nothing = waitEnding(finished, waitNames.nothing)
  assert.equal(nothing.class, 'timeout', JSON.stringify(nothing))
  assert.match(nothing.message ?? '', /^No page opened within \d+ ms\./)
})

// --- In-memory file uploads (C-029) ---

const uploadPayload = 'Qz7 in-memory Wk4 payload Rt9'

const uploadHtml = `<!doctype html><meta charset="utf-8"><title>Upload</title>
<label for="notes">Notes</label><input id="notes" type="file">
<p data-testid="received"></p>
<script>
  const input = document.getElementById('notes')
  input.addEventListener('change', async () => {
    const [file] = input.files
    const read = file === undefined ? '' : await file.text()
    document.querySelector('[data-testid="received"]').textContent = file === undefined ? 'nothing' : file.name + ' ' + file.size + ' ' + file.type + ' ' + (read === ${JSON.stringify(uploadPayload)} ? 'same' : 'other')
  })
</script>`

const uploadTests = `import { expect, test } from '@rehearsal-labs/retest'

test('a file given in memory as a buffer reaches the page', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Notes').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from(${JSON.stringify(uploadPayload)}) })
  await expect(page.getByTestId('received')).toHaveText('notes.txt ${Buffer.byteLength(uploadPayload)} text/plain same')
})

test('a folder is refused by name', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Notes').setInputFiles('.')
})
`

test('chromium: a file given in memory reaches the page, its record names it and its size, and nothing keeps its bytes; a folder is refused by name', { timeout: 120_000 }, async (t) => {
  const site = await servePages(t, { '/': uploadHtml })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(site.url)} }) } }`),
    'tests/upload.retest.ts': uploadTests,
  })
  const finished = await runRetest(t, { files: [], cwd: root, browser: false, reporter: 'human', args: ['--no-agent'], timeouts: 'action=5000,test=30000' })
  const given = testNamed(finished, 'a file given in memory as a buffer reaches the page')
  assert.equal(given.status, 'passed', JSON.stringify(given.failure))
  const [upload] = eventsOf(finished.events, 'action.completed').filter((event) => event.command === 'setInputFiles')
  assert.deepEqual(upload?.files, [{ name: 'notes.txt', size: Buffer.byteLength(uploadPayload), type: 'text/plain' }])
  const folder = testNamed(finished, 'a folder is refused by name')
  assert.equal(folder.failure?.class, 'usage', JSON.stringify(folder.failure))
  assert.match(folder.failure?.message ?? '', /^setInputFiles\(\) received .+, which is a folder\. Retest gives an input files, never a folder\. Raw Playwright access has folder uploads: give the test \{ raw: true \} and call page\.raw\(\)\.$/)
  assert.deepEqual(filesHolding(finished.output, uploadPayload), [], 'no file of the run holds the bytes')
  assert.ok(!finished.stdout.includes(uploadPayload) && !finished.stderr.includes(uploadPayload), 'nothing the run printed holds the bytes')
})

// --- Page events (lane B3, shared Chromium browser) ---

const openerHtml = `<!doctype html><title>Opener</title>
<button data-testid="now" onclick="track(window.open('/opened?n=now'))">Now</button>
<button data-testid="twice" onclick="track(window.open('/opened?n=first')); track(window.open('/opened?n=second'))">Twice</button>
<button data-testid="later" onclick="setTimeout(() => track(window.open('/opened-late')), 7000)">Later</button>
<button data-testid="beat" onclick="track(window.open('/beat'))">Beat</button>
<button data-testid="alerting" onclick="track(window.open('/alerting'))">Alerting</button>
<button data-testid="guarded" onclick="track(window.open('/guarded'))">Guarded</button>
<button data-testid="slow-asking" onclick="track(window.open('/slow-asking'))">Slow asking</button>
<button data-testid="slow-silent" onclick="track(window.open('/slow-silent'))">Slow silent</button>
<p data-testid="status">Ready</p>
<p data-testid="state"></p>
<script>
  const windows = []
  function track(opened) { windows.push(opened) }
  setInterval(() => {
    document.querySelector('[data-testid=state]').textContent = windows.map((opened) => (opened === null ? 'none' : opened.closed ? 'closed' : 'open')).join(' ')
  }, 50)
  if (location.search.includes('unasked')) setTimeout(() => track(window.open('/opened-unasked')), 300)
</script>`
const openedHtml = '<!doctype html><title>Opened</title><p data-testid="here">Opened</p>'
const beatHtml = '<!doctype html><title>Beat</title><p>Beat</p><script>setInterval(() => fetch("/beat-ping", { method: "POST" }), 100)</script>'
const alertingHtml = `<!doctype html><title>Alerting</title><button data-testid="alert" onclick="alert('From the popup'); document.querySelector('[data-testid=said]').textContent = 'Answered'">Alert</button><p data-testid="said">Waiting</p>`
const guardedHtml = `<!doctype html><title>Guarded</title><button data-testid="touch" onclick="document.querySelector('[data-testid=touched]').textContent = 'Touched'">Touch</button><p data-testid="touched">Untouched</p>
<script>addEventListener('beforeunload', (event) => { const end = performance.now() + 400; while (performance.now() < end) {} event.preventDefault(); event.returnValue = 'Leave?' })</script>`
const slowBeforeUnload = (asks: boolean): string => `<!doctype html><title>Slow</title><button data-testid="touch" onclick="document.querySelector('[data-testid=touched]').textContent = 'Touched'">Touch</button><p data-testid="touched">Untouched</p>
<script>addEventListener('beforeunload', (event) => { const end = performance.now() + 2500; while (performance.now() < end) {} ${asks ? "event.preventDefault(); event.returnValue = 'Leave?'" : ''} })</script>`
const pickerHtml = `<!doctype html><title>Picker</title><input type="file" hidden data-testid="input"><button data-testid="upload" onclick="document.querySelector('[data-testid=input]').click()">Upload</button><pre data-testid="heard"></pre>
<script>for (const type of ['input', 'change', 'cancel']) document.querySelector('[data-testid=input]').addEventListener(type, () => { document.querySelector('[data-testid=heard]').textContent += type + ' ' })</script>`
const exportHtml = '<!doctype html><title>Export</title><a href="/notes.txt" download data-testid="export">Export</a>'
const notesContent = 'first line\nsecond line\n'

type EventsSite = { readonly url: string; asked(path: string): number }

async function serveEventsSite(t: TestContext): Promise<EventsSite> {
  const pages: Record<string, string> = {
    '/opener': openerHtml,
    '/opened': openedHtml,
    '/opened-unasked': openedHtml,
    '/opened-late': openedHtml,
    '/beat': beatHtml,
    '/alerting': alertingHtml,
    '/guarded': guardedHtml,
    '/slow-asking': slowBeforeUnload(true),
    '/slow-silent': slowBeforeUnload(false),
    '/picker': pickerHtml,
    '/export': exportHtml,
  }
  const asked = new Map<string, number>()
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    asked.set(path, (asked.get(path) ?? 0) + 1)
    if (path === '/notes.txt') {
      response.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="notes.txt"' })
      response.end(notesContent)
      return
    }
    const html = pages[path]
    response.writeHead(html === undefined ? (request.method === 'POST' ? 204 : 404) : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(html ?? '')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return { url: `http://127.0.0.1:${address.port}`, asked: (path) => asked.get(path) ?? 0 }
}

type SharedEventsRuntime = { readonly browser: WebRuntime; readonly folder: string; readonly log: () => string }
let sharedEvents: Promise<SharedEventsRuntime> | undefined

function eventsRuntime(): Promise<SharedEventsRuntime> {
  sharedEvents ??= (async () => {
    const folder = await mkdtemp(join(tmpdir(), 'retest-events-browser-'))
    const logFile = join(folder, 'browser.log')
    const browser = await launchPlaywright({ engine: 'chromium', executablePath: browserPath(), headless: true, logFile }, setupMs)
    return { browser, folder, log: () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : '') }
  })()
  return sharedEvents
}

after(async () => {
  if (sharedEvents === undefined) return
  const runtime = await sharedEvents
  await runtime.browser.close(closeMs)
  await rm(runtime.folder, { recursive: true, force: true, maxRetries: 3 })
})

async function eventsPageOn(t: TestContext, browser: WebRuntime, site: EventsSite, path: string, downloads?: string): Promise<WebSession> {
  const page = await browser.newPage({ baseUrl: site.url, ...(downloads === undefined ? {} : { downloads }) }, setupMs)
  t.after(() => page.dispose(closeMs))
  assertOk(await goto(page, path))
  return page
}

async function popupFrom(page: WebSession, opening: () => Promise<CommandResult>): Promise<OpenedPopup> {
  assert.ok(page.armPopup !== undefined, 'a page of the Playwright driver hands over the pages it opens')
  const arming = await page.armPopup({ timeoutMs: defaultTimeouts.action, setupMs })
  assert.ok(arming.ok, JSON.stringify(arming))
  const acted = opening()
  const wait = await within(arming.opened, defaultTimeouts.action, 'no popup was handed over')
  assert.ok(wait.ok, JSON.stringify(wait))
  assertOk(await acted)
  return wait.popup
}

async function windowStateOf(page: WebSession, expected: string, timeoutMs: number = defaultTimeouts.assertion): Promise<void> {
  await observeUntil(page, 'state', (seen) => seen.text === expected, timeoutMs)
}

test("Chromium: a window a click opens is kept, as the one the click's handler opens at once", async (t) => {
  const site = await serveEventsSite(t)
  const { browser } = await eventsRuntime()
  const page = await eventsPageOn(t, browser, site, '/opener')
  const popup = await popupFrom(page, () => click(page, 'now'))
  assert.equal((await observe(popup.page, 'here')).text, 'Opened')
  await windowStateOf(page, 'open')
  await popup.page.dispose(closeMs)
  await windowStateOf(page, 'closed')
})

test('Chromium: a window the page opens with no input of Retest behind it is closed at once, recorded, and a wait for it fails', async (t) => {
  const site = await serveEventsSite(t)
  const { browser, log } = await eventsRuntime()
  const mark = log().length
  const page = await browser.newPage({ baseUrl: site.url }, setupMs)
  t.after(() => page.dispose(closeMs))
  assert.ok(page.armPopup !== undefined)
  const arming = await page.armPopup({ timeoutMs: defaultTimeouts.action, setupMs })
  assert.ok(arming.ok)
  assertOk(await goto(page, '/opener?unasked'))
  assert.deepEqual(await within(arming.opened, defaultTimeouts.action, 'the wait did not end'), { ok: false, failure: blockedWindow() })
  await windowStateOf(page, 'closed')
  assert.match(log().slice(mark), /the page opened http:\/\/127\.0\.0\.1:\d+\/opened-unasked without a click, a tap or a key press behind it; Retest closed it/)
  t.diagnostic(`the blocked window asked the server for its document ${site.asked('/opened-unasked')} time(s)`)
})

test("Chromium: two windows from one click, the first is kept and the second closed, and the browser's log names each", async (t) => {
  const site = await serveEventsSite(t)
  const { browser, log } = await eventsRuntime()
  const mark = log().length
  const page = await eventsPageOn(t, browser, site, '/opener')
  assertOk(await click(page, 'twice'))
  await windowStateOf(page, 'open closed')
  const added = log().slice(mark)
  assert.match(added, /the page opened (?:http:\/\/127\.0\.0\.1:\d+\/\S+|a window) after a click, a tap or a key press of Retest's, and nothing waited for it; Retest keeps it open beside the page until the test ends/)
  assert.match(added, /the page opened (?:http:\/\/127\.0\.0\.1:\d+\/\S+|a window) without a click, a tap or a key press behind it; Retest closed it/)
})

test('Chromium: two waits armed together take their own windows, the oldest the first window to open', async (t) => {
  const site = await serveEventsSite(t)
  const { browser } = await eventsRuntime()
  const page = await eventsPageOn(t, browser, site, '/opener')
  assert.ok(page.armPopup !== undefined)
  const first = await page.armPopup({ timeoutMs: defaultTimeouts.action, setupMs })
  const second = await page.armPopup({ timeoutMs: defaultTimeouts.action, setupMs })
  assert.ok(first.ok && second.ok, JSON.stringify([first, second]))
  let secondSettled = false
  void second.opened.then(() => {
    secondSettled = true
  })
  assertOk(await click(page, 'now'))
  const one = await within(first.opened, defaultTimeouts.action, 'the oldest wait got no window')
  assert.ok(one.ok, JSON.stringify(one))
  assert.equal(secondSettled, false, 'the second wait still waits once the first window went to the oldest')
  assertOk(await click(page, 'now'))
  const two = await within(second.opened, defaultTimeouts.action, 'the second wait got no window')
  assert.ok(two.ok, JSON.stringify(two))
  assert.notEqual(one.popup.page, two.popup.page, 'each wait has a window of its own')
  for (const popup of [one.popup, two.popup]) assert.equal((await observe(popup.page, 'here')).text, 'Opened')
  await windowStateOf(page, 'open open')
})

test('Chromium: with two waits armed, a window with no input behind it is closed and fails the oldest, and the other takes the next window', async (t) => {
  const site = await serveEventsSite(t)
  const { browser } = await eventsRuntime()
  const page = await browser.newPage({ baseUrl: site.url }, setupMs)
  t.after(() => page.dispose(closeMs))
  assert.ok(page.armPopup !== undefined)
  const first = await page.armPopup({ timeoutMs: defaultTimeouts.action, setupMs })
  const second = await page.armPopup({ timeoutMs: defaultTimeouts.action, setupMs })
  assert.ok(first.ok && second.ok, JSON.stringify([first, second]))
  assertOk(await goto(page, '/opener?unasked'))
  assert.deepEqual(await within(first.opened, defaultTimeouts.action, 'the oldest wait did not end'), { ok: false, failure: blockedWindow() })
  await windowStateOf(page, 'closed')
  assertOk(await click(page, 'now'))
  const taken = await within(second.opened, defaultTimeouts.action, 'the second wait got no window')
  assert.ok(taken.ok, JSON.stringify(taken))
  assert.equal((await observe(taken.popup.page, 'here')).text, 'Opened')
  await windowStateOf(page, 'closed open')
})

test('Chromium: a window seven seconds after its click is closed', async (t) => {
  const site = await serveEventsSite(t)
  const { browser } = await eventsRuntime()
  const page = await eventsPageOn(t, browser, site, '/opener')
  assertOk(await click(page, 'later'))
  await delay(6000) // the window opens on a seven-second timer, so nothing may stand in the list before it
  assert.equal((await observe(page, 'state')).text, '', 'no window before its timer')
  await windowStateOf(page, 'closed', 6000)
})

test('Chromium: a page nothing waited for is kept beside its opener, and closes with it', async (t) => {
  const site = await serveEventsSite(t)
  const { browser } = await eventsRuntime()
  const page = await browser.newPage({ baseUrl: site.url }, setupMs)
  t.after(() => page.dispose(closeMs).catch(() => undefined))
  assertOk(await goto(page, '/opener'))
  assertOk(await click(page, 'beat'))
  await windowStateOf(page, 'open')
  const beating = performance.now() + 5000
  while (site.asked('/beat-ping') < 3 && performance.now() < beating) await delay(25)
  assert.ok(site.asked('/beat-ping') >= 3, 'the page it opened runs')
  await page.dispose(closeMs)
  await delay(300)
  const afterClose = site.asked('/beat-ping')
  await delay(600)
  assert.equal(site.asked('/beat-ping'), afterClose, 'the page it opened went with it')
})

test('Chromium: a picker nobody waited for fails the click that opened it, and the next picker is caught', async (t) => {
  const site = await serveEventsSite(t)
  const { browser } = await eventsRuntime()
  const page = await eventsPageOn(t, browser, site, '/picker')
  const failure = failureOf(await click(page, 'upload'))
  assert.deepEqual(failure, { class: 'not_actionable', message: "The page opened a file picker as Retest went to click getByTestId('upload'), and nothing was waiting for one. Retest closed the picker.", details: { picker: 'file', inputSent: true } })
  await delay(200)
  t.diagnostic(`the page heard "${(await observe(page, 'heard')).text ?? ''}" from the picker nobody waited for`)
  const files = page.files
  assert.ok(files !== undefined)
  const arm = files.armFileChooser()
  assertOk(await click(page, 'upload'))
  const caught = await within(arm.opened, defaultTimeouts.action, 'the second picker was not caught')
  const path = join(await scratchFolder(t), 'notes.txt')
  writeFileSync(path, notesContent)
  const given = await page.execute({ kind: 'setChooserFiles', chooser: caught.id, files: [{ path, folder: '/' }], paths: [path], mimeTypes: [null] }, defaultTimeouts.action)
  assert.ok(given.ok && given.kind === 'setChooserFiles', JSON.stringify(given))
  assert.deepEqual(given.files, [{ name: 'notes.txt', size: Buffer.byteLength(notesContent), type: 'text/plain' }])
  assert.match((await observe(page, 'heard')).text ?? '', /input change $/)
})

test("Chromium: a download is saved into the page's folder whole", async (t) => {
  const site = await serveEventsSite(t)
  const { browser } = await eventsRuntime()
  const folder = join(await scratchFolder(t), 'downloads')
  const page = await eventsPageOn(t, browser, site, '/export', folder)
  const began = Promise.withResolvers<PageDownload>()
  const listening = page.files?.onDownload
  assert.ok(listening !== undefined, 'a page with a downloads folder tells of its downloads')
  listening((download) => began.resolve(download))
  assertOk(await click(page, 'export'))
  const download = await within(began.promise, defaultTimeouts.action, 'no download began')
  assert.equal(download.suggestedFilename, 'notes.txt')
  assert.equal(download.startedIn, undefined)
  const end = await within(download.ended, defaultTimeouts.action, 'the download did not end')
  assert.ok(end.state === 'completed', JSON.stringify(end))
  assert.equal(readFileSync(end.filePath, 'utf8'), notesContent)
  assert.deepEqual(readdirSync(folder), [download.guid])
})

test('Chromium: a dialog a popup shows while its opener is asked something: the opener answers, or its look ends within its time', async (t) => {
  const site = await serveEventsSite(t)
  const { browser } = await eventsRuntime()
  const page = await eventsPageOn(t, browser, site, '/opener')
  const popup = await popupFrom(page, () => click(page, 'alerting'))
  assert.ok(popup.page.armDialog !== undefined && popup.page.answerDialog !== undefined)
  const arming = popup.page.armDialog(defaultTimeouts.action)
  assert.ok(arming.ok)
  const clicking = click(popup.page, 'alert')
  const wait = await within(arming.opened, defaultTimeouts.action, 'the popup gave no dialog')
  assert.ok(wait.ok, JSON.stringify(wait))
  const { value: look, ms } = await timed(page.execute({ kind: 'observe', locator: { by: 'testId', value: 'status' } }, 3000))
  t.diagnostic(`with the popup's alert open, a look at its opener ${look.ok ? 'answered' : `failed ${look.failure.class}`} in ${Math.round(ms)} ms`)
  assert.ok(ms < 4500, `the look ended within its time, took ${ms} ms`)
  if (!look.ok) assert.deepEqual([look.failure.class, look.failure.details?.['dialogElsewhere']], ['timeout', 'alert'])
  assert.deepEqual(await popup.page.answerDialog(wait.dialog.id, { accept: true }, defaultTimeouts.action), { ok: true })
  assertOk(await within(clicking, defaultTimeouts.action, 'the click did not finish once the alert was answered'))
  assert.equal((await observe(popup.page, 'said')).text, 'Answered')
})

test('Chromium: a popup whose beforeunload handler is slow is closed through its dialog, or without one, and never left open', async (t) => {
  const site = await serveEventsSite(t)
  const { browser } = await eventsRuntime()
  const page = await eventsPageOn(t, browser, site, '/opener')
  const popup = await popupFrom(page, () => click(page, 'guarded'))
  assertOk(await click(popup.page, 'touch'))
  assert.ok(popup.page.armDialog !== undefined && popup.page.answerDialog !== undefined)
  const arming = popup.page.armDialog(2000)
  assert.ok(arming.ok)
  const closing = popup.page.execute({ kind: 'close' }, defaultTimeouts.cleanup)
  const wait = await arming.opened
  if (wait.ok) {
    assert.equal(wait.dialog.type, 'beforeunload')
    assert.deepEqual(await popup.page.answerDialog(wait.dialog.id, { accept: true }, defaultTimeouts.action), { ok: true })
  }
  const closed = await closing
  t.diagnostic(`close: the beforeunload dialog ${wait.ok ? 'was handed over' : 'never opened'}, and the close answered ${JSON.stringify(closed)}`)
  assert.deepEqual(closed, { ok: true, kind: 'close' })
  assert.deepEqual(await within(popup.gone, defaultTimeouts.cleanup, 'the closed popup is not gone'), { kind: 'closed' })
})

test('Chromium: a popup whose beforeunload handler runs 2.5 s and asks stays when its dialog is dismissed, and one that asks nothing closes', async (t) => {
  const site = await serveEventsSite(t)
  const { browser } = await eventsRuntime()
  const page = await eventsPageOn(t, browser, site, '/opener')
  const asking = await popupFrom(page, () => click(page, 'slow-asking'))
  assertOk(await click(asking.page, 'touch'))
  assert.ok(asking.page.armDialog !== undefined && asking.page.answerDialog !== undefined)
  const arming = asking.page.armDialog(defaultTimeouts.action)
  assert.ok(arming.ok)
  const closing = asking.page.execute({ kind: 'close' }, defaultTimeouts.action)
  const wait = await arming.opened
  assert.ok(wait.ok, JSON.stringify(wait))
  assert.equal(wait.dialog.type, 'beforeunload')
  assert.deepEqual(await asking.page.answerDialog(wait.dialog.id, { accept: false }, defaultTimeouts.action), { ok: true })
  assert.deepEqual(failureOf(await closing), { class: 'not_actionable', message: 'Retest could not close the page: its beforeunload dialog was dismissed, so the page stayed where it was.', details: { dialog: 'beforeunload', inputSent: true } })
  assert.equal((await observe(asking.page, 'touched')).text, 'Touched', 'the page stayed')

  const silent = await popupFrom(page, () => click(page, 'slow-silent'))
  assertOk(await click(silent.page, 'touch'))
  const { value: closed, ms } = await timed(silent.page.execute({ kind: 'close' }, defaultTimeouts.action))
  t.diagnostic(`the page whose handler asked nothing closed in ${Math.round(ms)} ms`)
  assert.deepEqual(closed, { ok: true, kind: 'close' })
  assert.deepEqual(await within(silent.gone, defaultTimeouts.cleanup, 'the closed popup is not gone'), { kind: 'closed' })
})
