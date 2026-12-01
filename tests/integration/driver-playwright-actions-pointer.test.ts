import type { TestContext } from 'node:test'
import type { BrowserCommand, OwnedPage } from '../../src/browser/contract.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { playwrightCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { guardRecordOf } from '../../src/driver/playwright/guard.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { assertOk, byTestId, failureOf, goto, observe, openPage, servePages, sharedBrowser } from './browser-harness.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

// The pointer options of phase D on the Playwright driver (lane D3: C-017, C-024, C-025), on the engine
// RETEST_TEST_ENGINE names: a double click and a click of several presses, the right and the middle button, keys held
// through a click, a press at a point of the element, and a wait before each release. Each goes through the guard on
// input: a point another element covers is never pressed, a point inside the element named is, and a double click whose
// second press another element took is not done. The page notes, in the capture phase, each mouse and key event its
// window hears, with the button, the press count, the keys held and the point, so a case shows what reached the page.

const skip = drivenByPlaywright() ? false : 'the pointer options are the Playwright driver one; run with RETEST_DRIVER=playwright'
const browser = sharedBrowser()
const target = byTestId('target')
// The driver as its one error names it, as "The Playwright driver on Firefox".
const driverWho = (): string => playwrightCapabilities(engineUnderTest().name).who

const heard = `<p data-testid="heard"></p><script>
  const heardList = []
  let pressedAt = 0
  for (const type of ['mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'keydown', 'keyup']) {
    addEventListener(type, (event) => {
      if (type === 'contextmenu') event.preventDefault()
      const on = event.target && event.target.dataset ? event.target.dataset.testid || event.target.localName : 'none'
      let note = type + '@' + on
      if (type.startsWith('key')) note += ':' + event.key
      else note += ':b' + event.button + ':d' + event.detail
      if (type === 'mousedown') pressedAt = performance.now()
      if (type === 'mouseup') note += ':held' + Math.round(performance.now() - pressedAt)
      if (type === 'click') note += (event.shiftKey ? ':shift' : '') + (event.altKey ? ':alt' : '') + (event.ctrlKey ? ':ctrl' : '') + (event.metaKey ? ':meta' : '') + ':at' + Math.round(event.offsetX) + ',' + Math.round(event.offsetY)
      heardList.push(note)
      document.querySelector('[data-testid="heard"]').textContent = heardList.join(' ')
    }, true)
  }
</script>`

const style = `<style>
  body { margin: 0 }
  [data-testid="target"] { position: absolute; left: 40px; top: 40px; width: 200px; height: 80px; border: 0; padding: 0; margin: 0 }
  [data-testid="inner"] { position: absolute; left: 150px; top: 50px; width: 40px; height: 20px }
  [data-testid="cover"] { position: absolute; left: 40px; top: 40px; width: 60px; height: 80px; z-index: 5; background: rgba(0, 0, 0, 0.1) }
</style>`

const button = `<button data-testid="target">Press <span data-testid="inner">me</span></button>`

async function pageWith(t: TestContext, body: string, emulation?: { viewport: { width: number; height: number }; deviceScaleFactor: number; touch: boolean; isMobile: boolean }): Promise<OwnedPage> {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8">${style}<body>${body}${heard}</body>` })
  const opened = await openPage(t, browser(), site.url, emulation === undefined ? {} : { emulation })
  assertOk(await goto(opened, '/'))
  return opened
}

function run(page: OwnedPage, command: BrowserCommand, timeoutMs: number = defaultTimeouts.action): Promise<CommandResult> {
  return page.execute(command, timeoutMs)
}

async function heardOf(page: OwnedPage): Promise<readonly string[]> {
  const text = (await observe(page, 'heard')).text ?? ''
  return text === '' ? [] : text.split(' ')
}

// The clicks and double clicks the page heard, by element, button and press count.
async function clicksOf(page: OwnedPage): Promise<readonly string[]> {
  return (await heardOf(page)).filter((note) => /^(click|dblclick)@/.test(note)).map((note) => note.split(':').slice(0, 3).join(':'))
}

test('a dblclick() is two presses the page hears as a double click, and so is a click of two presses', { skip }, async (t) => {
  const page = await pageWith(t, button)
  assertOk(await run(page, { kind: 'click', locator: target, method: 'dblclick', clickCount: 2 }))
  assert.deepEqual(await clicksOf(page), ['click@target:b0:d1', 'click@target:b0:d2', 'dblclick@target:b0:d2'])
  const again = await pageWith(t, button)
  assertOk(await run(again, { kind: 'click', locator: target, clickCount: 2 }))
  assert.deepEqual(await clicksOf(again), ['click@target:b0:d1', 'click@target:b0:d2', 'dblclick@target:b0:d2'])
})

test('a click of three presses is heard as three clicks of rising count', { skip }, async (t) => {
  const page = await pageWith(t, button)
  assertOk(await run(page, { kind: 'click', locator: target, clickCount: 3 }))
  const clicks = await clicksOf(page)
  t.diagnostic(`${engineUnderTest().label}: ${clicks.join(' ')}`)
  assert.deepEqual(clicks.filter((note) => note.startsWith('click@')), ['click@target:b0:d1', 'click@target:b0:d2', 'click@target:b0:d3'])
})

test('the right button opens the context menu and the middle button clicks aside, and neither is a click', { skip }, async (t) => {
  const right = await pageWith(t, button)
  assertOk(await run(right, { kind: 'click', locator: target, button: 'right' }))
  const heardRight = await heardOf(right)
  t.diagnostic(`${engineUnderTest().label} right: ${heardRight.join(' ')}`)
  assert.ok(heardRight.some((note) => note.startsWith('mousedown@target:b2:')), heardRight.join(' '))
  assert.ok(heardRight.some((note) => note.startsWith('contextmenu@target:b2:')), heardRight.join(' '))
  assert.equal(heardRight.filter((note) => note.startsWith('click@')).length, 0, heardRight.join(' '))
  const middle = await pageWith(t, button)
  assertOk(await run(middle, { kind: 'click', locator: target, button: 'middle' }))
  const heardMiddle = await heardOf(middle)
  t.diagnostic(`${engineUnderTest().label} middle: ${heardMiddle.join(' ')}`)
  assert.ok(heardMiddle.some((note) => note.startsWith('mousedown@target:b1:')), heardMiddle.join(' '))
  assert.ok(heardMiddle.some((note) => note.startsWith('auxclick@target:b1:')), heardMiddle.join(' '))
  assert.equal(heardMiddle.filter((note) => note.startsWith('click@')).length, 0, heardMiddle.join(' '))
})

test('keys held through a click reach the page as keys, and the click says they were held', { skip }, async (t) => {
  const page = await pageWith(t, button)
  const result = await run(page, { kind: 'click', locator: target, modifiers: ['Shift', 'Alt'] })
  assertOk(result)
  const heardKeys = await heardOf(page)
  t.diagnostic(`${engineUnderTest().label}: ${heardKeys.join(' ')}`)
  assert.ok(heardKeys.some((note) => /^click@target:b0:d1:shift:alt:/.test(note)), heardKeys.join(' '))
  for (const key of ['Shift', 'Alt']) {
    assert.ok(heardKeys.some((note) => note.endsWith(`:${key}`) && note.startsWith('keydown@')), `${key} went down: ${heardKeys.join(' ')}`)
    assert.ok(heardKeys.some((note) => note.endsWith(`:${key}`) && note.startsWith('keyup@')), `${key} came up: ${heardKeys.join(' ')}`)
  }
  // The guard let the held keys through: it stopped nothing.
  assert.equal(guardRecordOf(result)?.stoppedEvents, 0)
  const other = await pageWith(t, button)
  assertOk(await run(other, { kind: 'click', locator: target, modifiers: ['ControlOrMeta'] }))
  const clicked = (await heardOf(other)).find((note) => note.startsWith('click@'))
  assert.match(clicked ?? '', process.platform === 'darwin' ? /:meta:/ : /:ctrl:/)
})

test('a click at a point presses that point of the element, and a point of an element inside it lands there', { skip }, async (t) => {
  const page = await pageWith(t, button)
  assertOk(await run(page, { kind: 'click', locator: target, position: { x: 150, y: 12 } }))
  const at = (await heardOf(page)).find((note) => note.startsWith('click@target'))
  const point = /:at(\d+),(\d+)$/.exec(at ?? '')
  assert.ok(point !== null, at)
  assert.ok(Math.abs(Number(point[1]) - 150) <= 1 && Math.abs(Number(point[2]) - 12) <= 1, at)
  const inside = await pageWith(t, button)
  assertOk(await run(inside, { kind: 'click', locator: target, position: { x: 160, y: 55 } }))
  assert.deepEqual(await clicksOf(inside), ['click@inner:b0:d1'])
})

test('a click at a point another element covers is never pressed, and fails by name; a point beside the cover is pressed', { skip }, async (t) => {
  const page = await pageWith(t, `${button}<div data-testid="cover"></div>`)
  const failure = failureOf(await run(page, { kind: 'click', locator: target, position: { x: 10, y: 10 } }, 1500))
  t.diagnostic(`${engineUnderTest().label}: ${failure.class}: ${failure.message}`)
  assert.equal(failure.class, 'not_actionable', JSON.stringify(failure))
  assert.equal(failure.message, `Refused: R7 real-input\nCould not click getByTestId('target') within 1500 ms: another element, <div data-testid="cover">, covers its point { x: 10, y: 10 }.\nClose what covers it first, or check that it belongs there.`)
  assert.equal(failure.details?.['rule'], 'R7')
  assert.deepEqual([failure.details?.['atX'], failure.details?.['atY']], [10, 10])
  assert.deepEqual(await clicksOf(page), [])
  assertOk(await run(page, { kind: 'click', locator: target, position: { x: 150, y: 10 } }))
  assert.deepEqual(await clicksOf(page), ['click@target:b0:d1'])
})

test('a delay holds each press before its release', { skip }, async (t) => {
  const page = await pageWith(t, button)
  assertOk(await run(page, { kind: 'click', locator: target, delay: 300 }))
  const release = (await heardOf(page)).find((note) => note.startsWith('mouseup@target'))
  const held = Number(/:held(\d+)$/.exec(release ?? '')?.[1])
  t.diagnostic(`${engineUnderTest().label}: held ${held} ms`)
  assert.ok(held >= 250, release)
})

test('a double click whose second press another element takes is not done, and the page never hears it as one', { skip }, async (t) => {
  // The first click shows a cover over the button, so the second press lands on the cover.
  const page = await pageWith(t, `${button}<div data-testid="cover" style="display: none; width: 200px"></div><script>
    document.querySelector('[data-testid="target"]').addEventListener('click', () => { document.querySelector('[data-testid="cover"]').style.display = 'block' }, { once: true })
  </script>`)
  const failure = failureOf(await run(page, { kind: 'click', locator: target, method: 'dblclick', clickCount: 2 }, 2000))
  t.diagnostic(`${engineUnderTest().label}: ${failure.class}: ${failure.message}`)
  assert.ok(failure.class === 'not_actionable' || failure.class === 'outcome_unknown', JSON.stringify(failure))
  assert.match(failure.message, /dblclick getByTestId\('target'\)|getByTestId\('target'\)\.dblclick\(\)/)
  const clicks = await clicksOf(page)
  assert.equal(clicks.filter((note) => note.startsWith('dblclick@')).length, 0, clicks.join(' '))
  assert.deepEqual(clicks.filter((note) => note.startsWith('click@target')), ['click@target:b0:d1'])
})

test('a hover at a point moves the mouse there, holding keys, and a check at a point ticks the box', { skip }, async (t) => {
  const page = await pageWith(t, `${button}<input type="checkbox" data-testid="box" style="position: absolute; left: 40px; top: 200px; width: 30px; height: 30px; margin: 0">`)
  assertOk(await run(page, { kind: 'hover', locator: target, position: { x: 20, y: 20 }, modifiers: ['Shift'] }))
  const moved = await heardOf(page)
  assert.ok(moved.some((note) => note.startsWith('keydown@') && note.endsWith(':Shift')), moved.join(' '))
  const checked = await run(page, { kind: 'check', locator: byTestId('box'), position: { x: 5, y: 5 } })
  assertOk(checked)
  assert.equal((await observe(page, 'box')).checked, true)
})

test('a check at a point of a hidden box, which Retest clicks through its label, is refused by name, and nothing is sent', { skip }, async (t) => {
  const page = await pageWith(t, `<label data-testid="label"><input type="checkbox" data-testid="box" style="display: none"> Remember me</label>`)
  const failure = failureOf(await run(page, { kind: 'check', locator: byTestId('box'), position: { x: 1, y: 1 } }))
  assert.equal(failure.class, 'unsupported')
  assert.equal(failure.message, `Not supported: clickAt\n${driverWho()} cannot check getByTestId('box') at a point: it is a hidden control, which Retest clicks through its label.\nLeave out position, or click the label at a point of its own.`)
  assert.equal(failure.details?.['inputSent'], false)
  assert.equal((await observe(page, 'box')).checked, false)
  assert.deepEqual(await heardOf(page), [])
})

test('a tap at a point presses that point on a touch screen, as the tap the runner sends for a click there', { skip }, async (t) => {
  // On a touch screen the runner sends a click as a tap, with the click's point and keys, and refuses a click a tap
  // cannot be (src/runner/touch-pointer.ts, tests/unit/pointer-options.test.ts).
  const touchScreen = { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, touch: true, isMobile: false }
  const page = await pageWith(t, button, touchScreen)
  assertOk(await run(page, { kind: 'tap', locator: target, position: { x: 150, y: 10 } }))
  const at = (await heardOf(page)).find((note) => note.startsWith('click@target'))
  t.diagnostic(`${engineUnderTest().label}: ${at ?? 'no click'}`)
  const point = /:at(\d+),(\d+)$/.exec(at ?? '')
  assert.ok(point !== null && Math.abs(Number(point[1]) - 150) <= 1 && Math.abs(Number(point[2]) - 10) <= 1, at)
})

test('a click cut while Playwright holds its keys says it may have gone and names the keys that may still be down', { skip }, async (t) => {
  // The page holds its first keydown four seconds, so the call is cut while Playwright presses Shift, or just after.
  const page = await pageWith(t, `${button}<script>addEventListener('keydown', () => { const end = performance.now() + 4000; while (performance.now() < end) {} }, { capture: true, once: true })</script>`)
  const failure = failureOf(await run(page, { kind: 'click', locator: target, modifiers: ['Shift'] }, 1500))
  t.diagnostic(`${engineUnderTest().label}: ${failure.class}: ${failure.message}`)
  assert.ok(failure.class === 'timeout' || failure.class === 'outcome_unknown', JSON.stringify(failure))
  assert.equal(failure.details?.['inputSent'], true, JSON.stringify(failure))
  assert.match(failure.message, / Shift may still be held down on the page's keyboard\.$/)
  assert.equal(failure.details?.['mayBeHeld'], 'Shift')
})

// Review 3, finding 6: Playwright presses a click's modifiers where the keyboard focus is. With the focus in a frame and
// the element in the page, the frame hears the modifier go down and up, as a person's Shift reaches what has the focus,
// and keeps no stray of it for a later key.
test('a Shift-click on the page reaches the frame that holds the keyboard focus with its Shift, and leaves no stray', { skip }, async (t) => {
  const site = await servePages(t, {
    '/': `<!doctype html><meta charset="utf-8"><button data-testid="target">Target</button><p data-testid="clicked"></p>
<iframe data-testid="frame" src="/frame" style="width:300px;height:80px"></iframe><script>
  // A toolbar button keeps the focus where it was: its press moves no focus.
  document.querySelector('[data-testid="target"]').addEventListener('mousedown', (event) => event.preventDefault())
  document.querySelector('[data-testid="target"]').addEventListener('click', (event) => {
    document.querySelector('[data-testid="clicked"]').textContent = 'click' + (event.shiftKey ? ':shift' : '')
  })
</script>`,
    '/frame': `<!doctype html><meta charset="utf-8"><input data-testid="search" aria-label="Search"><p data-testid="keys"></p><script>
  const keysHeard = []
  for (const type of ['keydown', 'keyup']) addEventListener(type, (event) => {
    keysHeard.push(type + ':' + event.key)
    document.querySelector('[data-testid="keys"]').textContent = keysHeard.join(' ')
  }, true)
</script>`,
  })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  const search: LocatorRecipe = { by: 'testId', value: 'search', frame: [{ by: 'testId', value: 'frame' }] }
  assertOk(await page.execute({ kind: 'click', locator: search }, defaultTimeouts.action))
  assertOk(await page.execute({ kind: 'click', locator: target, modifiers: ['Shift'] }, defaultTimeouts.action))
  assert.equal((await observe(page, 'clicked')).text, 'click:shift')
  const keys: LocatorRecipe = { by: 'testId', value: 'keys', frame: [{ by: 'testId', value: 'frame' }] }
  assert.equal((await observe(page, keys)).text, 'keydown:Shift keyup:Shift', 'the frame with the focus heard the Shift go down and up')
  // A later key on the page's keyboard reaches the frame's field and is no stray of the earlier Shift.
  assertOk(await page.execute({ kind: 'press', key: 'a', typed: 'keys' }, defaultTimeouts.action))
  assert.equal((await observe(page, search)).value, 'a')
})
