import type { TestContext } from 'node:test'
import type { FixtureProxy, ProxyOptions } from '../../fixtures/proxy/server.ts'
import type { TaskApp } from '../../fixtures/task-app/server.ts'
import type { AppServerFlags } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { PROXY_HEADER, startProxy } from '../../fixtures/proxy/server.ts'
import { PROXY_CHECK_PATH } from '../../fixtures/task-app/proxy-page.ts'
import { SESSION_COOKIE, TASK_APP_PASSWORD } from '../../fixtures/task-app/sign-in.ts'
import { appLogFile } from '../../src/protocol/run-folder.ts'
import { serverStopSignal } from '../../src/shared/process-system.ts'
import { browserPath, openApp, servePages } from './browser-harness.ts'
import {
  answersAt,
  appServerCommand,
  appServersOn,
  browserVersion,
  budgets,
  childLog,
  configSource,
  eventsOf,
  filesHolding,
  freePort,
  isRunning,
  onlyEvent,
  resultOf,
  resultsNamed,
  runCli,
  runProject,
  scratchFolder,
  secondBrowserPath,
  startAppServerFixture,
  testNamed,
  textHolds,
  writeProject,
} from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'

// CLI doctor, managed app servers, secrets redaction & origin rules, saved sign-in states, and proxy targets.

// --- Doctor ---

test('doctor reports every browser, target proxy and secret, starts and stops a managed server, and exits 0', async (t) => {
  const [port, closedProxyPort] = [await freePort(), await freePort()]
  const url = `http://127.0.0.1:${port}`
  const closedProxy = `http://127.0.0.1:${closedProxyPort}`
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: {
    web: app({
      baseUrl: ${JSON.stringify(url)},
      start: { command: ${JSON.stringify(appServerCommand(port, { delayMs: 300, child: true }))}, ready: ${JSON.stringify(url)} },
      targets: {
        chrome: chrome(),
        testing: chromium({ executablePath: ${JSON.stringify(secondBrowserPath())} }),
        pixel: chrome({ emulate: 'Pixel 9' }),
        proxied: chrome({ proxy: { server: ${JSON.stringify(closedProxy)}, bypass: ['<-loopback>'] } }),
      },
    }),
  },
  secrets: { password: env('RETEST_E2E_PASSWORD') },
}`),
  })
  const doctor = await runCli(t, ['doctor'], { cwd: root, env: { RETEST_E2E_PASSWORD: 'set for the check', NO_COLOR: '1' } })

  assert.equal(doctor.exit.code, 0, `${doctor.stdout}\n${doctor.stderr}`)
  const lines = doctor.stdout.split('\n').map((line) => line.trim().replaceAll(/ {2,}/g, ' | '))
  assert.ok(lines.includes(`web | chrome() | ✓ Chrome ${browserVersion(browserPath())} | ${browserPath()}`), doctor.stdout)
  assert.ok(lines.includes(`testing: chromium() | ✓ Chrome ${browserVersion(secondBrowserPath())} | ${secondBrowserPath()}`), doctor.stdout)
  assert.ok(lines.includes(`pixel: chrome({ emulate: 'Pixel 9' }) | ✓ Chrome ${browserVersion(browserPath())} | ${browserPath()}`), doctor.stdout)
  assert.ok(doctor.stdout.includes(`· proxy ${closedProxy} · bypass <-loopback>`), doctor.stdout)
  assert.ok(lines.some((line) => line.includes(`✓ started, ${url} answered after`) && line.endsWith(', then stopped')), doctor.stdout)
  assert.ok(lines.includes('secrets | password | ✓ RETEST_E2E_PASSWORD is set'), doctor.stdout)
  assert.ok(lines.includes('Ready. 1 app, 4 targets.'), doctor.stdout)
  assert.deepEqual(await appServersOn(port), [], 'the server doctor started, and its child, were stopped')
  assert.equal(await answersAt(url), false)
  assert.equal(existsSync(join(root, '.retest', 'doctor')), false, 'with nothing to fix, doctor keeps no logs')
})

test('doctor reports a missing browser, one that does not start, an app that does not answer and a server that never does, each with its fix', async (t) => {
  const [deadPort, silentPort] = [await freePort(), await freePort()]
  const silent = `http://127.0.0.1:${silentPort}`
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: {
    web: chromium({ executablePath: '/nonexistent/chromium', baseUrl: 'http://127.0.0.1:${deadPort}' }),
    admin: chromium({ executablePath: ${JSON.stringify(process.execPath)} }),
    api: chrome({
      baseUrl: ${JSON.stringify(silent)},
      start: { command: ${JSON.stringify(appServerCommand(silentPort, { neverListen: true, printEnv: 'RETEST_E2E_TOKEN' }))}, ready: ${JSON.stringify(silent)}, timeoutMs: 1000 },
    }),
  },
  secrets: { password: env('RETEST_E2E_UNSET'), token: env('RETEST_E2E_TOKEN') },
}`),
  })
  const token = 'doctor-token-9f2a'
  const doctor = await runCli(t, ['doctor'], { cwd: root, env: { NO_COLOR: '1', RETEST_E2E_TOKEN: token } })

  assert.equal(doctor.exit.code, 2, doctor.stderr)
  const text = doctor.stdout
  const missing = resolve(root, '/nonexistent/chromium')
  assert.ok(text.includes(`✗ No browser at ${missing}. Pass the path to a Chromium or Chrome executable.`), text)
  assert.match(text, new RegExp(`http://127\\.0\\.0\\.1:${deadPort} +✗ did not answer\\n +Start the app, or add start to the config so Retest starts it\\.`))
  assert.match(text, new RegExp(`✗ The server for api did not answer at ${silent} within 1000 ms\\.`))
  assert.match(text, /Check start in the config: its command, and ready, the address that answers once the app is up\./)
  assert.match(text, /✗ The secret "password" reads RETEST_E2E_UNSET, which is not set\./)
  assert.match(text, /5 problems\. Fix them and run npx retest doctor again\./)
  assert.deepEqual(await appServersOn(silentPort), [], 'the server that never answered was stopped')

  const log = /The browser's log is at (\S+)\./.exec(text)?.[1]
  assert.ok(log !== undefined, text)
  assert.ok(log.startsWith(join(realpathSync(root), '.retest', 'doctor')), `the log is kept under .retest/doctor: ${log}`)
  assert.ok(existsSync(log), `${log} exists`)
  const serverLog = readFileSync(join(dirname(log), appLogFile('api').slice('logs/'.length)), 'utf8')
  assert.match(serverLog, /^RETEST_E2E_TOKEN=\{\{token\}\}$/m, serverLog)
  assert.ok(!serverLog.includes(token), 'the kept log never holds the value')
  assert.ok(!doctor.stdout.includes(token) && !doctor.stderr.includes(token))
})

test('doctor without a config says how to write one', async (t) => {
  const empty = await scratchFolder(t, 'retest-project-')
  const doctor = await runCli(t, ['doctor'], { cwd: empty })
  assert.equal(doctor.exit.code, 2)
  assert.match(doctor.stderr, /doctor checks the browsers and apps in a config\. No retest\.config\.ts here\. Run npx retest init to write one\./)
})

// --- Managed app servers ---

const servedTests = `import { expect, test } from '@rehearsal-labs/retest'

test('opens the served page', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading')).toHaveText('Served by the app server')
})

test('opens it again', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading')).toHaveText('Served by the app server')
})
`

type ServedProject = { root: string; url: string; port: number }
type ServedOptions = { port?: number; flags?: AppServerFlags; command?: string; timeoutMs?: number; tests?: string }

async function servedProject(t: TestContext, options: ServedOptions = {}): Promise<ServedProject> {
  const port = options.port ?? (await freePort())
  const url = `http://127.0.0.1:${port}`
  const command = options.command ?? appServerCommand(port, options.flags)
  const timeout = options.timeoutMs === undefined ? '' : `, timeoutMs: ${options.timeoutMs}`
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: { web: chrome({ baseUrl: ${JSON.stringify(url)}, start: { command: ${JSON.stringify(command)}, ready: ${JSON.stringify(url)}${timeout} } }) },
}`),
    'tests/served.retest.ts': options.tests ?? servedTests,
  })
  return { root, url, port }
}

test('start runs the server, waits until ready answers, logs its output, and stops its whole group at the end', async (t) => {
  const { root, url, port } = await servedProject(t, { flags: { delayMs: 700, child: true } })
  const run = await runProject(t, root)

  assert.equal(run.exit.code, 0, run.stderr)
  const started = onlyEvent(run.events, 'app.started')
  assert.deepEqual([started.app, started.ready], ['web', url])
  assert.ok(started.durationMs >= 700, `ready answered after ${started.durationMs} ms, before the server listened`)
  const firstTest = eventsOf(run.events, 'test.started')[0]
  assert.ok(firstTest !== undefined && started.sequence < firstTest.sequence, 'the server was ready before the test started')

  const log = readFileSync(join(run.output, appLogFile('web')), 'utf8')
  for (const line of ['starting', 'app server writes to stderr too', `listening on ${url}`, 'GET /', `stopping on ${serverStopSignal}`]) {
    assert.ok(log.includes(line), `the server log holds "${line}":\n${log}`)
  }
  const child = Number(/^child pid (\d+)$/m.exec(log)?.[1])
  assert.ok(Number.isInteger(child), 'the server started its child')
  assert.equal(isRunning(child), false, 'the child in the server group was stopped too')
  assert.deepEqual(await appServersOn(port), [])
  assert.equal(await answersAt(url), false)
})

test('a server already answering at ready is used, never started again, and left running', async (t) => {
  const port = await freePort()
  const { pid, url } = await startAppServerFixture(t, port)
  const { root } = await servedProject(t, { port })
  const run = await runProject(t, root)

  assert.equal(run.exit.code, 0, run.stderr)
  assert.deepEqual(eventsOf(run.events, 'app.started'), [])
  assert.deepEqual(onlyEvent(run.events, 'app.reused').ready, url)
  assert.equal(isRunning(pid), true, 'the server Retest found running is still running')
  assert.equal(await answersAt(url), true)
})

test('a server that never answers is a setup failure for every test that needs it, and is stopped', async (t) => {
  const { root, url, port } = await servedProject(t, { flags: { neverListen: true, child: true }, timeoutMs: 1500 })
  const run = await runProject(t, root)

  assert.equal(run.exit.code, 2, run.stderr)
  const failed = onlyEvent(run.events, 'app.failed')
  assert.equal(failed.failure.class, 'setup_failed')
  assert.match(failed.failure.message, new RegExp(`^The server for web did not answer at ${url} within 1500 ms\\. Its output is in .+app-web-[a-z0-9-]+\\.log\\.$`))
  const tests = resultOf(run).files.flatMap((file) => file.tests)
  assert.equal(tests.length, 2)
  for (const each of tests) {
    assert.equal(each.status, 'not_run')
    assert.deepEqual(each.failure, failed.failure)
  }
  assert.equal(eventsOf(run.events, 'browser.started').length, 1)
  assert.deepEqual(await appServersOn(port), [])
  assert.match(readFileSync(join(run.output, appLogFile('web')), 'utf8'), /starting/)
})

test('a server that exits before it answers is a setup failure that gives its exit', async (t) => {
  const { root, url } = await servedProject(t, { command: process.platform === 'win32' ? 'echo about to fail& exit 3' : 'echo about to fail; exit 3' })
  const run = await runProject(t, root)

  assert.equal(run.exit.code, 2, run.stderr)
  assert.match(onlyEvent(run.events, 'app.failed').failure.message, new RegExp(`^The server for web exited with exit code 3 before ${url} answered\\.`))
  assert.match(readFileSync(join(run.output, appLogFile('web')), 'utf8'), /about to fail/)
})

const killingTests = `import { expect, test } from '@rehearsal-labs/retest'

test('the server stops in the middle', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading')).toHaveText('Served by the app server')
  process.kill(Number(await page.getByTestId('server-pid').textContent()), 'SIGKILL')
  await new Promise((resolve) => setTimeout(resolve, 1000))
  await page.goto('/')
})

test('opens the page after', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading')).toHaveText('Served by the app server')
})
`

test('a server Retest started that exits before a failing action leaves that test unfinished, names its exit, stops the run with exit 2, and is not retried', async (t) => {
  const { root, port } = await servedProject(t, { tests: killingTests })
  const run = await runProject(t, root, { args: ['--retries', '1'] })

  assert.equal(run.exit.code, 2, run.stderr)
  const [stopped, after] = [testNamed(run, 'the server stops in the middle'), testNamed(run, 'opens the page after')]
  assert.deepEqual([stopped.status, stopped.failure?.class], ['error', 'session_lost'], JSON.stringify(stopped.failure))
  assert.match(stopped.failure?.message ?? '', /^The server Retest started for web exited with (signal SIGKILL|exit code \d+)\. A test of web cannot pass without its server\. Its output is in .+app-web-[a-z0-9-]+\.log\.$/)
  assert.match(String(stopped.failure?.details?.['also']), /^[a-z_]+: .*ERR_CONNECTION_REFUSED/m, 'the failed action stays under the lost server')
  assert.notEqual(after.status, 'passed', JSON.stringify(after))
  assert.equal(after.failure?.message, stopped.failure?.message)
  assert.deepEqual([stopped.attempts, after.attempts, eventsOf(run.events, 'test.started').filter((event) => event.retry !== undefined)], [undefined, undefined, []], 'a gone server stays gone, so no retry runs')
  assert.deepEqual(await appServersOn(port), [])
})

// A wrapper such as npm run start outlives its server, so only the ready address tells that the server is gone.
const wrappedKillingTests = `import { expect, test } from '@rehearsal-labs/retest'

test('the server stops as the test ends', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading')).toHaveText('Served by the app server')
  process.kill(Number(await page.getByTestId('server-pid').textContent()), 'SIGKILL')
})
`

test('a server under a wrapper that is gone when a test ends leaves that test unfinished, though the test did not fail', async (t) => {
  const port = await freePort()
  const server = appServerCommand(port)
  const command = process.platform === 'win32' ? `${server} & ping -n 30 127.0.0.1 > nul` : `${server}; sleep 30`
  const { root, url } = await servedProject(t, { port, command, tests: wrappedKillingTests })
  const run = await runProject(t, root, { reporter: 'human', args: ['--no-agent'] })

  assert.equal(run.exit.code, 2, run.stdout)
  const stopped = testNamed(run, 'the server stops as the test ends')
  assert.deepEqual([stopped.status, stopped.failure?.class], ['error', 'session_lost'], JSON.stringify(stopped.failure))
  const words = `The server Retest started for web did not answer at ${url} when a test of web ended. A test of web cannot pass without its server. Its output is in `
  assert.ok(stopped.failure?.message.startsWith(words), stopped.failure?.message)
  assert.match(run.stdout, /Server lost/)
  assert.doesNotMatch(run.stdout, /Browser lost/)
  assert.deepEqual(await appServersOn(port), [])
})

test('a server that ignores SIGTERM is killed after the close grace, with its group', async (t) => {
  const { root, port } = await servedProject(t, { flags: { ignoreTerm: true, child: true } })
  const run = await runProject(t, root)

  assert.equal(run.exit.code, 0, run.stderr)
  assert.match(readFileSync(join(run.output, appLogFile('web')), 'utf8'), new RegExp(`ignoring ${serverStopSignal}`))
  assert.deepEqual(await appServersOn(port), [])
})

// --- Secrets ---

const trustedSecret = 'trusted-value-5b1c9e'
const secretEnv = { RETEST_E2E_PASSWORD: TASK_APP_PASSWORD, RETEST_E2E_TRUSTED: trustedSecret }
const oneTimeCodes = ['one-time-1-code', 'one-time-2-code']

function secretTests(elsewhere: string): string {
  return `import { expect, secret, test } from '@rehearsal-labs/retest'

test('signs in with a secret, and reads the page with the value written as its name', async ({ page }) => {
  console.log('the variable in the test process is', process.env['RETEST_E2E_PASSWORD'] === undefined ? 'absent' : 'present')
  console.log('a secret prints as', String(secret('password')), JSON.stringify({ password: secret('password') }))
  await page.goto('/login')
  await page.getByLabel('User name').fill(secret('password'))
  await page.getByLabel('Password').fill(secret('password'))
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByTestId('account')).toHaveText('Signed in as {{password}}')
  await expect(page.getByTestId('stored-user')).toHaveText('{{password}}')
  await expect(page.getByLabel('Password')).toHaveCount(0)
})

test('a failure that quotes page text quotes the name, not the value', async ({ page }) => {
  await page.goto('/login')
  await page.getByLabel('User name').fill(secret('password'))
  await page.getByLabel('Password').fill(secret('password'))
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByTestId('account')).toHaveText('Signed out')
})

test('a function source is read on each use', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill(secret('code'))
  await expect(page.getByLabel('Title')).toHaveValue('{{code}}')
  await page.getByLabel('Title').fill(secret('code'))
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByTestId('saved-task')).toHaveText('{{code}}')
})

test('a function source that fails fails the fill, naming the secret', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Title').fill(secret('broken'))
})

test.describe('origins', (test) => {
  test.afterEach(async ({ page }) => {
    await expect(page.getByLabel('Title')).toHaveValue('')
  })

  test('a secret is never typed on an origin it is not bound to', async ({ page }) => {
    await page.goto(${JSON.stringify(`${elsewhere}/`)})
    await page.getByLabel('Title').fill(secret('password'))
  })
})

test('a secret is typed on an origin secretOrigins binds it to', async ({ page }) => {
  await page.goto(${JSON.stringify(`${elsewhere}/`)})
  await page.getByLabel('Title').fill(secret('trusted'))
  await expect(page.getByLabel('Title')).toHaveValue('{{trusted}}')
})

test('an app server that prints a secret has it written as its name in its log', { apps: ['server'] }, async ({ server }) => {
  await server.goto('/')
  await expect(server.getByRole('heading')).toHaveText('Served by the app server')
})
`
}

test('a secret never reaches the test process, the run folder or the output, and is typed only where it is bound', async (t) => {
  const [app, elsewhere] = [await openApp(t), await openApp(t)]
  const port = await freePort()
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: {
    web: chrome({ baseUrl: ${JSON.stringify(app.url)} }),
    server: chrome({
      baseUrl: 'http://127.0.0.1:${port}',
      start: { command: ${JSON.stringify(appServerCommand(port, { printEnv: 'RETEST_E2E_PASSWORD' }))}, ready: 'http://127.0.0.1:${port}' },
    }),
  },
  defaultApp: 'web',
  secrets: {
    password: env('RETEST_E2E_PASSWORD'),
    trusted: env('RETEST_E2E_TRUSTED'),
    code: (() => {
      let calls = 0
      return () => 'one-time-' + ++calls + '-code'
    })(),
    broken: async () => {
      throw new Error('the vault is down')
    },
  },
  secretOrigins: { trusted: [${JSON.stringify(elsewhere.url)}] },
}`),
    'tests/secrets.retest.ts': secretTests(elsewhere.url),
  })
  const run = await runProject(t, root, { env: secretEnv, reporter: 'human', args: ['--no-agent'] })

  assert.equal(run.exit.code, 1, `${run.stdout}\n${run.stderr}`)
  const outcome = (name: string) => {
    const found = testNamed(run, name)
    return [found.status, found.failure?.class]
  }
  assert.deepEqual(outcome('signs in with a secret, and reads the page with the value written as its name'), ['passed', undefined])
  assert.deepEqual(outcome('a failure that quotes page text quotes the name, not the value'), ['failed', 'check_failed'])
  assert.deepEqual(outcome('a function source is read on each use'), ['passed', undefined])
  assert.deepEqual(outcome('a function source that fails fails the fill, naming the secret'), ['error', 'setup_failed'])
  assert.deepEqual(outcome('a secret is never typed on an origin it is not bound to'), ['failed', 'not_actionable'])
  assert.deepEqual(outcome('a secret is typed on an origin secretOrigins binds it to'), ['passed', undefined])
  assert.deepEqual(outcome('an app server that prints a secret has it written as its name in its log'), ['passed', undefined])

  const signedInTest = testNamed(run, 'signs in with a secret, and reads the page with the value written as its name')
  const accountLook = eventsOf(run.events, 'observation').find((look) => look.attemptId === signedInTest.attemptId && look.observed.text?.text === 'Signed in as {{password}}')
  assert.ok(accountLook !== undefined, 'parent observation records the redacted secret name')

  const quoted = testNamed(run, 'a failure that quotes page text quotes the name, not the value')
  assert.match(quoted.failure?.message ?? '', /"Signed in as \{\{password\}\}"/)
  const broken = testNamed(run, 'a function source that fails fails the fill, naming the secret')
  assert.equal(broken.failure?.message, 'Retest could not read the secret "broken": the vault is down')
  const wrongOrigin = testNamed(run, 'a secret is never typed on an origin it is not bound to')
  assert.equal(
    wrongOrigin.failure?.message,
    `Refused: R1 secret-stays-out\nRetest did not type the secret "password": the page is on ${elsewhere.url}, and it may be typed only on ${app.url}.\nAdd the origin to secretOrigins if it belongs there.`,
  )
  const afterWrongOrigin = eventsOf(run.events, 'assertion.passed').filter((event) => event.testId === wrongOrigin.testId)
  assert.deepEqual(afterWrongOrigin.map((event) => [event.matcher, event.actual?.text]), [['toHaveValue', '']])

  const fills = eventsOf(run.events, 'action.completed').filter((event) => event.command === 'fill')
  assert.ok(fills.length >= 5)
  for (const fill of fills) assert.deepEqual([fill.valueLength, typeof fill.secret], [undefined, 'string'])
  const refused = eventsOf(run.events, 'action.failed').find((event) => event.testId === wrongOrigin.testId)
  assert.deepEqual([refused?.secret, refused?.valueLength, refused?.failure.details], ['password', undefined, { origin: elsewhere.url, rule: 'R1' }])

  const log = childLog(run, 'tests/secrets.retest.ts')
  assert.match(log, /the variable in the test process is absent/)
  assert.match(log, /a secret prints as \{\{password\}\} \{"password":"\{\{password\}\}"\}/)
  assert.equal(eventsOf(run.events, 'app.started').length, 1)
  const serverLog = readFileSync(join(run.output, appLogFile('server')), 'utf8')
  assert.match(serverLog, /^RETEST_E2E_PASSWORD=\{\{password\}\}$/m)

  assert.ok(filesHolding(run.output, '{{password}}').includes('events.jsonl'))
  for (const value of [TASK_APP_PASSWORD, trustedSecret, ...oneTimeCodes]) {
    assert.deepEqual(filesHolding(run.output, value), [], `no file in the run folder holds ${value}`)
    assert.deepEqual(filesHolding(join(root, '.retest'), value), [], `.retest/last-run.json does not hold ${value}`)
    assert.ok(!textHolds(run.stdout, value) && !textHolds(run.stderr, value), `the terminal output does not show ${value}`)
  }
})

const echoPage = `<!doctype html><meta charset="utf-8"><title>Echo</title>
<label for="value">Value</label><input id="value">
<button type="button" id="show">Show</button>
<p data-testid="path"></p>
<script>
document.getElementById('show').addEventListener('click', () => {
  history.pushState(null, '', '/echo/' + encodeURIComponent(document.getElementById('value').value))
  document.querySelector('[data-testid="path"]').textContent = location.pathname
})
</script>`

test('a secret a page writes into its address, where it is percent-encoded, is hidden there too', async (t) => {
  const site = await servePages(t, { '/': echoPage })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(site.url)} }) }, secrets: { password: env('RETEST_E2E_PASSWORD') } }`),
    'tests/echo.retest.ts': `import { expect, secret, test } from '@rehearsal-labs/retest'

test('shows the path the secret went into', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Value').fill(secret('password'))
  await page.getByRole('button', { name: 'Show' }).click()
  await expect(page.getByTestId('path')).toHaveText('/echo/')
})
`,
  })
  const run = await runProject(t, root, { env: secretEnv, reporter: 'human', args: ['--no-agent'] })

  assert.equal(run.exit.code, 1, run.stderr)
  assert.deepEqual(filesHolding(run.output, TASK_APP_PASSWORD), [])
  assert.ok(!textHolds(run.stdout, TASK_APP_PASSWORD))
})

test('a one-time code a server printed before the fill read it is hidden in the server log too', async (t) => {
  const code = 'one-time-code-7f3a91'
  const port = await freePort()
  const url = `http://127.0.0.1:${port}`
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: { web: chrome({ baseUrl: ${JSON.stringify(url)}, start: { command: ${JSON.stringify(appServerCommand(port, { printEnv: 'RETEST_E2E_CODE' }))}, ready: ${JSON.stringify(url)} } }) },
  secrets: { code: async () => process.env['RETEST_E2E_CODE'] ?? '' },
}`),
    'tests/code.retest.ts': `import { expect, secret, test } from '@rehearsal-labs/retest'

test('types the code the server sent', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Code').fill(secret('code'))
  await expect(page.getByLabel('Code')).toHaveValue('{{code}}')
})
`,
  })
  const run = await runProject(t, root, { env: { RETEST_E2E_CODE: code } })

  assert.equal(run.exit.code, 0, run.stderr)
  assert.match(readFileSync(join(run.output, appLogFile('web')), 'utf8'), /^RETEST_E2E_CODE=/m)
  assert.deepEqual(filesHolding(run.output, code), [])
})

test('a secret whose variable is not set stops the run before any test starts, and names the variable', async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: { web: chrome({ baseUrl: ${JSON.stringify(app.url)} }) },
  secrets: { password: env('RETEST_E2E_PASSWORD'), token: env('RETEST_E2E_TOKEN') },
}`),
    'tests/secrets.retest.ts': secretTests(app.url),
  })
  const run = await runProject(t, root, { env: { RETEST_E2E_PASSWORD: '', RETEST_E2E_TOKEN: 'abc' } })

  assert.equal(run.exit.code, 2)
  assert.deepEqual(run.events, [])
  assert.equal(existsSync(run.output), false)
  assert.equal(
    run.stderr,
    'error: The secret "password" reads RETEST_E2E_PASSWORD, which is empty. Set it in the environment that runs Retest. The secret "token", read from RETEST_E2E_TOKEN, is shorter than 4 characters, too short to redact safely. Use a longer value.\n',
  )
  assert.equal(app.requests(), 0)
})

// --- Saved sign-in states ---

const stateSetups = `import { expect, secret, test } from '@rehearsal-labs/retest'

test.setup('signed-in', async ({ page }) => {
  await page.goto('/login')
  await page.getByLabel('User name').fill('alice')
  await page.getByLabel('Password').fill(secret('password'))
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByTestId('account')).toHaveText('Signed in as alice')
})

test.setup('wrong-password', async ({ page }) => {
  await page.goto('/login')
  await page.getByLabel('User name').fill('bob')
  await page.getByLabel('Password').fill('not the password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByTestId('account')).toHaveText('Signed in as bob')
})
`

const stateAccountTests = `import { expect, test } from '@rehearsal-labs/retest'

test('starts signed in', { state: 'signed-in' }, async ({ page }) => {
  await page.goto('/account')
  await expect(page.getByTestId('account')).toHaveText('Signed in as alice')
  await expect(page.getByTestId('stored-user')).toHaveText('alice')
})

test('starts signed out without state', async ({ page }) => {
  await page.goto('/account')
  await expect(page.getByTestId('account')).toHaveText('Signed out')
  await expect(page.getByTestId('stored-user')).toHaveText('')
})

test('needs the setup that fails', { state: 'wrong-password' }, async ({ page }) => {
  await page.goto('/account')
  await expect(page.getByTestId('account')).toHaveText('Signed in as bob')
})
`

async function stateProject(t: TestContext, app: TaskApp, files: Record<string, string>): Promise<string> {
  const engine = engineUnderTest()
  if (engine.secondBuild !== 'distinct') t.diagnostic(`${engine.label} has one build on this machine, so the targets chrome and testing both run it.`)
  const targets = `targets: { chrome: ${engine.target()}, testing: ${engine.target('', 'second')} }`
  return writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: { web: app({ baseUrl: ${JSON.stringify(app.url)}, ${targets} }) },
  secrets: { password: env('RETEST_E2E_PASSWORD') },
  states: ['signed-in', 'wrong-password'],
}`),
    ...files,
  })
}

const stateEnv = { RETEST_E2E_PASSWORD: TASK_APP_PASSWORD }

test('a setup signs in once per target, its dependents start signed in, a failed one keeps them from running, and no state is left', async (t) => {
  const app = await openApp(t)
  const root = await stateProject(t, app, { 'tests/setup.retest.ts': stateSetups, 'tests/account.retest.ts': stateAccountTests })
  const run = await runProject(t, root, { env: stateEnv })

  assert.equal(run.exit.code, 1, run.stderr)
  const outcomes = (name: string) => resultsNamed(run, name).map((each) => [each.variantKey, each.status, each.failure?.class])
  const said = (name: string) => JSON.stringify(resultsNamed(run, name).map((each) => [each.variantKey, each.failure?.message]))
  assert.deepEqual(outcomes('signed-in'), [['web=chrome', 'passed', undefined], ['web=testing', 'passed', undefined]], said('signed-in'))
  assert.deepEqual(outcomes('wrong-password'), [['web=chrome', 'failed', 'not_found'], ['web=testing', 'failed', 'not_found']], said('wrong-password'))
  assert.ok(resultsNamed(run, 'signed-in').every((each) => each.setup === true))
  assert.deepEqual(outcomes('starts signed in'), [['web=chrome', 'passed', undefined], ['web=testing', 'passed', undefined]], said('starts signed in'))
  assert.deepEqual(outcomes('starts signed out without state'), [['web=chrome', 'passed', undefined], ['web=testing', 'passed', undefined]], said('starts signed out without state'))
  for (const skipped of resultsNamed(run, 'needs the setup that fails')) {
    assert.equal(skipped.status, 'not_run')
    assert.match(skipped.failure?.message ?? '', /wrong-password/)
    assert.match(JSON.stringify(skipped.failure), /getByTestId\('account'\)/)
  }

  const started = eventsOf(run.events, 'test.started').map((event) => event.name)
  assert.ok(started.indexOf('signed-in') < started.indexOf('starts signed in'))
  const saved = eventsOf(run.events, 'state.saved')
  assert.deepEqual(saved.map((event) => [event.state, event.app, event.target]).sort(), [['signed-in', 'web', 'chrome'], ['signed-in', 'web', 'testing']])
  const restored = eventsOf(run.events, 'state.restored')
  assert.deepEqual(restored.map((event) => [event.state, event.target]).sort(), [['signed-in', 'chrome'], ['signed-in', 'testing']])
  assert.deepEqual(saved.map((event) => event.sessionId === `${event.attemptId}:web`), [true, true])
  const dependents = resultsNamed(run, 'starts signed in').map((each) => `${each.attemptId}:web`)
  assert.deepEqual(restored.map((event) => event.sessionId).sort(), dependents.sort())
  for (const event of [...saved, ...restored]) {
    assert.deepEqual(Object.keys(event).filter((key) => !['state', 'app', 'target', 'testId', 'attemptId', 'sessionId', 'variant', 'variantKey'].includes(key)).sort(), [
      'elapsedMs',
      'origin',
      'runId',
      'schemaVersion',
      'sequence',
      'time',
      'type',
    ])
  }
  assert.deepEqual(filesHolding(run.output, SESSION_COOKIE), [])
  assert.equal(onlyEvent(run.events, 'run.finished').counts.notRun, 2)
  assert.equal(resultOf(run).complete, false)
})

test('a test file run on its own brings in the setup it needs from another file', async (t) => {
  const app = await openApp(t)
  const root = await stateProject(t, app, { 'tests/setup.retest.ts': stateSetups, 'tests/account.retest.ts': stateAccountTests })
  const run = await runProject(t, root, { env: stateEnv, files: ['tests/account.retest.ts'], args: ['--grep', 'starts signed in'] })

  assert.equal(run.exit.code, 0, `${run.stderr}\n${JSON.stringify(resultOf(run).files.map((file) => file.failure))}`)
  assert.deepEqual(resultsNamed(run, 'signed-in').map((each) => each.status), ['passed', 'passed'])
  assert.deepEqual(resultsNamed(run, 'starts signed in').map((each) => each.status), ['passed', 'passed'])
  assert.equal(eventsOf(run.events, 'test.started').filter((event) => event.name === 'wrong-password').length, 0)
  const borrowed = eventsOf(run.events, 'collection.completed').flatMap((event) => event.tests).find((each) => each.name === 'signed-in')
  assert.deepEqual(borrowed?.setupFor, ['tests/account.retest.ts'])
})

test('a test that starts from a state no setup saves fails collection, naming the state', async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engineUnderTest().target(`baseUrl: ${JSON.stringify(app.url)}`)} } }`),
    'tests/orphan.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('needs a state nobody saves', { state: 'nowhere' }, async ({ page }) => {
  await page.goto('/account')
  await expect(page.getByTestId('account')).toHaveText('Signed in as alice')
})
`,
  })
  const run = await runProject(t, root)

  assert.equal(run.exit.code, 2)
  const failed = onlyEvent(run.events, 'collection.failed')
  assert.equal(failed.failure.class, 'collection_failed')
  assert.match(failed.failure.message, /^"needs a state nobody saves": No .*saves the state "nowhere"\. Declare test\.setup\("nowhere", \.\.\.\)/)
  assert.deepEqual(eventsOf(run.events, 'browser.started'), [])
})

// --- Proxy targets through the CLI ---

async function proxyFor(t: TestContext, options?: ProxyOptions): Promise<FixtureProxy> {
  const proxy = await startProxy(options)
  t.after(() => proxy.close())
  return proxy
}

function carriedBy(proxy: FixtureProxy): string[] {
  return proxy.requests().map(({ method, target }) => `${method} ${target}`)
}

test('every request goes through the proxy, bypassed hosts go around it, targets differing only by proxy share one browser, and inspect shows each proxy', async (t) => {
  const app = await openApp(t, { requireHeader: PROXY_HEADER })
  const [proxy, challenging] = [await proxyFor(t), await proxyFor(t, { challenge: true })]
  const closed = `http://127.0.0.1:${await freePort()}`
  const { port } = new URL(app.url)
  const bypassed = `http://localhost:${port}/actions`
  const target = (server: string, bypass: readonly string[]) => `chrome({ baseUrl: ${JSON.stringify(app.url)}, proxy: { server: ${JSON.stringify(server)}, bypass: ${JSON.stringify(bypass)} } })`
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: {
    web: ${target(proxy.url, ['<-loopback>'])},
    aside: ${target(proxy.url, ['<-loopback>', 'localhost'])},
    closed: ${target(closed, ['<-loopback>'])},
    challenged: ${target(challenging.url, ['<-loopback>'])},
  },
  defaultApp: 'web',
}`),
    'tests/proxy.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('sends every request of the page through the proxy', async ({ page }) => {
  await page.goto('${PROXY_CHECK_PATH}')
  await expect(page.getByTestId('page-fetch')).toHaveText('answered')
  await expect(page.getByTestId('worker-fetch')).toHaveText('answered by the worker')
  await expect(page.getByTestId('frame-status')).toHaveText('loaded')
})

test('sends a host in the bypass list around the proxy', { apps: ['aside'] }, async ({ aside }) => {
  await aside.goto('${bypassed}')
  await expect(aside.getByText('Refused: the request has no ${PROXY_HEADER} header.')).toBeVisible()
})

test('opens nothing through a proxy that refuses the connection', { apps: ['closed'] }, async ({ closed }) => {
  await closed.goto('/')
})

test('opens nothing through a proxy that asks for credentials', { apps: ['challenged'] }, async ({ challenged }) => {
  await challenged.goto('/')
})
`,
  })
  const run = await runProject(t, root, { timeouts: budgets({ assertion: 5000 }) })

  assert.equal(run.exit.code, 1, run.stderr)
  const outcome = (name: string) => {
    const found = testNamed(run, name)
    return [found.status, found.failure?.class]
  }
  const said = (name: string): string => JSON.stringify(testNamed(run, name).failure ?? null)

  assert.deepEqual(outcome('sends every request of the page through the proxy'), ['passed', undefined], said('sends every request of the page through the proxy'))
  for (const path of ['', 'data', 'worker.js', 'from-worker']) {
    assert.ok(carriedBy(proxy).includes(`GET ${app.url}${PROXY_CHECK_PATH}${path}`), `the proxy carried ${PROXY_CHECK_PATH}${path}`)
  }
  assert.ok(carriedBy(proxy).includes(`GET http://localhost:${port}${PROXY_CHECK_PATH}frame`))

  assert.deepEqual(outcome('sends a host in the bypass list around the proxy'), ['passed', undefined], said('sends a host in the bypass list around the proxy'))
  assert.ok(!carriedBy(proxy).includes(`GET ${bypassed}`))
  assert.ok(app.refused() >= 1)

  assert.deepEqual(outcome('opens nothing through a proxy that refuses the connection'), ['error', 'setup_failed'], said('opens nothing through a proxy that refuses the connection'))
  assert.equal(
    testNamed(run, 'opens nothing through a proxy that refuses the connection').failure?.message,
    `Could not open ${app.url}/ through the proxy ${closed}: net::ERR_PROXY_CONNECTION_FAILED. The proxy failed, not the app.`,
  )

  assert.deepEqual(outcome('opens nothing through a proxy that asks for credentials'), ['failed', 'not_actionable'], said('opens nothing through a proxy that asks for credentials'))
  assert.equal(
    testNamed(run, 'opens nothing through a proxy that asks for credentials').failure?.message,
    `Could not open ${app.url}/: net::ERR_INVALID_AUTH_CREDENTIALS.`,
  )
  assert.ok(carriedBy(challenging).includes(`GET ${app.url}/`))

  const started = eventsOf(run.events, 'browser.started')
  assert.deepEqual(started.map((event) => [event.app, event.target?.proxy]), [
    ['web', { server: proxy.url, bypass: ['<-loopback>'] }],
    ['aside', { server: proxy.url, bypass: ['<-loopback>', 'localhost'] }],
    ['closed', { server: closed, bypass: ['<-loopback>'] }],
    ['challenged', { server: challenging.url, bypass: ['<-loopback>'] }],
  ])
  assert.equal(new Set(started.map((event) => event.pid)).size, 1, 'targets that differ only by proxy share one browser')

  const report = await runCli(t, ['inspect', run.output], { env: { NO_COLOR: '1' } })
  assert.equal(report.exit.code, 0, report.stderr)
  assert.ok(report.stdout.includes(`· proxy ${proxy.url} · bypass <-loopback>, localhost\n`), report.stdout)
  assert.ok(report.stdout.includes(`· proxy ${closed} · bypass <-loopback>\n`), report.stdout)
})
