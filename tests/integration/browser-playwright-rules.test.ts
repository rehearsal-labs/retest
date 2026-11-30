import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LONG_TITLE, PLAYWRIGHT_PAGE, SHADOW_PAGE } from '../../fixtures/task-app/lookup-routes.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { assertOk, click, goto, observe, openPage, servePages, sharedBrowser } from './browser-harness.ts'
import { drivenByPlaywright } from './engines.ts'

const browser = sharedBrowser()

const playwright = (recipe: LocatorRecipe): LocatorRecipe => ({ ...recipe, dialect: 'playwright' })

test("a label by Playwright's rules also finds what aria-label or aria-labelledby names, on any element, where Retest's own finds only form controls", async (t) => {
  const site = await servePages(t, { '/': PLAYWRIGHT_PAGE })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  // C-003, filled: on the Playwright driver Retest's own label finder is Playwright's, which finds any labelled element;
  // Retest's own drivers found form controls only.
  const ownFinds = drivenByPlaywright() ? 1 : 0
  const unread: LocatorRecipe = { by: 'label', text: 'unread', exact: false }
  assert.deepEqual([(await observe(page, playwright(unread))).count, (await observe(page, playwright(unread))).text], [1, '3'])
  assert.equal((await observe(page, unread)).count, ownFinds)
  const summary: LocatorRecipe = { by: 'label', text: 'Order summary' }
  assert.equal((await observe(page, playwright(summary))).text, '2 tasks', 'named by the text aria-labelledby points at')
  assert.equal((await observe(page, summary)).count, ownFinds)
  // A field named by its placeholder alone: Retest's own drivers took Chrome's name for a form control, and Playwright's
  // label finder reads labels only, so on the Playwright driver it finds nothing (C-003).
  const search: LocatorRecipe = { by: 'label', text: 'Search tasks' }
  assert.equal((await observe(page, playwright(search))).count, 1 - ownFinds, 'a form control Chrome names is found by the old drivers alone')
})

test("a locator by Playwright's rules looks inside an open shadow root, as Playwright does and Retest's own does", async (t) => {
  const site = await servePages(t, { '/': SHADOW_PAGE })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  const inside: LocatorRecipe = { by: 'text', text: 'inside', exact: false }
  assert.deepEqual((await observe(page, playwright(inside))).items, [{ text: 'Inside', visible: true }])
  assertOk(await click(page, playwright({ by: 'role', role: 'button', name: 'Outside' })))
  assertOk(await click(page, playwright({ by: 'role', role: 'button', name: 'Inside' })))
  assert.equal((await observe(page, { by: 'text', text: 'Inside' })).count, 1, "Retest's own locator finds the button inside the shadow root")
})

test('a look at the page reads the whole address, query and fragment included, and the whole title, past what Retest records', async (t) => {
  const site = await servePages(t, { '/tasks?tab=open': `<!doctype html><title>${LONG_TITLE}</title><p>Tasks</p>` })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/tasks?tab=open#top'))
  const look = await page.execute({ kind: 'observePage' }, defaultTimeouts.action)
  assert.ok(look.ok && look.kind === 'observePage', JSON.stringify(look))
  assert.deepEqual(look.observation, { url: `${site.url}/tasks?tab=open#top`, title: LONG_TITLE })
  assert.equal(look.page?.url, `${site.url}/tasks`, 'the page facts keep origin and path')
})
