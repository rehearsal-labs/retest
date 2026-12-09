import type { Control } from '../../src/driver/playwright/tree.ts'
import type { PageAudit, ScoreResult } from '../../src/runner/score.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { scorePage } from '../../src/runner/score.ts'

// How `retest score` grades one page from what was counted on it: the parts, their rounding, and the fix lines.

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
    // A test id names a control, but only its role and name make it unique: 5 of 7 named, 2 of 4 named controls share one.
    assert.deepEqual(pointsOf(result), { naming: 25, unique: 13, layout: 10, runtime: 7 })
    assert.equal(result.score, 25 + 13 + 10 + 7)
    assert.deepEqual(result.parts.map(({ facts }) => facts), [
      '5 of 7 controls named',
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
      { points: 14, where: url, what: '2 buttons have no name: <button class="button-icon"> and <button class="button-icon">. Add an aria-label, a label or a data-testid.' },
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
