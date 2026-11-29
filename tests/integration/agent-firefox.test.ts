import { test } from 'node:test'
import { sharedSuiteSkip } from './engines.ts'

// The agent session suites run unchanged on Firefox: the harness launches the browser through
// tests/integration/engines.ts, and every assertion is the Chrome run's own.
// Retest's own Firefox driver runs where its platform check allows; the Playwright driver runs Firefox everywhere.
const unsupported = sharedSuiteSkip('firefox')
if (unsupported === undefined) {
  process.env['RETEST_TEST_ENGINE'] = 'firefox'
  await import('./agent-sessions.test.ts')
  await import('./agent-participants.test.ts')
  await import('./agent-capacity.test.ts')
  await import('./agent-identity.test.ts')
} else {
  test('the agent session suites on Firefox', (t) => t.skip(unsupported))
}
