import type { Capability } from '../../src/driver/capabilities.ts'
import type { BrowserCommand, InputGuardFacts, OwnedPage } from '../../src/driver/contract.ts'
import type { CommandResult, Observation, PageCommand } from '../../src/protocol/commands.ts'
import type { ChildEvent, EventBody } from '../../src/protocol/events.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { LayoutLook, LayoutTarget } from '../../src/protocol/layout.ts'
import type { CheckRecord } from '../../src/protocol/locator-checks.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { LookingPage } from '../../src/runner/before-action.ts'
import type { SecretFillContext } from '../../src/runner/running-test.ts'
import type { FakePage } from '../support/fake-browser.ts'
import type { ScriptedTest } from '../support/scripted-process.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { capabilityNames, declareDriver } from '../../src/driver/capabilities.ts'
import { Deadline } from '../../src/protocol/deadline.ts'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { formatSessionId } from '../../src/protocol/evidence.ts'
import { failure, truncateText } from '../../src/protocol/failures.ts'
import { parse } from '../../src/protocol/schema.ts'
import { describeWait } from '../../src/reporters/failure-card.ts'
import { formatDuration } from '../../src/reporters/format.ts'
import { actionPhrase, awaitDocument, heldElements, inWholeTime, isStale, judgeLook, lookBeforeAction, sendAction, sendLooked, stillOpening, toldInput } from '../../src/runner/before-action.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { fakeBrowserCapabilities } from '../support/fake-browser.ts'
import { scriptedApp, scriptedTest } from '../support/scripted-process.ts'
import { stamp } from './reporters-fixtures.ts'

// ---------------------------------------------------------------------------
// Action events: press, select, check/uncheck, scroll, keyboard & pointer options
// ---------------------------------------------------------------------------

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

describe('the events of a select', () => {
  const country: LocatorRecipe = { by: 'testId', value: 'country' }
  const toppings: LocatorRecipe = { by: 'testId', value: 'toppings' }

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
  const rememberMe: LocatorRecipe = { by: 'testId', value: 'remember-me' }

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
  test('a key only the Playwright driver presses, and a delay, are refused by name on a driver that has neither, before the page sees them', async () => {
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
  const typingDriver = declareDriver({ driver: 'playwright', drives: 'chromium', who: 'A driver that types' }, [...fakeBrowserCapabilities, 'holdKeys', 'typeKeys', 'extra.everyKey'])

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
    ...fakeBrowserCapabilities,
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

  test('a driver that has no option of these refuses it by name before the page sees it, and a call without one goes as before', async () => {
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

describe('a secret fill', () => {
  test("names the app whose page takes it, so the run can hold an Electron app's window to secretOrigins alone", async () => {
    const seen: SecretFillContext[] = []
    const run = await scriptedTest({ fillSecret: async (_command, context) => { seen.push(context); return { ok: false, failure: { class: 'not_actionable', message: 'refused here' } } } })
    await run.command(1, { kind: 'fill', locator: { by: 'testId', value: 'task-title' }, value: { secret: 'password' } })
    await run.finish()
    assert.deepEqual(seen.map((context) => context.app), ['page'])
  })
})

describe('a table row on a web page', () => {
  const namedRow = { by: 'role', role: 'row', name: 'Grace Hopper grace@example.com Engineer 3' } as const

  test('a row found without a name or by its name, and a cell found by its name, reach the page (D163)', async () => {
    const seen: string[] = []
    const run = await scriptedTest({ fake: { onCommand: (sent) => seen.push(sent.kind) } })
    await run.command(1, { kind: 'observe', locator: { by: 'role', role: 'row' } })
    await run.command(2, { kind: 'observe', locator: { by: 'role', role: 'cell', name: 'Grace Hopper' } })
    await run.command(3, { kind: 'observe', locator: namedRow })
    await run.finish()
    assert.deepEqual(seen, ['observe', 'observe', 'observe'], 'the parent sent every look on')
  })
})

// ---------------------------------------------------------------------------
// Before-action look, staleness, pinned element identity, and R7 touch input
// ---------------------------------------------------------------------------

describe('before-action look and dispatch (lane C2)', () => {
  const save: LocatorRecipe = { by: 'testId', value: 'save' }
  const field: LocatorRecipe = { by: 'testId', value: 'field' }

  function seen(count: number, single: Partial<Observation> = {}): Observation {
    const one = count === 1
    return {
      count,
      visible: one ? (single.visible ?? true) : null,
      text: one ? 'Save' : null,
      value: null,
      checked: null,
      enabled: one ? (single.enabled ?? true) : null,
      items: Array.from({ length: count }, () => ({ text: 'Save', visible: true })),
      itemsTruncated: false,
      ...(single.emptyStep === undefined ? {} : { emptyStep: single.emptyStep }),
    }
  }

  type ScriptedLookingPage = LookingPage & { readonly sent: PageCommand[] }

  function fakePage(looks: readonly (Observation | CommandResult)[] | ((command: PageCommand) => Observation), options: { runnerLooks?: boolean; opening?: () => boolean } = {}): ScriptedLookingPage {
    const sent: PageCommand[] = []
    let index = 0
    const page: ScriptedLookingPage = {
      sent,
      ...(options.runnerLooks === false ? {} : { runnerLooks: true as const }),
      ...(options.opening === undefined ? {} : { openingDocument: options.opening }),
      execute: async (command) => {
        sent.push(command)
        const next = typeof looks === 'function' ? looks(command) : looks[Math.min(index, looks.length - 1)]
        index += 1
        if (next === undefined) throw new Error('the fake page has no look to give')
        return 'ok' in next ? next : { ok: true, kind: 'observe', observation: next }
      },
    }
    return page
  }

  function look(page: LookingPage, command: PageCommand, budgetMs = 400, touch = false): ReturnType<typeof lookBeforeAction> {
    return lookBeforeAction({ page, command, deadline: new Deadline(budgetMs), signal: new AbortController().signal, touch })
  }

  function changingPage(looks: readonly Observation[], answers: readonly CommandResult[]): ScriptedLookingPage & { readonly acted: PageCommand[] } {
    const sent: PageCommand[] = []
    const acted: PageCommand[] = []
    let looked = 0
    let answered = 0
    return {
      sent,
      acted,
      runnerLooks: true,
      execute: async (command) => {
        sent.push(command)
        if (command.kind === 'observe') {
          const observation = looks[Math.min(looked, looks.length - 1)]
          looked += 1
          if (observation === undefined) throw new Error('the fake page has no look to give')
          return { ok: true, kind: 'observe', observation }
        }
        acted.push(command)
        const answer = answers[Math.min(answered, answers.length - 1)]
        answered += 1
        if (answer === undefined) throw new Error('the fake page has no answer to give')
        return answer
      },
    }
  }

  const stale = (count: number): CommandResult => ({ ok: false, failure: { class: 'not_actionable', message: `getByTestId('save') matched ${count} elements as Retest came to act …`, details: { stale: true, count, inputSent: false } } })

  function identityPage(answers: readonly CommandResult[], looks: readonly Observation[] = [seen(1)]): LookingPage & { readonly keyedLooks: LocatorRecipe[]; readonly pinned: (readonly [BrowserCommand['kind'], string])[]; readonly unpinned: PageCommand[] } {
    const keyedLooks: LocatorRecipe[] = []
    const pinned: (readonly [BrowserCommand['kind'], string])[] = []
    const unpinned: PageCommand[] = []
    let answered = 0
    return {
      keyedLooks,
      pinned,
      unpinned,
      runnerLooks: true,
      lookToAct: async (recipe) => {
        keyedLooks.push(recipe)
        const observation = looks[Math.min(keyedLooks.length - 1, looks.length - 1)] ?? seen(1)
        return { result: { ok: true, kind: 'observe', observation }, keys: observation.count === 1 ? [`k${keyedLooks.length}`] : [] }
      },
      execute: async (command) => {
        unpinned.push(command)
        return command.kind === 'observe' ? { ok: true, kind: 'observe', observation: seen(1) } : { ok: true, kind: 'click' }
      },
      dispatchTo: async (command, key) => {
        pinned.push([command.kind, key])
        const answer = answers[Math.min(answered, answers.length - 1)]
        answered += 1
        if (answer === undefined) throw new Error('the fake page has no answer to give')
        return { result: answer, input: answer.ok ? 'sent' : 'not_sent' }
      },
    }
  }

  const moved: CommandResult = { ok: false, failure: { class: 'not_actionable', message: "Could not click getByTestId('save'): it finds another element than the one Retest was asked to act on, which the page moved or replaced, and Retest sent nothing to it.", details: { refused: 'moved', inputSent: false } } }

  describe('the look before an action', () => {
    test('passes at once on one match, having sent nothing but one look', async () => {
      const page = fakePage([seen(1)])
      assert.deepEqual(await look(page, { kind: 'click', locator: save }), { ok: true, looked: true })
      assert.deepEqual(page.sent, [{ kind: 'observe', locator: save }])
    })

    test('refuses several matches at once as ambiguous, in the words the drivers gave', async () => {
      const page = fakePage([seen(3)])
      assert.deepEqual(await look(page, { kind: 'click', locator: save }), {
        ok: false,
        failure: { class: 'ambiguous', message: "Could not click getByTestId('save'): it matches 3 elements, and a locator must match exactly one. Retest did not click any of them.", details: { count: 3 } },
      })
      assert.equal(page.sent.length, 1, 'one look, and no more')
    })

    test('looks again until one element matches, within the time', async () => {
      const page = fakePage([seen(0), seen(0), seen(1)])
      assert.deepEqual(await look(page, { kind: 'fill', locator: field, value: 'Ada' }), { ok: true, looked: true })
      assert.equal(page.sent.length, 3)
    })

    test('fails as not found once the time is up, naming the step that kept nothing', async () => {
      const page = fakePage([seen(0, { emptyStep: { step: 0, matched: 0 } })])
      const startedAt = performance.now()
      const looked = await look(page, { kind: 'hover', locator: save }, 150)
      assert.ok(performance.now() - startedAt >= 140, 'it looked for the whole time')
      assert.equal(looked.ok, false)
      assert.equal(looked.ok ? undefined : looked.failure.class, 'not_found')
      assert.match(looked.ok ? '' : looked.failure.message, /^Could not hover getByTestId\('save'\): no element matched within 150 ms\./)
      assert.deepEqual(looked.ok ? undefined : looked.failure.details, { waitedMs: 150 })
    })

    test("names the action in place of the look in a look's failure, as the page named it before", async () => {
      const held: CommandResult = { ok: false, failure: { class: 'not_actionable', message: "Retest could not read getByTestId('save'): the confirm dialog the test was given still holds the page. Answer it first with dialog.accept() or dialog.dismiss().", details: { dialog: 'confirm', inputSent: false } } }
      const looked = await look(fakePage([held]), { kind: 'click', locator: save })
      assert.equal(looked.ok ? undefined : looked.failure.message, "Retest could not click getByTestId('save'): the confirm dialog the test was given still holds the page. Answer it first with dialog.accept() or dialog.dismiss().")
      assert.deepEqual(looked.ok ? undefined : looked.failure.details, { dialog: 'confirm', inputSent: false })
    })

    test('a last look the time cuts short keeps what the looks before it saw', async () => {
      const late: CommandResult = { ok: false, failure: { class: 'timeout', message: "The page did not answer within 1 ms while Retest tried to read getByTestId('field').", details: { inputSent: false } } }
      let looks = 0
      const page = fakePage(() => {
        looks += 1
        return seen(1, { visible: false })
      })
      const startedAt = performance.now()
      const slow: LookingPage = { ...page, execute: async (command, timeoutMs, signal) => (performance.now() - startedAt >= 100 ? late : page.execute(command, timeoutMs, signal)) }
      const looked = await look(slow, { kind: 'press', locator: field, key: 'Enter' }, 120)
      assert.ok(looks > 0)
      assert.equal(looked.ok ? undefined : looked.failure.class, 'not_actionable')
      assert.equal(looked.ok ? undefined : looked.failure.details?.['rule'], 'R7')
    })

    test("a look whose own time runs out before the action's keeps what the looks before it saw, once the whole time is up", async () => {
      const late: CommandResult = { ok: false, failure: { class: 'timeout', message: "The page did not answer within 1 ms while Retest tried to read getByTestId('field').", details: { inputSent: false } } }
      const page = fakePage(() => seen(1, { visible: false }))
      const startedAt = performance.now()
      const early: LookingPage = { ...page, execute: async (command, timeoutMs, signal) => (performance.now() - startedAt >= 60 ? late : page.execute(command, timeoutMs, signal)) }
      const looked = await look(early, { kind: 'press', locator: field, key: 'Enter' }, 200)
      assert.equal(looked.ok ? undefined : looked.failure.class, 'not_actionable')
      assert.ok(performance.now() - startedAt >= 199, 'answered once the whole time was up')
    })

    test("gives a look's own failure back as it is, and sends nothing after it", async () => {
      const refused: CommandResult = { ok: false, failure: { class: 'usage', message: 'The page cannot read this CSS selector.' } }
      const page = fakePage([refused])
      assert.deepEqual(await look(page, { kind: 'click', locator: save }), refused)
      assert.equal(page.sent.length, 1)
    })

    test('names a drag end that matches several, or none, as the drivers did', async () => {
      const card: LocatorRecipe = { by: 'testId', value: 'card' }
      const column: LocatorRecipe = { by: 'testId', value: 'column' }
      const many = fakePage([seen(1), seen(2)])
      assert.deepEqual(await look(many, { kind: 'dragTo', locator: card, target: column }), {
        ok: false,
        failure: { class: 'ambiguous', message: "Could not drag getByTestId('card') to getByTestId('column'): getByTestId('column') matches 2 elements, and a locator must match exactly one. Retest did not drag.", details: { element: 'target', count: 2 } },
      })
      const none = fakePage((command) => (command.kind === 'observe' && command.locator === card ? seen(0) : seen(1)))
      const missing = await look(none, { kind: 'dragTo', locator: card, target: column }, 100)
      assert.deepEqual(missing, {
        ok: false,
        failure: { class: 'not_found', message: "Could not drag getByTestId('card') to getByTestId('column'): no element matched getByTestId('card') within 100 ms.", details: { element: 'source', waitedMs: 100 } },
      })
    })

    test('R7: holds a key until its element is visible and enabled, and fails naming the check with the rule once the time is up', async () => {
      const hidden = fakePage([seen(1, { visible: false })])
      assert.deepEqual(await look(hidden, { kind: 'press', locator: field, key: 'Enter' }, 120), {
        ok: false,
        failure: { class: 'not_actionable', message: "Refused: R7 real-input\nCould not press Enter on getByTestId('field') within 120 ms: it is not visible.\nWait until a person can see the element, or act on one they can see.", details: { check: 'visible', covering: null, waitedMs: 120, rule: 'R7' } },
      })
      const disabled = fakePage([seen(1, { enabled: false })])
      assert.deepEqual(await look(disabled, { kind: 'press', locator: field, key: 'Enter' }, 120), {
        ok: false,
        failure: { class: 'not_actionable', message: "Refused: R7 real-input\nCould not press Enter on getByTestId('field') within 120 ms: it is disabled.\nWait until the element is enabled, or check why the page keeps it disabled.", details: { check: 'enabled', covering: null, waitedMs: 120, rule: 'R7' } },
      })
      const later = fakePage([seen(1, { enabled: false }), seen(1)])
      assert.deepEqual(await look(later, { kind: 'press', locator: field, key: 'Enter' }), { ok: true, looked: true })
    })

    test('passes an action that names no element, and a page that looks for itself, without a look', async () => {
      const page = fakePage([seen(2)])
      assert.deepEqual(await look(page, { kind: 'press', key: 'Enter' }), { ok: true, looked: false })
      assert.deepEqual(await look(page, { kind: 'goto', url: '/' }), { ok: true, looked: false })
      const own = fakePage([seen(2)], { runnerLooks: false })
      assert.deepEqual(await look(own, { kind: 'click', locator: save }), { ok: true, looked: false })
      assert.deepEqual([...page.sent, ...own.sent], [])
    })

    test('sends no look while a document is on its way, and looks once it has arrived (C-054)', async () => {
      let opening = true
      const page = fakePage([seen(1)], { opening: () => opening })
      setTimeout(() => {
        opening = false
      }, 80)
      const startedAt = performance.now()
      assert.deepEqual(await look(page, { kind: 'click', locator: save }, 1000), { ok: true, looked: true })
      assert.ok(performance.now() - startedAt >= 70, 'it waited for the document')
      assert.equal(page.sent.length, 1)
    })

    test('a click on a page that emulates a touch screen is named as the tap it is (R7)', async () => {
      const page = fakePage([seen(2)])
      const looked = await look(page, { kind: 'click', locator: save }, 400, true)
      assert.match(looked.ok ? '' : looked.failure.message, /^Could not tap getByTestId\('save'\): .* Retest did not tap any of them\.$/)
    })
  })

  describe('what the look holds', () => {
    test('every action that names an element, and both ends of a drag', () => {
      assert.deepEqual(heldElements({ kind: 'select', locator: field, choices: [{ label: 'Red' }] }), [{ recipe: field }])
      assert.deepEqual(heldElements({ kind: 'scroll', x: 0, y: 100 }), [])
      assert.deepEqual(heldElements({ kind: 'setChooserFiles', chooser: 'chooser-1', files: [] }), [])
    })

    test("each action's phrase as the drivers worded it", () => {
      assert.equal(actionPhrase({ kind: 'select', locator: field, choices: [{ label: 'Red' }, { label: 'Blue' }], multiple: true }, false).described, "select ['Red', 'Blue'] in getByTestId('field')")
      assert.equal(actionPhrase({ kind: 'setInputFiles', locator: field, files: [] }, false).described, "set the files of getByTestId('field')")
      assert.equal(actionPhrase({ kind: 'press', locator: field, key: 'Shift+Tab' }, false).verb, 'press Shift+Tab on')
    })

    test('a judgement is a pure function of the look', () => {
      const command: PageCommand = { kind: 'check', locator: field }
      const phrase = actionPhrase(command, false)
      assert.equal(judgeLook({ command, phrase, held: [{ recipe: field }], observations: [seen(1, { enabled: false })], waitedMs: 10 }).kind, 'ready', 'R7 asks this of a key alone')
      assert.equal(judgeLook({ command, phrase, held: [{ recipe: field }], observations: [seen(0)], waitedMs: 10 }).kind, 'waiting')
    })
  })

  describe('the hold while a document is on its way', () => {
    test('ends when the time does, so the look is sent and says the page was still opening', async () => {
      const startedAt = performance.now()
      assert.equal(await awaitDocument({ openingDocument: () => true }, new Deadline(60), undefined), true)
      const tookMs = performance.now() - startedAt
      assert.ok(tookMs >= 55 && tookMs < 1000, `the hold took ${Math.round(tookMs)} ms`)
    })

    test("an action whose look the page held until its time ran out is refused in the drivers' words, with its whole time and nothing sent", async () => {
      const unread: Failure = { class: 'timeout', message: "Could not read getByTestId('field') within 1 ms: the page was still opening http://127.0.0.1:5/next, so Retest read nothing.", details: { check: 'navigation', url: 'http://127.0.0.1:5/next', waitedMs: 1 } }
      const page = fakePage([{ ok: false, failure: unread }], { opening: () => true })
      assert.deepEqual(await look(page, { kind: 'fill', locator: field, value: 'Ada' }, 80), {
        ok: false,
        failure: {
          class: 'not_actionable',
          message: "Could not fill getByTestId('field') within 80 ms: the page was still opening http://127.0.0.1:5/next, and Retest does not fill in a document about to be replaced.",
          details: { check: 'navigation', url: 'http://127.0.0.1:5/next', waitedMs: 80 },
        },
      })
      assert.equal(page.sent.length, 1, 'the one look the hold ended with, and no action')
      const upload: PageCommand = { kind: 'setInputFiles', locator: field, files: [] }
      assert.match(stillOpening(unread, { command: upload, phrase: actionPhrase(upload, false), touch: false, waitedMs: 80 })?.message ?? '', /, and Retest gives no files in a document about to be replaced\.$/)
      const tap: PageCommand = { kind: 'click', locator: save }
      assert.match(stillOpening(unread, { command: tap, phrase: actionPhrase(tap, true), touch: true, waitedMs: 80 })?.message ?? '', /^Could not tap getByTestId\('save'\) within 80 ms: .*, and Retest does not tap in a document/)
      assert.equal(stillOpening({ class: 'timeout', message: 'slow' }, { command: tap, phrase: actionPhrase(tap, false), touch: false, waitedMs: 80 }), undefined)
    })

    test('ends at once on a page that does not tell, and when its signal fires', async () => {
      const startedAt = performance.now()
      assert.equal(await awaitDocument({}, new Deadline(5000), undefined), false)
      const stop = new AbortController()
      stop.abort()
      await awaitDocument({ openingDocument: () => true }, new Deadline(5000), stop.signal)
      assert.ok(performance.now() - startedAt < 500)
    })
  })

  describe("the action's whole time in the page's answer", () => {
    test('a failure that names the time the page was handed names the whole time instead', () => {
      const handed: CommandResult = { ok: false, failure: { class: 'not_actionable', message: "Could not press Enter on getByTestId('plain') within 296 ms: it did not keep the keyboard focus.", details: { check: 'focused', covering: null, waitedMs: 296 } } }
      assert.deepEqual(inWholeTime(handed, 296, 300), {
        ok: false,
        failure: { class: 'not_actionable', message: "Could not press Enter on getByTestId('plain') within 300 ms: it did not keep the keyboard focus.", details: { check: 'focused', covering: null, waitedMs: 300 } },
      })
      const other: CommandResult = { ok: false, failure: { class: 'outcome_unknown', message: 'The browser was lost.' } }
      assert.equal(inWholeTime(other, 296, 300), other)
      const done: CommandResult = { ok: true, kind: 'click' }
      assert.equal(inWholeTime(done, 296, 300), done)
    })

    test('an action sent as the runner sends it is looked before, and goes with what is left of its time', async () => {
      const handed: number[] = []
      const page: LookingPage = {
        runnerLooks: true,
        execute: async (command, timeoutMs) => {
          if (command.kind === 'observe') return { ok: true, kind: 'observe', observation: seen(1) }
          handed.push(timeoutMs)
          return { ok: false, failure: { class: 'timeout', message: `The page did not answer within ${timeoutMs} ms while Retest tried to click getByTestId('save').`, details: { inputSent: false } } }
        },
      }
      const result = await sendAction(page, { kind: 'click', locator: save }, 300)
      assert.equal(handed.length, 1)
      assert.ok((handed[0] ?? 0) <= 300)
      assert.equal(result.ok ? undefined : result.failure.message, "The page did not answer within 300 ms while Retest tried to click getByTestId('save').")
    })
  })

  describe('an element that changed after the look (stale, lane C2)', () => {
    test('a stale answer with nothing sent is one; the same class with input sent, or with no stale fact, is not', () => {
      assert.equal(isStale(stale(2)), true)
      assert.equal(isStale({ ok: false, failure: { class: 'not_actionable', message: 'covered', details: { inputSent: false } } }), false)
      assert.equal(isStale({ ok: false, failure: { class: 'not_actionable', message: '…', details: { stale: true, inputSent: true } } }), false)
      assert.equal(isStale({ ok: true, kind: 'click' }), false)
    })

    test('the runner looks again and sends again when the page changed between its look and the hand-over', async () => {
      const page = changingPage([seen(1)], [stale(0), { ok: true, kind: 'click' }])
      const result = await sendAction(page, { kind: 'click', locator: save }, 400)
      assert.deepEqual(result, { ok: true, kind: 'click' })
      assert.equal(page.acted.length, 2, 'sent twice')
      assert.equal(page.sent.filter((command) => command.kind === 'observe').length, 2, 'looked before each send')
    })

    test('the look after a stale answer words what it found: several elements fail at once as ambiguous, and nothing more is sent', async () => {
      const page = changingPage([seen(1), seen(2)], [stale(2)])
      const result = await sendAction(page, { kind: 'click', locator: save }, 400)
      assert.equal(result.ok ? undefined : result.failure.class, 'ambiguous')
      assert.equal(result.ok ? undefined : result.failure.message, "Could not click getByTestId('save'): it matches 2 elements, and a locator must match exactly one. Retest did not click any of them.")
      assert.equal(page.acted.length, 1)
    })

    test('an element that changes at every hand-over until the time runs out fails as a timeout naming the action, with nothing sent', async () => {
      const page = changingPage([seen(1)], [stale(0)])
      const deadline = new Deadline(150)
      const result = await sendLooked({ page, command: { kind: 'click', locator: save }, deadline, signal: new AbortController().signal, touch: false }, (ms) => page.execute({ kind: 'click', locator: save }, ms))
      assert.equal(result.ok ? undefined : result.failure.class, 'timeout')
      assert.match(result.ok ? '' : result.failure.message, /^Could not click getByTestId\('save'\) within 150 ms: the element changed each time Retest came to act, so Retest sent nothing\.$/)
      assert.deepEqual(result.ok ? undefined : result.failure.details, { inputSent: false, waitedMs: 150 })
    })

    test("a page that answers out of time before the action's time is up is answered only once that time is up", async (t) => {
      const outOfTime: CommandResult = { ok: false, failure: { class: 'timeout', message: "Could not click getByTestId('save') within 59 ms: it is disabled.", details: { inputSent: false, waitedMs: 59 } } }
      const stillHidden: CommandResult = { ok: false, failure: { class: 'not_actionable', message: "Could not click getByTestId('save') within 59 ms: it is not visible.", details: { check: 'visible', waitedMs: 59, inputSent: false } } }
      for (const answer of [outOfTime, stillHidden]) {
        await t.test(answer.ok ? '' : answer.failure.class, async () => {
          const page = changingPage([seen(1)], [answer])
          const deadline = new Deadline(60)
          const result = await sendLooked({ page, command: { kind: 'click', locator: save }, deadline, signal: new AbortController().signal, touch: false }, (ms) => page.execute({ kind: 'click', locator: save }, ms))
          assert.equal(result.ok ? undefined : result.failure.class, answer.ok ? undefined : answer.failure.class)
          assert.equal(deadline.reached, true, 'the answer waited for the whole time')
        })
      }
    })

    test('a stale answer once the signal fired is given back as it is, and the runner looks no more', async () => {
      const page = changingPage([seen(1)], [stale(0)])
      const stop = new AbortController()
      stop.abort()
      const result = await sendLooked({ page, command: { kind: 'click', locator: save }, deadline: new Deadline(400), signal: stop.signal, touch: false }, (ms) => page.execute({ kind: 'click', locator: save }, ms))
      assert.deepEqual(result, stale(0))
      assert.equal(page.sent.filter((command) => command.kind === 'observe').length, 0)
    })
  })

  describe('the element the runner judged is the element the action reaches (review finding 7)', () => {
    test('the look is keyed, and the action goes pinned to the key of the element the look judged', async () => {
      const page = identityPage([{ ok: true, kind: 'click' }])
      assert.deepEqual(await sendAction(page, { kind: 'click', locator: save }, 400), { ok: true, kind: 'click' })
      assert.deepEqual(page.keyedLooks, [save])
      assert.deepEqual(page.pinned, [['click', 'k1']])
      assert.deepEqual(page.unpinned, [], 'nothing went unpinned')
    })

    test('an action whose element the page replaced after the look is looked at again, and pinned to what that look found', async () => {
      const page = identityPage([moved, { ok: true, kind: 'click' }])
      assert.deepEqual(await sendAction(page, { kind: 'click', locator: save }, 400), { ok: true, kind: 'click' })
      assert.deepEqual(page.pinned, [['click', 'k1'], ['click', 'k2']])
    })

    test('a drag is pinned to its source, and its target is looked at as before', async () => {
      const target: LocatorRecipe = { by: 'testId', value: 'column' }
      const page = identityPage([{ ok: true, kind: 'dragTo', through: 'mouse' }])
      assert.deepEqual(await sendAction(page, { kind: 'dragTo', locator: save, target }, 400), { ok: true, kind: 'dragTo', through: 'mouse' })
      assert.deepEqual(page.keyedLooks, [save])
      assert.deepEqual(page.unpinned, [{ kind: 'observe', locator: target }])
      assert.deepEqual(page.pinned, [['dragTo', 'k1']])
    })

    test('a stale or moved answer after the page heard Retest focus the element is final: the runner neither looks nor sends again', async () => {
      const focused: CommandResult = { ok: false, failure: { class: 'not_actionable', message: '… The page heard Retest focus the element once.', details: { refused: 'moved', inputSent: false, focusSent: true } } }
      assert.equal(isStale(moved), true)
      assert.equal(isStale(focused), false)
      assert.equal(isStale({ ok: false, failure: { class: 'not_actionable', message: '…', details: { stale: true, count: 2, inputSent: false, focusSent: true } } }), false)
      const page = identityPage([focused])
      const result = await sendAction(page, { kind: 'fill', locator: field, value: 'Ada' }, 400)
      assert.deepEqual(result, focused)
      assert.deepEqual(page.pinned, [['fill', 'k1']], 'sent once')
      assert.deepEqual(page.keyedLooks, [field], 'looked once')
    })
  })

  describe('the action as the runner tells the page to send it (R7, lane C2)', () => {
    const looking = { runnerLooks: true as const }
    test('on a touch screen a click is a tap, and a check or an uncheck taps', () => {
      assert.deepEqual(toldInput(looking, { kind: 'click', locator: save }, true), { kind: 'tap', locator: save })
      assert.deepEqual(toldInput(looking, { kind: 'check', locator: save }, true), { kind: 'check', locator: save, tap: true })
      assert.deepEqual(toldInput(looking, { kind: 'uncheck', locator: save }, true), { kind: 'uncheck', locator: save, tap: true })
    })

    test('without a touch screen, or on a page that looks for itself, every action goes as it is', () => {
      const click = { kind: 'click', locator: save } as const
      assert.equal(toldInput(looking, click, false), click)
      assert.equal(toldInput({}, click, true), click)
      const hover = { kind: 'hover', locator: save } as const
      assert.equal(toldInput(looking, hover, true), hover)
    })

    test('the runner sends the tap it decided, and the page hears a tap', async () => {
      const page = changingPage([seen(1)], [{ ok: true, kind: 'tap' }])
      assert.deepEqual(await sendAction(page, { kind: 'click', locator: save }, 400, { touch: true }), { ok: true, kind: 'tap' })
      assert.deepEqual(page.acted, [{ kind: 'tap', locator: save }])
    })
  })
})

// ---------------------------------------------------------------------------
// Driver capabilities & closed-list answer validation
// ---------------------------------------------------------------------------

describe('driver capabilities and closed-list answers', () => {
  const save: LocatorRecipe = { by: 'testId', value: 'save-task' }
  const declaresNothing = declareDriver({ driver: 'playwright', drives: 'chromium', who: 'The bare driver' }, [])

  const commands: readonly (readonly [PageCommand, Capability])[] = [
    [{ kind: 'goto', url: '/tasks' }, 'navigate'],
    [{ kind: 'reload' }, 'navigate'],
    [{ kind: 'goBack' }, 'navigate'],
    [{ kind: 'click', locator: save }, 'click'],
    [{ kind: 'tap', locator: save }, 'tap'],
    [{ kind: 'hover', locator: save }, 'hover'],
    [{ kind: 'fill', locator: save, value: 'Ada' }, 'fill'],
    [{ kind: 'press', locator: save, key: 'Enter' }, 'press'],
    [{ kind: 'select', locator: save, choices: [{ label: 'Canada' }] }, 'selectOption'],
    [{ kind: 'check', locator: save }, 'check'],
    [{ kind: 'uncheck', locator: save }, 'check'],
    [{ kind: 'scroll', x: 0, y: 60 }, 'scroll'],
    [{ kind: 'dragTo', locator: save, target: { by: 'testId', value: 'done' } }, 'dragTo'],
    [{ kind: 'swipe', direction: 'up' }, 'swipe'],
    [{ kind: 'nativeKeyboard', operation: 'dismiss' }, 'keyboard'],
    [{ kind: 'nativeAlert', operation: 'accept', button: 'OK' }, 'alerts'],
    [{ kind: 'observePage' }, 'address'],
    [{ kind: 'observeLayout' }, 'layout'],
    [{ kind: 'observeScreenshot', name: 'save', locator: save }, 'elementPicture'],
  ]

  test('a command whose capability the driver did not declare fails with the one error, and never reaches the driver', async () => {
    const scripted = await scriptedTest({ fake: { capabilities: declaresNothing } })
    for (const [index, [command, capability]] of commands.entries()) {
      const answer = await scripted.command(index + 1, command)
      assert.ok(!answer.ok, command.kind)
      assert.equal(answer.failure.class, 'unsupported', command.kind)
      assert.match(answer.failure.message, new RegExp(`^Not supported: ${capability}\\nThe bare driver cannot `), command.kind)
      assert.deepEqual(answer.failure.details, { capability, driver: 'playwright', drives: 'chromium', inputSent: false }, command.kind)
    }
    assert.deepEqual(scripted.page.browser.commands, [], 'no command reached the page')
    assert.deepEqual(scripted.page.commandTokens, [])
    const observed = (await scripted.finish()).observed ?? []
    assert.ok(observed.length > 0)
    assert.ok(observed.every((problem) => problem.class === 'unsupported'))
  })

  test('a locator inside a frame needs frames, and a secret needs secretFill, beside the action', async () => {
    const declared = declareDriver({ driver: 'playwright', drives: 'chromium', who: 'The frameless driver' }, capabilityNames.filter((capability) => capability !== 'frames' && capability !== 'secretFill'))
    const scripted = await scriptedTest({ fake: { capabilities: declared } })
    const framed = await scripted.command(1, { kind: 'click', locator: { ...save, frame: [{ by: 'css', selector: 'iframe' }] } })
    assert.equal(framed.ok ? undefined : framed.failure.details?.['capability'], 'frames')
    const secret = await scripted.command(2, { kind: 'fill', locator: save, value: { secret: 'password' } })
    assert.equal(secret.ok ? undefined : secret.failure.details?.['capability'], 'secretFill')
    assert.deepEqual(scripted.page.browser.commands, [])
    const clicked = await scripted.command(3, { kind: 'click', locator: save })
    assert.equal(clicked.ok, true, JSON.stringify(clicked))
    assert.equal(scripted.page.browser.commands.length, 1, 'a declared command reaches the page')
    await scripted.finish()
  })

  const faults: readonly (readonly [string, CommandResult])[] = [
    ['a check fails in the driver', { ok: false, failure: { class: 'check_failed', message: 'The page says no.' } }],
    ['the test errs in the driver', { ok: false, failure: { class: 'test_error', message: 'Something threw.' } }],
    ['it set something up mid-action', { ok: false, failure: { class: 'setup_failed', message: 'Could not set up a frame.' } }],
    ['it answers another command', { ok: true, kind: 'fill' }],
  ]

  for (const [why, answer] of faults) {
    test(`an answer outside the closed list is a fault of the driver, and the test ends as Retest's own: ${why}`, async () => {
      const scripted = await scriptedTest({ fake: { answer: (command) => (command.kind === 'click' ? answer : undefined) } })
      const clicked = await scripted.command(1, { kind: 'click', locator: save })
      assert.ok(!clicked.ok)
      assert.equal(clicked.failure.class, 'outcome_unknown')
      assert.match(clicked.failure.message, /^Retest cannot tell what happened to getByTestId\('save-task'\)\.click\(\): the fake browser answered .*which is not an answer a driver may give\. This is a fault of Retest, not of the app\.$/)
      assert.equal(clicked.failure.details?.['driverFault'], true)
      assert.equal(clicked.failure.details?.['answered'], answer.ok ? answer.kind : answer.failure.class)
      const observed = (await scripted.finish()).observed ?? []
      assert.deepEqual(observed.map((problem) => problem.class), ['outcome_unknown'])
    })
  }

  function resizingTo(answer: CommandResult): (page: OwnedPage) => OwnedPage {
    return (page) =>
      new Proxy(page, {
        get: (target, key) => {
          if (key === 'setViewportSize') return async () => answer
          const value: unknown = Reflect.get(target, key, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
  }

  test("setViewportSize's answer is read on the closed list: one that says another command was done is a fault of the driver", async () => {
    const scripted = await scriptedTest({ wrap: resizingTo({ ok: true, kind: 'click' }) })
    const resized = await scripted.command(1, { kind: 'setViewportSize', width: 412, height: 915 })
    assert.ok(!resized.ok)
    assert.equal(resized.failure.class, 'outcome_unknown')
    assert.deepEqual([resized.failure.details?.['driverFault'], resized.failure.details?.['answered']], [true, 'click'])
    const observed = (await scripted.finish()).observed ?? []
    assert.deepEqual(observed.map((problem) => problem.class), ['outcome_unknown'])
  })

  test("setViewportSize's answer on the closed list is kept as the driver gave it", async () => {
    const scripted = await scriptedTest({ wrap: resizingTo({ ok: true, kind: 'setViewportSize' }) })
    assert.deepEqual(await scripted.command(1, { kind: 'setViewportSize', width: 412, height: 915 }), { ok: true, kind: 'setViewportSize' })
    await scripted.finish()
  })

  test('an answer on the closed list is kept as the driver gave it', async () => {
    const covered: CommandResult = { ok: false, failure: { class: 'not_actionable', message: 'Something covers it.', details: { inputSent: false } } }
    const scripted = await scriptedTest({ fake: { answer: (command) => (command.kind === 'click' ? covered : undefined) } })
    assert.deepEqual(await scripted.command(1, { kind: 'click', locator: save }), covered)
    await scripted.finish()
  })
})

// ---------------------------------------------------------------------------
// Finding: newer locator forms, testIdAttribute, R9 CSS refusal, R1 secrets
// ---------------------------------------------------------------------------

describe('finding: locator forms, testIdAttribute, R9 and R1', () => {
  const finds = { capabilities: declareDriver({ driver: 'playwright', drives: 'chromium', who: 'The fake browser' }, [...fakeBrowserCapabilities, 'locatorForms']) }
  const listitem = { by: 'role', role: 'listitem' } as const
  const newer: [string, LocatorRecipe][] = [
    ['XPath', { by: 'xpath', selector: '//li' }],
    ['getByAltText()', { by: 'altText', text: 'Logo' }],
    ['getByTitle()', { by: 'title', text: 'Close' }],
    ["getByRole()'s level", { by: 'role', role: 'heading', level: 2 }],
    ['filter()', { by: 'filter', hasText: 'Milk', within: [listitem] }],
    ['and()', { by: 'and', locator: [{ by: 'title', text: 'Join' }], within: [{ by: 'role', role: 'button' }] }],
    ['or()', { by: 'or', locator: [{ by: 'text', text: 'Empty' }], within: [{ by: 'role', role: 'button' }] }],
    ['nth(1) after another choice', { by: 'pick', pick: 1, within: [{ by: 'css', selector: 'li', pick: 'first' }] }],
    ['a RegExp in getByTestId()', { by: 'testId', value: { pattern: '^task-', flags: '' } }],
    ['testIdAttribute', { by: 'testId', value: 'save', attribute: 'data-test' }],
  ]

  describe("a locator form Retest's own drivers do not find", () => {
    test('is refused by name before the page is asked, for a look and an action, and nothing is sent', async () => {
      const run = await scriptedTest()
      await run.command(1, { kind: 'goto', url: '/tasks' })
      let id = 2
      for (const [member, locator] of newer) {
        const look = await run.command(id++, { kind: 'observe', locator })
        const click = await run.command(id++, { kind: 'click', locator })
        for (const answer of [look, click]) {
          assert.ok(!answer.ok, member)
          assert.equal(answer.failure.class, 'unsupported', member)
          assert.equal(answer.failure.message, `Not supported: locatorForms\nThe fake browser cannot find with ${member}.\nFind the element by test id, role, label or text.`)
          assert.deepEqual(answer.failure.details, { finder: member, capability: 'locatorForms', driver: 'playwright', drives: 'chromium', inputSent: false })
        }
      }
      await run.finish()
      assert.deepEqual(run.page.browser.commands.map((command) => command.kind), ['goto'], 'no newer form reached the page')
    })

    test('reaches a page whose driver declares locatorForms', async () => {
      const run = await scriptedTest({ fake: finds })
      await run.command(1, { kind: 'goto', url: '/tasks' })
      let id = 2
      for (const [, locator] of newer) await run.command(id++, { kind: 'observe', locator })
      await run.finish()
      assert.deepEqual(
        run.page.browser.commands.filter((command) => command.kind === 'observe').map((command) => ('locator' in command ? command.locator : undefined)),
        newer.map(([, locator]) => locator),
      )
    })
  })

  describe("the config's test id attribute", () => {
    test('is written into each test id step of a look, held locators and choices included, before the page is asked', async () => {
      const run = await scriptedTest({ fake: finds, testIdAttribute: 'data-test' })
      await run.command(1, { kind: 'goto', url: '/tasks' })
      await run.command(2, { kind: 'observe', locator: { by: 'role', role: 'button', within: [{ by: 'testId', value: 'tasks' }] } })
      await run.command(3, { kind: 'observe', locator: { by: 'filter', has: [{ by: 'testId', value: { pattern: '^remove', flags: '' } }], within: [listitem] } })
      await run.finish()
      assert.deepEqual(
        run.page.browser.commands.filter((command) => command.kind === 'observe').map((command) => ('locator' in command ? command.locator : undefined)),
        [
          { by: 'role', role: 'button', within: [{ by: 'testId', value: 'tasks', attribute: 'data-test' }] },
          { by: 'filter', has: [{ by: 'testId', value: { pattern: '^remove', flags: '' }, attribute: 'data-test' }], within: [listitem] },
        ],
      )
    })

    test("is refused by name on Retest's own drivers, where a test id is data-testid, and nothing is sent", async () => {
      const run = await scriptedTest({ testIdAttribute: 'data-cy' })
      await run.command(1, { kind: 'goto', url: '/tasks' })
      const look = await run.command(2, { kind: 'observe', locator: { by: 'testId', value: 'save' } })
      await run.finish()
      assert.ok(!look.ok)
      assert.equal(look.failure.message, 'Not supported: locatorForms\nThe fake browser cannot find with testIdAttribute.\nFind the element by test id, role, label or text.')
      assert.deepEqual(run.page.browser.commands.map((command) => command.kind), ['goto'])
    })
  })

  describe('a CSS step Playwright would read as more than CSS', () => {
    test('is refused by name in the runner before the page is asked, on either kind of page', async () => {
      for (const fake of [{}, finds]) {
        const run = await scriptedTest({ fake })
        await run.command(1, { kind: 'goto', url: '/tasks' })
        const answers = []
        let id = 2
        for (const selector of ['_react=Checkout', '*retest-look=n', 'p:has-text("Saved")', 'button>>text=saved', '"Saved"', 'li:visible']) {
          answers.push([selector, await run.command(id++, { kind: 'observe', locator: { by: 'css', selector } })] as const)
        }
        answers.push(['xpath', await run.command(id++, { kind: 'observe', locator: { by: 'xpath', selector: '//p>>retest-look=n' } })] as const)
        await run.finish()
        for (const [selector, answer] of answers) {
          assert.ok(!answer.ok, selector)
          assert.equal(answer.failure.class, 'usage', selector)
          const partial = selector.includes(':has-text') || selector === '"Saved"'
          assert.match(answer.failure.message, partial ? /^Refused: R9 whole-text\nlocator\(\) takes a CSS or XPath selector, received / : /^locator\(\) takes a CSS or XPath selector, received /, selector)
          assert.equal(answer.failure.details?.['rule'], partial ? 'R9' : undefined, selector)
        }
        assert.deepEqual(run.page.browser.commands.map((command) => command.kind), ['goto'], 'no such string reached the page')
      }
    })
  })

  describe("a secret's value in a newer locator form", () => {
    test('is refused as usage before the page is asked, wherever the form holds it, and never quoted', async () => {
      const redactor = new Redactor()
      redactor.learn('password', 'hunter2-7391')
      const run = await scriptedTest({ redactor, fake: finds })
      await run.command(1, { kind: 'goto', url: '/tasks' })
      const held: LocatorRecipe[] = [
        { by: 'filter', hasText: 'hunter2-7391', within: [listitem] },
        { by: 'filter', hasNotText: 'hunter2-7391', within: [listitem] },
        { by: 'altText', text: 'hunter2-7391' },
        { by: 'title', text: ' hunter2-7391 ' },
        { by: 'role', role: 'button', description: 'hunter2-7391' },
        { by: 'xpath', selector: 'hunter2-7391' },
        { by: 'filter', has: [{ by: 'text', text: 'hunter2-7391' }], within: [listitem] },
        { by: 'and', locator: [{ by: 'title', text: 'hunter2-7391' }], within: [{ by: 'role', role: 'button' }] },
      ]
      let id = 2
      const answers = []
      for (const locator of held) answers.push(await run.command(id++, { kind: 'observe', locator }))
      await run.finish()
      for (const [index, answer] of answers.entries()) {
        assert.ok(!answer.ok, JSON.stringify(held[index]))
        assert.equal(answer.failure.class, 'usage', JSON.stringify(held[index]))
        assert.match(answer.failure.message, /holds the value of a secret/)
        assert.ok(!answer.failure.message.includes('unter2'), answer.failure.message)
      }
      assert.deepEqual(run.page.browser.commands.map((command) => command.kind), ['goto'])
    })
  })
})

// ---------------------------------------------------------------------------
// Input guard facts on action events (D28, D46, D127)
// ---------------------------------------------------------------------------

describe("the guard's facts on the step's record", () => {
  function guarded(facts: InputGuardFacts | undefined): (page: FakePage) => OwnedPage {
    const answers = new WeakSet<CommandResult>()
    return (page) => ({
      get url() {
        return page.url
      },
      readPage: page.readPage.bind(page),
      onNavigation: page.onNavigation.bind(page),
      captureState: page.captureState.bind(page),
      screenshot: page.screenshot.bind(page),
      dispose: page.dispose.bind(page),
      capabilities: page.capabilities,
      execute: async (command, timeoutMs, signal, token) => {
        const result = await page.execute(command, timeoutMs, signal, token)
        if (command.kind !== 'observe') answers.add(result)
        return result
      },
      inputGuardOf: (result) => (answers.has(result) ? facts : undefined),
    })
  }

  function actionOf(events: readonly { body: EventBody }[]): ActionBody {
    const found = events.map(({ body }) => body).find((body): body is ActionBody => body.type === 'action.completed' || body.type === 'action.failed')
    assert.ok(found !== undefined, 'the action was written')
    return found
  }

  const click = { kind: 'click', locator: { by: 'testId', value: 'save-task' } } as const

  test('a click the guard stopped twice before it landed says so in stoppedEvents, and the record reads as a v1 event', async () => {
    const scripted = await scriptedTest({ wrap: guarded({ stoppedEvents: 2, inPlace: true }) })
    scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: click, timeoutMs: 1000 })
    assert.equal((await scripted.process.answer(1)).ok, true)
    const event = actionOf(scripted.events)
    assert.deepEqual([event.type, event.stoppedEvents, event.unguarded], ['action.completed', 2, undefined])
    assert.equal(parse(retestEventSchema, { schemaVersion: 1, runId: 'run-1', sequence: 1, time: new Date().toISOString(), elapsedMs: 1, origin: 'parent', ...event }).ok, true)
    await scripted.finish()
  })

  test('input into a document with no guard in place says unguarded, and a guard that stopped nothing says nothing', async () => {
    const unguarded = await scriptedTest({ wrap: guarded({ stoppedEvents: 0, inPlace: false }) })
    unguarded.process.deliver({ type: 'command', ...unguarded.process.scope, id: 1, app: scriptedApp, command: click, timeoutMs: 1000 })
    await unguarded.process.answer(1)
    assert.deepEqual([actionOf(unguarded.events).stoppedEvents, actionOf(unguarded.events).unguarded], [undefined, true])
    await unguarded.finish()

    const quiet = await scriptedTest({ wrap: guarded({ stoppedEvents: 0, inPlace: true }) })
    quiet.process.deliver({ type: 'command', ...quiet.process.scope, id: 1, app: scriptedApp, command: click, timeoutMs: 1000 })
    await quiet.process.answer(1)
    const event = actionOf(quiet.events)
    assert.equal('stoppedEvents' in event || 'unguarded' in event || 'guardErased' in event, false)
    await quiet.finish()
  })

  test('input a guard judged after the page erased it says guardErased, and only input no guard judged is counted as unguarded', async () => {
    const erased = await scriptedTest({ wrap: guarded({ stoppedEvents: 0, inPlace: true, erased: true }) })
    erased.process.deliver({ type: 'command', ...erased.process.scope, id: 1, app: scriptedApp, command: click, timeoutMs: 1000 })
    await erased.process.answer(1)
    assert.deepEqual([actionOf(erased.events).guardErased, actionOf(erased.events).unguarded], [true, undefined])
    assert.equal(erased.running.unguardedSteps, 0)
    await erased.finish()

    const unguarded = await scriptedTest({ wrap: guarded({ stoppedEvents: 0, inPlace: false }) })
    for (const id of [1, 2]) {
      unguarded.process.deliver({ type: 'command', ...unguarded.process.scope, id, app: scriptedApp, command: click, timeoutMs: 1000 })
      await unguarded.process.answer(id)
    }
    assert.equal(unguarded.running.unguardedSteps, 2, 'each step no guard judged is counted')
    await unguarded.finish()
  })
})

// ---------------------------------------------------------------------------
// Layout looks & parent layout assertion judgement
// ---------------------------------------------------------------------------

describe('layout looks', () => {
  type Body<Type extends EventBody['type']> = Extract<EventBody, { type: Type }>

  const save: LocatorRecipe = { by: 'testId', value: 'save' }
  const help: LocatorRecipe = { by: 'testId', value: 'help' }

  function shown(left: number, top: number, right: number, bottom: number): LayoutTarget {
    const box = { left, top, right, bottom }
    return { count: 1, element: { shown: true, box, seen: box, field: false } }
  }

  function overlapping(command: Extract<BrowserCommand, { kind: 'observeLayout' }>): LayoutLook {
    const targets = [command.locator, command.other].flatMap((locator, index) => (locator === undefined ? [] : [index === 0 ? shown(0, 0, 100, 40) : shown(68, 8, 200, 40)]))
    return { viewport: { width: 768, height: 1024 }, edge: 768, documentWidth: 1024, hidesSideways: false, targets }
  }

  function bodies<Type extends EventBody['type']>(run: ScriptedTest, type: Type): Body<Type>[] {
    return run.events.map(({ body }) => body).filter((body): body is Body<Type> => body.type === type)
  }

  type Claim = { type?: 'assertion.passed' | 'assertion.failed'; locator?: LocatorRecipe; check: CheckRecord; observationId?: string; failure?: Failure }

  function claim(run: ScriptedTest, { type = 'assertion.passed', failure: claimed = failure('check_failed', 'It did not match.'), ...fields }: Claim): Extract<ChildEvent, { type: 'assertion.passed' | 'assertion.failed' }> {
    const reference = fields.observationId === undefined ? {} : { sessionId: formatSessionId(run.attemptId, scriptedApp) }
    const common = {
      testId: run.testId,
      attemptId: run.attemptId,
      session: scriptedApp,
      matcher: 'as the process pleases',
      expected: truncateText('what the process says'),
      actual: truncateText('what the process saw'),
      attempts: 2,
      durationMs: 5,
      layout: { viewport: { width: 1, height: 1 }, edge: 1, shared: { across: 999, down: 999 } },
      ...reference,
      ...fields,
    }
    return type === 'assertion.passed' ? { type, ...common } : { type, ...common, failure: claimed }
  }

  async function violated(run: ScriptedTest, pattern: RegExp): Promise<void> {
    const report = await run.report
    run.running.close()
    assert.equal(report.failure?.class, 'test_error')
    assert.match(report.failure?.message ?? '', pattern)
    assert.deepEqual([...bodies(run, 'assertion.passed'), ...bodies(run, 'assertion.failed')], [], 'no assertion is written')
  }

  test('a layout look is served with an id and its session, counted with the other looks, and writes no observation event and no action', async () => {
    const run = await scriptedTest({ fake: { layout: overlapping } })
    const look = await run.command(1, { kind: 'observeLayout', locator: save, other: help, check: true })
    await run.finish()
    assert.ok(look.ok && look.kind === 'observeLayout', JSON.stringify(look))
    assert.deepEqual([look.observationId, look.sessionId], ['o1', 'attempt1:page'])
    assert.deepEqual(bodies(run, 'observation'), [])
    assert.deepEqual(bodies(run, 'action.completed'), [])
  })

  test("a layout assertion is judged by the parent on the look it names, and records that look's measurement, not the process's", async () => {
    const run = await scriptedTest({ fake: { layout: overlapping } })
    await run.command(1, { kind: 'observeLayout', locator: save, other: help, check: true })
    await run.command(2, { kind: 'observeLayout', check: true })
    run.event(claim(run, { locator: save, check: { matcher: 'toOverlap', other: help }, observationId: 'o1' }))
    run.event(claim(run, { type: 'assertion.failed', locator: save, check: { matcher: 'toOverlap', other: help, not: true }, observationId: 'o1' }))
    run.event(claim(run, { check: { matcher: 'toScrollHorizontally' }, observationId: 'o2' }))
    run.event(claim(run, { type: 'assertion.failed', locator: save, check: { matcher: 'toOverlap', other: help, not: true }, observationId: 'o1', failure: failure('setup_failed', 'Something else.') }))
    await run.finish()
    const [checked, claimedOther] = bodies(run, 'assertion.failed')
    assert.equal(checked?.failure.message, 'It did not match.', "a check's own class keeps the process's words, which say how long it looked")
    assert.equal(claimedOther?.failure.class, 'check_failed', 'the parent saw the check fail, so no other class stands')
    assert.equal(claimedOther?.failure.message, "getByTestId('save') and getByTestId('help') overlap: they share 32 by 32 pixels at 768 pixels wide.")
    assert.equal(claimedOther?.failure.details?.['also'], 'setup_failed: Something else.')
    const written = [...bodies(run, 'assertion.passed'), ...bodies(run, 'assertion.failed')]
    assert.deepEqual(
      written.map((event) => [event.type, event.matcher, event.actual?.text, event.layout]),
      [
        ['assertion.passed', 'toOverlap', 'share 32 by 32 pixels at 768 pixels wide', { viewport: { width: 768, height: 1024 }, edge: 768, shared: { across: 32, down: 32 } }],
        ['assertion.passed', 'toScrollHorizontally', 'document 1024 pixels wide at 768 pixels wide', { viewport: { width: 768, height: 1024 }, edge: 768, documentWidth: 1024 }],
        ['assertion.failed', 'not.toOverlap', 'share 32 by 32 pixels at 768 pixels wide', { viewport: { width: 768, height: 1024 }, edge: 768, shared: { across: 32, down: 32 } }],
        ['assertion.failed', 'not.toOverlap', 'share 32 by 32 pixels at 768 pixels wide', { viewport: { width: 768, height: 1024 }, edge: 768, shared: { across: 32, down: 32 } }],
      ],
    )
    assert.deepEqual(bodies(run, 'assertion.passed').map((event) => event.judgedBy), ['parent', 'parent'])
  })

  test('a layout assertion that claims a pass the look it names does not show is a protocol violation', async () => {
    const run = await scriptedTest({ fake: { layout: overlapping } })
    await run.command(1, { kind: 'observeLayout', locator: save, other: help, check: true })
    run.event(claim(run, { locator: save, check: { matcher: 'toOverlap', other: help, not: true }, observationId: 'o1' }))
    await violated(run, /sent assertion\.passed for expect\(getByTestId\('save'\)\)\.not\.toOverlap\(\), which fails on o1, the look it named/)
  })

  test('a layout assertion must name a layout look that measured what its check needs', async () => {
    const otherElement = await scriptedTest({ fake: { layout: overlapping } })
    await otherElement.command(1, { kind: 'observeLayout', locator: save, other: save, check: true })
    otherElement.event(claim(otherElement, { locator: save, check: { matcher: 'toOverlap', other: help }, observationId: 'o1' }))
    await violated(otherElement, /named o1, a layout look on page, for expect\(getByTestId\('save'\)\)\.toOverlap\(\) on page, which measures something else/)
    const noWords = await scriptedTest({ fake: { layout: overlapping } })
    await noWords.command(1, { kind: 'observeLayout', locator: save, check: true })
    noWords.event(claim(noWords, { type: 'assertion.failed', locator: save, check: { matcher: 'toHaveClippedText' }, observationId: 'o1' }))
    await violated(noWords, /which measures something else/)
    const locatorLook = await scriptedTest({ fake: { layout: overlapping } })
    await locatorLook.command(1, { kind: 'observe', locator: { by: 'testId', value: 'task-title' } })
    locatorLook.event(claim(locatorLook, { check: { matcher: 'toScrollHorizontally' }, observationId: 'o1' }))
    await violated(locatorLook, /named o1, a look at getByTestId\('task-title'\) on page, for expect\(page\)\.toScrollHorizontally\(\)/)
  })

  test('a page layout check sent for a locator, and an element check sent without one, are protocol violations', async () => {
    const onLocator = await scriptedTest({ fake: { layout: overlapping } })
    onLocator.event(claim(onLocator, { type: 'assertion.failed', locator: save, check: { matcher: 'toScrollHorizontally' } }))
    await violated(onLocator, /sent assertion\.failed for getByTestId\('save'\) with toScrollHorizontally, a check of the page/)
    const without = await scriptedTest({ fake: { layout: overlapping } })
    without.event(claim(without, { type: 'assertion.failed', check: { matcher: 'toOverflowViewport', not: true } }))
    await violated(without, /sent assertion\.failed with not\.toOverflowViewport without the locator it measures/)
  })

  test('a layout look on a page that measures none fails as the page refused it, and a pass without a look is refused', async () => {
    const run = await scriptedTest()
    const look = await run.command(1, { kind: 'observeLayout', check: true })
    assert.equal(look.ok ? undefined : look.failure.class, 'unsupported')
    run.event(claim(run, { check: { matcher: 'toScrollHorizontally' } }))
    await violated(run, /sent assertion\.passed for expect\(page\)\.toScrollHorizontally\(\) without naming the look it rested on/)
  })

  test("the other element's locator is held to the same rules as the first: a secret's value in it is refused before the page is asked", async () => {
    const redactor = new Redactor()
    redactor.learn('password', 'hunter2-7391')
    const run = await scriptedTest({ redactor, fake: { layout: overlapping } })
    const look = await run.command(1, { kind: 'observeLayout', locator: save, other: { by: 'text', text: 'hunter2-7391' }, check: true })
    await run.finish()
    assert.equal(look.ok ? undefined : look.failure.class, 'usage')
    assert.match(look.ok ? '' : look.failure.message, /its locator's text holds the value of a secret/)
  })
})

// ---------------------------------------------------------------------------
// Per-call timeouts enforced by the parent
// ---------------------------------------------------------------------------

describe('a call that gives itself a timeout', () => {
  type ActionFailed = Extract<EventBody, { type: 'action.failed' }>
  const missing = { kind: 'click', locator: { by: 'testId', value: 'missing' } } as const

  function failedAction(events: readonly { body: EventBody }[]): ActionFailed {
    const found = events.map(({ body }) => body).find((body): body is ActionFailed => body.type === 'action.failed')
    assert.ok(found !== undefined, 'the action failed')
    return found
  }

  test('is held to it by the parent, whatever time the test process claims, and the event records what was applied', async () => {
    const scripted = await scriptedTest({ timeouts: { action: 5000, test: 10_000 } })
    const startedAt = performance.now()
    scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: missing, timeoutMs: 5000, callTimeoutMs: 300 })
    const answer = await scripted.process.answer(1)
    const tookMs = performance.now() - startedAt
    assert.equal(answer.ok, false)
    assert.equal(answer.ok ? undefined : answer.failure.message, "getByTestId('missing') matched no element in 300 ms.")
    assert.ok(tookMs < 3000, `the page was given 300 ms and answered after ${Math.round(tookMs)} ms, not the 5000 ms claimed`)
    const event = failedAction(scripted.events)
    assert.deepEqual([event.timeoutMs, event.callTimeoutMs], [300, 300])
    const [stamped] = stamp([event])
    assert.ok(stamped?.type === 'action.failed')
    assert.match(describeWait(stamped, formatDuration), /, limit 300 ms set by the call$/)
    await scripted.finish()
  })

  test('is given in full when it is longer than the action budget, and the event records it as the limit', async () => {
    const scripted = await scriptedTest({ timeouts: { action: 200, test: 10_000 } })
    const startedAt = performance.now()
    scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: missing, timeoutMs: 700, callTimeoutMs: 700 })
    const answer = await scripted.process.answer(1)
    const tookMs = performance.now() - startedAt
    assert.equal(answer.ok ? undefined : answer.failure.message, "getByTestId('missing') matched no element in 700 ms.")
    assert.ok(tookMs >= 690, `the page was given 700 ms and answered after ${Math.round(tookMs)} ms, not the 200 ms budget`)
    const event = failedAction(scripted.events)
    assert.deepEqual([event.timeoutMs, event.callTimeoutMs], [700, 700])
    const [stamped] = stamp([event])
    assert.ok(stamped?.type === 'action.failed')
    assert.match(describeWait(stamped, formatDuration), /, limit 700 ms set by the call$/)
    await scripted.finish()
  })

  test("is cut to the test's time left, and the card says the call's longer timeout was not the limit", async () => {
    const scripted = await scriptedTest({ timeouts: { action: 5000, test: 400 } })
    scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: missing, timeoutMs: 2000, callTimeoutMs: 2000 })
    const answer = await scripted.process.answer(1)
    assert.equal(answer.ok, false)
    const report = await scripted.report
    assert.equal(report.timedOut, true)
    await scripted.running.settle(3000)
    const event = failedAction(scripted.events)
    assert.equal(event.callTimeoutMs, 2000)
    assert.ok(event.timeoutMs !== undefined && event.timeoutMs > 0 && event.timeoutMs <= 400, `the parent gave the command ${event.timeoutMs} ms`)
    const [stamped] = stamp([event])
    assert.ok(stamped?.type === 'action.failed')
    const waited = describeWait(stamped, formatDuration)
    assert.match(waited, /, limit \d+ ms, shorter than the 2s the call asked for$/)
    assert.doesNotMatch(waited, /set by the call/)
    scripted.running.close()
  })

  test('a call that gives no timeout records none, and its card shows no limit of its own', async () => {
    const scripted = await scriptedTest({ timeouts: { action: 300 } })
    scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: missing, timeoutMs: 300 })
    await scripted.process.answer(1)
    const event = failedAction(scripted.events)
    assert.deepEqual([event.timeoutMs, event.callTimeoutMs], [undefined, undefined])
    const [stamped] = stamp([event])
    assert.ok(stamped?.type === 'action.failed')
    assert.match(describeWait(stamped, formatDuration), /^\d+ ms for click$/)
    await scripted.finish()
  })
})
