import type { OwnedPage } from '../driver/contract.ts'
import type { UnwaitedDialog } from '../driver/dialogs.ts'
import type { DiagnosticCollection, DiagnosticSink, Observation } from '../diagnostics/observations.ts'
import type { Failure } from '../protocol/failures.ts'
import type { LookConsole, LookConsoleError, LookNetwork, LookRequest } from './wire.ts'
import { sanitizeText, sanitizeUrl } from '../diagnostics/sanitize.ts'
import { unwaitedDialogMessage } from '../protocol/dialogs.ts'
import { errorMessage, failureSchema } from '../protocol/failures.ts'
import { parse } from '../protocol/schema.ts'
import { printable } from '../reporters/format.ts'
import { bounded } from '../runner/bounded.ts'
import { timerMs } from '../runner/timer.ts'

// What a session's screen did between two looks: the dialogs Retest answered, the errors the page's own code wrote or
// never handled, and the requests that failed. The holder starts a watch on a page when the session opens or a run keeps
// its screen, and each look takes what came since the last. It hears the page through the same driver calls a run's
// capture uses, read-only: it sends no input and never reads a page object. Every text is redacted as it arrives, and an
// address keeps only its origin and path, as a run's diagnostics keep it.

/** What a look takes from a watch: what came since the last look, and what each record covers. */
export type WatchedRecords = { readonly dialogs: readonly string[]; readonly console: LookConsole; readonly network: LookNetwork }

// How many of each kind a watch keeps between two looks; the rest are counted.
const keptRecords = 5

// How long the line of a console error a look shows may be, before the look cuts it to its own width.
const longestText = 300

/**
 * One page's watch. `start` begins it; `take` gives what came since the last `take`; `stop` stops hearing the page.
 *
 * @example const watch = await ScreenWatch.start(page, (text) => redactor.redact(text), 10_000)
 */
export class ScreenWatch {
  readonly #redact: (text: string) => string
  readonly #requests = new Map<string, { readonly method: string; readonly url: string }>()
  readonly #stopDialogs: () => void
  #collection: DiagnosticCollection | undefined
  #notCaptured: { readonly console?: string; readonly network?: string } = {}
  #dialogs: string[] = []
  #errors: LookConsoleError[] = []
  #errorCount = 0
  #failed: LookRequest[] = []
  #failedCount = 0
  #lost: string | undefined

  private constructor(page: OwnedPage, redact: (text: string) => string) {
    this.#redact = redact
    this.#stopDialogs = page.onUnwaitedDialog?.((dialog) => this.#heardDialog(dialog)) ?? (() => undefined)
  }

  /**
   * Starts watching `page`: its dialogs at once, and its console and network as its driver collects them, within
   * `timeoutMs`. A driver that collects nothing, or whose collection does not start, is noted, and the look says why.
   */
  static async start(page: OwnedPage, redact: (text: string) => string, timeoutMs: number): Promise<ScreenWatch> {
    const watch = new ScreenWatch(page, redact)
    await watch.#collect(page, timeoutMs)
    return watch
  }

  /** What came since the last call, and from then on nothing of it again. */
  take(): WatchedRecords {
    const dialogs = this.#dialogs
    const errors = this.#errors
    const count = this.#errorCount
    const failed = this.#failed
    const failedCount = this.#failedCount
    this.#dialogs = []
    this.#errors = []
    this.#errorCount = 0
    this.#failed = []
    this.#failedCount = 0
    const consoleReason = this.#notCaptured.console ?? this.#lost
    const networkReason = this.#notCaptured.network ?? this.#lost
    return {
      dialogs,
      console: consoleReason === undefined ? { state: 'captured', count, errors } : { state: 'not-captured', reason: consoleReason },
      network: networkReason === undefined ? { state: 'captured', count: failedCount, failed } : { state: 'not-captured', reason: networkReason },
    }
  }

  /** Stops hearing the page. Safe to repeat. */
  stop(): void {
    this.#stopDialogs()
    this.#collection?.stop()
    this.#collection = undefined
  }

  async #collect(page: OwnedPage, timeoutMs: number): Promise<void> {
    if (page.collectDiagnostics === undefined) {
      const reason = "this browser's driver collects no console or network records"
      this.#notCaptured = { console: reason, network: reason }
      return
    }
    const sink: DiagnosticSink = {
      observe: (observation) => this.#observe(observation),
      unreadable: () => undefined,
      lost: (loss) => {
        this.#lost = `the page stopped being heard: ${this.#redact(loss.reason)}`
      },
    }
    const starting = page.collectDiagnostics(sink, timeoutMs)
    const started = await bounded(starting, timerMs(timeoutMs + 1000))
    // A capture that starts after the watch stopped waiting for it is stopped as it arrives.
    if (started.status !== 'done') void starting.then((late) => late.stop(), () => undefined)
    if (started.status === 'done') {
      this.#collection = started.value
      const { unavailable } = started.value
      this.#notCaptured = {
        ...(unavailable?.console === undefined ? {} : { console: this.#redact(unavailable.console) }),
        ...(unavailable?.network === undefined ? {} : { network: this.#redact(unavailable.network) }),
      }
      return
    }
    const reason = started.status === 'failed' ? this.#redact(startProblem(started.error)) : `the page did not start its capture within ${timeoutMs} ms`
    this.#notCaptured = { console: reason, network: reason }
  }

  #heardDialog(dialog: UnwaitedDialog): void {
    // A dialog that showed while a line ran fails that line, and its answer names it; a look names those between calls.
    if (dialog.during) return
    const text = this.#redact(dialog.message)
    this.#dialogs.push(printable(unwaitedDialogMessage({ type: dialog.type, text, answered: dialog.answered, popup: dialog.popup === true, reader: 'agent' })))
    if (this.#dialogs.length > keptRecords) this.#dialogs.shift()
  }

  #observe(observation: Observation): void {
    switch (observation.kind) {
      case 'console':
        if (observation.level === 'error' && (observation.origin === 'page' || observation.origin === 'worker')) this.#error({ text: observation.text, url: observation.url, line: observation.line })
        return
      case 'runtime_error': {
        const frame = observation.stack[0]
        this.#error({ text: observation.message, url: observation.url ?? frame?.url, line: observation.line ?? frame?.line })
        return
      }
      case 'request':
        this.#requests.set(observation.key, { method: observation.method, url: observation.url })
        return
      // A request is kept only until it is answered or fails, so a page that polls for hours keeps no list that grows.
      case 'response':
        if (observation.status >= 400) this.#request(observation.key, { status: observation.status })
        this.#requests.delete(observation.key)
        return
      case 'failed':
        if (observation.canceled !== true) this.#request(observation.key, { failed: observation.blocked ?? observation.reason })
        this.#requests.delete(observation.key)
        return
      default:
        return
    }
  }

  #error(error: { readonly text: string; readonly url: string | undefined; readonly line: number | undefined }): void {
    this.#errorCount += 1
    if (this.#errors.length >= keptRecords) return
    // The whole text is redacted before it is cut to its first line, so a value that spans a line break is hidden whole.
    const text = printable((this.#redact(sanitizeText(error.text)).split('\n')[0] ?? '').slice(0, longestText))
    const name = error.url === undefined ? undefined : fileName(error.url)
    const place = name === undefined ? {} : { place: this.#redact(error.line === undefined ? name : `${name}:${error.line}`) }
    this.#errors.push({ text, ...place })
  }

  #request(key: string, ending: { readonly status: number } | { readonly failed: string }): void {
    const request = this.#requests.get(key)
    if (request === undefined) return
    this.#failedCount += 1
    if (this.#failed.length >= keptRecords) return
    const path = printable(this.#redact(pathOf(request.url)))
    const end = 'status' in ending ? { status: ending.status } : { failed: printable(this.#redact(ending.failed)) }
    this.#failed.push({ method: printable(request.method), path, ...end })
  }
}

// A request's address as a look shows it: the path, with no query, no fragment and no token, as diagnostics keep it.
function pathOf(url: string): string {
  const kept = sanitizeUrl(url)
  const path = kept.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '')
  return path === '' ? '/' : path
}

function fileName(url: string): string | undefined {
  const path = sanitizeUrl(url).replace(/[?#].*$/, '')
  const name = path.slice(path.lastIndexOf('/') + 1)
  return name === '' ? undefined : name
}

// Why a capture did not start, in the driver's own words when it gave a failure.
function startProblem(error: unknown): string {
  const reported = error instanceof Error && 'failure' in error ? parse(failureSchema, error.failure) : undefined
  const failure: Failure | undefined = reported?.ok === true ? reported.value : undefined
  return failure === undefined ? `Retest could not start the capture: ${errorMessage(error)}` : failure.message
}
