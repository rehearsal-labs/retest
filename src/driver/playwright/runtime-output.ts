import type { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { sanitizeText } from '../../diagnostics/sanitize.ts'

// Lane B7, the browser's own output in its log. Playwright reads the browser's stdout and stderr itself and gives them
// only to its own debug log, which Retest keeps shut, and to no option of `launch()`: its `logger` hears Playwright's
// calls, and `launchServer()`'s hears every protocol message, typed text included, so neither is ever set. The server's
// process is the one place the output can be read, beside Playwright: each line goes to the browser's log through the
// run's redactor, whole, so a secret split across two reads of the pipe is still one line when it is redacted. What the
// browser printed before the launch returned stays in Playwright's own launch log.
//
// A browser prints what a page did. Firefox writes every uncaught error of a page to stderr as `JavaScript error: <the
// script's whole address>, line <n>: <message>`, with the address's user name, password, query and fragment, which the
// console and network records leave out. So each line also passes the records' own rule for addresses in text
// (`sanitizeText`), after the redactor, as a record's text does: the log keeps nothing the records mask.

/** The longest line of the browser's output the log keeps; a longer one is left out, saying so, rather than cut. */
export const outputLineLimit: number = 1024 * 1024

/**
 * Writes each line `streams` carry, from now on, through `write`: redacted by `redact` first when there is one, then
 * with every address in it as the records keep one (origin and path; no credentials, query, fragment or token-like
 * segment). A line longer than `outputLineLimit` is left out and a line says so, since cutting it could split a secret
 * the redactor would then miss. Reading the streams takes nothing from Playwright, which reads them too.
 *
 * @example keepBrowserOutput([child.stdout, child.stderr], (line) => appendFileSync(logFile, `${line}\n`), redact)
 */
export function keepBrowserOutput(streams: readonly (Readable | null)[], write: (line: string) => void, redact: ((text: string) => string) | undefined): void {
  for (const stream of streams) {
    if (stream === null) continue
    let pending = ''
    let skipping = false
    // A character the pipe splits between two reads is joined again before the line is read.
    const decoder = new StringDecoder('utf8')
    const writeLine = (line: string): void => write(sanitizeText(redact === undefined ? line : redact(line)))
    stream.on('data', (chunk: Buffer | string) => {
      pending += typeof chunk === 'string' ? chunk : decoder.write(chunk)
      for (let end = pending.indexOf('\n'); end !== -1; end = pending.indexOf('\n')) {
        const line = pending.slice(0, end).replace(/\r$/, '')
        pending = pending.slice(end + 1)
        if (skipping) skipping = false
        else writeLine(line)
      }
      if (pending.length > outputLineLimit) {
        if (!skipping) write(`[retest] A line of the browser's output longer than ${outputLineLimit} characters was left out.`)
        skipping = true
        pending = ''
      }
    })
    stream.once('end', () => {
      pending += decoder.end()
      if (pending !== '' && !skipping) writeLine(pending)
      pending = ''
    })
  }
}
