import { test } from 'node:test'
import { drivenByPlaywright } from './engines.ts'

// The fixed browser-routes suite run unchanged on Firefox, on the Playwright driver: the harness launches and
// configures the browser through tests/integration/engines.ts, and every assertion is the Chromium suite's own.
// Retest's own Firefox driver answers no request with a route, and browser-routes.test.ts checks its refusal, so without the switch the suite does not run here.
if (drivenByPlaywright()) {
  process.env['RETEST_TEST_ENGINE'] = 'firefox'
  await import('./browser-routes.test.ts')
} else {
  test('the browser-routes suite on Firefox', (t) => t.skip("Retest's own Firefox driver answers no request with a route, and browser-routes.test.ts checks its refusal."))
}
