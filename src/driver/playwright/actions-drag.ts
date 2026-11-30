import type { BrowserCommand } from '../../browser/contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { DragThrough } from '../../protocol/drag.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import type { PageFacts } from '../../protocol/page-facts.ts'
import type { CallLimits } from './call.ts'
import type { Locator } from './library.ts'
import type { Located } from './locators.ts'
import type { PageSession } from './session.ts'
import { defaultDragSteps, dragProblem } from '../../protocol/drag.ts'
import { describeLocator } from '../../protocol/locator.ts'
import { awaitReady, coveringOf, deliver, endWatch, nextPause, startWatch, thrownFailure } from './actions.ts'
import { lastFailedCheck, notReady } from './actions-failures.ts'
import { Call, DeadlineReached } from './call.ts'
import { isTimeout } from './errors.ts'
import { readLook } from './finders.ts'
import { callLog } from './input-state.ts'
import { locate } from './locators.ts'

// Drag and drop on Chromium, Firefox and WebKit (C-027), as Retest's own steps with Playwright's mouse (decision D110):
// Playwright's own wait puts the mouse over the source (`hover`), then the press, the moves through the steps to the
// target's centre, one fresh read of the target, a last move onto its centre when the page moved it, and the release.
// Playwright's `dragTo` reads the target once, before its moves, and would release where it stood. The moves drive a
// page that follows the mouse itself, and an HTML drag the page begins (`draggable`, `dragstart`) is carried by the
// browser's drag events to the drop, through Playwright's mouse as through `dragTo`. Before the press goes, both ends
// must match one element each and the target must stand uncovered, so a drag that cannot drop sends nothing. Whether
// the page began an HTML drag is heard by the guard, and by a watch apart from the page's scripts. A drag whose time ran
// out after the press lets the button go, so the page takes input again. A test that gives no steps gets five, as
// before; C-028 moves the default to Playwright's one in phase D.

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
  // would land on another element is stopped before the page hears it. A press another element took is tried again,
  // from the hover on. A failure before the press is read from the hover's call log; after it, input may have gone.
  const guarded = { recipe: command.locator, locator: from.locator, action: 'drag', dropTarget: to.locator } as const
  const progress = { pressing: false }
  const steps = command.steps ?? defaultDragSteps
  const sent = await deliver(session, call, guarded, () => (progress.pressing ? undefined : 'hover'), async (limits) => {
    progress.pressing = false
    await from.locator.hover(limits)
    progress.pressing = true
    await carry(session, { from: from.locator, to: to.locator, steps, limits }, call)
  })
  let heard = await endWatch(session, watch)
  // The guard hears a dragstart before the page's own listeners; the watch only after them, where the guard is not in place.
  const through: DragThrough = (sent.ok ? (sent.guard?.dragStarted ?? heard.dragStarted) : heard.dragStarted) ? 'drag-events' : 'mouse'
  if (sent.ok) return { ok: true, kind: 'dragTo', through, page: ends.page }
  if ('failure' in sent) return { ok: false, failure: await dropStopped(sent.failure, { action, target, to }) }
  const error = sent.error
  // Playwright's wait for the source found it failing a check until the time ran out: no press went, so nothing is let
  // go, and the failure names the check, as one before any input does. The hover's own move counts in its call log as
  // begun, but it pressed nothing.
  if (!progress.pressing && isTimeout(error) && session.lost() === undefined) {
    const failed = lastFailedCheck(callLog(error))
    if (failed !== undefined) {
      const covering = failed === 'hit-target' ? await coveringOf(from.locator) : null
      return { ok: false, failure: notReady(action, failed, covering, call.deadline.budgetMs, { subject: { role: 'source', named: source } }) }
    }
  }
  // A page too busy to answer the watch could not say whether it began an HTML drag: Retest cancels the drag as one, and
  // asks the watch again once the drag is let go. A watch that never answered leaves how the drag went untold.
  const letGone = call.inputSent && session.lost() === undefined ? await letGo(session, heard.known ? through : 'drag-events') : false
  if (!heard.known) heard = await endWatch(session, watch)
  const told: DragThrough | undefined = heard.known ? through : undefined
  const settled: DragThrough = heard.dragStarted ? 'drag-events' : through
  const after = progress.pressing && call.inputSent ? await afterPress(session, { action, target, letGone, through: settled, to }) : undefined
  if (after !== undefined) return { ok: false, failure: after }
  // A drag the time cut short between its press and its drop was let go with nothing dropped; what the page made of its
  // moves cannot be told.
  if (progress.pressing && call.inputSent && isTimeout(error) && session.lost() === undefined) return { ok: false, failure: cutShort(action, letGone, heard.dragStarted ? 'drag-events' : told) }
  const failure = await thrownFailure(session, call, error, action, from.locator, { subject: { role: 'source', named: source } })
  return { ok: false, failure: call.inputSent ? { ...failure, details: { ...failure.details, through: settled, inputSent: true } } : failure }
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

// The drag itself, once Playwright's wait put the mouse over the source: the press, the moves in `steps` positions along
// a straight line to the target's centre, as Playwright's own mouse moves them, one fresh read of the target, a last
// move onto its centre when it moved, and the release. One fresh read and no loop: a target that moves again after it
// gets the release where it stood, which the guard stops (decision D110). Each step waits within the call's time, and
// none goes once the time is up.
async function carry(session: PageSession, { from, to, steps, limits }: { readonly from: Locator; readonly to: Locator; readonly steps: number; readonly limits: CallLimits }, call: Call): Promise<void> {
  const mouse = session.page.mouse
  // Where the hover left the mouse: the centre of the source, as Playwright aims a hover.
  const start = await centreOf(from, call)
  await step(call, () => mouse.down())
  await call.within(to.scrollIntoViewIfNeeded({ ...limits, timeout: call.deadline.commandTimeoutMs }))
  const aim = await centreOf(to, call)
  if (aim === undefined) throw new Error('The drag target matched nothing once Retest pressed.')
  const origin = start ?? aim
  for (let index = 1; index <= steps; index += 1) await step(call, () => mouse.move(origin.x + ((aim.x - origin.x) * index) / steps, origin.y + ((aim.y - origin.y) * index) / steps))
  const again = await centreOf(to, call)
  if (again !== undefined && (Math.abs(again.x - aim.x) > 0.5 || Math.abs(again.y - aim.y) > 0.5)) await step(call, () => mouse.move(again.x, again.y))
  await step(call, () => mouse.up())
}

// One input of the drag, within the call's time; none goes once the time is up.
async function step(call: Call, input: () => Promise<void>): Promise<void> {
  if (call.deadline.reached) throw new DeadlineReached('The time ran out while Retest dragged.')
  await call.within(input())
}

// The centre of the one element a locator matches now, in the page's own coordinates, or undefined when it matches none
// or several, or its box cannot be read within a moment. Nothing waits for the element to come.
async function centreOf(locator: Locator, call: Call): Promise<{ readonly x: number; readonly y: number } | undefined> {
  try {
    if ((await call.within(locator.count())) !== 1) return undefined
    const box = await call.within(locator.boundingBox({ timeout: Math.min(call.deadline.commandTimeoutMs, centreReadMs) }))
    return box === null ? undefined : { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  } catch (error) {
    if (error instanceof DeadlineReached) throw error
    return undefined
  }
}

const centreReadMs = 1000

// The failure of a drag whose press went and whose drop did not, because the target left the page while Retest dragged.
async function afterPress(session: PageSession, { action, target, letGone, through, to }: { readonly action: string; readonly target: string; readonly letGone: boolean; readonly through: DragThrough; readonly to: Extract<Located, { ok: true }> }): Promise<Failure | undefined> {
  const letGoSaid = letGoWords(letGone)
  if (session.lost() === undefined && (await targetGone(to))) {
    return {
      class: 'not_actionable',
      message: `Could not ${action}: ${target} left the page while Retest dragged. ${letGoSaid}`,
      details: { element: 'target', check: 'attached', through, inputSent: true },
    }
  }
  return undefined
}

// What letting a drag go did: through the guard, which stopped every release and drop, or not.
function letGoWords(letGone: boolean): string {
  return letGone ? 'Retest let the button go and stopped its release before the page received it, so nothing was dropped.' : 'Retest released the mouse where the moves ended, and the page may have taken that as a drop.'
}

// The failure of a drag whose time ran out between its press and its drop.
function cutShort(action: string, letGone: boolean, through: DragThrough | undefined): Failure {
  return {
    class: 'outcome_unknown',
    message: `Retest began to ${action}, but the time ran out before the drop. ${letGoWords(letGone)} What the page made of the moves cannot be told.`,
    details: { inputSent: true, ...(through === undefined ? {} : { through }), dropped: letGone ? 'none' : 'unknown' },
  }
}

// A drag the guard stopped, in the words of a drag: a release, or an HTML drop, another element would have taken, which
// the page never heard, because the target was covered, gone or moved away when Retest was to drop. Any other refusal is
// the guard's.
async function dropStopped(failure: Failure, { action, target, to }: { readonly action: string; readonly target: string; readonly to: Extract<Located, { ok: true }> }): Promise<Failure> {
  if (failure.details?.['check'] === 'aim') {
    return { class: 'unsupported', message: `Could not ${action}: the guard on input could not be told of ${target} in the source's document, as for a target in another document, so it could not judge the drop. Retest did not drag.`, details: { element: 'target', check: 'aim', inputSent: false } }
  }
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

// Lets a drag go whose press went and whose drop did not, so the page takes input again. Each step has a short time of
// its own, since the command's may be spent: an HTML drag is cancelled with Escape, a key for the page's keyboard sent
// through the guard on input; then the button is let go through the guard armed to stop every release and every drop,
// wherever it lands, so the page hears no drop (review of phase B, finding 4). Both are input of their own. Says
// whether the release went through the guard, which only a guard not in place or a release that could not go denies.
async function letGo(session: PageSession, through: DragThrough): Promise<boolean> {
  if (through === 'drag-events') {
    const escaping = new Call({ timeoutMs: letGoMs })
    await deliver(session, escaping, { recipe: undefined, locator: undefined, action: 'press' }, undefined, () => escaping.within(session.page.keyboard.press('Escape')))
  }
  const releasing = new Call({ timeoutMs: letGoMs })
  const released = await deliver(session, releasing, { recipe: undefined, locator: undefined, action: 'drag', cancelDrop: true }, undefined, () => releasing.within(session.page.mouse.up()))
  if (released.ok) return released.guard?.inPlace !== false
  return !('error' in released)
}

// How long each step of letting a drag go may take: the page that held the drag up may still be busy.
const letGoMs = 2000
