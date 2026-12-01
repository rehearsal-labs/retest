
// Gate C on WebKit: each trust rule holds through a whole run.
process.env['RETEST_TEST_ENGINE'] = 'webkit'
await import('./rules.test.ts')
