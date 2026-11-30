import type { EventBody } from '../../src/protocol/events.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { retestChromiumCapabilities } from '../../src/browser/capabilities.ts'
import { declareDriver } from '../../src/driver/capabilities.ts'
import { scriptedTest } from '../support/scripted-process.ts'

type ActionBody = Extract<EventBody, { type: 'action.completed' | 'action.failed' }>

function actions(events: readonly { body: EventBody }[]): ActionBody[] {
  return events.flatMap(({ body }) => (body.type === 'action.completed' || body.type === 'action.failed' ? [body] : []))
}

describe('the events of a press', () => {
  test('a press on a locator records its key and its locator, and reaches the element', async () => {
    const run = await scriptedTest()
    const answer = await run.command(1, { kind: 'press', locator: { by: 'testId', value: 'task-title' }, key: 'Enter' })
    await run.finish()
    assert.deepEqual(answer, { ok: true, kind: 'press' })
    assert.deepEqual(run.page.pressed, [{ key: 'Enter', testId: 'task-title' }])
    const [pressed] = actions(run.events)
    assert.equal(pressed?.type, 'action.completed')
    assert.deepEqual([pressed?.command, pressed?.key, pressed?.locator, pressed?.session], ['press', 'Enter', { by: 'testId', value: 'task-title' }, 'page'])
  })

  test("a press on the page's keyboard records its key and no locator at all", async () => {
    const run = await scriptedTest()
    await run.command(1, { kind: 'press', key: 'Shift+Tab' })
    await run.finish()
    assert.deepEqual(run.page.pressed, [{ key: 'Shift+Tab' }])
    const [pressed] = actions(run.events)
    assert.equal(pressed?.key, 'Shift+Tab')
    assert.ok(pressed !== undefined && !('locator' in pressed), 'the event has no locator key, not even an undefined one')
  })

  test('a key the parent does not accept is refused before the page sees it, as usage or unsupported', async () => {
    const run = await scriptedTest()
    const misspelt = await run.command(1, { kind: 'press', locator: { by: 'testId', value: 'task-title' }, key: 'Entr' })
    const shortcut = await run.command(2, { kind: 'press', key: 'Ctrl+a' })
    await run.finish()
    assert.deepEqual([misspelt.ok ? undefined : misspelt.failure.class, shortcut.ok ? undefined : shortcut.failure.class], ['usage', 'usage'])
    assert.match(misspelt.ok ? '' : misspelt.failure.message, /press\(\) takes a named key/)
    assert.deepEqual(run.page.pressed, [])
    assert.ok(!run.page.browser.commands.some((command) => command.kind === 'press'), 'no press reached the page')
    const failed = actions(run.events)
    assert.deepEqual(
      failed.map((event) => [event.type, event.key, 'locator' in event]),
      [
        ['action.failed', 'Entr', true],
        ['action.failed', 'Ctrl+a', false],
      ],
    )
  })

  test('a press on an element that is not there fails as the page says', async () => {
    const run = await scriptedTest()
    const answer = await run.command(1, { kind: 'press', locator: { by: 'testId', value: 'nowhere' }, key: 'a' })
    await run.finish()
    assert.equal(answer.ok ? undefined : answer.failure.class, 'not_found')
    assert.deepEqual(actions(run.events).map((event) => [event.type, event.key]), [['action.failed', 'a']])
  })
})

const country: LocatorRecipe = { by: 'testId', value: 'country' }
const toppings: LocatorRecipe = { by: 'testId', value: 'toppings' }
const rememberMe: LocatorRecipe = { by: 'testId', value: 'remember-me' }

describe('the events of a select', () => {
  test('records the options as the test named them and that the choice changed, and never says a script made it', async () => {
    const run = await scriptedTest()
    await run.command(1, { kind: 'goto', url: '/' })
    const answer = await run.command(2, { kind: 'select', locator: country, choices: [{ label: 'France' }] })
    await run.finish()
    assert.deepEqual(answer.ok && answer.kind === 'select' ? answer.changed : undefined, true)
    assert.deepEqual(run.page.selects.get('country')?.selected, ['fr'])
    const [, selected] = actions(run.events)
    assert.equal(selected?.type, 'action.completed')
    assert.deepEqual(
      [selected?.command, selected?.locator, selected?.choices, selected?.changed, selected?.input, selected?.pageUrl],
      ['select', country, [{ label: 'France' }], true, undefined, 'http://127.0.0.1:4173/'],
    )
    assert.ok(selected !== undefined && !('multiple' in selected), 'one option on its own is no list')
  })

  test('a list says so, even of one, and a choice already made records that nothing changed', async () => {
    const run = await scriptedTest()
    await run.command(1, { kind: 'select', locator: toppings, choices: [{ label: 'Cheese' }, { value: 'basil' }], multiple: true })
    await run.command(2, { kind: 'select', locator: toppings, choices: [{ value: 'olives' }], multiple: true })
    await run.command(3, { kind: 'select', locator: country, choices: [{ value: 'ca' }] })
    await run.finish()
    assert.deepEqual(run.page.selects.get('toppings')?.selected, ['olives'])
    assert.deepEqual(
      actions(run.events).map((event) => [event.choices, event.multiple, event.changed, event.input]),
      [
        [[{ label: 'Cheese' }, { value: 'basil' }], true, true, undefined],
        [[{ value: 'olives' }], true, true, undefined],
        [[{ value: 'ca' }], undefined, false, undefined],
      ],
    )
  })

  test('a select that fails keeps its options, says nothing of a change, and does not say a script set anything', async () => {
    const run = await scriptedTest()
    const answer = await run.command(1, { kind: 'select', locator: country, choices: [{ label: 'Atlantis' }] })
    await run.finish()
    assert.equal(answer.ok ? undefined : answer.failure.class, 'not_found')
    const [failed] = actions(run.events)
    assert.deepEqual([failed?.type, failed?.choices], ['action.failed', [{ label: 'Atlantis' }]])
    assert.ok(failed !== undefined && !('changed' in failed) && !('input' in failed), 'nothing was set, by script or otherwise')
  })

  test('the parent refuses no option at all, and several that were not a list, before the page sees either', async () => {
    const run = await scriptedTest()
    const empty = await run.command(1, { kind: 'select', locator: toppings, choices: [], multiple: true })
    const unlisted = await run.command(2, { kind: 'select', locator: toppings, choices: [{ label: 'Cheese' }, { label: 'Basil' }] })
    await run.finish()
    assert.deepEqual(
      [empty, unlisted].map((answer) => (answer.ok ? undefined : answer.failure)),
      [
        { class: 'usage', message: 'select() needs at least one option, received an empty list.' },
        { class: 'usage', message: 'select() received 2 options that were not a list. Several options need a list.' },
      ],
    )
    assert.ok(!run.page.browser.commands.some((command) => command.kind === 'select'), 'no select reached the page')
    assert.deepEqual(run.page.selects.get('toppings')?.selected, [])
    assert.deepEqual(actions(run.events).map((event) => (event.type === 'action.failed' ? event.failure.class : event.type)), ['usage', 'usage'])
  })
})

describe('the events of check and uncheck', () => {
  test('a check records that it changed the control; the next finds it done, sends nothing, and says so', async () => {
    const run = await scriptedTest()
    await run.command(1, { kind: 'check', locator: rememberMe })
    await run.command(2, { kind: 'check', locator: rememberMe })
    await run.command(3, { kind: 'uncheck', locator: rememberMe })
    const radio = await run.command(4, { kind: 'uncheck', locator: { by: 'testId', value: 'plan-monthly' } })
    await run.finish()
    assert.deepEqual(run.page.ticked, [{ testId: 'remember-me', input: 'click' }, { testId: 'remember-me', input: 'click' }], 'the radio button was never clicked')
    assert.equal(radio.ok ? undefined : radio.failure.class, 'unsupported')
    assert.deepEqual(
      actions(run.events).map((event) => [event.type, event.command, event.changed]),
      [
        ['action.completed', 'check', true],
        ['action.completed', 'check', false],
        ['action.completed', 'uncheck', true],
        ['action.failed', 'uncheck', undefined],
      ],
    )
    assert.ok(actions(run.events).every((event) => !('via' in event) && !('touch' in event) && !('input' in event)))
  })

  test('a hidden control ticked through its own label says so, and one that ignores its one click says nothing of a change', async () => {
    const run = await scriptedTest()
    await run.command(1, { kind: 'check', locator: { by: 'testId', value: 'styled-terms' } })
    const stuck = await run.command(2, { kind: 'check', locator: { by: 'testId', value: 'sticky-box' } })
    await run.finish()
    assert.equal(stuck.ok ? undefined : stuck.failure.class, 'not_actionable')
    const [checked, failed] = actions(run.events)
    assert.deepEqual([checked?.command, checked?.changed, checked?.via], ['check', true, 'label'])
    assert.deepEqual(failed?.type === 'action.failed' ? failed.failure.details : undefined, { check: 'state', inputSent: true })
    assert.ok(failed !== undefined && !('changed' in failed) && !('via' in failed))
    assert.deepEqual(run.page.ticked.map((entry) => entry.testId), ['styled-terms', 'sticky-box'], 'the stuck box was clicked once')
  })

  test('on a touch screen a check taps, and each check event says so, done or not, and stays a check', async () => {
    const run = await scriptedTest({ touch: true })
    await run.command(1, { kind: 'check', locator: rememberMe })
    await run.command(2, { kind: 'uncheck', locator: { by: 'testId', value: 'nowhere' } })
    await run.finish()
    assert.deepEqual(run.page.ticked, [{ testId: 'remember-me', input: 'tap' }])
    assert.deepEqual(
      actions(run.events).map((event) => [event.type, event.command, event.touch]),
      [
        ['action.completed', 'check', true],
        ['action.failed', 'uncheck', true],
      ],
    )
  })
})

describe('the events of a scroll', () => {
  test('a scroll records its delta, on the page with no locator, or on an element', async () => {
    const run = await scriptedTest()
    await run.command(1, { kind: 'scroll', x: 0, y: 600 })
    await run.command(2, { kind: 'scroll', locator: { by: 'testId', value: 'terms' }, x: -40.5, y: 1200 })
    await run.finish()
    assert.deepEqual(run.page.scrolled, [{ x: 0, y: 600 }, { testId: 'terms', x: -40.5, y: 1200 }])
    const [page, element] = actions(run.events)
    assert.deepEqual([page?.command, page?.scroll, element?.command, element?.scroll, element?.locator], ['scroll', { x: 0, y: 600 }, 'scroll', { x: -40.5, y: 1200 }, { by: 'testId', value: 'terms' }])
    assert.ok(page !== undefined && !('locator' in page), "the page's scroll has no locator")
  })

  test('the parent refuses a scroll that moves nothing, before the page sees it', async () => {
    const run = await scriptedTest()
    const answer = await run.command(1, { kind: 'scroll', x: 0, y: 0 })
    await run.finish()
    assert.deepEqual(answer.ok ? undefined : answer.failure, { class: 'usage', message: 'scroll() takes x and y in CSS pixels, one of them other than 0, received { x: 0, y: 0 }.' })
    assert.deepEqual(run.page.scrolled, [])
    assert.ok(!run.page.browser.commands.some((command) => command.kind === 'scroll'))
    assert.deepEqual(actions(run.events).map((event) => [event.type, event.scroll]), [['action.failed', { x: 0, y: 0 }]])
  })
})

describe('every key Playwright names and a delay (lane D3, C-022)', () => {
  test("a key only the Playwright driver presses, and a delay, are refused by name on a driver that has neither, before the page sees them", async () => {
    const run = await scriptedTest()
    const key = await run.command(1, { kind: 'press', locator: { by: 'testId', value: 'task-title' }, key: 'F1' })
    const held = await run.command(2, { kind: 'press', key: 'Tab', delay: 50 })
    await run.finish()
    assert.deepEqual(key.ok ? undefined : [key.failure.class, key.failure.details?.['capability'], key.failure.message.split('\n')[1]], [
      'unsupported',
      'extra.everyKey',
      'The fake browser cannot press the keys Playwright names beyond its own, such as F1, Insert, KeyA or Shift+a.',
    ])
    assert.deepEqual(held.ok ? undefined : [held.failure.class, held.failure.details?.['capability']], ['unsupported', 'extra.inputDelay'])
    assert.deepEqual(run.page.pressed, [])
  })
})

describe('keys held, text typed and a value typed key by key (lane D3, C-023)', () => {
  const typingDriver = declareDriver({ driver: 'playwright', drives: 'chromium', who: 'A driver that types' }, [...retestChromiumCapabilities.capabilities, 'holdKeys', 'typeKeys', 'extra.everyKey'])

  test('a key held or let go records the key and how; text typed records its length and never its text', async () => {
    const run = await scriptedTest({ fake: { capabilities: typingDriver } })
    await run.command(1, { kind: 'press', key: 'Shift', stroke: 'down' })
    await run.command(2, { kind: 'press', key: 'Shift', stroke: 'up' })
    await run.command(3, { kind: 'press', key: 'secret-looking words', typed: 'keys' })
    await run.command(4, { kind: 'press', key: 'ü', typed: 'text' })
    await run.finish()
    const recorded = actions(run.events).map((event) => [event.command, event.key, event.stroke, event.typed, event.valueLength])
    assert.deepEqual(recorded, [
      ['press', 'Shift', 'down', undefined, undefined],
      ['press', 'Shift', 'up', undefined, undefined],
      ['press', undefined, undefined, 'keys', 20],
      ['press', undefined, undefined, 'text', 1],
    ])
    assert.ok(!JSON.stringify(run.events).includes('secret-looking words'), 'no event holds the typed text')
  })

  test('a driver with neither refuses a key held, text typed and a value typed key by key by name, before the page sees them', async () => {
    const run = await scriptedTest()
    const held = await run.command(1, { kind: 'press', key: 'Shift', stroke: 'down' })
    const typed = await run.command(2, { kind: 'press', key: 'Ada', typed: 'keys' })
    const sequential = await run.command(3, { kind: 'fill', locator: { by: 'testId', value: 'task-title' }, value: 'Ada', sequentially: true })
    await run.finish()
    const capability = (answer: typeof held): unknown => (answer.ok ? undefined : [answer.failure.class, answer.failure.details?.['capability']])
    assert.deepEqual([capability(held), capability(typed), capability(sequential)], [['unsupported', 'extra.everyKey'], ['unsupported', 'typeKeys'], ['unsupported', 'typeKeys']])
    assert.deepEqual(run.page.pressed, [])
    assert.ok(!run.page.browser.commands.some((command) => command.kind === 'fill'), 'no fill reached the page')
    assert.deepEqual(actions(run.events).map((event) => event.sequentially), [undefined, undefined, true])
  })

  test('the parent refuses a key held with modifiers or a delay, and one on an element, before the page sees it', async () => {
    const run = await scriptedTest({ fake: { capabilities: typingDriver } })
    const chord = await run.command(1, { kind: 'press', key: 'Shift+a', stroke: 'down' })
    const delayed = await run.command(2, { kind: 'press', key: 'Shift', stroke: 'up', delay: 10 })
    const located = await run.command(3, { kind: 'press', locator: { by: 'testId', value: 'task-title' }, key: 'Shift', stroke: 'down' })
    await run.finish()
    assert.deepEqual([chord, delayed, located].map((answer) => (answer.ok ? undefined : answer.failure.message)), [
      'keyboard.down() takes one key of a US keyboard, such as Shift, ArrowDown or KeyA, received "Shift+a".',
      'keyboard.up() takes no delay: the key stays down until keyboard.up().',
      "keyboard.down() goes to the page's keyboard and names no element.",
    ])
    assert.deepEqual(run.page.pressed, [])
  })
})

describe('the events of a pointer action with options (lane D3)', () => {
  const pointerDriver = declareDriver({ driver: 'playwright', drives: 'chromium', who: 'A driver with the pointer options' }, [
    ...retestChromiumCapabilities.capabilities,
    'doubleClick',
    'clickAt',
    'extra.mouseButton',
    'extra.clickModifiers',
    'extra.inputDelay',
  ])
  const save: LocatorRecipe = { by: 'testId', value: 'save-task' }

  test('a click, a double click and a check record the options the test gave, and a plain click records none', async () => {
    const run = await scriptedTest({ fake: { capabilities: pointerDriver } })
    await run.command(1, { kind: 'click', locator: save })
    await run.command(2, { kind: 'click', locator: save, method: 'dblclick', clickCount: 2 })
    await run.command(3, { kind: 'click', locator: save, button: 'right', modifiers: ['Shift'], position: { x: 4, y: 2 }, delay: 20 })
    await run.command(4, { kind: 'check', locator: { by: 'testId', value: 'remember-me' }, position: { x: 2, y: 2 } })
    await run.finish()
    assert.deepEqual(
      actions(run.events).map((event) => [event.type, event.command, event.pointer]),
      [
        ['action.completed', 'click', undefined],
        ['action.completed', 'click', { clickCount: 2, method: 'dblclick' }],
        ['action.completed', 'click', { button: 'right', modifiers: ['Shift'], position: { x: 4, y: 2 }, delay: 20 }],
        ['action.completed', 'check', { position: { x: 2, y: 2 } }],
      ],
    )
    assert.ok(!('pointer' in (actions(run.events)[0] ?? {})), 'a plain click has no pointer key, not even an undefined one')
  })

  test("a driver that has no option of these refuses it by name before the page sees it, and a call without one goes as before", async () => {
    const run = await scriptedTest()
    const twice = await run.command(1, { kind: 'click', locator: save, method: 'dblclick', clickCount: 2 })
    const right = await run.command(2, { kind: 'click', locator: save, button: 'right' })
    const pointed = await run.command(3, { kind: 'check', locator: { by: 'testId', value: 'remember-me' }, position: { x: 1, y: 1 } })
    const plain = await run.command(4, { kind: 'click', locator: save })
    await run.finish()
    const refusal = (answer: typeof twice): unknown => (answer.ok ? undefined : [answer.failure.class, answer.failure.details?.['capability'], answer.failure.message.split('\n')[1]])
    assert.deepEqual(refusal(twice), ['unsupported', 'doubleClick', 'The fake browser cannot double-click.'])
    assert.deepEqual(refusal(right), ['unsupported', 'extra.mouseButton', 'The fake browser cannot press the right or the middle mouse button.'])
    assert.deepEqual(refusal(pointed), ['unsupported', 'clickAt', 'The fake browser cannot click at a point of an element.'])
    assert.equal(plain.ok, true)
    assert.equal(run.page.clicks, 1, 'only the plain click reached the page')
    assert.deepEqual(run.page.ticked, [], 'the check at a point never reached the page')
  })
})
