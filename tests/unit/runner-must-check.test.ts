import type { EvaluationRecord } from '../../src/protocol/evaluation.ts'
import type { HostCheckResult } from '../../src/protocol/host-check.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { RunResult, TestResult } from '../../src/protocol/result.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { testId } from '../../src/protocol/run-folder.ts'
import { parse } from '../../src/protocol/schema.ts'
import { runResultSchema } from '../../src/protocol/result.ts'
import { countRuleWarned, countWarned, isWarned, mustCheckWarning, proofNote, testWarning, warningLines } from '../../src/protocol/warnings.ts'
import { createAgentReporter } from '../../src/reporters/agent.ts'
import { buildReport } from '../../src/reporters/html/build-report.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { MatchedLocators } from '../../src/runner/matched-locators.ts'
import { attemptWarning, unprovenReason } from '../../src/runner/must-check.ts'
import { runOutcome } from '../../src/runner/outcome.ts'
import { eventsOfType, runSupportFiles, supportFile, testNamed } from '../support/run-harness.ts'
import { tempFolder } from '../support/temp-folder.ts'

// R2, must-check: the runner counts the checks it judged and decides whether a pass proved anything. A test that proved
// nothing passes with a warning, never a clean pass and never a failure; a strict run stops on a rule's warning.

const noChecks = 'Warning: R2 must-check\nThere are no checks in this test.\nAdd an expect() on the page for what the person should see at the end.'
const pageNotChecked = 'Warning: R2 must-check\nNothing in this test checked the page.\nAdd an expect() on the page for what the person should see at the end.'

function writer(): { text: string; write: (chunk: string) => boolean } {
  const captured = { text: '', write: (chunk: string) => ((captured.text += chunk), true) }
  return captured
}

const hostCheck = (status: HostCheckResult['status']): HostCheckResult => ({ check: { kind: 'text', text: 'Save' }, app: 'page', status })

function passedTest(name: string, extra: Partial<TestResult>): TestResult {
  return { testId: `a.retest.ts > ${name}`, name, file: 'a.retest.ts', location: { file: 'a.retest.ts', line: 1, column: 1 }, attemptId: `attempt ${name}`, status: 'passed', durationMs: 1, assertionCount: 1, evidence: [], ...extra }
}

function runOf(tests: TestResult[]): RunResult {
  return {
    schemaVersion: 1,
    runId: 'run',
    retestVersion: '0.0.0',
    startedAt: '2026-11-30T00:00:00.000Z',
    finishedAt: '2026-11-30T00:00:01.000Z',
    complete: true,
    status: 'passed',
    exitCode: 0,
    durationMs: 1000,
    browser: null,
    counts: { passed: tests.length, failed: 0, error: 0, notRun: 0, inconclusive: 0 },
    files: [{ file: 'a.retest.ts', collection: 'ok', tests }],
  }
}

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

  test('the warning names the rule and the reason, says why and what to do, at the test\'s own place', () => {
    const location = { file: 'a.retest.ts', line: 3, column: 1 }
    assert.deepEqual(attemptWarning({ body: none, hostChecks: [], evaluations: [] }, location), { rule: 'R2', reason: 'no_checks', message: noChecks, location })
    assert.deepEqual(attemptWarning({ body: { page: 0, value: 1 }, hostChecks: [], evaluations: [] }, location), { rule: 'R2', reason: 'page_not_checked', message: pageNotChecked, location })
    assert.equal(attemptWarning({ body: { page: 1, value: 0 }, hostChecks: [], evaluations: [] }, location), undefined)
  })

  test('a passed test with either kind of warning is warned; only a rule\'s warning is not accepted as proof', () => {
    const warning = mustCheckWarning('no_checks')
    const advisory = { warning: 'The advisory AI check evaluation-1 failed.' }
    assert.equal(testWarning({ warning }), warning)
    assert.deepEqual([isWarned({ status: 'passed', warning }), isWarned({ status: 'passed', evaluations: [advisory] }), isWarned({ status: 'passed' }), isWarned({ status: 'failed', evaluations: [advisory] })], [true, true, false, false])
    assert.deepEqual(warningLines({ status: 'passed', warning, evaluations: [advisory] }), [...noChecks.split('\n'), advisory.warning], 'both kinds in one place, the rule first')
    const tests = [{ status: 'passed' as const, warning }, { status: 'passed' as const, evaluations: [advisory] }, { status: 'passed' as const }]
    assert.deepEqual([countWarned(tests), countRuleWarned(tests)], [2, 1])
    assert.equal(proofNote({ ruleWarned: 2, warned: 2 }), 'Retest does not accept these tests as proof.')
    assert.equal(proofNote({ ruleWarned: 1, warned: 2 }), "Retest does not accept the 1 with a rule's warning as proof.")
    assert.equal(proofNote({ ruleWarned: 0, warned: 2 }), undefined)
  })

  test('a reader of schema v1 reads a warning, and a later kind of warning, with no change', () => {
    const later = { rule: 'R10', reason: 'survived_change', message: 'Warning: R10 survives\nThe test stayed green when Save was hidden.', details: { change: 'hid Save' } }
    const result: RunResult = { ...runOf([]), files: [{ file: 'a.retest.ts', collection: 'ok', tests: [passedTest('a', { warning: mustCheckWarning('no_checks') }), passedTest('b', { warning: later })] }] }
    assert.equal(parse(runResultSchema, result).ok, true)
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
    warning: mustCheckWarning('no_checks', { file: 'a.retest.ts', line: 3, column: 1 }),
    evidence: [],
  }
  const files = [{ file: 'a.retest.ts', collection: 'ok' as const, tests: [warned] }]
  const facts = { stoppedBy: undefined, runFailures: [], outputFailures: [], files }

  test('stays green: a warned test counts as passed, and the run has no failure of its own', () => {
    assert.deepEqual(runOutcome(facts), { status: 'passed', exitCode: 0, complete: true, counts: { passed: 1, failed: 0, error: 0, notRun: 0, inconclusive: 0 } })
  })

  test('with the setting, the run exits 2 with its own failure, and every test keeps its status', () => {
    const outcome = runOutcome({ ...facts, strict: true })
    assert.deepEqual([outcome.status, outcome.exitCode, outcome.complete, outcome.counts.passed], ['error', 2, true, 1])
    assert.deepEqual(outcome.failure, {
      class: 'no_assertions',
      message: '1 test passed with a warning, and this run is strict. Retest does not accept these tests as proof.',
      details: { rule: 'R2', warned: 1 },
    })
  })

  test('a failed test still decides exit 1, with the setting too', () => {
    const failed: TestResult = { ...warned, testId: 'a.retest.ts > fails', status: 'failed', failure: { class: 'check_failed', message: 'Expected 2, received 1.' } }
    const outcome = runOutcome({ ...facts, strict: true, files: [{ file: 'a.retest.ts', collection: 'ok', tests: [warned, failed] }] })
    assert.equal(outcome.exitCode, 1)
    assert.equal(outcome.failure?.details?.['rule'], 'R2')
  })
})

describe('a run whose passes the runner did not all judge', async () => {
  const human = writer()
  const agent = writer()
  const reporters = [createHumanReporter({ stdout: human, stderr: human, color: false, runFolder: 'run' }), createAgentReporter({ stdout: agent, runFolder: 'run' })]
  const record = await runSupportFiles(['must-check.retest.ts', 'claims-unjudged-pass.retest.ts'], { reporters })
  const strict = await runSupportFiles(['must-check.retest.ts'], { strict: true })

  test('a test that only acts passes with the warning that it has no checks, at its own line', () => {
    const acted = testNamed(record.result, 'acts and checks nothing')
    assert.deepEqual([acted.status, acted.assertionCount, acted.ending?.kind], ['passed', 0, 'passed'])
    assert.equal(acted.failure, undefined, 'a passed test has no failure')
    assert.deepEqual(acted.warning, { rule: 'R2', reason: 'no_checks', message: noChecks, location: { file: supportFile('must-check.retest.ts'), line: 3, column: 1 } })
  })

  test('a test whose only check is a value passes with the warning that nothing checked the page', () => {
    const valued = testNamed(record.result, 'checks only a value')
    assert.deepEqual([valued.status, valued.assertionCount, valued.failure, valued.warning?.reason, valued.warning?.message], ['passed', 1, undefined, 'page_not_checked', pageNotChecked])
    assert.deepEqual(eventsOfType(record.events, 'assertion.passed').filter((event) => event.testId === valued.testId).map((event) => event.judgedBy), ['child'])
  })

  test('a test with a check the runner judged on the page is a clean pass', () => {
    const checked = testNamed(record.result, 'checks the page')
    assert.deepEqual([checked.status, checked.failure, checked.warning, checked.assertionCount], ['passed', undefined, undefined, 2])
  })

  test('a test file that reports a pass the runner did not judge gets no clean pass, and its claimed count is not kept', () => {
    const claimed = testNamed(record.result, 'claims three checks the runner never saw')
    assert.deepEqual([claimed.status, claimed.assertionCount, claimed.failure, claimed.warning?.message], ['passed', 0, undefined, noChecks])
    assert.deepEqual(eventsOfType(record.events, 'assertion.passed').filter((event) => event.testId === claimed.testId), [])
  })

  test('each test.finished event carries the warning its result does', () => {
    for (const finished of eventsOfType(record.events, 'test.finished')) {
      const result = record.result.files.flatMap((file) => file.tests).find((each) => each.attemptId === finished.attemptId)
      assert.deepEqual([finished.status, finished.failure, finished.warning], [result?.status, result?.failure, result?.warning])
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
    assert.match(outcome, /"warned":true,"warning":\{"rule":"R2","reason":"no_checks"\}/)
  })

  test('with the setting, the same tests stop the run with exit 2, and each keeps its pass', () => {
    assert.deepEqual([strict.result.exitCode, strict.result.status, strict.result.complete], [2, 'error', true])
    assert.deepEqual([strict.result.failure?.class, strict.result.failure?.details], ['no_assertions', { rule: 'R2', warned: 2 }])
    assert.deepEqual(strict.result.files.flatMap((file) => file.tests).map((each) => each.status), ['passed', 'passed', 'passed'])
  })
})

describe('a rule\'s warning and an advisory AI check\'s, in one place', () => {
  const advisory = 'The advisory AI check evaluation-1 failed: the judge found "dark" not met.'
  const tests = [
    passedTest('proves nothing', { warning: mustCheckWarning('no_checks', { file: 'a.retest.ts', line: 3, column: 1 }) }),
    passedTest('looks dark', { evaluations: [{ ...evaluation('fail', 'advisory'), warning: advisory }] }),
    passedTest('checks the page', {}),
  ]
  const result = runOf(tests)

  test('the human report lists both under each test and at the end, and says which it does not accept as proof', () => {
    const human = writer()
    createHumanReporter({ stdout: human, stderr: human, color: false, runFolder: 'run' }).onRunEnd(result)
    const end = human.text.slice(human.text.indexOf('\n  Warnings  '))
    assert.match(end, /^\n {2}Warnings {2}2 tests passed with a warning\. Retest does not accept the 1 with a rule's warning as proof\.\n/)
    assert.match(end, /\n {4}! a\.retest\.ts › looks dark {2}a\.retest\.ts:1\n {6}! The advisory AI check evaluation-1 failed: /)
    assert.match(end, /\n {4}! a\.retest\.ts › proves nothing {2}a\.retest\.ts:1\n {6}Warning: R2 must-check\n/)
    assert.match(human.text, /\n {2}Tests +1 passed · 2 passed with a warning\n/)
  })

  test('the agent report and the HTML report count and show both', async () => {
    const agent = writer()
    createAgentReporter({ stdout: agent, runFolder: 'run' }).onRunEnd(result)
    assert.match(agent.text, /^retest: 1 passed, 2 passed with a warning \(3\) in .*\nwarning: 2 tests passed with a warning\. Retest does not accept the 1 with a rule's warning as proof\.\n/)
    assert.match(agent.text, /\nwarn a\.retest\.ts:1 looks dark\n {2}The advisory AI check evaluation-1 failed: /)
    const page = await buildReport({ directory: tempFolder('must-check-report-'), shown: 'run', source: 'result.json', result, events: [], warnings: [] })
    assert.equal(page.match(/<article class="test warned"/g)?.length, 2)
    assert.match(page, /<h2 id="warnings">Warnings<\/h2><p>Retest does not accept the 1 with a rule&#39;s warning as proof\.<\/p>/)
  })

  test('only a rule\'s warning stops a strict run', () => {
    const outcome = runOutcome({ stoppedBy: undefined, runFailures: [], outputFailures: [], files: result.files, strict: true })
    assert.deepEqual([outcome.exitCode, outcome.failure?.details], [2, { rule: 'R2', warned: 1 }])
    const advisoryOnly = runOf([passedTest('looks dark', { evaluations: [{ ...evaluation('fail', 'advisory'), warning: advisory }] })])
    assert.equal(runOutcome({ stoppedBy: undefined, runFailures: [], outputFailures: [], files: advisoryOnly.files, strict: true }).exitCode, 0)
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

// R2's third and fourth reasons: every check of the page passed on a locator that matched nothing in the whole test, or
// read a page a route of the test made up. A test with one check that proved something stays clean.
describe('checks of the page that proved nothing about the app', () => {
  const at = (line: number) => ({ file: 'checkout.retest.ts', line, column: 3 })
  const unmatched = { neverMatched: "getByTestId('eror-banner')", location: at(14) }
  const madeUp = { route: "'**/checkout'", address: 'http://127.0.0.1:4173/checkout', location: at(5) }
  const checks = (page: number, hollow: Parameters<typeof attemptWarning>[0]['body']['hollow']) => ({ body: { page, value: 0, ...(hollow === undefined ? {} : { hollow }) }, hostChecks: [], evaluations: [] })

  test('give their own reasons only when every check of the page is one of them', () => {
    assert.equal(unprovenReason(checks(1, [unmatched])), 'never_matched')
    assert.equal(unprovenReason(checks(1, [madeUp])), 'made_up_page')
    assert.equal(unprovenReason(checks(2, [unmatched, madeUp])), 'made_up_page')
    assert.equal(unprovenReason(checks(2, [unmatched])), undefined, 'one check that matched something proves it')
    assert.equal(unprovenReason({ ...checks(1, [unmatched]), hostChecks: [hostCheck('passed')] }), undefined, "a host's passed check proves it")
  })

  test('name what never matched, with its line, and say what to do', () => {
    const warning = attemptWarning(checks(1, [unmatched, { ...unmatched, location: at(20) }]), at(10))
    assert.deepEqual(warning, {
      rule: 'R2',
      reason: 'never_matched',
      message: "Warning: R2 must-check\nEvery check of the page in this test passed on a locator that matched nothing: getByTestId('eror-banner') matched nothing at any point in this test (checkout.retest.ts:14). A check on a locator that matches nothing passes whatever the app does.\nCheck the spelling, or first check that it is there.",
      location: at(10),
      details: { neverMatched: "getByTestId('eror-banner')" },
    })
  })

  test('name the route that made up the page, and both kinds together', () => {
    assert.equal(attemptWarning(checks(1, [madeUp]), at(3))?.message, "Warning: R2 must-check\nEvery check of the page in this test read a page the test's own route answered: the test's route for '**/checkout' answered http://127.0.0.1:4173/checkout (checkout.retest.ts:5). A check of a page the test's own route answered passes whatever the app does.\nCheck a page the app serves, and route only the requests that page makes.")
    const both = attemptWarning(checks(2, [madeUp, { ...madeUp, neverMatched: "getByTestId('eror-banner')", location: at(6) }]), at(3))
    assert.equal(both?.message, "Warning: R2 must-check\nEvery check of the page in this test read a page the test's own route answered, or passed on a locator that matched nothing: the test's route for '**/checkout' answered http://127.0.0.1:4173/checkout (checkout.retest.ts:5); getByTestId('eror-banner') matched nothing at any point in this test (checkout.retest.ts:6). Such a check passes whatever the app does.\nCheck a page the app serves, and first check that what you look for is there.")
    assert.deepEqual(both?.details, { neverMatched: "getByTestId('eror-banner')", routes: "'**/checkout'", addresses: 'http://127.0.0.1:4173/checkout' })
  })
})

describe('what an attempt found on its pages', () => {
  const cookies: LocatorRecipe = { by: 'testId', value: 'cookies' }
  const accept: LocatorRecipe = { by: 'role', role: 'button', name: 'Accept cookies', within: [{ by: 'testId', value: 'cookies' }] }

  test('an element found inside a locator was found for that locator too, and a pick stands for the locator without it', () => {
    const matched = new MatchedLocators()
    matched.add('web', accept)
    matched.add('web', { by: 'role', role: 'row', pick: 'first' })
    assert.equal(matched.has('web', cookies), true, 'a click on a button inside the cookie bar says the bar was there')
    assert.equal(matched.has('web', accept), true)
    assert.equal(matched.has('web', { by: 'role', role: 'row' }), true)
    assert.equal(matched.has('web', { by: 'role', role: 'row', pick: 2 }), false, 'the first row says nothing of the third')
    assert.equal(matched.has('admin', cookies), false, 'another app')
    assert.equal(matched.has('web', { ...cookies, frame: [{ by: 'css', selector: 'iframe' }] }), false, 'another frame')
  })

  test('an element found through or() says nothing of the locator before it', () => {
    const matched = new MatchedLocators()
    const help: LocatorRecipe = { by: 'testId', value: 'help' }
    matched.add('web', { by: 'or', locator: [{ by: 'testId', value: 'help' }], within: [{ by: 'testId', value: 'eror-banner' }] })
    assert.equal(matched.has('web', { by: 'testId', value: 'eror-banner' }), false, 'finding banner.or(help) may have found only help')
    assert.equal(matched.has('web', help), false)
  })

  test('a check that passed on nothing is hollow only while its locator never matched, and a made-up page always is', () => {
    const matched = new MatchedLocators()
    matched.add('web', cookies)
    const location = { file: 'a.retest.ts', line: 4, column: 3 }
    assert.deepEqual(matched.hollow([
      { app: 'web', locator: cookies, location, neverMatched: true },
      { app: 'web', locator: { by: 'testId', value: 'eror-banner' }, location, neverMatched: true },
      { app: 'web', locator: { by: 'testId', value: 'eror-banner' }, location, neverMatched: false },
      { app: 'web', location, neverMatched: false, madeUpBy: { route: "'**/*'", address: 'http://127.0.0.1:4173/' } },
    ]), [{ neverMatched: "getByTestId('eror-banner')", location }, { route: "'**/*'", address: 'http://127.0.0.1:4173/', location }])
  })
})
