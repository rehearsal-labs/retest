import type { BrowserContext, Frame, Page, Request, Response } from './library.ts'
import { originAndPath } from '../../shared/page-url.ts'

/** What Retest knows of the document a frame shows, as of the latest commit it heard. */
type Standing = {
  readonly url: string
  /** The pattern of the route that served the document, or the document that wrote it. */
  readonly route?: string
  /** The navigation whose answer had not arrived when its document committed; its answer settles the standing. */
  readonly waiting?: Request
}

/** A navigation of a frame on its way: its request, its address, and once answered, the route that answered it, if one did. */
type Arrival = { readonly request: Request; readonly url: string; answered: boolean; route: string | undefined }

// Addresses with no answer from the network: their document is written by the document that opened it.
const unaddressed = /^(?:about|javascript):/i
// Addresses a script makes: a document there is whatever the script that made it wrote.
const created = /^(?:blob|data):/i
// How many navigations whose frame Playwright cannot name yet are kept, to be placed once it can.
const unplacedMost = 64

const contexts = new WeakMap<BrowserContext, ContextDocuments>()

/** The documents of `context`, the same for every page of it. */
export function documentsOf(context: BrowserContext, onListenerError: (error: unknown) => void): ContextDocuments {
  const known = contexts.get(context)
  if (known !== undefined) return known
  const made = new ContextDocuments(context, onListenerError)
  contexts.set(context, made)
  return made
}

/** The documents of one browser context, followed from the context's first route. */
export class ContextDocuments {
  readonly #context: BrowserContext
  readonly #onListenerError: (error: unknown) => void
  readonly #shown = new WeakMap<Frame, Standing>()
  readonly #arriving = new WeakMap<Frame, Arrival>()
  readonly #arrivals = new WeakMap<Request, Arrival>()
  readonly #served = new WeakMap<Request, string>()
  // How many requests a route answered with a response, and how many of them were navigations, of any frame.
  #servedResponses = 0
  #servedDocuments = 0
  #unplaced: Arrival[] = []
  #routed = false

  constructor(context: BrowserContext, onListenerError: (error: unknown) => void) {
    this.#context = context
    this.#onListenerError = onListenerError
  }

  /**
   * Notes that the context has a route, before the route holds its first request. From the first, every page of the
   * context is followed, each document it shows now counted as real, since no route could have served it.
   */
  routed(): void {
    if (this.#routed) return
    this.#routed = true
    this.#context.on('request', (request) => this.#guard(() => this.#requested(request)))
    this.#context.on('response', (response) => this.#guard(() => this.#answered(response)))
    for (const page of this.#context.pages()) {
      for (const frame of page.frames()) this.#shown.set(frame, { url: frame.url() })
      this.#listen(page)
    }
    this.#context.on('page', (page) => this.#listen(page))
  }

  /** Notes that a route answered `request` with a response, as `route` names it. */
  served(request: Request, route: string): void {
    this.#served.set(request, route)
    this.#servedResponses += 1
    if (!request.isNavigationRequest()) return
    this.#servedDocuments += 1
  }

  /** How many documents, of any frame, a route answered in this context so far. */
  get servedDocuments(): number {
    return this.#servedDocuments
  }

  /** How many requests of any kind a route answered with a response in this context so far, documents included. */
  get servedResponses(): number {
    return this.#servedResponses
  }

  /**
   * The route that answered the document `page`'s main frame shows now, as the record names its pattern, and the
   * document's address, its origin and path; undefined for a document no route answered, and in a context that never
   * had a route.
   */
  mainDocumentRoute(page: Page): { readonly route: string; readonly address: string } | undefined {
    if (!this.#routed) return undefined
    this.#place()
    const { route, url } = this.#localStanding(page.mainFrame())
    if (route === undefined) return undefined
    const parsed = URL.parse(url)
    return { route, address: parsed === null ? url : originAndPath(parsed) }
  }

  #listen(page: Page): void {
    page.on('framenavigated', (frame) => this.#guard(() => this.#committed(frame)))
  }

  // A frame's standing as its own page tells it: from the latest commit Retest heard, or else from the navigation that
  // brought its document, or from nothing Retest can tell.
  #localStanding(frame: Frame): Standing {
    const url = frame.url()
    const shown = this.#shown.get(frame)
    if (shown !== undefined && shown.url === url) return shown
    if (unaddressed.test(url)) {
      const parent = frame.parentFrame()
      return inherited(url, shown ?? (parent === null ? undefined : this.#localStanding(parent)))
    }
    // A document a script made, heard arriving or not, is never a move within the one before it.
    if (created.test(url)) return { url }
    const arriving = this.#arriving.get(frame)
    if (arriving !== undefined && sameDocument(arriving.url, url)) return standingOf(url, arriving)
    // A commit Retest did not hear, after a document it knows: a move within that document.
    if (shown !== undefined) return { ...shown, url }
    return { url }
  }

  #requested(request: Request): void {
    if (!request.isNavigationRequest() || request.serviceWorker() !== null) return
    const arrival: Arrival = { request, url: request.url(), answered: false, route: undefined }
    this.#arrivals.set(request, arrival)
    // Navigations made earlier are placed first, so none of them takes the place of this one.
    this.#place()
    this.#placeOne(arrival)
  }

  #answered(response: Response): void {
    const request = response.request()
    const arrival = this.#arrivals.get(request)
    if (arrival === undefined) return
    arrival.answered = true
    arrival.route = this.#served.get(request)
    this.#place()
    // A document that committed before its answer arrived is settled by it.
    const frame = frameOf(request)
    const shown = frame === undefined ? undefined : this.#shown.get(frame)
    if (frame !== undefined && shown?.waiting === request) this.#shown.set(frame, standingOf(shown.url, arrival))
  }

  // A commit whose address is the navigation that arrived brings that navigation's document. A commit with no address of
  // its own brings a document the one before it, or the parent's, wrote. Any other commit is a move within the document,
  // or the first commit Retest hears of a frame, which stands as the navigation that arrived for it.
  #committed(frame: Frame): void {
    this.#place()
    const url = frame.url()
    const arriving = this.#arriving.get(frame)
    const previous = this.#shown.get(frame)
    if (created.test(url)) {
      if (arriving !== undefined && sameDocument(arriving.url, url)) this.#arriving.delete(frame)
      return void this.#shown.set(frame, { url })
    }
    if (arriving !== undefined && sameDocument(arriving.url, url)) {
      this.#arriving.delete(frame)
      this.#shown.set(frame, standingOf(url, arriving))
      return
    }
    if (unaddressed.test(url)) {
      const parent = frame.parentFrame()
      this.#shown.set(frame, inherited(url, previous ?? (parent === null ? undefined : this.#localStanding(parent))))
      return
    }
    if (previous !== undefined) return void this.#shown.set(frame, { ...previous, url })
    this.#shown.set(frame, arriving === undefined ? { url } : { ...standingOf(arriving.url, arriving), url })
  }

  // Places each navigation whose frame Playwright could not name when it was made, as for a popup not yet set up.
  #place(): void {
    if (this.#unplaced.length === 0) return
    const unplaced = this.#unplaced
    this.#unplaced = []
    for (const arrival of unplaced) this.#placeOne(arrival)
  }

  #placeOne(arrival: Arrival): void {
    const frame = frameOf(arrival.request)
    if (frame === undefined) {
      this.#unplaced.push(arrival)
      if (this.#unplaced.length > unplacedMost) this.#unplaced.shift()
      return
    }
    this.#arriving.set(frame, arrival)
  }

  #guard(work: () => void): void {
    try {
      work()
    } catch (error) {
      this.#onListenerError(error)
    }
  }
}

// A document's standing from the navigation that brought it.
function standingOf(url: string, arrival: Arrival): Standing {
  if (!arrival.answered) return { url, waiting: arrival.request }
  return arrival.route === undefined ? { url } : { url, route: arrival.route }
}

// A document with no address of its own stands as the document that wrote it.
function inherited(url: string, writer: Standing | undefined): Standing {
  return writer?.route === undefined ? { url } : { url, route: writer.route }
}

/** The frame that made a request, or undefined for a service worker's request or a navigation whose frame Playwright cannot name yet. */
export function frameOf(request: Request): Frame | undefined {
  if (request.serviceWorker() !== null) return undefined
  try {
    return request.frame()
  } catch {
    return undefined
  }
}

function sameDocument(left: string, right: string): boolean {
  return withoutFragment(left) === withoutFragment(right)
}

export function withoutFragment(url: string): string {
  const hash = url.indexOf('#')
  return hash === -1 ? url : url.slice(0, hash)
}
