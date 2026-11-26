import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { readHolderSettings } from '../../src/session/settings.ts'
import { longestMessage, readReply, readRequest, refusedAs, wireName, wireVersion, writeReply, writeRequest } from '../../src/session/wire.ts'

const context = { id: 'c-1', retest: '0.6.0', config: '/work/shop/retest.config.ts' }

function line(value: Record<string, unknown>): string {
  return JSON.stringify({ wire: wireName, version: wireVersion, ...context, call: 'list', args: {}, ...value })
}

describe('the session wire', () => {
  test('a call travels as one line of JSON with the wire name and version, and reads back as it was sent', () => {
    const sent = writeRequest({ ...context, starter: 'mark' }, { call: 'open', args: { app: 'web\nadmin' } })
    assert.equal(sent.indexOf('\n'), sent.length - 1, 'a value with a newline still travels on one line')
    const read = readRequest(sent.trimEnd())
    assert.ok(read.ok, read.ok ? '' : read.failure.message)
    assert.deepEqual(read.request, { wire: wireName, version: wireVersion, id: 'c-1', retest: '0.6.0', config: '/work/shop/retest.config.ts', starter: 'mark', call: 'open', args: { app: 'web\nadmin' } })
  })

  test('an answer and a failure each travel as one line and read back as they were sent', () => {
    const answered = readReply(writeReply('c-1', { ok: true, answer: { sessions: [], holder: null } }).trimEnd())
    assert.ok(answered.ok)
    assert.deepEqual(answered.reply, { wire: wireName, version: wireVersion, id: 'c-1', ok: true, answer: { sessions: [], holder: null } })
    const failure = { class: 'usage' as const, message: 'There is no session s7.', details: { refused: 'unknown-session', session: 's7' } }
    const failed = readReply(writeReply('c-1', { ok: false, failure }).trimEnd())
    assert.ok(failed.ok)
    assert.deepEqual(failed.reply, { wire: wireName, version: wireVersion, id: 'c-1', ok: false, failure })
  })

  test('a line that is not a call of this wire is refused by name, under the id it carried', () => {
    const cases: [string, string][] = [
      ['not json', 'bad-request'],
      [JSON.stringify({ wire: 'something-else', version: 1 }), 'bad-request'],
      [line({ version: 2 }), 'wire-version'],
      [line({ call: 'fly' }), 'unknown-call'],
      [line({ color: 'blue' }), 'bad-request'],
      [line({ call: 'open', args: { app: 5 } }), 'bad-request'],
      [line({ call: 'open', args: { app: 'web', headed: true } }), 'bad-request'],
      [line({ call: 'list', args: { session: 's1' } }), 'bad-request'],
      [line({ args: [] }), 'bad-request'],
      [line({ config: '' }), 'bad-request'],
      [line({ starter: 7 }), 'bad-request'],
    ]
    for (const [text, refused] of cases) {
      const read = readRequest(text)
      assert.equal(read.ok, false, text)
      if (read.ok) continue
      assert.equal(refusedAs(read.failure), refused, `${text}: ${read.failure.message}`)
    }
    const other = readRequest(line({ version: 2 }))
    assert.ok(!other.ok)
    assert.equal(other.id, 'c-1', 'the refusal answers the id the call carried')
    assert.match(other.failure.message, /speaks version 1 of the session wire, and the call came in version 2\./)
  })

  test('a look and a try are read with their arguments, and arguments that do not fit are refused', () => {
    const looked = readRequest(line({ call: 'look', args: { session: 's1', in: 'main' } }))
    assert.ok(looked.ok)
    assert.deepEqual(looked.request.args, { session: 's1', in: 'main' })
    const tried = readRequest(line({ call: 'try', args: { line: "await page.getByRole('button').click()" } }))
    assert.ok(tried.ok)
    assert.deepEqual(tried.request.args, { line: "await page.getByRole('button').click()" })
    for (const args of [{}, { line: 7 }, { line: 'x', force: true }]) {
      const read = readRequest(line({ call: 'try', args }))
      assert.equal(read.ok ? undefined : refusedAs(read.failure), 'bad-request', JSON.stringify(args))
    }
    const where = readRequest(line({ call: 'look', args: { in: 3 } }))
    assert.equal(where.ok ? undefined : refusedAs(where.failure), 'bad-request')
  })

  test('an answer that is not one of the wire is read as a problem, never as an answer', () => {
    const cases = [
      'not json',
      JSON.stringify({ wire: wireName, version: 2, id: 'c', ok: true, answer: {} }),
      JSON.stringify({ wire: wireName, version: 1, id: 'c', ok: false, failure: { class: 'nope', message: 'x' } }),
      JSON.stringify({ wire: wireName, version: 1, id: 'c', ok: true }),
      JSON.stringify({ wire: wireName, version: 1, ok: true, answer: {} }),
      JSON.stringify({ wire: wireName, version: 1, id: 'c', ok: true, answer: {}, extra: 1 }),
    ]
    for (const text of cases) assert.equal(readReply(text).ok, false, text)
  })

  test('a message may be up to 4 MiB long', () => {
    assert.equal(longestMessage, 4 * 1024 * 1024)
  })
})

describe('the holder settings', () => {
  test('a session waits thirty minutes for a call and stays open two hours unless the environment says otherwise', () => {
    assert.deepEqual(readHolderSettings({}), { ok: true, settings: { idleMs: 1_800_000, holdMs: 7_200_000 } })
    assert.deepEqual(readHolderSettings({ RETEST_SESSION_IDLE_MS: '600000', RETEST_SESSION_HOLD_MS: '900000' }), { ok: true, settings: { idleMs: 600_000, holdMs: 900_000 } })
  })

  test('a setting that is not a whole number of milliseconds is refused by name', () => {
    for (const text of ['0', '-5', '1.5', '30m', '99999999999']) {
      const read = readHolderSettings({ RETEST_SESSION_IDLE_MS: text })
      assert.equal(read.ok, false, text)
      if (read.ok) continue
      assert.equal(refusedAs(read.failure), 'holder-settings')
      assert.match(read.failure.message, /^RETEST_SESSION_IDLE_MS must be a whole number of milliseconds/)
    }
  })
})
