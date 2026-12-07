import type { AppName, DefaultJudgeName, IsRegistered, JudgeName, RetestTypeError, StateName, Unregistered } from '../config/register.ts'
import type { ContextFor } from './apps.ts'
import type { EvaluateCheck } from './evaluate.ts'
import type { Mark } from './declare.ts'
import type { FixtureSet } from './fixtures.ts'
import type { DescribeOptions, SetupOptions, TestOptions } from './test-options.ts'
import { failure } from '../protocol/failures.ts'
import { requireScope } from './context.ts'
import { declareDescribe, declareHook, declareRows, declareSetup, declareTest } from './declare.ts'
import { evaluate } from './evaluate.ts'
import { extendFixtures, withFixtures } from './fixtures.ts'
import { leftOutOptionIn, refuseLeftOut } from './left-out.ts'

type Body<Context> = (context: Context) => void | Promise<void>
type RowBody<Context, Row> = (context: Context, row: Row) => void | Promise<void>
type DescribeBody<Names extends AppName, Fixtures extends object> = (test: Test<Names, Fixtures>) => void
type NoFixtures = Record<never, never>

/** What a test's or a hook's function receives: its apps' pages, and the fixtures of the `test` that declared it. */
type ContextWith<Names extends AppName, Fixtures extends object> = [keyof Fixtures] extends [never] ? ContextFor<Names> : ContextFor<Names> & Fixtures

/** The fixtures of a `test` once `Added` are added: a fixture of the same name is replaced. */
type Extended<Fixtures extends object, Added extends object> = Omit<Fixtures, keyof Added> & Added

/**
 * The fixtures `test.extend()` adds, by name. Each is a value other than a function, or a function that sets the value
 * up from the pages and fixtures it names, hands it to the test with `use`, and tears it down once `use` returns.
 */
type FixtureDefinitions<Added extends object, Available> = {
  readonly [Name in keyof Added]: (Added[Name] extends (...args: never[]) => unknown ? never : Added[Name]) | ((fixtures: Available, use: (value: Added[Name]) => Promise<void>) => Promise<void>)
}

// Written out so a setup declared before registering prints the message itself, not the alias `Unregistered`.
type SetupState = IsRegistered extends true ? StateName : Unregistered extends RetestTypeError<infer Message> ? RetestTypeError<Message> : never

// Each declaration is one signature, `(name, options, fn)` or `(name, fn)`: the function takes the options' place
// when there are none. A signature per form would turn one mistake into a list of them, and a rest tuple would
// report an unknown tag against the whole argument list instead of at the tag.

/** A `test.for` table waiting for the name and function its rows share. `$key` in the name takes the row's `key`. */
export type TestFor<Row, Inherited extends AppName = never, Fixtures extends object = NoFixtures> = <const Names extends AppName = never>(
  name: string,
  options: TestOptions<Names, Inherited> | RowBody<ContextWith<Names | Inherited, Fixtures>, Row>,
  fn?: RowBody<ContextWith<Names | Inherited, Fixtures>, Row>,
) => void

/** Declares one test, `(name, fn)` or `(name, options, fn)`, as `test` does: the shape of `test.skip` and `test.only`. */
export interface DeclareTest<Inherited extends AppName = never, Fixtures extends object = NoFixtures> {
  <const Names extends AppName = never>(
    name: string,
    options: TestOptions<Names, Inherited> | Body<ContextWith<Names | Inherited, Fixtures>>,
    fn?: Body<ContextWith<Names | Inherited, Fixtures>>,
  ): void
}

/** Declares a block of tests, `(name, fn)` or `(name, options, fn)`: the shape of `test.describe`, its `.skip` and its `.only`. */
export interface DeclareDescribe<Inherited extends AppName = never, Fixtures extends object = NoFixtures> {
  <const Names extends AppName = never>(
    name: string,
    options: DescribeOptions<Names, Inherited> | DescribeBody<Names | Inherited, Fixtures>,
    fn?: DescribeBody<Names | Inherited, Fixtures>,
  ): void
}

/** `test.describe`, with `.skip` and `.only` for the whole block. */
export interface Describe<Inherited extends AppName = never, Fixtures extends object = NoFixtures> extends DeclareDescribe<Inherited, Fixtures> {
  /**
   * Declares a block whose tests do not run. Each is reported as skipped, never as passed, and needs no setup.
   *
   * @example test.describe.skip('archive', (test) => { test('archives a task', async ({ page }) => {}) })
   */
  readonly skip: DeclareDescribe<Inherited, Fixtures>
  /**
   * Declares a block whose tests run while the run leaves out every test not marked only. A run prints a warning
   * when it does, and refuses it when CI is set unless `--allow-only` is given.
   *
   * @example test.describe.only('checkout', (test) => { test('pays', async ({ page }) => {}) })
   */
  readonly only: DeclareDescribe<Inherited, Fixtures>
}

/**
 * Declares tests. `Inherited` names the apps a `test.describe` block passes down, so the `test` its function
 * receives offers them to every test and hook inside it. `Fixtures` are what `test.extend()` added.
 */
export interface Test<Inherited extends AppName = never, Fixtures extends object = NoFixtures> {
  /**
   * Declares a test at the top level of a `.retest.ts` file or inside `test.describe`: `test(name, fn)` or
   * `test(name, options, fn)`. Its function receives `page` without `apps`, and one page per app with them.
   * Titles are unique in a file.
   *
   * @example
   * test('saves a task', { tags: ['smoke'] }, async ({ page }) => {
   *   await page.goto('/')
   *   await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
   * })
   */
  <const Names extends AppName = never>(
    name: string,
    options: TestOptions<Names, Inherited> | Body<ContextWith<Names | Inherited, Fixtures>>,
    fn?: Body<ContextWith<Names | Inherited, Fixtures>>,
  ): void
  /**
   * Declares a test that does not run. It is reported as skipped, never as passed, and needs no setup.
   *
   * @example test.skip('archives a task', async ({ page }) => {})
   */
  readonly skip: DeclareTest<Inherited, Fixtures>
  /**
   * Declares a test that runs while the run leaves out every test not marked only, in every file. A run prints a
   * warning when it does, and refuses it when CI is set unless `--allow-only` is given.
   *
   * @example test.only('saves a task', async ({ page }) => {})
   */
  readonly only: DeclareTest<Inherited, Fixtures>
  /**
   * Groups tests. Its name joins theirs, and its `apps`, `tags`, `state` and `locks` pass down to every test
   * inside. The function runs once, while the file loads, and receives `test` with the block's apps.
   * `test.describe.skip` and `test.describe.only` mark every test inside.
   *
   * @example
   * test.describe('sharing', { apps: ['owner', 'member'] }, (test) => {
   *   test('shows the shared task', async ({ owner, member }) => {})
   * })
   */
  readonly describe: Describe<Inherited, Fixtures>
  /**
   * Runs before each test in this file or block, outermost hooks first, in the order they are declared.
   *
   * @example test.beforeEach(async ({ page }) => { await page.goto('/tasks') })
   */
  beforeEach(fn: Body<ContextWith<Inherited, Fixtures>>): void
  /**
   * Runs after each test in this file or block, innermost hooks first, even when the test failed. Its own
   * failures are kept beside the test's.
   *
   * @example test.afterEach(async ({ page }) => { await page.goto('/sign-out') })
   */
  afterEach(fn: Body<ContextWith<Inherited, Fixtures>>): void
  /**
   * Runs once in the file's process, before the first test of this file or block. Outer blocks run theirs first. Its
   * function takes nothing. When it fails, the block's tests fail and their functions do not run.
   *
   * @example test.beforeAll(async () => { await fetch('http://127.0.0.1:3000/api/reset', { method: 'POST' }) })
   */
  beforeAll(fn: () => void | Promise<void>): void
  /**
   * Runs once after the last test of this file or block, inner blocks first, even when tests failed. Its function takes
   * nothing. It runs as the next test outside the block starts, or as the file's process closes. A failure fails the
   * file, and the next test is judged on its own.
   *
   * @example test.afterAll(async () => { await fetch('http://127.0.0.1:3000/api/reset', { method: 'POST' }) })
   */
  afterAll(fn: () => void | Promise<void>): void
  /**
   * One test per row. The name fills each `$key` from the row, and the function receives the row after the
   * context. Two rows that give one name fail collection.
   *
   * @example
   * test.for([{ title: 'Release checklist' }, { title: 'Groceries' }])('archives "$title"', async ({ page }, { title }) => {})
   */
  for<Row extends object>(rows: readonly Row[]): TestFor<Row, Inherited, Fixtures>
  /**
   * Declares a setup at the top level of a file: it signs in with one app and, when it passes, saves the
   * browser's state under its name. A test with `state` set to that name starts from a copy of it.
   *
   * @example
   * test.setup('signed-in', async ({ page }) => {
   *   await page.goto('/login')
   *   await page.getByLabel('Password').fill(secret('password'))
   * })
   */
  setup<const Name extends AppName = never>(
    state: SetupState,
    options: SetupOptions<Name> | Body<ContextWith<Name, Fixtures>>,
    fn?: Body<ContextWith<Name, Fixtures>>,
  ): void
  /**
   * Runs part of a test as a named step, reported as its own event, and returns what the callback returns.
   *
   * @example const count = await test.step('Add two tasks', async () => 2)
   */
  step<T>(name: string, body: () => T | Promise<T>): Promise<T>
  /**
   * An AI check: a judge from the config decides whether evidence meets a requirement written before it looks. Retest's
   * own process captures the evidence and records the verdict. A required check that does not pass fails the test,
   * even when the test catches the error; an advisory one only records a warning. Use it where a requirement needs
   * reading, not for facts an ordinary assertion can check.
   *
   * @example
   * await test.evaluate({
   *   requirement: 'The message says the task was saved and shows its title.',
   *   evidence: { app: 'web', capture: 'screenshot' },
   * })
   */
  evaluate<const Judge extends JudgeName = DefaultJudgeName & JudgeName>(check: EvaluateCheck<Judge>): Promise<void>
  /**
   * A `test` whose tests and hooks also get these fixtures. A fixture is set up the first time a function of a test names
   * it. It is torn down after the test's afterEach hooks, the last set up first. Retest reads the names from the
   * function's first parameter, written as `{ ... }`. A fixture that names itself gets the page or fixture it replaces.
   *
   * @example
   * const test = base.extend<{ list: TaskList }>({
   *   list: async ({ page }, use) => {
   *     await use(new TaskList(page))
   *   },
   * })
   */
  extend<Added extends object>(fixtures: FixtureDefinitions<Added, ContextWith<Inherited, Extended<Fixtures, Added>>>): Test<Inherited, Extended<Fixtures, Added>>
}

// Every argument is checked when the file loads, because JavaScript callers have no types. A `test` from `test.extend()`
// hands each function of its tests and hooks the fixtures it names; the first `test` has no fixtures.
function makeTest<Inherited extends AppName, Fixtures extends object>(fixtures: FixtureSet | undefined): Test<Inherited, Fixtures> {
  const given = (rest: readonly unknown[]): unknown[] => rest.map((each) => (fixtures === undefined ? each : withFixtures(fixtures, each)))
  const describeAs = (mark?: Mark) => (name: unknown, ...rest: unknown[]): void => declareDescribe(name, rest, self, mark)
  const describe = Object.assign(describeAs(), { skip: describeAs('skip'), only: describeAs('only') })
  const self: Test<Inherited, Fixtures> = Object.assign((name: unknown, ...rest: unknown[]): void => declareTest(name, given(rest)), {
    skip: (name: unknown, ...rest: unknown[]): void => declareTest(name, given(rest), 'skip'),
    only: (name: unknown, ...rest: unknown[]): void => declareTest(name, given(rest), 'only'),
    describe,
    beforeEach: (fn: unknown, ...extra: unknown[]): void => declareHook('beforeEach', given([fn])[0], extra),
    afterEach: (fn: unknown, ...extra: unknown[]): void => declareHook('afterEach', given([fn])[0], extra),
    beforeAll: (fn: unknown, ...extra: unknown[]): void => declareHook('beforeAll', fn, extra),
    afterAll: (fn: unknown, ...extra: unknown[]): void => declareHook('afterAll', fn, extra),
    for: (rows: unknown) => (name: unknown, ...rest: unknown[]): void => declareRows(rows, name, given(rest)),
    setup: (state: unknown, ...rest: unknown[]): void => declareSetup(state, given(rest)),
    step,
    evaluate,
    extend: <Added extends object>(added: FixtureDefinitions<Added, ContextWith<Inherited, Extended<Fixtures, Added>>>) => makeTest<Inherited, Extended<Fixtures, Added>>(extendFixtures(fixtures ?? new Map(), added)),
  })
  // Playwright Test's members Retest leaves out fail by name where they are used, and stay out of the types (left-out.ts).
  refuseLeftOut(self, 'test')
  refuseLeftOut(describe, 'test.describe')
  return self
}

function step<T>(name: string, body: () => T | Promise<T>, ...rest: unknown[]): Promise<T> {
  const { run, stepId } = requireScope('test.step()')
  const location = run.location()
  // C-136: Playwright Test's step options stay out of 0.6.0, refused by name; any other third argument is nobody's.
  const leftOut = leftOutOptionIn('test.step', rest[0])
  if (leftOut !== undefined) throw leftOut
  if (typeof name !== 'string' || typeof body !== 'function' || rest.length > 0) {
    throw run.fail(failure('usage', 'test.step() takes a name and a function: test.step(name, fn).', location))
  }
  return run.step(name, body, location, stepId)
}

export const test: Test = makeTest<never, NoFixtures>(undefined)

refuseLeftOut(step, 'test.step')
