import type { TestContext } from 'node:test'
import type { OwnedPage } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertOk, click, goto, observe, openPage, servePages, sharedBrowser, tap } from './browser-harness.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

// A tap, and a click on a touch screen, which goes as a tap (R7), on the Playwright driver, on the engine
// RETEST_TEST_ENGINE names (lane B2, round 3). Playwright's Firefox and WebKit tell a page no touch points even when its
// context has a touch screen, so the driver asks what Retest opened the context with. The page notes every touch and
// pointer event its window hears, with each pointer event's pointerType, so a case shows what each engine sends.

const skip = drivenByPlaywright() ? false : 'the tap is the Playwright driver one here; run with RETEST_DRIVER=playwright'
// With the switch off every case here skips, so no browser starts for them, and an engine with no build of Retest's own
// fails nothing.
const browser = skip === false ? sharedBrowser() : () => assert.fail('these cases run on the Playwright driver')

const touchScreen = { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, touch: true, isMobile: false }

const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<button data-testid="target" style="width: 200px; height: 80px">Touch me</button><p data-testid="heard"></p><p data-testid="points"></p>
<script>
  const heard = []
  const show = () => { document.querySelector('[data-testid="heard"]').textContent = heard.join(' ') }
  for (const type of ['touchstart', 'touchend', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
    addEventListener(type, (event) => {
      heard.push(type + (typeof event.pointerType === 'string' && event.pointerType !== '' ? ':' + event.pointerType : ''))
      show()
    }, true)
  }
  document.querySelector('[data-testid="points"]').textContent = String(navigator.maxTouchPoints)
</script>`

async function touchPage(t: TestContext, emulation: typeof touchScreen | undefined): Promise<OwnedPage> {
  const site = await servePages(t, { '/': page })
  const opened = await openPage(t, browser(), site.url, emulation === undefined ? {} : { emulation })
  assertOk(await goto(opened, '/'))
  return opened
}

async function heardOf(opened: OwnedPage): Promise<string> {
  return (await observe(opened, 'heard')).text ?? ''
}

// What a touch looks like to the page: touch events, or pointer events of type touch, whichever the engine sends.
function touched(heard: string): boolean {
  return /\btouchstart\b/.test(heard) || /\bpointerdown:touch\b/.test(heard)
}

test('a tap on a touch screen goes on this engine, and the page hears a touch, whatever it reports of its touch points', { skip }, async (t) => {
  const opened = await touchPage(t, touchScreen)
  const result = await tap(opened, 'target')
  assert.ok(result.ok && result.kind === 'tap', JSON.stringify(result))
  const heard = await heardOf(opened)
  t.diagnostic(`${engineUnderTest().label}: the page reports ${(await observe(opened, 'points')).text ?? '?'} touch points; a tap made it hear ${heard}`)
  assert.ok(touched(heard), heard)
  assert.match(heard, /\bclick\b/, 'the tap ends in a click')
})

test('a click on a touch screen goes as a tap on this engine, and the page hears a touch', { skip }, async (t) => {
  const opened = await touchPage(t, touchScreen)
  const result = await click(opened, 'target')
  assert.ok(result.ok && result.kind === 'tap', JSON.stringify(result))
  const heard = await heardOf(opened)
  t.diagnostic(`${engineUnderTest().label}: a click on a touch screen made the page hear ${heard}`)
  assert.ok(touched(heard), heard)
})

test('a click without a touch screen is a mouse click, and a tap there is refused by name', { skip }, async (t) => {
  const opened = await touchPage(t, undefined)
  const clicked = await click(opened, 'target')
  assert.ok(clicked.ok && clicked.kind === 'click', JSON.stringify(clicked))
  assert.ok(!touched(await heardOf(opened)), 'no touch')
  const tapped = await tap(opened, 'target', 2000)
  assert.ok(!tapped.ok && tapped.failure.class === 'unsupported', JSON.stringify(tapped))
})

// The same page with no viewport tag, which a phone's layout zooms out to fit its screen.
const zoomedPage = page.replace('<meta name="viewport" content="width=device-width">', '')
const phone = { ...touchScreen, isMobile: true }

test("on a phone's page zoomed out to fit, a tap goes on Chromium, and WebKit refuses it by name before any touch", { skip }, async (t) => {
  const engine = engineUnderTest().name
  if (engine === 'firefox') {
    t.skip("Playwright's Firefox lays no page out as a phone (docs/compatibility/firefox.md item 18)")
    return
  }
  const site = await servePages(t, { '/': zoomedPage })
  const opened = await openPage(t, browser(), site.url, { emulation: phone })
  assertOk(await goto(opened, '/'))
  const result = await tap(opened, 'target')
  if (engine === 'webkit') {
    assert.ok(!result.ok, JSON.stringify(result))
    assert.deepEqual([result.failure.class, result.failure.details?.['capability'], result.failure.details?.['inputSent']], ['unsupported', 'tap', false])
    assert.match(result.failure.message, /^Not supported: tap\nThe Playwright driver on WebKit cannot tap getByTestId\('target'\) on a page zoomed to \d+%/)
    assert.equal(await heardOf(opened), '', 'the page heard nothing')
    return
  }
  assert.ok(result.ok && result.kind === 'tap', JSON.stringify(result))
  assert.ok(touched(await heardOf(opened)), 'the page heard a touch')
})
