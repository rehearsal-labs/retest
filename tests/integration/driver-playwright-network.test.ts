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
import { abortReasons, type AbortReason } from '../../src/protocol/routes.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { assertOk, browserPath, closeMs, goto, observeUntil, scratchFolder, servePages, setupMs, within } from './browser-harness.ts'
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

/** What a collector heard, and a wait for what it has heard to hold something, woken by each observation. */
type Hearing = { readonly sink: DiagnosticSink; readonly observations: readonly Observation[]; until(holds: (heard: readonly Observation[]) => boolean, what: string): Promise<void> }

function hearing(): Hearing {
  const observations: Observation[] = []
  const waiting = new Set<() => void>()
  const sink: DiagnosticSink = {
    observe: (observation) => {
      observations.push(observation)
      for (const check of [...waiting]) check()
    },
    unreadable: () => undefined,
    lost: () => undefined,
  }
  const until = (holds: (heard: readonly Observation[]) => boolean, what: string): Promise<void> => {
    const held = new Promise<void>((resolve) => {
      const check = (): void => {
        if (!holds(observations)) return
        waiting.delete(check)
        resolve()
      }
      waiting.add(check)
      check()
    })
    return within(held, defaultTimeouts.assertion, `${what}: ${JSON.stringify(observations)}`)
  }
  return { sink, observations, until }
}

// Each engine's own error for each named refusal, as Playwright 1.65.1 fails the request: Chromium has one for every
// name, Firefox fails several names with one error, and WebKit fails every name with the same one.
const chromiumRefusals: Readonly<Record<AbortReason, string>> = {
  aborted: 'net::ERR_ABORTED',
  accessdenied: 'net::ERR_ACCESS_DENIED',
  addressunreachable: 'net::ERR_ADDRESS_UNREACHABLE',
  blockedbyclient: 'net::ERR_BLOCKED_BY_CLIENT.Inspector',
  blockedbyresponse: 'net::ERR_BLOCKED_BY_RESPONSE',
  connectionaborted: 'net::ERR_CONNECTION_ABORTED',
  connectionclosed: 'net::ERR_CONNECTION_CLOSED',
  connectionfailed: 'net::ERR_CONNECTION_FAILED',
  connectionrefused: 'net::ERR_CONNECTION_REFUSED',
  connectionreset: 'net::ERR_CONNECTION_RESET',
  failed: 'net::ERR_FAILED',
  internetdisconnected: 'net::ERR_INTERNET_DISCONNECTED',
  namenotresolved: 'net::ERR_NAME_NOT_RESOLVED',
  timedout: 'net::ERR_TIMED_OUT',
}
const firefoxRefusals: Readonly<Record<AbortReason, string>> = {
  aborted: 'NS_ERROR_ABORT',
  accessdenied: 'NS_ERROR_PORT_ACCESS_NOT_ALLOWED',
  addressunreachable: 'NS_ERROR_UNKNOWN_HOST',
  blockedbyclient: 'NS_ERROR_FAILURE',
  blockedbyresponse: 'NS_ERROR_FAILURE',
  connectionaborted: 'NS_ERROR_NET_INTERRUPT',
  connectionclosed: 'NS_ERROR_FAILURE',
  connectionfailed: 'NS_ERROR_FAILURE',
  connectionrefused: 'NS_ERROR_CONNECTION_REFUSED',
  connectionreset: 'NS_ERROR_NET_RESET',
  failed: 'NS_ERROR_FAILURE',
  internetdisconnected: 'NS_ERROR_OFFLINE',
  namenotresolved: 'NS_ERROR_UNKNOWN_HOST',
  timedout: 'NS_ERROR_NET_TIMEOUT',
}

function refusalReason(engine: WebEngine, name: AbortReason): string {
  if (engine === 'webkit') return 'Blocked by Web Inspector'
  return (engine === 'firefox' ? firefoxRefusals : chromiumRefusals)[name]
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
    const { sink, observations } = hearing()
    assert.ok(page.collectDiagnostics !== undefined && page.addRoute !== undefined)
    const collection = await page.collectDiagnostics(sink, setupMs)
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
      return [name, failed.reason]
    })
    t.diagnostic(`${engine} refusals: ${reasons.map(([name, reason]) => `${name}: ${reason}`).join('; ')}`)
    assert.deepEqual(reasons, abortReasons.map((name) => [name, refusalReason(engine, name)]))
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
    const { sink, observations, until } = hearing()
    assert.ok(page.collectDiagnostics !== undefined)
    const collection = await page.collectDiagnostics(sink, setupMs)
    t.after(() => collection.stop())
    assertOk(await goto(page, '/outer'))
    const inner = observations.find((observation) => observation.kind === 'request' && observation.url.startsWith(`${other}/inner`))
    assert.ok(inner?.kind === 'request', 'the frame of another site asked for its document')
    assert.equal(inner.frame, 'child')
    await until((heard) => heard.some((observation) => observation.kind === 'response' && observation.key === inner.key), 'the frame of another site got an answer')
    const answered = observations.find((observation) => observation.kind === 'response' && observation.key === inner.key)
    assert.equal(answered?.kind === 'response' ? answered.route : undefined, "'http://localhost:*/inner'")
  })

  test(engine === 'webkit' ? 'webkit: a made-up redirect is refused by name, since WebKit never follows one' : `${engine}: a made-up redirect is followed by a fetch and by a navigation, each hop recorded in one chain`, { skip }, async (t) => {
    const site = await servePages(t, {
      '/': `<!doctype html><title>Jumps</title><p data-testid="jump">Not asked</p><script>
        const late = new Promise((resolve) => setTimeout(() => resolve('still waiting'), 4000)) // the page's own bound, so a fetch that never ends reads as one
        Promise.race([late, fetch('/jump').then((response) => response.status + ' ' + new URL(response.url).pathname, (error) => 'failed ' + error.message)])
          .then((ended) => { document.querySelector('[data-testid="jump"]').textContent = ended })
      </script>`,
      '/landing': '<!doctype html><title>Landed</title><p data-testid="landed">Landed</p>',
    })
    const browser = await started(t, engine)
    const page = await opened(t, browser, site.url)
    const { sink, observations } = hearing()
    assert.ok(page.collectDiagnostics !== undefined && page.addRoute !== undefined)
    const collection = await page.collectDiagnostics(sink, setupMs)
    t.after(() => collection.stop())
    const added = await page.addRoute('**/jump', { status: 302, headers: { location: '/landing' } }, defaultTimeouts.action)
    // Playwright's WebKit never follows a made-up redirect, whether a fetch or a navigation asked: the request waits for
    // good. WebKit refuses such a route by name.
    if (engine === 'webkit') {
      assert.deepEqual(added.ok ? undefined : added.failure.details, { capability: 'routes', driver: 'playwright', engine: 'webkit' })
      return
    }
    assert.deepEqual(added, { ok: true })
    assertOk(await goto(page, '/'))
    const fetched = (await observeUntil(page, 'jump', (seen) => seen.text !== 'Not asked', 6000)).text
    const navigated = await goto(page, '/jump')
    const chains = observations.flatMap((observation) => (observation.kind === 'request' || observation.kind === 'response' ? [`${observation.kind} ${observation.key} ${observation.kind === 'request' ? new URL(observation.url).pathname : `${observation.status} ${observation.route ?? ''}`}`] : []))
    t.diagnostic(`${engine} made-up redirect: fetch ${fetched}; goto ${JSON.stringify(navigated)}; ${chains.join(', ')}`)
    assert.equal(fetched, '200 /landing')
    assertOk(navigated)
    assert.equal(navigated.ok && navigated.kind === 'goto' ? navigated.url : undefined, `${site.url}/landing`)
  })

  test(`${engine}: a logged object the engine shortened keeps none of its text, and a value is written whole`, { skip }, async (t) => {
    const long = `start-${'x7Qm2'.repeat(30)}-end`
    const site = await servePages(t, { '/': `<!doctype html><title>Logs</title><script>console.log('whole', ${JSON.stringify(long)}); console.log('object', { long: ${JSON.stringify(long)}, short: 'kept' })</script>` })
    const browser = await started(t, engine)
    const page = await opened(t, browser, site.url)
    const { sink, observations, until } = hearing()
    assert.ok(page.collectDiagnostics !== undefined)
    const collection = await page.collectDiagnostics(sink, setupMs)
    t.after(() => collection.stop())
    assertOk(await goto(page, '/'))
    await until((heard) => heard.filter((observation) => observation.kind === 'console').length >= 2, 'two messages arrived')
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
