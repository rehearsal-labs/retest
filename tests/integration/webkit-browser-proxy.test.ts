import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BrowserError } from '../../src/browser/browser-error.ts'
import { launch, openPage } from './browser-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// The fixed browser-proxy suite run unchanged on WebKit, on the Playwright driver: the harness launches and
// configures the browser through tests/integration/engines.ts, and every assertion is the Chromium suite's own.
// Retest's own WebKit driver refuses a proxy, so without the switch the suite does not run here. On macOS, Playwright's
// WebKit puts a page's proxy in place only after the page's first requests have gone, so the driver refuses a proxy
// there by name, and this file checks that refusal in place of the suite.
if (!drivenByPlaywright()) {
  test('the browser-proxy suite on WebKit', (t) => t.skip("Retest's own WebKit driver refuses a proxy."))
} else if (process.platform === 'darwin') {
  test('WebKit on macOS refuses a page with a proxy by name, and opens one without', async (t) => {
    process.env['RETEST_TEST_ENGINE'] = 'webkit'
    const browser = await launch(t)
    const proxy = { server: 'http://ada:proxy-pass@127.0.0.1:9', bypass: ['<-loopback>'] }
    await assert.rejects(openPage(t, browser, undefined, { proxy }), (error: unknown) => {
      assert.ok(error instanceof BrowserError)
      assert.deepEqual(error.failure.details, { capability: 'proxy', driver: 'playwright', engine: 'webkit', platform: 'darwin' })
      assert.match(error.failure.message, /^WebKit on macOS puts a page's proxy in place only after the page's first requests have gone, so they would go around http:\/\/127\.0\.0\.1:9\/\. /)
      assert.doesNotMatch(error.failure.message, /proxy-pass/, 'the refusal names the proxy by its address alone')
      return true
    })
    await openPage(t, browser)
  })
} else {
  process.env['RETEST_TEST_ENGINE'] = 'webkit'
  await import('./browser-proxy.test.ts')
}
