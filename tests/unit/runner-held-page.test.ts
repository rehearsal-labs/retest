import type { LaunchOptions } from '../../src/browser/contract.ts'
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { RunResult, TestResult } from '../../src/protocol/result.ts'
import type { LaunchBrowser } from '../../src/runner/browser-pool.ts'
import type { RunOptions } from '../../src/runner/contract.ts'
import type { KeepPages, KeptRun } from '../../src/runner/held-page.ts'
import type { FakeOptions, FakePage } from '../support/fake-browser.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { configFileName, loadConfig } from '../../src/config/load.ts'
import { keepOptionProblem } from '../../src/runner/held-page.ts'
import { runFiles } from '../../src/runner/run.ts'
import { resolveSecrets } from '../../src/runner/secrets.ts'
import { SessionBudget } from '../../src/runner/sessions.ts'
import { FakeBrowser, fakeLauncher } from '../support/fake-browser.ts'
import { fakeExecutable, tempProject } from '../support/project.ts'
import { newRunFolder, quickTimeouts, readEvents, readResult } from '../support/run-harness.ts'

// A run of one test that keeps the page it failed on open past its end, on the fake browser. Real Chrome proves the same
// in tests/integration/held-page.test.ts.

const config = `import { chromium, defineConfig, env } from '@rehearsal-labs/retest'
export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173' }), admin: chromium({ baseUrl: 'http://127.0.0.1:4173' }) },
  defaultApp: 'web',
  secrets: { password: env('RETEST_UNIT_HELD_PASSWORD') },
})
`

const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('saves a draft', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill('Draft')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})

test('shows the save button', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('save-task')).toBeVisible()
})

test('fails on admin', { apps: ['web', 'admin'] }, async ({ web, admin }) => {
  await web.goto('/')
  await admin.goto('/')
  await expect(admin.getByTestId('saved-task')).toHaveText('Never saved')
})
`

const password = 'held-page-secret-5521'

type Launcher = { launch: LaunchBrowser; browsers: FakeBrowser[] }

type Ran = { folder: string; events: RetestEvent[]; browsers: FakeBrowser[]; written: RunResult | undefined }

async function options(grep: string, extra: Partial<RunOptions> = {}): Promise<RunOptions> {
  const root = tempProject({ [configFileName]: config, 'tests/held.retest.ts': tests })
  const loaded = await loadConfig(join(root, configFileName))
  assert.ok(loaded.ok, loaded.ok ? '' : loaded.failure.message)
  const secrets = resolveSecrets(loaded.config, { RETEST_UNIT_HELD_PASSWORD: password })
  assert.ok(secrets.ok)
  return {
    files: ['tests/held.retest.ts'],
    rootDir: root,
    apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets },
    timeouts: quickTimeouts,
    outputDir: newRunFolder(),
    headless: true,
    workers: 1,
    signal: new AbortController().signal,
    lastRunFile: false,
    selection: { grep },
    ...extra,
  }
}

async function keeping(grep: string, keep: KeepPages, extra: Partial<RunOptions> & { fake?: FakeOptions; launcher?: Launcher } = {}): Promise<KeptRun & Ran> {
  const { fake, launcher, ...rest } = extra
  const { launch, browsers } = launcher ?? fakeLauncher(fake)
  const given = await options(grep, rest)
  const kept = await runFiles({ ...given, keep }, [], launch, fakeExecutable)
  const { events } = readEvents(given.outputDir)
  return { ...kept, folder: given.outputDir, events, browsers, written: readResult(given.outputDir) }
}

function onlyTest(result: RunResult): TestResult {
  const [only, ...others] = result.files.flatMap((file) => file.tests)
  assert.ok(only !== undefined && others.length === 0, 'the run ran one test')
  return only
}

function pagesOf(browsers: readonly FakeBrowser[]): FakePage[] {
  return browsers.flatMap((browser) => browser.pages)
}

// What a result and its events say, without the ids, clocks and paths that differ between two runs of the same test, and
// without how many times a check looked, which its clock decides.
const varying = new Set(['runId', 'attemptId', 'sessionId', 'startedAt', 'finishedAt', 'durationMs', 'elapsedMs', 'time', 'capturedAt', 'capturedElapsedMs', 'takenAt', 'waitedMs', 'path', 'sequence', 'rootDir', 'file', 'sha256', 'pid', 'attempts', 'observationId'])

// How many looks a check took in its time varies from run to run, as `attempts` does, and a failure's words say it too.
function comparable(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (key, each: unknown) => (varying.has(key) ? undefined : typeof each === 'string' ? each.replace(/Looked \d+ times? in/g, 'Looked in') : each)))
}

function withoutLooks(events: readonly RetestEvent[]): RetestEvent[] {
  return events.filter((event) => event.type !== 'observation')
}

describe('a run that keeps its page', () => {
  test('keeps the page a failed test left, after its result is final and written, and release closes everything', async () => {
    const run = await keeping('saves a draft', 'on-failure')
    const result = onlyTest(run.result)
    assert.equal(result.status, 'failed')
    assert.equal(result.failure?.class, 'check_failed')
    assert.deepEqual(run.written, run.result, 'result.json is the result runFiles answered with')
    assert.equal(run.events.at(-1)?.type, 'run.finished', 'the run ended before the page was handed over')
    assert.ok(run.held !== undefined, run.notHeld)
    const [browser] = run.browsers
    const [page] = pagesOf(run.browsers)
    assert.ok(browser !== undefined && page !== undefined)
    assert.equal(run.held.page, page, 'the live page, as the runner held it')
    assert.deepEqual([run.held.app, run.held.target, run.held.baseUrl], ['web', 'chromium', 'http://127.0.0.1:4173'])
    assert.deepEqual(run.held.secrets, ['password'], 'the secrets a line may type, by name')
    assert.equal(run.held.session.owner.attemptId, result.attemptId)
    assert.deepEqual([page.disposed, browser.closed, run.held.connected], [false, false, true], 'nothing of the page was closed')
    assert.equal(page.saved.text, 'Draft', 'the page shows what the test left')
    assert.ok(!run.events.some((event) => JSON.stringify(event).includes(password)))

    assert.deepEqual(await run.held.release(), [])
    assert.deepEqual([page.disposed, browser.closed, run.held.connected, run.held.released], [true, true, false, true])
    assert.deepEqual(await run.held.release(), [], 'a second release answers as the first')
  })

  test('keeps nothing of a test that passed, unless it keeps always', async () => {
    const passed = await keeping('shows the save button', 'on-failure')
    assert.equal(onlyTest(passed.result).status, 'passed')
    assert.equal(passed.held, undefined)
    assert.equal(passed.notHeld, 'The test passed, so no page was kept.')
    assert.deepEqual(pagesOf(passed.browsers).map((page) => page.disposed), [true])
    assert.deepEqual(passed.browsers.map((browser) => browser.closed), [true])

    const always = await keeping('shows the save button', 'always')
    assert.equal(onlyTest(always.result).status, 'passed')
    assert.ok(always.held !== undefined, always.notHeld)
    assert.deepEqual(pagesOf(always.browsers).map((page) => page.disposed), [false])
    await always.held.release()
    assert.deepEqual(always.browsers.map((browser) => browser.closed), [true])
  })

  test('writes the same result and the same events with keep as without it', async () => {
    const { launch, browsers } = fakeLauncher()
    const given = await options('saves a draft')
    const plain = await runFiles(given, [], launch, fakeExecutable)
    const plainEvents = readEvents(given.outputDir).events
    const kept = await keeping('saves a draft', 'on-failure')
    assert.deepEqual(comparable(kept.result), comparable(plain))
    assert.deepEqual(withoutLooks(kept.events).map((event) => event.type), withoutLooks(plainEvents).map((event) => event.type))
    assert.deepEqual(comparable(withoutLooks(kept.events)), comparable(withoutLooks(plainEvents)))
    assert.deepEqual(browsers.map((browser) => browser.closed), [true])
    await kept.held?.release()
  })

  test('refuses a selection of more than one test before any test runs', async () => {
    const run = await keeping('a', 'on-failure')
    assert.equal(run.result.failure?.class, 'usage')
    assert.match(run.result.failure?.message ?? '', /^A run that keeps its page runs one test on one target, and this selection runs 3\./)
    assert.equal(run.held, undefined)
    assert.deepEqual(run.browsers, [], 'no browser launched')
    assert.ok(run.result.files.flatMap((file) => file.tests).every((each) => each.status === 'not_run'))
  })

  test('in a test with two apps, keeps the page of the app it failed on and closes the other', async () => {
    const run = await keeping('fails on admin', 'on-failure')
    assert.equal(onlyTest(run.result).failure?.class, 'check_failed')
    assert.ok(run.held !== undefined, run.notHeld)
    assert.equal(run.held.app, 'admin')
    const [web, admin] = pagesOf(run.browsers)
    assert.ok(web !== undefined && admin !== undefined)
    assert.equal(run.held.page, admin)
    assert.deepEqual([web.disposed, admin.disposed], [true, false], 'the other app closed as it does without keep')
    assert.deepEqual(run.browsers.map((browser) => browser.closed), [false], 'the browser the two pages shared stays with the held page')
    await run.held.release()
    assert.deepEqual([admin.disposed, ...run.browsers.map((browser) => browser.closed)], [true, true])
  })

  test('counts the held page against the session budget until it is released', async () => {
    const budget = new SessionBudget({ perOwner: 2, host: 2 })
    const run = await keeping('saves a draft', 'on-failure', { sessions: { owner: 'agent-1', budget } })
    assert.ok(run.held !== undefined, run.notHeld)
    const result = onlyTest(run.result)
    assert.equal(run.events.filter((event) => event.type === 'session.reserved' && event.attemptId === result.attemptId).length, 1)
    assert.equal(run.events.filter((event) => event.type === 'session.released').length, 0, 'the run ended with the session still held')
    assert.equal(budget.snapshot().host, 1)
    await run.held.release()
    assert.equal(budget.snapshot().host, 0)
  })

  test('reports what else it could not close, and never the held page or its browser', async () => {
    const run = await keeping('fails on admin', 'on-failure', { fake: { disposeFails: true } })
    assert.ok(run.held !== undefined, run.notHeld)
    const result = onlyTest(run.result)
    assert.deepEqual(result.cleanupFailures?.map((each) => each.message), ["Closing the test's browser context failed: The browser context would not close."], 'the other app’s context, and only it')
    assert.equal(run.result.failure, undefined)
    const failures = await run.held.release()
    assert.deepEqual(failures.map((each) => each.message), ["Closing the held page's browser context failed: The browser context would not close."])
    assert.deepEqual(run.browsers.map((browser) => browser.closed), [true], 'release closed the browser all the same')
  })

  test('waits for none of the held browser’s output, which it writes until release', async () => {
    const browsers: FakeBrowser[] = []
    const launch: LaunchBrowser = async (launchOptions) => {
      const browser = new WritingBrowser(launchOptions, 2 ** 31 - 20 - browsers.length)
      browsers.push(browser)
      return browser
    }
    const startedAt = performance.now()
    const run = await keeping('saves a draft', 'on-failure', { launcher: { launch, browsers }, timeouts: { ...quickTimeouts, cleanup: 3000 } })
    assert.ok(run.held !== undefined, run.notHeld)
    assert.equal(run.result.failure, undefined, 'no cleanup failure for output still to come')
    assert.ok(performance.now() - startedAt < 3000, 'the run did not wait out its cleanup budget for the held browser')
    assert.deepEqual(await run.held.release(), [])
    assert.deepEqual(browsers.map((browser) => browser.closed), [true])
  })

  test('tells of a browser lost while the page is held', async () => {
    const run = await keeping('saves a draft', 'on-failure')
    assert.ok(run.held !== undefined, run.notHeld)
    const heard: string[] = []
    run.held.onLost((reason) => heard.push(reason))
    run.browsers[0]?.disconnect('The browser process exited.')
    assert.deepEqual(heard, ['The browser process exited.'])
    assert.deepEqual([run.held.lost, run.held.connected], ['The browser process exited.', false])
    const late: string[] = []
    run.held.onLost((reason) => late.push(reason))
    assert.deepEqual(late, ['The browser process exited.'], 'a listener that comes after the loss hears it at once')
    await run.held.release()
  })

  test('refuses a keep option it cannot read, by name', () => {
    assert.equal(keepOptionProblem('on-failure'), undefined)
    assert.equal(keepOptionProblem('always'), undefined)
    assert.deepEqual(keepOptionProblem('sometimes'), { class: 'usage', message: `keep: expected 'on-failure' or 'always', received "sometimes".` })
  })

  test('keeps nothing of a run that was stopped', async () => {
    const controller = new AbortController()
    const run = await keeping('saves a draft', 'on-failure', { signal: controller.signal, fake: { onCommand: (command) => { if (command.kind === 'click') controller.abort('SIGINT') } } })
    assert.equal(run.held, undefined)
    assert.deepEqual(run.browsers.map((browser) => browser.closed), [true])
  })
})

// A browser whose log is written until it closes, as a real one's is.
class WritingBrowser extends FakeBrowser {
  readonly #written = Promise.withResolvers<void>()

  constructor(launchOptions: LaunchOptions, pid: number) {
    super({}, launchOptions, pid)
  }

  get outputSettled(): Promise<void> {
    return this.#written.promise
  }

  override async close(timeoutMs: number): Promise<void> {
    await super.close(timeoutMs)
    this.#written.resolve()
  }
}
