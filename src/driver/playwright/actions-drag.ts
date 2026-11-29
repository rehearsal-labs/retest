import type { BrowserCommand } from '../../browser/contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { DragThrough } from '../../protocol/drag.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import type { PageFacts } from '../../protocol/page-facts.ts'
import type { Call } from './call.ts'
import type { Located } from './locators.ts'
import type { PageSession } from './session.ts'
import { defaultDragSteps, dragProblem } from '../../protocol/drag.ts'
import { describeLocator } from '../../protocol/locator.ts'
import { awaitReady, coveringOf, deliver, endWatch, nextPause, startWatch, thrownFailure } from './actions.ts'
import { lastFailedCheck } from './actions-failures.ts'
import { DeadlineReached } from './call.ts'
import { readLook } from './finders.ts'
import { callLog } from './input-state.ts'
import { locate } from './locators.ts'

// Drag and drop through Playwright's `dragTo`, on Chromium, Firefox and WebKit (C-027): the mouse pressed on the source,
// moved through the steps to the target and released there, which drives a page that follows the mouse itself, and an
// HTML drag the page begins (`draggable`, `dragstart`) is carried by the browser's drag events to the drop. Before the
// press goes, both ends must match one element each and the target must stand uncovered, so a drag that cannot drop
// sends nothing. Whether the page began an HTML drag is heard by a watch apart from the page's scripts, which stops
// nothing. A drag whose time ran out after the press lets the button go, so the page takes input again. A test that
// gives no steps gets five, as before; C-028 moves the default to Playwright's one in phase D.

/** `dragTo`: the source dragged onto the centre of the target. */
export async function dragTo(session: PageSession, command: Extract<BrowserCommand, { kind: 'dragTo' }>, call: Call): Promise<CommandResult> {
  const problem = dragProblem(command)
  if (problem !== undefined) return { ok: false, failure: problem }
  const source = describeLocator(command.locator)
  const target = describeLocator(command.target)
  const action = `drag ${source} to ${target}`
  const from = locate(session.page, command.locator)
  if (!from.ok) return from
  const to = locate(session.page, command.target)
  if (!to.ok) return to
  const ends = await awaitBoth(session, { from, to }, command, action, call)
  if (!ends.ok) return ends
  const clear = await awaitReady(session, to.locator, action, { enabled: false, editable: false, hit: true, focus: false }, call, { role: 'target', named: target })
  if (!clear.ok) return clear
  const watch = await startWatch(from.locator, call)
  // The guard on input is armed for the source's press and for the release, or the HTML drop, on the target: one that
  // would land on another element is stopped before the page hears it.
  const guarded = { recipe: command.locator, locator: from.locator, action: 'drag', dropTarget: to.locator } as const
  const sent = await deliver(session, call, guarded, 'dragTo', (limits) => from.locator.dragTo(to.locator, { ...limits, steps: command.steps ?? defaultDragSteps }))
  const heard = await endWatch(session, watch)
  // The guard hears a dragstart before the page's own listeners; the watch only after them, where the guard is not in place.
  const through: DragThrough = (sent.ok ? (sent.guard?.dragStarted ?? heard.dragStarted) : heard.dragStarted) ? 'drag-events' : 'mouse'
  if (sent.ok) return { ok: true, kind: 'dragTo', through, page: ends.page }
  if ('failure' in sent) return { ok: false, failure: await dropStopped(sent.failure, { action, target, to }) }
  const cancelled = call.inputSent && session.lost() === undefined ? await letGo(session, call, through) : false
  const error = sent.error
  const after = call.inputSent ? await afterPress(session, error, { action, target, cancelled, through, to }) : undefined
  if (after !== undefined) return { ok: false, failure: after }
  const failure = await thrownFailure(session, call, error, action, from.locator, { role: 'source', named: source })
  return { ok: false, failure: call.inputSent ? { ...failure, details: { ...failure.details, through, inputSent: true } } : failure }
}

type Ends = { readonly from: Extract<Located, { ok: true }>; readonly to: Extract<Located, { ok: true }> }

// Looks until each end matches exactly one element, and answers with the page the source's look read; or fails, having
// sent nothing: at once for several matches of either, and once the time is up for none.
async function awaitBoth(session: PageSession, { from, to }: Ends, command: { readonly locator: LocatorRecipe; readonly target: LocatorRecipe }, action: string, call: Call): Promise<{ readonly ok: true; readonly page: PageFacts } | { readonly ok: false; readonly failure: Failure }> {
  let missing: 'source' | 'target' = 'source'
  for (let attempt = 0; ; attempt += 1) {
    const finalLook = call.deadline.reached
    let counted: { readonly source: number; readonly target: number; readonly page: PageFacts } | undefined
    try {
      const sourceLook = await readLook(session, from, command.locator, call)
      if (!sourceLook.ok) return sourceLook
      const targetLook = await readLook(session, to, command.target, call)
      if (!targetLook.ok) return targetLook
      counted = { source: sourceLook.look.observation.count, target: targetLook.look.observation.count, page: sourceLook.look.page }
    } catch (error) {
      if (!(error instanceof DeadlineReached) || attempt === 0) throw error
    }
    if (counted !== undefined) {
      for (const [role, count, recipe] of [['source', counted.source, command.locator], ['target', counted.target, command.target]] as const) {
        if (count > 1) return { ok: false, failure: { class: 'ambiguous', message: `Could not ${action}: ${describeLocator(recipe)} matches ${count} elements, and a locator must match exactly one. Retest did not drag.`, details: { element: role, count } } }
      }
      if (counted.source === 1 && counted.target === 1) return { ok: true, page: counted.page }
      missing = counted.source === 0 ? 'source' : 'target'
    }
    if (finalLook || call.deadline.reached) {
      const waitedMs = call.deadline.budgetMs
      const named = describeLocator(missing === 'source' ? command.locator : command.target)
      return { ok: false, failure: { class: 'not_found', message: `Could not ${action}: no element matched ${named} within ${waitedMs} ms.`, details: { element: missing, waitedMs } } }
    }
    await call.pause(nextPause(attempt))
  }
}

// The failure of a drag whose press went and whose drop did not: the target covered, or gone, when Retest was to drop.
async function afterPress(session: PageSession, error: unknown, { action, target, cancelled, through, to }: { readonly action: string; readonly target: string; readonly cancelled: boolean; readonly through: DragThrough; readonly to: Extract<Located, { ok: true }> }): Promise<Failure | undefined> {
  const lines = callLog(error)
  const pressed = lines.lastIndexOf('move and down action done')
  if (pressed < 0) return undefined
  const rest = lines.slice(pressed + 1)
  const letGoSaid = cancelled ? 'Retest cancelled the drag, so nothing was dropped.' : 'Retest released the mouse where the moves ended, and the page may have taken that as a drop.'
  if (lastFailedCheck(rest) === 'hit-target') {
    const covering = await coveringOf(to.locator)
    if (covering !== null) {
      return {
        class: 'not_actionable',
        message: `Could not ${action}: another element, ${covering}, covered the centre of ${target} when Retest was to drop. ${letGoSaid}`,
        details: { element: 'target', check: 'hit-target', covering, through, inputSent: true },
      }
    }
  }
  if (session.lost() === undefined && (await targetGone(to))) {
    return {
      class: 'not_actionable',
      message: `Could not ${action}: ${target} left the page while Retest dragged. ${letGoSaid}`,
      details: { element: 'target', check: 'attached', through, inputSent: true },
    }
  }
  return undefined
}

// A drag the guard stopped, in the words of a drag: a release, or an HTML drop, another element would have taken, which
// the page never heard, because the target was covered, gone or moved away when Retest was to drop. Any other refusal is
// the guard's.
async function dropStopped(failure: Failure, { action, target, to }: { readonly action: string; readonly target: string; readonly to: Extract<Located, { ok: true }> }): Promise<Failure> {
  if (failure.details?.['missed'] === true) return dropMissed({ action, target, to })
  const event = failure.details?.['event']
  const by = failure.details?.['interceptedBy']
  if (typeof event !== 'string' || typeof by !== 'string' || !['pointerup', 'mouseup', 'drop'].includes(event)) return failure
  const through: DragThrough = event === 'drop' ? 'drag-events' : 'mouse'
  // The page heard no drop, and its drag ended as a cancelled one does; a mouse's release it never heard at all.
  const unheard = through === 'drag-events' ? 'Retest cancelled the drag, so nothing was dropped.' : 'Retest stopped the release before the page received it, so nothing was dropped.'
  if (await targetGone(to)) {
    return { class: 'not_actionable', message: `Could not ${action}: ${target} left the page while Retest dragged. ${unheard}`, details: { element: 'target', check: 'attached', through, inputSent: true } }
  }
  // Nothing covers the target where it stands now: it moved away from the point the drop was aimed at.
  if ((await coveringOf(to.locator)) === null) {
    return {
      class: 'not_actionable',
      message: `Could not ${action}: ${target} moved while Retest dragged, and the drop would have landed on another element, ${by}. ${unheard}`,
      details: { element: 'target', check: 'stable', interceptedBy: by, through, inputSent: true },
    }
  }
  return {
    class: 'not_actionable',
    message: `Could not ${action}: another element, ${by}, covered the centre of ${target} when Retest was to drop. ${unheard}`,
    details: { element: 'target', check: 'hit-target', covering: by, through, inputSent: true },
  }
}

// A drag the guard heard reach its target by nothing at all: the target left the page or was covered when the drop
// came, so the browser dropped nothing there, or the browser carried the page's HTML drag no further than its start.
async function dropMissed({ action, target, to }: { readonly action: string; readonly target: string; readonly to: Extract<Located, { ok: true }> }): Promise<Failure> {
  const through: DragThrough = 'drag-events'
  if (await targetGone(to)) {
    return { class: 'not_actionable', message: `Could not ${action}: ${target} left the page while Retest dragged, so the drag ended with nothing dropped.`, details: { element: 'target', check: 'attached', through, inputSent: true } }
  }
  const covering = await coveringOf(to.locator)
  if (covering !== null) {
    return {
      class: 'not_actionable',
      message: `Could not ${action}: another element, ${covering}, covered the centre of ${target} when Retest was to drop, so the drag ended with nothing dropped.`,
      details: { element: 'target', check: 'hit-target', covering, through, inputSent: true },
    }
  }
  return { class: 'not_actionable', message: `Could not ${action}: the page began an HTML drag, and no drag event reached ${target}, so nothing was dropped.`, details: { element: 'target', check: 'drop', through, inputSent: true } }
}

// Whether the target matches nothing now, as a target the page took away while Retest dragged.
async function targetGone(to: Extract<Located, { ok: true }>): Promise<boolean> {
  try {
    return (await Promise.race([to.locator.count(), new Promise<number>((resolve) => setTimeout(() => resolve(-1), 500).unref())])) === 0
  } catch {
    return false
  }
}

// Lets the mouse button go after a drag that pressed and did not drop, so the page takes input again: an HTML drag is
// cancelled first with Escape, a key for the page's keyboard sent through the guard on input, so it drops nothing, then
// the button is let go where the mouse stands. Both are input of their own. A page that does not answer is let be.
// Says whether the drag was cancelled.
async function letGo(session: PageSession, call: Call, through: DragThrough): Promise<boolean> {
  let cancelled = false
  const release = async (): Promise<void> => {
    if (through === 'drag-events') {
      const sent = await deliver(session, call, { recipe: undefined, locator: undefined, action: 'press' }, undefined, () => session.page.keyboard.press('Escape'))
      cancelled = sent.ok
    }
    await session.page.mouse.up()
  }
  await Promise.race([release().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 1000).unref())])
  return cancelled
}
