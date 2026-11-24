import { formatValue } from '../api/format-value.ts'
import { shorten } from '../protocol/text.ts'
import { equalComparison, looseDifference, NotCompared, strictComparison, strictDifference } from './equality.ts'

/** What a value matcher checks, for `expect` and for each look of `expect.poll`. */
export type ValueCheck = {
  /** The matcher as the test wrote it: `not.` before it when negated. */
  readonly matcher: string
  /** The expected value as messages show it. */
  readonly expected: string
  readonly comparison: string
  /** Why `actual` does not pass, as a sentence, or undefined when it passes. */
  mismatch(actual: unknown): string | undefined
  /** Why `actual` does pass, as a sentence, which a negation fails with. Absent on a check no negation takes. */
  met?(actual: unknown): string
  /**
   * Why the matcher cannot judge `actual` at all, as `toBeGreaterThan` on text: a misuse of the matcher, which fails as
   * `usage` whether or not it is negated.
   */
  refusal?(actual: unknown): string | undefined
}

/**
 * A value check turned around by `.not`: it passes where the check does not, and fails with why the check passes. A
 * value the check cannot judge fails it as well.
 *
 * @example negatedCheck(sameCheck(2)).mismatch(2) // 'Expected not 2, received 2. toBe compares with Object.is.'
 */
export function negatedCheck(check: ValueCheck): ValueCheck {
  const met = check.met
  if (met === undefined) throw new Error(`${check.matcher} has no negation`)
  return {
    matcher: `not.${check.matcher}`,
    expected: `not ${check.expected}`,
    comparison: check.comparison,
    mismatch: (actual) => (check.mismatch(actual) === undefined ? met(actual) : undefined),
    ...(check.refusal === undefined ? {} : { refusal: check.refusal }),
  }
}

// How a value reads in a message, cut short.
function shown(value: unknown): string {
  return shorten(formatValue(value))
}

const sameValue = 'Object.is'
const containment = 'text holds it, case-sensitive; an array holds an item equal to it by SameValueZero'
const search = 'a RegExp search anywhere in the text, with the flags of the pattern'

/** Passes when the value is `expected` by `Object.is`. */
export function sameCheck(expected: unknown): ValueCheck {
  const written = formatValue(expected)
  return {
    matcher: 'toBe',
    expected: written,
    comparison: sameValue,
    mismatch: (actual) => (Object.is(actual, expected) ? undefined : `Expected ${shorten(written)}, received ${shown(actual)}. toBe compares with ${sameValue}.`),
    met: (actual) => `Expected not ${shorten(written)}, received ${shown(actual)}. toBe compares with ${sameValue}.`,
  }
}

/**
 * Why `check` does not compare `actual` at all, as its refusal by name, or undefined when it compares it: a value whose
 * equality Playwright Test would decide on its own keys alone, such as an instance of a class (C-051, equality.ts).
 *
 * @example notComparedBy(equalCheck(new Point(1, 2)), new Point(1, 2)) // 'toEqual does not compare an instance of Point in Retest: …'
 */
export function notComparedBy(check: ValueCheck, actual: unknown): string | undefined {
  try {
    check.mismatch(actual)
    return undefined
  } catch (error) {
    if (error instanceof NotCompared) return error.sentence(check.matcher.replace(/^not\./, ''))
    throw error
  }
}

/** Passes when the value equals `expected` under `equalComparison`, and says where they first differ. */
export function equalCheck(expected: unknown): ValueCheck {
  return deepCheck('toEqual', expected, equalComparison, looseDifference)
}

/** Passes when the value equals `expected` under `strictComparison`, as Playwright Test's `toStrictEqual` (C-050). */
export function strictEqualCheck(expected: unknown): ValueCheck {
  return deepCheck('toStrictEqual', expected, strictComparison, strictDifference)
}

function deepCheck(matcher: string, expected: unknown, comparison: string, difference: (actual: unknown, expected: unknown) => string | undefined): ValueCheck {
  const written = formatValue(expected)
  return {
    matcher,
    expected: written,
    comparison,
    mismatch: (actual) => {
      const path = difference(actual, expected)
      if (path === undefined) return undefined
      const where = path === '' ? '' : ` They differ at ${path.replace(/^\./, '')}.`
      return `Expected ${shorten(written)}, received ${shown(actual)}.${where}`
    },
    met: (actual) => `Expected anything but ${shorten(written)}, received ${shown(actual)}, which is equal. Compared by ${comparison}.`,
  }
}

function isIterable(value: unknown): value is Iterable<unknown> {
  return typeof value === 'object' && value !== null && typeof Reflect.get(value, Symbol.iterator) === 'function'
}

// The items of an array, a set, a map's entries or any other iterable, but a string, which `toContain` reads as text.
function itemsOf(value: unknown): readonly unknown[] | undefined {
  return isIterable(value) ? Array.from(value) : undefined
}

/** Passes when a string holds the text `expected`, or an array, a set or another iterable holds `expected` as one of its items. */
export function containCheck(expected: unknown): ValueCheck {
  const written = formatValue(expected)
  return {
    matcher: 'toContain',
    expected: written,
    comparison: containment,
    mismatch: (actual) => {
      if (typeof actual === 'string' && typeof expected === 'string') return actual.includes(expected) ? undefined : notIn(actual, written)
      const items = typeof actual === 'string' ? undefined : itemsOf(actual)
      if (items !== undefined) return items.includes(expected) ? undefined : notIn(actual, written)
      return `Expected ${typeof expected === 'string' ? 'a string, an array or another iterable' : 'an array or another iterable'} to look in, received ${shown(actual)}.`
    },
    met: (actual) => `Expected ${shown(actual)} not to contain ${shorten(written)}.`,
    refusal: (actual) => {
      if (typeof actual === 'string') return typeof expected === 'string' ? undefined : `toContain() on a string takes the text to look for, received ${shorten(written)}.`
      return itemsOf(actual) === undefined ? `toContain looks in a string, an array or another iterable, received ${shown(actual)}.` : undefined
    },
  }
}

/** Passes when an array or another iterable holds an item equal to `expected` under `equalComparison` (C-050). */
export function containEqualCheck(expected: unknown): ValueCheck {
  const written = formatValue(expected)
  const holds = (actual: unknown): boolean => (itemsOf(actual) ?? []).some((item) => looseDifference(item, expected) === undefined)
  return {
    matcher: 'toContainEqual',
    expected: written,
    comparison: `an item equal by ${equalComparison}`,
    mismatch: (actual) => (holds(actual) ? undefined : `Expected ${shown(actual)} to contain an item equal to ${shorten(written)}.`),
    met: (actual) => `Expected ${shown(actual)} not to contain an item equal to ${shorten(written)}.`,
    refusal: (actual) => (itemsOf(actual) === undefined ? `toContainEqual looks in an array or another iterable, received ${shown(actual)}.` : undefined),
  }
}

/**
 * Passes when the text matches `pattern` anywhere, or holds it when it is a string, as Playwright Test's. The pattern's
 * `lastIndex` is left as it was.
 */
export function matchCheck(pattern: RegExp | string): ValueCheck {
  const written = typeof pattern === 'string' ? formatValue(pattern) : String(pattern)
  const holds = (actual: string): boolean => (typeof pattern === 'string' ? actual.includes(pattern) : actual.search(pattern) !== -1)
  return {
    matcher: 'toMatch',
    expected: written,
    comparison: typeof pattern === 'string' ? 'the text holds the string, case-sensitive' : search,
    mismatch: (actual) => {
      if (typeof actual !== 'string') return `Expected text to match ${written}, received ${shown(actual)}.`
      return holds(actual) ? undefined : `Expected ${shown(actual)} to match ${written}.`
    },
    met: (actual) => `Expected ${shown(actual)} not to match ${written}.`,
    refusal: (actual) => (typeof actual === 'string' ? undefined : `toMatch is for strings, received ${shown(actual)}.`),
  }
}

function notIn(actual: unknown, written: string): string {
  return `Expected ${shown(actual)} to contain ${shorten(written)}.`
}

/** A check whose value is a state of the value itself, such as `toBeTruthy()`: it holds or it does not. */
function stateCheck(matcher: string, expected: string, comparison: string, holds: (actual: unknown) => boolean): ValueCheck {
  return {
    matcher,
    expected,
    comparison,
    mismatch: (actual) => (holds(actual) ? undefined : `Expected ${expected}, received ${shown(actual)}.`),
    met: (actual) => `Expected not ${expected}, received ${shown(actual)}.`,
  }
}

/** Passes on a value JavaScript reads as true in a condition. */
export function truthyCheck(): ValueCheck {
  return stateCheck('toBeTruthy', 'a truthy value', 'true in a condition', Boolean)
}

/** Passes on a value JavaScript reads as false in a condition: false, 0, -0, 0n, '', null, undefined and NaN. */
export function falsyCheck(): ValueCheck {
  return stateCheck('toBeFalsy', 'a falsy value', 'false in a condition', (actual) => !actual)
}

/** Passes on null. */
export function nullCheck(): ValueCheck {
  return stateCheck('toBeNull', 'null', sameValue, (actual) => actual === null)
}

/** Passes on undefined. */
export function undefinedCheck(): ValueCheck {
  return stateCheck('toBeUndefined', 'undefined', sameValue, (actual) => actual === undefined)
}

/** Passes on any value but undefined. */
export function definedCheck(): ValueCheck {
  return stateCheck('toBeDefined', 'a defined value', 'anything but undefined', (actual) => actual !== undefined)
}

/** Passes on NaN. */
export function nanCheck(): ValueCheck {
  return stateCheck('toBeNaN', 'NaN', 'Number.isNaN', (actual) => Number.isNaN(actual))
}

/** The four matchers that compare a number with a bound. */
export type OrderMatcher = 'toBeGreaterThan' | 'toBeGreaterThanOrEqual' | 'toBeLessThan' | 'toBeLessThanOrEqual'

type Order = { readonly words: string; readonly holds: (actual: number | bigint, bound: number | bigint) => boolean }

/** How `toBeGreaterThan` and its three siblings compare, by name. */
const orders: Readonly<Record<OrderMatcher, Order>> = {
  toBeGreaterThan: { words: 'greater than', holds: (actual, bound) => actual > bound },
  toBeGreaterThanOrEqual: { words: 'greater than or equal to', holds: (actual, bound) => actual >= bound },
  toBeLessThan: { words: 'less than', holds: (actual, bound) => actual < bound },
  toBeLessThanOrEqual: { words: 'less than or equal to', holds: (actual, bound) => actual <= bound },
}

function isNumeric(value: unknown): value is number | bigint {
  return typeof value === 'number' || typeof value === 'bigint'
}

/** Passes when a number or a bigint is greater, or less, than `bound`, as the matcher names. */
export function orderCheck(matcher: OrderMatcher, bound: number | bigint): ValueCheck {
  const { words, holds } = orders[matcher]
  const expected = `${words} ${formatValue(bound)}`
  return {
    matcher,
    expected,
    comparison: `a number or a bigint ${words} the bound`,
    mismatch: (actual) => (isNumeric(actual) && holds(actual, bound) ? undefined : `Expected a number ${expected}, received ${shown(actual)}.`),
    met: (actual) => `Expected a number not ${expected}, received ${shown(actual)}.`,
    refusal: (actual) => (isNumeric(actual) ? undefined : `${matcher} compares numbers, received ${shown(actual)}.`),
  }
}

/**
 * Passes when a number is within half a unit of the `digits`th decimal place of `expected`, as Playwright Test's:
 * `Math.abs(expected - actual) < 10 ** -digits / 2`. Infinity is close only to itself.
 */
export function closeToCheck(expected: number, digits: number): ValueCheck {
  const most = 10 ** -digits / 2
  const holds = (actual: number): boolean => (Math.abs(expected) === Infinity ? actual === expected : Math.abs(expected - actual) < most)
  return {
    matcher: 'toBeCloseTo',
    expected: `${formatValue(expected)}, to ${digits} decimal places`,
    comparison: `the difference is less than ${most}`,
    mismatch: (actual) => (typeof actual === 'number' && holds(actual) ? undefined : `Expected a number close to ${formatValue(expected)}, to ${digits} decimal places, received ${shown(actual)}.`),
    met: (actual) => `Expected a number not close to ${formatValue(expected)}, to ${digits} decimal places, received ${shown(actual)}.`,
    refusal: (actual) => (typeof actual === 'number' ? undefined : `toBeCloseTo compares numbers, received ${shown(actual)}.`),
  }
}

/** Passes when the value is an instance of `type`, as `instanceof` reads it. */
export function instanceCheck(type: abstract new (...args: never[]) => unknown): ValueCheck {
  const name = type.name === '' ? 'an anonymous class' : type.name
  return {
    matcher: 'toBeInstanceOf',
    expected: name,
    comparison: 'instanceof',
    mismatch: (actual) => (actual instanceof type ? undefined : `Expected an instance of ${name}, received ${shown(actual)}.`),
    met: (actual) => `Expected anything but an instance of ${name}, received ${shown(actual)}.`,
  }
}

function lengthOf(value: unknown): number | undefined {
  if (typeof value === 'string') return value.length
  if (typeof value !== 'object' && typeof value !== 'function') return undefined
  if (value === null) return undefined
  const length: unknown = Reflect.get(value, 'length')
  return typeof length === 'number' ? length : undefined
}

/** Passes when the value's `length` is `expected`: a string's, an array's, or any value's with a numeric `length`. */
export function lengthCheck(expected: number): ValueCheck {
  return {
    matcher: 'toHaveLength',
    expected: `length ${expected}`,
    comparison: 'the length property, by ===',
    mismatch: (actual) => (lengthOf(actual) === expected ? undefined : `Expected length ${expected}, received ${String(lengthOf(actual))} on ${shown(actual)}.`),
    met: (actual) => `Expected a length other than ${expected}, received ${shown(actual)}.`,
    refusal: (actual) => (lengthOf(actual) === undefined ? `toHaveLength reads a length, and ${shown(actual)} has no numeric length.` : undefined),
  }
}

/** A property path as `toHaveProperty` takes it: `'a.b[0].c'`, or a list of keys. */
export type PropertyPath = string | readonly (string | number)[]

function pathKeys(path: PropertyPath): string[] {
  if (typeof path !== 'string') return path.map(String)
  return path.split(/\.|\[(\d+)\]/).filter((part): part is string => part !== undefined && part !== '')
}

// The value at the path, or nothing when a key on the way is not there, own or inherited, as `in` reads it.
function valueAt(value: unknown, keys: readonly string[]): { found: true; value: unknown } | { found: false } {
  let current = value
  for (const key of keys) {
    if (current === null || current === undefined) return { found: false }
    const holder = Object(current)
    if (!(key in holder)) return { found: false }
    current = Reflect.get(holder, key)
  }
  return { found: true, value: current }
}

/**
 * Passes when the value has a property at `path`, own or inherited, and, given `value`, it equals `value` under
 * `equalComparison`.
 */
export function propertyCheck(path: PropertyPath, ...wanted: [] | [unknown]): ValueCheck {
  const keys = pathKeys(path)
  const written = typeof path === 'string' ? path : keys.join('.')
  const compared = wanted.length === 1
  const expected = compared ? `${written} equal to ${formatValue(wanted[0])}` : written
  const holds = (actual: unknown): boolean => {
    const at = valueAt(actual, keys)
    return at.found && (!compared || looseDifference(at.value, wanted[0]) === undefined)
  }
  return {
    matcher: 'toHaveProperty',
    expected,
    comparison: compared ? `the property's value, by ${equalComparison}` : 'the property is there, own or inherited',
    mismatch: (actual) => {
      if (holds(actual)) return undefined
      const at = valueAt(actual, keys)
      if (!at.found) return `Expected ${shown(actual)} to have the property ${written}.`
      return `Expected the property ${written} to equal ${shorten(formatValue(wanted[0]))}, received ${shown(at.value)}.`
    },
    met: (actual) => `Expected ${shown(actual)} not to have the property ${expected}.`,
    refusal: () => (keys.length === 0 ? 'toHaveProperty() takes a path such as "address.city" or ["address", "city"], and this one names no key.' : undefined),
  }
}

// Whether `actual` holds every key of `expected`, each with a value that matches it in turn, as Playwright Test's
// `toMatchObject` reads it: arrays item by item, the same length; anything else equal under `equalComparison`.
function subsetDifference(actual: unknown, expected: unknown, path: string): string | undefined {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return path
    if (actual.length !== expected.length) return `${path}.length`
    for (const [index, item] of expected.entries()) {
      const found = subsetDifference(actual[index], item, `${path}[${index}]`)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (typeof expected !== 'object' || expected === null || !isPlainObject(expected)) return looseDifference(actual, expected) === undefined ? undefined : path
  if (typeof actual !== 'object' || actual === null) return path
  for (const key of Object.keys(expected)) {
    const at = `${path}.${key}`
    if (!(key in actual)) return at
    const found = subsetDifference(Reflect.get(actual, key), Reflect.get(expected, key), at)
    if (found !== undefined) return found
  }
  return undefined
}

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Passes when the object holds every key of `expected`, each with a value that matches, as Playwright Test's `toMatchObject`. */
export function matchObjectCheck(expected: object): ValueCheck {
  const written = formatValue(expected)
  return {
    matcher: 'toMatchObject',
    expected: written,
    comparison: `every key of the expected object, each value matching in turn, arrays item by item, anything else by ${equalComparison}`,
    mismatch: (actual) => {
      const path = subsetDifference(actual, expected, '')
      if (path === undefined) return undefined
      return `Expected ${shown(actual)} to match ${shorten(written)}.${path === '' ? '' : ` They differ at ${path.replace(/^\./, '')}.`}`
    },
    met: (actual) => `Expected ${shown(actual)} not to match ${shorten(written)}.`,
    refusal: (actual) => (typeof actual === 'object' && actual !== null ? undefined : `toMatchObject reads an object, received ${shown(actual)}.`),
  }
}

/** What `toThrow` takes: nothing, part of the message, a pattern of it, an error with the same message, or a class. */
export type ThrownExpectation = undefined | string | RegExp | Error | (abstract new (...args: never[]) => unknown)

/** How a function that `toThrow` called ended: it threw, or it returned. */
export type Called = { readonly threw: true; readonly error: unknown } | { readonly threw: false }

function thrownMessage(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error) return String(error.message)
  return String(error)
}

function describeThrown(expected: ThrownExpectation): string {
  if (expected === undefined) return 'an error'
  if (typeof expected === 'string') return `an error whose message holds ${JSON.stringify(expected)}`
  if (expected instanceof RegExp) return `an error whose message matches ${String(expected)}`
  if (expected instanceof Error) return `an error with the message ${JSON.stringify(expected.message)}`
  return `an instance of ${expected.name === '' ? 'an anonymous class' : expected.name}`
}

function threwAsExpected(error: unknown, expected: ThrownExpectation): boolean {
  if (expected === undefined) return true
  if (typeof expected === 'string') return thrownMessage(error).includes(expected)
  if (expected instanceof RegExp) return expected.test(thrownMessage(error))
  if (expected instanceof Error) return thrownMessage(error) === expected.message
  return error instanceof expected
}

/**
 * Passes on a call that threw what `expected` names, as Playwright Test's `toThrow`: anything, an error whose message
 * holds a string or matches a pattern, one with the same message as an error, or an instance of a class. It judges how
 * the call ended, which `expect` learns by calling the function once.
 *
 * @example throwCheck('toThrow', /closed/, { threw: true, error: new Error('The door is closed') }).mismatch(undefined) // undefined
 */
export function throwCheck(matcher: 'toThrow' | 'toThrowError', expected: ThrownExpectation, called: Called): ValueCheck {
  const wanted = describeThrown(expected)
  return {
    matcher,
    expected: wanted,
    comparison: 'the function is called once, at once',
    mismatch: () => {
      if (!called.threw) return `Expected the function to throw ${wanted}, and it returned.`
      return threwAsExpected(called.error, expected) ? undefined : `Expected the function to throw ${wanted}, and it threw ${shown(called.error)}.`
    },
    met: () => `Expected the function not to throw ${wanted}, and it threw ${called.threw ? shown(called.error) : 'nothing'}.`,
  }
}
