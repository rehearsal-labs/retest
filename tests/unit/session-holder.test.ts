import type { TestContext } from 'node:test'
import type { HolderEnding, SessionHolder } from '../../src/session/holder.ts'
import type { CallAnswer, ListAnswer, OpenAnswer, SessionCall, SessionRequest, TryAnswer } from '../../src/session/wire.ts'
import type { FakeHolderOptions } from './session-fakes.ts'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, test } from 'node:test'
import { parse } from '../../src/protocol/schema.ts'
import { answerText } from '../../src/session/answer-text.ts'
import { holderSessionLimit } from '../../src/session/holder.ts'
import { closeAnswerSchema, listAnswerSchema, lookAnswerSchema, openAnswerSchema, refusedAs, tryAnswerSchema, wireName, wireVersion } from '../../src/session/wire.ts'
import { retestVersion } from '../../src/version.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { fakeBaseUrl, fakeHolder, fakePassword, fakeProject } from './session-fakes.ts'

// The session holder over a fake browser: what each call answers, which sessions type secrets, one call at a time,
// and when the holder ends. No socket and no real browser; tests/unit/session-client.test.ts reaches it over a socket
// and tests/integration/session-holder.test.ts with a real browser in separate processes.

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

// What a try on an opened session gives back to keep. A check that passed on a locator that matched nothing proves
// nothing, as R2 says of a test, and "matched" is judged against every line the session ran, as a test's check is judged
// against the whole test: the session keeps what its lines found while it is open, and each session keeps its own.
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

// The holder's own logs (R1): its app servers' and browsers' logs go through one redactor that knows the config's values
// from the first open. A holder that opened a session removes them as it ends; one that opened nothing keeps them,
// written again with every value it knew, since the failure of its open may name its server's log.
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
