import { test } from 'node:test'
import { sharedSuiteSkip } from './engines.ts'

// The agent session suites run unchanged on WebKit: the harness launches the build through
// tests/integration/engines.ts, and every assertion is the Chrome run's own.
// Retest's own WebKit driver runs on macOS only; the Playwright driver runs WebKit everywhere.
const unsupported = sharedSuiteSkip('webkit')
if (unsupported === undefined) {
  process.env['RETEST_TEST_ENGINE'] = 'webkit'
  await import('./agent-sessions.test.ts')
  await import('./agent-participants.test.ts')
  await import('./agent-capacity.test.ts')
  await import('./agent-identity.test.ts')
} else {
  test('the agent session suites on WebKit', (t) => t.skip(unsupported))
}
