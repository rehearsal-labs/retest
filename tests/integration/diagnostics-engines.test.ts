import type { TestContext } from 'node:test'
import type { OwnedBrowser, OwnedPage, SessionIdentity } from '../../src/driver/contract.ts'
import type { ConsoleRecord, DiagnosticKind, DiagnosticLine, DiagnosticRecord, DiagnosticsSummary, NetworkRecord, NetworkRequestRecord, RuntimeErrorRecord, ScopeArea } from '../../src/protocol/diagnostics.ts'
import type { EventBody } from '../../src/protocol/events.ts'
import type { TestResult } from '../../src/protocol/result.ts'
import type { FinishedRun } from './cli-harness.ts'
import type { EngineName, TestEngine } from './engines.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { DIAGNOSTICS_WORDS, OPAQUE_TOKEN } from '../../fixtures/task-app/diagnostics-page.ts'
import { parseArtifact } from '../../src/diagnostics/artifact.ts'
import { AttemptDiagnostics } from '../../src/diagnostics/attempt.ts'
import { defaultDiagnosticsPolicy } from '../../src/diagnostics/policy.ts'
import { createAgentReporter } from '../../src/reporters/agent.ts'
import { createHumanReporter } from '../../src/reporters/human.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { assertOk, closeMs, goto, observeUntil, openApp, setupMs } from './browser-harness.ts'
import { budgets, configSource, eventsOf, filesHolding, finishRun, runProject, startRun, testNamed, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'

// Batched cross-engine diagnostics verification on Firefox and WebKit (Chromium's full suite lives in
// diagnostics.test.ts). Each engine runs a single batched conformance run (all record kinds, cross-origin travel,
// two apps at once, quiet page, secret redaction and report rendering), one strict-policy + precedence run, one
// pooled multi-file + limits run, one SIGINT interruption run, and one shared direct-driver browser test (context
// isolation, ended silence, closed-page unavailable and browser-gone partial capture).

function engineNamed(name: EngineName): TestEngine {
  const saved = process.env['RETEST_TEST_ENGINE']
  process.env['RETEST_TEST_ENGINE'] = name
  try {
    return engineUnderTest()
  } finally {
    if (saved === undefined) delete process.env['RETEST_TEST_ENGINE']
    else process.env['RETEST_TEST_ENGINE'] = saved
  }
}

const cases: readonly TestEngine[] = [engineNamed('firefox'), engineNamed('webkit')]
const webAreas: readonly ScopeArea[] = ['top_level_document', 'same_process_frames', 'out_of_process_frames', 'dedicated_workers', 'shared_workers', 'service_workers']
const runBudgets = budgets({ assertion: 10_000, action: 5000, test: 30_000 })

type Areas = { covered: readonly ScopeArea[]; notCovered: readonly ScopeArea[] }
type Texts = { message: string; getter: string; rejection: RuntimeErrorRecord['kind'] }
type Expected = { workerRequestsAsPage: boolean; console: Areas; network: Areas; texts: Texts }

const pageAreas: readonly ScopeArea[] = ['top_level_document', 'same_process_frames', 'out_of_process_frames', 'dedicated_workers']
const previewTexts: Texts = { message: `${DIAGNOSTICS_WORDS.log} 42 {saved: true, title: Release checklist} [1, 2, 3]`, getter: '{danger: undefined}', rejection: 'uncaught' }
const expected: Readonly<Record<'firefox' | 'webkit', Expected>> = {
  firefox: {
    workerRequestsAsPage: true,
    texts: { message: `${DIAGNOSTICS_WORDS.log} 42 JSHandle@object Array`, getter: 'JSHandle@object', rejection: 'uncaught' },
    console: { covered: pageAreas, notCovered: ['shared_workers', 'service_workers'] },
    network: { covered: pageAreas, notCovered: ['shared_workers', 'service_workers'] },
  },
  webkit: {
    workerRequestsAsPage: true,
    texts: { ...previewTexts, rejection: 'unhandled_rejection' },
    console: { covered: pageAreas, notCovered: ['shared_workers', 'service_workers'] },
    network: { covered: pageAreas, notCovered: ['shared_workers', 'service_workers'] },
  },
}

function expectationFor(engine: TestEngine): Expected {
  assert.ok(engine.name === 'firefox' || engine.name === 'webkit')
  return expected[engine.name]
}

function eachEngine(name: string, body: (t: TestContext, engine: TestEngine) => Promise<void>): void {
  for (const engine of cases) {
    test(`${engine.label}: ${name}`, async (t) => {
      await body(t, engine)
    })
  }
}

async function project(t: TestContext, engine: TestEngine, files: Readonly<Record<string, string>>, diagnostics?: string): Promise<{ root: string; url: string }> {
  const app = await openApp(t)
  const block = diagnostics === undefined ? '' : `, diagnostics: ${diagnostics}`
  const root = await writeProject(t, { 'retest.config.ts': configSource(`{ apps: { web: ${engine.target(`baseUrl: ${JSON.stringify(app.url)}`)} }${block} }`), ...files })
  return { root, url: app.url }
}

function run(t: TestContext, engine: TestEngine, root: string, request: { args?: readonly string[]; env?: Readonly<Record<string, string>>; timeouts?: string } = {}): Promise<FinishedRun> {
  return runProject(t, root, { timeouts: runBudgets, ...request, env: { ...engine.environment, ...(request.env ?? {}) } })
}

function artifactLines(finished: FinishedRun, result: TestResult): DiagnosticLine[] {
  return (result.diagnostics ?? []).flatMap((summary) => {
    assert.ok(summary.path !== undefined, `${summary.sessionId} names its artifact: ${JSON.stringify(summary)}`)
    const reading = parseArtifact(readFileSync(join(finished.output, summary.path), 'utf8'), summary.path)
    assert.ok(reading.ok, reading.ok ? '' : reading.problem)
    return reading.lines
  })
}

function records(lines: readonly DiagnosticLine[]): DiagnosticRecord[] {
  return lines.filter((line): line is DiagnosticRecord => line.type !== 'capture.started' && line.type !== 'capture.finished')
}

function consoles(lines: readonly DiagnosticLine[]): ConsoleRecord[] {
  return records(lines).filter((line): line is ConsoleRecord => line.type === 'console')
}

function consoleNamed(lines: readonly DiagnosticLine[], text: string): ConsoleRecord {
  const found = consoles(lines).find((line) => line.text.text.includes(text))
  assert.ok(found !== undefined, `a console record says ${JSON.stringify(text)}`)
  return found
}

function pathOf(url: string): string {
  return new URL(url.replace(/…/g, '')).pathname
}

function requestsTo(lines: readonly DiagnosticLine[], path: string): NetworkRequestRecord[] {
  return records(lines).filter((line): line is NetworkRequestRecord => line.type === 'network.request' && pathOf(line.url) === path)
}

function requestTo(lines: readonly DiagnosticLine[], path: string): NetworkRequestRecord {
  const [found] = requestsTo(lines, path)
  assert.ok(found !== undefined, `a request went to ${path}`)
  return found
}

function hopRecords(lines: readonly DiagnosticLine[], requestId: string): NetworkRecord[] {
  return records(lines).filter((line): line is NetworkRecord => line.type.startsWith('network.') && 'requestId' in line && line.requestId === requestId)
}

function lifecycle(lines: readonly DiagnosticLine[], requestId: string): string[] {
  return hopRecords(lines, requestId).map((line) => line.type)
}

function responseOf(lines: readonly DiagnosticLine[], requestId: string): Extract<NetworkRecord, { type: 'network.response' }> {
  const found = hopRecords(lines, requestId).find((line): line is Extract<NetworkRecord, { type: 'network.response' }> => line.type === 'network.response')
  assert.ok(found !== undefined, `${requestId} has a response`)
  return found
}

function onlySummary(result: TestResult): DiagnosticsSummary {
  assert.equal(result.diagnostics?.length, 1, 'the test has one session')
  const [summary] = result.diagnostics ?? []
  assert.ok(summary !== undefined)
  return summary
}

function covers(summary: DiagnosticsSummary, kind: DiagnosticKind, area: ScopeArea): boolean {
  return summary.scope?.[kind].covered.includes(area) === true
}

function renderReports(finished: FinishedRun): { human: string; agent: string } {
  assert.ok(finished.result !== undefined)
  let human = ''
  const humanWriter = { write: (text: string): void => { human += text } }
  const humanReporter = createHumanReporter({ stdout: humanWriter, stderr: humanWriter, color: false, runFolder: finished.output })
  for (const event of finished.events) humanReporter.onEvent(event)
  humanReporter.onRunEnd(finished.result)
  let agent = ''
  const agentReporter = createAgentReporter({ stdout: { write: (text: string): void => { agent += text } }, runFolder: finished.output })
  for (const event of finished.events) agentReporter.onEvent(event)
  agentReporter.onRunEnd(finished.result)
  return { human, agent }
}

function assertCountsMatch(summary: DiagnosticsSummary, all: readonly DiagnosticRecord[]): void {
  assert.ok(summary.network.state === 'complete' || summary.network.state === 'partial')
  const statuses = new Map<string, number>()
  let transportFailures = 0
  for (const record of all) {
    if (record.type === 'network.response') statuses.set(record.requestId, record.status)
    if (record.type === 'network.failed' && record.canceled !== true && (statuses.get(record.requestId) ?? 0) < 400) transportFailures += 1
  }
  const pending = all.filter((record) => record.type === 'network.pending')
  assert.deepEqual(
    [summary.network.requests, summary.network.httpErrors, summary.network.transportFailures, summary.network.pending, summary.network.outOfScope],
    [all.filter((record) => record.type === 'network.request').length, [...statuses.values()].filter((status) => status >= 400).length, transportFailures, pending.filter((record) => record.type === 'network.pending' && record.reason !== 'out_of_scope').length, pending.filter((record) => record.type === 'network.pending' && record.reason === 'out_of_scope').length],
    'requests, HTTP errors, transport failures, pending and out of scope',
  )
  assert.ok(summary.console.state === 'complete' || summary.console.state === 'partial')
  const messages = all.filter((record): record is ConsoleRecord => record.type === 'console')
  assert.deepEqual(
    [summary.console.entries, summary.console.runtimeErrors, summary.console.errors, summary.console.warnings],
    [messages.length, all.filter((record) => record.type === 'runtime_error' && record.handledLater !== true).length, messages.filter((record) => record.level === 'error' && record.origin !== 'browser').length, messages.filter((record) => record.level === 'warning' && record.origin !== 'browser').length],
    'console entries, runtime errors, errors and warnings',
  )
}

function assertOwnMarker(finished: FinishedRun, result: TestResult, marker: string): void {
  const lines = artifactLines(finished, result)
  const paths = records(lines).flatMap((line) => (line.type === 'network.request' ? [pathOf(line.url)] : []))
  assert.deepEqual(paths, [`/diagnostics/marker/${marker}`, `/diagnostics/marker/${marker}/data`], `${result.name} holds only its own requests`)
  assert.ok(records(lines).every((line) => line.attemptId === result.attemptId && line.sessionId === `${result.attemptId}:web`))
  const summary = onlySummary(result)
  assert.equal(summary.network.state, 'complete', JSON.stringify(summary))
  assert.equal(summary.console.state, 'complete', JSON.stringify(summary.console))
  assert.deepEqual(consoles(lines).map((line) => line.text.text), [`marker ${marker}`], `${result.name} holds only its own message`)
}

const secretValue = 'correct horse "battery\\ staple'
const longSecret = `long-${'k7Qm2xWp9Lr4Zt8N'.repeat(8)}-${'end'.repeat(3)}`

function windows(value: string): string[] {
  return Array.from({ length: value.length - 9 }, (_, index) => value.slice(index, index + 10))
}

eachEngine('batched conformance: every record kind, cross-origin travel, two apps, quiet page and secret redaction', async (t, engine) => {
  const app = await openApp(t)
  const url = app.url
  const port = new URL(url).port
  const target = engine.target(`baseUrl: ${JSON.stringify(url)}`)
  const exp = expectationFor(engine)
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${target}, owner: ${target}, member: ${target} }, secrets: { password: env('RETEST_DIAGNOSTICS_SECRET'), token: env('RETEST_DIAGNOSTICS_TOKEN') } }`),
    'tests/conformance.retest.ts': `import { expect, secret, test } from '@rehearsal-labs/retest'

test('emits every record', { apps: ['web'] }, async ({ web: page }) => {
  await page.goto('/diagnostics')
  await expect(page.getByTestId('status')).toHaveText('Done')
  await expect(page).toHaveTitle('Diagnostics')
})

test('travels', { apps: ['web'] }, async ({ web: page }) => {
  await page.goto('/diagnostics/marker/alpha')
  await expect(page.getByTestId('status')).toHaveText('Done')
  await page.goto('http://localhost:${port}/diagnostics/marker/bravo')
  await expect(page.getByTestId('status')).toHaveText('Done')
  await page.goto('http://127.0.0.1:${port}/diagnostics/marker/charlie')
  await expect(page.getByTestId('status')).toHaveText('Done')
  await page.reload()
  await expect(page.getByTestId('status')).toHaveText('Done')
})

test('two apps at once', { apps: ['owner', 'member'] }, async ({ owner, member }) => {
  await Promise.all([owner.goto('/diagnostics/marker/alpha'), member.goto('/diagnostics/marker/bravo')])
  await expect(owner.getByTestId('status')).toHaveText('Done')
  await expect(member.getByTestId('status')).toHaveText('Done')
})

test('stays quiet', { apps: ['web'] }, async ({ web: page }) => {
  await page.goto('/diagnostics/quiet')
  await expect(page.getByTestId('quiet')).toBeVisible()
})

test('leaks a secret everywhere a page can', { apps: ['web'] }, async ({ web: page }) => {
  await page.goto('/diagnostics/secrets')
  await page.getByTestId('secret').fill(secret('password'))
  await page.getByTestId('token').fill(secret('token'))
  await page.getByTestId('send').click()
  await expect(page.getByTestId('status')).toHaveText('Sent')
})
`,
  })
  const env = { RETEST_DIAGNOSTICS_SECRET: secretValue, RETEST_DIAGNOSTICS_TOKEN: longSecret }
  const finished = await run(t, engine, root, { env, args: ['--workers', '1'] })
  assert.equal(finished.exit.code, 0, finished.stderr)

  await t.test('fixture page records every console, frame, worker, error and network kind matching declared scope', () => {
    const result = testNamed(finished, 'emits every record')
    assert.equal(result.status, 'passed', JSON.stringify(result.failure))
    const summary = onlySummary(result)
    const lines = artifactLines(finished, result)
    const all = records(lines)
    assert.equal(summary.console.state, 'complete', JSON.stringify(summary.console))
    assert.equal(summary.network.state, 'complete', JSON.stringify(summary.network))
    assert.deepEqual([summary.scope?.engine, summary.scope?.source], [engine.name, 'page_target'])
    for (const kind of ['console', 'network'] as const) {
      const scope = summary.scope?.[kind]
      assert.deepEqual(scope?.covered, exp[kind].covered)
      assert.deepEqual(scope?.notCovered, exp[kind].notCovered)
      assert.deepEqual([...(scope?.covered ?? []), ...(scope?.notCovered ?? [])].sort(), [...webAreas].sort())
    }
    assert.equal(lines[0]?.type, 'capture.started')
    const ending = lines.at(-1)
    assert.ok(ending?.type === 'capture.finished')
    assert.deepEqual([ending.console, ending.network], [summary.console, summary.network])
    const startedAt = finished.events.findIndex((event) => event.type === 'diagnostics.started' && event.testId === result.testId)
    const firstNavigation = finished.events.findIndex((event) => event.type === 'navigation' && event.testId === result.testId)
    assert.ok(startedAt !== -1 && startedAt < firstNavigation, 'capture started before the first navigation')
    assert.deepEqual(eventsOf(finished.events, 'diagnostics.finished').filter((event) => event.testId === result.testId).map((event) => event.diagnostics), [summary])

    for (const [word, level] of [[DIAGNOSTICS_WORDS.log, 'info'], [DIAGNOSTICS_WORDS.debug, 'debug'], [DIAGNOSTICS_WORDS.info, 'info'], [DIAGNOSTICS_WORDS.warning, 'warning'], [DIAGNOSTICS_WORDS.error, 'error']] as const) {
      const record = consoleNamed(lines, word)
      assert.deepEqual([record.level, record.origin], [level, 'page'], word)
      assert.ok(record.frame === undefined || record.frame === 'main', `${word} came from the main frame: ${record.frame}`)
      if (record.url !== undefined) assert.equal(record.url, `${url}/diagnostics`, word)
      for (const place of [record.line, record.column]) assert.ok(place === undefined || (Number.isInteger(place) && place >= 1))
    }
    assert.equal(consoleNamed(lines, DIAGNOSTICS_WORDS.log).text.text, exp.texts.message)
    for (const word of ['diagnostic count', 'diagnostic assertion', 'diagnostic trace']) consoleNamed(lines, word)
    assert.equal(consoleNamed(lines, 'diagnostic assertion').level, 'error')
    for (const consoleType of ['table', 'count', 'assert', 'trace', 'dir']) assert.ok(consoles(lines).some((line) => line.consoleType === consoleType))
    assert.equal(consoles(lines).find((line) => line.consoleType === 'dir')?.text.text, exp.texts.getter, 'the getter is shown, not called')
    assert.equal(consoles(lines).some((line) => line.text.text.includes(DIAGNOSTICS_WORDS.getterRan)), false)
    for (const word of [`${DIAGNOSTICS_WORDS.frameFetched} 200`, `${DIAGNOSTICS_WORDS.workerFetched} 200`, `${DIAGNOSTICS_WORDS.remoteFrameFetched} 200`]) assert.equal(consoleNamed(lines, word).origin, 'page')

    const pageSite = (request: NetworkRequestRecord): boolean => request.url.startsWith(`${url}/`)
    const otherSite = (request: NetworkRequestRecord): boolean => new URL(request.url.replace(/…/g, '')).hostname === 'localhost'
    const frameMsg = consoles(lines).find((line) => line.text.text === DIAGNOSTICS_WORDS.frame)
    assert.equal(frameMsg?.frame, 'child')
    const remoteMsg = consoles(lines).find((line) => line.text.text === DIAGNOSTICS_WORDS.remoteFrame)
    assert.equal(remoteMsg?.frame, 'child')
    const workerMsg = consoles(lines).find((line) => line.text.text === DIAGNOSTICS_WORDS.worker)
    assert.equal(workerMsg?.origin, 'worker')

    for (const [docPath, fetches] of [
      ['/diagnostics/frame', requestsTo(lines, '/diagnostics/data').filter((request) => pageSite(request) && request.frame === 'child')],
      ['/diagnostics/remote-frame', requestsTo(lines, '/diagnostics/data').filter(otherSite)],
    ] as const) {
      const doc = requestTo(lines, docPath)
      assert.equal(doc.frame, 'child')
      const end = hopRecords(lines, doc.requestId).at(-1)
      assert.ok(end?.type === 'network.finished' || (end?.type === 'network.pending' && end.reason === 'out_of_scope'))
      assert.equal(fetches.length, 1, docPath)
      for (const req of fetches) assert.equal(req.frame, 'child')
    }
    const script = requestTo(lines, '/diagnostics/worker.js')
    const scriptEnd = hopRecords(lines, script.requestId).at(-1)
    assert.ok(scriptEnd?.type === 'network.finished' || (scriptEnd?.type === 'network.pending' && scriptEnd.reason === 'out_of_scope'))
    if (exp.workerRequestsAsPage) assert.match(summary.scope?.reason ?? '', /dedicated worker's request is recorded as its page's/)
    const mainFetches = requestsTo(lines, '/diagnostics/data').filter((request) => pageSite(request) && request.frame !== 'child')
    assert.equal(mainFetches.length, 2 + (covers(summary, 'network', 'dedicated_workers') || exp.workerRequestsAsPage ? 1 : 0))

    const errors = all.filter((line): line is RuntimeErrorRecord => line.type === 'runtime_error')
    const uncaught = errors.find((error) => error.message.text.includes(DIAGNOSTICS_WORDS.uncaught))
    assert.ok(uncaught !== undefined)
    assert.equal(uncaught.kind, 'uncaught')
    assert.equal(uncaught.stack[0]?.function, 'throwFromScript')
    assert.equal(uncaught.stack[0]?.url, `${url}/diagnostics/thrower.js?…`)
    const rejection = errors.find((error) => error.message.text.includes(DIAGNOSTICS_WORDS.rejection))
    assert.ok(rejection !== undefined)
    assert.equal(rejection.kind, exp.texts.rejection)

    for (const [path, status] of [['/diagnostics/missing', 404], ['/diagnostics/broken', 500]] as const) {
      const request = requestTo(lines, path)
      assert.deepEqual(lifecycle(lines, request.requestId), ['network.request', 'network.response', 'network.finished'], path)
      assert.equal(responseOf(lines, request.requestId).status, status)
    }
    const refused = requestTo(lines, '/diagnostics/refused')
    assert.deepEqual(lifecycle(lines, refused.requestId), ['network.request', 'network.failed'])
    const refusedFailure = hopRecords(lines, refused.requestId).find((line) => line.type === 'network.failed')
    assert.ok(refusedFailure?.type === 'network.failed' && refusedFailure.reason.trim() !== '' && refusedFailure.canceled === undefined)

    const data = requestsTo(lines, '/diagnostics/data').find((request) => request.redirectedFrom === undefined && request.frame !== 'child')
    assert.ok(data !== undefined)
    assert.deepEqual([data.method, data.url], ['GET', `${url}/diagnostics/data?…`])
    assert.equal(responseOf(lines, data.requestId).status, 200)
    const dataEnd = hopRecords(lines, data.requestId).find((line) => line.type === 'network.finished')
    assert.ok(dataEnd?.type === 'network.finished' && dataEnd.durationMs !== undefined && dataEnd.durationMs >= 0)
    assert.ok(Date.parse(dataEnd.time) >= Date.parse(data.time))

    const first = requestTo(lines, '/diagnostics/redirect/1')
    const firstResp = responseOf(lines, first.requestId)
    assert.equal(firstResp.status, 302)
    const second = all.find((line): line is NetworkRequestRecord => line.type === 'network.request' && line.requestId === firstResp.redirectedTo)
    assert.ok(second !== undefined)
    assert.deepEqual([second.redirectedFrom, pathOf(second.url)], [first.requestId, '/diagnostics/redirect/2'])
    const secondResp = responseOf(lines, second.requestId)
    assert.equal(secondResp.status, 307)
    const final = all.find((line): line is NetworkRequestRecord => line.type === 'network.request' && line.requestId === secondResp.redirectedTo)
    assert.ok(final !== undefined)
    assert.deepEqual([final.redirectedFrom, final.url], [second.requestId, `${url}/diagnostics/data?…`])
    assert.deepEqual(lifecycle(lines, final.requestId), ['network.request', 'network.response', 'network.finished'])

    const hang = requestTo(lines, '/diagnostics/hang')
    const pending = hopRecords(lines, hang.requestId).find((line) => line.type === 'network.pending')
    assert.ok(pending?.type === 'network.pending' && pending.reason === 'attempt_ended' && ['responded', 'receiving'].includes(pending.lastState))

    assertCountsMatch(summary, all)
    assert.ok(summary.network.state === 'complete')
    assert.deepEqual([summary.network.httpErrors, summary.network.transportFailures, summary.network.pending], [2, 1, 1])
    assert.ok(summary.console.state === 'complete')
    assert.equal(summary.console.runtimeErrors, 2)
  })

  await t.test('cross-origin navigations and reload keep listening in one artifact', () => {
    const result = testNamed(finished, 'travels')
    const summary = onlySummary(result)
    assert.equal(summary.network.state, 'complete')
    assert.equal(summary.console.state, 'complete')
    const lines = artifactLines(finished, result)
    assert.deepEqual(consoles(lines).filter((line) => line.origin === 'page').map((line) => line.text.text), ['marker alpha', 'marker bravo', 'marker charlie', 'marker charlie'])
    const documents = records(lines).flatMap((line) => (line.type === 'network.request' && !pathOf(line.url).endsWith('/data') ? [`${new URL(line.url).hostname} ${pathOf(line.url)}`] : []))
    assert.deepEqual(documents, ['127.0.0.1 /diagnostics/marker/alpha', 'localhost /diagnostics/marker/bravo', '127.0.0.1 /diagnostics/marker/charlie', '127.0.0.1 /diagnostics/marker/charlie'])
    for (const marker of ['alpha', 'bravo', 'charlie']) {
      const fetched = requestsTo(lines, `/diagnostics/marker/${marker}/data`)
      assert.equal(fetched.length, marker === 'charlie' ? 2 : 1)
      for (const request of fetched) assert.deepEqual(lifecycle(lines, request.requestId), ['network.request', 'network.response', 'network.finished'])
    }
  })

  await t.test('two apps of one test keep only their own records', () => {
    const result = testNamed(finished, 'two apps at once')
    assert.deepEqual(result.diagnostics?.map((summary) => [summary.app, summary.sessionId]), [['owner', `${result.attemptId}:owner`], ['member', `${result.attemptId}:member`]])
    for (const [name, marker] of [['owner', 'alpha'], ['member', 'bravo']] as const) {
      const summary: DiagnosticsSummary | undefined = result.diagnostics?.find((entry) => entry.app === name)
      assert.ok(summary !== undefined && summary.path === `diagnostics/two-apps-at-once-${result.attemptId}-${name}.jsonl`, summary?.path)
      assert.equal(summary.network.state, 'complete')
      assert.equal(summary.console.state, 'complete')
      const reading = parseArtifact(readFileSync(join(finished.output, summary.path), 'utf8'), summary.path)
      assert.ok(reading.ok)
      assert.deepEqual(consoles(reading.lines).map((line) => line.text.text), [`marker ${marker}`])
      assert.deepEqual(records(reading.lines).flatMap((line) => (line.type === 'network.request' ? [pathOf(line.url)] : [])), [`/diagnostics/marker/${marker}`, `/diagnostics/marker/${marker}/data`])
      assert.ok(records(reading.lines).every((line) => line.app === name))
    }
  })

  await t.test('quiet page leaves a complete, empty console capture', () => {
    const summary = onlySummary(testNamed(finished, 'stays quiet'))
    assert.deepEqual(summary.console, { state: 'complete', entries: 0, errors: 0, warnings: 0, runtimeErrors: 0, handledLater: 0, dropped: 0, truncated: 0, bytes: 0 })
    assert.ok(summary.network.state === 'complete' && summary.network.requests === 1)
    assert.ok(summary.path !== undefined)
  })

  await t.test('secrets reach no file or report, and engine-specific previews redact properly', () => {
    const result = testNamed(finished, 'leaks a secret everywhere a page can')
    const lines = artifactLines(finished, result)
    assert.deepEqual(filesHolding(finished.output, secretValue), [])
    assert.deepEqual(filesHolding(finished.output, JSON.stringify(secretValue).slice(1, -1)), [])
    for (const value of [secretValue, longSecret]) {
      const left = windows(value).filter((part) => filesHolding(finished.output, part).length > 0)
      assert.deepEqual(left, [], `no part of a ${value.length}-character secret is left`)
    }
    assert.deepEqual(filesHolding(finished.output, OPAQUE_TOKEN), [])
    const text = readFileSync(join(finished.output, onlySummary(result).path ?? ''), 'utf8').toLowerCase()
    for (const header of ['authorization', 'bearer', 'x-api-key', 'set-cookie', 'cookie']) assert.equal(text.includes(header), false)
    const echo = records(lines).find((line): line is NetworkRequestRecord => line.type === 'network.request' && line.url.includes('/diagnostics/echo/'))
    assert.equal(echo?.url, `${url}/diagnostics/echo/{{password}}`)
    assert.equal(consoleNamed(lines, 'the secret is').text.text, 'the secret is {{password}}')
    assert.equal(consoles(lines).some((line) => line.text.text.includes('note:')), false)
    assert.ok(consoles(lines).some((line) => line.text.text === (engine.name === 'firefox' ? 'JSHandle@object' : '(cut)')))
    if (engine.name !== 'firefox') {
      assert.ok(consoles(lines).some((line) => line.text.text.includes('{{token}}')))
      assert.ok(consoles(lines).some((line) => line.level === 'error' && line.text.text.startsWith('Error: failed with {{password}}')))
    }
    assert.ok(records(lines).some((line) => line.type === 'runtime_error' && line.message.text.includes('uncaught with {{password}}')))
    const thrower = records(lines).find((line): line is RuntimeErrorRecord => line.type === 'runtime_error' && line.message.text.includes(DIAGNOSTICS_WORDS.uncaught))
    assert.equal(thrower?.stack[0]?.url, `${url}/diagnostics/thrower.js?…`)
    const reports = renderReports(finished)
    for (const [label, output] of [['stdout', finished.stdout], ['stderr', finished.stderr], ['human', reports.human], ['agent', reports.agent]] as const) {
      assert.equal(output.includes(secretValue), false, `${label} never prints the secret`)
    }
  })
})

const mainTest = `import { expect, test } from '@rehearsal-labs/retest'

test('emits every record', async ({ page }) => {
  await page.goto('/diagnostics')
  await expect(page.getByTestId('status')).toHaveText('Done')
  await expect(page).toHaveTitle('Diagnostics')
})
`

const markerTest = (names: readonly string[]): string => `import { expect, test } from '@rehearsal-labs/retest'
${names.map((name) => `
test('marks ${name}', async ({ page }) => {
  await page.goto('/diagnostics/marker/${name}')
  await expect(page.getByTestId('status')).toHaveText('Done')
})
`).join('')}`

eachEngine('strict policy fails a passing test, keeps a failing test failure first, isolates siblings and prints no page words', async (t, engine) => {
  const failing = `import { expect, test } from '@rehearsal-labs/retest'

test('fails its own check', async ({ page }) => {
  await page.goto('/diagnostics')
  await expect(page.getByTestId('status')).toHaveText('Done')
  await expect(page.getByTestId('status')).toHaveText('Never', { timeout: 1000 })
})
`
  const { root } = await project(t, engine, {
    'tests/main.retest.ts': mainTest,
    'tests/failing.retest.ts': failing,
    'tests/quiet.retest.ts': markerTest(['alpha']),
  }, '{ strict: { runtimeErrors: true } }')
  const finished = await run(t, engine, root, { args: ['--workers', '1'] })
  assert.equal(finished.exit.code, 1, finished.stderr)

  const strictHit = testNamed(finished, 'emits every record')
  assert.deepEqual([strictHit.status, strictHit.failure?.class], ['failed', 'host_check_failed'], JSON.stringify(strictHit.failure))
  assert.match(strictHit.failure?.message ?? '', /^The diagnostics policy failed the test: its pages had 2 runtime errors, and the policy allows none\. Records: \S+:web e1, e2 in diagnostics\/\S+\.jsonl\.$/)
  assert.deepEqual(strictHit.failure?.details, { policy: 'diagnostics.strict', matches: 2 })
  assert.equal(strictHit.assertionCount, 2)
  assert.equal(strictHit.evidence.length, 1)
  assert.deepEqual(eventsOf(finished.events, 'diagnostics.started').find((event) => event.testId === strictHit.testId)?.policy, { strict: { runtimeErrors: true } })

  const ownFail = testNamed(finished, 'fails its own check')
  assert.deepEqual([ownFail.status, ownFail.failure?.class], ['failed', 'check_failed'])
  assert.match(String(ownFail.failure?.details?.['also'] ?? ''), /^host_check_failed: The diagnostics policy failed the test/)
  const failLines = artifactLines(finished, ownFail)
  assert.equal(requestsTo(failLines, '/diagnostics/marker/alpha').length, 0)
  assert.equal(requestsTo(failLines, '/diagnostics/broken').length, 1)
  assert.equal(consoles(failLines).some((line) => line.text.text === 'marker alpha'), false)
  consoleNamed(failLines, DIAGNOSTICS_WORDS.error)

  assertOwnMarker(finished, testNamed(finished, 'marks alpha'), 'alpha')

  const reports = renderReports(finished)
  for (const [label, shown] of [['human', reports.human], ['agent', reports.agent]] as const) {
    for (const word of Object.values(DIAGNOSTICS_WORDS)) assert.equal(shown.includes(word), false, `the ${label} report never prints ${word}`)
    assert.match(shown, /2 runtime errors, and the policy allows none\. Records: /)
  }
})

eachEngine('two files share one pooled browser without mixing records, and limits drop excess records into a partial capture', async (t, engine) => {
  const { root } = await project(t, engine, {
    'tests/a.retest.ts': `${markerTest(['alpha', 'bravo'])}
test('floods the console', async ({ page }) => {
  await page.goto('/diagnostics/flood?count=50&size=20&fetches=30')
  await expect(page.getByTestId('status')).toHaveText('Done')
})
`,
    'tests/b.retest.ts': markerTest(['delta', 'echo']),
  }, '{ limits: { consoleEntries: 10, requests: 5 } }')
  const finished = await run(t, engine, root, { args: ['--workers', '2', '--browsers', '1'] })
  assert.equal(finished.exit.code, 0, finished.stderr)
  assert.equal(eventsOf(finished.events, 'browser.started').length, 1, 'one browser served both files')
  for (const marker of ['alpha', 'bravo', 'delta', 'echo']) assertOwnMarker(finished, testNamed(finished, `marks ${marker}`), marker)

  const kept = testNamed(finished, 'floods the console')
  const summary = onlySummary(kept)
  const lines = artifactLines(finished, kept)
  assert.ok(summary.console.state === 'partial', JSON.stringify(summary.console))
  assert.equal(summary.console.entries, 10)
  assert.ok(summary.console.dropped >= 40)
  assert.match(summary.console.reason, /^\d+ messages over the attempt's limits were dropped$/)
  assert.equal(consoles(lines).length, 10)
  assert.ok(summary.network.state === 'partial', JSON.stringify(summary.network))
  assert.equal(summary.network.requests, 5)
  assert.ok(summary.network.dropped >= 26)
  for (const request of records(lines).filter((line) => line.type === 'network.request')) assert.notEqual(lifecycle(lines, 'requestId' in request ? request.requestId : '').at(-1), 'network.request')
  assert.equal(lines.at(-1)?.type, 'capture.finished')
})

eachEngine('a run stopped while a request hangs keeps what it captured, marks the request interrupted, ends the artifact and exits 130', async (t, engine) => {
  const { root } = await project(t, engine, {
    'tests/pending.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'

test('waits on a request that never ends', async ({ page }) => {
  await page.goto('/diagnostics/pending')
  await expect(page.getByTestId('status')).toHaveText('Never')
})
`,
  })
  const started = await startRun(t, { files: [], cwd: root, browser: false, env: engine.environment, timeouts: budgets({ assertion: 20_000, test: 30_000, action: 5000 }) })
  await started.retest.waitForEvent('observation')
  started.retest.signal('SIGINT')
  const finished = await finishRun(started)
  assert.equal(finished.exit.code, 130, finished.stderr)
  const result = testNamed(finished, 'waits on a request that never ends')
  assert.equal(result.failure?.class, 'interrupted')
  for (const check of eventsOf(finished.events, 'assertion.failed')) assert.equal(check.failure.class, 'interrupted', JSON.stringify(check.failure))
  const summary = onlySummary(result)
  assert.ok(summary.network.state === 'complete' && summary.network.pending === 1, JSON.stringify(summary.network))
  assert.equal(summary.console.state, 'complete')
  const lines = artifactLines(finished, result)
  assert.deepEqual(consoles(lines).filter((line) => line.origin === 'page').map((line) => line.text.text), ['waiting for the hanging request'])
  const hang = requestTo(lines, '/diagnostics/hang')
  const pending = hopRecords(lines, hang.requestId).find((line) => line.type === 'network.pending')
  assert.equal(pending?.type === 'network.pending' ? pending.reason : undefined, 'run_interrupted')
  assert.equal(lines.at(-1)?.type, 'capture.finished')
})

// Below the runner: one launched browser per engine checks context isolation, ended-capture silence, closed page and browser loss.

type Written = { path: string; text: string }

function attempt(attemptId: string): { diagnostics: AttemptDiagnostics; written: Written[]; events: EventBody[] } {
  const written: Written[] = []
  const events: EventBody[] = []
  const diagnostics = new AttemptDiagnostics({
    policy: defaultDiagnosticsPolicy,
    redactor: new Redactor(),
    writeArtifact: (path, bytes) => void written.push({ path, text: Buffer.from(bytes).toString('utf8') }),
    emit: (body) => void events.push(body),
    testId: 'tests/engines.retest.ts > collects',
    attemptId,
    variant: undefined,
    named: false,
  })
  return { diagnostics, written, events }
}

function sessionOn(engine: TestEngine, attemptId: string, browser: OwnedBrowser): SessionIdentity {
  return {
    sessionId: `${attemptId}:page`,
    owner: { runId: 'run', testId: 'tests/engines.retest.ts > collects', attemptId, app: 'page' },
    runtime: { kind: 'web', engine: engine.name, product: browser.product, version: browser.version, executablePath: browser.executablePath, processIds: [browser.pid] },
  }
}

function writtenRecords(written: readonly Written[]): DiagnosticRecord[] {
  return written.flatMap(({ path, text }) => {
    const reading = parseArtifact(text, path)
    assert.ok(reading.ok, reading.ok ? '' : reading.problem)
    return records(reading.lines)
  })
}

async function launched(t: TestContext, engine: TestEngine): Promise<OwnedBrowser> {
  const folder = await mkdtemp(join(tmpdir(), 'retest-engines-diagnostics-'))
  const browser = await engine.launch({ logFile: join(folder, 'browser.log'), headless: true }, setupMs)
  t.after(async () => {
    await browser.close(closeMs)
    await rm(folder, { recursive: true, force: true })
  })
  return browser
}

async function pageOn(t: TestContext, browser: OwnedBrowser, baseUrl: string): Promise<OwnedPage> {
  const page = await browser.newPage({ baseUrl }, setupMs)
  t.after(() => page.dispose(2000).catch(() => undefined))
  return page
}

eachEngine('collector: isolated contexts, ended silence, closed page unavailable and lost browser partial capture', async (outer, engine) => {
  const app = await openApp(outer)
  const browser = await launched(outer, engine)

  await outer.test('two contexts stay isolated and ended capture hears nothing more', async (t) => {
    const first = await pageOn(t, browser, app.url)
    const second = await pageOn(t, browser, app.url)
    const one = attempt('first')
    const two = attempt('second')
    await one.diagnostics.start([{ app: 'page', page: first, session: sessionOn(engine, 'first', browser) }], setupMs)
    await two.diagnostics.start([{ app: 'page', page: second, session: sessionOn(engine, 'second', browser) }], setupMs)
    await Promise.all([goto(first, '/diagnostics/marker/charlie'), goto(second, '/diagnostics/marker/delta')])
    await Promise.all([
      observeUntil(first, { by: 'testId', value: 'status' }, (observation) => observation.text === 'Done'),
      observeUntil(second, { by: 'testId', value: 'status' }, (observation) => observation.text === 'Done'),
    ])
    const ended = one.diagnostics.finish('attempt_ended')
    assertOk(await goto(first, '/diagnostics/marker/echo'))
    await observeUntil(first, { by: 'testId', value: 'status' }, (observation) => observation.text === 'Done')
    assert.deepEqual(one.diagnostics.finish('attempt_ended'), ended, 'a second ending changes nothing')
    two.diagnostics.finish('attempt_ended')
    for (const [started, marker] of [[one, 'charlie'], [two, 'delta']] as const) {
      const kept = writtenRecords(started.written)
      assert.deepEqual(kept.flatMap((record) => (record.type === 'console' ? [record.text.text] : [])), [`marker ${marker}`])
      assert.deepEqual(kept.flatMap((record) => (record.type === 'network.request' ? [pathOf(record.url)] : [])), [`/diagnostics/marker/${marker}`, `/diagnostics/marker/${marker}/data`])
    }
  })

  await outer.test('capture on a page that is already closed is unavailable on both kinds', async (t) => {
    const page = await pageOn(t, browser, app.url)
    await page.dispose(closeMs)
    const { diagnostics, written, events } = attempt('closed')
    await diagnostics.start([{ app: 'page', page, session: sessionOn(engine, 'closed', browser) }], 2000)
    const [summary] = diagnostics.finish('attempt_ended').summaries
    assert.ok(summary !== undefined)
    assert.equal(summary.console.state, 'unavailable')
    assert.match(summary.console.state === 'unavailable' ? summary.console.reason : '', /^Retest could not start capture: ./)
    assert.deepEqual(summary.network, summary.console)
    assert.equal(summary.path, undefined)
    assert.deepEqual(written, [])
    assert.deepEqual(events.map((event) => event.type), ['diagnostics.finished'])
  })

  await outer.test('a browser that goes away mid-capture leaves a partial capture with open request marked', async (t) => {
    const page = await pageOn(t, browser, app.url)
    const { diagnostics, written } = attempt('lost')
    await diagnostics.start([{ app: 'page', page, session: sessionOn(engine, 'lost', browser) }], setupMs)
    assertOk(await goto(page, '/diagnostics/pending'))
    await observeUntil(page, { by: 'testId', value: 'status' }, (observation) => observation.text === 'Waiting')
    await delay(300)
    await browser.close(closeMs)
    const [summary] = diagnostics.finish('attempt_ended').summaries
    assert.ok(summary !== undefined)
    for (const capture of [summary.console, summary.network]) {
      assert.ok(capture.state === 'partial', `the capture is not complete once its browser went away: ${JSON.stringify(capture)}`)
      assert.match(capture.reason, /^(the page crashed|the connection to the page ended) at \S+.*, and nothing after it was captured$/)
    }
    const kept = writtenRecords(written)
    assert.ok(kept.some((record) => record.type === 'console' && record.text.text === 'waiting for the hanging request'))
    const hang = kept.find((record): record is NetworkRequestRecord => record.type === 'network.request' && pathOf(record.url) === '/diagnostics/hang')
    assert.ok(hang !== undefined)
    const pending = kept.find((record) => record.type === 'network.pending' && record.requestId === hang.requestId)
    assert.ok(pending?.type === 'network.pending' && ['connection_lost', 'page_crashed'].includes(pending.reason), JSON.stringify(pending))
  })
})
