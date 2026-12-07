import type { TestResult } from '../../src/protocol/result.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TASK_APP_PASSWORD } from '../../fixtures/task-app/sign-in.ts'
import { openApp } from './browser-harness.ts'
import { childLog, configSource, eventsOf, filesHolding, runProject, testNamed, textHolds, writeProject } from './cli-harness.ts'

// test.beforeAll, test.afterAll and test.extend() fixtures: the order they run in, a failing beforeAll, tear-down after
// a failed test, and R1, R2 and R4 as they apply to hooks and fixtures.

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
  test.afterAll(() => console.log('order seeded afterAll'))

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
  })
  const run = await runProject(t, root, { env: { RETEST_E2E_PASSWORD: TASK_APP_PASSWORD } })
  assert.equal(run.exit.code, 1, run.stderr)

  // Order: each block's beforeAll before its first test, fixtures around the test, the one used by another first, and
  // each block's afterAll after its last test, a failed one included.
  const printed = (file: string) => childLog(run, file).split('\n').filter((line) => line.startsWith('order ')).map((line) => line.slice('order '.length))
  assert.deepEqual(printed('tests/order.retest.ts'), [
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
    ['fixture', 'form'],
    ['fixture', 'title'],
    ['afterEach', 'afterEach'],
    ['fixture', 'form'],
    ['fixture', 'title'],
  ])
  const failed = testNamed(run, 'fails, and its fixtures are torn down')
  assert.deepEqual([failed.status, failed.failure?.class], ['failed', 'check_failed'])
  assert.equal(testNamed(run, 'runs after the block').status, 'passed')

  // R4: a failing beforeAll fails every test of its block, none passes or is skipped, and the afterAll still runs.
  const [firstInBlock, secondInBlock] = [testNamed(run, 'first in the block'), testNamed(run, 'second in the block')]
  assert.deepEqual([firstInBlock.status, firstInBlock.failure?.message], ['failed', 'Error: the seed failed'])
  assert.equal(secondInBlock.status, 'failed')
  assert.equal(secondInBlock.failure?.message, 'test.beforeAll() failed in "first in the block", so this test did not start. Error: the seed failed')
  const ranInBlock = eventsOf(run.events, 'action.completed').filter((event) => event.testId === firstInBlock.testId || event.testId === secondInBlock.testId)
  assert.deepEqual(ranInBlock, [], 'no test of the block ran its function')
  assert.deepEqual(printed('tests/before-all.retest.ts'), ['seeded afterAll'])
  assert.equal(testNamed(run, 'outside the block').status, 'passed')

  // R2: a check in a hook or a fixture is not the test's own.
  const checked = testNamed(run, 'checks the page a fixture signed in to')
  assert.deepEqual([checked.status, checked.warning], ['passed', undefined])
  assert.equal(mustCheckRule(testNamed(run, 'has no check of its own after a fixture that checks')), 'R2')
  assert.equal(mustCheckRule(testNamed(run, 'has no check of its own after a hook that checks')), 'R2')

  // R1: the secret a fixture typed is in no file the run wrote and nowhere in its output.
  assert.ok(filesHolding(run.output, '{{password}}').includes('events.jsonl'))
  assert.deepEqual(filesHolding(run.output, TASK_APP_PASSWORD), [])
  assert.ok(!textHolds(run.stdout, TASK_APP_PASSWORD) && !textHolds(run.stderr, TASK_APP_PASSWORD))
})
