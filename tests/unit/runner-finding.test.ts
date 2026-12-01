import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { retestChromiumCapabilities } from '../../src/browser/capabilities.ts'
import { declareDriver } from '../../src/driver/capabilities.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { scriptedTest } from '../support/scripted-process.ts'

// The runner's part of phase D's finders (lane D1): a page whose driver did not declare `locatorForms` is never sent a
// locator that uses one of its forms, for an action or a look, and is refused with the one error (lane C1); and the text
// the new forms match is read by the guard that keeps a secret's value from reaching the page (R1).

// A fake page whose driver declares what Retest's own Chromium driver does, and every locator form.
const finds = { capabilities: declareDriver({ driver: 'playwright', drives: 'chromium', who: 'The fake browser' }, [...retestChromiumCapabilities.capabilities, 'locatorForms']) }

const listitem = { by: 'role', role: 'listitem' } as const
const newer: [string, LocatorRecipe][] = [
  ['XPath', { by: 'xpath', selector: '//li' }],
  ['getByAltText()', { by: 'altText', text: 'Logo' }],
  ['getByTitle()', { by: 'title', text: 'Close' }],
  ["getByRole()'s level", { by: 'role', role: 'heading', level: 2 }],
  ['filter()', { by: 'filter', hasText: 'Milk', within: [listitem] }],
  ['and()', { by: 'and', locator: [{ by: 'title', text: 'Join' }], within: [{ by: 'role', role: 'button' }] }],
  ['or()', { by: 'or', locator: [{ by: 'text', text: 'Empty' }], within: [{ by: 'role', role: 'button' }] }],
  ['nth(1) after another choice', { by: 'pick', pick: 1, within: [{ by: 'css', selector: 'li', pick: 'first' }] }],
  ['a RegExp in getByTestId()', { by: 'testId', value: { pattern: '^task-', flags: '' } }],
  ['testIdAttribute', { by: 'testId', value: 'save', attribute: 'data-test' }],
]

describe("a locator form Retest's own drivers do not find", () => {
  test('is refused by name before the page is asked, for a look and an action, and nothing is sent', async () => {
    const run = await scriptedTest()
    await run.command(1, { kind: 'goto', url: '/tasks' })
    let id = 2
    for (const [member, locator] of newer) {
      const look = await run.command(id++, { kind: 'observe', locator })
      const click = await run.command(id++, { kind: 'click', locator })
      for (const answer of [look, click]) {
        assert.ok(!answer.ok, member)
        assert.equal(answer.failure.class, 'unsupported', member)
        assert.equal(answer.failure.message, `Not supported: locatorForms\nThe fake browser cannot find with ${member}.\nRun this test on the Playwright driver: set RETEST_DRIVER=playwright.`)
        assert.deepEqual(answer.failure.details, { finder: member, capability: 'locatorForms', driver: 'retest', drives: 'chromium', inputSent: false })
      }
    }
    await run.finish()
    assert.deepEqual(run.page.browser.commands.map((command) => command.kind), ['goto'], 'no newer form reached the page')
  })

  test('reaches a page whose driver declares locatorForms', async () => {
    const run = await scriptedTest({ fake: finds })
    await run.command(1, { kind: 'goto', url: '/tasks' })
    let id = 2
    for (const [, locator] of newer) await run.command(id++, { kind: 'observe', locator })
    await run.finish()
    assert.deepEqual(
      run.page.browser.commands.filter((command) => command.kind === 'observe').map((command) => ('locator' in command ? command.locator : undefined)),
      newer.map(([, locator]) => locator),
    )
  })
})

// C-004: the runner writes the config's test id attribute into every test id step of a command to a web page, so its
// own checks, its records and the driver read the same attribute; Retest's own drivers refuse it with the one error.
describe("the config's test id attribute", () => {
  test('is written into each test id step of a look, held locators and choices included, before the page is asked', async () => {
    const run = await scriptedTest({ fake: finds, testIdAttribute: 'data-test' })
    await run.command(1, { kind: 'goto', url: '/tasks' })
    await run.command(2, { kind: 'observe', locator: { by: 'role', role: 'button', within: [{ by: 'testId', value: 'tasks' }] } })
    await run.command(3, { kind: 'observe', locator: { by: 'filter', has: [{ by: 'testId', value: { pattern: '^remove', flags: '' } }], within: [listitem] } })
    await run.finish()
    assert.deepEqual(
      run.page.browser.commands.filter((command) => command.kind === 'observe').map((command) => ('locator' in command ? command.locator : undefined)),
      [
        { by: 'role', role: 'button', within: [{ by: 'testId', value: 'tasks', attribute: 'data-test' }] },
        { by: 'filter', has: [{ by: 'testId', value: { pattern: '^remove', flags: '' }, attribute: 'data-test' }], within: [listitem] },
      ],
    )
  })

  test("is refused by name on Retest's own drivers, where a test id is data-testid, and nothing is sent", async () => {
    const run = await scriptedTest({ testIdAttribute: 'data-cy' })
    await run.command(1, { kind: 'goto', url: '/tasks' })
    const look = await run.command(2, { kind: 'observe', locator: { by: 'testId', value: 'save' } })
    await run.finish()
    assert.ok(!look.ok)
    assert.equal(look.failure.message, 'Not supported: locatorForms\nThe fake browser cannot find with testIdAttribute.\nRun this test on the Playwright driver: set RETEST_DRIVER=playwright.')
    assert.deepEqual(run.page.browser.commands.map((command) => command.kind), ['goto'])
  })
})

// Phase review, finding 1: a recipe made outside the test process, as the session door or a hand-written recipe makes
// one, is checked by the runner as the test process checks it, so the same string is refused the same way on every path.
describe('a CSS step Playwright would read as more than CSS', () => {
  test('is refused by name in the runner before the page is asked, on either kind of page', async () => {
    for (const fake of [{}, finds]) {
      const run = await scriptedTest({ fake })
      await run.command(1, { kind: 'goto', url: '/tasks' })
      const answers = []
      let id = 2
      for (const selector of ['_react=Checkout', '*retest-look=n', 'p:has-text("Saved")', 'button>>text=saved', '"Saved"', 'li:visible']) {
        answers.push([selector, await run.command(id++, { kind: 'observe', locator: { by: 'css', selector } })] as const)
      }
      answers.push(['xpath', await run.command(id++, { kind: 'observe', locator: { by: 'xpath', selector: '//p>>retest-look=n' } })] as const)
      await run.finish()
      for (const [selector, answer] of answers) {
        assert.ok(!answer.ok, selector)
        assert.equal(answer.failure.class, 'usage', selector)
        // Playwright's text forms match part of a text, so R9 refuses them in its form (lane C4).
        const partial = selector.includes(':has-text') || selector === '"Saved"'
        assert.match(answer.failure.message, partial ? /^Refused: R9 whole-text\nlocator\(\) takes a CSS or XPath selector, received / : /^locator\(\) takes a CSS or XPath selector, received /, selector)
        assert.equal(answer.failure.details?.['rule'], partial ? 'R9' : undefined, selector)
      }
      assert.deepEqual(run.page.browser.commands.map((command) => command.kind), ['goto'], 'no such string reached the page')
    }
  })
})

describe("a secret's value in a newer locator form", () => {
  test('is refused as usage before the page is asked, wherever the form holds it, and never quoted', async () => {
    const redactor = new Redactor()
    redactor.learn('password', 'hunter2-7391')
    const run = await scriptedTest({ redactor, fake: finds })
    await run.command(1, { kind: 'goto', url: '/tasks' })
    const held: LocatorRecipe[] = [
      { by: 'filter', hasText: 'hunter2-7391', within: [listitem] },
      { by: 'filter', hasNotText: 'hunter2-7391', within: [listitem] },
      { by: 'altText', text: 'hunter2-7391' },
      { by: 'title', text: ' hunter2-7391 ' },
      { by: 'role', role: 'button', description: 'hunter2-7391' },
      { by: 'xpath', selector: 'hunter2-7391' },
      { by: 'filter', has: [{ by: 'text', text: 'hunter2-7391' }], within: [listitem] },
      { by: 'and', locator: [{ by: 'title', text: 'hunter2-7391' }], within: [{ by: 'role', role: 'button' }] },
    ]
    let id = 2
    const answers = []
    for (const locator of held) answers.push(await run.command(id++, { kind: 'observe', locator }))
    await run.finish()
    for (const [index, answer] of answers.entries()) {
      assert.ok(!answer.ok, JSON.stringify(held[index]))
      assert.equal(answer.failure.class, 'usage', JSON.stringify(held[index]))
      assert.match(answer.failure.message, /holds the value of a secret/)
      assert.ok(!answer.failure.message.includes('unter2'), answer.failure.message)
    }
    assert.deepEqual(run.page.browser.commands.map((command) => command.kind), ['goto'])
  })
})
