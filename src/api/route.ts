import type { RouteAnswerRecord, RouteCall, RoutePattern as RoutePatternRecord, RouteScope, UrlPatternObject, UrlPatternParts } from '../protocol/routes.ts'
import type { TestRun } from './test-run.ts'
import { textPatternOf } from '../protocol/locator.ts'
import { abortReasons, describeRoutePattern, headerName, routeAnswerProblem, routePatternProblem } from '../protocol/routes.ts'
import { isPlainObject } from '../protocol/schema.ts'
import { listWords } from '../shared/list-words.ts'
import { formatValue } from './format-value.ts'
import { misuse } from './misuse.ts'

/** The test and app behind a page, and whose routes a call changes: the page's own, or its browser context's. */
type RouteTarget = { readonly run: TestRun; readonly app: string; readonly scope: RouteScope }

const fulfilKeys: ReadonlySet<string> = new Set(['status', 'headers', 'contentType', 'body'])

// What `unrouteAll` may be told to do with a route's handler still running. Retest's routes answer with data and have no
// handler, so each behaviour is the same, and every one is taken.
const unrouteBehaviors: ReadonlySet<unknown> = new Set(['wait', 'ignoreErrors', 'default'])

/**
 * Adds a route to the app's page, or to its browser context: from now on every request whose address `pattern` matches
 * is answered with `answer`, before any route added earlier there. Resolves once the browser holds it.
 *
 * @example await route({ run, app: 'web', scope: 'page' }, 'http://127.0.0.1:4173/api/tasks', { status: 200, contentType: 'application/json', body: '[]' })
 */
export function route({ run, app, scope }: RouteTarget, pattern: unknown, answer: unknown, options: unknown): Promise<void> {
  const location = run.location()
  const call: RouteCall = `${scope}.route`
  const read = readPattern(pattern, call, run)
  const record = readAnswer(answer, call, run)
  return run.changeRoutes({ app, label: `${call}(${describeRoutePattern(read)})`, request: { kind: 'add', pattern: read, answer: record, ...readRouteOptions(options, call, run), ...contextOf(scope) }, location })
}

/**
 * Removes every route of the app's page, or of its browser context, added with `pattern`, written as it was. Resolves
 * once the browser holds the change.
 *
 * @example await unroute({ run, app: 'web', scope: 'page' }, 'http://127.0.0.1:4173/api/tasks')
 */
export function unroute({ run, app, scope }: RouteTarget, pattern: unknown): Promise<void> {
  const location = run.location()
  const call: RouteCall = `${scope}.unroute`
  const read = readPattern(pattern, call, run)
  return run.changeRoutes({ app, label: `${call}(${describeRoutePattern(read)})`, request: { kind: 'remove', pattern: read, ...contextOf(scope) }, location })
}

/**
 * Removes every route of the app's page, or of its browser context, and resolves once the browser holds the change. With
 * none there, it takes nothing away and passes, as in Playwright. It takes Playwright's `behavior`, which changes nothing:
 * Retest's routes answer with data, so no handler of theirs is still running when they go.
 *
 * @example await unrouteAll({ run, app: 'web', scope: 'context' }, undefined)
 */
export function unrouteAll({ run, app, scope }: RouteTarget, options: unknown): Promise<void> {
  const location = run.location()
  const call: RouteCall = `${scope}.unrouteAll`
  readUnrouteOptions(options, call, run)
  return run.changeRoutes({ app, label: `${call}()`, request: { kind: 'removeAll', ...contextOf(scope) }, location })
}

function contextOf(scope: RouteScope): { scope?: 'context' } {
  return scope === 'context' ? { scope } : {}
}

function readUnrouteOptions(options: unknown, call: RouteCall, run: TestRun): void {
  if (options === undefined) return
  const refused = (): Error => misuse(`${call}() takes options such as { behavior: 'ignoreErrors' }, received ${formatValue(options)}.`, run)
  if (!isPlainObject(options)) throw refused()
  const given = Object.entries(options).filter(([, value]) => value !== undefined)
  const unknown = given.find(([key]) => key !== 'behavior')
  if (unknown !== undefined) throw misuse(`${call}() has no option ${JSON.stringify(unknown[0])}. Its only option is behavior.`, run)
  const behavior = options['behavior']
  if (behavior !== undefined && !unrouteBehaviors.has(behavior)) throw misuse(`${call}() takes behavior as 'wait', 'ignoreErrors' or 'default', received ${formatValue(behavior)}.`, run)
}

// A route's one option is the HTTP method it answers: a token, as a header's name is, in any case, sent in upper case.
function readRouteOptions(options: unknown, call: RouteCall, run: TestRun): { method?: string } {
  if (options === undefined) return {}
  if (!isPlainObject(options)) throw misuse(`${call}() takes options such as { method: 'POST' }, received ${formatValue(options)}.`, run)
  const unknown = Object.keys(options).find((key) => key !== 'method' && options[key] !== undefined)
  if (unknown !== undefined) throw misuse(`${call}() has no option ${JSON.stringify(unknown)}. Its only option is method.`, run)
  const method = options['method']
  if (method !== undefined && (typeof method !== 'string' || !headerName.test(method))) throw misuse(`${call}() takes method as one HTTP method, such as 'POST', received ${formatValue(method)}.`, run)
  return typeof method === 'string' ? { method: method.toUpperCase() } : {}
}

// A pattern is a glob, a RegExp, or the browser's URLPattern, which crosses to the parent as its parts.
function readPattern(pattern: unknown, call: RouteCall, run: TestRun): RoutePatternRecord {
  const read = typeof pattern === 'string' ? pattern : pattern instanceof RegExp ? textPatternOf(pattern) : pattern instanceof URLPattern ? { urlPattern: urlPatternParts(pattern) } : undefined
  if (read === undefined) throw misuse(`${call}() takes a glob such as '**/api/tasks' or '/api/tasks', a RegExp or a URLPattern, received ${formatValue(pattern)}.`, run)
  const problem = routePatternProblem(read, call)
  if (problem !== undefined) throw misuse(problem, run)
  return read
}

/**
 * A `URLPattern`'s parts, as they cross to Retest's own process.
 *
 * @example urlPatternParts(new URLPattern({ pathname: '/tasks/:id' })).pathname // '/tasks/:id'
 */
export function urlPatternParts(pattern: UrlPatternObject): UrlPatternParts {
  return { protocol: pattern.protocol, username: pattern.username, password: pattern.password, hostname: pattern.hostname, port: pattern.port, pathname: pattern.pathname, search: pattern.search, hash: pattern.hash }
}

// An answer is data, since no function crosses to the process that runs the browser: each part is read as the wire
// carries it, and a body of bytes goes as base64.
function readAnswer(answer: unknown, call: RouteCall, run: TestRun): RouteAnswerRecord {
  if (!isPlainObject(answer)) throw misuse(`${call}() takes an answer such as { status: 200, body: 'ok' } or { abort: 'connectionrefused' }, received ${formatValue(answer)}.`, run)
  const given = Object.entries(answer).filter(([, value]) => value !== undefined)
  const unknown = given.find(([key]) => key !== 'abort' && !fulfilKeys.has(key))
  if (unknown !== undefined) throw misuse(`${call}() has no answer option ${JSON.stringify(unknown[0])}. An answer takes status, headers, contentType and body, or abort.`, run)
  const parts = Object.fromEntries(given)
  if ('abort' in parts) {
    if (given.length > 1) throw misuse(`${call}() takes an answer that gives a response or one that aborts the request, not both.`, run)
    const reason = abortReasons.find((each) => each === parts['abort'])
    if (reason === undefined) throw misuse(`${call}() takes abort as one of ${listWords(abortReasons.map((each) => `'${each}'`), 'or')}, received ${formatValue(parts['abort'])}.`, run)
    return { abort: reason }
  }
  const record = { ...status(parts['status'], call, run), ...headers(parts['headers'], call, run), ...contentType(parts['contentType'], call, run), ...body(parts['body'], call, run) }
  const problem = routeAnswerProblem(record, call)
  if (problem !== undefined) throw misuse(problem, run)
  return record
}

function status(value: unknown, call: RouteCall, run: TestRun): { status?: number } {
  if (value === undefined) return {}
  if (typeof value !== 'number') throw misuse(`${call}() takes status as a number, such as 404, received ${formatValue(value)}.`, run)
  return { status: value }
}

function headers(value: unknown, call: RouteCall, run: TestRun): { headers?: Record<string, string> } {
  if (value === undefined) return {}
  const refused = (): Error => misuse(`${call}() takes headers as names with text values, such as { 'x-total': '3' }, received ${formatValue(value)}.`, run)
  if (!isPlainObject(value)) throw refused()
  const read: Record<string, string> = {}
  for (const [name, header] of Object.entries(value)) {
    if (typeof header !== 'string') throw refused()
    read[name] = header
  }
  return { headers: read }
}

function contentType(value: unknown, call: RouteCall, run: TestRun): { contentType?: string } {
  if (value === undefined) return {}
  if (typeof value !== 'string') throw misuse(`${call}() takes contentType as text, such as 'application/json', received ${formatValue(value)}.`, run)
  return { contentType: value }
}

function body(value: unknown, call: RouteCall, run: TestRun): { body?: string; base64?: string } {
  if (value === undefined) return {}
  if (typeof value === 'string') return { body: value }
  if (value instanceof Uint8Array) return { base64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') }
  throw misuse(`${call}() takes a body as text or bytes, received ${formatValue(value)}.`, run)
}
