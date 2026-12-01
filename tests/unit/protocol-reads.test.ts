import assert from 'node:assert/strict'
import { test } from 'node:test'
import { commandResultSchema, pageCommandSchema } from '../../src/protocol/commands.ts'
import { observedRecord } from '../../src/protocol/observation-record.ts'
import { childMessageSchema, parentMessageSchema } from '../../src/protocol/messages.ts'
import { describeRead, readAnswerSchema, readRequestProblem, readRequestSchema } from '../../src/protocol/reads.ts'
import { parse } from '../../src/protocol/schema.ts'
import { observationOf } from '../support/observation.ts'

// Lane D6: every read and wait crosses to the runner as data the protocol checks, and an unknown form is refused.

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

test('a read is named as the test wrote it', () => {
  assert.equal(describeRead({ kind: 'element', locator: status, read: { method: 'getAttribute', name: 'href' } }), "getByTestId('status').getAttribute('href')")
  assert.equal(describeRead({ kind: 'waitFor', locator: status, state: 'visible' }), "getByTestId('status').waitFor()")
  assert.equal(describeRead({ kind: 'waitFor', locator: status, state: 'hidden' }), "getByTestId('status').waitFor({ state: 'hidden' })")
  assert.equal(describeRead({ kind: 'waitForURL', url: '**/done', waitUntil: 'load' }), "page.waitForURL('**/done')")
  assert.equal(describeRead({ kind: 'waitForURL', url: { pattern: 'done$', flags: 'i' }, waitUntil: 'commit' }), "page.waitForURL(/done$/i, { waitUntil: 'commit' })")
  assert.equal(describeRead({ kind: 'waitForLoadState', state: 'load' }), 'page.waitForLoadState()')
  assert.equal(describeRead({ kind: 'waitForTimeout', ms: 250 }), 'page.waitForTimeout(250)')
  assert.equal(readRequestProblem({ kind: 'waitForURL', url: { pattern: '(', flags: '' }, waitUntil: 'load' })?.startsWith('page.waitForURL() takes a regular expression JavaScript can read'), true)
})

test("a read's record keeps its cut: each text cut as a look's, the first hundred of every match's text, and why a fact was withheld", () => {
  const texts = Array.from({ length: 120 }, (_, index) => `${index} ${'w'.repeat(600)}`)
  const record = observedRecord({ ...observationOf([]), facts: { texts, textContent: 'x'.repeat(5000) } })
  assert.equal(record.read?.texts?.length, 100)
  assert.equal(record.read?.texts?.[0]?.truncated, true)
  assert.equal(record.read?.textsTruncated, true)
  assert.equal(record.read?.textContent?.text.length, 4096)
  assert.deepEqual(observedRecord({ ...observationOf([]), facts: { withheld: 'password' } }).read, { withheld: 'password' })
  assert.equal(observedRecord(observationOf([])).read, undefined, 'a look no read asked for records no read')
})
