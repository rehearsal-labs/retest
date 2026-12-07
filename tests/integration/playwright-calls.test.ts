import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { budgets, configSource, eventsOf, runProject, testNamed, writeProject } from './cli-harness.ts'
import { filesHolding } from './secret-search.ts'

// Part 4 of 0.7: page.mouse, page.clock, page.request and the reads Retest had refused, each run by a test file on a real
// page through the runner. A secret goes in a request's header only to the app's origin, and its value reaches no file
// of the run, the echo of it in the response included (R1). A press at a point goes through the guard on input (R7).

const token = 'api-token-q7m2kx9w'

const page = String.raw`<!doctype html><meta charset="utf-8"><title>Calls</title>
<div data-testid="pad" style="position: absolute; left: 0; top: 0; width: 300px; height: 300px"></div>
<div style="position: absolute; top: 320px">
  <h1>Tasks</h1>
  <p data-testid="heard"></p>
  <p data-testid="year"></p>
  <p data-testid="later"></p>
  <p id="spinner" hidden>Loading</p>
  <label>Title <input value="Milk"></label>
  <label>Locked <input readonly value="Kept"></label>
  <button disabled>Save</button>
  <ul><li>Milk</li><li style="text-transform: uppercase">Bread</li></ul>
</div>
<script>
  const heard = []
  const pad = document.querySelector('[data-testid=pad]')
  for (const type of ['mousedown', 'click', 'dblclick']) pad.addEventListener(type, (event) => heard.push(type + '@' + event.clientX + ',' + event.clientY))
  pad.addEventListener('wheel', () => heard.push('wheel'))
  setInterval(() => { document.querySelector('[data-testid=heard]').textContent = heard.join(' ') }, 20)
  document.querySelector('[data-testid=year]').textContent = String(new Date().getUTCFullYear())
  setTimeout(() => { document.querySelector('[data-testid=later]').textContent = 'a minute later' }, 60_000)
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

test('installs the clock and runs it a minute forward', async ({ page }) => {
  await page.clock.install({ time: new Date('2031-06-01T09:00:00Z') })
  await page.goto('/')
  await expect(page.getByTestId('year')).toHaveText('2031')
  await expect(page.getByTestId('later')).toHaveText('')
  await page.clock.runFor(60_000)
  await expect(page.getByTestId('later')).toHaveText('a minute later')
})

test('sends requests with a secret and the context cookies', async ({ page }) => {
  const created = await page.request.post('/api/echo', { data: { title: 'Milk' }, headers: { Authorization: secret('apiToken') } })
  expect(created.status()).toBe(201)
  expect(created.ok()).toBe(true)
  expect(created.headers()['set-cookie']).toBeUndefined()
  expect(await created.json()).toEqual({ method: 'POST', authorization: '{{apiToken}}', body: '{"title":"Milk"}', cookie: '' })
  const listed = await page.context().request.get('/api/echo', { params: { done: 'false' } })
  expect(await listed.json()).toEqual({ method: 'GET', authorization: '', body: '', cookie: 'session=s1' })
})

test('refuses a secret for another origin', async ({ page }) => {
  await page.goto('/')
  await page.request.get(page.url().replace('127.0.0.1', 'localhost') + 'api/echo', { headers: { Authorization: secret('apiToken') } })
})

test('reads values by selector and by locator', async ({ page }) => {
  await page.goto('/')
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
`

// The app: the page, and an address that answers a request with what it received, and sets a cookie.
async function serveApp(t: TestContext): Promise<string> {
  const server = createServer(async (request, response) => {
    if (!(request.url ?? '/').startsWith('/api/echo')) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(page)
      return
    }
    let body = ''
    for await (const chunk of request) body += String(chunk)
    const echoed = { method: request.method, authorization: request.headers.authorization ?? '', body, cookie: request.headers.cookie ?? '' }
    response.writeHead(request.method === 'POST' ? 201 : 200, { 'content-type': 'application/json', 'set-cookie': 'session=s1; Path=/' })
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
  return `http://127.0.0.1:${address.port}`
}

test('the mouse, the clock, requests and reads run on a real page under the rules', { timeout: 180_000 }, async (t) => {
  const url = await serveApp(t)
  const other = url.replace('127.0.0.1', 'localhost')
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: chrome({ baseUrl: ${JSON.stringify(url)} }) }, secrets: { apiToken: env('RETEST_E2E_API_TOKEN') } }`),
    'tests/calls.retest.ts': tests,
  })
  const run = await runProject(t, root, { env: { RETEST_E2E_API_TOKEN: token }, timeouts: budgets() })

  for (const name of ['moves and presses the mouse at points and turns its wheel', 'installs the clock and runs it a minute forward', 'sends requests with a secret and the context cookies', 'reads values by selector and by locator']) {
    const result = testNamed(run, name)
    assert.equal(result.status, 'passed', `${name}: ${JSON.stringify(result.failure)}`)
  }
  const refused = testNamed(run, 'refuses a secret for another origin')
  assert.equal(refused.status, 'failed')
  assert.match(refused.failure?.message ?? '', new RegExp(`Retest did not send the secret "apiToken" of a request to ${other.replaceAll('.', '\\.')}: it may go to only ${url.replaceAll('.', '\\.')}\\.`))

  const commands = new Set(eventsOf(run.events, 'action.completed').map((event) => event.command))
  for (const command of ['mouse', 'clock', 'request'] as const) assert.ok(commands.has(command), `an action of ${command} is recorded`)
  const mouse = eventsOf(run.events, 'action.completed').filter((event) => event.command === 'mouse')
  assert.equal(mouse.length, 6)
  assert.ok(mouse.every((event) => event.unguarded === undefined), 'a guard answered for every press of the mouse')
  assert.deepEqual(filesHolding(run.output, token, (paths) => t.diagnostic(`locked: ${paths.join(', ')}`)), [], 'the token reached no file of the run')
})
