import type { TestContext } from 'node:test'
import type { HolderEnding, SessionHolder } from '../../src/session/holder.ts'
import type { CallAnswer, RunAnswer, RunArgs, SessionCall, SessionRequest } from '../../src/session/wire.ts'
import type { RunHolder, RunHolderOptions, RunProject } from './session-run-fixtures.ts'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, test } from 'node:test'
import { parse } from '../../src/protocol/schema.ts'
import { holderSessionLimit } from '../../src/session/holder.ts'
import { answerText } from '../../src/session/answer-text.ts'
import { traceOfFolder } from '../../src/session/run-call.ts'
import { closeAnswerSchema, endAnswerSchema, listAnswerSchema, refusedAs, runAnswerSchema, traceAnswerSchema, wireName, wireVersion } from '../../src/session/wire.ts'
import { retestVersion } from '../../src/version.ts'
import { lineOf, runFile, runHolder, runProject } from './session-run-fixtures.ts'

// The run call in the session holder, its runs real runs of Retest's runner on the fake browser: a test that fails
// keeps its screen as a session, which list shows and close releases; a test that passes keeps nothing and the holder
// ends; only the command that started the holder may run; a kept screen counts against the session limit; and an end
// closes everything. tests/unit/session-run-client.test.ts reaches it over a socket, and
// tests/integration/door-sample-keep.test.ts with real Chrome in separate processes.

type Made = RunHolder & { readonly project: RunProject }

function made(t: TestContext, options: RunHolderOptions = {}): Made {
  const project = runProject()
  const holder = runHolder(project, options)
  t.after(() => holder.holder.stop('stopped'))
  return { ...holder, project }
}

function ask(made: Made, call: SessionCall, options: { starter?: boolean; signal?: AbortSignal } = {}): Promise<CallAnswer> {
  const starter = options.starter === false ? {} : { starter: 'start-mark' }
  const sent: SessionRequest = { wire: wireName, version: wireVersion, id: 'c-1', retest: retestVersion, config: made.project.configFile, ...starter, ...call }
  return made.holder.answer(sent, options.signal)
}

function runArgs(test: string): RunArgs {
  return { file: runFile, line: lineOf(`test('${test}'`), keep: 'on-failure' }
}

async function run(made: Made, test: string, options: { starter?: boolean; signal?: AbortSignal } = {}): Promise<RunAnswer> {
  const answer = await ask(made, { call: 'run', args: runArgs(test) }, options)
  assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
  const parsed = parse(runAnswerSchema, answer.answer)
  assert.ok(parsed.ok, parsed.ok ? '' : JSON.stringify(parsed.issues))
  return parsed.value
}

function refused(answer: CallAnswer): { refused: string | undefined; message: string; details: Record<string, unknown> } {
  assert.equal(answer.ok, false, 'the call was refused')
  if (answer.ok) throw new Error('unreachable')
  return { refused: refusedAs(answer.failure), message: answer.failure.message, details: answer.failure.details ?? {} }
}

async function endedWithin(holder: SessionHolder, timeoutMs: number): Promise<HolderEnding> {
  const timedOut = sleep(timeoutMs).then(() => assert.fail(`the holder did not end within ${timeoutMs} ms`))
  return Promise.race([holder.ended, timedOut])
}

describe('the run call', () => {
  test('a test that fails keeps its screen as a session, which list shows with its app and address, and close releases', async (t) => {
    const holder = made(t)
    const answer = await run(holder, 'saves a draft')
    assert.equal(answer.exitCode, 1, 'the exit code is the run\'s own')
    assert.deepEqual(answer.screen, { kind: 'kept', session: 's1' })
    assert.equal(answer.trace?.line, lineOf("toHaveText('Release checklist')"))
    assert.equal(answer.trace?.failure.saw, '"Draft"')
    assert.match(answer.report, /^retest: 1 failed \(1\)/, 'the report is the agent report a run prints')
    assert.equal(answer.keepRun, undefined, 'a run that asked to keep its screen is offered no call to keep it')
    assert.deepEqual([answer.session?.id, answer.session?.app, answer.session?.address, answer.session?.kept?.file], ['s1', 'web', 'http://127.0.0.1:4173/', runFile])
    assert.equal(answer.runFolder.startsWith(holder.project.root), true, 'the run folder is in the project')

    const listed = await ask(holder, { call: 'list', args: {} })
    assert.ok(listed.ok)
    const sessions = parse(listAnswerSchema, listed.answer)
    assert.ok(sessions.ok)
    assert.deepEqual(sessions.value.sessions.map((session) => [session.id, session.app, session.address, session.kept?.line]), [['s1', 'web', 'http://127.0.0.1:4173/', answer.trace?.line]])
    assert.equal(sessions.value.holder?.sessions, 1)
    const [browser] = holder.browsers
    assert.equal(browser?.closed, false, 'the kept screen\'s browser is open')

    const closed = await ask(holder, { call: 'close', args: {} })
    assert.ok(closed.ok)
    assert.deepEqual(parse(closeAnswerSchema, closed.answer), { ok: true, value: { session: { id: 's1', ending: 'ended' }, holderEnding: true } })
    assert.equal(browser?.closed, true, 'close released the held page and closed its browser')
    const ending = await endedWithin(holder.holder, 5000)
    assert.deepEqual([ending.why, ending.sessions], ['last-session-ended', [{ id: 's1', app: 'web', ending: 'ended' }]])
  })

  test('a test that passes keeps nothing, says so, and the holder ends once the run has answered', async (t) => {
    const holder = made(t)
    const answer = await run(holder, 'shows the save button')
    assert.deepEqual([answer.exitCode, answer.trace, answer.session], [0, null, null])
    assert.deepEqual(answer.screen, { kind: 'not-kept', reason: 'The test passed, so no page was kept.' })
    assert.match(answer.report, /^retest: 1 passed \(1\)/)
    const ending = await endedWithin(holder.holder, 5000)
    assert.equal(ending.why, 'empty')
    assert.equal(holder.browsers.every((browser) => browser.closed), true, 'the run closed its browser')
  })

  test('a run that did not ask to keep its screen ends with the run call that keeps the first failed screen', async (t) => {
    const holder = made(t)
    const call: SessionCall = { call: 'run', args: { file: runFile, strict: true } }
    const answer = await ask(holder, call)
    assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
    const parsed = parse(runAnswerSchema, answer.answer)
    assert.ok(parsed.ok, parsed.ok ? '' : JSON.stringify(parsed.issues))
    assert.deepEqual(parsed.value.screen, { kind: 'not-kept', reason: 'The run was not asked to keep its screen.' })
    const line = lineOf("test('saves a draft'")
    assert.deepEqual(parsed.value.keepRun, { file: runFile, line, strict: true, keep: 'on-failure' }, 'the first test that failed, with the strict the call gave')
    const words = answerText(call, answer, Date.now())
    assert.ok(words.ok)
    assert.deepEqual(words.text.split('\n').slice(-2), [
      `next: run {"file":"${runFile}","line":${line},"strict":true,"keep":"on-failure"}`,
      '      keeps the first of 2 failing screens open, to look at and try a line on',
    ])
    const ending = await endedWithin(holder.holder, 5000)
    assert.equal(ending.why, 'empty', 'the run kept nothing, so the holder ends')
  })

  test('only the command that started the holder may run, since the run types the secrets of its environment', async (t) => {
    const holder = made(t)
    const answer = refused(await ask(holder, { call: 'run', args: runArgs('saves a draft') }, { starter: false }))
    assert.equal(answer.refused, 'not-starter')
    assert.deepEqual(holder.runs, [], 'nothing ran')
  })

  test("the run's file and line are checked as retest run checks them, before anything runs", async (t) => {
    const holder = made(t)
    // An open session keeps the holder from ending after the first refusal.
    assert.ok((await ask(holder, { call: 'open', args: {} })).ok)
    const missing = refused(await ask(holder, { call: 'run', args: { file: 'tests/missing.retest.ts', line: 3, keep: 'on-failure' } }))
    assert.equal(missing.refused, 'bad-run')
    assert.match(missing.message, /tests\/missing\.retest\.ts does not exist\./)
    const target = refused(await ask(holder, { call: 'run', args: { ...runArgs('saves a draft'), targets: ['web=beta'] } }))
    assert.equal(target.refused, 'bad-run')
    assert.match(target.message, /web has no target beta/)
    assert.deepEqual(holder.runs, [])
  })

  test('a kept screen counts against the session limit, as an opened session does', async (t) => {
    const holder = made(t)
    await run(holder, 'saves a draft')
    for (let opened = 1; opened < holderSessionLimit; opened += 1) assert.ok((await ask(holder, { call: 'open', args: {} })).ok)
    const full = refused(await ask(holder, { call: 'open', args: {} }))
    assert.deepEqual([full.refused, full.details['limit']], ['too-many-sessions', holderSessionLimit])
    assert.match(full.message, /s1, s2, s3, s4|s2, s3, s4, s1/)
  })

  test('end closes the kept screen and every opened session, answers how each ended, and the holder ends', async (t) => {
    const holder = made(t)
    await run(holder, 'saves a draft')
    assert.ok((await ask(holder, { call: 'open', args: {} })).ok)
    const ended = await ask(holder, { call: 'end', args: {} })
    assert.ok(ended.ok)
    const read = parse(endAnswerSchema, ended.answer)
    assert.ok(read.ok)
    assert.equal(read.value.pid, process.pid)
    assert.deepEqual(read.value.sessions.map((session) => [session.id, session.ending]).sort(), [['s1', 'stopped'], ['s2', 'stopped']])
    assert.equal(holder.browsers.every((browser) => browser.closed), true, 'the kept screen\'s browser is closed')
    assert.equal(holder.holder.ending, true)
  })

  // Review finding 15: the way back to a run whose answer never came.
  test('a look with trace gives the short trace of the run that kept the screen again; an opened session has none', async (t) => {
    const holder = made(t)
    const ran = await run(holder, 'saves a draft')
    const again = await ask(holder, { call: 'look', args: { trace: true } })
    assert.ok(again.ok, again.ok ? '' : again.failure.message)
    const read = parse(traceAnswerSchema, again.answer)
    assert.ok(read.ok)
    assert.deepEqual([read.value.trace, read.value.screen], [ran.trace, { kind: 'kept', session: 's1' }])
    const words = answerText({ call: 'look', args: { trace: true } }, again, Date.now())
    assert.ok(words.ok)
    assert.match(words.text, /^FAIL saves a draft /)
    assert.match(words.text, /\n {2}screen {3}kept open as session s1 +next: look s1$/)
    assert.ok((await ask(holder, { call: 'open', args: {} })).ok)
    const none = refused(await ask(holder, { call: 'look', args: { session: 's2', trace: true } }))
    assert.equal(none.refused, 'no-trace')
    assert.match(none.message, /^Session s2 was opened, not kept by a run, so it has no trace\./)
  })

  // Review finding 10: a second run never stops one that is going, and close is the way out.
  test('a second run while one is going is refused with a sentence, and close with no session open stops the run', async (t) => {
    // The first run's click waits until the test lets it go.
    const gate: { holding: boolean; release?: () => void } = { holding: true }
    const holdAnswer = (command: { kind: string }): Promise<void> => (gate.holding && command.kind === 'click' ? new Promise<void>((resolve) => void (gate.release = resolve)) : Promise.resolve())
    const holder = made(t, { fake: { holdAnswer } })
    const first = ask(holder, { call: 'run', args: runArgs('saves a draft') })
    while (gate.release === undefined) await sleep(10) // the run's click is held from here
    const second = refused(await ask(holder, { call: 'end', args: {} }))
    assert.deepEqual([second.refused, second.details['running']], ['run-in-progress', 'run'])
    assert.match(second.message, /^A run of tests\/tasks\.retest\.ts:\d+ is still going in this project's session holder, so Retest started nothing\. Wait for it to end, or stop it with close, then run again\.$/)
    const closing = ask(holder, { call: 'close', args: {} })
    // The close has stopped the run; the held click may answer now, as a browser's would.
    gate.holding = false
    gate.release()
    const closed = await closing
    assert.ok(closed.ok, closed.ok ? '' : closed.failure.message)
    assert.deepEqual(parse(closeAnswerSchema, closed.answer), { ok: true, value: { stoppedRun: `${runFile}:${lineOf("test('saves a draft'")}`, holderEnding: true } })
    const answer = await first
    assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
    const ran = parse(runAnswerSchema, answer.answer)
    assert.ok(ran.ok)
    assert.notEqual(ran.value.exitCode, 0)
    assert.equal(ran.value.screen.kind, 'not-kept', 'the stopped run wrote its result and kept nothing')
  })

  test('a look with trace gives the run\'s trace again from its folder, and names the kept screen while it is open', async (t) => {
    const holder = made(t)
    const answer = await run(holder, 'saves a draft')
    const again = await ask(holder, { call: 'look', args: { session: 's1', trace: true } })
    assert.ok(again.ok)
    const read = parse(traceAnswerSchema, again.answer)
    assert.ok(read.ok)
    assert.deepEqual([read.value.exitCode, read.value.screen], [1, { kind: 'kept', session: 's1' }])
    assert.deepEqual(read.value.trace, answer.trace, 'the same trace, read from the run folder')
    const closed = traceOfFolder({ run: answer.runFolder }, holder.project.root, () => undefined)
    assert.ok(closed.ok)
    const after = parse(traceAnswerSchema, closed.answer)
    assert.ok(after.ok)
    assert.deepEqual(after.value.screen, { kind: 'not-kept', reason: 'No session holds its screen now.' })
    const none = refused(traceOfFolder({ run: 'nowhere' }, holder.project.root, () => undefined))
    assert.equal(none.refused, 'no-run')
  })

  test('a caller that went away stops the run, nothing is kept, and the holder ends with no session', async (t) => {
    const holder = made(t)
    const gone = new AbortController()
    gone.abort()
    const answer = await run(holder, 'saves a draft', { signal: gone.signal })
    assert.deepEqual([answer.session, answer.screen.kind], [null, 'not-kept'])
    const ending = await endedWithin(holder.holder, 5000)
    assert.deepEqual(ending.sessions, [])
  })
})
