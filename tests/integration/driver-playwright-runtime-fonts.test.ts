import type { WebEngine } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { loadPlaywright } from '../../src/driver/playwright/library.ts'
import { assertOk, browserPath, closeMs, goto, scratchFolder, servePages, setupMs } from './browser-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// A measurement for lane B7, on macOS: which font each CSS generic family resolves to on each engine, headless as the
// driver runs it and in a window, as a person's browser shows it. Lane B5 found that headless Chrome under Playwright
// takes `monospace` as Courier where a window takes Menlo, and the driver now sets Menlo; this asks the same of Firefox
// and WebKit, and of Chrome through the driver. A line of text in each generic family is measured beside the same line
// in fonts macOS has, and each family is told by the fonts it measures as. Chromium headless is driven through the
// driver, so its line shows the fix; every other way through Playwright itself. Nothing is asserted of which font a
// family is: the case reports it, and asserts only that Chromium through the driver measures as its window does.

const skip = !drivenByPlaywright() ? 'These cases measure the Playwright driver; set RETEST_DRIVER=playwright.' : process.platform !== 'darwin' ? 'The question is of macOS, where lane B5 found the difference.' : false

const generics = ['monospace', 'serif', 'sans-serif', 'system-ui', 'cursive', 'fantasy', 'ui-monospace'] as const
const named = ['Menlo', 'Monaco', 'Courier', 'Courier New', 'SF Mono', 'Times', 'Times New Roman', 'Helvetica', 'Helvetica Neue', 'Arial', 'Apple Chancery', 'Papyrus', 'Comic Sans MS', '-apple-system', 'Lucida Grande'] as const
const line = 'Hamburgefonstiv 0123 mmm iii'

function spanId(family: string): string {
  return `f-${family.replace(/[^A-Za-z0-9]/g, '-')}`
}

const page = `<!doctype html><meta charset="utf-8"><title>Fonts</title><body style="margin:0">${[...generics, ...named]
  .map((family, index) => `<span id="${spanId(family)}" style="position:absolute;left:0;top:${index * 40}px;white-space:nowrap;font-size:24px;font-family:${family.includes(' ') ? `'${family}'` : family}">${line}</span>`)
  .join('')}</body>`

type Box = { readonly width: number; readonly height: number }
type Measured = Readonly<Record<string, Box>>

// Reads every line's box through Playwright's own world, from a Playwright page.
async function measure(read: (id: string) => Promise<Box | null>): Promise<Measured> {
  const boxes: Record<string, Box> = {}
  for (const family of [...generics, ...named]) {
    const box = await read(spanId(family))
    assert.ok(box !== null, `the line in ${family} has a box`)
    boxes[family] = { width: Math.round(box.width * 100) / 100, height: Math.round(box.height * 100) / 100 }
  }
  return boxes
}

// Each generic family, by the named fonts whose line measures the same, width and height.
function told(boxes: Measured): Record<string, string> {
  return Object.fromEntries(generics.map((family) => {
    const box = boxes[family]
    const same = named.filter((name) => box !== undefined && boxes[name]?.width === box.width && boxes[name]?.height === box.height)
    return [family, same.length === 0 ? `no font named here (${box?.width} by ${box?.height})` : same.join(' or ')]
  }))
}

async function inWindowOrHeadless(engine: WebEngine, headless: boolean, url: string): Promise<Measured> {
  const library = await loadPlaywright()
  const browser = await library[engine].launch({ headless, ...(engine === 'chromium' ? { executablePath: browserPath() } : {}) })
  try {
    const opened = await (await browser.newContext()).newPage()
    await opened.goto(url)
    return await measure((id) => opened.locator(`#${id}`).boundingBox())
  } finally {
    await browser.close()
  }
}

for (const engine of ['chromium', 'firefox', 'webkit'] as const) {
  test(`${engine} on macOS: the font each generic family is, headless and in a window`, { skip, timeout: 120_000 }, async (t) => {
    const site = await servePages(t, { '/': page })
    const windowed = await inWindowOrHeadless(engine, false, `${site.url}/`)
    const headless = await inWindowOrHeadless(engine, true, `${site.url}/`)
    if (engine === 'chromium') {
      // Through the driver, which sets the fixed font of a Chromium page on macOS, a monospace line measures as it does
      // in a window of the same Chrome.
      const folder = await scratchFolder(t)
      const browser = await launchPlaywright({ engine, executablePath: browserPath(), headless: true, logFile: join(folder, 'browser.log') }, setupMs)
      t.after(() => browser.close(closeMs))
      const session = await browser.newPage({ baseUrl: site.url }, setupMs)
      t.after(() => session.dispose(closeMs))
      assertOk(await goto(session, '/'))
      const result = await session.execute({ kind: 'observeLayout', locator: { by: 'css', selector: `#${spanId('monospace')}` } }, setupMs)
      assert.ok(result.ok && result.kind === 'observeLayout', JSON.stringify(result))
      const element = result.observation.targets[0]?.element
      assert.ok(element !== undefined)
      const driven = { width: Math.round((element.box.right - element.box.left) * 100) / 100, height: Math.round((element.box.bottom - element.box.top) * 100) / 100 }
      t.diagnostic(`chromium headless through the driver: the monospace line measures ${JSON.stringify(driven)}, in a window ${JSON.stringify(windowed['monospace'])}`)
      const inWindow = windowed['monospace']
      assert.ok(inWindow !== undefined)
      // The layout look and Playwright's box read the same client rect, the look perhaps rounded, so they agree within half a pixel.
      assert.ok(Math.abs(driven.width - inWindow.width) < 0.5 && Math.abs(driven.height - inWindow.height) < 0.5, 'through the driver a monospace line measures as in a window of the same Chrome')
    }
    t.diagnostic(`${engine} in a window: ${JSON.stringify(told(windowed))}`)
    t.diagnostic(`${engine} headless${engine === 'chromium' ? ', through Playwright itself' : ''}: ${JSON.stringify(told(headless))}`)
    const differ = generics.filter((family) => JSON.stringify(windowed[family]) !== JSON.stringify(headless[family]))
    t.diagnostic(`${engine}: the families that measure otherwise headless than in a window: ${differ.join(', ') || 'none'}`)
  })
}
