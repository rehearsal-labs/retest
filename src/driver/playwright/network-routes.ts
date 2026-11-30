import type { RequestResult } from '../../browser/contract.ts'
import type { RouteRefusal, RouteRemoval } from '../../browser/routes.ts'
import type { AbortReason, RouteAnswerRecord, RoutePattern, RouteScope } from '../../protocol/routes.ts'
import type { Frame, Page, Request, Route } from './library.ts'
import { Listeners } from '../../browser/listeners.ts'
import { describeRoutePattern, samePattern } from '../../protocol/routes.ts'
import { playwrightErrorText } from './errors.ts'
import { playwrightPatternProblem, playwrightRouteMatches } from './network-patterns.ts'

// Made-up responses on the Playwright driver, on Chromium, Firefox and WebKit: the routes of a page (lane B4), and of its
// browser context (lane D4, C-042), answered with Playwright's own `page.route` and `context.route`. A route stays data:
// a status, headers, a content type and a body, or a refusal with one of the named network errors. Which route answers
// a request is decided by Playwright's own pattern rules (network-patterns.ts, C-041), the latest route first, and
// Playwright asks a page's routes before its context's, as it always does; Retest keeps the table itself, so Playwright
// is handed one route per page or context whose matcher asks the table, and the records can name the route that
// answered. A refusal's name goes to Playwright as it is, and each engine fails the request with its own error for it,
// as measured on Playwright 1.65.1. Chromium has one for every name (`net::ERR_CONNECTION_REFUSED` for
// `connectionrefused`). Firefox fails five names with one error, `NS_ERROR_FAILURE` (`blockedbyclient`,
// `blockedbyresponse`, `connectionclosed`, `connectionfailed` and `failed`), and `addressunreachable` as it fails
// `namenotresolved`, `NS_ERROR_UNKNOWN_HOST`; the other seven have errors of their own. WebKit has no equal for any
// name: every refusal fails as "Blocked by Web Inspector". The page's own code reads each the same way, as a request
// that failed; only the records' reason, the browser's own words, tells them apart. Playwright answers a redirect's
// first hop only, so a route never answers a later hop of a server's redirect. A request a service worker answers for
// the page never reaches the routes, as in Playwright. A page's routes answer the page and every frame in it, of its own
// site or another, and not the popups it opens, which have routes of their own; its context's routes answer every page
// of the context, the first document of a popup included.
//
// The documents a page shows are followed apart from its routes (`PageDocuments`), since a document may come from a
// route of the page or of its context: a secret is never typed into a document a route served (R1, lane B6).

/** What one of the routes did to a request, for its records: its pattern, its status, and why the browser refused it. */
export type RouteMark = { readonly route: string; readonly status?: number; readonly refused?: string; readonly scope?: 'context' }

/** A route as a table holds it: what it matches and answers, and how the records name it. */
type HeldRoute = { readonly pattern: RoutePattern; readonly answer: RouteAnswerRecord; readonly described: string }

/** Where a table's one route is handed to Playwright: the page, or its browser context. */
export type Interceptor = {
  route(url: (url: URL) => boolean, handler: (route: Route, request: Request) => Promise<void>): Promise<unknown>
  unroute(url: (url: URL) => boolean, handler: (route: Route, request: Request) => Promise<void>): Promise<unknown>
}

/**
 * What a table of routes needs: where its route is handed to Playwright, whose routes they are, the base address a
 * relative glob is read against, where a listener's error goes, and who hears of each request a route answered.
 */
export type RouteTableOptions = {
  readonly interceptor: Interceptor
  readonly scope: RouteScope
  readonly baseUrl: string | undefined
  readonly onListenerError: (error: unknown) => void
  readonly onAnswered?: (request: Request, mark: RouteMark) => void
}

/**
 * A document a page shows now that the test made up: its frame, its address, and the pattern of the route that served
 * it. A document with no address of its own, such as `about:blank` or one a frame's `srcdoc` wrote, is made up when the
 * document that wrote it is.
 */
export type MadeUpDocument = { readonly frame: Frame; readonly url: string; readonly route: string }

/** What a document a frame shows was given by a route, once it committed. */
type DocumentState = { readonly url: string; readonly madeUp?: { readonly route: string } }

// Addresses with no answer from the network: their document is written by the document that opened it.
const unaddressed = /^(?:about|blob|data|javascript):/i

/**
 * The routes of one page, or of one browser context. A change takes effect once Playwright holds the requests for it:
 * the first route hands Playwright the one matcher and handler, later ones only change the table, and the last one
 * taken away hands them back, so a page or a context with no routes is not held at all. Changes run one at a time.
 */
export class RouteTable {
  readonly #options: RouteTableOptions
  #routes: readonly HeldRoute[] = []
  #holding = false
  #changing: Promise<unknown> = Promise.resolve()
  readonly #marks = new WeakMap<Request, RouteMark>()
  readonly #refusals: Listeners<{ readonly refusal: RouteRefusal; readonly request: Request }>
  readonly #matcher = (url: URL): boolean => this.#match(url.href) !== undefined
  readonly #handler = (route: Route, request: Request): Promise<void> => this.#answer(route, request)

  constructor(options: RouteTableOptions) {
    this.#options = options
    this.#refusals = new Listeners(options.onListenerError)
  }

  /**
   * Adds a route, which answers before every route added earlier, once Playwright holds the requests for it. `bound`
   * limits each call to Playwright by the time the change has left. A glob Playwright cannot read, or a URL pattern
   * whose parts `URLPattern` refuses, is refused as `usage` and changes nothing. Its pattern is kept whole, as the test
   * wrote it; whoever records it redacts it before cutting it.
   */
  add(pattern: RoutePattern, answer: RouteAnswerRecord, bound: <T>(work: Promise<T>) => Promise<T>): Promise<RequestResult> {
    const problem = playwrightPatternProblem(pattern)
    if (problem !== undefined) return Promise.resolve({ ok: false, failure: { class: 'usage', message: `${this.#options.scope}.route() takes a pattern Playwright can read. ${problem}` } })
    return this.#change(async () => {
      const route = { pattern, answer, described: describeRoutePattern(pattern) }
      if (!this.#holding) {
        await bound(this.#options.interceptor.route(this.#matcher, this.#handler))
        this.#holding = true
      }
      this.#routes = [...this.#routes, route]
      return { ok: true as const }
    })
  }

  /**
   * Takes away every route added with `pattern`, or every route when `pattern` is undefined, and says how many went.
   * With none left, the requests go free.
   */
  remove(pattern: RoutePattern | undefined, bound: <T>(work: Promise<T>) => Promise<T>): Promise<RouteRemoval> {
    return this.#change(async () => {
      const kept = pattern === undefined ? [] : this.#routes.filter((route) => !samePattern(route.pattern, pattern))
      const removed = this.#routes.length - kept.length
      this.#routes = kept
      if (kept.length === 0 && this.#holding) {
        this.#holding = false
        await bound(this.#options.interceptor.unroute(this.#matcher, this.#handler))
      }
      return { ok: true as const, removed }
    })
  }

  /** What one of the routes did to `request`, or undefined when none answered it. */
  markOf(request: Request): RouteMark | undefined {
    return this.#marks.get(request)
  }

  /** Tells of each request a route matched whose answer the browser refused. Returns a function that stops listening. */
  onRefused(listener: (refused: { readonly refusal: RouteRefusal; readonly request: Request }) => void): () => void {
    return this.#refusals.add(listener)
  }

  #change<T>(work: () => Promise<T>): Promise<T> {
    const changed = this.#changing.then(work)
    this.#changing = changed.catch(() => undefined)
    return changed
  }

  #match(url: string): HeldRoute | undefined {
    return this.#routes.findLast((route) => playwrightRouteMatches(route.pattern, url, this.#options.baseUrl))
  }

  // A request the matcher held: answered by the latest route that matches it now, or handed on unchanged when the route
  // went meanwhile, to the context's routes for a page's. An answer the browser would not take must not leave the request
  // held, so it is failed in its place and told.
  async #answer(route: Route, request: Request): Promise<void> {
    const held = this.#match(request.url())
    if (held === undefined) return void (await route.fallback().catch(ignore))
    const { answer } = held
    const scope = this.#options.scope === 'context' ? { scope: 'context' as const } : {}
    const mark: RouteMark = 'abort' in answer ? { route: held.described, ...scope } : { route: held.described, status: answer.status ?? 200, ...scope }
    this.#marks.set(request, mark)
    this.#options.onAnswered?.(request, mark)
    try {
      if ('abort' in answer) await route.abort(answer.abort)
      else await route.fulfill(fulfilment(answer))
    } catch (error) {
      await this.#refused(route, request, held, error)
    }
  }

  async #refused(route: Route, request: Request, held: HeldRoute, error: unknown): Promise<void> {
    try {
      await route.abort('failed')
    } catch {
      // The page closed or cancelled the request meanwhile; nothing waits for it, and nothing was refused.
      return
    }
    const reason = playwrightErrorText(error)
    const scope = this.#options.scope === 'context' ? { scope: 'context' as const } : {}
    this.#marks.set(request, { route: held.described, refused: reason, ...scope })
    this.#refusals.emit({ refusal: { pattern: held.described, url: request.url(), reason, ...scope }, request })
  }
}

/**
 * A navigation a route answered, as a page set up after it reads it: the request, and the pattern of the route that
 * answered it. A popup's first document can come before Playwright tells of the popup.
 */
export type AnsweredNavigation = { readonly request: Request; readonly route: string }

/**
 * Which document each frame of a page shows was served by a made-up response, from the page's setup on: the response to
 * the navigation that brought it, read from the page's own network events, and marked by `markOf`, which asks the
 * routes of the page and of its context. A frame's document with no address of its own carries the mark of the document
 * before it in the frame, or of its parent's.
 */
export class PageDocuments {
  readonly #page: Page
  readonly #markOf: (request: Request) => RouteMark | undefined
  readonly #onListenerError: (error: unknown) => void
  readonly #shown = new WeakMap<Frame, DocumentState>()
  // The last navigation answer each frame received and has not committed yet: its address and what a route did to it.
  readonly #arriving = new WeakMap<Frame, { readonly url: string; readonly route: string | undefined }>()

  constructor(page: Page, markOf: (request: Request) => RouteMark | undefined, onListenerError: (error: unknown) => void) {
    this.#page = page
    this.#markOf = markOf
    this.#onListenerError = onListenerError
    page.on('response', (response) => this.#guard(() => this.#arrived(response.request())))
    page.on('framenavigated', (frame) => this.#guard(() => this.#committed(frame)))
  }

  /**
   * Takes in navigations a route answered before this page was set up, as a popup's first document is: one for a frame
   * of this page is the document that frame shows, when the frame stands on its address already, or the one it is about
   * to show. Navigations of other pages, and those whose frame Playwright cannot name, are left alone.
   */
  seed(navigations: Iterable<AnsweredNavigation>): void {
    for (const { request, route } of navigations) {
      const frame = frameOf(request)
      if (frame === undefined || frame.page() !== this.#page) continue
      const url = request.url()
      if (withoutFragment(frame.url()) === withoutFragment(url)) this.#shown.set(frame, { url: frame.url(), madeUp: { route } })
      else this.#arriving.set(frame, { url, route })
    }
  }

  /** The documents the page shows now that the test made up. */
  madeUp(): readonly MadeUpDocument[] {
    return this.#page.frames().flatMap((frame): MadeUpDocument[] => {
      const madeUp = this.#shown.get(frame)?.madeUp
      return madeUp === undefined ? [] : [{ frame, url: frame.url(), ...madeUp }]
    })
  }

  #arrived(request: Request): void {
    if (!request.isNavigationRequest()) return
    const frame = frameOf(request)
    if (frame === undefined) return
    this.#arriving.set(frame, { url: request.url(), route: this.#markOf(request)?.route })
  }

  // A commit whose address is the answer that arrived brings that answer's document. A commit with no address of its own
  // brings a document the one before it, or the parent's, wrote. Any other commit is a move within the document.
  #committed(frame: Frame): void {
    const url = frame.url()
    const arriving = this.#arriving.get(frame)
    if (arriving !== undefined && withoutFragment(arriving.url) === withoutFragment(url)) {
      this.#arriving.delete(frame)
      this.#shown.set(frame, arriving.route === undefined ? { url } : { url, madeUp: { route: arriving.route } })
      return
    }
    if (!unaddressed.test(url)) return
    const parent = frame.parentFrame()
    const inherited = this.#shown.get(frame)?.madeUp ?? (parent === null ? undefined : this.#shown.get(parent)?.madeUp)
    this.#shown.set(frame, inherited === undefined ? { url } : { url, madeUp: inherited })
  }

  #guard(work: () => void): void {
    try {
      work()
    } catch (error) {
      this.#onListenerError(error)
    }
  }
}

/** The frame that made a request, or undefined for a service worker's request or a navigation whose frame does not exist yet. */
export function frameOf(request: Request): Frame | undefined {
  if (request.serviceWorker() !== null) return undefined
  try {
    return request.frame()
  } catch {
    return undefined
  }
}

function withoutFragment(url: string): string {
  const hash = url.indexOf('#')
  return hash === -1 ? url : url.slice(0, hash)
}

/**
 * A route's response as Playwright fulfils it: the status, 200 unless given, the headers as given, the content type over
 * any `Content-Type` among them, and the body as text written as UTF-8 or as the bytes base64 gives.
 *
 * @example fulfilment({ status: 404, body: 'Not found' }) // { status: 404, headers: {}, body: 'Not found' }
 */
export function fulfilment(answer: Exclude<RouteAnswerRecord, { abort: AbortReason }>): { status: number; headers: Record<string, string>; contentType?: string; body: string | Buffer } {
  const body = answer.base64 === undefined ? (answer.body ?? '') : Buffer.from(answer.base64, 'base64')
  return { status: answer.status ?? 200, headers: { ...(answer.headers ?? {}) }, ...(answer.contentType === undefined ? {} : { contentType: answer.contentType }), body }
}

function ignore(): void {
  // The page closed or cancelled the request; nothing waits for it.
}
