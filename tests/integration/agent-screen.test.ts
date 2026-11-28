import type { TestContext } from 'node:test'
import type { AgentSession } from '../../src/agent/session.ts'
import type { Emulation } from '../../src/protocol/emulation.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readPng } from '../../src/shared/png.ts'
import { servePages } from './browser-harness.ts'
import { agentHost, assertActed, engineName, openOn, waitForText } from './agent-harness.ts'

// An agent session's screen and frames on Chrome: a new screen for the open page, which the next look and the page's
// own script read, a reference from before it that still acts, and another touch screen or user agent refused; and one
// frame asked for nothing, a PNG as before, beside one asked for a JPEG of a quality and a width, and a PNG no wider
// than asked. Firefox's and WebKit's drivers refuse both by name; each case here skips another engine.

function onChrome(t: TestContext): boolean {
  if (engineName() === 'chromium') return true
  t.skip(`these cases run on Chrome, and the engine under test is ${engineName()}`)
  return false
}

const desk: Emulation = { viewport: { width: 800, height: 600 }, deviceScaleFactor: 1, touch: false, isMobile: false }

// A page that writes its viewport's size whenever it changes, and a button that says it was clicked.
const screenPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Screen</title><link rel="icon" href="data:,"></head>
<body style="margin: 0">
<button type="button" data-testid="save" onclick="document.querySelector('[data-testid=saved]').textContent = 'saved'">Save</button>
<p data-testid="saved">not yet</p>
<p data-testid="size"></p>
<script>
  const size = document.querySelector('[data-testid="size"]')
  const show = () => { size.textContent = innerWidth + 'x' + innerHeight }
  show()
  addEventListener('resize', show)
</script>
</body></html>`

async function opened(t: TestContext): Promise<AgentSession> {
  const site = await servePages(t, { '/': screenPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url, emulation: desk })
  assertActed(await session.act({ kind: 'goto', url: '/' }), 'opened the page')
  await waitForText(session, { by: 'testId', value: 'size' }, '800x600')
  return session
}

// A JPEG's width, from its start-of-frame header, which comes before any image data.
function jpegWidth(bytes: Uint8Array): number {
  assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff], 'the frame is a JPEG')
  const at = (offset: number): number => bytes[offset] ?? 0
  for (let offset = 2; offset + 9 < bytes.length; ) {
    const marker = at(offset + 1)
    // Start-of-frame markers are C0 to CF, apart from C4, C8 and CC, which are tables and a reserved code.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return (at(offset + 7) << 8) | at(offset + 8)
    offset += 2 + ((at(offset + 2) << 8) | at(offset + 3))
  }
  return assert.fail('the JPEG has no start-of-frame header')
}

test('a new screen reaches the open page, which the next look reads, and a reference from before it still acts', async (t) => {
  if (!onChrome(t)) return
  const session = await opened(t)
  const before = await session.observe({ by: 'testId', value: 'save' })
  assert.ok(before.ok, before.ok ? '' : before.failure.message)
  const save = before.look.elements[0]?.ref
  assert.ok(save !== undefined)
  // A desktop layout, so the page is laid out at the viewport's own width and not at a phone browser's default one.
  assert.deepEqual(await session.setEmulation({ viewport: { width: 390, height: 700 }, deviceScaleFactor: 2, touch: false, isMobile: false }), { ok: true })
  const measured = await session.observeLayout()
  assert.ok(measured.ok, measured.ok ? '' : measured.failure.message)
  assert.equal(measured.layout.layout.viewport.width, 390, 'the first look after it reads the new viewport')
  await waitForText(session, { by: 'testId', value: 'size' }, '390x700')
  assertActed(await session.act({ kind: 'click', ref: save }), 'clicked Save by the reference from before the new screen')
  await waitForText(session, { by: 'testId', value: 'saved' }, 'saved')
})

test('a new screen with a touch screen or another user agent is refused by name, and the page keeps its screen', async (t) => {
  if (!onChrome(t)) return
  const session = await opened(t)
  const touch = await session.setEmulation({ ...desk, touch: true })
  assert.ok(!touch.ok)
  assert.equal(touch.failure.class, 'unsupported')
  assert.equal(touch.failure.details?.['refused'], 'touch')
  const agent = await session.setEmulation({ ...desk, userAgent: 'RetestPhone/1.0' })
  assert.ok(!agent.ok)
  assert.equal(agent.failure.details?.['refused'], 'userAgent')
  await waitForText(session, { by: 'testId', value: 'size' }, '800x600')
})

test('one frame asked for nothing is the PNG it was, and one asked for a JPEG or a width is taken as asked', async (t) => {
  if (!onChrome(t)) return
  const session = await opened(t)
  const plain = await session.frame()
  assert.ok(plain.ok, plain.ok ? '' : plain.failure.message)
  assert.equal(plain.frame.format, 'png')
  const whole = readPng(plain.frame.bytes)
  assert.deepEqual([whole.width, whole.height], [800, 600], 'a PNG of the whole viewport')
  const jpeg = await session.frame({ format: 'jpeg', quality: 50, maxWidth: 320 })
  assert.ok(jpeg.ok, jpeg.ok ? '' : jpeg.failure.message)
  assert.equal(jpeg.frame.format, 'jpeg')
  const width = jpegWidth(jpeg.frame.bytes)
  assert.ok(width <= 320 && width >= 319, `the JPEG is ${width} pixels wide, and 320 were asked at most`)
  const narrow = await session.frame({ format: 'png', maxWidth: 400 })
  assert.ok(narrow.ok, narrow.ok ? '' : narrow.failure.message)
  assert.equal(narrow.frame.format, 'png')
  const half = readPng(narrow.frame.bytes)
  assert.ok(half.width <= 400 && half.width >= 399, `the PNG is ${half.width} pixels wide`)
  const refused = await session.frame({ format: 'png', quality: 50 })
  assert.ok(!refused.ok)
  assert.equal(refused.failure.class, 'usage')
})
