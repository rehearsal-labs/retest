import type { CommandResult } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { withInputSaid } from '../../src/driver/playwright/errors.ts'

// Lane G1 (conformance X1 on WebKit on macOS): a failed action's answer always says how far its input got, from the call
// when the failure's own words left it out, so a click the run stopped after its press is never recorded without it.

const stopped: CommandResult = { ok: false, failure: { class: 'interrupted', message: 'The run was stopped.' } }

test("a failed action's answer that says nothing of its input takes the call's", () => {
  assert.deepEqual(withInputSaid('click', stopped, 'unknown'), { ok: false, failure: { class: 'interrupted', message: 'The run was stopped.', details: { inputSent: true } } })
  assert.deepEqual(withInputSaid('click', stopped, 'sent'), { ok: false, failure: { class: 'interrupted', message: 'The run was stopped.', details: { inputSent: true } } })
  assert.deepEqual(withInputSaid('fill', stopped, 'not_sent'), { ok: false, failure: { class: 'interrupted', message: 'The run was stopped.', details: { inputSent: false } } })
})

test('an answer that already says, a look and a done action are left as they are', () => {
  const said: CommandResult = { ok: false, failure: { class: 'interrupted', message: 'The run was stopped.', details: { inputSent: false, check: 'visible' } } }
  assert.equal(withInputSaid('click', said, 'unknown'), said)
  assert.equal(withInputSaid('observe', stopped, 'unknown'), stopped)
  const done: CommandResult = { ok: true, kind: 'click' }
  assert.equal(withInputSaid('click', done, 'sent'), done)
})
