import type { Observation } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { formatValue } from '../../src/api/format-value.ts'
import { pollDelay } from '../../src/assertions/look-until.ts'
import { locatorCheck, pageCheck, textCheck, visibleCheck } from '../../src/protocol/locator-checks.ts'
import { checkText, normalizeText, quoteText, shorten, textComparison } from '../../src/protocol/text.ts'
import { observationOf } from '../support/observation.ts'

describe('text comparison', () => {
  test('trims both ends and reads each run of spaces or line breaks as one space', () => {
    assert.equal(normalizeText('  Release\n\t  checklist \r\n'), 'Release checklist')
    assert.equal(normalizeText('a  b'), 'a b')
    assert.equal(normalizeText(''), '')
    assert.equal(normalizeText(' \n '), '')
  })

  test('changes nothing else: case, punctuation and inner characters count', () => {
    assert.notEqual(normalizeText('Release Checklist'), normalizeText('Release checklist'))
    assert.notEqual(normalizeText('Release checklist.'), normalizeText('Release checklist'))
    assert.notEqual(normalizeText('Releasechecklist'), normalizeText('Release checklist'))
    assert.equal(normalizeText('Saving…'), 'Saving…')
  })

  test('the rule is written out for every result', () => {
    assert.equal(textComparison, 'whole text, zero-width spaces and soft hyphens dropped, ends trimmed, each run of spaces or line breaks read as one space')
  })
})

describe('checkText (C-045)', () => {
  test('reads text as the checks of Playwright do: invisible characters dropped, ends trimmed, each run of whitespace one space', () => {
    assert.equal(checkText('  Re\u00adlease\n  check\u200blist '), 'Release checklist')
    assert.equal(checkText('\u200b'), '')
    assert.notEqual(checkText('Release Checklist'), checkText('Release checklist'), 'case counts')
    assert.equal(checkText('Saving\u2026'), 'Saving\u2026')
  })

  test('a string check meets text that differs only by an invisible character, and a RegExp meets the text as the page has it', () => {
    const shy = observationOf([{ text: '  Re\u00adlease checklist\n', visible: true }])
    assert.equal(textCheck('Release checklist').passes(shy), true)
    assert.equal(locatorCheck({ matcher: 'toContainText', text: 'lease check' }).passes(shy), true)
    assert.equal(locatorCheck({ matcher: 'toHaveText', pattern: { pattern: '^Release checklist$', flags: '' } }).passes(shy), false)
    assert.equal(locatorCheck({ matcher: 'toHaveText', pattern: { pattern: 'Re\u00adlease', flags: '' } }).passes(shy), true)
    assert.equal(locatorCheck({ matcher: 'toHaveText', texts: ['Release checklist'] }).passes(shy), true)
    assert.equal(locatorCheck({ matcher: 'toHaveText', texts: [{ pattern: '^Release', flags: '' }] }).passes(shy), false)
  })

  test('a title compares the same way', () => {
    const look = { url: 'http://127.0.0.1:4173/', title: 'Task\u00adlist' }
    assert.equal(pageCheck({ matcher: 'toHaveTitle', title: 'Tasklist' }).passes(look), true)
    assert.equal(pageCheck({ matcher: 'toHaveTitle', pattern: { pattern: '^Tasklist$', flags: '' } }).passes(look), false)
  })
})

describe('locator checks', () => {
  const one = (text: string, visible = true): Observation => observationOf([{ text, visible }])
  const twice = observationOf([{ text: 'x', visible: true }, { text: 'x', visible: true }])
  const none = observationOf([])

  test('toHaveText needs exactly one element whose whole text matches', () => {
    const check = textCheck('Release checklist')
    assert.equal(check.passes(one('\n Release   checklist ')), true)
    assert.equal(check.passes(one('Release checklist!')), false)
    assert.equal(check.passes(one('Release')), false, 'no substring match')
    assert.equal(check.passes(twice), false)
    assert.equal(check.passes(none), false)
    assert.equal(check.comparison, textComparison)
    assert.equal(
      check.mismatch(one('Draft'), "getByTestId('saved-task')"),
      `getByTestId('saved-task') has text "Draft", expected "Release checklist". Compared ${textComparison}.`,
    )
  })

  test('an empty expected text matches an element with no text', () => {
    assert.equal(textCheck('').passes(one('  ')), true)
  })

  test('toBeVisible needs exactly one visible element', () => {
    const check = visibleCheck()
    assert.equal(check.passes(one('x')), true)
    assert.equal(check.passes(one('x', false)), false)
    assert.equal(check.passes(twice), false)
    assert.equal(check.actual(one('x', false)), 'hidden')
    assert.equal(check.actual(none), null)
  })
})

describe('polling', () => {
  test('looks at once, then backs off to twice a second', () => {
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5, 50].map(pollDelay),
      [0, 50, 100, 250, 500, 500, 500],
    )
  })
})

describe('message formatting', () => {
  test('long values are cut for messages', () => {
    assert.equal(quoteText('short'), '"short"')
    assert.equal(quoteText('x'.repeat(300)), `"${'x'.repeat(200)}"…`)
    assert.equal(shorten('y'.repeat(201)), `${'y'.repeat(200)}…`)
    assert.equal(formatValue('text'), "'text'")
    assert.equal(formatValue({ a: [1, 2] }), '{ a: [ 1, 2 ] }')
  })
})
