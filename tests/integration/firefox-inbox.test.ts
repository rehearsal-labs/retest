// C-021: the inbox suite on Firefox, on the Playwright driver: inbox.test.ts, unchanged, on the engine this file names.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./inbox.test.ts')

export {}
