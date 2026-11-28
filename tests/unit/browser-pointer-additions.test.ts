import type { Emulation } from '../../src/protocol/emulation.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { SentCommand } from './browser-fixtures.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { BrowserError } from '../../src/browser/browser-error.ts'
import { CdpClosedError } from '../../src/browser/cdp/errors.ts'
import { armPointFunction, disarmFunction, prepareFunction, registrationFunction, setOffFunction, verdictFunction } from '../../src/browser/page-scripts.ts'
import { functionsCalled, isRecord, mainFrame, never, protocolError, scriptedPage, value } from './browser-fixtures.ts'

// The Chromium page's double click, click at a point, reported point, new screen and single frame, over a scripted
// session: what goes to the browser, in what order, and what is refused before anything goes.

const facts = { href: 'http://app.test/start?token=1', title: 'Start' }
const page = { url: 'http://app.test/start', title: 'Start' }
const row = { by: 'testId', value: 'row' } as const
const desk: Emulation = { viewport: { width: 800, height: 600 }, deviceScaleFactor: 1, touch: false, isMobile: false }
const phone: Emulation = { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, touch: true, isMobile: true, userAgent: 'Retest phone' }
const firstClick = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
const doubleClick = [...firstClick, ...firstClick, 'dblclick']

type Script = {
  ready?: unknown
  verdict?: unknown
  /** Whether the document the press went to set off for another document, as its guard answers between two presses. */
  setOff?: boolean
  emulation?: Emulation
  input?: (method: string, params: unknown) => Promise<unknown>
}

// A page whose look readies at `ready`, an element's or the document's, and whose guard saw `verdict`.
function pressPage(script: Script = {}) {
  const ready = script.ready ?? { status: 'ready', point: { x: 10, y: 20 }, token: 1, via: null, scale: 1, page: facts, plan: null }
  return scriptedPage({
    call: (functionDeclaration) => {
      if (functionDeclaration === prepareFunction || functionDeclaration === armPointFunction) return value(ready)
      if (functionDeclaration === registrationFunction) return value(true)
      if (functionDeclaration === verdictFunction) return value(script.verdict ?? { reached: firstClick, intercepted: null, landed: '<button>', leaving: null })
      if (functionDeclaration === disarmFunction) return value(true)
      if (functionDeclaration === setOffFunction) return value(script.setOff ?? false)
      return Promise.reject(new Error('unexpected call'))
    },
    ...(script.emulation === undefined ? {} : { emulation: script.emulation }),
    ...(script.input === undefined ? {} : { input: script.input }),
  })
}

function inputs(sent: readonly SentCommand[]): unknown[] {
  return sent.flatMap(({ method, params }) => (method.startsWith('Input.') ? [params] : []))
}

// The browser commands and page functions in the order they went, the world's creation left out.
function steps(sent: readonly SentCommand[]): unknown[] {
  return sent.filter(({ method }) => method !== 'Page.createIsolatedWorld').map(({ method, params }) => {
    if (method === 'Runtime.callFunctionOn' && isRecord(params)) return params['functionDeclaration']
    return isRecord(params) && typeof params['type'] === 'string' ? `${method} ${params['type']}` : method
  })
}

// The arguments the first call of `functionDeclaration` was given.
function argumentsOf(sent: readonly SentCommand[], functionDeclaration: string): unknown {
  for (const { method, params } of sent) {
    if (method === 'Runtime.callFunctionOn' && isRecord(params) && params['functionDeclaration'] === functionDeclaration) return params['arguments']
  }
  return undefined
}

describe('a double click', () => {
  test('is readied and guarded once, then pressed twice at the same point, the second press counted as the second click', async () => {
    const { page: owned, sent } = pressPage({ verdict: { reached: doubleClick, intercepted: null, landed: '<tr>', leaving: null } })
    const { result, input } = await owned.dispatch({ kind: 'click', locator: row, clickCount: 2 }, 1000)
    assert.deepEqual(result, { ok: true, kind: 'click', point: { x: 10, y: 20 }, page })
    assert.equal(input, 'sent')
    const press = { x: 10, y: 20, button: 'left' }
    assert.deepEqual(inputs(sent), [
      { type: 'mouseMoved', x: 10, y: 20 },
      { type: 'mousePressed', ...press, clickCount: 1, buttons: 1 },
      { type: 'mouseReleased', ...press, clickCount: 1, buttons: 0 },
      { type: 'mousePressed', ...press, clickCount: 2, buttons: 1 },
      { type: 'mouseReleased', ...press, clickCount: 2, buttons: 0 },
    ])
    assert.deepEqual(steps(sent), [
      prepareFunction,
      verdictFunction,
      registrationFunction,
      'Input.dispatchMouseEvent mouseMoved',
      'Input.dispatchMouseEvent mousePressed',
      'Input.dispatchMouseEvent mouseReleased',
      setOffFunction,
      'Input.dispatchMouseEvent mousePressed',
      'Input.dispatchMouseEvent mouseReleased',
      disarmFunction,
    ])
    const given = argumentsOf(sent, prepareFunction)
    assert.ok(Array.isArray(given))
    assert.deepEqual(given[0], { value: { action: 'click', clicks: 2 } }, 'the page arms its guard for both presses')
    assert.deepEqual(argumentsOf(sent, setOffFunction), [{ value: 1 }], 'the document the presses went to is asked about its own arming')
  })

  test('whose first click set the document off to another sends no second press, and says so', async () => {
    const { page: owned, sent } = pressPage({ setOff: true, verdict: { reached: firstClick, intercepted: null, landed: '<a>', leaving: null } })
    const { result, input } = await owned.dispatch({ kind: 'click', locator: row, clickCount: 2 }, 1000)
    assert.deepEqual(result, {
      ok: false,
      failure: {
        class: 'outcome_unknown',
        message: "The first click to double-click getByTestId('row') opened another document, so Retest did not send the second press. Retest cannot tell what that one click did.",
        details: { reason: 'the page moved to a new document', secondPress: 'not_sent' },
      },
    })
    assert.equal(input, 'sent')
    assert.deepEqual(inputs(sent).map((params) => (isRecord(params) ? `${String(params['type'])} ${String(params['clickCount'] ?? '')}`.trim() : '')), ['mouseMoved', 'mousePressed 1', 'mouseReleased 1'])
  })

  test('whose first click the page was told opened another document holds back its second press without asking the page', async () => {
    let tell: ((method: string, params: unknown) => void) | undefined
    const { page: owned, sent, emit } = pressPage({
      verdict: { reached: firstClick, intercepted: null, landed: '<a>', leaving: null },
      // The page asks for another document as the first release reaches it, as a link does.
      input: async (_method, params) => {
        if (isRecord(params) && params['type'] === 'mouseReleased') tell?.('Page.frameRequestedNavigation', { frameId: mainFrame, url: 'http://app.test/next', disposition: 'currentTab' })
        return {}
      },
    })
    tell = emit
    const result = await owned.execute({ kind: 'click', locator: row, clickCount: 2 }, 1000)
    assert.ok(!result.ok)
    assert.equal(result.failure.details?.['secondPress'], 'not_sent')
    assert.equal(inputs(sent).length, 3)
    assert.equal(functionsCalled(sent).includes(setOffFunction), false, 'what the page was told is enough')
  })

  test('whose second press the element never heard, as one gone into a frame, fails with its input sent', async () => {
    const { page: owned } = pressPage({ verdict: { reached: [...firstClick, 'pointerdown'], intercepted: null, landed: '<iframe>', leaving: null } })
    assert.deepEqual(await owned.execute({ kind: 'click', locator: row, clickCount: 2 }, 1000), {
      ok: false,
      failure: {
        class: 'not_actionable',
        message: "Could not double-click getByTestId('row'): its first click reached it, and the double click did not. <iframe> is at its centre now, and Retest cannot tell what received the second press.",
        details: { check: 'hit-target', landed: '<iframe>', inputSent: true },
      },
    })
  })

  test('one click asks the page what it always asked, and is pressed once', async () => {
    const { page: owned, sent } = pressPage()
    const result = await owned.execute({ kind: 'click', locator: row }, 1000)
    assert.deepEqual(result, { ok: true, kind: 'click', point: { x: 10, y: 20 }, page })
    assert.equal(inputs(sent).length, 3)
    const given = argumentsOf(sent, prepareFunction)
    assert.ok(Array.isArray(given))
    assert.deepEqual(given[0], { value: { action: 'click' } }, 'no count goes for one click')
  })

  test('stopped once its first click went, sends no second, and takes nothing back', async () => {
    const stop = new AbortController()
    const interrupted: Failure = { class: 'interrupted', message: 'The run was interrupted.' }
    const { page: owned, sent } = scriptedPage({
      call: (functionDeclaration) => {
        if (functionDeclaration === prepareFunction) return value({ status: 'ready', point: { x: 10, y: 20 }, token: 1, via: null, scale: 1, page: facts, plan: null })
        if (functionDeclaration === registrationFunction) return value(true)
        if (functionDeclaration === verdictFunction) return value({ reached: firstClick, intercepted: null, landed: '<tr>', leaving: null })
        if (functionDeclaration === disarmFunction) return value(true)
        return Promise.reject(new Error('unexpected call'))
      },
      // The run stops as the first release reaches the browser, which still answers it.
      input: async (_method, params) => {
        if (isRecord(params) && params['type'] === 'mouseReleased') stop.abort(interrupted)
        return {}
      },
    })
    const { result, input } = await owned.dispatch({ kind: 'click', locator: row, clickCount: 2 }, 1000, stop.signal)
    assert.ok(!result.ok)
    assert.equal(result.failure.class, 'interrupted')
    assert.equal(result.failure.details?.['inputSent'], true)
    assert.equal(input, 'sent')
    const described = inputs(sent).map((params) => (isRecord(params) ? `${String(params['type'])} ${String(params['clickCount'] ?? '')}`.trim() : ''))
    assert.deepEqual(described, ['mouseMoved', 'mousePressed 1', 'mouseReleased 1'])
  })

  test('another element that took the second press is named, and the first click is said to have reached the element', async () => {
    const verdict = { reached: firstClick, intercepted: { event: 'pointerdown', by: '<div class="overlay">' }, landed: '<div class="overlay">', leaving: null }
    const { page: owned } = pressPage({ verdict })
    assert.deepEqual(await owned.execute({ kind: 'click', locator: row, clickCount: 2 }, 1000), {
      ok: false,
      failure: {
        class: 'not_actionable',
        message: `Could not double-click getByTestId('row'): its first click reached it, then another element, <div class="overlay">, took the pointerdown event of the second. Retest stopped what that element took before the page received it.`,
        details: { check: 'hit-target', interceptedBy: '<div class="overlay">', event: 'pointerdown' },
      },
    })
  })

  test('on a page that emulates a touch screen is refused, since every click there is a tap, and nothing is sent', async () => {
    const { page: owned, sent } = pressPage({ emulation: phone })
    const { result, input } = await owned.dispatch({ kind: 'click', locator: row, clickCount: 2 }, 1000)
    assert.deepEqual(result, {
      ok: false,
      failure: {
        class: 'unsupported',
        message: "Could not double-click getByTestId('row'): the page emulates a touch screen, where a click is a tap, and Retest does not double-tap.",
        details: { inputSent: false },
      },
    })
    assert.equal(input, 'not_sent')
    assert.deepEqual(sent, [])
  })
})

describe('a click at a point', () => {
  const at = { status: 'ready', point: { x: 120, y: 48 }, token: 3, via: null, scale: 1, page: facts, plan: null }

  test('arms the document for the point, presses there, and says where the pointer went', async () => {
    const { page: owned, sent } = pressPage({ ready: at, verdict: { reached: firstClick, intercepted: null, landed: '<canvas>', leaving: null } })
    const { result, input } = await owned.dispatch({ kind: 'clickAt', x: 120, y: 48 }, 1000)
    assert.deepEqual(result, { ok: true, kind: 'clickAt', point: { x: 120, y: 48 }, page })
    assert.equal(input, 'sent')
    assert.deepEqual(argumentsOf(sent, armPointFunction), [{ value: 'click' }, { value: { x: 120, y: 48 } }])
    assert.deepEqual(functionsCalled(sent), [armPointFunction, verdictFunction, registrationFunction, disarmFunction])
    assert.deepEqual(inputs(sent), [
      { type: 'mouseMoved', x: 120, y: 48 },
      { type: 'mousePressed', x: 120, y: 48, button: 'left', clickCount: 1, buttons: 1 },
      { type: 'mouseReleased', x: 120, y: 48, button: 'left', clickCount: 1, buttons: 0 },
    ])
  })

  test('passes wherever the press landed, a frame that took it included, since it named no element', async () => {
    const { page: owned } = pressPage({ ready: at, verdict: { reached: [], intercepted: null, landed: '<iframe>', leaving: null } })
    assert.deepEqual(await owned.execute({ kind: 'clickAt', x: 120, y: 48 }, 1000), { ok: true, kind: 'clickAt', point: { x: 120, y: 48 }, page })
  })

  test('twice is a double click there, whose guard waits for the dblclick', async () => {
    const { page: owned, sent } = pressPage({ ready: at, verdict: { reached: doubleClick, intercepted: null, landed: '<canvas>', leaving: null } })
    assert.deepEqual(await owned.execute({ kind: 'clickAt', x: 120, y: 48, clickCount: 2 }, 1000), { ok: true, kind: 'clickAt', point: { x: 120, y: 48 }, page })
    assert.deepEqual(argumentsOf(sent, armPointFunction), [{ value: 'dblclick' }, { value: { x: 120, y: 48 } }])
    assert.deepEqual(inputs(sent).map((params) => (isRecord(params) ? params['clickCount'] : undefined)), [undefined, 1, 1, 2, 2])
  })

  test('twice holds back its second press once the first set the document off to another, and says so', async () => {
    const { page: owned, sent } = pressPage({ ready: at, setOff: true, verdict: { reached: firstClick, intercepted: null, landed: '<canvas>', leaving: null } })
    assert.deepEqual(await owned.execute({ kind: 'clickAt', x: 120, y: 48, clickCount: 2 }, 1000), {
      ok: false,
      failure: {
        class: 'outcome_unknown',
        message: 'The first click to double-click at (120, 48) opened another document, so Retest did not send the second press. Retest cannot tell what that one click did.',
        details: { reason: 'the page moved to a new document', secondPress: 'not_sent' },
      },
    })
    assert.deepEqual(argumentsOf(sent, setOffFunction), [{ value: 3 }])
    assert.deepEqual(inputs(sent).map((params) => (isRecord(params) ? params['clickCount'] : undefined)), [undefined, 1, 1])
  })

  test('twice passes with no dblclick heard, since it names no element and a frame may take the presses', async () => {
    const { page: owned } = pressPage({ ready: at, verdict: { reached: [], intercepted: null, landed: '<iframe>', leaving: null } })
    assert.deepEqual(await owned.execute({ kind: 'clickAt', x: 120, y: 48, clickCount: 2 }, 1000), { ok: true, kind: 'clickAt', point: { x: 120, y: 48 }, page })
  })

  test('outside what the viewport shows is refused as usage, naming the view, and nothing is pressed', async () => {
    const { page: owned, sent } = pressPage({ ready: { status: 'outside', view: { left: 0, top: 0, right: 800, bottom: 600 } } })
    const { result, input } = await owned.dispatch({ kind: 'clickAt', x: 800, y: 20 }, 1000)
    assert.deepEqual(result, {
      ok: false,
      failure: {
        class: 'usage',
        message: 'Could not click at (800, 20): the point is outside the viewport, which shows x from 0 to 800 and y from 0 to 600 CSS pixels. Retest sent nothing.',
        details: { inputSent: false },
      },
    })
    assert.equal(input, 'not_sent')
    assert.deepEqual(functionsCalled(sent), [armPointFunction])
    assert.deepEqual(inputs(sent), [])
  })

  test('below 0, or not a finite number, is refused as usage before anything at all is sent', async () => {
    const { page: owned, sent } = pressPage({ ready: at })
    for (const point of [{ x: -1, y: 20 }, { x: 10, y: Number.NaN }, { x: Number.POSITIVE_INFINITY, y: 0 }]) {
      const { result, input } = await owned.dispatch({ kind: 'clickAt', ...point }, 1000)
      assert.ok(!result.ok && result.failure.class === 'usage', JSON.stringify(result))
      assert.equal(input, 'not_sent')
    }
    assert.deepEqual(sent, [])
  })

  test('is refused by a pinned dispatch, since it acts on no element there is to hold it to', async () => {
    const { page: owned, sent } = pressPage({ ready: at })
    const { result, input } = await owned.dispatchTo({ kind: 'clickAt', x: 120, y: 48 }, 'node-1', 1000)
    assert.ok(!result.ok)
    assert.equal(result.failure.class, 'usage')
    assert.equal(input, 'not_sent')
    assert.deepEqual(sent, [])
  })

  test('on a page that emulates a touch screen is a tap at the point, and a double one is refused', async () => {
    const tapped = { reached: ['pointerdown', 'touchstart', 'pointerup', 'touchend', 'mousedown', 'mouseup', 'click'], intercepted: null, landed: '<canvas>', leaving: null }
    const { page: owned, sent } = pressPage({ ready: at, verdict: tapped, emulation: phone })
    assert.deepEqual(await owned.execute({ kind: 'clickAt', x: 120, y: 48 }, 1000), { ok: true, kind: 'clickAt', point: { x: 120, y: 48 }, page })
    assert.deepEqual(argumentsOf(sent, armPointFunction), [{ value: 'tap' }, { value: { x: 120, y: 48 } }])
    assert.deepEqual(inputs(sent), [{ type: 'touchStart', touchPoints: [{ x: 120, y: 48 }] }, { type: 'touchEnd', touchPoints: [] }])
    const before = sent.length
    const doubled = await owned.execute({ kind: 'clickAt', x: 120, y: 48, clickCount: 2 }, 1000)
    assert.deepEqual(doubled, { ok: false, failure: { class: 'unsupported', message: 'Could not double-click at (120, 48): the page emulates a touch screen, where a click is a tap, and Retest does not double-tap.', details: { inputSent: false } } })
    assert.equal(sent.length, before)
  })
})

describe('the point a pointer action reports', () => {
  test('a tap says where it touched, and a press, which has no pointer, says nothing of one', async () => {
    const tapped = { reached: ['pointerdown', 'touchstart'], intercepted: null, landed: '<button>', leaving: null }
    const { page: owned } = pressPage({ emulation: phone, verdict: tapped })
    assert.deepEqual(await owned.execute({ kind: 'tap', locator: row }, 1000), { ok: true, kind: 'tap', point: { x: 10, y: 20 }, page })
    const keys = pressPage({ ready: { status: 'ready', point: null, token: 1, via: null, scale: 1, page: facts, plan: null }, verdict: { reached: ['keydown'], intercepted: null, landed: '<input>', leaving: null } })
    assert.deepEqual(await keys.page.execute({ kind: 'press', locator: row, key: 'Enter' }, 1000), { ok: true, kind: 'press', page })
  })
})

describe('a new screen for an open page', () => {
  function screenPage(emulation: Emulation | undefined) {
    const scripted = scriptedPage({
      call: () => Promise.reject(new Error('no page function runs')),
      other: (method) => (method.startsWith('Emulation.') ? Promise.resolve({}) : Promise.reject(new Error(`unexpected ${method}`))),
      ...(emulation === undefined ? {} : { emulation }),
    })
    return scripted
  }

  test('is applied as opening applies it, and the user agent the page holds is never sent again', async () => {
    const { page: owned, sent } = screenPage(desk)
    assert.deepEqual(await owned.setEmulation({ viewport: { width: 500, height: 400 }, deviceScaleFactor: 2, touch: false, isMobile: true }, 1000), { ok: true })
    assert.deepEqual(sent, [{ method: 'Emulation.setDeviceMetricsOverride', params: { width: 500, height: 400, deviceScaleFactor: 2, mobile: true } }])
    const held = screenPage(phone)
    assert.deepEqual(await held.page.setEmulation({ ...phone, viewport: { width: 915, height: 412 } }, 1000), { ok: true })
    assert.deepEqual(held.sent.map(({ method }) => method), ['Emulation.setDeviceMetricsOverride', 'Emulation.setTouchEmulationEnabled'])
  })

  test('a page opened without one takes one, and the next is checked against the screen it then has', async () => {
    const { page: owned, sent } = screenPage(undefined)
    assert.deepEqual(await owned.setEmulation(desk, 1000), { ok: true })
    assert.deepEqual(await owned.setEmulation({ ...desk, viewport: { width: 1280, height: 720 } }, 1000), { ok: true })
    assert.deepEqual(sent.map(({ params }) => (isRecord(params) ? params['width'] : undefined)), [800, 1280])
  })

  test('another user agent, or a touch screen added or removed, is refused by name, and nothing is sent', async () => {
    const plain = screenPage(desk)
    assert.deepEqual(await plain.page.setEmulation({ ...desk, userAgent: 'Retest phone' }, 1000), {
      ok: false,
      failure: { class: 'unsupported', message: "Retest cannot change the user agent of a page that is open: the page keeps the browser's own user agent. Open a new page for another user agent.", details: { refused: 'userAgent', inputSent: false } },
    })
    assert.deepEqual(await plain.page.setEmulation({ ...desk, touch: true }, 1000), {
      ok: false,
      failure: { class: 'unsupported', message: 'Retest cannot add or remove a touch screen on a page that is open: the page keeps no touch screen, which decides whether its clicks are taps. Open a new page for another screen.', details: { refused: 'touch', inputSent: false } },
    })
    assert.deepEqual(plain.sent, [])
    const held = screenPage(phone)
    const changed = await held.page.setEmulation({ ...phone, userAgent: 'Another phone' }, 1000)
    assert.ok(!changed.ok)
    assert.equal(changed.failure.message, 'Retest cannot change the user agent of a page that is open: the page keeps the user agent it opened with. Open a new page for another user agent.')
    const dropped = await held.page.setEmulation({ viewport: phone.viewport, deviceScaleFactor: 1, touch: true, isMobile: true }, 1000)
    assert.ok(!dropped.ok && dropped.failure.details?.['refused'] === 'userAgent', 'leaving the user agent out would mean the browser own, which the page does not hold')
    assert.deepEqual(held.sent, [])
  })

  test('a screen that is not one is refused as usage', async () => {
    const { page: owned, sent } = screenPage(desk)
    const result = await owned.setEmulation({ ...desk, viewport: { width: 0, height: 600 } }, 1000)
    assert.deepEqual(result, {
      ok: false,
      failure: { class: 'usage', message: 'A screen to emulate is { viewport: { width, height }, deviceScaleFactor, touch, isMobile, userAgent? }: $.viewport.width expected integer >= 1, received 0.', details: { inputSent: false } },
    })
    assert.deepEqual(sent, [])
  })

  // A page whose browser answers a change of the screen as `answer` says, until the test changes it.
  function answeringPage(first: () => Promise<unknown>) {
    let answer = first
    const scripted = scriptedPage({
      call: () => Promise.reject(new Error('no page function runs')),
      other: (method) => (method.startsWith('Emulation.') ? answer() : Promise.reject(new Error(`unexpected ${method}`))),
      emulation: desk,
    })
    return { ...scripted, answerWith: (next: () => Promise<unknown>) => { answer = next } }
  }

  test('a change the browser did not answer in time says it cannot tell whether the page took it, and the next one goes', async () => {
    const { page: owned, answerWith } = answeringPage(never)
    assert.deepEqual(await owned.setEmulation({ ...desk, viewport: { width: 500, height: 400 } }, 100), {
      ok: false,
      failure: {
        class: 'timeout',
        message: 'Retest asked the browser for the new screen, and cannot tell whether the page took it: the browser did not answer within 100 ms. The page may show the new screen or the one it had.',
        details: { screen: 'unknown' },
      },
    })
    answerWith(() => Promise.resolve({}))
    assert.deepEqual(await owned.setEmulation({ ...desk, viewport: { width: 640, height: 480 } }, 1000), { ok: true }, 'the screen it keeps is compared as before')
  })

  test('a change the browser answered with an error may have been taken in part, and says so rather than throwing', async () => {
    const { page: owned } = answeringPage(() => Promise.reject(protocolError('Emulation.setDeviceMetricsOverride', 'Invalid parameters')))
    const result = await owned.setEmulation({ ...desk, viewport: { width: 500, height: 400 } }, 1000)
    assert.deepEqual(result, {
      ok: false,
      failure: {
        class: 'outcome_unknown',
        message: "Retest asked the browser for the new screen, and cannot tell whether the page took it: the browser's answer did not say it was done (Emulation.setDeviceMetricsOverride failed: Invalid parameters (-32000)). The page may show the new screen or the one it had.",
        details: { screen: 'unknown' },
      },
    })
  })

  test('a change that never reached the browser changed nothing, and says nothing of an unknown screen', async () => {
    const closed = new CdpClosedError({ method: 'Emulation.setDeviceMetricsOverride', sessionId: 'S1' }, 'the browser closed the pipe')
    const { page: owned } = answeringPage(() => Promise.reject(closed))
    assert.deepEqual(await owned.setEmulation({ ...desk, viewport: { width: 500, height: 400 } }, 1000), {
      ok: false,
      failure: { class: 'session_lost', message: 'Retest lost the page before it could change the screen the page emulates: the browser closed the pipe.', details: { reason: 'the browser closed the pipe' } },
    })
  })
})

describe('one frame of the page', () => {
  // What the browser says of a desktop viewport 800 by 600 CSS pixels, scrolled 30 down, one device pixel to a CSS pixel.
  const deskMetrics = metrics({ width: 800, height: 600, devicePixels: 1, top: 30 })

  function metrics({ width, height, devicePixels, top = 0, pinch = 1 }: { width: number; height: number; devicePixels: number; top?: number; pinch?: number }) {
    return {
      layoutViewport: { pageX: 0, pageY: top, clientWidth: width * devicePixels, clientHeight: height * devicePixels },
      cssLayoutViewport: { pageX: 0, pageY: top, clientWidth: width, clientHeight: height },
      cssVisualViewport: { offsetX: 0, offsetY: 0, pageX: 0, pageY: top, clientWidth: width, clientHeight: height, scale: pinch, zoom: 1 },
      cssContentSize: { x: 0, y: 0, width, height: 2000 },
    }
  }

  const shot = { data: Buffer.from('frame').toString('base64') }

  function framePage(read: unknown = deskMetrics, other?: (method: string) => Promise<unknown> | undefined) {
    return scriptedPage({
      call: () => Promise.reject(new Error('a frame calls no page function')),
      other: (method) => {
        const answered = other?.(method)
        if (answered !== undefined) return answered
        if (method === 'Page.getLayoutMetrics') return Promise.resolve(read)
        if (method === 'Page.captureScreenshot') return Promise.resolve(shot)
        if (method.startsWith('Emulation.')) return Promise.resolve({})
        return Promise.reject(new Error(`unexpected ${method}`))
      },
      emulation: desk,
    })
  }

  function captured(sent: readonly SentCommand[]): unknown[] {
    return sent.flatMap(({ method, params }) => (method === 'Page.captureScreenshot' ? [params] : []))
  }

  // The clip of the only frame taken.
  function clipOf(sent: readonly SentCommand[]): Record<string, unknown> {
    const [params] = captured(sent)
    assert.ok(isRecord(params), JSON.stringify(params))
    const clip = params['clip']
    assert.ok(isRecord(clip), JSON.stringify(params))
    return clip
  }

  test('is a JPEG unless a PNG is asked, at the quality asked, and the screenshot stays a PNG', async () => {
    const { page: owned, sent } = framePage()
    assert.deepEqual(Buffer.from(await owned.takeFrame({}, 1000)).toString(), 'frame')
    await owned.takeFrame({ format: 'png' }, 1000)
    await owned.takeFrame({ quality: 60 }, 1000)
    await owned.takeFrame({ format: 'jpeg', quality: 0 }, 1000)
    await owned.screenshot(1000)
    assert.deepEqual(captured(sent), [{ format: 'jpeg' }, { format: 'png' }, { format: 'jpeg', quality: 60 }, { format: 'jpeg', quality: 0 }, { format: 'png' }])
    assert.deepEqual(sent.map(({ method }) => method), Array.from({ length: 5 }, () => 'Page.captureScreenshot'), 'a frame of the whole size reads nothing first')
  })

  test('wider than asked is clipped to what the browser says the viewport shows and scaled down, never wider than asked', async () => {
    const { page: owned, sent } = framePage()
    await owned.takeFrame({ format: 'jpeg', quality: 60, maxWidth: 200 }, 1000)
    assert.deepEqual(sent.map(({ method }) => method), ['Page.getLayoutMetrics', 'Page.captureScreenshot'], 'the size comes from the browser, and no page function runs')
    const clip = clipOf(sent)
    assert.deepEqual({ ...clip, scale: undefined }, { x: 0, y: 30, width: 800, height: 600, scale: undefined })
    const scale = Number(clip['scale'])
    assert.ok(scale < 0.25 && scale > 0.2499, `scale ${scale}`)
    assert.ok(Math.ceil(800 * scale) <= 200, 'rounded up, the frame is still no wider than asked')
    const [params] = captured(sent)
    assert.deepEqual(isRecord(params) ? { format: params['format'], quality: params['quality'] } : undefined, { format: 'jpeg', quality: 60 })
  })

  test('counts the device pixels of each CSS pixel, as the browser gives both widths', async () => {
    const { page: owned, sent } = framePage(metrics({ width: 800, height: 600, devicePixels: 2 }))
    await owned.takeFrame({ maxWidth: 1000 }, 1000)
    const scale = Number(clipOf(sent)['scale'])
    assert.ok(Math.ceil(800 * scale * 2) <= 1000 && 800 * scale * 2 > 999, `scale ${scale}`)
  })

  test('no wider than asked already is drawn at the scale the screen draws it, never larger', async () => {
    const wide = framePage()
    await wide.page.takeFrame({ maxWidth: 4000 }, 1000)
    assert.equal(clipOf(wide.sent)['scale'], 1)
    const zoomedOut = framePage(metrics({ width: 960, height: 1800, devicePixels: 2, pinch: 0.5 }))
    await zoomedOut.page.takeFrame({ maxWidth: 1500 }, 1000)
    assert.equal(clipOf(zoomedOut.sent)['scale'], 0.5, 'the screen draws it 960 × 0.5 × 2 = 960 pixels wide, under the 1500 asked')
  })

  // The main frame's commit of the document `startNavigating` set off for.
  const committed = { frame: { id: mainFrame, url: 'http://app.test/next?code=1', loaderId: 'L2' } }

  test('without maxWidth, and a screenshot, are taken at once while the page is on its way to another document', async () => {
    const { page: owned, sent, startNavigating } = framePage()
    startNavigating()
    assert.equal(owned.openingDocument(), true)
    await owned.takeFrame({ format: 'jpeg' }, 1000)
    await owned.screenshot(1000)
    assert.deepEqual(captured(sent), [{ format: 'jpeg' }, { format: 'png' }])
  })

  test('with maxWidth sends no clipped capture while the page is on its way to another document, and names it when the time ends', async () => {
    const { page: owned, sent, startNavigating } = framePage()
    startNavigating()
    await assert.rejects(owned.takeFrame({ maxWidth: 200 }, 300), (error: unknown) => {
      assert.ok(error instanceof BrowserError)
      assert.deepEqual(error.failure, {
        class: 'timeout',
        message: 'Could not take a frame of the page no wider than 200 pixels within 300 ms: the page was still opening http://app.test/next, and Chrome draws no frame at another size until a document is there. A frame without maxWidth is taken as the page shows it.',
        details: { check: 'navigation', url: 'http://app.test/next', waitedMs: 300 },
      })
      return true
    })
    assert.deepEqual(sent, [], 'nothing is read or captured while the page is on its way')
  })

  test('with maxWidth is taken once the document the page was opening commits', async () => {
    const { page: owned, sent, startNavigating, emit } = framePage()
    startNavigating()
    const framing = owned.takeFrame({ maxWidth: 200 }, 2000)
    await delay(30)
    assert.deepEqual(captured(sent), [])
    emit('Page.frameNavigated', committed)
    assert.equal(Buffer.from(await framing).toString(), 'frame')
    assert.ok(Number(clipOf(sent)['scale']) < 0.25)
  })

  test('with maxWidth whose page sets off while it reads the viewport sends no clipped capture into it, and waits for that document', async () => {
    let setOff: (() => void) | undefined
    const { page: owned, sent, startNavigating, emit } = framePage(deskMetrics, (method) => {
      if (method !== 'Page.getLayoutMetrics' || setOff === undefined) return undefined
      setOff()
      setOff = undefined
      return Promise.resolve(deskMetrics)
    })
    setOff = startNavigating
    const framing = owned.takeFrame({ maxWidth: 200 }, 2000)
    await delay(30)
    const framed = (): string[] => sent.flatMap(({ method }) => (method === 'Page.getLayoutMetrics' || method === 'Page.captureScreenshot' ? [method] : []))
    assert.deepEqual(framed(), ['Page.getLayoutMetrics'], 'the viewport was read, and the capture held back')
    emit('Page.frameNavigated', committed)
    assert.equal(Buffer.from(await framing).toString(), 'frame')
    assert.deepEqual(framed(), ['Page.getLayoutMetrics', 'Page.getLayoutMetrics', 'Page.captureScreenshot'], 'read again in the document that arrived')
  })

  test('of a viewport that shows nothing is refused by name', async () => {
    const { page: owned } = framePage(metrics({ width: 0, height: 600, devicePixels: 1 }))
    await assert.rejects(owned.takeFrame({ maxWidth: 200 }, 1000), (error: unknown) => error instanceof BrowserError && error.failure.class === 'not_actionable' && /shows 0 by 600 CSS pixels/.test(error.failure.message))
  })

  test('scaled to a width waits for a change of the screen under way, a screenshot does not, and the change waits for the frame', async () => {
    const changed = Promise.withResolvers<unknown>()
    const measured = Promise.withResolvers<unknown>()
    let held: 'change' | 'measure' = 'change'
    const { page: owned, sent } = framePage(deskMetrics, (method) => {
      if (method === 'Emulation.setDeviceMetricsOverride' && held === 'change') return changed.promise
      if (method === 'Page.getLayoutMetrics' && held === 'measure') return measured.promise
      return undefined
    })
    const methods = (): string[] => sent.map(({ method }) => method)
    const changing = owned.setEmulation({ ...desk, deviceScaleFactor: 2 }, 1000)
    const framing = owned.takeFrame({ maxWidth: 200 }, 1000)
    await owned.screenshot(1000)
    await delay(20)
    assert.ok(methods().includes('Emulation.setDeviceMetricsOverride'))
    assert.equal(methods().includes('Page.getLayoutMetrics'), false, 'the frame reads no size while the screen changes')
    changed.resolve({})
    assert.deepEqual(await changing, { ok: true })
    await framing
    assert.ok(methods().indexOf('Page.getLayoutMetrics') > methods().indexOf('Emulation.setDeviceMetricsOverride'))
    held = 'measure'
    const before = sent.length
    const framingAgain = owned.takeFrame({ maxWidth: 200 }, 1000)
    const changingAgain = owned.setEmulation(desk, 1000)
    await delay(20)
    assert.deepEqual(sent.slice(before).map(({ method }) => method), ['Page.getLayoutMetrics'], 'the change waits for the frame asked before it')
    measured.resolve(deskMetrics)
    await framingAgain
    assert.deepEqual(await changingAgain, { ok: true })
    assert.deepEqual(sent.slice(before).map(({ method }) => method), ['Page.getLayoutMetrics', 'Page.captureScreenshot', 'Emulation.setDeviceMetricsOverride'])
  })

  test('whose time runs out while a change of the screen is under way sends nothing, and says why', async () => {
    const { page: owned, sent } = framePage(deskMetrics, (method) => (method === 'Emulation.setDeviceMetricsOverride' ? never() : undefined))
    const changing = owned.setEmulation({ ...desk, deviceScaleFactor: 2 }, 200)
    await assert.rejects(owned.takeFrame({ maxWidth: 200 }, 50), (error: unknown) => {
      assert.ok(error instanceof BrowserError)
      assert.deepEqual(error.failure, { class: 'timeout', message: 'Could not take a frame of the page within 50 ms: a change of the screen or a frame asked before it was still under way, so Retest sent nothing.', details: { waitedMs: 50 } })
      return true
    })
    assert.equal(sent.some(({ method }) => method === 'Page.getLayoutMetrics'), false)
    const ended = await changing
    assert.equal(ended.ok ? undefined : ended.failure.details?.['screen'], 'unknown')
  })

  test('options a frame cannot take are refused as usage before anything is sent', async () => {
    const { page: owned, sent } = framePage()
    for (const [options, message] of [
      [{ format: 'png', quality: 50 }, "A frame's quality is a JPEG's; a PNG takes none."],
      [{ quality: 101 }, "A frame's quality is a whole number from 0 to 100, received 101."],
      [{ maxWidth: 0 }, 'Frame options are { format?, quality?, maxWidth? }: $.maxWidth expected integer >= 1, received 0.'],
    ] as const) {
      await assert.rejects(owned.takeFrame(options, 1000), (error: unknown) => error instanceof BrowserError && error.failure.class === 'usage' && error.failure.message === message)
    }
    assert.deepEqual(sent, [])
  })
})
