import type { RoutePattern } from '../../src/protocol/routes.ts'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, test } from 'node:test'
import { playwrightGlobSource, playwrightPatternProblem, playwrightRouteMatches, resolveGlobBase } from '../../src/driver/playwright/network-patterns.ts'

// Which addresses a route's pattern matches on the Playwright driver (C-041), held to Playwright's own `urlMatches` of
// the release package.json pins, case by case: a glob of Playwright's syntax, one read against a base address, a regular
// expression and a URL pattern. Playwright keeps `urlMatches` among its bundle's isomorphic helpers (`iso`), which its
// package exports as `playwright-core/lib/coreBundle`; it is read here as a value of unknown shape and checked before use.

type UrlMatches = (baseUrl: string | undefined, url: string, match: string | RegExp | URLPattern) => boolean

function playwrightUrlMatches(): UrlMatches {
  const required: unknown = createRequire(import.meta.url)('playwright-core/lib/coreBundle')
  const helpers = typeof required === 'object' && required !== null && 'iso' in required ? required.iso : undefined
  const found = typeof helpers === 'object' && helpers !== null && 'urlMatches' in helpers ? helpers.urlMatches : undefined
  if (typeof found !== 'function') throw new Error("Playwright's bundle has no urlMatches among its isomorphic helpers")
  return (baseUrl, url, match) => {
    const matched: unknown = Reflect.apply(found, undefined, [baseUrl, url, match])
    assert.equal(typeof matched, 'boolean')
    return matched === true
  }
}

const urlMatches = playwrightUrlMatches()

// [base address, request address, glob]
const globCases: readonly (readonly [string | undefined, string, string])[] = [
  [undefined, 'https://localhost:8080/foo.js', '**/*.js'],
  [undefined, 'https://localhost:8080/foo.js', '**/*.css'],
  [undefined, 'https://localhost:8080/foo.js', '*.js'],
  [undefined, 'https://localhost:8080/foo.js', 'https://**/*.js'],
  [undefined, 'http://localhost:8080/simple/path.js', 'http://localhost:8080/simple/path.js'],
  [undefined, 'https://localhost:8080/a.js', '**/{a,b}.js'],
  [undefined, 'https://localhost:8080/c.js', '**/{a,b}.js'],
  [undefined, 'https://localhost:8080/c.jpeg', '**/*.{png,jpg,jpeg}'],
  [undefined, 'https://localhost:8080/c.css', '**/*.{png,jpg,jpeg}'],
  [undefined, 'http://localhost:3000/signin-oidc/foo', 'http://localhost:3000/signin-oidc*'],
  [undefined, 'http://localhost:3000/signin-oidcnice', 'http://localhost:3000/signin-oidc*'],
  [undefined, 'http://playwright.dev/', 'http://playwright.dev'],
  [undefined, 'http://playwright.dev/?a=b', 'http://playwright.dev?a=b'],
  [undefined, 'http://playwright.dev/', 'h*://playwright.dev'],
  [undefined, 'http://api.playwright.dev/?x=y', 'http://*.playwright.dev?x=y'],
  [undefined, 'http://playwright.dev/foo/bar', '**/foo/**'],
  [undefined, 'http://localhost:8080/Simple/path.js', 'http://localhost:8080/?imple/path.js'],
  [undefined, 'http://playwright.dev/foo', 'http://playwright.dev/f??'],
  [undefined, 'http://playwright.dev/f??', 'http://playwright.dev/f??'],
  [undefined, 'http://playwright.dev/?x=y', 'http://playwright.dev\\?x=y'],
  [undefined, 'https://playwright.dev/foo', 'https://playwright.dev/**/foo'],
  [undefined, 'https://playwright.dev/a/b/foo', 'https://playwright.dev/**/foo'],
  [undefined, 'https://playwright.dev/x/api/tasks', '**/api/tasks'],
  [undefined, 'https://playwright.dev/api/tasks', '**/api/tasks'],
  [undefined, 'https://playwright.dev/api/tasks', ''],
  ['http://playwright.dev', 'http://playwright.dev/?x=y', '?x=y'],
  ['http://playwright.dev/foo/', 'http://playwright.dev/foo/bar?x=y', './bar?x=y'],
  ['http://playwright.dev/foo', 'http://playwright.dev/foo?bar', '\\\\?bar'],
  ['http://first.host/', 'http://second.host/foo', '**/foo'],
  ['http://playwright.dev/', 'http://localhost/', '*//localhost/'],
  ['http://127.0.0.1:4173/', 'http://127.0.0.1:4173/api/tasks', '/api/tasks'],
  ['http://127.0.0.1:4173/', 'http://127.0.0.1:4173/api/tasks/7', '/api/tasks/*'],
  ['http://127.0.0.1:4173/app/', 'http://127.0.0.1:4173/app/api/tasks', 'api/tasks'],
  ['http://127.0.0.1:4173/', 'http://127.0.0.1:4173/api/tasks?done=1', '/api/tasks'],
  ['http://127.0.0.1:4173/', 'http://127.0.0.1:4173/API/tasks', '/api/tasks'],
  ['http://Example.COM/', 'http://example.com/api', 'HTTP://Example.COM/api'],
  ['http://127.0.0.1:4173/', 'about:blank', 'about:blank'],
  ['http://127.0.0.1:4173/', 'data:text/html,hi', 'data:text/html,hi'],
  ['http://127.0.0.1:4173/', 'http://127.0.0.1:4173/terms', '{/terms,/privacy}'],
]

describe("a route's pattern on the Playwright driver matches as Playwright's own urlMatches does", () => {
  test('a glob, read against the base address when it starts with neither * nor a scheme', () => {
    const differences = globCases.flatMap(([baseUrl, url, glob]) => {
      const expected = urlMatches(baseUrl, url, glob)
      const actual = playwrightRouteMatches(glob, url, baseUrl)
      return expected === actual ? [] : [`${JSON.stringify(glob)} against ${url} from ${String(baseUrl)}: Playwright ${expected}, Retest ${actual}`]
    })
    assert.deepEqual(differences, [])
  })

  test('the cases above hold the rules a test author reads in the guide', () => {
    assert.equal(playwrightRouteMatches('/api/tasks', 'http://127.0.0.1:4173/api/tasks', 'http://127.0.0.1:4173/'), true)
    assert.equal(playwrightRouteMatches('/api/tasks', 'http://127.0.0.1:4173/api/tasks/7', 'http://127.0.0.1:4173/'), false)
    assert.equal(playwrightRouteMatches('**/api/{tasks,users}', 'http://127.0.0.1:4173/api/users', undefined), true)
    assert.equal(playwrightRouteMatches('**/*.js', 'http://127.0.0.1:4173/app.js?v=2', undefined), false, 'a glob covers the query too')
    assert.equal(resolveGlobBase('http://127.0.0.1:4173/app/', '/api/*'), 'http://127.0.0.1:4173/api/*')
  })

  test('a regular expression is searched for in the address with its own flags', () => {
    const cases: readonly (readonly [string, RegExp])[] = [
      ['http://127.0.0.1:4173/api/tasks/7', /\/tasks\/\d+$/],
      ['http://127.0.0.1:4173/API/tasks', /\/api\//],
      ['http://127.0.0.1:4173/API/tasks', /\/api\//i],
      ['http://127.0.0.1:4173/api/tasks', /^\/api/],
    ]
    for (const [url, expression] of cases) {
      const pattern: RoutePattern = { pattern: expression.source, flags: expression.flags }
      assert.equal(playwrightRouteMatches(pattern, url, undefined), urlMatches(undefined, url, expression), `${String(expression)} against ${url}`)
    }
  })

  test('a URL pattern matches by its parts, as the URLPattern it was made from does', () => {
    const cases: readonly (readonly [string, URLPattern])[] = [
      ['http://127.0.0.1:4173/api/tasks/7', new URLPattern({ pathname: '/api/tasks/:id' })],
      ['http://127.0.0.1:4173/api/tasks', new URLPattern({ pathname: '/api/tasks/:id' })],
      ['https://example.com/books/7?x=1', new URLPattern('https://example.com/books/:id')],
      ['https://example.com/Books/7', new URLPattern('https://example.com/books/:id')],
      ['http://example.com/books/7', new URLPattern({ hostname: 'example.com', pathname: '/books/*' })],
    ]
    for (const [url, made] of cases) {
      const parts = { protocol: made.protocol, username: made.username, password: made.password, hostname: made.hostname, port: made.port, pathname: made.pathname, search: made.search, hash: made.hash }
      assert.equal(playwrightRouteMatches({ urlPattern: parts }, url, undefined), urlMatches(undefined, url, made), `${made.pathname} against ${url}`)
    }
  })

  test('a glob Playwright cannot read is refused where Playwright throws, and nothing else is', () => {
    for (const glob of ['{a{b}}', '**/a}', '**/{a,b', '**/{a,b}', 'a,b', '\\{']) {
      let playwrightThrew = false
      try {
        urlMatches(undefined, 'http://example.com/a', glob)
      } catch {
        playwrightThrew = true
      }
      assert.equal(playwrightPatternProblem(glob) !== undefined, playwrightThrew, glob)
    }
    assert.deepEqual(playwrightGlobSource('{a{b}}'), { ok: false, problem: `"{a{b}}" holds a '{' inside another, which a glob cannot read.` })
    assert.deepEqual(playwrightGlobSource('**/a}'), { ok: false, problem: `"**/a}" holds a '}' with no '{' before it.` })
    assert.deepEqual(playwrightGlobSource('**/{a,b'), { ok: false, problem: `"**/{a,b" holds a '{' with no '}' after it.` })
    assert.match(playwrightPatternProblem({ urlPattern: { protocol: '(', username: '*', password: '*', hostname: '*', port: '*', pathname: '*', search: '*', hash: '*' } }) ?? '', /^The URL pattern's parts are not ones URLPattern takes: /)
  })
})
