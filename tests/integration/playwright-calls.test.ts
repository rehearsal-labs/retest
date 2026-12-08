import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { resultFile } from '../../src/protocol/run-folder.ts'
import { actionNotes, describeActionCall } from '../../src/reporters/actions.ts'
import { browserPath } from './browser-harness.ts'
import { budgets, configSource, eventsOf, readResult, runCli, runProject, scratchFolder, testNamed, writeFiles, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'
import { filesHolding } from './secret-search.ts'

// Part 4 of 0.7: page.mouse, page.clock, page.request and the reads Retest had refused, each run by a test file on a real
// page through the runner, on the engine under test. A secret goes in a request's header only to the app's origin, and
// its value reaches no file of the run, nor the test, the echo of it in a header's name or as base64 included (R1). A
// press at a point goes through the guard on input, and a point outside the viewport or a press on a frame is refused
// before any input (R7). A move, a release and a wheel are recorded as unguarded.

const engine = engineUnderTest()
const token = 'Api-Token-Q7m2Kx9w'
const cookieValue = 'Consent-Cookie-7Qx'
const itemValue = 'Theme-Dark-3Kd'
// A state file that is not JSON, short enough that a JSON error would quote all of it.
const badState = 'Qz-Cookie-9'

const page = String.raw`<!doctype html><meta charset="utf-8"><title>Calls</title>
<div data-testid="pad" style="position: absolute; left: 0; top: 0; width: 300px; height: 300px"></div>
<iframe title="Pay" style="position: absolute; left: 320px; top: 0; width: 220px; height: 100px; border: 0" srcdoc="<button style='width: 200px; height: 80px' onpointerdown='fetch(&quot;/api/heard?frame&quot;, { method: &quot;POST&quot; })'>Pay</button>"></iframe>
<div style="position: absolute; top: 320px">
  <h1>Tasks</h1>
  <a href="/?popup" target="_blank">Open</a>
  <p data-testid="heard"></p>
  <p data-testid="year"></p>
  <p data-testid="later"></p>
  <p id="spinner" hidden>Loading</p>
  <label>Title <input value="Milk"></label>
  <label>Locked <input readonly value="Kept"></label>
  <button disabled>Save</button>
  <ul><li>Milk</li><li style="text-transform: uppercase">Bread</li></ul>
  <svg id="icon" width="10" height="10"><title>Icon</title></svg>
  <p data-testid="stored"></p>
</div>
<script>
  const heard = []
  const pad = document.querySelector('[data-testid=pad]')
  for (const type of ['mousedown', 'click', 'dblclick']) pad.addEventListener(type, (event) => heard.push(type + '@' + event.clientX + ',' + event.clientY))
  pad.addEventListener('wheel', () => heard.push('wheel'))
  setInterval(() => { document.querySelector('[data-testid=heard]').textContent = heard.join(' ') }, 20)
  document.querySelector('[data-testid=year]').textContent = String(new Date().getUTCFullYear())
  document.querySelector('[data-testid=stored]').textContent = [...document.cookie.split('; ').filter(Boolean).map((pair) => pair.split('=')[0]), ...Object.keys(localStorage)].join(' ')
  setTimeout(() => { document.querySelector('[data-testid=later]').textContent = 'a minute later' }, 60_000)
  document.addEventListener('pointerdown', () => fetch('/api/heard' + location.search, { method: 'POST' }))
</script>`

const tests = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('moves and presses the mouse at points and turns its wheel', async ({ page }) => {
  await page.goto('/')
  await page.mouse.move(20, 30)
  await page.mouse.down()
  await page.mouse.up()
  await page.mouse.click(40, 50)
  await page.mouse.dblclick(60, 70)
  await page.mouse.wheel(0, 120)
  await expect(page.getByTestId('heard')).toHaveText('mousedown@20,30 click@20,30 mousedown@40,50 click@40,50 mousedown@60,70 click@60,70 mousedown@60,70 click@60,70 dblclick@60,70 wheel')
})

test('refuses a point outside the viewport', async ({ page }) => {
  await page.goto('/?outside')
  await page.mouse.click(-20, 5000)
})

test('refuses a press on a frame', async ({ page }) => {
  await page.goto('/?frame-page')
  await page.mouse.click(400, 50)
})

test('installs the clock and runs it a minute forward', async ({ page }) => {
  await page.clock.install({ time: new Date('2031-06-01T09:00:00Z') })
  await page.goto('/')
  await expect(page.getByTestId('year')).toHaveText('2031')
  await expect(page.getByTestId('later')).toHaveText('')
  await page.clock.runFor(60_000)
  await expect(page.getByTestId('later')).toHaveText('a minute later')
})

test('refuses a clock time in the past', async ({ page }) => {
  await page.goto('/')
  await page.clock.install({ time: new Date('2031-06-01T09:00:00Z') })
  await page.clock.pauseAt(new Date('2020-01-01T00:00:00Z'))
})

test('refuses a clock date that is not valid', async ({ page }) => {
  await page.goto('/')
  await page.clock.install({ time: new Date('not a date') })
})

test('sends requests with a secret and the context cookies', async ({ page }) => {
  const created = await page.request.post('/api/echo', { data: { title: 'Milk' }, headers: { Authorization: secret('apiToken') } })
  expect(created.status()).toBe(201)
  expect(created.ok()).toBe(true)
  expect(created.headers()['set-cookie']).toBe('session=s1; Path=/')
  expect(created.headers()['set-cookie2']).toBe('legacy=l1; Path=/')
  expect(Object.keys(created.headers())).toContain('x-echo-{{apiToken}}')
  expect(await created.json()).toEqual({ method: 'POST', authorization: '{{apiToken}}', base64: '{{apiToken}}', body: '{"title":"Milk"}', cookie: '' })
  const listed = await page.context().request.get('/api/echo?done=false', { params: { page: '2' } })
  expect(await listed.json()).toEqual({ method: 'GET', authorization: '', base64: '', body: '', cookie: 'session=s1' })
  expect((await page.request.fetch('/api/echo', null)).status()).toBe(200)
  await page.goto('/')
  const popup = await page.popup(() => page.getByRole('link', { name: 'Open' }).click())
  const fromPopup = await popup.request.get('/api/echo', { headers: { Authorization: secret('apiToken') } })
  expect((await fromPopup.json()).authorization).toBe('{{apiToken}}')
  await expect(page.getByRole('heading')).toHaveText('Tasks')
})

test('refuses a secret for another origin', async ({ page }) => {
  await page.goto('/')
  await page.request.get(page.url().replace('127.0.0.1', 'localhost') + 'api/echo', { headers: { Authorization: secret('apiToken') } })
})

test('refuses a secret in data', async ({ page }) => {
  await page.request.post('/api/echo', { data: { token: secret('apiToken') } })
})

test('fails on a bad status the test asked to fail on', async ({ page }) => {
  await page.request.get('/api/status-500?q=1', { failOnStatusCode: true })
})

test('fails a request that finds no server', async ({ page }) => {
  await page.request.get('http://127.0.0.1:9/nope')
})

test('says the server did not answer a request in time', async ({ page }) => {
  await page.request.get('/api/slow', { timeout: 300 })
})

test('refuses a request option it cannot take', async ({ page }) => {
  await page.request.get('/api/echo', { maxRedirects: -1 })
})

test('refuses a request method that is not text', async ({ page }) => {
  await page.request.fetch('/api/echo', JSON.parse('{ "method": 123 }'))
})

test('refuses a relative address with no base URL', { apps: ['bare'] }, async ({ bare }) => {
  await bare.request.get('/api/echo')
})

test('says a removed response member is not in Retest', async ({ page }) => {
  const answered = await page.request.get('/api/echo')
  answered.headersArray()
})

test('reads values by selector and by locator', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading')).toHaveText('Tasks')
  expect(await page.textContent('h1')).toBe('Tasks')
  expect(await page.innerText('h1')).toBe('Tasks')
  expect(await page.inputValue('input[value="Milk"]')).toBe('Milk')
  expect(await page.getAttribute('input[readonly]', 'value')).toBe('Kept')
  expect(await page.isHidden('#spinner')).toBe(true)
  expect(await page.isVisible('#spinner')).toBe(false)
  expect(await page.isEditable('input[readonly]')).toBe(false)
  expect(await page.getByLabel('Title').isEditable()).toBe(true)
  expect(await page.getByRole('button', { name: 'Save' }).isDisabled()).toBe(true)
  expect(await page.isEnabled('button')).toBe(false)
  expect(await page.getByRole('listitem').allInnerTexts()).toEqual(['Milk', 'BREAD'])
  expect(await page.getByRole('listitem').allTextContents()).toEqual(['Milk', 'Bread'])
  expect(await page.getByRole('listitem').count()).toBe(2)
})

test('refuses the innerText of an element that is not HTML', async ({ page }) => {
  await page.goto('/')
  await page.locator('#icon').allInnerTexts()
})

test('reads and sets cookies and storage', async ({ page }) => {
  await page.goto('/')
  await page.context().addCookies([{ name: 'consent', value: '${cookieValue}', url: page.url() }])
  await page.localStorage.setItem('theme', '${itemValue}')
  await page.sessionStorage.setItem('tab', 'two')
  expect(await page.localStorage.getItem('theme') === '${itemValue}').toBe(true)
  expect(await page.sessionStorage.items()).toEqual([{ name: 'tab', value: 'two' }])
  const state = await page.context().storageState({ path: 'states/saved.json' })
  expect(state.cookies.map((cookie) => cookie.value === '${cookieValue}')).toEqual([true])
  await page.context().storageState({ path: '' })
  await page.context().storageState(null)
  await page.context().clearCookies({ name: /^cons/ })
  await page.localStorage.removeItem('theme')
  await page.sessionStorage.clear()
  expect(await page.context().cookies()).toEqual([])
  expect(await page.localStorage.items()).toEqual([])
  await page.context().setStorageState('states/saved.json')
  await page.reload()
  await expect(page.getByTestId('stored')).toHaveText('consent theme')
  expect((await page.context().cookies()).map((cookie) => cookie.value === '${cookieValue}')).toEqual([true])
  expect(await page.localStorage.getItem('theme') === '${itemValue}').toBe(true)
})

test('refuses a secret in a session storage item', async ({ page }) => {
  await page.goto('/')
  await page.sessionStorage.setItem('token', secret('apiToken'))
})

test('refuses a secret in a cookie', async ({ page }) => {
  await page.goto('/')
  await page.context().addCookies([{ name: 'token', value: secret('apiToken'), url: page.url() }])
})

test('refuses a secret in a state', async ({ page }) => {
  await page.context().setStorageState({ cookies: [{ name: 'token', value: secret('apiToken'), domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] })
})

test('writes a cookie named as a secret by its placeholder', async ({ page }) => {
  await page.goto('/')
  await page.context().addCookies([{ name: '${token}', value: 'plain', url: page.url() }])
  await expect(page.getByRole('button', { name: 'Save' })).toBeDisabled()
})

test('refuses a state file that is not there', async ({ page }) => {
  await page.context().setStorageState('states/missing.json')
})

test('refuses a state file that is not JSON', async ({ page }) => {
  await page.context().setStorageState('states/broken.json')
})

test('refuses a state Playwright cannot set', async ({ page }) => {
  await page.context().setStorageState({ cookies: [{ name: 'a', value: 'b' }], origins: [] })
})
`

type Served = { readonly url: string; readonly posts: (path: string) => number }

// The app: the page; an address that answers a request with what it received, the authorization in a header's name and
// as base64 too, and sets cookies; one that fails; one that answers late; and one that counts what the page heard.
async function serveApp(t: TestContext): Promise<Served> {
  const heard = new Map<string, number>()
  const server = createServer(async (request, response) => {
    const path = request.url ?? '/'
    if (path.startsWith('/api/heard')) heard.set(path, (heard.get(path) ?? 0) + 1)
    if (path.startsWith('/api/status-500')) response.writeHead(500, 'Server Exploded').end()
    if (path.startsWith('/api/slow')) setTimeout(() => response.end('late'), 3000)
    if (path.startsWith('/api/heard') || path.startsWith('/api/status-500') || path.startsWith('/api/slow')) return
    if (!path.startsWith('/api/echo')) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(page)
      return
    }
    let body = ''
    for await (const chunk of request) body += String(chunk)
    const authorization = request.headers.authorization ?? ''
    const echoed = { method: request.method, authorization, base64: Buffer.from(authorization).toString('base64'), body, cookie: request.headers.cookie ?? '' }
    const named = authorization === '' ? {} : { [`x-echo-${authorization}`]: '1' }
    response.writeHead(request.method === 'POST' ? 201 : 200, { 'content-type': 'application/json', 'set-cookie': 'session=s1; Path=/', 'set-cookie2': 'legacy=l1; Path=/', ...named })
    response.end(JSON.stringify(echoed))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return { url: `http://127.0.0.1:${address.port}`, posts: (path) => heard.get(path) ?? 0 }
}

function failureOf(run: Awaited<ReturnType<typeof runProject>>, name: string): { status: string; class: string | undefined; message: string; details: unknown } {
  const result = testNamed(run, name)
  return { status: result.status, class: result.failure?.class, message: result.failure?.message ?? '', details: result.failure?.details }
}

test(`the mouse, the clock, requests and reads run on a real page under the rules, on ${engine.label}`, { timeout: 180_000 }, async (t) => {
  const { url, posts } = await serveApp(t)
  const other = url.replace('127.0.0.1', 'localhost')
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(url)}`)}, bare: ${engine.target()} }, defaultApp: 'web', secrets: { apiToken: env('RETEST_E2E_API_TOKEN') } }`),
    'tests/calls.retest.ts': tests,
    'tests/states/broken.json': badState,
  })
  const run = await runProject(t, root, { env: { ...engine.environment, RETEST_E2E_API_TOKEN: token }, timeouts: budgets() })

  for (const name of ['moves and presses the mouse at points and turns its wheel', 'installs the clock and runs it a minute forward', 'sends requests with a secret and the context cookies', 'reads values by selector and by locator', 'reads and sets cookies and storage']) {
    const result = testNamed(run, name)
    assert.equal(result.status, 'passed', `${name}: ${JSON.stringify(result.failure)}`)
    assert.equal(result.warning, undefined, `${name} checks the page`)
  }
  if (process.platform !== 'win32') assert.equal(statSync(join(root, 'tests/states/saved.json')).mode & 0o777, 0o600, "a saved state is its owner's alone to read")

  await t.test('R7: a point outside the viewport and a press on a frame are refused before any input', () => {
    const outside = failureOf(run, 'refuses a point outside the viewport')
    assert.deepEqual([outside.status, outside.class], ['failed', 'not_actionable'], outside.message)
    assert.match(outside.message, /^Refused: R7 real-input\nCould not call page\.mouse\.click\(-20, 5000\): the point is outside the viewport, which is \d+ by \d+ CSS pixels\. Retest sent nothing\.\nGive a point inside the viewport\.$/)
    const framed = failureOf(run, 'refuses a press on a frame')
    assert.deepEqual([framed.status, framed.class], ['failed', 'not_actionable'], framed.message)
    assert.match(framed.message, /^Refused: R7 real-input\nCould not call page\.mouse\.click\(400, 50\): the point is on a frame, <iframe>, where Retest's guard on input cannot judge a press\. Retest sent nothing\.\nFind the element with a locator inside page\.frameLocator\(\), and use that locator's click\(\)\.$/)
    assert.deepEqual([posts('/api/heard?outside'), posts('/api/heard?frame-page'), posts('/api/heard?frame')], [0, 0, 0], 'neither page nor frame heard a press')
  })

  await t.test('each step of the mouse, the clock and a request says what it did, and only presses went through the guard', () => {
    const steps = eventsOf(run.events, 'action.completed').filter((event) => ['mouse', 'clock', 'request'].includes(event.command))
    const mouse = steps.filter((event) => event.command === 'mouse')
    assert.deepEqual(mouse.map((event) => [event.call?.method, event.unguarded === true]), [['move', true], ['down', false], ['up', true], ['click', false], ['dblclick', false], ['wheel', true]])
    const unjudged = "went unguarded: Retest's guard on input does not judge a mouse move, a release or a wheel"
    assert.deepEqual(mouse.map((event) => actionNotes(event).includes(unjudged)), [true, false, true, false, false, true], 'a report gives the reason for each unguarded call')
    const written = steps.map(describeActionCall)
    for (const call of ['page.mouse.click(40, 50)', 'page.mouse.wheel(0, 120)', 'page.clock.install(1938070800000)', 'page.clock.runFor(60000)', "page.request.post('/api/echo')", "page.request.get('/api/echo')"]) assert.ok(written.includes(call), `${call} is in ${written.join(', ')}`)
    assert.ok(!written.some((call) => call.includes('done=false')), 'no step keeps a query')
  })

  await t.test('a failed request or clock call says what happened and what to do', () => {
    const said = (name: string): string => failureOf(run, name).message
    assert.deepEqual(failureOf(run, 'fails on a bad status the test asked to fail on').class, 'not_actionable')
    assert.equal(said('fails on a bad status the test asked to fail on'), `Could not call page.request.get('/api/status-500?q=1'): ${url}/api/status-500 answered 500 Server Exploded.`)
    assert.deepEqual(failureOf(run, 'fails a request that finds no server').class, 'not_actionable')
    assert.equal(said('fails a request that finds no server'), "Could not call page.request.get('http://127.0.0.1:9/nope'): no server answered at http://127.0.0.1:9, so Retest sent nothing. Check that the server runs at that address.")
    assert.deepEqual(failureOf(run, 'says the server did not answer a request in time').class, 'outcome_unknown')
    assert.match(said('says the server did not answer a request in time'),/^Retest began to call page\.request\.get\('\/api\/slow'\), but the server did not answer within \d+ ms\. The request may or may not have taken effect\./)
    assert.deepEqual(failureOf(run, 'refuses a clock time in the past').class, 'usage')
    assert.match(said('refuses a clock time in the past'), /^Could not call page\.clock\.pauseAt\(1577836800000\): .+\. Check the time given to the clock\.$/)
    assert.deepEqual([failureOf(run, 'refuses a clock date that is not valid').class, said('refuses a clock date that is not valid')], ['usage', 'page.clock.install() received an invalid Date. Check the date you passed.'])
    assert.equal(said('refuses a request option it cannot take'), 'page.request.get() cannot take maxRedirects (expected integer >= 0, received -1).')
    assert.deepEqual([failureOf(run, 'refuses a request method that is not text').class, said('refuses a request method that is not text')], ['usage', 'page.request.fetch() cannot take method (expected string, received 123).'])
    assert.equal(said('refuses a relative address with no base URL'), "Could not call page.request.get('/api/echo'): /api/echo is not a full URL, and no baseUrl of the app makes it one. Set baseUrl on the app, or pass a full URL.")
    assert.equal(said('says a removed response member is not in Retest'), 'response.headersArray() is not in Retest. Read the headers with headers().')
    assert.equal(said('refuses the innerText of an element that is not HTML'), "locator('#icon').allInnerTexts() cannot read locator('#icon'): a matched element is not an HTML element, so it has no innerText.")
  })

  await t.test('a cookie or storage step names its cookies and items, never a value; a secret or a bad state file is refused in a sentence', () => {
    const lines = (name: string): string[] => {
      const steps = eventsOf(run.events, 'action.completed').filter((event) => event.command === 'storage' && event.testId === testNamed(run, name).testId)
      return steps.map((event) => [describeActionCall(event), ...actionNotes(event)].join(', '))
    }
    assert.deepEqual(lines('reads and sets cookies and storage'), [
      'page.context().addCookies(), 1 cookie: consent',
      'page.localStorage.setItem(), 1 item: theme',
      'page.sessionStorage.setItem(), 1 item: tab',
      'page.localStorage.getItem(), 1 item: theme',
      'page.sessionStorage.items(), 1 item: tab',
      'page.context().storageState(), 1 cookie: consent',
      'page.context().storageState(), 1 cookie: consent',
      'page.context().storageState(), 1 cookie: consent',
      'page.context().clearCookies()',
      'page.localStorage.removeItem(), 1 item: theme',
      'page.sessionStorage.clear()',
      'page.context().cookies()',
      'page.localStorage.items()',
      'page.context().setStorageState(), 1 cookie: consent',
      'page.context().cookies(), 1 cookie: consent',
      'page.localStorage.getItem(), 1 item: theme',
    ])
    const locked = (paths: readonly string[]) => t.diagnostic(`locked: ${paths.join(', ')}`)
    assert.deepEqual(filesHolding(run.output, cookieValue, locked), [], 'no file of the run holds the cookie value')
    assert.deepEqual(filesHolding(run.output, itemValue, locked), [], 'no file of the run holds the item value')
    assert.deepEqual(lines('writes a cookie named as a secret by its placeholder'), ['page.context().addCookies(), 1 cookie: {{apiToken}}'])
    const instead = 'Sign in once in test.setup(), and start the test from that state with { state }.'
    const refusals = ['refuses a secret in a session storage item', 'refuses a secret in a cookie', 'refuses a secret in a state', 'refuses a state file that is not there', 'refuses a state file that is not JSON']
    assert.deepEqual(refusals.map((name) => [failureOf(run, name).class, failureOf(run, name).message]), [
      ['usage', `page.sessionStorage.setItem() cannot take a secret(). ${instead}`],
      ['usage', `page.context().addCookies() cannot take a secret(). ${instead}`],
      ['usage', `page.context().setStorageState() cannot take a secret(). ${instead}`],
      ['usage', 'page.context().setStorageState() could not read states/missing.json: the file is not there.'],
      ['usage', 'page.context().setStorageState() could not read states/broken.json: the file is not JSON.'],
    ])
    assert.deepEqual(filesHolding(run.output, badState, locked), [], "no file of the run holds the bad state file's content")
    const unset = failureOf(run, 'refuses a state Playwright cannot set')
    assert.match(`${unset.class} ${unset.message}`, /^usage Could not call page\.context\(\)\.setStorageState\(\): Error setting storage state: [^\n]*[^.\n]\.$/)
  })

  await t.test('R1: a secret goes only to its origin and never in data, and its value reaches no file of the run', () => {
    const refused = failureOf(run, 'refuses a secret for another origin')
    assert.equal(refused.status, 'failed')
    assert.match(refused.message, new RegExp(`Retest did not send the secret "apiToken" of page\\.request\\.get\\('${other.replaceAll('.', '\\.')}/api/echo'\\) to ${other.replaceAll('.', '\\.')}: it may go to only ${url.replaceAll('.', '\\.')}\\.`))
    const data = failureOf(run, 'refuses a secret in data')
    assert.equal(data.class, 'usage')
    assert.equal(data.message, 'page.request.post() takes a secret only in headers, form or params, not in data. Move the secret into headers, form or params.')
    assert.equal(data.details, undefined)
    assert.deepEqual(filesHolding(run.output, token, (paths) => t.diagnostic(`locked: ${paths.join(', ')}`)), [], 'the token reached no file of the run')
  })
})

const spec = `import { expect, test } from '@playwright/test'

test('lists tasks through the request fixture and reads the page', async ({ page, request }) => {
  const listed = await request.get('/api/echo', { params: { done: 'false' } })
  expect(listed.ok()).toBe(true)
  expect((await listed.json()).method).toBe('GET')
  await page.goto('/')
  await expect(page.getByRole('heading')).toHaveText('Tasks')
  expect(await page.textContent('h1')).toBe('Tasks')
  expect(await page.isHidden('#spinner')).toBe(true)
  expect(await page.getByLabel('Title').isEditable()).toBe(true)
  expect(await page.getByRole('listitem').allInnerTexts()).toEqual(['Milk', 'BREAD'])
})
`

test('a Playwright file takes the request fixture and the reads by selector, under --playwright', { timeout: 120_000 }, async (t) => {
  const { url } = await serveApp(t)
  const root = await scratchFolder(t, 'retest-playwright-calls-')
  await writeFiles(root, { 'tests/calls.spec.ts': spec })
  const output = join(await scratchFolder(t), 'run')
  const run = await runCli(t, ['run', '--playwright', '--browser', browserPath(), '--base-url', url, '--no-agent', '--output', output], { cwd: root })
  assert.equal(run.exit.code, 0, `${run.stdout}\n${run.stderr}`)
  const tests = readResult(readFileSync(join(output, resultFile), 'utf8')).files.flatMap((file) => file.tests)
  assert.deepEqual(tests.map((each) => [each.name, each.status, each.warning]), [['lists tasks through the request fixture and reads the page', 'passed', undefined]])
})
