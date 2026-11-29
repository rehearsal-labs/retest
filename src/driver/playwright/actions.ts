import type { BrowserCommand, ResolvedFill } from '../../browser/contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { EmptyStep, LocatorRecipe } from '../../protocol/locator.ts'
import type { PageFacts } from '../../protocol/page-facts.ts'
import type { Call } from './call.ts'
import type { Located } from './locators.ts'
import type { PageSession } from './session.ts'
import { describeEmptyStep, describeLocator } from '../../protocol/locator.ts'
import { DeadlineReached } from './call.ts'
import { readLook } from './finders.ts'
import { locate } from './locators.ts'
import { notBuilt } from './not-built.ts'

// Lane B2, actions: click, fill, keys, a select by keys, tick, scroll, drag, files, touch, and how far each input got.
// The foundation built click and fill of plain text; every other action answers that it is not built yet.
//
// How an action runs (V5): Retest looks first, once and then again until its time runs out, until the locator matches
// exactly one element, and sends nothing while it does not; several matches fail at once. Then it hands the action to
// Playwright with no `force`, the time that is left as Playwright's `timeout`, and the command's signal, and Playwright's
// own wait for the element to be visible, still, enabled and not covered runs inside that time. From the hand-over the
// input counts as unknown until Playwright answers that it is done (R4). No action is ever sent by a script in the page:
// no `dispatchEvent`, no `evaluate` that clicks or sets a value (R7).

const firstPauseMs = 20
const longestPauseMs = 200

/** `click`: one click of the element the locator finds, as the browser's own input. */
export async function click(session: PageSession, command: Extract<BrowserCommand, { kind: 'click' }>, call: Call): Promise<CommandResult> {
  const located = locate(session.page, command.locator)
  if (!located.ok) return located
  const target = await awaitOneMatch(session, located, command.locator, 'click', call)
  if (!target.ok) return target
  await call.handOver((limits) => session.navigation.delivering(call.commandToken, () => located.locator.click(limits)))
  return { ok: true, kind: 'click', page: target.page }
}

/** `fill` of plain text: the field's text replaced with the value, typed by the browser's own input. */
export async function fill(session: PageSession, command: ResolvedFill, call: Call): Promise<CommandResult> {
  const located = locate(session.page, command.locator)
  if (!located.ok) return located
  const target = await awaitOneMatch(session, located, command.locator, 'fill', call)
  if (!target.ok) return target
  await call.handOver((limits) => session.navigation.delivering(call.commandToken, () => located.locator.fill(command.value, limits)))
  return { ok: true, kind: 'fill', page: target.page }
}

/** Every action this lane has not built yet answers so by name, and sends nothing. */
export function notBuiltAction(command: Extract<BrowserCommand, { kind: 'tap' | 'hover' | 'press' | 'select' | 'check' | 'uncheck' | 'scroll' | 'setInputFiles' | 'dragTo' }>): CommandResult {
  return { ok: false, failure: notBuilt(`${command.kind}()`) }
}

/**
 * Looks until the locator matches exactly one element, and answers with the page that look read; or fails, having sent
 * nothing: at once for several matches, and once the time is up for none.
 */
export async function awaitOneMatch(session: PageSession, located: Extract<Located, { ok: true }>, recipe: LocatorRecipe, action: string, call: Call): Promise<{ readonly ok: true; readonly page: PageFacts } | { readonly ok: false; readonly failure: Failure }> {
  const described = `${action} ${describeLocator(recipe)}`
  let empty: EmptyStep | undefined
  for (let attempt = 0; ; attempt += 1) {
    const finalLook = call.deadline.reached
    let read: Awaited<ReturnType<typeof readLook>>
    try {
      read = await readLook(session, located, recipe, call)
    } catch (error) {
      // A look the time cut short at the end keeps what the looks before it saw, which matched nothing.
      if (error instanceof DeadlineReached && attempt > 0) return notFound(described, recipe, empty, call)
      throw error
    }
    if (!read.ok) return read
    const { count, emptyStep } = read.look.observation
    if (count === 1) return { ok: true, page: read.look.page }
    if (count > 1) {
      return { ok: false, failure: { class: 'ambiguous', message: `Could not ${described}: it matches ${count} elements, and a locator must match exactly one. Retest did not ${action} any of them.`, details: { count } } }
    }
    empty = emptyStep
    if (finalLook) return notFound(described, recipe, empty, call)
    await call.pause(Math.min(firstPauseMs * 2 ** attempt, longestPauseMs))
  }
}

function notFound(described: string, recipe: LocatorRecipe, empty: EmptyStep | undefined, call: Call): { readonly ok: false; readonly failure: Failure } {
  const waitedMs = call.deadline.budgetMs
  const step = empty === undefined ? undefined : describeEmptyStep(recipe, empty)
  return { ok: false, failure: { class: 'not_found', message: `Could not ${described}: no element matched within ${waitedMs} ms.${step === undefined ? '' : ` ${step}`}`, details: { waitedMs } } }
}
