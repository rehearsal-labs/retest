import type { AppPage } from '../../src/api/app-page.ts'
import type { CommandResult, PageCommand } from '../../src/protocol/commands.ts'
import type { ChildMessage } from '../../src/protocol/messages.ts'
import type { Responder } from '../support/api/in-process-run.ts'
import assert from 'node:assert/strict'
import { describe, test as check } from 'node:test'
import { inProcessRun, pageWithText } from '../support/api/in-process-run.ts'
import { observationOf } from '../support/observation.ts'

// Lane D6, the test's side: the whole address at once, the options of a navigation, the reads and the waits as they
// cross to the runner, and what Retest leaves out of Playwright's page and locator, refused by name.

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

describe("page.url() and page.title() (C-066, C-067)", () => {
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

  check("on a page whose driver tells no whole address, Retest's own drivers', page.url() reads the page as before and is awaited", async () => {
    const { runPage, commands } = inProcessRun('a.retest.ts', pageWithText('Saved'))
    let address: string | undefined
    const verdict = await runPage(async ({ page }) => {
      address = await page.url()
    })
    assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
    assert.equal(address, 'http://127.0.0.1:4173/')
    assert.deepEqual(commands, [{ kind: 'observePage' }])
  })

  check('page.title() gives the whole title on a page that tells its whole address, and the cut title on any other', async () => {
    const long = `Report ${'x'.repeat(400)}`
    const titled: (page: string) => ReturnType<typeof inProcessRun> = (address) => inProcessRun('a.retest.ts', (command) => (command.kind === 'observePage' ? { ok: true, kind: 'observePage', observation: { url: address, title: long } } : undefined), { addresses: { page: address } })
    const whole = titled('http://127.0.0.1:4173/')
    let read = ''
    await whole.runPage(async ({ page }) => {
      read = await page.title()
    })
    assert.equal(read, long)
    const own = inProcessRun('a.retest.ts', (command) => (command.kind === 'observePage' ? { ok: true, kind: 'observePage', observation: { url: 'http://127.0.0.1:4173/', title: long } } : undefined))
    await own.runPage(async ({ page }) => {
      read = await page.title()
    })
    assert.equal(read.length, 300)
  })
})

describe('the options of a navigation (C-065)', () => {
  check('goto carries waitUntil and referer, a load state of load is the default and goes as none, and the time stays the call\'s own', async () => {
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

describe('the reads and waits of an element and of the page (C-068, C-069)', () => {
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

describe('the actions of C-070 and C-070b', () => {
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

describe('what Retest leaves out of Playwright page and locator (V13)', () => {
  check('each member is refused by name, saying what to do instead and that raw Playwright access has it', async () => {
    const members: [string, (page: AppPage) => unknown][] = [
      ['page.content()', (page) => page.content()],
      ['page.emulateMedia()', (page) => page.emulateMedia()],
      ['page.frames()', (page) => page.frames()],
      ['page.mainFrame()', (page) => page.mainFrame()],
      ['page.workers()', (page) => page.workers()],
      ['page.viewportSize()', (page) => page.viewportSize()],
      ['locator.ariaSnapshot()', (page) => page.getByTestId('x').ariaSnapshot()],
      ['locator.highlight()', (page) => page.getByTestId('x').highlight()],
      ['locator.selectText()', (page) => page.getByTestId('x').selectText()],
    ]
    for (const [member, use] of members) {
      const { runPage, messages } = inProcessRun('a.retest.ts', pageWithText('Saved'))
      const verdict = await runPage(({ page }) => use(page))
      assert.equal(verdict.failure?.class, 'unsupported', member)
      assert.ok(verdict.failure?.message.startsWith(`${member} is not in Retest. `), `${member}: ${verdict.failure?.message}`)
      assert.ok(verdict.failure?.message.endsWith(` Raw Playwright access has ${member}: give the test { raw: true } and call page.raw().`), `${member}: ${verdict.failure?.message}`)
      assert.deepEqual(messages.filter((message) => message.type === 'command' || message.type === 'read'), [], member)
    }
  })
})
