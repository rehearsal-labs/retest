import type { AddedCommand } from '../../browser/contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Call } from './call.ts'
import type { PageSession } from './session.ts'
import { DeadlineReached } from './call.ts'
import { isTimeout } from './errors.ts'

// Lane D6 (C-065, C-068): a wait for a load state of the page's document, as Playwright's `waitForLoadState` keeps it:
// `domcontentloaded`, `load`, or `networkidle`, no request for half a second, of the main frame's current document. A
// document that is there has committed, so `commit` holds at once. The runner sends it once no other document is on its
// way (C-054), so the document waited on is the one the page went to; Playwright, asked while one is on its way, answers
// for the document being left. The wait sends nothing to the page.

/**
 * Waits, within the call's time, until the page's document has reached the load state the command names, and fails as
 * a timeout naming it when the time runs out first.
 */
export async function waitForLoadState(session: PageSession, command: Extract<AddedCommand, { kind: 'observeLoadState' }>, call: Call): Promise<CommandResult> {
  const { state } = command
  if (state === 'commit') return { ok: true, kind: 'observeLoadState' }
  try {
    await call.within(session.page.waitForLoadState(state, { timeout: call.deadline.commandTimeoutMs }))
  } catch (error) {
    if (!(error instanceof DeadlineReached) && !isTimeout(error)) throw error
    await call.outlast()
    const message = `The page did not reach its ${JSON.stringify(state)} state within ${call.deadline.budgetMs} ms.`
    return { ok: false, failure: { class: 'timeout', message, details: { state, waitedMs: call.deadline.budgetMs, inputSent: false } } }
  }
  return { ok: true, kind: 'observeLoadState' }
}
