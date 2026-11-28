import type { TestContext } from 'node:test'
import type { AgentObservedLayout } from '../../src/agent/session.ts'
import type { MeasuredElement } from '../../src/protocol/layout.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { crossesEdge, overlapping, scrollsSideways, wordsCutOff } from '../../src/protocol/layout.ts'
import { servePages } from './browser-harness.ts'
import { agentHost, assertActed, engineName, openOn } from './agent-harness.ts'

// An agent session's look at the page's layout on Chrome, judged by the functions the layout matchers judge with: two
// buttons that overlap, a price that runs past the right edge of a phone's screen and makes the page scroll sideways,
// words a box cuts off, and a locator that finds nothing. Each case runs on Chrome and skips another engine by name.

function onChrome(t: TestContext): boolean {
  if (engineName() === 'chromium') return true
  t.skip(`these cases run on Chrome, and the engine under test is ${engineName()}`)
  return false
}

const layoutPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Layout</title><link rel="icon" href="data:,"></head>
<body style="margin: 0">
<button type="button" data-testid="save" style="position: absolute; left: 20px; top: 20px; width: 120px; height: 40px">Save</button>
<button type="button" data-testid="help" style="position: absolute; left: 100px; top: 30px; width: 120px; height: 40px">Help</button>
<p data-testid="price" style="position: absolute; left: 300px; top: 100px; width: 200px; margin: 0">Price 1,299</p>
<div data-testid="label" style="position: absolute; left: 20px; top: 200px; width: 100px; overflow: hidden; white-space: nowrap">A label far too long to fit in its box</div>
</body></html>`

// The one element a look measured for its locator at `place`, failing the test when it measured none.
function measuredAt(observed: AgentObservedLayout, place: number): MeasuredElement {
  assert.ok(observed.ok, observed.ok ? '' : observed.failure.message)
  const target = observed.layout.layout.targets[place]
  assert.equal(target?.count, 1, `the locator at ${place} found one element`)
  const element = target?.element
  assert.ok(element !== undefined, `the look measured the element at ${place}`)
  return element
}

test("a look at the layout measures what the layout matchers judge: an overlap, a page that runs past a phone's edge, and words a box cuts off", async (t) => {
  if (!onChrome(t)) return
  const site = await servePages(t, { '/': layoutPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url, viewport: { width: 390, height: 844 } })
  assertActed(await session.act({ kind: 'goto', url: '/' }), 'opened the page')

  const pair = await session.observeLayout({ locator: { by: 'testId', value: 'save' }, other: { by: 'testId', value: 'help' } })
  assert.ok(pair.ok, pair.ok ? '' : pair.failure.message)
  assert.equal(pair.layout.sessionId, session.sessionId)
  assert.match(pair.layout.observationId, /^o\d+$/)
  assert.deepEqual(pair.layout.locator, { by: 'testId', value: 'save' })
  assert.equal(pair.layout.layout.viewport.width, 390)
  assert.equal(pair.layout.layout.nesting, undefined, 'neither button holds the other')
  assert.ok(overlapping(measuredAt(pair, 0), measuredAt(pair, 1)), 'the two buttons overlap')

  const price = await session.observeLayout({ locator: { by: 'testId', value: 'price' } })
  assert.ok(price.ok, price.ok ? '' : price.failure.message)
  assert.ok(crossesEdge(measuredAt(price, 0), price.layout.layout.edge), 'the price runs past the right edge')
  assert.ok(scrollsSideways(price.layout.layout), 'and the page scrolls sideways')

  const label = await session.observeLayout({ locator: { by: 'testId', value: 'label' }, words: true })
  const cut = measuredAt(label, 0).cut
  assert.ok(typeof cut === 'number' && wordsCutOff(cut), `the box cuts off the label's words: ${String(cut)}`)

  const nothing = await session.observeLayout({ locator: { by: 'testId', value: 'missing' } })
  assert.ok(nothing.ok, nothing.ok ? '' : nothing.failure.message)
  assert.deepEqual(nothing.layout.layout.targets.map((target) => [target.count, target.element]), [[0, undefined]], 'a locator that finds nothing measures nothing')
})
