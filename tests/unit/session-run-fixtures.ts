import type { RunTest } from '../../src/session/run-call.ts'
import type { HolderSettings } from '../../src/session/settings.ts'
import type { RunAnswer } from '../../src/session/wire.ts'
import type { FakeBrowser, FakeOptions } from '../support/fake-browser.ts'
import type { AgentFakeBrowser } from './agent-fakes.ts'
import { join } from 'node:path'
import { configFileName, loadConfig } from '../../src/config/load.ts'
import { runFiles } from '../../src/runner/run.ts'
import { configFingerprint } from '../../src/session/holder-files.ts'
import { SessionHolder } from '../../src/session/holder.ts'
import { defaultHolderSettings } from '../../src/session/settings.ts'
import { retestVersion } from '../../src/version.ts'
import { fakeLauncher } from '../support/fake-browser.ts'
import { fakeExecutable, tempProject } from '../support/project.ts'
import { agentFakeLauncher } from './agent-fakes.ts'

// A session holder whose runs are real runs of Retest's runner on the fake browser, for the `session-run` unit tests:
// a project of one app, web, with short budgets, whose test file holds a test that fails at its check after three
// steps, one that passes, and one of forty steps that fails at the last. Nothing starts a real browser.

export const runConfig = `import { chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173' }) },
  timeouts: { action: 500, navigation: 1000, assertion: 300, test: 8000, cleanup: 1000 },
})
`

/** The test file of the project: a test that fails at its check after three steps, one that passes, and one of forty steps. */
export const runTests = `import { expect, test } from '@rehearsal-labs/retest'

test('saves a draft', async ({ page }) => {
  await test.step('open the tasks', async () => {
    await page.goto('/')
  })
  await test.step('write a title', async () => {
    await page.getByTestId('task-title').fill('Draft')
  })
  await test.step('save it', async () => {
    await page.getByTestId('save-task').click()
  })
  await test.step('see it saved', async () => {
    await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
  })
})

test('shows the save button', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('save-task')).toBeVisible()
})

test('looks forty times', async ({ page }) => {
  await page.goto('/')
  for (let step = 1; step < 40; step += 1) {
    await test.step(\`look at the save button, time \${step} of a long and patient run that keeps on looking\`, async () => {
      await expect(page.getByTestId('save-task')).toBeVisible()
    })
  }
  await test.step('see a task that was never saved', async () => {
    await expect(page.getByTestId('saved-task')).toHaveText('Never saved, and a longer text than any line of the trace can hold whole')
  })
})

test('opens the page and checks nothing', async ({ page }) => {
  await page.goto('/')
})
`

export const runFile = 'tests/tasks.retest.ts'

/**
 * The line of `runTests` that holds `text`, counted from 1.
 *
 * @example lineOf("test('saves a draft'") // 3
 */
export function lineOf(text: string): number {
  const index = runTests.split('\n').findIndex((line) => line.includes(text))
  if (index === -1) throw new Error(`The test file holds no line with ${text}.`)
  return index + 1
}

export type RunProject = { readonly root: string; readonly configFile: string }

/** A project outside the repository with the config and the test file, importing Retest by its package name. */
export function runProject(files: Readonly<Record<string, string>> = {}): RunProject {
  const root = tempProject({ [configFileName]: runConfig, [runFile]: runTests, ...files })
  return { root, configFile: join(root, configFileName) }
}

export type RunHolderOptions = {
  readonly starter?: string
  readonly settings?: Partial<HolderSettings>
  readonly fake?: FakeOptions
  readonly emptyMs?: number
  /** The holder's environment, its starter's, which the config's secrets are read from. Default: none. */
  readonly env?: Readonly<Record<string, string>>
  /** Hands out session numbers, as the project's counter file does across holders. Default: from 1 for this holder. */
  readonly nextNumber?: () => number
}

export type RunHolder = { readonly holder: SessionHolder; readonly browsers: FakeBrowser[]; readonly runs: number[]; readonly agentBrowsers: AgentFakeBrowser[] }

/** A holder of the project, its runs on the fake browser, its sessions' browsers from the agent fakes, numbered from 1. */
export function runHolder(project: RunProject, options: RunHolderOptions = {}): RunHolder {
  const { launch, browsers } = fakeLauncher(options.fake)
  const agents = agentFakeLauncher()
  const runs: number[] = []
  let numbers = 0
  const runTest: RunTest = async ({ options: runOptions, keep, reporters }) => {
    runs.push(runs.length + 1)
    if (keep !== undefined) return runFiles({ ...runOptions, workers: 1, lastRunFile: false, keep }, reporters, launch, fakeExecutable)
    return { result: await runFiles({ ...runOptions, workers: 1, lastRunFile: false }, reporters, launch, fakeExecutable), notHeld: 'The run was not asked to keep its screen.' }
  }
  const holder = new SessionHolder({
    project: project.root,
    retest: retestVersion,
    starter: options.starter ?? 'start-mark',
    env: options.env ?? {},
    settings: { ...defaultHolderSettings, ...options.settings },
    dependencies: {
      loadConfig: (path) => loadConfig(path),
      fingerprint: configFingerprint,
      findTarget: async (_app, target) => ({ ok: true, target: { engine: 'chromium', executablePath: join(project.root, target.name) } }),
      launchers: { chromium: agents.launch },
      runTest,
      nextNumber:
        options.nextNumber ??
        (() => {
          numbers += 1
          return numbers
        }),
      logFolder: join(project.root, 'holder-logs'),
    },
    emptyMs: options.emptyMs ?? 60_000,
  })
  return { holder, browsers, runs, agentBrowsers: agents.browsers }
}

/** A run answer whose test failed at its check and whose screen was kept as s1, as both doors read it. */
export const keptRunAnswer: RunAnswer = {
  runFolder: '/work/shop/.retest/runs/2026-11-29T10-00-00.000Z',
  exitCode: 1,
  report: 'retest: 1 failed (1) in 7.2s, exit 1\n',
  trace: {
    status: 'failed',
    title: 'pays for a cart',
    file: 'tests/checkout.retest.ts',
    line: 42,
    durationMs: 7200,
    steps: [
      { label: 'open the shop', outcome: 'passed', durationMs: 800 },
      { label: 'pay', outcome: 'passed', durationMs: 300 },
      { label: 'see the paid order', outcome: 'failed', durationMs: 5004 },
    ],
    failedStep: 2,
    failure: { call: 'expect testId "notice" toHaveText', expected: '"/^Order #\\\\d+ is paid\\\\.$/"', saw: '"Card declined"' },
    console: { state: 'captured', errors: 1, first: { text: 'Payment failed: POST /orders answered 500: Something went wrong.', place: 'checkout.js:57' } },
    network: { state: 'captured', failed: [{ method: 'POST', path: '/orders', status: 500 }], count: 1 },
    rule: null,
    warnings: [],
    otherTests: 0,
  },
  screen: { kind: 'kept', session: 's1' },
  session: {
    id: 's1',
    app: 'shop',
    target: 'chrome',
    engine: 'chromium',
    address: 'http://127.0.0.1:4310/checkout',
    baseUrl: 'http://127.0.0.1:4310',
    openedAt: '2026-11-29T10:00:07.000Z',
    lastCallAt: '2026-11-29T10:00:07.000Z',
    secrets: [],
    browser: { product: 'Chrome', version: '146.0.7680.0', processIds: [4242] },
    kept: { runFolder: '/work/shop/.retest/runs/2026-11-29T10-00-00.000Z', file: 'tests/checkout.retest.ts', line: 42 },
  },
  holder: { pid: 4141, startedAt: '2026-11-29T10:00:00.000Z', retest: '0.6.0', project: '/work/shop', config: '/work/shop/retest.config.ts', sessions: 1 },
}

/** A run answer whose test passed, so it kept no screen and its report is what the run prints. */
export const passedRunAnswer: RunAnswer = {
  ...keptRunAnswer,
  exitCode: 0,
  report: 'retest: 1 passed (1) in 2.1s, exit 0\nnext: npx retest inspect .retest/runs/2026-11-29T10-00-00.000Z --json\n',
  trace: null,
  screen: { kind: 'not-kept', reason: 'The test passed, so no page was kept.' },
  session: null,
  holder: { ...keptRunAnswer.holder, sessions: 0 },
}
