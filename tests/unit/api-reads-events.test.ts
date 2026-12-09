import type { AppPage } from '../../src/api/app-page.ts'
import type { CommandResult, PageCommand } from '../../src/protocol/commands.ts'
import type { ChildMessage } from '../../src/protocol/messages.ts'
import type { InProcessRun, Responder } from '../support/api/in-process-run.ts'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { describe, test as check } from 'node:test'
import { pathToFileURL } from 'node:url'
import { failureFrom, fromEarlierTest, RetestError } from '../../src/api/failure.ts'
import { callerLocation, describeLine, errorLocation } from '../../src/api/source-location.ts'
import { expect } from '../../src/index.ts'
import { failure } from '../../src/protocol/failures.ts'
import { relativePosixPath } from '../../src/shared/posix-path.ts'
import { inProcessRun, pageWithText } from '../support/api/in-process-run.ts'
import { observationOf } from '../support/observation.ts'
import { rootDir } from '../support/run-harness.ts'

const file = 'tests/unit/api-reads-events.test.ts'

type Read = Extract<ChildMessage, { type: 'read' }>
type Command = Extract<ChildMessage, { type: 'command' }>

function readsOf(messages: readonly ChildMessage[]): Read[] {
  return messages.flatMap((message) => (message.type === 'read' ? [message] : []))
}

function commandsOf(messages: readonly ChildMessage[]): Command[] {
  return messages.flatMap((message) => (message.type === 'command' ? [message] : []))
}

// A page whose one element gives each fact a read asks for, and whose every other command passes.
function pageWithFacts(): Responder {
  const plain = pageWithText('Saved')
  return (command: PageCommand, app: string): CommandResult | Promise<CommandResult> | undefined => {
    if (command.kind !== 'observe' || command.facts === undefined) return plain(command, app)
    const facts = { ...(command.facts.textContent === true ? { textContent: 'Saved ' } : {}), ...(command.facts.attribute === undefined ? {} : { attribute: '/docs' }), ...(command.facts.texts === true ? { texts: ['Saved'] } : {}) }
    return { ok: true, kind: 'observe', observation: { ...observationOf([{ text: 'Saved', visible: true }]), facts } }
  }
}

describe('page.url() and page.title()', () => {
  check('page.url() gives the whole address at once, as the parent last told it, and sends nothing', async () => {
    const { runPage, run, messages } = inProcessRun('a.retest.ts', pageWithText('Saved'), { addresses: { page: 'http://127.0.0.1:4173/tasks?tab=2#top' } })
    const read: string[] = []
    const verdict = await runPage(({ page }) => {
      read.push(page.url())
      run.notePageAddress('page', 'http://127.0.0.1:4173/next?q={{query}}')
      read.push(page.url())
    })
    assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
    assert.deepEqual(read, ['http://127.0.0.1:4173/tasks?tab=2#top', 'http://127.0.0.1:4173/next?q={{query}}'])
    assert.deepEqual(commandsOf(messages), [])
  })

  check("on a page that tells no address, as a native app's, page.url() is refused by name, and nothing is sent", async () => {
    const { runPage, commands } = inProcessRun('a.retest.ts', pageWithText('Saved'))
    const verdict = await runPage(({ page }) => {
      page.url()
    })
    assert.equal(verdict.failure?.class, 'unsupported')
    assert.equal(verdict.failure?.message, "page.url() reads a web page's address, and this app's page has none.")
    assert.deepEqual(commands, [])
  })

  check('page.title() gives the whole title, however long', async () => {
    const long = `Report ${'x'.repeat(400)}`
    const { runPage } = inProcessRun('a.retest.ts', (command) => (command.kind === 'observePage' ? { ok: true, kind: 'observePage', observation: { url: 'http://127.0.0.1:4173/', title: long } } : undefined), { addresses: { page: 'http://127.0.0.1:4173/' } })
    let read = ''
    await runPage(async ({ page }) => {
      read = await page.title()
    })
    assert.equal(read, long)
  })
})

describe('the options of a navigation', () => {
  check("goto carries waitUntil and referer, a load state of load is the default and goes as none, and the time stays the call's own", async () => {
    const { runPage, messages } = inProcessRun('a.retest.ts', pageWithText('Saved'))
    const verdict = await runPage(async ({ page }) => {
      await page.goto('/tasks', { waitUntil: 'networkidle', referer: 'https://example.com/', timeout: 2000 })
      await page.goto('/tasks', { waitUntil: 'load' })
      await page.reload({ waitUntil: 'commit' })
      await page.goBack()
    })
    assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
    const sent = commandsOf(messages)
    assert.deepEqual(
      sent.map((message) => message.command),
      [{ kind: 'goto', url: '/tasks', waitUntil: 'networkidle', referer: 'https://example.com/' }, { kind: 'goto', url: '/tasks' }, { kind: 'reload', waitUntil: 'commit' }, { kind: 'goBack' }],
    )
    assert.equal(sent[0]?.callTimeoutMs, 2000)
  })

  check('a referer on reload and a load state Playwright does not name are refused as usage, and nothing is sent', async () => {
    const cases: [(page: AppPage) => unknown, RegExp][] = [
      [(page) => page.reload({ referer: 'https://example.com/' }), /^reload\(\) has no option "referer": Playwright takes it on goto\(\) alone\./],
      [(page) => page.reload({ waitUntil: 'idle' }), /^reload\(\) takes waitUntil as 'commit', 'domcontentloaded', 'load' or 'networkidle', received 'idle'\./],
    ]
    for (const [use, words] of cases) {
      const { runPage, messages } = inProcessRun('a.retest.ts', pageWithText('Saved'))
      const verdict = await runPage(({ page }) => use(page))
      assert.equal(verdict.failure?.class, 'usage')
      assert.match(verdict.failure?.message ?? '', words)
      assert.deepEqual(commandsOf(messages), [])
    }
  })
})

describe('the reads and waits of an element and of the page', () => {
  check('each read crosses to the parent as data, and gives the value alone', async () => {
    const { runPage, messages } = inProcessRun('a.retest.ts', pageWithFacts())
    const read: unknown[] = []
    const verdict = await runPage(async ({ page }) => {
      const status = page.getByTestId('status')
      read.push(await status.textContent(), await status.getAttribute('href', { timeout: 200 }), await status.count(), await status.isVisible(), await status.allTextContents())
      const all = await status.all()
      read.push(all.length)
    })
    assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
    assert.deepEqual(read, ['Saved ', '/docs', 1, true, ['Saved'], 1])
    const reads = readsOf(messages)
    assert.deepEqual(
      reads.map((message) => message.request),
      [
        { kind: 'element', locator: { by: 'testId', value: 'status' }, read: { method: 'textContent' } },
        { kind: 'element', locator: { by: 'testId', value: 'status' }, read: { method: 'getAttribute', name: 'href' } },
        { kind: 'element', locator: { by: 'testId', value: 'status' }, read: { method: 'count' } },
        { kind: 'element', locator: { by: 'testId', value: 'status' }, read: { method: 'isVisible' } },
        { kind: 'element', locator: { by: 'testId', value: 'status' }, read: { method: 'allTextContents' } },
        { kind: 'element', locator: { by: 'testId', value: 'status' }, read: { method: 'count' } },
      ],
    )
    assert.deepEqual(reads.map((message) => message.timeoutMs), [500, 200, 500, 500, 500, 500], "a read's own time, or the action budget")
  })

  check('a read nothing awaits fails as not awaited, as every call does', async () => {
    const { runPage } = inProcessRun('a.retest.ts', pageWithFacts())
    const verdict = await runPage(({ page }) => {
      page.getByTestId('status').textContent()
    })
    assert.equal(verdict.failure?.class, 'not_awaited')
    assert.match(verdict.failure?.message ?? '', /^Refused: R2 must-check\ngetByTestId\('status'\)\.textContent\(\) on \S+ was never awaited\.\nAdd await before it\.$/)
    assert.equal(verdict.failure?.details?.['rule'], 'R2')
  })

  check('the waits cross as data, with their own time or their budget', async () => {
    const { runPage, messages } = inProcessRun('a.retest.ts', (command) => (command.kind === 'observePage' ? { ok: true, kind: 'observePage', observation: { url: 'http://127.0.0.1:4173/done', title: 'Done' }, baseUrl: 'http://127.0.0.1:4173/' } : command.kind === 'observeLoadState' ? { ok: true, kind: 'observeLoadState' } : pageWithText('Saved')(command, 'page')))
    const verdict = await runPage(async ({ page }) => {
      await page.waitForURL('**/done')
      await page.waitForURL(/done$/, { waitUntil: 'domcontentloaded', timeout: 300 })
      await page.waitForLoadState()
      await page.waitForLoadState('networkidle')
      await page.waitForTimeout(0)
      await page.getByTestId('status').waitFor({ state: 'attached' })
    })
    assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
    assert.deepEqual(
      readsOf(messages).map((message) => [message.request, message.timeoutMs]),
      [
        [{ kind: 'waitForURL', url: '**/done', waitUntil: 'load' }, 1000],
        [{ kind: 'waitForURL', url: { pattern: 'done$', flags: '' }, waitUntil: 'domcontentloaded' }, 300],
        [{ kind: 'waitForLoadState', state: 'load' }, 1000],
        [{ kind: 'waitForLoadState', state: 'networkidle' }, 1000],
        [{ kind: 'waitForTimeout', ms: 0 }, 0],
        [{ kind: 'waitFor', locator: { by: 'testId', value: 'status' }, state: 'attached' }, 500],
      ],
    )
  })

  check("R6: waitForURL refuses the test's own function by name, saying raw Playwright access has it, and sends nothing", async () => {
    const { runPage, messages } = inProcessRun('a.retest.ts', pageWithText('Saved'))
    const verdict = await runPage(({ page }) => page.waitForURL((url: URL) => url.pathname === '/done'))
    assert.equal(verdict.failure?.class, 'unsupported')
    assert.equal(verdict.failure?.details?.['rule'], 'R6')
    assert.equal(
      verdict.failure?.message,
      "Refused: R6 runner-judges\npage.waitForURL() takes no function: the test's own function would decide when the page is where it should be, and Retest's runner decides that itself.\nPass a glob, a RegExp or a URLPattern. Raw Playwright access has a predicate for page.waitForURL(): give the test { raw: true } and call page.raw().",
    )
    assert.deepEqual(readsOf(messages), [])
  })

  check('a state, a time or an attribute a read cannot take is refused as usage before anything is sent', async () => {
    const cases: [string, (page: AppPage) => unknown, RegExp][] = [
      ['waitFor state', (page) => page.getByTestId('x').waitFor({ state: 'gone' }), /^waitFor\(\) takes state as 'attached', 'detached', 'visible' or 'hidden', received 'gone'\./],
      ['waitFor option', (page) => page.getByTestId('x').waitFor({ strict: true }), /^Unknown waitFor\(\) option "strict"\. Its options are state and timeout\./],
      ['waitForTimeout', (page) => page.waitForTimeout(-5), /^page\.waitForTimeout\(\) takes a whole number of milliseconds from 0 to/],
      ['getAttribute', (page) => page.getByTestId('x').getAttribute(3), /^getAttribute\(\) takes the name of an attribute/],
      ['getAttribute empty', (page) => page.getByTestId('x').getAttribute(''), /^getAttribute\(\) takes the name of an attribute, such as getAttribute\('href'\)\./],
    ]
    for (const [name, use, words] of cases) {
      const { runPage, messages } = inProcessRun('a.retest.ts', pageWithText('Saved'))
      const verdict = await runPage(({ page }) => use(page))
      assert.equal(verdict.failure?.class, 'usage', name)
      assert.match(verdict.failure?.message ?? '', words, name)
      assert.deepEqual(readsOf(messages), [], name)
    }
  })
})

describe('clear(), focus(), blur() and scrollIntoViewIfNeeded()', () => {
  check('clear, focus, blur and scrollIntoViewIfNeeded are actions of their own, each with its own time', async () => {
    const { runPage, messages } = inProcessRun('a.retest.ts', pageWithText('Saved'))
    const verdict = await runPage(async ({ page }) => {
      const field = page.getByLabel('Title')
      await field.clear()
      await field.focus({ timeout: 700 })
      await field.blur()
      await field.scrollIntoViewIfNeeded()
    })
    assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
    const sent = commandsOf(messages)
    assert.deepEqual(sent.map((message) => message.command.kind), ['clear', 'focus', 'blur', 'scrollIntoView'])
    assert.equal(sent[1]?.callTimeoutMs, 700)
  })

  check('R7: focus takes no force, as no action does', async () => {
    const { runPage, messages } = inProcessRun('a.retest.ts', pageWithText('Saved'))
    const verdict = await runPage(({ page }) => page.getByLabel('Title').focus({ force: true }))
    assert.deepEqual([verdict.failure?.class, verdict.failure?.details?.['rule']], ['usage', 'R7'])
    assert.deepEqual(commandsOf(messages), [])
  })
})

describe('page.waitForEvent() and routes', () => {
  const deletedPage = pageWithText('Deleted')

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
        const answered = await deletedPage(command, app)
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
      const harness = inProcessRun(file, deletedPage)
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
      const harness = inProcessRun(file, deletedPage)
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
      const harness = inProcessRun(file, deletedPage)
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
        const harness = inProcessRun(file, deletedPage)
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
      const harness = inProcessRun(file, deletedPage)
      const stop = asParent(harness, (message) => {
        if (message.type !== 'route') return
        harness.run.resolveRoute(message.id, message.request.kind === 'add' ? { ok: true, kind: 'added' } : { ok: true, kind: 'removed', removed: 1 })
      })
      const verdict = await harness.runPage(async ({ page: app }) => {
        await app.route('/api/tasks', { body: '[]' })
        await app.route(new URLPattern({ pathname: '/api/tasks/:id' }), { status: 404 })
        await app.route('**/api/cart', { status: 500 }, { method: 'post' })
        await app.context().route('**/terms', { contentType: 'text/html', body: '<h1>Terms</h1>' })
        await app.context().route('**/api/cart', { status: 503 }, { method: 'DELETE' })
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
        { kind: 'add', pattern: '**/api/cart', answer: { status: 500 }, method: 'POST' },
        { kind: 'add', pattern: '**/terms', answer: { contentType: 'text/html', body: '<h1>Terms</h1>' }, scope: 'context' },
        { kind: 'add', pattern: '**/api/cart', answer: { status: 503 }, method: 'DELETE', scope: 'context' },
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
        (app: AppPage) => Reflect.apply(app.route, app, ['**/api/cart', { status: 500 }, { method: 'GET POST' }]),
        (app: AppPage) => Reflect.apply(app.route, app, ['**/api/cart', { status: 500 }, 'POST']),
        (app: AppPage) => Reflect.apply(app.context().route, app.context(), ['**/api/cart', { status: 500 }, { times: 1 }]),
      ]) {
        const harness = inProcessRun(file, deletedPage)
        const verdict = await harness.runPage(({ page: app }) => {
          void call(app)
        })
        outcomes.push(verdict.failure?.message)
      }
      assert.deepEqual(outcomes, [
        'context.route() takes status as a whole number, such as 404, received 2.5.',
        "page.unrouteAll() takes behavior as 'wait', 'ignoreErrors' or 'default', received 'later'.",
        "page.route() takes a glob such as '**/api/tasks' or '/api/tasks', a RegExp or a URLPattern, received 42.",
        "page.route() takes method as one HTTP method, such as 'POST', received 'GET POST'.",
        "page.route() takes options such as { method: 'POST' }, received 'POST'.",
        'context.route() has no option "times". Its only option is method.',
      ])
    })
  })
})

describe('source locations', () => {
  check('the caller is the first frame outside Retest, relative to the root', () => {
    const location = callerLocation(rootDir)
    assert.equal(location?.file, file)
    assert.ok((location?.line ?? 0) > 1)
    assert.ok((location?.column ?? 0) >= 1)
  })

  check('an error is located at its first frame outside Retest', () => {
    const error = new Error('here')
    assert.equal(errorLocation(error, rootDir)?.file, file)
    assert.equal(errorLocation(Object.assign(new Error('no stack'), { stack: undefined }), rootDir), undefined)
    assert.equal(errorLocation(Object.assign(new Error('node only'), { stack: 'Error\n    at node:internal/x:1:1' }), rootDir), undefined)
  })

  check('stack frames with and without a function name are read', () => {
    const work = resolve('/work')
    const named = pathToFileURL(join(work, 'tests', 'a.retest.ts')).href
    const unnamed = join(work, 'tests', 'b.retest.ts')
    const stack = ['Error: x', `    at named (${named}:3:7)`, `    at ${unnamed}:9:2`].join('\n')
    assert.deepEqual(errorLocation(Object.assign(new Error('x'), { stack }), work), { file: 'tests/a.retest.ts', line: 3, column: 7 })
    const bare = ['Error: x', `    at ${unnamed}:9:2`].join('\n')
    assert.deepEqual(errorLocation(Object.assign(new Error('x'), { stack: bare }), work), { file: 'tests/b.retest.ts', line: 9, column: 2 })
  })

  check('paths are POSIX and relative', () => {
    assert.equal(relativePosixPath('/work', '/work/tests/a.retest.ts'), 'tests/a.retest.ts')
    assert.equal(relativePosixPath('/work/tests', '/work/helpers/b.ts'), '../helpers/b.ts')
  })

  check('a line in the test file is named by number, and elsewhere by file', () => {
    assert.equal(describeLine({ file: 'a.retest.ts', line: 7, column: 1 }, 'a.retest.ts'), 'line 7')
    assert.equal(describeLine({ file: 'helpers.ts', line: 7, column: 1 }, 'a.retest.ts'), 'helpers.ts:7')
    assert.equal(describeLine(undefined, 'a.retest.ts'), 'an unknown line')
  })
})

describe('failures from test code', () => {
  check('failureFrom keeps Retest failures and turns anything else into test_error', () => {
    const retest = failure('not_found', 'gone')
    assert.equal(failureFrom(new RetestError(retest), rootDir), retest)
    const error = failureFrom(new SyntaxError('bad'), rootDir)
    assert.equal(error.class, 'test_error')
    assert.equal(error.message, 'SyntaxError: bad')
    assert.equal(error.location?.file, file)
    assert.equal(failureFrom(undefined, rootDir).message, 'The test threw undefined.')
    assert.equal(failureFrom({ code: 7 }, rootDir).message, 'The test threw { code: 7 }.')
  })

  check('an error from code an earlier test started names that test and where it was thrown', () => {
    const at = { file: 'a.retest.ts', line: 5, column: 3 }
    assert.deepEqual(fromEarlierTest(failure('test_error', 'Error: late', at), 'leaves a timer behind'), {
      class: 'test_error',
      message: 'Error: late\nCode from the earlier test "leaves a timer behind" may be the cause; this was thrown at a.retest.ts:5.',
      location: at,
    })
    assert.equal(
      fromEarlierTest(failure('test_error', 'The test threw 3.'), 'counts').message,
      'The test threw 3.\nCode from the earlier test "counts" may be the cause.',
    )
  })
})
