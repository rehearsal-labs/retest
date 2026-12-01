import type { Failure } from './failures.ts'
import type { TextPattern } from './locator.ts'
import { failureSchema } from './failures.ts'
import { describeTextMatch, patternProblem, stringLiteral, textPatternSchema } from './locator.ts'
import { s, type Schema } from './schema.ts'

/**
 * The eight parts of a URL pattern, as the browser's `URLPattern` gives them once it is made: each a pattern of its own
 * part of an address, `*` for any.
 */
export type UrlPatternParts = { protocol: string; username: string; password: string; hostname: string; port: string; pathname: string; search: string; hash: string }

/**
 * A URL pattern as a test makes one with `new URLPattern(…)`, by the parts Retest reads of it. The public types name it
 * by these members, not by the global `URLPattern`, which a project's TypeScript may not declare; a test passes a
 * `URLPattern`, and anything else is refused as it runs.
 */
export type UrlPatternObject = { readonly [Part in keyof UrlPatternParts]: string } & { test(input: string, baseURL?: string): boolean }

/** A `URLPattern` as the wire carries it: its parts, since no object of the test's process crosses. */
export type UrlPatternRecord = { urlPattern: UrlPatternParts }

/**
 * Which requests a route answers: a glob of the address, a regular expression searched for in the address with its own
 * flags, or a URL pattern. On the Playwright driver a glob follows Playwright's rules, and one that starts with neither
 * `*` nor a scheme is read against the page's base address. On Retest's own drivers a glob is of the whole address, `**`
 * matches any run of characters and `*` any run without a `/`, and a URL pattern is refused.
 */
export type RoutePattern = string | TextPattern | UrlPatternRecord

/** The names of a URL pattern's parts, in the order an address holds them. */
export const urlPatternPartNames = ['protocol', 'username', 'password', 'hostname', 'port', 'pathname', 'search', 'hash'] as const

/**
 * Whose requests a route answers: the page's own, or, for a route of its browser context, every page of the context,
 * the popups it opens included, after the page's own routes. Context routes are the Playwright driver's.
 */
export type RouteScope = 'page' | 'context'

/** How a test names a route call in a message: `page.route`, `context.unroute` and the like. */
export type RouteCall = `${RouteScope}.${'route' | 'unroute' | 'unrouteAll'}`

/**
 * Why a refused request failed, as a page reads it: the names of Chrome's network errors, in lower case.
 */
export const abortReasons = [
  'aborted',
  'accessdenied',
  'addressunreachable',
  'blockedbyclient',
  'blockedbyresponse',
  'connectionaborted',
  'connectionclosed',
  'connectionfailed',
  'connectionrefused',
  'connectionreset',
  'failed',
  'internetdisconnected',
  'namenotresolved',
  'timedout',
] as const

export type AbortReason = (typeof abortReasons)[number]

/**
 * What a route answers each request it matches with, as the wire carries it: a response, whose `status` is 200 unless
 * given, with its `headers`, a `contentType` that sets the `Content-Type` header, and a body as text, written as UTF-8,
 * or as bytes in base64; or a refusal, which fails the request as Chrome's error `abort` names.
 */
export type RouteAnswerRecord =
  | { status?: number; headers?: Record<string, string>; contentType?: string; body?: string; base64?: string }
  | { abort: AbortReason }

/**
 * A change to an app's routes: `add` a route, which answers before every route added earlier, `remove` every route
 * added with the same pattern, or `removeAll` of them. Each is of the app's page, or with `scope: 'context'` of its
 * browser context.
 */
export type RouteRequest =
  | { kind: 'add'; pattern: RoutePattern; answer: RouteAnswerRecord; scope?: 'context' }
  | { kind: 'remove'; pattern: RoutePattern; scope?: 'context' }
  | { kind: 'removeAll'; scope?: 'context' }

/** The parent's answer: the route is in place, or how many routes went, or why nothing changed. */
export type RouteReply = { ok: true; kind: 'added' } | { ok: true; kind: 'removed'; removed: number } | { ok: false; failure: Failure }

/**
 * What a `route` event records of an added route's answer: its status, its content type, the names of its headers and
 * the size of its body, never the body or a header's value; or the error it refuses requests with.
 */
export type RouteAnswerSummary = { status: number; contentType?: string; headers?: string[]; bodyBytes: number } | { abort: AbortReason }

export const routeAnswerSummarySchema: Schema<RouteAnswerSummary> = s.union([
  s.object({ abort: s.enum(abortReasons) }),
  s.object({ status: s.number({ integer: true }), contentType: s.optional(s.string()), headers: s.optional(s.array(s.string())), bodyBytes: s.number({ integer: true, min: 0 }) }),
])

/**
 * An added route's answer as its event records it.
 *
 * @example summarizeRouteAnswer({ contentType: 'application/json', body: '[]' }) // { status: 200, contentType: 'application/json', bodyBytes: 2 }
 */
export function summarizeRouteAnswer(answer: RouteAnswerRecord): RouteAnswerSummary {
  if ('abort' in answer) return { abort: answer.abort }
  const headers = Object.keys(answer.headers ?? {})
  return {
    status: answer.status ?? 200,
    ...(answer.contentType === undefined ? {} : { contentType: answer.contentType }),
    ...(headers.length === 0 ? {} : { headers }),
    bodyBytes: routeBodyBytes(answer),
  }
}

/**
 * A route's answer as a report reads it: the status, the content type and the body's size, or the error it refuses
 * requests with.
 *
 * @example describeRouteSummary({ status: 404, bodyBytes: 9 }) // '404, 9 bytes'
 */
export function describeRouteSummary(summary: RouteAnswerSummary): string {
  if ('abort' in summary) return `refuses requests as ${summary.abort}`
  return [String(summary.status), ...(summary.contentType === undefined ? [] : [summary.contentType]), `${summary.bodyBytes} ${summary.bodyBytes === 1 ? 'byte' : 'bytes'}`].join(', ')
}

export const urlPatternPartsSchema: Schema<UrlPatternParts> = s.object({
  protocol: s.string(),
  username: s.string(),
  password: s.string(),
  hostname: s.string(),
  port: s.string(),
  pathname: s.string(),
  search: s.string(),
  hash: s.string(),
})

export const routePatternSchema: Schema<RoutePattern> = s.union([s.string(), textPatternSchema, s.object({ urlPattern: urlPatternPartsSchema })])
const contextScope = s.optional(s.literal('context'))

export const routeAnswerRecordSchema: Schema<RouteAnswerRecord> = s.union([
  s.object({ abort: s.enum(abortReasons) }),
  s.object({
    status: s.optional(s.number({ integer: true })),
    headers: s.optional(s.record(s.string())),
    contentType: s.optional(s.string()),
    body: s.optional(s.string()),
    base64: s.optional(s.string()),
  }),
])

export const routeRequestSchema: Schema<RouteRequest> = s.discriminatedUnion('kind', [
  s.object({ kind: s.literal('add'), pattern: routePatternSchema, answer: routeAnswerRecordSchema, scope: contextScope }),
  s.object({ kind: s.literal('remove'), pattern: routePatternSchema, scope: contextScope }),
  s.object({ kind: s.literal('removeAll'), scope: contextScope }),
])

export const routeReplySchema: Schema<RouteReply> = s.union([
  s.object({ ok: s.literal(true), kind: s.literal('added') }),
  s.object({ ok: s.literal(true), kind: s.literal('removed'), removed: s.number({ integer: true, min: 0 }) }),
  s.object({ ok: s.literal(false), failure: failureSchema }),
])

// A header's name is a token; its value holds no line break or NUL, which would end the header early.
const headerName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const headerValue = /^[^\r\n\0]*$/
const scheme = /^[a-z][a-z0-9+.-]*:\/\//i
const base64Text = /^[A-Za-z0-9+/]*={0,2}$/

/**
 * What the test process and the parent both refuse, as `usage`, in a route's pattern on every driver: a regular
 * expression JavaScript cannot read. What else a driver refuses is its own: Retest's own drivers take only a glob of the
 * whole address (`ownDriverRouteProblem`), and the Playwright driver refuses a glob Playwright cannot read.
 *
 * @example routePatternProblem({ pattern: '(', flags: '' }, 'page.route') // "page.route() takes a regular expression JavaScript can read: …"
 */
export function routePatternProblem(pattern: RoutePattern, call: RouteCall): string | undefined {
  if (typeof pattern === 'string' || 'urlPattern' in pattern) return undefined
  const problem = patternProblem(pattern)
  return problem === undefined ? undefined : `${call}() takes a regular expression JavaScript can read: ${problem}`
}

/**
 * What the test process and the parent both refuse, as `usage`, in a route's answer on every driver: a status that is
 * not a whole number, a header name that is not a token or a value with a line break, a body both as text and as bytes,
 * and bytes that are not base64. Retest's own drivers also take only a status from 200 to 599 (`ownDriverRouteProblem`).
 *
 * @example routeAnswerProblem({ status: 2.5 }, 'page.route') // 'page.route() takes status as a whole number, such as 404, received 2.5.'
 */
export function routeAnswerProblem(answer: RouteAnswerRecord, call: RouteCall): string | undefined {
  if ('abort' in answer) return undefined
  const { status, headers, contentType, body, base64 } = answer
  if (status !== undefined && !Number.isInteger(status)) return `${call}() takes status as a whole number, such as 404, received ${status}.`
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (!headerName.test(name)) return `${call}() takes header names made of letters, digits and !#$%&'*+.^_\`|~-, received ${JSON.stringify(name)}.`
    if (!headerValue.test(value)) return `${call}() takes header values without a line break, received one for ${JSON.stringify(name)}.`
  }
  if (contentType !== undefined && (contentType === '' || !headerValue.test(contentType))) return `${call}() takes contentType as a header value, such as 'application/json'.`
  if (body !== undefined && base64 !== undefined) return `${call}() takes a body as text or as bytes, not both.`
  if (base64 !== undefined && (base64.length % 4 !== 0 || !base64Text.test(base64))) return `${call}() received bytes for a body that are not base64.`
  return undefined
}

/**
 * How a test wrote the call that makes a change to the routes, without its arguments.
 *
 * @example routeCallOf({ kind: 'removeAll', scope: 'context' }) // 'context.unrouteAll'
 */
export function routeCallOf(request: RouteRequest): RouteCall {
  const scope = request.scope ?? 'page'
  switch (request.kind) {
    case 'add':
      return `${scope}.route`
    case 'remove':
      return `${scope}.unroute`
    case 'removeAll':
      return `${scope}.unrouteAll`
  }
}

/**
 * The call that made a change to the routes as messages and reports write it: `page.route('/api/tasks')`,
 * `context.unrouteAll()`. The pattern is written whole; whoever records it redacts it before cutting it.
 *
 * @example describeRouteRequest({ kind: 'remove', pattern: '/api', scope: 'context' }) // "context.unroute('/api')"
 */
export function describeRouteRequest(request: RouteRequest): string {
  return `${routeCallOf(request)}(${request.kind === 'removeAll' ? '' : describeRoutePattern(request.pattern)})`
}

/**
 * What both processes refuse in a change to the routes, on every driver, as a failure, or undefined.
 *
 * @example routeRequestProblem({ kind: 'add', pattern: '**', answer: { status: 2.5 } })?.class // 'usage'
 */
export function routeRequestProblem(request: RouteRequest): Failure | undefined {
  if (request.kind === 'removeAll') return undefined
  const call = routeCallOf(request)
  const problem = routePatternProblem(request.pattern, call) ?? (request.kind === 'add' ? routeAnswerProblem(request.answer, call) : undefined)
  return problem === undefined ? undefined : { class: 'usage', message: problem }
}

/** A change to the routes as Retest's own drivers take it: a route of the page, with a glob or a regular expression. */
export type OwnDriverRouteRequest = { kind: 'add'; pattern: string | TextPattern; answer: RouteAnswerRecord } | { kind: 'remove'; pattern: string | TextPattern }

/**
 * A change to the routes as Retest's own drivers take it, or what they refuse in it, which the Playwright driver takes
 * (C-041, C-042): a route of the browser context and `unrouteAll`, which they never built, and a URL pattern, each
 * the one error naming `routes` and `driver`; and, as `usage` in the words they always used, an empty glob, a glob that is not a whole
 * address, which starts with `*` or a scheme such as `https://`, and a status outside 200 to 599. The parent asks it for
 * every page without the Playwright driver's routes, so nothing changes on those drivers. `refuse` words what they
 * never built, as the one error of the driver's declaration: what it cannot do, and what to do instead.
 *
 * @example ownDriverRoute({ kind: 'add', pattern: '/api/tasks', answer: {} }, refuse) // { ok: false, failure: { class: 'usage', message: "page.route() matches the whole address, received '/api/tasks'. …" } }
 */
export function ownDriverRoute(request: RouteRequest, refuse: RouteRefusing): { ok: true; request: OwnDriverRouteRequest } | { ok: false; failure: Failure } {
  const call = routeCallOf(request)
  if (request.kind === 'removeAll') return { ok: false, failure: playwrightOnly(refuse, call, 'Take the routes away one pattern at a time with page.unroute().') }
  if (request.scope === 'context') return { ok: false, failure: playwrightOnly(refuse, call, `Use page.${call.slice('context.'.length)}() on each page instead.`) }
  const { pattern } = request
  if (typeof pattern !== 'string' && 'urlPattern' in pattern) return { ok: false, failure: playwrightOnly(refuse, call, 'Write the pattern as a glob of the whole address or as a regular expression.', 'with a URL pattern') }
  const problem = ownDriverGlobProblem(pattern, request.kind === 'add' ? 'route' : 'unroute') ?? (request.kind === 'add' ? ownDriverStatusProblem(request.answer) : undefined)
  if (problem !== undefined) return { ok: false, failure: { class: 'usage', message: problem } }
  return { ok: true, request: request.kind === 'add' ? { kind: 'add', pattern, answer: request.answer } : { kind: 'remove', pattern } }
}

function ownDriverGlobProblem(pattern: string | TextPattern, method: 'route' | 'unroute'): string | undefined {
  if (typeof pattern !== 'string') return undefined
  if (pattern === '') return `page.${method}() takes a pattern of the whole address, received an empty one.`
  if (pattern.startsWith('*') || scheme.test(pattern)) return undefined
  return `page.${method}() matches the whole address, received ${describeRoutePattern(pattern)}. Start it with ** or a scheme, such as '**/${pattern.replace(/^\/+/, '')}'.`
}

function ownDriverStatusProblem(answer: RouteAnswerRecord): string | undefined {
  if ('abort' in answer || answer.status === undefined || (answer.status >= 200 && answer.status <= 599)) return undefined
  return `page.route() takes status as a whole number from 200 to 599, received ${answer.status}.`
}

/** Words the refusal of a route call a driver never built, from what it cannot do and what to do instead. */
export type RouteRefusing = (cannot: string, instead: string) => Failure

// A call Retest's own drivers never built, with what they take instead.
function playwrightOnly(refuse: RouteRefusing, call: RouteCall, instead: string, form?: string): Failure {
  const what = form === undefined ? `${call}()` : `${call}() ${form}`
  return refuse(`run ${what}, which only the Playwright driver runs`, instead)
}

/**
 * A route's pattern as a test writes it, whole: a glob as a string, a regular expression as its literal, and a URL pattern
 * by the parts that are not `*`. Whoever writes it down redacts it before cutting it, so no part of a secret is left
 * behind at the cut.
 *
 * @example describeRoutePattern({ pattern: 'tasks\\/\\d+$', flags: 'i' }) // '/tasks\/\d+$/i'
 */
export function describeRoutePattern(pattern: RoutePattern): string {
  if (typeof pattern === 'string' || !('urlPattern' in pattern)) return describeTextMatch(pattern)
  const parts = urlPatternPartNames.filter((name) => pattern.urlPattern[name] !== '*').map((name) => `${name}: ${stringLiteral(pattern.urlPattern[name])}`)
  return `new URLPattern({${parts.length === 0 ? '' : ` ${parts.join(', ')} `}})`
}

/**
 * How many bytes a route's response body holds: its text as UTF-8, or its bytes.
 *
 * @example routeBodyBytes({ body: 'héllo' }) // 6
 */
export function routeBodyBytes(answer: Exclude<RouteAnswerRecord, { abort: AbortReason }>): number {
  if (answer.base64 !== undefined) return Buffer.byteLength(answer.base64, 'base64')
  return Buffer.byteLength(answer.body ?? '', 'utf8')
}

/**
 * The regular expression source of a glob of the whole address: `**` matches any run of characters, `*` any run without
 * a `/`, and every other character itself.
 *
 * @example new RegExp(globSource('https://example.com/api/**')).test('https://example.com/api/tasks/7') // true
 */
export function globSource(glob: string): string {
  let source = '^'
  for (let index = 0; index < glob.length; index += 1) {
    const character = glob[index] ?? ''
    if (character !== '*') {
      source += character.replace(/[\\^$.|?+()[\]{}/-]/g, '\\$&')
      continue
    }
    const deep = glob[index + 1] === '*'
    while (glob[index + 1] === '*') index += 1
    source += deep ? '.*' : '[^/]*'
  }
  return `${source}$`
}

/**
 * Whether a route's pattern matches an address by the rules of Retest's own drivers: a glob the whole address, a regular
 * expression anywhere in it, and a URL pattern, which only the Playwright driver is given, by its parts.
 *
 * @example routeMatches({ pattern: '/tasks/\\d+$', flags: '' }, 'http://127.0.0.1:4173/api/tasks/7') // true
 */
export function routeMatches(pattern: RoutePattern, url: string): boolean {
  if (typeof pattern === 'string') return new RegExp(globSource(pattern)).test(url)
  if ('urlPattern' in pattern) return new URLPattern(pattern.urlPattern).test(url)
  return new RegExp(pattern.pattern, pattern.flags).test(url)
}

/**
 * Whether two patterns are the same, as `unroute` compares them: the same glob, the same source and flags, or a URL
 * pattern with the same parts.
 *
 * @example samePattern({ pattern: 'a', flags: 'g' }, { pattern: 'a', flags: 'g' }) // true
 */
export function samePattern(first: RoutePattern, second: RoutePattern): boolean {
  if (typeof first === 'string' || typeof second === 'string') return first === second
  if ('urlPattern' in first || 'urlPattern' in second) {
    if (!('urlPattern' in first) || !('urlPattern' in second)) return false
    return urlPatternPartNames.every((name) => first.urlPattern[name] === second.urlPattern[name])
  }
  return first.pattern === second.pattern && first.flags === second.flags
}
