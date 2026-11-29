import type { RequestResult } from '../../browser/contract.ts'
import type { RouteRefusal, RouteRemoval } from '../../browser/routes.ts'
import type { AbortReason, RouteAnswerRecord, RoutePattern } from '../../protocol/routes.ts'
import type { Frame, Page, Request, Route } from './library.ts'
import { Listeners } from '../../browser/listeners.ts'
import { describeRoutePattern, routeMatches, samePattern } from '../../protocol/routes.ts'
import { playwrightErrorText } from './errors.ts'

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
// The routes also keep a fact lane B6 reads before it types a secret (R1): which documents the page shows now were
// served by a made-up response, or run code a made-up response served.

/** A route as the page holds it: what it matches and answers, and how the records name it. */
type HeldRoute = { readonly pattern: RoutePattern; readonly answer: RouteAnswerRecord; readonly described: string }

/**
 * What one of the page's routes did to a request, for its records: its pattern as the test wrote it, the status it
 * answered with when it gave a response, and why the browser refused its answer, when it did.
 */
export type RouteMark = { readonly route: string; readonly status?: number; readonly refused?: string }

/**
 * A document the page shows now that the test made up: its frame, its address, the pattern of the route that served it,
 * and whether that route served the document itself or code the document runs. A document with no address of its own,
 * such as `about:blank` or one a frame's `srcdoc` wrote, is made up when the document that wrote it is.
 */
export type MadeUpDocument = { readonly frame: Frame; readonly url: string; readonly route: string; readonly served: 'document' | 'script' }

/** What a document a frame shows was given by the page's routes, once it committed. */
type DocumentState = { readonly url: string; readonly madeUp?: { readonly route: string; readonly served: 'document' | 'script' } }

// Addresses with no answer from the network: their document is written by the document that opened it.
const unaddressed = /^(?:about|blob|data|javascript):/i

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
  readonly #documents: PageDocuments
  readonly #matcher = (url: URL): boolean => this.#match(url.href) !== undefined
  readonly #handler = (route: Route, request: Request): Promise<void> => this.#answer(route, request)

  constructor(page: Page, onListenerError: (error: unknown) => void) {
    this.#page = page
    this.#refusals = new Listeners(onListenerError)
    this.#documents = new PageDocuments(page, (request) => this.#marks.get(request), onListenerError)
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
        // Documents are followed from before the first route, so none served by a route goes unmarked.
        this.#documents.follow()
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

  /** The documents the page shows now that the test made up. */
  madeUpDocuments(): readonly MadeUpDocument[] {
    return this.#documents.madeUp()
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
    this.#documents.answered(request, held.described)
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
 * Which document each frame of a page shows was served by a made-up response, from the commit of each new document:
 * the response to the navigation that brought it, read from the page's own network events. A frame's document with no
 * address of its own carries the mark of the document before it in the frame, or of its parent's. A route that answers
 * a script for a document marks that document too, since the script runs in it.
 */
class PageDocuments {
  readonly #page: Page
  readonly #markOf: (request: Request) => RouteMark | undefined
  readonly #onListenerError: (error: unknown) => void
  readonly #shown = new WeakMap<Frame, DocumentState>()
  // The last navigation answer each frame received and has not committed yet: its address and what a route did to it.
  readonly #arriving = new WeakMap<Frame, { readonly url: string; readonly route: string | undefined }>()
  #following = false

  constructor(page: Page, markOf: (request: Request) => RouteMark | undefined, onListenerError: (error: unknown) => void) {
    this.#page = page
    this.#markOf = markOf
    this.#onListenerError = onListenerError
  }

  /** Starts following the page's documents, once; a page that never has a route has none made up. */
  follow(): void {
    if (this.#following) return
    this.#following = true
    this.#page.on('response', (response) => this.#guard(() => this.#arrived(response.request())))
    this.#page.on('framenavigated', (frame) => this.#guard(() => this.#committed(frame)))
  }

  /** A route answered `request`: a script it served marks the document that asked for it. */
  answered(request: Request, route: string): void {
    if (request.resourceType() !== 'script' || request.serviceWorker() !== null) return
    const frame = frameOf(request)
    if (frame === undefined) return
    const shown = this.#shown.get(frame)
    if (shown?.madeUp?.served === 'document') return
    this.#shown.set(frame, { url: shown?.url ?? frame.url(), madeUp: { route, served: 'script' } })
  }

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
      this.#shown.set(frame, arriving.route === undefined ? { url } : { url, madeUp: { route: arriving.route, served: 'document' } })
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
