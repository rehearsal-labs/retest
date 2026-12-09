import type { PageCheck, PageCheckRecord, PageLook } from '../protocol/locator-checks.ts'
import type { SentMatch, SentRequest } from '../protocol/sent-requests.ts'
import { playwrightPatternProblem, playwrightRouteMatches } from '../driver/playwright/network-patterns.ts'
import { pageCheck } from '../protocol/locator-checks.ts'
import { describeTextMatch, patternMatches, patternProblem } from '../protocol/locator.ts'
import { isPlainObject, jsonOf } from '../protocol/schema.ts'
import { sentBodyLimit } from '../protocol/sent-requests.ts'
import { quoteText } from '../protocol/text.ts'

// `toHaveSent`'s rule, on the requests a look carries, redacted, so a secret matches by its placeholder and shows as
// one. It lives beside the driver's glob rules, which a module of the protocol does not import.

/** The rule a page check is judged by in both processes: `toHaveSent`'s here, the address's and the title's in the protocol. */
export function pageCheckOf(record: PageCheckRecord): PageCheck {
  if (record.matcher !== 'toHaveSent') return pageCheck(record)
  const { request: match } = record
  const negated = record.not === true
  const who = record.scope === 'context' ? "the context's pages" : 'the page'
  const problem = sentMatchProblem(match)
  return {
    matcher: negated ? 'not.toHaveSent' : 'toHaveSent',
    expected: describeSent(match),
    comparison: `each request ${who} sent since it opened, every part named matching; the query, the headers and an object body as a part match`,
    passes: (look) => problem === undefined && sentHolds(match, look) === !negated,
    actual: (look) => (look.requests === undefined ? null : `${matchingRequests(match, look).length} matching`),
    mismatch: (look) => problem ?? sentMismatch(match, negated && sentHolds(match, look) === true, look, who),
  }
}

/**
 * Why a match cannot be judged, with what to pass instead: an empty url, method or status, a url with a query, a glob
 * or a pattern that cannot be read, or an object body that is not JSON.
 */
export function sentMatchProblem({ url, body, method, status }: SentMatch): string | undefined {
  if (url === '') return "its url is empty. Pass a path such as '/api/tasks', a glob or a RegExp."
  if (typeof url === 'string' && url.includes('?')) return "its url holds a query. Pass the url without it, and the query as query: { page: '2' }."
  const empty = method?.length === 0 ? "method is an empty list. Pass a method such as 'POST'" : status?.length === 0 ? 'status is an empty list. Pass a status such as 201' : undefined
  if (empty !== undefined) return `its ${empty}, or leave it out.`
  const urlProblem = typeof url === 'string' ? playwrightPatternProblem(globOf(url)) : patternProblem(url)
  if (urlProblem !== undefined || body === undefined) return urlProblem
  if ('pattern' in body) return patternProblem(body.pattern)
  return 'json' in body && jsonOf(body.json) === undefined ? 'its body object is not JSON. Pass an object of plain values, a string or a RegExp.' : undefined
}

// What a look holds for the rule: the requests, and the app's base URL a glob is read against.
type SentLook = Pick<PageLook, 'requests' | 'baseUrl'>

// The requests of a look that meet every part `match` names.
function matchingRequests(match: SentMatch, look: SentLook): SentRequest[] {
  return (look.requests ?? []).filter((request) => unmetParts(match, request, look.baseUrl).length === 0)
}

/** How many requests of a look meet every part `match` names. */
export function sentMatchCount(match: SentMatch, look: SentLook): number {
  return matchingRequests(match, look).length
}

/**
 * Whether a look already decides the check: more matches than `times` never fall, and a negation judges the requests
 * sent so far, once a request it may match by its answer's status or headers has its answer.
 */
export function sentDecided(match: SentMatch, negated: boolean, look: SentLook): boolean {
  if (!negated) return match.times !== undefined && matchingRequests(match, look).length > match.times
  const inFlight = (request: SentRequest): boolean => request.status === undefined && request.failed === undefined && unmetParts(match, request, look.baseUrl).every((part) => part === 'status' || part === 'headers')
  return (match.status === undefined && match.headers === undefined) || sentHolds(match, look) === true || !(look.requests ?? []).some(inFlight)
}

// Whether the count of matching requests is the one asked for, or undefined while the look holds no requests.
function sentHolds(match: SentMatch, look: SentLook): boolean | undefined {
  if (look.requests === undefined) return undefined
  const count = matchingRequests(match, look).length
  return match.times === undefined ? count > 0 : count === match.times
}

// A match as a message writes it, such as `POST /api/cart, answered 201`.
function describeSent(match: SentMatch, counted = true): string {
  const { body, times } = match
  return [
    `${match.method?.map((method) => method.toUpperCase()).join(' or ') ?? 'any method'} ${typeof match.url === 'string' ? match.url : describeTextMatch(match.url)}`,
    ...(match.query === undefined ? [] : [`query ${JSON.stringify(match.query)}`]),
    ...(match.headers === undefined ? [] : [`headers ${JSON.stringify(match.headers)}`]),
    ...(body === undefined ? [] : [`body ${'json' in body ? body.json : 'text' in body ? quoteText(body.text) : describeTextMatch(body.pattern)}`]),
    ...(match.status === undefined ? [] : [`answered ${match.status.join(' or ')}`]),
    ...(times === undefined || !counted ? [] : [`${times} ${times === 1 ? 'time' : 'times'}`]),
  ].join(', ')
}

// Why a look misses: how many requests matched, or else the three closest to the match, one a line.
function sentMismatch(match: SentMatch, negated: boolean, look: SentLook, who: string): string {
  const matched = matchingRequests(match, look)
  const lines = (requests: readonly SentRequest[]): string => requests.slice(0, 3).map((request) => `\n  ${describeRequest(request, match, look.baseUrl)}`).join('')
  if (negated || matched.length > 0) return `${matched.length} ${matched.length === 1 ? 'request' : 'requests'} matched ${describeSent(match, false)}, expected ${!negated ? match.times : match.times === undefined ? 'none' : `any count but ${match.times}`}.${lines(matched)}`
  const ranked = (look.requests ?? []).map((request) => ({ request, unmet: unmetParts(match, request, look.baseUrl).length, near: sharedStart(request.url, match.url) }))
  const closest = ranked.sort((first, second) => first.unmet - second.unmet || second.near - first.near).map(({ request }) => request)
  return `No request matched ${describeSent(match)}.${closest.length === 0 ? ` ${who.replace(/^t/, 'T')} sent no request.` : `\n${who.replace(/^t/, 'T')} sent these, closest first:${lines(closest)}`}`
}

// A request as a miss lists it: its method, its path and query, or its whole address on another origin, the headers the
// match names, its body and its answer.
function describeRequest(request: SentRequest, match: SentMatch, baseUrl: string | undefined): string {
  const address = URL.parse(request.url)
  const where = address === null || address.origin !== URL.parse(baseUrl ?? '')?.origin ? request.url : request.url.slice(address.origin.length)
  const header = (name: string, value = request.headers[name.toLowerCase()]): string => `, header ${name} ${value === undefined ? 'absent' : quoteText(value)}`
  const body = request.body === undefined ? '' : `, body ${request.body.length > sentBodyLimit ? 'cut at 64 KB ' : ''}${quoteText(request.body)}`
  const answer = request.status !== undefined ? `answered ${request.status}` : request.failed === undefined ? 'no answer yet' : `failed: ${request.failed}`
  return `${request.method} ${where}${Object.keys(match.headers ?? {}).map((name) => header(name)).join('')}${body}, ${answer}`
}

// How many characters of a request's path the match's path shares from the start, so a misspelt path finds its request.
function sharedStart(url: string, wanted: SentMatch['url']): number {
  const [path, asked] = [URL.parse(url)?.pathname ?? url, typeof wanted === 'string' ? wanted : wanted.pattern]
  let index = 0
  while (index < path.length && path[index] === asked[index]) index += 1
  return index
}

// The parts of a request a match names and the request does not meet.
function unmetParts(match: SentMatch, request: SentRequest, baseUrl: string | undefined): string[] {
  const query = URL.parse(request.url)?.searchParams
  const checks: [string, boolean][] = [
    ['method', match.method === undefined || match.method.some((method) => method.toUpperCase() === request.method.toUpperCase())],
    ['url', urlMatches(match.url, request.url, baseUrl)],
    ['query', Object.entries(match.query ?? {}).every(([name, value]) => query?.getAll(name).includes(value) === true)],
    ['headers', Object.entries(match.headers ?? {}).every(([name, value]) => request.headers[name.toLowerCase()] === value)],
    ['body', match.body === undefined || bodyMatches(match.body, request.body)],
    ['status', match.status === undefined || (request.status !== undefined && match.status.includes(request.status))],
  ]
  return checks.filter(([, met]) => !met).map(([part]) => part)
}

// A string that starts with `/` is matched with the request's path on any origin, and any other string with its origin
// and path, a glob by Playwright's rules as `page.route()` reads it. The query is `query`'s to check. A plain path is
// compared as a URL reads it, and a pattern is searched for in the whole address. A secret's placeholder is plain text,
// never a glob's braces.
function urlMatches(url: SentMatch['url'], sent: string, baseUrl: string | undefined): boolean {
  if (typeof url !== 'string') return playwrightRouteMatches(url, sent, baseUrl)
  const address = URL.parse(sent)
  const path = url.startsWith('/')
  if (address === null) return false
  if (path && !/[*{}\\]/.test(url.replaceAll(placeholders, ''))) return address.pathname === URL.parse(url, sent)?.pathname
  return playwrightRouteMatches(globOf(url), path ? address.pathname : `${address.origin}${address.pathname}`, path ? undefined : baseUrl)
}

const placeholders = /\{\{[^{}]+\}\}/g
const pathEncoded = /[\x00-\x20"<>`\x7f-\u{10ffff}]/gu
const placeholderEncoded = /[\x00-\x20"#<>?`{}\x7f-\u{10ffff}]/gu
const encodePath = (text: string): string => text.replaceAll(pathEncoded, (character) => encodeURIComponent(character))
const encodePlaceholder = (placeholder: string): string => placeholder.replaceAll(placeholderEncoded, (character) => encodeURIComponent(character))

function globOf(url: string): string {
  const withPlaceholders = url.replaceAll(placeholders, encodePlaceholder)
  if (withPlaceholders.startsWith('/') || withPlaceholders.startsWith('*')) return encodePath(withPlaceholders)
  const scheme = withPlaceholders.indexOf('://')
  if (scheme === -1) return encodePath(withPlaceholders)
  const slash = withPlaceholders.indexOf('/', scheme + 3)
  return slash === -1 ? withPlaceholders : `${withPlaceholders.slice(0, slash)}${encodePath(withPlaceholders.slice(slash))}`
}

function bodyMatches(body: NonNullable<SentMatch['body']>, sent: string | undefined): boolean {
  if (sent === undefined) return false
  if ('text' in body) return sent === body.text
  if ('pattern' in body) return patternMatches(sent, body.pattern)
  return holds(jsonOf(sent), jsonOf(body.json))
}

// Whether a value holds what is expected of it: every key of an object, at any depth, and a list item by item.
function holds(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((item, index) => holds(actual[index], item))
  if (isPlainObject(expected)) return isPlainObject(actual) && Object.entries(expected).every(([key, value]) => key in actual && holds(actual[key], value))
  return Object.is(actual, expected)
}
