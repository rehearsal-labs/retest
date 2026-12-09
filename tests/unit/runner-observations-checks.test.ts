import type { TestContext } from 'node:test'
import type { RunTime } from '../../src/api/run-time.ts'
import type { BrowserCommand, OwnedPage } from '../../src/driver/contract.ts'
import type { CommandResult, Observation, ObserveAfter, PageCommand } from '../../src/protocol/commands.ts'
import type { ChildEvent, EventBody, RetestEvent } from '../../src/protocol/events.ts'
import type { Failure, FailureClass, SourceLocation } from '../../src/protocol/failures.ts'
import type { CheckRecord, LocatorCheckRecord } from '../../src/protocol/locator-checks.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { ObservedFacts } from '../../src/protocol/look-facts.ts'
import type { ParentMessage } from '../../src/protocol/messages.ts'
import type { ReadRequest } from '../../src/protocol/reads.ts'
import type { ProcessEvent } from '../../src/runner/test-file-process.ts'
import type { FakePage } from '../support/fake-browser.ts'
import type { ScriptedTest } from '../support/scripted-process.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { runCheck } from '../../src/assertions/check-loop.ts'
import { playwrightCapabilities, playwrightElectronCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { withEvaluationFailures } from '../../src/evaluation/run-evaluations.ts'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { formatSessionId } from '../../src/protocol/evidence.ts'
import { failure, truncateText } from '../../src/protocol/failures.ts'
import { baselineHoldMs } from '../../src/protocol/screenshot.ts'
import { textComparison } from '../../src/protocol/text.ts'
import { attemptWarning, unprovenReason } from '../../src/runner/must-check.ts'
import { NativePageAdapter } from '../../src/runner/native-pool.ts'
import { isOurs, testStatus } from '../../src/runner/outcome.ts'
import { inState, readFacts, readRefusal, runRead } from '../../src/runner/reads.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { runFilesWith } from '../../src/runner/run.ts'
import { abortGraceMs, RunningTest, staleCheck, type PassedElementCheck } from '../../src/runner/running-test.ts'
import { ServedObservations } from '../../src/runner/observations.ts'
import { TestFileProcess } from '../../src/runner/test-file-process.ts'
import { askUnasked, pickersAfterBody } from '../../src/runner/unasked.ts'
import { rebuildRecordedResult } from '../support/rebuild-recorded-result.ts'
import { fakeCapabilities, fakeLauncher } from '../support/fake-browser.ts'
import { manualTime } from '../support/manual-time.ts'
import { observationOf } from '../support/observation.ts'
import { tempProject } from '../support/project.ts'
import { eventsOfType, isGoneWithin, newRunFolder, printedPids, quickTimeouts, readEvents, runSupportFiles, testNamed } from '../support/run-harness.ts'
import { ScriptedProcess, scriptedApp, scriptedTest } from '../support/scripted-process.ts'
import { openFake } from './native-interaction-fake.ts'

type Body<Type extends EventBody['type']> = Extract<EventBody, { type: Type }>

const title: LocatorRecipe = { by: 'testId', value: 'task-title' }
const missing: LocatorRecipe = { by: 'testId', value: 'missing' }

function bodies<Type extends EventBody['type']>(run: ScriptedTest, type: Type): Body<Type>[] {
  return run.events.map(({ body }) => body).filter((body): body is Body<Type> => body.type === type)
}

describe('locator observations and parent judgement', () => {
  type Claim = {
    type?: 'assertion.passed' | 'assertion.failed'
    locator?: LocatorRecipe
    check?: LocatorCheckRecord
    observationId?: string
    sessionId?: string
    session?: string
    pageUrl?: string
  }

  // An assertion as a test process sends it, with values of its own that the parent must not keep. One that names a
  // look sends back the session this run's page was served in, as Retest's own test process does, unless it names
  // another.
  function claim(run: ScriptedTest, { type = 'assertion.passed', ...fields }: Claim): ChildEvent {
    const reference = fields.observationId === undefined ? {} : { sessionId: formatSessionId(run.attemptId, scriptedApp) }
    const common = {
      testId: run.testId,
      attemptId: run.attemptId,
      matcher: 'toBeVisible',
      expected: truncateText('what the process says'),
      actual: truncateText('what the process saw'),
      comparison: 'as the process pleases',
      attempts: 2,
      durationMs: 5,
      ...reference,
      ...fields,
    }
    return type === 'assertion.passed' ? { type, ...common } : { type, ...common, failure: failure('check_failed', 'It did not show.') }
  }

  async function violated(run: ScriptedTest, pattern: RegExp): Promise<void> {
    const report = await run.report
    assert.equal(report.failure?.class, 'test_error')
    assert.match(report.failure?.message ?? '', pattern)
    assert.equal(run.process.killed, true, 'its process is killed')
    assert.deepEqual([...bodies(run, 'assertion.passed'), ...bodies(run, 'assertion.failed')], [], 'no assertion is written')
  }

  describe('observations', () => {
    test('every look the page answers is written, with its id, before the answer goes, and ids count from o1', async () => {
      const run = await scriptedTest()
      await run.command(1, { kind: 'goto', url: '/tasks' })
      const first = await run.command(2, { kind: 'observe', locator: title })
      const second = await run.command(3, { kind: 'observe', locator: { by: 'testId', value: 'repeated-task' } })
      await run.finish()
      assert.deepEqual([first.ok && first.kind === 'observe' ? first.observationId : undefined, second.ok && second.kind === 'observe' ? second.observationId : undefined], ['o1', 'o2'])
      const looks = bodies(run, 'observation')
      assert.deepEqual(
        looks.map((look) => [look.observationId, look.locator, look.session, look.pageUrl, look.observed.count]),
        [
          ['o1', title, 'page', 'http://127.0.0.1:4173/tasks', 1],
          ['o2', { by: 'testId', value: 'repeated-task' }, 'page', 'http://127.0.0.1:4173/tasks', 2],
        ],
      )
      assert.deepEqual(looks[1]?.observed.items, [
        { text: { text: 'One', truncated: false, length: 3 }, visible: true },
        { text: { text: 'One', truncated: false, length: 3 }, visible: true },
      ])
      assert.ok(looks.every((look) => look.durationMs >= 0))
      assert.ok(run.events.filter(({ body }) => body.type === 'observation').every(({ origin }) => origin === 'parent'))
      const order = run.timeline.filter((entry) => entry === 'observation' || entry === 'command-result')
      assert.deepEqual(order, ['command-result', 'observation', 'command-result', 'observation', 'command-result'])
    })

    test('a look that failed served nothing, writes no event and uses no id', async () => {
      const run = await scriptedTest()
      const failed = await run.command(1, { kind: 'observe', locator: { by: 'role', role: 'button', name: 'Save' } })
      const served = await run.command(2, { kind: 'observe', locator: title })
      await run.finish()
      assert.deepEqual(failed.ok ? undefined : failed.failure.class, 'unsupported')
      assert.ok(!('observationId' in failed))
      assert.equal(served.ok && served.kind === 'observe' ? served.observationId : undefined, 'o1')
      assert.deepEqual(bodies(run, 'observation').map((look) => look.observationId), ['o1'])
    })

    test('a look answered after the test was stopped is neither sent nor written', async () => {
      const received = Promise.withResolvers<void>()
      const released = Promise.withResolvers<void>()
      const heldBack = (command: BrowserCommand): boolean => command.kind === 'observe' && command.locator === missing
      const run = await scriptedTest({
        fake: {
          onCommand: (command) => void (heldBack(command) && received.resolve()),
          holdAnswer: async (command) => {
            if (heldBack(command)) await released.promise
          },
        },
      })
      await run.command(1, { kind: 'observe', locator: title })
      const answer = run.command(2, { kind: 'observe', locator: missing })
      await received.promise
      run.running.revoke(failure('interrupted', 'The run was interrupted.'), 0)
      released.resolve()
      await run.report
      await run.running.settle(1000)
      run.running.close()
      const stopped = await answer
      assert.equal(stopped.ok ? undefined : stopped.failure.class, 'interrupted')
      assert.deepEqual(bodies(run, 'observation').map((look) => [look.observationId, look.locator]), [['o1', title]], 'only the look served before the stop is written')
      assert.equal(run.process.sent.filter((message) => message.type === 'command-result').length, 2)
    })

    test("page text is observed as the test process received it: redacted, and a secret reads as its name", async () => {
      const redactor = new Redactor()
      redactor.learn('password', 'hunter2-7391')
      const run = await scriptedTest({ redactor })
      await run.command(1, { kind: 'fill', locator: title, value: 'hunter2-7391' })
      const answer = await run.command(2, { kind: 'observe', locator: { by: 'testId', value: 'typed-value' } })
      await run.finish()
      assert.equal(answer.ok && answer.kind === 'observe' ? answer.observation.text : undefined, '{{password}}')
      assert.equal(bodies(run, 'observation')[0]?.observed.text?.text, '{{password}}')
    })

    test("a check and a read through a locator that holds a secret's value run, and every failure and record names the secret", async () => {
      const redactor = new Redactor()
      redactor.learn('password', 'hunter2-7391')
      const gate = Promise.withResolvers<void>()
      const looked: string[] = []
      const run = await scriptedTest({ redactor, fake: { onCommand: (command) => looked.push(JSON.stringify(command)), holdAnswer: (command) => (command.kind === 'click' ? gate.promise : Promise.resolve()) } })
      const { testId, attemptId } = run
      const secretText: LocatorRecipe = { by: 'text', text: 'hunter2-7391' }
      const check = (id: number): void => run.process.deliver({ type: 'check', testId, attemptId, id, app: scriptedApp, check: { matcher: 'toBeVisible' }, locator: secretText, timeoutMs: 300 })
      const read = (id: number): void => run.process.deliver({ type: 'read', testId, attemptId, id, app: scriptedApp, request: { kind: 'element', locator: secretText, read: { method: 'textContent' } }, timeoutMs: 300 })
      const answers = (): Failure[] => run.process.sent.flatMap((message) => ((message.type === 'check-result' || message.type === 'read-result') && !message.answer.ok ? [message.answer.failure] : []))
      // While a click holds the page, each is refused in words that name its locator; once it is done, each goes to the page.
      const clicked = run.command(1, { kind: 'click', locator: title })
      while (!looked.some((command) => command.includes('"click"'))) await delay(1)
      check(2)
      read(3)
      gate.resolve()
      await clicked
      check(4)
      read(5)
      while (answers().length < 4) await delay(1)
      const report = await run.finish()
      assert.ok(looked.some((command) => command.includes('hunter2-7391')), 'the page was asked for the locator as the test wrote it')
      const written = run.events.map(({ body }) => redactor.redactFields(retestEventSchema, { schemaVersion: 1, runId: 'run', sequence: 0, time: '', elapsedMs: 0, origin: 'parent', ...body }))
      const heard = JSON.stringify(answers())
      assert.ok(heard.includes('{{password}}') && !heard.includes('hunter2'), heard)
      assert.ok(!JSON.stringify([written, report.failure]).includes('hunter2'), 'no record holds the value')
    })
  })

  describe("the parent's judgement", () => {
    test('a pass the check agrees with is written as the parent judged it: its matcher, expected, comparison, actual and look', async () => {
      const run = await scriptedTest()
      await run.command(1, { kind: 'fill', locator: title, value: 'Release checklist' })
      await run.command(2, { kind: 'observe', locator: title })
      run.event(claim(run, { locator: title, observationId: 'o1', check: { matcher: 'toHaveText', text: 'Release checklist' }, session: 'page' }))
      const report = await run.finish()
      assert.equal(report.failure, undefined)
      const passed = bodies(run, 'assertion.passed')
      assert.equal(passed.length, 1)
      const [written] = passed
      assert.deepEqual(
        [written?.matcher, written?.expected, written?.comparison, written?.actual, written?.observationId, written?.judgedBy],
        ['toHaveText', truncateText('Release checklist'), textComparison, truncateText('Release checklist'), 'o1', 'parent'],
      )
      assert.ok(written !== undefined && !('check' in written), 'the check the process sent is never written')
      assert.deepEqual([written?.attempts, written?.durationMs], [2, 5], 'what the process measured of its own polling stays')
      assert.equal(run.events.find(({ body }) => body.type === 'assertion.passed')?.origin, 'child')
    })

    test('toBeHidden and toHaveCount(0) pass on a look with no match, and name it', async () => {
      const run = await scriptedTest()
      await run.command(1, { kind: 'observe', locator: missing })
      run.event(claim(run, { locator: missing, observationId: 'o1', check: { matcher: 'toBeHidden' } }))
      run.event(claim(run, { locator: missing, observationId: 'o1', check: { matcher: 'toHaveCount', count: 0 } }))
      await run.finish()
      assert.deepEqual(
        bodies(run, 'assertion.passed').map((event) => [event.matcher, event.actual?.text, event.judgedBy]),
        [
          ['toBeHidden', 'no element', 'parent'],
          ['toHaveCount', '0', 'parent'],
        ],
      )
    })

    // A pass on no match cannot tell an element the page never showed from a locator that finds nothing, so the parent
    // says when no look of the attempt has found an element for that locator.
    test('a pass on a look with no match is marked as never matched while no look of the attempt has found that locator', async () => {
      const run = await scriptedTest()
      await run.command(1, { kind: 'observe', locator: missing })
      run.event(claim(run, { locator: missing, observationId: 'o1', check: { matcher: 'toBeHidden' } }))
      run.event(claim(run, { locator: missing, observationId: 'o1', check: { matcher: 'toBeVisible', not: true } }))
      run.event(claim(run, { locator: missing, observationId: 'o1', check: { matcher: 'toHaveCount', count: 0 } }))
      await run.finish()
      assert.deepEqual(
        bodies(run, 'assertion.passed').map((event) => [event.matcher, event.neverMatched]),
        [
          ['toBeHidden', true],
          ['not.toBeVisible', true],
          ['toHaveCount', true],
        ],
      )
    })

    test('a pass on a look with no match is not marked once a look of the attempt found that locator, nor a pass on an element', async () => {
      const saved: LocatorRecipe = { by: 'testId', value: 'saved-task' }
      const hidden: LocatorRecipe = { by: 'testId', value: 'hidden-note' }
      const run = await scriptedTest()
      await run.command(1, { kind: 'observe', locator: saved })
      await run.command(2, { kind: 'click', locator: { by: 'testId', value: 'save-task' } })
      await run.command(3, { kind: 'observe', locator: saved })
      await run.command(4, { kind: 'observe', locator: hidden })
      await run.command(5, { kind: 'observe', locator: title })
      run.event(claim(run, { locator: saved, observationId: 'o1', check: { matcher: 'toBeHidden' } }))
      run.event(claim(run, { locator: hidden, observationId: 'o3', check: { matcher: 'toBeHidden' } }))
      run.event(claim(run, { locator: title, observationId: 'o4', check: { matcher: 'toBeVisible' } }))
      await run.finish()
      assert.deepEqual(
        bodies(run, 'assertion.passed').map((event) => [event.locator, event.observationId, 'neverMatched' in event]),
        [
          [saved, 'o1', false],
          [hidden, 'o3', false],
          [title, 'o4', false],
        ],
      )
    })

    test('a pass on no match is marked when only another locator found an element', async () => {
      const run = await scriptedTest()
      await run.command(1, { kind: 'observe', locator: title })
      await run.command(2, { kind: 'observe', locator: missing })
      run.event(claim(run, { locator: missing, observationId: 'o2', check: { matcher: 'toBeHidden' } }))
      await run.finish()
      assert.deepEqual(bodies(run, 'assertion.passed').map((event) => event.neverMatched), [true])
    })

    test('a test process that claims toBeVisible passed on a look with no match ends test_error, is killed, and no pass is written', async () => {
      const run = await scriptedTest()
      await run.command(1, { kind: 'observe', locator: missing })
      run.event(claim(run, { locator: missing, observationId: 'o1', check: { matcher: 'toBeVisible' } }))
      await violated(run, /sent assertion\.passed for expect\(getByTestId\('missing'\)\)\.toBeVisible\(\), which fails on o1, the look it named, where nothing matched/)
      assert.equal((await run.report).failure?.details?.['rule'], 'R6', 'a pass the runner cannot judge is refused under R6')
    })

    test('a value assertion is written as the test process judged it, and says so', async () => {
      const run = await scriptedTest()
      const value = { type: 'assertion.passed', testId: run.testId, attemptId: run.attemptId, matcher: 'toBe', expected: truncateText('2'), actual: truncateText('2'), attempts: 1, durationMs: 0 } as const
      run.event({ ...value, pageUrl: 'http://evil.example/claimed' })
      await run.finish()
      const [written] = bodies(run, 'assertion.passed')
      assert.deepEqual([written?.matcher, written?.expected, written?.actual, written?.judgedBy], ['toBe', truncateText('2'), truncateText('2'), 'child'])
      assert.ok(written !== undefined && !('pageUrl' in written), 'the address the process claimed is dropped')
    })

    test("a locator assertion takes the address of the look it names, never the one the process sent", async () => {
      const run = await scriptedTest()
      await run.command(1, { kind: 'goto', url: '/tasks' })
      await run.command(2, { kind: 'observe', locator: title })
      await run.command(3, { kind: 'goto', url: '/elsewhere' })
      run.event(claim(run, { locator: title, observationId: 'o1', check: { matcher: 'toBeVisible' }, pageUrl: 'http://evil.example/claimed' }))
      await run.finish()
      assert.equal(bodies(run, 'assertion.passed')[0]?.pageUrl, 'http://127.0.0.1:4173/tasks')
    })

    test("a failed locator assertion keeps its failure, takes the parent's check and the look's value, and carries no judge", async () => {
      const run = await scriptedTest()
      await run.command(1, { kind: 'goto', url: '/tasks' })
      await run.command(2, { kind: 'fill', locator: title, value: 'Draft' })
      await run.command(3, { kind: 'observe', locator: title })
      run.event(claim(run, { type: 'assertion.failed', locator: title, observationId: 'o1', check: { matcher: 'toHaveText', text: 'Release checklist' } }))
      run.event(claim(run, { type: 'assertion.failed', locator: missing, check: { matcher: 'toBeVisible' }, pageUrl: 'http://evil.example/claimed' }))
      await run.finish()
      const [named, unnamed] = bodies(run, 'assertion.failed')
      assert.deepEqual(
        [named?.matcher, named?.expected?.text, named?.actual?.text, named?.observationId, named?.failure.message],
        ['toHaveText', 'Release checklist', 'Draft', 'o1', 'It did not show.'],
      )
      assert.deepEqual([unnamed?.matcher, unnamed?.expected?.text, unnamed?.actual, unnamed?.observationId, unnamed?.pageUrl], ['toBeVisible', 'visible', null, undefined, 'http://127.0.0.1:4173/tasks'])
      assert.ok([named, unnamed].every((event) => event !== undefined && !('judgedBy' in event)))
    })

    test('the look is judged as the test process received it, redacted: a claim about the value itself fails', async () => {
      const redactor = new Redactor()
      redactor.learn('password', 'hunter2-7391')
      const agreed = await scriptedTest({ redactor })
      await agreed.command(1, { kind: 'fill', locator: title, value: 'hunter2-7391' })
      await agreed.command(2, { kind: 'observe', locator: { by: 'testId', value: 'typed-value' } })
      agreed.event(claim(agreed, { locator: { by: 'testId', value: 'typed-value' }, observationId: 'o1', check: { matcher: 'toHaveText', text: '{{password}}' } }))
      await agreed.finish()
      assert.deepEqual(bodies(agreed, 'assertion.passed').map((event) => [event.actual?.text, event.judgedBy]), [['{{password}}', 'parent']])

      const forged = await scriptedTest({ redactor })
      await forged.command(1, { kind: 'fill', locator: title, value: 'hunter2-7391' })
      await forged.command(2, { kind: 'observe', locator: { by: 'testId', value: 'typed-value' } })
      forged.event(claim(forged, { locator: { by: 'testId', value: 'typed-value' }, observationId: 'o1', check: { matcher: 'toHaveText', text: 'hunter2-7391' } }))
      await violated(forged, /toHaveText\(\), which fails on o1/)
      assert.ok(!((await forged.report).failure?.message ?? '').includes('hunter2-7391'), 'the refusal never quotes the value')
    })

    test('an expected text longer than the event keeps is judged whole', async () => {
      const long = `${'a'.repeat(4500)}b${'c'.repeat(499)}`
      const agreed = await scriptedTest()
      await agreed.command(1, { kind: 'fill', locator: title, value: long })
      await agreed.command(2, { kind: 'observe', locator: title })
      agreed.event(claim(agreed, { locator: title, observationId: 'o1', check: { matcher: 'toHaveText', text: long } }))
      await agreed.finish()
      const [written] = bodies(agreed, 'assertion.passed')
      assert.deepEqual([written?.expected?.truncated, written?.expected?.length, written?.expected?.text.length], [true, 5000, 4096])

      const differs = await scriptedTest()
      await differs.command(1, { kind: 'fill', locator: title, value: long })
      await differs.command(2, { kind: 'observe', locator: title })
      differs.event(claim(differs, { locator: title, observationId: 'o1', check: { matcher: 'toHaveText', text: long.replace('b', 'x') } }))
      await violated(differs, /toHaveText\(\), which fails on o1/)
    })
  })

  // A value can be learned after the look that showed it was served, as a function source's is at its first fill. The
  // parent still judges the look as it served it, but writes what it judged with every value it knows by then hidden,
  // before it quotes or cuts anything.
  describe('a value learned after the look was served', () => {
    const echoed: LocatorRecipe = { by: 'testId', value: 'typed-value' }

    async function judgedAfterLearning(typed: string, check: LocatorCheckRecord, value: string): Promise<RetestEvent | undefined> {
      const redactor = new Redactor()
      const run = await scriptedTest({ redactor })
      await run.command(1, { kind: 'fill', locator: title, value: typed })
      await run.command(2, { kind: 'observe', locator: echoed })
      redactor.learn('password', value)
      run.event(claim(run, { locator: echoed, observationId: 'o1', check }))
      await run.finish()
      const [passed] = bodies(run, 'assertion.passed')
      if (passed === undefined) return undefined
      const stamped: RetestEvent = { schemaVersion: 1, runId: 'run', sequence: 0, time: '', elapsedMs: 0, origin: 'child', ...passed }
      return redactor.redactFields(retestEventSchema, stamped)
    }

    test('is hidden whole in what the parent writes, even where the event cuts the text inside it', async () => {
      const value = 'SYNTHETIC-PASSWORD'
      const typed = `${'x'.repeat(4091)}${value}`
      const written = await judgedAfterLearning(typed, { matcher: 'toHaveText', text: typed }, value)
      assert.ok(written?.type === 'assertion.passed', 'the pass is judged on the look as it was served')
      assert.deepEqual([written.judgedBy, written.expected?.text.slice(4091), written.actual?.text.slice(4091)], ['parent', '{{pas', '{{pas'])
      assert.ok(!JSON.stringify(written).includes('SYNT'), 'no part of the value is written')
    })

    test('is hidden before it is quoted, so a value with a quote in it is not written escaped', async () => {
      const value = 'ab"cd'
      const typed = `Welcome ${value}`
      const written = await judgedAfterLearning(typed, { matcher: 'toHaveText', texts: [typed] }, value)
      assert.ok(written?.type === 'assertion.passed')
      assert.deepEqual([written.expected?.text, written.actual?.text], ['["Welcome {{password}}"]', '["Welcome {{password}}"]'])
    })
  })

  describe('claims the parent cannot accept', () => {
    test('a passed locator assertion that names no look', async () => {
      const run = await scriptedTest()
      await run.command(1, { kind: 'observe', locator: title })
      run.event(claim(run, { locator: title, check: { matcher: 'toBeVisible' } }))
      await violated(run, /sent assertion\.passed for getByTestId\('task-title'\) without naming the look it rested on/)
    })

    test('a locator assertion without the check it made, passed or failed', async () => {
      for (const type of ['assertion.passed', 'assertion.failed'] as const) {
        const run = await scriptedTest()
        await run.command(1, { kind: 'observe', locator: title })
        run.event(claim(run, { type, locator: title, observationId: 'o1' }))
        await violated(run, new RegExp(`sent ${type.replace('.', '\\.')} for getByTestId\\('task-title'\\) without the check it made`))
      }
    })

    test('a look this attempt never served', async () => {
      const run = await scriptedTest()
      await run.command(1, { kind: 'observe', locator: title })
      run.event(claim(run, { locator: title, observationId: 'o7', check: { matcher: 'toBeVisible' } }))
      await violated(run, /named the look "o7", which Retest did not serve to this test/)
    })

    test("a look served to an earlier attempt: ids count per attempt", async () => {
      const earlier = await scriptedTest({ attemptId: 'attempt1' })
      await earlier.command(1, { kind: 'observe', locator: title })
      await earlier.finish()
      const later = await scriptedTest({ attemptId: 'attempt2' })
      later.event(claim(later, { locator: title, observationId: 'o1', sessionId: formatSessionId(earlier.attemptId, scriptedApp), check: { matcher: 'toBeVisible' } }))
      await violated(later, /named the look "o1", which Retest did not serve to this test/)
    })

    test('a look at another locator, or on another app', async () => {
      const other = await scriptedTest()
      await other.command(1, { kind: 'observe', locator: { by: 'testId', value: 'save-task' } })
      other.event(claim(other, { locator: title, observationId: 'o1', check: { matcher: 'toBeVisible' } }))
      await violated(other, /named o1, a look at getByTestId\('save-task'\) on page, for an assertion on getByTestId\('task-title'\) on page/)

      // An app the test does not have is refused before any look is judged; a look on another app the test has is refused
      // by the judge, in runner-command-lanes.test.ts.
      const app = await scriptedTest()
      await app.command(1, { kind: 'observe', locator: title })
      app.event(claim(app, { locator: title, observationId: 'o1', check: { matcher: 'toBeVisible' }, session: 'admin' }))
      await violated(app, /sent assertion\.passed for the app "admin", which this test does not use/)
    })

    test('the same locator with its keys in another order is the same locator', async () => {
      const run = await scriptedTest()
      await run.command(1, { kind: 'observe', locator: { by: 'testId', value: 'task-title' } })
      run.event(claim(run, { locator: { value: 'task-title', by: 'testId' }, observationId: 'o1', check: { matcher: 'toBeVisible' } }))
      await run.finish()
      assert.deepEqual(bodies(run, 'assertion.passed').map((event) => [event.observationId, event.judgedBy]), [['o1', 'parent']])
    })

    test('a value assertion that names a look or a check', async () => {
      const run = await scriptedTest()
      await run.command(1, { kind: 'observe', locator: title })
      const value = { type: 'assertion.passed', testId: run.testId, attemptId: run.attemptId, matcher: 'toBe', expected: truncateText('2'), actual: truncateText('2'), attempts: 1, durationMs: 0 } as const
      run.event({ ...value, observationId: 'o1', sessionId: formatSessionId(run.attemptId, scriptedApp) })
      await violated(run, /sent assertion\.passed for a value, naming a look or a locator check, which only a locator assertion has/)
    })
  })

  describe('a real test process that forges a pass', async () => {
    const record = await runSupportFiles(['forged-assertion.retest.ts'])

    test('ends test_error, its process is gone, and no assertion.passed is written for it', async () => {
      const result = testNamed(record.result, 'claims a missing element is visible')
      assert.deepEqual([result.status, result.failure?.class], ['failed', 'test_error'])
      assert.match(result.failure?.message ?? '', /^Refused: R6 runner-judges\nThe process for this file sent assertion\.passed for expect\(getByTestId\('missing'\)\)\.toBeVisible\(\), which fails on o1, the look it named, where nothing matched\.\nCheck the page with Retest's expect\(\), whose look Retest judges itself\.$/)
      assert.equal(result.failure?.details?.['rule'], 'R6')
      assert.deepEqual(eventsOfType(record.events, 'assertion.passed'), [])
      assert.deepEqual(eventsOfType(record.events, 'observation').map((event) => [event.observationId, event.observed.count]), [['o1', 0]])
      const [pid] = printedPids(record.output)
      assert.ok(pid !== undefined && (await isGoneWithin(pid, 1000)), 'the process is gone')
      assert.equal(testNamed(record.result, 'never gets a turn').status, 'not_run')
    })
  })

  // The parent stops the forger and kills its process at once, but the process can answer the stop with its own verdict
  // before the parent hears it end. The kill is held back here so that answer always comes first.
  test('a forged pass whose process answers the stop before it is killed still leaves the next test of its file not run', async (t) => {
    const kill = TestFileProcess.prototype.kill
    t.mock.method(TestFileProcess.prototype, 'kill', function (this: TestFileProcess) {
      return delay(200).then(() => kill.call(this))
    })
    const record = await runSupportFiles(['forged-assertion.retest.ts'])
    const result = testNamed(record.result, 'claims a missing element is visible')
    assert.deepEqual([result.status, result.failure?.class], ['failed', 'test_error'])
    assert.match(result.failure?.message ?? '', /^Refused: R6 runner-judges\nThe process for this file sent assertion\.passed for expect\(getByTestId\('missing'\)\)\.toBeVisible\(\), which fails on o1/)
    const next = testNamed(record.result, 'never gets a turn')
    assert.deepEqual([next.status, next.failure?.class], ['not_run', 'test_error'], JSON.stringify(next.failure))
    assert.deepEqual(eventsOfType(record.events, 'test.started').map((event) => event.testId), [result.testId], 'the next test never started')
  })

  describe('a real test process that claims a pass after the parent failed its assertion on a look it served', async () => {
    const record = await runSupportFiles(['forged-pass.retest.ts'])

    test('is failed by what the parent saw, and the failed assertion is written as the child reported it', () => {
      const result = testNamed(record.result, 'claims a pass after the parent failed its assertion')
      assert.deepEqual([result.status, result.failure?.class, result.ending?.kind], ['failed', 'check_failed', 'assertion_failed'])
      assert.equal(result.failure?.message, "expect(getByTestId('missing')).toBeVisible() failed: nothing matched.")
      assert.deepEqual(eventsOfType(record.events, 'assertion.failed').map((event) => [event.origin, event.observationId, event.failure.class]), [['child', 'o1', 'check_failed']])
      assert.deepEqual(eventsOfType(record.events, 'assertion.passed').map((event) => [event.matcher, event.judgedBy]), [['toBe', 'child']], "only the process's own value assertion passed")
      assert.equal(record.result.exitCode, 1)
    })
  })
})

describe('page looks and negated assertions', () => {
  type Claim = { type?: 'assertion.passed' | 'assertion.failed'; locator?: LocatorRecipe; check?: CheckRecord; matcher?: string; observationId?: string; sessionId?: string }

  function claim(run: ScriptedTest, { type = 'assertion.passed', ...fields }: Claim): Extract<ChildEvent, { type: 'assertion.passed' | 'assertion.failed' }> {
    const reference = fields.observationId === undefined ? {} : { sessionId: formatSessionId(run.attemptId, scriptedApp) }
    const common = {
      testId: run.testId,
      attemptId: run.attemptId,
      session: 'page',
      matcher: 'as the process pleases',
      expected: truncateText('what the process says'),
      actual: truncateText('what the process saw'),
      attempts: 2,
      durationMs: 5,
      pageUrl: 'http://evil.example/claimed',
      ...reference,
      ...fields,
    }
    return type === 'assertion.passed' ? { type, ...common } : { type, ...common, failure: failure('check_failed', 'It did not match.') }
  }

  async function violated(run: ScriptedTest, pattern: RegExp): Promise<void> {
    const report = await run.report
    assert.equal(report.failure?.class, 'test_error')
    assert.match(report.failure?.message ?? '', pattern)
    assert.deepEqual([...bodies(run, 'assertion.passed'), ...bodies(run, 'assertion.failed')], [], 'no assertion is written')
  }

  describe('looks at the page', () => {
    test('a look at the page is served with an id and its session, counted with the looks at locators, and writes no observation event', async () => {
      const run = await scriptedTest({ fake: { titles: { '/tasks': 'Tasks' } } })
      await run.command(1, { kind: 'goto', url: '/tasks' })
      const locator = await run.command(2, { kind: 'observe', locator: title })
      const look = await run.command(3, { kind: 'observePage' })
      await run.finish()
      assert.ok(look.ok && look.kind === 'observePage', JSON.stringify(look))
      assert.deepEqual([look.observationId, look.sessionId, look.observation], ['o2', 'attempt1:page', { url: 'http://127.0.0.1:4173/tasks', title: 'Tasks' }])
      assert.equal(locator.ok && locator.kind === 'observe' ? locator.observationId : undefined, 'o1')
      assert.deepEqual(bodies(run, 'observation').map((event) => event.observationId), ['o1'])
      assert.deepEqual(bodies(run, 'action.completed').map((event) => event.command), ['goto'], 'a look is no action')
    })

    test("a page assertion is judged by the parent on the look it names, and records that look's address and title", async () => {
      const run = await scriptedTest({ fake: { titles: { '/tasks': 'Tasks' } } })
      await run.command(1, { kind: 'goto', url: '/tasks' })
      await run.command(2, { kind: 'observePage' })
      run.event(claim(run, { check: { matcher: 'toHaveURL', url: '/tasks' }, observationId: 'o1', sessionId: 'attempt1:page' }))
      run.event(claim(run, { check: { matcher: 'toHaveTitle', title: 'Login', not: true }, observationId: 'o1' }))
      run.event(claim(run, { type: 'assertion.failed', check: { matcher: 'toHaveTitle', pattern: { pattern: '^Log', flags: '' } }, observationId: 'o1' }))
      const report = await run.finish()
      assert.equal(report.failure, undefined)
      const written = [...bodies(run, 'assertion.passed'), ...bodies(run, 'assertion.failed')]
      assert.deepEqual(
        written.map((event) => [event.type, event.matcher, event.expected?.text, event.actual?.text, event.pageUrl, event.pageTitle, event.observationId]),
        [
          ['assertion.passed', 'toHaveURL', '/tasks', 'http://127.0.0.1:4173/tasks', 'http://127.0.0.1:4173/tasks', 'Tasks', 'o1'],
          ['assertion.passed', 'not.toHaveTitle', 'Login', 'Tasks', 'http://127.0.0.1:4173/tasks', 'Tasks', 'o1'],
          ['assertion.failed', 'toHaveTitle', '/^Log/', 'Tasks', 'http://127.0.0.1:4173/tasks', 'Tasks', 'o1'],
        ],
      )
      assert.deepEqual(bodies(run, 'assertion.passed').map((event) => event.judgedBy), ['parent', 'parent'])
    })

    test('a page assertion that claims a pass the look it names does not show is a protocol violation', async () => {
      const run = await scriptedTest({ fake: { titles: { '/tasks': 'Tasks' } } })
      await run.command(1, { kind: 'goto', url: '/tasks' })
      await run.command(2, { kind: 'observePage' })
      run.event(claim(run, { check: { matcher: 'toHaveURL', url: '/login' }, observationId: 'o1' }))
      await violated(run, /sent assertion\.passed for expect\(page\)\.toHaveURL\(\), which fails on o1, the look it named/)
    })

    test('a page check on a locator, a locator check on a look at the page, and the reverse, are protocol violations', async () => {
      const onLocator = await scriptedTest()
      await onLocator.command(1, { kind: 'observePage' })
      onLocator.event(claim(onLocator, { locator: title, check: { matcher: 'toHaveTitle', title: '' }, observationId: 'o1' }))
      await violated(onLocator, /sent assertion\.passed for getByTestId\('task-title'\) with toHaveTitle, a check of the page/)
      const lookAtPage = await scriptedTest()
      await lookAtPage.command(1, { kind: 'observePage' })
      lookAtPage.event(claim(lookAtPage, { locator: title, check: { matcher: 'toBeHidden' }, observationId: 'o1' }))
      await violated(lookAtPage, /named o1, a look at the page of page, for an assertion on getByTestId\('task-title'\) on page/)
      const lookAtLocator = await scriptedTest()
      await lookAtLocator.command(1, { kind: 'observe', locator: title })
      lookAtLocator.event(claim(lookAtLocator, { check: { matcher: 'toHaveTitle', title: '' }, observationId: 'o1' }))
      await violated(lookAtLocator, /named o1, a look at getByTestId\('task-title'\) on page, for an assertion on the page of page/)
    })

    test("a look's session that another attempt served is refused, as for a locator", async () => {
      const run = await scriptedTest()
      await run.command(1, { kind: 'observePage' })
      run.event(claim(run, { check: { matcher: 'toHaveURL', pattern: { pattern: '.', flags: '' } }, observationId: 'o1', sessionId: 'earlier:page' }))
      await violated(run, /named o1 of the session "earlier:page", but the session "attempt1:page" served this test's o1/)
    })

    test("a page assertion that names its look without the session that served it is refused, as for a locator", async () => {
      const run = await scriptedTest()
      await run.command(1, { kind: 'observePage' })
      const { sessionId: _sessionId, ...withoutSession } = claim(run, { type: 'assertion.failed', check: { matcher: 'toHaveURL', url: '/tasks' }, observationId: 'o1' })
      run.event(withoutSession)
      await violated(run, /named the look "o1" without the session that served it/)
    })

    test('a secret in the title or address is hidden in what the process receives and in what the parent writes', async () => {
      const redactor = new Redactor()
      redactor.learn('password', 'hunter2-7391')
      const run = await scriptedTest({ redactor, fake: { titles: { '/hunter2-7391': 'Hi hunter2-7391' } } })
      await run.command(1, { kind: 'goto', url: '/hunter2-7391' })
      const look = await run.command(2, { kind: 'observePage' })
      run.event(claim(run, { check: { matcher: 'toHaveTitle', title: 'Hi {{password}}' }, observationId: 'o1' }))
      await run.finish()
      assert.deepEqual(look.ok && look.kind === 'observePage' ? look.observation : undefined, { url: 'http://127.0.0.1:4173/{{password}}', title: 'Hi {{password}}', hidden: ['url', 'title'] })
      const [written] = bodies(run, 'assertion.passed')
      assert.deepEqual([written?.actual?.text, written?.pageUrl, written?.pageTitle], ['Hi {{password}}', 'http://127.0.0.1:4173/{{password}}', 'Hi {{password}}'])
    })

    test('a negated pass on a title that holds a hidden secret is refused: the parent judges the look as the process received it, and cannot tell', async () => {
      const redactor = new Redactor()
      redactor.learn('password', 'hunter2-7391')
      const run = await scriptedTest({ redactor, fake: { titles: { '/tasks': 'Hi hunter2-7391' } } })
      await run.command(1, { kind: 'goto', url: '/tasks' })
      await run.command(2, { kind: 'observePage' })
      run.event(claim(run, { check: { matcher: 'toHaveTitle', title: 'Hi there', not: true }, observationId: 'o1' }))
      await violated(run, /sent assertion\.passed for expect\(page\)\.not\.toHaveTitle\(\), which fails on o1, the look it named/)
    })

    test('a pass of a page or locator matcher that sends no check and names no look is refused, as if it were a value', async () => {
      for (const matcher of ['toHaveURL', 'not.toHaveTitle', 'toBeVisible']) {
        const run = await scriptedTest()
        await run.command(1, { kind: 'observePage' })
        run.event(claim(run, { matcher }))
        await violated(run, new RegExp(`sent assertion\\.passed for ${matcher.replace('.', '\\.')} without the check it made or the look it rested on`))
      }
      const value = await scriptedTest()
      value.event(claim(value, { matcher: 'toBe' }))
      await value.finish()
      assert.deepEqual(bodies(value, 'assertion.passed').map((event) => [event.matcher, event.judgedBy]), [['toBe', 'child']], "a value matcher is still the process's own claim")
    })
  })

  describe('negated locator assertions, as the parent judges them', () => {
    test('not.toBeVisible passes on a look with no match, as Playwright documents', async () => {
      const run = await scriptedTest()
      await run.command(1, { kind: 'observe', locator: missing })
      run.event(claim(run, { locator: missing, check: { matcher: 'toBeVisible', not: true }, observationId: 'o1' }))
      await run.finish()
      assert.deepEqual(bodies(run, 'assertion.passed').map((event) => [event.matcher, event.expected?.text, event.judgedBy]), [['not.toBeVisible', 'not visible', 'parent']])
    })

    test('a negated pass on a look that shows the condition true, or on a missing element, is a protocol violation', async () => {
      const visible = await scriptedTest()
      await visible.command(1, { kind: 'observe', locator: title })
      visible.event(claim(visible, { locator: title, check: { matcher: 'toBeVisible', not: true }, observationId: 'o1' }))
      await violated(visible, /sent assertion\.passed for expect\(getByTestId\('task-title'\)\)\.not\.toBeVisible\(\), which fails on o1/)
      const gone = await scriptedTest()
      await gone.command(1, { kind: 'observe', locator: missing })
      gone.event(claim(gone, { locator: missing, check: { matcher: 'toHaveText', text: 'Draft', not: true }, observationId: 'o1' }))
      await violated(gone, /\.not\.toHaveText\(\), which fails on o1, the look it named, where nothing matched/)
    })

    test('a check the parent cannot read, such as a broken pattern, is a protocol violation', async () => {
      const run = await scriptedTest()
      await run.command(1, { kind: 'observe', locator: title })
      run.event(claim(run, { locator: title, check: { matcher: 'toHaveText', pattern: { pattern: '(', flags: '' } }, observationId: 'o1' }))
      await violated(run, /with a check Retest cannot read: Invalid regular expression/)
    })
  })
})

describe('a failed check on a look the parent served, whose process sent a class of its own', () => {
  const repeated: LocatorRecipe = { by: 'testId', value: 'repeated-task' }
  // Every class a test status of `error` comes from: the classes a process could send to turn a failed check into ours.
  const errorClasses: readonly FailureClass[] = ['session_lost', 'outcome_unknown', 'setup_failed', 'cleanup_failed', 'unsupported', 'interrupted', 'reporting_failed', 'evaluation_error']

  type Forged = { locator?: LocatorRecipe; check: CheckRecord; failure: Failure; named?: boolean }

  // A test process that looked at `locator` once, then reports a failed check on that look with a class of its own choosing,
  // and finishes failed with the same failure, as a process lying about why its check failed would.
  async function forgedFailure(run: ScriptedTest, { locator, check, failure: reportedFailure, named = true }: Forged): Promise<{ verdict: Failure | undefined; written: Extract<EventBody, { type: 'assertion.failed' }> | undefined; origin: string | undefined }> {
    const command: PageCommand = locator === undefined ? { kind: 'observePage' } : { kind: 'observe', locator }
    const look = await run.command(1, command)
    assert.ok(look.ok && (look.kind === 'observe' || look.kind === 'observePage') && look.observationId !== undefined && look.sessionId !== undefined, 'the parent served the look')
    const reference = named ? { observationId: look.observationId, sessionId: look.sessionId } : {}
    run.event({ type: 'assertion.failed', testId: run.testId, attemptId: run.attemptId, session: 'page', matcher: check.matcher, ...(locator === undefined ? {} : { locator }), ...reference, check, expected: truncateText('claimed'), actual: truncateText('claimed'), attempts: 1, durationMs: 0, failure: reportedFailure })
    run.process.deliver({ type: 'test-finished', testId: run.testId, attemptId: run.attemptId, status: 'failed', failure: reportedFailure, assertionCount: 1, durationMs: 0 })
    const report = await run.report
    await run.running.settle(0)
    run.running.close()
    const entry = run.events.find(({ body }) => body.type === 'assertion.failed')
    const written = entry?.body.type === 'assertion.failed' ? entry.body : undefined
    return { verdict: withEvaluationFailures({ reported: report.failure, recorded: [], observed: report.observed ?? [] }), written, origin: entry?.origin }
  }

  for (const forgedClass of errorClasses) {
    test(`a forged ${forgedClass} on a look that shows a mismatch leaves the test failed on the app, with the claim kept in also`, async () => {
      const run = await scriptedTest()
      const forged = { class: forgedClass, message: `The process says ${forgedClass}.` }
      const { verdict, written, origin } = await forgedFailure(run, { locator: title, check: { matcher: 'toHaveText', text: 'Something else' }, failure: forged })
      assert.equal(written?.failure.class, 'check_failed', 'the parent writes its own failure first')
      assert.equal(origin, 'parent')
      assert.match(String(written?.failure.details?.['also'] ?? ''), new RegExp(`^${forgedClass}: The process says`))
      assert.equal(verdict?.class, 'check_failed')
      assert.equal(testStatus(verdict), 'failed', 'the app failed a check, which is never ours')
    })
  }

  test("a forged loss on a look that matched nothing is the parent's not_found", async () => {
    const run = await scriptedTest()
    const { verdict, written } = await forgedFailure(run, { locator: missing, check: { matcher: 'toBeVisible' }, failure: { class: 'session_lost', message: 'The browser was lost.' } })
    assert.deepEqual([written?.failure.class, written?.failure.message], ['not_found', "getByTestId('missing') matched no element."])
    assert.equal(testStatus(verdict), 'failed')
  })

  test("a forged loss on a look that matched two elements is the parent's ambiguous", async () => {
    const run = await scriptedTest()
    const { verdict, written } = await forgedFailure(run, { locator: repeated, check: { matcher: 'toHaveText', text: 'Two' }, failure: { class: 'setup_failed', message: 'Setup failed.' } })
    assert.equal(written?.failure.class, 'ambiguous')
    assert.match(written?.failure.message ?? '', /matched 2 elements, and toHaveText needs exactly one/)
    assert.equal(testStatus(verdict), 'failed')
  })

  test("a forged loss on a look at the page whose address fails the check is the parent's check_failed", async () => {
    const run = await scriptedTest()
    await run.command(9, { kind: 'goto', url: '/tasks' })
    const { verdict, written } = await forgedFailure(run, { check: { matcher: 'toHaveURL', url: 'http://127.0.0.1:4173/elsewhere' }, failure: { class: 'outcome_unknown', message: 'Unknown.' } })
    assert.equal(written?.failure.class, 'check_failed')
    assert.equal(testStatus(verdict), 'failed')
  })

  test("a timeout over a mismatching last look is the parent's check_failed, as when a read gives up a moment early", async () => {
    const run = await scriptedTest()
    const { verdict, written } = await forgedFailure(run, { locator: title, check: { matcher: 'toHaveText', text: 'Done' }, failure: { class: 'timeout', message: 'No answer within 297 ms.' } })
    assert.equal(written?.failure.class, 'check_failed')
    assert.match(String(written?.failure.details?.['also'] ?? ''), /^timeout: No answer within 297 ms\./)
    assert.equal(verdict?.class, 'check_failed')
  })

  test('a timeout that names no look stays a timeout: the parent has nothing to judge', async () => {
    const run = await scriptedTest()
    const { verdict, written } = await forgedFailure(run, { locator: title, check: { matcher: 'toHaveText', text: 'Done' }, failure: { class: 'timeout', message: 'The page answered no look within 300 ms.' }, named: false })
    assert.equal(written?.failure.class, 'timeout')
    assert.equal(verdict?.class, 'timeout')
  })

  test("a process that sends the class the parent finds keeps its own words, and the failure is the parent's to observe", async () => {
    const run = await scriptedTest()
    const sent = { class: 'check_failed' as const, message: "Expected 'Done'. Looked 3 times in 300 ms." }
    const { verdict, written, origin } = await forgedFailure(run, { locator: title, check: { matcher: 'toHaveText', text: 'Done' }, failure: sent })
    assert.deepEqual(written?.failure, sent)
    assert.equal(origin, 'child')
    assert.equal(verdict?.class, 'check_failed')
  })

  for (const forgedClass of errorClasses) {
    test(`a forged ${forgedClass} on a look the check passes on is never recorded as one the parent saw`, async () => {
      const run = await scriptedTest()
      await run.command(8, { kind: 'fill', locator: title, value: 'Done' })
      const look = await run.command(1, { kind: 'observe', locator: title })
      assert.ok(look.ok && look.kind === 'observe' && look.observationId !== undefined && look.sessionId !== undefined)
      const forged = { class: forgedClass, message: `The process says ${forgedClass}.` }
      run.event({ type: 'assertion.failed', testId: run.testId, attemptId: run.attemptId, session: 'page', matcher: 'toHaveText', locator: title, observationId: look.observationId, sessionId: look.sessionId, check: { matcher: 'toHaveText', text: 'Done' }, expected: truncateText('Done'), actual: truncateText('Done'), attempts: 1, durationMs: 0, failure: forged })
      run.process.deliver({ type: 'test-finished', testId: run.testId, attemptId: run.attemptId, status: 'failed', failure: forged, assertionCount: 1, durationMs: 0 })
      const report = await run.report
      run.running.close()
      assert.equal(isOurs(forged), true)
      assert.deepEqual(report.observed ?? [], [], 'the parent saw no failure, so the claim is not among its own')
    })
  }

  test("a forged loss on a native look whose tree shows a mismatch is the parent's check_failed, with the claim in also", async (t) => {
    const fake = await openFake(t, { platform: 'ios-simulator', screen: () => [{ type: 'StaticText', identifier: 'state', label: 'Open' }] })
    const process = new ScriptedProcess()
    const events: { body: EventBody; origin: string | undefined }[] = []
    const budgets = { collection: 2000, setup: 2000, action: 2000, assertion: 2000, navigation: 2000, cleanup: 2000, test: 5000 }
    const running = new RunningTest({ process, pages: new Map([['phone', new NativePageAdapter(fake.interaction)]]), testId: 'test', attemptId: 'attempt', timeouts: budgets, emit: (body, origin) => events.push({ body, origin }) })
    const report = running.run()
    const recipe = { by: 'testId', value: 'state' } as const
    process.deliver({ type: 'command', ...process.scope, id: 1, app: 'phone', command: { kind: 'observe', locator: recipe }, timeoutMs: 2000 })
    const look = await process.answer(1)
    if (!look.ok || look.kind !== 'observe') throw new Error('no native look')
    const forged = { class: 'session_lost' as const, message: 'The executor was lost.' }
    process.deliver({ type: 'event', event: { type: 'assertion.failed', testId: 'test', attemptId: 'attempt', session: 'phone', observationId: look.observationId, sessionId: look.sessionId, locator: recipe, matcher: 'toHaveText', check: { matcher: 'toHaveText', text: 'Done' }, attempts: 1, expected: null, actual: null, durationMs: 1, failure: forged } })
    process.deliver({ type: 'test-finished', testId: 'test', attemptId: 'attempt', status: 'failed', failure: forged, assertionCount: 1, durationMs: 0 })
    const ended = await report
    running.close()
    const written = events.find(({ body }) => body.type === 'assertion.failed')
    assert.equal(written?.body.type === 'assertion.failed' ? written.body.failure.class : undefined, 'check_failed')
    assert.match(written?.body.type === 'assertion.failed' ? String(written.body.failure.details?.['also'] ?? '') : '', /^session_lost: The executor was lost\./)
    const verdict = withEvaluationFailures({ reported: ended.failure, recorded: [], observed: ended.observed ?? [] })
    assert.equal(testStatus(verdict), 'failed')
  })
})

// The runner's side of a read or a wait, as functions of the looks a fake page answers and a clock that moves
// only when the read waits.
describe('reads and waits', () => {
  const status = { by: 'testId', value: 'status' } as const

  /** A clock that starts at zero and moves only as far as each wait asks. */
  function fakeTime(): RunTime & { readonly slept: number[] } {
    let now = 0
    const slept: number[] = []
    return {
      slept,
      now: () => now,
      sleep: (ms) => {
        slept.push(ms)
        now += ms
        return Promise.resolve()
      },
    }
  }

  /** A page that answers each look with the next answer of the list, and the last one from then on. */
  function pageAnswering(answers: readonly CommandResult[]): { readonly looks: PageCommand[]; readonly look: (command: PageCommand) => Promise<CommandResult> } {
    const looks: PageCommand[] = []
    return {
      looks,
      look: (command) => {
        looks.push(command)
        const answer = answers[Math.min(looks.length - 1, answers.length - 1)]
        if (answer === undefined) throw new Error('The fake page has no answer')
        return Promise.resolve(answer)
      },
    }
  }

  function seen(observation: Observation, facts?: ObservedFacts): CommandResult {
    return { ok: true, kind: 'observe', observation: facts === undefined ? observation : { ...observation, facts } }
  }

  const none = observationOf([])
  const one = (text = 'Saved', visible = true): Observation => observationOf([{ text, visible }])
  const three = observationOf([
    { text: 'Milk', visible: true },
    { text: 'Bread', visible: true },
    { text: 'Eggs', visible: true },
  ])

  describe('which driver serves a read', () => {
    test('a driver that declares none of the read and wait capabilities has each read and wait refused with the one error', () => {
      const declaration = fakeCapabilities({})
      for (const capability of ['elementReads', 'loadStates', 'referer', 'focus'] as const) assert.equal(declaration.capabilities.has(capability), false, `${declaration.who} ${capability}`)
      const read = readRefusal({ kind: 'element', locator: status, read: { method: 'textContent' } }, declaration)
      assert.equal(read?.class, 'unsupported')
      assert.equal(
        read?.message,
        'Not supported: elementReads\nThe fake browser cannot read an element for the test: its text, value, attributes, box or state.\nCheck the element with expect().',
      )
      assert.deepEqual(read?.details, { capability: 'elementReads', driver: 'playwright', drives: 'chromium', inputSent: false })
      assert.match(readRefusal({ kind: 'waitForURL', url: '**/done', waitUntil: 'load' }, declaration)?.message ?? '', /cannot wait for the page's address with page\.waitForURL\(\)\./)
      assert.equal(readRefusal({ kind: 'waitForTimeout', ms: 10 }, declaration), undefined, 'a pause needs nothing of a driver')
    })

    test('the Playwright driver serves every read and wait, on every engine and in an Electron app', () => {
      for (const declaration of [playwrightCapabilities('chromium', 'linux'), playwrightCapabilities('firefox', 'linux'), playwrightCapabilities('webkit', 'darwin'), playwrightElectronCapabilities]) {
        for (const request of [{ kind: 'element', locator: status, read: { method: 'count' } }, { kind: 'waitForLoadState', state: 'load' }] as const satisfies readonly ReadRequest[]) {
          assert.equal(readRefusal(request, declaration), undefined, `${declaration.who} ${request.kind}`)
        }
      }
    })

    test('a read asks its look for the one fact it needs, and none for what every look reads', () => {
      assert.deepEqual(readFacts({ method: 'getAttribute', name: 'href' }), { attribute: 'href' })
      assert.deepEqual(readFacts({ method: 'allTextContents' }), { texts: true })
      assert.deepEqual(readFacts({ method: 'boundingBox' }), { box: true })
      for (const method of ['count', 'isVisible', 'isEnabled', 'isChecked'] as const) assert.equal(readFacts({ method }), undefined, method)
    })
  })

  describe('a read that waits for one element', () => {
    test('looks until exactly one matches, then answers from that look', async () => {
      const time = fakeTime()
      const page = pageAnswering([seen(none), seen(none), seen(one(), { textContent: 'Saved ' })])
      const answer = await runRead({ kind: 'element', locator: status, read: { method: 'textContent' } }, 1000, { look: page.look, time })
      assert.deepEqual(answer, { ok: true, value: 'Saved ' })
      assert.equal(page.looks.length, 3)
      assert.deepEqual(page.looks[0], { kind: 'observe', locator: status, facts: { textContent: true } })
    })

    test('fails at once on several matches, having read none of them', async () => {
      const page = pageAnswering([seen(three)])
      const answer = await runRead({ kind: 'element', locator: { by: 'role', role: 'listitem' }, read: { method: 'textContent' } }, 1000, { look: page.look, time: fakeTime() })
      assert.deepEqual(answer, {
        ok: false,
        failure: { class: 'ambiguous', message: "getByRole('listitem').textContent() needs exactly one element, and getByRole('listitem') matches 3. Retest read none of them.", details: { count: 3 } },
      })
      assert.equal(page.looks.length, 1)
    })

    test('fails as not found once its time is up, naming the step that kept nothing', async () => {
      const empty = { ...none, emptyStep: { step: 0, matched: 0 } }
      const page = pageAnswering([seen(empty)])
      const answer = await runRead({ kind: 'element', locator: { by: 'testId', value: 'list' }, read: { method: 'innerText' } }, 300, { look: page.look, time: fakeTime() })
      assert.equal(answer.ok, false)
      assert.ok(!answer.ok)
      assert.equal(answer.failure.class, 'not_found')
      assert.match(answer.failure.message, /^getByTestId\('list'\)\.innerText\(\) found no element within 300 ms\./)
      assert.deepEqual(answer.failure.details, { waitedMs: 300 })
    })

    test('a last look the time cut short keeps what the looks before it saw', async () => {
      const cut: CommandResult = { ok: false, failure: { class: 'timeout', message: "The page did not answer within 1 ms while Retest tried to read getByTestId('status').", details: { inputSent: false } } }
      const page = pageAnswering([seen(none), seen(none), seen(none), seen(none), cut])
      const answer = await runRead({ kind: 'element', locator: status, read: { method: 'textContent' } }, 300, { look: page.look, time: fakeTime() })
      assert.ok(!answer.ok)
      assert.equal(answer.failure.class, 'not_found')
      assert.equal(answer.failure.message, "getByTestId('status').textContent() found no element within 300 ms.")
      const waiting = pageAnswering([seen(one()), seen(one()), seen(one()), seen(one()), cut])
      const waited = await runRead({ kind: 'waitFor', locator: status, state: 'detached' }, 300, { look: waiting.look, time: fakeTime() })
      assert.ok(!waited.ok)
      assert.equal(waited.failure.message, "getByTestId('status').waitFor({ state: 'detached' }) ran out of its 300 ms: its element is still there.")
    })

    test('an element that cannot give the read fails as usage: no HTML element, no field, nothing to tick', async () => {
      const cases = [
        [{ method: 'innerText' }, { innerText: null }, /its element is not an HTML element, so it has no innerText\.$/],
        [{ method: 'inputValue' }, { inputValue: null }, /its element is not an <input>, a <textarea> or a <select>, nor the label of one\.$/],
        [{ method: 'isChecked' }, undefined, /its element is not a checkbox, a radio button or an element with a checkable role\.$/],
      ] as const
      for (const [read, facts, words] of cases) {
        const page = pageAnswering([seen(one(), facts)])
        const answer = await runRead({ kind: 'element', locator: status, read }, 500, { look: page.look, time: fakeTime() })
        assert.ok(!answer.ok, read.method)
        assert.equal(answer.failure.class, 'usage', read.method)
        assert.match(answer.failure.message, words, read.method)
      }
    })

    test('a box the page took away between the look and its measure is looked for again', async () => {
      const box = { x: 10, y: 20, width: 100, height: 50 }
      const page = pageAnswering([seen(one()), seen(one(), { box })])
      const answer = await runRead({ kind: 'element', locator: status, read: { method: 'boundingBox' } }, 1000, { look: page.look, time: fakeTime() })
      assert.deepEqual(answer, { ok: true, value: box })
      assert.equal(page.looks.length, 2)
    })

    test("enabled and checked come from every look's own facts", async () => {
      const off = pageAnswering([seen(observationOf([{ text: 'Off', visible: true }], null, { enabled: false, checked: true }))])
      assert.deepEqual(await runRead({ kind: 'element', locator: status, read: { method: 'isEnabled' } }, 500, { look: off.look, time: fakeTime() }), { ok: true, value: false })
      assert.deepEqual(await runRead({ kind: 'element', locator: status, read: { method: 'isChecked' } }, 500, { look: off.look, time: fakeTime() }), { ok: true, value: true })
    })
  })

  describe('a read of the page as it is now', () => {
    test('count, isVisible and allTextContents look once and do not wait', async () => {
      const page = pageAnswering([seen(none)])
      const context = { look: page.look, time: fakeTime() }
      assert.deepEqual(await runRead({ kind: 'element', locator: status, read: { method: 'count' } }, 500, context), { ok: true, value: 0 })
      assert.deepEqual(await runRead({ kind: 'element', locator: status, read: { method: 'isVisible' } }, 500, context), { ok: true, value: false })
      assert.equal(page.looks.length, 2)
      const listed = pageAnswering([seen(three, { texts: ['Milk', 'Bread', 'Eggs'] })])
      assert.deepEqual(await runRead({ kind: 'element', locator: status, read: { method: 'allTextContents' } }, 500, { look: listed.look, time: fakeTime() }), { ok: true, value: ['Milk', 'Bread', 'Eggs'] })
      assert.deepEqual(listed.looks, [{ kind: 'observe', locator: status, facts: { texts: true } }])
    })

    test('isVisible on several matches fails, as Playwright strict reads do', async () => {
      const page = pageAnswering([seen(three)])
      const answer = await runRead({ kind: 'element', locator: status, read: { method: 'isVisible' } }, 500, { look: page.look, time: fakeTime() })
      assert.equal(answer.ok ? undefined : answer.failure.class, 'ambiguous')
    })
  })

  describe('the waits', () => {
    test('locator.waitFor() reads each state as Playwright names it', () => {
      const table = [
        ['attached', none, false],
        ['attached', one('x', false), true],
        ['detached', none, true],
        ['detached', one(), false],
        ['visible', one('x', false), false],
        ['visible', one(), true],
        ['hidden', none, true],
        ['hidden', one('x', false), true],
        ['hidden', one(), false],
      ] as const
      for (const [state, observation, expected] of table) assert.equal(inState(state, observation), expected, `${state} on ${observation.count}`)
    })

    test('locator.waitFor() looks until the state holds, and fails as a timeout saying how the element stood', async () => {
      const appears = pageAnswering([seen(none), seen(one('x', false)), seen(one())])
      assert.deepEqual(await runRead({ kind: 'waitFor', locator: status, state: 'visible' }, 1000, { look: appears.look, time: fakeTime() }), { ok: true, value: null })
      assert.equal(appears.looks.length, 3)
      const stays = pageAnswering([seen(one())])
      const answer = await runRead({ kind: 'waitFor', locator: status, state: 'hidden' }, 300, { look: stays.look, time: fakeTime() })
      assert.deepEqual(answer, {
        ok: false,
        failure: { class: 'timeout', message: "getByTestId('status').waitFor({ state: 'hidden' }) ran out of its 300 ms: its element is still visible.", details: { state: 'hidden', waitedMs: 300 } },
      })
    })

    test('page.waitForURL() matches the address as the test may see it, by Playwright rules, then waits for the load state', async () => {
      const at = (url: string): CommandResult => ({ ok: true, kind: 'observePage', observation: { url, title: 'Page' }, baseUrl: 'http://127.0.0.1:4173/' })
      const looks: PageCommand[] = []
      const answers = [at('http://127.0.0.1:4173/edit'), at('http://127.0.0.1:4173/reset?token={{token}}'), { ok: true, kind: 'observeLoadState' } as const]
      const look = (command: PageCommand): Promise<CommandResult> => {
        looks.push(command)
        return Promise.resolve(answers[looks.length - 1] ?? at('http://127.0.0.1:4173/edit'))
      }
      const answer = await runRead({ kind: 'waitForURL', url: '/reset?token=*', waitUntil: 'networkidle' }, 1000, { look, time: fakeTime() })
      assert.deepEqual(answer, { ok: true, value: null })
      assert.deepEqual(looks.map((command) => command.kind), ['observePage', 'observePage', 'observeLoadState'])
      assert.deepEqual(looks[2], { kind: 'observeLoadState', state: 'networkidle' })
    })

    test('page.waitForURL() that never matches fails as a timeout naming where the page is', async () => {
      const page = pageAnswering([{ ok: true, kind: 'observePage', observation: { url: 'http://127.0.0.1:4173/edit', title: 'Edit' } }])
      const answer = await runRead({ kind: 'waitForURL', url: { pattern: 'done$', flags: '' }, waitUntil: 'load' }, 200, { look: page.look, time: fakeTime() })
      assert.ok(!answer.ok)
      assert.equal(answer.failure.class, 'timeout')
      assert.equal(answer.failure.message, 'page.waitForURL(/done$/) ran out of its 200 ms: the page is at "http://127.0.0.1:4173/edit".')
    })

    test('page.waitForLoadState() is one wait the driver keeps, and page.waitForTimeout() a pause the runner keeps', async () => {
      const page = pageAnswering([{ ok: true, kind: 'observeLoadState' }])
      const time = fakeTime()
      assert.deepEqual(await runRead({ kind: 'waitForLoadState', state: 'domcontentloaded' }, 500, { look: page.look, time }), { ok: true, value: null })
      assert.deepEqual(page.looks, [{ kind: 'observeLoadState', state: 'domcontentloaded' }])
      assert.deepEqual(await runRead({ kind: 'waitForTimeout', ms: 250 }, 250, { look: page.look, time }), { ok: true, value: null })
      assert.deepEqual(time.slept, [250])
    })
  })
})

// A stop that lands while a check is looking at the page: the user's interrupt, or the test running out of its time,
// which revoke the test the same way. The stop answers the look in flight, or refuses the next, and the check then ends
// with it. The test fails with the stop, never with the failed check the look before it would make, since the check was
// still looking.
describe('stopped checks', () => {
  const at: SourceLocation = { file: 'tests/a.retest.ts', line: 7, column: 9 }
  const check = { matcher: 'toHaveText', text: 'Never' } as const
  const interrupted: Failure = failure('interrupted', 'The run was interrupted.')

  /** A fake page that holds the answer of its look number `held`, counted from 1, until `release` is called. */
  function heldLook(held: number): { holdAnswer: (command: BrowserCommand) => Promise<void>; release: () => void } {
    const gate = Promise.withResolvers<void>()
    let looks = 0
    return {
      holdAnswer: (command) => (command.kind === 'observe' && ++looks === held ? gate.promise : Promise.resolve()),
      release: () => gate.resolve(),
    }
  }

  // One look of the check at `at`, sent as the test file's process sends it, marked as a check's look.
  function look(run: ScriptedTest, id: number, after?: ObserveAfter): Promise<CommandResult> {
    run.process.deliver({ type: 'command', ...run.process.scope, id, app: scriptedApp, command: { kind: 'observe', locator: title, ...(after === undefined ? {} : { after }), check: true }, timeoutMs: 5000, location: at })
    return run.process.answer(id)
  }

  // What happens next on the parent's side once a message has arrived: its answers, its records and its stop.
  function settled(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve))
  }

  function served(result: CommandResult): { observationId: string; sessionId: string; changes: number } {
    assert.ok(result.ok && result.kind === 'observe' && result.observationId !== undefined && result.sessionId !== undefined, 'the parent served the look')
    return { observationId: result.observationId, sessionId: result.sessionId, changes: result.changes ?? 0 }
  }

  // The check's assertion, as `pollLocator` reports it: failed with `failure`, naming the last look the parent served.
  function reported(run: ScriptedTest, failed: Failure, last: { observationId: string; sessionId: string } | undefined, attempts: number): void {
    const named = last === undefined ? {} : { observationId: last.observationId, sessionId: last.sessionId }
    run.event({ type: 'assertion.failed', testId: run.testId, attemptId: run.attemptId, session: scriptedApp, matcher: check.matcher, locator: title, expected: truncateText(check.text), actual: null, attempts, timeoutMs: 5000, durationMs: 60, location: at, ...named, check, failure: failed })
  }

  function finished(run: ScriptedTest, failed: Failure | undefined): void {
    run.process.deliver({ type: 'test-finished', ...run.process.scope, status: 'failed', ...(failed === undefined ? {} : { failure: failed }), assertionCount: 1, durationMs: 70 })
  }

  type Ended = { verdict: Failure | undefined; records: { failure: Failure; origin: string }[]; observed: readonly Failure[] }

  async function ended(run: ScriptedTest, release: () => void): Promise<Ended> {
    const report = await run.report
    await run.running.settle(0)
    run.running.close()
    release()
    const records = run.events.flatMap(({ body, origin }) => (body.type === 'assertion.failed' ? [{ failure: body.failure, origin }] : []))
    const observed = report.observed ?? []
    return { verdict: withEvaluationFailures({ reported: report.failure, recorded: [], observed }), records, observed }
  }

  // What a check's failed look before the stop would have made it: the parent's own judgement, which must not lead.
  function judgedByLook(each: Failure): boolean {
    return each.class === 'check_failed'
  }

  describe('a check the stop cut short, as the parent records it', () => {
    for (const { name, held } of [{ name: 'first', held: 1 }, { name: 'second', held: 2 }, { name: 'third', held: 3 }]) {
      test(`the stop answers the check's ${name} look while the page holds it: the check and the test fail with the stop`, async () => {
        const page = heldLook(held)
        const run = await scriptedTest({ fake: { holdAnswer: page.holdAnswer }, timeouts: { test: 10_000 } })
        let last: ReturnType<typeof served> | undefined
        for (let id = 1; id < held; id += 1) last = served(await look(run, id, last === undefined ? undefined : { changes: last.changes, waitMs: 0 }))
        const answer = look(run, held, last === undefined ? undefined : { changes: last.changes, waitMs: 5000 })
        await settled()
        run.running.revoke(interrupted, abortGraceMs)
        const stopped = await answer
        assert.deepEqual(stopped, { ok: false, failure: { ...interrupted, location: at } }, "the look in flight is answered with the stop at the check's place")
        reported(run, stopped.ok ? interrupted : stopped.failure, last, held)
        finished(run, stopped.ok ? undefined : stopped.failure)
        const { verdict, records, observed } = await ended(run, page.release)
        assert.deepEqual(records, [{ failure: { ...interrupted, location: at }, origin: 'parent' }], "the check is recorded as failed with the stop, as the parent's own record")
        assert.deepEqual(observed.filter(judgedByLook), [], 'the look before the stop is not a failure the parent saw')
        assert.deepEqual(verdict, interrupted)
      })
    }

    test("the stop refuses the check's next look: the check and the test fail with the stop", async () => {
      const run = await scriptedTest({ timeouts: { test: 10_000 } })
      const first = served(await look(run, 1))
      run.running.revoke(interrupted, abortGraceMs)
      const refused = await look(run, 2, { changes: first.changes, waitMs: 50 })
      assert.deepEqual(refused, { ok: false, failure: { ...interrupted, location: at } })
      reported(run, { ...interrupted, location: at }, first, 2)
      finished(run, { ...interrupted, location: at })
      const { verdict, records, observed } = await ended(run, () => undefined)
      assert.deepEqual(records, [{ failure: { ...interrupted, location: at }, origin: 'parent' }])
      assert.deepEqual(observed.filter(judgedByLook), [])
      assert.deepEqual(verdict, interrupted)
    })

    test("the process refuses the check's next look itself once told to stop: the check and the test fail with the stop", async () => {
      const run = await scriptedTest({ timeouts: { test: 10_000 } })
      const first = served(await look(run, 1))
      run.running.revoke(interrupted, abortGraceMs)
      await settled()
      // A process asked to abort refuses every later command itself and records nothing more against its test.
      const refusedHere: Failure = { ...failure('interrupted', 'This test has already ended, so Retest sent nothing to the page.'), location: at }
      reported(run, refusedHere, first, 2)
      finished(run, undefined)
      const { verdict, records, observed } = await ended(run, () => undefined)
      assert.deepEqual(records.map((record) => [record.origin, record.failure.class, record.failure.message, record.failure.location]), [['parent', 'interrupted', interrupted.message, at]])
      assert.deepEqual(observed.filter(judgedByLook), [])
      assert.deepEqual(verdict, interrupted)
    })

    test("the test runs out of time while the page holds a look, and the check sees its own time run out with the test's: both fail with the timeout", async () => {
      const page = heldLook(2)
      const run = await scriptedTest({ fake: { holdAnswer: page.holdAnswer }, timeouts: { test: 300 } })
      const first = served(await look(run, 1))
      const stopped = await look(run, 2, { changes: first.changes, waitMs: 5000 })
      assert.ok(!stopped.ok && stopped.failure.class === 'timeout', "the test's own time answers the look")
      assert.match(stopped.failure.message, /^The test ran longer than its 300 ms budget\. It was waiting for /)
      // The check's time was the test's, so its last look came back as its deadline passed, and it judged the look before.
      const ownWords: Failure = { ...failure('check_failed', "Expected getByTestId('task-title') to have text 'Never', and it had ''. Looked 2 times in 300 ms."), location: at }
      reported(run, ownWords, first, 2)
      finished(run, ownWords)
      const report = await run.report
      const { verdict, records, observed } = await ended(run, page.release)
      assert.equal(report.timedOut, true)
      assert.equal(records.length, 1)
      assert.deepEqual([records[0]?.origin, records[0]?.failure.class, records[0]?.failure.message], ['parent', 'timeout', stopped.failure.message], 'the check is recorded as failed with the timeout')
      assert.equal(records[0]?.failure.details?.['also'], `check_failed: ${ownWords.message}`, 'and what the process said of it follows')
      assert.deepEqual(observed.filter(judgedByLook), [])
      assert.deepEqual(verdict, stopped.failure, 'the test fails with the timeout as the parent gave it')
    })
  })

  describe('a check that ended on its own, around a stop', () => {
    const ownWords: Failure = { ...failure('check_failed', "Expected getByTestId('task-title') to have text 'Never', and it had ''. Looked 9 times in 300 ms."), location: at }

    test('before the stop: it keeps its failure, and the stop follows', async () => {
      const run = await scriptedTest({ timeouts: { test: 10_000 } })
      const first = served(await look(run, 1))
      reported(run, ownWords, first, 9)
      await settled()
      run.running.revoke(interrupted, abortGraceMs)
      finished(run, ownWords)
      const { verdict, records } = await ended(run, () => undefined)
      assert.deepEqual(records, [{ failure: ownWords, origin: 'child' }])
      assert.deepEqual([verdict?.class, verdict?.message, verdict?.details?.['also']], ['check_failed', ownWords.message, `interrupted: ${interrupted.message}`])
    })

    test('reported just after the stop, with no look of it stopped: it keeps its failure, and the stop follows', async () => {
      const run = await scriptedTest({ timeouts: { test: 10_000 } })
      const first = served(await look(run, 1))
      run.running.revoke(interrupted, abortGraceMs)
      reported(run, ownWords, first, 9)
      finished(run, ownWords)
      const { verdict, records } = await ended(run, () => undefined)
      assert.deepEqual(records, [{ failure: ownWords, origin: 'child' }])
      assert.deepEqual([verdict?.class, verdict?.message, verdict?.details?.['also']], ['check_failed', ownWords.message, `interrupted: ${interrupted.message}`])
    })
  })

  // The same through a run: a real test file's process, whose check looks on the fake page until one of its looks is held,
  // and the run is stopped while the page holds it. A stopped process is asked to abort and killed at once, so it rarely
  // answers; here the abort and the kill wait until it has answered, at most 5 s, so that its check always reports what
  // the stop did to it first, as it does when the answer to its look reaches it before the abort.
  describe('a run stopped while a check looks', () => {
    const file = 'tests/stopped.retest.ts'
    const source = (options: string) => `import { expect, test } from 'retest'

test('waits for text that never comes', ${options}async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('task-title')).toHaveText('Never')
})
`

    type Stop = { held: number; timeoutMs?: number }

    async function stoppedRun(t: TestContext, { held, timeoutMs }: Stop) {
      const answered = Promise.withResolvers<void>()
      const hold = (): Promise<unknown> => Promise.race([answered.promise, delay(5000, undefined, { ref: false })])
      const aborted = new WeakSet<TestFileProcess>()
      const kill = TestFileProcess.prototype.kill
      t.mock.method(TestFileProcess.prototype, 'kill', function (this: TestFileProcess) {
        return aborted.has(this) ? hold().then(() => kill.call(this)) : kill.call(this)
      })
      const send = TestFileProcess.prototype.send
      t.mock.method(TestFileProcess.prototype, 'send', function (this: TestFileProcess, message: ParentMessage) {
        if (message.type !== 'abort') return send.call(this, message)
        aborted.add(this)
        void hold().then(() => send.call(this, message))
      })
      const verdicts: (Failure | undefined)[] = []
      const listen = TestFileProcess.prototype.listen
      t.mock.method(TestFileProcess.prototype, 'listen', function (this: TestFileProcess, listener: ((event: ProcessEvent) => void) | undefined) {
        if (listener === undefined) return listen.call(this, undefined)
        listen.call(this, (event) => {
          if (event.kind === 'message' && event.message.type === 'test-finished') {
            verdicts.push(event.message.failure)
            answered.resolve()
          }
          listener(event)
        })
      })
      const controller = new AbortController()
      let looks = 0
      let heldCommand: BrowserCommand | undefined
      const { launch, browsers } = fakeLauncher({
        onCommand: (command) => {
          if (command.kind !== 'observe' || ++looks !== held) return
          heldCommand = command
          // The look reaches the page before the stop does; a stop by the test's own time comes on its own.
          if (timeoutMs === undefined) setImmediate(() => controller.abort())
        },
        holdAnswer: (command) => (command === heldCommand ? answered.promise : Promise.resolve()),
      })
      const folder = newRunFolder()
      const result = await runFilesWith(
        {
          files: [file],
          rootDir: tempProject({ [file]: source(timeoutMs === undefined ? '' : `{ timeout: ${timeoutMs} }, `) }),
          apps: { kind: 'browser', browserPath: '/fake/chromium', baseUrl: 'http://127.0.0.1:4173' },
          timeouts: { ...quickTimeouts, assertion: 10_000, test: 20_000 },
          outputDir: folder,
          headless: true,
          workers: 1,
          signal: controller.signal,
        },
        [],
        launch,
      )
      const { events } = readEvents(folder)
      const [stopped] = result.files.flatMap((each) => each.tests)
      const checks = eventsOfType(events, 'assertion.failed')
      const sentLooks = browsers[0]?.commands.filter((command) => command.kind === 'observe').length
      return { result, stopped, checks, verdicts, sentLooks }
    }

    for (const { name, held } of [{ name: 'first', held: 1 }, { name: 'second', held: 2 }, { name: 'fourth', held: 4 }]) {
      test(`interrupted while the page holds the check's ${name} look: the test is interrupted, and its check says so`, async (t) => {
        const { result, stopped, checks, verdicts, sentLooks } = await stoppedRun(t, { held })
        assert.equal(sentLooks, held, 'the stop landed on the look the page held')
        assert.equal(verdicts.length, 1, 'the process answered the stop before it was killed')
        assert.deepEqual([result.exitCode, stopped?.status, stopped?.failure], [130, 'error', interrupted])
        assert.deepEqual(checks.map((each) => [each.origin, each.failure.class, each.failure.message]), [['parent', 'interrupted', interrupted.message]])
      })
    }

    test("out of time while the page holds the check's second look: the test fails with its timeout, and its check says so", async (t) => {
      const { result, stopped, checks, verdicts, sentLooks } = await stoppedRun(t, { held: 2, timeoutMs: 1500 })
      assert.equal(sentLooks, 2)
      assert.equal(verdicts.length, 1)
      assert.equal(result.exitCode, 1)
      assert.deepEqual([stopped?.status, stopped?.failure?.class], ['failed', 'timeout'])
      assert.match(stopped?.failure?.message ?? '', /^The test ran longer than its 1500 ms budget\. It was waiting for /)
      assert.deepEqual(checks.map((each) => [each.origin, each.failure.class, each.failure.message]), [['parent', 'timeout', stopped?.failure?.message]])
    })
  })
})

// R7: a driver that set a fill's value by script, R7's named exception for a date, time, month, week, range or
// colour field, says so in its answer with the field's type, and the step's record carries it in `input: 'script'`. A
// fill of any other field, a fill that names no field, and any other action a driver says it did by script are no real
// input, and the runner fails each naming the rule.
describe('an action set by script', () => {
  type ActionEvent = Extract<EventBody, { type: 'action.completed' | 'action.failed' }>

  // The fake page, answering every fill and click it does as done by script, a fill naming `field` as the field's type.
  const byScript = (field: string | undefined) => (page: FakePage): OwnedPage => {
    return {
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
        const result = await page.execute(command, timeoutMs, signal, token)
        if (!result.ok || (result.kind !== 'fill' && result.kind !== 'click')) return result
        return { ...result, input: 'script', ...(result.kind === 'fill' && field !== undefined ? { field } : {}) }
      },
    }
  }

  function actionsOf(events: readonly { body: EventBody }[]): ActionEvent[] {
    return events.map(({ body }) => body).filter((body): body is ActionEvent => body.type === 'action.completed' || body.type === 'action.failed')
  }

  test("a fill of a date field set by script is done, and its step says so in input: 'script'", async () => {
    const scripted = await scriptedTest({ wrap: byScript('date') })
    scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: { kind: 'fill', locator: { by: 'testId', value: 'task-title' }, value: '2026-11-30' }, timeoutMs: 1000 })
    const answer = await scripted.process.answer(1)
    assert.equal(answer.ok, true)
    const [fill] = actionsOf(scripted.events)
    assert.deepEqual([fill?.type, fill?.command, fill?.input, fill?.valueLength], ['action.completed', 'fill', 'script', 10])
    await scripted.finish()
  })

  for (const [field, words] of [
    ['text', 'into a field of type "text"'],
    [undefined, 'without saying what kind of field it set'],
  ] as const) {
    test(`R7: a fill a driver set by script ${words} fails as an unknown outcome naming the rule`, async () => {
      const scripted = await scriptedTest({ wrap: byScript(field) })
      scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: { kind: 'fill', locator: { by: 'testId', value: 'task-title' }, value: 'Release' }, timeoutMs: 1000 })
      const answer = await scripted.process.answer(1)
      assert.equal(answer.ok ? undefined : answer.failure.class, 'outcome_unknown')
      assert.deepEqual(answer.ok ? undefined : answer.failure.details, { rule: 'R7', input: 'script', ...(field === undefined ? {} : { field }) })
      const message = answer.ok ? '' : answer.failure.message
      assert.ok(message.startsWith("Refused: R7 real-input\nRetest's driver answered that it did getByTestId('task-title').fill("), message)
      assert.ok(message.includes(`) by script ${words}, and a script may set only a date, time, month, week, range or colour field.`), message)
      const [fill] = actionsOf(scripted.events)
      assert.deepEqual([fill?.type, fill?.input], ['action.failed', undefined], 'the record says nothing was set by script')
      await scripted.finish()
    })
  }

  test('R7: a click a driver says it did by script fails as an unknown outcome naming the rule', async () => {
    const scripted = await scriptedTest({ wrap: byScript(undefined) })
    scripted.process.deliver({ type: 'command', ...scripted.process.scope, id: 1, app: scriptedApp, command: { kind: 'click', locator: { by: 'testId', value: 'save-task' } }, timeoutMs: 1000 })
    const answer = await scripted.process.answer(1)
    assert.equal(answer.ok ? undefined : answer.failure.class, 'outcome_unknown')
    assert.deepEqual(answer.ok ? undefined : answer.failure.details, { rule: 'R7', input: 'script' })
    const [click] = actionsOf(scripted.events)
    assert.equal(click?.type, 'action.failed')
    assert.equal(click?.input, undefined, 'the record says nothing was set by script')
    await scripted.finish()
  })
})

// R8 at the end of a test's body: the runner asks each page once what it opened that
// nobody waited for since the last action, and a file picker fails the test in the runner's words.
describe('what a page opened after the last action', () => {
  const at = { file: 'tests/a.retest.ts', line: 7, column: 3 }

  // A page whose files say how many pickers it opened unasked, or that cannot say, or that never answers.
  function pageWith(unasked: number | 'none' | 'silent'): Pick<OwnedPage, 'files'> {
    const files = unasked === 'none' ? { armFileChooser: () => ({ opened: new Promise<never>(() => {}), release: () => undefined }) } : {
      armFileChooser: () => ({ opened: new Promise<never>(() => {}), release: () => undefined }),
      unasked: () => (unasked === 'silent' ? new Promise<number>(() => {}) : Promise.resolve(unasked)),
    }
    return { files }
  }

  test('a file picker fails the test, placed at the last action, with the rule in its details', async () => {
    const found = await askUnasked([['web', pageWith(1)]], { several: false, location: at, timeoutMs: 200 })
    assert.deepEqual(found, [
      {
        class: 'not_actionable',
        message: "The page opened a file picker after the test's last action, and nothing was waiting for one. Retest closed the picker.",
        location: at,
        details: { picker: 'file', pickers: 1, rule: 'R8' },
      },
    ])
  })

  test('a test with several apps names the app, and counts the pickers', () => {
    assert.equal(pickersAfterBody({ app: 'admin', count: 2, location: undefined }).message, "The page of admin opened 2 file pickers after the test's last action, and nothing was waiting for one. Retest closed them.")
  })

  test('nothing opened, and a page whose driver cannot say, give no failure', async () => {
    const found = await askUnasked(
      [
        ['web', pageWith(0)],
        ['admin', pageWith('none')],
      ],
      { several: true, location: at, timeoutMs: 100 },
    )
    assert.deepEqual(found, [])
  })

  // A page that can say and gave no answer leaves a picker's fate unknown, which is never a pass.
  test('a page that can say and does not answer is given up on soon after the time, and the test cannot pass on it', async () => {
    const startedAt = performance.now()
    const found = await askUnasked([['shop', pageWith('silent')]], { several: true, location: at, timeoutMs: 100 })
    assert.ok(performance.now() - startedAt < 1000, 'a silent page is given up on soon after the time')
    assert.deepEqual(found, [
      {
        class: 'outcome_unknown',
        message: "Retest asked the page of shop what it opened after the test's last action and got no answer, so whether a file picker went unseen is unknown.",
        location: at,
      },
    ])
  })

  test("a page that answers after the ask's own time, within its grace, still has its count read", async () => {
    const slow: Pick<OwnedPage, 'files'> = { files: { armFileChooser: () => ({ opened: new Promise<never>(() => {}), release: () => undefined }), unasked: () => new Promise<number>((resolve) => setTimeout(() => resolve(1), 150)) } }
    const found = await askUnasked([['web', slow]], { several: false, location: at, timeoutMs: 100 })
    assert.deepEqual(found.map((failure) => failure.details?.['pickers']), [1])
  })
})

// A step whose input no guard on input judged is counted on its test's result and its test.finished, so a program that
// reads result.json sees it, and a result rebuilt from the events says the same. A step the guard judged after the page
// had erased it is not counted: the guard listened again and judged it.
describe('steps that went with no guard on input', () => {
  test('are counted on the result and on test.finished, and the rebuilt result says the same', async () => {
    const record = await runSupportFiles(['passing.retest.ts'], { fake: { guard: { stoppedEvents: 0, inPlace: false } } })
    const saved = testNamed(record.result, 'saves a task')
    assert.equal(saved.status, 'passed', JSON.stringify(saved.failure))
    assert.equal(saved.unguardedSteps, 2, 'the fill and the click went unguarded; the navigation sends no input')
    const finished = eventsOfType(record.events, 'test.finished').find((event) => event.testId === saved.testId)
    assert.equal(finished?.unguardedSteps, 2)
    assert.equal(testNamed(record.result, 'returns values from nested steps').unguardedSteps, undefined, 'a test that sent no input has none')
    assert.deepEqual(rebuildRecordedResult(record.events), record.written)
  })

  test('leave out a step the guard judged after the page erased it, which the step says apart', async () => {
    const record = await runSupportFiles(['passing.retest.ts'], { fake: { guard: { stoppedEvents: 0, inPlace: true, erased: true } } })
    const saved = testNamed(record.result, 'saves a task')
    assert.equal(saved.unguardedSteps, undefined)
    const steps = eventsOfType(record.events, 'action.completed').filter((event) => event.testId === saved.testId && (event.command === 'fill' || event.command === 'click'))
    assert.deepEqual(steps.map((event) => [event.command, event.guardErased, event.unguarded]), [['fill', true, undefined], ['click', true, undefined]])
  })
})

describe('a check that passed before the app answered (R2)', () => {
  const count: LocatorRecipe = { by: 'testId', value: 'count' }
  const at: SourceLocation = { file: 'tests/cart.retest.ts', line: 8, column: 3 }
  const passed = (fields: Partial<PassedElementCheck> = {}): PassedElementCheck => ({ app: 'web', check: { matcher: 'toHaveText', text: '0' }, locator: count, location: at, inputs: 1, ...fields })
  type Answer = { readonly method: string; readonly path: string } | undefined
  const open = (fields: { inputs?: number; answered?: Promise<Answer>; path?: string } = {}): OwnedPage['inputRequests'] => ({
    inputs: fields.inputs ?? 1,
    open: new Map([[{}, {}]]),
    unanswered: true,
    answered: () => fields.answered ?? Promise.resolve({ method: 'POST', path: fields.path ?? '/api/cart' }),
  })
  const none: OwnedPage['inputRequests'] = { inputs: 1, open: new Map(), unanswered: false, answered: () => assert.fail('nothing open is waited for') }
  const never = new Promise<never>(() => {})
  const base = { timeoutMs: 1000, stop: never, redact: (text: string) => text }
  // Looks that show each text in turn, the last one from then on, on a clock that moves 60 ms a look.
  const looks = (texts: readonly string[], served = new ServedObservations(), redactor?: Redactor) => {
    let now = 0
    const seen: (ObserveAfter | undefined)[] = []
    const look = async ({ check, locator }: PassedElementCheck, after: ObserveAfter | undefined): Promise<{ failure: Failure | undefined; changes: number }> => {
      seen.push(after)
      now += 60
      const observation = observationOf([{ text: texts[Math.min(seen.length, texts.length) - 1] ?? '', visible: true }])
      return { failure: served.elementFailure(check, { locator, observation: redactor?.redactObservation(observation) ?? observation }), changes: seen.length }
    }
    return { seen, look, clock: () => now }
  }

  test('nothing is waited for or looked at with no request open, no tracker, or no check after the last input', async () => {
    const shown = looks(['1'])
    const started = performance.now()
    assert.equal(await staleCheck({ ...base, pages: [['web', none]], passed: [passed()], ...shown }), undefined)
    assert.equal(await staleCheck({ ...base, pages: [['web', undefined]], passed: [passed()], ...shown }), undefined)
    assert.equal(await staleCheck({ ...base, pages: [['web', open({ inputs: 2, answered: never })]], passed: [passed()], ...shown }), undefined, 'the check came before the last input')
    assert.deepEqual(shown.seen, [])
    assert.ok(performance.now() - started < 50)
  })

  test('a check that fails after the answer warns in the words of a failed check; one that holds, or redraws for a frame, does not', async () => {
    const stale = looks(['1'])
    const warning = await staleCheck({ ...base, pages: [['web', open()]], passed: [passed()], ...stale })
    assert.deepEqual([warning?.rule, warning?.reason, warning?.location, warning?.details], ['R2', 'stale_check', at, { request: 'POST /api/cart' }])
    assert.equal(warning?.message, "Warning: R2 must-check\nThe check toHaveText (tests/cart.retest.ts:8) passed before the app answered POST /api/cart. After the answer: getByTestId('count') has text \"1\", expected \"0\". Compared whole text, zero-width spaces and soft hyphens dropped, ends trimmed, each run of spaces or line breaks read as one space.\nCheck for what the answer changes.")
    assert.deepEqual(stale.seen, [undefined, { changes: 1, waitMs: 100 }, { changes: 2, waitMs: 100 }, { changes: 3, waitMs: 100 }], 'it kept looking for 150 ms, each look waiting for the page to change')
    const holds = looks(['0'])
    assert.equal(await staleCheck({ ...base, pages: [['web', open()]], passed: [passed()], ...holds }), undefined)
    assert.deepEqual(holds.seen, [undefined, { changes: 1, waitMs: 100 }], 'a check that holds is looked at once more, after a change')
    for (const texts of [['', '0'], ['0', '', '0']]) assert.equal(await staleCheck({ ...base, pages: [['web', open()]], passed: [passed()], ...looks(texts) }), undefined, `a redraw: ${texts.join(', ')}`)
    assert.equal((await staleCheck({ ...base, pages: [['web', open()]], passed: [passed()], ...looks(['0', '1']) }))?.reason, 'stale_check', 'a page that changes a moment after the answer')
  })

  test("an answer that does not come within the check's time, or one second, a failed request, or a stop, leave the test as it was", async () => {
    const shown = looks(['1'])
    const started = performance.now()
    assert.equal(await staleCheck({ ...base, timeoutMs: 30, pages: [['web', open({ answered: never })]], passed: [passed()], ...shown }), undefined)
    assert.equal(await staleCheck({ ...base, pages: [['web', open({ answered: Promise.resolve(undefined) })]], passed: [passed()], ...shown }), undefined, 'every request failed, or the page closed')
    let reads = 0
    // The clock reads 990 ms past the deadline's start, so only a wait cut to one second ends at once.
    const late = (): number => (reads++ === 0 ? 0 : 990)
    assert.equal(await staleCheck({ ...base, timeoutMs: 60_000, pages: [['web', open({ answered: never })]], passed: [passed()], look: shown.look, clock: late }), undefined)
    assert.equal(await staleCheck({ ...base, timeoutMs: 60_000, stop: Promise.resolve(), pages: [['web', open({ answered: never })]], passed: [passed()], ...shown }), undefined)
    assert.deepEqual(shown.seen, [])
    assert.ok(performance.now() - started < 300)
  })

  test('a look again is judged and worded as the test process receives a look, so no secret reaches the warning', async () => {
    const redactor = new Redactor()
    redactor.learn('password', 'lamp"light-42')
    redactor.learn('code', "lamp'dark-42")
    const served = new ServedObservations(redactor)
    const greeting = passed({ check: { matcher: 'toHaveText', text: 'Hi {{password}}' }, locator: { by: 'testId', value: 'greeting' } })
    assert.equal(await staleCheck({ ...base, pages: [['web', open()]], passed: [greeting], ...looks(['Hi lamp"light-42'], served, redactor) }), undefined, 'the placeholder holds on the page that shows the value')
    const listed = passed({ check: { matcher: 'toHaveText', texts: ['lamp"light-42 sold out'] } })
    const named = passed({ check: { matcher: 'toHaveText', text: 'Hi' }, locator: { by: 'text', text: "Hi lamp'dark-42" } })
    for (const check of [listed, named]) {
      const warning = await staleCheck({ ...base, pages: [['web', open({ path: "/api/lamp'dark-42" })]], passed: [check], redact: (text) => redactor.redact(text), ...looks(['Lamp is back'], served, redactor) })
      assert.equal(warning?.reason, 'stale_check')
      assert.doesNotMatch(JSON.stringify(warning), /light-42|dark-42/)
    }
  })

  test("an app's checks are looked at again only for that app's own requests", async () => {
    const shown = looks(['1'])
    const admin = passed({ app: 'admin' })
    assert.equal(await staleCheck({ ...base, pages: [['web', open({ inputs: 2 })], ['admin', none]], passed: [passed(), admin], ...shown }), undefined)
    assert.deepEqual(shown.seen, [], "a POST of web's says nothing of admin's check, nor of a check web made before its last input")
    const warning = await staleCheck({ ...base, pages: [['admin', none], ['web', open({ inputs: 2, path: '/api/orders' })]], passed: [admin, passed({ inputs: 2, location: { ...at, line: 12 } })], ...looks(['1']) })
    assert.match(warning?.message ?? '', /The check toHaveText \(tests\/cart\.retest\.ts:12\) passed before the app answered POST \/api\/orders\. After/)
  })
})

describe('unsettled ARIA baseline update and zero-match toHaveSent checks', () => {
  test('an ARIA baseline update that never holds steady for baselineHoldMs fails without passing, and one that settles passes', async () => {
    const locator: LocatorRecipe = { by: 'testId', value: 'card' }
    const request = { testId: 't1', attemptId: 'a1', app: 'web', check: { matcher: 'toMatchAriaSnapshot' as const, name: 'card' }, locator, timeoutMs: 2500, soft: false }

    let changingLook = 0
    const changingTime = manualTime()
    const changing = await changingTime.runUntil(runCheck(request, {
      time: changingTime,
      look: async () => ({
        ok: true,
        kind: 'observe',
        observationId: `o${++changingLook}`,
        sessionId: 'a1:web',
        observation: { ...observationOf([{ text: 'x', visible: true }]), facts: { aria: `- text: tick ${changingLook}` } },
      }),
    }))
    assert.equal(changing.assertion.type, 'assertion.failed')
    assert.equal(changing.failure?.class, 'check_failed')
    assert.match(changing.failure?.message ?? '', new RegExp(`^The ARIA tree of getByTestId\\('card'\\) kept changing and never settled for ${baselineHoldMs} ms, so no baseline was written\\. Looked \\d+ times in 2500 ms\\.$`))

    // Shorter timeout than baselineHoldMs also fails rather than writing an unverified baseline.
    const shortTime = manualTime()
    const tooShort = await shortTime.runUntil(runCheck({ ...request, timeoutMs: baselineHoldMs - 200 }, {
      time: shortTime,
      look: async () => ({
        ok: true,
        kind: 'observe',
        observationId: 'o1',
        sessionId: 'a1:web',
        observation: { ...observationOf([{ text: 'x', visible: true }]), facts: { aria: '- text: static' } },
      }),
    }))
    assert.equal(tooShort.assertion.type, 'assertion.failed')
    assert.equal(tooShort.failure?.class, 'check_failed')

    // A tree that changes once then holds still for baselineHoldMs passes.
    let steadyLook = 0
    const steadyTime = manualTime()
    const settled = await steadyTime.runUntil(runCheck(request, {
      time: steadyTime,
      look: async () => {
        steadyLook += 1
        return {
          ok: true,
          kind: 'observe',
          observationId: `o${steadyLook}`,
          sessionId: 'a1:web',
          observation: { ...observationOf([{ text: 'x', visible: true }]), facts: { aria: steadyLook === 1 ? '- text: loading' : '- text: ready' } },
        }
      },
    }))
    assert.equal(settled.assertion.type, 'assertion.passed')
    assert.equal(settled.failure, undefined)
  })

  test('a toHaveSent assertion that passes while matching 0 requests is marked neverMatched and warns R2 when it is the only page check', async () => {
    const location: SourceLocation = { file: 'tests/sent.retest.ts', line: 5, column: 3 }
    const sentRequests = [{ method: 'POST', url: 'http://127.0.0.1:4173/api/real', headers: {}, status: 201 }]

    // Judge directly through ServedObservations for exact neverMatched behavior on all forms.
    const observations = new ServedObservations()
    const id = observations.serve({ app: 'web', sessionId: 'a1:web', page: { url: 'http://127.0.0.1:4173/', title: 'App', baseUrl: 'http://127.0.0.1:4173/', requests: sentRequests } })
    const judge = (check: CheckRecord) => observations.judge({
      type: 'assertion.passed',
      testId: 't1',
      attemptId: 'a1',
      session: 'web',
      matcher: 'toHaveSent',
      expected: truncateText('x'),
      actual: truncateText('x'),
      attempts: 1,
      durationMs: 1,
      observationId: id,
      sessionId: 'a1:web',
      check,
    }, { app: 'web', sessionId: 'a1:web' })

    const negatedZero = judge({ matcher: 'toHaveSent', request: { url: '/api/typo' }, not: true })
    assert.equal(negatedZero.ok && negatedZero.event.type === 'assertion.passed' ? negatedZero.event.neverMatched : undefined, true)
    const timesZero = judge({ matcher: 'toHaveSent', request: { url: '/api/typo', times: 0 } })
    assert.equal(timesZero.ok && timesZero.event.type === 'assertion.passed' ? timesZero.event.neverMatched : undefined, true)
    const negatedTimesZeroMatch = judge({ matcher: 'toHaveSent', request: { url: '/api/typo', times: 1 }, not: true })
    assert.equal(negatedTimesZeroMatch.ok && negatedTimesZeroMatch.event.type === 'assertion.passed' ? negatedTimesZeroMatch.event.neverMatched : undefined, true)
    const negatedTimesNonZeroMatch = judge({ matcher: 'toHaveSent', request: { url: '/api/real', times: 2 }, not: true })
    assert.equal(negatedTimesNonZeroMatch.ok && negatedTimesNonZeroMatch.event.type === 'assertion.passed' ? negatedTimesNonZeroMatch.event.neverMatched : 'bad', undefined)
    const positiveMatch = judge({ matcher: 'toHaveSent', request: { url: '/api/real' } })
    assert.equal(positiveMatch.ok && positiveMatch.event.type === 'assertion.passed' ? positiveMatch.event.neverMatched : 'bad', undefined)

    // Through RunningTest, a lone vacuous .not.toHaveSent or times: 0 produces hollow checks and an R2 never_matched warning,
    // while pairing it with a real check leaves unprovenReason clean.
    const pageLook: CommandResult = { ok: true, kind: 'observePage', observation: { url: 'http://127.0.0.1:4173/', title: 'App', requests: sentRequests }, baseUrl: 'http://127.0.0.1:4173/' }
    const withSentLook = () => scriptedTest({
      wrap: (page): OwnedPage => ({
        get url() {
          return page.url
        },
        capabilities: page.capabilities,
        readPage: page.readPage.bind(page),
        onNavigation: page.onNavigation.bind(page),
        captureState: page.captureState.bind(page),
        screenshot: page.screenshot.bind(page),
        dispose: page.dispose.bind(page),
        execute: async (command, timeoutMs, signal, token) => (command.kind === 'observePage' ? pageLook : page.execute(command, timeoutMs, signal, token)),
      }),
    })
    const vacuous: readonly Extract<CheckRecord, { matcher: 'toHaveSent' }>[] = [
      { matcher: 'toHaveSent', request: { url: '/api/typo' }, not: true },
      { matcher: 'toHaveSent', request: { url: '/api/typo', times: 0 } },
    ]
    for (const check of vacuous) {
      const run = await withSentLook()
      const looked = await run.command(1, { kind: 'observePage', requests: 'page' })
      assert.ok(looked.ok && looked.kind === 'observePage' && looked.observationId !== undefined)
      run.event({
        type: 'assertion.passed',
        testId: run.testId,
        attemptId: run.attemptId,
        session: scriptedApp,
        matcher: check.not === true ? 'not.toHaveSent' : 'toHaveSent',
        expected: truncateText('x'),
        actual: truncateText('0 matching'),
        attempts: 1,
        durationMs: 1,
        location,
        observationId: looked.observationId,
        sessionId: formatSessionId(run.attemptId, scriptedApp),
        check,
      })
      const report = await run.finish()
      assert.equal(report.failure, undefined)
      assert.equal(unprovenReason({ body: report.checks, hostChecks: [], evaluations: [] }), 'never_matched')
      const warning = attemptWarning({ body: report.checks, hostChecks: [], evaluations: [] }, location)
      assert.equal(warning?.rule, 'R2')
      assert.equal(warning?.reason, 'never_matched')
      assert.match(warning?.message ?? '', /Every check of the page in this test matched no request: (?:not\.)?toHaveSent\(any method \/api\/typo/)
    }

    const paired = await withSentLook()
    const looked = await paired.command(1, { kind: 'observePage', requests: 'page' })
    assert.ok(looked.ok && looked.kind === 'observePage' && looked.observationId !== undefined)
    const pairedChecks: readonly Extract<CheckRecord, { matcher: 'toHaveSent' }>[] = [
      { matcher: 'toHaveSent', request: { url: '/api/typo' }, not: true },
      { matcher: 'toHaveSent', request: { url: '/api/real' } },
    ]
    for (const check of pairedChecks) {
      paired.event({
        type: 'assertion.passed',
        testId: paired.testId,
        attemptId: paired.attemptId,
        session: scriptedApp,
        matcher: check.not === true ? 'not.toHaveSent' : 'toHaveSent',
        expected: truncateText('x'),
        actual: truncateText('x'),
        attempts: 1,
        durationMs: 1,
        location,
        observationId: looked.observationId,
        sessionId: formatSessionId(paired.attemptId, scriptedApp),
        check,
      })
    }
    const pairedReport = await paired.finish()
    assert.equal(pairedReport.failure, undefined)
    assert.equal(unprovenReason({ body: pairedReport.checks, hostChecks: [], evaluations: [] }), undefined)
  })
})

