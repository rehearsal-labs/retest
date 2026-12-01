import type { RouteRefusal } from '../../src/browser/routes.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { readDragOptions } from '../../src/api/drag.ts'
import { CdpTimeoutError } from '../../src/browser/cdp/errors.ts'
import { between } from '../../src/browser/drag.ts'
import { fetchPattern, PageRoutes, RouteTable } from '../../src/browser/routes.ts'
import { Deadline } from '../../src/protocol/deadline.ts'
import { commandLocators, describeCommand } from '../../src/protocol/commands.ts'
import { describeDragArguments, dragProblem } from '../../src/protocol/drag.ts'
import {
  describeRoutePattern,
  describeRouteRequest,
  describeRouteSummary,
  globSource,
  ownDriverRoute,
  routeAnswerProblem,
  routeMatches,
  routePatternProblem,
  routeRequestProblem,
  samePattern,
  summarizeRouteAnswer,
} from '../../src/protocol/routes.ts'
import { answersDocument } from '../../src/driver/playwright/network-routes.ts'
import { describeRouteChange } from '../../src/reporters/routes.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { workerAfterSecret } from '../../src/runner/routes.ts'
import { never, protocolError, scriptedSession } from './browser-fixtures.ts'
import { retestChromiumCapabilities } from '../../src/browser/capabilities.ts'
import { notSupported } from '../../src/driver/capabilities.ts'

// The pure parts of routes and drags: which addresses a glob or an expression matches, what both processes refuse, how
// a route and a drag are written in steps and reports, and the positions a drag's moves go through.

const page = 'http://127.0.0.1:4173'

test('** matches any run of characters and * any run without a slash, against the whole address', () => {
  const cases: [string, string, boolean][] = [
    ['**/api/tasks', `${page}/api/tasks`, true],
    ['**/api/tasks', `${page}/v1/api/tasks`, true],
    ['**/api/tasks', `${page}/api/tasks?page=2`, false],
    ['**/api/tasks*', `${page}/api/tasks?page=2`, true],
    ['**/api/*', `${page}/api/tasks`, true],
    ['**/api/*', `${page}/api/tasks/7`, false],
    ['**/api/**', `${page}/api/tasks/7`, true],
    [`${page}/api/tasks`, `${page}/api/tasks`, true],
    [`${page}/api/tasks`, `${page}/api/tasks/7`, false],
    ['http://*/api/tasks', `${page}/api/tasks`, true],
    ['http://*/api/tasks', 'https://127.0.0.1:4173/api/tasks', false],
    ['**/a.b?c', `${page}/a.b?c`, true],
    ['**/a.b?c', `${page}/aXb?c`, false],
    ['**/(x)+[y]', `${page}/(x)+[y]`, true],
  ]
  for (const [glob, url, expected] of cases) assert.equal(routeMatches(glob, url), expected, `${glob} against ${url}`)
  assert.equal(globSource('**/api/*'), '^.*\\/api\\/[^/]*$')
})

test('a regular expression is searched for anywhere in the address, with its own flags, and a g flag carries nothing over', () => {
  const pattern = { pattern: '\\/api\\/TASKS\\/\\d+$', flags: 'gi' }
  assert.equal(routeMatches(pattern, `${page}/api/tasks/7`), true)
  assert.equal(routeMatches(pattern, `${page}/api/tasks/7`), true)
  assert.equal(routeMatches(pattern, `${page}/api/tasks`), false)
})

test('Chrome holds at least what a glob matches, and every request once a route is a regular expression', () => {
  assert.equal(fetchPattern('**/api/tasks'), '*/api/tasks')
  assert.equal(fetchPattern('**/a?b\\c*'), '*/a\\?b\\\\c*')
  assert.equal(fetchPattern({ pattern: 'tasks', flags: '' }), '*')
  const table = new RouteTable()
  assert.deepEqual(table.patterns(), [])
})

test('both processes refuse what no driver takes: a regular expression JavaScript cannot read, a body given twice, a status that is not whole', () => {
  assert.equal(routePatternProblem('/api/tasks', 'page.route'), undefined)
  assert.equal(routePatternProblem('', 'page.unroute'), undefined)
  assert.equal(routePatternProblem({ urlPattern: { protocol: '*', username: '*', password: '*', hostname: '*', port: '*', pathname: '/api/*', search: '*', hash: '*' } }, 'context.route'), undefined)
  assert.match(routePatternProblem({ pattern: '(', flags: '' }, 'page.route') ?? '', /^page\.route\(\) takes a regular expression JavaScript can read: /)
  assert.match(routePatternProblem({ pattern: '(', flags: '' }, 'context.unroute') ?? '', /^context\.unroute\(\) takes a regular expression JavaScript can read: /)
  assert.equal(routeAnswerProblem({ status: 99 }, 'page.route'), undefined)
  assert.equal(routeAnswerProblem({ status: 2.5 }, 'page.route'), 'page.route() takes status as a whole number, such as 404, received 2.5.')
  assert.equal(routeAnswerProblem({ body: 'a', base64: 'YQ==' }, 'page.route'), 'page.route() takes a body as text or as bytes, not both.')
  assert.equal(routeAnswerProblem({ base64: 'not base64!' }, 'context.route'), 'context.route() received bytes for a body that are not base64.')
  assert.equal(routeAnswerProblem({ headers: { 'x total': '1' } }, 'page.route'), "page.route() takes header names made of letters, digits and !#$%&'*+.^_`|~-, received \"x total\".")
  assert.equal(routeAnswerProblem({ headers: { 'x-total': 'a\r\nb' } }, 'page.route'), 'page.route() takes header values without a line break, received one for "x-total".')
  assert.equal(routeAnswerProblem({ contentType: '' }, 'page.route'), "page.route() takes contentType as a header value, such as 'application/json'.")
  assert.equal(routeAnswerProblem({ abort: 'timedout' }, 'page.route'), undefined)
  assert.equal(routeRequestProblem({ kind: 'remove', pattern: '' }), undefined)
  assert.equal(routeRequestProblem({ kind: 'removeAll', scope: 'context' }), undefined)
})

// How the runner words what Retest's own Chromium driver never built: the one error of its declaration.
const refuse = (cannot: string, instead: string) => notSupported(retestChromiumCapabilities, { capability: 'routes', cannot, instead })

test("Retest's own drivers refuse, in the words they always used, a pattern that is not a whole address and a status out of range", () => {
  const usage = (message: string): unknown => ({ ok: false, failure: { class: 'usage', message } })
  assert.deepEqual(ownDriverRoute({ kind: 'add', pattern: '/api/tasks', answer: {} }, refuse), usage("page.route() matches the whole address, received '/api/tasks'. Start it with ** or a scheme, such as '**/api/tasks'."))
  assert.deepEqual(ownDriverRoute({ kind: 'remove', pattern: '' }, refuse), usage('page.unroute() takes a pattern of the whole address, received an empty one.'))
  assert.deepEqual(ownDriverRoute({ kind: 'add', pattern: '**/api', answer: { status: 99 } }, refuse), usage('page.route() takes status as a whole number from 200 to 599, received 99.'))
  assert.deepEqual(ownDriverRoute({ kind: 'add', pattern: '**/api', answer: { status: 600 } }, refuse), usage('page.route() takes status as a whole number from 200 to 599, received 600.'))
  assert.deepEqual(ownDriverRoute({ kind: 'add', pattern: '*.example.com/**', answer: {} }, refuse), { ok: true, request: { kind: 'add', pattern: '*.example.com/**', answer: {} } })
  assert.deepEqual(ownDriverRoute({ kind: 'remove', pattern: 'https://example.com/api' }, refuse), { ok: true, request: { kind: 'remove', pattern: 'https://example.com/api' } })
})

test("Retest's own drivers refuse with the one error what only the Playwright driver built: a context's routes, unrouteAll and a URL pattern (C-041, C-042)", () => {
  const refused = (cannot: string, instead: string): unknown => ({
    ok: false,
    failure: { class: 'unsupported', message: `Not supported: routes\nRetest's own Chromium driver cannot ${cannot}.\n${instead}`, details: { capability: 'routes', driver: 'retest', drives: 'chromium', inputSent: false } },
  })
  const urlPattern = { protocol: '*', username: '*', password: '*', hostname: '*', port: '*', pathname: '/api/*', search: '*', hash: '*' }
  assert.deepEqual(
    ownDriverRoute({ kind: 'add', pattern: '**/api', answer: {}, scope: 'context' }, refuse),
    refused('run context.route(), which only the Playwright driver runs', 'Use page.route() on each page instead.'),
  )
  assert.deepEqual(ownDriverRoute({ kind: 'removeAll' }, refuse), refused('run page.unrouteAll(), which only the Playwright driver runs', 'Take the routes away one pattern at a time with page.unroute().'))
  assert.deepEqual(
    ownDriverRoute({ kind: 'add', pattern: { urlPattern }, answer: {} }, refuse),
    refused('run page.route() with a URL pattern, which only the Playwright driver runs', 'Write the pattern as a glob of the whole address or as a regular expression.'),
  )
})

test('a change to the routes is written as the test wrote the call, and a URL pattern by its parts that are not *', () => {
  const urlPattern = { protocol: 'https', username: '*', password: '*', hostname: 'example.com', port: '', pathname: '/books/:id', search: '*', hash: '*' }
  assert.equal(describeRoutePattern({ urlPattern }), "new URLPattern({ protocol: 'https', hostname: 'example.com', port: '', pathname: '/books/:id' })")
  assert.equal(describeRouteRequest({ kind: 'add', pattern: '/api/tasks', answer: {}, scope: 'context' }), "context.route('/api/tasks')")
  assert.equal(describeRouteRequest({ kind: 'remove', pattern: { pattern: 'tasks$', flags: 'i' } }), 'page.unroute(/tasks$/i)')
  assert.equal(describeRouteRequest({ kind: 'removeAll', scope: 'context' }), 'context.unrouteAll()')
  assert.equal(routeMatches({ urlPattern }, 'https://example.com/books/7'), true)
  assert.equal(samePattern({ urlPattern }, { urlPattern: { ...urlPattern } }), true)
  assert.equal(samePattern({ urlPattern }, { urlPattern: { ...urlPattern, pathname: '/books' } }), false)
  assert.equal(samePattern({ urlPattern }, '/books/:id'), false)
})

test('unroute takes away the routes of the same pattern only: the same glob, or the same source and flags', () => {
  assert.equal(samePattern('**/api/tasks', '**/api/tasks'), true)
  assert.equal(samePattern('**/api/tasks', '**/api/tasks*'), false)
  assert.equal(samePattern({ pattern: 'a', flags: 'g' }, { pattern: 'a', flags: 'g' }), true)
  assert.equal(samePattern({ pattern: 'a', flags: 'g' }, { pattern: 'a', flags: '' }), false)
  assert.equal(samePattern('a', { pattern: 'a', flags: '' }), false)
})

test('a route is written as the test wrote it, and its answer by status, type and size, never its body', () => {
  assert.equal(describeRoutePattern('**/api/tasks'), "'**/api/tasks'")
  assert.equal(describeRoutePattern({ pattern: '\\/api\\/tasks\\/\\d+$', flags: '' }), '/\\/api\\/tasks\\/\\d+$/')
  assert.deepEqual(summarizeRouteAnswer({ contentType: 'application/json', headers: { 'x-total': '3' }, body: 'héllo' }), { status: 200, contentType: 'application/json', headers: ['x-total'], bodyBytes: 6 })
  assert.deepEqual(summarizeRouteAnswer({ status: 204, base64: 'AAEC' }), { status: 204, bodyBytes: 3 })
  assert.deepEqual(summarizeRouteAnswer({ abort: 'namenotresolved' }), { abort: 'namenotresolved' })
  assert.equal(describeRouteSummary({ status: 404, bodyBytes: 1 }), '404, 1 byte')
  assert.equal(describeRouteSummary({ abort: 'failed' }), 'refuses requests as failed')
  assert.equal(describeRouteChange({ operation: 'add', pattern: "'**/api/tasks'", answer: { status: 200, contentType: 'application/json', bodyBytes: 21 } }), "page.route('**/api/tasks') answers 200, application/json, 21 bytes")
  assert.equal(describeRouteChange({ operation: 'add', pattern: "'**/api/slow'", answer: { abort: 'connectionrefused' } }), "page.route('**/api/slow') refuses requests as connectionrefused")
  assert.equal(describeRouteChange({ operation: 'remove', pattern: "'**/api/tasks'", removed: 2 }), "page.unroute('**/api/tasks') removed 2 routes")
  assert.equal(describeRouteChange({ operation: 'answer', pattern: "'**/api/tasks'", url: 'http://127.0.0.1:4173/api/tasks' }), "page.route('**/api/tasks') could not answer http://127.0.0.1:4173/api/tasks, which Retest failed")
  assert.equal(describeRouteChange({ operation: 'add', pattern: "'/terms'", scope: 'context', answer: { status: 200, bodyBytes: 3 } }), "context.route('/terms') answers 200, 3 bytes")
  assert.equal(describeRouteChange({ operation: 'removeAll', pattern: '', scope: 'context', removed: 1 }), 'context.unrouteAll() removed 1 route')
  assert.equal(describeRouteChange({ operation: 'removeAll', pattern: '', removed: 0 }), 'page.unrouteAll() removed 0 routes')
})

test('a drag is written as the test wrote it, with its steps only when given, and names its target among its locators', () => {
  const source = { by: 'text', text: 'Write release notes' } as const
  const target = { by: 'testId', value: 'done-column' } as const
  assert.equal(describeCommand({ kind: 'dragTo', locator: source, target }), "getByText('Write release notes').dragTo(getByTestId('done-column'))")
  assert.equal(describeCommand({ kind: 'dragTo', locator: source, target, steps: 10 }), "getByText('Write release notes').dragTo(getByTestId('done-column'), { steps: 10 })")
  assert.equal(describeDragArguments({ target }), "getByTestId('done-column')")
  assert.deepEqual(commandLocators({ kind: 'dragTo', locator: source, target }), [source, target])
})

test('steps are a whole number from 1 to 100, read with the timeout every action takes', () => {
  assert.equal(dragProblem({}), undefined)
  assert.equal(dragProblem({ steps: 100 }), undefined)
  assert.deepEqual(dragProblem({ steps: 0 }), { class: 'usage', message: 'dragTo() takes steps as a whole number from 1 to 100, received 0.', details: { inputSent: false } })
  assert.equal(dragProblem({ steps: 2.5 })?.message, 'dragTo() takes steps as a whole number from 1 to 100, received 2.5.')
  assert.deepEqual(readDragOptions({ steps: 10, timeout: 2000 }), { ok: true, steps: { steps: 10 }, call: { timeout: 2000 } })
  assert.deepEqual(readDragOptions(undefined), { ok: true, steps: {}, call: undefined })
  assert.deepEqual(readDragOptions({ steps: '10' }), { ok: false, problem: "dragTo() takes steps as a whole number from 1 to 100, received '10'." })
  assert.deepEqual(readDragOptions({ delay: 10 }), { ok: false, problem: 'Unknown dragTo() option "delay". Its options are steps and timeout.' })
  assert.deepEqual(readDragOptions({ force: true }), {
    ok: false,
    problem: 'Refused: R7 real-input\ndragTo() has no force option: Retest acts only on an element a person could reach.\nWait for the element with expect(), or close what covers it first.',
    rule: 'R7',
  })
  assert.deepEqual(readDragOptions('fast'), { ok: false, problem: "dragTo() takes options such as { steps: 10, timeout: 2000 }, received 'fast'." })
})

test('the moves of a drag go along the straight line from the source to the target', () => {
  const from = { x: 10, y: 20 }
  const to = { x: 110, y: 70 }
  assert.deepEqual([1, 2, 3, 4, 5].map((step) => between(from, to, step / 5)), [
    { x: 30, y: 30 },
    { x: 50, y: 40 },
    { x: 70, y: 50 },
    { x: 90, y: 60 },
    { x: 110, y: 70 },
  ])
})

describe("a page's routes, over a scripted session", () => {
  const paused = (url: string, requestId = 'interception-1', networkId = 'n-1') => ({ requestId, request: { url }, networkId })

  test('an answer Chrome refuses is failed in its place, told once, and marked on its hop for the diagnostics', async () => {
    const scripted = scriptedSession(async (method) => {
      if (method === 'Fetch.fulfillRequest') throw protocolError(method, 'Invalid http status code or phrase')
      return {}
    })
    const routes = new PageRoutes(scripted.session, new RouteTable(), (error) => assert.fail(String(error)))
    const refusals: RouteRefusal[] = []
    routes.onRefused((refusal) => refusals.push(refusal))
    assert.deepEqual(await routes.add('**/api/tasks', { status: 299, body: '[]' }, new Deadline(1000)), { ok: true })
    scripted.emit('Fetch.requestPaused', paused('http://127.0.0.1:4173/api/tasks'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(scripted.sent.map((command) => command.method), ['Fetch.enable', 'Fetch.fulfillRequest', 'Fetch.failRequest'])
    assert.deepEqual(scripted.sent[1]?.params, { requestId: 'interception-1', responseCode: 299, responsePhrase: 'Status 299', responseHeaders: [], body: Buffer.from('[]').toString('base64') })
    assert.deepEqual(scripted.sent[2]?.params, { requestId: 'interception-1', errorReason: 'Failed' })
    assert.deepEqual(refusals, [{ pattern: "'**/api/tasks'", url: 'http://127.0.0.1:4173/api/tasks', reason: 'Invalid http status code or phrase' }])
    assert.deepEqual(routes.answeredBy('n-1', 'http://127.0.0.1:4173/api/tasks'), { route: "'**/api/tasks'", refused: 'Invalid http status code or phrase' })
    assert.equal(routes.answeredBy('n-1', 'http://127.0.0.1:4173/elsewhere'), undefined, 'another hop of the same request is not marked')
  })

  test('a request the page cancelled before its answer is no refusal: there is nothing left to fail', async () => {
    const scripted = scriptedSession(async (method) => {
      if (method.startsWith('Fetch.f')) throw protocolError(method, 'Invalid InterceptionId.')
      return {}
    })
    const routes = new PageRoutes(scripted.session, new RouteTable(), (error) => assert.fail(String(error)))
    const refusals: RouteRefusal[] = []
    routes.onRefused((refusal) => refusals.push(refusal))
    await routes.add('**/api/tasks', { body: '[]' }, new Deadline(1000))
    scripted.emit('Fetch.requestPaused', paused('http://127.0.0.1:4173/api/tasks'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(refusals, [])
    assert.deepEqual(routes.answeredBy('n-1', 'http://127.0.0.1:4173/api/tasks'), { route: "'**/api/tasks'" })
  })

  test('a change Chrome does not confirm leaves the routes as they were: a removal that times out keeps its route answering', async () => {
    let confirm = true
    const scripted = scriptedSession((method) => (method.startsWith('Fetch.enable') || method === 'Fetch.disable') && !confirm ? never() : Promise.resolve({}))
    const routes = new PageRoutes(scripted.session, new RouteTable(), (error) => assert.fail(String(error)))
    await routes.add('**/api/tasks', { body: '[]' }, new Deadline(1000))
    confirm = false
    await assert.rejects(routes.remove('**/api/tasks', new Deadline(50)), (error: unknown) => error instanceof CdpTimeoutError)
    scripted.emit('Fetch.requestPaused', paused('http://127.0.0.1:4173/api/tasks'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(scripted.sent.at(-1)?.method, 'Fetch.fulfillRequest', 'the route still answers')
    confirm = true
    assert.deepEqual(await routes.remove('**/api/tasks', new Deadline(1000)), { ok: true, removed: 1 })
    assert.equal(scripted.sent.at(-1)?.method, 'Fetch.disable')
  })
})

test('a secret is hidden where a regular expression writes it, its special characters and its slashes escaped', () => {
  const redactor = new Redactor()
  redactor.learn('token', 'tok.en$7/q')
  assert.equal(redactor.redact('/never\\/tok\\.en\\$7\\/q$/'), '/never\\/{{token}}$/')
  assert.equal(redactor.redact('tok\\.en\\$7/q'), '{{token}}')
})

// Review 3's finding 5: what a browser could show as a document, among a route's answers to a service worker's fetch.
test('a route answers a document when its content type names HTML or XML, or names none', () => {
  assert.equal(answersDocument({ body: '<p>x</p>' }), true)
  assert.equal(answersDocument({ contentType: 'text/html; charset=utf-8', body: '' }), true)
  assert.equal(answersDocument({ headers: { 'Content-Type': 'image/svg+xml' }, body: '<svg/>' }), true)
  assert.equal(answersDocument({ contentType: 'application/xhtml+xml', body: '' }), true)
  assert.equal(answersDocument({ contentType: 'application/json', body: '{}' }), false)
  assert.equal(answersDocument({ headers: { 'content-type': 'text/javascript' }, body: '' }), false)
  assert.equal(answersDocument({ contentType: 'image/png', base64: '' }), false)
})

test("a document a service worker answered after a secret fails under R1 with the fill's way forward", () => {
  const failure = workerAfterSecret({ address: 'http://127.0.0.1:4173/help', secret: 'password' })
  assert.equal(failure.class, 'not_actionable')
  assert.deepEqual(failure.details, { check: 'made-up-after-secret', url: 'http://127.0.0.1:4173/help', secret: 'password', reader: 'service-worker', rule: 'R1' })
  assert.deepEqual(failure.message.split('\n'), [
    'Refused: R1 secret-stays-out',
    "A service worker answered http://127.0.0.1:4173/help after {{password}} was typed into a page whose fields a document there could read. A route of this test may have filled the worker's cache, so Retest cannot tell whether a made-up response served it.",
    "Type the secret in a test with no route, or give this target serviceWorkers: 'block'.",
  ])
})
