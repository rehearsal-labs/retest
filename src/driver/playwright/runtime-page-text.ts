import type { PageReading, TextQuery } from '../../browser/contract.ts'
import type { Playwright } from './library.ts'
import type { PageSession } from './session.ts'
import { randomBytes } from 'node:crypto'
import { BrowserError } from '../../browser/browser-error.ts'
import { titleReadLimit } from '../../protocol/page-facts.ts'
import { parse, s } from '../../protocol/schema.ts'
import { Call } from './call.ts'
import { connectionEnded, failureFromPlaywright, isBetweenDocuments } from './errors.ts'
import { ownPart, ownPartIn } from './joined-selector.ts'

// Lane B7, the page's text for host checks, read where the page cannot change the answer. A finder registered with
// `contentScript` runs in Playwright's own world on all three engines (probe A1): the page's scripts share the document
// with it, but not one function, so replacing `innerText`, `includes` or `JSON.parse` in the page changes nothing it
// reads. One query answers every question of a reading in one task of the page, as Retest 0.5.2's `readPage` did, so
// every answer comes from the same moment (lane B10): whether the document has a body, whether its visible text holds
// each query, and its title. Only those answers leave the page, as the text of an element the finder makes and never
// puts in the document; the text itself never does.

// Made once per process, so no test's string can name the finder.
const finderName = `retest_page_reading_${randomBytes(8).toString('hex')}`

/** The name of the page reading's selector engine in this process. */
export const pageReadingEngineName: string = finderName

/**
 * The finder, as Playwright evaluates it in its own world of every document a query reaches. Its selector is the
 * reading's questions, as JSON, written so the selector holds no quote, bracket or `>>`. Its answer is a plain `div`
 * made for it, kept out of the document, its text in a child so Playwright's own record of the call never quotes it.
 */
export const pageReadingSource: string = String.raw`({
  queryAll(root, body) {
    const asked = JSON.parse(decodeURIComponent(body))
    const document = root.nodeType === 9 ? root : root.ownerDocument
    if (document === null || document === undefined) return []
    const page = document.body
    const shown = page !== null && page !== undefined
    const normalize = (text) => text.trim().replace(/\s+/g, ' ')
    const text = shown ? normalize(page.innerText) : ''
    const lowered = text.toLowerCase()
    const found = asked.queries.map((query) => shown && (query.ignoreCase ? lowered.includes(normalize(query.text).toLowerCase()) : text.includes(normalize(query.text))))
    let title = document.title
    if (title.length > ${titleReadLimit}) {
      const code = title.charCodeAt(${titleReadLimit} - 1)
      title = title.slice(0, code >= 0xd800 && code <= 0xdbff ? ${titleReadLimit} - 1 : ${titleReadLimit})
    }
    const holder = document.createElement('div')
    const answer = document.createElement('b')
    answer.textContent = JSON.stringify({ body: shown, found, title })
    holder.append(answer)
    return [holder]
  },
  query(root, body) {
    return this.queryAll(root, body)[0] ?? null
  },
})`

/** What one reading answers: whether the document has a body, whether its visible text holds each query, and its title. */
type ReadingAnswer = { readonly body: boolean; readonly found: readonly boolean[]; readonly title: string }

const answerSchema = s.object({ body: s.boolean(), found: s.array(s.boolean()), title: s.string() })

/**
 * The selector that asks every question of a reading at once: the finder's name and the questions as JSON, with every
 * character a selector reads, a quote or a bracket among them, escaped.
 *
 * @example pageReadingSelector([{ text: 'Saved', ignoreCase: false }]) // 'retest_page_reading_3f9c…=%7B%22queries%22%3A…'
 */
export function pageReadingSelector(queries: readonly TextQuery[]): string {
  const asked = { queries: queries.map((query) => ({ text: query.text, ignoreCase: query.ignoreCase })) }
  const body = encodeURIComponent(JSON.stringify(asked)).replace(/[!'()*~]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
  return ownPart(finderName, body)
}

/** Reads a reading's answer, as the finder wrote it, for `asked` questions; anything else is refused, never read in part. */
export function readingAnswer(text: string | null, asked: number): ReadingAnswer {
  if (text === null) throw new Error("Retest's page reading answered no text")
  const parsed = parse(answerSchema, JSON.parse(text))
  if (!parsed.ok) throw new Error(`Retest's page reading answered what Retest cannot read: ${parsed.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}`)
  if (parsed.value.found.length !== asked) throw new Error(`Retest's page reading answered ${parsed.value.found.length} questions of ${asked}`)
  return parsed.value
}

const registered = new WeakMap<Playwright, Promise<void>>()

/**
 * Registers the finder that reads the page's text with the library, once, before the first browser context opens:
 * Playwright hands every context the finders registered by then.
 */
export function registerPageReading(library: Playwright): Promise<void> {
  let registering = registered.get(library)
  if (registering === undefined) {
    registering = library.selectors.register(finderName, { content: pageReadingSource }, { contentScript: true })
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
      const { body, found, title } = await readAll(session, call, queries)
      if (session.navigation.opening() !== undefined) return navigating
      if (session.navigation.commits !== commits) {
        await call.pause(againPauseMs)
        continue
      }
      return { url: session.navigation.url, ...(title === '' ? {} : { title }), navigating: false, found: [...found], ...(body ? {} : { body: false as const }) }
    } catch (error) {
      if (isBetweenDocuments(error)) return navigating
      throw new BrowserError(failureFromPlaywright(error, { command, timeoutMs, inputSent: false, lost: session.lost() }), { cause: error })
    }
  }
}

// Every question of a reading, answered by one query in Playwright's own world of the main frame's document.
async function readAll(session: PageSession, call: Call, queries: readonly TextQuery[]): Promise<ReadingAnswer> {
  const text = await call.within(ownPartIn(session.page, finderName, pageReadingSelector(queries)).textContent({ timeout: call.deadline.commandTimeoutMs }))
  return readingAnswer(text, queries.length)
}
