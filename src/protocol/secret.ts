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
 * Why a fill typed nothing when its guard on typing could not be reached. `shown` is the text, a secret by its placeholder.
 *
 * @example unreachedGuardWords("getByTestId('pin')", '{{pin}}').startsWith("Could not fill getByTestId('pin') with {{pin}}") // true
 */
export function unreachedGuardWords(field: string, shown: string): string {
  return `Could not fill ${field} with ${shown}: Retest could not reach its guard on typing in the field's document, as when the page removes the field or rewrites the document. Retest did not type ${shown}.`
}
