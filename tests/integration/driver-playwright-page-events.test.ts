import type { TestContext } from 'node:test'
import type { PageDownload, WebEngine, WebRuntime, WebSession } from '../../src/driver/contract.ts'
import type { OpenedPopup } from '../../src/driver/popups.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { blockedWindow } from '../../src/driver/playwright/page-events-windows.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { assertOk, browserPath, click, closeMs, failureOf, goto, observe, observeUntil, scratchFolder, setupMs, timed, within } from './browser-harness.ts'

// Lane B3 of the Playwright driver through real pages, on Chromium, Firefox and WebKit: R8's window rule, which Retest
// holds from its own record of the input it sent (probe A4, decision D48), a picker nobody waited for, a download, a
// popup nothing waited for closing with its opener, and two things the old WebKit driver met and this one measures: a
// dialog in a popup while its opener is asked something, and a popup's slow beforeunload handler on close().

// The pages: an opener whose buttons open windows, now, twice at once, or seven seconds later, and which opens one by
// itself 300 ms after it loads when asked, and shows each window it opened as open, closed or none; the opened pages; a
// page whose popup beats on the server; a popup with an alert; a popup whose beforeunload handler is slow; a file input
// behind a button; and a file to download.
const opener = `<!doctype html><title>Opener</title>
<button data-testid="now" onclick="track(window.open('/opened?n=now'))">Now</button>
<button data-testid="twice" onclick="track(window.open('/opened?n=first')); track(window.open('/opened?n=second'))">Twice</button>
<button data-testid="later" onclick="setTimeout(() => track(window.open('/opened-late')), 7000)">Later</button>
<button data-testid="beat" onclick="track(window.open('/beat'))">Beat</button>
<button data-testid="alerting" onclick="track(window.open('/alerting'))">Alerting</button>
<button data-testid="guarded" onclick="track(window.open('/guarded'))">Guarded</button>
<button data-testid="slow-asking" onclick="track(window.open('/slow-asking'))">Slow asking</button>
<button data-testid="slow-silent" onclick="track(window.open('/slow-silent'))">Slow silent</button>
<p data-testid="status">Ready</p>
<p data-testid="state"></p>
<script>
  const windows = []
  function track(opened) { windows.push(opened) }
  setInterval(() => {
    document.querySelector('[data-testid=state]').textContent = windows.map((opened) => (opened === null ? 'none' : opened.closed ? 'closed' : 'open')).join(' ')
  }, 50)
  if (location.search.includes('unasked')) setTimeout(() => track(window.open('/opened-unasked')), 300)
</script>`
const opened = '<!doctype html><title>Opened</title><p data-testid="here">Opened</p>'
const beat = '<!doctype html><title>Beat</title><p>Beat</p><script>setInterval(() => fetch("/beat-ping", { method: "POST" }), 100)</script>'
const alerting = `<!doctype html><title>Alerting</title><button data-testid="alert" onclick="alert('From the popup'); document.querySelector('[data-testid=said]').textContent = 'Answered'">Alert</button><p data-testid="said">Waiting</p>`
// Chrome asks a beforeunload only of a page that had a click, so the popup is clicked first; its handler keeps the
// page busy for 400 ms before it asks, which WebKit's own driver met as a close passing without the dialog.
const guarded = `<!doctype html><title>Guarded</title><button data-testid="touch" onclick="document.querySelector('[data-testid=touched]').textContent = 'Touched'">Touch</button><p data-testid="touched">Untouched</p>
<script>addEventListener('beforeunload', (event) => { const end = performance.now() + 400; while (performance.now() < end) {} event.preventDefault(); event.returnValue = 'Leave?' })</script>`
// Two handlers that keep the page busy for 2.5 s (lane E): one asks after it, the other asks nothing.
const slowHandler = (asks: boolean): string => `<!doctype html><title>Slow</title><button data-testid="touch" onclick="document.querySelector('[data-testid=touched]').textContent = 'Touched'">Touch</button><p data-testid="touched">Untouched</p>
<script>addEventListener('beforeunload', (event) => { const end = performance.now() + 2500; while (performance.now() < end) {} ${asks ? "event.preventDefault(); event.returnValue = 'Leave?'" : ''} })</script>`
const picker = `<!doctype html><title>Picker</title><input type="file" hidden data-testid="input"><button data-testid="upload" onclick="document.querySelector('[data-testid=input]').click()">Upload</button><pre data-testid="heard"></pre>
<script>for (const type of ['input', 'change', 'cancel']) document.querySelector('[data-testid=input]').addEventListener(type, () => { document.querySelector('[data-testid=heard]').textContent += type + ' ' })</script>`
const exporting = '<!doctype html><title>Export</title><a href="/notes.txt" download data-testid="export">Export</a>'
const notes = 'first line\nsecond line\n'

type Site = { readonly url: string; asked(path: string): number }

// Serves the pages by path, a query ignored, and counts every request by its path.
async function serve(t: TestContext): Promise<Site> {
  const pages: Record<string, string> = { '/opener': opener, '/opened': opened, '/opened-unasked': opened, '/opened-late': opened, '/beat': beat, '/alerting': alerting, '/guarded': guarded, '/slow-asking': slowHandler(true), '/slow-silent': slowHandler(false), '/picker': picker, '/export': exporting }
  const asked = new Map<string, number>()
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    asked.set(path, (asked.get(path) ?? 0) + 1)
    if (path === '/notes.txt') {
      response.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="notes.txt"' })
      response.end(notes)
      return
    }
    const html = pages[path]
    response.writeHead(html === undefined ? (request.method === 'POST' ? 204 : 404) : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(html ?? '')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return { url: `http://127.0.0.1:${address.port}`, asked: (path) => asked.get(path) ?? 0 }
}

type Launched = { readonly browser: WebRuntime; readonly log: () => string }

async function launched(t: TestContext, engine: WebEngine): Promise<Launched> {
  const folder = await scratchFolder(t)
  const logFile = join(folder, 'browser.log')
  const program = engine === 'chromium' ? { executablePath: browserPath() } : {}
  const browser = await launchPlaywright({ engine, ...program, headless: true, logFile }, setupMs)
  t.after(() => browser.close(closeMs))
  return { browser, log: () => readFileSync(logFile, 'utf8') }
}

async function pageOn(t: TestContext, browser: WebRuntime, site: Site, path: string, downloads?: string): Promise<WebSession> {
  const page = await browser.newPage({ baseUrl: site.url, ...(downloads === undefined ? {} : { downloads }) }, setupMs)
  t.after(() => page.dispose(closeMs))
  assertOk(await goto(page, path))
  return page
}

// Arms the page for a popup, then runs what opens it, as page.popup() does, and gives the popup.
async function popupFrom(page: WebSession, opening: () => Promise<CommandResult>): Promise<OpenedPopup> {
  assert.ok(page.armPopup !== undefined, 'a page of the Playwright driver hands over the pages it opens')
  const arming = await page.armPopup({ timeoutMs: defaultTimeouts.action, setupMs })
  assert.ok(arming.ok, JSON.stringify(arming))
  const acted = opening()
  const wait = await within(arming.opened, defaultTimeouts.action, 'no popup was handed over')
  assert.ok(wait.ok, JSON.stringify(wait))
  assertOk(await acted)
  return wait.popup
}

async function stateOf(page: WebSession, expected: string, timeoutMs: number = defaultTimeouts.assertion): Promise<void> {
  await observeUntil(page, 'state', (seen) => seen.text === expected, timeoutMs)
}

const engines: readonly { readonly engine: WebEngine; readonly label: string }[] = [
  { engine: 'chromium', label: 'Chromium' },
  { engine: 'firefox', label: 'Firefox' },
  { engine: 'webkit', label: 'WebKit' },
]

for (const { engine, label } of engines) {
  test(`${label}: a window a click opens is kept, as the one the click's handler opens at once`, async (t) => {
    const site = await serve(t)
    const { browser } = await launched(t, engine)
    const page = await pageOn(t, browser, site, '/opener')
    const popup = await popupFrom(page, () => click(page, 'now'))
    assert.equal((await observe(popup.page, 'here')).text, 'Opened')
    await stateOf(page, 'open')
    await popup.page.dispose(closeMs)
    await stateOf(page, 'closed')
  })

  test(`${label}: a window the page opens with no input of Retest behind it is closed at once, recorded, and a wait for it fails`, async (t) => {
    const site = await serve(t)
    const { browser, log } = await launched(t, engine)
    const page = await browser.newPage({ baseUrl: site.url }, setupMs)
    t.after(() => page.dispose(closeMs))
    assert.ok(page.armPopup !== undefined)
    const arming = await page.armPopup({ timeoutMs: defaultTimeouts.action, setupMs })
    assert.ok(arming.ok)
    assertOk(await goto(page, '/opener?unasked'))
    assert.deepEqual(await within(arming.opened, defaultTimeouts.action, 'the wait did not end'), { ok: false, failure: blockedWindow() })
    await stateOf(page, 'closed')
    assert.match(log(), /the page opened http:\/\/127\.0\.0\.1:\d+\/opened-unasked without a click, a tap or a key press behind it; Retest closed it/)
    // A person's browser never asks for a blocked window's document. Playwright hands the window over once it has.
    t.diagnostic(`the blocked window asked the server for its document ${site.asked('/opened-unasked')} time(s)`)
  })

  test(`${label}: two windows from one click, the first is kept and the second closed, and the browser's log names each`, async (t) => {
    const site = await serve(t)
    const { browser, log } = await launched(t, engine)
    const page = await pageOn(t, browser, site, '/opener')
    assertOk(await click(page, 'twice'))
    await stateOf(page, 'open closed')
    assert.match(log(), /the page opened (?:http:\/\/127\.0\.0\.1:\d+\/\S+|a window) after a click, a tap or a key press of Retest's, and nothing waited for it; Retest keeps it open beside the page until the test ends/)
    assert.match(log(), /the page opened (?:http:\/\/127\.0\.0\.1:\d+\/\S+|a window) without a click, a tap or a key press behind it; Retest closed it/)
  })

  // Lane G5, C-089: several waits for a window at once, each taking its own, the oldest first, with R8 intact.
  test(`${label}: two waits armed together take their own windows, the oldest the first window to open`, async (t) => {
    const site = await serve(t)
    const { browser } = await launched(t, engine)
    const page = await pageOn(t, browser, site, '/opener')
    assert.ok(page.armPopup !== undefined)
    const first = await page.armPopup({ timeoutMs: defaultTimeouts.action, setupMs })
    const second = await page.armPopup({ timeoutMs: defaultTimeouts.action, setupMs })
    assert.ok(first.ok && second.ok, JSON.stringify([first, second]))
    let secondSettled = false
    void second.opened.then(() => {
      secondSettled = true
    })
    assertOk(await click(page, 'now'))
    const one = await within(first.opened, defaultTimeouts.action, 'the oldest wait got no window')
    assert.ok(one.ok, JSON.stringify(one))
    assert.equal(secondSettled, false, 'the second wait still waits once the first window went to the oldest')
    assertOk(await click(page, 'now'))
    const two = await within(second.opened, defaultTimeouts.action, 'the second wait got no window')
    assert.ok(two.ok, JSON.stringify(two))
    assert.notEqual(one.popup.page, two.popup.page, 'each wait has a window of its own')
    for (const popup of [one.popup, two.popup]) assert.equal((await observe(popup.page, 'here')).text, 'Opened')
    await stateOf(page, 'open open')
  })

  test(`${label}: with two waits armed, a window with no input behind it is closed and fails the oldest, and the other takes the next window`, async (t) => {
    const site = await serve(t)
    const { browser } = await launched(t, engine)
    const page = await browser.newPage({ baseUrl: site.url }, setupMs)
    t.after(() => page.dispose(closeMs))
    assert.ok(page.armPopup !== undefined)
    const first = await page.armPopup({ timeoutMs: defaultTimeouts.action, setupMs })
    const second = await page.armPopup({ timeoutMs: defaultTimeouts.action, setupMs })
    assert.ok(first.ok && second.ok, JSON.stringify([first, second]))
    assertOk(await goto(page, '/opener?unasked'))
    assert.deepEqual(await within(first.opened, defaultTimeouts.action, 'the oldest wait did not end'), { ok: false, failure: blockedWindow() })
    await stateOf(page, 'closed')
    assertOk(await click(page, 'now'))
    const taken = await within(second.opened, defaultTimeouts.action, 'the second wait got no window')
    assert.ok(taken.ok, JSON.stringify(taken))
    assert.equal((await observe(taken.popup.page, 'here')).text, 'Opened')
    await stateOf(page, 'closed open')
  })

  test(`${label}: a window seven seconds after its click is closed`, async (t) => {
    const site = await serve(t)
    const { browser } = await launched(t, engine)
    const page = await pageOn(t, browser, site, '/opener')
    assertOk(await click(page, 'later'))
    await delay(6000) // the window opens on a seven-second timer, so nothing may stand in the list before it
    assert.equal((await observe(page, 'state')).text, '', 'no window before its timer')
    await stateOf(page, 'closed', 6000)
  })

  test(`${label}: a page nothing waited for is kept beside its opener, and closes with it`, async (t) => {
    const site = await serve(t)
    const { browser } = await launched(t, engine)
    const page = await browser.newPage({ baseUrl: site.url }, setupMs)
    assertOk(await goto(page, '/opener'))
    assertOk(await click(page, 'beat'))
    await stateOf(page, 'open')
    const beating = performance.now() + 5000
    while (site.asked('/beat-ping') < 3 && performance.now() < beating) await delay(25) // a poll for the beats, bounded by its own five seconds
    assert.ok(site.asked('/beat-ping') >= 3, 'the page it opened runs')
    await page.dispose(closeMs)
    await delay(300) // the beats still in flight as the opener closed reach the server
    const after = site.asked('/beat-ping')
    await delay(600) // a page still open would beat six times in this while
    assert.equal(site.asked('/beat-ping'), after, 'the page it opened went with it')
  })

  test(`${label}: a picker nobody waited for fails the click that opened it, and the next picker is caught`, async (t) => {
    const site = await serve(t)
    const { browser } = await launched(t, engine)
    const page = await pageOn(t, browser, site, '/picker')
    const failure = failureOf(await click(page, 'upload'))
    assert.deepEqual(failure, { class: 'not_actionable', message: "The page opened a file picker as Retest went to click getByTestId('upload'), and nothing was waiting for one. Retest closed the picker.", details: { picker: 'file', inputSent: true } })
    await delay(200) // what the page hears of the closed picker, if anything, reaches its list
    t.diagnostic(`the page heard "${(await observe(page, 'heard')).text ?? ''}" from the picker nobody waited for`)
    const files = page.files
    assert.ok(files !== undefined)
    const arm = files.armFileChooser()
    assertOk(await click(page, 'upload'))
    const caught = await within(arm.opened, defaultTimeouts.action, 'the second picker was not caught')
    const path = join(await scratchFolder(t), 'notes.txt')
    writeFileSync(path, notes)
    const given = await page.execute({ kind: 'setChooserFiles', chooser: caught.id, files: [{ path, folder: '/' }], paths: [path], mimeTypes: [null] }, defaultTimeouts.action)
    assert.ok(given.ok && given.kind === 'setChooserFiles', JSON.stringify(given))
    assert.deepEqual(given.files, [{ name: 'notes.txt', size: Buffer.byteLength(notes), type: 'text/plain' }])
    assert.match((await observe(page, 'heard')).text ?? '', /input change $/)
  })

  test(`${label}: a download is saved into the page's folder whole`, async (t) => {
    const site = await serve(t)
    const { browser } = await launched(t, engine)
    const folder = join(await scratchFolder(t), 'downloads')
    const page = await pageOn(t, browser, site, '/export', folder)
    const began = Promise.withResolvers<PageDownload>()
    const listening = page.files?.onDownload
    assert.ok(listening !== undefined, 'a page with a downloads folder tells of its downloads')
    listening((download) => began.resolve(download))
    assertOk(await click(page, 'export'))
    const download = await within(began.promise, defaultTimeouts.action, 'no download began')
    assert.equal(download.suggestedFilename, 'notes.txt')
    assert.equal(download.startedIn, undefined)
    const end = await within(download.ended, defaultTimeouts.action, 'the download did not end')
    assert.ok(end.state === 'completed', JSON.stringify(end))
    assert.equal(readFileSync(end.filePath, 'utf8'), notes)
    assert.deepEqual(readdirSync(folder), [download.guid])
  })

  test(`${label}: a dialog a popup shows while its opener is asked something: the opener answers, or its look ends within its time`, async (t) => {
    const site = await serve(t)
    const { browser } = await launched(t, engine)
    const page = await pageOn(t, browser, site, '/opener')
    const popup = await popupFrom(page, () => click(page, 'alerting'))
    assert.ok(popup.page.armDialog !== undefined && popup.page.answerDialog !== undefined)
    const arming = popup.page.armDialog(defaultTimeouts.action)
    assert.ok(arming.ok)
    const clicking = click(popup.page, 'alert')
    const wait = await within(arming.opened, defaultTimeouts.action, 'the popup gave no dialog')
    assert.ok(wait.ok, JSON.stringify(wait))
    const { value: look, ms } = await timed(page.execute({ kind: 'observe', locator: { by: 'testId', value: 'status' } }, 3000))
    t.diagnostic(`with the popup's alert open, a look at its opener ${look.ok ? 'answered' : `failed ${look.failure.class}`} in ${Math.round(ms)} ms`)
    assert.ok(ms < 4500, `the look ended within its time, took ${ms} ms`)
    // Where the popup shares its opener's process, the alert holds the opener too, and its timeout says which dialog.
    if (!look.ok) assert.deepEqual([look.failure.class, look.failure.details?.['dialogElsewhere']], ['timeout', 'alert'])
    assert.deepEqual(await popup.page.answerDialog(wait.dialog.id, { accept: true }, defaultTimeouts.action), { ok: true })
    assertOk(await within(clicking, defaultTimeouts.action, 'the click did not finish once the alert was answered'))
    assert.equal((await observe(popup.page, 'said')).text, 'Answered')
  })

  test(`${label}: a popup whose beforeunload handler is slow is closed through its dialog, or without one, and never left open`, async (t) => {
    const site = await serve(t)
    const { browser } = await launched(t, engine)
    const page = await pageOn(t, browser, site, '/opener')
    const popup = await popupFrom(page, () => click(page, 'guarded'))
    assertOk(await click(popup.page, 'touch'))
    assert.ok(popup.page.armDialog !== undefined && popup.page.answerDialog !== undefined)
    const arming = popup.page.armDialog(2000)
    assert.ok(arming.ok)
    const closing = popup.page.execute({ kind: 'close' }, defaultTimeouts.cleanup)
    const wait = await arming.opened
    if (wait.ok) {
      assert.equal(wait.dialog.type, 'beforeunload')
      assert.deepEqual(await popup.page.answerDialog(wait.dialog.id, { accept: true }, defaultTimeouts.action), { ok: true })
    }
    const closed = await closing
    t.diagnostic(`close: the beforeunload dialog ${wait.ok ? 'was handed over' : 'never opened'}, and the close answered ${JSON.stringify(closed)}`)
    assert.deepEqual(closed, { ok: true, kind: 'close' })
    assert.deepEqual(await within(popup.gone, defaultTimeouts.cleanup, 'the closed popup is not gone'), { kind: 'closed' })
  })

  // A close waits for a slow handler's dialog wherever the browser does: Chromium shows it, and Firefox and WebKit close
  // such a page themselves. On WebKit Retest's own close of a page that asked nothing waits for no fixed time (the
  // re-check of lane E, finding 4).
  test(`${label}: a popup whose beforeunload handler runs 2.5 s and asks stays when its dialog is dismissed, and one that asks nothing closes`, async (t) => {
    const site = await serve(t)
    const { browser } = await launched(t, engine)
    const page = await pageOn(t, browser, site, '/opener')
    const asking = await popupFrom(page, () => click(page, 'slow-asking'))
    assertOk(await click(asking.page, 'touch'))
    assert.ok(asking.page.armDialog !== undefined && asking.page.answerDialog !== undefined)
    const arming = asking.page.armDialog(defaultTimeouts.action)
    assert.ok(arming.ok)
    const closing = asking.page.execute({ kind: 'close' }, defaultTimeouts.action)
    const wait = await arming.opened
    if (engine !== 'chromium') {
      // The browser itself closes a page whose beforeunload handlers keep it busy, with no dialog: Firefox after about a
      // second, WebKit after about 50 ms, as Playwright 1.65.1 alone does on Linux and Windows (lane E). Retest asks
      // nothing of its own there, and the close is done.
      assert.ok(!wait.ok, JSON.stringify(wait))
      assert.deepEqual(await closing, { ok: true, kind: 'close' })
    } else {
      assert.ok(wait.ok, JSON.stringify(wait))
      assert.equal(wait.dialog.type, 'beforeunload')
      assert.deepEqual(await asking.page.answerDialog(wait.dialog.id, { accept: false }, defaultTimeouts.action), { ok: true })
      assert.deepEqual(failureOf(await closing), { class: 'not_actionable', message: 'Retest could not close the page: its beforeunload dialog was dismissed, so the page stayed where it was.', details: { dialog: 'beforeunload', inputSent: true } })
      assert.equal((await observe(asking.page, 'touched')).text, 'Touched', 'the page stayed')
    }
    const silent = await popupFrom(page, () => click(page, 'slow-silent'))
    assertOk(await click(silent.page, 'touch'))
    const { value: closed, ms } = await timed(silent.page.execute({ kind: 'close' }, defaultTimeouts.action))
    t.diagnostic(`the page whose handler asked nothing closed in ${Math.round(ms)} ms`)
    assert.deepEqual(closed, { ok: true, kind: 'close' })
    assert.deepEqual(await within(silent.gone, defaultTimeouts.cleanup, 'the closed popup is not gone'), { kind: 'closed' })
  })
}
