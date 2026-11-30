import type { OwnedPage } from '../../src/browser/contract.ts'
import type { EventBody } from '../../src/protocol/events.ts'
import type { FakePage } from '../support/fake-browser.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { scriptedApp, scriptedTest } from '../support/scripted-process.ts'

// D91 and R7: a driver that set a fill's value by script, R7's named exception for a date, time, range or colour field,
// says so in its answer, and the step's record carries it in `input: 'script'`. Any other action a driver says it did by
// script is no real input, and the runner fails it naming the rule.

type ActionEvent = Extract<EventBody, { type: 'action.completed' | 'action.failed' }>

// The fake page, answering every fill and click it does as done by script.
function byScript(page: FakePage): OwnedPage {
  return {
    get url() {
      return page.url
    },
    readPage: (queries, timeoutMs) => page.readPage(queries, timeoutMs),
    onNavigation: (listener) => page.onNavigation(listener),
    captureState: (timeoutMs) => page.captureState(timeoutMs),
    screenshot: (timeoutMs) => page.screenshot(timeoutMs),
    dispose: (timeoutMs) => page.dispose(timeoutMs),
    execute: async (command, timeoutMs, signal, token) => {
      const result = await page.execute(command, timeoutMs, signal, token)
      return result.ok && (result.kind === 'fill' || result.kind === 'click') ? { ...result, input: 'script' } : result
    },
  }
}

function actionsOf(events: readonly { body: EventBody }[]): ActionEvent[] {
  return events.map(({ body }) => body).filter((body): body is ActionEvent => body.type === 'action.completed' || body.type === 'action.failed')
}

describe('an action set by script', () => {
  test("a fill set by script is done, and its step says so in input: 'script'", async () => {
    const scripted = await scriptedTest({ wrap: byScript })
    scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: { kind: 'fill', locator: { by: 'testId', value: 'task-title' }, value: '2026-11-30' }, timeoutMs: 1000 })
    const answer = await scripted.process.answer(1)
    assert.equal(answer.ok, true)
    const [fill] = actionsOf(scripted.events)
    assert.deepEqual([fill?.type, fill?.command, fill?.input, fill?.valueLength], ['action.completed', 'fill', 'script', 10])
    await scripted.finish()
  })

  test('R7: a click a driver says it did by script fails as an unknown outcome naming the rule', async () => {
    const scripted = await scriptedTest({ wrap: byScript })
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
