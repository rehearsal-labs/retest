import type { NewPageOptions, ProxyOptions, RequestResult } from '../../browser/contract.ts'
import type { RouteRefusal, RouteRemoval } from '../../browser/routes.ts'
import type { DiagnosticCollection, DiagnosticSink } from '../../diagnostics/observations.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { RouteAnswerRecord, RoutePattern } from '../../protocol/routes.ts'
import type { BrowserContextOptions, Page } from './library.ts'
import type { MadeUpDocument } from './network-routes.ts'
import type { PageSession } from './session.ts'
import { BrowserError } from '../../browser/browser-error.ts'
import { Call } from './call.ts'
import { connectionEnded, failureFromPlaywright } from './errors.ts'
import { PlaywrightRecords } from './network-records.ts'
import { PageRoutes } from './network-routes.ts'

export type { MadeUpDocument } from './network-routes.ts'

// Lane B4, the network: made-up responses (routes), the proxy, and the console and network records, on Chromium,
// Firefox and WebKit. Each page's routes and records are kept here, by the Playwright page, and reached through the page
// class. network-routes.ts answers the routes and keeps which documents a route served; network-records.ts collects the
// records from Playwright's events.
//
// The proxy is a setting of the page's own browser context, so every request of the page and of its frames and workers
// goes through it, and Retest never signs in to one: a proxy's user name and password are never passed. Playwright's
// loopback rule holds (C-080): on Chromium, a loopback address goes through the proxy unless `bypass` names one.

/** The routes of each page, made with its first change. */
const pageRoutes = new WeakMap<Page, PageRoutes>()

const changeCommand = 'change the routes'

/** Why a page cannot open with these options on this lane, or undefined when it can. Every option of this lane is built. */
export function networkRefusal(_options: NewPageOptions): Failure | undefined {
  return undefined
}

/**
 * What the page's new browser context is given for this lane: its proxy's server, and the bypass rules as Playwright
 * takes them, one text with commas.
 *
 * @example networkContextOptions({ proxy: { server: 'http://127.0.0.1:8080', bypass: ['<-loopback>'] } }) // { proxy: { server: 'http://127.0.0.1:8080', bypass: '<-loopback>' } }
 */
export function networkContextOptions(options: NewPageOptions): Pick<BrowserContextOptions, 'proxy'> {
  const { proxy } = options
  if (proxy === undefined) return {}
  return { proxy: proxy.bypass.length === 0 ? { server: proxy.server } : { server: proxy.server, bypass: proxy.bypass.join(',') } }
}

/**
 * `page.route()`: adds a route, which answers every request of the page whose address `pattern` matches with `answer`
 * from then on, before every route added earlier, within `timeoutMs`. Sends no input.
 */
export function addRoute(session: PageSession, pattern: RoutePattern, answer: RouteAnswerRecord, timeoutMs: number): Promise<RequestResult> {
  const refused = routeRefusal(session, answer)
  if (refused !== undefined) return Promise.resolve({ ok: false, failure: refused })
  return changeRoutes(session, timeoutMs, (routes, bound) => routes.add(pattern, answer, bound))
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
export function routeRefusal(session: Pick<PageSession, 'engine'>, answer: RouteAnswerRecord): Failure | undefined {
  if (session.engine !== 'webkit' || 'abort' in answer || !redirectStatuses.has(answer.status ?? 200)) return undefined
  if (!Object.keys(answer.headers ?? {}).some((name) => name.toLowerCase() === 'location')) return undefined
  return {
    class: 'unsupported',
    message: `page.route() cannot answer with a redirect on WebKit: Playwright's WebKit never follows a made-up ${answer.status} and leaves the request waiting. Answer with the page the redirect leads to, or run this test on Chromium or Firefox.`,
    details: { capability: 'routes', driver: 'playwright', engine: 'webkit' },
  }
}

/** `page.unroute()`: takes away every route added with `pattern`, within `timeoutMs`, and says how many went. */
export function removeRoute(session: PageSession, pattern: RoutePattern, timeoutMs: number): Promise<RouteRemoval> {
  return changeRoutes(session, timeoutMs, (routes, bound) => routes.remove(pattern, bound))
}

/** Tells of each request a route matched whose answer the browser refused, which the page failed in its place. */
export function onRouteRefused(session: PageSession, listener: (refusal: RouteRefusal) => void): () => void {
  return routesOf(session).onRefused(listener)
}

/**
 * The documents the page shows now that a made-up response served, or whose code one served, for lane B6: a secret is
 * never typed into a page that a made-up response served (R1). Empty for a page that never had a route.
 */
export function madeUpDocuments(session: PageSession): readonly MadeUpDocument[] {
  return pageRoutes.get(session.page)?.madeUpDocuments() ?? []
}

/**
 * Starts collecting the page's console messages, runtime errors and network metadata into `sink`. Playwright's events
 * need nothing switched on, so capture starts at once, before the page's first navigation, and sends nothing to the
 * page. Rejects when the page is already gone.
 */
export function collectDiagnostics(session: PageSession, sink: DiagnosticSink, _timeoutMs: number): Promise<DiagnosticCollection> {
  const lost = session.lost()
  if (lost !== undefined) return Promise.reject(new BrowserError(connectionEnded('collect diagnostics', false, lost)))
  // The page's routes may come after capture starts, so each hop asks for them as it ends.
  return Promise.resolve(new PlaywrightRecords({ session, sink, markOf: (request) => pageRoutes.get(session.page)?.markOf(request) }))
}

// The errors each engine gives a navigation its proxy failed, rather than the site.
const proxyErrors: Readonly<Record<PageSession['engine'], RegExp>> = {
  chromium: /^net::ERR_(?:PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|PROXY_AUTH_UNSUPPORTED|PROXY_CERTIFICATE_INVALID|NO_SUPPORTED_PROXIES)$/,
  firefox: /^NS_ERROR_(?:PROXY_CONNECTION_REFUSED|UNKNOWN_PROXY_HOST|PROXY_AUTHENTICATION_FAILED|PROXY_BAD_GATEWAY|PROXY_GATEWAY_TIMEOUT|UNKNOWN_PROXY_CONNECTION_REFUSED)$/,
  webkit: /proxy/i,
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
  if (typeof errorText !== 'string' || typeof url !== 'string' || !proxyErrors[session.engine].test(errorText)) return result
  return { ok: false, failure: proxyFailure(proxy, url, errorText) }
}

function proxyFailure(proxy: ProxyOptions, url: string, errorText: string): Failure {
  return {
    class: 'setup_failed',
    message: `Could not open ${url} through the proxy ${proxy.server}: ${errorText}. The proxy failed, not the app.`,
    details: { url, errorText, proxy: proxy.server },
  }
}

function routesOf(session: PageSession): PageRoutes {
  const known = pageRoutes.get(session.page)
  if (known !== undefined) return known
  const made = new PageRoutes(session.page, session.onListenerError)
  pageRoutes.set(session.page, made)
  return made
}

// A change to the routes is no command of the test's page: it sends no input, waits for no element, and a page that is
// gone answers as for a look.
async function changeRoutes<T extends RequestResult | RouteRemoval>(session: PageSession, timeoutMs: number, change: (routes: PageRoutes, bound: <V>(work: Promise<V>) => Promise<V>) => Promise<T>): Promise<T | { ok: false; failure: Failure }> {
  const lost = session.lost()
  if (lost !== undefined) return { ok: false, failure: connectionEnded(changeCommand, false, lost) }
  const call = new Call({ timeoutMs })
  try {
    return await change(routesOf(session), (work) => call.within(work))
  } catch (error) {
    return { ok: false, failure: failureFromPlaywright(error, { command: changeCommand, timeoutMs, inputSent: false, lost: session.lost() }) }
  }
}
