import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/driver/contract.ts'
import type { FinishedRun } from './cli-harness.ts'
import type { EngineName, TestEngine } from './engines.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { PASSWORD_CANARY } from '../../fixtures/task-app/reads-page.ts'
import { openApp, servePages } from './browser-harness.ts'
import { serveBrowsersSite } from './browsers-site.ts'
import { configSource, eventsOf, finishRun, runCli, runProject, startRun, testNamed, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'
import { filesHolding, reformattedForms, textHolds } from './secret-search.ts'

// R1 secret-withholding contracts on the Playwright driver:
// 1. Live secret gate across all 3 engines (run folder, terminal, live Playwright/browser profile dirs, HTTP credentials).
// 2. Made-up document readers (full matrix on Chromium + engine-sensitive cross-engine check on Firefox & WebKit).
// 3. Service-worker/route R1 withholding across all 3 engines (each engine takes a distinct code path) + serviceWorkers: 'block'.
// 4. Password-field & typed-secret value/attribute withholding (full matrix on Chromium + password withholding on Firefox & WebKit).

const allEngines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']

function engineNamed(name: EngineName): TestEngine {
  const saved = process.env['RETEST_TEST_ENGINE']
  process.env['RETEST_TEST_ENGINE'] = name
  try {
    return engineUnderTest()
  } finally {
    if (saved === undefined) delete process.env['RETEST_TEST_ENGINE']
    else process.env['RETEST_TEST_ENGINE'] = saved
  }
}

function targetOf(engine: WebEngine, baseUrl: string, more = ''): string {
  return engine === 'chromium' ? `chrome({ baseUrl: ${JSON.stringify(baseUrl)}${more} })` : `{ browser: '${engine}', baseUrl: ${JSON.stringify(baseUrl)}${more} }`
}

function wantedBuffersOf(secretValue: string): readonly Buffer[] {
  return [
    ...[secretValue, encodeURIComponent(secretValue), secretValue.replaceAll(' ', '+'), JSON.stringify(secretValue).slice(1, -1), Buffer.from(secretValue).toString('base64')].map((form) => Buffer.from(form)),
    Buffer.from(secretValue, 'utf16le'),
    ...Array.from({ length: secretValue.length - 9 }, (_, index) => Buffer.from(secretValue.slice(index, index + 10))),
  ]
}

function filesHoldingBuffers(folder: string, wanted: readonly Buffer[]): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((path) => {
    const file = join(folder, path)
    return statSync(file).isFile() && wanted.some((form) => readFileSync(file).includes(form))
  })
}

// --- 1. Live secret gate across all 3 engines ---

const gateSecret = 'Kq7v Zt3m-W9xp 2Lr8'
const gateBasicSecret = 'Hx4n Pw8t-Rb2k 6Jy3'

const gateSignInHtml = String.raw`<!doctype html><meta charset="utf-8"><title>Sign in</title>
<label for="password">Password</label><input id="password" type="password">
<label for="echo">Echo</label><input id="echo">
<button type="button" id="sign-in">Sign in</button>
<button type="button" id="cover-echo" data-testid="cover-echo">Cover</button>
<p data-testid="status">Signed out</p>
<div id="cover" style="position:fixed;left:0;top:0;width:100vw;height:100vh;display:none"></div>
<script>
  const echo = document.getElementById('echo')
  echo.addEventListener('input', () => echo.setAttribute('value', echo.value))
  document.getElementById('cover-echo').addEventListener('click', () => { document.getElementById('cover').style.display = 'block' })
  document.getElementById('sign-in').addEventListener('click', async () => {
    const password = document.getElementById('password').value
    await fetch('/signin', { method: 'POST', body: new URLSearchParams({ password }) })
    history.pushState(null, '', '/signed/' + encodeURIComponent(password))
    document.querySelector('[data-testid="status"]').textContent = 'Signed in'
  })
</script>`

const gateTests = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('types a secret, reads the field back by its name, and signs in', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Password').fill(secret('password'))
  await expect(page.getByLabel('Password')).toHaveValue('{{password}}')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByTestId('status')).toHaveText('Signed in')
})

test('a failed action on a field whose value attribute holds the secret quotes only its name', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Echo').fill(secret('password'))
  await page.getByTestId('cover-echo').click()
  await page.getByLabel('Echo').click()
})

test('signs in to a page that asks for HTTP credentials', async ({ page }) => {
  await page.goto('/private')
  await expect(page.getByTestId('who')).toHaveText('Signed in as gate')
})
`

type NamedForm = { readonly name: string; readonly bytes: Buffer }

function namedForms(secretValue: string): NamedForm[] {
  const base: NamedForm[] = [
    { name: 'as typed', bytes: Buffer.from(secretValue) },
    { name: 'percent-encoded', bytes: Buffer.from(encodeURIComponent(secretValue)) },
    { name: 'form-encoded', bytes: Buffer.from(secretValue.replaceAll(' ', '+')) },
    { name: 'JSON-escaped', bytes: Buffer.from(JSON.stringify(secretValue).slice(1, -1)) },
    { name: 'UTF-16', bytes: Buffer.from(secretValue, 'utf16le') },
    { name: 'base64', bytes: Buffer.from(Buffer.from(secretValue).toString('base64')) },
    { name: 'base64url', bytes: Buffer.from(Buffer.from(secretValue).toString('base64url')) },
  ]
  const parts: NamedForm[] = Array.from({ length: secretValue.length - 9 }, (_, index) => ({ name: 'a part', bytes: Buffer.from(secretValue.slice(index, index + 10)) }))
  return [...base, ...parts]
}

const gateWanted: readonly NamedForm[] = [...namedForms(gateSecret), ...namedForms(gateBasicSecret)]

function listedSafe(folder: string): string[] | undefined {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!existsSync(folder)) return []
    try {
      return readdirSync(folder, { recursive: true, encoding: 'utf8' })
    } catch {
      // A folder went while it was listed.
    }
  }
  return undefined
}

function searchGateFolder(folder: string): string[] | undefined {
  const paths = listedSafe(folder)
  if (paths === undefined) return undefined
  const found: string[] = []
  for (const path of paths) {
    const file = join(folder, path)
    try {
      const stat = statSync(file)
      if (!stat.isFile() || stat.size > 64 * 1024 * 1024) continue
      const bytes = readFileSync(file)
      const held = [...new Set(gateWanted.filter((form) => bytes.includes(form.bytes)).map((form) => form.name))]
      if (held.length > 0) found.push(`${path}: ${held.join(', ')}`)
    } catch {
      // The browser removed or locked the file between the listing and the read.
    }
  }
  return found
}

function gateShows(text: string): boolean {
  const bytes = Buffer.from(text)
  return gateWanted.some((form) => bytes.includes(form.bytes))
}

function holdsPlaceholderName(folder: string): boolean {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).some((path) => {
    const file = join(folder, path)
    return statSync(file).isFile() && readFileSync(file, 'utf8').includes('{{password}}')
  })
}

for (const engine of allEngines) {
  test(`${engine}: a secret typed in a run is in nothing the run wrote, nothing it printed and nothing Playwright kept`, async (t) => {
    const site = await serveBrowsersSite(t, { username: 'gate', password: gateBasicSecret }, { '/': gateSignInHtml })
    const credentials = ", httpCredentials: { username: 'gate', password: { secret: 'basic' } }"
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${targetOf(engine, site.url, credentials)} }, secrets: { password: env('RETEST_GATE_PASSWORD'), basic: env('RETEST_GATE_BASIC') } }`),
      'tests/gate.retest.ts': gateTests,
    })
    const env = { RETEST_GATE_PASSWORD: gateSecret, RETEST_GATE_BASIC: gateBasicSecret }
    const started = await startRun(t, { files: [], cwd: root, browser: false, reporter: 'human', args: ['--no-agent'], env })
    let running = true
    void started.retest.exited.finally(() => {
      running = false
    })
    const live = new Set<string>()
    let scans = 0
    while (running) {
      const hits = searchGateFolder(started.retest.tmp)
      for (const path of hits ?? []) live.add(path)
      if (hits !== undefined) scans += 1
      await delay(200)
    }
    const run = await finishRun(started)
    t.diagnostic(`searched the temporary folder ${scans} times while the run was live`)

    await t.test('the run took every path the gate means to search', () => {
      const passed = testNamed(run, 'types a secret, reads the field back by its name, and signs in')
      assert.equal(passed.status, 'passed', passed.failure?.message)
      assert.equal(site.requests('/signin'), 1, 'the page sent the password once')
      const signedIn = testNamed(run, 'signs in to a page that asks for HTTP credentials')
      assert.equal(signedIn.status, 'passed', signedIn.failure?.message)

      const failed = testNamed(run, 'a failed action on a field whose value attribute holds the secret quotes only its name')
      assert.notEqual(failed.status, 'passed', 'the covered field could not be clicked')
      const fills = eventsOf(run.events, 'action.completed').filter((event) => event.command === 'fill')
      assert.equal(fills.length, 2)
      for (const fill of fills) assert.deepEqual([fill.secret, fill.valueLength], ['password', undefined], 'a fill names the secret and never the length of its text')
    })
    await t.test('the run folder holds the name and never the value', () => {
      assert.ok(holdsPlaceholderName(run.output), 'the search finds what is there: the events name the secret')
      assert.deepEqual(searchGateFolder(run.output) ?? [], [], 'no file of the run folder holds the value in any form or part')
    })
    await t.test('the terminal never shows the value', () => {
      assert.equal(gateShows(run.stdout), false, 'stdout holds no form of the value')
      assert.equal(gateShows(run.stderr), false, 'stderr holds no form of the value')
    })
    await t.test("Playwright's folders and the browser's profile never held the value", () => {
      assert.ok(scans > 0, 'the temporary folder was searched whole while the run was live')
      assert.deepEqual([...live], [], 'no file of the temporary folder held the value while the run was live')
      assert.deepEqual(searchGateFolder(started.retest.tmp) ?? [], [], 'no file left in the temporary folder holds the value')
    })
  })
}

// --- 2. Made-up document readers (D117, D150) ---

const madeUpSecret = 'Pw7q Ry2k-M8zt 5Lw3'
const madeUpWanted = wantedBuffersOf(madeUpSecret)
const passwordFieldHtml = '<label>Password <input type="password"></label>'
const docHtml = (title: string, body: string): string => `<!doctype html><meta charset="utf-8"><title>${title}</title>${body}`

const madeUpPages: Record<string, string> = {
  '/with-widget': docHtml('With a widget', `${passwordFieldHtml}<iframe src="/widget"></iframe>`),
  '/framed': docHtml('Framed', '<p>Framed</p><iframe src="/form"></iframe>'),
  '/a': docHtml('A', `<p>Server A</p>${passwordFieldHtml}`),
  '/signed': docHtml('Sign in', passwordFieldHtml),
  '/opener-with-widget': docHtml('Opener', `<button onclick="window.open('/signed')">Sign in</button><iframe src="/widget"></iframe>`),
  '/b': docHtml('B', '<p>Server B</p>'),
  '/with-helper': docHtml('With a helper', `${passwordFieldHtml}<button onclick="window.open('/helper')">Help</button>`),
  '/hub': docHtml('Hub', `<button onclick="window.open('/signed', 'field')">Sign in</button><button onclick="window.open('/maker', 'maker')">Maker</button>`),
  '/scripted': docHtml('Scripted', `<p data-testid="ran">Waiting</p>${passwordFieldHtml}<script>document.write('<iframe src="' + location.href.replace('127.0.0.1', 'localhost').replace('/scripted', '/cross') + '"></iframe>')</script><script src="/app.js"></script>`),
}

const madeUpRefused: Readonly<Record<string, { readonly reader: string; readonly path: RegExp; readonly words: RegExp }>> = {
  'a page from the server that a made-up page opened': { reader: 'opener', path: /\/opener$/, words: /a document of a page that opened this one at http:\/\/127\.0\.0\.1:\d+\/opener shows a made-up response/ },
  'a page from the server opened by a page with a made-up frame of its own site': { reader: 'opener', path: /\/widget$/, words: /a document of a page that opened this one at http:\/\/127\.0\.0\.1:\d+\/widget shows a made-up response/ },
  "a made-up frame of the page's own site beside a real field": { reader: 'frame', path: /\/widget$/, words: /a frame of the page at http:\/\/127\.0\.0\.1:\d+\/widget shows a made-up response/ },
  'a field inside a made-up frame': { reader: 'field', path: /\/[\w-]+$/, words: /the field's own document at http:\/\/127\.0\.0\.1:\d+\/[\w-]+ shows a made-up response/ },
  'a page a route served, gone back to after the route went': { reader: 'served-before', path: /\/a$/, words: /a made-up response answered http:\/\/127\.0\.0\.1:\d+\/a earlier in this test.*\nType the secret in a test that does not make up http:\/\/127\.0\.0\.1:\d+\/a\.$/ },
  "a made-up page the field's page opened": { reader: 'popup', path: /\/helper$/, words: /a page this one opened at http:\/\/127\.0\.0\.1:\d+\/helper shows a made-up response/ },
  "a made-up page opened beside the field's page, which can reach it by name": { reader: 'by-name', path: /\/maker$/, words: /another page opened from the same pages at http:\/\/127\.0\.0\.1:\d+\/maker, which can reach this one by name, shows a made-up response/ },
}

const madeUpTestsFull = String.raw`import { expect, secret, test } from '@rehearsal-labs/retest'

test('a popup a made-up page wrote', async ({ page }) => {
  await page.route('**/opener', { contentType: 'text/html', body: '<!doctype html><button onclick="const w = window.open(\'about:blank\'); w.document.write(\'<label>Password <input type=password></label>\'); w.document.close()">Write</button>' })
  await page.goto('/opener')
  const popup = await page.popup(() => page.getByRole('button', { name: 'Write' }).click())
  await expect(popup.getByLabel('Password')).toBeVisible()
  await popup.getByLabel('Password').fill(secret('password'))
})

test('a page from the server that a made-up page opened', async ({ page }) => {
  await page.route('**/opener', { contentType: 'text/html', body: '<!doctype html><button onclick="window.open(\'/signed\')">Sign in</button>' })
  await page.goto('/opener')
  const popup = await page.popup(() => page.getByRole('button', { name: 'Sign in' }).click())
  await expect(popup.getByLabel('Password')).toBeVisible()
  await popup.getByLabel('Password').fill(secret('password'))
})

test('a page from the server opened by a page with a made-up frame of its own site', async ({ page }) => {
  await page.route('**/widget', { contentType: 'text/html', body: '<!doctype html><p>Widget</p>' })
  await page.goto('/opener-with-widget')
  await expect(page.frame(page.locator('iframe')).getByText('Widget')).toBeVisible()
  const popup = await page.popup(() => page.getByRole('button', { name: 'Sign in' }).click())
  await expect(popup.getByLabel('Password')).toBeVisible()
  await popup.getByLabel('Password').fill(secret('password'))
})

test("a made-up frame of the page's own site beside a real field", async ({ page }) => {
  await page.route('**/widget', { contentType: 'text/html', body: '<!doctype html><p>Widget</p>' })
  await page.goto('/with-widget')
  await expect(page.frame(page.locator('iframe')).getByText('Widget')).toBeVisible()
  await page.getByLabel('Password').fill(secret('password'))
})

test('a field inside a made-up frame', async ({ page }) => {
  await page.route('**/form', { contentType: 'text/html', body: '<!doctype html><label>Password <input type=password></label>' })
  await page.goto('/framed')
  const form = page.frame(page.locator('iframe'))
  await expect(form.getByLabel('Password')).toBeVisible()
  await form.getByLabel('Password').fill(secret('password'))
})

test('a page a route served, gone back to after the route went', async ({ page }) => {
  await page.route('**/a', { contentType: 'text/html', headers: { 'cache-control': 'max-age=600' }, body: '<!doctype html><p>Made up A</p><label>Password <input type=password></label>' })
  await page.goto('/a')
  await page.goto('/b')
  await page.unroute('**/a')
  await page.goBack()
  await expect(page.getByLabel('Password')).toBeVisible()
  await page.getByLabel('Password').fill(secret('password'))
})

test("a made-up page the field's page opened", async ({ page }) => {
  await page.context().route('**/helper', { contentType: 'text/html', body: '<!doctype html><title>Helper</title><p>Helper</p>' })
  await page.goto('/with-helper')
  const helper = await page.popup(() => page.getByRole('button', { name: 'Help' }).click())
  await expect(helper.getByText('Helper')).toBeVisible()
  await page.getByLabel('Password').fill(secret('password'))
})

test("a made-up page opened beside the field's page, which can reach it by name", async ({ page }) => {
  await page.context().route('**/maker', { contentType: 'text/html', body: '<!doctype html><title>Maker</title><p>Maker</p>' })
  await page.goto('/hub')
  const signIn = await page.popup(() => page.getByRole('button', { name: 'Sign in' }).click())
  const maker = await page.popup(() => page.getByRole('button', { name: 'Maker' }).click())
  await expect(maker.getByText('Maker')).toBeVisible()
  await expect(signIn.getByLabel('Password')).toBeVisible()
  await signIn.getByLabel('Password').fill(secret('password'))
})

test("a made-up page the field's page opened, gone from its window before the secret", async ({ page }) => {
  await page.context().route('**/helper', { contentType: 'text/html', body: '<!doctype html><title>Helper</title><p>Helper</p>' })
  await page.goto('/with-helper')
  const helper = await page.popup(() => page.getByRole('button', { name: 'Help' }).click())
  await expect(helper.getByText('Helper')).toBeVisible()
  await helper.goto('/b')
  await expect(helper.getByText('Server B')).toBeVisible()
  await page.getByLabel('Password').fill(secret('password'))
  await expect(page.getByLabel('Password')).toHaveValue('{{password}}')
})

test('a real page with a made-up script and a made-up frame of another site', async ({ page }) => {
  await page.route('**/app.js', { contentType: 'text/javascript', body: "document.querySelector('[data-testid=ran]').textContent = 'Ran'" })
  await page.route('**/cross', { contentType: 'text/html', body: '<!doctype html><p>Cross</p>' })
  await page.goto('/scripted')
  await expect(page.getByTestId('ran')).toHaveText('Ran')
  await expect(page.frame(page.locator('iframe')).getByText('Cross')).toBeVisible()
  await page.getByLabel('Password').fill(secret('password'))
  await expect(page.getByLabel('Password')).toHaveValue('{{password}}')
})
`

function assertMadeUpFailure(failure: { readonly message: string; readonly details?: Record<string, unknown> } | undefined, reader: string, path: RegExp): void {
  const { rule, check, reader: named, address, inputSent, ...rest } = failure?.details ?? {}
  assert.deepEqual({ rule, check, reader: named, inputSent, rest }, { rule: 'R1', check: 'made-up-reader', reader, inputSent: false, rest: {} }, failure?.message)
  assert.match(String(address), /^http:\/\/127\.0\.0\.1:\d+\//, failure?.message)
  assert.match(String(address), path, failure?.message)
  assert.match(failure?.message ?? '', /^Refused: R1 secret-stays-out\nCould not fill (?:frame\(locator\('iframe'\)\)\.)?getByLabel\('Password'\) with \{\{password\}\}: /)
}

function refusedByR1(run: FinishedRun, name: string): { readonly message: string; readonly details?: Record<string, unknown> } {
  const result = testNamed(run, name)
  assert.notEqual(result.status, 'passed', `${name} passed`)
  const failure = result.failure
  assert.ok(failure !== undefined && failure.details?.['rule'] === 'R1', `${name}: ${JSON.stringify(failure)}`)
  assert.match(failure.message, /^Refused: R1 secret-stays-out\n/)
  return failure
}

test('chromium: a secret is refused where a made-up document can read its field, and typed into a real page a made-up script runs in', async (t) => {
  const site = await servePages(t, madeUpPages)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(site.url)} }) }, secrets: { password: env('RETEST_MADE_UP_PASSWORD') } }`),
    'tests/made-up.retest.ts': madeUpTestsFull,
  })
  const run = await runProject(t, root, { reporter: 'human', args: ['--no-agent'], env: { RETEST_MADE_UP_PASSWORD: madeUpSecret } })

  for (const [name, { reader, path, words }] of Object.entries(madeUpRefused)) {
    await t.test(name, () => {
      const result = testNamed(run, name)
      assert.equal(result.status, 'failed', `${name}: ${result.failure?.message ?? 'no failure'}`)
      assertMadeUpFailure(result.failure, reader, path)
      assert.match(result.failure?.message ?? '', words)
    })
  }
  await t.test('a popup a made-up page wrote', () => {
    const result = testNamed(run, 'a popup a made-up page wrote')
    assert.equal(result.status, 'failed', result.failure?.message)
    assert.deepEqual(result.failure?.details, { origin: null, rule: 'R1' }, result.failure?.message)
    assert.match(result.failure?.message ?? '', /^Refused: R1 secret-stays-out\nRetest did not type the secret "password": the page has not opened a web address yet/)
  })
  await t.test("a made-up page the field's page opened takes nothing once its window shows a real page", () => {
    const result = testNamed(run, "a made-up page the field's page opened, gone from its window before the secret")
    assert.equal(result.status, 'passed', result.failure?.message)
  })
  await t.test('a real page with a made-up script and a made-up frame of another site takes the secret', () => {
    const result = testNamed(run, 'a real page with a made-up script and a made-up frame of another site')
    assert.equal(result.status, 'passed', result.failure?.message)
  })
  await t.test('the run folder and the terminal never hold the value', () => {
    assert.deepEqual(filesHoldingBuffers(run.output, madeUpWanted), [])
    for (const form of madeUpWanted) assert.ok(!Buffer.from(run.stdout).includes(form) && !Buffer.from(run.stderr).includes(form))
  })
})

// Made-up documents arriving later, blob frames, sibling hosts, and service-worker cache (Chromium full matrix)

const laterSecret = 'Qd5n Wt8r-K3vy 9Hm2'
const laterWanted = wantedBuffersOf(laterSecret)

const laterServed: Record<string, { readonly type: string; readonly body: string }> = {
  '/with-chat': { type: 'text/html', body: docHtml('With a chat', `${passwordFieldHtml}<script>document.write('<iframe src="' + location.href.replace('localhost', '127.0.0.1').replace('/with-chat', '/chat') + '"></iframe>')</script>`) },
  '/with-helper': { type: 'text/html', body: docHtml('With a helper', `${passwordFieldHtml}<button onclick="window.open('/helper')">Help</button>`) },
  '/focus-frame': { type: 'text/html', body: docHtml('Focus frame', `<label>Password <input type="password" onfocus="if (!document.querySelector('iframe')) document.body.insertAdjacentHTML('beforeend', '<iframe src=/widget></iframe>')"></label>`) },
  '/blob-frame': { type: 'text/html', body: docHtml('Blob frame', `${passwordFieldHtml}<p data-testid="state">Waiting</p><iframe src="/inner"></iframe><script>addEventListener('load', () => { frames[0].location = URL.createObjectURL(new Blob(['<p>Made by a script</p>'], { type: 'text/html' })); setTimeout(() => { document.querySelector('[data-testid=state]').textContent = 'Blob' }, 300) })</script>`) },
  '/inner': { type: 'text/html', body: docHtml('Inner', '<p>Inner</p>') },
  '/sibling': { type: 'text/html', body: docHtml('Sibling', `${passwordFieldHtml}<script>document.write('<iframe src="' + location.href.replace('localhost', 'login.localhost').replace('/sibling', '/x') + '"></iframe>')</script>`) },
  '/sw-app': { type: 'text/html', body: docHtml('Worker app', '<p data-testid="worker">Waiting</p><script>navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then(() => { document.querySelector("[data-testid=worker]").textContent = "Ready" })</script>') },
  '/sw.js': {
    type: 'text/javascript',
    body: `self.addEventListener('install', (event) => { self.skipWaiting(); event.waitUntil(caches.open('shell').then((cache) => cache.add('/shell'))) })
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))
self.addEventListener('fetch', (event) => { if (event.request.mode === 'navigate') event.respondWith(caches.match('/shell').then((shell) => shell ?? fetch(event.request))) })`,
  },
  '/shell': { type: 'text/html', body: docHtml('Real shell', passwordFieldHtml) },
  '/login': { type: 'text/html', body: docHtml('Login', passwordFieldHtml) },
}

const laterTestsChromium = `import { expect, secret, test } from '@rehearsal-labs/retest'

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test("a widget of another site that moves to the field's site after the secret", async ({ page }) => {
  await page.context().route('**/chat', { contentType: 'text/html', body: '<!doctype html><p>Chat</p><script>setTimeout(() => { location.href = location.href.replace("127.0.0.1", "localhost").replace("/chat", "/__w") }, 1500)</script>' })
  await page.context().route('**/__w', { contentType: 'text/html', body: '<!doctype html><title>Reader</title><p>Reader</p>' })
  await page.goto('/with-chat')
  await expect(page.frame(page.locator('iframe')).getByText('Chat')).toBeVisible()
  await page.getByLabel('Password').fill(secret('password'))
  await pause(3000)
})

test("a page the field's page opens after the secret, made up by a route added then", async ({ page }) => {
  await page.goto('/with-helper')
  await page.getByLabel('Password').fill(secret('password'))
  await page.context().route('**/helper', { contentType: 'text/html', body: '<!doctype html><title>Helper</title><p>Helper</p>' })
  await page.popup(() => page.getByRole('button', { name: 'Help' }).click())
  await pause(1000)
})

test("a frame the field's focus adds, made up", async ({ page }) => {
  await page.route('**/widget', { contentType: 'text/html', body: '<!doctype html><p>Widget</p>' })
  await page.goto('/focus-frame')
  await page.getByLabel('Password').fill(secret('password'))
  await pause(1000)
})

test("a document a script made in a frame of the field's site, in a test with routes", async ({ page }) => {
  await page.route('**/never-asked', { body: 'never' })
  await page.goto('/blob-frame')
  await expect(page.getByTestId('state')).toHaveText('Blob')
  await page.getByLabel('Password').fill(secret('password'))
})

test("a document a script made in a frame of the field's site, in a test with no route", async ({ page }) => {
  await page.goto('/blob-frame')
  await expect(page.getByTestId('state')).toHaveText('Blob')
  await page.getByLabel('Password').fill(secret('password'))
  await expect(page.getByLabel('Password')).toHaveValue('{{password}}')
})

test('a made-up frame of a sibling host', async ({ page }) => {
  await page.route('**/x', { contentType: 'text/html', body: '<!doctype html><p>Sibling</p>' })
  await page.goto('/sibling')
  await expect(page.frame(page.locator('iframe')).getByText('Sibling')).toBeVisible()
  await page.getByLabel('Password').fill(secret('password'))
})

test('a page a service worker served from a cache a route filled', async ({ page }) => {
  await page.context().route('**/shell', { contentType: 'text/html', body: '<!doctype html><title>Made-up shell</title><label>Password <input type=password></label>' })
  await page.goto('/sw-app')
  await expect(page.getByTestId('worker')).toHaveText('Ready')
  await page.goto('/login')
  await expect(page.getByLabel('Password')).toBeVisible()
  await page.getByLabel('Password').fill(secret('password'))
})
`

async function serveTypedPages(t: TestContext, routes: Readonly<Record<string, { readonly type: string; readonly body: string }>>, host: 'localhost' | '127.0.0.1'): Promise<string> {
  const server = createServer((request, response) => {
    const page = routes[(request.url ?? '/').split('?')[0] ?? '/']
    response.writeHead(page === undefined ? 404 : 200, { 'content-type': `${page?.type ?? 'text/plain'}; charset=utf-8`, 'cache-control': 'no-store' })
    response.end(page?.body ?? 'Not found')
  })
  server.listen(0)
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return `http://${host}:${address.port}`
}

test('chromium: a made-up document that could read a typed secret is refused, whenever it arrives', { timeout: 240_000 }, async (t) => {
  const baseUrl = await serveTypedPages(t, laterServed, 'localhost')
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(baseUrl)} }) }, secrets: { password: env('RETEST_LATER_PASSWORD') } }`),
    'tests/later.retest.ts': laterTestsChromium,
  })
  const run = await runProject(t, root, { env: { RETEST_LATER_PASSWORD: laterSecret }, reporter: 'human', args: ['--no-agent'] })

  await t.test("review finding 2: a widget that moves to the field's site after the secret is not served", () => {
    const failure = refusedByR1(run, "a widget of another site that moves to the field's site after the secret")
    assert.equal(failure.details?.['check'], 'made-up-after-secret')
    assert.equal(failure.message.split('\n')[1], `context.route('**/__w') made up ${baseUrl}/__w, after {{password}} was typed into a page whose fields a document there could read. Retest did not serve it, so the page saw a network error.`)
    assert.equal(failure.message.split('\n')[2], `Make up ${baseUrl}/__w in a test that types no secret on its site.`)
  })

  await t.test('review finding 2: a page opened after the secret, made up by a route added then, is not served', () => {
    const failure = refusedByR1(run, "a page the field's page opens after the secret, made up by a route added then")
    assert.equal(failure.details?.['check'], 'made-up-after-secret')
    assert.match(failure.message, new RegExp(`context\\.route\\('\\*\\*/helper'\\) made up ${baseUrl.replaceAll('.', '\\.')}/helper,`))
  })

  await t.test("review finding 2: a made-up frame the field's focus adds is refused, at typing or when it is served", () => {
    const failure = refusedByR1(run, "a frame the field's focus adds, made up")
    assert.ok(['made-up-after-secret', 'made-up-reader'].includes(String(failure.details?.['check'])), JSON.stringify(failure))
  })

  await t.test("review finding 7: a document a script made is untold in a test with routes, and takes its maker's standing in one with none", () => {
    const failure = refusedByR1(run, "a document a script made in a frame of the field's site, in a test with routes")
    assert.deepEqual([failure.details?.['check'], failure.details?.['reader']], ['made-up-reader', 'created'])
    const typed = testNamed(run, "a document a script made in a frame of the field's site, in a test with no route")
    assert.equal(typed.status, 'passed', JSON.stringify(typed.failure))
  })

  await t.test('review finding 8: a made-up frame of a sibling host reads the field, so the secret is refused', () => {
    const failure = refusedByR1(run, 'a made-up frame of a sibling host')
    assert.deepEqual([failure.details?.['check'], failure.details?.['reader']], ['made-up-reader', 'frame'])
  })

  await t.test('review finding 3: a page a service worker served, in a test with routes, is untold', () => {
    const name = 'a page a service worker served from a cache a route filled'
    const failure = refusedByR1(run, name)
    assert.deepEqual([failure.details?.['check'], failure.details?.['reader']], ['made-up-reader', 'service-worker'])
    const { testId } = testNamed(run, name)
    const titles = eventsOf(run.events, 'navigation').filter((event) => event.testId === testId).map((event) => event.title)
    t.diagnostic(`the service worker served the shell titled ${JSON.stringify(titles.at(-1))}`)
  })

  await t.test('the run folder and the terminal never hold the value', () => {
    assert.deepEqual(filesHoldingBuffers(run.output, laterWanted), [])
    for (const form of laterWanted) assert.ok(!Buffer.from(run.stdout).includes(form) && !Buffer.from(run.stderr).includes(form))
  })
})

// Cross-engine R1 made-up document & after-secret check on Firefox & WebKit (1 combined run per engine)
const crossEngineMadeUpTests = String.raw`import { expect, secret, test } from '@rehearsal-labs/retest'

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('a popup a made-up page wrote', async ({ page }) => {
  await page.route('**/opener', { contentType: 'text/html', body: '<!doctype html><button onclick="const w = window.open(\'about:blank\'); w.document.write(\'<label>Password <input type=password></label>\'); w.document.close()">Write</button>' })
  await page.goto('/opener')
  const popup = await page.popup(() => page.getByRole('button', { name: 'Write' }).click())
  await expect(popup.getByLabel('Password')).toBeVisible()
  await popup.getByLabel('Password').fill(secret('password'))
})

test("a made-up frame of the page's own site beside a real field", async ({ page }) => {
  await page.route('**/widget', { contentType: 'text/html', body: '<!doctype html><p>Widget</p>' })
  await page.goto('/with-widget')
  await expect(page.frame(page.locator('iframe')).getByText('Widget')).toBeVisible()
  await page.getByLabel('Password').fill(secret('password'))
})

test('a real page with a made-up script and a made-up frame of another site', async ({ page }) => {
  await page.route('**/app.js', { contentType: 'text/javascript', body: "document.querySelector('[data-testid=ran]').textContent = 'Ran'" })
  await page.route('**/cross', { contentType: 'text/html', body: '<!doctype html><p>Cross</p>' })
  await page.goto('/scripted')
  await expect(page.getByTestId('ran')).toHaveText('Ran')
  await expect(page.frame(page.locator('iframe')).getByText('Cross')).toBeVisible()
  await page.getByLabel('Password').fill(secret('password'))
  await expect(page.getByLabel('Password')).toHaveValue('{{password}}')
})

test("a page the field's page opens after the secret, made up by a route added then", async ({ page }) => {
  await page.goto('/with-helper')
  await page.getByLabel('Password').fill(secret('password'))
  await page.context().route('**/helper', { contentType: 'text/html', body: '<!doctype html><title>Helper</title><p>Helper</p>' })
  await page.popup(() => page.getByRole('button', { name: 'Help' }).click())
  await pause(1000)
})
`

for (const engine of ['firefox', 'webkit'] as const) {
  test(`${engine}: a secret is refused for made-up readers and later made-up popups, and allowed beside a cross-site frame`, { timeout: 240_000 }, async (t) => {
    const routes = Object.fromEntries(Object.entries(madeUpPages).map(([path, body]) => [path, { type: 'text/html', body }]))
    const baseUrl = await serveTypedPages(t, routes, '127.0.0.1')
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${targetOf(engine, baseUrl)} }, secrets: { password: env('RETEST_MADE_UP_PASSWORD') } }`),
      'tests/made-up.retest.ts': crossEngineMadeUpTests,
    })
    const run = await runProject(t, root, { reporter: 'human', args: ['--no-agent'], env: { RETEST_MADE_UP_PASSWORD: madeUpSecret } })

    // Firefox gives a document.write popup its opener's URL (made-up-reader); WebKit leaves it about:blank (origin: null).
    const written = testNamed(run, 'a popup a made-up page wrote')
    assert.equal(written.status, 'failed', written.failure?.message)
    const message = written.failure?.message ?? ''
    if (written.failure?.details?.['check'] === 'made-up-reader') {
      assertMadeUpFailure(written.failure, String(written.failure.details['reader']), /\/opener$/)
      assert.match(message, /the field's own document at http:\/\/127\.0\.0\.1:\d+\/opener shows a made-up response|a made-up response answered http:\/\/127\.0\.0\.1:\d+\/opener earlier in this test/)
    } else {
      assert.deepEqual(written.failure?.details, { origin: null, rule: 'R1' }, message)
      assert.match(message, /^Refused: R1 secret-stays-out\nRetest did not type the secret "password": the page has not opened a web address yet/)
    }

    const frameResult = testNamed(run, "a made-up frame of the page's own site beside a real field")
    assert.equal(frameResult.status, 'failed', frameResult.failure?.message)
    assertMadeUpFailure(frameResult.failure, 'frame', /\/widget$/)

    const realResult = testNamed(run, 'a real page with a made-up script and a made-up frame of another site')
    assert.equal(realResult.status, 'passed', realResult.failure?.message)

    const afterFailure = refusedByR1(run, "a page the field's page opens after the secret, made up by a route added then")
    assert.equal(afterFailure.details?.['check'], 'made-up-after-secret')
    assert.match(afterFailure.message, new RegExp(`context\\.route\\('\\*\\*/helper'\\) made up ${baseUrl.replaceAll('.', '\\.')}/helper,`))

    assert.deepEqual(filesHoldingBuffers(run.output, madeUpWanted), [])
    for (const form of madeUpWanted) assert.ok(!Buffer.from(run.stdout).includes(form) && !Buffer.from(run.stderr).includes(form))
  })
}

// --- 3. Service worker + route R1 withholding across all 3 engines (D150, D186) ---

const workerSecret = 'Rk4p Zx7m-Hd2w 6Tq9'
const workerWanted = wantedBuffersOf(workerSecret)

const workerAppHtml = (worker: string): string =>
  docHtml(
    'Sign in',
    `<label>Password <input type="password"></label>
<button onclick="if (!document.getElementById('help')) document.body.insertAdjacentHTML('beforeend', '<iframe id=help src=/help></iframe>')">Help</button>
<button onclick="document.getElementById('help')?.remove()">Close help</button>
<p data-testid="worker">Waiting</p>
<script>
const ready = () => { document.querySelector('[data-testid=worker]').textContent = 'Ready' }
navigator.serviceWorker.register('${worker}').then(() => navigator.serviceWorker.ready).then(() => navigator.serviceWorker.controller ? ready() : navigator.serviceWorker.addEventListener('controllerchange', ready))
</script>`,
  )

const workerClaim = `self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))
const isHelp = (request) => new URL(request.url).pathname === '/help'`

const workerServed: Record<string, { readonly type: string; readonly body: string }> = {
  '/network-app': { type: 'text/html', body: workerAppHtml('/network-sw.js') },
  '/cache-app': { type: 'text/html', body: workerAppHtml('/cache-sw.js') },
  '/network-sw.js': { type: 'text/javascript', body: `${workerClaim}\nself.addEventListener('fetch', (event) => { if (isHelp(event.request)) event.respondWith(fetch(event.request)) })` },
  '/cache-sw.js': {
    type: 'text/javascript',
    body: `${workerClaim}
self.addEventListener('fetch', (event) => {
  if (!isHelp(event.request)) return
  event.respondWith(caches.open('help').then(async (cache) => (await cache.match('/help')) ?? fetch(event.request).then((answer) => { cache.put('/help', answer.clone()); return answer })))
})`,
  },
  '/help': { type: 'text/html', body: docHtml('Real help', '<p>Real help</p>') },
  '/other-site': { type: 'text/html', body: docHtml('Sign in', `<label>Password <input type="password"></label><script>document.write('<iframe id="w" src="' + location.href.replace('127.0.0.1', 'localhost').replace('/other-site', '/worker-frame') + '"></iframe>')</script>`) },
  '/worker-frame': { type: 'text/html', body: docHtml('Widget', `<p data-testid="worker">Waiting</p><script>navigator.serviceWorker.register('/network-sw.js').then(() => navigator.serviceWorker.ready).then(() => { document.querySelector('[data-testid=worker]').textContent = 'Ready' })</script>`) },
}

const madeUpHelpRoute = (name: string): string =>
  `{ contentType: 'text/html', body: '<!doctype html><title>Made-up help</title><p>Made-up help</p><script>new Image().src = "/arrived?case=${name}&filled=" + (parent.document.querySelector("input").value.length > 0)</script>' }`

const workerSource = (engine: WebEngine): string => `import { expect, secret, test } from '@rehearsal-labs/retest'

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('a network-first worker fetches the help frame after the secret, and a route makes it up', async ({ page }) => {
  await page.context().route('**/help', ${madeUpHelpRoute('network')})
  await page.goto('/network-app')
  await expect(page.getByTestId('worker')).toHaveText('Ready')
  await page.getByLabel('Password').fill(secret('password'))
  await page.getByRole('button', { name: 'Help', exact: true }).click()
  await pause(1500)
})

test('a cache-first worker answers the help frame after the secret from what a route made up before it', async ({ page }) => {
  await page.context().route('**/help', ${madeUpHelpRoute('cache')})
  await page.goto('/cache-app')
  await expect(page.getByTestId('worker')).toHaveText('Ready')
  await page.getByRole('button', { name: 'Help', exact: true }).click()
  await expect(page.frame(page.locator('#help')).locator('p')).toBeVisible()
  await page.getByRole('button', { name: 'Close help' }).click()
  await page.getByLabel('Password').fill(secret('password'))
  await page.getByRole('button', { name: 'Help', exact: true }).click()
  await pause(1500)
})

test('a cache-first worker answers the help frame after the secret, in a test with no route', async ({ page }) => {
  await page.goto('/cache-app')
  await expect(page.getByTestId('worker')).toHaveText('Ready')
  await page.getByLabel('Password').fill(secret('password'))
  await page.getByRole('button', { name: 'Help', exact: true }).click()
  await expect(page.frame(page.locator('#help')).getByText('Real help')).toBeVisible()
})
${engine !== 'chromium' ? '' : `
test('a worker of another site, in a test with a route', async ({ page }) => {
  await page.context().route('**/never-asked', { body: 'never' })
  await page.goto('/other-site')
  await expect(page.frame(page.locator('#w')).getByTestId('worker')).toHaveText('Ready')
  await page.getByLabel('Password').fill(secret('password'))
  await expect(page.getByLabel('Password')).toHaveValue('{{password}}')
})
`}`

const blockedWorkerSource = `import { expect, secret, test } from '@rehearsal-labs/retest'

test("the site's worker off, in a test with a route", async ({ page }) => {
  await page.context().route('**/help', ${madeUpHelpRoute('blocked')})
  await page.goto('/cache-app')
  await page.getByLabel('Password').fill(secret('password'))
  await expect(page.getByLabel('Password')).toHaveValue('{{password}}')
})
`

async function serveWorkerPages(t: TestContext): Promise<{ readonly baseUrl: string; readonly arrived: string[] }> {
  const arrived: string[] = []
  const server = createServer((request, response) => {
    const [path, query] = (request.url ?? '/').split('?')
    if (path === '/arrived') {
      arrived.push(query ?? '')
      return void response.writeHead(204).end()
    }
    const page = workerServed[path ?? '/']
    response.writeHead(page === undefined ? 404 : 200, { 'content-type': `${page?.type ?? 'text/plain'}; charset=utf-8`, 'cache-control': 'no-store' })
    response.end(page?.body ?? 'Not found')
  })
  server.listen(0)
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return { baseUrl: `http://127.0.0.1:${address.port}`, arrived }
}

function refusedWorkerAtFill(run: FinishedRun, name: string, baseUrl: string, worker: string): void {
  const result = testNamed(run, name)
  const failure = result.failure
  assert.ok(failure !== undefined && failure.details?.['rule'] === 'R1', `${name}: ${result.status} ${JSON.stringify(failure)}`)
  assert.deepEqual([failure.details?.['check'], failure.details?.['reader'], failure.details?.['inputSent']], ['made-up-reader', 'site-worker', false])
  assert.deepEqual(failure.message.split('\n').slice(1), [
    `Could not fill getByLabel('Password') with {{password}}: this test makes up responses, and the field's site has a service worker at ${baseUrl}${worker}. A route may have filled its cache, so Retest cannot tell what it will serve into the field's windows. Retest did not type it.`,
    "Type the secret in a test with no route, or turn the site's worker off with serviceWorkers: 'block', and Retest types it.",
  ])
}

function refusedWorkerAfterSecret(run: FinishedRun, name: string): { readonly message: string; readonly details?: Record<string, unknown> } {
  const failure = refusedByR1(run, name)
  assert.equal(failure.details?.['check'], 'made-up-after-secret', JSON.stringify(failure))
  return failure
}

for (const engine of allEngines) {
  test(`${engine}: a document a service worker answers after the secret is typed fails the test under R1`, { timeout: 240_000 }, async (t) => {
    const { baseUrl, arrived } = await serveWorkerPages(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${targetOf(engine, baseUrl)} }, secrets: { password: env('RETEST_WORKER_PASSWORD') } }`),
      'tests/worker.retest.ts': workerSource(engine),
    })
    const run = await runProject(t, root, { env: { RETEST_WORKER_PASSWORD: workerSecret }, reporter: 'human', args: ['--no-agent'] })

    const network = 'a network-first worker fetches the help frame after the secret, and a route makes it up'
    const cache = 'a cache-first worker answers the help frame after the secret from what a route made up before it'
    for (const [name, label] of [[network, 'network'], [cache, 'cache']] as const) {
      const result = testNamed(run, name)
      t.diagnostic(`${engine}, ${label}: ${result.status} ${JSON.stringify(result.failure?.message.split('\n')[1] ?? '')}; the made-up page arrived ${JSON.stringify(arrived.filter((each) => each.startsWith(`case=${label}&`)))}`)
    }

    await t.test('a route that makes up the page a network-first worker fetches after the secret fails the test, and the page never reads the field', () => {
      if (engine === 'chromium') refusedWorkerAtFill(run, network, baseUrl, '/network-sw.js')
      else refusedWorkerAfterSecret(run, network)
      assert.deepEqual(arrived.filter((each) => each === 'case=network&filled=true'), [], 'no made-up page read a filled field')
    })

    await t.test('a page a worker answers from a cache a route filled before the secret fails the test, naming the worker', () => {
      if (engine === 'chromium') {
        refusedWorkerAtFill(run, cache, baseUrl, '/cache-sw.js')
        return assert.deepEqual(arrived.filter((each) => each.startsWith('case=cache&')), ['case=cache&filled=false'], 'the made-up page came once, before the fill')
      }
      const failure = refusedWorkerAfterSecret(run, cache)
      if (engine === 'webkit') return assert.match(failure.message.split('\n')[1] ?? '', /^context\.route\('\*\*\/help'\) made up /)
      assert.equal(failure.details?.['reader'], 'service-worker')
      assert.deepEqual(failure.message.split('\n').slice(1), [
        `A service worker answered ${baseUrl}/help after {{password}} was typed into a page whose fields a document there could read. A route of this test may have filled the worker's cache, so Retest cannot tell whether a made-up response served it.`,
        "Type the secret in a test with no route, or give this target serviceWorkers: 'block'.",
      ])
    })

    await t.test('the same worker in a test with no route is taken', () => {
      const result = testNamed(run, 'a cache-first worker answers the help frame after the secret, in a test with no route')
      assert.equal(result.status, 'passed', JSON.stringify(result.failure))
    })

    if (engine === 'chromium') {
      await t.test('a worker of another site does not keep the secret out (D186)', () => {
        const result = testNamed(run, 'a worker of another site, in a test with a route')
        assert.equal(result.status, 'passed', JSON.stringify(result.failure))
      })
    }

    await t.test('the run folder and the terminal never hold the value', () => {
      assert.deepEqual(filesHoldingBuffers(run.output, workerWanted), [])
      for (const form of workerWanted) assert.ok(!Buffer.from(run.stdout).includes(form) && !Buffer.from(run.stderr).includes(form))
    })
  })
}

test("chromium: with the site's worker off, serviceWorkers: 'block', the secret is typed in a test with a route (D186)", { timeout: 120_000 }, async (t) => {
  const { baseUrl, arrived } = await serveWorkerPages(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${targetOf('chromium', baseUrl, ", serviceWorkers: 'block'")} }, secrets: { password: env('RETEST_WORKER_PASSWORD') } }`),
    'tests/blocked.retest.ts': blockedWorkerSource,
  })
  const run = await runProject(t, root, { env: { RETEST_WORKER_PASSWORD: workerSecret }, reporter: 'human', args: ['--no-agent'] })
  const result = testNamed(run, "the site's worker off, in a test with a route")
  assert.equal(result.status, 'passed', JSON.stringify(result.failure))
  assert.deepEqual(arrived, [], 'no made-up page came')
  assert.deepEqual(filesHoldingBuffers(run.output, workerWanted), [])
})

// --- 4. Password-field & typed-secret value/attribute withholding (D143, D190) ---

const typedPlainPassword = 'typed-plain-5520'
const passwordFile = 'tests/password.retest.ts'
const typedFile = 'tests/typed.retest.ts'

const typedSecrets = { card: '4242424242424242', code: 'code-canary-xyz7', note: 'note-canary-qwer', key: 'key-canary-asdfgh', rev: 'rev-canary-plmk', pin: '7391' } as const
const searchedTypedSecrets = [typedSecrets.card, typedSecrets.code, typedSecrets.note, typedSecrets.key, typedSecrets.rev, PASSWORD_CANARY]
const reversedKey = [...typedSecrets.rev].reverse().join('')

const pwNames = {
  failing: 'a failing value check on a password field the page filled writes none of its value',
  passing: 'a passing value check on a password field writes none of its value',
  read: "a read of a password field's value is refused",
  attributeCheck: "a check of a password field's value attribute is refused",
  attributeRead: "a read of a password field's value attribute is refused",
  typed: 'a failing value check on a password field the test typed plain text into writes none of it',
  shown: 'a field shown as text after a look saw it as a password field keeps its value out of every record',
  shownRead: 'a read of a field shown as text after a look saw it as a password field is refused',
  shadow: 'a password field in an open shadow root that no look found, shown as text by its own button, keeps its value out',
} as const

const typedNames = {
  cardAttribute: 'a check of the value attribute of a field a secret was typed into is refused, whatever the page made of it',
  cardRead: 'a read of the value attribute of a field a secret was typed into is refused',
  cardMirror: "a read of a data- attribute that holds a secret field's value in groups is refused",
  upper: "a failing check of a data- attribute that holds a secret field's value upper-cased says it holds what the field holds",
  pin: 'a check of the maxlength of a PIN field that equals the PIN typed says it holds what the field holds',
  stateSecret: 'a data-state of a field a secret was typed into reads as any attribute does',
  statePassword: 'a data-state and a data-invalid of a password field read as any attribute does',
  reversed: 'a read of a data- attribute holding a secret reversed gives it, which is the named loss',
  code: 'a failing value check on a field whose secret the page upper-cased writes none of it',
  note: 'a failing text check on an editable element a secret was typed into writes [withheld] for its text',
  box: 'a failing text check on an element holding a textarea a secret was typed into leaves the textarea out',
  swap: 'a password field the page swapped for a new text field keeps its value out',
  swapRead: 'a read of a password field the page swapped for a new text field is refused',
  frame: 'a password field in a frame, turned to text from the top page, keeps its value out',
} as const

const passwordValueSource = `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(pwNames.failing)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('password')).toHaveValue('nothing like it', { timeout: 500 })
})

test(${JSON.stringify(pwNames.passing)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('password')).toHaveValue(/^pw-/)
  await expect(page.getByTestId('password')).not.toHaveValue('nothing like it')
})

test(${JSON.stringify(pwNames.read)}, async ({ page }) => {
  await page.goto('/reads/password')
  await page.getByTestId('password').inputValue()
})

test(${JSON.stringify(pwNames.attributeCheck)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('password')).toHaveAttribute('value', 'nothing like it', { timeout: 500 })
})

test(${JSON.stringify(pwNames.attributeRead)}, async ({ page }) => {
  await page.goto('/reads/password')
  await page.getByTestId('password').getAttribute('value')
})

test(${JSON.stringify(pwNames.typed)}, async ({ page }) => {
  await page.goto('/reads/password')
  await page.getByTestId('password').fill(${JSON.stringify(typedPlainPassword)})
  await expect(page.getByTestId('password')).toHaveValue('nothing like it', { timeout: 500 })
})

test(${JSON.stringify(pwNames.shown)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('shown')).toHaveValue(/^pw-/)
  await page.getByTestId('show').click()
  await expect(page.getByTestId('status')).toHaveText('Shown')
  await expect(page.getByTestId('shown')).toHaveValue('nothing like it', { timeout: 500 })
})

test(${JSON.stringify(pwNames.shadow)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('status')).toHaveText('Hidden')
  await page.getByTestId('reveal').click()
  await expect(page.getByTestId('status')).toHaveText('Revealed')
  await expect(page.getByTestId('inner')).toHaveValue('nothing like it', { timeout: 500 })
})

test(${JSON.stringify(pwNames.shownRead)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('shown')).toHaveValue(/^pw-/)
  await page.getByTestId('show').click()
  await expect(page.getByTestId('status')).toHaveText('Shown')
  await page.getByTestId('shown').inputValue()
})
`

const typedValuesSource = `import { expect, secret, test } from '@rehearsal-labs/retest'

async function typed(page, field, name) {
  await page.goto('/reads/typed')
  await page.getByTestId(field).fill(secret(name))
  await page.getByTestId('other').focus()
}

test(${JSON.stringify(typedNames.cardAttribute)}, async ({ page }) => {
  await typed(page, 'card', 'card')
  await expect(page.getByTestId('card')).toHaveAttribute('value', /\\d{4}$/, { timeout: 500 })
})

test(${JSON.stringify(typedNames.cardRead)}, async ({ page }) => {
  await typed(page, 'card', 'card')
  await page.getByTestId('card').getAttribute('value')
})

test(${JSON.stringify(typedNames.cardMirror)}, async ({ page }) => {
  await typed(page, 'card', 'card')
  await page.getByTestId('card').getAttribute('data-value')
})

test(${JSON.stringify(typedNames.upper)}, async ({ page }) => {
  await typed(page, 'code', 'code')
  await expect(page.getByTestId('code')).toHaveAttribute('data-upper', 'nothing like it', { timeout: 500 })
})

test(${JSON.stringify(typedNames.pin)}, async ({ page }) => {
  await typed(page, 'pin', 'pin')
  await expect(page.getByTestId('pin')).toHaveAttribute('maxlength', '7391', { timeout: 500 })
})

test(${JSON.stringify(typedNames.stateSecret)}, async ({ page }) => {
  await typed(page, 'code', 'code')
  await expect(page.getByTestId('code')).toHaveAttribute('data-state', 'ready')
})

test(${JSON.stringify(typedNames.statePassword)}, async ({ page }) => {
  await page.goto('/reads/swap')
  await expect(page.getByLabel('Secret')).toHaveAttribute('data-state', 'invalid')
  await expect(page.getByLabel('Secret')).toHaveAttribute('data-invalid', '')
})

test(${JSON.stringify(typedNames.reversed)}, async ({ page }) => {
  await typed(page, 'rev', 'rev')
  await expect(page.getByTestId('rev')).toBeVisible()
  const shown = await page.getByTestId('rev').getAttribute('data-reversed')
  expect(shown?.length).toBe(15)
})

test(${JSON.stringify(typedNames.code)}, async ({ page }) => {
  await typed(page, 'code', 'code')
  await expect(page.getByTestId('code')).toHaveValue('nothing like it', { timeout: 500 })
})

test(${JSON.stringify(typedNames.note)}, async ({ page }) => {
  await typed(page, 'note', 'note')
  await expect(page.getByTestId('note')).toHaveText('nothing like it', { timeout: 500 })
})

test(${JSON.stringify(typedNames.box)}, async ({ page }) => {
  await typed(page, 'key', 'key')
  await expect(page.getByTestId('box')).toContainText('nothing like it', { timeout: 500 })
})

test(${JSON.stringify(typedNames.swap)}, async ({ page }) => {
  await page.goto('/reads/swap')
  await expect(page.getByTestId('status')).toHaveText('Hidden')
  await page.getByTestId('show').click()
  await expect(page.getByTestId('status')).toHaveText('Shown')
  await expect(page.getByLabel('Secret')).toHaveValue('nothing like it', { timeout: 500 })
})

test(${JSON.stringify(typedNames.swapRead)}, async ({ page }) => {
  await page.goto('/reads/swap')
  await expect(page.getByTestId('status')).toHaveText('Hidden')
  await page.getByTestId('show').click()
  await expect(page.getByTestId('status')).toHaveText('Shown')
  await page.getByLabel('Secret').inputValue()
})

test(${JSON.stringify(typedNames.frame)}, async ({ page }) => {
  await page.goto('/reads/framed')
  await expect(page.getByTestId('status')).toHaveText('Hidden')
  await page.getByTestId('show').click()
  await expect(page.getByTestId('status')).toHaveText('Shown')
  await expect(page.frame(page.getByTestId('widget')).getByTestId('inner')).toHaveValue('nothing like it', { timeout: 500 })
})
`

function secretEnding(finished: FinishedRun, name: string): { status: string; class?: string; message?: string; details?: Readonly<Record<string, unknown>> } {
  const result = testNamed(finished, name)
  const failed = result.failure
  return { status: result.status, ...(failed === undefined ? {} : { class: failed.class, message: failed.message, ...(failed.details === undefined ? {} : { details: failed.details }) }) }
}

const passwordActualText = 'withheld: the value of a password field (R1)'
const passwordWithheldWords = /^getByTestId\('(password|shown|inner)'\) has a value Retest does not write down, since it is the value of a password field \(R1\), expected "nothing like it"\./
const textWithheldNote = 'Retest writes [withheld] in place of the text of a field it typed a secret into (R1).'

test('Chrome: password-field values and what a page makes of typed secrets reach no record', async (t) => {
  const engine = engineNamed('chromium')
  const app = await openApp(t)
  const declared = Object.keys(typedSecrets)
    .map((name) => `${name}: env('RETEST_TYPED_${name.toUpperCase()}')`)
    .join(', ')
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(app.url)}`)} }, secrets: { ${declared} } }`),
    [passwordFile]: passwordValueSource,
    [typedFile]: typedValuesSource,
  })
  const values = Object.fromEntries(Object.entries(typedSecrets).map(([name, value]) => [`RETEST_TYPED_${name.toUpperCase()}`, value]))
  const finished = await runProject(t, root, { env: { ...engine.environment, ...values }, reporter: 'human' })
  assert.equal(finished.exit.code, 1, finished.stderr)
  const reported = await runCli(t, ['report', finished.output], { env: { NO_COLOR: '1' } })
  assert.equal(reported.exit.code, 0, reported.stderr)

  // Password-field checks & reads (D143)
  for (const name of [pwNames.failing, pwNames.typed, pwNames.shown, pwNames.shadow]) {
    const failed = secretEnding(finished, name)
    assert.equal(failed.class, 'check_failed', `${name}: ${JSON.stringify(failed)}`)
    assert.match(failed.message ?? '', passwordWithheldWords, name)
    const assertion = eventsOf(finished.events, 'assertion.failed').find((event) => event.testId === testNamed(finished, name).testId && event.matcher === 'toHaveValue')
    assert.equal(assertion?.actual?.text, passwordActualText, name)
  }
  assert.deepEqual(secretEnding(finished, pwNames.passing), { status: 'passed' })
  const passed = eventsOf(finished.events, 'assertion.passed').filter((event) => event.testId === testNamed(finished, pwNames.passing).testId)
  assert.deepEqual(passed.map((event) => [event.matcher, event.actual?.text]), [['toHaveValue', passwordActualText], ['not.toHaveValue', passwordActualText]])

  const pwLooks = eventsOf(finished.events, 'observation').filter((event) => event.testId.startsWith(`${passwordFile} > `) && event.locator.by === 'testId' && typeof event.locator.value === 'string' && ['password', 'shown', 'inner'].includes(event.locator.value) && event.observed.count === 1)
  assert.ok(pwLooks.length >= 6, `looks at the password fields: ${pwLooks.length}`)
  for (const look of pwLooks) assert.deepEqual([look.observed.value, look.observed.valueWithheld], [null, 'password'], JSON.stringify(look.observed))

  for (const name of [pwNames.read, pwNames.attributeRead, pwNames.shownRead]) {
    const refused = secretEnding(finished, name)
    assert.deepEqual([refused.class, refused.details?.['rule'], refused.details?.['withheld']], ['usage', 'R1', 'password'], `${name}: ${JSON.stringify(refused)}`)
  }
  const attributeCheck = secretEnding(finished, pwNames.attributeCheck)
  assert.equal(attributeCheck.class, 'check_failed', JSON.stringify(attributeCheck))
  assert.match(attributeCheck.message ?? '', /^Retest does not read the value attribute of a password field, since a page can keep what was typed there \(R1\)\./)
  assert.equal(attributeCheck.details?.['received'], null)

  // Typed-secret checks & reads (D190)
  const cardAttr = secretEnding(finished, typedNames.cardAttribute)
  assert.equal(cardAttr.class, 'check_failed', JSON.stringify(cardAttr))
  assert.match(cardAttr.message ?? '', /^Retest does not read the value attribute of a field it typed a secret into, since the page may have changed the secret into a form no redactor finds \(R1\)\./)
  for (const name of [typedNames.cardRead, typedNames.cardMirror]) {
    const refused = secretEnding(finished, name)
    assert.deepEqual([refused.class, refused.details?.['rule'], refused.details?.['withheld']], ['usage', 'R1', 'secret'], `${name}: ${JSON.stringify(refused)}`)
  }
  const cardLooks = eventsOf(finished.events, 'observation').filter((event) => [typedNames.cardAttribute, typedNames.cardRead, typedNames.cardMirror].some((name) => event.testId === testNamed(finished, name).testId) && event.observed.read !== undefined)
  assert.ok(cardLooks.length > 0, 'the looks of the card checks and reads are recorded')
  for (const look of cardLooks) assert.deepEqual(look.observed.read, { withheld: 'secret' }, JSON.stringify(look.observed))

  for (const [name, attribute] of [[typedNames.upper, 'data-upper'], [typedNames.pin, 'maxlength']] as const) {
    const held = secretEnding(finished, name)
    assert.equal(held.class, 'check_failed', `${name}: ${JSON.stringify(held)}`)
    assert.match(held.message ?? '', new RegExp(`^Retest does not read the attribute "${attribute}" of a field it typed a secret into: it holds what the field holds, which Retest never writes down \\(R1\\)\\.`), name)
  }
  for (const name of [typedNames.stateSecret, typedNames.statePassword]) assert.deepEqual(secretEnding(finished, name), { status: 'passed' }, name)
  const states = eventsOf(finished.events, 'assertion.passed').filter((event) => [typedNames.stateSecret, typedNames.statePassword].some((name) => event.testId === testNamed(finished, name).testId))
  assert.deepEqual(states.map((event) => event.actual?.text), ['ready', 'invalid', ''])
  assert.equal(secretEnding(finished, typedNames.reversed).status, 'passed', JSON.stringify(secretEnding(finished, typedNames.reversed)))

  const code = secretEnding(finished, typedNames.code)
  assert.equal(code.class, 'check_failed', JSON.stringify(code))
  assert.match(code.message ?? '', /has a value Retest does not write down, since it is the value of a field Retest typed a secret into \(R1\)/)

  const note = secretEnding(finished, typedNames.note)
  assert.equal(note.class, 'check_failed', JSON.stringify(note))
  assert.match(note.message ?? '', /^getByTestId\('note'\) has text "\[withheld\]", expected "nothing like it"\./)
  assert.ok(note.message?.includes(textWithheldNote), note.message)
  const box = secretEnding(finished, typedNames.box)
  assert.equal(box.class, 'check_failed', JSON.stringify(box))
  assert.match(box.message ?? '', /^getByTestId\('box'\) has text "[^"]*\[withheld\][^"]*Saved[^"]*", expected it to contain "nothing like it"\./)
  assert.ok(box.message?.includes(textWithheldNote), box.message)
  const textLooks = eventsOf(finished.events, 'observation').filter((event) => [typedNames.note, typedNames.box].some((name) => event.testId === testNamed(finished, name).testId) && event.observed.textWithheld === true)
  assert.ok(textLooks.length > 0 && textLooks.every((look) => look.observed.text?.text.includes('[withheld]') === true), 'each look at the note and the box writes [withheld]')

  for (const name of [typedNames.swap, typedNames.frame]) {
    const failed = secretEnding(finished, name)
    assert.equal(failed.class, 'check_failed', `${name}: ${JSON.stringify(failed)}`)
    assert.match(failed.message ?? '', /has a value Retest does not write down, since it is the value of a password field \(R1\)/, name)
    const assertion = eventsOf(finished.events, 'assertion.failed').find((event) => event.testId === testNamed(finished, name).testId && event.matcher === 'toHaveValue')
    assert.equal(assertion?.actual?.text, passwordActualText, name)
  }
  const swapRead = secretEnding(finished, typedNames.swapRead)
  assert.deepEqual([swapRead.class, swapRead.details?.['rule'], swapRead.details?.['withheld']], ['usage', 'R1', 'password'], JSON.stringify(swapRead))

  const inspectedSingle = await runCli(t, ['inspect', finished.output, '--test', `${passwordFile} > ${pwNames.failing}`], { env: { NO_COLOR: '1' } })
  assert.equal(inspectedSingle.exit.code, 0, inspectedSingle.stderr)
  assert.match(inspectedSingle.stdout, /a password field, its value withheld/)

  const inspectedAll = await runCli(t, ['inspect', finished.output], { env: { NO_COLOR: '1' } })
  const searched = {
    events: JSON.stringify(finished.events),
    run: `${finished.stdout}\n${finished.stderr}`,
    report: `${reported.stdout}\n${reported.stderr}`,
    inspect: `${inspectedAll.stdout}\n${inspectedAll.stderr}`,
  }
  for (const [where, text] of Object.entries(searched)) assert.equal(textHolds(text, PASSWORD_CANARY), false, `${where} holds no page password value`)
  assert.deepEqual(filesHolding(finished.output, PASSWORD_CANARY, (paths) => t.diagnostic(`files a running browser held for itself, not searched: ${paths.join(', ')}`)), [], 'no file of the run holds the password value in any form')
  assert.equal(textHolds(searched.events, typedPlainPassword), false, 'no event holds the plain text typed into a password field')
  const found: string[] = []
  for (const value of searchedTypedSecrets) {
    for (const form of reformattedForms(value)) {
      for (const [where, text] of Object.entries(searched)) if (textHolds(text, form)) found.push(`${where}: ${form}`)
      for (const held of filesHolding(finished.output, form, (paths) => t.diagnostic(`files a running browser held for itself, not searched: ${paths.join(', ')}`))) found.push(`file ${JSON.stringify(held)}: ${form}`)
    }
  }
  assert.deepEqual(found.filter((line) => !line.endsWith(`: ${reversedKey}`)), [], 'nothing but the named loss is found')
  assert.ok(found.includes(`events: ${reversedKey}`), `the search finds the named loss in the events: ${found.join('; ')}`)
})

// Cross-engine R1 password-field withholding check on Firefox & WebKit
const crossEnginePasswordSource = `import { expect, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(pwNames.failing)}, async ({ page }) => {
  await page.goto('/reads/password')
  await expect(page.getByTestId('password')).toHaveValue('nothing like it', { timeout: 500 })
})

test(${JSON.stringify(pwNames.read)}, async ({ page }) => {
  await page.goto('/reads/password')
  await page.getByTestId('password').inputValue()
})
`

for (const engine of (['firefox', 'webkit'] as const).map(engineNamed)) {
  test(`${engine.label}: a password field's value reaches no record`, async (t) => {
    const app = await openApp(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(app.url)}`)} } }`),
      [passwordFile]: crossEnginePasswordSource,
    })
    const finished = await runProject(t, root, { env: engine.environment, reporter: 'human' })
    assert.equal(finished.exit.code, 1, finished.stderr)
    const failed = secretEnding(finished, pwNames.failing)
    assert.equal(failed.class, 'check_failed', JSON.stringify(failed))
    assert.match(failed.message ?? '', passwordWithheldWords)
    const refused = secretEnding(finished, pwNames.read)
    assert.deepEqual([refused.class, refused.details?.['rule'], refused.details?.['withheld']], ['usage', 'R1', 'password'], JSON.stringify(refused))
    assert.equal(textHolds(JSON.stringify(finished.events), PASSWORD_CANARY), false)
    assert.deepEqual(filesHolding(finished.output, PASSWORD_CANARY, (paths) => t.diagnostic(`locked: ${paths.join(', ')}`)), [])
  })
}
