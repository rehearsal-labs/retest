import type { TestContext } from 'node:test'
import type { PageNavigation, WebEngine, WebRuntime, WebSession } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { assertOk, browserPath, closeMs, failureOf, goto, scratchFolder, setupMs, timed } from './browser-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// Opening an address the browser gets an answer for and opens no document for, on each of the Playwright driver's
// three engines: an answer with no content and a download fail the goto at once, naming the address and the page that
// stayed, and tell no navigation; the page that stayed is the page every later command reads.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? false : 'These cases are of the Playwright driver; set RETEST_DRIVER=playwright.'

async function serve(t: TestContext): Promise<string> {
  const server = createServer((request, response) => {
    if (request.url === '/empty') {
      response.writeHead(204, { 'cache-control': 'no-store' })
      response.end()
      return
    }
    if (request.url === '/report') {
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="report.txt"', 'cache-control': 'no-store' })
      response.end('report')
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end('<!doctype html><title>Start</title><p data-testid="here">Start</p>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

async function started(t: TestContext, engine: WebEngine, baseUrl: string): Promise<{ readonly browser: WebRuntime; readonly page: WebSession }> {
  const folder = await scratchFolder(t)
  const program = engine === 'chromium' ? { executablePath: browserPath() } : {}
  const browser = await launchPlaywright({ engine, ...program, headless: true, logFile: join(folder, 'browser.log') }, setupMs)
  t.after(() => browser.close(closeMs))
  const page = await browser.newPage({ baseUrl }, setupMs)
  t.after(() => page.dispose(closeMs))
  return { browser, page }
}

function gaveUp(url: string, path: string) {
  return {
    class: 'not_actionable',
    message: `Could not open ${url}${path}: the browser sent the request and gave the navigation up without opening a document, as it does for a response with no content or a download. The page stayed on ${url}/.`,
    details: { url: `${url}${path}`, inputSent: true },
  }
}

for (const engine of engines) {
  for (const [path, what] of [['/empty', 'an answer with no content'], ['/report', 'a download']] as const) {
    test(`${engine}: a goto onto ${what} fails at once, naming it and the page that stayed, and tells no navigation`, { skip }, async (t) => {
      const url = await serve(t)
      const { page } = await started(t, engine, url)
      assertOk(await goto(page, '/'))
      const told: PageNavigation[] = []
      page.onNavigation((navigation) => told.push(navigation))
      const { value, ms } = await timed(goto(page, path, 10_000))
      assert.deepEqual(failureOf(value), gaveUp(url, path))
      assert.ok(ms < 3000, `the goto failed after ${ms} ms of its 10000`)
      assert.deepEqual(told.map(({ url: address, document }) => [address, document]), [])
      assert.equal(page.url, `${url}/`)
      assertOk(await goto(page, '/'))
    })
  }
}
