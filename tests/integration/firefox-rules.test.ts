import { test } from 'node:test'

// Gate C on Firefox: each trust rule holds through a whole run on the Playwright driver. Retest's own Firefox driver hands a
// test no dialogs and words a held one its own way until it is deleted, so the gate runs on the driver alone.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./rules.test.ts')
