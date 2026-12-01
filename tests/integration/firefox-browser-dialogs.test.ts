import { test } from 'node:test'

// The browser-dialogs suite, against the driver, run unchanged on Firefox: the harness launches and configures the browser
// through tests/integration/engines.ts, and every assertion is the Chromium suite's own. Only the Playwright driver runs
// it there; Retest's own Firefox driver has a suite of its own, firefox-popups.test.ts.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./browser-dialogs.test.ts')
