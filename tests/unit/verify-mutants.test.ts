import type { RequestResult, WriteRequest } from '../../src/driver/contract.ts'
import type { PageCommand } from '../../src/protocol/commands.ts'
import type { SourceLocation } from '../../src/protocol/failures.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AttemptMutation, mutantWaitMs } from '../../src/runner/mutants.ts'

const save: PageCommand = { kind: 'click', locator: { by: 'role', role: 'button', name: 'Save' } }
const dismiss: PageCommand = { kind: 'click', locator: { by: 'role', role: 'button', name: 'Dismiss' } }
const title: PageCommand = { kind: 'fill', locator: { by: 'label', text: 'Title' }, value: 'Milk' }
const look: PageCommand = { kind: 'observe', locator: { by: 'role', role: 'status' } }
const at = (line: number): SourceLocation => ({ file: 'tests/notes.retest.ts', line, column: 3 })
const keep = (text: string): string => text
const post: WriteRequest = { method: 'POST', origin: 'http://127.0.0.1:4173', path: '/api/tasks' }

test('skip-action takes the last input step before a page check, and skips it only at the same place on the same line', () => {
  const first = new AttemptMutation()
  first.skipped(title, at(4))
  first.skipped(save, at(5))
  first.passed(40, true)
  // An input step after the body's last page check, a check a hook made, and a key held down alone change nothing.
  first.skipped(title, at(7))
  first.passed(900, false)
  first.skipped({ kind: 'press', key: 'Shift', stroke: 'down' }, at(8))
  const { redact: _redact, ...facts } = first.facts(keep)
  assert.deepEqual(facts, { input: { position: 2, line: 'tests/notes.retest.ts:5', step: "getByRole('button', { name: 'Save' }).click()" }, longestWaitMs: 900, acted: false })

  // A look and a key let up are no input steps, so the mutant counts the same steps, and skips the second with what nothing changed answers.
  const mutant = { name: 'skip-action', position: 2, line: 'tests/notes.retest.ts:5', subject: 'fill', waitMs: 1000 } as const
  const skipping = new AttemptMutation(mutant)
  assert.equal(skipping.skipped(look, at(3)), undefined)
  assert.equal(skipping.skipped({ kind: 'press', key: 'Shift', stroke: 'up' }, at(3)), undefined)
  assert.equal(skipping.skipped(title, at(4)), undefined)
  assert.deepEqual(skipping.skipped(save, at(5)), { ok: true, kind: 'click' })
  assert.equal(skipping.skipped(save, at(5)), undefined)
  assert.equal(skipping.facts(keep).acted, true)
  assert.deepEqual(new AttemptMutation({ ...mutant, position: 1, line: 'tests/notes.retest.ts:9' }).skipped({ kind: 'check', locator: { by: 'label', text: 'Done' } }, at(9)), { ok: true, kind: 'check', changed: false })

  // A banner the first run never had puts its own step first: no step is at the first run's place on its line.
  const shifted = new AttemptMutation({ ...mutant, position: 1, line: 'tests/notes.retest.ts:6' })
  assert.equal(shifted.skipped(dismiss, at(5)), undefined)
  assert.equal(shifted.skipped(save, at(6)), undefined)
  assert.equal(shifted.facts(keep).acted, false)
})

test("network-fail takes the body's last write request no route of the test answered, and fails it only while the body runs", async () => {
  const told: ((request: WriteRequest, routed: () => boolean) => void)[] = []
  const page = {
    onWriteRequest: (listener: (request: WriteRequest, routed: () => boolean) => void): (() => void) => {
      told.push(listener)
      return () => undefined
    },
  }
  let body = false
  const first = new AttemptMutation()
  first.follow(new Map([['web', page]]), () => body)
  const hear = told[0]
  assert.ok(hear !== undefined)
  hear({ ...post, path: '/api/seed' }, () => false)
  body = true
  hear(post, () => false)
  hear({ ...post, method: 'DELETE', path: '/api/tasks/:id' }, () => true)
  assert.deepEqual(first.facts(keep).write, { app: 'web', request: post })

  const failing: (() => boolean)[] = []
  const failingPage = {
    failRequests: (_request: WriteRequest, fails: () => boolean): Promise<RequestResult> => {
      failing.push(fails)
      return Promise.resolve({ ok: true })
    },
  }
  const mutant = new AttemptMutation({ name: 'network-fail', app: 'web', request: post, subject: 'POST /api/tasks', waitMs: 1000 })
  let running = false
  // A mutant attempt keeps no write request, and fails its request only on the app it was made on.
  assert.deepEqual(mutant.follow(new Map([['web', page]]), () => running), [])
  assert.equal(mutant.failOn('admin', failingPage, 1000), undefined)
  assert.deepEqual(await mutant.failOn('web', failingPage, 1000), { ok: true })
  assert.equal(failing[0]?.(), false)
  assert.equal(mutant.facts(keep).acted, false)
  running = true
  assert.equal(failing[0]?.(), true)
  assert.equal(mutant.facts(keep).acted, true)
})

test("on a phone, whose page tells no request, network-fail has nothing to break, and skip-action skips a tap or a swipe as a browser's click", () => {
  const tap: PageCommand = { kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }
  const first = new AttemptMutation()
  assert.deepEqual(first.follow(new Map([['phone', {}]]), () => true), [])
  first.skipped({ kind: 'fill', locator: { by: 'testId', value: 'account-field' }, value: 'ada' }, at(4))
  first.skipped(tap, at(5))
  // A scroll sends the app no input, so it is no step.
  first.skipped({ kind: 'scroll', x: 0, y: 200 }, at(6))
  first.passed(1500, true)
  const { redact: _redact, ...facts } = first.facts(keep)
  // No write request, so verify answers network-fail not_applicable.
  assert.deepEqual(facts, { input: { position: 2, line: 'tests/notes.retest.ts:5', step: "getByTestId('sign-in-button').tap()" }, longestWaitMs: 1500, acted: false })

  const mutant = { name: 'skip-action', position: 2, line: 'tests/notes.retest.ts:5', subject: 'tap', waitMs: 4500 } as const
  // The check after the skipped tap fails: the mutant acted first, so the failure kills it.
  const killed = new AttemptMutation(mutant)
  killed.skipped({ kind: 'fill', locator: { by: 'testId', value: 'account-field' }, value: 'ada' }, at(4))
  assert.deepEqual(killed.skipped(tap, at(5)), { ok: true, kind: 'tap' })
  killed.failed(false)
  assert.deepEqual([killed.facts(keep).acted, killed.facts(keep).failedFirst], [true, undefined])
  // The check passes all the same: the mutant acted and nothing failed, so it survived.
  const survived = new AttemptMutation({ ...mutant, position: 1 })
  assert.deepEqual(survived.skipped({ kind: 'swipe', direction: 'up' }, at(5)), { ok: true, kind: 'swipe' })
  survived.passed(30, true)
  assert.deepEqual([survived.facts(keep).acted, survived.facts(keep).failedFirst], [true, undefined])
})

test('only a failure first seen after the mutant acted, in the body, can be its doing', () => {
  const mutant = { name: 'skip-action', position: 1, line: 'tests/notes.retest.ts:5', subject: 'fill', waitMs: 1000 } as const
  const ran = (steps: (boolean | 'skip')[]): string | undefined => {
    const attempt = new AttemptMutation(mutant)
    for (const step of steps) {
      if (step === 'skip') attempt.skipped(save, at(5))
      else attempt.failed(step)
    }
    return attempt.facts(keep).failedFirst
  }
  assert.equal(ran(['skip', false, true]), undefined)
  assert.equal(ran([false, 'skip']), 'before the mutant acted')
  assert.equal(ran(['skip', true, false]), 'in a hook')
})

test("a mutant's check wait is three times the first run's longest, within the configured wait and never under a second", () => {
  assert.equal(mutantWaitMs(5000, 120), 1000)
  assert.equal(mutantWaitMs(5000, 700), 2100)
  assert.equal(mutantWaitMs(5000, 4000), 5000)
  assert.equal(mutantWaitMs(500, 0), 1000)
})
