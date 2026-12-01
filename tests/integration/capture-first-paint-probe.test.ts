import type { TestContext } from 'node:test'
import type { WebEngine, WebSession } from '../../src/driver/contract.ts'
import type { Browser, Page } from '../../src/driver/playwright/library.ts'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { webRuntimeIdentity } from '../../src/driver/contract.ts'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { loadPlaywright } from '../../src/driver/playwright/library.ts'
import { frameRoute } from '../../src/driver/playwright/capture-frames.ts'
import { microsecondsSince } from '../../src/media/capture.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { closeMs, scratchFolder, servePages, setupMs } from './browser-harness.ts'
import { browserPath } from '../support/test-browser.ts'

// Probe only, never merged (the first-paint question of lane E, 2 December 2026). How often the first paint of a still
// page reaches each layer: Chrome's own screencast over a CDP session, Playwright's `page.screencast`, and Retest's
// frame source. Each trial opens a fresh page, starts the layer's frames on about:blank, then goes to four still pages
// in turn: from about:blank, to the same origin, to another site, and back. A step counts as seen when at least one
// frame arrives within `windowMs` of its goto's start; the still pages paint once, so a frame then is theirs.

const trials = Number(process.env['RETEST_PROBE_TRIALS'] ?? 10)
const windowMs = 1500
const still = (colour: string): string => `<!doctype html><body style="margin:0;background:${colour}"><p>still</p></body>`
const steps = ['from about:blank', 'same origin', 'another site', 'back'] as const

type Step = (typeof steps)[number]
type Tally = Record<Step, { seen: number; firstMs: number[] }>

function emptyTally(): Tally {
  return Object.fromEntries(steps.map((step) => [step, { seen: 0, firstMs: [] }])) as unknown as Tally
}

function describe(layer: string, tally: Tally): string {
  const parts = steps.map((step) => {
    const { seen, firstMs } = tally[step]
    const sorted = [...firstMs].sort((a, b) => a - b)
    const median = sorted[Math.floor(sorted.length / 2)]
    return `${step} ${seen}/${trials}${median === undefined ? '' : ` (median first frame ${median} ms)`}`
  })
  return `${layer}: ${parts.join(', ')}`
}

async function addresses(t: TestContext): Promise<Record<Step, string>> {
  const site = await servePages(t, { '/a': still('rgb(0,0,255)'), '/b': still('rgb(0,255,0)'), '/c': still('rgb(255,0,0)') })
  const other = site.url.replace('127.0.0.1', 'localhost')
  return { 'from about:blank': `${site.url}/a`, 'same origin': `${site.url}/b`, 'another site': `${other}/c`, 'back': `${site.url}/a` }
}

// Runs the steps on a page whose frames `arrivals` collects, counting a step seen by the frames of its window.
async function walk(tally: Tally, arrivals: number[], goto: (url: string) => Promise<void>, urls: Record<Step, string>): Promise<void> {
  await delay(500) // about:blank's own first frame has come and gone
  for (const step of steps) {
    const from = performance.now()
    const before = arrivals.length
    await goto(urls[step])
    await delay(Math.max(0, windowMs - (performance.now() - from)))
    const inWindow = arrivals.slice(before).filter((at) => at >= from && at <= from + windowMs)
    if (inWindow.length > 0) {
      tally[step].seen += 1
      tally[step].firstMs.push(Math.round((inWindow[0] ?? from) - from))
    }
  }
}

async function playwrightBrowser(t: TestContext): Promise<Browser> {
  const library = await loadPlaywright()
  const server = await library.chromium.launchServer({ executablePath: browserPath(), headless: true, host: '127.0.0.1' })
  t.after(() => server.close())
  return library.chromium.connect(server.wsEndpoint())
}

async function freshPage(t: TestContext, browser: Browser): Promise<Page> {
  const context = await browser.newContext()
  t.after(() => context.close())
  return context.newPage()
}

test('chromium: the first paint of a still page, at Chrome\'s own screencast over CDP', { timeout: 600_000 }, async (t) => {
  const urls = await addresses(t)
  const browser = await playwrightBrowser(t)
  const tally = emptyTally()
  for (let trial = 0; trial < trials; trial++) {
    const page = await freshPage(t, browser)
    const cdp = await page.context().newCDPSession(page)
    const arrivals: number[] = []
    cdp.on('Page.screencastFrame', (event) => {
      arrivals.push(performance.now())
      void cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined)
    })
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 90, maxWidth: 1280, maxHeight: 720 })
    await walk(tally, arrivals, async (url) => void (await page.goto(url)), urls)
    await cdp.send('Page.stopScreencast').catch(() => undefined)
    await page.context().close()
  }
  t.diagnostic(describe('chromium CDP', tally))
})

test('chromium: the first paint of a still page, at Playwright\'s page.screencast', { timeout: 600_000 }, async (t) => {
  const urls = await addresses(t)
  const browser = await playwrightBrowser(t)
  const tally = emptyTally()
  for (let trial = 0; trial < trials; trial++) {
    const page = await freshPage(t, browser)
    const arrivals: number[] = []
    await page.screencast.start({ onFrame: () => void arrivals.push(performance.now()), size: { width: 1280, height: 720 } })
    await walk(tally, arrivals, async (url) => void (await page.goto(url)), urls)
    await page.screencast.stop().catch(() => undefined)
    await page.context().close()
  }
  t.diagnostic(describe('chromium page.screencast', tally))
})

for (const engine of ['chromium', 'firefox', 'webkit'] as const satisfies readonly WebEngine[]) {
  test(`${engine}: the first paint of a still page, at Retest's frame source (${frameRoute(engine)})`, { timeout: 600_000 }, async (t) => {
    const urls = await addresses(t)
    const folder = await scratchFolder(t)
    const browser = await launchPlaywright({ engine, ...(engine === 'chromium' ? { executablePath: browserPath() } : {}), headless: true, logFile: `${folder}/browser.log` }, setupMs)
    t.after(() => browser.close(closeMs))
    const tally = emptyTally()
    for (let trial = 0; trial < trials; trial++) {
      const page: WebSession = await browser.newPage({}, setupMs)
      const identity = { testId: `probe-${engine}`, attemptId: `probe${trial}`, app: 'web', sessionId: `probe${trial}:web` }
      page.identify?.({ sessionId: identity.sessionId, owner: { runId: 'probe', ...identity }, runtime: webRuntimeIdentity(browser, engine) })
      const source = page.frameSource?.(identity)
      if (source === undefined) throw new Error('the page gives no frame source')
      const arrivals: number[] = []
      const clock = microsecondsSince(performance.now())
      const started = await source.start({ fps: 10, clock, deliver: () => void arrivals.push(performance.now()), ended: () => undefined, timeoutMs: setupMs })
      if (!started.ok) throw new Error(started.reason)
      await walk(tally, arrivals, async (url) => {
        const result = await page.execute({ kind: 'goto', url }, defaultTimeouts.navigation)
        if (!result.ok) throw new Error(JSON.stringify(result))
      }, urls)
      await source.stop(closeMs)
      await page.dispose(closeMs)
    }
    t.diagnostic(describe(`${engine} Retest ${frameRoute(engine)}`, tally))
  })
}
