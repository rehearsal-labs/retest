import type { TestContext } from 'node:test'
import type { OwnedPage, PageNavigation } from '../../src/browser/contract.ts'
import type { Observation } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startTaskApp } from '../../fixtures/task-app/server.ts'
import { titleReadLimit } from '../../src/protocol/page-facts.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import {
  assertOk,
  click,
  failureOf,
  fill,
  goto,
  observe,
  observeUntil,
  openApp,
  openPage,
  press,
  select,
  servePages,
  sharedBrowser,
  timed,
} from './browser-harness.ts'
import { engineExpectations } from './engine-expectations.ts'
import { drivenByPlaywright, engineUnderTest } from './engines.ts'

const browser = sharedBrowser()

// Cases another engine ends otherwise assert through this, which holds Chrome's outcome or the engine's declared one.
const engineCase = engineExpectations('browser-navigation')

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

// Looks again, as observeUntil does, until the observation satisfies `expected` or the time runs out, and gives the last
// look either way, for a case that holds an engine to what its page showed when that is not what Chrome's shows.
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
  // The browser reports a frame's navigations in order, so a wrongly reported fragment change would come before this one.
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

// Split in two so the details are checked on every engine, also one whose message differs.
async function refusedConnection(t: TestContext) {
  const closed = await startTaskApp()
  await closed.close()
  const page = await openPage(t, browser())
  return { closed, failure: failureOf(await goto(page, `${closed.url}/?token=secret`)) }
}

test('an address nobody answers fails with the browser navigation error', async (t) => {
  const { closed, failure } = await refusedConnection(t)
  assert.equal(failure.class, 'not_actionable')
  engineCase.assertOutcome(t, failure.message, `Could not open ${closed.url}/: net::ERR_CONNECTION_REFUSED.`, { origin: closed.url })
})

test("an address nobody answers names the address without its query and the browser's error in its details", async (t) => {
  const { closed, failure } = await refusedConnection(t)
  assert.equal(failure.class, 'not_actionable')
  engineCase.assertOutcome(t, failure.details ?? null, { url: `${closed.url}/`, errorText: 'net::ERR_CONNECTION_REFUSED' }, { origin: closed.url })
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

// Chrome's page answers a dialog nothing waited for at once, so the goto fails naming it; an engine that does not hand
// dialogs to a test declares that the dialog holds its page instead. Either way the goto ends at once, not as slow.
test('a page that opens a dialog while loading fails its goto at once, naming the dialog, rather than as slow', async (t) => {
  const site = await servePages(t, { '/': '<!doctype html><p>Before</p><script>confirm("Leave?")</script><p>After</p>' })
  const page = await openPage(t, browser(), site.url)
  const { value, ms } = await timed(goto(page, '/', 5000))
  assert.ok(ms < 1500, `waiting for a load the dialog holds should end at once, took ${ms} ms of 5000`)
  const failure = failureOf(value)
  const observed = { class: failure.class, message: failure.message, details: failure.details ?? null }
  engineCase.assertOutcome(t, observed, {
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

// Every navigation of the page, as told: its path, its cause, and its title once it settles.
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
  assert.ok(performance.now() - started < 900, 'the title came from DOMContentLoaded, not the one-second wait')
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

// The parent redacts a title before it cleans it or cuts it to the 300 code units it records, so the browser hands
// it over as the page has it. Chrome's own `document.title` already reads each C0 control character and DEL as a
// space, joins runs of spaces and trims the ends; a C1 control character, such as U+009B, reaches Retest as it is.
// Split in three so each fact is checked on every engine, also one that hands the first title over differently.
const echo = (title: string) => `/titles/echo?title=${encodeURIComponent(title)}`

test('a title reaches the parent as the page has it, a C1 control character and all', async (t) => {
  const { app, page, told } = await titlesPage(t)
  const raw = await goto(page, echo('\u009bBell\t tab \u001b[2J '))
  await t.test('the goto hands over the title', (each) => {
    engineCase.assertOutcome(each, raw, { ok: true, kind: 'goto', url: `${app.url}/titles/echo`, page: { url: `${app.url}/titles/echo`, title: '\u009bBell tab [2J' } }, { origin: app.url })
  })
  await t.test('the navigation hands over the title', async (each) => {
    engineCase.assertOutcome(each, (await told()).map(({ title }) => title ?? null), ['\u009bBell tab [2J'])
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

// The runner gives each command a token; the navigation the command's input or goto started carries it back, so
// the parent can name that command's step however late the navigation commits.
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

test("a document replaced while it parses, or by a refresh as it loads, never takes the title of the one that replaced it", async (t) => {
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

// Chile takes two keys from Choose: C lands on Canada, whose change opens the next page, and H would land on Chile.
const countryPage = `<!doctype html><title>Pick</title><select data-testid="country"><option>Choose</option><option>Canada</option><option>Chile</option></select><script>
  const select = document.querySelector('[data-testid="country"]')
  select.addEventListener('change', () => { location.href = '/next?country=' + select.value })
</script>`

// Retest's own Firefox driver first sends Escape to reset its select prefix. It is counted alongside the two choice
// keys. The Playwright driver sends none (C-019: the keys go through Playwright's keyboard, which closes Firefox's limits).
const resetKeys = engineUnderTest().name === 'firefox' && !drivenByPlaywright() ? 1 : 0
const leftAfterOneKey = {
  class: 'not_actionable',
  message: `Could not select 'Chile' in getByTestId('country'): the page began to open another document after Retest typed ${1 + resetKeys} of the ${2 + resetKeys} keys that choose it, and the select held "Canada" as the last of them arrived. Retest typed no more.`,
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

// Each /flip address answers its first request with a page and every later one with 204, no content, which the browser
// gives up without opening a document. Nothing is kept in any cache.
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

// Split in three so the move forward is checked on every engine, also one whose history differs after a move back
// it gave up; the case for the move back keeps the history after it.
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
  assert.ok(reloaded.ms < 2500, `failed after ${reloaded.ms} ms of a 5000 ms budget`)
  assert.equal((await observe(page, 'here')).text, '/flip?for=reload', 'the page that stayed is still there')
})

test('goBack onto a response with no content fails at once, naming the navigation the browser gave up, and the history stays at the page that stayed', async (t) => {
  const url = await serveFlips(t)
  const page = await openPage(t, browser(), url)
  assertOk(await goto(page, '/flip?for=back'))
  assertOk(await goto(page, '/other'))
  const back = await timed(page.execute({ kind: 'goBack' }, 5000))
  assert.deepEqual(failureOf(back.value), gaveUp(url, 'go back to', '/other'))
  assert.ok(back.ms < 2500, `failed after ${back.ms} ms`)
  // Where the history stands: the next document, a move back, and the page that move leaves showing, read together.
  const next = await goto(page, '/flip?for=forward')
  const backAgain = await page.execute({ kind: 'goBack' }, defaultTimeouts.navigation)
  const shown = (await lastLook(page, 'here', (seen) => seen.text === '/other')).text
  engineCase.assertOutcome(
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
  assert.ok(forward.ms < 2500, `failed after ${forward.ms} ms`)
})

// Pages whose load handler sends the browser to an address that opens no document: a download, or an answer with no
// content. The browser gives that navigation up and the page stays, so what follows must not wait on it.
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
    assert.equal(site.asked(target), 1, `the page asked for ${target} once`)
    assertOk(await click(page, 'press', defaultTimeouts.action))
    assert.equal((await observeUntil(page, 'press', (seen) => seen.text === 'pressed')).text, 'pressed', `${path}: the page took the click`)
    assert.equal(page.url, `${site.url}${path}`, `${path}: the page stayed`)
  }
})
