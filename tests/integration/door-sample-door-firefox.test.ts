import { test } from 'node:test'
import { drivenByPlaywright } from './engines.ts'

// The lamp shop through the whole door on Firefox, on the Playwright driver: run --keep, look, try and close, from the
// command line and over MCP. Retest's own Firefox driver is not tried here.
if (drivenByPlaywright()) {
  process.env['RETEST_TEST_ENGINE'] = 'firefox'
  await import('./door-sample-door.test.ts')
} else {
  test('the lamp shop through the door on Firefox', (t) => t.skip('The door on Firefox is proven on the Playwright driver. Run with RETEST_DRIVER=playwright.'))
}
