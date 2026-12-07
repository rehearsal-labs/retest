import type { RuntimeContext } from './test-body.ts'
import type { FixtureBegun, TestRun } from './test-run.ts'
import { failure } from '../protocol/failures.ts'
import { listWords } from '../shared/list-words.ts'
import { requireScope } from './context.ts'
import { RetestError } from './failure.ts'
import { formatValue } from './format-value.ts'
import { misuse } from './misuse.ts'

/** A fixture as `test.extend()` was given it: a value or a function, the fixtures it takes, and the one it replaced. */
type Fixture = { readonly name: string; readonly value: unknown; readonly takes: readonly string[]; readonly replaced: Fixture | undefined }

/** The fixtures a `test` from `test.extend()` offers, by name. A later `extend()` replaces a fixture of the same name. */
export type FixtureSet = ReadonlyMap<string, Fixture>

// `hand` turns the pages and fixtures a function names into what it is handed, as Playwright's fixtures for its files.
type Setting = { readonly run: TestRun; readonly fixtures: FixtureSet; readonly context: RuntimeContext; readonly hand: (given: object) => unknown }

/**
 * The fixtures of `parent` with those `added` names. A function sets its fixture up: it takes the fixtures it names,
 * hands the value to `use`, and tears it down once `use` returns. Anything else is the fixture's value.
 *
 * @example extendFixtures(new Map(), { list: async ({ page }, use) => { await use(new TaskList(page)) } })
 */
export function extendFixtures(parent: FixtureSet, added: unknown): FixtureSet {
  if (typeof added !== 'object' || added === null || Array.isArray(added)) {
    const message = `test.extend() takes an object of fixtures, such as test.extend({ list: async ({ page }, use) => { await use(new TaskList(page)) } }). It received ${formatValue(added)}.`
    throw new RetestError(failure('usage', message))
  }
  const fixtures = new Map(parent)
  for (const name of Object.keys(added)) {
    const value: unknown = Reflect.get(added, name)
    if (Array.isArray(value) && typeof value[0] === 'function') {
      throw misuse(`The fixture ${name} is written as [function, options]. Retest has no fixture options, such as scope: 'worker', auto or option. Pass the function alone.`)
    }
    fixtures.set(name, { name, value, takes: typeof value === 'function' ? readNames(value) : [], replaced: parent.get(name) })
  }
  return fixtures
}

/**
 * Wraps a test's or a hook's function so it receives the fixtures it names beside its pages. Each fixture is set up the
 * first time a function of the test names it, and torn down after the test's afterEach hooks.
 */
export function withFixtures(fixtures: FixtureSet, fn: unknown, hand: Setting['hand'] = (given) => given): unknown {
  if (typeof fn !== 'function') return fn
  const names = readNames(fn)
  return async (context: RuntimeContext, ...rest: unknown[]): Promise<unknown> => {
    const given = await valuesOf({ run: requireScope('A fixture').run, fixtures, context, hand }, names, [])
    return Reflect.apply(fn, undefined, [hand(given), ...rest])
  }
}

/**
 * The names a function takes from its first parameter, written as `{ ... }`, in the order written; none when it has no
 * parameter. Retest reads them from the function's source, so it sets up only what a test names. Undefined when it
 * cannot be sure of them, as for `(context) =>`, `{ ...rest }`, a quoted key or a default it cannot read past.
 *
 * @example namesTaken(async ({ page, list: tasks = [] }, use) => {}) // ['page', 'list']
 */
export function namesTaken(fn: object): string[] | undefined {
  // Comments go and strings become 0, so a quoted key is no name. Then brackets go from the inside out, so only the
  // pattern's own commas and closing brace stay.
  const code = Function.prototype.toString.call(fn).replaceAll(/(["'])(?:\\[\s\S]|(?!\1)[\s\S])*\1|\/\*[\s\S]*?\*\/|\/\/.*/g, (found) => (found.startsWith('/') ? ' ' : '0'))
  const opening = /^(?:async\s*)?(?:function\b[^(]*|[\p{ID_Continue}$]+\s*)?\(\s*([{)])/u.exec(code)
  if (opening?.[1] === ')') return Reflect.get(fn, 'length') === 0 ? [] : undefined
  if (opening === null) return undefined
  let rest = code.slice(opening[0].length)
  let before: string
  do {
    before = rest
    rest = rest.replaceAll(/\([^()]*\)|\[[^[\]]*\]|\{[^{}]*\}/g, '')
  } while (rest !== before)
  const end = rest.indexOf('}')
  const pattern = rest.slice(0, end)
  // A `}` inside a default, as in /}/ or a template, ends the pattern early: what follows it then reads wrong.
  if (end < 0 || /[`/]/.test(pattern) || !/^\s*[,)=:]/.test(rest.slice(end + 1))) return undefined
  const names = pattern.split(',').filter((entry) => entry.trim() !== '').map((entry) => /^\s*([\p{ID_Start}$_][\p{ID_Continue}$]*)\s*(?:[:=]|$)/u.exec(entry)?.[1])
  return names.every((name): name is string => name !== undefined) ? names : undefined
}

function readNames(fn: object): string[] {
  const names = namesTaken(fn)
  if (names === undefined) throw misuse('Retest could not read the names this function takes. Write its first parameter as { page, list }, with plain names.')
  return names
}

// A copy of the context that also holds the fixtures `names` asks for, set up in the order named. A fixture that needs
// itself through others cannot be set up; `own`, naming itself, gets the fixture it replaced, or the page.
async function valuesOf(setting: Setting, names: readonly string[], chain: readonly Fixture[], own?: Fixture): Promise<object> {
  const given: object = Object.create(setting.context)
  for (const name of names) {
    const fixture = name === own?.name ? own.replaced : setting.fixtures.get(name)
    if (fixture === undefined && !(name in setting.context)) throw misuse(`There is no fixture or page named ${name}. The fixtures here are ${listWords([...setting.fixtures.keys()], 'and')}.`)
    if (fixture === undefined) continue
    if (chain.includes(fixture)) throw misuse(`The fixture ${name} needs itself: ${[...chain.map((each) => each.name), name].join(' uses ')}. Remove one of these uses.`)
    Object.defineProperty(given, name, { value: await valueOf(setting, fixture, [...chain, fixture]), enumerable: true })
  }
  return given
}

// The fixtures it takes are set up before its own step starts, so each step holds one fixture.
async function valueOf(setting: Setting, fixture: Fixture, chain: readonly Fixture[]): Promise<unknown> {
  const { value: setUp, name } = fixture
  if (typeof setUp !== 'function') return setUp
  const given = await valuesOf(setting, fixture.takes, chain, fixture)
  return setting.run.fixture(fixture, name, async (): Promise<FixtureBegun> => {
    const handed = Promise.withResolvers<unknown>()
    const release = Promise.withResolvers<void>()
    let used = false
    const use = (value: unknown): Promise<void> => {
      if (used) throw misuse(`The fixture ${name} called use() twice. Call it once.`)
      used = true
      handed.resolve(value)
      return release.promise
    }
    const ran: Promise<unknown> = Promise.resolve().then(() => Reflect.apply(setUp, undefined, [setting.hand(given), use]))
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
