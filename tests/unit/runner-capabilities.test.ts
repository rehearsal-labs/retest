import type { OwnedPage } from '../../src/browser/contract.ts'
import type { Capability } from '../../src/driver/capabilities.ts'
import type { CommandResult, PageCommand } from '../../src/protocol/commands.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { capabilityNames, declareDriver } from '../../src/driver/capabilities.ts'
import { scriptedTest } from '../support/scripted-process.ts'

// The runner reads what a page's driver declares before it calls (SURFACE.md part 5): a command whose capability is not
// declared never reaches the page and fails with the one error, and a page's answer outside the closed list ends the
// test as Retest's own failure.

const save: LocatorRecipe = { by: 'testId', value: 'save-task' }
const declaresNothing = declareDriver({ driver: 'playwright', drives: 'chromium', who: 'The bare driver' }, [])

// Each command, and the capability it needs.
const commands: readonly (readonly [PageCommand, Capability])[] = [
  [{ kind: 'goto', url: '/tasks' }, 'navigate'],
  [{ kind: 'reload' }, 'navigate'],
  [{ kind: 'goBack' }, 'navigate'],
  [{ kind: 'click', locator: save }, 'click'],
  [{ kind: 'tap', locator: save }, 'tap'],
  [{ kind: 'hover', locator: save }, 'hover'],
  [{ kind: 'fill', locator: save, value: 'Ada' }, 'fill'],
  [{ kind: 'press', locator: save, key: 'Enter' }, 'press'],
  [{ kind: 'select', locator: save, choices: [{ label: 'Canada' }] }, 'selectOption'],
  [{ kind: 'check', locator: save }, 'check'],
  [{ kind: 'uncheck', locator: save }, 'check'],
  [{ kind: 'scroll', x: 0, y: 60 }, 'scroll'],
  [{ kind: 'dragTo', locator: save, target: { by: 'testId', value: 'done' } }, 'dragTo'],
  [{ kind: 'swipe', direction: 'up' }, 'swipe'],
  [{ kind: 'nativeKeyboard', operation: 'dismiss' }, 'keyboard'],
  [{ kind: 'nativeAlert', operation: 'accept', button: 'OK' }, 'alerts'],
  [{ kind: 'observePage' }, 'address'],
  [{ kind: 'observeLayout' }, 'layout'],
  [{ kind: 'observeScreenshot', name: 'save', locator: save }, 'elementPicture'],
]

test('a command whose capability the driver did not declare fails with the one error, and never reaches the driver', async () => {
  const scripted = await scriptedTest({ fake: { capabilities: declaresNothing } })
  for (const [index, [command, capability]] of commands.entries()) {
    const answer = await scripted.command(index + 1, command)
    assert.ok(!answer.ok, command.kind)
    assert.equal(answer.failure.class, 'unsupported', command.kind)
    assert.match(answer.failure.message, new RegExp(`^Not supported: ${capability}\\nThe bare driver cannot `), command.kind)
    assert.deepEqual(answer.failure.details, { capability, driver: 'playwright', drives: 'chromium', inputSent: false }, command.kind)
  }
  assert.deepEqual(scripted.page.browser.commands, [], 'no command reached the page')
  assert.deepEqual(scripted.page.commandTokens, [])
  const observed = (await scripted.finish()).observed ?? []
  assert.ok(observed.length > 0)
  assert.ok(observed.every((problem) => problem.class === 'unsupported'))
})

test('a locator inside a frame needs frames, and a secret needs secretFill, beside the action', async () => {
  const declared = declareDriver({ driver: 'playwright', drives: 'chromium', who: 'The frameless driver' }, capabilityNames.filter((capability) => capability !== 'frames' && capability !== 'secretFill'))
  const scripted = await scriptedTest({ fake: { capabilities: declared } })
  const framed = await scripted.command(1, { kind: 'click', locator: { ...save, frame: [{ by: 'css', selector: 'iframe' }] } })
  assert.equal(framed.ok ? undefined : framed.failure.details?.['capability'], 'frames')
  const secret = await scripted.command(2, { kind: 'fill', locator: save, value: { secret: 'password' } })
  assert.equal(secret.ok ? undefined : secret.failure.details?.['capability'], 'secretFill')
  assert.deepEqual(scripted.page.browser.commands, [])
  const clicked = await scripted.command(3, { kind: 'click', locator: save })
  assert.equal(clicked.ok, true, JSON.stringify(clicked))
  assert.equal(scripted.page.browser.commands.length, 1, 'a declared command reaches the page')
  await scripted.finish()
})

// What a page at fault answers a click: [why, the answer].
const faults: readonly (readonly [string, CommandResult])[] = [
  ['a check fails in the driver', { ok: false, failure: { class: 'check_failed', message: 'The page says no.' } }],
  ['the test errs in the driver', { ok: false, failure: { class: 'test_error', message: 'Something threw.' } }],
  ['it set something up mid-action', { ok: false, failure: { class: 'setup_failed', message: 'Could not set up a frame.' } }],
  ['it answers another command', { ok: true, kind: 'fill' }],
]

for (const [why, answer] of faults) {
  test(`an answer outside the closed list is a fault of the driver, and the test ends as Retest's own: ${why}`, async () => {
    const scripted = await scriptedTest({ fake: { answer: (command) => (command.kind === 'click' ? answer : undefined) } })
    const clicked = await scripted.command(1, { kind: 'click', locator: save })
    assert.ok(!clicked.ok)
    assert.equal(clicked.failure.class, 'outcome_unknown')
    assert.match(clicked.failure.message, /^Retest cannot tell what happened to getByTestId\('save-task'\)\.click\(\): the fake browser answered .*which is not an answer a driver may give\. This is a fault of Retest, not of the app\.$/)
    assert.equal(clicked.failure.details?.['driverFault'], true)
    assert.equal(clicked.failure.details?.['answered'], answer.ok ? answer.kind : answer.failure.class)
    const observed = (await scripted.finish()).observed ?? []
    assert.deepEqual(observed.map((problem) => problem.class), ['outcome_unknown'])
  })
}

// Review finding 12: a page whose `setViewportSize` answers `answer`; every other member is the fake page's own.
function resizingTo(answer: CommandResult): (page: OwnedPage) => OwnedPage {
  return (page) =>
    new Proxy(page, {
      get: (target, key) => {
        if (key === 'setViewportSize') return async () => answer
        const value: unknown = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
}

test("setViewportSize's answer is read on the closed list: one that says another command was done is a fault of the driver", async () => {
  const scripted = await scriptedTest({ wrap: resizingTo({ ok: true, kind: 'click' }) })
  const resized = await scripted.command(1, { kind: 'setViewportSize', width: 412, height: 915 })
  assert.ok(!resized.ok)
  assert.equal(resized.failure.class, 'outcome_unknown')
  assert.deepEqual([resized.failure.details?.['driverFault'], resized.failure.details?.['answered']], [true, 'click'])
  const observed = (await scripted.finish()).observed ?? []
  assert.deepEqual(observed.map((problem) => problem.class), ['outcome_unknown'])
})

test("setViewportSize's answer on the closed list is kept as the driver gave it", async () => {
  const scripted = await scriptedTest({ wrap: resizingTo({ ok: true, kind: 'setViewportSize' }) })
  assert.deepEqual(await scripted.command(1, { kind: 'setViewportSize', width: 412, height: 915 }), { ok: true, kind: 'setViewportSize' })
  await scripted.finish()
})

test('an answer on the closed list is kept as the driver gave it', async () => {
  const covered: CommandResult = { ok: false, failure: { class: 'not_actionable', message: 'Something covers it.', details: { inputSent: false } } }
  const scripted = await scriptedTest({ fake: { answer: (command) => (command.kind === 'click' ? covered : undefined) } })
  assert.deepEqual(await scripted.command(1, { kind: 'click', locator: save }), covered)
  await scripted.finish()
})
