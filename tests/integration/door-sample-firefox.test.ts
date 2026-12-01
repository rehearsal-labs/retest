// The lamp shop's checks run unchanged on Firefox.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./door-sample.test.ts')
