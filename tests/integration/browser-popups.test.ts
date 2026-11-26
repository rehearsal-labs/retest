import type { TestContext } from 'node:test'
import type { OwnedBrowser, OwnedPage, PageNavigation, WebSession } from '../../src/driver/contract.ts'
import type { OpenedPopup } from '../../src/driver/popups.ts'
import type { TaskApp } from '../../fixtures/task-app/server.ts'
import type { UnwaitedDialog } from '../../src/driver/dialogs.ts'
import type { Pages } from './browser-harness.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { assertOk, check, click, failureOf, fill, goto, observe, observeUntil, openApp, openPage, servePages, setupMs, sharedBrowser, timed, within } from './browser-harness.ts'

// The pages a page opens, on Chrome, against the driver: a page armed for a popup hands over the next page it opens,
// held before its first document, so the popup's first page has Retest's input guard as much as any other. The popup
// is then driven as a page of its own, and closes by its own target, leaving its opener's context.

const browser = sharedBrowser()

async function popupsPage(t: TestContext, on: OwnedBrowser = browser(), partner?: TaskApp): Promise<{ app: TaskApp; page: OwnedPage }> {
  const app = await openApp(t)
  const page = await openPage(t, on, app.url)
  assertOk(await goto(page, partner === undefined ? '/popups' : `/popups?partner=${encodeURIComponent(partner.url)}`))
  return { app, page }
}

// Arms the page for a popup, then clicks what opens it, as page.popup() does. The click is awaited only once the popup
// is set up: a popup window.open made shares its opener's renderer, which is held with it until it runs.
async function popupFrom(page: OwnedPage, target: string, timeoutMs: number = defaultTimeouts.action): Promise<{ popup: OpenedPopup; first: PageNavigation | undefined }> {
  assert.ok(page.armPopup !== undefined, 'a Chromium page hands over the pages it opens')
  const arming = await page.armPopup({ timeoutMs, setupMs })
  assert.ok(arming.ok, JSON.stringify(arming))
  const clicked = click(page, target, timeoutMs)
  const wait = await within(arming.opened, timeoutMs, 'no popup was handed over')
  assert.ok(wait.ok, JSON.stringify(wait))
  const first = await wait.popup.first(timeoutMs)
  assertOk(await clicked)
  return { popup: wait.popup, first }
}

// The path of a page's address. A page Chrome holds before its first document has no address yet: its target's URL is
// empty until that document commits, and so is its path.
function pathOf(url: string | undefined): string {
  return url === undefined || url === '' ? '' : new URL(url).pathname
}

test('a link with a target opens a page that is handed over before its first document, and is driven as a page of its own', async (t) => {
  const { page } = await popupsPage(t)
  const { popup, first } = await popupFrom(page, 'terms')
  assert.equal(pathOf(first?.url), '/popups/terms')
  assert.equal(await first?.title, 'Terms')
  assert.equal(first?.document, 'new')
  assertOk(await fill(popup.page, 'email', 'alice@example.com'))
  assertOk(await click(popup.page, 'save'))
  assert.equal((await observe(popup.page, 'saved')).text, 'Saved alice@example.com')
  // The opener keeps its own page and focus: a command to it still acts on it.
  assert.equal((await observe(page, 'status')).text, 'Ready')
  assertOk(await click(page, 'help'))
  await popup.page.dispose(defaultTimeouts.cleanup)
})

test('a page window.open opens on the same origin is handed over with its first address and title', async (t) => {
  const { page } = await popupsPage(t)
  const { popup, first } = await popupFrom(page, 'help')
  assert.equal(pathOf(first?.url), '/popups/help')
  assert.equal(await first?.title, 'Help')
  assert.equal((await observe(popup.page, 'help-text')).text, 'Ask us anything.')
  await popup.page.dispose(defaultTimeouts.cleanup)
})

test("a sign-in popup on another origin redirects at once, answers its opener and closes itself", async (t) => {
  const partner = await openApp(t)
  const { page } = await popupsPage(t, browser(), partner)
  const { popup, first } = await popupFrom(page, 'partner')
  // The first document is the partner's own first page, which sends the popup on to its sign-in.
  assert.equal(first?.url, `${partner.url}/popups/partner`)
  await observeUntil(popup.page, 'partner-email', (seen) => seen.count === 1)
  assert.equal(popup.page.url, `${partner.url}/popups/partner/sign-in`)
  assertOk(await fill(popup.page, 'partner-email', 'alice@example.com'))
  assertOk(await fill(popup.page, 'partner-password', 'correct horse'))
  assertOk(await click(popup.page, 'sign-in'))
  await observeUntil(page, 'status', (seen) => seen.text === 'Signed in as alice@example.com')
  assert.deepEqual(await within(popup.gone, defaultTimeouts.assertion, 'the popup did not close itself'), { kind: 'closed' })
  // The page is gone with its target, so a look at it fails as a lost page, at once.
  assert.equal(failureOf(await popup.page.execute({ kind: 'observe', locator: { by: 'testId', value: 'sign-in' } }, 1000)).class, 'session_lost')
})

test('a popup that closes itself is told gone, and its opener sees it closed', async (t) => {
  const { page } = await popupsPage(t)
  const { popup, first } = await popupFrom(page, 'flash')
  assert.equal(pathOf(first?.url), '/popups/closing')
  await within(popup.gone, defaultTimeouts.assertion, 'the popup did not close itself')
  await observeUntil(page, 'status', (seen) => seen.text === 'Popup closed')
  // A popup that went is disposed with nothing left to do.
  await popup.page.dispose(defaultTimeouts.cleanup)
})

test("close runs the popup's beforeunload: dismissed, the popup stays open; accepted, it closes and its target goes", async (t) => {
  const { page } = await popupsPage(t)
  const { popup } = await popupFrom(page, 'dialogs')
  assertOk(await check(popup.page, 'guard'))
  const dialogs = popup.page
  assert.ok(dialogs.armDialog !== undefined && dialogs.answerDialog !== undefined)
  const staying = dialogs.armDialog(defaultTimeouts.action)
  assert.ok(staying.ok)
  const closing = dialogs.execute({ kind: 'close' }, defaultTimeouts.cleanup)
  const kept = await staying.opened
  assert.ok(kept.ok, JSON.stringify(kept))
  assert.equal(kept.dialog.type, 'beforeunload')
  assert.deepEqual(await dialogs.answerDialog(kept.dialog.id, { accept: false }, defaultTimeouts.action), { ok: true })
  assert.deepEqual(failureOf(await closing), { class: 'not_actionable', message: 'Retest could not close the page: its beforeunload dialog was dismissed, so the page stayed where it was.', details: { dialog: 'beforeunload', inputSent: true } })
  assert.equal((await observe(dialogs, 'status')).text, 'Ready')

  // Firefox asks a tab's beforeunload handlers only when no earlier close of the tab is still settling its own ask
  // (#beginRemoveTab in Tabbrowser.sys.mjs skips the check for a tab in #tabsPendingPermitUnload), and it settles the
  // dismissed one a moment after it tells of the dismissal, which is when Retest's close answers. Nothing tells Retest
  // when Firefox is done, so a second close sent at once closed the tab without asking, 1 in 4 on macOS.
  await delay(500) // a margin past the moment Firefox takes to settle a dismissed close, which it does not tell of
  const leaving = dialogs.armDialog(defaultTimeouts.action)
  assert.ok(leaving.ok)
  const closed = dialogs.execute({ kind: 'close' }, defaultTimeouts.cleanup)
  const asked = await leaving.opened
  assert.ok(asked.ok, `the second close's dialog: ${JSON.stringify(asked)}; the popup is ${popup.closed() ? 'closed' : 'open'}`)
  assert.deepEqual(await dialogs.answerDialog(asked.dialog.id, { accept: true }, defaultTimeouts.action), { ok: true })
  assert.deepEqual(await closed, { ok: true, kind: 'close' })
  assert.deepEqual(await within(popup.gone, defaultTimeouts.cleanup, 'the closed popup is not gone'), { kind: 'closed' })
  assert.equal((await observe(page, 'status')).text, 'Ready')
})

test('a wait that sees no page fails when its time runs out', async (t) => {
  const { page } = await popupsPage(t)
  assert.ok(page.armPopup !== undefined)
  const arming = await page.armPopup({ timeoutMs: 300, setupMs })
  assert.ok(arming.ok)
  assert.deepEqual(await arming.opened, { ok: false, failure: { class: 'timeout', message: 'No page opened within 300 ms.' } })
})

test('a page opened while nothing waited runs on, and a later wait is given only the page opened after it began', async (t) => {
  const { page } = await popupsPage(t)
  assertOk(await click(page, 'help'))
  const { popup, first } = await popupFrom(page, 'terms')
  assert.equal(pathOf(first?.url), '/popups/terms')
  assert.equal((await observe(popup.page, 'email')).count, 1)
  await popup.page.dispose(defaultTimeouts.cleanup)
})

test('a popup is a web session of its own: it can be named and pictured, apart from its opener', async (t) => {
  const { page } = await popupsPage(t)
  const { popup } = await popupFrom(page, 'help')
  const session: WebSession = popup.page
  const png = await session.screenshot(defaultTimeouts.action)
  assert.ok(png.byteLength > 0)
  await popup.page.dispose(defaultTimeouts.cleanup)
  await within(popup.gone, defaultTimeouts.cleanup, 'the disposed popup is not gone')
  // The opener's context stays: the opener still answers.
  assert.equal((await observe(page, 'status')).text, 'Ready')
})

// The cases below were Retest's own Firefox and WebKit drivers' (firefox-popups, webkit-popups) and its Chromium
// driver's, which read each engine's own list of browsing contexts; on the Playwright driver they run on every engine,
// and a page that is gone is told by the beats it no longer sends.

test("a popup window.open sends to its opener's origin takes typing, keys and clicks in the document that replaced its first", async (t) => {
  // The form's own capturing listener on its window stops every key from going further, so only a guard whose relays
  // came before it, on the window the popup kept, hears the keys. On WebKit Playwright makes a guard for each of the
  // window's documents, and the second, never armed, stopped the text the first had heard arrive: the fill answered done
  // with the field empty (lane E). A window holds one guard now.
  const site = await servePages(t, {
    '/': '<!doctype html><title>Opener</title><button data-testid="open" onclick="window.open(\'/form\')">Open</button>',
    '/form': '<!doctype html><title>Form</title><script>for (const type of [\'keydown\', \'keyup\']) addEventListener(type, (event) => event.stopImmediatePropagation(), true)</script><input data-testid="name" autocomplete="off"><button data-testid="show" onclick="document.querySelector(\'[data-testid=shown]\').textContent = document.querySelector(\'[data-testid=name]\').value">Show</button><p data-testid="shown"></p>',
  })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  const { popup, first } = await popupFrom(page, 'open')
  assert.equal(pathOf(first?.url), '/form')
  assert.equal(await first?.title, 'Form')
  assertOk(await fill(popup.page, 'name', 'Ada Lovelace'))
  assert.equal((await observe(popup.page, 'name')).value, 'Ada Lovelace', 'the field took the text')
  assertOk(await popup.page.execute({ kind: 'press', locator: { by: 'testId', value: 'name' }, key: 'Backspace' }, defaultTimeouts.action))
  assert.equal((await observe(popup.page, 'name')).value, 'Ada Lovelac', 'the key reached the field')
  assertOk(await click(popup.page, 'show'))
  assert.equal((await observe(popup.page, 'shown')).text, 'Ada Lovelac', 'the click reached the button')
  await popup.page.dispose(defaultTimeouts.cleanup)
})

// The opener reaches its popup's first, empty document, which the next one replaces in the same window. A guard there is
// found by the bridge's own event, whose name no page can read (lane E), so marks on the window and events of the names
// a page can guess neither keep Retest's guard out of the next document nor make one seem there.
const markingOpener = `<!doctype html><title>Opener</title><script>
function openMarked() {
  const opened = window.open('/form')
  for (const name of ['retest', 'retest-guard', 'retest-request', 'retest-reply', 'request', 'reply', 'guard']) {
    opened.addEventListener(name, (event) => event.stopImmediatePropagation(), true)
    opened.dispatchEvent(new opened.CustomEvent(name))
  }
  opened.__retestGuard = true
  opened[Symbol.for('retest')] = true
}
</script><button data-testid="open" onclick="openMarked()">Open</button>`

test("an opener cannot keep Retest's guard out of its popup's next document, or make one seem there", async (t) => {
  const site = await servePages(t, { '/': markingOpener, '/form': '<!doctype html><title>Form</title><input data-testid="name" autocomplete="off">' })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  const { popup, first } = await popupFrom(page, 'open')
  assert.equal(pathOf(first?.url), '/form')
  const typed = await fill(popup.page, 'name', 'Ada Lovelace')
  assertOk(typed)
  assert.equal(popup.page.inputGuardOf?.(typed)?.inPlace, true, 'a guard judged the fill')
  assert.equal((await observe(popup.page, 'name')).value, 'Ada Lovelace', 'the field took the text')
  const pressed = await popup.page.execute({ kind: 'press', locator: { by: 'testId', value: 'name' }, key: 'Backspace' }, defaultTimeouts.action)
  assertOk(pressed)
  assert.equal(popup.page.inputGuardOf?.(pressed)?.inPlace, true, 'a guard judged the key')
  assert.equal((await observe(popup.page, 'name')).value, 'Ada Lovelac', 'the key reached the field')
  await popup.page.dispose(defaultTimeouts.cleanup)
})

// An opener that drops every custom event of its popup's window, in the task of its window.open, leaves no guard there
// that can answer on WebKit, where its code runs before the guard takes its functions (docs/rules.md, R7). Such a popup
// still closes when asked: on WebKit two seconds on, since no guard counts its beforeunload events, and at once elsewhere
// (the guard review of lane E, finding 4).
const deafeningOpener = `<!doctype html><title>Opener</title><script>
function openDeafened() {
  const opened = window.open('/form')
  const send = opened.EventTarget.prototype.dispatchEvent
  opened.EventTarget.prototype.dispatchEvent = function (event) { return event instanceof opened.CustomEvent ? true : send.call(this, event) }
}
</script><button data-testid="open" onclick="openDeafened()">Open</button>`

test('a popup whose opener kept its guard from answering still closes when asked, with no dialog', async (t) => {
  const site = await servePages(t, { '/': deafeningOpener, '/form': '<!doctype html><title>Form</title><input data-testid="name" autocomplete="off">' })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  const { popup } = await popupFrom(page, 'open')
  const { value: closed, ms } = await timed(popup.page.execute({ kind: 'close' }, defaultTimeouts.action))
  t.diagnostic(`the popup closed in ${Math.round(ms)} ms`)
  assert.deepEqual(closed, { ok: true, kind: 'close' })
  assert.deepEqual(await within(popup.gone, defaultTimeouts.cleanup, 'the closed popup is not gone'), { kind: 'closed' })
})

test('a popup has the viewport of the page that opened it from its first document, and its opener stays shown', async (t) => {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url, { emulation: { viewport: { width: 640, height: 480 }, deviceScaleFactor: 1, touch: false, isMobile: false } })
  assertOk(await goto(page, '/popups'))
  const { popup } = await popupFrom(page, 'size')
  assert.equal((await observe(popup.page, 'size')).text, '640x480')
  const shown = await servePages(t, {
    '/': '<!doctype html><title>Shown</title><button data-testid="open" onclick="window.open(\'/other\')">Open</button><p data-testid="seen">visible</p><script>document.addEventListener(\'visibilitychange\', () => { document.querySelector(\'[data-testid=seen]\').textContent += \' \' + document.visibilityState })</script>',
    '/other': '<!doctype html><title>Other</title><p>Other</p>',
  })
  const opener = await openPage(t, browser(), shown.url)
  assertOk(await goto(opener, '/'))
  const other = await popupFrom(opener, 'open')
  assertOk(await click(other.popup.page, { by: 'text', text: 'Other' }))
  assert.equal((await observe(opener, 'seen')).text, 'visible', 'the opener was never hidden by the window its popup opened in')
  await other.popup.page.dispose(defaultTimeouts.cleanup)
  await popup.page.dispose(defaultTimeouts.cleanup)
})

test("a popup's own popup is handed over by the popup, and each is a web session apart from its opener", async (t) => {
  const { page } = await popupsPage(t)
  const { popup } = await popupFrom(page, 'again')
  const session: WebSession = popup.page
  assert.ok((await session.screenshot(defaultTimeouts.action)).byteLength > 0)
  const nested = await popupFrom(popup.page, 'help')
  assert.equal(pathOf(nested.first?.url), '/popups/help')
  assert.equal((await observe(nested.popup.page, 'help-text')).text, 'Ask us anything.')
  await nested.popup.page.dispose(defaultTimeouts.cleanup)
  await popup.page.dispose(defaultTimeouts.cleanup)
  await within(popup.gone, defaultTimeouts.cleanup, 'the disposed popup is not gone')
  // The opener stays: it still answers.
  assert.equal((await observe(page, 'status')).text, 'Ready')
})

test("a page opened while nothing waited is kept, and its dialog is answered and told as its opener's", async (t) => {
  const { app, page } = await popupsPage(t)
  const heard: UnwaitedDialog[] = []
  page.onUnwaitedDialog?.((dialog) => heard.push(dialog))
  assertOk(await click(page, 'alerting'))
  await signalAlerting(app.url)
  assert.deepEqual(heard, [{ type: 'alert', message: 'From the page it opened', answered: 'dismissed', during: false, popup: true }])
  assert.equal((await observe(page, 'status')).text, 'Ready')
})

test('disposing pages leaves no popup behind: a popup closes its own page, and an opener takes the rest with it', async (t) => {
  const site = await servePages(t, {
    '/': '<!doctype html><title>Opener</title><button data-testid="help" onclick="window.open(\'/help\')">Help</button><button data-testid="terms" onclick="window.open(\'/terms\')">Terms</button>',
    '/help': beating('help'),
    '/terms': beating('terms'),
  })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  const handed = await popupFrom(page, 'help')
  // A page a click opens while nothing waits is kept beside its opener.
  assertOk(await click(page, 'terms'))
  await beatsBegin(site, ['/beat-help', '/beat-terms'])
  await handed.popup.page.dispose(defaultTimeouts.cleanup)
  await within(handed.popup.gone, defaultTimeouts.cleanup, 'the disposed popup is not gone')
  assert.deepEqual([await stillBeats(site, '/beat-help'), await stillBeats(site, '/beat-terms')], [false, true], 'the disposed popup went, and the other stayed')
  await page.dispose(defaultTimeouts.cleanup)
  assert.equal(await stillBeats(site, '/beat-terms'), false, 'the page nothing waited for went with its opener')
})

// A page that tells the server it is open, by a POST ten times a second.
function beating(name: string): string {
  return `<!doctype html><title>${name}</title><p>${name}</p><script>setInterval(() => fetch('/beat-${name}', { method: 'POST' }), 100)</script>`
}

async function beatsBegin(site: Pages, paths: readonly string[]): Promise<void> {
  const end = performance.now() + defaultTimeouts.action
  while (paths.some((path) => site.posts(path) < 2)) {
    if (performance.now() > end) assert.fail(`not every page began to beat: ${paths.map((path) => `${path} ${site.posts(path)}`).join(', ')}`)
    await delay(25) // a look at the beats so far, until every page has begun
  }
}

// Whether a page still beats: a beat in flight as the page closed may still arrive, so the count is read after a pause,
// then again a while later, in which an open page beats six times.
async function stillBeats(site: Pages, path: string): Promise<boolean> {
  await delay(300) // the beats in flight as a page closed reach the server
  const before = site.posts(path)
  await delay(600) // an open page beats six times in this while
  return site.posts(path) > before
}

// The alerting page tells the app it is ready, then alerts once the test signals it; the app counts the alerts answered.
async function signalAlerting(appUrl: string): Promise<void> {
  const count = async (path: string): Promise<number> => Number(await (await fetch(`${appUrl}${path}`)).text())
  await waitFor(async () => (await count('/popups/alerting/ready')) === 1, 'the alerting page to be ready')
  const before = await count('/dialogs/alerted')
  await fetch(`${appUrl}/dialogs/signal`, { method: 'POST' })
  await waitFor(async () => (await count('/dialogs/alerted')) > before, 'the alerting page to hear its alert was answered', 5000)
}

async function waitFor(condition: () => Promise<boolean>, what: string, timeoutMs: number = defaultTimeouts.assertion): Promise<void> {
  const end = performance.now() + timeoutMs
  while (!(await condition())) {
    if (performance.now() > end) assert.fail(`timed out waiting for ${what}`)
    await delay(25) // a look at the condition, until it holds or its time runs out
  }
}
