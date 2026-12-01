import type { Failure } from '../../protocol/failures.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import type { Call } from './call.ts'
import type { GuardRecord } from './guard.ts'
import type { Locator } from './library.ts'
import type { PageSession } from './session.ts'
import { describeLocator } from '../../protocol/locator.ts'
import { s } from '../../protocol/schema.ts'
import { afterInputAnswered, readAnswered } from './actions.ts'

// A fill's read after input. The guard counts text as arrived once the first listener of the field's document hears it,
// before any other listener there, and a later one can still cancel it; the field then takes nothing. That is how a fill
// into a window that window.open opened on WebKit answered done with its field empty (lane E): a second guard, made in
// the same window, cancelled the text the first had heard arrive. The browser sends a field an input event only once it
// took the text, so a field that heard one took it, whatever the page did with it next, as a field that formats what it
// is given does. A field that heard none is read back, from the element the text went to while it is there, else
// through the test's own locator (D178), and the fill is done only when the field holds the text. Retest never types
// again, whatever it reads.

const heldSchema = s.object({ field: s.boolean(), text: s.string() })

/** What a field holds: `field` for an input's or a textarea's value, else the text of an element a person types into. */
type Held = { readonly field: boolean; readonly text: string }

/** A fill the guard saw arrive, as its read after input judges it. */
export type FilledText = {
  readonly recipe: LocatorRecipe
  /** The element the text went to. */
  readonly located: Locator
  readonly value: string
  /** The text as a failure names it: the text in quotes, or a secret's placeholder. */
  readonly shown: string
  readonly guard: GuardRecord
}

/**
 * The failure of a fill whose field took none of its text, or undefined when the field took it: it heard an input event,
 * or, having heard none, it holds the text. A fill the guard said nothing of (`heardInput` undefined) is left as the
 * guard left it.
 *
 * @example await untakenText(session, call, { recipe, located, value: 'Ada', shown: '"Ada"', guard: sent.guard }) // undefined
 */
export async function untakenText(session: PageSession, call: Call, filled: FilledText): Promise<Failure | undefined> {
  if (filled.guard.heardInput !== false) return undefined
  const at = await afterInputAnswered(session, filled.recipe, filled.located, call)
  const held = 'locator' in at ? await readAnswered(at.locator, { read: 'text-held' }, heldSchema, call) : undefined
  if (held !== undefined && holds(held, filled.value)) return undefined
  return untaken(filled, held)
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
function untaken({ recipe, value, shown }: FilledText, held: Held | undefined): Failure {
  const named = describeLocator(recipe)
  const details = { check: 'value', inputSent: true }
  if (held === undefined) {
    return { class: 'outcome_unknown', message: `Retest typed ${shown} into ${named}, the field did not show that it took it, and Retest could not read the field back. Retest cannot tell what it holds.`, details }
  }
  if (value === '') {
    return { class: 'not_actionable', message: `Could not fill ${named} with ${shown}: Retest pressed Delete to empty it, and the field kept its text. Retest pressed it once and does not press it again.`, details }
  }
  const now = held.text === '' ? 'it is empty' : 'it holds other text'
  return {
    class: 'not_actionable',
    message: `Could not fill ${named} with ${shown}: the page received the text, but the field did not take it, and ${now}. Retest typed it once and does not type again. To check that the field refuses this text, type it with pressSequentially() and check its value.`,
    details,
  }
}
