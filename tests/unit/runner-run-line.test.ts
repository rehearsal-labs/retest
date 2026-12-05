import type { RunOptions } from '../../src/runner/contract.ts'
import type { HeldPage, KeptRun } from '../../src/runner/held-page.ts'
import type { FakeBrowser, FakeOptions, FakePage } from '../support/fake-browser.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { configFileName, loadConfig } from '../../src/config/load.ts'
import { declareDriver } from '../../src/driver/capabilities.ts'
import { MatchedLocators } from '../../src/runner/matched-locators.ts'
import { runFilesWith } from '../../src/runner/run.ts'
import { runLine } from '../../src/runner/run-line.ts'
import { resolveSecrets } from '../../src/runner/secrets.ts'
import { fakeBrowserCapabilities, fakeLauncher } from '../support/fake-browser.ts'
import { tempProject } from '../support/project.ts'
import { newRunFolder, quickTimeouts } from '../support/run-harness.ts'

// One line of test code run on a page a run kept open, and on a page the caller owns, on the fake browser. Real Chrome
// proves the same in tests/integration/held-page.test.ts.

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
const testIdConfig = config.replace("apps: { web:", "testIdAttribute: 'data-test',\n  apps: { web:")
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
    assert.deepEqual(step.locator, { by: 'testId', value: 'save-task' }, 'the line\'s record keeps the locator as the line wrote it')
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
