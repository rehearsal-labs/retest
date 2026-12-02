import type { Failure, FailureDetail } from './failures.ts'
import { ruleRefusal } from './rules.ts'

// Lane C4: the failure for input to an element a person could not reach, in one place for every web driver and the
// runner's look, so a test reads the same words whichever driver ran it. The driver or the look says which check the
// element failed, and why in its own words; whether R7 names it, and what to do, come from here. R7 names only input
// Retest itself refuses or stops (decision D151): a cover at the element, a field that did not keep the keyboard focus,
// and a key, which Playwright's own press sends without checking its element. Any other check is Playwright's own wait,
// which holds a person's browser back the same way, and names no rule.

/** A check an element can fail before it takes input, as every web driver names it. */
export type ReachCheck = 'attached' | 'visible' | 'enabled' | 'editable' | 'stable' | 'inert' | 'in-view' | 'hit-target' | 'focused'

/** Why an element failed a check, as the sentence after "Could not … within N ms:" says it. */
export const unreachedReasons: Readonly<Record<ReachCheck, string>> = {
  attached: 'it was removed from the page while Retest checked it',
  visible: 'it is not visible',
  enabled: 'it is disabled',
  editable: 'it is read-only',
  stable: 'it kept moving',
  inert: 'it is inert. The page has switched it off, as pages do behind an open dialog',
  'in-view': 'it stays outside the viewport after scrolling',
  'hit-target': 'no element is at its centre',
  focused: 'it did not keep the keyboard focus',
}

// What to do about an element a person could not reach, by the check it failed.
const reachAdvice: Readonly<Record<Exclude<ReachCheck, 'attached'>, string>> = {
  visible: 'Wait until a person can see the element, or act on one they can see.',
  enabled: 'Wait until the element is enabled, or check why the page keeps it disabled.',
  editable: 'Fill a field a person can type into, or check why the page keeps it read-only.',
  stable: 'Wait until the element stops moving, then act on it.',
  inert: 'Close the dialog or panel the page opened in front of it, or check why the page keeps it inert.',
  'in-view': "Scroll the element's container so a person could reach it, then act on it.",
  'hit-target': 'Check that the page lays the element out where a person could click it.',
  focused: 'Check what moves the keyboard focus away from the element.',
}

/**
 * The input types whose value R7's named exception lets a driver set by script, as Playwright sets them: a date, time,
 * month, week, date and time, range or colour field, which no keyboard route sets alike in every browser (C-014).
 */
export const scriptedFields = ['date', 'time', 'datetime-local', 'month', 'week', 'range', 'color'] as const

/** One input type R7's exception lets a driver set by script. */
export type ScriptedField = (typeof scriptedFields)[number]

/**
 * Whether a driver that set a field by script set one R7's exception allows.
 *
 * @example isScriptedField('date') // true
 * @example isScriptedField('text') // false
 */
export function isScriptedField(field: string | undefined): field is ScriptedField {
  return scriptedFields.some((allowed) => allowed === field)
}

/**
 * R7's refusal of text or a key the guard on input stopped because the keyboard focus moved to another element, or into
 * a frame, before it arrived: Retest itself stopped the input (D151). `what` names the element the test should find
 * again: a field for text, an element for a key.
 *
 * @example focusMovedRefusal("Could not fill getByTestId('name'): the keyboard focus moved to another element, <input id=\"b\">, before Retest typed. Retest stopped the typing before the page received it.", { check: 'focused' }, 'field').details // { check: 'focused', rule: 'R7' }
 */
export function focusMovedRefusal(happened: string, details: Record<string, FailureDetail>, what: 'field' | 'element'): Failure {
  return ruleRefusal('R7', { class: 'not_actionable', happened, todo: `Wait for what moved the keyboard focus, or find the ${what} again.`, details })
}

/** What to do about an element another element covers. */
export const coveredAdvice = 'Close what covers it first, or check that it belongs there.'

/**
 * What to do about an element a person could not reach, by the check it failed.
 *
 * @example reachAdviceFor('focused') // 'Check what moves the keyboard focus away from the element.'
 */
export function reachAdviceFor(check: Exclude<ReachCheck, 'attached'>): string {
  return reachAdvice[check]
}

/** An element that failed a check until the time ran out, with nothing sent. */
export type Unreached = {
  /** The action as "Could not …" names it, as "click getByTestId('save')". */
  readonly action: string
  readonly check: ReachCheck
  /** Why, as the sentence says it: one of `unreachedReasons`, or what covers the element. */
  readonly said: string
  /** Another element covers the one the action names, which the advice then speaks to. */
  readonly covered: boolean
  /** Retest's own guard stopped a press at the element that covers it, and the cover stayed (D151). */
  readonly stopped?: true
  /** The input is a key or the focus, which Playwright sends without checking the element, so every check is Retest's own. */
  readonly key?: true
  readonly waitedMs: number
  readonly details: Record<string, FailureDetail>
}

/**
 * The failure for an element a person could not reach. It is R7's refusal only where Retest itself refused or stopped
 * the input (D151): a cover at which its guard stopped a press, and which stayed; a field that did not keep the keyboard
 * focus; and a key or the focus whatever the check, all but `attached`, which says the page changed under the action. Any
 * other is a wait failing, Playwright's or Retest's own, a cover it found included, in the same words with no rule
 * (review 3, finding 7). The class is `not_actionable` either way.
 *
 * @example unreachedFailure({ action: "click getByTestId('pay')", check: 'hit-target', said: 'another element, <div>, covers its centre', covered: true, stopped: true, waitedMs: 500, details: {} }).message.split('\n')[0] // 'Refused: R7 real-input'
 * @example unreachedFailure({ action: "click getByTestId('pay')", check: 'hit-target', said: 'another element, <div>, covers its centre', covered: true, waitedMs: 500, details: {} }).message // "Could not click getByTestId('pay') within 500 ms: another element, <div>, covers its centre."
 * @example unreachedFailure({ action: "click getByTestId('pay')", check: 'enabled', said: 'it is disabled', covered: false, waitedMs: 500, details: {} }).message // "Could not click getByTestId('pay') within 500 ms: it is disabled."
 */
export function unreachedFailure({ action, check, said, covered, stopped, key, waitedMs, details }: Unreached): Failure {
  const happened = `Could not ${action} within ${waitedMs} ms: ${said}.`
  if (check === 'attached' || !(stopped === true || check === 'focused' || key === true)) {
    // An inert element looks like any other on screen, so its failure says what to do, where the others need not.
    return { class: 'not_actionable', message: check === 'inert' ? `${happened}\n${reachAdvice.inert}` : happened, details }
  }
  return ruleRefusal('R7', { class: 'not_actionable', happened, todo: covered ? coveredAdvice : reachAdvice[check], details })
}
