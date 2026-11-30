import type { PageReading, TextQuery } from '../../browser/contract.ts'
import type { Playwright } from './library.ts'
import type { PageSession } from './session.ts'
import { randomBytes } from 'node:crypto'
import { BrowserError } from '../../browser/browser-error.ts'
import { titleReadLimit } from '../../protocol/page-facts.ts'
import { Call } from './call.ts'
import { connectionEnded, failureFromPlaywright, isBetweenDocuments } from './errors.ts'

// Lane B7, the page's text for host checks, read where the page cannot change the answer. A finder registered with
// `contentScript` runs in Playwright's own world on all three engines (probe A1): the page's scripts share the document
// with it, but not one function, so replacing `innerText`, `includes` or `JSON.parse` in the page changes nothing it
// reads. The finder answers each question by the one element it keeps, the document's body, or none: whether the
// document has a body, and whether its visible text holds a query. Only those answers and the title, which Playwright
// also reads in its own world, leave the page; the text itself never does.

// Made once per process, so no test's string can name the finder.
const finderName = `retest_page_reading_${randomBytes(8).toString('hex')}`

// The finder, as Playwright evaluates it in its own world of every document a query reaches. Its selector is the
// question, as JSON, written so the selector holds no quote, bracket or `>>`.
const finderSource = String.raw`({
  queryAll(root, body) {
    const asked = JSON.parse(decodeURIComponent(body))
    const document = root.nodeType === 9 ? root : root.ownerDocument
    const page = document === null ? null : document.body
    if (page === null || page === undefined) return []
    if (asked.kind === 'body') return [page]
    const normalize = (text) => text.trim().replace(/\s+/g, ' ')
    const text = normalize(page.innerText)
    const wanted = normalize(asked.text)
    const holds = asked.ignoreCase ? text.toLowerCase().includes(wanted.toLowerCase()) : text.includes(wanted)
    return holds ? [page] : []
  },
  query(root, body) {
    return this.queryAll(root, body)[0] ?? null
  },
})`

type Question = { readonly kind: 'body' } | { readonly kind: 'text'; readonly text: string; readonly ignoreCase: boolean }

const registered = new WeakMap<Playwright, Promise<void>>()

/**
 * Registers the finder that reads the page's text with the library, once, before the first browser context opens:
 * Playwright hands every context the finders registered by then.
 */
export function registerPageReading(library: Playwright): Promise<void> {
  let registering = registered.get(library)
  if (registering === undefined) {
    registering = library.selectors.register(finderName, { content: finderSource }, { contentScript: true })
    registered.set(library, registering)
  }
  return registering
}

// How long a read that saw a document commit while it ran pauses before it reads again.
const againPauseMs = 20

/**
 * Reads the page's address, its title and whether its visible text holds each query, within `timeoutMs`, for host
 * checks. Sends no input. While the main frame is opening another document it reads nothing and says `navigating`. A
 * read that saw the frame commit while it ran reads again, so every answer comes from one document.
 */
export async function readPageText(session: PageSession, queries: readonly TextQuery[], timeoutMs: number): Promise<PageReading> {
  const call = new Call({ timeoutMs })
  const command = 'read the page'
  await session.navigation.settleTitles(call.deadline)
  for (;;) {
    const lost = session.lost()
    if (lost !== undefined) throw new BrowserError(connectionEnded(command, false, lost))
    const navigating: PageReading = { url: session.navigation.url, navigating: true, found: [] }
    if (session.navigation.opening() !== undefined) return navigating
    const commits = session.navigation.commits
    try {
      const body = await holds(session, call, { kind: 'body' })
      const found: boolean[] = []
      for (const query of queries) found.push(body && (await holds(session, call, { kind: 'text', text: query.text, ignoreCase: query.ignoreCase })))
      const title = cutTitle(await call.within(session.page.title()))
      if (session.navigation.opening() !== undefined) return navigating
      if (session.navigation.commits !== commits) {
        await call.pause(againPauseMs)
        continue
      }
      return { url: session.navigation.url, ...(title === '' ? {} : { title }), navigating: false, found, ...(body ? {} : { body: false as const }) }
    } catch (error) {
      if (isBetweenDocuments(error)) return navigating
      throw new BrowserError(failureFromPlaywright(error, { command, timeoutMs, inputSent: false, lost: session.lost() }), { cause: error })
    }
  }
}

// Whether the finder keeps the body for this question, asked in Playwright's own world of the main frame's document.
async function holds(session: PageSession, call: Call, question: Question): Promise<boolean> {
  const selector = `${finderName}=${selectorBody(question)}`
  return (await call.within(session.page.locator(selector).count())) > 0
}

// The question as a selector body: JSON with every character a selector reads, a quote or a bracket among them, escaped.
function selectorBody(question: Question): string {
  return encodeURIComponent(JSON.stringify(question)).replace(/[!'()*~]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
}

function cutTitle(title: string): string {
  if (title.length <= titleReadLimit) return title
  const code = title.charCodeAt(titleReadLimit - 1)
  return title.slice(0, code >= 0xd800 && code <= 0xdbff ? titleReadLimit - 1 : titleReadLimit)
}
