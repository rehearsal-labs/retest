import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, test } from 'node:test'
import { testIdSelector } from '../../src/driver/playwright/test-id-selector.ts'

// The selector Retest builds for a test id read from the attribute the config names (C-004), held to the Playwright
// release package.json pins: its own `escapeForAttributeSelector` writes each value, and its own `parseSelector` reads
// each selector back as one part of its test id engine, naming the attribute and the value Retest was given. Both are
// among the isomorphic helpers its package exports as `playwright-core/lib/coreBundle`, read here as values of unknown
// shape and checked before use.

type Helper = (...args: unknown[]) => unknown

function playwrightHelper(name: string): Helper {
  const required: unknown = createRequire(import.meta.url)('playwright-core/lib/coreBundle')
  const helpers = typeof required === 'object' && required !== null && 'iso' in required ? required.iso : undefined
  const found: unknown = typeof helpers === 'object' && helpers !== null && name in helpers ? Reflect.get(helpers, name) : undefined
  if (typeof found !== 'function') throw new Error(`Playwright's bundle has no ${name} among its isomorphic helpers`)
  return (...args) => Reflect.apply(found, undefined, args)
}

const escapeForAttributeSelector = playwrightHelper('escapeForAttributeSelector')
const parseSelector = playwrightHelper('parseSelector')

const values: readonly (string | RegExp)[] = [
  'save',
  'Save task',
  'say "hi"',
  "it's",
  'back\\slash',
  'a >> b',
  'x]y',
  '/* not a comment */',
  'émoji 😀',
  '',
  /^task-\d+$/,
  /save/i,
  /a>>b/,
  /say "hi"/,
  /it's/u,
  /[\]"]/,
]

// The one part Playwright reads a selector as: its engine and the body after the `=`.
function onlyPart(selector: string): { readonly name: unknown; readonly body: unknown } {
  const parsed = parseSelector(selector)
  const parts = typeof parsed === 'object' && parsed !== null && 'parts' in parsed && Array.isArray(parsed.parts) ? parsed.parts : []
  assert.equal(parts.length, 1, selector)
  const [part] = parts
  return { name: typeof part === 'object' && part !== null && 'name' in part ? part.name : undefined, body: typeof part === 'object' && part !== null && 'body' in part ? part.body : undefined }
}

describe('a test id selector for another attribute', () => {
  for (const attribute of ['data-test', 'data-cy', 'data-qa']) {
    test(`writes each value as Playwright's own getByTestId would for ${attribute}`, () => {
      for (const value of values) assert.equal(testIdSelector(attribute, value), `internal:testid=[${attribute}=${String(escapeForAttributeSelector(value, true))}]`, String(value))
    })
  }

  test("is read by Playwright's parser as one part of its test id engine, whatever the value holds", () => {
    for (const value of values) {
      const selector = testIdSelector('data-test', value)
      const part = onlyPart(selector)
      assert.equal(part.name, 'internal:testid', selector)
      assert.equal(typeof part.body, 'string', selector)
      assert.ok(String(part.body).startsWith('[data-test='), selector)
    }
  })

  test('matches the whole value, case and all, for text, and a pattern with its own flags', () => {
    assert.equal(testIdSelector('data-test', 'Save'), 'internal:testid=[data-test="Save"s]')
    assert.equal(testIdSelector('data-cy', /^task-/i), 'internal:testid=[data-cy=/^task-/i]')
  })
})
