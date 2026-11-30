import type { BrowserCommand, DispatchedCommand } from '../../src/browser/contract.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { ChangeCount } from '../../src/driver/playwright/finders-changes.ts'
import { answerPart, changesPart, collectPart, lookEngineName, lookEngineSource, pinPart, readAnswer } from '../../src/driver/playwright/finders-engine.ts'
import { dispatchPinned, pinnedKey } from '../../src/driver/playwright/finders-identity.ts'
import { spacedPattern } from '../../src/driver/playwright/finders.ts'

// The parts of the Playwright driver's looks that need no browser: the look engine's source and the selectors that
// reach it, how its answer is read, the page's change count, and how a pinned command holds its own locator alone.
// What the engine finds on a real page is held by the integration suites on all three engines.

const sent: DispatchedCommand = { result: { ok: true, kind: 'click' }, input: 'sent' }

describe('the look engine', () => {
  test('its source is one expression that gives Playwright an engine, and runs nothing of the page as it is made', () => {
    const made: unknown = new Function(`return ${lookEngineSource}`)()
    assert.ok(typeof made === 'object' && made !== null && 'queryAll' in made && typeof made.queryAll === 'function')
  })

  test("its selectors name it, and carry only Retest's own request names and keys", () => {
    // The name is made once per process, so no test's string and no page can guess it (phase review, finding 1).
    assert.match(lookEngineName, /^retest-look-[0-9a-f]{16}$/)
    assert.equal(collectPart('r7', 2), `${lookEngineName}=c:r7:2`)
    assert.equal(answerPart('r7', 3), `${lookEngineName}=a:r7:3:`)
    assert.equal(answerPart('r7', 1, { keyed: true, frameHidden: true, frameCheck: true }), `${lookEngineName}=a:r7:1:khf`)
    assert.equal(pinPart('k1x-4'), `${lookEngineName}=p:k1x-4`)
    assert.equal(changesPart, `${lookEngineName}=n`)
  })
})

describe("the engine's answer", () => {
  const page = { href: 'http://127.0.0.1:4173/tasks?token=1', hrefLength: 36, title: 'Tasks', titleLength: 5, document: 'abc', changes: 3 }
  const read = { count: 1, items: [{ text: 'Save', visible: true }], single: { visible: true, text: 'Save', value: null, checked: null, enabled: true } }

  test('is read with every group it was asked for', () => {
    assert.deepEqual(readAnswer(JSON.stringify({ reads: [read], page }), 1), { reads: [read], page })
  })

  test('that is not the engine answering is refused, never read in part', () => {
    assert.throws(() => readAnswer(null, 1), /no text/)
    assert.throws(() => readAnswer('not json', 1), /not JSON/)
    assert.throws(() => readAnswer(JSON.stringify({ reads: [read], page }), 2), /1 reads for 2 groups/)
    assert.throws(() => readAnswer(JSON.stringify({ reads: [{ ...read, extra: true }], page }), 1), /cannot read/)
  })
})

describe("a placeholder by Retest's rule on spaces", () => {
  test('matches whole and case-sensitive with its ends trimmed and each run of whitespace read as one space', () => {
    const pattern = spacedPattern('Search everything', true)
    for (const written of ['Search everything', '  Search   everything ', 'Search\teverything']) assert.ok(pattern.test(written), written)
    for (const written of ['search everything', 'Search everything now', 'Search']) assert.ok(!pattern.test(written), written)
  })

  test('matches any part in any case with exact: false, and reads every character of the text as itself', () => {
    assert.ok(spacedPattern('SEARCH', false).test('Search  tasks'))
    assert.ok(spacedPattern('a.b (c)', true).test('a.b (c)'))
    assert.ok(!spacedPattern('a.b', true).test('axb'))
  })
})

describe("the page's change count", () => {
  test('starts from the first document a look reads, and adds what each later read of it counted', () => {
    const count = new ChangeCount()
    assert.equal(count.note({ document: 'a', changes: 4 }), 0)
    assert.equal(count.note({ document: 'a', changes: 6 }), 2)
    assert.equal(count.note({ document: 'a', changes: 6 }), 2)
  })

  test('counts a new document as one change and then its own, and never goes down', () => {
    const count = new ChangeCount()
    count.note({ document: 'a', changes: 4 })
    assert.equal(count.note({ document: 'b', changes: 2 }), 3)
    assert.equal(count.note({ document: 'b', changes: 1 }), 3)
    assert.equal(count.total, 3)
  })
})

describe('a pinned command', () => {
  const save: LocatorRecipe = { by: 'role', role: 'button', name: 'Delete', pick: 1 }

  test('holds its own locator to the key, a copy of it included, and no other locator', async () => {
    const command: Extract<BrowserCommand, { kind: 'dragTo' }> = { kind: 'dragTo', locator: save, target: { by: 'testId', value: 'bin' } }
    const seen: (string | undefined)[] = []
    await dispatchPinned(command, 'k-2', async () => {
      seen.push(pinnedKey(save), pinnedKey({ ...save }), pinnedKey(command.target))
      return sent
    })
    assert.deepEqual(seen, ['k-2', 'k-2', undefined])
    assert.equal(pinnedKey(save), undefined, 'outside the command nothing is pinned')
  })

  test('that names no element is refused as usage and sends nothing', async () => {
    let dispatched = false
    const answered = await dispatchPinned({ kind: 'press', key: 'Enter' }, 'k-1', async () => {
      dispatched = true
      return sent
    })
    assert.equal(dispatched, false)
    assert.equal(answered.input, 'not_sent')
    assert.equal(answered.result.ok ? 'passed' : answered.result.failure.class, 'usage')
  })
})
