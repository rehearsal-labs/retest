import type { RetestEvent } from '../../src/protocol/events.ts'
import type { RunResult } from '../../src/protocol/result.ts'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { runResultSchema } from '../../src/protocol/result.ts'
import { parse } from '../../src/protocol/schema.ts'
import { createAgentReporter } from '../../src/reporters/agent.ts'
import { formatGitHubAnnotations, formatGitHubSummary } from '../../src/reporters/github.ts'
import { testCard } from '../../src/reporters/failure-card.ts'
import { buildReport } from '../../src/reporters/html/build-report.ts'
import { renderCard } from '../../src/reporters/human-card.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { renderJunitXml } from '../../src/reporters/junit.ts'
import { recordEvents } from '../../src/reporters/run-record.ts'
import { createStyle } from '../../src/reporters/style.ts'
import { runTargets } from '../../src/reporters/targets.ts'
import { lastRunOf } from '../../src/runner/last-run.ts'
import { runOutcome } from '../../src/runner/outcome.ts'
import { inDeclarationOrder } from '../../src/runner/result-order.ts'
import { attemptKey, checkShard, parseCount, scheduleRun, selectionFingerprint, shardFiles, shardPlan, shardRepeatProblems } from '../../src/runner/schedule.ts'
import { mergeRuns } from '../../src/store/merge-runs.ts'
import { readEvents, readRunFolder } from '../../src/store/read-run-folder.ts'
import { rebuildResult } from '../../src/store/rebuild-result.ts'
import { at, configOf, planOf, registered, target } from '../support/plans.ts'
import { rebuildRecordedResult } from '../support/rebuild-recorded-result.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { fakeCli, playing, writeRunFolder } from './cli-fixtures.ts'
import { browserPath, capture, failingRun, file, passingRun, projectFolder, resultOf, stamp } from './reporters-fixtures.ts'

describe('sharding and repeat scheduling', () => {
  test('shardFiles splits files in fixed path order with every file once and none twice', () => {
    const files = ['tests/d.retest.ts', 'tests/b.retest.ts', 'tests/a.retest.ts', 'tests/c.retest.ts']
    const shares = [1, 2, 3].map((current) => shardFiles(files, { current, total: 3 }))
    assert.deepEqual(shares, [
      ['tests/a.retest.ts', 'tests/b.retest.ts'],
      ['tests/c.retest.ts'],
      ['tests/d.retest.ts'],
    ])
    assert.deepEqual(shares.flat(), [...files].sort())
    assert.deepEqual(shardFiles(['tests/a.retest.ts', 'tests/b.retest.ts'], { current: 3, total: 3 }), [])
  })

  test('shardRepeatProblems rejects out-of-range values with share wording', () => {
    assert.deepEqual(shardRepeatProblems({ current: 1, total: 3 }, 3), [])
    assert.match(shardRepeatProblems({ current: 4, total: 3 }, undefined)[0] ?? '', /shard 4\/3 names share 4 of 3\. Pick a share from 1 to 3\./)
    assert.equal(checkShard('2/1', '--shard'), '--shard 2/1 names share 2 of 1. Pick a share from 1 to 1.')
    assert.equal(checkShard('01/03', '--shard'), '--shard takes <share>/<shares> from 1, such as 1/3, not 01/03.')
    assert.equal(checkShard('', '--shard'), '--shard takes <share>/<shares> from 1, such as 1/3, not "".')
    assert.equal(parseCount('', '--repeat-each'), '--repeat-each takes a whole number from 1, not "".')
    assert.equal(parseCount('01', '--workers'), '--workers takes a whole number from 1, not 01.')
    assert.equal(parseCount('0', '--retries', 0, 100), 0)
    assert.match(shardRepeatProblems({ current: 0, total: 3 }, undefined)[0] ?? '', /from 1/)
    assert.match(shardRepeatProblems(undefined, 0)[0] ?? '', /from 1/)
  })

  test('selectionFingerprint distinguishes filters, strict mode, repeats and file lists, and shardPlan keeps borrowed setups only', () => {
    const config = configOf({ apps: { web: target('chromium') }, defaultApp: 'web', states: ['signed-in'] })
    const plan = planOf(config, {
      'tests/auth.retest.ts': [registered('signed-in', 2, { setup: true }), registered('extra', 5)],
      'tests/a.retest.ts': [registered('saves', 3, { state: 'signed-in' })],
      'tests/b.retest.ts': [registered('lists', 3)],
    })
    const whole = scheduleRun(plan, {}, true)
    const fpBase = selectionFingerprint(plan, whole, { total: 2, strict: false })
    assert.notEqual(fpBase, selectionFingerprint(plan, scheduleRun(plan, { grep: 'saves' }, true), { total: 2, strict: false }))
    assert.notEqual(fpBase, selectionFingerprint(plan, whole, { total: 2, strict: true }))
    assert.notEqual(fpBase, selectionFingerprint(plan, scheduleRun(plan, {}, true, undefined, 2), { total: 2, strict: false, repeatEach: 2 }))

    const sliced = shardPlan(plan, new Set(['tests/a.retest.ts']), {}, true)
    assert.deepEqual(sliced.plan.files.map((item) => item.file), ['tests/auth.retest.ts', 'tests/a.retest.ts'])
    const borrowedAuth = sliced.plan.files[0]
    assert.ok(borrowedAuth?.ok === true)
    assert.deepEqual(borrowedAuth.tests.map((item) => item.registered.name), ['signed-in'])
  })

  test('scheduleRun repeats non-setup tests n times, keeps setups once, and orders repeats', () => {
    const config = configOf({ apps: { web: target('chromium') }, defaultApp: 'web', states: ['signed-in'] })
    const plan = planOf(config, {
      'tests/auth.retest.ts': [registered('signed-in', 2, { setup: true })],
      'tests/a.retest.ts': [registered('saves', 3, { state: 'signed-in' })],
    })
    const schedule = scheduleRun(plan, {}, true, undefined, 3)
    const attempts = schedule.visits.flatMap((visit) => visit.attempts)
    assert.deepEqual(
      attempts.map((attempt) => [attempt.test.registered.name, attempt.repeat]),
      [['signed-in', undefined], ['saves', 1], ['saves', 2], ['saves', 3]],
    )
    assert.equal(new Set(attempts.map(attemptKey)).size, 4)

    const plannedFile = plan.files[1]
    assert.ok(plannedFile?.ok === true)
    const testEntry = plannedFile.tests[0]
    assert.ok(testEntry !== undefined)
    const unordered = [3, 1, 2].map((repeat) => ({
      testId: testEntry.testId,
      name: 'saves',
      file: testEntry.file,
      location: at(3),
      variant: { web: 'chromium' },
      variantKey: 'web=chromium',
      repeat,
      attemptId: `att${repeat}`,
      status: 'passed' as const,
      durationMs: 10,
      assertionCount: 1,
      evidence: [],
    }))
    assert.deepEqual(inDeclarationOrder(unordered, plannedFile.tests, true).map((item) => item.repeat), [1, 2, 3])
  })

  test('lastRunOf deduplicates repeated failures keeping worst status', () => {
    const base = { testId: 'tests/a.retest.ts > saves', name: 'saves', file: 'tests/a.retest.ts', location: at(3), durationMs: 1, assertionCount: 0, evidence: [] }
    const last = lastRunOf({
      runId: 'r1',
      finishedAt: '2026-12-07T00:00:00.000Z',
      files: [{
        file: 'tests/a.retest.ts',
        collection: 'ok',
        tests: [
          { ...base, repeat: 1, attemptId: 'a1', status: 'not_run' },
          { ...base, repeat: 2, attemptId: 'a2', status: 'failed' },
          { ...base, repeat: 3, attemptId: 'a3', status: 'error' },
        ],
      }],
    })
    assert.deepEqual(last.tests, [{ testId: base.testId, status: 'failed' }])
  })

  test('empty share exits 0 only when allowEmptyShare is true and nothing failed, and reporters guard on exitCode 0', () => {
    const empty = runOutcome({ stoppedBy: undefined, runFailures: [], outputFailures: [], allowEmptyShare: true, files: [] })
    assert.deepEqual([empty.exitCode, empty.status, empty.complete, empty.failure], [0, 'passed', true, undefined])

    const unmatched = runOutcome({ stoppedBy: undefined, runFailures: [], outputFailures: [], files: [] })
    assert.equal(unmatched.exitCode, 2)

    const broken = runOutcome({
      stoppedBy: undefined,
      runFailures: [],
      outputFailures: [],
      allowEmptyShare: true,
      files: [{ file: 'tests/broken.retest.ts', collection: 'failed', failure: { class: 'collection_failed', message: 'Syntax error.' }, tests: [] }],
    })
    assert.equal(broken.exitCode, 2)

    const result: RunResult = {
      schemaVersion: 1, runId: 'empty-3', retestVersion: '0.0.0', startedAt: '2026-12-07T00:00:00.000Z', finishedAt: '2026-12-07T00:00:00.001Z',
      complete: true, status: 'passed', exitCode: 0, durationMs: 1, browser: null, counts: empty.counts, shard: { current: 3, total: 3, fingerprint: 'fp' }, files: [],
    }
    const humanOut = capture()
    createHumanReporter({ stdout: humanOut, stderr: capture(), color: false, runFolder: 'out' }).onRunEnd(result)
    assert.match(humanOut.text, /Share 3\/3 has no tests to run\./)
    assert.match(humanOut.text, /Share\s+3\/3/)

    const agentOut = capture()
    createAgentReporter({ stdout: agentOut, runFolder: 'out' }).onRunEnd(result)
    assert.match(agentOut.text, /^retest: share 3\/3 has no tests to run in 1 ms, exit 0\n/)

    const failedEmpty: RunResult = { ...result, status: 'error', exitCode: 2, complete: false }
    const agentFail = capture()
    createAgentReporter({ stdout: agentFail, runFolder: 'out' }).onRunEnd(failedEmpty)
    assert.doesNotMatch(agentFail.text, /has no tests to run/)
    const humanFail = capture()
    createHumanReporter({ stdout: humanFail, stderr: capture(), color: false, runFolder: 'out' }).onRunEnd(failedEmpty)
    assert.doesNotMatch(humanFail.text, /has no tests to run/)
  })
})

describe('RunRecord, rebuildResult, reporters and inspect with repeats', () => {
  test('repeat failure shows repeat in agent, human card, HTML overview, inspect --repeat, and cut runs keep unstarted repeats', async () => {
    const root = projectFolder()
    const base = failingRun(root)
    const start = base.find((event) => event.type === 'run.started')
    const collection = base.find((event) => event.type === 'collection.completed')
    const testStart = base.find((event) => event.type === 'test.started')
    const assertionFail = base.find((event) => event.type === 'assertion.failed')
    const testFail = base.find((event) => event.type === 'test.finished' && event.status === 'failed')
    assert.ok(start?.type === 'run.started' && collection?.type === 'collection.completed' && testStart?.type === 'test.started' && assertionFail?.type === 'assertion.failed' && testFail?.type === 'test.finished')

    const { failure: _omit, ...testPassedBase } = testFail
    const events = stamp([
      { ...start, options: { ...start.options, repeatEach: 3 } },
      collection,
      { ...testStart, attemptId: 'rep1', repeat: 1 },
      { ...testPassedBase, attemptId: 'rep1', repeat: 1, status: 'passed' },
      { ...testStart, attemptId: 'rep2', repeat: 2 },
      { ...assertionFail, attemptId: 'rep2', repeat: 2 },
      { ...testFail, attemptId: 'rep2', repeat: 2, status: 'failed' },
      { ...testStart, attemptId: 'rep3', repeat: 3 },
      { ...testPassedBase, attemptId: 'rep3', repeat: 3, status: 'passed' },
      {
        type: 'run.finished',
        resultFacts: { startedAt: start.time, finishedAt: testFail.time },
        status: 'failed',
        exitCode: 1,
        complete: true,
        counts: { passed: 2, failed: 1, error: 0, notRun: 0, inconclusive: 0 },
        durationMs: 100,
      },
    ])

    const record = recordEvents([])
    for (const event of events) {
      record.add(event)
      if (event.type === 'test.finished') record.release(event)
    }
    assert.equal(record.test(testStart.testId, undefined, 1)?.events.length, 0)
    assert.equal(record.test(testStart.testId, undefined, 2)?.events.some((event) => event.type === 'assertion.failed'), true)
    assert.equal(record.test(testStart.testId, undefined, 3)?.events.length, 0)

    const rebuilt = rebuildRecordedResult(events)
    assert.equal(rebuilt.repeatEach, 3)
    assert.deepEqual(rebuilt.files[0]?.tests.map((item) => [item.repeat, item.status]), [[1, 'passed'], [2, 'failed'], [3, 'passed']])

    // Finding 9: cut run after repeat 1 keeps every unstarted repeat as not_run.
    const cutEvents = events.slice(0, 4)
    const cutRebuilt = rebuildResult(cutEvents)
    assert.equal(cutRebuilt.complete, false)
    assert.equal(cutRebuilt.exitCode, 2)
    assert.equal(cutRebuilt.counts.passed, 1)
    assert.equal(cutRebuilt.counts.notRun, collection.tests.length * 3 - 1)
    assert.deepEqual(
      cutRebuilt.files[0]?.tests.filter((item) => item.testId === testStart.testId).map((item) => [item.repeat, item.status]),
      [[1, 'passed'], [2, 'not_run'], [3, 'not_run']],
    )

    // Finding 5 & 6: agent reporter, human card, HTML overview and inspect --repeat.
    const agentOut = capture()
    const agent = createAgentReporter({ stdout: agentOut, runFolder: 'runs/rep' })
    for (const event of events) agent.onEvent(event)
    agent.onRunEnd(rebuilt)
    assert.match(agentOut.text, /\(repeat 2\)/)
    assert.match(agentOut.text, /next: .*--repeat 2 --json/)

    const failedTest = rebuilt.files[0]?.tests.find((item) => item.repeat === 2)
    assert.ok(failedTest !== undefined)
    const card = testCard(failedTest, { record, runFolder: 'runs/rep', targets: runTargets(record, rebuilt) })
    const rendered = renderCard(card, { style: createStyle(false), runFolder: 'runs/rep', rootDir: undefined })
    assert.match(rendered, /\(repeat 2\)/)
    assert.match(rendered, /--repeat 2/)

    // GitHub annotates each failed check of the repeat, and both CI reports name the repeat as the others do.
    const twice = events.flatMap((event): RetestEvent[] => (event.type === 'assertion.failed' ? [event, { ...event, failure: { ...event.failure, message: 'The count is wrong.' } }] : [event]))
    const ci = { record: recordEvents(twice.map((event, sequence) => ({ ...event, sequence }))), runFolder: 'runs/rep' }
    const annotations = formatGitHubAnnotations(rebuilt, ci).trim().split('\n')
    assert.deepEqual(annotations.map((line) => /saves a task \(repeat 2\): /.test(line)), [true, true])
    assert.match(annotations[1] ?? '', /The count is wrong\./)
    assert.match(formatGitHubSummary(rebuilt, ci), /saves a task \(repeat 2\)/)
    const junitNames = [...renderJunitXml(rebuilt, ci).matchAll(/<testcase [^>]*name="(saves a task[^"]*)"/g)].map((found) => found[1])
    assert.deepEqual(junitNames, ['saves a task (repeat 1)', 'saves a task (repeat 2)', 'saves a task (repeat 3)'])

    const dir = tempFolder('retest-repeat-inspect-')
    writeRunFolder(dir, 'rep', { events, result: rebuilt })
    const html = await buildReport({ directory: join(dir, 'rep'), shown: 'rep', source: 'result.json', result: rebuilt, events, warnings: [] })
    assert.match(html, /\(repeat 2\)/)

    const inspectOk = fakeCli({ cwd: dir })
    assert.equal(await inspectOk.cli(['inspect', 'rep', '--test', testStart.testId, '--repeat', '2', '--json']), 0, inspectOk.stderr.text)
    const inspected = JSON.parse(inspectOk.stdout.text) as { test: { repeat?: number; status: string } }
    assert.deepEqual([inspected.test.repeat, inspected.test.status], [2, 'failed'])

    const inspectAmbiguous = fakeCli({ cwd: dir })
    assert.equal(await inspectAmbiguous.cli(['inspect', 'rep', '--test', testStart.testId]), 2)
    assert.match(inspectAmbiguous.stderr.text, /3 repeats.*--repeat/)

    const inspectMissing = fakeCli({ cwd: dir })
    assert.equal(await inspectMissing.cli(['inspect', 'rep', '--test', testStart.testId, '--repeat', '9']), 2)
    assert.match(inspectMissing.stderr.text, /no repeat 9/)

    const inspectAlone = fakeCli({ cwd: dir })
    assert.equal(await inspectAlone.cli(['inspect', 'rep', '--repeat', '2']), 2)
    assert.match(inspectAlone.stderr.text, /needs --test/)
  })
})

describe('CLI validation and report merge', () => {
  const root = projectFolder()
  writeFileSync(join(root, 'examples', 'other.retest.ts'), '')

  test('run parses --shard and --repeat-each and rejects invalid forms', async () => {
    const ok = fakeCli({ cwd: root, runFiles: playing(passingRun(root)) })
    assert.equal(await ok.cli(['run', file, '--browser', browserPath, '--shard=1/2', '--repeat-each', '3']), 0)
    assert.deepEqual(ok.runs[0]?.options.shard, { current: 1, total: 2 })
    assert.equal(ok.runs[0]?.options.repeatEach, 3)

    for (const bad of [['--shard=0/2'], ['--shard=3/2'], ['--shard=abc'], ['--shard=01/02'], ['--repeat-each', '0'], ['--repeat-each', 'two'], ['--repeat-each', '02']]) {
      const fake = fakeCli({ cwd: root, runFiles: playing(passingRun(root)) })
      assert.equal(await fake.cli(['run', file, '--browser', browserPath, ...bad]), 2, bad.join(' '))
      assert.equal(fake.runs.length, 0)
    }
  })

  test('mergeRuns enforces fingerprints, recomputes exit codes, deduplicates failed setups, rejects unsafe paths, and writes run.outcome', async () => {
    const dir = tempFolder('retest-merge-unit-')
    const passEvents = passingRun(root)
    const failEvents = failingRun(root)

    function makeShare(
      name: string,
      events: RetestEvent[],
      shard: { current: number; total: number; fingerprint?: string },
      fileName: string,
      options: { omitResult?: boolean; mutateResult?: (result: RunResult) => RunResult } = {},
    ) {
      const { fingerprint, ...startedShard } = shard
      const renamed = events.map((event): RetestEvent => {
        if (event.type === 'run.started') return { ...event, files: [fileName], options: { ...event.options, shard: startedShard } }
        if (event.type === 'run.finished' && event.resultFacts !== undefined && fingerprint !== undefined) {
          return { ...event, resultFacts: { ...event.resultFacts, shardFingerprint: fingerprint } }
        }
        if (event.type === 'collection.completed') return { ...event, file: fileName, tests: event.tests.map((item) => ({ ...item, testId: item.testId.replace(file, fileName), location: { ...item.location, file: fileName } })) }
        if (event.type === 'test.started') return { ...event, file: fileName, testId: event.testId.replace(file, fileName), location: { ...itemLocation(event.location, fileName) } }
        if ('testId' in event && typeof event.testId === 'string') return { ...event, testId: event.testId.replace(file, fileName) }
        return event
      })
      const baseResult = resultOf(renamed)
      const result: RunResult = options.mutateResult ? options.mutateResult({ ...baseResult, shard }) : { ...baseResult, shard }
      return writeRunFolder(dir, name, options.omitResult === true ? { events: renamed } : { events: renamed, result })
    }

    function itemLocation<T extends { file: string }>(location: T, fileName: string): T {
      return { ...location, file: fileName }
    }

    const fp = 'same-selection-fp'
    const s1 = makeShare('s1', passEvents, { current: 1, total: 3, fingerprint: fp }, 'tests/a.retest.ts')
    const s2 = makeShare('s2', failEvents, { current: 2, total: 3, fingerprint: fp }, 'tests/b.retest.ts')
    const s3Events = stamp([
      { ...passEvents[0] as Extract<RetestEvent, { type: 'run.started' }>, files: [], options: { ...(passEvents[0] as Extract<RetestEvent, { type: 'run.started' }>).options, shard: { current: 3, total: 3 } } },
      { type: 'run.finished', status: 'passed', exitCode: 0, complete: true, counts: { passed: 0, failed: 0, error: 0, notRun: 0, inconclusive: 0 }, durationMs: 2 },
    ])
    const { failure: _noFailure, ...s3Base } = resultOf(s3Events)
    const s3 = writeRunFolder(dir, 's3', {
      events: s3Events,
      result: { ...s3Base, status: 'passed', exitCode: 0, complete: true, shard: { current: 3, total: 3, fingerprint: fp }, files: [] },
    })

    const read = (folder: string, shown = folder) => ({ shown, directory: folder, folder: readRunFolder(folder) })

    // Missing, duplicate, mismatched totals, unsharded, missing fingerprint, differing fingerprints, duplicate tests.
    assert.throws(() => mergeRuns([read(s1, 's1'), read(s3, 's3')]), /Share 2\/3 is missing\. Run it, or name its folder\./)
    const s1Of4 = makeShare('s1-of-4', passEvents, { current: 1, total: 4, fingerprint: 'other-total' }, 'tests/a.retest.ts')
    assert.throws(() => mergeRuns([read(s1Of4, 's1-of-4')]), /Shares 2\/4, 3\/4 and 4\/4 are missing/)
    assert.throws(() => mergeRuns([read(s1, 's1-a'), read(s1, 's1-b')]), /Share 1\/3 was given twice: s1-a and s1-b/)
    assert.throws(() => mergeRuns([read(s1, 's1'), read(s1Of4, 's1-of-4')]), /s1 is a share of 3, and s1-of-4 is share 1\/4/)

    const unsharded = writeRunFolder(dir, 'whole', { events: passEvents, result: resultOf(passEvents) })
    assert.throws(() => mergeRuns([read(unsharded, 'whole')]), /whole is not a share folder\. Pass folders created with retest run --shard\./)

    const s4Of3 = makeShare('s4-of-3', passEvents, { current: 4, total: 3, fingerprint: fp }, 'tests/d.retest.ts')
    assert.throws(() => mergeRuns([read(s1, 's1'), read(s2, 's2'), read(s3, 's3'), read(s4Of3, 's4-of-3')]), /s4-of-3 names share 4 of 3\. Merge only shares from 1 to 3\./)

    const s2NoFp = makeShare('s2-nofp', failEvents, { current: 2, total: 3 }, 'tests/b.retest.ts')
    assert.throws(() => mergeRuns([read(s1, 's1'), read(s2NoFp, 's2-nofp'), read(s3, 's3')]), /s2-nofp has no selection fingerprint/)

    const s2OtherFp = makeShare('s2-other', failEvents, { current: 2, total: 3, fingerprint: 'different-fp' }, 'tests/b.retest.ts')
    assert.throws(() => mergeRuns([read(s1, 's1'), read(s2OtherFp, 's2-other'), read(s3, 's3')]), /s1 and s2-other ran different test selections\. Run every share/)

    const s2SameTest = makeShare('s2-dup-test', passEvents, { current: 2, total: 3, fingerprint: fp }, 'tests/a.retest.ts')
    assert.throws(() => mergeRuns([read(s1, 's1'), read(s2SameTest, 's2-dup-test'), read(s3, 's3')]), /appears in both s1 and s2-dup-test/)

    // Finding 3: forged exitCode 0 with a failed test still merges to exitCode 1, and incomplete forged exitCode 0 merges to exitCode 2.
    const s2Forged = makeShare('s2-forged', failEvents, { current: 2, total: 3, fingerprint: fp }, 'tests/b.retest.ts', {
      mutateResult: (result) => {
        const { failure: _f, ...rest } = result
        return { ...rest, status: 'passed', exitCode: 0, complete: true }
      },
    })
    const forgedMerged = mergeRuns([read(s1, 's1'), read(s2Forged, 's2-forged'), read(s3, 's3')])
    assert.deepEqual([forgedMerged.result.exitCode, forgedMerged.result.status, forgedMerged.result.counts.failed], [1, 'failed', 1])

    const s2ForgedIncomplete = makeShare('s2-inc-0', passEvents, { current: 2, total: 3, fingerprint: fp }, 'tests/b.retest.ts', {
      mutateResult: (result) => ({ ...result, status: 'passed', exitCode: 0, complete: false }),
    })
    assert.equal(mergeRuns([read(s1, 's1'), read(s2ForgedIncomplete, 's2-inc-0'), read(s3, 's3')]).result.exitCode, 2)

    // Interrupted share (143) wins as worst exit code over failed (1) and passed (0).
    const s2Term = makeShare('s2-term', failEvents, { current: 2, total: 3, fingerprint: fp }, 'tests/b.retest.ts', {
      mutateResult: (result) => ({ ...result, status: 'interrupted', exitCode: 143, complete: false }),
    })
    assert.equal(mergeRuns([read(s1, 's1'), read(s2Term, 's2-term'), read(s3, 's3')]).result.exitCode, 143)

    // A file that failed in each of three shares keeps every share's failure.
    const brokenFile = (share: number) => (result: RunResult): RunResult => ({
      ...result,
      files: [...result.files, { file: 'tests/broken.retest.ts', collection: 'failed', tests: [], failure: { class: 'collection_failed', message: `share ${share} broke` } }],
    })
    const broken = [1, 2, 3].map((current) => makeShare(`broken-${current}`, current === 2 ? failEvents : passEvents, { current, total: 3, fingerprint: fp }, `tests/${current}.retest.ts`, { mutateResult: brokenFile(current) }))
    const brokenFailure = mergeRuns(broken.map((folder) => read(folder))).result.files.find((item) => item.file === 'tests/broken.retest.ts')?.failure
    assert.deepEqual([brokenFailure?.message, brokenFailure?.details?.['also']], ['share 1 broke', 'collection_failed: share 2 broke\ncollection_failed: share 3 broke'])

    // Full merge of s1, s2, s3 has exitCode 1 and uses wall-clock duration instead of summing parallel shares.
    const normalMerged = mergeRuns([read(s1, 's1'), read(s2, 's2'), read(s3, 's3')])
    assert.equal(normalMerged.result.exitCode, 1)
    assert.equal(normalMerged.result.durationMs, Math.max(readRunFolder(s1).result.durationMs, readRunFolder(s2).result.durationMs, readRunFolder(s3).result.durationMs))

    // Incomplete share forces exitCode 2 and complete false (R4).
    const s2Cut = makeShare('s2-cut', passEvents, { current: 2, total: 3, fingerprint: fp }, 'tests/b.retest.ts', { omitResult: true })
    const cutMerged = mergeRuns([read(s1, 's1'), read(s2Cut, 's2-cut'), read(s3, 's3')])
    assert.deepEqual([cutMerged.result.complete, cutMerged.result.exitCode], [false, 2])

    // Finding 8: a setup test that passed in share 1 and failed in share 2 counts once as failed with share 2's own screenshot only.
    const setupFailEvents = failEvents.map((event): RetestEvent => {
      if (event.type === 'run.started') return { ...event, files: ['tests/setup.retest.ts'], options: { ...event.options, shard: { current: 2, total: 2 } } }
      if (event.type === 'collection.completed') return { ...event, file: 'tests/setup.retest.ts', tests: event.tests.map((item) => ({ ...item, setup: true as const, testId: item.testId.replace(file, 'tests/setup.retest.ts'), location: { ...item.location, file: 'tests/setup.retest.ts' } })) }
      if (event.type === 'test.started') return { ...event, file: 'tests/setup.retest.ts', setup: true as const, attemptId: 'setup-fail-att', testId: event.testId.replace(file, 'tests/setup.retest.ts'), location: { ...event.location, file: 'tests/setup.retest.ts' } }
      if (event.type === 'evidence.captured') return { ...event, attemptId: 'setup-fail-att', path: 'artifacts/from-share-2.png', testId: event.testId.replace(file, 'tests/setup.retest.ts') }
      if ('testId' in event && typeof event.testId === 'string') return { ...event, attemptId: 'setup-fail-att', testId: event.testId.replace(file, 'tests/setup.retest.ts') }
      return event
    })
    const setupPassEvents = failEvents.map((event): RetestEvent => {
      if (event.type === 'run.started') return { ...event, files: ['tests/setup.retest.ts'], options: { ...event.options, shard: { current: 1, total: 2 } } }
      if (event.type === 'collection.completed') return { ...event, file: 'tests/setup.retest.ts', tests: event.tests.map((item) => ({ ...item, setup: true as const, testId: item.testId.replace(file, 'tests/setup.retest.ts'), location: { ...item.location, file: 'tests/setup.retest.ts' } })) }
      if (event.type === 'test.started') return { ...event, file: 'tests/setup.retest.ts', setup: true as const, attemptId: 'setup-pass-att', testId: event.testId.replace(file, 'tests/setup.retest.ts'), location: { ...event.location, file: 'tests/setup.retest.ts' } }
      if (event.type === 'evidence.captured') return { ...event, attemptId: 'setup-pass-att', path: 'artifacts/from-share-1.png', testId: event.testId.replace(file, 'tests/setup.retest.ts') }
      if (event.type === 'test.finished') {
        const { failure: _f, ...passed } = event
        return { ...passed, status: 'passed', attemptId: 'setup-pass-att', testId: event.testId.replace(file, 'tests/setup.retest.ts') }
      }
      if ('testId' in event && typeof event.testId === 'string') return { ...event, attemptId: 'setup-pass-att', testId: event.testId.replace(file, 'tests/setup.retest.ts') }
      return event
    })
    // Share 1 also retried its setup, so the copy the merge drops has two tries.
    const retriedPassEvents = setupPassEvents.flatMap((event): RetestEvent[] => {
      if (event.type === 'test.started') return [event, { ...event, attemptId: 'setup-pass-retry', retry: 1 }]
      return event.type === 'test.finished' ? [event, { ...event, attemptId: 'setup-pass-retry' }] : [event]
    }).map((event, sequence) => ({ ...event, sequence }))
    const setupBase1 = resultOf(setupPassEvents)
    const setupBase2 = resultOf(setupFailEvents)
    const setupShare1 = writeRunFolder(dir, 'setup-1', {
      events: retriedPassEvents,
      result: { ...setupBase1, status: 'passed', exitCode: 0, shard: { current: 1, total: 2, fingerprint: 'setup-fp' }, files: setupBase1.files.map((f) => ({ ...f, tests: f.tests.map((t) => ({ ...t, setup: true as const, status: 'passed' as const, evidence: [{ kind: 'screenshot' as const, path: 'artifacts/from-share-1.png' }] })) })) },
    })
    const setupShare2 = writeRunFolder(dir, 'setup-2', {
      events: setupFailEvents,
      result: { ...setupBase2, shard: { current: 2, total: 2, fingerprint: 'setup-fp' }, files: setupBase2.files.map((f) => ({ ...f, tests: f.tests.map((t) => ({ ...t, setup: true as const, evidence: [{ kind: 'screenshot' as const, path: 'artifacts/from-share-2.png' }] })) })) },
    })
    const setupMerged = mergeRuns([read(setupShare1, 'setup-1'), read(setupShare2, 'setup-2')])
    const mergedSetups = setupMerged.result.files.flatMap((f) => f.tests).filter((t) => t.setup === true)
    assert.equal(mergedSetups.length, setupBase2.files.flatMap((f) => f.tests).length)
    const failedSetup = mergedSetups.find((t) => t.status === 'failed')
    assert.ok(failedSetup !== undefined)
    const setupRecord = recordEvents(setupMerged.events)
    const card = testCard(failedSetup, { record: setupRecord, runFolder: 'merged', targets: runTargets(setupRecord, setupMerged.result) })
    assert.deepEqual(card.screenshots, [join('merged', 'artifacts/from-share-2.png')])
    const dropped = setupMerged.events.flatMap((event) => ('attemptId' in event && typeof event.attemptId === 'string' && event.attemptId.startsWith('setup-pass') ? [event.attemptId] : []))
    assert.deepEqual(dropped, [], 'no try of the dropped copy stays, its retry included')

    // Finding 11: crafted artifact path (`events.jsonl` or symlink) is refused with a plain sentence naming folder and path.
    makeShare('s2-crafted', failEvents, { current: 2, total: 3, fingerprint: fp }, 'tests/b.retest.ts', {
      mutateResult: (result) => ({ ...result, files: result.files.map((f) => ({ ...f, tests: f.tests.map((t) => ({ ...t, evidence: [{ kind: 'screenshot' as const, path: 'events.jsonl' }] })) })) }),
    })
    const craftedCli = fakeCli({ cwd: dir })
    assert.equal(await craftedCli.cli(['report', 'merge', 's1', 's2-crafted', 's3', '--output', 'out-crafted']), 2)
    assert.match(craftedCli.stderr.text, /s2-crafted names "events\.jsonl", which the merge cannot copy/)
    assert.equal(existsSync(join(dir, 'out-crafted')), false)

    const outside = join(dir, 'secret.txt')
    writeFileSync(outside, 'secret')
    const linked = makeShare('s2-link', failEvents, { current: 2, total: 3, fingerprint: fp }, 'tests/b.retest.ts', {
      mutateResult: (result) => ({ ...result, files: result.files.map((f) => ({ ...f, tests: f.tests.map((t) => ({ ...t, evidence: [{ kind: 'screenshot' as const, path: 'artifacts/link.png' }] })) })) }),
    })
    mkdirSync(join(linked, 'artifacts'), { recursive: true })
    symlinkSync(outside, join(linked, 'artifacts', 'link.png'))
    const linkCli = fakeCli({ cwd: dir })
    assert.equal(await linkCli.cli(['report', 'merge', 's1', 's2-link', 's3', '--output', 'out-link']), 2)
    assert.match(linkCli.stderr.text, /s2-link names "artifacts\/link\.png", which the merge cannot copy/)
    assert.equal(existsSync(join(dir, 'out-link')), false)

    // Finding 12: cut result.json names the share folder.
    const badJsonDir = join(dir, 'bad-json')
    mkdirSync(badJsonDir)
    writeFileSync(join(badJsonDir, 'result.json'), '{cut')
    const badJsonCli = fakeCli({ cwd: dir })
    assert.equal(await badJsonCli.cli(['report', 'merge', 's1', 'bad-json', 's3', '--output', 'out-bad-json']), 2)
    assert.match(badJsonCli.stderr.text, /bad-json.*not valid JSON/)

    // Full merge via CLI writes report.html, events.jsonl (with run.outcome), result.json and exits 1 (worst of 0, 1, 0).
    const mergedDir = join(dir, 'merged')
    const cli = fakeCli({ cwd: dir })
    const code = await cli.cli(['report', 'merge', 's2', 's1', 's3', '--output', 'merged'])
    assert.equal(code, 1, cli.stderr.text)
    assert.match(cli.stdout.text, /tests\/a\.retest\.ts/)
    assert.match(cli.stdout.text, /tests\/b\.retest\.ts/)
    assert.match(cli.stdout.text, /Exit\s+1/)
    assert.ok(cli.stdout.text.includes(`  Report  ${join('merged', 'report.html')}\n`), cli.stdout.text)
    assert.equal(existsSync(join(mergedDir, 'report.html')), true)
    assert.equal(existsSync(join(mergedDir, 'result.json')), true)
    const parsedResult = parse(runResultSchema, JSON.parse(readFileSync(join(mergedDir, 'result.json'), 'utf8')))
    assert.ok(parsedResult.ok)
    assert.deepEqual(parsedResult.value.counts, { passed: 3, failed: 1, error: 0, notRun: 0, inconclusive: 0 })
    const reading = readEvents(readFileSync(join(mergedDir, 'events.jsonl'), 'utf8'))
    assert.ok(reading.ok)
    for (const event of reading.events) assert.ok(parse(retestEventSchema, event).ok)
    assert.equal(reading.events.at(-1)?.type, 'run.outcome')

    // CLI exits 2 and names missing share when one is omitted.
    const missing = fakeCli({ cwd: dir })
    assert.equal(await missing.cli(['report', 'merge', 's1', 's3', '--output', 'out-missing']), 2)
    assert.match(missing.stderr.text, /Share 2\/3 is missing/)
    assert.equal(existsSync(join(dir, 'out-missing')), false)

    // --output without merge is rejected.
    const badFlag = fakeCli({ cwd: dir })
    mkdirSync(join(dir, 'unused'))
    assert.equal(await badFlag.cli(['report', 's1', '--output', 'unused']), 2)
    assert.match(badFlag.stderr.text, /--output goes with report merge only/)
  })
})
