import type { AppPage } from '../../src/api/app-page.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import type { ChildMessage } from '../../src/protocol/messages.ts'
import type { InProcessRun } from '../support/api/in-process-run.ts'
import assert from 'node:assert/strict'
import { describe, test as check } from 'node:test'
import { expect } from '../../src/index.ts'
import { inProcessRun, pageWithText } from '../support/api/in-process-run.ts'

// The test's process side of lane D4: `page.waitForEvent()` set up before its action (C-032), and routes of the page and
// of its browser context in every pattern form (C-041, C-042). What the parent and the Playwright driver do with them is
// proven in tests/unit/event-waits-routes.test.ts and the integration files driver-playwright-event-waits and
// driver-playwright-context-routes. Every message the process sends here is read against the wire schema first.

const file = 'tests/unit/api-wait-for-event.test.ts'
const page = pageWithText('Deleted')

// Answers what the test's process asks of the parent besides commands, in order, until the test ends.
function asParent(harness: InProcessRun, answer: (message: ChildMessage) => void): () => void {
  let seen = 0
  let running = true
  const tick = (): void => {
    for (let message = harness.messages[seen]; message !== undefined; message = harness.messages[seen]) {
      seen += 1
      answer(message)
    }
    if (running) setImmediate(tick)
  }
  setImmediate(tick)
  return () => {
    running = false
  }
}

describe('page.waitForEvent()', () => {
  check("a dialog's wait is armed before the click, holds no app, and its answer waits for the click to end", async () => {
    const released = Promise.withResolvers<void>()
    const order: string[] = []
    const harness = inProcessRun(file, async (command, app): Promise<CommandResult> => {
      order.push(command.kind)
      if (command.kind === 'click') {
        await released.promise
        return { ok: true, kind: 'click' }
      }
      const answered = await page(command, app)
      assert.ok(answered !== undefined)
      return answered
    })
    const stop = asParent(harness, (message) => {
      if (message.type !== 'dialog') return
      order.push(`dialog ${message.request.kind}`)
      if (message.request.kind === 'wait') {
        assert.deepEqual(message.request, { kind: 'wait', waitForEvent: true })
        harness.run.resolveDialog(message.id, { kind: 'armed' })
        harness.run.resolveDialog(message.id, { kind: 'opened', dialog: { id: 'dialog-1', type: 'confirm', message: 'Delete it?', defaultValue: '' } })
        return
      }
      harness.run.resolveDialog(message.id, { kind: 'answered' })
      released.resolve()
    })
    let accepted = false
    const verdict = await harness.runPage(async ({ page: app }) => {
      const shown = app.waitForEvent('dialog')
      const deleting = app.getByRole('button', { name: 'Delete' }).click()
      const dialog = await shown
      assert.equal(dialog.message, 'Delete it?')
      await dialog.accept()
      accepted = true
      await deleting
      await expect(app.getByTestId('status')).toHaveText('Deleted')
    })
    stop()
    assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
    assert.equal(accepted, true)
    assert.deepEqual(order, ['dialog wait', 'click', 'dialog answer', 'observe'], 'the wait went before the click, and the click was no second command')
  })

  check('a wait nothing awaited fails as not_awaited, naming the call', async () => {
    const harness = inProcessRun(file, page)
    const stop = asParent(harness, (message) => {
      if (message.type === 'popup' && message.request.kind === 'wait') harness.run.resolvePopup(message.id, { kind: 'armed' })
    })
    const verdict = await harness.runPage(async ({ page: app }) => {
      void app.waitForEvent('popup')
      await expect(app.getByTestId('status')).toHaveText('Deleted')
    })
    stop()
    assert.equal(verdict.failure?.class, 'not_awaited')
    assert.match(verdict.failure?.message ?? '', /^Refused: R2 must-check\npage\.waitForEvent\('popup'\) on line \d+ was never awaited\.\nAdd await before it\.$/)
  })

  check('a popup is a page of its own, by the name the parent gave it', async () => {
    const harness = inProcessRun(file, page)
    const stop = asParent(harness, (message) => {
      if (message.type !== 'popup' || message.request.kind !== 'wait') return
      assert.equal(message.request.waitForEvent, true)
      harness.run.resolvePopup(message.id, { kind: 'armed' })
      harness.run.resolvePopup(message.id, { kind: 'opened', popup: { app: 'page/popup-1' } })
    })
    const verdict = await harness.runPage(async ({ page: app }) => {
      const opened = app.waitForEvent('popup')
      await app.getByRole('link', { name: 'Terms' }).click()
      const terms = await opened
      await expect(terms.getByTestId('status')).toHaveText('Deleted')
    })
    stop()
    assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
    assert.deepEqual(harness.sent.map(({ app, command }) => `${app} ${command.kind}`), ['page click', 'page/popup-1 observe'])
  })

  check("a file picker's and a download's wait go before the action, with no action of their own", async () => {
    const harness = inProcessRun(file, page)
    const stop = asParent(harness, (message) => {
      if (message.type !== 'files') return
      if (message.request.kind === 'chooser') harness.run.resolveFiles(message.id, { ok: true, kind: 'chooser', chooser: 'chooser-1', multiple: false })
      if (message.request.kind === 'download') harness.run.resolveFiles(message.id, { ok: true, kind: 'download', download: 'download-1', suggestedFilename: 'tasks.csv' })
    })
    const verdict = await harness.runPage(async ({ page: app }) => {
      const picking = app.waitForEvent('filechooser', { timeout: 1000 })
      await app.getByRole('button', { name: 'Upload' }).click()
      assert.equal((await picking).multiple, false)
      const downloading = app.waitForEvent('download')
      await app.getByRole('link', { name: 'Export' }).click()
      assert.equal((await downloading).suggestedFilename, 'tasks.csv')
      await expect(app.getByTestId('status')).toHaveText('Deleted')
    })
    stop()
    assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
    const files = harness.messages.flatMap((message) => (message.type === 'files' ? [message.request] : []))
    assert.deepEqual(files, [
      { kind: 'chooser', app: 'page', waitForEvent: true },
      { kind: 'download', app: 'page', waitForEvent: true },
    ])
  })

  check('an event Retest does not hand over is refused by name, and so is a predicate', async () => {
    const outcomes: unknown[] = []
    for (const call of [
      (app: AppPage) => Reflect.apply(app.waitForEvent, app, ['request']),
      (app: AppPage) => Reflect.apply(app.waitForEvent, app, ['dialog', () => true]),
      (app: AppPage) => Reflect.apply(app.waitForEvent, app, ['popup', { predicate: () => true, timeout: 1000 }]),
      (app: AppPage) => Reflect.apply(app.waitForEvent, app, ['download', { wait: true }]),
      (app: AppPage) => Reflect.apply(app.on, app, ['dialog', () => undefined]),
    ]) {
      const harness = inProcessRun(file, page)
      const verdict = await harness.runPage(({ page: app }) => {
        call(app)
      })
      outcomes.push({ class: verdict.failure?.class, message: verdict.failure?.message, rule: verdict.failure?.details?.['rule'] })
      assert.equal(harness.messages.filter((message) => message.type !== 'event').length, 0, 'nothing reached the parent')
    }
    assert.deepEqual(outcomes, [
      { class: 'unsupported', message: "page.waitForEvent(\"request\") is not in Retest, which waits for 'dialog', 'popup', 'filechooser' and 'download'. Raw Playwright access has the page's other events: give the test { raw: true } and call page.raw().", rule: undefined },
      { class: 'usage', message: 'Refused: R6 runner-judges\npage.waitForEvent() takes no predicate. Retest hands over the next dialog the page opens, and only a check on the page decides the test.\nWait for it as it is, then check what the page shows with expect(). Raw Playwright access has a predicate: give the test { raw: true } and call page.raw().', rule: 'R6' },
      { class: 'usage', message: 'Refused: R6 runner-judges\npage.waitForEvent() takes no predicate. Retest hands over the next page the page opens, and only a check on the page decides the test.\nWait for it as it is, then check what the page shows with expect(). Raw Playwright access has a predicate: give the test { raw: true } and call page.raw().', rule: 'R6' },
      { class: 'usage', message: 'Unknown waitForEvent() option "wait". Its only option is timeout.', rule: undefined },
      { class: 'unsupported', message: "Refused: R8 nothing-unasked\npage.on() is refused, since a listener in the test's process could answer a dialog or a file picker with no failure.\nWait for one event with page.waitForEvent() instead. Raw Playwright access has page.on(): give the test { raw: true } and call page.raw().", rule: 'R8' },
    ])
  })
})

describe('routes of the page and of its browser context', () => {
  check('a relative glob, a URLPattern by its parts, a context route and unrouteAll cross to the parent as data', async () => {
    const harness = inProcessRun(file, page)
    const stop = asParent(harness, (message) => {
      if (message.type !== 'route') return
      harness.run.resolveRoute(message.id, message.request.kind === 'add' ? { ok: true, kind: 'added' } : { ok: true, kind: 'removed', removed: 1 })
    })
    const verdict = await harness.runPage(async ({ page: app }) => {
      await app.route('/api/tasks', { body: '[]' })
      await app.route(new URLPattern({ pathname: '/api/tasks/:id' }), { status: 404 })
      await app.context().route('**/terms', { contentType: 'text/html', body: '<h1>Terms</h1>' })
      await app.context().unroute('**/terms')
      await app.context().unrouteAll({ behavior: 'ignoreErrors' })
      await app.unrouteAll()
      await expect(app.getByTestId('status')).toHaveText('Deleted')
    })
    stop()
    assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
    const requests = harness.messages.flatMap((message) => (message.type === 'route' ? [message.request] : []))
    assert.deepEqual(requests, [
      { kind: 'add', pattern: '/api/tasks', answer: { body: '[]' } },
      {
        kind: 'add',
        pattern: { urlPattern: { protocol: '*', username: '*', password: '*', hostname: '*', port: '*', pathname: '/api/tasks/:id', search: '*', hash: '*' } },
        answer: { status: 404 },
      },
      { kind: 'add', pattern: '**/terms', answer: { contentType: 'text/html', body: '<h1>Terms</h1>' }, scope: 'context' },
      { kind: 'remove', pattern: '**/terms', scope: 'context' },
      { kind: 'removeAll', scope: 'context' },
      { kind: 'removeAll' },
    ])
  })

  check('what no driver takes is refused in the test process, under the call the test made', async () => {
    const outcomes: unknown[] = []
    for (const call of [
      (app: AppPage) => Reflect.apply(app.context().route, app.context(), ['**/api', { status: 2.5 }]),
      (app: AppPage) => Reflect.apply(app.unrouteAll, app, [{ behavior: 'later' }]),
      (app: AppPage) => Reflect.apply(app.route, app, [42, { body: '' }]),
    ]) {
      const harness = inProcessRun(file, page)
      const verdict = await harness.runPage(({ page: app }) => {
        void call(app)
      })
      outcomes.push(verdict.failure?.message)
    }
    assert.deepEqual(outcomes, [
      'context.route() takes status as a whole number, such as 404, received 2.5.',
      "page.unrouteAll() takes behavior as 'wait', 'ignoreErrors' or 'default', received 'later'.",
      "page.route() takes a glob such as '**/api/tasks' or '/api/tasks', a RegExp or a URLPattern, received 42.",
    ])
  })
})
