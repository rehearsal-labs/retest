import type { Judging, Verdict } from '../../src/driver/playwright/guard.ts'
import type { Page, Request } from '../../src/driver/playwright/library.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Call } from '../../src/driver/playwright/call.ts'
import { guardRecordOf, inputGuardFactsOf, judge, keepGuardRecord, needsStrays, pressTaken, takenAroundFrame } from '../../src/driver/playwright/guard.ts'
import { guardFinderSource, guardInitSource, guardStraysPassSource } from '../../src/driver/playwright/guard-source.ts'
import { InputRequestTracker } from '../../src/driver/playwright/input-requests.ts'

// How the guard's answers become an action's outcome, without a browser. The guard itself, in the page, is proved on
// every engine by tests/integration/driver-playwright-guard.test.ts.

const field: LocatorRecipe = { by: 'testId', value: 'field' }
const save: LocatorRecipe = { by: 'testId', value: 'save' }
const none = { stray: null, strayCount: 0 }

function seen(overrides: Partial<Extract<Verdict, { status: 'seen' }>> = {}): Verdict {
  return {
    status: 'seen',
    documentId: 'd1',
    keyReached: false,
    textReached: false,
    inputs: 0,
    inputChange: 'none',
    pressesReached: 0,
    pressesStopped: 0,
    moveReached: false,
    dragStarted: false,
    dropMissed: false,
    movesStopped: 0,
    stopped: 0,
    intercepted: null,
    partial: null,
    leaving: null,
    navigated: null,
    erased: 0,
    focus: '<input data-testid="field">',
    strays: none,
    ...overrides,
  }
}

function arming(action: Judging['action'], overrides: Partial<Judging> = {}): Judging {
  return { recipe: action === 'click' || action === 'tap' || action === 'hover' ? save : field, action, focus: false, origins: undefined, secret: undefined, multiline: false, ...overrides }
}

const cover = { event: 'pointerdown', by: '<div id="cover">' }

describe('a press', () => {
  test('that started on the element reached it', () => {
    assert.deepEqual(judge(seen({ pressesReached: 1 }), arming('click'), undefined), { kind: 'reached' })
  })

  test('that another element took at its start was stopped whole, so it may go again', () => {
    assert.deepEqual(judge(seen({ pressesStopped: 1, stopped: 3, intercepted: cover }), arming('click'), undefined), { kind: 'again', landedOn: '<div id="cover">', event: 'pointerdown' })
  })

  // The guard stopped the release another element took, so R7 names it (D151, review 3 finding 7).
  test('that started on the element and was released on another went half, and fails at once under R7', () => {
    const judged = judge(seen({ pressesReached: 1, stopped: 2, partial: { event: 'pointerup', by: '<div id="cover">' } }), arming('click'), undefined)
    assert.deepEqual(judged, {
      kind: 'failed',
      failure: {
        class: 'not_actionable',
        message: `Refused: R7 real-input\nCould not click getByTestId('save'): it took the press, but another element, <div id="cover">, took the release. Retest stopped the release and the click before the page received them.\nClose what covers it first, or check that it belongs there.`,
        details: { check: 'hit-target', interceptedBy: '<div id="cover">', event: 'pointerup', stoppedEvents: 2, rule: 'R7' },
      },
    })
  })

  test('the guard never saw leaves the outcome unknown (R4)', () => {
    const judged = judge(seen(), arming('tap'), undefined)
    assert.equal(judged.kind === 'failed' && judged.failure.class, 'outcome_unknown')
  })

  test("stopped until the time ran out names the element on top and how many events were stopped, as R7's refusal of a cover that stays", () => {
    assert.deepEqual(pressTaken({ recipe: save, action: 'click' }, { kind: 'again', landedOn: '<div id="cover">', event: 'pointerdown' }, 6), {
      class: 'not_actionable',
      message: `Refused: R7 real-input\nCould not click getByTestId('save'): another element, <div id="cover">, was on top of it each time Retest pressed. Retest stopped each press before the page received it.\nClose what covers it first, or check that it belongs there.`,
      details: { check: 'hit-target', interceptedBy: '<div id="cover">', event: 'pointerdown', stoppedEvents: 6, rule: 'R7' },
    })
  })
})

describe('a move for a hover', () => {
  test('that landed on the element reached it, and one another element took may go again', () => {
    assert.deepEqual(judge(seen({ moveReached: true }), arming('hover'), undefined), { kind: 'reached' })
    assert.deepEqual(judge(seen({ movesStopped: 1, stopped: 1, intercepted: { event: 'mousemove', by: '<div id="cover">' } }), arming('hover'), undefined), {
      kind: 'again',
      landedOn: '<div id="cover">',
      event: 'mousemove',
    })
  })
})

describe('typing', () => {
  test('that reached the field is done', () => {
    assert.deepEqual(judge(seen({ textReached: true }), arming('fill'), undefined), { kind: 'reached' })
  })

  test('that another field would have taken fails as not actionable, naming that field', () => {
    const judged = judge(seen({ stopped: 2, intercepted: { event: 'beforeinput', by: '<input id="b">' } }), arming('fill'), undefined)
    assert.deepEqual(judged, {
      kind: 'failed',
      failure: {
        class: 'not_actionable',
        message: `Refused: R7 real-input\nCould not fill getByTestId('field'): the keyboard focus moved to another element, <input id="b">, before Retest typed. Retest stopped the typing before the page received it.\nWait for what moved the keyboard focus, or find the field again.`,
        details: { check: 'focused', focus: '<input id="b">', event: 'beforeinput', rule: 'R7' },
      },
    })
  })

  test('held back from a page that set off for another origin names that origin and the secret', () => {
    const judged = judge(seen({ leaving: 'https://elsewhere.example' }), arming('fill', { focus: true, secret: 'password', origins: ['https://app.example'] }), undefined)
    assert.deepEqual(judged, {
      kind: 'failed',
      failure: {
        class: 'not_actionable',
        message: `Refused: R1 secret-stays-out\nCould not fill getByTestId('field') with {{password}}: the page started to open https://elsewhere.example before Retest typed. Retest kept the page where it was and did not type {{password}}.\nWait for the page to finish opening the next address, then fill the field there.`,
        details: { origin: 'https://elsewhere.example', leaving: true, rule: 'R1' },
      },
    })
  })

  test('stopped by a frame the focus moved into names the frame, and says nothing was typed', () => {
    const verdict = seen()
    assert.equal(needsStrays(verdict, 'fill'), true)
    const judged = judge(verdict, arming('fill', { focus: true, secret: 'password' }), { event: 'beforeinput', by: '<input id="inside">', origin: 'http://127.0.0.1:5001' })
    assert.deepEqual(judged, {
      kind: 'failed',
      failure: {
        class: 'not_actionable',
        message: `Refused: R7 real-input\nCould not fill getByTestId('field') with {{password}}: the keyboard focus moved into a frame of http://127.0.0.1:5001 before the text arrived. Retest stopped the typing before that frame received it, and typed nothing.\nWait for what moved the keyboard focus, or find the field again.`,
        details: { check: 'focused', frame: 'http://127.0.0.1:5001', event: 'beforeinput', rule: 'R7' },
      },
    })
  })

  test('that a secret fill sent and nobody saw leaves the outcome unknown (R4)', () => {
    const judged = judge(seen(), arming('fill', { focus: true, secret: 'password' }), undefined)
    assert.equal(judged.kind === 'failed' && judged.failure.class, 'outcome_unknown')
  })

  test('text that reached no element and that nothing stopped leaves the outcome unknown, never done (R4)', () => {
    const judged = judge(seen({ focus: '<body>' }), arming('fill'), undefined)
    assert.deepEqual(judged, {
      kind: 'failed',
      failure: {
        class: 'outcome_unknown',
        message: "Retest typed into getByTestId('field'), but the text never reached the element's document, and the keyboard focus is on <body>. Retest cannot tell what received the text.",
        details: { focus: '<body>' },
      },
    })
    const typed = judge(seen({ focus: '<button>' }), arming('type'), undefined)
    assert.equal(typed.kind === 'failed' && typed.failure.class, 'outcome_unknown')
  })

  test('that a document which replaced the armed one stopped fails, naming where the page went', () => {
    const replaced: Verdict = { status: 'replaced', documentId: 'd2', strays: { stray: { event: 'beforeinput', by: '<input>', origin: 'http://127.0.0.1:5002' }, strayCount: 2 } }
    assert.deepEqual(judge(replaced, arming('fill', { focus: true, secret: 'password' }), undefined), {
      kind: 'failed',
      failure: {
        class: 'not_actionable',
        message: `Refused: R1 secret-stays-out\nCould not fill getByTestId('field') with {{password}}: the page moved to http://127.0.0.1:5002 before the text arrived. Retest stopped the typing before that document received it, and typed nothing.\nWait for the page to finish opening the next address, then fill the field there.`,
        details: { origin: 'http://127.0.0.1:5002', moved: true, rule: 'R1' },
      },
    })
  })

  test('that a document which replaced the armed one never stopped had reached the field, since the armed one let go only then', () => {
    assert.deepEqual(judge({ status: 'replaced', documentId: 'd2', strays: none }, arming('fill', { focus: true, secret: 'password' }), undefined), { kind: 'reached' })
  })
})

describe('a key', () => {
  test('whose keydown reached the element is done, and the rest of it belongs to the page', () => {
    assert.deepEqual(judge(seen({ keyReached: true }), arming('press'), undefined), { kind: 'reached' })
    assert.equal(needsStrays(seen({ keyReached: true }), 'press'), false)
  })

  test('that another element would have taken fails at once', () => {
    const judged = judge(seen({ intercepted: { event: 'keydown', by: '<input id="b">' } }), arming('press'), undefined)
    assert.equal(judged.kind === 'failed' && judged.failure.message, `Refused: R7 real-input\nCould not press the key on getByTestId('field'): the keyboard focus moved to another element, <input id="b">, before the key arrived. Retest stopped the key before the page received it.\nWait for what moved the keyboard focus, or find the element again.`)
    assert.equal(judged.kind === 'failed' && judged.failure.details?.['rule'], 'R7')
  })
})

describe('what a guard could not answer', () => {
  test('leaves the outcome unknown', () => {
    for (const status of ['absent', 'failed', 'ambiguous', 'disarmed'] as const) {
      const judged = judge({ status }, arming('click'), undefined)
      assert.equal(judged.kind === 'failed' && judged.failure.class, 'outcome_unknown', status)
    }
  })
})

describe('the page sources', () => {
  const names = { request: 'retest-request-name', reply: 'retest-reply-name', report: 'retest-report-name' }

  test('parse as scripts', () => {
    assert.doesNotThrow(() => new Function(guardInitSource(names)))
    assert.doesNotThrow(() => new Function(guardInitSource(names, true)))
    assert.doesNotThrow(() => new Function(guardStraysPassSource(names)))
    assert.doesNotThrow(() => new Function(`return ${guardFinderSource(names)}`))
  })

  test('make a guard that lets typing nothing armed go on only when it was made shareable and is told so (lane D9)', () => {
    assert.match(guardInitSource(names), /createGuard\(P, "retest-report-name", false\)/)
    assert.match(guardInitSource(names, true), /createGuard\(P, "retest-report-name", true\)/)
    const passing = guardStraysPassSource(names)
    assert.ok(passing.includes('"retest-request-name"') && passing.includes('{"op":"strays-pass"}'), 'it sends the guard its command by the bridge')
    for (const forbidden of ['window.__', 'globalThis.', '.data', '.key ']) assert.ok(!passing.includes(forbidden), `the script holds ${forbidden}`)
  })

  test('make no second guard in a window that has one: the init script asks the bridge before it makes one (lane E)', () => {
    const source = guardInitSource(names)
    const asked = source.indexOf('!heard("retest-request-name")')
    assert.ok(asked > 0 && asked < source.lastIndexOf('createGuard(P, "retest-report-name"'), 'it asks before it makes a guard')
    assert.ok(source.includes('heard("retest-request-name-unheard")'), 'it first sends an event no listener has, to know whether sending reaches any')
  })

  test('carry the event names, which is all a page would need to reach the guard', () => {
    assert.ok(guardInitSource(names).includes('"retest-request-name"') && guardInitSource(names).includes('"retest-reply-name"'))
    assert.ok(guardFinderSource(names).includes('"retest-request-name"') && guardFinderSource(names).includes('"retest-reply-name"'))
  })

  test('put nothing on the window and read nothing that is typed', () => {
    const source = guardInitSource(names)
    for (const forbidden of ['window.__', 'globalThis.', '.data', '.key ']) assert.ok(!source.includes(forbidden), `the init script holds ${forbidden}`)
    // Its one use of the console is `console.debug`, taken before any page script runs, by which a select armed for a
    // report tells Retest the options it holds (lane B2); nothing typed goes there.
    assert.deepEqual(source.match(/console\.\w+/g), ['console.debug'])
    assert.ok(source.includes('"retest-report-name"'), 'the report carries a name no page knows')
  })
})

test("a click a frame heard nothing of, whose press the page's own guard stopped on a cover over the frame, may go again", () => {
  const inFrame = judge(seen(), arming('click'), undefined)
  assert.equal(inFrame.kind, 'failed')
  const around = seen({ pressesStopped: 1, stopped: 3, intercepted: { event: 'pointerdown', by: '<div data-testid="cover">' } })
  assert.deepEqual(takenAroundFrame(inFrame, seen(), around, 'click'), { kind: 'again', landedOn: '<div data-testid="cover">', event: 'pointerdown' })
  assert.deepEqual(takenAroundFrame(inFrame, seen({ moveReached: true }), around, 'click'), { kind: 'again', landedOn: '<div data-testid="cover">', event: 'pointerdown' }, 'the mouse reached the frame and brought the cover up')
  assert.equal(takenAroundFrame(inFrame, seen(), seen(), 'click'), inFrame, 'a page whose guard stopped nothing leaves the judgement as it was')
  const reachedInFrame = seen({ pressesReached: 1 })
  assert.equal(takenAroundFrame(inFrame, reachedInFrame, around, 'click'), inFrame, 'a press the frame heard is judged by the frame alone')
})

describe("what the guard did for a command (review of phase B, finding 3)", () => {
  test('adds up over every input of the command, and is not in place once any input went unguarded', () => {
    const call = new Call({ timeoutMs: 1000 })
    assert.equal(call.guard, undefined)
    call.noteGuard({ stoppedEvents: 2, landedOn: '<div id="cover">', inPlace: true })
    call.noteGuard({ stoppedEvents: 0, landedOn: undefined, inPlace: false })
    call.noteGuard({ stoppedEvents: 1, landedOn: '<span>', inPlace: true })
    assert.deepEqual(call.guard, { stoppedEvents: 3, landedOn: '<div id="cover">', inPlace: false })
  })

  test('says the page erased the guard once any input was judged after the page erased it, and stays in place', () => {
    const call = new Call({ timeoutMs: 1000 })
    call.noteGuard({ stoppedEvents: 0, landedOn: undefined, inPlace: true })
    call.noteGuard({ stoppedEvents: 0, landedOn: undefined, inPlace: true, erased: true })
    call.noteGuard({ stoppedEvents: 0, landedOn: undefined, inPlace: true })
    assert.deepEqual(call.guard, { stoppedEvents: 0, landedOn: undefined, inPlace: true, erased: true })
    const result = keepGuardRecord({ ok: true, kind: 'fill' }, call.guard)
    assert.deepEqual(inputGuardFactsOf(result), { stoppedEvents: 0, inPlace: true, erased: true })
  })

  test("goes out with the command's result, and a result with no guarded input has none", () => {
    const result = keepGuardRecord({ ok: true, kind: 'fill' }, { stoppedEvents: 0, landedOn: undefined, inPlace: false })
    assert.deepEqual(guardRecordOf(result), { stoppedEvents: 0, landedOn: undefined, inPlace: false })
    // In the shape the runner reads from a page (lane C2's inputGuardOf).
    assert.deepEqual(inputGuardFactsOf(result), { stoppedEvents: 0, inPlace: false })
    assert.equal(guardRecordOf(keepGuardRecord({ ok: true, kind: 'fill' }, undefined)), undefined)
  })
})

describe('a pointer action (review of phase B, findings 7 and 10)', () => {
  test('during which the guard held back a navigation the page set off says so, and does not try again', () => {
    const judged = judge(seen({ pressesStopped: 1, stopped: 3, intercepted: cover, leaving: 'http://127.0.0.1:5000' }), arming('click'), undefined)
    assert.deepEqual(judged, {
      kind: 'failed',
      failure: {
        class: 'not_actionable',
        message: "Refused: R7 real-input\nCould not click getByTestId('save'): while Retest held back input another element took, the page set off for http://127.0.0.1:5000, and Retest cancelled that navigation, so the page stayed where it was.\nClose what covers it first, or check that it belongs there.",
        details: { check: 'navigation', cancelled: 'http://127.0.0.1:5000', rule: 'R7' },
      },
    })
    const hovered = judge(seen({ movesStopped: 1, stopped: 1, intercepted: cover, leaving: 'http://127.0.0.1:5000' }), arming('hover'), undefined)
    assert.equal(hovered.kind === 'failed' && hovered.failure.details?.['check'], 'navigation')
  })

  test('of several presses whose first reached and a later one another element took did not reach whole, under R7', () => {
    const judged = judge(seen({ pressesReached: 1, pressesStopped: 1, stopped: 3, intercepted: cover }), arming('click'), undefined)
    assert.deepEqual(judged, {
      kind: 'failed',
      failure: {
        class: 'not_actionable',
        message: `Refused: R7 real-input\nCould not click getByTestId('save'): it took a press, but another element, <div id="cover">, took a later one. Retest stopped that press before the page received it.\nClose what covers it first, or check that it belongs there.`,
        details: { check: 'hit-target', interceptedBy: '<div id="cover">', event: 'pointerdown', stoppedEvents: 3, rule: 'R7' },
      },
    })
  })
})

describe('every disarm Retest sends names its arming (review 3, finding 4)', () => {
  // A disarm that names no arming ends whatever the document has armed, the next command's arming among them, so each
  // one Retest sends in the background names the arming it ends. Only the finder, within one query of its own, sends
  // one that names none (guard-source.ts).
  test('each disarm in guard.ts carries an arming id', () => {
    const source = readFileSync(fileURLToPath(new URL('../../src/driver/playwright/guard.ts', import.meta.url)), 'utf8')
    const disarms = [...source.matchAll(/\{ op: 'disarm'[^}]*\}/g)].map((found) => found[0])
    assert.ok(disarms.length >= 3, `found ${disarms.length} disarms`)
    for (const disarm of disarms) assert.match(disarm, /\barming\b/, `${disarm} names no arming`)
  })

  test("the guard's own unknown outcome names why under its own key, never as a lost page's reason (finding 8)", () => {
    const judged = judge({ status: 'absent' }, { recipe: save, action: 'click', focus: false, origins: undefined, secret: undefined, multiline: false }, undefined)
    assert.ok(judged.kind === 'failed')
    assert.equal(judged.failure.class, 'outcome_unknown')
    assert.deepEqual(judged.failure.details, { why: 'Retest could not read what reached the page' })
  })
})

describe('the requests an input sent (R2)', () => {
  type Frame = { parentFrame(): Frame | null; url(): string }
  const main: Frame = { parentFrame: () => null, url: () => 'http://shop.test/cart' }
  const inner: Frame = { parentFrame: () => main, url: () => 'http://shop.test/chat' }
  const cart = { method: 'POST', path: '/api/cart' }
  const sent = (fields: { url?: string; method?: string; type?: string; frame?: Frame; navigation?: true; worker?: true; from?: Request; status?: number } = {}): Request =>
    ({
      url: () => fields.url ?? 'http://shop.test/api/cart?item=lamp',
      method: () => fields.method ?? 'POST',
      resourceType: () => fields.type ?? 'fetch',
      isNavigationRequest: () => fields.navigation === true,
      serviceWorker: () => (fields.worker === true ? {} : null),
      frame: () => fields.frame ?? main,
      redirectedFrom: () => fields.from ?? null,
      existingResponse: () => (fields.status === undefined ? null : { status: () => fields.status }),
    }) as unknown as Request
  // A tracker of a page that tells of its requests and its end as Playwright's does, on a clock the test moves.
  const tracked = (): { tracker: InputRequestTracker; at: (ms: number) => void; emit: (event: string, request?: Request) => void } => {
    const heard = new Map<string, (request?: Request) => void>()
    const page = { on: (event: string, listener: (request?: Request) => void): unknown => (heard.set(event, listener), page) }
    const tracker = new InputRequestTracker(page as unknown as Page)
    let now = 0
    tracker.clock = () => now
    return { tracker, at: (ms) => (now = ms), emit: (event, request) => heard.get(event)?.(request) }
  }
  // The answer a wait settled with, or `waits` while it has not settled.
  const settled = (answer: Promise<unknown>): Promise<unknown> => Promise.race([answer, new Promise((resolve) => setImmediate(resolve, 'waits'))])

  test("only a fetch or XHR that may change something, to the input's origin from its frame, is the input's", () => {
    const { tracker } = tracked()
    tracker.requested(sent())
    assert.equal(tracker.open.size, 0, "a request before any input is the page's own")
    tracker.sending('click', false, 'http://shop.test/cart', 1)
    const requests: [string, Request, boolean][] = [
      ['a POST by fetch', sent(), true],
      ['a PUT by XHR', sent({ type: 'xhr', method: 'PUT' }), true],
      ['a GET', sent({ method: 'GET' }), false],
      ['a HEAD', sent({ method: 'HEAD' }), false],
      ['an OPTIONS', sent({ method: 'OPTIONS' }), false],
      ['a form post', sent({ type: 'document', navigation: true }), false],
      ['a beacon', sent({ type: 'ping' }), false],
      ["a service worker's", sent({ worker: true }), false],
      ['to another origin', sent({ url: 'https://api.other.test/cart' }), false],
      ['from a frame inside the page', sent({ frame: inner }), false],
    ]
    for (const [, request] of requests) tracker.requested(request)
    assert.deepEqual(requests.map(([name, request]) => [name, tracker.open.has(request)]), requests.map(([name, , marked]) => [name, marked]))
    assert.deepEqual(tracker.open.get(requests[0]?.[1] ?? sent()), cart, 'the path is as the browser sent it, without its query')
    assert.equal(tracker.inputs, 1)
  })

  test('the window lasts from the send to 50 ms after the verdict; a hover opens none, and an input in a frame takes its own requests', () => {
    const { tracker, at } = tracked()
    const ended = tracker.sending('fill', false, 'http://shop.test/cart', 1)
    at(500)
    const slow = sent()
    tracker.requested(slow)
    ended()
    at(550)
    const grace = sent()
    tracker.requested(grace)
    at(551)
    const late = sent()
    tracker.requested(late)
    assert.deepEqual([slow, grace, late].map((request) => tracker.open.has(request)), [true, true, false])
    tracker.sending('hover', false, 'http://shop.test/cart', 2)
    assert.deepEqual([tracker.inputs, tracker.open.size], [1, 2], 'a hover is no input')
    tracker.sending('click', true, 'http://shop.test/chat', 3)
    const fromFrame = sent({ frame: inner })
    const fromPage = sent()
    tracker.requested(fromFrame)
    tracker.requested(fromPage)
    assert.deepEqual([tracker.open.has(fromFrame), tracker.open.has(fromPage), tracker.inputs], [true, false, 2])
  })

  test("only the last input action's requests count: a new action starts afresh, and the keys of one action are one", () => {
    const { tracker } = tracked()
    tracker.sending('click', false, 'http://shop.test/cart', 1)()
    const clicked = sent()
    tracker.requested(clicked)
    // A select is typed key by key, each key a guarded input of the same command.
    tracker.sending('press', false, 'http://shop.test/cart', 2)()
    const firstKey = sent({ method: 'PUT' })
    tracker.requested(firstKey)
    tracker.sending('press', false, 'http://shop.test/cart', 2)()
    const secondKey = sent({ method: 'PATCH' })
    tracker.requested(secondKey)
    assert.deepEqual([clicked, firstKey, secondKey].map((request) => tracker.open.has(request)), [false, true, true])
    tracker.sending('press', false, 'http://shop.test/cart')
    assert.equal(tracker.open.size, 0, 'an input no command sent is an action of its own')
  })

  test('a check passes too early only while a request of the last input has had no response', () => {
    const { tracker } = tracked()
    tracker.sending('click', false, 'http://shop.test/cart', 1)
    assert.equal(tracker.unanswered, false, 'nothing was sent')
    tracker.requested(sent({ status: 200 }))
    assert.equal(tracker.unanswered, false, 'its headers came, so a page that waits for no body may show the answer')
    tracker.requested(sent())
    assert.equal(tracker.unanswered, true)
  })

  test('only a response answers: a failed request gives none, a redirect waits for its last hop, and a page that closes ends the wait', async () => {
    const { tracker, at, emit } = tracked()
    tracker.sending('click', false, 'http://shop.test/cart', 1)()
    const [saved, failed] = [sent({ status: 200 }), sent({ method: 'DELETE' })]
    emit('request', saved)
    emit('request', failed)
    const answer = tracker.answered()
    emit('requestfailed', failed)
    assert.equal(await settled(answer), 'waits')
    emit('requestfinished', saved)
    assert.equal(tracker.open.size, 0, 'a finished request leaves at once, with no round trip to the browser')
    assert.deepEqual(await answer, cart)

    tracker.sending('click', false, 'http://shop.test/cart', 2)()
    const [early, lost] = [sent({ status: 200 }), sent()]
    emit('request', early)
    emit('request', lost)
    emit('requestfinished', early)
    const none = tracker.answered()
    emit('requestfailed', lost)
    assert.equal(await settled(none), undefined, 'an answer before the wait began, then a failure, is no answer')

    tracker.sending('click', false, 'http://shop.test/cart', 3)()
    const hop = sent({ status: 302 })
    emit('request', hop)
    const redirected = tracker.answered()
    // Playwright tells of the first hop's end, then of the next hop, which begins long after the window.
    emit('requestfinished', hop)
    at(5000)
    const next = sent({ url: 'http://other.test/carts/7', from: hop, status: 201 })
    emit('request', next)
    assert.equal(await settled(redirected), 'waits')
    assert.deepEqual([...tracker.open.values()], [cart])
    emit('requestfinished', next)
    assert.deepEqual(await redirected, cart)

    for (const [token, end] of [[4, 'close'], [5, 'crash']] as const) {
      tracker.sending('click', false, 'http://shop.test/cart', token)
      emit('request', sent())
      const waiting = tracker.answered()
      emit(end)
      assert.deepEqual([await settled(waiting), tracker.open.size], [undefined, 0], `a page that ends with a ${end} fires no requestfailed`)
    }
    assert.equal(await settled(tracker.answered()), undefined, 'nothing open is no answer, at once')
  })
})

