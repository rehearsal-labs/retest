import type { RequestResult } from '../../browser/contract.ts'
import type { RouteRefusal, RouteRemoval } from '../../browser/routes.ts'
import type { AbortReason, RouteAnswerRecord, RoutePattern } from '../../protocol/routes.ts'
import type { Frame, Page, Request, Route } from './library.ts'
import type { ContextDocuments } from './network-documents.ts'
import { Listeners } from '../../browser/listeners.ts'
import { describeRoutePattern, routeMatches, samePattern } from '../../protocol/routes.ts'
import { playwrightErrorText } from './errors.ts'
import { documentsOf } from './network-documents.ts'

// Lane B4, made-up responses on the Playwright driver: a page's routes, answered with Playwright's own `page.route`, on
// Chromium, Firefox and WebKit. A route stays data: a status, headers, a content type and a body, or a refusal with one
// of the named network errors. Retest's own table decides which route answers a request, by Retest's pattern rules (a
// glob of the whole address or a regular expression, the latest route first), so Playwright is handed one route whose
// matcher asks the table, and nothing of Playwright's own glob rules applies. A refusal's name goes to Playwright as it
// is, and each engine fails the request with its own error for it, as measured on Playwright 1.65.1. Chromium has one
// for every name (`net::ERR_CONNECTION_REFUSED` for `connectionrefused`). Firefox fails five names with one error,
// `NS_ERROR_FAILURE` (`blockedbyclient`, `blockedbyresponse`, `connectionclosed`, `connectionfailed` and `failed`), and
// `addressunreachable` as it fails `namenotresolved`, `NS_ERROR_UNKNOWN_HOST`; the other seven have errors of their own.
// WebKit has no equal for any name: every refusal fails as "Blocked by Web Inspector". The page's own code reads each
// the same way, as a request that failed; only the records' reason, the browser's own words, tells them apart.
// Playwright answers a redirect's first hop only, so a route never answers a later hop of a server's redirect. A request
// a service worker answers for the page never reaches the page's routes, as in Playwright. A popup is a page of its own
// with routes of its own (C-042): the page's routes answer the page and every frame in it, of its own site or another,
// and nothing else.
//
// The routes also tell the context's documents (network-documents.ts) which navigations a route answered, the fact a
// secret fill reads before it types (R1).

/** A route as the page holds it: what it matches and answers, and how the records name it. */
type HeldRoute = { readonly pattern: RoutePattern; readonly answer: RouteAnswerRecord; readonly described: string }

/**
 * What one of the page's routes did to a request, for its records: its pattern as the test wrote it, the status it
 * answered with when it gave a response, and why the browser refused its answer, when it did.
 */
export type RouteMark = { readonly route: string; readonly status?: number; readonly refused?: string }

/**
 * A document of the page that a route served: its frame, its address, and the pattern of the route that served it. A
 * document with no address of its own, such as `about:blank` or one a frame's `srcdoc` wrote, is made up when the
 * document that wrote it is.
 */
export type MadeUpDocument = { readonly frame: Frame; readonly url: string; readonly route: string }

/**
 * The routes of one Playwright page. A change takes effect once Playwright holds the page's requests for it: the first
 * route hands Playwright the one matcher and handler, later ones only change the table, and the last one taken away
 * hands them back, so a page with no routes is not held at all. Changes run one at a time.
 */
export class PageRoutes {
  readonly #page: Page
  #routes: readonly HeldRoute[] = []
  #holding = false
  #changing: Promise<unknown> = Promise.resolve()
  readonly #marks = new WeakMap<Request, RouteMark>()
  readonly #refusals: Listeners<RouteRefusal>
  readonly #documents: ContextDocuments
  readonly #matcher = (url: URL): boolean => this.#match(url.href) !== undefined
  readonly #handler = (route: Route, request: Request): Promise<void> => this.#answer(route, request)

  constructor(page: Page, onListenerError: (error: unknown) => void) {
    this.#page = page
    this.#refusals = new Listeners(onListenerError)
    this.#documents = documentsOf(page.context(), onListenerError)
    // The page's documents are followed from its first route on, or from the context's when that came earlier.
    this.#documents.follow(page)
  }

  /**
   * Adds a route, which answers before every route added earlier, once Playwright holds the page's requests for it.
   * `bound` limits each call to Playwright by the time the change has left. Its pattern is kept whole, as the test wrote
   * it; whoever records it redacts it before cutting it.
   */
  add(pattern: RoutePattern, answer: RouteAnswerRecord, bound: <T>(work: Promise<T>) => Promise<T>): Promise<RequestResult> {
    return this.#change(async () => {
      const route = { pattern, answer, described: describeRoutePattern(pattern) }
      if (!this.#holding) {
        // The context's documents are followed from before its first route, so none a route served goes unmarked.
        this.#documents.routed()
        await bound(this.#page.route(this.#matcher, this.#handler))
        this.#holding = true
      }
      this.#routes = [...this.#routes, route]
      return { ok: true as const }
    })
  }

  /** Takes away every route added with `pattern`, and says how many went. With none left, the page's requests go free. */
  remove(pattern: RoutePattern, bound: <T>(work: Promise<T>) => Promise<T>): Promise<RouteRemoval> {
    return this.#change(async () => {
      const kept = this.#routes.filter((route) => !samePattern(route.pattern, pattern))
      const removed = this.#routes.length - kept.length
      this.#routes = kept
      if (kept.length === 0 && this.#holding) {
        this.#holding = false
        await bound(this.#page.unroute(this.#matcher, this.#handler))
      }
      return { ok: true as const, removed }
    })
  }

  /** What one of the routes did to `request`, or undefined when none answered it. */
  markOf(request: Request): RouteMark | undefined {
    return this.#marks.get(request)
  }

  /** Tells of each request a route matched whose answer the browser refused. Returns a function that stops listening. */
  onRefused(listener: (refusal: RouteRefusal) => void): () => void {
    return this.#refusals.add(listener)
  }

  /** The documents of the page's own frames a route served, as the page alone tells. */
  madeUpDocuments(): readonly MadeUpDocument[] {
    return this.#documents.servedIn(this.#page)
  }

  #change<T>(work: () => Promise<T>): Promise<T> {
    const changed = this.#changing.then(work)
    this.#changing = changed.catch(() => undefined)
    return changed
  }

  #match(url: string): HeldRoute | undefined {
    return this.#routes.findLast((route) => routeMatches(route.pattern, url))
  }

  // A request the matcher held: answered by the latest route that matches it now, or handed back unchanged when the
  // route went meanwhile. An answer the browser would not take must not leave the request held, so it is failed in its
  // place and told.
  async #answer(route: Route, request: Request): Promise<void> {
    const held = this.#match(request.url())
    if (held === undefined) return void (await route.fallback().catch(ignore))
    const { answer } = held
    this.#marks.set(request, 'abort' in answer ? { route: held.described } : { route: held.described, status: answer.status ?? 200 })
    if (!('abort' in answer)) this.#documents.served(request, held.described)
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
    this.#marks.set(request, { route: held.described, refused: reason })
    this.#refusals.emit({ pattern: held.described, url: request.url(), reason })
  }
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
