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
  /** What a look read for a read of the test's, beyond what every look reads (C-069). Absent for any other look. */
  read?: ReadRecord
  /** Written by 0.6.0 and earlier; kept so older run folders stay readable. */
  valueWithheld?: WithheldValue
  /** Written by 0.6.0 and earlier; kept so older run folders stay readable. */
  textWithheld?: true
}

/**
 * What a read's look read beyond every look, as its event records it: each text cut to fit, as every text of a look is,
 * the first `observedItemLimit` of every match's text.
 */
export type ReadRecord = {
  attribute?: TruncatedText | null
  textContent?: TruncatedText
  innerText?: TruncatedText | null
  inputValue?: TruncatedText | null
  box?: ElementBox | null
  texts?: TruncatedText[]
  textsTruncated?: true
  /** Written by 0.6.0 and earlier; kept so older run folders stay readable. */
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
  const { count, visible, text, value, checked, enabled, items, itemsTruncated, emptyStep, facts } = observation
  const read = facts === undefined ? undefined : readRecord(facts)
  return {
    count,
    visible,
    text: text === null ? null : truncateText(text, observedTextLimit),
    value: value === null ? null : truncateText(value, observedTextLimit),
    checked,
    enabled,
    items: items.map((item) => ({ text: truncateText(item.text, observedItemTextLimit), visible: item.visible })),
    itemsTruncated,
    ...(emptyStep === undefined ? {} : { emptyStep }),
    ...(read === undefined ? {} : { read }),
  }
}

// The facts a read asked for, as the record keeps them; none when the look read none of the read's own.
function readRecord(facts: ObservedFacts): ReadRecord | undefined {
  const cut = (text: string): TruncatedText => truncateText(text, observedTextLimit)
  const cutOrNone = (text: string | null): TruncatedText | null => (text === null ? null : cut(text))
  const { attribute, textContent, innerText, inputValue, box, texts } = facts
  const record: ReadRecord = {
    ...(attribute === undefined ? {} : { attribute: cutOrNone(attribute) }),
    ...(textContent === undefined ? {} : { textContent: cut(textContent) }),
    ...(innerText === undefined ? {} : { innerText: cutOrNone(innerText) }),
    ...(inputValue === undefined ? {} : { inputValue: cutOrNone(inputValue) }),
    ...(box === undefined ? {} : { box }),
    ...(texts === undefined ? {} : { texts: texts.slice(0, observedItemLimit).map((each) => truncateText(each, observedItemTextLimit)) }),
    ...(texts !== undefined && texts.length > observedItemLimit ? { textsTruncated: true as const } : {}),
  }
  return Object.keys(record).length === 0 ? undefined : record
}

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
