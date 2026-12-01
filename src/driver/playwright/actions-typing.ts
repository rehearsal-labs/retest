import type { ResolvedFill } from '../../browser/contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Call } from './call.ts'
import type { GuardTarget } from './guard.ts'
import type { PageSession } from './session.ts'
import { describeLocator } from '../../protocol/locator.ts'
import { awaitReady, deliver, findOne, sentFailure, settleAfterInput } from './actions.ts'

// Lane D3 (C-023): `pressSequentially`, the value typed key by key at the caret, as Playwright's keyboard types it. A
// secret never comes here: it goes through fill's R1 checks in secrets.ts, and goes in one character at a time with
// `insertText`, since Playwright's own typing writes the text it types into its failures (DECISIONS.md D29).

/**
 * Types the value key by key into the element the locator finds, once it is visible and enabled and keeps the keyboard
 * focus Retest moved to it: a character of a US keyboard as its key, any other as its text, `delay` milliseconds each
 * key is held. Nothing is selected first, so the element keeps what it held. The keys go through the guard on input,
 * armed for text that reaches the element.
 */
export async function typeSequentially(session: PageSession, command: ResolvedFill, call: Call): Promise<CommandResult> {
  const named = describeLocator(command.locator)
  const action = `type into ${named}`
  const found = await findOne(session, command.locator, call)
  if (!found.ok) return found
  // Keys typed one by one, which Playwright's own typing sends unchecked, so a refusal here is R7's (D151).
  const ready = await awaitReady(session, found.locator, action, { enabled: true, editable: false, hit: false, focus: true }, call, { key: true, recipe: command.locator })
  if (!ready.ok) return ready
  const target: GuardTarget = { recipe: command.locator, locator: found.locator, action: 'type' }
  const held = command.delay === undefined ? {} : { delay: command.delay }
  const sent = await deliver(session, call, target, undefined, async () => {
    await call.within(session.page.keyboard.type(command.value, held))
    await settleAfterInput(session, call)
  })
  const failure = await sentFailure(session, call, sent, { action, located: found.locator, renamed: [[`fill ${named} with the text`, action], [`fill ${named}`, action], [`typed into ${named}`, `typed into ${named}`]] })
  return failure === undefined ? { ok: true, kind: 'fill', page: found.page } : { ok: false, failure }
}
