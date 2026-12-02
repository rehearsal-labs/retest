import type { BrowserCommand, DispatchedCommand, PageNavigation } from '../../src/driver/contract.ts'
import type { Locator } from '../../src/driver/playwright/library.ts'
import type { PageSession } from '../../src/driver/playwright/session.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { Call } from '../../src/driver/playwright/call.ts'
import { ChangeCount } from '../../src/driver/playwright/finders-changes.ts'
import { answerPart, changesPart, collectPart, lookEngineName, lookEngineSource, pinPart, readAnswer, visiblePart } from '../../src/driver/playwright/finders-engine.ts'
import { answerOf } from '../../src/driver/answers.ts'
import { failureFromPlaywright } from '../../src/driver/playwright/errors.ts'
import { dispatchPinned, movedRefusal, pinnedKey } from '../../src/driver/playwright/finders-identity.ts'
import { readLook, spacedPattern } from '../../src/driver/playwright/finders.ts'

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
    assert.equal(visiblePart(true), `${lookEngineName}=v:1`)
    assert.equal(visiblePart(false), `${lookEngineName}=v:0`)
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

describe('a pinned element the page moved or replaced', () => {
  const attempt = { command: "check getByTestId('agree')", timeoutMs: 5000 }

  test('before any input is a refusal the runner may look again after, as nothing went', () => {
    const failure = failureFromPlaywright(movedRefusal(), { ...attempt, inputSent: false })
    assert.deepEqual([failure.class, failure.details], ['not_actionable', { refused: 'moved', inputSent: false }])
  })

  test('after its input went is an unknown outcome, never the app failing, as every answer after input that cannot tell is', () => {
    const failure = failureFromPlaywright(movedRefusal(), { ...attempt, inputSent: true })
    assert.deepEqual(failure, {
      class: 'outcome_unknown',
      message: "Retest began to check getByTestId('agree'), then its locator found another element than the one Retest acted on, which the page moved or replaced, so Retest cannot tell whether that took effect.",
      details: { refused: 'moved', inputSent: true },
    })
    assert.deepEqual(answerOf({ kind: 'check', locator: { by: 'testId', value: 'agree' } }, { ok: false, failure }, { stopped: false }), { answer: 'may_have_arrived', input: 'unknown' })
  })
})

describe('a look the main frame commits during', () => {
  const answer = (href: string): string => JSON.stringify({
    reads: [{ count: 1, items: [{ text: 'Saved', visible: true }], single: { visible: true, text: 'Saved', value: null, checked: null, enabled: true } }],
    page: { href, hrefLength: href.length, title: 'Tasks', titleLength: 5, document: href, changes: 0 },
  })

  // A page whose one look commits the next document while it reads, then answers as the document being left once
  // `hold` returns; every later look reads the new document at once.
  type FakeLocator = { locator(): FakeLocator; or(): FakeLocator; textContent(): Promise<string>; frames(): FakeLocator[] }

  function committingPage(hold: () => void): { session: PageSession; locator: Locator } {
    const listeners = new Set<(navigation: PageNavigation) => void>()
    let looks = 0
    const fake: FakeLocator = {
      locator: () => fake,
      or: () => fake,
      // A page of one frame, whose look notes its own password fields (R1).
      frames: () => [fake],
      textContent: async (): Promise<string> => {
        looks += 1
        if (looks > 1) return answer('http://127.0.0.1:4173/new')
        for (const listener of listeners) listener({ url: 'http://127.0.0.1:4173/new', title: Promise.resolve('Tasks'), cause: 'page', document: 'new' })
        hold()
        return answer('http://127.0.0.1:4173/old')
      },
    }
    const navigation = {
      opening: () => undefined,
      onNavigation: (listener: (navigation: PageNavigation) => void) => {
        listeners.add(listener)
        return () => void listeners.delete(listener)
      },
    }
    // Only what a look of a page outside frames reaches is made; Playwright's own types hold much more.
    const session = { engine: 'chromium', page: fake, navigation, lost: () => undefined } as unknown as PageSession
    return { session, locator: fake as unknown as Locator }
  }

  test('is never returned once the time is up: it fails as a look a navigation held, and reads nothing', async () => {
    const call = new Call({ timeoutMs: 30 })
    // The look answers on its deadline: held without letting a timer run, so the answer comes before the time's own end.
    const { session, locator } = committingPage(() => {
      while (!call.deadline.reached) continue
    })
    const read = await readLook(session, { locator, steps: [] }, { by: 'testId', value: 'status' }, call)
    assert.equal(read.ok, false, 'the look read during the commit is not returned')
    assert.deepEqual(read.ok ? undefined : [read.failure.class, read.failure.details], ['timeout', { check: 'navigation', url: 'http://127.0.0.1:4173/new', waitedMs: 30 }])
    assert.match(read.ok ? '' : read.failure.message, /the page was still opening http:\/\/127\.0\.0\.1:4173\/new, so Retest read nothing/)
  })

  test('is read again while time is left, in the document that committed', async () => {
    const call = new Call({ timeoutMs: 5000 })
    const { session, locator } = committingPage(() => undefined)
    const read = await readLook(session, { locator, steps: [] }, { by: 'testId', value: 'status' }, call)
    assert.ok(read.ok, JSON.stringify(read))
    assert.equal(read.look.page.url, 'http://127.0.0.1:4173/new')
  })
})
