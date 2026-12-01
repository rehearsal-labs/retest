import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { browserPath } from '../support/test-browser.ts'
import { closeMs, scratchFolder, setupMs } from './browser-harness.ts'
import { budgets, configSource, eventsOf, runProject, testNamed, writeProject } from './cli-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// Lane G5, C-062: when a test runs out of time while its page opens another document, the failure picture on the
// Playwright driver gets the cleanup budget, not the one second Retest 0.5.1 gave Chrome's own capture as a workaround
// for its stalling. First the measure: how long the driver's screenshot takes on each engine while the page waits for a
// document whose answer the server holds back. On Chromium that is Chrome's own capture, since Playwright's screenshot
// waits there for the page's layout until the document arrives (capture.ts). Then the row's case: a test out of time on
// such a page keeps its picture.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? false : 'lane G5 tests the Playwright driver, and RETEST_DRIVER is not playwright'
// How long the server holds the answer to /slow back: longer than the test's time and the cleanup budget together.
const heldMs = 20_000

async function serve(t: TestContext): Promise<string> {
  const held: (() => void)[] = []
  const server = createServer((request, response) => {
    const answer = (): void => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      response.end(request.url === '/slow' ? '<!doctype html><title>Slow</title><p>Slow</p>' : '<!doctype html><title>Start</title><body style="background:rgb(43,93,138)"><p>Start</p></body>')
    }
    if (request.url !== '/slow') return answer()
    const timer = setTimeout(answer, heldMs) // the document the page opens stays on its way
    held.push(() => clearTimeout(timer))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    for (const release of held) release()
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

for (const engine of engines) {
  test(`${engine}: the driver's screenshot of a page that is opening another document answers well within the cleanup budget`, { skip, timeout: 120_000 }, async (t) => {
    const baseUrl = await serve(t)
    const folder = await scratchFolder(t)
    const browser = await launchPlaywright({ engine, ...(engine === 'chromium' ? { executablePath: browserPath() } : {}), headless: true, logFile: join(folder, 'browser.log') }, setupMs)
    t.after(() => browser.close(closeMs))
    const page = await browser.newPage({ baseUrl }, setupMs)
    t.after(() => page.dispose(closeMs))
    assert.ok((await page.execute({ kind: 'goto', url: '/' }, defaultTimeouts.navigation)).ok)
    void page.execute({ kind: 'goto', url: '/slow' }, heldMs).catch(() => undefined)
    for (let waited = 0; page.openingDocument?.() !== true && waited < 5000; waited += 20) await delay(20) // the navigation starts
    assert.equal(page.openingDocument?.(), true, 'the page is opening another document')
    const times: number[] = []
    for (let round = 0; round < 5; round++) {
      const started = performance.now()
      const png = await page.screenshot(defaultTimeouts.cleanup)
      times.push(Math.round(performance.now() - started))
      assert.equal(Buffer.from(png).subarray(1, 4).toString(), 'PNG')
    }
    t.diagnostic(`${engine} on ${process.platform}: screenshots while a document opens took ${times.join(', ')} ms, of a cleanup budget of ${defaultTimeouts.cleanup} ms`)
    assert.ok(Math.max(...times) < defaultTimeouts.cleanup, `every screenshot answered within the cleanup budget: ${times.join(', ')} ms`)
  })

  test(`${engine}: C-062: a test out of time while its page opens another document keeps its failure picture`, { skip, timeout: 120_000 }, async (t) => {
    const baseUrl = await serve(t)
    const target = engine === 'chromium' ? `chrome({ baseUrl: ${JSON.stringify(baseUrl)} })` : `{ browser: '${engine}', baseUrl: ${JSON.stringify(baseUrl)} }`
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${target} } }`),
      'tests/opening.retest.ts': `import { test } from '@rehearsal-labs/retest'

test('runs out of time while the page opens another document', async ({ page }) => {
  await page.goto('/')
  await page.goto('/slow')
})
`,
    })
    const started = performance.now()
    const run = await runProject(t, root, { timeouts: budgets({ test: 4000, navigation: 30_000 }) }) // the test runs out of time while /slow is held
    const tookMs = performance.now() - started
    const result = testNamed(run, 'runs out of time while the page opens another document')
    assert.equal(result.status, 'failed', JSON.stringify(result.failure))
    const captured = eventsOf(run.events, 'evidence.captured').filter((event) => event.attemptId === result.attemptId && event.kind === 'screenshot')
    const failed = eventsOf(run.events, 'evidence.failed').filter((event) => event.attemptId === result.attemptId && event.kind === 'screenshot')
    assert.deepEqual(failed.map((event) => event.message), [], 'no failure picture was given up on')
    assert.equal(captured.length, 1, 'the failure picture was kept')
    const stoppedAt = eventsOf(run.events, 'action.failed').find((event) => event.attemptId === result.attemptId)?.elapsedMs
    assert.ok(stoppedAt !== undefined, 'the goto the test was in failed')
    const pictureMs = Math.round((captured[0]?.elapsedMs ?? Number.POSITIVE_INFINITY) - stoppedAt)
    assert.ok(pictureMs < defaultTimeouts.cleanup, `the picture came ${pictureMs} ms after the test ran out of time, within the cleanup budget`)
    t.diagnostic(`${engine}: the picture came ${pictureMs} ms after the test ran out of time; the run took ${Math.round(tookMs)} ms with a test budget of 4000 ms and a cleanup budget of ${defaultTimeouts.cleanup} ms`)
  })
}
