import type { BrowserCommand } from '../../src/browser/contract.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { truncateText } from '../../src/protocol/failures.ts'
import { scriptedApp, scriptedTest } from '../support/scripted-process.ts'

// Review finding 1: the test's process can say "passed" while the runner still holds work of the test, as a process
// whose own code sends the end early does. The runner never writes a pass over that work: an action still with the page
// may have taken effect (R4), and a check still looking was never awaited (R2).

const save: LocatorRecipe = { by: 'testId', value: 'save-task' }
const missing: LocatorRecipe = { by: 'testId', value: 'never-there' }

async function until(condition: () => boolean): Promise<void> {
  for (let turn = 0; turn < 200 && !condition(); turn++) await nextTurn()
  assert.ok(condition(), 'the condition came true')
}

test('an action still with the page when the process says the test passed fails it as outcome_unknown', async () => {
  const seen: BrowserCommand['kind'][] = []
  const gate = Promise.withResolvers<void>()
  const run = await scriptedTest({ fake: { onCommand: (command) => seen.push(command.kind), holdAnswer: (command) => (command.kind === 'click' ? gate.promise : Promise.resolve()) } })
  void run.command(1, { kind: 'click', locator: save })
  await until(() => seen.includes('click'))
  const report = await run.finish()
  gate.resolve()
  assert.deepEqual(report.observed?.map((failure) => failure.class), ['outcome_unknown'])
  assert.match(report.observed?.[0]?.message ?? '', /^The test's process said the test had ended while getByTestId\('save-task'\)\.click\(\) was still with the page, so whether it took effect is unknown\.$/)
  assert.equal(report.observed?.[0]?.details?.['inputSent'], true)
})

test('a check still looking when the process says the test passed fails it as not awaited, under R2', async () => {
  const run = await scriptedTest()
  run.process.deliver({ type: 'check', testId: run.testId, attemptId: run.attemptId, id: 1, app: scriptedApp, check: { matcher: 'toBeVisible' }, locator: missing, timeoutMs: 5000 })
  await nextTurn()
  const report = await run.finish()
  assert.deepEqual(report.observed?.map((failure) => [failure.class, failure.details?.['rule']]), [['not_awaited', 'R2']])
  assert.match(report.observed?.[0]?.message ?? '', /^Refused: R2 must-check\n.*was still running when the test's process said the test had ended\.\nAdd await before it\.$/)
})

test("a process that says the test failed keeps its own words for work still running, and the runner adds none of its own", async () => {
  const run = await scriptedTest()
  run.process.deliver({ type: 'check', testId: run.testId, attemptId: run.attemptId, id: 1, app: scriptedApp, check: { matcher: 'toBeVisible' }, locator: missing, timeoutMs: 5000 })
  await nextTurn()
  const own = { class: 'not_awaited', message: "expect(getByTestId('never-there')).toBeVisible() was still running when the test returned." } as const
  run.process.deliver({ type: 'test-finished', testId: run.testId, attemptId: run.attemptId, status: 'failed', failure: own, assertionCount: 0, durationMs: 0 })
  const report = await run.report
  assert.equal(report.failure?.message, own.message)
  assert.deepEqual((report.observed ?? []).filter((failure) => failure.message.includes("the test's process said the test had ended")), [])
})

test("a second word that the body ended changes nothing, and an honest end with nothing in flight passes as before", async () => {
  const run = await scriptedTest()
  const look = await run.command(1, { kind: 'observe', locator: save })
  assert.ok(look.ok)
  run.process.deliver({ type: 'test-finished', testId: run.testId, attemptId: run.attemptId, status: 'passed', assertionCount: 0, durationMs: 0 })
  const report = await run.finish()
  assert.equal(report.failure, undefined)
  assert.equal(report.observed, undefined, 'nothing was left in flight')
})

// Review finding 4: the end-of-body ask for pickers has a time of its own, outside the body's budget, and the test's
// timer stops once the body has returned: a body that ended in time is never failed for the ask, and a picker the page
// had already counted is never dropped for lack of time.
test("a picker counted as the body ends is reported though the test's time ran out meanwhile, and the test is not failed as over its budget", async () => {
  const pickers = { armFileChooser: () => ({ opened: new Promise<never>(() => {}), release: () => undefined }), unasked: () => new Promise<number>((resolve) => setTimeout(() => resolve(1), 300)) }
  const run = await scriptedTest({
    timeouts: { test: 400 },
    // The fake page with files that count one picker and answer after 300 ms; its own members keep the fake page as `this`.
    wrap: (page) =>
      new Proxy(page, {
        get: (target, key) => {
          if (key === 'files') return pickers
          const value: unknown = Reflect.get(target, key, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      }),
  })
  assert.ok((await run.command(1, { kind: 'observe', locator: save })).ok)
  await new Promise((resolve) => setTimeout(resolve, 250))
  const report = await run.finish()
  assert.equal(report.timedOut, false, 'the body ended in time')
  assert.equal(report.failure, undefined)
  assert.deepEqual(report.observed?.map((failure) => [failure.class, failure.details?.['rule']]), [['not_actionable', 'R8']])
})

// Review 3, finding 2: once the process says the body ended, the runner takes nothing more for the test. Whatever the
// process sends after its end goes nowhere near the page, and the test fails under R6, whatever the process said: the
// process is not the judge of when the test ended.
const afterEnd = /^Refused: R6 runner-judges\nThe process for this file sent (.+) after it said the test had ended, so Retest did not take it\.\nLet Retest's own calls end the test, which they do when its function returns\.$/

test('a command the process sends after it said the test passed fails the test under R6, and the page hears nothing of it', async () => {
  const seen: BrowserCommand['kind'][] = []
  const run = await scriptedTest({ fake: { onCommand: (command) => seen.push(command.kind) } })
  assert.ok((await run.command(1, { kind: 'observe', locator: save })).ok)
  // The end and the click in the same turn, as test code that sends the end itself and goes on would send them.
  run.process.deliver({ type: 'test-finished', testId: run.testId, attemptId: run.attemptId, status: 'passed', assertionCount: 0, durationMs: 0 })
  run.process.deliver({ type: 'command', testId: run.testId, attemptId: run.attemptId, id: 2, app: scriptedApp, command: { kind: 'click', locator: save }, timeoutMs: 500 })
  const report = await run.report
  assert.deepEqual([report.failure?.class, report.failure?.details?.['rule']], ['test_error', 'R6'], report.failure?.message)
  assert.equal(afterEnd.exec(report.failure?.message ?? '')?.[1], "getByTestId('save-task').click()", report.failure?.message)
  assert.equal(run.process.killed, true, 'its process is ended')
  assert.deepEqual(seen.filter((kind) => kind !== 'observe'), [], 'no click reached the page')
  assert.deepEqual(run.events.filter(({ body }) => body.type === 'action.completed' || body.type === 'action.failed'), [], 'nothing is written of the click')
})

test('a value assertion the process sends after it said the test passed is not written, and fails the test under R6', async () => {
  const run = await scriptedTest()
  assert.ok((await run.command(1, { kind: 'observe', locator: save })).ok)
  run.process.deliver({ type: 'test-finished', testId: run.testId, attemptId: run.attemptId, status: 'passed', assertionCount: 1, durationMs: 0 })
  run.event({ type: 'assertion.passed', testId: run.testId, attemptId: run.attemptId, matcher: 'toBe', expected: truncateText('2'), actual: truncateText('2'), attempts: 1, durationMs: 0 })
  const report = await run.report
  assert.deepEqual([report.failure?.class, report.failure?.details?.['rule']], ['test_error', 'R6'], report.failure?.message)
  assert.equal(afterEnd.exec(report.failure?.message ?? '')?.[1], 'assertion.passed', report.failure?.message)
  assert.deepEqual(run.events.filter(({ body }) => body.type === 'assertion.passed'), [], 'no pass is written')
})

test('a check the process sends once the report is written still fails the test under R6, and nothing looks at the page', async () => {
  const seen: BrowserCommand['kind'][] = []
  const run = await scriptedTest({ fake: { onCommand: (command) => seen.push(command.kind) } })
  // A body that sent nothing is reported at once, so the check arrives after the report.
  run.process.deliver({ type: 'test-finished', testId: run.testId, attemptId: run.attemptId, status: 'passed', assertionCount: 0, durationMs: 0 })
  const report = await run.report
  assert.equal(report.failure, undefined)
  run.process.deliver({ type: 'check', testId: run.testId, attemptId: run.attemptId, id: 2, app: scriptedApp, check: { matcher: 'toBeVisible' }, locator: save, timeoutMs: 500 })
  await nextTurn()
  const [late, ...more] = run.running.sentAfterReport
  assert.deepEqual([late?.class, late?.details?.['rule'], more.length], ['test_error', 'R6', 0], late?.message)
  assert.equal(afterEnd.exec(late?.message ?? '')?.[1], "expect(getByTestId('save-task')).toBeVisible()", late?.message)
  assert.equal(run.process.killed, true, 'its process is ended')
  assert.deepEqual(seen, [], 'nothing looked at the page')
  assert.deepEqual(run.process.sent.filter((message) => message.type === 'check-result'), [], 'the check was never made')
})

// The runner tells the process it heard the end and writes the report once the process says so back: messages arrive in
// the order they were sent, so a word test code sends right after the end is heard first, however fast the end's own
// work is.
test('the report waits for the process to say back that it heard the end, and a click sent before that fails the test', async () => {
  const seen: BrowserCommand['kind'][] = []
  const run = await scriptedTest({ fake: { onCommand: (command) => seen.push(command.kind) } })
  // A body that sent nothing asks the page nothing as it ends, so only the answer holds the report back.
  run.process.deliver({ type: 'test-finished', testId: run.testId, attemptId: run.attemptId, status: 'passed', assertionCount: 0, durationMs: 0 })
  assert.deepEqual(run.process.sent.filter((message) => message.type === 'end-heard'), [{ type: 'end-heard', testId: run.testId, attemptId: run.attemptId }])
  run.process.deliver({ type: 'command', testId: run.testId, attemptId: run.attemptId, id: 1, app: scriptedApp, command: { kind: 'click', locator: save }, timeoutMs: 500 })
  const report = await run.report
  assert.deepEqual([report.failure?.class, report.failure?.details?.['rule']], ['test_error', 'R6'], report.failure?.message)
  assert.deepEqual(seen, [], 'no click reached the page')
})

test('a process that says it heard an end Retest never told it of breaks the protocol', async () => {
  const run = await scriptedTest()
  run.process.deliver({ type: 'end-heard', testId: run.testId, attemptId: run.attemptId })
  const report = await run.report
  assert.equal(report.failure?.class, 'test_error')
  assert.match(report.failure?.message ?? '', /said it heard the end of a test Retest had not told it of/)
})
