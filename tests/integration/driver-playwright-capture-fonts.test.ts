import type { TestContext } from 'node:test'
import type { OwnedPage } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { launchBrowser } from '../../src/browser/launch.ts'
import { loadPlaywright } from '../../src/driver/playwright/library.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { closeMs, scratchFolder, servePages, setupMs } from './browser-harness.ts'
import { browserPath } from '../support/test-browser.ts'
import { drivenByPlaywright } from './engines.ts'

// Why a clipped 16 px monospace line measures a pixel shorter on macOS under the Playwright driver than under Retest's
// own Chromium driver, with the same Chrome and the same measuring code. Each way of starting Chrome measures the same
// page: the line's bottom and how far its words run past its box, and the width of ten letters in the generic monospace
// family and in Menlo and Courier by name, which says which font monospace became.

const skip = drivenByPlaywright() ? false : 'the font measure compares the Playwright driver with Retest\'s own, and RETEST_DRIVER is not playwright'

const page = `<!doctype html><html><body style="margin:0">
<p id="cut" style="position:absolute;left:300px;top:64px;width:60px;overflow:hidden;white-space:nowrap;margin:0;font:16px monospace">a sentence much wider than its box</p>
<span id="monospace" style="position:absolute;left:0;top:200px;font:16px monospace">mmmmmmmmmm</span>
<span id="menlo" style="position:absolute;left:0;top:240px;font:16px Menlo">mmmmmmmmmm</span>
<span id="courier" style="position:absolute;left:0;top:280px;font:16px Courier">mmmmmmmmmm</span>
</body></html>`

type Measured = { readonly bottom: number; readonly overrun: number; readonly monospace: number; readonly menlo: number; readonly courier: number }

const readSource = `(() => {
  const box = (id) => document.getElementById(id).getBoundingClientRect()
  const cut = document.getElementById('cut')
  return { bottom: box('cut').bottom, overrun: cut.scrollWidth - cut.clientWidth, monospace: box('monospace').width, menlo: box('menlo').width, courier: box('courier').width }
})()`

async function oldDriver(t: TestContext, url: string): Promise<{ measured: Measured; product: string }> {
  const folder = await scratchFolder(t)
  const browser = await launchBrowser({ executablePath: browserPath(), logFile: join(folder, 'old.log'), headless: true })
  t.after(() => browser.close(closeMs))
  const opened: OwnedPage = await browser.newPage({ baseUrl: url }, setupMs)
  t.after(() => opened.dispose(closeMs))
  assert.ok((await opened.execute({ kind: 'goto', url: '/' }, defaultTimeouts.navigation)).ok)
  const box = async (id: string): Promise<{ left: number; right: number; bottom: number }> => {
    const result = await opened.execute({ kind: 'observeLayout', locator: { by: 'css', selector: `#${id}` }, words: true }, defaultTimeouts.action)
    assert.ok(result.ok && result.kind === 'observeLayout', JSON.stringify(result))
    const element = result.observation.targets[0]?.element
    assert.ok(element !== undefined)
    return { left: element.box.left, right: element.box.right, bottom: element.box.bottom }
  }
  const cut = await box('cut')
  const words = await opened.execute({ kind: 'observeLayout', locator: { by: 'css', selector: '#cut' }, words: true }, defaultTimeouts.action)
  assert.ok(words.ok && words.kind === 'observeLayout')
  const width = async (id: string): Promise<number> => {
    const measured = await box(id)
    return measured.right - measured.left
  }
  return { measured: { bottom: cut.bottom, overrun: words.observation.targets[0]?.element?.cut ?? -1, monospace: await width('monospace'), menlo: await width('menlo'), courier: await width('courier') }, product: `${browser.product} ${browser.version}` }
}

type Way = { readonly name: string; readonly headless: boolean; readonly args?: readonly string[]; readonly ignoreDefaultArgs?: true | readonly string[]; readonly fixedFont?: string; readonly noViewport?: true; readonly locale?: string }

async function playwrightWay(url: string, way: Way): Promise<Measured> {
  const { chromium } = await loadPlaywright()
  const browser = await chromium.launch({
    executablePath: browserPath(),
    headless: way.headless,
    ...(way.args === undefined ? {} : { args: [...way.args] }),
    ...(way.ignoreDefaultArgs === undefined ? {} : { ignoreDefaultArgs: way.ignoreDefaultArgs === true ? true : [...way.ignoreDefaultArgs] }),
    timeout: setupMs,
  })
  try {
    const context = await browser.newContext({ ...(way.noViewport === true ? { viewport: null } : {}), ...(way.locale === undefined ? {} : { locale: way.locale }) })
    const opened = await context.newPage()
    if (way.fixedFont !== undefined) await (await context.newCDPSession(opened)).send('Page.setFontFamilies', { fontFamilies: { fixed: way.fixedFont } })
    await opened.goto(url)
    const measured: unknown = await opened.evaluate(readSource)
    return measured as Measured
  } finally {
    await browser.close()
  }
}

// The old driver's switches beside Playwright's own, by name.
const oldArguments = ['--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-field-trial-config', '--disable-features=SpareRendererForSitePerProcess', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling', ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []), '--headless']

test('which way of starting Chrome gives the clipped monospace line its height', { skip, timeout: 300_000 }, async (t) => {
  const site = await servePages(t, { '/': page })
  const old = await oldDriver(t, site.url)
  t.diagnostic(`old driver (${old.product}): ${JSON.stringify(old.measured)}`)
  const ways: Way[] = [
    { name: 'Playwright, headless, its own switches', headless: true },
    { name: 'Playwright, headless, the fixed font set to Menlo as the old driver sets it', headless: true, fixedFont: 'Menlo' },
    { name: 'Playwright, headless, only the old driver\'s switches', headless: true, ignoreDefaultArgs: true, args: [`--user-data-dir=${await scratchFolder(t)}`, '--remote-debugging-pipe', ...oldArguments, '--no-startup-window'] },
    { name: 'Playwright, headless, without --hide-scrollbars', headless: true, ignoreDefaultArgs: ['--hide-scrollbars'] },
    { name: 'Playwright, headless, without --blink-settings', headless: true, ignoreDefaultArgs: ['--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4'] },
    { name: 'Playwright, headless, without --force-color-profile=srgb', headless: true, ignoreDefaultArgs: ['--force-color-profile=srgb'] },
    ...(process.platform === 'linux' ? [] : [{ name: 'Playwright, a window as a person\'s Chrome shows', headless: false }]),
    { name: 'Playwright, headless, no viewport emulated', headless: true, noViewport: true },
    { name: 'Playwright, headless, locale en-US', headless: true, locale: 'en-US' },
    { name: 'Playwright, headless, --lang=en-US', headless: true, args: ['--lang=en-US'] },
    { name: 'Playwright, headless, no viewport emulated, only the old driver\'s switches', headless: true, noViewport: true, ignoreDefaultArgs: true, args: [`--user-data-dir=${await scratchFolder(t)}`, '--remote-debugging-pipe', ...oldArguments, '--no-startup-window'] },
  ]
  for (const way of ways) {
    try {
      t.diagnostic(`${way.name}: ${JSON.stringify(await playwrightWay(site.url, way))}`)
    } catch (error) {
      t.diagnostic(`${way.name}: could not measure: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`)
    }
  }
})
