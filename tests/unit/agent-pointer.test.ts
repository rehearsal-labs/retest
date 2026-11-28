import type { TestContext } from 'node:test'
import type { AgentHostOptions } from '../../src/agent/host.ts'
import type { AgentSession } from '../../src/agent/session.ts'
import type { AgentFakeOptions, AgentFakePage } from './agent-fakes.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { AgentHost } from '../../src/agent/host.ts'
import { readCommand } from '../../src/agent/session.ts'
import { SessionBudget } from '../../src/runner/sessions.ts'
import { agentFakeLauncher } from './agent-fakes.ts'

// An agent session's pointer actions with a fake browser: a click with `clickCount: 2` is a double click, by a locator
// or by a reference pinned as any click is; a click at a point names no element, so a locator or a reference beside it
// is refused by name, and so is a point no viewport has; and the point a driver says the pointer went to reaches the
// answer unchanged, a secret the owner holds or not.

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

const rows = [
  { role: 'row', testId: 'row-1', text: 'Draft' },
  { role: 'row', testId: 'row-2', text: 'Draft' },
]

describe('a double click', () => {
  test('goes by a locator as a click with clickCount 2, and its answer is a click', async (t) => {
    const { session, page } = await openOn(t)
    page.show(rows)
    const locator = { by: 'testId', value: 'row-1' } as const
    const clicked = await session.act({ kind: 'click', locator, clickCount: 2 })
    assert.ok(clicked.result.ok, clicked.result.ok ? '' : clicked.result.failure.message)
    assert.equal(clicked.result.kind, 'click')
    assert.equal(clicked.input, 'sent')
    assert.deepEqual(clicked.locator, locator)
    assert.deepEqual(page.commands, [{ kind: 'click', locator, clickCount: 2 }])
  })

  test('goes by a reference to the very node its look listed, of two that show the same, pinned as a click is', async (t) => {
    const { session, page } = await openOn(t, { identity: true })
    page.show(rows)
    const observed = await session.observe({ by: 'role', role: 'row' })
    assert.ok(observed.ok)
    const ref = observed.look.elements[1]?.ref
    assert.ok(ref !== undefined)
    const clicked = await session.act({ kind: 'click', ref, clickCount: 2 })
    assert.ok(clicked.result.ok, clicked.result.ok ? '' : clicked.result.failure.message)
    assert.deepEqual(clicked.locator, { by: 'role', role: 'row', pick: 1 })
    assert.deepEqual(page.commands.at(-1), { kind: 'click', locator: { by: 'role', role: 'row', pick: 1 }, clickCount: 2 })
    page.show(rows.map((row) => ({ ...row })))
    const stale = await session.act({ kind: 'click', ref, clickCount: 2 })
    assert.ok(!stale.result.ok, 'a double click on an element the page replaced is refused as any click is')
    assert.equal(stale.result.failure.details?.['refused'], 'changed')
    assert.equal(stale.input, 'not_sent')
  })

  test('takes 2 alone, and chooseFiles takes no count at all', () => {
    const locator = { by: 'testId', value: 'row-1' }
    const three = readCommand({ kind: 'click', locator, clickCount: 3 })
    assert.ok(!three.ok)
    assert.match(three.failure.message, /^The action is not one Retest can send: \$\.clickCount expected 2, received 3\.$/)
    const chooser = readCommand({ kind: 'chooseFiles', locator, files: [], clickCount: 2 })
    assert.ok(!chooser.ok)
    assert.equal(chooser.failure.message, 'chooseFiles clicks once to open a file picker, so it takes no clickCount.')
  })
})

describe('a click at a point', () => {
  test('presses at the point, names no recipe, and keeps the point the driver says the pointer went to', async (t) => {
    const { session, page } = await openOn(t)
    const pressed = await session.act({ kind: 'clickAt', x: 120, y: 48.5 })
    assert.ok(pressed.result.ok, pressed.result.ok ? '' : pressed.result.failure.message)
    assert.deepEqual(pressed.result, { ok: true, kind: 'clickAt', point: { x: 120, y: 48.5 } })
    assert.equal(pressed.input, 'sent')
    assert.equal(pressed.locator, undefined, 'a click at a point names no element')
    const twice = await session.act({ kind: 'clickAt', x: 4, y: 4, clickCount: 2 })
    assert.ok(twice.result.ok)
    assert.deepEqual(page.commands, [{ kind: 'clickAt', x: 120, y: 48.5 }, { kind: 'clickAt', x: 4, y: 4, clickCount: 2 }])
  })

  test('refuses a locator and a reference by name, and a point no viewport has, sending nothing', async (t) => {
    const { session, page } = await openOn(t)
    const located = readCommand({ kind: 'clickAt', x: 1, y: 1, locator: { by: 'testId', value: 'save' } })
    assert.ok(!located.ok)
    assert.equal(located.failure.message, 'clickAt presses at a point of the viewport and names no element, so it takes no locator. Click an element with click.')
    const referenced = readCommand({ kind: 'clickAt', x: 1, y: 1, ref: { sessionId: session.sessionId, observationId: 'o1', element: 0 } })
    assert.ok(!referenced.ok)
    assert.equal(referenced.failure.message, 'clickAt acts on no element, so it takes no reference.')
    const below = await session.act({ kind: 'clickAt', x: -1, y: 20 })
    assert.ok(!below.result.ok)
    assert.equal(below.result.failure.message, 'A click at a point takes x and y in CSS pixels of the viewport, each a finite number of at least 0, received (-1, 20).')
    assert.equal(below.input, 'not_sent')
    const notNumbers = readCommand({ kind: 'clickAt', x: '1', y: 1 })
    assert.ok(!notNumbers.ok)
    assert.match(notNumbers.failure.message, /\$\.x expected number >= 0, received "1"/)
    assert.deepEqual(page.commands, [], 'the page was asked nothing')
  })

  test('is an action: refused while another action runs, and a look is refused beside it', async (t) => {
    const { session, page } = await openOn(t, { hold: 'clickAt' })
    const pressing = session.act({ kind: 'clickAt', x: 10, y: 10 })
    await new Promise((resolve) => setImmediate(resolve))
    const look = await session.observePage()
    assert.ok(!look.ok)
    assert.equal(look.failure.class, 'concurrent_commands')
    page.release()
    assert.ok((await pressing).result.ok)
  })
})

describe('the point a pointer action went to', () => {
  test('reaches the answer of a click and a hover unchanged, with a secret the owner holds as much as without', async (t) => {
    const { session, page } = await openOn(t, { pointsAt: { x: 61.5, y: 30 } }, { secrets: { values: { password: { value: 'hunter22' } } } })
    page.show([{ testId: 'save', text: 'Save hunter22' }])
    const clicked = await session.act({ kind: 'click', locator: { by: 'testId', value: 'save' } })
    assert.deepEqual(clicked.result, { ok: true, kind: 'click', point: { x: 61.5, y: 30 } })
    const hovered = await session.act({ kind: 'hover', locator: { by: 'testId', value: 'save' } })
    assert.deepEqual(hovered.result, { ok: true, kind: 'hover', point: { x: 61.5, y: 30 } })
  })
})
