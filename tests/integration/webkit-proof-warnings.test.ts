// R2's warnings for checks that proved nothing, on WebKit.
process.env['RETEST_TEST_ENGINE'] = 'webkit'
await import('./proof-warnings.test.ts')
