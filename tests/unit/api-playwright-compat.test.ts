import type { ResolveFnOutput, ResolveHookContext } from 'node:module'
import type { LeftOutMember, LeftOutOwner } from '../../src/api/left-out.ts'
import type { PageCommand } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { describe, test as check } from 'node:test'
import { pathToFileURL } from 'node:url'
import { AppContext, AppFrame, AppLocator, AppPage } from '../../src/api/app-page.ts'
import { RetestError } from '../../src/api/failure.ts'
import { isLeftOut, leftOutMembers, leftOutMessage, leftOutOptionMessage, leftOutOptions } from '../../src/api/left-out.ts'
import { validateConfig } from '../../src/config/validate.ts'
import { test as retestTest } from '../../src/index.ts'
import { playwrightSpecifiers, projectResolver } from '../../src/loader/resolve.ts'
import defaultPlaywrightTest, { expect as playwrightExpect, test as playwrightTest } from '../../src/playwright/index.ts'
import { guard, unguarded } from '../../src/playwright/not-yet.ts'
import { fixturesOf } from '../../src/playwright/test.ts'
import { gotoSchemeRefusal, leftOutSentence } from '../../src/protocol/left-out.ts'
import { rawAccessHas } from '../../src/protocol/raw-access.ts'
import { callLoosely } from '../support/api/call-loosely.ts'
import { inProcessRun, pageWithText } from '../support/api/in-process-run.ts'

const file = 'tests/unit/api-playwright-compat.test.ts'
const releaseChecklistPage = pageWithText('Release checklist')
const savedPage = pageWithText('Saved')
const notYet = (member: string): string => `${member} is not supported yet by Retest's Playwright compatibility.`

function thrownBy(work: () => unknown): RetestError {
  try {
    work()
  } catch (error) {
    assert.ok(error instanceof RetestError, String(error))
    return error
  }
  return assert.fail('nothing was thrown')
}

// Every member Playwright gives a page, a locator, a frame locator and a browser context is one Retest builds or one it
// refuses by name, with what to use instead where Retest has something, never "x is not a function".
describe('Playwright API member coverage contract', () => {
  const declarations = readFileSync(join(dirname(createRequire(import.meta.url).resolve('playwright-core')), 'types', 'types.d.ts'), 'utf8')

  function membersOf(name: string): string[] {
    const start = declarations.search(new RegExp(`^export interface ${name} \\{`, 'm'))
    assert.ok(start >= 0, `Playwright declares ${name}`)
    let depth = 0
    let end = declarations.indexOf('{', start)
    do {
      const character = declarations[end]
      if (character === '{') depth += 1
      if (character === '}') depth -= 1
      end += 1
    } while (depth > 0 && end < declarations.length)
    const body = declarations.slice(declarations.indexOf('{', start) + 1, end - 1).replace(/\/\*\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    const members = new Set<string>()
    let level = 0
    for (const line of body.split('\n')) {
      const named = level === 0 ? /^\s*(\w+)\??\s*[(<:]/.exec(line)?.[1] : undefined
      if (named !== undefined) members.add(named)
      for (const character of line) {
        if (character === '{' || character === '(') level += 1
        if (character === '}' || character === ')') level -= 1
      }
    }
    return [...members].sort()
  }

  const selectorReads = ['getAttribute', 'textContent', 'innerText', 'inputValue', 'isVisible', 'isHidden', 'isEnabled', 'isDisabled', 'isEditable', 'isChecked']
  const madeWithEach: Readonly<Record<string, readonly string[]>> = { Page: ['keyboard', 'mouse', 'clock', 'request', 'localStorage', 'sessionStorage', ...selectorReads], BrowserContext: ['request', 'cookies', 'addCookies', 'clearCookies', 'storageState', 'setStorageState'] }

  const owners = [
    ['Page', AppPage.prototype],
    ['Locator', AppLocator.prototype],
    ['FrameLocator', AppFrame.prototype],
    ['BrowserContext', AppContext.prototype],
  ] as const

  for (const [name, prototype] of owners) {
    check(`every member of Playwright's ${name} is one Retest builds or refuses by name`, () => {
      const members = membersOf(name)
      assert.ok(members.length > 5, `the members of ${name} were read: ${members.join(', ')}`)
      const neither = members.filter((member) => !(member in prototype) && !(madeWithEach[name] ?? []).includes(member))
      assert.deepEqual(neither, [], `members of Playwright's ${name} Retest neither builds nor refuses`)
    })
  }

  check('a member a test might reach for says what to use instead', () => {
    const said = (owner: 'page' | 'locator' | 'context', name: string): string => {
      const member = leftOutMembers[owner].find((each) => each.name === name)
      assert.ok(member !== undefined, `${owner}.${name} is refused by name`)
      return leftOutMessage(owner, member)
    }
    assert.equal(
      said('page', 'evaluate'),
      'page.evaluate() is not in Retest: a script skips real input (R7) and lets the test judge the page (R6). '
        + 'Check what the page shows with expect() instead. Raw Playwright access has page.evaluate(): give the test { raw: true } and call page.raw().',
    )
    assert.match(said('locator', 'innerHTML'), /^locator\.innerHTML\(\) is not in Retest: it hands the test the element's HTML, where what was typed into a field can hide\. Check what the element shows with toHaveText\(\)\. Raw Playwright access has locator\.innerHTML\(\)/)
    assert.match(said('page', 'waitForSelector'), /^page\.waitForSelector\(\) is not in Retest\. Wait for the element with expect\(locator\)\.toBeVisible\(\), or with locator\.waitFor\(\)\./)
    assert.match(said('page', 'click'), /^page\.click\(\) is not in Retest\. Find the element with a locator, such as page\.getByRole\(\), and call its click\(\)\./)
    assert.match(said('context', 'newPage'), /^context\.newPage\(\) is not in Retest\. Give the test a second app in retest\.config\.ts, or wait for a window the page opens with page\.popup\(\)\./)
  })
})

// Every member of Playwright's that Retest leaves out fails by name on Retest's own object.
describe('a member Retest leaves out', () => {
  function use(target: object, member: LeftOutMember): unknown {
    const value: unknown = Reflect.get(target, member.name)
    if (member.read === true) return value
    assert.equal(typeof value, 'function', member.name)
    return typeof value === 'function' ? Reflect.apply(value, target, []) : undefined
  }

  const owners: readonly Extract<LeftOutOwner, 'page' | 'locator' | 'frameLocator' | 'context'>[] = ['page', 'locator', 'frameLocator', 'context']

  for (const owner of owners) {
    for (const member of leftOutMembers[owner]) {
      check(`${owner}.${member.name} fails by name inside a test, with the raw access sentence, and sends nothing`, async () => {
        const { runPage, commands } = inProcessRun(file, releaseChecklistPage)
        const verdict = await runPage(({ page: handle }) => {
          const target = { page: handle, locator: handle.getByTestId('save'), frameLocator: handle.frameLocator('iframe'), context: handle.context() }[owner]
          return use(target, member)
        })
        assert.equal(verdict.failure?.class, 'unsupported', `${owner}.${member.name}`)
        assert.equal(verdict.failure?.message, leftOutMessage(owner, member))
        assert.match(verdict.failure?.message ?? '', / is not in Retest[.:]/)
        assert.match(verdict.failure?.message ?? '', /Raw Playwright access has \S+: give the test \{ raw: true \} and call page\.raw\(\)\.$/)
        assert.doesNotMatch(verdict.failure?.message ?? '', /is not a function/)
        assert.deepEqual(verdict.failure?.details, { member: `${owner}.${member.name}` })
        assert.equal(verdict.failure?.location?.file, file, 'located at the line that used it')
        assert.deepEqual(commands, [])
      })
    }
  }

  for (const [owner, target] of [
    ['test', retestTest],
    ['test.describe', retestTest.describe],
    ['test.step', retestTest.step],
  ] as const) {
    for (const member of leftOutMembers[owner]) {
      check(`${owner}.${member.name} fails by name while a file loads, and says nothing of raw access, which has no test runner`, () => {
        const error = thrownBy(() => use(target, member))
        assert.equal(error.failure.class, 'unsupported')
        assert.equal(error.failure.message, leftOutMessage(owner, member))
        assert.doesNotMatch(error.failure.message, /Raw Playwright access/)
      })
    }
  }

  // runBeforeUnload stays out, refused as a left-out option is.
  check('page.close({ runBeforeUnload }) fails by name, with any value, and closes nothing', async () => {
    for (const value of [true, false]) {
      const { runPage, commands } = inProcessRun(file, releaseChecklistPage)
      const verdict = await runPage(({ page: handle }) => Reflect.apply(Reflect.get(handle, 'close'), handle, [{ runBeforeUnload: value }]))
      assert.equal(verdict.failure?.class, 'unsupported')
      assert.equal(
        verdict.failure?.message,
        "page.close({ runBeforeUnload }) is not in Retest. Retest's close() runs the page's beforeunload handlers first, as a person closing it would. Leave the option out. Raw Playwright access has page.close({ runBeforeUnload }): give the test { raw: true } and call page.raw().",
      )
      assert.deepEqual(verdict.failure?.details, { member: 'page.close({ runBeforeUnload })' })
      assert.deepEqual(commands, [])
    }
    const close = leftOutOptions.find((entry) => entry.member === 'page.close')
    assert.ok(close !== undefined)
    assert.equal(leftOutOptionMessage(close), "page.close({ runBeforeUnload }) is not in Retest. Retest's close() runs the page's beforeunload handlers first, as a person closing it would. Leave the option out. Raw Playwright access has page.close({ runBeforeUnload }): give the test { raw: true } and call page.raw().")
  })

  check('reads as Playwright names it, says why where that helps, and what to use instead', () => {
    assert.equal(
      leftOutMessage('page', { name: 'evaluate', why: 'a script skips real input (R7) and lets the test judge the page (R6)', instead: 'Check what the page shows with expect() instead.' }),
      'page.evaluate() is not in Retest: a script skips real input (R7) and lets the test judge the page (R6). '
        + 'Check what the page shows with expect() instead. Raw Playwright access has page.evaluate(): give the test { raw: true } and call page.raw().',
    )
    assert.equal(leftOutMessage('page', { name: 'coverage', read: true }), 'page.coverage is not in Retest. Raw Playwright access has page.coverage: give the test { raw: true } and call page.raw().')
    assert.equal(leftOutMessage('test', { name: 'use', instead: 'Set it in retest.config.ts.' }), 'test.use() is not in Retest. Set it in retest.config.ts.')
  })

  check("is none of the members Retest has, stays out of every object's own keys, and keeps instanceof", async () => {
    const prototypes: Readonly<Record<(typeof owners)[number], object>> = { page: AppPage.prototype, locator: AppLocator.prototype, frameLocator: AppFrame.prototype, context: AppContext.prototype }
    for (const owner of owners) {
      for (const member of leftOutMembers[owner]) {
        const descriptor = Object.getOwnPropertyDescriptor(prototypes[owner], member.name)
        assert.ok(descriptor !== undefined && descriptor.enumerable === false, `${owner}.${member.name} is a refusing member of its own`)
        assert.ok(isLeftOut(prototypes[owner], member.name), `${owner}.${member.name}`)
      }
    }
    assert.equal(isLeftOut(AppPage.prototype, 'goto'), false)
    const { runPage } = inProcessRun(file, releaseChecklistPage)
    const verdict = await runPage(({ page: handle }) => {
      assert.ok(handle instanceof AppPage)
      assert.deepEqual(Object.keys(handle).filter((key) => leftOutMembers.page.some((member) => member.name === key)), [])
    })
    assert.equal(verdict.failure, undefined)
  })

  check("a Playwright file keeps the compatibility's own wording for each", async () => {
    const { runPage } = inProcessRun(file, releaseChecklistPage)
    const messages: string[] = []
    const verdict = await runPage(({ page: handle }) => {
      const guarded = guard(handle, 'page')
      assert.equal('evaluate' in guarded, false)
      for (const member of leftOutMembers.page) {
        try {
          Reflect.get(guarded, member.name)
          messages.push(`page.${member.name} was read`)
        } catch (error) {
          messages.push(error instanceof RetestError ? error.failure.message : String(error))
        }
      }
    })
    assert.deepEqual(messages, leftOutMembers.page.map((member) => `page.${member.name} is not supported yet by Retest's Playwright compatibility.`))
    assert.equal(verdict.failure?.message, "page.evaluate is not supported yet by Retest's Playwright compatibility.")
  })
})

describe('the rows Retest leaves out', () => {
  const raw = (what: string): string => `Raw Playwright access has ${what}: give the test { raw: true } and call page.raw().`

  async function refusedIn(use: (handle: Parameters<Parameters<ReturnType<typeof inProcessRun>['runPage']>[0]>[0]['page']) => unknown): Promise<{ readonly failure: { readonly class: string; readonly message: string; readonly details?: unknown } | undefined; readonly sent: number }> {
    const { runPage, commands } = inProcessRun(file, releaseChecklistPage)
    const verdict = await runPage(({ page: handle }) => use(handle))
    return { failure: verdict.failure, sent: commands.length }
  }

  function call(target: unknown, method: string, args: readonly unknown[]): unknown {
    const value: unknown = Reflect.get(Object(target), method)
    assert.equal(typeof value, 'function', method)
    return typeof value === 'function' ? Reflect.apply(value, target, args) : undefined
  }

  check("dragTo()'s sourcePosition, targetPosition and trial are refused by name, with where Retest presses, and nothing is sent", async () => {
    const centre = "Retest presses at the element's centre and drops at the target's centre."
    for (const [option, instead] of [
      ['sourcePosition', centre],
      ['targetPosition', centre],
      ['trial', 'Check the element with expect() instead.'],
    ] as const) {
      const { failure, sent } = await refusedIn((handle) => call(handle.getByTestId('card'), 'dragTo', [handle.getByTestId('slot'), { [option]: option === 'trial' ? true : { x: 1, y: 1 } }]))
      const what = `locator.dragTo({ ${option} })`
      assert.equal(failure?.class, 'unsupported', option)
      assert.equal(failure?.message, `${what} is not in Retest. ${instead} ${raw(what)}`)
      assert.equal(sent, 0)
    }
    const { failure } = await refusedIn((handle) => call(handle.getByTestId('card'), 'dragTo', [handle.getByTestId('slot'), { delay: 5 }]))
    assert.equal(failure?.message, 'Unknown dragTo() option "delay". Its options are steps and timeout.')
  })

  check("a download's and a file picker's rarer members are refused by name, never a TypeError", () => {
    assert.deepEqual(
      leftOutMembers.download.map((member) => leftOutMessage('download', member)),
      [
        `download.url() is not in Retest. ${raw('download.url()')}`,
        `download.failure() is not in Retest. ${raw('download.failure()')}`,
        `download.cancel() is not in Retest. ${raw('download.cancel()')}`,
        `download.createReadStream() is not in Retest. Read the saved file at download.path(). ${raw('download.createReadStream()')}`,
        `download.delete() is not in Retest. ${raw('download.delete()')}`,
        `download.page() is not in Retest. ${raw('download.page()')}`,
      ],
    )
    assert.deepEqual(
      leftOutMembers.fileChooser.map((member) => leftOutMessage('fileChooser', member)),
      [
        `fileChooser.element() is not in Retest. ${raw('fileChooser.element()')}`,
        `fileChooser.page() is not in Retest. ${raw('fileChooser.page()')}`,
        `fileChooser.isMultiple() is not in Retest. Read chooser.multiple. ${raw('fileChooser.isMultiple()')}`,
      ],
    )
  })

  check("test.step()'s timeout and box are refused by name, and say nothing of raw access, which has no test runner", async () => {
    for (const [option, instead] of [
      ['timeout', 'Leave the option out: the step has the time its test has left.'],
      ['box', 'Leave the option out.'],
    ] as const) {
      const { failure } = await refusedIn(() => call(retestTest, 'step', ['saves', () => undefined, { [option]: option === 'box' ? true : 1000 }]))
      assert.equal(failure?.class, 'unsupported', option)
      assert.equal(failure?.message, `test.step(name, body, { ${option} }) is not in Retest. ${instead}`)
    }
    const { failure } = await refusedIn(() => call(retestTest, 'step', ['saves', () => undefined, 'extra']))
    assert.equal(failure?.message, 'test.step() takes a name and a function: test.step(name, fn).')
  })

  check('goto() to an address that is neither http nor https says so on every driver, with the raw access sentence', () => {
    assert.equal(gotoSchemeRefusal('data:'), `goto() to a data: address is not in Retest: goto opens http and https addresses. ${raw('goto() to a data: address')}`)
    assert.equal(gotoSchemeRefusal('file:'), `goto() to a file: address is not in Retest: goto opens http and https addresses. ${raw('goto() to a file: address')}`)
  })

  check("a browser target's rarer launch and context options are refused by name, and say nothing of raw access", () => {
    const keys = { bypassCSP: true, javaScriptEnabled: false, contrast: 'more', slowMo: 50, downloadsPath: '/tmp', args: ['--no-sandbox'], ignoreDefaultArgs: true, firefoxUserPrefs: {} }
    const result = validateConfig({ apps: { web: { browser: 'chromium', baseUrl: 'http://127.0.0.1:4173', ...keys } } }, '/work/retest.config.ts')
    assert.ok(!result.ok)
    const sandbox = 'it can turn off the sandbox or the popup blocker, or open a debugging port'
    assert.deepEqual(result.failure.message.split('\n').slice(1).map((line) => line.trim()), [
      'apps.web.bypassCSP: bypassCSP is not in Retest.',
      'apps.web.javaScriptEnabled: javaScriptEnabled is not in Retest.',
      'apps.web.contrast: contrast is not in Retest.',
      'apps.web.slowMo: slowMo is not in Retest.',
      "apps.web.downloadsPath: downloadsPath is not in Retest. A download's path() and saveAs() give its file.",
      `apps.web.args: args is not in Retest: ${sandbox}.`,
      `apps.web.ignoreDefaultArgs: ignoreDefaultArgs is not in Retest: ${sandbox}.`,
      `apps.web.firefoxUserPrefs: firefoxUserPrefs is not in Retest: ${sandbox}.`,
    ])
    assert.equal(leftOutSentence({ what: 'slowMo', raw: false }), 'slowMo is not in Retest.')
  })

  check('page.frame(name) and page.frame({ name, url }) are refused by name, with how Retest opens a frame', async () => {
    const instead = `Open the frame by its element, as in page.frame(page.locator('iframe[name="payment"]')).`
    for (const [argument, what] of [
      ['payment', 'page.frame(name)'],
      [{ name: 'payment' }, 'page.frame({ name })'],
      [{ url: /checkout/ }, 'page.frame({ url })'],
    ] as const) {
      const { failure, sent } = await refusedIn((handle) => call(handle, 'frame', [argument]))
      assert.equal(failure?.class, 'unsupported', what)
      assert.equal(failure?.message, `${what} is not in Retest. ${instead} ${raw(what)}`)
      assert.equal(sent, 0)
    }
  })
})

describe("Retest's Playwright compatibility layer", () => {
  type GuardedPage = ReturnType<typeof guard<Parameters<Parameters<ReturnType<typeof inProcessRun>['runPage']>[0]>[0]['page']>>

  async function failureOf(use: (page: Parameters<Parameters<ReturnType<typeof inProcessRun>['runPage']>[0]>[0]['page']) => unknown): Promise<string | undefined> {
    const verdict = await inProcessRun(file, savedPage).runPage(({ page }) => use(page))
    return verdict.failure?.message
  }

  function isObject(value: unknown): value is object {
    return typeof value === 'object' && value !== null
  }

  function selects(commands: readonly PageCommand[]): unknown[] {
    return commands.map((command) => (command.kind === 'select' ? [command.kind, command.choices, command.multiple] : [command.kind]))
  }

  describe("a page under Retest's Playwright compatibility", () => {
    check('a member Retest does not have fails the test by name, as unsupported, at the line that used it', async () => {
      const { runPage } = inProcessRun(file, savedPage)
      const verdict = await runPage(({ page }) => {
        Reflect.get(guard(page, 'page'), 'dragAndDrop')
      })
      assert.equal(verdict.failure?.class, 'unsupported')
      assert.equal(verdict.failure?.message, notYet('page.dragAndDrop'))
      assert.equal(verdict.failure?.location?.file, file)
    })

    check('says what to use instead where Retest has an answer', async () => {
      assert.equal(await failureOf((page) => Reflect.get(guard(page, 'page').getByTestId('saved-task'), 'type')), `${notYet('locator.type')} Use fill(), or pressSequentially() to type key by key.`)
    })

    check("Playwright's finders take its options and its rules, a locator inside an option included", async () => {
      const { runPage, commands } = inProcessRun(file, savedPage)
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
      const { runPage, commands } = inProcessRun(file, savedPage)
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
      const cases: [string, (page: GuardedPage) => unknown][] = [
        ['page.reload({ referer })', (page) => callLoosely(page, 'reload', [{ referer: 'https://example.com/' }])],
        ['locator.click({ force })', (page) => callLoosely(page.getByTestId('save'), 'click', [{ force: true }])],
        ['locator.fill(value, { noWaitAfter })', (page) => callLoosely(page.getByTestId('title'), 'fill', ['x', { noWaitAfter: true }])],
        ['locator.press(key, { noWaitAfter })', (page) => callLoosely(page.getByTestId('title'), 'press', ['Enter', { noWaitAfter: true }])],
        ['page.keyboard.type(text, { timeout })', (page) => callLoosely(page.keyboard, 'type', ['Ada', { timeout: 10 }])],
        ['page.getByText(text, { ignoreCase })', (page) => callLoosely(page, 'getByText', ['Saved', { ignoreCase: true }])],
        ['page.locator(selector, { visible })', (page) => callLoosely(page, 'locator', ['li', { visible: true }])],
        ['page.goto(url, options, …)', (page) => Reflect.apply(Reflect.get(page, 'goto'), page, ['/', {}, 'extra'])],
      ]
      for (const [member, use] of cases) {
        const { runPage, commands } = inProcessRun(file, savedPage)
        const verdict = await runPage(({ page }) => use(guard(page, 'page')))
        assert.equal(verdict.failure?.message, notYet(member), member)
        assert.deepEqual(commands, [], `${member} sent nothing`)
      }
      const { runPage, sent } = inProcessRun(file, savedPage)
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
      const { runPage, sent } = inProcessRun(file, savedPage)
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

    check("the pointer and keyboard members and options run under Playwright's names: a double click, a click's options, typing key by key and the keyboard's members", async () => {
      const { runPage, sent } = inProcessRun(file, savedPage)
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
      const { runPage } = inProcessRun(file, savedPage)
      const verdict = await runPage(({ page }) => {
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
      const { runPage, messages } = inProcessRun(file, savedPage)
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
      const answers = (command: Parameters<typeof savedPage>[0]) => {
        if (command.kind === 'observePage') return { ok: true, kind: 'observePage', observation: { url: 'http://127.0.0.1:4173/tasks', title: 'Tasks' }, baseUrl: 'http://127.0.0.1:4173/' } as const
        return savedPage(command, 'page')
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
      const { runPage } = inProcessRun(file, savedPage)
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
      assert.equal(thrownBy(() => Reflect.get(playwrightTest, 'use')).failure.message, notYet('test.use'))
      assert.equal(thrownBy(() => Reflect.get(playwrightTest.describe, 'serial')).failure.message, notYet('test.describe.serial'))
      assert.equal(thrownBy(() => Reflect.get(playwrightTest, 'skip')).failure.class, 'unsupported')
    })

    check("test.step's options are refused, not dropped", () => {
      assert.equal(thrownBy(() => Reflect.apply(playwrightTest.step, undefined, ['saves', () => {}, { box: true }])).failure.message, notYet('test.step(title, body, options)'))
    })

    check('test and describe accept { tag } details, and unsupported details or titled hooks are refused by name', () => {
      assert.equal(thrownBy(() => Reflect.apply(playwrightTest, undefined, ['annotated', { annotation: { type: 'issue' } }, () => {}])).failure.message, notYet('test(title, { annotation }, body)'))
      assert.equal(thrownBy(() => Reflect.apply(playwrightTest.describe, undefined, ['annotated', { annotation: { type: 'issue' } }, () => {}])).failure.message, notYet('test.describe(title, { annotation }, body)'))
      assert.equal(thrownBy(() => Reflect.apply(playwrightTest, undefined, ['bad', 'not-an-object', () => {}])).failure.message, notYet('test(title, details, body)'))
      assert.equal(thrownBy(() => Reflect.apply(playwrightTest.beforeEach, undefined, ['signs in', () => {}])).failure.message, notYet('test.beforeEach(title, body)'))
      // Passing { tag } reaches Retest's test registration instead of throwing unsupported.
      assert.equal(thrownBy(() => playwrightTest('tagged', { tag: '@smoke' }, () => {})).failure.class, 'usage')
      assert.equal(thrownBy(() => playwrightTest.describe('tagged suite', { tag: ['@smoke', '@fast'] }, () => {})).failure.class, 'usage')
    })

    check("the page fixture finds by Playwright's rules: any part of a text in any case unless exact is true, and every locator from it, chained or picked, says so", async () => {
      const { runPage, sent } = inProcessRun(file, savedPage)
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

    check('a fixture other than page and request fails by name, request is the page\'s own, and page is guarded once, though the context is frozen', () => {
      const page = { goto: () => {}, request: { get: () => {} } }
      const fixtures = fixturesOf(Object.freeze({ page }))
      assert.ok(typeof fixtures === 'object' && fixtures !== null)
      const guarded: unknown = Reflect.get(fixtures, 'page')
      assert.equal(unguarded(guarded), page)
      assert.equal(Reflect.get(fixtures, 'page'), guarded)
      assert.equal(thrownBy(() => Reflect.get(fixtures, 'browser')).failure.message, notYet('The browser fixture'))
      assert.equal(Reflect.get(fixtures, 'request'), page.request)
      assert.equal(thrownBy(() => Reflect.get(fixtures, 'context')).failure.message, notYet('The context fixture'))
    })
  })

  describe("selectOption under Retest's Playwright compatibility", () => {
    check('an option named by its label or by its value goes to Retest’s selectOption, and { timeout } goes with it', async () => {
      const { runPage, commands } = inProcessRun(file, savedPage)
      const verdict = await runPage(async ({ page }) => {
        const guarded = guard(page, 'page')
        await callLoosely(guarded.getByLabel('Priority'), 'selectOption', [{ label: 'High' }])
        await callLoosely(guarded.getByLabel('Plan'), 'selectOption', [{ value: 'team' }, { timeout: 500 }])
        await callLoosely(guarded.getByLabel('Plan'), 'selectOption', [{ value: 'team', label: undefined }])
        await playwrightExpect(guarded.getByTestId('saved-task')).toBeVisible()
      })
      assert.equal(verdict.status, 'passed', verdict.failure?.message)
      assert.deepEqual(selects(commands), [
        ['select', [{ label: 'High' }], undefined],
        ['select', [{ value: 'team' }], undefined],
        ['select', [{ value: 'team' }], undefined],
        ['observe'],
      ])
    })

    check("a bare string, a list, an index and an option named two ways go to Retest's own selectOption, which answers the values it chose", async () => {
      const answering = (command: PageCommand): ReturnType<typeof savedPage> => (command.kind === 'select' ? { ok: true, kind: 'select', changed: true, values: ['high'] } : savedPage(command, ''))
      const { runPage, commands } = inProcessRun(file, answering)
      const answers: unknown[] = []
      const verdict = await runPage(async ({ page }) => {
        const priority = guard(page, 'page').getByLabel('Priority')
        answers.push(await callLoosely(priority, 'selectOption', ['High']))
        answers.push(await callLoosely(priority, 'selectOption', [[{ label: 'High' }, 'low']]))
        answers.push(await callLoosely(priority, 'selectOption', [{ index: 2 }, { timeout: 500 }]))
        answers.push(await callLoosely(priority, 'selectOption', [{ value: 'high', label: 'High' }]))
      })
      assert.equal(verdict.status, 'passed', verdict.failure?.message)
      const choices = (items: unknown[], multiple?: true) => ({ kind: 'select', locator: { by: 'label', text: 'Priority', exact: false }, choices: items, ...(multiple === undefined ? {} : { multiple }), method: 'selectOption' })
      assert.deepEqual(commands, [choices([{ text: 'High' }]), choices([{ label: 'High' }, { text: 'low' }], true), choices([{ index: 2 }]), choices([{ label: 'High', value: 'high' }])])
      assert.deepEqual(answers, [['high'], ['high'], ['high'], ['high']])
    })

    check('null and an option Retest has no answer for each fail by name and send nothing', async () => {
      const cases: [string, string, (page: GuardedPage) => unknown][] = [
        ['locator.selectOption(null)', 'usage', (page) => callLoosely(page.getByLabel('Priority'), 'selectOption', [null])],
        ['locator.selectOption(values, { force })', 'unsupported', (page) => callLoosely(page.getByLabel('Priority'), 'selectOption', [{ label: 'High' }, { force: true }])],
        ['locator.selectOption(values, options, …)', 'unsupported', (page) => callLoosely(page.getByLabel('Priority'), 'selectOption', [{ label: 'High' }, {}, 'extra'])],
      ]
      for (const [member, failed, use] of cases) {
        const { runPage, commands } = inProcessRun(file, savedPage)
        const verdict = await runPage(({ page }) => use(guard(page, 'page')))
        assert.equal(verdict.failure?.class, failed, member)
        if (failed === 'unsupported') assert.ok(verdict.failure?.message.startsWith(notYet(member)), `${member}: ${verdict.failure?.message}`)
        else assert.match(verdict.failure?.message ?? '', /^selectOption\(\) takes an option's value or label/)
        assert.deepEqual(commands, [], `${member} sent nothing`)
      }
    })

    check('a locator says it has selectOption, and anything other than an option goes to Retest’s own check', async () => {
      const { runPage, commands } = inProcessRun(file, savedPage)
      const verdict = await runPage(async ({ page }) => {
        const locator = guard(page, 'page').getByLabel('Priority')
        assert.ok('selectOption' in locator)
        await callLoosely(locator, 'selectOption', [42])
      })
      assert.equal(verdict.failure?.class, 'usage')
      assert.match(verdict.failure?.message ?? '', /^selectOption\(\) takes an option's value or label/)
      assert.deepEqual(commands, [])
    })
  })

  describe("what Playwright's calls answer and Retest's do not", () => {
    check('the response goto answers fails by name when read, at the line that reads it', async () => {
      for (const [member, use] of [
        ['The response page.goto() returns', async (page: GuardedPage) => Reflect.get(Object(await page.goto('/')), 'status')],
        ['The response page.reload() returns', async (page: GuardedPage) => Reflect.get(Object(await page.reload()), 'ok')],
        ['The response page.goBack() returns', async (page: GuardedPage) => Reflect.get(Object(await page.goBack()), 'url')],
        ['The response page.goForward() returns', async (page: GuardedPage) => Reflect.get(Object(await page.goForward()), 'headers')],
      ] as const) {
        const { runPage, commands } = inProcessRun(file, savedPage)
        const verdict = await runPage(({ page }) => use(guard(page, 'page')))
        assert.equal(verdict.failure?.class, 'unsupported', member)
        assert.equal(verdict.failure?.message, notYet(member))
        assert.equal(verdict.failure?.location?.file, file)
        assert.equal(commands.length, 1, `${member}: the call itself was sent once`)
      }
    })

    check('a test that awaits a call and leaves its answer alone passes, and printing or serialising the answer finds nothing', async () => {
      const { runPage, commands } = inProcessRun(file, savedPage)
      const verdict = await runPage(async ({ page }) => {
        const guarded = guard(page, 'page')
        const response = await guarded.goto('/')
        assert.equal(JSON.stringify(response), '{}')
        assert.equal(typeof response, 'object')
        const caught = await guarded.reload().catch(() => 'rejected')
        assert.notEqual(caught, 'rejected')
        await Promise.all([callLoosely(guarded.getByLabel('Plan'), 'selectOption', [{ value: 'team' }])])
        await playwrightExpect(guarded.getByTestId('saved-task')).toBeVisible()
      })
      assert.equal(verdict.status, 'passed', verdict.failure?.message)
      assert.deepEqual(commands.map((command) => command.kind), ['goto', 'reload', 'select', 'observe'])
    })

    check('a call nothing awaited is still reported as not awaited', async () => {
      const { runPage } = inProcessRun(file, savedPage)
      const verdict = await runPage(({ page }) => {
        void guard(page, 'page').goto('/')
      })
      assert.equal(verdict.failure?.class, 'not_awaited', verdict.failure?.message)
    })
  })

  describe("a row by name under Retest's Playwright compatibility", () => {
    check('reaches Retest as the file wrote it, on a page and on a locator, beside a row by position and other roles by name', async () => {
      const { runPage, commands } = inProcessRun(file, savedPage)
      const verdict = await runPage(async ({ page }) => {
        const guarded = guard(page, 'page')
        await guarded.getByRole('row', { name: 'Grace Hopper' }).click()
        await guarded.getByTestId('team').getByRole('row', { name: /Grace/ }).click()
        await guarded.getByRole('row').nth(2).getByRole('cell', { name: 'Grace Hopper' }).click()
        await guarded.getByRole('columnheader', { name: 'Role' }).click()
        await playwrightExpect(guarded.getByTestId('saved-task')).toBeVisible()
      })
      assert.equal(verdict.status, 'passed', verdict.failure?.message)
      assert.deepEqual(commands.map((command) => command.kind), ['click', 'click', 'click', 'click', 'observe'])
      assert.deepEqual(
        commands.slice(0, 2).map((command) => ('locator' in command ? command.locator : undefined)),
        [
          { by: 'role', role: 'row', name: 'Grace Hopper', exact: false },
          { by: 'role', role: 'row', name: { pattern: 'Grace', flags: '' }, within: [{ by: 'testId', value: 'team' }] },
        ],
      )
    })
  })

  describe("what a saved sign-in state needs under Retest's Playwright compatibility", () => {
    check('test.use and page.context fail by name', async () => {
      let refusal: unknown
      try {
        Reflect.get(playwrightTest, 'use')
      } catch (error) {
        refusal = error
      }
      assert.ok(refusal instanceof RetestError)
      assert.equal(refusal.failure.message, notYet('test.use'))
      const { runPage, commands } = inProcessRun(file, savedPage)
      const verdict = await runPage(({ page }) => Reflect.get(guard(page, 'page'), 'context'))
      assert.deepEqual([verdict.failure?.class, verdict.failure?.message], ['unsupported', notYet('page.context')])
      assert.deepEqual(commands, [])
    })
  })
})

describe("the project resolver's Playwright mapping and imports without an extension", () => {
  const own = 'file:///opt/retest/dist/loader/project.js'
  const ownFolderUrl = 'file:///opt/retest/dist/'
  const compatibility = 'retest/playwright'
  const context: ResolveHookContext = { conditions: ['node', 'import'], importAttributes: {}, parentURL: pathToFileURL(resolve('/work/tests/tasks.spec.ts')).href }
  const resolvedFolder = `${pathToFileURL(resolve('/resolved')).href}/`

  function resolving(known: readonly string[], code = 'ERR_MODULE_NOT_FOUND') {
    const asked: [string, Partial<ResolveHookContext> | undefined][] = []
    const next = (specifier: string, given?: Partial<ResolveHookContext>): ResolveFnOutput => {
      asked.push([specifier, given])
      if (known.includes(specifier)) return { url: `${resolvedFolder}${specifier}` }
      throw Object.assign(new Error(`Cannot find module ${specifier}`), { code })
    }
    return { asked, next }
  }

  check("Playwright's specifiers resolve to Retest's own subpath, as a module of this copy imports it", () => {
    const hook = projectResolver({ ownUrl: own, ownFolderUrl, playwright: compatibility })
    const { asked, next } = resolving([compatibility, 'node:fs'])
    assert.deepEqual([...playwrightSpecifiers], ['@playwright/test', 'playwright/test'])
    for (const specifier of playwrightSpecifiers) assert.equal(hook(specifier, context, next).url, `${resolvedFolder}${compatibility}`)
    hook('node:fs', context, next)
    assert.deepEqual(asked, [
      [compatibility, { ...context, parentURL: own }],
      [compatibility, { ...context, parentURL: own }],
      ['node:fs', context],
    ])
  })

  check('a relative import without its extension resolves to the file, then to the folder index, in that order', () => {
    const hook = projectResolver({ ownUrl: own, ownFolderUrl, playwright: compatibility })
    const resolvedFile = resolving(['./helper.ts'])
    assert.equal(hook('./helper', context, resolvedFile.next).url, `${resolvedFolder}./helper.ts`)
    assert.deepEqual(resolvedFile.asked.map(([specifier]) => specifier), ['./helper', './helper.ts'])
    const folder = resolving(['../pages/index.ts'], 'ERR_UNSUPPORTED_DIR_IMPORT')
    assert.equal(hook('../pages', context, folder.next).url, `${resolvedFolder}../pages/index.ts`)
    assert.deepEqual(folder.asked.map(([specifier]) => specifier), ['../pages', '../pages.ts', '../pages.tsx', '../pages.js', '../pages.jsx', '../pages.mts', '../pages.mjs', '../pages/index.ts'])
  })

  check('an import that names its file is asked for once, and one nothing answers fails as it first did', () => {
    const hook = projectResolver({ ownUrl: own, ownFolderUrl, playwright: compatibility })
    const named = resolving(['./helper.ts'])
    hook('./helper.ts', context, named.next)
    assert.equal(named.asked.length, 1)
    const missing = resolving([])
    assert.throws(() => hook('./nowhere', context, missing.next), /Cannot find module \.\/nowhere$/)
    assert.equal(missing.asked.length, 11)
    assert.deepEqual(
      missing.asked.map(([specifier]) => specifier),
      ['./nowhere', ...['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '/index.ts', '/index.tsx', '/index.js', '/index.jsx'].map((suffix) => `./nowhere${suffix}`)],
    )
  })

  check('a package that is not there, and an error that is not about a missing file, are not retried', () => {
    const hook = projectResolver({ ownUrl: own, ownFolderUrl, playwright: compatibility })
    const bare = resolving([])
    assert.throws(() => hook('left-pad', context, bare.next), /Cannot find module left-pad/)
    assert.equal(bare.asked.length, 1)
    const broken = resolving([], 'ERR_INVALID_MODULE_SPECIFIER')
    assert.throws(() => hook('./helper', context, broken.next), /Cannot find module \.\/helper/)
    assert.equal(broken.asked.length, 1)
  })

  check('default export matches test, and overriding the built-in page fixture unwraps an already-guarded page', async () => {
    assert.equal(defaultPlaywrightTest, playwrightTest)
    const { runPage } = inProcessRun(file, releaseChecklistPage)
    const verdict = await runPage(({ page }) => {
      const first = (fixturesOf({ page }) as { page: object }).page
      const second = fixturesOf({ page: first }) as { page: object; request: object }
      assert.ok(second.page !== undefined)
      assert.ok(second.request !== undefined)
    })
    assert.equal(verdict.failure, undefined)
  })
})
