// Probe A4: does a window the page opens with no click behind it get blocked, under Playwright, with the popup blocker
// put back? Each scenario runs in a fresh context, so no activation carries over from the one before.
//
// Usage: node src/popups.ts <engine> <result file>

import type { BrowserContext, BrowserType, CDPSession, LaunchOptions, Page } from 'playwright'
import type { Engine } from './types.ts'
import { writeFileSync } from 'node:fs'
import { chromium, firefox, webkit } from 'playwright'
import { browserProcesses, listProcesses } from './processes.ts'
import { startServer } from './server.ts'

type LaunchConfig = { name: string; blocker: 'as shipped' | 'put back'; launch: LaunchOptions }

const CONFIGS: Record<Engine, LaunchConfig[]> = {
  chromium: [
    { name: 'headless shell, as Playwright ships it', blocker: 'as shipped', launch: {} },
    { name: 'headless shell, without --disable-popup-blocking', blocker: 'put back', launch: { ignoreDefaultArgs: ['--disable-popup-blocking'] } },
    { name: 'new headless (channel chromium), as Playwright ships it', blocker: 'as shipped', launch: { channel: 'chromium' } },
    { name: 'new headless (channel chromium), without --disable-popup-blocking', blocker: 'put back', launch: { channel: 'chromium', ignoreDefaultArgs: ['--disable-popup-blocking'] } },
  ],
  firefox: [
    { name: 'as Playwright ships it', blocker: 'as shipped', launch: {} },
    { name: 'with dom.disable_open_during_load set back to true', blocker: 'put back', launch: { firefoxUserPrefs: { 'dom.disable_open_during_load': true } } },
  ],
  webkit: [{ name: 'as Playwright ships it', blocker: 'as shipped', launch: {} }],
}

/**
 * Each scenario: what the page does, what the probe does, and how long to watch after the page loads.
 * `action` names what the probe does: a real click, a key, a look of Playwright's at a set time, or nothing.
 */
type Scenario = { name: string; button?: string; load?: string; probe: 'click' | 'enter' | 'link' | 'none' | 'evaluate-open' | `look:${string}`; lookAtMs?: number; watchMs: number }

const SCENARIOS: Scenario[] = [
  { name: 'a real click opens it at once', button: "openWindow('click')", probe: 'click', watchMs: 3000 },
  { name: 'a real click opens it 300 ms later, from a timer', button: "setTimeout(() => openWindow('click, then 300 ms'), 300)", probe: 'click', watchMs: 3500 },
  { name: 'a real click opens it 7 s later, from a timer', button: "setTimeout(() => openWindow('click, then 7 s'), 7000)", probe: 'click', watchMs: 10000 },
  { name: 'a real click opens it after an await of 7 s', button: "fetch('/delay?ms=7000').then(() => openWindow('click, then an await of 7 s'))", probe: 'click', watchMs: 10500 },
  { name: 'Enter on a button opens it at once', button: "openWindow('enter')", probe: 'enter', watchMs: 3000 },
  { name: 'a real click on a link with target=_blank', probe: 'link', watchMs: 3000 },
  { name: 'no click: opened while the page parses', load: "openWindow('while parsing')", probe: 'none', watchMs: 3000 },
  { name: 'no click: opened from a timer 1.5 s after load', load: "setTimeout(() => openWindow('timer after load'), 1500)", probe: 'none', watchMs: 4000 },
  { name: 'no click: opened after an await of 1.5 s', load: "fetch('/delay?ms=1500').then(() => openWindow('await after load'))", probe: 'none', watchMs: 4500 },
  { name: 'no click: a timer opens it 1 s after Playwright reads isVisible()', load: "setTimeout(() => openWindow('timer after a look'), 2500)", probe: 'look:isVisible', lookAtMs: 1500, watchMs: 5000 },
  { name: 'no click: a timer opens it 1 s after Playwright reads textContent()', load: "setTimeout(() => openWindow('timer after a read'), 2500)", probe: 'look:textContent', lookAtMs: 1500, watchMs: 5000 },
  { name: 'no click: a timer opens it 1 s after Playwright reads count()', load: "setTimeout(() => openWindow('timer after a count'), 2500)", probe: 'look:count', lookAtMs: 1500, watchMs: 5000 },
  { name: 'no click: a timer opens it 1 s after Playwright reads boundingBox()', load: "setTimeout(() => openWindow('timer after a box'), 2500)", probe: 'look:boundingBox', lookAtMs: 1500, watchMs: 5000 },
  { name: 'no click: a timer opens it 1 s after Playwright takes a screenshot', load: "setTimeout(() => openWindow('timer after a screenshot'), 2500)", probe: 'look:screenshot', lookAtMs: 1500, watchMs: 5000 },
  { name: 'no click: a timer opens it 1 s after page.evaluate()', load: "setTimeout(() => openWindow('timer after evaluate'), 2500)", probe: 'look:evaluate', lookAtMs: 1500, watchMs: 5000 },
  { name: 'no click: a timer opens it 7 s after Playwright reads isVisible()', load: "setTimeout(() => openWindow('timer 7 s after a look'), 7500)", probe: 'look:isVisible', lookAtMs: 500, watchMs: 10000 },
  { name: 'page.evaluate() calls window.open itself', probe: 'evaluate-open', watchMs: 3000 },
]

function openerPage(scenario: Scenario, index: number): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Opener ${index}</title>
<script>
  const scenario = ${index};
  function report(entry) {
    try {
      const request = new XMLHttpRequest();
      request.open('POST', '/report', false);
      request.setRequestHeader('content-type', 'application/json');
      request.send(JSON.stringify(Object.assign({ scenario }, entry)));
    } catch (error) {}
  }
  function openWindow(reason) {
    const active = navigator.userActivation ? navigator.userActivation.isActive : null;
    let opened = null;
    let thrown = null;
    try {
      const opening = window.open('/popup-target?scenario=' + scenario, '_blank');
      opened = opening !== null && opening !== undefined;
    } catch (error) {
      thrown = String(error);
    }
    report({ kind: 'open', reason, opened, active, thrown });
  }
  ${scenario.load ?? ''}
</script></head>
<body>
<button id="open" onclick="${(scenario.button ?? "openWindow('click')").replaceAll('"', '&quot;')}">Open</button>
<a id="link" target="_blank" href="/popup-target?scenario=${index}">Open a link</a>
<a id="download" download href="/download">Download</a>
<div id="status">Status</div>
</body></html>`
}

function engineType(engine: Engine): BrowserType {
  if (engine === 'chromium') return chromium
  if (engine === 'firefox') return firefox
  return webkit
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function look(page: Page, what: string): Promise<string> {
  const status = page.locator('#status')
  if (what === 'isVisible') return String(await status.isVisible())
  if (what === 'textContent') return String(await status.textContent())
  if (what === 'count') return String(await status.count())
  if (what === 'boundingBox') return JSON.stringify(await status.boundingBox())
  if (what === 'screenshot') return `${(await page.screenshot()).length} bytes`
  return String(await page.evaluate(() => document.title))
}

async function runScenario(context: BrowserContext, engine: Engine, origin: string, scenario: Scenario, index: number, reports: unknown[], requests: { path: string }[]): Promise<Record<string, unknown>> {
  const page = await context.newPage()
  const popups: string[] = []
  const contextPages: string[] = []
  const consoleMessages: string[] = []
  const windowOpen: unknown[] = []
  page.on('popup', (popup) => popups.push(popup.url()))
  context.on('page', (opened) => contextPages.push(opened.url()))
  page.on('console', (message) => consoleMessages.push(`${message.type()}: ${message.text().slice(0, 200)}`))
  let session: CDPSession | undefined
  if (engine === 'chromium') {
    session = await context.newCDPSession(page)
    session.on('Page.windowOpen', (event) => windowOpen.push(event))
    await session.send('Page.enable')
  }
  const firstReport = reports.length
  const firstRequest = requests.length
  let probeNote = ''
  await page.goto(`${origin}/opener/${index}`)
  const loaded = Date.now()
  try {
    if (scenario.probe === 'click') await page.locator('#open').click({ timeout: 5000 })
    else if (scenario.probe === 'enter') {
      await page.locator('#open').focus()
      await page.keyboard.press('Enter')
    } else if (scenario.probe === 'link') await page.locator('#link').click({ timeout: 5000 })
    else if (scenario.probe === 'evaluate-open') probeNote = `evaluate returned ${await page.evaluate((url) => window.open(url, '_blank') !== null, `/popup-target?scenario=${index}`)}`
    else if (scenario.probe.startsWith('look:')) {
      await sleep(Math.max(0, (scenario.lookAtMs ?? 0) - (Date.now() - loaded)))
      probeNote = `${scenario.probe} gave ${await look(page, scenario.probe.slice('look:'.length))}`
    }
  } catch (error) {
    probeNote = `the probe's own step failed: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`
  }
  await sleep(Math.max(0, scenario.watchMs - (Date.now() - loaded)))
  const opens = reports.slice(firstReport).filter((report) => typeof report === 'object' && report !== null && Reflect.get(report, 'scenario') === index)
  const asked = requests.slice(firstRequest).filter((request) => request.path.startsWith(`/popup-target?scenario=${index}`)).length
  await session?.detach().catch(() => undefined)
  return { scenario: scenario.name, probe: probeNote, pageSaw: opens, popupEvents: popups, contextPages: contextPages.length, documentRequests: asked, windowOpen, console: consoleMessages }
}

async function sideChecks(context: BrowserContext, origin: string): Promise<Record<string, unknown>> {
  const checks: Record<string, unknown> = {}
  const page = await context.newPage()
  await page.goto(`${origin}/opener/0`)
  try {
    const second = await context.newPage()
    await second.goto(`${origin}/opener/0`)
    checks.newPage = `context.newPage() works; the context has ${context.pages().length} pages`
    await second.close()
  } catch (error) {
    checks.newPage = `context.newPage() failed: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`
  }
  try {
    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 5000 }), page.locator('#download').click()])
    checks.downloadFromClick = `download event, suggested name ${download.suggestedFilename()}`
  } catch (error) {
    checks.downloadFromClick = `no download: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`
  }
  try {
    const [popup] = await Promise.all([page.waitForEvent('popup', { timeout: 5000 }), page.locator('#open').click()])
    await popup.waitForLoadState()
    checks.popupFromClick = `popup event, its page reads "${(await popup.locator('body').textContent())?.trim()}"`
    await popup.close()
  } catch (error) {
    checks.popupFromClick = `no usable popup: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`
  }
  try {
    const waiting = page.waitForEvent('download', { timeout: 5000 })
    await page.evaluate(() => setTimeout(() => (document.getElementById('download') as HTMLAnchorElement).click(), 200))
    checks.downloadFromScript = `download event, suggested name ${(await waiting).suggestedFilename()}`
  } catch (error) {
    checks.downloadFromScript = `no download: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`
  }
  await page.close()
  return checks
}

async function main(): Promise<void> {
  const [, , engineArgument, resultFile] = process.argv
  const engine = engineArgument as Engine
  if (!resultFile || !CONFIGS[engine]) throw new Error('usage: node src/popups.ts <engine> <result file>')
  const server = await startServer((url) => {
    const match = /^\/opener\/(\d+)$/.exec(url.pathname)
    if (match) {
      const index = Number(match[1])
      const scenario = SCENARIOS[index]
      return scenario ? { body: openerPage(scenario, index) } : undefined
    }
    if (url.pathname === '/popup-target') return { body: '<!doctype html><title>Popup</title><body>the popup page</body>' }
    return undefined
  })
  const results: Record<string, unknown>[] = []
  for (const config of CONFIGS[engine]) {
    const entry: Record<string, unknown> = { config: config.name, blocker: config.blocker, launch: config.launch }
    try {
      const browser = await engineType(engine).launch({ headless: true, ...config.launch })
      entry.browserVersion = browser.version()
      const rows = browserProcesses(await listProcesses())
      entry.disablePopupBlockingSwitch = rows.some((row) => row.command.includes('--disable-popup-blocking'))
      const scenarios: Record<string, unknown>[] = []
      for (const [index, scenario] of SCENARIOS.entries()) {
        const context = await browser.newContext()
        try {
          scenarios.push(await runScenario(context, engine, server.origin, scenario, index, server.reports, server.requests))
        } catch (error) {
          scenarios.push({ scenario: scenario.name, failed: error instanceof Error ? error.message.split('\n')[0] : String(error) })
        }
        await context.close()
        process.stdout.write(`${config.name} | ${scenario.name}: ${JSON.stringify(scenarios[scenarios.length - 1]).slice(0, 400)}\n`)
      }
      entry.scenarios = scenarios
      const context = await browser.newContext({ acceptDownloads: true })
      entry.sideChecks = await sideChecks(context, server.origin)
      await context.close()
      await browser.close()
    } catch (error) {
      entry.failed = error instanceof Error ? error.message.split('\n').slice(0, 4).join(' | ') : String(error)
    }
    results.push(entry)
  }
  await server.close()
  writeFileSync(resultFile, JSON.stringify({ engine, results }, null, 2))
}

main().catch((error: unknown) => {
  process.stderr.write(`popups failed: ${error instanceof Error ? error.stack : String(error)}\n`)
  process.exitCode = 1
})
