import type { TestContext } from 'node:test'
import type { FixtureProxy, ProxyOptions } from '../fixtures/proxy/server.ts'
import type { TaskAppMode } from '../fixtures/task-app/modes.ts'
import type { RouteCounts } from '../fixtures/task-app/routes-page.ts'
import type { TaskApp } from '../fixtures/task-app/server.ts'
import type { DiagnosticSink, Observation as DiagnosticObservation } from '../../src/diagnostics/observations.ts'
import type { Emulation, NewPageOptions, OwnedBrowser, OwnedPage } from '../../src/driver/contract.ts'
import type { PictureRequest, TakenPicture } from '../../src/driver/screenshot.ts'
import type { ContextSettings } from '../../src/protocol/context-settings.ts'
import type { RouteAnswerRecord, RoutePattern } from '../../src/protocol/routes.ts'
import type { RgbaImage } from '../../src/shared/png.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { PROXY_HEADER, startProxy } from '../fixtures/proxy/server.ts'
import { PROXY_CHECK_PATH } from '../fixtures/task-app/proxy-page.ts'
import { MOCKED_IMAGE } from '../fixtures/task-app/routes-page.ts'
import { BrowserError } from '../../src/driver/browser-error.ts'
import { playwrightDevice } from '../../src/driver/playwright/index.ts'
import { ruleMessage } from '../../src/protocol/rules.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { readPng } from '../../src/shared/png.ts'
import {
  assertOk,
  byRole,
  byTestId,
  click,
  closeMs,
  failureOf,
  fill,
  goto,
  launch,
  observe,
  observeUntil,
  openApp,
  openPage,
  scratchFolder,
  servePages,
  setupMs,
  sharedBrowser,
  tap,
  timed,
} from './browser-harness.ts'
import { serveBrowsersSite } from './browsers-site.ts'
import { engineExpectations } from './engine-expectations.ts'
import { engineUnderTest } from './engines.ts'

// Browser context settings, device emulation & tap, request routing, proxy behavior, and clipped screenshots —
// sharing one headless browser across all tests (with a separate headed browser only for the shown-browser check).

const browser = sharedBrowser()
const contextCase = engineExpectations('browser-context')
const engine = engineUnderTest().name

// --- Browser context settings ---

const account = { username: 'ada', password: 'pass-of-ada-1234' }

async function startedHeaded(t: TestContext): Promise<OwnedBrowser> {
  const folder = await scratchFolder(t)
  const owned = await engineUnderTest().launch({ headless: false, logFile: join(folder, 'browser.log') }, setupMs)
  t.after(() => owned.close(closeMs))
  return owned
}

async function opened(t: TestContext, owned: OwnedBrowser, options: NewPageOptions): Promise<OwnedPage> {
  const page = await owned.newPage(options, setupMs)
  t.after(() => page.dispose(closeMs))
  return page
}

async function contextText(page: OwnedPage, testId: string): Promise<string | null> {
  return (await observe(page, testId)).text
}

async function settled(page: OwnedPage, testId: string, from: string): Promise<string | null> {
  return (await observeUntil(page, testId, (seen) => seen.text !== from)).text
}

async function refusal(work: Promise<unknown>): Promise<BrowserError['failure']> {
  try {
    await work
  } catch (error) {
    assert.ok(error instanceof BrowserError, String(error))
    return error.failure
  }
  return assert.fail('the page opened')
}

async function displayFor(t: TestContext): Promise<string | undefined> {
  if (process.platform !== 'linux' || (process.env['DISPLAY'] ?? '') !== '') return undefined
  const program = ['/usr/bin/Xvfb', '/usr/local/bin/Xvfb'].find((path) => existsSync(path))
  if (program === undefined) return 'A shown browser needs a display, and this Linux machine has neither DISPLAY nor Xvfb'
  const display = `:${90 + Math.floor(Math.random() * 400)}`
  const server = spawn(program, [display, '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'], { stdio: 'ignore' })
  t.after(() => {
    server.kill()
    delete process.env['DISPLAY']
  })
  await delay(500)
  process.env['DISPLAY'] = display
  return undefined
}

test('a page with no viewport of its own is 1280 by 720 (C-077)', async (t) => {
  const site = await serveBrowsersSite(t)
  const page = await opened(t, browser(), { baseUrl: site.url })
  assertOk(await goto(page, '/probe'))
  assert.equal(await contextText(page, 'viewport'), '1280x720')
})

test('the language, time zone, colour scheme, motion, forced colors and screen a target sets are what the page reads (C-082)', async (t) => {
  const site = await serveBrowsersSite(t)
  const context: ContextSettings = { locale: 'de-DE', timezoneId: 'Europe/Berlin', colorScheme: 'dark', reducedMotion: 'reduce', forcedColors: 'active', screen: { width: 1600, height: 900 } }
  const page = await opened(t, browser(), { baseUrl: site.url, context })
  assertOk(await goto(page, '/probe'))
  const read = {
    language: await contextText(page, 'language'),
    zone: await contextText(page, 'zone'),
    offset: await contextText(page, 'offset'),
    dark: await contextText(page, 'dark'),
    reduce: await contextText(page, 'reduce'),
    forced: await contextText(page, 'forced'),
    screen: await contextText(page, 'screen'),
  }
  assert.deepEqual(read, { language: 'de-DE', zone: 'Europe/Berlin', offset: '-60', dark: 'true', reduce: 'true', forced: 'true', screen: '1600x900' })
})

test('a place and the permission to read it reach the page (C-082)', async (t) => {
  const site = await serveBrowsersSite(t)
  const page = await opened(t, browser(), { baseUrl: site.url, context: { geolocation: { latitude: 52.52, longitude: 13.4 }, permissions: ['geolocation'] } })
  assertOk(await goto(page, '/place'))
  const observed = { place: await settled(page, 'place', 'asking'), permission: await settled(page, 'permission', 'asking') }
  contextCase.assertOutcome(t, observed, { place: '52.52,13.4', permission: 'granted' })
})

test('a permission the engine does not know fails the page by name (C-082)', async () => {
  const failure = await refusal(browser().newPage({ context: { permissions: ['no-such-permission'] } }, setupMs))
  assert.equal(failure.class, 'unsupported')
  assert.deepEqual(failure.details, { setting: 'permissions', capability: 'emulation', driver: 'playwright', drives: engine, inputSent: false })
  assert.match(failure.message, /^Not supported: emulation\nThe Playwright driver on \w+ cannot open the page with the permission "no-such-permission", which \w+ does not know: [^\n]*\nLeave it out of permissions for this target\.$/)
})

test('an offline page sends nothing, and a page that blocks service workers registers none (C-082)', async (t) => {
  const site = await serveBrowsersSite(t)
  const offline = await opened(t, browser(), { baseUrl: site.url, context: { offline: true } })
  failureOf(await goto(offline, '/probe'))
  assert.equal(site.requests('/probe'), 0)
  const allowed = await opened(t, browser(), { baseUrl: site.url })
  assertOk(await goto(allowed, '/worker'))
  assert.equal(await settled(allowed, 'worker', 'asking'), 'registered')
  const blocked = await opened(t, browser(), { baseUrl: site.url, context: { serviceWorkers: 'block' } })
  assertOk(await goto(blocked, '/worker'))
  assert.equal(await settled(blocked, 'worker', 'asking'), 'blocked')
})

test('HTTP credentials sign in on their one origin and reach no other site that asks (C-082, R1)', async (t) => {
  const site = await serveBrowsersSite(t, account)
  const elsewhere = await serveBrowsersSite(t, account)
  const page = await opened(t, browser(), { baseUrl: site.url, context: { httpCredentials: { ...account, origin: site.url } } })
  assertOk(await goto(page, '/private'))
  assert.equal(await contextText(page, 'who'), 'Signed in as ada')
  await goto(page, `${elsewhere.url}/private`)
  assert.ok(elsewhere.authorizations().length > 0)
  assert.deepEqual(elsewhere.authorizations().filter(Boolean), [])
})

test("one of Playwright's phones by name lays the page out at its screen (C-076)", async (t) => {
  const site = await serveBrowsersSite(t)
  const device = await playwrightDevice('Pixel 7')
  assert.ok(device !== undefined && device.screen !== undefined)
  const options = { baseUrl: site.url, emulation: device.emulation, context: { screen: device.screen } }
  let observed: Record<string, string | null>
  try {
    const page = await opened(t, browser(), options)
    assertOk(await goto(page, '/probe'))
    observed = { viewport: await contextText(page, 'viewport'), ratio: await contextText(page, 'ratio'), screen: await contextText(page, 'screen') }
  } catch (error) {
    assert.ok(error instanceof BrowserError, String(error))
    observed = { refused: error.failure.message }
  }
  contextCase.assertOutcome(t, observed, { viewport: '412x839', ratio: '2.625', screen: '412x915' })
})

test("an open page changes its viewport's size and keeps its pixel ratio (C-163)", async (t) => {
  const site = await serveBrowsersSite(t)
  const emulation = { viewport: { width: 800, height: 600 }, deviceScaleFactor: 2, touch: false, isMobile: false }
  const page = await opened(t, browser(), { baseUrl: site.url, emulation })
  assertOk(await goto(page, '/probe'))
  assert.equal(await contextText(page, 'viewport'), '800x600')
  assert.ok(page.setViewportSize !== undefined)
  assert.deepEqual(await page.setViewportSize({ width: 500, height: 400 }, 5000), { ok: true, kind: 'setViewportSize' })
  assert.equal((await observeUntil(page, 'viewport', (seen) => seen.text === '500x400')).text, '500x400')
  assert.equal(await contextText(page, 'ratio'), '2')
})

test('a saved state keeps IndexedDB, restores it into a new page, and sends the site nothing (C-084)', async (t) => {
  const site = await serveBrowsersSite(t)
  const first = await opened(t, browser(), { baseUrl: site.url })
  assertOk(await goto(first, '/store'))
  assert.equal(await settled(first, 'stored', 'storing'), 'stored')
  const before = site.requests('/')
  const state = await first.captureState(10_000)
  const origin = state.origins.find((each) => each.origin === site.url)
  assert.equal(origin?.indexedDB?.[0]?.name, 'auth')
  assert.equal(origin?.indexedDB?.[0]?.stores[0]?.records.length, 1)
  const second = await opened(t, browser(), { baseUrl: site.url, storageState: state })
  assert.equal(site.requests('/'), before)
  assertOk(await goto(second, '/stored'))
  assert.equal(await settled(second, 'token', 'reading'), 'token-of-ada since 2026-11-30')
})

test('a shown browser opens a page of 1280 by 720 too (C-075)', async (t) => {
  const display = await displayFor(t)
  if (display !== undefined) {
    t.skip(display)
    return
  }
  const site = await serveBrowsersSite(t)
  const page = await opened(t, await startedHeaded(t), { baseUrl: site.url })
  assertOk(await goto(page, '/probe'))
  assert.equal(await contextText(page, 'viewport'), '1280x720')
})

// --- Device emulation and tap ---

// One of Playwright's phones by name, as a page emulates it.
async function deviceEmulation(name: string): Promise<Emulation> {
  const device = await playwrightDevice(name)
  assert.ok(device !== undefined, name)
  return device.emulation
}

async function emulatedPage(t: TestContext, emulation: Emulation | undefined, mode?: TaskAppMode) {
  const app = await openApp(t, mode === undefined ? {} : { mode })
  const page = await openPage(t, browser(), app.url, emulation === undefined ? {} : { emulation })
  return { app, page }
}

async function readDevice(page: OwnedPage) {
  assertOk(await goto(page, '/device'))
  const read = async (testId: string) => (await observe(page, testId)).text
  return {
    width: await read('width'),
    pixelRatio: await read('pixel-ratio'),
    touch: await read('touch'),
    userAgent: await read('user-agent'),
    userAgentHeader: await read('user-agent-header'),
    clientHints: await read('client-hints'),
    clientHintsHeader: await read('client-hints-header'),
  }
}

test('a named device sets the viewport, pixel ratio, touch screen and user agent, and holds across navigations', async (t) => {
  const pixel = await deviceEmulation('Pixel 9')
  const { page } = await emulatedPage(t, pixel)
  const { clientHints, clientHintsHeader, ...device } = await readDevice(page)
  assert.deepEqual(device, { width: String(pixel.viewport.width), pixelRatio: String(pixel.deviceScaleFactor), touch: 'true', userAgent: pixel.userAgent, userAgentHeader: pixel.userAgent })
  assert.match(clientHints ?? '', /Chrom/)
  assert.match(clientHintsHeader ?? '', /v="\d+"/)

  const { page: iphone } = await emulatedPage(t, await deviceEmulation('iPhone 17'))
  assertOk(await goto(iphone, '/'))
  assert.equal((await readDevice(iphone)).width, '402')
  assertOk(await goto(iphone, '/device'))
  assert.equal((await readDevice(iphone)).width, '402')
})

test('a custom screen without a user agent keeps the browser user agent, and a page without emulation has no touch screen', async (t) => {
  const screen = { viewport: { width: 800, height: 600 }, deviceScaleFactor: 1, touch: false, isMobile: false }
  const { page } = await emulatedPage(t, screen)
  const { clientHints, clientHintsHeader, ...device } = await readDevice(page)
  assert.deepEqual(device, {
    width: '800',
    pixelRatio: '1',
    touch: 'false',
    userAgent: browser().userAgent,
    userAgentHeader: browser().userAgent,
  })
  assert.match(clientHints ?? '', /Chrom/)
  assert.match(clientHintsHeader ?? '', /v="\d+"/)

  const { page: plain } = await emulatedPage(t, undefined)
  const plainDevice = await readDevice(plain)
  assert.equal(plainDevice.touch, 'false')
  assert.equal(plainDevice.userAgent, browser().userAgent)
})

test('tap fires touch and click handlers, click on touch screen reports tap, and tap without touch fails unsupported at once', async (t) => {
  const { app, page: phone } = await emulatedPage(t, await deviceEmulation('Pixel 9'))
  assertOk(await goto(phone, '/device'))
  assert.deepEqual(await tap(phone, 'touch-target'), { ok: true, kind: 'tap', page: { url: `${app.url}/device`, title: 'Device' } })
  assert.equal((await observe(phone, 'touch-events')).text, 'touchstart touchend click:touch')

  const { app: s24App, page: s24 } = await emulatedPage(t, await deviceEmulation('Galaxy S24'))
  assertOk(await goto(s24, '/device'))
  assert.deepEqual(await click(s24, byRole('button', 'Touch me')), { ok: true, kind: 'tap', page: { url: `${s24App.url}/device`, title: 'Device' } })
  assert.equal((await observe(s24, 'touch-events')).text, 'touchstart touchend click:touch')

  const { app: desktopApp, page: desktop } = await emulatedPage(t, undefined)
  assertOk(await goto(desktop, '/device'))
  assert.deepEqual(await click(desktop, 'touch-target'), { ok: true, kind: 'click', page: { url: `${desktopApp.url}/device`, title: 'Device' } })
  assert.equal((await observe(desktop, 'touch-events')).text, 'click:mouse')

  const { page: noTouch } = await emulatedPage(t, undefined)
  assertOk(await goto(noTouch, '/device'))
  const { value: result, ms } = await timed(tap(noTouch, 'touch-target', 5000))
  const refused = failureOf(result)
  assert.equal(refused.class, 'unsupported')
  assert.match(refused.message, /^Not supported: tap\n/)
  assert.equal(refused.details?.['capability'], 'tap')
  assert.equal(refused.details?.['inputSent'], false)
  assert.ok(ms < 500)
  assert.equal((await observe(noTouch, 'touch-events')).text, '')
})

const WIDE_PAGE = `<!doctype html><body style="margin: 0"><div style="width: 2000px; height: 10px"></div>
<button data-testid="far" style="position: fixed; left: 1200px; top: 300px; width: 200px; height: 100px">Far</button>
<p data-testid="status">none</p>
<script>document.querySelector('[data-testid="far"]').addEventListener('click', () => {
  document.querySelector('[data-testid="status"]').textContent = 'tapped at ' + Math.round(visualViewport.scale * 100) + '%'
})</script>`

test('tap reaches zoomed-out phone pages and fixed elements beyond the layout viewport', async (t) => {
  const { app, page } = await emulatedPage(t, await deviceEmulation('Pixel 9'))
  assertOk(await goto(page, '/'))
  assertOk(await fill(page, 'task-title', 'Release checklist'))
  assert.deepEqual(await tap(page, 'save-task'), { ok: true, kind: 'tap', page: { url: `${app.url}/`, title: 'Tasks' } })
  await observeUntil(page, 'saved-task', (seen) => seen.text === 'Release checklist')
  assert.equal(app.submissions(), 1)

  const site = await servePages(t, { '/': WIDE_PAGE })
  const wide = await openPage(t, browser(), site.url, { emulation: await deviceEmulation('Pixel 9') })
  assertOk(await goto(wide, '/'))
  assertOk(await tap(wide, 'far'))
  await observeUntil(wide, 'status', (seen) => seen.text === 'tapped at 25%')
})

test('tap refuses overlays and stops covered-on-press clicks under R7', async (t) => {
  const { app, page } = await emulatedPage(t, await deviceEmulation('Pixel 9'), 'overlay')
  assertOk(await goto(page, '/'))
  const overlay = failureOf(await tap(page, 'save-task', 500))
  assert.equal(overlay.class, 'not_actionable')
  assert.deepEqual(overlay.details, { check: 'hit-target', covering: '<div>', waitedMs: 500 })
  assert.equal(overlay.message, "Could not tap getByTestId('save-task') within 500 ms: another element, <div>, covers its centre.")
  assert.equal(app.submissions(), 0)

  const { app: coverApp, page: coverPage } = await emulatedPage(t, await deviceEmulation('Pixel 9'), 'covered-on-press')
  assertOk(await goto(coverPage, '/'))
  assertOk(await fill(coverPage, 'task-title', 'Release checklist'))
  const covered = failureOf(await tap(coverPage, 'save-task'))
  assert.equal(covered.class, 'not_actionable')
  assert.equal(
    covered.message,
    ruleMessage('R7', 'refused', { happened: `Could not tap getByTestId('save-task'): it took the touch, but the click that follows a tap went to another element, <div data-testid="cover">. Retest stopped the click before the page received it.`, todo: 'Close what covers it first, or check that it belongs there.' }),
  )
  const stoppedEvents = covered.details?.['stoppedEvents']
  assert.ok(typeof stoppedEvents === 'number' && stoppedEvents > 0, JSON.stringify(covered.details))
  assert.deepEqual(covered.details, { check: 'hit-target', interceptedBy: '<div data-testid="cover">', event: 'mousedown', rule: 'R7', stoppedEvents })
  assert.equal((await observe(coverPage, 'saved-task')).text, '')
  assert.equal(coverApp.submissions(), 0)
})

// --- Request routes ---

const fetchFailed = { chromium: 'Failed to fetch', firefox: 'NetworkError when attempting to fetch resource.', webkit: 'Load failed' }[engine]

type RoutesPage = { page: OwnedPage; app: TaskApp; counts: () => Promise<RouteCounts> }

async function routesPage(t: TestContext, options: { proxy?: string } = {}): Promise<RoutesPage> {
  const app = await openApp(t, options.proxy === undefined ? {} : { requireHeader: PROXY_HEADER })
  const page = await openPage(t, browser(), app.url, options.proxy === undefined ? {} : { proxy: { server: options.proxy, bypass: ['<-loopback>'] } })
  const counts = async (): Promise<RouteCounts> => (await (await fetch(`${app.url}/routes/counts`, { headers: { [PROXY_HEADER]: 'the test' } })).json()) as RouteCounts
  return { page, app, counts }
}

async function addRoute(page: OwnedPage, pattern: RoutePattern, answer: RouteAnswerRecord): Promise<void> {
  assert.ok(page.addRouteIn !== undefined)
  assert.deepEqual(await page.addRouteIn('page', pattern, answer, defaultTimeouts.action), { ok: true })
}

async function removeRoute(page: OwnedPage, pattern: RoutePattern): Promise<number> {
  assert.ok(page.removeRoutesIn !== undefined)
  const removed = await page.removeRoutesIn('page', pattern, defaultTimeouts.action)
  assert.ok(removed.ok, JSON.stringify(removed))
  return removed.removed
}

async function routeTextOf(page: OwnedPage, testId: string): Promise<string | null> {
  return (await observe(page, testId)).text
}

const stubbed = { contentType: 'application/json', body: JSON.stringify([{ title: 'Stubbed' }]) }

test('a JSON answer renders on the page, and the server never saw the request it answered', async (t) => {
  const { page, counts } = await routesPage(t)
  await addRoute(page, '**/api/tasks', stubbed)
  assertOk(await goto(page, '/routes'))
  await observeUntil(page, 'tasks-status', (seen) => seen.text === 'loaded 1')
  assert.equal(await routeTextOf(page, 'tasks'), 'Stubbed')
  await observeUntil(page, 'frame-status', (seen) => seen.text === 'frame got from the server')
  await observeUntil(page, 'image-status', (seen) => seen.text === '2x1')
  assert.deepEqual(await counts(), { 'GET /routes/api/frame': 1, 'GET /routes/api/image.png': 1 })
})

test("a refusal fails the page's request with the error it names, and nothing reaches the server", async (t) => {
  const { page, counts } = await routesPage(t)
  await addRoute(page, '**/api/slow', { abort: 'connectionrefused' })
  assertOk(await goto(page, '/routes'))
  assertOk(await click(page, 'slow'))
  await observeUntil(page, 'slow-status', (seen) => seen.text === `slow failed: ${fetchFailed}`)
  await observeUntil(page, 'tasks-status', (seen) => seen.text === 'loaded 1')
  const reached = await counts()
  assert.equal(reached['GET /routes/api/slow'], undefined)
  assert.equal(reached['GET /routes/api/tasks'], 1)
})

test('a regular expression answers the addresses it matches, with the status and body it gives', async (t) => {
  const { page, counts } = await routesPage(t)
  await addRoute(page, { pattern: '\\/api\\/tasks\\/\\d+$', flags: '' }, { status: 404, body: 'Not found' })
  assertOk(await goto(page, '/routes'))
  assertOk(await click(page, 'task-7'))
  await observeUntil(page, 'task-status', (seen) => seen.text === '404 Not found')
  await observeUntil(page, 'tasks-status', (seen) => seen.text === 'loaded 1')
  assert.equal(await routeTextOf(page, 'tasks'), 'Real task')
  assert.equal((await counts())['GET /routes/api/tasks/7'], undefined)
})

test('a body of bytes arrives as those bytes, and a posted form gets the status and headers the route gives', async (t) => {
  const { page, counts } = await routesPage(t)
  await addRoute(page, '**/api/image.png', { contentType: 'image/png', base64: Buffer.from(MOCKED_IMAGE).toString('base64') })
  await addRoute(page, '**/routes/api/tasks', { status: 201, headers: { 'x-saved-by': 'the route' }, contentType: 'application/json', body: '[]' })
  assertOk(await goto(page, '/routes'))
  await observeUntil(page, 'image-status', (seen) => seen.text === '3x2')
  assertOk(await click(page, 'post'))
  await observeUntil(page, 'post-status', (seen) => seen.text === 'posted 201 the route')
  assert.deepEqual(await counts(), { 'GET /routes/api/frame': 1 })
})

test('a later route answers before an earlier one, and unroute takes away the routes of its pattern', async (t) => {
  const { page, counts } = await routesPage(t)
  await addRoute(page, '**/api/tasks', { contentType: 'application/json', body: JSON.stringify([{ title: 'Earlier' }]) })
  await addRoute(page, 'http://*/routes/api/tasks', { contentType: 'application/json', body: JSON.stringify([{ title: 'Later' }]) })
  assertOk(await goto(page, '/routes'))
  await observeUntil(page, 'tasks', (seen) => seen.text === 'Later')
  assert.equal(await removeRoute(page, 'http://*/routes/api/tasks'), 1)
  assertOk(await goto(page, '/routes'))
  await observeUntil(page, 'tasks', (seen) => seen.text === 'Earlier')
  assert.equal(await removeRoute(page, '**/api/tasks'), 1)
  assert.equal(await removeRoute(page, '**/api/tasks'), 0)
  assertOk(await goto(page, '/routes'))
  await observeUntil(page, 'tasks', (seen) => seen.text === 'Real task')
  assert.equal((await counts())['GET /routes/api/tasks'], 1)
})

test("same-origin and cross-origin frames are answered by the page's routes", async (t) => {
  const { page, counts } = await routesPage(t)
  await addRoute(page, '**/api/frame', { body: 'mocked frame' })
  assertOk(await goto(page, '/routes'))
  await observeUntil(page, 'frame-status', (seen) => seen.text === 'frame got mocked frame')
  assert.equal((await counts())['GET /routes/api/frame'], undefined)

  const { page: crossPage, app: crossApp, counts: crossCounts } = await routesPage(t)
  await addRoute(crossPage, '**/api/frame', { body: 'mocked frame' })
  const other = `${crossApp.url.replace('127.0.0.1', 'localhost')}/routes/frame`
  assertOk(await goto(crossPage, `/routes/cross?frame=${encodeURIComponent(other)}`))
  await observeUntil(crossPage, 'frame-status', (seen) => seen.text === 'frame got mocked frame')
  assert.equal((await crossCounts())['GET /routes/api/frame'], undefined)
})

test('a request no route matches goes on through the proxy, and one a route answers reaches neither the proxy nor the server', { skip: engine === 'webkit' && process.platform === 'darwin' ? 'WebKit on macOS takes no proxy on the Playwright driver.' : false }, async (t) => {
  const proxy = await startProxy()
  t.after(() => proxy.close())
  const { page, app, counts } = await routesPage(t, { proxy: proxy.url })
  await addRoute(page, '**/api/tasks', stubbed)
  assertOk(await goto(page, '/routes'))
  await observeUntil(page, 'tasks-status', (seen) => seen.text === 'loaded 1')
  await observeUntil(page, 'frame-status', (seen) => seen.text === 'frame got from the server')
  assert.equal(app.refused(), 0)
  const carried = proxy.requests().map(({ method, target }) => `${method} ${target}`)
  assert.ok(carried.includes(`GET ${app.url}/routes/api/frame`), carried.join('\n'))
  assert.ok(!carried.some((request) => request.includes('/routes/api/tasks')), carried.join('\n'))
  const reached = await counts()
  assert.equal(reached['GET /routes/api/tasks'], undefined)
  assert.equal(reached['GET /routes/api/frame'], 1)
})

test("the page's diagnostics name the route that answered or refused a request, and no other", async (t) => {
  const { page } = await routesPage(t)
  const observations: DiagnosticObservation[] = []
  const sink: DiagnosticSink = { observe: (observation) => observations.push(observation), unreadable: () => undefined, lost: () => undefined }
  assert.ok(page.collectDiagnostics !== undefined)
  const collection = await page.collectDiagnostics(sink, defaultTimeouts.setup)
  t.after(() => collection.stop())
  await addRoute(page, '**/api/tasks', stubbed)
  await addRoute(page, '**/api/slow', { abort: 'connectionrefused' })
  assertOk(await goto(page, '/routes'))
  assertOk(await click(page, 'slow'))
  await observeUntil(page, 'slow-status', (seen) => seen.text === `slow failed: ${fetchFailed}`)
  await observeUntil(page, 'frame-status', (seen) => seen.text === 'frame got from the server')
  const keyOf = (path: string): string => {
    const sent = observations.find((observation) => observation.kind === 'request' && observation.url.endsWith(path))
    assert.ok(sent?.kind === 'request', `the collector heard ${path} sent`)
    return sent.key
  }
  const ended = (path: string): DiagnosticObservation[] => observations.filter((observation) => (observation.kind === 'response' || observation.kind === 'failed') && observation.key === keyOf(path))
  assert.deepEqual(ended('/routes/api/tasks').map((observation) => [observation.kind, 'route' in observation ? observation.route : undefined]), [['response', "'**/api/tasks'"]])
  assert.deepEqual(ended('/routes/api/slow').map((observation) => [observation.kind, 'route' in observation ? observation.route : undefined]), [['failed', "'**/api/slow'"]])
  assert.deepEqual(ended('/routes/api/frame').map((observation) => [observation.kind, 'route' in observation ? observation.route : undefined]), [['response', undefined]])
})

test("a service worker that answers for the page fetches past the page's routes, as Chrome sends its requests", async (t) => {
  const { page, counts } = await routesPage(t)
  assertOk(await goto(page, '/routes/worker'))
  await observeUntil(page, 'worker-status', (seen) => seen.text === 'controlled', 5000)
  await addRoute(page, '**/api/worker', { body: 'mocked' })
  assertOk(await click(page, byTestId('worker-fetch')))
  await observeUntil(page, 'worker-answer', (seen) => seen.text === '200 from the network')
  assert.equal((await counts())['GET /routes/api/worker'], 1)
})

test('Firefox and WebKit answer routes too, and take them away again', { skip: engine === 'chromium' ? false : 'The Chromium suite runs this case for every engine.' }, async (t) => {
  for (const [name, label] of [['firefox', 'Firefox'], ['webkit', 'WebKit']] as const) {
    await t.test(label, async (t) => {
      const previous = process.env['RETEST_TEST_ENGINE']
      process.env['RETEST_TEST_ENGINE'] = name
      const owned = await launch(t).finally(() => {
        if (previous === undefined) delete process.env['RETEST_TEST_ENGINE']
        else process.env['RETEST_TEST_ENGINE'] = previous
      })
      const page = await openPage(t, owned)
      assert.deepEqual(await page.addRouteIn?.('page', '**/api/tasks', stubbed, 1000), { ok: true })
      assert.deepEqual(await page.removeRoutesIn?.('page', '**/api/tasks', 1000), { ok: true, removed: 1 })
    })
  }
})

test('a status Chrome has no phrase of its own for still answers the request, with a plain phrase', async (t) => {
  const { page, counts } = await routesPage(t)
  assertOk(await goto(page, '/routes'))
  for (const status of [299, 520, 599]) {
    await addRoute(page, '**/api/status', { status, body: 'mocked' })
    assertOk(await click(page, 'status'))
    await observeUntil(page, 'status-status', (seen) => seen.text === `${status} Unknown`)
  }
  await addRoute(page, '**/api/status', { status: 404, body: 'mocked' })
  assertOk(await click(page, 'status'))
  await observeUntil(page, 'status-status', (seen) => seen.text === '404 Not Found')
  assert.equal((await counts())['GET /routes/api/status'], undefined)
})

test('a redirect a route answers is marked on its own hop, and the page that follows it is not', async (t) => {
  const { page, counts } = await routesPage(t)
  if (engine === 'webkit') {
    const refused = await page.addRouteIn?.('page', '**/api/jump', { status: 302, headers: { location: '/routes/api/tasks' } }, defaultTimeouts.action)
    assert.equal(refused?.ok === false ? refused.failure.class : undefined, 'unsupported', JSON.stringify(refused))
    assert.match(refused?.ok === false ? refused.failure.message : '', /^Not supported: routes\nThe Playwright driver on WebKit cannot answer page\.route\(\) with a made-up redirect: Playwright's WebKit never follows a made-up 302/)
    assert.equal(await removeRoute(page, '**/api/jump'), 0)
    return
  }
  const observations: DiagnosticObservation[] = []
  const sink: DiagnosticSink = { observe: (observation) => observations.push(observation), unreadable: () => undefined, lost: () => undefined }
  assert.ok(page.collectDiagnostics !== undefined)
  const collection = await page.collectDiagnostics(sink, defaultTimeouts.setup)
  t.after(() => collection.stop())
  await addRoute(page, '**/api/jump', { status: 302, headers: { location: '/routes/api/tasks' } })
  assertOk(await goto(page, '/routes'))
  await observeUntil(page, 'tasks-status', (seen) => seen.text === 'loaded 1')
  assertOk(await click(page, 'jump'))
  await observeUntil(page, 'jump-status', (seen) => seen.text === '200 /routes/api/tasks [{"title":"Real task"}]')
  const sent = observations.find((observation) => observation.kind === 'request' && observation.url.endsWith('/routes/api/jump'))
  assert.ok(sent?.kind === 'request')
  const answers = observations.filter((observation) => observation.kind === 'response' && observation.key.startsWith(sent.key.replace(/#\d+$/, '#')))
  assert.deepEqual(answers.map((observation) => (observation.kind === 'response' ? [observation.status, observation.route] : [])), [
    [302, "'**/api/jump'"],
    [200, undefined],
  ])
  assert.equal((await counts())['GET /routes/api/jump'], undefined)
  assert.equal((await counts())['GET /routes/api/tasks'], 2)
})

test('a page the page opens has routes of its own, so its requests go past the routes of the page that opened it', async (t) => {
  const { page, counts } = await routesPage(t)
  await addRoute(page, '**/api/tasks', { abort: 'connectionrefused' })
  assertOk(await goto(page, '/routes'))
  await observeUntil(page, 'tasks-status', (seen) => seen.text === `tasks failed: ${fetchFailed}`)
  assertOk(await click(page, 'open-popup'))
  const isOpened = async (): Promise<boolean> => {
    const reached = await counts()
    return reached['GET /routes/api/frame'] === 2 && reached['GET /routes/api/tasks'] === 1
  }
  for (let tries = 0; !(await isOpened()); tries += 1) {
    assert.ok(tries < 100, 'the page the link opened never fetched its frame')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.equal((await counts())['GET /routes/api/tasks'], 1)
})

// --- Proxy targets ---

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

async function closedPort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  await new Promise((resolve) => server.close(resolve))
  return address.port
}

async function everyRequestAnswered(page: OwnedPage): Promise<void> {
  await observeUntil(page, 'page-fetch', (seen) => seen.text === 'answered')
  await observeUntil(page, 'worker-fetch', (seen) => seen.text === 'answered by the worker')
  await observeUntil(page, 'frame-status', (seen) => seen.text === 'loaded')
}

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
  assert.equal(app.refused(), 0)
  const { port } = new URL(app.url)
  const carried = carriedTo(proxy, app)
  for (const path of ['', 'data', 'worker.js', 'from-worker']) assert.ok(carried.includes(`GET ${app.url}${PROXY_CHECK_PATH}${path}`), path)
  assert.ok(carried.includes(`GET http://localhost:${port}${PROXY_CHECK_PATH}frame`))
})

test("without <-loopback>, loopback addresses go through the proxy as with it, by Playwright's rule", async (t) => {
  const proxy = await proxyFor(t)
  const app = await openApp(t)
  const around = await openPage(t, browser(), app.url, { proxy: { server: proxy.url, bypass: [] } })
  assertOk(await goto(around, PROXY_CHECK_PATH))
  await everyRequestAnswered(around)
  assert.ok(carriedTo(proxy, app).includes(`GET ${app.url}${PROXY_CHECK_PATH}`))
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
  assert.ok(carried.includes(`GET ${app.url}${PROXY_CHECK_PATH}`))
  assert.deepEqual(carried.filter((request) => request.includes('localhost')), [])
})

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
  if (engine === 'webkit' && !oneProxyWebKit) {
    const message = `Could not open ${address}: the browser sent the request and gave the navigation up without opening a document, as it does for a response with no content or a download. The page stayed on about:blank.`
    assert.deepEqual(failure, { class: 'not_actionable', message, details: { url: address, inputSent: true } })
  } else {
    assert.equal(failure.class, 'setup_failed', JSON.stringify(failure))
    assert.deepEqual(failure.details, { url: address, errorText: proxyWords.tunnel, proxy: proxy.url })
  }
  assert.ok(proxy.requests().some(({ method, target }) => method === 'CONNECT' && address.includes(target)))
})

test('a proxy that asks for credentials gets none, and goto fails as for a site that asks for them', async (t) => {
  const proxy = await proxyFor(t, { challenge: true })
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url, { proxy: { server: proxy.url, bypass: ['<-loopback>'] } })
  const openedResult = await goto(page, '/')
  if (engine === 'webkit') assertOk(openedResult)
  else if (engine === 'firefox') {
    assert.deepEqual(failureOf(openedResult), {
      class: 'setup_failed',
      message: `Could not open ${app.url}/ through the proxy ${proxy.url}: NS_ERROR_PROXY_CONNECTION_REFUSED. The proxy failed, not the app.`,
      details: { url: `${app.url}/`, errorText: 'NS_ERROR_PROXY_CONNECTION_REFUSED', proxy: proxy.url },
    })
  } else {
    assert.deepEqual(failureOf(openedResult), {
      class: 'not_actionable',
      message: `Could not open ${app.url}/: net::ERR_INVALID_AUTH_CREDENTIALS.`,
      details: { url: `${app.url}/`, errorText: 'net::ERR_INVALID_AUTH_CREDENTIALS' },
    })
  }
  assert.equal(app.requests(), 0)
  assert.ok(proxy.requests().length > 0)
})

// --- Screenshots (takePicture) ---

const screenshotScreen = (deviceScaleFactor: number): Emulation => ({ viewport: { width: 400, height: 300 }, deviceScaleFactor, touch: false, isMobile: false })
const bar = [43, 93, 138]
const swatch = [217, 79, 48]
const far = [74, 43, 138]

async function stablePage(t: TestContext, deviceScaleFactor = 1): Promise<OwnedPage | undefined> {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url, { emulation: screenshotScreen(deviceScaleFactor) })
  if (page.takePicture === undefined) {
    t.skip('this engine takes only whole-viewport screenshots, so it has no picture of one element')
    return undefined
  }
  return page
}

async function take(page: OwnedPage, request: PictureRequest): Promise<TakenPicture> {
  assert.ok(page.takePicture !== undefined)
  return page.takePicture(request, 5000)
}

function pictureOf(taken: TakenPicture): { image: RgbaImage; taken: Extract<TakenPicture, { png: Uint8Array }> } {
  assert.ok(taken.ok && 'png' in taken, JSON.stringify(taken))
  return { image: readPng(taken.png), taken }
}

function allOf(image: RgbaImage, colour: number[]): boolean {
  for (let at = 0; at < image.data.length; at += 4) {
    if (image.data[at] !== colour[0] || image.data[at + 1] !== colour[1] || image.data[at + 2] !== colour[2]) return false
  }
  return true
}

function pixel(image: RgbaImage, x: number, y: number): number[] {
  const at = (y * image.width + x) * 4
  return [...image.data.subarray(at, at + 3)]
}

test("the viewport is pictured whole, at the page's scale", async (t) => {
  const page = await stablePage(t)
  if (page === undefined) return
  assertOk(await goto(page, '/stable'))
  const { image, taken } = pictureOf(await take(page, {}))
  assert.deepEqual([image.width, image.height, taken.scale, taken.clip], [400, 300, 1, undefined])
  assert.deepEqual(pixel(image, 10, 10), bar)
  assert.deepEqual(pixel(image, 50, 100), swatch)
})

test('an element is pictured clipped to its box, and at twice the pixels on a screen of scale 2', async (t) => {
  const page = await stablePage(t)
  if (page === undefined) return
  assertOk(await goto(page, '/stable'))
  const { image, taken } = pictureOf(await take(page, { locator: byTestId('swatch') }))
  assert.deepEqual([image.width, image.height, taken.scale], [120, 80, 1])
  assert.deepEqual(taken.clip, { left: 24, top: 64, right: 144, bottom: 144 })
  assert.ok(allOf(image, swatch))
  assert.deepEqual(taken.page?.url.endsWith('/stable'), true)

  const sharp = await stablePage(t, 2)
  if (sharp === undefined) return
  assertOk(await goto(sharp, '/stable'))
  const doubled = pictureOf(await take(sharp, { locator: byTestId('swatch'), scale: 'device' }))
  assert.deepEqual([doubled.image.width, doubled.image.height, doubled.taken.scale], [240, 160, 2])
  assert.ok(allOf(doubled.image, swatch))
  const cssPic = pictureOf(await take(sharp, { locator: byTestId('swatch') }))
  assert.deepEqual([cssPic.image.width, cssPic.image.height, cssPic.taken.scale], [120, 80, 1])
})

test('an element scrolled into view is pictured where it now is, measured from the document', async (t) => {
  const page = await stablePage(t)
  if (page === undefined) return
  assertOk(await goto(page, '/stable?tall=1'))
  const below = await take(page, { locator: byTestId('far') })
  const scrolled = pictureOf(below)
  assert.equal(scrolled.taken.scrolled, true)
  assert.deepEqual([scrolled.image.width, scrolled.image.height], [100, 60])
  assert.ok(scrolled.taken.clip !== undefined && scrolled.taken.clip.top < 300 && scrolled.taken.clip.top >= 0, JSON.stringify(scrolled.taken.clip))
  assert.ok(allOf(scrolled.image, far))
})

test('an element that is missing, hidden or one of several is not pictured, and says which', async (t) => {
  const page = await stablePage(t)
  if (page === undefined) return
  assertOk(await goto(page, '/stable'))
  const missing = await take(page, { locator: byTestId('nowhere') })
  assert.ok(missing.ok && 'target' in missing, JSON.stringify(missing))
  assert.equal(missing.target.count, 0)
  const hidden = await take(page, { locator: byTestId('never') })
  assert.ok(hidden.ok && 'target' in hidden)
  assert.deepEqual(hidden.target, { count: 1, refused: 'hidden' })
  const several = await take(page, { locator: { by: 'css', selector: 'div' } })
  assert.ok(several.ok && 'target' in several)
  assert.ok(several.target.count > 1 && several.target.refused === undefined, JSON.stringify(several.target))
})
