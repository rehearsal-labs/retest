import type { BrowserCommand } from '../../src/driver/contract.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { unreachedFailure, unreachedReasons } from '../../src/protocol/real-input.ts'
import { isRuleId, ruleIds, ruleInMessage, ruleLine, ruleMessage, ruleOf, ruleRefusal, ruleTitle, trustRules, usageFailure } from '../../src/protocol/rules.ts'
import { madeUpReaders } from '../../src/protocol/secret.ts'
import { mustCheckRule, mustCheckWarning } from '../../src/protocol/warnings.ts'
import { wordedAnswer } from '../../src/runner/rule-facts.ts'

// Lane C4: the one table of the nine trust rules, the one form a rule's refusal takes, and the words the runner gives the
// facts a driver answers.

describe('the table of the nine rules', () => {
  test('names each rule once, in order, with the name SURFACE part 1 gives it', () => {
    assert.deepEqual([...ruleIds], ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9'])
    assert.deepEqual(
      ruleIds.map((rule) => ruleTitle(rule)),
      ['R1 secret-stays-out', 'R2 must-check', 'R3 no-model-decides', 'R4 unfinished-is-not-a-pass', 'R5 failure-is-final', 'R6 runner-judges', 'R7 real-input', 'R8 nothing-unasked', 'R9 whole-text'],
    )
    for (const rule of ruleIds) {
      assert.equal(trustRules[rule].id, rule)
      assert.match(trustRules[rule].guards, /^[A-Z].*\.$/, `${rule} guards against one sentence's worth`)
      assert.doesNotMatch(trustRules[rule].guards, /—/, 'no em dash')
    }
  })

  test("lane C3's rule of a test that proved nothing is R2 of the table, and its warning keeps its words", () => {
    assert.equal(mustCheckRule, 'R2')
    assert.equal(mustCheckWarning('no_checks').message, 'Warning: R2 must-check\nThere are no checks in this test.\nAdd an expect() on the page for what the person should see at the end.')
  })

  test('tells a rule id from any other value', () => {
    assert.equal(isRuleId('R7'), true)
    for (const other of ['R0', 'R10', 'r7', 7, undefined, 'R7 real-input']) assert.equal(isRuleId(other), false, String(other))
  })
})

describe("a rule's refusal", () => {
  test("starts with the rule's line, says what happened, ends with what to do, and keeps its class", () => {
    const failure = ruleRefusal('R7', { class: 'usage', happened: 'click() has no force option.', todo: 'Close what covers the element first.', details: { check: 'force' } })
    assert.deepEqual(failure, {
      class: 'usage',
      message: 'Refused: R7 real-input\nclick() has no force option.\nClose what covers the element first.',
      details: { check: 'force', rule: 'R7' },
    })
    assert.equal(ruleOf(failure), 'R7')
  })

  test('a warning takes the same form under its own first word', () => {
    assert.equal(ruleLine('R2', 'warning'), 'Warning: R2 must-check')
    assert.equal(ruleMessage('R2', 'warning', { happened: 'There are no checks in this test.', todo: 'Add an expect().' }).split('\n')[0], 'Warning: R2 must-check')
  })

  test('a location is kept, and none is written when there is none', () => {
    const location = { file: 'tests/a.retest.ts', line: 3, column: 5 }
    assert.deepEqual(ruleRefusal('R6', { class: 'usage', happened: 'a', todo: 'b', location }).location, location)
    assert.equal('location' in ruleRefusal('R6', { class: 'usage', happened: 'a', todo: 'b', location: undefined }), false)
  })

  test("a sentence in a rule's form carries its rule into a usage failure, and any other sentence carries none", () => {
    const refused = ruleMessage('R9', 'refused', { happened: 'text= matches part of a text.', todo: 'Use getByText().' })
    assert.equal(ruleInMessage(refused), 'R9')
    assert.deepEqual(usageFailure(refused), { class: 'usage', message: refused, details: { rule: 'R9' } })
    assert.equal(ruleInMessage('Refused: R10 whole-text\n…'), undefined)
    assert.deepEqual(usageFailure('getByText() takes text, received 3.'), { class: 'usage', message: 'getByText() takes text, received 3.' })
  })

  test('the failures of a rule no refusal raises name no rule', () => {
    assert.equal(ruleOf({ details: { check: 'visible' } }), undefined)
    assert.equal(ruleOf({}), undefined)
  })
})

describe("R7's words for an element a person could not reach", () => {
  test('a cover the guard stopped a press at says to close what covers it, and each other check of a key or the focus has its own advice', () => {
    const covered = unreachedFailure({ action: "click getByTestId('pay')", check: 'hit-target', said: 'another element, <div>, covers its centre', covered: true, stopped: true, waitedMs: 500, details: { check: 'hit-target' } })
    assert.equal(covered.message, "Refused: R7 real-input\nCould not click getByTestId('pay') within 500 ms: another element, <div>, covers its centre.\nClose what covers it first, or check that it belongs there.")
    assert.deepEqual(covered.details, { check: 'hit-target', rule: 'R7' })
    const hidden = unreachedFailure({ action: 'press Enter on x', check: 'visible', said: 'it is not visible', covered: false, key: true, waitedMs: 50, details: {} })
    assert.equal(hidden.message.split('\n')[2], 'Wait until a person can see the element, or act on one they can see.')
    const unfocused = unreachedFailure({ action: 'fill x', check: 'focused', said: 'it did not keep the keyboard focus', covered: false, waitedMs: 50, details: {} })
    assert.equal(unfocused.details?.['rule'], 'R7')
    const keyCovered = unreachedFailure({ action: 'press Enter on x', check: 'hit-target', said: 'another element, <div>, covers its centre', covered: true, key: true, waitedMs: 50, details: {} })
    assert.equal(keyCovered.message.split('\n')[2], 'Close what covers it first, or check that it belongs there.')
  })

  test('an inert element is said to be inert, not covered, with what to do, and names no rule', () => {
    const failure = unreachedFailure({ action: "click getByTestId('save')", check: 'inert', said: unreachedReasons.inert, covered: false, waitedMs: 500, details: { check: 'inert' } })
    assert.deepEqual(failure, {
      class: 'not_actionable',
      message: "Could not click getByTestId('save') within 500 ms: it is inert. The page has switched it off, as pages do behind an open dialog.\nClose the dialog or panel the page opened in front of it, or check why the page keeps it inert.",
      details: { check: 'inert' },
    })
  })

  // Review 3, finding 7: a cover a wait found, Playwright's or Retest's own, with no press stopped there, is the wait failing.
  test('a cover a wait found with no press stopped names no rule, in the same words', () => {
    const failure = unreachedFailure({ action: "click getByTestId('pay')", check: 'hit-target', said: 'another element, <div>, covers its centre', covered: true, waitedMs: 500, details: { check: 'hit-target' } })
    assert.deepEqual(failure, { class: 'not_actionable', message: "Could not click getByTestId('pay') within 500 ms: another element, <div>, covers its centre.", details: { check: 'hit-target' } })
  })

  test("Playwright's own wait failing on a click, a fill or files names no rule: the element is held back as a person's browser holds it (D151)", () => {
    for (const [action, check, said] of [
      ["click getByTestId('pay')", 'enabled', 'it is disabled'],
      ["click getByTestId('pay')", 'visible', 'it is not visible'],
      ["click getByTestId('pay')", 'stable', 'it kept moving'],
      ["fill getByTestId('name')", 'editable', 'it is read-only'],
      ["set the files of getByLabel('Locked')", 'enabled', 'it is disabled'],
      ["tap getByTestId('pay')", 'hit-target', 'no element is at its centre'],
    ] as const) {
      const failure = unreachedFailure({ action, check, said, covered: false, waitedMs: 500, details: { check } })
      assert.deepEqual(failure, { class: 'not_actionable', message: `Could not ${action} within 500 ms: ${said}.`, details: { check } })
    }
  })

  test('an element removed while Retest checked it is the page changing, and names no rule', () => {
    const removed = unreachedFailure({ action: 'click x', check: 'attached', said: 'it was removed from the page while Retest checked it', covered: false, waitedMs: 50, details: { check: 'attached' } })
    assert.deepEqual(removed, { class: 'not_actionable', message: 'Could not click x within 50 ms: it was removed from the page while Retest checked it.', details: { check: 'attached' } })
  })
})

describe("the runner's words for R1's facts", () => {
  const fill: BrowserCommand = { kind: 'fill', locator: { by: 'label', text: 'Password' }, value: 'never-shown', secret: 'password' }
  const refused = (details: Record<string, string | boolean>): CommandResult => ({ ok: false, failure: { class: 'not_actionable', message: "the driver's plain sentence", details: { rule: 'R1', inputSent: false, ...details } } })

  test('a made-up document that can read the field is named by whose it is and its address, and the facts stay', () => {
    const worded = wordedAnswer(fill, refused({ check: 'made-up-reader', reader: 'popup', address: 'http://127.0.0.1:4173/helper' }))
    assert.deepEqual(worded, {
      ok: false,
      failure: {
        class: 'not_actionable',
        message:
          "Refused: R1 secret-stays-out\nCould not fill getByLabel('Password') with {{password}}: a page this one opened at http://127.0.0.1:4173/helper shows a made-up response, and Retest never types a secret where one can read it. Retest did not type it.\nType the secret on a page the app's own server sent, with no route or HAR answering it in this test.",
        details: { rule: 'R1', inputSent: false, check: 'made-up-reader', reader: 'popup', address: 'http://127.0.0.1:4173/helper' },
      },
    })
  })

  test('every reader has words, and none quotes the value typed', () => {
    for (const reader of madeUpReaders) {
      const worded = wordedAnswer(fill, refused({ check: 'made-up-reader', reader, address: 'http://127.0.0.1:4173/a' }))
      const message = worded.ok ? '' : worded.failure.message
      assert.match(message, /^Refused: R1 secret-stays-out\nCould not fill getByLabel\('Password'\) with \{\{password\}\}: .+\n.+$/, reader)
      assert.doesNotMatch(message, /never-shown/, reader)
    }
    const cached = wordedAnswer(fill, refused({ check: 'made-up-reader', reader: 'served-before', address: 'http://127.0.0.1:4173/a' }))
    assert.equal(cached.ok ? '' : cached.failure.message.split('\n')[2], 'Type the secret in a test that does not make up http://127.0.0.1:4173/a.')
    const named = wordedAnswer(fill, refused({ check: 'made-up-reader', reader: 'by-name', address: 'http://127.0.0.1:4173/maker' }))
    assert.match(named.ok ? '' : named.failure.message, /another page opened from the same pages at http:\/\/127\.0\.0\.1:4173\/maker, which can reach this one by name, shows a made-up response/)
  })

  test("the guard's three facts are worded too, each with what to do", () => {
    const todo = (guard: string): string => {
      const worded = wordedAnswer(fill, refused({ guard }))
      return worded.ok ? '' : (worded.failure.message.split('\n')[2] ?? '')
    }
    assert.equal(todo('unreached'), 'Fill the field once the page has stopped replacing it.')
    assert.equal(todo('erased'), 'Type {{password}} on a page that does not rewrite itself with document.open().')
    assert.equal(todo('unheld'), 'Run this test on a browser that can, such as Chromium.')
  })

  test('an answer that is no R1 fact, or a command that is no fill, goes back as it is', () => {
    const plain = refused({ check: 'visible' })
    assert.equal(wordedAnswer({ kind: 'click', locator: { by: 'testId', value: 'x' } }, plain), plain)
    const covered: CommandResult = { ok: false, failure: { class: 'not_actionable', message: 'covered', details: { check: 'hit-target' } } }
    assert.equal(wordedAnswer(fill, covered), covered)
    const done: CommandResult = { ok: true, kind: 'fill' }
    assert.equal(wordedAnswer(fill, done), done)
  })
})
