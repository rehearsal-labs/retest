import { KeyObject } from 'node:crypto'
import { types } from 'node:util'
import { formatValue } from '../api/format-value.ts'

// Lane D2, C-051 and D167: `toEqual` and `toStrictEqual` as Playwright Test 1.65.1 compares, which is Jest's `equals`
// with its iterable tester, and for `toStrictEqual` its type, sparse-array and buffer testers
// (playwright/lib/matchers/expect.js). An instance of a class is compared by its own enumerable keys, as Playwright's is,
// so its private fields and the state its closures hold are not seen. Where Playwright's own answer is broken or
// meaningless, Retest refuses by name (`NotCompared`, `refusedKinds`): buffers, a Promise, the weak collections, a Blob
// or a File, two errors of one message that differ in their cause or fields, and two Sets or Maps that are equal one
// way only, where Playwright's answer depends on the order of its two arguments. By kind rather than by name (review 3,
// finding 4): an object of a built-in or library kind, such as `Intl.DateTimeFormat`, `URLPattern` or a Temporal date,
// that shows Playwright no key on either side, and a Proxy around a built-in.

/** How `toEqual` compares, printed with every result so a reader never has to guess. */
export const equalComparison =
  "deep equality: primitives by Object.is, own enumerable keys and symbols of any object whatever its class, keys set to undefined left out, arrays and typed arrays item by item, Date by its time, RegExp by source and flags, URL by its address, an Error by its message, a Map and a Set by member in any order, other iterables item by item, as Playwright Test compares; private fields are not seen; a buffer, a Promise, a weak collection, a Blob or File, an object of a built-in or library kind that shows no keys, such as Intl.DateTimeFormat or URLPattern, a Proxy around a built-in, errors of one message with another cause or fields, and Sets or Maps equal one way only are refused"

/** How `toStrictEqual` compares. */
export const strictComparison =
  'strict deep equality, as Playwright Test compares: as toEqual, but keys set to undefined count, both values are made by the same class, arrays keep the same holes and a typed array compares by its bytes; the same values as toEqual are refused'

/** How a comparison reads keys and types: Playwright's `toEqual` (loose) or `toStrictEqual` (strict). */
type Mode = {
  /** Whether a key set to undefined counts as a key. */
  readonly undefinedKeys: boolean
  /** Whether two objects must be made by the same class, and an array keep the same holes. */
  readonly types: boolean
}

const loose: Mode = { undefinedKeys: false, types: false }
const strict: Mode = { undefinedKeys: true, types: true }

// Inside a Map or a Set, Playwright's toStrictEqual compares the members as toEqual reads keys, the types still checked.
function membersOf(mode: Mode): Mode {
  return mode.types ? { undefinedKeys: false, types: true } : loose
}

// The pairs being compared further up, as Jest keeps them, so a cycle on one side matches only the same cycle on the other.
type Stacks = { readonly actual: object[]; readonly expected: object[] }

/** The values `toEqual` and `toStrictEqual` refuse by name, and nothing else (D167). */
export const refusedKinds = ['ArrayBuffer', 'SharedArrayBuffer', 'DataView', 'Promise', 'WeakMap', 'WeakSet', 'WeakRef', 'Blob', 'File', 'errors', 'one way', 'internal state', 'Proxy'] as const

/** One of `refusedKinds`. */
export type RefusedKind = (typeof refusedKinds)[number]

/**
 * A value `toEqual` or `toStrictEqual` does not compare, and why: Playwright's own answer there is broken or meaningless.
 * Thrown from inside a comparison and turned into the matcher's refusal by name.
 */
export class NotCompared extends Error {
  readonly kind: RefusedKind
  readonly what: string
  readonly at: string
  readonly why: string
  readonly todo: string

  constructor({ kind, what, at, why, todo }: { kind: RefusedKind; what: string; at: string; why: string; todo: string }) {
    super(`${what} is not compared`)
    this.name = 'NotCompared'
    this.kind = kind
    this.what = what
    this.at = at
    this.why = why
    this.todo = todo
  }

  /** The refusal as `matcher` words it, such as "toEqual does not compare an instance of Point in Retest, …". */
  sentence(matcher: string): string {
    const where = this.at === '' ? '' : `, found at ${this.at.replace(/^\./, '')}`
    return `${matcher} does not compare ${this.what} in Retest${where}: ${this.why.replaceAll('MATCHER', matcher)} ${this.todo.replaceAll('MATCHER', matcher)}`
  }
}

/**
 * Where two values first differ as Playwright Test's `toEqual` compares them, such as `.items[2].title`; `''` when they
 * differ as a whole, and undefined when they are equal. Throws `NotCompared` for a value Retest does not compare.
 *
 * @example looseDifference({ a: 1, b: undefined }, { a: 1 }) // undefined
 */
export function looseDifference(actual: unknown, expected: unknown): string | undefined {
  return differ(actual, expected, '', loose, { actual: [], expected: [] })
}

/**
 * Where two values first differ as Playwright Test's `toStrictEqual` compares them; undefined when they are equal.
 * Throws `NotCompared` for a value Retest does not compare.
 *
 * @example strictDifference({ a: undefined }, {}) // '.a'
 */
export function strictDifference(actual: unknown, expected: unknown): string | undefined {
  return differ(actual, expected, '', strict, { actual: [], expected: [] })
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}

function differ(actual: unknown, expected: unknown, path: string, mode: Mode, stacks: Stacks): string | undefined {
  if (Object.is(actual, expected)) return undefined
  if (!isObject(actual) || !isObject(expected)) return path
  refuseProxy(actual, path)
  refuseProxy(expected, path)
  if (mode.types && !sameType(actual, expected)) return path
  const iterable = differIterables(actual, expected, path, mode, stacks)
  if (iterable !== 'not iterable') return iterable
  if (mode.types && isTypedArray(actual) && isTypedArray(expected)) return sameBytes(actual, expected) ? undefined : path
  if (actual instanceof Error && expected instanceof Error) return differErrors(actual, expected, path, mode)
  const kind = Object.prototype.toString.call(actual)
  if (kind !== Object.prototype.toString.call(expected)) return path
  const special = differSpecial(kind, actual, expected, path)
  if (special !== 'keyed') return special
  refuseBroken(actual, path)
  refuseBroken(expected, path)
  refuseInternal(actual, expected, path)
  return withinStacks(actual, expected, path, stacks, () => differKeyed(actual, expected, path, mode, stacks))
}

// Playwright's typeEquality: the same constructor, or two arrays, or two built-ins of one name.
function sameType(actual: object, expected: object): boolean {
  const left: unknown = Reflect.get(actual, 'constructor')
  const right: unknown = Reflect.get(expected, 'constructor')
  if (left === right || (Array.isArray(actual) && Array.isArray(expected))) return true
  return typeof left === 'function' && typeof right === 'function' && left.name === right.name && isNative(left) && isNative(right)
}

function isNative(value: unknown): boolean {
  return typeof value === 'function' && Function.prototype.toString.call(value).includes('[native code]')
}

function isTypedArray(value: object): value is ArrayBufferView {
  return ArrayBuffer.isView(value) && !(value instanceof DataView)
}

function sameBytes(actual: ArrayBufferView, expected: ArrayBufferView): boolean {
  if (actual.byteLength !== expected.byteLength) return false
  const left = new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength)
  const right = new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength)
  return left.every((byte, index) => byte === right[index])
}

// Boxed primitives, Date, RegExp and URL, as Playwright compares each; 'keyed' for a value compared by its keys.
function differSpecial(kind: string, actual: object, expected: object, path: string): string | undefined | 'keyed' {
  switch (kind) {
    case '[object Boolean]':
    case '[object String]':
    case '[object Number]':
      return Object.is(actual.valueOf(), expected.valueOf()) ? undefined : path
    case '[object Date]':
      return Number(actual) === Number(expected) ? undefined : path
    case '[object RegExp]':
      return actual instanceof RegExp && expected instanceof RegExp && actual.source === expected.source && actual.flags === expected.flags ? undefined : path
    case '[object URL]':
      return actual instanceof URL && expected instanceof URL && actual.href === expected.href ? undefined : path
    default:
      return 'keyed'
  }
}

// Jest's cycle rule: a value met again further up equals only the value it was met with there.
function withinStacks(actual: object, expected: object, path: string, stacks: Stacks, compare: () => string | undefined): string | undefined {
  for (let index = stacks.actual.length - 1; index >= 0; index--) {
    if (stacks.actual[index] === actual) return stacks.expected[index] === expected ? undefined : path
    if (stacks.expected[index] === expected) return path
  }
  stacks.actual.push(actual)
  stacks.expected.push(expected)
  const found = compare()
  stacks.actual.pop()
  stacks.expected.pop()
  return found
}

// A built-in whose equality Playwright's comparison gets wrong: it reads only own keys, and these keep what they hold
// elsewhere, so any two compare equal there, or, for a buffer, its toStrictEqual throws. A built-in is told by the tag it
// shows, such as Blob, since Node writes several of them in JavaScript. Every other object, an instance of a class
// included, is compared by its keys as Playwright compares it.
function refuseBroken(value: object, path: string): void {
  const broken = brokenBuiltIns[tagOf(value)]
  if (broken !== undefined) throw new NotCompared({ ...broken, at: path })
}

// The tag a value shows, such as Map, Intl.DateTimeFormat or Object.
function tagOf(value: object): string {
  return Object.prototype.toString.call(value).slice('[object '.length, -1)
}

function article(name: string): string {
  return /^[AEIO]/.test(name) ? 'an' : 'a'
}

// An object whose tag a built-in or a library sets, such as Intl.DateTimeFormat, URLPattern, Request or a Temporal date,
// and that shows no key Playwright reads on either side: its state lies in internal slots or private fields, so
// Playwright finds any two of the kind equal. An instance of a class with no tag of its own is compared as Playwright
// compares it (D167), and so is any object that shows keys, as AbortSignal and Event do in Node.
function refuseInternal(actual: object, expected: object, path: string): void {
  const byClass = internalClassOf(actual) ?? internalClassOf(expected)
  const tag = byClass ?? tagOf(actual)
  if (byClass === undefined) {
    if (tag === 'Object' || tag === 'Arguments' || Array.isArray(actual) || isTypedArray(actual)) return
    if (keysOf(actual).length > 0 || keysOf(expected).length > 0) return
  }
  throw new NotCompared({
    kind: 'internal state',
    what: `${article(tag)} ${tag}`,
    at: path,
    why: `MATCHER in Playwright finds any two equal, since ${article(tag)} ${tag} keeps its state where no key shows it.`,
    todo: internalTodo(tag),
  })
}

// The built-ins whose state is internal on every Node but which Node 24.12, the oldest Retest takes, does not mark: it
// gives URLPattern and KeyObject no tag of their own, and a KeyObject keys whose values are internal handles that
// compare equal. They are told by their class.
function internalClassOf(value: object): string | undefined {
  if (value instanceof URLPattern) return 'URLPattern'
  if (value instanceof KeyObject) return 'KeyObject'
  return undefined
}

function internalTodo(tag: string): string {
  if (tag.startsWith('Intl.')) return "Compare its resolved options, such as expect(format.resolvedOptions().locale).toBe('en-US')."
  if (tag.startsWith('Temporal.')) return "Compare its text, such as expect(date.toString()).toBe('2026-12-01')."
  if (tag === 'URLPattern') return "Compare its parts, such as expect(pattern.pathname).toBe('/tasks/:id')."
  if (tag === 'Request' || tag === 'Response') return 'Compare what it carries, such as its url, its status or its text.'
  if (tag === 'KeyObject') return 'Compare what it exports, such as key.export().'
  return 'Compare what its methods show.'
}

// A Proxy around a built-in that keeps its state in internal slots: Playwright throws on one around a Map or a Set, and
// finds any two around a Date or a Blob equal, since the slots stay with the object it wraps. A Proxy around a plain
// object, an array, an error or an instance of a class is compared through its traps, as Playwright compares it.
function refuseProxy(value: object, path: string): void {
  if (!types.isProxy(value) || Array.isArray(value) || value instanceof Error) return
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype === Object.prototype || prototype === null) return
  const tag = tagOf(value)
  const maker: unknown = Reflect.get(value, 'constructor')
  if (tag === 'Object' && !isNative(maker)) return
  const name = tag !== 'Object' ? tag : typeof maker === 'function' ? maker.name : 'built-in'
  throw new NotCompared({
    kind: 'Proxy',
    what: `a Proxy around ${article(name)} ${name}`,
    at: path,
    why: `MATCHER in Playwright throws on it or finds any two equal, since what ${article(name)} ${name} holds stays with the object the Proxy wraps.`,
    todo: 'Compare the object it wraps, or what its methods show.',
  })
}

type Broken = { readonly kind: RefusedKind; readonly what: string; readonly why: string; readonly todo: string }

const bytes: Broken = {
  kind: 'ArrayBuffer',
  what: 'an ArrayBuffer',
  why: "Playwright's toEqual finds any two equal, since a buffer's bytes are not in its keys, and its toStrictEqual throws on two that differ.",
  todo: 'Compare a view of its bytes, such as expect(new Uint8Array(buffer)).MATCHER(new Uint8Array([1, 2])).',
}

const brokenBuiltIns: Readonly<Record<string, Broken>> = {
  ArrayBuffer: bytes,
  SharedArrayBuffer: { ...bytes, kind: 'SharedArrayBuffer', what: 'a SharedArrayBuffer', why: "MATCHER in Playwright finds any two equal, since a buffer's bytes are not in its keys." },
  DataView: { ...bytes, kind: 'DataView', what: 'a DataView', todo: 'Compare a view of its bytes, such as expect(new Uint8Array(view.buffer)).MATCHER(new Uint8Array([1, 2])).' },
  Blob: { kind: 'Blob', what: 'a Blob', why: 'MATCHER in Playwright finds any two Blobs equal, since what a Blob holds is not in its keys.', todo: "Compare its text, such as expect(await blob.text()).toBe('Saved')." },
  File: { kind: 'File', what: 'a File', why: 'MATCHER in Playwright finds any two Files equal, since what a File holds is not in its keys.', todo: "Compare its name and text, such as expect(await file.text()).toBe('Saved')." },
  Promise: { kind: 'Promise', what: 'a Promise', why: 'MATCHER in Playwright finds any two Promises equal.', todo: 'Await it, then compare its value.' },
  WeakMap: { kind: 'WeakMap', what: 'a WeakMap', why: 'MATCHER in Playwright finds any two equal, since what a WeakMap holds cannot be listed.', todo: 'Compare what you put in it.' },
  WeakSet: { kind: 'WeakSet', what: 'a WeakSet', why: 'MATCHER in Playwright finds any two equal, since what a WeakSet holds cannot be listed.', todo: 'Compare what you put in it.' },
  WeakRef: { kind: 'WeakRef', what: 'a WeakRef', why: 'MATCHER in Playwright finds any two equal.', todo: 'Compare what it refers to, read with deref().' },
}

// Playwright's iterable tester: two Maps or two Sets by their members in any order, and any other iterable built-in,
// such as URLSearchParams or Headers, by its items in order and then its own keys. Arrays and typed arrays are left to
// the keyed comparison. 'not iterable' when the tester does not apply.
function differIterables(actual: object, expected: object, path: string, mode: Mode, stacks: Stacks): string | undefined | 'not iterable' {
  if (Array.isArray(actual) || Array.isArray(expected) || ArrayBuffer.isView(actual) || ArrayBuffer.isView(expected)) return 'not iterable'
  if (!isIterable(actual) || !isIterable(expected)) return 'not iterable'
  if (!sameType(actual, expected)) return path
  return withinStacks(actual, expected, path, stacks, () => {
    if (actual instanceof Set && expected instanceof Set) return differSets(actual, expected, path, mode, stacks)
    if (actual instanceof Map && expected instanceof Map) return differMaps(actual, expected, path, mode, stacks)
    const left = [...actual]
    const right = [...expected]
    if (left.length !== right.length) return `${path}.length`
    for (const [index, item] of left.entries()) {
      const found = differ(item, right[index], `${path}[${index}]`, membersOf(mode), stacks)
      if (found !== undefined) return found
    }
    return differ(ownEntries(actual), ownEntries(expected), path, loose, stacks)
  })
}

function isIterable(value: object): value is Iterable<unknown> {
  return typeof Reflect.get(value, Symbol.iterator) === 'function'
}

// Playwright's own entries of an iterable: every own symbol but Symbol.iterator, enumerable or not, then the own
// enumerable string keys, so two iterables written alike are equal whatever their iterator functions are.
function ownEntries(value: object): unknown[] {
  const symbols = Object.getOwnPropertySymbols(value)
    .filter((key) => key !== Symbol.iterator)
    .map((key) => [key, Reflect.get(value, key)])
  return [...symbols, ...Object.entries(value)]
}

function equalMembers(actual: unknown, expected: unknown, mode: Mode, stacks: Stacks): boolean {
  return differ(actual, expected, '', membersOf(mode), stacks) === undefined
}

// Playwright finds each member of the first Set held by the second, by itself or by an equal one, and the sizes equal.
// That reads one way only: when it holds, the second is read against the first as well, and two Sets equal one way
// alone are refused, since Playwright would call them equal.
function differSets(actual: Set<unknown>, expected: Set<unknown>, path: string, mode: Mode, stacks: Stacks): string | undefined {
  if (actual.size !== expected.size) return `${path}.size`
  const held = (from: Set<unknown>, into: Set<unknown>): boolean => [...from].every((member) => into.has(member) || [...into].some((other) => equalMembers(member, other, mode, stacks)))
  if (!held(actual, expected)) return path
  if (!held(expected, actual)) throw oneWay('Sets', path)
  return undefined
}

const allHeld: unique symbol = Symbol('all held')

// The first key of `from` whose entry `into` holds neither by that key nor by an equal key with an equal value.
function unheldKey(from: Map<unknown, unknown>, into: Map<unknown, unknown>, mode: Mode, stacks: Stacks): unknown {
  for (const [key, value] of from) {
    if (into.has(key) && equalMembers(value, into.get(key), mode, stacks)) continue
    const found = [...into].some(([otherKey, otherValue]) => equalMembers(key, otherKey, mode, stacks) && equalMembers(value, otherValue, mode, stacks))
    if (!found) return key
  }
  return allHeld
}

function differMaps(actual: Map<unknown, unknown>, expected: Map<unknown, unknown>, path: string, mode: Mode, stacks: Stacks): string | undefined {
  if (actual.size !== expected.size) return `${path}.size`
  const missing = unheldKey(actual, expected, mode, stacks)
  if (missing !== allHeld) return `${path}.get(${formatValue(missing)})`
  if (unheldKey(expected, actual, mode, stacks) !== allHeld) throw oneWay('Maps', path)
  return undefined
}

function oneWay(kind: 'Sets' | 'Maps', path: string): NotCompared {
  const member = kind === 'Sets' ? 'member' : 'entry'
  return new NotCompared({
    kind: 'one way',
    what: `these two ${kind}`,
    at: path,
    why: `each ${member} of the first has an equal one in the second, but not each of the second in the first, and MATCHER in Playwright reads them one way only, so its answer turns on which value it is given first.`,
    todo: 'Compare them as arrays in one order, such as expect([...first].sort()).MATCHER([...second].sort()).',
  })
}

// Playwright compares two errors by their message alone, and toStrictEqual by their class too, as it does every
// object's. Their class is left to that rule. When the messages agree but the errors differ in their cause or own
// fields, such as a status, which a test that builds the expected error writes in order to check them, Retest refuses
// rather than call them equal (D167).
function differErrors(actual: Error, expected: Error, path: string, mode: Mode): string | undefined {
  if (actual.message !== expected.message) return `${path}.message`
  const unread: string[] = []
  const causes = [Object.hasOwn(actual, 'cause'), Object.hasOwn(expected, 'cause')]
  if (causes[0] !== causes[1] || (causes[0] === true && looseDifferenceSafe(actual.cause, expected.cause))) unread.push('cause')
  if (looseDifferenceSafe(fieldsOf(actual), fieldsOf(expected))) unread.push('fields')
  if (unread.length === 0) return undefined
  throw new NotCompared({
    kind: 'errors',
    what: 'two errors with one message',
    at: path,
    why: `MATCHER in Playwright compares ${mode.types ? 'two errors of one class' : 'errors'} by their message alone, and these differ in their ${listed(unread)}.`,
    todo: 'Compare what you mean, such as expect(error.status).toBe(404).',
  })
}

// An error's own fields: its enumerable keys, and the errors an AggregateError holds.
function fieldsOf(error: Error): Record<PropertyKey, unknown> {
  const fields: Record<PropertyKey, unknown> = {}
  for (const key of Reflect.ownKeys(error)) if (Object.prototype.propertyIsEnumerable.call(error, key)) fields[key] = Reflect.get(error, key)
  if (error instanceof AggregateError) fields['errors'] = error.errors
  return fields
}

// Whether two values differ, a value Retest would refuse counting as a difference, for what an error holds.
function looseDifferenceSafe(actual: unknown, expected: unknown): boolean {
  try {
    return looseDifference(actual, expected) !== undefined
  } catch (error) {
    if (error instanceof NotCompared) return true
    throw error
  }
}

function listed(words: readonly string[]): string {
  if (words.length < 2) return words.join('')
  return `${words.slice(0, -1).join(', ')} and ${words.at(-1) ?? ''}`
}

// Jest's keyed comparison: the own enumerable keys, symbols included, of any object, an instance of a class as much as a
// plain object. Loose, a key set to undefined on one side matches its absence on the other; strict, it counts, an array keeps
// its length and its holes, and every value below is compared strictly.
function differKeyed(actual: object, expected: object, path: string, mode: Mode, stacks: Stacks): string | undefined {
  if (mode.types && Array.isArray(actual) && Array.isArray(expected)) {
    if (actual.length !== expected.length) return `${path}.length`
    const holes = differ(Object.keys(actual), Object.keys(expected), '', loose, { actual: [], expected: [] })
    if (holes !== undefined) return path
    return differKeys(actual, expected, path, strict, stacks)
  }
  return differKeys(actual, expected, path, mode, stacks)
}

function keysOf(value: object): PropertyKey[] {
  return Reflect.ownKeys(value).filter((key) => Object.prototype.propertyIsEnumerable.call(value, key))
}

function differKeys(actual: object, expected: object, path: string, mode: Mode, stacks: Stacks): string | undefined {
  const counted = (value: object, key: PropertyKey): boolean => mode.undefinedKeys || Reflect.get(value, key) !== undefined
  const actualKeys = keysOf(actual).filter((key) => counted(actual, key))
  const expectedKeys = keysOf(expected).filter((key) => counted(expected, key))
  const extra = expectedKeys.find((key) => !actualKeys.includes(key))
  if (extra !== undefined) return keyPath(path, extra)
  for (const key of actualKeys) {
    if (!expectedKeys.includes(key)) return keyPath(path, key)
    const found = differ(Reflect.get(actual, key), Reflect.get(expected, key), keyPath(path, key), mode, stacks)
    if (found !== undefined) return found
  }
  return undefined
}

function keyPath(path: string, key: PropertyKey): string {
  if (typeof key === 'symbol') return `${path}[${String(key)}]`
  const name = String(key)
  if (/^\d+$/.test(name)) return `${path}[${name}]`
  return /^[A-Za-z_$][\w$]*$/.test(name) ? `${path}.${name}` : `${path}[${JSON.stringify(name)}]`
}
