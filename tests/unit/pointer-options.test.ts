import type { AppPage } from '../../src/api/app-page.ts'
import type { PointerOptionName } from '../../src/api/action-options.ts'
import type { PageCommand } from '../../src/protocol/commands.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { ActionEvent } from '../../src/reporters/actions.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { readActionOptions } from '../../src/api/action-options.ts'
import { forceRefusal } from '../../src/api/call-options.ts'
import { heldKeys, inputActionOf } from '../../src/driver/playwright/actions-pointer.ts'
import { expect } from '../../src/index.ts'
import { describeCommand, pageCommandSchema } from '../../src/protocol/commands.ts'
import { describePointerOptions, pointerOptionsProblem, pointerRecordOf } from '../../src/protocol/pointer.ts'
import { playwrightCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { toldInput } from '../../src/runner/before-action.ts'
import { tapOf, tapRefusal } from '../../src/runner/touch-pointer.ts'
import { parse } from '../../src/protocol/schema.ts'
import { actionNotes, describeWrittenAction } from '../../src/reporters/actions.ts'
import { callLoosely } from '../support/api/call-loosely.ts'
import { inProcessRun, pageWithText } from '../support/api/in-process-run.ts'

// Phase D's pointer options (lane D3: C-017, C-024, C-025): how a call reads them, what it sends, how the protocol
// carries and describes them, and how a step's record and its report say them. What reaches a real page, on three
// engines, is held by tests/integration/driver-playwright-actions-pointer*.test.ts.

const file = 'tests/unit/pointer-options.test.ts'
const page = pageWithText('Release checklist')
const save: LocatorRecipe = { by: 'testId', value: 'save' }
const clickOptions: readonly PointerOptionName[] = ['button', 'modifiers', 'position', 'clickCount', 'delay']

describe('the options a pointer call reads', () => {
  test('each option the method takes is read, with its time, and a key set to undefined counts as absent', () => {
    assert.deepEqual(readActionOptions('click', { button: 'right', modifiers: ['Shift', 'ControlOrMeta'], position: { x: 4, y: 2.5 }, clickCount: 1, delay: 20, timeout: 300 }, clickOptions), {
      ok: true,
      pointer: { button: 'right', modifiers: ['Shift', 'ControlOrMeta'], position: { x: 4, y: 2.5 }, clickCount: 1, delay: 20 },
      timeoutMs: 300,
    })
    assert.deepEqual(readActionOptions('click', undefined, clickOptions), { ok: true, pointer: {} })
    assert.deepEqual(readActionOptions('click', { button: undefined, trial: undefined }, clickOptions), { ok: true, pointer: {} })
    assert.deepEqual(readActionOptions('hover', { position: { x: 0, y: 0 } }, ['modifiers', 'position']), { ok: true, pointer: { position: { x: 0, y: 0 } } })
  })

  test('force stays refused under R7, and trial, noWaitAfter, signal, steps and scroll are refused by name with what to do instead', () => {
    assert.deepEqual(readActionOptions('dblclick', { force: true }, clickOptions), {
      ok: false,
      problem: forceRefusal('dblclick'),
      rule: 'R7',
    })
    const raw = 'give the test { raw: true } and call page.raw().'
    assert.deepEqual(readActionOptions('click', { trial: true }, clickOptions), {
      ok: false,
      problem: `click() takes no trial option: Retest runs an action only for real. Check that the element is ready with expect(), such as toBeVisible() or toBeEnabled(). Raw Playwright access has trial: ${raw}`,
    })
    assert.deepEqual(readActionOptions('hover', { noWaitAfter: true }, ['modifiers', 'position']), {
      ok: false,
      problem: `hover() takes no noWaitAfter option: a navigation the action starts is the action's own, and the next look waits for its document. Raw Playwright access has noWaitAfter: ${raw}`,
    })
    assert.deepEqual(readActionOptions('check', { signal: new AbortController().signal }, ['position']), {
      ok: false,
      problem: `check() takes no signal option: an action ends when its time does, and the test's own time ends it. Raw Playwright access has signal: ${raw}`,
    })
    assert.deepEqual(readActionOptions('click', { steps: 5 }, clickOptions), {
      ok: false,
      problem: `click() takes no steps option: Retest moves the mouse to the element's point in one move. Raw Playwright access has steps: ${raw}`,
    })
    assert.deepEqual(readActionOptions('uncheck', { scroll: 'none' }, ['position']), {
      ok: false,
      problem: `uncheck() takes no scroll option: Retest scrolls the element into view when it is not, as a person would. To check that it is in view already, use expect(locator).toBeInViewport(). Raw Playwright access has scroll: ${raw}`,
    })
  })

  test('an option the method does not take names the options it does', () => {
    const refused = (method: string, options: unknown, allowed: readonly PointerOptionName[]): string => {
      const read = readActionOptions(method, options, allowed)
      return read.ok ? 'read' : read.problem
    }
    assert.equal(refused('hover', { button: 'right' }, ['modifiers', 'position']), 'Unknown hover() option "button". Its options are modifiers, position and timeout.')
    assert.equal(refused('check', { modifiers: ['Shift'] }, ['position']), 'Unknown check() option "modifiers". Its options are position and timeout.')
    assert.equal(refused('dblclick', { clickCount: 3 }, ['button', 'modifiers', 'position', 'delay']), 'Unknown dblclick() option "clickCount". Its options are button, modifiers, position, delay and timeout.')
    assert.equal(refused('click', 'fast', clickOptions), "click() takes options such as { timeout: 2000 }, in milliseconds, received 'fast'.")
  })

  test('a value out of its range is refused, naming the option and what it takes', () => {
    const cases: readonly [unknown, string][] = [
      [{ button: 'back' }, "The button option of click() is 'left', 'right' or 'middle', received 'back'."],
      [{ modifiers: 'Shift' }, "The modifiers option of click() is a list of 'Shift', 'Control', 'Alt', 'Meta' or 'ControlOrMeta', received 'Shift'."],
      [{ modifiers: ['Shift', 'Hyper'] }, "The modifiers option of click() is a list of 'Shift', 'Control', 'Alt', 'Meta' or 'ControlOrMeta', received [ 'Shift', 'Hyper' ]."],
      [{ modifiers: ['Shift', 'Shift'] }, "click() takes each modifier once, received ['Shift', 'Shift']."],
      [{ position: { x: -1, y: 0 } }, 'The position option of click() is a point of the element, such as { x: 10, y: 5 }, in CSS pixels from its top left corner, received { x: -1, y: 0 }.'],
      [{ position: { x: 1, y: 2, z: 3 } }, 'The position option of click() is a point of the element, such as { x: 10, y: 5 }, in CSS pixels from its top left corner, received { x: 1, y: 2, z: 3 }.'],
      [{ position: { x: Number.POSITIVE_INFINITY, y: 2 } }, 'The position option of click() is a point of the element, such as { x: 10, y: 5 }, in CSS pixels from its top left corner, received { x: Infinity, y: 2 }.'],
      [{ clickCount: 0 }, 'The clickCount option of click() is a whole number from 1 to 3, received 0.'],
      [{ clickCount: 4 }, 'The clickCount option of click() is a whole number from 1 to 3, received 4.'],
      [{ clickCount: 1.5 }, 'The clickCount option of click() is a whole number from 1 to 3, received 1.5.'],
      [{ delay: -1 }, 'The delay option of click() is a whole number of milliseconds from 0 to 10000, received -1.'],
      [{ delay: 10_001 }, 'The delay option of click() is a whole number of milliseconds from 0 to 10000, received 10001.'],
      [{ timeout: 0 }, 'The timeout option of click() must be a whole number of milliseconds from 1 to 2147483647, received 0.'],
    ]
    for (const [options, problem] of cases) assert.deepEqual(readActionOptions('click', options, clickOptions), { ok: false, problem }, JSON.stringify(options))
  })
})

describe('what a pointer call sends', () => {
  test('a click, a double click, a hover, a check and an uncheck send their options with the command, and a call without options sends what it sent before', async () => {
    const { runPage, sent } = inProcessRun(file, page)
    const verdict = await runPage(async ({ page: handle }) => {
      await handle.getByTestId('save').click()
      await handle.getByTestId('save').click({ button: 'right', modifiers: ['Shift'], position: { x: 4, y: 2 }, clickCount: 1, delay: 20 })
      await handle.getByTestId('save').dblclick()
      await handle.getByTestId('save').dblclick({ button: 'middle', delay: 5 })
      await handle.getByTestId('save').click({ clickCount: 2 })
      await handle.getByTestId('save').hover({ modifiers: ['Alt'], position: { x: 1, y: 1 } })
      await handle.getByTestId('save').check({ position: { x: 3, y: 3 } })
      await handle.getByTestId('save').uncheck()
      expect(1).toBe(1)
    })
    assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
    assert.deepEqual(
      sent.map(({ command }) => command),
      [
        { kind: 'click', locator: save },
        { kind: 'click', locator: save, button: 'right', modifiers: ['Shift'], position: { x: 4, y: 2 }, clickCount: 1, delay: 20 },
        { kind: 'click', locator: save, method: 'dblclick', clickCount: 2 },
        { kind: 'click', locator: save, method: 'dblclick', button: 'middle', delay: 5, clickCount: 2 },
        { kind: 'click', locator: save, clickCount: 2 },
        { kind: 'hover', locator: save, modifiers: ['Alt'], position: { x: 1, y: 1 } },
        { kind: 'check', locator: save, position: { x: 3, y: 3 } },
        { kind: 'uncheck', locator: save },
      ],
    )
  })

  test("an option's time is the call's own, beside its pointer options", async () => {
    const { runPage, messages } = inProcessRun(file, page)
    const verdict = await runPage(async ({ page: handle }) => {
      await handle.getByTestId('save').dblclick({ position: { x: 2, y: 2 }, timeout: 300 })
      expect(1).toBe(1)
    })
    assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
    const sent = messages.flatMap((message) => (message.type === 'command' ? [[message.command, message.timeoutMs]] : []))
    assert.deepEqual(sent, [[{ kind: 'click', locator: save, method: 'dblclick', position: { x: 2, y: 2 }, clickCount: 2 }, 300]])
  })

  // Each refused call: [how the test writes it, the call, the failure's message, its rule].
  const refusals: readonly [string, (handle: AppPage) => unknown, string, string | undefined][] = [
    ['click({ trial: true })', (handle) => callLoosely(handle.getByTestId('save'), 'click', [{ trial: true }]), 'click() takes no trial option: ', undefined],
    ['dblclick({ noWaitAfter: true })', (handle) => callLoosely(handle.getByTestId('save'), 'dblclick', [{ noWaitAfter: true }]), 'dblclick() takes no noWaitAfter option: ', undefined],
    ['hover({ signal })', (handle) => callLoosely(handle.getByTestId('save'), 'hover', [{ signal: new AbortController().signal }]), 'hover() takes no signal option: ', undefined],
    ['click({ steps: 5 })', (handle) => callLoosely(handle.getByTestId('save'), 'click', [{ steps: 5 }]), 'click() takes no steps option: ', undefined],
    ['check({ scroll: "none" })', (handle) => callLoosely(handle.getByTestId('save'), 'check', [{ scroll: 'none' }]), 'check() takes no scroll option: ', undefined],
    ['hover({ force: true })', (handle) => callLoosely(handle.getByTestId('save'), 'hover', [{ force: true }]), 'Refused: R7 real-input\nhover() has no force option: ', 'R7'],
    ['click({ clickCount: 5 })', (handle) => callLoosely(handle.getByTestId('save'), 'click', [{ clickCount: 5 }]), 'The clickCount option of click() is ', undefined],
    ['uncheck({ button: "right" })', (handle) => callLoosely(handle.getByTestId('save'), 'uncheck', [{ button: 'right' }]), 'Unknown uncheck() option "button". ', undefined],
  ]
  for (const [written, call, message, rule] of refusals) {
    test(`${written} is refused at the call as usage, and nothing is sent`, async () => {
      const { runPage, commands } = inProcessRun(file, page)
      const verdict = await runPage(async ({ page: handle }) => {
        await call(handle)
      })
      assert.deepEqual(commands, [])
      assert.equal(verdict.failure?.class, 'usage')
      assert.ok(verdict.failure?.message.startsWith(message), verdict.failure?.message)
      assert.equal(verdict.failure?.details?.['rule'], rule)
      assert.equal(verdict.failure?.location?.file, 'tests/support/api/call-loosely.ts', 'located at the call that made it')
    })
  }
})

describe('the protocol carries the options as data', () => {
  test('a command with options says itself as the test wrote it: a double click as dblclick(), without the count it implies', () => {
    const cases: readonly [PageCommand, string][] = [
      [{ kind: 'click', locator: save }, "getByTestId('save').click()"],
      [{ kind: 'click', locator: save, method: 'dblclick', clickCount: 2 }, "getByTestId('save').dblclick()"],
      [{ kind: 'click', locator: save, method: 'dblclick', clickCount: 2, button: 'right' }, "getByTestId('save').dblclick({ button: 'right' })"],
      [{ kind: 'click', locator: save, clickCount: 2 }, "getByTestId('save').click({ clickCount: 2 })"],
      [{ kind: 'click', locator: save, modifiers: ['Shift', 'ControlOrMeta'], position: { x: 4, y: 2.5 }, delay: 20 }, "getByTestId('save').click({ modifiers: ['Shift', 'ControlOrMeta'], position: { x: 4, y: 2.5 }, delay: 20 })"],
      [{ kind: 'hover', locator: save, modifiers: ['Alt'] }, "getByTestId('save').hover({ modifiers: ['Alt'] })"],
      [{ kind: 'check', locator: save, position: { x: 1, y: 1 } }, "getByTestId('save').check({ position: { x: 1, y: 1 } })"],
      [{ kind: 'uncheck', locator: save }, "getByTestId('save').uncheck()"],
    ]
    for (const [command, written] of cases) assert.equal(describeCommand(command), written)
    assert.equal(describePointerOptions({}), '')
  })

  test('the schema takes each option where its action takes it, and refuses it elsewhere and out of its range', () => {
    const accepted: readonly PageCommand[] = [
      { kind: 'click', locator: save, method: 'dblclick', clickCount: 2, button: 'middle', modifiers: ['Meta'], position: { x: 0, y: 0 }, delay: 0 },
      { kind: 'tap', locator: save, modifiers: ['Shift'], position: { x: 1, y: 1 } },
      { kind: 'hover', locator: save, position: { x: 1, y: 1 } },
      { kind: 'check', locator: save, position: { x: 1, y: 1 } },
    ]
    for (const command of accepted) assert.deepEqual(parse(pageCommandSchema, command), { ok: true, value: command })
    const refusedAt = (command: unknown): string[] => {
      const parsed = parse(pageCommandSchema, command)
      return parsed.ok ? [] : parsed.issues.map(({ path }) => path)
    }
    assert.deepEqual(refusedAt({ kind: 'click', locator: save, clickCount: 0 }), ['$.clickCount'])
    assert.deepEqual(refusedAt({ kind: 'click', locator: save, button: 'back' }), ['$.button'])
    assert.deepEqual(refusedAt({ kind: 'click', locator: save, method: 'tripleclick' }), ['$.method'])
    assert.deepEqual(refusedAt({ kind: 'click', locator: save, delay: 1.5 }), ['$.delay'])
    assert.deepEqual(refusedAt({ kind: 'click', locator: save, position: { x: -1, y: 0 } }), ['$.position.x'])
    assert.deepEqual(refusedAt({ kind: 'click', locator: save, position: { x: 1, y: 1, z: 1 } }), ['$.position.z'])
    assert.deepEqual(refusedAt({ kind: 'click', locator: save, modifiers: ['Hyper'] }), ['$.modifiers[0]'])
    assert.deepEqual(refusedAt({ kind: 'tap', locator: save, button: 'left' }), ['$.button'])
    assert.deepEqual(refusedAt({ kind: 'hover', locator: save, clickCount: 2 }), ['$.clickCount'])
    assert.deepEqual(refusedAt({ kind: 'check', locator: save, modifiers: ['Shift'] }), ['$.modifiers'])
  })

  test('the options a check finds wrong beyond their types are named before anything goes', () => {
    assert.equal(pointerOptionsProblem('click', {}), undefined)
    assert.equal(pointerOptionsProblem('click', { clickCount: 4 })?.message, 'click() takes a clickCount from 1 to 3, received 4.')
    assert.equal(pointerOptionsProblem('click', { delay: 10_001 })?.message, 'click() takes a delay from 0 to 10000 milliseconds, received 10001.')
    assert.equal(pointerOptionsProblem('hover', { position: { x: Number.NaN, y: 0 } })?.message, 'hover() takes a position of finite numbers, such as { x: 10, y: 5 }.')
    assert.deepEqual(pointerOptionsProblem('click', { modifiers: ['Alt', 'Alt'] }), { class: 'usage', message: "click() takes each modifier once, received ['Alt', 'Alt'].", details: { inputSent: false } })
  })

  test("a step's record keeps the options the test gave and a double click, and nothing when it gave none", () => {
    assert.equal(pointerRecordOf({}), undefined)
    assert.deepEqual(pointerRecordOf({ method: 'dblclick', clickCount: 2 }), { clickCount: 2, method: 'dblclick' })
    assert.deepEqual(pointerRecordOf({ position: { x: 1, y: 2 }, method: undefined }), { position: { x: 1, y: 2 } })
  })
})

describe('the Playwright driver sends each option to its own call', () => {
  test('a double click written so is judged by the call log of a dblclick, and every other pointer call by its own', () => {
    assert.equal(inputActionOf({ action: 'click', options: { clickCount: 2 }, method: 'dblclick' }), 'dblclick')
    assert.equal(inputActionOf({ action: 'click', options: { clickCount: 2 } }), 'click')
    assert.equal(inputActionOf({ action: 'hover', options: {} }), 'hover')
    assert.equal(inputActionOf({ action: 'tap', options: {} }), 'tap')
    // A call that holds keys is read knowing Playwright presses them before it logs that it performs the action.
    assert.deepEqual(inputActionOf({ action: 'click', options: { modifiers: ['Shift'] }, method: 'dblclick' }), { action: 'dblclick', holding: ['Shift'] })
    assert.equal(inputActionOf({ action: 'hover', options: { modifiers: [] } }), 'hover')
  })

  test('the keys a click holds are let through by name, and ControlOrMeta is either', () => {
    assert.deepEqual(heldKeys({}), [])
    assert.deepEqual(heldKeys({ modifiers: ['Shift'] }), ['Shift'])
    assert.deepEqual(heldKeys({ modifiers: ['ControlOrMeta', 'Control', 'Alt'] }), ['Control', 'Meta', 'Alt'])
  })
})

describe('on a touch screen the runner sends a click as a tap (R7, lane C2)', () => {
  const driver = playwrightCapabilities('chromium', 'linux')
  const instead = 'On a touch screen a click is a tap: give this target a screen with touch false, or leave the option out.'

  test("a tap keeps the click's point and the keys it holds", () => {
    assert.deepEqual(tapOf({ kind: 'click', locator: save, position: { x: 4, y: 2 }, modifiers: ['Shift'] }), { kind: 'tap', locator: save, position: { x: 4, y: 2 }, modifiers: ['Shift'] })
    assert.deepEqual(toldInput({ runnerLooks: true }, { kind: 'click', locator: save, position: { x: 4, y: 2 } }, true), { kind: 'tap', locator: save, position: { x: 4, y: 2 } })
    assert.deepEqual(toldInput({ runnerLooks: true }, { kind: 'click', locator: save }, true), { kind: 'tap', locator: save })
    assert.equal(tapRefusal(driver, { kind: 'click', locator: save, position: { x: 4, y: 2 }, modifiers: ['Shift'], button: 'left', clickCount: 1 }), undefined)
  })

  test('a click a tap cannot be, of two presses, another button or a delay, is refused by name', () => {
    const cases: readonly [PageCommand & { kind: 'click' }, string, string][] = [
      [{ kind: 'click', locator: save, method: 'dblclick', clickCount: 2 }, 'doubleClick', "send getByTestId('save').dblclick() on a touch screen, where a person taps"],
      [{ kind: 'click', locator: save, clickCount: 3 }, 'doubleClick', "send getByTestId('save').click({ clickCount: 3 }) on a touch screen, where a person taps"],
      [{ kind: 'click', locator: save, button: 'right' }, 'extra.mouseButton', "send getByTestId('save').click({ button: 'right' }) on a touch screen, which has no mouse buttons"],
      [{ kind: 'click', locator: save, delay: 100 }, 'extra.inputDelay', "send getByTestId('save').click({ delay: 100 }) on a touch screen, where a tap is not held"],
    ]
    for (const [command, capability, cannot] of cases) {
      const failure = tapRefusal(driver, command)
      assert.equal(failure?.class, 'unsupported')
      assert.equal(failure?.message, `Not supported: ${capability}\nThe Playwright driver on Chromium cannot ${cannot}.\n${instead}`)
      assert.equal(failure?.details?.['inputSent'], false)
    }
  })
})

describe('a report says a pointer step as the test wrote it', () => {
  const stamp = { schemaVersion: 1, runId: 'run-1', sequence: 4, time: '2026-11-30T10:00:00.000Z', elapsedMs: 120, origin: 'parent' } as const
  const scope = { testId: 'tests/board.retest.ts > moves a card', attemptId: 'attempt-1', session: 'page' }
  type Completed = Extract<ActionEvent, { type: 'action.completed' }>
  const event = (fields: Partial<Completed> & Pick<Completed, 'command'>): ActionEvent => ({ type: 'action.completed', ...stamp, ...scope, locator: save, durationMs: 30, ...fields })

  test('a click, a double click, a hover, a tap and a check with options are written out, and a plain click is left to its kind', () => {
    assert.equal(describeWrittenAction(event({ command: 'click' })), undefined)
    assert.equal(describeWrittenAction(event({ command: 'click', pointer: { method: 'dblclick', clickCount: 2 } })), "getByTestId('save').dblclick()")
    assert.equal(describeWrittenAction(event({ command: 'click', pointer: { button: 'right', position: { x: 4, y: 2 } } })), "getByTestId('save').click({ button: 'right', position: { x: 4, y: 2 } })")
    assert.equal(describeWrittenAction(event({ command: 'hover', pointer: { modifiers: ['Shift'] } })), "getByTestId('save').hover({ modifiers: ['Shift'] })")
    assert.equal(describeWrittenAction(event({ command: 'tap', pointer: { position: { x: 1, y: 1 } } })), "getByTestId('save').tap({ position: { x: 1, y: 1 } })")
    assert.equal(describeWrittenAction(event({ command: 'check', pointer: { position: { x: 1, y: 1 } } })), "getByTestId('save').check({ position: { x: 1, y: 1 } })")
    assert.equal(describeWrittenAction(event({ command: 'uncheck' })), "getByTestId('save').uncheck()")
    assert.deepEqual(actionNotes(event({ command: 'click', pointer: { clickCount: 2 } })), [])
  })
})
