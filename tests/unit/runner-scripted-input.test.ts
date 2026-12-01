import type { OwnedPage } from '../../src/browser/contract.ts'
import type { EventBody } from '../../src/protocol/events.ts'
import type { FakePage } from '../support/fake-browser.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { scriptedApp, scriptedTest } from '../support/scripted-process.ts'

// D91 and R7: a driver that set a fill's value by script, R7's named exception for a date, time, month, week, range or
// colour field, says so in its answer with the field's type, and the step's record carries it in `input: 'script'`. A
// fill of any other field, a fill that names no field, and any other action a driver says it did by script are no real
// input, and the runner fails each naming the rule (review finding 10).

type ActionEvent = Extract<EventBody, { type: 'action.completed' | 'action.failed' }>

// The fake page, answering every fill and click it does as done by script, a fill naming `field` as the field's type.
const byScript = (field: string | undefined) => (page: FakePage): OwnedPage => {
  return {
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
      if (!result.ok || (result.kind !== 'fill' && result.kind !== 'click')) return result
      return { ...result, input: 'script', ...(result.kind === 'fill' && field !== undefined ? { field } : {}) }
    },
  }
}

function actionsOf(events: readonly { body: EventBody }[]): ActionEvent[] {
  return events.map(({ body }) => body).filter((body): body is ActionEvent => body.type === 'action.completed' || body.type === 'action.failed')
}

describe('an action set by script', () => {
  test("a fill of a date field set by script is done, and its step says so in input: 'script'", async () => {
    const scripted = await scriptedTest({ wrap: byScript('date') })
    scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: { kind: 'fill', locator: { by: 'testId', value: 'task-title' }, value: '2026-11-30' }, timeoutMs: 1000 })
    const answer = await scripted.process.answer(1)
    assert.equal(answer.ok, true)
    const [fill] = actionsOf(scripted.events)
    assert.deepEqual([fill?.type, fill?.command, fill?.input, fill?.valueLength], ['action.completed', 'fill', 'script', 10])
    await scripted.finish()
  })

  for (const [field, words] of [
    ['text', 'into a field of type "text"'],
    [undefined, 'without saying what kind of field it set'],
  ] as const) {
    test(`R7: a fill a driver set by script ${words} fails as an unknown outcome naming the rule`, async () => {
      const scripted = await scriptedTest({ wrap: byScript(field) })
      scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: { kind: 'fill', locator: { by: 'testId', value: 'task-title' }, value: 'Release' }, timeoutMs: 1000 })
      const answer = await scripted.process.answer(1)
      assert.equal(answer.ok ? undefined : answer.failure.class, 'outcome_unknown')
      assert.deepEqual(answer.ok ? undefined : answer.failure.details, { rule: 'R7', input: 'script', ...(field === undefined ? {} : { field }) })
      const message = answer.ok ? '' : answer.failure.message
      assert.ok(message.startsWith("Refused: R7 real-input\nRetest's driver answered that it did getByTestId('task-title').fill("), message)
      assert.ok(message.includes(`) by script ${words}, and a script may set only a date, time, month, week, range or colour field.`), message)
      const [fill] = actionsOf(scripted.events)
      assert.deepEqual([fill?.type, fill?.input], ['action.failed', undefined], 'the record says nothing was set by script')
      await scripted.finish()
    })
  }

  test('R7: a click a driver says it did by script fails as an unknown outcome naming the rule', async () => {
    const scripted = await scriptedTest({ wrap: byScript(undefined) })
    scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: { kind: 'click', locator: { by: 'testId', value: 'save-task' } }, timeoutMs: 1000 })
    const answer = await scripted.process.answer(1)
    assert.equal(answer.ok ? undefined : answer.failure.class, 'outcome_unknown')
    assert.deepEqual(answer.ok ? undefined : answer.failure.details, { rule: 'R7', input: 'script' })
    const [click] = actionsOf(scripted.events)
    assert.equal(click?.type, 'action.failed')
    assert.equal(click?.input, undefined, 'the record says nothing was set by script')
    await scripted.finish()
  })
})
