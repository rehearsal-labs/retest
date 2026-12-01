import { createSecretKey } from 'node:crypto'

// Lane D2, C-051 and D167: pairs of values compared by `toEqual` and `toStrictEqual`, each with the outcome Playwright
// Test gives and the one Retest gives. Playwright's column was measured on 1 December 2026 with `playwright` 1.65.1, the
// release Retest pins (whose `playwright/test` is what `@playwright/test` 1.65.1 exports), on linux-x64 in Retest's
// image. No Retest file imports Playwright Test: the outcomes are kept here as data. Where the two columns differ,
// Retest refuses the value by name, and only the kinds in `refusedKinds` are refused.

/** What Playwright Test 1.65.1 gave: the values equal, not equal, or the matcher threw. */
export type PlaywrightOutcome = 'equal' | 'unequal' | 'throws'

/** What Retest gives: the values equal, not equal, or refused by name. */
export type RetestOutcome = 'equal' | 'unequal' | 'refused'

export type EqualityPair = {
  readonly name: string
  /** The value checked, then the expected value, made fresh for each comparison. */
  readonly values: () => readonly [unknown, unknown]
  /** `toEqual`, then `toStrictEqual`. */
  readonly playwright: readonly [PlaywrightOutcome, PlaywrightOutcome]
  /** `toEqual`, then `toStrictEqual`. */
  readonly retest: readonly [RetestOutcome, RetestOutcome]
}

class Point {
  readonly x: number
  readonly y: number
  constructor(x: number, y: number) {
    this.x = x
    this.y = y
  }
}

class Other {
  readonly x: number
  readonly y: number
  constructor(x: number, y: number) {
    this.x = x
    this.y = y
  }
}

class Secret {
  readonly #code: string
  constructor(code: string) {
    this.#code = code
  }
  matches(code: string): boolean {
    return code === this.#code
  }
}

class Mixed {
  readonly #code: string
  readonly name: string
  constructor(code: string, name: string) {
    this.#code = code
    this.name = name
  }
  matches(code: string): boolean {
    return code === this.#code
  }
}

class WithGetter {
  readonly x: number
  constructor(x: number) {
    this.x = x
  }
  get double(): number {
    return this.x * 2
  }
}

class Marker {}

// A stand-in for @js-temporal/polyfill's objects, since Node 24 has no Temporal: its slots in a WeakMap, a tag on its
// prototype, no own keys.
const dateSlots = new WeakMap<object, string>()
class PlainDate {
  constructor(iso: string) {
    dateSlots.set(this, iso)
  }
  toString(): string {
    return dateSlots.get(this) ?? ''
  }
  get [Symbol.toStringTag](): string {
    return 'Temporal.PlainDate'
  }
}

function iterableLiteral(): Iterable<number> {
  return {
    *[Symbol.iterator](): Iterator<number> {
      yield 1
    },
  }
}

function withHiddenSymbol(value: number): Iterable<number> {
  return Object.defineProperty(iterableLiteral(), Symbol.for('hidden'), { value, enumerable: false })
}

function formData(value: string): FormData {
  const data = new FormData()
  data.append('k', value)
  return data
}

class Bag {
  readonly items: readonly number[]
  constructor(items: readonly number[]) {
    this.items = items
  }
  *[Symbol.iterator](): Iterator<number> {
    yield* this.items
  }
}

class List extends Array<number> {}

class Store extends Map<number, string> {}

class Stamp extends Date {}

class NotFound extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

const shared = Symbol('shared')

type Linked = { name: string; self?: Linked }

function cyclic(): Linked {
  const value: Linked = { name: 'a' }
  value.self = value
  return value
}

// Two cycles of other shapes: one object pointing at itself, and one pointing at a second object that points at itself.
function cyclesOfOtherShapes(): readonly [Linked, Linked] {
  const first = cyclic()
  const inner = cyclic()
  return [first, { name: 'a', self: inner }]
}

function sharedBytes(byte: number): SharedArrayBuffer {
  const buffer = new SharedArrayBuffer(1)
  new Uint8Array(buffer)[0] = byte
  return buffer
}

function holeFirst(): unknown[] {
  const value: unknown[] = []
  value[1] = 2
  return value
}

// A function's arguments object, which is compared by its keys as an array is not.
function argumentsOf(...values: unknown[]): IArguments {
  return (function given(..._values: unknown[]): IArguments {
    return arguments
  })(...values)
}

const e = 'equal'
const u = 'unequal'
const t = 'throws'
const r = 'refused'

export const equalityPairs: readonly EqualityPair[] = [
  { name: 'a key set to undefined on the left', values: () => [{ a: 1, b: undefined }, { a: 1 }], playwright: [e, u], retest: [e, u] },
  { name: 'a key set to undefined on the right', values: () => [{ a: 1 }, { a: 1, b: undefined }], playwright: [e, u], retest: [e, u] },
  { name: 'a key set to undefined, nested', values: () => [{ a: { b: undefined } }, { a: {} }], playwright: [e, u], retest: [e, u] },
  { name: 'an undefined item and an empty array', values: () => [[undefined], []], playwright: [e, u], retest: [e, u] },
  { name: 'a hole and undefined', values: () => [holeFirst(), [undefined, 2]], playwright: [e, u], retest: [e, u] },
  { name: 'two holes', values: () => [holeFirst(), holeFirst()], playwright: [e, e], retest: [e, e] },
  { name: 'an array with a key of its own', values: () => [Object.assign([1], { x: 1 }), [1]], playwright: [u, u], retest: [u, u] },
  { name: 'an array and an object with its keys', values: () => [[1], { 0: 1, length: 1 }], playwright: [u, u], retest: [u, u] },
  { name: 'an instance of a class and a plain object', values: () => [new Point(1, 2), { x: 1, y: 2 }], playwright: [e, u], retest: [e, u] },
  { name: 'two instances of one class', values: () => [new Point(1, 2), new Point(1, 2)], playwright: [e, e], retest: [e, e] },
  { name: 'two instances of one class with other fields', values: () => [new Point(1, 2), new Point(1, 3)], playwright: [u, u], retest: [u, u] },
  { name: 'instances of two classes', values: () => [new Point(1, 2), new Other(1, 2)], playwright: [e, u], retest: [e, u] },
  { name: 'instances whose private fields differ', values: () => [new Secret('a'), new Secret('b')], playwright: [e, e], retest: [e, e] },
  { name: 'instances whose private fields agree', values: () => [new Secret('a'), new Secret('a')], playwright: [e, e], retest: [e, e] },
  { name: 'instances with one field alike and a private one not', values: () => [new Mixed('a', 'n'), new Mixed('b', 'n')], playwright: [e, e], retest: [e, e] },
  { name: 'instances with a getter on their class', values: () => [new WithGetter(1), new WithGetter(1)], playwright: [e, e], retest: [e, e] },
  { name: 'two empty instances', values: () => [new Marker(), new Marker()], playwright: [e, e], retest: [e, e] },
  { name: 'an empty instance and an empty object', values: () => [new Marker(), {}], playwright: [e, u], retest: [e, u] },
  { name: 'an instance with a key set to undefined and a plain object', values: () => [Object.assign(new Point(1, 2), { z: undefined }), { x: 1, y: 2 }], playwright: [e, u], retest: [e, u] },
  { name: 'an object with no prototype and a plain object', values: () => [Object.assign(Object.create(null), { a: 1 }), { a: 1 }], playwright: [e, u], retest: [e, u] },
  { name: 'a getter of its own and a value', values: () => [{ get a(): number { return 1 } }, { a: 1 }], playwright: [e, e], retest: [e, e] },
  { name: 'a key that is not enumerable', values: () => [Object.defineProperty({}, 'hidden', { value: 1, enumerable: false }), {}], playwright: [e, e], retest: [e, e] },
  { name: 'a proxy of a plain object', values: () => [new Proxy({ a: 1 }, {}), { a: 1 }], playwright: [e, e], retest: [e, e] },
  { name: 'arguments and an array', values: () => [argumentsOf(1), [1]], playwright: [u, u], retest: [u, u] },
  { name: 'two URLs that differ', values: () => [new URL('https://example.com/a'), new URL('https://example.com/b')], playwright: [u, u], retest: [u, u] },
  { name: 'two URLs that agree', values: () => [new URL('https://example.com/a'), new URL('https://example.com/a')], playwright: [e, e], retest: [e, e] },
  { name: 'a URL and its text', values: () => [new URL('https://example.com/a'), 'https://example.com/a'], playwright: [u, u], retest: [u, u] },
  { name: 'a URL and a plain object', values: () => [new URL('https://example.com/a'), {}], playwright: [u, u], retest: [u, u] },
  { name: 'URLSearchParams that differ', values: () => [new URLSearchParams('a=1'), new URLSearchParams('a=2')], playwright: [u, u], retest: [u, u] },
  { name: 'URLSearchParams that agree', values: () => [new URLSearchParams('a=1'), new URLSearchParams('a=1')], playwright: [e, e], retest: [e, e] },
  { name: 'Headers that differ', values: () => [new Headers({ a: '1' }), new Headers({ a: '2' })], playwright: [u, u], retest: [u, u] },
  { name: 'Maps in another order', values: () => [new Map([[1, 'a'], [2, 'b']]), new Map([[2, 'b'], [1, 'a']])], playwright: [e, e], retest: [e, e] },
  { name: 'Maps whose object keys are equal', values: () => [new Map([[{ k: 1 }, 'a']]), new Map([[{ k: 1 }, 'a']])], playwright: [e, e], retest: [e, e] },
  { name: 'Maps with another value', values: () => [new Map([[1, 'a']]), new Map([[1, 'b']])], playwright: [u, u], retest: [u, u] },
  { name: 'Maps with an undefined value under other keys', values: () => [new Map([[1, undefined]]), new Map([[2, undefined]])], playwright: [u, u], retest: [u, u] },
  { name: 'Maps with an undefined value each', values: () => [new Map([[1, undefined]]), new Map([[1, undefined]])], playwright: [e, e], retest: [e, e] },
  { name: 'Maps keyed by -0 and 0', values: () => [new Map([[-0, 'a']]), new Map([[0, 'a']])], playwright: [e, e], retest: [e, e] },
  { name: 'a Map subclass and a Map', values: () => [new Store([[1, 'a']]), new Map([[1, 'a']])], playwright: [u, u], retest: [u, u] },
  { name: 'a Map and an object', values: () => [new Map(), {}], playwright: [u, u], retest: [u, u] },
  { name: 'Sets in another order', values: () => [new Set([1, 2]), new Set([2, 1])], playwright: [e, e], retest: [e, e] },
  { name: 'Sets of equal objects', values: () => [new Set([{ a: 1 }]), new Set([{ a: 1 }])], playwright: [e, e], retest: [e, e] },
  { name: 'Sets of an object with a key set to undefined and an empty one', values: () => [new Set([{ a: undefined }]), new Set([{}])], playwright: [e, e], retest: [e, e] },
  { name: 'a Set and an array', values: () => [new Set([1]), [1]], playwright: [u, u], retest: [u, u] },
  { name: 'Sets equal one way only', values: () => [new Set([{ x: 1 }, { x: 1 }]), new Set([{ x: 1 }, { y: 2 }])], playwright: [e, e], retest: [r, r] },
  { name: 'the same Sets, given the other way round', values: () => [new Set([{ x: 1 }, { y: 2 }]), new Set([{ x: 1 }, { x: 1 }])], playwright: [u, u], retest: [u, u] },
  { name: 'Maps equal one way only', values: () => [new Map([[{ k: 1 }, 'a'], [{ k: 1 }, 'a']]), new Map([[{ k: 1 }, 'a'], [{ k: 2 }, 'b']])], playwright: [e, e], retest: [r, r] },
  { name: 'the same Maps, given the other way round', values: () => [new Map([[{ k: 1 }, 'a'], [{ k: 2 }, 'b']]), new Map([[{ k: 1 }, 'a'], [{ k: 1 }, 'a']])], playwright: [u, u], retest: [u, u] },
  { name: 'instances of an iterable class, alike', values: () => [new Bag([1, 2]), new Bag([1, 2])], playwright: [e, e], retest: [e, e] },
  { name: 'instances of an iterable class, in another order', values: () => [new Bag([1, 2]), new Bag([2, 1])], playwright: [u, u], retest: [u, u] },
  { name: 'Dates of one time', values: () => [new Date(0), new Date(0)], playwright: [e, e], retest: [e, e] },
  { name: 'Dates of other times', values: () => [new Date(0), new Date(1)], playwright: [u, u], retest: [u, u] },
  { name: 'two invalid Dates', values: () => [new Date(Number.NaN), new Date(Number.NaN)], playwright: [u, u], retest: [u, u] },
  { name: 'a Date and its number', values: () => [new Date(0), 0], playwright: [u, u], retest: [u, u] },
  { name: 'a Date subclass and a Date', values: () => [new Stamp(0), new Date(0)], playwright: [e, u], retest: [e, u] },
  { name: 'RegExps alike', values: () => [/a/g, /a/g], playwright: [e, e], retest: [e, e] },
  { name: 'RegExps with other flags', values: () => [/a/g, /a/i], playwright: [u, u], retest: [u, u] },
  { name: 'RegExps, one moved on', values: () => { const moved = /a/g; moved.lastIndex = 1; return [moved, /a/g] }, playwright: [e, e], retest: [e, e] },
  { name: 'typed arrays alike', values: () => [new Uint8Array([1, 2]), new Uint8Array([1, 2])], playwright: [e, e], retest: [e, e] },
  { name: 'typed arrays with other bytes', values: () => [new Uint8Array([1, 2]), new Uint8Array([1, 3])], playwright: [u, u], retest: [u, u] },
  { name: 'typed arrays of two kinds', values: () => [new Uint8Array([1, 2]), new Int8Array([1, 2])], playwright: [u, u], retest: [u, u] },
  { name: 'a typed array and an array', values: () => [new Uint8Array([1, 2]), [1, 2]], playwright: [u, u], retest: [u, u] },
  { name: 'typed arrays holding NaN', values: () => [new Float64Array([Number.NaN]), new Float64Array([Number.NaN])], playwright: [e, e], retest: [e, e] },
  { name: 'a Buffer and a Uint8Array', values: () => [Buffer.from([1, 2]), new Uint8Array([1, 2])], playwright: [e, u], retest: [e, u] },
  { name: 'ArrayBuffers that differ', values: () => [new Uint8Array([1]).buffer, new Uint8Array([2]).buffer], playwright: [e, t], retest: [r, r] },
  { name: 'ArrayBuffers that agree', values: () => [new Uint8Array([1]).buffer, new Uint8Array([1]).buffer], playwright: [e, e], retest: [r, r] },
  { name: 'DataViews that differ', values: () => [new DataView(new Uint8Array([1]).buffer), new DataView(new Uint8Array([2]).buffer)], playwright: [e, t], retest: [r, r] },
  { name: 'Blobs that differ', values: () => [new Blob(['a']), new Blob(['b'])], playwright: [e, e], retest: [r, r] },
  { name: 'Files that differ', values: () => [new File(['a'], 'a.txt', { lastModified: 0 }), new File(['b'], 'a.txt', { lastModified: 0 })], playwright: [e, e], retest: [r, r] },
  { name: 'SharedArrayBuffers that differ', values: () => [sharedBytes(1), sharedBytes(2)], playwright: [e, e], retest: [r, r] },
  { name: 'a Promise each', values: () => [Promise.resolve(1), Promise.resolve(1)], playwright: [e, e], retest: [r, r] },
  { name: 'a WeakMap each', values: () => [new WeakMap(), new WeakMap()], playwright: [e, e], retest: [r, r] },
  { name: 'a WeakSet each', values: () => [new WeakSet(), new WeakSet()], playwright: [e, e], retest: [r, r] },
  { name: 'a WeakRef each', values: () => [new WeakRef({}), new WeakRef({})], playwright: [e, e], retest: [r, r] },
  { name: 'NaN', values: () => [Number.NaN, Number.NaN], playwright: [e, e], retest: [e, e] },
  { name: 'NaN in an object', values: () => [{ a: Number.NaN }, { a: Number.NaN }], playwright: [e, e], retest: [e, e] },
  { name: '+0 and -0', values: () => [0, -0], playwright: [u, u], retest: [u, u] },
  { name: '+0 and -0 in an object', values: () => [{ a: 0 }, { a: -0 }], playwright: [u, u], retest: [u, u] },
  { name: 'a boxed number and a number', values: () => [Object(1), 1], playwright: [u, u], retest: [u, u] },
  { name: 'two boxed numbers', values: () => [Object(1), Object(1)], playwright: [e, e], retest: [e, e] },
  { name: 'two boxed strings that differ', values: () => [Object('a'), Object('b')], playwright: [u, u], retest: [u, u] },
  { name: 'two symbols of one name', values: () => [Symbol('a'), Symbol('a')], playwright: [u, u], retest: [u, u] },
  { name: 'one symbol', values: () => [shared, shared], playwright: [e, e], retest: [e, e] },
  { name: 'a symbol key on one side', values: () => [{ [shared]: 1 }, {}], playwright: [u, u], retest: [u, u] },
  { name: 'symbol keys with other values', values: () => [{ [shared]: 1 }, { [shared]: 2 }], playwright: [u, u], retest: [u, u] },
  { name: 'a symbol key set to undefined', values: () => [{ [shared]: undefined }, {}], playwright: [e, u], retest: [e, u] },
  { name: 'a cycle on both sides', values: () => [cyclic(), cyclic()], playwright: [e, e], retest: [e, e] },
  { name: 'two cycles of other shapes', values: () => cyclesOfOtherShapes(), playwright: [u, u], retest: [u, u] },
  { name: 'a cycle through an array', values: () => { const a: unknown[] = [1]; a.push(a); const b: unknown[] = [1]; b.push(b); return [a, b] }, playwright: [e, e], retest: [e, e] },
  { name: 'nested arrays, one with a hole', values: () => [[holeFirst()], [[undefined, 2]]], playwright: [e, u], retest: [e, u] },
  { name: 'an Array subclass and an array', values: () => [List.from([1]), [1]], playwright: [e, e], retest: [e, e] },
  { name: 'errors with one message', values: () => [new Error('x'), new Error('x')], playwright: [e, e], retest: [e, e] },
  { name: 'errors with other messages', values: () => [new Error('x'), new Error('y')], playwright: [u, u], retest: [u, u] },
  { name: 'errors of two classes', values: () => [new Error('x'), new TypeError('x')], playwright: [e, u], retest: [e, u] },
  { name: 'errors with other causes', values: () => [new Error('x', { cause: 'a' }), new Error('x', { cause: 'b' })], playwright: [e, e], retest: [r, r] },
  { name: 'errors with other fields', values: () => [Object.assign(new Error('x'), { code: 1 }), Object.assign(new Error('x'), { code: 2 })], playwright: [e, e], retest: [r, r] },
  { name: 'an Error subclass with other fields', values: () => [new NotFound('x', 404), new NotFound('x', 500)], playwright: [e, e], retest: [r, r] },
  { name: 'an Error subclass and an Error', values: () => [new NotFound('x', 404), new Error('x')], playwright: [e, u], retest: [r, u] },
  { name: 'AggregateErrors holding other errors', values: () => [new AggregateError([new Error('a')], 'x'), new AggregateError([new Error('b')], 'x')], playwright: [e, e], retest: [r, r] },
  { name: 'an error and a plain object', values: () => [new Error('x'), { message: 'x' }], playwright: [u, u], retest: [u, u] },
  { name: 'two functions', values: () => [() => 1, () => 1], playwright: [u, u], retest: [u, u] },
  { name: 'BigInts alike', values: () => [1n, 1n], playwright: [e, e], retest: [e, e] },
  { name: 'null and undefined', values: () => [null, undefined], playwright: [u, u], retest: [u, u] },
  // Review 3, finding 4: objects whose state is internal, proxies, cloned values and the own symbols of an iterable.
  { name: 'Temporal-style dates that differ', values: () => [new PlainDate('2026-12-01'), new PlainDate('2027-01-01')], playwright: [e, e], retest: [r, r] },
  { name: 'Intl.DateTimeFormat of two locales', values: () => [new Intl.DateTimeFormat('en-US'), new Intl.DateTimeFormat('de-DE')], playwright: [e, e], retest: [r, r] },
  { name: 'Intl.NumberFormat of two styles', values: () => [new Intl.NumberFormat('en', { style: 'percent' }), new Intl.NumberFormat('en')], playwright: [e, e], retest: [r, r] },
  { name: 'Intl.Collator of two locales', values: () => [new Intl.Collator('en'), new Intl.Collator('sv')], playwright: [e, e], retest: [r, r] },
  { name: 'Intl.Locale of two tags', values: () => [new Intl.Locale('en'), new Intl.Locale('fr')], playwright: [e, e], retest: [r, r] },
  { name: 'Intl.PluralRules of two locales', values: () => [new Intl.PluralRules('en'), new Intl.PluralRules('ar')], playwright: [e, e], retest: [r, r] },
  { name: 'Intl.RelativeTimeFormat of two locales', values: () => [new Intl.RelativeTimeFormat('en'), new Intl.RelativeTimeFormat('fr')], playwright: [e, e], retest: [r, r] },
  { name: 'Intl.ListFormat of two types', values: () => [new Intl.ListFormat('en', { type: 'conjunction' }), new Intl.ListFormat('en', { type: 'disjunction' })], playwright: [e, e], retest: [r, r] },
  { name: 'Intl.Segmenter of two granularities', values: () => [new Intl.Segmenter('en', { granularity: 'word' }), new Intl.Segmenter('en', { granularity: 'grapheme' })], playwright: [e, e], retest: [r, r] },
  { name: 'Intl.DisplayNames of two types', values: () => [new Intl.DisplayNames('en', { type: 'region' }), new Intl.DisplayNames('en', { type: 'language' })], playwright: [e, e], retest: [r, r] },
  { name: 'URLPatterns that differ', values: () => [new URLPattern({ pathname: '/a' }), new URLPattern({ pathname: '/b' })], playwright: [e, e], retest: [r, r] },
  { name: 'KeyObjects that differ', values: () => [createSecretKey(Buffer.from('a')), createSecretKey(Buffer.from('b'))], playwright: [e, e], retest: [r, r] },
  { name: 'Requests to two addresses', values: () => [new Request('https://example.com/a'), new Request('https://example.com/b')], playwright: [e, e], retest: [r, r] },
  { name: 'Responses with two bodies', values: () => [new Response('a'), new Response('b', { status: 404 })], playwright: [e, e], retest: [r, r] },
  { name: 'FinalizationRegistries', values: () => [new FinalizationRegistry(() => undefined), new FinalizationRegistry(() => undefined)], playwright: [e, e], retest: [r, r] },
  { name: 'AbortSignals, one aborted', values: () => [AbortSignal.abort('stop'), new AbortController().signal], playwright: [u, u], retest: [u, u] },
  { name: 'EventTargets', values: () => [new EventTarget(), new EventTarget()], playwright: [e, e], retest: [e, e] },
  { name: 'Events of two types', values: () => [new Event('a'), new Event('b')], playwright: [u, u], retest: [u, u] },
  { name: 'FormData that differ', values: () => [formData('1'), formData('2')], playwright: [u, u], retest: [u, u] },
  { name: 'FormData that agree', values: () => [formData('1'), formData('1')], playwright: [e, e], retest: [e, e] },
  { name: 'a Proxy around a Map each', values: () => [new Proxy(new Map([[1, 'a']]), {}), new Proxy(new Map([[1, 'b']]), {})], playwright: [t, t], retest: [r, r] },
  { name: 'a Proxy around a Date each', values: () => [new Proxy(new Date(0), {}), new Proxy(new Date(1), {})], playwright: [e, e], retest: [r, r] },
  { name: 'a Proxy around a Blob each', values: () => [new Proxy(new Blob(['a']), {}), new Proxy(new Blob(['b']), {})], playwright: [e, e], retest: [r, r] },
  { name: 'a Proxy around an array and an array', values: () => [new Proxy([1], {}), [1]], playwright: [e, e], retest: [e, e] },
  { name: 'a Proxy around an instance and another instance', values: () => [new Proxy(new Point(1, 2), {}), new Point(1, 3)], playwright: [u, u], retest: [u, u] },
  { name: 'a cloned instance and the instance', values: () => [structuredClone(new Point(1, 2)), new Point(1, 2)], playwright: [e, u], retest: [e, u] },
  { name: 'a cloned Map and the Map', values: () => [structuredClone(new Map([[1, { a: 1 }]])), new Map([[1, { a: 1 }]])], playwright: [e, e], retest: [e, e] },
  { name: 'a cloned Error and the Error', values: () => [structuredClone(new Error('x')), new Error('x')], playwright: [e, e], retest: [e, e] },
  { name: 'a cloned Date and the Date', values: () => [structuredClone(new Date(0)), new Date(0)], playwright: [e, e], retest: [e, e] },
  { name: 'iterable objects written alike', values: () => [iterableLiteral(), iterableLiteral()], playwright: [e, e], retest: [e, e] },
  { name: 'iterables with another hidden symbol', values: () => [withHiddenSymbol(1), withHiddenSymbol(2)], playwright: [u, u], retest: [u, u] },
]
