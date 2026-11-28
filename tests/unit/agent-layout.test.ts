import type { TestContext } from 'node:test'
import type { AgentHostOptions } from '../../src/agent/host.ts'
import type { AgentSession } from '../../src/agent/session.ts'
import type { LayoutLook } from '../../src/protocol/layout.ts'
import type { AgentFakeOptions, AgentFakePage } from './agent-fakes.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { AgentHost } from '../../src/agent/host.ts'
import { SessionBudget } from '../../src/runner/sessions.ts'
import { agentFakeLauncher } from './agent-fakes.ts'

// An agent session's look at the page's layout, with a fake browser: it sends the layout look a layout matcher sends,
// with the locators and words asked for, and hands back the measurement as the page took it, in the looks' lane; it
// takes locators and never a reference, refuses a locator holding a secret before the page is asked, and refuses other
// without locator by name.

type Opened = { session: AgentSession; page: AgentFakePage }

async function openOn(t: TestContext, fake: AgentFakeOptions = {}, options: Partial<AgentHostOptions> = {}): Promise<Opened> {
  const { launch, browsers } = agentFakeLauncher(fake)
  const host = new AgentHost({
    targets: { browser: { engine: 'chromium', executablePath: '/fake/chromium' } },
    budget: new SessionBudget({ perOwner: 4, host: 8 }),
    logFolder: '/tmp/retest-agent-unit-logs',
    launchers: { chromium: launch },
    timeouts: { setup: 2000, action: 1000, navigation: 1000, assertion: 300, cleanup: 300 },
    ...options,
  })
  t.after(() => host.close())
  const opened = await host.open({ owner: 'agent-1', app: 'owner', purpose: 'discovery', target: 'browser', engine: 'chromium', baseUrl: 'http://127.0.0.1:4173' })
  assert.ok(opened.ok, opened.ok ? '' : opened.failure.message)
  const page = browsers.at(-1)?.pages.at(-1)
  assert.ok(page !== undefined)
  return { session: opened.session, page }
}

const measured: LayoutLook = {
  viewport: { width: 390, height: 844 },
  edge: 390,
  documentWidth: 412,
  hidesSideways: false,
  targets: [
    { count: 1, element: { shown: true, box: { left: 300, top: 20, right: 404, bottom: 52 }, seen: { left: 300, top: 20, right: 404, bottom: 52 }, field: false, cut: 0 } },
    { count: 1, element: { shown: true, box: { left: 360, top: 24, right: 380, bottom: 44 }, seen: { left: 360, top: 24, right: 380, bottom: 44 }, field: false, cut: null } },
  ],
}

const save = { by: 'role', role: 'button', name: 'Save' } as const
const help = { by: 'testId', value: 'help' } as const

describe("a look at the page's layout", () => {
  test('sends the layout look with the locators and words asked for, and hands back the measurement as the page took it', async (t) => {
    const { session, page } = await openOn(t)
    page.layout = measured
    const observed = await session.observeLayout({ locator: save, other: help, words: true })
    assert.ok(observed.ok, observed.ok ? '' : observed.failure.message)
    assert.deepEqual(observed.layout, { sessionId: session.sessionId, observationId: 'o1', locator: save, other: help, layout: measured })
    assert.deepEqual(page.commands, [{ kind: 'observeLayout', locator: save, other: help, words: true }])
  })

  test('measures the page alone when it names no element, and sends no words unless asked', async (t) => {
    const { session, page } = await openOn(t)
    page.layout = { ...measured, targets: [] }
    const whole = await session.observeLayout()
    assert.ok(whole.ok, whole.ok ? '' : whole.failure.message)
    assert.equal(whole.layout.locator, undefined)
    assert.equal(whole.layout.layout.documentWidth, 412)
    const plain = await session.observeLayout({ locator: save, words: false })
    assert.ok(plain.ok)
    assert.deepEqual(page.commands, [{ kind: 'observeLayout' }, { kind: 'observeLayout', locator: save }])
  })

  test('takes locators and never a reference, and other only beside locator, each refused before the page is asked', async (t) => {
    const { session, page } = await openOn(t)
    page.layout = measured
    const looked = await session.observe(save)
    assert.ok(looked.ok)
    // A caller that reads JSON can send a reference beside the locator; the request's type has no place for one.
    const asked = { locator: save, ref: { sessionId: session.sessionId, observationId: looked.look.observationId, element: 0 } }
    const reference = await session.observeLayout(asked)
    assert.ok(!reference.ok)
    assert.equal(reference.failure.class, 'usage')
    assert.match(reference.failure.message, /^A layout look takes \{ locator\?, other\?, words\? \}, each locator a durable one and never a reference: \$\.ref unknown key\.$/)
    const alone = await session.observeLayout({ other: help })
    assert.ok(!alone.ok)
    assert.equal(alone.failure.message, 'A layout look measures other beside locator, so give locator too.')
    assert.deepEqual(page.commands.map((command) => command.kind), ['observe'], 'no layout look was sent')
  })

  test("a locator holding one of the owner's secrets, or a CSS selector testing a value, is refused before the page is asked", async (t) => {
    const { session, page } = await openOn(t, {}, { secrets: { values: { password: { value: 'hunter22' } } } })
    page.layout = measured
    const secret = await session.observeLayout({ locator: save, other: { by: 'text', text: 'hunter22' } })
    assert.ok(!secret.ok)
    assert.match(secret.failure.message, /the locator's text holds the value of a secret/)
    const valued = await session.observeLayout({ locator: { by: 'css', selector: 'input[value^="h"]' } })
    assert.ok(!valued.ok)
    assert.equal(valued.failure.details?.['refused'], 'value-selector')
    assert.deepEqual(page.commands, [])
  })

  test("a page that cannot measure its layout gives its own failure, and the look's id names no element", async (t) => {
    const { session, page } = await openOn(t, { identity: true })
    const refused = await session.observeLayout({ locator: save })
    assert.ok(!refused.ok)
    assert.equal(refused.failure.message, 'The fake page cannot observeLayout.')
    page.layout = measured
    page.show([{ role: 'button', name: 'Save', text: 'Save' }])
    const observed = await session.observeLayout({ locator: save })
    assert.ok(observed.ok)
    const clicked = await session.act({ kind: 'click', ref: { sessionId: session.sessionId, observationId: observed.layout.observationId, element: 0 } })
    assert.ok(!clicked.result.ok)
    assert.equal(clicked.result.failure.details?.['refused'], 'unknown-look')
    assert.match(clicked.result.failure.message, /a look at the page's layout, which lists no element\.$/)
  })

  test('runs in the looks’ lane: refused while an action runs, and beside another look', async (t) => {
    const { session, page } = await openOn(t, { hold: 'click' })
    page.layout = measured
    page.show([{ testId: 'save', text: 'Save' }])
    const clicking = session.act({ kind: 'click', locator: { by: 'testId', value: 'save' } })
    await new Promise((resolve) => setImmediate(resolve))
    const during = await session.observeLayout({ locator: save })
    assert.ok(!during.ok)
    assert.equal(during.failure.class, 'concurrent_commands')
    page.release()
    assert.ok((await clicking).result.ok)
    const [first, second] = await Promise.all([session.observeLayout({ locator: save }), session.observePage()])
    assert.ok(first.ok && second.ok, 'a layout look runs beside a look at the page')
  })
})
