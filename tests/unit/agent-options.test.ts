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
import { refusedOptions } from '../../src/browser/firefox/browser.ts'
import { webKitScreen } from '../../src/browser/webkit/screen.ts'
import { SessionBudget } from '../../src/runner/sessions.ts'
import { AgentDiagnosedPage, AgentFramedPage, AgentTreePage, agentFakeLauncher } from './agent-fakes.ts'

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
    assert.equal(opened.failure.message.includes('s3cret-pass'), false)
    assert.equal(lastPage(), undefined, 'no page was opened')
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

describe('a secret a host learns after it is built', () => {
  const field = { by: 'testId', value: 'password' } as const

  test('a secret set after the session opened is typed on its origins, and each fill takes the value and origins that stand then', async (t) => {
    const { host, session, page } = await openOn(t, 'chromium')
    page.show([{ testId: 'password', text: '' }])
    assert.ok((await session.act({ kind: 'goto', url: '/login' })).result.ok)
    const before = await session.act({ kind: 'fill', locator: field, value: { secret: 'late' } })
    assert.ok(!before.result.ok)
    assert.match(before.result.failure.message, /This agent host holds none\./)
    assert.deepEqual(host.setSecret('late', { secret: { value: 'first-value-1' } }), { ok: true })
    assert.ok((await session.act({ kind: 'fill', locator: field, value: { secret: 'late' } })).result.ok)
    assert.deepEqual(host.setSecret('late', { secret: { value: 'second-value-2' } }), { ok: true })
    assert.ok((await session.act({ kind: 'fill', locator: field, value: { secret: 'late' } })).result.ok)
    page.open('http://localhost:5000/sign-in')
    const elsewhere = await session.act({ kind: 'fill', locator: field, value: { secret: 'late' } })
    assert.ok(!elsewhere.result.ok)
    assert.equal(elsewhere.result.failure.class, 'not_actionable')
    assert.equal(elsewhere.input, 'not_sent')
    assert.match(elsewhere.result.failure.message, /the page is on http:\/\/localhost:5000, and it may be typed only on http:\/\/127\.0\.0\.1:4173\./)
    assert.deepEqual(host.setSecret('late', { origins: ['http://localhost:5000'] }), { ok: true })
    assert.ok((await session.act({ kind: 'fill', locator: field, value: { secret: 'late' } })).result.ok, 'the widened origins took it')
    assert.deepEqual(host.setSecret('late', { origins: [] }), { ok: true })
    assert.ok(!(await session.act({ kind: 'fill', locator: field, value: { secret: 'late' } })).result.ok, 'the narrowed origins refused it')
    assert.deepEqual(page.typed, [
      { testId: 'password', value: 'first-value-1', secret: 'late' },
      { testId: 'password', value: 'second-value-2', secret: 'late' },
      { testId: 'password', value: 'second-value-2', secret: 'late' },
    ])
  })

  test('a secret set later is hidden in every look from then on, and a look taken before it sends none of it to the page', async (t) => {
    const { host, session, page } = await openOn(t, 'chromium', { tree: true })
    assert.ok(page instanceof AgentTreePage)
    page.show([{ role: 'button', name: 'tiger-lily-42', testId: 'account', text: 'tiger-lily-42' }])
    const before = await session.observeTree()
    assert.ok(before.ok, before.ok ? '' : before.failure.message)
    const [button] = before.tree.root.children
    assert.equal(button?.name, 'tiger-lily-42', 'the value was no secret yet')
    assert.ok(button?.ref !== undefined)
    assert.deepEqual(host.setSecret('late', { secret: { value: 'tiger-lily-42' } }), { ok: true })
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
    const { host, session, page } = await openOn(t, 'chromium')
    page.show([{ testId: 'account', text: 'tiger-lily-42' }])
    const look = await session.observe({ by: 'text', text: 'tiger-lily-42' })
    assert.ok(look.ok, look.ok ? '' : look.failure.message)
    const [element] = look.look.elements
    assert.ok(element !== undefined)
    assert.deepEqual(host.setSecret('late', { secret: { value: 'tiger-lily-42' } }), { ok: true })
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

  test('a change that names no secret, a value too short to hide, an origin that is no origin, or a new secret with no value is refused, and nothing changes', async (t) => {
    const { host, session, page } = await openOn(t, 'chromium')
    page.show([{ testId: 'password', text: '' }])
    assert.ok((await session.act({ kind: 'goto', url: '/login' })).result.ok)
    const refusals = [
      host.setSecret('not a name', { secret: { value: 'long-enough-1' } }),
      host.setSecret('late', {}),
      host.setSecret('late', { origins: ['http://localhost:5000'] }),
      host.setSecret('late', { secret: { value: 'abc' } }),
      host.setSecret('late', { secret: { value: 'long-enough-1' }, origins: ['localhost:5000/path'] }),
    ]
    assert.deepEqual(refusals.map((refusal) => (refusal.ok ? 'set' : refusal.failure.class)), ['usage', 'usage', 'usage', 'usage', 'usage'])
    const words = refusals.map((refusal) => (refusal.ok ? '' : refusal.failure.message))
    assert.match(words[2] ?? '', /the host holds no secret "late" yet, so give its value or its source in secret/)
    assert.match(words[3] ?? '', /shorter than 4 characters/)
    assert.equal(words.some((message) => message.includes('abc') || message.includes('long-enough-1')), false, 'no refusal quotes a value')
    const fill = await session.act({ kind: 'fill', locator: field, value: { secret: 'late' } })
    assert.match(fill.result.ok ? '' : fill.result.failure.message, /This agent host holds none\./)
  })
})

describe('frames a dashboard can afford', () => {
  test('a JPEG source at a quality and a width reaches the driver as asked, and a source asked for nothing as before', async (t) => {
    const { session, page } = await openOn(t, 'chromium', { frameSource: true })
    assert.ok(page instanceof AgentFramedPage)
    assert.ok(session.frameSource({ format: 'jpeg', quality: 60, maxWidth: 480 }).ok)
    assert.ok(session.frameSource({ format: 'png', maxWidth: 320 }).ok)
    assert.ok(session.frameSource().ok)
    assert.deepEqual(page.encodings, [{ format: 'jpeg', quality: 60, maxWidth: 480 }, { format: 'png', maxWidth: 320 }, undefined])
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

  test('a secret the host learns between two reads is hidden in the second', async (t) => {
    const { host, session, sink } = await diagnosed(t)
    sink.observe(consoleSaid('The token is late-secret-99'))
    assert.deepEqual(host.setSecret('late', { secret: { value: 'late-secret-99' } }), { ok: true })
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
