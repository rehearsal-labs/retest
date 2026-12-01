import type { ChildProcess } from 'node:child_process'
import type { TestContext } from 'node:test'
import type { Pages } from './browser-harness.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Failure } from '../../src/protocol/failures.ts'
import { BrowserError } from '../../src/browser/browser-error.ts'
import { holdLaunch, launchOwnership, prepareOwnedLaunch } from '../../src/shared/process-system.ts'
import { closeGraceMs } from '../../src/browser/contract.ts'
import {
  assertOk,
  awaitPosts,
  browserPath,
  byTestId,
  click,
  closeMs,
  failureOf,
  goto,
  groupExists,
  groupsOf,
  launch,
  observe,
  observeUntil,
  openPage,
  processesUsing,
  profileOf,
  scratchFolder,
  servePages,
  setupMs,
  timed,
  waitForGroupEnd,
  within,
} from './browser-harness.ts'
import { crashBrowser, drivenByPlaywright } from './engines.ts'
import { killBrowserFromOutside } from './outside-kill.ts'

// A profile path ends in its folder's name after the platform's own separator.
const pathSeparator = process.platform === 'win32' ? '\\\\' : '/'

// Posts to /pressed with a synchronous request, so the server knows the press arrived, then never returns.
const FREEZE_ON_PRESS = `<!doctype html><button data-testid="freeze" style="width: 200px; height: 60px">Freeze</button><script>
  document.querySelector('[data-testid="freeze"]').addEventListener('mousedown', () => {
    const request = new XMLHttpRequest()
    request.open('POST', '/pressed', false)
    request.send()
    for (;;) {}
  })
</script>`

// Tells the server, with a synchronous request, that it is about to spin forever.
const BUSY_AFTER_LOAD = `<!doctype html><p data-testid="text">Busy</p><script>
  addEventListener('load', () => setTimeout(() => {
    const request = new XMLHttpRequest()
    request.open('POST', '/busy', false)
    request.send()
    for (;;) {}
  }, 50))
</script>`

// A disabled button below the fold: Retest scrolls it into view on its first look, which the page reports,
// and then waits for it to be enabled.
const FAR_AND_DISABLED = `<!doctype html><div style="height: 3000px"></div><button data-testid="far" disabled>Far</button><script>
  addEventListener('scroll', () => fetch('/looked', { method: 'POST' }), { once: true })
</script>`

// The button is enabled only once the one above it is clicked, and says when it is clicked itself.
const ENABLED_LATER = `<!doctype html><button data-testid="enable">Enable</button><div style="height: 3000px"></div>
<button data-testid="far" disabled>Far</button><script>
  const far = document.querySelector('[data-testid="far"]')
  addEventListener('scroll', () => fetch('/looked', { method: 'POST' }), { once: true })
  document.querySelector('[data-testid="enable"]').addEventListener('click', () => { far.disabled = false })
  far.addEventListener('click', () => fetch('/clicked', { method: 'POST' }))
</script>`

// Tells the server the press arrived, then keeps the page busy long enough for Retest to be stopped mid-click.
const BUSY_ON_PRESS = `<!doctype html><button data-testid="hold" style="width: 200px; height: 60px">Hold</button>
<p data-testid="status">idle</p><script>
  const hold = document.querySelector('[data-testid="hold"]')
  const status = document.querySelector('[data-testid="status"]')
  hold.addEventListener('mousedown', () => {
    status.textContent = 'pressed'
    const request = new XMLHttpRequest()
    request.open('POST', '/pressed', false)
    request.send()
    const end = performance.now() + 1500
    while (performance.now() < end) {}
  })
  hold.addEventListener('mouseup', () => { status.textContent += ' released' })
  hold.addEventListener('click', () => { status.textContent += ' clicked' })
</script>`

const interrupted: Failure = { class: 'interrupted', message: 'The run was interrupted.' }

// How long a click on the disabled button has waited when the Playwright driver's case acts on it. Retest's own driver
// scrolls the button into view on its first look, which the page reports; Playwright waits for the button to be enabled
// before it scrolls, so nothing in the page says the wait began, and a pause well inside the click's time stands in.
const playwrightWaitMs = 500

// Waits until the click on the disabled button has begun to wait for it.
async function clickWaits(site: Pages): Promise<void> {
  if (drivenByPlaywright()) await delay(playwrightWaitMs) // nothing in the page tells that Playwright's wait began
  else await awaitPosts(site, '/looked', 1)
}

const STORAGE = `<!doctype html><p data-testid="before"></p><script>
  document.querySelector('[data-testid="before"]').textContent = (localStorage.getItem('seen') ?? 'nothing') + ' ' + (document.cookie || 'no cookie')
  localStorage.setItem('seen', 'stored')
  document.cookie = 'visit=1'
</script>`

test('launch reports the browser that ran and owns a process group and a profile', async (t) => {
  const browser = await launch(t)
  assert.equal(browser.product, 'Chrome')
  assert.match(browser.version, /^\d+\.\d+\.\d+\.\d+$/)
  assert.match(browser.userAgent, /Chrome\/\d+/)
  assert.equal(browser.connected, true)
  const profile = await profileOf(browser.pid)
  assert.ok(existsSync(profile))
  const running = await processesUsing(profile)
  assert.ok(running.length > 0)
  const groups = new Set(groupsOf(running))
  assert.deepEqual([...groups], [String(browser.pid)], 'every browser process should be in the browser process group')
})

test('close ends every process of the browser and removes its profile', async (t) => {
  const browser = await launch(t)
  const profile = await profileOf(browser.pid)
  const reasons: string[] = []
  browser.onDisconnect((reason) => reasons.push(reason))
  const closing = browser.close(closeMs)
  assert.equal(browser.close(closeMs), closing, 'a second close waits for the same work')
  await closing
  assert.equal(groupExists(browser.pid), false)
  assert.deepEqual(await processesUsing(profile), [])
  assert.equal(existsSync(profile), false)
  assert.equal(browser.connected, false)
  assert.deepEqual(reasons, ['Retest closed the browser'])
})

test('a killed browser tells each disconnect listener once, including one added afterwards', async (t) => {
  const browser = await launch(t)
  const reasons: string[] = []
  const heard = Promise.withResolvers<void>()
  browser.onDisconnect((reason) => {
    reasons.push(`first: ${reason}`)
    heard.resolve()
  })
  const removed = browser.onDisconnect(() => reasons.push('removed'))
  removed()
  await crashBrowser(browser)
  await within(heard.promise, 5000, 'the listener never heard of the disconnect')
  assert.equal(browser.connected, false)
  const late = new Promise<string>((resolve) => browser.onDisconnect(resolve))
  assert.equal(await late, reasons[0]?.replace('first: ', ''))
  // Closing waits for the process to exit, so both the closed pipe and the exit have been heard by now.
  await browser.close(closeMs)
  assert.equal(reasons.length, 1)
  // Retest's own driver hears the pipe close or the process end; the Playwright driver hears its connection end or the
  // process end, whichever comes first, and on Windows the connection's end comes first (C-140, the Chromium page
  // code's reason for a lost page, rebuilt in the new driver).
  const killed = drivenByPlaywright() ? /^first: the browser (disconnected|process ended with .+)$/ : /^first: the browser (closed the pipe|process ended with signal SIGKILL)$/
  assert.match(reasons[0] ?? '', killed)
})

// Retest's own driver waits for the element itself, so a browser lost during that wait sent nothing. On the Playwright
// driver the wait and the click are one call to Playwright (V5), and from the moment the call is handed over its input
// counts as unknown until Playwright answers; a browser that goes while the call is out leaves no answer to read (D168).
// The run's exit for such a test, 2, is gate C's R4 case in rules.test.ts.
test('killing the browser while an action waits for its element ends the wait: lost before input, or unknown on the Playwright driver', async (t) => {
  const site = await servePages(t, { '/': FAR_AND_DISABLED })
  const browser = await launch(t)
  const page = await openPage(t, browser, site.url)
  assertOk(await goto(page, '/'))
  const clicking = timed(click(page, 'far', 10_000))
  await clickWaits(site)
  await crashBrowser(browser)
  const { value, ms } = await clicking
  const failure = failureOf(value)
  if (drivenByPlaywright()) {
    assert.equal(failure.class, 'outcome_unknown', failure.message)
    assert.match(failure.message, /^Retest lost the page after it began to click getByTestId\('far'\), so it cannot tell whether that took effect: /)
  } else {
    assert.equal(failure.class, 'session_lost', failure.message)
    assert.match(failure.message, /^Retest lost the page before it could click getByTestId\('far'\): /)
  }
  assert.ok(ms < 3000, `the loss should end the wait, took ${ms} ms`)
})

test('killing the browser after the press was sent leaves the outcome unknown', async (t) => {
  const site = await servePages(t, { '/': FREEZE_ON_PRESS })
  const browser = await launch(t)
  const page = await openPage(t, browser, site.url)
  assertOk(await goto(page, '/'))
  const clicking = click(page, 'freeze', 10_000)
  await awaitPosts(site, '/pressed', 1)
  await crashBrowser(browser)
  const failure = failureOf(await clicking)
  assert.equal(failure.class, 'outcome_unknown')
  assert.match(failure.message, /^Retest lost the page after it began to click getByTestId\('freeze'\), so it cannot tell/)
  assert.equal(site.posts('/pressed'), 1)
})

test('a click stopped before it pressed ends at once, sends nothing and says so', async (t) => {
  const site = await servePages(t, { '/': ENABLED_LATER })
  const browser = await launch(t)
  const page = await openPage(t, browser, site.url)
  assertOk(await goto(page, '/'))
  const stop = new AbortController()
  const clicking = timed(page.execute({ kind: 'click', locator: byTestId('far') }, 10_000, stop.signal))
  await clickWaits(site)
  stop.abort(interrupted)
  const { value, ms } = await clicking
  assert.deepEqual(failureOf(value), {
    class: 'interrupted',
    message: "The run was interrupted. Retest stopped before it could click getByTestId('far'), and sent nothing.",
    details: { inputSent: false },
  })
  assert.ok(ms < 1000, `the click should end when stopped, took ${ms} ms`)
  assertOk(await click(page, 'enable'))
  assertOk(await click(page, 'far'))
  await awaitPosts(site, '/clicked', 1)
  assert.equal((await observe(page, 'far')).count, 1)
  assert.equal(site.posts('/clicked'), 1, 'only the later click reached the button')
})

// Retest's own driver sends a click as its own steps and sends nothing after a stop. On the Playwright driver the click
// is one call to Playwright's server, which finishes a click it has begun, so the page may hear the release and the
// click after the stop (V5, D168). Either way the failure says the press went and may have taken effect (R4).
test("a click stopped after its press was sent says the press was sent, and on Retest's own driver is never released", async (t) => {
  const site = await servePages(t, { '/': BUSY_ON_PRESS })
  const browser = await launch(t)
  const page = await openPage(t, browser, site.url)
  assertOk(await goto(page, '/'))
  const stop = new AbortController()
  const clicking = page.execute({ kind: 'click', locator: byTestId('hold') }, 10_000, stop.signal)
  await awaitPosts(site, '/pressed', 1)
  const stoppedAt = performance.now()
  stop.abort(interrupted)
  const value = await clicking
  const ms = performance.now() - stoppedAt
  assert.deepEqual(failureOf(value), {
    class: 'interrupted',
    message:
      "The run was interrupted. Retest had already begun to click getByTestId('hold'). Input it sent is not taken back, so it may have taken effect.",
    details: { inputSent: true },
  })
  assert.ok(ms < 1500, `the click should end while the page is still busy, took ${ms} ms`)
  // The page answers once its press handler returns; a release sent before the stop would have been handled first.
  const status = (await observe(page, 'status')).text
  if (drivenByPlaywright()) {
    assert.ok(status === 'pressed' || status === 'pressed released clicked', `the page shows ${status}`)
    return
  }
  assert.equal(status, 'pressed')
  assert.equal((await observe(page, 'status')).text, 'pressed')
})

test('a command stopped before it starts sends nothing', async (t) => {
  const site = await servePages(t, { '/': ENABLED_LATER })
  const browser = await launch(t)
  const page = await openPage(t, browser, site.url)
  const stop = new AbortController()
  stop.abort(interrupted)
  const failure = failureOf(await page.execute({ kind: 'goto', url: '/' }, 5000, stop.signal))
  assert.deepEqual([failure.class, failure.details], ['interrupted', { inputSent: false }])
  assert.equal(failure.message, `The run was interrupted. Retest stopped before it could open ${site.url}/, and sent nothing.`)
  assert.equal((await observe(page, 'enable')).count, 0, 'the page is still blank')
  assertOk(await goto(page, '/'))
  assert.equal((await observe(page, 'enable')).count, 1)
})

test('closing within a budget too short to close gracefully still ends the browser within the close grace', async (t) => {
  const browser = await launch(t)
  const profile = await profileOf(browser.pid)
  const { ms } = await timed(browser.close(1))
  assert.ok(ms < 1 + closeGraceMs + 500, `took ${ms} ms`)
  assert.equal(groupExists(browser.pid), false)
  assert.equal(existsSync(profile), false)
})

test('a page that cannot open within its budget fails as a setup failure, and the browser stays usable', async (t) => {
  const browser = await launch(t)
  const refused = await browser.newPage({}, 1).then(
    () => undefined,
    (error: unknown) => error,
  )
  assert.ok(refused instanceof BrowserError, String(refused))
  assert.equal(refused.failure.class, 'setup_failed')
  // Retest's own driver names the protocol call that got no answer; the Playwright driver has none to name (C-137,
  // Retest's client for Chrome's protocol, deleted with the old drivers).
  const tooLong = drivenByPlaywright() ? /^Opening a new page took longer than 1 ms\.$/ : /^Could not open a page: \S+ got no response within 1 ms$/
  assert.match(refused.failure.message, tooLong)
  const site = await servePages(t, { '/': '<!doctype html><p data-testid="text">Here</p>' })
  const page = await openPage(t, browser, site.url)
  assertOk(await goto(page, '/'))
  assert.equal((await observe(page, 'text')).text, 'Here')
})

test('once the browser is gone, commands fail at once, new pages are refused and cleanup still completes', async (t) => {
  const browser = await launch(t)
  const profile = await profileOf(browser.pid)
  const page = await openPage(t, browser)
  await crashBrowser(browser)
  await waitForGroupEnd(browser.pid)
  await within(new Promise((resolve) => browser.onDisconnect(resolve)), 5000, 'the browser never reported the disconnect')
  const { value, ms } = await timed(observe(page, 'anything').catch(() => undefined))
  assert.equal(value, undefined, 'observe should fail')
  assert.ok(ms < 500, `took ${ms} ms`)
  const failure = failureOf(await page.execute({ kind: 'click', locator: { by: 'testId', value: 'anything' } }, 5000))
  assert.equal(failure.class, 'session_lost')
  const refused = await browser.newPage({}, setupMs).then(
    () => undefined,
    (error: unknown) => error,
  )
  assert.ok(refused instanceof BrowserError, String(refused))
  assert.equal(refused.failure.class, 'session_lost')
  await page.dispose(closeMs)
  await browser.close(closeMs)
  assert.equal(existsSync(profile), false)
})

test('a browser whose main process is killed from outside after its pages opened closes cleanly once its group is gone', async (t) => {
  const site = await servePages(t, { '/': '<!doctype html><p data-testid="text">Here</p>' })
  const browser = await launch(t)
  const profile = await profileOf(browser.pid)
  for (const page of [await openPage(t, browser, site.url), await openPage(t, browser, site.url)]) assertOk(await goto(page, '/'))
  killBrowserFromOutside(browser.pid, browser.pid)
  await browser.close(closeMs)
  assert.ok(browser.gone !== undefined, 'a Chromium browser says when it is gone')
  await within(browser.gone, 10_000, 'the browser never read as gone')
  assert.equal(groupExists(browser.pid), false)
  assert.deepEqual(await processesUsing(profile), [])
  assert.equal(existsSync(profile), false)
})

test('a press the page never confirms times out once, says it was sent, and is not sent again', async (t) => {
  const site = await servePages(t, { '/': FREEZE_ON_PRESS })
  const browser = await launch(t)
  const page = await browser.newPage({ baseUrl: site.url }, setupMs)
  assertOk(await goto(page, '/'))
  const failure = failureOf(await click(page, 'freeze', 1000))
  assert.equal(failure.class, 'timeout')
  assert.deepEqual(failure.details, { inputSent: true })
  assert.match(failure.message, /did not confirm it within 1000 ms\. It may or may not have taken effect\.$/)
  const { ms } = await timed(page.dispose(3000))
  assert.ok(ms < 3000)
  // The page is gone, so no second press can reach the server after this.
  assert.equal(site.posts('/pressed'), 1)
})

test('a page busy in a loop times out without input and can still be closed', async (t) => {
  const site = await servePages(t, { '/': BUSY_AFTER_LOAD })
  const browser = await launch(t)
  const page = await browser.newPage({ baseUrl: site.url }, setupMs)
  assertOk(await goto(page, '/'))
  await awaitPosts(site, '/busy', 1)
  const read = failureOf(await page.execute({ kind: 'observe', locator: { by: 'testId', value: 'text' } }, 500))
  assert.equal(read.class, 'timeout')
  assert.equal(read.message, "The page did not answer within 500 ms while Retest tried to read getByTestId('text').")
  const press = failureOf(await click(page, 'text', 500))
  assert.deepEqual([press.class, press.details], ['timeout', { inputSent: false }])
  await assert.rejects(page.screenshot(300), (error) => error instanceof BrowserError && error.failure.class === 'timeout')
  await page.dispose(closeMs)
})

test('a page whose renderer crashes fails the command waiting on it at once, and later ones too', async (t) => {
  const site = await servePages(t, { '/': BUSY_AFTER_LOAD })
  const browser = await launch(t)
  const page = await openPage(t, browser, site.url)
  assertOk(await goto(page, '/'))
  await awaitPosts(site, '/busy', 1)
  const reading = timed(page.execute({ kind: 'observe', locator: { by: 'testId', value: 'text' } }, 10_000))
  const renderers = (await processesUsing(await profileOf(browser.pid)))
    .filter((line) => line.includes('--type=renderer'))
    .map((line) => Number(line.trim().split(/\s+/)[0]))
  assert.ok(renderers.length > 0, 'the page has a renderer process')
  // Record the fixture's live process tree after its renderers are listed and before the crash is injected, so a
  // renderer Chrome starts while they are listed is in the record too.
  const crashOwnership = launchOwnership(browser.pid)
  assert.deepEqual(crashOwnership.capture(), [], 'the fixture browser and its descendants are owned by this test')
  for (const pid of renderers) {
    const renderer = crashOwnership.groupFor(pid)
    assert.ok(renderer !== undefined, `renderer ${pid} still has verified ancestry beneath the fixture browser`)
    assert.deepEqual(renderer.signal('SIGKILL'), [])
  }

  const { value, ms } = await reading
  assert.ok(ms < 5000, `the read waiting on the crashed page should fail at once, took ${ms} ms of 10000`)
  const read = failureOf(value)
  assert.equal(read.class, 'session_lost')
  assert.match(read.message, /the page crashed/)
  const later = await timed(click(page, 'text', 10_000))
  assert.ok(later.ms < 500, `a command after the crash should fail at once, took ${later.ms} ms`)
  assert.equal(failureOf(later.value).class, 'session_lost')
  assert.equal(browser.connected, true, 'the browser itself is still there')
})

test('disposing a page ends only that page, and is safe to repeat', async (t) => {
  const site = await servePages(t, { '/': '<!doctype html><p data-testid="text">Here</p>' })
  const browser = await launch(t)
  const first = await browser.newPage({ baseUrl: site.url }, setupMs)
  const second = await openPage(t, browser, site.url)
  assertOk(await goto(first, '/'))
  assertOk(await goto(second, '/'))
  const disposing = first.dispose(closeMs)
  assert.equal(first.dispose(closeMs), disposing)
  await disposing
  const failure = failureOf(await first.execute({ kind: 'observe', locator: { by: 'testId', value: 'text' } }, 1000))
  assert.equal(failure.class, 'session_lost')
  assert.match(failure.message, /the page was closed\.$/)
  await assert.rejects(first.screenshot(1000), (error) => {
    assert.ok(error instanceof BrowserError)
    assert.deepEqual(error.failure, {
      class: 'session_lost',
      message: 'Retest lost the page before it could take a screenshot: the page was closed.',
      details: { reason: 'the page was closed', lost: true },
    })
    return true
  })
  assert.equal((await observe(second, 'text')).text, 'Here')
})

test('each page starts with empty storage and cookies', async (t) => {
  const site = await servePages(t, { '/': STORAGE })
  const browser = await launch(t)
  const first = await openPage(t, browser, site.url)
  assertOk(await goto(first, '/'))
  assertOk(await goto(first, '/'))
  await observeUntil(first, 'before', (seen) => seen.text === 'stored visit=1')
  const second = await openPage(t, browser, site.url)
  assertOk(await goto(second, '/'))
  assert.equal((await observe(second, 'before')).text, 'nothing no cookie')
})

/**
 * What a child prints first, failing by name if it exits first or prints nothing within `timeoutMs`, so a child that
 * dies without printing ends the test rather than holding the file open.
 */
async function firstOutput(child: ChildProcess, exited: Promise<unknown[]>, timeoutMs: number): Promise<string> {
  const { stdout } = child
  assert.ok(stdout !== null, 'the child has a stdout pipe')
  const printed = once(stdout, 'data').then(([chunk]: unknown[]) => String(chunk))
  const ended = exited.then(([code, signal]: unknown[]) => assert.fail(`the child exited with ${String(code ?? signal)} before it printed anything`))
  return within(Promise.race([printed, ended]), timeoutMs, `the child printed nothing within ${timeoutMs} ms`)
}

test('a child that exits before printing fails its first-output wait at once, naming the exit', async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(4)'], { stdio: ['ignore', 'pipe', 'ignore'] })
  const exited = once(child, 'exit')
  await assert.rejects(within(firstOutput(child, exited, 10_000), 5000, 'the wait outlived the child'), /the child exited with 4 before it printed anything/)
})

test('a child that prints nothing fails its first-output wait within its bound', async (t) => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'ignore'] })
  t.after(() => { child.kill('SIGKILL') })
  const exited = once(child, 'exit')
  await assert.rejects(firstOutput(child, exited, 300), /the child printed nothing within 300 ms/)
})

async function launchInChild(t: TestContext, mode: 'exit' | 'wait') {
  const folder = await scratchFolder(t)
  const launchModule = new URL('../../src/browser/launch.ts', import.meta.url).href
  const script = `
    import { launchBrowser } from ${JSON.stringify(launchModule)}
    const browser = await launchBrowser({ executablePath: process.env.RETEST_BROWSER, logFile: process.env.RETEST_LOG, headless: true })
    process.stdout.write(browser.pid + '\\n')
    if (process.env.RETEST_MODE === 'exit') process.stdin.once('data', () => process.exit(3))
    else setInterval(() => {}, 1000)
  `
  // On Windows the child is held in a job of this test's own, which holds the browser it launches too.
  prepareOwnedLaunch()
  const child = spawn(process.execPath, ['--conditions=retest-source', '--input-type=module', '-e', script], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, RETEST_BROWSER: browserPath(), RETEST_LOG: join(folder, 'browser.log'), RETEST_MODE: mode },
  })
  const exited = once(child, 'exit')
  assert.ok(child.pid !== undefined)
  const ownership = holdLaunch(child)
  assert.deepEqual(ownership.capture(), [])
  t.after(() => assert.deepEqual(ownership.signal('SIGKILL'), []))
  const line = await firstOutput(child, exited, 30_000)
  const pid = Number(line.trim())
  assert.ok(Number.isInteger(pid) && pid > 0, `the child printed ${line}`)
  assert.deepEqual(ownership.capture(), [])
  const browserOwnership = ownership.groupFor(pid)
  assert.ok(browserOwnership !== undefined, 'the reported browser was recorded as a descendant of the launched child')
  const profile = await profileOf(pid)
  t.after(async () => {
    assert.deepEqual(browserOwnership.signal('SIGKILL'), [])
    await rm(profile, { recursive: true, force: true })
  })
  t.diagnostic(`child ${child.pid} launched browser ${pid} with profile ${profile}`)
  return { child, exited, pid, profile, ownership }
}

test('when the owning process exits without closing the browser, the browser group is killed', async (t) => {
  const { child, exited, pid, profile } = await launchInChild(t, 'exit')
  assert.equal(groupExists(pid), true)
  child.stdin?.write('go\n')
  const [code] = await exited
  assert.equal(code, 3, 'the exit code the process chose is kept')
  await waitForGroupEnd(pid, 2000)
  assert.equal(existsSync(profile), false)
})

test('when the owning process is killed outright, the browser exits because its pipe closed, and the next launch retains its profile', async (t) => {
  const { child, exited, pid, profile, ownership } = await launchInChild(t, 'wait')
  assert.match(profile, new RegExp(`[${pathSeparator}]retest-profile-${child.pid}-[A-Za-z0-9]+$`), 'the profile names the process that owns it')
  assert.ok(child.pid !== undefined && ownership.verifiedIdentity(child.pid) !== undefined, 'the launched Retest process still has its recorded identity')
  child.kill('SIGKILL')
  await exited
  await waitForGroupEnd(pid, 10_000)
  assert.deepEqual(await processesUsing(profile), [])
  assert.equal(existsSync(profile), true, 'nothing was left to remove it')
  const next = await launch(t)
  assert.equal(existsSync(profile), true, 'a later launch cannot prove the old profile is still disposable')
  // Retest's own driver names a profile after the process that owns it; Playwright names its own temporary folder
  // (C-132, Retest's own records and removal of a browser's profile, deleted for browsers).
  const ownProfile = drivenByPlaywright() ? new RegExp(`[${pathSeparator}]playwright_chromiumdev_profile-[A-Za-z0-9]+$`) : new RegExp(`[${pathSeparator}]retest-profile-${process.pid}-[A-Za-z0-9]+$`)
  assert.match(await profileOf(next.pid), ownProfile)
})
