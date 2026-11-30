import type { WebEngine } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { serveBrowsersSite } from './browsers-site.ts'
import { eventsOf, filesHolding, resultOf, runProject, runRetest, statesLeftIn, testNamed, writeProject } from './cli-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// Lane D5 through a real `retest run`: a config's context settings and HTTP credentials from a secret, Playwright's
// devices by name, `page.setViewportSize`, IndexedDB kept by a setup, and `--browser` by an engine's name, on the
// Playwright driver; and Retest's own drivers refusing each by name, as they did every capability they lacked.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? false : 'These cases are of the Playwright driver; set RETEST_DRIVER=playwright.'
const account = { username: 'ada', password: 'Basic-Pass 7Qx2-Lm9w' }
const ownDrivers = { RETEST_DRIVER: '' }

function config(body: string): string {
  return `import { chrome, chromium, defineConfig, env, firefox, webkit } from '@rehearsal-labs/retest'\n\nexport default defineConfig(${body})\n`
}

function target(engine: WebEngine, settings: string): string {
  return `${engine === 'chromium' ? 'chrome' : engine}({ ${settings} })`
}

for (const engine of engines) {
  test(`${engine}: a password from a secret signs in on the app's own origin, and no file of the run holds it (C-082, R1)`, { skip }, async (t) => {
    const site = await serveBrowsersSite(t, account)
    const root = await writeProject(t, {
      'retest.config.ts': config(`{
  apps: { web: ${target(engine, `baseUrl: ${JSON.stringify(site.url)}, locale: 'de-DE', httpCredentials: { username: 'ada', password: { secret: 'basic' } }`)} },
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
    const run = await runProject(t, root, { env: { RETEST_BASIC_PASSWORD: account.password } })
    const signedIn = testNamed(run, 'signs in with HTTP credentials')
    assert.equal(signedIn.status, 'passed', signedIn.failure?.message)
    assert.deepEqual(filesHolding(run.output, account.password), [], 'no file of the run folder holds the password')
    assert.equal(run.stdout.includes(account.password) || run.stderr.includes(account.password), false, 'the terminal never shows it')
  })
}

test('credentials whose secret may not go to their origin fail the page by name, and the password is never read', { skip }, async (t) => {
  const site = await serveBrowsersSite(t, account)
  const root = await writeProject(t, {
    'retest.config.ts': config(`{
  apps: { web: chrome({ baseUrl: ${JSON.stringify(site.url)}, httpCredentials: { username: 'ada', password: { secret: 'basic' }, origin: 'https://elsewhere.example' } }) },
  secrets: { basic: env('RETEST_BASIC_PASSWORD') },
}`),
    'tests/private.retest.ts': `import { test } from '@rehearsal-labs/retest'\n\ntest('opens the private page', async ({ page }) => {\n  await page.goto('/private')\n})\n`,
  })
  const run = await runProject(t, root, { env: { RETEST_BASIC_PASSWORD: account.password } })
  const refused = testNamed(run, 'opens the private page')
  assert.notEqual(refused.status, 'passed')
  assert.match(refused.failure?.message ?? '', new RegExp(`Retest did not send the secret "basic" of httpCredentials\\.password to https://elsewhere\\.example: it may go to only ${site.url.replaceAll('.', '\\.')}\\. Add https://elsewhere\\.example to secretOrigins\\.basic if it belongs there\\.`))
  assert.equal(site.requests('/private'), 0)
})

test("a device of Playwright's by name sets the page's screen, and a name Playwright lacks fails by name with the nearest (C-076)", { skip }, async (t) => {
  const site = await serveBrowsersSite(t)
  const root = await writeProject(t, {
    'retest.config.ts': config(`{ apps: { phone: chrome({ baseUrl: ${JSON.stringify(site.url)}, emulate: 'Pixel 7' }), typo: chrome({ baseUrl: ${JSON.stringify(site.url)}, emulate: 'Pixel 99' }) } }`),
    'tests/screen.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('reads the screen of a Pixel 7', { apps: ['phone'] }, async ({ phone }) => {
  await phone.goto('/probe')
  await expect(phone.getByTestId('viewport')).toHaveText('412x839')
  await expect(phone.getByTestId('screen')).toHaveText('412x915')
})

test('names a device Playwright lacks', { apps: ['typo'] }, async ({ typo }) => {
  await typo.goto('/probe')
})
`,
  })
  const run = await runProject(t, root)
  const pixel = testNamed(run, 'reads the screen of a Pixel 7')
  assert.equal(pixel.status, 'passed', pixel.failure?.message)
  const typo = testNamed(run, 'names a device Playwright lacks')
  assert.match(typo.failure?.message ?? '', /The target typo of the app typo emulates "Pixel 99", which is not one of Playwright's devices\. Playwright has "Pixel 2", .*\. Name one of them, or describe the screen with an object\./)
})

test('page.setViewportSize changes the open page and is recorded as a step (C-163)', { skip }, async (t) => {
  const site = await serveBrowsersSite(t)
  const root = await writeProject(t, {
    'retest.config.ts': config(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(site.url)} }) } }`),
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

test('a setup keeps IndexedDB in its state, the test that needs it starts with it, and no state is left (C-084)', { skip }, async (t) => {
  const site = await serveBrowsersSite(t)
  const root = await writeProject(t, {
    'retest.config.ts': config(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(site.url)} }) }, states: ['stored'] }`),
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

for (const engine of engines) {
  test(`--browser ${engine} runs the files in ${engine} with no config (C-128)`, { skip }, async (t) => {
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

test("Retest's own drivers refuse a context setting and a new viewport by name, and send nothing", async (t) => {
  const site = await serveBrowsersSite(t)
  const root = await writeProject(t, {
    'retest.config.ts': config(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(site.url)} }), german: chrome({ baseUrl: ${JSON.stringify(site.url)}, locale: 'de-DE' }) } }`),
    'tests/own.retest.ts': `import { test } from '@rehearsal-labs/retest'

test('opens a page in German', { apps: ['german'] }, async ({ german }) => {
  await german.goto('/probe')
})

test('narrows the page', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/probe')
  await web.setViewportSize({ width: 390, height: 700 })
})
`,
  })
  const run = await runProject(t, root, { env: ownDrivers })
  assert.equal(resultOf(run).files.length, 1)
  const german = testNamed(run, 'opens a page in German')
  assert.equal(german.failure?.class, 'unsupported')
  assert.match(german.failure?.message ?? '', /The target chrome of the app german sets locale, which only the Playwright driver takes\. Run with RETEST_DRIVER=playwright, or leave out locale\./)
  assert.equal(site.requests('/probe') >= 1, true, 'the other test opened its page')
  const narrowed = testNamed(run, 'narrows the page')
  assert.equal(narrowed.failure?.class, 'unsupported')
  assert.equal(narrowed.failure?.message, "Could not run page.setViewportSize({ width: 390, height: 700 }): Retest's own drivers keep the size a page opened with. Run on the Playwright driver with RETEST_DRIVER=playwright, or give the target a viewport.")
})
