
// Gate C on Firefox: each trust rule holds through a whole run.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./rules.test.ts')
