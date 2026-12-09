import { patternProblem, stringLiteral } from './locator.ts'
import { screenshotNameProblem } from './screenshot.ts'

// `toMatchAriaSnapshot`: the ARIA tree of one element as Playwright's `ariaSnapshot()` writes it, read by the parent and
// redacted, against a snapshot, line by line. No YAML is parsed: a line matches when it is the same text, or when the
// snapshot writes a name, or a role's text, as `/pattern/` and the tree's, in the same place, matches that RegExp.

// A pattern's source, whose character classes may hold a slash. A line: its indentation and dash, its key, and what
// follows. A key ends at its first ': ', unless it is in single quotes, as YAML and Playwright write one holding ': ', or
// is a role and a name's pattern. Then a name and a text, each as a snapshot writes a pattern and as the tree writes it.
const source = String.raw`(?:\\.|\[(?:\\.|[^\]\\])*\]|[^\\/[])+`
const linePattern = new RegExp(String.raw`^(\s*- )('(?:[^']|'')*'|[a-z]+ \/${source}\/(?:[^:]|:(?! |$))*|(?:[^:]|:(?! |$))*)(.*)$`)
const namePattern = new RegExp(String.raw`^([a-z]+ )\/(${source})\/(.*)$`)
const quotedName = /^([a-z]+ )("(?:\\.|[^"\\])*")(.*)$/
const textPattern = new RegExp(String.raw`^(: )\/(${source})\/()$`)
const quotedText = /^: ("(?:\\.|[^"\\])*")$/
const shownText = /^(: )(.+)()$/

/** How many characters of a check's values a record keeps: a whole page's ARIA tree, so its diff reaches the difference. */
export function recordedLimit(matcher: string): number | undefined {
  return matcher === 'toMatchAriaSnapshot' ? 256 * 1024 : undefined
}

/**
 * Where a test file's ARIA baseline is, POSIX and relative to the project's root: beside the test file, in
 * `__snapshots__/<file name>/`, one file for every engine and system.
 *
 * @example ariaBaselineFile('tests/shop.retest.ts', 'checkout') // 'tests/__snapshots__/shop.retest.ts/checkout.aria.yml'
 */
export function ariaBaselineFile(testFile: string, name: string): string {
  const cut = testFile.lastIndexOf('/')
  return `${testFile.slice(0, cut + 1)}__snapshots__/${testFile.slice(cut + 1)}/${name}.aria.yml`
}

/**
 * A snapshot's lines as they are compared: its byte order mark, blank first and last lines and shared indentation dropped.
 *
 * @example ariaLines('\n    - heading "Checkout"\n      - text: Total\n  ') // ['- heading "Checkout"', '  - text: Total']
 */
export function ariaLines(text: string): string[] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  while (lines[0]?.trim() === '') lines.shift()
  while (lines.at(-1)?.trim() === '') lines.pop()
  const indent = Math.min(...lines.filter((line) => line.trim() !== '').map((line) => line.length - line.trimStart().length))
  return lines.map((line) => line.slice(indent))
}

/**
 * Whether a tree's lines match a snapshot's: as many lines, each the same text, or a name or a text its pattern finds.
 *
 * @example ariaMatches(['- heading /Order #\\d+/', '- paragraph: /Total: \\$\\d+/'], [`- 'heading "Order #12"'`, '- paragraph: "Total: $49"']) // true
 */
export function ariaMatches(expected: readonly string[], received: readonly string[]): boolean {
  return expected.length === received.length && expected.every((line, index) => lineMatches(line, received[index] ?? ''))
}

/**
 * Quotes unquoted `: /.../` text values before writing an ARIA baseline, so literal page text that looks like
 * a RegExp is never read back as a live pattern. Property lines such as `- /url: /api/` stay as they are.
 */
export function quoteAriaBaseline(tree: string): string {
  return tree.split('\n').map(quoteAriaLine).join('\n')
}

function quoteAriaLine(line: string): string {
  const [, lead, rawKey, rest] = linePattern.exec(line) ?? []
  if (lead === undefined || rawKey === undefined || rest === undefined) return line
  const key = /^'.*'$/.test(rawKey) ? rawKey.slice(1, -1).replaceAll("''", "'") : rawKey
  if (key.startsWith('/') || !/^: \/.*\/$/.test(rest)) return line
  return `${lead}${rawKey}: ${JSON.stringify(rest.slice(2))}`
}

/**
 * The tree's lines as a diff shows them: a line that a line of the snapshot with a pattern or a quoted text matches,
 * each used once and in order, is written as the snapshot wrote it, so the diff marks only the lines that differ.
 */
export function ariaShown(expected: readonly string[], received: readonly string[]): string {
  const flexible = expected.filter((line) => patternsOf(line).length > 0 || isQuotedTextLine(line))
  let next = 0
  return received.map((line) => {
    const at = flexible.findIndex((written, index) => index >= next && lineMatches(written, line))
    next = at === -1 ? next : at + 1
    return flexible[at] ?? line
  }).join('\n')
}

/**
 * Why a snapshot cannot be compared, or undefined when it can: it has no `.not`, an empty one proves nothing, a
 * baseline's name must name one file, and a test's pattern must be a RegExp; a baseline's line that only looks like one
 * matches the same text.
 *
 * @example ariaSnapshotProblem({ text: '  ' }) // 'got an empty snapshot, so the check proves nothing. Write the tree you expect, or the name of its baseline.'
 */
export function ariaSnapshotProblem(record: { readonly text?: string; readonly name?: string; readonly not?: true }): string | undefined {
  if (record.not === true) return 'has no .not, since a tree that differs in any line would pass it.'
  const named = record.name === undefined ? undefined : screenshotNameProblem(record.name, 'baseline')
  if (named !== undefined) return `received the name ${stringLiteral(record.name ?? '')}. ${named}`
  if (record.text === undefined) return undefined
  if (record.text.trim() === '') return 'got an empty snapshot, so the check proves nothing. Write the tree you expect, or the name of its baseline.'
  if (record.name !== undefined) return undefined
  for (const written of ariaLines(record.text).flatMap(patternsOf)) {
    const problem = patternProblem({ pattern: written, flags: '' })
    if (problem !== undefined) return `has the pattern /${written}/, which is not a RegExp: ${problem}`
  }
  return undefined
}

function lineMatches(expected: string, received: string): boolean {
  if (expected === received) return true
  const want = lineParts(expected)
  const got = lineParts(received)
  if (want === undefined || got === undefined || want.lead !== got.lead || !partMatches(want.key, got.key, namePattern, quotedName)) return false
  // A property's line, such as `/url:`, holds no pattern.
  return want.key.startsWith('/') ? want.rest === got.rest : textMatches(want.rest, got.rest)
}

function textMatches(want: string, got: string): boolean {
  if (partMatches(want, got, textPattern, shownText)) return true
  const [, quoted] = quotedText.exec(want) ?? []
  const [, , shown] = shownText.exec(got) ?? []
  if (quoted === undefined || shown === undefined) return false
  const expected = parseText(quoted)
  const received = parseText(shown)
  return expected !== undefined && expected === received
}

function parseText(text: string): string | undefined {
  if (!text.startsWith('"')) return text
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'string' ? value : undefined
  } catch {
    return undefined
  }
}

function isQuotedTextLine(line: string): boolean {
  const parts = lineParts(line)
  return parts !== undefined && !parts.key.startsWith('/') && quotedText.test(parts.rest)
}

// A key, or what follows it, that is the same, or that the snapshot wrote as `/pattern/` where the tree's text matches it.
function partMatches(want: string, got: string, pattern: RegExp, shown: RegExp): boolean {
  if (want === got) return true
  const [, before, written, after] = pattern.exec(want) ?? []
  const [, shownBefore, text, shownAfter] = shown.exec(got) ?? []
  if (written === undefined || text === undefined || before !== shownBefore || after !== shownAfter) return false
  try {
    const value: unknown = text.startsWith('"') ? JSON.parse(text) : text
    return typeof value === 'string' && new RegExp(written).test(value)
  } catch {
    return false
  }
}

function lineParts(line: string): { lead: string; key: string; rest: string } | undefined {
  const [, lead, key, rest] = linePattern.exec(line) ?? []
  if (lead === undefined || key === undefined || rest === undefined) return undefined
  return { lead, key: /^'.*'$/.test(key) ? key.slice(1, -1).replaceAll("''", "'") : key, rest }
}

// The sources of the patterns a line of a snapshot writes: its name's, and its text's.
function patternsOf(line: string): string[] {
  const parts = lineParts(line)
  const name = namePattern.exec(parts?.key ?? '')?.[2]
  const text = parts === undefined || parts.key.startsWith('/') ? undefined : textPattern.exec(parts.rest)?.[2]
  return [name, text].filter((each) => each !== undefined)
}
