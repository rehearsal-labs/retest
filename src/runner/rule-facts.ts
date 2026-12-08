import type { BrowserCommand } from '../driver/contract.ts'
import type { CommandResult } from '../protocol/commands.ts'
import type { Failure } from '../protocol/failures.ts'
import type { RuleWords } from '../protocol/rules.ts'
import { describeLocator } from '../protocol/locator.ts'
import { ruleRefusal } from '../protocol/rules.ts'
import { secretPlaceholder } from '../protocol/secret.ts'

// A refusal a driver answers as facts, worded here, once, in the rule's form (SURFACE part 1). The driver says
// what it saw at the moment of typing, which only it sees; the runner says what that means and what to do. Today these
// are R1's guard refusals of a secret fill on the Playwright driver. Any other answer goes back as it is.

/** A page's answer to an action, with a refusal the driver answered as facts worded in its rule's form. */
export function wordedAnswer(command: BrowserCommand, result: CommandResult): CommandResult {
  if (result.ok || command.kind !== 'fill') return result
  const words = secretFillWords(command, result.failure)
  if (words === undefined) return result
  return { ok: false, failure: ruleRefusal('R1', { class: result.failure.class, ...words, details: result.failure.details, location: result.failure.location }) }
}

// What a secret fill's refusal says, from the facts the driver gave, or undefined for an answer that is not one.
function secretFillWords(command: Extract<BrowserCommand, { kind: 'fill' }>, failure: Failure): RuleWords | undefined {
  const details = failure.details
  if (details?.['rule'] !== 'R1') return undefined
  const shown = command.secret === undefined ? 'the text' : secretPlaceholder(command.secret)
  const typed = `Could not fill ${describeLocator(command.locator)} with ${shown}`
  switch (details['guard']) {
    case 'unreached':
      return { happened: `${typed}: Retest could not reach its guard on typing in the field's document, as when the page removes the field or rewrites the document. Retest did not type ${shown}.`, todo: 'Fill the field once the page has stopped replacing it.' }
    case 'erased':
      return { happened: `${typed}: the page rewrote its document with document.open(), which removes Retest's guard on typing from it. Retest did not type ${shown}.`, todo: `Type ${shown} on a page that does not rewrite itself with document.open().` }
    case 'unheld':
      return { happened: `${typed}: this browser cannot keep the page where it is while Retest types, so Retest did not type ${shown}.`, todo: 'Run this test on a browser that can, such as Chromium.' }
    default:
      return undefined
  }
}
