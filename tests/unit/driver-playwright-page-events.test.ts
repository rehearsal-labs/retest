import type { UnwaitedDialog } from '../../src/browser/dialogs.ts'
import type { Dialog } from '../../src/driver/playwright/library.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { answerUnseen, PageDialogs } from '../../src/driver/playwright/page-events-dialogs.ts'
import { filesTaken } from '../../src/driver/playwright/page-events-files.ts'
import { blockedWindow, blockedWindowNote, sendsGesture, WindowAllowance, windowAddress, windowAllowanceMs } from '../../src/driver/playwright/page-events-windows.ts'

// Lane B3 of the Playwright driver, without a browser: R8's window rule as Retest holds it from its own record of the
// input it sent, the dialogs of a page as Playwright hands them over, and what a file input took.

// A clock the test moves by hand.
function handClock(): { readonly now: () => number; advance(ms: number): void } {
  let at = 1000
  return { now: () => at, advance: (ms) => (at += ms) }
}

describe("R8's window part: a window is kept only on the back of a click, a tap or a key press Retest sent", () => {
  test('a window with no input of Retest behind it is blocked', () => {
    const windows = new WindowAllowance(handClock().now)
    assert.equal(windows.opened().verdict, 'blocked')
  })

  test('a window a click opens while the click still runs is kept, and a second window from the same click is blocked', () => {
    const windows = new WindowAllowance(handClock().now)
    windows.began(() => true)
    assert.equal(windows.opened().verdict, 'kept')
    assert.equal(windows.opened().verdict, 'blocked')
  })

  test('a window that opens before the click was handed over is blocked: no input of Retest was behind it yet', () => {
    let sent = false
    const windows = new WindowAllowance(handClock().now)
    windows.began(() => sent)
    assert.equal(windows.opened().verdict, 'blocked')
    sent = true
    assert.equal(windows.opened().verdict, 'kept')
  })

  test(`a window up to ${windowAllowanceMs} ms after its click ended is kept, and one later is blocked`, () => {
    const clock = handClock()
    const windows = new WindowAllowance(clock.now)
    windows.began(() => true)(true)
    clock.advance(windowAllowanceMs)
    assert.equal(windows.opened().verdict, 'kept')
    windows.began(() => true)(true)
    clock.advance(windowAllowanceMs + 1)
    assert.equal(windows.opened().verdict, 'blocked')
  })

  test('a window seven seconds after a click is blocked, as one 300 ms after it is kept', () => {
    const clock = handClock()
    const windows = new WindowAllowance(clock.now)
    windows.began(() => true)(true)
    clock.advance(300)
    assert.equal(windows.opened().verdict, 'kept')
    windows.began(() => true)(true)
    clock.advance(7000)
    assert.equal(windows.opened().verdict, 'blocked')
  })

  test('a click whose input never went lets no window through', () => {
    const windows = new WindowAllowance(handClock().now)
    windows.began(() => false)(false)
    assert.equal(windows.opened().verdict, 'blocked')
  })

  test('each input lets one window through: two clicks, two windows, and the third is blocked', () => {
    const clock = handClock()
    const windows = new WindowAllowance(clock.now)
    windows.began(() => true)(true)
    clock.advance(100)
    windows.began(() => true)(true)
    clock.advance(100)
    assert.deepEqual([windows.opened().verdict, windows.opened().verdict, windows.opened().verdict], ['kept', 'kept', 'blocked'])
  })

  test('a kept window names when the command whose input let it through began, so a wait takes only a window of its own', () => {
    const clock = handClock()
    const windows = new WindowAllowance(clock.now)
    const before = clock.now()
    windows.began(() => true)(true)
    clock.advance(50)
    const armedAt = windows.now()
    clock.advance(10)
    windows.began(() => true)
    assert.deepEqual([windows.opened(), windows.opened()], [{ verdict: 'kept', gestureAt: before }, { verdict: 'kept', gestureAt: armedAt + 10 }])
  })

  test('while a wait is armed, a window takes the click that came after the wait began, and an earlier click that opened none stays unused', () => {
    const clock = handClock()
    const windows = new WindowAllowance(clock.now)
    const before = clock.now()
    windows.began(() => true)(true)
    clock.advance(50)
    const armedAt = windows.now()
    clock.advance(10)
    windows.began(() => true)(true)
    assert.deepEqual(windows.opened(armedAt), { verdict: 'kept', gestureAt: armedAt + 10 })
    assert.deepEqual(windows.opened(armedAt), { verdict: 'kept', gestureAt: before }, 'the earlier click still lets one window through, as no wait of its own')
    assert.equal(windows.opened(armedAt).verdict, 'blocked')
  })

  test('a click, a tap, a key press, a tick, a drag and a select by keys are gestures; typing, a hover, a scroll, files and looks are not', () => {
    for (const kind of ['click', 'tap', 'press', 'check', 'uncheck', 'dragTo', 'select'] as const) assert.equal(sendsGesture(kind), true, kind)
    for (const kind of ['fill', 'hover', 'scroll', 'setInputFiles', 'setChooserFiles', 'goto', 'reload', 'observe', 'observePage', 'close'] as const) assert.equal(sendsGesture(kind), false, kind)
  })

  test('a blocked window is recorded by its origin and path, never its query, and a wait for it fails by name', () => {
    assert.equal(blockedWindowNote('http://127.0.0.1:4173/opened-unasked?token=secret#part'), "the page opened http://127.0.0.1:4173/opened-unasked without a click, a tap or a key press behind it; Retest closed it, as a person's browser blocks such a window")
    assert.equal(windowAddress('about:blank'), 'a window')
    assert.deepEqual(blockedWindow(), {
      class: 'not_actionable',
      message: "The page opened a window without a click, a tap or a key press behind it. A person's browser blocks such a window, so Retest closed it, and no page opened.",
    })
  })
})

// A dialog as Playwright hands it over, which writes down how it was answered.
function dialogOf(type: string, message: string, defaultValue = ''): { readonly dialog: Dialog; readonly answers: string[] } {
  const answers: string[] = []
  const dialog: Dialog = {
    type: () => type,
    message: () => message,
    defaultValue: () => defaultValue,
    page: () => null,
    accept: (promptText) => {
      answers.push(promptText === undefined ? 'accepted' : `accepted with ${promptText}`)
      return Promise.resolve()
    },
    dismiss: () => {
      answers.push('dismissed')
      return Promise.resolve()
    },
  }
  return { dialog, answers }
}

function failOnListenerError(error: unknown): void {
  throw error
}

describe('the dialogs of a page, as Playwright hands them over (R8)', () => {
  test('a dialog the test armed for is handed over and holds the page until the test answers it', async () => {
    const dialogs = new PageDialogs(failOnListenerError)
    const arming = dialogs.arm(1000)
    assert.ok(arming.ok)
    const { dialog, answers } = dialogOf('confirm', 'Delete this task?')
    dialogs.opened(dialog)
    const wait = await arming.opened
    assert.deepEqual(wait, { ok: true, dialog: { id: 'dialog-1', type: 'confirm', message: 'Delete this task?', defaultValue: '' } })
    assert.equal(dialogs.held?.type, 'confirm')
    assert.deepEqual(answers, [], 'nothing answers it before the test does')
    assert.deepEqual(await dialogs.answer('dialog-1', { accept: true }, 1000), { ok: true })
    assert.deepEqual(answers, ['accepted'])
    assert.equal(dialogs.held, undefined)
    assert.deepEqual(await dialogs.answer('dialog-1', { accept: true }, 1000), { ok: false, failure: { class: 'not_actionable', message: 'The dialog is no longer open, so Retest answered nothing.' } })
  })

  test('a prompt accepted with no text submits its default, as a person pressing OK does, and text for a confirm is refused', async () => {
    const dialogs = new PageDialogs(failOnListenerError)
    const prompt = dialogOf('prompt', 'New name?', 'Release checklist')
    const first = dialogs.arm(1000)
    assert.ok(first.ok)
    dialogs.opened(prompt.dialog)
    await first.opened
    assert.deepEqual(await dialogs.answer('dialog-1', { accept: true }, 1000), { ok: true })
    assert.deepEqual(prompt.answers, ['accepted with Release checklist'])
    const confirm = dialogOf('confirm', 'Sure?')
    const second = dialogs.arm(1000)
    assert.ok(second.ok)
    dialogs.opened(confirm.dialog)
    await second.opened
    assert.deepEqual(await dialogs.answer('dialog-2', { accept: true, promptText: 'yes' }, 1000), { ok: false, failure: { class: 'usage', message: 'accept() takes text only for a prompt dialog, and this is a confirm dialog.' } })
    assert.deepEqual(confirm.answers, [], 'a refused answer sends nothing, and the dialog stays open')
  })

  test('a dialog nobody waited for is dismissed at once, told, and named by the command that ran meanwhile', async () => {
    const dialogs = new PageDialogs(failOnListenerError)
    const heard: UnwaitedDialog[] = []
    dialogs.onUnwaited((dialog) => heard.push(dialog))
    const ended = dialogs.commandStarted()
    const { dialog, answers } = dialogOf('alert', 'Card declined')
    dialogs.opened(dialog)
    assert.deepEqual(answers, ['dismissed'])
    assert.equal(dialogs.held, undefined, 'a dialog Retest answered holds nothing')
    assert.deepEqual(ended(), { unwaited: { type: 'alert', message: 'Card declined', answered: 'dismissed', during: true }, kept: false })
    const between = dialogOf('confirm', 'Later?')
    dialogs.opened(between.dialog)
    assert.deepEqual(heard.map((each) => each.during), [true, false])
  })

  test('a beforeunload nobody waited for is accepted, so the navigation the test asked for happens', () => {
    const dialogs = new PageDialogs(failOnListenerError)
    const { dialog, answers } = dialogOf('beforeunload', '')
    dialogs.opened(dialog)
    assert.deepEqual(answers, ['accepted'])
  })

  test('a beforeunload the test dismissed keeps the page, and the command it stopped is told so', async () => {
    const dialogs = new PageDialogs(failOnListenerError)
    const ended = dialogs.commandStarted()
    const arming = dialogs.arm(1000)
    assert.ok(arming.ok)
    dialogs.opened(dialogOf('beforeunload', '').dialog)
    const wait = await arming.opened
    assert.ok(wait.ok)
    assert.deepEqual(await dialogs.answer(wait.dialog.id, { accept: false }, 1000), { ok: true })
    assert.deepEqual(ended(), { unwaited: undefined, kept: true })
  })

  test('a wait that sees no dialog fails when its time runs out, and one at a time', async () => {
    const dialogs = new PageDialogs(failOnListenerError)
    const arming = dialogs.arm(50)
    assert.ok(arming.ok)
    assert.deepEqual(dialogs.arm(50), { ok: false, failure: { class: 'usage', message: 'page.dialog() is already waiting for a dialog on this page. Await it before the next one.' } })
    assert.deepEqual(await arming.opened, { ok: false, failure: { class: 'timeout', message: 'No dialog opened within 50 ms.' } })
  })

  test('a page that went fails a wait with why, and is armed no more', async () => {
    const dialogs = new PageDialogs(failOnListenerError)
    const arming = dialogs.arm(1000)
    assert.ok(arming.ok)
    dialogs.lost('the page crashed')
    assert.deepEqual(await arming.opened, { ok: false, failure: { class: 'session_lost', message: 'The page went away before a dialog was answered: the page crashed.' } })
    assert.deepEqual(dialogs.arm(1000), { ok: false, failure: { class: 'session_lost', message: 'The page went away before a dialog was answered: the page crashed.' } })
  })

  test('an answer the browser never confirms is an unknown outcome, never a pass', async () => {
    const dialogs = new PageDialogs(failOnListenerError)
    const arming = dialogs.arm(1000)
    assert.ok(arming.ok)
    const stuck: Dialog = { ...dialogOf('alert', 'Hold').dialog, accept: () => new Promise<void>(() => undefined) }
    dialogs.opened(stuck)
    await arming.opened
    const answered = await dialogs.answer('dialog-1', { accept: true }, 30)
    assert.deepEqual(answered, { ok: false, failure: { class: 'outcome_unknown', message: 'Retest asked the browser to answer the alert dialog, and it did not say it had within 30 ms.' } })
  })

  test("a popup's dialog met before its page is set up is answered as any dialog nobody waited for, and told as a popup's", async () => {
    const { dialog, answers } = dialogOf('confirm', 'From the popup')
    assert.deepEqual(answerUnseen(dialog), { type: 'confirm', message: 'From the popup', answered: 'dismissed', during: false, popup: true })
    await delay(0)
    assert.deepEqual(answers, ['dismissed'])
  })
})

describe('what a file input took, as its answer names it', () => {
  const command = { kind: 'setChooserFiles' as const, chooser: 'chooser-1', files: [], paths: ['/tmp/report.pdf'], mimeTypes: [null] }

  test('the files its change carried, and what it kept once the page had read it', () => {
    const file = { name: 'report.pdf', size: 24, type: 'application/pdf' }
    assert.deepEqual(filesTaken(command, [file], []), { ok: true, kind: 'setChooserFiles', files: [file], kept: [] })
    assert.deepEqual(filesTaken(command, [file], [file]), { ok: true, kind: 'setChooserFiles', files: [file] })
    assert.deepEqual(filesTaken(command, null, [{ name: 'notes', size: 3, type: '' }]), { ok: true, kind: 'setChooserFiles', files: [{ name: 'notes', size: 3 }] })
  })

  test('a type the test named that the browser did not give fails, after the input took the file', () => {
    const typed = { ...command, mimeTypes: ['image/png'] }
    assert.deepEqual(filesTaken(typed, [{ name: 'report.pdf', size: 24, type: 'application/pdf' }], []), {
      ok: false,
      failure: { class: 'usage', message: 'The browser gave report.pdf the type application/pdf, not image/png: it types a file by the end of its name. Name the file so its type comes out as asked.', details: { inputSent: true } },
    })
  })
})
