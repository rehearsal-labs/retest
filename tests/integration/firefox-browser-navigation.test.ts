import { test } from 'node:test'
import { sharedSuiteSkip } from './engines.ts'

// The fixed browser-navigation suite, the navigation cases against the driver, run unchanged on Firefox: the harness
// launches and configures the browser through tests/integration/engines.ts, and every assertion is the Chromium
// suite's own.
// Retest's own Firefox driver runs where its platform check allows; the Playwright driver runs Firefox everywhere.
const unsupported = sharedSuiteSkip('firefox')
if (unsupported === undefined) {
  process.env['RETEST_TEST_ENGINE'] = 'firefox'
  await import('./browser-navigation.test.ts')
} else {
  test('the browser-navigation suite on Firefox', (t) => t.skip(unsupported))
}
