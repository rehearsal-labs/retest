import type { TestContext } from 'node:test'
import type { WebEngine, WebRuntime, WebSession } from '../../src/browser/contract.ts'
import type { DiagnosticSink, Observation } from '../../src/diagnostics/observations.ts'
import type { Browser } from '../../src/driver/playwright/library.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { loadPlaywright } from '../../src/driver/playwright/library.ts'
import { documentsOf } from '../../src/driver/playwright/network-documents.ts'
import { RouteTable } from '../../src/driver/playwright/network-routes.ts'
import { abortReasons, type AbortReason } from '../../src/protocol/routes.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { sendAction } from '../../src/runner/before-action.ts'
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
      assert.deepEqual(added.ok ? undefined : added.failure.details, { capability: 'routes', driver: 'playwright', drives: 'webkit', inputSent: false })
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

  test(`${engine}: the routes name each document a made-up response served, and a frame it wrote, and no document whose script one served`, { skip }, async (t) => {
    const site = await servePages(t, { '/real': '<!doctype html><title>Real</title><p>Real</p>', '/scripted': '<!doctype html><title>Scripted</title><script src="/app.js"></script>' })
    const library = await loadPlaywright()
    const raw: Browser = await library[engine].launch({ headless: true, ...(engine === 'chromium' ? { executablePath: browserPath() } : {}) })
    t.after(() => raw.close())
    const context = await raw.newContext({ baseURL: site.url })
    const page = await context.newPage()
    const errors: unknown[] = []
    const onListenerError = (error: unknown): void => void errors.push(error)
    const documents = documentsOf(context, onListenerError)
    documents.follow(page)
    const routes = new RouteTable({ interceptor: page, scope: 'page', baseUrl: site.url, onListenerError, onAnswered: (request, mark) => (mark.status === undefined ? undefined : documents.served(request, mark.route)) })
    const bound = <T>(work: Promise<T>): Promise<T> => work
    await page.goto('/real')
    assert.deepEqual(documents.servedIn(page), [], 'a page with no route has no made-up document')
    documents.routed()
    assert.deepEqual(await routes.add('**/made-up', { contentType: 'text/html', body: '<!doctype html><title>Made up</title><iframe srcdoc="<p>Written</p>"></iframe>' }, bound), { ok: true })
    assert.deepEqual(await routes.add('**/app.js', { contentType: 'text/javascript', body: 'document.title = "Ran"' }, bound), { ok: true })
    await page.goto('/made-up')
    const madeUp = documents.servedIn(page).map(({ url, route, frame }) => ({ url, route, main: frame === page.mainFrame() }))
    assert.deepEqual(madeUp.find((document) => document.main), { url: `${site.url}/made-up`, route: "'**/made-up'", main: true })
    assert.deepEqual(madeUp.filter((document) => !document.main).map((document) => document.route), ["'**/made-up'"], 'the frame the made-up document wrote is made up too')
    await page.goto('/scripted')
    assert.equal(await page.title(), 'Ran', 'the made-up script ran')
    assert.deepEqual(documents.servedIn(page), [], 'a document from the server is not made up because one of its scripts was')
    assert.equal((await routes.remove('**/made-up', bound)).ok, true)
    await page.goto('/real')
    assert.deepEqual(documents.servedIn(page), [], 'a real document after a made-up one is not made up')
    assert.deepEqual(errors, [])
  })

  test(`${engine}: a secret is refused by name in a document a route served, and typed into a document from the server whose fetch a route answered (R1)`, { skip }, async (t) => {
    const canary = 'CANARY-b4-6f1d'
    const real = `<!doctype html><title>Real</title><input data-testid="field"><p data-testid="data">Asking</p><script>fetch('/api/data').then((response) => response.text()).then((text) => { document.querySelector('[data-testid="data"]').textContent = text })</script>`
    const site = await servePages(t, { '/real': real })
    const browser = await started(t, engine)
    const page = await opened(t, browser, site.url)
    assert.ok(page.addRoute !== undefined)
    assert.deepEqual(await page.addRoute('**/made-up', { contentType: 'text/html', body: '<!doctype html><title>Made up</title><input data-testid="field">' }, defaultTimeouts.action), { ok: true })
    assert.deepEqual(await page.addRoute('**/api/data', { body: 'made-up data' }, defaultTimeouts.action), { ok: true })
    const fill = { kind: 'fill' as const, locator: { by: 'testId' as const, value: 'field' }, value: canary, secret: 'password', allowedOrigins: [site.url] }

    assertOk(await goto(page, '/made-up'))
    // The driver answers the facts of R1's refusal, and the runner words them in the rule's form (lane C4).
    const refused = await sendAction(page, fill, defaultTimeouts.action)
    assert.equal(refused.ok, false, 'the secret is not typed into a made-up document')
    assert.deepEqual(refused.ok ? undefined : [refused.failure.class, refused.failure.details], ['not_actionable', { rule: 'R1', check: 'made-up-reader', reader: 'field', address: `${site.url}/made-up`, inputSent: false }])
    assert.match(refused.ok ? '' : refused.failure.message, /^Refused: R1 secret-stays-out\nCould not fill getByTestId\('field'\) with \{\{password\}\}: the field's own document at http:\/\/127\.0\.0\.1:\d+\/made-up shows a made-up response/)
    assert.doesNotMatch(refused.ok ? '' : refused.failure.message, new RegExp(canary))
    assert.equal((await observeUntil(page, 'field', () => true)).value, '', 'nothing was typed')

    assertOk(await goto(page, '/real'))
    await observeUntil(page, 'data', (seen) => seen.text === 'made-up data')
    assertOk(await page.execute(fill, defaultTimeouts.action))
    assert.equal((await observeUntil(page, 'field', () => true)).value, canary, 'the secret is typed into the document from the server')
  })
}

// Lane B10, finding 13 of the second review: on Chromium a service worker's lines reach the context, which every page
// of it, a popup included, shares. Each line is recorded once for the context, by its first page's records.
test("chromium: a service worker's line and request are recorded once, for the page, and not again for its popup", { skip }, async (t) => {
  const pages: Record<string, { type: string; body: string }> = {
    '/': { type: 'text/html', body: `<!doctype html><title>Worker</title><p data-testid="status">waiting</p>
<button data-testid="open" onclick="window.open('/popup')">Open</button><button data-testid="ping">Ping</button>
<script>let pings = 0
document.querySelector('[data-testid=ping]').addEventListener('click', () => { pings += 1; const ping = 'ping ' + pings; navigator.serviceWorker.ready.then((registration) => registration.active.postMessage(ping)) })
navigator.serviceWorker.register('/worker.js').then(() => navigator.serviceWorker.ready).then(() => { document.querySelector('[data-testid=status]').textContent = 'ready' })</script>` },
    '/worker.js': { type: 'text/javascript', body: "self.addEventListener('message', (event) => { console.log('worker line ' + event.data); fetch('/from-worker?' + encodeURIComponent(event.data)) })" },
    '/from-worker': { type: 'text/plain', body: 'fetched' },
    '/popup': { type: 'text/html', body: '<!doctype html><title>Popup</title><p>Popup</p>' },
  }
  const server = createServer((request, response) => {
    const page = pages[(request.url ?? '/').split('?')[0] ?? '/']
    response.writeHead(page === undefined ? 404 : 200, { 'content-type': page?.type ?? 'text/plain', 'cache-control': 'no-store' })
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
  const browser = await started(t, 'chromium')
  const page = await opened(t, browser, `http://127.0.0.1:${address.port}`)
  const opener = hearing()
  await page.collectDiagnostics?.(opener.sink, defaultTimeouts.action)
  assertOk(await goto(page, '/'))
  await observeUntil(page, 'status', (seen) => seen.text === 'ready')
  assert.ok(page.armPopup !== undefined)
  const arming = await page.armPopup({ timeoutMs: defaultTimeouts.action, setupMs })
  assert.ok(arming.ok, JSON.stringify(arming))
  const clicked = page.execute({ kind: 'click', locator: { by: 'testId', value: 'open' } }, defaultTimeouts.action)
  const waited = await within(arming.opened, defaultTimeouts.action, 'no popup was handed over')
  assert.ok(waited.ok, JSON.stringify(waited))
  assertOk(await clicked)
  const popup = hearing()
  await waited.popup.page.collectDiagnostics?.(popup.sink, defaultTimeouts.action)
  assertOk(await page.execute({ kind: 'click', locator: { by: 'testId', value: 'ping' } }, defaultTimeouts.action))
  // Each ping the page sends is a line of its own, so a click the page heard twice is no copy of a line.
  const lines = (observations: readonly Observation[]): string[] => observations.flatMap((observation) => (observation.kind === 'console' && observation.text.startsWith('worker line') ? [observation.text] : []))
  await opener.until((heard) => lines(heard).length > 0, "the page's records hold the worker's line")
  await delay(500) // a second copy of the line would come in this time, from the popup's records or the page's
  const shown = (observations: readonly Observation[]): string => JSON.stringify(observations.filter((observation) => observation.kind === 'console' && observation.text.startsWith('worker line')))
  t.diagnostic(`the page's records: ${shown(opener.observations)}; the popup's: ${shown(popup.observations)}`)
  assert.deepEqual(lines(opener.observations), [...new Set(lines(opener.observations))], "the page's records hold each of the worker's lines once")
  assert.deepEqual(lines(popup.observations), [], "the popup's records do not hold them again")
  // The worker's own request is recorded once too, by the same records.
  const fetched = (observations: readonly Observation[]): number => observations.filter((observation) => observation.kind === 'request' && observation.url.includes('/from-worker')).length
  assert.equal(fetched(opener.observations), lines(opener.observations).length, "the page's records hold each of the worker's requests once")
  assert.equal(fetched(popup.observations), 0, "the popup's records do not hold them again")
  await waited.popup.page.dispose(closeMs)
})
