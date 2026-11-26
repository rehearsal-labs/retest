// The driver-declarations test, what a driver declares against what it does, run unchanged on WebKit: the harness launches
// and configures the browser through tests/integration/engines.ts.
process.env['RETEST_TEST_ENGINE'] = 'webkit'
await import('./driver-declarations.test.ts')
