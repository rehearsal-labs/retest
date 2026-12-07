import type { OwnedPage } from '../../src/driver/contract.ts'
import type { CommandResult, PageCommand } from '../../src/protocol/commands.ts'
import type { ChildEvent, EventBody } from '../../src/protocol/events.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { ParentMessage } from '../../src/protocol/messages.ts'
import type { NotedNavigation } from '../../src/runner/page-navigations.ts'
import type { SecretFillContext } from '../../src/runner/running-test.ts'
import type { ProcessEvent } from '../../src/runner/test-file-process.ts'
import type { FakePage } from '../support/fake-browser.ts'
import type { RunRecord } from '../support/run-harness.ts'
import type { ScriptedTest } from '../support/scripted-process.ts'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { formatSessionId } from '../../src/protocol/evidence.ts'
import { failure, truncateText } from '../../src/protocol/failures.ts'
import { childLogFile, resultFile, testId } from '../../src/protocol/run-folder.ts'
import { createAgentReporter } from '../../src/reporters/agent.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { bounded } from '../../src/runner/bounded.ts'
import { testStatus } from '../../src/runner/outcome.ts'
import { PageNavigations } from '../../src/runner/page-navigations.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { RunningTest } from '../../src/runner/running-test.ts'
import { SecretFiller } from '../../src/runner/secrets.ts'
import { TestFileProcess } from '../../src/runner/test-file-process.ts'
import { controlledClock } from '../support/controlled-clock.ts'
import { FakeBrowser } from '../support/fake-browser.ts'
import { runProject, tempProject } from '../support/project.ts'
import { eventsOfType, quickTimeouts, runSupportFiles, supportFile, testNamed } from '../support/run-harness.ts'
import { scriptedApp, scriptedTest } from '../support/scripted-process.ts'
import { capture } from './reporters-fixtures.ts'

describe('core runs', () => {
  describe('a passing run', async () => {
    const record = await runSupportFiles(['passing.retest.ts'], { fake: { saveDelayMs: 150 } })

    test('exits 0 with a complete result, written as returned', () => {
      assert.equal(record.result.exitCode, 0)
      assert.equal(record.result.status, 'passed')
      assert.equal(record.result.complete, true)
      assert.deepEqual(record.result.counts, { passed: 3, failed: 0, error: 0, notRun: 0, inconclusive: 0 })
      assert.deepEqual(record.written, record.result)
      assert.deepEqual(record.result.browser, { product: 'FakeChromium', version: '140.0.0.0', executablePath: '/fake/chromium' })
    })

    test('events run from run.started to run.finished in sequence', () => {
      const types = record.events.map((event) => event.type)
      assert.deepEqual(types.slice(0, 4), ['run.started', 'collection.completed', 'browser.started', 'test.started'])
      assert.equal(types.at(-1), 'run.finished')
      assert.equal(new Set(record.events.map((event) => event.runId)).size, 1)
      const run = eventsOfType(record.events, 'run.started')[0]
      assert.deepEqual(run?.files, [supportFile('passing.retest.ts')])
      assert.equal(run?.options.reporter, 'none')
    })

    test('launches one browser, gives each test a new page, and cleans every page and the browser up', () => {
      assert.equal(record.browsers.length, 1)
      const [browser] = record.browsers
      assert.equal(browser?.pages.length, 3)
      assert.ok(browser?.pages.every((page) => page.disposed))
      assert.equal(browser?.closed, true)
      assert.equal(browser?.launchOptions.logFile, join(record.folder, 'logs/browser.log'))
      assert.equal(browser?.launchOptions.headless, true)
    })

    test('the assertion looked again while the save was pending, and the click happened once', () => {
      assert.equal(record.browsers[0]?.pages[0]?.clicks, 1)
      const clicks = record.browsers[0]?.commands.filter((command) => command.kind === 'click')
      assert.equal(clicks?.length, 1)
      const [saved] = eventsOfType(record.events, 'assertion.passed')
      assert.ok((saved?.attempts ?? 0) > 1, `looked ${saved?.attempts} times`)
      assert.equal(saved?.pageUrl, 'http://127.0.0.1:4173/')
    })

    test('actions carry their locator, page and line, and a fill carries only the length of its value', () => {
      const actions = eventsOfType(record.events, 'action.completed')
      const fill = actions.find((event) => event.command === 'fill')
      assert.deepEqual(fill?.locator, { by: 'testId', value: 'task-title' })
      assert.equal(fill?.valueLength, 'Release checklist'.length)
      assert.deepEqual(fill?.location, { file: supportFile('passing.retest.ts'), line: 5, column: 40 })
      assert.equal(fill?.session, 'page')
      assert.ok(!record.lines.some((line) => line.includes('Release checklist') && line.includes('"action.')), 'no action event holds the typed value')
    })

    test("milestone 1's mode has no variants: no event or result carries one, and the browser names no app", () => {
      assert.ok(record.events.every((event) => !('variant' in event) && !('variantKey' in event)))
      assert.ok(record.result.files.flatMap((file) => file.tests).every((result) => result.variant === undefined && result.variantKey === undefined))
      assert.equal(record.result.browsers, undefined)
      const started = eventsOfType(record.events, 'browser.started')[0]
      assert.deepEqual([started?.app, started?.target], [undefined, undefined])
      assert.equal(eventsOfType(record.events, 'run.started')[0]?.options.browserPath, '/fake/chromium')
    })

    test('navigation keeps origin and path only', () => {
      const urls = eventsOfType(record.events, 'navigation').map((event) => event.url)
      assert.deepEqual(urls, ['http://127.0.0.1:4173/', 'http://127.0.0.1:4173/tasks'])
      assert.ok(!record.lines.some((line) => line.includes('draft=1') || line.includes('#top')))
    })

    test('steps nest, carry their events and pass their value back', () => {
      const steps = eventsOfType(record.events, 'step.started')
      assert.deepEqual(
        steps.map((event) => [event.name, event.parentStepId ?? null]),
        [
          ['outer', null],
          ['inner', 'step-1'],
        ],
      )
      const goto = eventsOfType(record.events, 'action.completed').find((event) => event.pageUrl?.endsWith('/tasks'))
      assert.equal(goto?.stepId, 'step-1')
      assert.deepEqual(
        eventsOfType(record.events, 'navigation').map((event) => [event.url, event.stepId ?? null]),
        [
          ['http://127.0.0.1:4173/', null],
          ['http://127.0.0.1:4173/tasks', 'step-1'],
        ],
      )
      assert.equal(testNamed(record.result, 'returns values from nested steps').assertionCount, 2)
    })

    test('a test option sets that test budget', () => {
      assert.equal(testNamed(record.result, 'reads each run of whitespace as one space').status, 'passed')
    })
  })

  describe('a failing run', async () => {
    const record = await runSupportFiles(['failing.retest.ts'])

    test('exits 1, and every test reached a verdict', () => {
      assert.equal(record.result.exitCode, 1)
      assert.equal(record.result.status, 'failed')
      assert.equal(record.result.complete, true)
    })

    test('each failure has its class, line and an honest message', () => {
      const cases: [string, string, number][] = [
        ['shows the wrong text', 'check_failed', 6],
        ['finds nothing', 'not_found', 10],
        ['finds two', 'ambiguous', 14],
        ['stays hidden', 'check_failed', 18],
        ['compares values', 'check_failed', 22],
        ['clicks what is not there', 'not_found', 26],
      ]
      for (const [name, kind, line] of cases) {
        const resultFailure = testNamed(record.result, name).failure
        assert.equal(resultFailure?.class, kind, name)
        assert.equal(resultFailure?.location?.line, line, name)
      }
      assert.match(testNamed(record.result, 'shows the wrong text').failure?.message ?? '', /has text "Draft", expected "Release checklist"\. Compared whole text/)
    })

    test('a failed test keeps a screenshot in the run folder, named in its result', () => {
      const failed = testNamed(record.result, 'shows the wrong text')
      const [shot] = failed.evidence
      assert.ok(shot)
      assert.ok(existsSync(join(record.folder, shot.path)))
      const captured = eventsOfType(record.events, 'evidence.captured').find((event) => event.testId === failed.testId)
      assert.equal(captured?.path, shot.path)
    })

    test('assertion events carry expected, actual, attempts and the budget', () => {
      const failed = eventsOfType(record.events, 'assertion.failed').find((event) => event.matcher === 'toHaveText')
      assert.equal(failed?.expected?.text, 'Release checklist')
      assert.equal(failed?.actual?.text, 'Draft')
      assert.equal(failed?.timeoutMs, 300)
      assert.ok((failed?.attempts ?? 0) >= 3)
    })
  })

  describe('work the test did not finish', async () => {
    const record = await runSupportFiles([
      'unawaited.retest.ts',
      'concurrent.retest.ts',
      'no-assertions.retest.ts',
      'throws.retest.ts',
      'misuse.retest.js',
      'outside-scope.retest.ts',
    ])
    const failureOf = (name: string): { class: string; message: string; details?: Readonly<Record<string, unknown>> } | undefined => testNamed(record.result, name).failure

    test('an assertion never awaited fails the test', () => {
      assert.equal(failureOf('never awaits an assertion')?.class, 'not_awaited')
    })

    test('a failed assertion nobody awaited, or one the test caught, still fails it', () => {
      assert.equal(failureOf('lets a failed assertion go unawaited')?.class, 'not_found')
      assert.equal(failureOf('catches a failed assertion')?.class, 'not_found')
      // Only the failure the test caught names R5, and the message stays the check's own.
      assert.deepEqual([failureOf('catches a failed assertion')?.details?.['rule'], failureOf('lets a failed assertion go unawaited')?.details?.['rule']], ['R5', undefined])
      assert.doesNotMatch(failureOf('catches a failed assertion')?.message ?? '', /R5/)
    })

    test('an action still running, or never awaited, fails the test', () => {
      assert.match(failureOf('returns while an action runs')?.message ?? '', /was still running when the test returned/)
      assert.match(failureOf('never awaits an action')?.message ?? '', /was never awaited/)
    })

    test('a rejection nobody handled fails the test with the original error', () => {
      assert.equal(failureOf('leaves a rejection unhandled')?.message, 'RangeError: nobody handled this')
    })

    test('two commands at once fail with both lines named', () => {
      assert.match(failureOf('sends two actions at once')?.message ?? '', /^Refused: R2 must-check\nLine 4 .* was still running when line 5 .*\nAdd await on line 4\.$/)
      assert.match(failureOf('checks while an action runs')?.message ?? '', /^Refused: R2 must-check\nLine 10 .* line 11 /)
      assert.equal(testNamed(record.result, 'checks two things at once').status, 'passed')
    })

    test('a test without assertions passes with the warning that it has no checks', () => {
      const acted = testNamed(record.result, 'only acts')
      assert.equal(acted.status, 'passed')
      assert.equal(acted.failure, undefined, 'a passed test has no failure')
      assert.deepEqual([acted.warning?.rule, acted.warning?.reason], ['R2', 'no_checks'])
      assert.match(acted.warning?.message ?? '', /^Warning: R2 must-check\nThere are no checks in this test\./)
    })

    test('test code that throws fails with its error and line', () => {
      const thrown = testNamed(record.result, 'throws from test code').failure
      assert.equal(thrown?.message, 'TypeError: The fixture data was wrong.')
      assert.equal(thrown?.location?.line, 5)
      assert.equal(failureOf('declares a test inside a test')?.class, 'usage')
    })

    test('a Retest call that fails outside any test fails the test that was running', () => {
      assert.deepEqual(failureOf('runs while another test is declared'), {
        class: 'usage',
        message: 'test() registers tests while retest loads a test file. Run the file with retest run.',
      })
      assert.deepEqual(failureOf('runs while a check fails outside it'), { class: 'usage', message: 'expect() can only run inside a test.' })
    })

    test('misuse from JavaScript names the fix', () => {
      assert.equal(failureOf('passes a promise to expect')?.message, 'Await the promise before expect().')
      assert.equal(failureOf('calls toBe on a locator')?.message, 'toBe is for values. Use toHaveText or toBeVisible on a locator.')
      assert.equal(failureOf('calls toBeVisible on a value')?.message, 'toBeVisible is for locators. Use toBe on a value.')
      assert.equal(failureOf('fills a number')?.message, 'fill() takes a string, received 42.')
    })

    test('the other tests in a file keep running after a failure', () => {
      assert.equal(record.result.counts.notRun, 0)
      assert.equal(record.result.exitCode, 1)
    })
  })

  describe('test output', async () => {
    const record = await runSupportFiles(['output.retest.ts'], { strict: false })

    test('goes to the file log and to onOutput, never into events', () => {
      const log = readFileSync(join(record.folder, childLogFile(supportFile('output.retest.ts'))), 'utf8')
      assert.equal(log, 'loading the output file\n{"type":"not an event"}\na line on stderr\n')
      assert.deepEqual(
        record.output.map((chunk) => chunk.stream),
        ['stdout', 'stdout', 'stderr'],
      )
      assert.ok(record.output.every((chunk) => chunk.file === supportFile('output.retest.ts')))
      assert.ok(!record.lines.some((line) => line.includes('not an event')))
      assert.equal(record.result.exitCode, 0)
    })
  })
})

describe('RunningTest', () => {
  test('a body due in a process that has already ended never starts, and the report says how the process ended', async () => {
    const child = TestFileProcess.spawn()
    const exit = await child.kill()
    const browser = new FakeBrowser({}, { executablePath: '/fake/chromium', logFile: '/dev/null', headless: true })
    const page = await browser.newPage({}, 1000)
    const emitted: EventBody[] = []
    const running = new RunningTest({
      process: child,
      pages: new Map([['page', page]]),
      testId: 'a.retest.ts > runs',
      attemptId: 'attempt-1',
      timeouts: quickTimeouts,
      emit: (body) => emitted.push(body),
    })
    assert.deepEqual(await running.run(), { assertionCount: 0, checks: { page: 0, value: 0, hooks: 0 }, endedBeforeStart: exit, timedOut: false })
    await running.settle(0)
    running.close()
    assert.deepEqual(emitted, [])
  })
})

describe('browsers launched once the plan is known', () => {
  const config = `import { chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({ apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }) } })
`

  // A test file whose first load, collection's, goes straight through, and whose second, the load that runs its test,
  // waits until a mark named `mark` is in the project's folder.
  function waitsToRun(name: string, mark: string): string {
    return `import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, test } from '@rehearsal-labs/retest'

const root = join(import.meta.dirname, '..')
const collected = join(root, 'collected-${name}')
if (existsSync(collected)) {
  while (!existsSync(join(root, ${JSON.stringify(mark)}))) await delay(10)
} else {
  writeFileSync(collected, '')
}

test('${name} runs', () => {
  expect(1).toBe(1)
})
`
  }

  const passing = (name: string): string => `import { expect, test } from '@rehearsal-labs/retest'

test('${name} runs', () => {
  expect(1).toBe(1)
})
`

  // The kinds of the run's start-up events, each run of the same kind once.
  function startOrder(events: readonly { type: string }[]): string[] {
    const kinds = events.map((event) => event.type).filter((type) => ['run.started', 'collection.completed', 'browser.started', 'test.started'].includes(type))
    return kinds.filter((type, index) => type !== kinds[index - 1])
  }

  test('the browser starts launching while the first test file loads to run, and is told just before its test starts, as before', async () => {
    const root = tempProject({ 'retest.config.ts': config, 'tests/first.retest.ts': waitsToRun('first', 'launching') })
    // The file loads to run only once the launch has begun: a browser launched when the test first asks would never come.
    const record = await runProject(root, { files: ['tests/first.retest.ts'], fake: { holdLaunch: async () => writeFileSync(join(root, 'launching'), '') }, timeouts: { collection: 3000 }, strict: false })
    assert.equal(record.result.exitCode, 0, JSON.stringify(record.result.files))
    assert.equal(record.browsers.length, 1)
    assert.deepEqual(startOrder(record.events), ['run.started', 'collection.completed', 'browser.started', 'test.started'])
  })

  test('the browsers of a run on two workers launch at the same time', async () => {
    const root = tempProject({ 'retest.config.ts': config, 'tests/one.retest.ts': passing('one'), 'tests/two.retest.ts': passing('two') })
    // Each launch waits until both have begun, which a launch that waits for the other to finish never sees.
    let begun = 0
    const both = Promise.withResolvers<void>()
    const record = await runProject(root, {
      strict: false,
      files: ['tests/one.retest.ts', 'tests/two.retest.ts'],
      workers: 2,
      fake: { holdLaunch: async () => { begun += 1; if (begun === 2) both.resolve(); await both.promise } },
    })
    assert.equal(record.result.exitCode, 0, JSON.stringify(record.result.files))
    assert.equal(record.browsers.length, 2)
    assert.equal(eventsOfType(record.events, 'browser.started').length, 2)
  })

  test('a run stopped once its browser began launching, before any test asked for it, closes the browser and tells of none', async () => {
    const root = tempProject({ 'retest.config.ts': config, 'tests/first.retest.ts': waitsToRun('first', 'never') })
    const controller = new AbortController()
    const record = await runProject(root, { files: ['tests/first.retest.ts'], signal: controller.signal, fake: { holdLaunch: async () => controller.abort() } })
    assert.equal(record.result.status, 'interrupted')
    assert.deepEqual(record.browsers.map((browser) => browser.closed), [true], 'the browser the run launched is closed')
    assert.deepEqual(eventsOfType(record.events, 'browser.started'), [])
    assert.equal(record.result.browser, null)
  })
})

describe('stop reasons', () => {
  const reason: Failure = { class: 'interrupted', message: 'The host stopped the run: its budget ran out.' }

  // The human and agent reports of a finished run, as the command line prints them and inspect replays them.
  function reports(record: RunRecord): { human: string; agent: string } {
    const humanOut = capture()
    const agentOut = capture()
    const human = createHumanReporter({ stdout: humanOut, stderr: capture(), color: false, runFolder: 'run' })
    const agent = createAgentReporter({ stdout: agentOut, runFolder: 'run' })
    for (const event of record.events) {
      human.onEvent(event)
      agent.onEvent(event)
    }
    human.onRunEnd(record.result)
    agent.onRunEnd(record.result)
    return { human: humanOut.text, agent: agentOut.text }
  }

  describe('a run stopped with a Failure as its reason', async () => {
    const controller = new AbortController()
    const record = await runSupportFiles(['slow-click.retest.ts', 'passing.retest.ts'], {
      signal: controller.signal,
      timeouts: { action: 10_000, test: 20_000 },
      fake: {
        hang: 'click',
        onCommand: (command) => {
          if (command.kind === 'click') setTimeout(() => controller.abort(reason), 20)
        },
      },
    })

    test('is interrupted and exits 130, and says why in run.finished and in the result', () => {
      assert.deepEqual([record.result.exitCode, record.result.status, record.result.complete], [130, 'interrupted', false])
      const [finished] = eventsOfType(record.events, 'run.finished')
      assert.deepEqual([finished?.exitCode, finished?.status, finished?.failure], [130, 'interrupted', reason])
      assert.deepEqual(record.result.failure, reason)
      assert.deepEqual(record.written, record.result)
    })

    test('each test it stopped, and each it kept from running, carries that reason', () => {
      const stopped = testNamed(record.result, 'clicks something that never answers')
      assert.deepEqual([stopped.status, stopped.failure], ['error', reason])
      const [click] = eventsOfType(record.events, 'action.failed')
      assert.equal(click?.failure.message, `${reason.message} getByTestId('save-task').click() was stopped before it sent any input.`)
      for (const each of [testNamed(record.result, 'runs next'), ...(record.result.files[1]?.tests ?? [])]) {
        assert.deepEqual([each.status, each.failure], ['not_run', reason], each.name)
      }
      assert.equal(record.browsers[0]?.closed, true)
    })

    test('the human and agent reports say why the run stopped, on the test it stopped and for the run', () => {
      const { human, agent } = reports(record)
      assert.match(human, /\n {2}✗ tests\/support\/files\/slow-click\.retest\.ts › clicks something that never answers {2}\d+ ms\n\n {4}Interrupted\n {4}The host stopped the run: its budget ran out\.\n/)
      assert.match(human, /\n {2}Run failed\n {4}Interrupted\n {4}The host stopped the run: its budget ran out\.\n/)
      // The fake browser collects no diagnostics, so the summary's Diagnostics row sets the label column's width.
      assert.match(human, /\n {2}Exit {9}130 · interrupted, incomplete\n/)
      assert.match(agent, /^retest: 1 error, 4 not run \(5\) in [^,]+, exit 130, interrupted, incomplete\nrun failed: interrupted The host stopped the run: its budget ran out\.\n/)
      assert.match(agent, /\nerror tests\/support\/files\/slow-click\.retest\.ts:5 clicks something that never answers\n {2}interrupted The host stopped the run: its budget ran out\.\n/)
    })
  })

  // The host's stop answers the click with the stop's reason, asks the file's process to abort and kills it at once. The
  // process can answer first with its own verdict: the click's answer, which is the reason at the click's place. It gives
  // that verdict only when the answer reaches its test before the abort does; when both arrive close together, as on a
  // slow machine, the abort can win inside the process and its verdict carries no failure. The abort, and the kill of the
  // process asked to abort, are held back here until the process has answered, at most 5 s, so that answer always comes first.
  test('a stopped test whose process answers the stop before it is killed carries the reason as the host gave it', async (t) => {
    const answered = Promise.withResolvers<void>()
    const held = (): Promise<unknown> => Promise.race([answered.promise, delay(5000, undefined, { ref: false })])
    const aborted = new WeakSet<TestFileProcess>()
    const kill = TestFileProcess.prototype.kill
    t.mock.method(TestFileProcess.prototype, 'kill', function (this: TestFileProcess) {
      return aborted.has(this) ? held().then(() => kill.call(this)) : kill.call(this)
    })
    const send = TestFileProcess.prototype.send
    t.mock.method(TestFileProcess.prototype, 'send', function (this: TestFileProcess, message: ParentMessage) {
      if (message.type !== 'abort') return send.call(this, message)
      aborted.add(this)
      void held().then(() => send.call(this, message))
    })
    const answers: (Failure | undefined)[] = []
    const listen = TestFileProcess.prototype.listen
    t.mock.method(TestFileProcess.prototype, 'listen', function (this: TestFileProcess, listener: ((event: ProcessEvent) => void) | undefined) {
      if (listener === undefined) return listen.call(this, undefined)
      listen.call(this, (event) => {
        if (event.kind === 'message' && event.message.type === 'test-finished') {
          answers.push(event.message.failure)
          answered.resolve()
        }
        listener(event)
      })
    })
    const controller = new AbortController()
    const record = await runSupportFiles(['slow-click.retest.ts', 'passing.retest.ts'], {
      signal: controller.signal,
      timeouts: { action: 10_000, test: 20_000 },
      fake: {
        hang: 'click',
        onCommand: (command) => {
          if (command.kind === 'click') setTimeout(() => controller.abort(reason), 20)
        },
      },
    })
    assert.deepEqual(answers, [{ ...reason, location: { file: 'tests/support/files/slow-click.retest.ts', line: 6, column: 39 } }], 'the process answered the stop first')
    const stopped = testNamed(record.result, 'clicks something that never answers')
    assert.deepEqual([stopped.status, stopped.failure], ['error', reason])
    for (const each of [testNamed(record.result, 'runs next'), ...(record.result.files[1]?.tests ?? [])]) {
      assert.deepEqual([each.status, each.failure], ['not_run', reason], each.name)
    }
    assert.match(reports(record).agent, /\nerror tests\/support\/files\/slow-click\.retest\.ts:5 clicks something that never answers\n {2}interrupted The host stopped the run: its budget ran out\.\n/)
  })

  // The order the cancelled run of participants-session-limits.test.ts met under load: the file was collected and its first
  // test held what it needed, but its browser was still launching when the host stopped the run. That test never started,
  // so it is not run, with the host's reason, as the tests after it are; only a test whose body ran ends as an error.
  test('a run stopped while the browser its test waits for still launches records that test as not run, with the reason', async () => {
    const controller = new AbortController()
    const collected = Promise.withResolvers<void>()
    const record = await runSupportFiles(['passing.retest.ts'], {
      signal: controller.signal,
      // The run starts its browser as it begins; the launch is still out when the stop comes, after the first test has had
      // time to wait for it, and the browser comes up after the stop.
      fake: {
        holdLaunch: async () => {
          await collected.promise
          await delay(30)
          controller.abort(reason)
          await delay(50)
        },
      },
      reporters: [{ name: 'collected', onEvent: (event) => { if (event.type === 'collection.completed') collected.resolve() }, onRunEnd: () => undefined }],
    })
    assert.deepEqual([record.result.exitCode, record.result.status], [130, 'interrupted'])
    assert.deepEqual(eventsOfType(record.events, 'test.started'), [], 'no test started')
    const tests = record.result.files.flatMap((file) => file.tests)
    assert.ok(tests.length > 0)
    for (const each of tests) assert.deepEqual([each.status, each.failure], ['not_run', reason], each.name)
    assert.ok(record.browsers.every((browser) => browser.closed), 'the browser that came up after the stop was closed')
  })

  describe('a run stopped with a Failure before it starts', async () => {
    const record = await runSupportFiles(['passing.retest.ts'], { signal: AbortSignal.abort({ class: 'setup_failed', message: 'The host had no room for this run.' }) })

    test('loads nothing, names the reason on each file it did not load, and exits 130', () => {
      assert.deepEqual([record.result.exitCode, record.result.status], [130, 'interrupted'])
      assert.deepEqual(record.result.failure, { class: 'setup_failed', message: 'The host had no room for this run.' })
      assert.deepEqual(record.result.files[0]?.failure, { class: 'setup_failed', message: 'Not loaded: The host had no room for this run.' })
      assert.equal(record.browsers.length, 0)
    })
  })

  describe('a run stopped with a Failure while a file is collected', async () => {
    const controller = new AbortController()
    // The file never finishes loading, so it is still being collected when the host stops the run.
    setTimeout(() => controller.abort(reason), 300)
    const record = await runSupportFiles(['top-level-loop.retest.ts', 'passing.retest.ts'], { signal: controller.signal, timeouts: { collection: 10_000 } })

    test('the file it stopped carries the reason, and the reports still say that the run was stopped and why', () => {
      assert.deepEqual([record.result.exitCode, record.result.failure, record.result.files[0]?.failure], [130, reason, reason])
      const { human, agent } = reports(record)
      assert.match(human, /\n {2}Run failed\n {4}Interrupted\n {4}The host stopped the run: its budget ran out\.\n/)
      assert.match(agent, /\nrun failed: interrupted The host stopped the run: its budget ran out\.\n/)
    })
  })

  describe('a run stopped while a secret function waits for its value', async () => {
    const stopKey = 'retestUnitStopRun'
    const signalKey = 'retestUnitSecretSignal'
    const config = `import { chromium, defineConfig } from '@rehearsal-labs/retest'

export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }) },
  secrets: {
    code: ({ signal }) => {
      Reflect.set(globalThis, '${signalKey}', signal)
      Reflect.get(globalThis, '${stopKey}')()
      return new Promise(() => {})
    },
  },
})
`
    const tests = `import { secret, test } from '@rehearsal-labs/retest'

test('types the code', async ({ page }) => {
  await page.goto('/login')
  await page.getByTestId('password').fill(secret('code'))
})
`
    const controller = new AbortController()
    Reflect.set(globalThis, stopKey, () => setTimeout(() => controller.abort(reason), 20))
    const record = await runProject(tempProject({ 'retest.config.ts': config, 'tests/code.retest.ts': tests }), {
      files: ['tests/code.retest.ts'],
      signal: controller.signal,
      timeouts: { action: 10_000, test: 20_000 },
    })
    const signal: unknown = Reflect.get(globalThis, signalKey)
    Reflect.deleteProperty(globalThis, stopKey)
    Reflect.deleteProperty(globalThis, signalKey)

    test('tells the function through its signal, types nothing, and records the reason', () => {
      assert.ok(signal instanceof AbortSignal && signal.aborted, 'the function was told Retest stopped waiting')
      assert.deepEqual(record.browsers[0]?.pages[0]?.typed, [])
      const [fill] = eventsOfType(record.events, 'action.failed')
      assert.deepEqual(fill?.failure, {
        class: 'interrupted',
        message: `${reason.message} Retest stopped reading the secret "code", and typed nothing.`,
        details: { inputSent: false },
        location: { file: 'tests/code.retest.ts', line: 5, column: 38 },
      })
      assert.deepEqual([record.result.exitCode, record.result.failure], [130, reason])
    })
  })
})

describe('timeouts and driver answers', () => {
  type ActionFailed = Extract<EventBody, { type: 'action.failed' }>

  // A command gets no more time than its test has left, in whole milliseconds rounded down, so the page's clock for it
  // can end up to a millisecond before the test's own timer, and the page can answer that it ran out first. The test's
  // time is what ran out either way, and the failure says so whichever clock ends first.
  test("a command that runs out of the time its test had left fails the test with the test's own budget, before the test's timer fires", async (t) => {
    const clock = controlledClock(t)
    const run = await scriptedTest({ fake: { hang: 'goto' }, timeouts: { test: 500, navigation: 30_000 } })
    // Half a millisecond in, the test has 499.5 ms left: the goto gets 499, and the page's clock for it ends at 499.5.
    await clock.advance(0.5)
    let answered: CommandResult | undefined
    const answering = run.command(1, { kind: 'goto', url: '/' }).then((answer) => { answered = answer; return answer })
    await clock.flush()
    await clock.advance(499)
    await clock.flush()
    const [action] = run.events.map(({ body }) => body).filter((body): body is ActionFailed => body.type === 'action.failed')
    assert.equal(answered, undefined, "the page's answer waits for the test's own end, half a millisecond away")
    assert.equal(action, undefined)
    await clock.advance(1)
    const answer = await answering
    assert.equal(answer.ok, false)
    assert.equal(answer.ok ? undefined : answer.failure.class, 'timeout')
    assert.match(answer.ok ? '' : answer.failure.message, /^The test ran longer than its 500 ms budget\. It was waiting for /)
    run.process.deliver({ type: 'test-finished', ...run.process.scope, status: 'failed', ...(answer.ok ? {} : { failure: answer.failure }), assertionCount: 0, durationMs: 500 })
    const report = await run.report
    await clock.flush()
    assert.equal(report.timedOut, true)
    assert.match(report.failure?.message ?? '', /^The test ran longer than its 500 ms budget\. It was waiting for /)
    const [recorded] = run.events.map(({ body }) => body).filter((body): body is ActionFailed => body.type === 'action.failed')
    assert.equal(recorded?.failure.message, 'goto took longer than 499 ms.', 'the action is recorded as the page answered it')
    run.running.close()
  })

  // R4 and SURFACE part 5: a driver whose own call ran past its time answers `timeout` with how far its input got. Input
  // sent, or that may have been, leaves the outcome unknown, so the step is `outcome_unknown` and the test an `error`, never
  // a failure of the app. One that sent nothing fails the step as a timeout, and so does one that says nothing of its
  // input, as Retest's own drivers answer. A click that held keys says which may still be down (lane D3).
  describe("a driver's timeout answer", () => {
    function timingOut(inputSent: boolean, message: string): (page: FakePage) => OwnedPage {
      return (page) => ({
        get url() {
          return page.url
        },
        readPage: page.readPage.bind(page),
        onNavigation: page.onNavigation.bind(page),
        captureState: page.captureState.bind(page),
        screenshot: page.screenshot.bind(page),
        dispose: page.dispose.bind(page),
        capabilities: page.capabilities,
        execute: async (command, timeoutMs, signal, token) => {
          if (command.kind !== 'click') return page.execute(command, timeoutMs, signal, token)
          return { ok: false, failure: { class: 'timeout', message, details: { inputSent } } }
        },
      })
    }

    const sent = "Retest began to click getByTestId('save-task'), but the page did not confirm it within 1500 ms. It may or may not have taken effect. Shift may still be held down on the page's keyboard."

    test('with input sent, the step is an unknown outcome and the test an error, its words and facts kept', async () => {
      const scripted = await scriptedTest({ wrap: timingOut(true, sent) })
      scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: { kind: 'click', locator: { by: 'testId', value: 'save-task' } }, timeoutMs: 1500 })
      const answer = await scripted.process.answer(1)
      assert.ok(!answer.ok)
      assert.deepEqual(answer.failure, { class: 'outcome_unknown', message: sent, details: { inputSent: true } })
      assert.equal(testStatus(answer.failure), 'error')
      await scripted.finish()
    })

    test('with nothing sent, the step fails as a timeout', async () => {
      const message = "Could not click getByTestId('save-task') within 1500 ms: it kept moving."
      const scripted = await scriptedTest({ wrap: timingOut(false, message) })
      scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: { kind: 'click', locator: { by: 'testId', value: 'save-task' } }, timeoutMs: 1500 })
      const answer = await scripted.process.answer(1)
      assert.equal(answer.ok ? undefined : answer.failure.class, 'timeout')
      assert.equal(answer.ok ? undefined : testStatus(answer.failure), 'failed')
      await scripted.finish()
    })

    test("that says nothing of its input, as Retest's own drivers answer, stays a timeout", async () => {
      const message = 'click took longer than 1500 ms.'
      const scripted = await scriptedTest({
        wrap: (page) => ({ ...timingOut(false, message)(page), execute: async (command, timeoutMs, signal, token) => (command.kind === 'click' ? { ok: false, failure: { class: 'timeout', message } } : page.execute(command, timeoutMs, signal, token)) }),
      })
      scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: { kind: 'click', locator: { by: 'testId', value: 'save-task' } }, timeoutMs: 1500 })
      const answer = await scripted.process.answer(1)
      assert.deepEqual(answer.ok ? undefined : answer.failure, { class: 'timeout', message })
      await scripted.finish()
    })
  })
})

describe('navigations and page titles', () => {
  type Body<Type extends EventBody['type']> = Extract<EventBody, { type: Type }>

  const origin = 'http://127.0.0.1:4173'
  const titles = { '/': 'Home', '/tasks': 'Tasks', '/login': 'Sign in' }
  const link: LocatorRecipe = { by: 'testId', value: 'tasks-link' }
  const field: LocatorRecipe = { by: 'testId', value: 'task-title' }
  const saveTask: LocatorRecipe = { by: 'testId', value: 'save-task' }

  function bodies<Type extends EventBody['type']>(run: ScriptedTest, type: Type): Body<Type>[] {
    return run.events.map(({ body }) => body).filter((body): body is Body<Type> => body.type === type)
  }

  // A command sent from inside a step, as the test process sends it.
  function commandIn(run: ScriptedTest, id: number, command: PageCommand, stepId: string): Promise<CommandResult> {
    run.process.deliver({ type: 'command', ...run.process.scope, id, app: scriptedApp, command, timeoutMs: 500, stepId })
    return run.process.answer(id)
  }

  function navigations(run: ScriptedTest): [string, string | undefined, string | undefined, string | undefined][] {
    return bodies(run, 'navigation').map((event) => [event.url.slice(origin.length), event.title, event.cause, event.stepId])
  }

  describe('navigations', () => {
    test('each names its title, what started it and the step the test was in when it committed', async () => {
      const run = await scriptedTest({ fake: { titles } })
      await commandIn(run, 1, { kind: 'goto', url: '/' }, 'step-1')
      await commandIn(run, 2, { kind: 'click', locator: link }, 'step-2')
      run.page.navigate('/login')
      await commandIn(run, 3, { kind: 'observe', locator: saveTask }, 'step-3')
      await run.finish()
      assert.deepEqual(navigations(run), [
        ['/', 'Home', 'goto', 'step-1'],
        ['/tasks', 'Tasks', 'action', 'step-2'],
        ['/login', 'Sign in', 'page', 'step-2'],
      ])
    })

    test('one whose title comes late waits for it, and is written before any event of a command that began after it committed', async () => {
      const run = await scriptedTest({ fake: { titles, titleDelayMs: 60_000 } })
      await run.command(1, { kind: 'goto', url: '/' })
      await run.command(2, { kind: 'click', locator: link })
      assert.deepEqual(navigations(run), [['/', 'Home', 'goto', undefined]], 'the link opened a page whose title has not come')
      run.page.documentTitle = 'Tasks (3)'
      await run.command(3, { kind: 'observe', locator: saveTask })
      await run.finish()
      const order = run.events.map(({ body }) => (body.type === 'navigation' ? `navigation ${body.url.slice(origin.length)}` : body.type))
      assert.deepEqual(order, ['navigation /', 'action.completed', 'action.completed', 'navigation /tasks', 'observation'])
      assert.deepEqual(navigations(run)[1], ['/tasks', 'Tasks (3)', 'action', undefined], 'the title the page had when it settled')
    })

    test('one whose title never comes is written without one when the test ends', async () => {
      const run = await scriptedTest({ fake: { titles, titleDelayMs: 60_000 } })
      await run.command(1, { kind: 'click', locator: link })
      assert.deepEqual(navigations(run), [], 'nothing is written while the title may still come')
      await run.finish()
      assert.deepEqual(navigations(run), [['/tasks', undefined, 'action', undefined]])
    })

    test('one still waiting when the browser is lost is written without its title, before the command the page answered, which keeps its answer', async () => {
      const run = await scriptedTest({ fake: { titles, titleDelayMs: 60_000, disconnect: { on: 'click', stage: 'before_input' } } })
      await run.command(1, { kind: 'goto', url: '/' })
      run.page.navigate('/login')
      const clicked = run.command(2, { kind: 'click', locator: saveTask })
      await new Promise((resolve) => setImmediate(resolve))
      run.running.browserLost('The browser process exited.')
      const answer = await clicked
      const report = await run.report
      await run.running.settle(0)
      run.running.close()
      const lost = "The page lost its browser before getByTestId('save-task').click() sent any input: The browser process exited."
      assert.deepEqual(answer.ok ? undefined : [answer.failure.class, answer.failure.message], ['session_lost', lost])
      assert.deepEqual([report.failure?.class, report.failure?.message.startsWith(lost)], ['session_lost', true], "the test ends with the page's own answer")
      const order = run.events.map(({ body }) => (body.type === 'navigation' ? `navigation ${body.url.slice(origin.length)} ${body.title ?? '(no title)'} ${body.cause}` : body.type))
      assert.deepEqual(order, ['navigation / Home goto', 'action.completed', 'navigation /login (no title) page', 'action.failed'])
      const [click] = bodies(run, 'action.failed')
      assert.deepEqual([click?.failure.class, click?.failure.message], ['session_lost', lost], 'the page answered, so nothing about it is unknown')
    })

    for (const titleDelayMs of [0, 700, 60_000]) {
      test(`a navigation timeout does not wait further for a title delayed ${titleDelayMs} ms`, async (t) => {
        const clock = controlledClock(t)
        const dispatched = Promise.withResolvers<void>()
        const answered = Promise.withResolvers<void>()
        let run: ScriptedTest
        run = await scriptedTest({
          fake: {
            hang: 'goto',
            titleDelayMs,
            titles: { '/hang': 'Loading' },
            onCommand: (command) => {
              if (command.kind === 'goto') {
                run.page.navigate('/hang', 'goto')
                dispatched.resolve()
              }
            },
            holdAnswer: async (command) => {
              if (command.kind !== 'goto') return
              answered.resolve()
            },
          },
          timeouts: { navigation: 200, test: 5000 },
        })
        let responded = false
        const responding = run.command(1, { kind: 'goto', url: '/hang' }).then((answer) => { responded = true; return answer })
        await dispatched.promise
        await clock.advance(199)
        assert.equal(responded, false, 'the command stays pending before the browser answers')
        assert.equal(bodies(run, 'action.failed').length, 0)
        await clock.advance(1)
        await answered.promise
        assert.equal(responded, true, 'the browser answered, so optional titles cannot hold the command')
        const answer = await responding
        assert.deepEqual(answer.ok ? undefined : [answer.failure.class, answer.failure.message], ['timeout', 'goto took longer than 200 ms.'])
        const [navigation] = bodies(run, 'navigation')
        const [action] = bodies(run, 'action.failed')
        assert.deepEqual([navigation?.url, navigation?.title], [`${origin}/hang`, titleDelayMs === 0 ? 'Loading' : undefined])
        assert.deepEqual(run.events.map(({ body }) => body.type), ['navigation', 'action.failed'])
        assert.ok(action !== undefined && action.durationMs >= 200, `reported after ${action?.durationMs} ms`)
        assert.equal(action.durationMs, clock.now(), 'the event uses the same monotonic clock as the command')
        assert.equal(run.process.sent.filter((message) => message.type === 'command-result').length, 1)
        // A later read settles the old title, but its navigation and command already have their sole records.
        await run.page.execute({ kind: 'observe', locator: saveTask }, 1000)
        await new Promise((resolve) => setImmediate(resolve))
        assert.deepEqual(run.events.map(({ body }) => body.type), ['navigation', 'action.failed'])
        assert.equal(run.process.sent.filter((message) => message.type === 'command-result').length, 1)
        const report = await run.finish()
        assert.equal(report.observed?.[0]?.class, 'timeout')
      })
    }

    test('flushing one app leaves another title waiting and frees later navigation from the flushed title', async () => {
      const recorded: NotedNavigation[] = []
      const pending = new PageNavigations((navigation) => recorded.push(navigation))
      const old = Promise.withResolvers<string | undefined>()
      const other = Promise.withResolvers<string | undefined>()
      pending.note('page', { url: `${origin}/hang`, title: old.promise, cause: 'goto', document: 'new' }, {})
      pending.note('other', { url: `${origin}/other`, title: other.promise, cause: 'goto', document: 'new' }, {})
      pending.writeWaiting('page')
      assert.deepEqual(recorded.map(({ app, document }) => [app, document.url, document.title]), [['page', `${origin}/hang`, undefined]])
      assert.equal(pending.waiting('page'), undefined)
      assert.ok(pending.waiting('other') !== undefined)
      pending.note('page', { url: `${origin}/after`, title: Promise.resolve('After'), cause: 'goto', document: 'new' }, {})
      const next = await bounded(pending.waiting('page') ?? Promise.resolve(), 200)
      assert.equal(next.status, 'done', 'the new navigation is not held behind the old title')
      assert.deepEqual(recorded.map(({ app, document }) => [app, document.url, document.title]), [
        ['page', `${origin}/hang`, undefined],
        ['page', `${origin}/after`, 'After'],
      ])
      const otherWritten = pending.waiting('other')
      other.resolve('Other')
      await otherWritten
      old.resolve('Late')
      await new Promise((resolve) => setImmediate(resolve))
      assert.deepEqual(recorded.map(({ app, document }) => [app, document.url, document.title]), [
        ['page', `${origin}/hang`, undefined],
        ['page', `${origin}/after`, 'After'],
        ['other', `${origin}/other`, 'Other'],
      ])
      assert.equal(pending.waiting('other'), undefined)
    })

    describe('in a run', async () => {
      const file = supportFile('titles.retest.ts')
      const check = { kind: 'address', origin, path: '/tasks' } as const
      const run = (titleDelayMs: number) =>
        runSupportFiles(['titles.retest.ts'], { fake: { titles, titleDelayMs }, hostChecks: { [file]: [check] }, timeouts: { cleanup: 300 } })
      const late = await run(100)
      const never = await run(60_000)

      test('every navigation of the body is written before the host checks and before the test finishes, with the step it committed in', () => {
        const step = eventsOfType(late.events, 'step.started').find((event) => event.name === 'open the tasks')
        for (const [record, title] of [
          [late, 'Tasks'],
          [never, undefined],
        ] as const) {
          const written = eventsOfType(record.events, 'navigation').map((event) => [event.url.slice(origin.length), event.title, event.cause, event.stepId === undefined ? undefined : 'step'])
          assert.deepEqual(written, [
            ['/', 'Home', 'goto', undefined],
            ['/tasks', title, 'action', 'step'],
          ])
          const types = record.events.map((event) => event.type)
          assert.ok(types.lastIndexOf('navigation') < types.indexOf('host_check.passed'))
          assert.ok(types.indexOf('host_check.passed') < types.indexOf('test.finished'))
          assert.equal(record.result.exitCode, 0)
        }
        assert.equal(eventsOfType(late.events, 'navigation')[1]?.stepId, step?.stepId)
      })

      test("the app's last navigation before its host checks says what opened the page they read, and a check records the page's title", () => {
        const [last] = eventsOfType(late.events, 'navigation').slice(-1)
        assert.equal(last?.cause, 'action')
        assert.deepEqual(eventsOfType(late.events, 'host_check.passed')[0]?.actual, { url: `${origin}/tasks`, title: 'Tasks' })
      })
    })
  })

  // Chrome can tell Retest of a link's navigation after the click answered, and the commit can come after the next
  // command began. The browser names the command whose input started it, and the event names that command's step.
  describe('the command that started a navigation', () => {
    const at = (line: number) => ({ file: 'tests/a.retest.ts', line, column: 3 })

    function commandAt(run: ScriptedTest, id: number, command: PageCommand, stepId: string, line: number): Promise<CommandResult> {
      run.process.deliver({ type: 'command', ...run.process.scope, id, app: scriptedApp, command, timeoutMs: 500, stepId, location: at(line) })
      return run.process.answer(id)
    }

    test("an action's navigation that commits after the next command began names the action's step and place, not the next one's", async () => {
      const run = await scriptedTest({ fake: { titles } })
      await commandAt(run, 1, { kind: 'goto', url: '/' }, 'step-1', 4)
      await commandAt(run, 2, { kind: 'click', locator: saveTask }, 'step-2', 5)
      await commandAt(run, 3, { kind: 'observe', locator: saveTask }, 'step-3', 6)
      const clickToken = run.page.commandTokens[1]
      assert.equal(typeof clickToken, 'number', 'the runner gave the click a token')
      run.page.navigate('/tasks', 'action', clickToken)
      run.page.navigate('/login')
      await run.finish()
      const written = bodies(run, 'navigation').map((event) => [event.url.slice(origin.length), event.cause, event.document, event.stepId, event.location?.line])
      assert.deepEqual(written, [
        ['/', 'goto', 'new', 'step-1', 4],
        ['/tasks', 'action', 'new', 'step-2', 5],
        ['/login', 'page', 'new', 'step-3', undefined],
      ])
    })

    test('each command gets its own token, and a token the browser names for no command of this test keeps the step the test was in', async () => {
      const run = await scriptedTest({ fake: { titles } })
      await commandAt(run, 1, { kind: 'goto', url: '/' }, 'step-1', 4)
      await commandAt(run, 2, { kind: 'observe', locator: saveTask }, 'step-2', 5)
      const tokens = run.page.commandTokens
      assert.equal(new Set(tokens).size, 2)
      run.page.navigate('/tasks', 'action', 999)
      await run.finish()
      const [, unknown] = bodies(run, 'navigation')
      assert.deepEqual([unknown?.stepId, unknown?.location], ['step-2', undefined])
    })
  })

  describe('titles the page wrote with spaces and control characters', async () => {
    const record = await runSupportFiles(['titles.retest.ts'], { fake: { titles: { '/': '  Home\u0007\u001b[2J ', '/tasks': ' \t ' } } })

    test('are cleaned by the parent in every event, and one that cleans to nothing is none', () => {
      assert.equal(record.result.exitCode, 0)
      assert.deepEqual(eventsOfType(record.events, 'navigation').map((event) => event.title), ['Home[2J', undefined])
      assert.deepEqual(eventsOfType(record.events, 'action.completed').map((event) => event.pageTitle), ['Home[2J', 'Home[2J'])
      assert.equal(eventsOfType(record.events, 'observation')[0]?.pageTitle, 'Home[2J')
    })
  })

  describe('the page each event names', () => {
    test('an action, a look and the assertion that rests on it name the page they went to, with its title', async () => {
      const run = await scriptedTest({ fake: { titles } })
      await run.command(1, { kind: 'goto', url: '/tasks' })
      await run.command(2, { kind: 'fill', locator: field, value: 'Release' })
      const look = await run.command(3, { kind: 'observe', locator: field })
      const passed: ChildEvent = {
        type: 'assertion.passed',
        testId: run.testId,
        attemptId: run.attemptId,
        matcher: 'toHaveValue',
        expected: truncateText('Release'),
        actual: truncateText('Release'),
        attempts: 1,
        durationMs: 1,
        locator: field,
        check: { matcher: 'toHaveValue', value: 'Release' },
        observationId: 'o1',
        sessionId: formatSessionId(run.attemptId, scriptedApp),
        pageUrl: 'http://evil.example/claimed',
        pageTitle: 'Claimed',
      }
      run.event(passed)
      await run.finish()
      const page = { pageUrl: `${origin}/tasks`, pageTitle: 'Tasks' }
      const named = [...bodies(run, 'action.completed'), ...bodies(run, 'observation'), ...bodies(run, 'assertion.passed')]
      assert.deepEqual(
        named.map((event) => [event.type, event.pageUrl, event.pageTitle]),
        [
          ['action.completed', page.pageUrl, page.pageTitle],
          ['action.completed', page.pageUrl, page.pageTitle],
          ['observation', page.pageUrl, page.pageTitle],
          ['assertion.passed', page.pageUrl, page.pageTitle],
        ],
      )
      assert.deepEqual(look.ok ? look.page : undefined, { url: `${origin}/tasks`, title: 'Tasks' }, 'the test process is told the page too')
    })

    test('an action that fails, and an assertion that named no look, name the page with the title it had', async () => {
      const run = await scriptedTest({ fake: { titles } })
      await run.command(1, { kind: 'goto', url: '/tasks' })
      await run.command(2, { kind: 'click', locator: { by: 'testId', value: 'missing' } })
      run.event({
        type: 'assertion.failed',
        testId: run.testId,
        attemptId: run.attemptId,
        matcher: 'toBeVisible',
        expected: truncateText('visible'),
        actual: null,
        attempts: 1,
        durationMs: 1,
        locator: { by: 'testId', value: 'missing' },
        check: { matcher: 'toBeVisible' },
        pageTitle: 'Claimed',
        failure: failure('check_failed', 'It did not show.'),
      })
      await run.finish()
      const [click] = bodies(run, 'action.failed')
      const [assertion] = bodies(run, 'assertion.failed')
      assert.deepEqual([click?.pageUrl, click?.pageTitle], [`${origin}/tasks`, 'Tasks'])
      assert.deepEqual([assertion?.pageUrl, assertion?.pageTitle], [`${origin}/tasks`, 'Tasks'])
    })

    test("an action that fails after the page moved names the page it was looked for on, after that page's navigation", async () => {
      const run = await scriptedTest({ fake: { titles, titleDelayMs: 800 } })
      await run.command(1, { kind: 'goto', url: '/tasks' })
      const clicked = run.command(2, { kind: 'click', locator: { by: 'testId', value: 'missing' } })
      await new Promise((resolve) => setImmediate(resolve))
      run.page.navigate('/login')
      const answer = await clicked
      await run.finish()
      assert.equal(answer.ok ? undefined : answer.failure.class, 'not_found')
      const [click] = bodies(run, 'action.failed')
      assert.deepEqual([click?.pageUrl, click?.pageTitle], [`${origin}/login`, 'Sign in'], 'the page the element was looked for on, with the title that came late')
      const order = run.events.map(({ body }) => (body.type === 'navigation' ? `navigation ${body.url.slice(origin.length)}` : body.type))
      assert.deepEqual(order, ['navigation /tasks', 'action.completed', 'navigation /login', 'action.failed'])
    })

    test('a title holding a secret reaches the test process redacted, in each answer that names the page', async () => {
      const redactor = new Redactor()
      redactor.learn('password', 'hunter2')
      const run = await scriptedTest({ redactor, fake: { titles: { '/tasks': 'Signed in as hunter2' } } })
      const answers = [
        await run.command(1, { kind: 'goto', url: '/tasks' }),
        await run.command(2, { kind: 'observe', locator: field }),
        await run.command(3, { kind: 'click', locator: saveTask }),
      ]
      await run.finish()
      for (const answer of answers) assert.deepEqual(answer.ok ? answer.page : undefined, { url: `${origin}/tasks`, title: 'Signed in as {{password}}' })
      assert.ok(!JSON.stringify(run.process.sent).includes('hunter2'), 'no message to the test process holds the value')
    })
  })

  describe('a secret fill', () => {
    test("checks the page's address as it stands now, and is told when its test is stopped", async () => {
      const asked = Promise.withResolvers<SecretFillContext>()
      const run = await scriptedTest({
        fake: { titles },
        fillSecret: async (_command, context) => {
          asked.resolve(context)
          await new Promise((resolve) => context.signal.addEventListener('abort', resolve, { once: true }))
          return { ok: false, failure: failure('interrupted', 'The fill was stopped.') }
        },
      })
      await run.command(1, { kind: 'goto', url: '/tasks' })
      run.page.url = 'https://evil.example/login'
      const filled = run.command(2, { kind: 'fill', locator: field, value: { secret: 'password' } })
      const context = await asked.promise
      assert.equal(context.pageUrl, 'https://evil.example/login', 'the address the page is on, which no navigation announced')
      assert.equal(context.signal.aborted, false)
      run.running.revoke(failure('interrupted', 'The run was interrupted.'), 0)
      await filled
      assert.equal(context.signal.aborted, true)
      await run.report
    })

    // An Electron app's window can be reached before its first document commits: a fill that comes first waits for it.
    test("on a window that has opened no address yet waits for its first, within the fill's time, and types there", async () => {
      const served = 'http://127.0.0.1:64294'
      const secrets = new SecretFiller(new Map([['password', { value: 'hunter2' }]]), new Map([['password', { source: { env: 'RETEST_ELECTRON_PASSWORD' }, origins: [served] }]]), new Redactor())
      const run = await scriptedTest({
        fake: { titles },
        fillSecret: (command, context) => secrets.resolve(command, { ...context, appOrigins: [], target: 'electron' }),
      })
      assert.equal(run.page.url, undefined, 'the window has opened nothing')
      const filled = run.command(1, { kind: 'fill', locator: field, value: { secret: 'password' } })
      await new Promise((resolve) => setTimeout(resolve, 60))
      run.page.navigate(`${served}/index.html`)
      const answer = await filled
      assert.ok(answer.ok, JSON.stringify(answer))
      assert.deepEqual(run.page.typed, [{ value: 'hunter2', secret: 'password', url: `${served}/index.html` }])
      await run.finish()
    })
  })

  describe('titles in a run', async () => {
    const variable = 'RETEST_UNIT_TITLE_PASSWORD'
    const password = 'hunter2-4410'
    const config = `import { chromium, defineConfig, env } from '@rehearsal-labs/retest'

export default defineConfig({
  apps: { web: chromium({ baseUrl: '${origin}', executablePath: '/fake/chromium' }) },
  secrets: { password: env('${variable}') },
})
`
    const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('shows the account', async ({ page }) => {
  await page.goto('/account')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('save-task')).toBeVisible()
})
`
    const file = 'tests/account.retest.ts'
    const record = await runProject(tempProject({ 'retest.config.ts': config, [file]: tests }), {
      files: [file],
      env: { [variable]: password },
      fake: { titles: { '/account': `Signed in as ${password}` } },
      hostChecks: { [testId(file, 'shows the account')]: [{ kind: 'text', text: 'Save' }] },
    })

    test('a title holding a secret reads {{name}} in every event that records it, and nothing written holds the value', () => {
      const shown = 'Signed in as {{password}}'
      const events = record.events
      assert.equal(record.result.exitCode, 0)
      assert.deepEqual(eventsOfType(events, 'navigation').map((event) => event.title), [shown])
      assert.deepEqual(eventsOfType(events, 'action.completed').map((event) => event.pageTitle), [shown, shown])
      assert.deepEqual([...eventsOfType(events, 'observation'), ...eventsOfType(events, 'assertion.passed')].map((event) => event.pageTitle).slice(-2), [shown, shown])
      assert.equal(eventsOfType(events, 'host_check.passed')[0]?.actual.title, shown)
      assert.ok(!record.lines.some((line) => line.includes(password)), 'no event holds the value')
      assert.ok(!readFileSync(join(record.folder, resultFile), 'utf8').includes(password))
    })
  })

  // The browser hands a title over long, and the parent redacts it before it cuts it to the length it records.
  describe('long titles in a run', async () => {
    const variable = 'RETEST_UNIT_LONG_TITLE_PASSWORD'
    // Its first two letters, which the last case looks for in every line, are ones no random id of a run holds: an
    // attempt id is lowercase base 36, so a value starting "hu" was found in one by chance.
    const password = 'H#nter2-4410'
    const kept = 'a'.repeat(295)
    const config = `import { chromium, defineConfig, env } from '@rehearsal-labs/retest'

export default defineConfig({
  apps: { web: chromium({ baseUrl: '${origin}', executablePath: '/fake/chromium' }) },
  secrets: { password: env('${variable}') },
})
`
    const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('opens pages with long titles', async ({ page }) => {
  await page.goto('/spanning')
  await page.goto('/after')
  await expect(page.getByTestId('save-task')).toBeVisible()
})
`
    const file = 'tests/long.retest.ts'
    const record = await runProject(tempProject({ 'retest.config.ts': config, [file]: tests }), {
      files: [file],
      env: { [variable]: password },
      fake: { titles: { '/spanning': `${kept}${password} is signed in`, '/after': `${'b'.repeat(305)} ${password}` } },
    })

    test('a secret that runs across the cut is hidden whole, and one that starts after it is gone with the rest', () => {
      assert.equal(record.result.exitCode, 0)
      const recordedTitles = eventsOfType(record.events, 'navigation').map((event) => event.title)
      assert.deepEqual(recordedTitles, [`${kept}{{pas`, 'b'.repeat(300)])
      assert.equal(eventsOfType(record.events, 'assertion.passed')[0]?.pageTitle, 'b'.repeat(300))
      assert.deepEqual(eventsOfType(record.events, 'action.completed').map((event) => event.pageTitle), recordedTitles)
      assert.ok(!record.lines.some((line) => line.includes(password.slice(0, 2))), 'no event holds any part of the value')
    })
  })
})
