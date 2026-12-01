import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { Refusal } from '../../src/driver/playwright/errors.ts'
import { checkJoined, partEngine } from '../../src/driver/playwright/joined-selector.ts'
import { selectorPattern, selectorSafeSource } from '../../src/driver/playwright/selector-patterns.ts'
import { JoinedLocator, JoinedPage } from '../support/joined-locators.ts'

// Third review, finding 2: a pattern reaches Playwright's selector with no character its splitter reads, whatever its
// flags, and a joined selector is held to the steps Retest built.

const splitterCharacters = /(^|[^\\])(\\\\)*(['"`]|>>)/

function matchesFromStart(pattern: RegExp, sample: string): boolean {
  pattern.lastIndex = 0
  return pattern.test(sample)
}

// Text a pattern is matched against: every character the rewrite touches, in every place.
const samples = ["Ada's task", 'Say "hi"', 'Run `make`', 'a >> b', 'a>>>b', "'", '"', '`', '>>', '>', "it''s", 'x>y', '', 'Done', "Ada's task Done", 'é😀']

describe('a pattern written for a selector', () => {
  test('holds no quote, double quote, backtick or >> outside an escape, in every mode', () => {
    for (const [source, flags] of [
      ["Ada's task", 'u'],
      ['Say "hi"', 'v'],
      ['Run `make`', 'u'],
      ['a >> b', 'v'],
      ['a>>>b', ''],
      ['[\'"`]', 'v'],
      ['[>>]', 'u'],
      ["^'$", 'iu'],
      ["\\'", ''],
      ['(?<n>>)\\k<n>>', 'u'],
    ] as const) {
      const written = selectorSafeSource(source)
      assert.equal(splitterCharacters.test(written), false, `${source} -> ${written}`)
      const before = new RegExp(source, flags)
      const after = new RegExp(written, flags)
      for (const sample of samples) assert.equal(after.test(sample), before.test(sample), `/${source}/${flags} on ${JSON.stringify(sample)}`)
    }
  })

  test('matches what the pattern matched, for every flag set and the characters in every position', () => {
    const pieces = ["'", '"', '`', '>>', '>', 'a', ' ', '\\s', '[\'"]', '[`>]', '\\x27', '^', '$', '(', ')', '|', '.', '*', '?']
    const flagSets = ['', 'i', 'u', 'v', 'iu', 'iv', 's', 'm', 'su', 'imv', 'y', 'd']
    let state = 20261202
    const next = (): number => {
      state = (state * 1103515245 + 12345) % 2147483648
      return state / 2147483648
    }
    let compared = 0
    for (let round = 0; round < 4000; round += 1) {
      let source = ''
      for (let count = 1 + Math.floor(next() * 6); count > 0; count -= 1) source += pieces[Math.floor(next() * pieces.length)] ?? ''
      const flags = flagSets[Math.floor(next() * flagSets.length)] ?? ''
      let before: RegExp
      try {
        before = new RegExp(source, flags)
      } catch {
        continue
      }
      const after = selectorPattern(before)
      assert.equal(splitterCharacters.test(after.source), false, `/${source}/${flags}`)
      assert.equal(after.flags, before.flags)
      // A pattern with nothing to write comes back as the same object, so a sticky one's place is set before each match.
      for (const sample of samples) assert.equal(matchesFromStart(after, sample), matchesFromStart(before, sample), `/${source}/${flags} on ${JSON.stringify(sample)}`)
      compared += 1
    }
    assert.ok(compared > 1000, `${compared} patterns compiled`)
  })

  test('is the same pattern when it holds nothing to write', () => {
    const pattern = /^Saved \d+ tasks$/u
    assert.equal(selectorPattern(pattern), pattern)
  })
})

describe('a joined selector', () => {
  test("is read part by part as Playwright's splitter reads it", () => {
    assert.equal(partEngine('internal:role=listitem'), 'internal:role')
    assert.equal(partEngine('internal:has-text=/Ada\\x27s task/u'), 'internal:has-text')
    assert.equal(partEngine('li.done'), 'css')
    assert.equal(partEngine('[title="a=b"]'), 'css')
    assert.equal(partEngine('//li'), 'xpath')
    assert.equal(partEngine('xpath=/html/body'), 'xpath')
    assert.equal(partEngine('nth=1'), 'nth')
    assert.equal(partEngine('*css=li'), 'css')
    assert.equal(partEngine('"Saved"'), 'text')
  })

  test('passes the steps Retest joined, and refuses one Playwright would read as another number of parts, as its own fault', () => {
    const page = new JoinedPage()
    const items = page.getByRole('listitem')
    checkJoined(page, items, ['internal:role'])
    checkJoined(items, items.filter({ hasText: /Done/ }), ['internal:has-text'])
    // A pattern written as Playwright writes one with the u flag, which this round no longer sends: its quote opens a
    // run, and the next step is read inside it.
    const swallowed = new JoinedLocator(`${items._selector} >> internal:has-text=/Ada's task/u`)
    const next = new JoinedLocator(`${swallowed._selector} >> internal:has-text=/^\\s*Done\\s*$/`)
    assert.throws(
      () => checkJoined(swallowed, next, ['internal:has-text']),
      (error: unknown) => {
        assert.ok(error instanceof Refusal)
        const failure = error.failureFor({ command: 'observe', timeoutMs: 1000, inputSent: false })
        assert.equal(failure.class, 'test_error')
        assert.match(failure.message, /^Could not observe: Retest built a selector that Playwright would read as .+, so it sent nothing\. This is a fault of Retest, not of the test or the app\.$/)
        assert.deepEqual(failure.details, { inputSent: false, retestFault: true })
        return true
      },
    )
    assert.throws(() => checkJoined(page, items, ['internal:text']), Refusal)
  })
})
