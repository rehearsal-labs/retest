import type { TestContext } from 'node:test'
import type { FixtureProxy, ProxyOptions } from '../../fixtures/proxy/server.ts'
import type { TaskApp } from '../../fixtures/task-app/server.ts'
import type { OwnedPage } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { PROXY_HEADER, startProxy } from '../../fixtures/proxy/server.ts'
import { BrowserError } from '../../src/browser/browser-error.ts'
import { PROXY_CHECK_PATH } from '../../fixtures/task-app/proxy-page.ts'
import { assertOk, failureOf, goto, observeUntil, openApp, openPage, sharedBrowser } from './browser-harness.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

const browser = sharedBrowser()
const onPlaywright = drivenByPlaywright()
const engine = engineUnderTest().name
// Each engine's own words for a proxy that refused the connection, and for one that could not open a tunnel. Retest's
// own drivers ran this suite on Chrome alone; on Playwright it runs on Firefox and WebKit too (C-079).
// WebKit on Windows keeps one proxy for its whole browser, and says only that it could not connect to the server,
// which with a proxy set is the proxy. WebKit on macOS takes no proxy: webkit-browser-proxy checks its refusal there.
const oneProxyWebKit = engine === 'webkit' && process.platform === 'win32'
const proxyWords = oneProxyWebKit
  ? { refused: 'Could not connect to server', tunnel: 'Could not connect to server' }
  : {
      chromium: { refused: 'net::ERR_PROXY_CONNECTION_FAILED', tunnel: 'net::ERR_TUNNEL_CONNECTION_FAILED' },
      firefox: { refused: 'NS_ERROR_PROXY_CONNECTION_REFUSED', tunnel: 'NS_ERROR_PROXY_BAD_GATEWAY' },
      webkit: { refused: 'Could not connect to proxy server 127.0.0.1: Connection refused', tunnel: 'Download is starting' },
    }[engine]

async function proxyFor(t: TestContext, options?: ProxyOptions): Promise<FixtureProxy> {
  const proxy = await startProxy(options)
  t.after(() => proxy.close())
  return proxy
}

// A loopback port nothing listens on, as a proxy that is not running leaves.
async function closedPort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  await new Promise((resolve) => server.close(resolve))
  return address.port
}

// Waits for every kind of request the proxy check page makes to have been answered.
async function everyRequestAnswered(page: OwnedPage): Promise<void> {
  await observeUntil(page, 'page-fetch', (seen) => seen.text === 'answered')
  await observeUntil(page, 'worker-fetch', (seen) => seen.text === 'answered by the worker')
  await observeUntil(page, 'frame-status', (seen) => seen.text === 'loaded')
}

// The requests the proxy carried to the app, on either of its loopback names. The browser's own requests, such
// as a CONNECT to a search engine, go through the proxy too, and the fixture proxy refuses them.
function carriedTo(proxy: FixtureProxy, app: TaskApp): string[] {
  const { port } = new URL(app.url)
  return proxy
    .requests()
    .map(({ method, target }) => `${method} ${target}`)
    .filter((request) => request.includes(`127.0.0.1:${port}`) || request.includes(`localhost:${port}`))
}

test('with <-loopback> in the bypass rules, every request of the page goes through the proxy, a service worker and a frame of another site included', async (t) => {
  const proxy = await proxyFor(t)
  const app = await openApp(t, { requireHeader: PROXY_HEADER })
  const page = await openPage(t, browser(), app.url, { proxy: { server: proxy.url, bypass: ['<-loopback>'] } })
  assertOk(await goto(page, PROXY_CHECK_PATH))
  await everyRequestAnswered(page)
  assert.equal(app.refused(), 0, 'the app refused no request, so every one carried the proxy header')
  const { port } = new URL(app.url)
  const carried = carriedTo(proxy, app)
  for (const path of ['', 'data', 'worker.js', 'from-worker']) assert.ok(carried.includes(`GET ${app.url}${PROXY_CHECK_PATH}${path}`), path)
  assert.ok(carried.includes(`GET http://localhost:${port}${PROXY_CHECK_PATH}frame`), 'the frame of another site')
})

// Retest's own Chromium driver follows Chrome's default, which sends loopback addresses around a proxy. Playwright's rule
// sends them through it unless the bypass rules name a loopback host (C-080).
test(onPlaywright ? 'without <-loopback>, loopback addresses go through the proxy as with it, by Playwright\'s rule' : 'without <-loopback>, loopback addresses go around the proxy, as Chrome sends them, and with it they go through', async (t) => {
  const proxy = await proxyFor(t)
  const app = await openApp(t)
  const around = await openPage(t, browser(), app.url, { proxy: { server: proxy.url, bypass: [] } })
  assertOk(await goto(around, PROXY_CHECK_PATH))
  await everyRequestAnswered(around)
  if (onPlaywright) assert.ok(carriedTo(proxy, app).includes(`GET ${app.url}${PROXY_CHECK_PATH}`), JSON.stringify(carriedTo(proxy, app)))
  else assert.deepEqual(carriedTo(proxy, app), [])
  const through = await openPage(t, browser(), app.url, { proxy: { server: proxy.url, bypass: ['<-loopback>'] } })
  assertOk(await goto(through, PROXY_CHECK_PATH))
  assert.ok(carriedTo(proxy, app).includes(`GET ${app.url}${PROXY_CHECK_PATH}`))
})

test('a host in the bypass rules goes around the proxy, and the rest go through it', async (t) => {
  const proxy = await proxyFor(t)
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url, { proxy: { server: proxy.url, bypass: ['<-loopback>', 'localhost'] } })
  assertOk(await goto(page, PROXY_CHECK_PATH))
  await everyRequestAnswered(page)
  const carried = carriedTo(proxy, app)
  assert.ok(carried.includes(`GET ${app.url}${PROXY_CHECK_PATH}`), JSON.stringify(carried))
  assert.deepEqual(
    carried.filter((request) => request.includes('localhost')),
    [],
  )
})

// WebKit on Windows keeps one proxy for its whole browser, so a page that asks for none while two pages of the browser
// go through a proxy is refused by name, and the two keep theirs.
test(oneProxyWebKit ? 'two pages share one proxy, and a page without one is refused by name, since WebKit on Windows has one proxy for its browser' : 'each page has its own proxy: two pages share one, and a page without one in the same browser goes direct', async (t) => {
  const proxy = await proxyFor(t)
  const app = await openApp(t, { requireHeader: PROXY_HEADER })
  const settings = { proxy: { server: proxy.url, bypass: ['<-loopback>'] } }
  const first = await openPage(t, browser(), app.url, settings)
  const second = await openPage(t, browser(), app.url, settings)
  if (oneProxyWebKit) {
    await assert.rejects(openPage(t, browser(), app.url), (error: unknown) => error instanceof BrowserError && error.failure.class === 'unsupported' && /^Not supported: proxy\nThe Playwright driver on WebKit cannot open this page with no proxy on Windows, where WebKit sends every page of one browser through the same proxy/.test(error.failure.message))
    for (const page of [first, second]) {
      assertOk(await goto(page, PROXY_CHECK_PATH))
      await everyRequestAnswered(page)
    }
    assert.equal(app.refused(), 0)
    return
  }
  const direct = await openPage(t, browser(), app.url)
  for (const page of [first, second]) {
    assertOk(await goto(page, PROXY_CHECK_PATH))
    await everyRequestAnswered(page)
  }
  assert.equal(app.refused(), 0)
  assertOk(await goto(direct, PROXY_CHECK_PATH))
  assert.deepEqual((await direct.readPage([{ text: `Refused: the request has no ${PROXY_HEADER} header.`, ignoreCase: false }], 1000)).found, [true])
  assert.ok(app.refused() >= 1)
})

test('a proxy that refuses the connection fails goto as setup_failed, naming the proxy and the error', async (t) => {
  const app = await openApp(t)
  const server = `http://127.0.0.1:${await closedPort()}`
  const page = await openPage(t, browser(), app.url, { proxy: { server, bypass: ['<-loopback>'] } })
  assert.deepEqual(failureOf(await goto(page, '/')), {
    class: 'setup_failed',
    message: `Could not open ${app.url}/ through the proxy ${server}: ${proxyWords.refused.replace(/\.$/, '')}. The proxy failed, not the app.`,
    details: { url: `${app.url}/`, errorText: proxyWords.refused, proxy: server },
  })
  assert.equal(app.requests(), 0)
})

test('a proxy that cannot open the tunnel to an https address fails goto as setup_failed', async (t) => {
  const proxy = await proxyFor(t)
  const page = await openPage(t, browser(), undefined, { proxy: { server: proxy.url, bypass: ['<-loopback>'] } })
  const address = `https://127.0.0.1:${await closedPort()}/`
  const failure = failureOf(await goto(page, address))
  // WebKit on Linux takes the proxy's refusal of the tunnel, an answer of 502, for a download and opens no document, so
  // the failure is a navigation the browser gave up, as for any download, and reads as the site's, not the proxy's.
  if (engine === 'webkit' && !oneProxyWebKit) {
    const message = `Could not open ${address}: the browser sent the request and gave the navigation up without opening a document, as it does for a response with no content or a download. The page stayed on about:blank.`
    assert.deepEqual(failure, { class: 'not_actionable', message, details: { url: address, inputSent: true } })
  } else {
    assert.equal(failure.class, 'setup_failed', JSON.stringify(failure))
    assert.deepEqual(failure.details, { url: address, errorText: proxyWords.tunnel, proxy: proxy.url })
  }
  assert.ok(proxy.requests().some(({ method, target }) => method === 'CONNECT' && address.includes(target)))
})

// Retest does not sign in to a proxy. Chrome gives up on the challenge with the same error it gives a site's own
// challenge, so the failure is the page's, as for any address that would not open. Firefox names the proxy as having
// refused, so the failure names the proxy. WebKit shows the proxy's own answer as the page, as it shows any other
// answer with an error status, so goto opens it. On every engine the app hears nothing.
test('a proxy that asks for credentials gets none, and goto fails as for a site that asks for them', async (t) => {
  const proxy = await proxyFor(t, { challenge: true })
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url, { proxy: { server: proxy.url, bypass: ['<-loopback>'] } })
  const opened = await goto(page, '/')
  if (engine === 'webkit') assertOk(opened)
  else if (engine === 'firefox') {
    assert.deepEqual(failureOf(opened), {
      class: 'setup_failed',
      message: `Could not open ${app.url}/ through the proxy ${proxy.url}: NS_ERROR_PROXY_CONNECTION_REFUSED. The proxy failed, not the app.`,
      details: { url: `${app.url}/`, errorText: 'NS_ERROR_PROXY_CONNECTION_REFUSED', proxy: proxy.url },
    })
  } else {
    assert.deepEqual(failureOf(opened), {
      class: 'not_actionable',
      message: `Could not open ${app.url}/: net::ERR_INVALID_AUTH_CREDENTIALS.`,
      details: { url: `${app.url}/`, errorText: 'net::ERR_INVALID_AUTH_CREDENTIALS' },
    })
  }
  assert.equal(app.requests(), 0)
  assert.ok(proxy.requests().length > 0, 'the request went to the proxy')
})
