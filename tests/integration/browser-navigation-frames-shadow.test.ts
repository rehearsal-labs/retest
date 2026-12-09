import type { TestContext } from 'node:test'
import type { TaskApp } from '../fixtures/task-app/server.ts'
import type { ElementIdentity, OwnedBrowser, OwnedPage, PageNavigation } from '../../src/driver/contract.ts'
import type { CommandResult, Observation } from '../../src/protocol/commands.ts'
import type { FrameRecipe, LocatorRecipe } from '../../src/protocol/locator.ts'
import type { DeclaredValue } from './engine-expectations.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { EDIT_HEADING, RELEASE_PATH, TELL_PATH } from '../fixtures/task-app/leaving-page.ts'
import { startTaskApp } from '../fixtures/task-app/server.ts'
import { BrowserError } from '../../src/driver/browser-error.ts'
import { titleReadLimit } from '../../src/protocol/page-facts.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import {
  assertOk,
  awaitFirstLook,
  byLabel,
  byRole,
  byTestId,
  byText,
  check,
  click,
  failureOf,
  fill,
  goto,
  observe,
  observeUntil,
  openApp,
  openPage,
  press,
  scratchFolder,
  scroll,
  select,
  servePages,
  sharedBrowser,
  timed,
  within,
} from './browser-harness.ts'
import { engineExpectations } from './engine-expectations.ts'
import { engineUnderTest } from './engines.ts'

// Browser navigation, titles & history, leaving-page waiting guarantees, same-origin & cross-origin frames,
// and open/closed shadow DOM locators and actions — all sharing one browser instance.

const browser = sharedBrowser()
const navigationCase = engineExpectations('browser-navigation')
const shadowCase = engineExpectations('browser-shadow-dom')

// --- Navigation, titles and history ---

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

async function lastLook(page: OwnedPage, target: string, expected: (observation: Observation) => boolean, timeoutMs = 5000): Promise<Observation> {
  const end = performance.now() + timeoutMs
  for (;;) {
    const observation = await observe(page, target)
    if (expected(observation) || performance.now() > end) return observation
    await delay(25)
  }
}

test('goto resolves against the base URL and answers with origin and path only', async (t) => {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url)
  assert.deepEqual(await goto(page, '/?token=secret#top'), { ok: true, kind: 'goto', url: `${app.url}/`, page: { url: `${app.url}/`, title: 'Tasks' } })
})

test('goto accepts a full URL without a base URL', async (t) => {
  const app = await openApp(t)
  const page = await openPage(t, browser())
  assert.deepEqual(await goto(page, `${app.url}/`), { ok: true, kind: 'goto', url: `${app.url}/`, page: { url: `${app.url}/`, title: 'Tasks' } })
})

test('main frame navigations are reported as origin and path, including one a click caused', async (t) => {
  const site = await servePages(t, {
    '/': '<!doctype html><a data-testid="next" href="/next?page=2#part">Next</a>',
    '/next?page=2': '<!doctype html><p data-testid="here">Next page</p>',
  })
  const page = await openPage(t, browser(), site.url)
  const seen: string[] = []
  page.onNavigation((navigation) => seen.push(navigation.url))
  assertOk(await goto(page, '/'))
  assertOk(await click(page, 'next'))
  await observeUntil(page, 'here', (observation) => observation.count === 1)
  assert.deepEqual(seen, [`${site.url}/`, `${site.url}/next`])
})

test('a path change within the document is reported, and a fragment change is not', async (t) => {
  const site = await servePages(t, {
    '/': `<!doctype html><button data-testid="route">Route</button><button data-testid="hash">Hash</button>
    <button data-testid="done">Done</button><script>
      document.querySelector('[data-testid="route"]').addEventListener('click', () => history.pushState({}, '', '/tasks?page=2'))
      document.querySelector('[data-testid="hash"]').addEventListener('click', () => { location.hash = 'details' })
      document.querySelector('[data-testid="done"]').addEventListener('click', () => history.pushState({}, '', '/done'))
    </script>`,
  })
  const page = await openPage(t, browser(), site.url)
  const seen: string[] = []
  const stop = page.onNavigation((navigation) => seen.push(navigation.url))
  assertOk(await goto(page, '/'))
  assertOk(await click(page, 'hash'))
  assertOk(await click(page, 'route'))
  assertOk(await click(page, 'hash'))
  assertOk(await click(page, 'done'))
  await observeUntil(page, 'route', () => seen.includes(`${site.url}/done`))
  assert.deepEqual(seen, [`${site.url}/`, `${site.url}/tasks`, `${site.url}/done`])
  stop()
  assertOk(await goto(page, '/'))
  assert.equal(seen.length, 3, 'a removed listener hears nothing')
})

test('a page that sends the browser elsewhere before it loads counts as loaded once the page it sent the browser to loads', async (t) => {
  const site = await servePages(t, {
    '/start': '<!doctype html><script>location.replace("/middle")</script><img src="/hang">',
    '/middle': '<!doctype html><script>location.replace("/final")</script><img src="/hang">',
    '/final': '<!doctype html><p data-testid="here">Final</p>',
  })
  const page = await openPage(t, browser(), site.url)
  const { value, ms } = await timed(goto(page, '/start', defaultTimeouts.navigation))
  assert.deepEqual(value, { ok: true, kind: 'goto', url: `${site.url}/final`, page: { url: `${site.url}/final` } })
  assert.ok(ms < 2000, `took ${ms} ms`)
  assert.equal((await observe(page, 'here')).text, 'Final')
})

test('goto to a fragment of the current document is complete at once', async (t) => {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url)
  assertOk(await goto(page, '/'))
  const { value, ms } = await timed(goto(page, '/#details'))
  assert.deepEqual(value, { ok: true, kind: 'goto', url: `${app.url}/`, page: { url: `${app.url}/`, title: 'Tasks' } })
  assert.ok(ms < 1000, `took ${ms} ms`)
})

test('a page that never finishes loading times out and names the address without its query', async (t) => {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url)
  const { value, ms } = await timed(goto(page, '/hang?session=secret', 700))
  const failure = failureOf(value)
  assert.equal(failure.class, 'timeout')
  assert.equal(failure.message, `${app.url}/hang did not finish loading within 700 ms.`)
  assert.ok(ms >= 690 && ms < 2000, `took ${ms} ms`)
})

async function refusedConnection(t: TestContext) {
  const closed = await startTaskApp()
  await closed.close()
  const page = await openPage(t, browser())
  return { closed, failure: failureOf(await goto(page, `${closed.url}/?token=secret`)) }
}

test('an address nobody answers fails with the browser navigation error', async (t) => {
  const { closed, failure } = await refusedConnection(t)
  assert.equal(failure.class, 'not_actionable')
  navigationCase.assertOutcome(t, failure.message, `Could not open ${closed.url}/: net::ERR_CONNECTION_REFUSED.`, { origin: closed.url })
})

test("an address nobody answers names the address without its query and the browser's error in its details", async (t) => {
  const { closed, failure } = await refusedConnection(t)
  assert.equal(failure.class, 'not_actionable')
  navigationCase.assertOutcome(t, failure.details ?? null, { url: `${closed.url}/`, errorText: 'net::ERR_CONNECTION_REFUSED' }, { origin: closed.url })
})

test('an app address nobody answers says to start the app there, or to set start', async (t) => {
  const closed = await startTaskApp()
  await closed.close()
  const page = await openPage(t, browser(), closed.url)
  const failure = failureOf(await goto(page, '/tasks'))
  assert.equal(failure.message.split('\n')[1], `Nothing answers at ${closed.url}. Start the app there, or set start in retest.config.ts so Retest starts it. See docs/start.md#starting-the-app-server.`)
})

test('the error page of a failed navigation can be captured at once', async (t) => {
  const closed = await startTaskApp()
  await closed.close()
  const page = await openPage(t, browser())
  failureOf(await goto(page, `${closed.url}/`))
  const png = await page.screenshot(defaultTimeouts.action)
  assert.deepEqual([...png.subarray(0, 8)], PNG_SIGNATURE)
})

test('a relative address without a base URL is a usage failure', async (t) => {
  const page = await openPage(t, browser())
  const failure = failureOf(await goto(page, '/tasks'))
  assert.equal(failure.class, 'usage')
  assert.equal(failure.message, 'goto("/tasks") needs a full URL, because no base URL was given.')
})

test('an invalid base URL is a usage failure that names it', async (t) => {
  const page = await openPage(t, browser(), 'not a url')
  const failure = failureOf(await goto(page, '/tasks'))
  assert.equal(failure.class, 'usage')
  assert.equal(failure.message, 'The base URL "not a url" is not a valid URL.')
})

test('addresses other than http and https are refused before anything loads', async (t) => {
  const page = await openPage(t, browser())
  for (const url of ['data:text/html,<p>hi</p>', 'javascript:alert(1)', 'file:///etc/hosts']) {
    const failure = failureOf(await goto(page, url))
    assert.equal(failure.class, 'unsupported', url)
    assert.match(failure.message, /^goto\(\) to a [a-z]+: address is not in Retest: goto opens http and https addresses\. Raw Playwright access has goto\(\) to a [a-z]+: address: give the test \{ raw: true \} and call page\.raw\(\)\.$/)
  }
})

test('a page that opens a dialog while loading fails its goto at once, naming the dialog, rather than as slow', async (t) => {
  const site = await servePages(t, { '/': '<!doctype html><p>Before</p><script>confirm("Leave?")</script><p>After</p>' })
  const page = await openPage(t, browser(), site.url)
  const { value, ms } = await timed(goto(page, '/', 5000))
  assert.ok(ms < 1500, `waiting for a load the dialog holds should end at once, took ${ms} ms of 5000`)
  const failure = failureOf(value)
  const observed = { class: failure.class, message: failure.message, details: failure.details ?? null }
  navigationCase.assertOutcome(t, observed, {
    class: 'not_actionable',
    message: `Refused: R8 nothing-unasked\nThe page opened a confirm dialog while Retest tried to open ${site.url}/. Retest dismissed it.\nTo answer it, wrap the action in page.dialog().`,
    details: { dialog: 'confirm', dialogMessage: 'Leave?', answered: 'dismissed', command: `open ${site.url}/`, inputSent: true, rule: 'R8' },
  }, { origin: site.url })
})

test('a screenshot is a PNG of the page', async (t) => {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url)
  assertOk(await goto(page, '/'))
  const png = await page.screenshot(defaultTimeouts.action)
  assert.deepEqual([...png.subarray(0, 8)], PNG_SIGNATURE)
  assert.ok(png.length > 1000, `${png.length} bytes`)
})

type Told = { path: string; cause: string; title: string | undefined }

function recordNavigations(page: OwnedPage): { told: () => Promise<Told[]>; count: () => number } {
  const seen: PageNavigation[] = []
  page.onNavigation((navigation) => void seen.push(navigation))
  const told = () => Promise.all(seen.map(async ({ url, cause, title }) => ({ path: new URL(url).pathname, cause, title: await title })))
  return { told, count: () => seen.length }
}

async function titlesPage(t: TestContext) {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url)
  return { app, page, ...recordNavigations(page) }
}

test("a server page's title is read when its content has loaded, and the goto that opened it names it and says so", async (t) => {
  const { app, page, told } = await titlesPage(t)
  const started = performance.now()
  assert.deepEqual(await goto(page, '/titles?token=1'), { ok: true, kind: 'goto', url: `${app.url}/titles`, page: { url: `${app.url}/titles`, title: 'Titles' } })
  assert.deepEqual(await told(), [{ path: '/titles', cause: 'goto', title: 'Titles' }])
  assert.ok(performance.now() - started < 900)
  assert.equal(page.url, `${app.url}/titles`)
})

test('a redirect chain gives each document its own title, and a redirect the page makes on its own is its own', async (t) => {
  const { page, told } = await titlesPage(t)
  assertOk(await goto(page, '/titles/chain'))
  await observeUntil(page, 'arrived', (seen) => seen.count === 1)
  assert.deepEqual(await told(), [
    { path: '/titles/redirect', cause: 'goto', title: 'Redirecting' },
    { path: '/titles/next', cause: 'page', title: 'Next' },
  ])
})

test('a link clicked, Enter in a form and a new path set by a click listener are each the action that caused them', async (t) => {
  const { page, told } = await titlesPage(t)
  assertOk(await goto(page, '/titles'))
  assertOk(await click(page, 'next'))
  await observeUntil(page, 'arrived', (seen) => seen.count === 1)
  assertOk(await goto(page, '/titles'))
  assertOk(await fill(page, 'query', 'release'))
  assertOk(await press(page, 'query', 'Enter'))
  await observeUntil(page, 'arrived', (seen) => seen.count === 1)
  assertOk(await goto(page, '/titles'))
  assertOk(await click(page, 'push'))
  await observeUntil(page, 'push', () => page.url?.endsWith('/titles/pushed') === true)
  assert.deepEqual(await told(), [
    { path: '/titles', cause: 'goto', title: 'Titles' },
    { path: '/titles/next', cause: 'action', title: 'Next' },
    { path: '/titles', cause: 'goto', title: 'Titles' },
    { path: '/titles/next', cause: 'action', title: 'Next' },
    { path: '/titles', cause: 'goto', title: 'Titles' },
    { path: '/titles/pushed', cause: 'action', title: 'Pushed' },
  ])
})

test('a title the page writes after it loads is no navigation, and the next look reads it', async (t) => {
  const { app, page, count } = await titlesPage(t)
  assertOk(await goto(page, '/titles'))
  assertOk(await click(page, 'retitle'))
  const end = performance.now() + defaultTimeouts.assertion
  for (;;) {
    const result = await page.execute({ kind: 'observe', locator: { by: 'testId', value: 'next' } }, defaultTimeouts.action)
    assert.ok(result.ok && result.kind === 'observe')
    if (result.page?.title === 'Retitled') {
      assert.deepEqual(result.page, { url: `${app.url}/titles`, title: 'Retitled' })
      break
    }
    assert.ok(performance.now() < end, 'the new title never showed')
  }
  assert.equal(count(), 1)
})

const echo = (title: string) => `/titles/echo?title=${encodeURIComponent(title)}`

test('a title reaches the parent as the page has it, a C1 control character and all', async (t) => {
  const { app, page, told } = await titlesPage(t)
  const raw = await goto(page, echo('\u009bBell\t tab \u001b[2J '))
  await t.test('the goto hands over the title', (each) => {
    navigationCase.assertOutcome(each, raw, { ok: true, kind: 'goto', url: `${app.url}/titles/echo`, page: { url: `${app.url}/titles/echo`, title: '\u009bBell tab [2J' } }, { origin: app.url })
  })
  await t.test('the navigation hands over the title', async (each) => {
    navigationCase.assertOutcome(each, (await told()).map(({ title }) => title ?? null), ['\u009bBell tab [2J'])
  })
})

test('a title of nothing but spaces is none, in the goto and in the navigation it tells', async (t) => {
  const { app, page, told } = await titlesPage(t)
  assert.deepEqual(await goto(page, echo('   ')), { ok: true, kind: 'goto', url: `${app.url}/titles/echo`, page: { url: `${app.url}/titles/echo` } })
  assert.deepEqual((await told()).map(({ title }) => title), [undefined])
})

test('a long title, a surrogate pair at the cut among them, reaches the parent as the page has it, in the navigations it tells and in readPage', async (t) => {
  const { app, page, told } = await titlesPage(t)
  const longer = `${'a'.repeat(299)}😀tail`
  assertOk(await goto(page, echo(longer)))
  const longest = `${'b'.repeat(4095)}😀tail`
  assertOk(await goto(page, echo(longest)))
  assert.deepEqual((await told()).map(({ title }) => title), [longer, longest])
  const reading = await page.readPage([{ text: 'Titled', ignoreCase: false }], defaultTimeouts.action)
  assert.deepEqual(reading, { url: `${app.url}/titles/echo`, title: longest, navigating: false, found: [true] })
})

test(`a title a script makes longer than ${titleReadLimit} code units reaches the parent cut there, and no longer`, async (t) => {
  const site = await servePages(t, { '/': `<!doctype html><title>Short</title><body><script>document.title = 'x'.repeat(${titleReadLimit + 100})</script></body>` })
  const page = await openPage(t, browser(), site.url)
  const opened = await goto(page, '/')
  assert.ok(opened.ok && opened.kind === 'goto')
  assert.equal(opened.page?.title, 'x'.repeat(titleReadLimit))
  assert.equal((await page.readPage([], defaultTimeouts.action)).title, 'x'.repeat(titleReadLimit))
})

test('a navigation names the token of the command that started it, and says whether it opened a document', async (t) => {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url)
  const seen: PageNavigation[] = []
  page.onNavigation((navigation) => void seen.push(navigation))
  assertOk(await page.execute({ kind: 'goto', url: '/titles' }, defaultTimeouts.navigation, undefined, 1))
  assertOk(await page.execute({ kind: 'click', locator: { by: 'testId', value: 'next' } }, defaultTimeouts.action, undefined, 2))
  await observeUntil(page, 'arrived', (look) => look.count === 1)
  assertOk(await page.execute({ kind: 'goto', url: '/titles' }, defaultTimeouts.navigation, undefined, 3))
  assertOk(await page.execute({ kind: 'click', locator: { by: 'testId', value: 'push' } }, defaultTimeouts.action, undefined, 4))
  await observeUntil(page, 'push', () => page.url?.endsWith('/titles/pushed') === true)
  assert.deepEqual(
    seen.map(({ url, cause, document, commandToken }) => [new URL(url).pathname, cause, document, commandToken]),
    [
      ['/titles', 'goto', 'new', 1],
      ['/titles/next', 'action', 'new', 2],
      ['/titles', 'goto', 'new', 3],
      ['/titles/pushed', 'action', 'same', 4],
    ],
  )
})

test('a document replaced while it parses, or by a refresh as it loads, never takes the title of the one that replaced it', async (t) => {
  const site = await servePages(t, {
    '/parse-leave': '<!doctype html><title>Leaving</title><script>location.replace("/after")</script><p>Leaving</p>',
    '/refresh': '<!doctype html><title>Refreshing</title><meta http-equiv="refresh" content="0;url=/after"><p>Refreshing</p>',
    '/after': '<!doctype html><title>After</title><p data-testid="after">After</p>',
  })
  const page = await openPage(t, browser(), site.url)
  const { told } = recordNavigations(page)
  for (const path of ['/parse-leave', '/refresh']) {
    assertOk(await goto(page, path))
    await observeUntil(page, 'after', (seen) => seen.count === 1)
  }
  const titles = await told()
  assert.deepEqual(titles.map(({ path, cause }) => `${path} ${cause}`), ['/parse-leave goto', '/after page', '/refresh goto', '/after page'])
  const [leaving, afterLeaving, refreshing, afterRefresh] = titles
  assert.ok(leaving?.title === undefined || leaving.title === 'Leaving', JSON.stringify(leaving))
  assert.ok(refreshing?.title === undefined || refreshing.title === 'Refreshing', JSON.stringify(refreshing))
  assert.equal(afterLeaving?.title, 'After')
  assert.equal(afterRefresh?.title, 'After')
})

test("a select whose change listener opens another page passes, and the navigation is the select's", async (t) => {
  const site = await servePages(t, {
    '/': `<!doctype html><title>Pick</title><select data-testid="plan"><option>Free</option><option>Team</option></select><script>
      document.querySelector('[data-testid="plan"]').addEventListener('change', (event) => { location.href = '/chosen?plan=' + event.target.value })
    </script>`,
    '/chosen?plan=Team': '<!doctype html><title>Chosen</title><p data-testid="chosen">Chosen</p>',
  })
  const page = await openPage(t, browser(), site.url)
  const { told } = recordNavigations(page)
  assertOk(await goto(page, '/'))
  assert.deepEqual(await select(page, 'plan', 'Team'), { ok: true, kind: 'select', changed: true, page: { url: `${site.url}/`, title: 'Pick' } })
  await observeUntil(page, 'chosen', (seen) => seen.count === 1)
  assert.deepEqual(await told(), [
    { path: '/', cause: 'goto', title: 'Pick' },
    { path: '/chosen', cause: 'action', title: 'Chosen' },
  ])
})

const countryPage = `<!doctype html><title>Pick</title><select data-testid="country"><option>Choose</option><option>Canada</option><option>Chile</option></select><script>
  const select = document.querySelector('[data-testid="country"]')
  select.addEventListener('change', () => { location.href = '/next?country=' + select.value })
</script>`

const leftAfterOneKey = {
  class: 'not_actionable',
  message: `Could not select 'Chile' in getByTestId('country'): the page began to open another document after Retest typed 1 of the 2 keys that choose it, and the select held "Canada" as the last of them arrived. Retest typed no more.`,
  details: { check: 'selection', inputSent: true },
}

test('a select whose first key opens another page types no more, and never into the select of the same test id the next page holds', async (t) => {
  const site = await servePages(t, {
    '/': countryPage,
    '/next?country=Canada': `<!doctype html><title>Next</title><select data-testid="country"><option>Choose</option><option>Haiti</option><option>Honduras</option></select><p data-testid="heard">nothing</p><script>
      const select = document.querySelector('[data-testid="country"]')
      select.addEventListener('change', () => { document.querySelector('[data-testid="heard"]').textContent = select.value })
    </script>`,
  })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  assert.deepEqual(failureOf(await select(page, 'country', 'Chile')), leftAfterOneKey)
  await observeUntil(page, 'heard', (seen) => seen.count === 1)
  assert.equal((await observe(page, 'heard')).text, 'nothing')
  assert.equal((await observe(page, 'country')).value, 'Choose')
})

test('a select whose first key opens a page with no select fails at once, saying its key went, and never waits for the select there', async (t) => {
  const site = await servePages(t, {
    '/': countryPage,
    '/next?country=Canada': '<!doctype html><title>Next</title><p data-testid="next">Next</p>',
  })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  const { value, ms } = await timed(select(page, 'country', 'Chile', 5000))
  assert.deepEqual(failureOf(value), leftAfterOneKey)
  assert.ok(ms < 2500, `stopped once the page set off, after ${ms} ms of a 5000 ms budget`)
  await observeUntil(page, 'next', (seen) => seen.count === 1)
})

async function serveFlips(t: TestContext): Promise<string> {
  const loads = new Map<string, number>()
  const server = createServer((request, response) => {
    const path = request.url ?? '/'
    const count = (loads.get(path) ?? 0) + 1
    loads.set(path, count)
    if (path.startsWith('/flip') && count > 1) {
      response.writeHead(204, { 'cache-control': 'no-store' })
      response.end()
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(`<!doctype html><title>Page</title><p data-testid="here">${path}</p>`)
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

function gaveUp(url: string, verb: string, stayed: string) {
  return {
    class: 'not_actionable',
    message: `Could not ${verb} ${url}/flip: the browser sent the request and gave the navigation up without opening a document, as it does for a response with no content or a download. The page stayed on ${url}${stayed}.`,
    details: { url: `${url}/flip`, inputSent: true },
  }
}

test('reload onto a response with no content fails at once, naming the navigation the browser gave up, with the request sent', async (t) => {
  const url = await serveFlips(t)
  const page = await openPage(t, browser(), url)
  assertOk(await goto(page, '/flip?for=reload'))
  const reloaded = await timed(page.execute({ kind: 'reload' }, 5000))
  assert.deepEqual(failureOf(reloaded.value), gaveUp(url, 'reload', '/flip'))
  assert.ok(reloaded.ms < 2500)
  assert.equal((await observe(page, 'here')).text, '/flip?for=reload')
})

test('goBack onto a response with no content fails at once, naming the navigation the browser gave up, and the history stays at the page that stayed', async (t) => {
  const url = await serveFlips(t)
  const page = await openPage(t, browser(), url)
  assertOk(await goto(page, '/flip?for=back'))
  assertOk(await goto(page, '/other'))
  const back = await timed(page.execute({ kind: 'goBack' }, 5000))
  assert.deepEqual(failureOf(back.value), gaveUp(url, 'go back to', '/other'))
  assert.ok(back.ms < 2500)
  const next = await goto(page, '/flip?for=forward')
  const backAgain = await page.execute({ kind: 'goBack' }, defaultTimeouts.navigation)
  const shown = (await lastLook(page, 'here', (seen) => seen.text === '/other')).text
  navigationCase.assertOutcome(
    t,
    { next, backAgain, shown },
    {
      next: { ok: true, kind: 'goto', url: `${url}/flip`, page: { url: `${url}/flip`, title: 'Page' } },
      backAgain: { ok: true, kind: 'goBack', url: `${url}/other`, page: { url: `${url}/other`, title: 'Page' } },
      shown: '/other',
    },
    { origin: url },
  )
})

test('goForward onto a response with no content fails at once, naming the navigation the browser gave up, with the request sent', async (t) => {
  const url = await serveFlips(t)
  const page = await openPage(t, browser(), url)
  assertOk(await goto(page, '/other'))
  assertOk(await goto(page, '/flip?for=forward'))
  assertOk(await page.execute({ kind: 'goBack' }, defaultTimeouts.navigation))
  await observeUntil(page, 'here', (seen) => seen.text === '/other')
  const forward = await timed(page.execute({ kind: 'goForward' }, 5000))
  assert.deepEqual(failureOf(forward.value), gaveUp(url, 'go forward to', '/other'))
  assert.ok(forward.ms < 2500)
})

async function serveLeavingForNothing(t: TestContext): Promise<{ url: string; asked: (path: string) => number }> {
  const asked = new Map<string, number>()
  const server = createServer((request, response) => {
    const path = request.url ?? '/'
    asked.set(path, (asked.get(path) ?? 0) + 1)
    if (path === '/download') {
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="report.txt"', 'cache-control': 'no-store' })
      response.end('report')
      return
    }
    if (path === '/empty') {
      response.writeHead(204, { 'cache-control': 'no-store' })
      response.end()
      return
    }
    const target = path === '/to-download' ? '/download' : '/empty'
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(`<!doctype html><title>Stays</title><button data-testid="press" onclick="this.textContent = 'pressed'">press</button><script>addEventListener('load', () => { location.href = ${JSON.stringify(target)} })</script>`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return { url: `http://127.0.0.1:${address.port}`, asked: (path) => asked.get(path) ?? 0 }
}

test('a page whose load handler opens a download or an answer with no content stays usable: the next click and look go on', async (t) => {
  const site = await serveLeavingForNothing(t)
  for (const [path, target] of [['/to-download', '/download'], ['/to-empty', '/empty']] as const) {
    const page = await openPage(t, browser(), site.url)
    assertOk(await goto(page, path))
    const asking = performance.now() + 5000
    while (site.asked(target) === 0 && performance.now() < asking) await delay(25)
    assert.equal(site.asked(target), 1)
    assertOk(await click(page, 'press', defaultTimeouts.action))
    assert.equal((await observeUntil(page, 'press', (seen) => seen.text === 'pressed')).text, 'pressed')
    assert.equal(page.url, `${site.url}${path}`)
  }
})

// --- Leaving-page waiting guarantees ---

const heading = byTestId('task-heading')

type Edit = { url: string; page: OwnedPage }

async function openEdit(t: TestContext, from: OwnedBrowser, query = 'wait=600'): Promise<Edit> {
  const app = await openApp(t)
  const page = await openPage(t, from, app.url)
  assertOk(await goto(page, `/leaving/edit?${query}`))
  await awaitFirstLook(page, heading)
  return { url: app.url, page }
}

function savingBrowser(): { browser: Promise<OwnedBrowser>; requested: (page: OwnedPage) => Promise<void> } {
  return { browser: Promise.resolve(browser()), requested: openingSave }
}

async function openingSave(page: OwnedPage): Promise<void> {
  const asked = (): boolean => page.openingDocument?.() === true || (page.url ?? '').endsWith('/leaving/save')
  const end = performance.now() + defaultTimeouts.navigation
  while (!asked() && performance.now() < end) await delay(10)
  assert.ok(asked(), 'the page did not say it was opening the save')
}

async function setOffForHeldSave(t: TestContext): Promise<Edit> {
  const { browser: saving, requested } = savingBrowser()
  const edit = await openEdit(t, await saving, 'held=1')
  assertOk(await click(edit.page, 'save-when-told'))
  const told = await fetch(new URL(TELL_PATH, edit.url), { method: 'POST' })
  assert.deepEqual(await told.json(), { told: 1 })
  await within(requested(edit.page), defaultTimeouts.navigation, 'the page did not ask for the save once told')
  return edit
}

async function releaseSaves(url: string): Promise<unknown> {
  return (await fetch(new URL(RELEASE_PATH, url), { method: 'POST' })).json()
}

function assertKeyed(page: OwnedPage): asserts page is OwnedPage & ElementIdentity {
  assert.ok('readElements' in page && typeof page.readElements === 'function')
}

function assertHandsDialogs(page: OwnedPage): asserts page is OwnedPage & Required<Pick<OwnedPage, 'armDialog' | 'answerDialog'>> {
  assert.ok(page.armDialog !== undefined && page.answerDialog !== undefined)
}

function lookHeading(page: OwnedPage, timeoutMs: number = defaultTimeouts.assertion): Promise<CommandResult> {
  return page.execute({ kind: 'observe', locator: heading }, timeoutMs)
}

function readOn(result: CommandResult): [number, string | undefined] {
  assert.ok(result.ok && result.kind === 'observe', JSON.stringify(result))
  return [result.observation.count, result.page?.url]
}

test('a look right after a click that posts a form to a slow server reads the page the server answers, not the form', async (t) => {
  const { url, page } = await openEdit(t, browser())
  assertOk(await click(page, 'save'))
  assert.deepEqual(readOn(await lookHeading(page)), [0, `${url}/leaving/save`])
})

test('a look right after a click on a link to a slow page reads the page the link opens', async (t) => {
  const { url, page } = await openEdit(t, browser())
  assertOk(await click(page, 'save-link'))
  assert.deepEqual(readOn(await lookHeading(page)), [0, `${url}/leaving/save`])
})

test('a look right after a click whose listener assigns the address reads the page it opens', async (t) => {
  const { url, page } = await openEdit(t, browser())
  assertOk(await click(page, 'save-now'))
  assert.deepEqual(readOn(await lookHeading(page)), [0, `${url}/leaving/save`])
})

test('an action right after a click that posts a form waits for the page the server answers, and looks for its element there', async (t) => {
  const { page } = await openEdit(t, browser())
  assertOk(await click(page, 'save'))
  assert.deepEqual(failureOf(await click(page, 'save-link', 2000)), {
    class: 'not_found',
    message: "Could not click getByTestId('save-link'): no element matched within 2000 ms.",
    details: { waitedMs: 2000 },
  })
})

test('a look once the page asked for the submit its click listener deferred with a timer of 0 reads the page that answers', async (t) => {
  const { browser: gated, requested } = savingBrowser()
  const { url, page } = await openEdit(t, await gated)
  assertOk(await click(page, 'save-soon'))
  await within(requested(page), defaultTimeouts.navigation, 'the page did not ask for the save')
  assert.deepEqual(readOn(await lookHeading(page)), [0, `${url}/leaving/save`])
})

test('a look while the page is still opening another document fails once its time is up, naming the address, having read nothing', async (t) => {
  const { url, page } = await setOffForHeldSave(t)
  const { value, ms } = await timed(lookHeading(page, 800))
  assert.deepEqual(failureOf(value), {
    class: 'timeout',
    message: `Could not read getByTestId('task-heading') within 800 ms: the page was still opening ${url}/leaving/save, so Retest read nothing.`,
    details: { check: 'navigation', url: `${url}/leaving/save`, waitedMs: 800 },
  })
  assert.ok(ms >= 790)
  assert.deepEqual(await releaseSaves(url), { released: 1 })
})

test("a look at the page itself right after the form's click reads the address and title of the page the server answers", async (t) => {
  const { url, page } = await openEdit(t, browser())
  assertOk(await click(page, 'save'))
  const result = await page.execute({ kind: 'observePage' }, defaultTimeouts.assertion)
  assert.ok(result.ok && result.kind === 'observePage', JSON.stringify(result))
  assert.deepEqual(result.observation, { url: `${url}/leaving/save?wait=600`, title: 'Server error' })
})

test('a look at the page itself while the page is still opening another document fails once its time is up, naming the address', async (t) => {
  const { url, page } = await setOffForHeldSave(t)
  const result = await page.execute({ kind: 'observePage' }, 800)
  assert.deepEqual(failureOf(result), {
    class: 'timeout',
    message: `Could not read the page within 800 ms: the page was still opening ${url}/leaving/save, so Retest read nothing.`,
    details: { check: 'navigation', url: `${url}/leaving/save`, waitedMs: 800 },
  })
  assert.deepEqual(await releaseSaves(url), { released: 1 })
})

test("a layout look right after the form's click measures the page the server answers", async (t) => {
  const { url, page } = await openEdit(t, browser())
  assertOk(await click(page, 'save'))
  const result = await page.execute({ kind: 'observeLayout', locator: heading }, defaultTimeouts.assertion)
  assert.ok(result.ok && result.kind === 'observeLayout', JSON.stringify(result))
  assert.deepEqual([result.observation.targets.map((target) => target.count), result.page?.url], [[0], `${url}/leaving/save`])
})

test("a keyed read right after the form's click reads the page the server answers", async (t) => {
  const { url, page } = await openEdit(t, browser())
  assertKeyed(page)
  assertOk(await click(page, 'save'))
  const reading = await page.readElements([heading], defaultTimeouts.assertion)
  assert.ok(reading.ok, JSON.stringify(reading))
  assert.deepEqual([reading.reads.map((read) => read.observation.count), reading.page?.url], [[0], `${url}/leaving/save`])
})

test("a picture of the heading right after the form's click is looked for on the page the server answers", async (t) => {
  const { url, page } = await openEdit(t, browser())
  assertOk(await click(page, 'save'))
  const taken = await page.takePicture?.({ locator: heading }, defaultTimeouts.assertion)
  assert.ok(taken?.ok === true && 'target' in taken)
  assert.deepEqual([taken.target.count, taken.page?.url], [0, `${url}/leaving/save`])
})

test("a host check's read right after the form's click reads nothing, and says the page is opening another document", async (t) => {
  const { url, page } = await openEdit(t, browser())
  assertOk(await click(page, 'save'))
  const reading = await page.readPage([{ text: EDIT_HEADING, ignoreCase: false }], defaultTimeouts.assertion)
  if (!reading.navigating) assert.deepEqual([reading.url, reading.found], [`${url}/leaving/save`, [false]])
  else assert.deepEqual([reading.navigating, reading.found], [true, []])
})

test('a look after a link to an answer with no content, to a download or within the document reads the page that stayed, at once', async (t) => {
  for (const link of ['empty-link', 'report-link', 'details-link']) {
    const { url, page } = await openEdit(t, browser())
    assertOk(await click(page, link))
    const { value, ms } = await timed(lookHeading(page))
    assert.deepEqual(readOn(value), [1, `${url}/leaving/edit`], link)
    assert.ok(ms < 2500)
  }
})

test('a look after a click whose page asks before it leaves, which the test dismissed, reads the page that stayed, at once', async (t) => {
  const { url, page } = await openEdit(t, browser())
  assertHandsDialogs(page)
  assertOk(await click(page, 'guard'))
  const arming = page.armDialog(defaultTimeouts.action)
  assert.ok(arming.ok)
  const clicked = click(page, 'save-link')
  const opened = await arming.opened
  assert.ok(opened.ok, JSON.stringify(opened))
  const answered = await page.answerDialog(opened.dialog.id, { accept: false }, defaultTimeouts.action)
  assert.ok(answered.ok, JSON.stringify(answered))
  assertOk(await clicked)
  const { value, ms } = await timed(lookHeading(page))
  assert.deepEqual(readOn(value), [1, `${url}/leaving/edit`])
  assert.ok(ms < 2500)
})

test("a look in a frame right after a click that posts the frame's form reads the page the frame opens, of the same site or another", async (t) => {
  const app = await openApp(t)
  const frame: FrameRecipe[] = [{ by: 'css', selector: 'iframe[title="Edit task"]' }]
  const framed = (locator: LocatorRecipe): LocatorRecipe => ({ ...locator, frame })
  for (const origin of ['', app.url.replace('127.0.0.1', 'localhost')]) {
    const page = await openPage(t, browser(), app.url)
    assertOk(await goto(page, `/leaving/framed?frame=${encodeURIComponent(origin)}`))
    await awaitFirstLook(page, framed(heading))
    assertOk(await click(page, framed(byTestId('save'))))
    const result = await page.execute({ kind: 'observe', locator: framed(heading) }, defaultTimeouts.assertion)
    assert.ok(result.ok && result.kind === 'observe', JSON.stringify(result))
    assert.equal(result.observation.count, 0)
    const banner = await page.execute({ kind: 'observe', locator: framed(byTestId('error-banner')) }, defaultTimeouts.assertion)
    assert.ok(banner.ok && banner.kind === 'observe' && banner.observation.count === 1, JSON.stringify(banner))
  }
})

// --- Same-origin and cross-origin frames ---

const orderFrame: FrameRecipe[] = [{ by: 'css', selector: 'iframe[title="Order form"]' }]
const notesFrame: FrameRecipe[] = [...orderFrame, { by: 'css', selector: 'iframe' }]
const paymentFrame: FrameRecipe[] = [{ by: 'css', selector: 'iframe[title="Secure payment"]' }]
const receiptFrame: FrameRecipe[] = [{ by: 'css', selector: 'iframe[title="Receipt"]' }]
const helpFrame: FrameRecipe[] = [{ by: 'css', selector: 'help-panel iframe' }]
const hiddenReceiptFrame: FrameRecipe[] = [{ by: 'testId', value: 'hidden-frame' }]
const sidesFrame: FrameRecipe[] = [{ by: 'testId', value: 'scaled-frame' }]
const stepsFrame: FrameRecipe[] = [{ by: 'testId', value: 'steps-frame' }]

const inFrame = (path: FrameRecipe[], locator: LocatorRecipe): LocatorRecipe => ({ ...locator, frame: path })

type Checkout = { page: OwnedPage; app: TaskApp; paymentOrigin: string }

async function checkoutPage(t: TestContext, on: OwnedBrowser = browser()): Promise<Checkout> {
  const app = await openApp(t)
  const other = await openApp(t)
  const paymentOrigin = other.url.replace('127.0.0.1', 'localhost')
  const page = await openPage(t, on, app.url)
  assertOk(await goto(page, `/frames?payment=${encodeURIComponent(paymentOrigin)}`))
  return { page, app, paymentOrigin }
}

test('a look by role and label finds inside a frame of another site that is out of view, without scrolling to it', async (t) => {
  const { page } = await checkoutPage(t)
  const frameTop = async (): Promise<{ top: number | undefined; height: number }> => {
    const look = await page.execute({ kind: 'observeLayout', locator: byTestId('payment-frame') }, defaultTimeouts.action)
    assert.ok(look.ok && look.kind === 'observeLayout', JSON.stringify(look))
    return { top: look.observation.targets[0]?.element?.box.top, height: look.observation.viewport.height }
  }
  const before = await frameTop()
  assert.ok(before.top !== undefined && before.top > before.height)
  assert.deepEqual((await observe(page, inFrame(paymentFrame, byRole('button', 'Pay')))).items, [{ text: 'Pay', visible: true }])
  assert.equal((await observe(page, inFrame(paymentFrame, byLabel('Card number')))).count, 1)
  assert.deepEqual(await frameTop(), before)
})

test('fill, check, select, click, hover, scroll and press reach a frame of the same origin, and its server answers what arrived', async (t) => {
  const { page } = await checkoutPage(t)
  assertOk(await fill(page, inFrame(orderFrame, byLabel('Name')), 'Ada'))
  assertOk(await check(page, inFrame(orderFrame, byLabel('Express'))))
  assertOk(await select(page, inFrame(orderFrame, byLabel('Size')), 'Large', defaultTimeouts.action))
  assertOk(await click(page, inFrame(orderFrame, byRole('button', 'Save order'))))
  await observeUntil(page, inFrame(orderFrame, byTestId('order-status')), (seen) => seen.text === 'Saved Large order for Ada, express true')
  assertOk(await page.execute({ kind: 'hover', locator: inFrame(orderFrame, byTestId('hover')) }, defaultTimeouts.action))
  await observeUntil(page, inFrame(orderFrame, byTestId('hover-status')), (seen) => seen.text === 'Hovered')
  assertOk(await scroll(page, inFrame(orderFrame, byTestId('list')), { y: 100 }))
  await observeUntil(page, inFrame(orderFrame, byTestId('scroll-status')), (seen) => seen.text === 'Scrolled')
  assertOk(await press(page, inFrame(orderFrame, byLabel('Name')), 'Enter'))
  await observeUntil(page, inFrame(orderFrame, byTestId('key-status')), (seen) => seen.text === 'Enter pressed')
})

test('on a touch screen, a tap and a check reach a frame of the same origin and one of another site', async (t) => {
  const app = await openApp(t)
  const other = await openApp(t)
  const touch = { emulation: { viewport: { width: 800, height: 600 }, deviceScaleFactor: 1, touch: true, isMobile: false } }
  const page = await openPage(t, browser(), app.url, touch)
  assertOk(await goto(page, `/frames?payment=${encodeURIComponent(other.url.replace('127.0.0.1', 'localhost'))}`))
  assertOk(await page.execute({ kind: 'tap', locator: inFrame(orderFrame, byRole('button', 'Save order')) }, defaultTimeouts.action))
  await observeUntil(page, inFrame(orderFrame, byTestId('order-status')), (seen) => seen.text === 'Saved Small order for , express false')
  const checked = await check(page, inFrame(paymentFrame, byLabel('I agree to the terms')))
  assert.ok(checked.ok && checked.kind === 'check', JSON.stringify(checked))
  assert.equal((await observe(page, inFrame(paymentFrame, byLabel('I agree to the terms')))).checked, true)
})

test('a frame inside a frame takes typing and a click', async (t) => {
  const { page } = await checkoutPage(t)
  assertOk(await fill(page, inFrame(notesFrame, byLabel('Note')), 'Leave at the door'))
  assertOk(await click(page, inFrame(notesFrame, byRole('button', 'Add note'))))
  await observeUntil(page, inFrame(notesFrame, byTestId('note-status')), (seen) => seen.text === 'Note: Leave at the door')
})

test('a frame of another site takes fill, select, check, hover, scroll and press, and its post is no navigation of the page', async (t) => {
  const { page } = await checkoutPage(t)
  const navigations: PageNavigation[] = []
  const stop = page.onNavigation((navigation) => navigations.push(navigation))
  t.after(stop)
  assertOk(await fill(page, inFrame(paymentFrame, byLabel('Card number')), '4242 4242 4242 4242'))
  assertOk(await select(page, inFrame(paymentFrame, byLabel('Plan')), 'Yearly', defaultTimeouts.action))
  assertOk(await check(page, inFrame(paymentFrame, byLabel('I agree to the terms'))))
  assertOk(await page.execute({ kind: 'hover', locator: inFrame(paymentFrame, byTestId('hint')) }, defaultTimeouts.action))
  await observeUntil(page, inFrame(paymentFrame, byTestId('hint-status')), (seen) => seen.text === 'Hint shown')
  assertOk(await scroll(page, inFrame(paymentFrame, byTestId('terms-text')), { y: 100 }))
  await observeUntil(page, inFrame(paymentFrame, byTestId('terms-status')), (seen) => seen.text === 'Terms read')
  assertOk(await press(page, inFrame(paymentFrame, byLabel('Card number')), 'Tab'))
  await observeUntil(page, inFrame(paymentFrame, byTestId('press-status')), (seen) => seen.text === 'Tab pressed')
  assertOk(await click(page, inFrame(paymentFrame, byRole('button', 'Pay'))))
  await observeUntil(page, inFrame(paymentFrame, byTestId('paid')), (seen) => seen.text === 'Paid with card ending 4242 on the Yearly plan, terms yes')
  assert.deepEqual(navigations, [])
})

test('a secret is typed into a frame only when its origin is one the secret may reach', async (t) => {
  const { page, app, paymentOrigin } = await checkoutPage(t)
  const card = inFrame(paymentFrame, byLabel('Card number'))
  const refused = failureOf(await page.execute({ kind: 'fill', locator: card, value: '4242', secret: 'card', allowedOrigins: [app.url] }, defaultTimeouts.action))
  assert.equal(refused.class, 'not_actionable')
  assert.match(refused.message, new RegExp(paymentOrigin.replace(/[.:/]/g, '\\$&')))
  assert.equal((await observe(page, card)).value, '')
  assertOk(await page.execute({ kind: 'fill', locator: card, value: '4242', secret: 'card', allowedOrigins: [app.url, paymentOrigin] }, defaultTimeouts.action))
  assert.equal((await observe(page, card)).value, '4242')
})

test('a layout look measures an element inside a frame, in the frame’s own document', async (t) => {
  const { page } = await checkoutPage(t)
  const look = await page.execute({ kind: 'observeLayout', locator: inFrame(orderFrame, byTestId('clipped')), words: true }, defaultTimeouts.action)
  assert.ok(look.ok && look.kind === 'observeLayout', JSON.stringify(look))
  const element = look.observation.targets[0]?.element
  assert.equal(element?.shown, true)
  assert.ok((element?.cut ?? 0) > 0)
  const apart = failureOf(await page.execute({ kind: 'observeLayout', locator: inFrame(orderFrame, byTestId('clipped')), other: byTestId('top-status') }, defaultTimeouts.action))
  assert.equal(apart.class, 'usage')
})

test('a frame removed and added again is found again, and a look meanwhile finds no frame, naming it', async (t) => {
  const { page } = await checkoutPage(t)
  const shown = inFrame(receiptFrame, byTestId('receipt'))
  assert.equal((await observe(page, shown)).text, 'Receipt 1001')
  assertOk(await click(page, byTestId('receipt-toggle')))
  const gone = await observeUntil(page, shown, (seen) => seen.count === 0)
  assert.deepEqual(gone.emptyStep, { frame: 0, step: 0, matched: 0 })
  assertOk(await click(page, byTestId('receipt-toggle')))
  await observeUntil(page, shown, (seen) => seen.text === 'Receipt 1001')
})

test('an action in a frame that is gone fails not_found, naming the frame, once its time runs out', async (t) => {
  const { page } = await checkoutPage(t)
  const { value: result, ms } = await timed(click(page, inFrame([{ by: 'css', selector: 'iframe#gone' }], byRole('button', 'Pay')), 800))
  const failure = failureOf(result)
  assert.equal(failure.class, 'not_found')
  assert.equal(failure.message, `Could not click frame(locator('iframe#gone')).getByRole('button', { name: 'Pay' }): no element matched within 800 ms. frame(locator('iframe#gone')) found no frame.`)
  assert.ok(ms >= 800)
})

test('a frame whose element is not a frame fails usage at once, and one that matches several fails ambiguous at once', async (t) => {
  const { page } = await checkoutPage(t)
  const { value: notFrame, ms } = await timed(click(page, inFrame([{ by: 'testId', value: 'not-a-frame' }], byRole('button', 'Pay')), 3000))
  assert.deepEqual(failureOf(notFrame), {
    class: 'usage',
    message: `Could not click frame(getByTestId('not-a-frame')).getByRole('button', { name: 'Pay' }): frame(getByTestId('not-a-frame')) found <div data-testid="not-a-frame">, which is not a frame. frame() takes the locator of an <iframe> or a <frame>.`,
    details: { frame: 0, element: '<div data-testid="not-a-frame">' },
  })
  assert.ok(ms < 1000)
  const several = failureOf(await page.execute({ kind: 'observe', locator: inFrame([{ by: 'css', selector: 'iframe' }], byTestId('receipt')) }, 2000))
  assert.equal(several.class, 'ambiguous')
  assert.match(several.message, /frame\(locator\('iframe'\)\) matches 7 elements/)
})

test('a frame inside an open shadow root is found, and takes a click', async (t) => {
  const { page } = await checkoutPage(t)
  assertOk(await click(page, inFrame(helpFrame, byRole('button', 'Ask'))))
  await observeUntil(page, inFrame(helpFrame, byTestId('help-status')), (seen) => seen.text === 'Question sent')
})

test('a click in a frame that an element of the page covers is refused, naming that element, and sends nothing', async (t) => {
  const { page } = await checkoutPage(t)
  assertOk(await click(page, byTestId('cover-toggle')))
  const covered = failureOf(await click(page, inFrame(orderFrame, byRole('button', 'Save order')), 600))
  assert.equal(covered.class, 'not_actionable')
  assert.deepEqual(covered.details, { check: 'hit-target', covering: '<div data-testid="cover">', waitedMs: 600 })
  assert.match(covered.message, /^Could not click .*covers its centre\.$/)
  assert.equal((await observe(page, inFrame(orderFrame, byTestId('order-status')))).text, 'Order ready')
})

test('an element inside a frame the page hides is hidden to a look, a layout and an action, as an element the page hides is', async (t) => {
  const { page } = await checkoutPage(t)
  const hidden = inFrame(hiddenReceiptFrame, byTestId('receipt'))
  const seen = await observe(page, hidden)
  assert.deepEqual([seen.count, seen.text, seen.visible], [1, 'Receipt 1001', false])
  assert.equal((await observe(page, inFrame(receiptFrame, byTestId('receipt')))).visible, true)
  const layout = await page.execute({ kind: 'observeLayout', locator: hidden }, defaultTimeouts.action)
  assert.ok(layout.ok && layout.kind === 'observeLayout', JSON.stringify(layout))
  assert.equal(layout.observation.targets[0]?.element?.shown, false)
  const failure = failureOf(await click(page, hidden, 600))
  assert.equal(failure.class, 'not_actionable')
  assert.equal(failure.details?.['check'], 'visible')
})

test('a press that an element of the page takes as the mouse reaches a frame is stopped there, before any listener hears it', async (t) => {
  const { page } = await checkoutPage(t)
  const failure = failureOf(await click(page, inFrame(orderFrame, byTestId('trap'))))
  assert.equal(failure.class, 'not_actionable', JSON.stringify(failure))
  const stopped = { covering: '<div data-testid="cover">', waitedMs: failure.details?.['waitedMs'], stoppedEvents: failure.details?.['stoppedEvents'] }
  assert.ok(typeof stopped.stoppedEvents === 'number' && stopped.stoppedEvents > 0, JSON.stringify(failure.details))
  assert.deepEqual(failure.details, { check: 'hit-target', interceptedBy: '<div data-testid="cover">', event: 'pointerdown', rule: 'R7', ...stopped })
  assert.equal((await observe(page, byTestId('top-status'))).text, 'Top ready')
  assert.equal((await observe(page, inFrame(orderFrame, byTestId('order-status')))).text, 'Order ready')
})

test('a frame the page draws at half its size takes each click where its button is drawn', async (t) => {
  const { page } = await checkoutPage(t)
  assertOk(await click(page, inFrame(sidesFrame, byTestId('left'))))
  await observeUntil(page, inFrame(sidesFrame, byTestId('side-status')), (seen) => seen.text === 'left pressed')
  assertOk(await click(page, inFrame(sidesFrame, byTestId('right'))))
  await observeUntil(page, inFrame(sidesFrame, byTestId('side-status')), (seen) => seen.text === 'right pressed')
})

test('an action waits while a frame on its path opens another document, then acts in that document', async (t) => {
  const { page } = await checkoutPage(t)
  assertOk(await click(page, inFrame(stepsFrame, byTestId('next'))))
  assertOk(await click(page, inFrame(stepsFrame, byTestId('done')), defaultTimeouts.action))
  await observeUntil(page, inFrame(stepsFrame, byTestId('step-status')), (seen) => seen.text === 'Done on step 2')
})

async function pickInFrame(t: TestContext, page: OwnedPage, button: LocatorRecipe, status: LocatorRecipe): Promise<void> {
  const { files } = page
  assert.ok(files !== undefined)
  const unwaited = failureOf(await click(page, button))
  assert.equal(unwaited.class, 'not_actionable')
  assert.match(unwaited.message, /^The page opened a file picker as Retest went to click frame\(.+\)\.getByRole\('button', \{ name: '.+' \}\), and nothing was waiting for one\. Retest closed the picker\.$/)
  if (engineUnderTest().name === 'firefox') await observeUntil(page, status, (seen) => seen.text === 'Picker closed')
  const arm = files.armFileChooser()
  assertOk(await click(page, button))
  const caught = await within(arm.opened, defaultTimeouts.action, 'the frame opened no file picker')
  const path = join(await scratchFolder(t), 'receipt.txt')
  writeFileSync(path, 'Receipt 1001')
  const given = await page.execute({ kind: 'setChooserFiles', chooser: caught.id, files: [{ path, folder: '/' }], paths: [path], mimeTypes: [null] }, defaultTimeouts.action)
  assert.ok(given.ok && given.kind === 'setChooserFiles', JSON.stringify(given))
  assert.deepEqual(given.files, [{ name: 'receipt.txt', size: 12, type: 'text/plain' }])
  await observeUntil(page, status, (seen) => seen.text === 'Attached receipt.txt')
}

test('a file picker a frame of another site opens fails a click nothing waited for, and goes to a test that waits for it', async (t) => {
  const { page } = await checkoutPage(t)
  await pickInFrame(t, page, inFrame(paymentFrame, byRole('button', 'Attach a receipt')), inFrame(paymentFrame, byTestId('attach-status')))
})

test('a file picker a frame of the page’s own origin opens fails a click nothing waited for, and goes to a test that waits for it', async (t) => {
  const { page } = await checkoutPage(t)
  await pickInFrame(t, page, inFrame(receiptFrame, byRole('button', 'Attach a copy')), inFrame(receiptFrame, byTestId('copy-status')))
})

test('a scroll in a frame on a phone page zoomed out to fit moves by the CSS pixels asked, as on the page', async (t) => {
  const app = await openApp(t)
  const other = await openApp(t)
  const phone = { emulation: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, touch: true, isMobile: true } }
  const engine = engineUnderTest().name
  if (engine === 'firefox') {
    await assert.rejects(openPage(t, browser(), app.url, phone), (error: unknown) => error instanceof BrowserError && error.failure.details?.['capability'] === 'mobileLayout')
    return
  }
  const page = await openPage(t, browser(), app.url, phone)
  assertOk(await goto(page, `/frames?payment=${encodeURIComponent(other.url.replace('127.0.0.1', 'localhost'))}`))
  const scrolled = await scroll(page, inFrame(orderFrame, byTestId('list')), { y: 60 })
  if (engine === 'webkit') {
    const refused = failureOf(scrolled)
    assert.equal(refused.details?.['capability'], 'scroll', JSON.stringify(scrolled))
    assert.match(refused.message, /^Not supported: scroll\nThe Playwright driver on WebKit cannot scroll .+ with the mouse wheel on a page laid out as a phone/)
    return
  }
  assertOk(scrolled)
  await observeUntil(page, inFrame(orderFrame, byTestId('list-top')), (seen) => Math.abs(Number(seen.text) - 60) <= 2)
})

// --- Shadow DOM ---

async function shadowPage(t: TestContext): Promise<OwnedPage> {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url)
  assertOk(await goto(page, '/shadow'))
  return page
}

async function shadowTexts(page: OwnedPage, locator: LocatorRecipe): Promise<string[]> {
  return (await observe(page, locator)).items.map((item) => item.text.trim())
}

async function shadowCount(page: OwnedPage, locator: LocatorRecipe): Promise<number> {
  return (await observe(page, locator)).count
}

async function shadowLookup(page: OwnedPage, locator: LocatorRecipe): Promise<DeclaredValue> {
  const result = await page.execute({ kind: 'observe', locator }, defaultTimeouts.action)
  if (!result.ok) return { class: result.failure.class, message: result.failure.message }
  assert.equal(result.kind, 'observe')
  return result.observation.items.map((item) => item.text.trim())
}

const css = (selector: string): LocatorRecipe => ({ by: 'css', selector })
const shadowTasks = ['Task two', 'Task one', 'Task three']
const shadowStatus = byTestId('status')
const shadowBuyStatus = byTestId('buy-status')

async function clickAndReadShadow(page: OwnedPage, locator: LocatorRecipe, expected: string): Promise<DeclaredValue> {
  const clicked = await click(page, locator)
  if (!clicked.ok) return { class: clicked.failure.class, message: clicked.failure.message }
  return (await observeUntil(page, shadowBuyStatus, (seen) => seen.text === expected)).text
}

test('role and label find through open shadow roots, two deep, and never into a closed one', async (t) => {
  const page = await shadowPage(t)
  const observed = {
    buttons: await shadowLookup(page, byRole('button')),
    ariaLabel: await shadowLookup(page, byRole('button', 'Close panel')),
    labelFor: await shadowLookup(page, byLabel('Coupon')),
    twoDeep: await shadowLookup(page, byLabel('Card number')),
    acrossRoots: await shadowLookup(page, byLabel('Outside name')),
    closed: await shadowLookup(page, byRole('button', 'Sealed button')),
    scoped: await shadowLookup(page, { by: 'role', role: 'button', name: 'Pay', within: [byTestId('panel')] }),
  }
  shadowCase.assertOutcome(t, observed, {
    buttons: ['Pay', 'x', 'Covered', 'Help', '', ''],
    ariaLabel: ['x'],
    labelFor: [''],
    twoDeep: [''],
    acrossRoots: [],
    closed: [],
    scoped: ['Pay'],
  })
})

test('an action by label on a field inside a shadow root', async (t) => {
  const page = await shadowPage(t)
  const filled = await fill(page, byLabel('Card number'), '4242')
  const observed: DeclaredValue = filled.ok ? (await observe(page, byTestId('card'))).value : { class: filled.failure.class, message: filled.failure.message }
  shadowCase.assertOutcome(t, observed, '4242')
})

test('test id, text and placeholder find through open shadow roots, and count matches across roots', async (t) => {
  const page = await shadowPage(t)
  assert.deepEqual(await shadowTexts(page, byTestId('task')), shadowTasks)
  assert.deepEqual(await shadowTexts(page, byText('Checkout')), ['Checkout'])
  assert.deepEqual(await shadowTexts(page, byTestId('total')), ['$42.00'])
  assert.equal(await shadowCount(page, { by: 'placeholder', text: 'Coupon code' }), 1)
  assert.equal(await shadowCount(page, byTestId('unnamed')), 1)
})

test('a host’s text is its own children’s and then its root’s, as Playwright reads it, and a slot holds none of it', async (t) => {
  const page = await shadowPage(t)
  assert.deepEqual(await shadowTexts(page, byTestId('info')), ['ShippingFree over $50Note:'])
  assert.deepEqual(await shadowTexts(page, byText('Shipping')), ['Shipping'])
  assert.deepEqual(await shadowTexts(page, byText('Note:', false)), ['Note:'])
})

test('text a slot shows is found on the element that holds it, which is visible and takes a click', async (t) => {
  const page = await shadowPage(t)
  const payNow = await observe(page, byText('Pay now'))
  assert.equal(payNow.count, 1)
  assert.equal(payNow.visible, true)
  assert.equal(await shadowCount(page, { by: 'css', selector: 'button', within: [byText('Pay now')] }), 1)
  assert.deepEqual(await shadowTexts(page, byText('Refund')), ['Refund'])
  assert.equal(await clickAndReadShadow(page, byText('Pay now'), 'Pressed Pay now'), 'Pressed Pay now')
  assert.equal(await clickAndReadShadow(page, byText('Refund'), 'Pressed Refund'), 'Pressed Refund')
})

test('a button that shows its host’s text or element through a slot takes a click found by its role', async (t) => {
  const page = await shadowPage(t)
  const observed = {
    payNow: await clickAndReadShadow(page, byRole('button', 'Pay now'), 'Pressed Pay now'),
    refund: await clickAndReadShadow(page, byRole('button', 'Refund'), 'Pressed Refund'),
  }
  shadowCase.assertOutcome(t, observed, { payNow: 'Pressed Pay now', refund: 'Pressed Refund' })
})

test('CSS crosses open shadow roots one compound selector at a time, and an invalid selector is still refused', async (t) => {
  const page = await shadowPage(t)
  assert.deepEqual(await shadowTexts(page, css('checkout-panel button.primary')), ['Pay'])
  assert.equal(await shadowCount(page, css('card-field > input')), 1)
  assert.equal(await shadowCount(page, css('checkout-panel input[aria-label="Card number"]')), 1)
  assert.equal(await shadowCount(page, css('li > .task-name, li.task-name')), 1)
  assert.equal(await shadowCount(page, css('.task-name')), 3)
  const invalid = await page.execute({ kind: 'observe', locator: css('checkout-panel ::nope') }, 2000)
  assert.equal(invalid.ok ? 'passed' : invalid.failure.class, 'usage')
})

test('a step inside another finds through the roots of the elements the step before kept', async (t) => {
  const page = await shadowPage(t)
  const panel = byTestId('panel')
  assert.deepEqual(await shadowTexts(page, { by: 'css', selector: 'button.primary', within: [panel] }), ['Pay'])
  assert.deepEqual(await shadowTexts(page, { by: 'text', text: 'Checkout', within: [panel] }), ['Checkout'])
  assert.deepEqual(await shadowTexts(page, { by: 'testId', value: 'task', within: [byTestId('tasks')] }), shadowTasks)
  assert.equal(await shadowCount(page, { by: 'testId', value: 'card', within: [css('card-field')] }), 1)
  assert.equal(await shadowCount(page, { by: 'testId', value: 'task', within: [panel] }), 0)
})

test('a closed shadow root stays invisible to test id, text and CSS', async (t) => {
  const page = await shadowPage(t)
  assert.equal(await shadowCount(page, byTestId('sealed')), 0)
  assert.equal(await shadowCount(page, byText('Sealed text')), 0)
  assert.equal(await shadowCount(page, css('secret-box button')), 0)
  assert.equal(await shadowCount(page, byTestId('secret')), 1)
})

test('fill, click, check, select and press reach elements inside open shadow roots, and the page heard each', async (t) => {
  const page = await shadowPage(t)
  assertOk(await fill(page, byTestId('card'), '4242'))
  assertOk(await fill(page, byTestId('coupon'), 'SAVE10'))
  assertOk(await click(page, byTestId('pay')))
  await observeUntil(page, shadowStatus, (seen) => seen.text === 'Paid with card 4242 and coupon SAVE10')
  assertOk(await check(page, byTestId('gift')))
  await observeUntil(page, shadowStatus, (seen) => seen.text === 'Gift wrapped')
  assert.equal((await observe(page, byTestId('gift'))).checked, true)
  assertOk(await select(page, byTestId('speed'), 'Express', defaultTimeouts.action))
  await observeUntil(page, shadowStatus, (seen) => seen.text === 'Delivery Express')
  assertOk(await press(page, byTestId('coupon'), 'Enter'))
  await observeUntil(page, shadowStatus, (seen) => seen.text === 'Coupon applied')
})

test('hover and scroll reach elements inside open shadow roots', async (t) => {
  const page = await shadowPage(t)
  assertOk(await page.execute({ kind: 'hover', locator: byTestId('tip') }, defaultTimeouts.action))
  await observeUntil(page, byTestId('tip-status'), (seen) => seen.text === 'Tip shown')
  assertOk(await scroll(page, byTestId('feed'), { y: 100 }))
  await observeUntil(page, byTestId('feed-status'), (seen) => seen.text === 'Scrolled')
})

test('a click on a button inside a root that an element of the root covers is refused, naming that element', async (t) => {
  const page = await shadowPage(t)
  const covered = await click(page, byTestId('covered'), 600)
  assert.ok(!covered.ok, JSON.stringify(covered))
  assert.equal(covered.failure.class, 'not_actionable')
  assert.deepEqual(covered.failure.details, { check: 'hit-target', covering: '<span data-testid="overlay">', waitedMs: 600 })
})
