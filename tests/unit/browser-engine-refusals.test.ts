import type { TestContext } from 'node:test'
import type { BrowserCommand } from '../../src/browser/contract.ts'
import type { ScriptedBuild } from './webkit-scripted-inspector.ts'
import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import { BidiClient } from '../../src/browser/firefox/bidi-client.ts'
import { FirefoxPage } from '../../src/browser/firefox/page.ts'
import { WebKitPage } from '../../src/browser/webkit/page.ts'
import { Deadline } from '../../src/protocol/deadline.ts'
import { ScriptedBidi } from './firefox-scripted-bidi.ts'
import { scriptedBuild } from './webkit-scripted-inspector.ts'

// A double click and a click at a point are Chromium's. Firefox and WebKit refuse each by name, as `unsupported`, before
// any input, and never send a double click as one click. Each page is set up over its scripted protocol, as its own
// unit tests set it up.

const doubleClick: BrowserCommand = { kind: 'click', locator: { by: 'testId', value: 'row' }, clickCount: 2 }
const clickAt: BrowserCommand = { kind: 'clickAt', x: 120, y: 48 }

function refusals(engine: string) {
  return {
    double: { ok: false, failure: { class: 'unsupported', message: `A double click is not available on ${engine} yet. Retest double-clicks on Chrome, Chromium and Edge.`, details: { inputSent: false } } },
    point: { ok: false, failure: { class: 'unsupported', message: `A click at a point is not available on ${engine} yet. Retest clicks at a point on Chrome, Chromium and Edge.`, details: { inputSent: false } } },
  }
}

describe('the Firefox page', () => {
  const context = 'tab-1'
  let endpoint: ScriptedBidi
  let client: BidiClient
  let tabs = 0

  before(async () => {
    endpoint = await ScriptedBidi.start()
    client = await BidiClient.connect(endpoint.url, { timeoutMs: 2000, onDiagnostic: () => {} })
  })

  after(async () => {
    client.close()
    await endpoint.close()
  })

  beforeEach(() => {
    endpoint.sent.length = 0
    endpoint.accept('session.subscribe', 'session.unsubscribe', 'script.removePreloadScript', 'browser.removeUserContext', 'browsingContext.setViewport', 'browser.setDownloadBehavior')
    endpoint.on('script.addPreloadScript', () => ({ result: { script: 'preload-1' } }))
    endpoint.on('browsingContext.getTree', () => ({ result: { contexts: [{ context, url: 'about:blank', children: [], userContext: 'user-1' }] } }))
    endpoint.on('script.callFunction', (params) => {
      if (!String(params['functionDeclaration']).startsWith('async function retestCall')) {
        if (String(params['functionDeclaration']).startsWith('(changed, documented)')) documented('about:blank')
        return { result: { type: 'success', realm: 'realm', result: { type: 'undefined' } } }
      }
      return { result: { type: 'exception', realm: 'realm', exceptionDetails: { text: 'scripted' } } }
    })
  })

  // What the document's own script tells when it commits: the address, on its user context's channel, from the tab.
  function documented(url: string): void {
    endpoint.emit('script.message', { channel: `retest-documented-user-${tabs}`, data: { type: 'string', value: url }, source: { realm: 'realm', context } })
  }

  async function page(): Promise<FirefoxPage> {
    tabs += 1
    return FirefoxPage.open({ client, context, userContext: `user-${tabs}`, baseUrl: 'http://127.0.0.1:4173', emulation: undefined, restoredOrigins: [], onListenerError: () => {} }, new Deadline(2000))
  }

  test('refuses a double click and a click at a point by name, sending no input', async () => {
    const opened = await page()
    const expected = refusals('Firefox')
    const doubled = await opened.dispatch(doubleClick, 1000)
    assert.deepEqual(doubled, { result: expected.double, input: 'not_sent' })
    const pointed = await opened.dispatch(clickAt, 1000)
    assert.deepEqual(pointed, { result: expected.point, input: 'not_sent' })
    assert.equal(endpoint.commands('input.performActions').length, 0)
    await opened.dispose(1000)
  })
})

describe('the WebKit page', () => {
  function openPage(t: TestContext): { build: ScriptedBuild; page: WebKitPage } {
    const build = scriptedBuild(t)
    const page = new WebKitPage({
      connection: build.connection,
      pageProxyId: '7',
      browserContextId: 'context-1',
      setup: { baseUrl: 'http://app.test', screen: { viewport: { width: 640, height: 480 }, deviceScaleFactor: 2, userAgent: 'Retest agent' }, restoredOrigins: [] },
      openSidePage: async () => assert.fail('no side page is opened'),
      onListenerError: (error) => assert.fail(String(error)),
    })
    t.after(() => page.markClosed('the test ended'))
    build.serve((command) => {
      if (command.method === 'Page.getResourceTree') return { frameTree: { frame: { id: 'frame-1', url: 'about:blank', loaderId: 'L0', securityOrigin: '', mimeType: 'text/html' }, resources: [] } }
      if (command.method === 'Runtime.evaluate') return { result: { type: 'boolean', value: true } }
      return {}
    })
    build.proxyEvent('7', 'Target.targetCreated', { targetInfo: { targetId: 'page-8', type: 'page', isPaused: true } })
    return { build, page }
  }

  test('refuses a double click and a click at a point by name, sending no input', { timeout: 10_000 }, async (t) => {
    const { build, page } = openPage(t)
    await page.ready
    const expected = refusals('WebKit')
    assert.deepEqual(await page.dispatch(doubleClick, 1000), { result: expected.double, input: 'not_sent' })
    assert.deepEqual(await page.dispatch(clickAt, 1000), { result: expected.point, input: 'not_sent' })
    assert.deepEqual(build.received.filter(({ method }) => method.startsWith('Input.')), [])
  })
})
