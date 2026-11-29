import type { ResolvedFill } from '../../browser/contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Call } from './call.ts'
import type { PageSession } from './session.ts'
import { awaitOneMatch } from './actions.ts'
import { guardedInput } from './guard.ts'
import { locate } from './locators.ts'

// The foundation's fill of plain text, with the guard armed around Playwright's fill. The guard stops trusted typing
// that reaches a document nothing armed, so every path that types must arm it; lane B2 owns fill and routes it through
// `guardedInput` itself (actions.ts), and this file goes when it does. Until then page.ts sends a plain fill here.

/** `fill` of plain text: the field's text replaced with the value by Playwright's own fill, with the guard armed for it. */
export async function guardedPlainFill(session: PageSession, command: ResolvedFill, call: Call): Promise<CommandResult> {
  const located = locate(session.page, command.locator)
  if (!located.ok) return located
  const target = await awaitOneMatch(session, located, command.locator, 'fill', call)
  if (!target.ok) return target
  const sent = await guardedInput(session, call, { recipe: command.locator, locator: located.locator, action: 'fill' }, () =>
    call.handOver((limits) => session.navigation.delivering(call.commandToken, () => located.locator.fill(command.value, limits))),
  )
  if (!sent.ok) return sent
  return { ok: true, kind: 'fill', page: target.page }
}
