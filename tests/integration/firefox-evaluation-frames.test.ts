// Frame checks over a real recording on Firefox, on the Playwright driver: evaluation-frames.test.ts, unchanged, on the
// engine this file names.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./evaluation-frames.test.ts')

export {}
