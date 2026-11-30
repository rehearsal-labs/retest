import type { TestContext } from 'node:test'
import type { WebEngine, WebRuntime, WebSession } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { BrowserError } from '../../src/browser/browser-error.ts'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { endGroup, groupAlive } from '../../src/driver/playwright/runtime.ts'
import { assertOk, awaitPosts, browserPath, click, closeMs, failureOf, goto, observe, scratchFolder, servePages, setupMs, timed, within } from './browser-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// What the Playwright driver does when it loses what a test runs on, on each of its three engines (R4, what Retest could
// not finish never reads as a pass): a browser that dies tells its loss once and every later command answers lost, a
// click it was given answers that its outcome is unknown, a browser that stops answering lets each command answer
// within its time and is ended by the close within the close's time, and a page whose content process crashes fails
// the command waiting on it at once and every later one, while its browser goes on.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? false : 'These cases are of the Playwright driver; set RETEST_DRIVER=playwright.'

// Posts to /pressed with a synchronous request, so the server knows the press arrived, then never returns.
const freezeOnPress = `<!doctype html><button data-testid="freeze" style="width: 200px; height: 60px">Freeze</button><script>
  document.querySelector('[data-testid="freeze"]').addEventListener('mousedown', () => {
    const request = new XMLHttpRequest()
    request.open('POST', '/pressed', false)
    request.send()
    for (;;) {}
  })
</script>`

const here = '<!doctype html><title>Here</title><p data-testid="text">Here</p><button data-testid="save">Save</button>'

async function started(t: TestContext, engine: WebEngine): Promise<WebRuntime> {
  const folder = await scratchFolder(t)
  const program = engine === 'chromium' ? { executablePath: browserPath() } : {}
  const browser = await launchPlaywright({ engine, ...program, headless: true, logFile: join(folder, 'browser.log') }, setupMs)
  t.after(() => browser.close(closeMs))
  return browser
}

async function opened(t: TestContext, browser: WebRuntime, baseUrl: string): Promise<WebSession> {
  const page = await browser.newPage({ baseUrl }, setupMs)
  t.after(() => page.dispose(closeMs))
  return page
}

for (const engine of engines) {
  test(`${engine}: a browser that dies tells its loss once, and its page answers each later command as lost, having sent nothing`, { skip }, async (t) => {
    const site = await servePages(t, { '/': here })
    const browser = await started(t, engine)
    const page = await opened(t, browser, site.url)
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

  test(`${engine}: a click handed over when the browser dies leaves its outcome unknown, never as not sent (R4)`, { skip }, async (t) => {
    const site = await servePages(t, { '/': freezeOnPress })
    const browser = await started(t, engine)
    const page = await opened(t, browser, site.url)
    assertOk(await goto(page, '/'))
    const clicking = page.dispatch({ kind: 'click', locator: { by: 'testId', value: 'freeze' } }, 10_000)
    await awaitPosts(site, '/pressed', 1)
    endGroup(browser.pid)
    const { result, input } = await within(clicking, 5000, 'the click never answered once the browser was gone')
    assert.equal(failureOf(result).class, 'outcome_unknown')
    assert.equal(input, 'unknown')
    assert.equal(site.posts('/pressed'), 1, 'the press was never sent again')
  })

  test(`${engine}: a browser that stops answering lets a look answer within its time, and the close ends it within its own`, { skip, timeout: 60_000 }, async (t) => {
    const site = await servePages(t, { '/': here })
    const browser = await started(t, engine)
    const page = await opened(t, browser, site.url)
    assertOk(await goto(page, '/'))
    assert.equal((await observe(page, 'text')).text, 'Here')
    await stopAnswering(browser.pid)
    const look = await timed(page.execute({ kind: 'observe', locator: { by: 'testId', value: 'text' } }, 1000))
    assert.equal(failureOf(look.value).class, 'timeout')
    assert.ok(look.ms < 3000, `the look answered ${look.ms} ms into its 1000 ms`)
    const closing = await timed(browser.close(closeMs))
    t.diagnostic(`${engine}: the close of a browser that stopped answering took ${Math.round(closing.ms)} ms of its ${closeMs} ms`)
    assert.ok(closing.ms < closeMs + 3000, `the close took ${closing.ms} ms`)
    assert.equal(groupAlive(browser.pid), false, `process group ${browser.pid} is gone once the close returned`)
  })

  const crashSkip = skip !== false ? skip : contentProcessSkip(engine)
  test(`${engine}: a page whose content process crashes fails the look waiting on it at once, and every later command, while the browser goes on`, { skip: crashSkip }, async (t) => {
    const site = await servePages(t, { '/': here })
    const browser = await started(t, engine)
    const page = await opened(t, browser, site.url)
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

// Where a page's content process can be found by this test, among the browser's descendants: not on Windows, where
// this test reads no process tree, and not for WebKit on macOS, whose content process macOS starts outside the browser's.
function contentProcessSkip(engine: WebEngine): string | false {
  if (process.platform === 'win32') return "This test reads the browser's process tree on macOS and Linux only."
  if (engine === 'webkit' && process.platform === 'darwin') return "macOS starts WebKit's content process outside the browser's own processes."
  return false
}

// The browser's descendants that run a page's content, by the words each engine's command line carries: Chromium's
// renderers, Firefox's tab processes, and WebKit's web processes, WPEWebProcess in its headless Linux build.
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

// Makes the browser stop answering without ending it: on macOS and Linux every process of its group stopped, since
// WebKit's program there is a script that runs the browser beneath it; on Windows every process beneath it suspended,
// since Firefox's program there can start the browser as a process of its own.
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
