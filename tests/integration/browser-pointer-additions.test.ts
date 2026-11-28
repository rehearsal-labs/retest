import type { TestContext } from 'node:test'
import type { Emulation, OwnedBrowser, OwnedPage } from '../../src/browser/contract.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BrowserError } from '../../src/browser/browser-error.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { readPng } from '../../src/shared/png.ts'
import { assertOk, byTestId, click, failureOf, goto, launchGated, observe, observeUntil, openPage, servePages, sharedBrowser, timed } from './browser-harness.ts'

// The Chromium page's double click, click at a point, new screen, single frame and reported point, on a real browser.

const browser = sharedBrowser()
const desk: Emulation = { viewport: { width: 800, height: 600 }, deviceScaleFactor: 1, touch: false, isMobile: false }

// Every press the page hears, in order, with the click count the browser gave it, and which element heard it.
const PRESSES = `<!doctype html>
<title>Presses</title>
<style>body { margin: 0 } [data-testid] { position: absolute }</style>
<button data-testid="row" style="left: 100px; top: 50px; width: 120px; height: 40px">Row</button>
<canvas data-testid="pad" width="80" height="80" style="left: 300px; top: 200px"></canvas>
<button data-testid="under" style="left: 500px; top: 20px; width: 100px; height: 40px">Under</button>
<div data-testid="cover" style="left: 500px; top: 20px; width: 100px; height: 40px; background: rgb(240, 240, 240)"></div>
<p data-testid="log" style="left: 0; top: 400px"></p>
<p data-testid="at" style="left: 0; top: 430px"></p>
<p data-testid="width" style="left: 0; top: 460px"></p>
<script>
  const log = document.querySelector('[data-testid="log"]')
  const heard = (name, event) => { log.textContent += (log.textContent === '' ? '' : ' ') + name + ':' + event.type + ':' + event.detail }
  for (const name of ['row', 'pad', 'under', 'cover']) {
    for (const type of ['mousedown', 'click', 'dblclick']) document.querySelector('[data-testid="' + name + '"]').addEventListener(type, (event) => heard(name, event))
  }
  const at = document.querySelector('[data-testid="at"]')
  document.querySelector('[data-testid="pad"]').addEventListener('mousedown', (event) => { at.textContent = event.clientX + ',' + event.clientY })
  const width = document.querySelector('[data-testid="width"]')
  const show = () => { width.textContent = innerWidth + 'x' + innerHeight }
  show()
  addEventListener('resize', show)
</script>`

async function pressesPage(t: TestContext, on: OwnedBrowser = browser()): Promise<OwnedPage> {
  const site = await servePages(t, { '/': PRESSES })
  const page = await openPage(t, on, site.url, { emulation: desk })
  assertOk(await goto(page, '/'))
  return page
}

function clickAt(page: OwnedPage, x: number, y: number, clickCount?: 2): Promise<CommandResult> {
  return page.execute({ kind: 'clickAt', x, y, ...(clickCount === undefined ? {} : { clickCount }) }, defaultTimeouts.action)
}

async function logOf(page: OwnedPage): Promise<string> {
  return (await observe(page, 'log')).text ?? ''
}

// The point a passed pointer action reports, which must be there on Chromium.
function pointOf(result: CommandResult): { x: number; y: number } {
  assert.ok(result.ok && 'point' in result && result.point !== undefined, JSON.stringify(result))
  return result.point
}

test('a double click presses twice at one point, so the page hears click, click and dblclick, and a click stays one', async (t) => {
  const page = await pressesPage(t)
  const doubled = await page.execute({ kind: 'click', locator: byTestId('row'), clickCount: 2 }, defaultTimeouts.action)
  assertOk(doubled)
  assert.equal(await logOf(page), 'row:mousedown:1 row:click:1 row:mousedown:2 row:click:2 row:dblclick:2')
  assertOk(await click(page, 'row'))
  assert.equal(await logOf(page), 'row:mousedown:1 row:click:1 row:mousedown:2 row:click:2 row:dblclick:2 row:mousedown:1 row:click:1', 'one click after it is one click')
})

test('a click, a double click and a hover say a point inside the element they went to', async (t) => {
  const page = await pressesPage(t)
  const inside = ({ x, y }: { x: number; y: number }): boolean => x >= 100 && x <= 220 && y >= 50 && y <= 90
  const clicked = pointOf(await click(page, 'row'))
  assert.ok(inside(clicked), `the click went to ${JSON.stringify(clicked)}`)
  const doubled = pointOf(await page.execute({ kind: 'click', locator: byTestId('row'), clickCount: 2 }, defaultTimeouts.action))
  assert.ok(inside(doubled), `the double click went to ${JSON.stringify(doubled)}`)
  const hovered = pointOf(await page.execute({ kind: 'hover', locator: byTestId('row') }, defaultTimeouts.action))
  assert.ok(inside(hovered), `the hover went to ${JSON.stringify(hovered)}`)
  const pressed = await page.execute({ kind: 'press', key: 'Tab' }, defaultTimeouts.action)
  assertOk(pressed)
  assert.equal('point' in pressed, false, 'a key has no point')
})

test('a click at a point presses whatever the page draws there, a covering element included, and says the point', async (t) => {
  const page = await pressesPage(t)
  const pressed = await clickAt(page, 323, 245)
  assert.deepEqual(pointOf(pressed), { x: 323, y: 245 })
  assert.equal(await logOf(page), 'pad:mousedown:1 pad:click:1')
  assert.equal((await observe(page, 'at')).text, '323,245', 'the page heard the press where it was sent')
  assertOk(await clickAt(page, 550, 40))
  assert.equal(await logOf(page), 'pad:mousedown:1 pad:click:1 cover:mousedown:1 cover:click:1', 'the element on top took it, and the button under it heard nothing')
  assertOk(await clickAt(page, 310, 210, 2))
  assert.equal(await logOf(page), 'pad:mousedown:1 pad:click:1 cover:mousedown:1 cover:click:1 pad:mousedown:1 pad:click:1 pad:mousedown:2 pad:click:2 pad:dblclick:2')
})

test('a click at a point outside the viewport is refused as usage, and the page hears nothing', async (t) => {
  const page = await pressesPage(t)
  for (const [x, y] of [[800, 10], [10, 600], [-1, 10]] as const) {
    const failure = failureOf(await clickAt(page, x, y))
    assert.equal(failure.class, 'usage', failure.message)
    assert.equal(failure.details?.['inputSent'], false)
  }
  assert.equal(await logOf(page), '')
})

test('a new screen changes the viewport of the open page before setEmulation resolves, and its user agent is kept', async (t) => {
  const page = await pressesPage(t)
  assert.equal((await observe(page, 'width')).text, '800x600')
  assert.ok(page.setEmulation !== undefined, 'a Chromium page changes its screen')
  assert.deepEqual(await page.setEmulation({ ...desk, viewport: { width: 500, height: 400 } }, defaultTimeouts.action), { ok: true })
  const measured = await page.execute({ kind: 'observeLayout' }, defaultTimeouts.action)
  assert.ok(measured.ok && measured.kind === 'observeLayout', JSON.stringify(measured))
  assert.deepEqual(measured.observation.viewport, { width: 500, height: 400 }, 'the first look after it reads the new viewport')
  await observeUntil(page, 'width', (seen) => seen.text === '500x400')
  const refused = await page.setEmulation({ ...desk, userAgent: 'Retest phone' }, defaultTimeouts.action)
  assert.ok(!refused.ok)
  assert.equal(refused.failure.class, 'unsupported')
  const outside = failureOf(await clickAt(page, 600, 10))
  assert.equal(outside.class, 'usage', 'a point of the old viewport is outside the new one')
})

test('one frame is a JPEG no wider than asked, its proportions kept, and a PNG never scaled up', async (t) => {
  const page = await pressesPage(t)
  assert.ok(page.takeFrame !== undefined, 'a Chromium page takes one frame as asked')
  const small = await page.takeFrame({ format: 'jpeg', quality: 60, maxWidth: 200 }, defaultTimeouts.action)
  const { width, height } = jpegSize(small)
  assert.ok(width <= 200 && width >= 199, `the JPEG is ${width} pixels wide`)
  assert.ok(height >= 149 && height <= 150, `the JPEG is ${height} pixels high, as 600 is to 800`)
  const whole = readPng(await page.takeFrame({ format: 'png', maxWidth: 4000 }, defaultTimeouts.action))
  assert.deepEqual([whole.width, whole.height], [800, 600], 'a frame is never wider than the page shows it')
  const half = readPng(await page.takeFrame({ format: 'png', maxWidth: 400 }, defaultTimeouts.action))
  assert.ok(half.width <= 400 && half.width >= 399 && half.height >= 299 && half.height <= 300, `the PNG is ${half.width} by ${half.height}`)
  await assert.rejects(page.takeFrame({ format: 'png', quality: 50 }, defaultTimeouts.action), (error: unknown) => error instanceof BrowserError && error.failure.class === 'usage')
})

// A link to a page that writes down every press it hears, from the start of its document.
const LINK = `<!doctype html>
<title>Link</title>
<style>body { margin: 0 }</style>
<a data-testid="next" href="/next" style="position: absolute; display: block; left: 100px; top: 50px; width: 120px; height: 40px">Next</a>`

const NEXT = `<!doctype html>
<title>Next</title>
<p data-testid="heard">nothing</p>
<script>
  const heard = document.querySelector('[data-testid="heard"]')
  for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click', 'dblclick']) {
    addEventListener(type, (event) => { heard.textContent = (heard.textContent === 'nothing' ? '' : heard.textContent + ' ') + event.type }, true)
  }
</script>`

test('a double click whose first click opens another document sends no second press there, and says so', async (t) => {
  const site = await servePages(t, { '/': LINK, '/next': NEXT })
  const page = await openPage(t, browser(), site.url, { emulation: desk })
  assertOk(await goto(page, '/'))
  const failure = failureOf(await page.execute({ kind: 'click', locator: byTestId('next'), clickCount: 2 }, defaultTimeouts.action))
  assert.equal(failure.class, 'outcome_unknown', failure.message)
  assert.equal(failure.details?.['secondPress'], 'not_sent', failure.message)
  const heard = await observeUntil(page, 'heard', (seen) => seen.count === 1)
  assert.equal(heard.text, 'nothing', 'the document the first click opened heard no press')
  assert.equal(page.url, `${site.url}/next`)
})

// A label whose checkbox is outside it, which counts the changes the clicks passed on to it make.
const LABEL = `<!doctype html>
<title>Label</title>
<style>body { margin: 0 } [data-testid] { position: absolute }</style>
<label data-testid="agree-label" for="agree" style="left: 100px; top: 50px; width: 120px; height: 40px">I agree</label>
<input data-testid="agree" id="agree" type="checkbox" style="left: 400px; top: 300px">
<p data-testid="changes" style="left: 0; top: 400px">0</p>
<script>
  let changes = 0
  document.querySelector('#agree').addEventListener('change', () => { document.querySelector('[data-testid="changes"]').textContent = String(++changes) })
</script>`

test('a double click on a label passes both clicks on to its checkbox outside it, which ends unchecked', async (t) => {
  const site = await servePages(t, { '/': LABEL })
  const page = await openPage(t, browser(), site.url, { emulation: desk })
  assertOk(await goto(page, '/'))
  assertOk(await page.execute({ kind: 'click', locator: byTestId('agree-label'), clickCount: 2 }, defaultTimeouts.action))
  assert.equal((await observe(page, 'changes')).text, '2', 'the checkbox took both clicks')
  assert.equal((await observe(page, 'agree')).checked, false, 'two clicks leave it as it was')
})

// Each case below reports alone within this budget, while its page is opening an address that never answers.
const openingMs = 3000 // shorter than a user's budget on purpose: the address never answers, so each case would only wait

// A page of the presses page on its way to an address that never answers, until `stop` ends the navigation.
async function openingSlowly(t: TestContext, on: OwnedBrowser): Promise<{ page: OwnedPage; stop: () => Promise<void> }> {
  const page = await pressesPage(t, on)
  const requested = Promise.withResolvers<void>()
  const slow = await servePages(t, { '/slow': '<!doctype html><title>Slow</title>' }, { hold: () => { requested.resolve(); return new Promise<void>(() => {}) } })
  const halt = new AbortController()
  const opening = page.execute({ kind: 'goto', url: `${slow.url}/slow` }, defaultTimeouts.navigation, halt.signal)
  await requested.promise
  // The page hears of the navigation on the browser's pipe, which can come after the request reached the server.
  for (let turn = 0; page.openingDocument?.() !== true; turn += 1) {
    assert.ok(turn < 100_000, 'the page was never told it is opening the slow address')
    await new Promise((resolve) => setImmediate(resolve))
  }
  const stop = async (): Promise<void> => {
    assert.equal(page.openingDocument?.(), true, 'the page was still opening the slow address')
    halt.abort({ class: 'interrupted', message: 'The test stopped the slow navigation.' })
    assert.equal((await opening).ok, false)
  }
  return { page, stop }
}

test('a screenshot is taken while the page is still opening an address that never answers', async (t) => {
  const { page, stop } = await openingSlowly(t, browser())
  const shot = readPng(await page.screenshot(openingMs))
  assert.deepEqual([shot.width, shot.height], [800, 600])
  await stop()
})

test('a frame without a width is taken while the page is still opening an address that never answers', async (t) => {
  const { page, stop } = await openingSlowly(t, browser())
  assert.ok(page.takeFrame !== undefined, 'a Chromium page takes one frame as asked')
  const { width, height } = jpegSize(await page.takeFrame({ format: 'jpeg' }, openingMs))
  assert.deepEqual([width, height], [800, 600])
  await stop()
})

test('a frame no wider than asked waits for the document while the page is opening another, sends Chrome no clipped capture, and names the address when its time ends', async (t) => {
  const clipped: unknown[] = []
  const watched = await launchGated(t, { hold: (method, params) => {
    if (method === 'Page.captureScreenshot' && typeof params === 'object' && params !== null && 'clip' in params) clipped.push(params)
    return undefined
  } })
  const { page, stop } = await openingSlowly(t, watched)
  assert.ok(page.takeFrame !== undefined, 'a Chromium page takes one frame as asked')
  const { value: refusal, ms } = await timed(page.takeFrame({ maxWidth: 200 }, openingMs).then(() => assert.fail('a frame came back while the page was opening'), (error: unknown) => error))
  assert.ok(refusal instanceof BrowserError, String(refusal))
  assert.equal(refusal.failure.class, 'timeout', refusal.failure.message)
  assert.match(refusal.failure.message, /^Could not take a frame of the page no wider than 200 pixels within 3000 ms: the page was still opening http:\/\/127\.0\.0\.1:\d+\/slow, and Chrome draws no frame at another size until a document is there\./)
  assert.ok(ms < openingMs + 2000, `it answered within its time, in ${Math.round(ms)} ms`)
  assert.deepEqual(clipped, [], 'no clipped capture went to a page on its way to another document')
  await stop()
})

// A JPEG's size, from its start-of-frame header, which comes before any image data.
function jpegSize(bytes: Uint8Array): { width: number; height: number } {
  assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff], 'the frame is a JPEG')
  const at = (offset: number): number => bytes[offset] ?? 0
  for (let offset = 2; offset + 9 < bytes.length; ) {
    assert.equal(at(offset), 0xff, `a marker at byte ${offset}`)
    const marker = at(offset + 1)
    // Start-of-frame markers are C0 to CF, apart from C4, C8 and CC, which are tables and a reserved code.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: (at(offset + 5) << 8) | at(offset + 6), width: (at(offset + 7) << 8) | at(offset + 8) }
    }
    offset += 2 + ((at(offset + 2) << 8) | at(offset + 3))
  }
  return assert.fail('the JPEG has no start-of-frame header')
}
