// The fixed browser-locators suite, the locator cases against the driver, run unchanged on WebKit: the harness launches and configures the browser through
// tests/integration/engines.ts, and every assertion is the Chromium suite's own.
process.env['RETEST_TEST_ENGINE'] = 'webkit'
await import('./browser-locators.test.ts')
