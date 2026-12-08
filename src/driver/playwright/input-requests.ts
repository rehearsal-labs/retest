import type { GuardedAction } from './guard.ts'
import type { Page, Request, Response } from './library.ts'
import { monotonicClock, type Clock } from '../../protocol/deadline.ts'

type Sent = { readonly method: string; readonly path: string }

/**
 * R2: the requests the page's last input action sent that the app has not answered: a fetch or XHR that may change
 * something, to its document's origin, from its frame, from the send to 50 ms after the guard's verdict; a redirect to
 * its last hop. Only a response is an answer: a request that failed, or a page that closed or crashed, gives none.
 */
export class InputRequestTracker {
  readonly open: Map<Request, Sent> = new Map()
  readonly #waits: ((answer: Sent | undefined) => void)[] = []
  #window: { framed: boolean; href: string; origin: string; token?: number | undefined; until: number } = { framed: false, href: '', origin: '', until: -Infinity }
  #answer: Sent | undefined
  inputs = 0
  clock: Clock = monotonicClock

  constructor(page?: Page) {
    page?.on('request', (request) => this.requested(request)).on('requestfinished', (request) => this.ended(request, request.existingResponse())).on('requestfailed', (request) => this.ended(request, null)).on('close', () => this.#settle(undefined)).on('crash', () => this.#settle(undefined))
  }

  /** Whether a request of the last input action has had no response yet: a check that passes now may read too early. */
  get unanswered(): boolean { return [...this.open.keys()].some((request) => request.existingResponse() === null) }

  /** Waits until none of the last input's requests is open: the one the app answered after this call, if any. */
  answered(): Promise<Sent | undefined> {
    this.#answer = undefined
    return this.open.size === 0 ? Promise.resolve(undefined) : new Promise((resolve) => this.#waits.push(resolve))
  }

  /** An input of the command `token` goes to an element whose document, in a frame or not, is at `href`; the function it returns ends its window. */
  sending(action: GuardedAction, framed: boolean, href: string, token?: number): () => void {
    if (action === 'hover') return () => undefined
    if (token === undefined || token !== this.#window.token) this.open.clear()
    this.inputs += 1
    const window = (this.#window = { framed, href, origin: URL.parse(href)?.origin ?? '', token, until: Infinity })
    return () => (window.until = this.clock() + 50)
  }

  // A request's frame is read only once it has one, so nothing here throws. A redirect's next hop takes its place.
  requested(request: Request): void {
    const { framed, href, origin, until } = this.#window
    const previous = request.redirectedFrom()
    const first = previous === null ? undefined : this.open.get(previous)
    const address = URL.parse(request.url())
    const sent = this.clock() <= until && ['fetch', 'xhr'].includes(request.resourceType()) && !['GET', 'HEAD', 'OPTIONS'].includes(request.method()) && address?.origin === origin
    const frame = sent && !request.isNavigationRequest() && request.serviceWorker() === null ? request.frame() : undefined
    if (previous !== null) this.open.delete(previous)
    if (first !== undefined || (frame !== undefined && (framed ? frame.url() === href : frame.parentFrame() === null))) this.open.set(request, first ?? { method: request.method(), path: address?.pathname ?? '' })
  }

  // A hop that answered with a redirect stays open until its next hop takes its place, so it is never the answer.
  ended(request: Request, response: Response | null): void {
    const sent = this.open.get(request)
    if (sent === undefined || [301, 302, 303, 307, 308].includes(response?.status() ?? 0)) return
    if (response !== null) this.#answer = sent
    if (this.open.delete(request) && this.open.size === 0) this.#settle(this.#answer)
  }

  #settle(answer: Sent | undefined): void {
    this.open.clear()
    for (const resolve of this.#waits.splice(0)) resolve(answer)
  }
}
