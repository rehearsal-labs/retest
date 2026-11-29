import { test } from 'node:test'
import { engineAbsence } from './engines.ts'

// The lamp shop's checks run unchanged on WebKit, which Retest runs on macOS only.
const absent = engineAbsence('webkit')
if (absent === undefined) {
  process.env['RETEST_TEST_ENGINE'] = 'webkit'
  await import('./door-sample.test.ts')
} else {
  test('the lamp shop on WebKit', (t) => t.skip(absent))
}
