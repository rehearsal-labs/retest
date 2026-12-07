import type { RetestEvent } from '../../src/protocol/events.ts'
import type { RunResult } from '../../src/protocol/result.ts'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { runResultSchema } from '../../src/protocol/result.ts'
import { parse } from '../../src/protocol/schema.ts'
import { createAgentReporter } from '../../src/reporters/agent.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { recordEvents } from '../../src/reporters/run-record.ts'
import { lastRunOf } from '../../src/runner/last-run.ts'
import { runOutcome } from '../../src/runner/outcome.ts'
import { inDeclarationOrder } from '../../src/runner/result-order.ts'
import { attemptKey, scheduleRun, shardFiles, shardRepeatProblems } from '../../src/runner/schedule.ts'
import { mergeRuns } from '../../src/store/merge-runs.ts'
import { readEvents, readRunFolder } from '../../src/store/read-run-folder.ts'
import { rebuildRecordedResult, rebuildResult } from '../../src/store/rebuild-result.ts'
import { at, configOf, planOf, registered, target } from '../support/plans.ts'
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

  test('shardRepeatProblems rejects out-of-range values', () => {
    assert.deepEqual(shardRepeatProblems({ current: 1, total: 3 }, 3), [])
    assert.match(shardRepeatProblems({ current: 4, total: 3 }, undefined)[0]?.message ?? '', /greater than total 3/)
    assert.match(shardRepeatProblems({ current: 0, total: 3 }, undefined)[0]?.message ?? '', /from 1/)
    assert.match(shardRepeatProblems(undefined, 0)[0]?.message ?? '', /from 1/)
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

  test('empty shard exits 0 cleanly unless something failed, and reporters say so', () => {
    const empty = runOutcome({ stoppedBy: undefined, runFailures: [], outputFailures: [], shard: { current: 3, total: 3 }, files: [] })
    assert.deepEqual([empty.exitCode, empty.status, empty.complete, empty.failure], [0, 'passed', true, undefined])

    const broken = runOutcome({
      stoppedBy: undefined,
      runFailures: [],
      outputFailures: [],
      shard: { current: 2, total: 3 },
      files: [{ file: 'tests/broken.retest.ts', collection: 'failed', failure: { class: 'collection_failed', message: 'Syntax error.' }, tests: [] }],
    })
    assert.equal(broken.exitCode, 2)

    const result: RunResult = {
      schemaVersion: 1, runId: 'empty-3', retestVersion: '0.0.0', startedAt: '2026-12-07T00:00:00.000Z', finishedAt: '2026-12-07T00:00:00.001Z',
      complete: true, status: 'passed', exitCode: 0, durationMs: 1, browser: null, counts: empty.counts, shard: { current: 3, total: 3 }, files: [],
    }
    const humanOut = capture()
    createHumanReporter({ stdout: humanOut, stderr: capture(), color: false, runFolder: 'out' }).onRunEnd(result)
    assert.match(humanOut.text, /Share 3\/3 has no tests to run\./)
    assert.match(humanOut.text, /Share\s+3\/3/)

    const agentOut = capture()
    createAgentReporter({ stdout: agentOut, runFolder: 'out' }).onRunEnd(result)
    assert.match(agentOut.text, /^retest: share 3\/3 has no tests to run in 1 ms, exit 0\n/)
  })
})

describe('RunRecord and rebuildResult with repeats', () => {
  test('a passing later repeat does not wipe an earlier failed repeat from RunRecord', () => {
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
    assert.equal(rebuildResult(events).files[0]?.tests.length, 3)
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

    for (const bad of [['--shard=0/2'], ['--shard=3/2'], ['--shard=abc'], ['--repeat-each', '0'], ['--repeat-each', 'two']]) {
      const fake = fakeCli({ cwd: root, runFiles: playing(passingRun(root)) })
      assert.equal(await fake.cli(['run', file, '--browser', browserPath, ...bad]), 2, bad.join(' '))
      assert.equal(fake.runs.length, 0)
    }
  })

  test('mergeRuns merges shares, enforces missing shares (R4), and report merge writes terminal + HTML', async () => {
    const dir = tempFolder('retest-merge-unit-')
    const passEvents = passingRun(root)
    const failEvents = failingRun(root)

    function makeShare(name: string, events: RetestEvent[], shard: { current: number; total: number }, fileName: string, omitResult = false) {
      const renamed = events.map((event): RetestEvent => {
        if (event.type === 'run.started') return { ...event, files: [fileName], options: { ...event.options, shard } }
        if (event.type === 'collection.completed') return { ...event, file: fileName, tests: event.tests.map((item) => ({ ...item, testId: item.testId.replace(file, fileName), location: { ...item.location, file: fileName } })) }
        if (event.type === 'test.started') return { ...event, file: fileName, testId: event.testId.replace(file, fileName), location: { ...event.location, file: fileName } }
        if ('testId' in event && typeof event.testId === 'string') return { ...event, testId: event.testId.replace(file, fileName) }
        return event
      })
      const baseResult = resultOf(renamed)
      const result: RunResult = { ...baseResult, shard }
      return writeRunFolder(dir, name, omitResult ? { events: renamed } : { events: renamed, result })
    }

    const s1 = makeShare('s1', passEvents, { current: 1, total: 3 }, 'tests/a.retest.ts')
    const s2 = makeShare('s2', failEvents, { current: 2, total: 3 }, 'tests/b.retest.ts')
    const s3Events = stamp([
      { ...passEvents[0] as Extract<RetestEvent, { type: 'run.started' }>, files: [], options: { ...(passEvents[0] as Extract<RetestEvent, { type: 'run.started' }>).options, shard: { current: 3, total: 3 } } },
      { type: 'run.finished', status: 'passed', exitCode: 0, complete: true, counts: { passed: 0, failed: 0, error: 0, notRun: 0, inconclusive: 0 }, durationMs: 2 },
    ])
    const { failure: _noFailure, ...s3Base } = resultOf(s3Events)
    const s3 = writeRunFolder(dir, 's3', {
      events: s3Events,
      result: { ...s3Base, status: 'passed', exitCode: 0, complete: true, shard: { current: 3, total: 3 }, files: [] },
    })

    // Missing share 2/3 must throw naming 2/3.
    const read = (folder: string) => ({ shown: folder, directory: folder, folder: readRunFolder(folder) })
    assert.throws(() => mergeRuns([read(s1), read(s3)]), /Missing share 2\/3/)

    // Multiple missing shares are all named, duplicate shares and mismatched totals fail.
    const s1Of4 = makeShare('s1-of-4', passEvents, { current: 1, total: 4 }, 'tests/a.retest.ts')
    assert.throws(() => mergeRuns([read(s1Of4)]), /Missing shares 2\/4, 3\/4 and 4\/4/)
    assert.throws(() => mergeRuns([read(s1), read(s1)]), /Share 1\/3 was given more than once/)
    assert.throws(() => mergeRuns([read(s1), read(s1Of4)]), /not a share of 3/)

    // Interrupted share (143) wins as worst exit code over failed (1) and passed (0).
    const s2Term = writeRunFolder(dir, 's2-term', {
      events: failEvents,
      result: { ...resultOf(failEvents), status: 'interrupted', exitCode: 143, complete: false, shard: { current: 2, total: 3 } },
    })
    assert.equal(mergeRuns([read(s1), read(s2Term), read(s3)]).result.exitCode, 143)

    // Full merge of s1, s2, s3 has exitCode 1.
    assert.equal(mergeRuns([read(s1), read(s2), read(s3)]).result.exitCode, 1)

    // Incomplete share forces exitCode 2 and complete false (R4).
    const s2Cut = makeShare('s2-cut', passEvents, { current: 2, total: 3 }, 'tests/b.retest.ts', true)
    const cutMerged = mergeRuns([read(s1), read(s2Cut), read(s3)])
    assert.deepEqual([cutMerged.result.complete, cutMerged.result.exitCode], [false, 2])

    // Full merge via CLI writes report.html, events.jsonl, result.json and exits 1 (worst of 0, 1, 0).
    const mergedDir = join(dir, 'merged')
    const cli = fakeCli({ cwd: dir })
    const code = await cli.cli(['report', 'merge', 's2', 's1', 's3', '--output', 'merged'])
    assert.equal(code, 1, cli.stderr.text)
    assert.match(cli.stdout.text, /tests\/a\.retest\.ts/)
    assert.match(cli.stdout.text, /tests\/b\.retest\.ts/)
    assert.match(cli.stdout.text, /Exit\s+1/)
    assert.match(cli.stdout.text, /Report\s+merged\/report\.html/)
    assert.equal(existsSync(join(mergedDir, 'report.html')), true)
    assert.equal(existsSync(join(mergedDir, 'result.json')), true)
    const parsedResult = parse(runResultSchema, JSON.parse(readFileSync(join(mergedDir, 'result.json'), 'utf8')))
    assert.ok(parsedResult.ok)
    assert.deepEqual(parsedResult.value.counts, { passed: 3, failed: 1, error: 0, notRun: 0, inconclusive: 0 })
    const reading = readEvents(readFileSync(join(mergedDir, 'events.jsonl'), 'utf8'))
    assert.ok(reading.ok)
    for (const event of reading.events) assert.ok(parse(retestEventSchema, event).ok)

    // CLI exits 2 and names missing share when one is omitted.
    const missing = fakeCli({ cwd: dir })
    assert.equal(await missing.cli(['report', 'merge', 's1', 's3', '--output', 'out-missing']), 2)
    assert.match(missing.stderr.text, /Missing share 2\/3/)
    assert.equal(existsSync(join(dir, 'out-missing')), false)

    // --output without merge is rejected.
    const badFlag = fakeCli({ cwd: dir })
    mkdirSync(join(dir, 'unused'))
    assert.equal(await badFlag.cli(['report', 's1', '--output', 'unused']), 2)
    assert.match(badFlag.stderr.text, /--output goes with report merge only/)
  })
})
