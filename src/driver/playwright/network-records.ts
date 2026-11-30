import type { WebEngine } from '../../browser/contract.ts'
import type { DiagnosticCollection, DiagnosticSink, ObservedFrame, Observation } from '../../diagnostics/observations.ts'
import type { ConsoleLevel, DiagnosticScope, FrameRole, ScopeArea } from '../../protocol/diagnostics.ts'
import type { BrowserContext, ConsoleMessage, JSHandle, Page, Request, Response } from './library.ts'
import type { RouteMark } from './network-routes.ts'
import type { PageSession } from './session.ts'
import { isGuardReport } from './guard.ts'
import { frameOf } from './network-documents.ts'

// Lane B4, the console and network records on the Playwright driver, from the page's own events: `console`,
// `pageerror`, `request`, `response`, `requestfinished` and `requestfailed`, and on Chromium the context's events of a
// service worker. The collector hands the parent what Playwright told, read but not cleaned, redacted, cut or numbered:
// the parent's session capture does that, so a page's text is redacted before it is cleaned and cut (R1). It never asks
// for a header's value but the content type's, never for a body, never writes a HAR, and never reads a page object:
// a message's text comes from Playwright's own preview of each argument, made as the message arrived, and never from
// `jsonValue()` or `getProperties()`, which run the page's own code (probe A6, D33).

/** The areas a web page's records can come from, each of which a scope names as covered or not. */
const webAreas: readonly ScopeArea[] = ['top_level_document', 'same_process_frames', 'out_of_process_frames', 'dedicated_workers', 'shared_workers', 'service_workers']

// What every engine covers on Playwright: the page and every frame in it, of its own site or another, and its dedicated
// workers (C-102). A service worker's own messages and requests are Chromium's alone, and a shared worker is out of
// reach on every engine.
const coveredEverywhere: readonly ScopeArea[] = ['top_level_document', 'same_process_frames', 'out_of_process_frames', 'dedicated_workers']

const everyEngine =
  "Playwright names each request by the frame that made it, so a dedicated worker's request is recorded as its page's. A console message names its frame when its place is the address of one frame of the page, and none otherwise. Playwright does not say whether a runtime error was thrown or a promise was rejected, so each is recorded as uncaught. A response names no protocol and no cache, and a finished request no transferred bytes, since Playwright gives none of them as it happens. An object Chromium or WebKit shortened in its preview of a logged value is written (cut), with none of it kept."

const engineReasons: Readonly<Record<WebEngine, string>> = {
  chromium: `${everyEngine} A service worker's own messages and requests are recorded, Chromium being the one engine Playwright hears them on.`,
  firefox: `${everyEngine} Firefox gives no preview of a logged object, so a message writes an object it was given as JSHandle@object, and says less than on Chromium or WebKit. A service worker's own messages and requests are not heard on Firefox.`,
  webkit: `${everyEngine} WebKit names a rejected promise as one, so such an error is recorded as an unhandled rejection. Whether a service worker answered a response is not said on WebKit, and a service worker's own messages and requests are not heard.`,
}

/**
 * What a page's records cover on the Playwright driver on `engine`: the page, every frame of its own site or another,
 * and its dedicated workers; a service worker on Chromium only; never a shared worker.
 *
 * @example playwrightScope('firefox').console.notCovered // ['shared_workers', 'service_workers']
 */
export function playwrightScope(engine: WebEngine): DiagnosticScope {
  const covered = engine === 'chromium' ? [...coveredEverywhere, 'service_workers' as const] : [...coveredEverywhere]
  const notCovered = webAreas.filter((area) => !covered.includes(area))
  return { engine, source: 'page_target', console: { covered, notCovered }, network: { covered: [...covered], notCovered: [...notCovered] }, reason: engineReasons[engine] }
}

// The console types whose severity is not information, and the levels the browser's own entries carry.
const consoleLevels: Readonly<Record<string, ConsoleLevel>> = { debug: 'debug', verbose: 'debug', warning: 'warning', error: 'error', assert: 'error' }
// A redirect the browser follows has one of these statuses and a place to go; its next hop is told as a new request.
const redirectStatuses: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
// The words each engine gives a request the page or a navigation cancelled, which is no failure of the network.
const cancelledWords = /^(?:net::ERR_ABORTED|NS_BINDING_ABORTED|cancelled|Load request cancelled)$/i
// A value Chromium or WebKit shortened in its preview, keeping its start and its end around this mark.
const shortened = '…'
/** What stands in for an object whose preview the engine shortened, of which nothing is kept. */
export const cutObject = '(cut)'

/** One request hop the collector follows: its key, its chain of redirects and its place in it. */
type Hop = { readonly key: string; readonly chain: string; readonly number: number }

// Today's records name a resource type as Chrome's protocol does; Playwright gives the same names in lower case.
const resourceTypes: Readonly<Record<string, string>> = {
  document: 'Document',
  stylesheet: 'Stylesheet',
  image: 'Image',
  media: 'Media',
  font: 'Font',
  script: 'Script',
  texttrack: 'TextTrack',
  xhr: 'XHR',
  fetch: 'Fetch',
  prefetch: 'Prefetch',
  eventsource: 'EventSource',
  websocket: 'WebSocket',
  manifest: 'Manifest',
  signedexchange: 'SignedExchange',
  ping: 'Ping',
  cspreport: 'CSPViolationReport',
  preflight: 'Preflight',
  other: 'Other',
}

// The collectors of each browser context, oldest first. Only the first hears the context's service workers, so each of
// their lines is recorded once for the context, however many of its pages, popups among them, collect records; when it
// stops, the next one hears them from then on.
const contextCollectors = new WeakMap<BrowserContext, PlaywrightRecords[]>()

export type PlaywrightRecordsOptions = {
  readonly session: PageSession
  readonly sink: DiagnosticSink
  /** What one of the page's routes did to a request, for the hop it answered. */
  readonly markOf: (request: Request) => RouteMark | undefined
  /** Bounds the hops followed at once even when the sink has already filled its artifact budget. */
  readonly maxTrackedRequests?: number
}

/**
 * Collects one Playwright page's console messages, runtime errors and request hops into a sink. It listens from the
 * moment it is made, before the page's first navigation, and sends nothing to the page. A redirect's next hop is a
 * request of its own under the same chain, numbered on; each hop is keyed `<chain>#<number>`.
 */
export class PlaywrightRecords implements DiagnosticCollection {
  readonly scope: DiagnosticScope
  readonly #session: PageSession
  readonly #sink: DiagnosticSink
  readonly #markOf: PlaywrightRecordsOptions['markOf']
  readonly #maxTrackedRequests: number
  // Every hop heard, kept after it ends so a redirect's next hop finds its chain, and the hops still open.
  readonly #hops = new WeakMap<Request, Hop>()
  readonly #openHops = new WeakSet<Request>()
  readonly #answered = new WeakSet<Request>()
  readonly #stops: (() => void)[] = []
  #open = 0
  #chains = 0
  #errors = 0
  #stopped = false

  constructor({ session, sink, markOf, maxTrackedRequests = 1000 }: PlaywrightRecordsOptions) {
    if (!Number.isSafeInteger(maxTrackedRequests) || maxTrackedRequests < 1) throw new RangeError('The collector request limit must be a positive safe integer.')
    this.scope = playwrightScope(session.engine)
    this.#session = session
    this.#sink = sink
    this.#markOf = markOf
    this.#maxTrackedRequests = maxTrackedRequests
    const { page } = session
    // On Chromium a service worker's lines and requests reach every page it controls as well as its context; the
    // context's first collector records them, once, so a page's own collector leaves them (measured on 1.65.1).
    const ofWorker = (worker: ReturnType<ConsoleMessage['worker']>): boolean => session.engine === 'chromium' && worker !== null && session.context.serviceWorkers().includes(worker)
    const fromWorker = (request: Request): boolean => session.engine === 'chromium' && request.serviceWorker() !== null
    const message = this.#guarded('console', (heard: ConsoleMessage) => (ofWorker(heard.worker()) ? undefined : this.#console(heard)))
    const pageError = this.#guarded('pageerror', (error: Error) => this.#pageError(error))
    const sent = this.#guarded('request', (request: Request) => (fromWorker(request) ? undefined : this.#request(request)))
    const answered = this.#guarded('response', (response: Response) => (fromWorker(response.request()) ? undefined : this.#response(response)))
    const finished = this.#guarded('requestfinished', (request: Request) => (fromWorker(request) ? undefined : this.#finished(request)))
    const failed = this.#guarded('requestfailed', (request: Request) => (fromWorker(request) ? undefined : this.#failed(request)))
    const crashed = (): void => this.#lose('page_crashed', 'the page crashed')
    const closed = (): void => this.#lose('connection_lost', session.lost() ?? 'the page was closed')
    page.on('console', message)
    page.on('pageerror', pageError)
    page.on('request', sent)
    page.on('response', answered)
    page.on('requestfinished', finished)
    page.on('requestfailed', failed)
    page.on('crash', crashed)
    page.on('close', closed)
    this.#stops.push(() => {
      page.off('console', message)
      page.off('pageerror', pageError)
      page.off('request', sent)
      page.off('response', answered)
      page.off('requestfinished', finished)
      page.off('requestfailed', failed)
      page.off('crash', crashed)
      page.off('close', closed)
    })
    if (session.engine === 'chromium') this.#joinContext()
  }

  stop(): void {
    if (this.#stopped) return
    this.#stopped = true
    for (const stop of this.#stops.splice(0)) stop()
    this.#leaveContext()
  }

  #joinContext(): void {
    const { context } = this.#session
    const collectors = contextCollectors.get(context) ?? []
    contextCollectors.set(context, collectors)
    collectors.push(this)
    if (collectors.length === 1) this.#listenToServiceWorkers()
  }

  #leaveContext(): void {
    const collectors = contextCollectors.get(this.#session.context)
    const place = collectors?.indexOf(this) ?? -1
    if (collectors === undefined || place === -1) return
    collectors.splice(place, 1)
    const next = collectors[0]
    if (place === 0 && next !== undefined) next.#listenToServiceWorkers()
  }

  // A service worker's own messages and requests reach its context, not the page: only those are taken from there, and
  // only by the context's first collector, so nothing of the page, of a popup in the same context or of the worker is
  // recorded twice.
  #listenToServiceWorkers(): void {
    const { context } = this.#session
    const fromWorker = (request: Request): boolean => request.serviceWorker() !== null
    const message = this.#guarded('console', (heard: ConsoleMessage) => {
      if (heard.page() === null && heard.worker() !== null) this.#console(heard)
    })
    const sent = this.#guarded('request', (request: Request) => (fromWorker(request) ? this.#request(request) : undefined))
    const answered = this.#guarded('response', (response: Response) => (fromWorker(response.request()) ? this.#response(response) : undefined))
    const finished = this.#guarded('requestfinished', (request: Request) => (fromWorker(request) ? this.#finished(request) : undefined))
    const failed = this.#guarded('requestfailed', (request: Request) => (fromWorker(request) ? this.#failed(request) : undefined))
    context.on('console', message)
    context.on('request', sent)
    context.on('response', answered)
    context.on('requestfinished', finished)
    context.on('requestfailed', failed)
    this.#stops.push(() => {
      context.off('console', message)
      context.off('request', sent)
      context.off('response', answered)
      context.off('requestfinished', finished)
      context.off('requestfailed', failed)
    })
  }

  // Each event is read inside a guard: one Retest cannot read is counted under the kind it feeds, by Playwright's name
  // for the event, never guessed at, and nothing is heard once the collector stopped.
  #guarded<T>(event: string, handle: (value: T) => void): (value: T) => void {
    return (value: T): void => {
      if (this.#stopped) return
      try {
        handle(value)
      } catch {
        this.#sink.unreadable(event)
      }
    }
  }

  #observe(observation: Observation): void {
    if (!this.#stopped) this.#sink.observe(observation)
  }

  #lose(kind: 'page_crashed' | 'connection_lost', reason: string): void {
    if (this.#stopped) return
    this.#sink.lost({ kind, reason, time: Date.now() })
    this.stop()
  }

  // A message the page's code wrote has arguments, each read from Playwright's own preview of it; one the browser wrote
  // itself, as for a resource that failed to load, has none and only its text. WebKit sends the page's `console.count`
  // as a message at the debug level with no arguments, which Playwright gives as `debug`: it is recorded as the page's
  // `count`, as Retest's own WebKit driver recorded it.
  #console(message: ConsoleMessage): void {
    // The guard on input reports a select's choice to Retest through the console; that is Retest's, not the page's.
    if (isGuardReport(message.text())) return
    const args = message.args()
    const worker = message.worker()
    const text = args.length === 0 ? message.text() : args.map(argumentText).join(' ')
    const count = this.#session.engine === 'webkit' && message.type() === 'debug' && args.length === 0 && text !== ''
    const origin = worker !== null ? 'worker' : args.length === 0 && text !== '' && !count ? 'browser' : 'page'
    const type = count ? 'count' : message.type()
    const location = message.location()
    const place = location.url === '' ? {} : { url: location.url, line: location.line + 1, column: location.column + 1 }
    const frame = worker === null ? frameNamed(this.#session.page, location.url) : undefined
    this.#observe({
      kind: 'console',
      consoleType: type,
      level: consoleLevels[type] ?? 'info',
      origin,
      text,
      time: message.timestamp(),
      ...place,
      ...(frame === undefined ? {} : { frame }),
    })
  }

  #pageError(error: Error): void {
    const stack = stackFrames(error.stack ?? '')
    const [top] = stack
    const frame = top?.url === undefined ? undefined : frameNamed(this.#session.page, top.url)
    this.#errors += 1
    this.#observe({
      kind: 'runtime_error',
      key: `pw${this.#errors}`,
      errorKind: this.#session.engine === 'webkit' && error.name === 'Unhandled Promise Rejection' ? 'unhandled_rejection' : 'uncaught',
      message: errorText(error),
      time: Date.now(),
      ...(top === undefined ? {} : { ...(top.url === undefined ? {} : { url: top.url }), line: top.line, column: top.column }),
      ...(frame === undefined ? {} : { frame }),
      stack,
    })
  }

  // A redirect's next hop names the hop before it. A `data:` address reaches no network and is not a request.
  #request(request: Request): void {
    if (/^data:/i.test(request.url())) return
    const previous = request.redirectedFrom()
    const before = previous === null ? undefined : this.#hops.get(previous)
    if (previous !== null && before !== undefined) this.#untoldRedirect(previous, before)
    if (before === undefined && this.#open >= this.#maxTrackedRequests) {
      if (this.#sink.limited !== undefined) this.#sink.limited('request', 1)
      else this.#sink.unreadable('request')
      return
    }
    const chain = before?.chain ?? `r${++this.#chains}`
    const number = before === undefined ? 1 : before.number + 1
    const hop: Hop = { key: `${chain}#${number}`, chain, number }
    this.#hops.set(request, hop)
    this.#openHops.add(request)
    this.#open += 1
    const frame = this.#frameOf(request)
    this.#observe({
      kind: 'request',
      key: hop.key,
      method: request.method(),
      url: request.url(),
      resourceType: resourceTypeOf(request.resourceType()),
      time: Date.now(),
      ...(frame === undefined ? {} : { frame }),
      ...(before === undefined ? {} : { redirectedFrom: before.key }),
    })
  }

  // A response that redirects names the hop it leads to before that hop is told; one the browser does not follow names
  // a hop that never comes, which the parent then drops.
  #response(response: Response): void {
    const request = response.request()
    const hop = this.#hops.get(request)
    if (hop === undefined || !this.#openHops.has(request)) return
    this.#answered.add(request)
    const status = response.status()
    const headers = response.headers()
    const mediaType = headers['content-type']?.split(';')[0]?.trim()
    const servedBy = this.#session.engine === 'webkit' ? undefined : response.fromServiceWorker()
    const redirects = redirectStatuses.has(status) && headers['location'] !== undefined
    const mark = this.#markOf(request)
    this.#observe({
      kind: 'response',
      key: hop.key,
      status,
      ...(response.statusText() === '' ? {} : { statusText: response.statusText() }),
      ...(mediaType === undefined || mediaType === '' ? {} : { contentType: mediaType }),
      time: Date.now(),
      ...(typeof servedBy === 'boolean' ? { serviceWorker: servedBy } : {}),
      ...(redirects ? { redirectedTo: `${hop.chain}#${hop.number + 1}` } : {}),
      ...(mark === undefined ? {} : { route: mark.route, ...scopeOf(mark) }),
    })
  }

  #finished(request: Request): void {
    const hop = this.#close(request)
    if (hop === undefined) return
    this.#observe({ kind: 'finished', key: hop.key, time: Date.now(), ...durationOf(request) })
  }

  #failed(request: Request): void {
    const hop = this.#close(request)
    if (hop === undefined) return
    const reason = request.failure()?.errorText ?? 'the request failed'
    const mark = this.#markOf(request)
    this.#observe({
      kind: 'failed',
      key: hop.key,
      time: Date.now(),
      ...durationOf(request),
      reason,
      ...(mark === undefined && cancelledWords.test(reason) ? { canceled: true as const } : {}),
      ...(mark === undefined ? {} : { route: mark.route, ...scopeOf(mark) }),
      ...(mark?.refused === undefined ? {} : { routeRefused: mark.refused }),
    })
  }

  // Playwright's Firefox tells no response for a hop a route answered with a redirect the browser followed: the route's
  // own answer is that response, so it is recorded from the route, with the hop the redirect led to.
  #untoldRedirect(previous: Request, before: Hop): void {
    if (!this.#openHops.has(previous) || this.#answered.has(previous)) return
    const mark = this.#markOf(previous)
    if (mark?.status === undefined) return
    this.#answered.add(previous)
    this.#observe({ kind: 'response', key: before.key, status: mark.status, time: Date.now(), redirectedTo: `${before.chain}#${before.number + 1}`, route: mark.route, ...scopeOf(mark) })
    this.#close(previous)
    this.#observe({ kind: 'finished', key: before.key, time: Date.now() })
  }

  #close(request: Request): Hop | undefined {
    const hop = this.#hops.get(request)
    if (hop === undefined || !this.#openHops.has(request)) return undefined
    this.#openHops.delete(request)
    this.#open -= 1
    return hop
  }

  #frameOf(request: Request): FrameRole | undefined {
    const frame = frameOf(request)
    if (frame === undefined) return undefined
    return frame === this.#session.page.mainFrame() ? 'main' : 'child'
  }
}

/**
 * One argument of a console message as text, from Playwright's own preview: a value as written, an object as the engine
 * previewed it, an element as Playwright names one. An object the engine shortened, keeping a value's start and end
 * around `…`, is `(cut)`: a secret cut in two is no longer one the redactor can find, so none of it is kept.
 *
 * @example argumentText(handle) // '{saved: true, title: Release checklist}'
 */
export function argumentText(handle: JSHandle): string {
  if (handle.asElement() !== null) return 'JSHandle@node'
  const preview = handle.toString()
  return isShortenedObject(preview) ? cutObject : preview
}

/**
 * Whether a preview is an object or an array the engine shortened: it opens and closes as one, and holds the mark the
 * engine puts where it cut a value.
 *
 * @example isShortenedObject('{token: abc…xyz}') // true
 */
export function isShortenedObject(preview: string): boolean {
  const wrapped = (preview.startsWith('{') && preview.endsWith('}')) || (preview.startsWith('[') && preview.endsWith(']'))
  return wrapped && preview.includes(shortened)
}

/**
 * A runtime error's message as the record keeps it: its name and its message, as a console shows an error.
 *
 * @example errorText(Object.assign(new Error('boom'), { name: 'TypeError' })) // 'TypeError: boom'
 */
export function errorText(error: Error): string {
  if (error.name === '') return error.message
  if (error.message === '') return error.name
  return `${error.name}: ${error.message}`
}

// A stack line as Playwright writes it on every engine: `    at name (address:line:column)` or `    at address:line:column`.
const stackLine = /^\s*at (?:(.*?) \()?(.*):(\d+):(\d+)\)?$/

/**
 * The frames of an error's stack as Playwright gives it, lines and columns from 1, in order. A line that names no place,
 * such as `at new Promise (<anonymous>)`, is left out.
 *
 * @example stackFrames('Error: boom\n    at run (http://127.0.0.1:4173/app.js:4:9)') // [{ function: 'run', url: 'http://127.0.0.1:4173/app.js', line: 4, column: 9 }]
 */
export function stackFrames(stack: string): ObservedFrame[] {
  return stack.split('\n').flatMap((line): ObservedFrame[] => {
    const read = stackLine.exec(line)
    if (read === null) return []
    const [, name, url = '', row = '1', column = '1'] = read
    return [{ ...(name === undefined || name === '' ? {} : { function: name }), ...(url === '' ? {} : { url }), line: Math.max(1, Number(row)), column: Math.max(1, Number(column)) }]
  })
}

// A console message or an error names its frame when its place is the address of the page's main frame alone, or of
// child frames alone; a script loaded from an address of its own names none.
function frameNamed(page: Page, url: string): FrameRole | undefined {
  if (url === '') return undefined
  const address = withoutFragment(url)
  const main = page.mainFrame()
  const matching = page.frames().filter((frame) => withoutFragment(frame.url()) === address)
  if (matching.length === 0) return undefined
  if (matching.every((frame) => frame === main)) return 'main'
  return matching.every((frame) => frame !== main) ? 'child' : undefined
}

function withoutFragment(url: string): string {
  const hash = url.indexOf('#')
  return hash === -1 ? url : url.slice(0, hash)
}

/**
 * A resource type as today's records name it, from Playwright's name for it.
 *
 * @example resourceTypeOf('xhr') // 'XHR'
 */
export function resourceTypeOf(type: string): string {
  return resourceTypes[type] ?? `${type.slice(0, 1).toUpperCase()}${type.slice(1)}`
}

// The browser's own measure of a hop, from its start to its end; one it did not give measures nothing, and is left out.
function durationOf(request: Request): { durationMs?: number } {
  const end = request.timing().responseEnd
  return end >= 0 ? { durationMs: Math.round(end * 1000) / 1000 } : {}
}

// A route of the page's browser context is named as such in the records (lane D4, C-042).
function scopeOf(mark: RouteMark): { routeScope?: 'context' } {
  return mark.scope === 'context' ? { routeScope: 'context' } : {}
}
