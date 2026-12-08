import type { TestContext } from 'node:test'
import type { DiagnosticLine } from '../../src/protocol/diagnostics.ts'
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { RecordIdentity } from '../../src/protocol/identity.ts'
import type { TestResult } from '../../src/protocol/result.ts'
import type { FinishedRun } from './cli-harness.ts'
import type { HostedRun } from './participants-harness.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { startTaskApp } from '../../fixtures/task-app/server.ts'
import { TASK_APP_PASSWORD } from '../../fixtures/task-app/sign-in.ts'
import { defaultEvaluationTimeoutMs } from '../../src/config/read-evaluation.ts'
import { parseArtifact } from '../../src/diagnostics/artifact.ts'
import { profilePrefix } from '../../src/driver/playwright/profiles.ts'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { formatSessionId } from '../../src/protocol/evidence.ts'
import { childLogFile, eventsFile, resultFile } from '../../src/protocol/run-folder.ts'
import { parse } from '../../src/protocol/schema.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { consoleHost } from '../../src/shared/process-supervisor.ts'
import { heldLaunches, holdLaunch, launchesHeldByJob, prepareOwnedLaunch } from '../../src/shared/process-system.ts'
import { isGoneWithin } from '../support/run-harness.ts'
import { browserPath, groupExists, openApp, waitForGroupEnd } from './browser-harness.ts'
import {
  budgets,
  childLog,
  childLogIfAny,
  configSource,
  environmentOutsideJob,
  eventsOf,
  finishRun,
  inspectJson,
  isRunning,
  onlyEvent,
  onlyTest,
  printedPids,
  profilesIn,
  repositoryRoot,
  resultOf,
  runCli,
  runProject,
  sendStop,
  showEndingAfterFinishing,
  startRun,
  testNamed,
  writeProject,
} from './cli-harness.ts'
import { holders as participantHolders, resultNamed, runHostProgram } from './participants-harness.ts'

// Concurrency locks, session resource budgets, test controls (skip/only/timeouts), command lanes, signal interruption,
// test-file process exit handling, and end-to-end record identity joins.

describe('locks', () => {
  type Holders = { current: number; most: number; holds: number }

  async function holders(url: string, name: string): Promise<Holders> {
    const response = await fetch(new URL(`/holders?name=${encodeURIComponent(name)}`, url))
    const body: unknown = await response.json()
    assert.ok(typeof body === 'object' && body !== null && 'most' in body && 'holds' in body && 'current' in body)
    const { current, most, holds } = body
    assert.ok(typeof current === 'number' && typeof most === 'number' && typeof holds === 'number')
    return { current, most, holds }
  }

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
        holdingTest(`${letter} reads the inbox`, "{ locks: ['inbox'] }", 'inbox', 'ms=150', '1'),
        holdingTest(`${letter} reads the inbox again`, "{ locks: ['inbox'] }", 'inbox', 'ms=150', '1'),
      ])
    }
    files['tests/e.retest.ts'] = holdingFile([
      holdingTest('uses the account', "{ locks: ['account', 'inbox'] }", 'inbox', 'ms=150', '1'),
      holdingTest('holds nothing', '{}', 'free', 'ms=150', '1'),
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
    // The tests in b read the inbox's holders from the app's server, not a page, so each passes with R2's warning, which
    // the report below shows. The run is not strict, so those warnings leave it green.
    const started = await startRun(t, { files: [], cwd: root, browser: false, args: ['--workers', '2', '--no-strict'] })
    const looked = await started.retest.waitForEvent('test.finished', (event) => event.testId.endsWith(' > waits until the inbox is held'))
    assert.equal(looked.status, 'passed', JSON.stringify(looked.failure))
    await delay(budgetMs * 2)
    const released = await fetch(new URL('/holders/release?name=inbox', app.url))
    assert.equal(released.ok, true)
    const run = await finishRun(started)
    const outcome = resultOf(run)
    const why = { run: outcome.failure?.message, files: outcome.files.map((each) => [each.file, each.failure?.message]), tests: outcome.files.flatMap((each) => each.tests).map((each) => [each.name, each.status, each.failure?.message]), stderr: run.stderr }
    assert.equal(run.exit.code, 0, JSON.stringify(why))
    showEndingAfterFinishing(t, run, 'tests/b.retest.ts')
    const short = testNamed(run, 'has a short budget')
    assert.equal(short.status, 'passed')
    const wait = eventsOf(run.events, 'lock.acquired').find((event) => event.testId === short.testId)
    assert.ok(wait !== undefined && wait.waitedMs > budgetMs, `the test waited ${wait?.waitedMs} ms for the lock, longer than its budget, and passed`)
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
    assert.match(human.stdout, /has a short budget {2}(\d+ ms|[\d.]+s) {2}passed with a warning\n {6}holds lock inbox, after waiting [\d.]+s\n/, 'the human report shows the wait under the test')
  })

  const example = join(repositoryRoot, 'examples/tasks')

  function exampleFiles(): Record<string, string> {
    const paths = ['retest.config.ts', ...readdirSync(join(example, 'tests')).map((name) => `tests/${name}`)]
    return Object.fromEntries(paths.map((path) => [path, readFileSync(join(example, path), 'utf8')]))
  }

  test("the example's count of every save passes under workers with its savers never overlapping", async (t) => {
    const app = await openApp(t)
    const root = await writeProject(t, exampleFiles())
    const run = await runProject(t, root, {
      args: ['--workers', '4'],
      env: { TASK_APP_URL: app.url, TASK_APP_PASSWORD },
      timeouts: false,
    })
    const known = ['lists the buttons whose names contain "save"']
    const failed = (run.result?.files.flatMap((file) => file.tests) ?? []).filter((each) => each.status !== 'passed' && each.status !== 'skipped').map((each) => each.name)
    assert.deepEqual(failed, known, `${run.stderr}${unpassed(run)}`)
    assert.equal(run.exit.code, known.length === 0 ? 0 : 1, `${run.stderr}${unpassed(run)}`)
    assert.equal(testNamed(run, 'the server counts one save for one click').status, 'passed', unpassed(run))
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
  })
})

describe('resources and leases', () => {
  type Printed = Record<string, unknown>

  function hostProgram(url: string, body: string): string {
    return `import { chrome, defineConfig } from '@rehearsal-labs/retest'
import { resolveSecrets, runFiles, SessionBudget, validateConfig } from '@rehearsal-labs/retest/runner'
import { join } from 'node:path'

const folder = process.argv.at(-1) ?? ''
const loaded = validateConfig(defineConfig({ apps: { web: chrome({ baseUrl: ${JSON.stringify(url)} }), admin: chrome({ baseUrl: ${JSON.stringify(url)} }) }, defaultApp: 'web', locks: ['inbox'] }), join(process.cwd(), 'host.config.ts'))
if (!loaded.ok) throw new Error(loaded.failure.message)
const secrets = resolveSecrets(loaded.config, {})
if (!secrets.ok) throw new Error(secrets.failure.message)
const timeouts = ${JSON.stringify(defaultTimeouts)}
const run = (output, files, extra) => runFiles({
  files, rootDir: process.cwd(), apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets }, timeouts,
  outputDir: join(folder, output), headless: true, signal: new AbortController().signal, workers: 2, lastRunFile: false, ...extra,
}, extra.reporters ?? [])
${body}
`
  }

  function printedOf(stdout: string): Printed {
    const parsed: unknown = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}')
    assert.ok(typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))
    return Object.fromEntries(Object.entries(parsed))
  }

  function testsOf(run: HostedRun | undefined): TestResult[] {
    return run?.result?.files.flatMap((file) => file.tests) ?? []
  }

  function timelineOf(run: HostedRun | undefined): string {
    const named = (event: RetestEvent): string => ('testId' in event && typeof event.testId === 'string' ? ` (${event.testId.split(' > ').at(-1) ?? ''})` : '')
    return (run?.events ?? []).map((event) => `${Math.round(event.elapsedMs)} ${event.type}${named(event)}`).join(', ')
  }

  function ofAttempt<Type extends RetestEvent['type']>(events: readonly RetestEvent[], type: Type, attemptId: string): Extract<RetestEvent, { type: Type }>[] {
    return eventsOf(events, type).filter((event) => 'attemptId' in event && event.attemptId === attemptId)
  }

  function holdingTest(title: string, options: string, name: string, ms: number): string {
    return `test('${title}', ${options}, async ({ page }) => {
  await page.goto('/holders/hold?name=${name}&ms=${ms}')
  await expect(page.getByTestId('overlap')).toHaveText('1')
})`
  }

  function file(...tests: string[]): string {
    return `import { expect, test } from '@rehearsal-labs/retest'\n\n${tests.join('\n\n')}\n`
  }

  async function inspect(t: TestContext, root: string, run: HostedRun, testId?: string): Promise<string> {
    const shown = await runCli(t, ['inspect', run.output, ...(testId === undefined ? [] : ['--test', testId])], { cwd: root })
    assert.equal(shown.exit.code, 0, shown.stderr)
    return shown.stdout
  }

  test('two workers, a shared lock and session limits: holders never overlap, and a wait is recorded and left out of the duration', async (t) => {
    const app = await openApp(t)
    const budgetMs = 1500
    const held = `const held = async () => ((await (await fetch(new URL('/holders?name=inbox', ${JSON.stringify(app.url)}))).json()) as { current: number }).current`
    const waitsUntilHeld = `test('b waits until the inbox is held', async () => {
  await expect.poll(held, { timeout: 25000 }).toBe(1)
})`
    const shortBudget = `test('b has a short budget', { locks: ['inbox'], timeout: ${budgetMs} }, async () => {
  expect(await held()).toBe(0)
})`
    const body = `const letGo = async () => {
  await new Promise((resolve) => setTimeout(resolve, ${budgetMs * 2}))
  await fetch(new URL('/holders/release?name=inbox', ${JSON.stringify(app.url)}))
}
const releaser = { name: 'releaser', onEvent: (event) => { if (event.type === 'test.finished' && event.testId.endsWith(' > b waits until the inbox is held')) void letGo() }, onRunEnd: () => undefined }
const budget = new SessionBudget({ perOwner: 2, host: 2 })
const result = await run('shared', ['tests/a.retest.ts', 'tests/b.retest.ts'], { sessions: { owner: 'agent-1', budget, waitMs: 30000 }, reporters: [releaser], strict: false })
const peak = budget.peak()
const after = budget.snapshot()
process.stdout.write(JSON.stringify({ exitCode: result.exitCode, peak: peak.host, after: { host: after.host, waiting: after.waiting } }) + '\\n')`
    const root = await writeProject(t, {
      'package.json': '{ "type": "module" }\n',
      'host.ts': hostProgram(app.url, body),
      'tests/a.retest.ts': file(
        `test('a holds the inbox', { locks: ['inbox'] }, async ({ page }) => {
  await page.goto('/holders/hold?name=inbox&release=1')
  await expect(page.getByTestId('overlap')).toHaveText('1')
})`,
        `test('a uses both apps', { apps: ['web', 'admin'] }, async ({ web, admin }) => {
  await Promise.all([web.goto('/holders/hold?name=pair&ms=300'), admin.goto('/holders/hold?name=pair&ms=300')])
  await expect(web.getByTestId('held-name')).toHaveText('pair')
})`,
      ),
      'tests/b.retest.ts': file(held, waitsUntilHeld, shortBudget),
    })
    // The b tests read the inbox's holders from the app's server, not a page, so the run is not strict.
    const hosted = await runHostProgram(t, root, 'host.ts', ['shared'])
    assert.equal(hosted.code, 0, hosted.stderr)
    const run = hosted.runs['shared']
    assert.ok(run?.result !== undefined)
    const why = { printed: printedOf(hosted.stdout), run: run.result.failure?.message, files: run.result.files.map((each) => [each.file, each.failure?.message]), tests: run.result.files.flatMap((each) => each.tests).map((each) => [each.name, each.status, each.failure?.message]) }
    assert.deepEqual(printedOf(hosted.stdout), { exitCode: 0, peak: 2, after: { host: 0, waiting: 0 } }, JSON.stringify(why))
    showEndingAfterFinishing(t, run, 'tests/b.retest.ts')
    assert.equal(run.result.counts.passed, 4)
    const inbox = await participantHolders(app.url, 'inbox')
    assert.deepEqual([inbox.most, inbox.current, inbox.holds], [1, 0, 1], 'the holder held the inbox once, and let go')

    const holder = resultNamed(run.result, 'a holds the inbox')
    const short = resultNamed(run.result, 'b has a short budget')
    const acquired = ofAttempt(run.events, 'lock.acquired', short.attemptId)[0]
    assert.ok(acquired !== undefined)
    assert.ok(acquired.waitedMs > budgetMs, `it waited ${acquired.waitedMs} ms for the inbox, longer than its ${budgetMs} ms budget`)
    const ended = ofAttempt(run.events, 'test.finished', short.attemptId)[0]
    assert.ok(ended !== undefined && short.durationMs <= ended.elapsedMs - acquired.elapsedMs + 1, `and passed, its ${short.durationMs} ms counted from the lock's grant, not from the ${acquired.waitedMs} ms wait`)
    assert.deepEqual(acquired.heldBy, [holder.testId])
    const reserved = ofAttempt(run.events, 'session.reserved', short.attemptId)[0]
    const taken = ofAttempt(run.events, 'lease.taken', short.attemptId)[0]
    assert.ok(reserved !== undefined && taken !== undefined && acquired.sequence < reserved.sequence && reserved.sequence < taken.sequence, 'the lock when granted, then the sessions, then the whole lease')
    assert.deepEqual(taken.lease.covers.map((part) => part.kind), ['lock', 'sessions'])
    for (const event of eventsOf(run.events, 'session.reserved')) assert.ok(event.active.host <= 2)
    for (const each of testsOf(run)) assert.deepEqual(each.execution?.sessions.map((session) => session.resource).filter((resource) => resource !== 'browser-context'), [], 'every Chrome session is a browser context')

    const report = await inspect(t, root, run)
    assert.match(report, /b has a short budget {2}(\d+ ms|[\d.]+s) {2}passed with a warning\n {6}holds lock inbox, after waiting [\d.]+s\n {6}held by tests\/a\.retest\.ts > a holds the inbox\n/)
  })

  test('a test whose reservation runs out of time ends setup_failed, naming what it waited for and who held it', async (t) => {
    const app = await openApp(t)
    const body = `const budget = new SessionBudget({ perOwner: 1, host: 1 })
const result = await run('limited', ['tests/a.retest.ts', 'tests/b.retest.ts'], { sessions: { owner: 'agent-1', budget, waitMs: 800 } })
const after = budget.snapshot()
process.stdout.write(JSON.stringify({ exitCode: result.exitCode, after: { host: after.host, waiting: after.waiting } }) + '\\n')`
    const root = await writeProject(t, {
      'package.json': '{ "type": "module" }\n',
      'host.ts': hostProgram(app.url, body),
      'tests/a.retest.ts': file(holdingTest('a holds the only session', '{}', 'only', 3000)),
      'tests/b.retest.ts': file(holdingTest('b holds the only session', '{}', 'only', 3000)),
    })
    const hosted = await runHostProgram(t, root, 'host.ts', ['limited'])
    assert.equal(hosted.code, 0, hosted.stderr)
    assert.deepEqual(printedOf(hosted.stdout), { exitCode: 2, after: { host: 0, waiting: 0 } })
    const run = hosted.runs['limited']
    const ran = testsOf(run).find((each) => each.status === 'passed')
    const refused = testsOf(run).find((each) => each.status === 'not_run')
    assert.ok(run !== undefined && ran !== undefined && refused !== undefined, JSON.stringify(testsOf(run).map((each) => [each.name, each.status])))
    assert.equal(refused.failure?.class, 'setup_failed')
    assert.match(refused.failure?.message ?? '', /^Not run: 1 session for "agent-1" did not come free within 800 ms\. When it gave up, "agent-1" held 1 of 1 and the host 1 of 1\.$/)
    assert.equal(refused.failure?.details?.['waitedFor'], '1 session of agent-1')
    assert.equal(refused.failure?.details?.['heldBy'], ran.testId)
    const waitedMs = Number(refused.failure?.details?.['waitedMs'])
    assert.ok(waitedMs >= 799, `the session wait gave up after ${waitedMs} ms, where its time was 800 ms`)
    assert.equal(refused.durationMs, 0, 'a test that never got what it needed took no time of its own')
    assert.deepEqual(ofAttempt(run.events, 'session.reserved', refused.attemptId), [], 'it reserved nothing')
    assert.equal((await participantHolders(app.url, 'only')).most, 1)

    const card = await inspect(t, root, run, refused.testId)
    assert.match(card, /\n {4}Waited for {7}"1 session of agent-1"\n/)
    assert.match(card, new RegExp(`\\n {4}Held by {10}"${ran.testId.replaceAll('.', '\\.')}"\\n`))
  })

  // Exceeds defaultTimeouts.cleanup (10 s) + 400 ms grant-to-stop so a slow browser.close() still proves the run ended before the hold could finish.
  const holdMs = 15_000

  test('a run stopped while tests wait for the inbox withdraws them, and leaves nothing held or waiting', async (t) => {
    const app = await openApp(t)
    const body = `const budget = new SessionBudget({ perOwner: 3, host: 3 })
const stop = new AbortController()
let waitingWhenStopped = -1
let grantedAt = -1
let stoppedAt = -1
const stopper = {
  name: 'stopper',
  onEvent: (event) => {
    if (event.type !== 'lock.acquired' || stop.signal.aborted) return
    grantedAt = performance.now()
    setTimeout(() => {
      waitingWhenStopped = budget.snapshot().waiting
      stoppedAt = performance.now()
      stop.abort({ class: 'interrupted', message: 'The host stopped the run while tests waited for the inbox.' })
    }, 400)
  },
  onRunEnd: () => undefined,
}
const startedAt = performance.now()
const stopped = await run('stopped', ['tests/a.retest.ts', 'tests/b.retest.ts', 'tests/c.retest.ts'], { workers: 3, signal: stop.signal, reporters: [stopper], sessions: { owner: 'agent-1', budget, waitMs: 60000 } })
const endedAt = performance.now()
const timing = { runMs: Math.round(endedAt - startedAt), grantToStopMs: Math.round(stoppedAt - grantedAt), sinceStopMs: Math.round(endedAt - stoppedAt) }
const after = budget.snapshot()
const next = await run('next', ['tests/next.retest.ts'], { sessions: { owner: 'agent-1', budget, waitMs: 60000 } })
process.stdout.write(JSON.stringify({ stopped: stopped.exitCode, timing, waitingWhenStopped, after: { host: after.host, waiting: after.waiting }, next: next.exitCode }) + '\\n')`
    const files: Record<string, string> = { 'package.json': '{ "type": "module" }\n', 'host.ts': hostProgram(app.url, body) }
    for (const letter of ['a', 'b', 'c']) files[`tests/${letter}.retest.ts`] = file(holdingTest(`${letter} holds the inbox`, "{ locks: ['inbox'] }", 'stopped', holdMs))
    files['tests/next.retest.ts'] = file(holdingTest('takes a session at once', '{}', 'next', 0))
    const root = await writeProject(t, files)
    const hosted = await runHostProgram(t, root, 'host.ts', ['stopped', 'next'])
    assert.equal(hosted.code, 0, hosted.stderr)
    const printed = printedOf(hosted.stdout)
    const stopped = hosted.runs['stopped']
    const timing = printed['timing']
    assert.ok(typeof timing === 'object' && timing !== null && 'runMs' in timing && 'grantToStopMs' in timing && 'sinceStopMs' in timing, JSON.stringify(printed))
    const { runMs, grantToStopMs, sinceStopMs } = timing
    assert.ok(typeof runMs === 'number' && typeof grantToStopMs === 'number' && typeof sinceStopMs === 'number' && grantToStopMs >= 0, JSON.stringify(timing))
    t.diagnostic(`The stopped run took ${runMs} ms, ${sinceStopMs} ms of them after the stop, sent ${grantToStopMs} ms after the inbox was granted: ${timelineOf(stopped)}`)
    assert.ok(sinceStopMs < holdMs - grantToStopMs, `the stopped run ended ${sinceStopMs} ms after the stop, sent ${grantToStopMs} ms after the inbox was granted, so before the hold could finish: ${timelineOf(stopped)}`)
    assert.deepEqual({ ...printed, timing: 0 }, { stopped: 130, timing: 0, waitingWhenStopped: 0, after: { host: 0, waiting: 0 }, next: 0 }, 'the waiters waited for the inbox, not for sessions; afterwards nothing is held or waiting')

    assert.ok(stopped?.result !== undefined)
    assert.equal(stopped.result.status, 'interrupted')
    const acquired = eventsOf(stopped.events, 'lock.acquired')
    assert.equal(acquired.length, 1, 'one test held the inbox')
    const [held] = acquired
    assert.ok(held !== undefined)
    const waiters = testsOf(stopped).filter((each) => each.attemptId !== held.attemptId)
    assert.deepEqual(
      waiters.map((each) => [each.status, each.ending?.kind]),
      [
        ['not_run', 'cancelled'],
        ['not_run', 'cancelled'],
      ],
    )
    for (const waiter of waiters) assert.deepEqual([...ofAttempt(stopped.events, 'lock.acquired', waiter.attemptId), ...ofAttempt(stopped.events, 'session.reserved', waiter.attemptId)], [], 'a withdrawn waiter held nothing')
    for (const reserved of eventsOf(stopped.events, 'session.reserved')) assert.equal(ofAttempt(stopped.events, 'session.released', reserved.attemptId).length, 1, 'every session reserved was given back')
    assert.equal((await participantHolders(app.url, 'stopped')).current, 0)

    const report = await inspect(t, root, stopped)
    assert.match(report, /Not run\n/)
    for (const waiter of waiters) {
      const shown = await inspect(t, root, stopped, waiter.testId)
      assert.doesNotMatch(shown, /holds lock|holds \d+ session/, `${waiter.name} shows nothing held`)
    }
    const next = hosted.runs['next']
    assert.ok(next?.result !== undefined)
    const quick = resultNamed(next.result, 'takes a session at once')
    const reserved = ofAttempt(next.events, 'session.reserved', quick.attemptId)
    assert.deepEqual(reserved.map((event) => [event.active.owner, event.active.host]), [[1, 1]], 'the next run on the same budget found every session free')
    assert.ok(reserved.every((event) => event.waitedMs < 1000), `the next run on the same budget took a session at once, not after ${JSON.stringify(reserved.map((event) => event.waitedMs))} ms`)
  })
})

describe('test controls', () => {
  const notCi = { CI: '' }

  const skipping = `import { expect, test } from '@rehearsal-labs/retest'

test('saves a task', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill('Release checklist')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})

test.skip('would fail if it ran', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('saved-task')).toHaveText('never there')
})

test.describe.skip('archive', (test) => {
  test('archives a task', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByTestId('archived')).toBeVisible()
  })
})
`

  const focusing = {
    'tests/a.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test.only('saves a task', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill('Groceries')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByTestId('saved-task')).toHaveText('Groceries')
})

test('left out', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('saved-task')).toHaveText('never there')
})
`,
    'tests/b.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('also left out', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('saved-task')).toHaveText('never there')
})

test.describe.only('headings', (test) => {
  test('shows the heading', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Tasks' })).toBeVisible()
  })
})
`,
  }

  async function project(t: TestContext, files: Readonly<Record<string, string>>): Promise<string> {
    const app = await openApp(t)
    return writeProject(t, { 'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`), ...files })
  }

  test('a skipped test is reported as skipped, never as passed, starts nothing, and the human report counts it apart from passes', async (t) => {
    const root = await project(t, { 'tests/skip.retest.ts': skipping })
    const run = await runProject(t, root, { env: notCi, reporter: 'human' })
    assert.equal(run.exit.code, 0, run.stderr)
    assert.match(run.stdout, /○ would fail if it ran {2}skipped/)
    assert.match(run.stdout, /○ archive › archives a task {2}skipped/)
    assert.match(run.stdout, /Tests +1 passed · 2 skipped/)

    const result = resultOf(run)
    assert.deepEqual(result.counts, { passed: 1, failed: 0, error: 0, notRun: 0, inconclusive: 0, skipped: 2 })
    assert.equal(result.complete, true)
    assert.deepEqual(
      result.files.flatMap((file) => file.tests).map((each) => [each.name, each.status, each.assertionCount, each.evidence.length]),
      [
        ['saves a task', 'passed', 1, 0],
        ['would fail if it ran', 'skipped', 0, 0],
        ['archives a task', 'skipped', 0, 0],
      ],
    )
    const skippedIds = [testNamed(run, 'would fail if it ran').testId, testNamed(run, 'archives a task').testId]
    assert.deepEqual(eventsOf(run.events, 'test.started').map((event) => event.name), ['saves a task'], 'only the test that ran started')
    assert.deepEqual(
      eventsOf(run.events, 'test.finished').filter((event) => skippedIds.includes(event.testId)).map((event) => event.status),
      ['skipped', 'skipped'],
    )
    assert.deepEqual(eventsOf(run.events, 'action.completed').map((event) => event.command), ['goto', 'fill', 'click'], 'no skipped test acted on a page')

    const inspected = await inspectJson(t, run.output)
    assert.equal(inspected.exit.code, 0, inspected.stderr)
    assert.deepEqual(inspected.result.counts, result.counts)
    const shown = await runCli(t, ['inspect', run.output, '--test', skippedIds[0] ?? ''], { cwd: root })
    assert.equal(shown.exit.code, 0, shown.stderr)
    assert.match(shown.stdout, /\n {2}Skipped\n/, 'inspect names the status and shows no time or checks for it')
    assert.doesNotMatch(shown.stdout, /Check failed/, 'a skipped test has no failure card')

    const listed = await runCli(t, ['list'], { cwd: root })
    assert.equal(listed.exit.code, 0, listed.stderr)
    assert.match(listed.stdout, /would fail if it ran \(skip\)/)
    assert.match(listed.stdout, /archive › archives a task \(skip\)/)
  })

  test('test.only keeps only what it marks, in every file, and the run warns that it checked less than the suite', async (t) => {
    const root = await project(t, focusing)
    const run = await runProject(t, root, { env: notCi, reporter: 'human' })
    assert.equal(run.exit.code, 0, run.stderr)
    const result = resultOf(run)
    assert.deepEqual(result.files.flatMap((file) => file.tests).map((each) => [each.name, each.status]), [
      ['saves a task', 'passed'],
      ['shows the heading', 'passed'],
    ])
    const narrowed = {
      only: [
        { file: 'tests/a.retest.ts', line: 3, column: 6 },
        { file: 'tests/b.retest.ts', line: 8, column: 15 },
      ],
      kept: 2,
      collected: 4,
    }
    assert.deepEqual(result.narrowed, narrowed)
    const event = onlyEvent(run.events, 'run.narrowed')
    assert.deepEqual({ only: event.only, kept: event.kept, collected: event.collected }, narrowed)
    assert.ok(run.stdout.includes('! test.only at tests/a.retest.ts:3 and tests/b.retest.ts:8 keeps 2 of 4 tests, so the run checks less than the suite.'), run.stdout)
    assert.match(run.stdout, /Exit +0 · narrowed by test\.only/)
  })

  test('with CI set, a run containing test.only fails before any test runs, naming each file and line, and --allow-only runs it', async (t) => {
    const root = await project(t, focusing)
    const refused = await runProject(t, root, { env: { CI: 'true' } })
    assert.equal(refused.exit.code, 2, refused.stderr)
    const result = resultOf(refused)
    assert.equal(result.failure?.class, 'usage')
    assert.equal(
      result.failure?.message,
      'test.only leaves out the rest of the suite, and this run refuses it: tests/a.retest.ts:3, tests/b.retest.ts:8. CI is set: remove test.only, or pass --allow-only to run it anyway.',
    )
    assert.deepEqual(eventsOf(refused.events, 'test.started'), [], 'no test started')
    assert.deepEqual(eventsOf(refused.events, 'browser.started'), [], 'no browser started')
    assert.ok(result.files.flatMap((file) => file.tests).every((each) => each.status === 'not_run'))

    const allowed = await runProject(t, root, { env: { CI: 'true' }, args: ['--allow-only'], reporter: 'agent' })
    assert.equal(allowed.exit.code, 0, allowed.stderr)
    assert.deepEqual(resultOf(allowed).narrowed?.kept, 2)
    assert.match(allowed.stdout, /^retest: 2 passed \(2\) in [^,]+, exit 0, narrowed by test\.only\nwarning: test\.only at tests\/a\.retest\.ts:3 and tests\/b\.retest\.ts:8 keeps 2 of 4 tests/)
  })

  test('per-call timeouts and page default timeout setters control call budgets and are recorded in events', async (t) => {
    const root = await project(t, {
      'tests/timeouts.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('a click gives up at its own timeout', async ({ page }) => {
  await page.goto('/', { timeout: 4000 })
  await test.step('click a button that is not there', async () => {
    await page.getByRole('button', { name: 'Publish' }).click({ timeout: 300 })
  })
})

test('a longer timeout lengthens the time of that call', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill('Groceries', { timeout: 60000 })
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByTestId('saved-task')).toHaveText('Groceries')
})

test('goto gives up at its own timeout', async ({ page }) => {
  await page.goto('/hang', { timeout: 400 })
})
`,
      'tests/defaults.retest.ts': `import { test } from '@rehearsal-labs/retest'

test('a click gives up at the page default', async ({ page }) => {
  await page.goto('/')
  page.setDefaultTimeout(300)
  await page.getByRole('button', { name: 'Publish' }).click()
})

test('goto gives up at the page navigation default', async ({ page }) => {
  page.setDefaultTimeout(300)
  page.setDefaultNavigationTimeout(400)
  await page.goto('/hang')
})
`,
    })
    const run = await runProject(t, root, { env: notCi, timeouts: budgets({ action: 2000, navigation: 5000 }) })
    assert.equal(run.exit.code, 1, run.stderr)

    const click = testNamed(run, 'a click gives up at its own timeout')
    assert.equal(click.status, 'failed')
    const gaveUp = click.failure
    assert.ok(gaveUp !== undefined, 'the click failed')
    if (gaveUp.class === 'not_found') {
      assert.match(gaveUp.message, /^Could not click getByRole\('button', \{ name: 'Publish' \}\): no element matched within 300 ms\./)
      assert.equal(gaveUp.details?.['waitedMs'], 300)
    } else {
      assert.equal(gaveUp.class, 'timeout', `the click failed as ${gaveUp.class}: ${gaveUp.message}`)
      assert.match(gaveUp.message, /^The page did not answer within 300 ms while Retest tried to click getByRole\('button', \{ name: 'Publish' \}\)\. Run npx retest doctor to check this browser\.$/)
      assert.equal(gaveUp.details?.['inputSent'], false)
    }
    assert.equal(gaveUp.location?.line, 6)
    const step = eventsOf(run.events, 'step.finished').find((event) => event.testId === click.testId)
    assert.equal(step?.status, 'failed')
    const failedClick = eventsOf(run.events, 'action.failed').find((event) => event.testId === click.testId)
    assert.deepEqual([failedClick?.command, failedClick?.timeoutMs], ['click', 300])
    assert.ok(failedClick !== undefined && failedClick.durationMs < 1500, `the click gave up after ${failedClick?.durationMs} ms, before the 2000 ms action budget`)
    const firstGoto = eventsOf(run.events, 'action.completed').find((event) => event.testId === click.testId)
    assert.deepEqual([firstGoto?.command, firstGoto?.timeoutMs], ['goto', 4000])

    const longer = testNamed(run, 'a longer timeout lengthens the time of that call')
    assert.equal(longer.status, 'passed')
    const fill = eventsOf(run.events, 'action.completed').find((event) => event.testId === longer.testId && event.command === 'fill')
    assert.equal(fill?.callTimeoutMs, 60000)
    assert.ok(fill?.timeoutMs !== undefined && fill.timeoutMs > 2000 && fill.timeoutMs <= 60000, `the fill was given ${fill?.timeoutMs} ms, more than the 2000 ms action budget`)
    const plain = eventsOf(run.events, 'action.completed').find((event) => event.testId === longer.testId && event.command === 'click')
    assert.equal(plain?.timeoutMs, undefined, 'a call that sets no timeout records none')

    const hang = testNamed(run, 'goto gives up at its own timeout')
    assert.equal(hang.status, 'failed')
    assert.equal(hang.failure?.class, 'timeout')
    assert.match(hang.failure?.message ?? '', /400 ms/)
    const failedGoto = eventsOf(run.events, 'action.failed').find((event) => event.testId === hang.testId)
    assert.deepEqual([failedGoto?.command, failedGoto?.timeoutMs], ['goto', 400])
    assert.ok(failedGoto !== undefined && failedGoto.durationMs < 3000, `goto gave up after ${failedGoto?.durationMs} ms, before the 5000 ms navigation budget`)

    const defaultClick = testNamed(run, 'a click gives up at the page default')
    assert.equal(defaultClick.status, 'failed')
    const failedDefaultClick = eventsOf(run.events, 'action.failed').find((event) => event.testId === defaultClick.testId)
    assert.deepEqual([failedDefaultClick?.command, failedDefaultClick?.timeoutMs, failedDefaultClick?.callTimeoutMs], ['click', 300, 300])
    assert.ok(failedDefaultClick !== undefined && failedDefaultClick.durationMs < 1500, `the click gave up after ${failedDefaultClick?.durationMs} ms, before the 2000 ms action budget`)
    const defaultFirstGoto = eventsOf(run.events, 'action.completed').find((event) => event.testId === defaultClick.testId)
    assert.deepEqual([defaultFirstGoto?.command, defaultFirstGoto?.timeoutMs], ['goto', undefined], 'a call before the setter keeps the budget')

    const defaultHang = testNamed(run, 'goto gives up at the page navigation default')
    assert.equal(defaultHang.status, 'failed')
    assert.equal(defaultHang.failure?.class, 'timeout')
    const failedDefaultGoto = eventsOf(run.events, 'action.failed').find((event) => event.testId === defaultHang.testId)
    assert.deepEqual([failedDefaultGoto?.command, failedDefaultGoto?.timeoutMs, failedDefaultGoto?.callTimeoutMs], ['goto', 400, 400])
  })
})

describe('command lanes', () => {
  const fakeJudge = fileURLToPath(new URL('../support/fake-evaluator.ts', import.meta.url))

  const forged = `import { expect, test } from '@rehearsal-labs/retest'

let scope
const answers = new Map()

process.on('message', (message) => {
  if (typeof message !== 'object' || message === null) return
  if (message.type === 'run') scope = { testId: message.testId, attemptId: message.attemptId }
  if (message.type === 'command-result' || message.type === 'evaluation-result') answers.get(message.id)?.(message)
})

function ask(id, message) {
  return new Promise((resolve) => {
    answers.set(id, resolve)
    process.send?.({ ...message, ...scope, id })
  })
}

test('clicks while its AI check looks at the page', async ({ page }) => {
  await page.goto('/')
  const call = { criteria: [{ id: 'slow', requirement: 'The page shows the task form.' }], evidence: [{ kind: 'screenshot' }], mode: 'required' }
  const judged = ask(9201, { type: 'evaluate', call })
  await new Promise((resolve) => setTimeout(resolve, 300))
  const clicked = await ask(9202, { type: 'command', app: 'web', command: { kind: 'click', locator: { by: 'testId', value: 'save-task' } }, timeoutMs: 2000 })
  const answered = await judged
  console.log('click ' + JSON.stringify({ ok: clicked.result.ok, class: clicked.result.failure?.class }) + ' check ' + answered.answer.verdict)
  expect(1).toBe(1)
})
`

  test('a click on an app while an AI check captures it is refused by the parent and fails the test', async (t) => {
    const app = await openApp(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{
  apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) },
  evaluation: { judges: { fake: { adapter: ${JSON.stringify(fakeJudge)}, accepts: ['text', 'images'], options: { delayMs: 1500 } } }, timeoutMs: 10000 },
}`),
      'tests/forged.retest.ts': forged,
    })
    const run = await runProject(t, root, { timeouts: budgets({ test: 30_000 }) })
    assert.equal(run.exit.code, 1, `${run.stdout}\n${run.stderr}`)
    const result = onlyTest(run)
    assert.deepEqual([result.status, result.failure?.class], ['failed', 'concurrent_commands'])
    assert.match(result.failure?.message ?? '', /sent getByTestId\('save-task'\)\.click\(\) to web while test\.evaluate\(\) was still running there, so Retest did not send it/)
    const refused = onlyEvent(run.events, 'action.failed')
    assert.deepEqual([refused.command, refused.sessionId, refused.failure.class], ['click', formatSessionId(result.attemptId, 'web'), 'concurrent_commands'])
    assert.equal(eventsOf(run.events, 'action.completed').filter((event) => event.command === 'click').length, 0, 'the click never reached the page')
    assert.equal(onlyEvent(run.events, 'evaluation.finished').evaluation.verdict, 'pass', 'the check itself ran and passed')
    assert.match(childLog(run, 'tests/forged.retest.ts'), /click \{"ok":false,"class":"concurrent_commands"\} check pass/)
  })
})

describe('run interrupt', () => {
  const rootDir = fileURLToPath(new URL('../../', import.meta.url))
  const cli = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url))
  const testFile = 'tests/support/files/waits-on-task-app.retest.ts'

  function lines(stream: NodeJS.ReadableStream): (matches: (line: string) => boolean) => Promise<string> {
    const seen: string[] = []
    const waiting = new Set<() => void>()
    let partial = ''
    stream.setEncoding('utf8')
    stream.on('data', (text: string) => {
      const parts = `${partial}${text}`.split('\n')
      partial = parts.pop() ?? ''
      seen.push(...parts)
      for (const check of waiting) check()
    })
    return (matches) =>
      new Promise((resolve) => {
        const check = (): void => {
          const found = seen.find(matches)
          if (found === undefined) return
          waiting.delete(check)
          resolve(found)
        }
        waiting.add(check)
        check()
      })
  }

  function readEvent(line: string): RetestEvent | undefined {
    const parsed = parse(retestEventSchema, JSON.parse(line))
    return parsed.ok ? parsed.value : undefined
  }

  const secondSignals = [
    { signal: 'SIGINT', exitCode: 130, notice: 'Stopping. Press Ctrl+C again' },
    { signal: 'SIGTERM', exitCode: 143, notice: 'Stopping on SIGTERM.' },
  ] as const

  async function assertJobEmptied(job: string | undefined, timeoutMs: number): Promise<void> {
    const supervisor = heldLaunches()?.supervisor
    assert.ok(job !== undefined && supervisor !== undefined, 'the command was held in a job of its own')
    const members = (): string[] => {
      try {
        return supervisor.members(job).filter((entry) => !consoleHost(entry)).map((entry) => `${entry.pid} ${entry.image ?? ''}`)
      } catch {
        return []
      }
    }
    const end = performance.now() + timeoutMs
    let left = members()
    while (left.length > 0 && performance.now() < end) {
      await delay(50)
      left = members()
    }
    assert.deepEqual(left, [], 'nothing the command started, the browser and its helpers among them, is left once it has ended')
  }

  for (const { signal, exitCode, notice } of secondSignals) {
    test(`a second ${signal} during a real run exits at once and still takes the browser group and its profile`, { timeout: 60_000 }, async (t) => {
      const app = await startTaskApp()
      t.after(() => app.close())
      const scratch = await mkdtemp(join(tmpdir(), 'retest-interrupt-'))
      t.after(() => rm(scratch, { recursive: true, force: true }))
      const output = join(scratch, 'run')
      const args = [
        '--conditions=retest-source',
        cli,
        'run',
        testFile,
        '--browser',
        browserPath(),
        '--base-url',
        app.url,
        '--reporter',
        'jsonl',
        '--output',
        output,
        '--timeouts',
        'assertion=60000',
      ]
      prepareOwnedLaunch()
      const retest = spawn(process.execPath, args, { cwd: rootDir, env: environmentOutsideJob(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      const exited = once(retest, 'exit')
      assert.ok(retest.pid !== undefined, 'retest started')
      const launched = holdLaunch(retest)
      const job = heldLaunches()?.launchOf(retest.pid)?.job
      let browserPid: number | undefined
      t.after(async () => {
        retest.kill('SIGKILL')
        if (browserPid === undefined) return
        const problems = launched.remains() ? launched.signalReport('SIGKILL').problems : []
        await waitForGroupEnd(browserPid, 5000)
        assert.deepEqual(problems, [])
      })
      const stdout = lines(retest.stdout)
      const stderr = lines(retest.stderr)

      const started = readEvent(await stdout((line) => line.includes('"type":"browser.started"')))
      assert.ok(started?.type === 'browser.started', 'retest printed browser.started')
      const { pid } = started
      assert.deepEqual(launched.capture(), [], 'the browser retest reported is recorded beneath it')
      browserPid = pid
      await stdout((line) => line.includes('"type":"action.completed"') && line.includes('"command":"goto"'))
      assert.equal(groupExists(pid), true, 'the browser is running while the test waits')

      sendStop(retest, signal)
      await stderr((line) => line.startsWith(notice))
      sendStop(retest, signal)
      const [code, ended] = await exited
      assert.deepEqual([code, ended], [exitCode, null])

      await waitForGroupEnd(pid, 5000)
      if (launchesHeldByJob) await assertJobEmptied(job, 5000)
      const events = (await readFile(join(output, eventsFile), 'utf8')).split('\n').filter((line) => line !== '').map(readEvent)
      assert.ok(
        !events.some((event) => event?.type === 'run.finished'),
        'the run was still stopping when the second signal ended it, so only the exit hook can have ended the browser',
      )
      assert.equal((await readdir(output)).includes(resultFile), false)
      const profiles = (await readdir(tmpdir())).filter((name) => retest.pid !== undefined && name.startsWith(profilePrefix(retest.pid)))
      assert.deepEqual(profiles, [], 'the profile went with the process')
      const log = await readFile(join(output, childLogFile(testFile)), 'utf8')
      const testFilePid = Number(/pid (\d+)/.exec(log)?.[1])
      assert.ok(testFilePid > 0, `the test file printed its process id: ${JSON.stringify(log)}`)
      assert.equal(await isGoneWithin(testFilePid, 2000), true, 'the test file process went with it')
    })
  }

  test('SIGTERM during a real run stops it like Ctrl+C: the result is written, the browser and profile are gone, and it exits 143', { timeout: 60_000 }, async (t) => {
    const app = await openApp(t)
    const started = await startRun(t, { files: [testFile], baseUrl: app.url, timeouts: budgets({ assertion: 30_000, test: 40_000 }) })
    const browser = await started.retest.waitForEvent('browser.started')
    await started.retest.waitForEvent('action.completed', (event) => event.command === 'goto')
    started.retest.signal('SIGTERM')
    const run = await finishRun(started)

    assert.deepEqual(run.exit, { code: 143, signal: null })
    const result = resultOf(run)
    assert.deepEqual([result.status, result.exitCode, result.complete], ['interrupted', 143, false])
    assert.equal(onlyEvent(run.events, 'run.finished').exitCode, 143)
    const stopped = onlyTest(run)
    assert.deepEqual([stopped.status, stopped.failure?.message], ['error', 'The run was stopped by SIGTERM.'])
    assert.match(run.stderr, /Stopping on SIGTERM\./)
    assert.equal(groupExists(browser.pid), false, 'the browser group is gone')
    assert.deepEqual(profilesIn(started.retest.tmp), [], 'no profile is left')
    const [testFilePid] = printedPids(childLog(run, testFile))
    assert.ok(testFilePid !== undefined && (await isGoneWithin(testFilePid, 2000)), 'the test file process is gone')
  })
})

describe('file process ends', () => {
  const endedBadly = '(signal SIGKILL|exit code \\d+)'

  const killsItselfAsItExits = `import { expect, test } from '@rehearsal-labs/retest'

process.on('exit', () => process.kill(process.pid, 'SIGKILL'))

test('passes before its process ends badly', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Tasks' })).toBeVisible()
})
`

  const killsItselfOnClose = `import { expect, test } from '@rehearsal-labs/retest'

process.on('message', (message) => {
  if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'close') process.kill(process.pid, 'SIGKILL')
})

test('passes before its process ends on the request to close', () => {
  expect(1).toBe(1)
})
`

  const block = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)'

  const heldAsItExits = `import { writeSync } from 'node:fs'
import { expect, test } from '@rehearsal-labs/retest'

writeSync(1, \`pid \${process.pid}\\n\`)
process.on('exit', () => ${block})

test('passes before its process is held as it exits', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Tasks' })).toBeVisible()
})
`

  const heldOnClose = `import { writeSync } from 'node:fs'
import { expect, test } from '@rehearsal-labs/retest'

writeSync(1, \`pid \${process.pid}\\n\`)
process.on('message', (message) => {
  if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'close') ${block}
})

test('passes before its process is held on the request to close', () => {
  expect(1).toBe(1)
})
`

  async function projectWith(t: TestContext, source: string): Promise<string> {
    const app = await openApp(t)
    return writeProject(t, {
      'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
      'tests/ends.retest.ts': source,
    })
  }

  test('a process that ends badly as it exits, after it said it had finished, fails nothing, and its log says how it ended', async (t) => {
    const run = await runProject(t, await projectWith(t, killsItselfAsItExits))
    const outcome = resultOf(run)
    const why = { run: outcome.failure?.message, files: outcome.files.map((each) => [each.file, each.failure?.message]), stderr: run.stderr }
    assert.equal(run.exit.code, 0, JSON.stringify(why))
    assert.equal(testNamed(run, 'passes before its process ends badly').status, 'passed')
    assert.equal(outcome.files[0]?.failure, undefined)
    assert.deepEqual(eventsOf(run.events, 'file.failed'), [])
    const note = new RegExp(`^The process ended with ${endedBadly} after it had finished its work\\. No test was running, so nothing fails\\.$`, 'm')
    assert.match(childLog(run, 'tests/ends.retest.ts'), note)
  })

  test('a process that ends on the request to close, before it could say it had finished, fails its file', async (t) => {
    const run = await runProject(t, await projectWith(t, killsItselfOnClose))
    const outcome = resultOf(run)
    assert.equal(run.exit.code, 2, run.stderr)
    assert.equal(testNamed(run, 'passes before its process ends on the request to close').status, 'passed')
    const sentence = new RegExp(`^The process for tests/ends\\.retest\\.ts ended with ${endedBadly} while no test was running\\.$`)
    assert.match(outcome.files[0]?.failure?.message ?? '', sentence)
    assert.deepEqual(eventsOf(run.events, 'file.failed').map((event) => event.failure), [outcome.files[0]?.failure])
    assert.doesNotMatch(childLogIfAny(run, 'tests/ends.retest.ts'), /after it had finished its work/)
  })

  test('a process held from exiting after it said it had finished is ended by Retest, fails nothing, and its log says so', async (t) => {
    const run = await runProject(t, await projectWith(t, heldAsItExits))
    const outcome = resultOf(run)
    const why = { run: outcome.failure?.message, files: outcome.files.map((each) => [each.file, each.failure?.message]), stderr: run.stderr }
    assert.equal(run.exit.code, 0, JSON.stringify(why))
    assert.equal(testNamed(run, 'passes before its process is held as it exits').status, 'passed')
    assert.equal(outcome.files[0]?.failure, undefined)
    assert.deepEqual(eventsOf(run.events, 'file.failed'), [])
    const log = childLog(run, 'tests/ends.retest.ts')
    assert.match(log, /^The process had finished its work but had not exited within 1000 ms of being asked to close, so Retest ended it\. No test was running, so nothing fails\.$/m)
    const [pid] = printedPids(log)
    assert.ok(pid !== undefined, 'the test file printed its process id')
    assert.equal(isRunning(pid), false, 'Retest ended the held process')
  })

  test('a process held on the request to close, before it could say it had finished, is ended by Retest and fails its file', async (t) => {
    const run = await runProject(t, await projectWith(t, heldOnClose))
    const outcome = resultOf(run)
    assert.equal(run.exit.code, 2, run.stderr)
    assert.equal(testNamed(run, 'passes before its process is held on the request to close').status, 'passed')
    assert.equal(outcome.files[0]?.failure?.message, 'The process for tests/ends.retest.ts did not close within 1000 ms of being asked to, so Retest ended it.')
    assert.deepEqual(eventsOf(run.events, 'file.failed').map((event) => event.failure), [outcome.files[0]?.failure])
    const log = childLog(run, 'tests/ends.retest.ts')
    assert.doesNotMatch(log, /had finished its work/)
    const [pid] = printedPids(log)
    assert.ok(pid !== undefined, 'the test file printed its process id')
    assert.equal(isRunning(pid), false, 'Retest ended the held process')
  })
})

describe('record identity', () => {
  const fakeJudge = fileURLToPath(new URL('../support/fake-evaluator.ts', import.meta.url))

  const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('names every record by its session', async ({ page }) => {
  await page.goto('/diagnostics')
  await expect(page.getByTestId('status')).toHaveText('Done')
  await page.goto('/')
  await page.getByTestId('task-title').fill('Release checklist')
  await page.getByTestId('save-task').click()
  await test.evaluate({ requirement: { pass: 'The page shows the saved task.' }, evidence: { capture: 'screenshot' } })
  await expect(page.getByTestId('saved-task')).toHaveText('Another task')
})
`

  type Keys = { testId: string | undefined; attemptId: string | undefined; app: string | undefined; sessionId: string | undefined }

  function keysOf(record: { testId?: string | undefined; attemptId?: string | undefined; app?: string | undefined; sessionId?: string | undefined }): Keys {
    const { testId, attemptId, app, sessionId } = record
    return { testId, attemptId, app, sessionId }
  }

  function between(events: readonly RetestEvent[], attemptId: string, elapsedMs: number | undefined): boolean {
    const own = events.filter((event) => 'attemptId' in event && event.attemptId === attemptId)
    const from = own.find((event) => event.type === 'test.started')?.elapsedMs
    const to = own.find((event) => event.type === 'test.finished')?.elapsedMs
    return elapsedMs !== undefined && from !== undefined && to !== undefined && elapsedMs >= from && elapsedMs <= to
  }

  test("a run's screenshots, diagnostics, AI check evidence and events join on one identity", async (t) => {
    const app = await openApp(t)
    const root = await writeProject(t, {
      'retest.config.ts': configSource(`{
  apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) },
  evaluation: { judges: { fake: { adapter: ${JSON.stringify(fakeJudge)}, accepts: ['text', 'images'] } }, timeoutMs: ${defaultEvaluationTimeoutMs} },
}`),
      'tests/identity.retest.ts': tests,
    })
    const run = await runProject(t, root, { timeouts: budgets({ test: 30_000 }) })
    assert.equal(run.exit.code, 1, `${run.stdout}\n${run.stderr}`)
    const result = onlyTest(run)
    assert.equal(result.failure?.class, 'check_failed')
    const identity: RecordIdentity = { testId: result.testId, attemptId: result.attemptId, app: 'web', sessionId: formatSessionId(result.attemptId, 'web') }

    const [screenshot] = result.evidence
    assert.ok(screenshot !== undefined)
    assert.deepEqual(keysOf({ ...screenshot, testId: result.testId }), identity)
    assert.equal(screenshot.source, 'chromium')
    assert.ok(between(run.events, result.attemptId, screenshot.capturedElapsedMs), `captured at ${screenshot.capturedElapsedMs} ms on the run's clock, within its attempt`)
    const captured = onlyEvent(run.events, 'evidence.captured')
    assert.deepEqual(
      { app: captured.session, sessionId: captured.sessionId, attemptId: captured.attemptId, capturedAt: captured.capturedAt, capturedElapsedMs: captured.capturedElapsedMs, source: captured.source, path: captured.path },
      { app: screenshot.app, sessionId: screenshot.sessionId, attemptId: screenshot.attemptId, capturedAt: screenshot.capturedAt, capturedElapsedMs: screenshot.capturedElapsedMs, source: screenshot.source, path: screenshot.path },
    )

    const named = run.events.filter(
      (event) =>
        event.type === 'action.completed' ||
        event.type === 'navigation' ||
        event.type === 'observation' ||
        event.type === 'assertion.failed' ||
        event.type === 'diagnostics.started' ||
        event.type === 'diagnostics.finished',
    )
    assert.ok(named.length >= 8, `${named.length} events name a session`)
    for (const event of named) {
      assert.ok('sessionId' in event)
      assert.deepEqual(keysOf({ ...event, app: event.session }), identity, event.type)
    }
    const failedAssertion = onlyEvent(run.events, 'assertion.failed')
    assert.ok(eventsOf(run.events, 'observation').some((look) => look.observationId === failedAssertion.observationId && look.sessionId === failedAssertion.sessionId), 'the failed check names a look served in its session')

    const [summary] = result.diagnostics ?? []
    assert.ok(summary?.path !== undefined)
    const artifact = parseArtifact(readFileSync(join(run.output, summary.path), 'utf8'), summary.path)
    assert.ok(artifact.ok, artifact.ok ? '' : artifact.problem)
    const lines: readonly DiagnosticLine[] = artifact.lines
    assert.ok(lines.length > 2)
    for (const line of lines) assert.deepEqual(keysOf(line), identity, line.type)

    const [evaluation] = result.evaluations ?? []
    const [judged] = evaluation?.evidence ?? []
    assert.ok(judged !== undefined && judged.kind === 'screenshot')
    assert.deepEqual(keysOf(judged), identity)
    assert.equal(judged.source, 'chromium')
    assert.ok(between(run.events, result.attemptId, judged.capturedElapsedMs))
    assert.ok((judged.capturedElapsedMs ?? 0) <= onlyEvent(run.events, 'evaluation.finished').elapsedMs)

    const shown = await runCli(t, ['inspect', run.output, '--test', result.testId, '--json'], { cwd: root })
    assert.equal(shown.exit.code, 0, shown.stderr)
    const report: unknown = JSON.parse(shown.stdout)
    assert.ok(typeof report === 'object' && report !== null && 'test' in report && 'events' in report && 'diagnostics' in report)
    assert.deepEqual(report.test, result)
    assert.deepEqual(report.events, run.events.filter((event) => 'testId' in event && event.testId === result.testId))
    assert.match(JSON.stringify(report.diagnostics), new RegExp(`"sessionId":"${identity.sessionId}"`))

    const timeline = await runCli(t, ['inspect', run.output, '--test', result.testId], { cwd: root })
    assert.equal(timeline.exit.code, 0, timeline.stderr)
    assert.match(timeline.stdout, new RegExp(`screenshot \\S+\\.png  chromium, session ${identity.sessionId}`))

    rmSync(join(run.output, 'result.json'))
    const rebuilt = await inspectJson(t, run.output)
    const rebuiltTest: TestResult | undefined = rebuilt.result.files.flatMap((file) => file.tests)[0]
    assert.deepEqual(rebuiltTest, result)
  })
})
