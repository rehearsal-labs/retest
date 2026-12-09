import { patternProblem, stringLiteral } from './locator.ts'
import { screenshotNameProblem } from './screenshot.ts'

// `toMatchAriaSnapshot`: the ARIA tree of one element as Playwright's `ariaSnapshot()` writes it, read by the parent and
// redacted, against a snapshot, line by line. No YAML is parsed: a line matches when it is the same text, or when the
// snapshot writes its name as `/pattern/` and the tree's name, in the same place, matches that RegExp.

// A line whose name is written `/pattern/`, and a line of the tree with its name in double quotes, as Playwright writes it.
const patternLine = /^(\s*- \S+ )\/((?:\\.|[^\\/])+)\/(.*)$/
const quotedLine = /^(\s*- \S+ )("(?:\\.|[^"\\])*")(.*)$/

/**
 * How many characters of a check's expected and received values its records keep: a page's whole ARIA tree, so a diff
 * always reaches the first line that differs, and for any other check what `truncateText` keeps.
 */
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
 * A snapshot's lines as they are compared: blank first and last lines dropped, and the indentation every line shares.
 *
 * @example ariaLines('\n    - heading "Checkout"\n      - text: Total\n  ') // ['- heading "Checkout"', '  - text: Total']
 */
export function ariaLines(text: string): string[] {
  const lines = text.split(/\r?\n/)
  while (lines[0]?.trim() === '') lines.shift()
  while (lines.at(-1)?.trim() === '') lines.pop()
  const indent = Math.min(...lines.filter((line) => line.trim() !== '').map((line) => line.length - line.trimStart().length))
  return lines.map((line) => line.slice(indent))
}

/**
 * Whether a tree's lines match a snapshot's: as many lines, each the same text or a name its pattern finds.
 *
 * @example ariaMatches(['- heading /Order #\\d+/'], ['- heading "Order #12"']) // true
 */
export function ariaMatches(expected: readonly string[], received: readonly string[]): boolean {
  return expected.length === received.length && expected.every((line, index) => lineMatches(line, received[index] ?? ''))
}

/**
 * The tree's lines as a diff shows them: a line whose name the snapshot's pattern in the same place matched is written
 * as the snapshot wrote it, so the diff marks only the lines that differ.
 */
export function ariaShown(expected: readonly string[], received: readonly string[]): string {
  return received.map((line, index) => (expected[index] !== undefined && lineMatches(expected[index], line) ? expected[index] : line)).join('\n')
}

/**
 * Why a snapshot cannot be compared, or undefined when it can: it has no `.not`, an empty one proves nothing, a
 * baseline's name must name one file, and a name's pattern must be a RegExp.
 *
 * @example ariaSnapshotProblem({ text: '  ' }) // 'got an empty snapshot, so the check proves nothing. Write the tree you expect, or the name of its baseline.'
 */
export function ariaSnapshotProblem(record: { readonly text?: string; readonly name?: string; readonly not?: true }): string | undefined {
  if (record.not === true) return 'has no .not, since a tree that differs in any line would pass it.'
  const named = record.name === undefined ? undefined : screenshotNameProblem(record.name, 'baseline')
  if (named !== undefined) return `received the name ${stringLiteral(record.name ?? '')}. ${named}`
  if (record.text === undefined) return undefined
  if (record.text.trim() === '') return 'got an empty snapshot, so the check proves nothing. Write the tree you expect, or the name of its baseline.'
  for (const line of ariaLines(record.text)) {
    const source = patternLine.exec(line)?.[2]
    const problem = source === undefined ? undefined : patternProblem({ pattern: source, flags: '' })
    if (problem !== undefined) return `has the pattern /${source}/, which is not a RegExp: ${problem}`
  }
  return undefined
}

function lineMatches(expected: string, received: string): boolean {
  if (expected === received) return true
  const [, start, source, rest] = patternLine.exec(expected) ?? []
  const [, shownStart, quoted, shownRest] = quotedLine.exec(received) ?? []
  if (source === undefined || quoted === undefined || start !== shownStart || rest !== shownRest) return false
  try {
    const name: unknown = JSON.parse(quoted)
    return typeof name === 'string' && new RegExp(source).test(name)
  } catch {
    return false
  }
}
