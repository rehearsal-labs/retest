import { test } from 'node:test'
import { sharedSuiteSkip } from './engines.ts'

// The driver-declarations test, what a driver declares against what it does, run unchanged on Firefox: the harness launches
// and configures the browser through tests/integration/engines.ts.
const unsupported = sharedSuiteSkip('firefox')
if (unsupported === undefined) {
  process.env['RETEST_TEST_ENGINE'] = 'firefox'
  await import('./driver-declarations.test.ts')
} else {
  test('the driver-declarations test on Firefox', (t) => t.skip(unsupported))
}
