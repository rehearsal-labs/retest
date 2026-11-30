import { test } from 'node:test'
import { drivenByPlaywright } from './engines.ts'

// The lamp shop through the whole door on WebKit, on the Playwright driver: run --keep, look, try and close, from the
// command line and over MCP. Retest's own WebKit driver is not tried here.
if (drivenByPlaywright()) {
  process.env['RETEST_TEST_ENGINE'] = 'webkit'
  await import('./door-sample-door.test.ts')
} else {
  test('the lamp shop through the door on WebKit', (t) => t.skip('The door on WebKit is proven on the Playwright driver. Run with RETEST_DRIVER=playwright.'))
}
