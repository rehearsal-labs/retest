import type { OwnedPage } from '../../src/browser/contract.ts'
import type { FakePage } from '../support/fake-browser.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { testStatus } from '../../src/runner/outcome.ts'
import { scriptedApp, scriptedTest } from '../support/scripted-process.ts'

// R4 and SURFACE part 5: a driver whose own call ran past its time answers `timeout` with how far its input got. Input
// sent, or that may have been, leaves the outcome unknown, so the step is `outcome_unknown` and the test an `error`, never
// a failure of the app. One that sent nothing fails the step as a timeout, and so does one that says nothing of its
// input, as Retest's own drivers answer. A click that held keys says which may still be down (lane D3).

// The fake page, answering every click with a timeout whose input went as `inputSent` says.
function timingOut(inputSent: boolean, message: string): (page: FakePage) => OwnedPage {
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
      if (command.kind !== 'click') return page.execute(command, timeoutMs, signal, token)
      return { ok: false, failure: { class: 'timeout', message, details: { inputSent } } }
    },
  })
}

const sent = "Retest began to click getByTestId('save-task'), but the page did not confirm it within 1500 ms. It may or may not have taken effect. Shift may still be held down on the page's keyboard."

describe("a driver's timeout answer", () => {
  test('with input sent, the step is an unknown outcome and the test an error, its words and facts kept', async () => {
    const scripted = await scriptedTest({ wrap: timingOut(true, sent) })
    scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: { kind: 'click', locator: { by: 'testId', value: 'save-task' }, modifiers: ['Shift'] }, timeoutMs: 1500 })
    const answer = await scripted.process.answer(1)
    assert.ok(!answer.ok)
    assert.deepEqual(answer.failure, { class: 'outcome_unknown', message: sent, details: { inputSent: true } })
    assert.equal(testStatus(answer.failure), 'error')
    await scripted.finish()
  })

  test('with nothing sent, the step fails as a timeout', async () => {
    const message = "Could not click getByTestId('save-task') within 1500 ms: it kept moving."
    const scripted = await scriptedTest({ wrap: timingOut(false, message) })
    scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: { kind: 'click', locator: { by: 'testId', value: 'save-task' } }, timeoutMs: 1500 })
    const answer = await scripted.process.answer(1)
    assert.equal(answer.ok ? undefined : answer.failure.class, 'timeout')
    assert.equal(answer.ok ? undefined : testStatus(answer.failure), 'failed')
    await scripted.finish()
  })

  test("that says nothing of its input, as Retest's own drivers answer, stays a timeout", async () => {
    const message = 'click took longer than 1500 ms.'
    const scripted = await scriptedTest({
      wrap: (page) => ({ ...timingOut(false, message)(page), execute: async (command, timeoutMs, signal, token) => (command.kind === 'click' ? { ok: false, failure: { class: 'timeout', message } } : page.execute(command, timeoutMs, signal, token)) }),
    })
    scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: { kind: 'click', locator: { by: 'testId', value: 'save-task' } }, timeoutMs: 1500 })
    const answer = await scripted.process.answer(1)
    assert.deepEqual(answer.ok ? undefined : answer.failure, { class: 'timeout', message })
    await scripted.finish()
  })
})
