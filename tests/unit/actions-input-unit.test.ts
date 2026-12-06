import type { PointerOptionName } from '../../src/api/action-options.ts'
import type { AppPage } from '../../src/api/app-page.ts'
import type { BrowserCommand, DispatchedCommand, DownloadEnd, FilesCapability, OwnedPage, PageDownload, RequestResult } from '../../src/driver/contract.ts'
import type { DialogArming, UnwaitedDialog } from '../../src/driver/dialogs.ts'
import type { OpenedPopup, PopupArming, PopupEnd, PopupWait, PopupWaitOptions } from '../../src/driver/popups.ts'
import type { RouteRefusal, RouteRemoval } from '../../src/driver/routes.ts'
import type { CommandResult, PageCommand } from '../../src/protocol/commands.ts'
import type { EventBody } from '../../src/protocol/events.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { FrameRecipe, LocatorRecipe } from '../../src/protocol/locator.ts'
import type { ParentMessage } from '../../src/protocol/messages.ts'
import type { RoutePattern, RouteRequest, RouteScope } from '../../src/protocol/routes.ts'
import type { ActionEvent } from '../../src/reporters/actions.ts'
import type { TestHost } from '../../src/runner/dialogs.ts'
import type { PopupHost, PopupRegistry } from '../../src/runner/popups.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { readSelectOptionArgument } from '../../src/api/action-arguments.ts'
import { readActionOptions } from '../../src/api/action-options.ts'
import { forceRefusal } from '../../src/api/call-options.ts'
import { readDragOptions } from '../../src/api/drag.ts'
import { readInputFiles } from '../../src/api/files.ts'
import { scopedRecipe } from '../../src/api/locator-recipes.ts'
import { waitBeforeRead, waitUntilDeadline } from '../../src/assertions/wait-before-read.ts'
import { commandCapabilities } from '../../src/driver/capabilities.ts'
import { heldByDialog, keptByBeforeunload, unwaitedDialogFailure, withKeptPage, withUnwaitedDialog } from '../../src/driver/dialogs.ts'
import { heldKeys, inputActionOf } from '../../src/driver/playwright/actions-pointer.ts'
import { playwrightCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { answersDocument } from '../../src/driver/playwright/network-routes.ts'
import { expect } from '../../src/index.ts'
import { commandLocators, describeCommand, pageCommandSchema } from '../../src/protocol/commands.ts'
import { Deadline } from '../../src/protocol/deadline.ts'
import { isDialogType, unwaitedDialogMessage, withDialogWords } from '../../src/protocol/dialogs.ts'
import { describeDragArguments, dragProblem } from '../../src/protocol/drag.ts'
import { describeInputFiles, filesAnswerSchema, inputFilesProblem, maxContentBytes } from '../../src/protocol/files.ts'
import { describeEmptyStep, describeLocator, framePathOf, locatorProblem, locatorRecipeSchema, locatorSteps, sameFramePath } from '../../src/protocol/locator.ts'
import { childMessageSchema } from '../../src/protocol/messages.ts'
import { onlySelectOption, selectCommandProblem } from '../../src/protocol/option-choices.ts'
import { describePointerOptions, pointerOptionsProblem, pointerRecordOf } from '../../src/protocol/pointer.ts'
import { popupAppName } from '../../src/protocol/popups.ts'
import { layoutKeys, needsEveryKey, readPressKey } from '../../src/protocol/press-keys.ts'
import { describeRoutePattern, describeRouteRequest, describeRouteSummary, routeAnswerProblem, routePatternProblem, routeRequestProblem, samePattern, summarizeRouteAnswer } from '../../src/protocol/routes.ts'
import { parse } from '../../src/protocol/schema.ts'
import { defaultTimeouts, maxTimeout } from '../../src/protocol/timeouts.ts'
import { actionNotes, describeWrittenAction } from '../../src/reporters/actions.ts'
import { describeDialog, describePopupClosed, describePopupOpened } from '../../src/reporters/dialogs-popups.ts'
import { describeDownload } from '../../src/reporters/format.ts'
import { describeRouteChange } from '../../src/reporters/routes.ts'
import { toldInput } from '../../src/runner/before-action.ts'
import { TestDialogs, withDialogText } from '../../src/runner/dialogs.ts'
import { AttemptFiles, freeName } from '../../src/runner/files.ts'
import { TestPopups } from '../../src/runner/popups.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { TestRoutes, workerAfterSecret } from '../../src/runner/routes.ts'
import { tapOf, tapRefusal } from '../../src/runner/touch-pointer.ts'
import { artifactPath, downloadFileName, downloadsFolder, referenceProblem } from '../../src/store/artifacts.ts'
import { callLoosely } from '../support/api/call-loosely.ts'
import { inProcessRun, pageWithText } from '../support/api/in-process-run.ts'
import { FakeBrowser, FakePage } from '../support/fake-browser.ts'
import { scriptedTest } from '../support/scripted-process.ts'
import { earlyClock } from './early-waits-clock.ts'

describe('dialogs and popups', () => {
  describe('the sentence for a dialog nothing waited for', () => {
    test('names its kind, its text, the command and how Retest answered it', () => {
      assert.equal(
        unwaitedDialogMessage({ type: 'confirm', text: 'Delete this task?', answered: 'dismissed', command: "click getByTestId('delete')" }),
        'Refused: R8 nothing-unasked\nThe page opened a confirm dialog that says "Delete this task?" while Retest tried to click getByTestId(\'delete\'). Retest dismissed it.\nTo answer it, wrap the action in page.dialog().',
      )
    })

    test('leaves out text a dialog does not have, and says a beforeunload was accepted so the page could leave', () => {
      assert.equal(
        unwaitedDialogMessage({ type: 'beforeunload', text: '', answered: 'accepted', command: 'open http://127.0.0.1:4173/next' }),
        'Refused: R8 nothing-unasked\nThe page opened a beforeunload dialog while Retest tried to open http://127.0.0.1:4173/next. Retest accepted it, so the page could leave.\nTo answer it, wrap the action in page.dialog().',
      )
    })

    test('says no action was running when none was, with an article for a kind that starts with a vowel', () => {
      assert.equal(
        unwaitedDialogMessage({ type: 'alert', text: 'Later', answered: 'dismissed' }),
        'Refused: R8 nothing-unasked\nThe page opened an alert dialog that says "Later" while no action was running. Retest dismissed it.\nTo answer it, wrap the action that opens it in page.dialog().',
      )
    })
  })

  describe('a failed command names the dialog that opened during it', () => {
    const dialog: UnwaitedDialog = { type: 'confirm', message: 'Delete hunter2?', answered: 'dismissed', during: true }

    test('the page keeps the text apart, and the parent quotes it once every value is hidden', () => {
      const failure = unwaitedDialogFailure("click getByTestId('delete')", dialog, true)
      assert.equal(failure.message, "Refused: R8 nothing-unasked\nThe page opened a confirm dialog while Retest tried to click getByTestId('delete'). Retest dismissed it.\nTo answer it, wrap the action in page.dialog().")
      assert.equal(failure.details?.['dialogMessage'], 'Delete hunter2?')
      const told = withDialogText({ ok: false, failure }, (text) => text.replaceAll('hunter2', '{{password}}'))
      assert.deepEqual(told, {
        ok: false,
        failure: {
          class: 'not_actionable',
          message: 'Refused: R8 nothing-unasked\nThe page opened a confirm dialog that says "Delete {{password}}?" while Retest tried to click getByTestId(\'delete\'). Retest dismissed it.\nTo answer it, wrap the action in page.dialog().',
          details: { dialog: 'confirm', answered: 'dismissed', inputSent: true, rule: 'R8' },
        },
      })
    })

    test('a command that failed of its own accord keeps its class, message and details first, and the dialog follows', () => {
      const own: Failure = { class: 'timeout', message: "Retest could not click getByTestId('save') within 1000 ms.", details: { inputSent: false } }
      const alert: UnwaitedDialog = { type: 'alert', message: 'Saved hunter2', answered: 'dismissed', during: true }
      const failed = withUnwaitedDialog(own, alert)
      assert.deepEqual(failed, {
        class: 'timeout',
        message: "Retest could not click getByTestId('save') within 1000 ms. The page also opened an alert dialog, and Retest dismissed it.",
        details: { inputSent: false, dialog: 'alert', dialogMessage: 'Saved hunter2', answered: 'dismissed' },
      })
      const redact = (text: string): string => text.replaceAll('hunter2', '{{password}}')
      assert.deepEqual(withDialogWords(failed, redact), {
        class: 'timeout',
        message: "Retest could not click getByTestId('save') within 1000 ms. The page also opened an alert dialog that says \"Saved {{password}}\", and Retest dismissed it.",
        details: { inputSent: false, dialog: 'alert', answered: 'dismissed' },
      })
      assert.equal(
        withDialogWords(failed, redact, 'agent').message,
        "Retest could not click getByTestId('save') within 1000 ms. The page also showed an alert dialog that says \"Saved {{password}}\", and Retest closed it.",
      )
      assert.deepEqual(withKeptPage(own), { class: 'timeout', message: "Retest could not click getByTestId('save') within 1000 ms. Its beforeunload dialog was dismissed, so the page stayed where it was.", details: { inputSent: false, dialog: 'beforeunload' } })
    })

    test('an agent is told what the page showed and what Retest answered, and never to wrap its action in page.dialog()', () => {
      const failure = unwaitedDialogFailure("click getByTestId('delete')", { type: 'confirm', message: 'Delete this task?', answered: 'dismissed', during: true }, true)
      assert.deepEqual(withDialogWords(failure, (text) => text, 'agent'), {
        class: 'not_actionable',
        message: "The page showed a confirm dialog that says \"Delete this task?\" while Retest tried to click getByTestId('delete'). Retest answered no.",
        details: { dialog: 'confirm', answered: 'dismissed', inputSent: true, rule: 'R8' },
      })
      assert.equal(unwaitedDialogMessage({ type: 'beforeunload', text: '', answered: 'accepted', reader: 'agent' }), 'The page showed a beforeunload dialog between commands. Retest answered yes, so the page could leave.')
      assert.equal(unwaitedDialogMessage({ type: 'alert', text: 'Hi', answered: 'dismissed', popup: true, reader: 'agent' }), 'A page this page opened showed an alert dialog that says "Hi" between commands. Retest closed it.')
    })

    test('any other answer is given back as it is', () => {
      const passed = { ok: true, kind: 'click' } as const
      assert.equal(withDialogText(passed, (text) => text), passed)
      const other = { ok: false, failure: { class: 'timeout', message: 'Out of time.', details: { dialog: 'confirm', inputSent: true } } } as const
      assert.equal(withDialogText(other, (text) => text), other)
    })

    test('a page a dialog holds, and a page a dismissed beforeunload kept, say so', () => {
      assert.deepEqual(heldByDialog('read the page', 'prompt', false), {
        class: 'not_actionable',
        message: 'Retest could not read the page: the prompt dialog the test was given still holds the page. Answer it first with dialog.accept() or dialog.dismiss().',
        details: { dialog: 'prompt', inputSent: false },
      })
      assert.equal(heldByDialog("click getByTestId('delete')", 'confirm', true).class, 'timeout')
      assert.deepEqual(keptByBeforeunload('go back', true), {
        class: 'not_actionable',
        message: 'Retest could not go back: its beforeunload dialog was dismissed, so the page stayed where it was.',
        details: { dialog: 'beforeunload', inputSent: true },
      })
    })
  })

  test('a popup is named after the page that opened it, with the first number no app of the test goes by', () => {
    assert.equal(popupAppName('web', new Set(['web'])), 'web/popup-1')
    assert.equal(popupAppName('web', new Set(['web', 'web/popup-1', 'web/popup-2'])), 'web/popup-3')
    assert.equal(popupAppName('web/popup-1', new Set(['web', 'web/popup-1'])), 'web/popup-1/popup-1')
    assert.equal(popupAppName('page', new Set(['page', 'page/popup-1'])), 'page/popup-2')
  })

  test('the four kinds of dialog are known, and nothing else', () => {
    assert.deepEqual(['alert', 'confirm', 'prompt', 'beforeunload', 'print', ''].map(isDialogType), [true, true, true, true, false, false])
  })

  test('reports word a dialog and a popup as the test sees them, page text quoted and escaped', () => {
    assert.equal(describeDialog({ dialog: 'confirm', message: 'Delete this task?', answer: 'accepted', by: 'test' }), 'confirm "Delete this task?" accepted')
    assert.equal(describeDialog({ dialog: 'prompt', message: 'Name?', answer: 'accepted', by: 'test', typed: 1 }), 'prompt "Name?" accepted with 1 character')
    assert.equal(describeDialog({ dialog: 'beforeunload', message: '', answer: 'accepted', by: 'retest' }), 'beforeunload dialog accepted by Retest')
    assert.equal(describeDialog({ dialog: 'alert', message: 'line\none', answer: 'dismissed', by: 'retest' }), 'alert "line\\none" dismissed by Retest')
    assert.equal(describePopupOpened({ popup: 'web/popup-1', url: 'http://127.0.0.1:4173/terms', title: 'Terms' }), 'popup web/popup-1 opened "Terms" at http://127.0.0.1:4173/terms')
    assert.equal(describePopupOpened({ popup: 'web/popup-1', url: 'about:blank' }), 'popup web/popup-1 opened about:blank')
    assert.equal(describePopupClosed({ session: 'web/popup-1' }), 'popup web/popup-1 closed itself')
    const escaped = describeDialog({ dialog: 'alert', message: 'red\u009b31m', answer: 'dismissed', by: 'retest' })
    assert.equal(escaped, 'alert "red\\u009b31m" dismissed by Retest')
    assert.equal(escaped.includes('\u009b'), false)
  })

  class OpeningPage extends FakePage {
    readonly #waits = new Set<(wait: PopupWait) => void>()

    async armPopup({ signal }: PopupWaitOptions): Promise<PopupArming> {
      const { promise, resolve } = Promise.withResolvers<PopupWait>()
      signal?.addEventListener('abort', () => {
        this.#waits.delete(resolve)
        resolve({ ok: false, failure: { class: 'interrupted', message: 'The wait was stopped.' } })
      }, { once: true })
      this.#waits.add(resolve)
      return { ok: true, opened: promise }
    }

    open(popup: OpenedPopup): void {
      const [settle] = this.#waits
      assert.ok(settle !== undefined, 'the page was armed for a popup')
      this.#waits.delete(settle)
      settle({ ok: true, popup })
    }
  }

  class PopupPage extends FakePage {
    async dispatch(command: BrowserCommand, timeoutMs: number, signal?: AbortSignal, commandToken?: number): Promise<DispatchedCommand> {
      const result = await this.execute(command, timeoutMs, signal, commandToken)
      return { result, input: result.ok ? 'sent' : 'not_sent' }
    }
  }

  function scriptedPopup(page: PopupPage): { popup: OpenedPopup; end: (end: PopupEnd) => void } {
    const { promise, resolve } = Promise.withResolvers<PopupEnd>()
    let closed = false
    const popup: OpenedPopup = { page, follow: () => () => undefined, first: async () => undefined, gone: promise, closed: () => closed }
    return {
      popup,
      end: (end) => {
        closed = end.kind === 'closed'
        resolve(end)
      },
    }
  }

  type Scripted = {
    host: PopupHost
    registry: PopupRegistry
    state: { answerable: boolean; commandsSent: boolean }
    sent: ParentMessage[]
    emitted: EventBody[]
    observed: Failure[]
    pages: Map<string, OwnedPage>
    browser: FakeBrowser
  }

  function scriptedHost(): Scripted {
    const browser = new FakeBrowser({}, { executablePath: '/fake/chromium', logFile: '/dev/null', headless: true })
    const pages = new Map<string, OwnedPage>([['web', new OpeningPage(browser, {})]])
    const state = { answerable: true, commandsSent: true }
    const sent: ParentMessage[] = []
    const emitted: EventBody[] = []
    const observed: Failure[] = []
    const host: PopupHost = {
      testId: 'test-1',
      attemptId: 'attempt-1',
      timeouts: defaultTimeouts,
      page: (app) => pages.get(app),
      refusal: () => (state.answerable ? undefined : { class: 'interrupted', message: 'The test is over.' }),
      remainingMs: () => undefined,
      answerable: () => state.answerable,
      commandsSent: () => state.commandsSent,
      stepId: () => undefined,
      send: (message) => sent.push(message),
      emit: (body) => emitted.push(body),
      observe: (problem) => observed.push(problem),
      violation: (problem) => assert.fail(problem),
      redact: (text) => text,
      adopt: (app, page) => pages.set(app, page),
    }
    const registry: PopupRegistry = { add: (opener) => ({ app: `${opener}/popup-1`, sessionId: `attempt-1:${opener}/popup-1` }), closed: () => undefined }
    return { host, registry, state, sent, emitted, observed, pages, browser }
  }

  function opener(scripted: Scripted): OpeningPage {
    const page = scripted.pages.get('web')
    assert.ok(page instanceof OpeningPage)
    return page
  }

  async function settledWork(): Promise<void> {
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve))
  }

  const lostPage: CommandResult = { ok: false, failure: { class: 'session_lost', message: 'The page went away: the target detached.' } }

  describe("the parent's side of a test's popups, over a scripted host", () => {
    async function given(scripted: Scripted): Promise<{ popups: TestPopups; end: (end: PopupEnd) => void }> {
      const popups = new TestPopups(scripted.host, scripted.registry)
      popups.receive({ type: 'popup', testId: 'test-1', attemptId: 'attempt-1', id: 1, app: 'web', request: { kind: 'wait' }, timeoutMs: 1000 })
      await settledWork()
      const { popup, end } = scriptedPopup(new PopupPage(scripted.browser, {}))
      opener(scripted).open(popup)
      await settledWork()
      assert.deepEqual(scripted.sent.at(-1), { type: 'popup-result', id: 1, answer: { kind: 'opened', popup: { app: 'web/popup-1' } } })
      return { popups, end }
    }

    test('a popup whose target ended while the browser stayed closed itself: its commands are refused as such, and it is written down', async () => {
      const scripted = scriptedHost()
      const { popups, end } = await given(scripted)
      end({ kind: 'closed' })
      await settledWork()
      assert.deepEqual(popups.settled('web/popup-1', lostPage), { ok: false, failure: { class: 'not_actionable', message: 'This page closed itself, so Retest sent nothing to it.', details: { inputSent: false } } })
      assert.deepEqual(popups.refusal('web/popup-1', { kind: 'observePage' }), { class: 'not_actionable', message: 'This page closed itself, so Retest sent nothing to it.', details: { inputSent: false } })
      assert.deepEqual(scripted.emitted.filter((event) => event.type === 'popup.closed').length, 1)
    })

    test('a popup whose browser was lost stays a lost page: no closing is written, and its commands keep the loss', async () => {
      const scripted = scriptedHost()
      const { popups, end } = await given(scripted)
      end({ kind: 'lost', reason: 'the browser crashed' })
      await settledWork()
      assert.equal(popups.settled('web/popup-1', lostPage), lostPage)
      assert.equal(popups.refusal('web/popup-1', { kind: 'observePage' }), undefined)
      assert.deepEqual(scripted.emitted.filter((event) => event.type === 'popup.closed'), [])
    })

    test('a popup the test closed is closed by the test, even when the close failed for a dialog Retest answered as the page went', async () => {
      const scripted = scriptedHost()
      const { popups, end } = await given(scripted)
      const location = { file: 'tests/popups.retest.ts', line: 9, column: 3 }
      const failed: CommandResult = { ok: false, failure: { class: 'not_actionable', message: 'The page opened a beforeunload dialog while Retest tried to close the page.' } }
      const closing = popups.close('web/popup-1', location, async () => {
        end({ kind: 'closed' })
        await settledWork()
        return failed
      })
      assert.equal(await closing, failed)
      assert.deepEqual(popups.refusal('web/popup-1', { kind: 'observePage' }), { class: 'usage', message: 'This page was closed by close() at tests/popups.retest.ts:9, so Retest sent nothing to it.' })
      assert.deepEqual(scripted.emitted.filter((event) => event.type === 'popup.closed'), [], 'a page the test closed did not close itself')
    })

    test('a wait the test stopped as it ended is stopped and not answered, and a popup that comes after the end is closed unwritten', async () => {
      const scripted = scriptedHost()
      const popups = new TestPopups(scripted.host, scripted.registry)
      popups.receive({ type: 'popup', testId: 'test-1', attemptId: 'attempt-1', id: 1, app: 'web', request: { kind: 'wait' }, timeoutMs: 1000 })
      await settledWork()
      assert.deepEqual(scripted.sent, [{ type: 'popup-result', id: 1, answer: { kind: 'armed' } }])
      popups.stop({ class: 'interrupted', message: 'The test ended before the page opened another page.' })
      await settledWork()
      assert.equal(scripted.sent.length, 1, 'a stopped wait is not answered')

      popups.receive({ type: 'popup', testId: 'test-1', attemptId: 'attempt-1', id: 2, app: 'web', request: { kind: 'wait' }, timeoutMs: 1000 })
      await settledWork()
      scripted.state.answerable = false
      const late = new PopupPage(scripted.browser, {})
      opener(scripted).open(scriptedPopup(late).popup)
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(late.disposed, true, 'the late popup was closed')
      assert.equal(scripted.pages.has('web/popup-1'), false, 'the late popup is no page of the test')
      assert.deepEqual(scripted.emitted, [])
      assert.deepEqual(scripted.sent.map((message) => (message.type === 'popup-result' ? message.answer.kind : message.type)), ['armed', 'armed'])
    })
  })

  describe("the parent's side of a test's dialogs, over a scripted host", () => {
    class AnsweringPage extends FakePage {
      readonly #listeners: ((dialog: UnwaitedDialog) => void)[] = []

      onUnwaitedDialog(listener: (dialog: UnwaitedDialog) => void): () => void {
        this.#listeners.push(listener)
        return () => undefined
      }

      answered(dialog: UnwaitedDialog): void {
        for (const listener of this.#listeners) listener(dialog)
      }
    }

    test("a dialog answered before the test's first command is written down and fails nothing; one between commands later fails the test", () => {
      const scripted = scriptedHost()
      const page = new AnsweringPage(scripted.browser, {})
      const dialogs = new TestDialogs(scripted.host)
      dialogs.watch('web', page)
      scripted.state.commandsSent = false
      page.answered({ type: 'alert', message: 'Welcome back', answered: 'dismissed', during: false })
      assert.deepEqual(scripted.observed, [])
      assert.deepEqual(scripted.emitted.map((event) => (event.type === 'dialog' ? [event.dialog, event.message, event.by] : event.type)), [['alert', 'Welcome back', 'retest']])
      scripted.state.commandsSent = true
      page.answered({ type: 'alert', message: 'Later', answered: 'dismissed', during: false })
      assert.deepEqual(scripted.observed, [
        { class: 'not_actionable', message: 'Refused: R8 nothing-unasked\nThe page opened an alert dialog that says "Later" while no action was running. Retest dismissed it.\nTo answer it, wrap the action that opens it in page.dialog().', details: { dialog: 'alert', answered: 'dismissed', rule: 'R8' } },
      ])
    })
  })
})

describe('event waits and parent routes', () => {
  const browser = new FakeBrowser({}, { executablePath: '/fake/chromium', logFile: '/dev/null', headless: true })

  class PlainPage extends FakePage {
    readonly asked: string[] = []

    armDialog(): DialogArming {
      return { ok: true, opened: new Promise(() => undefined) }
    }
  }

  class PlaywrightDriverPage extends PlainPage {
    readonly waitsForEvents = true
    #held = 0

    async addRouteIn(scope: RouteScope, pattern: RoutePattern): Promise<RequestResult> {
      this.asked.push(`add ${scope} ${JSON.stringify(pattern)}`)
      this.#held += 1
      return { ok: true }
    }

    async removeRoutesIn(scope: RouteScope, pattern: RoutePattern | undefined): Promise<RouteRemoval> {
      this.asked.push(`remove ${scope} ${pattern === undefined ? 'all' : JSON.stringify(pattern)}`)
      const removed = pattern === undefined ? this.#held : 0
      this.#held -= removed
      return { ok: true, removed }
    }
  }

  type Scripted = { host: TestHost; sent: ParentMessage[]; emitted: EventBody[]; observed: Failure[] }

  function scriptedHost(page: OwnedPage): Scripted {
    const sent: ParentMessage[] = []
    const emitted: EventBody[] = []
    const observed: Failure[] = []
    const host: TestHost = {
      testId: 'test-1',
      attemptId: 'attempt-1',
      timeouts: defaultTimeouts,
      page: (app) => (app === 'web' ? page : undefined),
      refusal: () => undefined,
      remainingMs: () => undefined,
      answerable: () => true,
      commandsSent: () => true,
      stepId: () => undefined,
      send: (message) => sent.push(message),
      emit: (body) => emitted.push(body),
      observe: (problem) => observed.push(problem),
      violation: (problem) => assert.fail(problem),
      redact: (text) => text,
    }
    return { host, sent, emitted, observed }
  }

  async function settledWork(): Promise<void> {
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve))
  }

  async function changed(page: OwnedPage, requests: readonly RouteRequest[]): Promise<Scripted> {
    const scripted = scriptedHost(page)
    const routes = new TestRoutes(scripted.host)
    for (const [index, request] of requests.entries()) {
      routes.receive({ type: 'route', testId: 'test-1', attemptId: 'attempt-1', id: index + 1, app: 'web', request, timeoutMs: 1000 })
      await settledWork()
    }
    return scripted
  }

  describe('a wait set up before its action, in the parent', () => {
    test('is armed on a page that declares it, and refused by name on a page that does not', () => {
      const armed = scriptedHost(new PlaywrightDriverPage(browser, {}))
      new TestDialogs(armed.host).receive({ type: 'dialog', testId: 'test-1', attemptId: 'attempt-1', id: 1, app: 'web', request: { kind: 'wait', waitForEvent: true }, timeoutMs: 1000 })
      assert.deepEqual(armed.sent, [{ type: 'dialog-result', id: 1, answer: { kind: 'armed' } }])

      const own = scriptedHost(new PlainPage(browser, {}))
      const dialogs = new TestDialogs(own.host)
      dialogs.receive({ type: 'dialog', testId: 'test-1', attemptId: 'attempt-1', id: 1, app: 'web', request: { kind: 'wait', waitForEvent: true }, timeoutMs: 1000 })
      const refused: Failure = {
        class: 'unsupported',
        message: "Not supported: dialogs\nThe fake browser cannot wait for one with page.waitForEvent('dialog'), set up before its action.\nWrap the action that opens it instead: page.dialog(() => button.click()).",
        details: { capability: 'dialogs', driver: 'playwright', drives: 'chromium', inputSent: false },
      }
      assert.deepEqual(own.sent, [{ type: 'dialog-result', id: 1, answer: { kind: 'failed', failure: refused } }])
      assert.deepEqual(own.observed, [refused], "the refusal is the parent's own failure")
      dialogs.receive({ type: 'dialog', testId: 'test-1', attemptId: 'attempt-1', id: 2, app: 'web', request: { kind: 'wait' }, timeoutMs: 1000 })
      assert.deepEqual(own.sent.at(-1), { type: 'dialog-result', id: 2, answer: { kind: 'armed' } }, 'the wrapping form is armed as before')
    })
  })

  describe('routes, in the parent', () => {
    test('a page of the Playwright driver is given every form, of the page or of its context, and an unrouteAll of none passes', async () => {
      const page = new PlaywrightDriverPage(browser, {})
      const urlPattern = { protocol: '*', username: '*', password: '*', hostname: '*', port: '*', pathname: '/api/*', search: '*', hash: '*' }
      const scripted = await changed(page, [
        { kind: 'add', pattern: '/api/tasks', answer: { status: 99 } },
        { kind: 'add', pattern: { urlPattern }, answer: { body: '' }, scope: 'context' },
        { kind: 'removeAll', scope: 'context' },
        { kind: 'removeAll', scope: 'context' },
        { kind: 'remove', pattern: '/api/tasks', scope: 'context' },
      ])
      assert.deepEqual(page.asked, ['add page "/api/tasks"', `add context ${JSON.stringify({ urlPattern })}`, 'remove context all', 'remove context all', 'remove context "/api/tasks"'])
      assert.deepEqual(
        scripted.sent.map((message) => (message.type === 'route-result' ? message.answer : message.type)),
        [
          { ok: true, kind: 'added' },
          { ok: true, kind: 'added' },
          { ok: true, kind: 'removed', removed: 2 },
          { ok: true, kind: 'removed', removed: 0 },
          {
            ok: false,
            failure: { class: 'usage', message: "context.unroute('/api/tasks') matches no route of this page's browser context. Pass the pattern the route was added with, as it was written.", details: { removed: 0 } },
          },
        ],
      )
      assert.deepEqual(
        scripted.emitted.map((event) => (event.type === 'route' ? [event.operation, event.pattern, event.scope, event.removed] : event.type)),
        [
          ['add', "'/api/tasks'", undefined, undefined],
          ['add', "new URLPattern({ pathname: '/api/*' })", 'context', undefined],
          ['removeAll', '', 'context', 2],
          ['removeAll', '', 'context', 0],
          ['remove', "'/api/tasks'", 'context', undefined],
        ],
      )
    })

    test('a page that declares routes with no way to change them is refused by name, and is asked nothing', async () => {
      const page = new PlainPage(browser, {})
      const scripted = await changed(page, [{ kind: 'add', pattern: '**/api', answer: {} }, { kind: 'removeAll' }])
      assert.deepEqual(page.asked, [])
      assert.deepEqual(
        scripted.sent.map((message) => (message.type === 'route-result' && !message.answer.ok ? [message.answer.failure.class, message.answer.failure.details?.['capability']] : message.type)),
        [['unsupported', 'routes'], ['unsupported', 'routes']],
      )
    })
  })

  describe('the new forms on the wire', () => {
    const scope = { testId: 'test-1', attemptId: 'attempt-1', id: 1, app: 'web', timeoutMs: 1000 }
    const urlPattern = { protocol: '*', username: '*', password: '*', hostname: '*', port: '*', pathname: '/api/*', search: '*', hash: '*' }

    test('cross as data with their validation', () => {
      for (const message of [
        { type: 'dialog', ...scope, request: { kind: 'wait', waitForEvent: true } },
        { type: 'popup', ...scope, request: { kind: 'wait', waitForEvent: true } },
        { type: 'files', testId: 'test-1', attemptId: 'attempt-1', id: 1, timeoutMs: 1000, request: { kind: 'chooser', app: 'web', waitForEvent: true } },
        { type: 'route', ...scope, request: { kind: 'add', pattern: { urlPattern }, answer: { status: 99 }, scope: 'context' } },
        { type: 'route', ...scope, request: { kind: 'removeAll' } },
      ]) {
        assert.equal(parse(childMessageSchema, message).ok, true, JSON.stringify(message))
      }
    })

    test('and an unknown form is still refused', () => {
      for (const message of [
        { type: 'dialog', ...scope, request: { kind: 'wait', waitForEvent: false } },
        { type: 'dialog', ...scope, request: { kind: 'wait', predicate: 'message === "Saved"' } },
        { type: 'route', ...scope, request: { kind: 'removeAll', pattern: '**' } },
        { type: 'route', ...scope, request: { kind: 'add', pattern: '**', answer: {}, scope: 'page' } },
        { type: 'route', ...scope, request: { kind: 'add', pattern: { urlPattern: { ...urlPattern, pathname: 7 } }, answer: {} } },
        { type: 'route', ...scope, request: { kind: 'add', pattern: { handler: 'fulfil' }, answer: {} } },
      ]) {
        assert.equal(parse(childMessageSchema, message).ok, false, JSON.stringify(message))
      }
    })
  })

  describe('a route answer the browser refused', () => {
    test('names the engine in use, not Chrome', () => {
      let tell: ((refusal: RouteRefusal) => void) | undefined
      class FirefoxPage extends PlaywrightDriverPage {
        onRouteRefused(listener: (refusal: RouteRefusal) => void): () => void {
          tell = listener
          return () => undefined
        }
      }
      const firefox = new FakeBrowser({ capabilities: playwrightCapabilities('firefox', 'linux') }, { executablePath: '/fake/firefox', logFile: '/dev/null', headless: true })
      const scripted = scriptedHost(new FirefoxPage(firefox, {}))
      new TestRoutes(scripted.host).watch('web', scripted.host.page('web') ?? assert.fail('the page'))
      tell?.({ pattern: "'**/api/tasks'", url: 'http://127.0.0.1:4173/api/tasks', reason: 'Invalid http status code or phrase' })
      const [failed] = scripted.observed
      assert.equal(failed?.message, "Firefox refused the answer page.route('**/api/tasks') gave a request for http://127.0.0.1:4173/api/tasks: Invalid http status code or phrase. Retest failed the request in its place, so the page saw a network error.")
    })
  })
})

describe('files and downloads', () => {
  describe('a file given in memory', () => {
    test("Playwright's buffer is read as the file's bytes, as content is", () => {
      const bytes = Buffer.from('hello in memory')
      assert.deepEqual(readInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: bytes }, '/work', 'setInputFiles'), {
        files: [{ name: 'notes.txt', mimeType: 'text/plain', base64: bytes.toString('base64') }],
        list: false,
      })
      const view = new Uint8Array([0, 1, 2, 3, 4]).subarray(1, 4)
      assert.deepEqual(readInputFiles([{ name: 'a.bin', buffer: view }, { name: 'b.txt', content: 'b' }], '/work', 'setInputFiles'), {
        files: [{ name: 'a.bin', base64: Buffer.from([1, 2, 3]).toString('base64') }, { name: 'b.txt', base64: Buffer.from('b').toString('base64') }],
        list: true,
      })
    })

    test('a file with both content and buffer, or a buffer that holds no bytes, is refused naming what it takes', () => {
      assert.equal(readInputFiles({ name: 'a.txt', content: 'x', buffer: Buffer.from('y') }, '/work', 'setInputFiles'), `setInputFiles() takes a file's bytes as content or as buffer, not both, received both for "a.txt".`)
      assert.equal(readInputFiles({ name: 'a.txt', buffer: 'text' }, '/work', 'setInputFiles'), "setInputFiles() takes a file's buffer as bytes, such as Buffer.from('hello'), received 'text'.")
    })

    test('the files given by content in one call hold at most 50 MiB together, and more is refused by name before anything goes', () => {
      assert.equal(maxContentBytes, 50 * 1024 * 1024)
      const thirty = 'A'.repeat(Math.ceil((30 * 1024 * 1024) / 3) * 4)
      assert.equal(inputFilesProblem([{ name: 'a.bin', base64: thirty }], 'setInputFiles'), undefined)
      assert.deepEqual(inputFilesProblem([{ name: 'a.bin', base64: thirty }, { name: 'b.bin', base64: thirty }], 'setFiles'), {
        class: 'usage',
        message: 'setFiles() takes files given by content of at most 50 MiB in one call, together, received 60.0 MiB. Write a larger file to disk and give its path.',
      })
      assert.equal(inputFilesProblem([{ path: './big.bin', folder: tmpdir() }, { name: 'a.bin', base64: thirty }], 'setInputFiles'), undefined)
    })
  })

  describe('a folder', () => {
    test('is refused by name with the raw access sentence, and a missing path still fails as before', () => {
      const runFolder = mkdtempSync(join(tmpdir(), 'retest-files-in-memory-'))
      try {
        const attempt = new AttemptFiles({ pages: new Map(), runFolder, testId: 't', attemptId: 'a1', emit: () => {} })
        const folder = attempt.stage([{ path: '.', folder: runFolder }], 'setInputFiles')
        assert.deepEqual(folder, {
          ok: false,
          failure: {
            class: 'usage',
            message: `setInputFiles() received ${runFolder}, which is a folder. Retest gives an input files, never a folder. Raw Playwright access has folder uploads: give the test { raw: true } and call page.raw().`,
            details: { path: runFolder, inputSent: false },
          },
        })
        const missing = attempt.stage([{ path: './none.txt', folder: runFolder }], 'setInputFiles')
        assert.equal(missing.ok ? undefined : missing.failure.message, `setInputFiles() found no file at ${join(runFolder, 'none.txt')}.`)
        attempt.close()
      } finally {
        rmSync(runFolder, { recursive: true, force: true })
      }
    })
  })

  const identity = { testId: 'tests/a.retest.ts > a', attemptId: 'k3v9q0x2mb', app: 'web', sessionId: 'k3v9q0x2mb:web' }

  test('a suggested name becomes one a reference can hold, keeping its end', () => {
    assert.equal(downloadFileName('tasks.csv'), 'tasks.csv')
    assert.equal(downloadFileName('tasks report (May).csv'), 'tasks-report-May-.csv')
    assert.equal(downloadFileName('../../etc/passwd'), 'etc-passwd')
    assert.equal(downloadFileName('.hidden'), 'hidden')
    assert.equal(downloadFileName('résumé.pdf'), 'r-sum-.pdf')
    assert.equal(downloadFileName(''), 'download')
    assert.equal(downloadFileName('...'), 'download')
    const long = `${'a'.repeat(300)}.csv`
    assert.equal(downloadFileName(long), `${'a'.repeat(116)}.csv`)
    for (const name of ['tasks report (May).csv', '../../etc/passwd', '.hidden', long, '???']) assert.equal(referenceProblem(`artifacts/x/${downloadFileName(name)}`), undefined, name)
  })

  test("a download goes in its session's downloads folder, under a name downloadFileName gives, and no other", () => {
    const folder = downloadsFolder(identity)
    assert.match(folder, /^artifacts\/k3v9q0x2mb\/web-[a-z0-9]+\/downloads$/)
    assert.equal(artifactPath({ kind: 'download', identity, name: 'tasks.csv' }), `${folder}/tasks.csv`)
    assert.throws(() => artifactPath({ kind: 'download', identity, name: 'tasks report.csv' }), RangeError)
    assert.throws(() => artifactPath({ kind: 'download', identity, name: '../tasks.csv' }), RangeError)
  })

  test('a name a folder already holds takes a number before its extension', () => {
    const folder = mkdtempSync(join(tmpdir(), 'retest-files-unit-'))
    try {
      assert.equal(freeName(folder, 'tasks.csv'), 'tasks.csv')
      writeFileSync(join(folder, 'tasks.csv'), '')
      assert.equal(freeName(folder, 'tasks.csv'), 'tasks-2.csv')
      writeFileSync(join(folder, 'tasks-2.csv'), '')
      assert.equal(freeName(folder, 'tasks.csv'), 'tasks-3.csv')
      writeFileSync(join(folder, 'download'), '')
      assert.equal(freeName(folder, 'download'), 'download-2')
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  test('files are written as the test wrote them: a path, a file by its name, and a list when it gave one', () => {
    const path = { path: './fixtures/report.pdf', folder: '/work/tests' }
    const content = { name: 'notes.txt', base64: 'aGVsbG8=' }
    assert.equal(describeInputFiles([path], false), "'./fixtures/report.pdf'")
    assert.equal(describeInputFiles([path], true), "['./fixtures/report.pdf']")
    assert.equal(describeInputFiles([path, content], true), "['./fixtures/report.pdf', { name: 'notes.txt' }]")
    assert.equal(describeInputFiles([], true), '[]')
    assert.equal(describeCommand({ kind: 'setInputFiles', locator: { by: 'label', text: 'Notes' }, files: [content] }), "getByLabel('Notes').setInputFiles({ name: 'notes.txt' })")
    assert.equal(describeCommand({ kind: 'setChooserFiles', chooser: 'chooser-1', files: [], list: true }), 'fileChooser.setFiles([])')
  })

  test('a file the parent cannot give is refused as usage, and a good one passes', () => {
    assert.equal(inputFilesProblem([{ path: './a.png', folder: '/work' }, { name: 'a.txt', mimeType: 'text/plain', base64: 'aGk=' }], 'setInputFiles', 'darwin'), undefined)
    const refused = (file: Parameters<typeof inputFilesProblem>[0][number], platform: NodeJS.Platform = 'darwin') => inputFilesProblem([file], 'setInputFiles', platform)?.message
    const cannotResolve = 'setInputFiles() received the path "./a.png" with a folder Retest cannot resolve it against.'
    assert.equal(refused({ path: '', folder: '/work' }), 'setInputFiles() takes a path to a file, received an empty path.')
    assert.equal(refused({ path: './a.png', folder: 'tests' }), cannotResolve)
    for (const folder of ['C:\\work\\tests', '\\\\server\\share\\tests', 'tests']) assert.equal(refused({ path: './a.png', folder }, 'linux'), cannotResolve, folder)
    for (const folder of ['C:\\work\\tests', 'D:/work/tests', '\\\\server\\share\\tests']) assert.equal(refused({ path: '../fixtures/report.pdf', folder }, 'win32'), undefined, folder)
    for (const folder of ['C:tests', '\\tests', '/tests', '\\\\\\tests', 'tests']) assert.equal(refused({ path: './a.png', folder }, 'win32'), cannotResolve, folder)
    const folder = join(tmpdir(), 'tests')
    assert.deepEqual(readInputFiles('../fixtures/report.pdf', folder, 'setInputFiles'), { files: [{ path: '../fixtures/report.pdf', folder }], list: false })
    assert.equal(refused({ name: 'a/b.txt', base64: '' }), `setInputFiles() takes a file's name without a folder, such as 'notes.txt', received "a/b.txt".`)
    assert.equal(refused({ name: '..', base64: '' }), `setInputFiles() takes a file's name without a folder, such as 'notes.txt', received "..".`)
    assert.equal(refused({ name: 'a.txt', mimeType: 'plain', base64: '' }), `setInputFiles() takes mimeType as a type such as 'text/plain', received "plain".`)
    assert.equal(refused({ name: 'a.txt', base64: 'not base64!' }), 'setInputFiles() received the content of "a.txt" in a form Retest cannot read.')
  })

  test('the files argument is read whatever a JavaScript caller passed, and what is wrong is said', () => {
    const tests = resolve('/work/tests')
    assert.deepEqual(readInputFiles('./a.png', tests, 'setInputFiles'), { files: [{ path: './a.png', folder: tests }], list: false })
    assert.deepEqual(readInputFiles([], '/work/tests', 'setInputFiles'), { files: [], list: true })
    assert.deepEqual(readInputFiles({ name: 'a.bin', content: new Uint8Array([1, 2, 3]) }, '/work', 'setFiles'), { files: [{ name: 'a.bin', base64: 'AQID' }], list: false })
    assert.deepEqual(readInputFiles([{ name: 'n.txt', mimeType: 'text/plain', content: 'hello', extra: undefined }], '/work', 'setFiles'), { files: [{ name: 'n.txt', mimeType: 'text/plain', base64: 'aGVsbG8=' }], list: true })
    assert.equal(readInputFiles(3, '/work', 'setInputFiles'), "setInputFiles() takes a path, a file such as { name: 'notes.txt', content: 'hello' }, or a list of them, received 3.")
    assert.equal(readInputFiles(['./a.png', 7], '/work', 'setInputFiles'), "setInputFiles() takes a path, a file such as { name: 'notes.txt', content: 'hello' }, or a list of them, received a list holding 7.")
    assert.equal(readInputFiles({ name: 'a.txt', content: 'x', path: './b' }, '/work', 'setFiles'), 'setFiles() has no file option "path". A file by content takes name, mimeType, and content or buffer.')
    assert.equal(readInputFiles({ name: 'a.txt' }, '/work', 'setFiles'), "setFiles() takes a file's content as text or bytes, received undefined.")
    assert.equal(readInputFiles({ name: 'a/b.txt', content: '' }, '/work', 'setFiles'), `setFiles() takes a file's name without a folder, such as 'notes.txt', received "a/b.txt".`)
  })

  test('the commands and messages about files cross the wire, and nothing else in their place', () => {
    assert.ok(parse(pageCommandSchema, { kind: 'setInputFiles', locator: { by: 'testId', value: 'a' }, files: [{ path: './a', folder: '/w' }], list: true }).ok)
    assert.ok(!parse(pageCommandSchema, { kind: 'setInputFiles', locator: { by: 'testId', value: 'a' }, files: [{ path: './a' }] }).ok)
    assert.ok(parse(childMessageSchema, { type: 'files', testId: 't', attemptId: 'a', id: 3, request: { kind: 'download', app: 'web' }, timeoutMs: 5000 }).ok)
    assert.ok(parse(childMessageSchema, { type: 'files', testId: 't', attemptId: 'a', id: 4, request: { kind: 'release', request: 3 }, timeoutMs: 1 }).ok)
    assert.ok(!parse(childMessageSchema, { type: 'files', testId: 't', attemptId: 'a', id: 4, request: { kind: 'download' }, timeoutMs: 1 }).ok)
    assert.ok(parse(filesAnswerSchema, { ok: true, kind: 'saved', path: '/run/a.csv', size: 3 }).ok)
    assert.ok(!parse(filesAnswerSchema, { ok: true, kind: 'saved', path: '/run/a.csv' }).ok)
  })

  test('a download reads as its name and how it ended', () => {
    assert.equal(describeDownload({ suggestedFilename: 'tasks.csv', state: 'completed', size: 35 }), 'download tasks.csv, 35 bytes')
    assert.equal(describeDownload({ suggestedFilename: 'one.txt', state: 'completed', size: 1 }), 'download one.txt, 1 byte')
    assert.equal(describeDownload({ suggestedFilename: 'broken.csv', state: 'canceled', receivedBytes: 11, totalBytes: 100000 }), 'download broken.csv stopped after 11 of 100000 bytes')
    assert.equal(describeDownload({ suggestedFilename: 'big.zip', state: 'unfinished', receivedBytes: 0, totalBytes: 0 }), 'download big.zip unfinished when the test ended, 0 bytes')
    assert.equal(describeDownload({ suggestedFilename: 'broken.csv', state: 'canceled' }), 'download broken.csv stopped')
    assert.equal(describeDownload({ suggestedFilename: 'big.zip', state: 'unfinished' }), 'download big.zip unfinished when the test ended')
  })

  test('a download whose browser tells no bytes is written down without a count, and its waits say the browser does not say', async () => {
    const runFolder = mkdtempSync(join(tmpdir(), 'retest-files-unit-'))
    try {
      const listeners: ((download: PageDownload) => void)[] = []
      const ends: ((end: DownloadEnd) => void)[] = []
      const onDownload = (listener: (download: PageDownload) => void): (() => void) => {
        listeners.push(listener)
        return () => {}
      }
      const files: FilesCapability = { armFileChooser: () => ({ opened: new Promise(() => {}), release: () => {} }), onDownload }
      const events: EventBody[] = []
      const pages = new Map([['web', { capabilities: playwrightCapabilities('firefox', 'linux'), files, where: 'on Firefox', sessionId: 'a1:web', downloads: { folder: join(runFolder, 'downloads'), reference: 'artifacts/a1/web/downloads' } }]])
      const attempt = new AttemptFiles({ pages, runFolder, testId: 't', attemptId: 'a1', emit: (body) => events.push(body) })
      const begin = (name: string): void => {
        const ended = Promise.withResolvers<DownloadEnd>()
        ends.push(ended.resolve)
        for (const listener of listeners) listener({ guid: name, url: `http://127.0.0.1/${name}`, suggestedFilename: name, ended: ended.promise, progress: () => undefined })
      }
      const signal = new AbortController().signal
      const waiting = attempt.download('web', { timeoutMs: 1000, signal })
      begin('broken.csv')
      const began = await waiting
      assert.ok(began.ok && began.kind === 'download')
      assert.deepEqual(await attempt.saved(began.download, { timeoutMs: 20, signal }), { ok: false, failure: { class: 'timeout', message: 'The download of broken.csv was not saved within 20 ms, and the browser does not say how much of it had arrived.', details: { timeoutMs: 20 } } })
      ends[0]?.({ state: 'canceled' })
      assert.deepEqual(await attempt.saved(began.download, { timeoutMs: 1000, signal }), { ok: false, failure: { class: 'not_actionable', message: 'The browser stopped the download of broken.csv, and says neither why nor how much of it had arrived. Retest saved nothing.', details: { download: 'broken.csv' } } })
      begin('slow.csv')
      attempt.close()
      assert.deepEqual(events.map((event) => (event.type === 'download' ? [event.suggestedFilename, event.state, event.receivedBytes, event.totalBytes] : [])), [['broken.csv', 'canceled', undefined, undefined], ['slow.csv', 'unfinished', undefined, undefined]])
    } finally {
      rmSync(runFolder, { recursive: true, force: true })
    }
  })
})

describe('frame recipes', () => {
  const payment: FrameRecipe = { by: 'css', selector: 'iframe[title="Secure payment"]' }
  const card: LocatorRecipe = { by: 'label', text: 'Card number', frame: [payment] }

  test('a locator in a frame is written with each frame on its path, and one without a frame as before', () => {
    assert.equal(describeLocator(card), `frame(locator('iframe[title="Secure payment"]')).getByLabel('Card number')`)
    const nested: LocatorRecipe = { by: 'role', role: 'button', name: 'Add', pick: 'last', within: [{ by: 'testId', value: 'notes' }], frame: [{ by: 'testId', value: 'order', within: [{ by: 'css', selector: 'main' }] }, { by: 'css', selector: 'iframe', pick: 1 }] }
    assert.equal(describeLocator(nested), "frame(locator('main').getByTestId('order')).frame(locator('iframe').nth(1)).getByTestId('notes').getByRole('button', { name: 'Add' }).last()")
    assert.equal(describeLocator({ by: 'label', text: 'Card number' }), "getByLabel('Card number')")
    assert.equal(describeLocator({ ...card, dialect: 'playwright', exact: true }), `frame(locator('iframe[title="Secure payment"]')).getByLabel('Card number', { exact: true })`)
  })

  test('a frame whose element is not there is named, with the step of its own locator that kept nothing', () => {
    assert.equal(describeEmptyStep(card, { frame: 0, step: 0, matched: 0 }), `frame(locator('iframe[title="Secure payment"]')) found no frame.`)
    const scoped: LocatorRecipe = { by: 'text', text: 'Paid', frame: [{ by: 'css', selector: 'iframe', within: [{ by: 'testId', value: 'checkout' }] }] }
    assert.equal(describeEmptyStep(scoped, { frame: 0, step: 0, matched: 0 }), "frame(getByTestId('checkout').locator('iframe')) found no frame. getByTestId('checkout') matched no element.")
    const picked: LocatorRecipe = { by: 'text', text: 'Paid', frame: [payment, { by: 'css', selector: 'iframe', pick: 3 }] }
    assert.equal(describeEmptyStep(picked, { frame: 1, step: 0, matched: 2 }), `frame(locator('iframe[title="Secure payment"]')).frame(locator('iframe').nth(3)) found no frame. locator('iframe') matched 2 elements, and nth(3) keeps none of them.`)
    assert.equal(describeEmptyStep(card, { step: 0, matched: 0 }), undefined, 'the element of a frame that is there is said by the locator itself')
  })

  test('a frame path is the frames before an element, then the element itself, without rules of its own', () => {
    const element: LocatorRecipe = { by: 'css', selector: 'iframe', dialect: 'playwright', frame: [payment] }
    assert.deepEqual(framePathOf(element), [payment, { by: 'css', selector: 'iframe' }])
    assert.deepEqual(locatorSteps(card), [{ by: 'label', text: 'Card number' }], 'a frame path is no step of the locator')
    assert.equal(sameFramePath(undefined, []), true)
    assert.equal(sameFramePath([payment], [{ ...payment }]), true)
    assert.equal(sameFramePath([payment], undefined), false)
  })

  test('a recipe with a frame path is read and written whole, and a frame takes no frame or rules of its own', () => {
    assert.equal(parse(locatorRecipeSchema, card).ok, true)
    assert.equal(parse(locatorRecipeSchema, { ...card, frame: [{ ...payment, frame: [payment] }] }).ok, false)
    assert.equal(parse(locatorRecipeSchema, { ...card, frame: [{ ...payment, dialect: 'playwright' }] }).ok, false)
  })

  test('what the page cannot be asked is refused in a frame’s own locator too', () => {
    assert.equal(locatorProblem({ ...card, frame: [{ by: 'css', selector: '//iframe' }] })?.class, 'usage')
    assert.equal(locatorProblem({ ...card, frame: [{ by: 'text', text: { pattern: '(', flags: '' } }] })?.class, 'usage')
    assert.equal(locatorProblem(card), undefined)
  })

  test('a finder on a locator in a frame stays in that frame', () => {
    assert.deepEqual(scopedRecipe(card, { by: 'role', role: 'button' }), { by: 'role', role: 'button', within: [{ by: 'label', text: 'Card number' }], frame: [payment] })
    assert.deepEqual(scopedRecipe({ by: 'testId', value: 'form' }, { by: 'role', role: 'button' }), { by: 'role', role: 'button', within: [{ by: 'testId', value: 'form' }] })
  })

  test("a command's locators include the element of each frame they are in, which the parent checks as it checks the rest", () => {
    const command: PageCommand = { kind: 'observeLayout', locator: card, other: { by: 'testId', value: 'total' } }
    assert.deepEqual(commandLocators(command), [payment, card, { by: 'testId', value: 'total' }])
  })
})

describe('pointer options', () => {
  const file = 'tests/unit/actions-input-unit.test.ts'
  const page = pageWithText('Release checklist')
  const save: LocatorRecipe = { by: 'testId', value: 'save' }
  const clickOptions: readonly PointerOptionName[] = ['button', 'modifiers', 'position', 'clickCount', 'delay']

  describe('the options a pointer call reads', () => {
    test('each option the method takes is read, with its time, and a key set to undefined counts as absent', () => {
      assert.deepEqual(readActionOptions('click', { button: 'right', modifiers: ['Shift', 'ControlOrMeta'], position: { x: 4, y: 2.5 }, clickCount: 1, delay: 20, timeout: 300 }, clickOptions), {
        ok: true,
        pointer: { button: 'right', modifiers: ['Shift', 'ControlOrMeta'], position: { x: 4, y: 2.5 }, clickCount: 1, delay: 20 },
        timeoutMs: 300,
      })
      assert.deepEqual(readActionOptions('click', undefined, clickOptions), { ok: true, pointer: {} })
      assert.deepEqual(readActionOptions('click', { button: undefined, trial: undefined }, clickOptions), { ok: true, pointer: {} })
      assert.deepEqual(readActionOptions('hover', { position: { x: 0, y: 0 } }, ['modifiers', 'position']), { ok: true, pointer: { position: { x: 0, y: 0 } } })
    })

    test('force stays refused under R7, and trial, noWaitAfter, signal, steps and scroll are refused by name with what to do instead', () => {
      assert.deepEqual(readActionOptions('dblclick', { force: true }, clickOptions), {
        ok: false,
        problem: forceRefusal('dblclick'),
        rule: 'R7',
      })
      const raw = 'give the test { raw: true } and call page.raw().'
      assert.deepEqual(readActionOptions('click', { trial: true }, clickOptions), {
        ok: false,
        problem: `click() takes no trial option: Retest runs an action only for real. Check that the element is ready with expect(), such as toBeVisible() or toBeEnabled(). Raw Playwright access has trial: ${raw}`,
      })
      assert.deepEqual(readActionOptions('hover', { noWaitAfter: true }, ['modifiers', 'position']), {
        ok: false,
        problem: `hover() takes no noWaitAfter option: a navigation the action starts is the action's own, and the next look waits for its document. Raw Playwright access has noWaitAfter: ${raw}`,
      })
      assert.deepEqual(readActionOptions('check', { signal: new AbortController().signal }, ['position']), {
        ok: false,
        problem: `check() takes no signal option: an action ends when its time does, and the test's own time ends it. Raw Playwright access has signal: ${raw}`,
      })
      assert.deepEqual(readActionOptions('click', { steps: 5 }, clickOptions), {
        ok: false,
        problem: `click() takes no steps option: Retest moves the mouse to the element's point in one move. Raw Playwright access has steps: ${raw}`,
      })
      assert.deepEqual(readActionOptions('uncheck', { scroll: 'none' }, ['position']), {
        ok: false,
        problem: `uncheck() takes no scroll option: Retest scrolls the element into view when it is not, as a person would. To check that it is in view already, use expect(locator).toBeInViewport(). Raw Playwright access has scroll: ${raw}`,
      })
    })

    test('an option the method does not take names the options it does', () => {
      const refused = (method: string, options: unknown, allowed: readonly PointerOptionName[]): string => {
        const read = readActionOptions(method, options, allowed)
        return read.ok ? 'read' : read.problem
      }
      assert.equal(refused('hover', { button: 'right' }, ['modifiers', 'position']), 'Unknown hover() option "button". Its options are modifiers, position and timeout.')
      assert.equal(refused('check', { modifiers: ['Shift'] }, ['position']), 'Unknown check() option "modifiers". Its options are position and timeout.')
      assert.equal(refused('dblclick', { clickCount: 3 }, ['button', 'modifiers', 'position', 'delay']), 'Unknown dblclick() option "clickCount". Its options are button, modifiers, position, delay and timeout.')
      assert.equal(refused('click', 'fast', clickOptions), "click() takes options such as { timeout: 2000 }, in milliseconds, received 'fast'.")
    })

    test('a value out of its range is refused, naming the option and what it takes', () => {
      const cases: readonly [unknown, string][] = [
        [{ button: 'back' }, "The button option of click() is 'left', 'right' or 'middle', received 'back'."],
        [{ modifiers: 'Shift' }, "The modifiers option of click() is a list of 'Shift', 'Control', 'Alt', 'Meta' or 'ControlOrMeta', received 'Shift'."],
        [{ modifiers: ['Shift', 'Hyper'] }, "The modifiers option of click() is a list of 'Shift', 'Control', 'Alt', 'Meta' or 'ControlOrMeta', received [ 'Shift', 'Hyper' ]."],
        [{ modifiers: ['Shift', 'Shift'] }, "click() takes each modifier once, received ['Shift', 'Shift']."],
        [{ position: { x: -1, y: 0 } }, 'The position option of click() is a point of the element, such as { x: 10, y: 5 }, in CSS pixels from its top left corner, received { x: -1, y: 0 }.'],
        [{ position: { x: 1, y: 2, z: 3 } }, 'The position option of click() is a point of the element, such as { x: 10, y: 5 }, in CSS pixels from its top left corner, received { x: 1, y: 2, z: 3 }.'],
        [{ position: { x: Number.POSITIVE_INFINITY, y: 2 } }, 'The position option of click() is a point of the element, such as { x: 10, y: 5 }, in CSS pixels from its top left corner, received { x: Infinity, y: 2 }.'],
        [{ clickCount: 0 }, 'The clickCount option of click() is a whole number from 1 to 3, received 0.'],
        [{ clickCount: 4 }, 'The clickCount option of click() is a whole number from 1 to 3, received 4.'],
        [{ clickCount: 1.5 }, 'The clickCount option of click() is a whole number from 1 to 3, received 1.5.'],
        [{ delay: -1 }, 'The delay option of click() is a whole number of milliseconds from 0 to 10000, received -1.'],
        [{ delay: 10_001 }, 'The delay option of click() is a whole number of milliseconds from 0 to 10000, received 10001.'],
        [{ timeout: 0 }, 'The timeout option of click() must be a whole number of milliseconds from 1 to 2147483647, received 0.'],
      ]
      for (const [options, problem] of cases) assert.deepEqual(readActionOptions('click', options, clickOptions), { ok: false, problem }, JSON.stringify(options))
    })
  })

  describe('what a pointer call sends', () => {
    test('a click, a double click, a hover, a check and an uncheck send their options with the command, and a call without options sends what it sent before', async () => {
      const { runPage, sent } = inProcessRun(file, page)
      const verdict = await runPage(async ({ page: handle }) => {
        await handle.getByTestId('save').click()
        await handle.getByTestId('save').click({ button: 'right', modifiers: ['Shift'], position: { x: 4, y: 2 }, clickCount: 1, delay: 20 })
        await handle.getByTestId('save').dblclick()
        await handle.getByTestId('save').dblclick({ button: 'middle', delay: 5 })
        await handle.getByTestId('save').click({ clickCount: 2 })
        await handle.getByTestId('save').hover({ modifiers: ['Alt'], position: { x: 1, y: 1 } })
        await handle.getByTestId('save').check({ position: { x: 3, y: 3 } })
        await handle.getByTestId('save').uncheck()
        expect(1).toBe(1)
      })
      assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
      assert.deepEqual(
        sent.map(({ command }) => command),
        [
          { kind: 'click', locator: save },
          { kind: 'click', locator: save, button: 'right', modifiers: ['Shift'], position: { x: 4, y: 2 }, clickCount: 1, delay: 20 },
          { kind: 'click', locator: save, method: 'dblclick', clickCount: 2 },
          { kind: 'click', locator: save, method: 'dblclick', button: 'middle', delay: 5, clickCount: 2 },
          { kind: 'click', locator: save, clickCount: 2 },
          { kind: 'hover', locator: save, modifiers: ['Alt'], position: { x: 1, y: 1 } },
          { kind: 'check', locator: save, position: { x: 3, y: 3 } },
          { kind: 'uncheck', locator: save },
        ],
      )
    })

    test("an option's time is the call's own, beside its pointer options", async () => {
      const { runPage, messages } = inProcessRun(file, page)
      const verdict = await runPage(async ({ page: handle }) => {
        await handle.getByTestId('save').dblclick({ position: { x: 2, y: 2 }, timeout: 300 })
        expect(1).toBe(1)
      })
      assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
      const sent = messages.flatMap((message) => (message.type === 'command' ? [[message.command, message.timeoutMs]] : []))
      assert.deepEqual(sent, [[{ kind: 'click', locator: save, method: 'dblclick', position: { x: 2, y: 2 }, clickCount: 2 }, 300]])
    })

    const refusals: readonly [string, (handle: AppPage) => unknown, string, string | undefined][] = [
      ['click({ trial: true })', (handle) => callLoosely(handle.getByTestId('save'), 'click', [{ trial: true }]), 'click() takes no trial option: ', undefined],
      ['dblclick({ noWaitAfter: true })', (handle) => callLoosely(handle.getByTestId('save'), 'dblclick', [{ noWaitAfter: true }]), 'dblclick() takes no noWaitAfter option: ', undefined],
      ['hover({ signal })', (handle) => callLoosely(handle.getByTestId('save'), 'hover', [{ signal: new AbortController().signal }]), 'hover() takes no signal option: ', undefined],
      ['click({ steps: 5 })', (handle) => callLoosely(handle.getByTestId('save'), 'click', [{ steps: 5 }]), 'click() takes no steps option: ', undefined],
      ['check({ scroll: "none" })', (handle) => callLoosely(handle.getByTestId('save'), 'check', [{ scroll: 'none' }]), 'check() takes no scroll option: ', undefined],
      ['hover({ force: true })', (handle) => callLoosely(handle.getByTestId('save'), 'hover', [{ force: true }]), 'Refused: R7 real-input\nhover() has no force option: ', 'R7'],
      ['click({ clickCount: 5 })', (handle) => callLoosely(handle.getByTestId('save'), 'click', [{ clickCount: 5 }]), 'The clickCount option of click() is ', undefined],
      ['uncheck({ button: "right" })', (handle) => callLoosely(handle.getByTestId('save'), 'uncheck', [{ button: 'right' }]), 'Unknown uncheck() option "button". ', undefined],
    ]
    for (const [written, call, message, rule] of refusals) {
      test(`${written} is refused at the call as usage, and nothing is sent`, async () => {
        const { runPage, commands } = inProcessRun(file, page)
        const verdict = await runPage(async ({ page: handle }) => {
          await call(handle)
        })
        assert.deepEqual(commands, [])
        assert.equal(verdict.failure?.class, 'usage')
        assert.ok(verdict.failure?.message.startsWith(message), verdict.failure?.message)
        assert.equal(verdict.failure?.details?.['rule'], rule)
        assert.equal(verdict.failure?.location?.file, 'tests/support/api/call-loosely.ts', 'located at the call that made it')
      })
    }
  })

  describe('the protocol carries the options as data', () => {
    test('a command with options says itself as the test wrote it: a double click as dblclick(), without the count it implies', () => {
      const cases: readonly [PageCommand, string][] = [
        [{ kind: 'click', locator: save }, "getByTestId('save').click()"],
        [{ kind: 'click', locator: save, method: 'dblclick', clickCount: 2 }, "getByTestId('save').dblclick()"],
        [{ kind: 'click', locator: save, method: 'dblclick', clickCount: 2, button: 'right' }, "getByTestId('save').dblclick({ button: 'right' })"],
        [{ kind: 'click', locator: save, clickCount: 2 }, "getByTestId('save').click({ clickCount: 2 })"],
        [{ kind: 'click', locator: save, modifiers: ['Shift', 'ControlOrMeta'], position: { x: 4, y: 2.5 }, delay: 20 }, "getByTestId('save').click({ modifiers: ['Shift', 'ControlOrMeta'], position: { x: 4, y: 2.5 }, delay: 20 })"],
        [{ kind: 'hover', locator: save, modifiers: ['Alt'] }, "getByTestId('save').hover({ modifiers: ['Alt'] })"],
        [{ kind: 'check', locator: save, position: { x: 1, y: 1 } }, "getByTestId('save').check({ position: { x: 1, y: 1 } })"],
        [{ kind: 'uncheck', locator: save }, "getByTestId('save').uncheck()"],
      ]
      for (const [command, written] of cases) assert.equal(describeCommand(command), written)
      assert.equal(describePointerOptions({}), '')
    })

    test('the schema takes each option where its action takes it, and refuses it elsewhere and out of its range', () => {
      const accepted: readonly PageCommand[] = [
        { kind: 'click', locator: save, method: 'dblclick', clickCount: 2, button: 'middle', modifiers: ['Meta'], position: { x: 0, y: 0 }, delay: 0 },
        { kind: 'tap', locator: save, modifiers: ['Shift'], position: { x: 1, y: 1 } },
        { kind: 'hover', locator: save, position: { x: 1, y: 1 } },
        { kind: 'check', locator: save, position: { x: 1, y: 1 } },
      ]
      for (const command of accepted) assert.deepEqual(parse(pageCommandSchema, command), { ok: true, value: command })
      const refusedAt = (command: unknown): string[] => {
        const parsed = parse(pageCommandSchema, command)
        return parsed.ok ? [] : parsed.issues.map(({ path }) => path)
      }
      assert.deepEqual(refusedAt({ kind: 'click', locator: save, clickCount: 0 }), ['$.clickCount'])
      assert.deepEqual(refusedAt({ kind: 'click', locator: save, button: 'back' }), ['$.button'])
      assert.deepEqual(refusedAt({ kind: 'click', locator: save, method: 'tripleclick' }), ['$.method'])
      assert.deepEqual(refusedAt({ kind: 'click', locator: save, delay: 1.5 }), ['$.delay'])
      assert.deepEqual(refusedAt({ kind: 'click', locator: save, position: { x: -1, y: 0 } }), ['$.position.x'])
      assert.deepEqual(refusedAt({ kind: 'click', locator: save, position: { x: 1, y: 1, z: 1 } }), ['$.position.z'])
      assert.deepEqual(refusedAt({ kind: 'click', locator: save, modifiers: ['Hyper'] }), ['$.modifiers[0]'])
      assert.deepEqual(refusedAt({ kind: 'tap', locator: save, button: 'left' }), ['$.button'])
      assert.deepEqual(refusedAt({ kind: 'hover', locator: save, clickCount: 2 }), ['$.clickCount'])
      assert.deepEqual(refusedAt({ kind: 'check', locator: save, modifiers: ['Shift'] }), ['$.modifiers'])
    })

    test('the options a check finds wrong beyond their types are named before anything goes', () => {
      assert.equal(pointerOptionsProblem('click', {}), undefined)
      assert.equal(pointerOptionsProblem('click', { clickCount: 4 })?.message, 'click() takes a clickCount from 1 to 3, received 4.')
      assert.equal(pointerOptionsProblem('click', { delay: 10_001 })?.message, 'click() takes a delay from 0 to 10000 milliseconds, received 10001.')
      assert.equal(pointerOptionsProblem('hover', { position: { x: Number.NaN, y: 0 } })?.message, 'hover() takes a position of finite numbers, such as { x: 10, y: 5 }.')
      assert.deepEqual(pointerOptionsProblem('click', { modifiers: ['Alt', 'Alt'] }), { class: 'usage', message: "click() takes each modifier once, received ['Alt', 'Alt'].", details: { inputSent: false } })
    })

    test("a step's record keeps the options the test gave and a double click, and nothing when it gave none", () => {
      assert.equal(pointerRecordOf({}), undefined)
      assert.deepEqual(pointerRecordOf({ method: 'dblclick', clickCount: 2 }), { clickCount: 2, method: 'dblclick' })
      assert.deepEqual(pointerRecordOf({ position: { x: 1, y: 2 }, method: undefined }), { position: { x: 1, y: 2 } })
    })
  })

  describe('the Playwright driver sends each option to its own call', () => {
    test('a double click written so is judged by the call log of a dblclick, and every other pointer call by its own', () => {
      assert.equal(inputActionOf({ action: 'click', options: { clickCount: 2 }, method: 'dblclick' }), 'dblclick')
      assert.equal(inputActionOf({ action: 'click', options: { clickCount: 2 } }), 'click')
      assert.equal(inputActionOf({ action: 'hover', options: {} }), 'hover')
      assert.equal(inputActionOf({ action: 'tap', options: {} }), 'tap')
      assert.deepEqual(inputActionOf({ action: 'click', options: { modifiers: ['Shift'] }, method: 'dblclick' }), { action: 'dblclick', holding: ['Shift'] })
      assert.equal(inputActionOf({ action: 'hover', options: { modifiers: [] } }), 'hover')
    })

    test('the keys a click holds are let through by name, and ControlOrMeta is either', () => {
      assert.deepEqual(heldKeys({}), [])
      assert.deepEqual(heldKeys({ modifiers: ['Shift'] }), ['Shift'])
      assert.deepEqual(heldKeys({ modifiers: ['ControlOrMeta', 'Control', 'Alt'] }), ['Control', 'Meta', 'Alt'])
    })
  })

  describe('on a touch screen the runner sends a click as a tap (R7, lane C2)', () => {
    const driver = playwrightCapabilities('chromium', 'linux')
    const instead = 'On a touch screen a click is a tap: give this target a screen with touch false, or leave the option out.'

    test("a tap keeps the click's point and the keys it holds", () => {
      assert.deepEqual(tapOf({ kind: 'click', locator: save, position: { x: 4, y: 2 }, modifiers: ['Shift'] }), { kind: 'tap', locator: save, position: { x: 4, y: 2 }, modifiers: ['Shift'] })
      assert.deepEqual(toldInput({ runnerLooks: true }, { kind: 'click', locator: save, position: { x: 4, y: 2 } }, true), { kind: 'tap', locator: save, position: { x: 4, y: 2 } })
      assert.deepEqual(toldInput({ runnerLooks: true }, { kind: 'click', locator: save }, true), { kind: 'tap', locator: save })
      assert.equal(tapRefusal(driver, { kind: 'click', locator: save, position: { x: 4, y: 2 }, modifiers: ['Shift'], button: 'left', clickCount: 1 }), undefined)
    })

    test('a click a tap cannot be, of two presses, another button or a delay, is refused by name', () => {
      const cases: readonly [PageCommand & { kind: 'click' }, string, string][] = [
        [{ kind: 'click', locator: save, method: 'dblclick', clickCount: 2 }, 'doubleClick', "send getByTestId('save').dblclick() on a touch screen, where a person taps"],
        [{ kind: 'click', locator: save, clickCount: 3 }, 'doubleClick', "send getByTestId('save').click({ clickCount: 3 }) on a touch screen, where a person taps"],
        [{ kind: 'click', locator: save, button: 'right' }, 'extra.mouseButton', "send getByTestId('save').click({ button: 'right' }) on a touch screen, which has no mouse buttons"],
        [{ kind: 'click', locator: save, delay: 100 }, 'extra.inputDelay', "send getByTestId('save').click({ delay: 100 }) on a touch screen, where a tap is not held"],
      ]
      for (const [command, capability, cannot] of cases) {
        const failure = tapRefusal(driver, command)
        assert.equal(failure?.class, 'unsupported')
        assert.equal(failure?.message, `Not supported: ${capability}\nThe Playwright driver on Chromium cannot ${cannot}.\n${instead}`)
        assert.equal(failure?.details?.['inputSent'], false)
      }
    })
  })

  describe('a report says a pointer step as the test wrote it', () => {
    const stamp = { schemaVersion: 1, runId: 'run-1', sequence: 4, time: '2026-11-30T10:00:00.000Z', elapsedMs: 120, origin: 'parent' } as const
    const scope = { testId: 'tests/board.retest.ts > moves a card', attemptId: 'attempt-1', session: 'page' }
    type Completed = Extract<ActionEvent, { type: 'action.completed' }>
    const event = (fields: Partial<Completed> & Pick<Completed, 'command'>): ActionEvent => ({ type: 'action.completed', ...stamp, ...scope, locator: save, durationMs: 30, ...fields })

    test('a click, a double click, a hover, a tap and a check with options are written out, and a plain click is left to its kind', () => {
      assert.equal(describeWrittenAction(event({ command: 'click' })), undefined)
      assert.equal(describeWrittenAction(event({ command: 'click', pointer: { method: 'dblclick', clickCount: 2 } })), "getByTestId('save').dblclick()")
      assert.equal(describeWrittenAction(event({ command: 'click', pointer: { button: 'right', position: { x: 4, y: 2 } } })), "getByTestId('save').click({ button: 'right', position: { x: 4, y: 2 } })")
      assert.equal(describeWrittenAction(event({ command: 'hover', pointer: { modifiers: ['Shift'] } })), "getByTestId('save').hover({ modifiers: ['Shift'] })")
      assert.equal(describeWrittenAction(event({ command: 'tap', pointer: { position: { x: 1, y: 1 } } })), "getByTestId('save').tap({ position: { x: 1, y: 1 } })")
      assert.equal(describeWrittenAction(event({ command: 'check', pointer: { position: { x: 1, y: 1 } } })), "getByTestId('save').check({ position: { x: 1, y: 1 } })")
      assert.equal(describeWrittenAction(event({ command: 'uncheck' })), "getByTestId('save').uncheck()")
      assert.deepEqual(actionNotes(event({ command: 'click', pointer: { clickCount: 2 } })), [])
    })
  })
})

describe('press keys', () => {
  const field = { by: 'label', text: 'Search' } as const

  test('a key every driver presses is read as before, and needs no capability of its own', () => {
    for (const text of ['Enter', 'a', 'A', 'é', 'Control+A', 'Shift+Tab', 'Meta+Shift+Z', 'Control++', 'PageDown']) {
      const read = readPressKey(text)
      assert.equal(read.ok && !read.key.every, true, text)
      assert.equal(needsEveryKey(text), false, text)
    }
  })

  test("every code of Playwright's US layout, a modifier alone and Shift with a character are keys of the Playwright driver", () => {
    assert.equal(layoutKeys.length, 111)
    for (const text of ['F1', 'F12', 'Insert', 'KeyA', 'Digit1', 'NumpadEnter', 'Backquote', 'ContextMenu', 'MediaPlayPause', 'Shift', 'ControlOrMeta', 'Shift+a', 'Shift+7', 'Shift+?', 'Control+F5', 'ControlOrMeta+KeyS', 'Alt+Shift', 'Shift++']) {
      assert.equal(needsEveryKey(text), true, text)
    }
    assert.deepEqual(readPressKey('Control+Shift+F5'), { ok: true, key: { every: true, written: 'Control+Shift+F5', held: ['Control', 'Shift'] } })
    assert.deepEqual(readPressKey('Meta'), { ok: true, key: { every: true, written: 'Meta', held: [] } })
  })

  test("a key neither takes is refused in parseKey's words, so a misspelt key reads as it always did", () => {
    for (const text of ['Entr', 'F13', 'enter', 'keyA', 'Ctrl+a', 'Shift+Shift', 'Control+ControlOrMeta', 'Shift+é', 'Shift+ ', ' ', '', '\n', 'KeyA+KeyB']) {
      const read = readPressKey(text)
      assert.equal(read.ok, false, JSON.stringify(text))
      if (!read.ok) assert.equal(read.failure.class, 'usage')
    }
    const misspelt = readPressKey('Entr')
    assert.match(misspelt.ok ? '' : misspelt.failure.message, /^press\(\) takes a named key \(Enter, Tab, .* received "Entr"\.$/)
  })

  test('a press needs extra.everyKey for a key only the Playwright driver presses, and extra.inputDelay for a delay', () => {
    assert.deepEqual(commandCapabilities({ kind: 'press', locator: field, key: 'Enter' }), ['press'])
    assert.deepEqual(commandCapabilities({ kind: 'press', key: 'F1' }), ['press', 'extra.everyKey'])
    assert.deepEqual(commandCapabilities({ kind: 'press', locator: field, key: 'Shift+a', delay: 50 }), ['press', 'extra.everyKey', 'extra.inputDelay'])
    assert.deepEqual(commandCapabilities({ kind: 'press', key: 'Tab', delay: 0 }), ['press', 'extra.inputDelay'])
  })

  test('a press with a delay says itself as the test wrote it', () => {
    assert.equal(describeCommand({ kind: 'press', locator: field, key: 'F1', delay: 50 }), "getByLabel('Search').press('F1', { delay: 50 })")
    assert.equal(describeCommand({ kind: 'press', key: 'Insert' }), "page.keyboard.press('Insert')")
  })

  test("text typed on the page's keyboard is named by its length, never by its text, as the step's record names it", () => {
    assert.equal(describeCommand({ kind: 'press', key: 'Sup3r-s3cret!!', typed: 'keys', delay: 200 }), 'page.keyboard.type(text of 14 characters, { delay: 200 })')
    assert.equal(describeCommand({ kind: 'press', key: 'é', typed: 'text' }), 'page.keyboard.insertText(text of 1 character)')
    assert.equal(describeCommand({ kind: 'press', key: 'Shift', stroke: 'down' }), "page.keyboard.down('Shift')")
  })
})

describe('routes and drags', () => {
  test('both processes refuse what no driver takes: a regular expression JavaScript cannot read, a body given twice, a status that is not whole', () => {
    assert.equal(routePatternProblem('/api/tasks', 'page.route'), undefined)
    assert.equal(routePatternProblem('', 'page.unroute'), undefined)
    assert.equal(routePatternProblem({ urlPattern: { protocol: '*', username: '*', password: '*', hostname: '*', port: '*', pathname: '/api/*', search: '*', hash: '*' } }, 'context.route'), undefined)
    assert.match(routePatternProblem({ pattern: '(', flags: '' }, 'page.route') ?? '', /^page\.route\(\) takes a regular expression JavaScript can read: /)
    assert.match(routePatternProblem({ pattern: '(', flags: '' }, 'context.unroute') ?? '', /^context\.unroute\(\) takes a regular expression JavaScript can read: /)
    assert.equal(routeAnswerProblem({ status: 99 }, 'page.route'), undefined)
    assert.equal(routeAnswerProblem({ status: 2.5 }, 'page.route'), 'page.route() takes status as a whole number, such as 404, received 2.5.')
    assert.equal(routeAnswerProblem({ body: 'a', base64: 'YQ==' }, 'page.route'), 'page.route() takes a body as text or as bytes, not both.')
    assert.equal(routeAnswerProblem({ base64: 'not base64!' }, 'context.route'), 'context.route() received bytes for a body that are not base64.')
    assert.equal(routeAnswerProblem({ headers: { 'x total': '1' } }, 'page.route'), "page.route() takes header names made of letters, digits and !#$%&'*+.^_`|~-, received \"x total\".")
    assert.equal(routeAnswerProblem({ headers: { 'x-total': 'a\r\nb' } }, 'page.route'), 'page.route() takes header values without a line break, received one for "x-total".')
    assert.equal(routeAnswerProblem({ contentType: '' }, 'page.route'), "page.route() takes contentType as a header value, such as 'application/json'.")
    assert.equal(routeAnswerProblem({ abort: 'timedout' }, 'page.route'), undefined)
    assert.equal(routeRequestProblem({ kind: 'remove', pattern: '' }), undefined)
    assert.equal(routeRequestProblem({ kind: 'removeAll', scope: 'context' }), undefined)
  })

  test('a change to the routes is written as the test wrote the call, and a URL pattern by its parts that are not *', () => {
    const urlPattern = { protocol: 'https', username: '*', password: '*', hostname: 'example.com', port: '', pathname: '/books/:id', search: '*', hash: '*' }
    assert.equal(describeRoutePattern({ urlPattern }), "new URLPattern({ protocol: 'https', hostname: 'example.com', port: '', pathname: '/books/:id' })")
    assert.equal(describeRouteRequest({ kind: 'add', pattern: '/api/tasks', answer: {}, scope: 'context' }), "context.route('/api/tasks')")
    assert.equal(describeRouteRequest({ kind: 'remove', pattern: { pattern: 'tasks$', flags: 'i' } }), 'page.unroute(/tasks$/i)')
    assert.equal(describeRouteRequest({ kind: 'removeAll', scope: 'context' }), 'context.unrouteAll()')
    assert.equal(samePattern({ urlPattern }, { urlPattern: { ...urlPattern } }), true)
    assert.equal(samePattern({ urlPattern }, { urlPattern: { ...urlPattern, pathname: '/books' } }), false)
    assert.equal(samePattern({ urlPattern }, '/books/:id'), false)
  })

  test('unroute takes away the routes of the same pattern only: the same glob, or the same source and flags', () => {
    assert.equal(samePattern('**/api/tasks', '**/api/tasks'), true)
    assert.equal(samePattern('**/api/tasks', '**/api/tasks*'), false)
    assert.equal(samePattern({ pattern: 'a', flags: 'g' }, { pattern: 'a', flags: 'g' }), true)
    assert.equal(samePattern({ pattern: 'a', flags: 'g' }, { pattern: 'a', flags: '' }), false)
    assert.equal(samePattern('a', { pattern: 'a', flags: '' }), false)
  })

  test('a route is written as the test wrote it, and its answer by status, type and size, never its body', () => {
    assert.equal(describeRoutePattern('**/api/tasks'), "'**/api/tasks'")
    assert.equal(describeRoutePattern({ pattern: '\\/api\\/tasks\\/\\d+$', flags: '' }), '/\\/api\\/tasks\\/\\d+$/')
    assert.deepEqual(summarizeRouteAnswer({ contentType: 'application/json', headers: { 'x-total': '3' }, body: 'héllo' }), { status: 200, contentType: 'application/json', headers: ['x-total'], bodyBytes: 6 })
    assert.deepEqual(summarizeRouteAnswer({ status: 204, base64: 'AAEC' }), { status: 204, bodyBytes: 3 })
    assert.deepEqual(summarizeRouteAnswer({ abort: 'namenotresolved' }), { abort: 'namenotresolved' })
    assert.equal(describeRouteSummary({ status: 404, bodyBytes: 1 }), '404, 1 byte')
    assert.equal(describeRouteSummary({ abort: 'failed' }), 'refuses requests as failed')
    assert.equal(describeRouteChange({ operation: 'add', pattern: "'**/api/tasks'", answer: { status: 200, contentType: 'application/json', bodyBytes: 21 } }), "page.route('**/api/tasks') answers 200, application/json, 21 bytes")
    assert.equal(describeRouteChange({ operation: 'add', pattern: "'**/api/slow'", answer: { abort: 'connectionrefused' } }), "page.route('**/api/slow') refuses requests as connectionrefused")
    assert.equal(describeRouteChange({ operation: 'remove', pattern: "'**/api/tasks'", removed: 2 }), "page.unroute('**/api/tasks') removed 2 routes")
    assert.equal(describeRouteChange({ operation: 'answer', pattern: "'**/api/tasks'", url: 'http://127.0.0.1:4173/api/tasks' }), "page.route('**/api/tasks') could not answer http://127.0.0.1:4173/api/tasks, which Retest failed")
    assert.equal(describeRouteChange({ operation: 'add', pattern: "'/terms'", scope: 'context', answer: { status: 200, bodyBytes: 3 } }), "context.route('/terms') answers 200, 3 bytes")
    assert.equal(describeRouteChange({ operation: 'removeAll', pattern: '', scope: 'context', removed: 1 }), 'context.unrouteAll() removed 1 route')
    assert.equal(describeRouteChange({ operation: 'removeAll', pattern: '', removed: 0 }), 'page.unrouteAll() removed 0 routes')
  })

  test('a drag is written as the test wrote it, with its steps only when given, and names its target among its locators', () => {
    const source = { by: 'text', text: 'Write release notes' } as const
    const target = { by: 'testId', value: 'done-column' } as const
    assert.equal(describeCommand({ kind: 'dragTo', locator: source, target }), "getByText('Write release notes').dragTo(getByTestId('done-column'))")
    assert.equal(describeCommand({ kind: 'dragTo', locator: source, target, steps: 10 }), "getByText('Write release notes').dragTo(getByTestId('done-column'), { steps: 10 })")
    assert.equal(describeDragArguments({ target }), "getByTestId('done-column')")
    assert.deepEqual(commandLocators({ kind: 'dragTo', locator: source, target }), [source, target])
  })

  test('steps are a whole number from 1 to 100, read with the timeout every action takes', () => {
    assert.equal(dragProblem({}), undefined)
    assert.equal(dragProblem({ steps: 100 }), undefined)
    assert.deepEqual(dragProblem({ steps: 0 }), { class: 'usage', message: 'dragTo() takes steps as a whole number from 1 to 100, received 0.', details: { inputSent: false } })
    assert.equal(dragProblem({ steps: 2.5 })?.message, 'dragTo() takes steps as a whole number from 1 to 100, received 2.5.')
    assert.deepEqual(readDragOptions({ steps: 10, timeout: 2000 }), { ok: true, steps: { steps: 10 }, call: { timeout: 2000 } })
    assert.deepEqual(readDragOptions(undefined), { ok: true, steps: {}, call: undefined })
    assert.deepEqual(readDragOptions({ steps: '10' }), { ok: false, problem: "dragTo() takes steps as a whole number from 1 to 100, received '10'." })
    assert.deepEqual(readDragOptions({ delay: 10 }), { ok: false, problem: 'Unknown dragTo() option "delay". Its options are steps and timeout.' })
    assert.deepEqual(readDragOptions({ force: true }), {
      ok: false,
      problem: 'Refused: R7 real-input\ndragTo() has no force option: Retest acts only on an element a person could reach.\nWait for the element with expect(), or close what covers it first.',
      rule: 'R7',
    })
    assert.deepEqual(readDragOptions('fast'), { ok: false, problem: "dragTo() takes options such as { steps: 10, timeout: 2000 }, received 'fast'." })
  })

  test('a secret is hidden where a regular expression writes it, its special characters and its slashes escaped', () => {
    const redactor = new Redactor()
    redactor.learn('token', 'tok.en$7/q')
    assert.equal(redactor.redact('/never\\/tok\\.en\\$7\\/q$/'), '/never\\/{{token}}$/')
    assert.equal(redactor.redact('tok\\.en\\$7/q'), '{{token}}')
  })

  test('a route answers a document when its content type names HTML or XML, or names none', () => {
    assert.equal(answersDocument({ body: '<p>x</p>' }), true)
    assert.equal(answersDocument({ contentType: 'text/html; charset=utf-8', body: '' }), true)
    assert.equal(answersDocument({ headers: { 'Content-Type': 'image/svg+xml' }, body: '<svg/>' }), true)
    assert.equal(answersDocument({ contentType: 'application/xhtml+xml', body: '' }), true)
    assert.equal(answersDocument({ contentType: 'application/json', body: '{}' }), false)
    assert.equal(answersDocument({ headers: { 'content-type': 'text/javascript' }, body: '' }), false)
    assert.equal(answersDocument({ contentType: 'image/png', base64: '' }), false)
  })

  test("a document a service worker answered after a secret fails under R1 with the fill's way forward", () => {
    const failure = workerAfterSecret({ address: 'http://127.0.0.1:4173/help', secret: 'password' })
    assert.equal(failure.class, 'not_actionable')
    assert.deepEqual(failure.details, { check: 'made-up-after-secret', url: 'http://127.0.0.1:4173/help', secret: 'password', reader: 'service-worker', rule: 'R1' })
    assert.deepEqual(failure.message.split('\n'), [
      'Refused: R1 secret-stays-out',
      "A service worker answered http://127.0.0.1:4173/help after {{password}} was typed into a page whose fields a document there could read. A route of this test may have filled the worker's cache, so Retest cannot tell whether a made-up response served it.",
      "Type the secret in a test with no route, or give this target serviceWorkers: 'block'.",
    ])
  })
})

describe('selectOption', () => {
  const file = 'tests/unit/actions-input-unit.test.ts'
  const country = { by: 'label', text: 'Country' } as const

  describe('the forms selectOption reads', () => {
    test("a string, an object of value, label and index, and a list of them, as Playwright's selectOption takes them", () => {
      assert.deepEqual(readSelectOptionArgument('ca'), { ok: true, value: { choices: [{ text: 'ca' }] } })
      assert.deepEqual(readSelectOptionArgument({ label: 'Canada' }), { ok: true, value: { choices: [{ label: 'Canada' }] } })
      assert.deepEqual(readSelectOptionArgument({ index: 2, value: 'ca', label: undefined }), { ok: true, value: { choices: [{ value: 'ca', index: 2 }] } })
      assert.deepEqual(readSelectOptionArgument({ label: 'Canada', value: 'ca', index: 1 }), { ok: true, value: { choices: [{ label: 'Canada', value: 'ca', index: 1 }] } })
      assert.deepEqual(readSelectOptionArgument([{ index: 0 }, 'Olives']), { ok: true, value: { choices: [{ index: 0 }, { text: 'Olives' }], multiple: true } })
    })

    test('anything else is refused, naming what it takes', () => {
      for (const argument of [null, undefined, 3, {}, { index: -1 }, { index: 1.5 }, { label: 3 }, { name: 'Canada' }, ['Red', 7]]) {
        const read = readSelectOptionArgument(argument)
        assert.equal(read.ok, false, JSON.stringify(argument))
        if (!read.ok) assert.match(read.failure.message, /^selectOption\(\) takes an option's value or label, such as 'ca', an object of value, label and index/)
      }
      const empty = readSelectOptionArgument([])
      assert.equal(empty.ok ? '' : empty.failure.message, 'selectOption() needs at least one option, received an empty list.')
    })
  })

  describe('what selectOption sends and resolves with', () => {
    test('it sends a select by its forms, and resolves with the values the page answered', async () => {
      const answered = pageWithText('Release checklist')
      const { runPage, sent } = inProcessRun(file, (command) => (command.kind === 'select' ? { ok: true, kind: 'select', changed: true, values: ['ca', 'mx'] } : answered(command, '')))
      let chosen: readonly string[] = []
      const verdict = await runPage(async ({ page }) => {
        chosen = await page.getByLabel('Country').selectOption([{ label: 'Canada' }, 'mx'], { timeout: 2000 })
        expect(1).toBe(1)
      })
      assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
      assert.deepEqual(chosen, ['ca', 'mx'])
      assert.deepEqual(sent.map(({ command }) => command), [{ kind: 'select', locator: country, choices: [{ label: 'Canada' }, { text: 'mx' }], multiple: true, method: 'selectOption' }])
    })

    test('force, trial and noWaitAfter are refused by name, and nothing is sent', async () => {
      for (const [option, start] of [['force', 'Refused: R7 real-input\nselectOption() has no force option'], ['noWaitAfter', 'selectOption() takes no noWaitAfter option']] as const) {
        const { runPage, commands } = inProcessRun(file, pageWithText('x'))
        const verdict = await runPage(({ page }) => callLoosely(page.getByLabel('Country'), 'selectOption', ['ca', { [option]: true }]))
        assert.deepEqual(commands, [])
        assert.ok(verdict.failure?.message.startsWith(start), verdict.failure?.message)
      }
    })
  })

  describe('the protocol carries the forms as data', () => {
    test('a selectOption names its options as the test wrote them, and select() keeps its own', () => {
      assert.equal(describeCommand({ kind: 'select', locator: country, choices: [{ text: 'ca' }], method: 'selectOption' }), "getByLabel('Country').selectOption('ca')")
      assert.equal(describeCommand({ kind: 'select', locator: country, choices: [{ label: 'Canada' }], method: 'selectOption' }), "getByLabel('Country').selectOption({ label: 'Canada' })")
      assert.equal(describeCommand({ kind: 'select', locator: country, choices: [{ index: 2 }, { value: 'mx', index: 3 }], multiple: true, method: 'selectOption' }), "getByLabel('Country').selectOption([{ index: 2 }, { value: 'mx', index: 3 }])")
      assert.equal(describeCommand({ kind: 'select', locator: country, choices: [{ label: 'Canada' }] }), "getByLabel('Country').select('Canada')")
    })

    test('the schema takes each form, and select() without the method takes only a label or a value', () => {
      for (const choices of [[{ text: 'ca' }], [{ index: 0 }], [{ label: 'Canada', value: 'ca', index: 1 }], [{ value: 'ca', index: 1 }]]) {
        const command = { kind: 'select', locator: country, choices, method: 'selectOption' }
        assert.deepEqual(parse(pageCommandSchema, command), { ok: true, value: command }, JSON.stringify(choices))
      }
      assert.equal(parse(pageCommandSchema, { kind: 'select', locator: country, choices: [{ index: -1 }], method: 'selectOption' }).ok, false)
      assert.equal(parse(pageCommandSchema, { kind: 'select', locator: country, choices: [{ text: 'a', label: 'b' }], method: 'selectOption' }).ok, false)
      assert.deepEqual(selectCommandProblem({ choices: [{ index: 1 }] }), { class: 'usage', message: "select() takes an option's label or { value }. Name an option by its index, or by several keys, with selectOption()." })
      assert.equal(selectCommandProblem({ choices: [{ index: 1 }], method: 'selectOption' }), undefined)
      assert.deepEqual([{ label: 'a' }, { value: 'a' }, { text: 'a' }, { index: 0 }, { label: 'a', value: 'b' }].map(onlySelectOption), [false, false, true, true, true])
    })

    test('a selectOption needs extra.selectOptionForms, which only the Playwright driver declares', () => {
      assert.deepEqual(commandCapabilities({ kind: 'select', locator: country, choices: [{ label: 'Canada' }] }), ['selectOption'])
      assert.deepEqual(commandCapabilities({ kind: 'select', locator: country, choices: [{ label: 'Canada' }], method: 'selectOption' }), ['selectOption', 'extra.selectOptionForms'])
    })
  })
})

describe('setChecked', () => {
  const file = 'tests/unit/actions-input-unit.test.ts'
  const box = { by: 'label', text: 'Newsletter' } as const

  test('sends a check for true and an uncheck for false, saying setChecked, with the position check takes', async () => {
    const { runPage, sent } = inProcessRun(file, pageWithText('x'))
    const verdict = await runPage(async ({ page }) => {
      await page.getByLabel('Newsletter').setChecked(true)
      await page.getByLabel('Newsletter').setChecked(false, { position: { x: 2, y: 3 }, timeout: 500 })
      expect(1).toBe(1)
    })
    assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
    assert.deepEqual(sent.map(({ command }) => command), [
      { kind: 'check', locator: box, method: 'setChecked' },
      { kind: 'uncheck', locator: box, position: { x: 2, y: 3 }, method: 'setChecked' },
    ])
  })

  test('anything but true or false, and an option check does not take, is refused at the call', async () => {
    for (const [args, message] of [
      [['yes'], "setChecked() takes true or false, received 'yes'."],
      [[true, { modifiers: ['Shift'] }], 'Unknown setChecked() option "modifiers". Its options are position and timeout.'],
    ] as const) {
      const { runPage, commands } = inProcessRun(file, pageWithText('x'))
      const verdict = await runPage(({ page }) => callLoosely(page.getByLabel('Newsletter'), 'setChecked', args))
      assert.deepEqual(commands, [])
      assert.equal(verdict.failure?.message, message)
    }
  })

  test('names itself as the test wrote it, and needs extra.setChecked, which only the Playwright driver declares', () => {
    assert.equal(describeCommand({ kind: 'check', locator: box, method: 'setChecked' }), "getByLabel('Newsletter').setChecked(true)")
    assert.equal(describeCommand({ kind: 'uncheck', locator: box, position: { x: 2, y: 3 }, method: 'setChecked' }), "getByLabel('Newsletter').setChecked(false, { position: { x: 2, y: 3 } })")
    assert.equal(describeCommand({ kind: 'check', locator: box }), "getByLabel('Newsletter').check()")
    assert.deepEqual(commandCapabilities({ kind: 'uncheck', locator: box, method: 'setChecked' }), ['check', 'extra.setChecked'])
    assert.ok(playwrightCapabilities('webkit', 'linux').capabilities.has('extra.setChecked'))
    assert.equal(parse(pageCommandSchema, { kind: 'check', locator: box, method: 'setChecked' }).ok, true)
    assert.equal(parse(pageCommandSchema, { kind: 'check', locator: box, method: 'set' }).ok, false)
  })

  test("Retest's own drivers refuse it by name before the page sees it, and the record says setChecked", async () => {
    const run = await scriptedTest()
    const refused = await run.command(1, { kind: 'check', locator: { by: 'testId', value: 'remember-me' }, method: 'setChecked' })
    await run.finish()
    assert.deepEqual(refused.ok ? undefined : [refused.failure.class, refused.failure.details?.['capability'], refused.failure.message.split('\n')[1]], [
      'unsupported',
      'extra.setChecked',
      'The fake browser cannot tick or untick with setChecked().',
    ])
    assert.deepEqual(run.page.ticked, [])
  })
})

describe('wait before read', () => {
  test('a capped retry pause rechecks its own clock after an early timer', async (t) => {
    const clock = earlyClock(t)
    clock.spend(119.5)
    const deadline = new Deadline(120, { startedAt: 0 })
    await clock.run(waitBeforeRead(deadline, 100))
    assert.ok(clock.now() >= 120 && clock.now() < 121)
  })

  test('the largest rounded-up deadline wait does not overflow into a one-millisecond timer', async (t) => {
    const clock = earlyClock(t)
    clock.spend(1.01)
    const deadline = new Deadline(maxTimeout)
    let done = false
    const stop = new AbortController()
    const waiting = waitUntilDeadline(deadline, stop.signal).then(() => { done = true })
    void waiting.catch(() => undefined)
    try {
      t.mock.timers.tick(1)
      await nextTurn()
      assert.equal(done, false)
      clock.spend(maxTimeout)
      t.mock.timers.tick(maxTimeout)
      await clock.run(waiting)
      assert.equal(done, true)
    } finally {
      stop.abort('test finished')
    }
  })

  test('cancellation ends a capped pause before a final read can be sent', async (t) => {
    const clock = earlyClock(t)
    const stop = new AbortController()
    setTimeout(() => stop.abort('stopped'), 1)
    await assert.rejects(clock.run(waitBeforeRead(new Deadline(120), 200, stop.signal)), { name: 'AbortError' })
    assert.ok(clock.now() < 120)
  })
})
