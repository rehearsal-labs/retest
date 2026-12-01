import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { commandCapabilities } from '../../src/driver/capabilities.ts'
import { playwrightCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { describeCommand, pageCommandSchema } from '../../src/protocol/commands.ts'
import { parse } from '../../src/protocol/schema.ts'
import { expect } from '../../src/index.ts'
import { callLoosely } from '../support/api/call-loosely.ts'
import { inProcessRun, pageWithText } from '../support/api/in-process-run.ts'
import { scriptedTest } from '../support/scripted-process.ts'

// Lane D3 (C-018): setChecked(checked) ticks or unticks as check() and uncheck() do, with their options, through the
// same guard and read-back on the Playwright driver. It is a member of its own, which Retest's own drivers refuse by name.

const file = 'tests/unit/set-checked.test.ts'
const box = { by: 'label', text: 'Newsletter' } as const

describe('setChecked', () => {
  test('sends a check for true and an uncheck for false, saying setChecked, with the position check takes', async () => {
    const { runPage, sent } = inProcessRun(file, pageWithText('x'))
    const verdict = await runPage(async ({ page }) => {
      await page.getByLabel('Newsletter').setChecked(true)
      await page.getByLabel('Newsletter').setChecked(false, { position: { x: 2, y: 3 }, timeout: 500 })
      expect(1).toBe(1)
    })
    assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
    assert.deepEqual(sent.map(({ command }) => command), [
      { kind: 'check', locator: box, method: 'setChecked' },
      { kind: 'uncheck', locator: box, position: { x: 2, y: 3 }, method: 'setChecked' },
    ])
  })

  test('anything but true or false, and an option check does not take, is refused at the call', async () => {
    for (const [args, message] of [
      [['yes'], "setChecked() takes true or false, received 'yes'."],
      [[true, { modifiers: ['Shift'] }], 'Unknown setChecked() option "modifiers". Its options are position and timeout.'],
    ] as const) {
      const { runPage, commands } = inProcessRun(file, pageWithText('x'))
      const verdict = await runPage(({ page }) => callLoosely(page.getByLabel('Newsletter'), 'setChecked', args))
      assert.deepEqual(commands, [])
      assert.equal(verdict.failure?.message, message)
    }
  })

  test('names itself as the test wrote it, and needs extra.setChecked, which only the Playwright driver declares', () => {
    assert.equal(describeCommand({ kind: 'check', locator: box, method: 'setChecked' }), "getByLabel('Newsletter').setChecked(true)")
    assert.equal(describeCommand({ kind: 'uncheck', locator: box, position: { x: 2, y: 3 }, method: 'setChecked' }), "getByLabel('Newsletter').setChecked(false, { position: { x: 2, y: 3 } })")
    assert.equal(describeCommand({ kind: 'check', locator: box }), "getByLabel('Newsletter').check()")
    assert.deepEqual(commandCapabilities({ kind: 'uncheck', locator: box, method: 'setChecked' }), ['check', 'extra.setChecked'])
    assert.ok(playwrightCapabilities('webkit', 'linux').capabilities.has('extra.setChecked'))
    assert.equal(parse(pageCommandSchema, { kind: 'check', locator: box, method: 'setChecked' }).ok, true)
    assert.equal(parse(pageCommandSchema, { kind: 'check', locator: box, method: 'set' }).ok, false)
  })

  test("Retest's own drivers refuse it by name before the page sees it, and the record says setChecked", async () => {
    const run = await scriptedTest()
    const refused = await run.command(1, { kind: 'check', locator: { by: 'testId', value: 'remember-me' }, method: 'setChecked' })
    await run.finish()
    assert.deepEqual(refused.ok ? undefined : [refused.failure.class, refused.failure.details?.['capability'], refused.failure.message.split('\n')[1]], [
      'unsupported',
      'extra.setChecked',
      'The fake browser cannot tick or untick with setChecked().',
    ])
    assert.deepEqual(run.page.ticked, [])
  })
})
