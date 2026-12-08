import type { WebEngine } from '../../src/driver/contract.ts'
import type { Page } from '../../src/driver/playwright/library.ts'
import type { PageSession } from '../../src/driver/playwright/session.ts'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Call } from '../../src/driver/playwright/call.ts'
import { guardedInput, installGuard } from '../../src/driver/playwright/guard.ts'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { loadPlaywright } from '../../src/driver/playwright/library.ts'
import { browserEnvironment, NavigationTracker } from '../../src/driver/playwright/runtime.ts'
import { InputRequestTracker } from '../../src/driver/playwright/input-requests.ts'

// Run as a process of its own by tests/integration/driver-playwright-guard.test.ts, since Playwright registers a finder
// once per process and only a process's first contexts can miss it. The process starts as Retest's does, with a launch
// through `launchPlaywright`, then starts two browsers as Retest does, each a server it connects to, and makes a context
// in each at the same moment, putting the guard in as page.ts does. In each it sends a key the page moves to another
// field and typing that reaches a document nothing armed. It prints, as one JSON line, what the guard did in each.
// Arguments: the engine, and Chromium's program or ''.

type Outcome = { readonly keyStopped: boolean; readonly keyMessage: string; readonly strayStopped: boolean }

const page = String.raw`<!doctype html><meta charset="utf-8">
<input id="a" data-testid="a"><input id="b" data-testid="b"><input id="c" data-testid="c">
<script>
  let moved = false
  document.getElementById('a').addEventListener('focus', () => {
    if (moved) return
    moved = true
    queueMicrotask(() => document.getElementById('b').focus())
  })
</script>`

async function main(engine: WebEngine, executablePath: string | undefined): Promise<Outcome[]> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(page)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address !== 'object') throw new Error('The page server has no port.')
  const url = `http://127.0.0.1:${address.port}/`
  const folder = mkdtempSync(join(tmpdir(), 'retest-guard-two-'))
  const executable = executablePath === undefined ? {} : { executablePath }
  try {
    const launched = await launchPlaywright({ engine, headless: true, logFile: join(folder, 'browser.log'), ...executable }, 60_000)
    await launched.close(10_000)
    // Two browsers, each a server of its own that this process connects to, as Retest starts every browser, for two
    // apps of one test: each makes its context at the same moment as the other.
    const type = (await loadPlaywright())[engine]
    const servers = await Promise.all([0, 1].map(() => type.launchServer({ headless: true, chromiumSandbox: true, env: browserEnvironment(undefined), timeout: 60_000, ...executable })))
    try {
      const browsers = await Promise.all(servers.map((server) => type.connect(server.wsEndpoint(), { timeout: 60_000 })))
      const sessions = await Promise.all(browsers.map((browser) => opened(engine, browser.newContext())))
      return await Promise.all(sessions.map((session) => outcomeIn(session, url)))
    } finally {
      await Promise.all(servers.map((server) => server.close()))
    }
  } finally {
    server.close()
    rmSync(folder, { recursive: true, force: true })
  }
}

// A page as page.ts opens one: the guard in its context before its first document.
async function opened(engine: WebEngine, making: Promise<PageSession['context']>): Promise<PageSession> {
  const context = await making
  await installGuard(context)
  const created = await context.newPage()
  const navigation = new NavigationTracker(created, () => undefined)
  return { engine, page: created, context, baseUrl: undefined, navigation, inputs: new InputRequestTracker(created), lost: () => undefined, onListenerError: () => undefined }
}

async function outcomeIn(session: PageSession, url: string): Promise<Outcome> {
  await session.page.goto(url)
  const locator = session.page.getByTestId('a')
  const call = new Call({ timeoutMs: 5000 })
  const sent = await guardedInput(session, call, { recipe: { by: 'testId', value: 'a' }, locator, action: 'press' }, () =>
    call.handOver(async () => {
      await locator.focus()
      await session.page.keyboard.press('x')
    }),
  )
  await session.page.getByTestId('c').focus()
  await session.page.keyboard.type('stray')
  return { keyStopped: !sent.ok && (await valueOf(session.page, 'b')) === '', keyMessage: sent.ok ? '' : sent.failure.message, strayStopped: (await valueOf(session.page, 'c')) === '' }
}

function valueOf(page: Page, testId: string): Promise<string> {
  return page.getByTestId(testId).inputValue()
}

const [engine, executablePath] = process.argv.slice(2)
if (engine !== 'chromium' && engine !== 'firefox' && engine !== 'webkit') throw new Error(`Name an engine, not ${String(engine)}.`)
process.stdout.write(`${JSON.stringify(await main(engine, executablePath === undefined || executablePath === '' ? undefined : executablePath))}\n`)
