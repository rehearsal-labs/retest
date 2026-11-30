import { test } from 'node:test'
import { sharedSuiteSkip } from './engines.ts'

// The browser-finding suite, the finders of phase D through the command line, run unchanged on Firefox: the harness
// launches and configures the browser through tests/integration/engines.ts, and every assertion is the Chromium suite's
// own. Retest's own Firefox driver runs where its platform check allows; the Playwright driver runs Firefox everywhere.
const unsupported = sharedSuiteSkip('firefox')
if (unsupported === undefined) {
  process.env['RETEST_TEST_ENGINE'] = 'firefox'
  await import('./browser-finding.test.ts')
} else {
  test('the browser-finding suite on Firefox', (t) => t.skip(unsupported))
}
