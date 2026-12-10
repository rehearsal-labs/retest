import type { Control } from '../../src/driver/playwright/tree.ts'
import type { RunResult } from '../../src/protocol/result.ts'
import type { VerifyMutant, VerifyTest } from '../../src/protocol/verify.ts'
import type { PageAudit, ScoreResult } from '../../src/runner/score.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { card, scoreErrors } from '../../src/cli/commands/score.ts'
import { scorePage, scoreSuite } from '../../src/runner/score.ts'

// How `retest score` grades one page from what was counted on it, and a suite from verify's result and its pages: the
// parts, their rounding, and the fix lines.

const url = 'http://127.0.0.1:4173/tasks'

const control = (role: string, name: string, testId: string | null = null, place?: string): Control => ({ role, name, testId, tag: `<${role === 'link' ? 'a' : role === 'textbox' ? 'input' : 'button'} class="${role}-${name || 'icon'}">`, ...(place === undefined ? {} : { place }) })

const clean: PageAudit = {
  url,
  width: 'at 1280 pixels wide',
  controls: [
    control('textbox', 'Task'),
    control('button', 'Add'),
    control('link', 'Home'),
  ],
  pastEdge: [],
  clipped: [],
  broken: [],
  uncaught: [],
  console: [],
  serverErrors: [],
}

function pointsOf(result: ScoreResult): Record<string, number> {
  return Object.fromEntries(result.parts.map(({ id, points }) => [id, points]))
}

describe('retest score grading', () => {
  test('a page with nothing to fix scores 100 with no fix line, and a page with no controls keeps the naming points', () => {
    const result = scorePage(clean)
    assert.deepEqual(result, {
      mode: 'url',
      score: 100,
      parts: [
        { id: 'naming', points: 35, max: 35, facts: '3 of 3 controls named' },
        { id: 'unique', points: 25, max: 25, facts: '3 of 3 named controls unique' },
        { id: 'layout', points: 20, max: 20, facts: '4 of 4 checks clean' },
        { id: 'runtime', points: 20, max: 20, facts: '0 uncaught errors, 0 console errors, 0 answers with a 5xx status' },
      ],
      pages: 1,
      fixes: [],
      exitCode: 0,
    })
    const empty = scorePage({ ...clean, controls: [] })
    assert.equal(empty.score, 100)
    assert.deepEqual(empty.parts.slice(0, 2).map(({ points, facts }) => [points, facts]), [[35, '0 controls'], [25, '0 named controls']])
  })

  test('each part is its clean share of its points, rounded, and the parts add up to the score', () => {
    const result = scorePage({
      ...clean,
      controls: [
        control('button', ''),
        control('button', ' '),
        control('button', '', 'trash'),
        control('button', 'Delete'),
        control('button', 'Delete', 'delete-eggs'),
        control('link', 'Delete'),
        control('checkbox', 'Done'),
      ],
      sideways: 1600,
      broken: ['http://127.0.0.1:4173/logo.png'],
      console: ['boom'],
      serverErrors: ['POST /api/tasks answered 500'],
    })
    // A test id names a control, but only its role and name make it unique: 5 of 7 named (1 by test id), 2 of 4 named controls share one.
    assert.deepEqual(pointsOf(result), { naming: 25, unique: 13, layout: 10, runtime: 7 })
    assert.equal(result.score, 25 + 13 + 10 + 7)
    assert.deepEqual(result.parts.map(({ facts }) => facts), [
      '5 of 7 controls named (1 by test id)',
      '2 of 4 named controls unique',
      'scrolls sideways at 1280 pixels wide and 1 broken image',
      '0 uncaught errors, 1 console error, 1 answer with a 5xx status',
    ])
  })

  test('every lost point is on one fix line, and the lines are ranked by points, five at most', () => {
    const messy: PageAudit = {
      ...clean,
      controls: [
        control('button', ''),
        control('button', ''),
        control('button', 'Delete', null, 'under heading "Milk"'),
        control('button', 'Delete', null, 'under heading "Eggs"'),
        control('checkbox', 'Done'),
      ],
      clipped: ['button'],
      broken: ['http://127.0.0.1:4173/logo.png'],
      console: ['boom'],
    }
    const result = scorePage(messy)
    assert.deepEqual(result.fixes, [
      { points: 17, where: url, what: '2 buttons are named "Delete", under heading "Milk" and under heading "Eggs". Give each a name of its own, such as an aria-label that names its item.' },
      { points: 14, where: url, what: '2 buttons have no name: <button class="button-icon"> and <button class="button-icon">. Give each a name people can read or hear: its text, a label or an aria-label. A data-testid only helps a test find them.' },
      { points: 7, where: url, what: 'The page had 1 console error, first: boom. Fix what logs it.' },
      { points: 5, where: url, what: 'A container cuts off the words of 1 button. Let the text wrap, or shorten it with an ellipsis.' },
      { points: 5, where: url, what: '1 image did not load: http://127.0.0.1:4173/logo.png. Fix each address.' },
    ])
    assert.equal(result.fixes.reduce((sum, fix) => sum + fix.points, 0), 100 - result.score)
    // Three failed runtime checks share 20 lost points as 7, 7 and 6; the cut keeps the five with the most points.
    const worse = scorePage({ ...messy, uncaught: ['TypeError: tasks is undefined'], serverErrors: ['GET /api/tasks answered 503'] })
    assert.deepEqual(worse.fixes.map(({ points }) => points), [17, 14, 7, 7, 6])
    assert.deepEqual(worse.fixes[2], { points: 7, where: url, what: 'The page had 1 uncaught error, first: TypeError: tasks is undefined. Fix the code that throws it.' })
  })

  test('--min-score sets exit code 1 below it, and 0 at it or above', () => {
    assert.equal(scorePage({ ...clean, console: ['boom'] }, 95).exitCode, 1)
    assert.equal(scorePage({ ...clean, console: ['boom'] }, 93).exitCode, 0)
    assert.equal(scorePage(clean, 100).exitCode, 0)
  })
})

// A test as verify reports it, at a line of its own, with mutants of the given outcomes.
function verified(line: number, outcomes: readonly VerifyMutant['outcome'][], extra: Partial<VerifyTest> = {}): VerifyTest {
  const mutants = outcomes.map((outcome, index): VerifyMutant => ({ name: index % 2 === 0 ? 'network-fail' : 'skip-action', outcome, ...(outcome === 'not_applicable' ? {} : { subject: index % 2 === 0 ? 'POST /api/tasks' : "getByRole('button', { name: 'Add' }).click()" }) }))
  return { testId: `t${line}`, name: `test ${line}`, location: { file: 'tests/tasks.retest.ts', line, column: 1 }, baseline: 'passed', mutants, ...extra }
}

const other: PageAudit = { ...clean, url: 'http://127.0.0.1:4173/settings' }

describe('retest score grading of a suite', () => {
  test('strict tests that kill every mutant, on clean pages, score 100 with the app parts at 0.4 of their points', () => {
    const result = scoreSuite([verified(3, ['killed', 'killed']), verified(9, ['not_applicable', 'not_applicable'])], [clean, other])
    assert.deepEqual(result, {
      mode: 'suite',
      score: 100,
      parts: [
        { id: 'strict', points: 25, max: 25, facts: '2 of 2 tests strict' },
        { id: 'kill-rate', points: 35, max: 35, facts: '2 of 2 mutants killed' },
        { id: 'naming', points: 14, max: 14, facts: '6 of 6 controls named' },
        { id: 'unique', points: 10, max: 10, facts: '6 of 6 named controls unique' },
        { id: 'layout', points: 8, max: 8, facts: '8 of 8 checks clean' },
        { id: 'runtime', points: 8, max: 8, facts: '0 uncaught errors, 0 console errors, 0 answers with a 5xx status' },
      ],
      pages: 2,
      fixes: [],
      exitCode: 0,
    })
  })

  test('with no mutant that acted kill-rate is 0 on one line, and a mutant that ended in an error is a line of no points', () => {
    // An outcome this version does not know, as a newer verify may answer, proves nothing either.
    const errored: VerifyMutant = JSON.parse('{ "name": "skip-action", "outcome": "error" }')
    const result = scoreSuite([verified(3, ['not_applicable']), { ...verified(9, ['not_applicable']), mutants: [errored] }], [clean])
    assert.deepEqual(result.parts[1], { id: 'kill-rate', points: 0, max: 35, facts: 'nothing could be proven: no mutant acted, 1 ended in an error' })
    assert.deepEqual(result.fixes, [
      { points: 35, where: 'the suite', what: 'No mutant could act, since no test sends a write request or checks the page after an input step. Add a test that saves something and checks it.' },
      { points: 0, where: 'tests/tasks.retest.ts:9', what: 'The skip-action mutant ended in an error, so it proved nothing. Run retest verify tests/tasks.retest.ts:9 to read why.' },
    ])
    assert.equal(result.score, 65)
  })

  test('the parts round and add up, and every lost point is on a fix line, ranked by points', () => {
    const tests = [
      verified(3, ['killed', 'survived'], { baseline: 'warned', warning: 'stale_check' }),
      verified(9, ['survived', 'killed'], { raw: true }),
      verified(15, ['killed', 'not_applicable']),
      verified(21, [], { baseline: 'failed' }),
    ]
    const unnamed = { ...other, controls: [...clean.controls, control('button', ''), control('button', '')], console: ['boom'] }
    const result = scoreSuite(tests, [clean, unnamed], 58)
    // Strict: 1 of 4 tests, 6.25 rounds to 6 (lost 19 -> 7, 6, 6).
    // Kill-rate: 3 of 5 mutants times 3/4 non-failed tests = 9/20, 35 * 9/20 = 15.75 rounds to 16 (lost 19 -> failed 9, survivors 5 and 5).
    // Line 21 combines strict (6) + kill-rate (9) into one +15 pts fix line.
    // Naming: 2 of the 5 controls of one of two pages have no name, 14 times 0.8 is 11.2. Runtime: 1 of 3 checks on one of two pages, 8 times 5/6 rounds to 7.
    assert.deepEqual(result.parts.map(({ points, facts }) => [points, facts]), [
      [6, '1 of 4 tests strict, 1 failed'],
      [16, '3 of 5 mutants killed, 1 test failed'],
      [11, '6 of 8 controls named'],
      [10, '6 of 6 named controls unique'],
      [8, '8 of 8 checks clean'],
      [7, '0 uncaught errors, 1 console error, 0 answers with a 5xx status'],
    ])
    assert.equal(result.score, 58)
    assert.equal(result.exitCode, 0)
    assert.equal(result.fixes.reduce((sum, fix) => sum + fix.points, 0), 100 - result.score)
    assert.deepEqual(result.fixes.map(({ points, where }) => [points, where]), [
      [15, 'tests/tasks.retest.ts:21'],
      [7, 'tests/tasks.retest.ts:3'],
      [6, 'tests/tasks.retest.ts:9'],
      [5, 'tests/tasks.retest.ts:3'],
      [5, 'tests/tasks.retest.ts:9'],
      [3, other.url],
      [1, other.url],
    ])
    assert.equal(result.fixes[0]?.what, 'The test failed its baseline run, so no mutant could run. Run it with retest run tests/tasks.retest.ts:21 to see why, and fix it.')
    assert.equal(result.fixes[1]?.what, 'The test passed with the warning stale_check. Run it with retest run to read why, and fix it.')
    assert.equal(result.fixes[2]?.what, 'The test uses { raw: true }, so no rule checks its steps. Write them with the test API.')
    assert.deepEqual(result.fixes.slice(3, 5).map(({ what }) => what), [
      'The test still passes when getByRole(\'button\', { name: \'Add\' }).click() sends nothing. Check what this step changes, not what was on screen before it.',
      'The test still passes when POST /api/tasks answers 500. Check what the server kept, such as the record after a reload.',
    ])
    // A survivor whose test checked only toHaveSent gets the advice retest verify prints for it.
    const sentOnly = { ...verified(3, ['survived']), mutants: [{ name: 'network-fail', outcome: 'survived', subject: 'POST /api/tasks', message: "add status to toHaveSent(), so the check waits for the server's answer" } as const] }
    assert.equal(scoreSuite([sentOnly], []).fixes[0]?.what, "The test still passes when POST /api/tasks answers 500. Add status to toHaveSent(), so the check waits for the server's answer.")
    assert.equal(scoreSuite(tests, [clean, unnamed], 59).exitCode, 1)
  })

  test('failing and errored tests lose their share of both strict and kill-rate points', () => {
    // 1 passing honest + 2 failing tests: strict 8/25, kill-rate 12/35, app 40/40 => 60/100 (test honesty 20/60).
    const twoFailed = [
      verified(1, ['killed', 'killed']),
      verified(2, [], { baseline: 'failed' }),
      verified(3, [], { baseline: 'failed' }),
    ]
    const twoFailedResult = scoreSuite(twoFailed, [clean])
    assert.deepEqual(twoFailedResult.parts.slice(0, 2), [
      { id: 'strict', points: 8, max: 25, facts: '1 of 3 tests strict, 2 failed' },
      { id: 'kill-rate', points: 12, max: 35, facts: '2 of 2 mutants killed, 2 tests failed' },
    ])
    assert.equal(twoFailedResult.score, 60)
    assert.equal(twoFailedResult.fixes.length, 2)
    assert.equal(twoFailedResult.fixes.reduce((sum, fix) => sum + fix.points, 0), 40)

    // 1 passing honest + 9 failing tests: strict 3/25, kill-rate 4/35, app 40/40 => 47/100 (test honesty 7/60).
    const mixed = [
      verified(1, ['killed', 'killed']),
      ...Array.from({ length: 8 }, (_, index) => verified(index + 2, [], { baseline: 'failed' })),
      verified(10, [], { baseline: 'error' }),
    ]
    const mixedResult = scoreSuite(mixed, [clean])
    assert.deepEqual(mixedResult.parts.slice(0, 2), [
      { id: 'strict', points: 3, max: 25, facts: '1 of 10 tests strict, 9 failed' },
      { id: 'kill-rate', points: 4, max: 35, facts: '2 of 2 mutants killed, 9 tests failed' },
    ])
    assert.equal(mixedResult.score, 47)
    assert.equal(mixedResult.fixes.length, 9)
    assert.equal(mixedResult.fixes.reduce((sum, fix) => sum + fix.points, 0), 100 - mixedResult.score)
    assert.ok(mixedResult.fixes.some((fix) => fix.where === 'tests/tasks.retest.ts:2' && fix.what === 'The test failed its baseline run, so no mutant could run. Run it with retest run tests/tasks.retest.ts:2 to see why, and fix it.'))
    assert.ok(mixedResult.fixes.some((fix) => fix.where === 'tests/tasks.retest.ts:10' && fix.what === 'The test ended in an error on its baseline run, so no mutant could run. Run it with retest run tests/tasks.retest.ts:10 to see why, and fix it.'))

    // 10/10 failing tests with no graded pages scores 0/100 (strict 0/42, kill-rate 0/58).
    const allFailed = Array.from({ length: 10 }, (_, index) => verified(index + 1, [], { baseline: 'failed' }))
    const zeroResult = scoreSuite(allFailed, [])
    assert.deepEqual(zeroResult.parts, [
      { id: 'strict', points: 0, max: 42, facts: '0 of 10 tests strict, 10 failed' },
      { id: 'kill-rate', points: 0, max: 58, facts: 'nothing could be proven: 10 tests failed' },
    ])
    assert.equal(zeroResult.score, 0)
    assert.equal(zeroResult.fixes.length, 10)
    assert.equal(zeroResult.fixes.reduce((sum, fix) => sum + fix.points, 0), 100)
  })

  test('scoreErrors reports unique baseline failures and file collection failures, ignoring no_assertions', () => {
    assert.deepEqual(scoreErrors(undefined), [])
    const baseline = {
      failure: { class: 'no_assertions', message: 'no assertions' },
      files: [
        { file: 'tests/ok.retest.ts', collection: 'ok', tests: [] },
        { file: 'tests/broken-a.retest.ts', collection: 'failed', failure: { class: 'collection_failed', message: 'Could not load tests/broken-a.retest.ts.' }, tests: [] },
        { file: 'tests/broken-b.retest.ts', collection: 'failed', failure: { class: 'collection_failed', message: 'Could not load tests/broken-a.retest.ts.' }, tests: [] },
        { file: 'tests/broken-c.retest.ts', collection: 'failed', failure: { class: 'collection_failed', message: 'Could not load tests/broken-c.retest.ts.' }, tests: [] },
      ],
    } as unknown as RunResult
    assert.deepEqual(scoreErrors(baseline), [
      'Could not load tests/broken-a.retest.ts.',
      'Could not load tests/broken-c.retest.ts.',
    ])
    assert.deepEqual(scoreErrors({ ...baseline, failure: { class: 'setup_failed', message: 'Server failed to start.' } }), [
      'Server failed to start.',
      'Could not load tests/broken-a.retest.ts.',
      'Could not load tests/broken-c.retest.ts.',
    ])
  })

  test('with no page to grade, as on a phone, the honesty parts alone make the score, still 25 to 35, and the card says why', () => {
    const tests = [verified(3, ['not_applicable', 'killed']), verified(9, ['not_applicable', 'survived'], { raw: true }), verified(15, [], { baseline: 'failed' })]
    const result = scoreSuite(tests, [])
    // Strict: 1 of 3 tests, 42 times 1/3 is 14. Kill-rate: 1 of 2 mutants times 2/3 non-failed tests = 1/3, 58 times 1/3 is 19.33 -> 19 (lost 39: survivor 20, failed 19).
    assert.deepEqual(result.parts, [
      { id: 'strict', points: 14, max: 42, facts: '1 of 3 tests strict, 1 failed' },
      { id: 'kill-rate', points: 19, max: 58, facts: '1 of 2 mutants killed, 1 test failed' },
    ])
    assert.deepEqual([result.score, result.pages], [33, 0])
    assert.equal(result.fixes.reduce((sum, fix) => sum + fix.points, 0), 100 - result.score)
    assert.equal(scoreSuite([verified(3, ['not_applicable', 'killed'])], []).score, 100)
    assert.equal(card(result, false), [
      'retest score: 33 / 100 (test honesty alone)',
      '',
      'Test honesty',
      '  Strict tests    14/42  1 of 3 tests strict, 1 failed',
      '  Mutants killed  19/58  1 of 2 mutants killed, 1 test failed',
      '',
      'App testability was not graded: Retest reads the controls of browser pages and Electron windows only, and no test that passed ended on one.',
      '',
      'Fix next:',
      '  1. (+33 pts) tests/tasks.retest.ts:15: The test failed its baseline run, so no mutant could run. Run it with retest run tests/tasks.retest.ts:15 to see why, and fix it.',
      "  2. (+20 pts) tests/tasks.retest.ts:9: The test still passes when getByRole('button', { name: 'Add' }).click() sends nothing. Check what this step changes, not what was on screen before it.",
      '  3. (+14 pts) tests/tasks.retest.ts:9: The test uses { raw: true }, so no rule checks its steps. Write them with the test API.',
      '',
    ].join('\n'))

    const pw = scoreSuite([verified(15, [], { baseline: 'failed' })], [], undefined, true)
    assert.match(pw.fixes.find((f) => f.where === 'tests/tasks.retest.ts:15')?.what ?? '', /Run it with retest run --playwright tests\/tasks\.retest\.ts:15/)

    const repeated = scorePage({
      ...clean,
      controls: [
        control('button', 'Delete', null, 'under heading "Tasks"'),
        control('button', 'Delete', null, 'under heading "Tasks"'),
        control('searchbox', ''),
        { role: 'link', name: '', testId: null, tag: '<a class="flex flex-col items-start justify-center -mx-2 px-4 py-2 text-sm">' },
      ],
    })
    assert.match(repeated.fixes.find((f) => f.what.includes('Delete'))?.what ?? '', /both under heading "Tasks"\./)
    assert.match(repeated.fixes.find((f) => f.what.includes('search field'))?.what ?? '', /1 search field has no name/)
    assert.match(repeated.fixes.find((f) => f.what.includes('link'))?.what ?? '', /…">\. Give it/)
    const onePtCard = card({ ...cleanResultOnePt(), fixes: [{ points: 1, where: url, what: 'fix one' }] }, false, { url })
    assert.match(onePtCard, /  1\. \(\+1 pt\) fix one\n/)
    assert.ok(!onePtCard.includes(`${url}: fix one`))
  })
})

function cleanResultOnePt(): ScoreResult {
  return { mode: 'url', score: 99, parts: [], pages: 1, fixes: [], exitCode: 0 }
}
