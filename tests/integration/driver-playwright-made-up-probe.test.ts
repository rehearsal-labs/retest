import type { WebEngine } from '../../src/browser/contract.ts'
import type { Browser, Frame, Page, Request, Response, Route } from '../../src/driver/playwright/library.ts'
import { test } from 'node:test'
import { loadPlaywright } from '../../src/driver/playwright/library.ts'
import { browserPath, servePages } from './browser-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// A measurement for lane B10, not a proof: what each engine tells Playwright's client when a page goes back onto a
// document a route once served, moves within its document, opens a popup a made-up page writes, and loads a made-up
// frame. Each case writes what it heard into the test's output and asserts nothing.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? undefined : 'A measurement of the Playwright driver; set RETEST_DRIVER=playwright to run it.'

type Heard = string[]

function listen(page: Page, heard: Heard, label: string): void {
  const name = (frame: Frame | undefined): string => (frame === undefined ? 'no frame' : frame === page.mainFrame() ? 'main' : `frame ${frame.url()}`)
  const frameOf = (request: Request): Frame | undefined => {
    try {
      return request.frame()
    } catch {
      return undefined
    }
  }
  page.on('request', (request: Request) => { if (request.isNavigationRequest()) heard.push(`${label} request ${request.url()} ${name(frameOf(request))}`) })
  page.on('response', (response: Response) => { if (response.request().isNavigationRequest()) heard.push(`${label} response ${response.status()} ${response.url()} ${name(frameOf(response.request()))}`) })
  page.on('framenavigated', (frame: Frame) => heard.push(`${label} committed ${frame.url()} ${name(frame)}`))
  page.on('load', () => heard.push(`${label} load`))
}

async function documentToken(frame: Frame): Promise<string> {
  const text = await frame.locator('retest-look=n').textContent({ timeout: 5000 }).catch((error: unknown) => `unread: ${String(error).split('\n')[0]}`)
  return /"document":"([^"]*)"/.exec(text ?? '')?.[1] ?? `no token in ${text}`
}

async function launch(engine: WebEngine): Promise<Browser> {
  const library = await loadPlaywright()
  return library[engine].launch({ headless: true, ...(engine === 'chromium' ? { executablePath: browserPath() } : {}) })
}

for (const engine of engines) {
  test(`${engine}: what the client hears going back onto a document a route served, after the route went`, { skip }, async (t) => {
    const site = await servePages(t, { '/a': '<!doctype html><p>Server A</p><input aria-label="Password">', '/b': '<!doctype html><p>Server B</p>' })
    const browser = await launch(engine)
    t.after(() => browser.close())
    const context = await browser.newContext({ baseURL: site.url })
    const page = await context.newPage()
    const heard: Heard = []
    listen(page, heard, 'page')
    context.on('response', (response) => { if (response.request().isNavigationRequest()) heard.push(`context response ${response.url()}`) })
    const handler = (route: Route): Promise<void> => route.fulfill({ status: 200, contentType: 'text/html', headers: { 'cache-control': 'max-age=600' }, body: '<!doctype html><p>Made up A</p><input aria-label="Password">' })
    await page.route('**/a', handler)
    await page.goto('/a')
    heard.push(`token after goto a: ${await documentToken(page.mainFrame())} text ${await page.locator('p').textContent()}`)
    await page.goto('/b')
    await page.unroute('**/a', handler)
    heard.push('--- goBack')
    await page.goBack()
    heard.push(`token after goBack: ${await documentToken(page.mainFrame())} text ${await page.locator('p').textContent()}`)
    heard.push('--- goForward, goBack')
    await page.goForward()
    await page.goBack()
    heard.push(`token after second goBack: ${await documentToken(page.mainFrame())} text ${await page.locator('p').textContent()}`)
    heard.push('--- pushState')
    const before = await documentToken(page.mainFrame())
    await page.evaluate("history.pushState(null, '', '/x')")
    await page.waitForTimeout(100)
    heard.push(`token before ${before} after pushState ${await documentToken(page.mainFrame())}`)
    t.diagnostic(`${engine}:\n${heard.join('\n')}`)
  })

  test(`${engine}: which popups a page opens Playwright hands over: on about:blank, with no address, written into, or on an address`, { skip }, async (t) => {
    const scripts: Readonly<Record<string, string>> = {
      blank: "open('about:blank')",
      written: "const w = open('about:blank'); w.document.write('<label>Password <input type=password></label>'); w.document.close()",
      addressed: "open('/real')",
    }
    const button = (id: string, script: string): string => `<!doctype html><button id="${id}" onclick="${script.replaceAll('"', '&quot;')}">${id}</button>`
    const served: Record<string, string> = { '/real': '<!doctype html><p>Real</p><input aria-label="Password">' }
    for (const [id, script] of Object.entries(scripts)) served[`/opener-${id}`] = button(id, script)
    const site = await servePages(t, served)
    const browser = await launch(engine)
    t.after(() => browser.close())
    const heard: Heard = []
    for (const opener of ['served', 'served with a route of its own', 'made up'] as const) {
      for (const [id, script] of Object.entries(scripts)) {
        const label = `${opener}, ${id}`
        const context = await browser.newContext({ baseURL: site.url })
        const page = await context.newPage()
        context.on('page', (opened) => heard.push(`${label}: context page ${opened.url()}`))
        if (opener === 'served with a route of its own') await page.route('**/api', (route) => route.fulfill({ body: 'made up' }))
        if (opener === 'made up') await page.route(`**/opener-${id}`, (route) => route.fulfill({ contentType: 'text/html', body: button(id, script) }))
        await page.goto(`/opener-${id}`)
        const waited = page.waitForEvent('popup', { timeout: 5000 }).then((popup) => `handed over at ${popup.url()}`, (error: unknown) => `none: ${String(error).split('\n')[0]}`)
        const clicked = await page.click(`#${id}`, { timeout: 5000 }).then(() => 'clicked', (error: unknown) => `click failed: ${String(error).split('\n')[0]}`)
        heard.push(`${label}: ${clicked}, ${await waited}`)
        const answers = await page.locator('button').textContent({ timeout: 5000 }).then(() => 'the opener answers', (error: unknown) => `the opener does not answer: ${String(error).split('\n')[0]}`)
        heard.push(`${label}: ${answers}`)
        await context.close().catch(() => undefined)
      }
    }
    t.diagnostic(`${engine}:\n${heard.join('\n')}`)
  })

  test(`${engine}: what the client hears of a made-up frame of the page's own site beside a real field`, { skip }, async (t) => {
    const site = await servePages(t, { '/real': '<!doctype html><input aria-label="Password"><iframe src="/widget"></iframe>' })
    const browser = await launch(engine)
    t.after(() => browser.close())
    const context = await browser.newContext({ baseURL: site.url })
    const page = await context.newPage()
    const heard: Heard = []
    listen(page, heard, 'page')
    await page.route('**/widget', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><p>Widget</p>' }))
    await page.goto('/real')
    await page.waitForTimeout(300)
    heard.push(`frames ${page.frames().map((frame) => frame.url()).join(', ')}`)
    t.diagnostic(`${engine}:\n${heard.join('\n')}`)
  })
}

for (const engine of engines) {
  test(`${engine}: a popup window.open makes is handed over by the driver with and without a route on its opener`, { skip }, async (t) => {
    const { launchPlaywright } = await import('../../src/driver/playwright/index.ts')
    const { join } = await import('node:path')
    const { scratchFolder, setupMs, closeMs } = await import('./browser-harness.ts')
    const site = await servePages(t, {
      '/opener': '<!doctype html><button id="open">Open</button><script>document.getElementById("open").addEventListener("click", () => window.open("/popup"))</script>',
      '/inline': `<!doctype html><button id="open" onclick="open('/popup')">Open</button>`,
      '/popup': '<!doctype html><p>Popup</p>',
    })
    const folder = await scratchFolder(t)
    const browser = await launchPlaywright({ engine, ...(engine === 'chromium' ? { executablePath: browserPath() } : {}), headless: true, logFile: join(folder, 'browser.log') }, setupMs)
    t.after(() => browser.close(closeMs))
    const heard: string[] = []
    for (const [label, path, routed] of [['listener, no route', '/opener', false], ['listener, a route', '/opener', true], ['inline, no route', '/inline', false], ['inline, a route', '/inline', true]] as const) {
      const page = await browser.newPage({ baseUrl: site.url }, setupMs)
      if (routed) await page.addRoute?.('**/nothing', { body: 'made up' }, 5000)
      await page.execute({ kind: 'goto', url: path }, 5000)
      const arming = await page.armPopup?.({ timeoutMs: 5000, setupMs })
      if (arming === undefined || !arming.ok) {
        heard.push(`${label}: not armed`)
        continue
      }
      const clicked = page.execute({ kind: 'click', locator: { by: 'css', selector: '#open' } }, 5000)
      const waited = await arming.opened
      const click = await clicked
      heard.push(`${label}: ${waited.ok ? 'handed over' : waited.failure.message}; click ${click.ok ? 'done' : click.failure.message}`)
      await page.dispose(closeMs)
    }
    t.diagnostic(`${engine}:\n${heard.join('\n')}`)
  })
}
