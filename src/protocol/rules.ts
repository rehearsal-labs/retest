import type { Failure, FailureClass, FailureDetail, SourceLocation } from './failures.ts'

// Lane C4: the nine trust rules (SURFACE part 1) in one table, and the one form a rule's refusal or warning takes. The
// wording below, the reports, `docs/rules.md` and the door read the table; nothing else spells a rule's id or name.
// Every refusal of a rule goes through `ruleRefusal`, and a warning's message through `ruleMessage`: a first line that
// names the rule, the sentence of what happened, the sentence of what to do, and `details.rule`. A refusal keeps the
// failure class it had before the form, so a reader that sorts by class reads it as before.

/** The ids of the nine trust rules, in order. */
export const ruleIds = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9'] as const

export type RuleId = (typeof ruleIds)[number]

/** One trust rule: its id, its name as the first line of a refusal says it, and the wrong result it stops, in one sentence. */
export type TrustRule<Id extends RuleId = RuleId> = { readonly id: Id; readonly name: string; readonly guards: string }

/** The nine trust rules, by id. */
export const trustRules: { readonly [Id in RuleId]: TrustRule<Id> } = {
  R1: { id: 'R1', name: 'secret-stays-out', guards: "A secret's value never reaches the test's code, a log, a report or a picture Retest writes." },
  R2: { id: 'R2', name: 'must-check', guards: 'A test that checked nothing on the page is never a clean pass.' },
  R3: { id: 'R3', name: 'no-model-decides', guards: 'A model never acts on the page and never passes a test.' },
  R4: { id: 'R4', name: 'unfinished-is-not-a-pass', guards: 'What Retest could not finish, such as a lost browser or an input that may not have arrived, never reads as a pass.' },
  R5: { id: 'R5', name: 'failure-is-final', guards: 'Nothing in a run turns a failure into a pass.' },
  R6: { id: 'R6', name: 'runner-judges', guards: "Only Retest's own process decides that a test passed, on a look it took itself." },
  R7: { id: 'R7', name: 'real-input', guards: "Clicks and keys come from the browser's own input, on an element a person could reach." },
  R8: { id: 'R8', name: 'nothing-unasked', guards: 'A dialog, a file picker or a window nobody waited for never goes by unseen.' },
  R9: { id: 'R9', name: 'whole-text', guards: 'Names and text match whole and case-sensitive unless the test says otherwise.' },
}

/** Whether a value is the id of one of the nine rules. */
export function isRuleId(value: unknown): value is RuleId {
  return typeof value === 'string' && (ruleIds as readonly string[]).includes(value)
}

/**
 * A rule's id and name, as a report names it.
 *
 * @example ruleTitle('R7') // 'R7 real-input'
 */
export function ruleTitle(rule: RuleId): string {
  return `${rule} ${trustRules[rule].name}`
}

/** Whether a rule refused something, or passed a test it does not accept as proof. */
export type RuleVoice = 'refused' | 'warning'

/**
 * The first line of a rule's refusal or warning.
 *
 * @example ruleLine('R7', 'refused') // 'Refused: R7 real-input'
 */
export function ruleLine(rule: RuleId, voice: RuleVoice): string {
  return `${voice === 'refused' ? 'Refused' : 'Warning'}: ${ruleTitle(rule)}`
}

/** What a rule's refusal or warning says after its first line: what happened, then what to do. */
export type RuleWords = { readonly happened: string; readonly todo: string }

/**
 * A rule's message: the rule's line, what happened, and what to do, one line each.
 *
 * @example ruleMessage('R8', 'refused', { happened: 'The page showed an alert …', todo: 'Wait for it with page.dialog().' }).split('\n')[0] // 'Refused: R8 nothing-unasked'
 */
export function ruleMessage(rule: RuleId, voice: RuleVoice, words: RuleWords): string {
  return [ruleLine(rule, voice), words.happened, words.todo].join('\n')
}

/** A refusal of a rule, as the code that refuses knows it: the class the refusal has always had, its words, and its facts. */
export type RuleRefusal = RuleWords & {
  readonly class: FailureClass
  readonly details?: Record<string, FailureDetail> | undefined
  readonly location?: SourceLocation | undefined
}

/**
 * A rule's refusal as a failure: its class as it was, the rule's message, and `details.rule`.
 *
 * @example ruleRefusal('R7', { class: 'usage', happened: 'click() has no force option.', todo: 'Close what covers the element first.' }).details // { rule: 'R7' }
 */
export function ruleRefusal(rule: RuleId, refusal: RuleRefusal): Failure {
  const location = refusal.location === undefined ? {} : { location: refusal.location }
  return { class: refusal.class, message: ruleMessage(rule, 'refused', refusal), ...location, details: { ...refusal.details, rule } }
}

/**
 * The rule a failure or a warning names in its details, or undefined for one no rule raised.
 *
 * @example ruleOf({ details: { rule: 'R8' } }) // 'R8'
 */
export function ruleOf(raised: { readonly details?: Record<string, FailureDetail> | undefined }): RuleId | undefined {
  const rule = raised.details?.['rule']
  return isRuleId(rule) ? rule : undefined
}

/**
 * The rule a message in a rule's form names in its first line, for a refusal carried as a sentence until it becomes a
 * failure, as a locator's problem is: the failure then carries the rule in `details.rule` too.
 *
 * @example ruleInMessage('Refused: R9 whole-text\n…') // 'R9'
 */
export function ruleInMessage(message: string): RuleId | undefined {
  const named = /^(?:Refused|Warning): (R[1-9]) /.exec(message)?.[1]
  return isRuleId(named) ? named : undefined
}

/**
 * A `usage` failure from a sentence, with `details.rule` when the sentence is in a rule's form.
 *
 * @example usageFailure(ruleMessage('R9', 'refused', words)).details // { rule: 'R9' }
 */
export function usageFailure(message: string, location?: SourceLocation): Failure {
  const rule = ruleInMessage(message)
  return { class: 'usage', message, ...(location === undefined ? {} : { location }), ...(rule === undefined ? {} : { details: { rule } }) }
}
