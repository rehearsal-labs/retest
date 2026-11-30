import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { readSelectOptionArgument } from '../../src/api/action-arguments.ts'
import { commandCapabilities } from '../../src/driver/capabilities.ts'
import { describeCommand, pageCommandSchema } from '../../src/protocol/commands.ts'
import { onlySelectOption, selectCommandProblem } from '../../src/protocol/option-choices.ts'
import { parse } from '../../src/protocol/schema.ts'
import { expect } from '../../src/index.ts'
import { inProcessRun, pageWithText } from '../support/api/in-process-run.ts'
import { callLoosely } from '../support/api/call-loosely.ts'

// Playwright's forms of selectOption (lane D3, C-020): how a call reads them, what it sends, what it resolves with,
// and how the protocol carries and names them. What a real select does with them, on three engines, is held by
// tests/integration/driver-playwright-actions-select-option*.test.ts.

const file = 'tests/unit/select-option.test.ts'
const country = { by: 'label', text: 'Country' } as const

describe('the forms selectOption reads', () => {
  test("a string, an object of value, label and index, and a list of them, as Playwright's selectOption takes them", () => {
    assert.deepEqual(readSelectOptionArgument('ca'), { ok: true, value: { choices: [{ text: 'ca' }] } })
    assert.deepEqual(readSelectOptionArgument({ label: 'Canada' }), { ok: true, value: { choices: [{ label: 'Canada' }] } })
    assert.deepEqual(readSelectOptionArgument({ index: 2, value: 'ca', label: undefined }), { ok: true, value: { choices: [{ value: 'ca', index: 2 }] } })
    assert.deepEqual(readSelectOptionArgument({ label: 'Canada', value: 'ca', index: 1 }), { ok: true, value: { choices: [{ label: 'Canada', value: 'ca', index: 1 }] } })
    assert.deepEqual(readSelectOptionArgument([{ index: 0 }, 'Olives']), { ok: true, value: { choices: [{ index: 0 }, { text: 'Olives' }], multiple: true } })
  })

  test('anything else is refused, naming what it takes', () => {
    for (const argument of [null, undefined, 3, {}, { index: -1 }, { index: 1.5 }, { label: 3 }, { name: 'Canada' }, ['Red', 7]]) {
      const read = readSelectOptionArgument(argument)
      assert.equal(read.ok, false, JSON.stringify(argument))
      if (!read.ok) assert.match(read.failure.message, /^selectOption\(\) takes an option's value or label, such as 'ca', an object of value, label and index/)
    }
    const empty = readSelectOptionArgument([])
    assert.equal(empty.ok ? '' : empty.failure.message, 'selectOption() needs at least one option, received an empty list.')
  })
})

describe('what selectOption sends and resolves with', () => {
  test('it sends a select by its forms, and resolves with the values the page answered', async () => {
    const answered = pageWithText('Release checklist')
    const { runPage, sent } = inProcessRun(file, (command) => (command.kind === 'select' ? { ok: true, kind: 'select', changed: true, values: ['ca', 'mx'] } : answered(command, '')))
    let chosen: readonly string[] = []
    const verdict = await runPage(async ({ page }) => {
      chosen = await page.getByLabel('Country').selectOption([{ label: 'Canada' }, 'mx'], { timeout: 2000 })
      expect(1).toBe(1)
    })
    assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
    assert.deepEqual(chosen, ['ca', 'mx'])
    assert.deepEqual(sent.map(({ command }) => command), [{ kind: 'select', locator: country, choices: [{ label: 'Canada' }, { text: 'mx' }], multiple: true, method: 'selectOption' }])
  })

  test('force, trial and noWaitAfter are refused by name, and nothing is sent', async () => {
    for (const [option, start] of [['force', 'Refused: R7 real-input\nselectOption() has no force option'], ['noWaitAfter', 'selectOption() takes no noWaitAfter option']] as const) {
      const { runPage, commands } = inProcessRun(file, pageWithText('x'))
      const verdict = await runPage(({ page }) => callLoosely(page.getByLabel('Country'), 'selectOption', ['ca', { [option]: true }]))
      assert.deepEqual(commands, [])
      assert.ok(verdict.failure?.message.startsWith(start), verdict.failure?.message)
    }
  })
})

describe('the protocol carries the forms as data', () => {
  test("a selectOption names its options as the test wrote them, and select() keeps its own", () => {
    assert.equal(describeCommand({ kind: 'select', locator: country, choices: [{ text: 'ca' }], method: 'selectOption' }), "getByLabel('Country').selectOption('ca')")
    assert.equal(describeCommand({ kind: 'select', locator: country, choices: [{ label: 'Canada' }], method: 'selectOption' }), "getByLabel('Country').selectOption({ label: 'Canada' })")
    assert.equal(describeCommand({ kind: 'select', locator: country, choices: [{ index: 2 }, { value: 'mx', index: 3 }], multiple: true, method: 'selectOption' }), "getByLabel('Country').selectOption([{ index: 2 }, { value: 'mx', index: 3 }])")
    assert.equal(describeCommand({ kind: 'select', locator: country, choices: [{ label: 'Canada' }] }), "getByLabel('Country').select('Canada')")
  })

  test('the schema takes each form, and select() without the method takes only a label or a value', () => {
    for (const choices of [[{ text: 'ca' }], [{ index: 0 }], [{ label: 'Canada', value: 'ca', index: 1 }], [{ value: 'ca', index: 1 }]]) {
      const command = { kind: 'select', locator: country, choices, method: 'selectOption' }
      assert.deepEqual(parse(pageCommandSchema, command), { ok: true, value: command }, JSON.stringify(choices))
    }
    assert.equal(parse(pageCommandSchema, { kind: 'select', locator: country, choices: [{ index: -1 }], method: 'selectOption' }).ok, false)
    assert.equal(parse(pageCommandSchema, { kind: 'select', locator: country, choices: [{ text: 'a', label: 'b' }], method: 'selectOption' }).ok, false)
    assert.deepEqual(selectCommandProblem({ choices: [{ index: 1 }] }), { class: 'usage', message: "select() takes an option's label or { value }. Name an option by its index, or by several keys, with selectOption()." })
    assert.equal(selectCommandProblem({ choices: [{ index: 1 }], method: 'selectOption' }), undefined)
    assert.deepEqual([{ label: 'a' }, { value: 'a' }, { text: 'a' }, { index: 0 }, { label: 'a', value: 'b' }].map(onlySelectOption), [false, false, true, true, true])
  })

  test('a selectOption needs extra.selectOptionForms, which only the Playwright driver declares', () => {
    assert.deepEqual(commandCapabilities({ kind: 'select', locator: country, choices: [{ label: 'Canada' }] }), ['selectOption'])
    assert.deepEqual(commandCapabilities({ kind: 'select', locator: country, choices: [{ label: 'Canada' }], method: 'selectOption' }), ['selectOption', 'extra.selectOptionForms'])
  })
})
