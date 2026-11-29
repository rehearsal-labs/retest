import type { TestContext } from 'node:test'
import type { WebRuntime, WebSession } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { BrowserError } from '../../src/browser/browser-error.ts'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { endGroup, groupAlive } from '../../src/driver/playwright/runtime.ts'
import { assertOk, awaitPosts, browserPath, click, closeMs, failureOf, goto, observe, scratchFolder, servePages, setupMs, within } from './browser-harness.ts'

// The Playwright driver's own promises, on Chromium at the test browser's path, whichever driver the run's switch
// chooses: a browser it starts owns a process group the close ends, and a browser that is lost says so once, to every
// listener, and leaves each command of its pages lost, or unknown once its input may have gone (R4).

// Posts to /pressed with a synchronous request, so the server knows the press arrived, then never returns.
const freezeOnPress = `<!doctype html><button data-testid="freeze" style="width: 200px; height: 60px">Freeze</button><script>
  document.querySelector('[data-testid="freeze"]').addEventListener('mousedown', () => {
    const request = new XMLHttpRequest()
    request.open('POST', '/pressed', false)
    request.send()
    for (;;) {}
  })
</script>`

async function started(t: TestContext): Promise<WebRuntime> {
  const folder = await scratchFolder(t)
  const browser = await launchPlaywright({ engine: 'chromium', executablePath: browserPath(), headless: true, logFile: join(folder, 'browser.log') }, setupMs)
  t.after(() => browser.close(closeMs))
  return browser
}

async function opened(t: TestContext, browser: WebRuntime, baseUrl: string): Promise<WebSession> {
  const page = await browser.newPage({ baseUrl }, setupMs)
  t.after(() => page.dispose(closeMs))
  return page
}

test('a browser on the Playwright driver is a web runtime of its engine, and its close ends its process group', async (t) => {
  const browser = await started(t)
  assert.equal(browser.identity.kind, 'web')
  assert.equal(browser.identity.engine, 'chromium')
  assert.deepEqual(browser.identity.processIds, [browser.pid])
  assert.notEqual(browser.version, '')
  assert.notEqual(browser.userAgent, '')
  assert.equal(groupAlive(browser.pid), true)
  const told: string[] = []
  browser.onDisconnect((reason) => told.push(reason))
  await browser.close(closeMs)
  assert.equal(groupAlive(browser.pid), false, `process group ${browser.pid} should be gone`)
  assert.equal(browser.connected, false)
  browser.onDisconnect((reason) => told.push(`late: ${reason}`))
  assert.deepEqual(told, ['Retest closed the browser', 'late: Retest closed the browser'])
})

test('a browser that dies tells its loss once, and a page of it answers each command as lost, having sent nothing', async (t) => {
  const site = await servePages(t, { '/': '<!doctype html><title>Here</title><button data-testid="save">Save</button>' })
  const browser = await started(t)
  const page = await opened(t, browser, site.url)
  assertOk(await goto(page, '/'))
  const lost = new Promise<string>((resolve) => browser.onDisconnect(resolve))
  endGroup(browser.pid)
  const reason = await within(lost, 5000, 'the browser never told of its loss')
  assert.match(reason, /^the browser (process ended|disconnected)/)
  assert.equal(browser.connected, false)
  const look = await page.execute({ kind: 'observe', locator: { by: 'testId', value: 'save' } }, 1000)
  assert.equal(failureOf(look).class, 'session_lost')
  const action = failureOf(await click(page, 'save', 1000))
  assert.equal(action.class, 'session_lost')
  assert.match(action.message, /^Retest lost the page before it could click getByTestId\('save'\): /)
  await assert.rejects(browser.newPage({}, 1000), (error: unknown) => error instanceof BrowserError && error.failure.class === 'session_lost')
})

test('a click handed over when the browser dies leaves its outcome unknown, never as not sent (R4)', async (t) => {
  const site = await servePages(t, { '/': freezeOnPress })
  const browser = await started(t)
  const page = await opened(t, browser, site.url)
  assertOk(await goto(page, '/'))
  const clicking = page.dispatch({ kind: 'click', locator: { by: 'testId', value: 'freeze' } }, 10_000)
  await awaitPosts(site, '/pressed', 1)
  endGroup(browser.pid)
  const { result, input } = await within(clicking, 5000, 'the click never answered once the browser was gone')
  const failure = failureOf(result)
  assert.equal(failure.class, 'outcome_unknown')
  assert.match(failure.message, /^Retest lost the page after it began to click getByTestId\('freeze'\), so it cannot tell whether that took effect: /)
  assert.equal(input, 'unknown')
})

test('a look finds an element by its test id and by its role, and reads the page it was on', async (t) => {
  const site = await servePages(t, { '/': '<!doctype html><title>Tasks</title><h1>Tasks</h1><button data-testid="save">Save</button><button>Cancel</button>' })
  const browser = await started(t)
  const page = await opened(t, browser, site.url)
  assertOk(await goto(page, '/'))
  assert.equal((await observe(page, 'save')).text, 'Save')
  const byRole = await page.execute({ kind: 'observe', locator: { by: 'role', role: 'button', name: 'Cancel' } }, 1000)
  assert.ok(byRole.ok && byRole.kind === 'observe', JSON.stringify(byRole))
  assert.equal(byRole.observation.count, 1)
  assert.deepEqual(byRole.page, { url: `${site.url}/`, title: 'Tasks' })
  const partial = await page.execute({ kind: 'observe', locator: { by: 'role', role: 'button', name: 'Canc' } }, 1000)
  assert.ok(partial.ok && partial.kind === 'observe')
  assert.equal(partial.observation.count, 0, 'a name is matched whole unless the test says otherwise (R9)')
})
