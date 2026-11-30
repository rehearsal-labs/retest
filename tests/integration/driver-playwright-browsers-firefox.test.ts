import { test } from 'node:test'
import { drivenByPlaywright } from './engines.ts'

// Lane D5's shared suite, browser-context, runs unchanged on Firefox on the Playwright driver: every setting of a page's
// context, Playwright's devices, a new viewport, IndexedDB in a saved state and a shown browser. Retest's own Firefox
// driver refuses each of them by name, so without RETEST_DRIVER=playwright this file runs nothing.
if (drivenByPlaywright()) {
  process.env['RETEST_TEST_ENGINE'] = 'firefox'
  await import('./browser-context.test.ts')
} else {
  test('the browser context settings of the Playwright driver on Firefox', (t) => t.skip('This suite runs on Firefox through the Playwright driver only; set RETEST_DRIVER=playwright.'))
}
