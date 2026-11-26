import type { CommandResult } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { withInputSaid } from '../../src/driver/playwright/errors.ts'

// Lane G1 (conformance X1 on WebKit on macOS): the answer for an action its caller stopped always says how far its input
// got, from the call when the failure's own words left it out, so a click the run stopped after its press is never
// recorded without it. Any other answer says what it says.

const stopped: CommandResult = { ok: false, failure: { class: 'interrupted', message: 'The run was stopped.' } }

test("a stopped action's answer that says nothing of its input takes the call's", () => {
  assert.deepEqual(withInputSaid('click', stopped, { input: 'unknown', stopped: true }), { ok: false, failure: { class: 'interrupted', message: 'The run was stopped.', details: { inputSent: true } } })
  assert.deepEqual(withInputSaid('click', stopped, { input: 'sent', stopped: true }), { ok: false, failure: { class: 'interrupted', message: 'The run was stopped.', details: { inputSent: true } } })
  assert.deepEqual(withInputSaid('fill', stopped, { input: 'not_sent', stopped: true }), { ok: false, failure: { class: 'interrupted', message: 'The run was stopped.', details: { inputSent: false } } })
})

test('an answer that already says, one of an action nobody stopped, a look and a done action are left as they are', () => {
  const said: CommandResult = { ok: false, failure: { class: 'interrupted', message: 'The run was stopped.', details: { inputSent: false, check: 'visible' } } }
  assert.equal(withInputSaid('click', said, { input: 'unknown', stopped: true }), said)
  const covered: CommandResult = { ok: false, failure: { class: 'not_actionable', message: 'Covered.', details: { check: 'hit-target' } } }
  assert.equal(withInputSaid('click', covered, { input: 'not_sent', stopped: false }), covered)
  assert.equal(withInputSaid('observe', stopped, { input: 'unknown', stopped: true }), stopped)
  const done: CommandResult = { ok: true, kind: 'click' }
  assert.equal(withInputSaid('click', done, { input: 'sent', stopped: true }), done)
})
