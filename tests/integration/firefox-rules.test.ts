import { test } from 'node:test'
import { sharedSuiteSkip } from './engines.ts'

// Gate C on Firefox: each trust rule holds through a whole run.
const skip = sharedSuiteSkip('firefox')
if (skip === undefined) {
  process.env['RETEST_TEST_ENGINE'] = 'firefox'
  await import('./rules.test.ts')
} else {
  test('the rules suite on Firefox', (t) => t.skip(skip))
}
