import type { TestContext } from 'node:test'
import type { OwnedPage } from '../../src/browser/contract.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { assertOk, byTestId, failureOf, goto, observe, openPage, servePages, sharedBrowser } from './browser-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// setChecked on the Playwright driver (lane D3: C-018), on the engine RETEST_TEST_ENGINE names: a check or an uncheck
// marked setChecked goes as check() and uncheck() go, through the guard and the read-back. A box already as asked gets no
// input, and a box the page turns back after the click fails once its time is up, clicked once and never again.

const skip = drivenByPlaywright() ? false : 'setChecked is the Playwright driver one; run with RETEST_DRIVER=playwright'
const browser = sharedBrowser()
const box = byTestId('box')

async function pageWith(t: TestContext, body: string): Promise<OwnedPage> {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8"><body>${body}<p data-testid="clicks">0</p><script>
    let clicks = 0
    addEventListener('click', () => { clicks += 1; document.querySelector('[data-testid="clicks"]').textContent = String(clicks) }, true)
  </script></body>` })
  const opened = await openPage(t, browser(), site.url)
  assertOk(await goto(opened, '/'))
  return opened
}

function setChecked(page: OwnedPage, checked: boolean, timeoutMs: number = defaultTimeouts.action): Promise<CommandResult> {
  return page.execute({ kind: checked ? 'check' : 'uncheck', locator: box, method: 'setChecked' }, timeoutMs)
}

test('setChecked ticks and unticks, and sends nothing to a box already as asked', { skip }, async (t) => {
  const page = await pageWith(t, `<input type="checkbox" data-testid="box" aria-label="Box">`)
  const ticked = await setChecked(page, true)
  assert.deepEqual(ticked.ok && ticked.kind === 'check' ? ticked.changed : ticked, true)
  assert.equal((await observe(page, 'box')).checked, true)
  const again = await setChecked(page, true)
  assert.deepEqual(again.ok && again.kind === 'check' ? again.changed : again, false)
  const unticked = await setChecked(page, false)
  assert.deepEqual(unticked.ok && unticked.kind === 'uncheck' ? unticked.changed : unticked, true)
  assert.equal((await observe(page, 'box')).checked, false)
  assert.equal((await observe(page, 'clicks')).text, '2')
})

test('a box the page turns back after the click fails, clicked once and never again', { skip }, async (t) => {
  const page = await pageWith(t, `<input type="checkbox" data-testid="box" aria-label="Box"><script>
    const sticky = document.querySelector('[data-testid="box"]')
    sticky.addEventListener('change', () => setTimeout(() => { sticky.checked = false }, 0))
  </script>`)
  const failure = failureOf(await setChecked(page, true, 1500))
  assert.equal(failure.class, 'not_actionable', JSON.stringify(failure))
  assert.deepEqual(failure.details, { check: 'state', inputSent: true })
  assert.equal((await observe(page, 'clicks')).text, '1')
})
