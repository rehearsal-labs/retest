import type { Observation } from './commands.ts'
import type { EmptyStep } from './locator.ts'
import type { ElementBox, ObservedFacts, WithheldFact, WithheldValue } from './look-facts.ts'
import { observedItemLimit } from './commands.ts'
import { truncateText, truncatedTextSchema, type TruncatedText } from './failures.ts'
import { emptyStepSchema } from './locator.ts'
import { elementBoxSchema, withheldValues } from './look-facts.ts'
import { s, type Schema } from './schema.ts'

/** How many UTF-16 code units of a match's text or value an observation event keeps. */
export const observedTextLimit = 4096
/** How many UTF-16 code units of each listed match's text an observation event keeps. */
export const observedItemTextLimit = 512

/**
 * What a look saw, as its `observation` event records it: the page text is cut to fit, never inside a surrogate pair.
 * `checked`, `enabled` and `emptyStep` are absent in runs recorded before looks read them.
 */
export type ObservedRecord = {
  count: number
  visible: boolean | null
  text: TruncatedText | null
  value: TruncatedText | null
  checked?: boolean | null
  enabled?: boolean | null
  items: { text: TruncatedText; visible: boolean }[]
  itemsTruncated: boolean
  emptyStep?: EmptyStep
  /** What a look read for a read of the test's, beyond what every look reads (lane D6, C-069). Absent for any other look. */
  read?: ReadRecord
  /**
   * R1 (D143): the one match was a password field or a native secure text field, whatever it held, or a field Retest
   * typed a secret into holding more than the placeholders of secrets Retest knows, so `value` is null and this says
   * why. Absent otherwise.
   */
  valueWithheld?: WithheldValue
  /**
   * R1 (D143): `text` and the listed texts are written with the text of a field Retest typed a secret into, or of
   * anything inside one, as `[withheld]`. Absent when nothing was left out.
   */
  textWithheld?: true
}

/**
 * What a read's look read beyond every look, as its event records it: each text cut to fit, as every text of a look is,
 * the first `observedItemLimit` of every match's text, and why a fact was withheld (R1).
 */
export type ReadRecord = {
  attribute?: TruncatedText | null
  textContent?: TruncatedText
  innerText?: TruncatedText | null
  inputValue?: TruncatedText | null
  box?: ElementBox | null
  texts?: TruncatedText[]
  textsTruncated?: true
  withheld?: WithheldFact
}

const cutOrNull = s.optional(s.nullable(truncatedTextSchema))

const readRecordSchema = s.object({
  attribute: cutOrNull,
  textContent: s.optional(truncatedTextSchema),
  innerText: cutOrNull,
  inputValue: cutOrNull,
  box: s.optional(s.nullable(elementBoxSchema)),
  texts: s.optional(s.array(truncatedTextSchema)),
  textsTruncated: s.optional(s.literal(true)),
  withheld: s.optional(s.enum(['password', 'secret'])),
})

export const observedRecordSchema: Schema<ObservedRecord> = s.object({
  count: s.number({ integer: true, min: 0 }),
  visible: s.nullable(s.boolean()),
  text: s.nullable(truncatedTextSchema),
  value: s.nullable(truncatedTextSchema),
  checked: s.optional(s.nullable(s.boolean())),
  enabled: s.optional(s.nullable(s.boolean())),
  items: s.array(s.object({ text: truncatedTextSchema, visible: s.boolean() })),
  itemsTruncated: s.boolean(),
  emptyStep: s.optional(emptyStepSchema),
  read: s.optional(readRecordSchema),
  valueWithheld: s.optional(s.enum(withheldValues)),
  textWithheld: s.optional(s.literal(true)),
})

/**
 * An observation as its event records it. Only text is cut, and the facts a check asked for beyond what every look
 * reads (`Observation.facts`) are left out, so the event keeps its shape: the assertion's `actual` says what they were.
 *
 * @example observedRecord(observation).text // { text: 'Saved', truncated: false, length: 5 }
 */
export function observedRecord(observation: Observation): ObservedRecord {
  const { count, visible, text, value, checked, enabled, items, itemsTruncated, emptyStep, facts } = textAsWritten(observation)
  const read = facts === undefined ? undefined : readRecord(facts)
  const withheld = valueWithheldFromRecord(observation)
  return {
    count,
    visible,
    text: text === null ? null : truncateText(text, observedTextLimit),
    value: value === null || withheld !== undefined ? null : truncateText(value, observedTextLimit),
    ...(withheld === undefined ? {} : { valueWithheld: withheld }),
    ...(observation.textWithheld === undefined ? {} : { textWithheld: true as const }),
    checked,
    enabled,
    items: items.map((item) => ({ text: truncateText(item.text, observedItemTextLimit), visible: item.visible })),
    itemsTruncated,
    ...(emptyStep === undefined ? {} : { emptyStep }),
    ...(read === undefined ? {} : { read }),
  }
}

// A value Retest may write down although it is a field's Retest typed a secret into: none at all, or only the
// placeholders of secrets Retest knows, as the redactor writes them.
const placeholdersOnly = /^(?:\{\{[^{}]+\}\})*$/

/**
 * R1 (D143): why a look's value must not be written down, into an observation, an assertion's `actual`, a failure, the
 * test file's process or the door's answer, or undefined when it may be. The value of a password field, and of a phone's
 * or a Mac app's secure text field, is withheld whatever it holds, the page's or the app's own value, plain text the
 * test typed, bullets, a placeholder or nothing, since Retest knows a secret only by what it typed; so the record says
 * so whatever the platform chose to give. The value of a field Retest typed a secret into is withheld unless it is empty
 * or only the `{{name}}` of secrets Retest knows, since the page may have changed the secret into a form no redactor
 * finds. Retest's own process still judges the value as it is.
 *
 * @example valueWithheldFromRecord({ value: 'retupmoc', valueWithheld: 'secret' }) // 'secret'
 * @example valueWithheldFromRecord({ value: '{{card}}', valueWithheld: 'secret' }) // undefined
 * @example valueWithheldFromRecord({ value: '', valueWithheld: 'password' }) // 'password'
 * @example valueWithheldFromRecord({ value: null, valueWithheld: 'secure' }) // 'secure'
 */
export function valueWithheldFromRecord(observation: Pick<Observation, 'value' | 'valueWithheld'>): WithheldValue | undefined {
  const { value, valueWithheld } = observation
  if (valueWithheld === undefined) return undefined
  if (valueWithheld !== 'secret') return valueWithheld
  return value === null || placeholdersOnly.test(value) ? undefined : 'secret'
}

/**
 * R1 (D143): an observation as it may leave Retest's own process, to the test file's process or the door: the value
 * `valueWithheldFromRecord` withholds is none, and `valueWithheld` says why.
 *
 * @example withValueWithheld({ ...look, value: 'pw-canary', valueWithheld: 'password' }).value // null
 */
export function withValueWithheld(observation: Observation): Observation {
  const written = textAsWritten(observation)
  return valueWithheldFromRecord(observation) === undefined ? written : { ...written, value: null }
}

/**
 * R1 (D143): an observation with its text and listed texts as every record writes them: where a field Retest typed a
 * secret into made up part of them, that part reads `[withheld]`. Retest's own process judges the observation as it is;
 * everything it writes or hands on, a check's `actual` and words included, reads this.
 *
 * @example textAsWritten({ ...look, text: 'Note: hunter2', textWithheld: { text: 'Note: [withheld]', items: ['Note: [withheld]'] } }).text // 'Note: [withheld]'
 */
export function textAsWritten(observation: Observation): Observation {
  const { textWithheld, ...rest } = observation
  if (textWithheld === undefined) return observation
  return { ...rest, text: textWithheld.text, items: observation.items.map((item, index) => ({ ...item, text: textWithheld.items[index] ?? item.text })) }
}

// The facts a read asked for, as the record keeps them; none when the look read none of the read's own.
function readRecord(facts: ObservedFacts): ReadRecord | undefined {
  const cut = (text: string): TruncatedText => truncateText(text, observedTextLimit)
  const cutOrNone = (text: string | null): TruncatedText | null => (text === null ? null : cut(text))
  const { attribute, textContent, innerText, inputValue, box, texts, withheld } = facts
  // R1 (D143): a look that withheld a fact keeps every fact a read gives out of its record, whatever another part of it
  // read; a look reads one such fact.
  if (withheld !== undefined) return { withheld }
  const record: ReadRecord = {
    ...(attribute === undefined ? {} : { attribute: cutOrNone(attribute) }),
    ...(textContent === undefined ? {} : { textContent: cut(textContent) }),
    ...(innerText === undefined ? {} : { innerText: cutOrNone(innerText) }),
    ...(inputValue === undefined ? {} : { inputValue: cutOrNone(inputValue) }),
    ...(box === undefined ? {} : { box }),
    ...(texts === undefined ? {} : { texts: texts.slice(0, observedItemLimit).map((each) => truncateText(each, observedItemTextLimit)) }),
    ...(texts !== undefined && texts.length > observedItemLimit ? { textsTruncated: true as const } : {}),
    ...(withheld === undefined ? {} : { withheld }),
  }
  return Object.keys(record).length === 0 ? undefined : record
}

const observationIdPattern = /^o[1-9]\d*$/

/**
 * The id of an attempt's observation, counted from 1 within the attempt.
 *
 * @example formatObservationId(3) // 'o3'
 */
export function formatObservationId(sequence: number): string {
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new RangeError(`An observation is counted from 1, received ${sequence}.`)
  }
  return `o${sequence}`
}

/**
 * Whether text has the shape of an observation id. Only the parent knows which ids it served.
 *
 * @example isObservationId('o12') // true
 */
export function isObservationId(text: string): boolean {
  return observationIdPattern.test(text)
}
