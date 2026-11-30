import { test } from 'node:test'
import { sharedSuiteSkip } from './engines.ts'

// The runner-before-action suite on Firefox: the rules the runner judges before and after an action, through whole runs.
const skip = sharedSuiteSkip('firefox')
if (skip === undefined) {
  process.env['RETEST_TEST_ENGINE'] = 'firefox'
  await import('./runner-before-action.test.ts')
} else {
  test('the runner-before-action suite on Firefox', (t) => t.skip(skip))
}
