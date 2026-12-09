import type { VerifyResult } from '../../src/protocol/verify.ts'
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SEEDED_ACCOUNTS } from '../fixtures/cross-platform/service/accounts.ts'
import { startTaskService } from '../fixtures/cross-platform/service/task-service.ts'
import { nativePins, testedToolchains } from '../../src/native/executors.ts'
import { rebuildRecordedResult } from '../support/rebuild-recorded-result.ts'
import { budgets, filesHolding, repositoryRoot, runCli, runProject, testNamed, writeProject } from './cli-harness.ts'
import { nativeSkipReason, taskPhoneApp } from './native-harness.ts'

const unverified = await nativeSkipReason('ios-simulator')

test('TaskPhone public API: sign in, create a task and preserve a wrong-state failure', { skip: unverified }, async (t) => {
  const service = await startTaskService({ port: 0, syncDelayMs: 100, printLine: () => undefined })
  t.after(() => service.close())
  const account = SEEDED_ACCOUNTS.find((entry) => entry.id === 'ada')
  assert.ok(account !== undefined)
  const source = await readFile(join(repositoryRoot, 'tests/fixtures/cross-platform/tests/native-phone.retest.ts'), 'utf8')
  const root = await writeProject(t, {
    'phone.retest.ts': source,
    'retest.config.ts': `import { defineConfig, env } from 'retest'
export default defineConfig({ apps: { phone: { platform: 'ios-simulator', appPath: ${JSON.stringify(taskPhoneApp)}, device: 'iPhone 17', runtime: '26.5', arguments: ['-reset', '-serviceURL', ${JSON.stringify(service.url)}] } }, secrets: { password: env('RETEST_NATIVE_API_PASSWORD') }, secretOrigins: { password: ['dev.retest.fixtures.taskphone'] } })
`,
  })
  const run = await runProject(t, root, { env: { RETEST_NATIVE_API_PASSWORD: account.password }, timeouts: budgets({ setup: 180_000, action: 30_000, assertion: 10_000, test: 120_000, cleanup: 60_000 }), args: ['--workers', '1'] })
  const artifacts = join(homedir(), 'Library/Caches/retest-proofs/artifacts/wiring-phone')
  await mkdir(artifacts, { recursive: true })
  const kept = await mkdtemp(join(artifacts, 'run-'))
  assert.deepEqual(filesHolding(run.output, account.password), [], 'the credential reached no retained run file')
  await cp(run.output, kept, { recursive: true })
  t.diagnostic(`artifacts: ${kept}`)
  assert.ok(run.result !== undefined)
  assert.deepEqual(rebuildRecordedResult(run.events), run.result)
  const passed = testNamed(run, 'TaskPhone creates a task through the native API')
  assert.equal(passed.status, 'passed', passed.failure?.message)
  const failed = testNamed(run, 'TaskPhone preserves a wrong task state failure')
  assert.equal(failed.failure?.class, 'check_failed')
  assert.match(failed.failure?.message ?? '', /created-task-state.*Open|Open.*created-task-state/s)
  assert.equal(run.exit.code, 1)
  assert.equal(run.result.natives?.length, 2)
  for (const started of run.events.filter((event) => event.type === 'native.started')) {
    assert.equal(started.identity.app.bundleId, 'dev.retest.fixtures.taskphone')
    assert.equal(started.identity.os.version, '26.5')
    assert.match(started.identity.app.sha256, /^[0-9a-f]{64}$/)
    assert.ok(testedToolchains(nativePins.toolchain, 'webdriveragent').some(({ xcode }) => xcode.build === started.identity.xcode?.build), started.identity.xcode?.build)
  }
  assert.equal(run.events.filter((event) => event.type === 'native.ended').length, 2)
  assert.equal(run.events.filter((event) => event.type === 'lease.expired').length, 0)
})

const verifiedTests = `import { expect, secret, test } from 'retest'

test('signs in and reads the account the tap showed', { apps: ['phone'] }, async ({ phone }) => {
  await phone.getByTestId('account-field').fill('ada')
  await phone.getByTestId('password-field').fill(secret('password'))
  await phone.getByTestId('sign-in-button').tap()
  await expect(phone.getByTestId('signed-in-account')).toHaveText('ada')
})

test('taps the account field and reads the status that was there before', { apps: ['phone'] }, async ({ phone }) => {
  await expect(phone.getByTestId('service-status')).toHaveText(/^Connected to /)
  await phone.getByTestId('account-field').tap()
  await expect(phone.getByTestId('service-status')).toHaveText(/^Connected to /)
})
`

test('retest verify on TaskPhone: skipping the tap kills the test that checks what it changed, and the other survives; network-fail has no request to break', { skip: unverified }, async (t) => {
  const service = await startTaskService({ port: 0, syncDelayMs: 100, printLine: () => undefined })
  t.after(() => service.close())
  const account = SEEDED_ACCOUNTS.find((entry) => entry.id === 'ada')
  assert.ok(account !== undefined)
  const root = await writeProject(t, {
    'tests/phone.retest.ts': verifiedTests,
    'retest.config.ts': `import { defineConfig, env } from 'retest'
export default defineConfig({ apps: { phone: { platform: 'ios-simulator', appPath: ${JSON.stringify(taskPhoneApp)}, device: 'iPhone 17', runtime: '26.5', arguments: ['-reset', '-serviceURL', ${JSON.stringify(service.url)}] } }, secrets: { password: env('RETEST_NATIVE_API_PASSWORD') }, secretOrigins: { password: ['dev.retest.fixtures.taskphone'] } })
`,
  })
  const timeouts = budgets({ setup: 180_000, action: 30_000, assertion: 10_000, test: 120_000, cleanup: 60_000 })
  const run = await runCli(t, ['verify', '--json', '--timeouts', timeouts], { cwd: root, env: { RETEST_NATIVE_API_PASSWORD: account.password } })

  t.diagnostic(run.stdout)
  assert.equal(run.exit.code, 1, run.stderr)
  const result = JSON.parse(run.stdout) as VerifyResult
  assert.deepEqual(result.tests.map(({ name, baseline, mutants }) => [name, baseline, mutants.map(({ name: mutant, outcome, subject }) => `${mutant}: ${outcome}${subject === undefined ? '' : ` (${subject})`}`)]), [
    ['signs in and reads the account the tap showed', 'passed', ['network-fail: not_applicable', "skip-action: killed (getByTestId('sign-in-button').tap())"]],
    ['taps the account field and reads the status that was there before', 'passed', ['network-fail: not_applicable', "skip-action: survived (getByTestId('account-field').tap())"]],
  ])
  assert.deepEqual(result.totals, { tests: 2, killed: 1, survived: 1, notApplicable: 2, error: 0 })
  assert.deepEqual(filesHolding(join(root, '.retest'), account.password), [], 'the credential reached no retained run file')
})
