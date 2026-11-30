import { test } from 'node:test'
import { drivenByPlaywright } from './engines.ts'

// Lane D5's shared suite, browser-context, runs unchanged on WebKit on the Playwright driver: every setting of a page's
// context, Playwright's devices, a new viewport, IndexedDB in a saved state and a shown browser. Retest's own WebKit
// driver refuses each of them by name, so without RETEST_DRIVER=playwright this file runs nothing.
if (drivenByPlaywright()) {
  process.env['RETEST_TEST_ENGINE'] = 'webkit'
  await import('./browser-context.test.ts')
} else {
  test('the browser context settings of the Playwright driver on WebKit', (t) => t.skip('This suite runs on WebKit through the Playwright driver only; set RETEST_DRIVER=playwright.'))
}
