import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/driver/contract.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { AgentHost, withStandInBrowsers } from '../../src/agent/host.ts'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { sendAction } from '../../src/runner/before-action.ts'
import { SessionBudget } from '../../src/runner/sessions.ts'
import { closeMs, goto, scratchFolder, servePages, setupMs } from './browser-harness.ts'

// A temporary probe for round 8: where a click at a point lands on each engine, at device scale 1 and 2, on a box whose
// top is a whole, a quarter or a half CSS pixel, through the driver's own path (sendAction) and through a door session.
// It prints what the page saw and asserts nothing.

const said: LocatorRecipe = { by: 'testId', value: 'said' }
const pad: LocatorRecipe = { by: 'testId', value: 'pad' }

function pageAt(top: string): string {
  return `<!doctype html><title>Point</title><style>body { margin: 0 }</style>
<div id="pad" data-testid="pad" style="position: absolute; left: 40px; top: ${top}; width: 200px; height: 100px; background: #ddd"></div>
<p id="said" data-testid="said" style="position: absolute; top: 300px">nothing yet</p>
<script>
  pad.addEventListener('click', (event) => {
    const box = pad.getBoundingClientRect()
    said.textContent = 'offset ' + event.offsetX + ',' + event.offsetY + ' client ' + event.clientX + ',' + event.clientY + ' top ' + box.top + ' dpr ' + devicePixelRatio
  })
</script>`
}

// The door's own pointer page of agent-sessions, the case that was red on WebKit on macOS.
const doorPage = `<!doctype html><title>Pointer</title>
<button type="button" data-testid="twice">Twice</button>
<div id="pad" data-testid="pad" style="width: 200px; height: 100px; background: #ddd"></div>
<p id="said" data-testid="said">nothing yet</p>
<script>
  pad.addEventListener('click', (event) => {
    const box = pad.getBoundingClientRect()
    said.textContent = 'offset ' + event.offsetX + ',' + event.offsetY + ' client ' + event.clientX + ',' + event.clientY + ' top ' + box.top + ' dpr ' + devicePixelRatio
  })
</script>`

const pages: Record<string, string> = { '/whole': pageAt('40px'), '/quarter': pageAt('40.25px'), '/half': pageAt('40.5px'), '/door': doorPage }

async function textOf(execute: (locator: LocatorRecipe) => Promise<string>): Promise<string> {
  for (let tries = 0; tries < 20; tries += 1) {
    const text = await execute(said)
    if (text !== 'nothing yet') return text
    await new Promise((resolve) => setTimeout(resolve, 100)) // a short poll for the page's answer, as waitForText does
  }
  return 'nothing yet'
}

for (const engine of ['chromium', 'firefox', 'webkit'] as const satisfies readonly WebEngine[]) {
  for (const scale of [1, 2]) {
    test(`probe: a click at 30,20 on ${engine} at device scale ${scale}`, { timeout: 300_000 }, async (t: TestContext) => {
      const site = await servePages(t, pages)
      const folder = await scratchFolder(t)
      const emulation = { viewport: { width: 800, height: 600 }, deviceScaleFactor: scale, touch: false, isMobile: false }
      const browser = await launchPlaywright({ engine, headless: true, logFile: join(folder, 'browser.log') }, setupMs)
      t.after(() => browser.close(closeMs))
      for (const path of Object.keys(pages)) {
        const page = await browser.newPage({ baseUrl: site.url, emulation }, setupMs)
        assert.equal((await goto(page, path)).ok, true)
        const clicked = await sendAction(page, { kind: 'click', locator: pad, position: { x: 30, y: 20 } }, 10_000)
        const text = await textOf(async (locator) => {
          const read = await page.execute({ kind: 'observe', locator }, 5000)
          return read.ok && read.kind === 'observe' ? (read.observation.text ?? '') : 'unread'
        })
        t.diagnostic(`driver  ${engine} scale ${scale} ${path}: ${clicked.ok ? 'clicked' : clicked.failure.message} -> ${text}`)
        await page.dispose(closeMs)
      }
      const host = withStandInBrowsers(new AgentHost({ targets: { web: { engine, executablePath: '/unused' } }, budget: new SessionBudget({ perOwner: 4, host: 4 }), logFolder: folder }), {
        [engine]: async (options: { logFile: string; headless: boolean }, timeoutMs: number) => {
          const launched = await launchPlaywright({ engine, headless: true, logFile: options.logFile }, timeoutMs)
          return new Proxy(launched, {
            get(target, name) {
              if (name === 'newPage') return (pageOptions: object, ms: number) => target.newPage({ ...pageOptions, emulation }, ms)
              const value: unknown = Reflect.get(target, name, target)
              return typeof value === 'function' ? value.bind(target) : value
            },
          })
        },
      })
      t.after(() => host.close())
      for (const path of Object.keys(pages)) {
        const opened = await host.open({ owner: 'probe', app: 'web', purpose: 'discovery', target: 'web', engine, baseUrl: site.url })
        assert.ok(opened.ok, opened.ok ? '' : opened.failure.message)
        const { session } = opened
        await session.act({ kind: 'goto', url: path })
        const clicked = await session.act({ kind: 'click', locator: pad, position: { x: 30, y: 20 } })
        const text = await textOf(async (locator) => {
          const read = await session.observe(locator)
          return read.ok ? (read.look.observation.text ?? '') : 'unread'
        })
        t.diagnostic(`door    ${engine} scale ${scale} ${path}: ${clicked.result.ok ? 'clicked' : clicked.result.failure.message} -> ${text}`)
        await session.end()
      }
    })
  }
}
