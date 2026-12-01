import type { OwnedPage } from '../browser/contract.ts'
import type { Failure, SourceLocation } from '../protocol/failures.ts'
import { bounded } from './bounded.ts'

// R8, nothing-unasked, at the end of a test's body (finding 5 of the phase B review). An action fails when the page opens
// a dialog or a file picker during it, and the next action fails for one opened since; the page's dialogs are heard as
// they open. A file picker opened after the last action was only counted, closed, and never reported, so a test whose
// last click opened one passed. The runner now asks each page once, as the body ends, and fails the test for any.

/**
 * How long the runner gives a page to say what it opened, once the body has ended: a time of its own, outside the body's
 * budget (review finding 4), since a test whose body ended in time is never failed for the ask.
 */
export const unaskedAskMs = 1000

// What the runner waits beyond the ask's time for a page's answer, since the page hands its count over within that time.
const answerGraceMs = 250

/**
 * Asks each page once what it opened that nobody waited for since the last action took it, within `timeoutMs`, and
 * gives the failure for each page that opened a file picker: R8's refusal, in the runner's words, placed at `location`,
 * the test's last action. A page whose driver cannot say gives none. A page that can say and gave no answer leaves
 * unknown whether a picker went unseen, which is never a pass (R4; review finding 4).
 *
 * @example const failures = await askUnasked([['web', page]], { several: false, location, timeoutMs: 1000 })
 */
export async function askUnasked(pages: Iterable<readonly [string, Pick<OwnedPage, 'files'>]>, { several, location, timeoutMs }: { readonly several: boolean; readonly location: SourceLocation | undefined; readonly timeoutMs: number }): Promise<Failure[]> {
  const asked = [...pages].map(async ([app, page]): Promise<Failure | undefined> => {
    const unasked = page.files?.unasked
    if (unasked === undefined) return undefined
    const answer = await bounded(unasked(timeoutMs), timeoutMs + answerGraceMs)
    if (answer.status !== 'done') return unanswered({ app: several ? app : undefined, location })
    if (answer.value === 0) return undefined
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

// A page that gave no answer when asked what it opened: whether a file picker went unseen is unknown, and the test
// cannot pass on it.
function unanswered({ app, location }: { readonly app: string | undefined; readonly location: SourceLocation | undefined }): Failure {
  const page = app === undefined ? 'the page' : `the page of ${app}`
  const message = `Retest asked ${page} what it opened after the test's last action and got no answer, so whether a file picker went unseen is unknown.`
  return { class: 'outcome_unknown', message, ...(location === undefined ? {} : { location }) }
}
