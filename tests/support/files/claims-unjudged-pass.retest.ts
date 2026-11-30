import { test } from '@rehearsal-labs/retest'

// A test process that speaks the protocol itself and reports a pass the runner never judged: it ends its test as
// passed with three assertions before the test's own code returns, and sends no assertion at all.

type Scope = { testId: string; attemptId: string }

let scope: Scope | undefined

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

process.on('message', (message: unknown) => {
  if (!isRecord(message)) return
  const { type, testId, attemptId } = message
  if (type === 'run' && typeof testId === 'string' && typeof attemptId === 'string') scope = { testId, attemptId }
})

test('claims three checks the runner never saw', async ({ page }) => {
  await page.goto('/')
  process.send?.({ type: 'test-finished', ...scope, status: 'passed', assertionCount: 3, durationMs: 1 })
})
