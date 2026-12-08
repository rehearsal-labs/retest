import type { TestContext } from 'node:test'
import type { ReceivedRequest } from '../../fixtures/task-app/received-requests.ts'
import type { TaskApp } from '../../fixtures/task-app/server.ts'
import type { OwnedBrowser, OwnedPage } from '../../src/driver/contract.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { StorageState } from '../../src/protocol/storage-state.ts'
import type { Pages, Target } from './browser-harness.ts'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { WORKER_ANSWERS_KEY } from '../../fixtures/task-app/service-worker.ts'
import { REMEMBER_COOKIE, SESSION_COOKIE, STORED_USER_KEY, TASK_APP_PASSWORD } from '../../fixtures/task-app/sign-in.ts'
import { BrowserError } from '../../src/driver/browser-error.ts'
import { closeGraceMs } from '../../src/driver/contract.ts'
import { parse } from '../../src/protocol/schema.ts'
import { storageStateSchema } from '../../src/protocol/storage-state.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { sendAction } from '../../src/runner/before-action.ts'
import { launchOwnership } from '../../src/shared/process-system.ts'
import {
  assertOk,
  awaitPosts,
  byLabel,
  byTestId,
  click,
  closeMs,
  failureOf,
  fill,
  goto,
  groupExists,
  groupsOf,
  launch,
  launchEngine,
  observe,
  observeUntil,
  openApp,
  openPage,
  processesUsing,
  profileOf,
  servePages,
  setupMs,
  sharedBrowser,
  timed,
  waitForGroupEnd,
  within,
} from './browser-harness.ts'
import { engineExpectations } from './engine-expectations.ts'
import { crashBrowser, engineUnderTest } from './engines.ts'
import { killBrowserFromOutside } from './outside-kill.ts'

// Browser process lifecycle & crash handling, storage state capture/restore, and secret fill/origin/log guarantees.

const browser = sharedBrowser()

const secretValue = 'hunter2-never-shown'
const secretName = 'password'

let secretsBrowser: OwnedBrowser | undefined
let secretsFolder: string | undefined

before(async () => {
  secretsFolder = await mkdtemp(join(tmpdir(), 'retest-browser-test-'))
  secretsBrowser = await launchEngine(join(secretsFolder, 'browser.log'))
})

after(async () => {
  await secretsBrowser?.close(closeMs)
  if (secretsFolder === undefined) return
  const log = await readFile(join(secretsFolder, 'browser.log'), 'utf8')
  await rm(secretsFolder, { recursive: true, force: true })
  assert.ok(!log.includes(secretValue) && !log.includes(TASK_APP_PASSWORD), 'the browser log holds a secret value')
})

// Register cleanup hooks before engineExpectations so a failed declaration check cannot leave a browser open.
const stateCase = engineExpectations('browser-state')
const secretsCase = engineExpectations('browser-secrets')

function launchedSecrets(): OwnedBrowser {
  assert.ok(secretsBrowser !== undefined, 'the secrets browser did not launch')
  return secretsBrowser
}

// --- Browser lifecycle, crashes, aborts and page disposal ---

const FREEZE_ON_PRESS = `<!doctype html><button data-testid="freeze" style="width: 200px; height: 60px">Freeze</button><script>
  document.querySelector('[data-testid="freeze"]').addEventListener('mousedown', () => {
    const request = new XMLHttpRequest()
    request.open('POST', '/pressed', false)
    request.send()
    for (;;) {}
  })
</script>`

const BUSY_AFTER_LOAD = `<!doctype html><p data-testid="text">Busy</p><script>
  addEventListener('load', () => setTimeout(() => {
    const request = new XMLHttpRequest()
    request.open('POST', '/busy', false)
    request.send()
    for (;;) {}
  }, 50))
</script>`

const FAR_AND_DISABLED = `<!doctype html><div style="height: 3000px"></div><button data-testid="far" disabled>Far</button><script>
  addEventListener('scroll', () => fetch('/looked', { method: 'POST' }), { once: true })
</script>`

const ENABLED_LATER = `<!doctype html><button data-testid="enable">Enable</button><div style="height: 3000px"></div>
<button data-testid="far" disabled>Far</button><script>
  const far = document.querySelector('[data-testid="far"]')
  addEventListener('scroll', () => fetch('/looked', { method: 'POST' }), { once: true })
  document.querySelector('[data-testid="enable"]').addEventListener('click', () => { far.disabled = false })
  far.addEventListener('click', () => fetch('/clicked', { method: 'POST' }))
</script>`

const BUSY_ON_PRESS = `<!doctype html><button data-testid="hold" style="width: 200px; height: 60px">Hold</button>
<p data-testid="status">idle</p><script>
  const hold = document.querySelector('[data-testid="hold"]')
  const status = document.querySelector('[data-testid="status"]')
  hold.addEventListener('mousedown', () => {
    status.textContent = 'pressed'
    const request = new XMLHttpRequest()
    request.open('POST', '/pressed', false)
    request.send()
    const end = performance.now() + 1500
    while (performance.now() < end) {}
  })
  hold.addEventListener('mouseup', () => { status.textContent += ' released' })
  hold.addEventListener('click', () => { status.textContent += ' clicked' })
</script>`

const interrupted: Failure = { class: 'interrupted', message: 'The run was interrupted.' }
const playwrightWaitMs = 500

async function clickWaits(): Promise<void> {
  await delay(playwrightWaitMs)
}

const STORAGE = `<!doctype html><p data-testid="before"></p><script>
  document.querySelector('[data-testid="before"]').textContent = (localStorage.getItem('seen') ?? 'nothing') + ' ' + (document.cookie || 'no cookie')
  localStorage.setItem('seen', 'stored')
  document.cookie = 'visit=1'
</script>`

test('launch reports the browser that ran and owns a process group and a profile', async (t) => {
  const owned = await launch(t)
  assert.equal(owned.product, 'Chrome')
  assert.match(owned.version, /^\d+\.\d+\.\d+\.\d+$/)
  assert.match(owned.userAgent, /Chrome\/\d+/)
  assert.equal(owned.connected, true)
  const profile = await profileOf(owned.pid)
  assert.ok(existsSync(profile))
  const running = await processesUsing(profile)
  assert.ok(running.length > 0)
  const groups = new Set(groupsOf(running))
  assert.deepEqual([...groups], [String(owned.pid)])
})

test('close ends every process of the browser and removes its profile', async (t) => {
  const owned = await launch(t)
  const profile = await profileOf(owned.pid)
  const reasons: string[] = []
  owned.onDisconnect((reason) => reasons.push(reason))
  const closing = owned.close(closeMs)
  assert.equal(owned.close(closeMs), closing)
  await closing
  assert.equal(groupExists(owned.pid), false)
  assert.deepEqual(await processesUsing(profile), [])
  assert.equal(existsSync(profile), false)
  assert.equal(owned.connected, false)
  assert.deepEqual(reasons, ['Retest closed the browser'])
})

test('a killed browser tells each disconnect listener once, including one added afterwards', async (t) => {
  const owned = await launch(t)
  const reasons: string[] = []
  const heard = Promise.withResolvers<void>()
  owned.onDisconnect((reason) => {
    reasons.push(`first: ${reason}`)
    heard.resolve()
  })
  const removed = owned.onDisconnect(() => reasons.push('removed'))
  removed()
  await crashBrowser(owned)
  await within(heard.promise, 5000, 'the listener never heard of the disconnect')
  assert.equal(owned.connected, false)
  const late = new Promise<string>((resolve) => owned.onDisconnect(resolve))
  assert.equal(await late, reasons[0]?.replace('first: ', ''))
  await owned.close(closeMs)
  assert.equal(reasons.length, 1)
  assert.match(reasons[0] ?? '', /^first: the browser (disconnected|process ended with .+)$/)
})

test('killing the browser while an action waits for its element ends the wait: lost before input, or unknown on the Playwright driver', async (t) => {
  const site = await servePages(t, { '/': FAR_AND_DISABLED })
  const owned = await launch(t)
  const page = await openPage(t, owned, site.url)
  assertOk(await goto(page, '/'))
  const clicking = timed(click(page, 'far', 10_000))
  await clickWaits()
  await crashBrowser(owned)
  const { value, ms } = await clicking
  const failure = failureOf(value)
  if (failure.class === 'session_lost') {
    assert.match(failure.message, /^Retest lost the page before it could click getByTestId\('far'\): /)
  } else {
    assert.equal(failure.class, 'outcome_unknown', failure.message)
    assert.match(failure.message, /^Retest lost the page after it began to click getByTestId\('far'\), so it cannot tell whether that took effect: /)
  }
  assert.ok(ms < 3000, `the loss should end the wait, took ${ms} ms`)
})

test('killing the browser after the press was sent leaves the outcome unknown', async (t) => {
  const site = await servePages(t, { '/': FREEZE_ON_PRESS })
  const owned = await launch(t)
  const page = await openPage(t, owned, site.url)
  assertOk(await goto(page, '/'))
  const clicking = click(page, 'freeze', 10_000)
  await awaitPosts(site, '/pressed', 1)
  await crashBrowser(owned)
  const failure = failureOf(await clicking)
  assert.equal(failure.class, 'outcome_unknown')
  assert.match(failure.message, /^Retest lost the page after it began to click getByTestId\('freeze'\), so it cannot tell/)
  assert.equal(site.posts('/pressed'), 1)
})

test('a click stopped before it pressed ends at once, sends nothing and says so', async (t) => {
  const site = await servePages(t, { '/': ENABLED_LATER })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  const stop = new AbortController()
  const clicking = timed(page.execute({ kind: 'click', locator: byTestId('far') }, 10_000, stop.signal))
  await clickWaits()
  stop.abort(interrupted)
  const { value, ms } = await clicking
  assert.deepEqual(failureOf(value), {
    class: 'interrupted',
    message: "The run was interrupted. Retest stopped before it could click getByTestId('far'), and sent nothing.",
    details: { inputSent: false },
  })
  assert.ok(ms < 1000)
  assertOk(await click(page, 'enable'))
  assertOk(await click(page, 'far'))
  await awaitPosts(site, '/clicked', 1)
  assert.equal((await observe(page, 'far')).count, 1)
  assert.equal(site.posts('/clicked'), 1)
})

test('a click stopped after its press was sent says the press was sent', async (t) => {
  const site = await servePages(t, { '/': BUSY_ON_PRESS })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  const stop = new AbortController()
  const clicking = page.execute({ kind: 'click', locator: byTestId('hold') }, 10_000, stop.signal)
  await awaitPosts(site, '/pressed', 1)
  const stoppedAt = performance.now()
  stop.abort(interrupted)
  const value = await clicking
  const ms = performance.now() - stoppedAt
  assert.deepEqual(failureOf(value), {
    class: 'interrupted',
    message: "The run was interrupted. Retest had already begun to click getByTestId('hold'). Input it sent is not taken back, so it may have taken effect.",
    details: { inputSent: true },
  })
  assert.ok(ms < 1500)
  const status = (await observe(page, 'status')).text
  assert.ok(status === 'pressed' || status === 'pressed released clicked', `the page shows ${status}`)
})

test('a command stopped before it starts sends nothing', async (t) => {
  const site = await servePages(t, { '/': ENABLED_LATER })
  const page = await openPage(t, browser(), site.url)
  const stop = new AbortController()
  stop.abort(interrupted)
  const failure = failureOf(await page.execute({ kind: 'goto', url: '/' }, 5000, stop.signal))
  assert.deepEqual([failure.class, failure.details], ['interrupted', { inputSent: false }])
  assert.equal(failure.message, `The run was interrupted. Retest stopped before it could open ${site.url}/, and sent nothing.`)
  assert.equal((await observe(page, 'enable')).count, 0)
  assertOk(await goto(page, '/'))
  assert.equal((await observe(page, 'enable')).count, 1)
})

test('closing within a budget too short to close gracefully still ends the browser within the close grace', async (t) => {
  const owned = await launch(t)
  const profile = await profileOf(owned.pid)
  const { ms } = await timed(owned.close(1))
  assert.ok(ms < 1 + closeGraceMs + 500)
  assert.equal(groupExists(owned.pid), false)
  assert.equal(existsSync(profile), false)
})

test('a page that cannot open within its budget fails as a setup failure, and the browser stays usable', async (t) => {
  const refused = await browser().newPage({}, 1).then(
    () => undefined,
    (error: unknown) => error,
  )
  assert.ok(refused instanceof BrowserError, String(refused))
  assert.equal(refused.failure.class, 'setup_failed')
  assert.match(refused.failure.message, /^Opening a new page took longer than 1 ms\.$/)
  const site = await servePages(t, { '/': '<!doctype html><p data-testid="text">Here</p>' })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  assert.equal((await observe(page, 'text')).text, 'Here')
})

test('once the browser is gone, commands fail at once, new pages are refused and cleanup still completes', async (t) => {
  const owned = await launch(t)
  const profile = await profileOf(owned.pid)
  const page = await openPage(t, owned)
  await crashBrowser(owned)
  await waitForGroupEnd(owned.pid)
  await within(new Promise((resolve) => owned.onDisconnect(resolve)), 5000, 'the browser never reported the disconnect')
  const { value, ms } = await timed(observe(page, 'anything').catch(() => undefined))
  assert.equal(value, undefined)
  assert.ok(ms < 500)
  const failure = failureOf(await page.execute({ kind: 'click', locator: { by: 'testId', value: 'anything' } }, 5000))
  assert.equal(failure.class, 'session_lost')
  const refused = await owned.newPage({}, setupMs).then(
    () => undefined,
    (error: unknown) => error,
  )
  assert.ok(refused instanceof BrowserError, String(refused))
  assert.equal(refused.failure.class, 'session_lost')
  await page.dispose(closeMs)
  await owned.close(closeMs)
  assert.equal(existsSync(profile), false)
})

test('a browser whose main process is killed from outside after its pages opened closes cleanly once its group is gone', async (t) => {
  const site = await servePages(t, { '/': '<!doctype html><p data-testid="text">Here</p>' })
  const owned = await launch(t)
  const profile = await profileOf(owned.pid)
  for (const page of [await openPage(t, owned, site.url), await openPage(t, owned, site.url)]) assertOk(await goto(page, '/'))
  killBrowserFromOutside(owned.pid, owned.pid)
  await owned.close(closeMs)
  assert.ok(owned.gone !== undefined)
  await within(owned.gone, 10_000, 'the browser never read as gone')
  assert.equal(groupExists(owned.pid), false)
  assert.deepEqual(await processesUsing(profile), [])
  assert.equal(existsSync(profile), false)
})

test('a press the page never confirms times out once, says it was sent, and is not sent again', async (t) => {
  const site = await servePages(t, { '/': FREEZE_ON_PRESS })
  const page = await browser().newPage({ baseUrl: site.url }, setupMs)
  t.after(() => page.dispose(closeMs))
  assertOk(await goto(page, '/'))
  const failure = failureOf(await click(page, 'freeze', 1000))
  assert.equal(failure.class, 'timeout')
  assert.deepEqual(failure.details, { inputSent: true })
  assert.match(failure.message, /did not confirm it within 1000 ms\. It may or may not have taken effect\.$/)
  const { ms } = await timed(page.dispose(3000))
  assert.ok(ms < 3000)
  assert.equal(site.posts('/pressed'), 1)
})

test('a page busy in a loop times out without input and can still be closed', async (t) => {
  const site = await servePages(t, { '/': BUSY_AFTER_LOAD })
  const page = await browser().newPage({ baseUrl: site.url }, setupMs)
  t.after(() => page.dispose(closeMs))
  assertOk(await goto(page, '/'))
  await awaitPosts(site, '/busy', 1)
  const read = failureOf(await page.execute({ kind: 'observe', locator: { by: 'testId', value: 'text' } }, 500))
  assert.equal(read.class, 'timeout')
  assert.equal(read.message, "The page did not answer within 500 ms while Retest tried to read getByTestId('text'). Run npx retest doctor to check this browser.")
  const press = failureOf(await click(page, 'text', 500))
  assert.deepEqual([press.class, press.details], ['timeout', { inputSent: false }])
  await assert.rejects(page.screenshot(300), (error) => error instanceof BrowserError && error.failure.class === 'timeout')
  await page.dispose(closeMs)
})

test('a page whose renderer crashes fails the command waiting on it at once, and later ones too', async (t) => {
  const site = await servePages(t, { '/': BUSY_AFTER_LOAD })
  const owned = await launch(t)
  const page = await openPage(t, owned, site.url)
  assertOk(await goto(page, '/'))
  await awaitPosts(site, '/busy', 1)
  const reading = timed(page.execute({ kind: 'observe', locator: { by: 'testId', value: 'text' } }, 10_000))
  const renderers = (await processesUsing(await profileOf(owned.pid)))
    .filter((line) => line.includes('--type=renderer'))
    .map((line) => Number(line.trim().split(/\s+/)[0]))
  assert.ok(renderers.length > 0)
  const crashOwnership = launchOwnership(owned.pid)
  assert.deepEqual(crashOwnership.capture(), [])
  for (const pid of renderers) {
    const renderer = crashOwnership.groupFor(pid)
    assert.ok(renderer !== undefined)
    assert.deepEqual(renderer.signal('SIGKILL'), [])
  }
  const { value, ms } = await reading
  assert.ok(ms < 5000)
  const read = failureOf(value)
  assert.equal(read.class, 'session_lost')
  assert.match(read.message, /the page crashed/)
  const later = await timed(click(page, 'text', 10_000))
  assert.ok(later.ms < 500)
  assert.equal(failureOf(later.value).class, 'session_lost')
  assert.equal(owned.connected, true)
})

test('disposing a page ends only that page, and is safe to repeat', async (t) => {
  const site = await servePages(t, { '/': '<!doctype html><p data-testid="text">Here</p>' })
  const first = await browser().newPage({ baseUrl: site.url }, setupMs)
  t.after(() => first.dispose(closeMs))
  const second = await openPage(t, browser(), site.url)
  assertOk(await goto(first, '/'))
  assertOk(await goto(second, '/'))
  const disposing = first.dispose(closeMs)
  assert.equal(first.dispose(closeMs), disposing)
  await disposing
  const failure = failureOf(await first.execute({ kind: 'observe', locator: { by: 'testId', value: 'text' } }, 1000))
  assert.equal(failure.class, 'session_lost')
  assert.match(failure.message, /the page was closed\.$/)
  await assert.rejects(first.screenshot(1000), (error) => {
    assert.ok(error instanceof BrowserError)
    assert.deepEqual(error.failure, {
      class: 'session_lost',
      message: 'Retest lost the page before it could take a screenshot: the page was closed.',
      details: { reason: 'the page was closed', lost: true },
    })
    return true
  })
  assert.equal((await observe(second, 'text')).text, 'Here')
})

test('each page starts with empty storage and cookies', async (t) => {
  const site = await servePages(t, { '/': STORAGE })
  const first = await openPage(t, browser(), site.url)
  assertOk(await goto(first, '/'))
  assertOk(await goto(first, '/'))
  await observeUntil(first, 'before', (seen) => seen.text === 'stored visit=1')
  const second = await openPage(t, browser(), site.url)
  assertOk(await goto(second, '/'))
  assert.equal((await observe(second, 'before')).text, 'nothing no cookie')
})

// --- Browser storage state capture and restore ---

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
const updateCheck: Purpose = { method: 'GET', path: '/service-worker.js', serviceWorker: 'script', fetchDest: 'serviceworker', fetchMode: 'same-origin' }
const quietMs = 1500
const updateCheckMs = 10_000

async function receivedWithin(app: TaskApp, since: number, arrived: (request: ReceivedRequest) => boolean, timeoutMs: number): Promise<boolean> {
  const end = performance.now() + timeoutMs
  for (;;) {
    if (app.received().slice(since).some(arrived)) return true
    if (performance.now() > end) return false
    await delay(25)
  }
}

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
  stateCase.assertOutcome(t, saved, {
    session: { name: SESSION_COOKIE, value: '<token>', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' },
    rememberSameSite: 'Strict',
  })
  const inADay = Date.now() / 1000 + 86_400
  assert.ok(remember !== undefined && Math.abs(remember.expires - inADay) < 60)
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
  assert.equal(accounts.requests(), accountsRequests)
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
  const checked = await receivedWithin(site, registered, (request) => isDeepStrictEqual(purpose(request), updateCheck), updateCheckMs)
  t.diagnostic(checked ? 'Chrome checked the worker script for an update before the capture' : `Chrome sent no update check of the worker script within ${updateCheckMs} ms`)
  const seen = site.received().length
  const requests = site.requests()
  const state = await page.captureState(setupMs)
  assert.deepEqual(state.origins, [{ origin: site.url, localStorage: [{ name: WORKER_ANSWERS_KEY, value: '1' }] }])
  assert.equal(site.requests(), requests)
  await delay(quietMs)
  assert.deepEqual(site.received().slice(seen).map(purpose), [])
  for (const request of site.received().slice(registered, seen)) {
    assert.deepEqual(purpose(request), updateCheck)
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

// --- Browser secrets ---

function fillSecret(page: OwnedPage, target: Target, typed: string, timeoutMs = 2000, signal?: AbortSignal): Promise<CommandResult> {
  const locator = typeof target === 'string' ? byTestId(target) : target
  return sendAction(page, { kind: 'fill', locator, value: typed, secret: secretName }, timeoutMs, signal === undefined ? {} : { signal })
}

function hidden(result: CommandResult): Failure {
  const failure = failureOf(result)
  assert.ok(!JSON.stringify(failure).includes(secretValue), `the failure shows the secret: ${JSON.stringify(failure)}`)
  return failure
}

async function customSecretPage(t: TestContext, body: string): Promise<OwnedPage> {
  const site = await servePages(t, { '/': `<!doctype html><meta charset="utf-8"><body>${body}</body>` })
  const page = await openPage(t, launchedSecrets(), site.url)
  assertOk(await goto(page, '/'))
  return page
}

test('a secret is typed like any value, and the sign-in it completes succeeds', async (t) => {
  const app = await openApp(t)
  const page = await openPage(t, launchedSecrets(), app.url)
  assertOk(await goto(page, '/login'))
  assertOk(await fill(page, byLabel('User name'), 'alice'))
  assert.deepEqual(await fillSecret(page, byLabel('Password'), TASK_APP_PASSWORD), { ok: true, kind: 'fill', masks: true, page: { url: `${app.url}/login`, title: 'Sign in' } })
  assertOk(await click(page, 'sign-in'))
  await observeUntil(page, 'account', (seen) => seen.text === 'Signed in as alice')
})

test('a secret with a line break is refused for an input by the name of the secret, never by its value', async (t) => {
  const page = await customSecretPage(t, '<input type="password" data-testid="field">')
  const failure = hidden(await fillSecret(page, 'field', `${secretValue}\nsecond line`))
  assert.equal(failure.class, 'unsupported')
  assert.equal(
    failure.message,
    `Could not fill getByTestId('field') with {{password}}, which has a line break: it is <input type="password">, which holds one line. Use a textarea for text with \\n or \\r.`,
  )
})

test('failures to find or ready a field for a secret never show the value', async (t) => {
  const page = await customSecretPage(t, '<input data-testid="locked" disabled><input data-testid="first"><input data-testid="first">')
  assert.equal(hidden(await fillSecret(page, 'missing', secretValue, 300)).class, 'not_found')
  assert.equal(hidden(await fillSecret(page, 'locked', secretValue, 300)).class, 'not_actionable')
  assert.equal(hidden(await fillSecret(page, 'first', secretValue, 300)).class, 'ambiguous')
})

test('a secret fill that is stopped names the secret by its label', async (t) => {
  const page = await customSecretPage(t, '<input data-testid="later" disabled>')
  const stop = new AbortController()
  setTimeout(() => stop.abort({ class: 'timeout', message: 'The test ran out of time.' }), 100)
  const failure = hidden(await fillSecret(page, 'later', secretValue, 5000, stop.signal))
  assert.equal(failure.class, 'timeout')
  assert.equal(failure.message, "The test ran out of time. Retest stopped before it could fill getByTestId('later') with {{password}}, and sent nothing.")
})

test('a dialog that opens while a secret is typed names the secret by its label', async (t) => {
  const page = await customSecretPage(
    t,
    `<input data-testid="field"><script>
      document.querySelector('[data-testid="field"]').addEventListener('input', () => alert('Typed'))
    </script>`,
  )
  const failure = hidden(await fillSecret(page, 'field', secretValue, 5000))
  secretsCase.assertOutcome(t, { class: failure.class, message: failure.message }, {
    class: 'not_actionable',
    message: "Refused: R8 nothing-unasked\nThe page opened an alert dialog while Retest tried to fill getByTestId('field') with {{password}}. Retest dismissed it.\nTo answer it, wrap the action in page.dialog().",
  })
})

function fillBound(page: OwnedPage, allowedOrigins: readonly string[], timeoutMs = 2000): Promise<CommandResult> {
  return sendAction(page, { kind: 'fill', locator: byTestId('field'), value: secretValue, secret: secretName, allowedOrigins }, timeoutMs)
}

async function postsWithin(site: Pages, path: string, count: number, timeoutMs = 5000): Promise<number> {
  const end = performance.now() + timeoutMs
  while (site.posts(path) < count && performance.now() <= end) await delay(10)
  return site.posts(path)
}

const reportsTyping = `<script>
  document.querySelector('[data-testid="field"]').addEventListener('input', () => fetch('/typed', { method: 'POST' }))
</script>`

test('a page that sets off for another origin as the field takes focus is kept where it is, and the secret is never typed', async (t) => {
  const elsewhere = await servePages(t, { '/': `<!doctype html><input data-testid="field" autofocus>${reportsTyping}` })
  const site = await servePages(t, {
    '/': `<!doctype html><input data-testid="field">${reportsTyping}<script>
      document.querySelector('[data-testid="field"]').addEventListener('focus', () => { location.href = ${JSON.stringify(`${elsewhere.url}/`)} })
      navigation.addEventListener('navigateerror', () => fetch('/cancelled', { method: 'POST' }))
    </script>`,
  })
  const page = await openPage(t, launchedSecrets(), site.url)
  const visited: string[] = []
  page.onNavigation((navigation) => void visited.push(navigation.url))
  assertOk(await goto(page, '/'))
  const filling = await fillBound(page, [site.url])
  await t.test('the refusal names the attempted origin', () => {
    const failure = hidden(filling)
    assert.deepEqual(failure, {
      class: 'not_actionable',
      message: `Refused: R1 secret-stays-out\nCould not fill getByTestId('field') with {{password}}: the page started to open ${elsewhere.url} before Retest typed. Retest kept the page where it was and did not type {{password}}.\nWait for the page to finish opening the next address, then fill the field there.`,
      details: { origin: elsewhere.url, leaving: true, rule: 'R1' },
    })
  })
  await t.test('the page hears that its navigation was cancelled', async (each) => {
    secretsCase.assertOutcome(each, await postsWithin(site, '/cancelled', 1), 1)
  })
  await t.test('the field is empty, the page never left, and no origin received typing', async (checks) => {
    await checks.test('the field is empty', async () => {
      assert.equal((await observe(page, 'field')).value, '')
    })
    await checks.test('the page never left', () => {
      assert.deepEqual(visited, [`${site.url}/`])
    })
    await checks.test('no origin received typing', () => {
      assert.deepEqual([site.posts('/typed'), elsewhere.posts('/typed')], [0, 0])
    })
  })
})

test('a page already on another origin is refused by the page itself, whatever the parent last saw', async (t) => {
  const site = await servePages(t, { '/': `<!doctype html><input data-testid="field">${reportsTyping}` })
  const page = await openPage(t, launchedSecrets(), site.url)
  assertOk(await goto(page, '/'))
  const allowed = 'https://app.example'
  const failure = hidden(await fillBound(page, [allowed, allowed]))
  assert.deepEqual(failure, {
    class: 'not_actionable',
    message: `Refused: R1 secret-stays-out\nCould not fill getByTestId('field') with {{password}}: the page is on ${site.url}, and {{password}} may be typed only on ${allowed}. Retest did not type it.\nAdd ${site.url} to secretOrigins.password in the config if the secret belongs there.`,
    details: { origin: site.url, rule: 'R1' },
  })
  assert.equal((await observe(page, 'field')).value, '')
  assert.equal(site.posts('/typed'), 0)
})

test('a fill bound to its origin still lets the page move within the document, and leave once the text has arrived', async (t) => {
  const site = await servePages(t, {
    '/': `<!doctype html><input data-testid="field">${reportsTyping}<script>
      const field = document.querySelector('[data-testid="field"]')
      field.addEventListener('focus', () => history.pushState(null, '', '/focused'))
      field.addEventListener('input', () => { location.href = '/done' })
    </script>`,
    '/done': '<!doctype html><p data-testid="done">Done</p>',
  })
  const page = await openPage(t, launchedSecrets(), site.url)
  assertOk(await goto(page, '/'))
  const filled = await fillBound(page, [site.url])
  await t.test('the fill names the document it typed on', () => {
    assert.deepEqual(filled, { ok: true, kind: 'fill', masks: false, page: { url: `${site.url}/focused` } })
  })
  await t.test('the page leaves after receiving the text once', async (checks) => {
    await checks.test('the next document arrives', async () => {
      await observeUntil(page, 'done', (seen) => seen.text === 'Done')
    })
    await checks.test('the text reached one request', (each) => {
      const posts = site.posts('/typed')
      const racing = engineUnderTest().name === 'webkit' && posts <= 1
      const observed: number | string = racing ? 'no request or one' : posts
      secretsCase.assertOutcome(each, observed, 1)
    })
  })
})

function leavingOnLoad(destination: string): string {
  return `<!doctype html><input data-testid="field">${reportsTyping}<script>
    addEventListener('load', () => { location.href = ${JSON.stringify(destination)} })
  </script>`
}

const autofocused = `<!doctype html><input data-testid="field" autofocus>${reportsTyping}`

test('a fill that begins while the page is opening another document waits for that document, whose origin decides', async (t) => {
  const elsewhere = await servePages(t, { '/': autofocused }, { hold: () => delay(500) })
  const site = await servePages(t, { '/': leavingOnLoad(`${elsewhere.url}/`) })
  const page = await openPage(t, launchedSecrets(), site.url)
  assertOk(await goto(page, '/'))
  const failure = hidden(await fillBound(page, [site.url], 5000))
  assert.deepEqual(failure, {
    class: 'not_actionable',
    message: `Refused: R1 secret-stays-out\nCould not fill getByTestId('field') with {{password}}: the page is on ${elsewhere.url}, and {{password}} may be typed only on ${site.url}. Retest did not type it.\nAdd ${elsewhere.url} to secretOrigins.password in the config if the secret belongs there.`,
    details: { origin: elsewhere.url, rule: 'R1' },
  })
  assert.equal((await observe(page, 'field')).value, '')
  assert.deepEqual([site.posts('/typed'), elsewhere.posts('/typed')], [0, 0])
})

test('a fill waiting for a document that never arrives fails when its time runs out, naming the address, and types nothing', async (t) => {
  const elsewhere = await servePages(t, { '/': autofocused }, { hold: () => new Promise(() => {}) })
  const site = await servePages(t, { '/': leavingOnLoad(`${elsewhere.url}/`) })
  const page = await openPage(t, launchedSecrets(), site.url)
  assertOk(await goto(page, '/'))
  const failure = hidden(await fillBound(page, [site.url], 1000))
  assert.deepEqual(failure, {
    class: 'not_actionable',
    message: `Could not fill getByTestId('field') within 1000 ms: the page was still opening ${elsewhere.url}/, and Retest does not fill in a document about to be replaced.`,
    details: { check: 'navigation', url: `${elsewhere.url}/`, waitedMs: 1000 },
  })
  assert.deepEqual([site.posts('/typed'), elsewhere.posts('/typed')], [0, 0])
})
