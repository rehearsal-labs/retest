import type { BrowserCommand } from '../../src/driver/contract.ts'
import type { EvaluationRequests } from '../../src/evaluation/attempt.ts'
import type { CommandResult, PageCommand } from '../../src/protocol/commands.ts'
import type { EvaluationAnswer, EvaluationCall, EvaluationRecord } from '../../src/protocol/evaluation.ts'
import type { EventBody } from '../../src/protocol/events.ts'
import type { HostCheckResult } from '../../src/protocol/host-check.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { ParentMessage } from '../../src/protocol/messages.ts'
import type { RunResult, TestResult } from '../../src/protocol/result.ts'
import type { LockLease } from '../../src/runner/locks.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { truncateText } from '../../src/protocol/failures.ts'
import { runResultSchema } from '../../src/protocol/result.ts'
import { testId } from '../../src/protocol/run-folder.ts'
import { parse } from '../../src/protocol/schema.ts'
import { countRuleWarned, countWarned, isWarned, mustCheckWarning, proofNote, testWarning, warningLines } from '../../src/protocol/warnings.ts'
import { createAgentReporter } from '../../src/reporters/agent.ts'
import { buildReport } from '../../src/reporters/html/build-report.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { SharedLocks } from '../../src/runner/locks.ts'
import { MatchedLocators } from '../../src/runner/matched-locators.ts'
import { attemptWarning, unprovenReason } from '../../src/runner/must-check.ts'
import { runOutcome } from '../../src/runner/outcome.ts'
import { RunningTest } from '../../src/runner/running-test.ts'
import { rebuildResult } from '../../src/store/rebuild-result.ts'
import { rebuildRecordedResult } from '../support/rebuild-recorded-result.ts'
import { FakeBrowser } from '../support/fake-browser.ts'
import { eventsOfType, quickTimeouts, runSupportFiles, supportFile, testNamed } from '../support/run-harness.ts'
import { ScriptedProcess, scriptedTest } from '../support/scripted-process.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { capture } from './reporters-fixtures.ts'

// ---------------------------------------------------------------------------
// SharedLocks: ordering, atomic multi-lock acquisition, bounds, cross-run scope
// ---------------------------------------------------------------------------

describe('shared locks', () => {
  const never = new Promise<void>(() => undefined)
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

  function manualClock(): { now: () => number; advance: (ms: number) => void } {
    let time = 1000
    return { now: () => time, advance: (ms) => void (time += ms) }
  }

  type Granted = { holder: string; lease: LockLease }

  function asker(locks: SharedLocks, granted: Granted[]) {
    return (holder: string, names: readonly string[], position: number, stopped: Promise<void> = never): Promise<LockLease | undefined> => {
      const asked = locks.reserve({ names, position, holder }, stopped).then((grant) => (grant.ok ? grant.lease : undefined))
      void asked.then((lease) => {
        if (lease !== undefined) granted.push({ holder, lease })
      })
      return asked
    }
  }

  function release(granted: readonly Granted[], holder: string): void {
    const found = granted.find((entry) => entry.holder === holder)
    assert.ok(found !== undefined, `${holder} holds its locks`)
    found.lease.release()
  }

  describe('SharedLocks', () => {
    test('a free lock is taken at once, and a second holder waits until the first lets it go', async () => {
      const clock = manualClock()
      const locks = new SharedLocks(clock.now)
      const granted: Granted[] = []
      const ask = asker(locks, granted)
      void ask('first', ['inbox'], 5)
      void ask('second', ['inbox'], 1)
      await settle()
      assert.deepEqual(granted.map((entry) => entry.holder), ['first'], 'the lock was free, so the later attempt took it')
      assert.equal(granted[0]?.lease.waitedMs, 0)
      clock.advance(250)
      release(granted, 'first')
      await settle()
      assert.deepEqual(granted.map((entry) => entry.holder), ['first', 'second'])
      assert.equal(granted[1]?.lease.waitedMs, 250, 'the wait is measured from the request to the grant')
      assert.deepEqual(granted[1]?.lease.heldBy, ['first'], 'it names the test that held the lock when it asked')
      assert.deepEqual([...locks.holders()], [['inbox', 'second']])
    })

    test('locks with different names never wait for each other', async () => {
      const locks = new SharedLocks()
      const granted: Granted[] = []
      const ask = asker(locks, granted)
      void ask('inbox user', ['inbox'], 0)
      void ask('account user', ['account'], 1)
      await settle()
      assert.deepEqual(granted.map((entry) => entry.holder), ['inbox user', 'account user'])
    })

    test('waiters are served in the run order, whatever order they asked in', async () => {
      const locks = new SharedLocks()
      const granted: Granted[] = []
      const ask = asker(locks, granted)
      void ask('holder', ['inbox'], 0)
      void ask('fourth', ['inbox'], 4)
      void ask('second', ['inbox'], 2)
      void ask('third', ['inbox'], 3)
      await settle()
      for (const holder of ['holder', 'second', 'third']) {
        release(granted, holder)
        await settle()
      }
      assert.deepEqual(granted.map((entry) => entry.holder), ['holder', 'second', 'third', 'fourth'])
    })

    test('an attempt takes all of its locks at once or none, so two attempts cannot each hold what the other waits for', async () => {
      const locks = new SharedLocks()
      const granted: Granted[] = []
      const ask = asker(locks, granted)
      void ask('inbox user', ['inbox'], 0)
      void ask('both', ['account', 'inbox'], 1)
      await settle()
      assert.deepEqual(granted.map((entry) => entry.holder), ['inbox user'])
      assert.deepEqual([...locks.holders()], [['inbox', 'inbox user']], 'the waiter holds no part of what it asked for')
      release(granted, 'inbox user')
      await settle()
      assert.deepEqual(granted.map((entry) => entry.holder), ['inbox user', 'both'])
      assert.deepEqual([...locks.holders()].sort(), [['account', 'both'], ['inbox', 'both']])
    })

    test('a waiter for two locks is not overtaken by later waiters that take one each', async () => {
      const locks = new SharedLocks()
      const granted: Granted[] = []
      const ask = asker(locks, granted)
      void ask('inbox user', ['inbox'], 0)
      void ask('both', ['inbox', 'account'], 1)
      void ask('account user', ['account'], 2)
      await settle()
      assert.deepEqual(granted.map((entry) => entry.holder), ['inbox user'], 'the earlier waiter keeps the account from later ones')
      release(granted, 'inbox user')
      await settle()
      assert.deepEqual(granted.map((entry) => entry.holder), ['inbox user', 'both'])
      release(granted, 'both')
      await settle()
      assert.deepEqual(granted.map((entry) => entry.holder), ['inbox user', 'both', 'account user'])
    })

    test('a later waiter goes ahead when no earlier waiter wants its lock', async () => {
      const locks = new SharedLocks()
      const granted: Granted[] = []
      const ask = asker(locks, granted)
      void ask('inbox user', ['inbox'], 0)
      void ask('inbox waiter', ['inbox'], 1)
      void ask('account user', ['account'], 2)
      await settle()
      assert.deepEqual(granted.map((entry) => entry.holder), ['inbox user', 'account user'])
    })

    test('a run that stops leaves a waiter holding nothing, and frees its place for the waiters behind it', async () => {
      const locks = new SharedLocks()
      const granted: Granted[] = []
      const ask = asker(locks, granted)
      const stop = Promise.withResolvers<void>()
      void ask('inbox user', ['inbox'], 0)
      const stopped = ask('both', ['inbox', 'account'], 1, stop.promise)
      void ask('account user', ['account'], 2)
      await settle()
      assert.deepEqual(granted.map((entry) => entry.holder), ['inbox user'])
      stop.resolve()
      assert.equal(await stopped, undefined)
      await settle()
      assert.deepEqual(granted.map((entry) => entry.holder), ['inbox user', 'account user'], 'its claim on the account went with it')
      release(granted, 'inbox user')
      await settle()
      assert.equal(locks.holders().get('inbox'), undefined, "nobody took the stopped waiter's place in the inbox")
    })

    test('a lease lets go once, however often it is released', async () => {
      const locks = new SharedLocks()
      const granted: Granted[] = []
      const ask = asker(locks, granted)
      void ask('first', ['inbox'], 0)
      await settle()
      release(granted, 'first')
      void ask('second', ['inbox'], 1)
      await settle()
      release(granted, 'first')
      assert.deepEqual([...locks.holders()], [['inbox', 'second']], 'releasing the first lease again leaves the second holder alone')
    })

    test('a stop that comes after the grant leaves the lease with its holder, who releases it', async () => {
      const locks = new SharedLocks()
      const stop = Promise.withResolvers<void>()
      const grant = await locks.reserve({ names: ['inbox'], position: 0, holder: 'first' }, stop.promise)
      stop.resolve()
      await settle()
      assert.ok(grant.ok)
      assert.deepEqual([...locks.holders()], [['inbox', 'first']])
      grant.lease.release()
      assert.equal(locks.holders().size, 0)
    })
  })

  describe('SharedLocks with a bound', () => {
    test('a waiter waits as long as the holder is inside its lease, past its bound', async () => {
      const locks = new SharedLocks()
      const held = await locks.reserve({ names: ['inbox'], position: 0, holder: 'holder' }, never)
      assert.ok(held.ok)
      const waiting = locks.reserve({ names: ['inbox'], position: 1, holder: 'waiter' }, never, { pastLeaseMs: 30 })
      await new Promise((resolve) => setTimeout(resolve, 120))
      assert.equal(locks.waiting(), 1, 'four times its bound later, it still waits behind a live lease')
      held.lease.release()
      const granted = await waiting
      assert.ok(granted.ok, 'it got the lock once the holder let go')
      assert.deepEqual(granted.lease.heldBy, ['holder'])
    })

    test('behind an expired lease a waiter gives up after its bound, holding nothing and naming what it waited for and who held it', async () => {
      const locks = new SharedLocks()
      const held = await locks.reserve({ names: ['inbox', 'account'], position: 0, holder: 'holder' }, never)
      assert.ok(held.ok)
      const startedAt = performance.now()
      const waiting = locks.reserve({ names: ['inbox', 'drafts'], position: 1, holder: 'waiter' }, never, { pastLeaseMs: 60 })
      await settle()
      held.lease.expire()
      const refused = await waiting
      assert.ok(!refused.ok)
      assert.equal(refused.reason, 'timed_out')
      assert.deepEqual([refused.waitingFor, refused.heldBy], [['inbox'], ['holder']])
      assert.ok(performance.now() - startedAt >= 55, 'it waited its bound after the lease expired')
      assert.deepEqual([...locks.holders()].sort(), [['account', 'holder'], ['inbox', 'holder']], 'the waiter took no part of what it asked for')
      assert.equal(locks.waiting(), 0)
    })

    test('only the time behind an expired lease counts: a live holder pauses the count, and a free lock ends it', async () => {
      const locks = new SharedLocks()
      const first = await locks.reserve({ names: ['inbox'], position: 0, holder: 'first' }, never)
      const second = await locks.reserve({ names: ['account'], position: 1, holder: 'second' }, never)
      assert.ok(first.ok && second.ok)
      const waiting = locks.reserve({ names: ['inbox', 'account'], position: 2, holder: 'waiter' }, never, { pastLeaseMs: 80 })
      first.lease.expire()
      await new Promise((resolve) => setTimeout(resolve, 160))
      assert.equal(locks.waiting(), 1, 'still waiting, twice its bound later')
      second.lease.release()
      first.lease.releaseOne('inbox')
      const granted = await waiting
      assert.ok(granted.ok)
    })

    test('a waiter kept back only by an earlier waiter does not count, and is served when that one gives up', async () => {
      const locks = new SharedLocks()
      const holder = await locks.reserve({ names: ['inbox'], position: 0, holder: 'holder' }, never)
      assert.ok(holder.ok)
      const earlier = locks.reserve({ names: ['inbox', 'account'], position: 1, holder: 'earlier' }, never, { pastLeaseMs: 40 })
      const later = locks.reserve({ names: ['account'], position: 2, holder: 'later' }, never, { pastLeaseMs: 10 })
      await settle()
      holder.lease.expire()
      const gaveUp = await earlier
      assert.equal(gaveUp.ok ? 'granted' : gaveUp.reason, 'timed_out')
      const served = await later
      assert.ok(served.ok, 'the later waiter, with the shorter bound, was served once the earlier one left')
    })

    test('locks are given back one at a time, and each frees its waiters as it goes', async () => {
      const locks = new SharedLocks()
      const held = await locks.reserve({ names: ['inbox', 'account'], position: 0, holder: 'holder' }, never)
      assert.ok(held.ok)
      const granted: string[] = []
      void locks.reserve({ names: ['account'], position: 1, holder: 'account user' }, never).then((grant) => grant.ok && granted.push('account user'))
      void locks.reserve({ names: ['inbox'], position: 2, holder: 'inbox user' }, never).then((grant) => grant.ok && granted.push('inbox user'))
      held.lease.releaseOne('account')
      await settle()
      assert.deepEqual(granted, ['account user'])
      assert.equal(locks.holders().get('inbox'), 'holder')
      held.lease.releaseOne('account')
      held.lease.release()
      await settle()
      assert.deepEqual(granted, ['account user', 'inbox user'])
    })

    test('a stopped run withdraws a bounded waiter at once, and names what it waited for', async () => {
      const locks = new SharedLocks()
      const held = await locks.reserve({ names: ['inbox'], position: 0, holder: 'holder' }, never)
      assert.ok(held.ok)
      const stop = Promise.withResolvers<void>()
      const waiting = locks.reserve({ names: ['inbox'], position: 1, holder: 'waiter' }, stop.promise, { pastLeaseMs: 60_000 })
      stop.resolve()
      const withdrawn = await waiting
      assert.ok(!withdrawn.ok)
      assert.deepEqual([withdrawn.reason, withdrawn.waitingFor, withdrawn.heldBy], ['stopped', ['inbox'], ['holder']])
      assert.equal(locks.waiting(), 0)
    })
  })

  describe('SharedLocks shared by several runs', () => {
    test("a record names only the holders of its own run, and counts the locks another run's tests held", async () => {
      const locks = new SharedLocks()
      const own = await locks.reserve({ names: ['desktop'], position: 0, holder: 'run one > first', scope: 'run-1' }, never)
      const other = await locks.reserve({ names: ['folder'], position: 0, holder: 'run two > first', scope: 'run-2' }, never)
      assert.ok(own.ok && other.ok)
      const waiting = locks.reserve({ names: ['desktop', 'folder'], position: 0, holder: 'run one > second', scope: 'run-1' }, never)
      own.lease.release()
      other.lease.release()
      const granted = await waiting
      assert.ok(granted.ok)
      assert.deepEqual([granted.lease.heldBy, granted.lease.heldElsewhere], [['run one > first'], 1])
      assert.deepEqual(locks.waiters(), [])
    })

    test('a grant names the test that held the lock last, not the one holding it when the request came', async () => {
      const locks = new SharedLocks()
      const first = await locks.reserve({ names: ['device'], position: 0, holder: 'first', scope: 'run-1' }, never)
      const second = locks.reserve({ names: ['device'], position: 1, holder: 'second', scope: 'run-1' }, never)
      const third = locks.reserve({ names: ['device'], position: 2, holder: 'third', scope: 'run-1' }, never)
      assert.ok(first.ok)
      first.lease.release()
      const taken = await second
      assert.ok(taken.ok)
      taken.lease.release()
      const last = await third
      assert.deepEqual(last.ok ? last.lease.heldBy : [], ['second'])
    })
  })
})

// ---------------------------------------------------------------------------
// Command lanes, evaluation lanes, attempt isolation, and verdict integrity
// ---------------------------------------------------------------------------

describe('command lanes and verdict integrity', () => {
  const save: LocatorRecipe = { by: 'testId', value: 'save-task' }
  const title: LocatorRecipe = { by: 'testId', value: 'task-title' }

  function heldPage(held: readonly BrowserCommand['kind'][]): { seen: BrowserCommand['kind'][]; release: () => void; options: { onCommand: (command: BrowserCommand) => void; holdAnswer: (command: BrowserCommand) => Promise<void> } } {
    const seen: BrowserCommand['kind'][] = []
    const gate = Promise.withResolvers<void>()
    return {
      seen,
      release: () => gate.resolve(),
      options: { onCommand: (command) => seen.push(command.kind), holdAnswer: (command) => (held.includes(command.kind) ? gate.promise : Promise.resolve()) },
    }
  }

  async function until(condition: () => boolean): Promise<void> {
    for (let turn = 0; turn < 200 && !condition(); turn++) await nextTurn()
    assert.ok(condition(), 'the condition came true')
  }

  function refusal(result: CommandResult): { class: string; message: string } | undefined {
    return result.ok ? undefined : { class: result.failure.class, message: result.failure.message }
  }

  function stamped(body: EventBody): Parameters<typeof eventsOfType>[0][number] {
    return { schemaVersion: 1, runId: 'run-1', sequence: 0, time: '2026-10-04T09:15:00.000Z', elapsedMs: 0, origin: 'parent', ...body }
  }

  class HeldEvaluations implements EvaluationRequests {
    readonly calls: EvaluationCall[] = []
    readonly #gate = Promise.withResolvers<void>()

    request(call: EvaluationCall): Promise<EvaluationAnswer> {
      this.calls.push(call)
      return this.#gate.promise.then((): EvaluationAnswer => ({ checkId: `evaluation-${this.calls.length}`, mode: call.mode, verdict: 'pass', criteria: [] }))
    }

    cancel(): void {}

    release(): void {
      this.#gate.resolve()
    }
  }

  const screenshotCheck: EvaluationCall = { criteria: [{ id: 'shown', requirement: 'The task shows.' }], evidence: [{ kind: 'screenshot' }], mode: 'required' }

  async function evaluatingTest(held: readonly BrowserCommand['kind'][]): Promise<{ process: ScriptedProcess; running: RunningTest; evaluations: HeldEvaluations; page: ReturnType<typeof heldPage>; events: EventBody[]; report: Promise<Awaited<ReturnType<RunningTest['run']>>> }> {
    const page = heldPage(held)
    const browser = new FakeBrowser(page.options, { executablePath: '/fake/chromium', logFile: '/dev/null', headless: true })
    const opened = await browser.newPage({ baseUrl: 'http://127.0.0.1:4173' }, 1000)
    const process = new ScriptedProcess()
    const evaluations = new HeldEvaluations()
    const events: EventBody[] = []
    const running = new RunningTest({ process, pages: new Map([['page', opened]]), testId: 'tests/a.retest.ts > judges', attemptId: 'attempt1', timeouts: quickTimeouts, emit: (body) => events.push(body), evaluations })
    return { process, running, evaluations, page, events, report: running.run() }
  }

  function evaluationAnswer(sent: readonly ParentMessage[], id: number): EvaluationAnswer | undefined {
    const message = sent.find((each) => each.type === 'evaluation-result' && each.id === id)
    return message?.type === 'evaluation-result' ? message.answer : undefined
  }

  test('an accepted failed value assertion stays failed when the test process finishes with a pass', async () => {
    const run = await scriptedTest()
    run.event({ type: 'assertion.failed', testId: run.testId, attemptId: run.attemptId, matcher: 'toBe', expected: truncateText('2'), actual: truncateText('1'), attempts: 1, durationMs: 0, failure: { class: 'check_failed', message: 'The values differ.' } })
    const report = await run.finish()
    assert.deepEqual(report.observed?.map((entry) => entry.class), ['check_failed'])
    assert.equal(report.failure, undefined, 'the claimed pass cannot remove the separately retained failure')
  })

  test('a failed assertion with a parent observation stays failed even when the child supplied another failure class', async () => {
    const run = await scriptedTest()
    const look = await run.command(1, { kind: 'observe', locator: title })
    assert.ok(look.ok && look.kind === 'observe' && look.observationId !== undefined && look.sessionId !== undefined, 'the parent served the look and named its session')
    run.event({ type: 'assertion.failed', testId: run.testId, attemptId: run.attemptId, matcher: 'toHaveText', locator: title, observationId: look.observationId, sessionId: look.sessionId, check: { matcher: 'toHaveText', text: 'A different title' }, expected: truncateText('A different title'), actual: truncateText('ignored'), attempts: 1, durationMs: 0, failure: { class: 'usage', message: 'The child calls this usage.' } })
    const report = await run.finish()
    assert.deepEqual(report.observed?.map((entry) => entry.class), ['check_failed'])
    assert.match(String(report.observed?.[0]?.details?.['also'] ?? ''), /^usage: The child calls this usage\.$/)
  })

  test('an old attempt cannot send a command to the next attempt or name its identity in the failure', async () => {
    const seen: string[] = []
    const run = await scriptedTest({ attemptId: 'next-attempt', fake: { onCommand: (command) => seen.push(command.kind) } })
    run.process.deliver({ type: 'command', testId: 'another-run-secret-test', attemptId: 'previous-attempt', id: 1, app: 'page', command: { kind: 'click', locator: save }, timeoutMs: 500 })
    const report = await run.report
    assert.equal(report.failure?.class, 'test_error')
    assert.match(report.failure?.message ?? '', /inactive test attempt/)
    assert.doesNotMatch(JSON.stringify({ report, events: run.events }), /another-run-secret-test|previous-attempt/)
    assert.deepEqual(seen, [])
    run.running.close()
  })

  test('a delayed evaluation from an old attempt never captures the next attempt or reaches its judge', async () => {
    const run = await evaluatingTest([])
    run.process.deliver({ type: 'evaluate', testId: 'another-run-secret-test', attemptId: 'previous-attempt', id: 1, call: screenshotCheck })
    const report = await run.report
    assert.equal(report.failure?.class, 'test_error')
    assert.equal(run.evaluations.calls.length, 0)
    assert.deepEqual(run.page.seen, [])
    assert.doesNotMatch(JSON.stringify({ report, events: run.events }), /another-run-secret-test|previous-attempt/)
    run.running.close()
  })

  for (const moment of ['run.finished', 'onRunEnd'] as const) {
    test(`a reporter failure at ${moment} is in the exact result rebuilt from events`, async () => {
      const record = await runSupportFiles(['output.retest.ts'], {
        reporters: [{
          name: 'broken-final-reporter',
          onEvent: (event) => { if (moment === 'run.finished' && event.type === 'run.finished') throw new Error('Final event failed.') },
          onRunEnd: () => { if (moment === 'onRunEnd') throw new Error('Final summary failed.') },
        }],
      })
      assert.equal(record.result.exitCode, 2)
      assert.equal(record.result.failure?.class, 'reporting_failed')
      assert.deepEqual(rebuildRecordedResult(record.events), record.written)
      assert.equal(record.events.at(-1)?.type, 'run.outcome')
      assert.equal(rebuildResult(record.events).complete, false, 'a missing result file still cannot be reconstructed as a pass')
    })
  }

  test('a reporter cannot change parent verdicts by mutating its result or event objects', async () => {
    const record = await runSupportFiles(['failing.retest.ts'], {
      reporters: [{
        name: 'mutating-reporter',
        onEvent: (event) => {
          if (event.type === 'test.finished') { event.status = 'passed'; delete event.failure }
        },
        onRunEnd: (result) => {
          result.status = 'passed'
          result.exitCode = 0
          for (const test of result.files.flatMap((file) => file.tests)) { test.status = 'passed'; delete test.failure }
        },
      }],
    })
    assert.equal(record.result.exitCode, 1)
    assert.ok(record.result.files.some((file) => file.tests.some((test) => test.status === 'failed')))
    assert.deepEqual(rebuildRecordedResult(record.events), record.written)
  })

  describe('the parent sends one command at a time to each app, as the test file’s own lanes do', () => {
    test('an action while an action runs on the same app is refused, never reaches the page, and fails the test whatever the process claims', async () => {
      const page = heldPage(['click'])
      const run = await scriptedTest({ fake: page.options })
      const first = run.command(1, { kind: 'click', locator: save })
      await until(() => page.seen.length === 1)
      const second = await run.command(2, { kind: 'fill', locator: title, value: 'Two' })
      assert.deepEqual(refusal(second), {
        class: 'concurrent_commands',
        message: `Refused: R2 must-check\nThe test file's process sent getByTestId('task-title').fill() to page while getByTestId('save-task').click() was still running there, so Retest did not send it. Retest sends one command at a time to each app, and no action while a check looks at it.\nAdd await before getByTestId('save-task').click().`,
      })
      assert.deepEqual(page.seen, ['click'], 'the refused command never reached the page')
      page.release()
      assert.equal((await first).ok, true, 'the command already running goes on')
      assert.equal((await run.command(3, { kind: 'fill', locator: title, value: 'Two' })).ok, true, 'once it is over, the next action goes')
      const report = await run.finish()
      assert.equal(report.failure, undefined, 'the process claimed a pass')
      assert.deepEqual(report.observed?.map((each) => each.class), ['concurrent_commands'], 'the parent recorded its refusal, which fails the test')
      const events = run.events.map(({ body }) => stamped(body))
      assert.deepEqual(eventsOfType(events, 'action.completed').map((event) => event.command), ['click', 'fill'])
      assert.deepEqual(
        eventsOfType(events, 'action.failed').map((event) => [event.command, event.sessionId, event.durationMs, event.failure.class]),
        [['fill', 'attempt1:page', 0, 'concurrent_commands']],
        'the refused action is written as its own failed event',
      )
    })

    test('an assertion naming an app the test does not have is a protocol violation, and no session is made up for it', async () => {
      const run = await scriptedTest()
      run.event({ type: 'assertion.failed', testId: run.testId, attemptId: run.attemptId, session: 'phone', matcher: 'toBeVisible', locator: save, check: { matcher: 'toBeVisible' }, expected: null, actual: null, attempts: 1, durationMs: 1, failure: { class: 'check_failed', message: 'It did not show.' } })
      const report = await run.report
      run.running.close()
      assert.equal(report.failure?.class, 'test_error')
      assert.match(report.failure?.message ?? '', /sent assertion\.failed for the app "phone", which this test does not use/)
      assert.deepEqual(run.events.filter(({ body }) => body.type === 'assertion.failed'), [], 'no assertion is written')
    })

    test('a look while an action runs is refused, and an action while a look runs is refused', async () => {
      for (const [held, next] of [
        ['click', { kind: 'observe', locator: title }],
        ['observe', { kind: 'click', locator: save }],
      ] as const satisfies readonly (readonly [BrowserCommand['kind'], PageCommand])[]) {
        const page = heldPage([held])
        const run = await scriptedTest({ fake: page.options })
        const first = run.command(1, held === 'click' ? { kind: 'click', locator: save } : { kind: 'observe', locator: title })
        await until(() => page.seen.length === 1)
        assert.equal(refusal(await run.command(2, next))?.class, 'concurrent_commands', `${next.kind} while ${held} runs`)
        page.release()
        await first
        const report = await run.finish()
        assert.deepEqual(report.observed?.map((each) => each.class), ['concurrent_commands'])
        assert.deepEqual(page.seen, [held])
      }
    })

    test('looks at one app may overlap', async () => {
      const page = heldPage(['observe'])
      const run = await scriptedTest({ fake: page.options })
      const first = run.command(1, { kind: 'observe', locator: title })
      await until(() => page.seen.length === 1)
      const second = run.command(2, { kind: 'observePage' })
      await until(() => page.seen.length === 2)
      page.release()
      assert.deepEqual([(await first).ok, (await second).ok], [true, true])
      const report = await run.finish()
      assert.equal(report.observed, undefined)
    })

    test('two apps each take their own action at once', async () => {
      const page = heldPage(['click'])
      const browser = new FakeBrowser(page.options, { executablePath: '/fake/chromium', logFile: '/dev/null', headless: true })
      const owner = await browser.newPage({ baseUrl: 'http://127.0.0.1:4173' }, 1000)
      const member = await browser.newPage({ baseUrl: 'http://127.0.0.1:4173' }, 1000)
      const process = new ScriptedProcess()
      const events: EventBody[] = []
      const running = new RunningTest({
        process,
        pages: new Map([
          ['owner', owner],
          ['member', member],
        ]),
        testId: 'tests/a.retest.ts > shares',
        attemptId: 'attempt1',
        timeouts: quickTimeouts,
        emit: (body) => events.push(body),
      })
      const report = running.run()
      process.deliver({ type: 'command', ...process.scope, id: 1, app: 'owner', command: { kind: 'click', locator: save }, timeoutMs: 500 })
      process.deliver({ type: 'command', ...process.scope, id: 2, app: 'member', command: { kind: 'click', locator: save }, timeoutMs: 500 })
      await until(() => page.seen.length === 2)
      page.release()
      assert.deepEqual([(await process.answer(1)).ok, (await process.answer(2)).ok], [true, true])
      process.deliver({ type: 'test-finished', testId: 'tests/a.retest.ts > shares', attemptId: 'attempt1', status: 'passed', assertionCount: 0, durationMs: 0 })
      assert.equal((await report).observed, undefined)
      await running.settle(0)
      running.close()
      assert.deepEqual(
        events.flatMap((event) => (event.type === 'action.completed' ? [[event.session, event.sessionId]] : [])),
        [
          ['owner', 'attempt1:owner'],
          ['member', 'attempt1:member'],
        ],
      )
    })

    test('a command sent again under the id of one still running is a protocol violation', async () => {
      const page = heldPage(['click'])
      const run = await scriptedTest({ fake: page.options })
      void run.command(1, { kind: 'click', locator: save })
      await until(() => page.seen.length === 1)
      run.process.deliver({ type: 'command', ...run.process.scope, id: 1, app: 'page', command: { kind: 'observe', locator: title }, timeoutMs: 500 })
      const report = await run.report
      assert.equal(report.failure?.class, 'test_error')
      assert.match(report.failure?.message ?? '', /sent command 1 again while the first was still running/)
      page.release()
      run.running.close()
    })

    test('an evaluation cannot reuse an active evaluation id to release its app lane early', async () => {
      const run = await evaluatingTest([])
      run.process.deliver({ type: 'evaluate', ...run.process.scope, id: 1, call: screenshotCheck })
      run.process.deliver({ type: 'evaluate', ...run.process.scope, id: 1, call: { criteria: [{ id: 'text', requirement: 'Text is present.' }], evidence: [{ kind: 'text', text: 'Present' }], mode: 'required' } })
      assert.equal((await run.report).failure?.class, 'test_error')
      assert.equal(run.evaluations.calls.length, 1)
      run.evaluations.release()
      run.running.close()
    })
  })

  test('an assertion on one app naming a look another app’s session served is refused by the judge', async () => {
    const browser = new FakeBrowser({}, { executablePath: '/fake/chromium', logFile: '/dev/null', headless: true })
    const pages = new Map([
      ['owner', await browser.newPage({ baseUrl: 'http://127.0.0.1:4173' }, 1000)],
      ['member', await browser.newPage({ baseUrl: 'http://127.0.0.1:4173' }, 1000)],
    ])
    const process = new ScriptedProcess()
    const events: EventBody[] = []
    const running = new RunningTest({ process, pages, testId: 'tests/a.retest.ts > shares', attemptId: 'attempt1', timeouts: quickTimeouts, emit: (body) => events.push(body) })
    const report = running.run()
    process.deliver({ type: 'command', ...process.scope, id: 1, app: 'owner', command: { kind: 'observe', locator: title }, timeoutMs: 500 })
    const look = await process.answer(1)
    assert.ok(look.ok && look.kind === 'observe' && look.sessionId === 'attempt1:owner')
    process.deliver({
      type: 'event',
      event: { type: 'assertion.passed', testId: 'tests/a.retest.ts > shares', attemptId: 'attempt1', session: 'member', matcher: 'toBeVisible', locator: title, check: { matcher: 'toBeVisible' }, observationId: look.observationId, sessionId: look.sessionId, expected: null, actual: null, attempts: 1, durationMs: 1 },
    })
    const ended = await report
    assert.equal(ended.failure?.class, 'test_error')
    assert.match(ended.failure?.message ?? '', /named o1, a look at getByTestId\('task-title'\) on owner, for an assertion on getByTestId\('task-title'\) on member/)
    assert.deepEqual(events.filter((event) => event.type === 'assertion.passed'), [])
    running.close()
  })

  describe('an AI check that captures an app holds that app, as the test file’s own lanes do', () => {
    async function finish(run: Awaited<ReturnType<typeof evaluatingTest>>): Promise<Awaited<ReturnType<RunningTest['run']>>> {
      run.process.deliver({ type: 'test-finished', testId: 'tests/a.retest.ts > judges', attemptId: 'attempt1', status: 'passed', assertionCount: 1, durationMs: 0 })
      const report = await run.report
      await run.running.settle(0)
      run.running.close()
      return report
    }

    test('an action on the app while the check runs is refused, written as failed, and goes once the check has answered', async () => {
      const run = await evaluatingTest([])
      run.process.deliver({ type: 'evaluate', ...run.process.scope, id: 1, call: screenshotCheck })
      run.process.deliver({ type: 'command', ...run.process.scope, id: 2, app: 'page', command: { kind: 'click', locator: save }, timeoutMs: 500 })
      const refused = await run.process.answer(2)
      assert.equal(refusal(refused)?.class, 'concurrent_commands')
      assert.match(refusal(refused)?.message ?? '', /sent getByTestId\('save-task'\)\.click\(\) to page while test\.evaluate\(\) was still running there/)
      assert.deepEqual(run.page.seen, [], 'the click never reached the page')
      run.evaluations.release()
      await until(() => evaluationAnswer(run.process.sent, 1) !== undefined)
      assert.equal(evaluationAnswer(run.process.sent, 1)?.verdict, 'pass')
      run.process.deliver({ type: 'command', ...run.process.scope, id: 3, app: 'page', command: { kind: 'click', locator: save }, timeoutMs: 500 })
      assert.equal((await run.process.answer(3)).ok, true, 'once the check answered, the action goes')
      const report = await finish(run)
      assert.deepEqual(report.observed?.map((each) => each.class), ['concurrent_commands'])
      assert.deepEqual(run.events.flatMap((event) => (event.type === 'action.failed' ? [event.failure.class] : [])), ['concurrent_commands'])
    })

    test('a check that captures an app while an action runs there is refused before it captures anything', async () => {
      const run = await evaluatingTest(['click'])
      run.process.deliver({ type: 'command', ...run.process.scope, id: 1, app: 'page', command: { kind: 'click', locator: save }, timeoutMs: 500 })
      await until(() => run.page.seen.length === 1)
      run.process.deliver({ type: 'evaluate', ...run.process.scope, id: 2, call: screenshotCheck })
      await until(() => evaluationAnswer(run.process.sent, 2) !== undefined)
      const answer = evaluationAnswer(run.process.sent, 2)
      assert.equal(answer?.failure?.class, 'concurrent_commands')
      assert.match(answer?.failure?.message ?? '', /asked for test\.evaluate\(\) on page while getByTestId\('save-task'\)\.click\(\) was still running there, so Retest did not run it/)
      assert.equal(run.evaluations.calls.length, 0, 'the judge was never asked')
      run.page.release()
      await run.process.answer(1)
      const report = await finish(run)
      assert.deepEqual(report.observed?.map((each) => each.class), ['concurrent_commands'])
    })

    test('a look may overlap the check, and a check of text alone holds no app', async () => {
      const run = await evaluatingTest([])
      run.process.deliver({ type: 'evaluate', ...run.process.scope, id: 1, call: screenshotCheck })
      run.process.deliver({ type: 'command', ...run.process.scope, id: 2, app: 'page', command: { kind: 'observe', locator: save }, timeoutMs: 500 })
      assert.equal((await run.process.answer(2)).ok, true, 'a look during the check is served')
      run.process.deliver({ type: 'evaluate', ...run.process.scope, id: 3, call: { criteria: [{ id: 'polite', requirement: 'The reply is polite.' }], evidence: [{ kind: 'text', text: 'Thank you.' }], mode: 'required' } })
      run.evaluations.release()
      await until(() => evaluationAnswer(run.process.sent, 1) !== undefined && evaluationAnswer(run.process.sent, 3) !== undefined)
      const text = await evaluatingTest([])
      text.process.deliver({ type: 'evaluate', ...text.process.scope, id: 1, call: { criteria: [{ id: 'polite', requirement: 'The reply is polite.' }], evidence: [{ kind: 'text', text: 'Thank you.' }], mode: 'required' } })
      text.process.deliver({ type: 'command', ...text.process.scope, id: 2, app: 'page', command: { kind: 'click', locator: save }, timeoutMs: 500 })
      assert.equal((await text.process.answer(2)).ok, true, 'an action goes while a check of text alone runs')
      text.evaluations.release()
      await until(() => evaluationAnswer(text.process.sent, 1) !== undefined)
      assert.equal((await finish(run)).observed, undefined)
      assert.equal((await finish(text)).observed, undefined)
    })
  })
})

describe('a real test process that sends two clicks at once behind its runtime’s back', async () => {
  const clicks: number[] = []
  const record = await runSupportFiles(['forged-concurrent.retest.ts'], {
    fake: {
      onCommand: (command) => {
        if (command.kind === 'click') clicks.push(1)
      },
      holdAnswer: (command) => (command.kind === 'click' ? new Promise((resolve) => setTimeout(resolve, 150)) : Promise.resolve()),
    },
  })

  test('is failed by the parent’s refusal, and the page took only the first click', () => {
    const result = testNamed(record.result, 'sends two clicks at once behind the runtime’s back')
    assert.deepEqual([result.status, result.failure?.class], ['failed', 'concurrent_commands'])
    assert.equal(clicks.length, 1, 'the second click never reached the page')
    assert.deepEqual(eventsOfType(record.events, 'action.completed').map((event) => event.command), ['click'])
    assert.deepEqual(eventsOfType(record.events, 'assertion.passed').map((event) => [event.matcher, event.judgedBy]), [['toBe', 'child']])
    const printed = record.output.map((chunk) => chunk.text).join('')
    assert.match(printed, /answers \[true,false\]/, 'the process heard the first click answered and the second refused')
    assert.equal(record.result.exitCode, 1)
  })
})

// ---------------------------------------------------------------------------
// R2 must-check: unproven passes, strict mode, hollow/never-matched checks
// ---------------------------------------------------------------------------

const noChecksWarning = 'Warning: R2 must-check\nNo check ran in this test.\nAdd an expect() on the page for what the person should see at the end.'
const pageNotCheckedWarning = 'Warning: R2 must-check\nNothing in this test checked the page.\nAdd an expect() on the page for what the person should see at the end.'

function writer(): { text: string; write: (chunk: string) => boolean } {
  const captured = { text: '', write: (chunk: string) => ((captured.text += chunk), true) }
  return captured
}

const hostCheckOf = (status: HostCheckResult['status']): HostCheckResult => ({ check: { kind: 'text', text: 'Save' }, app: 'page', status })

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

function evaluationRecord(verdict: EvaluationRecord['verdict'], mode: EvaluationRecord['mode'] = 'required'): EvaluationRecord {
  return { checkId: 'evaluation-1', source: 'test', mode, verdict, criteria: [], criteriaSha256: '0'.repeat(64), evidence: [], durationMs: 1 }
}

describe("what a pass proved, from the runner's own records", () => {
  const none = { page: 0, value: 0 }

  test('a check the runner judged on the page, or a passed host check, proves the pass', () => {
    assert.equal(unprovenReason({ body: { page: 1, value: 0 }, hostChecks: [], evaluations: [] }), undefined)
    assert.equal(unprovenReason({ body: none, hostChecks: [hostCheckOf('passed')], evaluations: [evaluationRecord('pass')] }), undefined)
  })

  test('no check at all is "no checks"', () => {
    assert.equal(unprovenReason({ body: none, hostChecks: [], evaluations: [] }), 'no_checks')
    assert.equal(unprovenReason({ body: none, hostChecks: [hostCheckOf('not_run')], evaluations: [evaluationRecord('not_run')] }), 'no_checks')
  })

  test('value checks, AI checks, or both, never looked at the page', () => {
    assert.equal(unprovenReason({ body: { page: 0, value: 2 }, hostChecks: [], evaluations: [] }), 'page_not_checked')
    assert.equal(unprovenReason({ body: none, hostChecks: [], evaluations: [evaluationRecord('pass')] }), 'page_not_checked')
    assert.equal(unprovenReason({ body: none, hostChecks: [], evaluations: [evaluationRecord('fail', 'advisory')] }), 'page_not_checked')
    assert.equal(unprovenReason({ body: { page: 0, value: 1 }, hostChecks: [], evaluations: [evaluationRecord('pass')] }), 'page_not_checked')
  })

  test("the warning names the rule and the reason, says why and what to do, at the test's own place", () => {
    const location = { file: 'a.retest.ts', line: 3, column: 1 }
    assert.deepEqual(attemptWarning({ body: none, hostChecks: [], evaluations: [] }, location), { rule: 'R2', reason: 'no_checks', message: noChecksWarning, location })
    assert.deepEqual(attemptWarning({ body: { page: 0, value: 1 }, hostChecks: [], evaluations: [] }, location), { rule: 'R2', reason: 'page_not_checked', message: pageNotCheckedWarning, location })
    assert.equal(attemptWarning({ body: { page: 1, value: 0 }, hostChecks: [], evaluations: [] }, location), undefined)
  })

  test("a passed test with either kind of warning is warned; only a rule's warning is not accepted as proof", () => {
    const warning = mustCheckWarning('no_checks')
    const advisory = { warning: 'The advisory AI check evaluation-1 failed.' }
    assert.equal(testWarning({ warning }), warning)
    assert.deepEqual([isWarned({ status: 'passed', warning }), isWarned({ status: 'passed', evaluations: [advisory] }), isWarned({ status: 'passed' }), isWarned({ status: 'failed', evaluations: [advisory] })], [true, true, false, false])
    assert.deepEqual(warningLines({ status: 'passed', warning, evaluations: [advisory] }), [...noChecksWarning.split('\n'), advisory.warning], 'both kinds in one place, the rule first')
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

describe("the run's outcome with warnings", () => {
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
      message: '1 test passed with a warning, and this run is strict. Retest does not accept these tests as proof.\na.retest.ts:3 acts: R2 must-check',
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
  const record = await runSupportFiles(['must-check.retest.ts', 'claims-unjudged-pass.retest.ts'], { reporters, strict: false })
  const strict = await runSupportFiles(['must-check.retest.ts'])

  test('a test that only acts passes with the warning that it has no checks, at its own line', () => {
    const acted = testNamed(record.result, 'acts and checks nothing')
    assert.deepEqual([acted.status, acted.assertionCount, acted.ending?.kind], ['passed', 0, 'passed'])
    assert.equal(acted.failure, undefined, 'a passed test has no failure')
    assert.deepEqual(acted.warning, { rule: 'R2', reason: 'no_checks', message: noChecksWarning, location: { file: supportFile('must-check.retest.ts'), line: 3, column: 1 } })
  })

  test('a test whose only check is a value passes with the warning that nothing checked the page', () => {
    const valued = testNamed(record.result, 'checks only a value')
    assert.deepEqual([valued.status, valued.assertionCount, valued.failure, valued.warning?.reason, valued.warning?.message], ['passed', 1, undefined, 'page_not_checked', pageNotCheckedWarning])
    assert.deepEqual(eventsOfType(record.events, 'assertion.passed').filter((event) => event.testId === valued.testId).map((event) => event.judgedBy), ['child'])
  })

  test('a test with a check the runner judged on the page is a clean pass', () => {
    const checked = testNamed(record.result, 'checks the page')
    assert.deepEqual([checked.status, checked.failure, checked.warning, checked.assertionCount], ['passed', undefined, undefined, 2])
  })

  test('a test file that reports a pass the runner did not judge gets no clean pass, and its claimed count is not kept', () => {
    const claimed = testNamed(record.result, 'claims three checks the runner never saw')
    assert.deepEqual([claimed.status, claimed.assertionCount, claimed.failure, claimed.warning?.message], ['passed', 0, undefined, noChecksWarning])
    assert.deepEqual(eventsOfType(record.events, 'assertion.passed').filter((event) => event.testId === claimed.testId), [])
  })

  test('each test.finished event carries the warning its result does', () => {
    for (const finished of eventsOfType(record.events, 'test.finished')) {
      const result = record.result.files.flatMap((file) => file.tests).find((each) => each.attemptId === finished.attemptId)
      assert.deepEqual([finished.status, finished.failure, finished.warning], [result?.status, result?.failure, result?.warning])
    }
  })

  test('with strict: false, a run with warnings and no failure stays green, and counts its warned tests apart', () => {
    assert.deepEqual([record.result.exitCode, record.result.status, record.result.failure], [0, 'passed', undefined])
    assert.deepEqual(record.result.counts, { passed: 4, failed: 0, error: 0, notRun: 0, inconclusive: 0 })
    assert.match(human.text, /\n {2}Tests +1 passed · 3 passed with a warning\n/)
    assert.match(agent.text, /^retest: 1 passed, 3 passed with a warning \(4\) in .*, exit 0\n/)
  })

  test('the human report names each warning under its test, and words it once, in one block at the end', () => {
    assert.match(human.text, /\n {4}! acts and checks nothing {2}[^\n]+ {2}passed with a warning\n {6}Warning: R2 must-check\n {4}! checks only a value /)
    assert.match(human.text, /\n {4}✓ checks the page {2}[^\n]+\n/)
    assert.doesNotMatch(human.text, /checks the page {2}[^\n]*\n {6}Warning/, 'a clean pass has no warning under it')
    const end = human.text.slice(human.text.indexOf('\n  Warnings  '))
    assert.match(end, /^\n {2}Warnings {2}3 tests passed with a warning\. Retest does not accept these tests as proof\.\n/)
    assert.match(end, /\n {4}! tests\/support\/files\/must-check\.retest\.ts › checks only a value {2}tests\/support\/files\/must-check\.retest\.ts:8\n {6}Warning: R2 must-check\n {6}Nothing in this test checked the page\.\n/)
    assert.equal(human.text.slice(0, human.text.indexOf('\n  Warnings  ')).includes('No check ran in this test.'), false, 'the words come only at the end')
    assert.equal(end.includes('checks the page '), false, 'a clean pass is not listed')
  })

  test('the agent report says it once at the top, then each warning under its test', () => {
    assert.match(agent.text, /\nwarning: 3 tests passed with a warning\. Retest does not accept these tests as proof\.\n/)
    assert.match(agent.text, /\nwarn tests\/support\/files\/claims-unjudged-pass\.retest\.ts:\d+ claims three checks the runner never saw\n {2}Warning: R2 must-check\n {2}No check ran in this test\.\n/)
  })

  test('the HTML report shows warned tests under their own heading, never as clean passes', async () => {
    const page = await buildReport({ directory: record.folder, shown: 'run', source: 'result.json', result: record.result, events: record.events, warnings: [] })
    assert.match(page, /<h2 id="warnings">Warnings<\/h2><p>Retest does not accept these tests as proof\.<\/p>/)
    assert.equal(page.match(/<article class="test warned"/g)?.length, 3)
    assert.equal(page.match(/! Passed with a warning/g)?.length, 6, "in each warned test's heading and in the table")
    assert.match(page, /<span class="warning-name">Warning: R2 must-check<\/span>/)
    assert.match(page, /Tests<\/span> 1 passed · 3 passed with a warning/)
    const outcome = /<script type="application\/json" id="retest-outcome">([^<]*)<\/script>/.exec(page)?.[1]
    assert.ok(outcome !== undefined, 'the report has its outcome data')
    assert.match(outcome, /"warned":true,"warning":\{"rule":"R2","reason":"no_checks"\}/)
  })

  test('by default, the same tests stop the run with exit 2, and each keeps its pass', () => {
    assert.deepEqual([strict.result.exitCode, strict.result.status, strict.result.complete], [2, 'error', true])
    assert.deepEqual([strict.result.failure?.class, strict.result.failure?.details], ['no_assertions', { rule: 'R2', warned: 2 }])
    assert.deepEqual(strict.result.files.flatMap((file) => file.tests).map((each) => each.status), ['passed', 'passed', 'passed'])
  })
})

describe('a check of a value after a download reached the test checks the file the page gave', async () => {
  const record = await runSupportFiles(['must-check-download.retest.ts'], { fake: { receipt: 'Total: 12.00' }, strict: false })

  test('checks of the downloaded file make a clean pass', () => {
    const checked = testNamed(record.result, 'checks the downloaded file')
    assert.deepEqual([checked.status, checked.failure, checked.warning, checked.assertionCount], ['passed', undefined, undefined, 2])
  })

  test('a download with no check after it, or a check only before it, still checked nothing on the page', () => {
    assert.equal(testNamed(record.result, 'downloads a file and checks nothing after it').warning?.message, noChecksWarning)
    assert.equal(testNamed(record.result, 'checks a value only before the download').warning?.message, pageNotCheckedWarning)
  })
})

describe("a rule's warning and an advisory AI check's, in one place", () => {
  const advisory = 'The advisory AI check evaluation-1 failed: the judge found "dark" not met.'
  const tests = [
    passedTest('proves nothing', { warning: mustCheckWarning('no_checks', { file: 'a.retest.ts', line: 3, column: 1 }) }),
    passedTest('looks dark', { evaluations: [{ ...evaluationRecord('fail', 'advisory'), warning: advisory }] }),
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

  test("only a rule's warning stops a strict run", () => {
    const outcome = runOutcome({ stoppedBy: undefined, runFailures: [], outputFailures: [], files: result.files, strict: true })
    assert.deepEqual([outcome.exitCode, outcome.failure?.details], [2, { rule: 'R2', warned: 1 }])
    const advisoryOnly = runOf([passedTest('looks dark', { evaluations: [{ ...evaluationRecord('fail', 'advisory'), warning: advisory }] })])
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
    assert.equal(unprovenReason({ ...checks(1, [unmatched]), hostChecks: [hostCheckOf('passed')] }), undefined, "a host's passed check proves it")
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

describe('checks on a locator that matched nothing', async () => {
  const record = await runSupportFiles(['never-matched.retest.ts'], { strict: false })

  test('each pass on a locator no look of its attempt found is marked, and a pass on an element that is there is not', () => {
    assert.equal(record.result.status, 'passed')
    assert.deepEqual(
      eventsOfType(record.events, 'assertion.passed').map((event) => [event.matcher, event.locator, event.neverMatched ?? false]),
      [
        ['toBeHidden', { by: 'testId', value: 'missing' }, true],
        ['toHaveCount', { by: 'testId', value: 'missing' }, true],
        ['toBeHidden', { by: 'testId', value: 'hidden-note' }, false],
      ],
    )
  })

  test("a test whose every check of the page passed on a locator that matched nothing carries R2's warning, and one with a check that proved something does not", () => {
    const [misspelt, hidden] = record.result.files[0]?.tests ?? []
    assert.deepEqual([misspelt?.status, misspelt?.warning?.reason, misspelt?.warning?.details], ['passed', 'never_matched', { neverMatched: "getByTestId('missing')" }])
    assert.deepEqual([hidden?.status, hidden?.warning], ['passed', undefined])
  })

  test('the result counts them, and a result rebuilt from the events counts the same', () => {
    assert.equal(record.result.neverMatchedChecks, 2)
    assert.equal(record.written?.neverMatchedChecks, 2)
    assert.equal(rebuildResult(record.events).neverMatchedChecks, 2)
  })

  test('the human report says it in one line of its summary', () => {
    const stdout = capture()
    const reporter = createHumanReporter({ stdout, stderr: capture(), color: false, runFolder: record.folder })
    for (const event of record.events) reporter.onEvent(event)
    reporter.onRunEnd(record.result)
    const lines = stdout.text.split('\n').filter((line) => line.includes('No match'))
    assert.equal(lines.length, 1, stdout.text)
    assert.match(lines[0] ?? '', /^ {2}No match +2 checks passed with a locator that matched nothing in their test$/)
  })
})
