import type { TestContext } from 'node:test'
import type { ReceivedFile } from '../fixtures/task-app/files-page.ts'
import type { TaskApp } from '../fixtures/task-app/server.ts'
import type { FilesCapability, OwnedBrowser, OwnedPage, PageNavigation, ResolvedInputFiles, WebSession } from '../../src/driver/contract.ts'
import type { DialogWait, OpenedDialog, UnwaitedDialog } from '../../src/driver/dialogs.ts'
import type { OpenedPopup } from '../../src/driver/popups.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import type { EventBody } from '../../src/protocol/events.ts'
import type { InputFileRecord } from '../../src/protocol/files.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { Pages } from './browser-harness.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { ELECTRON_FILES_MAIN, ELECTRON_FILES_PAGE, TASKS_CSV } from '../fixtures/task-app/files-page.ts'
import { launchElectron } from '../../src/driver/playwright/index.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { AttemptFiles } from '../../src/runner/files.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { agentHost, assertActed, openOn, TASK_APP_PASSWORD, waitForText } from './agent-harness.ts'
import {
  assertOk,
  byLabel,
  byRole,
  byTestId,
  check,
  click,
  failureOf,
  fill,
  goto,
  launch,
  observe,
  observeUntil,
  openApp,
  openPage,
  scratchFolder,
  servePages,
  setupMs,
  sharedBrowser,
  timed,
  within,
} from './browser-harness.ts'
import { engineUnderTest } from './engines.ts'

// Browser dialogs, popups, file inputs, file choosers, and downloads — all sharing one browser instance.

const browser = sharedBrowser()
const electronBinary = process.env['RETEST_TEST_ELECTRON'] ?? join(homedir(), 'Library/Caches/retest-proofs/electron/44.5.1/dist/Electron.app/Contents/MacOS/Electron')
const noElectron = process.platform !== 'darwin' && process.env['RETEST_TEST_ELECTRON'] === undefined ? 'unverified: RETEST_TEST_ELECTRON is not set, and Retest has no route yet to an Electron build here' : false

// --- Dialogs ---

async function dialogsPage(t: TestContext): Promise<OwnedPage> {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url)
  assertOk(await goto(page, '/dialogs'))
  return page
}

function armAndClick(page: OwnedPage, target: string, timeoutMs: number = defaultTimeouts.action): { opened: Promise<DialogWait>; clicked: Promise<CommandResult> } {
  assert.ok(page.armDialog !== undefined)
  const arming = page.armDialog(timeoutMs)
  assert.ok(arming.ok, JSON.stringify(arming))
  return { opened: arming.opened, clicked: click(page, target, timeoutMs) }
}

async function openedDialog(opened: Promise<DialogWait>): Promise<OpenedDialog> {
  const wait = await within(opened, defaultTimeouts.action, 'the dialog was not handed over')
  assert.ok(wait.ok, JSON.stringify(wait))
  return wait.dialog
}

async function answerDialog(page: OwnedPage, dialog: OpenedDialog, accept: boolean, promptText?: string): Promise<void> {
  assert.ok(page.answerDialog !== undefined)
  const answered = await page.answerDialog(dialog.id, { accept, ...(promptText === undefined ? {} : { promptText }) }, defaultTimeouts.action)
  assert.deepEqual(answered, { ok: true })
}

async function signalAlert(appUrl: string): Promise<void> {
  const alerted = async (): Promise<number> => Number(await (await fetch(`${appUrl}/dialogs/alerted`)).text())
  const before = await alerted()
  await fetch(`${appUrl}/dialogs/signal`, { method: 'POST' })
  const deadline = performance.now() + 5000
  while ((await alerted()) === before) {
    if (performance.now() > deadline) assert.fail('the alert the signal opens was not answered within 5000 ms')
    await delay(20)
  }
}

async function settledSoon(promise: Promise<unknown>, ms = 200): Promise<boolean> {
  let settled = false
  void promise.then(() => (settled = true))
  await delay(ms)
  return settled
}

test('a confirm the page was armed for is handed over while its click waits, and accepting it lets the click finish', async (t) => {
  const page = await dialogsPage(t)
  const { opened, clicked } = armAndClick(page, 'confirm')
  const dialog = await openedDialog(opened)
  assert.deepEqual({ type: dialog.type, message: dialog.message, defaultValue: dialog.defaultValue }, { type: 'confirm', message: 'Delete this task?', defaultValue: '' })
  assert.equal(await settledSoon(clicked), false)
  await answerDialog(page, dialog, true)
  assertOk(await within(clicked, defaultTimeouts.action, 'the click did not finish once the dialog was answered'))
  assert.equal((await observe(page, 'status')).text, 'Deleted')
})

test('each kind of dialog is accepted and dismissed, and the page shows what the answer did', async (t) => {
  const page = await dialogsPage(t)
  const cases: [string, boolean, string | undefined, string, string][] = [
    ['alert', true, undefined, 'alert', 'Alerted'],
    ['alert', false, undefined, 'alert', 'Alerted'],
    ['confirm', false, undefined, 'confirm', 'Kept'],
    ['confirm', true, undefined, 'confirm', 'Deleted'],
    ['prompt', true, 'Grace', 'prompt', 'Renamed to Grace'],
    ['prompt', true, undefined, 'prompt', 'Renamed to Release checklist'],
    ['prompt', false, undefined, 'prompt', 'No answer'],
  ]
  for (const [button, accept, promptText, type, shown] of cases) {
    await t.test(`${button} ${accept ? 'accepted' : 'dismissed'}${promptText === undefined ? '' : ` with ${promptText}`}`, async () => {
      const { opened, clicked } = armAndClick(page, button)
      const dialog = await openedDialog(opened)
      assert.equal(dialog.type, type)
      assert.equal(dialog.defaultValue, type === 'prompt' ? 'Release checklist' : '')
      await answerDialog(page, dialog, accept, promptText)
      assertOk(await clicked)
      assert.equal((await observe(page, 'status')).text, shown)
    })
  }
})

test('text for a dialog other than a prompt is refused, and the dialog stays open to be answered', async (t) => {
  const page = await dialogsPage(t)
  const { opened, clicked } = armAndClick(page, 'confirm')
  const dialog = await openedDialog(opened)
  assert.ok(page.answerDialog !== undefined)
  assert.deepEqual(await page.answerDialog(dialog.id, { accept: true, promptText: 'yes' }, 2000), {
    ok: false,
    failure: { class: 'usage', message: 'accept() takes text only for a prompt dialog, and this is a confirm dialog.' },
  })
  await answerDialog(page, dialog, false)
  assertOk(await clicked)
  assert.equal((await observe(page, 'status')).text, 'Kept')
  assert.deepEqual(await page.answerDialog(dialog.id, { accept: true }, 2000), { ok: false, failure: { class: 'not_actionable', message: 'The dialog is no longer open, so Retest answered nothing.' } })
})

test('a dialog nothing waited for fails its click at once, is dismissed, and the next command and a screenshot work', async (t) => {
  const page = await dialogsPage(t)
  const heard: UnwaitedDialog[] = []
  page.onUnwaitedDialog?.((dialog) => heard.push(dialog))
  const { value: result, ms } = await timed(click(page, 'confirm', 5000))
  assert.ok(ms < 1500)
  assert.deepEqual(failureOf(result), {
    class: 'not_actionable',
    message: "Refused: R8 nothing-unasked\nThe page opened a confirm dialog while Retest tried to click getByTestId('confirm'). Retest dismissed it.\nTo answer it, wrap the action in page.dialog().",
    details: { dialog: 'confirm', dialogMessage: 'Delete this task?', answered: 'dismissed', command: "click getByTestId('confirm')", inputSent: true, rule: 'R8' },
  })
  assert.deepEqual(heard, [{ type: 'confirm', message: 'Delete this task?', answered: 'dismissed', during: true }])
  const { value: status, ms: lookMs } = await timed(observe(page, 'status'))
  assert.equal(status.text, 'Kept')
  assert.ok(lookMs < 500)
  assert.ok((await page.screenshot(defaultTimeouts.action)).byteLength > 0)
})

test('a dialog that opens while no command runs is dismissed and told, and the page goes on', async (t) => {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url)
  assertOk(await goto(page, '/dialogs'))
  const heard: UnwaitedDialog[] = []
  page.onUnwaitedDialog?.((dialog) => heard.push(dialog))
  assertOk(await click(page, 'later'))
  await observeUntil(page, 'status', (seen) => seen.text === 'Waiting for the signal')
  await signalAlert(app.url)
  assert.deepEqual(heard, [{ type: 'alert', message: 'Later', answered: 'dismissed', during: false }])
  await observeUntil(page, 'status', (seen) => seen.text === 'After the alert')
  assert.equal(heard.length, 1)
})

test('a command that fails of its own accord keeps its own failure first, and names the dialog Retest answered meanwhile after it', async (t) => {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url)
  assertOk(await goto(page, '/dialogs'))
  const own = failureOf(await click(page, 'never', 5000))
  assertOk(await click(page, 'later'))
  await observeUntil(page, 'status', (seen) => seen.text === 'Waiting for the signal')
  const clicking = click(page, 'never', 5000)
  await delay(200)
  await signalAlert(app.url)
  const failure = failureOf(await clicking)
  assert.deepEqual(failure, {
    ...own,
    message: `${own.message} The page also opened an alert dialog, and Retest dismissed it.`,
    details: { ...own.details, dialog: 'alert', dialogMessage: 'Later', answered: 'dismissed' },
  })
  await observeUntil(page, 'status', (seen) => seen.text === 'After the alert')
})

test('an agent session hears every dialog Retest answered: one during an action fails it in words for an agent, one between calls is named in the next answer', async (t) => {
  const app = await openApp(t)
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: app.url })
  assertActed(await session.act({ kind: 'goto', url: '/dialogs' }), 'opened the dialogs page')

  const confirmed = await session.act({ kind: 'click', locator: { by: 'testId', value: 'confirm' } })
  assert.equal(confirmed.input, 'sent')
  assert.deepEqual(confirmed.result, {
    ok: false,
    failure: { class: 'not_actionable', message: "The page showed a confirm dialog that says \"Delete this task?\" while Retest tried to click getByTestId('confirm'). Retest answered no.", details: { dialog: 'confirm', answered: 'dismissed', inputSent: true, rule: 'R8' } },
  })
  assert.equal(confirmed.dialogs, undefined)
  await waitForText(session, { by: 'testId', value: 'status' }, 'Kept')

  assertActed(await session.act({ kind: 'fill', locator: { by: 'testId', value: 'secret' }, value: { secret: 'password' } }), 'typed the password')
  const echoed = await session.act({ kind: 'click', locator: { by: 'testId', value: 'echo' } })
  assert.ok(!echoed.result.ok)
  assert.equal(echoed.result.failure.message, "The page showed an alert dialog that says \"You typed {{password}}\" while Retest tried to click getByTestId('echo'). Retest closed it.")

  assertActed(await session.act({ kind: 'click', locator: { by: 'testId', value: 'later' } }), 'clicked Later')
  await waitForText(session, { by: 'testId', value: 'status' }, 'Waiting for the signal')
  await signalAlert(app.url)
  const told = await session.observe({ by: 'testId', value: 'status' })
  assert.ok(told.ok, told.ok ? '' : told.failure.message)
  assert.deepEqual(told.dialogs, [{ type: 'alert', message: 'Later', answered: 'dismissed', words: 'The page showed an alert dialog that says "Later" between commands. Retest closed it.' }])
  const next = await session.observe({ by: 'testId', value: 'status' })
  assert.equal(next.dialogs, undefined)
  assert.deepEqual(
    session.answeredDialogs.map(({ type, message, answered }) => ({ type, message, answered })),
    [
      { type: 'confirm', message: 'Delete this task?', answered: 'dismissed' },
      { type: 'alert', message: 'You typed {{password}}', answered: 'dismissed' },
      { type: 'alert', message: 'Later', answered: 'dismissed' },
    ],
  )
  const answers = JSON.stringify([confirmed, echoed, told, session.answeredDialogs])
  assert.equal(answers.includes('page.dialog'), false)
  assert.equal(answers.includes(TASK_APP_PASSWORD), false)
})

test('two dialogs in a row are handed over by two waits, the second armed while the first is open', async (t) => {
  const page = await dialogsPage(t)
  const { opened, clicked } = armAndClick(page, 'two')
  const first = await openedDialog(opened)
  assert.deepEqual([first.type, first.message], ['alert', 'First of two'])
  assert.ok(page.armDialog !== undefined)
  const second = page.armDialog(defaultTimeouts.action)
  assert.ok(second.ok)
  await answerDialog(page, first, true)
  const next = await openedDialog(second.opened)
  assert.deepEqual([next.type, next.message], ['confirm', 'Second of two?'])
  assert.equal(await settledSoon(clicked), false)
  await answerDialog(page, next, true)
  assertOk(await clicked)
  assert.equal((await observe(page, 'status')).text, 'Second accepted')
})

function beforeunloadMessage(): string {
  if (engineUnderTest().name !== 'firefox') return ''
  return 'This page is asking you to confirm that you want to leave \u2014 information you\u2019ve entered may not be saved.'
}

test('a beforeunload dialog from goto is handed over; accepted, the page leaves, and dismissed, the page stays', async (t) => {
  const page = await dialogsPage(t)
  assertOk(await check(page, 'guard'))
  assert.ok(page.armDialog !== undefined)
  const staying = page.armDialog(defaultTimeouts.action)
  assert.ok(staying.ok)
  const leaving = goto(page, '/dialogs/next')
  const kept = await openedDialog(staying.opened)
  assert.deepEqual([kept.type, kept.message, kept.defaultValue], ['beforeunload', beforeunloadMessage(), ''])
  await answerDialog(page, kept, false)
  const refused = failureOf(await leaving)
  assert.equal(refused.class, 'not_actionable', JSON.stringify(refused))
  assert.match(refused.message, /^Retest could not open http:\/\/127\.0\.0\.1:\d+\/dialogs\/next: its beforeunload dialog was dismissed, so the page stayed where it was\.$/)
  assert.deepEqual(refused.details, { dialog: 'beforeunload', inputSent: true })
  assert.equal(new URL(page.url ?? '').pathname, '/dialogs')
  assert.equal((await observe(page, 'status')).text, 'Ready')

  const going = page.armDialog(defaultTimeouts.action)
  assert.ok(going.ok)
  const left = goto(page, '/dialogs/next')
  await answerDialog(page, await openedDialog(going.opened), true)
  assertOk(await left)
  assert.equal((await observe(page, 'arrived')).text, 'Arrived')
})

test('a beforeunload dialog nothing waited for is accepted, so the goto leaves, and the goto fails naming it', async (t) => {
  const page = await dialogsPage(t)
  assertOk(await check(page, 'guard'))
  const failed = failureOf(await goto(page, '/dialogs/next'))
  assert.equal(failed.class, 'not_actionable')
  assert.match(failed.message, /^Refused: R8 nothing-unasked\nThe page opened a beforeunload dialog while Retest tried to open http:\/\/127\.0\.0\.1:\d+\/dialogs\/next\. Retest accepted it, so the page could leave\.\nTo answer it, wrap the action in page\.dialog\(\)\.$/)
  await observeUntil(page, 'arrived', (seen) => seen.text === 'Arrived')
})

test('a wait that sees no dialog fails when its time runs out, and leaves the page unarmed', async (t) => {
  const page = await dialogsPage(t)
  assert.ok(page.armDialog !== undefined)
  const arming = page.armDialog(300)
  assert.ok(arming.ok)
  assert.deepEqual(await arming.opened, { ok: false, failure: { class: 'timeout', message: 'No dialog opened within 300 ms.' } })
  assert.deepEqual(failureOf(await click(page, 'alert', defaultTimeouts.action)).details?.['answered'], 'dismissed')
  assert.equal((await observe(page, 'status')).text, 'Alerted')
})

test('a dialog the test was given holds the page: a command fails at once, and the click whose time runs out says why', async (t) => {
  const page = await dialogsPage(t)
  const { opened, clicked } = armAndClick(page, 'confirm', 600)
  const dialog = await openedDialog(opened)
  const { value: held, ms } = await timed(page.execute({ kind: 'observe', locator: { by: 'testId', value: 'status' } }, 2000))
  assert.ok(ms < 500)
  assert.deepEqual(failureOf(held), {
    class: 'not_actionable',
    message: "Retest could not read getByTestId('status'): the confirm dialog the test was given still holds the page. Answer it first with dialog.accept() or dialog.dismiss().",
    details: { dialog: 'confirm', inputSent: false },
  })
  assert.deepEqual(failureOf(await clicked), {
    class: 'timeout',
    message: "Retest began to click getByTestId('confirm'), and the confirm dialog the test was given held the page until the time ran out. Answer it with dialog.accept() or dialog.dismiss().",
    details: { dialog: 'confirm', inputSent: true },
  })
  await answerDialog(page, dialog, true)
  await observeUntil(page, 'status', (seen) => seen.text === 'Deleted')
})

test('a second wait on a page that already waits is refused', async (t) => {
  const page = await dialogsPage(t)
  assert.ok(page.armDialog !== undefined)
  const first = page.armDialog(500)
  assert.ok(first.ok)
  assert.deepEqual(page.armDialog(500), { ok: false, failure: { class: 'usage', message: 'page.dialog() is already waiting for a dialog on this page. Await it before the next one.' } })
  assert.equal((await first.opened).ok, false)
})

test('Firefox and WebKit arm for a dialog', async (t) => {
  for (const [engine, label] of [['firefox', 'Firefox'], ['webkit', 'WebKit']] as const) {
    await t.test(label, async (t) => {
      const previous = process.env['RETEST_TEST_ENGINE']
      process.env['RETEST_TEST_ENGINE'] = engine
      const owned = await launch(t).finally(() => {
        if (previous === undefined) delete process.env['RETEST_TEST_ENGINE']
        else process.env['RETEST_TEST_ENGINE'] = previous
      })
      const page = await openPage(t, owned)
      const arming = page.armDialog?.(300)
      assert.ok(arming?.ok === true, JSON.stringify(arming))
      assert.deepEqual(await arming.opened, { ok: false, failure: { class: 'timeout', message: 'No dialog opened within 300 ms.' } })
    })
  }
})

const ELECTRON_DIALOGS_MAIN = `import { app, BrowserWindow } from 'electron'
import { fileURLToPath } from 'node:url'
app.whenReady().then(() => {
  const window = new BrowserWindow({ width: 640, height: 480 })
  void window.loadFile(fileURLToPath(new URL('./index.html', import.meta.url)))
})
app.on('window-all-closed', () => app.quit())
`
const ELECTRON_DIALOGS_PAGE = `<!doctype html><meta charset="utf-8"><title>Desk</title>
<button data-testid="confirm" onclick="document.querySelector('[data-testid=status]').textContent = confirm('Delete this task?') ? 'Deleted' : 'Kept'">Delete</button>
<button data-testid="open" onclick="window.open('about:blank')">Open</button>
<p data-testid="status">Ready</p>`

test('an Electron window hands its dialogs over and answers one nothing waited for, as a Chrome page does, and arms for the windows it opens', { skip: noElectron }, async (t) => {
  const folder = await scratchFolder(t)
  const appPath = join(folder, 'app')
  mkdirSync(appPath)
  writeFileSync(join(appPath, 'package.json'), JSON.stringify({ name: 'retest-dialogs-electron', private: true, main: 'main.mjs' }))
  writeFileSync(join(appPath, 'main.mjs'), ELECTRON_DIALOGS_MAIN)
  writeFileSync(join(appPath, 'index.html'), ELECTRON_DIALOGS_PAGE)
  const electron = await launchElectron({ executablePath: electronBinary, appPath, args: [], windowsFile: join(folder, 'windows.json'), logFile: join(folder, 'electron.log'), app: 'desk', target: 'electron', launch: 1 }, defaultTimeouts.setup)
  t.after(() => electron.close(defaultTimeouts.cleanup))
  const page = await electron.newPage({}, defaultTimeouts.setup)
  await observeUntil(page, 'status', (seen) => seen.text === 'Ready')
  const { opened, clicked } = armAndClick(page, 'confirm')
  const dialog = await openedDialog(opened)
  assert.deepEqual([dialog.type, dialog.message], ['confirm', 'Delete this task?'])
  assert.equal(await settledSoon(clicked), false)
  await answerDialog(page, dialog, true)
  assertOk(await clicked)
  assert.equal((await observe(page, 'status')).text, 'Deleted')
  const unwaited = failureOf(await click(page, 'confirm'))
  assert.deepEqual([unwaited.class, unwaited.details?.['answered']], ['not_actionable', 'dismissed'])
  await observeUntil(page, 'status', (seen) => seen.text === 'Kept')
  const arming = await page.armPopup?.({ timeoutMs: 300, setupMs: defaultTimeouts.setup })
  assert.ok(arming?.ok === true, JSON.stringify(arming))
  assert.deepEqual(await arming.opened, { ok: false, failure: { class: 'timeout', message: 'No page opened within 300 ms.' } })
})

// --- Popups ---

async function popupsPage(t: TestContext, on: OwnedBrowser = browser(), partner?: TaskApp): Promise<{ app: TaskApp; page: OwnedPage }> {
  const app = await openApp(t)
  const page = await openPage(t, on, app.url)
  assertOk(await goto(page, partner === undefined ? '/popups' : `/popups?partner=${encodeURIComponent(partner.url)}`))
  return { app, page }
}

async function popupFrom(page: OwnedPage, target: string, timeoutMs: number = defaultTimeouts.action): Promise<{ popup: OpenedPopup; first: PageNavigation | undefined }> {
  assert.ok(page.armPopup !== undefined)
  const arming = await page.armPopup({ timeoutMs, setupMs })
  assert.ok(arming.ok, JSON.stringify(arming))
  const clicked = click(page, target, timeoutMs)
  const wait = await within(arming.opened, timeoutMs, 'no popup was handed over')
  assert.ok(wait.ok, JSON.stringify(wait))
  const first = await wait.popup.first(timeoutMs)
  assertOk(await clicked)
  return { popup: wait.popup, first }
}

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

test('a sign-in popup on another origin redirects at once, answers its opener and closes itself', async (t) => {
  const partner = await openApp(t)
  const { page } = await popupsPage(t, browser(), partner)
  const { popup, first } = await popupFrom(page, 'partner')
  assert.equal(first?.url, `${partner.url}/popups/partner`)
  await observeUntil(popup.page, 'partner-email', (seen) => seen.count === 1)
  assert.equal(popup.page.url, `${partner.url}/popups/partner/sign-in`)
  assertOk(await fill(popup.page, 'partner-email', 'alice@example.com'))
  assertOk(await fill(popup.page, 'partner-password', 'correct horse'))
  assertOk(await click(popup.page, 'sign-in'))
  await observeUntil(page, 'status', (seen) => seen.text === 'Signed in as alice@example.com')
  assert.deepEqual(await within(popup.gone, defaultTimeouts.assertion, 'the popup did not close itself'), { kind: 'closed' })
  assert.equal(failureOf(await popup.page.execute({ kind: 'observe', locator: { by: 'testId', value: 'sign-in' } }, 1000)).class, 'session_lost')
})

test('a popup that closes itself is told gone, and its opener sees it closed', async (t) => {
  const { page } = await popupsPage(t)
  const { popup, first } = await popupFrom(page, 'flash')
  assert.equal(pathOf(first?.url), '/popups/closing')
  await within(popup.gone, defaultTimeouts.assertion, 'the popup did not close itself')
  await observeUntil(page, 'status', (seen) => seen.text === 'Popup closed')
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

  await delay(500)
  const leaving = dialogs.armDialog(defaultTimeouts.action)
  assert.ok(leaving.ok)
  const closed = dialogs.execute({ kind: 'close' }, defaultTimeouts.cleanup)
  const asked = await leaving.opened
  assert.ok(asked.ok, JSON.stringify(asked))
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
  assert.equal((await observe(page, 'status')).text, 'Ready')
})

test("a popup window.open sends to its opener's origin takes typing, keys and clicks in the document that replaced its first", async (t) => {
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
  assert.equal((await observe(popup.page, 'name')).value, 'Ada Lovelace')
  assertOk(await popup.page.execute({ kind: 'press', locator: { by: 'testId', value: 'name' }, key: 'Backspace' }, defaultTimeouts.action))
  assert.equal((await observe(popup.page, 'name')).value, 'Ada Lovelac')
  assertOk(await click(popup.page, 'show'))
  assert.equal((await observe(popup.page, 'shown')).text, 'Ada Lovelac')
  await popup.page.dispose(defaultTimeouts.cleanup)
})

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
  assert.equal(popup.page.inputGuardOf?.(typed)?.inPlace, true)
  assert.equal((await observe(popup.page, 'name')).value, 'Ada Lovelace')
  const pressed = await popup.page.execute({ kind: 'press', locator: { by: 'testId', value: 'name' }, key: 'Backspace' }, defaultTimeouts.action)
  assertOk(pressed)
  assert.equal(popup.page.inputGuardOf?.(pressed)?.inPlace, true)
  assert.equal((await observe(popup.page, 'name')).value, 'Ada Lovelac')
  await popup.page.dispose(defaultTimeouts.cleanup)
})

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
  assert.equal((await observe(opener, 'seen')).text, 'visible')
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
  assert.equal((await observe(page, 'status')).text, 'Ready')
})

function beating(name: string): string {
  return `<!doctype html><title>${name}</title><p>${name}</p><script>setInterval(() => fetch('/beat-${name}', { method: 'POST' }), 100)</script>`
}

async function beatsBegin(site: Pages, paths: readonly string[]): Promise<void> {
  const end = performance.now() + defaultTimeouts.action
  while (paths.some((path) => site.posts(path) < 2)) {
    if (performance.now() > end) assert.fail(`not every page began to beat: ${paths.map((path) => `${path} ${site.posts(path)}`).join(', ')}`)
    await delay(25)
  }
}

async function stillBeats(site: Pages, path: string): Promise<boolean> {
  await delay(300)
  const before = site.posts(path)
  await delay(600)
  return site.posts(path) > before
}

async function waitForCondition(condition: () => Promise<boolean>, what: string, timeoutMs: number = defaultTimeouts.assertion): Promise<void> {
  const end = performance.now() + timeoutMs
  while (!(await condition())) {
    if (performance.now() > end) assert.fail(`timed out waiting for ${what}`)
    await delay(25)
  }
}

async function signalAlerting(appUrl: string): Promise<void> {
  const count = async (path: string): Promise<number> => Number(await (await fetch(`${appUrl}${path}`)).text())
  await waitForCondition(async () => (await count('/popups/alerting/ready')) === 1, 'the alerting page to be ready')
  const before = await count('/dialogs/alerted')
  await fetch(`${appUrl}/dialogs/signal`, { method: 'POST' })
  await waitForCondition(async () => (await count('/dialogs/alerted')) > before, 'the alerting page to hear its alert was answered', 5000)
}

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
  assertOk(await click(page, 'terms'))
  await beatsBegin(site, ['/beat-help', '/beat-terms'])
  await handed.popup.page.dispose(defaultTimeouts.cleanup)
  await within(handed.popup.gone, defaultTimeouts.cleanup, 'the disposed popup is not gone')
  assert.deepEqual([await stillBeats(site, '/beat-help'), await stillBeats(site, '/beat-terms')], [false, true])
  await page.dispose(defaultTimeouts.cleanup)
  assert.equal(await stillBeats(site, '/beat-terms'), false)
})

// --- File inputs, file choosers and downloads ---

const report = Buffer.from('%PDF-1.4 a small report\n')

type FilesPage = { page: OwnedPage; url: string; received: () => Promise<ReceivedFile[]> }

async function filesPage(t: TestContext, downloads?: string): Promise<FilesPage> {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url, downloads === undefined ? {} : { downloads })
  assertOk(await goto(page, '/files'))
  const received = async (): Promise<ReceivedFile[]> => {
    const response = await fetch(`${app.url}/files/received`)
    return (await response.json()) as ReceivedFile[]
  }
  return { page, url: app.url, received }
}

function filesOf(page: OwnedPage): FilesCapability {
  const { files } = page
  assert.ok(files !== undefined)
  return files
}

function giveFiles(page: OwnedPage, locator: LocatorRecipe, paths: readonly string[], timeoutMs: number = defaultTimeouts.action): Promise<CommandResult> {
  const files: InputFileRecord[] = paths.map((path) => ({ path, folder: '/' }))
  const command: ResolvedInputFiles = { kind: 'setInputFiles', locator, files, paths, mimeTypes: paths.map(() => null) }
  return page.execute(command, timeoutMs)
}

function giveChooser(page: OwnedPage, chooser: string, paths: readonly string[]): Promise<CommandResult> {
  const files: InputFileRecord[] = paths.map((path) => ({ path, folder: '/' }))
  return page.execute({ kind: 'setChooserFiles', chooser, files, paths, mimeTypes: paths.map(() => null) }, defaultTimeouts.action)
}

function closedPickerHeard(input: string): string {
  return engineUnderTest().name !== 'firefox' ? '' : `${input} cancel\n`
}

function pickerOpenHeard(input: string): string {
  return engineUnderTest().name === 'firefox' ? `${input} cancel\n` : ''
}

async function writeReport(t: TestContext, name = 'report.pdf', bytes: Buffer = report): Promise<string> {
  const path = join(await scratchFolder(t), name)
  writeFileSync(path, bytes)
  return path
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function filesHeard(page: OwnedPage): Promise<string> {
  return (await observe(page, 'heard')).text ?? ''
}

async function sendFiles(page: OwnedPage, files: number): Promise<void> {
  assertOk(await click(page, 'send'))
  await observeUntil(page, 'received-count', (observation) => observation.text === String(files))
}

function attemptFiles(page: OwnedPage, runFolder: string, events: EventBody[], downloads?: string, redactor?: Redactor): AttemptFiles {
  const pages = new Map([['web', { capabilities: page.capabilities, files: page.files, where: 'on this browser', sessionId: 'attempt1:web', ...(downloads === undefined ? {} : { downloads: { folder: downloads, reference: 'artifacts/attempt1/web/downloads' } }) }]])
  return new AttemptFiles({ pages, runFolder, testId: 'files', attemptId: 'attempt1', emit: (body) => events.push(body), ...(redactor === undefined ? {} : { redactor }) })
}

async function downloadEvents(events: readonly EventBody[], count: number): Promise<Extract<EventBody, { type: 'download' }>[]> {
  const written = () => events.filter((event): event is Extract<EventBody, { type: 'download' }> => event.type === 'download')
  const end = performance.now() + 5000
  while (written().length < count && performance.now() < end) await delay(20)
  return written()
}

test('a file by path reaches the input and the server with its name, type and bytes', async (t) => {
  const { page, received } = await filesPage(t)
  const path = await writeReport(t)
  const result = await giveFiles(page, byLabel('Attachment'), [path], defaultTimeouts.action)
  assert.ok(result.ok && result.kind === 'setInputFiles', JSON.stringify(result))
  assert.deepEqual(result.files, [{ name: 'report.pdf', size: report.length, type: 'application/pdf' }])
  assert.equal(result.page?.title, 'Files')
  assert.equal(await filesHeard(page), `attachment input: report.pdf ${report.length}\nattachment change: report.pdf ${report.length}\n`)
  await sendFiles(page, 1)
  assert.deepEqual(await received(), [{ field: 'attachment', name: 'report.pdf', type: 'application/pdf', size: report.length, sha256: sha256(report) }])
})

test('a file given by content is written for the input, typed by its name, and removed when the attempt closes', async (t) => {
  const { page, received } = await filesPage(t)
  const runFolder = await scratchFolder(t)
  const files = attemptFiles(page, runFolder, [])
  const staged = files.stage([{ name: 'notes.txt', mimeType: 'text/plain', base64: Buffer.from('hello').toString('base64') }], 'setInputFiles')
  assert.ok(staged.ok, JSON.stringify(staged))
  assert.equal(readFileSync(staged.paths[0] ?? '', 'utf8'), 'hello')
  const command: ResolvedInputFiles = { kind: 'setInputFiles', locator: byLabel('Notes'), files: [{ name: 'notes.txt', mimeType: 'text/plain', base64: '' }], paths: staged.paths, mimeTypes: staged.mimeTypes }
  const result = await page.execute(command, defaultTimeouts.action)
  assert.ok(result.ok && result.kind === 'setInputFiles', JSON.stringify(result))
  assert.deepEqual(result.files, [{ name: 'notes.txt', size: 5, type: 'text/plain' }])
  await sendFiles(page, 1)
  assert.deepEqual(await received(), [{ field: 'notes', name: 'notes.txt', type: 'text/plain', size: 5, sha256: sha256('hello') }])
  files.close()
  assert.deepEqual(readdirSync(runFolder), [])
})

test('a type the browser does not give the file fails, after the input took it', async (t) => {
  const { page } = await filesPage(t)
  const path = await writeReport(t, 'notes.txt', Buffer.from('hello'))
  const command: ResolvedInputFiles = { kind: 'setInputFiles', locator: byLabel('Notes'), files: [{ name: 'notes.txt', base64: '' }], paths: [path], mimeTypes: ['application/json'] }
  const failure = failureOf(await page.execute(command, defaultTimeouts.action))
  assert.equal(failure.class, 'usage')
  assert.equal(failure.message, 'The browser gave notes.txt the type text/plain, not application/json: it types a file by the end of its name. Name the file so its type comes out as asked.')
  assert.equal(failure.details?.['inputSent'], true)
})

test('a path with no file at it fails usage, naming the path, and the input gets nothing', async (t) => {
  const { page } = await filesPage(t)
  const folder = await scratchFolder(t)
  const staged = attemptFiles(page, folder, []).stage([{ path: './missing.pdf', folder }], 'setInputFiles')
  assert.deepEqual(staged, { ok: false, failure: { class: 'usage', message: `setInputFiles() found no file at ${join(folder, 'missing.pdf')}.`, details: { path: join(folder, 'missing.pdf'), inputSent: false } } })
  assert.equal(await filesHeard(page), '')
})

test('an empty list clears the input, and the form sends no file', async (t) => {
  const { page, received } = await filesPage(t)
  assertOk(await giveFiles(page, byLabel('Attachment'), [await writeReport(t)]))
  const cleared = await giveFiles(page, byLabel('Attachment'), [])
  assert.ok(cleared.ok && cleared.kind === 'setInputFiles')
  assert.deepEqual(cleared.files, [])
  assert.match(await filesHeard(page), /attachment change: report\.pdf 24\nattachment input\nattachment change\n$/)
  await sendFiles(page, 0)
  assert.deepEqual(await received(), [])
})

test('an input that takes several files gets each, and one that takes one refuses two before it gets any', async (t) => {
  const { page, received } = await filesPage(t)
  const first = await writeReport(t, 'a.png', Buffer.from('first picture'))
  const second = await writeReport(t, 'b.png', Buffer.from('second'))
  const many = await giveFiles(page, byLabel('Photos'), [first, second])
  assert.ok(many.ok && many.kind === 'setInputFiles')
  assert.deepEqual(many.files, [{ name: 'a.png', size: 13, type: 'image/png' }, { name: 'b.png', size: 6, type: 'image/png' }])
  const refused = failureOf(await giveFiles(page, byLabel('Attachment'), [first, second]))
  assert.equal(refused.class, 'usage')
  assert.equal(refused.message, "Could not set the files of getByLabel('Attachment'): it takes one file, and it was given 2. Pass one file, or add the multiple attribute to the input.")
  assert.equal(refused.details?.['inputSent'], false)
  assert.doesNotMatch(await filesHeard(page), /attachment/)
  await sendFiles(page, 2)
  assert.deepEqual((await received()).map((file) => `${file.field} ${file.name} ${file.size}`), ['photos a.png 13', 'photos b.png 6'])
})

test('a hidden input gets files, and a disabled one is waited for and refused', async (t) => {
  const { page } = await filesPage(t)
  const path = await writeReport(t)
  assertOk(await giveFiles(page, byTestId('hidden-upload'), [path]))
  assert.match(await filesHeard(page), /hidden-upload change: report\.pdf 24/)
  const started = performance.now()
  const disabled = failureOf(await giveFiles(page, byLabel('Locked'), [path], 300))
  assert.ok(performance.now() - started >= 290)
  assert.equal(disabled.class, 'not_actionable')
  assert.equal(disabled.message, "Could not set the files of getByLabel('Locked') within 300 ms: it is disabled.")
})

test('an element that is not a file input fails at once by name, and a label stands for its input', async (t) => {
  const { page } = await filesPage(t)
  const path = await writeReport(t)
  const button = failureOf(await giveFiles(page, byRole('button', 'Send'), [path]))
  assert.equal(button.class, 'not_actionable')
  assert.equal(button.message, `Could not set the files of getByRole('button', { name: 'Send' }): it is <button data-testid="send">, and setInputFiles() gives files to an <input type="file">. For a button that opens a file picker, use page.fileChooser().`)
  const label = await page.execute({ kind: 'setInputFiles', locator: { by: 'text', text: 'Attachment' }, files: [], paths: [path], mimeTypes: [null] }, defaultTimeouts.action)
  assertOk(label)
  assert.match(await filesHeard(page), /attachment change: report\.pdf 24/)
})

test('an armed picker is caught, never shown, and its input gets the files', async (t) => {
  const { page } = await filesPage(t)
  const arm = filesOf(page).armFileChooser()
  assertOk(await click(page, 'upload-button'))
  const caught = await within(arm.opened, defaultTimeouts.action, 'the page opened no file picker')
  assert.deepEqual({ multiple: caught.multiple }, { multiple: false })
  const given = await giveChooser(page, caught.id, [await writeReport(t)])
  assert.ok(given.ok && given.kind === 'setChooserFiles', JSON.stringify(given))
  assert.deepEqual(given.files, [{ name: 'report.pdf', size: report.length, type: 'application/pdf' }])
  assert.equal(await filesHeard(page), `${pickerOpenHeard('hidden-upload')}hidden-upload input: report.pdf 24\nhidden-upload change: report.pdf 24\n`)
})

test('a picker caught before its page moved on gives no files to the document that replaced it', async (t) => {
  const { page } = await filesPage(t)
  const arm = filesOf(page).armFileChooser()
  assertOk(await click(page, 'upload-button'))
  const caught = await within(arm.opened, defaultTimeouts.action, 'the page opened no file picker')
  assertOk(await goto(page, '/files'))
  assert.deepEqual(failureOf(await giveChooser(page, caught.id, [await writeReport(t)])), { class: 'not_actionable', message: 'Could not give the file picker files: the input it opened for is gone from the page, so Retest gave it nothing.', details: { inputSent: false } })
  assert.equal(await filesHeard(page), '')
})

test('a picker for several files says so, and takes several', async (t) => {
  const { page } = await filesPage(t)
  const arm = filesOf(page).armFileChooser()
  assertOk(await click(page, 'add-photos'))
  const caught = await within(arm.opened, defaultTimeouts.action, 'the page opened no file picker')
  assert.equal(caught.multiple, true)
  const given = await giveChooser(page, caught.id, [await writeReport(t, 'a.png', Buffer.from('a')), await writeReport(t, 'b.png', Buffer.from('bb'))])
  assert.ok(given.ok && given.kind === 'setChooserFiles')
  assert.deepEqual(given.files?.map((file) => file.name), ['a.png', 'b.png'])
})

test('a picker nobody waited for fails the click that opened it, is cancelled, and leaves the page usable', async (t) => {
  const { page } = await filesPage(t)
  const failure = failureOf(await click(page, 'upload-button'))
  assert.equal(failure.class, 'not_actionable')
  assert.equal(failure.message, "The page opened a file picker as Retest went to click getByTestId('upload-button'), and nothing was waiting for one. Retest closed the picker.")
  assert.deepEqual(failure.details, { picker: 'file', inputSent: true })
  await observeUntil(page, 'heard', (observation) => observation.text === closedPickerHeard('hidden-upload'))
  const arm = filesOf(page).armFileChooser()
  assertOk(await click(page, 'upload-button'))
  const caught = await within(arm.opened, defaultTimeouts.action, 'the page opened no second file picker')
  assertOk(await giveChooser(page, caught.id, [await writeReport(t)]))
  assert.match(await filesHeard(page), /hidden-upload change: report\.pdf 24/)
})

test('a picker that opens after its action answered fails the next action before it sends anything', async (t) => {
  const { page } = await filesPage(t)
  assertOk(await click(page, 'late-picker'))
  const closedHeard = closedPickerHeard('hidden-upload')
  if (closedHeard === '') await delay(600)
  else await observeUntil(page, 'heard', (observation) => observation.text === closedHeard)
  const next = failureOf(await click(page, 'add-photos'))
  assert.equal(next.class, 'not_actionable')
  assert.equal(next.message, "The page opened a file picker after the action before this one, and nothing was waiting for one. Retest closed the picker, and did not click getByTestId('add-photos').")
  assert.equal(next.details?.['inputSent'], false)
  await delay(100)
  assert.equal(await filesHeard(page), closedHeard)
})

test('a page arms for one picker at a time, and a released arm catches nothing', async (t) => {
  const { page } = await filesPage(t)
  const files = filesOf(page)
  const first = files.armFileChooser()
  const second = files.armFileChooser()
  await assert.rejects(second.opened, (error: unknown) => error instanceof Error && 'failure' in error && JSON.stringify(error.failure).includes('already waiting'))
  first.release()
  const failure = failureOf(await click(page, 'upload-button'))
  assert.equal(failure.details?.['picker'], 'file')
})

test('a link download is saved under its suggested name with the bytes the server sent', async (t) => {
  const folder = join(await scratchFolder(t), 'downloads')
  const { page } = await filesPage(t, folder)
  const events: EventBody[] = []
  const files = attemptFiles(page, folder, events, folder)
  const signal = new AbortController().signal
  const waiting = files.download('web', { timeoutMs: defaultTimeouts.action, signal })
  assertOk(await click(page, 'export'))
  const began = await waiting
  assert.deepEqual(began, { ok: true, kind: 'download', download: 'download-1', suggestedFilename: 'tasks.csv' })
  const saved = await files.saved('download-1', { timeoutMs: defaultTimeouts.action, signal })
  assert.deepEqual(saved, { ok: true, kind: 'saved', path: join(folder, 'tasks.csv'), size: Buffer.byteLength(TASKS_CSV) })
  assert.equal(readFileSync(join(folder, 'tasks.csv'), 'utf8'), TASKS_CSV)
  assert.deepEqual(readdirSync(folder), ['tasks.csv'])
  const [event] = events
  assert.ok(event?.type === 'download')
  assert.deepEqual({ ...event }, {
    type: 'download',
    testId: 'files',
    attemptId: 'attempt1',
    session: 'web',
    sessionId: 'attempt1:web',
    suggestedFilename: 'tasks.csv',
    url: `${new URL(page.url ?? '').origin}/files/tasks.csv`,
    state: 'completed',
    path: 'artifacts/attempt1/web/downloads/tasks.csv',
    size: Buffer.byteLength(TASKS_CSV),
    awaited: true,
  })
})

test('a download a script starts from a blob is saved too, under a name a file can hold, and a second takes a number', async (t) => {
  const folder = join(await scratchFolder(t), 'downloads')
  const { page } = await filesPage(t, folder)
  const events: EventBody[] = []
  const files = attemptFiles(page, folder, events, folder)
  const signal = new AbortController().signal
  const webKitName = engineUnderTest().name === 'webkit' && process.platform === 'linux'
  for (const expected of webKitName ? ['tasks_report.csv', 'tasks_report-2.csv'] : ['tasks-report.csv', 'tasks-report-2.csv']) {
    const waiting = files.download('web', { timeoutMs: defaultTimeouts.action, signal })
    assertOk(await click(page, 'export-script'))
    const began = await waiting
    assert.ok(began.ok && began.kind === 'download')
    assert.equal(began.suggestedFilename, webKitName ? 'tasks_report.csv' : 'tasks report.csv')
    const saved = await files.saved(began.download, { timeoutMs: defaultTimeouts.action, signal })
    assert.ok(saved.ok && saved.kind === 'saved', JSON.stringify(saved))
    assert.equal(saved.path, join(folder, expected))
    assert.equal(readFileSync(saved.path, 'utf8'), TASKS_CSV)
  }
  assert.deepEqual(events.map((event) => (event.type === 'download' ? event.url : event.type)), ['blob:', 'blob:'])
})

test('a download the server breaks off fails, saying how much arrived, and leaves no file', async (t) => {
  const folder = join(await scratchFolder(t), 'downloads')
  const { page } = await filesPage(t, folder)
  const events: EventBody[] = []
  const files = attemptFiles(page, folder, events, folder)
  const signal = new AbortController().signal
  const waiting = files.download('web', { timeoutMs: defaultTimeouts.action, signal })
  assertOk(await click(page, 'export-broken'))
  const began = await waiting
  assert.ok(began.ok && began.kind === 'download')
  const saved = await files.saved(began.download, { timeoutMs: 10_000, signal })
  assert.ok(!saved.ok, JSON.stringify(saved))
  assert.equal(saved.failure.class, 'not_actionable')
  const stoppedWords = /^The browser stopped the download of broken\.csv(?:, and says neither why nor how much of it had arrived|: .+\. It does not say how much of it had arrived)\. Retest saved nothing\.$/
  assert.match(saved.failure.message, stoppedWords)
  const [event] = events
  assert.ok(event?.type === 'download' && event.state === 'canceled', JSON.stringify(event))
  assert.equal(event.totalBytes, undefined)
  assert.deepEqual(existsSync(folder) ? readdirSync(folder) : [], [])
})

test('a download nobody waits for is still saved and written down, and one still on its way at the end is unfinished', async (t) => {
  const folder = join(await scratchFolder(t), 'downloads')
  const { page } = await filesPage(t, folder)
  const events: EventBody[] = []
  const files = attemptFiles(page, folder, events, folder)
  assertOk(await click(page, 'export'))
  const end = performance.now() + 5000
  while (!existsSync(join(folder, 'tasks.csv')) && performance.now() < end) await delay(20)
  assert.equal(readFileSync(join(folder, 'tasks.csv'), 'utf8'), TASKS_CSV)
  assert.equal(events.length, 1)
  assert.ok(events[0]?.type === 'download' && events[0].state === 'completed' && events[0].awaited === undefined)
  assertOk(await click(page, 'export-broken'))
  await delay(100)
  files.close()
  const ended = engineUnderTest().name !== 'chromium' ? ['unfinished', 'canceled'] : ['unfinished']
  const unfinished = events.at(-1)
  assert.ok(unfinished?.type === 'download' && ended.includes(unfinished.state), JSON.stringify(unfinished))
  assert.equal(unfinished.suggestedFilename, 'broken.csv')
  assert.equal(events.length, 2)
})

test('a page opened without a downloads folder refuses downloads, and the refusal names where it ran', async (t) => {
  const { page } = await filesPage(t)
  assert.equal(filesOf(page).onDownload, undefined)
  const answer = await attemptFiles(page, await scratchFolder(t), []).download('web', { timeoutMs: 500, signal: new AbortController().signal })
  assert.deepEqual(answer, { ok: false, failure: { class: 'unsupported', message: 'Retest saves downloads on Chrome, Chromium, Firefox and WebKit only, and not on this browser yet, so it waited for none.' } })
})

test("a label finds a file input only through a label the page wrote, never through the browser's own button text", async (t) => {
  const { page } = await filesPage(t)
  assert.equal((await observe(page, byLabel('Attachment'))).count, 1)
  assert.equal((await observe(page, byLabel('Choose File'))).count, 0)
  assert.equal((await observe(page, byLabel('No file chosen'))).count, 0)
  assert.equal((await observe(page, { by: 'label', text: 'Upload', exact: false, ignoreCase: true })).count, 0)
  assertOk(await goto(page, '/files/sign-in'))
  assert.equal((await observe(page, byLabel('Email'))).count, 1)
  assert.equal((await observe(page, byLabel('Avatar'))).count, 1)
  assert.equal((await observe(page, byLabel('Sign in'))).count, 0)
})

test('an input whose page clears it once it heard the change still took the files, and the result says what it kept', async (t) => {
  const { page } = await filesPage(t)
  const path = await writeReport(t)
  const given = await giveFiles(page, byLabel('Clears'), [path])
  assert.ok(given.ok && given.kind === 'setInputFiles', JSON.stringify(given))
  assert.deepEqual([given.files, given.kept], [[{ name: 'report.pdf', size: report.length, type: 'application/pdf' }], []])
  assert.match(await filesHeard(page), /clears change: report\.pdf 24\n/)
  const arm = filesOf(page).armFileChooser()
  assertOk(await click(page, 'clears-button'))
  const caught = await within(arm.opened, defaultTimeouts.action, 'the page opened no file picker')
  const chosen = await giveChooser(page, caught.id, [path])
  assert.ok(chosen.ok && chosen.kind === 'setChooserFiles', JSON.stringify(chosen))
  assert.deepEqual([chosen.files, chosen.kept], [[{ name: 'report.pdf', size: report.length, type: 'application/pdf' }], []])
})

test("a caught picker of a frame inside the page is read in Retest's world of that frame, whatever the page says its files are", async (t) => {
  const { page } = await filesPage(t)
  assertOk(await goto(page, '/files/framed'))
  const arm = filesOf(page).armFileChooser()
  assertOk(await click(page, 'framed-upload'))
  const caught = await within(arm.opened, defaultTimeouts.action, 'the frame opened no file picker')
  const given = await giveChooser(page, caught.id, [await writeReport(t)])
  assert.ok(given.ok && given.kind === 'setChooserFiles', JSON.stringify(given))
  assert.deepEqual(given.files, [{ name: 'report.pdf', size: report.length, type: 'application/pdf' }])
  assert.equal(given.kept, undefined)
})

test("a download a target=_blank link starts in a new tab is the page's, saved and recorded as begun in a page it opened", async (t) => {
  const folder = join(await scratchFolder(t), 'downloads')
  const { page } = await filesPage(t, folder)
  const events: EventBody[] = []
  const files = attemptFiles(page, folder, events, folder)
  const signal = new AbortController().signal
  const waiting = files.download('web', { timeoutMs: defaultTimeouts.action, signal })
  assertOk(await click(page, 'export-new-tab'))
  const began = await waiting
  assert.deepEqual(began, { ok: true, kind: 'download', download: 'download-1', suggestedFilename: 'tasks.csv' })
  assert.deepEqual(await files.saved('download-1', { timeoutMs: defaultTimeouts.action, signal }), { ok: true, kind: 'saved', path: join(folder, 'tasks.csv'), size: Buffer.byteLength(TASKS_CSV) })
  const [event] = await downloadEvents(events, 1)
  assert.deepEqual([event?.state, event?.startedIn, event?.awaited], ['completed', undefined, true])
})

test("a download a frame of another site starts is the page's own, and one from a frame of a page it opened is taken as begun in a popup", async (t) => {
  const folder = join(await scratchFolder(t), 'downloads')
  const { page } = await filesPage(t, folder)
  const events: EventBody[] = []
  const files = attemptFiles(page, folder, events, folder)
  const signal = new AbortController().signal
  const framed = files.download('web', { timeoutMs: defaultTimeouts.action, signal })
  assertOk(await click(page, 'export-frame'))
  const fromFrame = await framed
  assert.ok(fromFrame.ok && fromFrame.kind === 'download', JSON.stringify(fromFrame))
  assert.ok((await files.saved(fromFrame.download, { timeoutMs: defaultTimeouts.action, signal })).ok)
  const [frameEvent] = await downloadEvents(events, 1)
  assert.deepEqual([frameEvent?.state, frameEvent?.startedIn, frameEvent?.awaited], ['completed', undefined, true])
  const opened = files.download('web', { timeoutMs: defaultTimeouts.action, signal })
  assertOk(await click(page, 'export-opened'))
  const fromOpened = await opened
  assert.ok(fromOpened.ok && fromOpened.kind === 'download', JSON.stringify(fromOpened))
  assert.ok((await files.saved(fromOpened.download, { timeoutMs: defaultTimeouts.action, signal })).ok)
  const [, openedEvent] = await downloadEvents(events, 2)
  assert.deepEqual([openedEvent?.state, openedEvent?.startedIn, openedEvent?.awaited, openedEvent?.path], ['completed', 'popup', true, 'artifacts/attempt1/web/downloads/tasks-2.csv'])
  assert.deepEqual(readdirSync(folder).sort(), ['tasks-2.csv', 'tasks.csv'])
})

test('a download that holds the value of a secret is removed, recorded as withheld, and gives no path', async (t) => {
  const folder = join(await scratchFolder(t), 'downloads')
  const { page } = await filesPage(t, folder)
  const redactor = new Redactor()
  redactor.learn('api-token', 'tok-5f8a2c91e4')
  const events: EventBody[] = []
  const files = attemptFiles(page, folder, events, folder, redactor)
  const signal = new AbortController().signal
  assertOk(await page.execute({ kind: 'fill', locator: byTestId('key-value'), value: 'key=tok-5f8a2c91e4' }, defaultTimeouts.action))
  const waiting = files.download('web', { timeoutMs: defaultTimeouts.action, signal })
  assertOk(await click(page, 'download-key'))
  const began = await waiting
  assert.ok(began.ok && began.kind === 'download', JSON.stringify(began))
  const saved = await files.saved(began.download, { timeoutMs: defaultTimeouts.action, signal })
  assert.deepEqual(saved, { ok: false, failure: { class: 'unsupported', message: 'Retest did not keep the download of key.txt: it holds the value of a secret, and a secret never reaches a file of the run. Retest removed the file.', details: { download: 'key.txt' } } })
  assert.deepEqual(readdirSync(folder), [])
  const [event] = await downloadEvents(events, 1)
  assert.deepEqual([event?.state, event?.path, event?.failure?.class], ['withheld', undefined, 'unsupported'])
})

test('an agent session told of a picker nobody waited for says how to give it files', async (t) => {
  const app = await openApp(t)
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: app.url })
  assert.ok((await session.act({ kind: 'goto', url: '/files' })).result.ok)
  const { result } = await session.act({ kind: 'click', locator: byTestId('upload-button') })
  assert.ok(!result.ok)
  assert.equal(result.failure.message, "Refused: R8 nothing-unasked\nThe page opened a file picker as Retest went to click getByTestId('upload-button'), and nothing was waiting for one. Retest closed the picker.\nGive it files with { kind: \"chooseFiles\", locator, files }, which clicks and waits for the picker the click opens.")
})

test('an Electron window takes files by label and through a caught picker, as a Chrome page does, and saves no downloads', { skip: noElectron }, async (t) => {
  const folder = await scratchFolder(t)
  const appPath = join(folder, 'app')
  mkdirSync(appPath)
  writeFileSync(join(appPath, 'package.json'), JSON.stringify({ name: 'retest-files-electron', private: true, main: 'main.mjs' }))
  writeFileSync(join(appPath, 'main.mjs'), ELECTRON_FILES_MAIN)
  writeFileSync(join(appPath, 'index.html'), ELECTRON_FILES_PAGE)
  const electron = await launchElectron({ executablePath: electronBinary, appPath, args: [], windowsFile: join(folder, 'windows.json'), logFile: join(folder, 'electron.log'), app: 'desk', target: 'electron', launch: 1 }, defaultTimeouts.setup)
  t.after(() => electron.close(defaultTimeouts.cleanup))
  const page = await electron.newPage({}, defaultTimeouts.setup)
  const path = await writeReport(t)
  await observeUntil(page, 'attachment', (observation) => observation.count === 1)
  const given = await giveFiles(page, byLabel('Attachment'), [path])
  assert.ok(given.ok && given.kind === 'setInputFiles', JSON.stringify(given))
  assert.deepEqual(given.files, [{ name: 'report.pdf', size: report.length, type: 'application/pdf' }])
  const arm = filesOf(page).armFileChooser()
  assertOk(await click(page, 'upload-button'))
  const caught = await within(arm.opened, defaultTimeouts.action, 'the Electron window opened no file picker')
  assertOk(await giveChooser(page, caught.id, [path]))
  assert.equal(await filesHeard(page), `attachment change report.pdf ${report.length}\nhidden-upload change report.pdf ${report.length}\n`)
  assert.equal(filesOf(page).onDownload, undefined)
})
