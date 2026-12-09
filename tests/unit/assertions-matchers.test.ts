import type { AppPage } from '../../src/api/app-page.ts'
import type { Observation, ObservedItem, PageObservation } from '../../src/protocol/commands.ts'
import type { LocatorCheckRecord } from '../../src/protocol/locator-checks.ts'
import type { SentMatch } from '../../src/protocol/sent-requests.ts'
import type { Responder } from '../support/api/in-process-run.ts'
import type { PlaywrightOutcome, RetestOutcome } from '../support/equality-pairs.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { formatValue } from '../../src/api/format-value.ts'
import { looseDifference, NotCompared, refusedKinds, strictDifference } from '../../src/assertions/equality.ts'
import { pollDelay } from '../../src/assertions/look-until.ts'
import { pageCheckOf, sentDecided, sentMatchProblem } from '../../src/assertions/sent-check.ts'
import { containCheck, equalCheck, matchCheck, notComparedBy, sameCheck, strictEqualCheck } from '../../src/assertions/value-checks.ts'
import { expect } from '../../src/index.ts'
import { observedItemLimit } from '../../src/protocol/commands.ts'
import { truncateText } from '../../src/protocol/failures.ts'
import { sentBodyLimit } from '../../src/protocol/sent-requests.ts'
import { checkRecordSchema, countCheck, hiddenCheck, locatorCheck, pageCheck, textsCheck } from '../../src/protocol/locator-checks.ts'
import { textPatternOf } from '../../src/protocol/locator.ts'
import { parse } from '../../src/protocol/schema.ts'
import { checkText, normalizeText, quoteText, shorten, textComparison } from '../../src/protocol/text.ts'
import { callLoosely } from '../support/api/call-loosely.ts'
import { inProcessRun, pageWithText } from '../support/api/in-process-run.ts'
import { equalityPairs } from '../support/equality-pairs.ts'
import { observationOf } from '../support/observation.ts'

const file = 'tests/unit/assertions-matchers.test.ts'

describe('locator and value matchers', () => {
  const locator = "getByRole('listitem')"
  const shown = (...texts: string[]): ObservedItem[] => texts.map((text) => ({ text, visible: true }))
  const hidden = (...texts: string[]): ObservedItem[] => texts.map((text) => ({ text, visible: false }))
  const many = (count: number, visible: boolean): ObservedItem[] => Array.from({ length: count }, (_, index) => ({ text: `${index}`, visible }))

  function matching(items: readonly ObservedItem[], value: string | null = null): Responder {
    return (command) => {
      if (command.kind === 'observe') return { ok: true, kind: 'observe', observation: observationOf(items, value) }
      return { ok: true, kind: 'click' }
    }
  }

  describe('locator checks', () => {
    test('toBeHidden passes when nothing matches or the one match is hidden, and several matches are ambiguous', () => {
      const check = hiddenCheck()
      assert.equal(check.single, true)
      assert.equal(check.passes(observationOf([])), true)
      assert.equal(check.passes(observationOf(hidden('a'))), true)
      assert.equal(check.passes(observationOf(hidden('a', 'b', 'c'))), false, 'several hidden matches are not a pass')
      assert.equal(check.passes(observationOf(shown('a'))), false)
      assert.equal(check.passes(observationOf(many(observedItemLimit + 1, false))), false)
      assert.equal(check.actual(observationOf([])), 'no element')
      assert.equal(check.actual(observationOf(hidden('a'))), 'hidden')
      assert.equal(check.actual(observationOf([...hidden('a'), ...shown('b', 'c')])), '2 of 3 visible')
      assert.equal(check.mismatch(observationOf(shown('a')), locator), `${locator} is visible.`)
    })

    test('toHaveText with a list compares every match in order, hidden ones included', () => {
      const check = textsCheck(['One', 'Two'])
      assert.equal(check.passes(observationOf([...shown(' One '), ...hidden('Two\n')])), true)
      assert.equal(check.passes(observationOf(shown('Two', 'One'))), false)
      assert.equal(check.passes(observationOf(shown('One'))), false)
      assert.equal(check.expected, '["One","Two"]')
      assert.equal(check.actual(observationOf(shown('One'))), '["One"]')
      assert.equal(check.mismatch(observationOf(shown('One')), locator), `${locator} matched 1 element, expected 2.`)
      assert.equal(check.mismatch(observationOf([]), locator), `${locator} matched no element, expected 2.`)
      assert.match(check.mismatch(observationOf(shown('One', 'Three')), locator), /^Match 2 of getByRole\('listitem'\) has text "Three", expected "Two"\. Compared whole text/)
      assert.equal(textsCheck([]).passes(observationOf([])), true)
      assert.match(check.comparison ?? '', /^every match in order, each by whole text/)
    })

    test('toHaveText with a list longer than Retest reads cannot pass', () => {
      const texts = many(observedItemLimit + 1, true).map((item) => item.text)
      const check = textsCheck(texts)
      const observation = observationOf(many(observedItemLimit + 1, true))
      assert.equal(check.passes(observation), false)
      assert.equal(check.mismatch(observation, locator), `${locator} matched 101 elements. Retest reads the first 100, so it cannot compare every text.`)
    })

    test('toHaveCount counts every match, visible or not', () => {
      const check = countCheck(2)
      assert.equal(check.passes(observationOf([...shown('a'), ...hidden('b')])), true)
      assert.equal(check.passes(observationOf(shown('a'))), false)
      assert.equal(countCheck(0).passes(observationOf([])), true)
      assert.equal(countCheck(150).passes(observationOf(many(150, true))), true, 'the count is exact past the items Retest reads')
      assert.equal(check.mismatch(observationOf(shown('a', 'b', 'c')), locator), `${locator} matched 3 elements, expected 2.`)
    })

    test('toHaveValue compares the whole value exactly, and says when the match is not a field', () => {
      const check = locatorCheck({ matcher: 'toHaveValue', value: 'Release checklist' })
      assert.equal(check.passes(observationOf(shown('x'), 'Release checklist')), true)
      assert.equal(check.passes(observationOf(shown('x'), ' Release checklist')), false, 'a value keeps its spaces')
      assert.equal(check.mismatch(observationOf(shown('x'), 'Draft'), "getByLabel('Title')"), `getByLabel('Title') has value "Draft", expected "Release checklist".`)
      assert.equal(check.mismatch(observationOf(shown('x'), null), "getByText('Saved')"), `getByText('Saved') is not a field with a value.`)
    })
  })

  describe('locator matchers in a test', () => {
    test('each passes, reports its matcher and app, and counts once', async () => {
      const { runPage, events, commands } = inProcessRun(file, matching(hidden('One', 'Two'), null), { apps: ['web'] })
      const verdict = await runPage(async ({ page }) => {
        await expect(page.getByRole('listitem')).not.toHaveCount(3)
        await expect(page.getByRole('listitem')).toHaveText(['One', 'Two'])
        await expect(page.getByRole('listitem')).toHaveCount(2)
      })
      assert.equal(verdict.status, 'passed')
      assert.equal(verdict.assertionCount, 3)
      assert.deepEqual(commands.map((command) => command.kind), ['observe', 'observe', 'observe'])
      const passed = events().flatMap((event) => (event.type === 'assertion.passed' ? [[event.matcher, event.session, event.expected?.text]] : []))
      assert.deepEqual(passed, [
        ['not.toHaveCount', 'web', '3'],
        ['toHaveText', 'web', '["One","Two"]'],
        ['toHaveCount', 'web', '2'],
      ])
    })

    test('a list matcher that does not pass is check_failed, even with no match', async () => {
      const { runPage } = inProcessRun(file, matching([]), { timeouts: { assertion: 80 } })
      const verdict = await runPage(({ page }) => expect(page.getByRole('listitem')).toHaveCount(2))
      assert.equal(verdict.failure?.class, 'check_failed')
      assert.match(verdict.failure?.message ?? '', /^getByRole\('listitem'\) matched no element, expected 2\. Looked \d+ times? in 80 ms\.$/)
      assert.deepEqual(verdict.failure?.details?.['received'], truncateText('0'))
    })

    test('toHaveValue needs exactly one match, like toHaveText with one text', async () => {
      const none = await inProcessRun(file, matching([]), { timeouts: { assertion: 60 } }).runPage(({ page }) => expect(page.getByLabel('Title')).toHaveValue('x'))
      assert.equal(none.failure?.class, 'not_found')
      const two = await inProcessRun(file, matching(shown('a', 'b')), { timeouts: { assertion: 60 } }).runPage(({ page }) =>
        expect(page.getByLabel('Title')).toHaveValue('x'),
      )
      assert.equal(two.failure?.class, 'ambiguous')
      assert.equal(two.failure?.message, 'getByLabel(\'Title\') matched 2 elements, and toHaveValue needs exactly one. Their texts are "a" and "b".')
      const draft = await inProcessRun(file, matching(shown('a'), 'Draft'), { timeouts: { assertion: 60 } }).runPage(({ page }) =>
        expect(page.getByLabel('Title')).toHaveValue('Release checklist'),
      )
      assert.equal(draft.failure?.class, 'check_failed')
    })

    test('a check that needs one element fails ambiguous on the first look that finds several, and looks no more', async () => {
      const checks: [string, (page: AppPage) => Promise<void>][] = [
        ['toBeVisible', (page) => expect(page.getByRole('listitem')).toBeVisible()],
        ['not.toBeVisible', (page) => expect(page.getByRole('listitem')).not.toBeVisible()],
        ['toBeHidden', (page) => expect(page.getByRole('listitem')).toBeHidden()],
        ['toHaveText', (page) => expect(page.getByRole('listitem')).toHaveText('a')],
        ['not.toBeEnabled', (page) => expect(page.getByRole('listitem')).not.toBeEnabled()],
      ]
      for (const [name, body] of checks) {
        const { runPage, commands } = inProcessRun(file, matching(hidden('a', 'b')), { timeouts: { assertion: 5000 } })
        const verdict = await runPage(({ page }) => body(page))
        assert.equal(verdict.failure?.class, 'ambiguous', name)
        assert.equal(verdict.failure?.message, `${locator} matched 2 elements, and ${name} needs exactly one. Their texts are "a" and "b".`, name)
        assert.equal(commands.filter((command) => command.kind === 'observe').length, 1, `${name} looked once`)
      }
    })

    const misuses: [string, string, unknown, string][] = [
      ['toHaveText with a number', 'toHaveText', 3, 'toHaveText() takes the expected text as a string or a RegExp, or a list of them, received 3.'],
      ['toContainText with a number', 'toContainText', 3, 'toContainText() takes the text to look for as a string or a RegExp, or a list of them, received 3.'],
      ['toHaveCount with text', 'toHaveCount', '2', "toHaveCount() takes a whole number of elements, received '2'."],
      ['toHaveCount below zero', 'toHaveCount', -1, 'toHaveCount() takes a whole number of elements, received -1.'],
      ['toHaveValue with a number', 'toHaveValue', 3, 'toHaveValue() takes the expected value as a string or a RegExp, received 3.'],
      ['toEqual on a locator', 'toEqual', [], 'toEqual is for values. Use toHaveText on a locator.'],
      ['toContain on a locator', 'toContain', 'x', 'toContain is for values. Use toHaveText on a locator.'],
      ['toMatch on a locator', 'toMatch', /x/, 'toMatch is for values. Use toHaveText on a locator.'],
    ]
    for (const [what, matcher, argument, message] of misuses) {
      test(`${what} from JavaScript is a usage failure that looks at nothing`, async () => {
        const { runPage, commands } = inProcessRun(file, matching(shown('x')))
        const verdict = await runPage(({ page }) => callLoosely(expect(page.getByTestId('saved-task')), matcher, [argument]))
        assert.equal(verdict.failure?.class, 'usage')
        assert.equal(verdict.failure?.message, message)
        assert.deepEqual(commands, [])
      })
    }
  })

  describe('value checks', () => {
    test('toBe compares with Object.is', () => {
      assert.equal(sameCheck(Number.NaN).mismatch(Number.NaN), undefined)
      assert.equal(sameCheck(-0).mismatch(0), 'Expected -0, received 0. toBe compares with Object.is.')
      assert.equal(sameCheck({ a: 1 }).mismatch({ a: 1 }), 'Expected { a: 1 }, received { a: 1 }. toBe compares with Object.is.')
    })

    test('toEqual compares deeply and says where the values first differ', () => {
      assert.equal(equalCheck({ items: [{ title: 'a' }] }).mismatch({ items: [{ title: 'a' }] }), undefined)
      assert.equal(
        equalCheck({ items: [{ title: 'b' }] }).mismatch({ items: [{ title: 'a' }] }),
        "Expected { items: [ { title: 'b' } ] }, received { items: [ { title: 'a' } ] }. They differ at items[0].title.",
      )
      assert.equal(equalCheck(2).mismatch(3), 'Expected 2, received 3.')
      assert.match(equalCheck(1).comparison, /^deep equality: primitives by Object\.is/)
    })

    test('toContain looks in text, case-sensitive, and in an array by SameValueZero', () => {
      assert.equal(containCheck('check').mismatch('Release checklist'), undefined)
      assert.equal(containCheck('Check').mismatch('Release checklist'), `Expected 'Release checklist' to contain 'Check'.`)
      assert.equal(containCheck(Number.NaN).mismatch([1, Number.NaN]), undefined)
      assert.equal(containCheck({ a: 1 }).mismatch([{ a: 1 }]), 'Expected [ { a: 1 } ] to contain { a: 1 }.', 'an item is found by identity, not deeply')
      assert.equal(containCheck('a').mismatch(3), 'Expected a string, an array or another iterable to look in, received 3.')
      assert.equal(containCheck(3).mismatch('3'), "Expected an array or another iterable to look in, received '3'.")
      assert.equal(containCheck('smoke').mismatch(new Set(['smoke'])), undefined, 'a set is looked in by member')
    })

    test('toMatch searches anywhere, keeps the pattern flags and leaves its lastIndex alone', () => {
      const pattern = /saved/gi
      pattern.lastIndex = 5
      assert.equal(matchCheck(pattern).mismatch('Task SAVED'), undefined)
      assert.equal(matchCheck(pattern).mismatch('Task SAVED'), undefined, 'a global pattern matches again')
      assert.equal(pattern.lastIndex, 5)
      assert.equal(matchCheck(/^saved$/).mismatch('Saved'), "Expected 'Saved' to match /^saved$/.")
      assert.equal(matchCheck(/x/).mismatch(3), 'Expected text to match /x/, received 3.')
    })
  })

  describe('value matchers in a test', () => {
    test('each reports its matcher, both values and its comparison, and checks at once', async () => {
      const { runPage, events, commands } = inProcessRun(file, () => undefined)
      const verdict = await runPage(() => {
        expect({ title: 'a', tags: new Set(['smoke']) }).toEqual({ title: 'a', tags: new Set(['smoke']) })
        expect(['smoke', 'slow']).toContain('slow')
        expect('Release checklist').toMatch(/release/i)
        expect([1, 2]).toEqual([1, 3])
      })
      assert.deepEqual(commands, [])
      assert.equal(verdict.assertionCount, 4)
      assert.equal(verdict.failure?.class, 'check_failed')
      assert.equal(verdict.failure?.message, 'Expected [ 1, 3 ], received [ 1, 2 ]. They differ at [1].')
      const reported = events().map((event) => (event.type === 'assertion.passed' || event.type === 'assertion.failed' ? [event.type, event.matcher, event.actual?.text] : []))
      assert.deepEqual(reported, [
        ['assertion.passed', 'toEqual', "{ title: 'a', tags: Set(1) { 'smoke' } }"],
        ['assertion.passed', 'toContain', "[ 'smoke', 'slow' ]"],
        ['assertion.passed', 'toMatch', "'Release checklist'"],
        ['assertion.failed', 'toEqual', '[ 1, 2 ]'],
      ])
    })

    const misuses: [string, unknown, string, unknown, string][] = [
      ['toContain on a number', 3, 'toContain', 3, 'toContain looks in a string, an array or another iterable, received 3.'],
      ['toContain on text with a number', '3', 'toContain', 3, 'toContain() on a string takes the text to look for, received 3.'],
      ['toMatch on a number', 3, 'toMatch', /3/, 'toMatch is for strings, received 3.'],
      ['toMatch with a number', '3', 'toMatch', 3, 'toMatch() takes a RegExp such as /saved/i, or a string, received 3.'],
      ['toHaveCount on a value', 3, 'toHaveCount', 3, 'toHaveCount is for locators. Use toBe on a value.'],
    ]
    for (const [what, actual, matcher, argument, message] of misuses) {
      test(`${what} from JavaScript is a usage failure`, async () => {
        const verdict = await inProcessRun(file, () => undefined).runPage(() => callLoosely(expect(actual), matcher, [argument]))
        assert.equal(verdict.failure?.class, 'usage')
        assert.equal(verdict.failure?.message, message)
      })
    }
  })
})

describe('deep equality', () => {
  const equalityFile = 'tests/equality.retest.ts'
  const refusedInTable = new Set<string>()

  function outcome(difference: (actual: unknown, expected: unknown) => string | undefined, [actual, expected]: readonly [unknown, unknown]): RetestOutcome {
    try {
      return difference(actual, expected) === undefined ? 'equal' : 'unequal'
    } catch (error) {
      if (!(error instanceof NotCompared)) throw error
      refusedInTable.add(error.kind)
      return 'refused'
    }
  }

  describe('toEqual and toStrictEqual against Playwright Test 1.65.1', () => {
    for (const pair of equalityPairs) {
      test(pair.name, () => {
        const retest: readonly RetestOutcome[] = [outcome(looseDifference, pair.values()), outcome(strictDifference, pair.values())]
        assert.deepEqual(retest, pair.retest, 'Retest gives what the table pins')
        for (const [index, matcher] of ['toEqual', 'toStrictEqual'].entries()) {
          const ours: RetestOutcome | undefined = retest[index]
          const theirs: PlaywrightOutcome | undefined = pair.playwright[index]
          if (ours !== 'refused') assert.equal(ours, theirs, `${matcher} gives Playwright's outcome`)
        }
      })
    }

    test('Retest refuses exactly the kinds it names, and the table meets every one of them', () => {
      const named = ['ArrayBuffer', 'SharedArrayBuffer', 'DataView', 'Promise', 'WeakMap', 'WeakSet', 'WeakRef', 'Blob', 'File', 'errors', 'one way']
      assert.deepEqual([...refusedKinds], [...named, 'internal state', 'Proxy'])
      assert.deepEqual([...refusedInTable].sort(), [...refusedKinds].sort())
    })

    test('the table holds every kind of value equality has a rule for', () => {
      const names = equalityPairs.map((pair) => pair.name).join('\n')
      for (const kind of ['undefined', 'hole', 'instance', 'prototype', 'Map', 'Set', 'Date', 'RegExp', 'typed array', 'NaN', '-0', 'symbol', 'getter', 'cycle', 'error']) {
        assert.match(names, new RegExp(kind, 'i'), kind)
      }
    })
  })

  describe('where two values differ, and why one is not compared', () => {
    test('a difference names the first place it is found', () => {
      assert.equal(looseDifference({ items: [{ title: 'a' }] }, { items: [{ title: 'b' }] }), '.items[0].title')
      assert.equal(looseDifference({ 'task-title': 'a' }, { 'task-title': 'b' }), '["task-title"]')
      assert.equal(looseDifference(new Map([['a', 1]]), new Map([['b', 1]])), ".get('a')")
      assert.equal(looseDifference(new Set([1]), new Set([1, 2])), '.size')
      assert.equal(strictDifference([1, 2], [1, 2, 3]), '.length')
      assert.equal(strictDifference({ a: undefined }, {}), '.a')
      assert.equal(looseDifference(new Error('x'), new Error('y')), '.message')
    })

    test("each refusal says why Playwright's answer is not taken and what to compare instead", () => {
      const refusal = (check: ReturnType<typeof equalCheck>, actual: unknown): string | undefined => notComparedBy(check, actual)
      assert.equal(
        refusal(equalCheck({ items: [Promise.resolve(1)] }), { items: [Promise.resolve(1)] }),
        'toEqual does not compare a Promise in Retest, found at items[0]: toEqual in Playwright finds any two Promises equal. Await it, then compare its value.',
      )
      assert.equal(
        refusal(strictEqualCheck(new Uint8Array([1]).buffer), new Uint8Array([2]).buffer),
        "toStrictEqual does not compare an ArrayBuffer in Retest: Playwright's toEqual finds any two equal, since a buffer's bytes are not in its keys, and its toStrictEqual throws on two that differ. Compare a view of its bytes, such as expect(new Uint8Array(buffer)).toStrictEqual(new Uint8Array([1, 2])).",
      )
      assert.equal(
        refusal(equalCheck(new Blob(['b'])), new Blob(['a'])),
        "toEqual does not compare a Blob in Retest: toEqual in Playwright finds any two Blobs equal, since what a Blob holds is not in its keys. Compare its text, such as expect(await blob.text()).toBe('Saved').",
      )
      assert.equal(
        refusal(equalCheck(Object.assign(new Error('x'), { status: 500 })), Object.assign(new Error('x'), { status: 404 })),
        'toEqual does not compare two errors with one message in Retest: toEqual in Playwright compares errors by their message alone, and these differ in their fields. Compare what you mean, such as expect(error.status).toBe(404).',
      )
      assert.equal(
        refusal(equalCheck(new Set([{ x: 1 }, { y: 2 }])), new Set([{ x: 1 }, { x: 1 }])),
        'toEqual does not compare these two Sets in Retest: each member of the first has an equal one in the second, but not each of the second in the first, and toEqual in Playwright reads them one way only, so its answer turns on which value it is given first. Compare them as arrays in one order, such as expect([...first].sort()).toEqual([...second].sort()).',
      )
      assert.equal(
        refusal(equalCheck(new Intl.DateTimeFormat('de-DE')), new Intl.DateTimeFormat('en-US')),
        "toEqual does not compare an Intl.DateTimeFormat in Retest: toEqual in Playwright finds any two equal, since an Intl.DateTimeFormat keeps its state where no key shows it. Compare its resolved options, such as expect(format.resolvedOptions().locale).toBe('en-US').",
      )
      assert.equal(
        refusal(strictEqualCheck(new URLPattern({ pathname: '/b' })), new URLPattern({ pathname: '/a' })),
        "toStrictEqual does not compare a URLPattern in Retest: toStrictEqual in Playwright finds any two equal, since a URLPattern keeps its state where no key shows it. Compare its parts, such as expect(pattern.pathname).toBe('/tasks/:id').",
      )
      assert.equal(
        refusal(equalCheck(new Proxy(new Date(1), {})), new Proxy(new Date(0), {})),
        'toEqual does not compare a Proxy around a Date in Retest: toEqual in Playwright throws on it or finds any two equal, since what a Date holds stays with the object the Proxy wraps. Compare the object it wraps, or what its methods show.',
      )
      assert.equal(refusal(equalCheck({ x: 1 }), { x: 1 }), undefined)
      assert.equal(refusal(equalCheck(new EventTarget()), new EventTarget()), undefined, 'an object that shows keys is compared by them')
      assert.equal(refusal(equalCheck(new TypeError('x')), new Error('x')), undefined, "toEqual leaves an error's class to its rule for every object, as Playwright's")
    })
  })

  describe('toEqual and toStrictEqual through expect', () => {
    test('instances of a class compare by their own keys, as in Playwright, and toStrictEqual also by their class', async () => {
      class Task {
        readonly title: string
        constructor(title: string) {
          this.title = title
        }
      }
      const { runPage } = inProcessRun(equalityFile, () => undefined)
      const verdict = await runPage(() => {
        expect(new Task('a')).toEqual({ title: 'a' })
        expect(new Task('a')).toStrictEqual(new Task('a'))
        expect(new Task('a')).not.toStrictEqual({ title: 'a' })
        expect(new Task('a')).not.toEqual(new Task('b'))
        expect([new Task('a')]).toContainEqual({ title: 'a' })
      })
      assert.equal(verdict.failure, undefined)
    })

    test('a value not compared fails as unsupported by name, at once, negated or not, and soft or not', async () => {
      for (const call of [
        () => expect(new Blob(['a'])).toEqual(new Blob(['a'])),
        () => expect(new WeakMap()).not.toStrictEqual(new WeakMap()),
        () => expect.soft([new Blob(['a'])]).toContainEqual(new Blob(['a'])),
      ]) {
        const { runPage } = inProcessRun(equalityFile, () => undefined)
        const verdict = await runPage(() => call())
        assert.equal(verdict.failure?.class, 'unsupported')
        assert.match(verdict.failure?.message ?? '', /^to(Strict)?(Contain)?Equal does not compare a (Blob|WeakMap) in Retest/)
        assert.match(String(verdict.failure?.details?.['matcher']), /toEqual|toStrictEqual|toContainEqual/)
      }
    })

    test('ends a poll with the refusal on the first value it reads', async () => {
      const { runPage } = inProcessRun(equalityFile, () => undefined)
      let reads = 0
      const verdict = await runPage(() =>
        expect
          .poll(() => {
            reads += 1
            return new Blob(['a'])
          })
          .toEqual(new Blob(['a'])),
      )
      assert.equal(verdict.failure?.class, 'unsupported')
      assert.match(verdict.failure?.message ?? '', /^toEqual does not compare a Blob in Retest/)
      assert.equal(reads, 1)
    })

    test('a plain value with a key set to undefined passes toEqual, as in Playwright, and fails toStrictEqual', async () => {
      const { runPage } = inProcessRun(equalityFile, () => undefined)
      const saved: { title: string; due?: string | undefined } = { title: 'a', due: undefined }
      const verdict = await runPage(() => {
        expect(saved).toEqual({ title: 'a' })
        expect(saved).not.toStrictEqual({ title: 'a' })
      })
      assert.equal(verdict.failure, undefined)
    })
  })
})

describe('negation and page checks', () => {
  const locator = "getByLabel('Agree')"
  const one = (text: string, visible = true): ObservedItem[] => [{ text, visible }]
  const none = observationOf([])
  const two = observationOf([...one('a'), ...one('b')])

  function check(record: LocatorCheckRecord) {
    return { plain: locatorCheck(record), negated: locatorCheck({ ...record, not: true }) }
  }

  describe('locator checks and their negations', () => {
    test('toBeChecked reads a checkable control, and a negation passes only on one that shows unchecked', () => {
      const { plain, negated } = check({ matcher: 'toBeChecked' })
      const ticked = observationOf(one('Agree'), null, { checked: true })
      const unticked = observationOf(one('Agree'), null, { checked: false })
      const plainText = observationOf(one('Agree'))
      assert.deepEqual([plain.passes(ticked), plain.passes(unticked), plain.passes(plainText), plain.passes(none)], [true, false, false, false])
      assert.deepEqual([negated.passes(ticked), negated.passes(unticked), negated.passes(plainText), negated.passes(none), negated.passes(two)], [false, true, false, false, false])
      assert.equal(negated.matcher, 'not.toBeChecked')
      assert.equal(negated.expected, 'unchecked')
      assert.equal(plain.mismatch(unticked, locator), `${locator} is unchecked.`)
      assert.equal(negated.mismatch(ticked, locator), `${locator} is checked.`)
      assert.equal(negated.mismatch(plainText, locator), `${locator} is not a checkbox, a radio button or an element with a checkable role.`)
      assert.equal(plain.actual(plainText), null)
    })

    test('toBeEnabled and toBeDisabled read the one match, and each negation is the other, never on no element', () => {
      const enabled = observationOf(one('Save'), null, { enabled: true })
      const disabled = observationOf(one('Save'), null, { enabled: false })
      const on = check({ matcher: 'toBeEnabled' })
      const off = check({ matcher: 'toBeDisabled' })
      assert.deepEqual([on.plain.passes(enabled), on.plain.passes(disabled), on.negated.passes(disabled), on.negated.passes(none)], [true, false, true, false])
      assert.deepEqual([off.plain.passes(disabled), off.plain.passes(enabled), off.negated.passes(enabled), off.negated.passes(none)], [true, false, true, false])
      assert.equal(off.plain.mismatch(enabled, locator), `${locator} is enabled.`)
      assert.equal(off.plain.actual(disabled), 'disabled')
    })

    test('not.toBeVisible passes on a hidden match or on none, as Playwright documents, and fails on several', () => {
      const { negated } = check({ matcher: 'toBeVisible' })
      assert.equal(negated.passes(none), true)
      assert.equal(negated.passes(observationOf(one('x', false))), true)
      assert.equal(negated.passes(observationOf(one('x'))), false)
      assert.equal(negated.passes(two), false)
      assert.equal(negated.single, true, 'several matches are ambiguous, not a pass')
      assert.equal(negated.mismatch(observationOf(one('x')), locator), `${locator} is visible.`)
    })

    test('not.toBeHidden passes once the one match is visible, never on none, and several fail as ambiguous', () => {
      const { negated } = check({ matcher: 'toBeHidden' })
      assert.equal(negated.passes(none), false)
      assert.equal(negated.passes(observationOf(one('x', false))), false)
      assert.equal(negated.passes(observationOf(one('x'))), true)
      assert.equal(negated.passes(observationOf([...one('a', false), ...one('b')])), false, 'one visible of several is not a pass')
      assert.equal(negated.passes(two), false)
      assert.equal(negated.single, true)
      assert.equal(negated.matcher, 'not.toBeHidden')
      assert.equal(negated.mismatch(observationOf(one('x', false)), locator), `${locator} is hidden.`)
    })

    test('text checks: regex, contains, and negations that pass only on text that shows the opposite', () => {
      const saved = observationOf(one('  Saved   3 tasks '))
      assert.equal(locatorCheck({ matcher: 'toHaveText', pattern: { pattern: '^Saved \\d tasks$', flags: '' } }).passes(saved), false, 'the pattern reads the text as the page has it')
      assert.equal(locatorCheck({ matcher: 'toHaveText', pattern: { pattern: '^\\s*Saved\\s+\\d tasks\\s*$', flags: '' } }).passes(saved), true)
      assert.equal(locatorCheck({ matcher: 'toHaveText', pattern: { pattern: '^saved', flags: '' } }).passes(saved), false)
      assert.equal(locatorCheck({ matcher: 'toHaveText', pattern: { pattern: '^\\s*saved', flags: 'i' } }).passes(saved), true)
      const contains = check({ matcher: 'toContainText', text: 'Saved 3' })
      assert.deepEqual([contains.plain.passes(saved), contains.negated.passes(saved), contains.negated.passes(none)], [true, false, false])
      assert.equal(locatorCheck({ matcher: 'toContainText', text: 'saved' }).passes(saved), false, 'case counts')
      const whole = check({ matcher: 'toHaveText', text: 'Saved' })
      assert.deepEqual([whole.negated.passes(saved), whole.negated.passes(observationOf(one('Saved'))), whole.negated.passes(none)], [true, false, false])
      assert.equal(whole.negated.mismatch(observationOf(one('Saved')), locator), `${locator} has text "Saved", expected any other text. Compared whole text, zero-width spaces and soft hyphens dropped, ends trimmed, each run of spaces or line breaks read as one space.`)
      assert.equal(contains.plain.expected, 'Saved 3')
      assert.equal(locatorCheck({ matcher: 'toContainText', pattern: { pattern: 'tasks?', flags: 'g' } }).expected, '/tasks?/g')
    })

    test('a list of texts takes patterns, and its negation passes on another count or a text that differs, never when unsure', () => {
      const list = check({ matcher: 'toHaveText', texts: ['One', { pattern: '^Tw', flags: '' }] })
      assert.equal(list.plain.passes(observationOf([...one('One'), ...one('Two')])), true)
      assert.equal(list.plain.expected, '["One",/^Tw/]')
      assert.equal(list.negated.passes(observationOf([...one('One'), ...one('Two')])), false)
      assert.equal(list.negated.passes(observationOf(one('One'))), true)
      assert.equal(list.negated.passes(none), true, 'no element is another count')
      assert.equal(list.negated.passes(observationOf([...one('One'), ...one('Three')])), true)
    })

    test('value checks take a pattern on the value as it is, and negations need a field', () => {
      const field = observationOf(one(''), 'Release 2')
      const value = check({ matcher: 'toHaveValue', pattern: { pattern: 'release \\d', flags: 'i' } })
      assert.deepEqual([value.plain.passes(field), value.negated.passes(field)], [true, false])
      const exact = check({ matcher: 'toHaveValue', value: 'Release' })
      assert.deepEqual([exact.negated.passes(field), exact.negated.passes(observationOf(one('x')))], [true, false])
      assert.equal(exact.negated.mismatch(observationOf(one('x')), locator), `${locator} is not a field with a value.`)
    })

    test('not.toHaveCount passes on any other number, none included', () => {
      const { negated } = check({ matcher: 'toHaveCount', count: 2 })
      assert.deepEqual([negated.passes(two), negated.passes(none), negated.passes(observationOf(one('a')))], [false, true, true])
    })

    test('every check record, negated or not, has a schema, and an old flat record still reads', () => {
      for (const record of [
        { matcher: 'toBeVisible' },
        { matcher: 'toHaveText', text: 'x', not: true },
        { matcher: 'toHaveText', texts: ['a', { pattern: 'b', flags: 'i' }] },
        { matcher: 'toContainText', pattern: { pattern: 'x', flags: '' } },
        { matcher: 'toBeDisabled', not: true },
        { matcher: 'toHaveURL', url: '/tasks' },
        { matcher: 'toHaveTitle', pattern: { pattern: 'Tasks', flags: '' }, not: true },
      ]) {
        assert.equal(parse(checkRecordSchema, record).ok, true, JSON.stringify(record))
      }
      assert.equal(parse(checkRecordSchema, { matcher: 'toBeVisible', not: false }).ok, false, 'not is written only as true')
    })
  })

  describe('page checks', () => {
    const at = (url: string | null, title: string | null, baseUrl?: string): PageObservation & { baseUrl?: string } => ({ url, title, ...(baseUrl === undefined ? {} : { baseUrl }) })

    test('toHaveURL compares the whole address, query and fragment included, resolving a relative URL against the base URL', () => {
      const tasks = pageCheck({ matcher: 'toHaveURL', url: '/tasks' })
      const base = 'http://127.0.0.1:4173/'
      assert.equal(tasks.passes(at('http://127.0.0.1:4173/tasks', 'Tasks', base)), true)
      assert.equal(tasks.passes(at('http://127.0.0.1:4173/tasks?x=1', 'Tasks', base)), false, 'a query makes another address, as Playwright compares it')
      assert.equal(tasks.passes(at('http://127.0.0.1:4173/tasks#top', 'Tasks', base)), false, 'so does a fragment')
      assert.equal(pageCheck({ matcher: 'toHaveURL', url: '/tasks?x=1#top' }).passes(at('http://127.0.0.1:4173/tasks?x=1#top', 'Tasks', base)), true)
      assert.equal(tasks.mismatch(at('http://127.0.0.1:4173/tasks?x=1', 'Tasks', base)), 'The page is at "http://127.0.0.1:4173/tasks?x=1", expected "http://127.0.0.1:4173/tasks".')
      assert.equal(tasks.passes(at('http://evil.test/tasks', 'Tasks', 'http://127.0.0.1:4173/')), false, 'another origin is another address')
      assert.equal(tasks.passes(at('http://127.0.0.1:4173/tasks', 'Tasks')), false, 'no base URL, no relative address')
      assert.equal(tasks.mismatch(at('http://127.0.0.1:4173/tasks', 'Tasks')), `"/tasks" is not a full URL, and the app has no base URL to resolve it against.`)
      const full = pageCheck({ matcher: 'toHaveURL', url: 'http://127.0.0.1:4173/tasks' })
      assert.equal(full.passes(at('http://127.0.0.1:4173/tasks', null)), true)
      assert.equal(full.mismatch(at('http://127.0.0.1:4173/done', null)), 'The page is at "http://127.0.0.1:4173/done", expected "http://127.0.0.1:4173/tasks".')
      const negated = pageCheck({ matcher: 'toHaveURL', url: '/login', not: true })
      assert.deepEqual([negated.passes(at('http://127.0.0.1:4173/tasks', '', 'http://127.0.0.1:4173')), negated.passes(at(null, null, 'http://127.0.0.1:4173'))], [true, false])
    })

    test('toHaveURL with a pattern searches the whole address', () => {
      const pattern = pageCheck({ matcher: 'toHaveURL', pattern: textPatternOf(/\/tasks\/\d+$/) })
      assert.equal(pattern.passes(at('http://127.0.0.1:4173/tasks/12', null)), true)
      assert.equal(pattern.passes(at('http://127.0.0.1:4173/tasks/12/edit', null)), false)
      assert.equal(pattern.passes(at('http://127.0.0.1:4173/tasks/12?tab=notes', null)), false, 'the query is part of what $ ends')
      assert.equal(pattern.expected, '/\\/tasks\\/\\d+$/')
      const noError = pageCheck({ matcher: 'toHaveURL', pattern: textPatternOf(/[?&]error=/), not: true })
      assert.equal(noError.passes(at('http://127.0.0.1:4173/login?error=1', null)), false, 'a negation sees the query')
      assert.equal(noError.passes(at('http://127.0.0.1:4173/login', null)), true)
    })

    test('a part the page held more of than Retest read passes neither way, and a negation on a part with a placeholder fails, saying it could not judge', () => {
      const title = 'Report '.repeat(10)
      const cut = { ...at('http://x/', title), cut: ['title' as const] }
      const same = pageCheck({ matcher: 'toHaveTitle', title })
      const other = pageCheck({ matcher: 'toHaveTitle', title, not: true })
      assert.deepEqual([same.passes(cut), other.passes(cut)], [false, false])
      assert.equal(other.mismatch(cut), "The page's title is longer than the 65536 characters Retest reads, so Retest could not judge it.")
      assert.equal(pageCheck({ matcher: 'toHaveURL', url: 'http://x/' }).passes(cut), true, 'only the part it compares counts')
      const hidden = { ...at('http://x/reset?token={{token}}', 'Reset'), hidden: ['url' as const] }
      const notReset = pageCheck({ matcher: 'toHaveURL', pattern: textPatternOf(/token=abc/), not: true })
      assert.equal(notReset.passes(hidden), false)
      assert.equal(notReset.mismatch(hidden), "The page's address holds a secret Retest hides, so Retest could not judge that it is not the one expected.")
      assert.equal(pageCheck({ matcher: 'toHaveURL', pattern: textPatternOf(/\/reset\?/) }).passes(hidden), true, 'a positive check reads the redacted address')
    })

    test('toHaveTitle normalises spaces, and a title not read yet passes neither way', () => {
      const plain = pageCheck({ matcher: 'toHaveTitle', title: 'Tasks  list' })
      const negated = pageCheck({ matcher: 'toHaveTitle', title: 'Login', not: true })
      assert.deepEqual([plain.passes(at('http://x/', ' Tasks list ')), plain.passes(at('http://x/', null)), negated.passes(at('http://x/', null)), negated.passes(at('http://x/', ''))], [true, false, false, true])
      assert.equal(plain.mismatch(at('http://x/', null)), 'The page was opening another document, so Retest could not read its title.')
      assert.equal(pageCheck({ matcher: 'toHaveTitle', pattern: { pattern: '^Tas', flags: '' } }).passes(at('http://x/', 'Tasks')), true)
    })

    test('toHaveSent counts the requests that meet every part it names, and a miss lists the closest ones', () => {
      const base = 'http://127.0.0.1:4173/'
      const look = {
        ...at(`${base}shop`, 'Shop', base),
        requests: [
          { method: 'GET', url: `${base}shop`, headers: {}, status: 200 },
          { method: 'POST', url: `${base}api/cart`, headers: { 'x-shop': 'web' }, body: '{"id":"bulb","qty":2,"options":{"tags":["desk","warm"]}}', status: 200 },
          { method: 'GET', url: `${base}api/search?q=lamp&page=1`, headers: {}, status: 200 },
          { method: 'POST', url: 'https://pay.test/charge', headers: {}, body: 'card={{card}}' },
        ],
      }
      const sent = (request: Omit<SentMatch, 'url'> & { url?: SentMatch['url'] }, not?: true) => pageCheckOf({ matcher: 'toHaveSent', request: { url: '/api/cart', ...request }, ...(not ? { not } : {}) })
      assert.deepEqual(
        [
          sent({}).passes(look),
          sent({ method: ['POST'], headers: { 'x-shop': 'web' }, body: { json: '{"options":{"tags":["desk","warm"]}}' } }).passes(look),
          sent({ body: { json: '{"options":{"tags":["desk"]}}' } }).passes(look),
          sent({ url: '**/api/search*', query: { q: 'lamp' } }).passes(look),
          sent({ url: { pattern: 'search\\?q=lamp', flags: '' }, status: [200, 201] }).passes(look),
          sent({ url: 'https://pay.test/charge', body: { text: 'card={{card}}' } }).passes(look),
          sent({ url: 'https://pay.test/charge', status: [201] }).passes(look),
          sent({ method: ['GET'], url: { pattern: '.', flags: '' }, times: 2 }).passes(look),
          sent({ method: ['DELETE'] }, true).passes(look),
        ],
        [true, true, false, true, true, true, false, true, true],
      )
      assert.equal(
        sent({ method: ['POST'], body: { json: '{"id":"lamp"}' } }).mismatch(look),
        `No request matched POST /api/cart, body {"id":"lamp"}.
The page sent these, closest first:
  POST /api/cart, body "{\\"id\\":\\"bulb\\",\\"qty\\":2,\\"options\\":{\\"tags\\":[\\"desk\\",\\"warm\\"]}}", answered 200
  POST https://pay.test/charge, body "card={{card}}", no answer yet
  GET /api/search?q=lamp&page=1, answered 200`,
      )
      assert.equal(sent({ method: ['POST'] }, true).mismatch(look).split('\n')[0], '1 request matched POST /api/cart, expected none.')
      assert.equal(sent({ url: '/api/nothing' }).mismatch({ ...look, requests: [] }), 'No request matched any method /api/nothing. The page sent no request.')
      assert.deepEqual([sent({ method: ['POST'], times: 1 }).expected, sent({}).actual(look)], ['POST /api/cart, 1 time', '1 matching'])
      assert.equal(sentMatchProblem({ url: { pattern: '(', flags: '' } }), 'Invalid regular expression: /(/: Unterminated group')
    })

    test('toHaveSent reads a string url without the query, waits under .not for an answer it may match, and says how a request ended', () => {
      const base = 'http://127.0.0.1:4793/'
      const save = { method: 'POST', url: `${base}api/save`, headers: {} }
      const look = {
        ...at(`${base}tasks`, 'Tasks', base),
        requests: [
          { method: 'GET', url: `${base}api/tasks/7?page=2`, headers: {}, status: 200 },
          { method: 'GET', url: `${base}api/broken`, headers: {}, failed: 'net::ERR_EMPTY_RESPONSE' },
          { ...save, body: `${'x'.repeat(sentBodyLimit)}…` },
        ],
      }
      const sent = (request: SentMatch) => pageCheckOf({ matcher: 'toHaveSent', request })
      const answered = { ...look, requests: [{ ...save, status: 500 }] }
      assert.deepEqual(
        [
          sent({ url: `${base}api/tasks/7`, query: { page: '2' } }).passes(look),
          sent({ url: '**/api/tasks/*', query: { page: '2' } }).passes(look),
          sent({ url: '/api/tasks/*', query: { page: '2' } }).passes({ ...look, baseUrl: 'http://other.test/' }),
          sentDecided({ url: '/api/save', status: [500] }, true, look),
          sentDecided({ url: '/api/save', status: [500] }, true, answered),
          sentDecided({ url: '/api/broken', status: [500] }, true, look),
        ],
        [true, true, true, false, true, true],
      )
      const lines = sent({ url: '/api/nothing', status: [200] }).mismatch(look).split('\n')
      assert.equal(lines.find((line) => line.includes('broken')), '  GET /api/broken, failed: net::ERR_EMPTY_RESPONSE')
      assert.match(lines.find((line) => line.includes('save')) ?? '', /^ {2}POST \/api\/save, body cut at 64 KB "x+"…, no answer yet$/)
      assert.deepEqual(
        [sentMatchProblem({ url: '' }), sentMatchProblem({ url: '/api/tasks?page=2' }), sentMatchProblem({ url: '/a', method: [] }), sentMatchProblem({ url: '/a', status: [] })],
        [
          "its url is empty. Pass a path such as '/api/tasks', a glob or a RegExp.",
          "its url holds a query. Pass the url without it, and the query as query: { page: '2' }.",
          "its method is an empty list. Pass a method such as 'POST', or leave it out.",
          'its status is an empty list. Pass a status such as 201, or leave it out.',
        ],
      )
    })

    test('toHaveSent matches secret placeholders in path globs, ** globs and full URLs, and handles spaces and non-ASCII in globs', () => {
      const base = 'http://127.0.0.1:4173/'
      const look = {
        ...at(`${base}notes`, 'Notes', base),
        requests: [
          { method: 'POST', url: `${base}notes/v1/api/{{token}}`, headers: {}, status: 201 },
          { method: 'GET', url: 'https://api.other.test/users/{{token}}', headers: {}, status: 200 },
          { method: 'GET', url: `${base}notes/42/my%20file/caf%C3%A9`, headers: {}, status: 200 },
        ],
      }
      const sent = (request: SentMatch) => pageCheckOf({ matcher: 'toHaveSent', request })
      assert.deepEqual(
        [
          sent({ url: '/notes/*/api/{{token}}' }).passes(look),
          sent({ url: '**/api/{{token}}' }).passes(look),
          sent({ url: '/notes/{v1,v2}/api/{{token}}' }).passes(look),
          sent({ url: 'https://api.other.test/users/{{token}}' }).passes(look),
          sent({ url: 'https://api.other.test/users/{{other}}' }).passes(look),
          sent({ url: '/notes/*/my file/café' }).passes(look),
          sent({ url: '/notes/*/my%20file/café' }).passes(look),
          sent({ url: '/notes/*/my file/café*' }).passes(look),
        ],
        [true, true, true, true, false, true, true, true],
      )
      assert.equal(sentMatchProblem({ url: '/notes/*/api/{{token}}' }), undefined)
      assert.match(sentMatchProblem({ url: '/notes/{v1/api/{{token}}' }) ?? '', /holds a '\{' with no '\}' after it/)
    })
  })

  function page(items: readonly ObservedItem[], state: { checked?: boolean; enabled?: boolean } = {}, url = 'http://127.0.0.1:4173/tasks', title: string | null = 'Tasks'): Responder {
    return (command) => {
      if (command.kind === 'observe') return { ok: true, kind: 'observe', observation: observationOf(items, null, state) }
      if (command.kind === 'observePage') return { ok: true, kind: 'observePage', observation: { url, title }, baseUrl: 'http://127.0.0.1:4173/' }
      return { ok: true, kind: 'click' }
    }
  }

  describe('matchers in a test', () => {
    test('a negated matcher sends its check with not, names itself not.matcher, and passes on the opposite', async () => {
      const run = inProcessRun(file, page([]), { timeouts: { assertion: 200 } })
      const verdict = await run.runPage(async ({ page: handle }) => {
        await expect(handle.getByRole('dialog')).not.toBeVisible()
        await expect.soft(handle.getByRole('dialog')).not.toHaveCount(1)
      })
      assert.equal(verdict.status, 'passed')
      const passed = run.events().filter((event) => event.type === 'assertion.passed')
      assert.deepEqual(
        passed.map((event) => [event.matcher, event.check]),
        [
          ['not.toBeVisible', { matcher: 'toBeVisible', not: true }],
          ['not.toHaveCount', { matcher: 'toHaveCount', count: 1, not: true }],
        ],
      )
    })

    test('a negated matcher on a missing element fails as not found, after looking until its time is up', async () => {
      const run = inProcessRun(file, page([]), { timeouts: { assertion: 120 } })
      const verdict = await run.runPage(({ page: handle }) => expect(handle.getByLabel('Agree')).not.toBeChecked())
      assert.equal(verdict.failure?.class, 'not_found')
      assert.match(verdict.failure?.message ?? '', /^getByLabel\('Agree'\) matched no element\. Looked \d+ times in 120 ms\.$/)
    })

    test('toBeChecked, toBeEnabled and toBeDisabled pass on what the look read, and fail naming it', async () => {
      const ticked = inProcessRun(file, page(one('Agree'), { checked: true, enabled: false }), { timeouts: { assertion: 120 } })
      assert.equal((await ticked.runPage(async ({ page: handle }) => {
        await expect(handle.getByLabel('Agree')).toBeChecked()
        await expect(handle.getByLabel('Agree')).toBeDisabled()
        await expect(handle.getByLabel('Agree')).not.toBeEnabled()
      })).status, 'passed')
      const failing = inProcessRun(file, page(one('Agree'), { checked: false }), { timeouts: { assertion: 120 } })
      const verdict = await failing.runPage(({ page: handle }) => expect(handle.getByLabel('Agree')).toBeChecked())
      assert.equal(verdict.failure?.class, 'check_failed')
      assert.match(verdict.failure?.message ?? '', /^getByLabel\('Agree'\) is unchecked\. Looked \d+ times in 120 ms\.$/)
    })

    test('a timeout of its own sets the assertion time of that check, shorter or longer than the budget', async () => {
      const run = inProcessRun(file, page(one('Draft')), { timeouts: { assertion: 400 } })
      await run.runPage(async ({ page: handle }) => {
        await expect.soft(handle.getByTestId('state')).toHaveText('Saved', { timeout: 100 })
        await expect.soft(handle.getByTestId('state')).toHaveText('Saved', { timeout: 700 })
      })
      const failed = run.events().flatMap((event) => (event.type === 'assertion.failed' ? [event.timeoutMs] : []))
      assert.deepEqual(failed, [100, 700])
    })

    test('page matchers look at the page and judge its address and title', async () => {
      const run = inProcessRun(file, page([]), { timeouts: { assertion: 150 } })
      const verdict = await run.runPage(async ({ page: handle }) => {
        await expect(handle).toHaveURL('/tasks')
        await expect(handle).toHaveURL(/\/tasks$/)
        await expect(handle).toHaveTitle('Tasks')
        await expect(handle).not.toHaveURL('/login')
        await expect.soft(handle).toHaveTitle(/^Login/)
      })
      assert.equal(verdict.failure?.class, 'check_failed')
      assert.match(verdict.failure?.message ?? '', /^The page's title is "Tasks", expected it to match \/\^Login\/\. Looked \d+ times in 150 ms\.$/)
      const events = run.events().filter((event) => event.type === 'assertion.passed' || event.type === 'assertion.failed')
      assert.deepEqual(events.map((event) => [event.type, event.matcher, event.locator, event.check?.matcher]), [
        ['assertion.passed', 'toHaveURL', undefined, 'toHaveURL'],
        ['assertion.passed', 'toHaveURL', undefined, 'toHaveURL'],
        ['assertion.passed', 'toHaveTitle', undefined, 'toHaveTitle'],
        ['assertion.passed', 'not.toHaveURL', undefined, 'toHaveURL'],
        ['assertion.failed', 'toHaveTitle', undefined, 'toHaveTitle'],
      ])
      assert.ok(run.commands.every((command) => command.kind === 'observePage'), 'page matchers only look')
    })

    test('page and negated matchers refuse what they cannot compare, and look at nothing', async () => {
      const cases: [string, (handle: Parameters<Parameters<ReturnType<typeof inProcessRun>['runPage']>[0]>[0]['page']) => unknown, string][] = [
        ['an empty URL', (handle) => expect(handle).toHaveURL(' '), "toHaveURL() takes the address as a string, such as '/tasks', a RegExp or a URLPattern, received ' '."],
        ['a title that is a number', (handle) => callLoosely(expect(handle), 'toHaveTitle', [3]), 'toHaveTitle() takes the title as a string or a RegExp, received 3.'],
        ['options with more than a timeout', (handle) => callLoosely(expect(handle.getByRole('dialog')), 'toBeVisible', [{ timeout: 10, ignoreCase: true }]), "toBeVisible() takes options such as { timeout: 2000 }, in milliseconds, received { timeout: 10, ignoreCase: true }. Its options are timeout and visible."],
        ['a timeout that is not whole', (handle) => callLoosely(expect(handle.getByRole('dialog')), 'toBeVisible', [{ timeout: 1.5 }]), 'The timeout option of toBeVisible() must be a whole number of milliseconds from 1 to 2147483647, received 1.5.'],
        ['not twice on a value', (handle) => Reflect.get(Reflect.get(expect(handle.url), 'not'), 'not'), '.not is written once.'],
      ]
      for (const [what, call, message] of cases) {
        const run = inProcessRun(file, page([]))
        const verdict = await run.runPage(({ page: handle }) => call(handle))
        assert.equal(verdict.failure?.class, 'usage', what)
        assert.equal(verdict.failure?.message, message, what)
        assert.deepEqual(run.commands, [], what)
      }
      const twice = inProcessRun(file, page([]))
      const verdict = await twice.runPage(({ page: handle }) => Reflect.get(Reflect.get(expect(handle.getByRole('dialog')), 'not'), 'not'))
      assert.equal(verdict.failure?.message, '.not is written once.')
    })
  })
})

describe('text comparison, polling backoff and message formatting', () => {
  describe('text comparison', () => {
    test('trims both ends and reads each run of spaces or line breaks as one space', () => {
      assert.equal(normalizeText('  Release\n\t  checklist \r\n'), 'Release checklist')
      assert.equal(normalizeText('a\u00a0\u00a0b'), 'a b')
      assert.equal(normalizeText(''), '')
      assert.equal(normalizeText(' \n '), '')
    })

    test('changes nothing else: case, punctuation and inner characters count', () => {
      assert.notEqual(normalizeText('Release Checklist'), normalizeText('Release checklist'))
      assert.notEqual(normalizeText('Release checklist.'), normalizeText('Release checklist'))
      assert.notEqual(normalizeText('Releasechecklist'), normalizeText('Release checklist'))
      assert.equal(normalizeText('Saving…'), 'Saving…')
    })

    test('the rule is written out for every result', () => {
      assert.equal(textComparison, 'whole text, zero-width spaces and soft hyphens dropped, ends trimmed, each run of spaces or line breaks read as one space')
    })
  })

  describe('checkText', () => {
    test('reads text as the checks of Playwright do: invisible characters dropped, ends trimmed, each run of whitespace one space', () => {
      assert.equal(checkText('  Re\u00adlease\n  check\u200blist '), 'Release checklist')
      assert.equal(checkText('\u200b'), '')
      assert.notEqual(checkText('Release Checklist'), checkText('Release checklist'), 'case counts')
      assert.equal(checkText('Saving\u2026'), 'Saving\u2026')
    })

    test('a string check meets text that differs only by an invisible character, and a RegExp meets the text as the page has it', () => {
      const shy = observationOf([{ text: '  Re\u00adlease checklist\n', visible: true }])
      assert.equal(locatorCheck({ matcher: 'toHaveText', text: 'Release checklist' }).passes(shy), true)
      assert.equal(locatorCheck({ matcher: 'toContainText', text: 'lease check' }).passes(shy), true)
      assert.equal(locatorCheck({ matcher: 'toHaveText', pattern: { pattern: '^Release checklist$', flags: '' } }).passes(shy), false)
      assert.equal(locatorCheck({ matcher: 'toHaveText', pattern: { pattern: 'Re\u00adlease', flags: '' } }).passes(shy), true)
      assert.equal(locatorCheck({ matcher: 'toHaveText', texts: ['Release checklist'] }).passes(shy), true)
      assert.equal(locatorCheck({ matcher: 'toHaveText', texts: [{ pattern: '^Release', flags: '' }] }).passes(shy), false)
    })

    test('a title compares the same way', () => {
      const look = { url: 'http://127.0.0.1:4173/', title: 'Task\u00adlist' }
      assert.equal(pageCheck({ matcher: 'toHaveTitle', title: 'Tasklist' }).passes(look), true)
      assert.equal(pageCheck({ matcher: 'toHaveTitle', pattern: { pattern: '^Tasklist$', flags: '' } }).passes(look), false)
    })
  })

  describe('single-element text and visibility checks', () => {
    const one = (text: string, visible = true): Observation => observationOf([{ text, visible }])
    const twice = observationOf([{ text: 'x', visible: true }, { text: 'x', visible: true }])
    const none = observationOf([])

    test('toHaveText needs exactly one element whose whole text matches', () => {
      const check = locatorCheck({ matcher: 'toHaveText', text: 'Release checklist' })
      assert.equal(check.passes(one('\n Release   checklist ')), true)
      assert.equal(check.passes(one('Release checklist!')), false)
      assert.equal(check.passes(one('Release')), false, 'no substring match')
      assert.equal(check.passes(twice), false)
      assert.equal(check.passes(none), false)
      assert.equal(check.comparison, textComparison)
      assert.equal(
        check.mismatch(one('Draft'), "getByTestId('saved-task')"),
        `getByTestId('saved-task') has text "Draft", expected "Release checklist". Compared ${textComparison}.`,
      )
    })

    test('an empty expected text matches an element with no text', () => {
      assert.equal(locatorCheck({ matcher: 'toHaveText', text: '' }).passes(one('  ')), true)
    })

    test('toBeVisible needs exactly one visible element', () => {
      const check = locatorCheck({ matcher: 'toBeVisible' })
      assert.equal(check.passes(one('x')), true)
      assert.equal(check.passes(one('x', false)), false)
      assert.equal(check.passes(twice), false)
      assert.equal(check.actual(one('x', false)), 'hidden')
      assert.equal(check.actual(none), null)
    })
  })

  describe('polling', () => {
    test('looks at once, then backs off to twice a second', () => {
      assert.deepEqual(
        [0, 1, 2, 3, 4, 5, 50].map(pollDelay),
        [0, 50, 100, 250, 500, 500, 500],
      )
    })
  })

  describe('message formatting', () => {
    test('long values are cut for messages', () => {
      assert.equal(quoteText('short'), '"short"')
      assert.equal(quoteText('x'.repeat(300)), `"${'x'.repeat(200)}"…`)
      assert.equal(shorten('y'.repeat(201)), `${'y'.repeat(200)}…`)
      assert.equal(formatValue('text'), "'text'")
      assert.equal(formatValue({ a: [1, 2] }), '{ a: [ 1, 2 ] }')
    })
  })
})

describe('expect.soft', () => {
  test('a failure lets the test go on, and the test fails at the end with every one of them', async () => {
    const reached: string[] = []
    const { runPage, events } = inProcessRun(file, pageWithText('Draft'), { timeouts: { assertion: 60 } })
    const verdict = await runPage(async ({ page }) => {
      expect.soft(1).toBe(2)
      reached.push('after the value')
      await expect.soft(page.getByTestId('saved-task')).toHaveText('Saved')
      reached.push('after the locator')
      expect.soft('a').toBe('a')
    })
    assert.deepEqual(reached, ['after the value', 'after the locator'])
    assert.equal(verdict.status, 'failed')
    assert.equal(verdict.assertionCount, 3)
    assert.equal(verdict.failure?.class, 'check_failed')
    assert.equal(verdict.failure?.message, 'Expected 2, received 1. toBe compares with Object.is.')
    assert.match(String(verdict.failure?.details?.['also']), /^check_failed: getByTestId\('saved-task'\) has text "Draft", expected "Saved"\./)
    const reported = events().flatMap((event) =>
      event.type === 'assertion.passed' || event.type === 'assertion.failed' ? [[event.type, event.matcher, event.soft ?? false]] : [],
    )
    assert.deepEqual(reported, [
      ['assertion.failed', 'toBe', true],
      ['assertion.failed', 'toHaveText', true],
      ['assertion.passed', 'toBe', false],
    ])
  })

  test('soft checks that pass leave the test passing', async () => {
    const { runPage } = inProcessRun(file, pageWithText('Saved'))
    const verdict = await runPage(async ({ page }) => {
      expect.soft([1]).toEqual([1])
      await expect.soft(page.getByTestId('saved-task')).toBeVisible()
    })
    assert.equal(verdict.status, 'passed')
  })

  test('a later hard failure stops the test and sits after the soft ones', async () => {
    const { runPage } = inProcessRun(file, pageWithText(''))
    let reachedEnd = false
    const verdict = await runPage(() => {
      expect.soft('a').toBe('b')
      expect(1).toBe(2)
      reachedEnd = true
    })
    assert.equal(reachedEnd, false)
    assert.equal(verdict.failure?.message, "Expected 'b', received 'a'. toBe compares with Object.is.")
    assert.equal(verdict.failure?.details?.['also'], 'check_failed: Expected 2, received 1. toBe compares with Object.is.')
  })

  test('only the check is softened: a page that could not be read still stops the test', async () => {
    const lost: Responder = () => ({ ok: false, failure: { class: 'session_lost', message: 'The browser is gone.' } })
    const { runPage, events } = inProcessRun(file, lost)
    let reachedEnd = false
    const verdict = await runPage(async ({ page }) => {
      await expect.soft(page.getByTestId('saved-task')).toBeVisible()
      reachedEnd = true
    })
    assert.equal(reachedEnd, false)
    assert.equal(verdict.failure?.class, 'session_lost')
    const failed = events().find((event) => event.type === 'assertion.failed')
    assert.equal(failed?.type === 'assertion.failed' ? failed.soft : 'missing', undefined)
  })

  test('misuse is not softened', async () => {
    const { runPage } = inProcessRun(file, pageWithText(''))
    let reachedEnd = false
    const verdict = await runPage(() => {
      callLoosely(expect.soft(3), 'toHaveText', ['3'])
      reachedEnd = true
    })
    assert.equal(reachedEnd, false)
    assert.equal(verdict.failure?.class, 'usage')
    assert.equal(verdict.failure?.message, 'toHaveText is for locators. Use toBe on a value.')
  })

  test('outside a test it is a usage error', () => {
    assert.throws(() => expect.soft(1).toBe(1), { name: 'RetestError', message: 'expect.soft() can only run inside a test.' })
  })
})
