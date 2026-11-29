import { test } from 'node:test'
import { engineAbsence } from './engines.ts'

// The lamp shop's checks run unchanged on Firefox, where Retest runs it: macOS on Apple silicon and Windows x64.
const absent = engineAbsence('firefox')
if (absent === undefined) {
  process.env['RETEST_TEST_ENGINE'] = 'firefox'
  await import('./door-sample.test.ts')
} else {
  test('the lamp shop on Firefox', (t) => t.skip(absent))
}
