// The lamp shop's checks run unchanged on WebKit.
process.env['RETEST_TEST_ENGINE'] = 'webkit'
await import('./door-sample.test.ts')
