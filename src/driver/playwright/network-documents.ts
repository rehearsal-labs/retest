import type { BrowserContext, Frame, Page, Request, Response } from './library.ts'
import { originAndPath } from '../../shared/page-url.ts'
import { Listeners } from './listeners.ts'

// Which documents of a browser context a made-up response served: the fact a secret fill reads before it types (R1,
// decisions D84 and D117). A secret is refused when any document that can read its field is made up: the field's own
// document, any document of the field's origin in the page's frames, and the same in each page along the page's chain
// of openers. A real page that runs a script a made-up response served stays accepted (D84): only documents count.
//
// Nothing is followed in a context that never has a route. From the context's first route on, every page of it is
// followed, from the moment Retest sets the page up, a popup's included, and navigations are heard on the context, so a
// popup's first document is known even when it arrives before Playwright tells of the popup. Every document a page
// showed before the first route is real. A document counts as made up when:
// - a route answered the navigation that brought it;
// - it has no address of its own (`about:blank`, `srcdoc`, `javascript:`) and the document that wrote it is made up: its
//   parent frame's, or for a popup's page its opener's;
// - its address is one a route answered with a document earlier in the context: an engine's cache can give that
//   document again, with an answer that looks like the server's, as WebKit does after `unroute` on Playwright 1.65.1,
//   so Retest cannot tell it from the made-up one;
// - Retest cannot tell where it came from: it committed before the answer to its navigation arrived, or it is a
//   document Retest saw no navigation of; a service worker answered its navigation, whose cache a route of the context
//   may have filled (review finding 3); or it is a `blob:` or `data:` document Retest saw no navigation of, which a
//   script of any document could have made, since Playwright names no creator (finding 7).
// A move within a document, such as `history.pushState`, keeps the document's own standing.
//
// A document can read another when the two are of one site, not only of one origin: two documents of sibling hosts that
// both set `document.domain` to their common domain read each other (review finding 8). One site here is the same scheme
// and either the same host, one host within the other, or the same last two labels of the host; without the public
// suffix list that errs only towards counting a document. An address by IP is its own site.
//
// From the moment a secret is typed into a page, no route serves a document of the field's site to that page's group
// of windows for the rest of the test (D150, review finding 2): `refusesDocument` says which secret refuses it. A
// service worker's own request carries no frame and, on Chromium, is no navigation even when it fetches a frame's
// document, so a route's answer to it that a browser could show as a document is refused while a secret's page of its
// site is open (review 3's finding 5). A document a service worker answers into the field's group of windows after the
// secret is typed cannot be told from a made-up one, since a route may have filled the worker's cache before; nothing
// can stop it then, so `onWorkerDocument` tells of it, and the test fails under R1 as for a made-up one.

/** A document that can read a secret's field and that a made-up response served, or that Retest cannot tell from one. */
export type MadeUpReader = {
  readonly frame: Frame
  /** The document's address, as its frame has it. */
  readonly url: string
  /**
   * Whose document it is: the field's own, another frame's of the field's page, one of a page along its chain of
   * openers, one of a page it opened or that one of those opened, or one of another page opened from the same pages.
   */
  readonly whose: 'field' | 'frame' | 'opener' | 'opened' | 'related'
  /** The pattern of the route that served it, when a route did. */
  readonly route?: string
  /** Why Retest cannot tell it from a made-up document, when it cannot. */
  readonly untold?: 'served-before' | Untold
}

/** A document a service worker answered after a secret was typed into a page of its group of windows and its site. */
export type WorkerDocument = { readonly page: Page | undefined; readonly url: string; readonly secret: string }

/**
 * Why Retest cannot tell where a document came from: no answer it saw, a service worker's, or a script's `blob:` or
 * `data:`; or, for `site-worker`, what a service worker of the field's site will serve into its windows (D186).
 */
export type Untold = 'unanswered' | 'service-worker' | 'created' | 'site-worker'

/** What Retest knows of the document a frame shows, as of the latest commit it heard. */
type Standing = {
  readonly url: string
  /** The pattern of the route that served the document, or the document that wrote it. */
  readonly route?: string
  /** Retest cannot tell where the document came from, and why. */
  readonly untold?: Untold
  /** The navigation whose answer had not arrived when its document committed; its answer settles the standing. */
  readonly waiting?: Request
}

/** A navigation of a frame on its way: its request, its address, and once answered, the route that answered it, if one did. */
type Arrival = { readonly request: Request; readonly url: string; answered: boolean; route: string | undefined; fromWorker: boolean }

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
  // Pages set up before the context's first route, until it comes or they close.
  readonly #waiting = new Set<Page>()
  readonly #followed = new WeakSet<Page>()
  readonly #shown = new WeakMap<Frame, Standing>()
  readonly #arriving = new WeakMap<Frame, Arrival>()
  readonly #arrivals = new WeakMap<Request, Arrival>()
  readonly #served = new WeakMap<Request, string>()
  // Addresses, without their fragment, a route answered with a document: an engine's cache can give such a document again.
  readonly #servedAddresses = new Set<string>()
  // How many requests a route answered with a response, and how many of them were navigations, of any frame.
  #servedResponses = 0
  #servedDocuments = 0
  #unplaced: Arrival[] = []
  #routed = false
  // Pages a secret was typed into, the site of the field, and the secret's name (D150).
  readonly #typed: { readonly page: Page; readonly site: string; readonly secret: string }[] = []
  readonly #workerDocuments: Listeners<WorkerDocument>

  constructor(context: BrowserContext, onListenerError: (error: unknown) => void) {
    this.#context = context
    this.#onListenerError = onListenerError
    this.#workerDocuments = new Listeners(onListenerError)
  }

  /**
   * Tells of each document a service worker answered into the group of windows of a page a secret was typed into, of
   * the field's site, after the secret was typed (review 3's finding 5). Returns a function that stops listening.
   */
  onWorkerDocument(listener: (document: WorkerDocument) => void): () => void {
    return this.#workerDocuments.add(listener)
  }

  /** Takes a page Retest set up in the context: followed at once once the context has had a route, and from its first route otherwise. */
  follow(page: Page): void {
    if (this.#followed.has(page) || this.#waiting.has(page)) return
    if (this.#routed) return this.#listen(page)
    this.#waiting.add(page)
    page.once('close', () => this.#waiting.delete(page))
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
    for (const page of this.#waiting) {
      for (const frame of page.frames()) this.#shown.set(frame, { url: frame.url() })
      this.#listen(page)
    }
    this.#waiting.clear()
  }

  /**
   * Notes that `secret` is about to be typed into a field in the frame `field` of `page`, before Retest checks one last
   * time that no made-up document can read it. Answers a function that takes the note back, for a fill that types nothing.
   */
  async secretTyped(page: Page, field: Frame | undefined, secret: string): Promise<() => void> {
    const site = (await this.#originOf(field ?? page.mainFrame())) ?? page.mainFrame().url()
    const typed = { page, site, secret }
    this.#typed.push(typed)
    return () => {
      const index = this.#typed.indexOf(typed)
      if (index !== -1) this.#typed.splice(index, 1)
    }
  }

  /**
   * The name of the secret whose typing refuses a route's answer to `request` (D150): a navigation of the site of a
   * field a secret was typed into, in that page or a page of its group of windows. A navigation whose page Playwright
   * cannot name yet, such as a popup's first, is refused too, since Retest cannot tell which group it joins. So is a
   * service worker's request answered with what a browser could show as a document (`asDocument`), since the worker
   * may hand it to any window of its site (review 3's finding 5).
   */
  refusesDocument(request: Request, asDocument: boolean): Promise<string | undefined> {
    const ofWorker = request.serviceWorker() !== null
    if (!request.isNavigationRequest() && !(ofWorker && asDocument)) return Promise.resolve(undefined)
    return this.#typedFor(frameOf(request)?.page(), request.url())
  }

  /** Notes that a route answered `request` with a response, as `route` names it. */
  served(request: Request, route: string): void {
    this.#served.set(request, route)
    this.#servedResponses += 1
    if (!request.isNavigationRequest()) return
    this.#servedAddresses.add(withoutFragment(request.url()))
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

  /**
   * The documents of `page`'s own frames a made-up response served, as far as the page alone tells: by the navigation
   * that brought each, or by the document that wrote one with no address. `readerOf` is the check a secret takes.
   */
  servedIn(page: Page): readonly { readonly frame: Frame; readonly url: string; readonly route: string }[] {
    if (!this.#routed) return []
    this.#place()
    return page.frames().flatMap((frame) => {
      const { route } = this.#localStanding(frame)
      return route === undefined ? [] : [{ frame, url: frame.url(), route }]
    })
  }

  /**
   * The first document that can read a field in the frame `field` of `page` and that a made-up response served, is on
   * its way from one, or that Retest cannot tell from one; undefined when there is none, and always in a context that
   * never had a route. The documents that can read it are those of the field's site in every page that shares the field's
   * page's group of windows (D117, D136, D150): the page itself, the pages along its chain of openers, the pages it opened
   * and theirs, and the other pages opened from the same pages, any of which can reach it through `window.opener` or by
   * its name. With no frame for the field its origin is unknown, and every document of those pages counts.
   */
  async readerOf(page: Page, field: Frame | undefined): Promise<MadeUpReader | undefined> {
    if (!this.#routed) return undefined
    this.#place()
    if (field !== undefined) {
      const own = await this.#madeUp(field, page, 'field')
      if (own !== undefined) return own
    }
    const origin = field === undefined ? undefined : await this.#originOf(field)
    for (const { member, whose } of await groupOf(page)) {
      for (const frame of member.frames()) {
        if (frame === field) continue
        const other = await this.#originOf(frame)
        if (origin !== undefined && other !== undefined && !sameSite(other, origin)) continue
        const madeUp = await this.#madeUp(frame, member, whose)
        if (madeUp !== undefined) return madeUp
      }
    }
    // D186: a service worker of the field's site, which may serve what a route put in its cache into the field's
    // windows after the secret. Playwright names a context's workers on Chromium alone, the one engine where a route
    // reaches a worker's own requests; a worker stays named once it stops. With no frame for the field, any counts.
    const worker = this.#context.serviceWorkers().find((each) => origin === undefined || sameSite(each.url(), origin))
    if (worker !== undefined) return { frame: field ?? page.mainFrame(), url: worker.url(), whose: 'field', untold: 'site-worker' }
    return undefined
  }

  // The secret typed into a page whose group of windows `page` is in, of the site of `url`. With no page, any open page
  // a secret was typed into on that site counts.
  async #typedFor(page: Page | undefined, url: string): Promise<string | undefined> {
    for (const typed of this.#typed) {
      if (typed.page.isClosed() || !sameSite(typed.site, url)) continue
      if (page === undefined || page === typed.page) return typed.secret
      if ((await groupOf(typed.page)).some(({ member }) => member === page)) return typed.secret
    }
    return undefined
  }

  // A document a service worker answered, with no route of its own: told when a secret's page of its group and site is open.
  async #workerAnswered(request: Request): Promise<void> {
    const page = frameOf(request)?.page()
    const secret = await this.#typedFor(page, request.url())
    if (secret !== undefined) this.#workerDocuments.emit({ page, url: request.url(), secret })
  }

  #listen(page: Page): void {
    this.#followed.add(page)
    page.on('framenavigated', (frame) => this.#guard(() => this.#committed(frame)))
  }

  async #madeUp(frame: Frame, page: Page, whose: MadeUpReader['whose']): Promise<MadeUpReader | undefined> {
    const url = frame.url()
    const standing = await this.#standing(frame, page)
    if (standing.route !== undefined) return { frame, url, whose, route: standing.route }
    if (this.#servedAddresses.has(withoutFragment(url))) return { frame, url, whose, untold: 'served-before' }
    if (standing.untold !== undefined || standing.waiting !== undefined) return { frame, url, whose, untold: standing.untold ?? 'unanswered' }
    // A made-up document on its way to the frame reads the field as soon as it commits.
    const arriving = this.#arriving.get(frame)
    const route = arriving === undefined ? undefined : this.#served.get(arriving.request)
    if (arriving !== undefined && route !== undefined) return { frame, url: arriving.url, whose, route }
    return undefined
  }

  // A frame's standing, and for a document with no address, the standing of the document that wrote it: the parent
  // frame's, or for a page's own first document, the opener's.
  async #standing(frame: Frame, page: Page): Promise<Standing> {
    const url = frame.url()
    const shown = this.#shown.get(frame)
    if (!unaddressed.test(url) || (shown?.url === url && shown.route !== undefined)) return this.#localStanding(frame)
    const parent = frame.parentFrame()
    if (parent !== null) return inherited(url, await this.#standing(parent, page))
    const opener = await page.opener()
    if (opener === null) return this.#localStanding(frame)
    return inherited(url, await this.#standing(opener.mainFrame(), opener))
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
    if (created.test(url)) return { url, untold: 'created' }
    const arriving = this.#arriving.get(frame)
    if (arriving !== undefined && sameDocument(arriving.url, url)) return standingOf(url, arriving)
    // A commit Retest did not hear, after a document it knows: a move within that document.
    if (shown !== undefined) return { ...shown, url }
    return { url, untold: 'unanswered' }
  }

  #requested(request: Request): void {
    if (!request.isNavigationRequest() || request.serviceWorker() !== null) return
    const arrival: Arrival = { request, url: request.url(), answered: false, route: undefined, fromWorker: false }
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
    arrival.fromWorker = response.fromServiceWorker()
    if (arrival.fromWorker && arrival.route === undefined) this.#workerAnswered(request).catch(this.#onListenerError)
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
      return void this.#shown.set(frame, { url, untold: 'created' })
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
    this.#shown.set(frame, arriving === undefined ? { url, untold: 'unanswered' } : { ...standingOf(arriving.url, arriving), url })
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

  // The origin a document has: its address's, or for one with no address, its writer's. Undefined when it cannot be
  // told: a popup's first document is written by a document of its opener that Playwright does not name.
  async #originOf(frame: Frame): Promise<string | undefined> {
    const url = frame.url()
    // A data: document has an origin of its own, which reads no other document.
    if (/^data:/i.test(url)) return url
    if (unaddressed.test(url)) {
      const parent = frame.parentFrame()
      return parent === null ? undefined : this.#originOf(parent)
    }
    const origin = URL.parse(url)?.origin
    return origin === undefined || origin === 'null' ? undefined : origin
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
  if (created.test(url)) return { url, untold: 'created' }
  if (!arrival.answered) return { url, waiting: arrival.request }
  if (arrival.route !== undefined) return { url, route: arrival.route }
  return arrival.fromWorker ? { url, untold: 'service-worker' } : { url }
}

// A document with no address of its own stands as the document that wrote it.
function inherited(url: string, writer: Standing | undefined): Standing {
  if (writer === undefined) return { url }
  const untold = writer.untold ?? (writer.waiting === undefined ? undefined : 'unanswered')
  return { url, ...(writer.route === undefined ? {} : { route: writer.route }), ...(untold === undefined ? {} : { untold }) }
}

/**
 * The pages of `page`'s browser context that share its group of windows, as far as Playwright tells it, and how each
 * stands to it: `page` itself first, then the pages along its chain of openers, the pages it opened and theirs, and the
 * other pages opened from the same pages. Playwright names each page's opener while it is open, so a page whose opener
 * has closed starts a group of its own here, though the browser may still let the two reach each other by name.
 */
export async function groupOf(page: Page): Promise<readonly { readonly member: Page; readonly whose: 'frame' | 'opener' | 'opened' | 'related' }[]> {
  const pages = page.context().pages()
  const openers = new Map<Page, Page>()
  for (const each of pages) {
    const opener = await each.opener()
    if (opener !== null && pages.includes(opener)) openers.set(each, opener)
  }
  const chain: Page[] = []
  for (let current = openers.get(page); current !== undefined && current !== page && !chain.includes(current); current = openers.get(current)) chain.push(current)
  const rootOf = (each: Page): Page => {
    const seen = new Set<Page>([each])
    let current = each
    for (let opener = openers.get(current); opener !== undefined && !seen.has(opener); opener = openers.get(current)) {
      seen.add(opener)
      current = opener
    }
    return current
  }
  const below = (each: Page): boolean => {
    const seen = new Set<Page>()
    for (let opener = openers.get(each); opener !== undefined && !seen.has(opener); opener = openers.get(opener)) {
      if (opener === page) return true
      seen.add(opener)
    }
    return false
  }
  const root = rootOf(page)
  const rest = pages.filter((each) => each !== page && !chain.includes(each) && rootOf(each) === root)
  return [
    { member: page, whose: 'frame' },
    ...chain.map((member) => ({ member, whose: 'opener' as const })),
    ...rest.filter(below).map((member) => ({ member, whose: 'opened' as const })),
    ...rest.filter((each) => !below(each)).map((member) => ({ member, whose: 'related' as const })),
  ]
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

/**
 * Whether two addresses or origins are of one site, as far as `document.domain` could join them (review finding 8): the
 * same scheme, and the same host, one host within the other, or the same last two labels. An IP address is a site of
 * its own; an address with no origin, such as `data:`, matches only itself. Errs towards one site.
 *
 * @example sameSite('https://app.test', 'https://login.app.test/x') // true
 */
export function sameSite(left: string, right: string): boolean {
  const first = URL.parse(left)
  const second = URL.parse(right)
  if (first === null || second === null || first.origin === 'null' || second.origin === 'null') return left === right
  if (first.protocol !== second.protocol) return false
  const [one, other] = [first.hostname, second.hostname]
  if (one === other) return true
  if (isAddress(one) || isAddress(other)) return false
  return one.endsWith(`.${other}`) || other.endsWith(`.${one}`) || lastTwo(one) === lastTwo(other)
}

function isAddress(host: string): boolean {
  return /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith('[')
}

function lastTwo(host: string): string {
  return host.split('.').slice(-2).join('.')
}

function sameDocument(left: string, right: string): boolean {
  return withoutFragment(left) === withoutFragment(right)
}

export function withoutFragment(url: string): string {
  const hash = url.indexOf('#')
  return hash === -1 ? url : url.slice(0, hash)
}
