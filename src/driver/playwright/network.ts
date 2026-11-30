import type { NewPageOptions, ProxyOptions, RequestResult, WebEngine } from '../../browser/contract.ts'
import type { RouteRefusal, RouteRemoval } from '../../browser/routes.ts'
import type { DiagnosticCollection, DiagnosticSink } from '../../diagnostics/observations.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { RouteAnswerRecord, RoutePattern } from '../../protocol/routes.ts'
import type { Browser, BrowserContext, BrowserContextOptions, Frame, Page } from './library.ts'
import type { MadeUpReader } from './network-documents.ts'
import type { PageSession } from './session.ts'
import { BrowserError } from '../../browser/browser-error.ts'
import { withoutCredentials } from '../../protocol/url.ts'
import { Call } from './call.ts'
import { connectionEnded, failureFromPlaywright } from './errors.ts'
import { documentsOf } from './network-documents.ts'
import { PlaywrightRecords } from './network-records.ts'
import { PageRoutes } from './network-routes.ts'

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

// The proxy setting of each open context of a WebKit browser on Windows, by the browser: see `networkRefusal`.
const windowsWebKitProxies = new WeakMap<Browser, Map<BrowserContext, string>>()

/**
 * Why a page cannot open with these options on this lane, or undefined when it can, as measured on GitHub's machines.
 * On macOS, Playwright's WebKit puts a new page's proxy in place only after the page's first requests have gone, through
 * the proxy of a page before it or around any proxy, so a proxy is refused there by name. On Windows, it keeps one proxy
 * for its whole browser, the one of the context set up last, so a page whose proxy differs from that of a page already
 * open in the same WebKit browser is refused by name. No page's requests go around its own proxy, or through one it
 * never asked for.
 */
export function networkRefusal(options: NewPageOptions, where: { readonly engine: WebEngine; readonly browser: Browser }, platform: NodeJS.Platform = process.platform): Failure | undefined {
  if (where.engine !== 'webkit') return undefined
  if (platform === 'darwin' && options.proxy !== undefined) {
    return {
      class: 'unsupported',
      message: `WebKit on macOS puts a page's proxy in place only after the page's first requests have gone, so they would go around ${withoutCredentials(options.proxy.server)}. Run this target on Chromium or Firefox, or on WebKit on Linux or Windows, or leave out its proxy.`,
      details: { capability: 'proxy', driver: 'playwright', engine: 'webkit', platform },
    }
  }
  if (platform !== 'win32') return undefined
  const asked = proxyKey(options.proxy)
  const other = [...(windowsWebKitProxies.get(where.browser)?.values() ?? [])].find((setting) => setting !== asked)
  if (other === undefined) return undefined
  return {
    class: 'unsupported',
    message: `WebKit on Windows sends every page of one browser through the same proxy, and a page of this browser is open ${describeProxyKey(other)}. Open this page ${describeProxyKey(asked)} in a browser of its own, or give every WebKit target on Windows the same proxy.`,
    details: { capability: 'proxy', driver: 'playwright', engine: 'webkit', platform },
  }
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
 * What the page's new browser context is given for this lane: its proxy's server, and the bypass rules as Playwright
 * takes them, one text with commas. Playwright's loopback rule holds (C-080): Chromium sends a loopback address through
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
 * The check lane B6 reads, as `PageSession.madeUpReader`, before it types a secret (R1, D117): the first document that
 * can read a field in the frame `field` and that a made-up response served, or that Retest cannot tell from one
 * (network-documents.ts). Undefined in a context that never had a route. The page is followed from this call on, so its
 * documents are known from its creation once its context has a route.
 */
export function madeUpReaderOf(page: Page, onListenerError: (error: unknown) => void): (field: Frame | undefined) => Promise<MadeUpReader | undefined> {
  const documents = documentsOf(page.context(), onListenerError)
  documents.follow(page)
  return (field) => documents.readerOf(page, field)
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
 * `.example.com` or `*.example.com`. Loopback addresses go through, by Playwright's rule (C-080).
 *
 * @example goesAround('http://localhost:4173/', { server: 'http://127.0.0.1:8080', bypass: ['<-loopback>', 'localhost'] }) // true
 */
export function goesAround(url: string, proxy: ProxyOptions): boolean {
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
