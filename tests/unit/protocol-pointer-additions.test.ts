import type { CommandResult, PageCommand } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { actionKindSchema, commandResultSchema, describeCommand, pageCommandSchema } from '../../src/protocol/commands.ts'
import { frameOptionsProblem } from '../../src/protocol/frame-options.ts'
import { parse } from '../../src/protocol/schema.ts'
import { clickPointProblem, describePoint } from '../../src/protocol/viewport-point.ts'

// The wire of a double click, a click at a point and the point a pointer action reports, and the options of one frame:
// each optional part is absent when it does not apply, and present only in the one form that says something.

const row = { by: 'testId', value: 'row' } as const

function issuePaths(schema: Parameters<typeof parse>[0], value: unknown): string[] {
  const parsed = parse(schema, value)
  assert.equal(parsed.ok, false, `expected ${JSON.stringify(value)} to be refused`)
  return parsed.ok ? [] : parsed.issues.map((issue) => `${issue.path} ${issue.message}`)
}

function roundTrips(schema: Parameters<typeof parse>[0], value: unknown): void {
  assert.deepEqual(parse(schema, JSON.parse(JSON.stringify(value))), { ok: true, value })
}

describe('a double click on the wire', () => {
  test('a click without a count is one click, as it always was, and a count of 2 is a double click', () => {
    const single: PageCommand = { kind: 'click', locator: row }
    const double: PageCommand = { kind: 'click', locator: row, clickCount: 2 }
    roundTrips(pageCommandSchema, single)
    roundTrips(pageCommandSchema, double)
    assert.deepEqual(Object.keys(single), ['kind', 'locator'], 'one click carries no count')
    assert.equal(describeCommand(single), "getByTestId('row').click()")
    assert.equal(describeCommand(double), "getByTestId('row').dblclick()")
  })

  test('any other count is refused, the count of one click included, since its absence says it', () => {
    assert.deepEqual(issuePaths(pageCommandSchema, { kind: 'click', locator: row, clickCount: 1 }), ['$.clickCount expected 2, received 1'])
    assert.deepEqual(issuePaths(pageCommandSchema, { kind: 'click', locator: row, clickCount: 3 }), ['$.clickCount expected 2, received 3'])
    assert.deepEqual(issuePaths(pageCommandSchema, { kind: 'tap', locator: row, clickCount: 2 }), ['$.clickCount unknown key'], 'a tap is never doubled')
  })
})

describe('a click at a point on the wire', () => {
  test('carries the point in CSS pixels, and a count of 2 only for a double click', () => {
    const once: PageCommand = { kind: 'clickAt', x: 120, y: 48.5 }
    const twice: PageCommand = { kind: 'clickAt', x: 0, y: 0, clickCount: 2 }
    roundTrips(pageCommandSchema, once)
    roundTrips(pageCommandSchema, twice)
    assert.equal(describeCommand(once), 'page.mouse.click(120, 48.5)')
    assert.equal(describeCommand(twice), 'page.mouse.dblclick(0, 0)')
    assert.equal(parse(actionKindSchema, 'clickAt').ok, true, 'it is an action, as its events record it')
  })

  test('a coordinate below 0, or a point with no y, is refused by the schema', () => {
    assert.deepEqual(issuePaths(pageCommandSchema, { kind: 'clickAt', x: -1, y: 20 }), ['$.x expected number >= 0, received -1'])
    assert.deepEqual(issuePaths(pageCommandSchema, { kind: 'clickAt', x: 1 }), ['$.y missing required key'])
    assert.deepEqual(issuePaths(pageCommandSchema, { kind: 'clickAt', x: 1, y: 2, locator: row }), ['$.locator unknown key'], 'a click at a point names no element')
  })

  test('a point that is not finite or is below 0 is refused as usage before the page is asked, naming the point', () => {
    for (const point of [{ x: -1, y: 20 }, { x: 10, y: -0.5 }, { x: Number.NaN, y: 20 }, { x: 10, y: Number.POSITIVE_INFINITY }]) {
      assert.deepEqual(clickPointProblem(point), {
        class: 'usage',
        message: `A click at a point takes x and y in CSS pixels of the viewport, each a finite number of at least 0, received ${describePoint(point)}.`,
        details: { inputSent: false },
      })
    }
    assert.equal(describePoint({ x: Number.NaN, y: 20 }), '(NaN, 20)')
    for (const point of [{ x: 0, y: 0 }, { x: 799.5, y: 1e4 }]) assert.equal(clickPointProblem(point), undefined, JSON.stringify(point))
  })
})

describe('the point a pointer action reports', () => {
  test('a click, a click at a point, a tap and a hover may say where the pointer went, and leave it out where nothing says', () => {
    const point = { x: 160, y: 70 }
    const results: CommandResult[] = [
      { ok: true, kind: 'click', point, page: { url: 'http://app.test/' } },
      { ok: true, kind: 'clickAt', point },
      { ok: true, kind: 'tap', point },
      { ok: true, kind: 'hover', point },
      { ok: true, kind: 'click' },
      { ok: true, kind: 'clickAt' },
    ]
    for (const result of results) roundTrips(commandResultSchema, result)
  })

  test('no other passed command carries a point', () => {
    for (const kind of ['fill', 'press', 'scroll', 'swipe']) {
      assert.deepEqual(issuePaths(commandResultSchema, { ok: true, kind, point: { x: 1, y: 2 } }), ['$.point unknown key'], kind)
    }
    assert.deepEqual(issuePaths(commandResultSchema, { ok: true, kind: 'click', point: { x: 1 } }), ['$.point.y missing required key'])
  })
})

describe('the options of one frame', () => {
  test('none asked for is none taken, and only what was asked is kept', () => {
    assert.deepEqual(frameOptionsProblem({}), { ok: true })
    assert.deepEqual(frameOptionsProblem({ format: 'png' }), { ok: true, options: { format: 'png' } })
    assert.deepEqual(frameOptionsProblem({ quality: 60, maxWidth: 320 }), { ok: true, options: { quality: 60, maxWidth: 320 } }, 'a quality without a format is a JPEG')
    assert.deepEqual(frameOptionsProblem({ format: 'jpeg', quality: 0, maxWidth: 1 }), { ok: true, options: { format: 'jpeg', quality: 0, maxWidth: 1 } })
  })

  test('a quality with a PNG, or past 100, or not whole, and a width below 1, are refused as usage by name', () => {
    assert.deepEqual(frameOptionsProblem({ format: 'png', quality: 50 }), { ok: false, failure: { class: 'usage', message: "A frame's quality is a JPEG's; a PNG takes none." } })
    assert.deepEqual(frameOptionsProblem({ quality: 101 }), { ok: false, failure: { class: 'usage', message: "A frame's quality is a whole number from 0 to 100, received 101." } })
    assert.deepEqual(frameOptionsProblem({ quality: 50.5 }), { ok: false, failure: { class: 'usage', message: 'Frame options are { format?, quality?, maxWidth? }: $.quality expected integer >= 0, received 50.5.' } })
    assert.deepEqual(frameOptionsProblem({ maxWidth: 0 }), { ok: false, failure: { class: 'usage', message: 'Frame options are { format?, quality?, maxWidth? }: $.maxWidth expected integer >= 1, received 0.' } })
    assert.deepEqual(frameOptionsProblem({ format: 'webp' }), { ok: false, failure: { class: 'usage', message: 'Frame options are { format?, quality?, maxWidth? }: $.format expected one of "png", "jpeg", received "webp".' } })
    assert.deepEqual(frameOptionsProblem({ maxHeight: 100 }), { ok: false, failure: { class: 'usage', message: 'Frame options are { format?, quality?, maxWidth? }: $.maxHeight unknown key.' } })
  })
})
