import type { TestContext } from 'node:test'
import type { OwnedPage } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertOk, byTestId, failureOf, goto, openPage, servePages, sharedBrowser } from './browser-harness.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

// An action whose time runs out on the Playwright driver says why, whatever its time and however busy the machine
// (lane G1): conformance A12 on macOS answered a covered checkbox as a bare timeout, since Playwright's wait gave up
// before its log named the cover. The firefox- and webkit- twins of this file run it on those engines.

const skip = drivenByPlaywright() ? false : 'these cases are the Playwright driver\'s; run with RETEST_DRIVER=playwright'
// With the switch off every case here skips, so no browser starts for them.
const browser = skip === false ? sharedBrowser() : () => assert.fail('these cases run on the Playwright driver')
const engine = engineUnderTest().name

async function pageOf(t: TestContext, body: string): Promise<OwnedPage> {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">${body}` })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  return page
}

// The shortest times end before Playwright's wait has found the cover, as a busy machine's longer ones did.
const times = [20, 40, 80, 160, 500] as const // short on purpose: each is to run out

test(`${engine}: a check on a covered checkbox whose time runs out names the cover at every time, never a bare timeout`, { skip }, async (t) => {
  const page = await pageOf(t, `<div style="position: relative">
<input type="checkbox" data-testid="covered" aria-label="Covered" style="width: 40px; height: 40px; margin: 0">
<span data-testid="cover" style="position: absolute; left: 0; top: 0; width: 60px; height: 60px; background: rgb(200, 200, 200)"></span></div>
<p data-testid="changes">0</p>
<script>document.querySelector('[data-testid=covered]').addEventListener('change', () => { const changes = document.querySelector('[data-testid=changes]'); changes.textContent = String(Number(changes.textContent) + 1) })</script>`)
  for (const timeoutMs of times) {
    const failure = failureOf(await page.execute({ kind: 'check', locator: byTestId('covered') }, timeoutMs))
    assert.deepEqual([failure.class, failure.details?.['check']], ['not_actionable', 'hit-target'], `within ${timeoutMs} ms: ${JSON.stringify(failure)}`)
    assert.equal(failure.details?.['covering'], '<span data-testid="cover">', `within ${timeoutMs} ms`)
  }
  const changes = await page.execute({ kind: 'observe', locator: byTestId('changes') }, 5000)
  assert.ok(changes.ok && changes.kind === 'observe' && changes.observation.text === '0', 'the checkbox never changed')
})
