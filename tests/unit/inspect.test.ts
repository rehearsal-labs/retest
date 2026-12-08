import type { TestReport } from '../../src/cli/commands/inspect.ts'
import type { TimelineEvent } from '../../src/cli/inspect/looks.ts'
import type { EventBody, RetestEvent } from '../../src/protocol/events.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { ObservedRecord } from '../../src/protocol/observation-record.ts'
import type { TestResult } from '../../src/protocol/result.ts'
import type { TestEvent } from '../../src/reporters/run-record.ts'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { describe, test } from 'node:test'
import { describeObserved, timelineEntries } from '../../src/cli/inspect/looks.ts'
import { renderTimeline } from '../../src/cli/inspect/test-timeline.ts'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { truncateText } from '../../src/protocol/failures.ts'
import { runResultSchema } from '../../src/protocol/result.ts'
import { parse } from '../../src/protocol/schema.ts'
import { commandPath, shellQuote } from '../../src/reporters/commands.ts'
import { recordEvents } from '../../src/reporters/run-record.ts'
import { createStyle } from '../../src/reporters/style.ts'
import { rebuildResult } from '../../src/store/rebuild-result.ts'
import { fakeCli, writeRunFolder } from './cli-fixtures.ts'
import { actionsPassRun, checkIgnoredRun, preferencesProject, savesPreferences } from './reporters-action-fixtures.ts'
import {
  failingRun,
  lateError,
  lateErrorRun,
  launchFailureRun,
  passingRun,
  plain,
  projectFolder,
  resultOf,
  savesTask,
  showsCount,
  stamp,
} from './reporters-fixtures.ts'
import {
  checkoutProject,
  hostCheckFailureRun,
  hostCheckResult,
  hostChecksPassRun,
  observed,
  onThanks,
  placesOrder,
} from './reporters-host-check-fixtures.ts'
import { savesTask as variantSavesTask, signsIn, variantProject, variantResult, variantRun } from './reporters-variant-fixtures.ts'

describe('inspect command', () => {
  const root = projectFolder()
  const runs = join(root, 'runs')
  mkdirSync(runs)
  const runsName = relative(root, runs)

  const failing = failingRun(root)
  const finished = writeRunFolder(runs, 'finished', { events: failing, result: resultOf(failing) })
  const killedEvents = failing.slice(
    0,
    failing.findIndex((event) => event.type === 'assertion.failed'),
  )
  const killed = writeRunFolder(runs, 'killed', { events: killedEvents, tail: '{"schemaVersion":1,"runId":"run-1","seq' })
  const passedButUnwritten = writeRunFolder(runs, 'unwritten', { events: passingRun(root) })
  const empty = writeRunFolder(runs, 'empty', { events: [] })
  const killedAfterFileFailed = writeRunFolder(runs, 'killed-after-file-failed', { events: lateErrorRun(root).slice(0, -1) })
  const launchEvents = launchFailureRun(root)
  const notLaunched = writeRunFolder(runs, 'not-launched', { events: launchEvents, result: resultOf(launchEvents) })

  function shown(folder: string): string {
    return relative(root, folder)
  }

  function escape(text: string): string {
    return text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }

  async function inspect(args: string[], options: { isTTY?: boolean; env?: Readonly<Record<string, string>> } = {}) {
    const fake = fakeCli({ cwd: root, ...options })
    const code = await fake.cli(['inspect', ...args])
    return { code, stdout: fake.stdout.text, stderr: fake.stderr.text }
  }

  function report(stdout: string): TestReport {
    const value: unknown = JSON.parse(stdout)
    assert.ok(
      typeof value === 'object' && value !== null && 'test' in value && 'events' in value && Array.isArray(value.events),
    )
    const events: RetestEvent[] = value.events.map((event: unknown) => {
      const parsed = parse(retestEventSchema, event)
      assert.ok(parsed.ok)
      return parsed.value
    })
    const result = parse(runResultSchema, {
      ...resultOf(failing),
      files: [{ file: 'f', collection: 'ok', tests: [value.test] }],
    })
    assert.ok(result.ok, 'the test must be a valid test result')
    const found = result.value.files[0]?.tests[0]
    assert.ok(
      found !== undefined &&
        'runId' in value &&
        typeof value.runId === 'string' &&
        'complete' in value &&
        typeof value.complete === 'boolean',
    )
    return { schemaVersion: 1, runId: value.runId, complete: value.complete, test: found, events }
  }

  describe('inspect a finished run', () => {
    test('--json prints exactly the stored result', async () => {
      const { code, stdout, stderr } = await inspect([shown(finished), '--json'])
      assert.equal(code, 0)
      assert.equal(stderr, '')
      const parsed = parse(runResultSchema, JSON.parse(stdout))
      assert.ok(parsed.ok)
      assert.deepEqual(parsed.value, resultOf(failing))
    })

    test('prints the same report the run printed, from the folder', async () => {
      const { code, stdout, stderr } = await inspect([shown(finished)])
      assert.equal(code, 0)
      assert.equal(stderr, '')
      assert.match(stdout, /✗ saves a task {2}5\.6s/)
      assert.match(stdout, /Check failed {5}toHaveText/)
      assert.match(stdout, /› 7 │ {3}await expect/)
      assert.match(stdout, new RegExp(`Screenshot {7}${escape(join(shown(finished), 'artifacts', 'saves-a-task-failure.png'))}`))
      assert.match(
        stdout,
        new RegExp(
          `Inspect {10}npx retest inspect ${escape(shellQuote(commandPath(shown(finished))))} --test "examples/task\\.retest\\.ts > saves a task"`,
        ),
      )
      assert.match(stdout, /\n {2}Exit {4}1\n/)
    })

    test('shows the run failure once, in the report and in --json', async () => {
      const { stdout } = await inspect([shown(notLaunched)])
      assert.match(stdout, /\n {2}Run failed\n {4}Setup failed\n {4}No browser at \/opt\/chromium\./)
      assert.equal(stdout.split('No browser at').length, 2)
      const json = await inspect([shown(notLaunched), '--json'])
      const parsed = parse(runResultSchema, JSON.parse(json.stdout))
      assert.ok(parsed.ok)
      assert.equal(parsed.value.failure?.class, 'setup_failed')
    })

    test('colours a terminal', async () => {
      const { stdout } = await inspect([shown(finished)], { isTTY: true, env: { TERM: 'xterm-256color' } })
      assert.ok(stdout.includes('\u001b['))
      assert.equal(plain(stdout), (await inspect([shown(finished)])).stdout)
    })
  })

  describe('inspect a run that did not finish', () => {
    test('rebuilds the result from its events, incomplete, and reports the torn line', async () => {
      const { code, stdout, stderr } = await inspect([shown(killed), '--json'])
      assert.equal(code, 0)
      const parsed = parse(runResultSchema, JSON.parse(stdout))
      assert.ok(parsed.ok)
      assert.equal(parsed.value.complete, false)
      assert.equal(parsed.value.status, 'error')
      assert.equal(parsed.value.exitCode, 2)
      assert.deepEqual(parsed.value.counts, { passed: 0, failed: 0, error: 1, notRun: 1, inconclusive: 0 })
      assert.match(
        stderr,
        /^warning: result\.json is missing, so the run did not finish\. This result is rebuilt from \d+ events and marked incomplete\.\n/,
      )
      assert.match(
        stderr,
        new RegExp(
          `\\nwarning: events\\.jsonl ends in a line cut off while it was written \\(line ${killedEvents.length + 1}\\); it was left out\\.\\n$`,
        ),
      )
    })

    test('never reads as a completed pass, even when every test passed', async () => {
      const { code, stdout } = await inspect([shown(passedButUnwritten), '--json'])
      assert.equal(code, 0)
      const result: unknown = JSON.parse(stdout)
      assert.ok(typeof result === 'object' && result !== null)
      assert.deepEqual(
        [Reflect.get(result, 'complete'), Reflect.get(result, 'status'), Reflect.get(result, 'exitCode')],
        [false, 'error', 2],
      )
      const human = await inspect([shown(passedButUnwritten)])
      assert.match(human.stdout, /\n {2}Run failed\n {4}Reporting failed\n {4}The run finished without writing result\.json\.\n/)
      assert.match(human.stdout, /\n {2}Exit {4}2 · incomplete\n/)
    })

    test('a run killed after its file failed outside its tests still shows that failure', async () => {
      const json = await inspect([shown(killedAfterFileFailed), '--json'])
      assert.equal(json.code, 0)
      const parsed = parse(runResultSchema, JSON.parse(json.stdout))
      assert.ok(parsed.ok)
      assert.deepEqual(parsed.value.files[0]?.failure, lateError)
      const human = await inspect([shown(killedAfterFileFailed)])
      assert.match(human.stdout, /\n {2}✗ examples\/task\.retest\.ts {2}failed outside its tests\n\n {4}Test error\n {4}examples\/task\.retest\.ts threw an error/)
      assert.match(human.stdout, /\n {2}Run failed\n {4}Interrupted\n {4}The run stopped before it finished\.\n/)
      assert.match(human.stdout, /\n {2}Files {3}1 file failed outside its tests\n/)
    })

    test('a run with no events at all exits 2 and prints nothing on stdout', async () => {
      for (const args of [[shown(empty)], [shown(empty), '--json']]) {
        const { code, stdout, stderr } = await inspect(args)
        assert.equal(code, 2)
        assert.equal(stdout, '')
        assert.match(stderr, /the run stopped before it recorded anything\./)
      }
    })

    test('a missing folder exits 2', async () => {
      const { code, stdout, stderr } = await inspect([`${runsName}/nowhere`, '--json'])
      assert.equal(code, 2)
      assert.equal(stdout, '')
      assert.equal(stderr, `error: No run folder at ${runsName}/nowhere.\n`)
    })
  })

  describe('inspect one test', () => {
    test('--json gives the test and its events, in order', async () => {
      const { code, stdout, stderr } = await inspect([shown(finished), '--test', savesTask, '--json'])
      assert.equal(code, 0)
      assert.equal(stderr, '')
      const focused = report(stdout)
      assert.equal(focused.runId, 'run-1')
      assert.equal(focused.complete, true)
      assert.equal(focused.test.testId, savesTask)
      assert.equal(focused.test.failure?.class, 'check_failed')
      assert.deepEqual(
        focused.events.map((event) => event.type),
        [
          'test.started',
          'action.completed',
          'navigation',
          'action.completed',
          'action.completed',
          'assertion.failed',
          'evidence.captured',
          'test.finished',
        ],
      )
      assert.ok(focused.events.every((event) => 'testId' in event && event.testId === savesTask))
      const sequences = focused.events.map((event) => event.sequence)
      assert.deepEqual(
        sequences,
        [...sequences].sort((left, right) => left - right),
      )
    })

    test('prints the steps, actions and checks in order, then the failure card', async () => {
      const { code, stdout } = await inspect([shown(finished), '--test', savesTask])
      assert.equal(code, 0)
      const expectedOrder = [
        'examples/task.retest.ts › saves a task  examples/task.retest.ts:3:1',
        'Failed · 5.6s · 1 check',
        'started',
        'goto → http://127.0.0.1:4173/  12 ms',
        'navigated to http://127.0.0.1:4173/',
        "fill getByTestId('task-title'), 17 characters  8 ms",
        "click getByTestId('save-task')  9 ms",
        "✗ toHaveText getByTestId('saved-task')  5s, 14 looks  check_failed",
        `screenshot ${join(shown(finished), 'artifacts', 'saves-a-task-failure.png')}`,
        'failed  5.6s',
        'Check failed     toHaveText',
        '- Expected       "Release checklist"',
      ]
      let from = 0
      for (const line of expectedOrder) {
        const at = stdout.indexOf(line, from)
        assert.ok(at >= from, `${line} is missing or out of order in:\n${stdout}`)
        from = at + line.length
      }
    })

    test('a passing test shows its events and no card', async () => {
      const { code, stdout } = await inspect([shown(finished), '--test', showsCount])
      assert.equal(code, 0)
      assert.match(stdout, /Passed · 904 ms · 1 check/)
      assert.match(stdout, /✓ toHaveText getByTestId\('count'\)/)
      assert.doesNotMatch(stdout, /Check failed|Rerun/)
    })

    test('a test the killed run never started says it did not run', async () => {
      const { code, stdout } = await inspect([shown(killed), '--test', showsCount, '--json'])
      assert.equal(code, 0)
      const focused = report(stdout)
      assert.equal(focused.complete, false)
      assert.equal(focused.test.status, 'not_run')
      assert.deepEqual(focused.events, [])
    })

    test('a test that did not run shows why', async () => {
      const { code, stdout } = await inspect([shown(killed), '--test', showsCount])
      assert.equal(code, 0)
      assert.match(stdout, /Not run · 0 ms · 0 checks\n\n {2}No events were recorded for this test\.\n/)
      assert.match(stdout, /\n {4}Interrupted\n {4}The run stopped before this test started\.\n/)
    })

    test('an unknown test id exits 2 with a suggestion and the ids in the run', async () => {
      const { code, stdout, stderr } = await inspect([shown(finished), '--test', 'examples/task.retest.ts > saves a tsk'])
      assert.equal(code, 2)
      assert.equal(stdout, '')
      assert.equal(
        stderr,
        [
          'error: No test "examples/task.retest.ts > saves a tsk" in this run. Did you mean "examples/task.retest.ts > saves a task"?',
          'Tests in this run:',
          '  examples/task.retest.ts > saves a task',
          '  examples/task.retest.ts > shows the count',
          '',
        ].join('\n'),
      )
    })
  })

  describe('inspect usage', () => {
    test('takes exactly one run folder', async () => {
      const none = await inspect(['--json'])
      assert.equal(none.code, 2)
      assert.match(none.stderr, /Name the run folder to read/)
      const two = await inspect([shown(finished), shown(killed)])
      assert.equal(two.code, 2)
      assert.match(two.stderr, /inspect reads one run folder, received 2\./)
      assert.match((await inspect([shown(finished), '--tset', savesTask])).stderr, /Did you mean --test\?/)
      assert.equal((await inspect([shown(finished), '--test'])).code, 2)
    })

    test('never reruns anything', async () => {
      const fake = fakeCli({ cwd: tmpdir() })
      await fake.cli(['inspect', finished])
      assert.deepEqual([fake.runs.length, fake.collects.length], [0, 0])
    })
  })
})

describe('inspect looks and timeline rendering', () => {
  const scope = { testId: 'a.retest.ts > saves', attemptId: 'attempt-1' }
  const saved: LocatorRecipe = { by: 'testId', value: 'saved' }
  const count: LocatorRecipe = { by: 'testId', value: 'count' }

  function look(id: string, session: string, locator: LocatorRecipe = saved): EventBody {
    return { type: 'observation', ...scope, session, observationId: id, locator, observed: observed('Saved'), durationMs: 2 }
  }

  function passed(session: string, observationId?: string, locator: LocatorRecipe = saved): EventBody {
    const named = observationId === undefined ? {} : { observationId }
    return { type: 'assertion.passed', ...scope, session, matcher: 'toBeVisible', locator, expected: null, actual: null, attempts: 2, durationMs: 40, ...named, judgedBy: 'parent' }
  }

  function events(bodies: EventBody[]): TestEvent[] {
    return stamp(bodies).filter((event): event is TestEvent => 'testId' in event && event.testId !== undefined && 'attemptId' in event && event.attemptId !== undefined)
  }

  function ids(entry: ReturnType<typeof timelineEntries>[number]): string[] {
    return entry.looks.map((one) => one.observationId)
  }

  describe('which looks each assertion took', () => {
    test('an assertion takes the looks of its own app and locator, so two apps looking at once keep theirs apart', () => {
      const entries = timelineEntries(events([look('o1', 'web'), look('o2', 'admin'), look('o3', 'web'), passed('web', 'o3'), look('o4', 'admin'), passed('admin', 'o4')]))
      assert.deepEqual(
        entries.map((entry) => [entry.kind === 'event' ? entry.event.session : 'looks', ids(entry)]),
        [
          ['web', ['o1', 'o3']],
          ['admin', ['o2', 'o4']],
        ],
      )
    })

    test('an action ends the looks before it, which then stand on their own, a run of them on one line', () => {
      const action: EventBody = { type: 'action.completed', ...scope, session: 'web', command: 'click', locator: saved, durationMs: 5 }
      const entries = timelineEntries(events([look('o1', 'web'), look('o2', 'web'), action, look('o3', 'web', count), passed('web', 'o3', count)]))
      assert.deepEqual(
        entries.map((entry) => [entry.kind, ids(entry)]),
        [
          ['looks', ['o1', 'o2']],
          ['event', []],
          ['event', ['o3']],
        ],
      )
    })

    test('looks at another locator are not taken, and a value assertion takes none', () => {
      const value: EventBody = { type: 'assertion.passed', ...scope, matcher: 'toBe', expected: truncateText('2'), actual: truncateText('2'), attempts: 1, durationMs: 0, judgedBy: 'child' }
      const entries = timelineEntries(events([look('o1', 'web', count), look('o2', 'web'), value, passed('web', 'o2')]))
      assert.deepEqual(
        entries.map((entry) => [entry.kind, ids(entry)]),
        [
          ['looks', ['o1']],
          ['event', []],
          ['event', ['o2']],
        ],
      )
    })
  })

  describe('an assertion and its looks in a timeline', () => {
    const style = createStyle(false)
    const saves: TestResult = {
      ...scope,
      name: 'saves',
      file: 'a.retest.ts',
      location: { file: 'a.retest.ts', line: 1, column: 1 },
      status: 'passed',
      durationMs: 50,
      assertionCount: 1,
      evidence: [],
    }
    const render = (bodies: EventBody[]): string[] =>
      renderTimeline(saves, events(bodies), { style, runFolder: 'run', targets: { browsers: new Map(), apps: new Map() } })
        .split('\n')
        .slice(3, -1)
        .map((line) => line.slice(13))

    test('an assertion that names no look shows its last', () => {
      assert.deepEqual(render([look('o1', 'page'), look('o2', 'page'), passed('page')]), ["✓ toBeVisible getByTestId('saved')  40 ms", '  looked 2 times, last o2: 1 match, text "Saved"'])
    })

    test('an assertion that names a look it did not take names it by its id alone, and counts every look it sent', () => {
      assert.deepEqual(render([look('o1', 'page'), passed('page', 'o9')]), ["✓ toBeVisible getByTestId('saved')  40 ms", '  looked 2 times, passed on o9'])
    })

    test('without looks, the assertion counts its own attempts', () => {
      assert.deepEqual(render([passed('page', 'o1')]), ["✓ toBeVisible getByTestId('saved')  40 ms, 2 looks"])
    })

    test('names looks that gave no answer, with or without earlier looks', () => {
      const failedWithLook: EventBody = { type: 'assertion.failed', ...scope, session: 'page', matcher: 'toHaveText', locator: saved, expected: truncateText('$53'), actual: truncateText('$12'), attempts: 14, unanswered: 1, durationMs: 5000, observationId: 'o1', failure: { class: 'check_failed', message: 'mismatch' } }
      assert.deepEqual(render([look('o1', 'page'), failedWithLook]), ["✗ toHaveText getByTestId('saved')  5s  check_failed", '  looked 14 times, 1 gave no answer, failed on o1: 1 match, text "Saved"'])
      const failedNoLook: EventBody = { type: 'assertion.failed', ...scope, session: 'page', matcher: 'toBeVisible', locator: saved, expected: truncateText('visible'), actual: null, attempts: 1, unanswered: 1, durationMs: 100, failure: { class: 'session_lost', message: 'lost' } }
      assert.deepEqual(render([failedNoLook]), ["✗ toBeVisible getByTestId('saved')  100 ms  session_lost", '  looked 1 time, 1 gave no answer'])
      const passedAfterNoAnswer: EventBody = { type: 'assertion.passed', ...scope, session: 'page', matcher: 'toBeVisible', locator: saved, expected: null, actual: null, attempts: 2, unanswered: 1, durationMs: 40, judgedBy: 'parent' }
      assert.deepEqual(render([passedAfterNoAnswer]), ["✓ toBeVisible getByTestId('saved')  40 ms, 2 looks"], 'a passed check prints no such count')
    })
  })

  describe('what a look saw', () => {
    const none: ObservedRecord = { count: 0, visible: null, text: null, value: null, items: [], itemsTruncated: false }

    test('no match, one match with what it shows, or the first matches by their text', () => {
      assert.equal(describeObserved(none), 'no match')
      assert.equal(describeObserved(observed('Saved')), '1 match, text "Saved"')
      assert.equal(
        describeObserved({ ...none, count: 1, visible: false, text: truncateText(''), value: truncateText('Ada') }),
        '1 match, hidden, text "", value "Ada"',
      )
      const items = ['Buy milk', 'Walk the dog', 'Pay rent', 'Call Ada'].map((text, index) => ({ text: truncateText(text), visible: index !== 1 }))
      assert.equal(describeObserved({ ...none, count: 5, items }), '5 matches: "Buy milk", "Walk the dog" (hidden), "Pay rent" and 2 more')
      assert.equal(describeObserved({ ...none, count: 2, items: items.slice(0, 2) }), '2 matches: "Buy milk", "Walk the dog" (hidden)')
      assert.equal(describeObserved({ ...none, count: 2 }), '2 matches')
    })

    test('a look 0.6.0 recorded with a value withheld is named as withheld, and none is printed', () => {
      const field = { ...none, count: 1, visible: true, text: truncateText('') }
      assert.equal(describeObserved({ ...field, valueWithheld: 'password' }), '1 match, text "", a password field, its value withheld')
      assert.equal(describeObserved({ ...field, valueWithheld: 'secret' }), '1 match, text "", a field Retest typed a secret into, its value withheld')
    })

    test('page text is quoted and cut, with its control characters escaped', () => {
      assert.equal(describeObserved(observed('a\nb\u001b[2J\u0085')), '1 match, text "a\\nb\\u001b[2J\\u0085"')
      assert.match(describeObserved(observed('x'.repeat(5000))), /^1 match, text "x{300}"… \(300 of 5000 characters\)$/)
    })
  })

  test('the timeline names recording loss, media refusal, pixel withholding and failed retention', () => {
    const bodies: EventBody[] = [
      { type: 'recording.started', ...scope, sessionId: 'session-1', recordingId: 'rec-1', number: 1, source: 'chromium', mode: 'screencast', path: 'recordings/one.mp4', fps: 10, width: 10, height: 10, codec: 'h264', container: 'mp4', route: 'decoded', keepFrames: false, startedUs: 0 },
      { type: 'recording.finished', ...scope, sessionId: 'session-1', recording: { ...scope, recordingId: 'rec-1', sequence: 1, app: 'web', sessionId: 'session-1', status: 'unavailable', gaps: [{ code: 'media_unavailable', message: 'damaged media cache' }], partialPath: 'recordings/one.partial' } },
      { type: 'media.started', media: { pid: 4242, start: 1, version: '0.1.0', protocol: 2, build: { target: 'test', profile: 'release' }, ffmpeg: '/ffmpeg', encoder: { state: 'ready' }, owner: { pid: 4243 } } },
      { type: 'media.lost', pid: 4242, start: 1, exit: { code: null, signal: 'SIGKILL' }, recordings: 1, restart: true },
      { type: 'media.closed', pid: 4242, start: 1, forced: true, problems: ['encoder exit unconfirmed'] },
      { type: 'media.leftovers', previousRunId: 'previous', folder: 'old-run', reference: 'recordings/old.mp4', status: 'invalid', removed: [], skipped: 1 },
      { type: 'media.failed', start: 1, code: 'media_unavailable', message: 'damaged media cache' },
      { type: 'capture.withheld', ...scope, sessionId: 'session-1', secret: 'password', cause: 'unknown', fromUs: 10 },
      { type: 'capture.resumed', ...scope, sessionId: 'session-1', secret: 'password', endedBy: 'field_gone', fromUs: 10, untilUs: 20 },
      { type: 'capture.masked_entry', ...scope, sessionId: 'session-1', secret: 'password', atUs: 30 },
      { type: 'artifact.removal_requested', ...scope, kind: 'recording', path: 'recordings/one.mp4', reason: 'passed_attempt_recording', moment: 'attempt_finished', bytes: 2 },
      { type: 'artifact.removed', ...scope, kind: 'recording', path: 'recordings/one.mp4', reason: 'passed_attempt_recording', moment: 'attempt_finished', bytes: 2 },
      { type: 'artifact.removal_failed', ...scope, kind: 'recording', path: 'recordings/one.mp4', reason: 'passed_attempt_recording', moment: 'attempt_finished', message: 'unlink refused' },
    ]
    const entries = stamp(bodies).filter((event): event is TimelineEvent => bodies.some((body) => body.type === event.type))
    const shown = renderTimeline({ ...scope, name: 'saves', file: 'a.retest.ts', location: { file: 'a.retest.ts', line: 1, column: 1 }, status: 'passed', durationMs: 1, assertionCount: 1, evidence: [] }, entries, { style: createStyle(false), runFolder: 'run', targets: { browsers: new Map(), apps: new Map() } })
    for (const words of ['recording 1 started', 'media started', 'media lost', 'SIGKILL', 'media closed', 'encoder exit unconfirmed', 'media leftovers', 'invalid', 'recording 1 unavailable', 'partial file', 'media setup failed', 'damaged media cache', 'capture.withheld', 'capture.resumed', 'capture.masked_entry', 'retention removal requested', 'retention removal failed', 'unlink refused']) assert.ok(shown.includes(words), words)
    assert.ok(shown.includes('retention removed: recording recordings/one.mp4'))
    assert.ok(shown.indexOf('retention removal requested') < shown.indexOf('retention removed:'))
    assert.ok(shown.indexOf('retention removed:') < shown.indexOf('retention removal failed'))
  })

  test('test-scoped retention reaches the timeline while run-scoped retention stays in the run record', () => {
    const started: EventBody = { type: 'test.started', ...scope, name: 'saves', file: 'a.retest.ts', location: { file: 'a.retest.ts', line: 1, column: 1 } }
    const removed: EventBody = { type: 'artifact.removed', path: 'artifacts/one.mp4', kind: 'recording', reason: 'passed_attempt_recording', moment: 'attempt_finished', bytes: 12 }
    const bodies: EventBody[] = [started, { ...removed, ...scope }, removed, { ...removed, type: 'artifact.removal_failed', ...scope, message: 'unlink refused' }]
    const record = recordEvents(stamp(bodies))
    assert.equal(record.removals.length, 3)
    assert.deepEqual(record.test(scope.testId)?.events.map((event) => event.type), ['test.started', 'artifact.removed', 'artifact.removal_failed'])
    assert.deepEqual(events(bodies).map((event) => event.type), ['test.started', 'artifact.removed', 'artifact.removal_failed'])
  })
})

describe('inspect timeline with host checks', () => {
  const root = checkoutProject()
  mkdirSync(join(root, 'runs'))

  function folder(name: string, events: RetestEvent[], finished = true): string {
    writeRunFolder(join(root, 'runs'), name, finished ? { events, result: hostCheckResult(events) } : { events })
    return `runs/${name}`
  }

  async function inspect(args: string[], options: { isTTY?: boolean } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
    const fake = fakeCli({ cwd: root, ...options })
    const code = await fake.cli(['inspect', ...args])
    return { code, stdout: fake.stdout.text, stderr: fake.stderr.text }
  }

  function timeline(stdout: string): string[] {
    const lines = stdout.split('\n')
    const start = lines.findIndex((line) => line.endsWith('started'))
    const end = lines.findIndex((line, index) => index > start && line === '')
    return lines.slice(start, end).map((line) => line.replace(/^ {2}[ \d.ms]{9} {2}/, ''))
  }

  function edited(events: RetestEvent[], change: (event: RetestEvent) => RetestEvent[]): RetestEvent[] {
    return events.flatMap(change)
  }

  function renumbered(events: RetestEvent[]): RetestEvent[] {
    return events.map((event, sequence) => ({ ...event, sequence, elapsedMs: sequence * 10, time: new Date(Date.UTC(2026, 8, 30, 9, 15, 0, sequence * 10)).toISOString() }))
  }

  const pass = folder('pass', hostChecksPassRun(root))
  const fail = folder('fail', hostCheckFailureRun(root))

  describe('inspect one test with looks and host checks', () => {
    test('looks sit under the assertion that rested on them, presses read as the test wrote them, host checks follow the body', async () => {
      const { code, stdout, stderr } = await inspect([pass, '--test', placesOrder])
      assert.equal(code, 0)
      assert.equal(stderr, '')
      assert.match(stdout, /\n {2}Passed · 900 ms · 1 check · 3 host checks\n/)
      assert.deepEqual(timeline(stdout), [
        'started',
        'web  goto → http://127.0.0.1:4173/cart  40 ms',
        'web  navigated to http://127.0.0.1:4173/cart',
        "web  fill getByLabel('Coupon'), 6 characters  12 ms",
        "web  getByLabel('Coupon').press('Enter')  9 ms",
        "✓ toHaveText getByTestId('total')  60 ms",
        '  looked 2 times, passed on o2: 1 match, text "$18.00"',
        "web  page.keyboard.press('Enter')  7 ms",
        'web  ✓ host check address: http://127.0.0.1:4173/thanks  10 ms, 1 look',
        'web  ✓ host check text named "order confirmed": "Order placed"  20 ms, 2 looks',
        'web  ✓ host check text: no "Error", any case  10 ms, 1 look',
        'passed  900 ms',
      ])
    })

    test('a failed host check says what the page showed, and the card follows', async () => {
      const { stdout } = await inspect([fail, '--test', placesOrder])
      assert.deepEqual(timeline(stdout).slice(8, 13), [
        'web  ✗ host check address: http://127.0.0.1:4173/thanks  5s, 14 looks  host_check_failed',
        '       page http://127.0.0.1:4173/cart',
        'web  ✗ host check text named "order confirmed": "Order placed"  5s, 14 looks  host_check_failed',
        '       page http://127.0.0.1:4173/cart, text not found',
        'web  ✓ host check text: no "Error", any case  10 ms, 1 look',
      ])
      assert.match(stdout, /\n {4}Host check failed {2}address on web\n {4}Expected {9}http:\/\/127\.0\.0\.1:4173\/thanks\n/)
    })

    test('--json keeps its shape and carries the looks and the host checks, even for a run rebuilt from its events', async () => {
      const { stdout } = await inspect([folder('unwritten', hostCheckFailureRun(root), false), '--test', placesOrder, '--json'])
      const report: unknown = JSON.parse(stdout)
      assert.ok(typeof report === 'object' && report !== null && 'events' in report && Array.isArray(report.events) && 'test' in report)
      assert.deepEqual(Object.keys(report), ['schemaVersion', 'runId', 'complete', 'test', 'events'])
      const types = report.events.map((event: unknown) => (typeof event === 'object' && event !== null && 'type' in event ? event.type : undefined))
      assert.deepEqual(
        types.filter((type: unknown) => type === 'observation' || (typeof type === 'string' && type.startsWith('host_check'))),
        ['observation', 'observation', 'host_check.failed', 'host_check.failed', 'host_check.passed'],
      )
      assert.ok(typeof report.test === 'object' && report.test !== null && 'hostChecks' in report.test && Array.isArray(report.test.hostChecks))
      assert.equal(report.test.hostChecks.length, 3)
    })

    test('a pass the test file judged on a value only it holds says so', async () => {
      const valueCheck = edited(hostChecksPassRun(root), (event) => {
        if (event.type !== 'assertion.passed') return [event]
        const { locator, observationId, comparison, pageUrl, session, judgedBy, ...fields } = event
        return [event, { ...fields, matcher: 'toBe', expected: truncateText('2'), actual: truncateText('2'), attempts: 1, durationMs: 0, judgedBy: 'child' }]
      })
      const { stdout } = await inspect([folder('value', renumbered(valueCheck)), '--test', placesOrder])
      assert.deepEqual(timeline(stdout).slice(5, 8), [
        "✓ toHaveText getByTestId('total')  60 ms",
        '  looked 2 times, passed on o2: 1 match, text "$18.00"',
        '✓ toBe  0 ms, 1 look, reported by the test file',
      ])
    })

    test('looks no assertion claimed stay where they happened, one line for each run of them', async () => {
      const violation: Failure = { class: 'test_error', message: 'The test file claimed a pass the page did not show.' }
      const events = edited(hostChecksPassRun(root), (event) => {
        if (event.type === 'assertion.passed' || (event.type === 'action.completed' && event.command === 'press' && event.locator === undefined)) return []
        if (event.type.startsWith('host_check')) return []
        if (event.type === 'test.finished') return [{ ...event, status: 'error', failure: violation }]
        return event.type === 'run.finished' ? [{ ...event, status: 'error', exitCode: 2, counts: { passed: 0, failed: 0, error: 1, notRun: 0, inconclusive: 0 } }] : [event]
      })
      const { stdout } = await inspect([folder('violation', renumbered(events)), '--test', placesOrder])
      assert.deepEqual(timeline(stdout).slice(4, 7), [
        "web  getByLabel('Coupon').press('Enter')  9 ms",
        `web  looked at getByTestId('total') 2 times, last o2: 1 match, text "$18.00"`,
        'error  900 ms',
      ])
    })

    test('page text in a look is quoted with its control characters escaped', async () => {
      const events = edited(hostChecksPassRun(root), (event) =>
        event.type === 'observation' && event.observationId === 'o2' ? [{ ...event, observed: observed('$18.00\u001b[2J\u009b') }] : [event],
      )
      const { stdout } = await inspect([folder('control', events), '--test', placesOrder], { isTTY: true })
      assert.ok(plain(stdout).includes('passed on o2: 1 match, text "$18.00\\u001b[2J\\u009b"'), stdout)
      assert.doesNotMatch(plain(stdout), /\u009b|\u001b\[2J/)
    })
  })

  describe('inspect a run cut off during its host checks', () => {
    const events = hostChecksPassRun(root)
    const torn = folder('torn', events.slice(0, events.findIndex((event) => event.type === 'host_check.passed') + 1), false)

    test('never reads as a pass: the test is an error, and only the check that ended is listed', async () => {
      const { code, stdout } = await inspect([torn, '--json'])
      assert.equal(code, 0)
      const parsed = parse(runResultSchema, JSON.parse(stdout))
      assert.ok(parsed.ok)
      assert.deepEqual([parsed.value.complete, parsed.value.status, parsed.value.exitCode], [false, 'error', 2])
      const [placed] = parsed.value.files[0]?.tests ?? []
      assert.equal(placed?.status, 'error')
      assert.deepEqual(placed?.hostChecks, [{ check: onThanks, app: 'web', status: 'passed' }])
    })

    test('the report and the timeline show the check that ended and nothing more', async () => {
      const run = await inspect([torn])
      assert.match(run.stdout, /\n {2}Host checks {2}1 passed\n/)
      assert.match(run.stdout, /\n {2}Exit {9}2 · incomplete\n/)
      assert.doesNotMatch(run.stdout, /✓ places an order/)
      const one = await inspect([torn, '--test', placesOrder])
      assert.match(one.stdout, /\n {2}Error · \d+ ms · 1 check · 1 host check\n/)
      assert.deepEqual(timeline(one.stdout).slice(-1), ['web  ✓ host check address: http://127.0.0.1:4173/thanks  10 ms, 1 look'])
      assert.match(one.stdout, /\n {4}Interrupted\n {4}The run stopped before this test finished\.\n/)
    })
  })

  test('inspect associates variantless retention records by attempt and distinguishes request from completion', async () => {
    const events = hostChecksPassRun(root)
    const started = events.find((event) => event.type === 'test.started')
    assert.ok(started?.type === 'test.started')
    const requested: RetestEvent = { schemaVersion: 1, runId: started.runId, sequence: events.length, time: started.time, elapsedMs: 910, origin: 'parent', type: 'artifact.removal_requested', testId: started.testId, attemptId: started.attemptId, path: 'artifacts/recording.mp4', kind: 'recording', reason: 'passed_attempt_recording', moment: 'attempt_finished', bytes: 5 }
    const completed: RetestEvent = { ...requested, type: 'artifact.removed', sequence: events.length + 1, elapsedMs: 920 }
    const shown = await inspect([folder('retention-completed', renumbered([...events, requested, completed])), '--test', started.testId])
    assert.equal(shown.code, 0, shown.stderr)
    const request = shown.stdout.indexOf('retention removal requested: recording artifacts/recording.mp4')
    const completion = shown.stdout.indexOf('retention removed: recording artifacts/recording.mp4')
    assert.ok(request >= 0)
    assert.ok(completion > request)
  })

  for (const reason of ['the field reads back masked', 'the field that received the secret is gone'] as const) {
    test(`inspect still reads a native resume 0.6.0 wrote: ${reason}`, async () => {
      const events = hostChecksPassRun(root)
      const started = events.find((event) => event.type === 'test.started')
      assert.ok(started?.type === 'test.started')
      const { schemaVersion, runId, sequence, time, elapsedMs, origin, testId, attemptId, variant, variantKey } = started
      assert.ok(variant)
      assert.ok(variantKey)
      const resumed: RetestEvent = { schemaVersion, runId, sequence, time, elapsedMs, origin, testId, attemptId, variant, variantKey, type: 'capture.resumed', sessionId: `${started.attemptId}:desk`, session: 'desk', secret: 'password', endedBy: reason === 'the field reads back masked' ? 'field_masked' : 'field_gone', reason, fromUs: 10, untilUs: 20 }
      const shown = await inspect([folder(`resume-${resumed.endedBy}`, renumbered(edited(events, (event) => event.type === 'test.finished' ? [resumed, event] : [event]))), '--test', started.testId])
      assert.equal(shown.code, 0, shown.stderr)
      assert.ok(shown.stdout.includes('capture.resumed'), shown.stdout)
    })
  }
})

describe('inspect titles and navigation causes', () => {
  const root = preferencesProject()
  mkdirSync(join(root, 'runs'))

  function folder(name: string, events: RetestEvent[]): string {
    writeRunFolder(join(root, 'runs'), name, { events, result: resultOf(events) })
    return `runs/${name}`
  }

  async function inspect(args: string[], options: { cwd?: string; isTTY?: boolean } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
    const fake = fakeCli({ cwd: options.cwd ?? root, ...(options.isTTY === undefined ? {} : { isTTY: options.isTTY }) })
    const code = await fake.cli(['inspect', ...args])
    return { code, stdout: fake.stdout.text, stderr: fake.stderr.text }
  }

  function timeline(stdout: string): string[] {
    const lines = stdout.split('\n')
    const start = lines.findIndex((line) => line.endsWith('started'))
    const end = lines.findIndex((line, index) => index > start && line === '')
    return lines.slice(start, end).map((line) => line.replace(/^ {2}[ \d.ms]{9} {2}/, ''))
  }

  function navigations(events: RetestEvent[], change: (event: Extract<RetestEvent, { type: 'navigation' }>) => RetestEvent): RetestEvent[] {
    return events.map((event) => (event.type === 'navigation' ? change(event) : event))
  }

  describe('inspect a test that chose, ticked and scrolled', () => {
    test('each action reads as the test wrote it, with what it changed, and each navigation names its title and what started it', async () => {
      const { code, stdout, stderr } = await inspect([folder('pass', actionsPassRun(root)), '--test', savesPreferences])
      assert.equal(code, 0)
      assert.equal(stderr, '')
      assert.deepEqual(timeline(stdout), [
        'started',
        'web  goto → http://127.0.0.1:4173/preferences  40 ms',
        'web  navigated to "Preferences" at http://127.0.0.1:4173/preferences, by goto',
        "web  getByLabel('Country').select('Canada'), set by script  8 ms",
        "web  getByLabel('Toppings').select(['Cheese', { value: 'olives' }]), set by script  9 ms",
        "web  getByRole('checkbox', { name: 'Newsletter' }).check(), already checked, sent nothing  3 ms",
        "web  getByLabel('Remember me').check(), clicked its label  14 ms",
        "web  getByRole('switch', { name: 'Dark mode' }).uncheck()  11 ms",
        "web  getByTestId('terms').scroll({ y: 400 })  6 ms",
        'web  page.scroll({ y: 600 })  5 ms',
        "web  click getByRole('button', { name: 'Save' })  10 ms",
        'web  navigated to "Preferences saved" at http://127.0.0.1:4173/preferences/saved, by an action',
        "✓ toHaveText getByRole('status')  30 ms",
        '  looked 1 time, passed on o1: 1 match, text "Saved"',
        'web  navigated to http://127.0.0.1:4173/home, by the page',
        'passed  900 ms',
      ])
    })

    test('an uncheck or select that found nothing to change says so, and a tap on a touch screen says it tapped', async () => {
      const events = actionsPassRun(root).map((event): RetestEvent => {
        if (event.type !== 'action.completed') return event
        if (event.command === 'uncheck') return { ...event, changed: false }
        if (event.command === 'select' && event.locator?.by === 'label' && event.locator.text === 'Country') return { ...event, changed: false }
        if (event.command === 'check' && event.via === 'label') return { ...event, touch: true }
        return event
      })
      const lines = timeline((await inspect([folder('unchanged', events), '--test', savesPreferences])).stdout)
      assert.deepEqual(
        lines.filter((line) => /already|tapped/.test(line)),
        [
          "web  getByLabel('Country').select('Canada'), already selected, sent nothing  8 ms",
          "web  getByRole('checkbox', { name: 'Newsletter' }).check(), already checked, sent nothing  3 ms",
          "web  getByLabel('Remember me').check(), tapped its label  14 ms",
          "web  getByRole('switch', { name: 'Dark mode' }).uncheck(), already unchecked, sent nothing  11 ms",
        ],
      )
    })

    test('a failed check is marked in the timeline, then the card shows the page by its title', async () => {
      const { stdout } = await inspect([folder('ignored', checkIgnoredRun(root)), '--test', savesPreferences])
      assert.ok(timeline(stdout).includes("web  ✗ getByLabel('Remember me').check(), clicked its label  5s  not_actionable"), stdout)
      assert.match(stdout, /\n {4}Page {13}"Preferences" at http:\/\/127\.0\.0\.1:4173\/preferences\n/)
    })
  })

  describe('titles and causes a run did not record', () => {
    test('a navigation shows only the title and cause it recorded, and a run from before them its address alone', async () => {
      const older = navigations(actionsPassRun(root), (event) => {
        const { title, cause, ...recorded } = event
        return recorded
      })
      const olderLines = timeline((await inspect([folder('older', older), '--test', savesPreferences])).stdout)
      assert.deepEqual(
        olderLines.filter((line) => line.includes('navigated')),
        [
          'web  navigated to http://127.0.0.1:4173/preferences',
          'web  navigated to http://127.0.0.1:4173/preferences/saved',
          'web  navigated to http://127.0.0.1:4173/home',
        ],
      )
      const events = navigations(actionsPassRun(root), (event) => {
        if (event.cause === 'goto') {
          const { cause, ...titled } = event
          return titled
        }
        const { title, ...caused } = event
        return caused
      })
      const lines = timeline((await inspect([folder('partial', events), '--test', savesPreferences])).stdout)
      assert.deepEqual(
        lines.filter((line) => line.includes('navigated')),
        [
          'web  navigated to "Preferences" at http://127.0.0.1:4173/preferences',
          'web  navigated to http://127.0.0.1:4173/preferences/saved, by an action',
          'web  navigated to http://127.0.0.1:4173/home, by the page',
        ],
      )
    })
  })

  describe('page text in a timeline', () => {
    test('a title and an address with control characters in them are written as escapes', async () => {
      const events = navigations(actionsPassRun(root), (event) =>
        event.cause === 'goto' ? { ...event, url: `${event.url}\u009b`, title: 'Pre\u001b[2Jfs\u0085' } : event,
      )
      const { stdout } = await inspect([folder('control', events), '--test', savesPreferences], { isTTY: true })
      assert.ok(plain(stdout).includes(String.raw`navigated to "Pre\u001b[2Jfs\u0085" at http://127.0.0.1:4173/preferences\u009b, by goto`), stdout)
      assert.doesNotMatch(plain(stdout), /[\u0085\u009b]|\u001b\[2J/)
    })

    test("a failed host check's page names the title it saw", async () => {
      const checkout = checkoutProject()
      mkdirSync(join(checkout, 'runs'))
      const events = hostCheckFailureRun(checkout).map((event) =>
        event.type === 'host_check.failed' && event.check.kind === 'text' ? { ...event, actual: { ...event.actual, title: 'Your cart' } } : event,
      )
      writeRunFolder(join(checkout, 'runs'), 'titled', { events, result: hostCheckResult(events) })
      const { stdout } = await inspect(['runs/titled', '--test', placesOrder], { cwd: checkout })
      assert.ok(timeline(stdout).includes('       page "Your cart" at http://127.0.0.1:4173/cart, text not found'), stdout)
      assert.ok(timeline(stdout).includes('       page http://127.0.0.1:4173/cart'), stdout)
    })
  })
})

describe('inspect a run with several targets', () => {
  const root = variantProject()
  mkdirSync(join(root, 'runs'))
  const events = variantRun(root)
  const finished = relative(root, writeRunFolder(join(root, 'runs'), 'finished', { events, result: variantResult(events) }))
  const cutShort = relative(root, writeRunFolder(join(root, 'runs'), 'cut-short', { events: events.slice(0, -1) }))

  async function inspect(args: string[]) {
    const fake = fakeCli({ cwd: root })
    const code = await fake.cli(['inspect', ...args])
    return { code, stdout: fake.stdout.text, stderr: fake.stderr.text }
  }

  function report(stdout: string): { test: TestResult; events: RetestEvent[] } {
    const value: unknown = JSON.parse(stdout)
    assert.ok(typeof value === 'object' && value !== null && 'test' in value && 'events' in value && Array.isArray(value.events))
    const shown: RetestEvent[] = value.events.map((event: unknown) => {
      const parsed = parse(retestEventSchema, event)
      assert.ok(parsed.ok)
      return parsed.value
    })
    const result = parse(runResultSchema, { ...variantResult(events), files: [{ file: 'f', collection: 'ok', tests: [value.test] }] })
    assert.ok(result.ok, 'the test must be a valid test result')
    const found = result.value.files[0]?.tests[0]
    assert.ok(found !== undefined)
    return { test: found, events: shown }
  }

  test('replays the report with each variant labelled', async () => {
    const { code, stdout } = await inspect([finished])
    assert.equal(code, 0)
    assert.match(stdout, /✗ tasks › saves a task {2}web=pixel \(emulated\) {2}5\.6s/)
    assert.match(stdout, /Tests {3}1 failed · 1 passed across 2 targets\n {2}Setups {2}2 passed/)
  })

  test('a test that ran on several targets needs --target, and says which there were', async () => {
    const { code, stdout, stderr } = await inspect([finished, '--test', variantSavesTask])
    assert.equal(code, 2)
    assert.equal(stdout, '')
    assert.equal(
      stderr,
      [
        'error: "tests/tasks.retest.ts > tasks > saves a task" ran on web=chromium and web=pixel. Name one with --target, such as --target web=chromium.',
        'See retest help inspect.',
        '',
      ].join('\n'),
    )
  })

  test('--target picks the variant: the timeline names it, and each action its app', async () => {
    const { code, stdout } = await inspect([finished, '--test', variantSavesTask, '--target', 'web=pixel'])
    assert.equal(code, 0)
    const expectedOrder = [
      'tests/tasks.retest.ts › tasks › saves a task  web=pixel (emulated)  tests/tasks.retest.ts:8:3',
      'Failed · 5.6s · 1 check',
      'started',
      'restored state signed-in for web',
      "web  click getByRole('button', { name: 'Save' })  9 ms",
      "✗ toHaveText getByTestId('saved-task')  5s, 14 looks  check_failed",
      'failed  5.6s',
      'Rerun            npx retest run tests/tasks.retest.ts:8 --target web=pixel',
      'Inspect          npx retest inspect runs/finished --test "tests/tasks.retest.ts > tasks > saves a task" --target web=pixel',
    ]
    let from = 0
    for (const line of expectedOrder) {
      const at = stdout.indexOf(line, from)
      assert.ok(at >= from, `${line} is missing or out of order in:\n${stdout}`)
      from = at + line.length
    }
  })

  test('--json gives that variant and only its events', async () => {
    const { code, stdout } = await inspect([finished, '--test', variantSavesTask, '--target', 'web=chromium', '--json'])
    assert.equal(code, 0)
    const focused = report(stdout)
    assert.equal(focused.test.variantKey, 'web=chromium')
    assert.equal(focused.test.status, 'passed')
    assert.ok(focused.events.length > 0)
    assert.ok(focused.events.every((event) => 'variantKey' in event && event.variantKey === 'web=chromium'))
  })

  test('a target the test did not run on, a bad pair, and --target without --test are errors', async () => {
    assert.match(
      (await inspect([finished, '--test', signsIn, '--target', 'web=beta'])).stderr,
      /"tests\/tasks\.retest\.ts > signs in" did not run on web=beta in this run\. It ran on web=chromium and web=pixel\./,
    )
    assert.match((await inspect([finished, '--test', signsIn, '--target', 'beta'])).stderr, /--target takes app=name/)
    const alone = await inspect([finished, '--target', 'web=pixel'])
    assert.equal(alone.code, 2)
    assert.match(alone.stderr, /--target picks a test's target, so it needs --test\./)
  })

  test('a run cut short is rebuilt with one result per variant, each screenshot naming its app', async () => {
    const rebuilt = rebuildResult(events.slice(0, -1))
    const tests = rebuilt.files.flatMap((file) => file.tests)
    assert.deepEqual(
      tests.map((found) => [found.testId, found.variantKey, found.status]),
      [
        [signsIn, 'web=chromium', 'passed'],
        [signsIn, 'web=pixel', 'passed'],
        [variantSavesTask, 'web=chromium', 'passed'],
        [variantSavesTask, 'web=pixel', 'failed'],
      ],
    )
    const failed = tests.at(-1)
    assert.deepEqual(failed?.evidence, [{ kind: 'screenshot', path: 'artifacts/tasks-saves-a-task-web-failure.png', app: 'web' }])
    assert.deepEqual(failed?.describePath, ['tasks'])
    assert.equal(tests[0]?.setup, true)
    assert.deepEqual(
      rebuilt.browsers?.map((browser) => [browser.app, browser.target?.name, browser.target?.device]),
      [
        ['web', 'chromium', undefined],
        ['web', 'pixel', 'Pixel 9'],
      ],
    )
    const { code, stdout } = await inspect([cutShort, '--test', variantSavesTask, '--target', 'web=pixel', '--json'])
    assert.equal(code, 0)
    assert.equal(report(stdout).test.variantKey, 'web=pixel')
  })
})
