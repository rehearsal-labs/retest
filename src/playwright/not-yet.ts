import { AppKeyboard, AppLocator } from '../api/app-page.ts'
import { currentScope } from '../api/context.ts'
import { RetestError } from '../api/failure.ts'
import { isLeftOut } from '../api/left-out.ts'
import { collectionRoot } from '../api/registry.ts'
import { callerLocation } from '../api/source-location.ts'
import { failure } from '../protocol/failures.ts'
import { isPlainObject } from '../protocol/schema.ts'

const rowNameHint =
  "Chrome's accessibility tree gives a table row no name from its cells, where Playwright names it from them. Take the row by position with nth(), or find a cell by name."

// What to use where Playwright has a member Retest leaves out on purpose, or has under another name.
const hints: Readonly<Record<string, string>> = {
  'page.waitForTimeout': 'Wait for what the page shows instead, with an assertion such as toBeVisible().',
  'page.waitForURL': 'Check the address with expect(page).toHaveURL(), which looks again until it passes.',
  'page.url': 'Playwright reads it at once, and Retest has to ask the page. Check it with expect(page).toHaveURL().',
  'locator.type': 'Use fill(), or pressSequentially() to type key by key.',
  'page.getByRole(row, { name })': rowNameHint,
  'locator.setInputFiles': "Retest reads a path against the test file's folder, and Playwright against the folder it runs in, so a Playwright test file gives no file input files yet.",
  'locator.getByRole(row, { name })': rowNameHint,
  'page.on': 'A listener could answer a dialog or a file picker with no failure. Wait for one event with page.waitForEvent().',
  'page.once': 'A listener could answer a dialog or a file picker with no failure. Wait for one event with page.waitForEvent().',
  'page.off': 'A listener could answer a dialog or a file picker with no failure. Wait for one event with page.waitForEvent().',
}

// Members Retest has under a name Playwright gives to something else, or with other rules, as setInputFiles reads its
// paths, refused rather than mistaken for it; Retest's own waits for a file picker or a download, which Playwright has
// as events; the page's listeners, which Retest refuses by name; and the page's context, which Retest's own API has only
// for its routes.
const refused: ReadonlySet<string> = new Set(['page.url', 'locator.setInputFiles', 'page.fileChooser', 'page.download', 'page.on', 'page.once', 'page.off', 'page.context'])

/** Where a member takes Playwright's options, which of them Retest takes, and how messages write the call. */
type OptionsAt = { readonly index: number; readonly keys: readonly string[]; readonly call: string }

// A goto, a reload and every action take Retest's own `{ timeout }`; finders take the options Retest's finders take.
const timeout = ['timeout']
const locatorKeys = ['has', 'hasNot', 'hasText', 'hasNotText']
const filterKeys = [...locatorKeys, 'visible']
const finders: Readonly<Record<string, OptionsAt>> = {
  getByRole: {
    index: 1,
    keys: ['name', 'description', 'exact', 'checked', 'disabled', 'expanded', 'includeHidden', 'level', 'pressed', 'selected'],
    call: 'getByRole(role, options)',
  },
  getByText: { index: 1, keys: ['exact'], call: 'getByText(text, options)' },
  getByLabel: { index: 1, keys: ['exact'], call: 'getByLabel(text, options)' },
  getByPlaceholder: { index: 1, keys: ['exact'], call: 'getByPlaceholder(text, options)' },
  getByAltText: { index: 1, keys: ['exact'], call: 'getByAltText(text, options)' },
  getByTitle: { index: 1, keys: ['exact'], call: 'getByTitle(text, options)' },
  getByTestId: { index: 1, keys: [], call: 'getByTestId(testId, options)' },
  locator: { index: 1, keys: locatorKeys, call: 'locator(selector, options)' },
}
const optionsOf: Readonly<Record<string, Readonly<Record<string, OptionsAt>>>> = {
  page: {
    ...finders,
    goto: { index: 1, keys: timeout, call: 'goto(url, options)' },
    reload: { index: 0, keys: timeout, call: 'reload(options)' },
    goBack: { index: 0, keys: timeout, call: 'goBack(options)' },
    goForward: { index: 0, keys: timeout, call: 'goForward(options)' },
    title: { index: 0, keys: [], call: 'title(options)' },
  },
  locator: {
    ...finders,
    // Lane D3: Playwright's pointer options, a key's delay and typing key by key (C-017, C-022, C-023).
    click: { index: 0, keys: [...timeout, 'button', 'modifiers', 'position', 'clickCount', 'delay'], call: 'click(options)' },
    dblclick: { index: 0, keys: [...timeout, 'button', 'modifiers', 'position', 'delay'], call: 'dblclick(options)' },
    hover: { index: 0, keys: [...timeout, 'modifiers', 'position'], call: 'hover(options)' },
    tap: { index: 0, keys: [...timeout, 'modifiers', 'position'], call: 'tap(options)' },
    check: { index: 0, keys: [...timeout, 'position'], call: 'check(options)' },
    uncheck: { index: 0, keys: [...timeout, 'position'], call: 'uncheck(options)' },
    setChecked: { index: 1, keys: [...timeout, 'position'], call: 'setChecked(checked, options)' },
    fill: { index: 1, keys: timeout, call: 'fill(value, options)' },
    press: { index: 1, keys: [...timeout, 'delay'], call: 'press(key, options)' },
    pressSequentially: { index: 1, keys: [...timeout, 'delay'], call: 'pressSequentially(text, options)' },
    selectOption: { index: 1, keys: timeout, call: 'selectOption(values, options)' },
    first: { index: 0, keys: [], call: 'first(options)' },
    last: { index: 0, keys: [], call: 'last(options)' },
    nth: { index: 1, keys: [], call: 'nth(index, options)' },
    filter: { index: 0, keys: filterKeys, call: 'filter(options)' },
  },
  // Playwright's keyboard takes a delay, and only a delay, on press and type.
  'page.keyboard': {
    press: { index: 1, keys: ['delay'], call: 'press(key, options)' },
    type: { index: 1, keys: ['delay'], call: 'type(text, options)' },
  },
}

/**
 * A member Playwright names otherwise for some of its arguments: Retest's name for it, the arguments it takes there
 * (`applies`), and Playwright's arguments read in Retest's terms. Any other call goes to Retest's member of the same name.
 */
type Renamed = { readonly to: string; readonly applies: (args: readonly unknown[]) => boolean; readonly translate: (args: readonly unknown[]) => unknown[] }

// Lane D3: Retest's own selectOption takes Playwright's forms and answers the values it chose, on the Playwright driver.
// One option named by its label or its value alone still goes to select(), which every driver takes, so a test that
// names an option so runs on Retest's own drivers too until they go in this release.
const renamed: Readonly<Record<string, Renamed>> = {
  'locator.selectOption': { to: 'select', applies: ([values]) => plainChoice(values) !== undefined, translate: ([values, ...rest]) => [plainChoice(values), ...rest] },
}

// What a Playwright call answers where Retest's answers nothing, named as a test would read it.
const unanswered: Readonly<Record<string, string>> = {
  'page.goto': 'The response page.goto() returns',
  'page.reload': 'The response page.reload() returns',
  'page.goBack': 'The response page.goBack() returns',
  'page.goForward': 'The response page.goForward() returns',
  'locator.selectOption': 'The values locator.selectOption() returns',
}

// A guard and the object it wraps, so the object itself can be handed back to Retest, whose own checks read its
// private fields.
const wrapped = new WeakMap<object, object>()

// Read by `await`, by printing and by JSON.stringify, which must find nothing rather than fail.
const passedThrough = new Set(['then', 'toJSON', 'constructor', 'inspect'])

/**
 * The failure for a member of Playwright's API that Retest's compatibility does not have yet. It names the member
 * as a test writes it, and what to use instead when Retest has an answer. Inside a test it is recorded against
 * that test, at the line that used the member; while a file loads, it is located at the caller.
 *
 * @example throw notYet('page.getByAltText')
 */
export function notYet(member: string): RetestError {
  const hint = hints[member]
  const message = `${member} is not supported yet by Retest's Playwright compatibility.${hint === undefined ? '' : ` ${hint}`}`
  const run = currentScope()?.run
  if (run !== undefined) return run.fail(failure('unsupported', message, run.location()))
  const root = collectionRoot()
  return new RetestError(failure('unsupported', message, root === undefined ? undefined : callerLocation(root)))
}

/** The object a guard wraps, or the value itself when it is not a guard. */
export function unguarded(value: unknown): unknown {
  return typeof value === 'object' && value !== null ? (wrapped.get(value) ?? value) : value
}

// An argument as Retest's own method takes it: a guard unwrapped, and so is each guard an options object holds, such as
// the locator of `filter({ has })`.
function unguardedArgument(value: unknown): unknown {
  const own = unguarded(value)
  if (own !== value || !isPlainObject(value)) return own
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unguarded(item)]))
}

/**
 * Wraps an object of Retest's API so that a member Playwright has and Retest does not fails by name, where it is
 * read, instead of as "x is not a function". A locator or a keyboard a method returns is wrapped the same way. An
 * argument Retest does not take, such as an option of Playwright's it has no answer for, fails by name too.
 *
 * @example guard(page, 'page').getByAltText // throws: page.getByAltText is not supported yet …
 */
export function guard<T extends object>(target: T, label: string): T {
  // The proxy stands on an empty object of the same kind, not on the target: a proxy must hand back a frozen
  // property's own value, and a frozen page or context would then give its locators and keyboard out unguarded.
  const shell: T = Object.create(Reflect.getPrototypeOf(target))
  const proxy = new Proxy(shell, {
    get(_shell, property) {
      if (typeof property === 'symbol' || passedThrough.has(property)) return Reflect.get(target, property, target)
      const member = `${label}.${property}`
      const alias = renamed[member]
      // Lane D3: a member Retest has under Playwright's name answers for itself; the renamed member stands in for the
      // arguments it takes (`renamed`). A member Retest leaves out refuses by name on Retest's own objects; a Playwright
      // file keeps this wording for it.
      const name = property in target ? property : (alias?.to ?? property)
      if (!(name in target) || refused.has(member) || isLeftOut(target, name)) throw notYet(member)
      const value: unknown = Reflect.get(target, name, target)
      if (typeof value !== 'function') return guardResult(value)
      return (...args: unknown[]): unknown => {
        const given = playwrightArguments(label, property, value.length, args)
        if (alias === undefined) return answering(member, guardResult(Reflect.apply(value, target, given.map(unguardedArgument))))
        // Retest's own member of the same name answers for itself, as selectOption answers the values it chose.
        if (!alias.applies(given)) return guardResult(Reflect.apply(value, target, given.map(unguardedArgument)))
        const renamedValue: unknown = Reflect.get(target, alias.to, target)
        if (typeof renamedValue !== 'function') throw notYet(member)
        return answering(member, guardResult(Reflect.apply(renamedValue, target, alias.translate(given).map(unguardedArgument))))
      }
    },
    has: (_shell, property) => (property in target && !(typeof property === 'string' && isLeftOut(target, property))) || (typeof property === 'string' && renamed[`${label}.${property}`] !== undefined),
  })
  wrapped.set(proxy, target)
  return proxy
}

/**
 * One option named by its label or its value alone, as Retest's `select` takes it: `{ label }` as the label itself
 * and `{ value }` as it is; undefined for any other form, which Retest's own `selectOption` takes.
 *
 * @example plainChoice({ label: 'High' }) // 'High'
 */
function plainChoice(values: unknown): unknown {
  if (!isPlainObject(values)) return undefined
  const keys = Object.entries(values).flatMap(([key, value]) => (value === undefined ? [] : [key]))
  const [only] = keys
  const named = only === undefined ? undefined : values[only]
  if (keys.length !== 1 || typeof named !== 'string') return undefined
  if (only === 'label') return named
  return only === 'value' ? { value: named } : undefined
}

/**
 * The call's own promise, or, for a call whose answer Playwright gives and Retest does not, the same promise answering
 * a value that fails by name when anything reads it. The promise's own `then` still runs only when the test awaits it,
 * so Retest still sees a call nothing awaited.
 */
function answering(member: string, result: unknown): unknown {
  const name = unanswered[member]
  if (name === undefined || !(result instanceof Promise)) return result
  const unread = unreadable(name)
  return new Proxy(result, {
    get(promise, property) {
      const value: unknown = Reflect.get(promise, property, promise)
      if (property !== 'then' || typeof value !== 'function') return value
      return (onFulfilled?: unknown, onRejected?: unknown): unknown =>
        Reflect.apply(value, promise, [() => (typeof onFulfilled === 'function' ? Reflect.apply(onFulfilled, undefined, [unread]) : unread), onRejected])
    },
  })
}

// Awaiting, printing and JSON.stringify find nothing on it; anything else a test reads fails by name.
function unreadable(name: string): object {
  const empty: object = Object.create(null)
  return new Proxy(empty, {
    get(_empty, property) {
      if (typeof property === 'symbol' || passedThrough.has(property)) return undefined
      throw notYet(name)
    },
  })
}

/**
 * The arguments a Playwright call passes on to Retest, or the failure that names what Retest does not take: an
 * argument past those Retest's method has, or an option it has no answer for. A finder's text says `exact` as
 * Playwright means it.
 */
function playwrightArguments(label: string, property: string, arity: number, args: readonly unknown[]): unknown[] {
  const at = optionsOf[label]?.[property]
  if (at === undefined) {
    if (args.length > arity) throw notYet(`${label}.${property}() with ${args.length} arguments`)
    return [...args]
  }
  if (args.length > at.index + 1) throw notYet(`${label}.${at.call.replace(/\)$/, ', …)')}`)
  const options = args[at.index]
  if (options !== undefined && !isPlainObject(options)) return [...args]
  const given: Readonly<Record<string, unknown>> = isPlainObject(options) ? options : {}
  const unknown = Object.entries(given).find(([key, value]) => value !== undefined && !at.keys.includes(key))
  if (unknown !== undefined) throw notYet(`${label}.${at.call.replace('options', `{ ${unknown[0]} }`)}`)
  if (property === 'getByRole' && args[0] === 'row' && given['name'] !== undefined) throw notYet(`${label}.getByRole(row, { name })`)
  if (!textFinders.has(property)) return [...args]
  const text = property === 'getByRole' ? roleText(given) : args[0]
  return [...args.slice(0, at.index), finderOptions(text, given)]
}

// The finders whose text Playwright and Retest compare differently.
const textFinders: ReadonlySet<string> = new Set(['getByRole', 'getByText', 'getByLabel', 'getByPlaceholder', 'getByAltText', 'getByTitle'])

// The text `exact` reads in a role's options: its name, or its description when the name is not text.
function roleText(options: Readonly<Record<string, unknown>>): unknown {
  return typeof options['name'] === 'string' || options['description'] === undefined ? options['name'] : options['description']
}

// Playwright's finders match any part of a text, in any case, unless `exact` is true, where Retest's match the whole
// text, case and all, unless it is false; both trim it and read each run of spaces as one. Playwright ignores `exact`
// beside a `RegExp` and without a name, where Retest refuses it, so it is left out there.
function finderOptions(text: unknown, options: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { exact, ...kept } = options
  return typeof text === 'string' ? { ...kept, exact: exact === true } : kept
}

function guardResult(value: unknown): unknown {
  if (value instanceof AppLocator) return guard(value, 'locator')
  if (value instanceof AppKeyboard) return guard(value, 'page.keyboard')
  return value
}
