import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/browser/contract.ts'
import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { configSource, eventsOf, runProject, testNamed, writeProject } from './cli-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// Lane D7, the second review's findings 2, 3, 7 and 8 (D150), R1 on the Playwright driver. A made-up document that
// arrives after the made-up check: from the moment a secret is typed into a page, a route's answer that would bring a
// made-up document of the field's site into the page's group of windows is not served, and the test fails under R1; the
// check is asked again at the moment of typing. A document a service worker answered in a test with routes, and a
// `blob:` document a script made in one, cannot be told from made up. A made-up frame of a sibling host reads the field
// through `document.domain`, so it counts. The app is served at http://localhost so a sibling host exists; a widget of
// another site is at http://127.0.0.1. A real `retest run` per engine; the service worker's case runs on Chromium.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? undefined : "These cases are the Playwright driver's; set RETEST_DRIVER=playwright to run them."
// Made up, with spaces so its encoded forms differ.
const value = 'Qd5n Wt8r-K3vy 9Hm2'

const field = '<label>Password <input type="password"></label>'
const html = (title: string, body: string): string => `<!doctype html><meta charset="utf-8"><title>${title}</title>${body}`

// The pages the app's own server sends, by path, with their content types.
const served: Record<string, { readonly type: string; readonly body: string }> = {
  // A widget of another site, made up in the test, that moves itself to the field's site after a while.
  '/with-chat': { type: 'text/html', body: html('With a chat', `${field}<script>document.write('<iframe src="' + location.href.replace('localhost', '127.0.0.1').replace('/with-chat', '/chat') + '"></iframe>')</script>`) },
  '/with-helper': { type: 'text/html', body: html('With a helper', `${field}<button onclick="window.open('/helper')">Help</button>`) },
  // A field whose focus adds a frame of the field's own site, made up in the test.
  '/focus-frame': { type: 'text/html', body: html('Focus frame', `<label>Password <input type="password" onfocus="if (!document.querySelector('iframe')) document.body.insertAdjacentHTML('beforeend', '<iframe src=/widget></iframe>')"></label>`) },
  // A real frame of the field's own site that the page then fills with a document a script made.
  '/blob-frame': { type: 'text/html', body: html('Blob frame', `${field}<p data-testid="state">Waiting</p><iframe src="/inner"></iframe><script>addEventListener('load', () => { frames[0].location = URL.createObjectURL(new Blob(['<p>Made by a script</p>'], { type: 'text/html' })); setTimeout(() => { document.querySelector('[data-testid=state]').textContent = 'Blob' }, 300) })</script>`) },
  '/inner': { type: 'text/html', body: html('Inner', '<p>Inner</p>') },
  // A frame of a sibling host of the field's, made up in the test.
  '/sibling': { type: 'text/html', body: html('Sibling', `${field}<script>document.write('<iframe src="' + location.href.replace('localhost', 'login.localhost').replace('/sibling', '/x') + '"></iframe>')</script>`) },
  // An app whose service worker serves its shell for every navigation, from its cache.
  '/sw-app': { type: 'text/html', body: html('Worker app', '<p data-testid="worker">Waiting</p><script>navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then(() => { document.querySelector("[data-testid=worker]").textContent = "Ready" })</script>') },
  '/sw.js': {
    type: 'text/javascript',
    body: `self.addEventListener('install', (event) => { self.skipWaiting(); event.waitUntil(caches.open('shell').then((cache) => cache.add('/shell'))) })
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))
self.addEventListener('fetch', (event) => { if (event.request.mode === 'navigate') event.respondWith(caches.match('/shell').then((shell) => shell ?? fetch(event.request))) })`,
  },
  '/shell': { type: 'text/html', body: html('Real shell', field) },
  '/login': { type: 'text/html', body: html('Login', field) },
}

function source(engine: WebEngine): string {
  const worker = engine !== 'chromium' ? '' : `
test('a page a service worker served from a cache a route filled', async ({ page }) => {
  await page.context().route('**/shell', { contentType: 'text/html', body: '<!doctype html><title>Made-up shell</title><label>Password <input type=password></label>' })
  await page.goto('/sw-app')
  await expect(page.getByTestId('worker')).toHaveText('Ready')
  await page.goto('/login')
  await expect(page.getByLabel('Password')).toBeVisible()
  await page.getByLabel('Password').fill(secret('password'))
})
`
  return `import { expect, secret, test } from '@rehearsal-labs/retest'

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)) // the page moves on its own meanwhile

test('a widget of another site that moves to the field\\'s site after the secret', async ({ page }) => {
  await page.context().route('**/chat', { contentType: 'text/html', body: '<!doctype html><p>Chat</p><script>setTimeout(() => { location.href = location.href.replace("127.0.0.1", "localhost").replace("/chat", "/__w") }, 1500)</script>' })
  await page.context().route('**/__w', { contentType: 'text/html', body: '<!doctype html><title>Reader</title><p>Reader</p>' })
  await page.goto('/with-chat')
  await expect(page.frame(page.locator('iframe')).getByText('Chat')).toBeVisible()
  await page.getByLabel('Password').fill(secret('password'))
  await pause(3000)
})

test('a page the field\\'s page opens after the secret, made up by a route added then', async ({ page }) => {
  await page.goto('/with-helper')
  await page.getByLabel('Password').fill(secret('password'))
  await page.context().route('**/helper', { contentType: 'text/html', body: '<!doctype html><title>Helper</title><p>Helper</p>' })
  await page.popup(() => page.getByRole('button', { name: 'Help' }).click())
  await pause(1000)
})

test('a frame the field\\'s focus adds, made up', async ({ page }) => {
  await page.route('**/widget', { contentType: 'text/html', body: '<!doctype html><p>Widget</p>' })
  await page.goto('/focus-frame')
  await page.getByLabel('Password').fill(secret('password'))
  await pause(1000)
})

test('a document a script made in a frame of the field\\'s site, in a test with routes', async ({ page }) => {
  await page.route('**/never-asked', { body: 'never' })
  await page.goto('/blob-frame')
  await expect(page.getByTestId('state')).toHaveText('Blob')
  await page.getByLabel('Password').fill(secret('password'))
})

test('a document a script made in a frame of the field\\'s site, in a test with no route', async ({ page }) => {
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
${worker}`
}

// Every form a value could be written in, and every part of ten characters, as the secret gate searches.
const wanted: readonly Buffer[] = [
  ...[value, encodeURIComponent(value), value.replaceAll(' ', '+'), Buffer.from(value).toString('base64')].map((form) => Buffer.from(form)),
  Buffer.from(value, 'utf16le'),
  ...Array.from({ length: value.length - 9 }, (_, index) => Buffer.from(value.slice(index, index + 10))),
]

function holding(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((path) => {
    const file = join(folder, path)
    return statSync(file).isFile() && wanted.some((form) => readFileSync(file).includes(form))
  })
}

async function serve(t: TestContext): Promise<string> {
  const server = createServer((request, response) => {
    const page = served[(request.url ?? '/').split('?')[0] ?? '/']
    response.writeHead(page === undefined ? 404 : 200, { 'content-type': `${page?.type ?? 'text/plain'}; charset=utf-8`, 'cache-control': 'no-store' })
    response.end(page?.body ?? 'Not found')
  })
  // Every interface, so the browser reaches it as localhost and as 127.0.0.1 alike.
  server.listen(0)
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return `http://localhost:${address.port}`
}

function targetOf(engine: WebEngine, baseUrl: string): string {
  return engine === 'chromium' ? `chrome({ baseUrl: ${JSON.stringify(baseUrl)} })` : `{ browser: '${engine}', baseUrl: ${JSON.stringify(baseUrl)} }`
}

async function laterRun(t: TestContext, engine: WebEngine): Promise<{ run: FinishedRun; baseUrl: string }> {
  const baseUrl = await serve(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${targetOf(engine, baseUrl)} }, secrets: { password: env('RETEST_LATER_PASSWORD') } }`),
    'tests/later.retest.ts': source(engine),
  })
  return { run: await runProject(t, root, { env: { RETEST_LATER_PASSWORD: value }, reporter: 'human', args: ['--no-agent'] }), baseUrl }
}

// The test's failure, refused by R1.
function refusedByR1(run: FinishedRun, name: string): { readonly message: string; readonly details?: Record<string, unknown> } {
  const result = testNamed(run, name)
  assert.notEqual(result.status, 'passed', `${name} passed`)
  const failure = result.failure
  assert.ok(failure !== undefined && failure.details?.['rule'] === 'R1', `${name}: ${JSON.stringify(failure)}`)
  assert.match(failure.message, /^Refused: R1 secret-stays-out\n/)
  return failure
}

for (const engine of engines) {
  test(`${engine}: a made-up document that could read a typed secret is refused, whenever it arrives`, { skip, timeout: 240_000 }, async (t) => {
    const { run, baseUrl } = await laterRun(t, engine)

    await t.test('review finding 2: a widget that moves to the field\'s site after the secret is not served', () => {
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

    await t.test('review finding 2: a made-up frame the field\'s focus adds is refused, at typing or when it is served', () => {
      const failure = refusedByR1(run, "a frame the field's focus adds, made up")
      assert.ok(['made-up-after-secret', 'made-up-reader'].includes(String(failure.details?.['check'])), JSON.stringify(failure))
    })

    await t.test('review finding 7: a document a script made is untold in a test with routes, and takes its maker\'s standing in one with none', () => {
      const failure = refusedByR1(run, "a document a script made in a frame of the field's site, in a test with routes")
      assert.deepEqual([failure.details?.['check'], failure.details?.['reader']], ['made-up-reader', 'created'])
      const typed = testNamed(run, "a document a script made in a frame of the field's site, in a test with no route")
      assert.equal(typed.status, 'passed', JSON.stringify(typed.failure))
    })

    await t.test('review finding 8: a made-up frame of a sibling host reads the field, so the secret is refused', () => {
      const failure = refusedByR1(run, 'a made-up frame of a sibling host')
      assert.deepEqual([failure.details?.['check'], failure.details?.['reader']], ['made-up-reader', 'frame'])
    })

    if (engine === 'chromium') {
      await t.test('review finding 3: a page a service worker served, in a test with routes, is untold', () => {
        const name = 'a page a service worker served from a cache a route filled'
        const failure = refusedByR1(run, name)
        assert.deepEqual([failure.details?.['check'], failure.details?.['reader']], ['made-up-reader', 'service-worker'])
        const { testId } = testNamed(run, name)
        const titles = eventsOf(run.events, 'navigation').filter((event) => event.testId === testId).map((event) => event.title)
        t.diagnostic(`the service worker served the shell titled ${JSON.stringify(titles.at(-1))}: "Made-up shell" means the route filled its cache`)
      })
    }

    await t.test('the run folder and the terminal never hold the value', () => {
      assert.deepEqual(holding(run.output), [])
      for (const form of wanted) assert.ok(!Buffer.from(run.stdout).includes(form) && !Buffer.from(run.stderr).includes(form))
    })
  })
}
