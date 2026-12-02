import type { TestContext } from 'node:test'
import type { WebEngine, WebRuntime, WebSession } from '../../src/driver/contract.ts'
import type { CapturedFrame } from '../../src/media/capture.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { webRuntimeIdentity } from '../../src/driver/contract.ts'
import { frameRoute } from '../../src/driver/playwright/capture-frames.ts'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { microsecondsSince } from '../../src/media/capture.ts'
import { discoverPlaywrightMedia } from '../../src/media/playwright-media.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { readPng } from '../../src/shared/png.ts'
import { closeMs, scratchFolder, setupMs } from './browser-harness.ts'
import { browserPath } from '../support/test-browser.ts'

// What each engine shows once a page opens another document, measured on what a capture asked for then hands over, with no
// pixel policy in the way. The page before is red; the next document is white and empty, white and slow to paint, white
// and never done loading, or green at once. A frame that is red after the commit is the old document still on screen.
// The pixel policy relies on what this file finds: that the old document goes once the next one has painted or finished
// loading, and how long it can stay when the next one does neither.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']

const red = '<!doctype html><html><head><meta charset="utf-8"><title>Red</title><link rel="icon" href="data:,"></head><body style="margin:0;background:rgb(255,0,0)"><a data-testid="go" href="NEXT" style="position:absolute;left:10px;top:10px;color:rgb(255,255,0)">Next</a><p style="position:absolute;left:10px;top:40px">Red</p></body></html>'

// What follows the red page. `slow` holds its first paint on a stylesheet for three seconds; `hang` never finishes
// loading and draws nothing; `blank` draws nothing and is done at once, as an app that crashed to a white page is.
const next: Readonly<Record<string, string>> = {
  '/green': '<!doctype html><html><head><meta charset="utf-8"><title>Green</title><link rel="icon" href="data:,"></head><body style="margin:0;background:rgb(0,255,0)"><p>Green</p></body></html>',
  '/blank': '<!doctype html><html><head><meta charset="utf-8"><title>Blank</title><link rel="icon" href="data:,"></head><body><div id="root"></div><script>throw new Error("the app crashed")</script></body></html>',
  '/slow': '<!doctype html><html><head><meta charset="utf-8"><title>Slow</title><link rel="icon" href="data:,"><link rel="stylesheet" href="/slow.css"></head><body><p>Slow</p></body></html>',
  '/hang': '<!doctype html><html><head><meta charset="utf-8"><title>Hang</title><link rel="icon" href="data:,"></head><body><img src="/never" style="width:1px;height:1px"></body></html>',
  // The same, each telling the server when its first animation frame came, from a script that runs before anything waits.
  '/slow-frame-told': '<!doctype html><html><head><meta charset="utf-8"><title>Slow</title><link rel="icon" href="data:,"><script>requestAnimationFrame(() => navigator.sendBeacon("/rendered"))</script><link rel="stylesheet" href="/slow.css"></head><body><p>Slow</p></body></html>',
  '/blank-frame-told': '<!doctype html><html><head><meta charset="utf-8"><title>Blank</title><link rel="icon" href="data:,"><script>requestAnimationFrame(() => navigator.sendBeacon("/rendered"))</script></head><body><div id="root"></div><script>throw new Error("the app crashed")</script></body></html>',
}

// A page that is green, with a frame across most of it that is red, and whose link takes the frame to the next document.
const framed = (to: string): string => `<!doctype html><html><head><meta charset="utf-8"><title>Framed</title><link rel="icon" href="data:,"></head><body style="margin:0;background:rgb(0,255,0)"><iframe name="inner" src="/red-frame?to=${to}" style="position:absolute;left:0;top:0;width:100%;height:90%;border:0"></iframe></body></html>`
const redFrame = (to: string): string => red.replace('href="NEXT"', `href="${to}"`)

// When the next document's first animation frame reached the server, by `performance.now()` of this process.
let renderedAt: number | undefined

async function serve(t: TestContext): Promise<string> {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (url.pathname === '/never') return // never answered, so the page never finishes loading
    if (url.pathname === '/rendered') {
      renderedAt ??= performance.now()
      response.end()
      return
    }
    if (url.pathname === '/slow.css') {
      await delay(3000) // the stylesheet holds the page's first paint this long
      response.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'no-store' })
      response.end('p { color: rgb(0, 0, 0) }')
      return
    }
    const to = url.searchParams.get('to') ?? '/green'
    const html = url.pathname === '/red' ? red.replace('NEXT', to) : url.pathname === '/framed' ? framed(to) : url.pathname === '/red-frame' ? redFrame(to) : next[url.pathname]
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(html ?? 'Not found')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

async function openOn(t: TestContext, engine: WebEngine, baseUrl: string): Promise<{ browser: WebRuntime; page: WebSession }> {
  const folder = await scratchFolder(t)
  const program = engine === 'chromium' ? { executablePath: browserPath() } : {}
  const browser = await launchPlaywright({ engine, ...program, headless: true, logFile: join(folder, 'browser.log') }, setupMs)
  t.after(() => browser.close(closeMs))
  const page = await browser.newPage({ baseUrl }, setupMs)
  t.after(() => page.dispose(closeMs))
  return { browser, page }
}

const located = await discoverPlaywrightMedia(undefined, process.env, setupMs)
const playwrightFfmpeg = typeof located === 'string' ? undefined : (located.ffmpeg ?? located.executable)

type Colour = readonly number[]

function meanColour(png: Uint8Array): Colour {
  const image = readPng(png)
  const sums = [0, 0, 0]
  const pixels = image.width * image.height
  for (let at = 0; at < image.data.length; at += 4) for (let channel = 0; channel < 3; channel++) sums[channel] = (sums[channel] ?? 0) + (image.data[at + channel] ?? 0)
  return sums.map((sum) => Math.round(sum / pixels))
}

function colourOf(frame: CapturedFrame): Colour {
  if (frame.format === 'png') return meanColour(frame.bytes)
  assert.ok(playwrightFfmpeg !== undefined, "Playwright's ffmpeg decodes the frames")
  const folder = mkdtempSync(join(tmpdir(), 'retest-old-document-'))
  try {
    const output = join(folder, 'frame.png')
    execFileSync(playwrightFfmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0', '-vf', 'scale=8:6', '-frames:v', '1', '-c:v', 'png', '-f', 'image2', '-n', output], { input: frame.bytes, timeout: 15_000 })
    return meanColour(readFileSync(output))
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

function letter([redPart = 0, green = 0, blue = 0]: Colour): string {
  if (redPart > green + blue + 80) return 'R'
  if (green > redPart + blue + 80) return 'G'
  if (redPart > 200 && green > 200 && blue > 200) return 'W'
  return '.'
}

// `streamOnly` asks no screenshot, which waits for the page to paint and so hides what a stream shows meanwhile.
type Scenario = { readonly name: string; readonly start: string; readonly watchMs: number; readonly streamOnly?: true }

const scenarios: readonly Scenario[] = [
  { name: 'a document that paints at once', start: '/red?to=/green', watchMs: 3000 },
  { name: 'a document that draws nothing and is done at once', start: '/red?to=/blank', watchMs: 4000 },
  { name: 'a document that cannot paint for three seconds', start: '/red?to=/slow', watchMs: 5000 },
  { name: 'a document that draws nothing and never finishes loading', start: '/red?to=/hang', watchMs: 8000 },
  { name: 'a frame that opens a document that cannot paint for three seconds', start: '/framed?to=/slow', watchMs: 5000 },
  { name: 'a frame that opens a document that draws nothing and is done at once', start: '/framed?to=/blank', watchMs: 4000 },
  { name: 'a document that cannot paint for three seconds, which tells its first animation frame', start: '/red?to=/slow-frame-told', watchMs: 5000, streamOnly: true },
  { name: 'a document that draws nothing and is done at once, which tells its first animation frame', start: '/red?to=/blank-frame-told', watchMs: 3000, streamOnly: true },
]

// What a capture asked for now shows: the first frame of a capture started afresh, as the recording starts one after a
// stretch, and a screenshot, as the failure picture is.
async function askNow(page: WebSession, identity: { testId: string; attemptId: string; app: string; sessionId: string }, clock: () => number, streamOnly: boolean): Promise<{ frame: string; screenshot: string }> {
  assert.ok(page.frameSource !== undefined)
  const source = page.frameSource(identity)
  let first: CapturedFrame | undefined
  const started = await source.start({ fps: 10, clock, deliver: (frame) => { first ??= frame }, ended: () => undefined, timeoutMs: setupMs })
  const deadline = performance.now() + 1500
  while (started.ok && first === undefined && performance.now() < deadline) await delay(20) // the first frame of the capture
  await source.stop(closeMs)
  const shot = streamOnly ? '' : await page.screenshot(defaultTimeouts.action).then((png) => letter(meanColour(png)), () => 'x')
  return { frame: first === undefined ? '-' : letter(colourOf(first)), screenshot: shot }
}

for (const engine of engines) {
  for (const scenario of scenarios) {
    test(`${engine}: what a capture asked for shows after ${scenario.name}`, { timeout: 120_000 }, async (t) => {
      const url = await serve(t)
      const { browser, page } = await openOn(t, engine, url)
      const identity = { testId: 'old', attemptId: `old${engine}1`, app: 'web', sessionId: `old${engine}1:web` }
      assert.ok(page.identify !== undefined)
      page.identify({ sessionId: identity.sessionId, owner: { runId: 'old-run', ...identity }, runtime: webRuntimeIdentity(browser, engine) })
      assert.ok((await page.execute({ kind: 'goto', url: scenario.start }, defaultTimeouts.navigation)).ok)
      await delay(1000) // the red page is up and painted before anything is asked for
      const clock = microsecondsSince(performance.now())
      const before = await askNow(page, identity, clock, scenario.streamOnly === true)
      const locator = scenario.start.startsWith('/framed') ? { by: 'testId' as const, value: 'go', frame: [{ by: 'css' as const, selector: 'iframe' }] } : { by: 'testId' as const, value: 'go' }
      renderedAt = undefined
      const clickedAt = performance.now()
      const clicked = await page.execute({ kind: 'click', locator }, defaultTimeouts.action)
      assert.ok(clicked.ok, JSON.stringify(clicked))
      const seen: string[] = []
      let lastRed: number | undefined
      while (performance.now() - clickedAt < scenario.watchMs) {
        const at = Math.round(performance.now() - clickedAt)
        const now = await askNow(page, identity, clock, scenario.streamOnly === true)
        if (now.frame === 'R' || now.screenshot === 'R') lastRed = at
        seen.push(`${at}:${now.frame}${now.screenshot}`)
      }
      const rendered = renderedAt === undefined ? '' : `; its first animation frame ${Math.round(renderedAt - clickedAt)} ms after the click`
      t.diagnostic(`${engine} ${frameRoute(engine)}, ${scenario.name}: before ${before.frame}${before.screenshot}; red until ${lastRed ?? 'none'} ms after the click${rendered}; frame then screenshot at each ask: ${seen.join(' ')}`)
    })
  }
}
