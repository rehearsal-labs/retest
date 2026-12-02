import type { Failure } from '../../protocol/failures.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import type { Call } from './call.ts'
import type { GuardRecord } from './guard.ts'
import type { Locator } from './library.ts'
import type { PageSession } from './session.ts'
import { describeLocator } from '../../protocol/locator.ts'
import { s } from '../../protocol/schema.ts'
import { afterInputAnswered, readAnswered } from './actions.ts'

// A fill's read after input (lane E). A fill is done when its field holds the text, read from the element the text went
// to while it is there, else through the test's own locator (D178), in Playwright's own world, where the page's scripts
// cannot change what a read finds. The guard's word that the text arrived is not enough: the guard counts it as it
// arrives, at the first listener of the field's document, and a later listener can still cancel it, as a second guard
// in a window that window.open opened on WebKit did, so the fill answered done with its field empty. A field that holds
// other text was still filled when the guard heard it send an input event, which the browser sends only once the field
// took the text: the page changed what it took, as a field that formats what it is given does. Retest never types again,
// whatever it reads.

const heldSchema = s.object({ field: s.boolean(), text: s.string() })

/** What a field holds: `field` for an input's or a textarea's value, else the text of an element a person types into. */
type Held = { readonly field: boolean; readonly text: string }

/** A fill as its read after input judges it. */
export type FilledText = {
  readonly recipe: LocatorRecipe
  /** The element the text went to. */
  readonly located: Locator
  readonly value: string
  /** The text as a failure names it: the text in quotes, or a secret's placeholder. */
  readonly shown: string
  /** What the guard did for the fill; undefined when its delivery kept no record. */
  readonly guard: GuardRecord | undefined
  /** Whether the field heard an input event from the text, as the guard saw it (`HeardInput` in guard.ts). */
  readonly heardInput: boolean | undefined
}

/**
 * The failure of a fill whose field does not hold its text and did not take it, or undefined when the fill is done. A
 * fill whose document went, replaced or sent on by the fill itself, is left as the guard judged it, since its field went
 * with it.
 *
 * @example await untakenText(session, call, { recipe, located, value: 'Ada', shown: "'Ada'", guard: sent.guard, heardInput: sent.heardInput }) // undefined
 */
export async function untakenText(session: PageSession, call: Call, filled: FilledText): Promise<Failure | undefined> {
  const { guard, heardInput } = filled
  if (guard?.inPlace === true && heardInput === undefined) return undefined
  const at = await afterInputAnswered(session, filled.recipe, filled.located, call)
  const held = 'locator' in at ? await readAnswered(at.locator, { read: 'text-held' }, heldSchema, call) : undefined
  if (held !== undefined && holds(held, filled.value)) return undefined
  if (heardInput === true) return undefined
  return untaken(filled, held, heardInput === false)
}

// A field's value is compared as it is; the text of an element a person types into with its runs of white space as one,
// as the page lays them out.
function holds(held: Held, value: string): boolean {
  if (held.field) return held.text === value
  return spaced(held.text) === spaced(value)
}

function spaced(text: string): string {
  return text.trim().replace(/\s+/g, ' ')
}

// The failure names what the field holds only as empty or not: a secret, or a password field's value, never shows.
// `heard` says the guard heard no input event from the text; without it no guard was in place to hear one.
function untaken({ recipe, value, shown }: FilledText, held: Held | undefined, heard: boolean): Failure {
  const named = describeLocator(recipe)
  const details = { check: 'value', inputSent: true }
  if (held === undefined) {
    return { class: 'outcome_unknown', message: `Retest typed ${shown} into ${named}, and could not read the field back. Retest cannot tell what it holds.`, details }
  }
  const now = held.text === '' ? 'it is empty' : 'it holds other text'
  if (!heard) {
    return { class: 'outcome_unknown', message: `Retest typed ${shown} into ${named} with no guard on input in place there, and ${now}. Retest cannot tell whether the field took the text.`, details }
  }
  if (value === '') {
    return { class: 'not_actionable', message: `Could not fill ${named} with ${shown}: Retest pressed Delete to empty it, and the field kept its text. Retest pressed it once and does not press it again.`, details }
  }
  return {
    class: 'not_actionable',
    message: `Could not fill ${named} with ${shown}: the page received the text, but the field did not take it, and ${now}. Retest typed it once and does not type again. To check that the field refuses this text, type it with pressSequentially() and check its value.`,
    details,
  }
}
