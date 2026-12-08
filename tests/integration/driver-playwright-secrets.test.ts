import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/driver/contract.ts'
import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { servePages } from './browser-harness.ts'
import { serveBrowsersSite } from './browsers-site.ts'
import { configSource, eventsOf, finishRun, runProject, startRun, testNamed, writeProject } from './cli-harness.ts'

// R1 secret-withholding contracts on the Playwright driver:
// 1. Live secret gate across all 3 engines (run folder, terminal, live Playwright/browser profile dirs, HTTP credentials).
// 2. Made-up document readers (full matrix on Chromium + engine-sensitive cross-engine check on Firefox & WebKit).
// 3. Service-worker/route R1 withholding across all 3 engines (each engine takes a distinct code path) + serviceWorkers: 'block'.

const allEngines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']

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
