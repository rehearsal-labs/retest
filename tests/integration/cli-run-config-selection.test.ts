import type { TestContext } from 'node:test'
import type { Emulation } from '../../src/protocol/emulation.ts'
import type { Pages } from './browser-harness.ts'
import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { test } from 'node:test'
import { playwrightDevice } from '../../src/driver/playwright/browsers-context.ts'
import { lastRunFile, lastRunSchema } from '../../src/protocol/last-run.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { browserPath, openApp, servePages } from './browser-harness.ts'
import {
  assertStdoutIsEvents,
  browserVersion,
  budgets,
  childLog,
  configSource,
  eventsOf,
  filesHolding,
  freePort,
  onlyEvent,
  parseLine,
  resultOf,
  runCli,
  runProject,
  runRetest,
  scratchFolder,
  secondBrowserPath,
  testNamed,
  textHolds,
  writeProject,
} from './cli-harness.ts'

// CLI config discovery & validation, test selection (--grep, --tag, file:line, --last-failed, --target),
// hooks/describe/for, R2/R5/soft matcher contracts, multi-target matrix & runs pairing, emulation reporting,
// page titles & navigation causes, and action event/inspect timelines.

const savesTask = `import { expect, test } from 'retest'

test('saves a task', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill('Release checklist')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})
`

function lineOf(source: string, text: string): number {
  return source.split('\n').findIndex((line) => line.includes(text)) + 1
}

// --- Config discovery, validation and overrides ---

test('no config and no --browser is a usage error that says how to go on, and nothing runs', async (t) => {
  const root = await writeProject(t, { 'tests/tasks.retest.ts': savesTask })
  for (const args of [['run'], ['run', 'tests/tasks.retest.ts']]) {
    const run = await runCli(t, args, { cwd: root })
    assert.equal(run.exit.code, 2)
    assert.equal(run.stdout, '')
    assert.equal(
      run.stderr,
      'error: No retest.config.ts here. Run npx retest init to write one, or pass --browser chromium, firefox, webkit or a path to run without a config.\nSee retest help run.\n',
    )
  }
  assert.equal(existsSync(join(root, '.retest')), false, 'nothing was written')
})

test('an invalid config is a usage error that names the file and each key at fault, before any run starts', async (t) => {
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: { web: chrome({ baseUrl: 'ftp://tasks.example' }), admin: chromium({ emulate: 'Pixel 99' }) },
  defaultApp: 'mobile',
  retry: 2,
}`),
    'tests/tasks.retest.ts': savesTask,
  })
  const run = await runProject(t, root)
  assert.equal(run.exit.code, 2)
  assert.deepEqual(run.events, [], 'no run started')
  assert.equal(existsSync(run.output), false, 'no run folder was made')
  const lines = run.stderr.split('\n')
  const named = /^error: (.+) has 4 problems:$/.exec(lines[0] ?? '')?.[1]
  assert.ok(named !== undefined && isAbsolute(named) && basename(named) === 'retest.config.ts', lines[0])
  assert.deepEqual(lines.slice(1, 5).sort(), [
    `  apps.admin.emulate: expected one of Playwright's devices, such as "Pixel 7", or an object, received "Pixel 99". Did you mean "Pixel 9"?`,
    '  apps.web.baseUrl: expected an http or https URL, received "ftp://tasks.example"',
    '  defaultApp: expected one of "web", "admin", received "mobile"',
    '  retry: unknown key',
  ])
})

test('a config that cannot be loaded, or is not where --config says, is a usage error naming it', async (t) => {
  const root = await writeProject(t, {
    'retest.config.ts': `throw new Error('the config broke while loading')\n`,
    'other.config.ts': `export const config = {}\n`,
    'tests/tasks.retest.ts': savesTask,
  })
  const broken = await runProject(t, root)
  assert.equal(broken.exit.code, 2)
  assert.match(broken.stderr, /retest\.config\.ts could not be loaded: the config broke while loading/)
  const noDefault = await runProject(t, root, { args: ['--config', 'other.config.ts'] })
  assert.equal(noDefault.exit.code, 2)
  assert.match(noDefault.stderr, /other\.config\.ts has no default export\. Write export default defineConfig\(\{ \.\.\. \}\)\./)
  const missing = await runProject(t, root, { args: ['--config', 'missing.config.ts'] })
  assert.equal(missing.exit.code, 2)
  assert.match(missing.stderr, /No config at missing\.config\.ts\./)
})

test('--browser beside a config is a usage error, since the config names the browsers', async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
    'tests/tasks.retest.ts': savesTask,
  })
  const run = await runRetest(t, { files: ['tests/tasks.retest.ts'], cwd: root })
  assert.equal(run.exit.code, 2)
  assert.match(run.stderr, /--browser runs without a config, but retest\.config\.ts is here\. Leave out --browser to use its targets\./)
  assert.equal(app.requests(), 0)
})

test('--base-url replaces the default app base URL, and app=url a named one, and the run records both', async (t) => {
  const [web, admin] = [await openApp(t), await openApp(t)]
  const nowhere = `http://127.0.0.1:${await freePort()}`
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: { web: chrome({ baseUrl: ${JSON.stringify(nowhere)} }), admin: chrome({ baseUrl: ${JSON.stringify(nowhere)} }) },
  defaultApp: 'web',
}`),
    'tests/tasks.retest.ts': savesTask,
    'tests/admin.retest.ts': savesTask.replace('async ({ page })', "{ apps: ['admin'] }, async ({ admin: page })"),
  })
  const run = await runProject(t, root, { args: ['--base-url', web.url, '--base-url', `admin=${admin.url}`] })
  assert.equal(run.exit.code, 0, run.stderr)
  assert.deepEqual(onlyEvent(run.events, 'run.started').options.baseUrls, { web: web.url, admin: admin.url })
  assert.equal(onlyEvent(run.events, 'run.started').options.config, 'retest.config.ts')
  assert.deepEqual([web.submissions(), admin.submissions()], [1, 1])
})

test('with a config and no files, every test file under the root runs, and folders starting with a dot are left out', async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
    'tests/tasks.retest.ts': savesTask,
    'more/nested/again.retest.ts': savesTask,
    '.hidden/skipped.retest.ts': 'throw new Error("a file in a dot folder was loaded")\n',
  })
  const run = await runProject(t, root)
  assert.equal(run.exit.code, 0, run.stderr)
  assert.deepEqual(onlyEvent(run.events, 'run.started').files, ['more/nested/again.retest.ts', 'tests/tasks.retest.ts'])
  assert.equal(app.submissions(), 2)
  const empty = await scratchFolder(t, 'retest-project-')
  const none = await runCli(t, ['run', '--config', join(root, 'retest.config.ts')], { cwd: empty })
  assert.equal(none.exit.code, 2)
  assert.match(none.stderr, /No test files found\. Test files end in \.retest\.ts\./)
})

test('config budgets apply under the command line ones, and several apps with no defaultApp need apps in each test', async (t) => {
  const app = await openApp(t)
  const baseUrl = JSON.stringify(app.url)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${baseUrl} }) }, timeouts: { action: 4321, test: 20000 } }`),
    'tests/tasks.retest.ts': savesTask,
  })
  const run = await runProject(t, root, { timeouts: 'test=15000' })
  assert.equal(run.exit.code, 0, run.stderr)
  const { timeouts } = onlyEvent(run.events, 'run.started').options
  assert.deepEqual([timeouts.action, timeouts.test, timeouts.assertion], [4321, 15000, 5000])

  const several = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${baseUrl} }), admin: chrome({ baseUrl: ${baseUrl} }) } }`),
    'tests/tasks.retest.ts': savesTask,
  })
  const unnamed = await runProject(t, several)
  assert.equal(unnamed.exit.code, 2)
  assert.equal(
    onlyEvent(unnamed.events, 'collection.failed').failure.message,
    '"saves a task": It declares no apps, and the config has several with no defaultApp. Name its apps, or set defaultApp.',
  )
})

// --- Test selection ---

const selectionPasses = `async () => {\n    expect(true).toBe(true)\n  }`

const selectionTaskTests = `import { expect, test } from 'retest'

test('saves a task', { tags: ['smoke'] }, ${selectionPasses})

test('archives a task', { tags: ['slow'] }, ${selectionPasses})

test.describe('admin', { tags: ['admin'] }, (test) => {
  test('lists users', ${selectionPasses})
  test('removes a user', { tags: ['slow'] }, ${selectionPasses})
})

test.for([{ n: 1 }, { n: 2 }, { n: 3 }])('row $n', { tags: ['smoke'] }, ${selectionPasses})
`

const selectionDeviceTest = `import { expect, test } from 'retest'

test('has no touch screen', { apps: ['device'] }, async ({ device }) => {
  await device.goto('/device')
  await expect(device.getByTestId('touch')).toHaveText('false')
})
`

// The task tests check values, not a page, so the config is not strict and a value check passes the run.
async function selectionProject(t: TestContext): Promise<string> {
  const app = await openApp(t)
  const baseUrl = JSON.stringify(app.url)
  return writeProject(t, {
    'retest.config.ts': configSource(`{
  strict: false,
  apps: {
    web: chrome({ baseUrl: ${baseUrl} }),
    device: app({ baseUrl: ${baseUrl}, targets: { desktop: chrome(), phone: chrome({ emulate: 'Pixel 9' }) } }),
  },
  defaultApp: 'web',
  tags: ['smoke', 'slow', 'admin'],
}`),
    'tests/tasks.retest.ts': selectionTaskTests,
    'tests/device.retest.ts': selectionDeviceTest,
  })
}

function ranTitles(run: FinishedRun): string[] {
  return eventsOf(run.events, 'test.started').map((event) => (event.variant?.['device'] === undefined ? event.name : `${event.name} ${event.variantKey}`))
}

test('--grep matches substring or regex, --tag evaluates boolean expressions, and unknown or empty selections exit 2', async (t) => {
  const root = await selectionProject(t)
  const select = async (args: readonly string[]) => {
    const run = await runProject(t, root, { files: ['tests/tasks.retest.ts'], args })
    assert.equal(run.exit.code, 0, `${args.join(' ')}: ${run.stderr}`)
    return ranTitles(run)
  }
  assert.deepEqual(await select(['--grep', 'a task']), ['saves a task', 'archives a task'])
  assert.deepEqual(await select(['--grep', '/^admin > .*user/']), ['lists users', 'removes a user'])
  assert.deepEqual(await select(['--tag', 'smoke and not slow']), ['saves a task', 'row 1', 'row 2', 'row 3'])
  assert.deepEqual(await select(['--tag', '(admin or slow) and not smoke']), ['archives a task', 'lists users', 'removes a user'])
  assert.deepEqual(await select(['--tag', 'admin', '--grep', '/REMOVE/i']), ['removes a user'])

  const badTag = await runProject(t, root, { args: ['--tag', 'smoke and smok'] })
  assert.equal(badTag.exit.code, 2)
  assert.deepEqual(badTag.events, [])
  assert.equal(
    badTag.stderr,
    'error: --tag: Unknown tag "smok" at character 11. Did you mean smoke? The config\'s tags are smoke, slow and admin.\n  smoke and smok\n            ^\nSee retest help run.\n',
  )

  const empty = await runProject(t, root, { args: ['--grep', 'nothing like this', '--tag', 'smoke'] })
  assert.equal(empty.exit.code, 2)
  assert.deepEqual(resultOf(empty).failure, { class: 'usage', message: 'No test matches --grep "nothing like this" and --tag "smoke".' })
  assert.deepEqual(eventsOf(empty.events, 'browser.started'), [])
  assert.deepEqual(eventsOf(empty.events, 'test.started'), [])
})

test('file:line keeps the test, test.for or test.describe declared on that line, and file:line#row keeps one row', async (t) => {
  const root = await selectionProject(t)
  const select = async (...lines: string[]) => {
    const run = await runProject(t, root, { files: lines.map((line) => `tests/tasks.retest.ts:${line}`) })
    assert.equal(run.exit.code, 0, `${lines.join(' ')}: ${run.stderr}`)
    return ranTitles(run)
  }
  assert.deepEqual(await select(String(lineOf(selectionTaskTests, "test.describe('admin'"))), ['lists users', 'removes a user'])
  assert.deepEqual(await select(String(lineOf(selectionTaskTests, 'test.for('))), ['row 1', 'row 2', 'row 3'])
  assert.deepEqual(await select(String(lineOf(selectionTaskTests, "test('saves a task'")), `${lineOf(selectionTaskTests, "test('lists users'")}:3`), [
    'saves a task',
    'lists users',
  ])

  const row = `tests/tasks.retest.ts:${lineOf(selectionTaskTests, 'test.for(')}#2`
  const run = await runProject(t, root, { files: [row] })
  assert.equal(run.exit.code, 0, run.stderr)
  assert.deepEqual(ranTitles(run), ['row 2'])
  const listed = await runCli(t, ['list', row], { cwd: root, env: { NO_COLOR: '1' } })
  assert.equal(listed.exit.code, 0, listed.stderr)
  assert.match(listed.stdout, /^ {2}row 2 +tests\/tasks\.retest\.ts:\d+:\d+#2$/m, 'list names the row')
  assert.doesNotMatch(listed.stdout, /row [13]/)
})

test('--last-failed runs again only the variants the last run did not pass, and --target keeps one target', async (t) => {
  const root = await selectionProject(t)
  const first = await runProject(t, root, { args: ['--grep', 'touch', '--no-agent'], reporter: 'human' })
  assert.equal(first.exit.code, 1, first.stderr)
  // The two targets run side by side, so either may end first.
  assert.deepEqual(ranTitles(first).toSorted(), ['has no touch screen device=desktop', 'has no touch screen device=phone'])
  assert.match(first.stdout, /\n {2}tests\/device\.retest\.ts {2}1 test\n/)
  assert.doesNotMatch(first.stdout, /tests\/tasks\.retest\.ts {2}/, 'a file with no test to run gets no heading')
  const line = lineOf(selectionDeviceTest, "test('has no touch screen'")
  assert.match(first.stdout, new RegExp(`Rerun +npx retest run tests/device\\.retest\\.ts:${line} --target device=phone`), 'the failure card reruns the failed variant alone')
  const recorded = parseLine(lastRunSchema, readFileSync(join(root, lastRunFile), 'utf8'), lastRunFile)
  assert.deepEqual(recorded.tests, [{ testId: 'tests/device.retest.ts > has no touch screen', variantKey: 'device=phone', status: 'failed' }])
  assert.equal(recorded.runId, resultOf(first).runId)

  const again = await runProject(t, root, { args: ['--last-failed'] })
  assert.equal(again.exit.code, 1, again.stderr)
  assert.deepEqual(ranTitles(again), ['has no touch screen device=phone'])
  assert.deepEqual(eventsOf(again.events, 'collection.completed').map((event) => event.file), ['tests/device.retest.ts'], 'only the file with a failed test was loaded')

  const desktop = await runProject(t, root, { args: ['--target', 'device=desktop'] })
  assert.equal(desktop.exit.code, 0, desktop.stderr)
  assert.deepEqual(ranTitles(desktop), ['has no touch screen device=desktop'], 'a test that does not use the named app is left out')

  const nothingLeft = await runProject(t, root, { args: ['--last-failed'] })
  assert.equal(nothingLeft.exit.code, 2)
  assert.match(nothingLeft.stderr, /The last run passed every test it ran, so --last-failed has nothing to run\./)
})

// --- Hooks, describe, test.for, R2 page_not_checked, R5 poll refusal, and expect.soft ---

const hookLog = (text: string) => `async () => {
    console.log('hook ${text}')
  }`

const hookTests = `import { expect, test } from 'retest'

test.beforeEach(${hookLog('file before')})
test.afterEach(${hookLog('file after')})

test.describe('outer', (test) => {
  test.beforeEach(${hookLog('outer before 1')})
  test.beforeEach(${hookLog('outer before 2')})
  test.afterEach(${hookLog('outer after 1')})
  test.afterEach(${hookLog('outer after 2')})

  test.describe('inner', (test) => {
    test.beforeEach(${hookLog('inner before')})
    test.afterEach(${hookLog('inner after')})

    test('runs its hooks in order', async () => {
      console.log('hook test body')
      expect(1).toBe(1)
    })
  })
})

test.describe('cleanup', (test) => {
  test.afterEach(async ({ page }) => {
    console.log('hook cleanup after ran')
    await expect(page.getByTestId('saved-task')).toHaveText('never there')
  })

  test('fails before its afterEach', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
  })
})

test.describe('rows', { tags: ['smoke'] }, (test) => {
  test.for([{ title: 'Release checklist', count: 1 }, { title: 'Groceries', count: 2 }])('saves "$title" as number $count', async (_context, { count }) => {
    expect(typeof count).toBe('number')
  })
})
`

function hookLine(text: string): number {
  return hookTests.split('\n').findIndex((line) => line.includes(`'hook ${text}'`))
}

test('hooks run outermost beforeEach first and innermost afterEach first, afterEach keeps the first failure, and R2/R5/soft rules hold', async (t) => {
  const app = await openApp(t)
  const rulesTest = `import { expect, test } from 'retest'

async function submissions(): Promise<number> {
  const response = await fetch(${JSON.stringify(`${app.url}/api/submissions`)})
  const body: unknown = await response.json()
  return typeof body === 'object' && body !== null && 'count' in body && typeof body.count === 'number' ? body.count : -1
}

test('value and poll checks warn R2 page_not_checked without repeating an action', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill('Release checklist')
  await page.getByRole('button', { name: 'Save' }).click()
  let reads = 0
  await expect.poll(async () => {
    reads += 1
    return reads < 3 ? -1 : await submissions()
  }, { intervals: [20] }).toBe(1)
  expect(reads).toBe(3)
})

test('an action inside expect.poll is refused by R5 and never sent', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill('Clicked from a poll')
  await expect.poll(async () => {
    await page.getByRole('button', { name: 'Save' }).click()
    return submissions()
  }).toBe(1)
})

test('expect.soft continues after failures and keeps every failure', async ({ page }) => {
  await page.goto('/')
  await expect.soft(page.getByTestId('saved-task')).toHaveText('a soft failure')
  expect.soft(1 + 1).toBe(3)
  await page.getByLabel('Title').fill('after the soft failures')
  await expect(page.getByLabel('Title')).toHaveValue('after the soft failures')
})
`
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
    'tests/hooks.retest.ts': hookTests,
    'tests/rules.retest.ts': rulesTest,
  })
  const run = await runProject(t, root)

  assert.equal(run.exit.code, 1, run.stderr)
  const ordered = testNamed(run, 'runs its hooks in order')
  assert.deepEqual([ordered.status, ordered.testId, ordered.describePath], [
    'passed',
    'tests/hooks.retest.ts > outer > inner > runs its hooks in order',
    ['outer', 'inner'],
  ])
  const printed = childLog(run, 'tests/hooks.retest.ts').split('\n').filter((line) => line.startsWith('hook '))
  assert.deepEqual(printed.slice(0, 9), [
    'hook file before',
    'hook outer before 1',
    'hook outer before 2',
    'hook inner before',
    'hook test body',
    'hook inner after',
    'hook outer after 1',
    'hook outer after 2',
    'hook file after',
  ])
  const hookSteps = eventsOf(run.events, 'step.started').filter((event) => event.testId === ordered.testId)
  assert.deepEqual(
    hookSteps.map((event) => [event.hook, event.location?.line]),
    [
      ['beforeEach', hookLine('file before')],
      ['beforeEach', hookLine('outer before 1')],
      ['beforeEach', hookLine('outer before 2')],
      ['beforeEach', hookLine('inner before')],
      ['afterEach', hookLine('inner after')],
      ['afterEach', hookLine('outer after 1')],
      ['afterEach', hookLine('outer after 2')],
      ['afterEach', hookLine('file after')],
    ],
  )

  const cleanup = testNamed(run, 'fails before its afterEach')
  assert.equal(cleanup.status, 'failed')
  assert.equal(cleanup.failure?.class, 'check_failed')
  assert.equal(cleanup.failure?.location?.line, lineOf(hookTests, "toHaveText('Release checklist')"), 'the failure is the test own, not the hook')
  assert.match(String(cleanup.failure?.details?.['also']), /check_failed: .*never there/s)
  assert.ok(printed.includes('hook cleanup after ran'))
  const cleanupSteps = eventsOf(run.events, 'step.finished').filter((event) => event.testId === cleanup.testId)
  assert.deepEqual(cleanupSteps.map((event) => event.status), ['passed', 'failed', 'passed'])

  const rows = resultOf(run).files.flatMap((file) => file.tests).filter((each) => each.describePath?.[0] === 'rows')
  assert.deepEqual(
    rows.map((each) => [each.testId, each.status]),
    [
      ['tests/hooks.retest.ts > rows > saves "Release checklist" as number 1', 'passed'],
      ['tests/hooks.retest.ts > rows > saves "Groceries" as number 2', 'passed'],
    ],
  )
  const collected = eventsOf(run.events, 'collection.completed').find((event) => event.file === 'tests/hooks.retest.ts')?.tests.filter((each) => each.describePath?.[0] === 'rows')
  assert.deepEqual(collected?.map((each) => each.tags), [['smoke'], ['smoke']], 'a block passes its tags down')

  // R2 page_not_checked, R5 poll action refusal, and expect.soft.
  const polled = testNamed(run, 'value and poll checks warn R2 page_not_checked without repeating an action')
  assert.deepEqual([polled.status, polled.warning?.reason], ['passed', 'page_not_checked'])
  assert.match(polled.warning?.message ?? '', /^Warning: R2 must-check\nNothing in this test checked the page\./)
  assert.equal(app.submissions(), 1, 'poll saved once and the refused poll never saved')

  const inside = testNamed(run, 'an action inside expect.poll is refused by R5 and never sent')
  assert.deepEqual([inside.status, inside.failure?.class], ['failed', 'usage'])
  assert.match(inside.failure?.message ?? '', /^Refused: R5 failure-is-final\nexpect\.poll\(\) calls its function again on every look, so the function may only read\. getByRole\('button', \{ name: 'Save' \}\)\.click\(\) on line \d+ would run again each time\.\nTake the action out of the function, and run it once before expect\.poll\(\)\.$/)
  assert.equal(eventsOf(run.events, 'action.completed').filter((event) => event.testId === inside.testId && event.command === 'click').length, 0)

  const soft = testNamed(run, 'expect.soft continues after failures and keeps every failure')
  assert.deepEqual([soft.status, soft.failure?.class], ['failed', 'check_failed'])
  assert.match(soft.failure?.message ?? '', /a soft failure/)
  assert.match(String(soft.failure?.details?.['also']), /check_failed: .*3/s)
  const softFailures = eventsOf(run.events, 'assertion.failed').filter((event) => event.testId === soft.testId)
  assert.deepEqual(softFailures.map((event) => [event.matcher, event.soft]), [['toHaveText', true], ['toBe', true]])
  assert.equal(eventsOf(run.events, 'action.completed').filter((event) => event.testId === soft.testId && event.command === 'fill').length, 1)
  assert.equal(soft.assertionCount, 3)
})

test('two tests, two test.for rows or two blocks with one name each fail their file, and nothing in it runs', async (t) => {
  const app = await openApp(t)
  const header = `import { expect, test } from 'retest'\n\n`
  const body = `async () => {\n  expect(1).toBe(1)\n}`
  const blocks = `${header}test.describe('tasks', (test) => {\n  test('saves', ${body})\n})\n\ntest.describe('tasks', (test) => {\n  test('archives', ${body})\n})\n`
  const names = `${header}test.describe('tasks', (test) => {\n  test('saves', ${body})\n  test('saves', ${body})\n})\n`
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
    'tests/rows.retest.ts': `${header}test.for([{ title: 'Groceries' }, { title: 'Groceries' }])('saves $title', ${body})\n`,
    'tests/blocks.retest.ts': blocks,
    'tests/names.retest.ts': names,
  })
  const [firstBlock, secondBlock] = blocks.split('\n').flatMap((line, index) => (line.startsWith('test.describe') ? [index + 1] : []))
  const [firstName, secondName] = names.split('\n').flatMap((line, index) => (line.includes("test('saves'") ? [index + 1] : []))
  const run = await runProject(t, root)

  assert.equal(run.exit.code, 2, run.stderr)
  const messages = Object.fromEntries(eventsOf(run.events, 'collection.failed').map((event) => [event.file, event.failure.message]))
  assert.deepEqual(messages, {
    'tests/blocks.retest.ts': `Two test.describe blocks are named "tasks", on lines ${firstBlock} and ${secondBlock}. Give each its own name.`,
    'tests/names.retest.ts': `Two tests are named "tasks > saves", on lines ${firstName} and ${secondName}. Give each test its own name.`,
    'tests/rows.retest.ts': 'Rows 1 and 2 of test.for() are both named "saves Groceries". Put a $key whose value differs between them in the name.',
  })
  assert.deepEqual(eventsOf(run.events, 'test.started'), [])
  assert.deepEqual(eventsOf(run.events, 'browser.started'), [])
})

// --- Target matrix & runs pairing ---

const reportPage = `<!doctype html><meta charset="utf-8"><title>Report</title><p data-testid="reported"></p>
<script>
const label = location.pathname.split('/')[2]
navigator.userAgentData
  .getHighEntropyValues(['fullVersionList'])
  .then(({ fullVersionList }) => fullVersionList.find(({ brand }) => brand === 'Chromium')?.version ?? 'unknown')
  .then((version) => fetch('/seen/' + label + '/' + version, { method: 'POST' }))
  .then(() => {
    document.querySelector('[data-testid="reported"]').textContent = 'reported'
  })
</script>`

function testBrowserVersions(): { chrome: string; testing: string; pagesTellApart: boolean } {
  assert.notEqual(realpathSync(browserPath()), realpathSync(secondBrowserPath()), `Both test browsers are ${browserPath()}. Set RETEST_TEST_SECOND_BROWSER to another build.`)
  const [chrome, testing] = [browserVersion(browserPath()), browserVersion(secondBrowserPath())]
  return { chrome, testing, pagesTellApart: chrome !== testing }
}

function literal(version: string): string {
  return version.replaceAll('.', '\\.')
}

async function reportSite(t: TestContext): Promise<Pages> {
  return servePages(t, Object.fromEntries(['solo', 'web', 'admin'].map((label) => [`/report/${label}`, reportPage])))
}

function reportTests(site: Pages): Record<string, string> {
  const report = (label: string) => JSON.stringify(`${site.url}/report/${label}`)
  return {
    'tests/solo.retest.ts': `import { expect, test } from 'retest'

test('reports its browser', async ({ page }) => {
  await page.goto(${report('solo')})
  await expect(page.getByTestId('reported')).toHaveText('reported')
})
`,
    'tests/pair.retest.ts': `import { expect, test } from 'retest'

test('reports both browsers', { apps: ['web', 'admin'] }, async ({ web, admin }) => {
  await web.goto(${report('web')})
  await admin.goto(${report('admin')})
  await expect(web.getByTestId('reported')).toHaveText('reported')
  await expect(admin.getByTestId('reported')).toHaveText('reported')
})
`,
  }
}

function matrixConfig(baseUrl: string, runs: string): string {
  const targets = `targets: { chrome: chrome(), testing: chromium({ executablePath: ${JSON.stringify(secondBrowserPath())} }) }`
  return configSource(`{
  apps: {
    web: app({ baseUrl: ${JSON.stringify(baseUrl)}, ${targets} }),
    admin: app({ baseUrl: ${JSON.stringify(baseUrl)}, ${targets} }),
  },
  defaultApp: 'web',
  ${runs}
}`)
}

const pairings = "runs: [{ web: 'chrome', admin: 'testing' }, { web: 'testing', admin: 'chrome' }],"

function variantsOf(run: FinishedRun, name: string): (string | undefined)[] {
  return resultOf(run)
    .files.flatMap((file) => file.tests)
    .filter((each) => each.name === name)
    .map((each) => each.variantKey)
}

test('an app with two targets runs its test on each, and a run of two such apps follows runs', async (t) => {
  const versions = testBrowserVersions()
  const [app, site] = [await openApp(t), await reportSite(t)]
  const root = await writeProject(t, { 'retest.config.ts': matrixConfig(app.url, pairings), ...reportTests(site) })
  const run = await runProject(t, root, { reporter: 'human', args: ['--no-agent'] })

  assert.equal(run.exit.code, 0, `${run.stdout}\n${run.stderr}`)
  assert.deepEqual(variantsOf(run, 'reports its browser'), ['web=chrome', 'web=testing'])
  assert.deepEqual(variantsOf(run, 'reports both browsers'), ['admin=testing,web=chrome', 'admin=chrome,web=testing'])
  assert.deepEqual(testNamed(run, 'reports its browser').variant, { web: 'chrome' })

  for (const label of ['solo', 'web', 'admin']) {
    if (versions.pagesTellApart) for (const version of [versions.chrome, versions.testing]) assert.equal(site.posts(`/seen/${label}/${version}`), 1, `${label} ${version}`)
    else assert.equal(site.posts(`/seen/${label}/${versions.chrome}`), 2, `${label} ${versions.chrome}, once on each target`)
  }

  const browsers = eventsOf(run.events, 'browser.started')
  const described = browsers.map((event) => [`${event.app}=${event.target?.name}`, event.executablePath, event.version])
  assert.deepEqual(described.sort(), [
    ['admin=chrome', browserPath(), versions.chrome],
    ['admin=testing', secondBrowserPath(), versions.testing],
    ['web=chrome', browserPath(), versions.chrome],
    ['web=testing', secondBrowserPath(), versions.testing],
  ])
  const listed = resultOf(run).browsers?.map((browser) => `${browser.app}=${browser.target?.name}`)
  assert.deepEqual(listed, ['admin=chrome', 'admin=testing', 'web=chrome', 'web=testing'], 'by app, then target')
  const pids = new Map(browsers.map((event) => [event.executablePath, event.pid]))
  assert.equal(pids.size, 2, 'targets on the same executable share one browser process')
  for (const event of [...eventsOf(run.events, 'test.started'), ...eventsOf(run.events, 'action.completed'), ...eventsOf(run.events, 'assertion.passed')]) {
    assert.ok(event.variantKey !== undefined && event.variant !== undefined, `${event.type} carries its variant`)
  }

  for (const label of ['web=chrome', 'web=testing', 'admin=testing', 'admin=chrome']) assert.ok(run.stdout.includes(label), `the report names ${label}`)
  const [chrome, testing] = [literal(versions.chrome), literal(versions.testing)]
  assert.match(run.stdout, new RegExp(`^ {2}web=chrome +Chrome ${chrome} +✓ 1 passed`, 'm'))
  assert.match(run.stdout, new RegExp(`^ {2}web=testing +Chrome ${testing} +✓ 1 passed`, 'm'))
  assert.match(run.stdout, new RegExp(`^ {2}admin=testing,web=chrome +admin: Chrome ${testing}, web: Chrome ${chrome} +✓ 1 passed`, 'm'))
  assert.match(run.stdout, /Tests +4 passed across 4 targets/)

  const inspected = await runCli(t, ['inspect', run.output, '--test', 'tests/solo.retest.ts > reports its browser', '--target', 'web=testing'], { cwd: root })
  assert.equal(inspected.exit.code, 0, inspected.stderr)
  assert.match(inspected.stdout, /reports its browser +web=testing/)
  assert.match(inspected.stdout, /\bweb +goto →/)
  const ambiguous = await runCli(t, ['inspect', run.output, '--test', 'tests/solo.retest.ts > reports its browser'], { cwd: root })
  assert.equal(ambiguous.exit.code, 2, 'a test that ran on two targets needs --target')
  assert.match(ambiguous.stderr, /--target/)
})

test('--target keeps only the runs on that target, and starts only the browsers they use', async (t) => {
  const versions = testBrowserVersions()
  const [app, site] = [await openApp(t), await reportSite(t)]
  const root = await writeProject(t, { 'retest.config.ts': matrixConfig(app.url, pairings), ...reportTests(site) })
  const run = await runProject(t, root, { args: ['--target', 'web=testing', '--browsers', '1'] })

  assert.equal(run.exit.code, 0, run.stderr)
  assert.deepEqual(variantsOf(run, 'reports its browser'), ['web=testing'])
  assert.deepEqual(variantsOf(run, 'reports both browsers'), ['admin=chrome,web=testing'])
  const seen = (label: string, version: string) => site.posts(`/seen/${label}/${version}`)
  if (versions.pagesTellApart) {
    assert.deepEqual([seen('solo', versions.testing), seen('solo', versions.chrome)], [1, 0])
    assert.deepEqual([seen('web', versions.testing), seen('admin', versions.chrome), seen('web', versions.chrome)], [1, 1, 0])
  } else {
    assert.deepEqual([seen('solo', versions.chrome), seen('web', versions.chrome), seen('admin', versions.chrome)], [1, 1, 1])
  }
  const started = eventsOf(run.events, 'browser.started').map((event) => [`${event.app}=${event.target?.name}`, event.executablePath])
  assert.deepEqual(started.sort(), [['admin=chrome', browserPath()], ['web=testing', secondBrowserPath()]])

  const both = await runProject(t, root, { args: ['--target', 'web=chrome', '--target', 'admin=chrome'] })
  assert.equal(both.exit.code, 2)
  assert.deepEqual(resultOf(both).failure, { class: 'usage', message: 'No test matches --target admin=chrome and --target web=chrome.' })
  assert.deepEqual(eventsOf(both.events, 'browser.started'), [])

  const unknown = await runProject(t, root, { args: ['--target', 'web=beta'] })
  assert.equal(unknown.exit.code, 2)
  assert.deepEqual(unknown.events, [], 'no run started')
  assert.match(unknown.stderr, /web=beta/)
  assert.match(unknown.stderr, /chrome, testing|chrome and testing/)
})

// Answers no page until `count` pages have been asked for, so a test on one target passes only while the test on the
// other target is running too.
function meeting(count: number): () => Promise<void> {
  const met = Promise.withResolvers<void>()
  let arrived = 0
  return () => {
    arrived += 1
    if (arrived >= count) met.resolve()
    return met.promise
  }
}

test("a file's tests on two targets run at the same time on two workers, and one after another on one", async (t) => {
  const meetingPage = '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><title>Meeting</title><p data-testid="met">met</p>'
  const executable = JSON.stringify(browserPath())
  const project = (url: string): Record<string, string> => ({
    'retest.config.ts': configSource(`{ apps: { web: app({ baseUrl: ${JSON.stringify(url)}, targets: { one: chromium({ executablePath: ${executable} }), two: chromium({ executablePath: ${executable} }) } }) } }`),
    'tests/meet.retest.ts': `import { expect, test } from 'retest'

test('meets the other target', async ({ page }) => {
  await page.goto('/meet')
  await expect(page.getByTestId('met')).toHaveText('met')
})
`,
  })
  const statuses = (run: FinishedRun) => resultOf(run).files.flatMap((file) => file.tests).map((each) => [each.variantKey, each.status])

  const together = await servePages(t, { '/meet': meetingPage }, { hold: meeting(2) })
  const run = await runProject(t, await writeProject(t, project(together.url)), { args: ['--workers', '2'], timeouts: budgets({ navigation: 5000 }) })
  assert.equal(run.exit.code, 0, run.stderr)
  assert.deepEqual(statuses(run), [['web=one', 'passed'], ['web=two', 'passed']])

  const apart = await servePages(t, { '/meet': meetingPage }, { hold: meeting(2) })
  const one = await runProject(t, await writeProject(t, project(apart.url)), { args: ['--workers', '1'], timeouts: budgets({ navigation: 1000 }) })
  assert.equal(one.exit.code, 1, one.stderr)
  assert.deepEqual(statuses(one), [['web=one', 'failed'], ['web=two', 'passed']], 'the first waited alone until its navigation ran out of time')
})

test('two apps with several targets and no runs entry naming both fail collection, and the other files still run', async (t) => {
  const [app, site] = [await openApp(t), await reportSite(t)]
  const root = await writeProject(t, { 'retest.config.ts': matrixConfig(app.url, "runs: [{ web: 'chrome' }],"), ...reportTests(site) })
  const run = await runProject(t, root)

  assert.equal(run.exit.code, 2, run.stderr)
  const failed = onlyEvent(run.events, 'collection.failed')
  assert.equal(failed.file, 'tests/pair.retest.ts')
  assert.equal(failed.failure.class, 'collection_failed')
  assert.equal(
    failed.failure.message,
    '"reports both browsers": This test uses "web" and "admin", which have several targets each, and no entry in runs names all of them. Add one to runs.',
  )
  assert.deepEqual(variantsOf(run, 'reports its browser'), ['web=chrome', 'web=testing'])
  const versions = [browserVersion(browserPath()), browserVersion(secondBrowserPath())]
  assert.equal(versions.reduce((posts, version) => posts + site.posts(`/seen/web/${version}`), 0), 0)
})

// --- Emulation CLI reporting ---

async function pixelNine(): Promise<Emulation> {
  const device = await playwrightDevice('Pixel 9')
  assert.ok(device !== undefined, "Playwright's devices hold a Pixel 9")
  return device.emulation
}

test('emulation applies the screen, user agent and touch, records touch click as tap, and marks every report emulated', async (t) => {
  const app = await openApp(t)
  const pixel = await pixelNine()
  const baseUrl = JSON.stringify(app.url)
  const pixelUserAgent = pixel.userAgent ?? ''
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: {
    desktop: chrome({ baseUrl: ${baseUrl} }),
    phone: chrome({ baseUrl: ${baseUrl}, emulate: 'Pixel 9' }),
    tablet: chromium({
      baseUrl: ${baseUrl},
      executablePath: ${JSON.stringify(secondBrowserPath())},
      emulate: { viewport: { width: 800, height: 1000 }, deviceScaleFactor: 2, touch: true },
    }),
  },
  defaultApp: 'desktop',
}`),
    'tests/devices.retest.ts': `import { expect, test } from 'retest'

test('the phone has the screen, user agent and touch of a Pixel 9, and sends click as tap', { apps: ['phone'] }, async ({ phone }) => {
  await phone.goto('/device')
  await expect(phone.getByTestId('width')).toHaveText('${pixel.viewport.width}')
  await expect(phone.getByTestId('pixel-ratio')).toHaveText('${pixel.deviceScaleFactor}')
  await expect(phone.getByTestId('touch')).toHaveText('true')
  await expect(phone.getByTestId('user-agent')).toHaveText(${JSON.stringify(pixelUserAgent)})
  await expect(phone.getByTestId('user-agent-header')).toHaveText(${JSON.stringify(pixelUserAgent)})
  await expect(phone.getByTestId('client-hints')).toHaveText(/Chromium/)
  await phone.getByTestId('touch-target').click()
  await expect(phone.getByTestId('touch-events')).toHaveText('touchstart touchend click:touch')
})

test('a custom emulated screen keeps touch and taps', { apps: ['tablet'] }, async ({ tablet }) => {
  await tablet.goto('/device')
  await expect(tablet.getByTestId('width')).toHaveText('800')
  await expect(tablet.getByTestId('pixel-ratio')).toHaveText('2')
  await tablet.getByTestId('touch-target').tap()
  await expect(tablet.getByTestId('touch-events')).toHaveText('touchstart touchend click:touch')
})

test('the desktop clicks with the mouse', async ({ page }) => {
  await page.goto('/device')
  await expect(page.getByTestId('touch')).toHaveText('false')
  await page.getByTestId('touch-target').click()
  await expect(page.getByTestId('touch-events')).toHaveText('click:mouse')
})
`,
    'tests/fails.retest.ts': `import { expect, test } from 'retest'

test('fails on the phone', { apps: ['phone'] }, async ({ phone }) => {
  await phone.goto('/device')
  await expect(phone.getByTestId('width')).toHaveText('1280')
})
`,
  })

  const run = await runProject(t, root, { files: ['tests/devices.retest.ts'], reporter: 'human', args: ['--no-agent'], timeouts: budgets(defaultTimeouts) })
  assert.equal(run.exit.code, 0, `${run.stdout}\n${run.stderr}`)

  const browsers = eventsOf(run.events, 'browser.started')
  assert.deepEqual(browsers.find((event) => event.app === 'phone')?.target, { name: 'chrome', device: 'Pixel 9', emulation: pixel })
  assert.deepEqual(browsers.find((event) => event.app === 'tablet')?.target, {
    name: 'chromium',
    emulation: { viewport: { width: 800, height: 1000 }, deviceScaleFactor: 2, touch: true, isMobile: false },
  })
  assert.deepEqual(browsers.find((event) => event.app === 'desktop')?.target, { name: 'chrome' })

  const clicked = testNamed(run, 'the phone has the screen, user agent and touch of a Pixel 9, and sends click as tap')
  assert.deepEqual(eventsOf(run.events, 'action.completed').filter((event) => event.testId === clicked.testId).map((event) => event.command), ['goto', 'tap'])
  const desktop = testNamed(run, 'the desktop clicks with the mouse')
  assert.ok(eventsOf(run.events, 'action.completed').some((event) => event.testId === desktop.testId && event.command === 'click'))

  assert.match(run.stdout, /phone=chrome \(emulated\)/)
  assert.match(run.stdout, /tablet=chromium \(emulated\)/)
  assert.match(run.stdout, /^ {2}phone=chrome +Chrome \S+ as Pixel 9 · emulated/m)
  assert.match(run.stdout, /^ {2}tablet=chromium +Chrome \S+ · emulated/m)
  assert.doesNotMatch(run.stdout, /desktop=chrome \(emulated\)/)

  const failed = await runProject(t, root, { files: ['tests/fails.retest.ts'], reporter: 'agent', timeouts: budgets() })
  assert.equal(failed.exit.code, 1, failed.stderr)
  assert.match(failed.stdout, /phone=chrome \(emulated\)/)

  const inspected = await runCli(t, ['inspect', failed.output], { cwd: root })
  assert.equal(inspected.exit.code, 0, inspected.stderr)
  assert.match(inspected.stdout, /emulated/)
  const inspectedJson = await runCli(t, ['inspect', failed.output, '--json'], { cwd: root })
  assert.match(inspectedJson.stdout, /"device": "Pixel 9"/)
})

// --- Page titles, navigation causes, title secret redaction & control-character stripping ---

const titlePassword = 'wren 7731 tag'
const titleVariable = 'RETEST_E2E_TITLE_PASSWORD'
const alarmPath = '/titles/echo?title=%1B%5B2J%C2%9B31mAlarm%07%C2%9B0m'
const controlCharacters = /\p{Cc}/u

function navigationsOf(run: FinishedRun, name: string, origin: string): [string, string | undefined, string | undefined][] {
  const { testId } = testNamed(run, name)
  return eventsOf(run.events, 'navigation')
    .filter((event) => event.testId === testId)
    .map((event) => [event.url.slice(origin.length), event.cause, event.title])
}

function assertPrintable(what: string, text: string): void {
  assert.equal(controlCharacters.test(text.replaceAll('\n', '')), false, `${what} holds no control character:\n${JSON.stringify(text)}`)
}

test('navigations carry titles and causes, secrets in titles are redacted, and control characters reach no report', async (t) => {
  const app = await openApp(t)
  const opens = 'records a title and a cause for each way a page opens'
  const hides = 'hides a secret the page puts in its title'
  const cleans = 'keeps no control character of a title'
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) },
  secrets: { password: env('${titleVariable}') },
}`),
    'tests/titles.retest.ts': `import { expect, secret, test } from 'retest'

test('${opens}', async ({ page }) => {
  await page.goto('/titles')
  await page.getByRole('link', { name: 'Next' }).click()
  await expect(page.getByTestId('arrived')).toHaveText('Arrived')
  await page.goto('/titles')
  await page.getByLabel('Search').fill('release notes')
  await page.getByLabel('Search').press('Enter')
  await expect(page.getByTestId('arrived')).toHaveText('Arrived')
  await page.goto('/titles')
  await page.getByRole('button', { name: 'Push' }).click()
  await page.goto('/titles/chain')
  await expect(page.getByTestId('arrived')).toHaveText('Arrived')
})

test('${hides}', async ({ page }) => {
  await page.goto('/titles/greeting')
  await page.getByLabel('Name').fill(secret('password'))
  await page.getByLabel('Name').press('Enter')
  await expect(page.getByTestId('titled')).toHaveText('Titled')
})

test('${cleans}', async ({ page }) => {
  await page.goto('${alarmPath}')
  await expect(page.getByTestId('titled')).toHaveText('Not this')
})
`,
  })
  const env = { [titleVariable]: titlePassword, NO_COLOR: '1' }
  const timeouts = budgets({ action: defaultTimeouts.action })
  const run = await runProject(t, root, { env, timeouts, reporter: 'human', args: ['--no-agent'] })
  assert.equal(run.exit.code, 1, run.stderr)

  const navigated = testNamed(run, opens)
  assert.equal(navigated.status, 'passed', JSON.stringify(navigated.failure))
  assert.deepEqual(navigationsOf(run, opens, app.url), [
    ['/titles', 'goto', 'Titles'],
    ['/titles/next', 'action', 'Next'],
    ['/titles', 'goto', 'Titles'],
    ['/titles/next', 'action', 'Next'],
    ['/titles', 'goto', 'Titles'],
    ['/titles/pushed', 'action', 'Pushed'],
    ['/titles/redirect', 'goto', 'Redirecting'],
    ['/titles/next', 'page', 'Next'],
  ])
  const ofTest = run.events.filter((event) => 'testId' in event && event.testId === navigated.testId)
  assert.deepEqual(eventsOf(ofTest, 'action.completed').map((event) => [event.command, event.pageTitle]), [
    ['goto', 'Titles'],
    ['click', 'Titles'],
    ['goto', 'Titles'],
    ['fill', 'Titles'],
    ['press', 'Titles'],
    ['goto', 'Titles'],
    ['click', 'Titles'],
    ['goto', 'Redirecting'],
  ])
  const looks = eventsOf(ofTest, 'observation')
  assert.ok(looks.length >= 3 && looks.every((look) => look.pageTitle !== undefined))
  assert.deepEqual([...new Set(looks.filter((look) => look.observed.count === 1).map((look) => look.pageTitle))], ['Next'])
  assert.deepEqual(eventsOf(ofTest, 'assertion.passed').map((check) => check.pageTitle), ['Next', 'Next', 'Next'])

  const hidden = testNamed(run, hides)
  assert.equal(hidden.status, 'passed', JSON.stringify(hidden.failure))
  assert.deepEqual(navigationsOf(run, hides, app.url), [
    ['/titles/greeting', 'goto', 'Greeting'],
    ['/titles/echo', 'action', '{{password}}'],
  ])
  assert.equal(eventsOf(run.events, 'assertion.passed').find((event) => event.testId === hidden.testId)?.pageTitle, '{{password}}')
  assert.deepEqual(filesHolding(run.output, titlePassword), [])
  assert.ok(!textHolds(run.stdout, titlePassword) && !textHolds(run.stderr, titlePassword))

  const cleaned = testNamed(run, cleans)
  assert.deepEqual([cleaned.status, cleaned.failure?.class], ['failed', 'check_failed'])
  assert.deepEqual(navigationsOf(run, cleans, app.url), [['/titles/echo', 'goto', '[2J31mAlarm 0m']])
  assert.equal(eventsOf(run.events, 'assertion.failed').find((event) => event.testId === cleaned.testId)?.pageTitle, '[2J31mAlarm 0m')

  const agent = await runProject(t, root, { env, timeouts, reporter: 'agent', args: ['--grep', 'control'] })
  const replayed = await runCli(t, ['inspect', run.output], { env })
  const timelines = await Promise.all([opens, hides, cleans].map((name) => runCli(t, ['inspect', run.output, '--test', testNamed(run, name).testId], { env })))
  for (const [what, text] of [
    ['the live human report', run.stdout],
    ['the agent report', agent.stdout],
    ['the replayed report', replayed.stdout],
    ...timelines.map((timeline, index): [string, string] => [`timeline ${index + 1}`, timeline.stdout]),
  ] as const) {
    assertPrintable(what, text)
  }
  for (const report of [run.stdout, replayed.stdout]) {
    assert.match(report, /\n {4}Page {13}"\[2J31mAlarm 0m" at http:\/\/127\.0\.0\.1:\d+\/titles\/echo\n/)
  }
  const [opened, echoed] = timelines.map((timeline) => timeline.stdout)
  for (const line of [
    `navigated to "Titles" at ${app.url}/titles, by goto`,
    `navigated to "Next" at ${app.url}/titles/next, by an action`,
    `navigated to "Pushed" at ${app.url}/titles/pushed, by an action`,
    `navigated to "Redirecting" at ${app.url}/titles/redirect, by goto`,
    `navigated to "Next" at ${app.url}/titles/next, by the page`,
  ]) {
    assert.ok(opened?.includes(line), `inspect shows ${line}:\n${opened}`)
  }
  assert.ok(echoed?.includes(`navigated to "{{password}}" at ${app.url}/titles/echo, by an action`), echoed)
})

// --- Action CLI event records, inspect timeline formatting & single-click state check ---

test('inspect formats select, check, uncheck and scroll actions accurately, and locked settings fail after one click', async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
    'tests/actions.retest.ts': `import { expect, test } from 'retest'

test('chooses, ticks and scrolls', async ({ page }) => {
  await page.goto('/actions/choices')
  await page.getByLabel('Country').select('Canada')
  await page.getByLabel('Country').select({ value: 'mx' })
  await page.getByLabel('Country').select('Mexico')
  await page.getByLabel('Toppings').select(['Basil', { value: 'olives' }])
  await page.getByLabel('Toppings').select(['Garlic'])
  await page.getByLabel('I agree').check()
  await page.getByTestId('agree').check()
  await page.getByLabel('I agree').uncheck()
  await page.getByLabel('Newsletter').check()
  await expect(page.getByTestId('country-shown')).toHaveText('mx')
  await page.goto('/actions/scroll')
  await page.getByTestId('terms').scroll({ y: 2000 })
  await expect(page.getByTestId('accept-state')).toHaveText('enabled')
  await page.scroll({ y: 5000 })
  await expect(page.getByTestId('items-count')).toHaveText('30')
})

test('clicks a locked setting once and fails', async ({ page }) => {
  await page.goto('/actions/choices')
  await page.getByLabel('Locked setting').check()
})
`,
  })
  const run = await runProject(t, root)
  assertStdoutIsEvents(run)
  assert.equal(run.exit.code, 1, run.stderr)

  const passed = testNamed(run, 'chooses, ticks and scrolls')
  assert.equal(passed.status, 'passed', JSON.stringify(passed.failure))
  assert.equal(app.loads(), 1)
  const actions = eventsOf(run.events, 'action.completed')
    .filter((event) => event.testId === passed.testId && ['select', 'check', 'uncheck', 'scroll'].includes(event.command))
    .map(({ command, choices, multiple, changed, via, scroll }) => ({ command, choices, multiple, changed, via, scroll }))
    .map((fields) => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)))
  assert.deepEqual(actions, [
    { command: 'select', choices: [{ label: 'Canada' }], changed: true },
    { command: 'select', choices: [{ value: 'mx' }], changed: true },
    { command: 'select', choices: [{ label: 'Mexico' }], changed: false },
    { command: 'select', choices: [{ label: 'Basil' }, { value: 'olives' }], multiple: true, changed: true },
    { command: 'select', choices: [{ label: 'Garlic' }], multiple: true, changed: true },
    { command: 'check', changed: true },
    { command: 'check', changed: false },
    { command: 'uncheck', changed: true },
    { command: 'check', changed: true, via: 'label' },
    { command: 'scroll', scroll: { x: 0, y: 2000 } },
    { command: 'scroll', scroll: { x: 0, y: 5000 } },
  ])

  const locked = testNamed(run, 'clicks a locked setting once and fails')
  assert.deepEqual([locked.status, locked.failure?.class, locked.failure?.details], ['failed', 'not_actionable', { check: 'state', inputSent: true }])
  assert.equal(locked.failure?.message, "Could not check getByLabel('Locked setting'): Retest clicked it once, and it stayed unchecked. Retest does not click again.")
  assert.equal(app.toggles(), 1)

  const timeline = await runCli(t, ['inspect', run.output, '--test', passed.testId], { env: { NO_COLOR: '1' } })
  assert.equal(timeline.exit.code, 0, timeline.stderr)
  for (const line of [
    "getByLabel('Country').select('Canada')",
    "getByLabel('Country').select({ value: 'mx' })",
    "getByLabel('Country').select('Mexico'), already selected, sent nothing",
    "getByLabel('Toppings').select(['Basil', { value: 'olives' }])",
    "getByLabel('Toppings').select(['Garlic'])",
    "getByTestId('agree').check(), already checked, sent nothing",
    "getByLabel('Newsletter').check(), clicked its label",
  ]) {
    assert.ok(timeline.stdout.includes(line), `inspect shows ${line}:\n${timeline.stdout}`)
  }
  assert.ok(!timeline.stdout.includes('set by script'), `nothing is set by script:\n${timeline.stdout}`)
})
