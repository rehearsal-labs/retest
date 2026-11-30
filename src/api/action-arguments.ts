import type { PageCommand } from '../protocol/commands.ts'
import type { Failure } from '../protocol/failures.ts'
import type { OptionChoiceRecord } from '../protocol/option-choices.ts'
import { failure } from '../protocol/failures.ts'
import { optionChoicesProblem } from '../protocol/option-choices.ts'
import { isArray, isPlainObject } from '../protocol/schema.ts'
import { scrollProblem } from '../protocol/scroll-delta.ts'
import { formatValue } from './format-value.ts'

// Each reader checks what a JavaScript caller passed, since types do not reach it, then applies the protocol's own
// rule, so the test process refuses with the message the parent would.

/** What a `select` command carries besides its locator: the options, and `multiple` when the test passed a list. */
export type SelectArgument = Pick<Extract<PageCommand, { kind: 'select' }>, 'choices' | 'multiple'>

/** What a `scroll` command carries besides its locator: both axes, 0 for one the test left out. */
export type ScrollArgument = Pick<Extract<PageCommand, { kind: 'scroll' }>, 'x' | 'y'>

type Refusal = { readonly ok: false; readonly failure: Failure }

export type ReadArgument<T> = { readonly ok: true; readonly value: T } | Refusal

/**
 * Reads what `select()` was given: a label, `{ value }`, or a non-empty list of them.
 *
 * @example readSelectArgument(['Red', { value: 'b' }]) // { ok: true, value: { choices: [{ label: 'Red' }, { value: 'b' }], multiple: true } }
 */
export function readSelectArgument(argument: unknown): ReadArgument<SelectArgument> {
  const refusal = (): Refusal =>
    usage(`select() takes an option's label, such as 'Canada', its value, such as { value: 'ca' }, or a list of these, received ${formatValue(argument)}.`)
  if (!isArray(argument)) {
    const choice = optionChoice(argument)
    return choice === undefined ? refusal() : { ok: true, value: { choices: [choice] } }
  }
  const choices: OptionChoiceRecord[] = []
  for (const item of argument) {
    const choice = optionChoice(item)
    if (choice === undefined) return refusal()
    choices.push(choice)
  }
  const problem = optionChoicesProblem(choices)
  return problem === undefined ? { ok: true, value: { choices, multiple: true } } : { ok: false, failure: problem }
}

/**
 * Reads what `selectOption()` was given, in Playwright's forms (C-020): a string, which names the option whose value or
 * label it is; an object of `value`, `label` and `index`, each of which must match; or a non-empty list of these for a
 * `<select multiple>`.
 *
 * @example readSelectOptionArgument({ index: 2 }) // { ok: true, value: { choices: [{ index: 2 }] } }
 */
export function readSelectOptionArgument(argument: unknown): ReadArgument<SelectArgument> {
  const refusal = (): Refusal =>
    usage(`selectOption() takes an option's value or label, such as 'ca', an object of value, label and index, such as { label: 'Canada' } or { index: 2 }, or a list of these, received ${formatValue(argument)}.`)
  const items: readonly unknown[] = isArray(argument) ? argument : [argument]
  const choices: OptionChoiceRecord[] = []
  for (const item of items) {
    const choice = selectOptionChoice(item)
    if (choice === undefined) return refusal()
    choices.push(choice)
  }
  if (choices.length === 0) return usage('selectOption() needs at least one option, received an empty list.')
  return { ok: true, value: isArray(argument) ? { choices, multiple: true } : { choices } }
}

/**
 * Reads what `scroll()` was given: `{ x, y }` in CSS pixels, either left out for 0, and not both 0.
 *
 * @example readScrollArgument({ y: 600 }) // { ok: true, value: { x: 0, y: 600 } }
 */
export function readScrollArgument(argument: unknown): ReadArgument<ScrollArgument> {
  const refusal = (): Refusal => usage(`scroll() takes x and y in CSS pixels, such as { y: 600 }, received ${formatValue(argument)}.`)
  if (!isPlainObject(argument) || Object.keys(argument).some((key) => key !== 'x' && key !== 'y')) return refusal()
  const { x = 0, y = 0 } = argument
  if (typeof x !== 'number' || typeof y !== 'number') return refusal()
  const problem = scrollProblem({ x, y })
  return problem === undefined ? { ok: true, value: { x, y } } : { ok: false, failure: problem }
}

function optionChoice(value: unknown): OptionChoiceRecord | undefined {
  if (typeof value === 'string') return { label: value }
  if (!isPlainObject(value) || Object.keys(value).length !== 1) return undefined
  const { value: optionValue } = value
  return typeof optionValue === 'string' ? { value: optionValue } : undefined
}

// One option as selectOption names it: a string, or an object of value, label and index, at least one of them.
function selectOptionChoice(item: unknown): OptionChoiceRecord | undefined {
  if (typeof item === 'string') return { text: item }
  if (!isPlainObject(item)) return undefined
  const named = Object.entries(item).filter(([, value]) => value !== undefined)
  if (named.length === 0 || named.some(([key]) => key !== 'value' && key !== 'label' && key !== 'index')) return undefined
  const { value, label, index } = item
  if ((value !== undefined && typeof value !== 'string') || (label !== undefined && typeof label !== 'string')) return undefined
  if (index !== undefined && (typeof index !== 'number' || !Number.isInteger(index) || index < 0)) return undefined
  const at = typeof index === 'number' ? { index } : {}
  if (typeof label === 'string') return { label, ...(typeof value === 'string' ? { value } : {}), ...at }
  if (typeof value === 'string') return { value, ...at }
  return typeof index === 'number' ? { index } : undefined
}

function usage(message: string): Refusal {
  return { ok: false, failure: failure('usage', message) }
}
