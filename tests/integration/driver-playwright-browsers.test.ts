import type { TestContext } from 'node:test'
import type { NewPageOptions, OwnedPage, WebEngine, WebRuntime } from '../../src/browser/contract.ts'
import type { ContextSettings } from '../../src/protocol/context-settings.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { BrowserError } from '../../src/browser/browser-error.ts'
import { LaunchError } from '../../src/browser/contract.ts'
import { launchPlaywright, playwrightDevice } from '../../src/driver/playwright/index.ts'
import { loadPlaywright } from '../../src/driver/playwright/library.ts'
import { assertOk, browserPath, closeMs, failureOf, goto, observe, observeUntil, scratchFolder, setupMs } from './browser-harness.ts'
import { serveBrowsersSite } from './browsers-site.ts'
import { drivenByPlaywright } from './engines.ts'

// Lane D5 on the Playwright driver, on Chromium, Firefox and WebKit: a page with no viewport of its own (C-077), the
// browser context settings by Playwright's names (C-082), Playwright's devices (C-076), a new viewport on an open page
// (C-163), IndexedDB in a saved state (C-084), a shown browser (C-075), and Chrome's and Edge's channels (C-168). Each
// case reads what the page itself sees.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? false : 'These cases are of the Playwright driver; set RETEST_DRIVER=playwright.'
const account = { username: 'ada', password: 'pass-of-ada-1234' }

async function started(t: TestContext, engine: WebEngine, options: { headless?: boolean; channel?: string } = {}): Promise<WebRuntime> {
  const folder = await scratchFolder(t)
  const program = engine === 'chromium' && options.channel === undefined ? { executablePath: browserPath() } : {}
  const channel = options.channel === undefined ? {} : { channel: options.channel }
  const browser = await launchPlaywright({ engine, ...program, ...channel, headless: options.headless ?? true, logFile: join(folder, 'browser.log') }, setupMs)
  t.after(() => browser.close(closeMs))
  return browser
}

async function opened(t: TestContext, browser: WebRuntime, options: NewPageOptions): Promise<OwnedPage> {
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

for (const engine of engines) {
  test(`${engine}: a page with no viewport of its own is 1280 by 720 (C-077)`, { skip }, async (t) => {
    const site = await serveBrowsersSite(t)
    const page = await opened(t, await started(t, engine), { baseUrl: site.url })
    assertOk(await goto(page, '/probe'))
    assert.equal(await text(page, 'viewport'), '1280x720')
  })

  test(`${engine}: the language, time zone, colour scheme, motion and screen a target sets are what the page reads (C-082)`, { skip }, async (t) => {
    const site = await serveBrowsersSite(t)
    const context: ContextSettings = { locale: 'de-DE', timezoneId: 'Europe/Berlin', colorScheme: 'dark', reducedMotion: 'reduce', screen: { width: 1600, height: 900 } }
    const page = await opened(t, await started(t, engine), { baseUrl: site.url, context })
    assertOk(await goto(page, '/probe'))
    const read = { language: await text(page, 'language'), zone: await text(page, 'zone'), offset: await text(page, 'offset'), dark: await text(page, 'dark'), reduce: await text(page, 'reduce'), screen: await text(page, 'screen') }
    assert.deepEqual(read, { language: 'de-DE', zone: 'Europe/Berlin', offset: '-60', dark: 'true', reduce: 'true', screen: '1600x900' })
  })

  test(`${engine}: forced colors are ${engine === 'webkit' ? 'refused by name, since WebKit does not show them' : 'what the page reads'} (C-082)`, { skip }, async (t) => {
    const site = await serveBrowsersSite(t)
    const browser = await started(t, engine)
    const context: ContextSettings = { forcedColors: 'active' }
    if (engine === 'webkit') {
      assert.deepEqual(await refusal(browser.newPage({ baseUrl: site.url, context }, setupMs)), {
        class: 'unsupported',
        message: 'WebKit on the Playwright driver does not show a page in forced colors, which Playwright does not support there. Leave out forcedColors for this WebKit target, or run it on Chromium or Firefox.',
        details: { capability: 'forcedColors', driver: 'playwright', engine: 'webkit' },
      })
      return
    }
    const page = await opened(t, browser, { baseUrl: site.url, context })
    assertOk(await goto(page, '/probe'))
    assert.equal(await text(page, 'forced'), 'true')
  })

  test(`${engine}: a place and the permission to read it reach the page (C-082)`, { skip }, async (t) => {
    const site = await serveBrowsersSite(t)
    const page = await opened(t, await started(t, engine), { baseUrl: site.url, context: { geolocation: { latitude: 52.52, longitude: 13.4 }, permissions: ['geolocation'] } })
    assertOk(await goto(page, '/place'))
    assert.equal(await settled(page, 'permission', 'asking'), 'granted')
    assert.equal(await settled(page, 'place', 'asking'), '52.52,13.4')
  })

  test(`${engine}: a permission the engine does not know fails the page by name (C-082)`, { skip }, async (t) => {
    const failure = await refusal((await started(t, engine)).newPage({ context: { permissions: ['no-such-permission'] } }, setupMs))
    assert.equal(failure.class, 'unsupported')
    assert.deepEqual(failure.details, { capability: 'permissions', driver: 'playwright', engine })
    assert.match(failure.message, /does not know the permission "no-such-permission", so the page did not open\. Leave it out of permissions for this target: /)
  })

  test(`${engine}: an offline page sends nothing, and a page that blocks service workers registers none (C-082)`, { skip }, async (t) => {
    const site = await serveBrowsersSite(t)
    const browser = await started(t, engine)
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

  test(`${engine}: HTTP credentials sign in on their one origin and reach no other site that asks (C-082, R1)`, { skip }, async (t) => {
    const site = await serveBrowsersSite(t, account)
    const elsewhere = await serveBrowsersSite(t, account)
    const page = await opened(t, await started(t, engine), { baseUrl: site.url, context: { httpCredentials: { ...account, origin: site.url } } })
    assertOk(await goto(page, '/private'))
    assert.equal(await text(page, 'who'), 'Signed in as ada')
    await goto(page, `${elsewhere.url}/private`)
    assert.equal(await text(page, 'who'), 'Not signed in')
    assert.deepEqual(elsewhere.authorizations().filter(Boolean), [], 'the other site was never sent the credentials')
  })

  test(`${engine}: one of Playwright's devices by name sets the screen Playwright gives it (C-076)`, { skip }, async (t) => {
    const site = await serveBrowsersSite(t)
    // Playwright does not lay a page out as a phone's on Firefox, which the driver refuses, so Firefox takes a desktop.
    const name = engine === 'firefox' ? 'Desktop Firefox HiDPI' : 'Pixel 7'
    const device = await playwrightDevice(name)
    assert.ok(device !== undefined)
    const screen = device.screen === undefined ? {} : { context: { screen: device.screen } }
    const page = await opened(t, await started(t, engine), { baseUrl: site.url, emulation: device.emulation, ...screen })
    assertOk(await goto(page, '/probe'))
    const expected = engine === 'firefox' ? { viewport: '1280x720', ratio: '2' } : { viewport: '412x839', ratio: '2.625', screen: '412x915' }
    const read = { viewport: await text(page, 'viewport'), ratio: await text(page, 'ratio'), ...(engine === 'firefox' ? {} : { screen: await text(page, 'screen') }) }
    assert.deepEqual(read, expected)
  })

  test(`${engine}: an open page changes its viewport's size and keeps its pixel ratio (C-163)`, { skip }, async (t) => {
    const site = await serveBrowsersSite(t)
    const emulation = { viewport: { width: 800, height: 600 }, deviceScaleFactor: 2, touch: false, isMobile: false }
    const page = await opened(t, await started(t, engine), { baseUrl: site.url, emulation })
    assertOk(await goto(page, '/probe'))
    assert.equal(await text(page, 'viewport'), '800x600')
    assert.ok(page.setViewportSize !== undefined, 'the page offers setViewportSize')
    assert.deepEqual(await page.setViewportSize({ width: 500, height: 400 }, 5000), { ok: true, kind: 'setViewportSize' })
    assert.equal((await observeUntil(page, 'viewport', (seen) => seen.text === '500x400')).text, '500x400')
    assert.equal(await text(page, 'ratio'), '2')
  })

  test(`${engine}: a saved state keeps IndexedDB, restores it into a new page, and sends the site nothing (C-084)`, { skip }, async (t) => {
    const site = await serveBrowsersSite(t)
    const browser = await started(t, engine)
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

  test(`${engine}: a shown browser opens a page of 1280 by 720 too (C-075)`, { skip }, async (t) => {
    const display = await displayFor(t)
    if (display !== undefined) {
      t.skip(display)
      return
    }
    const site = await serveBrowsersSite(t)
    const page = await opened(t, await started(t, engine, { headless: false }), { baseUrl: site.url })
    assertOk(await goto(page, '/probe'))
    assert.equal(await text(page, 'viewport'), '1280x720')
  })
}

test('webkit: Playwright takes forced colors on WebKit and the page never sees them, which is why the driver refuses them', { skip }, async (t) => {
  const { webkit } = await loadPlaywright()
  const browser = await webkit.launch()
  t.after(() => browser.close())
  const context = await browser.newContext({ forcedColors: 'active' })
  const page = await context.newPage()
  await page.setContent('<p>forced</p>')
  assert.equal(await page.evaluate("matchMedia('(forced-colors: active)').matches"), false)
})

test("chromium: Chrome's stable channel starts through Playwright's channel, where Chrome installs (C-168)", { skip }, async (t) => {
  const site = await serveBrowsersSite(t)
  const browser = await started(t, 'chromium', { channel: 'chrome' })
  assert.equal(browser.product, 'Chrome')
  const page = await opened(t, browser, { baseUrl: site.url })
  assertOk(await goto(page, '/probe'))
  assert.equal(await text(page, 'viewport'), '1280x720')
})

// GitHub's macOS and Windows runners have Edge's stable channel; Retest's Linux image has no Edge, where the driver says
// how to install it.
test("chromium: Edge's stable channel starts where it is installed, and says how to install it where it is not (C-168)", { skip }, async (t) => {
  if (process.platform === 'linux') {
    const failure = await launchFailure(t, 'msedge')
    assert.match(failure, /^Chromium did not start on the Playwright driver: Chromium distribution 'msedge' is not found at \/opt\/microsoft\/msedge\/msedge\. Install it with npx playwright@1\.65\.1 install msedge\.$/)
    return
  }
  const browser = await started(t, 'chromium', { channel: 'msedge' })
  assert.match(browser.product, /Edg/)
})

test("chromium: Chrome's canary channel, which Playwright cannot install, says where to get it (C-168)", { skip: skip || (process.platform === 'linux' ? false : 'Only the Linux image is known to have no Chrome Canary') }, async (t) => {
  const failure = await launchFailure(t, 'chrome-canary')
  assert.match(failure, /Chromium distribution 'chrome-canary' is not found at \/opt\/google\/chrome-canary\/chrome\. Install it from Google's own download page; Playwright's installer does not install chrome-canary\.$/)
})

async function launchFailure(t: TestContext, channel: string): Promise<string> {
  try {
    await started(t, 'chromium', { channel })
  } catch (error) {
    assert.ok(error instanceof LaunchError, String(error))
    return error.message
  }
  return assert.fail(`${channel} started`)
}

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
