import type { TestContext } from 'node:test'
import type { NewPageOptions, OwnedBrowser, OwnedPage } from '../../src/browser/contract.ts'
import type { ContextSettings } from '../../src/protocol/context-settings.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { BrowserError } from '../../src/browser/browser-error.ts'
import { playwrightDevice } from '../../src/driver/playwright/index.ts'
import { assertOk, closeMs, failureOf, goto, observe, observeUntil, scratchFolder, setupMs } from './browser-harness.ts'
import { serveBrowsersSite } from './browsers-site.ts'
import { engineExpectations } from './engine-expectations.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

// Lane D5 on the Playwright driver, a shared suite of the engine under test, which driver-playwright-browsers-firefox and
// -webkit run on Firefox and WebKit: a page with no viewport of its own (C-077), the browser context settings by
// Playwright's names (C-082), Playwright's devices (C-076), a new viewport on an open page (C-163), IndexedDB in a saved
// state (C-084) and a shown browser (C-075). Each case reads what the page itself sees. An engine that ends a case
// otherwise declares it in engine-differences.ts with `driver: 'playwright'`. Retest's own drivers refuse every one of
// these by name (driver-playwright-browsers-run.test.ts), so without RETEST_DRIVER=playwright the suite runs nothing.

const skip = drivenByPlaywright() ? false : 'These cases are of the Playwright driver; set RETEST_DRIVER=playwright.'
const engineCase = engineExpectations('browser-context')
const account = { username: 'ada', password: 'pass-of-ada-1234' }

async function started(t: TestContext, headless = true): Promise<OwnedBrowser> {
  const folder = await scratchFolder(t)
  const browser = await engineUnderTest().launch({ headless, logFile: join(folder, 'browser.log') }, setupMs)
  t.after(() => browser.close(closeMs))
  return browser
}

async function opened(t: TestContext, browser: OwnedBrowser, options: NewPageOptions): Promise<OwnedPage> {
  const page = await browser.newPage(options, setupMs)
  t.after(() => page.dispose(closeMs))
  return page
}

async function text(page: OwnedPage, testId: string): Promise<string | null> {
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

test('a page with no viewport of its own is 1280 by 720 (C-077)', { skip }, async (t) => {
  const site = await serveBrowsersSite(t)
  const page = await opened(t, await started(t), { baseUrl: site.url })
  assertOk(await goto(page, '/probe'))
  assert.equal(await text(page, 'viewport'), '1280x720')
})

test('the language, time zone, colour scheme, motion, forced colors and screen a target sets are what the page reads (C-082)', { skip }, async (t) => {
  const site = await serveBrowsersSite(t)
  const context: ContextSettings = { locale: 'de-DE', timezoneId: 'Europe/Berlin', colorScheme: 'dark', reducedMotion: 'reduce', forcedColors: 'active', screen: { width: 1600, height: 900 } }
  const page = await opened(t, await started(t), { baseUrl: site.url, context })
  assertOk(await goto(page, '/probe'))
  const read = {
    language: await text(page, 'language'),
    zone: await text(page, 'zone'),
    offset: await text(page, 'offset'),
    dark: await text(page, 'dark'),
    reduce: await text(page, 'reduce'),
    forced: await text(page, 'forced'),
    screen: await text(page, 'screen'),
  }
  assert.deepEqual(read, { language: 'de-DE', zone: 'Europe/Berlin', offset: '-60', dark: 'true', reduce: 'true', forced: 'true', screen: '1600x900' })
})

test('a place and the permission to read it reach the page (C-082)', { skip }, async (t) => {
  const site = await serveBrowsersSite(t)
  const page = await opened(t, await started(t), { baseUrl: site.url, context: { geolocation: { latitude: 52.52, longitude: 13.4 }, permissions: ['geolocation'] } })
  assertOk(await goto(page, '/place'))
  const observed = { place: await settled(page, 'place', 'asking'), permission: await settled(page, 'permission', 'asking') }
  engineCase.assertOutcome(t, observed, { place: '52.52,13.4', permission: 'granted' })
})

test('a permission the engine does not know fails the page by name (C-082)', { skip }, async (t) => {
  const engine = engineUnderTest().name
  const failure = await refusal((await started(t)).newPage({ context: { permissions: ['no-such-permission'] } }, setupMs))
  assert.equal(failure.class, 'unsupported')
  assert.deepEqual(failure.details, { setting: 'permissions', capability: 'emulation', driver: 'playwright', drives: engine, inputSent: false })
  assert.match(failure.message, /^Not supported: emulation\nThe Playwright driver on \w+ cannot open the page with the permission "no-such-permission", which \w+ does not know: [^\n]*\nLeave it out of permissions for this target\.$/)
})

test('an offline page sends nothing, and a page that blocks service workers registers none (C-082)', { skip }, async (t) => {
  const site = await serveBrowsersSite(t)
  const browser = await started(t)
  const offline = await opened(t, browser, { baseUrl: site.url, context: { offline: true } })
  failureOf(await goto(offline, '/probe'))
  assert.equal(site.requests('/probe'), 0, 'no request reached the site')
  const allowed = await opened(t, browser, { baseUrl: site.url })
  assertOk(await goto(allowed, '/worker'))
  assert.equal(await settled(allowed, 'worker', 'asking'), 'registered')
  const blocked = await opened(t, browser, { baseUrl: site.url, context: { serviceWorkers: 'block' } })
  assertOk(await goto(blocked, '/worker'))
  assert.equal(await settled(blocked, 'worker', 'asking'), 'blocked')
})

test('HTTP credentials sign in on their one origin and reach no other site that asks (C-082, R1)', { skip }, async (t) => {
  const site = await serveBrowsersSite(t, account)
  const elsewhere = await serveBrowsersSite(t, account)
  const page = await opened(t, await started(t), { baseUrl: site.url, context: { httpCredentials: { ...account, origin: site.url } } })
  assertOk(await goto(page, '/private'))
  assert.equal(await text(page, 'who'), 'Signed in as ada')
  // What a page shows once a challenge goes unanswered is the engine's own; what the other site was sent is the rule.
  await goto(page, `${elsewhere.url}/private`)
  assert.ok(elsewhere.authorizations().length > 0, 'the other site asked')
  assert.deepEqual(elsewhere.authorizations().filter(Boolean), [], 'the other site was never sent the credentials')
})

test("one of Playwright's phones by name lays the page out at its screen (C-076)", { skip }, async (t) => {
  const site = await serveBrowsersSite(t)
  const device = await playwrightDevice('Pixel 7')
  assert.ok(device !== undefined && device.screen !== undefined)
  const browser = await started(t)
  const options = { baseUrl: site.url, emulation: device.emulation, context: { screen: device.screen } }
  let observed: Record<string, string | null>
  try {
    const page = await opened(t, browser, options)
    assertOk(await goto(page, '/probe'))
    observed = { viewport: await text(page, 'viewport'), ratio: await text(page, 'ratio'), screen: await text(page, 'screen') }
  } catch (error) {
    assert.ok(error instanceof BrowserError, String(error))
    observed = { refused: error.failure.message }
  }
  engineCase.assertOutcome(t, observed, { viewport: '412x839', ratio: '2.625', screen: '412x915' })
})

test("an open page changes its viewport's size and keeps its pixel ratio (C-163)", { skip }, async (t) => {
  const site = await serveBrowsersSite(t)
  const emulation = { viewport: { width: 800, height: 600 }, deviceScaleFactor: 2, touch: false, isMobile: false }
  const page = await opened(t, await started(t), { baseUrl: site.url, emulation })
  assertOk(await goto(page, '/probe'))
  assert.equal(await text(page, 'viewport'), '800x600')
  assert.ok(page.setViewportSize !== undefined, 'the page offers setViewportSize')
  assert.deepEqual(await page.setViewportSize({ width: 500, height: 400 }, 5000), { ok: true, kind: 'setViewportSize' })
  assert.equal((await observeUntil(page, 'viewport', (seen) => seen.text === '500x400')).text, '500x400')
  assert.equal(await text(page, 'ratio'), '2')
})

test('a saved state keeps IndexedDB, restores it into a new page, and sends the site nothing (C-084)', { skip }, async (t) => {
  const site = await serveBrowsersSite(t)
  const browser = await started(t)
  const first = await opened(t, browser, { baseUrl: site.url })
  assertOk(await goto(first, '/store'))
  assert.equal(await settled(first, 'stored', 'storing'), 'stored')
  const before = site.requests('/')
  const state = await first.captureState(10_000)
  const origin = state.origins.find((each) => each.origin === site.url)
  assert.equal(origin?.indexedDB?.[0]?.name, 'auth')
  assert.equal(origin?.indexedDB?.[0]?.stores[0]?.records.length, 1)
  const second = await opened(t, browser, { baseUrl: site.url, storageState: state })
  assert.equal(site.requests('/'), before, 'saving and restoring sent the site no request')
  assertOk(await goto(second, '/stored'))
  assert.equal(await settled(second, 'token', 'reading'), 'token-of-ada since 2026-11-30')
})

test('a shown browser opens a page of 1280 by 720 too (C-075)', { skip }, async (t) => {
  const display = await displayFor(t)
  if (display !== undefined) {
    t.skip(display)
    return
  }
  const site = await serveBrowsersSite(t)
  const page = await opened(t, await started(t, false), { baseUrl: site.url })
  assertOk(await goto(page, '/probe'))
  assert.equal(await text(page, 'viewport'), '1280x720')
})

// A shown browser needs a display. On Linux without one, a virtual display is started for the case when Xvfb is there,
// and the case is skipped by name when it is not. Returns why the case cannot run, or undefined.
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
  await delay(500) // Xvfb takes its socket within a moment; the launch fails by name if it has not.
  process.env['DISPLAY'] = display
  return undefined
}
