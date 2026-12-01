import type { TestContext } from 'node:test'
import type { OwnedBrowser } from '../../src/browser/contract.ts'
import type { DiagnosticSink } from '../../src/diagnostics/observations.ts'
import type { Schema } from '../../src/protocol/schema.ts'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { AttemptDiagnostics } from '../../src/diagnostics/attempt.ts'
import { defaultDiagnosticsPolicy } from '../../src/diagnostics/policy.ts'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { s } from '../../src/protocol/schema.ts'
import { closeMs, observeUntil, setupMs } from './browser-harness.ts'

// Capture on Playwright's Firefox, alone: a page's requests through the attempt that owns its capture, and its console
// (C-101, D33): the page's messages are recorded, a logged object reads only as JSHandle@object, and the page's own
// getter on it is never run by Retest's capture.
const secret = 'kestrel-4417-orchid'

type Site = { url: string; refused: string; hits: (path: string) => number }

async function probeFolder(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'retest-firefox-console-test-'))
}

// A site that answers 404, 500, a redirect of two hops, a request it never answers, and a page that makes them all.
async function site(t: TestContext): Promise<Site> {
  const seen = new Map<string, number>()
  const closed = createServer()
  await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve))
  const closedAddress = closed.address()
  const refused = typeof closedAddress === 'object' && closedAddress !== null ? `http://127.0.0.1:${closedAddress.port}/refused` : ''
  await new Promise<void>((resolve) => closed.close(() => resolve()))
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname
    seen.set(path, (seen.get(path) ?? 0) + 1)
    const answer = (status: number, body: string, headers: Record<string, string> = {}) => {
      response.writeHead(status, { 'content-type': 'text/html', ...headers })
      response.end(body)
    }
    if (path === '/') {
      answer(200, `<!doctype html><title>untouched</title><p data-testid="done"></p><script>
        const logged = { plain: 1 };
        Object.defineProperty(logged, 'tripwire', { enumerable: true, get() { document.title = 'getter ran'; return 2 } });
        console.log('object', logged);
        console.error('a page error with ${secret}');
        fetch('/hang').catch(() => {});
        Promise.allSettled([fetch('/missing'), fetch('/broken'), fetch(${JSON.stringify(refused)}), fetch('/first'), fetch('/items/${secret}?token=${secret}')])
          .then(() => { document.querySelector('[data-testid=done]').textContent = 'done' });
      </script>`)
      return
    }
    if (path === '/hang') return
    if (path === '/missing') return answer(404, 'missing')
    if (path === '/broken') return answer(500, 'broken')
    if (path === '/first') return answer(302, '', { location: '/second' })
    if (path === '/second') return answer(302, '', { location: '/final' })
    answer(200, 'ok', { 'content-type': 'text/plain' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  const url = typeof address === 'object' && address !== null ? `http://127.0.0.1:${address.port}` : ''
  return { url, refused, hits: (path) => seen.get(path) ?? 0 }
}

const consoleSaid = 'records the console, an object as an object only'

test(`Firefox's capture records a page's requests, a 404 and a 500 apart from a refused connection, both redirect hops and the request that never ended, holds no secret, ${consoleSaid}, and never runs the page's getter`, async (t) => {
  const folder = await probeFolder()
  const served = await site(t)
  const logFile = join(folder, 'browser.log')
  const browser: OwnedBrowser = await launchPlaywright({ engine: 'firefox', headless: true, logFile }, setupMs)
  t.after(async () => { await browser.close(closeMs); await rm(folder, { recursive: true, force: true }) })
  const page = await browser.newPage({ baseUrl: served.url }, setupMs)
  t.after(() => page.dispose(closeMs))
  const redactor = new Redactor()
  redactor.learn('password', secret)
  const written = new Map<string, string>()
  const diagnostics = new AttemptDiagnostics({
    policy: defaultDiagnosticsPolicy,
    redactor,
    writeArtifact: (path, bytes) => void written.set(path, Buffer.from(bytes).toString('utf8')),
    emit: () => {},
    testId: 'firefox.retest.ts > captures',
    attemptId: 'k3v9q0x2mb',
    variant: { web: 'firefox' },
    named: true,
  })
  const runtime = { kind: 'web' as const, engine: 'firefox' as const, product: browser.product, version: browser.version, executablePath: browser.executablePath, processIds: [browser.pid] }
  const session = { sessionId: 'k3v9q0x2mb:web', owner: { runId: 'run', testId: 'firefox.retest.ts > captures', attemptId: 'k3v9q0x2mb', app: 'web' }, runtime }
  const collect = page.collectDiagnostics
  assert.ok(collect !== undefined, 'the Firefox page collects diagnostics')
  await diagnostics.start([{ app: 'web', page: { collectDiagnostics: (sink: DiagnosticSink, timeoutMs: number) => collect.call(page, sink, timeoutMs) }, session }], 5000)
  assert.ok((await page.execute({ kind: 'goto', url: '/' }, setupMs)).ok)
  await observeUntil(page, 'done', (seen) => seen.text === 'done')
  await observeUntil(page, 'done', () => served.hits('/hang') === 1 && served.hits('/final') === 1)
  const looked = await page.execute({ kind: 'observePage' }, setupMs)
  assert.ok(looked.ok && looked.kind === 'observePage')
  assert.equal(looked.observation.title, 'untouched', "capture never ran the getter of the object the page logged")
  const finished = diagnostics.finish('attempt_ended')
  const [summary] = finished.summaries
  assert.equal(summary?.console.state, 'complete', JSON.stringify(summary?.console))
  assert.equal(summary?.network.state, 'complete', JSON.stringify(summary?.network))
  const artifact = [...written.values()].join('')
  assert.doesNotMatch(artifact, new RegExp(secret), 'no secret reaches the artifact')
  assert.doesNotMatch(artifact, /token=/, 'no query reaches the artifact')
  const records = artifact.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
  const messages = records.filter((record) => record['type'] === 'console').map((record) => (record['text'] as { text: string }).text)
  assert.ok(messages.includes('object JSHandle@object'), `the logged object reads as an object only: ${JSON.stringify(messages)}`)
  assert.ok(messages.includes('a page error with {{password}}'), 'the message holds the secret by its name')

  const requests = records.filter((record) => record['type'] === 'network.request')
  const idOf = (path: string, nth = 0) => requests.filter((record) => new URL(String(record['url'])).pathname === path)[nth]?.['requestId']
  const of = (type: string, id: unknown) => records.find((record) => record['type'] === type && record['requestId'] === id)
  await t.test('the document is the navigation, and every request is the main frame', () => {
    const document = requests.find((record) => new URL(String(record['url'])).pathname === '/')
    assert.equal(document?.['resourceType'], 'Document')
    for (const request of requests) assert.equal(request['frame'], 'main')
  })
  await t.test('a 404 and a 500 are responses that finished, and the refused connection failed with no status', () => {
    assert.equal(of('network.response', idOf('/missing'))?.['status'], 404)
    assert.equal(of('network.response', idOf('/broken'))?.['status'], 500)
    assert.ok(of('network.finished', idOf('/missing')) !== undefined && of('network.finished', idOf('/broken')) !== undefined)
    const refused = requests.find((record) => String(record['url']).startsWith(served.refused))?.['requestId']
    assert.equal(of('network.response', refused), undefined)
    assert.match(String(of('network.failed', refused)?.['reason']), /CONNECTION_REFUSED/)
  })
  await t.test('a redirect of two hops is three requests, each response naming the next', () => {
    const first = idOf('/first')
    const second = idOf('/second')
    const final = idOf('/final')
    assert.ok(first !== undefined && second !== undefined && final !== undefined, JSON.stringify(requests.map((record) => record['url'])))
    assert.equal(of('network.response', first)?.['redirectedTo'], second)
    assert.equal(of('network.response', second)?.['redirectedTo'], final)
    assert.equal(of('network.request', final)?.['redirectedFrom'], second)
    assert.equal(of('network.response', final)?.['status'], 200)
  })
  await t.test('the request that never ended is marked pending when the attempt ended', () => {
    const pending = of('network.pending', idOf('/hang'))
    assert.equal(pending?.['reason'], 'attempt_ended')
  })
  await t.test('the request whose path held the secret is kept with the secret redacted and no query', () => {
    const kept = requests.find((record) => String(record['url']).includes('/items/'))
    assert.ok(kept !== undefined)
    assert.match(String(kept['url']), /\/items\/\{\{password\}\}\?…$/, 'the secret is named by its placeholder, and the query is cut and marked')
  })
})
