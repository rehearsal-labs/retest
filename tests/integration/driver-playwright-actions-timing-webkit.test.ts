// What one action costs on WebKit: driver-playwright-actions-timing.test.ts, unchanged, on the engine this file names.
process.env['RETEST_TEST_ENGINE'] = 'webkit'
await import('./driver-playwright-actions-timing.test.ts')

export {}
