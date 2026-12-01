import type { ObserveAfter } from '../../protocol/commands.ts'
import type { Call } from './call.ts'
import type { EngineAnswer } from './finders-engine.ts'
import type { PageSession } from './session.ts'
import { changesPart, lookEngineName, readAnswer } from './finders-engine.ts'
import { ownPartIn } from './joined-selector.ts'

// How many times the page's main document has changed, as a look that waits for a change reads it. The look engine
// counts each document's changes in Playwright's own world, where the page cannot reach the count; here the counts of
// one document after another add up to one number for the page, and a new document counts as a change of its own.

/** Between two reads of the count while a look waits for a change. */
const pollMs = 20

/** The page's change count, from the documents its looks read one after another. */
export class ChangeCount {
  #document: string | undefined
  #seen = 0
  #total = 0

  /** The count so far. */
  get total(): number {
    return this.#total
  }

  /**
   * Notes what a look read of the page's main document, and gives the count: a new document is one change and then
   * its own, and the same document adds what it counted since the last read.
   *
   * @example const count = new ChangeCount(); count.note({ document: 'a', changes: 4 }); count.note({ document: 'a', changes: 6 }) // 2
   */
  note(seen: { readonly document: string; readonly changes: number }): number {
    if (this.#document === undefined) {
      this.#document = seen.document
      this.#seen = seen.changes
      return this.#total
    }
    if (seen.document !== this.#document) {
      this.#total += 1 + seen.changes
      this.#document = seen.document
      this.#seen = seen.changes
      return this.#total
    }
    if (seen.changes > this.#seen) {
      this.#total += seen.changes - this.#seen
      this.#seen = seen.changes
    }
    return this.#total
  }
}

const counts = new WeakMap<PageSession, ChangeCount>()

/** The change count of one page, kept for the page's life. */
export function changeCountOf(session: PageSession): ChangeCount {
  const known = counts.get(session)
  if (known !== undefined) return known
  const made = new ChangeCount()
  counts.set(session, made)
  return made
}

/** Notes what a look of the page's main document read, and gives the page's count. */
export function noteChanges(session: PageSession, answer: EngineAnswer): number {
  return changeCountOf(session).note(answer.page)
}

/**
 * A look's wait before it looks: until the page's count passes `after.changes`, or `after.waitMs` pass, within the
 * look's own time, and how long it waited. A page that opens another document has changed. The count is read in
 * Playwright's own world every few milliseconds; nothing is sent to the page.
 */
export async function waitAfter(session: PageSession, after: ObserveAfter | undefined, call: Call): Promise<number> {
  if (after === undefined || after.waitMs <= 0) return 0
  const count = changeCountOf(session)
  if (count.total > after.changes || session.lost() !== undefined) return 0
  const started = performance.now()
  const waitMs = Math.min(after.waitMs, call.deadline.waitToEndMs)
  for (;;) {
    const left = waitMs - (performance.now() - started)
    if (left <= 0 || call.signal?.aborted === true || session.lost() !== undefined) break
    await call.pause(Math.min(pollMs, left))
    if (await changedSince(session, count, after.changes, call)) break
  }
  return Math.round(performance.now() - started)
}

// Whether the page changed past `changes`: a document on its way is a change, and so is a read that a new document
// took away; anything else is read from the count.
async function changedSince(session: PageSession, count: ChangeCount, changes: number, call: Call): Promise<boolean> {
  if (session.navigation.opening() !== undefined) return true
  const changesRead = ownPartIn(session.page, lookEngineName, changesPart)
  try {
    const text = await call.within(changesRead.textContent({ timeout: call.deadline.commandTimeoutMs }))
    return count.note(readAnswer(text, 0).page) > changes
  } catch {
    // The look that follows reads the page as it now stands, and says why when it cannot.
    return true
  }
}
