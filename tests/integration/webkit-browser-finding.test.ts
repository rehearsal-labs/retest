import { test } from 'node:test'
import { sharedSuiteSkip } from './engines.ts'

// The browser-finding suite, the finders of phase D through the command line, run unchanged on WebKit: the harness
// launches and configures the browser through tests/integration/engines.ts, and every assertion is the Chromium suite's
// own. Retest's own WebKit driver runs where its platform check allows; the Playwright driver runs WebKit everywhere.
const unsupported = sharedSuiteSkip('webkit')
if (unsupported === undefined) {
  process.env['RETEST_TEST_ENGINE'] = 'webkit'
  await import('./browser-finding.test.ts')
} else {
  test('the browser-finding suite on WebKit', (t) => t.skip(unsupported))
}
