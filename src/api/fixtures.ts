import type { RuntimeContext } from './test-body.ts'
import type { FixtureBegun, TestRun } from './test-run.ts'
import { failure } from '../protocol/failures.ts'
import { requireScope } from './context.ts'
import { RetestError } from './failure.ts'
import { formatValue } from './format-value.ts'
import { misuse } from './misuse.ts'

/** A fixture as `test.extend()` was given it: a value, or a function that sets the value up, and the fixtures it takes. */
type Fixture = { readonly name: string; readonly value: unknown; readonly takes: readonly string[] }

/** The fixtures a `test` from `test.extend()` offers, by name. A later `extend()` replaces a fixture of the same name. */
export type FixtureSet = ReadonlyMap<string, Fixture>

type Setting = { readonly run: TestRun; readonly fixtures: FixtureSet; readonly context: RuntimeContext }

/**
 * The fixtures of `parent` with those `added` names. A function sets its fixture up: it takes the fixtures it names,
 * hands the value to `use`, and tears it down once `use` returns. Anything else is the fixture's value.
 *
 * @example extendFixtures(new Map(), { list: async ({ page }, use) => { await use(new TaskList(page)) } })
 */
export function extendFixtures(parent: FixtureSet, added: unknown): FixtureSet {
  if (typeof added !== 'object' || added === null || Array.isArray(added)) {
    const message = `test.extend() takes an object of fixtures, such as test.extend({ list: async ({ page }, use) => { await use(new TaskList(page)) } }), received ${formatValue(added)}.`
    throw new RetestError(failure('usage', message))
  }
  const fixtures = new Map(parent)
  for (const name of Object.keys(added)) {
    const value: unknown = Reflect.get(added, name)
    fixtures.set(name, { name, value, takes: typeof value === 'function' ? namesTaken(value) : [] })
  }
  return fixtures
}

/**
 * Wraps a test's or a hook's function so it receives the fixtures it names beside its pages. Each fixture is set up the
 * first time a function of the test names it, and torn down after the test's afterEach hooks.
 */
export function withFixtures(fixtures: FixtureSet, fn: unknown): unknown {
  if (typeof fn !== 'function') return fn
  const names = namesTaken(fn)
  return async (context: RuntimeContext, ...rest: unknown[]): Promise<unknown> => {
    const given = await valuesOf({ run: requireScope('A fixture').run, fixtures, context }, names, [])
    return Reflect.apply(fn, undefined, [given, ...rest])
  }
}

/**
 * The names a function takes from its first parameter, when that parameter is written as `{ ... }`, in the order
 * written; none otherwise. Retest reads them from the function's source, so it sets up only what a test names.
 *
 * @example namesTaken(async ({ page, list: tasks = [] }, use) => {}) // ['page', 'list']
 */
export function namesTaken(fn: object): string[] {
  const source = Function.prototype.toString.call(fn)
  const opening = /^(?:async\s*)?(?:function\b[^(]*|[\w$]+\s*)?\(\s*\{/.exec(source)
  if (opening === null) return []
  // Strings and comments go first, then brackets from the inside out, so only the pattern's own commas and brace stay.
  let rest = source.slice(opening[0].length).replaceAll(/(["'`])(?:\\[\s\S]|(?!\1)[\s\S])*\1|\/\*[\s\S]*?\*\/|\/\/.*/g, '')
  let before: string
  do {
    before = rest
    rest = rest.replaceAll(/\([^()]*\)|\[[^[\]]*\]|\{[^{}]*\}/g, '')
  } while (rest !== before)
  return rest.slice(0, rest.indexOf('}')).split(',').flatMap((entry) => /^\s*([\w$]+)/.exec(entry)?.[1] ?? [])
}

// A copy of the context that also holds the fixtures `names` asks for, set up in the order named. A fixture that needs
// itself, directly or through others, cannot be set up.
async function valuesOf(setting: Setting, names: readonly string[], chain: readonly string[]): Promise<object> {
  const given: object = Object.create(setting.context)
  for (const name of names) {
    const fixture = setting.fixtures.get(name)
    if (fixture === undefined) continue
    if (chain.includes(name)) throw misuse(`The fixture ${name} needs itself: ${[...chain, name].join(' uses ')}. Remove one of these uses.`)
    Object.defineProperty(given, name, { value: await valueOf(setting, fixture, [...chain, name]), enumerable: true })
  }
  return given
}

function valueOf(setting: Setting, fixture: Fixture, chain: readonly string[]): Promise<unknown> {
  const { value: setUp, name } = fixture
  if (typeof setUp !== 'function') return Promise.resolve(setUp)
  return setting.run.fixture(fixture, name, async (): Promise<FixtureBegun> => {
    const given = await valuesOf(setting, fixture.takes, chain)
    const handed = Promise.withResolvers<unknown>()
    const release = Promise.withResolvers<void>()
    let used = false
    const use = (value: unknown): Promise<void> => {
      used = true
      handed.resolve(value)
      return release.promise
    }
    const ran: Promise<unknown> = Promise.resolve().then(() => Reflect.apply(setUp, undefined, [given, use]))
    ran.then(
      () => used || handed.reject(misuse(`The fixture ${name} returned without calling use(). Call await use(value) once the value is set up.`)),
      (error: unknown) => handed.reject(error),
    )
    return {
      value: handed.promise,
      tearDown: async () => {
        release.resolve()
        await ran
      },
    }
  })
}
