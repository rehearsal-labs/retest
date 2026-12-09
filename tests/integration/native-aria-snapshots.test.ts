import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { SEEDED_ACCOUNTS } from '../fixtures/cross-platform/service/accounts.ts'
import { startTaskService } from '../fixtures/cross-platform/service/task-service.ts'
import { budgets, eventsOf, filesHolding, runProject, testNamed, writeProject } from './cli-harness.ts'
import { nativeSkipReason, taskPhoneApp } from './native-harness.ts'

// toMatchAriaSnapshot on TaskPhone in a real iOS simulator, through `retest run`: a baseline written by
// --update-snapshots and matched, a typed secret read as its name, a changed screen failing with a line diff, and an
// inline snapshot with a pattern. Skipped by name on a machine without the pinned Xcode, the runtime or the build.

const skip = await nativeSkipReason('ios-simulator')

const tests = `import { expect, secret, test } from 'retest'

test('the sign-in form matches its baseline', { apps: ['phone'] }, async ({ phone }) => {
  await expect(phone.getByTestId('service-status')).toHaveText(/^Connected to /)
  await expect(phone.getByRole('list')).toMatchAriaSnapshot('sign-in')
})

test('a typed secret reads as its name', { apps: ['phone'] }, async ({ phone }) => {
  await expect(phone.getByTestId('service-status')).toHaveText(/^Connected to /)
  await phone.getByTestId('account-field').fill(secret('account'))
  await phone.getByTestId('password-field').fill(secret('password'))
  await expect(phone.getByRole('list')).toMatchAriaSnapshot('typed')
})

test('a signed-in screen fails against the sign-in baseline', { apps: ['phone'] }, async ({ phone }) => {
  await phone.getByTestId('account-field').fill('ada')
  await phone.getByTestId('password-field').fill(secret('password'))
  await phone.getByTestId('sign-in-button').tap()
  await expect(phone.getByTestId('signed-in-account')).toHaveText('ada')
  await expect(phone.getByRole('list')).toMatchAriaSnapshot('sign-in', { timeout: 2000 })
})

test('an inline snapshot matches a text by its pattern', { apps: ['phone'] }, async ({ phone }) => {
  await expect(phone.getByTestId('service-status')).toMatchAriaSnapshot(\`
    - text: /^Connected to /
  \`)
})
`

test('TaskPhone: a baseline is written and matched, a typed secret reads as its name, a changed screen fails with a diff', { skip }, async (t) => {
  const service = await startTaskService({ port: 0, syncDelayMs: 100, printLine: () => undefined })
  t.after(() => service.close())
  const password = SEEDED_ACCOUNTS.find((entry) => entry.id === 'ada')?.password
  assert.ok(password !== undefined)
  const account = 'grace-hopper-1906'
  const root = await writeProject(t, {
    'tests/phone.retest.ts': tests,
    'retest.config.ts': `import { defineConfig, env } from 'retest'
export default defineConfig({ apps: { phone: { platform: 'ios-simulator', appPath: ${JSON.stringify(taskPhoneApp)}, device: 'iPhone 17', runtime: '26.5', arguments: ['-reset', '-serviceURL', ${JSON.stringify(service.url)}] } }, secrets: { account: env('RETEST_ARIA_ACCOUNT'), password: env('RETEST_ARIA_PASSWORD') }, secretOrigins: { account: ['dev.retest.fixtures.taskphone'], password: ['dev.retest.fixtures.taskphone'] } })
`,
  })
  const timeouts = budgets({ setup: 180_000, action: 30_000, assertion: 10_000, test: 120_000, cleanup: 60_000 })
  const run = (grep: string, more: { args?: string[]; reporter?: 'agent' } = {}): Promise<FinishedRun> => runProject(t, root, { timeouts, args: ['--workers', '1', '--grep', grep, ...(more.args ?? [])], env: { RETEST_ARIA_ACCOUNT: account, RETEST_ARIA_PASSWORD: password }, ...(more.reporter === undefined ? {} : { reporter: more.reporter }) })
  const snapshots = join(root, 'tests/__snapshots__/phone.retest.ts')
  const clean = (finished: FinishedRun): void => {
    for (const value of [account, password]) assert.deepEqual(filesHolding(finished.output, value), [], 'no run file holds a secret')
  }

  // Each screen as the simulator gave it in a real run; the first cell names the service's port.
  const screen = (form: string[]): string => [`- list:`, `  - cell: Connected to ${service.url}`, ...form, '  - generic "Vertical scroll bar, 1 page"', '  - generic "Vertical scroll bar, 1 page"', ''].join('\n')
  const signInForm = (accountShown: string, passwordShown: string): string[] => ['  - cell:', '    - heading "Sign in"', '  - cell:', `    - textbox${accountShown}`, '  - cell:', `    - textbox${passwordShown}`, '  - cell:', '    - button "Sign in"']

  const updated = await run('/matches its baseline|reads as its name/', { args: ['--update-snapshots'] })
  clean(updated)
  assert.equal(updated.exit.code, 0, updated.stdout + updated.stderr)
  assert.equal(readFileSync(join(snapshots, 'sign-in.aria.yml'), 'utf8'), screen(signInForm('', '')))
  assert.equal(readFileSync(join(snapshots, 'typed.aria.yml'), 'utf8'), screen(signInForm(': {{account}}', ': •••')))

  const compared = await run('/matches its baseline|reads as its name|fails against|by its pattern/', { reporter: 'agent' })
  clean(compared)
  assert.equal(compared.exit.code, 1, compared.stdout + compared.stderr)
  for (const name of ['the sign-in form matches its baseline', 'a typed secret reads as its name', 'an inline snapshot matches a text by its pattern']) {
    assert.equal(testNamed(compared, name).status, 'passed', JSON.stringify(testNamed(compared, name).failure))
  }
  const changed = testNamed(compared, 'a signed-in screen fails against the sign-in baseline')
  const failed = eventsOf(compared.events, 'assertion.failed').find((event) => event.testId === changed.testId)
  assert.equal(failed?.failure.class, 'check_failed', JSON.stringify(changed.failure))
  const signedIn = ['  - cell:', '    - heading "Signed in"', '  - cell:', '    - text: Account', '    - text: ada', '  - cell:', '    - button "Sign out"', '  - cell:', '    - heading "New task"', '  - cell:', '    - textbox', '  - cell:', '    - button "Create task" [disabled]']
  assert.equal(failed?.actual?.text, screen(signedIn).trimEnd())
  for (const line of ['-     - heading "Sign in"', '+     - heading "Signed in"', '+     - text: ada', '-     - button "Sign in"', '+     - button "Create task" [disabled]']) {
    assert.ok(compared.stdout.split('\n').some((shown) => shown.trim() === line), `${line}\n${compared.stdout}`)
  }
})
