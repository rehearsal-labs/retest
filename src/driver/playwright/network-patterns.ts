// Ported from Playwright 1.65.1, `packages/isomorphic/urlMatch.ts` (https://github.com/microsoft/playwright): its
// `urlMatches`, `resolveGlobBase` and `globToRegexPattern`.
// Copyright (c) Microsoft Corporation.
// Licensed under the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0). See NOTICE.

import type { RoutePattern, UrlPatternParts } from '../../protocol/routes.ts'

// Which addresses a route's pattern matches on the Playwright driver: Playwright's own rules (C-041), as release 1.65.1
// writes them in `packages/isomorphic/urlMatch.ts` (`urlMatches`, `resolveGlobBase`, `globToRegexPattern`), so a test
// written for Playwright matches the same requests here. Retest keeps its own table of routes, the latest first and a
// page's before its context's, and asks these rules for each request, rather than handing each pattern to Playwright,
// so its records can name the route that answered. `tests/unit/driver-playwright-patterns.test.ts` holds these rules to
// Playwright's own `urlMatches`, case by case, so a release of Playwright that changes them fails it.
//
// - A glob: `*` matches any run without a `/`, `**` any run, `**/` after a `/` nothing or whole path segments, `{a,b}`
//   either word, `\` the next character itself, and every other character itself, `?` included. A glob that starts with
//   neither `*` nor a scheme is read against the page's base address; an empty one matches every address.
// - A regular expression is searched for in the address, with its own flags.
// - A URL pattern is tested against the address by its parts, case and all.

const escapedCharacters: ReadonlySet<string> = new Set(['$', '^', '+', '.', '*', '(', ')', '|', '\\', '?', '{', '}', '[', ']'])

/**
 * The regular expression source of a glob by Playwright's rules, or the problem Playwright raises for it: a `{` inside
 * another, or one without its `}`, or a `}` without its `{`.
 *
 * @example playwrightGlobSource('/api/{tasks,users}') // { ok: true, source: '^/api/(tasks|users)$' }
 */
export function playwrightGlobSource(glob: string): { readonly ok: true; readonly source: string } | { readonly ok: false; readonly problem: string } {
  const tokens = ['^']
  let inGroup = false
  for (let index = 0; index < glob.length; index += 1) {
    const character = glob[index] ?? ''
    if (character === '\\' && index + 1 < glob.length) {
      index += 1
      const escaped = glob[index] ?? ''
      tokens.push(escapedCharacters.has(escaped) ? `\\${escaped}` : escaped)
      continue
    }
    if (character === '*') {
      const before = glob[index - 1]
      let stars = 1
      while (glob[index + 1] === '*') {
        stars += 1
        index += 1
      }
      if (stars === 1) {
        tokens.push('([^/]*)')
        continue
      }
      if (glob[index + 1] !== '/') {
        tokens.push('(.*)')
        continue
      }
      tokens.push(before === '/' ? '((.+/)|)' : '(.*/)')
      index += 1
      continue
    }
    switch (character) {
      case '{':
        if (inGroup) return { ok: false, problem: `${JSON.stringify(glob)} holds a '{' inside another, which a glob cannot read.` }
        inGroup = true
        tokens.push('(')
        break
      case '}':
        if (!inGroup) return { ok: false, problem: `${JSON.stringify(glob)} holds a '}' with no '{' before it.` }
        inGroup = false
        tokens.push(')')
        break
      case ',':
        tokens.push(inGroup ? '|' : '\\,')
        break
      default:
        tokens.push(escapedCharacters.has(character) ? `\\${character}` : character)
    }
  }
  if (inGroup) return { ok: false, problem: `${JSON.stringify(glob)} holds a '{' with no '}' after it.` }
  tokens.push('$')
  return { ok: true, source: tokens.join('') }
}

/**
 * A glob read against the base address, as Playwright reads one that starts with neither `*` nor a scheme it can take:
 * each part with a wildcard stands aside while the address is resolved, then goes back, and the origin is written in
 * lower case. A glob that starts with `*`, or with `about:`, `data:`, `chrome:`, `edge:` or `file:`, stays as it is.
 *
 * @example resolveGlobBase('http://127.0.0.1:4173/app/', '/api/*') // 'http://127.0.0.1:4173/api/*'
 */
export function resolveGlobBase(baseUrl: string | undefined, glob: string): string {
  if (glob.startsWith('*')) return glob
  const tokens = new Map<string, string>()
  const stand = (original: string, replacement: string): string => {
    if (original.length === 0) return ''
    tokens.set(replacement, original)
    return replacement
  }
  const match = glob.replaceAll(/\\\\\?/g, '?')
  if (/^(?:about|data|chrome|edge|file):/.test(match)) return match
  const relative = match
    .split('/')
    .map((token, index) => {
      if (token === '.' || token === '..' || token === '') return token
      if (index === 0 && token.endsWith(':')) return token.includes('*') || token.includes('{') ? stand(token, 'http:') : token
      if (!/[*?{}\\]/.test(token)) return token
      const question = token.indexOf('?')
      if (question === -1) return stand(token, `$_${index}_$`)
      return stand(token.substring(0, question), `$_${index}_$`) + stand(token.substring(question), `?$_${index}_$`)
    })
    .join('/')
  const resolved = resolveAgainst(baseUrl, relative)
  let written = resolved.address
  for (const [token, original] of tokens) {
    const lower = resolved.origin?.includes(token) === true
    written = written.replace(token, () => (lower ? original.toLowerCase() : original))
  }
  return written
}

// An address resolved against the base as the URL parser resolves it, with the origin it has, or as it was given when
// the parser cannot read it.
function resolveAgainst(baseUrl: string | undefined, given: string): { readonly address: string; readonly origin?: string } {
  try {
    const url = new URL(given, baseUrl)
    return { address: url.toString(), origin: url.origin }
  } catch {
    return { address: given }
  }
}

/**
 * Whether a route's pattern matches an address by Playwright's rules, a glob read against `baseUrl`. A glob Playwright
 * cannot read matches nothing; the route that holds one is refused when it is added.
 *
 * @example playwrightRouteMatches('/api/tasks', 'http://127.0.0.1:4173/api/tasks', 'http://127.0.0.1:4173/') // true
 */
export function playwrightRouteMatches(pattern: RoutePattern, url: string, baseUrl: string | undefined): boolean {
  if (typeof pattern === 'string') {
    if (pattern === '') return true
    const read = playwrightGlobSource(resolveGlobBase(baseUrl, pattern))
    return read.ok && new RegExp(read.source).test(url)
  }
  if ('urlPattern' in pattern) {
    const address = URL.parse(url)
    return address !== null && urlPatternOf(pattern.urlPattern).test(address.href)
  }
  return new RegExp(pattern.pattern, pattern.flags).test(url)
}

/**
 * What a route's pattern holds that Playwright cannot read, as a sentence, or undefined: a glob with its braces out of
 * order, or a URL pattern whose parts the browser's `URLPattern` refuses.
 *
 * @example playwrightPatternProblem('/api/{tasks') // "\"/api/{tasks\" holds a '{' with no '}' after it."
 */
export function playwrightPatternProblem(pattern: RoutePattern): string | undefined {
  if (typeof pattern === 'string') {
    const read = playwrightGlobSource(pattern)
    return read.ok ? undefined : read.problem
  }
  if (!('urlPattern' in pattern)) return undefined
  try {
    urlPatternOf(pattern.urlPattern)
    return undefined
  } catch (error) {
    return `The URL pattern's parts are not ones URLPattern takes: ${error instanceof Error ? error.message : String(error)}`
  }
}

function urlPatternOf(parts: UrlPatternParts): URLPattern {
  return new URLPattern(parts)
}
