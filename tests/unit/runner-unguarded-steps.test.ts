import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { rebuildRecordedResult } from '../../src/store/rebuild-result.ts'
import { eventsOfType, runSupportFiles, testNamed } from '../support/run-harness.ts'

// A step whose input no guard on input judged is counted on its test's result and its test.finished, so a program that
// reads result.json sees it, and a result rebuilt from the events says the same. A step the guard judged after the page
// had erased it is not counted: the guard listened again and judged it.

describe('steps that went with no guard on input', () => {
  test('are counted on the result and on test.finished, and the rebuilt result says the same', async () => {
    const record = await runSupportFiles(['passing.retest.ts'], { fake: { guard: { stoppedEvents: 0, inPlace: false } } })
    const saved = testNamed(record.result, 'saves a task')
    assert.equal(saved.status, 'passed', JSON.stringify(saved.failure))
    assert.equal(saved.unguardedSteps, 2, 'the fill and the click went unguarded; the navigation sends no input')
    const finished = eventsOfType(record.events, 'test.finished').find((event) => event.testId === saved.testId)
    assert.equal(finished?.unguardedSteps, 2)
    assert.equal(testNamed(record.result, 'returns values from nested steps').unguardedSteps, undefined, 'a test that sent no input has none')
    assert.deepEqual(rebuildRecordedResult(record.events), record.written)
  })

  test('leave out a step the guard judged after the page erased it, which the step says apart', async () => {
    const record = await runSupportFiles(['passing.retest.ts'], { fake: { guard: { stoppedEvents: 0, inPlace: true, erased: true } } })
    const saved = testNamed(record.result, 'saves a task')
    assert.equal(saved.unguardedSteps, undefined)
    const steps = eventsOfType(record.events, 'action.completed').filter((event) => event.testId === saved.testId && (event.command === 'fill' || event.command === 'click'))
    assert.deepEqual(steps.map((event) => [event.command, event.guardErased, event.unguarded]), [['fill', true, undefined], ['click', true, undefined]])
  })
})
