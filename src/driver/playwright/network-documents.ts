import type { BrowserContext, Frame, Page, Request, Response } from './library.ts'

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
//   document Retest saw no navigation of.
// A move within a document, such as `history.pushState`, keeps the document's own standing.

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
  readonly untold?: 'served-before' | 'unanswered'
}

/** What Retest knows of the document a frame shows, as of the latest commit it heard. */
type Standing = {
  readonly url: string
  /** The pattern of the route that served the document, or the document that wrote it. */
  readonly route?: string
  /** Retest cannot tell where the document came from. */
  readonly untold?: true
  /** The navigation whose answer had not arrived when its document committed; its answer settles the standing. */
  readonly waiting?: Request
}

/** A navigation of a frame on its way: its request, its address, and once answered, the route that answered it, if one did. */
type Arrival = { readonly request: Request; readonly url: string; answered: boolean; route: string | undefined }

// Addresses with no answer from the network: their document is written by the document that opened it.
const unaddressed = /^(?:about|javascript):/i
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
  #unplaced: Arrival[] = []
  #routed = false

  constructor(context: BrowserContext, onListenerError: (error: unknown) => void) {
    this.#context = context
    this.#onListenerError = onListenerError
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

  /** Notes that a route answered `request` with a response, as `route` names it. */
  served(request: Request, route: string): void {
    this.#served.set(request, route)
    if (request.isNavigationRequest()) this.#servedAddresses.add(withoutFragment(request.url()))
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
   * The first document that can read a field in the frame `field` of `page` and that a made-up response served, or that
   * Retest cannot tell from one; undefined when there is none, and always in a context that never had a route. The
   * documents that can read it are those of the field's origin in every page that shares the field's page's group of
   * windows (D117, D136): the page itself, the pages along its chain of openers, the pages it opened and theirs, and the
   * other pages opened from the same pages, any of which can reach it through `window.opener` or by its name. With no
   * frame for the field its origin is unknown, and every document of those pages counts.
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
        if (origin !== undefined && other !== undefined && other !== origin) continue
        const madeUp = await this.#madeUp(frame, member, whose)
        if (madeUp !== undefined) return madeUp
      }
    }
    return undefined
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
    if (standing.untold === true || standing.waiting !== undefined) return { frame, url, whose, untold: 'unanswered' }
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
    const arriving = this.#arriving.get(frame)
    if (arriving !== undefined && sameDocument(arriving.url, url)) return standingOf(url, arriving)
    // A commit Retest did not hear, after a document it knows: a move within that document.
    if (shown !== undefined) return { ...shown, url }
    return { url, untold: true }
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
    this.#shown.set(frame, arriving === undefined ? { url, untold: true } : { ...standingOf(arriving.url, arriving), url })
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
  if (!arrival.answered) return { url, waiting: arrival.request }
  return arrival.route === undefined ? { url } : { url, route: arrival.route }
}

// A document with no address of its own stands as the document that wrote it.
function inherited(url: string, writer: Standing | undefined): Standing {
  if (writer === undefined) return { url }
  const untold = writer.untold === true || writer.waiting !== undefined
  return { url, ...(writer.route === undefined ? {} : { route: writer.route }), ...(untold ? { untold: true as const } : {}) }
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

function sameDocument(left: string, right: string): boolean {
  return withoutFragment(left) === withoutFragment(right)
}

function withoutFragment(url: string): string {
  const hash = url.indexOf('#')
  return hash === -1 ? url : url.slice(0, hash)
}
