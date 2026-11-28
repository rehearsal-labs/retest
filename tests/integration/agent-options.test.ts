import type { TestContext } from 'node:test'
import type { AgentDiagnostic } from '../../src/agent/diagnostics.ts'
import type { AgentTreeNode } from '../../src/agent/page-tree.ts'
import type { AgentSession } from '../../src/agent/session.ts'
import type { CapturedFrame } from '../../src/media/capture.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { PROXY_HEADER, startProxy } from '../../fixtures/proxy/server.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { openApp, servePages } from './browser-harness.ts'
import { agentHost, assertActed, engineName, openOn, waitForText } from './agent-harness.ts'

// What an agent session takes at open and between calls, on Chrome: a session opened through a proxy sends its requests
// through it; one opened with a phone's screen shows the page that phone's user agent, touch screen and pixel ratio; a
// secret given to a session is typed on the origins that stand at each fill, refused on another, and shows as its
// placeholder in the next look at the whole page, while another session of the same host can neither type it nor learn
// anything of it; a secret goes into a password field alone, and is stopped for a field that stops being one; a JPEG
// frame source asked for a width hands over JPEGs no wider, and a session gives one live source at a time; what a click
// made the page log and fetch comes back in the reads after it, and nothing new once it has; and a dialog that showed a
// value before it became a secret names its placeholder. Other engines refuse or lack these by name, as the unit tests
// show; each case here skips them by name.

// Whether the engine under test is Chrome's, which these cases are about; a case on another is skipped by name.
function onChrome(t: TestContext): boolean {
  if (engineName() === 'chromium') return true
  t.skip(`these cases run on Chrome, and the engine under test is ${engineName()}`)
  return false
}

const passwordPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Sign in</title><link rel="icon" href="data:,"></head>
<body>
<label>Password <input type="password" data-testid="password" oninput="document.querySelector('[data-testid=echo]').textContent = this.value; document.querySelector('[data-testid=length]').textContent = String(this.value.length)"></label>
<p data-testid="echo"></p>
<p data-testid="length">0</p>
</body></html>`

// Four fields that each show what they hold, by its length: a text field, a password field, a password field whose own
// script makes it a text field as it takes the focus, and one whose script does so as the text arrives, in its own
// listener for the text, which runs after every check Retest's page code makes before the text.
const fieldsPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Fields</title><link rel="icon" href="data:,"></head>
<body>
<label>Search <input type="text" data-testid="search" oninput="document.querySelector('[data-testid=typed]').textContent = 'search ' + this.value.length"></label>
<label>Password <input type="password" data-testid="password" oninput="document.querySelector('[data-testid=typed]').textContent = 'password ' + this.value.length"></label>
<label>Code <input type="password" data-testid="turncoat" onfocus="this.type = 'text'" oninput="document.querySelector('[data-testid=typed]').textContent = 'turncoat ' + this.value.length"></label>
<label>Pin <input type="password" data-testid="late" oninput="document.querySelector('[data-testid=typed]').textContent = 'late ' + this.value.length"></label>
<p data-testid="typed">nothing</p>
<script>document.querySelector('[data-testid=late]').addEventListener('beforeinput', (event) => { event.target.type = 'text' })</script>
</body></html>`

// A button that shows an alert a second after its click, once the click has answered, so the dialog shows between calls.
const dialogPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Dialog</title><link rel="icon" href="data:,"></head>
<body>
<button type="button" data-testid="show" onclick="setTimeout(() => alert('Your code is tiger-lily-42'), 1000)">Show</button>
</body></html>`

const growPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Grow</title><link rel="icon" href="data:,"></head>
<body>
<h1>Frames</h1>
<button type="button" data-testid="grow" onclick="const item = document.createElement('p'); item.textContent = 'Grown'; document.body.append(item)">Grow</button>
</body></html>`

const savePage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Save</title><link rel="icon" href="data:,"></head>
<body>
<button type="button" data-testid="save" onclick="console.error('Saving failed: the list is full'); fetch('/items?list=7').then((response) => response.text()).then(() => { document.querySelector('[data-testid=status]').textContent = 'answered' })">Save</button>
<p data-testid="status">waiting</p>
</body></html>`

/** Every node of a tree, in the page's order. */
function nodesOf(root: AgentTreeNode): AgentTreeNode[] {
  return [root, ...root.children.flatMap(nodesOf)]
}

// A JPEG's width in pixels, from its first start-of-frame segment, or undefined when the bytes hold none.
function jpegWidth(bytes: Uint8Array): number | undefined {
  let at = 2
  while (at + 9 <= bytes.length) {
    if (bytes[at] !== 0xff) return undefined
    const marker = bytes[at + 1] ?? 0
    const startsFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)
    if (startsFrame) return ((bytes[at + 7] ?? 0) << 8) | (bytes[at + 8] ?? 0)
    at += 2 + (((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0))
  }
  return undefined
}

// Reads a session's diagnostics until what they handed over, all reads together, holds what `done` looks for.
async function readUntil(session: AgentSession, done: (entries: readonly AgentDiagnostic[]) => boolean): Promise<AgentDiagnostic[]> {
  const entries: AgentDiagnostic[] = []
  const deadline = performance.now() + 10_000
  for (;;) {
    const read = session.diagnostics()
    assert.ok(read.ok, read.ok ? '' : read.failure.message)
    entries.push(...read.diagnostics.entries)
    if (done(entries)) return entries
    if (performance.now() > deadline) assert.fail(`the reads never held what was looked for: ${JSON.stringify(entries)}`)
    await sleep(50) // the browser tells of a response on its own time, which no call of Retest's waits for
  }
}

test('a session opened through a proxy sends its requests through it', async (t) => {
  if (!onChrome(t)) return
  const proxy = await startProxy()
  t.after(() => proxy.close())
  const app = await openApp(t, { requireHeader: PROXY_HEADER })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: app.url, proxy: { server: proxy.url, bypass: ['<-loopback>'] } })
  assertActed(await session.act({ kind: 'goto', url: '/device' }), 'opened the device page')
  await waitForText(session, { by: 'role', role: 'heading', name: 'Device' }, 'Device')
  const carried = proxy.requests().map(({ method, target }) => `${method} ${target}`)
  assert.ok(carried.includes(`GET ${app.url}/device`), `the proxy carried the page: ${JSON.stringify(carried)}`)
  assert.equal(app.refused(), 0, 'the app refused no request, so every one came through the proxy')
})

test("a session opened with a phone's screen shows the page that phone's user agent, touch screen and pixel ratio", async (t) => {
  if (!onChrome(t)) return
  const app = await openApp(t)
  const { host } = await agentHost(t)
  const userAgent = 'Mozilla/5.0 (Linux; Android 15; RetestPhone) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36'
  const emulation = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, touch: true, isMobile: true, userAgent }
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: app.url, emulation })
  assertActed(await session.act({ kind: 'goto', url: '/device' }), 'opened the device page')
  await waitForText(session, { by: 'testId', value: 'user-agent' }, userAgent)
  await waitForText(session, { by: 'testId', value: 'touch' }, 'true')
  await waitForText(session, { by: 'testId', value: 'pixel-ratio' }, '3')
  await waitForText(session, { by: 'testId', value: 'width' }, '390')
})

test('a secret given to the session fills a password field on its origins, is refused on another, and shows as its placeholder in the next look', async (t) => {
  if (!onChrome(t)) return
  const site = await servePages(t, { '/sign-in': passwordPage })
  const other = await servePages(t, { '/sign-in': passwordPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  const first = 'correct-horse-9'
  const replaced = 'battery-staple-2026'
  const field = { by: 'testId', value: 'password' } as const
  const length = { by: 'testId', value: 'length' } as const
  assert.deepEqual(session.setSecret('late', { secret: { value: first }, origins: [site.url] }), { ok: true })
  assertActed(await session.act({ kind: 'goto', url: '/sign-in' }), 'opened the sign-in page')
  assertActed(await session.act({ kind: 'fill', locator: field, value: { secret: 'late' } }), 'typed the secret given after the session opened')
  await waitForText(session, length, String(first.length))
  const look = await session.observeTree()
  assert.ok(look.ok, look.ok ? '' : look.failure.message)
  const echoed = nodesOf(look.tree.root).filter((node) => node.name === '{{late}}')
  assert.ok(echoed.length > 0, 'the page shows the secret, and the look its placeholder')
  assert.ok(echoed.every((node) => node.hidden?.includes('name') === true))
  assert.equal(JSON.stringify(look).includes(first), false, 'no part of the look holds the value')
  assertActed(await session.act({ kind: 'goto', url: `${other.url}/sign-in` }), 'opened the sign-in page of another origin')
  const refused = await session.act({ kind: 'fill', locator: field, value: { secret: 'late' } })
  assert.ok(!refused.result.ok, 'the secret may not be typed on another origin')
  assert.equal(refused.result.failure.class, 'not_actionable')
  assert.equal(refused.input, 'not_sent')
  await waitForText(session, length, '0')
  assert.deepEqual(session.setSecret('late', { secret: { value: replaced }, origins: [site.url, other.url] }), { ok: true })
  assertActed(await session.act({ kind: 'fill', locator: field, value: { secret: 'late' } }), 'typed the new value on the origin added')
  await waitForText(session, length, String(replaced.length))
  assert.deepEqual(session.setSecret('late', { origins: [site.url] }), { ok: true })
  const narrowed = await session.act({ kind: 'fill', locator: field, value: { secret: 'late' } })
  assert.ok(!narrowed.result.ok, 'the origin taken away refuses it again')
  assert.equal(narrowed.input, 'not_sent')
})

test('a JPEG frame source asked for a width hands over JPEGs no wider', async (t) => {
  if (!onChrome(t)) return
  const site = await servePages(t, { '/': growPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url, viewport: { width: 800, height: 600 } })
  assertActed(await session.act({ kind: 'goto', url: '/' }), 'opened the page')
  const granted = session.frameSource({ format: 'jpeg', quality: 50, maxWidth: 320 })
  assert.ok(granted.ok, granted.ok ? '' : granted.failure.message)
  const frames: CapturedFrame[] = []
  const started = await granted.source.start({ fps: 5, clock: () => Math.round(performance.now() * 1000), deliver: (frame) => frames.push(frame), ended: () => undefined, timeoutMs: defaultTimeouts.setup })
  assert.deepEqual(started, { ok: true, mode: 'screencast' })
  assertActed(await session.act({ kind: 'click', locator: { by: 'testId', value: 'grow' } }), 'changed the page')
  const deadline = performance.now() + 10_000
  while (frames.length === 0 && performance.now() < deadline) await sleep(50) // Chrome sends a frame when the page paints, which no call of Retest's announces
  await granted.source.stop(defaultTimeouts.cleanup)
  const [frame] = frames
  assert.ok(frame !== undefined, 'the source handed over a frame')
  assert.equal(frame.format, 'jpeg')
  assert.deepEqual([...frame.bytes.subarray(0, 3)], [0xff, 0xd8, 0xff], 'a JPEG as Chrome encoded it')
  const width = jpegWidth(frame.bytes)
  assert.ok(width !== undefined && width > 0 && width <= 320, `the frame is ${String(width)} pixels wide, and 320 were asked at most`)
})

test('after a click that logs an error and fetches an address, a read returns that error and that request, and the next read nothing new', async (t) => {
  if (!onChrome(t)) return
  const site = await servePages(t, { '/': savePage, '/items?list=7': 'seven items' })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/' }), 'opened the page')
  await readUntil(session, (entries) => entries.some((entry) => entry.kind === 'request' && entry.url === `${site.url}/`))
  assertActed(await session.act({ kind: 'click', locator: { by: 'testId', value: 'save' } }), 'clicked Save')
  await waitForText(session, { by: 'testId', value: 'status' }, 'answered')
  const fetched = `${site.url}/items?…`
  const caused = await readUntil(session, (entries) => {
    const request = entries.find((entry) => entry.kind === 'request' && entry.url === fetched)
    return request?.kind === 'request' && entries.some((entry) => entry.kind === 'response' && entry.requestId === request.requestId)
  })
  assert.ok(caused.some((entry) => entry.kind === 'console' && entry.level === 'error' && entry.text === 'Saving failed: the list is full'), `the error the click logged: ${JSON.stringify(caused)}`)
  const request = caused.find((entry) => entry.kind === 'request' && entry.url === fetched)
  assert.ok(request?.kind === 'request')
  assert.equal(request.method, 'GET')
  assert.ok(caused.some((entry) => entry.kind === 'response' && entry.requestId === request.requestId && entry.status === 200), 'the answer names its request')
  assert.equal(caused.some((entry) => entry.kind === 'request' && entry.url === `${site.url}/`), false, 'what the page did as it opened was in the read before')
  const next = session.diagnostics()
  assert.ok(next.ok, next.ok ? '' : next.failure.message)
  assert.deepEqual(next.diagnostics.entries, [], 'nothing new arrived')
  assert.equal(next.diagnostics.entriesDropped, 0)
})

test("a secret given to one owner's session is no secret to another owner's session of the same host, which learns nothing of it", async (t) => {
  if (!onChrome(t)) return
  const value = 'a-secret-value-7'
  const site = await servePages(t, { '/sign-in': passwordPage })
  const shownPage = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Shown</title><link rel="icon" href="data:,"></head><body><p data-testid="shown">Your code is ${value}</p></body></html>`
  const other = await servePages(t, { '/sign-in': passwordPage, '/shown': shownPage })
  const { host } = await agentHost(t)
  const mine = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  const theirs = await openOn(host, { owner: 'agent-2', app: 'web', purpose: 'discovery', baseUrl: other.url })
  const field = { by: 'testId', value: 'password' } as const
  const length = { by: 'testId', value: 'length' } as const
  assert.deepEqual(mine.setSecret('a-password', { secret: { value }, origins: [site.url] }), { ok: true })
  assertActed(await mine.act({ kind: 'goto', url: '/sign-in' }), 'opened the first sign-in page')
  assertActed(await theirs.act({ kind: 'goto', url: '/sign-in' }), 'opened the second sign-in page')
  assertActed(await mine.act({ kind: 'fill', locator: field, value: { secret: 'a-password' } }), 'the session it was given types it')
  await waitForText(mine, length, String(value.length))
  const refused = await theirs.act({ kind: 'fill', locator: field, value: { secret: 'a-password' } })
  const unknown = await theirs.act({ kind: 'fill', locator: field, value: { secret: 'never-given' } })
  assert.ok(!refused.result.ok && !unknown.result.ok, 'the other session types neither')
  assert.equal(refused.input, 'not_sent')
  assert.equal(refused.result.failure.message, unknown.result.failure.message.replace('never-given', 'a-password'), 'it is refused as a name never given')
  assert.equal(refused.result.failure.message.includes(site.url), false, "the refusal names none of the first session's origins")
  await waitForText(theirs, length, '0')
  assertActed(await theirs.act({ kind: 'goto', url: '/shown' }), 'opened a page of the second site that shows the same text')
  const shown = await theirs.observe({ by: 'testId', value: 'shown' })
  assert.ok(shown.ok, shown.ok ? '' : shown.failure.message)
  assert.equal(shown.look.observation.text, `Your code is ${value}`, "the second owner's page text comes back unchanged")
  const guessed = await theirs.observe({ by: 'text', text: value, exact: false })
  assert.ok(guessed.ok, "a locator holding the first owner's secret is a locator like any other")
  assert.equal(guessed.look.observation.count, 1)
  assert.deepEqual(guessed.look.locator, { by: 'text', text: value, exact: false }, 'and comes back as it was written')
  const tree = await theirs.observeTree()
  assert.ok(tree.ok, tree.ok ? '' : tree.failure.message)
  for (const answer of [shown, guessed, tree]) assert.equal(/\{\{|a-password/.test(JSON.stringify(answer)), false, 'no placeholder, and no name of the secret')
})

test('a secret is typed into a password field, refused for a text field, and stopped for a field that stops being a password field', async (t) => {
  if (!onChrome(t)) return
  const site = await servePages(t, { '/': fieldsPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  const value = 'correct-horse-9'
  const typed = { by: 'testId', value: 'typed' } as const
  assert.deepEqual(session.setSecret('late', { secret: { value }, origins: [site.url] }), { ok: true })
  assertActed(await session.act({ kind: 'goto', url: '/' }), 'opened the fields')
  const search = await session.act({ kind: 'fill', locator: { by: 'testId', value: 'search' }, value: { secret: 'late' } })
  assert.ok(!search.result.ok, 'a text field takes no secret')
  assert.equal(search.result.failure.class, 'unsupported')
  assert.equal(search.result.failure.details?.['refused'], 'not-password')
  assert.equal(search.input, 'not_sent')
  await waitForText(session, typed, 'nothing')
  const turncoat = await session.act({ kind: 'fill', locator: { by: 'testId', value: 'turncoat' }, value: { secret: 'late' } })
  assert.ok(!turncoat.result.ok, 'a field that becomes a text field as it takes the focus takes no secret')
  const stopped = turncoat.result.failure.details?.['check'] === 'password-field' || turncoat.result.failure.details?.['refused'] === 'not-password'
  assert.ok(stopped, `refused for the kind of field: ${turncoat.result.failure.message}`)
  await waitForText(session, typed, 'nothing')
  const late = await session.act({ kind: 'fill', locator: { by: 'testId', value: 'late' }, value: { secret: 'late' } })
  assert.ok(!late.result.ok, 'a field the page makes a text field in its own listener for the text takes no secret')
  assert.equal(late.result.failure.details?.['check'], 'password-field', 'only the check as the text arrives can refuse it')
  await waitForText(session, typed, 'nothing')
  const left = await session.observe({ by: 'testId', value: 'late' })
  assert.ok(left.ok, left.ok ? '' : left.failure.message)
  assert.equal(left.look.observation.value, '', 'the text field holds none of the text')
  assertActed(await session.act({ kind: 'fill', locator: { by: 'testId', value: 'password' }, value: { secret: 'late' } }), 'typed into the password field')
  await waitForText(session, typed, `password ${value.length}`)
  assertActed(await session.act({ kind: 'press', locator: { by: 'testId', value: 'password' }, key: 'ArrowLeft' }), 'moved the caret in the password field')
  assertActed(await session.act({ kind: 'press', locator: { by: 'testId', value: 'password' }, key: 'x' }), 'typed a key of its own into it')
  await waitForText(session, typed, `password ${value.length + 1}`)
  const held = await session.observe({ by: 'testId', value: 'password' })
  assert.ok(held.ok, held.ok ? '' : held.failure.message)
  assert.equal(held.look.observation.value, null, 'a look gives no value of a password field, however its value was changed')
  assertActed(await session.act({ kind: 'fill', locator: { by: 'testId', value: 'search' }, value: 'plain words' }), 'plain text still goes into a text field')
  await waitForText(session, typed, 'search 11')
})

test('a session gives one live frame source at a time, and starts another once the first has stopped or failed to start', async (t) => {
  if (!onChrome(t)) return
  const site = await servePages(t, { '/': growPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/' }), 'opened the page')
  const clock = (): number => Math.round(performance.now() * 1000)
  const failing = session.frameSource()
  assert.ok(failing.ok, failing.ok ? '' : failing.failure.message)
  const failed = await failing.source.start({ fps: 0, clock, deliver: () => undefined, ended: () => undefined, timeoutMs: defaultTimeouts.setup })
  assert.equal(failed.ok, false, 'a capture needs a cadence above 0')
  const first = session.frameSource()
  assert.ok(first.ok, first.ok ? '' : `a source whose start failed is live no more: ${first.failure.message}`)
  const capture = { fps: 5, clock, deliver: () => undefined, ended: () => undefined, timeoutMs: defaultTimeouts.setup }
  assert.deepEqual(await first.source.start(capture), { ok: true, mode: 'screencast' })
  assert.equal((await first.source.start(capture)).ok, false, 'a source captures once')
  const second = session.frameSource({ format: 'png' })
  assert.ok(!second.ok, 'a second source is refused while the first is live, a second start of the first included')
  assert.equal(second.failure.details?.['refused'], 'frame-source-live')
  await first.source.stop(defaultTimeouts.cleanup)
  const third = session.frameSource({ format: 'png' })
  assert.ok(third.ok, third.ok ? '' : third.failure.message)
  const frames: CapturedFrame[] = []
  assert.deepEqual(await third.source.start({ fps: 5, clock, deliver: (frame) => frames.push(frame), ended: () => undefined, timeoutMs: defaultTimeouts.setup }), { ok: true, mode: 'screencast' })
  assertActed(await session.act({ kind: 'click', locator: { by: 'testId', value: 'grow' } }), 'changed the page')
  const deadline = performance.now() + 10_000
  while (frames.length === 0 && performance.now() < deadline) await sleep(50) // Chrome sends a frame when the page paints, which no call of Retest's announces
  await third.source.stop(defaultTimeouts.cleanup)
  const [frame] = frames
  assert.ok(frame !== undefined, 'the source started after the first stopped handed over a frame')
  assert.equal(frame.format, 'png')
  assert.deepEqual([...frame.bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
})

test('a dialog that showed a value before it became a secret names its placeholder in the next answer', async (t) => {
  if (!onChrome(t)) return
  const site = await servePages(t, { '/': dialogPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  assertActed(await session.act({ kind: 'goto', url: '/' }), 'opened the page')
  assertActed(await session.act({ kind: 'click', locator: { by: 'testId', value: 'show' } }), 'clicked Show')
  const deadline = performance.now() + 10_000
  while (session.answeredDialogs.length === 0 && performance.now() < deadline) await sleep(50) // the page shows its alert on a timer of its own, which no call of Retest's waits for
  assert.equal(session.answeredDialogs[0]?.message, 'Your code is tiger-lily-42', 'no secret held the value when it showed')
  assert.deepEqual(session.setSecret('late', { secret: { value: 'tiger-lily-42' }, origins: [site.url] }), { ok: true })
  const looked = await session.observePage()
  assert.ok(looked.ok, looked.ok ? '' : looked.failure.message)
  const [named] = looked.dialogs ?? []
  assert.ok(named !== undefined, 'the next answer names the dialog')
  assert.equal(named.message, 'Your code is {{late}}')
  assert.equal(JSON.stringify(looked).includes('tiger-lily-42'), false)
  assert.equal(session.answeredDialogs[0]?.message, 'Your code is {{late}}')
})
