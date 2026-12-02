// R2's warnings for checks that proved nothing, on Firefox.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./proof-warnings.test.ts')
