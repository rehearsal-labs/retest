import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pageTitle, withoutPlaceholder } from '../../src/driver/playwright/page-title.ts'

// Lane G1, popups on Windows: Playwright's title() answers `Loading <address>` when its read raced the page's move to
// the document at that address. That is no title the page showed, so it reads as none; a page's own title that only
// begins with the word stays as it is.

test("Playwright's word for a page on its way elsewhere reads as no title", async () => {
  assert.equal(withoutPlaceholder('Loading http://127.0.0.1:61105/popups/partner/sign-in'), '')
  assert.equal(withoutPlaceholder('Loading https://example.com/'), '')
  assert.equal(await pageTitle({ title: async () => 'Loading http://127.0.0.1:61105/popups/partner/sign-in' }), '')
})

test("a page's own title is read as it is, one that begins with Loading included", async () => {
  for (const title of ['Tasks', 'Loading your tasks', 'Loading…', 'Loading', 'Loading http://', '']) assert.equal(withoutPlaceholder(title), title)
  assert.equal(await pageTitle({ title: async () => 'Partner' }), 'Partner')
})
