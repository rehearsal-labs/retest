// The signs of how far input got, pinned on Firefox: driver-playwright-actions-input-signs.test.ts, unchanged, on the
// engine this file names.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./driver-playwright-actions-input-signs.test.ts')

export {}
