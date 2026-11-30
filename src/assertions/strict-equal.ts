// `toStrictEqual`, as Playwright Test's, which is Jest's (C-050): two values are equal when they are the same primitive
// by `Object.is`, or objects of the same kind and the same constructor whose own enumerable keys, those set to
// undefined included, hold equal values. Arrays must have the same holes. `Date` compares by its time, `RegExp` by its
// source and flags, an `Error` by its message, a `Map` by key then value and a `Set` by member, each in any order, a
// typed array and an `ArrayBuffer` by their bytes. A value the pair is already being compared with further up is taken
// as equal, so a cycle ends.

/** How `toStrictEqual` compares, printed with every result so a reader never has to guess. */
export const strictComparison =
  'strict deep equality, as Playwright Test compares: the same constructor, own keys set to undefined included, the same holes in arrays, Date by its time, RegExp by source and flags, Map and Set in any order'

// The pairs being compared further up.
type Comparing = Map<object, Set<object>>

/**
 * Where two values first differ under `strictComparison`, such as `.items[2].title`; `''` when they differ as a whole,
 * and undefined when they are equal.
 *
 * @example strictDifference({ a: undefined }, {}) // '.a'
 */
export function strictDifference(actual: unknown, expected: unknown): string | undefined {
  return differ(actual, expected, '', new Map())
}

function differ(actual: unknown, expected: unknown, path: string, comparing: Comparing): string | undefined {
  if (Object.is(actual, expected)) return undefined
  if (typeof actual !== 'object' || typeof expected !== 'object' || actual === null || expected === null) return path
  const kind = Object.prototype.toString.call(actual)
  if (kind !== Object.prototype.toString.call(expected)) return path
  const pairs = comparing.get(actual) ?? new Set<object>()
  if (pairs.has(expected)) return undefined
  comparing.set(actual, pairs.add(expected))
  const found = differObjects(actual, expected, kind, path, comparing)
  pairs.delete(expected)
  return found
}

function differObjects(actual: object, expected: object, kind: string, path: string, comparing: Comparing): string | undefined {
  if (Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) return path
  if (actual instanceof Error && expected instanceof Error) return actual.message === expected.message ? undefined : `${path}.message`
  if (kind === '[object Date]' && actual instanceof Date && expected instanceof Date) return Object.is(actual.getTime(), expected.getTime()) ? undefined : path
  if (actual instanceof RegExp && expected instanceof RegExp) return actual.source === expected.source && actual.flags === expected.flags ? undefined : path
  if (kind === '[object Boolean]' || kind === '[object Number]' || kind === '[object String]') return Object.is(actual.valueOf(), expected.valueOf()) ? undefined : path
  if (actual instanceof Map && expected instanceof Map) return differMaps(actual, expected, path, comparing)
  if (actual instanceof Set && expected instanceof Set) return differSets(actual, expected, path, comparing)
  if (ArrayBuffer.isView(actual) && ArrayBuffer.isView(expected)) return sameBytes(actual, expected) ? undefined : path
  if (actual instanceof ArrayBuffer && expected instanceof ArrayBuffer) return sameBytes(new Uint8Array(actual), new Uint8Array(expected)) ? undefined : path
  if (Array.isArray(actual) && Array.isArray(expected) && actual.length !== expected.length) return `${path}.length`
  return differKeys(actual, expected, path, comparing)
}

// Every own enumerable key, a symbol included, and those set to undefined, which a strict comparison counts.
function differKeys(actual: object, expected: object, path: string, comparing: Comparing): string | undefined {
  const own = (value: object): PropertyKey[] => Reflect.ownKeys(value).filter((key) => Object.prototype.propertyIsEnumerable.call(value, key))
  const actualKeys = own(actual)
  const expectedKeys = own(expected)
  const extra = expectedKeys.find((key) => !actualKeys.includes(key))
  if (extra !== undefined) return keyPath(path, extra)
  for (const key of actualKeys) {
    if (!expectedKeys.includes(key)) return keyPath(path, key)
    const found = differ(Reflect.get(actual, key), Reflect.get(expected, key), keyPath(path, key), comparing)
    if (found !== undefined) return found
  }
  return undefined
}

function differMaps(actual: Map<unknown, unknown>, expected: Map<unknown, unknown>, path: string, comparing: Comparing): string | undefined {
  if (actual.size !== expected.size) return `${path}.size`
  for (const [key, value] of actual) {
    const at = `${path}.get(${String(key)})`
    const partner = expected.has(key) ? key : [...expected.keys()].find((candidate) => differ(key, candidate, '', comparing) === undefined)
    if (partner === undefined && !expected.has(key)) return at
    const found = differ(value, expected.get(partner), at, comparing)
    if (found !== undefined) return found
  }
  return undefined
}

// A member either side holds as it is matches itself; each other member needs its own equal partner.
function differSets(actual: Set<unknown>, expected: Set<unknown>, path: string, comparing: Comparing): string | undefined {
  if (actual.size !== expected.size) return `${path}.size`
  const unmatched = [...expected].filter((member) => !actual.has(member))
  for (const member of actual) {
    if (expected.has(member)) continue
    const index = unmatched.findIndex((candidate) => differ(member, candidate, '', comparing) === undefined)
    if (index === -1) return path
    unmatched.splice(index, 1)
  }
  return undefined
}

function sameBytes(actual: ArrayBufferView, expected: ArrayBufferView): boolean {
  if (actual.byteLength !== expected.byteLength) return false
  const left = new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength)
  const right = new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength)
  return left.every((byte, index) => byte === right[index])
}

function keyPath(path: string, key: PropertyKey): string {
  if (typeof key === 'symbol') return `${path}[${String(key)}]`
  const name = String(key)
  if (/^\d+$/.test(name)) return `${path}[${name}]`
  return /^[A-Za-z_$][\w$]*$/.test(name) ? `${path}.${name}` : `${path}[${JSON.stringify(name)}]`
}
