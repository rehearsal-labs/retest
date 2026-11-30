import type { LocatorRecipe } from '../protocol/locator.ts'
import type { ElementBox } from '../protocol/look-facts.ts'
import type { ElementRead, ElementState, LoadState, PageLoadState, ReadRequest, ReadValue } from '../protocol/reads.ts'
import type { RoutePattern } from '../protocol/routes.ts'
import type { Operation } from './operation.ts'
import type { TestRun } from './test-run.ts'
import { failure } from '../protocol/failures.ts'
import { textPatternOf } from '../protocol/locator.ts'
import { describeRead, elementStates, loadStates, readRequestProblem } from '../protocol/reads.ts'
import { isPlainObject } from '../protocol/schema.ts'
import { maxTimeout } from '../protocol/timeouts.ts'
import { listWords } from '../shared/list-words.ts'
import { formatValue } from './format-value.ts'
import { misuse } from './misuse.ts'

// Lane D6 (C-065 to C-070): the test's side of the reads, the waits and the options of a navigation. Each read and wait
// crosses to the runner as data (`ReadRequest`), and the runner looks, through the looks it serves and records, until it
// can answer. Nothing here reads the page: what comes back is the value alone, redacted as page text is. A function of
// the test's never crosses, so a predicate is refused by name. What Retest leaves out of Playwright's page and locator is
// refused by name too, with what to use instead.

/** An app's page or one of its locators, as a read is sent for it: the test, the app, and the locator's recipe. */
export type ReadTarget = { readonly run: TestRun; readonly app: string; readonly recipe: LocatorRecipe }

/** The options a read of an element takes, as Playwright's do: its own time. */
export type ReadOptions = { readonly timeout?: number | undefined }

/** The options of `locator.waitFor()`: the state to wait for, `visible` unless given, and its own time. */
export type WaitForOptions = { readonly state?: ElementState | undefined; readonly timeout?: number | undefined }

/** The options of `page.waitForURL()`: the load state the page's document must reach once its address matches, and its own time. */
export type WaitForURLOptions = { readonly waitUntil?: LoadState | undefined; readonly timeout?: number | undefined }

/** The options of `goto`: its own time, the load state it waits for, `load` unless given, and the `Referer` it sends. */
export type GotoOptions = { readonly timeout?: number | undefined; readonly waitUntil?: LoadState | undefined; readonly referer?: string | undefined }

/** The options of `reload`, `goBack` and `goForward`: their own time and the load state they wait for, `load` unless given. */
export type HistoryOptions = { readonly timeout?: number | undefined; readonly waitUntil?: LoadState | undefined }

/**
 * A read of a locator's elements, sent to the runner: `take` turns the value the runner answered into the one the
 * method gives.
 *
 * @example await readElement(target, { method: 'textContent' }, undefined, asText)
 */
export function readElement<T>(target: ReadTarget, read: ElementRead, options: unknown, take: (value: ReadValue) => T): Operation<T> {
  const { run, app, recipe } = target
  const method = read.method
  const timeoutMs = ownTime(run, app, method, options, 'action')
  return send(run, app, { kind: 'element', locator: recipe, read }, timeoutMs, take)
}

/**
 * `locator.waitFor()`: a wait, in the runner, until the locator's one element is there, shown, hidden or gone.
 *
 * @example await waitForElement(target, { state: 'hidden' })
 */
export function waitForElement(target: ReadTarget, options: unknown): Operation<void> {
  const { run, app, recipe } = target
  const given = optionsOf(run, 'waitFor', options, ['state', 'timeout'])
  const asked = given['state'] ?? 'visible'
  const state = elementStates.find((each) => each === asked)
  if (state === undefined) throw misuse(`waitFor() takes state as ${listWords(elementStates.map((each) => `'${each}'`), 'or')}, received ${formatValue(asked)}.`, run)
  const timeoutMs = ownTime(run, app, 'waitFor', definedTimeout(given), 'action')
  return send<void>(run, app, { kind: 'waitFor', locator: recipe, state }, timeoutMs, () => undefined)
}

/**
 * `page.waitForURL()`: a wait, in the runner, until the page's address matches `url`, a glob, a `RegExp` or a
 * `URLPattern`, and its document has reached `waitUntil`. A function is refused by name: the runner, not the test's own
 * function, decides when the page is where it should be (R6).
 *
 * @example await waitForURL({ run, app }, '**\/done', undefined)
 */
export function waitForURL({ run, app }: Omit<ReadTarget, 'recipe'>, url: unknown, options: unknown): Operation<void> {
  if (typeof url === 'function') {
    const message = `page.waitForURL() takes no function: the test's own function would decide when the page is where it should be, and Retest's runner decides that itself (R6 runner-judges). Pass a glob, a RegExp or a URLPattern. ${comesWithRawAccess('A predicate for page.waitForURL()')}`
    throw run.fail({ ...failure('unsupported', message, run.location()), details: { rule: 'R6' } })
  }
  const pattern = urlPatternOf(url)
  if (pattern === undefined) throw misuse(`page.waitForURL() takes a glob such as '**/done', a RegExp or a URLPattern, received ${formatValue(url)}.`, run)
  const given = optionsOf(run, 'waitForURL', options, ['waitUntil', 'timeout'])
  const waitUntil = loadStateOf(run, 'waitForURL', given['waitUntil'], loadStates) ?? 'load'
  const timeoutMs = ownTime(run, app, 'waitForURL', definedTimeout(given), 'navigation')
  return send<void>(run, app, { kind: 'waitForURL', url: pattern, waitUntil }, timeoutMs, () => undefined)
}

/**
 * `page.waitForLoadState()`: a wait, in the runner, until the page's document has reached `state`, `load` unless given,
 * once no other document is on its way.
 *
 * @example await waitForLoadState({ run, app }, 'networkidle', undefined)
 */
export function waitForLoadState({ run, app }: Omit<ReadTarget, 'recipe'>, state: unknown, options: unknown): Operation<void> {
  const pageStates: readonly PageLoadState[] = ['domcontentloaded', 'load', 'networkidle']
  const read = loadStateOf(run, 'waitForLoadState', state, pageStates) ?? 'load'
  const given = optionsOf(run, 'waitForLoadState', options, ['timeout'])
  const timeoutMs = ownTime(run, app, 'waitForLoadState', definedTimeout(given), 'navigation')
  return send<void>(run, app, { kind: 'waitForLoadState', state: read }, timeoutMs, () => undefined)
}

/**
 * `page.waitForTimeout()`: a pause of `ms` milliseconds, kept by the runner inside the test's time. A check that looks
 * again until it passes is the better wait; this one is for what a page does on a timer.
 *
 * @example await waitForTimeout({ run, app }, 500)
 */
export function waitForTimeout({ run, app }: Omit<ReadTarget, 'recipe'>, ms: unknown): Operation<void> {
  if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 0 || ms > maxTimeout) throw misuse(`page.waitForTimeout() takes a whole number of milliseconds from 0 to ${maxTimeout}, received ${formatValue(ms)}.`, run)
  return send<void>(run, app, { kind: 'waitForTimeout', ms }, ms, () => undefined)
}

/**
 * The options a navigation takes beyond its own time, as its command carries them, and the rest as `action` reads them:
 * `waitUntil` other than `load`, which every driver waits for, and, for `goto`, `referer`.
 *
 * @example navigationOptions(run, 'goto', { waitUntil: 'networkidle', timeout: 5000 }) // { command: { waitUntil: 'networkidle' }, call: { timeout: 5000 } }
 */
export function navigationOptions(run: TestRun, method: 'goto' | 'reload' | 'goBack' | 'goForward', options: unknown): { readonly command: { waitUntil?: LoadState; referer?: string }; readonly call: unknown } {
  if (!isPlainObject(options)) return { command: {}, call: options }
  const { waitUntil, referer, ...call } = options
  const allowed = method === 'goto' ? 'timeout, waitUntil and referer' : 'timeout and waitUntil'
  if (referer !== undefined && method !== 'goto') throw misuse(`${method}() has no option "referer": Playwright takes it on goto() alone. Its options are ${allowed}.`, run)
  if (referer !== undefined && typeof referer !== 'string') throw misuse(`goto() takes referer as an address, such as 'https://example.com/', received ${formatValue(referer)}.`, run)
  const state = loadStateOf(run, method, waitUntil, loadStates)
  const command = { ...(state === undefined || state === 'load' ? {} : { waitUntil: state }), ...(typeof referer === 'string' ? { referer } : {}) }
  return { command, call: Object.keys(call).length === 0 ? undefined : call }
}

/**
 * The sentence a refusal ends with when Retest leaves a member out and raw Playwright access has it, in the words the
 * refusals of the page's listeners use.
 *
 * @example comesWithRawAccess('page.content()') // 'page.content() comes with raw Playwright access.'
 */
export function comesWithRawAccess(what: string): string {
  return `${what} comes with raw Playwright access.`
}

/**
 * The refusal of a member of Playwright's page or locator that Retest leaves out on purpose (V13), by name, with why
 * and what to use instead, and the sentence that says raw Playwright access has it.
 *
 * @example throw leftOut(run, 'page.content()', 'It hands the test the page's whole HTML. Check what the page shows with expect() instead.')
 */
export function leftOut(run: TestRun, member: string, why: string): Error {
  return run.fail({ ...failure('unsupported', `${member} is not in Retest. ${why} ${comesWithRawAccess(member)}`, run.location()), details: { member } })
}

/** The value of a read that gives text. */
export function asText(value: ReadValue): string {
  if (typeof value === 'string') return value
  throw new Error(`Retest's runner answered a read of text with ${formatValue(value)}.`)
}

/** The value of a read that gives text or none, as `getAttribute()` does. */
export function asTextOrNone(value: ReadValue): string | null {
  if (value === null || typeof value === 'string') return value
  throw new Error(`Retest's runner answered a read of text or none with ${formatValue(value)}.`)
}

/** The value of a read that gives a number, as `count()` does. */
export function asCount(value: ReadValue): number {
  if (typeof value === 'number') return value
  throw new Error(`Retest's runner answered a count with ${formatValue(value)}.`)
}

/** The value of a read that gives a yes or no, as `isVisible()` does. */
export function asYesNo(value: ReadValue): boolean {
  if (typeof value === 'boolean') return value
  throw new Error(`Retest's runner answered a yes or no with ${formatValue(value)}.`)
}

/** The value of `boundingBox()`: the element's box on the page, or none for an element laid out nowhere. */
export function asBox(value: ReadValue): ElementBox | null {
  if (value === null) return null
  if (typeof value === 'object' && !Array.isArray(value)) return { x: value.x, y: value.y, width: value.width, height: value.height }
  throw new Error(`Retest's runner answered a box with ${formatValue(value)}.`)
}

/** The value of `allTextContents()`: every match's text. */
export function asTexts(value: ReadValue): string[] {
  if (Array.isArray(value) && value.every((each) => typeof each === 'string')) return [...value]
  throw new Error(`Retest's runner answered a list of texts with ${formatValue(value)}.`)
}

function send<T>(run: TestRun, app: string, request: ReadRequest, timeoutMs: number, take: (value: ReadValue) => T): Operation<T> {
  const problem = readRequestProblem(request)
  if (problem !== undefined) throw misuse(problem, run)
  return run.requestRead(app, request, timeoutMs, describeRead(request), take)
}

// A read's own time, longer or shorter than the action or navigation budget, as an action's is (C-169); else the page's
// default time; else the budget.
function ownTime(run: TestRun, app: string, method: string, options: unknown, kind: 'action' | 'navigation'): number {
  const given = optionsOf(run, method, options, ['timeout'])
  const timeout = given['timeout']
  if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1 || timeout > maxTimeout)) {
    throw misuse(`The timeout option of ${method}() must be a whole number of milliseconds from 1 to ${maxTimeout}, received ${formatValue(timeout)}.`, run)
  }
  return timeout ?? run.defaultTime(app, kind) ?? (kind === 'navigation' ? run.timeouts.navigation : run.timeouts.action)
}

function definedTimeout(given: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {
  return given['timeout'] === undefined ? undefined : { timeout: given['timeout'] }
}

// The options a JavaScript caller may have passed any way it liked, with a key set to undefined counted as absent, and
// any key the method does not take refused by name.
function optionsOf(run: TestRun, method: string, options: unknown, keys: readonly string[]): Readonly<Record<string, unknown>> {
  if (options === undefined) return {}
  if (!isPlainObject(options)) throw misuse(`${method}() takes options such as { ${keys[0] ?? 'timeout'}: … }, received ${formatValue(options)}.`, run)
  const given = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined))
  const unknown = Object.keys(given).find((key) => !keys.includes(key))
  if (unknown === 'force') throw misuse(`${method}() has no force option.`, run)
  if (unknown !== undefined) throw misuse(`Unknown ${method}() option ${JSON.stringify(unknown)}. Its options are ${listWords(keys, 'and')}.`, run)
  return given
}

function loadStateOf<State extends LoadState>(run: TestRun, method: string, state: unknown, states: readonly State[]): State | undefined {
  if (state === undefined) return undefined
  const found = states.find((each) => each === state)
  if (found !== undefined) return found
  throw misuse(`${method}() takes ${method === 'waitForLoadState' ? 'a state' : 'waitUntil'} as ${listWords(states.map((each) => `'${each}'`), 'or')}, received ${formatValue(state)}.`, run)
}

// A pattern is a glob, a RegExp, or the browser's URLPattern, which crosses to the runner as its parts.
function urlPatternOf(url: unknown): RoutePattern | undefined {
  if (typeof url === 'string') return url
  if (url instanceof RegExp) return textPatternOf(url)
  if (!(url instanceof URLPattern)) return undefined
  return { urlPattern: { protocol: url.protocol, username: url.username, password: url.password, hostname: url.hostname, port: url.port, pathname: url.pathname, search: url.search, hash: url.hash } }
}
