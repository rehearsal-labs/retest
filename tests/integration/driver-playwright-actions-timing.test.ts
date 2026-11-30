import type { TestContext } from 'node:test'
import type { OwnedPage } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertOk, check, click, goto, observe, openPage, servePages, sharedBrowser, uncheck } from './browser-harness.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

// What one action costs on the Playwright driver, step by step, on the engine RETEST_TEST_ENGINE names: a look alone, a
// click with the guard on input around it, and a tick, which adds the read of what kind of control it is and the read
// of its state after. Each is timed ten times and the median is told. A tick must fit well inside the shortest budget
// a test gives one, 500 ms (browser-actions, "a control that takes its click and stays as it was").

const skip = drivenByPlaywright() ? false : 'the costs are of the Playwright driver; run with RETEST_DRIVER=playwright'
const browser = sharedBrowser()
const rounds = 10

const page = `<!doctype html><meta charset="utf-8"><title>Costs</title>
<button data-testid="button">Press</button>
<label><input type="checkbox" data-testid="box"> Box</label>`

async function costPage(t: TestContext): Promise<OwnedPage> {
  const site = await servePages(t, { '/': page })
  const opened = await openPage(t, browser(), site.url)
  assertOk(await goto(opened, '/'))
  return opened
}

// The median of `rounds` runs of `work`, in milliseconds.
async function median(work: () => Promise<unknown>): Promise<number> {
  const times: number[] = []
  for (let round = 0; round < rounds; round += 1) {
    const started = performance.now()
    await work()
    times.push(performance.now() - started)
  }
  times.sort((first, second) => first - second)
  return Math.round(times[Math.floor(times.length / 2)] ?? 0)
}

test('a look, a guarded click and a tick each cost a few round trips, and a tick fits well inside 500 ms', { skip }, async (t) => {
  const opened = await costPage(t)
  const look = await median(() => observe(opened, 'button'))
  const clicked = await median(async () => assertOk(await click(opened, 'button')))
  const ticked = await median(async () => {
    assertOk(await check(opened, 'box'))
    assertOk(await uncheck(opened, 'box'))
  })
  t.diagnostic(`${engineUnderTest().label}: a look ${look} ms, a click ${clicked} ms, a tick and an untick ${ticked} ms, medians of ${rounds}`)
  assert.ok(ticked / 2 < 250, `a tick took ${ticked / 2} ms at the median, half of the shortest budget a test gives one`)
})
