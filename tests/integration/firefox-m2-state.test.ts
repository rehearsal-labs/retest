// The fixed m2-state suite, the saved sign-in state cases through the CLI, run unchanged on Firefox: the harness
// launches and configures the browser through tests/integration/engines.ts, and every assertion is the Chromium
// suite's own.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./m2-state.test.ts')
