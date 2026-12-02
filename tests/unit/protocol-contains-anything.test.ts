import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkRecordProblem, containsAnything } from '../../src/protocol/locator-checks.ts'

// A toContainText() check that passes on any element proves nothing. The test's API refuses it before any look, and the
// runner, where a check is judged, refuses it from a process that speaks the protocol itself.

test('an empty or blank text, an empty list, a list that holds one, and a pattern that finds a match in any text pass on any element', () => {
  const pattern = (source: string, flags = '') => ({ pattern: source, flags })
  assert.equal(containsAnything({ matcher: 'toContainText', text: '' })?.kind, 'text')
  assert.equal(containsAnything({ matcher: 'toContainText', text: ' ​ ' })?.kind, 'text')
  assert.equal(containsAnything({ matcher: 'toContainText', texts: [] })?.kind, 'empty-list')
  assert.equal(containsAnything({ matcher: 'toContainText', texts: ['Milk', '  '] })?.kind, 'list')
  assert.equal(containsAnything({ matcher: 'toContainText', texts: ['Milk', pattern('.*')] })?.phrase, 'a list that holds the pattern /.*/, which finds a match in any text')
  for (const source of ['.*', 'x?', '(?:)', '^', '$', '[\\s\\S]*']) assert.equal(containsAnything({ matcher: 'toContainText', pattern: pattern(source, 'g') })?.kind, 'pattern', source)
})

test('a text or a pattern that needs something is a check that can fail', () => {
  assert.equal(containsAnything({ matcher: 'toContainText', text: 'Saved' }), undefined)
  assert.equal(containsAnything({ matcher: 'toContainText', texts: ['Milk', 'Bread'] }), undefined)
  assert.equal(containsAnything({ matcher: 'toContainText', pattern: { pattern: '^$', flags: '' } }), undefined, 'it needs an empty text')
  assert.equal(containsAnything({ matcher: 'toContainText', pattern: { pattern: 'Sav(ed|ing)', flags: 'i' } }), undefined)
  assert.equal(containsAnything({ matcher: 'toHaveText', text: '' }), undefined, 'toHaveText with an empty text needs an empty element')
})

test('the runner refuses such a check from a process that sends it itself', () => {
  assert.equal(checkRecordProblem({ matcher: 'toContainText', text: '' }), 'toContainText() with an empty text, which every element contains, so it passes on any element')
  assert.equal(checkRecordProblem({ matcher: 'toContainText', pattern: { pattern: 'x?', flags: '' } }), 'toContainText() with the pattern /x?/, which finds a match in any text, so it passes on any element')
  assert.equal(checkRecordProblem({ matcher: 'toContainText', text: 'Saved' }), undefined)
})
