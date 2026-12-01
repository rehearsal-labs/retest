import type { OwnedPage } from '../browser/contract.ts'
import type { RouteRefusal, RouteRemoval } from '../browser/routes.ts'
import type { Failure } from '../protocol/failures.ts'
import type { ChildMessage } from '../protocol/messages.ts'
import type { RouteAnswerSummary, RouteReply, RouteRequest } from '../protocol/routes.ts'
import type { TestHost } from './dialogs.ts'
import { originAndPath } from '../browser/page-url.ts'
import { notSupported, undeclared } from '../driver/capabilities.ts'
import { smallestBudget } from '../protocol/deadline.ts'
import { formatSessionId } from '../protocol/evidence.ts'
import { errorMessage, failure, withLocation } from '../protocol/failures.ts'
import { describeRoutePattern, describeRouteRequest, ownDriverRoute, routeRequestProblem, summarizeRouteAnswer } from '../protocol/routes.ts'
import { ruleRefusal } from '../protocol/rules.ts'
import { madeUpAfterSecretCheck, secretPlaceholder } from '../protocol/secret.ts'
import { shorten } from '../protocol/text.ts'

// The engine a page runs on, as a failure names it; a driver of no browser engine is "The browser".
const engineNames: Readonly<Record<string, string>> = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' }

type RouteMessage = Extract<ChildMessage, { type: 'route' }>

/**
 * The parent's side of a test's routes. A change goes to the app's page, which answers once the browser holds what the
 * change asks for, so the test's next command meets it; the answer goes back to the test process, and every change,
 * made or refused, is written down as a `route` event. The routes end with the page: a test's own pages close as it
 * ends, and Retest removes nothing before then. A refused change is the parent's own failure, as a refused wait for a
 * file is, which fails the test whatever its process claims; so is a request whose route's answer the browser refused,
 * which the page failed in its place. A pattern is redacted whole before it is cut, so no part of a secret is left at
 * the cut. A page of the Playwright driver takes routes by Playwright's rules, of the page or of its browser context
 * (C-041, C-042); on a page of Retest's own drivers, what they never built is refused by name, and what they take is
 * checked in the words they always used, so nothing changes there.
 */
export class TestRoutes {
  readonly #host: TestHost
  readonly #running = new Set<number>()

  constructor(host: TestHost) {
    this.#host = host
  }

  /** Hears each request of an app's page whose route's answer the browser refused. Returns a function that stops listening. */
  watch(app: string, page: OwnedPage): () => void {
    const browser = engineNames[page.capabilities.drives] ?? 'The browser'
    return page.onRouteRefused?.((refusal) => this.#refused(app, browser, refusal)) ?? (() => undefined)
  }

  receive(message: RouteMessage): void {
    if (message.testId !== this.#host.testId || message.attemptId !== this.#host.attemptId) return this.#host.violation('sent a route for an inactive test attempt')
    if (this.#running.has(message.id)) return this.#host.violation(`sent route ${message.id} again while the first was still running`)
    const page = this.#host.page(message.app)
    if (page === undefined) return this.#host.violation(`sent a route for the app ${JSON.stringify(message.app)}, which this test does not use`)
    this.#running.add(message.id)
    void this.#change(message, page)
      .catch((error: unknown): RouteReply => ({ ok: false, failure: failure('setup_failed', `Retest could not change the routes: ${errorMessage(error)}`) }))
      .then((reply) => {
        this.#running.delete(message.id)
        this.#settle(message, reply)
      })
  }

  async #change({ request, timeoutMs, location }: RouteMessage, page: OwnedPage): Promise<RouteReply> {
    const refusal = this.#host.refusal()
    if (refusal !== undefined) return { ok: false, failure: withLocation(refusal, location) }
    const problem = routeRequestProblem(request)
    if (problem !== undefined) return { ok: false, failure: problem }
    const remaining = this.#host.remainingMs()
    const budget = Math.max(1, remaining === undefined ? timeoutMs : smallestBudget(timeoutMs, remaining))
    // A page whose driver did not declare routes is never asked, and one that declared them with no way to change them
    // gives the same error.
    const refused = undeclared(page.capabilities, ['routes'])
    if (refused !== undefined) return { ok: false, failure: refused }
    if (page.addRouteIn !== undefined && page.removeRoutesIn !== undefined) return byPlaywright({ add: page.addRouteIn.bind(page), remove: page.removeRoutesIn.bind(page) }, request, budget)
    if (page.addRoute === undefined || page.removeRoute === undefined) return { ok: false, failure: notSupported(page.capabilities, { capability: 'routes' }) }
    const own = ownDriverRoute(request, (cannot, instead) => notSupported(page.capabilities, { capability: 'routes', cannot, instead }))
    if (!own.ok) return own
    if (own.request.kind === 'add') {
      const added = await page.addRoute(own.request.pattern, own.request.answer, budget)
      return added.ok ? { ok: true, kind: 'added' } : added
    }
    const removed = await page.removeRoute(own.request.pattern, budget)
    return removedReply({ kind: 'remove', pattern: own.request.pattern }, removed)
  }

  // A change is written down whether it was made or refused, then answered, its failure redacted, if anyone still waits.
  #settle(message: RouteMessage, reply: RouteReply): void {
    const placed: RouteReply = reply.ok ? reply : { ok: false, failure: withLocation(reply.failure, message.location) }
    this.#emit(message, placed)
    if (!this.#host.answerable()) return
    if (!placed.ok) this.#host.observe(placed.failure)
    this.#host.send({ type: 'route-result', id: message.id, answer: placed.ok ? placed : { ok: false, failure: redacted(placed.failure, this.#host.redact) } })
  }

  #emit({ app, request, stepId, location }: RouteMessage, reply: RouteReply): void {
    const { testId, attemptId } = this.#host
    this.#host.emit({
      type: 'route',
      testId,
      attemptId,
      ...(stepId === undefined ? {} : { stepId }),
      session: app,
      sessionId: formatSessionId(attemptId, app),
      operation: request.kind,
      pattern: request.kind === 'removeAll' ? '' : this.#written(describeRoutePattern(request.pattern)),
      ...(request.scope === 'context' ? { scope: 'context' as const } : {}),
      ...answerOf(request),
      ...(reply.ok && reply.kind === 'removed' ? { removed: reply.removed } : {}),
      ...(location === undefined ? {} : { location }),
      ...(reply.ok ? {} : { failure: redacted(reply.failure, this.#host.redact) }),
    })
  }

  // A request the route matched, whose answer the browser would not take: the page failed it instead, so the test's own
  // answer never reached the page, and the test fails for it. The failure names the engine in use (lane D7, review
  // finding 13).
  #refused(app: string, browser: string, { pattern, url, reason, scope, secret, serviceWorker }: RouteRefusal): void {
    const { testId, attemptId } = this.#host
    const parsed = URL.parse(url)
    const address = this.#host.redact(parsed === null ? url : originAndPath(parsed))
    // No route answered a document a service worker served: the test fails, and no route event is written for it.
    if (serviceWorker === true && secret !== undefined) {
      if (this.#host.answerable()) this.#host.observe(workerAfterSecret({ address, secret }))
      return
    }
    const written = this.#written(pattern)
    const call = scope === 'context' ? 'context.route' : 'page.route'
    const problem: Failure = secret === undefined
      ? { ...failure('setup_failed', this.#host.redact(`${browser} refused the answer ${call}(${pattern}) gave a request for ${address}: ${reason}. Retest failed the request in its place, so the page saw a network error.`)), details: { url: address } }
      : madeUpAfterSecret({ call: this.#host.redact(`${call}(${pattern})`), address, secret })
    const scoped = scope === 'context' ? { scope: 'context' as const } : {}
    this.#host.emit({ type: 'route', testId, attemptId, ...stepOf(this.#host.stepId()), session: app, sessionId: formatSessionId(attemptId, app), operation: 'answer', pattern: written, ...scoped, url: address, failure: problem })
    if (this.#host.answerable()) this.#host.observe(problem)
  }

  // A pattern as an event records it: redacted whole, then cut as messages cut text.
  #written(pattern: string): string {
    return shorten(this.#host.redact(pattern))
  }
}

function stepOf(stepId: string | undefined): { stepId?: string } {
  return stepId === undefined ? {} : { stepId }
}


function answerOf(request: RouteRequest): { answer?: RouteAnswerSummary } {
  return request.kind === 'add' ? { answer: summarizeRouteAnswer(request.answer) } : {}
}

/** A page's routes by Playwright's rules, of the page or of its browser context. */
type PlaywrightRoutes = {
  readonly add: NonNullable<OwnedPage['addRouteIn']>
  readonly remove: NonNullable<OwnedPage['removeRoutesIn']>
}

// A change on a page of the Playwright driver: every form Playwright takes, of the page or of its browser context.
async function byPlaywright(routes: PlaywrightRoutes, request: RouteRequest, budget: number): Promise<RouteReply> {
  const scope = request.scope ?? 'page'
  if (request.kind === 'add') {
    const added = await routes.add(scope, request.pattern, request.answer, budget)
    return added.ok ? { ok: true, kind: 'added' } : added
  }
  const removed = await routes.remove(scope, request.kind === 'remove' ? request.pattern : undefined, budget)
  return removedReply(request, removed)
}

// `unroute` of a pattern no route was added with fails, as it always has; `unrouteAll` of none takes nothing away, as
// in Playwright.
function removedReply(request: Exclude<RouteRequest, { kind: 'add' }>, removed: RouteRemoval): RouteReply {
  if (!removed.ok) return removed
  if (removed.removed > 0 || request.kind === 'removeAll') return { ok: true, kind: 'removed', removed: removed.removed }
  const whose = request.scope === 'context' ? "this page's browser context" : 'this page'
  const message = `${describeRouteRequest(request)} matches no route of ${whose}. Pass the pattern the route was added with, as it was written.`
  return { ok: false, failure: { ...failure('usage', message), details: { removed: 0 } } }
}

function redacted(problem: Failure, redact: (text: string) => string): Failure {
  return { ...problem, message: redact(problem.message) }
}

/**
 * R1's failure for a document a service worker answered after a secret was typed (review 3's finding 5): in a test with
 * a route, the worker's cache may hold a made-up page, so Retest cannot tell it from one, as at the fill.
 *
 * @example workerAfterSecret({ address: 'http://127.0.0.1:4173/help', secret: 'password' }).details?.['reader'] // 'service-worker'
 */
export function workerAfterSecret(arrived: { readonly address: string; readonly secret: string }): Failure {
  const { address, secret } = arrived
  return ruleRefusal('R1', {
    class: 'not_actionable',
    happened: `A service worker answered ${address} after ${secretPlaceholder(secret)} was typed into a page whose fields a document there could read. A route of this test may have filled the worker's cache, so Retest cannot tell whether a made-up response served it.`,
    todo: "Type the secret in a test with no route, or give this target serviceWorkers: 'block'.",
    details: { check: madeUpAfterSecretCheck, url: address, secret, reader: 'service-worker' },
  })
}

/**
 * R1's refusal of a route's made-up answer after a secret was typed (lane D7, D150): the answer would have brought a
 * document that can read the fields of the page the secret went into, so Retest did not serve it.
 *
 * @example madeUpAfterSecret({ call: "page.route('http://127.0.0.1:4173/reader')", address: 'http://127.0.0.1:4173/reader', secret: 'password' }).details?.['rule'] // 'R1'
 */
export function madeUpAfterSecret(refused: { readonly call: string; readonly address: string; readonly secret: string }): Failure {
  const { call, address, secret } = refused
  return ruleRefusal('R1', {
    class: 'not_actionable',
    happened: `${call} made up ${address}, after ${secretPlaceholder(secret)} was typed into a page whose fields a document there could read. Retest did not serve it, so the page saw a network error.`,
    todo: `Make up ${address} in a test that types no secret on its site.`,
    details: { check: madeUpAfterSecretCheck, url: address, secret },
  })
}
