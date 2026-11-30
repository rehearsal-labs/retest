import { test } from 'node:test'
import { sharedSuiteSkip } from './engines.ts'

// Gate C on WebKit: each trust rule holds through a whole run.
const skip = sharedSuiteSkip('webkit')
if (skip === undefined) {
  process.env['RETEST_TEST_ENGINE'] = 'webkit'
  await import('./rules.test.ts')
} else {
  test('the rules suite on WebKit', (t) => t.skip(skip))
}
