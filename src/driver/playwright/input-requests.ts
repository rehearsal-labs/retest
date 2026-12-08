import type { InputRequests } from '../contract.ts'
import type { GuardedAction } from './guard.ts'
import type { Page, Request } from './library.ts'
import { monotonicClock, type Clock } from '../../protocol/deadline.ts'

const inputWords: Readonly<Record<GuardedAction, string>> = { click: 'the click', tap: 'the tap', hover: 'the hover', fill: 'filling the field', type: 'the typing', press: 'the key press', drag: 'the drag' }

/**
 * R2: the requests a page's inputs sent that the app has not answered: a fetch or XHR that may change something, to its
 * document's origin, from its frame, from the send to 50 ms after the guard's verdict; a redirect to its last hop.
 */
export class InputRequestTracker implements InputRequests {
  readonly open: Map<Request, { readonly method: string; readonly path: string; readonly by: string }> = new Map()
  readonly #waits: (() => void)[] = []
  #window = { framed: false, href: '', origin: '', by: '', until: -Infinity }
  inputs = 0
  clock: Clock = monotonicClock

  constructor(page?: Page) {
    page?.on('request', (request) => this.requested(request)).on('requestfinished', (request) => this.ended(request)).on('requestfailed', (request) => this.ended(request))
  }

  answered(): Promise<void> {
    return this.open.size === 0 ? Promise.resolve() : new Promise((resolve) => this.#waits.push(resolve))
  }

  /** An input goes to an element whose document, in a frame or not, is at `href`; the function it returns ends its window. */
  sending(action: GuardedAction, framed: boolean, href: string): () => void {
    if (action === 'hover') return () => undefined
    this.inputs += 1
    const window = { framed, href, origin: URL.parse(href)?.origin ?? '', by: inputWords[action], until: Infinity }
    this.#window = window
    return () => (window.until = this.clock() + 50)
  }

  // A request's frame is read only once it has one, so nothing here throws.
  requested(request: Request): void {
    const { framed, href, origin, by, until } = this.#window
    const first = this.open.get(request.redirectedFrom() ?? request)
    const address = URL.parse(request.url())
    const sent = this.clock() <= until && ['fetch', 'xhr'].includes(request.resourceType()) && !['GET', 'HEAD', 'OPTIONS'].includes(request.method()) && address?.origin === origin
    const frame = sent && !request.isNavigationRequest() && request.serviceWorker() === null ? request.frame() : undefined
    if (first !== undefined || (frame !== undefined && (framed ? frame.url() === href : frame.parentFrame() === null))) this.open.set(request, first ?? { method: request.method(), path: address?.pathname ?? '', by })
  }

  // Playwright tells of a redirect's next hop after its first hop finished, and before it answers a call made then.
  ended(request: Request): void {
    if (!this.open.has(request)) return
    void request.response().catch(() => null).finally(() => {
      if (this.open.delete(request) && this.open.size === 0) for (const resolve of this.#waits.splice(0)) resolve()
    })
  }
}
