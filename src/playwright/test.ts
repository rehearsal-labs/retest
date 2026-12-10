import type { FixtureSet } from '../api/fixtures.ts'
import type { Page } from './page.ts'
import { withPlaywrightRules } from '../api/app-page.ts'
import { declareDescribe, declareHook, declareTest } from '../api/declare.ts'
import { extendFixtures, withFixtures as withExtended } from '../api/fixtures.ts'
import { test as retestTest } from '../api/test.ts'
import { guard, notYet, unguarded } from './not-yet.ts'

/** What a Playwright test function is handed: Retest's page for the run's app, under Playwright's names, and its `request`. */
export type PlaywrightFixtures = { readonly page: Page; readonly request: Page['request'] }

type TestBody<Fixtures> = (fixtures: PlaywrightFixtures & Fixtures) => unknown
type TestDetails = { readonly tag?: string | readonly string[] }

/**
 * Playwright's `test`, as far as Retest runs it: tests, `describe` blocks, hooks, `extend` and steps. Every other member
 * fails where it is read, naming itself.
 */
export interface PlaywrightTest<Fixtures extends object = object> {
  (title: string, body: TestBody<Fixtures>): void
  (title: string, details: TestDetails, body: TestBody<Fixtures>): void
  describe(title: string, body: () => void): void
  describe(title: string, details: TestDetails, body: () => void): void
  beforeEach(body: TestBody<Fixtures>): void
  afterEach(body: TestBody<Fixtures>): void
  beforeAll(body: () => unknown): void
  afterAll(body: () => unknown): void
  extend<Added extends object>(fixtures: { readonly [Name in keyof Added]: Added[Name] | ((fixtures: PlaywrightFixtures & Fixtures & Added, use: (value: Added[Name]) => Promise<void>) => Promise<void>) }): PlaywrightTest<Omit<Fixtures, keyof Added> & Added>
  step<T>(title: string, body: () => T | Promise<T>): Promise<T>
}

/**
 * Playwright hands a test its fixtures; Retest hands it a context with `page`, whose locators find by Playwright's
 * rules where Retest can follow them, and `request`, the page's own. Any other fixture a test takes, such as `context`
 * or `browser`, fails by name when the test reads it.
 *
 * @example fixturesOf(context).browser // throws: The browser fixture is not supported yet …
 */
export function fixturesOf(context: unknown): unknown {
  if (typeof context !== 'object' || context === null) return context
  let page: object | undefined
  // Retest's context is frozen, and a proxy must hand back a frozen property's own value, so the fixtures stand
  // on an empty object and read the context behind it.
  return new Proxy(
    {},
    {
      get(_fixtures, property) {
        if (typeof property === 'symbol') return Reflect.get(context, property, context)
        if (property === 'request' && 'page' in context) return Reflect.get(Object(unguarded(Reflect.get(context, 'page', context))), 'request')
        if (!(property in context)) throw notYet(`The ${property} fixture`)
        const value: unknown = Reflect.get(context, property, context)
        if (property !== 'page' || typeof value !== 'object' || value === null) return value
        const raw = unguarded(value)
        if (typeof raw !== 'object' || raw === null) return value
        page ??= guard(withPlaywrightRules(raw), 'page')
        return page
      },
      has: (_fixtures, property) => property in context,
    },
  )
}

// A function is passed on as written when it is one; anything else goes to Retest's own checks, which say what a
// test or a hook needs.
function withFixtures(body: unknown): unknown {
  if (typeof body !== 'function') return body
  return (context: unknown, ...rest: unknown[]): unknown => Reflect.apply(body, undefined, [fixturesOf(context), ...rest])
}

// Playwright's details object supports `tag` (`string | string[]`) as Retest `tags`; any other key fails by name.
function readDetails(call: 'test' | 'test.describe', details: unknown): Record<string, unknown> {
  if (typeof details !== 'object' || details === null || Array.isArray(details)) {
    throw notYet(`${call}(title, details, body)`)
  }
  const given = Object.entries(details).filter(([, value]) => value !== undefined)
  const unsupported = given.find(([key]) => key !== 'tag')
  if (unsupported !== undefined) throw notYet(`${call}(title, { ${unsupported[0]} }, body)`)
  const tag = given[0]?.[1]
  if (tag === undefined) return {}
  return { tags: typeof tag === 'string' ? [tag] : tag }
}

function describe(title: unknown, ...rest: unknown[]): void {
  if (rest.length > 2) throw notYet('test.describe(title, details, body)')
  if (rest.length === 2) {
    const [details, body] = rest
    declareDescribe(title, [readDetails('test.describe', details), body], test)
    return
  }
  declareDescribe(title, rest, test)
}

function step<T>(title: string, body: () => T | Promise<T>, ...rest: unknown[]): Promise<T> {
  if (rest.length > 0) throw notYet('test.step(title, body, options)')
  return retestTest.step(title, body)
}

// Members of a function that Playwright has and Retest does not, such as test.skip or test.describe.serial, fail
// by name where they are read.
function guardFunction<T extends object>(target: T, label: string): T {
  return new Proxy(target, {
    get(object, property) {
      if (typeof property === 'symbol' || property in object) return Reflect.get(object, property, object)
      throw notYet(`${label}.${property}`)
    },
  })
}

// A `test` from `extend()` hands its tests and hooks its fixtures too, each page finding by Playwright's rules.
function makeTest<Fixtures extends object>(fixtures: FixtureSet | undefined): PlaywrightTest<Fixtures> {
  const handed = (body: unknown): unknown => (fixtures === undefined ? withFixtures(body) : withExtended(fixtures, body, fixturesOf))
  const declare = (title: unknown, ...rest: unknown[]): void => {
    if (rest.length > 2) throw notYet('test(title, details, body)')
    if (rest.length === 2) {
      const [details, body] = rest
      declareTest(title, [readDetails('test', details), handed(body)])
      return
    }
    declareTest(title, rest.map(handed))
  }
  const each = (kind: 'beforeEach' | 'afterEach') => (body: unknown, ...extra: unknown[]): void => {
    if (extra.length > 0) throw notYet(`test.${kind}(title, body)`)
    declareHook(kind, handed(body), extra)
  }
  const once = (kind: 'beforeAll' | 'afterAll') => (body: unknown, ...extra: unknown[]): void => declareHook(kind, body, extra)
  const extend = <Added extends object>(added: unknown): PlaywrightTest<Omit<Fixtures, keyof Added> & Added> => makeTest(extendFixtures(fixtures ?? new Map(), added))
  return guardFunction(Object.assign(declare, { describe: guardFunction(describe, 'test.describe'), beforeEach: each('beforeEach'), afterEach: each('afterEach'), beforeAll: once('beforeAll'), afterAll: once('afterAll'), extend, step }), 'test')
}

/**
 * `test` as a Playwright test file imports it from `@playwright/test`.
 *
 * @example test('saves a task', async ({ page }) => { await page.goto('/') })
 */
export const test: PlaywrightTest = makeTest(undefined)
