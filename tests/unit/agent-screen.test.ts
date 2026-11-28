import type { TestContext } from 'node:test'
import type { AgentSession } from '../../src/agent/session.ts'
import type { Emulation } from '../../src/protocol/emulation.ts'
import type { AgentFakeOptions, AgentFakePage, AgentScreenPage } from './agent-fakes.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { AgentHost } from '../../src/agent/host.ts'
import { SessionBudget } from '../../src/runner/sessions.ts'
import { agentFakeLauncher, fakeJpeg, fakePng } from './agent-fakes.ts'

// An agent session's screen and frames with a fake browser: a new screen is read as an open request's emulation is,
// sent to the driver in the action lane, refused by name where the driver cannot change an open page's screen, and
// keeps the references of a look taken before it on the terms every reference is held to; and one frame asked for
// nothing is the page's PNG, while one asked for a format, a quality or a width is taken as asked, read as a live frame
// source reads its options, and refused by name where the driver cannot.

type Opened<Page> = { session: AgentSession; page: Page }

async function openOn(t: TestContext, fake: AgentFakeOptions = {}): Promise<Opened<AgentFakePage>> {
  const { launch, browsers } = agentFakeLauncher(fake)
  const host = new AgentHost({
    targets: { browser: { engine: 'chromium', executablePath: '/fake/chromium' } },
    budget: new SessionBudget({ perOwner: 4, host: 8 }),
    logFolder: '/tmp/retest-agent-unit-logs',
    launchers: { chromium: launch },
    timeouts: { setup: 2000, action: 1000, navigation: 1000, assertion: 300, cleanup: 300 },
  })
  t.after(() => host.close())
  const opened = await host.open({ owner: 'agent-1', app: 'owner', purpose: 'discovery', target: 'browser', engine: 'chromium', baseUrl: 'http://127.0.0.1:4173' })
  assert.ok(opened.ok, opened.ok ? '' : opened.failure.message)
  const page = browsers.at(-1)?.pages.at(-1)
  assert.ok(page !== undefined)
  return { session: opened.session, page }
}

async function openScreen(t: TestContext, fake: AgentFakeOptions = {}): Promise<Opened<AgentScreenPage>> {
  const { session, page } = await openOn(t, { ...fake, screen: true })
  assert.ok(isScreenPage(page), 'the fake page changes its screen and takes frames')
  return { session, page }
}

function isScreenPage(page: AgentFakePage): page is AgentScreenPage {
  return 'setEmulation' in page && 'framesTaken' in page
}

const phone: Emulation = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, touch: false, isMobile: true }

describe('a new screen for an open page', () => {
  test('reaches the driver as a copy of what was asked', async (t) => {
    const { session, page } = await openScreen(t)
    const asked = { ...phone, viewport: { ...phone.viewport } }
    assert.deepEqual(await session.setEmulation(asked), { ok: true })
    asked.viewport.width = 1
    assert.deepEqual(page.screens, [phone], 'a caller that changes its own object later changes nothing the driver took')
  })

  test('is read as an open request reads its emulation, and refused before the driver is asked', async (t) => {
    const { session, page } = await openScreen(t)
    const refused = await session.setEmulation({ ...phone, deviceScaleFactor: 0, userAgent: ' ' })
    assert.ok(!refused.ok)
    assert.equal(refused.failure.class, 'usage')
    assert.match(refused.failure.message, /^setEmulation has 2 problems:/)
    assert.match(refused.failure.message, /emulation\.deviceScaleFactor: expected a number above 0, received 0/)
    assert.match(refused.failure.message, /emulation\.userAgent: expected a user agent, received an empty one/)
    const misshapen = await session.setEmulation({ ...phone, viewport: { width: 0, height: 844 } })
    assert.ok(!misshapen.ok)
    assert.equal(misshapen.failure.message, 'setEmulation: emulation: $.viewport.width expected integer >= 1, received 0.')
    assert.deepEqual(page.screens, [])
  })

  test("gives the driver's own refusal, as of another user agent or touch screen, and changes nothing", async (t) => {
    const { session, page } = await openScreen(t)
    const refusal = { class: 'unsupported' as const, message: 'Retest cannot add or remove a touch screen on a page that is open.', details: { refused: 'touch', inputSent: false } }
    page.screenRefusal = refusal
    const refused = await session.setEmulation({ ...phone, touch: true })
    assert.deepEqual(refused, { ok: false, failure: refusal })
  })

  test('stopped once the request went, says the page may have either screen, which a refusal never says', async (t) => {
    const { session, page } = await openScreen(t)
    const held = Promise.withResolvers<void>()
    page.screenAfter = held.promise
    const setting = session.setEmulation(phone)
    await new Promise((resolve) => setImmediate(resolve))
    const ending = session.end()
    const stopped = await setting
    assert.ok(!stopped.ok)
    assert.equal(stopped.failure.details?.['screen'], 'unknown')
    assert.match(stopped.failure.message, /The page may have the new screen or the one it had\.$/)
    held.resolve()
    assert.ok((await ending).ok)
    const refused = await (await openScreen(t)).session.setEmulation({ ...phone, deviceScaleFactor: 0 })
    assert.ok(!refused.ok)
    assert.equal(refused.failure.details?.['screen'], undefined, 'a refusal changed nothing, and says nothing of the screen')
  })

  test('is refused by name, with its engine, on a driver that cannot change an open page', async (t) => {
    const { session } = await openOn(t)
    const refused = await session.setEmulation(phone)
    assert.ok(!refused.ok)
    assert.equal(refused.failure.class, 'unsupported')
    assert.equal(refused.failure.message, 'The chromium driver cannot change the screen of a page that is open, so Retest sent nothing. Open a session with the screen in emulation.')
    assert.equal(refused.failure.details?.['engine'], 'chromium')
  })

  test('takes the action lane: refused while an action runs', async (t) => {
    const { session, page } = await openScreen(t, { hold: 'click' })
    page.show([{ testId: 'save', text: 'Save' }])
    const clicking = session.act({ kind: 'click', locator: { by: 'testId', value: 'save' } })
    await new Promise((resolve) => setImmediate(resolve))
    const during = await session.setEmulation(phone)
    assert.ok(!during.ok)
    assert.equal(during.failure.class, 'concurrent_commands')
    page.release()
    assert.ok((await clicking).result.ok)
    assert.deepEqual(page.screens, [])
  })

  test('keeps a reference from before it while its element is at its place, and refuses one the new layout moved', async (t) => {
    const { session, page } = await openScreen(t)
    const save = { testId: 'save', role: 'button', text: 'Save' }
    const menu = { testId: 'menu', role: 'button', text: 'Menu' }
    page.show([save, menu])
    const observed = await session.observe({ by: 'role', role: 'button' })
    assert.ok(observed.ok)
    const [saveRef, menuRef] = observed.look.elements.map((element) => element.ref)
    assert.ok(saveRef !== undefined && menuRef !== undefined)
    assert.deepEqual(await session.setEmulation(phone), { ok: true })
    // The narrow layout puts the menu before the save button, as a page that reorders for a phone does.
    page.show([menu, save])
    const moved = await session.act({ kind: 'click', ref: saveRef })
    assert.ok(!moved.result.ok, 'the save button is no longer at the place its look listed')
    assert.equal(moved.result.failure.details?.['refused'], 'changed')
    const fresh = await session.observe({ by: 'role', role: 'button' })
    assert.ok(fresh.ok)
    const freshSave = fresh.look.elements[1]?.ref
    assert.ok(freshSave !== undefined)
    assert.deepEqual(await session.setEmulation({ ...phone, viewport: { width: 412, height: 900 } }), { ok: true })
    const kept = await session.act({ kind: 'click', ref: freshSave })
    assert.ok(kept.result.ok, `a reference whose element is still at its place acts after a new screen: ${kept.result.ok ? '' : kept.result.failure.message}`)
  })
})

describe('one frame', () => {
  test('asked for nothing is the PNG the screenshot gives, and the frame options are not asked of the driver', async (t) => {
    const { session, page } = await openScreen(t)
    const framed = await session.frame()
    assert.ok(framed.ok, framed.ok ? '' : framed.failure.message)
    assert.equal(framed.frame.format, 'png')
    assert.deepEqual([...framed.frame.bytes], [0x89, 0x50, 0x4e, 0x47, 0])
    const timed = await session.frame({ timeoutMs: 500 })
    assert.ok(timed.ok)
    assert.equal(timed.frame.format, 'png')
    assert.deepEqual(page.framesTaken, [])
  })

  test('asked for a format, a quality or a width is taken as asked, and says what its bytes are', async (t) => {
    const { session, page } = await openScreen(t)
    const jpeg = await session.frame({ format: 'jpeg', quality: 40, maxWidth: 320, timeoutMs: 500 })
    assert.ok(jpeg.ok, jpeg.ok ? '' : jpeg.failure.message)
    assert.equal(jpeg.frame.format, 'jpeg')
    assert.deepEqual(jpeg.frame.bytes, fakeJpeg)
    const narrow = await session.frame({ maxWidth: 200 })
    assert.ok(narrow.ok)
    assert.equal(narrow.frame.format, 'jpeg', 'a frame that names no format is the JPEG the driver takes by default')
    const png = await session.frame({ format: 'png', maxWidth: 200 })
    assert.ok(png.ok)
    assert.equal(png.frame.format, 'png')
    assert.deepEqual(png.frame.bytes, fakePng)
    assert.deepEqual(page.framesTaken, [{ format: 'jpeg', quality: 40, maxWidth: 320 }, { maxWidth: 200 }, { format: 'png', maxWidth: 200 }])
  })

  test('options Retest cannot read are refused as a live frame source refuses them, and the page is not asked', async (t) => {
    const { session, page } = await openScreen(t)
    const pngQuality = await session.frame({ format: 'png', quality: 50 })
    assert.ok(!pngQuality.ok)
    assert.equal(pngQuality.failure.message, "A frame's quality is a JPEG's; a PNG takes none.")
    const tooGood = await session.frame({ quality: 101 })
    assert.ok(!tooGood.ok)
    assert.equal(tooGood.failure.message, "A frame's quality is a whole number from 0 to 100, received 101.")
    const narrowest = await session.frame({ maxWidth: 0 })
    assert.ok(!narrowest.ok)
    assert.match(narrowest.failure.message, /^Frame options are \{ format\?, quality\?, maxWidth\? \}: \$\.maxWidth expected integer >= 1, received 0\.$/)
    const sourced = session.frameSource({ format: 'png', quality: 50 })
    assert.ok(!sourced.ok)
    assert.equal(sourced.failure.message, pngQuality.failure.message, 'the frame and the live source read options alike')
    assert.deepEqual(page.framesTaken, [])
  })

  test('asked for a format, a quality or a width is refused by name with its engine on a driver that takes none', async (t) => {
    const { session } = await openOn(t)
    const refused = await session.frame({ format: 'jpeg' })
    assert.ok(!refused.ok)
    assert.equal(refused.failure.class, 'unsupported')
    assert.equal(refused.failure.message, 'The chromium driver takes one frame as a PNG of the page only, so Retest took none in another format, quality or width. Leave the options out on this engine.')
    assert.equal(refused.failure.details?.['engine'], 'chromium')
    const plain = await session.frame()
    assert.ok(plain.ok, 'the PNG is still taken')
  })
})
