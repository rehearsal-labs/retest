import { Refusal } from './errors.ts'

// A pattern a test gives, or one Retest makes of a test's text, goes into Playwright's selector string: Playwright writes
// it there as `/source/flags`. Playwright's splitter (`parseSelectorString`) reads a quote, a double quote or a backtick
// as the start of a quoted run and `>>` as the end of a part, and Playwright's own escaping of a pattern
// (`escapeRegexForSelector`) leaves a pattern with the `u` or `v` flag as it is. A quote in such a pattern opened a run
// that took every later step of the selector inside this one's body (third review, finding 2). Retest does not lean on
// that escaping: before any pattern reaches Playwright, each of those characters is written as an escape that matches
// the same text in every mode. A quote of any kind is never syntax in a JavaScript pattern, so it is always a literal,
// and `\x27`, `\x22` and `\x60` match it, outside a character class and inside one, with or without `u` and `v`. Of `>>`,
// the second `>` is always a literal too (a `>` closes a group's name only after a name's character), so it becomes
// `\x3e`; in a `v` mode class `>>` is no pattern at all, and such a pattern never compiled. An escape keeps its next
// character, which Playwright's splitter skips as well.

const quoteEscapes: Readonly<Record<string, string>> = { "'": '\\x27', '"': '\\x22', '`': '\\x60' }

/**
 * A pattern's source with each quote, double quote and backtick, and the second `>` of each `>>`, written as a hex
 * escape that matches the same character.
 *
 * @example selectorSafeSource("Ada's task") // 'Ada\\x27s task'
 * @example selectorSafeSource('a >> b') // 'a >\\x3e b'
 */
export function selectorSafeSource(source: string): string {
  let written = ''
  for (let index = 0; index < source.length; index += 1) {
    const character = source.charAt(index)
    if (character === '\\') {
      written += source.slice(index, index + 2)
      index += 1
    } else if (character === '>' && source.charAt(index + 1) === '>') {
      written += '>\\x3e'
      index += 1
    } else {
      written += quoteEscapes[character] ?? character
    }
  }
  return written
}

/**
 * The pattern as Retest hands it to Playwright: the same flags, and a source that holds none of the characters
 * Playwright's splitter reads. A pattern whose written form does not compile is refused by name, with what to write.
 *
 * @example selectorPattern(/Ada's task/u) // /Ada\x27s task/u
 */
export function selectorPattern(pattern: RegExp): RegExp {
  const source = selectorSafeSource(pattern.source)
  if (source === pattern.source) return pattern
  try {
    return new RegExp(source, pattern.flags)
  } catch {
    const problem = `Retest could not write the pattern ${String(pattern)} into Playwright's selector. Write \\x27 for ', \\x22 for ", \\x60 for \` and >\\x3e for >> in it.`
    throw new Refusal('A pattern Retest could not write into a selector', ({ command }) => ({ class: 'usage', message: `Could not ${command}: ${problem}` }))
  }
}
