import assert from 'node:assert/strict'
import { test } from 'node:test'
import { centreFailure } from '../../src/driver/playwright/actions-failures.ts'

// What a failure says of an element Playwright's wait found would not take a press, from Retest's look at its centre once
// the wait's time ran out. It says only what the look found (the door's whole-suite run on the Mac, 2 December): the
// element on top, named; no element there; a cover gone by the time Retest looked; or a look that gave no answer in its
// own time, as on a loaded machine, which never reads as "no element".

const action = "click getByRole('button', { name: 'Pay now' })"

test('an element on top is named, and a look that found none says no element is at its centre', () => {
  assert.deepEqual(centreFailure(action, { kind: 'covered', by: '<div id="cookies">' }, 10000), {
    class: 'not_actionable',
    message: `Could not ${action} within 10000 ms: another element, <div id="cookies">, covers its centre.`,
    details: { check: 'hit-target', covering: '<div id="cookies">', waitedMs: 10000 },
  })
  assert.deepEqual(centreFailure(action, { kind: 'nothing' }, 10000), {
    class: 'not_actionable',
    message: `Could not ${action} within 10000 ms: no element is at its centre.`,
    details: { check: 'hit-target', covering: null, waitedMs: 10000 },
  })
})

test('a look that gave no answer in time says Retest could not read which element takes the press, never that none is there', () => {
  assert.deepEqual(centreFailure(action, { kind: 'unread' }, 10000), {
    class: 'not_actionable',
    message: `Could not ${action} within 10000 ms: another element would take a press at its centre, and Retest could not read in time which.`,
    details: { check: 'hit-target', covering: null, centre: 'unread', waitedMs: 10000 },
  })
  const atPoint = centreFailure(action, { kind: 'unread' }, 10000, { at: { x: 4, y: 2 } })
  assert.equal(atPoint.message, `Could not ${action} within 10000 ms: another element would take a press at its point { x: 4, y: 2 }, and Retest could not read in time which.`)
  assert.deepEqual(atPoint.details, { check: 'hit-target', covering: null, centre: 'unread', waitedMs: 10000, atX: 4, atY: 2 })
  const source = centreFailure("drag getByTestId('card') to getByTestId('zone')", { kind: 'unread' }, 5000, { subject: { role: 'source', named: "getByTestId('card')" } })
  assert.equal(source.message, "Could not drag getByTestId('card') to getByTestId('zone') within 5000 ms: getByTestId('card'): another element would take a press at its centre, and Retest could not read in time which.")
  assert.equal(source.details?.['element'], 'source')
})

test('a cover gone by the time Retest looked is told as one, and a check the element failed first is told by its own words', () => {
  assert.equal(centreFailure(action, { kind: 'clear' }, 10000).message, `Could not ${action} within 10000 ms: another element would take a press at its centre until the time ran out, and was gone when Retest looked.`)
  assert.equal(centreFailure(action, { kind: 'clear' }, 10000).details?.['centre'], 'cleared')
  assert.equal(centreFailure(action, { kind: 'failed', check: 'attached' }, 10000).message, `Could not ${action} within 10000 ms: it was removed from the page while Retest checked it.`)
})
