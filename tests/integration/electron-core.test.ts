import type { TestContext } from 'node:test'
import type { RequestRecord } from '../fixtures/cross-platform/service/request-log.ts'
import type { WindowsRecord } from '../../src/driver/electron.ts'
import type { VerifyResult } from '../../src/protocol/verify.ts'
import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { SEEDED_ACCOUNTS } from '../fixtures/cross-platform/service/accounts.ts'
import { parseRequestRecord } from '../fixtures/cross-platform/service/request-log.ts'
import { launchElectron } from '../../src/driver/playwright/index.ts'
import { slug, targetBrowserLogFile } from '../../src/protocol/run-folder.ts'
import { parse, s } from '../../src/protocol/schema.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { variantKey } from '../../src/protocol/variant.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { budgets, eventsOf, filesHolding, freePort, repositoryRoot, resultOf, runCli, runProject, scratchFolder, testNamed, writeFiles, writeProject } from './cli-harness.ts'
import { endService } from './service-teardown.ts'

// Electron core integration tests: CLI locators/actions/checks/windows/data folders/secrets/logging,
// Electron reach boundaries (first window vs popup recording & diagnostics, no baseline screenshot),
// and the cross-app Electron + web sync flow against the cross-platform fixture service.

const electronVersion = '44.5.1'
const givenBinary = process.env['RETEST_TEST_ELECTRON']
const electronBinary = givenBinary ?? join(homedir(), 'Library/Caches/retest-proofs/electron', electronVersion, 'dist/Electron.app/Contents/MacOS/Electron')
const unverified =
  process.platform !== 'darwin' && givenBinary === undefined
    ? `unverified: RETEST_TEST_ELECTRON is not set, and Retest has no route yet to an Electron build on ${process.platform}, so no Electron app was run`
    : false
const reachUnverified =
  process.platform === 'linux'
    ? 'unverified: Retest refuses every Electron app on Linux, so no Electron app was run'
    : unverified
const missingBinary = `No Electron binary at ${electronBinary}. Unpack the darwin-arm64 release of Electron ${electronVersion} into its dist folder with ditto -x -k, or set RETEST_TEST_ELECTRON to an Electron binary.`
const fixtureApp = join(repositoryRoot, 'tests/fixtures/electron')
const firstPage = pathToFileURL(join(fixtureApp, 'renderer/index.html')).href
const fakeJudge = fileURLToPath(new URL('../support/fake-evaluator.ts', import.meta.url))
const judgeKey = 'judge-key-for-the-electron-run-5c2e'
const electronPassword = 'electron-secret-7d41f0'

const names = {
  flow: 'creates tasks and checks them with the locators, actions and checks of a browser',
  hidden: 'the variables Retest hides never reach the app, and others do',
  fresh: 'each test gets a new launch of the app, with none of the tasks before it',
  secondWindow: 'a second window is recorded while the first stays the page',
  wrong: 'the total the app shows wrong on purpose fails its check',
  goto: 'goto is refused by name',
  secret: 'a secret is not typed into a window on a file address',
  closed: 'once the app closes its first window, no other window is reachable',
} as const

const coreConfig = `import { defineConfig, electron, env } from 'retest'

export default defineConfig({
  apps: {
    desktop: electron({
      executablePath: ${JSON.stringify(electronBinary)},
      appPath: ${JSON.stringify(fixtureApp)},
      args: ['--show-variables=RETEST_ELECTRON_JUDGE_KEY,RETEST_ELECTRON_VISIBLE,ELECTRON_RUN_AS_NODE'],
    }),
  },
  secrets: { password: env('RETEST_ELECTRON_PASSWORD') },
  evaluation: { judges: { fake: { adapter: ${JSON.stringify(fakeJudge)}, credentials: { apiKey: env('RETEST_ELECTRON_JUDGE_KEY') }, accepts: ['text'] } } },
})
`

const coreTests = `import { setTimeout as sleep } from 'node:timers/promises'
import { expect, secret, test } from 'retest'

test(${JSON.stringify(names.flow)}, async ({ page }) => {
  await expect(page).toHaveURL(${JSON.stringify(firstPage)})
  await expect(page).toHaveTitle('Tasks')
  await page.getByLabel('Title').fill('Release checklist')
  await page.getByRole('button', { name: 'Add task' }).click()
  await page.getByTestId('task-title').fill('Write notes')
  await page.getByTestId('task-title').press('Enter')
  await expect(page.getByTestId('task-item')).toHaveCount(2)
  await expect(page.getByTestId('task-name').first()).toHaveText('Release checklist')
  await expect(page.getByTestId('task-id').nth(1)).toHaveText('t2')
  await page.getByRole('checkbox', { name: 'Done: Release checklist' }).check()
  await expect(page.getByRole('checkbox', { name: 'Done: Release checklist' })).toBeChecked()
  await expect(page.getByRole('checkbox', { name: 'Done: Write notes' })).not.toBeChecked()
  await expect(page.getByTestId('task-total')).toHaveText('2 tasks')
  await page.reload()
  await expect(page.getByTestId('task-item')).toHaveCount(2)
  await page.getByText('About').click()
  await expect(page.getByTestId('about-text')).toBeVisible()
  await expect(page).toHaveTitle('About')
  await page.goBack()
  await expect(page.getByTestId('task-total')).toHaveText('2 tasks')
  await page.goForward()
  await expect(page).toHaveTitle('About')
})

test(${JSON.stringify(names.hidden)}, async ({ page }) => {
  await expect(page.getByTestId('variable-RETEST_ELECTRON_JUDGE_KEY')).toHaveText('absent')
  await expect(page.getByTestId('variable-ELECTRON_RUN_AS_NODE')).toHaveText('absent')
  await expect(page.getByTestId('variable-RETEST_ELECTRON_VISIBLE')).toHaveText('present')
})

test(${JSON.stringify(names.fresh)}, async ({ page }) => {
  await expect(page.getByTestId('task-total')).toHaveText('0 tasks')
  await expect(page.getByTestId('task-item')).toHaveCount(0)
})

test(${JSON.stringify(names.secondWindow)}, async ({ page }) => {
  await page.getByTestId('open-second-window').click()
  await sleep(500)
  await page.getByLabel('Title').fill('After the second window')
  await page.getByRole('button', { name: 'Add task' }).click()
  await expect(page.getByTestId('task-name')).toHaveText('After the second window')
})

test(${JSON.stringify(names.wrong)}, async ({ page }) => {
  await page.getByLabel('Title').fill('Release checklist')
  await page.getByRole('button', { name: 'Add task' }).click()
  await expect(page.getByTestId('task-total')).toHaveText('1 task')
  await expect(page.getByTestId('wrong-total')).toHaveText('1 task')
})

test(${JSON.stringify(names.goto)}, async ({ page }) => {
  await page.goto('https://example.test/')
})

test(${JSON.stringify(names.secret)}, async ({ page }) => {
  await page.getByLabel('Title').fill(secret('password'))
})

test(${JSON.stringify(names.closed)}, async ({ page }) => {
  await page.getByTestId('open-second-window').click()
  await page.getByTestId('close-window').click()
  await sleep(1000)
  await page.getByRole('button', { name: 'Add task' }).click()
})
`

const coreEnvironment = {
  RETEST_ELECTRON_JUDGE_KEY: judgeKey,
  RETEST_ELECTRON_VISIBLE: 'yes',
  RETEST_ELECTRON_PASSWORD: electronPassword,
  ELECTRON_RUN_AS_NODE: '1',
}

function binaryVersions(): { electron: string; chrome: string } {
  const printed = execFileSync(electronBinary, ['-p', 'JSON.stringify({ electron: process.versions.electron, chrome: process.versions.chrome })'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: defaultTimeouts.setup,
  })
  const parsed: unknown = JSON.parse(printed)
  assert.ok(typeof parsed === 'object' && parsed !== null && 'electron' in parsed && 'chrome' in parsed)
  const { electron, chrome } = parsed
  assert.ok(typeof electron === 'string' && typeof chrome === 'string')
  return { electron, chrome }
}

function launchesFolder(run: FinishedRun): string {
  return join(run.output, 'electron', slug(variantKey({ desktop: 'electron' })))
}

const count = s.number({ integer: true, min: 0 })
const windowsSchema = s.object({
  app: s.string(),
  target: s.string(),
  launch: count,
  pid: count,
  windows: s.array(s.object({ window: count, reachable: s.boolean(), openedMs: count, existing: s.optional(s.literal(true)), opener: s.optional(count), page: s.optional(s.string()), closedMs: s.optional(count) })),
  notes: s.optional(s.array(s.string())),
})

function windowsRecords(run: FinishedRun): WindowsRecord[] {
  const folder = launchesFolder(run)
  const records = readdirSync(folder)
    .map((launch) => join(folder, launch, 'windows.json'))
    .filter((file) => existsSync(file))
    .map((file) => {
      const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
      const parsed = parse(windowsSchema, value)
      assert.ok(parsed.ok, `${file} holds a windows record: ${parsed.ok ? '' : JSON.stringify(parsed.issues)}`)
      return parsed.value
    })
  return records.sort((first, second) => first.launch - second.launch)
}

function processesNaming(path: string): string {
  try {
    return execFileSync('pgrep', ['-fl', path], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

function dataFolders(run: FinishedRun): string[] {
  const log = readFileSync(join(run.output, targetBrowserLogFile(variantKey({ desktop: 'electron' }))), 'utf8')
  return [...log.matchAll(/^user data in (.+)$/gm)].map((match) => match[1] ?? '')
}

function renderHuman(run: FinishedRun): string {
  assert.ok(run.result !== undefined)
  let text = ''
  const writer = { write: (chunk: string): void => { text += chunk } }
  const reporter = createHumanReporter({ stdout: writer, stderr: writer, color: false, runFolder: run.output })
  for (const event of run.events) reporter.onEvent(event)
  reporter.onRunEnd(run.result)
  return text
}

test('an Electron app is driven through the same locators, actions and checks as Chrome, and nothing of it is left running', { timeout: 240_000, skip: unverified }, async (t) => {
  assert.ok(existsSync(electronBinary), missingBinary)
  const versions = binaryVersions()
  assert.equal(versions.electron, electronVersion)
  const root = await writeProject(t, { 'retest.config.ts': coreConfig, 'tests/desktop.retest.ts': coreTests })
  const run = await runProject(t, root, { env: coreEnvironment, timeouts: budgets() })

  const outcomes = Object.fromEntries(Object.values(names).map((name) => [name, [testNamed(run, name).status, testNamed(run, name).failure?.class ?? null]]))
  assert.deepEqual(outcomes, {
    [names.flow]: ['passed', null],
    [names.hidden]: ['passed', null],
    [names.fresh]: ['passed', null],
    [names.secondWindow]: ['passed', null],
    [names.wrong]: ['failed', 'check_failed'],
    [names.goto]: ['failed', 'not_actionable'],
    [names.secret]: ['failed', 'not_actionable'],
    [names.closed]: ['error', 'session_lost'],
  }, Object.values(names).map((name) => `${name}: ${testNamed(run, name).failure?.message ?? 'no failure'} (line ${testNamed(run, name).failure?.location?.line ?? '?'})`).join('\n'))
  assert.equal(run.exit.code, 1, `a failed check decides the exit code before the errors do. ${run.stderr}`)

  const late = "the app's window was already showing its page when capture began, so what the page logged or loaded before then was not captured"
  const [captured] = testNamed(run, names.flow).diagnostics ?? []
  assert.ok(captured !== undefined && captured.console.state === 'partial' && captured.network.state === 'partial', JSON.stringify(captured))
  assert.deepEqual([captured.console.reason, captured.network.reason], [late, late])
  assert.deepEqual([captured.app, captured.console.entries, captured.console.errors], ['desktop', 2, 0])
  assert.ok(captured.network.requests > 0, 'the reload and the link loaded files the network capture saw')
  for (const kind of [captured.scope?.console, captured.scope?.network]) assert.deepEqual(kind?.notCovered.slice(-2), ['main_process', 'other_windows'])
  const [startLine] = readFileSync(join(run.output, captured.path ?? ''), 'utf8').split('\n')
  const captureStart: unknown = JSON.parse(startLine ?? '')
  assert.ok(typeof captureStart === 'object' && captureStart !== null && 'scope' in captureStart)
  assert.deepEqual(captureStart.scope, captured.scope)
  assert.match(captured.scope?.reason ?? '', /^Retest does not capture the console or the requests of an Electron app's main process\./)

  const flow = testNamed(run, names.flow)
  const [firstLook] = eventsOf(run.events, 'assertion.passed').filter((event) => event.testId === flow.testId && event.matcher === 'toHaveURL')
  assert.equal(firstLook?.pageUrl, firstPage)
  const firstNavigation = eventsOf(run.events, 'navigation').find((event) => event.testId === flow.testId)
  assert.ok(firstNavigation === undefined || firstNavigation.sequence > (firstLook?.sequence ?? Infinity))

  const wrong = testNamed(run, names.wrong)
  const wrongFailure = eventsOf(run.events, 'assertion.failed').find((event) => event.testId === wrong.testId)
  assert.ok(wrongFailure !== undefined)
  assert.deepEqual(
    [wrongFailure.matcher, wrongFailure.expected, wrongFailure.actual],
    ['toHaveText', { text: '1 task', truncated: false, length: 6 }, { text: '2 tasks', truncated: false, length: 7 }],
  )
  const [screenshot] = wrong.evidence
  assert.ok(screenshot !== undefined, 'the failure has a screenshot of the window')
  assert.deepEqual([...readFileSync(join(run.output, screenshot.path)).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47])

  assert.match(testNamed(run, names.goto).failure?.message ?? '', /^Could not open https:\/\/example\.test\/: net::ERR_NAME_NOT_RESOLVED/)
  assert.match(testNamed(run, names.secret).failure?.message ?? '', /^Refused: R1 secret-stays-out\nRetest did not type the secret "password"/)
  assert.deepEqual(filesHolding(run.output, electronPassword), [], 'the secret reached no file of the run, the app data included')
  assert.match(testNamed(run, names.closed).failure?.message ?? '', /The Electron app closed its first window, which was the test's page; only a window page\.popup\(\) gave the test is still within its reach\.$/)

  const started = eventsOf(run.events, 'browser.started')
  assert.equal(started.length, 8, 'one launch for each test')
  assert.deepEqual(started.map((event) => event.instance), [undefined, 2, 3, 4, 5, 6, 7, 8])
  for (const event of started) {
    assert.deepEqual([event.product, event.version, event.app, event.executablePath], ['Electron', electronVersion, 'desktop', electronBinary])
    assert.deepEqual(event.target, { name: 'electron', electron: { version: versions.electron, chromium: versions.chrome } })
    assert.match(event.userAgent, new RegExp(`Electron/${electronVersion.replaceAll('.', '\\.')}`))
  }
  assert.equal(new Set(started.map((event) => event.pid)).size, 8)
  assert.deepEqual(resultOf(run).browsers, [
    { product: 'Electron', version: electronVersion, executablePath: electronBinary, app: 'desktop', target: { name: 'electron', electron: { version: versions.electron, chromium: versions.chrome } } },
  ])
  for (const event of eventsOf(run.events, 'test.started')) {
    assert.deepEqual(
      event.execution?.sessions.map(({ app, engine, product, version }) => ({ app, engine, product, version })),
      [{ app: 'desktop', engine: 'chromium', product: 'Electron', version: electronVersion }],
    )
  }

  const records = windowsRecords(run)
  assert.deepEqual(records.map((record) => [record.launch, record.pid]), started.map((event, index) => [index + 1, event.pid]))
  const withSecond = records.filter((record) => record.windows.length === 2)
  assert.equal(withSecond.length, 2)
  for (const record of withSecond) {
    assert.deepEqual(record.windows.map(({ window, reachable }) => ({ window, reachable })), [{ window: 1, reachable: true }, { window: 2, reachable: false }])
  }
  const closedFirst = records.find((record) => record.windows[0]?.closedMs !== undefined)
  assert.ok(closedFirst !== undefined && closedFirst.windows.length === 2)
  const log = readFileSync(join(run.output, targetBrowserLogFile(variantKey({ desktop: 'electron' }))), 'utf8')
  assert.match(log, /\[retest\] the app opened window 2, from its main process; a test reaches it only through page\.popup\(\)/)
  assert.match(log, /\[retest\] the app closed its first window, which was the test's page/)

  const folders = dataFolders(run)
  assert.equal(new Set(folders).size, 8)
  for (const folder of folders) {
    const name = basename(folder)
    assert.match(name, /^retest-profile-\d+-/)
    assert.equal(existsSync(folder), false)
    assert.equal(processesNaming(name), '')
  }
  for (const record of records) assert.deepEqual(readdirSync(join(launchesFolder(run), String(record.launch))), ['windows.json'])
  for (const { pid } of started) {
    assert.throws(() => process.kill(pid, 0), (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ESRCH')
  }
  for (const event of eventsOf(run.events, 'test.started')) {
    assert.deepEqual(event.execution?.startingState.map(({ app, browserStorage }) => ({ app, browserStorage })), [{ app: 'desktop', browserStorage: 'fresh' }])
  }

  const human = renderHuman(run)
  assert.match(human, new RegExp(`started desktop=electron  Electron ${electronVersion.replaceAll('.', '\\.')} · Chromium ${versions.chrome.replaceAll('.', '\\.')}`))
  assert.match(human, /desktop=electron \(Electron\)/)
  assert.match(human, /Check failed\s+toHaveText/)
})

test("a data folder the config names is the app's from one launch to the next: Retest leaves it, and records it as reused", { timeout: 120_000, skip: unverified }, async (t) => {
  assert.ok(existsSync(electronBinary), missingBinary)
  const named = join(await scratchFolder(t, 'retest-electron-data-'), 'kept', 'desktop-data')
  mkdirSync(named, { recursive: true })
  writeFileSync(join(named, 'mine.txt'), 'the tester put this here\n')
  const reported = realpathSync(named)
  const root = await writeProject(t, {
    'retest.config.ts': coreConfig.replace(`appPath: ${JSON.stringify(fixtureApp)},`, `appPath: ${JSON.stringify(fixtureApp)},\n      userDataDir: ${JSON.stringify(named)},`),
    'tests/desktop.retest.ts': `import { expect, test } from 'retest'

test('opens on the named folder', async ({ page }) => {
  await expect(page.getByTestId('task-total')).toHaveText('0 tasks')
})

test('opens on it again', async ({ page }) => {
  await expect(page.getByTestId('task-total')).toHaveText('0 tasks')
})
`,
  })
  const run = await runProject(t, root, { env: coreEnvironment })
  assert.equal(run.exit.code, 0, run.stderr)
  assert.deepEqual(dataFolders(run), [reported, reported])
  assert.equal(existsSync(join(named, 'Local State')), true)
  assert.equal(readFileSync(join(named, 'mine.txt'), 'utf8'), 'the tester put this here\n')
  for (const event of eventsOf(run.events, 'test.started')) {
    assert.deepEqual(event.execution?.startingState.map(({ app, browserStorage }) => ({ app, browserStorage })), [{ app: 'desktop', browserStorage: 'reused' }])
  }
  assert.equal(processesNaming(named), '')
  const lasting = (entry: string): boolean => !/-(wal|shm|journal)$/.test(entry)
  const entries = readdirSync(named).filter(lasting).sort()
  const again = await runProject(t, root, { env: coreEnvironment, args: ['--grep', 'opens on it again'] })
  assert.equal(again.exit.code, 0, again.stderr)
  assert.deepEqual(readdirSync(named).filter((entry) => entries.includes(entry)).sort(), entries)
  assert.equal(readFileSync(join(named, 'mine.txt'), 'utf8'), 'the tester put this here\n')
  assert.equal(processesNaming(named), '')
})

test('an Electron target whose binary is missing fails setup by name, and no browser stands in', { timeout: 60_000 }, async (t) => {
  const missing = join(fixtureApp, 'no-such-binary', 'Electron')
  const root = await writeProject(t, {
    'retest.config.ts': coreConfig.replace(JSON.stringify(electronBinary), JSON.stringify(missing)),
    'tests/desktop.retest.ts': `import { expect, test } from 'retest'

test('needs the app', async ({ page }) => {
  await expect(page.getByTestId('task-total')).toHaveText('0 tasks')
})
`,
  })
  const run = await runProject(t, root, { env: coreEnvironment })
  assert.equal(run.exit.code, 2, run.stderr)
  const needed = testNamed(run, 'needs the app')
  assert.equal(needed.status, 'not_run')
  const give = process.platform === 'win32' ? "Give the Electron binary: electron.exe in Electron's own build." : 'Give the Electron binary, inside Electron.app on macOS: Electron.app/Contents/MacOS/Electron.'
  const refused = process.platform === 'linux'
    ? 'Retest runs the Electron app desktop on macOS and Windows, and not yet on Linux, so it started nothing. Run this target on a Mac or a Windows machine.'
    : `No Electron binary at ${missing}. ${give}`
  assert.deepEqual(needed.failure, { class: 'setup_failed', message: refused })
  assert.deepEqual(eventsOf(run.events, 'browser.started'), [])
})

test("the window's first address is known before input, and a secret is typed on the origin secretOrigins names", { timeout: 120_000, skip: unverified }, async (t) => {
  assert.ok(existsSync(electronBinary), missingBinary)
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const served = coreConfig
    .replace("args: ['--show-variables=", `args: ['--serve=${port}', '--show-variables=`)
    .replace("secrets: { password: env('RETEST_ELECTRON_PASSWORD') },", `secrets: { password: env('RETEST_ELECTRON_PASSWORD') },\n  secretOrigins: { password: [${JSON.stringify(origin)}] },`)
  assert.notEqual(served, coreConfig)
  const name = 'types the secret on the window it opened'
  const root = await writeProject(t, {
    'retest.config.ts': served,
    'tests/desktop.retest.ts': `import { expect, secret, test } from 'retest'

test(${JSON.stringify(name)}, async ({ page }) => {
  await page.getByLabel('Title').fill(secret('password'))
  await expect(page).toHaveURL('${origin}/index.html')
  expect(await page.url()).toBe('${origin}/index.html')
  await page.getByRole('button', { name: 'Add task' }).click()
  await expect(page.getByTestId('task-total')).toHaveText('1 task')
})
`,
  })
  const run = await runProject(t, root, { env: coreEnvironment })
  assert.equal(run.exit.code, 0, `${run.stdout}\n${run.stderr}`)
  assert.equal(testNamed(run, name).status, 'passed')
  const look = eventsOf(run.events, 'assertion.passed').find((event) => event.matcher === 'toHaveURL')
  assert.equal(look?.pageUrl, `${origin}/index.html`)
  assert.equal(eventsOf(run.events, 'action.completed')[0]?.command, 'fill')
  assert.deepEqual(eventsOf(run.events, 'action.completed').filter((event) => ['goto', 'reload', 'goBack', 'goForward'].includes(event.command)), [])
  const fill = eventsOf(run.events, 'action.completed').find((event) => event.command === 'fill')
  assert.ok(fill !== undefined)
  for (const navigation of eventsOf(run.events, 'navigation')) {
    assert.equal(navigation.url, `${origin}/index.html`)
    assert.equal(navigation.cause, 'page')
    assert.equal(navigation.document, 'new')
    assert.ok(navigation.sequence < fill.sequence)
  }
  assert.ok(look !== undefined && fill.sequence < look.sequence)
  assert.deepEqual(filesHolding(run.output, electronPassword), [])
  for (const folder of dataFolders(run)) assert.equal(processesNaming(basename(folder)), '')
})

test("what the app prints of a typed secret reaches its log as the placeholder, and Electron's own logging is withheld", { timeout: 60_000, skip: unverified }, async (t) => {
  assert.ok(existsSync(electronBinary), missingBinary)
  const folder = await scratchFolder(t, 'retest-electron-redact-')
  const typed = 'typed-secret-value-6c1d'
  const saved = process.env['ELECTRON_ENABLE_LOGGING']
  process.env['ELECTRON_ENABLE_LOGGING'] = '1'
  t.after(() => {
    if (saved === undefined) delete process.env['ELECTRON_ENABLE_LOGGING']
    else process.env['ELECTRON_ENABLE_LOGGING'] = saved
  })
  const logFile = join(folder, 'electron.log')
  const app = await launchElectron(
    {
      executablePath: electronBinary,
      appPath: fixtureApp,
      args: ['--echo-typed'],
      windowsFile: join(folder, 'windows.json'),
      logFile,
      app: 'desktop',
      target: 'electron',
      launch: 1,
      redact: (text) => text.replaceAll(typed, '{{password}}'),
    },
    defaultTimeouts.setup,
  )
  try {
    const page = await app.newPage({}, defaultTimeouts.setup)
    const filled = await page.execute({ kind: 'fill', locator: { by: 'testId', value: 'task-title' }, value: typed }, defaultTimeouts.action)
    assert.equal(filled.ok, true, JSON.stringify(filled))
    const clicked = await page.execute({ kind: 'click', locator: { by: 'testId', value: 'add-task' } }, defaultTimeouts.action)
    assert.equal(clicked.ok, true, JSON.stringify(clicked))
    let total: string | null = null
    for (let look = 0; look < 30 && total !== '1 task'; look += 1) {
      const shown = await page.execute({ kind: 'observe', locator: { by: 'testId', value: 'task-total' } }, defaultTimeouts.action)
      total = shown.ok && shown.kind === 'observe' ? shown.observation.text : null
      if (total !== '1 task') await delay(100)
    }
    assert.equal(total, '1 task')
  } finally {
    await app.close(defaultTimeouts.cleanup)
  }
  const log = readFileSync(logFile, 'utf8')
  assert.match(log, /^typed: \{\{password\}\}$/m)
  assert.equal(log.includes(typed), false)
  assert.equal(log.includes('The list holds 1 task.'), false)
})

// Electron reach boundaries.

const deskMain = `import { app, BrowserWindow } from 'electron'
import { fileURLToPath } from 'node:url'
app.on('browser-window-created', () => console.log('main process line: a window was made'))
app.whenReady().then(() => {
  const window = new BrowserWindow({ width: 640, height: 480 })
  void window.loadFile(fileURLToPath(new URL('./index.html', import.meta.url)))
})
app.on('window-all-closed', () => app.quit())
`
const deskPage = `<!doctype html><meta charset="utf-8"><title>Desk</title>
<p data-testid="status">Ready</p>
<button type="button">Open notes</button>
<script>
document.querySelector('button').addEventListener('click', () => {
  console.log('first window line')
  window.open('notes.html')
  document.querySelector('[data-testid=status]').textContent = 'Notes opened'
})
</script>`
const notesPage = `<!doctype html><meta charset="utf-8"><title>Notes</title>
<p data-testid="notes">Notes</p>
<script>console.log('notes window line')</script>`

const reachNames = { opened: 'opens notes in a second window', compared: 'compares the window with a baseline' } as const
const reachTests = `import { expect, test } from 'retest'

test(${JSON.stringify(reachNames.opened)}, async ({ page }) => {
  const notes = await page.popup(() => page.getByRole('button', { name: 'Open notes' }).click())
  await expect(notes.getByTestId('notes')).toHaveText('Notes')
  await expect(page.getByTestId('status')).toHaveText('Notes opened')
})

test(${JSON.stringify(reachNames.compared)}, async ({ page }) => {
  await expect(page).toHaveScreenshot('desk.png')
})
`

test("an Electron app's first window is captured and recorded, a second window is driven but neither, and no window is compared with a baseline, each said by name", { timeout: 240_000, skip: reachUnverified }, async (t) => {
  const root = await writeProject(t, {
    'app/package.json': JSON.stringify({ name: 'retest-reach-desk', private: true, main: 'main.mjs' }),
    'app/main.mjs': deskMain,
    'app/index.html': deskPage,
    'app/notes.html': notesPage,
    'tests/reach.retest.ts': reachTests,
  })
  const config = `{ apps: { desk: electron({ executablePath: ${JSON.stringify(electronBinary)}, appPath: ${JSON.stringify(join(root, 'app'))} }) }, recording: { record: true, fps: 10, size: { width: 320, height: 240 } } }`
  await writeFiles(root, { 'retest.config.ts': `import { defineConfig, electron } from 'retest'\n\nexport default defineConfig(${config})\n` })
  const run = await runProject(t, root, { timeouts: budgets() })

  const opened = testNamed(run, reachNames.opened)
  assert.deepEqual([opened.status, opened.failure?.message ?? null], ['passed', null], run.stderr)

  const recordings = opened.recordings ?? []
  assert.deepEqual(recordings.map((recording) => recording.app), ['desk', 'desk/popup-1'])
  assert.equal(recordings[1]?.status, 'unavailable')
  assert.deepEqual(recordings[1]?.gaps, [{ code: 'no_frame_source', message: "Retest records an Electron app's first window only, so it did not record this window.", app: 'desk/popup-1', sessionId: `${opened.attemptId}:desk/popup-1` }])
  assert.ok(recordings[0]?.status === 'complete' || recordings[0]?.gaps?.every((gap) => !gap.message.startsWith('Retest records')), JSON.stringify(recordings[0]))

  const summaries = opened.diagnostics ?? []
  const sessionOf = (sessionId: string): string => sessionId.slice(sessionId.indexOf(':') + 1)
  const [first] = summaries
  assert.ok(first !== undefined && sessionOf(first.sessionId) === 'desk', JSON.stringify(summaries))
  assert.equal(first.console.state, 'partial')
  for (const kind of [first.scope?.console, first.scope?.network]) assert.deepEqual(kind?.notCovered.slice(-2), ['main_process', 'other_windows'])
  const captured = readFileSync(join(run.output, first.path ?? ''), 'utf8')
  assert.ok(captured.includes('first window line'))
  assert.equal(captured.includes('notes window line'), false)
  assert.equal(captured.includes('main process line'), false)
  const log = readFileSync(join(run.output, targetBrowserLogFile(variantKey({ desk: 'electron' }))), 'utf8')
  assert.ok(log.includes('main process line: a window was made'))
  assert.deepEqual(summaries.slice(1).map((summary) => [sessionOf(summary.sessionId), summary.console.state]), [['desk/popup-1', 'not_captured']])

  const compared = testNamed(run, reachNames.compared)
  assert.deepEqual([compared.status, compared.failure?.class, compared.failure?.message], ['error', 'unsupported', 'Retest compares pictures of browser pages, and not of an Electron window yet, so it took no picture.'])
})

// Electron + Web cross-app flow against the cross-platform fixture service.

const serverScript = join(repositoryRoot, 'tests/fixtures/cross-platform/service/server.ts')
const [ada] = SEEDED_ACCOUNTS
assert.ok(ada !== undefined && ada.id === 'ada')
const flowPassword = ada.password
const syncDelayMs = 1000
const flowEnvironment = { RETEST_ELECTRON_FLOW_PASSWORD: flowPassword }
const flowTimeouts = budgets({ assertion: 6000, test: 40_000 })
const flowName = 'creates a task in Electron, marks it done on the web, and sees it done in Electron'

const flowTestSource = `import { randomUUID } from 'node:crypto'
import { expect, secret, test } from 'retest'

test(${JSON.stringify(flowName)}, { apps: ['desktop', 'web'] }, async ({ desktop, web }) => {
  const title = 'Release checklist ' + randomUUID().slice(0, 8)
  await desktop.getByTestId('account').fill('ada')
  await desktop.getByTestId('password').fill(secret('password'))
  await desktop.getByTestId('sign-in').click()
  await expect(desktop.getByTestId('signed-in-account')).toHaveText('ada')
  await desktop.getByTestId('new-task-title').fill(title)
  await desktop.getByTestId('create-task').click()
  await expect(desktop).toHaveURL(/\\/electron\\/tasks\\/task-[0-9a-f]{12}$/)
  const id = /\\/tasks\\/(task-[0-9a-f]{12})$/.exec(await desktop.url())?.[1]
  if (id === undefined) throw new Error('The window names no task: ' + (await desktop.url()))
  await expect(desktop.getByTestId('created-task-id')).toHaveText(id)
  await expect(desktop.getByTestId('task-state-' + id)).toHaveText('Open')

  await web.goto('/')
  await web.getByTestId('account').fill('ada')
  await web.getByTestId('password').fill(secret('password'))
  await web.getByTestId('sign-in').click()
  await expect(web.getByTestId('signed-in-account')).toHaveText('ada')
  await expect(web.getByTestId('task-title-' + id)).toHaveText(title)
  await web.goto('/tasks/' + id)
  await expect(web.getByTestId('selected-task-id')).toHaveText(id)
  await expect(web.getByTestId('selected-task-title')).toHaveText(title)
  await expect(web.getByTestId('selected-task-state')).toHaveText('Open')
  await web.getByTestId('edit-done').check()
  await web.getByTestId('save-task').click()
  await expect(web.getByTestId('selected-task-state')).toHaveText('Done')

  await expect(desktop.getByTestId('task-state-' + id)).toHaveText('Done')
})
`

const signInSource = `import { expect, secret, test } from 'retest'

test('signs in to the service in the Electron window', { apps: ['desktop'] }, async ({ desktop }) => {
  await desktop.getByTestId('account').fill('ada')
  await desktop.getByTestId('password').fill(secret('password'))
  await desktop.getByTestId('sign-in').click()
  await expect(desktop.getByTestId('signed-in-account')).toHaveText('ada')
})
`
const signInBesideWeb = signInSource.replace("{ apps: ['desktop'] }, async ({ desktop })", "{ apps: ['desktop', 'web'] }, async ({ desktop })")
assert.notEqual(signInBesideWeb, signInSource)

type FlowConfigOptions = { service: string; web: boolean; secretOrigins: boolean }

function flowConfigSource({ service, web, secretOrigins }: FlowConfigOptions): string {
  const apps = [
    `desktop: electron({ executablePath: ${JSON.stringify(electronBinary)}, appPath: ${JSON.stringify(fixtureApp)}, args: [${JSON.stringify(`--service=${service}`)}] }),`,
    ...(web ? [`web: chrome({ baseUrl: ${JSON.stringify(service)} }),`] : []),
  ]
  return `import { chrome, defineConfig, electron, env } from 'retest'

export default defineConfig({
  apps: {
    ${apps.join('\n    ')}
  },
  secrets: { password: env('RETEST_ELECTRON_FLOW_PASSWORD') },${secretOrigins ? `\n  secretOrigins: { password: [${JSON.stringify(service)}] },` : ''}
})
`
}

type Service = { url: string; requests(): RequestRecord[] }

async function startService(t: TestContext, flags: readonly string[] = []): Promise<Service> {
  const folder = await scratchFolder(t, 'retest-electron-service-')
  const networkLog = join(folder, 'network.jsonl')
  const args = ['--conditions=retest-source', serverScript, '--port', '0', '--sync-delay-ms', String(syncDelayMs), '--network-log', networkLog, ...flags]
  const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const { pid } = child
  assert.ok(pid !== undefined, 'the service did not start')
  t.after(() => endService(child, 'the task service'))
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (text: string) => { stdout += text })
  child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr += text })
  const end = performance.now() + defaultTimeouts.setup
  for (;;) {
    const url = /^(http:\/\/127\.0\.0\.1:\d+)\n/.exec(stdout)?.[1]
    if (url !== undefined) {
      const requests = (): RequestRecord[] =>
        existsSync(networkLog)
          ? readFileSync(networkLog, 'utf8').split('\n').filter((line) => line !== '').flatMap((line) => parseRequestRecord(line) ?? [])
          : []
      return { url, requests }
    }
    if (performance.now() > end) assert.fail(`the service printed no address within ${defaultTimeouts.setup / 1000} s: ${stderr}`)
    await delay(10)
  }
}

function createdId(run: FinishedRun): string {
  const created = eventsOf(run.events, 'assertion.passed').find((event) => event.locator?.by === 'testId' && event.locator.value === 'created-task-id')
  const id = created?.expected?.text
  assert.ok(id !== undefined && /^task-[0-9a-f]{12}$/.test(id), `the Electron window showed the task it created: ${JSON.stringify(created?.expected)}`)
  return id
}

test('a task created in Electron is opened by its id on the web, marked done there, and seen done in Electron', { timeout: 180_000, skip: unverified }, async (t) => {
  assert.ok(existsSync(electronBinary), missingBinary)
  const service = await startService(t)
  const root = await writeProject(t, { 'retest.config.ts': flowConfigSource({ service: service.url, web: true, secretOrigins: true }), 'tests/flow.retest.ts': flowTestSource })
  const run = await runProject(t, root, { env: flowEnvironment, timeouts: flowTimeouts })

  assert.equal(run.exit.code, 0, `${run.stdout}\n${run.stderr}`)
  assert.equal(testNamed(run, flowName).status, 'passed')
  const id = createdId(run)

  const started = eventsOf(run.events, 'browser.started')
  const desktop = started.filter((event) => event.app === 'desktop')
  const web = started.filter((event) => event.app === 'web')
  assert.equal(desktop.length, 1)
  assert.deepEqual([desktop[0]?.product, desktop[0]?.version, desktop[0]?.target?.electron?.version], ['Electron', electronVersion, electronVersion])
  assert.match(desktop[0]?.target?.electron?.chromium ?? '', /^\d+\.\d+\.\d+\.\d+$/)
  assert.equal(web.length, 1)
  assert.equal(web[0]?.product, 'Chrome')
  assert.equal(web[0]?.target?.electron, undefined)

  const requests = service.requests()
  const made = requests.filter((request) => request.method === 'POST' && request.path === '/api/tasks')
  assert.deepEqual(made.map(({ client, status }) => ({ client, status })), [{ client: 'electron', status: 201 }])
  const changed = requests.filter((request) => request.method === 'PATCH')
  assert.deepEqual(changed.map(({ path, client, status }) => ({ path, client, status })), [{ path: `/api/tasks/${id}`, client: 'web', status: 200 }])
  assert.ok(requests.some((request) => request.method === 'POST' && request.path === '/api/sign-in' && request.client === 'electron' && request.status === 200))

  assert.deepEqual(filesHolding(run.output, flowPassword), [])
  for (const { pid } of desktop) {
    assert.throws(() => process.kill(pid, 0), (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ESRCH')
  }
})

test('when the service never passes changes on to the web, the test fails at the web check, naming the task, and goes no further', { timeout: 180_000, skip: unverified }, async (t) => {
  assert.ok(existsSync(electronBinary), missingBinary)
  const service = await startService(t, ['--broken-sync=web'])
  const root = await writeProject(t, { 'retest.config.ts': flowConfigSource({ service: service.url, web: true, secretOrigins: true }), 'tests/flow.retest.ts': flowTestSource })
  const run = await runProject(t, root, { env: flowEnvironment, timeouts: flowTimeouts })

  assert.equal(run.exit.code, 1, `${run.stdout}\n${run.stderr}`)
  const result = testNamed(run, flowName)
  assert.deepEqual([result.status, result.failure?.class], ['failed', 'not_found'], JSON.stringify(result.failure))
  const id = createdId(run)
  const failed = eventsOf(run.events, 'assertion.failed').filter((event) => event.testId === result.testId)
  assert.equal(failed.length, 1)
  const [check] = failed
  assert.deepEqual(check?.locator, { by: 'testId', value: `task-title-${id}` })
  assert.equal(check?.session, 'web')
  assert.match(result.failure?.message ?? '', new RegExp(id))

  const later = run.events.filter(
    (event) => (event.type.startsWith('action.') || event.type.startsWith('assertion.')) && 'testId' in event && event.testId === result.testId && event.sequence > (check?.sequence ?? Infinity),
  )
  assert.deepEqual(later.map((event) => event.type), [])
  assert.deepEqual(service.requests().filter((request) => request.method === 'PATCH'), [])
  assert.deepEqual(filesHolding(run.output, flowPassword), [])
})

test('the password is typed into the Electron window only when secretOrigins names the service, and refused by name without it', { timeout: 180_000, skip: unverified }, async (t) => {
  assert.ok(existsSync(electronBinary), missingBinary)
  const service = await startService(t)
  const allowed = await writeProject(t, { 'retest.config.ts': flowConfigSource({ service: service.url, web: false, secretOrigins: true }), 'tests/sign-in.retest.ts': signInSource })
  const accepted = await runProject(t, allowed, { env: flowEnvironment, timeouts: flowTimeouts })
  assert.equal(accepted.exit.code, 0, `${accepted.stdout}\n${accepted.stderr}`)
  const signInsBefore = service.requests().filter((request) => request.path === '/api/sign-in' && request.client === 'electron')
  assert.deepEqual(signInsBefore.map(({ status }) => status), [200])

  const refusing = await writeProject(t, { 'retest.config.ts': flowConfigSource({ service: service.url, web: true, secretOrigins: false }), 'tests/sign-in.retest.ts': signInBesideWeb })
  const refused = await runProject(t, refusing, { env: flowEnvironment, timeouts: flowTimeouts })
  assert.equal(refused.exit.code, 1, `${refused.stdout}\n${refused.stderr}`)
  const result = testNamed(refused, 'signs in to the service in the Electron window')
  assert.deepEqual([result.status, result.failure?.class], ['failed', 'not_actionable'])
  assert.equal(
    result.failure?.message,
    `Refused: R1 secret-stays-out\nRetest did not type the secret "password": the window is on ${service.url}, and in an Electron app it may be typed only on an origin secretOrigins lists for it, and it lists none. An Electron app shows whatever origin it chooses, so no base URL counts there.\nAdd the origin to secretOrigins if it belongs there.`,
  )
  const signInsAfter = service.requests().filter((request) => request.path === '/api/sign-in' && request.client === 'electron')
  assert.equal(signInsAfter.length, 1)
  for (const run of [accepted, refused]) assert.deepEqual(filesHolding(run.output, flowPassword), [])
})

const verifiedSource = `${signInSource}
test('signs in and reads the heading that was there before', { apps: ['desktop'] }, async ({ desktop }) => {
  await desktop.getByTestId('account').fill('ada')
  await desktop.getByTestId('password').fill(secret('password'))
  await desktop.getByTestId('sign-in').click()
  await expect(desktop.getByRole('heading', { name: 'Tasks on the service' })).toBeVisible()
})
`

test("retest verify on an Electron window: skipping the click kills the test that checks what it changed, the other survives, and network-fail has none of the window's requests to break", { timeout: 300_000, skip: reachUnverified }, async (t) => {
  assert.ok(existsSync(electronBinary), missingBinary)
  const service = await startService(t)
  const root = await writeProject(t, { 'retest.config.ts': flowConfigSource({ service: service.url, web: false, secretOrigins: true }), 'tests/sign-in.retest.ts': verifiedSource })
  const run = await runCli(t, ['verify', '--json', '--timeouts', flowTimeouts], { cwd: root, env: flowEnvironment })

  assert.equal(run.exit.code, 1, `${run.stdout}\n${run.stderr}`)
  const result = JSON.parse(run.stdout) as VerifyResult
  // The app's main process sends the sign-in, so the window sends no write request of its own.
  assert.deepEqual(result.tests.map(({ name, baseline, mutants }) => [name, baseline, mutants.map((mutant) => `${mutant.name}: ${mutant.outcome}`)]), [
    ['signs in to the service in the Electron window', 'passed', ['network-fail: not_applicable', 'skip-action: killed']],
    ['signs in and reads the heading that was there before', 'passed', ['network-fail: not_applicable', 'skip-action: survived']],
  ])
  // Only the first run signed in: each mutant run skipped its click, which sent nothing.
  assert.equal(service.requests().filter((request) => request.path === '/api/sign-in' && request.client === 'electron').length, 2)
  assert.deepEqual(filesHolding(join(root, '.retest'), flowPassword), [])
})
