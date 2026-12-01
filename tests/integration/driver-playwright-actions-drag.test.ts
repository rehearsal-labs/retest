import type { TestContext } from 'node:test'
import type { OwnedPage } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertOk, byTestId, click, failureOf, goto, observe, observeUntil, openPage, servePages, sharedBrowser } from './browser-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// A drag whose time runs out between its press and its drop, on the Playwright driver, on the engine RETEST_TEST_ENGINE
// names (review of phase B, finding 4). The card goes from the left to the far zone over a middle zone that also takes
// drops, and the middle zone's first dragover keeps the page busy for two and a half seconds, longer than the drag's
// time. Retest lets the drag go with a time of its own, cancels it, and stops its release, so neither zone takes a drop,
// the drag ends outcome_unknown, and the page takes input again. The drag has a second and a half: with 700 ms a busy
// macOS runner ran out of it before the HTML drag began, and Retest then rightly said the drag went by the mouse.

const skip = drivenByPlaywright() ? false : 'this drag runs on the Playwright driver; run with RETEST_DRIVER=playwright'
// With the switch off every case here skips, so no browser starts for them, and an engine with no build of Retest's own
// fails nothing.
const browser = skip === false ? sharedBrowser() : () => assert.fail('these cases run on the Playwright driver')

const board = `<!doctype html><meta charset="utf-8"><body>
<div style="display: flex; gap: 40px; padding: 20px">
  <div data-testid="card" draggable="true" style="width: 80px; height: 40px; background: #cde">Card</div>
  <div data-testid="middle" style="width: 140px; height: 80px; background: #eee">Middle</div>
  <div data-testid="far" style="width: 140px; height: 80px; background: #eee">Far</div>
</div>
<p data-testid="middle-status">empty</p><p data-testid="far-status">empty</p><p data-testid="ended">not ended</p>
<button data-testid="after">After</button><p data-testid="after-status">not clicked</p>
<script>
  const by = (id) => document.querySelector('[data-testid="' + id + '"]')
  by('card').addEventListener('dragstart', (event) => event.dataTransfer.setData('text/plain', 'card'))
  by('card').addEventListener('dragend', () => { by('ended').textContent = 'ended' })
  let busy = true
  for (const zone of ['middle', 'far']) {
    by(zone).addEventListener('dragover', (event) => {
      event.preventDefault()
      if (zone !== 'middle' || !busy) return
      busy = false
      const until = Date.now() + 2500
      while (Date.now() < until) {}
    })
    by(zone).addEventListener('drop', (event) => {
      event.preventDefault()
      by(zone + '-status').textContent = 'dropped'
    })
  }
  by('after').addEventListener('click', () => { by('after-status').textContent = 'clicked' })
</script>`

async function boardPage(t: TestContext): Promise<OwnedPage> {
  const site = await servePages(t, { '/': board })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  return page
}

async function textOf(page: OwnedPage, testId: string): Promise<string | null> {
  return (await observe(page, testId)).text
}

test('a drag whose time runs out over a zone that takes drops drops nothing there or anywhere, ends outcome_unknown, and the page takes input again', { skip }, async (t) => {
  const page = await boardPage(t)
  const result = await page.execute({ kind: 'dragTo', locator: byTestId('card'), target: byTestId('far') }, 1500) // the drag is meant to run out of time inside the busy dragover
  assert.deepEqual(failureOf(result), {
    class: 'outcome_unknown',
    message: "Retest began to drag getByTestId('card') to getByTestId('far'), but the time ran out before the drop. Retest let the button go and stopped its release before the page received it, so nothing was dropped. What the page made of the moves cannot be told.",
    // The page was too busy to say whether it began an HTML drag, so the failure does not say how the drag went.
    details: { inputSent: true, dropped: 'none' },
  })
  await observeUntil(page, 'after', (seen) => seen.count === 1)
  assertOk(await click(page, 'after'))
  assert.equal(await textOf(page, 'after-status'), 'clicked', 'the page takes input again')
  assert.equal(await textOf(page, 'middle-status'), 'empty', 'the zone the drag was over when its time ran out took no drop')
  assert.equal(await textOf(page, 'far-status'), 'empty', 'nor did the target')
})

test('a drag onto a target in another document is refused by name before anything is sent, since the guard cannot judge its drop (review of phase B, finding 9)', { skip }, async (t) => {
  const zone = '<!doctype html><meta charset="utf-8"><div data-testid="zone" style="width: 140px; height: 80px; background: #eee">Zone</div><p data-testid="zone-status">empty</p><script>const zone = document.querySelector("[data-testid=zone]"); zone.addEventListener("dragover", (event) => event.preventDefault()); zone.addEventListener("drop", (event) => { event.preventDefault(); document.querySelector("[data-testid=zone-status]").textContent = "dropped" }); zone.addEventListener("mouseup", () => { document.querySelector("[data-testid=zone-status]").textContent = "released" })</script>'
  const site = await servePages(t, {
    '/': `<!doctype html><meta charset="utf-8"><body><div data-testid="card" draggable="true" style="width: 80px; height: 40px; background: #cde">Card</div><iframe title="Zone" src="/zone" style="width: 300px; height: 200px"></iframe><p data-testid="presses">0</p><script>addEventListener('pointerdown', () => { const presses = document.querySelector('[data-testid="presses"]'); presses.textContent = String(Number(presses.textContent) + 1) }, true)</script></body>`,
    '/zone': zone,
  })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  const frame = [{ by: 'css' as const, selector: 'iframe[title="Zone"]' }]
  await observeUntil(page, { by: 'testId', value: 'zone', frame }, (seen) => seen.count === 1)
  assert.deepEqual(failureOf(await page.execute({ kind: 'dragTo', locator: byTestId('card'), target: { by: 'testId', value: 'zone', frame } }, 5000)), {
    class: 'unsupported',
    message: `Could not drag getByTestId('card') to frame(locator('iframe[title="Zone"]')).getByTestId('zone'): the guard on input could not be told of frame(locator('iframe[title="Zone"]')).getByTestId('zone') in the source's document, as for a target in another document, so it could not judge the drop. Retest did not drag.`,
    details: { element: 'target', check: 'aim', inputSent: false },
  })
  assert.equal(await textOf(page, 'presses'), '0', 'nothing was pressed')
  assert.equal((await observe(page, { by: 'testId', value: 'zone-status', frame })).text, 'empty')
})
