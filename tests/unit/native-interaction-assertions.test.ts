import type { TestContext } from 'node:test'
import type { NativeKind } from '../../src/driver/contract.ts'
import type { NativePort, TreeLook } from '../../src/native/actionability.ts'
import type { NativeCheckRecord, NativeLook } from '../../src/native/assertions.ts'
import type { FieldRead } from '../../src/native/input.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { FakeApp, FakeElement } from './native-interaction-fake.ts'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { describe, test } from 'node:test'
import { locatorSubject, waitUntilActionable, waitUntilAppReady } from '../../src/native/actionability.ts'
import { answerAlert } from '../../src/native/alerts.ts'
import { observeTree, pollNative, unsupportedCheck } from '../../src/native/assertions.ts'
import { performAction } from '../../src/native/input.ts'
import { dismissKeyboard, readTreeSteadily, waitForKeyboard } from '../../src/native/keyboard.ts'
import { parseNativeTree } from '../../src/native/locators.ts'
import { elementRoutes, ExecutorClient, ExecutorElements, executorRoutes, ExecutorSession } from '../../src/native/webdriver-client.ts'
import { Deadline } from '../../src/protocol/deadline.ts'
import { manualTime } from '../support/manual-time.ts'
import { unixOnly } from '../support/platform-skip.ts'
import { earlyClock, fullBudget } from './early-waits-clock.ts'
import { deskSignIn, openFake, phoneSignIn } from './native-interaction-fake.ts'

// The macOS and iOS driver's own machinery: fake tools written as shell scripts, and POSIX processes and signals,
// which Windows, where a config that names a native app is refused, does not run.
const macDriver = { skip: unixOnly("the macOS driver's own machinery") }

const clickRoute = 'POST /session/:session/element/:element/click'
const elementsRoute = 'POST /session/:session/elements'
const withinRoute = 'POST /session/:session/element/:element/elements'
const attributeRoute = 'GET /session/:session/element/:element/attribute/:name'
const sourceRoute = 'GET /session/:session/source'
const keysRoute = 'POST /session/:session/wda/keys'
const actionsRoute = 'POST /session/:session/actions'
const interrupted = { class: 'interrupted', message: 'The run was interrupted.' } as const

describe('native actionability', { concurrency: 4 }, () => {
  test('on iOS an element is resolved by an exact predicate, its identifier read back, its frame read twice and its hittable checked', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    const resolved = await interaction.resolve({ by: 'testId', value: 'sign-in-button' }, 2000)
    assert.equal(resolved.ok, true, resolved.ok ? '' : resolved.failure.message)
    assert.deepEqual(app.requests.map((request) => request.route), [
      sourceRoute,
      elementsRoute,
      attributeRoute,
      attributeRoute,
      'GET /session/:session/element/:element/rect',
      attributeRoute,
    ])
    assert.deepEqual(JSON.parse(app.on(elementsRoute)[0]?.body ?? '{}'), { using: 'predicate string', value: 'type == "XCUIElementTypeButton" AND name == "sign-in-button" AND label == "Sign in"' })
    assert.deepEqual(app.on(attributeRoute).map((request) => request.path.slice(request.path.lastIndexOf('/') + 1)), ['name', 'label', 'hittable'])
    const [source] = app.on(sourceRoute)
    const [rect] = app.on('GET /session/:session/element/:element/rect')
    assert.ok(source !== undefined && rect !== undefined && rect.at - source.at >= 100, `the frame was read again ${rect === undefined || source === undefined ? 'never' : Math.round(rect.at - source.at)} ms after the tree`)
  })

  test('on macOS the identifier is read back as identifier, and the app must be in front with nothing of another process over the element', macDriver, async (t) => {
    const { app, interaction, windows } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    assert.equal((await interaction.resolve({ by: 'testId', value: 'sign-in-button' }, 2000)).ok, true)
    assert.deepEqual(JSON.parse(app.on(elementsRoute)[0]?.body ?? '{}').value, 'elementType == 4 AND identifier == "main" AND title == "TaskDesk"')
    assert.deepEqual(JSON.parse(app.on(withinRoute)[0]?.body ?? '{}').value, 'elementType == 9 AND identifier == "sign-in-button" AND label == "Sign in"')
    assert.equal(app.on(elementsRoute).length, 1, 'nothing is looked for in the whole app but the window')
    assert.deepEqual(app.on(attributeRoute).map((request) => request.path.slice(request.path.lastIndexOf('/') + 1)), ['identifier', 'identifier', 'hittable'])
    const frame = app.windowFrame
    await windows?.setWindows([[601, 2147483630, 130, 200, 28, 28], [950, 1000, 0, 0, 1728, 1117], [app.pid, 0, frame.x, frame.y, frame.width, frame.height]])
    assert.equal((await interaction.resolve({ by: 'testId', value: 'sign-in-button' }, 2000)).ok, true)
    await windows?.setWindows([[777, 1000, 100, 190, 200, 60], [app.pid, 0, frame.x, frame.y, frame.width, frame.height]])
    const covered = await interaction.resolve({ by: 'testId', value: 'sign-in-button' }, 900)
    assert.equal(!covered.ok && covered.failure.class, 'not_actionable')
    assert.match(!covered.ok ? covered.failure.message : '', /1 window\(s\) of other processes lie over it \(layer 1000\)/)
    await windows?.setWindows([[app.pid, 0, frame.x, frame.y, frame.width, frame.height]])
    app.inFront = false
    const behind = await interaction.resolve({ by: 'testId', value: 'sign-in-button' }, 900)
    assert.match(!behind.ok ? behind.failure.message : '', /the app is not in front/)
  })

  test('several matches fail at once as ambiguous, naming the count, and the executor is never asked', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: () => [{ type: 'Button', label: 'Show', frame: { x: 30, y: 90, width: 50, height: 20 } }, { type: 'Button', label: 'Show', frame: { x: 30, y: 120, width: 50, height: 20 } }] })
    const started = performance.now()
    const result = await interaction.dispatch({ kind: 'click', locator: { by: 'role', role: 'button', name: 'Show' } }, 5000)
    assert.ok(performance.now() - started < 2000, 'it did not wait')
    assert.equal(!result.result.ok && result.result.failure.class, 'ambiguous')
    assert.match(!result.result.ok ? result.result.failure.message : '', /it matches 2 elements, and a locator must match exactly one/)
    assert.equal(app.on(elementsRoute).length, 0)
    assert.equal(result.input, 'not_sent')
  })

  test('no match waits for the deadline and fails as not found; an iOS name equal to its label is named, never taken as an identifier', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: () => [{ type: 'Button', label: 'Create task', frame: { x: 16, y: 505, width: 370, height: 55 } }] })
    const started = performance.now()
    const result = await interaction.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'Create task' } }, 150)
    assert.ok(performance.now() - started >= 140)
    assert.equal(!result.result.ok && result.result.failure.class, 'not_found')
    assert.match(!result.result.ok ? result.result.failure.message : '', /no element matched within 150 ms\. 1 element has "Create task" as both name and label/)
    assert.equal(app.on(clickRoute).length, 0)
  })

  test('an executor count that differs from the tree is refused: nothing is acted on, and the failure names both counts', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    app.behaviours.set(withinRoute, { answer: [{ 'element-6066-11e4-a52e-4f735466cecf': 'a' }, { 'element-6066-11e4-a52e-4f735466cecf': 'b' }] })
    const result = await interaction.dispatch({ kind: 'click', locator: { by: 'testId', value: 'sign-in-button' } }, 120)
    assert.equal(!result.result.ok && result.result.failure.class, 'not_actionable')
    assert.match(!result.result.ok ? result.result.failure.message : '', /the executor found 2 element\(s\) for "elementType == 9 AND identifier == \\"sign-in-button\\" AND label == \\"Sign in\\"" where the tree showed 1/)
    assert.equal(app.on(clickRoute).length, 0)
  })

  test('an identifier that reads back as another fails at once, and nothing is clicked', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    app.once(attributeRoute, (fake) => fake.once(attributeRoute, (again) => again.behaviours.set(attributeRoute, { answer: 'other-button' })))
    const result = await interaction.dispatch({ kind: 'click', locator: { by: 'testId', value: 'sign-in-button' } }, 3000)
    assert.equal(!result.result.ok && result.result.failure.class, 'not_actionable')
    assert.match(!result.result.ok ? result.result.failure.message : '', /reads back as "other-button", not "sign-in-button"/)
    assert.equal(app.on(clickRoute).length, 0)
  })

  test('a disabled, hidden, moving or unhittable element is waited for and fails naming what was not true', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: () => [] })
    const cases: { element: Partial<FakeElement>; timeoutMs: number; reason: RegExp }[] = [
      { element: { enabled: false }, timeoutMs: 120, reason: /it is disabled: the Button "go" is disabled/ },
      { element: { visible: false }, timeoutMs: 120, reason: /it is not visible/ },
      { element: { moving: true }, timeoutMs: 250, reason: /it kept moving: its frame moved from/ },
      { element: { hittable: false }, timeoutMs: 250, reason: /the executor reports it is not hittable/ },
    ]
    for (const { element, timeoutMs, reason } of cases) {
      app.elements = [{ type: 'Button', identifier: 'go', label: 'Go', frame: { x: 16, y: 300, width: 100, height: 44 }, ...element }]
      const result = await interaction.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'go' } }, timeoutMs)
      assert.equal(!result.result.ok && result.result.failure.class, 'not_actionable', JSON.stringify(element))
      assert.match(!result.result.ok ? result.result.failure.message : '', reason)
      assert.equal(app.on(clickRoute).length, 0)
    }
  })

  test('a lost executor during a lookup loses the session, and nothing more is sent', async (t) => {
    const { app, interaction, session } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    await app.close()
    const result = await interaction.observe({ by: 'testId', value: 'sign-in-button' }, 2000)
    assert.equal(!result.ok && result.failure.class, 'session_lost')
    const state = await session.appState(1000)
    assert.equal(!state.ok && state.failure.class, 'session_lost', 'the session refuses every later request')
  })

  test('a tree with no window yet, as just after a launch, is looked at again until the window comes, for an action and for a check', macDriver, async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    app.windowHidden = true
    app.once(sourceRoute, () => app.once(sourceRoute, () => { app.windowHidden = false }))
    const resolved = await interaction.resolve({ by: 'testId', value: 'sign-in-button' }, 3000)
    assert.equal(resolved.ok, true, resolved.ok ? '' : resolved.failure.message)
    app.windowHidden = true
    app.once(sourceRoute, () => app.once(sourceRoute, () => { app.windowHidden = false }))
    const checked = await interaction.expect({ by: 'testId', value: 'service-status' }, { matcher: 'toBeVisible' }, 3000)
    assert.equal(checked.passed, true, checked.failure?.message)
    app.windowHidden = true
    const never = await interaction.dispatch({ kind: 'click', locator: { by: 'testId', value: 'sign-in-button' } }, 120)
    assert.match(!never.result.ok ? never.result.failure.message : '', /within 120 ms: Retest could not read the app's tree: Reading the app's tree: The app has no window in its tree\./)
    const unread = await interaction.expect({ by: 'testId', value: 'service-status' }, { matcher: 'toBeVisible' }, 120)
    assert.match(unread.failure?.message ?? '', /The app has no window in its tree/)
  })

  test('an element whose label changed after the tree was read is not taken on its identifier alone, and nothing is tapped', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: () => [{ type: 'Button', identifier: 'primary-action', label: 'Save', frame: { x: 16, y: 300, width: 200, height: 44 } }] })
    app.once(elementsRoute, (fake) => {
      fake.find('primary-action').label = 'Delete'
    })
    const result = await interaction.dispatch({ kind: 'tap', locator: { by: 'role', role: 'button', name: 'Save' } }, 150)
    assert.equal(!result.result.ok && result.result.failure.class, 'not_found', !result.result.ok ? result.result.failure.message : 'it tapped')
    assert.equal(app.on(clickRoute).length, 0)
    assert.match(app.on(elementsRoute)[0]?.body ?? '', /label == \\"Save\\"/)
  })

  test('an ancestor an element is resolved inside has its identifier read back first, and one that reads back as another is not searched', async (t) => {
    const row = (id: string, y: number): FakeElement => ({ type: 'Other', identifier: id, frame: { x: 0, y, width: 400, height: 44 }, children: [{ type: 'Button', label: 'Show', frame: { x: 300, y, width: 80, height: 44 } }] })
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: () => [row('row-1', 200), row('row-2', 260)] })
    app.once(attributeRoute, (fake) => {
      fake.behaviours.set(attributeRoute, { answer: 'row-1' })
      fake.once(attributeRoute, (again) => again.behaviours.delete(attributeRoute))
    })
    const result = await interaction.dispatch({ kind: 'tap', locator: { by: 'role', role: 'button', name: 'Show', within: [{ by: 'testId', value: 'row-2' }] } }, 2000)
    assert.equal(!result.result.ok && result.result.failure.details?.['check'], 'identifier', !result.result.ok ? result.result.failure.message : 'it tapped')
    assert.match(!result.result.ok ? result.result.failure.message : '', /reads back as "row-1", not "row-2"/)
    assert.equal(app.on(withinRoute).length, 0, 'nothing was looked for inside the wrong row')
    assert.equal(app.on(clickRoute).length, 0)
  })

  test('on macOS only the full-screen Automation Mode overlay and the window server\'s pointer pass over an element; a smaller overlay window or another process at the pointer layer covers it', macDriver, async (t) => {
    const { app, interaction, windows } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    const frame = app.windowFrame
    const own = [app.pid, 0, frame.x, frame.y, frame.width, frame.height] as const
    await windows?.setWindows([[950, 1000, 100, 190, 200, 60], own])
    const overlay = await interaction.dispatch({ kind: 'click', locator: { by: 'testId', value: 'sign-in-button' } }, 900)
    assert.match(!overlay.result.ok ? overlay.result.failure.message : 'it clicked', /1 window\(s\) of other processes lie over it \(layer 1000\)/)
    await windows?.setWindows([[777, 2147483630, 130, 200, 28, 28], own])
    const pointer = await interaction.dispatch({ kind: 'click', locator: { by: 'testId', value: 'sign-in-button' } }, 900)
    assert.match(!pointer.result.ok ? pointer.result.failure.message : 'it clicked', /1 window\(s\) of other processes lie over it \(layer 2147483630\)/)
    assert.equal(app.on(clickRoute).length, 0)
    await windows?.setWindows([[601, 2147483630, 130, 200, 28, 28], [950, 1000, 0, 0, 1728, 1117], own])
    assert.equal((await interaction.dispatch({ kind: 'click', locator: { by: 'testId', value: 'sign-in-button' } }, 2000)).input, 'sent')
  })

  test('an element whose tree carries no enabled is not taken for disabled or enabled: the action waits and names what was not reported', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: () => [{ type: 'Button', identifier: 'go', label: 'Go', omit: ['enabled'], frame: { x: 16, y: 300, width: 100, height: 44 } }] })
    const result = await interaction.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'go' } }, 120)
    assert.match(!result.result.ok ? result.result.failure.message : '', /the executor did not report whether the Button "go" is enabled: its tree carries no enabled/)
    assert.equal(app.on(clickRoute).length, 0)
  })
})

describe('native actionability clock edge cases', () => {
  test('an action with too little time left for the whole frame gap fails as not steady in time, and nothing is sent', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    const clock = earlyClock(t)
    app.once(sourceRoute, () => clock.spend(220))
    try {
      const result = await clock.run(interaction.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 300))
      assert.equal(!result.result.ok && result.result.failure.details?.['check'], 'stable', !result.result.ok ? result.result.failure.message : 'it tapped')
      assert.match(!result.result.ok ? result.result.failure.message : '', /too little time was left to read its frame twice 100 ms apart/)
      assert.equal(app.on('GET /session/:session/element/:element/rect').length, 0, 'no frame was read on a shorter gap')
      assert.equal(app.on(clickRoute).length, 0)
      assert.ok(clock.now() >= 300 && clock.now() < 302, `readiness ended at ${clock.now()} ms`)
    } finally {
      t.mock.restoreAll()
      t.mock.timers.reset()
      syncBuiltinESMExports()
    }
  })
})

describe('native input', { concurrency: 4 }, () => {
  function inputBodies(app: FakeApp): string[] {
    return app.requests.filter((request) => request.route === clickRoute || request.route === keysRoute || request.route === actionsRoute || request.route.endsWith('/scroll')).map((request) => `${request.route.slice(request.route.lastIndexOf('/') + 1)} ${request.body}`)
  }

  function noRepeatingRoute(app: FakeApp): void {
    for (const request of app.requests) assert.doesNotMatch(request.path, /\/(value|clear)$/, request.path)
  }

  test('the interaction layer adds nine exact routes to the client\'s sixteen, none of which types, clears or repeats input', () => {
    assert.equal(new Set(elementRoutes).size, 9)
    assert.equal(new Set([...executorRoutes, ...elementRoutes]).size, 25, 'no route is listed twice')
    for (const route of elementRoutes) assert.doesNotMatch(route, /\/value|\/clear|\/keyboard\/dismiss/, route)
    assert.deepEqual(Object.getOwnPropertyNames(ExecutorElements.prototype).filter((name) => /value|clear/i.test(name)), [])
  })

  test('an iOS tap and a macOS click are one click request; each platform refuses the other\'s verb with nothing sent', macDriver, async (t) => {
    const phone = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    assert.deepEqual(await phone.interaction.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 2000), { result: { ok: true, kind: 'tap' }, input: 'sent' })
    assert.deepEqual(inputBodies(phone.app), ['click {}'])
    const wrong = await phone.interaction.dispatch({ kind: 'click', locator: { by: 'testId', value: 'sign-in-button' } }, 2000)
    assert.equal(!wrong.result.ok && wrong.result.failure.class, 'unsupported')
    const desk = await openFake(t, { platform: 'macos', screen: deskSignIn })
    assert.deepEqual((await desk.interaction.dispatch({ kind: 'click', locator: { by: 'testId', value: 'sign-in-button' } }, 2000)).input, 'sent')
    const tap = await desk.interaction.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 2000)
    assert.equal(!tap.result.ok && tap.result.failure.message, "Not supported: tap\nRetest's macOS app driver cannot tap, since a macOS app has no touch screen.\nUse click().")
    assert.deepEqual(inputBodies(desk.app), ['click {}'])
  })

  test('a macOS fill is one click, Command-A and Delete as one keys request, the text as another, then a read-back, byte for byte', macDriver, async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    app.find('account-field').text = 'old'
    assert.deepEqual(await interaction.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'account-field' }, value: 'Ada' }, 3000), { result: { ok: true, kind: 'fill' }, input: 'sent' })
    assert.deepEqual(inputBodies(app), ['click {}', 'keys {"keys":[{"key":"a","modifierFlags":16},"XCUIKeyboardKeyDelete"]}', 'keys {"keys":[{"key":"a","modifierFlags":2},"d","a"]}'])
    assert.equal(app.find('account-field').text, 'Ada')
    assert.deepEqual(interaction.inputs.map((record) => [record.kind, record.input, record.readBack ?? '']), [['click', 'sent', ''], ['clear', 'sent', ''], ['keys', 'sent', 'matched']])
    noRepeatingRoute(app)
  })

  test('an iOS fill clears with one backspace and forward delete per character it read, then types once, byte for byte', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    app.find('account-field').text = 'ad'
    assert.equal((await interaction.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'account-field' }, value: 'ada' }, 4000)).input, 'sent')
    assert.deepEqual(inputBodies(app), ['click {}', 'keys {"value":["\\b\u007f\\b\u007f"]}', 'keys {"value":["ada"]}'])
    assert.equal(app.find('account-field').text, 'ada')
    noRepeatingRoute(app)
  })

  test('a field that reads as its placeholder is cleared before typing, since one holding the placeholder\'s text reads the same', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    assert.equal((await interaction.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'account-field' }, value: 'ada' }, 4000)).input, 'sent')
    assert.deepEqual(inputBodies(app), ['click {}', `keys {"value":["${'\\b\u007f'.repeat(7)}"]}`, 'keys {"value":["ada"]}'])
    assert.equal(app.find('account-field').text, 'ada')
  })

  test('a field holding exactly its placeholder\'s text is cleared before the fill types, so the text is not typed onto it', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    app.find('account-field').text = 'Account'
    const filled = await interaction.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'account-field' }, value: 'ada' }, 4000)
    assert.deepEqual(filled, { result: { ok: true, kind: 'fill' }, input: 'sent' })
    assert.equal(app.find('account-field').text, 'ada', 'the old text was removed, not typed onto')
    noRepeatingRoute(app)
  })

  test('a fill whose read-back is the field\'s placeholder cannot be verified: it fails with the input sent, and nothing is typed again', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    const filled = await interaction.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'account-field' }, value: 'Account' }, 4000)
    assert.equal(filled.input, 'sent')
    assert.equal(!filled.result.ok && filled.result.failure.details?.['check'], 'read-back')
    assert.match(!filled.result.ok ? filled.result.failure.message : '', /reads back as its placeholder, which an empty field shows too, so Retest could not verify what it holds\. The input was sent/)
    assert.equal(app.on(keysRoute).length, 2, 'one clear and one typing, nothing more')
    assert.equal(interaction.inputs.at(-1)?.readBack, undefined)
  })

  test('a secure field reads back as masking characters, counted and never shown; a macOS secure field is always cleared, and one that shows nothing after typing fails as unverified with the input sent', macDriver, async (t) => {
    const phone = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    assert.equal((await phone.interaction.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'password-field' }, value: 'hunter2-secret', secret: 'password' }, 4000)).input, 'sent')
    assert.equal(phone.interaction.inputs.at(-1)?.readBack, 'length_matched')
    const desk = await openFake(t, { platform: 'macos', screen: deskSignIn })
    assert.equal((await desk.interaction.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'password-field' }, value: 'hunter2-secret', secret: 'password' }, 4000)).input, 'sent')
    assert.deepEqual(inputBodies(desk.app).slice(0, 2), ['click {}', 'keys {"keys":[{"key":"a","modifierFlags":16},"XCUIKeyboardKeyDelete"]}'])
    assert.equal(desk.interaction.inputs.at(-1)?.readBack, 'length_matched', "AppKit masks the text it is editing with U+F79A, one per character")
    const blank = await openFake(t, { platform: 'macos', screen: deskSignIn })
    blank.app.find('password-field').showsNothing = true
    const unverified = await blank.interaction.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'password-field' }, value: 'hunter2-secret', secret: 'password' }, 4000)
    assert.equal(unverified.input, 'sent')
    assert.equal(!unverified.result.ok && unverified.result.failure.class, 'not_actionable')
    assert.match(!unverified.result.ok ? unverified.result.failure.message : 'it passed', /Filled getByTestId\('password-field'\) with \{\{password\}\} once, and the secure field read back no masking characters, so Retest could not verify what it holds\. The input was sent/)
    assert.equal(blank.interaction.inputs.at(-1)?.readBack, undefined, 'nothing is recorded as read back')
    assert.doesNotMatch(JSON.stringify(unverified), /hunter2/)
    const lost = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    lost.app.behaviours.set(keysRoute, { answer: null })
    const failed = await lost.interaction.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'password-field' }, value: 'hunter2-secret', secret: 'password' }, 4000)
    assert.equal(failed.input, 'sent')
    const message = !failed.result.ok ? failed.result.failure.message : ''
    assert.match(message, /Filled getByTestId\('password-field'\) with \{\{password\}\} once, and the secure field shows 0 character\(s\) where 14 were typed/)
    assert.doesNotMatch(JSON.stringify(failed), /hunter2/)
  })

  test('a read-back that differs fails after the one typing, naming what the field shows, and nothing is typed again', macDriver, async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    app.behaviours.set(keysRoute, { answer: null })
    const result = await interaction.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'account-field' }, value: 'ada' }, 3000)
    assert.equal(result.input, 'sent')
    assert.equal(!result.result.ok && result.result.failure.class, 'not_actionable')
    assert.match(!result.result.ok ? result.result.failure.message : '', /reads back as ""\. Retest typed nothing more\./)
    assert.equal(app.on(keysRoute).length, 1)
  })

  test('fill takes a field, and a single-line field refuses a line break, with nothing sent', macDriver, async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    const button = await interaction.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'sign-in-button' }, value: 'x' }, 5000)
    assert.equal(!button.result.ok && button.result.failure.class, 'unsupported')
    const multiline = await interaction.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'account-field' }, value: 'a\nb' }, 5000)
    assert.equal(!multiline.result.ok && multiline.result.failure.class, 'unsupported')
    assert.deepEqual(inputBodies(app), [])
  })

  test('a click with no answer by its deadline is an unknown outcome in the ledger, sent once and never again', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    app.behaviours.set(clickRoute, { hang: true })
    const result = await interaction.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 300)
    assert.equal(result.input, 'unknown')
    assert.equal(!result.result.ok && result.result.failure.class, 'timeout')
    assert.equal(!result.result.ok && result.result.failure.details?.['inputSent'], 'unknown')
    assert.equal(app.on(clickRoute).length, 1)
    const [unknown] = interaction.unknownOutcomes
    assert.equal(unknown?.source === 'input' && unknown.outcome.kind, 'tap')
    const reconciled = await interaction.reconcile(1000)
    assert.deepEqual(reconciled[0]?.source === 'input' && reconciled[0].outcome.reconciled, { ok: true, running: true, pids: [4242] })
    assert.equal(app.on(clickRoute).length, 1, 'reconciliation sends nothing to the app')
  })

  test('a cancel after the click went leaves its outcome unknown, takes nothing back, and sends nothing more', macDriver, async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    app.behaviours.set(clickRoute, { hang: true })
    interaction.onInput((sending) => {
      if (sending.kind === 'click') setTimeout(() => interaction.cancel(interrupted), 50)
    })
    const result = await interaction.dispatch({ kind: 'click', locator: { by: 'testId', value: 'sign-in-button' } }, 5000)
    assert.equal(result.input, 'unknown')
    assert.equal(!result.result.ok && result.result.failure.class, 'interrupted')
    assert.match(!result.result.ok ? result.result.failure.message : '', /The request had gone; it is not taken back/)
    assert.equal(interaction.unknownOutcomes.length, 1)
    const later = await interaction.dispatch({ kind: 'click', locator: { by: 'testId', value: 'sign-in-button' } }, 2000)
    assert.equal(later.input, 'not_sent')
    assert.equal(app.on(clickRoute).length, 1)
  })

  test('a connection dropped after the click went is an unknown outcome, and the session is lost', async (t) => {
    const { app, interaction, session } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    app.behaviours.set(clickRoute, { drop: true })
    const result = await interaction.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 2000)
    assert.equal(result.input, 'unknown')
    assert.equal(!result.result.ok && result.result.failure.class, 'outcome_unknown')
    const state = await session.appState(1000)
    assert.equal(!state.ok && state.failure.class, 'session_lost')
  })

  test('an element resolved before a relaunch is refused afterwards, as the session refuses its reference, with nothing sent', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    const resolved = await interaction.resolve({ by: 'testId', value: 'sign-in-button' }, 2000)
    if (!resolved.ok) throw new Error(resolved.failure.message)
    assert.equal((await interaction.terminate(2000)).result.ok, true)
    assert.equal((await interaction.launch(2000)).result.ok, true)
    assert.equal(interaction.checkReference(resolved.element.reference)?.details?.['stale'], true)
    const pressed = await interaction.pressResolved(resolved.element, 2000)
    assert.equal(pressed.input, 'not_sent')
    assert.match(!pressed.result.ok ? pressed.result.failure.message : '', /is from launch 1; the app is on launch 2/)
    assert.equal(app.on(clickRoute).length, 0)
  })

  test('press sends named keys and chords through the keys route; iOS takes text only, so a chord or a key with no text is refused', macDriver, async (t) => {
    const desk = await openFake(t, { platform: 'macos', screen: deskSignIn })
    for (const key of ['Meta+A', 'Enter', 'Shift+Tab', 'ControlOrMeta+Z', 'a']) assert.equal((await desk.interaction.dispatch({ kind: 'press', key }, 2000)).input, 'sent', key)
    assert.deepEqual(inputBodies(desk.app), [
      'keys {"keys":[{"key":"a","modifierFlags":16}]}',
      'keys {"keys":["XCUIKeyboardKeyReturn"]}',
      'keys {"keys":[{"key":"XCUIKeyboardKeyTab","modifierFlags":2}]}',
      'keys {"keys":[{"key":"z","modifierFlags":16}]}',
      'keys {"keys":["a"]}',
    ])
    const phone = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    assert.equal((await phone.interaction.dispatch({ kind: 'press', key: 'Enter' }, 2000)).input, 'sent')
    for (const key of ['Control+A', 'ArrowUp', 'Escape']) {
      const refused = await phone.interaction.dispatch({ kind: 'press', key }, 2000)
      assert.equal(!refused.result.ok && refused.result.failure.class, 'unsupported', key)
    }
    assert.deepEqual(inputBodies(phone.app), ['keys {"value":["\\n"]}'])
  })

  test('press on an element focuses a field by clicking it once, and refuses a button that lacks the focus rather than press it', macDriver, async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    const button = await interaction.dispatch({ kind: 'press', locator: { by: 'testId', value: 'sign-in-button' }, key: 'Enter' }, 2000)
    assert.equal(!button.result.ok && button.result.failure.class, 'unsupported')
    assert.deepEqual(inputBodies(app), [])
    assert.equal((await interaction.dispatch({ kind: 'press', locator: { by: 'testId', value: 'account-field' }, key: 'Enter' }, 2000)).input, 'sent')
    assert.deepEqual(inputBodies(app), ['click {}', 'keys {"keys":["XCUIKeyboardKeyReturn"]}'])
  })

  test('an iOS scroll is one touch drag through exactly the points asked, inside the element; a macOS scroll is one runner scroll', macDriver, async (t) => {
    const phone = await openFake(t, { platform: 'ios-simulator', screen: () => [{ type: 'CollectionView', identifier: 'form', frame: { x: 0, y: 100, width: 400, height: 600 } }] })
    assert.equal((await phone.interaction.dispatch({ kind: 'scroll', locator: { by: 'testId', value: 'form' }, x: 0, y: 200 }, 3000)).input, 'sent')
    assert.deepEqual(JSON.parse(phone.app.on(actionsRoute)[0]?.body ?? '{}'), { actions: [{ type: 'pointer', id: 'finger', parameters: { pointerType: 'touch' }, actions: [
      { type: 'pointerMove', duration: 0, x: 200, y: 400 },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerMove', duration: 600, x: 200, y: 200 },
      { type: 'pause', duration: 200 },
      { type: 'pointerUp', button: 0 },
    ] }] })
    const far = await phone.interaction.dispatch({ kind: 'scroll', locator: { by: 'testId', value: 'form' }, x: 0, y: 400 }, 3000)
    assert.equal(!far.result.ok && far.result.failure.class, 'usage')
    assert.equal(phone.app.on(actionsRoute).length, 1)
    const desk = await openFake(t, { platform: 'macos', screen: () => [{ type: 'Outline', identifier: 'task-list', frame: { x: 40, y: 260, width: 600, height: 240 } }] })
    assert.equal((await desk.interaction.dispatch({ kind: 'scroll', locator: { by: 'testId', value: 'task-list' }, x: 0, y: 120 }, 3000)).input, 'sent')
    assert.deepEqual(inputBodies(desk.app), ['scroll {"deltaX":0,"deltaY":-120}'])
  })

  test('a swipe is one touch drag on iOS and refused on macOS; a tap with no element is refused rather than sent to a point', async (t) => {
    const phone = await openFake(t, { platform: 'ios-simulator', screen: () => [{ type: 'CollectionView', identifier: 'form', frame: { x: 0, y: 100, width: 402, height: 600 } }] })
    assert.equal((await phone.interaction.gesture({ kind: 'swipe', direction: 'up', locator: { by: 'testId', value: 'form' } }, 3000)).input, 'sent')
    const swiped = JSON.parse(phone.app.on(actionsRoute)[0]?.body ?? '{}')
    assert.deepEqual(swiped.actions[0].actions.map((step: { x?: number; y?: number }) => [step.x, step.y]), [[201, 400], [undefined, undefined], [201, 200], [undefined, undefined]])
    const blind = await phone.interaction.gesture({ kind: 'tap' }, 1000)
    assert.equal(!blind.result.ok && blind.result.failure.class, 'unsupported')
    const desk = await openFake(t, { platform: 'macos', screen: deskSignIn })
    const swipe = await desk.interaction.gesture({ kind: 'swipe', direction: 'up' }, 1000)
    assert.equal(!swipe.result.ok && swipe.result.failure.class, 'unsupported')
    assert.equal(phone.app.on(actionsRoute).length, 1)
  })

  test('an observe answers with the look, its id and the session that served it, and sends no input', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    const looked = await interaction.dispatch({ kind: 'observe', locator: { by: 'testId', value: 'service-status' } }, 2000)
    assert.equal(looked.input, 'not_sent')
    assert.equal(looked.result.ok && looked.result.kind === 'observe' && looked.result.observation.text, 'Connected to http://127.0.0.1:4310')
    assert.equal(looked.result.ok && looked.result.kind === 'observe' && looked.result.sessionId, 'attempt:desk')
    assert.deepEqual(inputBodies(app), [])
  })

  test('press refuses a field whose click redirects keyboard focus and sends no global key', macDriver, async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    app.find('account-field').onClick = (current) => { current.focused = current.find('password-field') }
    const pressed = await interaction.dispatch({ kind: 'press', locator: { by: 'testId', value: 'account-field' }, key: 'a' }, 2000)
    assert.equal(!pressed.result.ok && pressed.result.failure.class, 'not_actionable')
    assert.equal(pressed.input, 'sent', 'the one focusing click went, but no key')
    assert.deepEqual(inputBodies(app), ['click {}'])
    assert.equal(app.find('password-field').text, '')
  })

  test('press sends no iOS key when the executor cannot confirm the requested field focus', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    const field = app.find('account-field')
    field.reportedFocus = false
    const pressed = await interaction.dispatch({ kind: 'press', locator: { by: 'testId', value: 'account-field' }, key: 'a' }, 2000)
    assert.equal(!pressed.result.ok && pressed.result.failure.class, 'not_actionable')
    assert.equal(app.focused, field, 'the executor can type here but does not expose that fact')
    assert.deepEqual(inputBodies(app), ['click {}'])
    assert.equal(field.text, '')
  })

  test('on macOS a key with no element goes only while the app is in front, after the same checks an element\'s input passes', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    app.inFront = false
    const pressed = await interaction.dispatch({ kind: 'press', key: 'Meta+W' }, 400)
    assert.equal(pressed.input, 'not_sent')
    assert.match(!pressed.result.ok ? pressed.result.failure.message : 'it pressed', /Could not press Meta\+W in the app within 400 ms: the app is not in front with nothing over it: the app is not in front/)
    assert.deepEqual(inputBodies(app), [])
    app.inFront = true
    app.alert = { type: 'Sheet', frame: { x: 40, y: 100, width: 300, height: 160 }, children: [{ type: 'Button', label: 'Cancel', frame: { x: 60, y: 200, width: 100, height: 40 } }] }
    const blocked = await interaction.dispatch({ kind: 'press', key: 'Enter' }, 200)
    assert.match(!blocked.result.ok ? blocked.result.failure.message : 'it pressed', /an alert blocks it: the Sheet with buttons "Cancel" is open/)
    assert.deepEqual(inputBodies(app), [])
  })

  test('on macOS a fill sends no key once the app has left the front after its focusing click', macDriver, async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    app.once(clickRoute, (fake) => {
      fake.inFront = false
    })
    const filled = await interaction.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'account-field' }, value: 'ada' }, 3000)
    assert.equal(filled.input, 'sent', 'the focusing click went')
    assert.match(!filled.result.ok ? filled.result.failure.message : 'it typed', /Typing "ada" into getByTestId\('account-field'\): the app is not in front, so Retest sent no key/)
    assert.deepEqual(inputBodies(app), ['click {}'])
  })

  test('a scroll or swipe over the app with no element waits while an alert is open, and nothing is sent', async (t) => {
    const phone = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    phone.app.alert = { type: 'Alert', frame: { x: 40, y: 300, width: 300, height: 160 }, children: [{ type: 'Button', label: 'OK', frame: { x: 60, y: 400, width: 100, height: 40 } }] }
    const swiped = await phone.interaction.gesture({ kind: 'swipe', direction: 'up' }, 200)
    assert.match(!swiped.result.ok ? swiped.result.failure.message : 'it swiped', /Could not swipe the app within 200 ms: an alert blocks it: the Alert with buttons "OK" is open/)
    assert.equal(phone.app.on(actionsRoute).length, 0)
    phone.app.alert = undefined
    assert.equal((await phone.interaction.gesture({ kind: 'swipe', direction: 'up' }, 3000)).input, 'sent')
    assert.deepEqual(JSON.parse(phone.app.on(actionsRoute)[0]?.body ?? '{}').actions[0].actions.map((step: { x?: number; y?: number }) => [step.x, step.y]), [[201, 437], [undefined, undefined], [201, 146], [undefined, undefined]])
  })

  test('a cancel made on the wrapped session directly stops the interaction session too: nothing is pressed after it', async (t) => {
    const { app, interaction, session } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    app.once(attributeRoute, (fake) => fake.once(attributeRoute, (again) => again.once(attributeRoute, () => session.cancel(interrupted))))
    const tapped = await interaction.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 2000)
    assert.equal(tapped.input, 'not_sent', !tapped.result.ok ? tapped.result.failure.message : 'it tapped')
    assert.equal(!tapped.result.ok && tapped.result.failure.class, 'interrupted')
    assert.equal(app.on(clickRoute).length, 0)
    const later = await interaction.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 1000)
    assert.equal(!later.result.ok && later.result.failure.class, 'interrupted')
    assert.equal(app.on(clickRoute).length, 0)
  })

  test('an element resolved before a cancel made on the wrapped session is not pressed', macDriver, async (t) => {
    const { app, interaction, session } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    const resolved = await interaction.resolve({ by: 'testId', value: 'sign-in-button' }, 2000)
    if (!resolved.ok) throw new Error(resolved.failure.message)
    session.cancel(interrupted)
    const pressed = await interaction.pressResolved(resolved.element, 2000)
    assert.equal(pressed.input, 'not_sent')
    assert.equal(!pressed.result.ok && pressed.result.failure.class, 'interrupted')
    assert.equal(app.on(clickRoute).length, 0)
  })

  test('a resolved element is checked again before it is pressed: one disabled since it was resolved is not pressed', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    const resolved = await interaction.resolve({ by: 'testId', value: 'sign-in-button' }, 2000)
    if (!resolved.ok) throw new Error(resolved.failure.message)
    app.find('sign-in-button').enabled = false
    const pressed = await interaction.pressResolved(resolved.element, 150)
    assert.equal(pressed.input, 'not_sent')
    assert.match(!pressed.result.ok ? pressed.result.failure.message : 'it pressed', /Could not tap getByTestId\('sign-in-button'\) within 150 ms: it is disabled/)
    assert.equal(app.on(clickRoute).length, 0)
    app.find('sign-in-button').enabled = true
    assert.deepEqual(await interaction.pressResolved(resolved.element, 2000), { result: { ok: true }, input: 'sent' })
    assert.equal(app.on(clickRoute).length, 1)
  })

  test('once a lookup learns the executor no longer knows the session, the session\'s own input routes send nothing either', async (t) => {
    const { app, client, executor } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn, disposal: /The executor no longer knows session/ })
    const elements = new ExecutorElements(client, executor)
    app.behaviours.set(elementsRoute, { error: 'invalid session id' })
    const found = await elements.findElements('type == "XCUIElementTypeButton"', undefined, { timeoutMs: 1000 })
    assert.equal(found.status === 'refused' && found.error, 'invalid session id')
    const clicked = await executor.click('el-1', { timeoutMs: 1000 })
    assert.deepEqual(clicked.status === 'not_sent' && clicked.reason, 'session_ended')
    const typed = await executor.typeText('a', { timeoutMs: 1000 })
    assert.deepEqual(typed.status === 'not_sent' && typed.reason, 'session_ended')
    assert.equal(app.on(clickRoute).length + app.on(keysRoute).length, 0)
  })

  for (const platform of ['macos', 'ios-simulator'] as const) {
    for (const type of ['secure', 'plain', 'unreadable'] as const) {
      test(`${platform} reads ${type} secret field type from the owned target before secret keys`, macDriver, async t => {
        const value = randomBytes(18).toString('hex')
        const { app, interaction } = await openFake(t, { platform, screen: platform === 'macos' ? deskSignIn : phoneSignIn, redact: text => text.replaceAll(value, '{{password}}') })
        const field = app.find('password-field')
        if (type === 'plain') field.type = 'TextField'
        if (type === 'unreadable') field.omit = [platform === 'macos' ? 'elementType' : 'type']
        const facts: object[] = []
        interaction.prepareSecretEntry({
          begin: read => {
            assert.equal(app.requests.some(request => request.route === keysRoute && request.body.includes(value)), false, 'the exact field type is read before the secret is typed')
            assert.equal(read, type)
            facts.push({ type: read })
          },
          end: (input, verified) => facts.push({ input, verified }),
        })
        const filled = await interaction.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'password-field' }, value, secret: 'password' }, 4000)
        assert.equal(filled.result.ok, true)
        assert.deepEqual(facts, [{ type }, { input: 'sent', verified: true }])
        assert.equal(interaction.inputs.at(-1)?.readBack, type === 'plain' ? 'matched' : 'length_matched')
        assert.equal(JSON.stringify(interaction.inputs).includes(value), false)
        noRepeatingRoute(app)
      })
    }

    test(`${platform} a secure field changed to plain after typing fails its masked read-back`, macDriver, async t => {
      const value = randomBytes(18).toString('hex')
      const { app, interaction } = await openFake(t, { platform, screen: platform === 'macos' ? deskSignIn : phoneSignIn, redact: text => text.replaceAll(value, '{{password}}') })
      const changeAfterTyping = (): void => {
        if (app.find('password-field').text) app.find('password-field').type = 'TextField'
        else app.once(sourceRoute, changeAfterTyping)
      }
      app.once(sourceRoute, changeAfterTyping)
      const facts: object[] = []
      interaction.prepareSecretEntry({ begin: type => facts.push({ type }), end: (input, verified) => facts.push({ input, verified }) })
      const fill = await interaction.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'password-field' }, value, secret: 'password' }, 4000)
      assert.equal(fill.result.ok, false)
      assert.equal(fill.input, 'sent')
      assert.deepEqual(facts, [{ type: 'secure' }, { input: 'sent', verified: false }])
      assert.equal(JSON.stringify(fill).includes(value), false)
      noRepeatingRoute(app)
    })

    test(`${platform} a focus change to plain uses the latest type before secret keys`, macDriver, async t => {
      const value = randomBytes(18).toString('hex')
      const { app, interaction } = await openFake(t, { platform, screen: platform === 'macos' ? deskSignIn : phoneSignIn, redact: text => text.replaceAll(value, '{{password}}') })
      const field = app.find('password-field')
      field.onClick = () => { field.type = 'TextField' }
      const facts: object[] = []
      interaction.prepareSecretEntry({ begin: type => facts.push({ type }), end: (input, verified) => facts.push({ input, verified }) })
      const fill = await interaction.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'password-field' }, value, secret: 'password' }, 4000)
      assert.equal(fill.result.ok, false, 'an originally secure fill still requires its masked read-back')
      assert.deepEqual(facts, [{ type: 'plain' }, { input: 'sent', verified: false }])
      assert.equal(JSON.stringify(fill).includes(value), false)
      noRepeatingRoute(app)
    })

    test(`${platform} a field made secure by focus still requires a masked read-back`, macDriver, async t => {
      const value = randomBytes(18).toString('hex')
      const { app, interaction } = await openFake(t, { platform, screen: platform === 'macos' ? deskSignIn : phoneSignIn, redact: text => text.replaceAll(value, '{{password}}') })
      const field = app.find('password-field')
      field.type = 'TextField'
      field.onClick = () => { field.type = 'SecureTextField' }
      const changeAfterTyping = (): void => {
        if (field.text) field.type = 'TextField'
        else app.once(sourceRoute, changeAfterTyping)
      }
      app.once(sourceRoute, changeAfterTyping)
      const facts: object[] = []
      interaction.prepareSecretEntry({ begin: type => facts.push({ type }), end: (input, verified) => facts.push({ input, verified }) })
      const fill = await interaction.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'password-field' }, value, secret: 'password' }, 4000)
      assert.equal(fill.result.ok, false, 'the secure branch requires masked read-back even when the earlier field was plain')
      assert.deepEqual(facts, [{ type: 'secure' }, { input: 'sent', verified: false }])
      assert.equal(JSON.stringify(fill).includes(value), false)
      noRepeatingRoute(app)
    })

    test(`${platform} field disappearance after an unverified fill keeps capture withheld`, macDriver, async t => {
      const secretValue = randomBytes(18).toString('hex')
      const { app, interaction } = await openFake(t, { platform, screen: platform === 'macos' ? deskSignIn : phoneSignIn, redact: text => text.replaceAll(secretValue, '{{password}}') })
      const field = app.find('password-field')
      field.showsNothing = true
      if (platform === 'ios-simulator') app.behaviours.set(keysRoute, { answer: null })
      const cleared: string[] = []
      interaction.withholdSecretEntry(change => cleared.push(change))
      const fill = await interaction.dispatch({ kind: 'fill', locator: { by: 'testId', value: 'password-field' }, value: secretValue, secret: 'password' }, 3000)
      assert.equal(fill.result.ok, false)
      assert.equal(fill.input, 'sent')
      app.elements = app.elements.filter(element => element !== field)
      app.focused = undefined
      app.keyboardShown = false
      const next = await interaction.dispatch({ kind: platform === 'macos' ? 'click' : 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 2000)
      assert.equal(next.result.ok, true)
      assert.deepEqual(cleared, [])
    })

    test(`${platform} field disappearance without a verified identifier keeps capture withheld`, macDriver, async t => {
      const secretValue = randomBytes(18).toString('hex')
      const { app, interaction } = await openFake(t, { platform, screen: platform === 'macos' ? deskSignIn : phoneSignIn, redact: text => text.replaceAll(secretValue, '{{password}}') })
      const field = app.find('password-field')
      field.identifier = ''
      field.label = 'Password'
      const cleared: string[] = []
      interaction.withholdSecretEntry(change => cleared.push(change))
      const fill = await interaction.dispatch({ kind: 'fill', locator: { by: 'label', text: 'Password' }, value: secretValue, secret: 'password' }, 3000)
      assert.equal(fill.result.ok, true)
      app.elements = app.elements.filter(element => element !== field)
      app.focused = undefined
      app.keyboardShown = false
      await interaction.dispatch({ kind: platform === 'macos' ? 'click' : 'tap', locator: { by: 'testId', value: 'sign-in-button' } }, 2000)
      assert.deepEqual(cleared, [])
    })
  }
})

describe('native assertions', { concurrency: 4 }, () => {
  const state: LocatorRecipe = { by: 'testId', value: 'created-task-state' }

  function phone(): Parameters<typeof openFake>[1] {
    return {
      platform: 'ios-simulator',
      screen: () => [
        { type: 'StaticText', identifier: 'created-task-state', label: 'Open', frame: { x: 300, y: 600, width: 50, height: 20 } },
        { type: 'StaticText', identifier: 'hidden-note', label: 'Later', visible: false, frame: { x: 0, y: 0, width: 50, height: 20 } },
        { type: 'TextField', identifier: 'new-task-title-field', label: '', placeholder: 'Title', text: '', frame: { x: 32, y: 466, width: 338, height: 25 } },
        { type: 'Button', identifier: 'create-task-button', label: 'Create task', enabled: false, frame: { x: 16, y: 505, width: 370, height: 55 } },
        { type: 'Cell', identifier: 'row-1', label: 'One', traits: 'Selected', frame: { x: 0, y: 700, width: 400, height: 40 } },
        { type: 'Cell', identifier: 'row-2', label: 'Two', frame: { x: 0, y: 740, width: 400, height: 40 } },
        { type: 'Switch', identifier: 'done-switch', label: 'Done', value: '1', frame: { x: 300, y: 800, width: 50, height: 30 } },
      ],
    }
  }

  test('native assertions judge text, visibility, state, count, missing and unsupported checks', async (t) => {
    const { interaction } = await openFake(t, phone())
    async function verdict(record: NativeCheckRecord, locator: LocatorRecipe = state, timeoutMs = 40): Promise<{ readonly passed: boolean; readonly failureClass?: string; readonly message?: string; readonly attempts: number }> {
      const result = await interaction.expect(locator, record, timeoutMs)
      return { passed: result.passed, ...(result.failure === undefined ? {} : { failureClass: result.failure.class, message: result.failure.message }), attempts: result.attempts }
    }

    await t.test('text, contained text and patterns pass and fail as on the web, and a wrong text names the element and how long Retest looked', async () => {
      assert.equal((await verdict({ matcher: 'toHaveText', text: ' Open ' })).passed, true)
      assert.equal((await verdict({ matcher: 'toHaveText', pattern: { pattern: '^op', flags: 'i' } })).passed, true)
      assert.equal((await verdict({ matcher: 'toContainText', text: 'pe' })).passed, true)
      const wrong = await verdict({ matcher: 'toHaveText', text: 'Done' }, state, 150)
      assert.equal(wrong.failureClass, 'check_failed')
      assert.match(wrong.message ?? '', /^getByTestId\('created-task-state'\) has text "Open", expected "Done"\. Compared whole text, zero-width spaces and soft hyphens dropped, ends trimmed, each run of spaces or line breaks read as one space\. Looked \d+ times in 150 ms\.$/)
      assert.ok(wrong.attempts > 1, 'it looked again until the deadline')
      assert.equal((await verdict({ matcher: 'toHaveText', text: 'Done', not: true })).passed, true)
      assert.equal((await verdict({ matcher: 'toHaveText', text: 'Open', not: true })).failureClass, 'check_failed')
    })

    await t.test('visible and hidden follow the web\'s rules: no element is not visible and is hidden, and .not of each', async () => {
      assert.equal((await verdict({ matcher: 'toBeVisible' })).passed, true)
      assert.equal((await verdict({ matcher: 'toBeVisible' }, { by: 'testId', value: 'hidden-note' })).failureClass, 'check_failed')
      assert.equal((await verdict({ matcher: 'toBeHidden' }, { by: 'testId', value: 'hidden-note' })).passed, true)
      assert.equal((await verdict({ matcher: 'toBeHidden' }, { by: 'testId', value: 'nothing' })).passed, true)
      assert.equal((await verdict({ matcher: 'toBeVisible', not: true }, { by: 'testId', value: 'nothing' })).passed, true)
      assert.equal((await verdict({ matcher: 'toBeHidden', not: true }, { by: 'testId', value: 'nothing' })).failureClass, 'not_found')
    })

    await t.test('enabled, disabled, value and count are judged from the tree; an iOS value equal to its placeholder passes no value check either way', async () => {
      const button: LocatorRecipe = { by: 'testId', value: 'create-task-button' }
      assert.equal((await verdict({ matcher: 'toBeDisabled' }, button)).passed, true)
      assert.equal((await verdict({ matcher: 'toBeEnabled' }, button)).failureClass, 'check_failed')
      assert.equal((await verdict({ matcher: 'toBeEnabled', not: true }, button)).passed, true)
      const field: LocatorRecipe = { by: 'testId', value: 'new-task-title-field' }
      const empty = await verdict({ matcher: 'toHaveValue', value: '' }, field)
      assert.equal(empty.failureClass, 'check_failed')
      assert.match(empty.message ?? '', /whose value reads as its placeholder "Title": iOS's executor writes the placeholder as the value of an empty field, so Retest cannot tell an empty field from one holding that text, and toHaveValue passes in neither direction/)
      assert.equal((await verdict({ matcher: 'toHaveValue', value: 'Title' }, field)).failureClass, 'check_failed')
      assert.equal((await verdict({ matcher: 'toHaveValue', value: '', not: true }, field)).failureClass, 'check_failed')
      assert.equal((await verdict({ matcher: 'toHaveValue', value: 'Title', not: true }, field)).failureClass, 'check_failed')
      assert.equal((await verdict({ matcher: 'toHaveCount', count: 2 }, { by: 'role', role: 'cell' })).passed, true)
      assert.equal((await verdict({ matcher: 'toHaveCount', count: 2, not: true }, { by: 'role', role: 'cell' })).failureClass, 'check_failed')
    })

    await t.test('selected and checked are read where the platform has them, with .not; a single check on several matches is ambiguous', async () => {
      assert.equal((await verdict({ matcher: 'toBeSelected' }, { by: 'testId', value: 'row-1' })).passed, true)
      assert.equal((await verdict({ matcher: 'toBeSelected', not: true }, { by: 'testId', value: 'row-2' })).passed, true)
      assert.equal((await verdict({ matcher: 'toBeSelected' }, { by: 'testId', value: 'row-2' })).failureClass, 'check_failed')
      assert.equal((await verdict({ matcher: 'toBeSelected', not: true }, { by: 'testId', value: 'nothing' })).failureClass, 'not_found', 'a negation does not pass on no element')
      assert.equal((await verdict({ matcher: 'toBeChecked' }, { by: 'testId', value: 'done-switch' })).passed, true)
      assert.equal((await verdict({ matcher: 'toBeSelected' }, { by: 'role', role: 'cell' })).failureClass, 'ambiguous')
    })

    await t.test('a check the platform cannot judge on the element that matched is refused at once as unsupported, negated or not, never passed', async () => {
      const cases: { record: NativeCheckRecord; locator: LocatorRecipe; reason: RegExp }[] = [
        { record: { matcher: 'toBeSelected' }, locator: state, reason: /is the StaticText "created-task-state", which has no selected state on iOS that Retest reads/ },
        { record: { matcher: 'toBeSelected', not: true }, locator: state, reason: /no selected state on iOS/ },
        { record: { matcher: 'toHaveValue', value: 'Open' }, locator: state, reason: /which has no value on iOS/ },
        { record: { matcher: 'toHaveText', text: '' }, locator: { by: 'testId', value: 'new-task-title-field' }, reason: /a field's text is what was typed, which toHaveText does not read\. Use toHaveValue\./ },
        { record: { matcher: 'toBeChecked', not: true }, locator: { by: 'testId', value: 'create-task-button' }, reason: /which has no checked state on iOS/ },
      ]
      for (const { record, locator, reason } of cases) {
        const started = performance.now()
        const result = await verdict(record, locator, 2000)
        assert.equal(result.failureClass, 'unsupported', JSON.stringify(record))
        assert.match(result.message ?? '', reason)
        assert.equal(result.attempts, 1, 'it did not wait')
        assert.ok(performance.now() - started < 1500)
      }
    })

    await t.test('a look at nothing fails as not found, naming the step that kept nothing', async () => {
      const result = await verdict({ matcher: 'toHaveText', text: 'Open' }, { by: 'testId', value: 'created-task-state', within: [{ by: 'testId', value: 'created-section' }] }, 150)
      assert.equal(result.failureClass, 'not_found')
      assert.match(result.message ?? '', /matched no element\. getByTestId\('created-section'\) matched no element\. Looked \d+ times in 150 ms\./)
    })
  })

  test('a check looks again until the app shows what it expects, and never acts', async (t) => {
    const { app, interaction } = await openFake(t, phone())
    app.once(sourceRoute, () => app.once(sourceRoute, () => {
      app.find('created-task-state').label = 'Done'
    }))
    const result = await interaction.expect(state, { matcher: 'toHaveText', text: 'Done' }, 3000)
    assert.equal(result.passed, true)
    assert.ok(result.attempts >= 2, `looked ${result.attempts} times`)
    assert.equal(result.actual?.text, 'Done')
    assert.equal(app.requests.some((request) => request.route.endsWith('/click') || request.route.endsWith('/keys')), false)
    assert.equal(result.look?.reference.sessionId, 'attempt:phone')
  })

  function treeOf(xml: string, platform: NativeKind): NativeLook['tree'] {
    const parsed = parseNativeTree(xml, platform)
    if (!parsed.ok) throw new Error(parsed.problem)
    return parsed.tree
  }

  const openTree = treeOf('<XCUIElementTypeApplication type="XCUIElementTypeApplication" name="TaskPhone" label="TaskPhone" enabled="true" visible="true" x="0" y="0" width="402" height="874"><XCUIElementTypeStaticText type="XCUIElementTypeStaticText" value="Open" name="created-task-state" label="Open" enabled="true" visible="true" x="300" y="600" width="50" height="20" traits=""/></XCUIElementTypeApplication>', 'ios-simulator')

  function lookAt(tree: NativeLook['tree']): NativeLook {
    const observed = observeTree(tree, state)
    if (!observed.ok) throw new Error(observed.failure.message)
    return { observation: observed.observation, matches: observed.matches, reference: { sessionId: 'attempt:phone', instance: 'i', generation: 1, observationId: 'o1' }, tree }
  }

  for (const earlyMs of [0, 0.6, 0.9]) {
    test(`a native check reads at or after its fractional-clock deadline when waits fire ${earlyMs} ms early`, async () => {
      const clock = manualTime()
      let spent = 0
      const looks: number[] = []
      const time = { now: () => clock.now() + spent, sleep: (ms: number, signal?: AbortSignal) => clock.sleep(Math.max(0, ms - earlyMs), signal) }
      const result = await clock.runUntil(pollNative({
        recipe: state, record: { matcher: 'toHaveText', text: 'Done' }, timeoutMs: 120,
        platform: 'ios-simulator', signal: new AbortController().signal, time,
        look: async () => {
          looks.push(time.now())
          spent += earlyMs === 0.9 ? 0.2 : 0.1
          return { ok: true, look: lookAt(openTree) }
        },
      }))
      assert.equal(result.failure?.class, 'check_failed')
      assert.ok((looks.at(-1) ?? 0) >= 120, `last read at ${looks.at(-1)}: ${looks.join(', ')}`)
      assert.ok(time.now() < 122, `the wait ended at ${time.now()}`)
    })
  }

  test('a look that runs out of time before the check\'s deadline preserves the last observation and waits through the deadline', async () => {
    for (const earlyMs of [2, 8, 30]) {
      const clock = manualTime()
      let looks = 0
      const startedAt = clock.now()
      const outcome: Awaited<ReturnType<typeof pollNative>> = await clock.runUntil(pollNative({
        recipe: state,
        record: { matcher: 'toHaveText', text: 'Done' },
        timeoutMs: 600,
        platform: 'ios-simulator',
        signal: new AbortController().signal,
        time: clock,
        look: async (timeoutMs) => {
          looks += 1
          if (looks === 1) return { ok: true, look: lookAt(openTree) }
          await clock.sleep(Math.max(1, timeoutMs - earlyMs))
          const failure: Failure = { class: 'timeout', message: 'Reading the app\'s tree: no answer in time.' }
          return { ok: false, failure }
        },
      }))
      assert.equal(outcome.failure?.class, 'check_failed', `${earlyMs} ms early: ${outcome.failure?.message ?? 'it passed'}`)
      assert.match(outcome.failure?.message ?? '', /has text "Open", expected "Done"/)
      assert.equal(outcome.actual?.text, 'Open')
      assert.ok(clock.now() - startedAt >= 600, 'an early read timeout cannot end the check early')
    }
    const noneClock = manualTime()
    const none = await noneClock.runUntil(pollNative({ recipe: state, record: { matcher: 'toHaveText', text: 'Done' }, timeoutMs: 200, platform: 'ios-simulator', signal: new AbortController().signal, time: noneClock, look: async (timeoutMs) => {
      await noneClock.sleep(timeoutMs)
      return { ok: false, failure: { class: 'timeout', message: 'Reading the app\'s tree: no answer in time.' } }
    } }))
    assert.equal(none.failure?.class, 'timeout')
    assert.equal(none.actual, null)
  })

  test('a native read timeout preserves the last look and reads once more at the exact deadline', async () => {
    const clock = manualTime()
    let spent = 0
    const looks: number[] = []
    const time = { now: () => clock.now() + spent, sleep: clock.sleep }
    const result = await clock.runUntil(pollNative({
      recipe: state, record: { matcher: 'toHaveText', text: 'Done' }, timeoutMs: 120,
      platform: 'ios-simulator', signal: new AbortController().signal, time,
      look: async () => {
        looks.push(time.now())
        if (looks.length === 1) {
          spent += 0.1
          return { ok: true, look: lookAt(openTree) }
        }
        if (looks.length === 2) spent += 69.5
        return { ok: false, failure: { class: 'timeout', message: 'Tree read timed out.' } }
      },
    }))
    assert.equal(result.failure?.class, 'check_failed')
    assert.equal(result.actual?.text, 'Open')
    assert.ok((looks.at(-1) ?? 0) >= 120, `last read at ${looks.at(-1)}: ${looks.join(', ')}`)
  })

  test('a state the executor did not report passes no check in either direction and fails naming what was not reported', async (t) => {
    const iosFake = await openFake(t, { platform: 'ios-simulator', screen: () => [] })
    const macFake = await openFake(t, { platform: 'macos', screen: () => [] })
    const subject: LocatorRecipe = { by: 'testId', value: 'subject' }
    const cases: { platform: 'ios-simulator' | 'macos'; element: Partial<FakeElement>; records: NativeCheckRecord[]; attribute: string }[] = [
      { platform: 'ios-simulator', element: { omit: ['enabled'] }, records: [{ matcher: 'toBeDisabled' }, { matcher: 'toBeEnabled' }, { matcher: 'toBeEnabled', not: true }], attribute: 'enabled' },
      { platform: 'macos', element: { type: 'Cell', omit: ['selected'] }, records: [{ matcher: 'toBeSelected', not: true }, { matcher: 'toBeSelected' }], attribute: 'selected' },
      { platform: 'ios-simulator', element: { type: 'Cell', omit: ['traits'] }, records: [{ matcher: 'toBeSelected', not: true }, { matcher: 'toBeSelected' }], attribute: 'traits' },
      { platform: 'ios-simulator', element: { type: 'TextField', text: 'x', omit: ['value'] }, records: [{ matcher: 'toHaveValue', value: '' }, { matcher: 'toHaveValue', value: 'x', not: true }], attribute: 'value' },
      { platform: 'ios-simulator', element: { omit: ['visible'] }, records: [{ matcher: 'toBeHidden' }, { matcher: 'toBeVisible' }], attribute: 'visible' },
    ]
    for (const { platform, element, records, attribute } of cases) {
      const target = platform === 'macos' ? macFake : iosFake
      target.app.elements = [{ type: 'Button', identifier: 'subject', label: 'Subject', frame: platform === 'macos' ? { x: 40, y: 100, width: 80, height: 24 } : { x: 16, y: 300, width: 100, height: 44 }, ...element }]
      for (const record of records) {
        const result = await target.interaction.expect(subject, record, 30)
        assert.equal(result.passed, false, `${attribute} ${JSON.stringify(record)} passed`)
        assert.equal(result.failure?.class, 'check_failed', `${attribute} ${JSON.stringify(record)}: ${result.failure?.message ?? ''}`)
        assert.match(result.failure?.message ?? '', new RegExp(`the executor did not report its ${attribute} in the tree`), JSON.stringify(record))
        assert.equal(result.failure?.details?.['unreported'], attribute)
        const look = result.look
        assert.ok(look !== undefined)
        assert.equal(unsupportedCheck(record, look.matches, subject, look.tree.platform)?.details?.['unreported'], attribute)
      }
    }
  })
})

describe('native keyboard and alerts', { concurrency: 4 }, () => {
  function deleteAlert(platform: 'ios-simulator' | 'macos'): FakeElement {
    const y = platform === 'macos' ? 100 : 300
    return { type: platform === 'macos' ? 'Sheet' : 'Alert', frame: { x: 40, y, width: 300, height: 160 }, children: [
      { type: 'StaticText', label: 'Delete this task?', value: 'Delete this task?', frame: { x: 60, y: y + 20, width: 260, height: 20 } },
      { type: 'Button', label: 'Cancel', frame: { x: 60, y: y + 100, width: 100, height: 40 } },
      { type: 'Button', label: 'Delete', frame: { x: 200, y: y + 100, width: 100, height: 40 } },
    ] }
  }

  test('the keyboard is waited for after a field is tapped, and its return key dismisses it with one press', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    const early = await interaction.waitForKeyboard(120)
    assert.equal(!early.ok && early.failure.message, 'The software keyboard did not come up within 120 ms.')
    app.find('account-field').returnDismisses = true
    await interaction.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'account-field' } }, 2000)
    assert.deepEqual(await interaction.waitForKeyboard(1000), { ok: true, state: { shown: true, firstRunCard: false } })
    const before = app.on(clickRoute).length
    assert.deepEqual(await interaction.dismissKeyboard(2000), { result: { ok: true }, input: 'sent' })
    assert.equal(app.on(clickRoute).length, before + 1)
    assert.deepEqual(JSON.parse(app.on(elementsRoute).at(-1)?.body ?? '{}').value, 'type == "XCUIElementTypeButton" AND name == "Return" AND label == "done"')
    assert.deepEqual(await interaction.keyboardState(1000), { ok: true, state: { shown: false, firstRunCard: false } })
    assert.deepEqual(await interaction.dismissKeyboard(1000), { result: { ok: true }, input: 'not_sent' }, 'no keyboard, nothing pressed')
  })

  test('a return key that does not dismiss the keyboard is said after its one press, and nothing more is pressed', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    await interaction.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'account-field' } }, 2000)
    const before = app.on(clickRoute).length
    const result = await interaction.dismissKeyboard(300)
    assert.equal(result.input, 'sent')
    assert.match(!result.result.ok ? result.result.failure.message : '', /pressed the keyboard's "done" key once, and the keyboard was still up when the time ran out: this field's return key does not dismiss it/)
    assert.equal(app.on(clickRoute).length, before + 1)
  })

  test('the first-run card about sliding to type is named and dismissed through its own Continue button, resolved exactly', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    app.firstRunCard = true
    app.find('account-field').returnDismisses = true
    await interaction.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'account-field' } }, 2000)
    assert.deepEqual(await interaction.keyboardState(1000), { ok: true, state: { shown: true, firstRunCard: true } })
    const clicks = app.on(clickRoute).length
    assert.deepEqual(await interaction.dismissFirstRunCard(2000), { result: { ok: true }, input: 'sent' })
    assert.equal(app.on(clickRoute).length, clicks + 1)
    assert.deepEqual(JSON.parse(app.on(elementsRoute).at(-1)?.body ?? '{}').value, 'type == "XCUIElementTypeButton" AND label == "Continue"')
    assert.deepEqual(await interaction.keyboardState(1000), { ok: true, state: { shown: true, firstRunCard: false } })
    assert.deepEqual(await interaction.dismissFirstRunCard(1000), { result: { ok: true }, input: 'not_sent' })
  })

  test('dismissing the keyboard with the first-run card up presses Continue first, then the return key', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    app.firstRunCard = true
    app.find('account-field').returnDismisses = true
    await interaction.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'account-field' } }, 2000)
    const clicks = app.on(clickRoute).length
    assert.deepEqual(await interaction.dismissKeyboard(3000), { result: { ok: true }, input: 'sent' })
    assert.equal(app.on(clickRoute).length, clicks + 2)
  })

  test('an element under the keyboard is not tapped: the action fails naming the keyboard', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: () => [...phoneSignIn(), { type: 'Button', identifier: 'low-button', label: 'Low', frame: { x: 16, y: 700, width: 370, height: 44 } }] })
    await interaction.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'account-field' } }, 2000)
    const clicks = app.on(clickRoute).length
    const result = await interaction.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'low-button' } }, 120)
    assert.match(!result.result.ok ? result.result.failure.message : '', /the software keyboard covers it; dismiss the keyboard first/)
    assert.equal(app.on(clickRoute).length, clicks)
  })

  test('a macOS app has no software keyboard, and says so', async (t) => {
    const { interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    const result = await interaction.dismissKeyboard(1000)
    assert.equal(!result.result.ok && result.result.failure.class, 'unsupported')
  })

  test('an open alert blocks an action outside it, which fails naming the alert; Retest never taps through it', async (t) => {
    for (const platform of ['ios-simulator', 'macos'] as const) {
      const { app, interaction } = await openFake(t, { platform, screen: platform === 'macos' ? deskSignIn : phoneSignIn })
      app.alert = deleteAlert(platform)
      const verb = platform === 'macos' ? 'click' : 'tap'
      const result = await interaction.dispatch({ kind: verb, locator: { by: 'testId', value: 'sign-in-button' } }, 120)
      assert.equal(!result.result.ok && result.result.failure.class, 'not_actionable', platform)
      assert.match(!result.result.ok ? result.result.failure.message : '', new RegExp(`an alert blocks it: the ${platform === 'macos' ? 'Sheet' : 'Alert'} "Delete this task\\?" with buttons "Cancel", "Delete" is open over it`))
      assert.equal(app.on(clickRoute).length, 0)
    }
  })

  test('on iOS an alert is read from the tree and answered through the alert route with its one named button, once', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    app.alert = deleteAlert('ios-simulator')
    assert.deepEqual(await interaction.readAlert(1000), { ok: true, alert: { open: true, source: 'tree', text: 'Delete this task?', buttons: ['Cancel', 'Delete'] } })
    assert.deepEqual(await interaction.answerAlert({ button: 'Delete', route: 'accept' }, 2000), { result: { ok: true }, input: 'sent' })
    assert.deepEqual(app.on('POST /session/:session/alert/accept').map((request) => request.body), ['{"name":"Delete"}'])
    assert.deepEqual(await interaction.readAlert(1000), { ok: true, alert: { open: false } })
    const none = await interaction.answerAlert({ button: 'Delete', route: 'accept' }, 1000)
    assert.equal(none.input, 'not_sent')
    assert.match(!none.result.ok ? none.result.failure.message : '', /No alert is open/)
  })

  test('a button label two buttons share, or none, presses nothing', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    app.systemAlert = { text: 'Allow access?', buttons: ['OK', 'OK'] }
    const twice = await interaction.answerAlert({ button: 'OK', route: 'accept' }, 1000)
    assert.equal(!twice.result.ok && twice.result.failure.class, 'ambiguous')
    const missing = await interaction.answerAlert({ button: 'Allow', route: 'dismiss' }, 1000)
    assert.equal(!missing.result.ok && missing.result.failure.class, 'not_found')
    assert.equal(app.requests.filter((request) => request.route.includes('/alert/accept') || request.route.includes('/alert/dismiss')).length, 0)
  })

  test('a system alert outside the app\'s tree is read through WebDriverAgent\'s alert routes, redacted, and answered through them', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn, redact: (text) => text.replaceAll('hunter2', '{{password}}') })
    app.systemAlert = { text: 'Save hunter2 for this app?', buttons: ['Not Now', 'Save'] }
    assert.deepEqual(await interaction.readAlert(1000), { ok: true, alert: { open: true, source: 'executor', text: 'Save {{password}} for this app?', buttons: ['Not Now', 'Save'] } })
    assert.deepEqual(await interaction.answerAlert({ button: 'Not Now', route: 'dismiss' }, 2000), { result: { ok: true }, input: 'sent' })
    assert.deepEqual(app.on('POST /session/:session/alert/dismiss').map((request) => request.body), ['{"name":"Not Now"}'])
    assert.deepEqual(await interaction.readAlert(1000), { ok: true, alert: { open: false } }, 'the alert closed')
  })

  test('on macOS, whose runner has no alert routes, a sheet\'s named button is clicked once, resolved exactly inside the sheet', macDriver, async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    app.alert = deleteAlert('macos')
    const button = app.alert.children?.[2]
    if (button !== undefined) button.onClick = (fake) => { fake.alert = undefined }
    assert.deepEqual(await interaction.readAlert(1000), { ok: true, alert: { open: true, source: 'tree', text: 'Delete this task?', buttons: ['Cancel', 'Delete'] } })
    assert.deepEqual(await interaction.answerAlert({ button: 'Delete', route: 'accept' }, 2000), { result: { ok: true }, input: 'sent' })
    assert.equal(app.on(clickRoute).length, 1)
    assert.deepEqual(JSON.parse(app.on(withinRoute).at(-1)?.body ?? '{}').value, 'elementType == 9 AND label == "Delete"')
    assert.equal(app.requests.some((request) => request.route.includes('/alert/')), false)
  })

  test('after an iOS alert press, an alert route answer other than "no such alert" is no proof the alert closed: the answer fails with the press sent', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    app.systemAlert = { text: 'Allow access?', buttons: ['Allow', "Don't Allow"] }
    app.once('POST /session/:session/alert/accept', (fake) => fake.behaviours.set('GET /session/:session/alert/text', { error: 'unknown error' }))
    const answered = await interaction.answerAlert({ button: 'Allow', route: 'accept' }, 2000)
    assert.equal(answered.input, 'sent')
    assert.equal(answered.result.ok, false, 'an unreadable alert route is not a closed alert')
    assert.equal(!answered.result.ok && answered.result.failure.details?.['inputSent'], 'sent')
    assert.match(!answered.result.ok ? answered.result.failure.message : '', /Retest cannot tell whether the alert closed/)
    assert.equal(app.on('POST /session/:session/alert/accept').length, 1)
  })

  test('an alert press that went and got no answer is an unknown outcome, said as one, with the executor\'s error kept', async (t) => {
    const refused = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    refused.app.systemAlert = { text: 'Allow access?', buttons: ['Allow'] }
    refused.app.behaviours.set('POST /session/:session/alert/accept', { error: 'unknown error' })
    const failed = await refused.interaction.answerAlert({ button: 'Allow', route: 'accept' }, 2000)
    assert.equal(failed.input, 'unknown')
    assert.equal(!failed.result.ok && failed.result.failure.class, 'outcome_unknown')
    assert.equal(!failed.result.ok && failed.result.failure.details?.['executorError'], 'unknown error')
    assert.equal(!failed.result.ok && failed.result.failure.details?.['inputSent'], 'unknown')
    const cancelled = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    cancelled.app.systemAlert = { text: 'Allow access?', buttons: ['Allow'] }
    cancelled.app.behaviours.set('POST /session/:session/alert/accept', { hang: true })
    cancelled.interaction.onInput((sending) => {
      if (sending.kind === 'alert') setTimeout(() => cancelled.interaction.cancel(interrupted), 50)
    })
    const stopped = await cancelled.interaction.answerAlert({ button: 'Allow', route: 'accept' }, 3000)
    assert.equal(stopped.input, 'unknown')
    assert.match(!stopped.result.ok ? stopped.result.failure.message : '', /The request had gone; it is not taken back/)
    assert.doesNotMatch(!stopped.result.ok ? stopped.result.failure.message : '', /stopped before it sent/)
    assert.equal(cancelled.interaction.unknownOutcomes.filter((entry) => entry.source === 'input').length, 1)
  })

  test('an app\'s own text about sliding to type with a Continue button is never taken for the keyboard\'s first-run card', async (t) => {
    const screen = (): FakeElement[] => [
      { type: 'Other', frame: { x: 0, y: 400, width: 402, height: 200 }, children: [
        { type: 'StaticText', label: 'Slide to type faster with our keyboard', frame: { x: 20, y: 410, width: 360, height: 40 } },
        { type: 'Button', label: 'Continue', frame: { x: 150, y: 460, width: 100, height: 44 } },
      ] },
      ...phoneSignIn(),
    ]
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen })
    assert.deepEqual(await interaction.keyboardState(1000), { ok: true, state: { shown: false, firstRunCard: false } })
    assert.deepEqual(await interaction.dismissKeyboard(1000), { result: { ok: true }, input: 'not_sent' })
    assert.deepEqual(await interaction.dismissFirstRunCard(1000), { result: { ok: true }, input: 'not_sent' })
    app.find('account-field').returnDismisses = true
    await interaction.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'account-field' } }, 2000)
    assert.deepEqual(await interaction.keyboardState(1000), { ok: true, state: { shown: true, firstRunCard: false } })
    const clicks = app.on(clickRoute).length
    assert.deepEqual(await interaction.dismissKeyboard(2000), { result: { ok: true }, input: 'sent' })
    assert.equal(app.on(clickRoute).length, clicks + 1, 'only the return key was pressed')
    assert.equal(app.requests.filter((request) => request.route === elementsRoute && request.body.includes('Continue')).length, 0)
  })

  test('an alert button still moving into place is not pressed: the press waits for a steady frame and fails naming it', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    app.alert = deleteAlert('macos')
    const button = app.alert.children?.[2]
    if (button !== undefined) button.moving = true
    const answered = await interaction.answerAlert({ button: 'Delete', route: 'accept' }, 260)
    assert.equal(answered.input, 'not_sent')
    assert.match(!answered.result.ok ? answered.result.failure.message : 'it pressed', /it kept moving/)
    assert.equal(app.on(clickRoute).length, 0)
  })

  test('a tree of another app read in passing is looked at again, while waiting for the keyboard and after its return key is pressed', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'ios-simulator', screen: phoneSignIn })
    app.find('account-field').returnDismisses = true
    await interaction.dispatch({ kind: 'tap', locator: { by: 'testId', value: 'account-field' } }, 2000)
    app.foreignReads = 1
    assert.deepEqual(await interaction.waitForKeyboard(2000), { ok: true, state: { shown: true, firstRunCard: false } })
    app.once(clickRoute, (fake) => {
      fake.foreignReads = 1
    })
    assert.deepEqual(await interaction.dismissKeyboard(3000), { result: { ok: true }, input: 'sent' })
    assert.equal(app.foreignReads, 0, 'the other app\'s tree was served and looked past')
  })

  test('a macOS app has no first-run card either: dismissing it is refused by name and sends nothing', async (t) => {
    const { app, interaction } = await openFake(t, { platform: 'macos', screen: deskSignIn })
    const result = await interaction.dismissFirstRunCard(1000)
    assert.equal(result.input, 'not_sent')
    assert.equal(!result.result.ok && result.result.failure.class, 'unsupported')
    assert.equal(!result.result.ok && result.result.failure.message, "Not supported: keyboard\nRetest's macOS app driver cannot show or dismiss a software keyboard, which a macOS app does not have.\nRun this test on a target whose driver can show or dismiss the software keyboard.")
    assert.equal(app.requests.length, 0)
  })
})

describe('early native waits', () => {
  const locator = { by: 'testId', value: 'field' } as const
  const reference = { sessionId: 'attempt:phone', instance: 'i', generation: 1, observationId: 'o1' }
  const frame = { x: 10, y: 20, width: 50, height: 30 }
  const treeFailure: Failure = { class: 'not_actionable', message: 'Tree not ready.', details: { check: 'tree' } }
  const readTimeout: Failure = { class: 'timeout', message: 'Read timed out.' }

  function tree(children = ''): Extract<TreeLook, { ok: true }> {
    const parsed = parseNativeTree(`<XCUIElementTypeApplication type="XCUIElementTypeApplication" name="App" label="App" enabled="true" visible="true" x="0" y="0" width="402" height="874">${children}</XCUIElementTypeApplication>`, 'ios-simulator')
    assert.ok(parsed.ok, parsed.ok ? '' : parsed.problem)
    return { ok: true, tree: parsed.tree, reference }
  }
  const empty = tree()
  const keyboard = tree('<XCUIElementTypeKeyboard type="XCUIElementTypeKeyboard" name="Keyboard" label="Keyboard" visible="true" x="0" y="600" width="402" height="274"><XCUIElementTypeButton type="XCUIElementTypeButton" name="Return" label="return" enabled="true" visible="true" x="10" y="20" width="50" height="30"/></XCUIElementTypeKeyboard>')
  const field = tree('<XCUIElementTypeTextField type="XCUIElementTypeTextField" name="field" label="Title" value="" enabled="true" visible="true" x="10" y="20" width="50" height="30"/>')

  function portFor(t: TestContext, platform: NativeKind = 'ios-simulator'): NativePort {
    const name = platform === 'macos' ? 'mac2' : 'webdriveragent'
    const client = new ExecutorClient({ executor: name, host: '127.0.0.1', port: 1 })
    const executor = new ExecutorSession(name, 'session', async () => ({ status: 'answered', value: null, durationMs: 0 }))
    const elements = new ExecutorElements(client, executor)
    t.mock.method(elements, 'findElements', async () => ({ status: 'answered', value: ['element'], durationMs: 0 }))
    t.mock.method(elements, 'elementRect', async () => ({ status: 'answered', value: frame, durationMs: 0 }))
    t.mock.method(elements, 'elementAttribute', async (_id: string, name: string) => ({ status: 'answered', value: name === 'name' ? 'Return' : name === 'label' ? 'return' : true, durationMs: 0 }))
    t.mock.method(executor, 'click', async () => ({ status: 'answered', value: null, durationMs: 0 }))
    t.mock.method(elements, 'alertButtons', async () => ({ status: 'answered', value: ['OK'], durationMs: 0 }))
    t.mock.method(elements, 'acceptAlert', async () => ({ status: 'answered', value: null, durationMs: 0 }))
    t.mock.method(elements, 'alertText', async () => ({ status: 'answered', value: 'Alert', durationMs: 0 }))
    return {
      platform, sessionId: reference.sessionId, elements, executor,
      readTree: async () => empty,
      readField: async () => ({ ok: false, failure: treeFailure }),
      frontProblem: async () => undefined, keysProblem: async () => undefined, checkReference: async () => undefined,
      recordInput: () => {}, aboutToSend: () => {}, noteReadBack: () => {},
      readFailure: (_answer, what) => ({ class: 'timeout', message: what }),
    }
  }

  function macReadyPort(t: TestContext): NativePort {
    const port = portFor(t, 'macos')
    const parsed = parseNativeTree('<XCUIElementTypeWindow type="XCUIElementTypeWindow" identifier="window" label="Window" enabled="true" visible="true" x="10" y="20" width="50" height="30"><XCUIElementTypeTextField type="XCUIElementTypeTextField" identifier="field" label="Title" value="" enabled="true" visible="true" x="10" y="20" width="50" height="30"/></XCUIElementTypeWindow>', 'macos')
    assert.ok(parsed.ok, parsed.ok ? '' : parsed.problem)
    t.mock.method(port.elements, 'findElements', async (predicate: string) => ({ status: 'answered', value: [predicate.includes('window') ? 'window' : 'element'], durationMs: 0 }))
    t.mock.method(port.elements, 'elementAttribute', async (id: string, name: string) => ({ status: 'answered', value: name === 'identifier' ? (id === 'window' ? 'window' : 'field') : true, durationMs: 0 }))
    port.readTree = async () => ({ ok: true, tree: parsed.tree, reference })
    return port
  }

  for (const app of [false, true]) {
    test(`native ${app ? 'app-coordinate' : 'element'} readiness reads at the deadline through early timers and read timeouts`, async (t) => {
      const port = portFor(t)
      const clock = earlyClock(t)
      const reads: number[] = []
      port.readTree = async () => {
        reads.push(clock.now()); clock.spend()
        return { ok: false, failure: reads.length <= 2 ? readTimeout : treeFailure }
      }
      const stop = new AbortController()
      const deadline = new Deadline(120)
      const result = app
        ? await clock.run(waitUntilAppReady(port, { verb: 'scroll', at: 'point' }, deadline, stop.signal))
        : await clock.run(waitUntilActionable(port, locatorSubject(locator, 'tap'), { verb: 'tap', enabled: true }, deadline, stop.signal))
      assert.ok(!result.ok && result.failure.class === 'not_actionable')
      fullBudget(reads, clock.now())
    })
  }

  test('native steady-tree retries send their final read after early timers', async (t) => {
    const port = portFor(t); const clock = earlyClock(t); const reads: number[] = []
    port.readTree = async () => { reads.push(clock.now()); clock.spend(); return { ok: false, failure: reads.length === 2 ? readTimeout : treeFailure } }
    const result = await clock.run(readTreeSteadily(port, new Deadline(120), new AbortController().signal))
    assert.deepEqual(result, { ok: false, failure: treeFailure })
    fullBudget(reads, clock.now())
  })

  test('native keyboard-up verification sends a final tree read after an early timeout', async (t) => {
    const port = portFor(t); const clock = earlyClock(t); const reads: number[] = []
    port.readTree = async () => { reads.push(clock.now()); clock.spend(); return reads.length === 2 ? { ok: false, failure: readTimeout } : empty }
    const result = await clock.run(waitForKeyboard(port, new Deadline(120), new AbortController().signal))
    assert.ok(!result.ok && result.failure.details?.['check'] === 'keyboard')
    fullBudget(reads, clock.now())
  })

  test('native keyboard-dismiss verification reads at the deadline and never presses twice', async (t) => {
    const port = portFor(t); const clock = earlyClock(t); const reads: number[] = []
    let clicks = 0
    t.mock.method(port.executor, 'click', async () => { clicks++; return { status: 'answered', value: null, durationMs: 0 } })
    port.readTree = async () => { if (clicks) reads.push(clock.now()); clock.spend(); return clicks && reads.length === 1 ? { ok: false, failure: readTimeout } : keyboard }
    const result = await clock.run(dismissKeyboard(port, new Deadline(120), new AbortController().signal))
    assert.ok(!result.result.ok && result.result.failure.class === 'not_actionable', JSON.stringify(result))
    assert.equal(clicks, 1)
    fullBudget(reads, clock.now())
  })

  test('native alert-close verification sends its final tree and executor probe after early timeouts', async (t) => {
    const port = portFor(t); const clock = earlyClock(t); const reads: number[] = []; const probes: number[] = []
    let presses = 0
    t.mock.method(port.elements, 'acceptAlert', async () => { presses++; return { status: 'answered', value: null, durationMs: 0 } })
    t.mock.method(port.elements, 'alertText', async () => { probes.push(clock.now()); clock.spend(); return probes.length === 2 ? { status: 'not_sent', reason: 'timeout', message: 'early timeout' } : { status: 'answered', value: 'Alert', durationMs: 0 } })
    port.readTree = async () => { if (presses) reads.push(clock.now()); clock.spend(); return presses && reads.length === 2 ? { ok: false, failure: readTimeout } : empty }
    const result = await clock.run(answerAlert(port, { button: 'OK', route: 'accept' }, new Deadline(120), new AbortController().signal, (text) => text))
    assert.ok(!result.result.ok && result.result.failure.class === 'not_actionable')
    assert.equal(presses, 1)
    fullBudget(reads, clock.now()); fullBudget(probes, clock.now())
  })

  test('native field read-back retries send the final read and never type twice', async (t) => {
    const port = portFor(t); const clock = earlyClock(t); const reads: number[] = []
    let typed = 0
    t.mock.method(port.executor, 'typeText', async () => { typed++; return { status: 'answered', value: null, durationMs: 0 } })
    t.mock.method(port.elements, 'elementAttribute', async (_id: string, name: string) => ({ status: 'answered', value: name === 'name' ? 'field' : name === 'label' ? 'Title' : true, durationMs: 0 }))
    const combined = tree('<XCUIElementTypeTextField type="XCUIElementTypeTextField" name="field" label="Title" value="" enabled="true" visible="true" x="10" y="20" width="50" height="30"/><XCUIElementTypeKeyboard type="XCUIElementTypeKeyboard" visible="true" x="0" y="600" width="402" height="274"/>')
    port.readTree = async () => combined
    port.readField = async (): Promise<FieldRead> => {
      if (!typed) { const element = field.tree.elements.find((item) => item.type === 'TextField'); assert.ok(element); return { ok: true, element, value: '', reading: 'read', reference } }
      reads.push(clock.now()); clock.spend(); return { ok: false, failure: reads.length === 1 ? readTimeout : treeFailure }
    }
    const result = await clock.run(performAction(port, { kind: 'fill', locator, text: 'Wanted' }, new Deadline(120), new AbortController().signal))
    assert.ok(!result.result.ok && result.result.failure.message === treeFailure.message)
    assert.equal(typed, 1)
    fullBudget(reads, clock.now())
  })

  test('native waits preserve a non-time failure in the last fraction without sleeping or replacing it', async (t) => {
    const port = portFor(t); const clock = earlyClock(t)
    const failure: Failure = { class: 'session_lost', message: 'Executor went away.' }
    port.readTree = async () => { clock.spend(119.5); return { ok: false, failure } }
    const result = await clock.run(waitForKeyboard(port, new Deadline(120), new AbortController().signal))
    assert.deepEqual(result, { ok: false, failure })
    assert.equal(clock.now(), 119.5)
  })

  for (const app of [false, true]) for (const frontAt of [249.5, 250.1]) {
    test(`native ${app ? 'app-coordinate' : 'element'} readiness keeps observing after a front check at ${frontAt} ms`, async (t) => {
      const port = macReadyPort(t); const clock = earlyClock(t); const reads: number[] = []; let fronts = 0
      const readTree = port.readTree
      port.readTree = async (timeoutMs, signal) => { reads.push(clock.now()); clock.spend(); return readTree(timeoutMs, signal) }
      port.frontProblem = async () => {
        fronts++; if (fronts === 2) clock.spend(Math.max(0, frontAt - clock.now()))
        return fronts === 1 ? 'The earlier window is in front.' : frontAt >= 250 ? 'Retest could not read the processes behind the windows on screen.' : 'The later window is in front.'
      }
      const stop = new AbortController(); const deadline = new Deadline(250)
      const result = app
        ? await clock.run(waitUntilAppReady(port, { verb: 'press', at: 'keys' }, deadline, stop.signal))
        : await clock.run(waitUntilActionable(port, locatorSubject(locator, 'tap'), { verb: 'tap', enabled: true }, deadline, stop.signal))
      assert.ok(!result.ok && result.failure.class === 'not_actionable')
      assert.match(result.failure.message, frontAt >= 250 ? /The earlier window is in front/ : /The later window is in front/)
      fullBudget(reads, clock.now(), 250)
    })
  }

  for (const app of [false, true]) {
    test(`native ${app ? 'app-coordinate' : 'element'} readiness keeps the earlier reason over a front reading that ran out of time before the deadline`, async (t) => {
      const port = macReadyPort(t); const clock = earlyClock(t); const reads: number[] = []; let fronts = 0
      const readTree = port.readTree
      port.readTree = async (timeoutMs, signal) => { reads.push(clock.now()); clock.spend(); return readTree(timeoutMs, signal) }
      port.frontProblem = async () => {
        fronts++
        if (fronts === 1) return 'The earlier window is in front.'
        clock.spend(Math.max(0, 249.5 - clock.now()))
        return { class: 'timeout', message: "Retest could not read whether the app is in front: Reading the app's state: no answer within 1 ms." }
      }
      const stop = new AbortController(); const deadline = new Deadline(250)
      const result = app
        ? await clock.run(waitUntilAppReady(port, { verb: 'press', at: 'keys' }, deadline, stop.signal))
        : await clock.run(waitUntilActionable(port, locatorSubject(locator, 'tap'), { verb: 'tap', enabled: true }, deadline, stop.signal))
      assert.ok(fronts >= 2, 'the second front reading ran')
      assert.ok(!result.ok && result.failure.class === 'not_actionable', !result.ok ? result.failure.message : 'it was ready')
      assert.match(result.failure.message, /the app is not in front with nothing over it: The earlier window is in front/)
      fullBudget(reads, clock.now(), 250)
    })
  }

  test('optional native keyboard discovery caps its pause at the remaining stage and action budget', async (t) => {
    const port = portFor(t); const clock = earlyClock(t); let clicks = 0
    t.mock.method(port.elements, 'elementAttribute', async (_id: string, name: string) => ({ status: 'answered', value: name === 'name' ? 'field' : name === 'label' ? 'Title' : true, durationMs: 0 }))
    t.mock.method(port.executor, 'click', async () => { clicks++; clock.spend(Math.max(0, 118.2 - clock.now())); return { status: 'answered', value: null, durationMs: 0 } })
    port.readTree = async () => { if (clicks) clock.spend(); return field }
    const failure: Failure = { class: 'unsupported', message: 'The field cannot be read.' }
    port.readField = async () => ({ ok: false, failure })
    const result = await clock.run(performAction(port, { kind: 'fill', locator, text: 'Wanted' }, new Deadline(120), new AbortController().signal))
    assert.ok(!result.result.ok && result.result.failure.message === failure.message)
    assert.equal(clicks, 1)
    assert.ok(clock.now() < 120.2, `optional discovery overran to ${clock.now()}`)
  })

  test('native keyboard-up verification preserves an unanswered first read through the full deadline', async (t) => {
    const port = portFor(t); const clock = earlyClock(t); const reads: number[] = []
    port.readTree = async () => { reads.push(clock.now()); clock.spend(); return { ok: false, failure: readTimeout } }
    const result = await clock.run(waitForKeyboard(port, new Deadline(120), new AbortController().signal))
    assert.deepEqual(result, { ok: false, failure: readTimeout })
    fullBudget(reads, clock.now())
  })

  for (const app of [false, true]) {
    test(`native ${app ? 'app-coordinate' : 'element'} stability proof keeps the full frame gap after early timers`, async (t) => {
      const port = macReadyPort(t); const clock = earlyClock(t); const frames: number[] = []
      t.mock.method(port.elements, 'elementRect', async () => { frames.push(clock.now()); return { status: 'answered', value: frame, durationMs: 0 } })
      const stop = new AbortController(); const deadline = new Deadline(120)
      const result = app
        ? await clock.run(waitUntilAppReady(port, { verb: 'press', at: 'keys' }, deadline, stop.signal))
        : await clock.run(waitUntilActionable(port, locatorSubject(locator, 'click'), { verb: 'click', enabled: true }, deadline, stop.signal))
      assert.ok(result.ok)
      assert.ok((frames[0] ?? -1) >= 100, `second frame read at ${frames[0]}`)
      assert.ok(clock.now() < 120)
    })
  }
})
