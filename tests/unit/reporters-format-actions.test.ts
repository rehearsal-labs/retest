import type { EventBody, RetestEvent, TestStatus } from '../../src/protocol/events.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { ActionEvent } from '../../src/reporters/actions.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { truncateText } from '../../src/protocol/failures.ts'
import { layoutCheck } from '../../src/protocol/layout-checks.ts'
import { parse } from '../../src/protocol/schema.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { actionNotes, describeActionCall } from '../../src/reporters/actions.ts'
import { createAgentReporter } from '../../src/reporters/agent.ts'
import { codeFrame, readCodeFrame } from '../../src/reporters/code-frame.ts'
import { formatInspectCommand, formatRerunCommand, shellQuote } from '../../src/reporters/commands.ts'
import { diffLines } from '../../src/reporters/diff.ts'
import { countParts, formatDetail, formatDuration, messageLines, plural, printable, quoteRecorded } from '../../src/reporters/format.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { createJsonlReporter } from '../../src/reporters/jsonl.ts'
import { recordEvents, RunRecord } from '../../src/reporters/run-record.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { checkIgnoredRun, preferencesProject, selectLostRun } from './reporters-action-fixtures.ts'
import {
  capture,
  failingRun,
  file,
  lostBrowserRun,
  projectFolder,
  resultOf,
  runStarted,
  savesTask,
  showsCount,
  stamp,
  temporaryFolder,
} from './reporters-fixtures.ts'
import { checkoutProject, hostCheckFailureRun, hostCheckResult, keyboardPressLostRun, pressFailureRun } from './reporters-host-check-fixtures.ts'

const runFolder = '.retest/runs/latest'

type Reports = { human: string; agent: string }

function renderBoth(events: RetestEvent[], result = resultOf(events)): Reports {
  const humanOut = capture()
  const agentOut = capture()
  const human = createHumanReporter({ stdout: humanOut, stderr: capture(), color: false, runFolder })
  const agent = createAgentReporter({ stdout: agentOut, runFolder })
  for (const event of events) {
    human.onEvent(event)
    agent.onEvent(event)
  }
  human.onRunEnd(result)
  agent.onRunEnd(result)
  return { human: humanOut.text, agent: agentOut.text }
}

// Each action event changed as a recorded run could have it.
function editActions(events: RetestEvent[], change: (event: Extract<RetestEvent, { type: 'action.completed' | 'action.failed' }>) => RetestEvent): RetestEvent[] {
  return events.map((event) => (event.type === 'action.completed' || event.type === 'action.failed' ? change(event) : event))
}

describe('formatDuration', () => {
  test('uses milliseconds below a second, then seconds, then minutes', () => {
    assert.equal(formatDuration(0), '0 ms')
    assert.equal(formatDuration(812.4), '812 ms')
    assert.equal(formatDuration(999.6), '1s')
    assert.equal(formatDuration(5000), '5s')
    assert.equal(formatDuration(5600), '5.6s')
    assert.equal(formatDuration(59_940), '59.9s')
    assert.equal(formatDuration(65_000), '1m 5s')
  })
})

describe('counts', () => {
  test('lists non-zero counts, worst first', () => {
    assert.deepEqual(countParts({ passed: 2, failed: 1, error: 0, notRun: 3, inconclusive: 0 }), [
      '1 failed',
      '2 passed',
      '3 not run',
    ])
    assert.deepEqual(countParts({ passed: 0, failed: 0, error: 2, notRun: 0, inconclusive: 1 }), [
      '2 errors',
      '1 inconclusive',
    ])
    assert.deepEqual(countParts({ passed: 0, failed: 0, error: 0, notRun: 0, inconclusive: 0 }), [])
    assert.equal(plural(1, 'test'), '1 test')
    assert.equal(plural(0, 'test'), '0 tests')
  })
})

describe('quoteRecorded', () => {
  test('quotes with escapes', () => {
    assert.equal(quoteRecorded(truncateText('Saving…')), '"Saving…"')
    assert.equal(quoteRecorded(truncateText('a "b"\n\tc')), '"a \\"b\\"\\n\\tc"')
    assert.equal(quoteRecorded(truncateText('')), '""')
  })

  test('escapes every control character, so page text cannot drive a terminal', () => {
    assert.equal(quoteRecorded(truncateText('Saved\u001b[2J\u007f\u009b31m')), '"Saved\\u001b[2J\\u007f\\u009b31m"')
    assert.equal(printable('a\u0000b\u0085c é ✓'), 'a\\u0000b\\u0085c é ✓')
  })

  test('a message keeps its lines, and each is printable, since a message may quote the page', () => {
    assert.deepEqual(messageLines('Expected "Saved", received "\u009b31mSaved".\nLooked 3 times.'), [
      'Expected "Saved", received "\\u009b31mSaved".',
      'Looked 3 times.',
    ])
  })

  test('notes a value the runner truncated, with its recorded length', () => {
    assert.equal(quoteRecorded({ text: 'abc', truncated: true, length: 9000 }), '"abc"… (3 of 9000 characters)')
  })

  test('cuts a long value for the terminal', () => {
    const quoted = quoteRecorded(truncateText('z'.repeat(1000)))
    assert.equal(quoted, `"${'z'.repeat(300)}"… (300 of 1000 characters)`)
  })

  test('formats every kind of failure detail', () => {
    assert.equal(formatDetail('hit test'), '"hit test"')
    assert.equal(formatDetail(2), '2')
    assert.equal(formatDetail(false), 'false')
    assert.equal(formatDetail(null), 'null')
    assert.equal(formatDetail({ text: 'x', truncated: true, length: 5000 }), '"x"… (1 of 5000 characters)')
  })
})

describe('commands', () => {
  test('quotes for a shell only as much as needed', () => {
    assert.equal(shellQuote('examples/task.retest.ts', 'darwin'), 'examples/task.retest.ts')
    assert.equal(shellQuote('http://127.0.0.1:4173/app', 'darwin'), 'http://127.0.0.1:4173/app')
    assert.equal(shellQuote('examples/task.retest.ts > saves a task', 'darwin'), '"examples/task.retest.ts > saves a task"')
    assert.equal(shellQuote('', 'darwin'), '""')
    assert.equal(shellQuote('costs $5', 'darwin'), "'costs $5'")
    assert.equal(shellQuote(`it's "quoted" \\ !`, 'darwin'), `'it'\\''s "quoted" \\ !'`)
    assert.equal(shellQuote('runs\\finished', 'darwin'), "'runs\\finished'")
  })

  // PowerShell reads a bare comma as its array operator and a leading @ as splatting; Git Bash reads a backslash as an
  // escape. Single quotes keep each of these as written in both.
  test('on Windows, quotes what PowerShell or Git Bash would read apart: a comma, a leading @ and a backslash', () => {
    assert.equal(shellQuote('action=500,test=3000', 'win32'), '"action=500,test=3000"')
    assert.equal(shellQuote('action=500,test=3000', 'darwin'), 'action=500,test=3000')
    assert.equal(shellQuote('@scope/app', 'win32'), '"@scope/app"')
    assert.equal(shellQuote('user@host', 'win32'), 'user@host')
    assert.equal(shellQuote('.retest\\runs\\2026-09-30T09-15-00.000Z', 'win32'), "'.retest\\runs\\2026-09-30T09-15-00.000Z'")
    assert.equal(shellQuote('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'win32'), "'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'")
    assert.equal(shellQuote('examples/task.retest.ts > saves a task', 'win32'), '"examples/task.retest.ts > saves a task"')
    assert.equal(shellQuote('costs $5', 'win32'), "'costs $5'")
    assert.equal(shellQuote(`it's "quoted"`, 'win32'), `'it''s "quoted"'`)
    assert.equal(shellQuote('', 'win32'), '""')
  })

  // PowerShell reads “ ” „ as a double quote and ‘ ’ ‚ ‛ as a single quote; elsewhere they are characters like any other.
  test('on Windows, a typographic quote never ends the quoted value in PowerShell', () => {
    assert.equal(shellQuote('the checks are the parent’s', 'win32'), '"the checks are the parent’s"')
    assert.equal(shellQuote('says “saved”', 'win32'), "'says “saved”'")
    assert.equal(shellQuote('says “saved”', 'darwin'), '"says “saved”"')
    assert.equal(shellQuote('the parent’s $5', 'win32'), "'the parent’’s $5'")
    assert.equal(shellQuote('the parent’s $5', 'darwin'), "'the parent’s $5'")
  })

  // cmd.exe, PowerShell and Git Bash all hand a forward slash to the program as it is, and Windows reads it as a separator.
  test('on Windows, the inspect command names the run folder with forward slashes, bare where it has no space', () => {
    assert.equal(formatInspectCommand({ runFolder: '.retest\\runs\\2026-09-30T09-15-00.000Z', testId: 'tests/a.retest.ts > saves' }, 'win32'), 'npx retest inspect .retest/runs/2026-09-30T09-15-00.000Z --test "tests/a.retest.ts > saves"')
    assert.equal(formatInspectCommand({ runFolder: 'C:\\Users\\Ada Lovelace\\run', json: true }, 'win32'), 'npx retest inspect "C:/Users/Ada Lovelace/run" --json')
    assert.equal(formatInspectCommand({ runFolder: '.retest/runs/a' }, 'darwin'), 'npx retest inspect .retest/runs/a')
  })

  test('rerun repeats the file, browser, base URL and changed timeouts', () => {
    const [started] = stamp([runStarted('/work', { timeouts: { ...defaultTimeouts, assertion: 1000 } })])
    assert.equal(started?.type, 'run.started')
    if (started?.type !== 'run.started') return
    assert.equal(
      formatRerunCommand(started, { file, line: 3 }),
      'npx retest run examples/task.retest.ts:3 --browser "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --base-url http://127.0.0.1:4173 --timeouts assertion=1000',
    )
    const { baseUrl: _, ...withoutBaseUrl } = started.options
    const plainRun = { ...started, options: { ...withoutBaseUrl, timeouts: defaultTimeouts } }
    assert.equal(
      formatRerunCommand(plainRun, { file }),
      'npx retest run examples/task.retest.ts --browser "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"',
    )
    assert.match(formatRerunCommand(plainRun, { file, line: 12, row: 2 }), /^npx retest run "examples\/task\.retest\.ts:12#2" --browser /)
  })

  // A config's own budgets are in the recorded timeouts too; only what the command line gave is repeated.
  test('rerun repeats the budgets the command line gave, and none of them when it gave none', () => {
    const [started] = stamp([runStarted('/work', { timeouts: { ...defaultTimeouts, action: 20_000, assertion: 1000 } })])
    assert.equal(started?.type, 'run.started')
    if (started?.type !== 'run.started') return
    const fromConfig = { ...started, options: { ...started.options, commandLineTimeouts: {} } }
    assert.doesNotMatch(formatRerunCommand(fromConfig, { file, line: 3 }), /--timeouts/)
    const given = { ...started, options: { ...started.options, commandLineTimeouts: { assertion: 1000 } } }
    assert.match(formatRerunCommand(given, { file, line: 3 }), / --timeouts assertion=1000$/)
  })

  test('inspect names the run folder, the ASCII test id and JSON output', () => {
    assert.equal(formatInspectCommand({ runFolder: '.retest/runs/a' }), 'npx retest inspect .retest/runs/a')
    assert.equal(
      formatInspectCommand({ runFolder: 'my runs/a', testId: savesTask, json: true }),
      'npx retest inspect "my runs/a" --test "examples/task.retest.ts > saves a task" --json',
    )
  })
})

describe('diffLines', () => {
  test('marks lines only in one text and keeps the shared ones in order', () => {
    assert.deepEqual(diffLines('a\nb\nc', 'a\nx\nc'), [
      { kind: 'same', text: 'a' },
      { kind: 'expected', text: 'b' },
      { kind: 'received', text: 'x' },
      { kind: 'same', text: 'c' },
    ])
    assert.deepEqual(diffLines('a\nc', 'a\nb\nc'), [
      { kind: 'same', text: 'a' },
      { kind: 'received', text: 'b' },
      { kind: 'same', text: 'c' },
    ])
    assert.deepEqual(diffLines('a\nb', 'b'), [
      { kind: 'expected', text: 'a' },
      { kind: 'same', text: 'b' },
    ])
    assert.deepEqual(diffLines('same', 'same'), [{ kind: 'same', text: 'same' }])
    assert.deepEqual(diffLines('x\r\ny', 'x\ny'), [
      { kind: 'same', text: 'x' },
      { kind: 'same', text: 'y' },
    ])
  })

  test('keeps the lines both texts start and end with, and shows the rest of each side whole when it is too long to compare line by line', () => {
    const many = (prefix: string): string[] => Array.from({ length: 600 }, (_, index) => `${prefix} ${index}`)
    const lines = diffLines(['head', ...many('a'), 'tail'].join('\n'), ['head', ...many('b'), 'tail'].join('\n'))
    assert.equal(lines.length, 1202)
    assert.deepEqual(lines.filter((line) => line.kind === 'same').map((line) => line.text), ['head', 'tail'])
    const changed = diffLines(many('a').join('\n'), many('a').map((text) => (text === 'a 300' ? 'a 300 changed' : text)).join('\n'))
    assert.deepEqual(changed.filter((line) => line.kind !== 'same'), [{ kind: 'expected', text: 'a 300' }, { kind: 'received', text: 'a 300 changed' }], 'one changed line of a long text is found')
  })
})

describe('codeFrame', () => {
  const source = ['one', 'two', 'three', 'four', 'five'].join('\n')

  test('shows two lines before and one after, with the line marked', () => {
    const frame = codeFrame(source, 3)
    assert.deepEqual(frame, {
      ok: true,
      lines: [
        { number: 1, text: 'one', marked: false },
        { number: 2, text: 'two', marked: false },
        { number: 3, text: 'three', marked: true },
        { number: 4, text: 'four', marked: false },
      ],
    })
  })

  test('stays inside the file at its edges', () => {
    const first = codeFrame(source, 1)
    const last = codeFrame(source, 5)
    assert.deepEqual(first.ok ? first.lines.map((line) => line.number) : [], [1, 2])
    assert.deepEqual(last.ok ? last.lines.map((line) => line.number) : [], [3, 4, 5])
  })

  test('explains a line past the end or a missing file', () => {
    assert.deepEqual(codeFrame(source, 9), {
      ok: false,
      problem: 'line 9 is past the end of the file, which may have changed since the run',
    })
    const empty = temporaryFolder()
    assert.deepEqual(readCodeFrame(empty, { file, line: 1, column: 1 }), { ok: false, problem: 'the file is gone' })
    assert.equal(readCodeFrame(projectFolder(), { file, line: 7, column: 3 }).ok, true)
  })
})

describe('RunRecord', () => {
  test('files each test under its file and keeps its events in order', () => {
    const record = recordEvents(lostBrowserRun('/work'))
    assert.deepEqual([...record.files.keys()], [file])
    assert.deepEqual(
      record.files.get(file)?.tests.map((test) => test.testId),
      [savesTask, showsCount],
    )
    const saves = record.tests.get(savesTask)
    assert.deepEqual(
      saves?.events.map((event) => event.type),
      ['test.started', 'action.completed', 'navigation', 'action.completed', 'action.failed', 'test.finished'],
    )
    const count = record.tests.get(showsCount)
    assert.equal(count?.started, undefined)
    assert.equal(count?.finished?.status, 'not_run')
    assert.equal(record.finished?.exitCode, 2)
    assert.equal(record.last?.type, 'run.finished')
  })

  test('keeps events for a test nobody described apart', () => {
    const record = recordEvents(
      stamp([runStarted('/work'), { type: 'navigation', testId: 'ghost > test', attemptId: 'a', url: 'http://x/' }]),
    )
    assert.equal(record.tests.size, 0)
    assert.equal(record.strays.length, 1)
  })
})

describe('RunRecord release and end-of-run redaction', () => {
  const location = { file: 'a.retest.ts', line: 1, column: 1 }
  const variant = { web: 'chromium' }
  const named = { variant, variantKey: 'web=chromium' }

  function attempt(testId: string, attemptId: string, status: TestStatus): EventBody[] {
    const scope = { testId, attemptId, ...named }
    return [
      { type: 'test.started', ...scope, name: testId, file: 'a.retest.ts', location },
      { type: 'action.completed', ...scope, command: 'goto', session: 'web', durationMs: 3 },
      { type: 'assertion.passed', ...scope, session: 'web', matcher: 'toBeVisible', locator: { by: 'testId', value: 'saved' }, expected: null, actual: null, attempts: 1, durationMs: 4, judgedBy: 'parent' },
      { type: 'test.finished', ...scope, status, durationMs: 9, assertionCount: 1, ending: { kind: status === 'passed' ? 'passed' : 'skipped' } },
    ]
  }

  function finished(events: readonly RetestEvent[], testId: string): Extract<RetestEvent, { type: 'test.finished' }> {
    const found = events.find((event): event is Extract<RetestEvent, { type: 'test.finished' }> => event.type === 'test.finished' && event.testId === testId)
    assert.ok(found, `${testId} finished`)
    return found
  }

  const collected: EventBody = {
    type: 'collection.completed',
    file: 'a.retest.ts',
    tests: ['passes', 'fails', 'again'].map((name) => ({ testId: name, name, location, variants: [variant] })),
  }

  test('keeps nothing of a test that passed once it is released, and keeps its description', () => {
    const events = stamp([collected, ...attempt('passes', 'p1', 'passed')])
    const record = new RunRecord()
    for (const event of events) record.add(event)
    const entry = record.test('passes', 'web=chromium')
    assert.equal(entry?.events.length, 4)
    record.release(finished(events, 'passes'))
    assert.deepEqual(entry?.events, [])
    assert.equal(entry?.started, undefined)
    assert.equal(entry?.finished, undefined)
    assert.deepEqual([entry?.name, entry?.variantKey, entry?.location], ['passes', 'web=chromium', location])
  })

  test('keeps every event of a test a card is made for', () => {
    for (const status of ['failed', 'error', 'inconclusive'] as const) {
      const events = stamp([collected, ...attempt('fails', 'f1', status)])
      const record = new RunRecord()
      for (const event of events) record.add(event)
      record.release(finished(events, 'fails'))
      const entry = record.test('fails', 'web=chromium')
      assert.deepEqual(entry?.events.map((event) => event.type), ['test.started', 'action.completed', 'assertion.passed', 'test.finished'], status)
      assert.equal(entry?.started?.attemptId, 'f1')
    }
  })

  test('keeps no event that comes for a released test, and leaves none among the strays', () => {
    const scope = { testId: 'passes', attemptId: 'p1' }
    const late: EventBody[] = [
      { type: 'session.released', ...scope, ...named, owner: 'ci', sessions: 1, after: 'contexts_closed' },
      // A retention event names no variant, so the record finds its test by the attempt.
      { type: 'artifact.removed', ...scope, kind: 'recording', path: 'recordings/one.mp4', reason: 'passed_attempt_recording', moment: 'attempt_finished', bytes: 2 },
    ]
    const events = stamp([collected, ...attempt('passes', 'p1', 'passed'), ...late])
    const record = new RunRecord()
    for (const event of events) {
      record.add(event)
      if (event.type === 'test.finished') record.release(event)
    }
    assert.deepEqual(record.test('passes', 'web=chromium')?.events, [])
    assert.deepEqual(record.strays, [])
    assert.equal(record.removals.length, 1)
  })

  test('keeps a later attempt of a released test from its start', () => {
    const events = stamp([collected, ...attempt('again', 'a1', 'passed'), ...attempt('again', 'a2', 'failed')])
    const record = new RunRecord()
    for (const event of events) {
      record.add(event)
      if (event.type === 'test.finished') record.release(event)
    }
    const entry = record.test('again', 'web=chromium')
    assert.deepEqual(entry?.events.map((event) => [event.type, event.attemptId]), [
      ['test.started', 'a2'],
      ['action.completed', 'a2'],
      ['assertion.passed', 'a2'],
      ['test.finished', 'a2'],
    ])
    assert.equal(entry?.finished?.status, 'failed')
  })

  test('a record that is never released keeps every event, as before', () => {
    const events = stamp([collected, ...attempt('passes', 'p1', 'passed')])
    const record = new RunRecord()
    for (const event of events) record.add(event)
    assert.equal(record.test('passes', 'web=chromium')?.events.length, 4)
    assert.equal(record.test('passes', 'web=chromium')?.started?.attemptId, 'p1')
  })

  // R1: the end of a run hands each reporter the run's redactor as it stands then, so a card printed at the end never
  // shows a value the run learned after an event it kept, as a secret's function is read only at its first fill.
  test("passes every event it kept of its tests through the run's redactor, and keeps each event's kind", () => {
    const scope = { testId: 'fails', attemptId: 'f1', ...named }
    const late = 'late-K3y9w2Qx7vRt5mZp'
    const shown = { text: late, truncated: false, length: late.length }
    const events = stamp([
      collected,
      { type: 'test.started', ...scope, name: 'fails', file: 'a.retest.ts', location },
      { type: 'assertion.failed', ...scope, session: 'web', matcher: 'toHaveText', locator: { by: 'testId', value: 'key' }, expected: { text: 'Not the key', truncated: false, length: 11 }, actual: shown, attempts: 1, durationMs: 4, failure: { class: 'check_failed', message: `saw ${late}` } },
      { type: 'test.finished', ...scope, status: 'failed', durationMs: 9, assertionCount: 1, failure: { class: 'check_failed', message: `saw ${late}` }, ending: { kind: 'assertion_failed' } },
    ])
    const record = new RunRecord()
    for (const event of events) record.add(event)
    const redactor = new Redactor()
    redactor.learn('apiKey', late)
    record.redactKept((event) => redactor.redactFields(retestEventSchema, event))
    const entry = record.test('fails', 'web=chromium')
    assert.ok(entry !== undefined && !JSON.stringify(entry).includes(late), JSON.stringify(entry))
    assert.deepEqual(entry.events.map((event) => event.type), ['test.started', 'assertion.failed', 'test.finished'])
    assert.equal(entry.finished?.failure?.message, 'saw {{apiKey}}')
  })
})

describe('a check, uncheck, select or scroll in a failure card', () => {
  const terms: LocatorRecipe = { by: 'testId', value: 'terms' }
  const preferences = preferencesProject()

  test('the human card writes a check as the test wrote it, says it went through the label, and shows the page by its title', () => {
    const { human } = renderBoth(checkIgnoredRun(preferences))
    assert.match(
      human,
      /\n {4}Not actionable {3}getByLabel\('Remember me'\)\.check\(\), clicked its label\n {4}Retest clicked it once, and it stayed unchecked\. Retest does not click again\.\n {4}Page {13}"Preferences" at http:\/\/127\.0\.0\.1:4173\/preferences\n {4}Waited {11}5s for check\n {4}check {12}"state"\n\n/,
    )
    assert.doesNotMatch(human, /Locator|inputSent/)
  })

  test('the agent line names the call once, with how it reached the control', () => {
    const { agent } = renderBoth(checkIgnoredRun(preferences))
    assert.match(
      agent,
      /\nfail tests\/preferences\.retest\.ts:8 saves preferences\n {2}not_actionable getByLabel\('Remember me'\)\.check\(\), clicked its label\n {2}Retest clicked it once, and it stayed unchecked\. Retest does not click again\.\n {2}waited 5003ms for check\n {2}check "state"\n {2}inputSent true\n/,
    )
  })

  test('on a touch screen the check says it tapped, through the label or not', () => {
    const tapped = editActions(checkIgnoredRun(preferences), (event) => (event.type === 'action.failed' ? { ...event, touch: true } : event))
    assert.match(renderBoth(tapped).agent, /\n {2}not_actionable getByLabel\('Remember me'\)\.check\(\), tapped its label\n/)
    const direct = editActions(tapped, (event) => {
      if (event.type !== 'action.failed') return event
      const { via, ...fields } = event
      return fields
    })
    assert.match(renderBoth(direct).human, /\n {4}Not actionable {3}getByLabel\('Remember me'\)\.check\(\), tapped\n/)
  })

  test('a select that was lost is marked as set by script, never as a click', () => {
    const { human, agent } = renderBoth(selectLostRun(preferences))
    assert.match(human, /\n {4}Outcome unknown {2}getByLabel\('Country'\)\.select\('Canada'\), set by script\n {4}The browser closed after the choice was sent\.\n/)
    assert.match(agent, /\nerror tests\/preferences\.retest\.ts:5 saves preferences\n {2}outcome_unknown getByLabel\('Country'\)\.select\('Canada'\), set by script\n/)
    assert.doesNotMatch(`${human}${agent}`, /click/)
  })

  test('a select the test gave a list is written with its brackets, even a list of one', () => {
    const listed = editActions(selectLostRun(preferences), (event) => (event.type === 'action.failed' ? { ...event, multiple: true } : event))
    const { human, agent } = renderBoth(listed)
    assert.match(human, /\n {4}Outcome unknown {2}getByLabel\('Country'\)\.select\(\['Canada'\]\), set by script\n/)
    assert.match(agent, /\n {2}outcome_unknown getByLabel\('Country'\)\.select\(\['Canada'\]\), set by script\n/)
  })

  test('a failed scroll reads as the test wrote it, on the page or on an element', () => {
    const scrolled = (locator?: LocatorRecipe): RetestEvent[] =>
      editActions(selectLostRun(preferences), (event) => {
        if (event.type !== 'action.failed') return event
        const { choices, input, changed, locator: selectLocator, ...fields } = event
        return { ...fields, command: 'scroll', scroll: { x: 0, y: 600 }, ...(locator === undefined ? {} : { locator }) }
      })
    assert.match(renderBoth(scrolled()).agent, /\n {2}outcome_unknown page\.scroll\(\{ y: 600 \}\)\n/)
    assert.match(renderBoth(scrolled(terms)).human, /\n {4}Outcome unknown {2}getByTestId\('terms'\)\.scroll\(\{ y: 600 \}\)\n/)
  })

  test('an event without what the call needs falls back to the kind and the locator', () => {
    const bare = editActions(selectLostRun(preferences), (event) => {
      if (event.type !== 'action.failed') return event
      const { choices, ...fields } = event
      return fields
    })
    const { human, agent } = renderBoth(bare)
    assert.match(human, /\n {4}Outcome unknown {2}select, set by script\n[^]*\n {4}Locator {10}getByLabel\('Country'\)\n/)
    assert.match(agent, /\n {2}outcome_unknown select getByLabel\('Country'\), set by script\n/)
  })

  test("an option's label with control characters in it is written as escapes", () => {
    const hostile = editActions(selectLostRun(preferences), (event) => (event.type === 'action.failed' ? { ...event, choices: [{ label: 'Can\u001b[2Jada\u009b' }] } : event))
    const { human, agent } = renderBoth(hostile)
    for (const report of [human, agent]) {
      assert.ok(report.includes(String.raw`getByLabel('Country').select('Can\u001b[2Jada\u009b')`), report)
      assert.doesNotMatch(report, /[\u001b\u009b]/)
    }
  })
})

describe("a page's title beside its address", () => {
  const tasks = projectFolder()
  const preferences = preferencesProject()

  test("a failed assertion's page line shows the title before the address, and the address alone without one", () => {
    const events = failingRun(tasks).map((event) => (event.type === 'assertion.failed' ? { ...event, pageTitle: 'Tasks' } : event))
    assert.match(renderBoth(events).human, /\n {4}Page {13}"Tasks" at http:\/\/127\.0\.0\.1:4173\/\n/)
    assert.match(renderBoth(failingRun(tasks)).human, /\n {4}Page {13}http:\/\/127\.0\.0\.1:4173\/\n/)
  })

  test('a title with control characters in it is quoted and written as escapes, and never replaces the address', () => {
    const events = editActions(checkIgnoredRun(preferences), (event) => (event.type === 'action.failed' ? { ...event, pageTitle: 'Pre\u001b[2Jfs\u009b' } : event))
    const { human } = renderBoth(events)
    assert.ok(human.includes(String.raw`Page             "Pre\u001b[2Jfs\u009b" at http://127.0.0.1:4173/preferences`), human)
    assert.doesNotMatch(human, /[\u001b\u009b]/)
  })

  test("a host check's page names the title the check saw, in the card and in the agent line", () => {
    const checkout = checkoutProject()
    const events = hostCheckFailureRun(checkout).map((event) =>
      event.type === 'host_check.failed' ? { ...event, actual: { ...event.actual, title: 'Your cart' } } : event,
    )
    const { human, agent } = renderBoth(events, hostCheckResult(events))
    assert.match(human, /\n {4}Page {13}"Your cart" at http:\/\/127\.0\.0\.1:4173\/cart\n/)
    assert.match(human, /\n {4}Page {13}"Your cart" at http:\/\/127\.0\.0\.1:4173\/cart, text not found\n/)
    assert.match(agent, /\n {2}host_check_failed address on web expected http:\/\/127\.0\.0\.1:4173\/thanks, page "Your cart" at http:\/\/127\.0\.0\.1:4173\/cart\n/)
  })
})

describe('a press in a failure card', () => {
  const checkout = checkoutProject()
  const pressReports = (events: RetestEvent[]): Reports => renderBoth(events, hostCheckResult(events))

  // The press's key replaced by one with control characters in it, as an untrusted test file's process could send.
  function withKey(events: RetestEvent[], key: string): RetestEvent[] {
    return events.map((event) => (event.type === 'action.failed' ? { ...event, key } : event))
  }

  test('the human card writes it as the test wrote it, with its key, and does not repeat the locator', () => {
    const { human } = pressReports(pressFailureRun(checkout))
    assert.match(
      human,
      /\n {4}Not actionable {3}getByLabel\('Coupon'\)\.press\('Enter'\)\n {4}getByLabel\('Coupon'\) did not get the key: div\.toast took it\.\n {4}Page {13}http:\/\/127\.0\.0\.1:4173\/cart\n {4}Waited {11}15 ms for press\n {4}check {12}"focus"\n {4}element {10}"div\.toast"\n/,
    )
    assert.doesNotMatch(human, /Locator/)
  })

  test("the page's keyboard reads as page.keyboard", () => {
    const { human, agent } = pressReports(keyboardPressLostRun(checkout))
    assert.match(human, /\n {4}Outcome unknown {2}page\.keyboard\.press\('Enter'\)\n {4}The browser closed after the key was sent\.\n/)
    assert.match(agent, /\nerror tests\/checkout\.retest\.ts:8 places an order\n {2}outcome_unknown page\.keyboard\.press\('Enter'\)\n {2}The browser closed after the key was sent\.\n {2}waited 15ms for press\n/)
  })

  test('the agent line names the call once, key and all', () => {
    const { agent } = pressReports(pressFailureRun(checkout))
    assert.match(agent, /\nfail tests\/checkout\.retest\.ts:6 places an order\n {2}not_actionable getByLabel\('Coupon'\)\.press\('Enter'\)\n {2}getByLabel/)
  })

  test('a key with control characters in it is written as escapes', () => {
    const { human, agent } = pressReports(withKey(pressFailureRun(checkout), 'a\u001b[2J\u009b'))
    for (const report of [human, agent]) {
      assert.ok(report.includes(String.raw`getByLabel('Coupon').press('a\u001b[2J\u009b')`), report)
      assert.doesNotMatch(report, /[\u001b\u009b]/)
    }
  })
})

describe('a layout check in a failure card', () => {
  const layoutRoot = projectFolder()
  const help = { by: 'testId', value: 'help' } as const
  const check = layoutCheck({ matcher: 'toOverlap', other: help, not: true })
  const received = 'share 32 by 32 pixels at 768 pixels wide'

  function overlapFailure(original: Failure): Failure {
    const message = `getByTestId('save') and getByTestId('help') overlap: they share 32 by 32 pixels at 768 pixels wide. Looked 14 times in 5000 ms.`
    const details = { expected: truncateText(check.expected), received: truncateText(received), attempts: 14, timeoutMs: 5000, comparison: check.comparison }
    return { ...original, class: 'check_failed', message, details }
  }

  function overlapRun(): RetestEvent[] {
    return failingRun(layoutRoot).map((event) => {
      if (event.type === 'assertion.failed') {
        const failure = overlapFailure(event.failure)
        const layout = { viewport: { width: 768, height: 1024 }, edge: 768, shared: { across: 32, down: 32 } }
        return { ...event, matcher: check.matcher, locator: { by: 'testId', value: 'save' }, expected: truncateText(check.expected), actual: truncateText(received), comparison: check.comparison, layout, failure }
      }
      if (event.type === 'test.finished' && event.failure !== undefined) return { ...event, failure: overlapFailure(event.failure) }
      return event
    })
  }

  test('the human card names the matcher, the element, what was expected and the pixels measured at the width', () => {
    const { human } = renderBoth(overlapRun())
    assert.match(human, /\n {4}Check failed {5}not\.toOverlap\n {4}Locator {10}getByTestId\('save'\)\n/)
    assert.ok(human.includes(`    - Expected       "share no more than 4 pixels across or down with getByTestId('help')"\n`), human)
    assert.ok(human.includes(`    + Received       "${received}"\n`), human)
    assert.ok(human.includes(`    Compared         ${check.comparison}\n`), human)
  })

  test('the agent block says the same in one line each', () => {
    const { agent } = renderBoth(overlapRun())
    assert.match(agent, /\nfail examples\/task\.retest\.ts:7 saves a task\n {2}check_failed not\.toOverlap getByTestId\('save'\)\n/)
    assert.ok(agent.includes(`  expected "share no more than 4 pixels across or down with getByTestId('help')" received "${received}" waited 5003ms for not.toOverlap, looked 14 times, limit 5000ms\n`), agent)
  })
})

describe('action guard facts', () => {
  // D28, D46, D127: what the guard on input did for an action, as a report says it beside the action.
  const base = { type: 'action.completed', schemaVersion: 1, runId: 'run-1', sequence: 3, time: '2026-11-30T18:00:00.000Z', elapsedMs: 40, origin: 'parent', testId: 'tests/a.retest.ts > fills', attemptId: 'a1', durationMs: 12 } as const

  test("an action's notes say how many input events the guard stopped, and that it went unguarded, and why", () => {
    const held: ActionEvent = { ...base, command: 'click', locator: { by: 'testId', value: 'save' }, stoppedEvents: 2 }
    assert.deepEqual(actionNotes(held), ['the guard stopped 2 input events the page never heard'])
    const unguarded: ActionEvent = { ...base, command: 'fill', locator: { by: 'testId', value: 'field' }, valueLength: 3, unguarded: true }
    assert.deepEqual(actionNotes(unguarded), ["went unguarded: Retest's guard on input was not in place in the page"])
    assert.equal(describeActionCall(unguarded), "fill getByTestId('field')")
    const moved: ActionEvent = { ...base, command: 'mouse', call: { method: 'move', x: 20, y: 30 }, unguarded: true }
    assert.deepEqual(actionNotes(moved), ["went unguarded: Retest's guard on input does not judge a mouse move, a release or a wheel"])
    assert.equal(describeActionCall(moved), 'page.mouse.move(20, 30)')
    assert.deepEqual(actionNotes({ ...moved, call: { method: 'click', x: 20, y: 30 } }), ["went unguarded: Retest's guard on input was not in place in the page"], 'a press the guard missed keeps the first reason')
    const plain: ActionEvent = { ...base, command: 'click', locator: { by: 'testId', value: 'save' } }
    assert.deepEqual(actionNotes(plain), [])
  })
})

describe('jsonl reporter', () => {
  test('writes each event as one line that parses back to the same valid event', async () => {
    const events = failingRun(projectFolder())
    const stdout = capture()
    const reporter = createJsonlReporter({ stdout })
    for (const event of events) await reporter.onEvent(event)
    await reporter.onRunEnd(resultOf(events))
    const lines = stdout.text.split('\n')
    assert.equal(lines.pop(), '')
    assert.equal(lines.length, events.length)
    for (const [index, line] of lines.entries()) {
      const parsed = parse(retestEventSchema, JSON.parse(line))
      assert.ok(parsed.ok, line)
      assert.deepEqual(parsed.value, events[index])
    }
  })

  test('keeps page text with line breaks and line separators inside one line', () => {
    const text = 'one\ntwo\r\nthree\u2028four\u2029five'
    const [event] = stamp([
      {
        type: 'assertion.passed',
        testId: 'a > b',
        attemptId: 'attempt-1',
        matcher: 'toHaveText',
        expected: truncateText(text),
        actual: truncateText(text),
        attempts: 1,
        durationMs: 1,
        judgedBy: 'child',
      },
    ])
    assert.ok(event !== undefined)
    const stdout = capture()
    createJsonlReporter({ stdout }).onEvent(event)
    assert.equal(stdout.text.split('\n').length, 2)
    assert.deepEqual(JSON.parse(stdout.text), event)
  })

  test('writes nothing when the run ends', () => {
    const events = failingRun(projectFolder())
    const stdout = capture()
    createJsonlReporter({ stdout }).onRunEnd(resultOf(events))
    assert.equal(stdout.text, '')
  })
})
