import type { IncomingMessage, ServerResponse } from 'node:http'
import type { TestContext } from 'node:test'
import type { WebEngine } from '../../src/driver/contract.ts'
import type { EvaluationRecord } from '../../src/protocol/evaluation.ts'
import type { HostRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { randomBytes, randomInt } from 'node:crypto'
import { once } from 'node:events'
import { readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { startProxy } from '../../fixtures/proxy/server.ts'
import { defaultEvaluationTimeoutMs } from '../../src/config/read-evaluation.ts'
import { appLogFile } from '../../src/protocol/run-folder.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { openApp, servePages } from './browser-harness.ts'
import {
  appServerCommand,
  childLog,
  eventsOf,
  filesHolding,
  freePort,
  hostScript,
  runCli,
  runHost,
  scratchFolder,
  testNamed,
  textHolds,
  writeProject,
} from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'

// Test inboxes, inbox pixel withholding across engines, and end-to-end credential isolation across proxy, judges,
// diagnostics, reports, inspect, and child processes.

describe('inbox', () => {
  const file = 'tests/inbox.retest.ts'

  type Sent = { subject: string; from: string; text: string; codes: string[]; links: { url: string; text: string }[]; receivedAt: number }
  type App = { url: string; requests: string[]; outbox: Sent[] }

  function page(title: string, body: string): string {
    return `<!doctype html><meta charset="utf-8"><title>${title}</title>${body}`
  }

  const signUp = page(
    'Sign up',
    `<label for="email">Email</label><input id="email">
<button type="button" id="send">Send code</button>
<div id="ask" hidden><label for="code">Code</label><input id="code"><button type="button" id="verify">Verify</button></div>
<p data-testid="result"></p>
<script>
document.getElementById('send').addEventListener('click', async () => {
  await fetch('/send', { method: 'POST', body: document.getElementById('email').value })
  document.getElementById('ask').hidden = false
})
document.getElementById('verify').addEventListener('click', async () => {
  const answer = await fetch('/verify', { method: 'POST', body: document.getElementById('code').value })
  document.querySelector('[data-testid="result"]').textContent = await answer.text()
})
</script>`,
  )

  const elsewherePage = page('Elsewhere', '<label for="code">Code</label><input id="code">')

  async function serve(t: TestContext, handle: (request: IncomingMessage, body: string, response: ServerResponse, url: string) => void): Promise<string> {
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk instanceof Buffer ? chunk : Buffer.from(String(chunk)))
      const address = server.address()
      const url = address !== null && typeof address === 'object' ? `http://127.0.0.1:${address.port}` : ''
      handle(request, Buffer.concat(chunks).toString('utf8'), response, url)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    const address = server.address()
    assert.ok(address !== null && typeof address === 'object')
    return `http://127.0.0.1:${address.port}`
  }

  function answer(response: ServerResponse, status: number, type: string, body: string): void {
    response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
    response.end(body)
  }

  async function startApp(t: TestContext, secrets: { code: string; token: string; key: string }): Promise<App> {
    const app: App = { url: '', requests: [], outbox: [] }
    app.url = await serve(t, (request, body, response, origin) => {
      const path = request.url ?? '/'
      app.requests.push(`${request.method ?? 'GET'} ${path}`)
      const magic = `/magic/${secrets.token}?key=${secrets.key}`
      if (request.method === 'POST' && path === '/send') {
        const link = `${origin}${magic}`
        app.outbox.unshift({ subject: 'Your sign-in code', from: 'noreply@tasks.test', text: `Your code is ${secrets.code}. Or sign in at ${link}`, codes: [secrets.code], links: [{ url: link, text: 'Sign in' }, { url: `${origin}/help`, text: 'Help' }], receivedAt: Date.now() })
        return answer(response, 200, 'text/plain', `sent to ${body === '' ? 'nobody' : 'the address'}`)
      }
      if (request.method === 'POST' && path === '/verify') return answer(response, 200, 'text/plain', body === secrets.code ? 'Verified' : 'Wrong code')
      if (path === '/outbox') return answer(response, 200, 'application/json', JSON.stringify(app.outbox))
      if (path === '/') return answer(response, 200, 'text/html; charset=utf-8', signUp)
      if (path === magic) return answer(response, 200, 'text/html; charset=utf-8', page('Signed in', '<h1>Signed in by link</h1>'))
      return answer(response, 404, 'text/plain', 'Not found')
    })
    return app
  }

  const tests = `import { expect, inbox, test } from '@rehearsal-labs/retest'

test('signs up with the code from the email, and signs in by its link', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Email').fill('owner@tasks.test')
  await page.getByRole('button', { name: 'Send code' }).click()
  await expect(page.getByLabel('Code')).toBeVisible()
  const message = await inbox('owner').latest({ subject: 'sign-in code' })
  console.log('the test was given', message.text, String(message.code), String(message.link()), JSON.stringify(message.links))
  expect(message.text).toBe('Your code is {{code}}. Or sign in at {{link:1}}')
  await page.getByLabel('Code').fill(message.code)
  await page.getByRole('button', { name: 'Verify' }).click()
  await expect(page.getByTestId('result')).toHaveText('Verified')
  await page.goto(message.link())
  await expect(page.getByRole('heading')).toHaveText('Signed in by link')
  await expect(page).toHaveURL(/\\/magic\\/\\{\\{link:1\\}\\}\\?key=\\{\\{link:1\\}\\}$/)
})

test('a code is never typed on an origin the inbox does not allow', async ({ page }) => {
  const message = await inbox('stranger').latest()
  await page.goto(process.env['ELSEWHERE_URL'] ?? '')
  await page.getByLabel('Code').fill(message.code)
})

test('a link to an origin the inbox does not allow never opens', async ({ page }) => {
  const message = await inbox('stranger').latest()
  await page.goto(message.link())
})
`

  function webTarget(baseUrl: string): string {
    const engine = engineUnderTest().name
    return `${engine === 'chromium' ? 'chrome' : engine}({ baseUrl: ${JSON.stringify(baseUrl)} })`
  }

  test('a test reads a code and a sign-in link from an inbox the host reads, and holds neither', async (t) => {
    const secrets = { code: String(randomInt(10_000_000, 100_000_000)), token: randomBytes(12).toString('hex'), key: `k${randomBytes(6).toString('hex')}` }
    const strangerCode = String(randomInt(10_000_000, 100_000_000))
    const strangerToken = randomBytes(12).toString('hex')
    const app = await startApp(t, secrets)
    const elsewhere: string[] = []
    const elsewhereUrl = await serve(t, (request, _body, response) => {
      elsewhere.push(`${request.method ?? 'GET'} ${request.url ?? '/'}`)
      answer(response, 200, 'text/html; charset=utf-8', elsewherePage)
    })
    const stranger = `{ messages: async () => [{ subject: 'Verify elsewhere', from: 'noreply@elsewhere.test', text: 'Code ${strangerCode}', codes: ['${strangerCode}'], links: [{ url: '${elsewhereUrl}/verify/${strangerToken}', text: 'Verify' }], receivedAt: Date.now() }] }`
    const config = `{
  apps: { web: ${webTarget(app.url)} },
  inboxes: {
    owner: async ({ signal }) => (await fetch(${JSON.stringify(`${app.url}/outbox`)}, { signal })).json(),
    stranger: ${stranger},
  },
}`
    const root = await writeProject(t, { 'package.json': '{ "type": "module" }\n', 'host.ts': hostScript({ config, files: [file], options: `testEnvironment: { ELSEWHERE_URL: ${JSON.stringify(elsewhereUrl)} },` }), [file]: tests })
    const run = await runHost(t, { cwd: root, command: [process.execPath, '--conditions=retest-source', 'host.ts'] })

    assert.equal(run.exit.code, 1, run.stderr)
    const signedIn = testNamed(run, 'signs up with the code from the email, and signs in by its link')
    assert.equal(signedIn.status, 'passed', JSON.stringify(signedIn.failure))
    assert.equal(app.requests.filter((request) => request === `GET /magic/${secrets.token}?key=${secrets.key}`).length, 1, 'Chrome opened the page only the link reaches, with its query')
    assert.ok(app.requests.includes('POST /verify'), 'the page sent the code it was given')

    const codeRefused = testNamed(run, 'a code is never typed on an origin the inbox does not allow')
    assert.deepEqual([codeRefused.status, codeRefused.failure?.class], ['failed', 'not_actionable'])
    assert.equal(
      codeRefused.failure?.message,
      `Retest did not type the code from the inbox "stranger": the page is on ${elsewhereUrl}, and it may be typed only on ${app.url}. Add the origin to the inbox's origins if it belongs there.`,
    )
    const linkRefused = testNamed(run, 'a link to an origin the inbox does not allow never opens')
    assert.deepEqual([linkRefused.status, linkRefused.failure?.class], ['failed', 'not_actionable'])
    assert.equal(
      linkRefused.failure?.message,
      `Retest did not open {{link}} from the inbox "stranger": it goes to ${elsewhereUrl}, and a link from this inbox may open only on ${app.url}. Add the origin to the inbox's origins if it belongs there.`,
    )
    assert.ok(elsewhere.includes('GET /'), 'the test opened the other origin itself')
    assert.deepEqual(elsewhere.filter((request) => request.includes('/verify')), [], 'the link to the other origin never opened')

    assert.deepEqual(
      eventsOf(run.events, 'inbox.read').map((event) => [event.inbox, event.subject, event.wanted, event.codes, event.links, event.failure, event.origin]),
      [
        ['owner', 'Your sign-in code', 'sign-in code', 1, 2, undefined, 'parent'],
        ['stranger', 'Verify elsewhere', undefined, 1, 1, undefined, 'parent'],
        ['stranger', 'Verify elsewhere', undefined, 1, 1, undefined, 'parent'],
      ],
    )
    const actions = [...eventsOf(run.events, 'action.completed'), ...eventsOf(run.events, 'action.failed')].filter((event) => event.secret !== undefined)
    assert.deepEqual(
      actions.map((event) => [event.type, event.command, event.secret, event.inbox, event.valueLength]).toSorted(),
      [
        ['action.completed', 'fill', 'code', 'owner', undefined],
        ['action.completed', 'goto', 'link', 'owner', undefined],
        ['action.failed', 'fill', 'code', 'stranger', undefined],
        ['action.failed', 'goto', 'link', 'stranger', undefined],
      ].toSorted(),
    )
    const opened = eventsOf(run.events, 'navigation').filter((event) => event.attemptId === signedIn.attemptId).map((event) => event.url)
    assert.ok(opened.includes(`${app.url}/magic/{{link:1}}`), `the navigation records the link's origin and path, its token hidden: ${opened.join(', ')}`)

    assert.match(childLog(run, file), /the test was given Your code is \{\{code\}\}\. Or sign in at \{\{link:1\}\} \{\{code\}\} \{\{link\}\}/)
    for (const value of [secrets.code, secrets.token, secrets.key, strangerCode, strangerToken]) {
      assert.deepEqual(filesHolding(run.output, value), [], `no file in the run folder holds ${value}`)
      assert.ok(!textHolds(run.stdout, value) && !textHolds(run.stderr, value), `the output does not show ${value}`)
    }
  })
})

describe('inbox pixels', () => {
  const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
  const file = 'tests/code.retest.ts'

  const codePage = `<!doctype html><meta charset="utf-8"><title>Code</title>
<label for="code">Code</label><input id="code" style="font-size:32px">
<p data-testid="status">Waiting</p>`

  const tests = `import { expect, inbox, test } from '@rehearsal-labs/retest'

test('a code typed into a field keeps the page out of a screenshot check', async ({ page }) => {
  await page.goto('/')
  const message = await inbox('owner').latest()
  await page.getByLabel('Code').fill(message.code)
  await expect(page).toHaveScreenshot('code-typed')
})

test('a test that fails with a code in a field leaves no screenshot of it', async ({ page }) => {
  await page.goto('/')
  const message = await inbox('owner').latest()
  await page.getByLabel('Code').fill(message.code)
  await expect(page.getByTestId('status')).toHaveText('Never shown', { timeout: 500 })
})
`

  function targetOf(engine: WebEngine, baseUrl: string): string {
    return engine === 'chromium' ? `chrome({ baseUrl: ${JSON.stringify(baseUrl)} })` : `{ browser: '${engine}', baseUrl: ${JSON.stringify(baseUrl)} }`
  }

  for (const engine of engines) {
    test(`${engine}: an inbox switches the pixel policy on, so a code typed from it stays out of every picture`, async (t) => {
      const code = String(randomInt(10_000_000, 100_000_000))
      const site = await servePages(t, { '/': codePage })
      const config = `{
  apps: { web: ${targetOf(engine, site.url)} },
  inboxes: { owner: { messages: async () => [{ subject: 'Your code', from: 'noreply@tasks.test', text: 'Your code is ${code}', codes: ['${code}'], links: [], receivedAt: Date.now() }] } },
}`
      const root = await writeProject(t, { 'package.json': '{ "type": "module" }\n', 'host.ts': hostScript({ config, files: [file] }), [file]: tests })
      const run = await runHost(t, { cwd: root, command: [process.execPath, '--conditions=retest-source', 'host.ts'] })

      const compared = testNamed(run, 'a code typed into a field keeps the page out of a screenshot check')
      assert.deepEqual([compared.status, compared.failure?.class], ['error', 'unsupported'], JSON.stringify(compared.failure))
      const field = 'a field that shows its text'
      assert.match(compared.failure?.message ?? '', new RegExp(`^Refused: R1 secret-stays-out\nRetest withheld this capture of web by policy: the secret "code" was typed into ${field}.*\nCheck the picture once the field that took the secret shows it no longer\\.$`))
      assert.equal(compared.failure?.details?.['rule'], 'R1')
      const pictures = readdirSync(run.output, { recursive: true, encoding: 'utf8' }).filter((path) => path.endsWith('.png'))
      assert.deepEqual(pictures, [], 'the run folder keeps no picture at all')

      const failed = testNamed(run, 'a test that fails with a code in a field leaves no screenshot of it')
      assert.equal(failed.status, 'failed')
      const withheld = eventsOf(run.events, 'evidence.failed').filter((event) => event.attemptId === failed.attemptId)
      assert.deepEqual(withheld.map((event) => [event.kind, event.withheld]), [['screenshot', 'secret_entry']])
      assert.deepEqual(eventsOf(run.events, 'evidence.captured').filter((event) => event.attemptId === failed.attemptId), [])
    })
  }
})

describe('secrets across lanes', () => {
  const fakeJudge = new URL('../support/fake-evaluator.ts', import.meta.url).href
  const file = 'tests/secrets.retest.ts'
  const name = 'sends two secrets everywhere a page can, then asks two judges'
  const refused = 'opens nothing through a proxy that refuses the connection'
  const variables = ['RETEST_EVALUATION_ANTHROPIC_KEY', 'RETEST_EVALUATION_OPENAI_KEY', 'RETEST_FABLE_PASSWORD', 'RETEST_FABLE_TOKEN'] as const

  const credentials = {
    proxy: 'proxy-pass-9f3e2c7b1a',
    anthropic: 'sk-ant-fable-review-4d1c9e7a2b',
    openai: 'sk-openai-fable-review-7b3e5a9c1d',
    password: 'correct horse "battery\\ staple',
    token: `long-${'k7Qm2xWp9Lr4Zt8N'.repeat(8)}-${'end'.repeat(3)}`,
  } as const

  const tests = `import { expect, secret, test } from '@rehearsal-labs/retest'

test(${JSON.stringify(name)}, { apps: ['web', 'aside'] }, async ({ web }) => {
  for (const variable of ${JSON.stringify(variables)}) {
    console.log(variable + ' is ' + (process.env[variable] === undefined ? 'absent' : 'present') + ' in the test process')
  }
  await web.goto('/diagnostics/secrets')
  await web.getByTestId('secret').fill(secret('password'))
  await web.getByTestId('token').fill(secret('token'))
  await web.getByTestId('send').click()
  await expect(web.getByTestId('status')).toHaveText('Sent')
  await test.evaluate({ judge: 'anthropic', mode: 'advisory', requirement: { 'blocked-secret': 'The page shows what was typed.' }, evidence: { app: 'web', capture: 'screenshot' } })
  await web.goto('/')
  await expect(web.getByTestId('task-title')).toBeVisible()
  await test.evaluate({ judge: 'anthropic', requirement: { 'echo-secret': 'The fresh safe page shows the task-title field.' }, evidence: { app: 'web', capture: 'screenshot' } })
  await test.evaluate({ judge: 'openai', requirement: { 'echo-revision': 'The reply is polite.' }, evidence: { text: 'Thank you.' } })
})

test(${JSON.stringify(refused)}, { apps: ['through'] }, async ({ through }) => {
  await through.goto('/')
})
`

  const host = `import type { Reporter } from '@rehearsal-labs/retest/runner'
import { readFileSync } from 'node:fs'
import { chrome, defineConfig, env } from '@rehearsal-labs/retest'
import { resolveSecrets, runFiles, validateConfig } from '@rehearsal-labs/retest/runner'

const outputDir = process.argv.at(-1) ?? ''
const input = JSON.parse(readFileSync('host-input.json', 'utf8'))
const judge = (variable: string) => ({ adapter: './judges/fake.ts', credentials: { apiKey: env(variable) }, options: { log: input.judgeLog }, accepts: ['text', 'images'] })
const loaded = validateConfig(
  defineConfig({
    apps: {
      web: chrome({ baseUrl: input.appUrl }),
      through: chrome({ baseUrl: input.appUrl }),
      aside: chrome({ baseUrl: input.asideUrl, start: { command: input.asideCommand, ready: input.asideUrl } }),
    },
    defaultApp: 'web',
    secrets: { password: env('RETEST_FABLE_PASSWORD'), token: env('RETEST_FABLE_TOKEN') },
    evaluation: { judges: { anthropic: judge('RETEST_EVALUATION_ANTHROPIC_KEY'), openai: judge('RETEST_EVALUATION_OPENAI_KEY') }, timeoutMs: ${defaultEvaluationTimeoutMs} },
  }),
  \`\${process.cwd()}/host.config.ts\`,
)
if (!loaded.ok) throw new Error(loaded.failure.message)
const withProxy = (app: string, server: string, bypass: string[]) => {
  const found = loaded.config.apps.get(app)
  if (found === undefined) throw new Error(\`the config has no app \${app}\`)
  const targets = new Map([...found.targets].map(([key, target]) => [key, { ...target, proxy: { server, bypass } }]))
  return [app, { ...found, targets }] as const
}
const config = { ...loaded.config, apps: new Map([...loaded.config.apps, withProxy('web', input.proxyServer, []), withProxy('through', input.closedProxyServer, ['<-loopback>'])]) }
const secrets = resolveSecrets(config, process.env)
if (!secrets.ok) throw new Error(secrets.failure.message)
const reporter: Reporter = {
  name: 'host',
  onEvent: (event) => void process.stdout.write(\`\${JSON.stringify(event)}\\n\`),
  onRunEnd: () => undefined,
}
const result = await runFiles(
  {
    files: [${JSON.stringify(file)}],
    rootDir: process.cwd(),
    apps: { kind: 'config', config, secrets: secrets.secrets },
    timeouts: ${JSON.stringify(defaultTimeouts)},
    outputDir,
    headless: true,
    signal: new AbortController().signal,
    hostEvaluations: { ${JSON.stringify(file)}: [{ id: 'host-greeting', judge: 'openai', criteria: { 'echo-secret': 'The greeting is polite.' }, evidence: { text: 'Hello there.' } }] },
  },
  [reporter],
)
process.stderr.write(\`result \${JSON.stringify(result)}\\n\`)
process.exitCode = result.exitCode
`

  function windows(value: string): string[] {
    return Array.from({ length: value.length - 9 }, (_, index) => value.slice(index, index + 10))
  }

  function assertNoneOf(run: HostRun, text: string, where: string): void {
    for (const [label, value] of Object.entries(credentials)) {
      assert.deepEqual(filesHolding(run.output, value), [], `no file in the run folder holds the ${label} credential`)
      assert.deepEqual(filesHolding(run.output, JSON.stringify(value).slice(1, -1)), [], `nor in the form JSON escapes the ${label} credential`)
      const left = windows(value).filter((part) => filesHolding(run.output, part).length > 0)
      assert.deepEqual(left, [], `no part of the ${label} credential is left in the run folder`)
      assert.equal(textHolds(text, value), false, `${where} holds no ${label} credential`)
    }
  }

  async function inspectOutput(t: TestContext, root: string, args: readonly string[]): Promise<string> {
    const shown = await runCli(t, ['inspect', ...args], { cwd: root })
    assert.equal(shown.exit.code, 0, shown.stderr)
    return `${shown.stdout}\n${shown.stderr}`
  }

  function at(value: unknown, path: readonly (string | number)[]): unknown {
    let current: unknown = value
    for (const step of path) {
      if (typeof current !== 'object' || current === null) return undefined
      current = Reflect.get(current, step)
    }
    return current
  }

  test('a proxy password, two judge keys and two typed secrets reach no file, no report, no inspect output and no process Retest starts', async (t) => {
    const app = await openApp(t)
    const asidePort = await freePort()
    const asideUrl = `http://127.0.0.1:${asidePort}`
    const loopbackProxy = await startProxy()
    if (loopbackProxy !== undefined) t.after(() => loopbackProxy.close())
    const proxyPort = loopbackProxy === undefined ? await freePort() : Number(new URL(loopbackProxy.url).port)
    const closedPort = await freePort()
    const judgeLog = join(await scratchFolder(t, 'retest-judge-'), 'fake.jsonl')
    const root = await writeProject(t, {
      'package.json': '{ "type": "module" }\n',
      'host.ts': host,
      'host-input.json': `${JSON.stringify({
        appUrl: app.url,
        asideUrl,
        asideCommand: appServerCommand(asidePort, { printEnv: 'RETEST_EVALUATION_ANTHROPIC_KEY' }),
        proxyServer: `http://ada:${credentials.proxy}@127.0.0.1:${proxyPort}`,
        closedProxyServer: `http://ada:${credentials.proxy}@127.0.0.1:${closedPort}`,
        judgeLog,
      })}\n`,
      'judges/fake.ts': `export { default } from ${JSON.stringify(fakeJudge)}\n`,
      [file]: tests,
    })
    const run = await runHost(t, {
      cwd: root,
      command: [process.execPath, '--conditions=retest-source', 'host.ts'],
      env: {
        RETEST_EVALUATION_ANTHROPIC_KEY: credentials.anthropic,
        RETEST_EVALUATION_OPENAI_KEY: credentials.openai,
        RETEST_FABLE_PASSWORD: credentials.password,
        RETEST_FABLE_TOKEN: credentials.token,
      },
    })

    assert.equal(run.exit.code, 2, run.stderr)
    const result = testNamed(run, name)
    assert.equal(result.status, 'passed', result.failure?.message)
    const through = testNamed(run, refused)
    assert.deepEqual([through.status, through.failure?.class], ['error', 'setup_failed'])
    const chromeSaid = 'net::ERR_PROXY_CONNECTION_FAILED'
    assert.equal(through.failure?.message, `Could not open ${app.url}/ through the proxy http://127.0.0.1:${closedPort}/: ${chromeSaid}. The proxy failed, not the app.`)
    assert.equal(through.failure?.details?.['proxy'], `http://127.0.0.1:${closedPort}/`)
    const evaluations: EvaluationRecord[] = result.evaluations ?? []
    assert.deepEqual(
      evaluations.map((each) => [each.checkId, each.source, each.judge, each.verdict]),
      [
        ['evaluation-1', 'test', 'anthropic', 'pass'],
        ['evaluation-2', 'test', 'anthropic', 'pass'],
        ['evaluation-3', 'test', 'openai', 'pass'],
        ['host-greeting', 'host', 'openai', 'pass'],
      ],
    )
    assert.deepEqual(evaluations[0]?.evidence.map((evidence) => evidence.kind), ['screenshot'], 'the masked fields are kept for the judge')
    const web = result.diagnostics?.find((summary) => summary.app === 'web')
    assert.ok(web?.path !== undefined && web.console.state === 'complete' && web.network.state === 'complete', JSON.stringify(result.diagnostics))

    const entries: unknown[] = readFileSync(judgeLog, 'utf8').split('\n').filter((line) => line !== '').map((line): unknown => JSON.parse(line))
    const setups = entries.flatMap((entry) => at(entry, ['setup']) ?? [])
    assert.deepEqual(setups.map((setup) => [at(setup, ['judge']), at(setup, ['credentials', 'apiKey'])]).sort(), [['anthropic', credentials.anthropic], ['openai', credentials.openai]])

    assert.match(evaluations[1]?.justification ?? '', /\{\{anthropic\.apiKey\}\}/)
    assert.equal(evaluations[2]?.evaluator?.modelRevision, 'proxy-for-{{openai.apiKey}}')
    assert.match(evaluations[3]?.justification ?? '', /\{\{openai\.apiKey\}\}/)

    const browsers = eventsOf(run.events, 'browser.started')
    assert.ok(browsers.length > 0)
    for (const event of browsers) {
      const server = event.target?.proxy?.server
      if (server === undefined) continue
      assert.ok(server.startsWith('http://127.0.0.1:') && !server.includes('ada'), `the browser's proxy is recorded as its address alone: ${server}`)
    }
    const started = eventsOf(run.events, 'test.started').find((event) => event.attemptId === result.attemptId)
    const recorded = started?.execution?.configuration.settings.apps['web']?.proxy?.server
    assert.ok(recorded !== undefined && recorded.startsWith('http://127.0.0.1:') && !recorded.includes('ada'), `the execution record keeps the address alone: ${recorded}`)
    assert.deepEqual(result.execution?.configuration, started?.execution?.configuration, 'result.json carries the same configuration')

    const artifact = readFileSync(join(run.output, web.path), 'utf8')
    assert.ok(artifact.includes('"the secret is {{password}}"'), 'the console message names the secret')
    assert.ok(artifact.includes('/diagnostics/echo/{{password}}'), 'the request path names the secret')
    const cut = '"(cut)"'
    assert.ok(artifact.includes(cut), 'a preview Chrome cut is written (cut), none of it kept')

    assertNoneOf(run, `${run.stdout}\n${run.stderr}`, 'the host output')
    assertNoneOf(run, await inspectOutput(t, root, [run.output]), 'inspect')
    assertNoneOf(run, await inspectOutput(t, root, [run.output, '--test', result.testId]), 'inspect --test')
    assertNoneOf(run, await inspectOutput(t, root, [run.output, '--json']), 'inspect --json')

    const log = childLog(run, file)
    for (const variable of variables) assert.ok(log.includes(`${variable} is absent in the test process`), log)
    const aside = readFileSync(join(run.output, appLogFile('aside')), 'utf8')
    assert.match(aside, /^RETEST_EVALUATION_ANTHROPIC_KEY=$/m, aside)
  })
})
