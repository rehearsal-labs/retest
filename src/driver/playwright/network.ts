import type { MadeUpDocument, NewPageOptions, ProxyOptions, RequestResult, WebEngine, WriteRequest } from '../contract.ts'
import type { RouteRefusal, RouteRemoval } from '../routes.ts'
import type { DiagnosticCollection, DiagnosticSink } from '../../diagnostics/observations.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { RouteAnswerRecord, RoutePattern, RouteScope } from '../../protocol/routes.ts'
import type { Browser, BrowserContext, BrowserContextOptions, Page, Request } from './library.ts'
import type { RouteMark } from './network-routes.ts'
import type { PageSession } from './session.ts'
import { BrowserError } from '../browser-error.ts'
import { isTokenSegment } from '../../diagnostics/sanitize.ts'
import { withoutCredentials } from '../../protocol/url.ts'
import { Call } from './call.ts'
import { connectionEnded, failureFromPlaywright } from './errors.ts'
import { documentsOf, frameOf } from './network-documents.ts'
import { PlaywrightRecords } from './network-records.ts'
import { RouteTable } from './network-routes.ts'
import { notSupported, undeclared } from '../capabilities.ts'
import { playwrightCapabilities } from './capabilities.ts'

// The network: made-up responses (routes), the proxy, and the console and network records, on Chromium,
// Firefox and WebKit. Each page's routes and records are kept here, by the Playwright page, and reached through the page
// class. network-routes.ts answers the routes and keeps which documents a route served; network-records.ts collects the
// records from Playwright's events. It also holds the routes of a browser context, which answer every page of it, its
// popups' first documents included, and Playwright's own pattern rules (network-patterns.ts).
//
// The proxy is a setting of the page's own browser context, so every request of the page and of its frames and workers
// goes through it, and Retest never signs in to one: a proxy's user name and password are never passed. Playwright's
// loopback rule holds: on Chromium, a loopback address goes through the proxy unless `bypass` names one.

/** The routes of each page, made with its first change. */
const pageRoutes = new WeakMap<Page, RouteTable>()

/** The routes of each browser context, made with their first change. */
const contextRoutes = new WeakMap<BrowserContext, ContextRoutes>()

/**
 * A browser context's routes, once it has had one: the table, and who hears of a request its route's answer the browser
 * refused, by the page each listens for, the first page set up first.
 */
type ContextRoutes = {
  readonly table: RouteTable
  readonly listeners: { readonly page: Page; readonly listener: (refusal: RouteRefusal) => void }[]
}

const changeCommand = 'change the routes'

// The proxy setting of each open context of a WebKit browser on Windows, by the browser: see `networkRefusal`.
const windowsWebKitProxies = new WeakMap<Browser, Map<BrowserContext, string>>()

/**
 * Why a page cannot open with these network options, or undefined when it can, as measured on GitHub's machines.
 * On macOS, Playwright's WebKit puts a new page's proxy in place only after the page's first requests have gone, through
 * the proxy of a page before it or around any proxy, so a proxy is refused there by name. On Windows, it keeps one proxy
 * for its whole browser, the one of the context set up last, so a page whose proxy differs from that of a page already
 * open in the same WebKit browser is refused by name. No page's requests go around its own proxy, or through one it
 * never asked for.
 */
export function networkRefusal(options: NewPageOptions, where: { readonly engine: WebEngine; readonly browser: Browser }, platform: NodeJS.Platform = process.platform): Failure | undefined {
  if (where.engine !== 'webkit') return undefined
  const declared = playwrightCapabilities('webkit', platform)
  if (options.proxy !== undefined) {
    const lacking = undeclared(declared, ['proxy'])
    if (lacking !== undefined) return { ...lacking, details: { ...lacking.details, platform } }
  }
  if (platform !== 'win32') return undefined
  const asked = proxyKey(options.proxy)
  const other = [...(windowsWebKitProxies.get(where.browser)?.values() ?? [])].find((setting) => setting !== asked)
  if (other === undefined) return undefined
  return notSupported(declared, {
    capability: 'proxy',
    cannot: `open this page ${describeProxyKey(asked)} on Windows, where WebKit sends every page of one browser through the same proxy, and a page of this browser is open ${describeProxyKey(other)}`,
    instead: 'Open this page in a browser of its own, or give every WebKit target on Windows the same proxy.',
    details: { platform },
  })
}

/**
 * Keeps the proxy setting of a page's context while it is open, for the refusal above. Only a WebKit browser on Windows
 * needs it; a context is followed once, however many of its pages, popups among them, are set up.
 */
export function followProxy(context: BrowserContext, proxy: ProxyOptions | undefined): void {
  const browser = context.browser()
  if (browser === null || browser.browserType().name() !== 'webkit' || process.platform !== 'win32') return
  const open = windowsWebKitProxies.get(browser) ?? new Map<BrowserContext, string>()
  windowsWebKitProxies.set(browser, open)
  if (open.has(context)) return
  open.set(context, proxyKey(proxy))
  context.on('close', () => open.delete(context))
}

// A proxy setting as WebKit takes it: its server and its bypass rules, without Chrome's loopback words, which WebKit
// reads as no host at all.
function proxyKey(proxy: ProxyOptions | undefined): string {
  return proxy === undefined ? '' : `${proxy.server} ${proxy.bypass.filter((rule) => !rule.trim().startsWith('<')).join(',')}`
}

function describeProxyKey(key: string): string {
  if (key === '') return 'with no proxy'
  const [server = ''] = key.split(' ')
  return `through the proxy ${withoutCredentials(server)}`
}

/**
 * What the page's new browser context is given for its network: its proxy's server, and the bypass rules as Playwright
 * takes them, one text with commas. Playwright's loopback rule holds: Chromium sends a loopback address through
 * the proxy unless a rule names a loopback host, and Firefox and WebKit send it through.
 *
 * @example networkContextOptions({ proxy: { server: 'http://127.0.0.1:8080', bypass: ['<-loopback>'] } }) // { proxy: { server: 'http://127.0.0.1:8080', bypass: '<-loopback>' } }
 */
export function networkContextOptions(options: NewPageOptions): Pick<BrowserContextOptions, 'proxy'> {
  const { proxy } = options
  if (proxy === undefined) return {}
  return { proxy: proxy.bypass.length === 0 ? { server: proxy.server } : { server: proxy.server, bypass: proxy.bypass.join(',') } }
}

/**
 * `page.route()` or `context.route()`: adds a route of the page, or of its browser context, which answers every request
 * there whose address `pattern` matches by Playwright's rules with `answer` from then on, before every route added
 * earlier there, and a page's before its context's, within `timeoutMs`. Sends no input. A route of the context answers
 * every page of it, its popups' first documents included, and Playwright then answers no request of the context from the
 * browser's cache, as it does for any context that routes.
 */
export function addRouteIn(session: PageSession, scope: RouteScope, pattern: RoutePattern, answer: RouteAnswerRecord, timeoutMs: number, method?: string): Promise<RequestResult> {
  const refused = routeRefusal(session, answer, scope)
  if (refused !== undefined) return Promise.resolve({ ok: false, failure: refused })
  return changeRoutes(session, timeoutMs, (bound) => {
    // The context's documents are followed from before its first route holds a request, so none a route served goes
    // unmarked (network-documents.ts).
    documentsOf(session.context, session.onListenerError).routed()
    return tableOf(session, scope).add(pattern, answer, bound, method)
  })
}

// The statuses a browser follows to the address a `Location` header names.
const redirectStatuses: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

/**
 * Why this engine cannot give a route's answer, or undefined when it can. Playwright's WebKit never follows a made-up
 * redirect: the request it answers waits for good, whether a fetch or a navigation asked for it. Such a route is
 * refused by name, before it is added, so no request is left waiting in silence.
 *
 * @example routeRefusal(webKitSession, { status: 302, headers: { location: '/next' } })?.class // 'unsupported'
 */
function routeRefusal(session: Pick<PageSession, 'engine'>, answer: RouteAnswerRecord, scope: RouteScope = 'page'): Failure | undefined {
  if (session.engine !== 'webkit' || 'abort' in answer || !redirectStatuses.has(answer.status ?? 200)) return undefined
  if (!Object.keys(answer.headers ?? {}).some((name) => name.toLowerCase() === 'location')) return undefined
  return notSupported(playwrightCapabilities('webkit'), {
    capability: 'routes',
    cannot: `answer ${scope}.route() with a made-up redirect: Playwright's WebKit never follows a made-up ${answer.status} and leaves the request waiting`,
    instead: 'Answer with the page the redirect leads to, or run this test on Chromium or Firefox.',
  })
}

/**
 * `unroute()` or `unrouteAll()` of the page or of its browser context: takes away every route there added with
 * `pattern`, or every one when `pattern` is undefined, within `timeoutMs`, and says how many went.
 */
export function removeRoutesIn(session: PageSession, scope: RouteScope, pattern: RoutePattern | undefined, timeoutMs: number): Promise<RouteRemoval> {
  return changeRoutes(session, timeoutMs, (bound) => tableOf(session, scope).remove(pattern, bound))
}

/**
 * For verify: tells of each same-site POST, PUT, PATCH or DELETE fetch or XHR the page sends, whether a route of the
 * test answered it once routed, and its response status once known. A redirect's later hops are the same request, and
 * are not told again.
 */
export function onWriteRequest(session: PageSession, listener: (sent: WriteRequest, routed: () => boolean, status?: () => number | undefined) => void): () => void {
  const heard = (request: Request): void => {
    const sent = writeOf(request)
    if (sent !== undefined && request.redirectedFrom() === null && sameSiteApi(sent.origin, session.page.url())) {
      listener(sent, () => markOf(session.page, session.context, request) !== undefined, () => request.existingResponse()?.status())
    }
  }
  session.page.on('request', heard)
  return () => void session.page.off('request', heard)
}

/**
 * For verify's network-fail mutant: a route of the page's browser context, under every route of the test, answers fetch
 * or XHR requests of this page like `failed`, whatever the query, with status 500 and the mutant's JSON while `fails`
 * says so (fulfilling only `failed.occurrence` when set). The failed request never reaches the app; any other goes on.
 */
export function failRequests(session: PageSession, failed: WriteRequest, fails: (count?: number) => boolean, timeoutMs: number): Promise<RequestResult> {
  const like = (sent: WriteRequest | undefined): boolean => sent?.method === failed.method && sent.origin === failed.origin && sent.path === failed.path
  let count = 0
  return changeRoutes(session, timeoutMs, async (bound) => {
    await bound(session.context.route((url) => url.origin === failed.origin, (route, request) => {
      if (!like(writeOf(request)) || frameOf(request)?.page() !== session.page || !fails(count + 1)) return route.fallback()
      count += 1
      if (failed.occurrence !== undefined && count !== failed.occurrence) return route.fallback()
      return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"retest-mutant"}' })
    }))
    return { ok: true as const }
  })
}

const uuidSegment = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const hexIdSegment = /^(?=.*\d)(?=.*[a-f])[0-9a-f]{8,}$/i
const plainWordSegment = /^[a-z]+(?:[-_][a-z]+)*$/
const multiPartPublicSuffixes: ReadonlySet<string> = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'co.jp', 'ne.jp', 'or.jp', 'co.za', 'co.in', 'co.kr',
  'com.br', 'com.cn', 'com.hk', 'com.mx', 'com.sg', 'com.tw',
])

/**
 * Whether a URL path segment looks like a record id or token rather than a static REST resource name.
 * Preserves numeric, UUID, JWT, hex and opaque token normalization without collapsing plain hyphenated words.
 */
export function isIdSegment(segment: string): boolean {
  if (/^\d+$/.test(segment) || uuidSegment.test(segment) || hexIdSegment.test(segment)) return true
  return isTokenSegment(segment) && !plainWordSegment.test(segment)
}

/**
 * Whether a request origin belongs to the same site as `pageUrl`: same origin, same host on another port (such as
 * `localhost:3000` -> `localhost:4000`), or sibling subdomains sharing a registrable domain (`app.example.com` ->
 * `api.example.com`).
 */
export function sameSiteApi(sentOrigin: string, pageUrl: string): boolean {
  const sent = URL.parse(sentOrigin)
  const page = URL.parse(pageUrl)
  if (sent === null || page === null) return false
  if (sent.origin !== 'null' && sent.origin === page.origin) return true
  if (sent.hostname !== '' && sent.hostname === page.hostname) return true
  const sentSite = siteOf(sent.hostname)
  return sentSite !== undefined && sentSite === siteOf(page.hostname)
}

function siteOf(host: string): string | undefined {
  if (host === '' || host.startsWith('[') || /^\d+(?:\.\d+){3}$/.test(host)) return undefined
  const labels = host.replace(/\.$/, '').split('.')
  if (labels.length < 2) return undefined
  const lastTwo = labels.slice(-2).join('.')
  if (multiPartPublicSuffixes.has(lastTwo)) return labels.length >= 3 ? labels.slice(-3).join('.') : undefined
  return lastTwo
}

// A request that may write, by its method, origin and path, each id in the path written `:id` so the record the first
// run made matches the one a later run makes (`isIdSegment`).
function writeOf(request: Request): WriteRequest | undefined {
  const address = URL.parse(request.url())
  if (address === null || !['fetch', 'xhr'].includes(request.resourceType()) || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method())) return undefined
  return { method: request.method(), origin: address.origin, path: address.pathname.split('/').map((segment) => (isIdSegment(segment) ? ':id' : segment)).join('/') }
}

/**
 * Tells of each request of the page a route matched whose answer the browser refused, which the page failed in its
 * place: a route of the page, or of its context. A request of its context whose page Playwright cannot name is told to
 * the context's first page that listens.
 */
export function onRouteRefused(session: PageSession, listener: (refusal: RouteRefusal) => void): () => void {
  const stopPage = (pageRoutes.get(session.page) ?? pageTable(session)).onRefused(({ refusal }) => listener(refusal))
  const context = contextOf(session)
  const entry = { page: session.page, listener }
  context.listeners.push(entry)
  return () => {
    stopPage()
    const index = context.listeners.indexOf(entry)
    if (index !== -1) context.listeners.splice(index, 1)
  }
}

/**
 * What the page's routes made up, for the runner's must-check rule (R2): the route that answered the document its main
 * frame shows now, with the document's address, and how many documents, and responses of any kind, its context's routes
 * answered (network-documents.ts).
 */
export function madeUpDocumentsOf(session: Pick<PageSession, 'page' | 'context' | 'onListenerError'>): { readonly route: () => MadeUpDocument | undefined; readonly documents: () => number; readonly responses: () => number } {
  const documents = documentsOf(session.context, session.onListenerError)
  return { route: () => documents.mainDocumentRoute(session.page), documents: () => documents.servedDocuments, responses: () => documents.servedResponses }
}

// What a route did to a request: a route of its page first, as Playwright asks them first, then one of its context.
function markOf(page: Page, context: BrowserContext, request: Request): RouteMark | undefined {
  return pageRoutes.get(page)?.markOf(request) ?? contextRoutes.get(context)?.table.markOf(request)
}

/**
 * Starts collecting the page's console messages, runtime errors and network metadata into `sink`. Playwright's events
 * need nothing switched on, so capture starts at once, before the page's first navigation, and sends nothing to the
 * page. Rejects when the page is already gone.
 */
export function collectDiagnostics(session: PageSession, sink: DiagnosticSink, _timeoutMs: number): Promise<DiagnosticCollection> {
  const lost = session.lost()
  if (lost !== undefined) return Promise.reject(new BrowserError(connectionEnded('collect diagnostics', false, lost)))
  // The routes may come after capture starts, so each hop asks for them as it ends.
  return Promise.resolve(new PlaywrightRecords({ session, sink, markOf: (request) => markOf(session.page, session.context, request) }))
}

// The errors each engine gives a navigation its proxy failed, rather than the site. WebKit names the proxy on Linux; on
// Windows it says only that it could not connect to the server, which with a proxy set is the proxy it could not reach,
// or the tunnel the proxy could not open, unless the address goes around the proxy.
const proxyErrors: Readonly<Record<PageSession['engine'], RegExp>> = {
  chromium: /^net::ERR_(?:PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|PROXY_AUTH_UNSUPPORTED|PROXY_CERTIFICATE_INVALID|NO_SUPPORTED_PROXIES)$/,
  firefox: /^NS_ERROR_(?:PROXY_CONNECTION_REFUSED|UNKNOWN_PROXY_HOST|PROXY_AUTHENTICATION_FAILED|PROXY_BAD_GATEWAY|PROXY_GATEWAY_TIMEOUT|UNKNOWN_PROXY_CONNECTION_REFUSED)$/,
  webkit: /proxy|^Could not connect to server$/i,
}

/**
 * A `goto` through the page's proxy, whose proxy failed rather than the site: a problem of the setup, not of the app, so
 * it fails as `setup_failed`, naming the proxy. Any other answer is the one `goto` gave.
 *
 * @example throughProxy(session, { ok: false, failure: { class: 'not_actionable', message: '…', details: { url, errorText: 'net::ERR_PROXY_CONNECTION_FAILED' } } }).failure.class // 'setup_failed'
 */
export function throughProxy(session: PageSession, result: CommandResult): CommandResult {
  const proxy = session.proxy
  if (proxy === undefined || result.ok || result.failure.class !== 'not_actionable') return result
  const errorText = result.failure.details?.['errorText']
  const url = result.failure.details?.['url']
  if (typeof errorText !== 'string' || typeof url !== 'string' || !proxyErrors[session.engine].test(errorText) || goesAround(url, proxy)) return result
  return { ok: false, failure: proxyFailure(proxy, url, errorText) }
}

/**
 * Whether an address goes around the proxy by its bypass rules: its host is named, or ends with a name given as
 * `.example.com` or `*.example.com`. Loopback addresses go through, by Playwright's rule.
 *
 * @example goesAround('http://localhost:4173/', { server: 'http://127.0.0.1:8080', bypass: ['<-loopback>', 'localhost'] }) // true
 */
function goesAround(url: string, proxy: ProxyOptions): boolean {
  const host = URL.parse(url)?.hostname.toLowerCase()
  if (host === undefined) return false
  return proxy.bypass.some((rule) => {
    const name = rule.trim().toLowerCase().replace(/^\*/, '')
    return name !== '' && !name.startsWith('<') && (name.startsWith('.') ? host.endsWith(name) || host === name.slice(1) : host === name)
  })
}

// A failure names the proxy by its address alone, never with a user name or password a host put into it.
function proxyFailure(proxy: ProxyOptions, url: string, errorText: string): Failure {
  const server = withoutCredentials(proxy.server)
  return {
    class: 'setup_failed',
    message: `Could not open ${url} through the proxy ${server}: ${errorText.replace(/\.$/, '')}. The proxy failed, not the app.`,
    details: { url, errorText, proxy: server },
  }
}

function tableOf(session: PageSession, scope: RouteScope): RouteTable {
  return scope === 'page' ? (pageRoutes.get(session.page) ?? pageTable(session)) : contextOf(session).table
}

function pageTable(session: PageSession): RouteTable {
  const made = new RouteTable({ interceptor: session.page, scope: 'page', baseUrl: session.baseUrl, onListenerError: session.onListenerError, onAnswered: servedTo(session) })
  pageRoutes.set(session.page, made)
  return made
}

// A table tells the context's documents of each request a route answered with a response, the fact behind every made-up
// document (network-documents.ts).
function servedTo(session: PageSession): (request: Request, mark: RouteMark) => void {
  const documents = documentsOf(session.context, session.onListenerError)
  return (request, mark) => {
    if (mark.status !== undefined) documents.served(request, mark.route)
  }
}

// A context's routes, made the first time a page of it asks. A refused answer is told to the page that made the request.
function contextOf(session: PageSession): ContextRoutes {
  const known = contextRoutes.get(session.context)
  if (known !== undefined) return known
  const listeners: ContextRoutes['listeners'] = []
  const table = new RouteTable({ interceptor: session.context, scope: 'context', baseUrl: session.baseUrl, onListenerError: session.onListenerError, onAnswered: servedTo(session) })
  const tell = (page: Page | undefined, refusal: RouteRefusal): void => {
    const told = listeners.filter((each) => each.page === page)
    for (const { listener } of told.length === 0 ? listeners.slice(0, 1) : told) listener(refusal)
  }
  table.onRefused(({ refusal, request }) => tell(frameOf(request)?.page(), refusal))
  const made = { table, listeners }
  contextRoutes.set(session.context, made)
  return made
}

// A change to the routes is no command of the test's page: it sends no input, waits for no element, and a page that is
// gone answers as for a look.
async function changeRoutes<T extends RequestResult | RouteRemoval>(session: PageSession, timeoutMs: number, change: (bound: <V>(work: Promise<V>) => Promise<V>) => Promise<T>): Promise<T | { ok: false; failure: Failure }> {
  const lost = session.lost()
  if (lost !== undefined) return { ok: false, failure: connectionEnded(changeCommand, false, lost) }
  const call = new Call({ timeoutMs })
  try {
    return await change((work) => call.within(work))
  } catch (error) {
    return { ok: false, failure: failureFromPlaywright(error, { command: changeCommand, timeoutMs, inputSent: false, lost: session.lost() }) }
  }
}
