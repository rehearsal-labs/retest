import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/browser/contract.ts'
import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { configSource, runProject, testNamed, writeProject } from './cli-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// Lane R3, review 3's finding 5 (D150), R1 on the Playwright driver: a service worker that answers a frame's document
// after a secret was typed. The field's page is the network's; the worker answers /help alone, so the fill is taken.
// - A worker that fetches /help from the network: on Chromium its fetch is no navigation and a context route answers it,
//   so a route's page answered as a document is refused there while the secret's page is open.
// - A worker that answers /help from its cache, which a route filled before the secret: nothing asks a route after the
//   secret, so the document arrives, and the test fails under R1, naming the service worker.
// - The same worker in a test with no route: the document is the network's, and the test passes.
// A real `retest run` per engine.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? undefined : "These cases are the Playwright driver's; set RETEST_DRIVER=playwright to run them."
// Made up, with spaces so its encoded forms differ.
const value = 'Rk4p Zx7m-Hd2w 6Tq9'

const html = (title: string, body: string): string => `<!doctype html><meta charset="utf-8"><title>${title}</title>${body}`
// A field, a button that adds the help frame, one that takes it away, and a line that says once the worker controls the page.
const app = (worker: string): string =>
  html(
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
const claim = `self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))
const isHelp = (request) => new URL(request.url).pathname === '/help'`

const served: Record<string, { readonly type: string; readonly body: string }> = {
  '/network-app': { type: 'text/html', body: app('/network-sw.js') },
  '/cache-app': { type: 'text/html', body: app('/cache-sw.js') },
  // Answers /help with what the network gives it.
  '/network-sw.js': { type: 'text/javascript', body: `${claim}\nself.addEventListener('fetch', (event) => { if (isHelp(event.request)) event.respondWith(fetch(event.request)) })` },
  // Answers /help from its cache once it holds it, and keeps the first answer it got.
  '/cache-sw.js': {
    type: 'text/javascript',
    body: `${claim}
self.addEventListener('fetch', (event) => {
  if (!isHelp(event.request)) return
  event.respondWith(caches.open('help').then(async (cache) => (await cache.match('/help')) ?? fetch(event.request).then((answer) => { cache.put('/help', answer.clone()); return answer })))
})`,
  },
  '/help': { type: 'text/html', body: html('Real help', '<p>Real help</p>') },
}

// The made-up page tells the server it arrived, and whether the field it can read was filled, never what it holds.
const madeUp = (name: string): string =>
  `{ contentType: 'text/html', body: '<!doctype html><title>Made-up help</title><p>Made-up help</p><script>new Image().src = "/arrived?case=${name}&filled=" + (parent.document.querySelector("input").value.length > 0)</script>' }`
const source = `import { expect, secret, test } from '@rehearsal-labs/retest'

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)) // the frame arrives meanwhile

test('a network-first worker fetches the help frame after the secret, and a route makes it up', async ({ page }) => {
  await page.context().route('**/help', ${madeUp('network')})
  await page.goto('/network-app')
  await expect(page.getByTestId('worker')).toHaveText('Ready')
  await page.getByLabel('Password').fill(secret('password'))
  await page.getByRole('button', { name: 'Help', exact: true }).click()
  await pause(1500)
})

test('a cache-first worker answers the help frame after the secret from what a route made up before it', async ({ page }) => {
  await page.context().route('**/help', ${madeUp('cache')})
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
`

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

type Served = { readonly baseUrl: string; readonly arrived: string[] }

async function serve(t: TestContext): Promise<Served> {
  const arrived: string[] = []
  const server = createServer((request, response) => {
    const [path, query] = (request.url ?? '/').split('?')
    if (path === '/arrived') {
      arrived.push(query ?? '')
      return void response.writeHead(204).end()
    }
    const page = served[path ?? '/']
    response.writeHead(page === undefined ? 404 : 200, { 'content-type': `${page?.type ?? 'text/plain'}; charset=utf-8`, 'cache-control': 'no-store' })
    response.end(page?.body ?? 'Not found')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return { baseUrl: `http://127.0.0.1:${address.port}`, arrived }
}

function targetOf(engine: WebEngine, baseUrl: string): string {
  return engine === 'chromium' ? `chrome({ baseUrl: ${JSON.stringify(baseUrl)} })` : `{ browser: '${engine}', baseUrl: ${JSON.stringify(baseUrl)} }`
}

// The test's failure, refused by R1 after the secret was typed.
function refusedAfterSecret(run: FinishedRun, name: string): { readonly message: string; readonly details?: Record<string, unknown> } {
  const result = testNamed(run, name)
  const failure = result.failure
  assert.ok(failure !== undefined && failure.details?.['rule'] === 'R1', `${name}: ${result.status} ${JSON.stringify(failure)}`)
  assert.match(failure.message, /^Refused: R1 secret-stays-out\n/)
  assert.equal(failure.details?.['check'], 'made-up-after-secret', JSON.stringify(failure))
  return failure
}

for (const engine of engines) {
  test(`${engine}: a document a service worker answers after the secret is typed fails the test under R1`, { skip, timeout: 240_000 }, async (t) => {
    const { baseUrl, arrived } = await serve(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${targetOf(engine, baseUrl)} }, secrets: { password: env('RETEST_WORKER_PASSWORD') } }`),
      'tests/worker.retest.ts': source,
    })
    const run = await runProject(t, root, { env: { RETEST_WORKER_PASSWORD: value }, reporter: 'human', args: ['--no-agent'] })

    // What each case ended as, and what the made-up page told the server, before anything is asserted.
    const network = 'a network-first worker fetches the help frame after the secret, and a route makes it up'
    const cache = 'a cache-first worker answers the help frame after the secret from what a route made up before it'
    for (const [name, label] of [[network, 'network'], [cache, 'cache']] as const) {
      const result = testNamed(run, name)
      t.diagnostic(`${engine}, ${label}: ${result.status} ${JSON.stringify(result.failure?.message.split('\n')[1] ?? '')}; the made-up page arrived ${JSON.stringify(arrived.filter((each) => each.startsWith(`case=${label}&`)))}`)
    }

    await t.test('a route that makes up the page a network-first worker fetches after the secret fails the test, and the page never reads the field', () => {
      refusedAfterSecret(run, network)
      assert.deepEqual(arrived.filter((each) => each === 'case=network&filled=true'), [], 'no made-up page read a filled field')
    })

    // On WebKit the route answers the frame's own navigation, before the worker, so the refusal names the route.
    await t.test('a page a worker answers from a cache a route filled before the secret fails the test, naming the worker', () => {
      const failure = refusedAfterSecret(run, cache)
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

    await t.test('the run folder and the terminal never hold the value', () => {
      assert.deepEqual(holding(run.output), [])
      for (const form of wanted) assert.ok(!Buffer.from(run.stdout).includes(form) && !Buffer.from(run.stderr).includes(form))
    })
  })
}
