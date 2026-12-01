import { test } from 'node:test'

// The fixed browser-routes suite run unchanged on WebKit, on the Playwright driver: the harness launches and
// configures the browser through tests/integration/engines.ts, and every assertion is the Chromium suite's own.
// Retest's own WebKit driver answers no request with a route, and browser-routes.test.ts checks its refusal, so without the switch the suite does not run here.
process.env['RETEST_TEST_ENGINE'] = 'webkit'
await import('./browser-routes.test.ts')
