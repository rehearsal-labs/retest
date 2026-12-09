import type { TestContext } from 'node:test'
import type { AppPage } from '../../src/api/app-page.ts'
import type { Verdict } from '../../src/api/test-run.ts'
import type { EventBody } from '../../src/protocol/events.ts'
import type { BodyReport } from '../../src/runner/running-test.ts'
import type { InProcessRun, Responder } from '../support/api/in-process-run.ts'
import type { FakeElement, FakeInteraction } from './native-interaction-fake.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { format, inspect } from 'node:util'
import { RetestError } from '../../src/api/failure.ts'
import { Operation } from '../../src/api/operation.ts'
import { expect, secret } from '../../src/index.ts'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { parse } from '../../src/protocol/schema.ts'
import { NativePageAdapter } from '../../src/runner/native-pool.ts'
import { RunningTest } from '../../src/runner/running-test.ts'
import { callLoosely } from '../support/api/call-loosely.ts'
import { appOf, inProcessRun, pageWithText } from '../support/api/in-process-run.ts'
import { unixOnly } from '../support/platform-skip.ts'
import { quickTimeouts } from '../support/run-harness.ts'
import { ScriptedProcess, scriptedTest } from '../support/scripted-process.ts'
import { deskSignIn, openFake, phoneSignIn } from './native-interaction-fake.ts'

const file = 'tests/unit/api-handles-actions.test.ts'
const page = pageWithText('Release checklist')

describe('app handles', () => {
  test('a test without apps drives its default app as page, and every command names that app', async () => {
    const { runPage, sent, events } = inProcessRun(file, page, { apps: ['web'] })
    const verdict = await runPage(async ({ page: web }) => {
      await web.goto('/')
      await expect(web.getByTestId('saved-task')).toHaveText('Release checklist')
    })
    assert.equal(verdict.status, 'passed')
    assert.deepEqual(
      sent.map(({ app, command }) => [app, command.kind]),
      [
        ['web', 'goto'],
        ['web', 'observe'],
      ],
    )
    const assertion = events().find((event) => event.type === 'assertion.passed')
    assert.equal(assertion?.session, 'web')
  })

  test('a test with apps gets one page per app, and each routes its own commands', async () => {
    const { runTest, sent } = inProcessRun(file, page, { apps: ['owner', 'member'] })
    let keys: string[] = []
    const verdict = await runTest({
      apps: ['owner', 'member'],
      body: async (context) => {
        keys = Object.keys(context)
        await appOf(context, 'owner').getByTestId('save-task').click()
        await appOf(context, 'member').goto('/tasks')
        await expect(appOf(context, 'member').getByTestId('saved-task')).toBeVisible()
      },
    })
    assert.equal(verdict.status, 'passed')
    assert.deepEqual(keys, ['owner', 'member'])
    assert.deepEqual(
      sent.map(({ app, command }) => [app, command.kind]),
      [
        ['owner', 'click'],
        ['member', 'goto'],
        ['member', 'observe'],
      ],
    )
  })

  test('reading page from a test with apps names its apps', async () => {
    const { runTest } = inProcessRun(file, page, { apps: ['owner', 'member'] })
    const verdict = await runTest({ apps: ['owner', 'member'], body: (context) => context['page'] })
    assert.equal(verdict.failure?.class, 'usage')
    assert.equal(verdict.failure?.message, 'This test declares the apps owner and member, so it has no page. Take its apps by name: ({ owner, member }).')
  })

  test('an app named page is the page', async () => {
    const { runTest, sent } = inProcessRun(file, page, { apps: ['page'] })
    const verdict = await runTest({ apps: ['page'], body: (context) => appOf(context, 'page').goto('/').then(() => expect(1).toBe(1)) })
    assert.equal(verdict.status, 'passed')
    assert.deepEqual(sent.map(({ app }) => app), ['page'])
  })

  test('apps the parent opened that differ from the ones the test declares fail it before it runs', async () => {
    const declared = inProcessRun(file, page, { apps: ['owner'] })
    let ran = false
    const verdict = await declared.runTest({ apps: ['owner', 'member'], body: () => (ran = true) })
    assert.equal(verdict.failure?.class, 'test_error')
    assert.equal(verdict.failure?.message, 'Retest opened the apps owner for this test, which declares owner and member.')
    const none = await inProcessRun(file, page, { apps: ['owner', 'member'] }).runTest({ body: () => (ran = true) })
    assert.equal(none.failure?.message, 'Retest opened the apps owner and member for this test, which uses one app.')
    const empty = await inProcessRun(file, page, { apps: [] }).runTest({ body: () => (ran = true) })
    assert.equal(empty.failure?.message, 'Retest opened no app for this test, which uses one app.')
    assert.equal(ran, false)
  })
})

describe('one command at a time, for each app', () => {
  const slow: Responder = (command) =>
    new Promise((resolve) => setTimeout(() => resolve(page(command, '') ?? { ok: true, kind: 'click' }), 30))

  test('two apps may act at once', async () => {
    const { runTest, sent } = inProcessRun(file, slow, { apps: ['owner', 'member'] })
    const verdict = await runTest({
      apps: ['owner', 'member'],
      body: async (context) => {
        await Promise.all([appOf(context, 'owner').getByTestId('save-task').click(), appOf(context, 'member').getByTestId('save-task').click()])
        expect(1).toBe(1)
      },
    })
    assert.equal(verdict.status, 'passed')
    assert.equal(sent.length, 2)
  })

  test('a second command to the same app fails at once and names the app', async () => {
    const { runTest, sent } = inProcessRun(file, slow, { apps: ['owner', 'member'] })
    const verdict = await runTest({
      apps: ['owner', 'member'],
      body: async (context) => {
        const owner = appOf(context, 'owner')
        await Promise.all([owner.getByTestId('save-task').click(), owner.getByRole('button', { name: 'Share' }).click()])
      },
    })
    assert.equal(verdict.failure?.class, 'concurrent_commands')
    assert.match(verdict.failure?.message ?? '', /^Refused: R2 must-check\n.*sent the next command to owner\. Retest sends one command at a time to each app\.\nAdd await on line \d+\.$/)
    assert.equal(sent.length, 1)
  })

  test('an assertion may look at one app while another acts, but not at the app that acts', async () => {
    const { runTest, events } = inProcessRun(file, slow, { apps: ['owner', 'member'] })
    const verdict = await runTest({
      apps: ['owner', 'member'],
      body: async (context) => {
        const clicking = appOf(context, 'owner').getByTestId('save-task').click()
        await expect(appOf(context, 'member').getByTestId('saved-task')).toBeVisible()
        await clicking
        const again = appOf(context, 'owner').getByTestId('save-task').click()
        await expect(appOf(context, 'owner').getByTestId('saved-task')).toBeVisible()
        await again
      },
    })
    const passed = events().flatMap((event) => (event.type === 'assertion.passed' ? [event.session] : []))
    assert.deepEqual(passed, ['member'], 'the look at member ran while owner acted')
    assert.equal(verdict.failure?.class, 'concurrent_commands')
    assert.match(verdict.failure?.message ?? '', /\(expect\(getByTestId\('saved-task'\)\)\.toBeVisible\(\)\) sent the next command to owner\./)
  })
})

describe('locators', () => {
  test('getByRole, getByLabel and getByText send their recipe, with exact only when given', async () => {
    const { runPage, commands } = inProcessRun(file, page)
    const verdict = await runPage(async ({ page: handle }) => {
      await handle.getByRole('button').click()
      await handle.getByRole('button', { name: 'Save', exact: false }).click()
      await handle.getByLabel('Title').fill('Release checklist')
      await handle.getByText('Saved', { exact: true }).tap()
      expect(1).toBe(1)
    })
    assert.equal(verdict.status, 'passed')
    assert.deepEqual(
      commands.map((command) => ('locator' in command ? [command.kind, command.locator] : [command.kind])),
      [
        ['click', { by: 'role', role: 'button' }],
        ['click', { by: 'role', role: 'button', name: 'Save', exact: false }],
        ['fill', { by: 'label', text: 'Title' }],
        ['tap', { by: 'text', text: 'Saved', exact: true }],
      ],
    )
  })

  const misuses: [string, 'page' | 'locator', string, unknown[], string][] = [
    ['an unknown role', 'page', 'getByRole', ['buton'], "getByRole() takes an ARIA role such as 'button', received 'buton'."],
    [
      'an unknown role option',
      'page',
      'getByRole',
      ['button', { nam: 'Save' }],
      "getByRole() options take name, description, exact, ignoreCase, checked, disabled, expanded, includeHidden, level, pressed and selected, received { nam: 'Save' }.",
    ],
    ['a level that is not a whole number from 1', 'page', 'getByRole', ['heading', { level: 0 }], 'getByRole() takes level as a whole number from 1, received 0.'],
    ['a state that is not true or false', 'locator', 'getByRole', ['checkbox', { checked: 'yes' }], "getByRole() takes checked as true or false, received 'yes'."],
    ['an alt text of only spaces', 'page', 'getByAltText', ['  '], "getByAltText() takes the text to find, or a RegExp, received '  '."],
    ['exact beside a RegExp title', 'locator', 'getByTitle', [/close/, { exact: true }], 'getByTitle() takes exact only with text. A RegExp says itself how it matches, so leave exact out.'],
    ['a name that is not text', 'page', 'getByRole', ['button', { name: 3 }], 'getByRole() takes name as a string or a RegExp, received 3.'],
    ['an exact that is not a boolean', 'page', 'getByText', ['Saved', { exact: 'yes' }], "getByText() takes exact as true or false, received 'yes'."],
    ['text of only spaces', 'page', 'getByText', ['  '], "getByText() takes the text to find, or a RegExp, received '  '."],
    ['a label that is not text', 'page', 'getByLabel', [3], 'getByLabel() takes the text to find, or a RegExp, received 3.'],
    ['a placeholder of only spaces', 'locator', 'getByPlaceholder', [' '], "getByPlaceholder() takes the text to find, or a RegExp, received ' '."],
    ['exact beside a RegExp name', 'page', 'getByRole', ['button', { name: /save/i, exact: true }], 'getByRole() takes exact only with text. A RegExp says itself how it matches, so leave exact out.'],
    ['exact beside a RegExp text', 'locator', 'getByText', [/saved/, { exact: false }], 'getByText() takes exact only with text. A RegExp says itself how it matches, so leave exact out.'],
    ['ignoreCase beside a RegExp text', 'page', 'getByText', [/saved/, { ignoreCase: true }], 'getByText() takes ignoreCase only with text. A RegExp says itself how it matches, so leave ignoreCase out.'],
    ['ignoreCase beside a RegExp hasText', 'locator', 'filter', [{ hasText: /milk/, ignoreCase: true }], 'filter() takes ignoreCase only with text. A RegExp says itself how it matches, so leave ignoreCase out.'],
    ['a misspelt ignoreCase', 'page', 'getByText', ['Saved', { ignorecase: true }], 'getByText() options take exact and ignoreCase, received { ignorecase: true }.'],
    [
      'a selector engine',
      'locator',
      'locator',
      ['text=Save'],
      'Refused: R9 whole-text\nlocator() takes a CSS or XPath selector, received "text=Save". text= is Playwright\'s text engine, which matches part of a text and ignores case, and Retest does not take it.\nUse getByText() or filter({ hasText }) instead, which match whole text. Raw Playwright access has Playwright\'s text engine: give the test { raw: true } and call page.raw().',
    ],
    [
      'selectors chained with >>',
      'page',
      'locator',
      ['#list >> li'],
      'locator() takes a CSS or XPath selector, received "#list >> li". Retest does not chain selectors with >>: chain locators instead, as in locator(\'#list\').locator(\'li\'). Raw Playwright access has >>: give the test { raw: true } and call page.raw().',
    ],
    [
      "Playwright's text pseudo-class",
      'page',
      'frameLocator',
      ['iframe:has-text("Pay")'],
      'Refused: R9 whole-text\nlocator() takes a CSS or XPath selector, received "iframe:has-text(\\"Pay\\")". :has-text is Playwright\'s own, not CSS, which matches part of a text and ignores case, and Retest does not take it.\nUse getByText() or filter({ hasText }) instead, which match whole text. Raw Playwright access has :has-text: give the test { raw: true } and call page.raw().',
    ],
    ['an empty selector', 'page', 'locator', [''], 'locator() takes a CSS or XPath selector, received an empty one.'],
    ['a test id that is neither text nor a RegExp', 'page', 'getByTestId', [3], 'getByTestId() takes a string or a RegExp, received 3.'],
    [
      "an engine of Playwright's that runs in the page's own world",
      'page',
      'locator',
      ['_react=Checkout'],
      'locator() takes a CSS or XPath selector, received "_react=Checkout". _react= is one of Playwright\'s selector engines, which Retest does not take: find with getByText(), getByRole() or another finder instead. Raw Playwright access has the _react= engine: give the test { raw: true } and call page.raw().',
    ],
    [
      "Retest's own look engine, captured",
      'locator',
      'locator',
      ['*retest-look=n'],
      'locator() takes a CSS or XPath selector, received "*retest-look=n". *retest-look= is one of Playwright\'s selector engines, which Retest does not take: find with getByText(), getByRole() or another finder instead. Raw Playwright access has the *retest-look= engine: give the test { raw: true } and call page.raw().',
    ],
    ['a visible that is not true or false', 'locator', 'filter', [{ visible: 'yes' }], "filter() takes visible as true or false, received 'yes'."],
    ['a visible on locator(), which only filter() takes', 'page', 'locator', ['li', { visible: true }], 'locator() options take has, hasNot, hasText, hasNotText and ignoreCase, received { visible: true }.'],
    ['a filter option that is not one of filter()', 'locator', 'filter', [{ hastext: 'Milk' }], "filter() options take has, hasNot, hasText, hasNotText, ignoreCase and visible, received { hastext: 'Milk' }."],
    ['a filter option that is not one', 'page', 'locator', ['li', { hastext: 'Milk' }], "locator() options take has, hasNot, hasText, hasNotText and ignoreCase, received { hastext: 'Milk' }."],
    ['a has that is not a locator', 'locator', 'filter', [{ has: 'button' }], "filter({ has }) takes a locator, such as page.getByRole('button'), received 'button'."],
    ['a hasText that is not text', 'locator', 'filter', [{ hasText: 3 }], 'filter() takes hasText as a string or a RegExp, received 3.'],
    ['an and() that is not a locator', 'locator', 'and', [{}], "and() takes a locator, such as page.getByRole('button'), received {}."],
    ['an index that is not whole', 'locator', 'nth', [1.5], 'nth() takes a whole number, counted from 0 and from the end when negative, received 1.5.'],
    ['a goto without a URL', 'page', 'goto', [7], 'goto() takes a URL string, received 7.'],
    ['a fill that is not text', 'locator', 'fill', [42], 'fill() takes a string, received 42.'],
  ]
  for (const [what, on, method, args, message] of misuses) {
    test(`${what} from JavaScript is a usage failure that sends nothing`, async () => {
      const { runPage, commands } = inProcessRun(file, page)
      const verdict = await runPage(({ page: handle }) => callLoosely(on === 'page' ? handle : handle.getByLabel('Title'), method, args))
      assert.equal(verdict.failure?.class, 'usage')
      assert.equal(verdict.failure?.message, message)
      assert.equal(verdict.failure?.location?.file, 'tests/support/api/call-loosely.ts', 'located at the call that made it')
      assert.deepEqual(commands, [])
    })
  }

  test('a locator chosen once chooses again from what it kept, as a step of its own', async () => {
    const { runPage, commands } = inProcessRun(file, page)
    const verdict = await runPage(async ({ page: handle }) => {
      await handle.getByRole('listitem').first().nth(2).click()
      expect(1).toBe(1)
    })
    assert.equal(verdict.status, 'passed')
    assert.deepEqual(
      commands.map((command) => ('locator' in command ? command.locator : undefined)),
      [{ by: 'pick', pick: 2, within: [{ by: 'role', role: 'listitem', pick: 'first' }] }],
    )
  })

  test("Playwright's finders and filters make the recipes the runner reads, in the order they were called", async () => {
    const { runPage, commands } = inProcessRun(file, page)
    const verdict = await runPage(async ({ page: handle }) => {
      const items = handle.getByRole('listitem')
      await handle.getByRole('heading', { level: 2, includeHidden: false }).click()
      await handle.getByRole('button', { name: /pay/i, description: 'Charges your card', exact: false, pressed: true }).click()
      await handle.getByAltText('Company logo').click()
      await handle.getByTitle('Close', { exact: false }).click()
      await handle.locator('//ul/li', { hasText: 'Milk' }).click()
      await items.filter({ has: handle.getByRole('button', { name: 'Remove' }), hasNotText: /done/i }).last().click()
      await items.filter({}).click()
      await handle.getByRole('button').and(handle.getByTitle('Subscribe')).or(handle.getByText('Empty')).click()
      await handle.frameLocator('#pay').getByLabel('Card').click()
      await items.frameLocator('xpath=./iframe').locator('.total').click()
      expect(1).toBe(1)
    })
    assert.equal(verdict.status, 'passed', verdict.failure?.message)
    const listitem = { by: 'role', role: 'listitem' }
    assert.deepEqual(
      commands.map((command) => ('locator' in command ? command.locator : undefined)),
      [
        { by: 'role', role: 'heading', level: 2, includeHidden: false },
        { by: 'role', role: 'button', name: { pattern: 'pay', flags: 'i' }, description: 'Charges your card', exact: false, pressed: true },
        { by: 'altText', text: 'Company logo' },
        { by: 'title', text: 'Close', exact: false },
        { by: 'filter', hasText: 'Milk', within: [{ by: 'xpath', selector: '//ul/li' }] },
        { by: 'filter', has: [{ by: 'role', role: 'button', name: 'Remove' }], hasNotText: { pattern: 'done', flags: 'i' }, pick: 'last', within: [listitem] },
        listitem,
        { by: 'or', locator: [{ by: 'text', text: 'Empty' }], within: [{ by: 'role', role: 'button' }, { by: 'and', locator: [{ by: 'title', text: 'Subscribe' }] }] },
        { by: 'label', text: 'Card', frame: [{ by: 'css', selector: '#pay' }] },
        { by: 'css', selector: '.total', frame: [{ by: 'xpath', selector: './iframe', within: [listitem] }] },
      ],
    )
  })

  test('a locator given to another must hold none of its own, and be of the same frame', async () => {
    const nested = inProcessRun(file, page)
    const deep = await nested.runPage(({ page: handle }) => handle.getByRole('listitem').filter({ has: handle.getByRole('button').or(handle.getByText('x')) }))
    assert.equal(deep.failure?.class, 'usage')
    assert.equal(deep.failure?.message, 'filter({ has }) takes a locator that holds no has, hasNot, and() or or() of its own: Retest nests locators one level deep. Chain the locators instead, each finding inside the one before, as in filter({ has: page.getByRole(\'cell\').getByRole(\'button\') }). Raw Playwright access has locators nested deeper: give the test { raw: true } and call page.raw().')
    const framed = inProcessRun(file, page)
    const other = await framed.runPage(({ page: handle }) => handle.getByRole('button').and(handle.frameLocator('#pay').getByRole('button')))
    assert.equal(other.failure?.message, 'and() takes a locator of the same frame as the locator it is called on.')
    assert.deepEqual([...nested.commands, ...framed.commands], [])
  })

  test('finders on a locator look inside it, and first, last and nth keep one match, in the recipe sent', async () => {
    const { runPage, commands } = inProcessRun(file, page)
    const verdict = await runPage(async ({ page: handle }) => {
      const list = handle.getByTestId('tasks')
      await list.getByRole('listitem').nth(-1).getByRole('button', { name: /delete/i }).click()
      await handle.locator('.task').first().hover()
      await list.getByPlaceholder('Filter', { exact: false }).fill('release')
      await handle.getByText(/^Saved \d+$/).last().click()
      await list.locator('li').getByLabel('Done').getByTestId('box').check()
      expect(1).toBe(1)
    })
    assert.equal(verdict.status, 'passed')
    const tasks = { by: 'testId', value: 'tasks' }
    assert.deepEqual(
      commands.map((command) => ('locator' in command ? [command.kind, command.locator] : [command.kind])),
      [
        ['click', { by: 'role', role: 'button', name: { pattern: 'delete', flags: 'i' }, within: [tasks, { by: 'role', role: 'listitem', pick: -1 }] }],
        ['hover', { by: 'css', selector: '.task', pick: 'first' }],
        ['fill', { by: 'placeholder', text: 'Filter', exact: false, within: [tasks] }],
        ['click', { by: 'text', text: { pattern: '^Saved \\d+$', flags: '' }, pick: 'last' }],
        ['check', { by: 'testId', value: 'box', within: [tasks, { by: 'css', selector: 'li' }, { by: 'label', text: 'Done' }] }],
      ],
    )
  })

  test('reload, goBack and goForward are actions with the navigation budget', async () => {
    const { runPage, sent } = inProcessRun(file, page)
    const verdict = await runPage(async ({ page: handle }) => {
      await handle.reload()
      await handle.goBack()
      await handle.goForward()
      expect(1).toBe(1)
    })
    assert.equal(verdict.status, 'passed')
    assert.deepEqual(sent.map(({ command }) => command.kind), ['reload', 'goBack', 'goForward'])
  })

  test('url reads the address the runner told, and title reads the page, waiting for a document on its way', async () => {
    let looks = 0
    const reading: Responder = (command) => {
      if (command.kind !== 'observePage') return undefined
      looks += 1
      return { ok: true, kind: 'observePage', observation: { url: 'http://127.0.0.1:4173/tasks', title: looks < 2 ? null : 'Tasks' } }
    }
    const { runPage } = inProcessRun(file, reading, { addresses: { page: 'http://127.0.0.1:4173/tasks' } })
    let read: [string, string] = ['', '']
    const verdict = await runPage(async ({ page: handle }) => {
      read = [await handle.url(), await handle.title()]
      expect(1).toBe(1)
    })
    assert.equal(verdict.status, 'passed')
    assert.deepEqual(read, ['http://127.0.0.1:4173/tasks', 'Tasks'])
    assert.equal(looks, 2, 'url looked not at all, and title looked again while the page was opening another document')
  })

  test('a page that has no touch screen refuses tap, and the test fails with its answer', async () => {
    const refusing: Responder = (command) =>
      command.kind === 'tap' ? { ok: false, failure: { class: 'unsupported', message: 'This page has no touch screen, so it cannot tap.' } } : undefined
    const { runPage } = inProcessRun(file, refusing)
    const verdict = await runPage(({ page: handle }) => handle.getByTestId('save-task').tap())
    assert.equal(verdict.failure?.class, 'unsupported')
    assert.equal(verdict.failure?.location?.file, file)
  })

  test('filling a secret sends its name, never a value, and names it in messages', async () => {
    const { runPage, commands } = inProcessRun(file, () => undefined)
    const verdict = await runPage(async ({ page: handle }) => {
      const typing = handle.getByLabel('Password').fill(secret('password'))
      void typing.catch(() => undefined)
      await handle.getByRole('button', { name: 'Sign in' }).click()
    })
    assert.deepEqual(commands, [{ kind: 'fill', locator: { by: 'label', text: 'Password' }, value: { secret: 'password' } }])
    assert.match(verdict.failure?.message ?? '', /^Refused: R2 must-check\nLine \d+ \(getByLabel\('Password'\)\.fill\(secret\("password"\)\)\) was still running/)
  })
})

describe('actions (press, select, check, uncheck, scroll)', () => {
  const search = { by: 'label', text: 'Search' } as const
  const country = { by: 'label', text: 'Country' } as const
  const remember = { by: 'label', text: 'Remember me' } as const
  const terms = { by: 'testId', value: 'terms' } as const

  describe('press', () => {
    test('a locator presses its key on its element, and the keyboard on whatever holds the focus', async () => {
      const { runPage, messages } = inProcessRun(file, page)
      const verdict = await runPage(async ({ page: handle }) => {
        await handle.getByLabel('Search').press('Enter')
        await handle.keyboard.press('Shift+Tab')
        await handle.keyboard.press('é')
        expect(1).toBe(1)
      })
      assert.equal(verdict.status, 'passed')
      const sent = messages.flatMap((message) => (message.type === 'command' ? [message] : []))
      assert.deepEqual(
        sent.map(({ command }) => command),
        [
          { kind: 'press', locator: search, key: 'Enter' },
          { kind: 'press', key: 'Shift+Tab' },
          { kind: 'press', key: 'é' },
        ],
      )
      assert.deepEqual(
        sent.map(({ timeoutMs, location }) => [timeoutMs, location?.file]),
        [
          [500, file],
          [500, file],
          [500, file],
        ],
        "each press has the action's budget and its line in the test",
      )
    })

    test('a shortcut with modifiers is sent as the test wrote it, on a locator and on the keyboard', async () => {
      const { runPage, sent } = inProcessRun(file, page)
      const verdict = await runPage(async ({ page: handle }) => {
        await handle.getByLabel('Search').press('Control+A')
        await handle.keyboard.press('Meta+Shift+Z')
        await handle.keyboard.press('ControlOrMeta+Enter')
        await handle.keyboard.press('Alt++')
        expect(1).toBe(1)
      })
      assert.equal(verdict.status, 'passed')
      assert.deepEqual(
        sent.map(({ command }) => command),
        [
          { kind: 'press', locator: search, key: 'Control+A' },
          { kind: 'press', key: 'Meta+Shift+Z' },
          { kind: 'press', key: 'ControlOrMeta+Enter' },
          { kind: 'press', key: 'Alt++' },
        ],
      )
    })

    test("each app's keyboard sends to that app", async () => {
      const { runTest, sent } = inProcessRun(file, page, { apps: ['owner', 'member'] })
      const verdict = await runTest({
        apps: ['owner', 'member'],
        body: async (context) => {
          await appOf(context, 'member').keyboard.press('Escape')
          await appOf(context, 'owner').getByLabel('Search').press('a')
          expect(1).toBe(1)
        },
      })
      assert.equal(verdict.status, 'passed')
      assert.deepEqual(sent, [
        { app: 'member', command: { kind: 'press', key: 'Escape' } },
        { app: 'owner', command: { kind: 'press', locator: search, key: 'a' } },
      ])
    })

    const refusals: [string, unknown, string, string | RegExp][] = [
      [
        'an unknown name',
        'Entr',
        'usage',
        'press() takes a named key (Enter, Tab, Escape, Backspace, Delete, Space, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Home, End, PageUp or PageDown), one character, such as a, 7 or é, or modifiers and a key, such as Control+A, Shift+Tab or Meta+Shift+Z, received "Entr".',
      ],
      ['an unknown modifier', 'Ctrl+a', 'usage', 'press() takes the modifiers Shift, Control, Alt, Meta or ControlOrMeta before a key, received "Ctrl+a".'],
      ['a modifier twice', 'Control+Control+a', 'usage', 'press() takes each modifier once, received "Control+Control+a".'],
      ['a key no driver names', 'F13', 'usage', /^press\(\) takes a named key .* received "F13"\.$/],
      ['a modifier twice, on its own', 'Shift+Shift', 'usage', /^press\(\) takes a named key .* received "Shift\+Shift"\.$/],
      ['a delay out of range', ['Enter', { delay: 10_001 }], 'usage', /^The delay option of (keyboard\.)?press\(\) is a whole number of milliseconds from 0 to 10000, received 10001\.$/],
      ['a space', ' ', 'usage', /^press\(\) takes a named key .* received " "\.$/],
      ['no key', '', 'usage', /^press\(\) takes a named key .* received ""\.$/],
      ['a key that is not text', 13, 'usage', "press() takes a key as text, such as 'Enter', received 13."],
    ]
    for (const [what, key, kind, message] of refusals) {
      for (const on of ['locator', 'keyboard'] as const) {
        test(`${what} on the ${on} is refused at the call and never sent`, async () => {
          const { runPage, commands } = inProcessRun(file, page)
          const verdict = await runPage(({ page: handle }) =>
            callLoosely(on === 'locator' ? handle.getByLabel('Search') : handle.keyboard, 'press', Array.isArray(key) ? key : [key]),
          )
          assert.deepEqual(commands, [])
          assert.equal(verdict.failure?.class, kind)
          if (typeof message === 'string') assert.equal(verdict.failure?.message, message)
          else assert.match(verdict.failure?.message ?? '', message)
          assert.equal(verdict.failure?.location?.file, 'tests/support/api/call-loosely.ts', 'located at the call that made it')
        })
      }
    }

    test("the parent's refusal fails the test at the press, which is sent once", async () => {
      const lost: Responder = (command) =>
        command.kind === 'press' ? { ok: false, failure: { class: 'outcome_unknown', message: 'The browser closed while the key was down.' } } : undefined
      const { runPage, commands } = inProcessRun(file, lost)
      const verdict = await runPage(({ page: handle }) => handle.keyboard.press('Enter'))
      assert.equal(verdict.failure?.class, 'outcome_unknown')
      assert.equal(verdict.failure?.location?.file, file)
      assert.equal(commands.length, 1, 'a press is never sent again')
    })

    test('a press while another command runs on its app fails at once and names both', async () => {
      const slow: Responder = (command) => new Promise((resolve) => setTimeout(() => resolve(page(command, '') ?? { ok: true, kind: 'press' }), 30))
      const { runPage, commands } = inProcessRun(file, slow)
      const verdict = await runPage(async ({ page: handle }) => {
        await Promise.all([handle.getByLabel('Search').press('Enter'), handle.keyboard.press('Tab')])
      })
      assert.equal(verdict.failure?.class, 'concurrent_commands')
      assert.match(verdict.failure?.message ?? '', /\(getByLabel\('Search'\)\.press\('Enter'\)\) was still running when line \d+ \(page\.keyboard\.press\('Tab'\)\) sent/)
      assert.equal(commands.length, 1)
    })

    test('a press still running when the test returns fails it', async () => {
      const { runPage } = inProcessRun(file, () => undefined)
      const verdict = await runPage(({ page: handle }) => {
        handle.keyboard.press('Enter').catch(() => undefined)
        expect(1).toBe(1)
      })
      assert.equal(verdict.failure?.class, 'not_awaited')
      assert.match(verdict.failure?.message ?? '', /^Refused: R2 must-check\npage\.keyboard\.press\('Enter'\) on line \d+ was still running when the test returned\.\nAdd await before it\.$/)
    })

    test('a press inside the function expect.poll calls is refused, since it would run on every look', async () => {
      const { runPage, commands } = inProcessRun(file, page)
      const verdict = await runPage(({ page: handle }) => expect.poll(() => handle.keyboard.press('ArrowDown').then(() => 1)).toBe(1))
      assert.deepEqual(commands, [])
      assert.equal(verdict.failure?.class, 'usage')
      assert.match(verdict.failure?.message ?? '', /^Refused: R5 failure-is-final\n.*page\.keyboard\.press\('ArrowDown'\) on line \d+ would run again each time\.\nTake the action out of the function, and run it once before expect\.poll\(\)\.$/)
    })
  })

  describe('select', () => {
    test('a label and a value choose one option, and a list, even of one, says it is a list', async () => {
      const { runPage, messages } = inProcessRun(file, page)
      const verdict = await runPage(async ({ page: handle }) => {
        await handle.getByLabel('Country').select('Canada')
        await handle.getByLabel('Country').select({ value: 'ca' })
        await handle.getByLabel('Country').select('')
        await handle.getByLabel('Country').select(['Red', { value: 'b' }])
        await handle.getByLabel('Country').select(['Red'])
        await handle.getByLabel('Country').select(Object.freeze(['Red', 'Red']))
        expect(1).toBe(1)
      })
      assert.equal(verdict.status, 'passed')
      const sent = messages.flatMap((message) => (message.type === 'command' ? [message] : []))
      assert.deepEqual(
        sent.map(({ command }) => command),
        [
          { kind: 'select', locator: country, choices: [{ label: 'Canada' }] },
          { kind: 'select', locator: country, choices: [{ value: 'ca' }] },
          { kind: 'select', locator: country, choices: [{ label: '' }] },
          { kind: 'select', locator: country, choices: [{ label: 'Red' }, { value: 'b' }], multiple: true },
          { kind: 'select', locator: country, choices: [{ label: 'Red' }], multiple: true },
          { kind: 'select', locator: country, choices: [{ label: 'Red' }, { label: 'Red' }], multiple: true },
        ],
      )
      assert.deepEqual(
        sent.map(({ timeoutMs, location }) => [timeoutMs, location?.file]),
        Array.from({ length: 6 }, () => [500, file]),
        "each select has the action's budget and its line in the test",
      )
    })

    const shape = "select() takes an option's label, such as 'Canada', its value, such as { value: 'ca' }, or a list of these"
    const refusals: [string, unknown, string][] = [
      ['a number', 1, `${shape}, received 1.`],
      ['nothing', undefined, `${shape}, received undefined.`],
      ['null', null, `${shape}, received null.`],
      ['an option by its label written as an object', { label: 'Canada' }, `${shape}, received { label: 'Canada' }.`],
      ['a value that is not text', { value: 3 }, `${shape}, received { value: 3 }.`],
      ['a value beside another key', { value: 'ca', label: 'Canada' }, `${shape}, received { value: 'ca', label: 'Canada' }.`],
      ['a list holding something else', ['Red', 3], `${shape}, received [ 'Red', 3 ].`],
      ['a list inside a list', [['Red']], `${shape}, received [ [ 'Red' ] ].`],
      ['an empty list', [], 'select() needs at least one option, received an empty list.'],
    ]
    for (const [what, argument, message] of refusals) {
      test(`${what} is refused at the call and never sent`, async () => {
        const { runPage, commands } = inProcessRun(file, page)
        const verdict = await runPage(({ page: handle }) => callLoosely(handle.getByLabel('Country'), 'select', [argument]))
        assert.deepEqual(commands, [])
        assert.equal(verdict.failure?.class, 'usage')
        assert.equal(verdict.failure?.message, message)
        assert.equal(verdict.failure?.location?.file, 'tests/support/api/call-loosely.ts', 'located at the call that made it')
      })
    }

    test('a list of one is named as the list the test wrote', async () => {
      const slow: Responder = (command) => new Promise((resolve) => setTimeout(() => resolve(page(command, '') ?? { ok: true, kind: 'click' }), 30))
      const { runPage, commands } = inProcessRun(file, slow)
      const verdict = await runPage(async ({ page: handle }) => {
        await Promise.all([handle.getByLabel('Country').select(['Canada']), handle.getByLabel('Country').select('Canada')])
      })
      assert.equal(verdict.failure?.class, 'concurrent_commands')
      assert.match(
        verdict.failure?.message ?? '',
        /\(getByLabel\('Country'\)\.select\(\['Canada'\]\)\) was still running when line \d+ \(getByLabel\('Country'\)\.select\('Canada'\)\) sent/,
      )
      assert.equal(commands.length, 1)
    })
  })

  describe('check and uncheck', () => {
    test('each sends its element, to its own app', async () => {
      const { runTest, sent } = inProcessRun(file, page, { apps: ['owner', 'member'] })
      const verdict = await runTest({
        apps: ['owner', 'member'],
        body: async (context) => {
          await appOf(context, 'owner').getByLabel('Remember me').check()
          await appOf(context, 'member').getByLabel('Remember me').uncheck()
          expect(1).toBe(1)
        },
      })
      assert.equal(verdict.status, 'passed')
      assert.deepEqual(sent, [
        { app: 'owner', command: { kind: 'check', locator: remember } },
        { app: 'member', command: { kind: 'uncheck', locator: remember } },
      ])
    })

    test('an element already as asked passes, since the parent answers that nothing changed', async () => {
      const unchanged: Responder = (command) =>
        command.kind === 'check' || command.kind === 'uncheck' ? { ok: true, kind: command.kind, changed: false } : page(command, '')
      const { runPage, commands } = inProcessRun(file, unchanged)
      const verdict = await runPage(async ({ page: handle }) => {
        await handle.getByLabel('Remember me').check()
        await handle.getByLabel('Remember me').uncheck()
        expect(1).toBe(1)
      })
      assert.equal(verdict.status, 'passed')
      assert.equal(commands.length, 2)
    })
  })

  describe('scroll', () => {
    test('a locator turns the wheel on its element and the page at its centre, with 0 for an axis not given', async () => {
      const { runPage, messages } = inProcessRun(file, page)
      const verdict = await runPage(async ({ page: handle }) => {
        await handle.getByTestId('terms').scroll({ y: 600 })
        await handle.scroll({ x: -40.5 })
        await handle.scroll({ x: 120, y: undefined })
        await handle.getByTestId('terms').scroll({ x: 0, y: -1200 })
        expect(1).toBe(1)
      })
      assert.equal(verdict.status, 'passed')
      const sent = messages.flatMap((message) => (message.type === 'command' ? [message] : []))
      assert.deepEqual(
        sent.map(({ command }) => command),
        [
          { kind: 'scroll', locator: terms, x: 0, y: 600 },
          { kind: 'scroll', x: -40.5, y: 0 },
          { kind: 'scroll', x: 120, y: 0 },
          { kind: 'scroll', locator: terms, x: 0, y: -1200 },
        ],
      )
      assert.deepEqual(
        sent.map(({ timeoutMs }) => timeoutMs),
        [500, 500, 500, 500],
        "each scroll has the action's budget",
      )
    })

    const shape = 'scroll() takes x and y in CSS pixels, such as { y: 600 }'
    const refusals: [string, unknown, string][] = [
      ['no distance', {}, 'scroll() takes x and y in CSS pixels, one of them other than 0, received { x: 0, y: 0 }.'],
      ['zero on both axes', { x: 0, y: 0 }, 'scroll() takes x and y in CSS pixels, one of them other than 0, received { x: 0, y: 0 }.'],
      ['an axis that is not a number', { y: Number.NaN }, 'scroll() takes x and y as finite numbers of CSS pixels, received { y: NaN }.'],
      ['an endless axis', { x: Number.NEGATIVE_INFINITY, y: 10 }, 'scroll() takes x and y as finite numbers of CSS pixels, received { x: -Infinity, y: 10 }.'],
      ['a distance as text', { y: '600' }, `${shape}, received { y: '600' }.`],
      ['a number on its own', 600, `${shape}, received 600.`],
      ['nothing', undefined, `${shape}, received undefined.`],
      ['null', null, `${shape}, received null.`],
      ['an axis set to null', { x: null, y: 600 }, `${shape}, received { x: null, y: 600 }.`],
      ['another key', { y: 600, behavior: 'smooth' }, `${shape}, received { y: 600, behavior: 'smooth' }.`],
      ['a list', [0, 600], `${shape}, received [ 0, 600 ].`],
    ]
    for (const [what, argument, message] of refusals) {
      for (const on of ['locator', 'page'] as const) {
        test(`${what} on the ${on} is refused at the call and never sent`, async () => {
          const { runPage, commands } = inProcessRun(file, page)
          const verdict = await runPage(({ page: handle }) => callLoosely(on === 'locator' ? handle.getByTestId('terms') : handle, 'scroll', [argument]))
          assert.deepEqual(commands, [])
          assert.equal(verdict.failure?.class, 'usage')
          assert.equal(verdict.failure?.message, message)
          assert.equal(verdict.failure?.location?.file, 'tests/support/api/call-loosely.ts', 'located at the call that made it')
        })
      }
    }
  })

  describe('select, check, uncheck and scroll follow every action rule', () => {
    const actions: [string, (handle: AppPage) => Promise<void>][] = [
      ["getByLabel('Country').select('Canada')", (handle) => handle.getByLabel('Country').select('Canada')],
      ["getByLabel('Remember me').check()", (handle) => handle.getByLabel('Remember me').check()],
      ["getByLabel('Remember me').uncheck()", (handle) => handle.getByLabel('Remember me').uncheck()],
      ["getByTestId('terms').scroll({ y: 600 })", (handle) => handle.getByTestId('terms').scroll({ y: 600 })],
      ['page.scroll({ x: -40 })', (handle) => handle.scroll({ x: -40 })],
    ]
    const escaped = (label: string): string => label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

    for (const [label, act] of actions) {
      test(`${label}: the parent's refusal fails the test at the call, which is sent once`, async () => {
        const lost: Responder = (command) =>
          command.kind === 'observe' ? page(command, '') : { ok: false, failure: { class: 'outcome_unknown', message: 'The browser closed during the action.' } }
        const { runPage, commands } = inProcessRun(file, lost)
        const verdict = await runPage(({ page: handle }) => act(handle))
        assert.equal(verdict.failure?.class, 'outcome_unknown')
        assert.equal(verdict.failure?.location?.file, file)
        assert.equal(commands.length, 1, 'an action is never sent again')
      })

      test(`${label}: while another command runs on its app it fails at once and names both`, async () => {
        const slow: Responder = (command) => new Promise((resolve) => setTimeout(() => resolve(page(command, '') ?? { ok: true, kind: 'click' }), 30))
        const { runPage, commands } = inProcessRun(file, slow)
        const verdict = await runPage(async ({ page: handle }) => {
          await Promise.all([handle.getByTestId('save-task').click(), act(handle)])
        })
        assert.equal(verdict.failure?.class, 'concurrent_commands')
        assert.match(verdict.failure?.message ?? '', new RegExp(`was still running when line \\d+ \\(${escaped(label)}\\) sent the next command to page\\.`))
        assert.equal(commands.length, 1)
      })

      test(`${label}: still running when the test returns, it fails the test`, async () => {
        const { runPage } = inProcessRun(file, () => undefined)
        const verdict = await runPage(({ page: handle }) => {
          act(handle).catch(() => undefined)
          expect(1).toBe(1)
        })
        assert.equal(verdict.failure?.class, 'not_awaited')
        assert.match(verdict.failure?.message ?? '', new RegExp(`^Refused: R2 must-check\\n${escaped(label)} on line \\d+ was still running when the test returned\\.\\nAdd await before it\\.$`))
      })

      test(`${label}: inside the function expect.poll calls it is refused, since it would run on every look`, async () => {
        const { runPage, commands } = inProcessRun(file, page)
        const verdict = await runPage(({ page: handle }) => expect.poll(() => act(handle).then(() => 1)).toBe(1))
        assert.deepEqual(commands, [])
        assert.equal(verdict.failure?.class, 'usage')
        assert.match(verdict.failure?.message ?? '', new RegExp(`^Refused: R5 failure-is-final\\n.*${escaped(label)} on line \\d+ would run again each time\\.\\nTake the action out of the function, and run it once before expect\\.poll\\(\\)\\.$`))
      })
    }
  })
})

describe('native helpers and parent routing', () => {
  const macDriver = { skip: unixOnly("the macOS driver's own machinery") }
  const budgets = { ...quickTimeouts, action: 3000, assertion: 3000, test: 10_000 }
  const click = 'POST /session/:session/element/:element/click'
  const elements = 'POST /session/:session/elements'
  const actions = 'POST /session/:session/actions'

  async function sentBy(body: (handle: AppPage) => unknown): Promise<{ verdict: Verdict; run: InProcessRun }> {
    const run = inProcessRun(file, page)
    const verdict = await run.runPage(({ page: handle }) => body(handle))
    return { verdict, run }
  }

  describe('the commands a native helper sends', () => {
    test('locator(step) sends the recipe of the finder the step names, scoped and picked as the finders would', async () => {
      const { verdict, run } = await sentBy(async (handle) => {
        await handle.locator({ by: 'testId', value: 'task-title' }).fill('Release checklist')
        await handle.locator({ by: 'role', role: 'button', name: /save/i, pick: 'last' }).tap()
        await handle.getByTestId('tasks').locator({ by: 'text', text: 'Open', exact: false, pick: 1 }).tap()
        await handle.locator({ by: 'label', text: 'Title', pick: 'first' }).press('Enter')
        await handle.locator({ by: 'placeholder', text: 'Task title', exact: false, pick: 'first' }).fill('Walk')
        await handle.locator({ by: 'role', role: 'button', name: 'Save' }).tap()
        await handle.getByRole('button', { name: 'Save' }).tap()
        await handle.locator('.task').click()
        expect(1).toBe(1)
      })
      assert.equal(verdict.status, 'passed', verdict.failure?.message)
      assert.deepEqual(run.commands, [
        { kind: 'fill', locator: { by: 'testId', value: 'task-title' }, value: 'Release checklist' },
        { kind: 'tap', locator: { by: 'role', role: 'button', name: { pattern: 'save', flags: 'i' }, pick: 'last' } },
        { kind: 'tap', locator: { by: 'text', text: 'Open', exact: false, pick: 1, within: [{ by: 'testId', value: 'tasks' }] } },
        { kind: 'press', locator: { by: 'label', text: 'Title', pick: 'first' }, key: 'Enter' },
        { kind: 'fill', locator: { by: 'placeholder', text: 'Task title', exact: false, pick: 'first' }, value: 'Walk' },
        { kind: 'tap', locator: { by: 'role', role: 'button', name: 'Save' } },
        { kind: 'tap', locator: { by: 'role', role: 'button', name: 'Save' } },
        { kind: 'click', locator: { by: 'css', selector: '.task' } },
      ])
    })

    const refusals: [string, unknown, string | RegExp][] = [
      ['a CSS step', { by: 'css', selector: '.task' }, "locator() takes a CSS selector, or on a native app a step by testId, role, label, text or placeholder, received { by: 'css', selector: '.task' }."],
      ['a step by nothing it knows', { by: 'xpath', value: '//button' }, "locator() takes a CSS selector, or on a native app a step by testId, role, label, text or placeholder, received { by: 'xpath', value: '//button' }."],
      ['a key its finder does not take', { by: 'testId', value: 'task-title', name: 'Title' }, "A locator step by testId takes only value and pick, received { by: 'testId', value: 'task-title', name: 'Title' }."],
      ['a role that is not one', { by: 'role', role: 'buton' }, "getByRole() takes an ARIA role such as 'button', received 'buton'."],
      ['text of spaces', { by: 'text', text: '  ' }, "getByText() takes the text to find, or a RegExp, received '  '."],
      ['exact beside a pattern', { by: 'label', text: /Title/, exact: true }, /^getByLabel\(\) takes exact only with text/],
      ['a pick that is not one', { by: 'testId', value: 'task-title', pick: 'middle' }, "A locator step's pick is 'first', 'last' or an index from 0, received 'middle'."],
      ['an index that is not whole', { by: 'testId', value: 'task-title', pick: 1.5 }, /^nth\(\) takes a whole number/],
      ['a value that is not a step', 42, 'locator() takes a CSS or XPath selector as a string, received 42.'],
    ]
    for (const [what, step, message] of refusals) {
      test(`${what} is refused at the call and never sent`, async () => {
        const { verdict, run } = await sentBy((handle) => callLoosely(handle, 'locator', [step]))
        assert.deepEqual(run.commands, [])
        assert.equal(verdict.failure?.class, 'usage')
        if (typeof message === 'string') assert.equal(verdict.failure?.message, message)
        else assert.match(verdict.failure?.message ?? '', message)
        assert.equal(verdict.failure?.location?.file, 'tests/support/api/call-loosely.ts', 'located at the call that made it')
      })
    }

    test('a step that picked a match chooses again as a step of its own', async () => {
      const { verdict, run } = await sentBy(async (handle) => {
        await handle.locator({ by: 'testId', value: 'task-row', pick: 0 }).first().tap()
        expect(1).toBe(1)
      })
      assert.equal(verdict.status, 'passed', verdict.failure?.message)
      assert.deepEqual(
        run.commands.map((command) => ('locator' in command ? command.locator : undefined)),
        [{ by: 'pick', pick: 'first', within: [{ by: 'testId', value: 'task-row', pick: 0 }] }],
      )
    })

    test('swipe() sends its direction, on the page or on a locator, within the call timeout', async () => {
      const { verdict, run } = await sentBy(async (handle) => {
        await handle.swipe('up')
        await handle.getByTestId('task-list').swipe('left', { timeout: 1200 })
        await handle.locator({ by: 'role', role: 'list' }).swipe('down')
        await handle.swipe('right')
        expect(1).toBe(1)
      })
      assert.equal(verdict.status, 'passed', verdict.failure?.message)
      const sent = run.messages.flatMap((message) => (message.type === 'command' ? [message] : []))
      assert.deepEqual(
        sent.map(({ command, timeoutMs, callTimeoutMs }) => [command, timeoutMs, callTimeoutMs]),
        [
          [{ kind: 'swipe', direction: 'up' }, 500, undefined],
          [{ kind: 'swipe', locator: { by: 'testId', value: 'task-list' }, direction: 'left' }, 1200, 1200],
          [{ kind: 'swipe', locator: { by: 'role', role: 'list' }, direction: 'down' }, 500, undefined],
          [{ kind: 'swipe', direction: 'right' }, 500, undefined],
        ],
      )
    })

    for (const direction of ['sideways', 'UP', undefined, 3]) {
      test(`swipe(${JSON.stringify(direction) ?? 'undefined'}) is refused at the call and never sent`, async () => {
        const { verdict, run } = await sentBy((handle) => callLoosely(handle, 'swipe', [direction]))
        assert.deepEqual(run.commands, [])
        assert.equal(verdict.failure?.class, 'usage')
        assert.match(verdict.failure?.message ?? '', /^swipe\(\) takes 'up', 'down', 'left' or 'right', received /)
      })
    }

    test('the keyboard waits for and dismisses the software keyboard and its first-run card, each one command', async () => {
      const { verdict, run } = await sentBy(async (handle) => {
        await handle.keyboard.wait()
        await handle.keyboard.dismissFirstRunCard()
        await handle.keyboard.dismiss({ timeout: 1500 })
        await handle.keyboard.press('Enter')
        expect(1).toBe(1)
      })
      assert.equal(verdict.status, 'passed', verdict.failure?.message)
      const sent = run.messages.flatMap((message) => (message.type === 'command' ? [message] : []))
      assert.deepEqual(
        sent.map(({ command, timeoutMs }) => [command, timeoutMs]),
        [
          [{ kind: 'nativeKeyboard', operation: 'wait' }, 500],
          [{ kind: 'nativeKeyboard', operation: 'dismissFirstRunCard' }, 500],
          [{ kind: 'nativeKeyboard', operation: 'dismiss' }, 1500],
          [{ kind: 'press', key: 'Enter' }, 500],
        ],
      )
      assert.equal(sent[2]?.callTimeoutMs, 1500)
    })

    test('an alert is answered by the exact label of one button, through accept or dismiss', async () => {
      const { verdict, run } = await sentBy(async (handle) => {
        await handle.alert.accept('Allow')
        await handle.alert.dismiss("Don't Allow", { timeout: 900 })
        expect(1).toBe(1)
      })
      assert.equal(verdict.status, 'passed', verdict.failure?.message)
      assert.deepEqual(run.commands, [
        { kind: 'nativeAlert', operation: 'accept', button: 'Allow' },
        { kind: 'nativeAlert', operation: 'dismiss', button: "Don't Allow" },
      ])
    })

    for (const [operation, button] of [['accept', ''], ['accept', '   '], ['dismiss', undefined], ['dismiss', 7]] as const) {
      test(`alert.${operation}(${JSON.stringify(button) ?? 'undefined'}) names no button, so it is refused at the call and never sent`, async () => {
        const { verdict, run } = await sentBy((handle) => callLoosely(handle.alert, operation, [button]))
        assert.deepEqual(run.commands, [])
        assert.equal(verdict.failure?.class, 'usage')
        assert.match(verdict.failure?.message ?? '', new RegExp(`^alert\\.${operation}\\(\\) takes the label of the button to press, word for word, received `))
      })
    }

    const optionRefusals: [string, (handle: AppPage) => unknown, string, readonly unknown[]][] = [
      ['swipe', (handle) => handle, 'swipe', ['up', { delay: 10 }]],
      ['keyboard.wait', (handle) => handle.keyboard, 'wait', [{ delay: 10 }]],
      ['keyboard.dismiss', (handle) => handle.keyboard, 'dismiss', [{ delay: 10 }]],
      ['keyboard.dismissFirstRunCard', (handle) => handle.keyboard, 'dismissFirstRunCard', [{ delay: 10 }]],
      ['alert.accept', (handle) => handle.alert, 'accept', ['Allow', { delay: 10 }]],
      ['alert.dismiss', (handle) => handle.alert, 'dismiss', ['Not Now', { delay: 10 }]],
    ]
    for (const [call, on, method, args] of optionRefusals) {
      test(`${call}() with an option other than timeout is refused under its own name before anything is sent`, async () => {
        const { verdict, run } = await sentBy((handle) => callLoosely(on(handle), method, args))
        assert.deepEqual(run.commands, [])
        assert.equal(verdict.failure?.class, 'usage')
        assert.equal(verdict.failure?.message, `Unknown ${call}() option "delay". Its only option is timeout.`)
      })
    }

    test('keyboard.press() with an option it does not take names its options before anything is sent', async () => {
      const { verdict, run } = await sentBy((handle) => callLoosely(handle.keyboard, 'press', ['Enter', { hold: 10 }]))
      assert.deepEqual(run.commands, [])
      assert.equal(verdict.failure?.class, 'usage')
      assert.equal(verdict.failure?.message, 'Unknown keyboard.press() option "hold". Its options are delay and timeout.')
    })

    const timeoutRefusals: [string, (handle: AppPage) => unknown, string, readonly unknown[]][] = [
      ['keyboard.dismiss', (handle) => handle.keyboard, 'dismiss', [{ timeout: 0 }]],
      ['alert.accept', (handle) => handle.alert, 'accept', ['Allow', { timeout: 1.5 }]],
    ]
    for (const [call, on, method, args] of timeoutRefusals) {
      test(`${call}() with a timeout out of range names the call before anything is sent`, async () => {
        const { verdict, run } = await sentBy((handle) => callLoosely(on(handle), method, args))
        assert.deepEqual(run.commands, [])
        assert.equal(verdict.failure?.class, 'usage')
        assert.match(verdict.failure?.message ?? '', new RegExp(`^The timeout option of ${call.replace('.', '\\.')}\\(\\) must be a whole number of milliseconds from 1 to \\d+, received `))
      })
    }
  })

  type NativeHarness = { fake: FakeInteraction; events: EventBody[]; run: InProcessRun; app: string; finish: () => Promise<BodyReport> }

  async function nativeHarness(t: TestContext, platform: 'ios-simulator' | 'macos', screen: () => FakeElement[]): Promise<NativeHarness> {
    const fake = await openFake(t, { platform, screen })
    const app = platform === 'macos' ? 'desk' : 'phone'
    const testId = `${file} > in process`
    const attemptId = 'attempt-1'
    const child = new ScriptedProcess()
    const events: EventBody[] = []
    const running = new RunningTest({ process: child, pages: new Map([[app, new NativePageAdapter(fake.interaction)]]), testId, attemptId, timeouts: budgets, emit: (event) => events.push(event) })
    const report = running.run()
    const respond: Responder = (command) => {
      const message = run.messages.findLast((each) => each.type === 'command' && each.command === command)
      if (message?.type !== 'command') throw new Error('the command has no message')
      child.deliver(message)
      return child.answer(message.id)
    }
    const run = inProcessRun(file, respond, { apps: [app], timeouts: budgets })
    const finish = async (): Promise<BodyReport> => {
      child.deliver({ type: 'test-finished', testId, attemptId, status: 'passed', assertionCount: 0, durationMs: 0 })
      const ended = await report
      await running.settle(1000)
      running.close()
      for (const [index, event] of events.entries()) {
        const stamped = { schemaVersion: 1, runId: 'run', sequence: index, time: '2026-10-04T09:00:00.000Z', elapsedMs: 1, origin: 'parent', ...event }
        const parsed = parse(retestEventSchema, stamped)
        assert.ok(parsed.ok, parsed.ok ? '' : `${event.type}: ${JSON.stringify(parsed.issues)}`)
      }
      return ended
    }
    return { fake, events, run, app, finish }
  }

  function actionsOf(events: readonly EventBody[]): [string, string, string | undefined][] {
    return events.flatMap((event) => (event.type === 'action.completed' || event.type === 'action.failed' ? [[event.type, event.command, event.type === 'action.failed' ? event.failure.class : undefined]] : []))
  }

  function deleteAlert(platform: 'ios-simulator' | 'macos'): FakeElement {
    const y = platform === 'macos' ? 100 : 300
    return {
      type: platform === 'macos' ? 'Sheet' : 'Alert',
      frame: { x: 40, y, width: 300, height: 160 },
      children: [
        { type: 'StaticText', label: 'Delete this task?', value: 'Delete this task?', frame: { x: 60, y: y + 20, width: 260, height: 20 } },
        { type: 'Button', label: 'Cancel', frame: { x: 60, y: y + 100, width: 100, height: 40 } },
        { type: 'Button', label: 'Delete', frame: { x: 200, y: y + 100, width: 100, height: 40 } },
      ],
    }
  }

  const taskList: FakeElement = { type: 'CollectionView', identifier: 'task-list', frame: { x: 0, y: 420, width: 402, height: 300 } }

  describe('the parent routes each native helper to the native interaction layer', () => {
    test('on iOS, a locator step taps the element its finder names, and a swipe is one touch drag on the app or the element', async (t) => {
      const { fake, events, run, app, finish } = await nativeHarness(t, 'ios-simulator', () => [...phoneSignIn(), { ...taskList }])
      const verdict = await run.runTest({
        apps: [app],
        body: async (context) => {
          const phone = appOf(context, app)
          await phone.locator({ by: 'role', role: 'button', name: 'Sign in' }).tap()
          await phone.swipe('up')
          await phone.locator({ by: 'testId', value: 'task-list' }).swipe('left')
          expect(fake.app.on(actions).length).toBe(2)
        },
      })
      assert.equal(verdict.status, 'passed', verdict.failure?.message)
      assert.equal(fake.app.on(click).length, 1)
      assert.deepEqual(fake.app.on(elements).map((request) => JSON.parse(request.body).value)[0], 'type == "XCUIElementTypeButton" AND name == "sign-in-button" AND label == "Sign in"')
      const drags = fake.app.on(actions).map((request) => JSON.parse(request.body).actions[0].actions.map((step: { x?: number; y?: number }) => [step.x, step.y]))
      assert.deepEqual(drags, [
        [[201, 437], [undefined, undefined], [201, 146], [undefined, undefined]],
        [[201, 570], [undefined, undefined], [67, 570], [undefined, undefined]],
      ])
      assert.deepEqual((await finish()).observed ?? [], [])
      assert.deepEqual(actionsOf(events), [
        ['action.completed', 'tap', undefined],
        ['action.completed', 'swipe', undefined],
        ['action.completed', 'swipe', undefined],
      ])
    })

    test('on iOS, the keyboard is waited for, its first-run card pressed away, and the keyboard dismissed by its return key', async (t) => {
      const { fake, events, run, app, finish } = await nativeHarness(t, 'ios-simulator', phoneSignIn)
      fake.app.firstRunCard = true
      fake.app.find('account-field').returnDismisses = true
      const clicksAt: number[] = []
      const queries: string[] = []
      const verdict = await run.runTest({
        apps: [app],
        body: async (context) => {
          const phone = appOf(context, app)
          await phone.locator({ by: 'testId', value: 'account-field' }).tap()
          clicksAt.push(fake.app.on(click).length)
          await phone.keyboard.wait()
          clicksAt.push(fake.app.on(click).length)
          await phone.keyboard.dismissFirstRunCard()
          clicksAt.push(fake.app.on(click).length)
          queries.push(JSON.parse(fake.app.on(elements).at(-1)?.body ?? '{}').value)
          await phone.keyboard.dismiss()
          clicksAt.push(fake.app.on(click).length)
          queries.push(JSON.parse(fake.app.on(elements).at(-1)?.body ?? '{}').value)
          expect(fake.app.keyboardShown).toBe(false)
        },
      })
      assert.equal(verdict.status, 'passed', verdict.failure?.message)
      assert.deepEqual(clicksAt, [1, 1, 2, 3], 'the wait pressed nothing, and each dismissal pressed once')
      assert.deepEqual(queries, ['type == "XCUIElementTypeButton" AND label == "Continue"', 'type == "XCUIElementTypeButton" AND name == "Return" AND label == "done"'])
      assert.equal(fake.app.keyboardShown, false)
      assert.deepEqual((await finish()).observed ?? [], [])
      assert.deepEqual(actionsOf(events), [
        ['action.completed', 'tap', undefined],
        ['action.completed', 'nativeKeyboard', undefined],
        ['action.completed', 'nativeKeyboard', undefined],
        ['action.completed', 'nativeKeyboard', undefined],
      ])
    })

    test("on iOS, an alert in the app's tree is accepted and a system alert dismissed, each through its route with the one named button", async (t) => {
      const { fake, events, run, app, finish } = await nativeHarness(t, 'ios-simulator', phoneSignIn)
      fake.app.alert = deleteAlert('ios-simulator')
      const verdict = await run.runTest({
        apps: [app],
        body: async (context) => {
          const phone = appOf(context, app)
          await phone.alert.accept('Delete')
          fake.app.systemAlert = { text: 'Allow notifications?', buttons: ["Don't Allow", 'Allow'] }
          await phone.alert.dismiss("Don't Allow")
          expect(fake.app.on('POST /session/:session/alert/dismiss').length).toBe(1)
        },
      })
      assert.equal(verdict.status, 'passed', verdict.failure?.message)
      assert.deepEqual(fake.app.on('POST /session/:session/alert/accept').map((request) => request.body), ['{"name":"Delete"}'])
      assert.deepEqual(fake.app.on('POST /session/:session/alert/dismiss').map((request) => request.body), ['{"name":"Don\'t Allow"}'])
      assert.equal(fake.app.alert, undefined)
      assert.equal(fake.app.systemAlert, undefined)
      assert.deepEqual((await finish()).observed ?? [], [])
      assert.deepEqual(actionsOf(events), [
        ['action.completed', 'nativeAlert', undefined],
        ['action.completed', 'nativeAlert', undefined],
      ])
    })

    test('on iOS, an alert answer whose button is not on the alert presses nothing and fails the test', async (t) => {
      const { fake, events, run, app, finish } = await nativeHarness(t, 'ios-simulator', phoneSignIn)
      fake.app.alert = deleteAlert('ios-simulator')
      const verdict = await run.runTest({ apps: [app], body: (context) => appOf(context, app).alert.accept('Archive') })
      assert.equal(verdict.status, 'failed')
      assert.equal(verdict.failure?.class, 'not_found')
      assert.equal(fake.app.requests.some((request) => request.route.includes('/alert/accept') || request.route.includes('/alert/dismiss')), false)
      assert.deepEqual((await finish()).observed?.map((problem) => problem.class), ['not_found'])
      assert.deepEqual(actionsOf(events), [['action.failed', 'nativeAlert', 'not_found']])
    })

    test("on macOS, a sheet's named button is clicked once inside the sheet, and a locator step clicks what its finder names", macDriver, async (t) => {
      const { fake, events, run, app, finish } = await nativeHarness(t, 'macos', deskSignIn)
      const sheet = deleteAlert('macos')
      const remove = sheet.children?.[2]
      if (remove !== undefined) remove.onClick = (stand) => { stand.alert = undefined }
      fake.app.alert = sheet
      const queries: string[] = []
      const verdict = await run.runTest({
        apps: [app],
        body: async (context) => {
          const desk = appOf(context, app)
          await desk.alert.accept('Delete')
          expect(fake.app.alert).toBe(undefined)
          queries.push(JSON.parse(fake.app.on('POST /session/:session/element/:element/elements').at(-1)?.body ?? '{}').value)
          await desk.locator({ by: 'testId', value: 'sign-in-button' }).click()
        },
      })
      assert.equal(verdict.status, 'passed', verdict.failure?.message)
      assert.deepEqual(queries, ['elementType == 9 AND label == "Delete"'])
      assert.equal(fake.app.on(click).length, 2)
      assert.equal(fake.app.requests.some((request) => request.route.includes('/alert/')), false, "the macOS runner's alert routes are never used")
      assert.deepEqual((await finish()).observed ?? [], [])
      assert.deepEqual(actionsOf(events), [
        ['action.completed', 'nativeAlert', undefined],
        ['action.completed', 'click', undefined],
      ])
    })

    const keyboardRefused = "Not supported: keyboard\nRetest's macOS app driver cannot show or dismiss a software keyboard, which a macOS app does not have.\nRun this test on a target whose driver can show or dismiss the software keyboard."
    const deskRefusals: [string, (desk: AppPage) => Promise<void>, string][] = [
      ['swipe', (desk) => desk.swipe('up'), "Not supported: swipe\nRetest's macOS app driver cannot swipe in a macOS app.\nUse scroll()."],
      ['keyboard.wait', (desk) => desk.keyboard.wait(), keyboardRefused],
      ['keyboard.dismiss', (desk) => desk.keyboard.dismiss(), keyboardRefused],
    ]
    for (const [call, act, message] of deskRefusals) {
      test(`on macOS, ${call}() is refused as unsupported and sends no input`, async (t) => {
        const { fake, events, run, app, finish } = await nativeHarness(t, 'macos', deskSignIn)
        const verdict = await run.runTest({ apps: [app], body: (context) => act(appOf(context, app)) })
        assert.equal(verdict.status, 'failed')
        assert.equal(verdict.failure?.class, 'unsupported')
        assert.equal(verdict.failure?.message, message)
        assert.deepEqual(fake.app.on(actions), [])
        assert.deepEqual(fake.app.on(click), [])
        assert.deepEqual((await finish()).observed?.map((problem) => problem.class), ['unsupported'])
        assert.equal(actionsOf(events).length, 1)
      })
    }

    test('a web page refuses each native command by name, and the page receives none of them', async () => {
      const scripted = await scriptedTest()
      const commands = [
        { kind: 'swipe', direction: 'up' },
        { kind: 'nativeKeyboard', operation: 'dismiss' },
        { kind: 'nativeAlert', operation: 'accept', button: 'OK' },
      ] as const
      const refused = [
        ['swipe', 'The fake browser cannot swipe.\nUse scroll(), or run this test on a phone target.'],
        ['keyboard', 'The fake browser cannot show or dismiss the software keyboard.\nRun this test on a target whose driver can show or dismiss the software keyboard.'],
        ['alerts', "The fake browser cannot answer the system's alerts.\nRun this test on a target whose driver can answer the system's alerts."],
      ] as const
      for (const [index, command] of commands.entries()) {
        const answer = await scripted.command(index + 1, command)
        const [capability, words] = refused[index] ?? ['', '']
        assert.deepEqual(answer, { ok: false, failure: { class: 'unsupported', message: `Not supported: ${capability}\n${words}`, details: { capability, driver: 'playwright', drives: 'chromium', inputSent: false } } })
      }
      assert.deepEqual(scripted.page.commandTokens, [])
      assert.deepEqual((await scripted.finish()).observed?.map((problem) => problem.class), ['unsupported', 'unsupported', 'unsupported'])
    })
  })
})

describe('secret', () => {
  test('prints as {{name}} however it is turned into text', () => {
    const password = secret('password')
    assert.equal(password.name, 'password')
    assert.equal(String(password), '{{password}}')
    assert.equal(`${password}`, '{{password}}')
    assert.equal('p=' + password, 'p={{password}}')
    assert.equal(JSON.stringify(password), '"{{password}}"')
    assert.equal(JSON.stringify({ login: { password } }), '{"login":{"password":"{{password}}"}}')
    assert.equal(inspect(password), '{{password}}')
    assert.equal(inspect({ password }), '{ password: {{password}} }')
    assert.equal(format('%s %o', password, password), '{{password}} {{password}}')
  })

  test('holds nothing but its name, and no enumerable property', () => {
    const code = secret('code')
    assert.deepEqual(Object.keys(code), [])
    assert.deepEqual(Object.getOwnPropertyNames(code), [])
    assert.deepEqual(Object.getOwnPropertySymbols(code), [])
  })

  test('a name that is not text is a usage error, recorded against the running test', async () => {
    assert.throws(() => Reflect.apply(secret, undefined, [42]), (error: unknown) => {
      assert.ok(error instanceof RetestError)
      assert.equal(error.failure.class, 'usage')
      assert.equal(error.failure.message, 'secret() takes the name of a secret from the config, received 42.')
      return true
    })
    const { runPage } = inProcessRun(file, pageWithText(''))
    const verdict = await runPage(() => {
      try {
        Reflect.apply(secret, undefined, [''])
      } catch {
        // Swallowed on purpose: the test still fails.
      }
      expect(1).toBe(1)
    })
    assert.equal(verdict.failure?.class, 'usage')
    assert.equal(verdict.failure?.message, "secret() takes the name of a secret from the config, received ''.")
    assert.equal(verdict.failure?.location?.file, file)
  })

  test('expect refuses a secret at run time too, since it cannot be compared or printed', async () => {
    const { runPage, events } = inProcessRun(file, pageWithText(''))
    const verdict = await runPage(() => {
      const password: unknown = secret('password')
      expect.soft(password).toBe('hunter2')
    })
    assert.equal(verdict.failure?.class, 'usage')
    assert.equal(verdict.failure?.message, 'A secret cannot be compared or printed.')
    assert.deepEqual(events(), [], 'no assertion was reported')
  })
})

describe('Operation', () => {
  test('await marks it observed and passes its value through', async () => {
    const operation = new Operation<number>()
    assert.equal(operation.observed, false)
    operation.resolve(7)
    assert.equal(await operation, 7)
    assert.equal(operation.observed, true)
    assert.equal(operation.settled, true)
  })

  test('Promise.all, .catch and .finally each mark it observed', async () => {
    const all = new Operation<void>()
    const caught = new Operation<void>()
    const finished = new Operation<void>()
    for (const operation of [all, caught, finished]) operation.resolve()
    await Promise.all([all])
    await caught.catch(() => undefined)
    await finished.finally(() => undefined)
    assert.deepEqual([all.observed, caught.observed, finished.observed], [true, true, true])
  })

  test('a deferred operation starts on its first observation, once', async () => {
    let starts = 0
    const operation: Operation<string> = new Operation(() => {
      starts++
      operation.resolve('done')
    })
    assert.equal(operation.started, false)
    await Promise.resolve()
    assert.equal(starts, 0, 'creating it does not start it')
    assert.equal(await operation, 'done')
    await operation
    assert.equal(starts, 1)
    assert.equal(operation.started, true)
  })

  test('void leaves it unobserved and unstarted', async () => {
    let started = false
    const operation = new Operation<void>(() => {
      started = true
    })
    void operation
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(operation.observed, false)
    assert.equal(started, false)
  })

  test('an unobserved rejection is not reported as unhandled', async () => {
    const unhandled: unknown[] = []
    const listener = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', listener)
    try {
      new Operation<void>().reject(new Error('recorded elsewhere'))
      await new Promise((resolve) => setTimeout(resolve, 10))
      assert.deepEqual(unhandled, [])
    } finally {
      process.off('unhandledRejection', listener)
    }
  })

  test('settles once; later calls change nothing', async () => {
    const operation = new Operation<string>()
    operation.resolve('first')
    operation.reject(new Error('late'))
    operation.resolve('second')
    assert.equal(await operation, 'first')
  })

  test('promises derived from it are ordinary promises', () => {
    const operation = new Operation<void>()
    const derived = operation.then(() => undefined)
    assert.equal(Object.getPrototypeOf(derived), Promise.prototype)
    operation.resolve()
  })
})
