import type { GuardedEvent, GuardVerdict } from '../../src/browser/input-guard.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { guardFailure } from '../../src/browser/input-guard.ts'
import { armPointFunction, disarmFunction, prepareFunction, strayFunction, verdictFunction } from '../../src/browser/page-scripts.ts'
import { FakeInput, fakePage, oneElement } from './browser-fake-page.ts'

// The input guard in the page for a double click and for a press at a point: what it lets through, what it stops, and
// when its arming ends; then how Retest reads what it saw.

const facts = { href: 'http://app.test/start?token=1', title: 'Fake page' }
const firstClick: GuardedEvent[] = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
const row = { by: 'testId', value: 'row' } as const

describe("a double click's guard", () => {
  test('watches both presses and the dblclick they make, and ends with the dblclick', async () => {
    const page = fakePage()
    const target = page.element('row')
    page.document.atPoint = target
    const readiness = await page.call(prepareFunction, { action: 'click', clicks: 2 }, oneElement, target)
    assert.deepEqual(readiness, { status: 'ready', point: { x: 50, y: 10 }, token: 1, via: null, scale: 1, page: facts, plan: null })
    const verdict = page.call(verdictFunction, 1)
    for (const type of [...firstClick, ...firstClick, 'dblclick']) assert.equal(page.dispatch(type, target).stopped, false, type)
    assert.deepEqual(await verdict, { reached: [...firstClick, ...firstClick, 'dblclick'], intercepted: null, landed: '<input data-testid="row">', leaving: null })
    assert.equal(page.call(disarmFunction, 1), true, 'the arming was the latest')
    const cover = page.element('cover')
    assert.equal(page.dispatch('dblclick', cover).stopped, false, 'a dblclick after the arming ended belongs to the page')
  })

  test('stops a second press another element takes, and the dblclick that would follow it there', async () => {
    const page = fakePage()
    const target = page.element('row')
    const cover = page.element('cover')
    page.document.atPoint = target
    await page.call(prepareFunction, { action: 'click', clicks: 2 }, oneElement, target)
    const verdict = page.call(verdictFunction, 1)
    for (const type of firstClick) assert.equal(page.dispatch(type, target).stopped, false, type)
    page.document.atPoint = cover
    for (const type of [...firstClick, 'dblclick']) assert.equal(page.dispatch(type, cover).stopped, true, `the second ${type}`)
    assert.deepEqual(await verdict, {
      reached: firstClick,
      intercepted: { event: 'pointerdown', by: '<input data-testid="cover">' },
      landed: '<input data-testid="cover">',
      leaving: null,
    })
  })

  test("one click's guard still ends with its click, and lets a later dblclick through", async () => {
    const page = fakePage()
    const target = page.element('row')
    page.document.atPoint = target
    await page.call(prepareFunction, { action: 'click' }, oneElement, target)
    const verdict = page.call(verdictFunction, 1)
    for (const type of firstClick) page.dispatch(type, target)
    assert.deepEqual(await verdict, { reached: firstClick, intercepted: null, landed: '<input data-testid="row">', leaving: null })
    assert.equal(page.dispatch('dblclick', page.element('cover')).stopped, false)
    assert.equal(page.listening('dblclick'), 1, 'the guard hears a dblclick from the start of the document, before the page can listen')
  })

  test('on a label lets through, after each of its clicks, the click the label passes to a control outside it, as one click does', async () => {
    const page = fakePage()
    const label = page.element('agree-label')
    const box = new FakeInput(page.document, 'checkbox', { 'data-testid': 'agree' })
    page.document.atPoint = label
    let toggles = 0
    // The browser passes each click of the label on to its control, which the page toggles unless the guard stopped it.
    const passOn = (): void => {
      if (page.dispatch('click', box).stopped) return
      box.checked = !box.checked
      toggles += 1
    }
    await page.call(prepareFunction, { action: 'click', clicks: 2 }, oneElement, label)
    const verdict = page.call(verdictFunction, 1)
    for (const type of firstClick) assert.equal(page.dispatch(type, label).stopped, false, `the first ${type}`)
    passOn()
    for (const type of firstClick) assert.equal(page.dispatch(type, label).stopped, false, `the second ${type}`)
    passOn()
    assert.equal(page.dispatch('dblclick', label).stopped, false)
    const reached: GuardedEvent[] = [...firstClick, ...firstClick, 'dblclick']
    const seen = { reached, intercepted: null, landed: '<input data-testid="agree-label">', leaving: null }
    assert.deepEqual(await verdict, seen, 'the clicks passed on are the page’s own, and none is taken for another element’s')
    assert.deepEqual([toggles, box.checked], [2, false], 'the checkbox ends where two clicks leave it')
    assert.equal(guardFailure({ kind: 'seen', ...seen }, { action: 'click', clicks: 2, multiline: false }, { by: 'testId', value: 'agree-label' }), undefined)
  })

  test('on a label still stops a second press another element takes after a click was passed on', async () => {
    const page = fakePage()
    const label = page.element('agree-label')
    const box = new FakeInput(page.document, 'checkbox', { 'data-testid': 'agree' })
    const cover = page.element('cover')
    page.document.atPoint = label
    await page.call(prepareFunction, { action: 'click', clicks: 2 }, oneElement, label)
    const verdict = page.call(verdictFunction, 1)
    for (const type of firstClick) page.dispatch(type, label)
    assert.equal(page.dispatch('click', box).stopped, false, 'the click passed on')
    page.document.atPoint = cover
    assert.equal(page.dispatch('pointerdown', cover).stopped, true, 'the second press is checked again')
    for (const type of ['mousedown', 'pointerup', 'mouseup', 'click', 'dblclick']) assert.equal(page.dispatch(type, cover).stopped, true, type)
    assert.deepEqual(await verdict, { reached: firstClick, intercepted: { event: 'pointerdown', by: '<input data-testid="cover">' }, landed: '<input data-testid="cover">', leaving: null })
  })
})

describe("a press at a point's guard", () => {
  test('is armed for the document at a point inside the view, and any element there may take the press', async () => {
    const page = fakePage()
    const anywhere = page.element('canvas')
    page.document.atPoint = anywhere
    assert.deepEqual(page.call(armPointFunction, 'click', { x: 120, y: 48 }), { status: 'ready', point: { x: 120, y: 48 }, token: 1, via: null, scale: 1, page: facts, plan: null })
    const verdict = page.call(verdictFunction, 1)
    for (const type of firstClick) assert.equal(page.dispatch(type, anywhere).stopped, false, type)
    assert.deepEqual(await verdict, { reached: firstClick, intercepted: null, landed: '<input data-testid="canvas">', leaving: null })
  })

  test('a double click at a point waits for its dblclick', async () => {
    const page = fakePage()
    const anywhere = page.element('canvas')
    page.document.atPoint = anywhere
    page.call(armPointFunction, 'dblclick', { x: 0, y: 0 })
    const verdict = page.call(verdictFunction, 1)
    for (const type of [...firstClick, ...firstClick, 'dblclick']) page.dispatch(type, anywhere)
    assert.deepEqual(await verdict, { reached: [...firstClick, ...firstClick, 'dblclick'], intercepted: null, landed: '<input data-testid="canvas">', leaving: null })
  })

  test('ends any arming before it, so text a fill bound to a password field still had on its way is stopped as stray', async () => {
    const page = fakePage()
    const field = new FakeInput(page.document, 'password', { 'data-testid': 'password' })
    page.document.atPoint = field
    await page.call(prepareFunction, { action: 'fill', multiline: false, origins: ['http://app.test'], password: true }, oneElement, field)
    page.call(armPointFunction, 'click', { x: 10, y: 10 })
    assert.equal(page.dispatch('beforeinput', field).stopped, true, 'the text never lands')
    assert.deepEqual(page.call(strayFunction), { event: 'beforeinput', by: '<input data-testid="password">', origin: 'http://app.test' })
  })

  test('a point outside what the viewport shows arms nothing, and answers the view', () => {
    const page = fakePage()
    for (const at of [{ x: 800, y: 10 }, { x: 10, y: 600 }, { x: -0.5, y: 10 }]) {
      assert.deepEqual(page.call(armPointFunction, 'click', at), { status: 'outside', view: { left: 0, top: 0, right: 800, bottom: 600 } }, JSON.stringify(at))
    }
    assert.equal(page.call(disarmFunction, 1), false, 'nothing was armed')
    page.visualViewport.offsetLeft = 100
    assert.deepEqual(page.call(armPointFunction, 'click', { x: 50, y: 10 }), { status: 'outside', view: { left: 100, top: 0, right: 900, bottom: 600 } }, 'a zoomed page shows what its visual viewport shows')
  })
})

describe('what the guard saw, as Retest reads it', () => {
  const doubled = { action: 'click', clicks: 2, multiline: false } as const
  const atPoint = { action: 'click', at: { x: 120, y: 48 }, multiline: false } as const

  test('a double click whose second press another element took says the first click reached the element', () => {
    const verdict: GuardVerdict = { kind: 'seen', reached: firstClick, intercepted: { event: 'mousedown', by: '<div class="menu">' }, landed: '<div class="menu">', leaving: null }
    assert.deepEqual(guardFailure(verdict, doubled, row), {
      class: 'not_actionable',
      message: `Could not double-click getByTestId('row'): its first click reached it, then another element, <div class="menu">, took the mousedown event of the second. Retest stopped what that element took before the page received it.`,
      details: { check: 'hit-target', interceptedBy: '<div class="menu">', event: 'mousedown' },
    })
  })

  test('a double click another element took before its first click was done says so', () => {
    const verdict: GuardVerdict = { kind: 'seen', reached: [], intercepted: { event: 'pointerdown', by: '<div class="overlay">' }, landed: '<div class="overlay">', leaving: null }
    assert.deepEqual(guardFailure(verdict, doubled, row), {
      class: 'not_actionable',
      message: `Could not double-click getByTestId('row'): another element, <div class="overlay">, took the pointerdown event before its first click was done. Retest stopped what that element took before the page received it.`,
      details: { check: 'hit-target', interceptedBy: '<div class="overlay">', event: 'pointerdown' },
    })
  })

  test('a double click that reached its element passed, and one whose document was replaced is unknown', () => {
    const reached: GuardVerdict = { kind: 'seen', reached: [...firstClick, ...firstClick, 'dblclick'], intercepted: null, landed: '<tr>', leaving: null }
    assert.equal(guardFailure(reached, doubled, row), undefined)
    assert.deepEqual(guardFailure({ kind: 'replaced' }, doubled, row), {
      class: 'outcome_unknown',
      message: "The page moved to a new document while Retest tried to double-click getByTestId('row'), so Retest cannot tell whether the double-click took effect.",
      details: { reason: 'the page moved to a new document' },
    })
  })

  test('a double click passes only once its dblclick reached the element, and says how far it got when it did not', () => {
    const shown = (reached: GuardedEvent[]): GuardVerdict => ({ kind: 'seen', reached, intercepted: null, landed: '<iframe>', leaving: null })
    const unfinished = (first: string) => ({
      class: 'not_actionable',
      message: `Could not double-click getByTestId('row'): ${first} reached it, and the double click did not. <iframe> is at its centre now, and Retest cannot tell what received the second press.`,
      details: { check: 'hit-target', landed: '<iframe>', inputSent: true },
    })
    assert.deepEqual(guardFailure(shown([...firstClick, ...firstClick]), doubled, row), unfinished('its first click'), 'both clicks reached it, and the dblclick went elsewhere')
    assert.deepEqual(guardFailure(shown(firstClick), doubled, row), unfinished('its first click'), 'the second press went where the guard hears nothing')
    assert.deepEqual(guardFailure(shown(['pointerdown', 'mousedown']), doubled, row), unfinished('its first press'))
    assert.equal(guardFailure(shown(firstClick), { action: 'click', multiline: false }, row), undefined, 'one click needs no dblclick')
    assert.equal(guardFailure(shown(firstClick), { ...atPoint, clicks: 2 }, undefined), undefined, 'a press at a point names no element to hear it')
  })

  test('a press at a point passed wherever it landed, a frame included, and is unknown only once its document went', () => {
    const intoFrame: GuardVerdict = { kind: 'seen', reached: [], intercepted: null, landed: '<iframe>', leaving: null }
    assert.equal(guardFailure(intoFrame, atPoint, undefined), undefined)
    assert.deepEqual(guardFailure({ kind: 'replaced' }, atPoint, undefined), {
      class: 'outcome_unknown',
      message: 'The page moved to a new document while Retest tried to click at (120, 48), so Retest cannot tell whether the click took effect.',
      details: { reason: 'the page moved to a new document' },
    })
    assert.deepEqual(guardFailure({ kind: 'unregistered' }, atPoint, undefined), {
      class: 'not_actionable',
      message: 'Could not click at (120, 48): the page moved to a new document before Retest sent input.',
      details: { reason: 'the page moved to a new document', inputSent: false },
    })
  })
})
