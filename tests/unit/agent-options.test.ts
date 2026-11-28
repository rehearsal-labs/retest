import type { TestContext } from 'node:test'
import type { AgentHostOptions, AgentOpenRequest } from '../../src/agent/host.ts'
import type { AgentSession } from '../../src/agent/session.ts'
import type { WebEngine } from '../../src/browser/contract.ts'
import type { DiagnosticSink, Observation } from '../../src/diagnostics/observations.ts'
import type { AgentFakeOptions, AgentFakePage } from './agent-fakes.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { diagnosticEntryLimit, diagnosticTextLimit } from '../../src/agent/diagnostics.ts'
import { AgentHost } from '../../src/agent/host.ts'
import { readProxyServer } from '../../src/config/read-apps.ts'
import { refusedOptions } from '../../src/browser/firefox/browser.ts'
import { webKitScreen } from '../../src/browser/webkit/screen.ts'
import { SessionBudget } from '../../src/runner/sessions.ts'
import { AgentDiagnosedPage, AgentFramedPage, AgentTreePage, agentFakeLauncher, fakeScope, settle } from './agent-fakes.ts'

// What an agent session takes at open and between calls, with a fake browser: a proxy and a whole screen reach the page's
// new context as asked, a driver that cannot honour them refuses the open by name and the session goes back; a secret a
// host sets after it was built is typed on the origins that stand at each fill, and hidden from then on, in what a look
// taken before would send or show too; a live frame source encodes as asked on Chrome's driver and refuses on another;
// and what the page said and asked for comes back per read, redacted when read, bounded, and stopped with the session.

type Opened = { host: AgentHost; session: AgentSession; page: AgentFakePage }

function fakeHost(t: TestContext, engine: WebEngine, fake: AgentFakeOptions = {}, options: Partial<AgentHostOptions> = {}): { host: AgentHost; lastPage: () => AgentFakePage | undefined } {
  const { launch, browsers } = agentFakeLauncher(fake)
  const host = new AgentHost({
    targets: { browser: { engine, executablePath: `/fake/${engine}` } },
    budget: new SessionBudget({ perOwner: 4, host: 8 }),
    logFolder: '/tmp/retest-agent-unit-logs',
    launchers: { [engine]: launch },
    timeouts: { setup: 2000, action: 1000, navigation: 1000, assertion: 300, cleanup: 300 },
    ...options,
  })
  t.after(() => host.close())
  return { host, lastPage: () => browsers.at(-1)?.pages.at(-1) }
}

function request(engine: WebEngine, asked: Partial<AgentOpenRequest> = {}): AgentOpenRequest {
  return { owner: 'agent-1', app: 'owner', purpose: 'discovery', target: 'browser', engine, baseUrl: 'http://127.0.0.1:4173', ...asked }
}

async function openOn(t: TestContext, engine: WebEngine, fake: AgentFakeOptions = {}, asked: Partial<AgentOpenRequest> = {}, options: Partial<AgentHostOptions> = {}): Promise<Opened> {
  const { host, lastPage } = fakeHost(t, engine, fake, options)
  const opened = await host.open(request(engine, asked))
  assert.ok(opened.ok, opened.ok ? '' : opened.failure.message)
  const page = lastPage()
  assert.ok(page !== undefined)
  return { host, session: opened.session, page }
}

const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, touch: true, isMobile: true, userAgent: 'RetestPhone/1.0' }

describe('a proxy per session', () => {
  test("the proxy reaches the page's new context, its address as Retest keeps it", async (t) => {
    const { page } = await openOn(t, 'chromium', {}, { proxy: { server: 'http://127.0.0.1:8080/', bypass: ['<-loopback>'] } })
    assert.deepEqual(page.options.proxy, { server: 'http://127.0.0.1:8080', bypass: ['<-loopback>'] })
  })

  test('a proxy address with a user name or password is refused before anything starts, and no message quotes it', async (t) => {
    const { host, lastPage } = fakeHost(t, 'chromium')
    const opened = await host.open(request('chromium', { proxy: { server: 'http://ada:s3cret-pass@127.0.0.1:8080', bypass: ['a;b'] } }))
    assert.ok(!opened.ok)
    assert.equal(opened.failure.class, 'usage')
    assert.match(opened.failure.message, /proxy\.server: holds a user name or password, and Retest does not sign in to a proxy/)
    assert.match(opened.failure.message, /proxy\.bypass\.0: expected one rule/)
    const comma = await host.open(request('chromium', { proxy: { server: 'http://127.0.0.1:8080', bypass: ['a.test,*'] } }))
    assert.ok(!comma.ok)
    assert.match(comma.failure.message, /proxy\.bypass\.0: expected one rule, received "a\.test,\*"/, 'Chrome would read a comma as two rules, the second sending everything around the proxy')
    assert.equal(opened.failure.message.includes('s3cret-pass'), false)
    assert.equal(lastPage(), undefined, 'no page was opened')
  })

  test('a proxy whose host holds ";", "," or "=", which Chrome reads as marks of its rules, is refused, and so is its config', async (t) => {
    const { host, lastPage } = fakeHost(t, 'chromium')
    for (const server of ['http://x=y;z:8080', 'http://a,b:8080', 'http://a;b:8080', 'http://http=a:8080']) {
      const opened = await host.open(request('chromium', { proxy: { server, bypass: [] } }))
      assert.ok(!opened.ok, server)
      assert.equal(opened.failure.class, 'usage')
      assert.match(opened.failure.message, /proxy\.server: /, server)
      const read = readProxyServer(server)
      assert.ok(!read.ok, server)
    }
    const marked = readProxyServer('http://x=y;z:8080')
    assert.ok(!marked.ok)
    assert.equal(marked.problem, 'has a host with ";", "," or "=", which Chrome reads as marks of its proxy rules. Give a host name or an address')
    assert.deepEqual(readProxyServer('http://proxy.local:8080'), { ok: true, server: 'http://proxy.local:8080' })
    assert.equal(lastPage(), undefined)
  })

  test("Firefox's driver refuses a proxy by name before any page opens, and the session goes back to the budget", async (t) => {
    const { host, lastPage } = fakeHost(t, 'firefox', { refuses: refusedOptions }, { budget: new SessionBudget({ perOwner: 1, host: 1 }) })
    const refused = await host.open(request('firefox', { proxy: { server: 'http://127.0.0.1:8080', bypass: [] } }))
    assert.ok(!refused.ok)
    assert.equal(refused.failure.class, 'unsupported')
    assert.match(refused.failure.message, /^Firefox cannot send one page's requests through a proxy here/)
    assert.equal(lastPage(), undefined, 'no page was opened')
    const opened = await host.open(request('firefox'))
    assert.ok(opened.ok, opened.ok ? '' : `the one session came back: ${opened.failure.message}`)
  })
})

describe('a whole screen at open', () => {
  test("the whole screen reaches the page's new context, and a viewport alone is the screen it was", async (t) => {
    const { page } = await openOn(t, 'chromium', {}, { emulation: phone })
    assert.deepEqual(page.options.emulation, phone)
    const sized = await openOn(t, 'chromium', {}, { viewport: { width: 640, height: 400 } })
    assert.deepEqual(sized.page.options.emulation, { viewport: { width: 640, height: 400 }, deviceScaleFactor: 1, touch: false, isMobile: false })
  })

  test('a viewport beside a screen, a pixel ratio of 0 and an empty user agent are refused, each by name', async (t) => {
    const { host, lastPage } = fakeHost(t, 'chromium')
    const opened = await host.open(request('chromium', { viewport: { width: 640, height: 400 }, emulation: { ...phone, deviceScaleFactor: 0, userAgent: ' ' } }))
    assert.ok(!opened.ok)
    assert.equal(opened.failure.class, 'usage')
    assert.match(opened.failure.message, /give viewport or emulation, not both/)
    assert.match(opened.failure.message, /emulation\.deviceScaleFactor: expected a number above 0, received 0/)
    assert.match(opened.failure.message, /emulation\.userAgent: expected a user agent/)
    assert.equal(lastPage(), undefined)
  })

  test("WebKit's driver refuses a touch screen and a mobile layout by name, and Firefox's a user agent too", async (t) => {
    const webkit = fakeHost(t, 'webkit', { refuses: (options) => { const screen = webKitScreen(options.emulation); return screen.ok ? undefined : screen.failure } })
    const onWebKit = await webkit.host.open(request('webkit', { emulation: phone }))
    assert.ok(!onWebKit.ok)
    assert.equal(onWebKit.failure.class, 'unsupported')
    assert.match(onWebKit.failure.message, /^Retest's WebKit driver cannot emulate a mobile layout or a touch screen\./)
    const firefox = fakeHost(t, 'firefox', { refuses: refusedOptions })
    const onFirefox = await firefox.host.open(request('firefox', { emulation: phone }))
    assert.ok(!onFirefox.ok)
    assert.equal(onFirefox.failure.class, 'unsupported')
    assert.match(onFirefox.failure.message, /^Firefox cannot emulate a touch screen, a mobile layout, another user agent/)
  })
})

describe("a session's own secrets", () => {
  const field = { by: 'testId', value: 'password' } as const
  const fillLate = { kind: 'fill', locator: field, value: { secret: 'late' } } as const
  const home = 'http://127.0.0.1:4173'
  const away = 'http://localhost:5000'

  test('a secret given to a session is typed only on the origins it was given, and each fill takes what stands then', async (t) => {
    const { session, page } = await openOn(t, 'chromium')
    page.show([{ testId: 'password', text: '' }])
    assert.ok((await session.act({ kind: 'goto', url: '/login' })).result.ok)
    const before = await session.act(fillLate)
    assert.ok(!before.result.ok)
    assert.match(before.result.failure.message, /This agent host holds none\./)
    assert.deepEqual(session.setSecret('late', { secret: { value: 'first-value-1' }, origins: [away] }), { ok: true })
    const onBase = await session.act(fillLate)
    assert.ok(!onBase.result.ok, "the session's own base URL is not among the origins it was given")
    assert.equal(onBase.result.failure.class, 'not_actionable')
    assert.equal(onBase.input, 'not_sent')
    assert.match(onBase.result.failure.message, /the page is on http:\/\/127\.0\.0\.1:4173, and it may be typed only on http:\/\/localhost:5000\./)
    page.open(`${away}/sign-in`)
    assert.ok((await session.act(fillLate)).result.ok)
    assert.deepEqual(session.setSecret('late', { secret: { value: 'second-value-2' } }), { ok: true })
    assert.ok((await session.act(fillLate)).result.ok, 'the replaced value is typed')
    assert.deepEqual(session.setSecret('late', { origins: [home] }), { ok: true })
    assert.ok(!(await session.act(fillLate)).result.ok, 'the origins it was given last refuse the page')
    assert.deepEqual(page.typed, [
      { testId: 'password', value: 'first-value-1', secret: 'late' },
      { testId: 'password', value: 'second-value-2', secret: 'late' },
    ])
    const fills = page.commands.flatMap((command) => (command.kind === 'fill' ? [command.passwordOnly] : []))
    assert.deepEqual(fills, [true, true], 'each secret fill goes to the page bound to a password field')
  })

  // Two sessions of one owner, at home, and one of another owner, away, all on one host, each on a page of its own; the
  // first of the owner's is given `a-password`.
  async function twoOwners(t: TestContext, fake: AgentFakeOptions = {}): Promise<{ readonly first: AgentSession; readonly sibling: AgentSession; readonly other: AgentSession; readonly pages: readonly AgentFakePage[] }> {
    const { launch, browsers } = agentFakeLauncher(fake)
    const host = new AgentHost({
      targets: { browser: { engine: 'chromium', executablePath: '/fake/chromium' } },
      budget: new SessionBudget({ perOwner: 4, host: 8 }),
      logFolder: '/tmp/retest-agent-unit-logs',
      launchers: { chromium: launch },
      timeouts: { setup: 2000, action: 1000, navigation: 1000, assertion: 300, cleanup: 300 },
    })
    t.after(() => host.close())
    const first = await host.open(request('chromium', { owner: 'agent-1', baseUrl: home }))
    const sibling = await host.open(request('chromium', { owner: 'agent-1', app: 'member', baseUrl: home }))
    const other = await host.open(request('chromium', { owner: 'agent-2', baseUrl: away }))
    assert.ok(first.ok && sibling.ok && other.ok)
    assert.deepEqual(first.session.setSecret('a-password', { secret: { value: 'a-value-1234' }, origins: [home] }), { ok: true })
    return { first: first.session, sibling: sibling.session, other: other.session, pages: browsers.flatMap((browser) => browser.pages) }
  }

  test("a secret one owner's session was given is no secret to another owner's session, which learns nothing of it", async (t) => {
    const { first, sibling, other, pages } = await twoOwners(t)
    const [mine, siblings, theirs] = pages
    assert.ok(mine !== undefined && siblings !== undefined && theirs !== undefined)
    for (const page of [mine, siblings, theirs]) page.show([{ testId: 'password', text: '' }, { testId: 'shown', text: 'Your pin is a-value-1234' }])
    for (const session of [first, sibling, other]) assert.ok((await session.act({ kind: 'goto', url: '/login' })).result.ok)
    const typed = await other.act({ kind: 'fill', locator: field, value: { secret: 'a-password' } })
    const unknown = await other.act({ kind: 'fill', locator: field, value: { secret: 'never-given' } })
    assert.ok(!typed.result.ok && !unknown.result.ok)
    assert.equal(typed.result.failure.details?.['refused'], 'unknown-secret')
    assert.equal(typed.result.failure.message, unknown.result.failure.message.replace('never-given', 'a-password'), "another owner's secret is refused as a name never given")
    assert.equal(typed.result.failure.message.includes(home), false, "the refusal names none of the other owner's origins")
    assert.equal(theirs.typed.length, 0, 'the other owner typed nothing')
    const shown = await other.observe({ by: 'testId', value: 'shown' })
    assert.ok(shown.ok)
    assert.equal(shown.look.elements[0]?.text, 'Your pin is a-value-1234', "the other owner's page shows its own text, unchanged")
    const guessed = await other.observe({ by: 'text', text: 'a-value-1234' })
    assert.ok(guessed.ok, "a locator holding another owner's secret is a locator like any other")
    assert.deepEqual(guessed.look.locator, { by: 'text', text: 'a-value-1234' }, 'and comes back as it was written')
    for (const answer of [shown, guessed]) assert.equal(/\{\{|a-password/.test(JSON.stringify(answer)), false, 'no placeholder, and no name of the secret')
    assert.equal(JSON.stringify(typed).includes('{{'), false, 'the refused fill holds no placeholder either')
    const hidden = await sibling.observe({ by: 'testId', value: 'shown' })
    assert.ok(hidden.ok)
    assert.equal(hidden.look.elements[0]?.text, 'Your pin is {{a-password}}', "a session of the same owner hides it")
    const refused = await sibling.observe({ by: 'text', text: 'a-value-1234' })
    assert.ok(!refused.ok, "and refuses a locator that holds it")
    assert.match(refused.failure.message, /holds the value of a secret/)
    assert.deepEqual(other.setSecret('a-password', { secret: { value: 'b-value-5678' }, origins: [away] }), { ok: true })
    assert.ok((await other.act({ kind: 'fill', locator: field, value: { secret: 'a-password' } })).result.ok)
    assert.ok((await first.act({ kind: 'fill', locator: field, value: { secret: 'a-password' } })).result.ok)
    assert.deepEqual(mine.typed.map((each) => each.value), ['a-value-1234'], 'each owner types its own value of the same name')
    assert.deepEqual(theirs.typed.map((each) => each.value), ['b-value-5678'])
  })

  test("a check, a whole-page look and a literal placeholder answer for the session's own owner alone", async (t) => {
    const { sibling, other, pages } = await twoOwners(t, { tree: true })
    const [, siblings, theirs] = pages
    assert.ok(siblings !== undefined && theirs !== undefined)
    for (const page of [siblings, theirs]) page.show([{ role: 'button', name: '{{a-password}}', text: 'a-value-1234' }])
    const check = { kind: 'text', id: 'shows-the-pin', text: 'a-value-1234' } as const
    const checked = await other.check(check, { version: 'v1' })
    assert.ok(checked.ok, "a check holding another owner's secret runs as any check does")
    const refusedCheck = await sibling.check(check, { version: 'v1' })
    assert.ok(!refusedCheck.ok)
    assert.match(refusedCheck.failure.message, /holds the value of a secret/)
    const theirLook = await other.observeTree()
    assert.ok(theirLook.ok)
    const [literal] = theirLook.tree.root.children
    assert.equal(literal?.name, '{{a-password}}')
    assert.equal(literal?.hidden, undefined, 'a placeholder of a name the owner does not hold is ordinary text')
    const ownLook = await sibling.observeTree()
    assert.ok(ownLook.ok)
    assert.deepEqual(ownLook.tree.root.children[0]?.hidden, ['name'], 'one of a name the owner holds is marked hidden')
  })

  test("what another owner's page logs comes back unchanged, and a same owner's secret is hidden in it", async (t) => {
    const { other, sibling, pages } = await twoOwners(t, { diagnostics: true })
    const [, siblings, theirs] = pages
    assert.ok(siblings instanceof AgentDiagnosedPage && theirs instanceof AgentDiagnosedPage)
    const logged = { kind: 'console', consoleType: 'log', level: 'info', origin: 'page', text: 'pin a-value-1234', time: Date.UTC(2026, 10, 28) } as const
    theirs.sink?.observe(logged)
    siblings.sink?.observe(logged)
    const theirRead = other.diagnostics()
    const ownRead = sibling.diagnostics()
    assert.ok(theirRead.ok && ownRead.ok)
    const [theirEntry] = theirRead.diagnostics.entries
    const [ownEntry] = ownRead.diagnostics.entries
    assert.ok(theirEntry?.kind === 'console' && ownEntry?.kind === 'console')
    assert.equal(theirEntry.text, 'pin a-value-1234')
    assert.equal(ownEntry.text, 'pin {{a-password}}')
  })

  test('a dropped secret is typed no more and stays hidden, and a replaced value stays hidden in looks and diagnostics', async (t) => {
    const { session, page } = await openOn(t, 'chromium', { diagnostics: true })
    assert.ok(page instanceof AgentDiagnosedPage)
    assert.deepEqual(session.setSecret('late', { secret: { value: 'first-value-1' }, origins: [home] }), { ok: true })
    assert.deepEqual(session.setSecret('late', { secret: { value: 'second-value-2' } }), { ok: true })
    assert.deepEqual(session.dropSecret('late'), { ok: true })
    page.show([{ testId: 'echo', text: 'first-value-1 and second-value-2' }, { testId: 'password', text: '' }])
    const look = await session.observe({ by: 'testId', value: 'echo' })
    assert.ok(look.ok)
    assert.equal(look.look.elements[0]?.text, '{{late}} and {{late}}')
    page.sink?.observe({ kind: 'console', consoleType: 'log', level: 'info', origin: 'page', text: 'first-value-1', time: Date.UTC(2026, 10, 28) })
    const read = session.diagnostics()
    assert.ok(read.ok)
    const [said] = read.diagnostics.entries
    assert.ok(said?.kind === 'console')
    assert.equal(said.text, '{{late}}')
    assert.ok((await session.act({ kind: 'goto', url: '/login' })).result.ok)
    const fill = await session.act(fillLate)
    assert.ok(!fill.result.ok)
    assert.equal(fill.result.failure.details?.['refused'], 'unknown-secret')
    assert.deepEqual(page.typed, [])
    const again = session.dropSecret('late')
    assert.ok(!again.ok)
    assert.equal(again.failure.details?.['refused'], 'not-own-secret')
  })

  test("the host's own secrets keep their names: a session gives none of them, and drops none", async (t) => {
    const { session } = await openOn(t, 'chromium', {}, {}, { secrets: { values: { password: { value: 'correct horse battery staple' } } } })
    const set = session.setSecret('password', { secret: { value: 'another-value' }, origins: [home] })
    assert.ok(!set.ok)
    assert.equal(set.failure.details?.['refused'], 'host-secret')
    const dropped = session.dropSecret('password')
    assert.ok(!dropped.ok)
    assert.match(dropped.failure.message, /is one of the host's secrets/)
  })

  test('a secret given later is hidden in every look from then on, and a look taken before it sends none of it to the page', async (t) => {
    const { session, page } = await openOn(t, 'chromium', { tree: true })
    assert.ok(page instanceof AgentTreePage)
    page.show([{ role: 'button', name: 'tiger-lily-42', testId: 'account', text: 'tiger-lily-42' }])
    const before = await session.observeTree()
    assert.ok(before.ok, before.ok ? '' : before.failure.message)
    const [button] = before.tree.root.children
    assert.equal(button?.name, 'tiger-lily-42', 'the value was no secret yet')
    assert.ok(button?.ref !== undefined)
    assert.deepEqual(session.setSecret('late', { secret: { value: 'tiger-lily-42' }, origins: [home] }), { ok: true })
    const action = await session.act({ kind: 'click', ref: button.ref })
    assert.ok(action.result.ok, action.result.ok ? '' : action.result.failure.message)
    assert.deepEqual(action.locator, { by: 'role', role: 'button', pick: 0 })
    assert.equal(JSON.stringify(page.placings).includes('tiger-lily-42'), false, 'the name the look kept never went to the page')
    const after = await session.observeTree()
    assert.ok(after.ok)
    assert.equal(after.tree.root.children[0]?.name, '{{late}}')
    assert.deepEqual(after.tree.root.children[0]?.hidden, ['name'])
  })

  test('a look whose locator holds a value that has since become a secret is not read again, and nothing is sent', async (t) => {
    const { session, page } = await openOn(t, 'chromium')
    page.show([{ testId: 'account', text: 'tiger-lily-42' }])
    const look = await session.observe({ by: 'text', text: 'tiger-lily-42' })
    assert.ok(look.ok, look.ok ? '' : look.failure.message)
    const [element] = look.look.elements
    assert.ok(element !== undefined)
    assert.deepEqual(session.setSecret('late', { secret: { value: 'tiger-lily-42' }, origins: [home] }), { ok: true })
    const sent = page.commands.length
    const action = await session.act({ kind: 'click', ref: element.ref })
    assert.ok(!action.result.ok)
    assert.equal(action.input, 'not_sent')
    assert.match(action.result.failure.message, /holds the value of a secret/)
    const recipe = await session.recipe(element.ref, { by: 'testId', value: 'account' })
    assert.ok(!recipe.ok)
    assert.match(recipe.failure.message, /holds the value of a secret/)
    assert.equal(page.commands.length, sent, 'the page was asked nothing more')
  })

  test('a change Retest cannot make is refused, quoting no value, and changes nothing; a source given beside an empty value is a source', async (t) => {
    const { session, page } = await openOn(t, 'chromium')
    page.show([{ testId: 'password', text: '' }])
    assert.ok((await session.act({ kind: 'goto', url: '/login' })).result.ok)
    const both = { value: 'long-enough-1', read: async () => 'from-the-source-1' }
    const refusals = [
      session.setSecret('not a name', { secret: { value: 'long-enough-1' }, origins: [home] }),
      session.setSecret('late', {}),
      session.setSecret('late', { origins: [home] }),
      session.setSecret('late', { secret: { value: 'long-enough-1' } }),
      session.setSecret('late', { secret: { value: 'abc' }, origins: [home] }),
      session.setSecret('late', { secret: { value: 'long-enough-1' }, origins: ['localhost:5000/path'] }),
      session.setSecret('late', { secret: { value: 'long-enough-1' }, origins: [] }),
      session.setSecret('late', { secret: both, origins: [home] }),
    ]
    assert.deepEqual(refusals.map((refusal) => (refusal.ok ? 'set' : refusal.failure.class)), Array.from(refusals, () => 'usage'))
    const words = refusals.map((refusal) => (refusal.ok ? '' : refusal.failure.message))
    assert.match(words[2] ?? '', /the session holds no secret "late" yet, so give both its value or source and its origins/)
    assert.match(words[4] ?? '', /shorter than 4 characters/)
    assert.match(words[6] ?? '', /drop it with dropSecret/)
    assert.match(words[7] ?? '', /one of them alone/)
    assert.equal(words.some((message) => message.includes('abc') || message.includes('long-enough-1')), false, 'no refusal quotes a value')
    const refused = await session.act(fillLate)
    assert.match(refused.result.ok ? '' : refused.result.failure.message, /This agent host holds none\./)
    const source = { value: undefined, read: async () => 'from-the-source-1' }
    assert.deepEqual(session.setSecret('late', { secret: source, origins: [home] }), { ok: true })
    assert.ok(!session.setSecret('late', { secret: both }).ok, 'a refused change leaves the source it had')
    assert.ok((await session.act(fillLate)).result.ok)
    assert.deepEqual(page.typed.map((each) => each.value), ['from-the-source-1'])
  })

  test('a CSS selector that tests the value attribute is refused before the page is asked, however it is written', async (t) => {
    const { session, page } = await openOn(t, 'chromium')
    for (const selector of ['input[value^="t"]', 'INPUT[VALUE$=x]', '[\\76 alue*="a"]', 'form :is(input[type=password][value])', '[*|value]', 'input[/**/value^="a"]', 'input[value/**/^="a"]', 'input[/* a */\\76 alue]', 'input[value/* unclosed', 'input[value']) {
      const look = await session.observe({ by: 'css', selector })
      assert.ok(!look.ok, selector)
      assert.equal(look.failure.details?.['refused'], 'value-selector', selector)
    }
    assert.deepEqual(page.commands, [])
    assert.ok((await session.observe({ by: 'css', selector: 'option[data-value="ca"]' })).ok, 'another attribute is no value')
  })
})

describe('dialogs an answer names', () => {
  test('a dialog that showed a value before it became a secret is redacted when an answer names it', async (t) => {
    const { session, page } = await openOn(t, 'chromium')
    page.showDialog('Your code is tiger-lily-42')
    assert.equal(session.answeredDialogs[0]?.message, 'Your code is tiger-lily-42', 'no secret held the value yet')
    assert.deepEqual(session.setSecret('late', { secret: { value: 'tiger-lily-42' }, origins: ['http://127.0.0.1:4173'] }), { ok: true })
    const looked = await session.observePage()
    assert.ok(looked.ok)
    const [named] = looked.dialogs ?? []
    assert.ok(named !== undefined, 'the next answer names the dialog')
    assert.equal(named.message, 'Your code is {{late}}')
    assert.equal(named.words.includes('tiger-lily-42'), false)
    assert.equal(session.answeredDialogs[0]?.message, 'Your code is {{late}}')
  })
})

describe('the host and its secrets of its start', () => {
  test("the host's secrets are read as 0.5.2 read them: a value beside a source is the value, an extra key is left alone, and so are origins for a name the host does not hold", async (t) => {
    const both = { value: 'hunter22', read: async () => 'hunter33' }
    const extra = { value: 'second-22', note: 'kept from an older host' }
    const secrets = { values: { password: both, other: extra }, origins: { ghost: ['http://127.0.0.1:5000'] } }
    const { session, page } = await openOn(t, 'chromium', {}, {}, { secrets })
    page.show([{ testId: 'password', text: '' }])
    assert.ok((await session.act({ kind: 'goto', url: '/login' })).result.ok)
    assert.ok((await session.act({ kind: 'fill', locator: { by: 'testId', value: 'password' }, value: { secret: 'password' } })).result.ok)
    assert.ok((await session.act({ kind: 'fill', locator: { by: 'testId', value: 'password' }, value: { secret: 'other' } })).result.ok)
    assert.deepEqual(page.typed.map((each) => each.value), ['hunter22', 'second-22'])
    const source = { value: undefined, read: async () => 'from-the-source-1' }
    const fromSource = await openOn(t, 'chromium', {}, {}, { secrets: { values: { password: source } } })
    fromSource.page.show([{ testId: 'password', text: '' }])
    assert.ok((await fromSource.session.act({ kind: 'goto', url: '/login' })).result.ok)
    assert.ok((await fromSource.session.act({ kind: 'fill', locator: { by: 'testId', value: 'password' }, value: { secret: 'password' } })).result.ok, 'a source beside an empty value is the source')
    assert.deepEqual(fromSource.page.typed.map((each) => each.value), ['from-the-source-1'])
  })

  test("a refusal after the host stopped is redacted, as every answer is", async (t) => {
    const { host, session } = await openOn(t, 'chromium', { diagnostics: true }, {}, { secrets: { values: { password: { value: 'hunter22' } } } })
    host.stop({ class: 'interrupted', message: 'Stopped while typing hunter22.' })
    await session.ended
    for (const answer of [session.diagnostics(), session.frameSource(), await session.frame(), session.setSecret('late', { secret: { value: 'late-value-1' }, origins: ['http://127.0.0.1:4173'] })]) {
      assert.ok(!answer.ok)
      assert.equal(answer.failure.message.includes('hunter22'), false, answer.failure.message)
      assert.match(answer.failure.message, /\{\{password\}\}/)
    }
  })
})

describe('frames a dashboard can afford', () => {
  const capture = { fps: 5, clock: () => 0, deliver: () => undefined, ended: () => undefined, timeoutMs: 1000 }

  test('a JPEG source at a quality and a width reaches the driver as asked, and a source asked for nothing as before', async (t) => {
    const { session, page } = await openOn(t, 'chromium', { frameSource: true })
    assert.ok(page instanceof AgentFramedPage)
    for (const options of [{ format: 'jpeg', quality: 60, maxWidth: 480 }, { format: 'png', maxWidth: 320 }, undefined] as const) {
      const granted = session.frameSource(options)
      assert.ok(granted.ok, granted.ok ? '' : granted.failure.message)
      await granted.source.stop(300)
    }
    assert.deepEqual(page.encodings, [{ format: 'jpeg', quality: 60, maxWidth: 480 }, { format: 'png', maxWidth: 320 }, undefined])
  })

  test('a session gives one live frame source at a time, and another once the one it gave has stopped or its capture ended', async (t) => {
    const { session, page } = await openOn(t, 'chromium', { frameSource: true })
    assert.ok(page instanceof AgentFramedPage)
    const first = session.frameSource()
    assert.ok(first.ok)
    assert.deepEqual(await first.source.start(capture), { ok: true, mode: 'screencast' })
    const second = session.frameSource({ format: 'png' })
    assert.ok(!second.ok)
    assert.equal(second.failure.details?.['refused'], 'frame-source-live')
    await first.source.stop(300)
    const third = session.frameSource({ format: 'png' })
    assert.ok(third.ok, third.ok ? '' : third.failure.message)
    let ended = ''
    assert.deepEqual(await third.source.start({ ...capture, ended: (reason) => { ended = reason } }), { ok: true, mode: 'screencast' })
    assert.ok(!session.frameSource().ok, 'the started source is live')
    page.sources[1]?.end('the page went')
    assert.equal(ended, 'the page went', 'the one who started it hears its end')
    assert.ok(session.frameSource().ok, 'a source whose capture ended is live no more')
    assert.equal(page.sources.length, 3)
  })

  test('a second start of a running source leaves it live, and a source whose start failed is live no more', async (t) => {
    const { session, page } = await openOn(t, 'chromium', { frameSource: true })
    assert.ok(page instanceof AgentFramedPage)
    const first = session.frameSource()
    assert.ok(first.ok)
    assert.deepEqual(await first.source.start(capture), { ok: true, mode: 'screencast' })
    const again = await first.source.start(capture)
    assert.equal(again.ok, false, 'a source captures once')
    const refused = session.frameSource()
    assert.ok(!refused.ok, 'the first capture still runs, so its source is still live')
    assert.equal(refused.failure.details?.['refused'], 'frame-source-live')
    await first.source.stop(300)
    const failing = session.frameSource()
    assert.ok(failing.ok)
    const driven = page.sources[1]
    assert.ok(driven !== undefined)
    driven.refusing = 'Chrome would not start the screencast.'
    assert.deepEqual(await failing.source.start(capture), { ok: false, reason: 'Chrome would not start the screencast.' })
    assert.ok(session.frameSource().ok, 'a source whose start failed is live no more')
  })

  test('a quality for a PNG, past 100 or not whole, and a width of 0 are refused, and no source is made', async (t) => {
    const { session, page } = await openOn(t, 'chromium', { frameSource: true })
    assert.ok(page instanceof AgentFramedPage)
    const asked = [{ format: 'png', quality: 50 }, { quality: 101 }, { quality: 50.5 }, { maxWidth: 0 }] as const
    for (const options of asked) {
      const refused = session.frameSource(options)
      assert.ok(!refused.ok, JSON.stringify(options))
      assert.equal(refused.failure.class, 'usage')
    }
    assert.equal(page.sources.length, 0)
  })

  test("a driver other than Chrome's refuses frame options by name, and gives its source without them", async (t) => {
    const { session, page } = await openOn(t, 'firefox', { frameSource: true })
    assert.ok(page instanceof AgentFramedPage)
    const refused = session.frameSource({ maxWidth: 320 })
    assert.ok(!refused.ok)
    assert.equal(refused.failure.class, 'unsupported')
    assert.match(refused.failure.message, /^The firefox driver's live frames take no format, quality or width/)
    assert.ok(session.frameSource().ok)
    assert.deepEqual(page.encodings, [undefined])
  })
})

describe('what the page said and asked for', () => {
  const at = Date.UTC(2026, 10, 28)
  const time = new Date(at).toISOString()

  async function diagnosed(t: TestContext, fake: AgentFakeOptions = {}, options: Partial<AgentHostOptions> = {}): Promise<Opened & { sink: DiagnosticSink }> {
    const opened = await openOn(t, 'chromium', { diagnostics: true, ...fake }, {}, options)
    assert.ok(opened.page instanceof AgentDiagnosedPage)
    const { sink } = opened.page
    assert.ok(sink !== undefined, 'the host started collecting as the session opened')
    return { ...opened, sink }
  }

  function consoleSaid(text: string): Observation {
    return { kind: 'console', consoleType: 'error', level: 'error', origin: 'page', text, time: at }
  }

  test('a read hands over what arrived since the last one, redacted, and each answer names its request', async (t) => {
    const { session, sink } = await diagnosed(t, {}, { secrets: { values: { password: { value: 'hunter22' } } } })
    sink.observe(consoleSaid('Could not save hunter22'))
    sink.observe({ kind: 'runtime_error', key: 'e-1', errorKind: 'uncaught', message: 'Uncaught Error: boom', time: at, stack: [] })
    sink.observe({ kind: 'request', key: 'k-1', method: 'GET', url: 'http://127.0.0.1:4173/items?token=abc', time: at })
    sink.observe({ kind: 'response', key: 'k-1', status: 200, time: at })
    sink.observe({ kind: 'request', key: 'k-2', method: 'POST', url: 'http://127.0.0.1:4173/save', time: at })
    const first = session.diagnostics()
    assert.ok(first.ok, first.ok ? '' : first.failure.message)
    assert.deepEqual(first.diagnostics, {
      sessionId: session.sessionId,
      scope: fakeScope,
      entries: [
        { kind: 'console', level: 'error', text: 'Could not save {{password}}', time },
        { kind: 'page_error', error: 'uncaught', message: 'Uncaught Error: boom', time },
        { kind: 'request', requestId: 'n1', method: 'GET', url: 'http://127.0.0.1:4173/items?…', time },
        { kind: 'response', requestId: 'n1', status: 200, time },
        { kind: 'request', requestId: 'n2', method: 'POST', url: 'http://127.0.0.1:4173/save', time },
      ],
      entriesDropped: 0,
    })
    const second = session.diagnostics()
    assert.ok(second.ok)
    assert.deepEqual(second.diagnostics.entries, [], 'nothing new arrived')
    sink.observe({ kind: 'failed', key: 'k-2', reason: 'net::ERR_CONNECTION_REFUSED', time: at })
    const third = session.diagnostics()
    assert.ok(third.ok)
    assert.deepEqual(third.diagnostics.entries, [{ kind: 'request_failed', requestId: 'n2', reason: 'net::ERR_CONNECTION_REFUSED', time }], 'a later failure names the request a read before listed')
  })

  test(`a read hands over the newest ${diagnosticEntryLimit} entries, and counts the older ones it dropped`, async (t) => {
    const { session, sink } = await diagnosed(t)
    const sent = 2 * diagnosticEntryLimit + 3
    for (let index = 0; index < sent; index += 1) sink.observe(consoleSaid(`message ${index}`))
    const read = session.diagnostics()
    assert.ok(read.ok)
    assert.equal(read.diagnostics.entries.length, diagnosticEntryLimit)
    assert.equal(read.diagnostics.entriesDropped, sent - diagnosticEntryLimit)
    const [oldest] = read.diagnostics.entries
    assert.ok(oldest?.kind === 'console')
    assert.equal(oldest.text, `message ${sent - diagnosticEntryLimit}`)
    const next = session.diagnostics()
    assert.ok(next.ok)
    assert.equal(next.diagnostics.entriesDropped, 0, 'each read counts only what it dropped')
  })

  test(`a text past ${diagnosticTextLimit} code units is cut, and says so`, async (t) => {
    const { session, sink } = await diagnosed(t)
    sink.observe(consoleSaid('x'.repeat(diagnosticTextLimit + 10)))
    sink.observe(consoleSaid('y'.repeat(diagnosticTextLimit * 10)))
    const read = session.diagnostics()
    assert.ok(read.ok)
    assert.deepEqual(read.diagnostics.entries.map((entry) => (entry.kind === 'console' ? [entry.text.length, entry.cut] : [])), [[diagnosticTextLimit, true], [diagnosticTextLimit, true]])
  })

  test('a method is cut as it arrives, and an entry with a cut text says so', async (t) => {
    const { session, sink } = await diagnosed(t)
    sink.observe({ kind: 'request', key: 'k-1', method: 'M'.repeat(10_000), url: 'http://127.0.0.1:4173/', time: at })
    const read = session.diagnostics()
    assert.ok(read.ok)
    const [request] = read.diagnostics.entries
    assert.ok(request?.kind === 'request')
    assert.equal(request.method, 'M'.repeat(32))
    assert.equal(request.cut, true)
  })

  test('a secret set between two reads is hidden in the second', async (t) => {
    const { session, sink } = await diagnosed(t)
    sink.observe(consoleSaid('The token is late-secret-99'))
    assert.deepEqual(session.setSecret('late', { secret: { value: 'late-secret-99' }, origins: ['http://127.0.0.1:4173'] }), { ok: true })
    const read = session.diagnostics()
    assert.ok(read.ok)
    assert.deepEqual(read.diagnostics.entries, [{ kind: 'console', level: 'error', text: 'The token is {{late}}', time }])
  })

  test('a kind the driver has no source for says why, a lost page says so, and a driver that collects nothing is refused by name', async (t) => {
    const { session, sink } = await diagnosed(t, { consoleUnavailable: 'This browser gives no console here.' })
    sink.lost({ kind: 'page_crashed', reason: 'crashed', time: at })
    sink.observe(consoleSaid('after the crash'))
    const read = session.diagnostics()
    assert.ok(read.ok)
    assert.deepEqual(read.diagnostics.unavailable, { console: 'This browser gives no console here.' })
    assert.deepEqual(read.diagnostics.entries, [])
    assert.equal(read.diagnostics.lost, 'The page crashed, and nothing it said or asked for after that was collected.')
    const plain = await openOn(t, 'chromium')
    const refused = plain.session.diagnostics()
    assert.ok(!refused.ok)
    assert.equal(refused.failure.class, 'unsupported')
    assert.match(refused.failure.message, /^The chromium driver collects nothing a page says or asks for/)
  })

  test('a collection that starts after Retest stopped waiting is stopped as it arrives, and its stop that throws goes nowhere', async (t) => {
    const late = Promise.withResolvers<void>()
    const { session, page } = await openOn(t, 'chromium', { diagnostics: true, diagnosticsAfter: late.promise, collectionStopThrows: true }, {}, { timeouts: { setup: 100, action: 1000, navigation: 1000, assertion: 300, cleanup: 300 } })
    assert.ok(page instanceof AgentDiagnosedPage)
    const read = session.diagnostics()
    assert.ok(!read.ok)
    assert.match(read.failure.message, /did not answer within/)
    late.resolve()
    await settle()
    assert.equal(page.stopped, 1, 'the late collection was stopped')
  })

  test('collecting stops as the session ends, and a read after the end is refused', async (t) => {
    const { session, page } = await diagnosed(t)
    assert.ok(page instanceof AgentDiagnosedPage)
    assert.ok((await session.end()).ok)
    assert.equal(page.stopped, 1)
    const read = session.diagnostics()
    assert.ok(!read.ok)
    assert.equal(read.failure.class, 'usage')
  })
})
