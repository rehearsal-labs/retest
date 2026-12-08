import type { AppPage } from '../../src/api/app-page.ts'
import type { Hook, RuntimeBody } from '../../src/api/test-body.ts'
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { ChildMessage } from '../../src/protocol/messages.ts'
import assert from 'node:assert/strict'
import { describe, test as check } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { readCallOptions } from '../../src/api/call-options.ts'
import { RetestError } from '../../src/api/failure.ts'
import { namesTaken } from '../../src/api/fixtures.ts'
import type { OpenBlocks } from '../../src/api/test-run.ts'
import { expect, test } from '../../src/index.ts'
import { runFilesWith } from '../../src/runner/run.ts'
import { collectedTest, collectionFailure, collectSource } from '../support/api/collect-source.ts'
import { appOf, hookAt, inProcessRun, pageWithText } from '../support/api/in-process-run.ts'
import { fakeLauncher } from '../support/fake-browser.ts'
import { newRunFolder, quickTimeouts, readEvents, rootDir } from '../support/run-harness.ts'

const file = 'tests/unit/api-registration-hooks.test.ts'
const releaseChecklistPage = pageWithText('Release checklist')

describe('test.describe', () => {
  check('adds its name to the test ids inside it, and passes tags down', async () => {
    const source = await collectSource(`test('top', () => {})
test.describe('archive', { tags: ['smoke'] }, () => {
  test('archives a task', { tags: ['slow', 'smoke'], timeout: 5000 }, () => {})
  test.describe('bulk', { tags: ['slow'] }, () => {
    test('archives all', () => {})
  })
})
test.describe('restore', () => {
  test('archives a task', () => {})
})`)
    assert.ok(source.collected.ok)
    const [top, archives, all, restored] = source.collected.tests
    assert.deepEqual(top, { name: 'top', location: { file: source.file, line: 2, column: 1 } })
    assert.equal(archives?.timeout, 5000)
    assert.deepEqual(archives?.tags, ['smoke', 'slow'])
    assert.deepEqual(archives?.describes?.map(({ name, location }) => [name, location.line]), [['archive', 3]])
    assert.deepEqual(all?.tags, ['smoke', 'slow'])
    assert.deepEqual(all?.describes?.map(({ name, location }) => [name, location.line]), [['archive', 3], ['bulk', 5]])
    assert.equal(all?.location.line, 6)
    assert.deepEqual(restored?.describes?.map(({ name }) => name), ['restore'])
    assert.equal(restored?.tags, undefined, 'a block without tags adds none')
    assert.equal(collectedTest(source, 'archives a task', ['restore']).location.line, 10)
    assert.equal(collectedTest(source, 'archives all', ['archive', 'bulk']).name, 'archives all')
  })

  check("passes apps down, adding the test's own, and merges state by app", async () => {
    const source = await collectSource(`test.describe('sharing', { apps: ['owner'], state: { owner: 'signed-in' } }, (inner) => {
  inner('shares', { apps: ['member', 'owner'], state: { member: 'guest' } }, () => {})
  inner('replaces', { state: 'other' }, () => {})
  inner('keeps', () => {})
})`)
    assert.ok(source.collected.ok)
    const [shares, replaces, keeps] = source.collected.tests
    assert.deepEqual(shares?.apps, ['owner', 'member'])
    assert.deepEqual(shares?.state, { owner: 'signed-in', member: 'guest' })
    assert.equal(replaces?.state, 'other')
    assert.deepEqual(keeps?.apps, ['owner'])
    assert.deepEqual(keeps?.state, { owner: 'signed-in' })
  })

  check('hands its function the same test, so tests declared through it join the block', async () => {
    const source = await collectSource(`let handed
test.describe('outer', (inner) => {
  handed = inner === test
  inner('inside', () => {})
})
test('handed test', () => expect(handed).toBe(true))`)
    assert.ok(source.collected.ok)
    assert.deepEqual(source.collected.tests[0]?.describes?.map(({ name }) => name), ['outer'])
    const { runPage } = inProcessRun(source.file, pageWithText(''), { rootDir: source.rootDir })
    assert.equal((await runPage(collectedTest(source, 'handed test').body)).status, 'passed')
  })

  check('an async function is a usage failure, since the file does not wait for it', async () => {
    const failure = collectionFailure(await collectSource(`test.describe('waits', async () => {
  test('never registers in the block', () => {})
})`))
    assert.equal(failure.class, 'usage')
    assert.equal(
      failure.message,
      'test.describe() runs its function once, while the file loads, and does not wait for it. Remove async from the function on line 2.',
    )
  })

  check('two tests with one title in a block fail collection; the same name in another block does not', async () => {
    const failure = collectionFailure(await collectSource(`test.describe('archive', () => {
  test('archives', () => {})
  test('archives', () => {})
})`))
    assert.equal(failure.class, 'collection_failed')
    assert.equal(failure.message, 'Two tests are named "archive > archives", on lines 3 and 4. Give each test its own name.')
    assert.equal(failure.location?.line, 4)
  })

  check('rejects options it does not take and a missing function', async () => {
    const timeout = collectionFailure(await collectSource(`test.describe('slow', { timeout: 5000 }, () => {})`))
    assert.equal(timeout.message, 'Unknown test.describe option "timeout". test.describe() options are apps, tags, state and locks.')
    const noFunction = collectionFailure(await collectSource(`test.describe('empty', { tags: ['smoke'] })`))
    assert.equal(noFunction.message, 'test.describe("empty") takes a name, optional options and a function: test.describe(name, options?, fn).')
  })

  check('declaring anything after the file loaded is a usage error, thrown at once', () => {
    assert.throws(() => test.describe('late', () => {}), {
      name: 'RetestError',
      message: 'test.describe() registers tests while retest loads a test file. Run the file with retest run.',
    })
    assert.throws(() => test.beforeEach(() => {}), (error: unknown) => error instanceof RetestError && error.failure.class === 'usage')
  })
})

describe('hook registration', () => {
  const lines = (hooks: readonly Hook[]): number[] => hooks.map((hook) => hook.location.line)

  check('a test runs the hooks of its blocks: beforeEach from the outside in, afterEach from the inside out', async () => {
    const source = await collectSource(`test.beforeEach(() => {})
test.describe('outer', () => {
  test.afterEach(() => {})
  test.beforeEach(() => {})
  test('inner', () => {})
  test.afterEach(() => {})
})
test.afterEach(() => {})
test('top', () => {})`)
    assert.ok(source.collected.ok)
    const inner = collectedTest(source, 'inner', ['outer'])
    assert.deepEqual(lines(inner.hooks.beforeEach), [2, 5])
    assert.deepEqual(lines(inner.hooks.afterEach), [4, 7, 9], 'a hook declared after the test still applies')
    const top = collectedTest(source, 'top')
    assert.deepEqual(lines(top.hooks.beforeEach), [2])
    assert.deepEqual(lines(top.hooks.afterEach), [9])
  })

  check('a hook takes exactly one function', async () => {
    const failure = collectionFailure(await collectSource(`test.beforeEach('open the page', () => {})
test('x', () => {})`))
    assert.equal(failure.class, 'usage')
    assert.equal(failure.message, 'test.beforeEach() takes one function, such as test.beforeEach(async ({ page }) => {}).')
  })

  check('test.beforeAll() takes nothing, and test.extend() refuses what it cannot read', async () => {
    const failureOf = async (source: string) => collectionFailure(await collectSource(`${source}\ntest('x', () => {})`)).message
    const takesNothing = 'test.beforeAll() runs once for its whole block, so its function takes nothing. Use test.beforeEach() to get a page or a fixture.'
    assert.equal(await failureOf(`test.beforeAll(async ({ page }) => {})`), takesNothing)
    assert.equal(await failureOf(`test.beforeAll(async (context) => {})`), takesNothing)
    assert.match(await failureOf(`test.extend(() => {})`), /test\.extend\(\) takes an object of fixtures, such as test\.extend\(\{ list: .*\. It received /)
    assert.match(await failureOf(`test.extend({ list: [async ({}, use) => use(1), { scope: 'worker' }] })`), /The fixture list is written as \[function, options\]\. Retest has no fixture options, such as scope: 'worker', auto or option\./)
    const unread = /Retest could not read the names this function takes\. Write its first parameter as \{ page, list \}, with plain names\./
    assert.match(await failureOf(`test.extend({ list: 'tasks' })('takes a context', async (context) => {})`), unread)
    assert.match(await failureOf(`test.extend({ list: 'tasks' })('keeps the rest', async ({ list, ...rest }) => {})`), unread)
  })

  check('Retest reads every name of the first parameter, or refuses it, and never reads one wrong', () => {
    const read = (source: string): string[] | undefined => namesTaken(new Function(`return (${source})`)())
    assert.deepEqual(read('async (/* a note */ { page, list }) => {}'), ['page', 'list'])
    assert.deepEqual(read('async /* a note */ ({ page }, use) => use(page)'), ['page'])
    assert.deepEqual(read("({ café, naïve, title = '}', list: tasks = [] }) => {}"), ['café', 'naïve', 'title', 'list'])
    assert.deepEqual(read("({ 'list'({ page }, use) {} })['list']"), ['page'])
    assert.deepEqual(read('function () {}'), [])
    for (const unreadable of ["({ 'my-list': list }) => {}", '({ list, ...rest }) => {}', '(context) => context.list', '({ a = /}/, b }) => {}', '({ a = `${`}`}`, b }) => {}', '(function ({ page }) {}).bind(null)']) {
      assert.equal(read(unreadable), undefined, unreadable)
    }
  })

  check('a fixture that names itself gets what it replaces; use() twice, a name no fixture has, a cycle and no use() fail', async () => {
    const source = await collectSource(`const base = test.extend({ list: async ({}, use) => { await use('tasks') } })
const extended = base.extend({
  list: async ({ list }, use) => { await use(list + ' and more') },
  page: async ({ page }, use) => { await use(page) },
  twice: async ({}, use) => { await use(1); await use(2) },
  caught: async ({}, use) => { try { expect(1).toBe(2) } catch {} await use(1) },
  first: async ({ second }, use) => use(second),
  second: async ({ first }, use) => use(first),
  silent: async () => {},
})
extended('takes the replaced list and the page', async ({ list, page }) => { expect(list).toBe('tasks and more'); expect(typeof page.goto).toBe('function') })
extended('calls use twice', async ({ twice }) => {})
extended('misspells a fixture', async ({ lst }) => {})
extended('catches a failed check', async ({ caught }) => {})
extended('needs itself', async ({ first }) => {})
extended('never hands it over', async ({ silent }) => {})`)
    const runNamed = (name: string) => {
      const run = inProcessRun(source.file, pageWithText(''), { rootDir: source.rootDir })
      return run.runTest({ body: collectedTest(source, name).body }).then((verdict) => ({ verdict, events: run.events() }))
    }
    const messageOf = async (name: string) => (await runNamed(name)).verdict.failure?.message
    assert.equal((await runNamed('takes the replaced list and the page')).verdict.status, 'passed')
    assert.equal(await messageOf('calls use twice'), 'The fixture twice called use() twice. Call it once.')
    assert.equal(await messageOf('misspells a fixture'), 'There is no fixture or page named lst. The fixtures and pages here are list, page, twice, caught, first, second and silent.')
    assert.equal(await messageOf('needs itself'), 'The fixture first needs itself: first uses second uses first. Remove one of these uses.')
    assert.equal(await messageOf('never hands it over'), 'The fixture silent returned without calling use(). Call await use(value) once the value is set up.')
    const caught = await runNamed('catches a failed check')
    assert.equal(caught.verdict.status, 'failed')
    const setUp = caught.events.find((event) => event.type === 'step.started' && event.name === 'caught')
    const finished = caught.events.find((event) => event.type === 'step.finished' && setUp?.type === 'step.started' && event.stepId === setUp.stepId)
    assert.equal(finished?.type === 'step.finished' ? finished.status : undefined, 'failed', 'the set-up step that recorded a failure failed')
  })

  check('a retry runs no beforeAll or afterAll, an afterAll failure is the file\'s and not the next test\'s, and the rest run as the process closes', async () => {
    const source = await collectSource(`const log = (globalThis.blockHooksLog = [])
test.beforeAll(() => { log.push('file beforeAll') })
test.afterAll(() => { log.push('file afterAll') })
test.setup('signed-in', () => { log.push('setup') })
test.describe('db', () => {
  test.beforeAll(() => { log.push('db beforeAll') })
  test.afterAll(() => { log.push('db afterAll'); throw new Error('the reset failed') })
  test('in the block', () => { log.push('in the block') })
})
test('outside', () => { log.push('outside') })
test.describe('seeded', () => {
  test.beforeAll(() => { try { expect(1).toBe(2) } catch {} })
  test.beforeAll(() => { log.push('seeded second beforeAll') })
  test('in seeded', () => {})
})`)
    const open: OpenBlocks = new Map()
    const runIn = (blocks: OpenBlocks, name: string, path: string[] = []) => inProcessRun(source.file, pageWithText(''), { rootDir: source.rootDir }).run.execute(collectedTest(source, name, path), blocks)
    assert.equal((await runIn(new Map(), 'signed-in')).status, 'passed')
    assert.equal((await runIn(open, 'in the block', ['db'])).status, 'passed')
    assert.equal((await runIn(open, 'in the block', ['db'])).status, 'passed', 'a second run of the same test, as a retry')
    const errorsSent = (messages: readonly ChildMessage[]) => messages.flatMap((message) => (message.type === 'process-error' ? [message.failure.message] : []))
    const outside = inProcessRun(source.file, pageWithText(''), { rootDir: source.rootDir })
    assert.equal((await outside.run.execute(collectedTest(source, 'outside'), open)).status, 'passed', 'the next test is judged on its own')
    assert.deepEqual(errorsSent(outside.messages), ['test.afterAll() of "db" failed: Error: the reset failed'])
    assert.equal((await runIn(open, 'in seeded', ['seeded'])).status, 'failed')
    const closing = inProcessRun(source.file, pageWithText(''), { rootDir: source.rootDir })
    await closing.run.closeBlocks(open)
    assert.deepEqual(errorsSent(closing.messages), [])
    assert.deepEqual(Reflect.get(globalThis, 'blockHooksLog'), ['setup', 'file beforeAll', 'db beforeAll', 'in the block', 'in the block', 'db afterAll', 'outside', 'file afterAll'])
    assert.deepEqual(closing.messages.at(-1), { type: 'after-all-due', blocks: [] })
  })

  check("Playwright files get test.beforeAll, test.afterAll and test.extend, whose fixtures find by Playwright's rules", async () => {
    const source = await collectSource(`const { test: pw, expect: pwExpect } = await import(${JSON.stringify(new URL('../../src/playwright/index.ts', import.meta.url).href)})
pw.beforeAll(() => { globalThis.playwrightHooksLog = ['beforeAll'] })
pw.afterAll(() => {})
const extended = pw.extend({ heading: async ({ page }, use) => { await use(page.getByText('Release')) } })
extended('finds part of the text', async ({ heading }) => { await pwExpect(heading).toBeVisible() })`)
    const { run, messages } = inProcessRun(source.file, releaseChecklistPage, { rootDir: source.rootDir })
    const verdict = await run.execute(collectedTest(source, 'finds part of the text'), new Map())
    assert.deepEqual([verdict.status, Reflect.get(globalThis, 'playwrightHooksLog')], ['passed', ['beforeAll']])
    const checked = messages.find((message) => message.type === 'check')
    assert.match(JSON.stringify(checked?.type === 'check' ? checked.locator : undefined), /"dialect":"playwright"/)
  })

  check('declaring inside a running test fails that test', async () => {
    const source = await collectSource(`test('declares', () => {
  test.describe('inside', () => {})
})`)
    const { runPage } = inProcessRun(source.file, pageWithText(''), { rootDir: source.rootDir })
    const verdict = await runPage(collectedTest(source, 'declares').body)
    assert.equal(verdict.failure?.class, 'usage')
    assert.equal(
      verdict.failure?.message,
      'test.describe() cannot run inside a test. Declare tests, hooks and test.describe() at the top level of a file.',
    )
  })
})

describe('test.for', () => {
  check('names one test per row from its keys and hands each its row', async () => {
    const source = await collectSource(`const rows = [{ title: 'One', count: 1 }, { title: 'Two', count: 2, tags: { a: 1 } }]
test.for(rows)('opens "$title" ($count) for $5', { tags: ['smoke'] }, (_context, row) => {
  expect(row).toBe(rows[row.count - 1])
})`)
    assert.ok(source.collected.ok)
    assert.deepEqual(
      source.collected.tests.map((entry) => [entry.name, entry.row, entry.tags, entry.location.line]),
      [
        ['opens "One" (1) for $5', { template: 'opens "$title" ($count) for $5', index: 0 }, ['smoke'], 3],
        ['opens "Two" (2) for $5', { template: 'opens "$title" ($count) for $5', index: 1 }, ['smoke'], 3],
      ],
    )
    const { runPage } = inProcessRun(source.file, pageWithText(''), { rootDir: source.rootDir })
    assert.equal((await runPage(collectedTest(source, 'opens "Two" (2) for $5').body)).status, 'passed')
  })

  check('prints values that are not text as Retest prints values', async () => {
    const source = await collectSource(`test.for([{ at: { x: 1 }, done: false, none: null }])('at $at, $done, $none', () => {})`)
    assert.ok(source.collected.ok)
    assert.equal(source.collected.tests[0]?.name, 'at { x: 1 }, false, null')
  })

  check('two rows that make one name fail collection', async () => {
    const failure = collectionFailure(await collectSource(`test.for([{ title: 'A', n: 1 }, { title: 'B', n: 2 }, { title: 'A', n: 3 }])('opens $title', () => {})`))
    assert.equal(failure.class, 'collection_failed')
    assert.equal(failure.message, 'Rows 1 and 3 of test.for() are both named "opens A". Put a $key whose value differs between them in the name.')
  })

  check('a $key a row does not have, even one it inherits, is a usage failure', async () => {
    const missing = collectionFailure(await collectSource(`test.for([{ title: 'A' }, { name: 'B' }])('opens $title', () => {})`))
    assert.equal(missing.message, 'Row 2 of test.for() has no "title" for $title in "opens $title".')
    const inherited = collectionFailure(await collectSource(`test.for([{ title: 'A' }])('opens $constructor', () => {})`))
    assert.equal(inherited.message, 'Row 1 of test.for() has no "constructor" for $constructor in "opens $constructor".')
  })

  check('rows must be plain objects', async () => {
    const failure = collectionFailure(await collectSource(`test.for(['A', 'B'])('opens $0', () => {})`))
    assert.equal(failure.class, 'usage')
    assert.match(failure.message, /^test\.for\(\) takes a list of rows, each an object such as \{ title: 'Release checklist' \}, received \[ 'A', 'B' \]\.$/)
  })
})

describe('test.setup', () => {
  check('registers a setup named after its state, with one app and its own timeout', async () => {
    const source = await collectSource(`test.setup('signed-in', { apps: ['owner'], timeout: 3000 }, () => {})
test.setup('guest', () => {})`)
    assert.ok(source.collected.ok)
    const [signedIn, guest] = source.collected.tests
    assert.deepEqual(signedIn, {
      name: 'signed-in',
      location: signedIn?.location,
      timeout: 3000,
      apps: ['owner'],
      setup: true,
    })
    assert.deepEqual(guest, { name: 'guest', location: guest?.location, setup: true })
  })

  check('uses exactly one app, sits at the top level, and takes no tags', async () => {
    const twoApps = collectionFailure(await collectSource(`test.setup('signed-in', { apps: ['owner', 'member'] }, () => {})`))
    assert.equal(twoApps.message, "A setup uses exactly one app, such as apps: ['web'], received [ 'owner', 'member' ].")
    const nested = collectionFailure(await collectSource(`test.describe('outer', () => {
  test.setup('signed-in', () => {})
})`))
    assert.equal(nested.message, 'test.setup() belongs at the top level of a file, outside test.describe().')
    const tagged = collectionFailure(await collectSource(`test.setup('signed-in', { tags: ['smoke'] }, () => {})`))
    assert.equal(tagged.message, 'Unknown test.setup option "tags". test.setup() options are apps and timeout.')
  })
})

describe('test options', () => {
  const cases: [string, string][] = [
    [`test('x', { retries: 2 }, () => {})`, 'Unknown test option "retries". Test options are apps, tags, state, locks, timeout and raw.'],
    [`test('x', { apps: 'web' }, () => {})`, "apps lists each app once, such as apps: ['owner', 'member'], received 'web'."],
    [`test('x', { apps: [] }, () => {})`, "apps lists each app once, such as apps: ['owner', 'member'], received []."],
    [`test('x', { apps: ['web', 'web'] }, () => {})`, "apps lists each app once, such as apps: ['owner', 'member'], received [ 'web', 'web' ]."],
    [`test('x', { tags: ['smoke', 3] }, () => {})`, "tags lists names, such as tags: ['smoke'], received [ 'smoke', 3 ]."],
    [
      `test('x', { state: { owner: 3 } }, () => {})`,
      "state names a saved state, such as state: 'signed-in', or one for each app, such as state: { owner: 'signed-in' }, received { owner: 3 }.",
    ],
    [
      `test('x', { apps: ['web'], state: { phone: 'signed-in' } }, () => {})`,
      'state names the app "phone", which this test does not use. Its apps are web.',
    ],
    [
      `test('x', { state: { web: 'signed-in' } }, () => {})`,
      "state gives a state for each app, but this test declares no apps. Name one state, such as state: 'signed-in'.",
    ],
    [`test('x', { timeout: 0 }, () => {})`, 'The timeout option must be a whole number of milliseconds from 1 to 2147483647, received 0.'],
    [`test('x', 'fast', () => {})`, "Test options must be an object, such as { tags: ['smoke'] }, received 'fast'."],
  ]
  for (const [source, message] of cases) {
    check(`rejects ${source}`, async () => {
      const failure = collectionFailure(await collectSource(source))
      assert.equal(failure.class, 'usage')
      assert.equal(failure.message, message)
      assert.equal(failure.location?.line, 2)
    })
  }

  check('a key set to undefined counts as absent', async () => {
    const source = await collectSource(`test('y', { timeout: undefined, tags: undefined, state: undefined }, () => {})`)
    assert.ok(source.collected.ok)
    assert.deepEqual(source.collected.tests[0], { name: 'y', location: source.collected.tests[0]?.location })
  })

  check('a state for each app names at least one state', async () => {
    const failure = collectionFailure(await collectSource(`test('x', { apps: ['owner'], state: { owner: undefined } }, () => {})`))
    assert.match(failure.message, /^state names a saved state, .* received \{ owner: undefined \}\.$/)
  })
})

describe('test.skip, test.only, locks and per-call timeouts', () => {
  type Command = Extract<ChildMessage, { type: 'command' }>

  function commandsOf(messages: readonly ChildMessage[]): Command[] {
    return messages.flatMap((message) => (message.type === 'command' ? [message] : []))
  }

  describe('test.skip and test.only', () => {
    check('mark the tests they declare, and a plain test carries neither mark', async () => {
      const source = await collectSource(`test('plain', () => {})
test.skip('skipped', { tags: ['slow'] }, () => {})
test.only('focused', () => {})`)
      assert.ok(source.collected.ok)
      const [plain, skipped, focused] = source.collected.tests
      assert.deepEqual([plain?.skip, plain?.only], [undefined, undefined])
      assert.deepEqual([skipped?.name, skipped?.skip, skipped?.only, skipped?.tags], ['skipped', true, undefined, ['slow']])
      assert.deepEqual([focused?.name, focused?.only, focused?.skip], ['focused', true, undefined])
    })

    check('test.describe.skip skips every test inside, however deep, and test.describe.only marks its block', async () => {
      const source = await collectSource(`test.describe.skip('archive', (test) => {
  test('archives', () => {})
  test.describe('bulk', (test) => {
    test.only('archives all', () => {})
  })
})
test.describe.only('restore', (test) => {
  test('restores', () => {})
})
test('outside', () => {})`)
      assert.ok(source.collected.ok)
      const [archives, all, restores, outside] = source.collected.tests
      assert.equal(archives?.skip, true)
      assert.deepEqual([all?.skip, all?.only], [true, true], 'a test marked only inside a skipped block is still skipped')
      assert.deepEqual(all?.describes?.map(({ name, only }) => [name, only]), [['archive', undefined], ['bulk', undefined]])
      assert.deepEqual(restores?.describes?.map(({ name, only, location }) => [name, only, location.line]), [['restore', true, 8]])
      assert.deepEqual([restores?.skip, restores?.only], [undefined, undefined], 'the block carries the mark, not the test')
      assert.deepEqual([outside?.skip, outside?.describes], [undefined, undefined])
    })

    check('name themselves in a misuse, as test() does', async () => {
      const failure = collectionFailure(await collectSource(`test.skip('no function')`))
      assert.equal(failure.class, 'usage')
      assert.equal(failure.message, 'test.skip("no function") takes a name, optional options and a function: test.skip(name, options?, fn).')
      const block = collectionFailure(await collectSource(`test.describe.only('waits', async () => {})`))
      assert.equal(block.message, 'test.describe.only() runs its function once, while the file loads, and does not wait for it. Remove async from the function on line 2.')
    })
  })

  describe('locks', () => {
    check("a test holds its own locks and its blocks', each once, the block's first", async () => {
      const source = await collectSource(`test.describe('mail', { locks: ['inbox'] }, (test) => {
  test('reads the inbox', { locks: ['account', 'inbox', 'account'] }, () => {})
  test('only the block', () => {})
})
test('none', () => {})`)
      assert.ok(source.collected.ok)
      const [both, block, none] = source.collected.tests
      assert.deepEqual(both?.locks, ['inbox', 'account'])
      assert.deepEqual(block?.locks, ['inbox'])
      assert.equal(none?.locks, undefined)
    })

    check('locks that are not a list of names fail collection with a usage failure', async () => {
      const failure = collectionFailure(await collectSource(`test('one name', { locks: 'inbox' }, () => {})`))
      assert.equal(failure.class, 'usage')
      assert.equal(failure.message, "locks lists names, such as locks: ['inbox'], received 'inbox'.")
      const setup = collectionFailure(await collectSource(`test.setup('signed-in', { locks: ['inbox'] }, () => {})`))
      assert.equal(setup.message, 'Unknown test.setup option "locks". test.setup() options are apps and timeout.')
    })
  })

  describe('per-call timeouts', () => {
    check('readCallOptions takes a whole number of milliseconds and nothing else', () => {
      assert.deepEqual(readCallOptions('click', undefined), { ok: true })
      assert.deepEqual(readCallOptions('click', {}), { ok: true })
      assert.deepEqual(readCallOptions('click', { timeout: undefined }), { ok: true })
      assert.deepEqual(readCallOptions('goto', { timeout: 1500 }), { ok: true, timeoutMs: 1500 })
      assert.deepEqual(readCallOptions('click', { delay: 10 }), { ok: false, problem: 'Unknown click() option "delay". Its only option is timeout.' })
      assert.deepEqual(readCallOptions('click', { force: true }), {
        ok: false,
        problem: 'Refused: R7 real-input\nclick() has no force option: Retest acts only on an element a person could reach.\nWait for the element with expect(), or close what covers it first.',
        rule: 'R7',
      })
      assert.deepEqual(readCallOptions('fill', { timeout: 0 }), {
        ok: false,
        problem: 'The timeout option of fill() must be a whole number of milliseconds from 1 to 2147483647, received 0.',
      })
      assert.deepEqual(readCallOptions('press', { timeout: 1.5 }).ok, false)
      assert.deepEqual(readCallOptions('check', 'fast'), { ok: false, problem: "check() takes options such as { timeout: 2000 }, in milliseconds, received 'fast'." })
    })

    check('a shorter timeout replaces the action budget for that call, and the command says the call set it', async () => {
      const { runPage, messages } = inProcessRun('a.retest.ts', pageWithText('Saved'), { timeouts: { action: 500, navigation: 1000 } })
      const verdict = await runPage(async ({ page }) => {
        await page.goto('/', { timeout: 400 })
        await page.getByTestId('save-task').click({ timeout: 120 })
        await page.getByTestId('task-title').fill('Release checklist')
        expect(1).toBe(1)
      })
      assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
      assert.deepEqual(
        commandsOf(messages).map(({ command, timeoutMs, callTimeoutMs }) => [command.kind, timeoutMs, callTimeoutMs]),
        [
          ['goto', 400, 400],
          ['click', 120, 120],
          ['fill', 500, undefined],
        ],
      )
    })

    check('a longer timeout lengthens the time of that call past the budget the run set', async () => {
      const { runPage, messages } = inProcessRun('a.retest.ts', pageWithText('Saved'), { timeouts: { action: 500 } })
      const verdict = await runPage(async ({ page }) => {
        await page.getByTestId('save-task').click({ timeout: 60_000 })
        expect(1).toBe(1)
      })
      assert.equal(verdict.status, 'passed')
      assert.deepEqual(commandsOf(messages).map(({ timeoutMs, callTimeoutMs }) => [timeoutMs, callTimeoutMs]), [[60_000, 60_000]])
    })

    check("page.setDefaultTimeout() sets the time of every call on that page that names none, a navigation's included", async () => {
      const { runPage, messages } = inProcessRun('a.retest.ts', pageWithText('Saved'), { timeouts: { action: 500, navigation: 1000 } })
      const verdict = await runPage(async ({ page }) => {
        page.setDefaultTimeout(3000)
        await page.goto('/')
        await page.getByTestId('save-task').click()
        await page.getByTestId('save-task').click({ timeout: 200 })
        expect(1).toBe(1)
      })
      assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
      assert.deepEqual(
        commandsOf(messages).map(({ command, timeoutMs, callTimeoutMs }) => [command.kind, timeoutMs, callTimeoutMs]),
        [
          ['goto', 3000, 3000],
          ['click', 3000, 3000],
          ['click', 200, 200],
        ],
      )
    })

    check('page.setDefaultNavigationTimeout() sets the time of goto, reload, goBack and goForward alone, ahead of setDefaultTimeout()', async () => {
      const { runPage, messages } = inProcessRun('a.retest.ts', pageWithText('Saved'), { timeouts: { action: 500, navigation: 1000 } })
      const verdict = await runPage(async ({ page }) => {
        page.setDefaultNavigationTimeout(4000)
        await page.goto('/')
        await page.getByTestId('save-task').click()
        page.setDefaultTimeout(250)
        await page.reload()
        await page.getByTestId('save-task').click()
        expect(1).toBe(1)
      })
      assert.equal(verdict.status, 'passed', JSON.stringify(verdict.failure))
      assert.deepEqual(
        commandsOf(messages).map(({ command, timeoutMs, callTimeoutMs }) => [command.kind, timeoutMs, callTimeoutMs]),
        [
          ['goto', 4000, 4000],
          ['click', 500, undefined],
          ['reload', 4000, 4000],
          ['click', 250, 250],
        ],
      )
    })

    check('a default time that is not a whole number of milliseconds fails the test as a usage failure', async () => {
      const { runPage } = inProcessRun('a.retest.ts', pageWithText('Saved'))
      const verdict = await runPage(async ({ page }) => {
        page.setDefaultTimeout(0)
      })
      assert.equal(verdict.status, 'failed')
      assert.equal(verdict.failure?.class, 'usage')
      assert.equal(verdict.failure?.message, "page.setDefaultTimeout() takes a whole number of milliseconds from 1 to 2147483647, received 0. Every call stays inside the test's time.")
    })

    check('R7: force is refused by name as a usage failure, and nothing is sent', async () => {
      const { runPage, messages } = inProcessRun('a.retest.ts', pageWithText('Saved'))
      const verdict = await runPage(async ({ page }) => {
        await page.getByTestId('save-task').click({ force: true })
      })
      assert.equal(verdict.status, 'failed')
      assert.equal(verdict.failure?.class, 'usage')
      assert.equal(verdict.failure?.message, 'Refused: R7 real-input\nclick() has no force option: Retest acts only on an element a person could reach.\nWait for the element with expect(), or close what covers it first.')
      assert.equal(verdict.failure?.details?.['rule'], 'R7')
      assert.equal(commandsOf(messages).length, 0)
    })
  })
})

describe('hooks execution', () => {
  function noting(order: string[], name: string, then: (page: AppPage) => unknown = () => undefined): RuntimeBody {
    return (context) => {
      order.push(name)
      return then(appOf(context, 'page'))
    }
  }

  check('run around the test in the order given, each as a step marked with its kind', async () => {
    const order: string[] = []
    const { runTest, events, messages } = inProcessRun(file, releaseChecklistPage)
    const verdict = await runTest({
      beforeEach: [hookAt(file, 3, noting(order, 'outer before', (p) => p.goto('/outer'))), hookAt(file, 7, noting(order, 'inner before'))],
      body: noting(order, 'test', async (p) => {
        await p.goto('/test')
        await expect(p.getByTestId('saved-task')).toBeVisible()
      }),
      afterEach: [hookAt(file, 9, noting(order, 'inner after')), hookAt(file, 12, noting(order, 'outer after', (p) => p.goto('/after')))],
    })
    assert.equal(verdict.status, 'passed')
    assert.deepEqual(order, ['outer before', 'inner before', 'test', 'inner after', 'outer after'])
    const started = events().flatMap((event) => (event.type === 'step.started' ? [[event.stepId, event.name, event.hook, event.location?.line]] : []))
    assert.deepEqual(started, [
      ['step-1', 'beforeEach', 'beforeEach', 3],
      ['step-2', 'beforeEach', 'beforeEach', 7],
      ['step-3', 'afterEach', 'afterEach', 9],
      ['step-4', 'afterEach', 'afterEach', 12],
    ])
    const gotos = messages.flatMap((message) => (message.type === 'command' && message.command.kind === 'goto' ? [[message.command.url, message.stepId ?? null]] : []))
    assert.deepEqual(gotos, [
      ['/outer', 'step-1'],
      ['/test', null],
      ['/after', 'step-4'],
    ])
    const finished = events().flatMap((event) => (event.type === 'step.finished' ? [event.status] : []))
    assert.deepEqual(finished, ['passed', 'passed', 'passed', 'passed'])
  })

  check('afterEach runs after the test fails, and the test keeps its own failure first', async () => {
    const order: string[] = []
    const { runTest, events } = inProcessRun(file, releaseChecklistPage)
    const verdict = await runTest({
      body: noting(order, 'test', () => {
        expect(1).toBe(2)
      }),
      afterEach: [
        hookAt(file, 20, noting(order, 'first after', () => {
          throw new Error('cleanup broke')
        })),
        hookAt(file, 24, noting(order, 'second after')),
      ],
    })
    assert.deepEqual(order, ['test', 'first after', 'second after'], 'a failing afterEach does not stop the next')
    assert.equal(verdict.failure?.class, 'check_failed')
    assert.equal(verdict.failure?.message, 'Expected 2, received 1. toBe compares with Object.is.')
    assert.equal(verdict.failure?.details?.['also'], 'test_error: Error: cleanup broke')
    const failedStep = events().find((event) => event.type === 'step.finished' && event.status === 'failed')
    assert.ok(failedStep?.type === 'step.finished')
    assert.equal(failedStep.stepId, 'step-1')
    assert.equal(failedStep.failure?.message, 'Error: cleanup broke')
  })

  check('a throwing beforeEach skips the later ones and the test, and every afterEach still runs', async () => {
    const order: string[] = []
    const { runTest } = inProcessRun(file, releaseChecklistPage)
    const verdict = await runTest({
      beforeEach: [
        hookAt(file, 1, noting(order, 'signs in', () => {
          throw new TypeError('no account')
        })),
        hookAt(file, 2, noting(order, 'opens tasks')),
      ],
      body: noting(order, 'test'),
      afterEach: [hookAt(file, 3, noting(order, 'signs out')), hookAt(file, 4, noting(order, 'closes'))],
    })
    assert.deepEqual(order, ['signs in', 'signs out', 'closes'])
    assert.equal(verdict.failure?.class, 'test_error')
    assert.equal(verdict.failure?.message, 'TypeError: no account')
  })

  check('a failure a beforeEach catches still fails the test, which runs', async () => {
    const order: string[] = []
    const { runTest } = inProcessRun(file, releaseChecklistPage)
    const verdict = await runTest({
      beforeEach: [
        hookAt(file, 1, () => {
          try {
            expect('a').toBe('b')
          } catch {
            // Swallowed on purpose.
          }
        }),
      ],
      body: noting(order, 'test', () => expect(1).toBe(1)),
    })
    assert.deepEqual(order, ['test'])
    assert.equal(verdict.failure?.class, 'check_failed')
    assert.equal(verdict.assertionCount, 2, 'assertions in hooks count for the test')
  })

  check('an afterEach that fails fails a test that passed', async () => {
    const { runTest } = inProcessRun(file, releaseChecklistPage)
    const verdict = await runTest({
      body: () => expect(1).toBe(1),
      afterEach: [hookAt(file, 5, (context) => expect(appOf(context, 'page').getByTestId('saved-task')).toHaveText('Draft'))],
    })
    assert.equal(verdict.failure?.class, 'check_failed')
    assert.match(verdict.failure?.message ?? '', /has text "Release checklist", expected "Draft"/)
  })

  check('hooks and the test receive the same context', async () => {
    const seen: unknown[] = []
    const { runTest } = inProcessRun(file, releaseChecklistPage)
    const verdict = await runTest({
      beforeEach: [hookAt(file, 1, (context) => void seen.push(context))],
      body: (context) => {
        seen.push(context)
        expect(1).toBe(1)
      },
      afterEach: [hookAt(file, 2, (context) => void seen.push(context))],
    })
    assert.equal(verdict.status, 'passed')
    assert.equal(new Set(seen).size, 1)
  })

  check('work a hook leaves running fails the test and names the hook', async () => {
    const { runTest } = inProcessRun(file, () => undefined)
    const verdict = await runTest({
      beforeEach: [hookAt(file, 1, (context) => void appOf(context, 'page').goto('/').catch(() => undefined))],
      body: () => expect(1).toBe(1),
    })
    assert.equal(verdict.failure?.class, 'not_awaited')
    assert.match(verdict.failure?.message ?? '', /^Refused: R2 must-check\n.*was still running when its beforeEach hook returned\.\nAdd await before it\.$/)
  })

  check('once the parent aborts, no hook runs after the one in flight', async () => {
    const order: string[] = []
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const left = Promise.withResolvers<void>()
    const waits = async (): Promise<void> => {
      entered.resolve()
      await release.promise
      left.resolve()
    }
    const { run, runTest, events } = inProcessRun(file, releaseChecklistPage)
    const verdict = runTest({
      beforeEach: [hookAt(file, 1, noting(order, 'waits', waits))],
      body: noting(order, 'test'),
      afterEach: [hookAt(file, 2, noting(order, 'after'))],
    })
    await entered.promise
    run.abort()
    const result = await verdict
    assert.equal(result.status, 'failed')
    assert.equal(result.failure, undefined, 'the parent supplies the reason it stopped the test')
    release.resolve()
    await left.promise
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(order, ['waits'])
    assert.equal(events().filter((event) => event.type === 'step.finished').length, 0)
  })
})

describe('TestRun', () => {
  check('passes an awaited action and assertion, sending one command at a time', async () => {
    const { commands, runPage } = inProcessRun(file, releaseChecklistPage)
    const verdict = await runPage(async ({ page }) => {
      await page.goto('/')
      await page.getByTestId('save-task').click()
      await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
    })
    assert.equal(verdict.status, 'passed')
    assert.equal(verdict.assertionCount, 1)
    assert.deepEqual(
      commands.map((command) => command.kind),
      ['goto', 'click', 'observe'],
    )
  })

  check('an action sent while another runs fails at once and names both lines', async () => {
    const { commands, runPage } = inProcessRun(file, releaseChecklistPage)
    let reachedEnd = false
    const verdict = await runPage(async ({ page }) => {
      const saving = page.getByTestId('save-task').click()
      await page.getByTestId('task-title').fill('Two')
      await saving
      reachedEnd = true
    })
    assert.equal(verdict.failure?.class, 'concurrent_commands')
    assert.equal(commands.length, 1, 'the second command never left the child')
    assert.equal(reachedEnd, false)
    const line = verdict.failure?.location?.line ?? 0
    assert.equal(verdict.failure?.location?.file, file)
    assert.equal(
      verdict.failure?.message,
      `Refused: R2 must-check\nLine ${line - 1} (getByTestId('save-task').click()) was still running when line ${line} (getByTestId('task-title').fill()) sent the next command to page. Retest sends one command at a time to each app.\nAdd await on line ${line - 1}.`,
    )
    assert.deepEqual(verdict.failure?.details, {
      running: `${file}:${line - 1}`,
      next: `${file}:${line}`,
      rule: 'R2',
      also: `not_awaited: Refused: R2 must-check\ngetByTestId('save-task').click() on line ${line - 1} was never awaited.\nAdd await before it.`,
    })
  })

  check('an assertion cannot start while an action runs, but assertions may overlap', async () => {
    const { runPage } = inProcessRun(file, releaseChecklistPage)
    const verdict = await runPage(async ({ page }) => {
      await Promise.all([expect(page.getByTestId('a')).toBeVisible(), expect(page.getByTestId('b')).toBeVisible()])
      const saving = page.getByTestId('save-task').click()
      await expect(page.getByTestId('saved-task')).toBeVisible()
      await saving
    })
    assert.equal(verdict.failure?.class, 'concurrent_commands')
    assert.match(verdict.failure?.message ?? '', /expect\(getByTestId\('saved-task'\)\)\.toBeVisible\(\)/)
    assert.equal(verdict.assertionCount, 2)
  })

  check('an action cannot start while an assertion is still looking', async () => {
    const { runPage } = inProcessRun(file, pageWithText('Saving…'))
    const verdict = await runPage(async ({ page }) => {
      const looking = expect(page.getByTestId('saved-task')).toHaveText('Saved')
      void looking.then(undefined, () => undefined)
      await sleep(20)
      await page.getByTestId('save-task').click()
    })
    assert.equal(verdict.failure?.class, 'concurrent_commands')
  })

  check('an assertion never awaited never looks at the page, and fails the test', async () => {
    const { commands, runPage } = inProcessRun(file, releaseChecklistPage)
    const verdict = await runPage(async ({ page }) => {
      void expect(page.getByTestId('saved-task')).toBeVisible()
      expect(1).toBe(1)
    })
    assert.deepEqual(commands, [])
    assert.equal(verdict.failure?.class, 'not_awaited')
    assert.match(verdict.failure?.message ?? '', /never ran because nothing awaited it/)
    assert.equal(verdict.assertionCount, 1)
  })

  check('work still running when the body returns fails the test', async () => {
    const { runPage } = inProcessRun(file, () => undefined)
    const verdict = await runPage(async ({ page }) => {
      page.getByTestId('save-task').click().catch(() => undefined)
      expect(1).toBe(1)
    })
    assert.equal(verdict.failure?.class, 'not_awaited')
    assert.match(verdict.failure?.message ?? '', /was still running when the test returned/)
  })

  check('a failure the test catches still fails it', async () => {
    const { runPage } = inProcessRun(file, pageWithText('Draft'), { timeouts: { assertion: 60 } })
    const verdict = await runPage(async ({ page }) => {
      await expect(page.getByTestId('saved-task')).toHaveText('Release checklist').catch(() => undefined)
      try {
        expect('a').toBe('b')
      } catch {
        // Swallowed on purpose.
      }
    })
    assert.equal(verdict.failure?.class, 'check_failed')
    assert.match(verdict.failure?.message ?? '', /has text "Draft", expected "Release checklist"/)
    assert.match(String(verdict.failure?.details?.['also']), /^check_failed: Expected 'b', received 'a'/)
    assert.equal(verdict.assertionCount, 2)
  })

  check('a test with no assertion is not failed by its own process: the runner decides what its pass proved', async () => {
    const { runPage } = inProcessRun(file, releaseChecklistPage)
    const verdict = await runPage(async ({ page }) => {
      await page.getByTestId('save-task').click()
    })
    assert.deepEqual([verdict.status, verdict.failure, verdict.assertionCount], ['passed', undefined, 0])
  })

  check('errors thrown by test code become test_error with their location, and a recorded one is not repeated', async () => {
    const thrown = inProcessRun(file, releaseChecklistPage)
    const plain = await thrown.runPage(() => {
      throw new TypeError('bad fixture')
    })
    assert.equal(plain.failure?.class, 'test_error')
    assert.equal(plain.failure?.message, 'TypeError: bad fixture')
    assert.equal(plain.failure?.location?.file, file)

    const value = await inProcessRun(file, releaseChecklistPage).runPage(() => {
      throw 'a string'
    })
    assert.equal(value.failure?.message, "The test threw 'a string'.")

    const recorded = await inProcessRun(file, releaseChecklistPage).runPage(() => {
      expect(2).toBe(3)
    })
    assert.equal(recorded.failure?.class, 'check_failed')
    assert.equal(recorded.failure?.details?.['also'], undefined)
  })

  check('test.step nests, reports each step, and returns what its callback returns', async () => {
    const { events, runPage } = inProcessRun(file, releaseChecklistPage)
    let value = 0
    const verdict = await runPage(async ({ page }) => {
      value = await test.step('outer', () =>
        test.step('inner', async () => {
          await expect(page.getByTestId('saved-task')).toBeVisible()
          return 42
        }),
      )
      expect(value).toBe(42)
    })
    assert.equal(verdict.status, 'passed')
    assert.equal(value, 42)
    const steps = events().filter((event) => event.type === 'step.started' || event.type === 'step.finished')
    assert.deepEqual(
      steps.map((event) => [event.type, event.stepId, event.type === 'step.started' ? (event.parentStepId ?? null) : event.status]),
      [
        ['step.started', 'step-1', null],
        ['step.started', 'step-2', 'step-1'],
        ['step.finished', 'step-2', 'passed'],
        ['step.finished', 'step-1', 'passed'],
      ],
    )
    const assertion = events().find((event) => event.type === 'assertion.passed' && event.matcher === 'toBeVisible')
    assert.equal(assertion?.stepId, 'step-2')
  })

  check('each command names the step the test code was in when it sent it', async () => {
    const { messages, runPage } = inProcessRun(file, releaseChecklistPage)
    const verdict = await runPage(async ({ page }) => {
      await page.goto('/')
      await test.step('outer', async () => {
        await page.getByTestId('task-title').fill('Release checklist')
        await test.step('inner', () => expect(page.getByTestId('saved-task')).toBeVisible())
        await page.getByTestId('save-task').click()
      })
      await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
    })
    assert.equal(verdict.status, 'passed')
    const sent = messages.flatMap((message) => (message.type === 'command' ? [[message.command.kind, message.stepId ?? null]] : message.type === 'check' ? [[`check ${message.check.matcher}`, message.stepId ?? null]] : []))
    assert.deepEqual(sent, [
      ['goto', null],
      ['fill', 'step-1'],
      ['check toBeVisible', 'step-2'],
      ['click', 'step-1'],
      ['check toHaveText', null],
    ])
  })

  check('a failing step reports its failure and rejects with the original error', async () => {
    const { events, runPage } = inProcessRun(file, releaseChecklistPage)
    const verdict = await runPage(async () => {
      await test.step('breaks', () => {
        throw new Error('inside the step')
      })
    })
    assert.equal(verdict.failure?.message, 'Error: inside the step')
    const finished = events().find((event) => event.type === 'step.finished')
    assert.equal(finished?.type === 'step.finished' ? finished.failure?.message : undefined, 'Error: inside the step')
  })

  check('after an abort the body is left behind and later commands are refused', async () => {
    const { run, commands, runPage } = inProcessRun(file, releaseChecklistPage)
    const resume = Promise.withResolvers<void>()
    const answered = Promise.withResolvers<unknown>()
    const verdict = runPage(async ({ page }) => {
      await resume.promise
      await page.goto('/').then(
        () => answered.resolve('the command was sent'),
        (error: unknown) => answered.resolve(error),
      )
      await new Promise(() => {})
    })
    run.abort()
    const result = await verdict
    assert.equal(result.status, 'failed')
    assert.equal(result.failure, undefined, 'the parent supplies the reason it stopped the test')
    resume.resolve()
    const later = await answered.promise
    assert.ok(later instanceof RetestError, String(later))
    assert.equal(later.failure.class, 'interrupted')
    assert.deepEqual(commands, [])
  })

  check('an answer to a command this run never sent is ignored', async () => {
    const { run, commands, runPage } = inProcessRun(file, releaseChecklistPage)
    run.resolveCommand(999, { ok: false, failure: { class: 'timeout', message: 'Not for this run.' } })
    const verdict = await runPage(async ({ page }) => {
      await expect(page.getByTestId('saved-task')).toBeVisible()
    })
    assert.equal(verdict.status, 'passed')
    assert.equal(commands.length, 1)
  })

  check('misuse from JavaScript fails with a usage error that names the fix', async () => {
    const { runPage } = inProcessRun(file, releaseChecklistPage)
    const verdict = await runPage(async ({ page }) => {
      const locator: unknown = page.getByTestId('saved-task')
      expect(locator).toBe(undefined)
    })
    assert.equal(verdict.failure?.class, 'usage')
    assert.equal(verdict.failure?.message, 'toBe is for values. Use toHaveText or toBeVisible on a locator.')
  })
})

describe('child test file process end to end', () => {
  const structureFile = 'tests/support/api/files/structure.retest.ts'
  const id = (title: string): string => `${structureFile} > ${title}`

  function timeline(events: readonly RetestEvent[], testId: string): string[] {
    return events.flatMap((event) => {
      if (!('testId' in event) || event.testId !== testId) return []
      if (event.type === 'step.started') return [`${event.hook ?? 'step'} ${event.name}`]
      if (event.type === 'assertion.passed' || event.type === 'assertion.failed') {
        return [`${event.type === 'assertion.passed' ? 'passed' : event.soft ? 'soft failed' : 'failed'} ${event.matcher}`]
      }
      return []
    })
  }

  check('blocks, hooks, rows, soft checks and polls run in the process of a test file', async () => {
    const folder = newRunFolder()
    const { launch } = fakeLauncher()
    const result = await runFilesWith(
      {
        files: [structureFile],
        rootDir,
        apps: { kind: 'browser', browserPath: '/fake/chromium', baseUrl: 'http://127.0.0.1:4173' },
        timeouts: quickTimeouts,
        outputDir: folder,
        headless: true,
        signal: new AbortController().signal,
      },
      [],
      launch,
    )
    const { events } = readEvents(folder)
    const tests = result.files.flatMap((entry) => entry.tests)
    assert.deepEqual(
      tests.map((entry) => [entry.testId, entry.status]),
      [
        [id('tasks > saves a task'), 'passed'],
        [id('tasks > fails, and still cleans up'), 'failed'],
        [id('types "One"'), 'failed'],
        [id('types "Two"'), 'failed'],
      ],
    )
    assert.deepEqual(timeline(events, id('tasks > saves a task')), ['beforeEach beforeEach', 'passed toHaveText', 'afterEach afterEach', 'passed toBeVisible'])

    const cleanedUp = tests.find((entry) => entry.testId === id('tasks > fails, and still cleans up'))
    assert.equal(cleanedUp?.failure?.class, 'check_failed', 'the test keeps its own failure')
    assert.match(cleanedUp?.failure?.message ?? '', /^getByTestId\('saved-task'\) is hidden\./)
    assert.deepEqual(timeline(events, id('tasks > fails, and still cleans up')), [
      'beforeEach beforeEach',
      'failed toBeVisible',
      'afterEach afterEach',
      'passed toBeVisible',
    ])

    const row = tests.find((entry) => entry.testId === id('types "One"'))
    assert.equal(row?.failure?.class, 'check_failed')
    assert.match(row?.failure?.message ?? '', /^getByTestId\('task-title'\) has value "One", expected "Three"\./)
    assert.equal(row?.assertionCount, 2, 'the test went on past its soft failure to the poll')
    assert.deepEqual(timeline(events, id('types "One"')), ['beforeEach beforeEach', 'soft failed toHaveValue', 'passed toBe'])
  })
})
