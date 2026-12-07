import type { Socket } from 'node:net'
import type { TestContext } from 'node:test'
import type { LoadedWebTarget } from '../../src/config/loaded.ts'
import type { TreeReading, TreeRequest } from '../../src/driver/playwright/tree.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { ClientAnswer, StartHolder } from '../../src/session/client.ts'
import type { HolderEnding, SessionHolder } from '../../src/session/holder.ts'
import type { HolderPlace } from '../../src/session/place.ts'
import type { CallAnswer, ListAnswer, OpenAnswer, SessionCall, SessionRequest, TryAnswer } from '../../src/session/wire.ts'
import type { FakeBrowser, FakeOptions } from '../support/fake-browser.ts'
import type { FakeHolderOptions } from './session-fakes.ts'
import type { RunHolder, RunProject } from './session-run-fixtures.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { configFileName } from '../../src/config/load.ts'
import { declareDriver } from '../../src/driver/capabilities.ts'
import { playwrightExecutable } from '../../src/driver/playwright/index.ts'
import { parse } from '../../src/protocol/schema.ts'
import { answerText } from '../../src/session/answer-text.ts'
import { endingRecordMs, endWithinMs, SessionClient } from '../../src/session/client.ts'
import { endingHolder, markEnding, readLastHolder, removeEndedLogs } from '../../src/session/holder-files.ts'
import { holderSessionLimit } from '../../src/session/holder.ts'
import { checkPlace, configOf, currentAddress, holderPlace, listeningAddress, preparePlace } from '../../src/session/place.ts'
import { serveHolder } from '../../src/session/server.ts'
import { readHolderSettings } from '../../src/session/settings.ts'
import { findWebTarget } from '../../src/session/targets.ts'
import { closeAnswerSchema, listAnswerSchema, longestMessage, lookAnswerSchema, openAnswerSchema, readReply, readRequest, refusedAs, tryAnswerSchema, wireName, wireVersion, writeReply, writeRequest } from '../../src/session/wire.ts'
import { retestVersion } from '../../src/version.ts'
import { fakeBrowserCapabilities } from '../support/fake-browser.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { fakeBaseUrl, fakeHolder, fakePassword, fakeProject } from './session-fakes.ts'
import { lineOf, runConfig, runFile, runHolder, runProject } from './session-run-fixtures.ts'

describe('session holder', () => {
  const password = fakePassword
  const baseUrl = fakeBaseUrl

  type MadeHolder = { holder: SessionHolder; fake: ReturnType<typeof fakeHolder>['fake']; configFile: string; root: string }

  type HolderRequest = { starter?: boolean; config?: string; retest?: string }

  function makeHolder(t: TestContext, options: FakeHolderOptions = {}): MadeHolder {
    const root = tempFolder('retest-session-holder-')
    const configFile = fakeProject(root)
    const { holder, fake } = fakeHolder(root, options)
    t.after(() => holder.stop('stopped'))
    return { holder, fake, configFile, root }
  }

  function ask(made: MadeHolder, call: SessionCall, request: HolderRequest = {}): Promise<CallAnswer> {
    const starter = request.starter === false ? {} : { starter: 'start-mark' }
    const sent: SessionRequest = { wire: wireName, version: wireVersion, id: 'c-1', retest: request.retest ?? retestVersion, config: request.config ?? made.configFile, ...starter, ...call }
    return made.holder.answer(sent)
  }

  async function open(made: MadeHolder, args: { app?: string } = {}, request: HolderRequest = {}): Promise<OpenAnswer> {
    const answer = await ask(made, { call: 'open', args }, request)
    assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
    const parsed = parse(openAnswerSchema, answer.answer)
    assert.ok(parsed.ok, parsed.ok ? '' : JSON.stringify(parsed.issues))
    return parsed.value
  }

  async function tryLine(made: MadeHolder, session: string, line: string): Promise<TryAnswer> {
    const answer = await ask(made, { call: 'try', args: { session, line } })
    assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
    const parsed = parse(tryAnswerSchema, answer.answer)
    assert.ok(parsed.ok, parsed.ok ? '' : JSON.stringify(parsed.issues))
    return parsed.value
  }

  async function list(made: MadeHolder): Promise<ListAnswer> {
    const answer = await ask(made, { call: 'list', args: {} })
    assert.ok(answer.ok)
    const parsed = parse(listAnswerSchema, answer.answer)
    assert.ok(parsed.ok)
    return parsed.value
  }

  function refused(answer: CallAnswer): { class: string; refused: string | undefined; details: Record<string, unknown>; message: string } {
    assert.equal(answer.ok, false, 'the call was refused')
    if (answer.ok) throw new Error('unreachable')
    return { class: answer.failure.class, refused: refusedAs(answer.failure), details: answer.failure.details ?? {}, message: answer.failure.message }
  }

  async function endedWithin(holder: SessionHolder, timeoutMs: number): Promise<HolderEnding> {
    const timedOut = sleep(timeoutMs).then(() => assert.fail(`the holder did not end within ${timeoutMs} ms`))
    return Promise.race([holder.ended, timedOut])
  }

  async function waitFor(what: string, condition: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
    const deadline = performance.now() + timeoutMs
    while (!(await condition())) {
      if (performance.now() > deadline) assert.fail(`${what} within ${timeoutMs} ms`)
      await sleep(10)
    }
  }

  describe('the session holder', () => {
    test('open answers the session, list shows it, and close closes it and ends the holder with its browser', async (t) => {
      const made = makeHolder(t)
      const opened = await open(made)
      assert.equal(opened.session.id, 's1')
      assert.deepEqual([opened.session.app, opened.session.target, opened.session.engine, opened.session.baseUrl], ['web', 'chromium', 'chromium', baseUrl])
      assert.deepEqual(opened.session.browser, { product: 'FakeBrowser', version: '1.0', processIds: [made.fake.browsers[0]?.pid] })
      assert.equal(opened.session.address, null, 'a new page has no address yet')
      assert.equal(opened.holder.config, made.configFile)
      assert.equal(opened.holder.sessions, 1)
      const listed = await list(made)
      assert.deepEqual(listed.sessions.map((session) => session.id), ['s1'])
      const closed = await ask(made, { call: 'close', args: {} })
      assert.ok(closed.ok)
      assert.deepEqual(parse(closeAnswerSchema, closed.answer), { ok: true, value: { session: { id: 's1', ending: 'ended' }, holderEnding: true } })
      const ending = await endedWithin(made.holder, 5000)
      assert.equal(ending.why, 'last-session-ended')
      assert.deepEqual(ending.sessions, [{ id: 's1', app: 'web', ending: 'ended' }])
      assert.equal(made.fake.browsers[0]?.pages[0]?.disposed, true, 'the context was closed')
      assert.equal(made.fake.browsers[0]?.closed, true, 'the browser was closed')
    })

    test("only the call that started the holder types the config's secrets; another call's session types none and says which", async (t) => {
      const made = makeHolder(t)
      const starters = await open(made)
      const others = await open(made, {}, { starter: false })
      assert.deepEqual([starters.session.secrets, starters.withheld], [['password'], []])
      assert.deepEqual([others.session.secrets, others.withheld], [[], ['password']])
      for (const session of [starters.session.id, others.session.id]) assert.equal((await tryLine(made, session, "await page.goto('/')")).status, 'passed')
      for (const page of made.fake.browsers[0]?.pages ?? []) page.show([{ testId: 'password', text: '' }])
      const typed = await tryLine(made, starters.session.id, "await page.getByTestId('password').fill(secret('password'))")
      const withheld = await tryLine(made, others.session.id, "await page.getByTestId('password').fill(secret('password'))")
      assert.deepEqual([typed.status, typed.steps.map((step) => step.label)], ['passed', ['fill testId "password" with secret password']])
      assert.equal(withheld.status, 'failed')
      assert.match(withheld.failure?.message ?? '', /this session types no secret, since the command that opened it did not start the session holder\./)
      assert.deepEqual(made.fake.browsers[0]?.pages.map((page) => page.typed.map((each) => each.value)), [[password], []], 'only the starter typed, and the value came from its environment')
      const look = await ask(made, { call: 'look', args: { session: starters.session.id } })
      assert.ok(look.ok && parse(lookAnswerSchema, look.answer).ok, 'a look at an opened session reads its page')
      const [answer] = [starters, others, typed, withheld, look].map((each) => JSON.stringify(each)).filter((text) => text.includes(password))
      assert.equal(answer, undefined, 'no answer holds the value')
    })

    test('a secret the environment does not hold fails the open as retest run fails its setup', async (t) => {
      const made = makeHolder(t, { env: {} })
      const answer = refused(await ask(made, { call: 'open', args: {} }))
      assert.equal(answer.class, 'setup_failed')
      assert.match(answer.message, /The secret "password" reads TEST_PASSWORD, which is not set\./)
    })

    test('a config that changed since the holder read it, or another config, refuses a new open by name; close still works', async (t) => {
      const made = makeHolder(t)
      await open(made)
      const other = refused(await ask(made, { call: 'open', args: {} }, { config: join(made.root, 'other.config.ts') }))
      assert.deepEqual([other.refused, other.details['config']], ['other-config', made.configFile])
      writeFileSync(made.configFile, 'export default { apps: {} }\n')
      const changed = refused(await ask(made, { call: 'open', args: {} }))
      assert.equal(changed.refused, 'config-changed')
      assert.match(changed.message, /changed since the session holder read it to open s1\. Close the sessions it holds, and the next open reads the config again\./)
      assert.ok((await ask(made, { call: 'close', args: { session: 's1' } })).ok)
    })

    test('a call that names no session among several, one that never was, or one that ended is refused by name', async (t) => {
      const made = makeHolder(t)
      await open(made)
      await open(made, { app: 'admin' })
      assert.equal(refused(await ask(made, { call: 'close', args: {} })).refused, 'which-session')
      const unknown = refused(await ask(made, { call: 'close', args: { session: 's9' } }))
      assert.deepEqual([unknown.refused, unknown.message], ['unknown-session', 'There is no session s9. Open now: s1, s2.'])
      assert.ok((await ask(made, { call: 'close', args: { session: 's1' } })).ok)
      const ended = refused(await ask(made, { call: 'close', args: { session: 's1' } }))
      assert.deepEqual([ended.class, ended.refused, ended.details['ended'], ended.message], ['usage', 'session-ended', 'ended', 'Session s1 has ended: it was closed.'])
    })

    test('a session whose browser was lost says so by name, and the other sessions stay open', async (t) => {
      const made = makeHolder(t)
      await open(made)
      await open(made, { app: 'admin' })
      assert.equal(made.fake.browsers.length, 2, 'each app target has a browser of its own')
      made.fake.browsers[0]?.disconnect('The browser crashed.')
      await waitFor('the lost session left the list', async () => (await list(made)).sessions.length === 1)
      assert.deepEqual((await list(made)).sessions.map((session) => session.id), ['s2'])
      const lost = refused(await ask(made, { call: 'close', args: { session: 's1' } }))
      assert.deepEqual([lost.class, lost.refused, lost.details['ended'], lost.message], ['session_lost', 'session-ended', 'lost', 'Session s1 has ended: its browser was lost.'])
    })

    test('a session runs one call at a time: a second call while one runs gets concurrent_commands, and close still closes', async (t) => {
      const made = makeHolder(t)
      await open(made)
      const first = tryLine(made, 's1', 'await new Promise((resolve) => setTimeout(resolve, 1500))')
      await sleep(300)
      const second = refused(await ask(made, { call: 'look', args: {} }))
      assert.deepEqual([second.class, second.refused, second.details['running']], ['concurrent_commands', 'concurrent', 'try'])
      assert.match(second.message, /^Session s1 is still running a try call, so Retest did not start this look call\./)
      assert.equal((await first).status, 'passed')
      assert.ok((await ask(made, { call: 'look', args: {} })).ok, 'the next call runs once the first has answered')
      const busy = makeHolder(t)
      await open(busy)
      const running = tryLine(busy, 's1', 'await new Promise((resolve) => setTimeout(resolve, 1500))')
      await sleep(300)
      assert.ok((await ask(busy, { call: 'close', args: {} })).ok, 'close is not refused while a call runs')
      await running
    })

    test('a session nothing calls ends after its idle time, and the holder with it', async (t) => {
      const made = makeHolder(t, { settings: { idleMs: 150 } })
      await open(made)
      const ending = await endedWithin(made.holder, 5000)
      assert.deepEqual(ending.sessions.map((session) => session.ending), ['caller_silent'])
      assert.equal(made.fake.browsers[0]?.closed, true)
    })

    test('a session ends after its hold whatever happens, and list renews no session', async (t) => {
      const made = makeHolder(t, { settings: { holdMs: 300 } })
      await open(made)
      await sleep(100)
      assert.equal((await list(made)).sessions.length, 1)
      const ending = await endedWithin(made.holder, 5000)
      assert.deepEqual(ending.sessions.map((session) => session.ending), ['held_too_long'])
    })

    test('a holder nobody calls ends after its empty time, holding nothing', async (t) => {
      const made = makeHolder(t, { emptyMs: 50 })
      const ending = await endedWithin(made.holder, 5000)
      assert.deepEqual([ending.why, ending.sessions], ['empty', []])
      assert.equal(made.fake.calls.count, 0, 'no browser was started')
    })

    test('a holder of another Retest version answers list and close, and refuses open by name', async (t) => {
      const made = makeHolder(t)
      const answer = refused(await ask(made, { call: 'open', args: {} }, { retest: '9.9.9' }))
      assert.equal(answer.refused, 'retest-version')
      assert.ok(answer.message.includes(`runs Retest ${retestVersion}, and this command is Retest 9.9.9.`), answer.message)
      assert.ok((await ask(made, { call: 'list', args: {} }, { retest: '9.9.9' })).ok)
    })

    test('the holder keeps at most four sessions open', async (t) => {
      const made = makeHolder(t)
      for (let opened = 0; opened < holderSessionLimit; opened += 1) await open(made)
      const answer = refused(await ask(made, { call: 'open', args: {} }))
      assert.equal(answer.refused, 'too-many-sessions')
      assert.match(answer.message, /Close one first: s1, s2, s3, s4\./)
    })

    test('hello says who answers and keeps nothing open', async (t) => {
      const made = makeHolder(t)
      const answer = await ask(made, { call: 'hello', args: {} })
      assert.ok(answer.ok)
      assert.deepEqual(answer.answer, { holder: { pid: process.pid, startedAt: made.holder.startedAt.toISOString(), retest: retestVersion, project: made.root, config: null, sessions: 0 } })
    })
  })

  describe("one holder's sessions", () => {
    test('a look or a try of one session hides what a line of another session of the holder read', async (t) => {
      const token = 'tok-canary-5f8a2c91e4'
      const made = makeHolder(t, { secrets: { token: async () => token } })
      const first = await open(made)
      const second = await open(made)
      for (const session of [first.session.id, second.session.id]) assert.equal((await tryLine(made, session, "await page.goto('/')")).status, 'passed')
      const [typing, showing] = made.fake.browsers[0]?.pages ?? []
      typing?.show([{ testId: 'token', text: '' }])
      showing?.show([{ testId: 'shown', text: `Your token is ${token}` }])
      assert.equal((await tryLine(made, first.session.id, "await page.getByTestId('token').fill(secret('token'))")).status, 'passed', 'the first session read the function secret and typed it')
      const checked = await tryLine(made, second.session.id, "await expect(page.getByTestId('shown')).toHaveText('Your token is gone')")
      assert.equal(checked.status, 'failed')
      const said = JSON.stringify(checked)
      assert.equal(said.includes(token), false, `the second session's failed check holds nothing of the value the first read:\n${said}`)
      assert.match(said, /\{\{token\}\}/, 'it names the secret instead')
    })
  })

  describe('what a try on an opened session gives back to keep', () => {
    const misspelt = "await expect(page.getByTestId('eror-banner')).toBeHidden()"

    test('a check that passed on a locator nothing in the session matched is not given back, and says what to do', async (t) => {
      const made = makeHolder(t)
      const { session } = await open(made)
      made.fake.browsers[0]?.pages[0]?.show([{ testId: 'error-banner', text: 'Card declined' }])
      const tried = await tryLine(made, session.id, misspelt)
      assert.equal(tried.status, 'passed', 'the line still passed')
      assert.equal(tried.keep, undefined, 'it is not given back to keep')
      assert.deepEqual(tried.neverMatched, ["getByTestId('eror-banner')"])
      const words = answerText({ call: 'try', args: { session: session.id, line: misspelt } }, { ok: true, answer: tried }, Date.now())
      assert.equal(words.ok, true)
      assert.deepEqual(words.ok ? words.text.split('\n') : [], [
        `The line passed in ${(tried.durationMs / 1000).toFixed(1)}s.`,
        `  ${'expect testId "eror-banner" toBeHidden'.padEnd(36)}  passed`,
        "getByTestId('eror-banner') matched nothing at any point in this session.",
        'A check on a locator that matches nothing passes whatever the app does.',
        'A try is not a pass. Only run decides whether the test passes.',
        'Check the spelling, or first check that it is there.',
      ])
    })

    test('a check on what an earlier line of the session found is given back: a banner seen, then gone, then checked gone', async (t) => {
      const made = makeHolder(t)
      const first = await open(made)
      const second = await open(made)
      const [page, other] = made.fake.browsers[0]?.pages ?? []
      page?.show([{ testId: 'cookie-banner', text: 'We use cookies' }])
      const seen = await tryLine(made, first.session.id, "await expect(page.getByTestId('cookie-banner')).toBeVisible()")
      assert.equal(seen.keep, "await expect(page.getByTestId('cookie-banner')).toBeVisible()")
      page?.show([])
      const gone = "await expect(page.getByTestId('cookie-banner')).toBeHidden()"
      const checked = await tryLine(made, first.session.id, gone)
      assert.equal(checked.status, 'passed')
      assert.equal(checked.keep, gone, 'an earlier line of the same session found the banner')
      assert.equal(checked.neverMatched, undefined)
      other?.show([])
      const elsewhere = await tryLine(made, second.session.id, gone)
      assert.equal(elsewhere.keep, undefined, 'another session of the holder never found it')
      assert.deepEqual(elsewhere.neverMatched, ["getByTestId('cookie-banner')"])
    })

    test('an action is given back as before, and what it acted on counts as found', async (t) => {
      const made = makeHolder(t)
      const { session } = await open(made)
      const page = made.fake.browsers[0]?.pages[0]
      page?.show([{ testId: 'dismiss', role: 'button', name: 'Dismiss', text: 'Dismiss' }])
      const click = "await page.getByTestId('dismiss').click()"
      const clicked = await tryLine(made, session.id, click)
      assert.equal(clicked.keep, click)
      assert.equal(clicked.neverMatched, undefined)
      page?.show([])
      const gone = "await expect(page.getByTestId('dismiss')).toBeHidden()"
      assert.equal((await tryLine(made, session.id, gone)).keep, gone, 'the click found the button, so its check of being gone proves something')
    })
  })

  describe("the session holder's logs", () => {
    test('a holder that opened a session removes its own log folder as it ends', async (t) => {
      const made = makeHolder(t)
      await open(made)
      const logs = join(made.root, 'logs')
      mkdirSync(logs, { recursive: true })
      writeFileSync(join(logs, 'server-web.log'), `GET /search?q=${password}\n`)
      await made.holder.stop('stopped')
      assert.equal(existsSync(logs), false, 'the folder of its logs is gone')
    })

    test('a holder whose only open failed keeps its logs, each value it knew written over by its name', async (t) => {
      const made = makeHolder(t)
      const logs = join(made.root, 'logs')
      mkdirSync(logs, { recursive: true })
      writeFileSync(join(logs, 'server-web.log'), `listening\nGET /search?q=${password}\n`)
      const refused = await ask(made, { call: 'open', args: { app: 'nowhere' } })
      assert.ok(!refused.ok)
      const ending = await made.holder.ended
      assert.equal(ending.why, 'empty')
      assert.equal(readFileSync(join(logs, 'server-web.log'), 'utf8'), 'listening\nGET /search?q={{password}}\n')
    })
  })
})

describe('the session client', () => {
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

  async function waitForEnding(place: HolderPlace): Promise<void> {
    const deadline = performance.now() + 5000
    while (readLastHolder(place)?.kind !== 'ended') {
      if (performance.now() > deadline) assert.fail('the holder did not write how it ended within 5000 ms')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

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
    const opener = new SessionClient({ config: made.configFile, env: {}, start: startHere(t, made, { launchAfter: launch.promise }) })
    const opening = opener.call({ call: 'open', args: {} })
    const listened = performance.now() + 10_000
    while (!existsSync(made.place.record)) {
      if (performance.now() > listened) assert.fail('the holder did not start listening')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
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

describe('session place and holder files', () => {
  const deadPid = 2 ** 31 - 2

  describe("where a project's holder listens", () => {
    test("on Linux it is a short socket in the user's own folder, named after the project", () => {
      const system = { platform: 'linux' as const, tmpdir: '/tmp', uid: 1000, user: 'ada' }
      const place = holderPlace('/work/shop', system)
      assert.equal(place.folder, '/tmp/retest-1000')
      assert.match(place.address, /^\/tmp\/retest-1000\/[0-9a-f]{16}\.sock$/)
      assert.equal(place.record, place.address.replace(/\.sock$/, '.json'))
      assert.equal(holderPlace('/work/shop', system).address, place.address, 'the same project reaches the same holder')
      assert.notEqual(holderPlace('/work/shop-2', system).address, place.address, 'another project has its own')
      assert.notEqual(holderPlace('/work/Shop', system).address, place.address, 'Linux folders differ by case')
    })

    test('on macOS a socket path that would be too long moves to /tmp', () => {
      const short = holderPlace('/work/shop', { platform: 'darwin', tmpdir: '/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T/', uid: 501, user: 'ada' })
      assert.equal(short.folder, '/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T/retest-501')
      assert.ok(Buffer.byteLength(short.address) <= 100)
      const long = holderPlace('/work/shop', { platform: 'darwin', tmpdir: `/var/folders/${'x'.repeat(90)}/T`, uid: 501, user: 'ada' })
      assert.equal(long.folder, '/tmp/retest-501')
      assert.ok(Buffer.byteLength(long.address) <= 100)
    })

    test('on Windows it is a named pipe that carries the user, and a folder named in any case reaches the same one', () => {
      const system = { platform: 'win32' as const, tmpdir: 'C:\\Users\\ada\\AppData\\Local\\Temp', uid: undefined, user: 'HOME\\ada' }
      const place = holderPlace('C:\\Work\\Shop', system)
      assert.match(place.address, /^\\\\\.\\pipe\\retest-session-[0-9a-f]{8}-[0-9a-f]{16}$/)
      assert.equal(place.folder, 'C:\\Users\\ada\\AppData\\Local\\Temp\\retest-sessions')
      assert.equal(place.log, `C:\\Users\\ada\\AppData\\Local\\Temp\\retest-sessions\\${place.key}.log`)
      assert.equal(holderPlace('c:\\work\\shop', system).address, place.address)
      assert.notEqual(holderPlace('C:\\Work\\Shop', { ...system, user: 'HOME\\grace' }).address, place.address, 'another user has a pipe of their own')
    })

    test('the folder is made for this user alone, and one others may use is refused by name', { skip: process.platform === 'win32' ? 'Windows folders have no mode bits' : false }, () => {
      const uid = process.getuid?.()
      const system = { platform: process.platform, tmpdir: tempFolder('retest-session-place-'), uid, user: '' }
      const place = { ...holderPlace('/work/shop', system), folder: join(system.tmpdir, 'retest-own') }
      assert.equal(preparePlace(place, system), undefined)
      assert.equal(statSync(place.folder).mode & 0o777, 0o700)
      chmodSync(place.folder, 0o755)
      const refused = preparePlace(place, system)
      assert.ok(refused !== undefined)
      assert.equal(refusedAs(refused), 'holder-folder')
      assert.match(refused.message, /others may use it \(mode 755\), so it uses no holder there\./)
      const other = preparePlace(place, { ...system, uid: (uid ?? 0) + 1 })
      assert.ok(other !== undefined)
      assert.match(other.message, /it belongs to user \d+, not to this user/)
    })

    test('a client checks the folder before it connects or reads a record, and uses no holder in one that is not its own', { skip: process.platform === 'win32' ? 'Windows folders have no mode bits' : false }, async () => {
      const uid = process.getuid?.()
      const system = { platform: process.platform, tmpdir: tempFolder('retest-session-place-'), uid, user: '' }
      const place = { ...holderPlace('/work/shop', system), folder: join(system.tmpdir, 'retest-shared') }
      assert.equal(checkPlace(place, system), undefined, 'a folder that is not there holds no holder, and passes')
      mkdirSync(place.folder, { mode: 0o700 })
      assert.equal(checkPlace(place, system), undefined)
      chmodSync(place.folder, 0o777)
      assert.equal(refusedAs(checkPlace(place, system) ?? { class: 'usage', message: '' }), 'holder-folder', 'a folder others may write is refused')
      chmodSync(place.folder, 0o700)
      assert.match(checkPlace(place, { ...system, uid: (uid ?? 0) + 1 })?.message ?? '', /it belongs to user \d+, not to this user/)
      const config = join(tempFolder('retest-session-place-project-'), 'retest.config.ts')
      writeFileSync(config, 'export default {}\n')
      chmodSync(place.folder, 0o777)
      const client = new SessionClient({ config, env: {}, place, start: async () => assert.fail('no holder starts in a folder that is not this user’s alone') })
      const calls: readonly SessionCall[] = [{ call: 'list', args: {} }, { call: 'open', args: {} }, { call: 'run', args: { file: 'a.retest.ts' } }]
      for (const call of calls) {
        const answer = await client.call(call)
        assert.equal(answer.ok ? undefined : refusedAs(answer.failure), 'holder-folder', `${call.call} is refused before it connects`)
      }
      assert.deepEqual(await client.endForRun(), { ok: true }, 'a plain run finds no holder of its own there to end')
    })

    test('on Windows a holder listens on a pipe with a random part, which a client finds in the record', () => {
      const system = { platform: 'win32' as const, tmpdir: tempFolder('retest-session-place-'), uid: undefined, user: 'DOMAIN\\ada' }
      const place = { ...holderPlace('C:\\work\\shop', system), record: join(system.tmpdir, 'holder.json') }
      const first = listeningAddress(place, system)
      assert.match(first, /-[0-9a-f]{24}$/)
      assert.ok(first.startsWith(`${place.address}-`))
      assert.notEqual(listeningAddress(place, system), first, 'each holder picks its own')
      assert.equal(currentAddress(place, system), undefined, 'with no record, no holder runs')
      writeFileSync(place.record, JSON.stringify({ pid: 4242, startedAt: '2026-11-30T10:00:00.000Z', address: first }))
      assert.equal(currentAddress(place, system), first)
      writeFileSync(place.record, JSON.stringify({ pid: 4242, startedAt: '2026-11-30T10:00:00.000Z', address: '\\\\.\\pipe\\someone-else' }))
      assert.equal(currentAddress(place, system), undefined, "a record that names another pipe than the project's is not followed")
      assert.equal(currentAddress(place, { ...system, platform: 'linux' }), place.address, 'elsewhere it is the socket')
    })
  })

  describe("the holders' files beside the socket", () => {
    test("a starting holder removes the logs of every holder that no longer runs, and keeps its own and a running one's", () => {
      const logs = join(tempFolder('retest-holder-logs-'), 'key.logs')
      for (const name of [String(process.pid), String(process.ppid), String(deadPid)]) {
        mkdirSync(join(logs, name), { recursive: true })
        writeFileSync(join(logs, name, 'server-web.log'), 'GET /\n')
      }
      writeFileSync(join(logs, 'server-web.log'), 'left by an older version\n')
      removeEndedLogs(logs, process.pid)
      assert.deepEqual(readdirSync(logs).sort(), [String(process.pid), String(process.ppid)].sort())
      removeEndedLogs(join(logs, 'nowhere'), process.pid)
    })

    test('an ending holder marks its own record, and only its own', () => {
      const place = holderPlace(tempFolder('retest-holder-ending-'), { platform: 'linux', tmpdir: tempFolder('retest-holder-tmp-'), uid: 501, user: 'ada' })
      mkdirSync(place.folder, { recursive: true })
      writeFileSync(place.record, `${JSON.stringify({ pid: 4242, startedAt: '2026-12-02T10:00:00.000Z', retest: '0.6.0', project: place.project, address: place.address })}\n`)
      assert.equal(endingHolder(place), undefined, 'a record with no mark names no ending holder')
      markEnding(place, 4243)
      assert.equal(endingHolder(place), undefined, "another holder's mark is not written on this record")
      const before = Date.now()
      markEnding(place, 4242)
      const ending = endingHolder(place)
      assert.equal(ending?.pid, 4242)
      assert.ok(ending !== undefined && ending.since >= before - 1000 && ending.since <= Date.now(), 'marked from now')
    })
  })
})

describe("the browser of a session holder's web target", () => {
  test('Chrome and Edge are named by their channel, as a run starts them', async () => {
    for (const [target, channel] of [
      [{ name: 'chrome', browser: 'chrome', channel: 'stable', headless: true }, 'chrome'],
      [{ name: 'beta', browser: 'chrome', channel: 'beta', headless: true }, 'chrome-beta'],
      [{ name: 'edge', browser: 'edge', channel: 'stable', headless: false }, 'msedge'],
    ] as const satisfies readonly (readonly [LoadedWebTarget, string])[]) {
      assert.deepEqual(await findWebTarget('shop', target), { ok: true, target: { engine: 'chromium', channel, headless: target.headless } }, target.name)
    }
  })

  test("a target that names its program keeps it, and one that names none gets Playwright's own build of its engine", async () => {
    assert.deepEqual(await findWebTarget('shop', { name: 'chromium', browser: 'chromium', executablePath: '/opt/chromium/chrome', headless: true }), { ok: true, target: { engine: 'chromium', executablePath: '/opt/chromium/chrome', headless: true } })
    for (const engine of ['chromium', 'firefox', 'webkit'] as const) {
      const found = await findWebTarget('shop', { name: engine, browser: engine, headless: true })
      assert.deepEqual(found, { ok: true, target: { engine, executablePath: await playwrightExecutable(engine), headless: true } }, engine)
    }
  })
})

describe('the session wire and holder settings', () => {
  const context = { id: 'c-1', retest: '0.6.0', config: '/work/shop/retest.config.ts' }

  function line(value: Record<string, unknown>): string {
    return JSON.stringify({ wire: wireName, version: wireVersion, ...context, call: 'list', args: {}, ...value })
  }

  describe('the session wire', () => {
    test('a call travels as one line of JSON with the wire name and version, and reads back as it was sent', () => {
      const sent = writeRequest({ ...context, starter: 'mark' }, { call: 'open', args: { app: 'web\nadmin' } })
      assert.equal(sent.indexOf('\n'), sent.length - 1, 'a value with a newline still travels on one line')
      const read = readRequest(sent.trimEnd())
      assert.ok(read.ok, read.ok ? '' : read.failure.message)
      assert.deepEqual(read.request, { wire: wireName, version: wireVersion, id: 'c-1', retest: '0.6.0', config: '/work/shop/retest.config.ts', starter: 'mark', call: 'open', args: { app: 'web\nadmin' } })
    })

    test('an answer and a failure each travel as one line and read back as they were sent', () => {
      const answered = readReply(writeReply('c-1', { ok: true, answer: { sessions: [], holder: null } }).trimEnd())
      assert.ok(answered.ok)
      assert.deepEqual(answered.reply, { wire: wireName, version: wireVersion, id: 'c-1', ok: true, answer: { sessions: [], holder: null } })
      const failure = { class: 'usage' as const, message: 'There is no session s7.', details: { refused: 'unknown-session', session: 's7' } }
      const failed = readReply(writeReply('c-1', { ok: false, failure }).trimEnd())
      assert.ok(failed.ok)
      assert.deepEqual(failed.reply, { wire: wireName, version: wireVersion, id: 'c-1', ok: false, failure })
    })

    test('a line that is not a call of this wire is refused by name, under the id it carried', () => {
      const cases: [string, string][] = [
        ['not json', 'bad-request'],
        [JSON.stringify({ wire: 'something-else', version: 1 }), 'bad-request'],
        [line({ version: 2 }), 'wire-version'],
        [line({ call: 'fly' }), 'unknown-call'],
        [line({ color: 'blue' }), 'bad-request'],
        [line({ call: 'open', args: { app: 5 } }), 'bad-request'],
        [line({ call: 'open', args: { app: 'web', headed: true } }), 'bad-request'],
        [line({ call: 'list', args: { session: 's1' } }), 'bad-request'],
        [line({ args: [] }), 'bad-request'],
        [line({ config: '' }), 'bad-request'],
        [line({ starter: 7 }), 'bad-request'],
      ]
      for (const [text, refused] of cases) {
        const read = readRequest(text)
        assert.equal(read.ok, false, text)
        if (read.ok) continue
        assert.equal(refusedAs(read.failure), refused, `${text}: ${read.failure.message}`)
      }
      const other = readRequest(line({ version: 2 }))
      assert.ok(!other.ok)
      assert.equal(other.id, 'c-1', 'the refusal answers the id the call carried')
      assert.match(other.failure.message, /speaks version 1 of the session wire, and the call came in version 2\./)
    })

    test('a look and a try are read with their arguments, and arguments that do not fit are refused', () => {
      const looked = readRequest(line({ call: 'look', args: { session: 's1', in: 'main' } }))
      assert.ok(looked.ok)
      assert.deepEqual(looked.request.args, { session: 's1', in: 'main' })
      const tried = readRequest(line({ call: 'try', args: { line: "await page.getByRole('button').click()" } }))
      assert.ok(tried.ok)
      assert.deepEqual(tried.request.args, { line: "await page.getByRole('button').click()" })
      for (const args of [{}, { line: 7 }, { line: 'x', force: true }]) {
        const read = readRequest(line({ call: 'try', args }))
        assert.equal(read.ok ? undefined : refusedAs(read.failure), 'bad-request', JSON.stringify(args))
      }
      const where = readRequest(line({ call: 'look', args: { in: 3 } }))
      assert.equal(where.ok ? undefined : refusedAs(where.failure), 'bad-request')
    })

    test('an answer that is not one of the wire is read as a problem, never as an answer', () => {
      const cases = [
        'not json',
        JSON.stringify({ wire: wireName, version: 2, id: 'c', ok: true, answer: {} }),
        JSON.stringify({ wire: wireName, version: 1, id: 'c', ok: false, failure: { class: 'nope', message: 'x' } }),
        JSON.stringify({ wire: wireName, version: 1, id: 'c', ok: true }),
        JSON.stringify({ wire: wireName, version: 1, ok: true, answer: {} }),
        JSON.stringify({ wire: wireName, version: 1, id: 'c', ok: true, answer: {}, extra: 1 }),
      ]
      for (const text of cases) assert.equal(readReply(text).ok, false, text)
    })

    test('a message may be up to 4 MiB long', () => {
      assert.equal(longestMessage, 4 * 1024 * 1024)
    })
  })

  describe('the holder settings', () => {
    test('a session waits thirty minutes for a call and stays open two hours unless the environment says otherwise', () => {
      assert.deepEqual(readHolderSettings({}), { ok: true, settings: { idleMs: 1_800_000, holdMs: 7_200_000 } })
      assert.deepEqual(readHolderSettings({ RETEST_SESSION_IDLE_MS: '600000', RETEST_SESSION_HOLD_MS: '900000' }), { ok: true, settings: { idleMs: 600_000, holdMs: 900_000 } })
    })

    test('a setting that is not a whole number of milliseconds is refused by name', () => {
      for (const text of ['0', '-5', '1.5', '30m', '99999999999']) {
        const read = readHolderSettings({ RETEST_SESSION_IDLE_MS: text })
        assert.equal(read.ok, false, text)
        if (read.ok) continue
        assert.equal(refusedAs(read.failure), 'holder-settings')
        assert.match(read.failure.message, /^RETEST_SESSION_IDLE_MS must be a whole number of milliseconds/)
      }
    })
  })
})

describe("the config's test id attribute in a try and a look (C-004)", () => {
  const testIdConfig = runConfig.replace('apps: { web:', "testIdAttribute: 'data-test',\n  apps: { web:")
  const findsEveryForm: FakeOptions = { capabilities: declareDriver({ driver: 'playwright', drives: 'chromium', who: 'The fake browser' }, [...fakeBrowserCapabilities, 'locatorForms']) }

  type Made = RunHolder & { readonly project: RunProject }

  function made(t: TestContext, config: string): Made {
    const project = runProject({ [configFileName]: config })
    const holder = runHolder(project, { fake: findsEveryForm })
    t.after(() => holder.holder.stop('stopped'))
    return { ...holder, project }
  }

  function ask(holder: Made, call: SessionCall): Promise<CallAnswer> {
    const sent: SessionRequest = { wire: wireName, version: wireVersion, id: 'c-1', retest: retestVersion, config: holder.project.configFile, starter: 'start-mark', ...call }
    return holder.holder.answer(sent)
  }

  async function tried(holder: Made, session: string, line: string): Promise<TryAnswer> {
    const answer = await ask(holder, { call: 'try', args: { session, line } })
    assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
    const read = parse(tryAnswerSchema, answer.answer)
    assert.ok(read.ok, read.ok ? '' : JSON.stringify(read.issues))
    return read.value
  }

  async function lookedIn(holder: Made, session: string, part: string): Promise<void> {
    const answer = await ask(holder, { call: 'look', args: { session, in: part } })
    assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
  }

  function readsTree(page: object): (LocatorRecipe | undefined)[] {
    const asked: (LocatorRecipe | undefined)[] = []
    const readTree = async (request: TreeRequest): Promise<TreeReading> => {
      asked.push(request.within)
      return { ok: true, tree: { nodes: [], left: 0 } }
    }
    Object.defineProperty(page, 'readTree', { value: readTree, configurable: true })
    return asked
  }

  function clickedSince(browser: FakeBrowser, count: number): unknown[] {
    return browser.commands.slice(count).flatMap((command) => (command.kind === 'click' && 'locator' in command ? [command.locator] : []))
  }

  test("a kept screen's try and look read a test id from the attribute of the config its run had", async (t) => {
    const holder = made(t, testIdConfig)
    const ran = await ask(holder, { call: 'run', args: { file: runFile, line: lineOf("test('saves a draft'"), keep: 'on-failure' } })
    assert.ok(ran.ok, ran.ok ? '' : ran.failure.message)
    const [browser] = holder.browsers
    const page = browser?.pages[0]
    assert.ok(browser !== undefined && page !== undefined)
    const before = browser.commands.length
    const clicked = await tried(holder, 's1', "await page.getByTestId('save-task').click()")
    assert.equal(clicked.status, 'passed', JSON.stringify(clicked.failure))
    assert.deepEqual(clickedSince(browser, before), [{ by: 'testId', value: 'save-task', attribute: 'data-test' }])
    const asked = readsTree(page)
    await lookedIn(holder, 's1', 'testId "saved-task"')
    assert.deepEqual(asked, [{ by: 'testId', value: 'saved-task', attribute: 'data-test' }])
  })

  test("an opened session's try and look read a test id from the attribute of the project's config", async (t) => {
    const holder = made(t, testIdConfig)
    const opened = await ask(holder, { call: 'open', args: {} })
    assert.ok(opened.ok, opened.ok ? '' : opened.failure.message)
    const refused = await tried(holder, 's1', "await page.getByTestId('save-task').click()")
    assert.equal(refused.status, 'failed')
    assert.match(refused.failure?.message ?? '', /cannot find with testIdAttribute/)
    const page = holder.agentBrowsers.at(-1)?.pages.at(-1)
    assert.ok(page !== undefined)
    const asked = readsTree(page)
    await lookedIn(holder, 's1', 'testId "notice"')
    assert.deepEqual(asked, [{ by: 'testId', value: 'notice', attribute: 'data-test' }])
  })

  test('with no attribute in the config, a look reads data-testid, as the part is written', async (t) => {
    const holder = made(t, runConfig)
    const opened = await ask(holder, { call: 'open', args: {} })
    assert.ok(opened.ok, opened.ok ? '' : opened.failure.message)
    const page = holder.agentBrowsers.at(-1)?.pages.at(-1)
    assert.ok(page !== undefined)
    const asked = readsTree(page)
    await lookedIn(holder, 's1', 'testId "notice"')
    assert.deepEqual(asked, [{ by: 'testId', value: 'notice' }])
  })
})
