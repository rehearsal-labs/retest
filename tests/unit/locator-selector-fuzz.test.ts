import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { readSelector } from '../../src/protocol/locator.ts'

// Retest's selector check held to Playwright's own reading (second review, finding 1). Strings are built from pieces a
// spelling could hide a pseudo-class or an engine in (Playwright's own names with escapes, comments, quotes, brackets,
// white space and characters outside ASCII) by a generator with a fixed seed, so every run reads the same strings. Each
// string Retest takes is read again by `parseSelector` of the Playwright release package.json pins, which its package
// exports among its bundle's isomorphic helpers (`iso`, `playwright-core/lib/coreBundle`). Playwright must read it as one
// part, of the kind Retest read, and a CSS part must use no pseudo-class of Playwright's own: only the CSS ones it
// evaluates itself (`not`, `is`, `where`, `has`, `scope`). A string Playwright cannot parse is no hole: it fails at the
// page as a selector the page cannot read.

const seed = 20261201
const strings = 6000

type ParseSelector = (selector: string) => unknown

function playwrightParseSelector(): ParseSelector {
  const required: unknown = createRequire(import.meta.url)('playwright-core/lib/coreBundle')
  const helpers = typeof required === 'object' && required !== null && 'iso' in required ? required.iso : undefined
  const found = typeof helpers === 'object' && helpers !== null && 'parseSelector' in helpers ? helpers.parseSelector : undefined
  if (typeof found !== 'function') throw new Error("Playwright's bundle has no parseSelector among its isomorphic helpers")
  return (selector) => Reflect.apply(found, undefined, [selector])
}

const parseSelector = playwrightParseSelector()

const cssNames: ReadonlySet<string> = new Set(['not', 'is', 'where', 'has', 'scope'])
const ownNames = ['light', 'visible', 'text', 'text-matches', 'text-is', 'has-text', 'above', 'below', 'right-of', 'left-of', 'near', 'nth-match']
const otherNames = ['not', 'is', 'where', 'has', 'scope', 'hover', 'nth-child', 'first-child', 'checked']

const fragments = [
  'li', 'p', '.a', '#b', '*', 'ul', '[x="y"]', '[title=":has-text(x)"]', "[t='/*']", ' ', '  ', '\t', '\n', '\r\n', '\f',
  '>', '+', '~', ',', '(', ')', '[', ']', '"', "'", '`', '"Saved"', "'Saved'", ':', '::', '/*', '*/', '/**/', '/*"*/',
  "/*'*/", '/* >> */', '\\', '\\-', '\\74 ', '\\54', '\\3a ', '\\:', '\\"', '\\/', '\\>', '>>', ' >> ', '=', '_react=',
  'text=', 'xpath=', 'css=', 'css:light=', '*retest-look=', '//', '..', '(//', 'é', '😀', ' ', '​', ' ', 'x',
  '-', '--', '1', '2n+1', '\\31 ', '\\0', '\\\n', 'url(', '@x', '{', '}', ';', '%', '|', '|=', '^=',
]

// A small generator with a fixed seed (mulberry32), so the strings are the same on every run.
function random(start: number): () => number {
  let state = start >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

const next = random(seed)
function pick<T>(list: readonly T[]): T {
  const item = list[Math.floor(next() * list.length)]
  if (item === undefined) throw new Error('pick() takes a list with items')
  return item
}

// A name as a test could spell it: each character as it is, in capitals, escaped as itself or by its code.
function spelled(name: string): string {
  return [...name]
    .map((character) => {
      const roll = next()
      if (roll < 0.12) return `\\${character}`
      if (roll < 0.24) return `\\${character.codePointAt(0)?.toString(16) ?? ''}${next() < 0.5 ? ' ' : ''}`
      if (roll < 0.32) return character.toUpperCase()
      return character
    })
    .join('')
}

function pseudoClass(): string {
  const name = spelled(pick(next() < 0.7 ? ownNames : otherNames))
  const comment = next() < 0.2 ? pick(['/**/', '/*"*/', '/* x */']) : ''
  const argument = next() < 0.6 ? `(${pick(['"Saved"', "'x'", '#name', 'li', '2', 'li, 2', ''])})` : ''
  return `:${comment}${name}${argument}`
}

function generated(): string {
  const count = 1 + Math.floor(next() * 7)
  let text = ''
  for (let index = 0; index < count; index++) text += next() < 0.4 ? pseudoClass() : pick(fragments)
  return text
}

// The names of every function a parsed CSS part holds, at any depth of its arguments.
function functionNames(value: unknown, into: Set<string>): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) functionNames(item, into)
    return into
  }
  if (typeof value !== 'object' || value === null) return into
  if ('name' in value && typeof value.name === 'string' && 'args' in value && Array.isArray(value.args)) into.add(value.name)
  for (const item of Object.values(value)) functionNames(item, into)
  return into
}

type Reading = { readonly kind: string; readonly names: readonly string[] } | { readonly parts: number } | 'unparsed'

function playwrightReading(selector: string): Reading {
  let parsed: unknown
  try {
    parsed = parseSelector(selector)
  } catch {
    return 'unparsed'
  }
  const parts = typeof parsed === 'object' && parsed !== null && 'parts' in parsed && Array.isArray(parsed.parts) ? parsed.parts : []
  if (parts.length !== 1) return { parts: parts.length }
  const [part] = parts
  const kind = typeof part === 'object' && part !== null && 'name' in part && typeof part.name === 'string' ? part.name : ''
  const body = typeof part === 'object' && part !== null && 'body' in part ? part.body : undefined
  return { kind, names: kind === 'css' ? [...functionNames(body, new Set())] : [] }
}

test(`every selector Retest takes is one plain CSS part or one XPath part to Playwright 1.65.1 (${strings} strings, seed ${seed})`, (t) => {
  const holes: string[] = []
  let taken = 0
  let refused = 0
  let unparsed = 0
  for (let index = 0; index < strings; index++) {
    const selector = generated()
    const read = readSelector(selector)
    if ('problem' in read) {
      refused++
      continue
    }
    taken++
    const reading = playwrightReading(selector)
    if (reading === 'unparsed') {
      unparsed++
      continue
    }
    if ('parts' in reading) {
      holes.push(`${JSON.stringify(selector)}: Retest read one ${read.by} part, Playwright ${reading.parts}`)
      continue
    }
    if (reading.kind !== read.by) holes.push(`${JSON.stringify(selector)}: Retest read ${read.by}, Playwright ${reading.kind}`)
    const own = reading.names.filter((name) => !cssNames.has(name))
    if (own.length > 0) holes.push(`${JSON.stringify(selector)}: Playwright reads :${own.join(', :')}`)
  }
  t.diagnostic(`${strings} strings: Retest took ${taken} (${unparsed} of them Playwright cannot parse) and refused ${refused}`)
  assert.deepEqual(holes, [])
  assert.ok(taken > strings / 10, `the generator gave Retest too few strings to take: ${taken}`)
  assert.ok(refused > strings / 10, `the generator gave Retest too few strings to refuse: ${refused}`)
})

test("the review's five spellings are among what Playwright reads as its own, and Retest refuses each", () => {
  for (const selector of ['li:has\\-text("Saved")', 'li:\\74 ext("Saved")', 'li:has-tex\\74 ("Saved")', 'li:/**/has-text("Saved")', '/*"*/li:has-text("Saved")/*"*/']) {
    const reading = playwrightReading(selector)
    assert.ok(reading !== 'unparsed' && 'names' in reading && reading.names.some((name) => name === 'has-text' || name === 'text'), selector)
    assert.ok('problem' in readSelector(selector), selector)
  }
})
