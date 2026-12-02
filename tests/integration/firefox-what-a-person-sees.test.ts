// What a person sees, on Firefox.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./what-a-person-sees.test.ts')
