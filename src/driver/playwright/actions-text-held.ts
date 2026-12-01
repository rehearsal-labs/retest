import type { Failure } from '../../protocol/failures.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import type { Call } from './call.ts'
import type { GuardRecord } from './guard.ts'
import type { Locator } from './library.ts'
import type { PageSession } from './session.ts'
import { describeLocator } from '../../protocol/locator.ts'
import { s } from '../../protocol/schema.ts'
import { secretPlaceholder } from '../../protocol/secret.ts'
import { afterInput, countNow, readOrNothing } from './actions.ts'

// A fill's read after input (lane E). The guard counts text as arrived once the first listener of the field's document
// hears it, and a later listener can still cancel it, as a second guard in a window that window.open opened on WebKit
// did, so the fill answered done with its field empty. The browser sends a field an input event only once the field took
// the text, so a field that heard one took it, whatever the page did with it next, as a field that formats what it is
// given, or empties itself, does: that fill is done, and nothing is read. A field that heard none is read back, in
// Playwright's own world, where the page's scripts cannot change what a read finds, from the element the text went to
// while it is there, else through the test's own locator (D178), and the fill is done only when the field holds the
// text. Retest never types again, whatever it reads, and a failure never holds the text, nor what the field holds: a
// password typed as plain text would otherwise reach the record (R1).

const heldSchema = s.object({ field: s.boolean(), password: s.boolean(), text: s.string() })

/** What a field holds: `field` for an input's or a textarea's value, else the text of an element a person types into. */
type Held = { readonly field: boolean; readonly password: boolean; readonly text: string }

/** What a read of the field found: what it holds, that it left the page, or no answer before the time ran out. */
type FieldRead = { readonly kind: 'held'; readonly held: Held } | { readonly kind: 'gone' } | { readonly kind: 'unread' }

/**
 * How a failure names the text a fill sent: plain text, or text bound to origins, as a secret or an inbox code is, by its
 * placeholder where it has one. Neither is ever written out; the length of what the field holds is given for plain text
 * in a field that is no password field.
 */
export type FilledKind = { readonly bound: false } | { readonly bound: true; readonly secret: string | undefined }

/** A fill as its read after input judges it. */
export type FilledText = {
  readonly recipe: LocatorRecipe
  /** The element the text went to. */
  readonly located: Locator
  readonly value: string
  readonly kind: FilledKind
  /** What the guard did for the fill; undefined when its delivery kept no record. */
  readonly guard: GuardRecord | undefined
  /** Whether the field heard an input event from the text, as the guard saw it (`HeardInput` in guard.ts). */
  readonly heardInput: boolean | undefined
}

/**
 * The failure of a fill whose field did not take its text, or undefined when the fill is done: the field heard an input
 * event from it, or, having heard none, holds it. A fill whose document went, replaced or sent on by the fill itself, is
 * left as the guard judged it, since its field went with it.
 *
 * @example await untakenText(session, call, { recipe, located, value: 'Ada', kind: { bound: false }, guard: sent.guard, heardInput: sent.heardInput }) // undefined
 */
export async function untakenText(session: PageSession, call: Call, filled: FilledText): Promise<Failure | undefined> {
  const { guard, heardInput } = filled
  if (heardInput === true) return undefined
  if (guard?.inPlace === true && heardInput === undefined) return undefined
  const read = await readField(session, call, filled)
  if (read.kind === 'held' && holds(read.held, filled.value)) return undefined
  return untaken(filled, read, heardInput === false)
}

// The field as it is now, read again after a pause while the page gives no answer, within the call's time. A field no
// longer on the page is known at once: the element the text went to is gone, and the test's locator finds none.
async function readField(session: PageSession, call: Call, filled: FilledText): Promise<FieldRead> {
  for (let attempt = 0; ; attempt += 1) {
    const finalRead = call.deadline.reached
    const at = await afterInput(session, filled.recipe, filled.located, call)
    if ('locator' in at) {
      const count = await countNow(at.locator, call)
      if (count === 0) return { kind: 'gone' }
      const held = count === 1 ? await readOrNothing(at.locator, { read: 'text-held' }, heldSchema, call) : undefined
      if (held !== undefined) return { kind: 'held', held }
    }
    if (finalRead) return { kind: 'unread' }
    await call.pause(Math.min(20 * 2 ** attempt, 200))
  }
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

// `heard`: the guard heard no input event from the text; without it no guard was in place to hear one. Every sentence
// begins "Could not fill <field>" or names the fill's own act, so `clear()` reads as a clear (running-test.ts, asCleared).
function untaken({ recipe, value, kind }: FilledText, read: FieldRead, heard: boolean): Failure {
  const named = describeLocator(recipe)
  const details = { check: 'value', inputSent: true }
  const text = kind.bound && kind.secret !== undefined ? secretPlaceholder(kind.secret) : 'the text'
  const sent = value === '' ? `pressed Delete in ${named}` : `typed ${text} into ${named}`
  if (read.kind === 'gone') return { class: 'outcome_unknown', message: `Retest ${sent}, and the field left the page before Retest could read it. Retest cannot tell whether it took ${value === '' ? 'the key' : 'the text'}.`, details }
  if (read.kind === 'unread') return { class: 'outcome_unknown', message: `Retest ${sent}, and could not read the field back. Retest cannot tell what it holds.`, details }
  const now = holding(read.held, kind)
  if (!heard) return { class: 'outcome_unknown', message: `Retest ${sent} with no guard on input in place there, and ${now}. Retest cannot tell whether the field took ${value === '' ? 'the key' : 'the text'}.`, details }
  if (value === '') return { class: 'not_actionable', message: `Could not fill ${named}: Retest pressed Delete to empty it, and the field kept its text. Retest pressed it once and does not press it again.`, details }
  return {
    class: 'not_actionable',
    message: `Could not fill ${named} with ${text}: the page received the text, but the field did not take it, and ${now}. Retest typed it once and does not type again. To check that the field refuses this text, type it with pressSequentially() and check its value.`,
    details,
  }
}

// What the field holds, as a failure may say it: empty or not, and how long for plain text outside a password field.
function holding(held: Held, kind: FilledKind): string {
  if (held.text === '') return 'it is empty'
  if (kind.bound || held.password) return 'it holds other text'
  const length = [...held.text].length
  return `it holds other text, ${length} ${length === 1 ? 'character' : 'characters'} long`
}
