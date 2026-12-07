// The rule a page reads its visible text by, for the stand-in pages of the unit suite.
import type { TextQuery } from '../../src/protocol/host-check.ts'
import { normalizeText } from '../../src/protocol/text.ts'

/**
 * Text as a text check compares it: whitespace normalised as locators normalise it, and lowercased when the
 * check ignores case.
 *
 * @example normalizePageText('  Order\n  PLACED ', true) // 'order placed'
 */
export function normalizePageText(text: string, ignoreCase: boolean): string {
  const normalized = normalizeText(text)
  return ignoreCase ? normalized.toLowerCase() : normalized
}

/**
 * Whether a page's visible text holds the query's text, both read by `normalizePageText`.
 *
 * @example pageTextHolds('Thank you.\nYour order is placed.', { text: 'order is placed', ignoreCase: false }) // true
 */
export function pageTextHolds(pageText: string, query: TextQuery): boolean {
  return normalizePageText(pageText, query.ignoreCase).includes(normalizePageText(query.text, query.ignoreCase))
}
