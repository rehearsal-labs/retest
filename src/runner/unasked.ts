import type { OwnedPage } from '../browser/contract.ts'
import type { Failure, SourceLocation } from '../protocol/failures.ts'
import { bounded } from './bounded.ts'

// R8, nothing-unasked, at the end of a test's body (finding 5 of the phase B review). An action fails when the page opens
// a dialog or a file picker during it, and the next action fails for one opened since; the page's dialogs are heard as
// they open. A file picker opened after the last action was only counted, closed, and never reported, so a test whose
// last click opened one passed. The runner now asks each page once, as the body ends, and fails the test for any.

/** How long the runner gives a page to say what it opened, once the body has ended. */
export const unaskedAskMs = 1000

/**
 * Asks each page once what it opened that nobody waited for since the last action took it, within `timeoutMs`, and
 * gives the failure for each page that opened a file picker: R8's refusal, in the runner's words, placed at `location`,
 * the test's last action. A page that cannot say, or does not answer in time, gives none.
 *
 * @example const failures = await askUnasked([['web', page]], { several: false, location, timeoutMs: 1000 })
 */
export async function askUnasked(pages: Iterable<readonly [string, Pick<OwnedPage, 'files'>]>, { several, location, timeoutMs }: { readonly several: boolean; readonly location: SourceLocation | undefined; readonly timeoutMs: number }): Promise<Failure[]> {
  const asked = [...pages].map(async ([app, page]): Promise<Failure | undefined> => {
    const unasked = page.files?.unasked
    if (unasked === undefined) return undefined
    const answer = await bounded(unasked(timeoutMs), timeoutMs)
    if (answer.status !== 'done' || answer.value === 0) return undefined
    return pickersAfterBody({ app: several ? app : undefined, count: answer.value, location })
  })
  return (await Promise.all(asked)).filter((each): each is Failure => each !== undefined)
}

/**
 * R8's refusal of file pickers a page opened after the test's last action, which nothing waited for and Retest closed:
 * what happened, with the rule in its details. `picker` lets the caller add what the test file can do, in the rule's
 * form (`pickerRefusal`).
 *
 * @example pickersAfterBody({ app: undefined, count: 1, location: undefined }).message // "The page opened a file picker after the test's last action, and nothing was waiting for one. Retest closed the picker."
 */
export function pickersAfterBody({ app, count, location }: { readonly app: string | undefined; readonly count: number; readonly location: SourceLocation | undefined }): Failure {
  const page = app === undefined ? 'The page' : `The page of ${app}`
  const opened = count === 1 ? 'a file picker' : `${count} file pickers`
  const closed = count === 1 ? 'the picker' : 'them'
  const message = `${page} opened ${opened} after the test's last action, and nothing was waiting for one. Retest closed ${closed}.`
  return { class: 'not_actionable', message, ...(location === undefined ? {} : { location }), details: { picker: 'file', pickers: count, rule: 'R8' } }
}
