import type { TestContext } from 'node:test'
import type { Emulation, PageNavigation, WebEngine, WebRuntime, WebSession } from '../../src/driver/contract.ts'
import type { OwnedProcessIdentity } from '../../src/shared/process-ownership.ts'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { BrowserError } from '../../src/driver/browser-error.ts'
import { launchPlaywright, playwrightExecutable } from '../../src/driver/playwright/index.ts'
import { loadPlaywright } from '../../src/driver/playwright/library.ts'
import { socketFolders } from '../../src/driver/playwright/raw.ts'
import { endGroup, groupAlive } from '../../src/driver/playwright/runtime.ts'
import { firefoxPreferences } from '../../src/driver/playwright/runtime-firefox.ts'
import { OwnedProcessGroup } from '../../src/shared/process-ownership.ts'
import { jobSystem } from '../../src/shared/process-supervisor.ts'
import { heldLaunches, launchesHeldByJob } from '../../src/shared/process-system.ts'
import { assertOk, awaitPosts, browserPath, click, closeMs, failureOf, goto, observe, openApp, scratchFolder, servePages, setupMs, timed, within } from './browser-harness.ts'
import { budgets, configSource, killedExit, readFinishedRun, startRun, writeFiles, writeProject } from './cli-harness.ts'
import { recordingSkip } from './recording-harness.ts'

// Playwright driver runtime contracts across Chromium, Firefox, and WebKit:
// 1. Non-destructive runtime suites (navigation 204/download, atomic readPage, screen emulation,
//    Firefox mobileLayout refusal, WebKit macOS proxy refusal) sharing one browser per engine.
// 2. Firefox session-store R1 profile contract (firefoxPreferences + kill).
// 3. Browser/content-process loss & freeze contracts (R4).
// 4. Outright SIGKILL cleanup for recorded runs (all 3 engines), raw runs (Chromium), and Electron.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']

const sharedRuntimes = new Map<WebEngine, Promise<{ readonly browser: WebRuntime; readonly folder: string }>>()

after(async () => {
  for (const opening of sharedRuntimes.values()) {
    const runtime = await opening
    await runtime.browser.close(closeMs)
    await rm(runtime.folder, { recursive: true, force: true, maxRetries: 3 })
  }
})

function sharedRuntime(engine: WebEngine): Promise<WebRuntime> {
  let opening = sharedRuntimes.get(engine)
  if (opening === undefined) {
    opening = (async () => {
      const folder = await mkdtemp(join(tmpdir(), `retest-runtime-${engine}-`))
      const program = engine === 'chromium' ? { executablePath: browserPath() } : {}
      const browser = await launchPlaywright({ engine, ...program, headless: true, logFile: join(folder, 'browser.log') }, setupMs)
      return { browser, folder }
    })()
    sharedRuntimes.set(engine, opening)
  }
  return opening.then((runtime) => runtime.browser)
}

async function freshRuntime(t: TestContext, engine: WebEngine): Promise<WebRuntime> {
  const folder = await scratchFolder(t)
  const program = engine === 'chromium' ? { executablePath: browserPath() } : {}
  const browser = await launchPlaywright({ engine, ...program, headless: true, logFile: join(folder, 'browser.log') }, setupMs)
  t.after(() => browser.close(closeMs))
  return browser
}

async function openedPage(t: TestContext, browser: WebRuntime, baseUrl: string, emulation?: Emulation): Promise<WebSession> {
  const page = await browser.newPage(emulation === undefined ? { baseUrl } : { baseUrl, emulation }, setupMs)
  t.after(() => page.dispose(closeMs))
  return page
}

// --- 1. Non-navigating responses (204 No Content & downloads) ---

async function serveNonNavigating(t: TestContext): Promise<string> {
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

function gaveUpNavigation(url: string, path: string): { class: string; message: string; details: { url: string; inputSent: boolean } } {
  return {
    class: 'not_actionable',
    message: `Could not open ${url}${path}: the browser sent the request and gave the navigation up without opening a document, as it does for a response with no content or a download. The page stayed on ${url}/.`,
    details: { url: `${url}${path}`, inputSent: true },
  }
}

for (const engine of engines) {
  for (const [path, what] of [['/empty', 'an answer with no content'], ['/report', 'a download']] as const) {
    test(`${engine}: a goto onto ${what} fails at once, naming it and the page that stayed, and tells no navigation`, async (t) => {
      const url = await serveNonNavigating(t)
      const page = await openedPage(t, await sharedRuntime(engine), url)
      assertOk(await goto(page, '/'))
      const told: PageNavigation[] = []
      page.onNavigation((navigation) => told.push(navigation))
      const { value, ms } = await timed(goto(page, path, 10_000))
      assert.deepEqual(failureOf(value), gaveUpNavigation(url, path))
      assert.ok(ms < 3000, `the goto failed after ${ms} ms of its 10000`)
      assert.deepEqual(told.map(({ url: address, document }) => [address, document]), [])
      assert.equal(page.url, `${url}/`)
      assertOk(await goto(page, '/'))
    })
  }
}

// --- 2. Atomic host-check page text reading ---

const flippingPage = `<!doctype html><title>Order</title><p id="placed"></p><p id="declined"></p><script>
let both = false
const flip = () => {
  both = !both
  document.getElementById('placed').textContent = both ? 'Order placed' : ''
  document.getElementById('declined').textContent = both ? 'Card declined' : ''
  setTimeout(flip, 0)
}
flip()
</script>`

for (const engine of engines) {
  test(`${engine}: every answer of a host check's reading comes from one moment of the page`, { timeout: 120_000 }, async (t) => {
    const site = await servePages(t, { '/': flippingPage })
    const page = await openedPage(t, await sharedRuntime(engine), site.url)
    assertOk(await goto(page, '/'))
    const queries = [{ text: 'Order placed', ignoreCase: false }, { text: 'Card declined', ignoreCase: false }]
    const seen = { both: 0, neither: 0, apart: 0 }
    for (let reading = 0; reading < 200; reading++) {
      const read = await page.readPage(queries, 5000)
      assert.equal(read.navigating, false)
      const [placed, declined] = read.found
      if (placed === true && declined === true) seen.both += 1
      else if (placed === false && declined === false) seen.neither += 1
      else seen.apart += 1
    }
    t.diagnostic(`${engine}: of 200 readings, ${seen.both} found both messages, ${seen.neither} neither, ${seen.apart} one without the other`)
    assert.equal(seen.apart, 0, 'no reading found one message without the other')
    assert.ok(seen.both > 0 && seen.neither > 0, 'the readings saw the page in both of its states')
  })
}

// --- 3. Screen emulation & Firefox mobileLayout / WebKit macOS proxy refusals ---

const ownScreen: Emulation = { viewport: { width: 800, height: 600 }, deviceScaleFactor: 1, touch: false, isMobile: false }
const touchScreen: Emulation = { viewport: { width: 700, height: 500 }, deviceScaleFactor: 2, touch: true, isMobile: false, userAgent: 'Retest touch screen/1.0' }
const phoneScreen: Emulation = { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, touch: true, isMobile: true, userAgent: 'Retest phone/1.0 Mobile' }

async function readScreen(page: WebSession): Promise<{ width: string | null; pixelRatio: string | null; touch: string | null; userAgent: string | null; userAgentHeader: string | null }> {
  assertOk(await goto(page, '/device'))
  const read = async (testId: string): Promise<string | null> => (await observe(page, testId)).text
  return { width: await read('width'), pixelRatio: await read('pixel-ratio'), touch: await read('touch'), userAgent: await read('user-agent'), userAgentHeader: await read('user-agent-header') }
}

for (const engine of engines) {
  test(`${engine}: a screen of its own sets the viewport and the pixel ratio, with the browser's own user agent and no touch screen`, async (t) => {
    const browser = await sharedRuntime(engine)
    const app = await openApp(t)
    const page = await openedPage(t, browser, app.url, ownScreen)
    assert.deepEqual(await readScreen(page), { width: '800', pixelRatio: '1', touch: 'false', userAgent: browser.userAgent, userAgentHeader: browser.userAgent })
  })

  test(`${engine}: a touch screen with a user agent of its own holds for every document the page opens`, async (t) => {
    const browser = await sharedRuntime(engine)
    const app = await openApp(t)
    const page = await openedPage(t, browser, app.url, touchScreen)
    const expected = { width: '700', pixelRatio: '2', touch: 'true', userAgent: 'Retest touch screen/1.0', userAgentHeader: 'Retest touch screen/1.0' }
    assert.deepEqual(await readScreen(page), expected)
    assertOk(await goto(page, '/'))
    assert.deepEqual(await readScreen(page), expected)
  })

  test(`${engine}: a phone's layout is ${engine === 'firefox' ? 'refused by name as the page opens' : 'laid out at its width'}`, async (t) => {
    const browser = await sharedRuntime(engine)
    if (engine !== 'firefox') {
      const app = await openApp(t)
      const page = await openedPage(t, browser, app.url, phoneScreen)
      assert.deepEqual(await readScreen(page), { width: '412', pixelRatio: '2.625', touch: 'true', userAgent: 'Retest phone/1.0 Mobile', userAgentHeader: 'Retest phone/1.0 Mobile' })
      return
    }
    await assert.rejects(browser.newPage({ emulation: phoneScreen }, setupMs), (error: unknown) => {
      assert.ok(error instanceof BrowserError)
      assert.deepEqual(error.failure, {
        class: 'unsupported',
        message: 'Not supported: mobileLayout\nThe Playwright driver on Firefox cannot lay a page out as a phone does, which Playwright does not support on Firefox.\nGive this Firefox target a screen with isMobile false, or run it on Chromium or WebKit.',
        details: { capability: 'mobileLayout', driver: 'playwright', drives: 'firefox', inputSent: false },
      })
      return true
    })
  })
}

if (process.platform === 'darwin') {
  test('webkit: on macOS refuses a page with a proxy by name, and opens one without', async (t) => {
    const browser = await sharedRuntime('webkit')
    const proxy = { server: 'http://ada:proxy-pass@127.0.0.1:9', bypass: ['<-loopback>'] }
    await assert.rejects(browser.newPage({ proxy }, setupMs), (error: unknown) => {
      assert.ok(error instanceof BrowserError)
      assert.deepEqual(error.failure.details, { capability: 'proxy', driver: 'playwright', drives: 'webkit', inputSent: false, platform: 'darwin' })
      assert.match(error.failure.message, /^Not supported: proxy\nThe Playwright driver on WebKit cannot send a page through a proxy on macOS, where WebKit puts a page's proxy in place only after the page's first requests have gone\.\nRun this target on Chromium or Firefox, or on WebKit on Linux or Windows, or leave out its proxy\.$/)
      assert.doesNotMatch(error.failure.message, /proxy-pass/, 'the refusal names the proxy by its address alone')
      return true
    })
    const page = await browser.newPage({}, setupMs)
    t.after(() => page.dispose(closeMs))
  })
}

// --- 4. Firefox session-store R1 profile contract ---

function firefoxProfileArg(spawnargs: readonly string[]): string {
  const at = spawnargs.indexOf('-profile')
  const profile = at === -1 ? undefined : spawnargs[at + 1]
  assert.ok(profile !== undefined, `Firefox was started with no -profile: ${spawnargs.join(' ')}`)
  return profile
}

function profileFilesHolding(profile: string, marker: string): string[] {
  const found: string[] = []
  const walk = (folder: string): void => {
    let names: string[]
    try {
      names = readdirSync(folder)
    } catch {
      return
    }
    for (const name of names) {
      const path = join(folder, name)
      try {
        const stat = statSync(path)
        if (stat.isDirectory()) walk(path)
        else if (stat.size < 64 * 1024 * 1024 && readFileSync(path).includes(marker)) found.push(path.slice(profile.length + 1))
      } catch {
        // Firefox removed or locked the file between the listing and the read.
      }
    }
  }
  walk(profile)
  return found
}

test('firefox: driver preferences and kill keep the address of a page opened after the first session save, in its path, query or script, out of profile files', { timeout: 60_000 }, async (t) => {
  const marker = `marker-${Math.random().toString(36).slice(2, 12)}`
  const store = '<!doctype html><title>Store</title><p>Store</p>'
  // Pages the HTTP cache may keep for an hour, one with the marker in its path and its query.
  const site = await servePages(t, { '/': store, [`/signed/${marker}?secret=${marker}`]: store }, { cacheControl: 'max-age=3600' })
  const { firefox } = await loadPlaywright()
  const server = await firefox.launchServer({ headless: true, firefoxUserPrefs: { ...firefoxPreferences } })
  t.after(() => server.close().catch(() => undefined))
  const profile = firefoxProfileArg(server.process().spawnargs)
  const browser = await firefox.connect(server.wsEndpoint())
  const launchContext = await browser.newContext()
  await launchContext.newPage()
  await launchContext.close()
  // Firefox's session store saves once, two seconds after the launch's page; the marker's page opens after that save.
  const firstSave = join(profile, 'sessionstore-backups', 'recovery.jsonlz4')
  for (const end = performance.now() + 10_000; !existsSync(firstSave) && performance.now() < end; ) await delay(50)
  assert.ok(existsSync(firstSave), "Firefox's session store made its one save")

  const context = await browser.newContext()
  const opened = await context.newPage()
  assert.equal((await opened.goto(`${site.url}/signed/${marker}?secret=${marker}`))?.status(), 200)
  await opened.goto(`${site.url}/`)
  await opened.evaluate(`history.pushState(null, '', '/signed/${marker}')`)
  await delay(3000) // a save the change asked for would come two seconds after it
  const whileOpen = profileFilesHolding(profile, marker)
  await context.close()
  await delay(3000) // a save the close asks for comes two seconds after it at the earliest
  const afterClose = profileFilesHolding(profile, marker)
  const ending = server.kill()
  const asTheBrowserEnded = new Set<string>()
  const end = performance.now() + 10_000
  while (existsSync(profile) && performance.now() < end) {
    for (const path of profileFilesHolding(profile, marker)) asTheBrowserEnded.add(path)
    await delay(5)
  }
  await ending
  assert.deepEqual(whileOpen, [], 'no profile file holds the address while open')
  assert.deepEqual(afterClose, [], 'no profile file holds the address after the context closes')
  assert.deepEqual([...asTheBrowserEnded], [], 'no profile file holds the address as the browser ends')
})

// --- 5. Browser loss, freeze, and content-process crash (R4) ---

const freezeOnPress = `<!doctype html><button data-testid="freeze" style="width: 200px; height: 60px">Freeze</button><script>
  document.querySelector('[data-testid="freeze"]').addEventListener('mousedown', () => {
    const request = new XMLHttpRequest()
    request.open('POST', '/pressed', false)
    request.send()
    for (;;) {}
  })
</script>`

const hereHtml = '<!doctype html><title>Here</title><p data-testid="text">Here</p><button data-testid="save">Save</button>'

function contentProcessSkip(engine: WebEngine): string | false {
  if (process.platform === 'win32') return "This test reads the browser's process tree on macOS and Linux only."
  if (engine === 'webkit' && process.platform === 'darwin') return "macOS starts WebKit's content process outside the browser's own processes."
  return false
}

async function contentProcesses(engine: WebEngine, browserPid: number): Promise<number[]> {
  const { stdout } = await promisify(execFile)('ps', ['-axww', '-o', 'pid=,ppid=,command='], { maxBuffer: 256 * 1024 * 1024 })
  const table = stdout.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    return match === null ? [] : [{ pid: Number(match[1]), parent: Number(match[2]), command: match[3] ?? '' }]
  })
  const descendants = new Set<number>([browserPid])
  for (let grew = true; grew; ) {
    grew = false
    for (const entry of table) {
      if (descendants.has(entry.parent) && !descendants.has(entry.pid)) {
        descendants.add(entry.pid)
        grew = true
      }
    }
  }
  const content = engine === 'chromium' ? /--type=renderer/ : engine === 'firefox' ? /\btab$/ : /WebProcess/
  return table.filter((entry) => entry.pid !== browserPid && descendants.has(entry.pid) && content.test(entry.command.trim())).map((entry) => entry.pid)
}

// The folder of Chrome's singleton socket in the temporary folder, from the link in the profile the browser was started
// with; Windows and a headless shell have none. Playwright puts the pipe's switch after the profile, whose path may hold
// a space.
function singletonOf(pid: number): string | undefined {
  if (process.platform === 'win32') return undefined
  const profile = /--user-data-dir=(.+?) --remote-debugging-/.exec(execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)]).toString())?.[1]
  assert.ok(profile !== undefined, `browser ${pid} was started with a profile folder`)
  return existsSync(join(profile, 'SingletonSocket')) ? dirname(readlinkSync(join(profile, 'SingletonSocket'))) : undefined
}

async function stopAnswering(pid: number): Promise<void> {
  if (process.platform !== 'win32') {
    process.kill(-pid, 'SIGSTOP')
    return
  }
  const script = [
    `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class Suspender { [DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr handle); }'`,
    '$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId)',
    `$ids = [System.Collections.Generic.HashSet[int]]::new(); [void]$ids.Add(${pid})`,
    'do { $grew = $false; foreach ($each in $all) { if ($ids.Contains([int]$each.ParentProcessId) -and $ids.Add([int]$each.ProcessId)) { $grew = $true } } } while ($grew)',
    'foreach ($id in $ids) { $status = [Suspender]::NtSuspendProcess([System.Diagnostics.Process]::GetProcessById($id).Handle); if ($status -ne 0) { throw "NtSuspendProcess answered $status for $id" } }',
  ].join('; ')
  await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
}

for (const engine of engines) {
  test(`${engine}: a browser that dies tells its loss once, and its page answers each later command as lost, having sent nothing`, async (t) => {
    const site = await servePages(t, { '/': hereHtml })
    const browser = await freshRuntime(t, engine)
    const page = await openedPage(t, browser, site.url)
    assertOk(await goto(page, '/'))
    const told: string[] = []
    const lost = new Promise<string>((resolve) => browser.onDisconnect(resolve))
    browser.onDisconnect((reason) => told.push(reason))
    endGroup(browser.pid)
    const reason = await within(lost, 5000, 'the browser never told of its loss')
    assert.match(reason, /^the browser (process ended|disconnected)/)
    assert.equal(browser.connected, false)
    const look = await timed(page.execute({ kind: 'observe', locator: { by: 'testId', value: 'text' } }, 5000))
    assert.equal(failureOf(look.value).class, 'session_lost')
    assert.ok(look.ms < 1000, `a look after the loss answers at once, took ${look.ms} ms`)
    assert.match(failureOf(await click(page, 'save', 5000)).message, /^Retest lost the page before it could click getByTestId\('save'\): /)
    await assert.rejects(browser.newPage({}, 1000), (error: unknown) => error instanceof BrowserError && error.failure.class === 'session_lost')
    browser.onDisconnect((late) => told.push(`late: ${late}`))
    assert.deepEqual(told, [reason, `late: ${reason}`])
  })

  test(`${engine}: a click handed over when the browser dies leaves its outcome unknown, never as not sent (R4)`, async (t) => {
    const site = await servePages(t, { '/': freezeOnPress })
    const browser = await freshRuntime(t, engine)
    const page = await openedPage(t, browser, site.url)
    assertOk(await goto(page, '/'))
    const clicking = page.dispatch({ kind: 'click', locator: { by: 'testId', value: 'freeze' } }, 10_000)
    await awaitPosts(site, '/pressed', 1)
    endGroup(browser.pid)
    const { result, input } = await within(clicking, 5000, 'the click never answered once the browser was gone')
    assert.equal(failureOf(result).class, 'outcome_unknown')
    assert.equal(input, 'unknown')
    assert.equal(site.posts('/pressed'), 1, 'the press was never sent again')
  })

  test(`${engine}: a browser that stops answering lets a look answer within its time, and the close ends it within its own`, { timeout: 60_000 }, async (t) => {
    const site = await servePages(t, { '/': hereHtml })
    const browser = await freshRuntime(t, engine)
    const page = await openedPage(t, browser, site.url)
    assertOk(await goto(page, '/'))
    assert.equal((await observe(page, 'text')).text, 'Here')
    const singleton = engine === 'chromium' ? singletonOf(browser.pid) : undefined
    await stopAnswering(browser.pid)
    const look = await timed(page.execute({ kind: 'observe', locator: { by: 'testId', value: 'text' } }, 1000))
    assert.equal(failureOf(look.value).class, 'timeout')
    assert.ok(look.ms < 3000, `the look answered ${look.ms} ms into its 1000 ms`)
    // Chromium is ended after a short wait for its exit, Firefox at once, and WebKit once its close's time is up.
    const budget = engine === 'webkit' ? 1000 : closeMs
    const closing = await timed(browser.close(budget))
    t.diagnostic(`${engine}: the close of a browser that stopped answering took ${Math.round(closing.ms)} ms of its ${budget} ms`)
    assert.ok(closing.ms < 4000, `the close took ${closing.ms} ms`)
    if (engine === 'webkit') assert.ok(closing.ms >= budget - 50, `WebKit was given its whole close to exit, ${closing.ms} ms`)
    assert.equal(groupAlive(browser.pid), false, `process group ${browser.pid} is gone once the close returned`)
    if (singleton !== undefined) assert.equal(existsSync(singleton), false, `Chrome's singleton folder ${singleton} is gone`)
  })

  test(`${engine}: a page whose content process crashes fails the look waiting on it at once, and every later command, while the browser goes on`, { skip: contentProcessSkip(engine) }, async (t) => {
    const site = await servePages(t, { '/': hereHtml })
    const browser = await freshRuntime(t, engine)
    const page = await openedPage(t, browser, site.url)
    assertOk(await goto(page, '/'))
    const content = await contentProcesses(engine, browser.pid)
    assert.ok(content.length > 0, `${engine} has a content process for the page`)
    for (const pid of content) process.kill(pid, 'SIGKILL')
    const later = await timed(page.execute({ kind: 'observe', locator: { by: 'testId', value: 'text' } }, 10_000))
    const failure = failureOf(later.value)
    assert.equal(failure.class, 'session_lost')
    assert.match(failure.message, /the page crashed/)
    assert.ok(later.ms < 5000, `the look after the crash answered after ${later.ms} ms`)
    assert.equal(failureOf(await click(page, 'save', 5000)).class, 'session_lost')
    assert.equal(browser.connected, true, 'the browser itself is still there')
  })
}

// Where Playwright's chrome channel finds Google Chrome on macOS and Linux.
const chromeProgram = process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/opt/google/chrome/chrome'

test("chrome: a close ends Chrome soon after asking, leaves nothing of its group, and removes Chrome's folder in the temporary folder", { skip: process.platform !== 'win32' && existsSync(chromeProgram) ? false : 'Google Chrome is not installed where Playwright finds it on macOS and Linux' }, async (t) => {
  const site = await servePages(t, { '/': hereHtml })
  const folder = await scratchFolder(t)
  const browser = await launchPlaywright({ engine: 'chromium', channel: 'chrome', headless: true, logFile: join(folder, 'browser.log') }, setupMs)
  t.after(() => browser.close(closeMs))
  const page = await browser.newPage({ baseUrl: site.url }, setupMs)
  assertOk(await goto(page, '/'))
  await page.dispose(closeMs)
  const singleton = singletonOf(browser.pid)
  assert.ok(singleton !== undefined && existsSync(singleton), 'Chrome made its folder in the temporary folder')
  const closing = await timed(browser.close(closeMs))
  t.diagnostic(`chrome: the close took ${Math.round(closing.ms)} ms`)
  assert.ok(closing.ms < 3000, `the close took ${closing.ms} ms`)
  assert.equal(groupAlive(browser.pid), false, `process group ${browser.pid} is gone once the close returned`)
  assert.equal(existsSync(singleton), false, `Chrome's folder ${singleton} is gone`)
})

// --- 6. Outright SIGKILL cleanup (recorded runs on all 3 engines, raw run on Chromium, Electron) ---

const killedFile = 'tests/killed.retest.ts'
const waitingTest = `import { test } from 'retest'; test('waits', async ({ page }) => { await page.goto('/'); await new Promise((resolve) => setTimeout(resolve, 20000)) })`
const nextFile = 'tests/next.retest.ts'
const nextTest = `import { test } from 'retest'; test('opens', async ({ page }) => { await page.goto('/') })`
const signedIn = { session: 'sess-Q7c2-Vn94-Kd31', remembered: 'keep-W5r8-Lp26-Tz07', stored: 'store-H3m6-Xb51-Jq84' }
const signedInPage = `<!doctype html><title>Signed in</title><p>Signed in</p><script>
document.cookie = 'session=${signedIn.session}; path=/'
document.cookie = 'remember=${signedIn.remembered}; max-age=3600; path=/'
localStorage.setItem('token', '${signedIn.stored}')
</script>`

function heldOfSignedIn(folders: readonly string[]): string {
  const found: string[] = []
  for (const folder of folders) {
    for (const path of readdirSync(folder, { recursive: true, encoding: 'utf8' })) {
      const file = join(folder, path)
      let bytes: Buffer
      try {
        if (!statSync(file).isFile()) continue
        bytes = readFileSync(file)
      } catch {
        continue
      }
      for (const [name, value] of Object.entries(signedIn)) {
        if (bytes.includes(Buffer.from(value)) || bytes.includes(Buffer.from(value, 'utf16le'))) found.push(`${name} in ${path}`)
      }
    }
  }
  return found.length === 0 ? 'none of them' : found.join('; ')
}

function holdRunGroup(pid: number): OwnedProcessGroup {
  if (!launchesHeldByJob) return new OwnedProcessGroup(pid)
  const supervisor = heldLaunches()?.supervisor
  assert.ok(supervisor !== undefined, "this test reads the run's processes through retest-supervisor")
  return new OwnedProcessGroup(pid, process.pid, jobSystem(supervisor, supervisor.adopt(pid)))
}

function beneathRoot(tree: readonly OwnedProcessIdentity[], root: number): Set<number> {
  const found = new Set<number>([root])
  for (let grew = true; grew; ) {
    grew = false
    for (const entry of tree) {
      if (found.has(entry.parentPid) && !found.has(entry.pid)) {
        found.add(entry.pid)
        grew = true
      }
    }
  }
  return found
}

async function webKitHelpers(engine: WebEngine): Promise<readonly OwnedProcessIdentity[]> {
  if (engine !== 'webkit' || process.platform !== 'darwin') return []
  const folder = dirname(await playwrightExecutable('webkit'))
  return execFileSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,pgid=,command='], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (match === null || !(match[4] ?? '').includes(folder)) return []
    return [{ pid: Number(match[1]), parentPid: Number(match[2]), groupId: Number(match[3]), startedAt: '', command: match[4] ?? '' }]
  })
}

for (const engine of engines) {
  test(`${engine}: a run killed outright in the middle of a recorded test leaves none of its browser's processes`, { skip: recordingSkip, timeout: 120_000 }, async (t) => {
    const app = await servePages(t, { '/': signedInPage })
    const target = engine === 'chromium' ? `chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(app.url)} })` : `{ browser: '${engine}', baseUrl: ${JSON.stringify(app.url)} }`
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: ${target} }, recording: { record: true, required: false, keep: 'all', fps: 10, size: { width: 320, height: 240 } } }`),
      [killedFile]: waitingTest,
      [nextFile]: nextTest,
    })
    const helpersBefore = new Set((await webKitHelpers(engine)).map((entry) => entry.pid))
    if (launchesHeldByJob) heldLaunches()?.prepare()
    const started = await startRun(t, { cwd: root, browser: false, files: [killedFile], timeouts: budgets({ test: 60_000 }) })
    const run = holdRunGroup(started.retest.pid)
    const browser = await started.retest.waitForEvent('browser.started')
    await started.retest.waitForEvent('recording.started')
    await started.retest.waitForEvent('action.completed', (event) => event.command === 'goto')
    for (let reading = 0; reading < 5; reading++) {
      assert.deepEqual(await run.captureAsync(), [])
      await delay(200)
    }
    const tree = run.stillThere
    const ofBrowser = beneathRoot(tree, browser.pid)
    t.diagnostic(`${engine}: the browser ${browser.pid} and ${ofBrowser.size - 1} processes beneath it are recorded, of ${tree.length} the run started`)
    assert.ok(ofBrowser.size > 0, 'the browser is recorded beneath the run')
    started.retest.killOutright()
    const killed = await readFinishedRun(started)
    assert.deepEqual(killed.exit, killedExit)
    const asked = performance.now()
    let left: string[] = []
    for (;;) {
      const running = (await run.remainsAsync()) && run.lastLook !== undefined && 'running' in run.lastLook ? run.lastLook.running : []
      const helpers = (await webKitHelpers(engine)).filter((entry) => !helpersBefore.has(entry.pid))
      left = [...running.filter((entry) => ofBrowser.has(entry.pid)), ...helpers].map((entry) => `${entry.pid} ${entry.command.slice(0, 120)}`)
      const others = running.filter((entry) => !ofBrowser.has(entry.pid) && entry.pid !== started.retest.pid)
      if (left.length === 0) {
        t.diagnostic(`${engine}: nothing of the browser left ${Math.round(performance.now() - asked)} ms after the kill; other processes of the run still running then: ${others.map((entry) => entry.command.slice(0, 60)).join('; ') || 'none'}`)
        break
      }
      if (performance.now() - asked > 15_000) break
      await delay(100)
    }
    assert.deepEqual(left, [], `${engine}: the browser's processes still running 15 s after the run was killed`)

    const { tmp } = started.retest
    const deadFolders = readdirSync(tmp).filter((name) => name.startsWith('retest-browser-'))
    assert.ok(deadFolders.length > 0, `the killed run left its browser's folder in ${tmp}: ${readdirSync(tmp).join(', ')}`)
    assert.deepEqual(readdirSync(tmp).filter((name) => name.startsWith('playwright')), [], 'Playwright made no folder of its own outside the one Retest gave it')
    const inside = deadFolders.flatMap((name) => readdirSync(join(tmp, name)))
    assert.ok(inside.some((name) => name.startsWith(`playwright_${engine}dev_profile-`)), `the browser's profile is inside its folder: ${inside.join(', ')}`)
    t.diagnostic(`${engine}: what the killed run's browser profile held of the signed-in page: ${heldOfSignedIn(deadFolders.map((name) => join(tmp, name)))}`)
    if (launchesHeldByJob) heldLaunches()?.prepare()
    const next = await readFinishedRun(await startRun(t, { cwd: root, browser: false, files: [nextFile], args: ['--no-strict'], timeouts: budgets({ test: 60_000 }), tmp }))
    assert.equal(next.exit.code, 0, next.stderr)
    assert.deepEqual(readdirSync(tmp).filter((name) => name.startsWith('retest-browser-') || name.startsWith('playwright')), [], "the next launch removed the killed run's browser folder, and its own went at its close")
  })
}

const rawFile = 'tests/raw.retest.ts'
const rawWaiting = `import { test } from 'retest'; test('holds the page', { raw: true }, async ({ page }) => { await page.goto('/'); const own = await page.raw(); await own.evaluate(() => document.title); await new Promise((resolve) => setTimeout(resolve, 30000)) })`

function rawEnvironment(t: TestContext): Record<string, string> {
  if (process.platform !== 'darwin') return {}
  const folder = mkdtempSync('/tmp/rt-')
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  return { XDG_RUNTIME_DIR: folder }
}

function socketsIn(folder: string): number {
  try {
    return readdirSync(folder).filter((name) => name.endsWith('.sock')).length
  } catch {
    return 0
  }
}

test('chromium: a run killed outright while a raw test holds its page leaves nothing of its browser once the next launch has run', { timeout: 180_000 }, async (t) => {
  const app = await servePages(t, { '/': signedInPage })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chromium({ executablePath: ${JSON.stringify(browserPath())}, baseUrl: ${JSON.stringify(app.url)} }) } }`),
    [rawFile]: rawWaiting,
    [nextFile]: nextTest,
  })
  const environment = rawEnvironment(t)
  if (launchesHeldByJob) heldLaunches()?.prepare()
  const started = await startRun(t, { cwd: root, browser: false, files: [rawFile], args: ['--no-strict'], timeouts: budgets({ test: 60_000 }), env: environment })
  const browser = await started.retest.waitForEvent('browser.started')
  await started.retest.waitForEvent('action.completed', (event) => event.command === 'goto')
  const [socketFolder] = socketFolders({ ...process.env, ...environment }, process.platform, started.retest.tmp)
  if (socketFolder === undefined) await delay(1500)
  const waited = performance.now()
  while (socketFolder !== undefined && socketsIn(socketFolder) === 0 && performance.now() - waited < 15_000) await delay(100)
  started.retest.killOutright()
  assert.deepEqual((await readFinishedRun(started)).exit, killedExit)
  const asked = performance.now()
  while (groupAlive(browser.pid) && performance.now() - asked < 15_000) await delay(100)
  assert.equal(groupAlive(browser.pid), false, 'chromium: the raw browser was still there 15 s after the run was killed')
  const { tmp } = started.retest
  const launchLeft = readdirSync(tmp).filter((name) => name.startsWith('retest-browser-'))
  assert.ok(launchLeft.some((name) => readdirSync(join(tmp, name)).some((inside) => inside.startsWith('playwright_chromiumdev_profile-'))), `the raw browser's profile lies in its launch folder: ${readdirSync(tmp).join(', ')}`)
  if (socketFolder !== undefined) {
    assert.equal(socketsIn(socketFolder), 1, `the shared socket lies in Playwright's folder for it, ${socketFolder}`)
    assert.equal(statSync(socketFolder).mode & 0o777, 0o700, 'only this user can open that folder')
  }
  if (launchesHeldByJob) heldLaunches()?.prepare()
  const next = await readFinishedRun(await startRun(t, { cwd: root, browser: false, files: [nextFile], args: ['--no-strict'], timeouts: budgets({ test: 60_000 }), tmp }))
  assert.equal(next.exit.code, 0, next.stderr)
  assert.deepEqual(readdirSync(tmp).filter((name) => name.startsWith('retest-browser-') || name.startsWith('playwright')), [], "the next launch removed the killed raw browser's launch folder")
  if (socketFolder !== undefined) assert.equal(socketsIn(socketFolder), 1, "the killed run's empty socket stays, in a folder only this user can open")
})

const electronBinary = process.env['RETEST_TEST_ELECTRON'] ?? join(homedir(), 'Library/Caches/retest-proofs/electron/44.5.1/dist/Electron.app/Contents/MacOS/Electron')
const noElectron =
  process.platform === 'linux'
    ? 'unverified: Retest does not support Electron on Linux, so no Electron app was run'
    : process.platform !== 'darwin' && process.env['RETEST_TEST_ELECTRON'] === undefined
      ? 'unverified: RETEST_TEST_ELECTRON is not set, and Retest has no route yet to an Electron build here'
      : false
const deskMain = `import { app, BrowserWindow } from 'electron'
import { fileURLToPath } from 'node:url'
app.whenReady().then(() => {
  const window = new BrowserWindow({ width: 640, height: 480 })
  void window.loadFile(fileURLToPath(new URL('./index.html', import.meta.url)))
})
app.on('window-all-closed', () => app.quit())
`
const waitingInElectron = `import { test } from 'retest'; test('waits', async ({ page }) => { await page.getByTestId('status').click(); await new Promise((resolve) => setTimeout(resolve, 20000)) })`

function listeningPorts(pid: number): number[] {
  const printed =
    process.platform === 'win32'
      ? execFileSync('powershell', ['-NoProfile', '-Command', `Get-NetTCPConnection -State Listen -OwningProcess ${pid} | ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)" }`], { encoding: 'utf8' }).split(/\r?\n/)
      : spawnSync('lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8' }).stdout.split('\n').flatMap((line) => (line.startsWith('n') ? [line.slice(1)] : []))
  return [...new Set(printed.filter((line) => line.trim() !== '').map((line) => Number(line.trim().slice(line.trim().lastIndexOf(':') + 1))))]
}

function portAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1')
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

test('electron: a run killed outright with an Electron app open leaves none of its processes, and its ports answer nobody', { skip: noElectron, timeout: 120_000 }, async (t) => {
  const root = await writeProject(t, {
    'app/package.json': JSON.stringify({ name: 'retest-killed-desk', private: true, main: 'main.mjs' }),
    'app/main.mjs': deskMain,
    'app/index.html': '<!doctype html><meta charset="utf-8"><title>Desk</title><p data-testid="status">Ready</p>',
    [killedFile]: waitingInElectron,
  })
  await writeFiles(root, { 'retest.config.ts': `import { defineConfig, electron } from 'retest'\n\nexport default defineConfig({ apps: { desk: electron({ executablePath: ${JSON.stringify(electronBinary)}, appPath: ${JSON.stringify(join(root, 'app'))} }) } })\n` })
  if (launchesHeldByJob) heldLaunches()?.prepare()
  const started = await startRun(t, { cwd: root, browser: false, files: [killedFile], timeouts: budgets({ test: 60_000 }) })
  const run = holdRunGroup(started.retest.pid)
  const app = await started.retest.waitForEvent('browser.started')
  await started.retest.waitForEvent('action.completed', (event) => event.command === 'click')
  for (let reading = 0; reading < 5; reading++) {
    assert.deepEqual(await run.captureAsync(), [])
    await delay(200)
  }
  const tree = run.stillThere
  const parent = tree.find((entry) => entry.pid === app.pid)?.parentPid
  const shell = tree.find((entry) => entry.pid === parent && /\bcmd\.exe\b/i.test(entry.command))
  const ofApp = beneathRoot(tree, shell?.pid ?? app.pid)
  t.diagnostic(`electron: the app ${app.pid} and ${ofApp.size - 1} processes with it are recorded, of ${tree.length} the run started`)
  assert.ok(ofApp.size > 1, 'the app and its helpers are recorded beneath the run')
  const ports = listeningPorts(app.pid)
  t.diagnostic(`electron: the app listens on ${JSON.stringify(ports)}`)
  assert.equal(ports.length, 2, "Chromium's debugging port and the Node inspector listen while the app runs")
  for (const port of ports) assert.equal(await portAnswers(port), true, `port ${port} answers while the app runs`)
  started.retest.killOutright()
  const killed = await readFinishedRun(started)
  assert.deepEqual(killed.exit, killedExit)
  const asked = performance.now()
  let left: string[] = []
  for (;;) {
    const running = (await run.remainsAsync()) && run.lastLook !== undefined && 'running' in run.lastLook ? run.lastLook.running : []
    left = running.filter((entry) => ofApp.has(entry.pid)).map((entry) => `${entry.pid} ${entry.command.slice(0, 120)}`)
    if (left.length === 0) {
      t.diagnostic(`electron: nothing of the app left ${Math.round(performance.now() - asked)} ms after the kill`)
      break
    }
    if (performance.now() - asked > 15_000) break
    await delay(100)
  }
  assert.deepEqual(left, [], "electron: the app's processes still running 15 s after the run was killed")
  for (const port of ports) assert.equal(await portAnswers(port), false, `the app's port ${port} answers nobody once the run was killed`)
})
