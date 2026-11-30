import type { EvaluationRecord } from '../../src/protocol/evaluation.ts'
import type { HostCheckResult } from '../../src/protocol/host-check.ts'
import type { TestResult } from '../../src/protocol/result.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { testId } from '../../src/protocol/run-folder.ts'
import { countWarned, mustCheckWarning, testWarning } from '../../src/protocol/warnings.ts'
import { createAgentReporter } from '../../src/reporters/agent.ts'
import { buildReport } from '../../src/reporters/html/build-report.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { attemptWarning, unprovenReason } from '../../src/runner/must-check.ts'
import { runOutcome } from '../../src/runner/outcome.ts'
import { eventsOfType, runSupportFiles, supportFile, testNamed } from '../support/run-harness.ts'

// R2, must-check: the runner counts the checks it judged and decides whether a pass proved anything. A test that proved
// nothing passes with a warning, never a clean pass and never a failure; a setting makes warnings stop the run.

const noChecks = 'Warning: R2 must-check\nThere are no checks in this test.\nAdd an expect() on the page for what the person should see at the end.'
const pageNotChecked = 'Warning: R2 must-check\nNothing in this test checked the page.\nAdd an expect() on the page for what the person should see at the end.'

function writer(): { text: string; write: (chunk: string) => boolean } {
  const captured = { text: '', write: (chunk: string) => ((captured.text += chunk), true) }
  return captured
}

const hostCheck = (status: HostCheckResult['status']): HostCheckResult => ({ check: { kind: 'text', text: 'Save' }, app: 'page', status })

function evaluation(verdict: EvaluationRecord['verdict'], mode: EvaluationRecord['mode'] = 'required'): EvaluationRecord {
  return { checkId: 'evaluation-1', source: 'test', mode, verdict, criteria: [], criteriaSha256: '0'.repeat(64), evidence: [], durationMs: 1 }
}

describe('what a pass proved, from the runner\'s own records', () => {
  const none = { page: 0, value: 0 }

  test('a check the runner judged on the page, or a passed host check, proves the pass', () => {
    assert.equal(unprovenReason({ body: { page: 1, value: 0 }, hostChecks: [], evaluations: [] }), undefined)
    assert.equal(unprovenReason({ body: none, hostChecks: [hostCheck('passed')], evaluations: [evaluation('pass')] }), undefined)
  })

  test('no check at all is "no checks"', () => {
    assert.equal(unprovenReason({ body: none, hostChecks: [], evaluations: [] }), 'no_checks')
    assert.equal(unprovenReason({ body: none, hostChecks: [hostCheck('not_run')], evaluations: [evaluation('not_run')] }), 'no_checks')
  })

  test('value checks, AI checks, or both, never looked at the page', () => {
    assert.equal(unprovenReason({ body: { page: 0, value: 2 }, hostChecks: [], evaluations: [] }), 'page_not_checked')
    assert.equal(unprovenReason({ body: none, hostChecks: [], evaluations: [evaluation('pass')] }), 'page_not_checked')
    assert.equal(unprovenReason({ body: none, hostChecks: [], evaluations: [evaluation('fail', 'advisory')] }), 'page_not_checked')
    assert.equal(unprovenReason({ body: { page: 0, value: 1 }, hostChecks: [], evaluations: [evaluation('pass')] }), 'page_not_checked')
  })

  test('the warning names the rule, says why and what to do, at the test\'s own place, in the class a reader of 0.5 knows', () => {
    const location = { file: 'a.retest.ts', line: 3, column: 1 }
    assert.deepEqual(attemptWarning({ body: none, hostChecks: [], evaluations: [] }, location), { class: 'no_assertions', message: noChecks, location, details: { rule: 'R2' } })
    assert.equal(attemptWarning({ body: { page: 0, value: 1 }, hostChecks: [], evaluations: [] }, location)?.message, pageNotChecked)
    assert.equal(attemptWarning({ body: { page: 1, value: 0 }, hostChecks: [], evaluations: [] }, location), undefined)
  })

  test('only a passed test carries a warning: any other test\'s failure is its own', () => {
    const warning = mustCheckWarning('no_checks')
    assert.equal(testWarning({ status: 'passed', failure: warning }), warning)
    assert.equal(testWarning({ status: 'passed' }), undefined)
    assert.equal(testWarning({ status: 'failed', failure: warning }), undefined)
    assert.equal(countWarned([{ status: 'passed', failure: warning }, { status: 'passed' }, { status: 'failed', failure: warning }]), 1)
  })
})

describe('the run\'s outcome with warnings', () => {
  const warned: TestResult = {
    testId: 'a.retest.ts > acts',
    name: 'acts',
    file: 'a.retest.ts',
    location: { file: 'a.retest.ts', line: 3, column: 1 },
    attemptId: 'attempt',
    status: 'passed',
    durationMs: 1,
    assertionCount: 0,
    failure: mustCheckWarning('no_checks', { file: 'a.retest.ts', line: 3, column: 1 }),
    evidence: [],
  }
  const files = [{ file: 'a.retest.ts', collection: 'ok' as const, tests: [warned] }]
  const facts = { stoppedBy: undefined, runFailures: [], outputFailures: [], files }

  test('stays green: a warned test counts as passed, and the run has no failure of its own', () => {
    assert.deepEqual(runOutcome(facts), { status: 'passed', exitCode: 0, complete: true, counts: { passed: 1, failed: 0, error: 0, notRun: 0, inconclusive: 0 } })
  })

  test('with the setting, the run exits 2 with its own failure, and every test keeps its status', () => {
    const outcome = runOutcome({ ...facts, failOnWarnings: true })
    assert.deepEqual([outcome.status, outcome.exitCode, outcome.complete, outcome.counts.passed], ['error', 2, true, 1])
    assert.deepEqual(outcome.failure, {
      class: 'no_assertions',
      message: '1 test passed with a warning, and this run fails on warnings. Retest does not accept these tests as proof.',
      details: { rule: 'R2', warned: 1 },
    })
  })

  test('a failed test still decides exit 1, with the setting too', () => {
    const failed: TestResult = { ...warned, testId: 'a.retest.ts > fails', status: 'failed', failure: { class: 'check_failed', message: 'Expected 2, received 1.' } }
    const outcome = runOutcome({ ...facts, failOnWarnings: true, files: [{ file: 'a.retest.ts', collection: 'ok', tests: [warned, failed] }] })
    assert.equal(outcome.exitCode, 1)
    assert.equal(outcome.failure?.details?.['rule'], 'R2')
  })
})

describe('a run whose passes the runner did not all judge', async () => {
  const human = writer()
  const agent = writer()
  const reporters = [createHumanReporter({ stdout: human, stderr: human, color: false, runFolder: 'run' }), createAgentReporter({ stdout: agent, runFolder: 'run' })]
  const record = await runSupportFiles(['must-check.retest.ts', 'claims-unjudged-pass.retest.ts'], { reporters })
  const strict = await runSupportFiles(['must-check.retest.ts'], { failOnWarnings: true })

  test('a test that only acts passes with the warning that it has no checks, at its own line', () => {
    const acted = testNamed(record.result, 'acts and checks nothing')
    assert.deepEqual([acted.status, acted.assertionCount, acted.ending?.kind], ['passed', 0, 'passed'])
    assert.deepEqual(acted.failure, { class: 'no_assertions', message: noChecks, location: { file: supportFile('must-check.retest.ts'), line: 3, column: 1 }, details: { rule: 'R2' } })
  })

  test('a test whose only check is a value passes with the warning that nothing checked the page', () => {
    const valued = testNamed(record.result, 'checks only a value')
    assert.deepEqual([valued.status, valued.assertionCount, valued.failure?.message], ['passed', 1, pageNotChecked])
    assert.deepEqual(eventsOfType(record.events, 'assertion.passed').filter((event) => event.testId === valued.testId).map((event) => event.judgedBy), ['child'])
  })

  test('a test with a check the runner judged on the page is a clean pass', () => {
    const checked = testNamed(record.result, 'checks the page')
    assert.deepEqual([checked.status, checked.failure, checked.assertionCount], ['passed', undefined, 2])
  })

  test('a test file that reports a pass the runner did not judge gets no clean pass, and its claimed count is not kept', () => {
    const claimed = testNamed(record.result, 'claims three checks the runner never saw')
    assert.deepEqual([claimed.status, claimed.assertionCount, claimed.failure?.message], ['passed', 0, noChecks])
    assert.deepEqual(eventsOfType(record.events, 'assertion.passed').filter((event) => event.testId === claimed.testId), [])
  })

  test('each test.finished event carries the warning its result does', () => {
    for (const finished of eventsOfType(record.events, 'test.finished')) {
      const result = record.result.files.flatMap((file) => file.tests).find((each) => each.attemptId === finished.attemptId)
      assert.deepEqual([finished.status, finished.failure], [result?.status, result?.failure])
    }
  })

  test('a run with warnings and no failure stays green, and counts its warned tests apart', () => {
    assert.deepEqual([record.result.exitCode, record.result.status, record.result.failure], [0, 'passed', undefined])
    assert.deepEqual(record.result.counts, { passed: 4, failed: 0, error: 0, notRun: 0, inconclusive: 0 })
    assert.match(human.text, /\n {2}Tests +1 passed · 3 passed with a warning\n/)
    assert.match(agent.text, /^retest: 1 passed, 3 passed with a warning \(4\) in .*, exit 0\n/)
  })

  test('the human report prints each warning under its test, and again in one block at the end', () => {
    assert.match(human.text, /\n {4}! acts and checks nothing {2}[^\n]+ {2}passed with a warning\n {6}Warning: R2 must-check\n {6}There are no checks in this test\.\n {6}Add an expect\(\) on the page for what the person should see at the end\.\n/)
    assert.match(human.text, /\n {4}✓ checks the page {2}[^\n]+\n/)
    assert.doesNotMatch(human.text, /checks the page {2}[^\n]*\n {6}Warning/, 'a clean pass has no warning under it')
    const end = human.text.slice(human.text.indexOf('\n  Warnings  '))
    assert.match(end, /^\n {2}Warnings {2}3 tests passed with a warning\. Retest does not accept these tests as proof\.\n/)
    assert.match(end, /\n {4}! tests\/support\/files\/must-check\.retest\.ts › checks only a value {2}tests\/support\/files\/must-check\.retest\.ts:8\n {6}Warning: R2 must-check\n {6}Nothing in this test checked the page\.\n/)
    assert.equal(end.includes('checks the page '), false, 'a clean pass is not listed')
  })

  test('the agent report says it once at the top, then each warning under its test', () => {
    assert.match(agent.text, /\nwarning: 3 tests passed with a warning\. Retest does not accept these tests as proof\.\n/)
    assert.match(agent.text, /\nwarn tests\/support\/files\/claims-unjudged-pass\.retest\.ts:\d+ claims three checks the runner never saw\n {2}Warning: R2 must-check\n {2}There are no checks in this test\.\n/)
  })

  test('the HTML report shows warned tests under their own heading, never as clean passes', async () => {
    const page = await buildReport({ directory: record.folder, shown: 'run', source: 'result.json', result: record.result, events: record.events, warnings: [] })
    assert.match(page, /<h2 id="warnings">Warnings<\/h2><p>Retest does not accept these tests as proof\.<\/p>/)
    assert.equal(page.match(/<article class="test warned"/g)?.length, 3)
    assert.equal(page.match(/! Passed with a warning/g)?.length, 6, 'in each warned test\'s heading and in the table')
    assert.match(page, /<span class="warning-name">Warning: R2 must-check<\/span>/)
    assert.match(page, /Tests<\/span> 1 passed · 3 passed with a warning/)
    const outcome = /<script type="application\/json" id="retest-outcome">([^<]*)<\/script>/.exec(page)?.[1]
    assert.ok(outcome !== undefined, 'the report has its outcome data')
    assert.match(outcome, /"warned":true/)
  })

  test('with the setting, the same tests stop the run with exit 2, and each keeps its pass', () => {
    assert.deepEqual([strict.result.exitCode, strict.result.status, strict.result.complete], [2, 'error', true])
    assert.deepEqual([strict.result.failure?.class, strict.result.failure?.details], ['no_assertions', { rule: 'R2', warned: 2 }])
    assert.deepEqual(strict.result.files.flatMap((file) => file.tests).map((each) => each.status), ['passed', 'passed', 'passed'])
  })
})

describe('a test that failed', async () => {
  const file = supportFile('host-checks.retest.ts')
  const record = await runSupportFiles(['host-checks.retest.ts'], { hostChecks: { [testId(file, 'saves a task')]: [{ kind: 'text', text: 'SAVE', ignoreCase: true }] } })

  test('gets no warning on top of its failure', () => {
    const failed = testNamed(record.result, 'fails itself')
    assert.deepEqual([failed.status, failed.failure?.class], ['failed', 'check_failed'])
    assert.equal(String(failed.failure?.details?.['also'] ?? '').includes('R2'), false)
    assert.equal(failed.failure?.details?.['rule'], undefined)
  })

  test('while a test whose page a passed host check read is a clean pass beside its value check', () => {
    const saved = testNamed(record.result, 'saves a task')
    assert.deepEqual([saved.status, saved.failure], ['passed', undefined])
  })
})
