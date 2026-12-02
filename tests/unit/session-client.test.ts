import type { TestContext } from 'node:test'
import type { Socket } from 'node:net'
import type { ClientAnswer, StartHolder } from '../../src/session/client.ts'
import type { HolderPlace } from '../../src/session/place.ts'
import type { FakeHolderOptions } from './session-fakes.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { describe, test } from 'node:test'
import { parse } from '../../src/protocol/schema.ts'
import { endingRecordMs, endWithinMs, SessionClient } from '../../src/session/client.ts'
import { configOf, holderPlace, listeningAddress, preparePlace } from '../../src/session/place.ts'
import { serveHolder } from '../../src/session/server.ts'
import { listAnswerSchema, openAnswerSchema, refusedAs } from '../../src/session/wire.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { fakeHolder, fakeProject } from './session-fakes.ts'

// The session client over a real socket (a named pipe on Windows), with holders served in this process over fake
// browsers: it starts a holder only for a call that needs one, reaches the same holder from a second client, says when
// the holder before died or ended, and never lets a second holder of the project listen.

// Above any process id a system hands out, so no process runs under it.
const deadPid = 2 ** 31 - 2

type Project = { configFile: string; place: HolderPlace; starts: string[] }

function project(t: TestContext): Project {
  const root = tempFolder('retest-session-client-')
  const configFile = fakeProject(root)
  const place = holderPlace(configOf(configFile).project)
  t.after(() => {
    for (const file of [place.record, place.ended, place.counter, place.log, place.lock]) rmSync(file, { force: true })
    rmSync(place.logs, { recursive: true, force: true })
  })
  return { configFile, place, starts: [] }
}

// Starts a holder in this process, as holder-main.ts does in its own, and records how each start went.
function startHere(t: TestContext, made: Project, options: FakeHolderOptions = {}): StartHolder {
  return async ({ place, token }) => {
    const { holder } = fakeHolder(place.project, { ...options, starter: token })
    const served = await serveHolder(holder, place)
    t.after(async () => {
      await holder.stop('stopped')
      if (!served.ok) return
      await served.closed
      for (const file of [place.ended, place.counter, place.log]) rmSync(file, { force: true })
    })
    if (!served.ok) {
      await holder.stop('empty')
      made.starts.push(served.kind)
      return served.kind === 'lost' ? { kind: 'lost' } : { kind: 'failed', message: served.message }
    }
    made.starts.push('ready')
    return { kind: 'ready', pid: process.pid }
  }
}

function client(t: TestContext, made: Project): SessionClient {
  return new SessionClient({ config: made.configFile, env: {}, start: startHere(t, made) })
}

function opened(answer: ClientAnswer): { id: string; secrets: string[]; withheld: string[] } {
  assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
  const parsed = parse(openAnswerSchema, answer.answer)
  assert.ok(parsed.ok)
  return { id: parsed.value.session.id, secrets: parsed.value.session.secrets, withheld: parsed.value.withheld }
}

function listed(answer: ClientAnswer): string[] {
  assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
  const parsed = parse(listAnswerSchema, answer.answer)
  assert.ok(parsed.ok)
  return parsed.value.sessions.map((session) => session.id)
}

function refusal(answer: ClientAnswer): string | undefined {
  assert.equal(answer.ok, false)
  return answer.ok ? undefined : refusedAs(answer.failure)
}

describe('the session client', () => {
  test('an open starts a holder when none answers, and a second client reaches the same one', async (t) => {
    const made = project(t)
    const first = client(t, made)
    const second = client(t, made)
    assert.deepEqual(opened(await first.call({ call: 'open', args: {} })), { id: 's1', secrets: ['password'], withheld: [] })
    assert.deepEqual(made.starts, ['ready'], 'the first open started one holder')
    assert.deepEqual(listed(await second.call({ call: 'list', args: {} })), ['s1'])
    assert.deepEqual(opened(await second.call({ call: 'open', args: {} })), { id: 's2', secrets: [], withheld: ['password'] }, 'a client that did not start the holder types no secret')
    assert.deepEqual(opened(await first.call({ call: 'open', args: {} })).secrets, ['password'], 'the client that started it keeps its mark')
    assert.deepEqual(made.starts, ['ready'], 'nothing else started a holder')
    for (const session of ['s1', 's2', 's3']) assert.ok((await second.call({ call: 'close', args: { session } })).ok)
  })

  test('list and close start nothing when no holder answers', async (t) => {
    const made = project(t)
    const nobody = new SessionClient({ config: made.configFile, env: {}, start: async () => assert.fail('nothing should start a holder') })
    const answer = await nobody.call({ call: 'list', args: {} })
    assert.deepEqual(answer, { ok: true, answer: { sessions: [], holder: null } })
    const closed = await nobody.call({ call: 'close', args: {} })
    assert.equal(refusal(closed), 'no-holder')
    assert.ok(!closed.ok)
    assert.equal(closed.failure.message, 'No session is open: no session holder runs for this project.')
  })

  test('a holder that died is named by every call, and the next open starts a fresh one', async (t) => {
    const made = project(t)
    writeFileSync(made.place.record, `${JSON.stringify({ pid: deadPid, startedAt: '2026-11-29T10:00:00.000Z', retest: '0.6.0', project: made.place.project, address: made.place.address })}\n`)
    const caller = client(t, made)
    const listing = await caller.call({ call: 'list', args: {} })
    assert.deepEqual(listing, { ok: true, answer: { sessions: [], holder: null }, lastHolder: { kind: 'died', pid: deadPid, startedAt: '2026-11-29T10:00:00.000Z' } })
    const closing = await caller.call({ call: 'close', args: { session: 's1' } })
    assert.equal(refusal(closing), 'holder-died')
    assert.ok(!closing.ok)
    assert.match(closing.failure.message, /^The session holder for this project died \(process \d+\), and its sessions and their browsers ended with it\./)
    const reopened = await caller.call({ call: 'open', args: {} })
    assert.deepEqual(reopened.lastHolder, { kind: 'died', pid: deadPid, startedAt: '2026-11-29T10:00:00.000Z' })
    assert.equal(opened(reopened).id, 's1')
    assert.deepEqual(made.starts, ['ready'])
    const now = await caller.call({ call: 'list', args: {} })
    assert.equal(now.lastHolder, undefined, 'a running holder answers for itself')
    assert.ok((await caller.call({ call: 'close', args: {} })).ok)
  })

  test('after a holder ended on its own, a call naming one of its sessions says how that session ended', async (t) => {
    const made = project(t)
    const caller = client(t, made)
    opened(await caller.call({ call: 'open', args: {} }))
    assert.ok((await caller.call({ call: 'close', args: {} })).ok)
    await waitForEnding(made.place)
    const listing = await caller.call({ call: 'list', args: {} })
    assert.ok(listing.ok)
    assert.equal(listing.lastHolder?.kind, 'ended')
    assert.deepEqual(listing.lastHolder?.kind === 'ended' ? [listing.lastHolder.why, listing.lastHolder.sessions] : [], ['last-session-ended', [{ id: 's1', app: 'web', ending: 'ended' }]])
    const closing = await caller.call({ call: 'close', args: { session: 's1' } })
    assert.equal(refusal(closing), 'session-ended')
  })

  test('a call right after a holder began to end waits for it to leave, and never reads it as one that died', async (t) => {
    const made = project(t)
    const caller = client(t, made)
    // A holder that is ending: it no longer listens, its record names a process that runs and says it began to end, and
    // a moment later it writes how it ended and removes its record.
    const ending = (): void => {
      writeFileSync(made.place.record, `${JSON.stringify({ pid: process.pid, startedAt: '2026-11-30T10:00:00.000Z', retest: '0.6.0', project: made.place.project, address: made.place.address, endingAt: new Date().toISOString() })}\n`)
      const leaves = setTimeout(() => {
        writeFileSync(made.place.ended, `${JSON.stringify({ kind: 'ended', endedAt: '2026-11-30T10:00:01.000Z', why: 'last-session-ended', sessions: [{ id: 's1', app: 'web', ending: 'ended' }] })}\n`)
        rmSync(made.place.record, { force: true })
      }, 300)
      t.after(() => clearTimeout(leaves))
    }
    ending()
    const listing = await caller.call({ call: 'list', args: {} })
    assert.ok(listing.ok)
    assert.equal(listing.lastHolder?.kind, 'ended', 'the list waited for the holder to leave, and says it ended')
    ending()
    const reopened = await caller.call({ call: 'open', args: {} })
    assert.notEqual(reopened.lastHolder?.kind, 'died', 'an open right after the last session closed does not say the holder died')
    assert.equal(opened(reopened).id, 's1')
    assert.deepEqual(made.starts, ['ready'], 'one holder started, once the ending one had left')
    assert.ok((await caller.call({ call: 'close', args: {} })).ok)
  })

  test("a dead holder's record whose process id another process has now is no reason to wait: the next call starts at once", async (t) => {
    const made = project(t)
    const caller = client(t, made)
    // The process this test runs in has the record's id: a holder that died, its id since given to something else. A
    // record that says the holder began to end longer ago than a holder takes to end is the same.
    const records = [{}, { endingAt: new Date(Date.now() - endingRecordMs - 1000).toISOString() }]
    for (const extra of records) {
      writeFileSync(made.place.record, `${JSON.stringify({ pid: process.pid, startedAt: '2026-11-30T10:00:00.000Z', retest: '0.6.0', project: made.place.project, address: made.place.address, ...extra })}\n`)
      const started = performance.now()
      const listing = await caller.call({ call: 'list', args: {} })
      assert.ok(performance.now() - started < endWithinMs / 2, `the list answered at once, in ${Math.round(performance.now() - started)} ms`)
      assert.deepEqual(listing.lastHolder, { kind: 'died', pid: process.pid, startedAt: '2026-11-30T10:00:00.000Z' })
      const reopened = await caller.call({ call: 'open', args: {} })
      assert.match(opened(reopened).id, /^s\d+$/, 'an open starts a holder of its own at once')
      assert.ok((await caller.call({ call: 'close', args: {} })).ok)
      await waitForEnding(made.place)
    }
  })

  test('a holder still closing a browser past the time its first mark names is waited for and refused, never run beside, until it has ended', { timeout: 120_000 }, async (t) => {
    const made = project(t)
    const launch = Promise.withResolvers<void>()
    t.after(() => launch.resolve())
    // The holder's one browser never finishes starting, so its end waits for that launch, as a slow first launch does.
    const opener = new SessionClient({ config: made.configFile, env: {}, start: startHere(t, made, { launchAfter: launch.promise }) })
    const opening = opener.call({ call: 'open', args: {} })
    const listened = performance.now() + 10_000
    while (!existsSync(made.place.record)) {
      if (performance.now() > listened) assert.fail('the holder did not start listening')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    // A run's client ends the holder. The holder closes its browsers before it answers, so the answer never comes in time.
    const runner = new SessionClient({ config: made.configFile, env: {}, answerWithinMs: 500, start: async () => assert.fail('no holder starts beside one that is ending') })
    const began = performance.now()
    for (const attempt of ['first', 'second']) {
      const ended = await runner.endForRun()
      assert.ok(!ended.ok, `the ${attempt} run went on beside a holder that is still ending`)
      assert.equal(refusedAs(ended.failure), 'holder-busy')
      assert.match(ended.failure.message, /^The session holder for this project \(process \d+\) is still closing its browsers and app servers after 10000 ms, so Retest started nothing\. Run again once it has ended, or stop it with (?:kill -9|taskkill \/PID) \d+(?: \/F)?\. Its log is /)
    }
    assert.ok(performance.now() - began > endingRecordMs, 'the second refusal came after the time one mark names, which only a renewed mark covers')
    launch.resolve()
    await opening
    await waitForEnding(made.place)
    assert.deepEqual(await runner.endForRun(), { ok: true }, 'once the holder has ended, the run goes on at once')
  })

  test('a holder that takes calls and answers none holds the project: a run waits, says how to stop it, and goes on once nothing takes the call', { timeout: 60_000 }, async (t) => {
    const made = project(t)
    assert.equal(preparePlace(made.place), undefined)
    // A holder whose event loop is blocked: its socket takes each connection, and no answer comes.
    const sockets: Socket[] = []
    const silent = createServer((socket) => void sockets.push(socket))
    const address = listeningAddress(made.place)
    silent.listen(address)
    await once(silent, 'listening')
    const closeSilent = async (): Promise<void> => {
      for (const socket of sockets) socket.destroy()
      if (!silent.listening) return
      const closed = once(silent, 'close')
      silent.close()
      await closed
    }
    t.after(closeSilent)
    writeFileSync(made.place.record, `${JSON.stringify({ pid: process.pid, startedAt: '2026-12-02T10:00:00.000Z', retest: '0.6.0', project: made.place.project, address })}\n`)
    const runner = new SessionClient({ config: made.configFile, env: {}, answerWithinMs: 500, start: async () => assert.fail('no holder starts beside one that still listens') })
    const ended = await runner.endForRun()
    assert.ok(!ended.ok, 'the run went on beside a holder that still takes calls')
    assert.equal(refusedAs(ended.failure), 'holder-busy')
    assert.match(ended.failure.message, /^The session holder for this project \(process \d+\) takes calls and answers none, so Retest started nothing\. Stop it with (?:kill -9|taskkill \/PID) \d+(?: \/F)?, then run again\. Its log is /)
    await closeSilent()
    const started = performance.now()
    assert.deepEqual(await runner.endForRun(), { ok: true }, 'once nothing takes the call, the holder is gone, whatever process has its id')
    assert.ok(performance.now() - started < endWithinMs / 2, 'and the run goes on at once')
  })

  test('two clients that start at once share one holder, and the second holder never listens', async (t) => {
    const made = project(t)
    const [first, second] = await Promise.all([client(t, made).call({ call: 'open', args: {} }), client(t, made).call({ call: 'open', args: {} })])
    assert.deepEqual([opened(first).id, opened(second).id].sort(), ['s1', 's2'])
    assert.deepEqual([...made.starts].sort(), ['lost', 'ready'], 'one holder started, and the other found it and ended')
    const caller = client(t, made)
    assert.deepEqual(listed(await caller.call({ call: 'list', args: {} })).sort(), ['s1', 's2'])
    for (const session of ['s1', 's2']) assert.ok((await caller.call({ call: 'close', args: { session } })).ok)
  })

  test('a config that is not there is refused by name before anything is reached', async () => {
    const answer = await new SessionClient({ config: '/no/such/retest.config.ts', env: {}, start: async () => assert.fail('nothing starts') }).call({ call: 'list', args: {} })
    assert.equal(refusal(answer), 'bad-request')
  })
})

// The holder writes how it ended once its last connection has closed, a moment after the close that ended it.
async function waitForEnding(place: HolderPlace): Promise<void> {
  const { readLastHolder } = await import('../../src/session/holder-files.ts')
  const deadline = performance.now() + 5000
  while (readLastHolder(place)?.kind !== 'ended') {
    if (performance.now() > deadline) assert.fail('the holder did not write how it ended within 5000 ms')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
