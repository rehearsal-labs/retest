// The browser-shadow-dom suite, every finder and action through open shadow roots, run unchanged on WebKit: the
// harness launches and configures the browser through tests/integration/engines.ts, and every assertion is the
// Chromium suite's own.
process.env['RETEST_TEST_ENGINE'] = 'webkit'
await import('./browser-shadow-dom.test.ts')
