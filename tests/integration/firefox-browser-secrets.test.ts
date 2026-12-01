// The fixed browser-secrets suite, the secret cases against the driver, run unchanged on Firefox: the harness
// launches and configures the browser through tests/integration/engines.ts, and every assertion is the Chromium
// suite's own.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./browser-secrets.test.ts')
