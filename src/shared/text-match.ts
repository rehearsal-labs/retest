import type { TextMatch } from '../protocol/locator.ts'
import { patternMatches } from '../protocol/locator.ts'
import { normalizeText } from '../protocol/text.ts'

/**
 * Whether text matches what a locator asks for (R9). Both sides are trimmed, with each run of whitespace read as one
 * space. `exact` compares the whole text, or else `wanted` need only appear in it; `ignoreCase` compares in any case.
 * A pattern is searched for in the trimmed text with its own flags, and neither option applies to it.
 *
 * @example matchesText('  Save\n draft ', 'save', { exact: false, ignoreCase: true }) // true
 * @example matchesText('Save draft', { pattern: '^save', flags: 'i' }, { exact: true, ignoreCase: false }) // true
 */
export function matchesText(actual: string, wanted: TextMatch, { exact, ignoreCase }: { readonly exact: boolean; readonly ignoreCase: boolean }): boolean {
  const fold = (text: string): string => (ignoreCase ? normalizeText(text).toLowerCase() : normalizeText(text))
  if (typeof wanted !== 'string') return patternMatches(normalizeText(actual), wanted)
  return exact ? fold(actual) === fold(wanted) : fold(actual).includes(fold(wanted))
}
