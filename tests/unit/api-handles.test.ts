import type { Responder } from '../support/api/in-process-run.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { expect, secret } from '../../src/index.ts'
import { callLoosely } from '../support/api/call-loosely.ts'
import { appOf, inProcessRun, pageWithText } from '../support/api/in-process-run.ts'

const file = 'tests/unit/api-handles.test.ts'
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

  // Each is a call as JavaScript may make it: [what, the object, the method, its arguments, the message].
  const misuses: [string, 'page' | 'locator', string, unknown[], string][] = [
    ['an unknown role', 'page', 'getByRole', ['buton'], "getByRole() takes an ARIA role such as 'button', received 'buton'."],
    [
      'an unknown role option',
      'page',
      'getByRole',
      ['button', { nam: 'Save' }],
      "getByRole() options take name, description, exact, checked, disabled, expanded, includeHidden, level, pressed and selected, received { nam: 'Save' }.",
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
    ['a visible on locator(), which only filter() takes', 'page', 'locator', ['li', { visible: true }], 'locator() options take has, hasNot, hasText and hasNotText, received { visible: true }.'],
    ['a filter option that is not one of filter()', 'locator', 'filter', [{ hastext: 'Milk' }], "filter() options take has, hasNot, hasText, hasNotText and visible, received { hastext: 'Milk' }."],
    ['a filter option that is not one', 'page', 'locator', ['li', { hastext: 'Milk' }], "locator() options take has, hasNot, hasText and hasNotText, received { hastext: 'Milk' }."],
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

  test('a locator chosen once chooses again from what it kept, as a step of its own (C-008)', async () => {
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

  test("phase D's finders make the recipes the runner reads, in the order they were called", async () => {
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

