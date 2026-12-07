import type { TestResult } from '../../src/protocol/result.ts'
import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { TASK_APP_PASSWORD } from '../../fixtures/task-app/sign-in.ts'
import { rebuildRecordedResult } from '../support/rebuild-recorded-result.ts'
import { browserPath, openApp } from './browser-harness.ts'
import { childLogIfAny, configSource, eventsOf, filesHolding, resultOf, runProject, testNamed, textHolds, writeProject } from './cli-harness.ts'

// test.beforeAll, test.afterAll and test.extend() fixtures: the order they run in, a failing beforeAll, tear-down after
// a failed test, afterAll when the process closes or ends first, repeats, two targets, and R1, R2 and R4 as they apply
// to hooks and fixtures.

const orderTests = `import { expect, test as base } from '@rehearsal-labs/retest'

const say = (text: string) => console.log('order ' + text)

const test = base.extend<{ title: string; form: { save(): Promise<void> } }>({
  title: async ({}, use) => {
    say('title set up')
    await use('Release checklist')
    say('title torn down')
  },
  form: async ({ page, title }, use) => {
    say('form set up')
    await page.goto('/')
    await use({
      save: async () => {
        await page.getByLabel('Title').fill(title)
        await page.getByRole('button', { name: 'Save' }).click()
      },
    })
    say('form torn down')
  },
})

test.beforeAll(() => say('file beforeAll'))
test.afterAll(() => say('file afterAll'))

test.describe('saving', (test) => {
  test.beforeAll(() => say('saving beforeAll'))
  test.afterAll(() => say('saving afterAll'))
  test.beforeEach(() => say('saving beforeEach'))
  test.afterEach(() => say('saving afterEach'))

  test('saves with fixtures', async ({ form, page }) => {
    say('first test')
    await form.save()
    await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
  })

  test('fails, and its fixtures are torn down', async ({ form, page }) => {
    say('second test')
    await form.save()
    await expect(page.getByTestId('saved-task')).toHaveText('never there', { timeout: 300 })
  })
})

test('runs after the block', async ({ page }) => {
  say('third test')
  await page.goto('/')
  await expect(page.getByLabel('Title')).toBeVisible()
})
`

const failingBeforeAll = `import { expect, test } from '@rehearsal-labs/retest'

test.describe('seeded', (test) => {
  test.beforeAll(async () => {
    throw new Error('the seed failed')
  })
  test.afterAll(() => {
    console.log('order seeded afterAll')
    expect('dirty').toBe('clean')
  })

  test('first in the block', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByLabel('Title')).toBeVisible()
  })

  test('second in the block', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByLabel('Title')).toBeVisible()
  })
})

test('outside the block', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByLabel('Title')).toBeVisible()
})
`

// The block's second test is not run, so its afterAll runs as the process closes; the file's afterAll fails there.
const closingTests = `import { expect, test } from '@rehearsal-labs/retest'

test.afterAll(() => {
  throw new Error('the file reset failed')
})

test.describe('db', (test) => {
  test.afterAll(() => console.log('order db afterAll'))

  test('passes first', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByLabel('Title')).toBeVisible()
  })

  test('starts from a state its setup did not save', { state: 'broken' }, async ({ page }) => {
    await page.goto('/')
  })
})
`

const brokenSetup = `import { test } from '@rehearsal-labs/retest'

test.setup('broken', async () => {
  throw new Error('no state today')
})
`

// The test never lets the process answer, so Retest ends it before the block's afterAll can run.
const timedOutTests = `import { test } from '@rehearsal-labs/retest'

test.describe('slow', (test) => {
  test.afterAll(() => console.log('order slow afterAll'))

  test('never ends', { timeout: 1000 }, () => {
    while (Date.now() > 0) {}
  })
})
`

const ruleTests = `import { expect, secret, test as base } from '@rehearsal-labs/retest'
import type { Page } from '@rehearsal-labs/retest'

const test = base.extend<{ signedIn: Page }>({
  signedIn: async ({ page }, use) => {
    await page.goto('/login')
    await page.getByLabel('User name').fill(secret('password'))
    await page.getByLabel('Password').fill(secret('password'))
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.getByTestId('account')).toHaveText('Signed in as {{password}}')
    await use(page)
  },
})

test('checks the page a fixture signed in to', async ({ signedIn }) => {
  await expect(signedIn.getByTestId('stored-user')).toHaveText('{{password}}')
})

test('has no check of its own after a fixture that checks', async ({ signedIn }) => {
  await signedIn.goto('/')
})

test.describe('a hook that checks', (test) => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
    await expect(page.getByLabel('Title')).toBeVisible()
  })

  test('has no check of its own after a hook that checks', async ({ page }) => {
    await page.getByLabel('Title').fill('Draft')
  })
})
`

// A block's tests, repeated, run under one beforeAll and one afterAll. Only their hook checks the page.
const repeatedTests = `import { expect, test } from '@rehearsal-labs/retest'

test.describe('repeated', (test) => {
  test.beforeAll(() => console.log('order beforeAll'))
  test.afterAll(() => console.log('order afterAll'))
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
    await expect(page.getByLabel('Title')).toBeVisible()
  })

  test('is checked only by its hook', async ({ page }) => {
    console.log('order test')
    await page.getByLabel('Title').fill('Draft')
  })
})
`

// One block on two targets. Each hook writes a line with its process id to a file beside the tests.
const twoTargetTests = `import { appendFileSync } from 'node:fs'
import { expect, test } from '@rehearsal-labs/retest'

const note = (text: string) => appendFileSync(new URL('../hooks.log', import.meta.url), text + ' ' + process.pid + '\\n')

test.describe('on each target', (test) => {
  test.beforeAll(() => note('beforeAll'))
  test.afterAll(() => note('afterAll'))

  test('opens the form', async ({ page }) => {
    note('test')
    await page.goto('/')
    await expect(page.getByLabel('Title')).toBeVisible()
  })
})
`

// A block that holds the db lock, on two targets. Its afterAll takes a second, so a test that started while it ran
// would write between its two lines.
const lockedTests = `import { appendFileSync } from 'node:fs'
import { expect, test } from '@rehearsal-labs/retest'

const note = (text: string) => appendFileSync(new URL('../order.log', import.meta.url), text + ' ' + process.pid + '\\n')

test.describe('db', { locks: ['db'] }, (test) => {
  test.beforeAll(() => note('beforeAll'))
  test.afterAll(async () => {
    note('afterAll started')
    await new Promise((resolve) => setTimeout(resolve, 1000))
    note('afterAll ended')
  })

  test('uses db', async ({ page }) => {
    note('test')
    await page.goto('/')
    await expect(page.getByLabel('Title')).toBeVisible()
  })
})
`

// A file whose afterAll fails in each target's process.
const failingAfterAll = `import { expect, test } from '@rehearsal-labs/retest'

test.afterAll(() => {
  throw new Error('boom')
})

test('passes', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByLabel('Title')).toBeVisible()
})
`

// A config of one app with two targets on the test browser.
function twoTargets(url: string, rest = ''): string {
  const executable = JSON.stringify(browserPath())
  return configSource(`{ apps: { web: app({ baseUrl: ${JSON.stringify(url)}, targets: { one: chromium({ executablePath: ${executable} }), two: chromium({ executablePath: ${executable} }) } }) }${rest} }`)
}

// What a test file's process printed with the word order, in the order it printed it.
function printed(run: FinishedRun, file: string): string[] {
  return childLogIfAny(run, file).split('\n').filter((line) => line.startsWith('order ')).map((line) => line.slice('order '.length))
}

// R2 holds whichever way a run treats a test with no check of its own: a warning on a pass, or a failure.
function mustCheckRule(result: TestResult): unknown {
  return result.warning?.rule ?? result.failure?.details?.['rule']
}

test('beforeAll, afterAll and fixtures run in order, a failing beforeAll fails its tests, and R1, R2 and R4 hold', async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) }, secrets: { password: env('RETEST_E2E_PASSWORD') } }`),
    'tests/order.retest.ts': orderTests,
    'tests/before-all.retest.ts': failingBeforeAll,
    'tests/rules.retest.ts': ruleTests,
    'tests/closing.retest.ts': closingTests,
    'tests/broken.retest.ts': brokenSetup,
    'tests/time-limit.retest.ts': timedOutTests,
  })
  const run = await runProject(t, root, { env: { RETEST_E2E_PASSWORD: TASK_APP_PASSWORD } })
  assert.equal(run.exit.code, 1, run.stderr)

  // Order: each block's beforeAll before its first test, fixtures around the test, the one used by another first, and
  // each block's afterAll after its last test, a failed one included.
  assert.deepEqual(printed(run, 'tests/order.retest.ts'), [
    'file beforeAll',
    'saving beforeAll',
    'saving beforeEach',
    'title set up',
    'form set up',
    'first test',
    'saving afterEach',
    'form torn down',
    'title torn down',
    'saving beforeEach',
    'title set up',
    'form set up',
    'second test',
    'saving afterEach',
    'form torn down',
    'title torn down',
    'saving afterAll',
    'third test',
    'file afterAll',
  ])
  const first = testNamed(run, 'saves with fixtures')
  assert.equal(first.status, 'passed')
  const steps = eventsOf(run.events, 'step.started').filter((event) => event.testId === first.testId)
  assert.deepEqual(steps.map((event) => [event.hook, event.name]), [
    ['beforeAll', 'beforeAll'],
    ['beforeAll', 'beforeAll'],
    ['beforeEach', 'beforeEach'],
    ['fixture', 'title'],
    ['fixture', 'form'],
    ['afterEach', 'afterEach'],
    ['fixture', 'form'],
    ['fixture', 'title'],
  ])
  const failed = testNamed(run, 'fails, and its fixtures are torn down')
  assert.deepEqual([failed.status, failed.failure?.class], ['failed', 'check_failed'])
  assert.equal(testNamed(run, 'runs after the block').status, 'passed')

  // R4: a failing beforeAll fails every test of its block, none passes or is skipped, and the afterAll still runs. Its
  // failed check is the file's: the test after it passes.
  const [firstInBlock, secondInBlock] = [testNamed(run, 'first in the block'), testNamed(run, 'second in the block')]
  assert.deepEqual([firstInBlock.status, firstInBlock.failure?.message], ['failed', 'Error: the seed failed'])
  assert.equal(secondInBlock.status, 'failed')
  assert.equal(secondInBlock.failure?.message, 'test.beforeAll() failed before "first in the block", so this test did not start. Error: the seed failed')
  const ranInBlock = eventsOf(run.events, 'action.completed').filter((event) => event.testId === firstInBlock.testId || event.testId === secondInBlock.testId)
  assert.deepEqual(ranInBlock, [], 'no test of the block ran its function')
  assert.deepEqual(printed(run, 'tests/before-all.retest.ts'), ['seeded afterAll'])
  assert.equal(testNamed(run, 'outside the block').status, 'passed')
  const fileFailure = (file: string) => resultOf(run).files.find((each) => each.file === file)?.failure?.message
  const seededFailure = fileFailure('tests/before-all.retest.ts') ?? ''
  assert.ok(seededFailure.startsWith('tests/before-all.retest.ts threw an error while no test was running: test.afterAll() of "seeded" failed: '), seededFailure)

  // R2: a check in a hook or a fixture is not the test's own.
  const checked = testNamed(run, 'checks the page a fixture signed in to')
  assert.deepEqual([checked.status, checked.warning], ['passed', undefined])
  assert.equal(mustCheckRule(testNamed(run, 'has no check of its own after a fixture that checks')), 'R2')
  assert.equal(mustCheckRule(testNamed(run, 'has no check of its own after a hook that checks')), 'R2')
  assert.equal(
    testNamed(run, 'has no check of its own after a hook that checks').warning?.message,
    'Warning: R2 must-check\nOnly a hook or a fixture checked the page.\nAdd an expect() in the test itself.',
  )

  // An afterAll runs as the process closes when the block's later test is not run, and its failure fails the file.
  assert.equal(testNamed(run, 'starts from a state its setup did not save').status, 'not_run')
  assert.deepEqual(printed(run, 'tests/closing.retest.ts'), ['db afterAll'])
  const closingFailure = 'tests/closing.retest.ts threw an error while no test was running: test.afterAll() of the file failed: Error: the file reset failed'
  assert.equal(fileFailure('tests/closing.retest.ts'), closingFailure)
  // A process that ends before a block's afterAll says so, in result.json and in the terminal.
  assert.equal(testNamed(run, 'never ends').failure?.class, 'timeout')
  assert.deepEqual(printed(run, 'tests/time-limit.retest.ts'), [])
  const notFinished = 'test.afterAll() of "slow" did not finish: the process for tests/time-limit.retest.ts ended first.'
  assert.equal(fileFailure('tests/time-limit.retest.ts'), notFinished)
  const printedFailures = eventsOf(run.events, 'file.failed').map((event) => event.failure.message)
  assert.deepEqual(printedFailures.toSorted(), [notFinished, closingFailure, seededFailure].toSorted(), 'stdout, being the events, prints each')

  // R1: the secret a fixture typed is in no file the run wrote and nowhere in its output.
  assert.ok(filesHolding(run.output, '{{password}}').includes('events.jsonl'))
  assert.deepEqual(filesHolding(run.output, TASK_APP_PASSWORD), [])
  assert.ok(!textHolds(run.stdout, TASK_APP_PASSWORD) && !textHolds(run.stderr, TASK_APP_PASSWORD))
})

test("a block's repeated tests run under one beforeAll and one afterAll, and a test only a hook checked fails the run", async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
    'tests/repeated.retest.ts': repeatedTests,
  })
  const run = await runProject(t, root, { args: ['--repeat-each', '2'], reporter: 'human' })
  assert.equal(run.exit.code, 2, run.stdout)
  assert.deepEqual(printed(run, 'tests/repeated.retest.ts'), ['beforeAll', 'test', 'test', 'afterAll'])
  const results = resultOf(run).files.flatMap((file) => file.tests)
  assert.deepEqual(results.map((each) => [each.repeat, each.status, each.warning?.reason]), [[1, 'passed', 'hook_checks'], [2, 'passed', 'hook_checks']])
  assert.ok(run.stdout.includes('Only a hook or a fixture checked the page.'), run.stdout)
})

test("a block's beforeAll and afterAll run once on each target, in that target's own process", async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, { 'retest.config.ts': twoTargets(app.url), 'tests/targets.retest.ts': twoTargetTests })
  const run = await runProject(t, root, { args: ['--workers', '2'] })
  assert.equal(run.exit.code, 0, run.stderr)
  const results = resultOf(run).files.flatMap((file) => file.tests)
  assert.deepEqual(results.map((each) => [each.variantKey, each.status]), [['web=one', 'passed'], ['web=two', 'passed']])
  // Each process ran one of the two tests, so each process id stands for one target.
  const lines = readFileSync(join(root, 'hooks.log'), 'utf8').trim().split('\n').map((line) => line.split(' '))
  const pids = [...new Set(lines.map(([, pid]) => pid))]
  assert.equal(pids.length, 2, lines.join('\n'))
  for (const pid of pids) assert.deepEqual(lines.filter(([, each]) => each === pid).map(([hook]) => hook), ['beforeAll', 'test', 'afterAll'])
})

test("a block's lock stays held until its afterAll has run as its process closes, on each target in turn", async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, { 'retest.config.ts': twoTargets(app.url, ", locks: ['db']"), 'tests/locked.retest.ts': lockedTests })
  const run = await runProject(t, root, { args: ['--workers', '2'] })
  assert.equal(run.exit.code, 0, run.stderr)
  const lines = readFileSync(join(root, 'order.log'), 'utf8').trim().split('\n').map((line) => [line.slice(0, line.lastIndexOf(' ')), line.slice(line.lastIndexOf(' ') + 1)])
  const [first, second] = [...new Set(lines.map(([, pid]) => pid))]
  const steps = ['beforeAll', 'test', 'afterAll started', 'afterAll ended']
  assert.deepEqual(lines, [...steps.map((step) => [step, first]), ...steps.map((step) => [step, second])], 'the second target waited for the first one\'s afterAll')
})

test("each target's failing afterAll fails the file, named by its target, in result.json and in the result rebuilt from the events", async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, { 'retest.config.ts': twoTargets(app.url), 'tests/boom.retest.ts': failingAfterAll })
  const run = await runProject(t, root, { args: ['--workers', '2'] })
  assert.equal(run.exit.code, 2, run.stderr)
  const told = eventsOf(run.events, 'file.failed').map((event) => event.failure.message)
  const said = (target: string) => `On ${target}: tests/boom.retest.ts threw an error while no test was running: test.afterAll() of the file failed: Error: boom`
  assert.deepEqual(told.toSorted(), [said('web=one'), said('web=two')])
  const [file] = resultOf(run).files
  assert.equal(file?.failure?.message, told[0])
  assert.equal(file?.failure?.details?.['also'], `test_error: ${told[1]}`)
  assert.deepEqual(rebuildRecordedResult(run.events).files[0]?.failure, file?.failure, 'the rebuilt result keeps both')
  assert.deepEqual(resultOf(run).browsers?.map((browser) => `${browser.app}=${browser.target?.name}`), ['web=one', 'web=two'])
})
