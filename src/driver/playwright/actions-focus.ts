import type { AddedCommand } from '../../browser/contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Call } from './call.ts'
import type { PageSession } from './session.ts'
import { describeLocator } from '../../protocol/locator.ts'
import { awaitReady, findOne, thrownFailure } from './actions.ts'

// Lane D6 (C-070, C-070b): the keyboard focus moved onto an element and taken off it, and an element scrolled into view.
//
// R7, real-input: the focus goes only where a person could put it. The runner's look before the action holds the element
// to one match, visible and enabled, as a key's (lane C2, src/runner/before-action.ts); here the driver checks once at
// the hand-over that it is still that one element, and answers `stale` with nothing sent when it is not. Then it waits,
// in Playwright's own world (actions-world.ts) until the time runs out, until nothing covers the element's centre; then
// one more read there checks it again and moves the focus in the same task, so no script of the page runs between the
// check and the focus, and reads that the element kept it. A covered element fails `not_actionable` once the time is
// up, and so does an element that cannot take the focus, where Playwright's `focus()` passes and nothing moved. Nothing
// here clicks or types, so the guard on input takes no part.
//
// `blur()` takes the focus off the element in Playwright's own world, as Playwright's does: it gives the focus to no
// other element. `scrollIntoViewIfNeeded()` is Playwright's own, which waits for the element and scrolls through the
// browser, inside the time the runner gives.

/** The commands of this file, as `executeAdded` hands them over. */
export type FocusCommand = Extract<AddedCommand, { kind: 'focus' | 'blur' | 'scrollIntoView' }>

/** Runs `focus`, `blur` or `scrollIntoView` on the one element the command's locator finds, within the call's time. */
export async function focusCommand(session: PageSession, command: FocusCommand, call: Call): Promise<CommandResult> {
  const verb = command.kind === 'scrollIntoView' ? 'scroll into view' : command.kind
  const action = `${verb} ${describeLocator(command.locator)}`
  const found = await findOne(session, command.locator, call)
  if (!found.ok) return found
  if (command.kind === 'focus') {
    // Before any input: a pinned element the page moved meanwhile ends the wait at once, as moved or stale. The focus goes,
    // as a key does, only to an element a person could reach, which Playwright's own focus() does not ask, so R7 names
    // every check it fails (D151).
    const reachable = await awaitReady(session, found.locator, action, { enabled: false, editable: false, hit: true, focus: false }, call, { key: true, recipe: command.locator })
    if (!reachable.ok) return reachable
  }
  try {
    const failure = await call.handOver(async (limits) => {
      if (command.kind === 'focus') {
        const moved = await awaitReady(session, found.locator, action, { enabled: false, editable: false, hit: true, focus: true }, call, { key: true })
        return moved.ok ? undefined : moved.failure
      }
      if (command.kind === 'blur') await found.locator.blur(limits)
      else await found.locator.scrollIntoViewIfNeeded(limits)
      return undefined
    })
    return failure === undefined ? { ok: true, kind: command.kind, page: found.page } : { ok: false, failure }
  } catch (error) {
    return { ok: false, failure: await thrownFailure(session, call, error, action, found.locator) }
  }
}
