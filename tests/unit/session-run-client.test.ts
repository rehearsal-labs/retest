import type { TestContext } from 'node:test'
import type { ClientAnswer, StartHolder } from '../../src/session/client.ts'
import type { HolderPlace } from '../../src/session/place.ts'
import type { RunAnswer, SessionCall } from '../../src/session/wire.ts'
import type { RunHolder } from './session-run-fixtures.ts'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { describe, test } from 'node:test'
import { parse } from '../../src/protocol/schema.ts'
import { answerText } from '../../src/session/answer-text.ts'
import { SessionClient } from '../../src/session/client.ts'
import { fileCounter } from '../../src/session/holder-files.ts'
import { configOf, holderPlace } from '../../src/session/place.ts'
import { serveHolder } from '../../src/session/server.ts'
import { listAnswerSchema, refusedAs, runAnswerSchema } from '../../src/session/wire.ts'
import { lineOf, runFile, runHolder, runProject } from './session-run-fixtures.ts'

// The session client's run over a real socket (a named pipe on Windows), with holders served in this process and their
// runs on the fake browser: a run always gets a holder of its own, so a second run ends the holder that kept the first
// screen, closing it, and keeps its own; a second client sees the kept screen; and a holder another command started
// never runs this client's test.

type Project = { readonly configFile: string; readonly root: string; readonly place: HolderPlace; readonly holders: RunHolder[] }

function project(t: TestContext): Project {
  const made = runProject()
  const place = holderPlace(configOf(made.configFile).project)
  t.after(() => {
    for (const file of [place.record, place.ended, place.counter, place.log, place.lock]) rmSync(file, { force: true })
    rmSync(place.logs, { recursive: true, force: true })
  })
  return { ...made, place, holders: [] }
}

// Starts a holder in this process, as holder-main.ts does in its own, with the start mark the client gave it.
function startHere(t: TestContext, made: Project): StartHolder {
  return async ({ place, token }) => {
    const holder = runHolder({ root: made.root, configFile: made.configFile }, { starter: token, nextNumber: fileCounter(place.counter, () => undefined) })
    const served = await serveHolder(holder.holder, place)
    t.after(async () => {
      await holder.holder.stop('stopped')
      if (served.ok) await served.closed
    })
    if (!served.ok) {
      await holder.holder.stop('empty')
      return served.kind === 'lost' ? { kind: 'lost' } : { kind: 'failed', message: served.message }
    }
    made.holders.push(holder)
    return { kind: 'ready', pid: process.pid }
  }
}

const keptRun: SessionCall = { call: 'run', args: { file: runFile, line: lineOf("test('saves a draft'"), keep: 'on-failure' } }

function ran(answer: ClientAnswer): RunAnswer {
  assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
  const parsed = parse(runAnswerSchema, answer.answer)
  assert.ok(parsed.ok, parsed.ok ? '' : JSON.stringify(parsed.issues))
  return parsed.value
}

describe('a run through the session client', () => {
  test('two runs that keep their screen in a row: the second ends the holder of the first, closing its screen, and keeps its own', async (t) => {
    const made = project(t)
    const client = new SessionClient({ config: made.configFile, env: {}, start: startHere(t, made) })
    const first = await client.call(keptRun)
    assert.equal(first.lastHolder, undefined, 'no holder ran before the first run')
    assert.deepEqual(ran(first).screen, { kind: 'kept', session: 's1' })

    const other = new SessionClient({ config: made.configFile, env: {} })
    const seen = await other.call({ call: 'list', args: {} })
    assert.ok(seen.ok)
    const listed = parse(listAnswerSchema, seen.answer)
    assert.ok(listed.ok)
    assert.deepEqual(listed.value.sessions.map((session) => [session.id, session.kept?.file]), [['s1', runFile]], 'a second client sees the kept screen')

    const second = await client.call(keptRun)
    const answer = ran(second)
    assert.deepEqual(answer.screen, { kind: 'kept', session: 's2' })
    assert.equal(second.lastHolder?.kind, 'ended')
    assert.deepEqual(second.lastHolder?.kind === 'ended' ? second.lastHolder.sessions.map((session) => [session.id, session.ending]) : [], [['s1', 'stopped']])
    assert.equal(made.holders.length, 2, 'the second run got a holder of its own')
    assert.equal(made.holders[0]?.holder.ending, true, 'the first holder ended')
    assert.equal(made.holders[0]?.browsers.every((browser) => browser.closed), true, 'and closed the first screen')
    const shown = answerText(keptRun, second, Date.now())
    assert.equal(shown.exitCode, 1)
    assert.match(shown.text, /^FAIL saves a draft /)
    assert.match(shown.text, /\n {2}screen {3}kept open as session s2 +retest session look\nRetest closed s1 to start this run in a session holder of its own\.$/)

    const closed = await client.call({ call: 'close', args: {} })
    assert.ok(closed.ok, closed.ok ? '' : closed.failure.message)
    await made.holders[1]?.holder.ended
    assert.equal(made.holders[1]?.browsers.every((browser) => browser.closed), true, 'the close released the second screen')
  })

  test('a holder another command started is ended before the run, so the run never goes to it', async (t) => {
    const made = project(t)
    const opener = new SessionClient({ config: made.configFile, env: {}, start: startHere(t, made) })
    assert.ok((await opener.call({ call: 'open', args: {} })).ok)
    const runner = new SessionClient({ config: made.configFile, env: {}, start: startHere(t, made) })
    const answer = ran(await runner.call(keptRun))
    assert.equal(answer.screen.kind, 'kept')
    assert.equal(made.holders.length, 2)
    assert.equal(made.holders[0]?.holder.ending, true, "the opener's holder ended, closing its session")
    assert.deepEqual(made.holders[0]?.runs, [], 'and ran nothing')
    assert.deepEqual(answer.screen, { kind: 'kept', session: 's2' }, 'the new holder numbers on from the one before')
    const lost = await opener.call({ call: 'close', args: { session: 's1' } })
    assert.equal(lost.ok, false)
    assert.equal(lost.ok ? undefined : refusedAs(lost.failure), 'unknown-session', "the opener's session ended with the holder that held it")
  })
})
