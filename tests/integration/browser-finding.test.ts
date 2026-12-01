import type { TestContext } from 'node:test'
import type { TestResult } from '../../src/protocol/result.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FINDING_FRAME, FINDING_PAGE, TEST_ID_PAGE } from '../../fixtures/task-app/finding-page.ts'
import { servePages } from './browser-harness.ts'
import { configSource, eventsOf, resultOf, runProject, writeProject } from './cli-harness.ts'
import { engineExpectations } from './engine-expectations.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

// The finders of phase D (lane D1: SURFACE C-002, C-004, C-005, C-006, C-007, C-008 and C-036), through test files run by the command
// line on the engine under test, against `fixtures/task-app/finding-page.ts`. Each test proves its finder through looks
// and checks. Text matches whole and case-sensitive unless the test says otherwise (R9), so each check sits beside a near
// miss a looser match would count. On the Playwright driver every test passes. On Retest's own drivers each new member
// fails at once with the one error for a capability a driver lacks (`locatorForms`, lane C1), naming it, and sends nothing; frameLocator() is the name of frame(locator()), so it
// passes wherever Retest's own driver looks inside frames, Chrome and Chromium, and is left out on its Firefox and WebKit,
// which look inside none (guide, Limits).

const engineCase = engineExpectations('browser-finding')
const playwright = drivenByPlaywright()
const framesLooked = playwright || engineUnderTest().name === 'chromium'

/**
 * One test of the file: its name, its body, and the member that fails it first on Retest's own drivers; or, for a test
 * every driver refuses at the call, the words its refusal says.
 */
type Case = { readonly name: string; readonly body: string; readonly member?: string; readonly refused?: RegExp; readonly fails?: true }

const cases: readonly Case[] = [
  {
    name: 'getByRole asks for a level and for states (C-002)',
    member: "getByRole()'s level",
    body: `  await expect(page.getByRole('heading', { level: 2 })).toHaveText('Level two')
  await expect(page.getByRole('heading', { level: 3 })).toHaveText('Level three')
  await expect(page.getByRole('checkbox', { checked: true })).toHaveCount(1)
  await expect(page.getByRole('checkbox', { name: 'Remember me', checked: true })).toBeChecked()
  await expect(page.getByRole('checkbox', { name: 'Newsletter', checked: false })).toHaveCount(1)
  await expect(page.getByRole('button', { pressed: true })).toHaveText('Bold')
  await expect(page.getByRole('button', { expanded: true })).toHaveText('Menu')
  await expect(page.getByRole('button', { expanded: false })).toHaveText('More')
  await expect(page.getByRole('button', { name: 'Send' })).toHaveCount(2)
  await expect(page.getByRole('button', { name: 'Send', disabled: true })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Send', disabled: false })).toBeEnabled()
  await expect(page.getByRole('tab', { selected: true })).toHaveText('One')
  await expect(page.getByRole('button', { name: 'Hidden action' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Hidden action', includeHidden: true })).toHaveCount(1)`,
  },
  {
    name: 'getByRole matches a description whole and case-sensitive unless exact is false (C-002, R9)',
    member: "getByRole()'s description",
    body: `  await expect(page.getByRole('button', { description: 'Charges your card' })).toHaveText('Pay')
  await expect(page.getByRole('button', { description: 'Charges' })).toHaveCount(0)
  await expect(page.getByRole('button', { description: 'charges your card' })).toHaveCount(0)
  await expect(page.getByRole('button', { description: 'charges your card', exact: false })).toHaveText(['Pay', 'Refund'])
  await expect(page.getByRole('button', { description: /again$/ })).toHaveText('Refund')
  await expect(page.getByRole('button', { name: /^pay$/i, description: 'Charges your card' })).toHaveCount(1)`,
  },
  {
    name: 'getByAltText and getByTitle read the attribute whole, case and all, unless exact is false (C-007, R9)',
    member: 'getByAltText()',
    body: `  await expect(page.getByAltText('Company logo')).toHaveCount(2)
  await expect(page.getByAltText('Company')).toHaveCount(0)
  await expect(page.getByAltText('company LOGO', { exact: false })).toHaveCount(4)
  await expect(page.getByAltText(/mark$/)).toHaveCount(1)
  await expect(page.getByAltText('Company logo').first()).toBeVisible()
  await expect(page.getByTitle('Close panel')).toHaveText('×')
  await expect(page.getByTitle('Close')).toHaveCount(0)
  await expect(page.getByTitle('close PANEL', { exact: false })).toHaveCount(3)
  await expect(page.getByTitle(/now$/)).toHaveText('⨯')`,
  },
  {
    name: 'XPath finds from the page, and from each element a locator keeps (C-006)',
    member: 'XPath',
    body: `  await expect(page.locator('//ul[@aria-label="Groceries"]/li')).toHaveCount(6)
  await expect(page.locator('xpath=//ul[@aria-label="Groceries"]/li[1]')).toHaveText('Milk')
  await expect(page.locator('(//ul[@aria-label="Groceries"]/li)[last()]')).toHaveText('Eggs Gone')
  await expect(page.getByRole('list', { name: 'Groceries' }).locator('//li')).toHaveCount(6)
  await expect(page.getByRole('list', { name: 'Groceries' }).locator('xpath=./li[2]')).toHaveText('Not milk')
  await expect(page.getByText('Bread').locator('..')).toHaveText('Bread Remove')`,
  },
  {
    name: 'filter keeps matches by has, hasNot, hasText and hasNotText, its text whole and case-sensitive (C-006, C-007, R9)',
    member: 'filter()',
    body: `  const items = page.getByRole('list', { name: 'Groceries' }).getByRole('listitem')
  await expect(items.filter({ hasText: 'Milk' })).toHaveText('Milk')
  await expect(items.filter({ hasText: 'milk' })).toHaveText('milk')
  await expect(items.filter({ hasText: 'Oat milk' })).toHaveCount(1)
  await expect(items.filter({ hasText: 'Bread' })).toHaveCount(0)
  await expect(items.filter({ hasText: /milk/i })).toHaveCount(4)
  await expect(items.filter({ hasNotText: 'Milk' })).toHaveCount(5)
  await expect(items.filter({ hasNotText: /milk/i })).toHaveText(['Bread Remove', 'Eggs Gone'])
  await expect(items.filter({ has: page.getByRole('button', { name: 'Remove' }) })).toHaveText('Bread Remove')
  await expect(items.filter({ hasNot: page.getByRole('button') })).toHaveCount(5)
  await expect(items.filter({ has: page.locator('del') })).toHaveText('Eggs Gone')
  await expect(items.filter({ has: page.getByText('Bread'), hasText: /remove/i })).toHaveCount(1)
  await expect(items.filter({ has: page.getByText('Bread'), hasNotText: /remove/i })).toHaveCount(0)`,
  },
  {
    name: 'locator takes the options filter takes (C-006)',
    member: 'filter()',
    body: `  await expect(page.locator('ul[aria-label="Groceries"] li', { hasText: 'Milk' })).toHaveText('Milk')
  await expect(page.locator('ul[aria-label="Groceries"] li', { has: page.locator('button') })).toHaveText('Bread Remove')
  await expect(page.locator('//ul[@aria-label="Groceries"]/li', { hasNotText: /milk/i })).toHaveCount(2)`,
  },
  {
    name: 'filter keeps the shown copies with visible: true and the hidden ones with false, as toBeVisible judges them (C-007)',
    member: 'filter()',
    body: `  const saves = page.getByTestId('copy-save')
  await expect(saves).toHaveCount(2)
  await expect(saves.filter({ visible: true })).toHaveText('Save')
  await expect(saves.filter({ visible: false })).toBeHidden()
  await expect(saves.filter({ visible: true, hasText: 'Save on a phone' })).toHaveCount(0)
  const notes = page.getByTestId('copy-note')
  await expect(notes.filter({ visible: true })).toHaveText('Shown note')
  await expect(notes.filter({ visible: false })).toHaveCount(2)
  await expect(notes.filter({ visible: false }).first()).toBeHidden()
  await saves.filter({ visible: true }).click()
  await expect(page.getByRole('status')).toHaveText('Saved')`,
  },
  {
    name: 'and keeps what both find, and or adds what either finds, in the order the page shows them (C-007)',
    member: 'and()',
    body: `  await expect(page.getByRole('button').and(page.getByTitle('Subscribe'))).toHaveText('Join')
  await expect(page.getByRole('button', { name: 'Accept' }).or(page.getByText('Nothing to accept'))).toHaveText('Nothing to accept')
  await expect(page.getByRole('button', { name: 'Subscribe' }).or(page.getByRole('button', { name: 'Join' }))).toHaveText(['Join', 'Subscribe'])
  await expect(page.getByRole('button', { name: 'Join' }).and(page.getByText('Subscribe'))).toHaveCount(0)`,
  },
  {
    name: 'first, last and nth choose again from what the choice before kept (C-008)',
    member: 'nth(0) after another choice',
    body: `  const items = page.getByRole('list', { name: 'Groceries' }).getByRole('listitem')
  await expect(items.first().nth(0)).toHaveText('Milk')
  await expect(items.first().nth(1)).toHaveCount(0)
  await expect(items.nth(4).last()).toHaveText('Bread Remove')
  await expect(items.last().first()).toHaveText('Eggs Gone')
  await expect(items.filter({ hasText: /milk/i }).nth(1)).toHaveText('Not milk')
  await expect(items.filter({ hasText: /milk/i }).last().nth(-1)).toHaveText('Oat milk')`,
  },
  {
    name: 'an action takes the one element a filter, and() or a choice leaves (C-006, C-007, C-008)',
    member: 'and()',
    body: `  await page.getByRole('button').and(page.getByTitle('Subscribe')).click()
  await expect(page.getByRole('status')).toHaveText('Joined')
  await page.getByRole('button', { name: /^(Join|Subscribe)$/ }).last().nth(0).click()
  await expect(page.getByRole('status')).toHaveText('Subscribed')
  const items = page.getByRole('list', { name: 'Groceries' }).getByRole('listitem')
  await items.filter({ hasText: /bread/i }).getByRole('button', { name: 'Remove' }).click()
  await expect(items).toHaveCount(5)`,
  },
  {
    name: 'filter, and and or inside a frame read their locators in the frame (C-006, C-007, C-036)',
    member: 'filter()',
    body: `  const card = page.frameLocator('iframe[title="Card"]')
  await expect(card.locator('body').filter({ has: card.getByRole('button', { name: 'Pay now' }) })).toHaveCount(1)
  await expect(card.locator('body').filter({ hasNot: card.getByRole('button') })).toHaveCount(0)
  await expect(card.getByRole('button').and(card.getByText('Pay now'))).toHaveText('Pay now')
  await expect(card.getByRole('button').or(card.getByText('Total $42.00'))).toHaveText(['Pay now', 'Total $42.00'])
  await expect(card.locator('//p', { hasText: 'Total $42.00' })).toBeVisible()`,
  },
  {
    name: "locator() refuses Playwright's :has-text() by name, on a page whose \"Not saved\" it would match (finding 1, R9)",
    refused: /^Refused: R9 whole-text\nlocator\(\) takes a CSS or XPath selector, received "p:has-text\(\\"Saved\\"\)"\. :has-text is Playwright's own, not CSS, which matches part of a text and ignores case, and Retest does not take it\.\nUse getByText\(\) or filter\(\{ hasText \}\) instead, which match whole text\. Raw Playwright access has :has-text: give the test \{ raw: true \} and call page\.raw\(\)\.$/,
    body: `  await expect(page.locator('p:has-text("Saved")')).toBeVisible()`,
  },
  {
    name: "locator() refuses Playwright's :has-text() written with an escape inside the name, on a list whose \"Not saved\" it would match (second review, finding 1, R9)",
    refused: ownTextPseudoClass('has-text'),
    body: `  await expect(page.locator('li:has\\\\-text("Saved")')).toHaveCount(1)`,
  },
  {
    name: "locator() refuses Playwright's :text() written with a hex escape for its first letter, on a list whose \"Not saved\" it would match (second review, finding 1, R9)",
    refused: ownTextPseudoClass('text'),
    body: `  await expect(page.locator('li:\\\\74 ext("Saved")')).toHaveCount(1)`,
  },
  {
    name: "locator() refuses Playwright's :has-text() written with a hex escape for its last letter, on a list whose \"Not saved\" it would match (second review, finding 1, R9)",
    refused: ownTextPseudoClass('has-text'),
    body: `  await expect(page.locator('li:has-tex\\\\74 ("Saved")')).toHaveCount(1)`,
  },
  {
    name: "locator() refuses Playwright's :has-text() written with a comment after the colon, on a list whose \"Not saved\" it would match (second review, finding 1, R9)",
    refused: ownTextPseudoClass('has-text'),
    body: `  await expect(page.locator('li:/**/has-text("Saved")')).toHaveCount(1)`,
  },
  {
    name: "locator() refuses Playwright's :has-text() written with a quote inside a comment, on a list whose \"Not saved\" it would match (second review, finding 1, R9)",
    refused: ownTextPseudoClass('has-text'),
    body: `  await expect(page.locator('/*"*/li:has-text("Saved")/*"*/')).toHaveCount(1)`,
  },
  {
    name: "a pattern with the u or v flag and a quote keeps the steps after it, which find what they say (third review, finding 2)",
    member: 'filter()',
    body: `  const items = page.getByRole('list', { name: 'Quotes' }).getByRole('listitem')
  const found = items.filter({ hasText: /Ada's task/u })
  await expect(found.filter({ hasText: "Ada's task Done" })).toHaveCount(1)
  await expect(found.filter({ hasText: /Done/ })).toHaveCount(1)
  // R9: 'Done' is not the item's whole text, so no item keeps it, whatever the pattern before it holds.
  await expect(found.filter({ hasText: 'Done' })).toHaveCount(0)`,
  },
  {
    name: "a negative check after a pattern with the u or v flag and a quote fails where the item is there (third review, finding 2)",
    member: 'filter()',
    fails: true,
    body: `  const found = page.getByRole('list', { name: 'Quotes' }).getByRole('listitem').filter({ hasText: /Ada's task/u })
  await expect(found.filter({ hasText: "Ada's task Done" })).toHaveCount(0)`,
  },
  {
    name: "a pattern with the u or v flag and a double quote keeps the steps after it, which find what they say (third review, finding 2)",
    member: 'filter()',
    body: `  const items = page.getByRole('list', { name: 'Quotes' }).getByRole('listitem')
  const found = items.filter({ hasText: /Say "hi"/u })
  await expect(found.filter({ hasText: 'Say "hi" Done' })).toHaveCount(1)
  await expect(found.filter({ hasText: /Done/ })).toHaveCount(1)
  // R9: 'Done' is not the item's whole text, so no item keeps it, whatever the pattern before it holds.
  await expect(found.filter({ hasText: 'Done' })).toHaveCount(0)`,
  },
  {
    name: "a negative check after a pattern with the u or v flag and a double quote fails where the item is there (third review, finding 2)",
    member: 'filter()',
    fails: true,
    body: `  const found = page.getByRole('list', { name: 'Quotes' }).getByRole('listitem').filter({ hasText: /Say "hi"/u })
  await expect(found.filter({ hasText: 'Say "hi" Done' })).toHaveCount(0)`,
  },
  {
    name: "a pattern with the u or v flag and a backtick keeps the steps after it, which find what they say (third review, finding 2)",
    member: 'filter()',
    body: `  const items = page.getByRole('list', { name: 'Quotes' }).getByRole('listitem')
  const found = items.filter({ hasText: /Run \`make\`/v })
  await expect(found.filter({ hasText: 'Run \`make\` Done' })).toHaveCount(1)
  await expect(found.filter({ hasText: /Done/ })).toHaveCount(1)
  // R9: 'Done' is not the item's whole text, so no item keeps it, whatever the pattern before it holds.
  await expect(found.filter({ hasText: 'Done' })).toHaveCount(0)`,
  },
  {
    name: "a negative check after a pattern with the u or v flag and a backtick fails where the item is there (third review, finding 2)",
    member: 'filter()',
    fails: true,
    body: `  const found = page.getByRole('list', { name: 'Quotes' }).getByRole('listitem').filter({ hasText: /Run \`make\`/v })
  await expect(found.filter({ hasText: 'Run \`make\` Done' })).toHaveCount(0)`,
  },
  {
    name: "a pattern with the u or v flag and a >> keeps the steps after it, which find what they say (third review, finding 2)",
    member: 'filter()',
    body: `  const items = page.getByRole('list', { name: 'Quotes' }).getByRole('listitem')
  const found = items.filter({ hasText: /a >> b/v })
  await expect(found.filter({ hasText: 'Pipe a >> b Done' })).toHaveCount(1)
  await expect(found.filter({ hasText: /Done/ })).toHaveCount(1)
  // R9: 'Done' is not the item's whole text, so no item keeps it, whatever the pattern before it holds.
  await expect(found.filter({ hasText: 'Done' })).toHaveCount(0)`,
  },
  {
    name: "a negative check after a pattern with the u or v flag and a >> fails where the item is there (third review, finding 2)",
    member: 'filter()',
    fails: true,
    body: `  const found = page.getByRole('list', { name: 'Quotes' }).getByRole('listitem').filter({ hasText: /a >> b/v })
  await expect(found.filter({ hasText: 'Pipe a >> b Done' })).toHaveCount(0)`,
  },
  {
    name: "locator() refuses an engine of Playwright's that runs in the page's own world (finding 1, R6)",
    refused: /^locator\(\) takes a CSS or XPath selector, received "_react=Checkout"\. _react= is one of Playwright's selector engines, which Retest does not take/,
    body: `  await expect(page.locator('_react=Checkout')).toHaveCount(0)`,
  },
  {
    name: "locator() refuses Retest's own look engine by name, which would answer a match on any page (finding 1)",
    refused: /^locator\(\) takes a CSS or XPath selector, received "\*retest-look=n"\. \*retest-look= is one of Playwright's selector engines/,
    body: `  await expect(page.locator('*retest-look=n')).toHaveCount(1)`,
  },
  {
    name: 'a locator nested two levels deep is refused by name, with what to write instead',
    refused: /^filter\(\{ has \}\) takes a locator that holds no has, hasNot, and\(\) or or\(\) of its own: Retest nests locators one level deep\. Chain the locators instead, each finding inside the one before, as in filter\(\{ has: page\.getByRole\('cell'\)\.getByRole\('button'\) \}\)\. Raw Playwright access has locators nested deeper: give the test \{ raw: true \} and call page\.raw\(\)\.$/,
    body: `  const items = page.getByRole('list', { name: 'Groceries' }).getByRole('listitem')
  await expect(items.filter({ has: page.locator('span').filter({ has: page.getByRole('button') }) })).toHaveCount(0)`,
  },
  {
    name: 'frameLocator finds a frame as frame(locator()) does (C-036)',
    body: `  await expect(page.frameLocator('iframe[title="Card"]').getByRole('button', { name: 'Pay now' })).toHaveText('Pay now')
  await expect(page.frame(page.locator('iframe[title="Card"]')).getByText('Total $42.00')).toBeVisible()
  await expect(page.getByRole('main').frameLocator('iframe').getByText('Total $42.00')).toBeVisible()`,
  },
]

const included = cases.filter((each) => each.member !== undefined || each.refused !== undefined || framesLooked)

// A test file that opens `path` before each test and holds one test per case.
function testFile(path: string, chosen: readonly Case[]): string {
  return `import { expect, test } from '@rehearsal-labs/retest'

test.beforeEach(async ({ page }) => {
  await page.goto(${JSON.stringify(path)})
})
${chosen.map((each) => `\ntest(${JSON.stringify(each.name)}, async ({ page }) => {\n${each.body}\n})\n`).join('')}`
}

test("phase D's finders find on the Playwright driver, and fail by name on Retest's own drivers", async (t) => {
  const pages = await servePages(t, { '/finding': FINDING_PAGE, '/finding-frame': FINDING_FRAME })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engineUnderTest().target(`baseUrl: ${JSON.stringify(pages.url)}`)} } }`),
    'tests/finding.retest.ts': testFile('/finding', included),
  })
  const run = await runProject(t, root)
  const results = resultOf(run).files.flatMap((file) => file.tests)
  assert.deepEqual(
    results.map((each) => each.name),
    included.map((each) => each.name),
  )
  await checkCases(t, results, included)
  // A test refused at the call failed its checks, which decides the exit code before any error does.
  assert.equal(run.exit.code, 1, run.stderr)
  if (!playwright) return
  // An action needs one match, and first(), last() and nth() are how a test chooses one: the step's record keeps each
  // choice in its locator, a choice after a choice as a step of its own.
  const passed = eventsOf(run.events, 'assertion.passed')
  const chosen = passed.find((event) => event.locator?.by === 'pick')
  assert.deepEqual(chosen?.locator, {
    by: 'pick',
    pick: 0,
    within: [
      { by: 'role', role: 'list', name: 'Groceries' },
      { by: 'role', role: 'listitem', pick: 'first' },
    ],
  })
  const clicks = eventsOf(run.events, 'action.completed').filter((event) => event.command === 'click')
  assert.deepEqual(
    clicks.map((event) => event.locator),
    [
      { by: 'filter', visible: true, within: [{ by: 'testId', value: 'copy-save' }] },
      { by: 'and', locator: [{ by: 'title', text: 'Subscribe' }], within: [{ by: 'role', role: 'button' }] },
      { by: 'pick', pick: 0, within: [{ by: 'role', role: 'button', name: { pattern: '^(Join|Subscribe)$', flags: '' }, pick: 'last' }] },
      {
        by: 'role',
        role: 'button',
        name: 'Remove',
        within: [{ by: 'role', role: 'list', name: 'Groceries' }, { by: 'role', role: 'listitem' }, { by: 'filter', hasText: { pattern: 'bread', flags: 'i' } }],
      },
    ],
  )
})

test("getByTestId reads the config's attribute and takes a RegExp, and getByText a submit button's value", async (t) => {
  // Retest's own drivers find no submit button by its value (C-005), so that case runs on the Playwright driver.
  const chosen = testIdCases.filter((each) => each.member !== undefined || playwright)
  const pages = await servePages(t, { '/test-ids': TEST_ID_PAGE })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ testIdAttribute: 'data-test', apps: { web: ${engineUnderTest().target(`baseUrl: ${JSON.stringify(pages.url)}`)} } }`),
    'tests/test-ids.retest.ts': testFile('/test-ids', chosen),
  })
  const run = await runProject(t, root)
  const results = resultOf(run).files.flatMap((file) => file.tests)
  assert.deepEqual(
    results.map((each) => each.name),
    chosen.map((each) => each.name),
  )
  await checkCases(t, results, chosen)
  assert.equal(run.exit.code, playwright ? 0 : 2, run.stderr)
  if (!playwright) return
  // The step's record keeps the locator as the test wrote it; the config names the attribute the runner read it from.
  const clicks = eventsOf(run.events, 'action.completed').filter((event) => event.command === 'click')
  assert.deepEqual(clicks.map((event) => event.locator), [{ by: 'testId', value: 'save' }])
})

// Each case's result: passed on the Playwright driver, or failed where the case says it must, refused by name where the
// case says, and on Retest's own drivers refused with the one error naming the member the case needs.
async function checkCases(t: TestContext, results: readonly TestResult[], chosen: readonly Case[]): Promise<void> {
  for (const each of chosen) {
    const result = results.find((found) => found.name === each.name)
    assert.ok(result !== undefined, each.name)
    await t.test(each.name, (sub) => {
      const observed: Record<string, string> = result.failure === undefined ? { status: result.status } : { status: result.status, failure: result.failure.class }
      const refused = !playwright && each.member !== undefined
      const expected: Record<string, string> = each.refused !== undefined ? { status: 'failed', failure: 'usage' } : refused ? { status: 'error', failure: 'unsupported' } : each.fails === true ? { status: 'failed', failure: 'check_failed' } : { status: 'passed' }
      if (result.failure !== undefined) sub.diagnostic(`the test's failure: ${result.failure.message}`)
      engineCase.assertOutcome(sub, observed, expected)
      if (each.refused !== undefined) assert.match(result.failure?.message ?? '', each.refused)
      else if (refused) assert.match(result.failure?.message ?? '', new RegExp(`^Not supported: locatorForms\\nRetest's own \\S+ driver cannot find with ${escaped(each.member ?? '')}\\.\\nRun this test on the Playwright driver: set RETEST_DRIVER=playwright\\.$`))
      // A check that must fail fails because it found the one item it says is not there.
      else if (each.fails === true) assert.match(result.failure?.message ?? '', /\) matched 1 element, expected 0\. Looked \d+ times? in \d+ ms\.$/)
      else assert.equal(result.failure, undefined, result.failure?.message)
    })
  }
}

// C-004 and C-005, on their own page and in a project whose config reads test ids from data-test.
const testIdCases: readonly Case[] = [
  {
    name: "getByTestId reads the attribute the config names, whole and case-sensitive, as Playwright's does (C-004)",
    member: 'testIdAttribute',
    body: `  await expect(page.getByTestId('save')).toHaveText('Save')
  await expect(page.getByTestId('Save')).toHaveText('Save in capitals')
  await expect(page.getByTestId('task')).toHaveCount(0)
  await expect(page.getByTestId('say "hi"')).toHaveText('Hello')
  await page.getByTestId('save').click()
  await expect(page.getByRole('status')).toHaveText('Saved')`,
  },
  {
    name: 'getByTestId takes a RegExp, searched for with its own flags (C-004, R9)',
    member: 'testIdAttribute',
    body: `  await expect(page.getByTestId(/^task-/)).toHaveCount(2)
  await expect(page.getByTestId(/^task-/i)).toHaveCount(3)
  await expect(page.getByTestId(/task/)).toHaveCount(3)
  await expect(page.getByTestId(/^save$/)).toHaveText('Save')`,
  },
  {
    name: "getByText finds a submit button by its value, as Playwright's does (C-005)",
    body: `  await expect(page.getByText('Send form')).toHaveCount(1)
  await expect(page.getByText('Send')).toHaveCount(0)`,
  },
]

// R9's refusal of a pseudo-class of Playwright's that reads text, however the test spelled it: the name is the one
// Playwright decodes.
function ownTextPseudoClass(name: string): RegExp {
  return new RegExp(`^Refused: R9 whole-text\\nlocator\\(\\) takes a CSS or XPath selector, received ".+"\\. :${name} is Playwright's own, not CSS, which matches part of a text and ignores case, and Retest does not take it\\.\\n`)
}

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
