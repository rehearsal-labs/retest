import type { OwnedPage, RequestResult } from '../../src/browser/contract.ts'
import type { DialogArming } from '../../src/browser/dialogs.ts'
import type { RouteRefusal, RouteRemoval } from '../../src/browser/routes.ts'
import type { EventBody } from '../../src/protocol/events.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { ParentMessage } from '../../src/protocol/messages.ts'
import type { RoutePattern, RouteRequest, RouteScope } from '../../src/protocol/routes.ts'
import type { TestHost } from '../../src/runner/dialogs.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { playwrightCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { childMessageSchema } from '../../src/protocol/messages.ts'
import { parse } from '../../src/protocol/schema.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { TestDialogs } from '../../src/runner/dialogs.ts'
import { TestRoutes } from '../../src/runner/routes.ts'
import { FakeBrowser, FakePage } from '../support/fake-browser.ts'

// The parent's side of lane D4 over a scripted host: a wait set up before its action (C-032) is armed on a page that
// declares it and refused by name on one of Retest's own drivers; routes of a page's context, `unrouteAll` and a URL
// pattern reach a page of the Playwright driver as they were asked (C-041, C-042), and a page of Retest's own drivers
// refuses them by name and checks the rest in the words it always used.

const browser = new FakeBrowser({}, { executablePath: '/fake/chromium', logFile: '/dev/null', headless: true })

// A page of Retest's own drivers, as far as routes go: what it was asked, and the routes it held.
class OwnDriverPage extends FakePage {
  readonly asked: string[] = []

  async addRoute(pattern: RoutePattern): Promise<RequestResult> {
    this.asked.push(`add ${JSON.stringify(pattern)}`)
    return { ok: true }
  }

  async removeRoute(pattern: RoutePattern): Promise<RouteRemoval> {
    this.asked.push(`remove ${JSON.stringify(pattern)}`)
    return { ok: true, removed: 1 }
  }

  armDialog(): DialogArming {
    return { ok: true, opened: new Promise(() => undefined) }
  }
}

// A page of the Playwright driver, as far as routes and waits go: it declares both, and takes away what it holds.
class PlaywrightDriverPage extends OwnDriverPage {
  readonly waitsForEvents = true
  #held = 0

  async addRouteIn(scope: RouteScope, pattern: RoutePattern): Promise<RequestResult> {
    this.asked.push(`add ${scope} ${JSON.stringify(pattern)}`)
    this.#held += 1
    return { ok: true }
  }

  async removeRoutesIn(scope: RouteScope, pattern: RoutePattern | undefined): Promise<RouteRemoval> {
    this.asked.push(`remove ${scope} ${pattern === undefined ? 'all' : JSON.stringify(pattern)}`)
    const removed = pattern === undefined ? this.#held : 0
    this.#held -= removed
    return { ok: true, removed }
  }
}

type Scripted = { host: TestHost; sent: ParentMessage[]; emitted: EventBody[]; observed: Failure[] }

function scriptedHost(page: OwnedPage): Scripted {
  const sent: ParentMessage[] = []
  const emitted: EventBody[] = []
  const observed: Failure[] = []
  const host: TestHost = {
    testId: 'test-1',
    attemptId: 'attempt-1',
    timeouts: defaultTimeouts,
    page: (app) => (app === 'web' ? page : undefined),
    refusal: () => undefined,
    remainingMs: () => undefined,
    answerable: () => true,
    commandsSent: () => true,
    stepId: () => undefined,
    send: (message) => sent.push(message),
    emit: (body) => emitted.push(body),
    observe: (problem) => observed.push(problem),
    violation: (problem) => assert.fail(problem),
    redact: (text) => text,
  }
  return { host, sent, emitted, observed }
}

async function settledWork(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve))
}

async function changed(page: OwnedPage, requests: readonly RouteRequest[]): Promise<Scripted> {
  const scripted = scriptedHost(page)
  const routes = new TestRoutes(scripted.host)
  for (const [index, request] of requests.entries()) {
    routes.receive({ type: 'route', testId: 'test-1', attemptId: 'attempt-1', id: index + 1, app: 'web', request, timeoutMs: 1000 })
    await settledWork()
  }
  return scripted
}

describe('a wait set up before its action, in the parent', () => {
  test("is armed on a page that declares it, and refused by name on a page of Retest's own drivers", () => {
    const armed = scriptedHost(new PlaywrightDriverPage(browser, {}))
    new TestDialogs(armed.host).receive({ type: 'dialog', testId: 'test-1', attemptId: 'attempt-1', id: 1, app: 'web', request: { kind: 'wait', waitForEvent: true }, timeoutMs: 1000 })
    assert.deepEqual(armed.sent, [{ type: 'dialog-result', id: 1, answer: { kind: 'armed' } }])

    const own = scriptedHost(new OwnDriverPage(browser, {}))
    const dialogs = new TestDialogs(own.host)
    dialogs.receive({ type: 'dialog', testId: 'test-1', attemptId: 'attempt-1', id: 1, app: 'web', request: { kind: 'wait', waitForEvent: true }, timeoutMs: 1000 })
    // The one error, naming the capability the wait stands on.
    const refused: Failure = {
      class: 'unsupported',
      message: "Not supported: dialogs\nThe fake browser cannot wait for one with page.waitForEvent('dialog'), set up before its action.\nWrap the action that opens it instead: page.dialog(() => button.click()).",
      details: { capability: 'dialogs', driver: 'playwright', drives: 'chromium', inputSent: false },
    }
    assert.deepEqual(own.sent, [{ type: 'dialog-result', id: 1, answer: { kind: 'failed', failure: refused } }])
    assert.deepEqual(own.observed, [refused], "the refusal is the parent's own failure")
    dialogs.receive({ type: 'dialog', testId: 'test-1', attemptId: 'attempt-1', id: 2, app: 'web', request: { kind: 'wait' }, timeoutMs: 1000 })
    assert.deepEqual(own.sent.at(-1), { type: 'dialog-result', id: 2, answer: { kind: 'armed' } }, 'the wrapping form is armed as before')
  })
})

describe("routes, in the parent", () => {
  test('a page of the Playwright driver is given every form, of the page or of its context, and an unrouteAll of none passes', async () => {
    const page = new PlaywrightDriverPage(browser, {})
    const urlPattern = { protocol: '*', username: '*', password: '*', hostname: '*', port: '*', pathname: '/api/*', search: '*', hash: '*' }
    const scripted = await changed(page, [
      { kind: 'add', pattern: '/api/tasks', answer: { status: 99 } },
      { kind: 'add', pattern: { urlPattern }, answer: { body: '' }, scope: 'context' },
      { kind: 'removeAll', scope: 'context' },
      { kind: 'removeAll', scope: 'context' },
      { kind: 'remove', pattern: '/api/tasks', scope: 'context' },
    ])
    assert.deepEqual(page.asked, ['add page "/api/tasks"', `add context ${JSON.stringify({ urlPattern })}`, 'remove context all', 'remove context all', 'remove context "/api/tasks"'])
    assert.deepEqual(
      scripted.sent.map((message) => (message.type === 'route-result' ? message.answer : message.type)),
      [
        { ok: true, kind: 'added' },
        { ok: true, kind: 'added' },
        { ok: true, kind: 'removed', removed: 2 },
        { ok: true, kind: 'removed', removed: 0 },
        {
          ok: false,
          failure: { class: 'usage', message: "context.unroute('/api/tasks') matches no route of this page's browser context. Pass the pattern the route was added with, as it was written.", details: { removed: 0 } },
        },
      ],
    )
    assert.deepEqual(
      scripted.emitted.map((event) => (event.type === 'route' ? [event.operation, event.pattern, event.scope, event.removed] : event.type)),
      [
        ['add', "'/api/tasks'", undefined, undefined],
        ['add', "new URLPattern({ pathname: '/api/*' })", 'context', undefined],
        ['removeAll', '', 'context', 2],
        ['removeAll', '', 'context', 0],
        ['remove', "'/api/tasks'", 'context', undefined],
      ],
    )
  })

  test("a page of Retest's own drivers refuses by name what it never built, and checks the rest in its own words", async () => {
    const page = new OwnDriverPage(browser, {})
    const scripted = await changed(page, [
      { kind: 'add', pattern: '**/api', answer: {}, scope: 'context' },
      { kind: 'removeAll' },
      { kind: 'add', pattern: '/api/tasks', answer: {} },
      { kind: 'add', pattern: '**/api', answer: { status: 600 } },
      { kind: 'add', pattern: '**/api', answer: { status: 404 } },
      { kind: 'remove', pattern: '**/api' },
    ])
    assert.deepEqual(page.asked, ['add "**/api"', 'remove "**/api"'], 'only what the driver takes reached it')
    assert.deepEqual(
      scripted.sent.map((message) => (message.type === 'route-result' ? (message.answer.ok ? message.answer.kind : `${message.answer.failure.class}: ${message.answer.failure.message}`) : message.type)),
      [
        'unsupported: Not supported: routes\nThe fake browser cannot run context.route(), which only the Playwright driver runs.\nUse page.route() on each page instead.',
        'unsupported: Not supported: routes\nThe fake browser cannot run page.unrouteAll(), which only the Playwright driver runs.\nTake the routes away one pattern at a time with page.unroute().',
        "usage: page.route() matches the whole address, received '/api/tasks'. Start it with ** or a scheme, such as '**/api/tasks'.",
        'usage: page.route() takes status as a whole number from 200 to 599, received 600.',
        'added',
        'removed',
      ],
    )
  })
})

describe('the new forms on the wire', () => {
  const scope = { testId: 'test-1', attemptId: 'attempt-1', id: 1, app: 'web', timeoutMs: 1000 }
  const urlPattern = { protocol: '*', username: '*', password: '*', hostname: '*', port: '*', pathname: '/api/*', search: '*', hash: '*' }

  test('cross as data with their validation', () => {
    for (const message of [
      { type: 'dialog', ...scope, request: { kind: 'wait', waitForEvent: true } },
      { type: 'popup', ...scope, request: { kind: 'wait', waitForEvent: true } },
      { type: 'files', testId: 'test-1', attemptId: 'attempt-1', id: 1, timeoutMs: 1000, request: { kind: 'chooser', app: 'web', waitForEvent: true } },
      { type: 'route', ...scope, request: { kind: 'add', pattern: { urlPattern }, answer: { status: 99 }, scope: 'context' } },
      { type: 'route', ...scope, request: { kind: 'removeAll' } },
    ]) {
      assert.equal(parse(childMessageSchema, message).ok, true, JSON.stringify(message))
    }
  })

  test('and an unknown form is still refused', () => {
    for (const message of [
      { type: 'dialog', ...scope, request: { kind: 'wait', waitForEvent: false } },
      { type: 'dialog', ...scope, request: { kind: 'wait', predicate: 'message === "Saved"' } },
      { type: 'route', ...scope, request: { kind: 'removeAll', pattern: '**' } },
      { type: 'route', ...scope, request: { kind: 'add', pattern: '**', answer: {}, scope: 'page' } },
      { type: 'route', ...scope, request: { kind: 'add', pattern: { urlPattern: { ...urlPattern, pathname: 7 } }, answer: {} } },
      { type: 'route', ...scope, request: { kind: 'add', pattern: { handler: 'fulfil' }, answer: {} } },
    ]) {
      assert.equal(parse(childMessageSchema, message).ok, false, JSON.stringify(message))
    }
  })
})

// Lane D7, review finding 13: a route's answer the browser refused names the engine the page runs on.
describe('a route answer the browser refused', () => {
  test('names the engine in use, not Chrome', () => {
    let tell: ((refusal: RouteRefusal) => void) | undefined
    class FirefoxPage extends PlaywrightDriverPage {
      onRouteRefused(listener: (refusal: RouteRefusal) => void): () => void {
        tell = listener
        return () => undefined
      }
    }
    const firefox = new FakeBrowser({ capabilities: playwrightCapabilities('firefox', 'linux') }, { executablePath: '/fake/firefox', logFile: '/dev/null', headless: true })
    const scripted = scriptedHost(new FirefoxPage(firefox, {}))
    new TestRoutes(scripted.host).watch('web', scripted.host.page('web') ?? assert.fail('the page'))
    tell?.({ pattern: "'**/api/tasks'", url: 'http://127.0.0.1:4173/api/tasks', reason: 'Invalid http status code or phrase' })
    const [failed] = scripted.observed
    assert.equal(failed?.message, "Firefox refused the answer page.route('**/api/tasks') gave a request for http://127.0.0.1:4173/api/tasks: Invalid http status code or phrase. Retest failed the request in its place, so the page saw a network error.")
  })
})
