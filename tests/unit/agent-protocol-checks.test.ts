import type { TestContext } from 'node:test'
import type { AgentHostOptions, AgentOpenRequest } from '../../src/agent/host.ts'
import type { AgentSession } from '../../src/agent/session.ts'
import type { AgentTarget } from '../../src/agent/targets.ts'
import type { ChooserArm } from '../../src/driver/contract.ts'
import type { HostCheck } from '../../src/protocol/host-check.ts'
import type { AgentFakeOptions, AgentFakePage } from './agent-fakes.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { checkIdentity } from '../../src/agent/checks.ts'
import { AgentHost, AgentHostError, hostOptionsProblem, openProblem, withStandInBrowsers } from '../../src/agent/host.ts'
import { changedMatches, elementRecipe, isElementRef, sameMatches, SessionLooks } from '../../src/agent/looks.ts'
import { durableRecipeProblem, keyedRecipeProblem } from '../../src/agent/recipes.ts'
import { readCommand } from '../../src/agent/session.ts'
import { isPlainObject } from '../../src/protocol/schema.ts'
import { contentSha256, pageCheckContent, Requirements } from '../../src/runner/fingerprint.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { SessionBudget } from '../../src/runner/sessions.ts'
import { observationOf } from '../support/observation.ts'
import { agentFakeLauncher } from './agent-fakes.ts'

// A host's required check run by an agent session: its identity is the one the runner gives the same check in a test,
// the same in every session and attempt, and a changed check cannot pass for the frozen one. The check reads the
// session's own page through the runner's own host check, decides as a test's would, and records which session ran it
// beside its identity, never inside it.
describe('required check identity', () => {
  const madeBy: HostCheck = { kind: 'text', id: 'made-by-owner', text: 'Made by owner-a' }
  const requirement = { version: 'handoff-v1' }

  async function openSessions(t: TestContext, ...requests: Partial<AgentOpenRequest>[]): Promise<{ session: AgentSession; page: AgentFakePage }[]> {
    return openSessionsWith(t, {}, ...requests)
  }

  async function openSessionsWith(t: TestContext, fake: AgentFakeOptions, ...requests: Partial<AgentOpenRequest>[]): Promise<{ session: AgentSession; page: AgentFakePage }[]> {
    const { launch, browsers } = agentFakeLauncher(fake)
    const host = withStandInBrowsers(new AgentHost({ targets: { chrome: { engine: 'chromium', executablePath: '/fake/chrome' } }, budget: new SessionBudget({ perOwner: 4, host: 4 }), logFolder: '/tmp/retest-agent-unit-logs', timeouts: { assertion: 200, cleanup: 200 }, secrets: { values: { password: { value: 'correct horse battery staple' } } } }), { chromium: launch })
    t.after(() => host.close())
    const opened: { session: AgentSession; page: AgentFakePage }[] = []
    for (const request of requests) {
      const answer = await host.open({ owner: 'agent-1', app: 'member', purpose: 'discovery', target: 'chrome', engine: 'chromium', ...request })
      assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
      const page = browsers[0]?.pages.at(-1)
      assert.ok(page !== undefined)
      opened.push({ session: answer.session, page })
    }
    return opened
  }

  test("a check's identity is the one the runner gives it in a test held to the same requirement", () => {
    const identified = checkIdentity(madeBy, requirement, 'member', new Redactor())
    assert.ok(identified.ok)
    const runner = new Requirements(requirement, (text) => text).forTest([{ check: madeBy, app: 'member' }], [], { byName: new Map(), defaultJudge: undefined })
    assert.deepEqual(identified.identity, { version: 'handoff-v1', ...runner?.checks[0] })
    assert.equal(identified.identity.sha256, contentSha256('page', pageCheckContent(madeBy)))
  })

  test('the same check in a discovery and a reproduction session has one identity; each records its own session', async (t) => {
    const [discovery, reproduction] = await openSessions(t, { purpose: 'discovery' }, { purpose: 'reproduction' })
    assert.ok(discovery !== undefined && reproduction !== undefined)
    for (const { page } of [discovery, reproduction]) page.show([{ testId: 'record-owner', text: 'Made by owner-a' }])
    const first = await discovery.session.check(madeBy, requirement)
    const second = await reproduction.session.check(madeBy, requirement)
    assert.ok(first.ok && second.ok)
    assert.deepEqual(first.check.identity, second.check.identity)
    assert.deepEqual([first.check.status, second.check.status], ['passed', 'passed'])
    assert.notEqual(first.check.sessionId, second.check.sessionId)
    assert.deepEqual([first.check.sessionId, second.check.sessionId], [discovery.session.sessionId, reproduction.session.sessionId])
  })

  test('a changed check under a frozen requirement is refused by name, and a missing one too', () => {
    const frozen = checkIdentity(madeBy, requirement, 'member', new Redactor())
    assert.ok(frozen.ok)
    const checks = { 'made-by-owner': frozen.identity.sha256 }
    assert.ok(checkIdentity(madeBy, { version: 'handoff-v1', checks }, 'member', new Redactor()).ok)
    const changed = checkIdentity({ ...madeBy, text: 'Made by someone' }, { version: 'handoff-v1', checks }, 'member', new Redactor())
    assert.ok(!changed.ok)
    assert.match(changed.failure.message, /^"made-by-owner" changed since the requirement "handoff-v1" froze it: its content hashes to [0-9a-f]{64}, the requirement holds [0-9a-f]{64}\. A changed check needs a new version\.$/)
    const added = checkIdentity({ ...madeBy, id: 'other' }, { version: 'handoff-v1', checks }, 'member', new Redactor())
    assert.ok(!added.ok)
    assert.match(added.failure.message, /is not in the requirement "handoff-v1"\. A new check needs a new version\./)
  })

  test('a check with no id, of another app, or holding a secret has no identity', () => {
    const redactor = new Redactor()
    redactor.learn('password', 'correct horse battery staple')
    const unnamed = checkIdentity({ kind: 'text', text: 'Made by owner-a' }, requirement, 'member', redactor)
    assert.ok(!unnamed.ok)
    assert.match(unnamed.failure.message, /needs an id/)
    const other = checkIdentity({ ...madeBy, app: 'owner' }, requirement, 'member', redactor)
    assert.ok(!other.ok)
    assert.match(other.failure.message, /reads the page of "owner", and this session is "member"/)
    const secret = checkIdentity({ ...madeBy, text: 'correct horse battery staple' }, requirement, 'member', redactor)
    assert.ok(!secret.ok)
    assert.match(secret.failure.message, /holds the value of a secret/)
  })

  test("a check that fails is a result naming its id, read from the session's own page", async (t) => {
    const [only] = await openSessions(t, {})
    assert.ok(only !== undefined)
    only.page.show([{ testId: 'record-missing', text: 'No record has that reference.' }])
    const checked = await only.session.check(madeBy, requirement, { timeoutMs: 120 })
    assert.ok(checked.ok)
    assert.equal(checked.check.status, 'failed')
    assert.equal(checked.check.failure?.class, 'host_check_failed')
    assert.equal(checked.check.failure?.details?.['checkId'], 'made-by-owner')
    // The runner's own words for the same check in a test.
    assert.match(checked.check.failure?.message ?? '', /^The host check "made-by-owner" on member failed: the page does not show "Made by owner-a"\. Looked \d+ times in 120 ms\.$/)
    assert.ok(checked.check.attempts > 1, 'it looked again until its time ran out')
  })

  test('a read the page did not answer in its time is looked at again, never a failure of the app or a lost page', async (t) => {
    const [late] = await openSessionsWith(t, { lateReads: 2 }, {})
    assert.ok(late !== undefined)
    late.page.show([{ testId: 'record-owner', text: 'Made by owner-a' }])
    const checked = await late.session.check(madeBy, requirement, { timeoutMs: 2000 })
    assert.ok(checked.ok)
    assert.equal(checked.check.status, 'passed', checked.check.failure?.message)
    assert.equal(checked.check.attempts, 3)
  })

  test('a page that answers no read in the whole time could not be read, which says nothing about the app', async (t) => {
    const [silent] = await openSessionsWith(t, { lateReads: 1000 }, {})
    assert.ok(silent !== undefined)
    const checked = await silent.session.check(madeBy, requirement, { timeoutMs: 150 })
    assert.ok(checked.ok)
    assert.equal(checked.check.status, 'failed')
    assert.equal(checked.check.failure?.class, 'session_lost')
    assert.match(checked.check.failure?.message ?? '', /^The page of member did not answer a host check within 150 ms, so Retest could not read it\.$/)
  })

  test("a check is decided by the runner's own host check: a name labels it, case is ignored when asked, and a lost browser stops it", async (t) => {
    const [only] = await openSessions(t, {})
    assert.ok(only !== undefined)
    only.page.show([{ testId: 'record-owner', text: 'made by OWNER-A' }])
    const named = await only.session.check({ ...madeBy, name: 'Record maker', ignoreCase: true, text: 'Made by someone-else' }, requirement, { timeoutMs: 100 })
    assert.ok(named.ok)
    assert.match(named.check.failure?.message ?? '', /^The host check "Record maker" on member failed: the page does not show "Made by someone-else", ignoring case\./)
    const ignoring = await only.session.check({ ...madeBy, ignoreCase: true }, requirement)
    assert.ok(ignoring.ok)
    assert.equal(ignoring.check.status, 'passed')
    only.page.browser.connected = false
    const lost = await only.session.check(madeBy, requirement, { timeoutMs: 2000 })
    assert.ok(lost.ok)
    assert.equal(lost.check.failure?.class, 'session_lost')
    assert.match(lost.check.failure?.message ?? '', /^The browser of member was gone, so Retest could not run the host check\.$/)
    assert.equal(lost.check.attempts, 1, 'the browser was asked about before the first read, and the check stopped there')
  })
})

// C-111 in an agent session, on the fake browser: a session gives a file input files and the picker a click opens its
// files, each file by its absolute path, and drags one element to another, through the commands a test sends. A file
// given by its content is refused by name, so no bytes cross a session's calls. Closing the page and a screenshot
// comparison are refused by name as the action is read. tests/integration/agent-sessions.test.ts proves the same on a
// real browser.
describe("an agent session's files and drags (C-111)", () => {
  async function openSession(t: TestContext): Promise<{ session: AgentSession; page: AgentFakePage }> {
    const { launch, browsers } = agentFakeLauncher()
    const host = withStandInBrowsers(new AgentHost({
      targets: { chrome: { engine: 'chromium', executablePath: '/fake/chrome' } },
      budget: new SessionBudget({ perOwner: 4, host: 8 }),
      logFolder: '/tmp/retest-agent-unit-logs',
      timeouts: { setup: 2000, action: 1000, navigation: 1000, assertion: 300, cleanup: 300 },
    }), { chromium: launch })
    t.after(() => host.close())
    const opened = await host.open({ owner: 'agent-1', app: 'owner', purpose: 'discovery', target: 'chrome', engine: 'chromium', baseUrl: 'http://127.0.0.1:4173' })
    assert.ok(opened.ok, opened.ok ? '' : opened.failure.message)
    const page = browsers.at(-1)?.pages.at(-1)
    assert.ok(page !== undefined)
    page.show([
      { testId: 'report', role: 'textbox', name: 'Report', text: '' },
      { testId: 'upload', role: 'button', name: 'Upload', text: 'Upload' },
      { testId: 'card', text: 'Card' },
      { testId: 'slot', text: 'Drop here' },
    ])
    return { session: opened.session, page }
  }

  function fileIn(t: TestContext, name: string, content: string): string {
    const folder = mkdtempSync(join(tmpdir(), 'retest-agent-files-'))
    t.after(() => rmSync(folder, { recursive: true, force: true }))
    const path = join(folder, name)
    writeFileSync(path, content)
    return path
  }

  // Gives the fake page file pickers: each arm hands over the picker `opens` gives, and says when it was let go of.
  function withPickers(page: AgentFakePage, opens: () => Promise<{ id: string; multiple: boolean }>): { released: number } {
    const counted = { released: 0 }
    const armFileChooser = (): ChooserArm => ({ opened: opens(), release: () => (counted.released += 1) })
    Object.defineProperty(page, 'files', { value: { armFileChooser }, configurable: true })
    return counted
  }

  test('reads files as absolute paths, a list as a list, and refuses a file by content by name and a relative path as usage', () => {
    const one = readCommand({ kind: 'setInputFiles', locator: { by: 'testId', value: 'report' }, files: '/work/report.pdf' })
    assert.ok(one.ok)
    assert.deepEqual(one.command, { kind: 'setInputFiles', locator: { by: 'testId', value: 'report' }, files: [{ path: '/work/report.pdf', folder: '/work' }] })
    const list = readCommand({ kind: 'setInputFiles', locator: { by: 'testId', value: 'report' }, files: ['/work/a.txt', '/work/b.txt'] })
    assert.ok(list.ok && list.command.kind === 'setInputFiles')
    assert.equal(list.command.list, true)
    const content = readCommand({ kind: 'setInputFiles', locator: { by: 'testId', value: 'report' }, files: { name: 'a.txt', mimeType: 'text/plain', buffer: 'aGVsbG8=' } })
    assert.ok(!content.ok)
    assert.deepEqual([content.failure.class, content.failure.details?.['refused']], ['unsupported', 'file-content'])
    assert.equal(content.failure.message, 'setInputFiles() in an agent session takes files by absolute path only, so Retest gave none. Write the file to disk and give its path.')
    const relative = readCommand({ kind: 'chooseFiles', locator: { by: 'testId', value: 'upload' }, files: 'report.pdf' })
    assert.ok(!relative.ok)
    assert.equal(relative.failure.class, 'usage')
    const chosen = readCommand({ kind: 'chooseFiles', locator: { by: 'testId', value: 'upload' }, files: '/work/report.pdf' })
    assert.ok(chosen.ok)
    assert.deepEqual([chosen.command, chosen.chosen], [{ kind: 'click', locator: { by: 'testId', value: 'upload' } }, { files: [{ path: '/work/report.pdf', folder: '/work' }], list: false }])
  })

  test('closing the page and a screenshot comparison are refused by name as the action is read', () => {
    const close = readCommand({ kind: 'close' })
    assert.ok(!close.ok)
    assert.deepEqual([close.failure.class, close.failure.details?.['refused'], close.failure.message], ['unsupported', 'close', 'An agent session does not close its page: the page stays open for its lease. End the session with end().'])
    const compared = readCommand({ kind: 'observeScreenshot', name: 'home' })
    assert.ok(!compared.ok)
    assert.deepEqual([compared.failure.class, compared.failure.details?.['refused']], ['unsupported', 'observeScreenshot'])
    assert.match(compared.failure.message, /^An agent session does not compare screenshots: a comparison is a test's check, which keeps its baseline\./)
  })

  test('setInputFiles sends the paths a test would send, through a reference pinned to the input; a missing file sends nothing', async (t) => {
    const { session, page } = await openSession(t)
    const report = fileIn(t, 'report.txt', 'bytes-canary-2047')
    const looked = await session.observe({ by: 'testId', value: 'report' })
    assert.ok(looked.ok)
    const [input] = looked.look.elements
    assert.ok(input !== undefined)
    const given = await session.act({ kind: 'setInputFiles', ref: input.ref, files: [report] })
    assert.ok(given.result.ok, given.result.ok ? '' : given.result.failure.message)
    const sent = page.commands.filter((command) => command.kind === 'setInputFiles')
    assert.deepEqual(sent.map((command) => ('paths' in command ? [command.paths, command.mimeTypes] : [])), [[[report], [null]]])
    assert.equal(JSON.stringify(given).includes('bytes-canary-2047'), false, "the answer holds no file's bytes")
    const missing = await session.act({ kind: 'setInputFiles', locator: { by: 'testId', value: 'report' }, files: join(tmpdir(), 'retest-no-such-file.txt') })
    assert.ok(!missing.result.ok)
    assert.deepEqual([missing.result.failure.class, missing.input], ['usage', 'not_sent'])
    assert.match(missing.result.failure.message, /^setInputFiles\(\) found no file at /)
    assert.equal(page.commands.filter((command) => command.kind === 'setInputFiles').length, 1, 'nothing more was sent')
  })

  test('chooseFiles arms for a picker before its click and gives the picker the paths; a click that opens none gives nothing and says so', async (t) => {
    const { session, page } = await openSession(t)
    const report = fileIn(t, 'report.txt', 'bytes-canary-2047')
    withPickers(page, () => Promise.resolve({ id: 'picker-1', multiple: false }))
    const chosen = await session.act({ kind: 'chooseFiles', locator: { by: 'testId', value: 'upload' }, files: report })
    assert.ok(chosen.result.ok, chosen.result.ok ? '' : chosen.result.failure.message)
    assert.equal(chosen.input, 'sent')
    const sent = page.commands.filter((command) => command.kind === 'click' || command.kind === 'setChooserFiles')
    assert.deepEqual(sent.map((command) => (command.kind === 'setChooserFiles' ? [command.kind, command.chooser, command.paths] : [command.kind])), [['click'], ['setChooserFiles', 'picker-1', [report]]])

    const none = withPickers(page, () => new Promise(() => undefined))
    const unopened = await session.act({ kind: 'chooseFiles', locator: { by: 'testId', value: 'upload' }, files: report }, { timeoutMs: 200 })
    assert.ok(!unopened.result.ok)
    assert.deepEqual([unopened.result.failure.class, unopened.result.failure.details?.['picker'], unopened.input], ['timeout', 'none', 'sent'])
    assert.match(unopened.result.failure.message, /No file picker opened within \d+ ms of the click, so Retest gave no files\./)
    assert.equal(none.released, 1, 'the arm was let go of')
    assert.equal(page.commands.filter((command) => command.kind === 'setChooserFiles').length, 1, 'no files went to any picker the second time')
  })

  test("dragTo sends a test's drag, its target named by a reference resolved to its look's element by its place", async (t) => {
    const { session, page } = await openSession(t)
    const looked = await session.observe({ by: 'testId', value: 'slot' })
    assert.ok(looked.ok)
    const [slot] = looked.look.elements
    assert.ok(slot !== undefined)
    await session.act({ kind: 'dragTo', locator: { by: 'testId', value: 'card' }, target: slot.ref })
    const dragged = page.commands.filter((command) => command.kind === 'dragTo')
    assert.deepEqual(dragged.map((command) => ('target' in command ? [command.locator, command.target] : [])), [[{ by: 'testId', value: 'card' }, { by: 'testId', value: 'slot', pick: 0 }]])
  })
})

// The session library's extras that stay out of 0.6.0 (C-109, C-115, C-117, C-118, C-119): each is refused where an
// agent meets it, by name, in the words of the other left-out refusals, and a name that is nobody's still meets
// "unknown key" or "unknown option". Nothing refused reaches a browser.
describe('the session extras that stay out of 0.6.0', () => {
  const sandbox = 'it can turn off the sandbox or the popup blocker, or open a debugging port'
  const targets: ReadonlyMap<string, AgentTarget> = new Map([['chrome', { engine: 'chromium', executablePath: '/fake/chrome' }]])

  function hostOptions(): AgentHostOptions {
    return {
      targets: { chrome: { engine: 'chromium', executablePath: '/fake/chrome' } },
      budget: new SessionBudget({ perOwner: 4, host: 8 }),
      logFolder: '/tmp/retest-agent-unit-logs',
      timeouts: { setup: 2000, action: 1000, navigation: 1000, assertion: 300, cleanup: 300 },
    }
  }

  function request(overrides: Record<string, unknown> = {}): AgentOpenRequest & Record<string, unknown> {
    return { owner: 'agent-1', app: 'owner', purpose: 'discovery', target: 'chrome', engine: 'chromium', baseUrl: 'http://127.0.0.1:4173', ...overrides }
  }

  async function openSession(t: TestContext): Promise<{ session: AgentSession; page: AgentFakePage }> {
    const { launch, browsers } = agentFakeLauncher()
    const host = withStandInBrowsers(new AgentHost(hostOptions()), { chromium: launch })
    t.after(() => host.close())
    const opened = await host.open(request())
    assert.ok(opened.ok, opened.ok ? '' : opened.failure.message)
    const page = browsers.at(-1)?.pages.at(-1)
    assert.ok(page !== undefined)
    return { session: opened.session, page }
  }

  // Calls a member by name, as an agent's JavaScript would, and gives the failure it answered with.
  async function answeredFailure(target: object, member: string, args: readonly unknown[]): Promise<Record<string, unknown>> {
    const value: unknown = Reflect.get(target, member)
    assert.equal(typeof value, 'function', member)
    const answer: unknown = typeof value === 'function' ? await Reflect.apply(value, target, args) : undefined
    assert.ok(isPlainObject(answer) && answer['ok'] === false, `${member} answered ${JSON.stringify(answer)}`)
    const failure = answer['failure']
    assert.ok(isPlainObject(failure))
    return failure
  }

  test("C-109: a session host's launch options are refused by name, on the host and on a target, and a target's own key is sent to the target", () => {
    const base = hostOptions()
    const asked = (extra: Record<string, unknown>): string | undefined => hostOptionsProblem({ ...base, ...extra })?.message
    assert.equal(asked({ slowMo: 50 }), 'The agent host: slowMo: slowMo is not in Retest.')
    assert.equal(asked({ channel: 'chrome' }), 'The agent host: channel: a target takes it, under targets.<name>.channel.')
    assert.equal(asked({ targets: { chrome: { engine: 'chromium', channel: 'chrome' } } }), undefined, 'a target may name a Chromium channel, as a run starts Chrome')
    assert.equal(asked({ targets: { chrome: { engine: 'chromium', channel: 'safari' } } }), 'The agent host: targets.chrome.channel: expected one of chrome, chrome-beta, chrome-dev, chrome-canary, msedge, msedge-beta, msedge-dev, msedge-canary, received "safari".')
    assert.equal(asked({ timeout: 5000 }), "The agent host: timeout: timeout is not in Retest. The host's timeouts.setup is how long a launch may take.")
    assert.equal(asked({ tracesDir: '/tmp/traces' }), "The agent host: tracesDir: tracesDir is not in Retest: Playwright's trace keeps what a session typed, a secret among it, in a file Retest does not redact (R1).")
    assert.equal(asked({ headless: false }), 'The agent host: headless: a target takes it, under targets.<name>.headless.')
    assert.equal(asked({ targets: { chrome: { engine: 'chromium', executablePath: '/fake/chrome', args: ['--no-sandbox'] } } }), `The agent host: targets.chrome.args: args is not in Retest: ${sandbox}.`)
    assert.equal(asked({ targets: { chrome: { engine: 'chromium', executablePath: '/fake/chrome', chromiumSandbox: false } } }), `The agent host: targets.chrome.chromiumSandbox: chromiumSandbox is not in Retest: ${sandbox}.`)
    // A name that is nobody's still meets the generic sentence.
    assert.equal(asked({ colour: 'blue' }), 'The agent host: colour: unknown key.')
    assert.equal(asked({ targets: { chrome: { engine: 'chromium', executablePath: '/fake/chrome', colour: 'blue' } } }), 'The agent host: targets.chrome.colour: unknown key.')
    const withDevtools = { ...base, devtools: true }
    assert.throws(
      () => new AgentHost(withDevtools),
      (error: unknown) => error instanceof AgentHostError && error.failure.class === 'usage' && error.message === 'The agent host: devtools: devtools is not in Retest.',
    )
  })

  test("C-115: a proxy or emulation on a session's open request is refused by name, and nothing is launched", async (t) => {
    const emulation = 'emulation for an agent session is not in Retest. A session opens on the viewport its request names'
    assert.equal(openProblem(request({ proxy: { server: 'http://proxy.test:3128' } }), targets)?.message, 'The open request: proxy: a proxy for an agent session is not in Retest.')
    for (const key of ['emulation', 'isMobile', 'hasTouch', 'deviceScaleFactor', 'userAgent', 'locale', 'timezoneId', 'colorScheme']) {
      assert.equal(openProblem(request({ [key]: true }), targets)?.message, `The open request: ${key}: ${emulation}.`, key)
    }
    assert.equal(openProblem(request({ colour: 'blue' }), targets)?.message, 'The open request: colour: unknown key.')
    const { launch, browsers } = agentFakeLauncher()
    const host = withStandInBrowsers(new AgentHost(hostOptions()), { chromium: launch })
    t.after(() => host.close())
    const opened = await host.open(request({ isMobile: true, proxy: { server: 'http://proxy.test:3128' } }))
    assert.ok(!opened.ok)
    assert.equal(opened.failure.class, 'usage')
    assert.equal(opened.failure.message, `The open request has 2 problems:\n  isMobile: ${emulation}\n  proxy: a proxy for an agent session is not in Retest`)
    assert.equal(browsers.length, 0)
  })

  test("C-117: frame()'s formats are refused by name and no frame is taken; a name that is nobody's is unknown", async (t) => {
    const { session, page } = await openSession(t)
    let shots = 0
    const shoot = page.screenshot.bind(page)
    page.screenshot = async () => {
      shots += 1
      return shoot()
    }
    const oneFrame = 'a frame is one PNG of the page as the driver encoded it'
    for (const option of ['format', 'quality', 'maxWidth', 'type', 'scale', 'fullPage', 'clip']) {
      const refused = await answeredFailure(session, 'frame', [{ [option]: 1 }])
      assert.deepEqual(refused, { class: 'unsupported', message: `session.frame({ ${option} }) is not in Retest: ${oneFrame}.`, details: { option } }, option)
    }
    assert.equal((await answeredFailure(session, 'frame', [{ timeout: 500 }]))['message'], 'session.frame({ timeout }) is not in Retest. Give its time as timeoutMs.')
    assert.deepEqual(await answeredFailure(session, 'frame', [{ colour: 'blue' }]), { class: 'usage', message: 'Unknown frame() option "colour". Its option is timeoutMs.', details: { option: 'colour' } })
    assert.equal(shots, 0)
    const framed = await session.frame({ timeoutMs: 500 })
    assert.ok(framed.ok)
    assert.equal(framed.frame.format, 'png')
    assert.equal(shots, 1)
  })

  test('C-118: downloads in a session are refused by name, at open and as a member, never a TypeError', async (t) => {
    const instead = 'A test catches a download with page.download().'
    for (const key of ['downloads', 'acceptDownloads']) {
      assert.equal(openProblem(request({ [key]: key === 'downloads' ? '/tmp/downloads' : true }), targets)?.message, `The open request: ${key}: a download folder for an agent session is not in Retest. ${instead}`, key)
    }
    const { session } = await openSession(t)
    assert.deepEqual(await answeredFailure(session, 'downloads', []), { class: 'unsupported', message: `session.downloads() is not in Retest. ${instead}`, details: { member: 'session.downloads' } })
    assert.ok(!Object.keys(session).includes('downloads'))
  })

  test('C-119: diagnostics() in a session is refused by name and points to the look, never a TypeError', async (t) => {
    const { session } = await openSession(t)
    assert.deepEqual(await answeredFailure(session, 'diagnostics', []), {
      class: 'unsupported',
      message: "session.diagnostics() is not in Retest. A look through retest session look or retest mcp shows the page's console errors and failed requests.",
      details: { member: 'session.diagnostics' },
    })
    assert.equal(session.state, 'open')
  })
})

// The reference rules an agent session holds every element reference to, on their own: a reference is good only in
// the session that served its look, while that look is kept, on the document the look read, and for a place its list
// has. Each refusal is a usage failure naming why, and none needs the page.
describe('element references and look matching', () => {
  const buttons = { by: 'role', role: 'button' } as const
  const three = observationOf([
    { text: 'Save', visible: true },
    { text: 'Cancel', visible: true },
    { text: 'Delete', visible: false },
  ])

  function refusalOf(looks: SessionLooks, ref: unknown): string | undefined {
    const resolved = looks.resolve(ref)
    if (resolved.ok) return undefined
    const reason = resolved.failure.details?.['refused']
    assert.equal(resolved.failure.class, 'usage')
    return typeof reason === 'string' ? reason : 'none'
  }

  // The keys a driver gives the three buttons, one for each.
  const threeKeys = ['b0', 'b1', 'b2']

  describe('element references', () => {
    test('a reference of a current look resolves to its look and place', () => {
      const looks = new SessionLooks('k3v9q0x2mb:owner')
      const look = looks.serve(buttons, three, looks.generation, threeKeys)
      assert.equal(look.observationId, 'o1')
      const resolved = looks.resolve({ sessionId: 'k3v9q0x2mb:owner', observationId: 'o1', element: 2 })
      assert.ok(resolved.ok)
      assert.equal(resolved.element, 2)
      assert.deepEqual(elementRecipe(resolved.look.locator, resolved.element), { by: 'role', role: 'button', pick: 2 })
    })

    test("another session's reference is refused, even when this session served a look with the same id", () => {
      const discovery = new SessionLooks('aaaaaaaaaa:owner')
      const reproduction = new SessionLooks('bbbbbbbbbb:owner')
      discovery.serve(buttons, three, 0, threeKeys)
      reproduction.serve(buttons, three, 0, threeKeys)
      const resolved = reproduction.resolve({ sessionId: 'aaaaaaaaaa:owner', observationId: 'o1', element: 0 })
      assert.ok(!resolved.ok)
      assert.equal(resolved.failure.details?.['refused'], 'other-session')
      assert.match(resolved.failure.message, /^o1\.e0 of aaaaaaaaaa:owner belongs to the session "aaaaaaaaaa:owner", not to "bbbbbbbbbb:owner"\./)
    })

    test('a look the session never served, and one it no longer keeps, are refused apart', () => {
      const looks = new SessionLooks('k3v9q0x2mb:owner', 2)
      looks.serve(buttons, three, 0, threeKeys)
      looks.serve(buttons, three, 0, threeKeys)
      looks.serve(buttons, three, 0, threeKeys)
      assert.equal(refusalOf(looks, { sessionId: looks.sessionId, observationId: 'o1', element: 0 }), 'expired')
      assert.equal(refusalOf(looks, { sessionId: looks.sessionId, observationId: 'o2', element: 0 }), undefined)
      assert.equal(refusalOf(looks, { sessionId: looks.sessionId, observationId: 'o9', element: 0 }), 'unknown-look')
      assert.equal(refusalOf(looks, { sessionId: looks.sessionId, observationId: 'first', element: 0 }), 'unknown-look')
    })

    test('every look taken before the page opened another document is stale', () => {
      const looks = new SessionLooks('k3v9q0x2mb:owner')
      looks.serve(buttons, three, looks.generation, threeKeys)
      looks.nextDocument()
      const resolved = looks.resolve({ sessionId: looks.sessionId, observationId: 'o1', element: 0 })
      assert.ok(!resolved.ok)
      assert.equal(resolved.failure.details?.['refused'], 'new-document')
      assert.match(resolved.failure.message, /the page opened another document since it was taken/)
      looks.serve(buttons, three, looks.generation, threeKeys)
      assert.equal(refusalOf(looks, { sessionId: looks.sessionId, observationId: 'o2', element: 0 }), undefined)
    })

    test('a look that saw the page open another document while it was taken is stale as it is served', () => {
      const looks = new SessionLooks('k3v9q0x2mb:owner')
      const startedOn = looks.generation
      looks.nextDocument()
      looks.serve(buttons, three, startedOn, threeKeys)
      const resolved = looks.resolve({ sessionId: looks.sessionId, observationId: 'o1', element: 0 })
      assert.ok(!resolved.ok)
      assert.match(resolved.failure.message, /while it was taken/)
    })

    test('a place past the end of the list is refused', () => {
      const looks = new SessionLooks('k3v9q0x2mb:owner')
      looks.serve(buttons, three, 0, threeKeys)
      assert.equal(refusalOf(looks, { sessionId: looks.sessionId, observationId: 'o1', element: 3 }), 'no-element')
    })

    test('a reference of the wrong shape is refused without naming a session', () => {
      const looks = new SessionLooks('k3v9q0x2mb:owner')
      for (const value of [undefined, 'o1.e0', { sessionId: looks.sessionId, observationId: 'o1' }, { sessionId: looks.sessionId, observationId: 'o1', element: -1 }, { sessionId: looks.sessionId, observationId: 'o1', element: 0.5 }, { sessionId: looks.sessionId, observationId: 'o1', element: 0, extra: true }]) {
        assert.equal(refusalOf(looks, value), 'malformed')
        assert.equal(isElementRef(value), false)
      }
    })

    test('a page look gets an id and lists nothing, so it hands out no reference', () => {
      const looks = new SessionLooks('k3v9q0x2mb:owner')
      assert.equal(looks.servePage(), 'o1')
      looks.serve(buttons, three, 0, threeKeys)
      assert.equal(refusalOf(looks, { sessionId: looks.sessionId, observationId: 'o1', element: 0 }), 'unknown-look')
      assert.equal(refusalOf(looks, { sessionId: looks.sessionId, observationId: 'o2', element: 0 }), undefined)
    })

    test('a locator that keeps one match by its own pick names that match', () => {
      assert.deepEqual(elementRecipe({ by: 'role', role: 'button', pick: 'last' }, 0), { by: 'role', role: 'button', pick: 'last' })
    })
  })

  describe('matches a look saw', () => {
    test('the same list is the same, whatever a field holds now', () => {
      const field = observationOf([{ text: '', visible: true }], 'before')
      assert.equal(sameMatches(field, observationOf([{ text: '', visible: true }], 'after')), true)
    })

    test('an element added, removed, reworded or hidden is a change, and says which', () => {
      assert.equal(sameMatches(three, observationOf([{ text: 'Save', visible: true }])), false)
      assert.equal(changedMatches(three, observationOf([{ text: 'Save', visible: true }])), 'it saw 3 matches and the page now has 1')
      const reworded = observationOf([{ text: 'Save', visible: true }, { text: 'Close', visible: true }, { text: 'Delete', visible: false }])
      assert.equal(sameMatches(three, reworded), false)
      assert.equal(changedMatches(three, reworded), 'element 1 changed')
      const shown = observationOf([{ text: 'Save', visible: true }, { text: 'Cancel', visible: true }, { text: 'Delete', visible: true }])
      assert.equal(sameMatches(three, shown), false)
    })
  })
})

// A reference becomes a durable recipe only when a read proves the recipe finds the referenced element itself: a recipe
// that keeps a match by its place is not durable; a keyed read must show the recipe's one element is the node the look
// listed at the reference's place; without keys, only the look's own locator finding one element is proven.
describe('durable and keyed recipes', () => {
  const buttons = { by: 'role', role: 'button' } as const

  describe('durable recipes', () => {
    test('a recipe that keeps a match by its place, at any step, is not durable', () => {
      for (const pick of ['first', 'last', 0, 2, -1] as const) {
        const problem = durableRecipeProblem({ by: 'role', role: 'button', pick })
        assert.equal(problem?.class, 'usage', String(pick))
        assert.equal(problem?.details?.['refused'], 'placed')
      }
      assert.equal(durableRecipeProblem({ by: 'text', text: 'Save', within: [{ by: 'testId', value: 'row', pick: 1 }] })?.details?.['refused'], 'placed')
    })

    test('a recipe by test id, role and name, label, text, placeholder or scope is durable', () => {
      assert.equal(durableRecipeProblem({ by: 'testId', value: 'save-task' }), undefined)
      assert.equal(durableRecipeProblem({ by: 'role', role: 'button', name: 'Save' }), undefined)
      assert.equal(durableRecipeProblem({ by: 'label', text: 'Title' }), undefined)
      assert.equal(durableRecipeProblem({ by: 'role', role: 'button', name: 'Delete', within: [{ by: 'testId', value: 'row-2' }] }), undefined)
    })

    test('a recipe the page cannot read is refused as such', () => {
      assert.match(durableRecipeProblem({ by: 'css', selector: 'text=Save' })?.message ?? '', /^Refused: R9 whole-text\nlocator\(\) takes a CSS or XPath selector/)
    })
  })

  describe('a recipe a keyed read proves', () => {
    // The look listed three buttons, the second and third showing the same text: nodes b and c.
    const look = new SessionLooks('k3v9q0x2mb:owner').serve(buttons, observationOf([
      { text: 'Save', visible: true },
      { text: 'Delete', visible: true },
      { text: 'Delete', visible: true },
    ]), 0, ['node-a', 'node-b', 'node-c'])
    const lookRead = { observation: look.observation, keys: ['node-a', 'node-b', 'node-c'] }

    test('a recipe that finds the very node the look listed at the place names it', () => {
      const recipeRead = { observation: observationOf([{ text: 'Delete', visible: true }]), keys: ['node-c'] }
      assert.equal(keyedRecipeProblem({ look, element: 2, lookRead, recipeRead, locator: { by: 'testId', value: 'row-2-delete' } }), undefined)
    })

    test('a recipe that finds another node showing the same text is refused, whatever it shows', () => {
      const recipeRead = { observation: observationOf([{ text: 'Delete', visible: true }]), keys: ['node-b'] }
      const problem = keyedRecipeProblem({ look, element: 2, lookRead, recipeRead, locator: { by: 'testId', value: 'row-1-delete' } })
      assert.equal(problem?.details?.['refused'], 'other-element')
      assert.match(problem?.message ?? '', /^getByTestId\('row-1-delete'\) finds an element showing "Delete", and it is not the element o1\.e2 names, which shows "Delete"\./)
    })

    test('a look whose node left its place is stale, even when the page shows the same texts', () => {
      const moved = { observation: look.observation, keys: ['node-a', 'node-c', 'node-b'] }
      const recipeRead = { observation: observationOf([{ text: 'Delete', visible: true }]), keys: ['node-c'] }
      assert.equal(keyedRecipeProblem({ look, element: 2, lookRead: moved, recipeRead, locator: { by: 'testId', value: 'row-2-delete' } })?.details?.['refused'], 'changed')
    })

    test('a recipe that finds nothing, or several, names nothing', () => {
      assert.equal(keyedRecipeProblem({ look, element: 0, lookRead, recipeRead: { observation: observationOf([]), keys: [] }, locator: { by: 'testId', value: 'gone' } })?.class, 'not_found')
      const several = keyedRecipeProblem({ look, element: 1, lookRead, recipeRead: { observation: observationOf([{ text: 'Delete', visible: true }, { text: 'Delete', visible: true }]), keys: ['node-b', 'node-c'] }, locator: { by: 'text', text: 'Delete' } })
      assert.equal(several?.class, 'ambiguous')
      assert.equal(several?.details?.['count'], 2)
    })
  })
})
