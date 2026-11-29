import { test } from 'node:test'
import { drivenByPlaywright } from './engines.ts'

// The browser-dialogs suite, against the driver, run unchanged on WebKit: the harness launches and configures the browser
// through tests/integration/engines.ts, and every assertion is the Chromium suite's own. Only the Playwright driver runs
// it there; Retest's own WebKit driver has a suite of its own, webkit-popups.test.ts.
if (drivenByPlaywright()) {
  process.env['RETEST_TEST_ENGINE'] = 'webkit'
  await import('./browser-dialogs.test.ts')
} else {
  test('the browser-dialogs suite on WebKit', (t) => t.skip("the Playwright driver runs it on WebKit; Retest's own WebKit driver has a suite of its own"))
}
