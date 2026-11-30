import { test } from 'node:test'
import { drivenByPlaywright } from './engines.ts'

// The shared suites of lane B7 that read a page, not a browser's processes, run unchanged on WebKit on the Playwright
// driver: saved sign-in state, reading the page's text, and looks while the page leaves for another. The harness
// launches and configures the browser through tests/integration/engines.ts, and every assertion is the Chromium suite's
// own. The screens a page emulates are in driver-playwright-runtime-screens.test.ts, since browser-emulation.test.ts
// reads Chrome's client hints. Retest's own WebKit driver has twin files of its own for the suites it runs, so without
// RETEST_DRIVER=playwright this file runs nothing.
if (drivenByPlaywright()) {
  process.env['RETEST_TEST_ENGINE'] = 'webkit'
  await import('./browser-state.test.ts')
  await import('./browser-read-page.test.ts')
  await import('./browser-leaving-page.test.ts')
} else {
  test('the page suites of the Playwright driver on WebKit', (t) => t.skip('These suites run on WebKit through the Playwright driver only; set RETEST_DRIVER=playwright.'))
}
