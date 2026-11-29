import type { TestContext } from 'node:test'
import type { WebEngine, WebRuntime, WebSession } from '../../src/browser/contract.ts'
import type { DiagnosticSink, Observation } from '../../src/diagnostics/observations.ts'
import type { Browser } from '../../src/driver/playwright/library.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { loadPlaywright } from '../../src/driver/playwright/library.ts'
import { PageRoutes } from '../../src/driver/playwright/network-routes.ts'
import { abortReasons } from '../../src/protocol/routes.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { assertOk, browserPath, closeMs, goto, observeUntil, scratchFolder, servePages, setupMs } from './browser-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// Lane B4 on the Playwright driver, on Chromium, Firefox and WebKit: every named refusal fails the page's request with the
// engine's own error and is marked as the route's in the records; a frame of another site is answered by the page's
// routes (C-040); a logged object the engine shortened keeps none of its text; and the routes know which documents a
// made-up response served, the fact a secret fill reads (R1). Each engine's reasons are written into the test's output.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? undefined : 'These cases are the Playwright driver\'s; set RETEST_DRIVER=playwright to run them.'

async function started(t: TestContext, engine: WebEngine): Promise<WebRuntime> {
  const folder = await scratchFolder(t)
  const browser = await launchPlaywright({ engine, ...(engine === 'chromium' ? { executablePath: browserPath() } : {}), headless: true, logFile: join(folder, 'browser.log') }, setupMs)
  t.after(() => browser.close(closeMs))
  return browser
}

async function opened(t: TestContext, browser: WebRuntime, baseUrl: string): Promise<WebSession> {
  const page = await browser.newPage({ baseUrl }, setupMs)
  t.after(() => page.dispose(closeMs))
  return page
}

function heard(observations: Observation[]): DiagnosticSink {
  return { observe: (observation) => observations.push(observation), unreadable: () => undefined, lost: () => undefined }
}

// A page that fetches one address for each named refusal and writes how each ended.
const refusalsPage = `<!doctype html><title>Refusals</title><ul data-testid="ended"></ul><p data-testid="status">Fetching</p><script>
  const names = ${JSON.stringify(abortReasons)}
  Promise.all(names.map((name) => fetch('/refused/' + name).then(() => name + ' answered', () => name + ' failed'))).then((ended) => {
    document.querySelector('[data-testid="ended"]').textContent = ended.join(', ')
    document.querySelector('[data-testid="status"]').textContent = 'Done'
  })
</script>`

for (const engine of engines) {
  test(`${engine}: every named refusal fails the page's request, and its record names the route and the engine's own reason`, { skip }, async (t) => {
    const site = await servePages(t, { '/': refusalsPage })
    const browser = await started(t, engine)
    const page = await opened(t, browser, site.url)
    const observations: Observation[] = []
    assert.ok(page.collectDiagnostics !== undefined && page.addRoute !== undefined)
    const collection = await page.collectDiagnostics(heard(observations), setupMs)
    t.after(() => collection.stop())
    for (const name of abortReasons) assert.deepEqual(await page.addRoute(`**/refused/${name}`, { abort: name }, defaultTimeouts.action), { ok: true })
    assertOk(await goto(page, '/'))
    await observeUntil(page, 'status', (seen) => seen.text === 'Done')
    await observeUntil(page, 'ended', (seen) => seen.text === abortReasons.map((name) => `${name} failed`).join(', '))
    const reasons = abortReasons.map((name) => {
      const sent = observations.find((observation) => observation.kind === 'request' && observation.url.endsWith(`/refused/${name}`))
      assert.ok(sent?.kind === 'request', `the request for ${name} was recorded`)
      const failed = observations.find((observation) => observation.kind === 'failed' && observation.key === sent.key)
      assert.ok(failed?.kind === 'failed', `the request for ${name} failed in the records: ${JSON.stringify(observations.filter((observation) => 'key' in observation && observation.key === sent.key))}`)
      assert.equal(failed.route, `'**/refused/${name}'`)
      assert.equal(failed.canceled, undefined, 'a refusal is no cancelled request')
      return `${name}: ${failed.reason}`
    })
    t.diagnostic(`${engine} refusals: ${reasons.join('; ')}`)
  })

  test(`${engine}: a frame of another site is answered by the page's routes (C-040)`, { skip }, async (t) => {
    const site = await servePages(t, { '/': '<!doctype html><title>Outer</title>', '/inner': '<!doctype html><p data-testid="inner">From the server</p>' })
    const other = site.url.replace('127.0.0.1', 'localhost')
    const outer = `<!doctype html><title>Outer</title><iframe src="${other}/inner"></iframe>`
    const browser = await started(t, engine)
    const page = await opened(t, browser, site.url)
    assert.ok(page.addRoute !== undefined)
    assert.deepEqual(await page.addRoute('**/outer', { contentType: 'text/html', body: outer }, defaultTimeouts.action), { ok: true })
    assert.deepEqual(await page.addRoute('http://localhost:*/inner', { contentType: 'text/html', body: '<!doctype html><p>From the route</p>' }, defaultTimeouts.action), { ok: true })
    const observations: Observation[] = []
    assert.ok(page.collectDiagnostics !== undefined)
    const collection = await page.collectDiagnostics(heard(observations), setupMs)
    t.after(() => collection.stop())
    assertOk(await goto(page, '/outer'))
    const inner = observations.find((observation) => observation.kind === 'request' && observation.url.startsWith(`${other}/inner`))
    assert.ok(inner?.kind === 'request', 'the frame of another site asked for its document')
    assert.equal(inner.frame, 'child')
    for (let tries = 0; !observations.some((observation) => observation.kind === 'response' && observation.key === inner.key); tries += 1) {
      assert.ok(tries < 100, 'the frame of another site got an answer')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const answered = observations.find((observation) => observation.kind === 'response' && observation.key === inner.key)
    assert.equal(answered?.kind === 'response' ? answered.route : undefined, "'http://localhost:*/inner'")
  })

  test(`${engine}: a logged object the engine shortened keeps none of its text, and a value is written whole`, { skip }, async (t) => {
    const long = `start-${'x7Qm2'.repeat(30)}-end`
    const site = await servePages(t, { '/': `<!doctype html><title>Logs</title><script>console.log('whole', ${JSON.stringify(long)}); console.log('object', { long: ${JSON.stringify(long)}, short: 'kept' })</script>` })
    const browser = await started(t, engine)
    const page = await opened(t, browser, site.url)
    const observations: Observation[] = []
    assert.ok(page.collectDiagnostics !== undefined)
    const collection = await page.collectDiagnostics(heard(observations), setupMs)
    t.after(() => collection.stop())
    assertOk(await goto(page, '/'))
    for (let tries = 0; observations.filter((observation) => observation.kind === 'console').length < 2; tries += 1) {
      assert.ok(tries < 100, `two messages arrived: ${JSON.stringify(observations)}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const texts = observations.flatMap((observation) => (observation.kind === 'console' ? [observation.text] : []))
    t.diagnostic(`${engine} texts: ${JSON.stringify(texts)}`)
    assert.equal(texts[0], `whole ${long}`)
    const object = texts[1] ?? ''
    assert.ok(object.startsWith('object '), object)
    for (let index = 0; index + 10 <= long.length; index += 1) assert.equal(object.includes(long.slice(index, index + 10)) && !object.includes(long), false, `no part of the shortened value is kept: ${object}`)
  })

  test(`${engine}: the routes name each document a made-up response served, or whose script one served, and no other`, { skip }, async (t) => {
    const site = await servePages(t, { '/real': '<!doctype html><title>Real</title><p>Real</p>', '/scripted': '<!doctype html><title>Scripted</title><script src="/app.js"></script>' })
    const library = await loadPlaywright()
    const raw: Browser = await library[engine].launch({ headless: true, ...(engine === 'chromium' ? { executablePath: browserPath() } : {}) })
    t.after(() => raw.close())
    const context = await raw.newContext({ baseURL: site.url })
    const page = await context.newPage()
    const errors: unknown[] = []
    const routes = new PageRoutes(page, (error) => errors.push(error))
    const bound = <T>(work: Promise<T>): Promise<T> => work
    await page.goto('/real')
    assert.deepEqual(routes.madeUpDocuments(), [], 'a page with no route has no made-up document')
    assert.deepEqual(await routes.add('**/made-up', { contentType: 'text/html', body: '<!doctype html><title>Made up</title><iframe srcdoc="<p>Written</p>"></iframe>' }, bound), { ok: true })
    assert.deepEqual(await routes.add('**/app.js', { contentType: 'text/javascript', body: 'document.title = "Ran"' }, bound), { ok: true })
    await page.goto('/made-up')
    const madeUp = routes.madeUpDocuments().map(({ url, route, served, frame }) => ({ url: new URL(url).pathname, route, served, main: frame === page.mainFrame() }))
    assert.deepEqual(madeUp.find((document) => document.main), { url: '/made-up', route: "'**/made-up'", served: 'document', main: true })
    assert.deepEqual(madeUp.filter((document) => !document.main).map((document) => document.served), ['document'], 'the frame the made-up document wrote is made up too')
    await page.goto('/scripted')
    assert.deepEqual(routes.madeUpDocuments().map(({ url, served }) => [new URL(url).pathname, served]), [['/scripted', 'script']])
    assert.equal(await page.title(), 'Ran')
    assert.equal((await routes.remove('**/app.js', bound)).ok, true)
    await page.goto('/real')
    assert.deepEqual(routes.madeUpDocuments(), [], 'a real document after a made-up one is not made up')
    assert.deepEqual(errors, [])
  })
}
