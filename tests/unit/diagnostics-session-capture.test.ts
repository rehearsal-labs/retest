import type { DiagnosticIdentity, DiagnosticLimits, DiagnosticRecord } from '../../src/protocol/diagnostics.ts'
import type { Observation } from '../../src/diagnostics/observations.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { AttemptBudget, SessionCapture } from '../../src/diagnostics/session-capture.ts'
import { defaultDiagnosticLimits } from '../../src/protocol/diagnostics.ts'
import { Redactor } from '../../src/runner/redactor.ts'

const identity: DiagnosticIdentity = { testId: 'a.retest.ts > saves', attemptId: 'k3v9q0x2mb', app: 'web', sessionId: 'k3v9q0x2mb:web' }
const at = Date.UTC(2026, 9, 3)

function capture(limits: Partial<DiagnosticLimits> = {}, redactor: Redactor = new Redactor(), budget?: AttemptBudget): SessionCapture {
  return new SessionCapture({ identity, budget: budget ?? new AttemptBudget({ ...defaultDiagnosticLimits, ...limits }), redactor, startedAt: at })
}

function feed(target: SessionCapture, observations: readonly Observation[]): void {
  for (const observation of observations) target.observe(observation)
}

function types(records: readonly DiagnosticRecord[], requestId: string): string[] {
  return records.flatMap((record) => ('requestId' in record && record.type !== 'console' && record.requestId === requestId ? [record.type] : []))
}

describe('a session capture', () => {
  test('numbers what it keeps, and correlates each hop of a redirect with the one it led to', () => {
    const session = capture()
    feed(session, [
      { kind: 'console', consoleType: 'log', level: 'info', origin: 'page', text: 'hello', time: at },
      { kind: 'runtime_error', key: '1', errorKind: 'uncaught', message: 'Uncaught Error: boom', time: at, stack: [{ line: 1, column: 2 }] },
      { kind: 'request', key: 'r#1', method: 'GET', url: 'http://app.test/redirect?x=1', time: at },
      { kind: 'response', key: 'r#1', status: 302, time: at + 2, redirectedTo: 'r#2' },
      { kind: 'finished', key: 'r#1', time: at + 2, durationMs: 2 },
      { kind: 'request', key: 'r#2', method: 'GET', url: 'http://app.test/final', time: at + 2, redirectedFrom: 'r#1' },
      { kind: 'response', key: 'r#2', status: 200, contentType: 'text/html', time: at + 4, cache: 'none', serviceWorker: false },
      { kind: 'finished', key: 'r#2', time: at + 5, durationMs: 3, transferredBytes: 512 },
    ])
    const finished = session.finish('attempt_ended', at + 10)
    const ids = finished.records.map((record) => (record.type === 'console' || record.type === 'runtime_error' ? record.id : record.requestId))
    assert.deepEqual(ids, ['c1', 'e1', 'n1', 'n1', 'n1', 'n2', 'n2', 'n2'])
    const redirect = finished.records.find((record) => record.type === 'network.response' && record.requestId === 'n1')
    assert.equal(redirect?.type === 'network.response' ? redirect.redirectedTo : undefined, 'n2')
    const next = finished.records.find((record) => record.type === 'network.request' && record.requestId === 'n2')
    assert.equal(next?.type === 'network.request' ? next.redirectedFrom : undefined, 'n1')
    assert.equal(next?.type === 'network.request' ? next.url : undefined, 'http://app.test/final')
    assert.ok(finished.records.every((record) => record.sessionId === identity.sessionId && record.attemptId === identity.attemptId))
    assert.deepEqual(finished.console, { state: 'complete', entries: 1, errors: 0, warnings: 0, runtimeErrors: 1, handledLater: 0, dropped: 0, truncated: 0, bytes: finished.console.state === 'complete' ? finished.console.bytes : 0 })
    assert.ok(finished.network.state === 'complete' && finished.network.requests === 2 && finished.network.pending === 0)
    assert.equal(finished.startedAt, new Date(at).toISOString())
    assert.equal(finished.endedAt, new Date(at + 10).toISOString())
  })

  test('keeps an HTTP error apart from a transport failure, and a cancellation apart from both', () => {
    const session = capture()
    feed(session, [
      { kind: 'request', key: 'a', method: 'GET', url: 'http://app.test/missing', time: at },
      { kind: 'response', key: 'a', status: 404, time: at },
      { kind: 'finished', key: 'a', time: at, durationMs: 1 },
      { kind: 'request', key: 'b', method: 'GET', url: 'http://127.0.0.1:9/refused', time: at },
      { kind: 'failed', key: 'b', time: at, reason: 'net::ERR_CONNECTION_REFUSED' },
      { kind: 'request', key: 'c', method: 'GET', url: 'http://app.test/left', time: at },
      { kind: 'failed', key: 'c', time: at, reason: 'net::ERR_ABORTED', canceled: true },
    ])
    const { network, records } = session.finish('attempt_ended')
    assert.ok(network.state === 'complete')
    assert.deepEqual([network.httpErrors, network.transportFailures, network.canceled], [1, 1, 1])
    assert.deepEqual(types(records, 'n1'), ['network.request', 'network.response', 'network.finished'])
    assert.deepEqual(types(records, 'n2'), ['network.request', 'network.failed'])
    const finished = records.find((record) => record.type === 'network.finished')
    assert.equal(finished?.type === 'network.finished' ? finished.transferredBytes : 'absent', undefined, 'a size the engine did not give is absent, never zero')
  })

  test('counts a failure that ends an error answer with no body once, as the HTTP error, and a rejection handled later apart', () => {
    const session = capture()
    feed(session, [
      { kind: 'request', key: 'a', method: 'GET', url: 'http://app.test/empty-404', time: at },
      { kind: 'response', key: 'a', status: 404, time: at },
      { kind: 'failed', key: 'a', time: at, reason: 'net::ERR_HTTP_RESPONSE_CODE_FAILURE' },
      { kind: 'request', key: 'b', method: 'GET', url: 'http://app.test/streaming', time: at },
      { kind: 'response', key: 'b', status: 200, time: at },
      { kind: 'failed', key: 'b', time: at, reason: 'net::ERR_CONNECTION_RESET' },
      { kind: 'runtime_error', key: '1', errorKind: 'unhandled_rejection', message: 'Uncaught (in promise) Error: late', time: at, stack: [] },
      { kind: 'runtime_error', key: '2', errorKind: 'uncaught', message: 'Uncaught Error: boom', time: at, stack: [] },
      { kind: 'revoked', key: '1' },
    ])
    const { network, console } = session.finish('attempt_ended')
    assert.ok(network.state === 'complete' && console.state === 'complete')
    assert.deepEqual([network.httpErrors, network.transportFailures], [1, 1], 'a body cut after a 200 is still a transport failure')
    assert.deepEqual([console.runtimeErrors, console.handledLater], [1, 1])
  })

  test('marks every hop still open with how far it got and why, once, whatever ends it', () => {
    const session = capture()
    feed(session, [
      { kind: 'request', key: 'a', method: 'GET', url: 'http://app.test/sent', time: at },
      { kind: 'request', key: 'b', method: 'GET', url: 'http://app.test/answered', time: at },
      { kind: 'response', key: 'b', status: 200, time: at },
      { kind: 'request', key: 'c', method: 'GET', url: 'http://app.test/streaming', time: at },
      { kind: 'response', key: 'c', status: 200, time: at },
      { kind: 'data', key: 'c' },
    ])
    const first = session.finish('run_interrupted', at + 5)
    const pending = first.records.filter((record) => record.type === 'network.pending')
    assert.deepEqual(pending.map((record) => (record.type === 'network.pending' ? [record.requestId, record.lastState, record.reason] : [])), [
      ['n1', 'requested', 'run_interrupted'],
      ['n2', 'responded', 'run_interrupted'],
      ['n3', 'receiving', 'run_interrupted'],
    ])
    assert.equal(session.finish('attempt_ended'), first, 'the first ending stands')
  })

  test('a loss makes both kinds partial, marks open hops with it, and ends the capture at that moment', () => {
    const session = capture()
    feed(session, [
      { kind: 'console', consoleType: 'log', level: 'info', origin: 'page', text: 'before', time: at },
      { kind: 'request', key: 'a', method: 'GET', url: 'http://app.test/hang', time: at },
    ])
    session.lost({ kind: 'page_crashed', reason: 'the page crashed', time: at + 3 })
    session.observe({ kind: 'console', consoleType: 'log', level: 'info', origin: 'page', text: 'after', time: at + 4 })
    const finished = session.finish('attempt_ended', at + 9)
    assert.ok(finished.console.state === 'partial')
    assert.equal(finished.console.reason, `the page crashed at ${new Date(at + 3).toISOString()}, and nothing after it was captured`)
    assert.ok(finished.network.state === 'partial' && finished.network.pending === 1)
    assert.deepEqual(finished.records.flatMap((record) => (record.type === 'console' ? [record.text.text] : [])), ['before'])
    const pending = finished.records.find((record) => record.type === 'network.pending')
    assert.equal(pending?.type === 'network.pending' ? pending.reason : undefined, 'page_crashed')
    assert.equal(finished.endedAt, new Date(at + 3).toISOString())
  })

  test('redacts every text before it cuts it, cleans every address, and holds back a cut that may start a secret', () => {
    const redactor = new Redactor()
    redactor.learn('password', 'hunter2-value')
    const session = capture({ textLength: 41 }, redactor)
    const huge = `${'x'.repeat(155)}hunter2-va`
    feed(session, [
      { kind: 'console', consoleType: 'log', level: 'info', origin: 'page', text: 'token hunter2-value at http://app.test/p?token=hunter2-value', time: at },
      { kind: 'console', consoleType: 'log', level: 'info', origin: 'page', text: `${huge}lue and more`, time: at },
      { kind: 'request', key: 'a', method: 'GET', url: 'http://app.test/echo/hunter2-value?q=1', time: at },
    ])
    const { records, console } = session.finish('attempt_ended')
    const [first, second] = records.flatMap((record) => (record.type === 'console' ? [record.text] : []))
    assert.deepEqual(first, { text: 'token {{password}} at http://app.test/p?…', truncated: false, length: 41 })
    assert.equal(second?.truncated, true)
    assert.equal(second?.length, huge.length + 'lue and more'.length)
    assert.equal(second?.text.includes('hunter2'), false)
    const request = records.find((record) => record.type === 'network.request')
    assert.equal(request?.type === 'network.request' ? request.url : undefined, 'http://app.test/echo/{{password}}?…')
    assert.ok(console.state === 'complete' && console.truncated === 1, 'only the long message was cut')
  })

  test('finds a secret with quotes and backslashes, and one in a function source past any cut, before writing them', () => {
    const redactor = new Redactor()
    redactor.learn('password', 'pa"ss\\word9')
    redactor.learn('token', 'SECRETSECRETSECRET20')
    const session = capture({}, redactor)
    // A console line holds a value as the page wrote it, quotes and backslashes unescaped, and a function's whole source.
    const objectText = '{short: "pa"ss\\word9"}'
    const functionSource = `() => "${'z'.repeat(63)}SECRETSECRETSECRET20"`
    feed(session, [
      { kind: 'console', consoleType: 'log', level: 'info', origin: 'page', text: objectText, time: at },
      { kind: 'console', consoleType: 'log', level: 'info', origin: 'page', text: functionSource, time: at },
    ])
    const texts = session.finish('attempt_ended').records.flatMap((record) => (record.type === 'console' ? [record.text.text] : []))
    assert.deepEqual(texts, ['{short: "{{password}}"}', `() => "${'z'.repeat(63)}{{token}}"`])
    assert.equal(JSON.stringify(texts).includes('ss\\\\word9'), false, 'not even in its escaped form')
  })

  test('drops what arrives past the entry limit, counts it, and makes the kind partial', () => {
    const session = capture({ consoleEntries: 2 })
    for (let index = 0; index < 5; index += 1) session.observe({ kind: 'console', consoleType: 'log', level: 'error', origin: 'page', text: `m${index}`, time: at })
    const { console, records } = session.finish('attempt_ended')
    assert.ok(console.state === 'partial')
    assert.deepEqual([console.entries, console.errors, console.dropped], [2, 2, 3])
    assert.equal(console.reason, "3 messages over the attempt's limits were dropped")
    assert.deepEqual(records.map((record) => (record.type === 'console' ? record.id : '')), ['c1', 'c2'])
  })

  test('keeps a hop only while the attempt can hold its later records, so a kept hop never loses its response', () => {
    const budget = new AttemptBudget({ ...defaultDiagnosticLimits, networkBytes: 12_000 })
    const session = capture({}, new Redactor(), budget)
    for (let index = 0; index < 10; index += 1) session.observe({ kind: 'request', key: `k${index}`, method: 'GET', url: `http://app.test/${index}`, time: at })
    for (let index = 0; index < 10; index += 1) {
      session.observe({ kind: 'response', key: `k${index}`, status: 200, statusText: 'OK'.repeat(200), contentType: 'text/plain', time: at })
      session.observe({ kind: 'failed', key: `k${index}`, time: at, reason: 'net::ERR_FAILED'.repeat(30), blocked: 'other'.repeat(30) })
    }
    const { network, records } = session.finish('attempt_ended')
    assert.ok(network.state === 'partial' && network.dropped > 0 && network.requests > 0, JSON.stringify(network))
    assert.ok(network.bytes <= 12_000, `the artifact holds ${network.bytes} bytes`)
    for (const record of records) if (record.type === 'network.request') assert.deepEqual(types(records, record.requestId), ['network.request', 'network.response', 'network.failed'])
  })

  test('shares the attempt limits between its sessions', () => {
    const budget = new AttemptBudget({ ...defaultDiagnosticLimits, requests: 3 })
    const one = capture({}, new Redactor(), budget)
    const two = capture({}, new Redactor(), budget)
    for (let index = 0; index < 2; index += 1) {
      one.observe({ kind: 'request', key: `a${index}`, method: 'GET', url: 'http://app.test/a', time: at })
      two.observe({ kind: 'request', key: `b${index}`, method: 'GET', url: 'http://app.test/b', time: at })
    }
    const first = one.finish('attempt_ended').network
    const second = two.finish('attempt_ended').network
    assert.equal((first.state === 'complete' || first.state === 'partial' ? first.requests : 0) + (second.state === 'complete' || second.state === 'partial' ? second.requests : 0), 3)
    assert.equal(budget.requests, 3)
  })

  test('counts an event it could not read and says so', () => {
    const session = capture()
    session.unreadable('response')
    session.unreadable('console')
    const { console, network } = session.finish('attempt_ended')
    assert.deepEqual([console.state === 'partial' ? console.reason : '', network.state === 'partial' ? network.reason : ''], ['1 console event from the browser could not be read', '1 network event from the browser could not be read'])
  })
})

// Playwright's names for the page events its collector reads, as the collector passes them to the capture.
test("a session capture counts an unreadable Playwright event, and requests past its collector's limit, under the kind each belongs to", () => {
  const networkCapture = capture()
  networkCapture.unreadable('response')
  networkCapture.limited('request', 2)
  const fromNetwork = networkCapture.finish('attempt_ended', at + 1000)
  assert.ok(fromNetwork.network.state === 'partial', `the network is not complete: ${JSON.stringify(fromNetwork.network)}`)
  assert.equal(fromNetwork.network.reason, "1 network event from the browser could not be read; 2 requests over the collector's tracking limit were dropped")
  assert.equal(fromNetwork.network.dropped, 2)
  assert.equal(fromNetwork.console.state, 'complete', JSON.stringify(fromNetwork.console))
  const consoleCapture = capture()
  consoleCapture.unreadable('pageerror')
  const fromConsole = consoleCapture.finish('attempt_ended', at + 1000)
  assert.ok(fromConsole.console.state === 'partial' && fromConsole.console.reason === '1 console event from the browser could not be read', JSON.stringify(fromConsole.console))
  assert.equal(fromConsole.network.state, 'complete', JSON.stringify(fromConsole.network))
})

test('an unreadable event of a kind Retest does not know leaves neither kind complete', () => {
  const session = capture()
  session.unreadable('Browser.somethingNew')
  const finished = session.finish('attempt_ended', at + 1000)
  assert.ok(finished.console.state === 'partial' && finished.network.state === 'partial', JSON.stringify(finished))
})
