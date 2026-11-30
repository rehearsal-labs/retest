import type { TestContext } from 'node:test'
import type { Emulation, WebEngine, WebRuntime, WebSession } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { BrowserError } from '../../src/browser/browser-error.ts'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { assertOk, browserPath, closeMs, goto, observe, openApp, scratchFolder, setupMs } from './browser-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// The screens a page emulates on the Playwright driver, on each of its three engines: the viewport, the pixel ratio, a
// touch screen and a user agent of its own hold for every document the page opens, and a phone's layout, which
// Playwright does not support on Firefox, is refused there by name as the page opens. Chromium's own cases, its client
// hints among them, are in browser-emulation.test.ts.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? false : 'These cases are of the Playwright driver; set RETEST_DRIVER=playwright.'

const ownScreen: Emulation = { viewport: { width: 800, height: 600 }, deviceScaleFactor: 1, touch: false, isMobile: false }
const touchScreen: Emulation = { viewport: { width: 700, height: 500 }, deviceScaleFactor: 2, touch: true, isMobile: false, userAgent: 'Retest touch screen/1.0' }
const phone: Emulation = { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, touch: true, isMobile: true, userAgent: 'Retest phone/1.0 Mobile' }

async function started(t: TestContext, engine: WebEngine): Promise<WebRuntime> {
  const folder = await scratchFolder(t)
  const program = engine === 'chromium' ? { executablePath: browserPath() } : {}
  const browser = await launchPlaywright({ engine, ...program, headless: true, logFile: join(folder, 'browser.log') }, setupMs)
  t.after(() => browser.close(closeMs))
  return browser
}

async function screenOf(t: TestContext, browser: WebRuntime, emulation: Emulation) {
  const app = await openApp(t)
  const page = await browser.newPage({ baseUrl: app.url, emulation }, setupMs)
  t.after(() => page.dispose(closeMs))
  return { app, page }
}

async function readScreen(page: WebSession) {
  assertOk(await goto(page, '/device'))
  const read = async (testId: string) => (await observe(page, testId)).text
  return { width: await read('width'), pixelRatio: await read('pixel-ratio'), touch: await read('touch'), userAgent: await read('user-agent'), userAgentHeader: await read('user-agent-header') }
}

for (const engine of engines) {
  test(`${engine}: a screen of its own sets the viewport and the pixel ratio, with the browser's own user agent and no touch screen`, { skip }, async (t) => {
    const browser = await started(t, engine)
    const { page } = await screenOf(t, browser, ownScreen)
    assert.deepEqual(await readScreen(page), { width: '800', pixelRatio: '1', touch: 'false', userAgent: browser.userAgent, userAgentHeader: browser.userAgent })
  })

  test(`${engine}: a touch screen with a user agent of its own holds for every document the page opens`, { skip }, async (t) => {
    const browser = await started(t, engine)
    const { page } = await screenOf(t, browser, touchScreen)
    const expected = { width: '700', pixelRatio: '2', touch: 'true', userAgent: 'Retest touch screen/1.0', userAgentHeader: 'Retest touch screen/1.0' }
    assert.deepEqual(await readScreen(page), expected)
    assertOk(await goto(page, '/'))
    assert.deepEqual(await readScreen(page), expected)
  })

  test(`${engine}: a phone's layout is ${engine === 'firefox' ? 'refused by name as the page opens' : 'laid out at its width'}`, { skip }, async (t) => {
    const browser = await started(t, engine)
    if (engine !== 'firefox') {
      const { page } = await screenOf(t, browser, phone)
      assert.deepEqual(await readScreen(page), { width: '412', pixelRatio: '2.625', touch: 'true', userAgent: 'Retest phone/1.0 Mobile', userAgentHeader: 'Retest phone/1.0 Mobile' })
      return
    }
    await assert.rejects(browser.newPage({ emulation: phone }, setupMs), (error: unknown) => {
      assert.ok(error instanceof BrowserError)
      assert.deepEqual(error.failure, {
        class: 'unsupported',
        message: 'Not supported: mobileLayout\nThe Playwright driver on Firefox cannot lay a page out as a phone does, which Playwright does not support on Firefox.\nGive this Firefox target a screen with isMobile false, or run it on Chromium or WebKit.',
        details: { capability: 'mobileLayout', driver: 'playwright', drives: 'firefox', inputSent: false },
      })
      return true
    })
  })
}
