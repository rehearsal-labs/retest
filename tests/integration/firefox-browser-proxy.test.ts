import { test } from 'node:test'
import { drivenByPlaywright } from './engines.ts'

// The fixed browser-proxy suite run unchanged on Firefox, on the Playwright driver: the harness launches and
// configures the browser through tests/integration/engines.ts, and every assertion is the Chromium suite's own.
// Retest's own Firefox driver refuses a proxy, so without the switch the suite does not run here.
if (drivenByPlaywright()) {
  process.env['RETEST_TEST_ENGINE'] = 'firefox'
  await import('./browser-proxy.test.ts')
} else {
  test('the browser-proxy suite on Firefox', (t) => t.skip("Retest's own Firefox driver refuses a proxy."))
}
