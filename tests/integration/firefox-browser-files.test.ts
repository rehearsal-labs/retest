import { test } from 'node:test'
import { drivenByPlaywright } from './engines.ts'

// The browser-files suite, against the driver, run unchanged on Firefox: the harness launches and configures the browser
// through tests/integration/engines.ts, and every assertion is the Chromium suite's own. Only the Playwright driver runs
// it there; Retest's own Firefox driver has a suite of its own, firefox-files.test.ts.
if (drivenByPlaywright()) {
  process.env['RETEST_TEST_ENGINE'] = 'firefox'
  await import('./browser-files.test.ts')
} else {
  test('the browser-files suite on Firefox', (t) => t.skip("the Playwright driver runs it on Firefox; Retest's own Firefox driver has a suite of its own"))
}
