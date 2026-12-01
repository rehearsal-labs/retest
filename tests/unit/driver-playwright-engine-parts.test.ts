import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answerPart, changesPart, collectPart, lookEngineName, markPart, newRequest, notePasswordsPart, pinnedAnywherePart, pinPart, visiblePart } from '../../src/driver/playwright/finders-engine.ts'
import { checkJoined, joinedParts, partEngine } from '../../src/driver/playwright/joined-selector.ts'
import { locateIn } from '../../src/driver/playwright/locators.ts'
import { JoinedFrame, JoinedPage, parseSelector } from '../support/joined-locators.ts'

// Lane D1's check (joined-selector.ts), held to the parts the driver writes into a selector itself: every part of the
// look engine, the note of password fields in a frame and the note of a secret's field among them. Joined after a
// test's own steps, with quotes, backticks and `>>` in its text, or inside a frame, each reads back under Playwright's
// own `parseSelector` as the steps before it, unchanged, and then that one part of the look engine; and the driver's
// check lets it through. The facts a read asks for cross as base64url, so an attribute name holding a quote or `>>`
// changes nothing.

const awkward = `Say "hi" >> 'there' \`now\``

const recipes: readonly LocatorRecipe[] = [
  { by: 'testId', value: 'card' },
  { by: 'text', text: awkward },
  { by: 'role', role: 'textbox', name: awkward },
  { by: 'label', text: { pattern: `^${awkward}$`, flags: 'u' } },
]

const request = newRequest()
const parts: readonly [string, string][] = [
  ['collect', collectPart(request, 0)],
  ['answer', answerPart(request, 2, { keyed: true, frameHidden: true, frameCheck: true, frameView: true })],
  ['answer with facts', answerPart(request, 1, { facts: { attribute: awkward, css: `--"x">>y`, textContent: true, classes: true, id: true, inputValue: true } })],
  ['visible', visiblePart(true)],
  ['hidden', visiblePart(false)],
  ['pin', pinPart('0f3a-2')],
  ['pinned anywhere', pinnedAnywherePart('0f3a-2')],
  ['note of a secret field', markPart],
  ['note of password fields', notePasswordsPart],
  ['changes', changesPart],
]

// The names Playwright's own parser reads, part by part.
function parsedNames(selector: string): string[] {
  const parsed = parseSelector(selector)
  const read: unknown = typeof parsed === 'object' && parsed !== null && 'parts' in parsed ? parsed.parts : undefined
  if (!Array.isArray(read)) return []
  return read.map((part: unknown) => (typeof part === 'object' && part !== null && 'name' in part ? String(part.name) : ''))
}

function selectorOf(value: unknown): string {
  const selector: unknown = typeof value === 'object' && value !== null ? Reflect.get(value, '_selector') : undefined
  if (typeof selector !== 'string') throw new Error('a joined locator carries its selector')
  return selector
}

test("every part of the look engine reads back as that one part, after a test's steps and on its own", () => {
  const page = new JoinedPage()
  for (const recipe of recipes) {
    const located = locateIn(page, recipe)
    assert.ok(located.ok, JSON.stringify(recipe))
    const before = joinedParts(located.locator) ?? []
    for (const [name, part] of parts) {
      const joined = located.locator.locator(part)
      assert.doesNotThrow(() => checkJoined(located.locator, joined, [lookEngineName]), `${name} after ${JSON.stringify(recipe)}`)
      const names = parsedNames(selectorOf(joined))
      assert.equal(names.length, before.length + 1, `${name} after ${JSON.stringify(recipe)}: ${names.join(', ')}`)
      assert.equal(names.at(-1), lookEngineName, name)
      assert.equal(partEngine(part), lookEngineName, name)
    }
  }
  for (const [name, part] of parts) {
    const alone = page.locator(part)
    assert.doesNotThrow(() => checkJoined(page, alone, [lookEngineName]), name)
    assert.deepEqual(parsedNames(selectorOf(alone)), [lookEngineName], name)
  }
})

test('the note of password fields and of a secret field read back inside a frame, after the part that enters it', () => {
  const frame = new JoinedFrame('internal:testid=[data-testid="widget"s]')
  for (const part of [notePasswordsPart, markPart]) {
    const joined = frame.locator(part)
    assert.doesNotThrow(() => checkJoined(frame, joined, [lookEngineName]))
    assert.deepEqual(parsedNames(selectorOf(joined)), ['internal:testid', 'internal:control', lookEngineName])
  }
})
