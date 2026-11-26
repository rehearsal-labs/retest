import type { PlaywrightOutcome, RetestOutcome } from '../support/equality-pairs.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { expect } from '../../src/index.ts'
import { looseDifference, NotCompared, refusedKinds, strictDifference } from '../../src/assertions/equality.ts'
import { equalCheck, notComparedBy, strictEqualCheck } from '../../src/assertions/value-checks.ts'
import { inProcessRun } from '../support/api/in-process-run.ts'
import { equalityPairs } from '../support/equality-pairs.ts'

// Lane D2, C-051 and D167: toEqual and toStrictEqual compare as Playwright Test 1.65.1 does, instances of classes
// included, and refuse by name only where Playwright's own answer is broken or meaningless. Playwright's outcomes are
// data measured at that release (equality-pairs.ts).

const file = 'tests/equality.retest.ts'

// The kinds each comparison of the table refused, gathered as the table runs.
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

describe('C-051: toEqual and toStrictEqual against Playwright Test 1.65.1', () => {
  for (const pair of equalityPairs) {
    test(pair.name, () => {
      const retest: readonly RetestOutcome[] = [outcome(looseDifference, pair.values()), outcome(strictDifference, pair.values())]
      assert.deepEqual(retest, pair.retest, 'Retest gives what the table pins')
      for (const [index, matcher] of ['toEqual', 'toStrictEqual'].entries()) {
        const ours: RetestOutcome | undefined = retest[index]
        const theirs: PlaywrightOutcome | undefined = pair.playwright[index]
        // No difference in silence: where Retest does not give Playwright's outcome, it refuses the value by name.
        if (ours !== 'refused') assert.equal(ours, theirs, `${matcher} gives Playwright's outcome`)
      }
    })
  }

  test('Retest refuses exactly the kinds D167 and review 3 name, and the table meets every one of them', () => {
    const named = ['ArrayBuffer', 'SharedArrayBuffer', 'DataView', 'Promise', 'WeakMap', 'WeakSet', 'WeakRef', 'Blob', 'File', 'errors', 'one way']
    assert.deepEqual([...refusedKinds], [...named, 'internal state', 'Proxy'])
    assert.deepEqual([...refusedInTable].sort(), [...refusedKinds].sort())
  })

  test('the table holds every kind the brief names', () => {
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
    const { runPage } = inProcessRun(file, () => undefined)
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
      const { runPage } = inProcessRun(file, () => undefined)
      const verdict = await runPage(() => call())
      assert.equal(verdict.failure?.class, 'unsupported')
      assert.match(verdict.failure?.message ?? '', /^to(Strict)?(Contain)?Equal does not compare a (Blob|WeakMap) in Retest/)
      assert.match(String(verdict.failure?.details?.['matcher']), /toEqual|toStrictEqual|toContainEqual/)
    }
  })

  test('ends a poll with the refusal on the first value it reads', async () => {
    const { runPage } = inProcessRun(file, () => undefined)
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
    const { runPage } = inProcessRun(file, () => undefined)
    const saved: { title: string; due?: string | undefined } = { title: 'a', due: undefined }
    const verdict = await runPage(() => {
      expect(saved).toEqual({ title: 'a' })
      expect(saved).not.toStrictEqual({ title: 'a' })
    })
    assert.equal(verdict.failure, undefined)
  })
})
