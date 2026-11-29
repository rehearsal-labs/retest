import { test } from 'node:test'
import { sharedSuiteSkip } from './engines.ts'

// The fixed lookup suite, the lookup scenario through the CLI, run unchanged on WebKit: the harness launches and configures the browser through
// tests/integration/engines.ts, and every assertion is the Chromium suite's own.
// Retest's own WebKit driver runs on macOS only; the Playwright driver runs WebKit everywhere.
const unsupported = sharedSuiteSkip('webkit')
if (unsupported === undefined) {
  process.env['RETEST_TEST_ENGINE'] = 'webkit'
  await import('./lookup.test.ts')
} else {
  test('the lookup suite on WebKit', (t) => t.skip(unsupported))
}
