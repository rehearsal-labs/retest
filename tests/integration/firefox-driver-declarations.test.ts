// The driver-declarations test, what a driver declares against what it does, run unchanged on Firefox: the harness launches
// and configures the browser through tests/integration/engines.ts.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./driver-declarations.test.ts')
