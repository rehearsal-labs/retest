import type { BrowserCommand } from '../../src/driver/contract.ts'
import type { CommandResult, Observation } from '../../src/protocol/commands.ts'
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { HostCheck, HostCheckRecord, HostCheckResult } from '../../src/protocol/host-check.ts'
import type { Key } from '../../src/protocol/keys.ts'
import type { LocatorCheck, LocatorCheckRecord } from '../../src/protocol/locator-checks.ts'
import type { OptionChoiceRecord } from '../../src/protocol/option-choices.ts'
import type { ParseResult } from '../../src/protocol/schema.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { commandResultSchema, pageCommandSchema } from '../../src/protocol/commands.ts'
import { retestEventSchema } from '../../src/protocol/events.ts'
import {
  hostCheckActualSchema,
  hostCheckProblems,
  hostCheckRecord,
  hostCheckRecordSchema,
  hostCheckResultSchema,
  hostChecksFor,
  matchesAddress,
  normalizePageText,
  pageTextHolds,
  unmatchedHostCheckKeys,
} from '../../src/protocol/host-check.ts'
import { keyStrokes, namedKeys, parseKey } from '../../src/protocol/keys.ts'
import {
  checkRecordProblem,
  containsAnything,
  countCheck,
  hiddenCheck,
  locatorCheck,
  locatorCheckRecordSchema,
  textCheck,
  textsCheck,
  valueCheck,
  visibleCheck,
} from '../../src/protocol/locator-checks.ts'
import { childMessageSchema, parentMessageSchema } from '../../src/protocol/messages.ts'
import {
  formatObservationId,
  isObservationId,
  observedItemTextLimit,
  observedRecord,
  observedRecordSchema,
  observedTextLimit,
  textAsWritten,
  valueWithheldFromRecord,
  withValueWithheld,
} from '../../src/protocol/observation-record.ts'
import {
  describeOptionChoice,
  describeOptionChoices,
  optionChoiceRecordSchema,
  optionChoicesProblem,
  selectCommandProblem,
} from '../../src/protocol/option-choices.ts'
import { describeRead, readAnswerSchema, readRequestProblem, readRequestSchema } from '../../src/protocol/reads.ts'
import { unreachedFailure, unreachedReasons } from '../../src/protocol/real-input.ts'
import {
  isRuleId,
  ruleIds,
  ruleInMessage,
  ruleLine,
  ruleMessage,
  ruleOf,
  ruleRefusal,
  ruleTitle,
  trustRules,
  usageFailure,
} from '../../src/protocol/rules.ts'
import { testId } from '../../src/protocol/run-folder.ts'
import { parse } from '../../src/protocol/schema.ts'
import { describeScrollDelta, scrollProblem } from '../../src/protocol/scroll-delta.ts'
import { madeUpReaders } from '../../src/protocol/secret.ts'
import { maxTimeout } from '../../src/protocol/timeouts.ts'
import { mustCheckRule, mustCheckWarning } from '../../src/protocol/warnings.ts'
import { wordedAnswer } from '../../src/runner/rule-facts.ts'
import { observationOf } from '../support/observation.ts'

describe('select and option choices', () => {
  const selected: RetestEvent = {
    schemaVersion: 1,
    runId: 'run-1',
    sequence: 3,
    time: '2026-10-01T09:15:00.000Z',
    elapsedMs: 120,
    origin: 'parent',
    type: 'action.completed',
    testId: 'tests/sign-up.retest.ts > picks a country',
    attemptId: 'attempt-1',
    session: 'page',
    command: 'select',
    locator: { by: 'label', text: 'Country' },
    choices: [{ label: 'Canada' }],
    multiple: true,
    changed: true,
    input: 'script',
    durationMs: 15,
  }

  test("an option by its label or by its value, and by selectOption's forms, never anything else", () => {
    // Lane D3 (C-020): selectOption's bare string is `text`, and its object names any of label, value and index.
    const records: OptionChoiceRecord[] = [{ label: 'Canada' }, { value: 'ca' }, { label: '' }, { label: 'Canada', value: 'ca' }, { text: 'Canada' }, { index: 0 }, { value: 'ca', index: 1 }]
    for (const value of records) assert.deepEqual(parse(optionChoiceRecordSchema, JSON.parse(JSON.stringify(value))), { ok: true, value })
    for (const value of ['Canada', { value: 1 }, {}, { index: -1 }, { text: 'Canada', label: 'Canada' }, { name: 'Canada' }]) {
      assert.equal(parse(optionChoiceRecordSchema, value).ok, false, JSON.stringify(value))
    }
  })

  test('each option is named as a test writes it, and long text is cut short', () => {
    assert.equal(describeOptionChoice({ label: 'Canada' }), "'Canada'")
    assert.equal(describeOptionChoice({ value: 'ca' }), "{ value: 'ca' }")
    assert.equal(describeOptionChoice({ label: "Côte d'Ivoire" }), "'Côte d\\'Ivoire'")
    assert.equal(describeOptionChoice({ value: 'v'.repeat(250) }), `{ value: '${'v'.repeat(200)}…' }`)
    assert.equal(describeOptionChoices([{ label: 'Canada' }]), "'Canada'")
    assert.equal(describeOptionChoices([{ value: 'ca' }]), "{ value: 'ca' }")
    assert.equal(describeOptionChoices([{ label: 'Red' }, { value: 'b' }]), "['Red', { value: 'b' }]")
    assert.equal(describeOptionChoices([]), '[]')
  })

  test('both processes refuse a select that names no option, or several options outside a list', () => {
    const empty = { class: 'usage', message: 'select() needs at least one option, received an empty list.' }
    assert.deepEqual(optionChoicesProblem([]), empty)
    assert.equal(optionChoicesProblem([{ label: 'Canada' }]), undefined)
    assert.equal(optionChoicesProblem([{ label: 'Red' }, { label: 'Red' }]), undefined)
    assert.equal(selectCommandProblem({ choices: [{ label: 'Canada' }] }), undefined)
    assert.equal(selectCommandProblem({ choices: [{ value: 'ca' }], multiple: true }), undefined)
    assert.equal(selectCommandProblem({ choices: [{ label: 'Red' }, { value: 'b' }, { label: 'Red' }], multiple: true }), undefined)
    assert.deepEqual(selectCommandProblem({ choices: [{ label: 'Red' }, { label: 'Blue' }] }), {
      class: 'usage',
      message: 'select() received 2 options that were not a list. Several options need a list.',
    })
    assert.deepEqual(selectCommandProblem({ choices: [] }), empty)
    assert.deepEqual(selectCommandProblem({ choices: [], multiple: true }), empty)
  })

  test('a select action event records multiple only as true, and survives a JSON round trip', () => {
    assert.deepEqual(parse(retestEventSchema, JSON.parse(JSON.stringify(selected))), { ok: true, value: selected })
    for (const multiple of [false, 'true', 1]) {
      const parsed: ParseResult<RetestEvent> = parse(retestEventSchema, { ...selected, multiple })
      assert.equal(parsed.ok, false, JSON.stringify(multiple))
      assert.deepEqual(parsed.ok ? [] : parsed.issues.map((issue) => issue.path), ['$.multiple'])
    }
  })
})

describe('containsAnything and locator checks', () => {
  const saved = observationOf([{ text: ' Saved\n', visible: true }])
  const hiddenSaved = observationOf([{ text: 'Saved', visible: false }])
  const nothing = observationOf([])
  const two = observationOf([
    { text: 'One', visible: true },
    { text: 'Two', visible: false },
  ])
  const field = observationOf([{ text: '', visible: true }], 'Ada')

  function described(check: LocatorCheck): Omit<LocatorCheck, 'passes' | 'actual' | 'mismatch'> {
    const { matcher, expected, comparison, single } = check
    return comparison === undefined ? { matcher, expected, single } : { matcher, expected, comparison, single }
  }

  test('an empty or blank text, empty list, or match-anything pattern is refused by containsAnything and checkRecordProblem', () => {
    const pattern = (source: string, flags = '') => ({ pattern: source, flags })
    assert.equal(containsAnything({ matcher: 'toContainText', text: '' })?.kind, 'text')
    assert.equal(containsAnything({ matcher: 'toContainText', text: ' \u200b ' })?.kind, 'text')
    assert.equal(containsAnything({ matcher: 'toContainText', texts: [] })?.kind, 'empty-list')
    assert.equal(containsAnything({ matcher: 'toContainText', texts: ['Milk', '  '] })?.kind, 'list')
    assert.equal(containsAnything({ matcher: 'toContainText', texts: ['Milk', pattern('.*')] })?.phrase, 'a list that holds the pattern /.*/, which finds a match in any text')
    for (const source of ['.*', 'x?', '(?:)', '^', '$', '[\\s\\S]*']) assert.equal(containsAnything({ matcher: 'toContainText', pattern: pattern(source, 'g') })?.kind, 'pattern', source)

    assert.equal(containsAnything({ matcher: 'toContainText', text: 'Saved' }), undefined)
    assert.equal(containsAnything({ matcher: 'toContainText', texts: ['Milk', 'Bread'] }), undefined)
    assert.equal(containsAnything({ matcher: 'toContainText', pattern: { pattern: '^$', flags: '' } }), undefined, 'it needs an empty text')
    assert.equal(containsAnything({ matcher: 'toContainText', pattern: { pattern: 'Sav(ed|ing)', flags: 'i' } }), undefined)
    assert.equal(containsAnything({ matcher: 'toHaveText', text: '' }), undefined, 'toHaveText with an empty text needs an empty element')

    assert.equal(checkRecordProblem({ matcher: 'toContainText', text: '' }), 'toContainText() with an empty text, which every element contains, so it passes on any element')
    assert.equal(checkRecordProblem({ matcher: 'toContainText', pattern: { pattern: 'x?', flags: '' } }), 'toContainText() with the pattern /x?/, which finds a match in any text, so it passes on any element')
    assert.equal(checkRecordProblem({ matcher: 'toContainText', text: 'Saved' }), undefined)
  })

  test('locatorCheck builds from each record the check the matcher polls with', () => {
    const pairs: [LocatorCheckRecord, LocatorCheck][] = [
      [{ matcher: 'toBeVisible' }, visibleCheck()],
      [{ matcher: 'toBeHidden' }, hiddenCheck()],
      [{ matcher: 'toHaveText', text: 'Saved' }, textCheck('Saved')],
      [{ matcher: 'toHaveText', texts: ['One', 'Two'] }, textsCheck(['One', 'Two'])],
      [{ matcher: 'toHaveCount', count: 2 }, countCheck(2)],
      [{ matcher: 'toHaveValue', value: 'Ada' }, valueCheck('Ada')],
    ]
    for (const [record, direct] of pairs) {
      const built = locatorCheck(record)
      assert.deepEqual(described(built), described(direct), record.matcher)
      for (const observation of [saved, hiddenSaved, nothing, two, field]) {
        assert.equal(built.passes(observation), direct.passes(observation), `${record.matcher} on ${JSON.stringify(observation)}`)
        assert.equal(built.actual(observation), direct.actual(observation))
      }
    }
  })

  test('each matcher passes and fails on the observations its rule names, and judges long and redacted text whole', () => {
    const verdicts = (record: LocatorCheckRecord): boolean[] => [saved, hiddenSaved, nothing, two, field].map((observation) => locatorCheck(record).passes(observation))
    assert.deepEqual(verdicts({ matcher: 'toBeVisible' }), [true, false, false, false, true])
    assert.deepEqual(verdicts({ matcher: 'toBeHidden' }), [false, true, true, false, false])
    assert.deepEqual(verdicts({ matcher: 'toHaveText', text: 'Saved' }), [true, true, false, false, false])
    assert.deepEqual(verdicts({ matcher: 'toHaveText', texts: ['One', 'Two'] }), [false, false, false, true, false])
    assert.deepEqual(verdicts({ matcher: 'toHaveCount', count: 0 }), [false, false, true, false, false])
    assert.deepEqual(verdicts({ matcher: 'toHaveValue', value: 'Ada' }), [false, false, false, false, true])

    const long = 'x'.repeat(5000)
    assert.equal(locatorCheck({ matcher: 'toHaveText', text: long }).passes(observationOf([{ text: long, visible: true }])), true)
    assert.equal(locatorCheck({ matcher: 'toHaveText', text: long }).passes(observationOf([{ text: long.slice(0, 4096), visible: true }])), false)

    const shown = observationOf([{ text: 'Your code is {{code}}', visible: true }])
    assert.equal(locatorCheck({ matcher: 'toHaveText', text: 'Your code is {{code}}' }).passes(shown), true)
    assert.equal(locatorCheck({ matcher: 'toHaveText', text: 'Your code is 481516' }).passes(shown), false)
  })

  // Lane D6, R1: a password field's value, or the value of a field Retest typed a secret into, is judged as it is and
  // written down only when it is empty or only the placeholders of secrets Retest knows.
  test('R1: a withheld value is judged as it is, and no actual or message holds it', () => {
    const withheld = (value: string, why: 'password' | 'secret'): Observation => ({ ...observationOf([{ text: '', visible: true }], value), valueWithheld: why })
    const reversed = withheld('eulav-2424-drac', 'secret')
    const pageOwn = withheld('typed-by-the-page', 'password')
    const records: LocatorCheckRecord[] = [
      { matcher: 'toHaveValue', value: 'wrong' },
      { matcher: 'toHaveValue', value: 'eulav-2424-drac' },
      { matcher: 'toHaveValue', pattern: { pattern: '2424', flags: '' } },
      { matcher: 'toHaveValue', value: 'eulav-2424-drac', not: true },
    ]
    assert.deepEqual(
      records.map((record) => locatorCheck(record).passes(reversed)),
      [false, true, true, false],
      'Retest judges the real value',
    )
    // The second check's expected is the test's own words, which Retest writes down as the test wrote them.
    for (const record of records.filter((_, index) => index !== 1)) {
      for (const observation of [reversed, pageOwn]) {
        const check = locatorCheck(record)
        const written = `${check.actual(observation)} ${check.mismatch(observation, "getByLabel('Card')")}`
        assert.equal(written.includes(observation.value ?? ''), false, written)
        assert.match(written, /^withheld: the value of a (password field|field Retest typed a secret into) \(R1\) /, written)
      }
    }
    assert.equal(
      locatorCheck({ matcher: 'toHaveValue', value: 'wrong' }).mismatch(reversed, "getByLabel('Card')"),
      `getByLabel('Card') has a value Retest does not write down, since it is the value of a field Retest typed a secret into (R1), expected "wrong".`,
    )
    assert.equal(
      locatorCheck({ matcher: 'toHaveValue', value: 'wrong' }).mismatch(pageOwn, "getByLabel('Password')"),
      `getByLabel('Password') has a value Retest does not write down, since it is the value of a password field (R1), expected "wrong".`,
    )
  })

  test("R1 (D143): a password field's value is withheld even empty or a placeholder, while a secret field's empty/placeholder value is written", () => {
    for (const value of ['', '{{password}}', 'plain-typed']) {
      const observation: Observation = { ...observationOf([{ text: '', visible: true }], value), valueWithheld: 'password' }
      assert.equal(locatorCheck({ matcher: 'toHaveValue', value }).passes(observation), true, value)
      assert.equal(locatorCheck({ matcher: 'toHaveValue', value: 'wrong' }).actual(observation), 'withheld: the value of a password field (R1)', value)
    }
    for (const value of ['', '{{card}}', '{{password}}{{card}}']) {
      const observation: Observation = { ...observationOf([{ text: '', visible: true }], value), valueWithheld: 'secret' }
      assert.equal(locatorCheck({ matcher: 'toHaveValue', value }).passes(observation), true, value)
      assert.equal(locatorCheck({ matcher: 'toHaveValue', value: 'wrong' }).actual(observation), value)
    }
  })

  test('locatorCheckRecordSchema takes each matcher whole and refuses malformed records', () => {
    const records: LocatorCheckRecord[] = [
      { matcher: 'toBeVisible' },
      { matcher: 'toBeHidden' },
      { matcher: 'toHaveText', text: 'x'.repeat(10_000) },
      { matcher: 'toHaveText', texts: [] },
      { matcher: 'toHaveText', texts: ['One', 'Two'] },
      { matcher: 'toHaveCount', count: 0 },
      { matcher: 'toHaveValue', value: '' },
    ]
    for (const record of records) assert.deepEqual(parse(locatorCheckRecordSchema, JSON.parse(JSON.stringify(record))), { ok: true, value: record })
    for (const record of [
      { matcher: 'toBe' },
      { matcher: 'toBeVisible', text: 'Saved' },
      { matcher: 'toHaveText' },
      { matcher: 'toHaveText', text: 'One', texts: ['One'] },
      { matcher: 'toHaveText', text: ['One'] },
      { matcher: 'toHaveCount', count: -1 },
      { matcher: 'toHaveCount', count: 1.5 },
      { matcher: 'toHaveValue', value: null },
    ]) {
      assert.equal(parse(locatorCheckRecordSchema, record).ok, false, JSON.stringify(record))
    }
  })
})

describe('reads and waits', () => {
  const status = { by: 'testId', value: 'status' } as const

  test('a read, a wait and their answers cross as data, and an unknown form is refused', () => {
    for (const request of [
      { kind: 'element', locator: status, read: { method: 'getAttribute', name: 'href' } },
      { kind: 'waitFor', locator: status, state: 'detached' },
      { kind: 'waitForURL', url: { urlPattern: { protocol: '*', username: '*', password: '*', hostname: '*', port: '*', pathname: '/done', search: '*', hash: '*' } }, waitUntil: 'commit' },
      { kind: 'waitForLoadState', state: 'networkidle' },
      { kind: 'waitForTimeout', ms: 0 },
    ]) assert.ok(parse(readRequestSchema, request).ok, JSON.stringify(request))
    for (const request of [
      { kind: 'element', locator: status, read: { method: 'ariaSnapshot' } },
      { kind: 'element', locator: status, read: { method: 'getAttribute' } },
      { kind: 'waitForLoadState', state: 'commit' },
      { kind: 'waitForURL', url: 'x', waitUntil: 'idle' },
      { kind: 'waitForURL', url: 'x', waitUntil: 'load', predicate: 'url => true' },
      { kind: 'evaluate', expression: 'document.title' },
    ]) assert.equal(parse(readRequestSchema, request).ok, false, JSON.stringify(request))
    for (const answer of [{ ok: true, value: 'Saved' }, { ok: true, value: null }, { ok: true, value: 3 }, { ok: true, value: false }, { ok: true, value: ['a'] }, { ok: true, value: { x: 1, y: 2, width: 3, height: 4 } }]) {
      assert.ok(parse(readAnswerSchema, answer).ok, JSON.stringify(answer))
    }
    assert.equal(parse(readAnswerSchema, { ok: true, value: { x: 1 } }).ok, false)
    const message = { type: 'read', testId: 't', attemptId: 'a', id: 4, app: 'web', request: { kind: 'waitForTimeout', ms: 5 }, timeoutMs: 5 }
    assert.ok(parse(childMessageSchema, message).ok)
    assert.ok(parse(parentMessageSchema, { type: 'read-result', id: 4, answer: { ok: true, value: null } }).ok)
    assert.ok(parse(parentMessageSchema, { type: 'page-address', app: 'web', url: 'http://127.0.0.1/?q={{query}}' }).ok)
    assert.ok(parse(parentMessageSchema, { type: 'run', testId: 't', attemptId: 'a', timeouts: { collection: 1, setup: 1, test: 1, action: 1, navigation: 1, assertion: 1, cleanup: 1 }, apps: ['web'], addresses: { web: 'about:blank' } }).ok)
  })

  test('the commands of lane D6 and their options are data the runner checks again', () => {
    for (const command of [
      { kind: 'goto', url: '/', waitUntil: 'domcontentloaded', referer: 'https://example.com/' },
      { kind: 'goBack', waitUntil: 'commit' },
      { kind: 'clear', locator: status },
      { kind: 'focus', locator: status },
      { kind: 'blur', locator: status },
      { kind: 'scrollIntoView', locator: status },
      { kind: 'observeLoadState', state: 'load' },
      { kind: 'observe', locator: status, facts: { inputValue: true } },
    ]) assert.ok(parse(pageCommandSchema, command).ok, JSON.stringify(command))
    for (const command of [{ kind: 'reload', referer: 'https://example.com/' }, { kind: 'observe', locator: status, facts: { script: true } }, { kind: 'goto', url: '/', waitUntil: 'idle' }]) {
      assert.equal(parse(pageCommandSchema, command).ok, false, JSON.stringify(command))
    }
    assert.ok(parse(commandResultSchema, { ok: true, kind: 'goBack', url: 'http://127.0.0.1/', stayed: true }).ok)
    assert.ok(parse(commandResultSchema, { ok: true, kind: 'clear', input: 'script' }).ok)
    assert.ok(parse(commandResultSchema, { ok: true, kind: 'observeLoadState' }).ok)
  })

  test('a read is named as the test wrote it, and its record keeps its cut', () => {
    assert.equal(describeRead({ kind: 'element', locator: status, read: { method: 'getAttribute', name: 'href' } }), "getByTestId('status').getAttribute('href')")
    assert.equal(describeRead({ kind: 'waitFor', locator: status, state: 'visible' }), "getByTestId('status').waitFor()")
    assert.equal(describeRead({ kind: 'waitFor', locator: status, state: 'hidden' }), "getByTestId('status').waitFor({ state: 'hidden' })")
    assert.equal(describeRead({ kind: 'waitForURL', url: '**/done', waitUntil: 'load' }), "page.waitForURL('**/done')")
    assert.equal(describeRead({ kind: 'waitForURL', url: { pattern: 'done$', flags: 'i' }, waitUntil: 'commit' }), "page.waitForURL(/done$/i, { waitUntil: 'commit' })")
    assert.equal(describeRead({ kind: 'waitForLoadState', state: 'load' }), 'page.waitForLoadState()')
    assert.equal(describeRead({ kind: 'waitForTimeout', ms: 250 }), 'page.waitForTimeout(250)')
    assert.equal(readRequestProblem({ kind: 'waitForURL', url: { pattern: '(', flags: '' }, waitUntil: 'load' })?.startsWith('page.waitForURL() takes a regular expression JavaScript can read'), true)

    const texts = Array.from({ length: 120 }, (_, index) => `${index} ${'w'.repeat(600)}`)
    const record = observedRecord({ ...observationOf([]), facts: { texts, textContent: 'x'.repeat(5000) } })
    assert.equal(record.read?.texts?.length, 100)
    assert.equal(record.read?.texts?.[0]?.truncated, true)
    assert.equal(record.read?.textsTruncated, true)
    assert.equal(record.read?.textContent?.text.length, 4096)
    assert.deepEqual(observedRecord({ ...observationOf([]), facts: { withheld: 'password' } }).read, { withheld: 'password' })
    assert.equal(observedRecord(observationOf([])).read, undefined, 'a look no read asked for records no read')
  })
})

describe('trust rules and refusals', () => {
  test('names each of the nine rules once in order, and R2 keeps its warning words', () => {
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
    assert.equal(mustCheckRule, 'R2')
    assert.equal(mustCheckWarning('no_checks').message, 'Warning: R2 must-check\nThere are no checks in this test.\nAdd an expect() on the page for what the person should see at the end.')
    assert.equal(isRuleId('R7'), true)
    for (const other of ['R0', 'R10', 'r7', 7, undefined, 'R7 real-input']) assert.equal(isRuleId(other), false, String(other))
  })

  test('formats refusals and warnings with rule, location and usageFailure extraction', () => {
    const failure = ruleRefusal('R7', { class: 'usage', happened: 'click() has no force option.', todo: 'Close what covers the element first.', details: { check: 'force' } })
    assert.deepEqual(failure, {
      class: 'usage',
      message: 'Refused: R7 real-input\nclick() has no force option.\nClose what covers the element first.',
      details: { check: 'force', rule: 'R7' },
    })
    assert.equal(ruleOf(failure), 'R7')
    assert.equal(ruleLine('R2', 'warning'), 'Warning: R2 must-check')
    assert.equal(ruleMessage('R2', 'warning', { happened: 'There are no checks in this test.', todo: 'Add an expect().' }).split('\n')[0], 'Warning: R2 must-check')

    const location = { file: 'tests/a.retest.ts', line: 3, column: 5 }
    assert.deepEqual(ruleRefusal('R6', { class: 'usage', happened: 'a', todo: 'b', location }).location, location)
    assert.equal('location' in ruleRefusal('R6', { class: 'usage', happened: 'a', todo: 'b', location: undefined }), false)

    const refused = ruleMessage('R9', 'refused', { happened: 'text= matches part of a text.', todo: 'Use getByText().' })
    assert.equal(ruleInMessage(refused), 'R9')
    assert.deepEqual(usageFailure(refused), { class: 'usage', message: refused, details: { rule: 'R9' } })
    assert.equal(ruleInMessage('Refused: R10 whole-text\n…'), undefined)
    assert.deepEqual(usageFailure('getByText() takes text, received 3.'), { class: 'usage', message: 'getByText() takes text, received 3.' })
    assert.equal(ruleOf({ details: { check: 'visible' } }), undefined)
    assert.equal(ruleOf({}), undefined)
  })

  test('unreachedFailure formats R7 refusals, inert elements, and plain wait failures', () => {
    const covered = unreachedFailure({ action: "click getByTestId('pay')", check: 'hit-target', said: 'another element, <div>, covers its centre', covered: true, stopped: true, waitedMs: 500, details: { check: 'hit-target' } })
    assert.equal(covered.message, "Refused: R7 real-input\nCould not click getByTestId('pay') within 500 ms: another element, <div>, covers its centre.\nClose what covers it first, or check that it belongs there.")
    assert.deepEqual(covered.details, { check: 'hit-target', rule: 'R7' })
    const hidden = unreachedFailure({ action: 'press Enter on x', check: 'visible', said: 'it is not visible', covered: false, key: true, waitedMs: 50, details: {} })
    assert.equal(hidden.message.split('\n')[2], 'Wait until a person can see the element, or act on one they can see.')
    const unfocused = unreachedFailure({ action: 'fill x', check: 'focused', said: 'it did not keep the keyboard focus', covered: false, waitedMs: 50, details: {} })
    assert.equal(unfocused.details?.['rule'], 'R7')
    const keyCovered = unreachedFailure({ action: 'press Enter on x', check: 'hit-target', said: 'another element, <div>, covers its centre', covered: true, key: true, waitedMs: 50, details: {} })
    assert.equal(keyCovered.message.split('\n')[2], 'Close what covers it first, or check that it belongs there.')

    const inert = unreachedFailure({ action: "click getByTestId('save')", check: 'inert', said: unreachedReasons.inert, covered: false, waitedMs: 500, details: { check: 'inert' } })
    assert.deepEqual(inert, {
      class: 'not_actionable',
      message: "Could not click getByTestId('save') within 500 ms: it is inert. The page has switched it off, as pages do behind an open dialog.\nClose the dialog or panel the page opened in front of it, or check why the page keeps it inert.",
      details: { check: 'inert' },
    })

    const waitCovered = unreachedFailure({ action: "click getByTestId('pay')", check: 'hit-target', said: 'another element, <div>, covers its centre', covered: true, waitedMs: 500, details: { check: 'hit-target' } })
    assert.deepEqual(waitCovered, { class: 'not_actionable', message: "Could not click getByTestId('pay') within 500 ms: another element, <div>, covers its centre.", details: { check: 'hit-target' } })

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

    const removed = unreachedFailure({ action: 'click x', check: 'attached', said: 'it was removed from the page while Retest checked it', covered: false, waitedMs: 50, details: { check: 'attached' } })
    assert.deepEqual(removed, { class: 'not_actionable', message: 'Could not click x within 50 ms: it was removed from the page while Retest checked it.', details: { check: 'attached' } })
  })

  test("wordedAnswer formats R1's made-up reader and guard facts without leaking values", () => {
    const fill: BrowserCommand = { kind: 'fill', locator: { by: 'label', text: 'Password' }, value: 'never-shown', secret: 'password' }
    const refused = (details: Record<string, string | boolean>): CommandResult => ({ ok: false, failure: { class: 'not_actionable', message: "the driver's plain sentence", details: { rule: 'R1', inputSent: false, ...details } } })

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

    for (const reader of madeUpReaders) {
      const answer = wordedAnswer(fill, refused({ check: 'made-up-reader', reader, address: 'http://127.0.0.1:4173/a' }))
      const message = answer.ok ? '' : answer.failure.message
      assert.match(message, /^Refused: R1 secret-stays-out\nCould not fill getByLabel\('Password'\) with \{\{password\}\}: .+\n.+$/, reader)
      assert.doesNotMatch(message, /never-shown/, reader)
    }
    const cached = wordedAnswer(fill, refused({ check: 'made-up-reader', reader: 'served-before', address: 'http://127.0.0.1:4173/a' }))
    assert.equal(cached.ok ? '' : cached.failure.message.split('\n')[2], 'Type the secret in a test that does not make up http://127.0.0.1:4173/a.')
    const named = wordedAnswer(fill, refused({ check: 'made-up-reader', reader: 'by-name', address: 'http://127.0.0.1:4173/maker' }))
    assert.match(named.ok ? '' : named.failure.message, /another page opened from the same pages at http:\/\/127\.0\.0\.1:4173\/maker, which can reach this one by name, shows a made-up response/)

    const todo = (guard: string): string => {
      const answer = wordedAnswer(fill, refused({ guard }))
      return answer.ok ? '' : (answer.failure.message.split('\n')[2] ?? '')
    }
    assert.equal(todo('unreached'), 'Fill the field once the page has stopped replacing it.')
    assert.equal(todo('erased'), 'Type {{password}} on a page that does not rewrite itself with document.open().')
    assert.equal(todo('unheld'), 'Run this test on a browser that can, such as Chromium.')

    const plain = refused({ check: 'visible' })
    assert.equal(wordedAnswer({ kind: 'click', locator: { by: 'testId', value: 'x' } }, plain), plain)
    const covered: CommandResult = { ok: false, failure: { class: 'not_actionable', message: 'covered', details: { check: 'hit-target' } } }
    assert.equal(wordedAnswer(fill, covered), covered)
    const done: CommandResult = { ok: true, kind: 'fill' }
    assert.equal(wordedAnswer(fill, done), done)
  })
})

describe('parseKey and keyStrokes', () => {
  function accepted(text: string): Key {
    const parsed = parseKey(text)
    assert.ok(parsed.ok, `expected ${JSON.stringify(text)} to be a key`)
    return parsed.key
  }

  function refused(text: string): { class: string; message: string } {
    const parsed = parseKey(text)
    assert.equal(parsed.ok, false, `expected ${JSON.stringify(text)} to be refused`)
    return parsed.ok ? { class: '', message: '' } : parsed.failure
  }

  const forms =
    'a named key (Enter, Tab, Escape, Backspace, Delete, Space, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Home, End, PageUp or PageDown), one character, such as a, 7 or é, or modifiers and a key, such as Control+A, Shift+Tab or Meta+Shift+Z'

  test('accepts every named key, single character, and modifier combination', () => {
    assert.equal(namedKeys.length, 14)
    for (const name of namedKeys) {
      assert.deepEqual(accepted(name), { kind: 'named', name, held: [] })
      assert.deepEqual(accepted(`Shift+${name}`), { kind: 'named', name, held: ['Shift'] })
    }
    assert.deepEqual(accepted('a'), { kind: 'character', character: 'a', shift: false, held: [] })
    assert.deepEqual(accepted('A'), { kind: 'character', character: 'A', shift: true, held: [] })
    assert.deepEqual(accepted('7'), { kind: 'character', character: '7', shift: false, held: [] })
    assert.deepEqual(accepted('é'), { kind: 'character', character: 'é', shift: false, held: [] })
    assert.deepEqual(accepted('É'), { kind: 'character', character: 'É', shift: true, held: [] })
    assert.deepEqual(accepted('ж'), { kind: 'character', character: 'ж', shift: false, held: [] })
    for (const symbol of ['+', '!', '@', '/', '?', '€', '中']) assert.deepEqual(accepted(symbol), { kind: 'character', character: symbol, shift: false, held: [] })

    assert.deepEqual(accepted('Control+a'), { kind: 'character', character: 'a', shift: false, held: ['Control'] })
    assert.deepEqual(accepted('Control+A'), { kind: 'character', character: 'a', shift: false, held: ['Control'] })
    assert.deepEqual(accepted('Meta+Shift+Z'), { kind: 'character', character: 'z', shift: false, held: ['Meta', 'Shift'] })
    assert.deepEqual(accepted('Shift+Meta+z'), { kind: 'character', character: 'z', shift: false, held: ['Shift', 'Meta'] })
    assert.deepEqual(accepted('Control+Alt+Delete'), { kind: 'named', name: 'Delete', held: ['Control', 'Alt'] })
    assert.deepEqual(accepted('ControlOrMeta+Enter'), { kind: 'named', name: 'Enter', held: ['ControlOrMeta'] })
    assert.deepEqual(accepted('Alt+ArrowLeft'), { kind: 'named', name: 'ArrowLeft', held: ['Alt'] })
    assert.deepEqual(accepted('Control++'), { kind: 'character', character: '+', shift: false, held: ['Control'] })
    assert.deepEqual(accepted('Control+/'), { kind: 'character', character: '/', shift: false, held: ['Control'] })

    assert.equal(keyStrokes(accepted('Enter')), 1)
    assert.equal(keyStrokes(accepted('Shift+Tab')), 2)
    assert.equal(keyStrokes(accepted('Control+Alt+Delete')), 3)
    assert.equal(keyStrokes(accepted('A')), 1, 'an uppercase letter holds no Shift key of its own')
  })

  test('refuses unknown keys, invalid or repeated modifiers, non-printable characters and Shift+letter', () => {
    for (const text of ['Entr', 'enter', 'ENTER', 'Shift', 'Control', 'Meta', 'F5', 'ab', '', ' ', '\n', '\t', 'e\u0301', 'Control+', 'Control+ab', 'Control+F5']) {
      assert.deepEqual(refused(text), { class: 'usage', message: `press() takes ${forms}, received ${JSON.stringify(text)}.` }, JSON.stringify(text))
    }
    for (const text of ['Ctrl+a', 'Cmd+a', 'Option+a', 'control+a', 'Super+Tab']) {
      assert.deepEqual(refused(text), { class: 'usage', message: `press() takes the modifiers Shift, Control, Alt, Meta or ControlOrMeta before a key, received ${JSON.stringify(text)}.` })
    }
    for (const text of ['Control+Control+a', 'Shift+Shift+Tab', 'ControlOrMeta+Meta+a', 'Control+ControlOrMeta+a']) {
      assert.deepEqual(refused(text), { class: 'usage', message: `press() takes each modifier once, received ${JSON.stringify(text)}.` })
    }
    for (const text of ['\u{1F600}', '\u0301', '\u200b', '\u0000', '\u00a0', 'Control+\u{1F600}']) assert.equal(refused(text).class, 'usage', JSON.stringify(text))
    for (const text of ['Shift+a', 'Shift+A', 'Shift+7']) {
      assert.deepEqual(refused(text), {
        class: 'usage',
        message: `Shift+ goes with a named key, or with Control, Alt or Meta, received ${JSON.stringify(text)}. For an uppercase letter, press the letter itself, such as A.`,
      })
    }
    assert.equal(parseKey('Control+Shift+7').ok, true)

    const { message } = refused('x'.repeat(5000))
    assert.ok(message.length < 700, `${message.length} characters`)
    assert.match(message, /received "x{200}"…\.$/)
  })
})

describe('scroll deltas', () => {
  test('validates finite non-zero distances and formats deltas', () => {
    for (const delta of [{ x: 0, y: 600 }, { x: -120, y: 0 }, { x: 0.5, y: -0.5 }, { x: 1e6, y: 1e6 }]) {
      assert.equal(scrollProblem(delta), undefined, JSON.stringify(delta))
    }
    const zeroMessage = 'scroll() takes x and y in CSS pixels, one of them other than 0, received { x: 0, y: 0 }.'
    assert.deepEqual(scrollProblem({ x: 0, y: 0 }), { class: 'usage', message: zeroMessage })
    assert.deepEqual(scrollProblem({ x: -0, y: 0 }), { class: 'usage', message: zeroMessage })
    assert.deepEqual(scrollProblem({ x: Number.NaN, y: 600 }), {
      class: 'usage',
      message: 'scroll() takes x and y as finite numbers of CSS pixels, received { x: NaN, y: 600 }.',
    })
    assert.deepEqual(scrollProblem({ x: 0, y: Number.POSITIVE_INFINITY }), {
      class: 'usage',
      message: 'scroll() takes x and y as finite numbers of CSS pixels, received { y: Infinity }.',
    })
    assert.equal(describeScrollDelta({ x: 0, y: 600 }), '{ y: 600 }')
    assert.equal(describeScrollDelta({ x: 120, y: 0 }), '{ x: 120 }')
    assert.equal(describeScrollDelta({ x: -40.5, y: 1200 }), '{ x: -40.5, y: 1200 }')
    assert.equal(describeScrollDelta({ x: 0, y: 0 }), '{ x: 0, y: 0 }')
    assert.equal(describeScrollDelta({ x: -0, y: 0 }), '{ x: 0, y: 0 }')
  })
})

describe('host checks protocol', () => {
  test('matchesAddress checks origin, exact path string, RegExp path, and refuses non-web URLs', () => {
    assert.equal(matchesAddress('https://app.example/done', { origin: 'https://app.example' }), true)
    assert.equal(matchesAddress('https://app.example/done', { origin: 'https://APP.example/' }), true)
    assert.equal(matchesAddress('https://app.example:443/', { origin: 'https://app.example' }), true)
    assert.equal(matchesAddress('http://app.example/done', { origin: 'https://app.example' }), false)
    assert.equal(matchesAddress('https://app.example:8443/done', { origin: 'https://app.example' }), false)
    assert.equal(matchesAddress('https://evil.example/app.example', { origin: 'https://app.example' }), false)

    const check = { origin: 'https://app.example', path: '/orders/done' }
    assert.equal(matchesAddress('https://app.example/orders/done', check), true)
    assert.equal(matchesAddress('https://app.example/orders/done?id=7#top', check), true)
    assert.equal(matchesAddress('https://app.example/orders/done/', check), false)
    assert.equal(matchesAddress('https://app.example/Orders/done', check), false)
    assert.equal(matchesAddress('https://app.example/a%20b', { origin: 'https://app.example', path: '/a%20b' }), true)
    assert.equal(matchesAddress('https://app.example/a%20b', { origin: 'https://app.example', path: '/a b' }), false)

    assert.equal(matchesAddress('https://app.example/orders/42', { origin: 'https://app.example', path: /^\/orders\/\d+$/ }), true)
    assert.equal(matchesAddress('https://app.example/orders/new', { origin: 'https://app.example', path: /^\/orders\/\d+$/ }), false)
    assert.equal(matchesAddress('https://app.example/login?next=/done', { origin: 'https://app.example', path: /done/ }), false)
    assert.equal(matchesAddress('https://app.example/DONE', { origin: 'https://app.example', path: /done/i }), true)

    for (const url of [undefined, 'about:blank', 'data:text/html,x', 'not a url']) assert.equal(matchesAddress(url, { origin: 'https://app.example' }), false)
    assert.equal(matchesAddress('https://app.example/', { origin: 'https://app.example/login' }), false)
  })

  test('pageTextHolds and normalizePageText normalise whitespace and respect ignoreCase', () => {
    const page = 'Thank you.\n\n  Your   order\tis placed.  '
    assert.equal(pageTextHolds(page, { text: 'Your order is placed.', ignoreCase: false }), true)
    assert.equal(pageTextHolds(page, { text: '  order \n is ', ignoreCase: false }), true)
    assert.equal(pageTextHolds(page, { text: 'your order', ignoreCase: false }), false)
    assert.equal(pageTextHolds(page, { text: 'your ORDER', ignoreCase: true }), true)
    assert.equal(pageTextHolds('', { text: 'Saved', ignoreCase: false }), false)
    assert.equal(pageTextHolds('Save\u00a0changes', { text: 'Save changes', ignoreCase: false }), true)
    assert.equal(normalizePageText('  Order\n  PLACED ', false), 'Order PLACED')
    assert.equal(normalizePageText('  Order\n  PLACED ', true), 'order placed')
  })

  test('hostCheckRecord and schemas round-trip valid records and refuse malformed ones', () => {
    assert.deepEqual(hostCheckRecord({ kind: 'address', origin: 'https://App.example/', app: 'web', timeoutMs: 3000 }), { kind: 'address', origin: 'https://app.example' })
    assert.deepEqual(hostCheckRecord({ kind: 'address', origin: 'https://app.example', path: '/done', name: 'on the done page' }), {
      kind: 'address',
      name: 'on the done page',
      origin: 'https://app.example',
      path: '/done',
    })
    assert.deepEqual(hostCheckRecord({ kind: 'address', origin: 'https://app.example', path: /^\/orders\/\d+$/i }), {
      kind: 'address',
      origin: 'https://app.example',
      path: { pattern: '^\\/orders\\/\\d+$', flags: 'i' },
    })
    assert.deepEqual(hostCheckRecord({ kind: 'text', text: 'Saved', ignoreCase: false, absent: false }), { kind: 'text', text: 'Saved' })
    assert.deepEqual(hostCheckRecord({ kind: 'text', text: 'Error', ignoreCase: true, absent: true, name: 'no error', app: 'web' }), {
      kind: 'text',
      name: 'no error',
      text: 'Error',
      ignoreCase: true,
      absent: true,
    })

    const onDone: HostCheckRecord = { kind: 'address', origin: 'https://app.example', path: '/done' }
    const records: HostCheckRecord[] = [
      onDone,
      hostCheckRecord({ kind: 'address', origin: 'https://app.example', path: /done/g }),
      hostCheckRecord({ kind: 'text', text: 'Saved', ignoreCase: true, absent: true }),
    ]
    for (const record of records) assert.deepEqual(parse(hostCheckRecordSchema, JSON.parse(JSON.stringify(record))), { ok: true, value: record })
    const results: HostCheckResult[] = [
      { check: onDone, app: 'web', status: 'passed' },
      { check: { kind: 'text', text: 'Saved' }, app: 'web', status: 'failed', failure: { class: 'check_failed', message: 'No "Saved".' } },
      { check: { kind: 'text', text: 'Saved' }, app: 'mobile', status: 'not_run' },
    ]
    for (const result of results) assert.equal(parse(hostCheckResultSchema, result).ok, true)
    for (const actual of [{}, { url: 'https://app.example/login' }, { url: 'https://app.example/', found: false }]) assert.equal(parse(hostCheckActualSchema, actual).ok, true)
    assert.equal(parse(hostCheckRecordSchema, { kind: 'text', text: 'Saved', ignoreCase: false }).ok, false)
    assert.equal(parse(hostCheckRecordSchema, { kind: 'address', origin: 'https://app.example', app: 'web' }).ok, false)
    assert.equal(parse(hostCheckRecordSchema, { kind: 'title', text: 'Done' }).ok, false)
    assert.equal(parse(hostCheckResultSchema, { check: { kind: 'text', text: 'x' }, app: 'web', status: 'skipped' }).ok, false)
    assert.equal(parse(hostCheckActualSchema, { url: 'https://app.example/', text: 'Your order is placed.' }).ok, false)
  })

  test('hostChecksFor and unmatchedHostCheckKeys match exact file paths and test ids, ignoring prototype keys', () => {
    const file = 'tests/checkout.retest.ts'
    const placesOrder = { testId: testId(file, 'checkout > places an order'), file }
    const signsIn = { testId: testId(file, 'signs in'), file }
    const other = { testId: testId('tests/other.retest.ts', 'x'), file: 'tests/other.retest.ts' }
    const onDone: HostCheck = { kind: 'address', origin: 'https://app.example', path: '/done' }
    const saved: HostCheck = { kind: 'text', text: 'Saved' }
    const noError: HostCheck = { kind: 'text', text: 'Error', absent: true }

    const hostChecks = { [placesOrder.testId]: [saved], [file]: [onDone, noError] }
    assert.deepEqual(hostChecksFor(hostChecks, placesOrder), [onDone, noError, saved])
    assert.deepEqual(hostChecksFor(hostChecks, signsIn), [onDone, noError])
    assert.deepEqual(hostChecksFor(hostChecks, other), [])

    const partial = { 'checkout > places an order': [saved], 'checkout.retest.ts': [saved], [file.toUpperCase()]: [saved] }
    assert.deepEqual(hostChecksFor(partial, placesOrder), [])
    assert.deepEqual(unmatchedHostCheckKeys(partial, [placesOrder, signsIn]), Object.keys(partial))

    assert.deepEqual(hostChecksFor<HostCheck>({}, { testId: 'toString', file: 'constructor' }), [])

    const mixed = { [file]: [onDone], [placesOrder.testId]: [saved], 'tests/other.retest.ts': [saved], [testId(file, 'deleted test')]: [saved] }
    assert.deepEqual(unmatchedHostCheckKeys(mixed, [placesOrder, signsIn]), ['tests/other.retest.ts', testId(file, 'deleted test')])
    assert.deepEqual(unmatchedHostCheckKeys(mixed, [other]), [file, placesOrder.testId, testId(file, 'deleted test')])
    assert.deepEqual(unmatchedHostCheckKeys({}, []), [])
  })

  test('hostCheckProblems validates shapes, kinds, origins, regex flags, text, timeouts and types', () => {
    const key = (index: number, field?: string): string => `hostChecks["a.retest.ts"][${index}]${field === undefined ? '' : `.${field}`}`
    const problems = (...checks: unknown[]): string[] => hostCheckProblems({ 'a.retest.ts': checks })

    assert.deepEqual(
      problems(
        { kind: 'address', origin: 'https://app.example' },
        { kind: 'address', app: 'web', origin: 'https://app.example/', path: /^\/done/i, name: 'done', timeoutMs: 1 },
        { kind: 'text', text: 'Saved', ignoreCase: true, absent: false, timeoutMs: maxTimeout },
        { kind: 'text', text: 'Saved', path: undefined, ignoreCase: undefined },
      ),
      [],
    )
    assert.deepEqual(hostCheckProblems({}), [])
    assert.deepEqual(hostCheckProblems({ 'a.retest.ts': [] }), [])

    assert.deepEqual(hostCheckProblems([]), ['hostChecks: expected lists of checks by test id or file, received array'])
    assert.deepEqual(hostCheckProblems(null), ['hostChecks: expected lists of checks by test id or file, received null'])
    assert.deepEqual(hostCheckProblems({ 'a.retest.ts': { kind: 'text', text: 'x' } }), ['hostChecks["a.retest.ts"]: expected a list of checks, received object'])
    assert.deepEqual(problems('text'), [`${key(0)}: expected a check, received "text"`])

    assert.deepEqual(problems({ origin: 'https://app.example' }), [`${key(0, 'kind')}: missing required key`])
    assert.deepEqual(problems({ kind: 'title', text: 'Done' }), [`${key(0, 'kind')}: expected one of "address", "text", received "title"`])
    assert.deepEqual(problems({ kind: 'address', origin: 'https://app.example', pathh: '/done' }), [`${key(0, 'pathh')}: unknown key`])
    assert.deepEqual(problems({ kind: 'text', text: 'Saved', path: '/done' }), [`${key(0, 'path')}: unknown key`])

    assert.deepEqual(problems({ kind: 'address' }), [`${key(0, 'origin')}: missing required key`])
    for (const origin of ['ftp://app.example', 'https://app.example/done', 'app.example', '', 7]) {
      assert.deepEqual(problems({ kind: 'address', origin }), [
        `${key(0, 'origin')}: expected an http or https origin such as https://example.com, received ${JSON.stringify(origin)}`,
      ])
    }

    assert.deepEqual(problems({ kind: 'address', origin: 'https://app.example', path: /done/g }), [`${key(0, 'path')}: expected a RegExp without the g or y flag, received /done/g`])
    assert.deepEqual(problems({ kind: 'address', origin: 'https://app.example', path: /done/iy }), [`${key(0, 'path')}: expected a RegExp without the g or y flag, received /done/iy`])
    assert.deepEqual(problems({ kind: 'address', origin: 'https://app.example', path: ['/done'] }), [`${key(0, 'path')}: expected a string or a RegExp, received array`])

    assert.deepEqual(problems({ kind: 'text' }), [`${key(0, 'text')}: missing required key`])
    for (const text of ['', ' \n\t ', 42]) assert.deepEqual(problems({ kind: 'text', text }), [`${key(0, 'text')}: expected text to look for, received ${JSON.stringify(text)}`])

    for (const timeoutMs of [0, -1, 1.5, maxTimeout + 1, '100', Number.NaN]) {
      assert.deepEqual(problems({ kind: 'text', text: 'Saved', timeoutMs }), [
        `${key(0, 'timeoutMs')}: expected a whole number of milliseconds from 1 to ${maxTimeout}, received ${typeof timeoutMs === 'string' ? JSON.stringify(timeoutMs) : String(timeoutMs)}`,
      ])
    }

    assert.deepEqual(problems({ kind: 'text', text: 'Saved', app: 1, name: false, ignoreCase: 'yes', absent: 0 }), [
      `${key(0, 'app')}: expected string, received 1`,
      `${key(0, 'name')}: expected string, received false`,
      `${key(0, 'ignoreCase')}: expected boolean, received "yes"`,
      `${key(0, 'absent')}: expected boolean, received 0`,
    ])

    const found = hostCheckProblems({
      'a.retest.ts > saves': [{ kind: 'text', text: '' }, { kind: 'address', origin: 'https://app.example', path: /x/g }],
      'b.retest.ts': [{ kind: 'nope' }],
    })
    assert.deepEqual(found, [
      'hostChecks["a.retest.ts > saves"][0].text: expected text to look for, received ""',
      'hostChecks["a.retest.ts > saves"][1].path: expected a RegExp without the g or y flag, received /x/g',
      'hostChecks["b.retest.ts"][0].kind: expected one of "address", "text", received "nope"',
    ])
  })
})

describe('observedRecord and observation ids', () => {
  test('keeps everything a look saw, emptyStep, older records, and truncates safely', () => {
    const record = observedRecord(observationOf([{ text: 'Saved', visible: true }], 'Ada', { checked: false, enabled: false }))
    assert.deepEqual(record, {
      count: 1,
      visible: true,
      text: { text: 'Saved', truncated: false, length: 5 },
      value: { text: 'Ada', truncated: false, length: 3 },
      checked: false,
      enabled: false,
      items: [{ text: { text: 'Saved', truncated: false, length: 5 }, visible: true }],
      itemsTruncated: false,
    })
    assert.deepEqual(parse(observedRecordSchema, JSON.parse(JSON.stringify(record))), { ok: true, value: record })

    const empty = observedRecord({ ...observationOf([]), emptyStep: { step: 1, matched: 3 } })
    assert.deepEqual(empty.emptyStep, { step: 1, matched: 3 })
    assert.equal(parse(observedRecordSchema, JSON.parse(JSON.stringify(empty))).ok, true)
    const older = { count: 0, visible: null, text: null, value: null, items: [], itemsTruncated: false }
    assert.equal(parse(observedRecordSchema, older).ok, true, 'a run recorded before checked and enabled still reads')

    assert.deepEqual(observedRecord(observationOf([])), { count: 0, visible: null, text: null, value: null, checked: null, enabled: null, items: [], itemsTruncated: false })
    const many = observedRecord(observationOf(Array.from({ length: 101 }, (_, index) => ({ text: `Task ${index}`, visible: true }))))
    assert.equal(many.count, 101)
    assert.equal(many.items.length, 100)
    assert.equal(many.itemsTruncated, true)
    assert.equal(many.text, null)

    assert.equal(observedTextLimit, 4096)
    assert.equal(observedItemTextLimit, 512)
    const long = 'a'.repeat(4095) + '\u{1F600}' + 'b'.repeat(10)
    const cut = observedRecord(observationOf([{ text: long, visible: true }], long))
    assert.deepEqual(cut.text, { text: 'a'.repeat(4095), truncated: true, length: long.length })
    assert.deepEqual(cut.value, cut.text)
    assert.deepEqual(cut.items[0]?.text, { text: 'a'.repeat(512), truncated: true, length: long.length })
    const item = 'c'.repeat(511) + '\u{1F600}'
    assert.deepEqual(observedRecord(observationOf([{ text: item, visible: true }, { text: 'x', visible: false }])).items[0]?.text, {
      text: 'c'.repeat(511),
      truncated: true,
      length: 513,
    })
  })

  test('R1 (D143): withholds password/secure/secret values, withheld text, and withheld read facts', () => {
    const field = (value: string | null, valueWithheld?: 'password' | 'secret' | 'secure') => ({ ...observationOf([{ text: '', visible: true }], value), ...(valueWithheld === undefined ? {} : { valueWithheld }) })
    const reversed = observedRecord(field('eulav-2424-drac', 'secret'))
    assert.equal(reversed.value, null)
    assert.equal(reversed.valueWithheld, 'secret')
    assert.equal(JSON.stringify(reversed).includes('eulav'), false)
    assert.deepEqual(parse(observedRecordSchema, JSON.parse(JSON.stringify(reversed))), { ok: true, value: reversed })
    for (const value of ['pw-canary-4471-xj', 'plain-typed', '', '{{password}}']) {
      const record = observedRecord(field(value, 'password'))
      assert.deepEqual([record.value, record.valueWithheld], [null, 'password'], value)
    }
    for (const value of ['', '{{card}}', '{{card}}{{password}}']) {
      const kept = observedRecord(field(value, 'secret'))
      assert.deepEqual([kept.value?.text, kept.valueWithheld], [value, undefined], value)
    }
    for (const value of ['pw-canary-4471-xj', '\u2022\u2022\u2022\u2022', '', null]) {
      const record = observedRecord(field(value, 'secure'))
      assert.deepEqual([record.value, record.valueWithheld], [null, 'secure'], String(value))
    }
    assert.deepEqual(
      [field('Ada'), field('Ada {{card}}', 'secret'), field('{{card', 'secret'), field(null, 'password'), field('', 'password'), field(null, 'secure'), field(null, 'secret')].map(valueWithheldFromRecord),
      [undefined, 'secret', 'secret', 'password', 'password', 'secure', undefined],
    )
    assert.equal(parse(observedRecordSchema, { ...reversed, valueWithheld: 'other' }).ok, false)

    const look = { ...observationOf([{ text: '', visible: true }], 'pw-canary-4471-xj'), valueWithheld: 'password' as const }
    assert.deepEqual(withValueWithheld(look), { ...look, value: null })
    const plain = observationOf([{ text: '', visible: true }], 'Ada')
    assert.equal(withValueWithheld(plain), plain)
    const placeholder = { ...observationOf([{ text: '', visible: true }], '{{card}}'), valueWithheld: 'secret' as const }
    assert.equal(withValueWithheld(placeholder), placeholder)

    const typed = 'note-canary-qwer'
    const textLook = {
      ...observationOf([{ text: `Key ${typed.toUpperCase()} Saved`, visible: true }]),
      textWithheld: { text: 'Key [withheld] Saved', items: ['Key [withheld] Saved'] },
    }
    const written = textAsWritten(textLook)
    assert.deepEqual([written.text, written.items, 'textWithheld' in written], ['Key [withheld] Saved', [{ text: 'Key [withheld] Saved', visible: true }], false])
    const record = observedRecord(textLook)
    assert.deepEqual([record.text?.text, record.items.map((item) => item.text.text), record.textWithheld], ['Key [withheld] Saved', ['Key [withheld] Saved'], true])
    assert.deepEqual(parse(observedRecordSchema, JSON.parse(JSON.stringify(record))), { ok: true, value: record })
    assert.equal(withValueWithheld(textLook).text, 'Key [withheld] Saved')
    for (const form of [typed, typed.toUpperCase()]) assert.equal(JSON.stringify([record, withValueWithheld(textLook)]).includes(form), false, form)
    const plainText = observationOf([{ text: 'Saved', visible: true }])
    assert.equal(textAsWritten(plainText), plainText)

    const withheldFact = { ...observationOf([{ text: '', visible: true }], 'x'), facts: { attribute: '4242 4242', withheld: 'secret' as const } }
    assert.deepEqual(observedRecord(withheldFact).read, { withheld: 'secret' })
  })

  test('the schema refuses malformed observation records, and observation ids validate cleanly', () => {
    const record = observedRecord(observationOf([{ text: 'Saved', visible: true }]))
    assert.equal(parse(observedRecordSchema, { ...record, text: 'Saved' }).ok, false)
    assert.equal(parse(observedRecordSchema, { ...record, count: -1 }).ok, false)
    assert.equal(parse(observedRecordSchema, { ...record, items: [{ text: 'Saved', visible: true }] }).ok, false)
    assert.equal(parse(observedRecordSchema, { ...record, html: '<p>Saved</p>' }).ok, false)

    assert.deepEqual([1, 2, 13].map(formatObservationId), ['o1', 'o2', 'o13'])
    for (const sequence of [0, -1, 1.5, Number.NaN, 2 ** 53]) assert.throws(() => formatObservationId(sequence), RangeError)
    for (const id of ['o1', 'o9', 'o10', 'o123456']) assert.equal(isObservationId(id), true, id)
    for (const id of ['', 'o', 'o0', 'o01', 'O1', '1', 'o-1', 'o1.5', ' o1', 'o1 ', 'o1\n', 'observation-1', 'oo1']) {
      assert.equal(isObservationId(id), false, JSON.stringify(id))
    }
  })
})
