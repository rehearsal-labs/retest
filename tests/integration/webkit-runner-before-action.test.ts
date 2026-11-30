import { test } from 'node:test'
import { sharedSuiteSkip } from './engines.ts'

// The runner-before-action suite on WebKit: the rules the runner judges before and after an action, through whole runs.
const skip = sharedSuiteSkip('webkit')
if (skip === undefined) {
  process.env['RETEST_TEST_ENGINE'] = 'webkit'
  await import('./runner-before-action.test.ts')
} else {
  test('the runner-before-action suite on WebKit', (t) => t.skip(skip))
}
