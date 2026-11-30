import type { TestContext } from 'node:test'
import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { TASK_APP_PASSWORD } from '../../fixtures/task-app/sign-in.ts'
import { headlessShellPath } from '../support/test-browser.ts'
import { openApp } from './browser-harness.ts'
import { budgets, configSource, eventsOf, finishRun, repositoryRoot, resultOf, runCli, runProject, showEndingAfterFinishing, startRun, testNamed, writeProject } from './cli-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// Shared-state locks on real Chrome, under workers. The task app counts how many visitors hold a named thing at
// once (`/holders/hold`), so a run shows from the outside whether two holders of one lock ever overlapped.

type Holders = { current: number; most: number; holds: number }

async function holders(url: string, name: string): Promise<Holders> {
  const response = await fetch(new URL(`/holders?name=${encodeURIComponent(name)}`, url))
  const body: unknown = await response.json()
  assert.ok(typeof body === 'object' && body !== null && 'most' in body && 'holds' in body && 'current' in body)
  const { current, most, holds } = body
  assert.ok(typeof current === 'number' && typeof most === 'number' && typeof holds === 'number')
  return { current, most, holds }
}

// A test that holds `name` at the task app for `ms`, and checks that nobody else held it meanwhile, or, with
// `until`, that someone did.
function holdingTest(title: string, options: string, name: string, query: string, overlap: string): string {
  return `test('${title}', ${options}, async ({ page }) => {
  await page.goto('/holders/hold?name=${name}&${query}')
  await expect(page.getByTestId('overlap')).toHaveText('${overlap}')
})`
}

function holdingFile(tests: readonly string[]): string {
  return `import { expect, test } from '@rehearsal-labs/retest'\n\n${tests.join('\n\n')}\n`
}

async function project(t: TestContext, files: Readonly<Record<string, string>>): Promise<{ root: string; url: string }> {
  const app = await openApp(t)
  const config = configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) }, locks: ['inbox', 'account'] }`)
  return { root: await writeProject(t, { 'retest.config.ts': config, ...files }), url: app.url }
}

/** Each attempt's hold, from the moment it had its locks to the moment its test finished, by test name. */
function holds(run: FinishedRun, lock: string): { name: string; from: number; to: number; waitedMs: number }[] {
  const finished = eventsOf(run.events, 'test.finished')
  return eventsOf(run.events, 'lock.acquired')
    .filter((event) => event.locks.includes(lock))
    .map((event) => {
      const end = finished.find((each) => each.attemptId === event.attemptId)
      assert.ok(end !== undefined, `the attempt ${event.attemptId} finished`)
      const name = resultOf(run).files.flatMap((file) => file.tests).find((each) => each.attemptId === event.attemptId)?.name ?? event.testId
      return { name, from: event.elapsedMs, to: end.elapsedMs, waitedMs: event.waitedMs }
    })
    .sort((one, other) => one.from - other.from)
}

// Every test of the run that neither passed nor was skipped, with its failure, the failures of its cleanup and what
// ended it, so a run that failed says why: a test whose body passed and whose cleanup failed is an error with no
// failure of its own. The run's own failure and each file's follow.
function unpassed(run: FinishedRun): string {
  const tests = run.result?.files.flatMap((file) => file.tests) ?? []
  const lines = tests
    .filter((each) => each.status !== 'passed' && each.status !== 'skipped')
    .map((each) => `\n${each.name}${each.variantKey === undefined ? '' : ` (${each.variantKey})`}: ${each.status} ${JSON.stringify({ failure: each.failure, cleanupFailures: each.cleanupFailures, ending: each.ending })}`)
  const files = (run.result?.files ?? []).flatMap((file) => (file.failure === undefined ? [] : [`\n${file.file}: ${JSON.stringify(file.failure)}`]))
  const own = run.result?.failure === undefined ? [] : [`\nthe run: ${JSON.stringify(run.result.failure)}`]
  return [...lines, ...files, ...own].join('')
}

function assertNoOverlap(spans: readonly { name: string; from: number; to: number }[]): void {
  for (const [index, span] of spans.entries()) {
    const previous = spans[index - 1]
    if (previous === undefined) continue
    assert.ok(span.from >= previous.to, `${span.name} took the lock at ${span.from} ms, before ${previous.name} finished at ${previous.to} ms`)
  }
}

test('without a lock, tests in different files hold the same thing at once under workers', async (t) => {
  // The control for the next test: the counter sees two holders when nothing keeps them apart.
  const { root, url } = await project(t, {
    'tests/a.retest.ts': holdingFile([holdingTest('first', '{}', 'shared', 'ms=8000&until=2', '2')]),
    'tests/b.retest.ts': holdingFile([holdingTest('second', '{}', 'shared', 'ms=8000&until=2', '2')]),
  })
  const run = await runProject(t, root, { args: ['--workers', '2'], timeouts: budgets() })
  assert.equal(run.exit.code, 0, run.stderr)
  assert.deepEqual(await holders(url, 'shared'), { current: 0, most: 2, holds: 2 })
})

test('two tests that hold a common lock never run at the same time across workers, and the others keep running beside them', async (t) => {
  const files: Record<string, string> = {}
  for (const letter of ['a', 'b', 'c', 'd']) {
    files[`tests/${letter}.retest.ts`] = holdingFile([
      holdingTest(`${letter} reads the inbox`, "{ locks: ['inbox'] }", 'inbox', 'ms=300', '1'),
      holdingTest(`${letter} reads the inbox again`, "{ locks: ['inbox'] }", 'inbox', 'ms=300', '1'),
    ])
  }
  files['tests/e.retest.ts'] = holdingFile([
    holdingTest('uses the account', "{ locks: ['account', 'inbox'] }", 'inbox', 'ms=300', '1'),
    holdingTest('holds nothing', '{}', 'free', 'ms=300', '1'),
  ])
  const { root, url } = await project(t, files)
  const run = await runProject(t, root, { args: ['--workers', '4'] })
  assert.equal(run.exit.code, 0, run.stderr)
  assert.equal(resultOf(run).counts.passed, 10)
  assert.deepEqual(await holders(url, 'inbox'), { current: 0, most: 1, holds: 9 }, 'the app never saw two inbox holders at once')

  const spans = holds(run, 'inbox')
  assert.equal(spans.length, 9)
  assertNoOverlap(spans)
  assert.ok(spans.some((span) => span.waitedMs > 0), 'some test waited for the lock')
  const waited = eventsOf(run.events, 'lock.acquired').filter((event) => event.waitedMs > 0)
  assert.ok(waited.some((event) => (event.heldBy?.length ?? 0) > 0), 'a test that waited names the test that held the lock')
  assert.equal(eventsOf(run.events, 'lock.acquired').find((event) => event.testId === testNamed(run, 'holds nothing').testId), undefined, 'a test that holds nothing records no lock')
  const both = eventsOf(run.events, 'lock.acquired').find((event) => event.testId === testNamed(run, 'uses the account').testId)
  assert.deepEqual(both?.locks, ['account', 'inbox'])
  const started = eventsOf(run.events, 'run.started')[0]
  assert.equal(started?.options.workers, 4, 'the run kept its workers')
})

test('a test is not charged against its own budget for the time it waits for a lock', async (t) => {
  // The waiter waits for the inbox longer than its whole budget and still passes, which a budget charged for the wait
  // would not let it. Its body asks the app one question, so its short budget bounds nothing but the wait.
  const budgetMs = 1500
  const app = await openApp(t)
  const holding = `import { expect, test } from '@rehearsal-labs/retest'

test('holds the inbox until released', { locks: ['inbox'] }, async ({ page }) => {
  await page.goto('/holders/hold?name=inbox&release=1')
  await expect(page.getByTestId('overlap')).toHaveText('1')
})
`
  const waiting = `import { expect, test } from '@rehearsal-labs/retest'

const appUrl = ${JSON.stringify(app.url)}
const held = async () => ((await (await fetch(new URL('/holders?name=inbox', appUrl))).json()) as { current: number }).current

test('waits until the inbox is held', async () => {
  await expect.poll(held, { timeout: 25000 }).toBe(1)
})

test('has a short budget', { locks: ['inbox'], timeout: ${budgetMs} }, async () => {
  expect(await held()).toBe(0)
})
`
  const config = configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) }, locks: ['inbox'] }`)
  const root = await writeProject(t, { 'retest.config.ts': config, 'tests/a.retest.ts': holding, 'tests/b.retest.ts': waiting })
  const started = await startRun(t, { files: [], cwd: root, browser: false, args: ['--workers', '2'] })
  // Right after its file's first test has seen the holder hold the inbox, the waiter asks for it. Retest writes no event
  // as a test begins to wait for a lock, so that test's end is the signal, and the holder lets go twice the waiter's
  // budget after it.
  const looked = await started.retest.waitForEvent('test.finished', (event) => event.testId.endsWith(' > waits until the inbox is held'))
  assert.equal(looked.status, 'passed', JSON.stringify(looked.failure))
  await delay(budgetMs * 2) // a wait longer than a budget takes real time, on the clock the run keeps both by
  const released = await fetch(new URL('/holders/release?name=inbox', app.url))
  assert.equal(released.ok, true)
  const run = await finishRun(started)
  const outcome = resultOf(run)
  // A run can end in an error with every test passed, so the message names the run's and each file's own failure too.
  const why = { run: outcome.failure?.message, files: outcome.files.map((each) => [each.file, each.failure?.message]), tests: outcome.files.flatMap((each) => each.tests).map((each) => [each.name, each.status, each.failure?.message]), stderr: run.stderr }
  assert.equal(run.exit.code, 0, JSON.stringify(why))
  showEndingAfterFinishing(t, run, 'tests/b.retest.ts')
  const short = testNamed(run, 'has a short budget')
  assert.equal(short.status, 'passed')
  const wait = eventsOf(run.events, 'lock.acquired').find((event) => event.testId === short.testId)
  assert.ok(wait !== undefined && wait.waitedMs > budgetMs, `the test waited ${wait?.waitedMs} ms for the lock, longer than its budget, and passed`)
  // The test starts once it holds the lock, and its time counts from there: its recorded duration fits between the
  // lock's grant and its end, both whole milliseconds of the run's clock, so the span may read a millisecond short.
  const begun = eventsOf(run.events, 'test.started').find((event) => event.attemptId === short.attemptId)
  const ended = eventsOf(run.events, 'test.finished').find((event) => event.attemptId === short.attemptId)
  assert.ok(begun !== undefined && ended !== undefined && wait.sequence < begun.sequence, 'the test started after it held the lock')
  assert.ok(short.durationMs <= ended.elapsedMs - wait.elapsedMs + 1, `the test's ${short.durationMs} ms count from the lock's grant, ${ended.elapsedMs - wait.elapsedMs} ms before it ended, not from the ${wait.waitedMs} ms wait`)
  assertNoOverlap(holds(run, 'inbox'))
  assert.deepEqual(await holders(app.url, 'inbox'), { current: 0, most: 1, holds: 1 }, 'the holder held the inbox once, and let go')
  const shown = await runCli(t, ['inspect', run.output, '--test', short.testId], { cwd: root })
  assert.equal(shown.exit.code, 0, shown.stderr)
  assert.match(shown.stdout, /holds lock inbox, after waiting [\d.]+s/, 'inspect shows the wait in the timeline')
  const human = await runCli(t, ['inspect', run.output], { cwd: root })
  // The test checks only a value, so it passed with R2's warning, which follows the lock it held.
  assert.match(human.stdout, /has a short budget {2}(\d+ ms|[\d.]+s) {2}passed with a warning\n {6}holds lock inbox, after waiting [\d.]+s\n/, 'the human report shows the wait under the test')
})

const example = join(repositoryRoot, 'examples/tasks')

function exampleFiles(): Record<string, string> {
  const paths = ['retest.config.ts', ...readdirSync(join(example, 'tests')).map((name) => `tests/${name}`)]
  return Object.fromEntries(paths.map((path) => [path, readFileSync(join(example, path), 'utf8')]))
}

test("the example's count of every save, which flaked under workers, passes run after run, its savers never overlapping", async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, exampleFiles())
  for (const attempt of [1, 2, 3]) {
    // The example runs with the budgets its config gives, as a person who runs it gets them. Its phone tests find their
    // button by role on a page a fresh browser has just drawn, which a loaded CI host drew after more than the two
    // seconds the harness's short budgets give an action.
    const run = await runProject(t, root, {
      args: ['--workers', '4'],
      env: { TASK_APP_URL: app.url, TASK_APP_PASSWORD, RETEST_HEADLESS_SHELL: headlessShellPath() },
      timeouts: false,
    })
    // D77 (C-001): on the Playwright driver the example's one check of the shown Delete button also finds the inert one,
    // as m2-example says; every other test of the example passes.
    const known = drivenByPlaywright() ? ['lists the buttons whose names contain "save"'] : []
    const failed = (run.result?.files.flatMap((file) => file.tests) ?? []).filter((each) => each.status !== 'passed' && each.status !== 'skipped').map((each) => each.name)
    assert.deepEqual(failed, known, `run ${attempt}: ${run.stderr}${unpassed(run)}`)
    assert.equal(run.exit.code, known.length === 0 ? 0 : 1, `run ${attempt}: ${run.stderr}${unpassed(run)}`)
    assert.equal(testNamed(run, 'the server counts one save for one click').status, 'passed', `run ${attempt}${unpassed(run)}`)
    const spans = holds(run, 'saves')
    assert.deepEqual(spans.map((span) => span.name).sort(), [
      'a task one role saves stays in its own browser',
      'saves "Groceries"',
      'saves "Release checklist"',
      'saves a task in each desktop browser',
      'saves a task in each desktop browser',
      'the server counts one save for one click',
    ])
    assertNoOverlap(spans)
  }
})
