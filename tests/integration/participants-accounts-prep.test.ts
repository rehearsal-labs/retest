import type { TestContext } from 'node:test'
import type { ExecutionRecord } from '../../src/protocol/execution.ts'
import type { FinishedRun, HostRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { testId } from '../../src/protocol/run-folder.ts'
import { browserPath, openApp } from './browser-harness.ts'
import { browserVersion, budgets, configSource, eventsOf, filesHolding, hostScript, runHost, runProject, secondBrowserPath, testNamed, writeProject } from './cli-harness.ts'
import { attemptEvents, holders, TASK_APP_PASSWORD } from './participants-harness.ts'

// Execution identity (bundle, config, and frozen requirement fingerprints across builds and judge revisions)
// and trusted-host preparation/cleanup callbacks on real Chrome.

const fakeJudge = fileURLToPath(new URL('../support/fake-evaluator.ts', import.meta.url))
const fakeJudgeUrl = new URL('../support/fake-evaluator.ts', import.meta.url).href

const identityFile = 'tests/saves.retest.ts'
const identityTestName = 'saves a task'

const identityTests = `import { expect, test } from '@rehearsal-labs/retest'
import { taskTitle } from './helpers/titles.ts'

test('${identityTestName}', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill(taskTitle)
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toContainText('Release')
})
`

function identityConfig(url: string, target: string, options: string, settings = ''): string {
  return configSource(`{
  apps: { web: ${target}({ baseUrl: ${JSON.stringify(url)}${settings} }) },
  evaluation: { judges: { fake: { adapter: ${JSON.stringify(fakeJudge)}, options: ${options}, accepts: ['text', 'images'] } } },
}`)
}

function executionOf(run: FinishedRun): ExecutionRecord {
  const result = testNamed(run, identityTestName)
  const started = eventsOf(run.events, 'test.started').find((event) => event.attemptId === result.attemptId)
  assert.ok(started?.execution !== undefined, 'test.started in events.jsonl carries the execution record')
  assert.deepEqual(result.execution, started.execution, 'result.json carries the same record')
  return started.execution
}

async function cliRun(t: TestContext, root: string, timeouts = budgets(), env: Readonly<Record<string, string>> = {}): Promise<FinishedRun> {
  const run = await runProject(t, root, { timeouts, env })
  assert.equal(run.exit.code, 0, run.stderr)
  return run
}

test('the bundle and configuration fingerprints change with a helper, a budget or a target, and not with an unrelated file or a judge the test never uses', async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': identityConfig(app.url, 'chrome', `{ tag: 'first' }`),
    [identityFile]: identityTests,
    'tests/helpers/titles.ts': `export const taskTitle = 'Release checklist'\n`,
    'tests/helpers/unrelated.ts': `export const other = 'never imported'\n`,
  })
  const first = executionOf(await cliRun(t, root))
  assert.deepEqual(first.bundle?.modules.map((module) => module.path), ['tests/helpers/titles.ts', identityFile], 'the test file and the helper it imports, nothing else')
  assert.equal(first.sessions[0]?.product, 'Chrome')
  assert.equal(first.sessions[0]?.version, browserVersion(browserPath()), 'the browser as it reported itself')
  assert.equal(first.runtime.node, process.version)
  assert.deepEqual(first.unavailable, ['app-build:web'], 'the command line names no app build, and the record says so')

  writeFileSync(join(root, 'tests/helpers/unrelated.ts'), `export const other = 'changed, and still never imported'\n`)
  const unrelated = executionOf(await cliRun(t, root))
  assert.equal(unrelated.bundle?.sha256, first.bundle?.sha256, 'a file the test never loaded changes nothing')
  assert.equal(unrelated.configuration.sha256, first.configuration.sha256)

  writeFileSync(join(root, 'tests/helpers/titles.ts'), `export const taskTitle = 'Release checklist v2'\n`)
  const helper = executionOf(await cliRun(t, root))
  assert.notEqual(helper.bundle?.sha256, first.bundle?.sha256, 'a changed helper changes the bundle')
  assert.equal(helper.configuration.sha256, first.configuration.sha256, 'and not the configuration')

  const budget = executionOf(await cliRun(t, root, budgets({ assertion: 2500 })))
  assert.notEqual(budget.configuration.sha256, first.configuration.sha256, 'a changed budget changes the configuration')
  assert.equal(budget.bundle?.sha256, helper.bundle?.sha256)

  writeFileSync(join(root, 'retest.config.ts'), identityConfig(app.url, 'chrome', `{ tag: 'second' }`))
  const option = executionOf(await cliRun(t, root))
  assert.equal(option.configuration.sha256, helper.configuration.sha256, 'a judge this test never uses is not part of its configuration')

  writeFileSync(join(root, 'retest.config.ts'), identityConfig(app.url, 'chromium', `{ tag: 'second' }`, `, executablePath: ${JSON.stringify(secondBrowserPath())}`))
  const target = executionOf(await cliRun(t, root, budgets()))
  assert.notEqual(target.configuration.sha256, option.configuration.sha256, 'a changed target changes the configuration')
  assert.equal(target.sessions[0]?.version, browserVersion(secondBrowserPath()))
})

function replayHost(): string {
  const configText = `{
  apps: { web: chrome({ baseUrl: process.env['APP_URL'] ?? '' }) },
  evaluation: { judges: { fake: { adapter: './judges/fake.ts', accepts: ['text', 'images'] } } },
}`
  const options = `appBuilds: { web: process.env['APP_BUILD'] ?? '' },
    requirement: { version: 'saves-v1', ...(process.env['FROZEN'] === undefined ? {} : { checks: JSON.parse(process.env['FROZEN']) }) },
    hostChecks: { ${JSON.stringify(identityFile)}: [{ kind: 'text', id: 'saved-title', text: process.env['CHECK_TEXT'] ?? 'Release checklist' }] },
    hostEvaluations: { ${JSON.stringify(identityFile)}: [{ id: 'saved-reads-well', criteria: { pass: 'The saved task shows its title.' }, evidence: { capture: 'screenshot' } }] },`
  return hostScript({ config: configText, files: [identityFile], options })
}

test('a fixed test passes on a correct app, fails at its intended required check on a broken one and passes after the repair, its identities unchanged and the app build recorded', async (t) => {
  const correct = await openApp(t)
  const broken = await openApp(t, { mode: 'broken' })
  const repaired = await openApp(t)
  const root = await writeProject(t, {
    'package.json': '{ "type": "module" }\n',
    'host.ts': replayHost(),
    'judges/fake.ts': `export { default } from ${JSON.stringify(fakeJudgeUrl)}\n`,
    [identityFile]: identityTests,
    'tests/helpers/titles.ts': `export const taskTitle = 'Release checklist'\n`,
  })
  const host = (env: Record<string, string>): Promise<HostRun> => runHost(t, { cwd: root, command: [process.execPath, '--conditions=retest-source', 'host.ts'], env })

  const first = await host({ APP_URL: correct.url, APP_BUILD: 'build-1-correct' })
  assert.equal(first.exit.code, 0, first.stderr)
  const requirement = eventsOf(first.events, 'run.started')[0]?.options.requirement
  assert.deepEqual(requirement?.checks.map((check) => [check.id, check.kind]), [
    ['saved-reads-well', 'evaluation'],
    ['saved-title', 'page'],
  ])
  const frozen = JSON.stringify(Object.fromEntries((requirement?.checks ?? []).map((check) => [check.id, check.sha256])))

  const defect = await host({ APP_URL: broken.url, APP_BUILD: 'build-2-broken', FROZEN: frozen })
  assert.equal(defect.exit.code, 1, 'a reproduced defect is an ordinary failed test with a nonzero exit')
  const failed = testNamed(defect, identityTestName)
  assert.equal(failed.status, 'failed')
  assert.deepEqual(failed.ending, { kind: 'required_check_failed', checkId: 'saved-title', notRun: ['saved-reads-well'] }, 'it failed at the intended check, and the check after it never ran')
  assert.equal(failed.failure?.details?.['checkId'], 'saved-title')
  assert.deepEqual(failed.hostChecks?.map((check) => [check.check.id, check.status]), [['saved-title', 'failed']])
  assert.deepEqual(failed.evaluations?.map((record) => [record.checkId, record.verdict]), [['saved-reads-well', 'not_run']])
  const shot = failed.evidence[0]
  assert.equal(shot?.sessionId, `${failed.attemptId}:web`, 'the failure screenshot belongs to this attempt and its session')

  const fixed = await host({ APP_URL: repaired.url, APP_BUILD: 'build-3-repaired', FROZEN: frozen })
  assert.equal(fixed.exit.code, 0, fixed.stderr)
  const passed = testNamed(fixed, identityTestName)
  assert.deepEqual(passed.ending, { kind: 'passed' })
  assert.deepEqual(passed.evaluations?.map((record) => [record.checkId, record.verdict]), [['saved-reads-well', 'pass']])

  const records = [testNamed(first, identityTestName), failed, passed].map((result) => result.execution)
  for (const record of records) assert.ok(record !== undefined)
  const [one, two, three] = records
  assert.equal(two?.bundle?.sha256, one?.bundle?.sha256, 'the same test source and helpers')
  assert.equal(three?.bundle?.sha256, one?.bundle?.sha256)
  assert.equal(two?.configuration.sha256, one?.configuration.sha256, 'the same configuration, though the app moved')
  assert.equal(three?.configuration.sha256, one?.configuration.sha256)
  assert.equal(two?.requirement?.sha256, one?.requirement?.sha256, 'the same requirement')
  assert.equal(three?.requirement?.sha256, one?.requirement?.sha256)
  assert.deepEqual(records.map((record) => record?.appBuilds?.['web']), ['build-1-correct', 'build-2-broken', 'build-3-repaired'], 'only the app build changed')

  const weakened = await host({ APP_URL: repaired.url, APP_BUILD: 'build-3-repaired', FROZEN: frozen, CHECK_TEXT: 'Release' })
  assert.equal(weakened.exit.code, 2, 'a changed check under its frozen id is refused')
  assert.match(weakened.returned.failure?.message ?? '', /"saved-title" changed since the requirement "saves-v1" froze it/)
  assert.deepEqual(eventsOf(weakened.events, 'browser.started'), [], 'and nothing started')

  writeFileSync(join(root, 'judges/fake.ts'), `// A new revision of the judge.\nexport { default } from ${JSON.stringify(fakeJudgeUrl)}\n`)
  const newJudge = await host({ APP_URL: repaired.url, APP_BUILD: 'build-3-repaired' })
  assert.equal(newJudge.exit.code, 0, newJudge.stderr)
  const judged = testNamed(newJudge, identityTestName).execution
  assert.notEqual(judged?.configuration.sha256, three?.configuration.sha256, 'an edited judge adapter changes the configuration')
  assert.notEqual(judged?.configuration.settings.evaluation?.judges[0]?.moduleSha256, three?.configuration.settings.evaluation?.judges[0]?.moduleSha256)
  const refused = await host({ APP_URL: repaired.url, APP_BUILD: 'build-3-repaired', FROZEN: frozen })
  assert.equal(refused.exit.code, 2, 'and the AI check it judges is no longer the frozen one')
  assert.match(refused.returned.failure?.message ?? '', /"saved-reads-well" changed since the requirement "saves-v1" froze it/)
})

const preparedFile = 'tests/prepared.retest.ts'
const preparedNames = {
  seeded: 'reads the record the host seeded',
  failed: 'never acts when its preparation fails',
  uncertain: 'never acts when its preparation does not answer',
  cleanup: 'keeps its own failure when the cleanup fails',
  reused: 'finds what an earlier run left in the backend',
}

const preparedSignIn = `  await page.goto('/login')
  await page.getByLabel('User name').fill('member-b')
  await page.getByLabel('Password').fill(secret('password'))
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByTestId('account')).toHaveText('Signed in as member-b')`

const preparedTests = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('${preparedNames.seeded}', async ({ page }) => {
${preparedSignIn}
  await page.goto('/shared/record?reference=' + (process.env.SEEDED_REFERENCE ?? ''))
  await expect(page.getByTestId('record-title-shown')).toHaveText('Seeded report')
  await expect(page.getByTestId('record-owner')).toHaveText('host-fixture')
})

test('${preparedNames.failed}', async ({ page }) => {
  await page.goto('/holders/hold?name=failed-preparation&ms=0')
  await expect(page.getByTestId('held-name')).toHaveText('failed-preparation')
})

test('${preparedNames.uncertain}', async ({ page }) => {
  await page.goto('/holders/hold?name=uncertain-preparation&ms=0')
  await expect(page.getByTestId('held-name')).toHaveText('uncertain-preparation')
})

test('${preparedNames.cleanup}', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('saved-task')).toHaveText('A task nobody saved')
})

test('${preparedNames.reused}', async ({ page }) => {
${preparedSignIn}
  await page.goto('/shared/record?reference=' + (process.env.PERSISTED_REFERENCE ?? ''))
  await expect(page.getByTestId('record-title-shown')).toHaveText('Left by an earlier run')
})
`

const preparedKey = (name: string): string => JSON.stringify(testId(preparedFile, name))

const preparations = `prepare: {
      ${preparedKey(preparedNames.seeded)}: {
        prepare: async (context) => {
          const reference = process.env['SEEDED_REFERENCE'] ?? ''
          const response = await fetch(new URL('/shared/api/seed', process.env['APP_URL']), { method: 'POST', body: JSON.stringify({ reference, title: 'Seeded report', createdBy: 'host-fixture' }), signal: context.signal })
          if (response.status !== 201) return { status: 'failed', reason: 'the fixture service answered ' + response.status }
          return { status: 'prepared', recipe: 'shared-records@1', seed: 1, receipt: 'seed:' + reference, metadata: { records: 1, attempt: context.attemptId } }
        },
        cleanup: async (context) => {
          const reference = process.env['SEEDED_REFERENCE'] ?? ''
          const response = await fetch(new URL('/shared/api/delete', process.env['APP_URL']), { method: 'POST', body: JSON.stringify({ reference }), signal: context.signal })
          if (!response.ok) throw new Error('the seeded record was not deleted')
        },
      },
      ${preparedKey(preparedNames.failed)}: {
        prepare: async () => ({ status: 'failed', reason: 'the fixture service refused the seed' }),
        cleanup: async () => void (await fetch(new URL('/holders/hold?name=cleanup-after-failure&ms=0', process.env['APP_URL']))),
      },
      ${preparedKey(preparedNames.uncertain)}: {
        timeoutMs: 500,
        prepare: () => new Promise(() => undefined),
        cleanup: async () => void (await fetch(new URL('/holders/hold?name=cleanup-after-uncertain&ms=0', process.env['APP_URL']))),
      },
      ${preparedKey(preparedNames.cleanup)}: {
        backendData: 'external',
        cleanup: async () => {
          throw new Error('the fixture service did not answer')
        },
      },
      ${preparedKey(preparedNames.reused)}: { backendData: 'reused' },
    },
    testEnvironment: { SEEDED_REFERENCE: process.env['SEEDED_REFERENCE'] ?? '', PERSISTED_REFERENCE: process.env['PERSISTED_REFERENCE'] ?? '' },`

test('a host preparation runs before the first action, its failure or silence stops the test there, and its cleanup never hides the test’s own failure', async (t) => {
  const app = await openApp(t)
  const seeded = `seeded-${randomUUID()}`
  const persisted = `persisted-${randomUUID()}`
  const left = await fetch(new URL('/shared/api/seed', app.url), { method: 'POST', body: JSON.stringify({ reference: persisted, title: 'Left by an earlier run', createdBy: 'owner-a' }) })
  assert.equal(left.status, 201)
  const config = `{
  apps: { web: chrome({ baseUrl: process.env['APP_URL'] ?? '' }) },
  secrets: { password: () => process.env['HOST_PASSWORD'] ?? '' },
}`
  const root = await writeProject(t, { 'package.json': '{ "type": "module" }\n', 'host.ts': hostScript({ config, files: [preparedFile], options: preparations }), [preparedFile]: preparedTests })
  const run = await runHost(t, {
    cwd: root,
    command: [process.execPath, '--conditions=retest-source', 'host.ts'],
    env: { HOST_PASSWORD: TASK_APP_PASSWORD, APP_URL: app.url, SEEDED_REFERENCE: seeded, PERSISTED_REFERENCE: persisted },
  })
  assert.equal(run.exit.code, 1, run.stderr)

  const prepared = testNamed(run, preparedNames.seeded)
  assert.equal(prepared.status, 'passed', prepared.failure?.message)
  const preparation = prepared.preparations?.[0]
  assert.deepEqual(
    [preparation?.outcome, preparation?.backendData, preparation?.recipe, preparation?.seed, preparation?.receipt, preparation?.metadata],
    ['prepared', 'prepared', 'shared-records@1', 1, `seed:${seeded}`, { records: 1, attempt: prepared.attemptId }],
  )
  assert.deepEqual(prepared.cleanups?.map((record) => record.outcome), ['done'])
  assert.deepEqual(prepared.execution?.startingState, [{ app: 'web', browserStorage: 'fresh', backendData: 'prepared' }])
  assert.equal(app.sharedRecords().some((record) => record.reference === seeded), false, 'the cleanup removed what the preparation seeded')
  const order = attemptEvents(run.events, prepared.attemptId).map((event) => event.type)
  assert.ok(order.indexOf('test.started') < order.indexOf('preparation.finished') && order.indexOf('preparation.finished') < order.indexOf('action.completed'), 'prepared after the attempt started and before its first action')
  assert.ok(order.lastIndexOf('action.completed') < order.indexOf('cleanup.finished') && order.indexOf('cleanup.finished') < order.indexOf('test.finished'))

  for (const [name, outcome, holder, cleanup] of [
    [preparedNames.failed, 'failed', 'failed-preparation', 'cleanup-after-failure'],
    [preparedNames.uncertain, 'uncertain', 'uncertain-preparation', 'cleanup-after-uncertain'],
  ] as const) {
    const result = testNamed(run, name)
    assert.equal(result.status, 'error', name)
    assert.equal(result.failure?.class, 'setup_failed', name)
    assert.deepEqual(result.ending, { kind: 'setup_failed' }, name)
    assert.equal(result.preparations?.[0]?.outcome, outcome, name)
    const acted = attemptEvents(run.events, result.attemptId).filter((event) => event.type.startsWith('action.') || event.type === 'navigation' || event.type === 'observation')
    assert.deepEqual(acted, [], `${name}: nothing reached the app`)
    assert.equal((await holders(app.url, holder)).holds, 0, `${name}: the app never saw the test's page`)
    assert.equal((await holders(app.url, cleanup)).holds, 1, `${name}: the host's cleanup ran once`)
  }
  assert.match(testNamed(run, preparedNames.uncertain).failure?.message ?? '', /could not be confirmed, so the test did not act on any app: it did not answer within 500 ms, and what it started may still be running\.$/)

  const kept = testNamed(run, preparedNames.cleanup)
  assert.equal(kept.status, 'failed')
  assert.equal(kept.failure?.class, 'check_failed')
  assert.deepEqual(kept.cleanupFailures?.map((each) => [each.class, each.message]), [['cleanup_failed', `The host's cleanup for ${preparedKey(preparedNames.cleanup)} failed: it threw: the fixture service did not answer.`]])
  assert.deepEqual(kept.ending, { kind: 'assertion_failed' })
  assert.deepEqual(kept.execution?.startingState, [{ app: 'web', browserStorage: 'fresh', backendData: 'external' }])
  assert.equal(kept.evidence.length, 1, 'the failure screenshot was still taken')

  const reused = testNamed(run, preparedNames.reused)
  assert.equal(reused.status, 'passed', reused.failure?.message)
  assert.deepEqual(reused.execution?.startingState, [{ app: 'web', browserStorage: 'fresh', backendData: 'reused' }])
  assert.equal(reused.preparations, undefined, 'a declaration alone prepares nothing and has no record of its own')

  assert.deepEqual(eventsOf(run.events, 'run.started')[0]?.options.preparations?.length, 5)
  assert.deepEqual(filesHolding(run.output, TASK_APP_PASSWORD), [])
})
