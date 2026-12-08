import type { BrowserCommand } from '../driver/contract.ts'
import type { CommandResult } from '../protocol/commands.ts'
import type { Failure } from '../protocol/failures.ts'
import type { RuleWords } from '../protocol/rules.ts'
import { describeLocator } from '../protocol/locator.ts'
import { ruleRefusal } from '../protocol/rules.ts'
import { secretPlaceholder, unreachedGuardWords } from '../protocol/secret.ts'

// Words a secret fill's refusal in R1's form when the driver answered it as facts: its guard on typing could not be
// reached in the field's document. The driver says what it saw at the moment of typing, which only it sees; the runner
// says what that means and what to do. Any other answer goes back as it is.

/** A page's answer to an action, with a refusal the driver answered as facts worded in its rule's form. */
export function wordedAnswer(command: BrowserCommand, result: CommandResult): CommandResult {
  if (result.ok || command.kind !== 'fill') return result
  const words = secretFillWords(command, result.failure)
  if (words === undefined) return result
  return { ok: false, failure: ruleRefusal('R1', { class: result.failure.class, ...words, details: result.failure.details, location: result.failure.location }) }
}

// What a secret fill's refusal says, from the facts the driver gave, or undefined for an answer that is not one.
function secretFillWords(command: Extract<BrowserCommand, { kind: 'fill' }>, failure: Failure): RuleWords | undefined {
  if (failure.details?.['rule'] !== 'R1' || failure.details['guard'] !== 'unreached') return undefined
  const shown = command.secret === undefined ? 'the text' : secretPlaceholder(command.secret)
  return {
    happened: unreachedGuardWords(describeLocator(command.locator), shown),
    todo: 'Fill the field once the page has stopped replacing it.',
  }
}
