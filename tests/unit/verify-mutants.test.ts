import type { PageCommand } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AttemptMutation, mutantWaitMs } from '../../src/runner/mutants.ts'

const save: PageCommand = { kind: 'click', locator: { by: 'role', role: 'button', name: 'Save' } }
const title: PageCommand = { kind: 'fill', locator: { by: 'label', text: 'Title' }, value: 'Milk' }
const look: PageCommand = { kind: 'observe', locator: { by: 'role', role: 'status' } }
const keep = (text: string): string => text

test('the last input step with a page check after it is the one skip-action skips, by its position among the body\'s input steps', () => {
  const baseline = new AttemptMutation()
  assert.equal(baseline.skipped(title), undefined)
  assert.equal(baseline.skipped(save), undefined)
  baseline.checked(40, true)
  // An input step after the last check of the body, and a check a hook made, change nothing.
  baseline.skipped(title)
  baseline.checked(900, false)
  assert.deepEqual(baseline.facts(keep), { input: { position: 2, subject: "getByRole('button', { name: 'Save' }).click()" }, longestCheckMs: 900 })

  // A look is no input step, so the mutant counts the same steps and skips the second with what nothing changed answers.
  const mutant = new AttemptMutation({ name: 'skip-action', position: 2, subject: 'click', checkWaitMs: 1000 })
  assert.equal(mutant.skipped(look), undefined)
  assert.equal(mutant.skipped(title), undefined)
  assert.deepEqual(mutant.skipped(save), { ok: true, kind: 'click' })
  assert.equal(mutant.skipped(save), undefined)
  assert.deepEqual(new AttemptMutation({ name: 'skip-action', position: 1, subject: 'check', checkWaitMs: 1000 }).skipped({ kind: 'check', locator: { by: 'label', text: 'Done' } }), { ok: true, kind: 'check', changed: false })
})

test('the last write request is network-fail\'s, its subject redacted; with no check after an input, skip-action has nothing', () => {
  const attempt = new AttemptMutation()
  attempt.skipped(save)
  attempt.wrote({ method: 'POST', path: '/api/tasks' })
  attempt.wrote({ method: 'DELETE', path: '/api/tasks/s3cret' })
  assert.deepEqual(attempt.facts((text) => text.replaceAll('s3cret', '{{token}}')), {
    write: { request: { method: 'DELETE', path: '/api/tasks/s3cret' }, subject: 'DELETE /api/tasks/{{token}}' },
    longestCheckMs: 0,
  })
})

test('a mutant\'s check wait is three times the baseline\'s longest, within the configured wait and never under a second', () => {
  assert.equal(mutantWaitMs(5000, 120), 1000)
  assert.equal(mutantWaitMs(5000, 700), 2100)
  assert.equal(mutantWaitMs(5000, 4000), 5000)
  assert.equal(mutantWaitMs(500, 0), 1000)
})
