import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { pageReadingSelector, pageReadingSource, readingAnswer } from '../../src/driver/playwright/runtime-page-text.ts'
import { titleReadLimit } from '../../src/protocol/page-facts.ts'

// Lane B10, finding 8 of the second review: a host check's reading asks every question in one query, which the finder
// answers in one call in Playwright's own world, so all its answers come from one moment of the page. The finder runs
// here against a made-up document; what it reads on a real page is held by the integration suites on all three engines.

type Made = { name: string; textContent: string; children: Made[]; append(child: Made): void }
type Finder = { queryAll(root: object, body: string): unknown[] }

function isFinder(value: unknown): value is Finder {
  return typeof value === 'object' && value !== null && 'queryAll' in value && typeof value.queryAll === 'function'
}

const made: unknown = new Function(`return ${pageReadingSource}`)()
assert.ok(isFinder(made), "the finder's source is one expression that gives Playwright an engine")
const finder = made

// A document as the finder reads it: its body's visible text, or no body, and its title. It counts each element made.
function documentOf(text: string | null, title: string): { readonly root: object; readonly made: Made[] } {
  const elements: Made[] = []
  const createElement = (name: string): Made => {
    const element: Made = { name, textContent: '', children: [], append: (child) => void element.children.push(child) }
    elements.push(element)
    return element
  }
  return { root: { nodeType: 9, title, body: text === null ? null : { innerText: text }, createElement }, made: elements }
}

function ask(root: object, queries: readonly { text: string; ignoreCase: boolean }[]): unknown {
  const selector = pageReadingSelector(queries)
  const answered = finder.queryAll(root, selector.slice(selector.indexOf('=') + 1))
  assert.equal(answered.length, 1, 'one element answers the whole reading')
  const [holder] = answered
  assert.ok(typeof holder === 'object' && holder !== null && 'children' in holder && Array.isArray(holder.children))
  const [text] = holder.children
  assert.ok(typeof text === 'object' && text !== null && 'textContent' in text && typeof text.textContent === 'string')
  return JSON.parse(text.textContent)
}

describe("a host check's reading", () => {
  test('answers every question in one call, from one text of the page, whole and case-sensitive unless asked', () => {
    const { root, made: elements } = documentOf('Your   order\nis placed. Card declined later', 'Checkout')
    const queries = [
      { text: 'Your order is placed.', ignoreCase: false },
      { text: 'card DECLINED', ignoreCase: true },
      { text: 'card declined', ignoreCase: false },
      { text: 'Refunded', ignoreCase: false },
    ]
    assert.deepEqual(ask(root, queries), { body: true, found: [true, true, false, false], title: 'Checkout' })
    assert.deepEqual(elements.map((element) => element.name), ['div', 'b'], 'the answer is held by plain elements, never a name a page could define')
  })

  test('of a document with no body says so, and finds nothing', () => {
    const { root } = documentOf(null, '')
    assert.deepEqual(ask(root, [{ text: 'Saved', ignoreCase: false }]), { body: false, found: [false], title: '' })
  })

  test("cuts a long title at Retest's limit, never inside a character", () => {
    const long = `${'a'.repeat(titleReadLimit - 1)}😀 and more`
    const { root } = documentOf('Saved', long)
    const answer = ask(root, [])
    assert.ok(typeof answer === 'object' && answer !== null && 'title' in answer)
    assert.equal(answer.title, 'a'.repeat(titleReadLimit - 1))
  })

  test('selector holds no quote, bracket or chain mark, whatever the query, after a name made for this process', () => {
    const selector = pageReadingSelector([{ text: `"Saved" >> [x] (it's) ~*!`, ignoreCase: false }])
    const [name, body] = [selector.slice(0, selector.indexOf('=')), selector.slice(selector.indexOf('=') + 1)]
    assert.match(name, /^retest_page_reading_[0-9a-f]{16}$/)
    assert.match(body, /^[A-Za-z0-9%._-]+$/)
    assert.equal(pageReadingSelector([]).slice(0, name.length + 1), `${name}=`, 'one name for every reading of the process')
  })

  test("answer is read only as the finder writes it, never in part", () => {
    assert.deepEqual(readingAnswer(JSON.stringify({ body: true, found: [true, false], title: 'Tasks' }), 2), { body: true, found: [true, false], title: 'Tasks' })
    assert.throws(() => readingAnswer(null, 1), /no text/)
    assert.throws(() => readingAnswer(JSON.stringify({ body: true, found: [true], title: 'Tasks' }), 2), /1 questions of 2/)
    assert.throws(() => readingAnswer(JSON.stringify({ body: true, found: [true], title: 'Tasks', text: 'leaked' }), 1), /cannot read/)
  })
})
