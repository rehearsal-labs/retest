// The agent session suites run unchanged on Firefox: the harness launches the browser through
// tests/integration/engines.ts, and every assertion is the Chrome run's own.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./agent-sessions.test.ts')
await import('./agent-participants.test.ts')
await import('./agent-capacity.test.ts')
await import('./agent-identity.test.ts')
await import('./agent-pixels.test.ts')
