import type { FileLine } from '../runner/contract.ts'
import { readdirSync, type Stats } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { relativePosixPath } from '../shared/posix-path.ts'
import { findTestFiles, testFileSuffix } from '../shared/test-files.ts'
import { listWords } from '../shared/list-words.ts'
import { CliError, UsageError } from './errors.ts'
import { statIfPresent } from './file-system.ts'
import { suggest } from './suggest.ts'

/** Files as POSIX paths relative to the root, and the lines named with them, as `file:line` asks. */
export type NamedFiles = { files: string[]; locations: FileLine[] }

type Place = { line: number; row?: number }

type Named = { arg: string; path: string; file: string; place?: Place; inFolder?: true }

const ownSuffixes: readonly string[] = [testFileSuffix]
const lineColumnAndRow = /^([1-9]\d*)(?::[1-9]\d*)?(?:#([1-9]\d*))?$/

/**
 * Checks the files and folders named on the command line. Each may carry a line, `file:line`, to keep only the test,
 * `test.for` rows or `test.describe` block declared there; a column after it, as a code frame prints, is allowed.
 * `#row` after the line keeps one row of the `test.for` there, counted from 1. A folder stands for every test file in it
 * and below it, and a file a named folder holds runs once and whole.
 *
 * `suffixes` are the endings a test file may have: Retest's own, or Playwright's in a run of Playwright files.
 *
 * @example readFileArguments('/work', ['tests/a.retest.ts:7#2']) // { files: ['tests/a.retest.ts'], locations: [{ file: 'tests/a.retest.ts', line: 7, row: 2 }] }
 */
export function readFileArguments(cwd: string, args: readonly string[], suffixes: readonly string[] = ownSuffixes, folderSuffixes: readonly string[] = suffixes): NamedFiles {
  const files: string[] = []
  const locations: FileLine[] = []
  const wholeFiles = new Set<string>()
  const inFolders = new Set<string>()
  for (const { arg, path, file, place, inFolder } of expandArguments(cwd, args, suffixes, folderSuffixes)) {
    if (!files.includes(file)) files.push(file)
    if (inFolder === true) {
      inFolders.add(file)
      continue
    }
    const named = place === undefined ? wholeFiles.has(file) : locations.some((known) => known.file === file && known.line === place.line && known.row === place.row)
    if (named) throw new UsageError(`${arg} is named twice.`)
    if (place === undefined) wholeFiles.add(file)
    else locations.push({ file, ...place })
    if (wholeFiles.has(file) && locations.some((known) => known.file === file)) {
      throw new UsageError(`${path} is named on its own and with a line. Name it one way.`)
    }
  }
  // A file a named folder holds runs once and whole, however else it is named.
  return { files, locations: locations.filter((known) => !inFolders.has(known.file)) }
}

/**
 * Every test file under `root`, as a config run with no files named takes them. Finding none stops the command.
 *
 * @example everyTestFile('/work') // ['tests/example.retest.ts']
 */
export function everyTestFile(root: string, suffixes: readonly string[] = ownSuffixes): string[] {
  const found = findTestFiles(root, suffixes)
  if (found.length === 0) throw new CliError(`No test files found. Test files end in ${listWords(suffixes)}.`)
  return found
}

// A file with a line after it, such as a.retest.ts:7: the path up to one of the endings, then what follows the colon.
function withLine(suffixes: readonly string[]): RegExp {
  const endings = suffixes.map((suffix) => suffix.replaceAll('.', String.raw`\.`)).join('|')
  return new RegExp(String.raw`^(.+(?:${endings})):([^/\\]*)$`)
}

function splitLine(arg: string, suffixes: readonly string[]): { path: string; place?: Place } {
  const match = withLine(suffixes).exec(arg)
  if (match === null) return { path: arg }
  const [, path = '', text = ''] = match
  const [, line, row] = lineColumnAndRow.exec(text) ?? []
  if (line === undefined) {
    throw new UsageError(`${arg} names no line. Write the line as a whole number from 1, such as ${path}:7, and a row of a test.for after it, such as ${path}:7#2.`)
  }
  return { path, place: row === undefined ? { line: Number(line) } : { line: Number(line), row: Number(row) } }
}

function expandArguments(cwd: string, args: readonly string[], suffixes: readonly string[], folderSuffixes: readonly string[]): Named[] {
  return args.flatMap((arg): Named[] => {
    const { path, place } = splitLine(arg, suffixes)
    const absolute = resolve(cwd, path)
    const stats = statIfPresent(absolute)
    if (stats?.isDirectory() !== true) {
      checkFile(path, absolute, stats, suffixes)
      return [{ arg, path, file: relativePosixPath(cwd, absolute), ...(place === undefined ? {} : { place }) }]
    }
    if (place !== undefined) throw new UsageError(`${path} is a folder, so it cannot take a line.`)
    const inside = findTestFiles(absolute, folderSuffixes)
    if (inside.length === 0) throw new UsageError(`No test files found in ${arg}. Test files end in ${listWords(folderSuffixes)}.`)
    return inside.map((found) => ({ arg, path, file: relativePosixPath(cwd, join(absolute, found)), inFolder: true }))
  })
}

function checkFile(arg: string, absolute: string, stats: Stats | undefined, suffixes: readonly string[]): void {
  if (stats === undefined) throw new CliError(missingMessage(arg, absolute, suffixes))
  if (!suffixes.some((suffix) => arg.endsWith(suffix))) {
    throw new CliError(`${arg} is not a test file. Test files end in ${listWords(suffixes)}.`)
  }
  if (!stats.isFile()) throw new CliError(`${arg} is not a file.`)
}

function missingMessage(arg: string, absolute: string, suffixes: readonly string[]): string {
  const guess = suggest(basename(absolute), testFilesIn(dirname(absolute), suffixes))
  const hint = guess === undefined ? '' : ` Did you mean ${join(dirname(arg), guess)}?`
  return `${arg} does not exist.${hint}`
}

function testFilesIn(folder: string, suffixes: readonly string[]): string[] {
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile() && suffixes.some((suffix) => entry.name.endsWith(suffix)))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}
