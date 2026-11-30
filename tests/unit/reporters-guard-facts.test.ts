import type { ActionEvent } from '../../src/reporters/actions.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { actionNotes, describeActionCall } from '../../src/reporters/actions.ts'

// D28, D46, D127: what the guard on input did for an action, as a report says it beside the action.

const base = { type: 'action.completed', schemaVersion: 1, runId: 'run-1', sequence: 3, time: '2026-11-30T18:00:00.000Z', elapsedMs: 40, origin: 'parent', testId: 'tests/a.retest.ts > fills', attemptId: 'a1', durationMs: 12 } as const

test("an action's notes say how many input events the guard stopped, and that it went unguarded", () => {
  const held: ActionEvent = { ...base, command: 'click', locator: { by: 'testId', value: 'save' }, stoppedEvents: 2 }
  assert.deepEqual(actionNotes(held), ['the guard stopped 2 input events the page never heard'])
  const unguarded: ActionEvent = { ...base, command: 'fill', locator: { by: 'testId', value: 'field' }, valueLength: 3, unguarded: true }
  assert.deepEqual(actionNotes(unguarded), ["went unguarded: Retest's guard on input was not in place in the page"])
  assert.equal(describeActionCall(unguarded), "fill getByTestId('field')")
  const plain: ActionEvent = { ...base, command: 'click', locator: { by: 'testId', value: 'save' } }
  assert.deepEqual(actionNotes(plain), [])
})
