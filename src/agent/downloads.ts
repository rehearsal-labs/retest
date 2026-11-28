import type { DownloadEnd, DownloadStart, PageDownload } from '../browser/contract.ts'
import type { TextRedactor } from '../diagnostics/session-capture.ts'
import type { Failure } from '../protocol/failures.ts'
import type { ArrivedText } from './diagnostics.ts'
import { sanitizeText, sanitizeUrl } from '../diagnostics/sanitize.ts'
import { arrivedText, shownText } from './diagnostics.ts'

// The downloads an agent session's browser context began, held between two reads. The browser saves each in the folder
// the session was opened with, under the name it gives the file, and tells how it goes on its own time: a read tells of
// each download begun since the last one, and again of each still on its way, until a read has told how it ended. Texts
// are redacted, cleaned and cut only as they are read, as diagnostics are, so a secret learned between two reads is
// hidden in what the second one tells. Retest reads nothing of a file, renames none and removes none.

/** The most downloads one read of an agent session's downloads tells of: the newest, when more are to be told. */
export const downloadEntryLimit = 100

/**
 * How a download stands as a read tells it: `in_progress`, with how many bytes had arrived of how many when the browser
 * last said, a total of 0 when the server gave none, and neither from a browser that tells no progress; `completed`,
 * with the absolute `path` of the file the browser saved, in the session's folder under the name the browser gave it,
 * and its `size` in bytes as the browser counted them; or `canceled`, with how many bytes had arrived of how many when
 * the browser says, and the browser's own `reason` when it gives one.
 */
export type AgentDownloadState =
  | { readonly state: 'in_progress'; readonly receivedBytes?: number; readonly totalBytes?: number }
  | { readonly state: 'completed'; readonly path: string; readonly size: number }
  | { readonly state: 'canceled'; readonly receivedBytes?: number; readonly totalBytes?: number; readonly reason?: string }

/**
 * A download the session's browser context began, as one read tells it: `downloadId`, which names it in every read;
 * `suggestedFilename`, the name the browser suggests for it; `url`, the address it came from, with a query, a fragment
 * or a path segment that looks like a token written `…`; `startedIn`, `popup` for a download a page the session's page
 * opened began and `other` for one another page of the context began; and how it stands. Every text is redacted, and
 * `cut` marks a download whose name, address or reason Retest cut past `diagnosticTextLimit`. A path is never cut.
 */
export type AgentDownload = {
  readonly downloadId: string
  readonly suggestedFilename: string
  readonly url: string
  readonly startedIn?: DownloadStart
  readonly cut?: true
} & AgentDownloadState

/**
 * What one read of an agent session's downloads tells: each download begun since the last read, and each still on its
 * way, in the order the browser began them, at most `downloadEntryLimit`, the newest; and `entriesDropped`, how many
 * older ones were left out, which no read tells of again.
 */
export type AgentDownloads = { readonly sessionId: string; readonly entries: readonly AgentDownload[]; readonly entriesDropped: number }

/**
 * An agent session's downloads as its host started them: the log, and the function that stops the log hearing of more;
 * or why the session has none.
 */
export type SessionDownloads = { readonly ok: true; readonly log: DownloadLog; readonly stop: () => void } | { readonly ok: false; readonly failure: Failure }

// A download as the log keeps it until a read has told how it ended: its id, its name and address as they arrived, and
// its end once the browser says.
type Kept = { readonly downloadId: string; readonly download: PageDownload; readonly name: ArrivedText; readonly url: ArrivedText; end: DownloadEnd | undefined }

/**
 * The log an agent session's downloads are told to, and its reads. `read` tells what stands since the last read,
 * redacted, and keeps only the downloads still on their way.
 */
export class DownloadLog {
  readonly #redactor: TextRedactor
  #kept: Kept[] = []
  #dropped = 0
  #began = 0

  constructor(redactor: TextRedactor) {
    this.#redactor = redactor
  }

  /** A download the browser began. Past twice the limit, the oldest are let go, so a page that never stops holds little. */
  began(download: PageDownload): void {
    this.#began += 1
    const kept: Kept = { downloadId: `d${this.#began}`, download, name: arrivedText(download.suggestedFilename), url: arrivedText(download.url), end: undefined }
    this.#kept.push(kept)
    void download.ended.then((end) => {
      kept.end = end
    })
    if (this.#kept.length <= 2 * downloadEntryLimit) return
    const extra = this.#kept.length - downloadEntryLimit
    this.#kept.splice(0, extra)
    this.#dropped += extra
  }

  /** What stands since the last read, the newest `downloadEntryLimit` of it, redacted. A download told as ended is let go. */
  read(): Omit<AgentDownloads, 'sessionId'> {
    const extra = Math.max(0, this.#kept.length - downloadEntryLimit)
    const told = this.#kept.slice(extra)
    const entries = told.map((kept) => this.#shown(kept))
    const dropped = this.#dropped + extra
    this.#kept = told.filter((_kept, index) => entries[index]?.state === 'in_progress')
    this.#dropped = 0
    return { entries, entriesDropped: dropped }
  }

  #shown({ downloadId, download, name, url, end }: Kept): AgentDownload {
    const shownName = shownText(this.#redactor, name, (text) => text)
    const shownUrl = shownText(this.#redactor, url, sanitizeUrl)
    const reason = end?.state === 'canceled' && end.reason !== undefined ? shownText(this.#redactor, arrivedText(end.reason), sanitizeText) : undefined
    const cut = [shownName, shownUrl, reason].some((text) => text !== undefined && text.cut.cut === true) ? { cut: true as const } : {}
    const started = download.startedIn === undefined ? {} : { startedIn: download.startedIn }
    const told = { downloadId, suggestedFilename: shownName.text, url: shownUrl.text, ...started, ...cut }
    if (end === undefined) return { ...told, state: 'in_progress', ...(download.progress() ?? {}) }
    if (end.state === 'completed') return { ...told, state: 'completed', path: this.#redactor.redact(end.filePath), size: end.receivedBytes }
    const counted = end.receivedBytes === undefined || end.totalBytes === undefined ? {} : { receivedBytes: end.receivedBytes, totalBytes: end.totalBytes }
    return { ...told, state: 'canceled', ...counted, ...(reason === undefined ? {} : { reason: reason.text }) }
  }
}
