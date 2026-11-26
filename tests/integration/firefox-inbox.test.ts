// C-021: the inbox suite on Firefox: inbox.test.ts, unchanged, on the engine this file names.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./inbox.test.ts')

export {}
