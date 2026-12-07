import type { TestContext } from 'node:test'
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { RunResult } from '../../src/protocol/result.ts'
import type { EventOf, FinishedRun, HostRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { TASK_APP_PASSWORD } from '../../fixtures/task-app/sign-in.ts'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { lastRunFile } from '../../src/protocol/last-run.ts'
import { runResultSchema } from '../../src/protocol/result.ts'
import { eventsFile, resultFile } from '../../src/protocol/run-folder.ts'
import { normalizeText } from '../../src/protocol/text.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { OwnedProcessGroup } from '../../src/shared/process-ownership.ts'
import { launchesHeldByJob } from '../../src/shared/process-system.ts'
import { openApp, waitForGroupEnd } from './browser-harness.ts'
import {
  answersAt,
  appServerCommand,
  appServersOn,
  assertJudged,
  assertReleased,
  assertStdoutIsEvents,
  budgets,
  childLog,
  completeLines,
  configSource,
  eventsOf,
  filesHolding,
  finishRun,
  freePort,
  hostScript,
  inspectJson,
  isRunning,
  onlyEvent,
  parseLine,
  printedPids,
  readEvents,
  readFinishedRun,
  readResult,
  repositoryRoot,
  resultOf,
  resultsNamed,
  RetestProcess,
  runCli,
  runHost,
  runProject,
  runRetest,
  scenario,
  scratchFolder,
  secondBrowserPath,
  startRun,
  statesLeftIn,
  testNamed,
  textHolds,
  waitFor,
  writeProject,
} from './cli-harness.ts'
import { killBrowserFromOutside } from './outside-kill.ts'

// Runner guarantees (honest outcomes, timeouts, lost browsers during click & press, SIGINT/SIGTERM/SIGKILL,
// inspect on interrupted runs), parent-judged observations & R6 forged-pass refusal, concurrent runFiles in one
// process, and trusted-host checks.

// --- Runner guarantees ---

const savesTask = `async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill('Release checklist')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
}`

test('outcomes stay honest: a pass exits 0, a failed check 1, and a target whose browser is missing 2, with no action repeated', async (t) => {
  const [app, broken] = [await openApp(t), await openApp(t, { mode: 'broken' })]
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: { web: app({ baseUrl: ${JSON.stringify(app.url)}, targets: { chrome: chrome(), missing: chromium({ executablePath: '/nonexistent/chromium' }) } }) },
}`),
    'tests/tasks.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'\n\ntest('saves a task', ${savesTask})\n`,
  })

  const passing = await runProject(t, root, { args: ['--target', 'web=chrome'] })
  assert.equal(passing.exit.code, 0, passing.stderr)
  assert.deepEqual([resultOf(passing).status, resultOf(passing).complete], ['passed', true])

  const failing = await runProject(t, root, { args: ['--target', 'web=chrome', '--base-url', broken.url] })
  assert.equal(failing.exit.code, 1, failing.stderr)
  assert.equal(testNamed(failing, 'saves a task').failure?.class, 'check_failed')

  const missing = await runProject(t, root)
  assert.equal(missing.exit.code, 2, missing.stderr)
  const [chrome, absent] = resultsNamed(missing, 'saves a task')
  assert.deepEqual([chrome?.variantKey, chrome?.status], ['web=chrome', 'passed'])
  assert.deepEqual([absent?.variantKey, absent?.status, absent?.failure?.class], ['web=missing', 'not_run', 'setup_failed'])
  assert.ok(absent?.failure?.message.includes(`No browser at ${resolve(root, '/nonexistent/chromium')}`), absent?.failure?.message)
  assert.deepEqual([resultOf(missing).status, resultOf(missing).complete], ['error', false])
  assert.deepEqual([app.submissions(), broken.submissions()], [2, 1])
})

test('a test that runs out of time ends its file process, the rest of the file does not run, and the next file does', async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) } }`),
    'tests/a-waits.retest.ts': `import { writeSync } from 'node:fs'
import { expect, test } from '@rehearsal-labs/retest'

writeSync(1, \`pid \${process.pid}\\n\`)

test('waits forever', { timeout: 800 }, async ({ page }) => {
  await page.goto('/')
  await new Promise(() => {})
})

test('comes after it', ${savesTask})
`,
    'tests/b-next.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'\n\ntest('runs in the next file', ${savesTask})\n`,
  })
  const run = await runProject(t, root)

  assert.equal(run.exit.code, 1, run.stderr)
  const waited = testNamed(run, 'waits forever')
  assert.deepEqual([waited.status, waited.failure?.class], ['failed', 'timeout'])
  const after = testNamed(run, 'comes after it')
  assert.deepEqual([after.status, after.failure?.class], ['not_run', 'timeout'])
  assert.match(after.failure?.message ?? '', /waits forever/)
  assert.equal(testNamed(run, 'runs in the next file').status, 'passed')
  const [pid] = printedPids(childLog(run, 'tests/a-waits.retest.ts'))
  assert.ok(pid !== undefined && !isRunning(pid), 'the process of the file that timed out is gone')
  assert.equal(app.submissions(), 1)
})

test('a lost browser during click fails honestly as outcome_unknown, later tests on it do not run, and tests on another browser do', async (t) => {
  const [app, frozen] = [await openApp(t), await openApp(t, { mode: 'frozen' })]
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: {
    web: chrome({ baseUrl: ${JSON.stringify(app.url)} }),
    frozen: chromium({ baseUrl: ${JSON.stringify(frozen.url)}, executablePath: ${JSON.stringify(secondBrowserPath())} }),
  },
  defaultApp: 'web',
}`),
    'tests/lost.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('clicks a button that freezes the page', { apps: ['frozen'] }, async ({ frozen }) => {
  await frozen.goto('/')
  await frozen.getByLabel('Title').fill('Release checklist')
  await frozen.getByRole('button', { name: 'Save' }).click()
  await expect(frozen.getByTestId('saved-task')).toHaveText('Release checklist')
})

test('runs on the other browser', ${savesTask})

test('needs the lost browser again', { apps: ['frozen'] }, async ({ frozen }) => {
  await frozen.goto('/')
  await expect(frozen.getByRole('button', { name: 'Save' })).toBeVisible()
})
`,
  })
  const started = await startRun(t, { files: [], cwd: root, browser: false, timeouts: budgets({ action: 20_000, test: 30_000 }) })
  const browser = await started.retest.waitForEvent('browser.started', (event) => event.app === 'frozen')
  await waitFor('the frozen page to count its save', () => frozen.submissions() === 1)
  if (launchesHeldByJob) killBrowserFromOutside(started.retest.pid, browser.pid)
  else {
    const launched = new OwnedProcessGroup(started.retest.pid)
    launched.capture()
    const lostBrowser = launched.groupFor(browser.pid)
    assert.ok(lostBrowser !== undefined, 'the frozen browser is recorded as one the run launched')
    assert.deepEqual(lostBrowser.signalReport('SIGKILL').problems, [])
  }
  const run = await finishRun(started)
  assertStdoutIsEvents(run)

  assert.equal(run.exit.code, 2, run.stderr)
  const lost = testNamed(run, 'clicks a button that freezes the page')
  assert.deepEqual([lost.status, lost.failure?.class], ['error', 'outcome_unknown'])
  assert.match(lost.failure?.message ?? '', /^Retest lost the page after it began to click/)
  const click = eventsOf(run.events, 'action.failed').find((event) => event.command === 'click')
  assert.deepEqual(click?.failure, lost.failure)
  assert.equal(eventsOf(run.events, 'action.completed').filter((event) => event.testId === lost.testId && event.command === 'click').length, 0)
  assert.match(onlyEvent(run.events, 'evidence.failed').message, /browser was gone|page crashed|lost the page/)
  const again = testNamed(run, 'needs the lost browser again')
  assert.deepEqual([again.status, again.failure?.class], ['not_run', 'session_lost'])
  assert.equal(frozen.submissions(), 1, 'the click that may have saved was not sent again')
  assert.equal(testNamed(run, 'runs on the other browser').status, 'passed')
  assert.equal(app.submissions(), 1)
})

test('a browser killed during a press leaves its outcome unknown, and the key is not sent again', async (t) => {
  const app = await openApp(t)
  const timeouts = budgets({ action: 20_000, assertion: 20_000, test: 30_000 })
  const started = await startRun(t, { files: [scenario('press-browser-lost')], baseUrl: app.url, timeouts })
  const browser = await started.retest.waitForEvent('browser.started')
  await waitFor('the key down reaching the app', () => app.keyDowns() === 1)
  killBrowserFromOutside(started.retest.pid, browser.pid)
  const run = await finishRun(started)
  assertStdoutIsEvents(run)

  assert.equal(run.exit.code, 2)
  const lost = testNamed(run, 'presses a key on a page that stops answering')
  assert.deepEqual([lost.status, lost.failure?.class], ['error', 'outcome_unknown'])
  assert.match(lost.failure?.message ?? '', /^Retest lost the page after it began to press a on getByLabel\('Frozen'\), so it cannot tell whether that took effect/)
  const failed = eventsOf(run.events, 'action.failed')
  assert.deepEqual(failed.map((event) => [event.command, event.key, event.failure]), [['press', 'a', lost.failure]])
  assert.equal(eventsOf(run.events, 'action.completed').filter((event) => event.command === 'press').length, 0)
  const later = testNamed(run, 'runs after the browser is lost')
  assert.deepEqual([later.status, later.failure?.class], ['not_run', 'session_lost'])
  assert.equal(app.keyDowns(), 1)
})

type SignalCase = { signal: 'SIGINT' | 'SIGTERM'; exitCode: 130 | 143; message: string }

async function waitingProject(t: TestContext): Promise<{ root: string; port: number }> {
  const port = await freePort()
  const url = `http://127.0.0.1:${port}`
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: { web: chrome({ baseUrl: ${JSON.stringify(url)}, start: { command: ${JSON.stringify(appServerCommand(port))}, ready: ${JSON.stringify(url)} } }) },
  states: ['visited'],
}`),
    'tests/waits.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test.setup('visited', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading')).toHaveText('Served by the app server')
})

test('waits for text that never comes', { state: 'visited' }, async ({ page }) => {
  await page.goto('/')
  await expect(page.getByText('never there')).toBeVisible()
})
`,
  })
  return { root, port }
}

for (const { signal, exitCode, message } of [
  { signal: 'SIGINT', exitCode: 130, message: 'The run was interrupted.' },
  { signal: 'SIGTERM', exitCode: 143, message: 'The run was stopped by SIGTERM.' },
] satisfies SignalCase[]) {
  test(`${signal} during a run from a config writes the result, stops the app server and browser, removes saved state, runs no retry, and exits ${exitCode}`, async (t) => {
    const { root, port } = await waitingProject(t)
    const started = await startRun(t, { files: [], cwd: root, browser: false, timeouts: budgets({ assertion: 30_000, test: 40_000 }), args: ['--retries', '1'] })
    await started.retest.waitForEvent('state.restored')
    await started.retest.waitForEvent('action.completed', (event) => event.command === 'goto' && event.testId.endsWith('never comes'))
    assert.equal(existsSync(join(started.output, 'states')), true)
    started.retest.signal(signal)
    const run = await finishRun(started)
    assertStdoutIsEvents(run)

    assert.deepEqual(run.exit, { code: exitCode, signal: null })
    const result = resultOf(run)
    assert.deepEqual([result.status, result.exitCode, result.complete], ['interrupted', exitCode, false])
    assert.equal(onlyEvent(run.events, 'run.finished').exitCode, exitCode)
    if (signal === 'SIGINT') assert.match(run.stderr, /Stopping/)
    const stopped = testNamed(run, 'waits for text that never comes')
    assert.deepEqual([stopped.status, stopped.failure?.message, stopped.attempts], ['error', message, undefined])
    const ended = eventsOf(run.events, 'test.finished').filter((event) => event.testId === stopped.testId)
    assert.deepEqual(ended.map((event) => event.retriesStopped), [undefined], 'an interrupted test does not say its process ended before a retry')
    assert.equal(testNamed(run, 'visited').status, 'passed')
    assert.deepEqual(await appServersOn(port), [])
  })
}

test('a second SIGINT quits at once, and the exit hooks still end the browser and the app server and remove saved state', async (t) => {
  const { root, port } = await waitingProject(t)
  const started = await startRun(t, { files: [], cwd: root, browser: false, timeouts: budgets({ assertion: 30_000, test: 40_000 }) })
  const server = await started.retest.waitForEvent('app.started')
  await started.retest.waitForEvent('state.restored')
  started.retest.signal('SIGINT')
  await waitFor('the notice that a second Ctrl+C quits', () => started.retest.stderr.includes('Press Ctrl+C again to quit at once.'))
  started.retest.signal('SIGINT')
  const run = await finishRun(started)

  assert.deepEqual(run.exit, { code: 130, signal: null })
  assert.equal(isRunning(server.pid), false)
  assert.deepEqual(await appServersOn(port), [])
  assert.deepEqual(statesLeftIn(run.output), [])
})

test('inspect reads a run from a config that was killed, keeping each variant, and marks it incomplete', async (t) => {
  const app = await openApp(t)
  const port = await freePort()
  const served = `http://127.0.0.1:${port}`
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: {
    web: app({ baseUrl: ${JSON.stringify(app.url)}, targets: { chrome: chrome(), testing: chromium({ executablePath: ${JSON.stringify(secondBrowserPath())} }) } }),
    server: chrome({ baseUrl: ${JSON.stringify(served)}, start: { command: ${JSON.stringify(appServerCommand(port))}, ready: ${JSON.stringify(served)} } }),
  },
  defaultApp: 'web',
  states: ['visited'],
}`),
    'tests/killed.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test.setup('visited', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByLabel('Title')).toBeVisible()
})

test('saves a task', { state: 'visited' }, ${savesTask})

test('opens the served page', { apps: ['server'] }, async ({ server }) => {
  await server.goto('/')
  await expect(server.getByRole('heading')).toHaveText('Served by the app server')
})

test('waits for text that never comes', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByText('never there')).toBeVisible()
})
`,
  })
  // Two workers, whatever the machine has: the file's two web targets then run side by side. The run is killed once the
  // first target waits and the second has saved its task.
  const started = await startRun(t, { files: [], cwd: root, browser: false, args: ['--workers', '2'], timeouts: budgets({ assertion: 30_000, test: 40_000 }) })
  const waiting = await started.retest.waitForEvent('test.started', (event) => event.name === 'waits for text that never comes' && event.variantKey === 'web=chrome')
  await started.retest.waitForEvent('action.completed', (event) => event.command === 'goto' && event.attemptId === waiting.attemptId)
  const saving = await started.retest.waitForEvent('test.started', (event) => event.name === 'saves a task' && event.variantKey === 'web=testing')
  await started.retest.waitForEvent('test.finished', (event) => event.attemptId === saving.attemptId)
  started.retest.signal('SIGKILL')
  const run = await readFinishedRun(started)

  assert.deepEqual(run.exit, { code: null, signal: 'SIGKILL' })
  assert.equal(existsSync(join(run.output, resultFile)), false)
  for (const browser of eventsOf(run.events, 'browser.started')) await waitForGroupEnd(browser.pid, 5000)
  assert.notDeepEqual(statesLeftIn(run.output), [])
  const servers = eventsOf(run.events, 'app.started')
  assert.equal(servers.length, 1)
  for (const server of servers) await waitFor('the server the killed run started to end', () => !isRunning(server.pid), 10_000)
  assert.equal(await answersAt(served), false)

  const inspected = await inspectJson(t, run.output)
  assert.equal(inspected.exit.code, 0, inspected.stderr)
  const result = inspected.result
  assert.deepEqual([result.complete, result.status, result.exitCode], [false, 'error', 2])
  assert.deepEqual(result.failure, { class: 'interrupted', message: 'The run stopped before it finished.' })
  const tests = result.files.flatMap((file) => file.tests).map((each) => [each.name, each.variantKey, each.status])
  assert.deepEqual(tests.slice(0, 4), [
    ['visited', 'web=chrome', 'passed'],
    ['visited', 'web=testing', 'passed'],
    ['saves a task', 'web=chrome', 'passed'],
    ['saves a task', 'web=testing', 'passed'],
  ])
  assert.deepEqual(tests[4], ['opens the served page', 'server=chrome', 'passed'])
  assert.deepEqual(tests[5], ['waits for text that never comes', waiting.variantKey, 'error'])
  assert.equal(onlyEvent(run.events, 'run.started').options.config, 'retest.config.ts')
})

// --- Parent-judged observations & R6 forged-pass refusal ---

type Look = EventOf<'observation'>
type Passed = EventOf<'assertion.passed'>

function agrees(assertion: Passed, look: Look): boolean {
  const { observed } = look
  const expected = assertion.expected?.text ?? ''
  switch (assertion.matcher) {
    case 'toBeVisible':
      return observed.count === 1 && observed.visible === true
    case 'toBeHidden':
      return observed.count === 0 || observed.items.every((item) => !item.visible)
    case 'toHaveCount':
      return observed.count === Number(expected)
    case 'toHaveValue':
      return observed.value?.text === expected && assertion.actual?.text === expected
    case 'toHaveText':
      return expected.startsWith('[')
        ? JSON.stringify(observed.items.map((item) => item.text.text)) === expected
        : normalizeText(observed.text?.text ?? '') === normalizeText(expected) && assertion.actual?.text === observed.text?.text
    default:
      return false
  }
}

function lookOf(run: FinishedRun, assertion: Passed): Look {
  const look = eventsOf(run.events, 'observation').find((each) => each.attemptId === assertion.attemptId && each.observationId === assertion.observationId)
  assert.ok(look !== undefined && look.sequence < assertion.sequence, `${assertion.matcher} names a look written before it`)
  assert.ok(agrees(assertion, look), `${assertion.matcher} passes on ${look.observationId}: ${JSON.stringify(look.observed)}`)
  return look
}

test('every passed locator assertion names a look the parent wrote, judged on the text it compared; value passes are the test file’s', async (t) => {
  const app = await openApp(t, { mode: 'delayed' })
  const file = scenario('observations')
  const run = await runRetest(t, { files: [file], baseUrl: app.url, timeouts: budgets({ assertion: 4000 }) })
  assertStdoutIsEvents(run)
  assert.equal(run.exit.code, 0, run.stderr)

  const passed = eventsOf(run.events, 'assertion.passed')
  const byLocator = passed.filter((event) => event.locator !== undefined)
  assert.deepEqual(
    byLocator.map((event) => [event.matcher, event.judgedBy]),
    [
      ['toHaveValue', 'parent'],
      ['toHaveText', 'parent'],
      ['toHaveText', 'parent'],
      ['toBeVisible', 'parent'],
      ['toBeHidden', 'parent'],
      ['toHaveCount', 'parent'],
      ['toHaveText', 'parent'],
    ],
  )
  for (const assertion of byLocator) {
    const look = lookOf(run, assertion)
    assert.equal(assertion.pageUrl, look.pageUrl)
  }
  const byValue = passed.filter((event) => event.locator === undefined)
  assert.deepEqual(byValue.map((event) => [event.matcher, event.judgedBy]), [['toMatch', 'child'], ['toBe', 'child']])

  const looks = eventsOf(run.events, 'observation')
  assert.deepEqual(looks.map((look) => look.observationId), looks.map((_look, index) => `o${index + 1}`))
  const saved = byLocator.find((event) => event.matcher === 'toHaveText' && event.locator?.by === 'testId' && event.locator.value === 'saved-task')
  assert.ok(saved !== undefined)
  const click = eventsOf(run.events, 'action.completed').find((event) => event.command === 'click')
  const savedLooks = looks.filter((look) => look.sequence > (click?.sequence ?? 0) && look.sequence < saved.sequence)
  assert.ok(savedLooks.length > 1)
  assert.equal(savedLooks.length, saved.attempts)
  assert.equal(savedLooks.at(-1)?.observationId, saved.observationId)
  assert.equal(savedLooks[0]?.observed.text?.text, 'Saving…')

  const inspected = await runCli(t, ['inspect', run.output, '--test', `${file} > checks a saved task every way a locator can be checked`], { env: { NO_COLOR: '1' } })
  assert.equal(inspected.exit.code, 0, inspected.stderr)
  assert.match(inspected.stdout, new RegExp(`\\n +looked ${savedLooks.length} times, passed on ${saved.observationId}: 1 match, text "Release checklist"\\n`))
  assert.match(inspected.stdout, /✓ toMatch {2}[^\n]*reported by the test file\n/)
})

test('a test file that claims toBeVisible on a look that matched nothing ends in an error, its process gone, and no pass is written', async (t) => {
  const app = await openApp(t)
  const file = scenario('forged-visible')
  const run = await runRetest(t, { files: [file], baseUrl: app.url })
  assertStdoutIsEvents(run)

  assert.equal(run.exit.code, 1, run.stderr)
  const forged = testNamed(run, 'claims a missing element is visible')
  assert.deepEqual([forged.status, forged.failure?.class], ['failed', 'test_error'])
  assert.equal(
    forged.failure?.message,
    "Refused: R6 runner-judges\nThe process for this file sent assertion.passed for expect(getByTestId('missing')).toBeVisible(), which fails on o1, the look it named, where nothing matched.\nCheck the page with Retest's expect(), whose look Retest judges itself.",
  )
  assert.deepEqual(eventsOf(run.events, 'assertion.passed'), [])
  assert.deepEqual(
    eventsOf(run.events, 'observation').map((look) => [look.origin, look.observationId, look.locator, look.observed.count]),
    [['parent', 'o1', { by: 'testId', value: 'missing' }, 0]],
  )
  const [pid] = printedPids(childLog(run, file))
  assert.ok(pid !== undefined && !isRunning(pid))
  assert.deepEqual([testNamed(run, 'never gets a turn').status], ['not_run'])
})

// --- Concurrent runFiles in one host process ---

const concurrentRuns = ['alpha', 'bravo'] as const
type ConcurrentName = (typeof concurrentRuns)[number]
const concurrentNotes: Record<ConcurrentName, string> = { alpha: 'alpha-note-4471', bravo: 'bravo-note-8823' }

const concurrentTestSource = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('saves a note', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill(secret('note'))
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByTestId('saved-task')).toHaveText('{{note}}')
})
`

const concurrentHostSource = `import type { Reporter } from '@rehearsal-labs/retest/runner'
import { join } from 'node:path'
import { chrome, defineConfig } from '@rehearsal-labs/retest'
import { resolveSecrets, runFiles, validateConfig } from '@rehearsal-labs/retest/runner'

const [alphaUrl = '', bravoUrl = '', alphaOutput = '', bravoOutput = ''] = process.argv.slice(2)
const notes = ${JSON.stringify(concurrentNotes)}

async function run(name: 'alpha' | 'bravo', baseUrl: string, outputDir: string) {
  const root = join(process.cwd(), name)
  const loaded = validateConfig(defineConfig({ apps: { web: chrome({ baseUrl }) }, secrets: { note: () => notes[name] } }), join(root, 'host.config.ts'))
  if (!loaded.ok) throw new Error(loaded.failure.message)
  const secrets = resolveSecrets(loaded.config, {})
  if (!secrets.ok) throw new Error(secrets.failure.message)
  const reporter: Reporter = { name, onEvent: (event) => void process.stdout.write(\`\${JSON.stringify(event)}\\n\`), onRunEnd: () => undefined }
  const result = await runFiles(
    {
      files: ['tasks.retest.ts'],
      rootDir: root,
      apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets },
      timeouts: ${JSON.stringify(defaultTimeouts)},
      outputDir,
      headless: true,
      signal: new AbortController().signal,
    },
    [reporter],
  )
  process.stderr.write(\`result \${name} \${JSON.stringify(result)}\\n\`)
  return result.exitCode
}

const codes = await Promise.all([run('alpha', alphaUrl, alphaOutput), run('bravo', bravoUrl, bravoOutput)])
process.exitCode = Math.max(...codes)
`

type ConcurrentFolder = { events: RetestEvent[]; result: RunResult; returned: RunResult }

test('two runs at once in one process both pass, each folder holds only its own run, and cleanup holds for both', async (t) => {
  const apps = { alpha: await openApp(t), bravo: await openApp(t) }
  const project = await writeProject(t, { 'package.json': '{ "type": "module" }\n', 'host.ts': concurrentHostSource, 'alpha/tasks.retest.ts': concurrentTestSource, 'bravo/tasks.retest.ts': concurrentTestSource })
  const scratch = await scratchFolder(t)
  const outputs: Record<ConcurrentName, string> = { alpha: join(scratch, 'alpha-run'), bravo: join(scratch, 'bravo-run') }
  const retest = await RetestProcess.start(t, {
    cwd: project,
    command: [process.execPath, '--conditions=retest-source', 'host.ts'],
    args: [apps.alpha.url, apps.bravo.url, outputs.alpha, outputs.bravo],
  })
  const exit = await retest.exited

  const readFolder = (name: ConcurrentName): ConcurrentFolder => {
    const events = readEvents(readFileSync(join(outputs[name], eventsFile), 'utf8'))
    for (const event of eventsOf(events, 'browser.started')) retest.ownGroup(event.pid)
    assertJudged(events)
    const printed = new RegExp(`^result ${name} (.+)$`, 'm').exec(retest.stderr)?.[1]
    assert.ok(printed !== undefined, `the host printed ${name}'s result. stderr:\n${retest.stderr}`)
    return { events, result: readResult(readFileSync(join(outputs[name], resultFile), 'utf8')), returned: parseLine(runResultSchema, printed, `${name}'s result`) }
  }
  const folders: Record<ConcurrentName, ConcurrentFolder> = { alpha: readFolder('alpha'), bravo: readFolder('bravo') }
  await assertReleased(retest, [...folders.alpha.events, ...folders.bravo.events], outputs.alpha)
  assert.deepEqual(statesLeftIn(outputs.bravo), [])

  assert.equal(exit.code, 0, retest.stderr)
  for (const name of concurrentRuns) {
    const { events, result, returned } = folders[name]
    const other = name === 'alpha' ? 'bravo' : 'alpha'
    assert.deepEqual(returned, result)
    assert.deepEqual([result.status, result.exitCode, result.counts.passed], ['passed', 0, 1])
    assert.equal(events[0]?.type === 'run.started' ? events[0].rootDir : undefined, join(realpathSync(project), name))
    assert.ok(events.every((event) => event.runId === result.runId))
    assert.notEqual(result.runId, folders[other].result.runId)
    assert.deepEqual(eventsOf(events, 'navigation').map((event) => event.url), [`${apps[name].url}/`])
    assert.ok(!readFileSync(join(outputs[name], eventsFile), 'utf8').includes(apps[other].url))
    assert.equal(apps[name].submissions(), 1)
    assert.deepEqual(eventsOf(events, 'observation').at(-1)?.observed.text?.text, '{{note}}')
    for (const value of Object.values(concurrentNotes)) {
      assert.deepEqual(filesHolding(outputs[name], value), [])
      assert.ok(!textHolds(retest.stdout, value) && !textHolds(retest.stderr, value))
    }
    const lastRun: unknown = JSON.parse(readFileSync(join(project, name, lastRunFile), 'utf8'))
    assert.deepEqual(lastRun, { schemaVersion: 1, runId: result.runId, finishedAt: result.finishedAt, tests: [] })
  }

  const span = (name: ConcurrentName): [number, number] => [Date.parse(folders[name].result.startedAt), Date.parse(folders[name].result.finishedAt)]
  const [alphaStart, alphaEnd] = span('alpha')
  const [bravoStart, bravoEnd] = span('bravo')
  assert.ok(alphaStart < bravoEnd && bravoStart < alphaEnd, 'the two runs overlapped')
  const browsers = concurrentRuns.map((name) => eventsOf(folders[name].events, 'browser.started').map((event) => event.pid))
  assert.equal(new Set(browsers.flat()).size, 2)

  const printed = completeLines(retest.stdout).map((line, index) => parseLine(retestEventSchema, line, `stdout line ${index + 1}`))
  for (const name of concurrentRuns) {
    assert.deepEqual(printed.filter((event) => event.runId === folders[name].result.runId), folders[name].events)
  }
  assert.equal(printed.length, folders.alpha.events.length + folders.bravo.events.length)
})

// --- Trusted host checks ---

const hostSignInFile = 'tests/sign-in.retest.ts'
const hostTasksFile = 'tests/tasks.retest.ts'

const hostSignInTests = `import { expect, secret, test } from '@rehearsal-labs/retest'

test.setup('signed-in', async ({ page }) => {
  await page.goto('/login')
  await page.getByLabel('User name').fill('alice')
  await page.getByLabel('Password').fill(secret('password'))
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByTestId('account')).toHaveText('Signed in as alice')
})

test('shows the account', { state: 'signed-in' }, async ({ page }) => {
  await page.goto('/account')
  await expect(page.getByTestId('account')).toHaveText('Signed in as alice')
})
`

const hostTaskTests = `import { expect, test } from '@rehearsal-labs/retest'

test('saves a task', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill('Release checklist')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})

test('saves a task and ends on the account page', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill('Release checklist')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
  await page.goto('/account')
  await expect(page.getByTestId('account')).toHaveText('Signed out')
})

test('fails its own check', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})
`

async function hostChecksProject(t: TestContext, appUrl: string, script: { files: readonly string[]; options: string }): Promise<string> {
  const baseUrl = JSON.stringify(appUrl)
  const config = `{
  apps: { web: chrome({ baseUrl: ${baseUrl} }), admin: chrome({ baseUrl: ${baseUrl} }) },
  defaultApp: 'web',
  states: ['signed-in'],
  secrets: { password: () => process.env['HOST_PASSWORD'] ?? '' },
}`
  return writeProject(t, { 'package.json': '{ "type": "module" }\n', 'host.ts': hostScript({ config, ...script }), [hostSignInFile]: hostSignInTests, [hostTasksFile]: hostTaskTests })
}

function runHostChecksScript(t: TestContext, root: string): Promise<HostRun> {
  return runHost(t, { cwd: root, command: [process.execPath, '--conditions=retest-source', 'host.ts'], env: { HOST_PASSWORD: TASK_APP_PASSWORD } })
}

function hostCheckStatuses(run: HostRun, name: string): string[] {
  return (testNamed(run, name).hostChecks ?? []).map((entry) => entry.status)
}

test('host checks decide each test with its body: by test id and by file, in order, and not after a failed body', async (t) => {
  const app = await openApp(t)
  const origin = JSON.stringify(app.url)
  const root = await hostChecksProject(t, app.url, {
    files: [hostSignInFile, hostTasksFile],
    options: `hostChecks: {
      '${hostSignInFile}': [
        { kind: 'address', origin: ${origin}, path: /^\\/ACCOUNT$/i },
        { kind: 'text', text: 'SIGNED IN AS ALICE', ignoreCase: true },
      ],
      '${hostSignInFile} > shows the account': [{ kind: 'text', text: 'Signed out', absent: true }],
      '${hostTasksFile} > saves a task': [
        { kind: 'address', origin: ${origin}, path: '/' },
        { kind: 'text', text: 'Release checklist' },
        { kind: 'text', text: 'Could not save', absent: true },
      ],
      '${hostTasksFile} > saves a task and ends on the account page': [
        { kind: 'address', origin: ${origin}, path: '/', timeoutMs: 300 },
        { kind: 'text', text: 'signed out', timeoutMs: 300 },
        { kind: 'text', text: 'signed out', ignoreCase: true },
        { kind: 'text', text: 'Account', absent: true, timeoutMs: 300 },
        { kind: 'text', text: 'Release checklist', absent: true },
        { kind: 'address', origin: ${origin}, path: /^\\/$/, timeoutMs: 300 },
      ],
      '${hostTasksFile} > fails its own check': [{ kind: 'text', text: 'Release checklist' }],
    },`,
  })
  const run = await runHostChecksScript(t, root)

  assert.equal(run.exit.code, 1, run.stderr)
  assert.equal(testNamed(run, 'saves a task').status, 'passed')
  assert.deepEqual(hostCheckStatuses(run, 'saves a task'), ['passed', 'passed', 'passed'])
  const passed = eventsOf(run.events, 'host_check.passed')
  assert.ok(passed.every((event) => event.origin === 'parent'))
  assert.deepEqual(
    passed.filter((event) => event.testId === `${hostTasksFile} > saves a task`).map((event) => [event.session, event.check, event.actual]),
    [
      ['web', { kind: 'address', origin: app.url, path: '/' }, { url: `${app.url}/`, title: 'Tasks' }],
      ['web', { kind: 'text', text: 'Release checklist' }, { url: `${app.url}/`, title: 'Tasks', found: true }],
      ['web', { kind: 'text', text: 'Could not save', absent: true }, { url: `${app.url}/`, title: 'Tasks', found: false }],
    ],
  )

  assert.deepEqual(hostCheckStatuses(run, 'signed-in'), ['passed', 'passed'])
  assert.equal(eventsOf(run.events, 'state.saved').length, 1)
  assert.deepEqual(
    (testNamed(run, 'shows the account').hostChecks ?? []).map((entry) => [entry.check, entry.status]),
    [
      [{ kind: 'address', origin: app.url, path: { pattern: '^\\/ACCOUNT$', flags: 'i' } }, 'passed'],
      [{ kind: 'text', text: 'SIGNED IN AS ALICE', ignoreCase: true }, 'passed'],
      [{ kind: 'text', text: 'Signed out', absent: true }, 'passed'],
    ],
  )

  const wrong = testNamed(run, 'saves a task and ends on the account page')
  assert.deepEqual([wrong.status, wrong.failure?.class], ['failed', 'host_check_failed'])
  assert.deepEqual(hostCheckStatuses(run, 'saves a task and ends on the account page'), ['failed', 'failed', 'passed', 'failed', 'passed', 'failed'])
  assert.equal(
    wrong.failure?.message,
    `The address check on web failed: the page is on ${app.url}/account, expected ${app.url}/. Looked ${wrong.failure?.details?.['attempts']} times in 300 ms.`,
  )
  const also = wrong.failure?.details?.['also']
  assert.equal(typeof also === 'string' ? also.split('\n').length : 0, 3)
  assert.equal(eventsOf(run.events, 'assertion.passed').filter((event) => event.testId === wrong.testId).length, 2)
  const [screenshot] = wrong.evidence
  assert.ok(screenshot !== undefined)
  assert.deepEqual([...readFileSync(join(run.output, screenshot.path)).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47])
  const order = run.events.filter((event) => 'testId' in event && event.testId === wrong.testId).map((event) => event.type)
  assert.ok(order.lastIndexOf('host_check.failed') < order.indexOf('evidence.captured'))

  const own = testNamed(run, 'fails its own check')
  assert.deepEqual([own.status, own.failure?.class, own.hostChecks], [
    'failed',
    'check_failed',
    [{ check: { kind: 'text', text: 'Release checklist' }, app: 'web', status: 'not_run' }],
  ])
  assert.ok(!eventsOf(run.events, 'host_check.passed').some((event) => event.testId === own.testId))
  assert.deepEqual(Object.keys(eventsOf(run.events, 'run.started')[0]?.options.hostChecks ?? {}).length, 5)
  assert.deepEqual(filesHolding(run.output, TASK_APP_PASSWORD), [])

  const report = await runCli(t, ['inspect', run.output], { env: { NO_COLOR: '1' } })
  assert.equal(report.exit.code, 0, report.stderr)
  assert.match(report.stdout, /\n {4}Host check failed {2}address on web\n {4}Expected {9}http:\/\/127\.0\.0\.1:\d+\/\n {4}Page {13}"Account" at http:\/\/127\.0\.0\.1:\d+\/account\n/)
  assert.match(report.stdout, /\n {4}Not run {10}host check text on web: "Release checklist"\n/)
  assert.match(report.stdout, /\n {2}Host checks {2}4 failed · 10 passed · 1 not run\n/)
  assert.doesNotMatch(report.stdout, /Rerun|retest run/)
  assert.equal(report.stdout.match(/\n {4}Inspect {10}npx retest inspect /g)?.length, 2)
  const timeline = await runCli(t, ['inspect', run.output, '--test', wrong.testId], { env: { NO_COLOR: '1' } })
  assert.match(
    timeline.stdout,
    /✓ toHaveText getByTestId\('account'\) [^\n]*\n +looked 1 time, passed on o\d+: 1 match, text "Signed out"\n +(?:\d+ ms|\d+(?:\.\d+)?s) {2}web {2}✗ host check address: http:\/\/127\.0\.0\.1:\d+\/ {2}[^\n]*host_check_failed\n +page "Account" at http:\/\/127\.0\.0\.1:\d+\/account\n/,
  )
})

test('host checks: a key naming no selected test or file, or an app the test does not use, stops the run before any browser starts', async (t) => {
  const app = await openApp(t)
  const origin = JSON.stringify(app.url)
  const badKeysRoot = await hostChecksProject(t, app.url, {
    files: [hostTasksFile],
    options: `selection: { grep: 'saves' },
    hostChecks: {
      '${hostTasksFile} > fails its own check': [{ kind: 'text', text: 'Release checklist' }],
      'tests/task.retest.ts': [{ kind: 'address', origin: ${origin} }],
    },`,
  })
  const badKeys = await runHostChecksScript(t, badKeysRoot)
  assert.equal(badKeys.exit.code, 2, badKeys.stderr)
  assert.equal(badKeys.result?.failure?.class, 'usage')
  assert.equal(
    badKeys.result?.failure?.message,
    [
      'The host checks have 2 problems:',
      `  hostChecks["${hostTasksFile} > fails its own check"]: names no test this run will run, and no file one comes from. Keys are test ids, such as "${hostTasksFile} > saves a task", or files as the run lists them.`,
      '  hostChecks["tests/task.retest.ts"]: names no test this run will run, and no file one comes from.',
    ].join('\n'),
  )
  assert.deepEqual(eventsOf(badKeys.events, 'browser.started'), [])

  const badAppRoot = await hostChecksProject(t, app.url, {
    files: [hostTasksFile],
    options: `hostChecks: { '${hostTasksFile} > saves a task': [{ kind: 'text', text: 'Release checklist', app: 'admin' }] },`,
  })
  const badApp = await runHostChecksScript(t, badAppRoot)
  assert.equal(badApp.exit.code, 2, badApp.stderr)
  assert.deepEqual(badApp.result?.failure, {
    class: 'usage',
    message: `hostChecks["${hostTasksFile} > saves a task"][0].app: "admin" is not an app of "${hostTasksFile} > saves a task", which uses web.`,
  })
  assert.deepEqual(eventsOf(badApp.events, 'browser.started'), [])
  assert.equal(app.requests(), 0)
  assert.ok(!badAppRoot.startsWith(repositoryRoot))
})
