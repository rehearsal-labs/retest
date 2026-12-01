import type { Browser, Page } from 'playwright'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { locateIn } from '../../src/driver/playwright/locators.ts'
import { JoinedPage } from '../support/joined-locators.ts'
import { browserPath } from '../support/test-browser.ts'
import { drivenByPlaywright } from './engines.ts'

// Third review, finding 2: the stand-in the selector fuzz joins with (tests/support/joined-locators.ts) is held to
// Playwright's own client. Each recipe here is built by the driver on a real page of the pinned release, and the
// selector Playwright's client joined (`_selector`) must be the one the stand-in joins, character for character. The
// driver's own check (joined-selector.ts) ran on the real one as it was built. Building a locator asks the browser
// nothing, so one page serves every recipe.

const recipes: readonly LocatorRecipe[] = [
  { by: 'role', role: 'listitem' },
  { by: 'filter', hasText: { pattern: "Ada's task", flags: 'u' }, within: [{ by: 'role', role: 'listitem' }] },
  { by: 'filter', hasText: 'Done', within: [{ by: 'role', role: 'listitem' }, { by: 'filter', hasText: { pattern: "Ada's task", flags: 'u' } }] },
  { by: 'filter', hasText: { pattern: 'Say "hi"', flags: 'v' }, within: [{ by: 'css', selector: 'ul > li' }] },
  { by: 'filter', hasNotText: { pattern: 'Run `make`', flags: 'u' }, visible: true, within: [{ by: 'xpath', selector: '//li[@title="a >> b"]' }] },
  { by: 'text', text: { pattern: 'a >> b', flags: 'v' }, within: [{ by: 'css', selector: '[title="a >> b"]' }] },
  { by: 'role', role: 'button', name: { pattern: "it's", flags: 'iu' }, description: 'Charges your card' },
  { by: 'role', role: 'heading', name: "Ada's task", exact: false, level: 2 },
  { by: 'label', text: { pattern: "[\\x27'\"`]", flags: 'v' } },
  { by: 'placeholder', text: "Ada's task" },
  { by: 'altText', text: { pattern: '"logo"', flags: 'u' } },
  { by: 'title', text: 'a >> b' },
  { by: 'testId', value: { pattern: "^task-'", flags: 'u' } },
  { by: 'testId', value: "it's", attribute: 'data-test' },
  { by: 'testId', value: { pattern: 'a>>b', flags: 'v' }, attribute: 'data-cy' },
  { by: 'filter', has: [{ by: 'role', role: 'button', name: { pattern: "Ada's", flags: 'u' } }], hasNot: [{ by: 'css', selector: 'del' }], within: [{ by: 'role', role: 'listitem' }] },
  { by: 'and', locator: [{ by: 'title', text: { pattern: "Ada's", flags: 'u' } }], within: [{ by: 'role', role: 'button' }] },
  { by: 'or', locator: [{ by: 'text', text: 'Say "hi"' }], pick: 'first', within: [{ by: 'role', role: 'button' }] },
  { by: 'pick', pick: 1, within: [{ by: 'css', selector: 'li', pick: 'first' }] },
  { by: 'text', text: { pattern: "Ada's", flags: 'u' }, frame: [{ by: 'css', selector: 'iframe[title="Card"]' }, { by: 'testId', value: "it's" }] },
  { by: 'filter', hasText: 'milk', dialect: 'playwright', within: [{ by: 'role', role: 'listitem' }] },
  { by: 'filter', hasText: '', dialect: 'playwright', visible: false, within: [{ by: 'role', role: 'listitem' }] },
]

const playwright = drivenByPlaywright()
let browser: Browser | undefined
let page: Page | undefined

before(async () => {
  if (!playwright) return
  const library = await import('playwright')
  browser = await library.chromium.launch({ executablePath: browserPath(), headless: true })
  page = await browser.newPage()
})

after(async () => {
  await browser?.close()
})

test("the stand-in joins each recipe's selector as Playwright's own client joins it", { skip: playwright ? false : 'this is about the Playwright driver, and runs with RETEST_DRIVER=playwright' }, () => {
  assert.ok(page !== undefined)
  const standIn = new JoinedPage()
  for (const recipe of recipes) {
    const real = locateIn(page, recipe)
    const joined = locateIn(standIn, recipe)
    assert.ok(real.ok && joined.ok, JSON.stringify(recipe))
    const selector: unknown = Reflect.get(real.locator, '_selector')
    assert.equal(selector, joined.locator._selector, JSON.stringify(recipe))
  }
})
