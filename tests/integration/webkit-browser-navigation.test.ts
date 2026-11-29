import { test } from 'node:test'
import { sharedSuiteSkip } from './engines.ts'

// The fixed browser-navigation suite, the navigation cases against the driver, run unchanged on WebKit: the harness launches and configures the browser through
// tests/integration/engines.ts, and every assertion is the Chromium suite's own.
// Retest's own WebKit driver runs on macOS only; the Playwright driver runs WebKit everywhere.
const unsupported = sharedSuiteSkip('webkit')
if (unsupported === undefined) {
  process.env['RETEST_TEST_ENGINE'] = 'webkit'
  await import('./browser-navigation.test.ts')
} else {
  test('the browser-navigation suite on WebKit', (t) => t.skip(unsupported))
}
