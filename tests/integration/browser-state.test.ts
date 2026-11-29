import type { TestContext } from 'node:test'
import type { OwnedPage } from '../../src/browser/contract.ts'
import type { StorageState } from '../../src/protocol/storage-state.ts'
import type { ReceivedRequest } from '../../fixtures/task-app/received-requests.ts'
import type { TaskApp } from '../../fixtures/task-app/server.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { WORKER_ANSWERS_KEY } from '../../fixtures/task-app/service-worker.ts'
import { REMEMBER_COOKIE, SESSION_COOKIE, STORED_USER_KEY, TASK_APP_PASSWORD } from '../../fixtures/task-app/sign-in.ts'
import { BrowserError } from '../../src/browser/browser-error.ts'
import { parse } from '../../src/protocol/schema.ts'
import { storageStateSchema } from '../../src/protocol/storage-state.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { assertOk, click, fill, goto, observe, observeUntil, openApp, openPage, setupMs, sharedBrowser } from './browser-harness.ts'
import { engineExpectations } from './engine-expectations.ts'

const browser = sharedBrowser()

// Cases another engine ends otherwise assert through this, which holds Chrome's outcome or the engine's declared one.
const engineCase = engineExpectations('browser-state')

async function signIn(page: OwnedPage, user: string): Promise<void> {
  assertOk(await goto(page, '/login'))
  assertOk(await fill(page, 'user', user))
  assertOk(await fill(page, 'password', TASK_APP_PASSWORD))
  assertOk(await click(page, 'sign-in'))
  await observeUntil(page, 'account', (seen) => seen.text === `Signed in as ${user}`)
}

async function account(page: OwnedPage, app: TaskApp): Promise<{ account: string | null; stored: string | null }> {
  assertOk(await goto(page, `${app.url}/account`))
  return { account: (await observe(page, 'account')).text, stored: (await observe(page, 'stored-user')).text }
}

async function signedInState(t: TestContext, app: TaskApp, user = 'alice'): Promise<StorageState> {
  const page = await openPage(t, browser(), app.url)
  await signIn(page, user)
  return page.captureState(setupMs)
}

type Purpose = Pick<ReceivedRequest, 'method' | 'path' | 'serviceWorker' | 'fetchDest' | 'fetchMode'>

/** Chrome's own check of the service worker's script for an update. */
const updateCheck: Purpose = { method: 'GET', path: '/service-worker.js', serviceWorker: 'script', fetchDest: 'serviceworker', fetchMode: 'same-origin' }

/**
 * How long an origin must stay quiet after a capture. Chrome checks a worker's script about a second after a page the
 * worker answered goes quiet or is left, so a check the capture itself set off would arrive within this.
 */
const quietMs = 1500
// How long a capture waits for an update check of a service worker's script, which Chrome may never send.
const updateCheckMs = 10_000

/**
 * Waits up to `timeoutMs` until a request the app received after the first `since` matches `arrived`, as the page cannot
 * say when the browser sends one, and says whether one came.
 */
async function receivedWithin(app: TaskApp, since: number, arrived: (request: ReceivedRequest) => boolean, timeoutMs: number): Promise<boolean> {
  const end = performance.now() + timeoutMs
  for (;;) {
    if (app.received().slice(since).some(arrived)) return true
    if (performance.now() > end) return false
    await delay(25)
  }
}

/** What a request was for, without the parts that differ from run to run. */
function purpose({ method, path, serviceWorker, fetchDest, fetchMode }: ReceivedRequest): Purpose {
  return { method, path, serviceWorker, fetchDest, fetchMode }
}

test('capture saves the session cookies and the localStorage the sign-in wrote', async (t) => {
  const app = await openApp(t)
  const state = await signedInState(t, app)
  assert.equal(parse(storageStateSchema, state).ok, true)
  const session = state.cookies.find((cookie) => cookie.name === SESSION_COOKIE)
  const remember = state.cookies.find((cookie) => cookie.name === REMEMBER_COOKIE)
  assert.equal(remember?.value, 'alice')
  const kept = session === undefined ? null : { name: session.name, value: '<token>', domain: session.domain, path: session.path, expires: session.expires, httpOnly: session.httpOnly, secure: session.secure, sameSite: session.sameSite ?? null }
  const saved = { session: kept, rememberSameSite: remember?.sameSite ?? null }
  engineCase.assertOutcome(t, saved, {
    session: { name: SESSION_COOKIE, value: '<token>', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' },
    rememberSameSite: 'Strict',
  })
  const inADay = Date.now() / 1000 + 86_400
  assert.ok(remember !== undefined && Math.abs(remember.expires - inADay) < 60, `expires ${remember?.expires}`)
  assert.deepEqual(state.origins, [{ origin: app.url, localStorage: [{ name: STORED_USER_KEY, value: 'alice' }] }])
})

test('restored state starts a new context signed in, with localStorage there before the page scripts run', async (t) => {
  const app = await openApp(t)
  const state = await signedInState(t, app)
  const restored = await openPage(t, browser(), app.url, { storageState: state })
  assert.deepEqual(await account(restored, app), { account: 'Signed in as alice', stored: 'alice' })
})

test('a new context without state starts signed out', async (t) => {
  const app = await openApp(t)
  await signedInState(t, app)
  const fresh = await openPage(t, browser(), app.url)
  assert.deepEqual(await account(fresh, app), { account: 'Signed out', stored: '' })
})

test('capturing and restoring state send the site no request', async (t) => {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url)
  await signIn(page, 'alice')
  const before = app.requests()
  const state = await page.captureState(setupMs)
  await openPage(t, browser(), app.url, { storageState: state })
  assert.equal(app.requests(), before)
})

test('capture reads the localStorage of an origin the page left, and restore brings it back', async (t) => {
  const accounts = await openApp(t)
  const tasks = await openApp(t)
  const page = await openPage(t, browser(), accounts.url)
  await signIn(page, 'alice')
  assertOk(await goto(page, `${tasks.url}/`))
  assertOk(await fill(page, 'task-title', 'Release checklist'))
  assertOk(await click(page, 'save-task'))
  await observeUntil(page, 'saved-task', (seen) => seen.text === 'Release checklist')
  const accountsRequests = accounts.requests()
  const state = await page.captureState(setupMs)
  assert.equal(accounts.requests(), accountsRequests, 'reading the storage of the origin the page left reached its server')
  assert.deepEqual(new Map(state.origins.map(({ origin, localStorage }) => [origin, localStorage])), new Map([
    [tasks.url, [{ name: 'last-saved', value: 'Release checklist' }]],
    [accounts.url, [{ name: STORED_USER_KEY, value: 'alice' }]],
  ]))
  const restored = await openPage(t, browser(), accounts.url, { storageState: state })
  assert.deepEqual(await account(restored, accounts), { account: 'Signed in as alice', stored: 'alice' })
  assertOk(await goto(restored, `${tasks.url}/`))
  assert.equal((await observe(restored, 'last-saved')).text, 'Release checklist')
})

test('a service worker of an origin the page left does not answer the document Retest reads it from', async (t) => {
  const site = await openApp(t)
  const elsewhere = await openApp(t)
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/service-worker'))
  await observeUntil(page, 'worker', (seen) => seen.text === 'Ready')
  const registered = site.received().length
  assertOk(await goto(page, '/account'))
  await observeUntil(page, 'worker-answer', (seen) => seen.count === 1)
  assertOk(await goto(page, `${elsewhere.url}/`))
  // Chrome checks the worker's script for an update on its own after a page the worker answered went quiet or was left.
  // That request is the browser's, for the page this test opened, so the capture waits for it and goes on either way.
  const checked = await receivedWithin(site, registered, (request) => isDeepStrictEqual(purpose(request), updateCheck), updateCheckMs)
  t.diagnostic(checked ? 'Chrome checked the worker script for an update before the capture' : `Chrome sent no update check of the worker script within ${updateCheckMs} ms`)
  const seen = site.received().length
  const requests = site.requests()
  const state = await page.captureState(setupMs)
  assert.deepEqual(state.origins, [{ origin: site.url, localStorage: [{ name: WORKER_ANSWERS_KEY, value: '1' }] }])
  assert.equal(site.requests(), requests, 'reading the storage of the origin the page left reached its server')
  await delay(quietMs)
  assert.deepEqual(site.received().slice(seen).map(purpose), [], 'the site received nothing during the capture or after it')
  for (const request of site.received().slice(registered, seen)) {
    assert.deepEqual(purpose(request), updateCheck, 'before the capture, the site received only the update check of its worker script')
  }
})

test('state restored and captured again comes back the same', async (t) => {
  const app = await openApp(t)
  const state = await signedInState(t, app)
  const restored = await openPage(t, browser(), app.url, { storageState: state })
  assert.deepEqual(await restored.captureState(setupMs), state)
})

test('restore writes every value exactly as saved', async (t) => {
  const app = await openApp(t)
  const value = `zoë "quoted" \\ <b>bold</b> \n next line`
  const items = [{ name: STORED_USER_KEY, value }, { name: '', value: '' }]
  const state: StorageState = { cookies: [], origins: [{ origin: app.url, localStorage: items }] }
  const page = await openPage(t, browser(), app.url, { storageState: state })
  assert.equal((await account(page, app)).stored, value)
  const [origin, ...others] = (await page.captureState(setupMs)).origins
  assert.deepEqual(others, [])
  assert.equal(origin?.origin, app.url)
  // localStorage keeps no order, so the browser lists the items in its own.
  assert.deepEqual(new Set(origin?.localStorage.map((item) => JSON.stringify(item))), new Set(items.map((item) => JSON.stringify(item))))
})

test('sessionStorage is not part of the state', async (t) => {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url)
  assertOk(await goto(page, '/'))
  assert.deepEqual(await page.captureState(setupMs), { cookies: [], origins: [] })
})

test('a page that opened nothing has an empty state', async (t) => {
  const page = await openPage(t, browser())
  assert.deepEqual(await page.captureState(setupMs), { cookies: [], origins: [] })
})

test('a state that names an origin other than http or https is refused before any page opens', async (t) => {
  for (const origin of ['file:///tmp', 'not a url', 'http://127.0.0.1:1/path']) {
    const state: StorageState = { cookies: [], origins: [{ origin, localStorage: [{ name: 'a', value: 'b' }] }] }
    await assert.rejects(browser().newPage({ storageState: state }, setupMs), (error) => {
      assert.ok(error instanceof BrowserError)
      assert.equal(error.failure.class, 'setup_failed')
      assert.equal(error.failure.message, `Could not restore the saved state: ${JSON.stringify(origin)} is not an http or https origin.`)
      return true
    })
  }
  const page = await openPage(t, browser())
  assert.deepEqual(await page.captureState(setupMs), { cookies: [], origins: [] })
})

test('capture on a closed page fails as a lost session', async (t) => {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url)
  await page.dispose(defaultTimeouts.cleanup)
  await assert.rejects(page.captureState(setupMs), (error) => {
    assert.ok(error instanceof BrowserError)
    assert.equal(error.failure.class, 'session_lost')
    assert.equal(error.failure.message, 'Retest lost the page before it could save the sign-in state: the page was closed.')
    return true
  })
})
