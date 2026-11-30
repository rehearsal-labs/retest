import type { Failure, FailureDetail } from './failures.ts'
import { ruleRefusal } from './rules.ts'

// Lane C4: R7's refusal of input to an element a person could not reach, in one place for every web driver and the
// runner's look, so a test reads the same words whichever driver ran it. The driver or the look says which check the
// element failed, and why in its own words; the rule's form and what to do come from here.

/** A check an element can fail before it takes input, as every web driver names it. */
export type ReachCheck = 'attached' | 'visible' | 'enabled' | 'editable' | 'stable' | 'in-view' | 'hit-target' | 'focused'

/** Why an element failed a check, as the sentence after "Could not … within N ms:" says it. */
export const unreachedReasons: Readonly<Record<ReachCheck, string>> = {
  attached: 'it was removed from the page while Retest checked it',
  visible: 'it is not visible',
  enabled: 'it is disabled',
  editable: 'it is read-only',
  stable: 'it kept moving',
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
  'in-view': "Scroll the element's container so a person could reach it, then act on it.",
  'hit-target': 'Check that the page lays the element out where a person could click it.',
  focused: 'Check what moves the keyboard focus away from the element.',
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
  /** Another element covers the one the action names. */
  readonly covered: boolean
  readonly waitedMs: number
  readonly details: Record<string, FailureDetail>
}

/**
 * The failure for an element a person could not reach: R7's refusal for every check but `attached`, which says the page
 * changed under the action, not that the element is out of reach. The class is `not_actionable` either way.
 *
 * @example unreachedFailure({ action: "click getByTestId('pay')", check: 'hit-target', said: 'another element, <div>, covers its centre', covered: true, waitedMs: 500, details: {} }).message.split('\n')[0] // 'Refused: R7 real-input'
 */
export function unreachedFailure({ action, check, said, covered, waitedMs, details }: Unreached): Failure {
  const happened = `Could not ${action} within ${waitedMs} ms: ${said}.`
  if (check === 'attached') return { class: 'not_actionable', message: happened, details }
  return ruleRefusal('R7', { class: 'not_actionable', happened, todo: covered ? coveredAdvice : reachAdvice[check], details })
}
