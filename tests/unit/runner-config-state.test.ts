import type { LoadedInbox } from '../../src/config/loaded.ts'
import type { InboxContext } from '../../src/config/types.ts'
import type { BrowserCommand, LaunchOptions } from '../../src/driver/contract.ts'
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { ReceivedMessageRecord } from '../../src/protocol/inbox.ts'
import type { RunResult, TestResult } from '../../src/protocol/result.ts'
import type { LaunchBrowser } from '../../src/runner/browser-pool.ts'
import type { RunOptions } from '../../src/runner/contract.ts'
import type { KeepPages, KeptRun } from '../../src/runner/held-page.ts'
import type { FillContext } from '../../src/runner/secrets.ts'
import type { FakeOptions, FakePage } from '../support/fake-browser.ts'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { ReceivedMessage } from '../../src/api/inbox.ts'
import { renderTimeline } from '../../src/cli/inspect/test-timeline.ts'
import { configFileName, loadConfig } from '../../src/config/load.ts'
import { validateConfig } from '../../src/config/validate.ts'
import { playwrightDevice } from '../../src/driver/playwright/browsers-context.ts'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { failure } from '../../src/protocol/failures.ts'
import { lastRunFile, lastRunSchema } from '../../src/protocol/last-run.ts'
import { childMessageSchema, parentMessageSchema } from '../../src/protocol/messages.ts'
import { statesFolder, targetBrowserLogFile } from '../../src/protocol/run-folder.ts'
import { parse } from '../../src/protocol/schema.ts'
import { createAgentReporter } from '../../src/reporters/agent.ts'
import { buildReport } from '../../src/reporters/html/build-report.ts'
import { markupText } from '../../src/reporters/html/markup.ts'
import { timelineView } from '../../src/reporters/html/timeline-view.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { recordEvents } from '../../src/reporters/run-record.ts'
import { createStyle } from '../../src/reporters/style.ts'
import { runTargets } from '../../src/reporters/targets.ts'
import { keepOptionProblem } from '../../src/runner/held-page.ts'
import { readLink } from '../../src/runner/inbox-links.ts'
import { AttemptInbox, checkMessages } from '../../src/runner/inbox.ts'
import { lastRunPath } from '../../src/runner/last-run.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { runFilesWith } from '../../src/runner/run.ts'
import { resolveSecrets } from '../../src/runner/secrets.ts'
import { SessionBudget } from '../../src/runner/sessions.ts'
import { FakeBrowser, fakeLauncher } from '../support/fake-browser.ts'
import { runProject, tempProject } from '../support/project.ts'
import { eventsOfType, newRunFolder, quickTimeouts, readEvents, readResult } from '../support/run-harness.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { capture } from './reporters-fixtures.ts'

// ---------------------------------------------------------------------------
// Config apps, target matrices, device emulation, and base URL overrides
// ---------------------------------------------------------------------------

const appsImports = `import { app, chromium, defineConfig } from '@rehearsal-labs/retest'\n`

const matrixConfig = `${appsImports}
export default defineConfig({
  apps: {
    web: app({
      baseUrl: 'http://127.0.0.1:4173',
      targets: { stable: chromium({ executablePath: '/fake/stable' }), beta: chromium({ executablePath: '/fake/beta' }) },
    }),
  },
})
`

const matrixTests = `import { expect, test } from '@rehearsal-labs/retest'

test('saves a task', async ({ page }) => {
  await page.goto('/tasks')
  await page.getByTestId('task-title').fill('Release checklist')
  await expect(page.getByTestId('task-title')).toHaveText('Release checklist')
})

test('shows a note', async ({ page }) => {
  await expect(page.getByTestId('hidden-note')).toBeVisible()
})
`

const attemptTypes = new Set<RetestEvent['type']>(['test.started', 'test.finished', 'navigation', 'action.completed', 'assertion.passed', 'assertion.failed', 'evidence.captured'])

describe('a test whose app has two targets', async () => {
  const record = await runProject(tempProject({ 'retest.config.ts': matrixConfig, 'tests/matrix.retest.ts': matrixTests }), { files: ['tests/matrix.retest.ts'] })
  const results = record.result.files.flatMap((file) => file.tests)

  test('runs once per target, and each result is unique by test id and variant key', () => {
    assert.deepEqual(
      results.map((result) => [result.name, result.variantKey, result.status]),
      [
        ['saves a task', 'web=stable', 'passed'],
        ['saves a task', 'web=beta', 'passed'],
        ['shows a note', 'web=stable', 'failed'],
        ['shows a note', 'web=beta', 'failed'],
      ],
    )
    assert.deepEqual(results[1]?.variant, { web: 'beta' })
    assert.equal(record.result.exitCode, 1)
    assert.deepEqual(record.written, record.result)
  })

  test('every event of an attempt carries its variant, which the parent adds', () => {
    const attempts = record.events.filter((event) => attemptTypes.has(event.type))
    assert.ok(attempts.length > 8)
    for (const event of attempts) {
      assert.ok('variantKey' in event && (event.variantKey === 'web=stable' || event.variantKey === 'web=beta'), `${event.type} has its variant`)
    }
    const fromChild = record.events.filter((event) => event.origin === 'child')
    assert.ok(fromChild.every((event) => event.type.startsWith('assertion.') || event.type.startsWith('step.')))
    const checked = record.events.filter((event) => event.type === 'assertion.passed' || event.type === 'assertion.failed')
    assert.ok(checked.length > 0 && checked.every((event) => event.origin === 'parent'), "every check of the page is the runner's")
    assert.equal(eventsOfType(record.events, 'action.completed')[0]?.session, 'web')
  })

  test('each target launches its own browser once, named with its app and target, with its own log', () => {
    assert.deepEqual(record.browsers.map((browser) => browser.executablePath), [resolve(record.root, '/fake/stable'), resolve(record.root, '/fake/beta')])
    assert.deepEqual(record.browsers.map((browser) => browser.pages.length), [2, 2])
    assert.ok(record.browsers.every((browser) => browser.closed && browser.pages.every((page) => page.disposed)))
    assert.deepEqual(
      eventsOfType(record.events, 'browser.started').map((event) => [event.app, event.target, event.pid]),
      [
        ['web', { name: 'stable' }, record.browsers[0]?.pid],
        ['web', { name: 'beta' }, record.browsers[1]?.pid],
      ],
    )
    assert.equal(record.browsers[1]?.launchOptions.logFile, join(record.folder, targetBrowserLogFile('web=beta')))
    assert.deepEqual(record.result.browsers?.map((browser) => [browser.app, browser.target?.name]), [['web', 'beta'], ['web', 'stable']], 'by app, then target')
    assert.equal(record.browsers[0]?.pages[0]?.baseUrl, 'http://127.0.0.1:4173')
  })

  test('the run records its config and each collected test with its apps and variants', () => {
    assert.equal(eventsOfType(record.events, 'run.started')[0]?.options.config, 'retest.config.ts')
    assert.deepEqual(eventsOfType(record.events, 'collection.completed')[0]?.tests[0], {
      testId: 'tests/matrix.retest.ts > saves a task',
      name: 'saves a task',
      location: { file: 'tests/matrix.retest.ts', line: 3, column: 1 },
      apps: ['web'],
      variants: [{ web: 'stable' }, { web: 'beta' }],
    })
  })

  test('a failure takes a screenshot named with the test, its app and the target it ran on', () => {
    const [stable, beta] = [results[2]?.evidence?.[0], results[3]?.evidence?.[0]]
    assert.equal(stable?.app, 'web')
    assert.match(stable?.path ?? '', /^artifacts\/shows-a-note-[a-z0-9]{10}-web_stable-failure\.png$/)
    assert.match(beta?.path ?? '', /^artifacts\/shows-a-note-[a-z0-9]{10}-web_beta-failure\.png$/)
    for (const path of [stable?.path, beta?.path]) assert.ok(existsSync(join(record.folder, path ?? 'missing')))
  })

  test('.retest/last-run.json lists each run that did not pass, with its variant key', () => {
    const lastRun = parse(lastRunSchema, JSON.parse(readFileSync(join(record.root, lastRunFile), 'utf8')))
    assert.ok(lastRun.ok)
    assert.equal(lastRun.value.runId, record.result.runId)
    assert.deepEqual(lastRun.value.tests, [
      { testId: 'tests/matrix.retest.ts > shows a note', variantKey: 'web=stable', status: 'failed' },
      { testId: 'tests/matrix.retest.ts > shows a note', variantKey: 'web=beta', status: 'failed' },
    ])
  })
})

describe('--target', () => {
  test('keeps the variants on that target, and launches only its browser', async () => {
    const root = tempProject({ 'retest.config.ts': matrixConfig, 'tests/matrix.retest.ts': matrixTests })
    const record = await runProject(root, { files: ['tests/matrix.retest.ts'], selection: { targets: { web: 'beta' } } })
    assert.deepEqual(record.result.files[0]?.tests.map((result) => result.variantKey), ['web=beta', 'web=beta'])
    assert.deepEqual(record.browsers.map((browser) => browser.executablePath), [resolve(root, '/fake/beta')])
  })
})

describe('two apps in one test', async () => {
  const config = `${appsImports}
export default defineConfig({
  apps: {
    owner: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }),
    member: chromium({ baseUrl: 'http://127.0.0.1:4174', executablePath: '/fake/chromium' }),
  },
  defaultApp: 'owner',
})
`
  const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('shares a task', { apps: ['owner', 'member'] }, async ({ owner, member }) => {
  await owner.goto('/')
  await member.goto('/')
  await owner.getByTestId('task-title').fill('From owner')
  await member.getByTestId('task-title').fill('From member')
  await expect(owner.getByTestId('task-title')).toHaveText('From owner')
  await expect(member.getByTestId('hidden-note')).toBeVisible()
})
`
  const record = await runProject(tempProject({ 'retest.config.ts': config, 'tests/share.retest.ts': tests }), { files: ['tests/share.retest.ts'] })
  const [result] = record.result.files[0]?.tests ?? []
  const pages = record.browsers[0]?.pages ?? []

  test('each app gets its own page with its own base URL, and apps on the same target share one browser', () => {
    assert.equal(record.browsers.length, 1)
    assert.deepEqual(pages.map((page) => page.baseUrl), ['http://127.0.0.1:4173', 'http://127.0.0.1:4174'])
    const started = eventsOfType(record.events, 'browser.started')
    assert.deepEqual(started.map((event) => [event.app, event.pid]), [
      ['owner', record.browsers[0]?.pid],
      ['member', record.browsers[0]?.pid],
    ])
    assert.deepEqual(result?.variant, { owner: 'chromium', member: 'chromium' })
  })

  test('each command reaches the page of the app that sent it, and events name that app', () => {
    assert.deepEqual(pages.map((page) => page.typed.map((typed) => typed.value)), [['From owner'], ['From member']])
    assert.deepEqual(
      eventsOfType(record.events, 'navigation').map((event) => [event.session, event.url]),
      [
        ['owner', 'http://127.0.0.1:4173/'],
        ['member', 'http://127.0.0.1:4174/'],
      ],
    )
    assert.deepEqual(eventsOfType(record.events, 'action.completed').map((event) => event.session), ['owner', 'member', 'owner', 'member'])
    assert.deepEqual(eventsOfType(record.events, 'assertion.passed').map((event) => [event.session, event.pageUrl]), [['owner', 'http://127.0.0.1:4173/']])
  })

  test('a failure takes one screenshot of each app, named with the app', () => {
    assert.equal(result?.status, 'failed')
    assert.deepEqual(result?.evidence.map((evidence) => evidence.app), ['owner', 'member'])
    assert.equal(new Set(result?.evidence.map((evidence) => evidence.path)).size, 2)
    assert.deepEqual(eventsOfType(record.events, 'evidence.captured').map((event) => event.session), ['owner', 'member'])
    assert.ok(pages.every((page) => page.disposed))
  })
})

describe('targets that emulate a device', () => {
  test("the page gets the emulation of Playwright's device, and events say it is emulated", async () => {
    const config = `${appsImports}
export default defineConfig({
  apps: {
    phone: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium', emulate: 'Pixel 9' }),
    desk: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }),
  },
  defaultApp: 'phone',
})
`
    const tests = `import { expect, test } from '@rehearsal-labs/retest'
test('opens', { apps: ['phone', 'desk'] }, async ({ phone, desk }) => {
  await phone.goto('/')
  await phone.getByTestId('save-task').click()
  await desk.getByTestId('save-task').click()
  await expect(phone.getByTestId('save-task')).toBeVisible()
})
test('misses', async ({ page }) => {
  await page.getByTestId('missing').click()
})
`
    const record = await runProject(tempProject({ 'retest.config.ts': config, 'tests/phone.retest.ts': tests }), {
      files: ['tests/phone.retest.ts'],
      fake: { version: '154.0.7195.41' },
    })
    assert.deepEqual(record.result.files[0]?.tests.map((result) => [result.name, result.status]), [['opens', 'passed'], ['misses', 'failed']])
    assert.equal(record.browsers.length, 2, 'a target that emulates is distinct from one that does not')
    const recorded = eventsOfType(record.events, 'action.completed').filter((event) => event.command !== 'goto')
    assert.deepEqual(recorded.map((event) => [event.session, event.command]), [['phone', 'tap'], ['desk', 'click']], 'a click on a touch screen is recorded as a tap')
    assert.deepEqual(eventsOfType(record.events, 'action.failed').map((event) => [event.session, event.command, event.failure.class]), [['phone', 'tap', 'not_found']])
    const emulated = record.browsers.filter((browser) => browser.pages[0]?.options.emulation !== undefined)
    assert.equal(emulated.length, 1, 'one browser emulates the phone, and the other none')
    const emulation = emulated[0]?.pages[0]?.options.emulation
    assert.deepEqual(emulation, (await playwrightDevice('Pixel 9'))?.emulation)
    const [phone, desk] = eventsOfType(record.events, 'browser.started')
    assert.equal(phone?.target?.device, 'Pixel 9')
    assert.deepEqual(phone?.target?.emulation, emulation)
    assert.deepEqual(desk?.target, { name: 'chromium' })
  })
})

describe('the command line', () => {
  test('a base URL replaces the app’s own for its pages, and is recorded without credentials', async () => {
    const root = tempProject({ 'retest.config.ts': matrixConfig, 'tests/matrix.retest.ts': matrixTests })
    const record = await runProject(root, {
      files: ['tests/matrix.retest.ts'],
      baseUrls: { web: 'https://ada:secret@preview.example' },
      selection: { grep: 'saves', targets: { web: 'stable' } },
    })
    assert.equal(record.browsers[0]?.pages[0]?.baseUrl, 'https://ada:secret@preview.example')
    assert.deepEqual(eventsOfType(record.events, 'run.started')[0]?.options.baseUrls, { web: 'https://preview.example/' })
    assert.ok(!record.lines.some((line) => line.includes('ada:secret')))
  })

  test('a base URL for an app the config lacks is a usage failure: nothing loads and the run exits 2', async () => {
    const root = tempProject({ 'retest.config.ts': matrixConfig, 'tests/matrix.retest.ts': matrixTests })
    const record = await runProject(root, { files: ['tests/matrix.retest.ts'], baseUrls: { admin: 'http://127.0.0.1:1' } })
    const problem = { class: 'usage', message: '--base-url names the app "admin", which the config does not have.' }
    assert.deepEqual([record.result.exitCode, record.result.failure], [2, problem])
    assert.deepEqual(record.result.files[0]?.failure, { class: 'usage', message: `Not loaded: ${problem.message}` })
    assert.equal(record.browsers.length, 0)
  })
})

describe('a target whose browser does not start', () => {
  test('keeps the tests that need it from running, with the reason, and the run exits 2', async () => {
    const config = `${appsImports}
export default defineConfig({ apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/nowhere/chromium' }) } })
`
    const missing = (path: string): string => `No browser at ${path}. Pass the path to a Chromium or Chrome executable.`
    const record = await runProject(tempProject({ 'retest.config.ts': config, 'tests/matrix.retest.ts': matrixTests }), {
      files: ['tests/matrix.retest.ts'],
      fake: { launchFailsAt: (path) => (/[\\/]nowhere[\\/]chromium$/.test(path) ? missing(path) : undefined) },
    })
    const reason = { class: 'setup_failed', message: missing(resolve(record.root, '/nowhere/chromium')) }
    assert.deepEqual(record.result.files[0]?.tests.map((result) => [result.status, result.failure]), [['not_run', reason], ['not_run', reason]])
    assert.deepEqual([record.result.exitCode, record.result.failure], [2, reason])
    assert.equal(record.browsers.length, 0)
  })
})

describe('two apps with several targets each', () => {
  const config = (runs: string) => `${appsImports}
export default defineConfig({
  apps: {
    web: app({ baseUrl: 'http://127.0.0.1:4173', targets: { stable: chromium({ executablePath: '/fake/stable' }), beta: chromium({ executablePath: '/fake/beta' }) } }),
    admin: app({ baseUrl: 'http://127.0.0.1:4174', targets: { stable: chromium({ executablePath: '/fake/stable' }), beta: chromium({ executablePath: '/fake/beta' }) } }),
  },
  defaultApp: 'web',
  ${runs}
})
`
  const tests = `import { expect, test } from '@rehearsal-labs/retest'
test('syncs', { apps: ['web', 'admin'] }, async ({ web }) => {
  await expect(web.getByTestId('save-task')).toBeVisible()
})
`

  test('run only the runs entries that cover them', async () => {
    const root = tempProject({ 'retest.config.ts': config(`runs: [{ web: 'stable', admin: 'beta' }],`), 'tests/sync.retest.ts': tests })
    const record = await runProject(root, { files: ['tests/sync.retest.ts'] })
    assert.deepEqual(record.result.files[0]?.tests.map((result) => result.variantKey), ['admin=beta,web=stable'])
    assert.equal(record.browsers.length, 2)
  })

  test('without an entry, the file fails collection and nothing in it runs', async () => {
    const root = tempProject({ 'retest.config.ts': config(''), 'tests/sync.retest.ts': tests })
    const record = await runProject(root, { files: ['tests/sync.retest.ts'] })
    const [failed] = eventsOfType(record.events, 'collection.failed')
    assert.equal(failed?.failure.class, 'collection_failed')
    assert.match(failed?.failure.message ?? '', /^"syncs": This test uses "web" and "admin", which have several targets each/)
    assert.deepEqual([record.result.exitCode, record.browsers.length], [2, 0])
  })
})

// ---------------------------------------------------------------------------
// Config secrets: resolution, redaction, origins, and child env isolation (R1)
// ---------------------------------------------------------------------------

const secretVariable = 'RETEST_UNIT_PASSWORD'
const secretPassword = 'hunter2-7391'

const secretsConfig = `import { chromium, defineConfig, env } from '@rehearsal-labs/retest'

let reads = 0

export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }) },
  secrets: { password: env('${secretVariable}'), code: () => \`otp-\${++reads}-5521\` },
  secretOrigins: { password: ['http://127.0.0.1:5000'] },
})
`

const secretsTests = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('signs in', async ({ page }) => {
  await page.goto('/login')
  await page.getByTestId('password').fill(secret('password'))
  await page.getByTestId('password').fill(secret('code'))
  await page.getByTestId('password').fill(secret('code'))
  console.log(\`the variable is \${process.env.${secretVariable}}\`)
  await expect(page.getByTestId('typed-value')).toHaveText('nothing')
})

test('types on a listed origin', async ({ page }) => {
  await page.goto('http://127.0.0.1:5000/login')
  await page.getByTestId('password').fill(secret('password'))
  await expect(page.getByTestId('typed-value')).toHaveText(\`\${secret('password')}\`)
})

test('refuses another origin', async ({ page }) => {
  await page.goto('https://evil.example/login')
  await page.getByTestId('password').fill(secret('password'))
})
`

describe('secrets in a run', async () => {
  process.env[secretVariable] = secretPassword
  let record: Awaited<ReturnType<typeof runProject>>
  try {
    record = await runProject(tempProject({ 'retest.config.ts': secretsConfig, 'tests/sign-in.retest.ts': secretsTests }), {
      files: ['tests/sign-in.retest.ts'],
      env: { [secretVariable]: secretPassword },
    })
  } finally {
    delete process.env[secretVariable]
  }
  const [signsIn, listed, refused] = record.result.files[0]?.tests ?? []
  const pages = record.browsers[0]?.pages ?? []

  test('the page types each value, labelled with its secret; a function source is read on every use', () => {
    assert.deepEqual(pages[0]?.typed.map(({ value, secret }) => [value, secret]), [
      [secretPassword, 'password'],
      ['otp-1-5521', 'code'],
      ['otp-2-5521', 'code'],
    ])
    assert.deepEqual(pages[1]?.typed.map(({ value, url }) => [value, url]), [[secretPassword, 'http://127.0.0.1:5000/login']])
  })

  test('a fill event names its secret, never the length or text of the value', () => {
    const fills = eventsOfType(record.events, 'action.completed').filter((event) => event.command === 'fill')
    assert.deepEqual(fills.map((event) => [event.secret, event.valueLength]), [
      ['password', undefined],
      ['code', undefined],
      ['code', undefined],
      ['password', undefined],
    ])
  })

  test('page text holding a value reaches the test process redacted', () => {
    assert.equal(signsIn?.failure?.class, 'check_failed')
    assert.match(signsIn?.failure?.message ?? '', /has text "\{\{code\}\}", expected "nothing"/)
    assert.equal(listed?.status, 'passed', 'the page showed the value, and the test compared its placeholder')
  })

  test('a page on an origin the secret does not belong to is refused, and nothing is typed', () => {
    assert.equal(refused?.failure?.class, 'not_actionable')
    assert.match(refused?.failure?.message ?? '', /the page is on https:\/\/evil\.example, and it may be typed only on http:\/\/127\.0\.0\.1:4173, http:\/\/127\.0\.0\.1:5000/)
    assert.deepEqual(pages[2]?.typed, [])
  })

  test('the test process never sees the variable a secret reads', () => {
    const log = record.output.map((chunk) => chunk.text).join('')
    assert.match(log, /the variable is undefined/)
  })

  test('no value is anywhere in the run folder: events, result, logs and artifacts', () => {
    const files = readdirSync(record.folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    assert.ok(files.length > 3)
    for (const file of files) {
      const text = readFileSync(join(file.parentPath, file.name), 'latin1')
      for (const value of [secretPassword, 'otp-1-5521', 'otp-2-5521']) assert.ok(!text.includes(value), `${file.name} holds ${value}`)
    }
    assert.ok(!record.output.some((chunk) => chunk.text.includes(secretPassword)))
  })
})

describe('a secret value that appears inside identifiers', () => {
  test('is hidden in free text and nowhere else: paths, ids, names and locators stay as they are', async () => {
    const value = 'xample'
    const root = tempProject({
      'retest.config.ts': `import { chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({
  apps: { web: chromium({ baseUrl: 'http://127.0.0.1:4173', executablePath: '/fake/chromium' }) },
  secrets: { password: () => '${value}' },
})
`,
      'tests/example.retest.ts': `import { expect, secret, test } from '@rehearsal-labs/retest'
test.describe('xample block', () => {
  test('signs in as xample', async ({ page }) => {
    await page.goto('/xample')
    await page.getByTestId('password').fill(secret('password'))
    await expect(page.getByTestId('typed-value')).toHaveText('not xample')
  })
})
`,
    })
    const record = await runProject(root, { files: ['tests/example.retest.ts'] })
    const [result] = record.result.files[0]?.tests ?? []
    assert.deepEqual([record.result.files[0]?.file, result?.testId, result?.name, result?.describePath], [
      'tests/example.retest.ts',
      'tests/example.retest.ts > xample block > signs in as xample',
      'signs in as xample',
      ['xample block'],
    ])
    assert.equal(result?.failure?.location?.file, 'tests/example.retest.ts')
    assert.match(result?.failure?.message ?? '', /has text "\{\{password\}\}", expected "not \{\{password\}\}"/)
    const navigation = eventsOfType(record.events, 'navigation')[0]
    assert.equal(navigation?.url, 'http://127.0.0.1:4173/{{password}}')
    const started = eventsOfType(record.events, 'test.started')[0]
    assert.deepEqual([started?.name, started?.file, started?.describePath], ['signs in as xample', 'tests/example.retest.ts', ['xample block']])
    assert.ok(record.lines.some((line) => line.includes('tests/example.retest.ts')))
  })
})

describe('a secret value too short to redact', () => {
  test('stops the run before any file loads, and the message never quotes it', async () => {
    const root = tempProject({ 'retest.config.ts': secretsConfig, 'tests/sign-in.retest.ts': secretsTests })
    const record = await runProject(root, { files: ['tests/sign-in.retest.ts'], secrets: new Map([['password', { value: 'x9' }], ['code', { read: async () => 'long enough' }]]) })
    const problem = { class: 'setup_failed', message: 'The secret "password" is shorter than 4 characters, too short to redact safely. Use a longer value.' }
    assert.deepEqual([record.result.exitCode, record.result.failure], [2, problem])
    assert.equal(record.result.files[0]?.collection, 'failed')
    assert.equal(record.browsers.length, 0)
    assert.ok(!record.lines.some((line) => line.includes('x9')))
  })
})

// ---------------------------------------------------------------------------
// Test selection: tags, file:line, test.for rows, rerun lines, --last-failed
// ---------------------------------------------------------------------------

describe('choosing tests in a run', () => {
  const config = `import { app, chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({
  apps: {
    web: app({
      baseUrl: 'http://127.0.0.1:4173',
      targets: { stable: chromium({ executablePath: '/fake/stable' }), beta: chromium({ executablePath: '/fake/beta' }) },
    }),
  },
  tags: ['smoke', 'slow'],
})
`
  const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('saves a task', { tags: ['smoke'] }, async ({ page }) => {
  await expect(page.getByTestId('save-task')).toBeVisible()
})

test.describe('archive', { tags: ['slow'] }, () => {
  test('archives a task', async ({ page }) => {
    await expect(page.getByTestId('save-task')).toBeVisible()
  })

  test.for([{ title: 'one' }, { title: 'two' }])('archives "$title"', async ({ page }) => {
    await expect(page.getByTestId('save-task')).toBeVisible()
  })
})
`
  const project = (): string => tempProject({ 'retest.config.ts': config, 'tests/tasks.retest.ts': tests })
  const files = ['tests/tasks.retest.ts']
  const ran = (record: Awaited<ReturnType<typeof runProject>>): string[] =>
    record.result.files.flatMap((file) => file.tests).map((result) => `${result.testId.replace('tests/tasks.retest.ts > ', '')} ${result.variantKey}`)

  test('describe blocks and test.for rows give each test its id, and pass their tags down', async () => {
    const record = await runProject(project(), { files, selection: { tags: { kind: 'tag', tag: 'slow' }, targets: { web: 'stable' } } })
    assert.deepEqual(ran(record), ['archive > archives a task web=stable', 'archive > archives "one" web=stable', 'archive > archives "two" web=stable'])
    const listed = eventsOfType(record.events, 'collection.completed')[0]?.tests.map((entry) => [entry.name, entry.describePath, entry.tags])
    assert.deepEqual(listed, [
      ['saves a task', undefined, ['smoke']],
      ['archives a task', ['archive'], ['slow']],
      ['archives "one"', ['archive'], ['slow']],
      ['archives "two"', ['archive'], ['slow']],
    ])
  })

  test('file:line on a describe block keeps the tests inside it', async () => {
    const record = await runProject(project(), { files, selection: { locations: [{ file: 'tests/tasks.retest.ts', line: 7 }], targets: { web: 'beta' } } })
    assert.deepEqual(ran(record), ['archive > archives a task web=beta', 'archive > archives "one" web=beta', 'archive > archives "two" web=beta'])
  })

  test('file:line#row keeps one test.for row, and each collected row records its number', async () => {
    const at = (row?: number) => ({ files, selection: { locations: [{ file: 'tests/tasks.retest.ts', line: 12, ...(row === undefined ? {} : { row }) }], targets: { web: 'beta' } } })
    assert.deepEqual(ran(await runProject(project(), at(2))), ['archive > archives "two" web=beta'])
    const record = await runProject(project(), at())
    assert.deepEqual(ran(record), ['archive > archives "one" web=beta', 'archive > archives "two" web=beta'])
    const rows = eventsOfType(record.events, 'collection.completed')[0]?.tests.map((entry) => [entry.name, entry.location.line, entry.row])
    assert.deepEqual(rows, [
      ['saves a task', 3, undefined],
      ['archives a task', 8, undefined],
      ['archives "one"', 12, 1],
      ['archives "two"', 12, 2],
    ])
    const missing = await runProject(project(), at(3))
    assert.deepEqual([missing.result.exitCode, missing.result.failure?.message], [2, 'No test matches tests/tasks.retest.ts:12#3 and --target web=beta.'])
  })

  test('the rerun line of a failed row names its row', async () => {
    const rows = `import { expect, test } from '@rehearsal-labs/retest'

test.for([{ id: 'save-task' }, { id: 'hidden-note' }])('shows $id', async ({ page }, { id }) => {
  await expect(page.getByTestId(id)).toBeVisible()
})
`
    const stdout = capture()
    const human = createHumanReporter({ stdout, stderr: capture(), color: false, runFolder: 'run' })
    const root = tempProject({ 'retest.config.ts': config, 'tests/rows.retest.ts': rows })
    const record = await runProject(root, { files: ['tests/rows.retest.ts'], selection: { targets: { web: 'beta' } }, reporters: [human] })
    assert.equal(record.result.exitCode, 1)
    assert.match(stdout.text, /\n {4}Rerun {12}npx retest run "tests\/rows\.retest\.ts:3#2" --target web=beta --timeouts /)
  })

  test('a selection that matches nothing exits 2 with the reason, and starts no browser', async () => {
    const record = await runProject(project(), { files, selection: { grep: 'nothing like it' } })
    assert.deepEqual(record.result.failure, { class: 'usage', message: 'No test matches --grep "nothing like it".' })
    assert.deepEqual([record.result.exitCode, record.result.status, record.result.complete], [2, 'error', false])
    assert.deepEqual(record.result.files, [{ file: 'tests/tasks.retest.ts', collection: 'ok', tests: [] }])
    assert.equal(record.browsers.length, 0)
  })

  test('a tag the config does not list is a usage failure before anything loads', async () => {
    const record = await runProject(project(), { files, selection: { tags: { kind: 'tag', tag: 'flaky' } } })
    assert.equal(record.result.failure?.message, 'The tag "flaky" is not in the config\'s tags: smoke, slow.')
    assert.equal(record.result.files[0]?.collection, 'failed')
    assert.equal(record.result.exitCode, 2)
  })

  test('--last-failed runs what the last run did not pass, each for the variant it recorded', async () => {
    const root = tempProject({
      'retest.config.ts': config,
      'tests/tasks.retest.ts': tests,
      'tests/flaky.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'
test('shows a note', async ({ page }) => {
  await expect(page.getByTestId('hidden-note')).toBeVisible()
})
`,
    })
    const first = await runProject(root, { files: ['tests/tasks.retest.ts', 'tests/flaky.retest.ts'], selection: { targets: { web: 'beta' } } })
    assert.equal(first.result.exitCode, 1)
    const lastRun = parse(lastRunSchema, JSON.parse(readFileSync(join(root, lastRunFile), 'utf8')))
    assert.ok(lastRun.ok)
    assert.deepEqual(lastRun.value.tests, [{ testId: 'tests/flaky.retest.ts > shows a note', variantKey: 'web=beta', status: 'failed' }])
    const again = await runProject(root, { files: ['tests/tasks.retest.ts', 'tests/flaky.retest.ts'], selection: { lastFailed: lastRun.value.tests } })
    assert.deepEqual(
      again.result.files.flatMap((file) => file.tests).map((result) => [result.testId, result.variantKey]),
      [['tests/flaky.retest.ts > shows a note', 'web=beta']],
    )
  })
})

// ---------------------------------------------------------------------------
// Saved sign-in states and test.setup discovery
// ---------------------------------------------------------------------------

const stateConfig = `import { app, chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({
  apps: {
    web: app({
      baseUrl: 'http://127.0.0.1:4173',
      targets: { stable: chromium({ executablePath: '/fake/stable' }), beta: chromium({ executablePath: '/fake/beta' }) },
    }),
  },
  states: ['signed-in'],
})
`

const stateArchive = `import { expect, test } from '@rehearsal-labs/retest'

test('starts signed in', { state: 'signed-in' }, async ({ page }) => {
  await expect(page.getByTestId('session')).toHaveText('Signed in')
})

test('starts signed out', async ({ page }) => {
  await expect(page.getByTestId('session')).toHaveText('Signed out')
})
`

const stateSignIn = (expected: string) => `import { expect, test } from '@rehearsal-labs/retest'

test.setup('signed-in', async ({ page }) => {
  await page.goto('/login')
  await page.getByTestId('sign-in').click()
  await expect(page.getByTestId('session')).toHaveText('${expected}')
})
`

function stateProject(setupExpects = 'Signed in'): string {
  return tempProject({ 'retest.config.ts': stateConfig, 'tests/archive.retest.ts': stateArchive, 'tests/sign-in.retest.ts': stateSignIn(setupExpects) })
}

const stateFiles = ['tests/archive.retest.ts', 'tests/sign-in.retest.ts']

describe('a setup that passes', async () => {
  const root = stateProject()
  const stable = resolve(root, '/fake/stable')
  const beta = resolve(root, '/fake/beta')
  const record = await runProject(root, {
    files: stateFiles,
    fake: {
      sessionCookieValue: (executablePath) => {
        assert.ok(executablePath === stable || executablePath === beta)
        return executablePath === stable ? 'stable-session-2718' : 'beta-session-3141'
      },
    },
  })
  const tests = record.result.files.flatMap((file) => file.tests)

  test('runs once per target before the tests that need its state, and is marked as a setup', () => {
    const started = eventsOfType(record.events, 'test.started').map((event) => `${event.name} ${event.variantKey}${event.setup === true ? ' setup' : ''}`)
    assert.deepEqual(started.slice(0, 2), ['signed-in web=stable setup', 'signed-in web=beta setup'])
    assert.equal(started.length, 6)
    assert.deepEqual(record.result.files[1]?.tests.map((result) => [result.setup, result.status]), [[true, 'passed'], [true, 'passed']])
    assert.equal(record.result.exitCode, 0)
  })

  test('the saved state is restored into the new page of each test that names it, for its own target', () => {
    const restored = record.browsers.map((browser) => browser.pages[1]?.options.storageState?.cookies.map((cookie) => cookie.value))
    assert.deepEqual(record.browsers.map((browser) => browser.launchOptions.executablePath), [stable, beta])
    assert.deepEqual(record.browsers.map((browser) => browser.pages[0]?.cookies.map((cookie) => cookie.value)), [['stable-session-2718'], ['beta-session-3141']])
    assert.deepEqual(restored, [['stable-session-2718'], ['beta-session-3141']])
    assert.ok(record.browsers.every((browser) => browser.pages[2]?.options.storageState === undefined), 'a test without state starts signed out')
    assert.deepEqual(tests.map((result) => result.status), ['passed', 'passed', 'passed', 'passed', 'passed', 'passed'])
  })

  test('states are saved and restored as events that carry no contents', () => {
    const saved = eventsOfType(record.events, 'state.saved')
    assert.deepEqual(saved.map(({ state, app, target, variantKey }) => ({ state, app, target, variantKey })), [
      { state: 'signed-in', app: 'web', target: 'stable', variantKey: 'web=stable' },
      { state: 'signed-in', app: 'web', target: 'beta', variantKey: 'web=beta' },
    ])
    assert.equal(eventsOfType(record.events, 'state.restored').length, 2)
    for (const cookie of ['signed-in-0', 'stable-session-2718', 'beta-session-3141']) {
      assert.ok(!record.lines.some((line) => line.includes(cookie)), 'no event holds the cookie')
    }
  })

  test('no state file is left once the run ends', () => {
    assert.equal(existsSync(join(record.folder, statesFolder)), false)
    assert.ok(!readdirSync(record.folder).includes(statesFolder))
  })
})

describe('a setup that fails', () => {
  test('keeps every test that needs its state from running, with its failure as the reason; the others run', async () => {
    const record = await runProject(stateProject('Welcome'), { files: stateFiles })
    const dependent = record.result.files[0]?.tests.filter((result) => result.name === 'starts signed in') ?? []
    assert.deepEqual(dependent.map((result) => result.status), ['not_run', 'not_run'])
    const [first] = dependent
    assert.equal(first?.failure?.class, 'check_failed')
    assert.match(first?.failure?.message ?? '', /^Not run: the setup "signed-in" did not pass on stable\. getByTestId\('session'\) has text "Signed in", expected "Welcome"/)
    assert.equal(first?.failure?.location?.file, 'tests/sign-in.retest.ts')
    assert.deepEqual(record.result.files[0]?.tests.filter((result) => result.name === 'starts signed out').map((result) => result.status), ['passed', 'passed'])
    assert.equal(eventsOfType(record.events, 'state.saved').length, 0)
    assert.equal(record.result.exitCode, 1)
  })

  test('to save its state keeps its dependents from running too', async () => {
    const record = await runProject(stateProject(), { files: stateFiles, fake: { captureFails: true } })
    const [setup] = record.result.files[1]?.tests ?? []
    assert.deepEqual([setup?.status, setup?.failure?.class], ['error', 'setup_failed'])
    assert.equal(setup?.failure?.message, 'Retest could not save the state "signed-in": The cookies could not be read.')
    const [dependent] = record.result.files[0]?.tests ?? []
    assert.equal(dependent?.status, 'not_run')
  })
})

describe('choosing tests with states', () => {
  test('a selected test pulls in its setup, only for the targets it runs on', async () => {
    const record = await runProject(stateProject(), { files: stateFiles, selection: { grep: 'signed in', targets: { web: 'beta' } } })
    const ran = record.result.files.flatMap((file) => file.tests).map((result) => `${result.name} ${result.variantKey}`)
    assert.deepEqual(ran, ['starts signed in web=beta', 'signed-in web=beta'])
    assert.equal(record.result.exitCode, 0)
  })
})

describe('a setup in a file the run was not given', () => {
  const alsoInSignIn = `
test('a test beside the setup', async ({ page }) => {
  await expect(page.getByTestId('session')).toHaveText('Signed out')
})
`
  const withNeighbour = () =>
    tempProject({ 'retest.config.ts': stateConfig, 'tests/archive.retest.ts': stateArchive, 'tests/sign-in.retest.ts': stateSignIn('Signed in') + alsoInSignIn })

  test('is found among the project test files, and only the setup runs from its file', async () => {
    const stdout = capture()
    const human = createHumanReporter({ stdout, stderr: capture(), color: false, runFolder: 'run' })
    const record = await runProject(withNeighbour(), { files: ['tests/archive.retest.ts'], reporters: [human] })
    assert.deepEqual(record.result.files.map((file) => [file.file, file.tests.map((result) => `${result.name} ${result.variantKey}`)]), [
      ['tests/archive.retest.ts', ['starts signed in web=stable', 'starts signed in web=beta', 'starts signed out web=stable', 'starts signed out web=beta']],
      ['tests/sign-in.retest.ts', ['signed-in web=stable', 'signed-in web=beta']],
    ])
    assert.equal(record.result.exitCode, 0)
    const [, borrowed] = eventsOfType(record.events, 'collection.completed')
    assert.deepEqual(borrowed?.tests.map(({ name, setup, setupFor }) => ({ name, setup, setupFor })), [
      { name: 'signed-in', setup: true, setupFor: ['tests/archive.retest.ts'] },
    ])
    assert.deepEqual(record.result.files.map((file) => file.collection), ['ok', 'ok'])
    const note = 'ran setup signed-in from tests/sign-in.retest.ts for tests/archive.retest.ts'
    assert.equal(stdout.text.split('\n').filter((line) => line.trim() === note).length, 2, stdout.text)
  })

  test('is not run for a selection that needs no state', async () => {
    const record = await runProject(withNeighbour(), { files: ['tests/archive.retest.ts'], selection: { grep: 'signed out' } })
    assert.deepEqual(record.result.files.map((file) => [file.file, file.tests.length]), [['tests/archive.retest.ts', 2], ['tests/sign-in.retest.ts', 0]])
    assert.equal(eventsOfType(record.events, 'test.started').filter((event) => event.setup === true).length, 0)
  })

  test('when no file saves the state, the file that names it fails collection, and the message names the state', async () => {
    const root = tempProject({ 'retest.config.ts': stateConfig, 'tests/archive.retest.ts': stateArchive, 'tests/other.retest.ts': alsoInSignIn.replace('\n', "import { expect, test } from '@rehearsal-labs/retest'\n") })
    const record = await runProject(root, { files: ['tests/archive.retest.ts'] })
    assert.equal(record.result.files.length, 1)
    assert.equal(record.result.files[0]?.collection, 'failed')
    assert.match(record.result.files[0]?.failure?.message ?? '', /: No test file saves the state "signed-in"\. Declare test\.setup\("signed-in", \.\.\.\) in one\.$/)
    assert.equal(record.result.exitCode, 2)
  })

  test('names the files it could not load to look in, without keeping their output', async () => {
    const broken = `console.error('broken file output')\nthrow new Error('broken')\n`
    const root = tempProject({ 'retest.config.ts': stateConfig, 'tests/archive.retest.ts': stateArchive, 'tests/broken.retest.ts': broken })
    const record = await runProject(root, { files: ['tests/archive.retest.ts'] })
    assert.match(record.result.files[0]?.failure?.message ?? '', /in one\. Retest could not load tests\/broken\.retest\.ts to look there\.$/)
    assert.ok(!record.output.some((chunk) => chunk.text.includes('broken file output')), 'the output of a file looked through is not kept')
  })
})

// ---------------------------------------------------------------------------
// Inboxes: polling, code/link redaction, origin boundaries, reports
// ---------------------------------------------------------------------------

const inboxCode = '482913'
const inboxToken = '9f8e7d6c5b4a39281706f5e4'
const inboxKey = 'sk-live-73a1'
const inboxOrigin = 'http://127.0.0.1:4173'
const inboxSignIn = `${inboxOrigin}/magic/${inboxToken}?key=${inboxKey}`
const inboxHelp = `${inboxOrigin}/help`

type InboxMessageFields = { subject?: string; from?: string; text?: string; codes?: string[]; links?: { url: string; text: string }[]; receivedAt: number | string | Date }

function inboxMessage(fields: InboxMessageFields): Record<string, unknown> {
  return {
    subject: 'Your sign-in code',
    from: 'noreply@tasks.test',
    text: `Your code is ${inboxCode}. Sign in at ${inboxSignIn} or read ${inboxHelp}.`,
    codes: [inboxCode],
    links: [
      { url: inboxSignIn, text: 'Sign in' },
      { url: inboxHelp, text: 'Help' },
    ],
    ...fields,
  }
}

function mailbox(messages: (context: InboxContext, earlier: number) => unknown, origins: string[] = []): LoadedInbox {
  let looks = 0
  return { read: async (context) => messages(context, looks++), origins }
}

function inboxAttempt(inboxes: Record<string, LoadedInbox>, startedAt = Date.now()): { inbox: AttemptInbox; redactor: Redactor; startedAt: number } {
  const redactor = new Redactor()
  return { inbox: new AttemptInbox({ inboxes: new Map(Object.entries(inboxes)), redactor, startedAt }), redactor, startedAt }
}

const reading = (timeoutMs = 2000, signal = new AbortController().signal) => ({ timeoutMs, signal })

function givenMessage(read: { answer: { ok: true; message: ReceivedMessageRecord } | { ok: false } }): ReceivedMessageRecord {
  assert.ok(read.answer.ok, `the read gave a message: ${JSON.stringify(read.answer)}`)
  return read.answer.message
}

function onPage(pageUrl: string | undefined, extra: Partial<FillContext> = {}): FillContext {
  return { pageUrl, appOrigins: [inboxOrigin], timeoutMs: 500, signal: new AbortController().signal, ...extra }
}

describe('reading an inbox', () => {
  test('looks again until a message arrives, and gives it with its code and the link that carries a token hidden', async () => {
    const started = Date.now()
    const { inbox } = inboxAttempt({ owner: mailbox((_, earlier) => (earlier < 2 ? [] : [inboxMessage({ receivedAt: started + 10 })])) }, started)
    const read = await inbox.read({ inbox: 'owner' }, reading())
    const record = givenMessage(read)
    assert.deepEqual([read.looks, read.messages], [3, 1])
    assert.ok(read.waitedMs >= 300, `it paused between looks, ${read.waitedMs} ms`)
    assert.deepEqual({ ...record, receivedAt: undefined }, {
      id: 'm1',
      inbox: 'owner',
      subject: 'Your sign-in code',
      from: 'noreply@tasks.test',
      text: `Your code is {{code}}. Sign in at {{link:1}} or read ${inboxHelp}.`,
      codes: 1,
      links: [
        { text: 'Sign in', origin: inboxOrigin, path: '/magic/{{link:1}}', token: true },
        { text: 'Help', origin: inboxOrigin, path: '/help', token: false },
      ],
      receivedAt: undefined,
    })
    assert.equal(record.receivedAt, new Date(started + 10).toISOString())
  })

  test('gives only a message received since the test started, then only one received since the last it gave, never twice', async () => {
    const started = Date.now()
    const messages = [inboxMessage({ subject: 'Second', receivedAt: started + 5 }), inboxMessage({ subject: 'Old', receivedAt: started - 60_000 }), inboxMessage({ subject: 'First', receivedAt: started + 5 })]
    const { inbox } = inboxAttempt({ owner: mailbox(() => messages) }, started)
    const subjects: string[] = []
    for (let read = 0; read < 2; read++) subjects.push(givenMessage(await inbox.read({ inbox: 'owner' }, reading())).subject)
    assert.deepEqual(subjects, ['Second', 'First'])
    const none = await inbox.read({ inbox: 'owner' }, reading(250))
    assert.ok(!none.answer.ok)
    assert.equal(none.answer.failure.class, 'timeout')
    assert.match(none.answer.failure.message, /^No message arrived in the inbox "owner" within 250 ms\. Retest looked \d+ times\. On the last look, the inbox held 3 messages, none received since the last message this test was given\.$/)
    assert.deepEqual({ ...none.answer.failure.details, looks: undefined }, { inbox: 'owner', looks: undefined, messages: 3, fresh: 0, timeoutMs: 250 })
  })

  test('once the newest message is given, an older one is not, though the test was never given it', async () => {
    const started = Date.now()
    const { inbox } = inboxAttempt({ owner: mailbox(() => [inboxMessage({ subject: 'Earlier', receivedAt: started + 5 }), inboxMessage({ subject: 'Later', receivedAt: new Date(started + 9) })]) }, started)
    assert.equal(givenMessage(await inbox.read({ inbox: 'owner' }, reading())).subject, 'Later')
    const earlier = await inbox.read({ inbox: 'owner', subject: 'Earlier' }, reading(150))
    assert.ok(!earlier.answer.ok)
    assert.equal(earlier.answer.failure.class, 'timeout')
  })

  test('a message received before the test started is never given', async () => {
    const started = Date.now()
    const { inbox } = inboxAttempt({ owner: mailbox(() => [inboxMessage({ receivedAt: started - 1 })]) }, started)
    const read = await inbox.read({ inbox: 'owner' }, reading(150))
    assert.ok(!read.answer.ok)
    assert.match(read.answer.failure.message, /On the last look, the inbox held 1 message, none received since the test started\.$/)
  })

  test('picks by subject as the test reads it, so a code in the subject is hidden and matches nothing', async () => {
    const started = Date.now()
    const messages = [inboxMessage({ subject: `Your code is ${inboxCode}`, receivedAt: started + 2 }), inboxMessage({ subject: 'Welcome aboard', codes: [], links: [], text: 'Hello', receivedAt: started + 1 })]
    const { inbox } = inboxAttempt({ owner: mailbox(() => messages) }, started)
    assert.equal(givenMessage(await inbox.read({ inbox: 'owner', subject: 'WELCOME' }, reading())).subject, 'Welcome aboard')
    const probe = await inbox.read({ inbox: 'owner', subject: { pattern: inboxCode, flags: '' } }, reading(150))
    assert.ok(!probe.answer.ok)
    assert.match(probe.answer.failure.message, /1 received since the last message this test was given, and none of them has a subject matching \/482913\/\.$/)
    assert.equal(givenMessage(await inbox.read({ inbox: 'owner', subject: { pattern: 'is \\{\\{code\\}\\}$', flags: '' } }, reading())).subject, 'Your code is {{code}}')
  })

  test('a name the config does not declare, or a subject pattern that cannot be read, is refused before the mailbox is asked', async () => {
    let asked = 0
    const { inbox } = inboxAttempt({ owner: mailbox(() => ++asked && []) })
    const unknown = await inbox.read({ inbox: 'member' }, reading())
    assert.deepEqual([unknown.answer, unknown.looks], [{ ok: false, failure: failure('usage', 'inbox("member") is not one of the config\'s inboxes. The config\'s inboxes are "owner".') }, 0])
    const pattern = await inbox.read({ inbox: 'owner', subject: { pattern: '(', flags: '' } }, reading())
    assert.ok(!pattern.answer.ok)
    assert.match(pattern.answer.failure.message, /^latest\(\) received a subject RegExp Retest cannot read: /)
    assert.equal(asked, 0)
  })

  test('a mailbox that throws, gives what Retest cannot read, or gives a code too short to hide fails the read, naming the inbox', async () => {
    const started = Date.now()
    const { inbox: broken } = inboxAttempt({ owner: mailbox(() => Promise.reject(new Error('the mailbox is down'))) })
    assert.deepEqual((await broken.read({ inbox: 'owner' }, reading())).answer, { ok: false, failure: failure('setup_failed', 'Retest could not read the inbox "owner": the mailbox is down') })
    const { inbox: shapeless } = inboxAttempt({ owner: mailbox(() => [{ subject: 'Hi' }]) })
    assert.deepEqual((await shapeless.read({ inbox: 'owner' }, reading())).answer, { ok: false, failure: failure('setup_failed', 'The inbox "owner" gave messages Retest cannot read: message 1 has no from.') })
    const { inbox: short } = inboxAttempt({ owner: mailbox(() => [inboxMessage({ codes: ['729'], receivedAt: started + 1 })]) }, started)
    const refused = await short.read({ inbox: 'owner' }, reading())
    assert.ok(!refused.answer.ok)
    assert.equal(refused.answer.failure.class, 'setup_failed')
    assert.equal(refused.answer.failure.message, 'The inbox "owner" gave a message with a code shorter than 4 characters, too short to redact safely, so Retest gave the test nothing.')
    assert.ok(!refused.answer.failure.message.includes('729'))
  })

  test('checks each message the mailbox gives, naming the message and the field and never a value', () => {
    const at = Date.now()
    assert.equal(checkMessages('mail'), 'expected a list of messages, received string')
    assert.equal(checkMessages([inboxMessage({ receivedAt: at }), 'x']), 'message 2 is string, not an object')
    assert.equal(checkMessages([inboxMessage({ receivedAt: at, subject: 7 as unknown as string })]), 'message 1 has a subject that is number, not text')
    assert.equal(checkMessages([inboxMessage({ receivedAt: at, codes: [''] })]), 'message 1 has codes that are not a list of text')
    assert.equal(checkMessages([inboxMessage({ receivedAt: at, links: [{ url: inboxSignIn } as { url: string; text: string }] })]), 'link 1 of message 1 is not { url, text }')
    assert.equal(checkMessages([inboxMessage({ receivedAt: 'yesterday' })]), 'message 1 has no receivedAt that reads as a time')
    const read = checkMessages([inboxMessage({ receivedAt: new Date(at).toISOString() })])
    assert.ok(typeof read !== 'string')
    assert.equal(read[0]?.receivedAt, at)
  })

  test('a read stopped while the mailbox answers tells the mailbox, and ends as the stop says', async () => {
    let signal: AbortSignal | undefined
    const { inbox } = inboxAttempt({
      owner: mailbox((context) => {
        signal = context.signal as AbortSignal
        return new Promise(() => undefined)
      }),
    })
    const stop = new AbortController()
    const read = inbox.read({ inbox: 'owner' }, reading(5000, stop.signal))
    await new Promise((resolve) => setTimeout(resolve, 20))
    stop.abort(failure('interrupted', 'The run was stopped.'))
    const { answer } = await read
    assert.deepEqual(answer, { ok: false, failure: failure('interrupted', 'The run was stopped. Retest stopped reading the inbox "owner".') })
    assert.equal(signal?.aborted, true)
    assert.equal(signal?.reason instanceof DOMException && signal.reason.name, 'AbortError')
  })

  test('a mailbox that gives no answer in time is told so, and the read times out', async () => {
    let signal: AbortSignal | undefined
    const { inbox } = inboxAttempt({
      owner: mailbox((context) => {
        signal = context.signal as AbortSignal
        return new Promise(() => undefined)
      }),
    })
    const { answer } = await inbox.read({ inbox: 'owner' }, reading(150))
    assert.ok(!answer.ok)
    assert.equal(answer.failure.class, 'timeout')
    assert.match(answer.failure.message, /^No message arrived in the inbox "owner" within 150 ms\. Retest looked \d+ times?\. The inbox gave no answer in that time\.$/)
    assert.equal(signal?.reason instanceof DOMException && signal.reason.name, 'TimeoutError')
  })
})

describe('what an inbox gives is hidden', () => {
  test('every code and every token a mailbox gives is hidden from the moment it arrives, in any form an address writes it', async () => {
    const started = Date.now()
    const older = inboxMessage({ subject: 'Older', codes: ['771204'], links: [{ url: `${inboxOrigin}/reset?token=old-token-1`, text: 'Reset' }], receivedAt: started - 5000 })
    const { inbox, redactor } = inboxAttempt({ owner: mailbox(() => [inboxMessage({ receivedAt: started + 1 }), older]) }, started)
    givenMessage(await inbox.read({ inbox: 'owner' }, reading()))
    assert.equal(redactor.redact(`typed ${inboxCode} at ${inboxOrigin}/magic/${inboxToken}`), `typed {{code}} at ${inboxOrigin}/magic/{{link:1}}`)
    assert.equal(redactor.redact(`next=${encodeURIComponent(inboxSignIn)}`), `next=${encodeURIComponent(`${inboxOrigin}/magic/`)}{{link:1}}${encodeURIComponent('?key=')}{{link:1}}`)
    assert.equal(redactor.redact('771204 old-token-1'), '{{code}} {{link:1}}')
    const event = { schemaVersion: 1, runId: 'r', sequence: 1, time: 't', elapsedMs: 1, origin: 'parent', type: 'inbox.read', testId: 't', attemptId: 'a', inbox: 'owner', messages: 2, looks: 1, waitedMs: 3, subject: `Code ${inboxCode}`, wanted: inboxKey, failure: failure('timeout', `saw ${inboxSignIn}`) } as const
    assert.deepEqual(redactor.redactFields(retestEventSchema, event), { ...event, subject: 'Code {{code}}', wanted: '{{link:1}}', failure: failure('timeout', `saw ${inboxOrigin}/magic/{{link:1}}?key={{link:1}}`) })
  })

  test('a link carries a token when a path segment, a query value or the fragment reads as one', () => {
    const tokens = (address: string, codes: string[] = []) => readLink(address, codes)?.tokens
    assert.deepEqual(tokens(`${inboxOrigin}/magic/${inboxToken}?utm_source=mail`), [inboxToken])
    assert.deepEqual(tokens(`${inboxOrigin}/verify?oobCode=Ab3&apikey=x7&X-Amz-Signature=s1g`), ['Ab3', 'x7', 's1g'])
    assert.deepEqual(tokens(`${inboxOrigin}/done#access_token=fragment-token-1&state=a`), ['fragment-token-1'])
    assert.deepEqual(tokens(`${inboxOrigin}/confirm?c=${inboxCode}`, [inboxCode]), [inboxCode])
    assert.deepEqual(tokens(`${inboxOrigin}/confirm/${inboxCode}`, [inboxCode]), [inboxCode])
    assert.deepEqual(tokens(`${inboxOrigin}/reset?t=aGVsbG8gd29ybGQgdG9rZW4x`), ['aGVsbG8gd29ybGQgdG9rZW4x'])
    assert.deepEqual(tokens(`${inboxOrigin}/n?token=a%20b`), ['a%20b', 'a b'])
    assert.deepEqual(tokens('http://ada:pass%20word@127.0.0.1:4173/inbox'), ['pass%20word', 'pass word'])
    for (const plain of [inboxHelp, `${inboxOrigin}/blog/2026-10-11?utm_source=mail&ref=news`, `${inboxOrigin}/assets/release-checklist.pdf`, `${inboxOrigin}/keyword?design=wide`]) {
      assert.deepEqual(tokens(plain), [], plain)
    }
    assert.equal(readLink('mailto:help@tasks.test', []), undefined)
  })
})

describe('codes and links from an inbox', () => {
  async function received(inboxes: Record<string, LoadedInbox>): Promise<{ inbox: AttemptInbox; record: ReceivedMessageRecord }> {
    const { inbox } = inboxAttempt(inboxes, 0)
    const record = givenMessage(await inbox.read({ inbox: Object.keys(inboxes)[0] ?? 'owner' }, reading()))
    return { inbox, record }
  }

  test('a link opens by its number, and only on an origin of the test apps or of the inbox', async () => {
    const elsewhere = `https://login.elsewhere.test/verify/${inboxToken}`
    const { inbox, record } = await received({ owner: mailbox(() => [inboxMessage({ links: [{ url: inboxSignIn, text: 'Sign in' }, { url: inboxHelp, text: 'Help' }, { url: elsewhere, text: 'Verify' }, { url: 'mailto:help@tasks.test', text: 'Write' }], receivedAt: 5 })]) })
    const link = (number: number, isDefault = false) => ({ inbox: 'owner', message: record.id, link: number, ...(isDefault ? { default: true as const } : {}) })
    assert.deepEqual(inbox.resolveLink(link(1, true), { appOrigins: [inboxOrigin] }), { ok: true, url: inboxSignIn })
    assert.deepEqual(inbox.resolveLink(link(2), { appOrigins: [inboxOrigin] }), { ok: true, url: inboxHelp })
    assert.deepEqual(inbox.resolveLink(link(3), { appOrigins: [inboxOrigin] }), {
      ok: false,
      failure: {
        class: 'not_actionable',
        message: `Retest did not open {{link:3}} from the inbox "owner": it goes to https://login.elsewhere.test, and a link from this inbox may open only on ${inboxOrigin}. Add the origin to the inbox's origins if it belongs there.`,
        details: { origin: 'https://login.elsewhere.test' },
      },
    })
    assert.deepEqual(inbox.resolveLink(link(4), { appOrigins: [inboxOrigin] }), { ok: false, failure: failure('unsupported', '{{link:4}} from the inbox "owner" is not an http or https address, so Retest opened nothing.') })
    assert.deepEqual(inbox.resolveLink(link(5), { appOrigins: [inboxOrigin] }), { ok: false, failure: failure('usage', 'The message "Your sign-in code" from the inbox "owner" holds no link 5, so Retest opened nothing.') })
    assert.deepEqual(inbox.resolveLink({ inbox: 'owner', message: 'm9', link: 1 }, { appOrigins: [inboxOrigin] }), { ok: false, failure: failure('usage', 'This link belongs to no message the inbox "owner" gave this test, so Retest opened nothing.') })
    const { inbox: listed, record: again } = await received({ owner: mailbox(() => [inboxMessage({ links: [{ url: elsewhere, text: 'Verify' }], receivedAt: 5 })], ['https://login.elsewhere.test']) })
    assert.deepEqual(listed.resolveLink({ inbox: 'owner', message: again.id, link: 1 }, { appOrigins: [inboxOrigin] }), { ok: true, url: elsewhere })
  })

  test('a code is typed only on an origin of the test apps or of the inbox, and never into a native app', async () => {
    const { inbox, record } = await received({ owner: mailbox(() => [inboxMessage({ receivedAt: 5 })]) })
    const locator = { by: 'testId', value: 'code' } as const
    const fill = { kind: 'fill', locator, value: { inbox: 'owner', message: record.id, code: 1 } } as const
    assert.deepEqual(await inbox.resolveCode(fill, onPage(`${inboxOrigin}/verify`)), { ok: true, command: { kind: 'fill', locator, value: inboxCode, secret: 'code', allowedOrigins: [inboxOrigin] } })
    assert.deepEqual(await inbox.resolveCode(fill, onPage('https://evil.test/verify')), {
      ok: false,
      failure: {
        class: 'not_actionable',
        message: `Retest did not type the code from the inbox "owner": the page is on https://evil.test, and it may be typed only on ${inboxOrigin}. Add the origin to the inbox's origins if it belongs there.`,
        details: { origin: 'https://evil.test' },
      },
    })
    assert.deepEqual(await inbox.resolveCode(fill, onPage(undefined, { bundleId: 'dev.tasks.phone' })), {
      ok: false,
      failure: { class: 'unsupported', message: 'Retest types a code from an inbox only into a web page, and typed nothing into dev.tasks.phone.', details: { bundleId: 'dev.tasks.phone' } },
    })
    const electron = await inbox.resolveCode(fill, onPage(`${inboxOrigin}/verify`, { target: 'electron' }))
    assert.ok(!electron.ok)
    assert.equal(electron.failure.class, 'not_actionable')
    const { inbox: codeless, record: plain } = await received({ owner: mailbox(() => [inboxMessage({ codes: [], receivedAt: 5 })]) })
    assert.deepEqual(await codeless.resolveCode({ ...fill, value: { ...fill.value, message: plain.id } }, onPage(`${inboxOrigin}/verify`)), {
      ok: false,
      failure: failure('usage', 'The message "Your sign-in code" from the inbox "owner" holds no code, so Retest typed nothing.'),
    })
  })
})

describe('a received message in the test', () => {
  const record: ReceivedMessageRecord = {
    id: 'm1',
    inbox: 'owner',
    subject: 'Your sign-in code',
    from: 'noreply@tasks.test',
    text: 'Your code is {{code}}. Sign in at {{link:2}}.',
    codes: 1,
    links: [
      { text: 'Help', origin: inboxOrigin, path: '/help', token: false },
      { text: 'Sign in', origin: inboxOrigin, path: '/magic/{{link:2}}', token: true },
      { text: 'Verify', origin: inboxOrigin, path: '/verify/email', token: false },
    ],
    receivedAt: '2026-10-11T09:15:00.000Z',
  }
  const message = new ReceivedMessage(record)

  test('chooses the first link that carries a token by default, or a link by its number or its path', () => {
    assert.equal(String(message.link()), '{{link}}')
    assert.equal(JSON.stringify({ link: message.link(3) }), '{"link":"{{link:3}}"}')
    assert.equal(String(message.link({ path: '/magic' })), '{{link:2}}')
    assert.equal(String(message.link({ path: '/verify/email' })), '{{link:3}}')
    assert.throws(() => message.link(4), /link\(4\) takes a link's number from 1 to 3, the links of the message "Your sign-in code"\./)
    assert.throws(() => message.link({ path: '/verify/e' }), /link\(\{ path: "\/verify\/e" \}\) matches no link in the message "Your sign-in code"\. Its links go to \/help, \/magic\/\{\{link:2\}\}, \/verify\/email\./)
    assert.throws(() => message.link('2' as unknown as number), /link\(\) takes a link's number from 1/)
  })

  test('holds no code and no address: its code prints as a placeholder, and the message as JSON shows none', () => {
    assert.equal(String(message.code), '{{code}}')
    assert.equal(message.receivedAt.toISOString(), record.receivedAt)
    assert.deepEqual(JSON.parse(JSON.stringify(message)), { subject: record.subject, from: record.from, text: record.text, receivedAt: record.receivedAt, links: record.links, code: '{{code}}' })
  })
})

describe('inboxes in the config', () => {
  const apps = { web: { browser: 'chromium', baseUrl: inboxOrigin } }

  test('takes a function, or one with the origins its links and codes may also go to', () => {
    const owner = async () => []
    const loaded = validateConfig({ apps, inboxes: { owner, member: { messages: owner, origins: ['https://login.elsewhere.test/'] } } }, 'retest.config.ts')
    assert.ok(loaded.ok, loaded.ok ? '' : loaded.failure.message)
    assert.deepEqual([...(loaded.config.inboxes?.entries() ?? [])].map(([name, inbox]) => [name, inbox.origins]), [['owner', []], ['member', ['https://login.elsewhere.test']]])
    const none = validateConfig({ apps }, 'retest.config.ts')
    assert.ok(none.ok)
    assert.equal(none.config.inboxes, undefined)
  })

  test('names every problem at its key, and never quotes what a source holds', () => {
    const loaded = validateConfig({ apps, inboxes: { owner: 'secret mail', '9x': async () => [], member: { messages: 'x', origins: ['login.elsewhere.test'], filter: true } } }, 'retest.config.ts')
    assert.ok(!loaded.ok)
    assert.equal(
      loaded.failure.message,
      [
        'retest.config.ts has 5 problems:',
        "  inboxes.owner: expected a function that returns the inbox's messages, or { messages, origins }, received string",
        '  inboxes["9x"]: expected a name of letters, digits, "_" and "-" that starts with a letter, received "9x"',
        '  inboxes.member.filter: unknown key, expected messages or origins',
        "  inboxes.member.messages: expected a function that returns the inbox's messages, received string",
        '  inboxes.member.origins[0]: expected an origin such as https://example.com, received "login.elsewhere.test"',
      ].join('\n'),
    )
  })
})

describe('the inbox on the wire', () => {
  test('a read, its answer and its event are version 1 messages and events', () => {
    const read = { type: 'inbox', testId: 't', attemptId: 'a', id: 3, request: { inbox: 'owner', subject: { pattern: 'code', flags: 'i' } }, timeoutMs: 5000 } as const
    assert.deepEqual(parse(childMessageSchema, read), { ok: true, value: read })
    const answer = { type: 'inbox-result', id: 3, answer: { ok: true, message: { id: 'm1', inbox: 'owner', subject: 'S', from: 'f', text: 't', codes: 0, links: [], receivedAt: 'now' } } } as const
    assert.deepEqual(parse(parentMessageSchema, answer), { ok: true, value: answer })
    const command = { type: 'command', testId: 't', attemptId: 'a', id: 4, app: 'web', command: { kind: 'goto', url: { inbox: 'owner', message: 'm1', link: 2 } }, timeoutMs: 5000 } as const
    assert.deepEqual(parse(childMessageSchema, command), { ok: true, value: command })
    const fill = { ...command, command: { kind: 'fill', locator: { by: 'testId', value: 'code' }, value: { inbox: 'owner', message: 'm1', code: 1 } } } as const
    assert.deepEqual(parse(childMessageSchema, fill), { ok: true, value: fill })
  })
})

describe('an inbox in a run', async () => {
  const config = `import { chromium, defineConfig } from '@rehearsal-labs/retest'

const message = (link: string) => ({
  subject: 'Your sign-in code',
  from: 'noreply@tasks.test',
  text: 'Your code is ${inboxCode}. Or open ' + link + ' to sign in.',
  codes: ['${inboxCode}'],
  links: [{ url: link, text: 'Sign in' }, { url: '${inboxHelp}', text: 'Help' }],
  receivedAt: Date.now(),
})

export default defineConfig({
  apps: { web: chromium({ baseUrl: '${inboxOrigin}', executablePath: '/fake/chromium' }) },
  inboxes: {
    owner: async () => [message('${inboxSignIn}')],
    stranger: { messages: async () => [message('https://login.elsewhere.test/verify/${inboxToken}')] },
  },
})
`
  const tests = `import { expect, inbox, test } from '@rehearsal-labs/retest'

test('signs in with the code and the link from the inbox', async ({ page }) => {
  const message = await inbox('owner').latest({ subject: 'sign-in code' })
  console.log('the message reads', message.text, String(message.code), String(message.link()), JSON.stringify(message))
  expect(message.text).toBe('Your code is {{code}}. Or open {{link:1}} to sign in.')
  expect(message.links.map((link) => link.path)).toEqual(['/magic/{{link:1}}', '/help'])
  await page.goto('/login')
  await page.getByTestId('password').fill(message.code)
  await expect(page.getByTestId('typed-value')).toHaveText('{{code}}')
  await page.goto(message.link())
  await expect(page).toHaveURL(/\\/magic\\/\\{\\{link:1\\}\\}$/)
  await page.goto(message.link({ path: '/help' }))
})

test('a link to an origin the test may not open is refused', async ({ page }) => {
  const message = await inbox('stranger').latest()
  await page.goto(message.link())
})

test('a read that finds nothing fails, naming the inbox', async () => {
  await inbox('owner').latest({ subject: 'nothing like this', timeout: 300 })
})
`
  const commands: BrowserCommand[] = []
  const printed: string[] = []
  const writer = { write: (text: string) => void printed.push(text) }
  const reporters = [createHumanReporter({ stdout: writer, stderr: writer, color: false, runFolder: 'run' }), createAgentReporter({ stdout: writer, runFolder: 'run' })]
  const record = await runProject(tempProject({ 'retest.config.ts': config, 'tests/inbox.retest.ts': tests }), {
    files: ['tests/inbox.retest.ts'],
    fake: { onCommand: (command) => void commands.push(command) },
    reporters,
  })
  const [signsIn, stranger, nothing] = record.result.files[0]?.tests ?? []

  test('the test signs in: the page types the code and opens the link, and the test holds neither', () => {
    assert.equal(signsIn?.status, 'passed', JSON.stringify(signsIn?.failure))
    assert.deepEqual(record.browsers[0]?.pages[0]?.typed, [{ value: inboxCode, secret: 'code', url: `${inboxOrigin}/login` }])
    const gotos = commands.flatMap((command) => (command.kind === 'goto' ? [command.url] : []))
    assert.deepEqual(gotos, ['/login', inboxSignIn, inboxHelp])
    const log = record.output.map((chunk) => chunk.text).join('')
    assert.match(log, /the message reads Your code is \{\{code\}\}\. Or open \{\{link:1\}\} to sign in\. \{\{code\}\} \{\{link\}\} \{"subject"/)
  })

  test('a link to another origin is refused, naming it, and nothing opens', () => {
    assert.equal(stranger?.status, 'failed')
    assert.deepEqual(stranger?.failure?.class, 'not_actionable')
    assert.match(stranger?.failure?.message ?? '', /^Retest did not open \{\{link\}\} from the inbox "stranger": it goes to https:\/\/login\.elsewhere\.test, and a link from this inbox may open only on http:\/\/127\.0\.0\.1:4173\./)
    const refused = eventsOfType(record.events, 'action.failed').filter((event) => event.testId === stranger?.testId)
    assert.deepEqual(refused.map((event) => [event.command, event.secret, event.inbox, event.failure.details]), [['goto', 'link', 'stranger', { origin: 'https://login.elsewhere.test' }]])
  })

  test('a read that finds nothing fails with a timeout that says what the inbox held', () => {
    assert.equal(nothing?.status, 'failed')
    assert.equal(nothing?.failure?.class, 'timeout')
    assert.match(nothing?.failure?.message ?? '', /^No message arrived in the inbox "owner" within 300 ms\. .*none of them has a subject matching 'nothing like this'\.$/)
  })

  test('each read is an event, with the subject as the test read it, and each code fill and link names the inbox', () => {
    const reads = eventsOfType(record.events, 'inbox.read')
    assert.deepEqual(
      reads.map((event) => [event.testId, event.inbox, event.messages, event.subject, event.wanted, event.codes, event.links, event.failure?.class, event.origin]),
      [
        [signsIn?.testId, 'owner', 1, 'Your sign-in code', 'sign-in code', 1, 2, undefined, 'parent'],
        [stranger?.testId, 'stranger', 1, 'Your sign-in code', undefined, 1, 2, undefined, 'parent'],
        [nothing?.testId, 'owner', 1, undefined, 'nothing like this', undefined, undefined, 'timeout', 'parent'],
      ],
    )
    const actions = eventsOfType(record.events, 'action.completed').filter((event) => event.testId === signsIn?.testId)
    assert.deepEqual(
      actions.map((event) => [event.command, event.secret, event.inbox, event.valueLength, event.pageUrl]),
      [
        ['goto', undefined, undefined, undefined, `${inboxOrigin}/login`],
        ['fill', 'code', 'owner', undefined, `${inboxOrigin}/login`],
        ['goto', 'link', 'owner', undefined, `${inboxOrigin}/magic/{{link:1}}`],
        ['goto', 'link:2', 'owner', undefined, `${inboxOrigin}/help`],
      ],
    )
    const navigations = eventsOfType(record.events, 'navigation').filter((event) => event.testId === signsIn?.testId).map((event) => event.url)
    assert.deepEqual(navigations, [`${inboxOrigin}/login`, `${inboxOrigin}/magic/{{link:1}}`, `${inboxOrigin}/help`])
  })

  test('the timeline in inspect and in the HTML report shows each read, and a failed one as failed', () => {
    const run = recordEvents(record.events)
    const lines = (testId: string | undefined) => {
      const found = record.result.files[0]?.tests.find((each) => each.testId === testId)
      const events = [...run.tests.values()].find((each) => each.testId === testId)?.events
      assert.ok(found !== undefined && events !== undefined)
      const options = { style: createStyle(false), runFolder: record.folder, targets: runTargets(run) }
      return { text: renderTimeline(found, events, options), html: markupText(timelineView(found, events)) }
    }
    const given = lines(signsIn?.testId)
    assert.match(given.text, /inbox owner gave "Your sign-in code" after 1 look/)
    assert.match(given.html, /inbox owner gave &quot;Your sign-in code&quot; after 1 look/)
    const none = lines(nothing?.testId)
    assert.match(none.text, /✗ inbox owner gave no message after \d+ looks .*timeout/)
  })

  test('no code and no token is anywhere in the run folder, the output or a report', async () => {
    const files = readdirSync(record.folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    assert.ok(files.length > 3)
    for (const file of files) {
      const text = readFileSync(join(file.parentPath, file.name), 'latin1')
      for (const value of [inboxCode, inboxToken, inboxKey]) assert.ok(!text.includes(value), `${file.name} holds ${value}`)
    }
    const terminal = printed.join('')
    assert.match(terminal, /Retest did not open \{\{link\}\} from the inbox "stranger"/, 'the reports print the refusal')
    const report = await buildReport({ directory: record.folder, shown: 'run', source: 'run', result: record.result, events: record.events, warnings: [] })
    assert.match(report, /inbox owner gave &quot;Your sign-in code&quot;/)
    for (const value of [inboxCode, inboxToken, inboxKey]) {
      assert.ok(!record.output.some((chunk) => chunk.text.includes(value)), `the output holds ${value}`)
      assert.ok(!terminal.includes(value), `the human or agent report holds ${value}`)
      assert.ok(!report.includes(value), `the HTML report holds ${value}`)
    }
  })
})

describe('a run whose config declares no inbox', async () => {
  const record = await runProject(
    tempProject({
      'retest.config.ts': `import { chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({ apps: { web: chromium({ baseUrl: '${inboxOrigin}', executablePath: '/fake/chromium' }) } })
`,
      'tests/inbox.retest.ts': `import { inbox, test } from '@rehearsal-labs/retest'

test('reads an inbox the config does not declare', async () => {
  await inbox('owner').latest()
})
`,
    }),
    { files: ['tests/inbox.retest.ts'] },
  )

  test('refuses the read, saying the run has no inboxes, and writes it down without asking any mailbox', () => {
    const [refused] = record.result.files[0]?.tests ?? []
    assert.deepEqual([refused?.status, refused?.failure?.class, refused?.failure?.message], ['failed', 'usage', 'inbox("owner") needs a config that declares it. This run has no inboxes.'])
    assert.deepEqual(
      eventsOfType(record.events, 'inbox.read').map((event) => [event.inbox, event.looks, event.messages, event.failure?.class]),
      [['owner', 0, 0, 'usage']],
    )
  })
})

// ---------------------------------------------------------------------------
// lastRunFile path resolution and write error handling
// ---------------------------------------------------------------------------

describe('lastRunFile', () => {
  const tests = `import { expect, test } from '@rehearsal-labs/retest'

test('fails', async ({ page }) => {
  await page.goto('/')
  expect(1).toBe(2)
})
`

  async function runIn(root: string, lastRun?: RunOptions['lastRunFile']) {
    const { launch } = fakeLauncher()
    const outputDir = newRunFolder()
    const result = await runFilesWith(
      {
        files: ['tests/a.retest.ts'],
        rootDir: root,
        apps: { kind: 'browser', browserPath: '/fake/chromium', baseUrl: 'http://127.0.0.1:4173' },
        timeouts: quickTimeouts,
        outputDir,
        headless: true,
        signal: new AbortController().signal,
        ...(lastRun === undefined ? {} : { lastRunFile: lastRun }),
      },
      [],
      launch,
    )
    return { result, events: readEvents(outputDir).events }
  }

  function recordedTests(path: string): string[] {
    const parsed = parse(lastRunSchema, JSON.parse(readFileSync(path, 'utf8')))
    assert.ok(parsed.ok)
    return parsed.value.tests.map((entry) => entry.testId)
  }

  test('false records nothing, and leaves no .retest folder under the root, where the default records', async () => {
    const recorded = tempProject({ 'tests/a.retest.ts': tests })
    await runIn(recorded)
    assert.deepEqual(recordedTests(join(recorded, lastRunFile)), ['tests/a.retest.ts > fails'])
    const unrecorded = tempProject({ 'tests/a.retest.ts': tests })
    const { result } = await runIn(unrecorded, false)
    assert.equal(result.exitCode, 1)
    assert.equal(existsSync(join(unrecorded, '.retest')), false)
  })

  test('a path records there, making its folder, and nothing under the root', async () => {
    const root = tempProject({ 'tests/a.retest.ts': tests })
    const path = join(tempFolder('last-run-'), 'records', 'run.json')
    const { result } = await runIn(root, path)
    assert.equal(result.exitCode, 1)
    assert.deepEqual(recordedTests(path), ['tests/a.retest.ts > fails'])
    assert.equal(existsSync(join(root, '.retest')), false)
  })

  test('a path the run cannot write is a failure to keep the output, naming that path', async () => {
    const root = tempProject({ 'tests/a.retest.ts': tests })
    const blocker = join(tempFolder('last-run-'), 'a-file')
    writeFileSync(blocker, '')
    const path = join(blocker, 'run.json')
    const { result, events } = await runIn(root, path)
    assert.equal(result.exitCode, 2)
    assert.equal(result.failure?.class, 'reporting_failed')
    assert.match(result.failure?.message ?? '', new RegExp(`^Retest could not write ${path.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}: `))
    assert.deepEqual(eventsOfType(events, 'run.finished')[0]?.failure, result.failure)
  })

  test('a relative path is resolved from the current directory, as the output folder is', () => {
    const root = tempFolder('last-run-')
    assert.equal(lastRunPath(root, undefined), join(root, lastRunFile))
    assert.equal(lastRunPath(root, 'records/run.json'), resolve('records/run.json'))
    assert.equal(lastRunPath(root, false), undefined)
  })
})

// ---------------------------------------------------------------------------
// Held pages: keeping a live page past run end, session budget, loss, release
// ---------------------------------------------------------------------------

describe('a run that keeps its page', () => {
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
  const heldPassword = 'held-page-secret-5521'

  type Launcher = { launch: LaunchBrowser; browsers: FakeBrowser[] }
  type Ran = { folder: string; events: RetestEvent[]; browsers: FakeBrowser[]; written: RunResult | undefined }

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

  async function options(grep: string, extra: Partial<RunOptions> = {}): Promise<RunOptions> {
    const root = tempProject({ [configFileName]: config, 'tests/held.retest.ts': tests })
    const loaded = await loadConfig(join(root, configFileName))
    assert.ok(loaded.ok, loaded.ok ? '' : loaded.failure.message)
    const secrets = resolveSecrets(loaded.config, { RETEST_UNIT_HELD_PASSWORD: heldPassword })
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
    const kept = await runFilesWith({ ...given, keep }, [], launch)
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

  const varying = new Set(['runId', 'attemptId', 'sessionId', 'startedAt', 'finishedAt', 'durationMs', 'elapsedMs', 'time', 'capturedAt', 'capturedElapsedMs', 'takenAt', 'waitedMs', 'path', 'sequence', 'rootDir', 'file', 'sha256', 'pid', 'attempts', 'observationId'])

  function comparable(value: unknown): unknown {
    return JSON.parse(JSON.stringify(value, (key, each: unknown) => (varying.has(key) ? undefined : typeof each === 'string' ? each.replace(/Looked \d+ times? in/g, 'Looked in') : each)))
  }

  function withoutLooks(events: readonly RetestEvent[]): RetestEvent[] {
    return events.filter((event) => event.type !== 'observation')
  }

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
    assert.ok(!run.events.some((event) => JSON.stringify(event).includes(heldPassword)))

    assert.deepEqual(await run.held.release(), [])
    assert.deepEqual([page.disposed, browser.closed, run.held.connected, run.held.released], [true, true, false, true])
    assert.deepEqual(await run.held.release(), [], 'a second release answers as the first')
  })

  test('keeps nothing of a test that passed, unless it keeps always', async () => {
    const passed = await keeping('shows the save button', 'on-failure')
    assert.equal(onlyTest(passed.result).status, 'passed')
    assert.equal(passed.held, undefined)
    assert.equal(passed.notHeld, 'The test did not fail, so no page was kept.')
    assert.deepEqual(pagesOf(passed.browsers).map((page) => page.disposed), [true])
    assert.deepEqual(passed.browsers.map((browser) => browser.closed), [true])

    const always = await keeping('shows the save button', 'always')
    assert.equal(onlyTest(always.result).status, 'passed')
    assert.ok(always.held !== undefined, always.notHeld)
    assert.deepEqual(pagesOf(always.browsers).map((page) => page.disposed), [false])
    await always.held.release()
    assert.deepEqual(always.browsers.map((browser) => browser.closed), [true])
  })

  test('writes the same result and the same events with keep as without it, and tells of a browser lost while held', async () => {
    const { launch, browsers } = fakeLauncher()
    const given = await options('saves a draft')
    const plain = await runFilesWith(given, [], launch)
    const plainEvents = readEvents(given.outputDir).events
    const kept = await keeping('saves a draft', 'on-failure')
    assert.deepEqual(comparable(kept.result), comparable(plain))
    assert.deepEqual(withoutLooks(kept.events).map((event) => event.type), withoutLooks(plainEvents).map((event) => event.type))
    assert.deepEqual(comparable(withoutLooks(kept.events)), comparable(withoutLooks(plainEvents)))
    assert.deepEqual(browsers.map((browser) => browser.closed), [true])
    assert.ok(kept.held !== undefined, kept.notHeld)
    const heard: string[] = []
    kept.held.onLost((reason) => heard.push(reason))
    kept.browsers[0]?.disconnect('The browser process exited.')
    assert.deepEqual(heard, ['The browser process exited.'])
    assert.deepEqual([kept.held.lost, kept.held.connected], ['The browser process exited.', false])
    const late: string[] = []
    kept.held.onLost((reason) => late.push(reason))
    assert.deepEqual(late, ['The browser process exited.'], 'a listener that comes after the loss hears it at once')
    await kept.held.release()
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
