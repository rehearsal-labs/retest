// What one action costs on Firefox: driver-playwright-actions-timing.test.ts, unchanged, on the engine this file names.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./driver-playwright-actions-timing.test.ts')

export {}
