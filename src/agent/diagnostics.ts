import type { CollectorLoss, DiagnosticCollection, DiagnosticSink, Observation } from '../diagnostics/observations.ts'
import type { TextRedactor } from '../diagnostics/session-capture.ts'
import type { ConsoleLevel, DiagnosticScope } from '../protocol/diagnostics.ts'
import type { Failure } from '../protocol/failures.ts'
import { sanitizeText, sanitizeUrl } from '../diagnostics/sanitize.ts'
import { truncateText } from '../protocol/failures.ts'

// What an agent session's page said and asked for, held between two reads: the console messages and uncaught errors its
// driver's collector heard, and each request with its answer or its failure, in the order the browser told of them. A
// read hands over what arrived since the last one and starts afresh. The browser tells of an event on its own time, so
// what an action caused may arrive after the action's answer, and nothing ties an entry to the action that caused it.
// Texts are redacted, cleaned and cut only as they are read, so a secret learned between two reads is hidden in what the
// second one hands over.

/** The most entries one read of an agent session's diagnostics hands over: the newest, when more arrived since the last read. */
export const diagnosticEntryLimit = 500

/** How many UTF-16 code units of a message, an error, an address or a failure's reason a read keeps at most. */
export const diagnosticTextLimit = 2000

/**
 * One thing an agent session's page said or asked for, `time` being when the browser says it happened. `console` is a
 * console message, with its level and its text as the console shows it. `page_error` is an error the page threw and did
 * not catch (`uncaught`), or a promise it rejected with nobody handling it (`unhandled_rejection`), in the browser's own
 * words. `request` is a request the page sent, which `requestId` names in every read, with its method and its address:
 * the origin and path, a query or fragment written `…`, and a path segment that looks like a token too. `response` is the
 * answer to the request `requestId` names, by its HTTP status, and `request_failed` a request that failed, with the
 * browser's reason, such as `net::ERR_CONNECTION_REFUSED`. Each hop of a redirect is a request of its own. Every text is
 * redacted, and `cut` marks an entry with a text Retest cut: one past `diagnosticTextLimit`, or a method past 32 code
 * units. No header and no body is ever read.
 */
export type AgentDiagnostic =
  | { readonly kind: 'console'; readonly level: ConsoleLevel; readonly text: string; readonly time: string; readonly cut?: true }
  | { readonly kind: 'page_error'; readonly error: 'uncaught' | 'unhandled_rejection'; readonly message: string; readonly time: string; readonly cut?: true }
  | { readonly kind: 'request'; readonly requestId: string; readonly method: string; readonly url: string; readonly time: string; readonly cut?: true }
  | { readonly kind: 'response'; readonly requestId: string; readonly status: number; readonly time: string }
  | { readonly kind: 'request_failed'; readonly requestId: string; readonly reason: string; readonly time: string; readonly cut?: true }

/**
 * What one read of an agent session's diagnostics hands over: the entries that arrived since the last read, in the order
 * the browser told of them, at most `diagnosticEntryLimit`, and `entriesDropped`, how many older ones arrived beyond that
 * and were left out. `scope` is what the driver's collection hears, for console messages and for requests apart: Chrome's
 * hears the page's own document and the frames it renders in its own process, and a dedicated worker's console
 * messages, never a frame of another site, a shared or service worker, or a worker's requests. `eventsMissed` counts the
 * browser's events since the last read that Retest could not read, or that its collector set aside past its own limit,
 * when there were any. `unavailable` names a kind the driver has no source for, with why: none of it is ever listed.
 * `lost` says the collector stopped hearing the page, and why; nothing after that is listed.
 */
export type AgentDiagnostics = {
  readonly sessionId: string
  readonly scope: DiagnosticScope
  readonly entries: readonly AgentDiagnostic[]
  readonly entriesDropped: number
  readonly eventsMissed?: number
  readonly unavailable?: { readonly console?: string; readonly network?: string }
  readonly lost?: string
}

/** An agent session's diagnostics as its host started them: the log and the collection that feeds it, or why there is none. */
export type SessionDiagnostics = { readonly ok: true; readonly log: DiagnosticLog; readonly collection: DiagnosticCollection } | { readonly ok: false; readonly failure: Failure }

/** A text as it arrived, cut on arrival to a few times its limit when it was longer, as `over` says. */
export type ArrivedText = { readonly text: string; readonly over: boolean }

type Kept =
  | { readonly kind: 'console'; readonly level: ConsoleLevel; readonly text: ArrivedText; readonly time: number }
  | { readonly kind: 'page_error'; readonly error: 'uncaught' | 'unhandled_rejection'; readonly message: ArrivedText; readonly time: number }
  | { readonly kind: 'request'; readonly requestId: string; readonly method: ArrivedText; readonly url: ArrivedText; readonly time: number }
  | { readonly kind: 'response'; readonly requestId: string; readonly status: number; readonly time: number }
  | { readonly kind: 'request_failed'; readonly requestId: string; readonly reason: ArrivedText; readonly time: number }

// A text longer than this many times its limit is cut as it arrives, so a huge message costs little to hold.
const arrivalFactor = 4
// A method is a word; a page can write any, so it is cut short.
const methodLength = 32
// How many requests the log remembers the id of while their answers may still come, oldest forgotten first, so a page
// that never ends its requests cannot grow it.
const rememberedRequests = 2000

/**
 * The log an agent session's driver collects into, and its reads. `read` hands over what arrived since the last read,
 * redacted, and keeps nothing of it.
 */
export class DiagnosticLog implements DiagnosticSink {
  readonly #redactor: TextRedactor
  readonly #ids = new Map<string, string>()
  #kept: Kept[] = []
  #dropped = 0
  #missed = 0
  #requests = 0
  #loss: CollectorLoss | undefined

  constructor(redactor: TextRedactor) {
    this.#redactor = redactor
  }

  observe(observation: Observation): void {
    if (this.#loss !== undefined) return
    switch (observation.kind) {
      case 'console':
        return this.#keep({ kind: 'console', level: observation.level, text: arrivedText(observation.text), time: observation.time })
      case 'runtime_error':
        return this.#keep({ kind: 'page_error', error: observation.errorKind, message: arrivedText(observation.message), time: observation.time })
      case 'request':
        return this.#keep({ kind: 'request', requestId: this.#name(observation.key), method: arrivedText(observation.method, methodLength), url: arrivedText(observation.url), time: observation.time })
      case 'response': {
        const requestId = this.#ids.get(observation.key)
        return requestId === undefined ? undefined : this.#keep({ kind: 'response', requestId, status: observation.status, time: observation.time })
      }
      case 'failed': {
        const requestId = this.#ids.get(observation.key)
        this.#ids.delete(observation.key)
        return requestId === undefined ? undefined : this.#keep({ kind: 'request_failed', requestId, reason: arrivedText(observation.reason), time: observation.time })
      }
      case 'finished':
      case 'left':
        this.#ids.delete(observation.key)
        return
      case 'data':
      case 'revoked':
        return
    }
  }

  unreadable(): void {
    this.#missed += 1
  }

  limited(_method: string, count: number): void {
    if (Number.isSafeInteger(count) && count > 0) this.#missed += count
  }

  lost(loss: CollectorLoss): void {
    this.#loss ??= loss
  }

  /** What arrived since the last read, the newest `diagnosticEntryLimit` of it, redacted, and starts afresh. */
  read(): Omit<AgentDiagnostics, 'sessionId' | 'scope' | 'unavailable'> {
    const extra = Math.max(0, this.#kept.length - diagnosticEntryLimit)
    const entries = this.#kept.slice(extra).map((entry) => this.#shown(entry))
    const dropped = this.#dropped + extra
    const missed = this.#missed
    this.#kept = []
    this.#dropped = 0
    this.#missed = 0
    const loss = this.#loss
    return { entries, entriesDropped: dropped, ...(missed === 0 ? {} : { eventsMissed: missed }), ...(loss === undefined ? {} : { lost: this.#lostWords(loss) }) }
  }

  // Each request is named once, in the order the page sent them, and remembered while its answer may still come.
  #name(key: string): string {
    this.#requests += 1
    const requestId = `n${this.#requests}`
    this.#ids.set(key, requestId)
    if (this.#ids.size > rememberedRequests) {
      const oldest = this.#ids.keys().next()
      if (oldest.done !== true) this.#ids.delete(oldest.value)
    }
    return requestId
  }

  // Past twice the limit, the oldest are let go, so a page that logs without end between two reads holds little.
  #keep(entry: Kept): void {
    this.#kept.push(entry)
    if (this.#kept.length <= 2 * diagnosticEntryLimit) return
    const extra = this.#kept.length - diagnosticEntryLimit
    this.#kept.splice(0, extra)
    this.#dropped += extra
  }

  #shown(entry: Kept): AgentDiagnostic {
    const time = isoTime(entry.time)
    switch (entry.kind) {
      case 'console': {
        const { text, cut } = shownText(this.#redactor, entry.text, sanitizeText)
        return { kind: 'console', level: entry.level, text, time, ...cut }
      }
      case 'page_error': {
        const { text, cut } = shownText(this.#redactor, entry.message, sanitizeText)
        return { kind: 'page_error', error: entry.error, message: text, time, ...cut }
      }
      case 'request': {
        const url = shownText(this.#redactor, entry.url, sanitizeUrl)
        const method = shownText(this.#redactor, entry.method, (text) => text, methodLength)
        const cut = Object.keys(url.cut).length > 0 ? url.cut : method.cut
        return { kind: 'request', requestId: entry.requestId, method: method.text, url: url.text, time, ...cut }
      }
      case 'response':
        return { kind: 'response', requestId: entry.requestId, status: entry.status, time }
      case 'request_failed': {
        const { text, cut } = shownText(this.#redactor, entry.reason, sanitizeText)
        return { kind: 'request_failed', requestId: entry.requestId, reason: text, time, ...cut }
      }
    }
  }

  #lostWords(loss: CollectorLoss): string {
    if (loss.kind === 'page_crashed') return 'The page crashed, and nothing it said or asked for after that was collected.'
    return `The connection to the page ended, and nothing it said or asked for after that was collected: ${this.#redactor.redact(loss.reason)}`
  }
}

/**
 * A text as a session keeps it until a read: whole, or cut to `arrivalFactor` times `limit` when it is longer, so a huge
 * text costs little to hold.
 *
 * @example arrivedText('Could not save').over // false
 */
export function arrivedText(text: string, limit: number = diagnosticTextLimit): ArrivedText {
  const most = limit * arrivalFactor
  return text.length <= most ? { text, over: false } : { text: truncateText(text, most).text, over: true }
}

/**
 * A text as a read hands it over. It is redacted whole first, so a secret is found before cleaning changes it, then
 * `clean` cleans it, and only then is it cut to `limit`; `cut` is `{ cut: true }` for a text cut either time. One cut on
 * arrival is read holding back a tail that may begin a secret, so no half of a value is left behind.
 *
 * @example shownText(redactor, arrivedText('Signed in as hunter22'), sanitizeText).text // 'Signed in as {{password}}'
 */
export function shownText(redactor: TextRedactor, text: ArrivedText, clean: (text: string) => string, limit: number = diagnosticTextLimit): { text: string; cut: { cut?: true } } {
  const redacted = text.over ? redactor.scan(text.text, true).text : redactor.redact(text.text)
  const kept = truncateText(clean(redacted), limit)
  return { text: kept.text, cut: text.over || kept.truncated ? { cut: true } : {} }
}

function isoTime(milliseconds: number): string {
  const date = new Date(milliseconds)
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
}
