// The agent session suites run unchanged on WebKit: the harness launches the build through
// tests/integration/engines.ts, and every assertion is the Chrome run's own.
process.env['RETEST_TEST_ENGINE'] = 'webkit'
await import('./agent-sessions.test.ts')
await import('./agent-participants.test.ts')
await import('./agent-capacity.test.ts')
await import('./agent-identity.test.ts')
await import('./agent-pixels.test.ts')
