// Lane D5's shared suite, browser-context, runs unchanged on WebKit: every setting of a page's context, Playwright's
// devices, a new viewport, IndexedDB in a saved state and a shown browser.
process.env['RETEST_TEST_ENGINE'] = 'webkit'
await import('./browser-context.test.ts')
