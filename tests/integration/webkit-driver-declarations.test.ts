import { test } from 'node:test'
import { sharedSuiteSkip } from './engines.ts'

// The driver-declarations test, what a driver declares against what it does, run unchanged on WebKit: the harness launches
// and configures the browser through tests/integration/engines.ts.
const unsupported = sharedSuiteSkip('webkit')
if (unsupported === undefined) {
  process.env['RETEST_TEST_ENGINE'] = 'webkit'
  await import('./driver-declarations.test.ts')
} else {
  test('the driver-declarations test on WebKit', (t) => t.skip(unsupported))
}
