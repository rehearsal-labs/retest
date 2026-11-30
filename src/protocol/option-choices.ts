import type { Failure } from './failures.ts'
import { stringLiteral } from './locator.ts'
import { s, type Schema } from './schema.ts'
import { shorten } from './text.ts'

/**
 * An option a `select` names: by its label, as a person reads it, or by its `value` attribute. A label matches
 * the option's `label` property with whitespace normalised, whole and case-sensitive; a value matches exactly.
 * `selectOption` (lane D3, C-020) names one as Playwright's does: by `text`, its bare string, which matches an option
 * whose value or label it is, or by any of `label`, `value` and `index`, each of which must match.
 */
export type OptionChoiceRecord = { label: string; value?: string; index?: number } | { value: string; index?: number } | { index: number } | { text: string }

const optionIndexSchema = s.number({ integer: true, min: 0 })

export const optionChoiceRecordSchema: Schema<OptionChoiceRecord> = s.union([
  s.object({ label: s.string(), value: s.optional(s.string()), index: s.optional(optionIndexSchema) }),
  s.object({ value: s.string(), index: s.optional(optionIndexSchema) }),
  s.object({ index: optionIndexSchema }),
  s.object({ text: s.string() }),
])

/** The method a test chose options with: `select`, Retest's own, or `selectOption`, Playwright's (C-020). */
export type SelectMethod = 'select' | 'selectOption'

/**
 * Names one option as a test writes it: for `select` a label as a string and a value as `{ value }`; for
 * `selectOption` its bare string as a string and any other as the object it is. Long text is cut short, as messages
 * cut any text.
 *
 * @example describeOptionChoice({ value: 'ca' }) // "{ value: 'ca' }"
 * @example describeOptionChoice({ label: 'Canada' }, 'selectOption') // "{ label: 'Canada' }"
 */
export function describeOptionChoice(choice: OptionChoiceRecord, method: SelectMethod = 'select'): string {
  if ('text' in choice) return stringLiteral(shorten(choice.text))
  if ('label' in choice && method === 'select' && choice.value === undefined && choice.index === undefined) return stringLiteral(shorten(choice.label))
  const parts = [
    'label' in choice ? `label: ${stringLiteral(shorten(choice.label))}` : undefined,
    'value' in choice && choice.value !== undefined ? `value: ${stringLiteral(shorten(choice.value))}` : undefined,
    'index' in choice && choice.index !== undefined ? `index: ${choice.index}` : undefined,
  ].filter((part) => part !== undefined)
  return `{ ${parts.join(', ')} }`
}

/**
 * Names what a `select` was given, as a test writes it: one option on its own, and any other number as a list.
 *
 * @example describeOptionChoices([{ label: 'Red' }, { value: 'b' }]) // "['Red', { value: 'b' }]"
 */
export function describeOptionChoices(choices: readonly OptionChoiceRecord[], method: SelectMethod = 'select'): string {
  const [only] = choices
  if (choices.length === 1 && only !== undefined) return describeOptionChoice(only, method)
  return `[${choices.map((choice) => describeOptionChoice(choice, method)).join(', ')}]`
}

/**
 * Whether only `selectOption` names an option so: by its bare string, its index, or more than one key.
 *
 * @example onlySelectOption({ label: 'Canada' }) // false
 */
export function onlySelectOption(choice: OptionChoiceRecord): boolean {
  if ('text' in choice || !('label' in choice || 'value' in choice)) return true
  return ('label' in choice && choice.value !== undefined) || ('index' in choice && choice.index !== undefined)
}

/**
 * What the test process and the parent both refuse, as `usage`, in the options a `select` names: none at all.
 * Whether the element takes several is for the page to tell.
 *
 * @example optionChoicesProblem([]) // { class: 'usage', message: 'select() needs at least one option, received an empty list.' }
 */
export function optionChoicesProblem(choices: readonly OptionChoiceRecord[]): Failure | undefined {
  if (choices.length > 0) return undefined
  return { class: 'usage', message: 'select() needs at least one option, received an empty list.' }
}

/** The part of a `select` command the parent checks: its options, whether the test passed them as a list, and its method. */
type SelectChoices = { readonly choices: readonly OptionChoiceRecord[]; readonly multiple?: true | undefined; readonly method?: 'selectOption' | undefined }

/**
 * What the parent refuses, as `usage`, in a `select` command before it reaches the page: what
 * `optionChoicesProblem` refuses, and more than one option that the test did not pass as a list. The test's own
 * API never sends the second; only a process that speaks the protocol itself can.
 *
 * @example selectCommandProblem({ choices: [{ label: 'Red' }, { label: 'Blue' }] }) // { class: 'usage', message: 'select() received 2 options that were not a list. Several options need a list.' }
 */
export function selectCommandProblem(command: SelectChoices): Failure | undefined {
  const { choices, multiple, method } = command
  const problem = optionChoicesProblem(choices)
  if (problem !== undefined) return problem
  if (method === undefined && choices.some(onlySelectOption)) {
    return { class: 'usage', message: "select() takes an option's label or { value }. Name an option by its index, or by several keys, with selectOption()." }
  }
  if (multiple === true || choices.length === 1) return problem
  return { class: 'usage', message: `select() received ${choices.length} options that were not a list. Several options need a list.` }
}
