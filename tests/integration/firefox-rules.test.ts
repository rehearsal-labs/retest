import { test } from 'node:test'
import { drivenByPlaywright } from './engines.ts'

// Gate C on Firefox: each trust rule holds through a whole run on the Playwright driver. Retest's own Firefox driver hands a
// test no dialogs and words a held one its own way until it is deleted, so the gate runs on the driver alone.
if (drivenByPlaywright()) {
  process.env['RETEST_TEST_ENGINE'] = 'firefox'
  await import('./rules.test.ts')
} else {
  test('the rules suite on Firefox', (t) => t.skip("gate C runs on the Playwright driver; Retest's own Firefox driver hands a test no dialogs"))
}
