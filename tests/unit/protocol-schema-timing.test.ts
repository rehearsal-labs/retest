import type { Clock } from '../../src/protocol/deadline.ts'
import type { LastRun } from '../../src/protocol/last-run.ts'
import type { PageFacts } from '../../src/protocol/page-facts.ts'
import type { Issue } from '../../src/protocol/schema.ts'
import type { StorageState } from '../../src/protocol/storage-state.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'
import { Deadline, elapsedMs, monotonicClock, smallestBudget } from '../../src/protocol/deadline.ts'
import { emulationSchema } from '../../src/protocol/emulation.ts'
import { errorMessage, failure, failureSchema, truncateText, withAlso, withLocation } from '../../src/protocol/failures.ts'
import * as protocol from '../../src/protocol/index.ts'
import { eventSchemaFileName, eventSchemaUrl, resultSchemaFileName, resultSchemaUrl } from '../../src/protocol/json-schemas.ts'
import { lastRunFile, lastRunSchema } from '../../src/protocol/last-run.ts'
import {
  cleanTitle,
  navigationCauseSchema,
  navigationDocumentSchema,
  pageFactsSchema,
  pageTitleLimit,
  recordedTitle,
  titleReadLimit,
} from '../../src/protocol/page-facts.ts'
import { describeValue, formatPath, isPlainObject, parse, s, toJsonSchema } from '../../src/protocol/schema.ts'
import { secretPlaceholder, secretRefSchema } from '../../src/protocol/secret.ts'
import { storageStateSchema } from '../../src/protocol/storage-state.ts'
import { defaultTimeouts, formatTimeouts, maxTimeout, mergeTimeouts, parseTimeouts, timeoutsSchema } from '../../src/protocol/timeouts.ts'
import { variantKey, variantSchema } from '../../src/protocol/variant.ts'
import * as runner from '../../src/runner/index.ts'

type AnySchema = Parameters<typeof parse>[0]

function schemaIssues(schema: AnySchema, value: unknown): Issue[] {
  const result = parse(schema, value)
  assert.equal(result.ok, false, `expected ${inspect(value)} to be rejected`)
  return result.ok ? [] : result.issues
}

function accepts(schema: AnySchema, value: unknown): void {
  const result = parse(schema, value)
  assert.deepEqual(result, { ok: true, value })
  assert.equal(result.ok && result.value, value)
}

describe('schema validation and JSON Schema emission', () => {
  test('scalars: string, finite number with constraints, boolean, literal, enum', () => {
    accepts(s.string(), '')
    accepts(s.string(), 'Release checklist')
    assert.deepEqual(schemaIssues(s.string(), 1), [{ path: '$', message: 'expected string, received 1' }])
    assert.deepEqual(schemaIssues(s.string(), undefined), [{ path: '$', message: 'expected string, received undefined' }])

    accepts(s.number(), 0)
    accepts(s.number(), -1.5)
    assert.deepEqual(schemaIssues(s.number(), Number.NaN), [{ path: '$', message: 'expected number, received NaN' }])
    assert.deepEqual(schemaIssues(s.number(), Number.POSITIVE_INFINITY), [
      { path: '$', message: 'expected number, received Infinity' },
    ])
    assert.deepEqual(schemaIssues(s.number(), '1'), [{ path: '$', message: 'expected number, received "1"' }])
    assert.deepEqual(schemaIssues(s.number(), 1n), [{ path: '$', message: 'expected number, received bigint' }])

    const count = s.number({ integer: true, min: 1 })
    accepts(count, 1)
    accepts(count, 2 ** 40)
    assert.deepEqual(schemaIssues(count, 0), [{ path: '$', message: 'expected integer >= 1, received 0' }])
    assert.deepEqual(schemaIssues(count, 1.5), [{ path: '$', message: 'expected integer >= 1, received 1.5' }])
    accepts(s.number({ min: 0 }), 0.25)
    assert.deepEqual(schemaIssues(s.number({ min: 0 }), -0.25), [{ path: '$', message: 'expected number >= 0, received -0.25' }])

    accepts(s.boolean(), true)
    accepts(s.boolean(), false)
    assert.deepEqual(schemaIssues(s.boolean(), 'true'), [{ path: '$', message: 'expected boolean, received "true"' }])
    assert.deepEqual(schemaIssues(s.boolean(), 0), [{ path: '$', message: 'expected boolean, received 0' }])

    accepts(s.literal('saved'), 'saved')
    accepts(s.literal(1), 1)
    accepts(s.literal(null), null)
    accepts(s.literal(false), false)
    assert.deepEqual(schemaIssues(s.literal('saved'), 'save'), [{ path: '$', message: 'expected "saved", received "save"' }])
    assert.deepEqual(schemaIssues(s.literal(1), '1'), [{ path: '$', message: 'expected 1, received "1"' }])
    assert.deepEqual(schemaIssues(s.literal(null), undefined), [{ path: '$', message: 'expected null, received undefined' }])
    assert.deepEqual(schemaIssues(s.literal(true), false), [{ path: '$', message: 'expected true, received false' }])

    const status = s.enum(['passed', 'failed'])
    accepts(status, 'failed')
    assert.deepEqual(schemaIssues(status, 'skipped'), [
      { path: '$', message: 'expected one of "passed", "failed", received "skipped"' },
    ])
    assert.deepEqual(schemaIssues(s.enum(['only']), 'other'), [{ path: '$', message: 'expected "only", received "other"' }])
    assert.deepEqual(schemaIssues(status, 1), [{ path: '$', message: 'expected one of "passed", "failed", received 1' }])

    assert.deepEqual(schemaIssues(s.number(), 'x'.repeat(41)), [{ path: '$', message: 'expected number, received string' }])
    assert.deepEqual(schemaIssues(s.string(), Symbol('x')), [{ path: '$', message: 'expected string, received symbol' }])
    assert.deepEqual(schemaIssues(s.string(), () => 'x'), [{ path: '$', message: 'expected string, received function' }])
    assert.deepEqual(schemaIssues(s.string(), {}), [{ path: '$', message: 'expected string, received object' }])
    assert.deepEqual(schemaIssues(s.string(), []), [{ path: '$', message: 'expected string, received array' }])
  })

  test('arrays: checks every item, sparse holes and rejects array-likes', () => {
    const names = s.array(s.string())
    accepts(names, [])
    accepts(names, ['a', 'b'])
    assert.deepEqual(schemaIssues(names, ['a', 2, 'c', null]), [
      { path: '$[1]', message: 'expected string, received 2' },
      { path: '$[3]', message: 'expected string, received null' },
    ])
    const sparse: unknown[] = []
    sparse[1] = 'a'
    assert.deepEqual(schemaIssues(s.array(s.string()), sparse), [{ path: '$[0]', message: 'expected string, received undefined' }])
    assert.deepEqual(schemaIssues(s.array(s.string()), { length: 0 }), [{ path: '$', message: 'expected array, received object' }])
    assert.deepEqual(schemaIssues(s.array(s.string()), 'ab'), [{ path: '$', message: 'expected array, received "ab"' }])
  })

  test('objects: closed shapes, optional keys, plain objects only, nested paths', () => {
    const task = s.object({ title: s.string(), note: s.optional(s.string()) })
    accepts(task, { title: 'a' })
    accepts(task, { title: 'a', note: 'b' })
    assert.deepEqual(schemaIssues(task, { title: 'a', owner: 'Ana' }), [{ path: '$.owner', message: 'unknown key' }])
    assert.deepEqual(schemaIssues(task, { title: 'a', toString: 'x' }), [{ path: '$.toString', message: 'unknown key' }])
    assert.deepEqual(schemaIssues(task, JSON.parse('{"title":"a","__proto__":{"note":"x"}}')), [
      { path: '$.__proto__', message: 'unknown key' },
    ])
    assert.deepEqual(schemaIssues(task, { note: 1, extra: true }), [
      { path: '$.title', message: 'missing required key' },
      { path: '$.note', message: 'expected string, received 1' },
      { path: '$.extra', message: 'unknown key' },
    ])
    assert.deepEqual(schemaIssues(task, { title: 'a', note: undefined }), [
      { path: '$.note', message: 'expected string, received undefined' },
    ])
    const bare: Record<string, unknown> = Object.create(null)
    bare['title'] = 'a'
    accepts(task, bare)
    class Task {
      title = 'a'
    }
    for (const value of [new Task(), new Date(), new Map(), [], null, 'a']) {
      assert.equal(schemaIssues(task, value).length, 1)
      assert.equal(schemaIssues(task, value)[0]?.path, '$')
    }
    assert.deepEqual(schemaIssues(task, Object.create({ title: 'a' })), [{ path: '$', message: 'expected object, received object' }])
    const report = s.object({
      tests: s.array(s.object({ location: s.object({ line: s.number({ integer: true, min: 1 }) }) })),
    })
    assert.deepEqual(schemaIssues(report, { tests: [{ location: { line: 1 } }, { location: { line: 0 } }] }), [
      { path: '$.tests[1].location.line', message: 'expected integer >= 1, received 0' },
    ])
    accepts(s.object({}), {})
    assert.deepEqual(schemaIssues(s.object({}), { a: 1 }), [{ path: '$.a', message: 'unknown key' }])
  })

  test('records: checks every value, quotes non-identifier keys, rejects non-plain objects', () => {
    const details = s.record(s.number())
    accepts(details, {})
    accepts(details, { a: 1, b: 2 })
    assert.deepEqual(schemaIssues(details, { a: 1, b: 'x' }), [{ path: '$.b', message: 'expected number, received "x"' }])
    assert.deepEqual(schemaIssues(details, { 'two words': 'x', 0: 'y', 'quote"d': 'z' }), [
      { path: '$["0"]', message: 'expected number, received "y"' },
      { path: '$["two words"]', message: 'expected number, received "x"' },
      { path: '$["quote\\"d"]', message: 'expected number, received "z"' },
    ])
    assert.deepEqual(schemaIssues(details, [1]), [{ path: '$', message: 'expected object, received array' }])
    assert.deepEqual(schemaIssues(details, new Map()), [{ path: '$', message: 'expected object, received object' }])
  })

  test('nullable and unions: picks deepest match or literal match', () => {
    const text = s.nullable(s.string())
    accepts(text, null)
    accepts(text, 'a')
    assert.deepEqual(schemaIssues(text, 1), [{ path: '$', message: 'expected string or null, received 1' }])
    assert.deepEqual(schemaIssues(text, undefined), [{ path: '$', message: 'expected string or null, received undefined' }])

    const box = s.nullable(s.object({ size: s.number() }))
    assert.deepEqual(schemaIssues(box, { size: 'large' }), [{ path: '$.size', message: 'expected number, received "large"' }])

    const value = s.union([s.string(), s.number(), s.boolean(), s.object({})])
    accepts(value, 'a')
    accepts(value, 2)
    assert.deepEqual(schemaIssues(value, null), [{ path: '$', message: 'expected string or number or boolean or object, received null' }])

    const result = s.union([
      s.object({ ok: s.literal(true), kind: s.literal('goto'), url: s.string() }),
      s.object({ ok: s.literal(true), kind: s.enum(['fill', 'click']) }),
      s.object({
        ok: s.literal(true),
        kind: s.literal('observe'),
        observation: s.object({ count: s.number({ integer: true, min: 0 }) }),
      }),
      s.object({ ok: s.literal(false), failure: s.object({ message: s.string() }) }),
    ])
    accepts(result, { ok: true, kind: 'click' })
    assert.deepEqual(schemaIssues(result, { ok: true, kind: 'observe', observation: { count: -1 } }), [
      { path: '$.observation.count', message: 'expected integer >= 0, received -1' },
    ])
    assert.deepEqual(schemaIssues(result, { ok: false }), [{ path: '$.failure', message: 'missing required key' }])
    assert.deepEqual(schemaIssues(result, 'ok'), [{ path: '$', message: 'expected object, received "ok"' }])

    const narrow = s.union([
      s.object({ ok: s.literal(true), kind: s.literal('goto'), url: s.string() }),
      s.object({ ok: s.literal(true), kind: s.enum(['fill', 'click']) }),
    ])
    assert.deepEqual(schemaIssues(narrow, { ok: true, kind: 'fill', url: '/' }), [{ path: '$.url', message: 'unknown key' }])
    assert.deepEqual(schemaIssues(narrow, { ok: true, kind: 'goto' }), [{ path: '$.url', message: 'missing required key' }])

    const tied = s.union([s.object({ a: s.string() }), s.object({ b: s.string() })])
    assert.deepEqual(schemaIssues(tied, {}), [{ path: '$.a', message: 'missing required key' }])
  })

  test('discriminated unions: validates branch, reports invalid/missing discriminant, refuses duplicates', () => {
    const event = s.discriminatedUnion('type', [
      s.object({ type: s.literal('saved'), id: s.number() }),
      s.object({ type: s.literal('failed'), reason: s.string() }),
    ])
    accepts(event, { type: 'saved', id: 1 })
    accepts(event, { type: 'failed', reason: 'offline' })
    assert.deepEqual(schemaIssues(event, { type: 'saved', id: '1', reason: 'x' }), [
      { path: '$.id', message: 'expected number, received "1"' },
      { path: '$.reason', message: 'unknown key' },
    ])
    assert.deepEqual(schemaIssues(event, { type: 'lost' }), [
      { path: '$.type', message: 'expected one of "saved", "failed", received "lost"' },
    ])
    assert.deepEqual(schemaIssues(event, { type: { name: 'saved' } }), [
      { path: '$.type', message: 'expected one of "saved", "failed", received object' },
    ])
    const single = s.discriminatedUnion('by', [s.object({ by: s.literal('testId'), value: s.string() })])
    assert.deepEqual(schemaIssues(single, { by: 'role', value: 'x' }), [
      { path: '$.by', message: 'expected "testId", received "role"' },
    ])
    assert.deepEqual(schemaIssues(event, { id: 1 }), [{ path: '$.type', message: 'missing required key' }])
    assert.deepEqual(schemaIssues(event, 'saved'), [{ path: '$', message: 'expected object, received "saved"' }])
    assert.deepEqual(schemaIssues(event, null), [{ path: '$', message: 'expected object, received null' }])

    const log = s.object({ events: s.array(event) })
    assert.deepEqual(schemaIssues(log, { events: [{ type: 'saved', id: 1 }, { type: 'failed' }] }), [
      { path: '$.events[1].reason', message: 'missing required key' },
    ])
    assert.throws(
      () =>
        s.discriminatedUnion('type', [
          s.object({ type: s.literal('saved'), id: s.number() }),
          s.object({ type: s.literal('saved'), name: s.string() }),
        ]),
      { name: 'TypeError', message: 'Two options share type "saved".' },
    )
  })

  test('toJsonSchema emits draft 2020-12 schemas and shared helpers format paths/values', () => {
    const draft = 'https://json-schema.org/draft/2020-12/schema'
    assert.deepEqual(toJsonSchema(s.string()), { $schema: draft, type: 'string' })
    assert.deepEqual(toJsonSchema(s.boolean()), { $schema: draft, type: 'boolean' })
    assert.deepEqual(toJsonSchema(s.number()), { $schema: draft, type: 'number' })
    assert.deepEqual(toJsonSchema(s.number({ integer: true, min: 1 })), { $schema: draft, type: 'integer', minimum: 1 })
    assert.deepEqual(toJsonSchema(s.literal(1)), { $schema: draft, const: 1 })
    assert.deepEqual(toJsonSchema(s.literal(null)), { $schema: draft, const: null })
    assert.deepEqual(toJsonSchema(s.enum(['a', 'b'])), { $schema: draft, type: 'string', enum: ['a', 'b'] })
    assert.deepEqual(toJsonSchema(s.array(s.string())), { $schema: draft, type: 'array', items: { type: 'string' } })
    assert.deepEqual(toJsonSchema(s.record(s.number())), {
      $schema: draft,
      type: 'object',
      additionalProperties: { type: 'number' },
    })
    assert.deepEqual(toJsonSchema(s.nullable(s.string())), {
      $schema: draft,
      anyOf: [{ type: 'string' }, { const: null }],
    })
    assert.deepEqual(toJsonSchema(s.union([s.string(), s.number()])), {
      $schema: draft,
      anyOf: [{ type: 'string' }, { type: 'number' }],
    })
    assert.deepEqual(toJsonSchema(s.object({ title: s.string(), note: s.optional(s.string()) })), {
      $schema: draft,
      type: 'object',
      properties: { title: { type: 'string' }, note: { type: 'string' } },
      additionalProperties: false,
      required: ['title'],
    })
    assert.deepEqual(toJsonSchema(s.object({ note: s.optional(s.string()) })), {
      $schema: draft,
      type: 'object',
      properties: { note: { type: 'string' } },
      additionalProperties: false,
    })
    const schema = toJsonSchema(
      s.discriminatedUnion('type', [
        s.object({ type: s.literal('saved'), at: s.object({ line: s.number() }) }),
        s.object({ type: s.literal('failed') }),
      ]),
    )
    assert.deepEqual(schema, {
      $schema: draft,
      oneOf: [
        {
          type: 'object',
          properties: {
            type: { const: 'saved' },
            at: { type: 'object', properties: { line: { type: 'number' } }, additionalProperties: false, required: ['line'] },
          },
          additionalProperties: false,
          required: ['type', 'at'],
        },
        { type: 'object', properties: { type: { const: 'failed' } }, additionalProperties: false, required: ['type'] },
      ],
    })
    assert.deepEqual(JSON.parse(JSON.stringify(schema)), schema)

    assert.equal(formatPath([]), '$')
    assert.equal(formatPath(['apps', 'web', 'targets', 0]), '$.apps.web.targets[0]')
    assert.equal(formatPath(['apps', 'mobile-web', 'my app']), '$.apps["mobile-web"]["my app"]')
    assert.equal(formatPath(['$ok', '_x', '9lives']), '$.$ok._x["9lives"]')

    assert.equal(describeValue('beta'), '"beta"')
    assert.equal(describeValue('x'.repeat(41)), 'string')
    assert.equal(describeValue(3), '3')
    assert.equal(describeValue(null), 'null')
    assert.equal(describeValue(undefined), 'undefined')
    assert.equal(describeValue([]), 'array')
    assert.equal(describeValue(() => 'secret'), 'function')
    assert.equal(describeValue({ password: 'hunter2' }), 'object')

    assert.equal(isPlainObject({}), true)
    assert.equal(isPlainObject(Object.create(null)), true)
    for (const value of [[], null, new Map(), new Date(0), () => ({}), 'x', Object.create({})]) {
      assert.equal(isPlainObject(value), false, inspect(value))
    }
  })
})

describe('Deadline, smallestBudget and elapsedMs', () => {
  /** A clock that moves only when told. */
  function manualClock(start: number): { clock: Clock; advance(milliseconds: number): void } {
    let now = start
    return {
      clock: () => now,
      advance(milliseconds) {
        now += milliseconds
      },
    }
  }

  test('counts budget on the given clock, from now or startedAt, rounding remainingMs down', () => {
    const time = manualClock(100)
    const deadline = new Deadline(1000, { clock: time.clock })
    assert.equal(deadline.budgetMs, 1000)
    assert.equal(deadline.remainingMs, 1000)
    time.advance(400)
    assert.equal(deadline.remainingMs, 600)
    assert.equal(deadline.expired, false)

    const past = manualClock(250)
    assert.equal(new Deadline(1000, { startedAt: 0, clock: past.clock }).remainingMs, 750)

    const frac = manualClock(0)
    const short = new Deadline(10, { clock: frac.clock })
    frac.advance(0.4)
    assert.equal(short.remainingMs, 9)
    frac.advance(9.1)
    assert.equal(short.remainingMs, 0)
    frac.advance(1000)
    assert.equal(short.remainingMs, 0)
  })

  test('distinguishes expired (no whole ms left) from reached (clock at end) and computes waitToEndMs / commandTimeoutMs', () => {
    const time = manualClock(0)
    const deadline = new Deadline(10, { clock: time.clock })
    time.advance(8.9)
    assert.equal(deadline.expired, false)
    time.advance(1.0)
    assert.equal(deadline.expired, true, 'no whole millisecond is left')
    assert.equal(deadline.reached, false, 'a tenth of one is')
    time.advance(0.1)
    assert.equal(deadline.reached, true)
    time.advance(1000)
    assert.equal(deadline.reached, true)

    const zero = new Deadline(0, { clock: manualClock(0).clock })
    assert.equal(zero.reached, true, 'a budget of zero is reached from the start')
    assert.equal(zero.expired, true)
    assert.equal(zero.remainingMs, 0)
    assert.equal(zero.commandTimeoutMs, 1)

    const waitClock = manualClock(0)
    const waiting = new Deadline(100, { clock: waitClock.clock })
    assert.equal(waiting.waitToEndMs, 100)
    waitClock.advance(30.4)
    assert.equal(waiting.waitToEndMs, 70)
    assert.equal(waiting.remainingMs, 69)
    waitClock.advance(69.5)
    assert.equal(waiting.waitToEndMs, 1, 'a tenth of a millisecond is waited as a whole one')
    waitClock.advance(0.1)
    assert.equal(waiting.waitToEndMs, 0)
    waitClock.advance(1000)
    assert.equal(waiting.waitToEndMs, 0)

    const maxClock = manualClock(1.01)
    const maxDeadline = new Deadline(maxTimeout, { clock: maxClock.clock })
    assert.equal(maxDeadline.waitToEndMs, maxTimeout, 'rounding must not overflow a Node timer into a one-millisecond wait')
    maxClock.advance(maxTimeout)
    assert.equal(maxDeadline.reached, true)
    assert.equal(maxDeadline.waitToEndMs, 0)

    const cmdClock = manualClock(0)
    const cmdDeadline = new Deadline(500, { clock: cmdClock.clock })
    cmdClock.advance(120)
    assert.equal(cmdDeadline.commandTimeoutMs, 380)
    cmdClock.advance(1000)
    assert.equal(cmdDeadline.commandTimeoutMs, 1)
  })

  test('validates budget range, defaults to monotonic clock, and supports smallestBudget and elapsedMs', () => {
    for (const budgetMs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, maxTimeout + 1]) {
      assert.throws(() => new Deadline(budgetMs), RangeError, String(budgetMs))
    }
    assert.equal(new Deadline(maxTimeout).budgetMs, maxTimeout)

    const before = monotonicClock()
    const live = new Deadline(10_000)
    assert.ok(monotonicClock() >= before)
    assert.ok(live.remainingMs <= 10_000 && live.remainingMs > 9_000, `${live.remainingMs} ms left`)

    assert.equal(smallestBudget(5000), 5000)
    assert.equal(smallestBudget(200, 600), 200)
    assert.equal(smallestBudget(5000, 600, 900), 600)
    assert.equal(smallestBudget(5000, 0), 0)

    const time = manualClock(0)
    const deadline = new Deadline(1000, { clock: time.clock })
    time.advance(400)
    assert.equal(smallestBudget(200, deadline.remainingMs), 200)
    assert.equal(smallestBudget(5000, deadline.remainingMs), 600)
    time.advance(1600)
    assert.equal(smallestBudget(5000, deadline.remainingMs), 0)

    assert.equal(elapsedMs(10, () => 25.6), 16)
    assert.equal(elapsedMs(10, () => 25.4), 15)
    assert.equal(elapsedMs(10, () => 5), 0)
  })
})

describe('timeouts', () => {
  function failureMessage(text: string): string {
    const result = parseTimeouts(text)
    assert.equal(result.ok, false, `expected ${JSON.stringify(text)} to be rejected`)
    if (result.ok) return ''
    assert.equal(result.failure.class, 'usage')
    return result.failure.message
  }

  test('defaultTimeouts are frozen and match timeoutsSchema', () => {
    assert.deepEqual(defaultTimeouts, {
      collection: 10_000,
      setup: 60_000,
      action: 10_000,
      navigation: 30_000,
      assertion: 5_000,
      test: 60_000,
      cleanup: 10_000,
    })
    assert.equal(Object.isFrozen(defaultTimeouts), true)
    assert.equal(parse(timeoutsSchema, defaultTimeouts).ok, true)
    assert.equal(parse(timeoutsSchema, { ...defaultTimeouts, action: 0 }).ok, false)
    assert.equal(parse(timeoutsSchema, { ...defaultTimeouts, action: 1.5 }).ok, false)
    assert.equal(parse(timeoutsSchema, { ...defaultTimeouts, retry: 1 }).ok, false)
    assert.equal(parse(timeoutsSchema, { collection: 1, setup: 1, action: 1, navigation: 1, assertion: 1, test: 1 }).ok, false)
  })

  test('parseTimeouts accepts valid pairs and rejects unknown names, bad numbers, duplicates and malformed entries', () => {
    assert.deepEqual(parseTimeouts('action=500,test=3000'), { ok: true, value: { action: 500, test: 3000 } })
    assert.deepEqual(parseTimeouts(' action = 500 , test=3000 '), { ok: true, value: { action: 500, test: 3000 } })
    for (const name of Object.keys(defaultTimeouts)) {
      assert.deepEqual(parseTimeouts(`${name}=1`), { ok: true, value: { [name]: 1 } })
    }
    assert.deepEqual(parseTimeouts(`test=${maxTimeout}`), { ok: true, value: { test: maxTimeout } })
    assert.match(failureMessage(`test=${maxTimeout + 1}`), /from 1 to 2147483647, received "2147483648"/)

    const message = failureMessage('acton=500')
    assert.match(message, /Unknown timeout "acton"/)
    assert.match(message, /collection, setup, action, navigation, assertion, test, cleanup/)
    for (const name of ['constructor', '__proto__', 'toString', 'Action']) {
      assert.match(failureMessage(`${name}=5`), /Unknown timeout/)
    }

    for (const value of ['fast', '0', '-5', '1.5', '1e3', '0x10', '+5', '', ' ']) {
      const msg = failureMessage(`action=${value}`)
      assert.match(msg, /The action timeout must be a whole number of milliseconds/)
      assert.ok(msg.includes(`received ${JSON.stringify(value.trim())}`), msg)
    }

    assert.equal(failureMessage('action=5,test=6,action=7'), 'The action timeout is given twice.')
    for (const [text = '', entry] of [
      ['', ''],
      ['action', 'action'],
      ['action=5,', ''],
      [',action=5', ''],
      ['action=5=6', 'action=5=6'],
      ['action=5;test=6', 'action=5;test=6'],
    ]) {
      assert.equal(failureMessage(text), `Write each timeout as name=milliseconds, received ${JSON.stringify(entry)}.`)
    }
  })

  test('formatTimeouts and mergeTimeouts preserve order, immutability and skip undefined/unknown keys', () => {
    assert.equal(formatTimeouts({ test: 3000, action: 500 }), 'action=500,test=3000')
    assert.equal(formatTimeouts({}), '')
    assert.deepEqual(parseTimeouts(formatTimeouts(defaultTimeouts)), { ok: true, value: defaultTimeouts })

    const merged = mergeTimeouts(defaultTimeouts, { action: 500, test: 3000 }, { test: 4000 })
    assert.deepEqual(merged, { ...defaultTimeouts, action: 500, test: 4000 })
    assert.deepEqual(mergeTimeouts(defaultTimeouts), defaultTimeouts)

    const config = { action: 500 }
    const copy = mergeTimeouts(defaultTimeouts, config)
    assert.notEqual(copy, defaultTimeouts)
    assert.equal(Object.isFrozen(copy), false)
    assert.deepEqual(config, { action: 500 })
    assert.equal(defaultTimeouts.action, 10_000)

    const fromJavaScript: Record<string, unknown> = { action: undefined, retries: 3, __proto__: null }
    const cleaned = mergeTimeouts(defaultTimeouts, Object.fromEntries(Object.entries(fromJavaScript)))
    assert.deepEqual(cleaned, defaultTimeouts)
    assert.deepEqual(Object.keys(cleaned), Object.keys(defaultTimeouts))
  })
})

describe('failures and truncateText', () => {
  test('truncateText keeps short text, cuts long text without splitting surrogate pairs, and validates limit', () => {
    assert.deepEqual(truncateText(''), { text: '', truncated: false, length: 0 })
    assert.deepEqual(truncateText('Release'), { text: 'Release', truncated: false, length: 7 })
    assert.deepEqual(truncateText('abcd', 4), { text: 'abcd', truncated: false, length: 4 })
    assert.deepEqual(truncateText('Release checklist', 7), { text: 'Release', truncated: true, length: 17 })

    const result = truncateText('x'.repeat(5000))
    assert.equal(result.text.length, 4096)
    assert.equal(result.truncated, true)
    assert.equal(result.length, 5000)

    assert.deepEqual(truncateText('😀😀', 3), { text: '😀', truncated: true, length: 4 })
    assert.deepEqual(truncateText('😀a', 2), { text: '😀', truncated: true, length: 3 })
    assert.deepEqual(truncateText('a😀', 2), { text: 'a', truncated: true, length: 3 })
    assert.equal(truncateText('😀'.repeat(3000)).text.isWellFormed(), true)

    assert.deepEqual(truncateText('a', 0), { text: '', truncated: true, length: 1 })
    assert.deepEqual(truncateText('', 0), { text: '', truncated: false, length: 0 })
    assert.deepEqual(truncateText('a\ud800b', 2), { text: 'a', truncated: true, length: 3 })
    assert.deepEqual(truncateText('\udc00b', 1), { text: '\udc00', truncated: true, length: 2 })

    for (const limit of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => truncateText('abc', limit), RangeError)
    }
  })

  test('failureSchema validates details/classes/locations and failure helpers build and combine failures', () => {
    const valid = {
      class: 'check_failed',
      message: 'Expected text "Release checklist", received "Release".',
      location: { file: 'examples/task.retest.ts', line: 7, column: 3 },
      details: { attempts: 3, visible: true, locator: "getByTestId('saved-task')", page: null, text: truncateText('x', 0) },
    }
    assert.equal(parse(failureSchema, valid).ok, true)

    const base = { class: 'check_failed', message: 'x' }
    assert.equal(parse(failureSchema, { ...base, class: 'flaky' }).ok, false)
    assert.equal(parse(failureSchema, { ...base, details: { list: [1] } }).ok, false)
    assert.equal(parse(failureSchema, { ...base, details: { nested: { a: 1 } } }).ok, false)
    assert.equal(parse(failureSchema, { ...base, location: { file: 'a.retest.ts', line: 0, column: 1 } }).ok, false)

    assert.deepEqual(failure('timeout', 'late'), { class: 'timeout', message: 'late' })
    const at = { file: 'a.ts', line: 1, column: 2 }
    assert.deepEqual(failure('timeout', 'late', at), { class: 'timeout', message: 'late', location: at })

    const own = { file: 'own.ts', line: 1, column: 1 }
    const other = { file: 'other.ts', line: 2, column: 2 }
    assert.deepEqual(withLocation(failure('timeout', 'x', own), other).location, own)
    assert.deepEqual(withLocation(failure('timeout', 'x'), other).location, other)
    assert.equal(withLocation(failure('timeout', 'x'), undefined).location, undefined)

    const first = failure('check_failed', 'wrong text')
    assert.equal(withAlso(first, []), first)
    assert.equal(withAlso(first, [failure('check_failed', 'wrong text')]), first)
    const combined = withAlso({ ...first, details: { attempts: 3 } }, [failure('timeout', 'late'), failure('not_awaited', 'line 4')])
    assert.deepEqual(combined, {
      class: 'check_failed',
      message: 'wrong text',
      details: { attempts: 3, also: 'timeout: late\nnot_awaited: line 4' },
    })

    assert.equal(errorMessage(new Error('boom')), 'boom')
    assert.equal(errorMessage('text'), 'text')
  })
})

describe('protocol formats: secrets, storage state, last run, emulation and JSON schema files', () => {
  test('secrets: placeholder formatting and secretRefSchema rejects values', () => {
    assert.equal(secretPlaceholder('password'), '{{password}}')
    assert.equal(secretPlaceholder('otp-code'), '{{otp-code}}')
    assert.equal(parse(secretRefSchema, { secret: 'password' }).ok, true)
    assert.deepEqual(schemaIssues(secretRefSchema, { secret: 'password', value: 'hunter2' }), [{ path: '$.value', message: 'unknown key' }])
  })

  test('storageStateSchema round-trips cookies and origins and rejects invalid browser data', () => {
    const state: StorageState = {
      cookies: [
        { name: 'session', value: 'abc', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' },
        { name: 'theme', value: 'dark', domain: '.example.test', path: '/app', expires: 1_790_000_000.5, httpOnly: false, secure: true },
      ],
      origins: [{ origin: 'http://127.0.0.1:4173', localStorage: [{ name: 'token', value: 'xyz' }] }],
    }
    assert.deepEqual(parse(storageStateSchema, JSON.parse(JSON.stringify(state))), { ok: true, value: state })
    assert.equal(parse(storageStateSchema, { cookies: [], origins: [] }).ok, true)
    const [cookie] = state.cookies
    assert.deepEqual(schemaIssues(storageStateSchema, { ...state, cookies: [{ ...cookie, sameSite: 'lax' }] }), [
      { path: '$.cookies[0].sameSite', message: 'expected one of "Strict", "Lax", "None", received "lax"' },
    ])
    assert.deepEqual(schemaIssues(storageStateSchema, { ...state, cookies: [{ ...cookie, expires: -2 }] }), [
      { path: '$.cookies[0].expires', message: 'expected number >= -1, received -2' },
    ])
    assert.deepEqual(schemaIssues(storageStateSchema, { ...state, sessionStorage: [] }), [{ path: '$.sessionStorage', message: 'unknown key' }])
  })

  test('lastRunSchema records tests that did not pass, and emulationSchema validates viewports', () => {
    assert.equal(lastRunFile, '.retest/last-run.json')
    const lastRun: LastRun = {
      schemaVersion: 1,
      runId: 'run-1',
      finishedAt: '2026-09-30T09:15:06.000Z',
      tests: [
        { testId: 'tests/a.retest.ts > saves a task', status: 'failed' },
        { testId: 'tests/a.retest.ts > saves a task', variantKey: 'web=beta', status: 'error' },
        { testId: 'tests/b.retest.ts > archive > archives', variantKey: 'mobile=pixel,web=beta', status: 'not_run' },
        { testId: 'tests/b.retest.ts > lists tasks', status: 'unsteady' },
      ],
    }
    assert.deepEqual(parse(lastRunSchema, JSON.parse(JSON.stringify(lastRun))), { ok: true, value: lastRun })
    assert.deepEqual(schemaIssues(lastRunSchema, { ...lastRun, tests: [{ testId: 'x', status: 'passed' }] }), [
      { path: '$.tests[0].status', message: 'expected one of "failed", "error", "not_run", "unsteady", received "passed"' },
    ])
    assert.deepEqual(schemaIssues(lastRunSchema, { ...lastRun, schemaVersion: 2 }), [{ path: '$.schemaVersion', message: 'expected 1, received 2' }])

    const pixel = { viewport: { width: 412, height: 923 }, deviceScaleFactor: 2.625, touch: true, isMobile: true }
    assert.equal(parse(emulationSchema, pixel).ok, true)
    assert.equal(parse(emulationSchema, { ...pixel, userAgent: 'Mozilla/5.0' }).ok, true)
    assert.deepEqual(schemaIssues(emulationSchema, { ...pixel, viewport: { width: 0, height: 923.5 } }), [
      { path: '$.viewport.width', message: 'expected integer >= 1, received 0' },
      { path: '$.viewport.height', message: 'expected integer >= 1, received 923.5' },
    ])
    assert.deepEqual(schemaIssues(emulationSchema, { ...pixel, hasTouch: true }), [{ path: '$.hasTouch', message: 'unknown key' }])
  })

  test('JSON Schema file URLs resolve under dist/schemas', () => {
    assert.equal(eventSchemaFileName, 'event-v1.schema.json')
    assert.equal(resultSchemaFileName, 'result-v1.schema.json')
    const root = fileURLToPath(new URL('../../', import.meta.url))
    assert.equal(fileURLToPath(eventSchemaUrl), join(root, 'dist', 'schemas', 'event-v1.schema.json'))
    assert.equal(fileURLToPath(resultSchemaUrl), join(root, 'dist', 'schemas', 'result-v1.schema.json'))
  })
})

describe('page facts, titles and navigation schemas', () => {
  test('cleanTitle strips C0/DEL/C1 control characters, trims ends, does not cut, and drops empty titles', () => {
    assert.equal(cleanTitle('Checkout · Shop'), 'Checkout · Shop')
    assert.equal(cleanTitle('Größe: 42 — 中文 😀'), 'Größe: 42 — 中文 😀')
    assert.equal(cleanTitle('Saved\u001b[2J'), 'Saved[2J')
    assert.equal(cleanTitle('a\u0000b\u0007c\u007fd\u0080e\u009bf'), 'abcdef')
    assert.equal(cleanTitle('Line one\nLine two\tend\r'), 'Line oneLine twoend')
    assert.equal(cleanTitle('   Tasks  '), 'Tasks')
    assert.equal(cleanTitle('\u0007 Tasks \u001b'), 'Tasks')
    assert.equal(cleanTitle('Two  spaces   inside'), 'Two  spaces   inside')
    assert.equal(cleanTitle('x'.repeat(5000)), 'x'.repeat(5000))
    assert.equal(cleanTitle(`${'x'.repeat(4095)} yz`), `${'x'.repeat(4095)} yz`)
    for (const title of ['', '   ', '\u0000\u001b', ' \n\t ']) assert.equal(cleanTitle(title), undefined, JSON.stringify(title))
    assert.equal(titleReadLimit, 65_536)
  })

  test('recordedTitle cuts to pageTitleLimit without splitting surrogate pairs or leaving trailing space', () => {
    assert.equal(pageTitleLimit, 300)
    assert.equal(recordedTitle('Signed in as {{password}}'), 'Signed in as {{password}}')
    assert.equal(recordedTitle('x'.repeat(300)), 'x'.repeat(300))
    assert.equal(recordedTitle('x'.repeat(301)), 'x'.repeat(300))
    assert.equal(recordedTitle(`${'x'.repeat(299)}😀`), 'x'.repeat(299))
    assert.equal(recordedTitle(`${'x'.repeat(298)}😀y`), `${'x'.repeat(298)}😀`)
    assert.equal(recordedTitle(`${'x'.repeat(299)} yz`), 'x'.repeat(299))
  })

  test('pageFactsSchema, navigationDocumentSchema and navigationCauseSchema validate protocol values', () => {
    const facts: PageFacts[] = [{ url: 'http://127.0.0.1:4173/' }, { url: 'http://127.0.0.1:4173/done', title: 'Done' }]
    for (const value of facts) assert.deepEqual(parse(pageFactsSchema, JSON.parse(JSON.stringify(value))), { ok: true, value })
    assert.equal(parse(pageFactsSchema, { title: 'Done' }).ok, false)
    assert.equal(parse(pageFactsSchema, { url: 'http://127.0.0.1:4173/', title: 'Done', pageUrl: 'x' }).ok, false)
    for (const document of ['new', 'same']) assert.equal(parse(navigationDocumentSchema, document).ok, true, document)
    assert.equal(parse(navigationDocumentSchema, 'other').ok, false)
    for (const cause of ['goto', 'action', 'page']) assert.equal(parse(navigationCauseSchema, cause).ok, true, cause)
    assert.deepEqual(parse(navigationCauseSchema, 'redirect'), {
      ok: false,
      issues: [{ path: '$', message: 'expected one of "goto", "action", "page", received "redirect"' }],
    })
  })
})

describe('variantKey and variantSchema', () => {
  function permutations<T>(items: readonly T[]): T[][] {
    if (items.length <= 1) return [[...items]]
    return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]))
  }

  test('produces deterministic code-unit sorted keys and rejects delimiters', () => {
    assert.equal(variantKey({ web: 'beta' }), 'web=beta')
    assert.equal(variantKey({ web: 'beta', mobile: 'pixel' }), 'mobile=pixel,web=beta')
    assert.equal(variantKey({}), '')
    const pairs: [string, string][] = [
      ['web', 'beta'],
      ['mobile', 'pixel'],
      ['admin', 'chromium'],
      ['owner', 'edge'],
    ]
    const keys = new Set(permutations(pairs).map((order) => variantKey(Object.fromEntries(order))))
    assert.deepEqual([...keys], ['admin=chromium,mobile=pixel,owner=edge,web=beta'])
    assert.equal(variantKey({ web: 'a', Web: 'b', _app: 'c', 'app-2': 'd', app: 'e' }), 'Web=b,_app=c,app-2=d,app=e,web=a')
    assert.notEqual(variantKey({ web: 'beta' }), variantKey({ web: 'edge' }))
    assert.notEqual(variantKey({ web: 'beta' }), variantKey({ mobile: 'beta' }))
    assert.notEqual(variantKey({ web: 'beta', mobile: 'pixel' }), variantKey({ web: 'beta' }))
    for (const variant of [{ 'a=b': 'c' }, { a: 'b=c' }, { 'a,b': 'c' }, { a: 'b,c' }]) {
      assert.throws(() => variantKey(variant), TypeError, JSON.stringify(variant))
    }
    assert.equal(parse(variantSchema, { web: 'beta', mobile: 'pixel' }).ok, true)
    assert.deepEqual(parse(variantSchema, { web: 1 }), { ok: false, issues: [{ path: '$.web', message: 'expected string, received 1' }] })
    assert.deepEqual(parse(variantSchema, ['web=beta']), { ok: false, issues: [{ path: '$', message: 'expected object, received array' }] })
  })
})

describe('public runner and protocol entry contracts', () => {
  // A JavaScript host written for 0.5.2 may still pass its launcher third, which no type stops it from doing.
  test('runFiles refuses a browser launcher passed as a third argument, before it starts anything', async () => {
    assert.equal('LaunchError' in runner, false)
    const called: Promise<unknown> = Reflect.apply(runner.runFiles, undefined, [{ files: [], rootDir: '/nowhere', outputDir: '/nowhere/out' }, [], async () => ({})])
    await assert.rejects(called, {
      name: 'TypeError',
      message: 'runFiles takes two arguments, the options and the reporters: Retest starts every browser through Playwright, and takes no browser launcher of your own since 0.6.0. Remove the third argument (docs/migrating-to-0.6.md).',
    })
  })

  // A host builds its config in memory, and every secret it has may be a function.
  test('the runner entry validates a config object, resolves its secrets, and refuses missing run folders', async () => {
    const validated = runner.validateConfig(
      { apps: { web: { browser: 'chromium' } }, secrets: { code: () => '481516', password: { env: 'TEST_PASSWORD' } } },
      '/work/host.config.ts',
    )
    assert.ok(validated.ok)
    const resolved = runner.resolveSecrets(validated.config, { TEST_PASSWORD: 'correct horse' })
    assert.ok(resolved.ok)
    assert.deepEqual(resolved.secrets.get('password'), { value: 'correct horse' })
    const code = resolved.secrets.get('code')
    assert.ok(code !== undefined && 'read' in code)
    assert.equal(await code.read({ signal: new AbortController().signal }), '481516')
    const unset = runner.resolveSecrets(validated.config, {})
    assert.equal(unset.ok, false)
    assert.equal(unset.ok ? '' : unset.failure.class, 'setup_failed')
    assert.throws(() => runner.readRunFolder(new URL('../../does-not-exist/', import.meta.url).pathname), runner.RunFolderReadError)
  })

  // A host that writes the test file keys its host checks by the id the run will give the test.
  test('the protocol entry builds the test id a run gives a test', () => {
    assert.equal(protocol.testTitle('places an order', ['checkout']), 'checkout > places an order')
    assert.equal(protocol.testId('tests/checkout.retest.ts', protocol.testTitle('places an order', ['checkout'])), 'tests/checkout.retest.ts > checkout > places an order')
    assert.equal(protocol.testId('tests/checkout.retest.ts', protocol.testTitle('signs in')), 'tests/checkout.retest.ts > signs in')
  })
})
