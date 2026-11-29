import { test } from 'node:test'
import { drivenByPlaywright } from './engines.ts'

// The browser-frames suite, every finder and action inside frames, run unchanged on Firefox with the Playwright driver:
// the harness launches and configures the browser through tests/integration/engines.ts, and every assertion is the
// Chromium suite's own. Retest's own Firefox driver refuses a locator inside a frame (SURFACE C-036), so with it the suite
// does not run on Firefox.
if (drivenByPlaywright()) {
  process.env['RETEST_TEST_ENGINE'] = 'firefox'
  await import('./browser-frames.test.ts')
} else {
  test('the browser-frames suite on Firefox', (t) => t.skip("Retest's own Firefox driver does not look inside frames; the Playwright driver runs this suite on Firefox"))
}
