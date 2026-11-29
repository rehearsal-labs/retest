import { test } from 'node:test'
import { sharedSuiteSkip } from './engines.ts'

// The fixed m2-state suite, the saved sign-in state cases through the CLI, run unchanged on WebKit: the harness launches and configures the browser through
// tests/integration/engines.ts, and every assertion is the Chromium suite's own.
// Retest's own WebKit driver runs on macOS only; the Playwright driver runs WebKit everywhere.
const unsupported = sharedSuiteSkip('webkit')
if (unsupported === undefined) {
  process.env['RETEST_TEST_ENGINE'] = 'webkit'
  await import('./m2-state.test.ts')
} else {
  test('the m2-state suite on WebKit', (t) => t.skip(unsupported))
}
