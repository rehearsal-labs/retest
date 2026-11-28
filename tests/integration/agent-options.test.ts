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
// secret the host sets after the session opened is typed on the origins that stand at each fill, refused on another, and
// shows as its placeholder in the next look at the whole page; a JPEG frame source asked for a width hands over JPEGs no
// wider; and what a click made the page log and fetch comes back in the read after it, and nothing new in the next one.
// Other engines refuse or lack these by name, as the unit tests show; each case here skips them by name.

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

test('a secret set after the session opened fills a password field on its origins, is refused on another, and shows as its placeholder in the next look', async (t) => {
  if (!onChrome(t)) return
  const site = await servePages(t, { '/sign-in': passwordPage })
  const other = await servePages(t, { '/sign-in': passwordPage })
  const { host } = await agentHost(t)
  const session = await openOn(host, { app: 'web', purpose: 'discovery', baseUrl: site.url })
  const first = 'correct-horse-9'
  const replaced = 'battery-staple-2026'
  const field = { by: 'testId', value: 'password' } as const
  const length = { by: 'testId', value: 'length' } as const
  assert.deepEqual(host.setSecret('late', { secret: { value: first } }), { ok: true })
  assertActed(await session.act({ kind: 'goto', url: '/sign-in' }), 'opened the sign-in page')
  assertActed(await session.act({ kind: 'fill', locator: field, value: { secret: 'late' } }), 'typed the secret set after the session opened')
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
  assert.deepEqual(host.setSecret('late', { secret: { value: replaced }, origins: [other.url] }), { ok: true })
  assertActed(await session.act({ kind: 'fill', locator: field, value: { secret: 'late' } }), 'typed the new value on the origin added')
  await waitForText(session, length, String(replaced.length))
  assert.deepEqual(host.setSecret('late', { origins: [] }), { ok: true })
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
