import type { TestContext } from 'node:test'
import type { AgentTreeNode } from '../../src/agent/page-tree.ts'
import type { AgentAction, AgentSession } from '../../src/agent/session.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { servePages } from './browser-harness.ts'
import { agentHost, assertActed, engineName, openOn, waitForText } from './agent-harness.ts'

// An agent session's pointer actions on Chrome: a double click by a locator and by a reference of a look at the whole
// page, which goes to the very button its look listed of two named alike; a click at a point, once and twice, which
// presses whatever the page draws there; and the point each passed pointer action says the pointer went to. Firefox's
// and WebKit's drivers refuse a double click and a click at a point by name; each case here skips another engine.

function onChrome(t: TestContext): boolean {
  if (engineName() === 'chromium') return true
  t.skip(`these cases run on Chrome, and the engine under test is ${engineName()}`)
  return false
}

// Two buttons named alike, each writing what it heard, and a canvas whose presses write where they landed.
const pressesPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Presses</title><link rel="icon" href="data:,"></head>
<body style="margin: 0">
<button type="button" data-testid="first" style="position: absolute; left: 20px; top: 20px; width: 120px; height: 40px">Draft</button>
<button type="button" data-testid="second" style="position: absolute; left: 20px; top: 80px; width: 120px; height: 40px">Draft</button>
<canvas data-testid="pad" width="100" height="100" style="position: absolute; left: 200px; top: 200px"></canvas>
<p data-testid="log" style="position: absolute; left: 0; top: 400px"></p>
<p data-testid="at" style="position: absolute; left: 0; top: 440px"></p>
<script>
  const log = document.querySelector('[data-testid="log"]')
  for (const name of ['first', 'second', 'pad']) {
    for (const type of ['click', 'dblclick']) document.querySelector('[data-testid="' + name + '"]').addEventListener(type, (event) => {
      log.textContent += (log.textContent === '' ? '' : ' ') + name + ':' + event.type + ':' + event.detail
    })
  }
  document.querySelector('[data-testid="pad"]').addEventListener('mousedown', (event) => {
    document.querySelector('[data-testid="at"]').textContent = event.clientX + ',' + event.clientY
  })
</script>
</body></html>`

function nodesOf(root: AgentTreeNode): AgentTreeNode[] {
  return [root, ...root.children.flatMap(nodesOf)]
}

// The point a passed pointer action says the pointer went to, which Chrome's driver always says.
function pointOf(action: AgentAction): { x: number; y: number } {
  const { result } = action
  assert.ok(result.ok && (result.kind === 'click' || result.kind === 'clickAt' || result.kind === 'hover') && result.point !== undefined, JSON.stringify(result))
  return result.point
}

async function opened(t: TestContext): Promise<AgentSession> {
  const site = await servePages(t, { '/': pressesPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url, viewport: { width: 800, height: 600 } })
  assertActed(await session.act({ kind: 'goto', url: '/' }), 'opened the page')
  return session
}

test('a double click by a locator, and by the reference of one of two buttons named alike, goes to that button twice', async (t) => {
  if (!onChrome(t)) return
  const session = await opened(t)
  const byLocator = await session.act({ kind: 'click', locator: { by: 'testId', value: 'first' }, clickCount: 2 })
  assertActed(byLocator, 'double-clicked the first button')
  await waitForText(session, { by: 'testId', value: 'log' }, 'first:click:1 first:click:2 first:dblclick:2')
  const look = await session.observeTree()
  assert.ok(look.ok, look.ok ? '' : look.failure.message)
  const drafts = nodesOf(look.tree.root).filter((node) => node.role === 'button' && node.name === 'Draft')
  assert.equal(drafts.length, 2)
  const second = drafts[1]?.ref
  assert.ok(second !== undefined)
  const byRef = await session.act({ kind: 'click', ref: second, clickCount: 2 })
  assertActed(byRef, 'double-clicked the second button by its reference')
  assert.deepEqual(byRef.locator, { by: 'role', role: 'button', name: 'Draft', pick: 1 })
  await waitForText(session, { by: 'testId', value: 'log' }, 'first:click:1 first:click:2 first:dblclick:2 second:click:1 second:click:2 second:dblclick:2')
  const { x, y } = pointOf(byRef)
  assert.ok(x >= 20 && x <= 140 && y >= 80 && y <= 120, `the double click went to ${x},${y}, inside the second button`)
})

test('a click at a point presses what the page draws there, once and twice, and says the point', async (t) => {
  if (!onChrome(t)) return
  const session = await opened(t)
  const pressed = await session.act({ kind: 'clickAt', x: 230, y: 260 })
  assertActed(pressed, 'pressed the canvas at a point')
  assert.equal(pressed.locator, undefined, 'a click at a point names no recipe')
  assert.deepEqual(pointOf(pressed), { x: 230, y: 260 })
  await waitForText(session, { by: 'testId', value: 'at' }, '230,260')
  assertActed(await session.act({ kind: 'clickAt', x: 250, y: 250, clickCount: 2 }), 'double-pressed the canvas')
  await waitForText(session, { by: 'testId', value: 'log' }, 'pad:click:1 pad:click:1 pad:click:2 pad:dblclick:2')
  const outside = await session.act({ kind: 'clickAt', x: 900, y: 10 })
  assert.ok(!outside.result.ok, 'a point outside the viewport is refused')
  assert.equal(outside.result.failure.class, 'usage')
  assert.equal(outside.input, 'not_sent')
})

test('a passed click and hover say a point inside the element they went to', async (t) => {
  if (!onChrome(t)) return
  const session = await opened(t)
  const inside = ({ x, y }: { x: number; y: number }): boolean => x >= 20 && x <= 140 && y >= 20 && y <= 60
  const clicked = await session.act({ kind: 'click', locator: { by: 'testId', value: 'first' } })
  assertActed(clicked, 'clicked the first button')
  assert.ok(inside(pointOf(clicked)), JSON.stringify(clicked.result))
  const hovered = await session.act({ kind: 'hover', locator: { by: 'testId', value: 'first' } })
  assertActed(hovered, 'hovered the first button')
  assert.ok(inside(pointOf(hovered)), JSON.stringify(hovered.result))
})
