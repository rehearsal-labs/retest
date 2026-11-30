import type { CommandResult, PageCommand } from '../../src/protocol/commands.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answerOf, driverAnswers, driverFault, inputSaid, lookAnswers } from '../../src/driver/answers.ts'
import { playwrightCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { isOurs } from '../../src/runner/outcome.ts'

const save = { by: 'testId', value: 'save' } as const
const click: PageCommand = { kind: 'click', locator: save }
const goto: PageCommand = { kind: 'goto', url: '/tasks' }

function failed(failure: Failure): CommandResult {
  return { ok: false, failure }
}

test('the closed list holds the nine answers part 5 names and three the look gives until the runner looks', () => {
  assert.deepEqual([...driverAnswers], ['done', 'stale', 'not_actionable', 'page_opened', 'navigation_failed', 'may_have_arrived', 'lost', 'timeout', 'cancelled', 'unsupported'])
  assert.deepEqual([...lookAnswers], ['not_found', 'ambiguous', 'usage'])
})

test("each driver answer is read as one of the list, with how far its input got", () => {
  const cases: readonly [PageCommand, CommandResult, ReturnType<typeof answerOf>][] = [
    [click, { ok: true, kind: 'click' }, { answer: 'done', input: 'sent' }],
    [click, { ok: true, kind: 'tap' }, { answer: 'done', input: 'sent' }],
    [click, failed({ class: 'not_actionable', message: 'covered', details: { inputSent: false } }), { answer: 'not_actionable', input: 'not_sent' }],
    [click, failed({ class: 'not_actionable', message: 'moved', details: { refused: 'moved', inputSent: false } }), { answer: 'stale', input: 'not_sent' }],
    [click, failed({ class: 'not_actionable', message: 'a confirm', details: { dialog: 'confirm', inputSent: true } }), { answer: 'page_opened', input: 'unknown' }],
    [click, failed({ class: 'not_actionable', message: 'a picker', details: { picker: 'file', inputSent: false } }), { answer: 'page_opened', input: 'not_sent' }],
    [goto, failed({ class: 'not_actionable', message: 'net::ERR', details: { url: '/tasks', errorText: 'net::ERR_CONNECTION_REFUSED' } }), { answer: 'navigation_failed', input: 'sent' }],
    [goto, failed({ class: 'setup_failed', message: 'the proxy failed', details: { proxy: 'http://127.0.0.1:9' } }), { answer: 'navigation_failed', input: 'sent' }],
    [click, failed({ class: 'outcome_unknown', message: 'lost after' }), { answer: 'may_have_arrived', input: 'unknown' }],
    [click, failed({ class: 'session_lost', message: 'lost before' }), { answer: 'lost', input: 'not_sent' }],
    [click, failed({ class: 'timeout', message: 'slow', details: { inputSent: true } }), { answer: 'timeout', input: 'unknown' }],
    [click, failed({ class: 'timeout', message: 'slow', details: { inputSent: false } }), { answer: 'timeout', input: 'not_sent' }],
    [click, failed({ class: 'timeout', message: 'slow' }), { answer: 'timeout', input: 'unknown' }],
    [click, failed({ class: 'interrupted', message: 'stopped', details: { inputSent: 'sent' } }), { answer: 'cancelled', input: 'sent' }],
    [click, failed({ class: 'unsupported', message: 'Not supported: click' }), { answer: 'unsupported', input: 'not_sent' }],
    [click, failed({ class: 'not_found', message: 'none' }), { answer: 'not_found', input: 'not_sent' }],
    [click, failed({ class: 'ambiguous', message: 'two' }), { answer: 'ambiguous', input: 'not_sent' }],
    [click, failed({ class: 'usage', message: 'a selector the page cannot read' }), { answer: 'usage', input: 'not_sent' }],
  ]
  for (const [command, result, expected] of cases) assert.deepEqual(answerOf(command, result, { stopped: false }), expected, JSON.stringify(result))
})

test('after the runner looked, no match and several matches are the runner\'s to say, and a driver that says them is at fault (lane C2)', () => {
  const looked = { stopped: false, lookedFirst: true }
  assert.deepEqual(answerOf(click, failed({ class: 'not_found', message: 'none' }), looked), { answer: 'fault', answered: 'not_found' })
  assert.deepEqual(answerOf(click, failed({ class: 'ambiguous', message: 'two' }), looked), { answer: 'fault', answered: 'ambiguous' })
  const changed = failed({ class: 'not_actionable', message: 'matched 2 elements as Retest came to act', details: { stale: true, count: 2, inputSent: false } })
  assert.deepEqual(answerOf(click, changed, looked), { answer: 'stale', input: 'not_sent' })
  // What the element holds stays the driver's to read: a select's option, and a request the element cannot take.
  const select: PageCommand = { kind: 'select', locator: save, choices: [{ label: 'Two' }] }
  assert.deepEqual(answerOf(select, failed({ class: 'not_found', message: 'no option', details: { choice: 'Two' } }), looked), { answer: 'not_found', input: 'not_sent' })
  assert.deepEqual(answerOf(select, failed({ class: 'ambiguous', message: 'two options', details: { choice: 'Two' } }), looked), { answer: 'ambiguous', input: 'not_sent' })
  assert.deepEqual(answerOf(click, failed({ class: 'usage', message: 'two files for one' }), looked), { answer: 'usage', input: 'not_sent' })
})

test('a command the runner stopped answers cancelled, whatever class its stop gave it', () => {
  const stopped = failed({ class: 'check_failed', message: 'Another check failed. Retest stopped before it could click.', details: { inputSent: false } })
  assert.deepEqual(answerOf(click, stopped, { stopped: true }), { answer: 'cancelled', input: 'not_sent' })
})

test('the driver saying how far its input got wins over what the answer implies', () => {
  assert.deepEqual(answerOf(click, failed({ class: 'outcome_unknown', message: 'lost' }), { stopped: false, input: 'sent' }), { answer: 'may_have_arrived', input: 'sent' })
  assert.deepEqual(answerOf({ kind: 'observe', locator: save }, { ok: true, kind: 'observe', observation: { count: 0, visible: null, text: null, value: null, checked: null, enabled: null, items: [], itemsTruncated: false } }, { stopped: false, input: 'not_sent' }), { answer: 'done', input: 'not_sent' })
})

test('an answer outside the list is a fault of the driver', () => {
  for (const kind of ['check_failed', 'host_check_failed', 'no_assertions', 'not_awaited', 'test_error', 'evidence_incomplete', 'concurrent_commands'] as const) {
    assert.deepEqual(answerOf(click, failed({ class: kind, message: '…' }), { stopped: false }), { answer: 'fault', answered: kind })
  }
  assert.deepEqual(answerOf(click, failed({ class: 'setup_failed', message: 'a frame of another site' }), { stopped: false }), { answer: 'fault', answered: 'setup_failed' })
  assert.deepEqual(answerOf(click, { ok: true, kind: 'fill' }, { stopped: false }), { answer: 'fault', answered: 'another_command' })
})

test("a driver's fault ends the test as Retest's own, unknown, with the driver's own failure after it", () => {
  const driver = playwrightCapabilities('webkit', 'linux')
  const fault = driverFault("click getByTestId('save')", failed({ class: 'check_failed', message: 'The page says no.' }), driver)
  assert.equal(fault.class, 'outcome_unknown')
  assert.ok(isOurs(fault))
  assert.match(fault.message, /^Retest cannot tell what happened to click getByTestId\('save'\): the Playwright driver on WebKit answered with check_failed, which is not an answer a driver may give\. This is a fault of Retest, not of the app\.$/)
  assert.equal(fault.details?.['driverFault'], true)
  assert.equal(fault.details?.['answered'], 'check_failed')
  assert.equal(fault.details?.['also'], 'check_failed: The page says no.')
  const other = driverFault("click getByTestId('save')", { ok: true, kind: 'fill' }, driver)
  assert.match(other.message, /answered that it did fill,/)
})

test('how far input got is read from both ways drivers write it', () => {
  assert.equal(inputSaid({ class: 'timeout', message: '', details: { inputSent: false } }), 'not_sent')
  assert.equal(inputSaid({ class: 'timeout', message: '', details: { inputSent: true } }), 'unknown')
  assert.equal(inputSaid({ class: 'timeout', message: '', details: { inputSent: 'not_sent' } }), 'not_sent')
  assert.equal(inputSaid({ class: 'timeout', message: '', details: { inputSent: 'sent' } }), 'sent')
  assert.equal(inputSaid({ class: 'timeout', message: '' }), undefined)
})
