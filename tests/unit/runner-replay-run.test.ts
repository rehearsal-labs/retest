import type { LoadedConfig } from '../../src/config/loaded.ts'
import type { EventBody, RetestEvent } from '../../src/protocol/events.ts'
import type { SessionRecord } from '../../src/protocol/execution.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { RunResult, TestResult } from '../../src/protocol/result.ts'
import type { Reporter } from '../../src/reporters/reporter.ts'
import type { Writer } from '../../src/reporters/style.ts'
import type { RunOptions } from '../../src/runner/contract.ts'
import type { HeldPage, KeptRun } from '../../src/runner/held-page.ts'
import type { PlannedTest } from '../../src/runner/plan.ts'
import type { CleanupContext, HostPreparation, PrepareOptions, PreparationContext, TestPreparation } from '../../src/runner/preparation.ts'
import type { SessionGrant, SessionLease, SessionRequest } from '../../src/runner/sessions.ts'
import type { FakeBrowser, FakeOptions, FakePage } from '../support/fake-browser.ts'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { configFileName, loadConfig } from '../../src/config/load.ts'
import { BrowserError } from '../../src/driver/browser-error.ts'
import { declareDriver } from '../../src/driver/capabilities.ts'
import { defaultEvaluationLimits } from '../../src/evaluation/budget.ts'
import { createAgentReporter } from '../../src/reporters/agent.ts'
import { createHtmlReporter } from '../../src/reporters/html/reporter.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { createJsonlReporter } from '../../src/reporters/jsonl.ts'
import { MatchedLocators } from '../../src/runner/matched-locators.ts'
import {
  declaredBackend,
  preparationsScopeProblem,
  preparationsShapeProblem,
  prepareAttempt,
  readPreparations,
  testPreparations,
} from '../../src/runner/preparation.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { runLine } from '../../src/runner/run-line.ts'
import { runFilesWith } from '../../src/runner/run.ts'
import { resolveSecrets } from '../../src/runner/secrets.ts'
import { SessionBudget, sessionOptionsProblem, sessionRefusal } from '../../src/runner/sessions.ts'
import { rebuildResult } from '../../src/store/rebuild-result.ts'
import { fakeBrowserCapabilities, fakeLauncher } from '../support/fake-browser.ts'
import createFakeEvaluator from '../support/fake-evaluator.ts'
import { runProject, tempProject } from '../support/project.ts'
import { eventsOfType, newRunFolder, quickTimeouts, readEvents, readResult } from '../support/run-harness.ts'

// The replay lifecycle through a whole run, on the fake browser: the host's preparation and cleanup around each
// attempt, session reservations under workers, the execution record and the requirement. Real Chrome proves the same
// in tests/integration/participants-*.test.ts.
describe('replay lifecycle in a run', () => {
  const config = `import { chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({
  apps: { owner: chromium({ baseUrl: 'http://127.0.0.1:4173' }), member: chromium({ baseUrl: 'http://127.0.0.1:4173' }) },
  defaultApp: 'owner',
})
`

  const twoApps = `import { expect, test } from '@rehearsal-labs/retest'
import { title } from './helpers/title.ts'

test('shows nothing saved to either account', { apps: ['owner', 'member'] }, async ({ owner, member }) => {
  await owner.goto('/')
  await member.goto('/')
  await expect(owner.getByTestId('saved-task')).toHaveText('')
  await expect(member.getByTestId('saved-task')).toHaveText(title.slice(0, 0))
})

test('fails its own check', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('saved-task')).toHaveText('Never saved')
})
`

  const helper = `export const title = 'Quarterly report'\n`

  type Recorded = { result: RunResult; events: RetestEvent[]; browsers: FakeBrowser[]; written: RunResult | undefined }
  type Launcher = ReturnType<typeof fakeLauncher>

  async function load(root: string): Promise<LoadedConfig> {
    const loaded = await loadConfig(join(root, configFileName))
    assert.ok(loaded.ok, loaded.ok ? '' : loaded.failure.message)
    return loaded.config
  }

  async function run(root: string, files: string[], options: Partial<RunOptions> & { launcher?: Launcher } = {}): Promise<Recorded> {
    const loaded = await load(root)
    const secrets = resolveSecrets(loaded, {})
    assert.ok(secrets.ok)
    const folder = newRunFolder()
    const { launcher, ...rest } = options
    const { launch, browsers } = launcher ?? fakeLauncher()
    const result = await runFilesWith(
      {
        files,
        rootDir: root,
        apps: { kind: 'config', config: loaded, secrets: secrets.secrets },
        timeouts: quickTimeouts,
        outputDir: folder,
        headless: true,
        workers: 1,
        signal: new AbortController().signal,
        lastRunFile: false,
        ...rest,
      },
      [],
      launch,
    )
    return { result, events: readEvents(folder).events, browsers, written: readResult(folder) }
  }

  function named(result: RunResult, name: string): TestResult {
    const found = result.files.flatMap((file) => file.tests).find((each) => each.name === name)
    assert.ok(found !== undefined, `a test named ${name}`)
    return found
  }

  function eventsFor<Type extends RetestEvent['type']>(events: readonly RetestEvent[], type: Type, attemptId?: string): Extract<RetestEvent, { type: Type }>[] {
    return events.filter((event): event is Extract<RetestEvent, { type: Type }> => event.type === type && (attemptId === undefined || ('attemptId' in event && event.attemptId === attemptId)))
  }

  describe('a host preparation in a run', () => {
    test('one that fails ends the attempt with a setup result before any app action, and its cleanup still runs', async () => {
      const root = tempProject({ [configFileName]: config, 'tests/shared.retest.ts': twoApps, 'tests/helpers/title.ts': helper })
      const told: string[] = []
      const recorded = await run(root, ['tests/shared.retest.ts'], {
        selection: { grep: 'shows nothing' },
        hostChecks: { 'tests/shared.retest.ts': [{ kind: 'text', id: 'save-shown', app: 'owner', text: 'Save' }] },
        requirement: { version: 'shared-v1' },
        prepare: {
          'tests/shared.retest.ts': {
            prepare: async () => ({ status: 'failed', reason: 'the fixture service is down' }),
            cleanup: async (context) => void told.push(`${context.preparation ?? 'none'} ${context.failed}`),
          },
        },
      })
      const result = named(recorded.result, 'shows nothing saved to either account')
      assert.equal(result.status, 'error')
      assert.equal(result.failure?.class, 'setup_failed')
      assert.match(result.failure?.message ?? '', /^The host's preparation for "tests\/shared\.retest\.ts" failed, so the test did not act on any app: it said: the fixture service is down\.$/)
      assert.deepEqual(result.ending, { kind: 'setup_failed', notRun: ['save-shown'] })
      assert.deepEqual(result.hostChecks?.map((check) => [check.check.id, check.status]), [['save-shown', 'not_run']])
      assert.deepEqual(result.preparations?.map((record) => record.outcome), ['failed'])
      assert.deepEqual(told, ['failed true'])
      const actions = recorded.events.filter((event) => (event.type.startsWith('action.') || event.type === 'navigation' || event.type === 'observation') && 'attemptId' in event && event.attemptId === result.attemptId)
      assert.deepEqual(actions, [], 'no action, look or navigation reached an app')
      assert.deepEqual(recorded.browsers.flatMap((browser) => browser.commands), [], 'no command reached a page')
      assert.deepEqual(recorded.browsers.flatMap((browser) => browser.pages), [], 'no page was even opened')
      assert.equal(recorded.result.exitCode, 2, 'a setup result is never a pass and never an application failure')
      assert.equal(eventsFor(recorded.events, 'test.started').length, 1)
      assert.deepEqual(rebuildResult(recorded.events).files[0]?.tests[0]?.preparations, result.preparations, 'the rebuilt result keeps the preparation')
    })

    test('one that does not answer in time is uncertain and stops the body the same way', async () => {
      const root = tempProject({ [configFileName]: config, 'tests/shared.retest.ts': twoApps, 'tests/helpers/title.ts': helper })
      const recorded = await run(root, ['tests/shared.retest.ts'], {
        selection: { grep: 'shows nothing' },
        prepare: { 'tests/shared.retest.ts > shows nothing saved to either account': { timeoutMs: 50, prepare: () => new Promise(() => undefined) } },
      })
      const result = named(recorded.result, 'shows nothing saved to either account')
      assert.equal(result.failure?.class, 'setup_failed')
      assert.equal(result.preparations?.[0]?.outcome, 'uncertain')
      assert.deepEqual(recorded.browsers.flatMap((browser) => browser.commands), [])
    })

    test('a cleanup that fails keeps the test’s own failure and is reported beside it', async () => {
      const root = tempProject({ [configFileName]: config, 'tests/shared.retest.ts': twoApps, 'tests/helpers/title.ts': helper })
      const recorded = await run(root, ['tests/shared.retest.ts'], {
        prepare: {
          'tests/shared.retest.ts': {
            prepare: async () => ({ status: 'prepared', recipe: 'shared-records@1', seed: 7, receipt: 'op-1' }),
            cleanup: () => Promise.reject(new Error('the fixture service did not answer')),
          },
        },
      })
      const failing = named(recorded.result, 'fails its own check')
      assert.equal(failing.status, 'failed')
      assert.equal(failing.failure?.class, 'check_failed', 'the application failure stays the failure')
      assert.deepEqual(failing.cleanupFailures?.map((each) => each.class), ['cleanup_failed'])
      assert.deepEqual(failing.ending, { kind: 'assertion_failed' })
      const passing = named(recorded.result, 'shows nothing saved to either account')
      assert.equal(passing.status, 'error', 'a cleanup failure alone makes a passing body an error')
      assert.equal(passing.failure, undefined)
      assert.deepEqual(passing.ending, { kind: 'cleanup_failed' })
      assert.deepEqual(passing.preparations?.map((record) => [record.outcome, record.recipe, record.seed, record.receipt]), [['prepared', 'shared-records@1', 7, 'op-1']])
      assert.deepEqual(passing.cleanups?.map((record) => record.outcome), ['failed'])
      assert.deepEqual(passing.execution?.startingState, [
        { app: 'owner', browserStorage: 'fresh', backendData: 'prepared' },
        { app: 'member', browserStorage: 'fresh', backendData: 'prepared' },
      ])
      assert.equal(recorded.result.exitCode, 1)
      const order = recorded.events.filter((event) => 'attemptId' in event && event.attemptId === passing.attemptId).map((event) => event.type)
      assert.deepEqual([order.indexOf('test.started') < order.indexOf('preparation.finished'), order.indexOf('preparation.finished') < order.indexOf('action.completed')], [true, true])
      assert.ok(order.indexOf('cleanup.finished') > order.lastIndexOf('action.completed') && order.indexOf('cleanup.finished') < order.indexOf('test.finished'))
    })
  })

  describe('the execution record in a run', () => {
    test('records the bundle the process loaded, its configuration, runtime, sessions and starting state, in test.started and the result', async () => {
      const root = tempProject({ [configFileName]: config, 'tests/shared.retest.ts': twoApps, 'tests/helpers/title.ts': helper, 'tests/unrelated.ts': 'export const other = 1\n' })
      const first = await run(root, ['tests/shared.retest.ts'], { appBuilds: { owner: 'build-41' } })
      const result = named(first.result, 'shows nothing saved to either account')
      const started = eventsFor(first.events, 'test.started', result.attemptId)[0]
      assert.ok(started?.execution !== undefined)
      assert.deepEqual(result.execution, started.execution, 'the result keeps what test.started recorded')
      const execution = started.execution
      assert.deepEqual(execution.bundle?.modules.map((module) => module.path), ['tests/helpers/title.ts', 'tests/shared.retest.ts'], 'the test file and its helper, and nothing from node_modules or Retest')
      assert.deepEqual(execution.sessions.map((session) => [session.app, session.sessionId, session.product]), [
        ['owner', `${result.attemptId}:owner`, 'FakeChromium'],
        ['member', `${result.attemptId}:member`, 'FakeChromium'],
      ])
      assert.deepEqual(execution.appBuilds, { owner: 'build-41' })
      assert.deepEqual(execution.unavailable, ['app-build:member'])
      assert.equal(execution.runtime.node, process.version)
      assert.deepEqual(execution.configuration.settings.timeouts, quickTimeouts)
      assert.deepEqual(execution.startingState, [
        { app: 'owner', browserStorage: 'fresh', backendData: 'unavailable' },
        { app: 'member', browserStorage: 'fresh', backendData: 'unavailable' },
      ])
      assert.deepEqual(rebuildResult(first.events).files[0]?.tests.find((each) => each.attemptId === result.attemptId)?.execution, result.execution)

      writeFileSync(join(root, 'tests/unrelated.ts'), 'export const other = 2\n')
      const unrelated = named((await run(root, ['tests/shared.retest.ts'], { appBuilds: { owner: 'build-41' } })).result, 'shows nothing saved to either account')
      assert.equal(unrelated.execution?.bundle?.sha256, execution.bundle?.sha256, 'a file the test never loaded changes nothing')
      assert.equal(unrelated.execution?.configuration.sha256, execution.configuration.sha256)

      writeFileSync(join(root, 'tests/helpers/title.ts'), `export const title = 'Quarterly reports'\n`)
      const changed = named((await run(root, ['tests/shared.retest.ts'], { appBuilds: { owner: 'build-41' } })).result, 'shows nothing saved to either account')
      assert.notEqual(changed.execution?.bundle?.sha256, execution.bundle?.sha256, 'a changed helper changes the bundle')
      assert.equal(changed.execution?.configuration.sha256, execution.configuration.sha256, 'and not the configuration')

      const slower = named((await run(root, ['tests/shared.retest.ts'], { timeouts: { ...quickTimeouts, assertion: 400 } })).result, 'shows nothing saved to either account')
      assert.notEqual(slower.execution?.configuration.sha256, execution.configuration.sha256, 'a changed budget changes the configuration')
    })

    test("names the parts of R7 and R8 a session's driver does not enforce, and nothing for a driver that enforces them all", async () => {
      const root = tempProject({ [configFileName]: config, 'tests/shared.retest.ts': twoApps, 'tests/helpers/title.ts': helper })
      const sessionsOf = (recorded: Recorded): SessionRecord[] => recorded.result.files.flatMap((file) => file.tests).flatMap((each) => each.execution?.sessions ?? [])
      const enforced = sessionsOf(await run(root, ['tests/shared.retest.ts']))
      assert.ok(enforced.length > 0)
      for (const session of enforced) assert.equal('notEnforced' in session, false, session.app)
      const lacking = declareDriver(
        { driver: 'playwright', drives: 'chromium', who: 'A driver with no popup blocker or key guard' },
        fakeBrowserCapabilities.filter((capability) => capability !== 'popupBlocker' && capability !== 'keyGuard'),
      )
      const withParts = sessionsOf(await run(root, ['tests/shared.retest.ts'], { launcher: fakeLauncher({ capabilities: lacking }) }))
      assert.ok(withParts.length > 0)
      for (const session of withParts) {
        assert.deepEqual(session.notEnforced, [{ rule: 'R8', part: 'window', capability: 'popupBlocker' }, { rule: 'R7', part: 'key', capability: 'keyGuard' }], session.app)
      }
    })

    test("a module imported while a test runs joins only that test's bundle, in events, result and rebuild, leaving later tests unchanged", async () => {
      const two = `import { expect, test } from '@rehearsal-labs/retest'

test('imports a helper late', async ({ page }) => {
  const { title } = await import('./helpers/title.ts')
  await page.goto('/')
  await expect(page.getByTestId('saved-task')).toHaveText(title.slice(0, 0))
})

test('imports nothing more', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('saved-task')).toHaveText('')
})
`
      const root = tempProject({ [configFileName]: config, 'tests/two.retest.ts': two, 'tests/helpers/title.ts': helper })
      const full = await run(root, ['tests/two.retest.ts'])
      const alone = await run(root, ['tests/two.retest.ts'], { selection: { grep: 'imports nothing more' } })
      const lazy = named(full.result, 'imports a helper late')
      const started = eventsFor(full.events, 'test.started', lazy.attemptId)[0]
      const finished = eventsFor(full.events, 'test.finished', lazy.attemptId)[0]
      assert.equal(lazy.status, 'passed')
      assert.deepEqual(started?.execution?.bundle?.modules.map((module) => module.path), ['tests/two.retest.ts'])
      assert.deepEqual(finished?.bundle?.modules.map((module) => module.path), ['tests/helpers/title.ts', 'tests/two.retest.ts'])
      assert.deepEqual(lazy.execution?.bundle, finished?.bundle)
      assert.deepEqual(rebuildResult(full.events).files[0]?.tests[0]?.execution?.bundle, finished?.bundle)
      const later = named(full.result, 'imports nothing more')
      assert.deepEqual(later.execution?.bundle?.modules.map((module) => module.path), ['tests/two.retest.ts'])
      assert.equal(later.execution?.bundle?.sha256, named(alone.result, 'imports nothing more').execution?.bundle?.sha256)
    })
  })

  describe('the execution record and credentials', async () => {
    // A host's run whose config, built without validation, puts a secret's value into a proxy address, a base URL, a
    // judge's options, a lock's name, the requirement version, the app build, the session owner and the test's
    // environment, with the secret's value given here.
    async function credentialRun(secret: string): Promise<{ result: RunResult; folder: string }> {
      const folder = newRunFolder()
      const { launch } = fakeLauncher()
      const proxy = { server: 'http://ada:hunter2-7391@127.0.0.1:8080', bypass: [] }
      const target = { name: 'chromium', browser: 'chromium', executablePath: '/fake/chromium', headless: true, proxy } as const
      const lock = `lock${secret}`
      const loaded: LoadedConfig = {
        file: '/work/retest.config.ts',
        apps: new Map([['web', { name: 'web', baseUrl: 'http://ada:base-pass-5521@127.0.0.1:4173', targets: new Map([['chromium', target]]) }]]),
        defaultApp: 'web',
        runs: [],
        secrets: new Map([['password', { source: { env: 'RETEST_UNIT_PASSWORD' }, origins: [] }]]),
        locks: [lock],
        timeouts: {},
        evaluation: {
          judges: new Map([['fake', { name: 'fake', adapter: { kind: 'factory', factory: createFakeEvaluator }, credentials: new Map(), options: { default: 'pass', gateway: `https://gateway.example/${secret}` }, accepts: ['text'] }]]),
          defaultJudge: 'fake',
          timeoutMs: 5000,
          limits: defaultEvaluationLimits,
        },
      }
      const tests = `import { expect, test } from '@rehearsal-labs/retest'\ntest('runs', { locks: [${JSON.stringify(lock)}] }, () => expect(1).toBe(1))\n`
      const root = tempProject({ 'tests/a.retest.ts': tests })
      const result = await runFilesWith(
        {
          files: ['tests/a.retest.ts'],
          rootDir: root,
          apps: { kind: 'config', config: loaded, secrets: new Map([['password', { value: secret }]]) },
          timeouts: quickTimeouts,
          outputDir: folder,
          headless: true,
          signal: new AbortController().signal,
          lastRunFile: false,
          appBuilds: { web: `build ${secret}` },
          sessions: { owner: `owner ${secret}`, budget: new SessionBudget({ perOwner: 1, host: 1 }) },
          requirement: { version: `release ${secret}` },
          hostEvaluations: { 'tests/a.retest.ts': [{ id: 'reads-well', criteria: { pass: 'The text reads well.' }, evidence: { text: 'Thank you.' } }] },
          testEnvironment: { TOKEN: secret },
          strict: false,
        },
        [],
        launch,
      )
      return { result, folder }
    }

    const first = await credentialRun('value-of-the-secret-9917')

    test('a credential in an address, and a secret value anywhere the host writes, never reach the record, a fingerprint or any file of the run', () => {
      const { result, folder } = first
      assert.equal(result.exitCode, 0, JSON.stringify(result.files[0]?.tests[0]?.failure))
      const execution = result.files[0]?.tests[0]?.execution
      assert.equal(execution?.configuration.settings.apps['web']?.proxy?.server, 'http://127.0.0.1:8080/')
      assert.deepEqual(execution?.secretReferences, [{ name: 'password', source: 'env', variable: 'RETEST_UNIT_PASSWORD', origins: [] }])
      assert.equal(execution?.appBuilds?.['web'], 'build {{password}}')
      assert.equal(execution?.owner, 'owner {{password}}')
      assert.equal(execution?.requirement?.version, 'release {{password}}')
      assert.deepEqual(execution?.configuration.settings.locks, ['lock{{password}}'])
      assert.deepEqual(execution?.configuration.settings.environment, ['TOKEN'], 'the environment by name alone')
      assert.deepEqual(execution?.configuration.settings.evaluation?.judges.map((judge) => [judge.name, judge.codeUnavailable]), [['fake', true]])
      for (const path of readdirSync(folder, { recursive: true, encoding: 'utf8' })) {
        const file = join(folder, path)
        if (!statSync(file).isFile()) continue
        const text = readFileSync(file, 'utf8')
        for (const held of ['hunter2-7391', 'ada:', 'base-pass-5521', 'value-of-the-secret-9917']) assert.equal(text.includes(held), false, `${path} holds ${held}`)
      }
    })

    test('a rotated secret leaves every fingerprint as it was', async () => {
      const firstExecution = first.result.files[0]?.tests[0]?.execution
      const second = (await credentialRun('rotated-secret-value-4402')).result.files[0]?.tests[0]?.execution
      assert.ok(firstExecution !== undefined && second !== undefined)
      assert.equal(second.configuration.sha256, firstExecution.configuration.sha256)
      assert.equal(second.requirement?.sha256, firstExecution.requirement?.sha256)
      assert.deepEqual(second.requirement?.checks, firstExecution.requirement?.checks)
    })
  })

  describe('sessions and the contexts that hold them', () => {
    test('contexts that could not be closed keep their sessions until their browser closes, and the event says so', async () => {
      const holding = (letter: string): string => `import { expect, test } from '@rehearsal-labs/retest'\n\ntest('${letter} holds the only session', async ({ page }) => {\n  await page.goto('/')\n  await expect(page.getByTestId('saved-task')).toHaveText('')\n})\n`
      const root = tempProject({ [configFileName]: config, 'tests/a.retest.ts': holding('a'), 'tests/b.retest.ts': holding('b') })
      const budget = new SessionBudget({ perOwner: 1, host: 1 })
      const recorded = await run(root, ['tests/a.retest.ts', 'tests/b.retest.ts'], {
        workers: 2,
        sessions: { owner: 'agent-1', budget, waitMs: 800 },
        timeouts: { ...quickTimeouts, cleanup: 150 },
        launcher: fakeLauncher({ disposeDelayMs: 1200 }),
      })
      const results = recorded.result.files.flatMap((file) => file.tests)
      const first = results.find((each) => each.status === 'error')
      const second = results.find((each) => each.status === 'not_run')
      assert.ok(first !== undefined && second !== undefined, JSON.stringify(results.map((each) => [each.name, each.status, each.failure?.message])))
      assert.deepEqual(first.cleanupFailures?.map((each) => each.message), ["Closing the test's browser context took longer than 150 ms."])
      assert.match(second.failure?.message ?? '', /^Not run: 1 session for "agent-1" did not come free within 800 ms\. When it gave up, "agent-1" held 1 of 1 and the host 1 of 1\.$/, 'the context that would not close still held the only session')
      const released = eventsFor(recorded.events, 'session.released', first.attemptId)[0]
      assert.equal(released?.after, 'browser_closed')
      const secondFinished = eventsFor(recorded.events, 'test.finished', second.attemptId)[0]
      assert.ok(released !== undefined && secondFinished !== undefined && released.sequence > secondFinished.sequence, 'given back only once the browser closed, at the end of the run')
      assert.deepEqual(budget.snapshot(), { host: 0, owners: new Map(), waiting: 0 })
    })

    test('a stopped run closes its contexts before another owner gets their sessions', async () => {
      const holding = (letter: string): string => `import { expect, test } from '@rehearsal-labs/retest'\n\ntest('${letter} holds the only session', async ({ page }) => {\n  await page.goto('/')\n  await expect(page.getByTestId('saved-task')).toHaveText('')\n})\n`
      const root = tempProject({ [configFileName]: config, 'tests/a.retest.ts': holding('a'), 'tests/b.retest.ts': holding('b') })
      const budget = new SessionBudget({ perOwner: 1, host: 1 })
      const launchers: ReturnType<typeof fakeLauncher>[] = []
      let most = 0
      const count = async (): Promise<void> => {
        const open = launchers.flatMap((launcher) => launcher.browsers).filter((browser) => browser.connected).flatMap((browser) => browser.pages).filter((page) => !page.disposed)
        most = Math.max(most, open.length + 1)
      }
      const first = fakeLauncher({ hang: 'goto', holdOpening: count, holdClosing: () => sleep(100) })
      const second = fakeLauncher({ holdOpening: count })
      launchers.push(first, second)
      const stop = new AbortController()
      const reserved = Promise.withResolvers<void>()
      const watcher = {
        name: 'stopper',
        onEvent: (event: RetestEvent) => {
          if (event.type === 'session.reserved') reserved.resolve()
        },
        onRunEnd: () => undefined,
      }
      const sessions = (owner: string) => ({ owner, budget, waitMs: 10_000 })
      const loaded = await load(root)
      const secrets = resolveSecrets(loaded, {})
      assert.ok(secrets.ok)
      const options = (file: string, owner: string, signal: AbortSignal): RunOptions => ({
        files: [file],
        rootDir: root,
        apps: { kind: 'config', config: loaded, secrets: secrets.secrets },
        timeouts: { ...quickTimeouts, test: 20_000, navigation: 20_000 },
        outputDir: newRunFolder(),
        headless: true,
        workers: 1,
        signal,
        lastRunFile: false,
        sessions: sessions(owner),
      })
      const stopped = runFilesWith(options('tests/a.retest.ts', 'owner-a', stop.signal), [watcher], first.launch)
      await reserved.promise
      const next = runFilesWith(options('tests/b.retest.ts', 'owner-b', new AbortController().signal), [], second.launch)
      await sleep(150)
      stop.abort('SIGINT')
      const [a, b] = await Promise.all([stopped, next])
      assert.deepEqual([a.exitCode, b.exitCode], [130, 0])
      assert.equal(most, 1, `${most} contexts were open at once on a host budget of 1`)
      assert.equal(first.browsers[0]?.pages[0]?.disposed, true, 'the stopped run closed its context itself')
    })

    test('closed contexts give their sessions back at once', async () => {
      const root = tempProject({ [configFileName]: config, 'tests/shared.retest.ts': twoApps, 'tests/helpers/title.ts': helper })
      const recorded = await run(root, ['tests/shared.retest.ts'], { sessions: { owner: 'agent-1', budget: new SessionBudget({ perOwner: 2, host: 2 }) } })
      const released = eventsFor(recorded.events, 'session.released')
      assert.deepEqual(released.map((event) => [event.sessions, event.after]), [
        [2, 'contexts_closed'],
        [1, 'contexts_closed'],
      ])
      for (const event of released) {
        const finished = eventsFor(recorded.events, 'test.finished', event.attemptId)[0]
        assert.ok(finished !== undefined && event.sequence > finished.sequence)
      }
    })
  })

  describe('endings in a run rest on the parent’s records', () => {
    const forged = `import { test } from '@rehearsal-labs/retest'

let scope = { testId: '', attemptId: '' }
process.on('message', (message) => {
  if (typeof message === 'object' && message !== null && message.type === 'run') scope = { testId: message.testId, attemptId: message.attemptId }
})

test('claims what the parent never saw', async () => {
  process.send?.({ type: 'test-finished', ...scope, status: 'failed', failure: { class: process.env.FORGED_CLASS, message: 'Forged by the test process.' }, assertionCount: 0, durationMs: 0 })
  await new Promise(() => undefined)
})
`

    test('a failure class the test process forges names no check, crash or unknown outcome', async () => {
      const root = tempProject({ [configFileName]: config, 'tests/forged.retest.ts': forged })
      for (const forgedClass of ['host_check_failed', 'session_lost', 'outcome_unknown']) {
        const recorded = await run(root, ['tests/forged.retest.ts'], {
          testEnvironment: { FORGED_CLASS: forgedClass },
          hostChecks: { 'tests/forged.retest.ts': [{ kind: 'text', id: 'save-shown', text: 'Save' }] },
        })
        const result = named(recorded.result, 'claims what the parent never saw')
        assert.equal(result.failure?.class, forgedClass, 'the test keeps the failure it reported')
        assert.deepEqual(result.ending, { kind: 'test_error', notRun: ['save-shown'] }, forgedClass)
      }
    })

    test('a host check that could not read a slow page is a check error, not a crash', async () => {
      const root = tempProject({ [configFileName]: config, 'tests/shared.retest.ts': twoApps, 'tests/helpers/title.ts': helper })
      const recorded = await run(root, ['tests/shared.retest.ts'], {
        selection: { grep: 'shows nothing' },
        hostChecks: { 'tests/shared.retest.ts': [{ kind: 'text', id: 'save-shown', app: 'owner', text: 'Save', timeoutMs: 150 }] },
        launcher: fakeLauncher({
          onRead: () => {
            throw new BrowserError({ class: 'timeout', message: 'The page did not answer in time.' })
          },
        }),
      })
      const result = named(recorded.result, 'shows nothing saved to either account')
      assert.equal(result.failure?.class, 'session_lost')
      assert.match(result.failure?.message ?? '', /did not answer a host check within 150 ms/)
      assert.deepEqual(result.ending, { kind: 'check_error', checkId: 'save-shown' })
    })
  })

  describe('session limits in a run', () => {
    test('under workers, concurrent attempts never hold more sessions than the owner and host limits allow', async () => {
      const files: Record<string, string> = { [configFileName]: config, 'tests/helpers/title.ts': helper }
      for (const letter of ['a', 'b', 'c', 'd', 'e']) {
        files[`tests/${letter}.retest.ts`] = `import { expect, test } from '@rehearsal-labs/retest'

test('${letter} one app', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('saved-task')).toHaveText('')
})

test('${letter} two apps', { apps: ['owner', 'member'] }, async ({ owner, member }) => {
  await owner.goto('/')
  await member.goto('/')
  await expect(member.getByTestId('saved-task')).toHaveText('')
})
`
      }
      const root = tempProject(files)
      const budget = new SessionBudget({ perOwner: 3, host: 3 })
      let most = 0
      // Counted as each context opens, across every browser of the run: the contexts open now, this one included.
      const fake: FakeOptions = {
        holdOpening: async () => {
          most = Math.max(most, launcher.browsers.flatMap((browser) => browser.pages).filter((page) => !page.disposed).length + 1)
        },
        holdAnswer: async (command) => {
          if (command.kind === 'goto') await sleep(40)
        },
      }
      const launcher = fakeLauncher(fake)
      const recorded = await run(root, ['a', 'b', 'c', 'd', 'e'].map((letter) => `tests/${letter}.retest.ts`), {
        workers: 5,
        sessions: { owner: 'agent-1', budget, waitMs: 20_000 },
        timeouts: { ...quickTimeouts, test: 20_000 },
        launcher,
      })
      assert.equal(recorded.result.exitCode, 0, JSON.stringify(recorded.result.failure))
      assert.equal(recorded.result.counts.passed, 10)
      assert.ok(budget.peak().host <= 3, `the budget held ${budget.peak().host} sessions at once`)
      assert.ok(most <= 3 && most >= 2, `${most} browser contexts were open at once, at most 3`)
      const reserved = eventsFor(recorded.events, 'session.reserved')
      assert.equal(reserved.length, 10, 'every attempt reserved its sessions')
      assert.ok(reserved.every((event) => event.owner === 'agent-1' && event.active.host <= 3 && event.active.owner <= 3))
      assert.deepEqual([...new Set(reserved.map((event) => event.sessions))].sort(), [1, 2])
      assert.ok(reserved.some((event) => event.waitedMs > 0), 'some attempt waited for sessions')
      assert.deepEqual(budget.snapshot(), { host: 0, owners: new Map(), waiting: 0 }, 'every session came back when the run ended')
      const started = eventsFor(recorded.events, 'run.started')[0]
      assert.deepEqual(started?.options.sessions, { owner: 'agent-1', perOwner: 3, host: 3, waitMs: 20_000 })

      // The control: the same run without limits opens more contexts at once, so the limit above did the work.
      let unlimited = 0
      const free = fakeLauncher({
        holdOpening: async () => {
          unlimited = Math.max(unlimited, free.browsers.flatMap((browser) => browser.pages).filter((page) => !page.disposed).length + 1)
        },
        holdAnswer: async (command) => {
          if (command.kind === 'goto') await sleep(40)
        },
      })
      const control = await run(root, ['a', 'b', 'c', 'd', 'e'].map((letter) => `tests/${letter}.retest.ts`), { workers: 5, timeouts: { ...quickTimeouts, test: 20_000 }, launcher: free })
      assert.equal(control.result.exitCode, 0)
      assert.ok(unlimited > 3, `without limits ${unlimited} contexts were open at once`)
      assert.deepEqual(eventsFor(control.events, 'session.reserved'), [], 'and no session is reserved')
    })

    test('the wait for sessions counts against no budget of the test', async () => {
      const holding = (letter: string): string => `import { expect, test } from '@rehearsal-labs/retest'\n\ntest('${letter} holds the only session', async ({ page }) => {\n  await page.goto('/')\n  await expect(page.getByTestId('saved-task')).toHaveText('')\n})\n`
      const root = tempProject({ [configFileName]: config, 'tests/a.retest.ts': holding('a'), 'tests/b.retest.ts': holding('b') })
      const testBudget = 800
      const budget = new SessionBudget({ perOwner: 1, host: 1 })
      const held = await budget.reserve({ owner: 'host', count: 1, holder: 'host holds the only session', waitMs: 20_000 }, new Promise<void>(() => undefined))
      assert.ok(held.ok)
      const bothWaiting = Promise.withResolvers<void>()
      const reserve = budget.reserve.bind(budget)
      budget.reserve = (request, stopped) => {
        const pending = reserve(request, stopped)
        if (budget.snapshot().waiting === 2) bothWaiting.resolve()
        return pending
      }
      try {
        const running = run(root, ['tests/a.retest.ts', 'tests/b.retest.ts'], {
          workers: 2,
          sessions: { owner: 'agent-1', budget, waitMs: 20_000 },
          timeouts: { ...quickTimeouts, test: testBudget },
        })
        await Promise.race([
          bothWaiting.promise,
          running.then((recorded) => assert.fail(`the run ended before both attempts waited for sessions: ${JSON.stringify(recorded.result.files.flatMap((file) => file.tests.map((each) => [each.name, each.status, each.failure?.message])))}`)),
        ])
        // Start the hold after both requests queue, so staggered child startup cannot shorten either measured wait.
        await sleep(testBudget + 200)
        held.lease.release()
        const recorded = await running
        assert.equal(recorded.result.exitCode, 0, JSON.stringify(recorded.result.files.flatMap((file) => file.tests.map((each) => each.failure?.message))))
        const reserved = eventsFor(recorded.events, 'session.reserved')
        assert.equal(reserved.length, 2)
        for (const reservation of reserved) {
          assert.ok(reservation.waitedMs > testBudget, `the attempt waited ${reservation.waitedMs} ms for the only session`)
          const waited = recorded.result.files.flatMap((file) => file.tests).find((each) => each.attemptId === reservation.attemptId)
          assert.equal(waited?.status, 'passed', `it passed, though its wait and its run together took longer than its ${testBudget} ms budget`)
          assert.ok((waited?.durationMs ?? 0) + reservation.waitedMs > testBudget)
        }
        assert.deepEqual(budget.snapshot(), { host: 0, owners: new Map(), waiting: 0 }, 'every session came back when the run ended')
      } finally {
        held.lease.release()
      }
    })

    test('an attempt that needs more sessions than any limit allows does not run, and the rest do', async () => {
      const root = tempProject({ [configFileName]: config, 'tests/shared.retest.ts': twoApps, 'tests/helpers/title.ts': helper })
      const recorded = await run(root, ['tests/shared.retest.ts'], { sessions: { owner: 'agent-1', budget: new SessionBudget({ perOwner: 1, host: 4 }) } })
      const two = named(recorded.result, 'shows nothing saved to either account')
      assert.equal(two.status, 'not_run')
      assert.match(two.failure?.message ?? '', /^Not run: the test needs 2 sessions at once, more than the limit of 1 for each owner, so it could never start\.$/)
      assert.equal(named(recorded.result, 'fails its own check').status, 'failed', 'the one-app test still ran')
    })
  })

  describe('the requirement in a run', () => {
    test('a frozen check that changed is refused by name before any test runs, and the same check passes under its id', async () => {
      const root = tempProject({ [configFileName]: config, 'tests/shared.retest.ts': twoApps, 'tests/helpers/title.ts': helper })
      const check = { kind: 'text' as const, id: 'save-shown', app: 'owner', text: 'Save' }
      const selection = { grep: 'shows nothing' }
      const first = await run(root, ['tests/shared.retest.ts'], { selection, hostChecks: { 'tests/shared.retest.ts': [check] }, requirement: { version: 'shared-v1' } })
      assert.equal(first.result.exitCode, 0)
      const frozen = eventsFor(first.events, 'run.started')[0]?.options.requirement
      assert.deepEqual(frozen?.checks.map((each) => each.id), ['save-shown'])
      const result = named(first.result, 'shows nothing saved to either account')
      assert.deepEqual(result.execution?.requirement?.checks, frozen?.checks)
      assert.deepEqual(result.hostChecks?.[0]?.check.id, 'save-shown')
      const checks = Object.fromEntries((frozen?.checks ?? []).map((each) => [each.id, each.sha256]))

      const again = await run(root, ['tests/shared.retest.ts'], { selection, hostChecks: { 'tests/shared.retest.ts': [check] }, requirement: { version: 'shared-v1', checks } })
      assert.equal(again.result.exitCode, 0)
      assert.equal(named(again.result, 'shows nothing saved to either account').execution?.requirement?.sha256, result.execution?.requirement?.sha256)

      const weakened = await run(root, ['tests/shared.retest.ts'], { selection, hostChecks: { 'tests/shared.retest.ts': [{ ...check, absent: true }] }, requirement: { version: 'shared-v1', checks } })
      assert.equal(weakened.result.exitCode, 2)
      assert.equal(weakened.result.failure?.class, 'usage')
      assert.match(weakened.result.failure?.message ?? '', /"save-shown" changed since the requirement "shared-v1" froze it/)
      assert.deepEqual(weakened.browsers, [], 'no browser started')
    })

    test('a failed host check names its id in its failure and in the ending', async () => {
      const root = tempProject({ [configFileName]: config, 'tests/shared.retest.ts': twoApps, 'tests/helpers/title.ts': helper })
      const recorded = await run(root, ['tests/shared.retest.ts'], {
        selection: { grep: 'shows nothing' },
        hostChecks: { 'tests/shared.retest.ts': [{ kind: 'text', id: 'record-shown', app: 'member', text: 'Quarterly report', timeoutMs: 100 }] },
      })
      const result = named(recorded.result, 'shows nothing saved to either account')
      assert.equal(result.failure?.class, 'host_check_failed')
      assert.equal(result.failure?.details?.['checkId'], 'record-shown')
      assert.match(result.failure?.message ?? '', /^The host check "record-shown" on member failed/)
      assert.deepEqual(result.ending, { kind: 'required_check_failed', checkId: 'record-shown' })
      const failed = eventsFor(recorded.events, 'host_check.failed', result.attemptId)[0]
      assert.equal(failed?.check.id, 'record-shown')
    })
  })
})

describe('host preparation', () => {
  const never = new Promise<void>(() => undefined)
  const scope = { testId: 'tests/a.retest.ts > shares a record', attemptId: 'k3v9q0x2mb', file: 'tests/a.retest.ts', owner: 'agent-1' }

  type Run = { options: PrepareOptions; events: EventBody[] }

  /** The options a preparation run takes, with every event kept and the run's secret known to the redactor. */
  function run(preparations: TestPreparation[], extra: Partial<PrepareOptions> = {}): Run {
    const events: EventBody[] = []
    const redactor = new Redactor()
    redactor.learn('password', 'correct horse battery staple')
    const options: PrepareOptions = {
      preparations,
      scope,
      timeouts: { setup: 1000, cleanup: 1000 },
      stopped: never,
      interruption: () => undefined,
      emit: (body) => void events.push(body),
      redact: (text) => redactor.redact(text),
      ...extra,
    }
    return { options, events }
  }

  function entry(key: string, preparation: HostPreparation, apps: readonly string[] = ['owner', 'member']): TestPreparation {
    return { key, preparation, apps }
  }

  describe('prepareAttempt', () => {
    test('a preparation that prepares is recorded, redacted, and its cleanup is told what it prepared', async () => {
      const told: PreparationContext[] = []
      const cleaned: CleanupContext[] = []
      const { options, events } = run([
        entry('tests/a.retest.ts', {
          prepare: async (context) => {
            told.push(context)
            return { status: 'prepared', recipe: 'shared-records@2', seed: 42, receipt: 'seed-op-correct horse battery staple', metadata: { accounts: 2, reset: true } }
          },
          cleanup: async (context) => void cleaned.push(context),
        }),
      ])
      const prepared = await prepareAttempt(options)
      assert.equal(prepared.failure, undefined)
      assert.deepEqual(prepared.records.map(({ durationMs: _durationMs, ...record }) => record), [
        {
          key: 'tests/a.retest.ts',
          apps: ['owner', 'member'],
          backendData: 'prepared',
          outcome: 'prepared',
          recipe: 'shared-records@2',
          seed: 42,
          receipt: 'seed-op-{{password}}',
          metadata: { accounts: 2, reset: true },
        },
      ])
      assert.deepEqual(told.map(({ signal: _signal, ...context }) => context), [{ key: 'tests/a.retest.ts', ...scope, apps: ['owner', 'member'], timeoutMs: 1000 }])
      assert.ok(Object.isFrozen(told[0]), 'the context is the parent’s, and frozen')
      const cleanup = await prepared.cleanUp(false)
      assert.deepEqual(cleanup.failures, [])
      assert.deepEqual(cleaned.map((context) => [context.preparation, context.prepared?.recipe, context.failed]), [['prepared', 'shared-records@2', false]])
      assert.deepEqual(events.map((event) => event.type), ['preparation.finished', 'cleanup.finished'])
    })

    test('a preparation that says it failed, or throws, ends the attempt with setup_failed, and the ones after it do not run', async () => {
      const order: string[] = []
      const { options } = run([
        entry('tests/a.retest.ts', { prepare: async () => ({ status: 'prepared', recipe: 'accounts@1' }), cleanup: async () => void order.push('file cleanup') }),
        entry('tests/a.retest.ts > shares a record', { prepare: async () => ({ status: 'failed', reason: 'the fixture service refused the seed' }), cleanup: async () => void order.push('test cleanup') }),
        entry('third', { prepare: async () => assert.fail('never runs'), cleanup: async () => void order.push('never cleaned') }),
      ])
      const prepared = await prepareAttempt(options)
      assert.equal(prepared.failure?.class, 'setup_failed')
      assert.equal(prepared.failure?.message, 'The host\'s preparation for "tests/a.retest.ts > shares a record" failed, so the test did not act on any app: it said: the fixture service refused the seed.')
      assert.deepEqual(prepared.failure?.details, { preparation: 'tests/a.retest.ts > shares a record', outcome: 'failed' })
      assert.deepEqual(prepared.records.map((record) => record.outcome), ['prepared', 'failed', 'not_run'])
      await prepared.cleanUp(true)
      assert.deepEqual(order, ['test cleanup', 'file cleanup'], 'every cleanup whose preparation started runs, in reverse order')

      const thrown = await prepareAttempt(run([entry('k', { prepare: () => Promise.reject(new Error('no database at correct horse battery staple')) })]).options)
      assert.equal(thrown.records[0]?.outcome, 'failed')
      assert.equal(thrown.records[0]?.reason, 'it threw: no database at {{password}}', 'the reason is redacted')
      assert.equal(thrown.failure?.class, 'setup_failed')
    })

    test('a preparation that does not answer in time is uncertain, and its signal is aborted', async () => {
      let signal: AbortSignal | undefined
      const { options } = run([
        entry('k', {
          timeoutMs: 30,
          prepare: (context) => {
            signal = context.signal
            return new Promise(() => undefined)
          },
        }),
      ])
      const prepared = await prepareAttempt(options)
      assert.equal(prepared.records[0]?.outcome, 'uncertain')
      assert.equal(prepared.failure?.message, 'The host\'s preparation for "k" could not be confirmed, so the test did not act on any app: it did not answer within 30 ms, and what it started may still be running.')
      assert.equal(signal?.aborted, true)
      assert.equal(signal?.reason instanceof DOMException ? signal.reason.name : '', 'TimeoutError')
    })

    test('an answer Retest cannot read leaves the state uncertain, whatever it claims', async () => {
      const answers: unknown[] = [
        'prepared',
        { status: 'done' },
        { status: 'prepared' },
        { status: 'prepared', recipe: 'x'.repeat(501) },
        { status: 'prepared', recipe: 'r', dump: 'rows' },
        { status: 'prepared', recipe: 'r', metadata: { nested: { a: 1 } } },
        { status: 'prepared', recipe: 'r', metadata: Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`k${index}`, index])) },
        { status: 'uncertain' },
      ]
      for (const answer of answers) {
        // A host written in JavaScript may answer anything, so the preparation comes in as a JavaScript host gives it.
        const host = readPreparations({ k: { prepare: () => Promise.resolve(answer) } })?.['k']
        assert.ok(host !== undefined)
        const prepared = await prepareAttempt(run([entry('k', host)]).options)
        assert.equal(prepared.records[0]?.outcome, 'uncertain', JSON.stringify(answer))
        assert.equal(prepared.failure?.class, 'setup_failed', JSON.stringify(answer))
      }
      const said = await prepareAttempt(run([entry('k', { prepare: async () => ({ status: 'uncertain', reason: 'the reset was sent, no answer came' }) })]).options)
      assert.equal(said.records[0]?.reason, 'it said: the reset was sent, no answer came')
    })

    test('a run stopped while it prepares cancels the preparation with the run’s interruption, and its cleanup still runs', async () => {
      const stop = Promise.withResolvers<void>()
      const interruption: Failure = { class: 'interrupted', message: 'The host is shutting down, so it stopped the run.' }
      let stopped = false
      let interrupted = false
      void stop.promise.then(() => void (interrupted = true))
      const cleaned: CleanupContext[] = []
      const { options } = run(
        [
          entry('k', {
            prepare: (context) => {
              context.signal.addEventListener('abort', () => void (stopped = true))
              setImmediate(() => stop.resolve())
              return new Promise(() => undefined)
            },
            cleanup: async (context) => void cleaned.push(context),
          }),
        ],
        { stopped: stop.promise, interruption: () => (interrupted ? interruption : undefined) },
      )
      const prepared = await prepareAttempt(options)
      assert.deepEqual(prepared.failure, interruption)
      assert.equal(prepared.records[0]?.outcome, 'cancelled')
      assert.equal(stopped, true, 'the preparation is told to stop')
      await prepared.cleanUp(true)
      assert.deepEqual(cleaned.map((context) => [context.preparation, context.failed]), [['cancelled', true]])

      let called = false
      let cleanedLate = false
      const late = await prepareAttempt(
        run([entry('k', { prepare: async () => ((called = true), { status: 'prepared', recipe: 'r' }), cleanup: async () => void (cleanedLate = true) })], {
          stopped: Promise.resolve(),
          interruption: () => interruption,
        }).options,
      )
      assert.deepEqual([late.failure, late.records[0]?.outcome, called], [interruption, 'not_run', false], 'a run already stopped calls no preparation, and says it was not run, not cancelled')
      assert.match(late.records[0]?.reason ?? '', /^The run stopped before it was called: The host is shutting down/)
      await late.cleanUp(true)
      assert.equal(cleanedLate, false, 'a preparation never called is never cleaned up')
    })

    test('the host’s cleanup gets what its preparation answered as it answered it, while only the record is redacted, and thrown text is cut', async () => {
      let told: CleanupContext | undefined
      const { options } = run([
        entry('k', {
          prepare: async () => ({ status: 'prepared', recipe: 'r', seed: 'seed correct horse battery staple', receipt: 'receipt correct horse battery staple', metadata: { token: 'correct horse battery staple' } }),
          cleanup: async (context) => void (told = context),
        }),
      ])
      const prepared = await prepareAttempt(options)
      assert.deepEqual([prepared.records[0]?.seed, prepared.records[0]?.receipt, prepared.records[0]?.metadata], ['seed {{password}}', 'receipt {{password}}', { token: '{{password}}' }])
      await prepared.cleanUp(false)
      assert.deepEqual(told?.prepared, { recipe: 'r', seed: 'seed correct horse battery staple', receipt: 'receipt correct horse battery staple', metadata: { token: 'correct horse battery staple' } })

      const long = 'x'.repeat(5000)
      const thrown = await prepareAttempt(run([entry('k', { prepare: () => Promise.reject(new Error(long)), cleanup: () => Promise.reject(new Error(long)) })]).options)
      const thrownReason = thrown.records[0]?.reason
      assert.ok(thrownReason !== undefined && thrownReason.length > 400 && thrownReason.length <= 501, 'the preparation record keeps at most 500 characters of what was thrown')
      const cleanup = await thrown.cleanUp(true)
      const cleanupReason = cleanup.records[0]?.reason
      assert.ok(cleanupReason !== undefined && cleanupReason.length > 400 && cleanupReason.length <= 501, 'and so does the cleanup record')
      const cleanupFailure = cleanup.failures[0]
      assert.ok(cleanupFailure !== undefined && cleanupFailure.message.length > 400 && cleanupFailure.message.length < 700, 'the cleanup failure is bounded too')
    })

    test('a cleanup that fails or runs out of time is reported as cleanup_failed, beside the attempt’s failure', async () => {
      const { options, events } = run([
        entry('first', { cleanup: () => Promise.reject(new Error('could not drop the rows of correct horse battery staple')) }),
        entry('second', { cleanupTimeoutMs: 20, cleanup: () => new Promise(() => undefined) }),
      ])
      const prepared = await prepareAttempt(options)
      assert.equal(prepared.failure, undefined)
      assert.deepEqual(prepared.records, [], 'a declaration with nothing to prepare has no record of its own')
      const cleanup = await prepared.cleanUp(true)
      assert.deepEqual(
        cleanup.failures.map((each) => [each.class, each.message]),
        [
          ['cleanup_failed', 'The host\'s cleanup for "second" did not finish within 20 ms, and what it started may still be running.'],
          ['cleanup_failed', 'The host\'s cleanup for "first" failed: it threw: could not drop the rows of {{password}}.'],
        ],
      )
      assert.deepEqual(cleanup.records.map((record) => record.outcome), ['timed_out', 'failed'])
      assert.deepEqual(events.map((event) => event.type), ['cleanup.finished', 'cleanup.finished'])
    })
  })

  describe('the prepare option', () => {
    const planned = (testId: string, file: string, apps: string[]): PlannedTest => ({
      file,
      testId,
      registered: { name: testId.split(' > ').at(-1) ?? testId, location: { file, line: 1, column: 1 } },
      describePath: [],
      apps,
      states: new Map(),
      variants: [],
    })

    test('refuses a shape that would leave a preparation doing nothing on purpose', () => {
      assert.equal(preparationsShapeProblem(undefined), undefined)
      assert.equal(preparationsShapeProblem({ 'a.retest.ts': { prepare: async () => ({ status: 'prepared', recipe: 'r' }), apps: ['web'], timeoutMs: 500 } }), undefined)
      const problem = preparationsShapeProblem({
        'a.retest.ts': { prepare: 'reset', backendData: 'fresh', timeoutMs: 0, reset: true },
        'b.retest.ts': { prepare: async () => ({ status: 'prepared', recipe: 'r' }), backendData: 'reused', apps: [] },
      })
      assert.equal(problem?.class, 'usage')
      for (const expected of [
        'prepare["a.retest.ts"].reset: unknown key',
        'prepare["a.retest.ts"].prepare: expected a function, received "reset"',
        'prepare["a.retest.ts"].backendData: expected "reused" or "external", received "fresh"',
        'prepare["a.retest.ts"].timeoutMs: expected a whole number of milliseconds from 1 to 2147483647, received 0',
        'prepare["b.retest.ts"].backendData: a preparation that prepares declares "prepared" itself, so give prepare or backendData, not both',
        'prepare["b.retest.ts"].apps: expected a list of app names, received array',
      ]) {
        assert.ok(problem?.message.includes(expected), `${expected}\nin\n${problem?.message}`)
      }
      assert.equal(readPreparations({ 'a.retest.ts': { prepare: 'reset' } }), undefined)
    })

    test('refuses a key that names no test of the run and an app a test does not use, and orders a test’s preparations', () => {
      const one = planned('tests/a.retest.ts > shares', 'tests/a.retest.ts', ['owner', 'member'])
      const preparations = readPreparations({
        'tests/a.retest.ts': { backendData: 'external' },
        'tests/a.retest.ts > shares': { prepare: async () => ({ status: 'prepared', recipe: 'r' }), apps: ['member'] },
      })
      assert.ok(preparations !== undefined)
      assert.equal(preparationsScopeProblem(preparations, [one], []), undefined)
      assert.deepEqual(testPreparations(preparations, one).map((each) => [each.key, each.apps]), [
        ['tests/a.retest.ts', ['owner', 'member']],
        ['tests/a.retest.ts > shares', ['member']],
      ])
      assert.equal(declaredBackend(testPreparations(preparations, one), 'member'), 'prepared')
      assert.equal(declaredBackend(testPreparations(preparations, one), 'owner'), 'external')
      assert.equal(declaredBackend([], 'owner'), 'unavailable')
      const wrong = readPreparations({ 'tests/b.retest.ts': { backendData: 'reused' }, 'tests/a.retest.ts': { backendData: 'reused', apps: ['admin'] } })
      assert.ok(wrong !== undefined)
      const problem = preparationsScopeProblem(wrong, [one], [])
      assert.match(problem?.message ?? '', /prepare\["tests\/b\.retest\.ts"\]: names no test this run will run, and no file one comes from\./)
      assert.match(problem?.message ?? '', /prepare\["tests\/a\.retest\.ts"\]\.apps: admin is not an app of "tests\/a\.retest\.ts > shares", which uses owner, member\./)
    })
  })
})

describe('session budgets', () => {
  const never = new Promise<void>(() => undefined)

  // Lets every promise already settled run its callbacks, so a test sees which reservations were granted.
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

  /** A clock the test moves by hand. */
  function manualClock(): { now: () => number; advance: (ms: number) => void } {
    let time = 1000
    return { now: () => time, advance: (ms) => void (time += ms) }
  }

  type Granted = { holder: string; lease: SessionLease }

  /** Reserves sessions and records each grant in `granted`, in the order they come. */
  function asker(budget: SessionBudget, granted: Granted[]) {
    return (holder: string, owner: string, count: number, options: { waitMs?: number; stopped?: Promise<void> } = {}): Promise<SessionGrant> => {
      const request: SessionRequest = { owner, count, holder, waitMs: options.waitMs ?? 60_000 }
      const asked = budget.reserve(request, options.stopped ?? never)
      void asked.then((grant) => {
        if (grant.ok) granted.push({ holder, lease: grant.lease })
      })
      return asked
    }
  }

  function release(granted: readonly Granted[], holder: string): void {
    const found = granted.find((entry) => entry.holder === holder)
    assert.ok(found !== undefined, `${holder} holds its sessions`)
    found.lease.release()
  }

  function holders(granted: readonly Granted[]): string[] {
    return granted.map((entry) => entry.holder)
  }

  describe('SessionBudget', () => {
    test('free sessions are reserved at once, and a request past the limit waits until sessions come back', async () => {
      const clock = manualClock()
      const budget = new SessionBudget({ perOwner: 2, host: 2 }, clock.now)
      const granted: Granted[] = []
      const ask = asker(budget, granted)
      void ask('first', 'agent-1', 2)
      void ask('second', 'agent-1', 1)
      await settle()
      assert.deepEqual(holders(granted), ['first'])
      assert.deepEqual(granted[0]?.lease.active, { owner: 2, host: 2 })
      assert.equal(granted[0]?.lease.waitedMs, 0)
      clock.advance(400)
      release(granted, 'first')
      await settle()
      assert.deepEqual(holders(granted), ['first', 'second'])
      assert.equal(granted[1]?.lease.waitedMs, 400, 'the wait runs from the request to the grant')
      assert.deepEqual(granted[1]?.lease.active, { owner: 1, host: 1 })
    })

    test('a request for several sessions takes all of them at once or none, and is never overtaken forever by requests for one', async () => {
      const budget = new SessionBudget({ perOwner: 4, host: 3 })
      const granted: Granted[] = []
      const ask = asker(budget, granted)
      void ask('holds two', 'agent-1', 2)
      void ask('needs three', 'agent-2', 3)
      void ask('needs one', 'agent-3', 1)
      await settle()
      assert.deepEqual(holders(granted), ['holds two'], 'one session is free, but the three-session request takes none of it and keeps it from the one after')
      assert.deepEqual(budget.snapshot().host, 2, 'no partial capacity is held while it waits')
      release(granted, 'holds two')
      await settle()
      assert.deepEqual(holders(granted), ['holds two', 'needs three'], 'it took all three at once')
      release(granted, 'needs three')
      await settle()
      assert.deepEqual(holders(granted), ['holds two', 'needs three', 'needs one'])
    })

    test("an owner at its own limit waits without keeping another owner's request waiting, and keeps its place among its own", async () => {
      const budget = new SessionBudget({ perOwner: 2, host: 4 })
      const granted: Granted[] = []
      const ask = asker(budget, granted)
      void ask('a1', 'agent-a', 2)
      void ask('a2', 'agent-a', 1)
      void ask('b1', 'agent-b', 2)
      void ask('a3', 'agent-a', 1)
      await settle()
      assert.deepEqual(holders(granted), ['a1', 'b1'], 'agent-b is served while agent-a waits on its own limit')
      release(granted, 'a1')
      await settle()
      assert.deepEqual(holders(granted), ['a1', 'b1', 'a2', 'a3'], "agent-a's waiters are served in the order they asked")
      const { host, owners } = budget.snapshot()
      assert.equal(host, 4)
      assert.deepEqual([...owners].sort(), [
        ['agent-a', 2],
        ['agent-b', 2],
      ])
    })

    test('a request no limit could grant is refused at once and holds nothing', async () => {
      const budget = new SessionBudget({ perOwner: 2, host: 3 })
      const grant = await budget.reserve({ owner: 'agent-1', count: 3, holder: 'four apps', waitMs: 1000 }, never)
      assert.equal(grant.ok, false)
      assert.equal(grant.ok ? '' : grant.reason, 'too_many')
      assert.equal(budget.snapshot().waiting, 0)
      const refusal = sessionRefusal(grant.ok ? assert.fail('refused') : grant, { owner: 'agent-1', count: 3, holder: 'four apps', waitMs: 1000 }, budget.limits)
      assert.equal(refusal.class, 'setup_failed')
      assert.match(refusal.message, /^Not run: the test needs 3 sessions at once, more than the limit of 2 for each owner, so it could never start\.$/)
    })

    test('a wait is finite: a request that gives up holds nothing, and the requests behind it are served', async () => {
      const budget = new SessionBudget({ perOwner: 3, host: 3 })
      const granted: Granted[] = []
      const ask = asker(budget, granted)
      void ask('holds two', 'agent-1', 2)
      const waiting = ask('needs two', 'agent-2', 2, { waitMs: 50 })
      void ask('needs one', 'agent-3', 1)
      await settle()
      assert.deepEqual(holders(granted), ['holds two'], 'the waiting request keeps the free session for itself')
      const gaveUp = await waiting
      assert.equal(gaveUp.ok, false)
      assert.equal(gaveUp.ok ? '' : gaveUp.reason, 'timed_out')
      assert.ok(!gaveUp.ok && gaveUp.waitedMs >= 40, 'it waited about its whole time')
      await settle()
      assert.deepEqual(holders(granted), ['holds two', 'needs one'], 'once it left, the one behind it got the free session')
      assert.equal(budget.snapshot().host, 3)
      const refusal = sessionRefusal(gaveUp.ok ? assert.fail('refused') : gaveUp, { owner: 'agent-2', count: 2, holder: 'needs two', waitMs: 50 }, budget.limits)
      assert.match(refusal.message, /^Not run: 2 sessions for "agent-2" did not come free within 50 ms\. When it gave up, "agent-2" held 0 of 3 and the host 2 of 3\.$/)
      assert.equal(refusal.details?.['waitedMs'], gaveUp.ok ? 0 : gaveUp.waitedMs)
    })

    test('cancelling releases queued and acquired reservations alike', async () => {
      const budget = new SessionBudget({ perOwner: 2, host: 2 })
      const granted: Granted[] = []
      const ask = asker(budget, granted)
      const stop = Promise.withResolvers<void>()
      void ask('running', 'agent-1', 2, { stopped: stop.promise })
      const queued = ask('queued', 'agent-1', 1, { stopped: stop.promise })
      await settle()
      assert.deepEqual(budget.snapshot().waiting, 1)
      stop.resolve()
      const withdrawn = await queued
      assert.equal(withdrawn.ok ? '' : withdrawn.reason, 'stopped')
      assert.equal(budget.snapshot().waiting, 0, 'the queued request left')
      release(granted, 'running')
      release(granted, 'running')
      assert.deepEqual(budget.snapshot(), { host: 0, owners: new Map(), waiting: 0 }, 'released once, however often it is asked')
      const again = await budget.reserve({ owner: 'agent-2', count: 2, holder: 'next run', waitMs: 10 }, never)
      assert.equal(again.ok, true, 'the whole budget is free for the next run')
    })

    test('two owners drawing at once from one host budget never hold more than it allows, and both get through', async () => {
      const budget = new SessionBudget({ perOwner: 3, host: 4 })
      let active = 0
      let most = 0
      const ownerActive = new Map<string, number>()
      const ownerMost = new Map<string, number>()
      const work = async (owner: string, index: number): Promise<string> => {
        const count = 1 + (index % 2)
        const grant = await budget.reserve({ owner, count, holder: `${owner}-${index}`, waitMs: 10_000 }, never)
        assert.ok(grant.ok, `${owner}-${index} got its sessions`)
        active += count
        ownerActive.set(owner, (ownerActive.get(owner) ?? 0) + count)
        most = Math.max(most, active)
        ownerMost.set(owner, Math.max(ownerMost.get(owner) ?? 0, ownerActive.get(owner) ?? 0))
        await sleep(1 + ((index * 7) % 5))
        active -= count
        ownerActive.set(owner, (ownerActive.get(owner) ?? 0) - count)
        grant.lease.release()
        return owner
      }
      const done = await Promise.all(Array.from({ length: 40 }, (_, index) => work(index % 3 === 0 ? 'agent-b' : 'agent-a', index)))
      assert.equal(done.filter((owner) => owner === 'agent-b').length, 14, 'every request of the smaller owner was served')
      assert.ok(most <= 4, `the host held ${most} sessions at once, at most 4`)
      for (const [owner, peak] of ownerMost) assert.ok(peak <= 3, `${owner} held ${peak} sessions at once, at most 3`)
      assert.ok(budget.peak().host <= 4 && budget.peak().host >= 3, 'the budget saw the host near its limit')
      assert.deepEqual(budget.snapshot(), { host: 0, owners: new Map(), waiting: 0 })
    })

    test('a limit that is not a whole number from 1 is refused when the budget is made', () => {
      assert.throws(() => new SessionBudget({ perOwner: 0, host: 4 }), /The session limit perOwner must be a whole number from 1, received 0\./)
      assert.throws(() => new SessionBudget({ perOwner: 2, host: 1.5 }), /The session limit host must be a whole number from 1, received 1\.5\./)
    })
  })

  describe('the sessions option', () => {
    test('names an owner and a budget, and may give a wait', () => {
      const budget = new SessionBudget({ perOwner: 1, host: 1 })
      assert.equal(sessionOptionsProblem(undefined), undefined)
      assert.equal(sessionOptionsProblem({ owner: 'agent-1', budget, waitMs: 500 }), undefined)
      assert.equal(sessionOptionsProblem({ owner: 'agent-1', budget: { perOwner: 1, host: 1 } })?.message, 'sessions.budget: expected a SessionBudget, received object')
      const several = sessionOptionsProblem({ owner: '', budget, waitMs: 0, limit: 2 })
      assert.equal(several?.class, 'usage')
      assert.match(several?.message ?? '', /^The sessions option has 3 problems:\n {2}sessions\.limit: unknown key\n {2}sessions\.owner: expected the owner's name/)
      assert.match(several?.message ?? '', /sessions\.waitMs: expected a whole number of milliseconds from 1 to 2147483647, received 0/)
      assert.match(sessionOptionsProblem({ owner: 'two\nlines', budget })?.message ?? '', /^sessions\.owner: /)
    })
  })

  describe('who held the sessions a request waited for', () => {
    test("a request held back by its own owner's limit names that owner's holders, and its refusal says what it waited for", async () => {
      const budget = new SessionBudget({ perOwner: 1, host: 3 })
      const granted: Granted[] = []
      const ask = asker(budget, granted)
      void ask('agent-1 first', 'agent-1', 1)
      void ask('agent-2 first', 'agent-2', 1)
      const waiting = ask('agent-1 second', 'agent-1', 1, { waitMs: 40 })
      const refused = await waiting
      assert.ok(!refused.ok)
      assert.deepEqual(refused.heldBy, ['agent-1 first'], "only the owner's own holder kept it waiting")
      const failure = sessionRefusal(refused, { owner: 'agent-1', count: 1, holder: 'agent-1 second', waitMs: 40 }, budget.limits)
      assert.equal(failure.details?.['waitedFor'], '1 session of agent-1')
      assert.equal(failure.details?.['heldBy'], 'agent-1 first')
      assert.match(failure.message, /^Not run: 1 session for "agent-1" did not come free within 40 ms\./, 'the message reads as before')
    })

    test("a request held back by the host's limit names only its own owner's holders, and counts other owners' sessions without naming them", async () => {
      const budget = new SessionBudget({ perOwner: 3, host: 3 })
      const granted: Granted[] = []
      const ask = asker(budget, granted)
      void ask('own holder', 'agent-1', 1)
      void ask('other holder', 'agent-2', 2)
      const refused = await ask('waiter', 'agent-1', 1, { waitMs: 30 })
      assert.ok(!refused.ok)
      assert.deepEqual([refused.heldBy, refused.heldByOthers], [['own holder'], 2])
      const failure = sessionRefusal(refused, { owner: 'agent-1', count: 1, holder: 'waiter', waitMs: 30 }, budget.limits)
      assert.equal(failure.details?.['heldBy'], 'own holder')
      assert.equal(failure.details?.['heldByOthers'], 2)
      assert.ok(!JSON.stringify(failure).includes('other holder'), "another owner's test is never named")
      release(granted, 'own holder')
      const after = await ask('waiter again', 'agent-1', 2, { waitMs: 30 })
      assert.ok(!after.ok)
      assert.deepEqual([after.heldBy, after.heldByOthers], [[], 2], 'a holder that gave its sessions back is no longer named')
    })

    test('a request no limit could grant names no holder', async () => {
      const budget = new SessionBudget({ perOwner: 1, host: 1 })
      const refused = await budget.reserve({ owner: 'agent-1', count: 2, holder: 'two apps', waitMs: 10 }, never)
      assert.ok(!refused.ok)
      assert.deepEqual([refused.reason, refused.heldBy], ['too_many', []])
    })
  })

  describe('two runs of one owner on one budget', () => {
    test("a refusal names only its own run's holders, and counts the other run's sessions without naming them", async () => {
      const budget = new SessionBudget({ perOwner: 2, host: 2 })
      const first = await budget.reserve({ owner: 'agent-1', count: 1, holder: 'run one > holds', waitMs: 1000, scope: 'run-1' }, never)
      const second = await budget.reserve({ owner: 'agent-1', count: 1, holder: 'run two > holds', waitMs: 1000, scope: 'run-2' }, never)
      assert.ok(first.ok && second.ok)
      const refused = await budget.reserve({ owner: 'agent-1', count: 1, holder: 'run one > waits', waitMs: 30, scope: 'run-1' }, never)
      assert.ok(!refused.ok)
      assert.deepEqual([refused.heldBy, refused.heldByOthers], [['run one > holds'], 1])
      const failure = sessionRefusal(refused, { owner: 'agent-1', count: 1, holder: 'run one > waits', waitMs: 30, scope: 'run-1' }, budget.limits)
      assert.ok(!JSON.stringify(failure).includes('run two'), "the other run's test is never named, though its owner is the same")
    })
  })
})

// One line of test code run on a page a run kept open, and on a page the caller owns, on the fake browser. Real Chrome
// proves the same in tests/integration/held-page.test.ts.
describe('runLine', () => {
  const config = `import { chromium, defineConfig, env } from '@rehearsal-labs/retest'
export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173' }) },
  secrets: { password: env('RETEST_UNIT_LINE_PASSWORD') },
})
`

  const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('saves a draft', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill('Draft')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})
`

  const password = 'line-secret-value-7781'

  type Held = { held: HeldPage; page: FakePage; browser: FakeBrowser }

  async function heldPage(extra: Partial<RunOptions> & { fake?: FakeOptions; configSource?: string } = {}): Promise<Held> {
    const { fake, configSource = config, ...rest } = extra
    const root = tempProject({ [configFileName]: configSource, 'tests/line.retest.ts': tests })
    const loaded = await loadConfig(join(root, configFileName))
    assert.ok(loaded.ok, loaded.ok ? '' : loaded.failure.message)
    const secrets = resolveSecrets(loaded.config, { RETEST_UNIT_LINE_PASSWORD: password })
    assert.ok(secrets.ok)
    const { launch, browsers } = fakeLauncher(fake)
    const run: KeptRun = await runFilesWith(
      {
        files: ['tests/line.retest.ts'],
        rootDir: root,
        apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets },
        timeouts: quickTimeouts,
        outputDir: newRunFolder(),
        headless: true,
        workers: 1,
        signal: new AbortController().signal,
        lastRunFile: false,
        ...rest,
        keep: 'on-failure',
      },
      [],
      launch,
    )
    assert.ok(run.held !== undefined, run.notHeld)
    const [browser] = browsers
    const page = browser?.pages[0]
    assert.ok(browser !== undefined && page !== undefined)
    return { held: run.held, page, browser }
  }

  describe('one line of test code on a held page', () => {
    test('a line that clicks acts on the page the failed test left, and says what it did', async (t) => {
      const { held, page } = await heldPage()
      t.after(() => held.release())
      const clicks = page.clicks
      const answer = await runLine(held, "await page.getByTestId('save-task').click()")
      assert.equal(answer.status, 'passed', JSON.stringify(answer.failure))
      assert.equal(answer.failure, undefined, 'one line that only clicks is not failed for making no check')
      assert.equal(page.clicks, clicks + 1)
      assert.deepEqual(answer.steps.map((step) => [step.type, step.type === 'action.completed' ? step.command : '']), [['action.completed', 'click']])
      const [step] = answer.steps
      assert.ok(step?.type === 'action.completed')
      assert.deepEqual([step.locator, step.session, step.origin], [{ by: 'testId', value: 'save-task' }, 'web', 'parent'])
    })

    test('a line that checks is judged by the runner on a look it served', async (t) => {
      const { held } = await heldPage()
      t.after(() => held.release())
      const passed = await runLine(held, "await expect(page.getByTestId('saved-task')).toHaveText('Draft')")
      assert.equal(passed.status, 'passed', JSON.stringify(passed.failure))
      const [check] = passed.steps
      assert.ok(check?.type === 'assertion.passed')
      assert.equal(check.judgedBy, 'parent')
      assert.ok(passed.looks.some((look) => look.observationId === check.observationId), 'the look it rested on is in the answer')

      const failed = await runLine(held, "await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')")
      assert.equal(failed.status, 'failed')
      assert.equal(failed.failure?.class, 'check_failed')
      assert.deepEqual(failed.steps.map((step) => step.type), ['assertion.failed'])
    })

    test('binds the page under its app name as well as page', async (t) => {
      const { held } = await heldPage()
      t.after(() => held.release())
      const answer = await runLine(held, "await expect(web.getByTestId('save-task')).toBeVisible()")
      assert.equal(answer.status, 'passed', JSON.stringify(answer.failure))
    })

    test('a line that forgets its await fails, as in a test', async (t) => {
      const { held } = await heldPage()
      t.after(() => held.release())
      const answer = await runLine(held, "page.getByTestId('save-task').click()")
      assert.equal(answer.status, 'failed')
      assert.equal(answer.failure?.class, 'not_awaited')
    })

    test('a line that sends two commands at once fails, as in a test', async (t) => {
      const { held } = await heldPage()
      t.after(() => held.release())
      const answer = await runLine(held, "await Promise.all([page.getByTestId('save-task').click(), page.getByTestId('save-task').click()])")
      assert.equal(answer.status, 'failed')
      assert.equal(answer.failure?.class, 'concurrent_commands')
    })

    test('a secret is typed by name, and its value reaches neither the line nor its answer', async (t) => {
      const { held, page } = await heldPage()
      t.after(() => held.release())
      // The variable the secret is read from is in the runner's own environment, which the line's process never gets.
      process.env['RETEST_UNIT_LINE_PASSWORD'] = password
      t.after(() => delete process.env['RETEST_UNIT_LINE_PASSWORD'])
      const answer = await runLine(held, "await page.getByTestId('task-title').fill(secret('password')); console.log(String(process.env.RETEST_UNIT_LINE_PASSWORD))")
      assert.equal(answer.status, 'passed', JSON.stringify(answer.failure))
      assert.deepEqual([page.typed.at(-1)?.value, page.typed.at(-1)?.secret], [password, 'password'])
      const [fill] = answer.steps
      assert.ok(fill?.type === 'action.completed')
      assert.equal(fill.secret, 'password')
      assert.equal(answer.output.trim(), 'undefined', 'the line’s process never sees the variable the secret is read from')
      assert.equal(JSON.stringify(answer).includes(password), false)
    })

    test('refuses a second line on the page while one runs', async (t) => {
      // Once the page is held, a click's answer waits until the test lets it go.
      const gate: { holding: boolean; release?: () => void } = { holding: false }
      const holdAnswer = (command: { kind: string }): Promise<void> => (gate.holding && command.kind === 'click' ? new Promise<void>((resolve) => void (gate.release = resolve)) : Promise.resolve())
      const held = await heldPage({ fake: { holdAnswer } })
      t.after(() => held.held.release())
      gate.holding = true
      const first = runLine(held.held, "await page.getByTestId('save-task').click()")
      while (gate.release === undefined) await new Promise((resolve) => setTimeout(resolve, 10))
      const second = await runLine(held.held, "await expect(page.getByTestId('save-task')).toBeVisible()")
      assert.equal(second.status, 'failed')
      assert.equal(second.failure?.class, 'concurrent_commands')
      assert.deepEqual(second.steps, [], 'nothing reached the page')
      gate.release()
      assert.equal((await first).status, 'passed')
    })

    test('a line sees no variable of an earlier line', async (t) => {
      const { held } = await heldPage()
      t.after(() => held.release())
      assert.equal((await runLine(held, 'const kept = 1; expect(kept).toBe(1)')).status, 'passed')
      const later = await runLine(held, 'expect(kept).toBe(1)')
      assert.equal(later.status, 'failed')
      assert.match(later.failure?.message ?? '', /kept is not defined/)
    })

    test('a line that never returns is stopped at the test’s time limit, and the page takes the next line', async (t) => {
      const { held } = await heldPage({ timeouts: { ...quickTimeouts, test: 1500 } })
      t.after(() => held.release())
      const stuck = await runLine(held, 'await new Promise(() => undefined)')
      assert.equal(stuck.status, 'failed')
      assert.equal(stuck.failure?.class, 'timeout')
      assert.equal((await runLine(held, "await expect(page.getByTestId('save-task')).toBeVisible()")).status, 'passed')
    })

    test('the line’s process starts with the test’s environment, never the runner’s', async (t) => {
      const { held } = await heldPage({ testEnvironment: { LINE_SEES: 'the test environment' } })
      t.after(() => held.release())
      const answer = await runLine(held, 'console.log(process.env.LINE_SEES, JSON.stringify(process.env.PATH ?? null))')
      assert.equal(answer.status, 'passed', JSON.stringify(answer.failure))
      // Windows gives every process a PATH; Retest gives it empty there, never the runner's (testFileEnvironment).
      assert.equal(answer.output.trim(), `the test environment ${process.platform === 'win32' ? '""' : 'null'}`)
    })

    test('a stop that comes while the line’s process is still starting stops the line, which never reaches the page', async (t) => {
      const { held } = await heldPage()
      t.after(() => held.release())
      const stop = new AbortController()
      const started = performance.now()
      const pending = runLine(held, "await new Promise((resolve) => setTimeout(resolve, 5000)); await page.getByTestId('save-task').click()", { signal: stop.signal })
      // Aborted before the process has loaded the line: the process is only being started.
      stop.abort()
      const stopped = await pending
      assert.deepEqual([stopped.status, stopped.failure?.class, stopped.steps], ['failed', 'interrupted', []])
      assert.ok(performance.now() - started < 4000, 'the line was stopped, not waited for')
    })

    test('no line runs on a released page or one whose browser was lost', async () => {
      const released = await heldPage()
      await released.held.release()
      assert.equal((await runLine(released.held, "await page.getByTestId('save-task').click()")).failure?.class, 'usage')
      const lost = await heldPage()
      lost.browser.disconnect('The browser process exited.')
      const answer = await runLine(lost.held, "await page.getByTestId('save-task').click()")
      assert.equal(answer.failure?.class, 'session_lost')
      await lost.held.release()
    })
  })

  // C-004: a config that reads test ids from data-test, on a fake page whose driver finds by every locator form, as the
  // Playwright driver's does.
  const testIdConfig = config.replace('apps: { web:', "testIdAttribute: 'data-test',\n  apps: { web:")
  const findsEveryForm: FakeOptions = { capabilities: declareDriver({ driver: 'playwright', drives: 'chromium', who: 'The fake browser' }, [...fakeBrowserCapabilities, 'locatorForms']) }

  function clickedLocators(browser: FakeBrowser): unknown[] {
    return browser.commands.filter((command) => command.kind === 'click').map((command) => ('locator' in command ? command.locator : undefined))
  }

  describe("the config's test id attribute in a line (C-004)", () => {
    test('a line on a held page reads test ids from the attribute of the config of the run that kept it', async (t) => {
      const { held, browser } = await heldPage({ configSource: testIdConfig, fake: findsEveryForm })
      t.after(() => held.release())
      assert.equal(held.testIdAttribute, 'data-test')
      const before = clickedLocators(browser).length
      const answer = await runLine(held, "await page.getByTestId('save-task').click()")
      assert.equal(answer.status, 'passed', JSON.stringify(answer.failure))
      assert.deepEqual(clickedLocators(browser).slice(before), [{ by: 'testId', value: 'save-task', attribute: 'data-test' }])
      const [step] = answer.steps
      assert.ok(step?.type === 'action.completed')
      assert.deepEqual(step.locator, { by: 'testId', value: 'save-task' }, "the line's record keeps the locator as the line wrote it")
    })

    test('a line on a page the caller owns reads test ids from the attribute of the config it is given, and data-testid with none', async () => {
      const root = tempProject({ [configFileName]: testIdConfig, 'tests/line.retest.ts': tests })
      const loaded = await loadConfig(join(root, configFileName))
      assert.ok(loaded.ok, loaded.ok ? '' : loaded.failure.message)
      const secrets = resolveSecrets(loaded.config, { RETEST_UNIT_LINE_PASSWORD: password })
      assert.ok(secrets.ok)
      const { launch, browsers } = fakeLauncher(findsEveryForm)
      const browser = await launch({ executablePath: '/fake/chromium', logFile: join(newRunFolder(), 'browser.log'), headless: true }, 1000)
      const page = await browser.newPage({ baseUrl: 'http://127.0.0.1:4173' }, 1000)
      const configured = await runLine({ page, app: 'web', timeouts: quickTimeouts, apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets } }, "await page.getByTestId('save-task').click()")
      assert.equal(configured.status, 'passed', JSON.stringify(configured.failure))
      const bare = await runLine({ page, app: 'web', timeouts: quickTimeouts }, "await page.getByTestId('save-task').click()")
      assert.equal(bare.status, 'passed', JSON.stringify(bare.failure))
      const [fake] = browsers
      assert.ok(fake !== undefined)
      assert.deepEqual(clickedLocators(fake), [{ by: 'testId', value: 'save-task', attribute: 'data-test' }, { by: 'testId', value: 'save-task' }])
      await browser.close(1000)
    })
  })

  describe('one line of test code on a page the caller owns', () => {
    test('runs on the page under the name it is given', async () => {
      const { launch } = fakeLauncher()
      const browser = await launch({ executablePath: '/fake/chromium', logFile: join(newRunFolder(), 'browser.log'), headless: true }, 1000)
      const page = await browser.newPage({ baseUrl: 'http://127.0.0.1:4173' }, 1000)
      const answer = await runLine({ page, app: 'shop', timeouts: quickTimeouts }, "await shop.goto('/tasks'); await expect(page).toHaveURL('http://127.0.0.1:4173/tasks')")
      assert.equal(answer.status, 'passed', JSON.stringify(answer.failure))
      assert.deepEqual(answer.steps.map((step) => step.type), ['action.completed', 'assertion.passed'])
      const refused = await runLine({ page, app: 'shop', timeouts: quickTimeouts }, "await shop.getByTestId('task-title').fill(secret('password'))")
      assert.equal(refused.status, 'failed', 'a page with no config types no secret')
      await browser.close(1000)
    })

    test('names a check that passed on a locator nothing matched, judged against every line that shared the record of what was found', async () => {
      const { launch, browsers } = fakeLauncher()
      const browser = await launch({ executablePath: '/fake/chromium', logFile: join(newRunFolder(), 'browser.log'), headless: true }, 1000)
      const page = await browser.newPage({ baseUrl: 'http://127.0.0.1:4173' }, 1000)
      const fake = browsers[0]?.pages[0]
      assert.ok(fake !== undefined)
      const matched = new MatchedLocators()
      const seen = await runLine({ page, timeouts: quickTimeouts, matched }, "await expect(page.getByTestId('remember-me')).toBeVisible()")
      assert.equal(seen.neverMatched, undefined)
      fake.checkboxes.delete('remember-me')
      const gone = "await expect(page.getByTestId('remember-me')).toBeHidden()"
      const shared = await runLine({ page, timeouts: quickTimeouts, matched }, gone)
      assert.equal(shared.status, 'passed', JSON.stringify(shared.failure))
      assert.equal(shared.neverMatched, undefined, 'an earlier line that shared the record found it')
      const alone = await runLine({ page, timeouts: quickTimeouts }, gone)
      assert.equal(alone.status, 'passed', 'a line still passes on a locator that matched nothing')
      assert.deepEqual(alone.neverMatched, ["getByTestId('remember-me')"], 'a line with a record of its own found nothing')
      await browser.close(1000)
    })
  })
})

describe('a proxy for each target and credentials', () => {
  const config = `import { app, chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({
  apps: {
    web: app({
      baseUrl: 'http://127.0.0.1:4173',
      targets: {
        proxied: chromium({ executablePath: '/fake/chromium', proxy: { server: 'http://127.0.0.1:8080', bypass: ['<-loopback>', '*.internal'] } }),
        direct: chromium({ executablePath: '/fake/chromium' }),
      },
    }),
    admin: chromium({ baseUrl: 'http://127.0.0.1:4174', executablePath: '/fake/chromium', proxy: { server: 'socks5://127.0.0.1:1080' } }),
  },
  defaultApp: 'web',
})
`

  const tests = `import { expect, test } from '@rehearsal-labs/retest'
test('opens both', { apps: ['web', 'admin'] }, async ({ web, admin }) => {
  await web.goto('/')
  await admin.goto('/')
  expect(true).toBe(true)
})
`

  describe('a proxy for each target', async () => {
    const record = await runProject(tempProject({ 'retest.config.ts': config, 'tests/proxy.retest.ts': tests }), { files: ['tests/proxy.retest.ts'], strict: false })
    const pages = record.browsers.flatMap((browser) => browser.pages)

    test("each app's page gets a browser context with its own target's proxy, and none without one; one browser serves them all", () => {
      assert.equal(record.result.exitCode, 0)
      assert.equal(record.browsers.length, 1, 'targets that differ only by proxy share one browser')
      assert.deepEqual(
        pages.map((page) => [page.baseUrl, page.options.proxy]),
        [
          ['http://127.0.0.1:4173', { server: 'http://127.0.0.1:8080', bypass: ['<-loopback>', '*.internal'] }],
          ['http://127.0.0.1:4174', { server: 'socks5://127.0.0.1:1080', bypass: [] }],
          ['http://127.0.0.1:4173', undefined],
          ['http://127.0.0.1:4174', { server: 'socks5://127.0.0.1:1080', bypass: [] }],
        ],
      )
    })

    test('browser.started records each app target with its server and bypass list', () => {
      assert.deepEqual(
        eventsOfType(record.events, 'browser.started').map((event) => [event.app, event.target]),
        [
          ['web', { name: 'proxied', proxy: { server: 'http://127.0.0.1:8080', bypass: ['<-loopback>', '*.internal'] } }],
          ['admin', { name: 'chromium', proxy: { server: 'socks5://127.0.0.1:1080' } }],
          ['web', { name: 'direct' }],
        ],
      )
      const servers = record.result.browsers?.map((browser) => browser.target?.proxy?.server)
      assert.deepEqual(servers, ['socks5://127.0.0.1:1080', undefined, 'http://127.0.0.1:8080'], 'the result lists them by app, then target')
      assert.deepEqual(rebuildResult(record.events).browsers, record.result.browsers, 'and so does the result rebuilt from the events')
    })
  })

  describe('a proxy address that holds credentials', () => {
    test('is never recorded with them, even from a config built without validation', async () => {
      const folder = newRunFolder()
      const { launch, browsers } = fakeLauncher()
      const proxy = { server: 'http://ada:hunter2-7391@127.0.0.1:8080', bypass: [] }
      const target = { name: 'chromium', browser: 'chromium', executablePath: '/fake/chromium', headless: true, proxy } as const
      const loaded: LoadedConfig = {
        file: '/work/retest.config.ts',
        apps: new Map([['web', { name: 'web', baseUrl: 'http://127.0.0.1:4173', targets: new Map([['chromium', target]]) }]]),
        defaultApp: 'web',
        runs: [],
        secrets: new Map(),
        timeouts: {},
      }
      const root = tempProject({ 'tests/a.retest.ts': "import { expect, test } from '@rehearsal-labs/retest'\ntest('runs', () => expect(1).toBe(1))\n" })
      const result = await runFilesWith(
        { files: ['tests/a.retest.ts'], rootDir: root, apps: { kind: 'config', config: loaded, secrets: new Map() }, timeouts: quickTimeouts, outputDir: folder, headless: true, signal: new AbortController().signal, strict: false },
        [],
        launch,
      )
      const { lines } = readEvents(folder)
      assert.equal(result.exitCode, 0)
      assert.equal(browsers[0]?.pages[0]?.options.proxy?.server, proxy.server, 'the browser context is given the address it was configured with')
      assert.equal(result.browsers?.[0]?.target?.proxy?.server, 'http://127.0.0.1:8080/')
      assert.ok(!lines.some((line) => line.includes('hunter2-7391') || line.includes('ada:')))
    })
  })
})

// A long run's parent keeps, for each test that has finished, what the result says of it and little more: its memory,
// after a full collection, does not grow with every event of every test. All four built-in reporters (human, jsonl,
// agent, html) run together on the same fake-browser run of many short tests; a reporter that keeps every event of
// every test adds ~20 KB per test, pushing the combined slope well past `allowedPerTest`.
describe('a long run keeps little in memory for each test that finished', () => {
  const files = 12
  const perFile = 50
  const total = files * perFile
  const warm = 100
  const step = 50
  const allowedPerTest = 6 * 1024
  const discard: Writer = { write: () => true }

  let gc: unknown
  function collectedHeap(): number {
    if (gc === undefined) {
      setFlagsFromString('--expose-gc')
      gc = runInNewContext('gc')
    }
    if (typeof gc !== 'function') throw new Error('No collector: v8 would not expose gc.')
    gc()
    gc()
    return process.memoryUsage().heapUsed
  }

  function heapReader(browsers: readonly FakeBrowser[], last: number): Reporter & { readings: Map<number, number> } {
    const readings = new Map<number, number>()
    let finished = 0
    return {
      name: 'heap',
      readings,
      onEvent(event: RetestEvent) {
        if (event.type !== 'test.finished') return
        finished += 1
        if (finished < warm || finished > last || finished % step !== 0) return
        for (const browser of browsers) {
          browser.pages.length = 0
          browser.commands.length = 0
          browser.pageBudgets.length = 0
        }
        readings.set(finished, collectedHeap())
      },
      onRunEnd() {},
    }
  }

  function project(): string {
    const config = `import { chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }) },
})
`
    const sources: Record<string, string> = { [configFileName]: config }
    for (let file = 1; file <= files; file += 1) {
      const tests: string[] = []
      for (let index = 1; index <= perFile; index += 1) {
        const text = `Release checklist ${file}-${index}`
        tests.push(`test('saves task ${index}', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill('${text}')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('${text}')
})`)
      }
      sources[`tests/bench-${file}.retest.ts`] = `import { expect, test } from '@rehearsal-labs/retest'\n\n${tests.join('\n\n')}\n`
    }
    return tempProject(sources)
  }

  function slope(points: readonly (readonly [number, number])[]): number {
    const mean = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length
    const meanX = mean(points.map(([x]) => x))
    const meanY = mean(points.map(([, y]) => y))
    const covariance = points.reduce((sum, [x, y]) => sum + (x - meanX) * (y - meanY), 0)
    const variance = points.reduce((sum, [x]) => sum + (x - meanX) ** 2, 0)
    return covariance / variance
  }

  test('with all built-in reporters (human, jsonl, agent, html)', { timeout: 120_000 }, async (t) => {
    const root = project()
    const loaded = await loadConfig(join(root, configFileName))
    assert.ok(loaded.ok, `the config loads: ${loaded.ok ? '' : loaded.failure.message}`)
    const folder = newRunFolder()
    const { launch, browsers } = fakeLauncher()
    const reader = heapReader(browsers, total)
    const human = createHumanReporter({ stdout: discard, stderr: discard, color: false, runFolder: folder })
    const result = await runFilesWith(
      {
        files: Array.from({ length: files }, (_, index) => `tests/bench-${index + 1}.retest.ts`),
        rootDir: root,
        apps: { kind: 'config', config: loaded.config, secrets: new Map() },
        timeouts: quickTimeouts,
        outputDir: folder,
        headless: true,
        workers: 4,
        signal: new AbortController().signal,
      },
      [
        createHtmlReporter({ terminal: human, stdout: discard, runFolder: folder, directory: folder }),
        createJsonlReporter({ stdout: discard }),
        createAgentReporter({ stdout: discard, runFolder: folder }),
        reader,
      ],
      launch,
    )
    assert.equal(result.exitCode, 0, JSON.stringify(result.failure ?? result.counts))
    assert.equal(result.counts.passed, total)
    assert.equal(reader.readings.size, (total - warm) / step + 1, 'the heap was read at every point')
    const readings = [...reader.readings]
    const perTest = slope(readings)
    const summary = readings.map(([finished, heap]) => `${finished}: ${(heap / 1e6).toFixed(1)} MB`).join(', ')
    t.diagnostic(`gained ${Math.round(perTest)} bytes per test; ${summary}`)
    assert.ok(perTest < allowedPerTest, `the heap gained ${Math.round(perTest)} bytes per test after a full collection, more than the ${allowedPerTest} a result needs; ${summary}`)
  })
})
