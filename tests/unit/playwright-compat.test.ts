import assert from 'node:assert/strict'
import { describe, test as check } from 'node:test'
import { AppLocator } from '../../src/api/app-page.ts'
import { RetestError } from '../../src/api/failure.ts'
import { expect as playwrightExpect, test as playwrightTest } from '../../src/playwright/index.ts'
import { guard, unguarded } from '../../src/playwright/not-yet.ts'
import { fixturesOf } from '../../src/playwright/test.ts'
import { rawAccessHas } from '../../src/protocol/raw-access.ts'
import { callLoosely } from '../support/api/call-loosely.ts'
import { inProcessRun, pageWithText } from '../support/api/in-process-run.ts'

const file = 'tests/unit/playwright-compat.test.ts'
const saved = pageWithText('Saved')
const notYet = (member: string): string => `${member} is not supported yet by Retest's Playwright compatibility.`

/** The failure message of a test whose body is `use`, each in a run of its own. */
async function failureOf(use: (page: Parameters<Parameters<ReturnType<typeof inProcessRun>['runPage']>[0]>[0]['page']) => unknown): Promise<string | undefined> {
  const verdict = await inProcessRun(file, saved).runPage(({ page }) => use(page))
  return verdict.failure?.message
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}

/** What a throw gives: the failure of a `RetestError`. */
function thrownBy(work: () => unknown): RetestError {
  try {
    work()
  } catch (error) {
    assert.ok(error instanceof RetestError, String(error))
    return error
  }
  return assert.fail('nothing was thrown')
}

describe("a page under Retest's Playwright compatibility", () => {
  check('a member Retest does not have fails the test by name, as unsupported, at the line that used it', async () => {
    const { runPage } = inProcessRun(file, saved)
    const verdict = await runPage(({ page }) => {
      Reflect.get(guard(page, 'page'), 'dragAndDrop')
    })
    assert.equal(verdict.failure?.class, 'unsupported')
    assert.equal(verdict.failure?.message, notYet('page.dragAndDrop'))
    assert.equal(verdict.failure?.location?.file, file)
  })

  check('says what to use instead where Retest has an answer', async () => {
    assert.equal(await failureOf((page) => Reflect.get(guard(page, 'page').getByTestId('saved-task'), 'type')), `${notYet('locator.type')} Use fill(), or pressSequentially() to type key by key.`)
    assert.equal(
      await failureOf((page) => Reflect.get(guard(page, 'page'), 'url')),
      `${notYet('page.url')} Playwright reads it at once, and Retest has to ask the page. Check it with expect(page).toHaveURL().`,
    )
    assert.equal(
      await failureOf((page) => Reflect.get(guard(page, 'page'), 'waitForTimeout')),
      `${notYet('page.waitForTimeout')} Wait for what the page shows instead, with an assertion such as toBeVisible().`,
    )
  })

  check("phase D's finders take Playwright's options and its rules, a locator inside an option included", async () => {
    const { runPage, commands } = inProcessRun(file, saved)
    const verdict = await runPage(async ({ page }) => {
      const guarded = guard(page, 'page')
      const items = guarded.getByRole('listitem')
      await playwrightExpect(items.filter({ hasText: 'milk', has: guarded.getByRole('button', { name: 'Remove' }) })).toHaveCount(1)
      await playwrightExpect(guarded.getByAltText('logo')).toHaveCount(1)
      await playwrightExpect(guarded.getByRole('heading', { level: 2, description: 'Intro' })).toHaveCount(1)
      await playwrightExpect(guarded.getByRole('button').and(guarded.getByTitle('Join', { exact: true })).first().nth(0)).toHaveCount(1)
      await playwrightExpect(guarded.locator('//li', { hasNotText: /done/ })).toHaveCount(1)
      await playwrightExpect(guarded.getByTestId('save').filter({ visible: true })).toHaveCount(1)
      await playwrightExpect(guarded.getByTestId(/^task-/)).toHaveCount(1)
    })
    assert.equal(verdict.failure, undefined)
    assert.deepEqual(
      commands.map((command) => ('locator' in command ? command.locator : undefined)),
      [
        { by: 'filter', has: [{ by: 'role', role: 'button', name: 'Remove', exact: false }], hasText: 'milk', within: [{ by: 'role', role: 'listitem' }] },
        { by: 'altText', text: 'logo', exact: false },
        { by: 'role', role: 'heading', description: 'Intro', exact: false, level: 2 },
        { by: 'pick', pick: 0, within: [{ by: 'role', role: 'button' }, { by: 'and', locator: [{ by: 'title', text: 'Join', exact: true }], pick: 'first' }] },
        { by: 'filter', hasNotText: { pattern: 'done', flags: '' }, within: [{ by: 'xpath', selector: '//li' }] },
        { by: 'filter', visible: true, within: [{ by: 'testId', value: 'save' }] },
        { by: 'testId', value: { pattern: '^task-', flags: '' } },
      ],
    )
  })

  check("the locators it returns are guarded too, and Retest's matchers take them as its own", async () => {
    const { runPage, commands } = inProcessRun(file, saved)
    const verdict = await runPage(async ({ page }) => {
      const locator = guard(page, 'page').getByTestId('saved-task')
      assert.ok(unguarded(locator) instanceof AppLocator)
      assert.notEqual(unguarded(locator), locator)
      await playwrightExpect(locator).toHaveText('Saved')
    })
    assert.equal(verdict.status, 'passed')
    assert.deepEqual(commands, [{ kind: 'observe', locator: { by: 'testId', value: 'saved-task' }, check: true }])
  })

  check("Playwright's options Retest has no answer for fail by name, and a timeout goes to Retest's own", async () => {
    const cases: [string, (page: ReturnType<typeof guard<Parameters<Parameters<ReturnType<typeof inProcessRun>['runPage']>[0]>[0]['page']>>) => unknown][] = [
      ['page.goto(url, { waitUntil })', (page) => callLoosely(page, 'goto', ['/', { waitUntil: 'load' }])],
      ['locator.click({ force })', (page) => callLoosely(page.getByTestId('save'), 'click', [{ force: true }])],
      ['locator.fill(value, { noWaitAfter })', (page) => callLoosely(page.getByTestId('title'), 'fill', ['x', { noWaitAfter: true }])],
      ['locator.press(key, { noWaitAfter })', (page) => callLoosely(page.getByTestId('title'), 'press', ['Enter', { noWaitAfter: true }])],
      ['page.keyboard.type(text, { timeout })', (page) => callLoosely(page.keyboard, 'type', ['Ada', { timeout: 10 }])],
      ['page.getByText(text, { ignoreCase })', (page) => callLoosely(page, 'getByText', ['Saved', { ignoreCase: true }])],
      ['page.locator(selector, { visible })', (page) => callLoosely(page, 'locator', ['li', { visible: true }])],
      ['page.goto(url, options, …)', (page) => Reflect.apply(Reflect.get(page, 'goto'), page, ['/', {}, 'extra'])],
    ]
    for (const [member, use] of cases) {
      const { runPage, commands } = inProcessRun(file, saved)
      const verdict = await runPage(({ page }) => use(guard(page, 'page')))
      assert.equal(verdict.failure?.message, notYet(member), member)
      assert.deepEqual(commands, [], `${member} sent nothing`)
    }
    const { runPage, sent } = inProcessRun(file, saved)
    const timed = await runPage(async ({ page }) => {
      const guarded = guard(page, 'page')
      await guarded.getByTestId('save').click({ timeout: 100 })
      await guarded.goto('/', { timeout: 100 })
      await playwrightExpect(guarded.getByTestId('saved-task')).toBeVisible()
    })
    assert.equal(timed.status, 'passed', timed.failure?.message)
    assert.deepEqual(sent.map(({ command }) => command.kind), ['click', 'goto', 'observe'])
  })

  check("Playwright's members this release added run under its names, and exact beside a RegExp is left out as Playwright ignores it", async () => {
    const { runPage, sent } = inProcessRun(file, saved)
    const verdict = await runPage(async ({ page }) => {
      const guarded = guard(page, 'page')
      await guarded.getByPlaceholder('Title').fill('x')
      await guarded.locator('.task').first().hover()
      const exactText: unknown = callLoosely(guarded.getByTestId('list').getByRole('listitem').nth(1), 'getByText', [/save/i, { exact: true }])
      await callLoosely(exactText, 'click', [])
      const lastDelete: unknown = callLoosely(callLoosely(guarded, 'getByRole', ['button', { name: /^Del/, exact: false }]), 'last', [])
      await callLoosely(lastDelete, 'click', [])
      await guarded.reload()
      await guarded.goBack()
      await guarded.goForward()
      await playwrightExpect(guarded.getByTestId('saved-task')).toBeVisible()
    })
    assert.equal(verdict.status, 'passed', verdict.failure?.message)
    assert.deepEqual(
      sent.map(({ command }) => ('locator' in command ? [command.kind, command.locator] : [command.kind])),
      [
        ['fill', { by: 'placeholder', text: 'Title', exact: false }],
        ['hover', { by: 'css', selector: '.task', pick: 'first' }],
        ['click', { by: 'text', text: { pattern: 'save', flags: 'i' }, within: [{ by: 'testId', value: 'list' }, { by: 'role', role: 'listitem', pick: 1 }] }],
        ['click', { by: 'role', role: 'button', name: { pattern: '^Del', flags: '' }, pick: 'last' }],
        ['reload'],
        ['goBack'],
        ['goForward'],
        ['observe', { by: 'testId', value: 'saved-task' }],
      ],
    )
  })

  check("lane D3's members and options run under Playwright's names: a double click, a click's options, typing key by key and the keyboard's members", async () => {
    const { runPage, sent } = inProcessRun(file, saved)
    const verdict = await runPage(async ({ page }) => {
      const guarded = guard(page, 'page')
      await guarded.getByTestId('save').dblclick()
      await guarded.getByTestId('save').click({ button: 'right', position: { x: 2, y: 3 } })
      await guarded.getByTestId('title').pressSequentially('Ada', { delay: 10 })
      await guarded.getByTestId('title').press('F2', { delay: 10 })
      await guarded.keyboard.down('Shift')
      await guarded.keyboard.up('Shift')
      await guarded.keyboard.type('Ada', { delay: 10 })
      await guarded.keyboard.insertText('é')
    })
    assert.equal(verdict.status, 'passed', verdict.failure?.message)
    const save = { by: 'testId', value: 'save' }
    const title = { by: 'testId', value: 'title' }
    assert.deepEqual(
      sent.map(({ command }) => command),
      [
        { kind: 'click', locator: save, method: 'dblclick', clickCount: 2 },
        { kind: 'click', locator: save, button: 'right', position: { x: 2, y: 3 } },
        { kind: 'fill', locator: title, value: 'Ada', sequentially: true, delay: 10 },
        { kind: 'press', locator: title, key: 'F2', delay: 10 },
        { kind: 'press', key: 'Shift', stroke: 'down' },
        { kind: 'press', key: 'Shift', stroke: 'up' },
        { kind: 'press', key: 'Ada', typed: 'keys', delay: 10 },
        { kind: 'press', key: 'é', typed: 'text' },
      ],
    )
  })

  check('the keyboard is guarded as page.keyboard', async () => {
    const { runPage } = inProcessRun(file, saved)
    const verdict = await runPage(({ page }) => {
      // Lane D3 gave the keyboard every member of Playwright's (C-023), so a member of another library's stands in.
      Reflect.get(guard(page, 'page').keyboard, 'sendCharacter')
    })
    assert.equal(verdict.failure?.message, notYet('page.keyboard.sendCharacter'))
  })
})

describe("expect under Retest's Playwright compatibility", () => {
  check('an option Retest leaves out and a matcher Retest does not have each fail by name, and .not on a value is taken', async () => {
    const options = await failureOf((page) => {
      const matchers = playwrightExpect(guard(page, 'page').getByTestId('saved-task'))
      return Reflect.apply(Reflect.get(matchers, 'toHaveText'), matchers, ['Saved', { useInnerText: true }])
    })
    assert.equal(options, `toHaveText(…, { useInnerText }) is not in Retest, which reads the element's text nodes. Leave it out, or read innerText with page.evaluate() and check it with toBe(), a check that does not count as a check of the page (R2). ${rawAccessHas('page.evaluate()')}`)
    assert.equal(
      await failureOf((page) => callLoosely(playwrightExpect(guard(page, 'page').getByTestId('saved-task')), 'toHaveRole', ['heading'])),
      'toHaveRole is not in Retest. Find the element by its role with getByRole() and check it with toBeVisible().',
    )
    assert.equal(await failureOf((page) => Reflect.get(playwrightExpect(guard(page, 'page').getByTestId('saved-task')), 'toBeOK')), notYet('expect().toBeOK'))
    assert.equal(await failureOf(() => callLoosely(playwrightExpect, 'objectContaining', [{}])), 'expect.objectContaining() is not in Retest. Use toMatchObject(), which checks the keys you name and leaves the others alone.')
    assert.equal(await failureOf(() => playwrightExpect(3).not.toBe(4)), undefined)
  })

  check('ignoreCase, a list in toContainText and toHaveAttribute reach Retest as Playwright writes them', async () => {
    const { runPage, messages } = inProcessRun(file, saved)
    const verdict = await runPage(async ({ page }) => {
      const task = playwrightExpect(guard(page, 'page').getByTestId('saved-task'))
      await task.toHaveText('SAVED', { ignoreCase: true, timeout: 200 }).catch(() => undefined)
      await task.toContainText(['Sav'], { timeout: 200 }).catch(() => undefined)
      await task.toHaveAttribute('href', { timeout: 200 }).catch(() => undefined)
    })
    assert.equal(verdict.status === 'passed' || verdict.status === 'failed', true)
    const sent = messages.flatMap((message) => (message.type === 'check' ? [message.check] : []))
    assert.deepEqual(sent, [
      { matcher: 'toHaveText', text: 'SAVED', ignoreCase: true },
      { matcher: 'toContainText', texts: ['Sav'] },
      { matcher: 'toHaveAttribute', name: 'href' },
    ])
  })

  check('a locator and a page take the matchers this release added, .not and a timeout, as an unchanged file writes them', async () => {
    const answers = (command: Parameters<typeof saved>[0]) => {
      if (command.kind === 'observePage') return { ok: true, kind: 'observePage', observation: { url: 'http://127.0.0.1:4173/tasks', title: 'Tasks' }, baseUrl: 'http://127.0.0.1:4173/' } as const
      return saved(command, 'page')
    }
    const { runPage, commands } = inProcessRun(file, answers)
    const verdict = await runPage(async ({ page }) => {
      const guarded = guard(page, 'page')
      await playwrightExpect(guarded.getByTestId('saved-task')).toContainText('Sav', { timeout: 500 })
      await playwrightExpect(guarded.getByTestId('saved-task')).not.toHaveText('Draft')
      await playwrightExpect(guarded.getByTestId('saved-task')).toHaveText(/^Sav/)
      await playwrightExpect(guarded).toHaveURL('/tasks')
      await playwrightExpect(guarded).not.toHaveTitle('Login')
    })
    assert.equal(verdict.status, 'passed', verdict.failure?.message)
    assert.deepEqual(commands.map((command) => command.kind), ['observe', 'observe', 'observe', 'observePage', 'observePage'])
  })

  check('a value takes the value matchers, and expect.soft and expect.poll are there', async () => {
    const { runPage } = inProcessRun(file, saved)
    const verdict = await runPage(async () => {
      playwrightExpect(2).toBe(2)
      playwrightExpect({ a: 1 }).toEqual({ a: 1 })
      playwrightExpect.soft('saved').toContain('save')
      await playwrightExpect.poll(() => 3).toBe(3)
    })
    assert.equal(verdict.status, 'passed')
    assert.equal(thrownBy(() => Reflect.get(playwrightExpect, 'extend')).failure.message, notYet('expect.extend'))
  })
})

describe("test under Retest's Playwright compatibility", () => {
  check('members Playwright has and Retest does not fail by name where they are read', () => {
    assert.equal(thrownBy(() => Reflect.get(playwrightTest, 'skip')).failure.message, notYet('test.skip'))
    assert.equal(thrownBy(() => Reflect.get(playwrightTest, 'beforeAll')).failure.message, notYet('test.beforeAll'))
    assert.equal(thrownBy(() => Reflect.get(playwrightTest.describe, 'serial')).failure.message, notYet('test.describe.serial'))
    assert.equal(thrownBy(() => Reflect.get(playwrightTest, 'skip')).failure.class, 'unsupported')
  })

  check("test.step's options are refused, not dropped", () => {
    assert.equal(thrownBy(() => Reflect.apply(playwrightTest.step, undefined, ['saves', () => {}, { box: true }])).failure.message, notYet('test.step(title, body, options)'))
  })

  check('test details and titled hooks are refused, not dropped', () => {
    assert.equal(thrownBy(() => Reflect.apply(playwrightTest, undefined, ['tagged', { tag: '@smoke' }, () => {}])).failure.message, notYet('test(title, details, body)'))
    assert.equal(thrownBy(() => Reflect.apply(playwrightTest.beforeEach, undefined, ['signs in', () => {}])).failure.message, notYet('test.beforeEach(title, body)'))
  })

  check("the page fixture finds by Playwright's rules: any part of a text in any case unless exact is true, and every locator from it, chained or picked, says so", async () => {
    const { runPage, sent } = inProcessRun(file, saved)
    const verdict = await runPage(async (context) => {
      const fixtures = fixturesOf(context)
      const page: unknown = isObject(fixtures) ? Reflect.get(fixtures, 'page') : undefined
      await callLoosely(callLoosely(page, 'getByText', ['saved']), 'click', [])
      await callLoosely(callLoosely(page, 'getByLabel', ['Title', { exact: true }]), 'click', [])
      await callLoosely(callLoosely(page, 'getByRole', ['button', { name: 'Delete' }]), 'click', [])
      await callLoosely(callLoosely(page, 'getByRole', ['listitem']), 'click', [])
      const inside: unknown = callLoosely(callLoosely(page, 'getByTestId', ['list']), 'getByPlaceholder', ['Name'])
      await callLoosely(callLoosely(inside, 'first', []), 'click', [])
      await callLoosely(callLoosely(page, 'locator', ['.task']), 'click', [])
      const remove: unknown = callLoosely(page, 'getByRole', ['button', { name: 'Remove' }])
      await callLoosely(callLoosely(callLoosely(page, 'getByRole', ['listitem']), 'filter', [{ hasText: 'milk', has: remove }]), 'click', [])
      await callLoosely(callLoosely(page, 'getByTitle', ['close']), 'click', [])
      playwrightExpect(sent.length).toBe(8)
    })
    assert.equal(verdict.status, 'passed', verdict.failure?.message)
    assert.deepEqual(
      sent.map(({ command }) => ('locator' in command ? command.locator : undefined)),
      [
        { by: 'text', text: 'saved', exact: false, dialect: 'playwright' },
        { by: 'label', text: 'Title', exact: true, dialect: 'playwright' },
        { by: 'role', role: 'button', name: 'Delete', exact: false, dialect: 'playwright' },
        { by: 'role', role: 'listitem', dialect: 'playwright' },
        { by: 'placeholder', text: 'Name', exact: false, pick: 'first', within: [{ by: 'testId', value: 'list' }], dialect: 'playwright' },
        { by: 'css', selector: '.task', dialect: 'playwright' },
        { by: 'filter', has: [{ by: 'role', role: 'button', name: 'Remove', exact: false }], hasText: 'milk', within: [{ by: 'role', role: 'listitem' }], dialect: 'playwright' },
        { by: 'title', text: 'close', exact: false, dialect: 'playwright' },
      ],
    )
  })

  check('a fixture other than page fails by name, and page is guarded once, though the context is frozen', () => {
    const page = { goto: () => {} }
    const fixtures = fixturesOf(Object.freeze({ page }))
    assert.ok(typeof fixtures === 'object' && fixtures !== null)
    const guarded: unknown = Reflect.get(fixtures, 'page')
    assert.equal(unguarded(guarded), page)
    assert.equal(Reflect.get(fixtures, 'page'), guarded)
    assert.equal(thrownBy(() => Reflect.get(fixtures, 'browser')).failure.message, notYet('The browser fixture'))
    assert.equal(thrownBy(() => Reflect.get(fixtures, 'request')).failure.message, notYet('The request fixture'))
  })
})
