import type { BrowserCommand } from '../browser/contract.ts'
import type { CommandResult } from '../protocol/commands.ts'
import type { Failure } from '../protocol/failures.ts'
import type { RuleWords } from '../protocol/rules.ts'
import type { MadeUpReaderKind } from '../protocol/secret.ts'
import { describeLocator } from '../protocol/locator.ts'
import { ruleRefusal } from '../protocol/rules.ts'
import { isMadeUpReaderKind, madeUpReaderCheck, secretPlaceholder } from '../protocol/secret.ts'

// Lane C4: a refusal a driver answers as facts, worded here, once, in the rule's form (SURFACE part 1). The driver says
// what it saw at the moment of typing, which only it sees; the runner says what that means and what to do. Today these
// are R1's refusals of a secret fill on the Playwright driver: a made-up document that can read the field, and a guard on
// typing that is not in place. Any other answer goes back as it is.

/**
 * A page's answer to an action, with a refusal the driver answered as facts worded in its rule's form.
 *
 * @example wordedAnswer(fill, { ok: false, failure: { class: 'not_actionable', message: '…', details: { rule: 'R1', check: 'made-up-reader', reader: 'field', address: 'http://127.0.0.1:5/made-up', inputSent: false } } })
 */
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
  const reader = details['reader']
  if (details['check'] === madeUpReaderCheck && isMadeUpReaderKind(reader)) {
    const address = typeof details['address'] === 'string' ? details['address'] : undefined
    return madeUpWords(typed, reader, address)
  }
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

// Which document can read the field, as a sentence names it, with its address where the sentence puts it.
const readerWords: Readonly<Record<Exclude<MadeUpReaderKind, 'served-before' | 'untold' | 'service-worker' | 'created' | 'site-worker'>, (at: string) => string>> = {
  field: (at) => `the field's own document${at}`,
  frame: (at) => `a frame of the page${at}`,
  opener: (at) => `a document of a page that opened this one${at}`,
  popup: (at) => `a page this one opened${at}`,
  'by-name': (at) => `another page opened from the same pages${at}, which can reach this one by name,`,
}

function madeUpWords(typed: string, reader: MadeUpReaderKind, address: string | undefined): RuleWords {
  const at = address === undefined ? '' : ` at ${address}`
  const elsewhere = "Type the secret on a page the app's own server sent, with no route or HAR answering it in this test."
  if (reader === 'served-before') {
    return {
      happened: `${typed}: a made-up response answered ${address ?? 'its address'} earlier in this test, and the browser can show it again from its cache, so Retest cannot tell whether a document that can read the field is one. Retest did not type it.`,
      todo: address === undefined ? 'Type the secret in a test that makes up no page of its site.' : `Type the secret in a test that does not make up ${address}.`,
    }
  }
  if (reader === 'untold') return { happened: `${typed}: Retest saw no answer for the document${at}, which can read the field, so it cannot tell whether a made-up response served it. Retest did not type it.`, todo: elsewhere }
  // Lane D7, review findings 3 and 7: a document a service worker answered in a test with routes, and one a script made.
  if (reader === 'service-worker') {
    return {
      happened: `${typed}: a service worker answered the document${at}, which can read the field, and a route of this test may have filled the worker's cache, so Retest cannot tell whether a made-up response served it. Retest did not type it.`,
      todo: "Type the secret in a test with no route, or give this target serviceWorkers: 'block'.",
    }
  }
  // D186: in a test with routes, a service worker of the field's site, which may serve a page a route put in its cache.
  if (reader === 'site-worker') {
    return {
      happened: `${typed}: this test makes up responses, and the field's site has a service worker${at}. A route may have filled its cache, so Retest cannot tell what it will serve into the field's windows. Retest did not type it.`,
      todo: "Type the secret in a test with no route, or turn the site's worker off with serviceWorkers: 'block', and Retest types it.",
    }
  }
  if (reader === 'created') {
    return {
      happened: `${typed}: a script made the document${at}, which can read the field, as a blob: or data: address, and Retest cannot tell which document wrote it in a test with routes. Retest did not type it.`,
      todo: elsewhere,
    }
  }
  return { happened: `${typed}: ${readerWords[reader](at)} shows a made-up response, and Retest never types a secret where one can read it. Retest did not type it.`, todo: elsewhere }
}
