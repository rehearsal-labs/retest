import { s, type Schema } from './schema.ts'

/** A secret named in place of its value. Only the parent process knows the value. */
export type SecretRef = { secret: string }

export const secretRefSchema: Schema<SecretRef> = s.object({ secret: s.string() })

/**
 * What stands in for a secret's value in anything Retest records, prints or sends to a test file's process.
 *
 * @example secretPlaceholder('password') // '{{password}}'
 */
export function secretPlaceholder(name: string): string {
  return `{{${name}}}`
}

/**
 * Which document a made-up response served, or one Retest cannot tell from such a document, can read a secret's field
 * (R1; D117, D136), as a refused fill's `details.reader` names it: the field's own document, a frame of the page, a
 * page along its chain of openers, a page it opened, a page opened beside it that can reach it by name, a document at an
 * address a route served earlier in the test, or a document Retest saw no answer for.
 */
export const madeUpReaders = ['field', 'frame', 'opener', 'popup', 'by-name', 'served-before', 'untold'] as const

export type MadeUpReaderKind = (typeof madeUpReaders)[number]

/** Whether a value names one of `madeUpReaders`. */
export function isMadeUpReaderKind(value: unknown): value is MadeUpReaderKind {
  return typeof value === 'string' && (madeUpReaders as readonly string[]).includes(value)
}

/** `details.check` of a secret refused because a made-up document can read its field (R1). */
export const madeUpReaderCheck = 'made-up-reader'
