// Ported from Playwright 1.65.1, `packages/isomorphic/cssTokenizer.ts` (https://github.com/microsoft/playwright).
// Playwright is Copyright (c) Microsoft Corporation and licensed under the Apache License, Version 2.0; this file of it
// states its own licence and origin, quoted here as its header writes them:
//   "The code in this file is licensed under the CC0 license.
//   http://creativecommons.org/publicdomain/zero/1.0/
//   It is free to use for any purpose. No attribution, permission, or reproduction of this license is required."
//   "Original at https://github.com/tabatkins/parse-css"
// See NOTICE.

// How Playwright reads the CSS part of a selector, so Retest can read a test's CSS the way Playwright will before
// anything reaches it. This is a port of the CSS tokenizer Playwright 1.65.1 runs in `parseCSS` (its bundle
// `playwright-core/lib/coreBundle.js`, `packages/isomorphic/cssTokenizer.ts`: the functions at lines 1507 to 2040 and
// the token classes at lines 2089 to 2470), itself a port of Tab Atkins' `parse-css`. It decides every boundary and
// every decoded name as Playwright's does: comments are dropped before each token, an escape inside a name is decoded,
// and a quoted string is one token. It keeps two facts Playwright throws away and Retest refuses by name: that a comment
// was dropped, and that a name was decoded from an escape.

/** A CSS token, as Playwright's tokenizer gives it, with `escaped` on a name that held an escape. */
export type CssToken =
  | { readonly type: 'IDENT' | 'FUNCTION' | 'AT-KEYWORD' | 'HASH' | 'STRING' | 'URL'; readonly value: string; readonly escaped: boolean }
  | { readonly type: 'DELIM'; readonly value: string }
  | { readonly type: CssMarkType }

type CssMarkType =
  | 'NUMBER'
  | 'PERCENTAGE'
  | 'DIMENSION'
  | 'WHITESPACE'
  | 'CDO'
  | 'CDC'
  | ':'
  | ';'
  | ','
  | '{'
  | '}'
  | '['
  | ']'
  | '('
  | ')'
  | '~='
  | '|='
  | '^='
  | '$='
  | '*='
  | '||'
  | 'BADSTRING'
  | 'BADURL'
  | 'EOF'

/** A CSS string read as tokens, and how many comments the tokenizer dropped on the way. */
export type CssTokens = { readonly tokens: readonly CssToken[]; readonly comments: number }

const maximumCodePoint = 1114111
const replacement = 65533

const between = (code: number, first: number, last: number): boolean => code >= first && code <= last
const digit = (code: number): boolean => between(code, 48, 57)
const hexDigit = (code: number): boolean => digit(code) || between(code, 65, 70) || between(code, 97, 102)
const letter = (code: number): boolean => between(code, 65, 90) || between(code, 97, 122)
const nameStart = (code: number): boolean => letter(code) || code >= 128 || code === 95
const nameCharacter = (code: number): boolean => nameStart(code) || digit(code) || code === 45
const nonPrintable = (code: number): boolean => between(code, 0, 8) || code === 11 || between(code, 14, 31) || code === 127
const newline = (code: number): boolean => code === 10
const whitespace = (code: number): boolean => newline(code) || code === 9 || code === 32

// Line breaks, NUL and surrogate pairs as the tokenizer reads them (`preprocess`, line 1541).
function codePointsOf(text: string): number[] {
  const points: number[] = []
  for (let index = 0; index < text.length; index++) {
    let code = text.charCodeAt(index)
    if (code === 13 && text.charCodeAt(index + 1) === 10) {
      code = 10
      index++
    }
    if (code === 13 || code === 12) code = 10
    if (code === 0) code = replacement
    if (between(code, 55296, 56319) && between(text.charCodeAt(index + 1), 56320, 57343)) {
      code = 65536 + (code - 55296) * 1024 + (text.charCodeAt(index + 1) - 56320)
      index++
    }
    points.push(code)
  }
  return points
}

function stringFromCode(code: number): string {
  if (code <= 65535) return String.fromCharCode(code)
  const above = code - 65536
  return String.fromCharCode(Math.floor(above / 1024) + 55296) + String.fromCharCode((above % 1024) + 56320)
}

/**
 * Reads a CSS string into tokens as Playwright 1.65.1's tokenizer does (`tokenize`, line 1571). It throws where
 * Playwright's throws, on a string that would loop.
 *
 * @example cssTokens('li:has\\-text("Saved")').tokens[2] // { type: 'FUNCTION', value: 'has-text', escaped: true }
 * @example cssTokens('li:/**\/has-text("Saved")').comments // 1
 */
export function cssTokens(source: string): CssTokens {
  const points = codePointsOf(source)
  let index = -1
  let code = -1
  let comments = 0
  // Set while a name is read, when one of its characters came from an escape.
  let decoded = false
  const tokens: CssToken[] = []

  const at = (position: number): number => (position >= points.length ? -1 : (points[position] ?? -1))
  const next = (count = 1): number => {
    if (count > 3) throw new Error('Spec Error: no more than three codepoints of lookahead.')
    return at(index + count)
  }
  const consume = (count = 1): boolean => {
    index += count
    code = at(index)
    return true
  }
  const reconsume = (): void => {
    index -= 1
  }
  const ended = (point: number = code): boolean => point === -1
  const mark = (type: CssMarkType): CssToken => ({ type })
  const delim = (point: number): CssToken => ({ type: 'DELIM', value: stringFromCode(point) })

  const validEscape = (first: number, second: number): boolean => first === 92 && !newline(second)
  const startsWithValidEscape = (): boolean => validEscape(code, next())
  const wouldStartIdentifier = (first: number, second: number, third: number): boolean => {
    if (first === 45) return nameStart(second) || second === 45 || validEscape(second, third)
    if (nameStart(first)) return true
    if (first === 92) return validEscape(first, second)
    return false
  }
  const startsWithIdentifier = (): boolean => wouldStartIdentifier(code, next(1), next(2))
  const wouldStartNumber = (first: number, second: number, third: number): boolean => {
    if (first === 43 || first === 45) return digit(second) || (second === 46 && digit(third))
    if (first === 46) return digit(second)
    return digit(first)
  }
  const startsWithNumber = (): boolean => wouldStartNumber(code, next(1), next(2))

  // `consumeComments`, line 1765.
  const consumeComments = (): void => {
    while (next(1) === 47 && next(2) === 42) {
      comments++
      consume(2)
      while (true) {
        consume()
        if (code === 42 && next() === 47) {
          consume()
          break
        } else if (ended()) {
          return
        }
      }
    }
  }

  // `consumeEscape`, line 1883.
  const consumeEscape = (): number => {
    consume()
    if (hexDigit(code)) {
      const digits = [code]
      for (let total = 0; total < 5; total++) {
        if (!hexDigit(next())) break
        consume()
        digits.push(code)
      }
      if (whitespace(next())) consume()
      const value = Number.parseInt(digits.map((each) => String.fromCharCode(each)).join(''), 16)
      return value > maximumCodePoint ? replacement : value
    }
    return ended() ? replacement : code
  }

  // `consumeAName`, line 1952.
  const consumeName = (): string => {
    let name = ''
    while (consume()) {
      if (nameCharacter(code)) {
        name += stringFromCode(code)
      } else if (startsWithValidEscape()) {
        decoded = true
        name += stringFromCode(consumeEscape())
      } else {
        reconsume()
        return name
      }
    }
    throw new Error('Internal parse error')
  }

  const named = (type: 'IDENT' | 'FUNCTION' | 'AT-KEYWORD' | 'HASH', read: () => string): CssToken => {
    decoded = false
    const value = read()
    return { type, value, escaped: decoded }
  }

  const consumeNumber = (): void => {
    if (next() === 43 || next() === 45) consume()
    while (digit(next())) consume()
    if (next(1) === 46 && digit(next(2))) {
      consume(2)
      while (digit(next())) consume()
    }
    const [first, second, third] = [next(1), next(2), next(3)]
    if ((first === 69 || first === 101) && digit(second)) {
      consume(2)
      while (digit(next())) consume()
    } else if ((first === 69 || first === 101) && (second === 43 || second === 45) && digit(third)) {
      consume(3)
      while (digit(next())) consume()
    }
  }

  const consumeNumeric = (): CssToken => {
    consumeNumber()
    if (wouldStartIdentifier(next(1), next(2), next(3))) {
      consumeName()
      return mark('DIMENSION')
    }
    if (next() === 37) {
      consume()
      return mark('PERCENTAGE')
    }
    return mark('NUMBER')
  }

  const consumeRemnantsOfBadUrl = (): void => {
    while (consume()) {
      if (code === 41 || ended()) return
      if (startsWithValidEscape()) consumeEscape()
    }
  }

  const consumeUrl = (): CssToken => {
    let value = ''
    while (whitespace(next())) consume()
    if (ended(next())) return { type: 'URL', value, escaped: false }
    while (consume()) {
      if (code === 41 || ended()) return { type: 'URL', value, escaped: false }
      if (whitespace(code)) {
        while (whitespace(next())) consume()
        if (next() === 41 || ended(next())) {
          consume()
          return { type: 'URL', value, escaped: false }
        }
        consumeRemnantsOfBadUrl()
        return mark('BADURL')
      }
      if (code === 34 || code === 39 || code === 40 || nonPrintable(code)) {
        consumeRemnantsOfBadUrl()
        return mark('BADURL')
      }
      if (code === 92) {
        if (!startsWithValidEscape()) {
          consumeRemnantsOfBadUrl()
          return mark('BADURL')
        }
        value += stringFromCode(consumeEscape())
      } else {
        value += stringFromCode(code)
      }
    }
    throw new Error('Internal error')
  }

  const consumeIdentLike = (): CssToken => {
    decoded = false
    const name = consumeName()
    const escaped = decoded
    if (name.toLowerCase() === 'url' && next() === 40) {
      consume()
      while (whitespace(next(1)) && whitespace(next(2))) consume()
      if (next() === 34 || next() === 39) return { type: 'FUNCTION', value: name, escaped }
      if (whitespace(next()) && (next(2) === 34 || next(2) === 39)) return { type: 'FUNCTION', value: name, escaped }
      return consumeUrl()
    }
    if (next() === 40) {
      consume()
      return { type: 'FUNCTION', value: name, escaped }
    }
    return { type: 'IDENT', value: name, escaped }
  }

  const consumeString = (ending: number): CssToken => {
    let value = ''
    while (consume()) {
      if (code === ending || ended()) return { type: 'STRING', value, escaped: false }
      if (newline(code)) {
        reconsume()
        return mark('BADSTRING')
      }
      if (code === 92) {
        if (ended(next())) continue
        if (newline(next())) consume()
        else value += stringFromCode(consumeEscape())
      } else {
        value += stringFromCode(code)
      }
    }
    throw new Error('Internal error')
  }

  // A two-character mark when the next code point is `=` (or `|` for `||`), else the delimiter alone.
  const markOrDelim = (type: CssMarkType, follows: number): CssToken => {
    if (next() !== follows) return delim(code)
    consume()
    return mark(type)
  }

  // `consumeAToken`, line 1629.
  const consumeToken = (): CssToken => {
    consumeComments()
    consume()
    if (whitespace(code)) {
      while (whitespace(next())) consume()
      return mark('WHITESPACE')
    }
    switch (code) {
      case 34:
        return consumeString(34)
      case 35:
        if (nameCharacter(next()) || validEscape(next(1), next(2))) return named('HASH', consumeName)
        return delim(code)
      case 36:
        return markOrDelim('$=', 61)
      case 39:
        return consumeString(39)
      case 40:
        return mark('(')
      case 41:
        return mark(')')
      case 42:
        return markOrDelim('*=', 61)
      case 43:
        if (!startsWithNumber()) return delim(code)
        reconsume()
        return consumeNumeric()
      case 44:
        return mark(',')
      case 45:
        if (startsWithNumber()) {
          reconsume()
          return consumeNumeric()
        }
        if (next(1) === 45 && next(2) === 62) {
          consume(2)
          return mark('CDC')
        }
        if (startsWithIdentifier()) {
          reconsume()
          return consumeIdentLike()
        }
        return delim(code)
      case 46:
        if (!startsWithNumber()) return delim(code)
        reconsume()
        return consumeNumeric()
      case 58:
        return mark(':')
      case 59:
        return mark(';')
      case 60:
        if (next(1) === 33 && next(2) === 45 && next(3) === 45) {
          consume(3)
          return mark('CDO')
        }
        return delim(code)
      case 64:
        if (wouldStartIdentifier(next(1), next(2), next(3))) return named('AT-KEYWORD', consumeName)
        return delim(code)
      case 91:
        return mark('[')
      case 92:
        if (!startsWithValidEscape()) return delim(code)
        reconsume()
        return consumeIdentLike()
      case 93:
        return mark(']')
      case 94:
        return markOrDelim('^=', 61)
      case 123:
        return mark('{')
      case 124:
        if (next() === 61) {
          consume()
          return mark('|=')
        }
        return markOrDelim('||', 124)
      case 125:
        return mark('}')
      case 126:
        return markOrDelim('~=', 61)
    }
    if (digit(code)) {
      reconsume()
      return consumeNumeric()
    }
    if (nameStart(code)) {
      reconsume()
      return consumeIdentLike()
    }
    if (ended()) return mark('EOF')
    return delim(code)
  }

  let iterations = 0
  while (!ended(next())) {
    tokens.push(consumeToken())
    iterations++
    if (iterations > points.length * 2) throw new Error("I'm infinite-looping!")
  }
  return { tokens, comments }
}
