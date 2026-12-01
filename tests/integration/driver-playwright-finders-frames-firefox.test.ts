
// The browser-frames suite, every finder and action inside frames, run unchanged on Firefox with the Playwright driver:
// the harness launches and configures the browser through tests/integration/engines.ts, and every assertion is the
// Chromium suite's own.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./browser-frames.test.ts')
